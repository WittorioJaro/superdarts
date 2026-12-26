import type { TournamentConnection } from "./connection";

/**
 * The board camera, sent straight from the phone to each TV with WebRTC. The tournament server only introduces them,
 * so on one network the picture never leaves it. The TV asks and keeps asking; the phone just answers.
 */
type ToCamera = { kind: "want"; sid: string } | { kind: "answer"; sid: string; sdp: string } | { kind: "ice"; sid: string; candidate: RTCIceCandidateInit };
type ToScreen = { kind: "offer"; sid: string; sdp: string } | { kind: "ice"; sid: string; candidate: RTCIceCandidateInit };

const VIDEO_BITRATE = 5_000_000;
/** How long a screen waits for a picture before it asks again. */
const CONNECT_MS = 12_000;
/** WebRTC often mends a short dropout by itself. */
const DROPOUT_MS = 4000;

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
export function sendCamera(conn: TournamentConnection, stream: MediaStream) {
  const screens = new Map<string, { sid: string; pc: RTCPeerConnection; remote: ReturnType<typeof remote> }>();
  const drop = (id: string) => {
    screens.get(id)?.pc.close();
    screens.delete(id);
  };

  async function offer(to: string, sid: string) {
    drop(to);
    const pc = new RTCPeerConnection({ iceServers: conn.getSnapshot().ice });
    screens.set(to, { sid, pc, remote: remote(pc) });
    pc.onicecandidate = (e) => e.candidate && conn.signal(to, { kind: "ice", sid, candidate: e.candidate.toJSON() } satisfies ToScreen);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" && screens.get(to)?.pc === pc) drop(to);
    };
    for (const track of stream.getTracks()) {
      const sender = pc.addTrack(track, stream);
      if (track.kind === "video") void tune(sender);
    }
    await pc.setLocalDescription(await pc.createOffer());
    conn.signal(to, { kind: "offer", sid, sdp: pc.localDescription!.sdp } satisfies ToScreen);
  }

  const off = conn.onSignal((from, data) => {
    const m = data as ToCamera;
    if (m.kind === "want") return void offer(from, m.sid).catch(() => drop(from));
    const screen = screens.get(from);
    if (!screen || screen.sid !== m.sid) return;
    if (m.kind === "answer") {
      void screen.remote.describe("answer", m.sdp).then(
        () => tune(screen.pc.getSenders().find((s) => s.track?.kind === "video")),
        () => drop(from),
      );
    } else if (m.kind === "ice") screen.remote.candidate(m.candidate);
  });

  return {
    async replaceVideo(track: MediaStreamTrack) {
      await Promise.all([...screens.values()].map((s) => s.pc.getSenders().find((x) => x.track?.kind === "video")?.replaceTrack(track)));
    },
    stop() {
      off();
      for (const id of [...screens.keys()]) drop(id);
    },
  };
}

/** A board is fine detail that barely moves: when the network struggles, drop frames rather than sharpness. */
async function tune(sender: RTCRtpSender | undefined) {
  if (!sender) return;
  const params = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
  if (!params.encodings?.length) return;
  params.encodings[0].maxBitrate = VIDEO_BITRATE;
  params.degradationPreference = "maintain-resolution";
  await sender.setParameters(params).catch(() => {});
}

/** The TV's side: keeps a picture from the newest camera, whatever happens to either connection. Returns how to stop. */
export function watchCamera(conn: TournamentConnection, onStream: (stream: MediaStream | null) => void) {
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
    const newest = conn.getSnapshot().peers.filter((p) => p.as === "camera").at(-1);
    if (newest && newest.id !== current?.camera) ask(newest.id);
  }

  const off = conn.onSignal((from, data) => {
    const m = data as ToScreen;
    const mine = current;
    if (!mine || from !== mine.camera || m.sid !== mine.sid) return;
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
