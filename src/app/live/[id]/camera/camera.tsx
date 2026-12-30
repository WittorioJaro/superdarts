"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { CamIcon, MicIcon } from "@/components/room-video";
import { Segmented } from "@/components/ui";
import { type CameraLens, type NativeZoomRange, applyNativeZoom, formatZoom, parseCameraDevices, readNativeZoomRange } from "@/lib/camera-controls";
import { TournamentConnection } from "@/lib/tournament/connection";
import { sendCamera } from "@/lib/tournament/media";
import type { CameraView } from "@/lib/tournament/types";
import { useWakeLock } from "@/lib/use-wake-lock";
import { type DeviceProps, Message, Reconnecting, useLinkKey } from "../device";

const PICTURE = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } };
/** The room as it sounds: the usual clean-up for calls treats thuds and cheering as noise and removes them. */
const ROOM_SOUND = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };

const openLens = (deviceId?: string) =>
  navigator.mediaDevices.getUserMedia({ video: { ...PICTURE, ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: "environment" }) } });

const FILMS: Record<CameraView, { title: string; body: string }> = {
  board: { title: "Board camera", body: "Stand the phone where it sees the whole board, on its side. The TV shows what it sees and plays what it hears." },
  player: { title: "Player camera", body: "Stand the phone by the board, looking at whoever throws. The TV shows it next to the board. The sound comes from the board camera." },
};

/** A phone that films the board or the player, straight to the TV. The one on the board also sends the room's sound. */
export function Camera({ id, server, logo, view: linked }: DeviceProps & { view: CameraView }) {
  const [view, setView] = useState(linked);
  const key = useLinkKey();
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);

  async function start() {
    setStarting(true);
    setError(null);
    try {
      const picture = await openLens();
      // Asked for on its own, so saying no to the microphone still leaves a picture.
      // Only from the board: two microphones in one room sound like an echo.
      const sound = view === "player" ? null : await navigator.mediaDevices.getUserMedia({ audio: ROOM_SOUND }).catch(() => null);
      setStream(new MediaStream([...picture.getTracks(), ...(sound?.getTracks() ?? [])]));
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      setError(
        name === "NotAllowedError"
          ? "This browser isn't allowed to use the camera. Allow it for this site in the phone's settings, then try again."
          : name === "NotFoundError"
            ? "This device has no camera the browser can use."
            : "The camera didn't start. Close other apps using it and try again.",
      );
    } finally {
      setStarting(false);
    }
  }

  if (key === null) return <Message logo={logo} title={FILMS[view].title} />;
  if (!server) return <Message logo={logo} title="Tournaments are off" body="This Superdarts server has no tournament server set up." />;
  if (!key) return <Message logo={logo} title="Part of the link is missing" body="Scan the QR code on the scoring screen again." />;
  if (!stream) {
    return (
      <Message logo={logo} title={FILMS[view].title} body={FILMS[view].body}>
        <Segmented
          label="This phone films"
          value={view}
          // The stream being opened is for the view chosen when they tapped start.
          onChange={(v) => !starting && setView(v)}
          options={[
            { value: "board", label: "The board" },
            { value: "player", label: "The player" },
          ]}
        />
        <button type="button" disabled={starting} onClick={() => void start()} className="h-16 w-full max-w-xs rounded-2xl bg-double font-display text-2xl font-bold transition active:scale-[0.98] disabled:opacity-50">
          {starting ? "Starting…" : "Start camera"}
        </button>
        {error && (
          <p role="alert" className="max-w-sm text-double">
            {error}
          </p>
        )}
      </Message>
    );
  }
  return <Live view={view} id={id} server={server} linkKey={key} logo={logo} stream={stream} />;
}

function Live({ view: films, id, server, linkKey, logo, stream }: { view: CameraView; id: string; server: string; linkKey: string; logo: ReactNode; stream: MediaStream }) {
  const [conn] = useState(() => new TournamentConnection({ url: server, id, key: linkKey, as: "camera", view: films }));
  const view = useSyncExternalStore(conn.subscribe, conn.getSnapshot, conn.getSnapshot);
  const sender = useRef<ReturnType<typeof sendCamera> | null>(null);
  const preview = useRef<HTMLVideoElement>(null);
  const [lenses, setLenses] = useState<CameraLens[]>([]);
  const [lens, setLens] = useState(() => stream.getVideoTracks()[0]?.getSettings().deviceId);
  const [zoom, setZoom] = useState<NativeZoomRange | null>(() => readNativeZoomRange(stream.getVideoTracks()[0]));
  const [mic, setMic] = useState(true);
  const [problem, setProblem] = useState<string | null>(null);
  const switching = useRef(false);
  const hasMic = stream.getAudioTracks().length > 0;
  useWakeLock();

  useEffect(() => {
    // Listening for TVs before joining, so the first one to ask isn't missed.
    const s = sendCamera(conn, stream, films);
    sender.current = s;
    const stop = conn.start();
    return () => {
      s.stop();
      stop();
    };
  }, [conn, stream, films]);
  useEffect(() => () => stream.getTracks().forEach((track) => track.stop()), [stream]);

  useEffect(() => {
    if (preview.current) preview.current.srcObject = stream;
    void navigator.mediaDevices.enumerateDevices().then((d) => setLenses(parseCameraDevices(d)), () => {});
  }, [stream]);

  /** Phones often can't run two cameras at once, so the old one is let go first. */
  const switchTo = useCallback(
    async (deviceId?: string) => {
      if (switching.current) return;
      switching.current = true;
      setProblem(null);
      const old = stream.getVideoTracks()[0];
      const before = old?.getSettings().deviceId;
      try {
        old?.stop();
        const next = await openLens(deviceId).catch(async () => {
          setProblem("Couldn't switch to that lens.");
          return openLens(before);
        });
        const track = next.getVideoTracks()[0];
        if (old) stream.removeTrack(old);
        stream.addTrack(track);
        await sender.current?.replaceVideo(track);
        setLens(track.getSettings().deviceId);
        setZoom(readNativeZoomRange(track));
      } catch {
        setProblem("The camera stopped. Reload this page to start it again.");
      } finally {
        switching.current = false;
      }
    },
    [stream],
  );

  // iOS ends the camera when the phone locks or another app takes it.
  useEffect(() => {
    const back = () => {
      if (document.visibilityState === "visible" && stream.getVideoTracks()[0]?.readyState !== "live") void switchTo(lens);
    };
    document.addEventListener("visibilitychange", back);
    return () => document.removeEventListener("visibilitychange", back);
  }, [stream, switchTo, lens]);

  if (view.denied) return <Message logo={logo} title="Can't open this tournament" body={view.denied} />;
  const tvs = view.peers.filter((p) => p.as === "tv").length;
  const pill = "h-11 shrink-0 rounded-full px-4 font-semibold transition active:scale-[0.97]";

  return (
    <main className="locked fixed inset-0 flex flex-col justify-between bg-black">
      <video ref={preview} autoPlay playsInline muted className="absolute inset-0 h-full w-full object-contain" />
      <div className="safe-top relative flex items-start justify-between gap-3 px-4">
        <span className={`rounded-full px-4 py-2 font-semibold backdrop-blur ${tvs ? "bg-double/90" : "bg-ink/70 text-dim"}`}>{tvs ? "On the TV" : "Waiting for the TV"}</span>
        {!view.connected && <Reconnecting />}
      </div>
      <div className="safe-bottom relative flex flex-col gap-3 px-4">
        {problem && (
          <p role="alert" className="rounded-2xl bg-double px-4 py-3 text-center font-medium">
            {problem}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2 rounded-2xl bg-ink/70 p-3 backdrop-blur empty:hidden">
          {lenses.length > 1 && (
            <div className="flex items-center gap-2 overflow-x-auto" role="group" aria-label="Lens">
              <CamIcon off={false} />
              {lenses.map((l) => (
                <button key={l.deviceId} type="button" aria-pressed={l.deviceId === lens} onClick={() => void switchTo(l.deviceId)} className={`${pill} ${l.deviceId === lens ? "bg-chalk text-ink" : "bg-black/40"}`}>
                  {l.shortLabel}
                </button>
              ))}
            </div>
          )}
          {films === "board" && <button
            type="button"
            disabled={!hasMic}
            aria-pressed={mic && hasMic}
            onClick={() => {
              for (const track of stream.getAudioTracks()) track.enabled = !mic;
              setMic(!mic);
            }}
            className={`${pill} ml-auto flex items-center gap-2 ${mic && hasMic ? "bg-chalk text-ink" : "bg-black/40"}`}
          >
            <MicIcon off={!mic || !hasMic} />
            {!hasMic ? "No microphone" : mic ? "Room sound on" : "Room sound off"}
          </button>}
          {zoom && (
            <label className="flex w-full items-center gap-3">
              <span className="w-12 font-semibold tabular-nums">{formatZoom(zoom.current)}</span>
              <input
                type="range"
                aria-label="Zoom"
                min={zoom.min}
                max={Math.min(zoom.max, 6)}
                step={zoom.step}
                value={zoom.current}
                onChange={(e) => {
                  const current = Number(e.target.value);
                  setZoom({ ...zoom, current });
                  void applyNativeZoom(stream.getVideoTracks()[0], current);
                }}
                className="h-8 w-full accent-chalk"
              />
            </label>
          )}
        </div>
      </div>
    </main>
  );
}
