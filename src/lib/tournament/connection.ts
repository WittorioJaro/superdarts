import { applyOp } from "./engine";
import type { CameraView, ClientMessage, DeviceRole, Peer, ServerMessage, Tournament, TournamentKeys, TournamentOp } from "./types";

const RETRY_MS = [500, 1000, 2000, 5000, 10_000];
const PING_MS = 20_000;
/** A sleeping iPad's socket can look open and be long gone. No answer in this time and it's replaced. */
const PONG_MS = 5000;
/** Nor may a new one take longer than this to let us in; the browser itself waits a minute or more. */
const WELCOME_MS = 8000;

export interface ConnectionView {
  /** With this device's changes on top, before the server has confirmed them. Null until the first connection. */
  tournament: Tournament | null;
  connected: boolean;
  peers: Peer[];
  links: Pick<TournamentKeys, "camera" | "tv"> | null;
  ice: RTCIceServer[];
  /** Changes made here that the server hasn't confirmed. */
  pending: number;
  /** The last refused change, in plain words. */
  error: string | null;
  /** The link doesn't work, so there's nothing to retry. */
  denied: string | null;
}

export type SignalListener = (from: string, data: unknown) => void;

/**
 * One device's line to the tournament server. The scorer's changes show at once, wait on the device until the server
 * has them, and go one at a time: if one is refused, none that were made on top of it slip through.
 */
export class TournamentConnection {
  private confirmed: Tournament | null = null;
  private queue: TournamentOp[] = [];
  private inFlight: number | null = null;
  private counter = 0;
  private me = "";
  private socket: WebSocket | null = null;
  private attempts = 0;
  private active = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private pongTimer: ReturnType<typeof setTimeout> | undefined;
  private welcomeTimer: ReturnType<typeof setTimeout> | undefined;
  private listeners = new Set<() => void>();
  private signals = new Set<SignalListener>();
  private view: ConnectionView = { tournament: null, connected: false, peers: [], links: null, ice: [], pending: 0, error: null, denied: null };

  constructor(private options: { url: string; id: string; key: string; as: DeviceRole; view?: CameraView }) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getSnapshot = () => this.view;
  onSignal = (listener: SignalListener) => {
    this.signals.add(listener);
    return () => void this.signals.delete(listener);
  };

  private publish(patch: Partial<ConnectionView> = {}) {
    let tournament = this.confirmed;
    for (const op of this.queue) {
      if (!tournament) break;
      const r = applyOp(tournament, op);
      // The rest was made on top of this one and goes with it once the server refuses it.
      if (!r.ok) break;
      tournament = r.tournament;
    }
    this.view = { ...this.view, ...patch, tournament, pending: this.queue.length };
    for (const l of this.listeners) l();
  }

  /** Makes a change here and sends it when it can. Refused straight away if it doesn't fit what's on the screen. */
  do = (op: TournamentOp) => {
    if (!this.view.tournament || this.view.denied) return;
    const r = applyOp(this.view.tournament, op);
    if (!r.ok) return this.publish({ error: r.error });
    if (r.tournament === this.view.tournament) return;
    this.setQueue([...this.queue, op]);
    this.publish({ error: null });
    this.pump();
  };

  signal = (to: string, data: unknown) => this.send({ type: "signal", to, data });

  /* The queue outlives a reload, so darts scored without a connection aren't lost with the page. */
  private get storageKey() {
    return `superdarts.tournament.${this.options.id}`;
  }
  private setQueue(queue: TournamentOp[]) {
    this.queue = queue;
    if (this.options.as !== "score") return;
    try {
      if (queue.length) localStorage.setItem(this.storageKey, JSON.stringify(queue));
      else localStorage.removeItem(this.storageKey);
    } catch {
      // Storage is full or blocked: the queue still works while the page is open.
    }
  }

  private send(message: ClientMessage) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  private pump() {
    if (!this.view.connected || this.inFlight !== null || !this.queue.length) return;
    this.inFlight = ++this.counter;
    this.send({ type: "op", n: this.inFlight, op: this.queue[0] });
  }

  private receive(message: ServerMessage) {
    switch (message.type) {
      case "welcome":
        clearTimeout(this.welcomeTimer);
        this.attempts = 0;
        this.inFlight = null;
        this.confirmed = message.tournament;
        this.me = message.you;
        this.publish({ connected: true, peers: message.peers.filter((p) => p.id !== message.you), links: message.links, ice: message.ice });
        return this.pump();
      case "denied":
        // Darts still waiting stay on the device, in case only the link was wrong.
        this.stop();
        return this.publish({ denied: message.error, connected: false });
      case "snapshot":
        this.confirmed = message.tournament;
        return this.publish();
      case "update": {
        const t = this.confirmed;
        if (!t || message.rev <= t.rev) return;
        // Missed one, so ask for the lot.
        if (message.rev !== t.rev + 1) return this.send({ type: "sync" });
        this.confirmed = { ...t, rev: message.rev, activeId: message.activeId, matches: t.matches.map((m) => (m.id === message.match.id ? message.match : m)) };
        return this.publish();
      }
      case "ack":
        if (message.n !== this.inFlight) return;
        this.inFlight = null;
        if (message.ok) {
          this.setQueue(this.queue.slice(1));
          this.publish();
          return this.pump();
        }
        this.setQueue([]);
        return this.publish({ error: message.error ?? "That change was refused." });
      case "peers":
        return this.publish({ peers: message.peers.filter((p) => p.id !== this.me) });
      case "signal":
        for (const l of this.signals) l(message.from, message.data);
        return;
      case "pong":
        clearTimeout(this.pongTimer);
        this.pongTimer = undefined;
    }
  }

  private connect() {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    const socket = new WebSocket(this.options.url);
    this.socket = socket;
    this.welcomeTimer = setTimeout(() => this.lost(), WELCOME_MS);
    socket.onopen = () => this.send({ type: "hello", id: this.options.id, key: this.options.key, as: this.options.as, view: this.options.view });
    socket.onmessage = (e) => {
      if (socket === this.socket) this.receive(JSON.parse(String(e.data)) as ServerMessage);
    };
    socket.onclose = () => {
      if (socket === this.socket) this.lost();
    };
  }

  /** The socket is gone, or as good as. Whatever was in flight is sent again; the server knows a repeat when it sees one. */
  private lost() {
    this.drop();
    if (!this.active) return;
    this.publish({ connected: false, peers: [] });
    this.retryTimer = setTimeout(() => this.connect(), RETRY_MS[Math.min(this.attempts++, RETRY_MS.length - 1)]);
  }

  private drop() {
    const socket = this.socket;
    this.socket = null;
    this.inFlight = null;
    clearTimeout(this.welcomeTimer);
    clearTimeout(this.pongTimer);
    this.pongTimer = undefined;
    socket?.close();
  }

  private ping = () => {
    if (this.socket?.readyState !== WebSocket.OPEN || this.pongTimer) return;
    this.send({ type: "ping" });
    this.pongTimer = setTimeout(() => this.lost(), PONG_MS);
  };

  private back = () => {
    if (document.visibilityState !== "visible") return;
    if (this.retryTimer) this.connect();
    else this.ping();
  };

  /** An attempt begun on the old network won't finish on the new one. */
  private online = () => {
    if (this.view.connected || this.retryTimer) return this.back();
    this.drop();
    this.connect();
  };

  start = () => {
    this.active = true;
    if (this.options.as === "score") {
      try {
        this.queue = JSON.parse(localStorage.getItem(this.storageKey) ?? "[]") as TournamentOp[];
      } catch {
        this.queue = [];
      }
    }
    this.connect();
    this.pingTimer = setInterval(this.ping, PING_MS);
    window.addEventListener("online", this.online);
    window.addEventListener("focus", this.back);
    document.addEventListener("visibilitychange", this.back);
    return this.stop;
  };

  private stop = () => {
    this.active = false;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    this.retryTimer = undefined;
    window.removeEventListener("online", this.online);
    window.removeEventListener("focus", this.back);
    document.removeEventListener("visibilitychange", this.back);
    this.drop();
  };
}
