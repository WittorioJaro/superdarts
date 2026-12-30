import type { TournamentConnection } from "./connection";
import type { CameraView } from "./types";

/**
 * The cameras, each sent straight from the phone to each TV with WebRTC. The tournament server only introduces them,
 * so on one network the picture never leaves it. The TV asks and keeps asking; the phone just answers.
 */
type ToCamera = { kind: "want"; sid: string } | { kind: "answer"; sid: string; sdp: string } | { kind: "ice"; sid: string; candidate: RTCIceCandidateInit };
type ToScreen = { kind: "offer"; sid: string; sdp: string } | { kind: "ice"; sid: string; candidate: RTCIceCandidateInit };

const VIDEO_BITRATE = 5_000_000;
/** How long a screen waits for a picture before it asks again. */
const CONNECT_MS = 12_000;
/** WebRTC often mends a short dropout by itself. */
const DROPOUT_MS = 4000;

/** Other devices write these, so they're only trusted to be an object; every other field is compared or handed to WebRTC, which checks it. */
const read = <T>(data: unknown) => (typeof data === "object" && data !== null ? (data as T) : null);

/** Candidates can overtake the description they belong to; they wait here until it's set. */
function remote(pc: RTCPeerConnection) {
  let waiting: RTCIceCandidateInit[] | null = [];
  const add = (c: RTCIceCandidateInit) => pc.addIceCandidate(c).catch(() => {});
  return {
    async describe(type: RTCSdpType, sdp: string) {
      await pc.setRemoteDescription({ type, sdp });
      const queued = waiting ?? [];
      waiting = null;
      for (const c of queued) await add(c);
    },
    candidate(c: RTCIceCandidateInit) {
      if (waiting) waiting.push(c);
      else void add(c);
    },
  };
}

/** The phone's side. Returns how to swap the picture when the lens changes, and how to stop. */
export function sendCamera(conn: TournamentConnection, stream: MediaStream, view: CameraView = "board") {
  const screens = new Map<string, { sid: string; pc: RTCPeerConnection; remote: ReturnType<typeof remote> }>();
  /** Given a connection, drops only that one: by the time it fails, the TV may have asked again and got a new one. */
  const drop = (id: string, pc = screens.get(id)?.pc) => {
    pc?.close();
    if (screens.get(id)?.pc === pc) screens.delete(id);
  };
  /**
   * A TV that left the tournament isn't filmed for any longer. If its picture still runs, only its line to the server
   * dropped, and it keeps the picture.
   */
  const dropGone = () => {
    const { connected, peers } = conn.getSnapshot();
    if (!connected) return;
    for (const [id, { pc }] of [...screens]) if (pc.connectionState !== "connected" && !peers.some((p) => p.id === id)) drop(id, pc);
  };

  async function offer(to: string, sid: string) {
    drop(to);
    const pc = new RTCPeerConnection({ iceServers: conn.getSnapshot().ice });
    screens.set(to, { sid, pc, remote: remote(pc) });
    pc.onicecandidate = (e) => e.candidate && conn.signal(to, { kind: "ice", sid, candidate: e.candidate.toJSON() } satisfies ToScreen);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") drop(to, pc);
      else dropGone();
    };
    for (const track of stream.getTracks()) {
      const sender = pc.addTrack(track, stream);
      if (track.kind === "video") void tune(sender, view);
    }
    try {
      await pc.setLocalDescription(await pc.createOffer());
    } catch {
      return drop(to, pc);
    }
    if (screens.get(to)?.pc !== pc) return;
    conn.signal(to, { kind: "offer", sid, sdp: pc.localDescription!.sdp } satisfies ToScreen);
  }

  const off = conn.onSignal((from, data) => {
    const m = read<ToCamera>(data);
    if (!m) return;
    if (m.kind === "want") return void offer(from, m.sid);
    const screen = screens.get(from);
    if (!screen || screen.sid !== m.sid) return;
    if (m.kind === "answer") {
      void screen.remote.describe("answer", m.sdp).then(
        () => tune(screen.pc.getSenders().find((s) => s.track?.kind === "video"), view),
        () => drop(from, screen.pc),
      );
    } else if (m.kind === "ice") screen.remote.candidate(m.candidate);
  });

  const unsubscribe = conn.subscribe(dropGone);

  return {
    async replaceVideo(track: MediaStreamTrack) {
      // One TV on its way out mustn't stop the others from getting the new lens.
      await Promise.allSettled([...screens.values()].map((s) => s.pc.getSenders().find((x) => x.track?.kind === "video")?.replaceTrack(track)));
    },
    stop() {
      off();
      unsubscribe();
      for (const id of [...screens.keys()]) drop(id);
    },
  };
}

/** When the network struggles, a board, fine detail that barely moves, gives up frames; a player in motion gives up sharpness. */
async function tune(sender: RTCRtpSender | undefined, view: CameraView) {
  if (!sender) return;
  const params = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
  if (!params.encodings?.length) return;
  params.encodings[0].maxBitrate = VIDEO_BITRATE;
  params.degradationPreference = view === "board" ? "maintain-resolution" : "maintain-framerate";
  await sender.setParameters(params).catch(() => {});
}

/** The TV's side: keeps a picture from the newest camera on the board or the player, whatever happens to either connection. Returns how to stop. */
export function watchCamera(conn: TournamentConnection, view: CameraView, onStream: (stream: MediaStream | null) => void) {
  let current: { camera: string; sid: string; pc: RTCPeerConnection; remote: ReturnType<typeof remote> } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function close() {
    clearTimeout(timer);
    current?.pc.close();
    if (current) onStream(null);
    current = null;
  }

  function ask(camera: string) {
    close();
    const sid = crypto.randomUUID();
    const pc = new RTCPeerConnection({ iceServers: conn.getSnapshot().ice });
    current = { camera, sid, pc, remote: remote(pc) };
    const retry = (ms: number) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        if (current?.pc !== pc) return;
        close();
        check(); // With no camera there now, the next one to join is asked instead.
      }, ms);
    };
    pc.ontrack = (e) => current?.pc === pc && e.streams[0] && onStream(e.streams[0]);
    pc.onicecandidate = (e) => e.candidate && conn.signal(camera, { kind: "ice", sid, candidate: e.candidate.toJSON() } satisfies ToCamera);
    pc.onconnectionstatechange = () => {
      if (current?.pc !== pc) return;
      if (pc.connectionState === "connected") clearTimeout(timer);
      else if (pc.connectionState === "disconnected") retry(DROPOUT_MS);
      else if (pc.connectionState === "failed") retry(500);
    };
    conn.signal(camera, { kind: "want", sid } satisfies ToCamera);
    retry(CONNECT_MS);
  }

  /** The picture runs without the server, so losing that connection alone is no reason to drop it. */
  function check() {
    const newest = conn.getSnapshot().peers.filter((p) => p.as === "camera" && (p.view ?? "board") === view).at(-1);
    if (newest && newest.id !== current?.camera) ask(newest.id);
  }

  const off = conn.onSignal((from, data) => {
    const m = read<ToScreen>(data);
    const mine = current;
    if (!m || !mine || from !== mine.camera || m.sid !== mine.sid) return;
    if (m.kind === "ice") return mine.remote.candidate(m.candidate);
    void (async () => {
      await mine.remote.describe("offer", m.sdp);
      await mine.pc.setLocalDescription(await mine.pc.createAnswer());
      conn.signal(mine.camera, { kind: "answer", sid: mine.sid, sdp: mine.pc.localDescription!.sdp } satisfies ToCamera);
    })().catch(() => {});
  });
  const unsubscribe = conn.subscribe(check);
  check();
  return () => {
    off();
    unsubscribe();
    close();
  };
}
