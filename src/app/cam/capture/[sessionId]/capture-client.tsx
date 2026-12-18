"use client";

import { type ReactNode, type TouchEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type CameraLens,
  MAX_TOTAL_ZOOM,
  type NativeZoomRange,
  type PanOffset,
  ZOOM_PRESETS,
  applyNativeZoom,
  applyPanDelta,
  clamp,
  computeCropRect,
  computeDisplayedVideoSize,
  formatZoom,
  getZoomBounds,
  parseCameraDevices,
  pickDefaultLens,
  planZoom,
  readNativeZoomRange,
} from "@/lib/camera-controls";
import { CaptureMotionDetector, type MotionPhase, rgbaToGray } from "@/lib/capture-motion";
import { type BoardCalibration, mlApi, parseCaptureHash } from "@/lib/ml-client";

type Facing = "user" | "environment";

const CENTER_PAN: PanOffset = { x: 0, y: 0 };
const MOTION_W = 160;
const MOTION_H = 120;
const MOTION_INTERVAL_MS = 100;

type TouchGesture =
  | { kind: "pinch"; startDist: number; startZoom: number }
  | { kind: "pan"; lastX: number; lastY: number };

function touchDistance(a: { clientX: number; clientY: number }, b: { clientX: number; clientY: number }): number {
  return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
}

function makeCaptureId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `cap-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function withRetries<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      const msg = e instanceof Error ? e.message : "";
      // Never retry permanent 4xx errors (ended session, invalid token, bad request).
      if (/HTTP 4\d\d|has ended|Invalid/i.test(msg)) throw e;
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

export function CaptureClient({ sessionId, logo }: { sessionId: string; logo: ReactNode }) {
  const [conn, setConn] = useState<{ serverUrl: string; token: string } | null>(null);
  const [hashChecked, setHashChecked] = useState(false);
  const [started, setStarted] = useState(false);

  useEffect(() => {
    const parsed = parseCaptureHash(window.location.hash);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setConn(parsed);
    setHashChecked(true);
  }, []);

  if (!hashChecked) {
    return <Message logo={logo} title="Opening capture camera…" body="Reading session link." />;
  }
  if (!conn) {
    return (
      <Message
        logo={logo}
        title="Incomplete camera link"
        body="Scan the QR code from Superdarts again. Make sure you're connected to Tailscale."
      />
    );
  }
  if (!started) {
    return (
      <Message
        logo={logo}
        title="Dataset board camera"
        body="Point the phone at your dartboard, zoom/switch lenses to frame it cleanly, then tap Calibrate."
      >
        <button
          type="button"
          onClick={() => setStarted(true)}
          className="h-16 w-full max-w-xs rounded-2xl bg-treble font-display text-2xl font-bold text-ink transition active:scale-[0.98]"
        >
          Start camera
        </button>
        <p className="max-w-xs text-sm text-dim">
          Frames upload only to your homeserver over Tailscale when a dart lands or darts are pulled out.
        </p>
      </Message>
    );
  }

  return <CaptureLive sessionId={sessionId} serverUrl={conn.serverUrl} token={conn.token} />;
}

function CaptureLive({ sessionId, serverUrl, token }: { sessionId: string; serverUrl: string; token: string }) {
  const [facing, setFacing] = useState<Facing>("environment");
  const [lenses, setLenses] = useState<CameraLens[]>([]);
  const [activeDeviceId, setActiveDeviceId] = useState<string | null>(null);
  const [activeLabel, setActiveLabel] = useState<string>("");
  const [nativeRange, setNativeRange] = useState<NativeZoomRange | null>(null);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<PanOffset>(CENTER_PAN);
  const [switchingLens, setSwitchingLens] = useState(false);
  const [camError, setCamError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [videoDims, setVideoDims] = useState<{ w: number; h: number }>({ w: 1920, h: 1080 });

  // Calibration & capture state
  const [calibration, setCalibration] = useState<BoardCalibration | null>(null);
  const [calibrating, setCalibrating] = useState(false);
  const [monitoring, setMonitoring] = useState(false);
  const [phase, setPhase] = useState<MotionPhase>("uninitialized");
  const [dartCount, setDartCount] = useState(0);
  const [uploading, setUploading] = useState(false);
  const [pairedCount, setPairedCount] = useState(0);
  const [capturedVisits, setCapturedVisits] = useState(0);
  const [needsRecalibrate, setNeedsRecalibrate] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const motionCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const trackRef = useRef<MediaStreamTrack | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<TouchGesture | null>(null);
  const detectorRef = useRef<CaptureMotionDetector>(new CaptureMotionDetector());
  const uploadChainRef = useRef<Promise<void>>(Promise.resolve());
  const emptyBeforeBlobRef = useRef<Blob | null>(null);
  const activeCaptureIdRef = useRef<string>(makeCaptureId());
  const calibrationRef = useRef<BoardCalibration | null>(null);

  const zoomRef = useRef(zoom);
  const panRef = useRef(pan);
  const nativeRangeRef = useRef(nativeRange);
  const nativeFailedRef = useRef(false);
  const monitoringRef = useRef(monitoring);
  const activeLabelRef = useRef(activeLabel);

  useEffect(() => {
    monitoringRef.current = monitoring;
    activeLabelRef.current = activeLabel;
    calibrationRef.current = calibration;
  }, [monitoring, activeLabel, calibration]);

  const currentPlan = useMemo(() => planZoom(zoom, nativeRange, MAX_TOTAL_ZOOM, true), [zoom, nativeRange]);
  const { min: minZoom, max: maxZoom } = useMemo(() => getZoomBounds(nativeRange, MAX_TOTAL_ZOOM, true), [nativeRange]);
  const zoomPresets = useMemo(() => {
    const list: number[] = [];
    if (minZoom <= 0.6) list.push(0.5);
    for (const p of ZOOM_PRESETS) {
      if (p >= minZoom && p <= maxZoom) list.push(p);
    }
    return list;
  }, [minZoom, maxZoom]);

  const refreshDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setLenses(parseCameraDevices(devices));
    } catch {
      // Ignore enumeration failures.
    }
  }, []);

  const stopStream = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    trackRef.current = null;
  }, []);

  const openCamera = useCallback(
    async (constraints: MediaTrackConstraints) => {
      setCamError(null);
      setReady(false);
      stopStream();
      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { width: { ideal: 1920 }, height: { ideal: 1080 }, ...constraints },
        });
        const [track] = stream.getVideoTracks();
        if (!track) throw new Error("No video track");
        streamRef.current = stream;
        trackRef.current = track;

        const video = videoRef.current;
        if (video) {
          video.srcObject = stream;
          video.playsInline = true;
          video.muted = true;
          await video.play().catch(() => {});
        }

        const settings = track.getSettings?.();
        if (settings?.deviceId) setActiveDeviceId(settings.deviceId);
        if (settings?.facingMode === "user" || settings?.facingMode === "environment") {
          setFacing(settings.facingMode);
        }
        if (settings?.width && settings?.height) {
          setVideoDims({ w: settings.width, h: settings.height });
        }
        setActiveLabel(track.label || "Phone camera");
        nativeFailedRef.current = false;
        const range = readNativeZoomRange(track);
        nativeRangeRef.current = range;
        setNativeRange(range);
        zoomRef.current = 1;
        panRef.current = CENTER_PAN;
        setZoom(1);
        setPan(CENTER_PAN);
        setReady(true);
        void refreshDevices();
      } catch (e) {
        const name = e instanceof Error ? e.name : "";
        setCamError(
          name === "NotAllowedError"
            ? "Camera access is blocked. Allow Safari to use the camera in Settings and try again."
            : "Couldn't start the camera. Close other apps using it and try again.",
        );
      }
    },
    [refreshDevices, stopStream],
  );

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void openCamera({ facingMode: "environment" });
    return () => stopStream();
  }, [openCamera, stopStream]);

  useWakeLock();

  // Render cropped preview onto the visible canvas so what you see matches OpenCV pixel-for-pixel.
  useEffect(() => {
    if (!ready) return;
    let rafId = 0;
    const render = () => {
      const video = videoRef.current;
      const canvas = previewCanvasRef.current;
      if (video && canvas && video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
          const hadCal = calibrationRef.current !== null && canvas.width > 0 && canvas.height > 0;
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          setVideoDims({ w: video.videoWidth, h: video.videoHeight });
          // Phone rotated / resolution changed: pause monitoring immediately so we never upload
          // frames against a stale calibration geometry.
          if (hadCal) {
            setMonitoring(false);
            setNeedsRecalibrate(true);
          }
        }
        const ctx = canvas.getContext("2d", { alpha: false });
        if (ctx) {
          const plan = planZoom(zoomRef.current, nativeFailedRef.current ? null : nativeRangeRef.current, MAX_TOTAL_ZOOM, true);
          const { sx, sy, sw, sh } = computeCropRect(video.videoWidth, video.videoHeight, plan.digitalZoom, panRef.current);
          ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
        }
      }
      rafId = requestAnimationFrame(render);
    };
    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [ready]);

  /** Capture a full-res JPEG blob matching the exact current native+digital crop. */
  const snapshotJpeg = useCallback(async (quality = 0.88): Promise<Blob | null> => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
    if (!captureCanvasRef.current) captureCanvasRef.current = document.createElement("canvas");
    const canvas = captureCanvasRef.current;
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return null;
    const plan = planZoom(zoomRef.current, nativeFailedRef.current ? null : nativeRangeRef.current, MAX_TOTAL_ZOOM, true);
    const { sx, sy, sw, sh } = computeCropRect(video.videoWidth, video.videoHeight, plan.digitalZoom, panRef.current);
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
    return new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", quality));
  }, []);

  /** Sample current cropped frame into a 160x120 grayscale Uint8Array for fast motion detection. */
  const sampleGrayFrame = useCallback((): Uint8Array | null => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return null;
    if (!motionCanvasRef.current) {
      const c = document.createElement("canvas");
      c.width = MOTION_W;
      c.height = MOTION_H;
      motionCanvasRef.current = c;
    }
    const ctx = motionCanvasRef.current.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    const plan = planZoom(zoomRef.current, nativeFailedRef.current ? null : nativeRangeRef.current, MAX_TOTAL_ZOOM, true);
    const { sx, sy, sw, sh } = computeCropRect(video.videoWidth, video.videoHeight, plan.digitalZoom, panRef.current);
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, MOTION_W, MOTION_H);
    const data = ctx.getImageData(0, 0, MOTION_W, MOTION_H).data;
    return rgbaToGray(data);
  }, []);

  const enqueueUpload = useCallback((fn: () => Promise<void>) => {
    setUploading(true);
    uploadChainRef.current = uploadChainRef.current
      .then(fn)
      .catch((e) => setProblem(e instanceof Error ? e.message : "Upload failed"))
      .finally(() => setUploading(false));
  }, []);

  // 10 fps motion & settlement loop while monitoring is active.
  useEffect(() => {
    if (!ready || !monitoring) return;
    const id = window.setInterval(() => {
      const gray = sampleGrayFrame();
      if (!gray) return;
      const ev = detectorRef.current.processFrame(gray);
      setPhase(ev.phase);
      setDartCount(detectorRef.current.state.dartCount);

      if (ev.type === "dart_settled") {
        const dartNum = ev.dartNumber;
        if (dartNum === 1) {
          activeCaptureIdRef.current = makeCaptureId();
        }
        const captureId = activeCaptureIdRef.current;
        const emptyBefore = dartNum === 1 ? emptyBeforeBlobRef.current : null;
        void snapshotJpeg().then((blob) => {
          if (!blob) return;
          enqueueUpload(async () => {
            if (emptyBefore) {
              await withRetries(() =>
                mlApi.uploadFrame(serverUrl, sessionId, token, "empty_before", emptyBefore, {
                  clientCaptureId: captureId,
                  cameraLabel: activeLabelRef.current,
                  zoom: zoomRef.current,
                }),
              );
            }
            await withRetries(() =>
              mlApi.uploadFrame(serverUrl, sessionId, token, "dart", blob, {
                clientCaptureId: captureId,
                dartIndex: dartNum,
                motionMeta: { dartNumber: dartNum, emptyDiff: ev.emptyDiff, stableDiff: ev.stableDiff, ts: Date.now() },
                cameraLabel: activeLabelRef.current,
                zoom: zoomRef.current,
              }),
            );
          });
        });
      } else if (ev.type === "board_cleared" && ev.hadDarts > 0) {
        const captureId = activeCaptureIdRef.current;
        activeCaptureIdRef.current = makeCaptureId();
        void snapshotJpeg().then((blob) => {
          if (!blob) return;
          emptyBeforeBlobRef.current = blob;
          enqueueUpload(async () => {
            await withRetries(() =>
              mlApi.uploadFrame(serverUrl, sessionId, token, "empty_after", blob, {
                clientCaptureId: captureId,
                motionMeta: { hadDarts: ev.hadDarts, emptyDiff: ev.emptyDiff, ts: Date.now() },
                cameraLabel: activeLabelRef.current,
                zoom: zoomRef.current,
              }),
            );
            setCapturedVisits((n) => n + 1);
          });
        });
      }
    }, MOTION_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [ready, monitoring, sampleGrayFrame, snapshotJpeg, enqueueUpload, serverUrl, sessionId, token]);

  // Periodic heartbeat so the tablet sees live phone status & paired counts.
  useEffect(() => {
    if (!ready) return;
    let live = true;
    const beat = async () => {
      try {
        await mlApi.heartbeat(serverUrl, sessionId, token, {
          camera_label: activeLabelRef.current,
          zoom: zoomRef.current,
          active_state: monitoringRef.current ? (detectorRef.current.state.dartCount > 0 ? `dart_${detectorRef.current.state.dartCount}` : "empty") : "framing",
        });
        const st = await mlApi.sessionStatus(serverUrl, sessionId, { captureToken: token });
        if (live) setPairedCount(st.counts.paired);
      } catch {
        // Ignore transient network blips.
      }
    };
    void beat();
    const id = window.setInterval(() => void beat(), 6000);
    return () => {
      live = false;
      window.clearInterval(id);
    };
  }, [ready, serverUrl, sessionId, token]);

  const applyZoom = useCallback((nextZoom: number, nextPan: PanOffset) => {
    const range = nativeFailedRef.current ? null : nativeRangeRef.current;
    const bounds = getZoomBounds(range, MAX_TOTAL_ZOOM, true);
    const clamped = clamp(nextZoom, bounds.min, bounds.max);
    const plan = planZoom(clamped, range, MAX_TOTAL_ZOOM, true);
    const effPan = plan.needsProcessor ? { x: clamp(nextPan.x, -1, 1), y: clamp(nextPan.y, -1, 1) } : CENTER_PAN;

    zoomRef.current = clamped;
    panRef.current = effPan;
    setZoom(clamped);
    setPan(effPan);
    if (calibration) {
      // Pause monitoring immediately so zoom/pan motion isn't mistaken for a landed dart.
      setMonitoring(false);
      setNeedsRecalibrate(true);
    }

    if (plan.nativeZoom !== null && trackRef.current) {
      void applyNativeZoom(trackRef.current, plan.nativeZoom).then((ok) => {
        if (!ok) {
          nativeFailedRef.current = true;
          nativeRangeRef.current = null;
          setNativeRange(null);
          const fb = getZoomBounds(null, MAX_TOTAL_ZOOM, true);
          const fixed = clamp(zoomRef.current, fb.min, fb.max);
          zoomRef.current = fixed;
          setZoom(fixed);
        }
      });
    }
  }, [calibration]);

  async function selectLens(lens: CameraLens) {
    if (switchingLens || lens.deviceId === activeDeviceId) return;
    setSwitchingLens(true);
    setMonitoring(false);
    setCalibration(null);
    setNeedsRecalibrate(false);
    setProblem(null);
    try {
      await openCamera({ deviceId: { exact: lens.deviceId } });
    } catch {
      await openCamera({ deviceId: lens.deviceId });
    } finally {
      setSwitchingLens(false);
    }
  }

  async function flip() {
    if (switchingLens) return;
    const next: Facing = facing === "environment" ? "user" : "environment";
    const target = pickDefaultLens(lenses, next === "user" ? "front" : "back");
    if (target) {
      await selectLens(target);
      return;
    }
    setSwitchingLens(true);
    setMonitoring(false);
    setCalibration(null);
    await openCamera({ facingMode: next });
    setSwitchingLens(false);
  }

  async function runCalibration() {
    if (!ready || calibrating) return;
    setCalibrating(true);
    setProblem(null);
    try {
      const blob = await snapshotJpeg(0.92);
      const gray = sampleGrayFrame();
      if (!blob || !gray) throw new Error("Camera frame not ready yet.");
      const res = await mlApi.calibrate(serverUrl, sessionId, token, blob, activeLabelRef.current, zoomRef.current);
      setCalibration(res.calibration);
      setNeedsRecalibrate(false);
      emptyBeforeBlobRef.current = blob;
      detectorRef.current.setEmptyReference(gray);
      setPhase("empty");
      setDartCount(0);
      setMonitoring(true);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Calibration failed. Check Tailscale connection.");
    } finally {
      setCalibrating(false);
    }
  }

  async function rotateCal(steps: number) {
    if (!calibration) return;
    try {
      const res = await mlApi.rotateCalibration(serverUrl, sessionId, token, steps);
      setCalibration(res.calibration);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Couldn't rotate calibration.");
    }
  }

  function markEmpty() {
    const hadDarts = detectorRef.current.state.dartCount;
    const captureId = activeCaptureIdRef.current;
    activeCaptureIdRef.current = makeCaptureId();

    const gray = sampleGrayFrame();
    if (gray) {
      detectorRef.current.setEmptyReference(gray);
    } else {
      detectorRef.current.markEmptyNow();
    }
    setPhase("empty");
    setDartCount(0);

    void snapshotJpeg().then((blob) => {
      if (!blob) return;
      emptyBeforeBlobRef.current = blob;
      if (hadDarts > 0) {
        // Finalize the open capture on the server so the next visit's darts don't append to it.
        enqueueUpload(async () => {
          await withRetries(() =>
            mlApi.uploadFrame(serverUrl, sessionId, token, "empty_after", blob, {
              clientCaptureId: captureId,
              motionMeta: { hadDarts, manualEmpty: true, ts: Date.now() },
              cameraLabel: activeLabelRef.current,
              zoom: zoomRef.current,
            }),
          );
          setCapturedVisits((n) => n + 1);
        });
      }
    });
  }

  async function discardLast() {
    try {
      await mlApi.discardLastCapture(serverUrl, sessionId, { captureToken: token });
      markEmpty();
      setProblem(null);
    } catch (e) {
      setProblem(e instanceof Error ? e.message : "Couldn't discard last capture.");
    }
  }

  function onTouchStart(e: TouchEvent<HTMLDivElement>) {
    if (!ready || switchingLens) return;
    if (e.touches.length === 2) {
      const dist = touchDistance(e.touches[0], e.touches[1]);
      if (dist > 0) gestureRef.current = { kind: "pinch", startDist: dist, startZoom: zoomRef.current };
    } else if (e.touches.length === 1 && currentPlan.needsProcessor) {
      gestureRef.current = { kind: "pan", lastX: e.touches[0].clientX, lastY: e.touches[0].clientY };
    } else {
      gestureRef.current = null;
    }
  }

  function onTouchMove(e: TouchEvent<HTMLDivElement>) {
    const g = gestureRef.current;
    if (!g || switchingLens) return;
    if (g.kind === "pinch" && e.touches.length === 2) {
      const dist = touchDistance(e.touches[0], e.touches[1]);
      if (dist > 0 && g.startDist > 0) {
        const nextZoom = clamp(g.startZoom * (dist / g.startDist), minZoom, maxZoom);
        applyZoom(Math.round(nextZoom * 20) / 20, panRef.current);
      }
    } else if (g.kind === "pan" && e.touches.length === 1 && currentPlan.needsProcessor) {
      const rect = viewportRef.current?.getBoundingClientRect();
      if (!rect) return;
      const dx = e.touches[0].clientX - g.lastX;
      const dy = e.touches[0].clientY - g.lastY;
      g.lastX = e.touches[0].clientX;
      g.lastY = e.touches[0].clientY;
      const displayed = computeDisplayedVideoSize(rect.width, rect.height, videoDims.w, videoDims.h);
      const nextPan = applyPanDelta(panRef.current, dx, dy, displayed.width, displayed.height, currentPlan.digitalZoom, facing === "user");
      applyZoom(zoomRef.current, nextPan);
    }
  }

  function onTouchEnd(e: TouchEvent<HTMLDivElement>) {
    if (e.touches.length === 0) gestureRef.current = null;
  }

  const visibleLenses = useMemo(() => {
    const list = lenses.filter((l) => (facing === "user" ? l.facing === "front" : l.facing !== "front"));
    return list.length > 1 ? list : [];
  }, [lenses, facing]);
  const isPanned = Math.abs(pan.x) > 0.01 || Math.abs(pan.y) > 0.01;

  const statusText = !ready
    ? "Starting camera…"
    : calibrating
      ? "Calibrating…"
      : !monitoring
        ? "Frame empty board"
        : uploading
          ? "Uploading…"
          : phase === "in_motion"
            ? "Motion…"
            : dartCount > 0
              ? `${dartCount} ${dartCount === 1 ? "dart" : "darts"} in board`
              : "Watching · empty";

  return (
    <main className="locked fixed inset-0 flex flex-col bg-black">
      {/* Hidden source video element feeding the cropped preview & capture canvases */}
      <video ref={videoRef} playsInline muted className="hidden" />

      <div
        ref={viewportRef}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        onTouchCancel={() => {
          gestureRef.current = null;
        }}
        className="absolute inset-0 flex items-center justify-center touch-none"
      >
        {camError ? (
          <div className="flex flex-col items-center gap-4 p-8 text-center">
            <p className="max-w-sm text-lg text-chalk">{camError}</p>
            <button
              type="button"
              onClick={() => void openCamera({ facingMode: facing })}
              className="h-14 rounded-2xl bg-chalk px-8 font-display text-xl font-bold text-ink"
            >
              Try again
            </button>
          </div>
        ) : (
          <div
            className="relative max-h-full max-w-full"
            style={{ aspectRatio: `${videoDims.w} / ${videoDims.h}` }}
          >
            <canvas
              ref={previewCanvasRef}
              className={`h-full w-full object-contain ${facing === "user" ? "-scale-x-100" : ""}`}
            />
            {calibration && !needsRecalibrate && (
              <WireframeOverlay calibration={calibration} mirrored={facing === "user"} />
            )}
          </div>
        )}
      </div>

      {/* Top status bar */}
      <div className="safe-top pointer-events-none relative flex items-start justify-between gap-2 px-4">
        <span
          className={`flex items-center gap-2 rounded-full px-4 py-2 text-sm font-semibold backdrop-blur ${
            monitoring ? "bg-treble/90 text-ink" : "bg-ink/75 text-chalk"
          }`}
        >
          <span className={`h-2.5 w-2.5 rounded-full ${monitoring ? "animate-pulse bg-ink" : "bg-brass"}`} />
          {statusText}
        </span>
        <span className="rounded-full bg-ink/75 px-3.5 py-2 text-xs font-semibold tabular-nums backdrop-blur">
          {pairedCount} paired · {capturedVisits} captured
        </span>
      </div>

      {/* Bottom controls */}
      <div className="safe-bottom relative mt-auto flex flex-col gap-2.5 px-4">
        {problem && (
          <p role="alert" className="rounded-2xl bg-double px-4 py-2.5 text-center text-sm font-medium">
            {problem}
          </p>
        )}

        {needsRecalibrate && (
          <div className="flex items-center justify-between gap-3 rounded-2xl bg-brass/90 px-4 py-2 text-sm font-semibold text-ink">
            <span>Framing changed — recalibrate on empty board.</span>
            <button
              type="button"
              onClick={() => void runCalibration()}
              className="rounded-full bg-ink px-3 py-1 text-xs font-bold text-chalk"
            >
              Recalibrate
            </button>
          </div>
        )}

        {ready && (
          <div className="flex flex-col gap-2 rounded-2xl bg-ink/75 p-3 backdrop-blur">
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
                      onClick={() => void selectLens(lens)}
                      className={`h-8 shrink-0 rounded-full px-3 text-xs font-semibold transition disabled:opacity-50 ${
                        active ? "bg-chalk text-ink" : "bg-black/40 text-chalk"
                      }`}
                    >
                      {lens.shortLabel}
                    </button>
                  );
                })}
              </div>
            )}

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
                      onClick={() => applyZoom(preset, preset <= 1 ? CENTER_PAN : pan)}
                      className={`h-8 min-w-10 shrink-0 rounded-full px-2.5 text-xs font-semibold tabular-nums transition ${
                        active ? "bg-chalk text-ink" : "bg-black/40 text-chalk"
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
                onChange={(e) => applyZoom(Number(e.target.value), pan)}
                className="h-2 w-full cursor-pointer accent-chalk"
              />
              {isPanned && (
                <button
                  type="button"
                  onClick={() => applyZoom(zoom, CENTER_PAN)}
                  className="h-8 shrink-0 rounded-full bg-black/50 px-3 text-xs font-semibold text-chalk"
                >
                  Recenter
                </button>
              )}
            </div>
          </div>
        )}

        {/* Primary capture action bar */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={!ready || calibrating}
            onClick={() => void runCalibration()}
            className={`h-13 flex-1 rounded-2xl px-4 font-display text-lg font-bold transition active:scale-[0.98] disabled:opacity-50 ${
              monitoring ? "bg-ink/80 text-chalk backdrop-blur" : "bg-treble text-ink"
            }`}
          >
            {calibrating
              ? "Detecting board…"
              : calibration
                ? `Recalibrate (${Math.round(calibration.confidence * 100)}%)`
                : "Auto-calibrate & start"}
          </button>

          {calibration && (
            <>
              <button
                type="button"
                onClick={() => void rotateCal(-2)}
                title="Rotate calibration grid counter-clockwise by 2 sectors (36°, preserving red/green parity)"
                className="h-13 rounded-2xl bg-ink/80 px-3 text-sm font-semibold text-chalk backdrop-blur active:scale-[0.97]"
              >
                ↺ 36°
              </button>
              <button
                type="button"
                onClick={() => void rotateCal(2)}
                title="Rotate calibration grid clockwise by 2 sectors (36°, preserving red/green parity)"
                className="h-13 rounded-2xl bg-ink/80 px-3 text-sm font-semibold text-chalk backdrop-blur active:scale-[0.97]"
              >
                ↻ 36°
              </button>
            </>
          )}

          {monitoring && (
            <>
              <button
                type="button"
                onClick={markEmpty}
                className="h-13 rounded-2xl bg-ink/80 px-3.5 text-sm font-semibold text-chalk backdrop-blur active:scale-[0.97]"
              >
                Mark empty
              </button>
              <button
                type="button"
                onClick={() => void discardLast()}
                className="h-13 rounded-2xl bg-double/85 px-3.5 text-sm font-semibold text-chalk backdrop-blur active:scale-[0.97]"
              >
                Discard
              </button>
            </>
          )}

          <button
            type="button"
            disabled={switchingLens}
            onClick={() => void flip()}
            className="h-13 rounded-2xl bg-ink/80 px-3.5 text-sm font-semibold text-chalk backdrop-blur active:scale-[0.97] disabled:opacity-50"
          >
            {facing === "environment" ? "Front" : "Back"}
          </button>
        </div>
      </div>
    </main>
  );
}

function WireframeOverlay({ calibration, mirrored }: { calibration: BoardCalibration; mirrored: boolean }) {
  const wf = calibration.wireframe;
  const poly = (pts: [number, number][] | undefined) => (pts ?? []).map(([x, y]) => `${x},${y}`).join(" ");
  const twenty = wf.labels.find((l) => l.n === 20);

  return (
    <svg
      aria-label={`Board calibration overlay (${Math.round(calibration.confidence * 100)}% confidence)`}
      viewBox="0 0 1 1"
      preserveAspectRatio="none"
      className={`pointer-events-none absolute inset-0 h-full w-full ${mirrored ? "-scale-x-100" : ""}`}
    >
      <polygon points={poly(wf.rings.double_out)} fill="none" stroke="#22c55e" strokeWidth="0.004" strokeOpacity="0.9" />
      <polygon points={poly(wf.rings.double_in)} fill="none" stroke="#22c55e" strokeWidth="0.0025" strokeOpacity="0.7" />
      <polygon points={poly(wf.rings.treble_out)} fill="none" stroke="#22c55e" strokeWidth="0.003" strokeOpacity="0.85" />
      <polygon points={poly(wf.rings.treble_in)} fill="none" stroke="#22c55e" strokeWidth="0.0025" strokeOpacity="0.7" />
      <polygon points={poly(wf.rings.outer_bull)} fill="none" stroke="#facc15" strokeWidth="0.003" strokeOpacity="0.9" />
      <polygon points={poly(wf.rings.bull)} fill="none" stroke="#ef4444" strokeWidth="0.003" strokeOpacity="0.95" />
      {wf.spokes.map(([a, b], i) => (
        <line key={i} x1={a[0]} y1={a[1]} x2={b[0]} y2={b[1]} stroke="#22c55e" strokeWidth="0.002" strokeOpacity="0.55" />
      ))}
      {twenty && (
        <text
          x={twenty.pos[0]}
          y={twenty.pos[1]}
          textAnchor="middle"
          dominantBaseline="central"
          fontSize="0.045"
          fontWeight="800"
          fill="#22c55e"
        >
          20
        </text>
      )}
    </svg>
  );
}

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

function Message({ logo, title, body, children }: { logo: ReactNode; title: string; body: string; children?: ReactNode }) {
  return (
    <main className="locked safe-top safe-bottom fixed inset-0 flex flex-col items-center justify-center gap-5 px-6 text-center">
      {logo}
      <h1 className="font-display text-4xl font-extrabold">{title}</h1>
      <p className="max-w-sm text-lg text-dim">{body}</p>
      {children}
    </main>
  );
}
