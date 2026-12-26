import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TournamentConnection } from "./connection";
import { applyOp, createTournament } from "./engine";
import type { ClientMessage, ServerMessage, Tournament, TournamentOp } from "./types";

class FakeSocket {
  static OPEN = 1;
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: ClientMessage[] = [];
  onopen = () => {};
  onclose = () => {};
  onmessage: (e: { data: string }) => void = () => {};
  constructor() {
    FakeSocket.all.push(this);
  }
  send(raw: string) {
    this.sent.push(JSON.parse(raw));
  }
  close() {
    this.readyState = 3;
  }
  say(m: ServerMessage) {
    this.onmessage({ data: JSON.stringify(m) });
  }
  ops = () => this.sent.flatMap((m) => (m.type === "op" ? [m] : []));
}
const socket = () => FakeSocket.all.at(-1)!;

const storage = new Map<string, string>();
let truth: Tournament;
let conn: TournamentConnection;
let stop: () => void;

/** The server's side: applies the oldest unanswered change. */
function serve({ lose = false } = {}) {
  const { n, op } = socket().ops().at(-1)!;
  const r = applyOp(truth, op);
  if (!r.ok) return socket().say({ type: "ack", n, ok: false, error: r.error });
  const changed = r.tournament !== truth;
  truth = r.tournament;
  if (lose) return;
  if (changed) socket().say({ type: "update", rev: truth.rev, activeId: truth.activeId, match: truth.matches.find((m) => m.id === op.matchId)! });
  socket().say({ type: "ack", n, ok: true });
}
function join() {
  socket().readyState = 1;
  socket().onopen();
  socket().say({ type: "welcome", you: "me", tournament: truth, peers: [], ice: [], links: null });
}
function begin() {
  conn = new TournamentConnection({ url: "ws://x", id: "t", key: "k", as: "score" });
  stop = conn.start();
}
function dropLine() {
  socket().onclose();
  vi.advanceTimersByTime(10_000);
}
const dart = (seq: number, t: number): TournamentOp => ({ type: "throw", matchId: "m1", seq, dart: { s: 20, m: 1, t } });
const shown = () => conn.getSnapshot().tournament!.matches[0].darts.map((d) => d.t);

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  storage.clear();
  vi.stubGlobal("WebSocket", FakeSocket);
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) });
  let n = 0;
  const fresh = createTournament(
    {
      id: "t", name: "T", players: [1, 2].map((i) => ({ id: `p${i}`, name: `P${i}`, color: "#fff" })),
      settings: { format: "league", game: { mode: "x01", config: { startScore: 501, out: "double", legs: 1, sets: 1 } }, ranked: false, twice: false, qualifiers: 2, finalLength: null, thirdPlace: false },
    },
    () => `m${++n}`,
  );
  const started = applyOp(fresh, { type: "start", matchId: "m1", first: 0 });
  if (!started.ok) throw new Error(started.error);
  truth = started.tournament;
  begin();
  join();
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("scoring over a bad connection", () => {
  it("shows darts at once and sends them one at a time", () => {
    conn.do(dart(0, 1));
    conn.do(dart(1, 2));
    expect(shown()).toEqual([1, 2]);
    expect(socket().ops()).toHaveLength(1);
    serve();
    serve();
    expect(truth.matches[0].darts).toHaveLength(2);
    expect(conn.getSnapshot().pending).toBe(0);
  });

  it("sends a dart again when the answer was lost, and it counts once", () => {
    conn.do(dart(0, 1));
    serve({ lose: true });
    dropLine();
    join();
    expect(socket().ops()).toHaveLength(1);
    serve();
    expect(truth.matches[0].darts.map((d) => d.t)).toEqual([1]);
    expect(conn.getSnapshot().error).toBeNull();
  });

  it("replays a dart, its undo and the right dart after a lost answer", () => {
    conn.do(dart(0, 1));
    serve({ lose: true });
    conn.do({ type: "undo", matchId: "m1", seq: 0 });
    conn.do(dart(0, 3));
    dropLine();
    join();
    serve();
    serve();
    serve();
    expect(truth.matches[0].darts.map((d) => d.t)).toEqual([3]);
    expect(shown()).toEqual([3]);
  });

  it("keeps darts scored offline through a reload", () => {
    socket().onclose();
    conn.do(dart(0, 1));
    conn.do(dart(1, 2));
    stop();
    begin();
    join();
    expect(shown()).toEqual([1, 2]);
    serve();
    serve();
    expect(truth.matches[0].darts).toHaveLength(2);
    expect(storage.size).toBe(0);
  });

  it("gives way when another device scored first, dropping what was built on the refused dart", () => {
    conn.do(dart(0, 1));
    conn.do(dart(1, 2));
    const other = applyOp(truth, dart(0, 9));
    if (other.ok) truth = other.tournament;
    serve();
    expect(conn.getSnapshot().error).toMatch(/Another device/);
    expect(conn.getSnapshot().pending).toBe(0);
    expect(socket().ops()).toHaveLength(1);
  });

  it("shows nothing built on a dart another device got in first, even before the server says so", () => {
    socket().onclose();
    conn.do(dart(0, 1));
    conn.do(dart(1, 2));
    const other = applyOp(truth, dart(0, 9));
    if (other.ok) truth = other.tournament;
    vi.advanceTimersByTime(1000);
    join();
    expect(shown()).toEqual([9]);
  });

  it("keeps waiting darts when the link is refused", () => {
    conn.do(dart(0, 1));
    socket().say({ type: "denied", error: "Bad link" });
    expect(conn.getSnapshot().denied).toBe("Bad link");
    expect(storage.size).toBe(1);
    stop();
    begin();
    join();
    expect(shown()).toEqual([1]);
  });

  it("gives up on a connection that never gets through", () => {
    socket().onclose();
    vi.advanceTimersByTime(500);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(8000 + 1000);
    expect(FakeSocket.all).toHaveLength(3);
  });

  it("starts again at once when the network changes halfway through connecting", () => {
    socket().onclose();
    vi.advanceTimersByTime(500);
    window.dispatchEvent(new Event("online"));
    expect(FakeSocket.all).toHaveLength(3);
    join();
    vi.advanceTimersByTime(10_000);
    expect(FakeSocket.all).toHaveLength(3);
    expect(conn.getSnapshot().connected).toBe(true);
  });

  it("asks for everything after missing an update", () => {
    socket().say({ type: "update", rev: truth.rev + 5, activeId: null, match: truth.matches[0] });
    expect(socket().sent.at(-1)).toEqual({ type: "sync" });
  });

  it("replaces a socket that looks open but doesn't answer, as after the iPad slept", () => {
    document.dispatchEvent(new Event("visibilitychange"));
    expect(socket().sent.at(-1)).toEqual({ type: "ping" });
    vi.advanceTimersByTime(5000);
    expect(conn.getSnapshot().connected).toBe(false);
    vi.advanceTimersByTime(1000);
    expect(FakeSocket.all).toHaveLength(2);
  });
});
