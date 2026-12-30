import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { ClientMessage, DeviceRole, ServerMessage, TournamentSummary } from "../src/lib/tournament/types";
import { createTournamentServer } from "./server";

const SECRET = "test-secret-test-secret";
const OWNER = "00000000-0000-4000-8000-000000000001";
const player = (n: number) => ({ id: `00000000-0000-4000-8000-0000000000${10 + n}`, name: `P${n}`, color: "#ffffff" });
const settings = {
  format: "knockout", ranked: false, twice: false, qualifiers: 2, finalLength: null, thirdPlace: false,
  game: { mode: "x01", config: { startScore: 101, out: "single", legs: 1, sets: 1 } },
};

let dir: string;
let server: ReturnType<typeof createTournamentServer>;
let base: string;
const open: WebSocket[] = [];

async function boot() {
  server = createTournamentServer({ dataDir: dir, secret: SECRET });
  await new Promise<void>((done) => server.http.listen(0, "127.0.0.1", done));
  base = `127.0.0.1:${(server.http.address() as AddressInfo).port}`;
}
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "tournament-"));
  await boot();
});
afterEach(async () => {
  open.splice(0).forEach((s) => s.terminate());
  await server.close();
  rmSync(dir, { recursive: true });
});

const http = (path: string, init: RequestInit = {}) =>
  fetch(`http://${base}${path}`, { ...init, headers: { Authorization: `Bearer ${SECRET}`, ...init.headers } });
async function create(): Promise<TournamentSummary> {
  const res = await http("/tournaments", { method: "POST", body: JSON.stringify({ ownerId: OWNER, name: "Friday", players: [player(1), player(2)], settings }) });
  expect(res.status).toBe(201);
  return res.json();
}

/** A device that reads messages in the order they came. */
async function device(id: string, key: string, as: DeviceRole, view?: string) {
  const socket = new WebSocket(`ws://${base}/ws`);
  open.push(socket);
  const inbox: ServerMessage[] = [];
  let wake = () => {};
  socket.on("message", (raw) => {
    inbox.push(JSON.parse(String(raw)));
    wake();
  });
  await new Promise((done) => socket.once("open", done));
  const send = (m: ClientMessage | object) => socket.send(JSON.stringify(m));
  async function next<K extends ServerMessage["type"]>(type: K): Promise<Extract<ServerMessage, { type: K }>> {
    for (;;) {
      const at = inbox.findIndex((m) => m.type === type);
      if (at >= 0) return inbox.splice(at, 1)[0] as Extract<ServerMessage, { type: K }>;
      await new Promise<void>((done) => (wake = done));
    }
  }
  send({ type: "hello", id, key, as, view });
  return { socket, send, next };
}

describe("the API", () => {
  it("needs the secret", async () => {
    expect((await fetch(`http://${base}/tournaments?owner=${OWNER}`)).status).toBe(401);
    expect((await fetch(`http://${base}/health`)).status).toBe(200);
  });

  it("lists a host's own tournaments and only lets the host delete one", async () => {
    const t = await create();
    expect(await (await http(`/tournaments?owner=${OWNER}`)).json()).toMatchObject([{ id: t.id, name: "Friday", matches: 1, played: 0 }]);
    expect(await (await http("/tournaments?owner=someone-else")).json()).toEqual([]);
    expect((await http(`/tournaments/${t.id}?owner=someone-else`, { method: "DELETE" })).status).toBe(403);
    expect((await http(`/tournaments/${t.id}?owner=${OWNER}`, { method: "DELETE" })).status).toBe(200);
    expect(await (await http(`/tournaments?owner=${OWNER}`)).json()).toEqual([]);
  });

  it("rejects malformed tournaments", async () => {
    expect((await http("/tournaments", { method: "POST", body: "{" })).status).toBe(400);
    expect((await http("/tournaments", { method: "POST", body: JSON.stringify({ ownerId: OWNER }) })).status).toBe(400);
  });
});

describe("pairs", () => {
  const pair = (id: number, ...members: number[]) => ({ ...player(id), members: members.map(player) });
  const post = (players: object[]) => http("/tournaments", { method: "POST", body: JSON.stringify({ ownerId: OWNER, name: "Friday", players, settings }) });

  it("keeps the partners, and has nothing to save for the stats", async () => {
    const res = await post([pair(20, 1, 2), pair(21, 3, 4)]);
    const t = (await res.json()) as TournamentSummary;
    expect(t).toMatchObject({ players: 2, pairs: true });
    const score = await device(t.id, t.key, "score");
    const { tournament } = await score.next("welcome");
    expect(tournament.players.map((p) => p.members?.map((m) => m.name))).toEqual([["P1", "P2"], ["P3", "P4"]]);
    const matchId = tournament.matches[0].id;
    for (const [n, op] of [{ type: "start", matchId, first: 0 }, ...[60, 0, 41].map((total, seq) => ({ type: "throw", matchId, seq, dart: { s: 0, m: 0, v: { total, darts: 3, atDouble: 0 } } })), { type: "confirm", matchId }].entries()) {
      score.send({ type: "op", n, op });
      expect(await score.next("ack")).toMatchObject({ ok: true });
    }
    expect((await http(`/tournaments/${t.id}/matches/${matchId}`, { headers: { "X-Tournament-Key": t.key } })).status).toBe(409);
    expect((await http(`/tournaments/${t.id}/matches/${matchId}`, { method: "POST", headers: { "X-Tournament-Key": t.key } })).status).toBe(409);
  });

  it("refuses somebody in two pairs, a pair against a single, and three in a pair", async () => {
    expect((await post([pair(20, 1, 2), pair(21, 2, 3)])).status).toBe(400);
    expect((await post([pair(20, 1, 2), player(3)])).status).toBe(400);
    expect((await post([pair(20, 1, 2, 3), pair(21, 4, 5)])).status).toBe(400);
  });
});

describe("devices", () => {
  it("tells the screens what each camera films", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const { links } = await score.next("welcome");
    await score.next("peers");
    for (const [view, seen] of [["player", "player"], [undefined, "board"]]) {
      await device(t.id, links!.camera, "camera", view);
      expect((await score.next("peers")).peers.at(-1)).toMatchObject({ as: "camera", view: seen });
    }
  });

  it("lets each link in as what it's for, and only the scorer score", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const welcome = await score.next("welcome");
    const tv = await device(t.id, welcome.links!.tv, "tv");
    expect((await tv.next("welcome")).links).toBeNull();
    const cheat = await device(t.id, welcome.links!.tv, "score");
    expect((await cheat.next("denied")).error).toMatch(/link/);

    const matchId = welcome.tournament.matches[0].id;
    tv.send({ type: "op", n: 1, op: { type: "start", matchId, first: 0 } });
    expect(await tv.next("ack")).toMatchObject({ n: 1, ok: false });
    score.send({ type: "op", n: 1, op: { type: "start", matchId, first: 1 } });
    expect(await score.next("ack")).toMatchObject({ n: 1, ok: true });
    expect(await tv.next("update")).toMatchObject({ rev: 1, activeId: matchId, match: { first: 1 } });
  });

  it("answers a change it can't read, so the scorer doesn't wait for ever", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    await score.next("welcome");
    score.send({ type: "op", n: 7, op: { type: "throw", matchId: "nope", seq: 0, dart: { s: 99, m: 1 } } });
    expect(await score.next("ack")).toMatchObject({ n: 7, ok: false });
  });

  it("passes video setup between a camera and a TV, and nobody else", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const { links } = await score.next("welcome");
    const camera = await device(t.id, links!.camera, "camera");
    const cam = await camera.next("welcome");
    const tv = await device(t.id, links!.tv, "tv");
    const screen = await tv.next("welcome");
    const tv2 = await device(t.id, links!.tv, "tv");
    await tv2.next("welcome");
    tv2.send({ type: "signal", to: screen.you, data: "no" });
    tv.send({ type: "signal", to: cam.you, data: "want" });
    expect(await camera.next("signal")).toEqual({ type: "signal", from: screen.you, data: "want" });
    camera.send({ type: "signal", to: screen.you, data: "offer" });
    expect(await tv.next("signal")).toEqual({ type: "signal", from: cam.you, data: "offer" });
  });

  it("turns away screens past the limit for now, but never the scorer", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const { links } = await score.next("welcome");
    const tvs = await Promise.all(Array.from({ length: 40 }, () => device(t.id, links!.tv, "tv")));
    await Promise.all(tvs.map((tv) => tv.next("welcome")));
    const extra = await device(t.id, links!.tv, "tv");
    expect(await new Promise((done) => extra.socket.once("close", done))).toBe(1013);
    await (await device(t.id, t.key, "score")).next("welcome");
  });

  it("makes room for a real device when strangers hold sockets open", async () => {
    const t = await create();
    const idle = Array.from({ length: 110 }, () => new WebSocket(`ws://${base}/ws`));
    open.push(...idle);
    let closed = 0;
    for (const s of idle) s.on("close", () => closed++).on("error", () => {});
    await Promise.all(idle.map((s) => new Promise((done) => s.once("open", done).once("close", done))));
    await (await device(t.id, t.key, "score")).next("welcome");
    await expect.poll(() => closed).toBe(11);
  });

  it("cuts off a screen that floods the server, and takes an hour of darts in one go", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const { links, tournament } = await score.next("welcome");
    const tv = await device(t.id, links!.tv, "tv");
    await tv.next("welcome");
    const gone = new Promise((done) => tv.socket.once("close", done));
    for (let i = 0; i < 50; i++) tv.send({ type: "sync" });
    expect(await gone).toBe(1008);
    const matchId = tournament.matches[0].id;
    score.send({ type: "op", n: 0, op: { type: "start", matchId, first: 0 } });
    for (let i = 0; i < 200; i++) score.send({ type: "op", n: i + 1, op: { type: "throw", matchId, seq: i, dart: { s: 0, m: 0 } } });
    for (let i = 0; i <= 200; i++) expect(await score.next("ack")).toMatchObject({ n: i, ok: true });
  });

  it("carries on from the last dart after a restart, past a broken file", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const matchId = (await score.next("welcome")).tournament.matches[0].id;
    score.send({ type: "op", n: 1, op: { type: "start", matchId, first: 0 } });
    score.send({ type: "op", n: 2, op: { type: "throw", matchId, seq: 0, dart: { s: 20, m: 3, t: 1 } } });
    await score.next("ack");
    await score.next("ack");
    await server.close();
    writeFileSync(join(dir, "broken.json"), "{");
    await boot();
    const again = await device(t.id, t.key, "score");
    expect((await again.next("welcome")).tournament).toMatchObject({ rev: 2, activeId: matchId, matches: [{ darts: [{ s: 20, m: 3, t: 1 }] }] });
  });

  it("hands a finished match to the app once, and marks it saved for everyone", async () => {
    const t = await create();
    const score = await device(t.id, t.key, "score");
    const matchId = (await score.next("welcome")).tournament.matches[0].id;
    const path = `/tournaments/${t.id}/matches/${matchId}`;
    const headers = { "X-Tournament-Key": t.key };
    expect((await http(path, { headers })).status).toBe(409);
    const darts = [{ s: 0, m: 0, v: { total: 60, darts: 3, atDouble: 0 } }, { s: 0, m: 0 }, { s: 0, m: 0 }, { s: 0, m: 0 }, { s: 0, m: 0, v: { total: 41, darts: 3, atDouble: 0 } }];
    const ops = [{ type: "start", matchId, first: 0 }, ...darts.map((dart, seq) => ({ type: "throw", matchId, seq, dart })), { type: "confirm", matchId }];
    for (const [n, op] of ops.entries()) {
      score.send({ type: "op", n, op });
      expect(await score.next("ack")).toEqual({ type: "ack", n, ok: true });
    }
    expect((await http(path, { headers: { "X-Tournament-Key": "wrong" } })).status).toBe(403);
    expect(await (await http(path, { headers })).json()).toMatchObject({ ownerId: OWNER, saved: false, game: { id: matchId, players: [{ name: "P1" }, { name: "P2" }] } });
    expect((await http(path, { method: "POST", headers })).status).toBe(200);
    score.send({ type: "sync" });
    expect((await score.next("snapshot")).tournament.matches[0].saved).toBe(true);
  });
});
