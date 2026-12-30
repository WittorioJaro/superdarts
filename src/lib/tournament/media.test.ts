import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TournamentConnection } from "./connection";
import { sendCamera, watchCamera } from "./media";
import type { Peer } from "./types";

class FakePc {
  static all: FakePc[] = [];
  connectionState = "new";
  localDescription: { sdp: string } | null = null;
  onconnectionstatechange = () => {};
  senders: { track: { kind: string }; replaceTrack: ReturnType<typeof vi.fn>; getParameters: () => object }[] = [];
  /** Set to hold createOffer back until it's called. */
  static hold = false;
  finish: { ok: () => void; fail: () => void } | null = null;
  constructor() {
    FakePc.all.push(this);
  }
  addTrack(track: { kind: string }) {
    const s = { track, replaceTrack: vi.fn(async () => {}), getParameters: () => ({}) };
    this.senders.push(s);
    return s;
  }
  getSenders = () => this.senders;
  createOffer() {
    if (!FakePc.hold) return Promise.resolve({});
    return new Promise((ok, no) => (this.finish = { ok: () => ok({}), fail: () => no(new Error("closed")) }));
  }
  createAnswer = async () => ({});
  async setLocalDescription() {
    this.localDescription = { sdp: "sdp" };
  }
  async setRemoteDescription() {}
  async addIceCandidate() {}
  close() {
    this.connectionState = "closed";
  }
  become(state: string) {
    this.connectionState = state;
    this.onconnectionstatechange();
  }
}

/** A stand-in for the line to the server. */
function line(peers: Peer[]) {
  let view = { connected: true, peers, ice: [] };
  const listeners = new Set<() => void>();
  const signals = new Set<(from: string, data: unknown) => void>();
  const sent: { to: string; data: { kind: string; sid: string } }[] = [];
  return {
    conn: {
      getSnapshot: () => view,
      subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      onSignal: (l: (from: string, data: unknown) => void) => (signals.add(l), () => signals.delete(l)),
      signal: (to: string, data: never) => sent.push({ to, data }),
    } as unknown as TournamentConnection,
    sent,
    offers: () => sent.filter((s) => s.data.kind === "offer").map((s) => s.data.sid),
    hear: (from: string, data: unknown) => signals.forEach((l) => l(from, data)),
    now: (patch: Partial<typeof view>) => {
      view = { ...view, ...patch };
      listeners.forEach((l) => l());
    },
  };
}
const settle = () => vi.advanceTimersByTimeAsync(0);
const stream = { getTracks: () => [{ kind: "video" }] } as unknown as MediaStream;
const TV: Peer = { id: "tv", as: "tv" };

beforeEach(() => {
  vi.useFakeTimers();
  FakePc.all = [];
  FakePc.hold = false;
  vi.stubGlobal("RTCPeerConnection", FakePc);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("keeps the newer picture when the attempt it replaced fails late", async () => {
  const l = line([TV]);
  sendCamera(l.conn, stream);
  FakePc.hold = true;
  l.hear("tv", { kind: "want", sid: "1" });
  l.hear("tv", { kind: "want", sid: "2" });
  const [first, second] = FakePc.all;
  first.finish!.fail();
  await settle();
  expect(second.connectionState).not.toBe("closed");
  second.finish!.ok();
  await settle();
  expect(l.offers()).toEqual(["2"]);
});

it("doesn't send an offer that has been overtaken", async () => {
  const l = line([TV]);
  sendCamera(l.conn, stream);
  FakePc.hold = true;
  l.hear("tv", { kind: "want", sid: "1" });
  l.hear("tv", { kind: "want", sid: "2" });
  FakePc.all.forEach((pc) => pc.finish!.ok());
  await settle();
  expect(l.offers()).toEqual(["2"]);
});

it("stops filming for a TV that left, but not for one whose picture still runs", async () => {
  const l = line([TV]);
  sendCamera(l.conn, stream);
  l.hear("tv", { kind: "want", sid: "1" });
  await settle();
  const [pc] = FakePc.all;
  pc.become("connected");
  l.now({ connected: false, peers: [] }); // The phone's own line dropped.
  l.now({ connected: true, peers: [] }); // The TV's did, or it was closed.
  expect(pc.connectionState).toBe("connected");
  pc.become("disconnected");
  expect(pc.connectionState).toBe("closed");
});

it("swaps the lens for every TV even when one of them refuses", async () => {
  const l = line([TV, { id: "tv2", as: "tv" }]);
  const camera = sendCamera(l.conn, stream);
  l.hear("tv", { kind: "want", sid: "1" });
  l.hear("tv2", { kind: "want", sid: "2" });
  await settle();
  FakePc.all[0].senders[0].replaceTrack.mockRejectedValue(new Error("closed"));
  await camera.replaceVideo({ kind: "video" } as MediaStreamTrack);
  expect(FakePc.all[1].senders[0].replaceTrack).toHaveBeenCalledOnce();
});

it("shrugs off nonsense from another device", () => {
  const camera = line([TV]);
  sendCamera(camera.conn, stream);
  const tv = line([{ id: "cam", as: "camera" }]);
  const stop = watchCamera(tv.conn, "board", () => {});
  for (const junk of [null, undefined, 7, "want", {}]) {
    expect(() => camera.hear("tv", junk)).not.toThrow();
    expect(() => tv.hear("cam", junk)).not.toThrow();
  }
  stop();
});

it("asks again when no picture comes", async () => {
  const l = line([{ id: "cam", as: "camera" }]);
  const stop = watchCamera(l.conn, "board", () => {});
  await vi.advanceTimersByTimeAsync(12_000);
  const wants = l.sent.filter((s) => s.data.kind === "want");
  expect(wants).toHaveLength(2);
  expect(wants[0].data.sid).not.toBe(wants[1].data.sid);
  expect(FakePc.all[0].connectionState).toBe("closed");
  stop();
});

it("asks each camera for its own picture, and takes one that doesn't say for the board", async () => {
  const l = line([{ id: "old", as: "camera" }, { id: "face", as: "camera", view: "player" }]);
  const stops = [watchCamera(l.conn, "board", () => {}), watchCamera(l.conn, "player", () => {})];
  expect(l.sent.map((s) => s.to)).toEqual(["old", "face"]);
  l.now({ peers: [{ id: "old", as: "camera" }, { id: "face", as: "camera", view: "player" }, { id: "face2", as: "camera", view: "player" }] });
  expect(l.sent.map((s) => s.to)).toEqual(["old", "face", "face2"]);
  stops.forEach((stop) => stop());
});
