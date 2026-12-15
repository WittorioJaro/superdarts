"use client";

import {
  LiveKitRoom,
  VideoTrack,
  useConnectionState,
  useLocalParticipant,
  useParticipantAttributes,
  useRemoteParticipant,
} from "@livekit/components-react";
import { ConnectionState, type LocalVideoTrack, Track, TrackEvent, VideoPresets } from "livekit-client";
import { type ReactNode, type TouchEvent, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { cameraToken } from "@/app/online-actions";
import { CamIcon, MicIcon } from "@/components/room-video";
import {
  type CameraLens,
  MAX_TOTAL_ZOOM,
  type NativeZoomRange,
  type PanOffset,
  ZOOM_PRESETS,
  applyNativeZoom,
  applyPanDelta,
  clamp,
  computeDisplayedVideoSize,
  formatZoom,
  getZoomBounds,
  parseCameraDevices,
  pickDefaultLens,
  planZoom,
  readNativeZoomRange,
} from "@/lib/camera-controls";
import { DigitalZoomProcessor } from "@/lib/camera-zoom-processor";
import { MIC_ATTRIBUTE, type CameraSession } from "@/lib/friends-types";

type Facing = "user" | "environment";

const CENTER_PAN: PanOffset = { x: 0, y: 0 };

const Logo = createContext<ReactNode>(null);

export function CameraClient({ token, logo }: { token: string; logo: ReactNode }) {
  return (
    <Logo.Provider value={logo}>
      <Camera token={token} />
    </Logo.Provider>
  );
}

function Camera({ token }: { token: string }) {
  const [session, setSession] = useState<CameraSession | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [ended, setEnded] = useState(false);

  useEffect(() => {
    let live = true;
    cameraToken(token)
      .then((r) => {
        if (!live) return;
        if (r.ok) setSession(r);
        else setError(r.error === "video_unavailable" ? "Video isn't set up on the server." : r.error);
      })
      .catch(() => live && setError("Couldn't reach Superdarts. Check the phone's connection and scan again."));
    return () => {
      live = false;
    };
  }, [token]);

  if (error) return <Message title="Can't connect the camera" body={error} />;
  if (!session) return <Message title="Connecting…" body="Checking the camera link." />;
  if (ended) {
    return (
      <Message title="Camera stopped" body="The connection to the room ended.">
        <button type="button" onClick={() => window.location.reload()} className="h-14 rounded-2xl bg-chalk px-8 font-display text-xl font-bold text-ink">
          Reconnect
        </button>
      </Message>
    );
  }
  if (!started) {
    return (
      <Message title={`${session.player.name.split(" ")[0]}'s board camera`} body={`For room ${session.roomCode}. Friends will see what this phone sees.`}>
        <button
          type="button"
          onClick={() => setStarted(true)}
          className="h-16 w-full max-w-xs rounded-2xl bg-double font-display text-2xl font-bold transition active:scale-[0.98]"
        >
          Start camera
        </button>
        <p className="max-w-xs text-sm text-dim">Stand the phone where it sees the whole board. Landscape gives the widest view; you can switch lenses or zoom in once live.</p>
      </Message>
    );
  }

  return (
    <LiveKitRoom
      serverUrl={session.url}
      token={session.token}
      connect
      audio={false}
      video={false}
      // The phone only sends; it never needs to receive anyone's video or audio.
      connectOptions={{ autoSubscribe: false }}
      options={{
        adaptiveStream: false,
        dynacast: true,
        publishDefaults: {
          // A board is fine detail that barely moves: send 1080p and, when the connection struggles,
          // drop frames rather than sharpness. H.264 uses the phone's hardware encoder, so it stays cool.
          videoCodec: "h264",
          videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 },
          degradationPreference: "maintain-resolution",
          videoSimulcastLayers: [VideoPresets.h540, VideoPresets.h216],
        },
        audioCaptureDefaults: { echoCancellation: true, noiseSuppression: false, autoGainControl: true },
      }}
      onDisconnected={() => setEnded(true)}
      className="contents"
    >
      <Live session={session} />
    </LiveKitRoom>
  );
}

type TouchGesture =
  | { kind: "pinch"; startDist: number; startZoom: number }
  | { kind: "pan"; lastX: number; lastY: number };

function touchDistance(a: { clientX: number; clientY: number }, b: { clientX: number; clientY: number }): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function getRawSourceTrack(track: LocalVideoTrack): MediaStreamTrack {
  const proc = track.getProcessor();
  if (proc instanceof DigitalZoomProcessor && proc.sourceTrack) {
    return proc.sourceTrack;
  }
  return track.mediaStreamTrack;
}

function Live({ session }: { session: CameraSession }) {
  const { localParticipant, cameraTrack, isMicrophoneEnabled } = useLocalParticipant();
  const state = useConnectionState();
  const ipad = useRemoteParticipant(session.player.id);
  const { attributes } = useParticipantAttributes({ participant: ipad });

  const [facing, setFacing] = useState<Facing>("environment");
  const [lenses, setLenses] = useState<CameraLens[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [nativeRange, setNativeRange] = useState<NativeZoomRange | null>(null);
  const [digitalSupported, setDigitalSupported] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<PanOffset>(CENTER_PAN);
  const [switchingLens, setSwitchingLens] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [camError, setCamError] = useState<string | null>(null);

  const mic = attributes?.[MIC_ATTRIBUTE];
  const wantMic = mic === "phone";
  const connected = state === ConnectionState.Connected;
  const localVideoTrack = cameraTrack?.videoTrack as LocalVideoTrack | undefined;

  // Always holds the raw hardware camera MediaStreamTrack (even while a canvas processor is attached).
  const sourceTrackRef = useRef<MediaStreamTrack | null>(null);
  const processorRef = useRef<DigitalZoomProcessor | null>(null);
  const nativeZoomFailedRef = useRef(false);
  const appliedNativeZoomRef = useRef<number | null>(null);
  const digitalSupportedRef = useRef(true);
  const switchingLensRef = useRef(false);
  const pendingZoomRef = useRef<{ zoom: number; pan: PanOffset } | null>(null);
  const zoomQueuePromiseRef = useRef<Promise<void> | null>(null);
  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  const nativeRangeRef = useRef(nativeRange);
  const videoTrackRef = useRef(localVideoTrack);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<TouchGesture | null>(null);

  const currentPlan = useMemo(
    () => planZoom(zoom, nativeRange, MAX_TOTAL_ZOOM, digitalSupported),
    [zoom, nativeRange, digitalSupported],
  );
  const { min: minZoom, max: maxZoom } = useMemo(
    () => getZoomBounds(nativeRange, MAX_TOTAL_ZOOM, digitalSupported),
    [nativeRange, digitalSupported],
  );
  const canZoom = maxZoom > minZoom + 0.05;

  const zoomPresets = useMemo(() => {
    const list: number[] = [];
    if (minZoom <= 0.6) list.push(0.5);
    for (const p of ZOOM_PRESETS) {
      if (p >= minZoom && p <= maxZoom) list.push(p);
    }
    return list;
  }, [minZoom, maxZoom]);

  const refreshDevices = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setLenses(parseCameraDevices(devices));
    } catch {
      // Ignore device enumeration errors; basic front/back flip still works.
    }
  }, []);

  const syncTrackMetadata = useCallback((track: LocalVideoTrack | undefined) => {
    if (!track) {
      sourceTrackRef.current = null;
      processorRef.current = null;
      nativeRangeRef.current = null;
      setNativeRange(null);
      setActiveDeviceId(null);
      return;
    }
    const existingProc = track.getProcessor();
    processorRef.current = existingProc instanceof DigitalZoomProcessor ? existingProc : null;
    const source = getRawSourceTrack(track);
    sourceTrackRef.current = source;

    const settings = track.getSourceTrackSettings?.() ?? source.getSettings?.();
    if (settings?.deviceId) setActiveDeviceId(settings.deviceId);
    if (settings?.facingMode === "user" || settings?.facingMode === "environment") {
      setFacing(settings.facingMode);
    }
    nativeZoomFailedRef.current = false;
    appliedNativeZoomRef.current = null;
    const nextRange = readNativeZoomRange(source);
    nativeRangeRef.current = nextRange;
    setNativeRange(nextRange);
  }, []);

  /**
   * Serialized latest-wins runner that reconciles native hardware zoom and the
   * DigitalZoomProcessor on the active LocalVideoTrack without racing on trackChangeLock.
   */
  const flushZoomQueue = useCallback((): Promise<void> => {
    if (zoomQueuePromiseRef.current) return zoomQueuePromiseRef.current;

    const run = (async () => {
      while (pendingZoomRef.current) {
        const next = pendingZoomRef.current;
        pendingZoomRef.current = null;

        const track = videoTrackRef.current;
        const source = sourceTrackRef.current;
        if (!track || !source) break;

        let range = nativeZoomFailedRef.current ? null : nativeRangeRef.current;
        let requestedZoom = next.zoom;
        let plan = planZoom(requestedZoom, range, MAX_TOTAL_ZOOM, digitalSupportedRef.current);

        // 1. Apply hardware zoom first if supported; fall back cleanly to pure digital zoom if rejected.
        if (plan.nativeZoom !== null && appliedNativeZoomRef.current !== plan.nativeZoom) {
          const ok = await applyNativeZoom(source, plan.nativeZoom);
          if (ok) {
            appliedNativeZoomRef.current = plan.nativeZoom;
          } else {
            // Try resetting hardware zoom to 1× so digital crop doesn't stack on top of stale optical zoom.
            await applyNativeZoom(source, 1);
            appliedNativeZoomRef.current = null;
            nativeZoomFailedRef.current = true;
            nativeRangeRef.current = null;
            setNativeRange(null);
            range = null;

            const fallbackBounds = getZoomBounds(null, MAX_TOTAL_ZOOM, digitalSupportedRef.current);
            requestedZoom = clamp(requestedZoom, fallbackBounds.min, fallbackBounds.max);
            zoomRef.current = requestedZoom;
            setZoom(requestedZoom);
            plan = planZoom(requestedZoom, null, MAX_TOTAL_ZOOM, digitalSupportedRef.current);
          }
        }

        // 2. Engage, update, or remove the digital crop processor.
        const activeProcessor = processorRef.current;
        if (plan.needsProcessor && digitalSupportedRef.current) {
          if (activeProcessor && track.getProcessor() === activeProcessor) {
            activeProcessor.setTransform({ digitalZoom: plan.digitalZoom, pan: next.pan });
          } else {
            const processor = new DigitalZoomProcessor({ digitalZoom: plan.digitalZoom, pan: next.pan });
            try {
              await track.setProcessor(processor, true);
              processorRef.current = processor;
              if (processor.sourceTrack) sourceTrackRef.current = processor.sourceTrack;
            } catch {
              digitalSupportedRef.current = false;
              setDigitalSupported(false);
              setProblem("Digital zoom isn't supported on this browser.");
              const hwBounds = getZoomBounds(range, MAX_TOTAL_ZOOM, false);
              const clampedHwZoom = clamp(requestedZoom, hwBounds.min, hwBounds.max);
              zoomRef.current = clampedHwZoom;
              panRef.current = CENTER_PAN;
              setZoom(clampedHwZoom);
              setPan(CENTER_PAN);
            }
          }
        } else if (activeProcessor || track.getProcessor()) {
          processorRef.current = null;
          try {
            await track.stopProcessor();
          } catch {
            // Track may already be stopping/reconnecting.
          }
          // LiveKit's internalStopProcessor re-applies original constraints, which can clear hardware zoom.
          if (plan.nativeZoom !== null) {
            const ok = await applyNativeZoom(source, plan.nativeZoom);
            appliedNativeZoomRef.current = ok ? plan.nativeZoom : null;
          } else {
            appliedNativeZoomRef.current = null;
          }
        }
      }
    })().finally(() => {
      zoomQueuePromiseRef.current = null;
    });

    zoomQueuePromiseRef.current = run;
    return run;
  }, []);

  const applyZoomTransform = useCallback(
    (nextZoom: number, nextPan: PanOffset) => {
      if (switchingLensRef.current) return;

      const range = nativeZoomFailedRef.current ? null : nativeRangeRef.current;
      const bounds = getZoomBounds(range, MAX_TOTAL_ZOOM, digitalSupportedRef.current);
      const clampedZoom = clamp(nextZoom, bounds.min, bounds.max);
      const plan = planZoom(clampedZoom, range, MAX_TOTAL_ZOOM, digitalSupportedRef.current);
      const effectivePan = plan.needsProcessor ? { x: clamp(nextPan.x, -1, 1), y: clamp(nextPan.y, -1, 1) } : CENTER_PAN;

      // Update refs synchronously so rapid touchmove events between renders don't lose movement.
      zoomRef.current = clampedZoom;
      panRef.current = effectivePan;
      setProblem(null);
      setZoom(clampedZoom);
      setPan(effectivePan);

      // Fast path: if the digital processor is already attached and hardware zoom is
      // already at the target level, update the canvas transform synchronously.
      const activeProcessor = processorRef.current;
      const track = videoTrackRef.current;
      if (
        plan.needsProcessor &&
        activeProcessor &&
        track?.getProcessor() === activeProcessor &&
        (plan.nativeZoom === null || appliedNativeZoomRef.current === plan.nativeZoom) &&
        !zoomQueuePromiseRef.current
      ) {
        activeProcessor.setTransform({ digitalZoom: plan.digitalZoom, pan: effectivePan });
        return;
      }

      pendingZoomRef.current = { zoom: clampedZoom, pan: effectivePan };
      void flushZoomQueue();
    },
    [flushZoomQueue],
  );

  // Started by hand rather than by LiveKitRoom, so a missing or blocked camera shows up here instead of hanging.
  const startCamera = useCallback(async () => {
    setCamError(null);
    try {
      await localParticipant.setCameraEnabled(true, { facingMode: facing, resolution: VideoPresets.h1080.resolution });
      await refreshDevices();
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      setCamError(
        name === "NotAllowedError"
          ? "Safari isn't allowed to use the camera. Allow it in Settings → Safari → Camera, then try again."
          : name === "NotFoundError"
            ? "This device has no camera Safari can use."
            : "The camera didn't start. Close other apps using it and try again.",
      );
    }
  }, [localParticipant, facing, refreshDevices]);

  useEffect(() => {
    // Runs once per connection; lens & facing changes go through restartTrack.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (connected && !cameraTrack) void startCamera();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  // Keep lens list, native zoom range, and zoom state synced whenever the track is created or internally restarted
  // (e.g., returning from background on mobile, unmuting, or reconnecting).
  useEffect(() => {
    videoTrackRef.current = localVideoTrack;
    digitalSupportedRef.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setDigitalSupported(true);
    syncTrackMetadata(localVideoTrack);
    if (!localVideoTrack) return;

    void refreshDevices();
    if (zoomRef.current !== 1 || panRef.current.x !== 0 || panRef.current.y !== 0) {
      pendingZoomRef.current = { zoom: zoomRef.current, pan: panRef.current };
      void flushZoomQueue();
    }

    const onTrackRestarted = () => {
      // Lens switches handle their own metadata sync & zoom reset.
      if (switchingLensRef.current) return;
      syncTrackMetadata(localVideoTrack);
      void refreshDevices();
      if (zoomRef.current !== 1 || panRef.current.x !== 0 || panRef.current.y !== 0) {
        pendingZoomRef.current = { zoom: zoomRef.current, pan: panRef.current };
        void flushZoomQueue();
      }
    };

    localVideoTrack.on(TrackEvent.Restarted, onTrackRestarted);
    return () => {
      localVideoTrack.off(TrackEvent.Restarted, onTrackRestarted);
    };
  }, [localVideoTrack, syncTrackMetadata, refreshDevices, flushZoomQueue]);

  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.addEventListener) return;
    const onChange = () => void refreshDevices();
    navigator.mediaDevices.addEventListener("devicechange", onChange);
    return () => navigator.mediaDevices.removeEventListener("devicechange", onChange);
  }, [refreshDevices]);

  // The iPad decides which device carries this player's voice.
  useEffect(() => {
    if (state !== ConnectionState.Connected) return;
    localParticipant.setMicrophoneEnabled(wantMic).catch(() => setProblem("Allow the microphone for this site in Settings → Safari."));
  }, [wantMic, state, localParticipant]);

  useWakeLock();

  const stopDigitalZoomBeforeSwitch = useCallback(async (track: LocalVideoTrack) => {
    pendingZoomRef.current = null;
    if (zoomQueuePromiseRef.current) {
      await zoomQueuePromiseRef.current.catch(() => {});
    }
    if (processorRef.current || track.getProcessor()) {
      processorRef.current = null;
      await track.stopProcessor().catch(() => {});
    }
  }, []);

  const resetZoomState = useCallback(() => {
    zoomRef.current = 1;
    panRef.current = CENTER_PAN;
    setZoom(1);
    setPan(CENTER_PAN);
  }, []);

  const recoverPreviousCamera = useCallback(
    async (track: LocalVideoTrack, prevDeviceId: string | null, prevFacing: Facing) => {
      try {
        if (prevDeviceId) {
          await track.restartTrack({ deviceId: prevDeviceId, resolution: VideoPresets.h1080.resolution });
        } else {
          await track.restartTrack({ facingMode: prevFacing, resolution: VideoPresets.h1080.resolution });
        }
        resetZoomState();
        syncTrackMetadata(track);
      } catch {
        // Original track could not be reopened; error banner is already shown.
      }
    },
    [resetZoomState, syncTrackMetadata],
  );

  const selectLens = useCallback(
    async (lens: CameraLens) => {
      const track = videoTrackRef.current;
      if (!track || switchingLensRef.current || lens.deviceId === activeDeviceId) return;
      const prevDeviceId = activeDeviceId;
      const prevFacing = facing;

      switchingLensRef.current = true;
      gestureRef.current = null;
      setSwitchingLens(true);
      setProblem(null);
      try {
        await stopDigitalZoomBeforeSwitch(track);
        try {
          await track.restartTrack({ deviceId: { exact: lens.deviceId }, resolution: VideoPresets.h1080.resolution });
        } catch {
          await track.restartTrack({ deviceId: lens.deviceId, resolution: VideoPresets.h1080.resolution });
        }
        if (track.getProcessor()) {
          processorRef.current = null;
          await track.stopProcessor().catch(() => {});
        }
        resetZoomState();
        setActiveDeviceId(lens.deviceId);
        if (lens.facing === "front") setFacing("user");
        else if (lens.facing === "back") setFacing("environment");
        syncTrackMetadata(track);
        void refreshDevices();
      } catch {
        setProblem("Couldn't switch to that lens.");
        await recoverPreviousCamera(track, prevDeviceId, prevFacing);
      } finally {
        switchingLensRef.current = false;
        setSwitchingLens(false);
      }
    },
    [activeDeviceId, facing, recoverPreviousCamera, refreshDevices, resetZoomState, stopDigitalZoomBeforeSwitch, syncTrackMetadata],
  );

  async function flip() {
    const track = videoTrackRef.current;
    if (!track || switchingLensRef.current) return;
    const next: Facing = facing === "environment" ? "user" : "environment";
    const targetLens = pickDefaultLens(lenses, next === "user" ? "front" : "back");
    if (targetLens) {
      await selectLens(targetLens);
      return;
    }
    const prevDeviceId = activeDeviceId;
    const prevFacing = facing;
    switchingLensRef.current = true;
    gestureRef.current = null;
    setSwitchingLens(true);
    setProblem(null);
    try {
      await stopDigitalZoomBeforeSwitch(track);
      await track.restartTrack({ facingMode: next, resolution: VideoPresets.h1080.resolution });
      if (track.getProcessor()) {
        processorRef.current = null;
        await track.stopProcessor().catch(() => {});
      }
      setFacing(next);
      resetZoomState();
      syncTrackMetadata(track);
      void refreshDevices();
    } catch {
      setProblem("Couldn't switch cameras.");
      await recoverPreviousCamera(track, prevDeviceId, prevFacing);
    } finally {
      switchingLensRef.current = false;
      setSwitchingLens(false);
    }
  }

  // Two-finger pinch to zoom; one-finger drag to pan while digitally zoomed.
  function onTouchStart(e: TouchEvent<HTMLDivElement>) {
    if (!live || switchingLensRef.current) return;
    if (e.touches.length === 2 && canZoom) {
      const dist = touchDistance(e.touches[0], e.touches[1]);
      if (dist > 0) {
        gestureRef.current = { kind: "pinch", startDist: dist, startZoom: zoomRef.current };
      }
    } else if (e.touches.length === 1 && currentPlan.needsProcessor) {
      gestureRef.current = { kind: "pan", lastX: e.touches[0].clientX, lastY: e.touches[0].clientY };
    } else {
      gestureRef.current = null;
    }
  }

  function onTouchMove(e: TouchEvent<HTMLDivElement>) {
    const gesture = gestureRef.current;
    if (!gesture || switchingLensRef.current) return;
    if (gesture.kind === "pinch" && e.touches.length === 2) {
      const dist = touchDistance(e.touches[0], e.touches[1]);
      if (dist > 0 && gesture.startDist > 0) {
        const nextZoom = clamp(gesture.startZoom * (dist / gesture.startDist), minZoom, maxZoom);
        applyZoomTransform(Math.round(nextZoom * 20) / 20, panRef.current);
      }
    } else if (gesture.kind === "pan" && e.touches.length === 1 && currentPlan.needsProcessor) {
      const rect = viewportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const dx = e.touches[0].clientX - gesture.lastX;
      const dy = e.touches[0].clientY - gesture.lastY;
      gesture.lastX = e.touches[0].clientX;
      gesture.lastY = e.touches[0].clientY;
      const settings = sourceTrackRef.current?.getSettings?.();
      const displayed = computeDisplayedVideoSize(rect.width, rect.height, settings?.width ?? 0, settings?.height ?? 0);
      const nextPan = applyPanDelta(panRef.current, dx, dy, displayed.width, displayed.height, currentPlan.digitalZoom, facing === "user");
      applyZoomTransform(zoomRef.current, nextPan);
    }
  }

  function onTouchEnd(e: TouchEvent<HTMLDivElement>) {
    if (e.touches.length === 1 && currentPlan.needsProcessor && !switchingLensRef.current) {
      gestureRef.current = { kind: "pan", lastX: e.touches[0].clientX, lastY: e.touches[0].clientY };
    } else if (e.touches.length === 0) {
      gestureRef.current = null;
    }
  }

  const live = state === ConnectionState.Connected && !!cameraTrack;
  const visibleLenses = useMemo(() => {
    const list = lenses.filter((l) => (facing === "user" ? l.facing === "front" : l.facing !== "front"));
    return list.length > 1 ? list : [];
  }, [lenses, facing]);
  const isPanned = Math.abs(pan.x) > 0.01 || Math.abs(pan.y) > 0.01;

  return (
    <main className="locked fixed inset-0 flex flex-col bg-black">
      <div
        ref={viewportRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={() => {
          gestureRef.current = null;
        }}
        className="absolute inset-0 touch-none"
      >
        {cameraTrack ? (
          <VideoTrack
            trackRef={{ participant: localParticipant, publication: cameraTrack, source: Track.Source.Camera }}
            className={`h-full w-full object-contain ${facing === "user" ? "-scale-x-100" : ""}`}
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center p-8 text-center text-dim">
            {camError ? (
              <div className="flex flex-col items-center gap-4">
                <p className="max-w-sm text-lg text-chalk">{camError}</p>
                <button type="button" onClick={() => void startCamera()} className="h-14 rounded-2xl bg-chalk px-8 font-display text-xl font-bold text-ink">
                  Try again
                </button>
              </div>
            ) : connected ? (
              "Starting the camera… If Safari asks, allow it."
            ) : (
              "Connecting to the room…"
            )}
          </div>
        )}
      </div>

      <div className="safe-top pointer-events-none relative flex items-start justify-between gap-3 px-4">
        <span className={`flex items-center gap-2 rounded-full px-4 py-2 font-semibold backdrop-blur ${live ? "bg-double/90" : "bg-ink/70 text-dim"}`}>
          <span className={`h-2.5 w-2.5 rounded-full ${live ? "animate-pulse bg-chalk" : "bg-dim"}`} />
          {live ? "Live" : state === ConnectionState.Reconnecting ? "Reconnecting…" : "Connecting…"}
        </span>
        <span className="rounded-full bg-ink/70 px-4 py-2 text-sm font-medium backdrop-blur">
          Room {session.roomCode} · {session.player.name.split(" ")[0]}&apos;s board
        </span>
      </div>

      <div className="safe-bottom relative mt-auto flex flex-col gap-3 px-4">
        {problem && cameraTrack && (
          <p role="alert" className="rounded-2xl bg-double px-4 py-3 text-center font-medium">
            {problem}
          </p>
        )}

        {live && (visibleLenses.length > 0 || canZoom) && (
          <div className="flex flex-col gap-2.5 rounded-2xl bg-ink/70 p-3 backdrop-blur">
            {visibleLenses.length > 0 && (
              <div className="flex items-center gap-2 overflow-x-auto" role="group" aria-label="Camera lens">
                <span className="shrink-0 text-xs font-semibold tracking-wide text-dim uppercase">Lens</span>
                {visibleLenses.map((lens) => {
                  const active = lens.deviceId === activeDeviceId;
                  return (
                    <button
                      key={lens.deviceId}
                      type="button"
                      disabled={switchingLens}
                      aria-pressed={active}
                      title={lens.label}
                      onClick={() => void selectLens(lens)}
                      className={`h-9 shrink-0 rounded-full px-3.5 text-sm font-semibold transition active:scale-[0.97] disabled:opacity-50 ${
                        active ? "bg-chalk text-ink" : "bg-black/40 text-chalk hover:bg-black/60"
                      }`}
                    >
                      {lens.shortLabel}
                    </button>
                  );
                })}
              </div>
            )}

            {canZoom && (
              <>
                <div className="flex items-center gap-2">
                  <div className="flex items-center gap-1.5 overflow-x-auto" role="group" aria-label="Zoom presets">
                    {zoomPresets.map((preset) => {
                      const active = Math.abs(zoom - preset) < 0.06;
                      return (
                        <button
                          key={preset}
                          type="button"
                          disabled={switchingLens}
                          aria-pressed={active}
                          onClick={() => applyZoomTransform(preset, preset <= 1 ? CENTER_PAN : pan)}
                          className={`h-9 min-w-11 shrink-0 rounded-full px-3 text-sm font-semibold tabular-nums transition active:scale-[0.97] disabled:opacity-50 ${
                            active ? "bg-chalk text-ink" : "bg-black/40 text-chalk hover:bg-black/60"
                          }`}
                        >
                          {formatZoom(preset)}
                        </button>
                      );
                    })}
                  </div>

                  <span className="ml-auto shrink-0 text-xs font-semibold tabular-nums text-dim">
                    {formatZoom(zoom)}
                    {currentPlan.needsProcessor ? " · Digital" : currentPlan.nativeZoom !== null && Math.abs(zoom - 1) > 0.05 ? " · Native" : ""}
                  </span>
                </div>

                <div className="flex items-center gap-3">
                  <input
                    type="range"
                    aria-label="Zoom level"
                    disabled={switchingLens}
                    min={minZoom}
                    max={maxZoom}
                    step={0.1}
                    value={Number(zoom.toFixed(1))}
                    onChange={(e) => applyZoomTransform(Number(e.target.value), pan)}
                    className="h-2 w-full cursor-pointer accent-chalk disabled:opacity-50"
                  />
                  {isPanned && (
                    <button
                      type="button"
                      disabled={switchingLens}
                      onClick={() => applyZoomTransform(zoom, CENTER_PAN)}
                      className="h-8 shrink-0 rounded-full bg-black/50 px-3 text-xs font-semibold text-chalk active:scale-[0.97] disabled:opacity-50"
                    >
                      Recenter
                    </button>
                  )}
                </div>
                {currentPlan.needsProcessor && !isPanned && (
                  <p className="text-center text-xs text-dim">Pinch to zoom · drag picture to aim at the board</p>
                )}
              </>
            )}
          </div>
        )}

        <div className="flex items-center justify-between gap-3">
          <span
            className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-medium backdrop-blur ${isMicrophoneEnabled ? "bg-chalk text-ink" : "bg-ink/70 text-dim"}`}
          >
            <MicIcon off={!isMicrophoneEnabled} />
            {isMicrophoneEnabled ? "Mic on" : mic === "off" ? "Mic off" : "Mic on the iPad"}
          </span>
          <button
            type="button"
            disabled={switchingLens}
            onClick={() => void flip()}
            className="flex h-14 items-center gap-2 rounded-full bg-ink/70 px-5 font-semibold backdrop-blur active:scale-[0.97] disabled:opacity-50"
          >
            <CamIcon off={false} />
            {switchingLens ? "Switching…" : facing === "environment" ? "Use front camera" : "Use back camera"}
          </button>
        </div>
      </div>
    </main>
  );
}

/** Keeps the phone's screen on; iOS would otherwise lock it and stop the camera. */
function useWakeLock() {
  useEffect(() => {
    let lock: WakeLockSentinel | null = null;
    const take = () => {
      if (document.visibilityState !== "visible" || !("wakeLock" in navigator)) return;
      navigator.wakeLock
        .request("screen")
        .then((l) => {
          lock = l;
        })
        .catch(() => {});
    };
    take();
    document.addEventListener("visibilitychange", take);
    return () => {
      document.removeEventListener("visibilitychange", take);
      void lock?.release().catch(() => {});
    };
  }, []);
}

function Message({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <main className="locked safe-top safe-bottom fixed inset-0 flex flex-col items-center justify-center gap-5 px-6 text-center">
      {useContext(Logo)}
      <h1 className="font-display text-4xl font-extrabold">{title}</h1>
      <p className="max-w-sm text-lg text-dim">{body}</p>
      {children}
    </main>
  );
}
