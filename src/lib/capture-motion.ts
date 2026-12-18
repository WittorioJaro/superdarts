/**
 * Lightweight browser-side motion & visit-settlement state machine for dart capture.
 * Operates on tiny downscaled grayscale frames (e.g. 160x120) so it costs <1ms per frame
 * and triggers full-res JPEG snapshots only when a dart lands or darts are pulled out.
 */

export type MotionPhase = "uninitialized" | "empty" | "in_motion" | "darts_in_board";

export type MotionConfig = {
  /** Mean absolute pixel difference (0..255) between consecutive frames to flag motion. */
  motionThreshold: number;
  /** Mean absolute pixel difference below which consecutive frames count as still. */
  settleThreshold: number;
  /** Consecutive still frames required before accepting a settled state (~300-400ms at 10fps). */
  settleFrames: number;
  /** Diff vs empty reference below which the board is considered cleared (empty). */
  emptyDiffThreshold: number;
  /** Minimum diff vs previous stable frame to count as a newly landed dart. */
  dartChangeThreshold: number;
  /** Maximum darts per physical visit before waiting for pull-out. */
  maxDartsPerVisit: number;
  /** Exponential moving average alpha for adapting empty reference to gradual lighting drift. */
  emptyAdaptAlpha: number;
};

export const DEFAULT_MOTION_CONFIG: MotionConfig = {
  motionThreshold: 4.5,
  settleThreshold: 2.2,
  settleFrames: 3,
  emptyDiffThreshold: 4.0,
  dartChangeThreshold: 2.8,
  maxDartsPerVisit: 3,
  emptyAdaptAlpha: 0.04,
};

export type MotionEvent =
  | { type: "none"; phase: MotionPhase; frameDiff: number; emptyDiff: number; dartCount: number }
  | { type: "motion_started"; phase: MotionPhase; frameDiff: number; emptyDiff: number; dartCount: number }
  | { type: "dart_settled"; phase: MotionPhase; dartNumber: number; frameDiff: number; emptyDiff: number; stableDiff: number }
  | { type: "board_cleared"; phase: MotionPhase; hadDarts: number; frameDiff: number; emptyDiff: number };

/** Mean absolute difference (0..255) between two equal-length grayscale buffers. */
export function meanAbsDiff(a: Uint8Array, b: Uint8Array): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / n;
}

/**
 * Fraction of pixels whose absolute difference exceeds `pixelDelta`.
 * More sensitive than whole-frame mean for thin darts that occupy ~1-3% of the board image.
 */
export function changedPixelScore(a: Uint8Array, b: Uint8Array, pixelDelta = 24): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let changed = 0;
  let weighted = 0;
  for (let i = 0; i < n; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (d >= pixelDelta) {
      changed++;
      weighted += d;
    }
  }
  // Combine pixel-count percentage and intensity so a single crisp dart scores ~4-15 cleanly.
  const pct = (changed / n) * 100;
  const meanChanged = changed > 0 ? weighted / changed : 0;
  return pct * (meanChanged / 50);
}

/** Convert RGBA ImageData buffer into a compact luminance Uint8Array. */
export function rgbaToGray(rgba: Uint8ClampedArray): Uint8Array {
  const n = Math.floor(rgba.length / 4);
  const out = new Uint8Array(n);
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    // Fast integer luminance approximation (0.299 R + 0.587 G + 0.114 B)
    out[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
  }
  return out;
}

export class CaptureMotionDetector {
  readonly config: MotionConfig;
  private phase: MotionPhase = "uninitialized";
  private emptyRef: Float32Array | null = null;
  private emptyRefU8: Uint8Array | null = null;
  private lastStable: Uint8Array | null = null;
  private prevFrame: Uint8Array | null = null;
  private stillCount = 0;
  private dartCount = 0;
  private sawMotion = false;

  constructor(overrides: Partial<MotionConfig> = {}) {
    this.config = { ...DEFAULT_MOTION_CONFIG, ...overrides };
  }

  get state(): { phase: MotionPhase; dartCount: number } {
    return { phase: this.phase, dartCount: this.dartCount };
  }

  /** Lock the current grayscale frame as the clean empty-board reference. */
  setEmptyReference(frame: Uint8Array): void {
    this.emptyRef = Float32Array.from(frame);
    this.emptyRefU8 = Uint8Array.from(frame);
    this.lastStable = Uint8Array.from(frame);
    this.prevFrame = Uint8Array.from(frame);
    this.phase = "empty";
    this.dartCount = 0;
    this.stillCount = 0;
    this.sawMotion = false;
  }

  /** Force-reset to empty using the most recent frame (e.g. manual "Mark empty" button). */
  markEmptyNow(): MotionEvent {
    const hadDarts = this.dartCount;
    if (this.prevFrame) {
      this.setEmptyReference(this.prevFrame);
    } else {
      this.phase = "empty";
      this.dartCount = 0;
      this.stillCount = 0;
      this.sawMotion = false;
    }
    return {
      type: "board_cleared",
      phase: this.phase,
      hadDarts,
      frameDiff: 0,
      emptyDiff: 0,
    };
  }

  private scoreChange(a: Uint8Array, b: Uint8Array): number {
    // Take the max of whole-frame MAD and localized dart-change score so both big hand waves
    // and small single-dart silhouettes register reliably.
    return Math.max(meanAbsDiff(a, b), changedPixelScore(a, b));
  }

  /** Process one grayscale frame and return any state transition event. */
  processFrame(frame: Uint8Array): MotionEvent {
    if (!this.emptyRef || !this.emptyRefU8 || !this.lastStable || !this.prevFrame) {
      this.setEmptyReference(frame);
      return { type: "none", phase: this.phase, frameDiff: 0, emptyDiff: 0, dartCount: 0 };
    }

    const frameDiff = this.scoreChange(frame, this.prevFrame);
    const emptyDiff = this.scoreChange(frame, this.emptyRefU8);
    this.prevFrame = Uint8Array.from(frame);

    // 1. Active motion detected (flying dart, walking in front, pulling darts).
    if (frameDiff >= this.config.motionThreshold) {
      const wasMoving = this.phase === "in_motion";
      this.phase = "in_motion";
      this.stillCount = 0;
      this.sawMotion = true;
      if (!wasMoving) {
        return {
          type: "motion_started",
          phase: this.phase,
          frameDiff,
          emptyDiff,
          dartCount: this.dartCount,
        };
      }
      return { type: "none", phase: this.phase, frameDiff, emptyDiff, dartCount: this.dartCount };
    }

    // 2. Frame is still. If we previously saw motion (or a quiet change from stable), wait to settle.
    const stableDiff = this.scoreChange(frame, this.lastStable);
    const pendingChange = this.sawMotion || stableDiff >= this.config.dartChangeThreshold;

    if (frameDiff <= this.config.settleThreshold) {
      if (!pendingChange) {
        // Quiet empty board: gently adapt emptyRef to slow ambient light changes.
        if (this.phase === "empty" && this.dartCount === 0 && emptyDiff < this.config.emptyDiffThreshold) {
          const alpha = this.config.emptyAdaptAlpha;
          for (let i = 0; i < this.emptyRef.length && i < frame.length; i++) {
            const v = this.emptyRef[i] * (1 - alpha) + frame[i] * alpha;
            this.emptyRef[i] = v;
            this.emptyRefU8[i] = Math.round(v);
          }
          this.lastStable = Uint8Array.from(this.emptyRefU8);
        }
        return { type: "none", phase: this.phase, frameDiff, emptyDiff, dartCount: this.dartCount };
      }

      this.stillCount += 1;
      if (this.stillCount < this.config.settleFrames) {
        return { type: "none", phase: this.phase, frameDiff, emptyDiff, dartCount: this.dartCount };
      }

      // Settled! Decide whether the board returned to empty or gained a new dart.
      this.stillCount = 0;
      this.sawMotion = false;

      if (emptyDiff <= this.config.emptyDiffThreshold) {
        const hadDarts = this.dartCount;
        this.dartCount = 0;
        this.phase = "empty";
        this.lastStable = Uint8Array.from(frame);
        if (hadDarts > 0) {
          return {
            type: "board_cleared",
            phase: this.phase,
            hadDarts,
            frameDiff,
            emptyDiff,
          };
        }
        return { type: "none", phase: this.phase, frameDiff, emptyDiff, dartCount: 0 };
      }

      if (stableDiff >= this.config.dartChangeThreshold && this.dartCount < this.config.maxDartsPerVisit) {
        this.dartCount += 1;
        this.phase = "darts_in_board";
        this.lastStable = Uint8Array.from(frame);
        return {
          type: "dart_settled",
          phase: this.phase,
          dartNumber: this.dartCount,
          frameDiff,
          emptyDiff,
          stableDiff,
        };
      }

      // Settled back without meaningful change (e.g. person walked past while darts stayed in).
      this.phase = this.dartCount > 0 ? "darts_in_board" : "empty";
      return { type: "none", phase: this.phase, frameDiff, emptyDiff, dartCount: this.dartCount };
    }

    // Mild motion between settleThreshold and motionThreshold: reset still counter.
    this.stillCount = 0;
    return { type: "none", phase: this.phase, frameDiff, emptyDiff, dartCount: this.dartCount };
  }
}
