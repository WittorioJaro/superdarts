import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { type WebSocket, WebSocketServer } from "ws";
import { applyOp, asGame, champion, createTournament, inPairs, isSaveable } from "../src/lib/tournament/engine";
import { clientMessageSchema, createSchema } from "../src/lib/tournament/schemas";
import type { CameraView, DeviceRole, Peer, ServerMessage, Tournament, TournamentKeys, TournamentSummary } from "../src/lib/tournament/types";
import { Store, type TournamentRecord } from "./store";

/**
 * The live half of tournament mode. Two doors: a small HTTP API that only the Superdarts app can use (shared secret),
 * and a WebSocket for the devices, each let in by the key in its link.
 */
export interface ServerOptions {
  dataDir: string;
  /** Shared with the app as TOURNAMENT_SECRET. */
  secret: string;
  ice?: RTCIceServer[];
}

const MAX_BODY = 64 * 1024;
/** Cameras and screens on one tournament. The scorer always gets in. */
const MAX_DEVICES = 40;
const HELLO_MS = 5000;
/** Anyone can open a socket, so those that haven't shown a key yet are few, and the oldest makes way. */
const MAX_STRANGERS = 100;
/** What a device may send: a store that refills. An iPad catching up after an hour offline stays well inside it. */
const ALLOWANCE = 300;
const REFILL_PER_S = 100;
/** A sync answers with the whole tournament and a signal lands on someone's phone, so they cost more. */
const COST: Partial<Record<string, number>> = { sync: 20, signal: 3 };
const HEARTBEAT_MS = 30_000;
const DEFAULT_ICE: RTCIceServer[] = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];

interface Device extends Peer {
  socket: WebSocket;
}

const digest = (s: string) => createHash("sha256").update(s).digest();
const matches = (given: string, expected: string) => timingSafeEqual(digest(given), digest(expected));
const newKey = () => randomBytes(18).toString("base64url");

export function createTournamentServer({ dataDir, secret, ice = DEFAULT_ICE }: ServerOptions) {
  if (secret.length < 16) throw new Error("TOURNAMENT_SECRET must be at least 16 characters.");
  const store = new Store(dataDir);
  const rooms = new Map<string, Map<string, Device>>();

  const send = (socket: WebSocket, message: ServerMessage) => {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
  };
  const broadcast = (id: string, message: ServerMessage) => {
    for (const d of rooms.get(id)?.values() ?? []) send(d.socket, message);
  };
  const peers = (id: string): Peer[] => [...(rooms.get(id)?.values() ?? [])].map((d) => ({ id: d.id, as: d.as, view: d.view }));

  /** Saves first, then tells everyone. Throws if it can't be saved, and then nothing has changed. */
  function commit(record: TournamentRecord, next: Tournament, matchId: string) {
    store.save({ ...record, tournament: next });
    broadcast(next.id, { type: "update", rev: next.rev, activeId: next.activeId, match: next.matches.find((m) => m.id === matchId)! });
  }

  /* ------------------------------------------------------------- HTTP */

  async function api(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(body));
    };
    const url = new URL(req.url ?? "/", "http://tournament");
    if (url.pathname === "/health") return reply(200, { ok: true });
    if (!matches(req.headers.authorization ?? "", `Bearer ${secret}`)) return reply(401, { error: "Not allowed." });

    const [root, id, sub, matchId, ...rest] = url.pathname.split("/").filter(Boolean);
    if (root !== "tournaments" || rest.length) return reply(404, { error: "Not found." });

    if (!id && req.method === "GET") {
      const list = store.ownedBy(url.searchParams.get("owner") ?? "").map(summary);
      return reply(200, list.sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    }
    if (!id && req.method === "POST") {
      const parsed = createSchema.safeParse(JSON.parse(await readBody(req)));
      if (!parsed.success) return reply(400, { error: parsed.error.issues[0]?.message ?? "Malformed tournament." });
      const { ownerId, name, players, settings } = parsed.data;
      const tournament = createTournament({ id: randomBytes(9).toString("base64url"), name, players, settings }, randomUUID);
      const record: TournamentRecord = { ownerId, keys: { score: newKey(), camera: newKey(), tv: newKey() }, tournament };
      store.save(record);
      return reply(201, summary(record));
    }

    const record = id ? store.get(id) : undefined;
    if (!record) return reply(404, { error: "That tournament doesn't exist any more." });
    if (!sub && req.method === "DELETE") {
      if (record.ownerId !== url.searchParams.get("owner")) return reply(403, { error: "Only the host can delete a tournament." });
      store.remove(record.tournament.id);
      for (const d of rooms.get(record.tournament.id)?.values() ?? []) {
        send(d.socket, { type: "denied", error: "The host deleted this tournament." });
        d.socket.close();
      }
      return reply(200, { ok: true });
    }

    // Saving a match to the players' stats: the app reads it here, stores it, and marks it saved.
    if (sub === "matches" && matchId) {
      if (!matches(String(req.headers["x-tournament-key"] ?? ""), record.keys.score)) return reply(403, { error: "Not allowed." });
      const match = record.tournament.matches.find((m) => m.id === matchId);
      if (!match) return reply(404, { error: "That match isn't in this tournament." });
      if (req.method === "GET") {
        const game = isSaveable(record.tournament, match) ? asGame(record.tournament, match) : null;
        return game ? reply(200, { ownerId: record.ownerId, game, saved: match.saved }) : reply(409, { error: "That match has nothing to save." });
      }
      if (req.method === "POST") {
        if (!isSaveable(record.tournament, match)) return reply(409, { error: "That match has nothing to save." });
        const t = record.tournament;
        if (!match.saved) commit(record, { ...t, rev: t.rev + 1, matches: t.matches.map((m) => (m === match ? { ...m, saved: true } : m)) }, matchId);
        return reply(200, { ok: true });
      }
    }
    return reply(404, { error: "Not found." });
  }

  const http = createServer((req, res) => {
    api(req, res).catch((e) => {
      const bad = e instanceof SyntaxError || e instanceof TooLarge;
      if (!bad) console.error("Request failed", e);
      if (!res.headersSent) res.writeHead(bad ? 400 : 500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: bad ? "Malformed request." : "Something went wrong." }));
    });
  });

  /* -------------------------------------------------------- WebSocket */

  const wss = new WebSocketServer({ server: http, path: "/ws", maxPayload: MAX_BODY });
  const alive = new WeakSet<WebSocket>();
  const strangers = new Set<WebSocket>();

  wss.on("connection", (socket) => {
    let device: Device | null = null;
    let tournamentId = "";
    alive.add(socket);
    strangers.add(socket);
    if (strangers.size > MAX_STRANGERS) {
      const [oldest] = strangers;
      strangers.delete(oldest);
      oldest.terminate();
    }
    let allowance = ALLOWANCE;
    let spentAt = performance.now();
    /** False once the socket has sent more than any real device would. */
    const spend = (cost: number) => {
      const now = performance.now();
      allowance = Math.min(ALLOWANCE, allowance + ((now - spentAt) / 1000) * REFILL_PER_S) - cost;
      spentAt = now;
      return allowance >= 0;
    };
    socket.on("pong", () => alive.add(socket));
    socket.on("error", () => socket.terminate());
    const deny = (error: string) => {
      send(socket, { type: "denied", error });
      socket.close();
    };
    const waiting = setTimeout(() => socket.close(), HELLO_MS);

    function hello(id: string, key: string, as: DeviceRole, view: CameraView = "board") {
      const record = store.get(id);
      // The scorer's key opens every door; the others only their own.
      if (!record || !(matches(key, record.keys.score) || matches(key, record.keys[as]))) return deny("This link doesn't work any more. Get a new one from the scoring screen.");
      const room = rooms.get(id) ?? new Map<string, Device>();
      // Not a denial: the link is fine, so the device keeps trying until there's room.
      if (as !== "score" && [...room.values()].filter((d) => d.as !== "score").length >= MAX_DEVICES) return socket.close(1013, "Too many screens");
      clearTimeout(waiting);
      strangers.delete(socket);
      device = { id: randomUUID(), as, view: as === "camera" ? view : undefined, socket };
      tournamentId = id;
      room.set(device.id, device);
      rooms.set(id, room);
      const links: Pick<TournamentKeys, "camera" | "tv"> | null = as === "score" ? { camera: record.keys.camera, tv: record.keys.tv } : null;
      send(socket, { type: "welcome", you: device.id, tournament: record.tournament, peers: peers(id), ice, links });
      broadcast(id, { type: "peers", peers: peers(id) });
    }

    socket.on("message", (raw) => {
      if (socket.readyState !== socket.OPEN) return;
      if (!spend(1)) return socket.close(1008, "Too many messages");
      let json: unknown;
      try {
        json = JSON.parse(String(raw));
      } catch {
        return socket.close(1003);
      }
      const parsed = clientMessageSchema.safeParse(json);
      if (!parsed.success) {
        // A bad change still gets an answer, or the scorer would wait for it for ever.
        const n = (json as { type?: unknown; n?: unknown } | null)?.type === "op" ? (json as { n?: unknown }).n : undefined;
        if (typeof n === "number") send(socket, { type: "ack", n, ok: false, error: "That change wasn't understood. Reload this page." });
        return;
      }
      const message = parsed.data;
      if (!spend((COST[message.type] ?? 1) - 1)) return socket.close(1008, "Too many messages");
      if (message.type === "ping") return send(socket, { type: "pong" });
      if (message.type === "hello") {
        if (!device) hello(message.id, message.key, message.as, message.view);
        return;
      }
      if (!device) return;
      const record = store.get(tournamentId);
      if (!record) return deny("The host deleted this tournament.");

      if (message.type === "sync") return send(socket, { type: "snapshot", tournament: record.tournament });
      if (message.type === "signal") {
        const to = rooms.get(tournamentId)?.get(message.to);
        // Only between a camera and a screen that shows it.
        if (to && to.as !== device.as && (to.as === "camera" || device.as === "camera")) send(to.socket, { type: "signal", from: device.id, data: message.data });
        return;
      }
      if (device.as !== "score") return send(socket, { type: "ack", n: message.n, ok: false, error: "Only the scoring screen can do that." });
      const result = applyOp(record.tournament, message.op);
      if (!result.ok) return send(socket, { type: "ack", n: message.n, ok: false, error: result.error });
      try {
        if (result.tournament !== record.tournament) commit(record, result.tournament, message.op.matchId);
      } catch (e) {
        // Closing without an answer makes the scorer keep the change and send it again.
        console.error("Couldn't save", e);
        return socket.close(1011);
      }
      send(socket, { type: "ack", n: message.n, ok: true });
    });

    socket.on("close", () => {
      clearTimeout(waiting);
      strangers.delete(socket);
      const room = rooms.get(tournamentId);
      if (!device || !room) return;
      room.delete(device.id);
      if (room.size === 0) rooms.delete(tournamentId);
      else broadcast(tournamentId, { type: "peers", peers: peers(tournamentId) });
    });
  });

  // A phone that lost its signal never says goodbye. Browsers answer these pings by themselves.
  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (!alive.delete(socket)) socket.terminate();
      else socket.ping();
    }
  }, HEARTBEAT_MS);

  return {
    http,
    async close() {
      clearInterval(heartbeat);
      for (const socket of wss.clients) socket.terminate();
      wss.close();
      await new Promise((done) => http.close(done));
    },
  };
}

function summary({ tournament: t, keys }: TournamentRecord): TournamentSummary {
  return {
    id: t.id,
    name: t.name,
    createdAt: t.createdAt,
    format: t.settings.format,
    players: t.players.length,
    pairs: inPairs(t),
    played: t.matches.filter((m) => m.result).length,
    matches: t.matches.length,
    champion: champion(t)?.name ?? null,
    key: keys.score,
  };
}

class TooLarge extends Error {}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY) throw new TooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
