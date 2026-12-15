import type { Track, TrackProcessor, VideoProcessorOptions } from "livekit-client";
import { type PanOffset, computeCropRect } from "./camera-controls";

export type DigitalZoomTransform = {
  digitalZoom: number;
  pan: PanOffset;
};

type VideoWithFrameCallback = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

/**
 * LiveKit video TrackProcessor that performs real-time digital crop zoom (with optional pan)
 * on an offscreen canvas so remote viewers receive the actual zoomed-in board image.
 *
 * Only attach this processor when digitalZoom > 1 so 1× and pure native-zoom streams stay
 * on the zero-copy hardware H.264 path.
 */
export class DigitalZoomProcessor implements TrackProcessor<Track.Kind.Video, VideoProcessorOptions> {
  name = "superdarts-digital-zoom";
  processedTrack?: MediaStreamTrack;
  /** The underlying raw camera MediaStreamTrack passed to init/restart. */
  sourceTrack?: MediaStreamTrack;

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private video: VideoWithFrameCallback | null = null;
  private rafId: number | null = null;
  private vfcId: number | null = null;
  private running = false;
  private onVideoReady: (() => void) | null = null;
  private transform: DigitalZoomTransform;
  private readonly fps: number;

  constructor(initial: DigitalZoomTransform, fps = 30) {
    this.transform = {
      digitalZoom: initial.digitalZoom,
      pan: { ...initial.pan },
    };
    this.fps = fps;
  }

  setTransform(next: DigitalZoomTransform): void {
    this.transform = {
      digitalZoom: next.digitalZoom,
      pan: { ...next.pan },
    };
  }

  async init(opts: VideoProcessorOptions): Promise<void> {
    this.stopLoop();
    this.attachSource(opts);

    const canvas = document.createElement("canvas");
    const settings = opts.track.getSettings?.();
    canvas.width = settings?.width && settings.width > 0 ? settings.width : 1280;
    canvas.height = settings?.height && settings.height > 0 ? settings.height : 720;

    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) throw new Error("Couldn't create 2D canvas context for digital zoom.");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";

    this.canvas = canvas;
    this.ctx = ctx;

    const stream = canvas.captureStream(this.fps);
    const [videoTrack] = stream.getVideoTracks();
    if (!videoTrack) throw new Error("Canvas captureStream did not produce a video track.");
    this.processedTrack = videoTrack;

    this.running = true;
    this.scheduleNextFrame();
  }

  async restart(opts: VideoProcessorOptions): Promise<void> {
    this.stopLoop();
    this.attachSource(opts);
    if (!this.canvas || !this.ctx || !this.processedTrack || this.processedTrack.readyState === "ended") {
      await this.init(opts);
      return;
    }
    this.running = true;
    this.scheduleNextFrame();
  }

  async destroy(): Promise<void> {
    this.stopLoop();
    this.detachVideoListeners();
    if (this.processedTrack) {
      this.processedTrack.stop();
      this.processedTrack = undefined;
    }
    this.sourceTrack = undefined;
    this.video = null;
    this.ctx = null;
    this.canvas = null;
  }

  private detachVideoListeners(): void {
    if (this.video && this.onVideoReady) {
      this.video.removeEventListener("loadeddata", this.onVideoReady);
      this.video.removeEventListener("playing", this.onVideoReady);
    }
    this.onVideoReady = null;
  }

  private attachSource(opts: VideoProcessorOptions): void {
    this.detachVideoListeners();
    this.sourceTrack = opts.track;
    const el = opts.element as VideoWithFrameCallback | undefined;
    if (!el) return;
    // Required on iOS Safari so the offscreen source video plays inline without fullscreening.
    el.playsInline = true;
    el.muted = true;
    this.video = el;
    // LiveKit attaches srcObject + calls play() right after init() resolves; re-kick the
    // draw loop once frames actually start arriving so Safari never stalls on an early rVFC.
    this.onVideoReady = () => {
      if (!this.running) return;
      this.cancelPendingFrame();
      this.drawFrame();
      this.scheduleNextFrame();
    };
    el.addEventListener("loadeddata", this.onVideoReady);
    el.addEventListener("playing", this.onVideoReady);
  }

  private cancelPendingFrame(): void {
    if (this.rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.vfcId !== null && this.video?.cancelVideoFrameCallback) {
      this.video.cancelVideoFrameCallback(this.vfcId);
      this.vfcId = null;
    }
  }

  private stopLoop(): void {
    this.running = false;
    this.cancelPendingFrame();
  }

  private scheduleNextFrame(): void {
    if (!this.running) return;
    if (this.video?.requestVideoFrameCallback) {
      this.vfcId = this.video.requestVideoFrameCallback(() => {
        this.vfcId = null;
        this.drawFrame();
        this.scheduleNextFrame();
      });
    } else if (typeof requestAnimationFrame === "function") {
      this.rafId = requestAnimationFrame(() => {
        this.rafId = null;
        this.drawFrame();
        this.scheduleNextFrame();
      });
    }
  }

  private drawFrame(): void {
    const video = this.video;
    const canvas = this.canvas;
    const ctx = this.ctx;
    if (!video || !canvas || !ctx) return;
    if (video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) return;

    // Keep output dimensions matched to the source camera orientation/resolution.
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
    }

    const { sx, sy, sw, sh } = computeCropRect(
      video.videoWidth,
      video.videoHeight,
      this.transform.digitalZoom,
      this.transform.pan,
    );
    ctx.drawImage(video, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
  }
}
