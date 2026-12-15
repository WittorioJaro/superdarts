/**
 * Pure camera lens & zoom helpers shared by the phone board camera (online rooms
 * and local capture). Kept free of React/LiveKit so it can be unit-tested cleanly.
 */

export type LensFacing = "back" | "front" | "unknown";
export type LensKind = "ultra-wide" | "wide" | "telephoto" | "multi" | "front" | "other";

export type CameraLens = {
  deviceId: string;
  label: string;
  shortLabel: string;
  facing: LensFacing;
  kind: LensKind;
};

export type NativeZoomRange = {
  min: number;
  max: number;
  step: number;
  current: number;
};

export type ZoomPlan = {
  /** Requested total zoom clamped to [minZoom, maxZoom]. */
  totalZoom: number;
  /** Hardware zoom to apply via track.applyConstraints, or null if unsupported. */
  nativeZoom: number | null;
  /** Digital crop multiplier applied on top of native zoom (>= 1). */
  digitalZoom: number;
  /** True when the digital crop processor needs to be active. */
  needsProcessor: boolean;
};

export type CropRect = {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
};

export type PanOffset = {
  /** Normalized horizontal pan in [-1, 1], where 0 is centered. */
  x: number;
  /** Normalized vertical pan in [-1, 1], where 0 is centered. */
  y: number;
};

export const MAX_TOTAL_ZOOM = 5;
export const MAX_NATIVE_ZOOM = 10;
export const MIN_TOTAL_ZOOM = 1;
export const ZOOM_PRESETS = [1, 1.5, 2, 3, 4] as const;

type MediaDeviceLike = Pick<MediaDeviceInfo, "deviceId" | "kind" | "label">;

type TrackWithZoom = {
  getCapabilities?: () => MediaTrackCapabilities & { zoom?: { min?: number; max?: number; step?: number } };
  getSettings?: () => MediaTrackSettings & { zoom?: number; facingMode?: string; deviceId?: string };
  applyConstraints?: (constraints?: MediaTrackConstraints & { advanced?: Array<Record<string, unknown>> }) => Promise<void>;
};

const KIND_ORDER: Record<LensKind, number> = {
  "ultra-wide": 0,
  wide: 1,
  telephoto: 2,
  multi: 3,
  other: 4,
  front: 5,
};

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function classifyFacing(label: string): LensFacing {
  const lower = label.toLowerCase();
  if (/\b(front|user|selfie|facetime|truedepth)\b/.test(lower)) return "front";
  if (/\b(back|rear|environment|world)\b/.test(lower)) return "back";
  return "unknown";
}

function classifyKind(label: string, facing: LensFacing): LensKind {
  if (facing === "front") return "front";
  const lower = label.toLowerCase();
  if (/dual|triple|quad|multi/.test(lower)) return "multi";
  if (/ultra[\s-]?wide|0\.5x/.test(lower)) return "ultra-wide";
  if (/tele(photo)?|periscope|zoom/.test(lower)) return "telephoto";
  if (/\bwide\b|back camera|rear camera|facing back/.test(lower)) return "wide";
  return "other";
}

function baseShortLabel(label: string, kind: LensKind, facing: LensFacing): string {
  const lower = label.toLowerCase();
  if (kind === "front") return "Front";
  if (kind === "ultra-wide") return "0.5×";
  if (kind === "telephoto") {
    const mult = lower.match(/(?:^|[^0-9.])([2-9](?:\.[0-9]+)?|10)\s*x\b/);
    return mult ? `${mult[1]}× Tele` : "Tele";
  }
  if (kind === "multi") return "Auto";
  if (kind === "wide") return "1×";
  if (/\bmacro\b/.test(lower)) return "Macro";
  return facing === "back" ? "Back" : "Cam";
}

/**
 * Extracts, classifies, sorts, and assigns unique compact pill labels to available video cameras.
 */
export function parseCameraDevices(devices: readonly MediaDeviceLike[]): CameraLens[] {
  const seen = new Set<string>();
  const raw: Array<Omit<CameraLens, "shortLabel"> & { baseLabel: string; index: number }> = [];

  for (const d of devices) {
    if (d.kind !== "videoinput") continue;
    if (!d.deviceId || seen.has(d.deviceId)) continue;
    seen.add(d.deviceId);
    const label = d.label.trim();
    const facing = classifyFacing(label);
    const kind = classifyKind(label, facing);
    raw.push({
      deviceId: d.deviceId,
      label: label || `Camera ${raw.length + 1}`,
      facing,
      kind,
      baseLabel: baseShortLabel(label, kind, facing),
      index: raw.length,
    });
  }

  raw.sort((a, b) => {
    const facingDiff = (a.facing === "front" ? 1 : 0) - (b.facing === "front" ? 1 : 0);
    if (facingDiff !== 0) return facingDiff;
    const kindDiff = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDiff !== 0) return kindDiff;
    return a.index - b.index;
  });

  // Deduplicate pill labels (e.g. Android often exposes multiple "camera2 N, facing back" entries).
  const counts = new Map<string, number>();
  for (const item of raw) {
    counts.set(item.baseLabel, (counts.get(item.baseLabel) ?? 0) + 1);
  }
  const seenLabel = new Map<string, number>();

  return raw.map((item) => {
    const total = counts.get(item.baseLabel) ?? 1;
    let shortLabel = item.baseLabel;
    if (total > 1) {
      const n = (seenLabel.get(item.baseLabel) ?? 0) + 1;
      seenLabel.set(item.baseLabel, n);
      shortLabel = item.baseLabel === "1×" ? `Back ${n}` : `${item.baseLabel} ${n}`;
    }
    return {
      deviceId: item.deviceId,
      label: item.label,
      shortLabel,
      facing: item.facing,
      kind: item.kind,
    };
  });
}

/**
 * Picks the best matching lens for a target facing direction when toggling Front/Back.
 */
export function pickDefaultLens(lenses: readonly CameraLens[], facing: "back" | "front"): CameraLens | null {
  const candidates = lenses.filter((l) => l.facing === facing);
  if (candidates.length === 0) return null;
  if (facing === "front") return candidates[0] ?? null;
  // Prefer main wide or multi-lens camera over ultra-wide/telephoto by default.
  return (
    candidates.find((l) => l.kind === "wide") ??
    candidates.find((l) => l.kind === "multi") ??
    candidates[0] ??
    null
  );
}

/**
 * Safely reads native hardware zoom capabilities from a MediaStreamTrack.
 * Returns null if the browser or lens does not expose controllable zoom.
 */
export function readNativeZoomRange(track: TrackWithZoom | null | undefined): NativeZoomRange | null {
  if (!track) return null;
  let caps: { zoom?: { min?: number; max?: number; step?: number } } | undefined;
  try {
    caps = track.getCapabilities?.();
  } catch {
    return null;
  }
  const z = caps?.zoom;
  if (!z || typeof z.min !== "number" || typeof z.max !== "number") return null;
  if (!Number.isFinite(z.min) || !Number.isFinite(z.max) || z.min <= 0 || z.max <= z.min) return null;

  const step = typeof z.step === "number" && Number.isFinite(z.step) && z.step > 0 ? z.step : 0.1;
  let current = Math.max(z.min, 1);
  try {
    const s = track.getSettings?.();
    if (typeof s?.zoom === "number" && Number.isFinite(s.zoom)) {
      current = clamp(s.zoom, z.min, z.max);
    }
  } catch {
    // Ignore getSettings errors and use fallback current.
  }

  return { min: z.min, max: z.max, step, current };
}

function snapToStep(value: number, min: number, max: number, step: number): number {
  if (step <= 0 || !Number.isFinite(step)) return clamp(value, min, max);
  const snapped = min + Math.round((value - min) / step) * step;
  // Round away floating point noise (e.g. 1.3000000000000003).
  return clamp(Number(snapped.toFixed(4)), min, max);
}

/**
 * Effective zoom slider bounds for the given native range and digital-zoom availability.
 */
export function getZoomBounds(
  nativeRange: NativeZoomRange | null,
  maxTotalZoom = MAX_TOTAL_ZOOM,
  allowDigital = true,
): { min: number; max: number } {
  const min = nativeRange && nativeRange.min < MIN_TOTAL_ZOOM ? nativeRange.min : MIN_TOTAL_ZOOM;
  const cappedNativeMax = nativeRange ? Math.min(nativeRange.max, MAX_NATIVE_ZOOM) : MIN_TOTAL_ZOOM;
  const max = allowDigital ? Math.max(maxTotalZoom, cappedNativeMax) : Math.max(min, cappedNativeMax);
  return { min, max };
}

/**
 * Splits a requested total zoom into native hardware zoom (preferred for quality)
 * plus digital crop zoom (only engaged above hardware max, or when native zoom
 * is unavailable).
 */
export function planZoom(
  requestedZoom: number,
  nativeRange: NativeZoomRange | null,
  maxTotalZoom = MAX_TOTAL_ZOOM,
  allowDigital = true,
): ZoomPlan {
  const { min: minZoom, max: effectiveMax } = getZoomBounds(nativeRange, maxTotalZoom, allowDigital);
  const totalZoom = clamp(requestedZoom, minZoom, effectiveMax);

  if (!nativeRange) {
    const digitalZoom = allowDigital ? Math.max(1, totalZoom) : 1;
    return {
      totalZoom: allowDigital ? totalZoom : 1,
      nativeZoom: null,
      digitalZoom,
      needsProcessor: digitalZoom > 1.005,
    };
  }

  const cappedNativeMax = Math.min(nativeRange.max, MAX_NATIVE_ZOOM);

  // Stay strictly on the hardware path whenever the request is within hardware reach,
  // so rounding to hardware step never flickers the canvas processor on and off.
  if (!allowDigital || totalZoom <= cappedNativeMax + 1e-6) {
    const nativeZoom = snapToStep(totalZoom, nativeRange.min, cappedNativeMax, nativeRange.step);
    return {
      totalZoom,
      nativeZoom,
      digitalZoom: 1,
      needsProcessor: false,
    };
  }

  const nativeZoom = snapToStep(cappedNativeMax, nativeRange.min, cappedNativeMax, nativeRange.step);
  const rawDigital = totalZoom / Math.max(nativeZoom, 0.1);
  const digitalZoom = rawDigital > 1.005 ? rawDigital : 1;

  return {
    totalZoom,
    nativeZoom,
    digitalZoom,
    needsProcessor: digitalZoom > 1.005,
  };
}

/**
 * Computes the rendered size of an `object-contain` video inside a viewport so
 * touch panning tracks 1:1 with the visible picture even when letterboxed.
 */
export function computeDisplayedVideoSize(
  viewportWidth: number,
  viewportHeight: number,
  videoWidth: number,
  videoHeight: number,
): { width: number; height: number } {
  if (viewportWidth <= 0 || viewportHeight <= 0) return { width: 0, height: 0 };
  if (!Number.isFinite(videoWidth) || !Number.isFinite(videoHeight) || videoWidth <= 0 || videoHeight <= 0) {
    return { width: viewportWidth, height: viewportHeight };
  }
  const viewportAspect = viewportWidth / viewportHeight;
  const videoAspect = videoWidth / videoHeight;
  if (videoAspect > viewportAspect) {
    return { width: viewportWidth, height: viewportWidth / videoAspect };
  }
  return { width: viewportHeight * videoAspect, height: viewportHeight };
}

/**
 * Computes the source crop rectangle inside a frame of size (srcWidth, srcHeight)
 * for a given digital zoom >= 1 and normalized pan offset in [-1, 1].
 */
export function computeCropRect(
  srcWidth: number,
  srcHeight: number,
  digitalZoom: number,
  pan: PanOffset = { x: 0, y: 0 },
): CropRect {
  const w = Math.max(1, srcWidth);
  const h = Math.max(1, srcHeight);
  const z = Math.max(1, Number.isFinite(digitalZoom) ? digitalZoom : 1);

  const sw = w / z;
  const sh = h / z;
  const maxOffsetX = (w - sw) / 2;
  const maxOffsetY = (h - sh) / 2;

  const px = Number.isFinite(pan.x) ? clamp(pan.x, -1, 1) : 0;
  const py = Number.isFinite(pan.y) ? clamp(pan.y, -1, 1) : 0;

  const sx = clamp(maxOffsetX + px * maxOffsetX, 0, w - sw);
  const sy = clamp(maxOffsetY + py * maxOffsetY, 0, h - sh);

  return { sx, sy, sw, sh };
}

/**
 * Converts a drag delta in screen pixels on the camera preview into an updated
 * normalized pan offset. Dragging right pulls the view left (natural image panning).
 */
export function applyPanDelta(
  current: PanOffset,
  dxPx: number,
  dyPx: number,
  viewportWidth: number,
  viewportHeight: number,
  digitalZoom: number,
  mirrored = false,
): PanOffset {
  if (digitalZoom <= 1.005 || viewportWidth <= 0 || viewportHeight <= 0) {
    return { x: 0, y: 0 };
  }
  // One full viewport drag equals one crop width (= srcW / z), while the full
  // pan range [-1, 1] covers (srcW - srcW / z) = srcW * (z - 1) / z.
  // Therefore deltaPan = -2 * (dxPx / viewportW) / (z - 1).
  const dirX = mirrored ? 1 : -1;
  const curX = Number.isFinite(current.x) ? current.x : 0;
  const curY = Number.isFinite(current.y) ? current.y : 0;
  const nx = curX + (dirX * (dxPx / viewportWidth) * 2) / (digitalZoom - 1);
  const ny = curY + (-(dyPx / viewportHeight) * 2) / (digitalZoom - 1);
  return {
    x: clamp(nx, -1, 1),
    y: clamp(ny, -1, 1),
  };
}

/**
 * Formats a zoom factor cleanly for UI labels (e.g. 1 -> "1×", 1.5 -> "1.5×", 2.04 -> "2×").
 */
export function formatZoom(zoom: number): string {
  const rounded = Math.round(zoom * 10) / 10;
  return Number.isInteger(rounded) ? `${rounded}×` : `${rounded.toFixed(1)}×`;
}

/**
 * Applies a hardware zoom level to a MediaStreamTrack. Returns true on success.
 */
export async function applyNativeZoom(track: TrackWithZoom | null | undefined, zoom: number): Promise<boolean> {
  if (!track?.applyConstraints) return false;
  try {
    await track.applyConstraints({ advanced: [{ zoom }] });
    return true;
  } catch {
    return false;
  }
}
