import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyNativeZoom,
  applyPanDelta,
  clamp,
  computeCropRect,
  computeDisplayedVideoSize,
  formatZoom,
  parseCameraDevices,
  pickDefaultLens,
  planZoom,
  readNativeZoomRange,
} from "./camera-controls";
import { DigitalZoomProcessor } from "./camera-zoom-processor";

const cam = (deviceId: string, label: string) => ({ deviceId, kind: "videoinput" as const, label });

describe("clamp", () => {
  it("falls back to min for non-finite values", () => {
    expect(clamp(Number.NaN, 1, 5)).toBe(1);
    expect(clamp(3, 1, 5)).toBe(3);
    expect(clamp(-2, 1, 5)).toBe(1);
    expect(clamp(9, 1, 5)).toBe(5);
  });
});

describe("parseCameraDevices edge cases", () => {
  it("returns an empty list when there are no video inputs", () => {
    expect(parseCameraDevices([])).toEqual([]);
    expect(parseCameraDevices([{ deviceId: "m", kind: "audioinput", label: "Mic" }])).toEqual([]);
  });

  it("names unlabeled cameras (pre-permission) and keeps them out of front/back picks", () => {
    const lenses = parseCameraDevices([cam("a", ""), cam("b", "  ")]);
    expect(lenses.map((l) => [l.label, l.facing, l.kind, l.shortLabel])).toEqual([
      ["Camera 1", "unknown", "other", "Cam 1"],
      ["Camera 2", "unknown", "other", "Cam 2"],
    ]);
    expect(pickDefaultLens(lenses, "back")).toBeNull();
    expect(pickDefaultLens(lenses, "front")).toBeNull();
  });

  it("numbers duplicate front cameras and keeps enumeration order inside a kind", () => {
    const lenses = parseCameraDevices([
      cam("f1", "camera2 1, facing front"),
      cam("b0", "camera2 0, facing back"),
      cam("f2", "camera2 3, facing front"),
    ]);
    expect(lenses.map((l) => [l.deviceId, l.shortLabel])).toEqual([
      ["b0", "1×"],
      ["f1", "Front 1"],
      ["f2", "Front 2"],
    ]);
  });

  it("classifies iPhone Dual / Dual Wide virtual cameras as multi-lens", () => {
    const lenses = parseCameraDevices([cam("dw", "Back Dual Wide Camera"), cam("d", "Back Dual Camera")]);
    expect(lenses.every((l) => l.kind === "multi" && l.facing === "back")).toBe(true);
  });

  it("treats desktop FaceTime cameras as front-facing", () => {
    const [lens] = parseCameraDevices([cam("ft", "FaceTime HD Camera")]);
    expect(lens?.facing).toBe("front");
  });

  it("falls back to multi lens when no plain wide lens exists", () => {
    const lenses = parseCameraDevices([cam("u", "Back Ultra Wide Camera"), cam("t", "Back Triple Camera")]);
    expect(pickDefaultLens(lenses, "back")?.deviceId).toBe("t");
  });

  it("does not label a macro lens as 0.5×", () => {
    const [lens] = parseCameraDevices([cam("m", "Back Macro Camera")]);
    expect(lens?.shortLabel).toBe("Macro");
  });

  it("does not misread a fractional telephoto multiplier", () => {
    const [lens] = parseCameraDevices([cam("t", "Back 2.5x Telephoto Camera")]);
    expect(lens?.shortLabel).toBe("2.5× Tele");
  });
});

describe("readNativeZoomRange edge cases", () => {
  it("defaults a missing or invalid step to 0.1", () => {
    for (const step of [undefined, 0, -1, Number.NaN]) {
      const range = readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 1, max: 4, step } }) });
      expect(range?.step).toBe(0.1);
    }
  });

  it("rejects degenerate or non-finite ranges", () => {
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 2, max: 2 } }) })).toBeNull();
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 3, max: 1 } }) })).toBeNull();
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 1, max: Infinity } }) })).toBeNull();
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { max: 4 } }) })).toBeNull();
    expect(readNativeZoomRange({})).toBeNull();
  });

  it("clamps current zoom to the range and survives getSettings errors", () => {
    expect(
      readNativeZoomRange({
        getCapabilities: () => ({ zoom: { min: 1, max: 3, step: 0.1 } }),
        getSettings: () => ({ zoom: 10 }),
      })?.current,
    ).toBe(3);
    expect(
      readNativeZoomRange({
        getCapabilities: () => ({ zoom: { min: 1, max: 3, step: 0.1 } }),
        getSettings: () => {
          throw new Error("boom");
        },
      })?.current,
    ).toBe(1);
    // Hardware min above 1: fallback current starts at min.
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 2, max: 8 } }) })?.current).toBe(2);
    // Ultra-wide-capable range: fallback current is 1×, not 0.5×.
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 0.5, max: 8 } }) })?.current).toBe(1);
  });

  it("rejects ranges whose minimum is not positive", () => {
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: 0, max: 10, step: 0.1 } }) })).toBeNull();
    expect(readNativeZoomRange({ getCapabilities: () => ({ zoom: { min: -1, max: 10, step: 0.1 } }) })).toBeNull();
  });
});

describe("planZoom edge cases", () => {
  const native13 = { min: 1, max: 3, step: 0.1, current: 1 };

  it("clamps non-finite and out-of-range requests", () => {
    expect(planZoom(Number.NaN, null).totalZoom).toBe(1);
    expect(planZoom(0.2, null).totalZoom).toBe(1);
    expect(planZoom(99, null).totalZoom).toBe(5);
    expect(planZoom(99, null).digitalZoom).toBe(5);
    expect(planZoom(0.2, { min: 0.5, max: 5, step: 0.1, current: 1 }).totalZoom).toBe(0.5);
  });

  it("lets native max above MAX_TOTAL_ZOOM extend the total range without digital crop", () => {
    const plan = planZoom(8, { min: 1, max: 10, step: 0.1, current: 1 });
    expect(plan).toEqual({ totalZoom: 8, nativeZoom: 8, digitalZoom: 1, needsProcessor: false });
  });

  it("respects a custom maxTotalZoom", () => {
    expect(planZoom(4, null, 3).totalZoom).toBe(3);
  });

  it("splits native max and digital remainder so the product equals total zoom", () => {
    const plan = planZoom(5, native13);
    expect(plan.nativeZoom).toBe(3);
    expect((plan.nativeZoom ?? 1) * plan.digitalZoom).toBeCloseTo(5, 6);
  });

  it("ignores sub-0.5% digital remainders", () => {
    const plan = planZoom(3.01, native13);
    expect(plan.nativeZoom).toBe(3);
    expect(plan.needsProcessor).toBe(false);
  });

  it("never engages the digital processor while the request is inside the native range", () => {
    const offenders: number[] = [];
    for (let i = 20; i <= 60; i++) {
      const z = i / 20;
      if (planZoom(z, native13).needsProcessor) offenders.push(z);
    }
    expect(offenders).toEqual([]);
  });

  it("does not use digital crop for in-range zoom on coarse-step hardware", () => {
    expect(planZoom(1.4, { min: 1, max: 10, step: 1, current: 1 }).needsProcessor).toBe(false);
  });

  it("caps extreme hardware zoom ranges so sliders stay usable", () => {
    const ultraRange = { min: 0.6, max: 100, step: 0.1, current: 1 };
    const plan = planZoom(50, ultraRange);
    expect(plan.totalZoom).toBe(10);
    expect(plan.nativeZoom).toBe(10);
    expect(plan.needsProcessor).toBe(false);
  });

  it("clamps to hardware max when digital zoom is disallowed", () => {
    const plan = planZoom(4, { min: 1, max: 2, step: 0.1, current: 1 }, 5, false);
    expect(plan).toEqual({ totalZoom: 2, nativeZoom: 2, digitalZoom: 1, needsProcessor: false });
    expect(planZoom(3, null, 5, false)).toEqual({ totalZoom: 1, nativeZoom: null, digitalZoom: 1, needsProcessor: false });
  });
});

describe("computeCropRect edge cases", () => {
  it("guards zero, negative, and non-finite inputs", () => {
    expect(computeCropRect(0, -5, 2)).toEqual({ sx: 0.25, sy: 0.25, sw: 0.5, sh: 0.5 });
    expect(computeCropRect(100, 100, Number.NaN)).toEqual({ sx: 0, sy: 0, sw: 100, sh: 100 });
    expect(computeCropRect(100, 100, 0.5)).toEqual({ sx: 0, sy: 0, sw: 100, sh: 100 });
  });

  it("keeps the crop inside the frame for portrait sources at any pan", () => {
    for (const x of [-1, -0.3, 0, 0.7, 1]) {
      for (const y of [-1, 0, 1]) {
        const r = computeCropRect(1080, 1920, 3, { x, y });
        expect(r.sx).toBeGreaterThanOrEqual(0);
        expect(r.sy).toBeGreaterThanOrEqual(0);
        expect(r.sx + r.sw).toBeLessThanOrEqual(1080 + 1e-9);
        expect(r.sy + r.sh).toBeLessThanOrEqual(1920 + 1e-9);
        expect(r.sw / r.sh).toBeCloseTo(1080 / 1920, 9);
      }
    }
  });

  it("centers on a NaN pan instead of snapping to an edge", () => {
    expect(computeCropRect(1920, 1080, 2, { x: Number.NaN, y: Number.NaN })).toEqual({ sx: 480, sy: 270, sw: 960, sh: 540 });
  });
});

describe("applyPanDelta edge cases", () => {
  it("resets pan for zero-size viewports", () => {
    expect(applyPanDelta({ x: 0.4, y: 0.4 }, 10, 10, 0, 500, 3)).toEqual({ x: 0, y: 0 });
    expect(applyPanDelta({ x: 0.4, y: 0.4 }, 10, 10, 500, 0, 3)).toEqual({ x: 0, y: 0 });
  });

  it("drags down to reveal the top of the frame (negative y)", () => {
    expect(applyPanDelta({ x: 0, y: 0 }, 0, 100, 500, 500, 3).y).toBeCloseTo(-0.2, 9);
  });

  it("does not flip vertical panning for the mirrored front camera", () => {
    const a = applyPanDelta({ x: 0, y: 0 }, 0, 100, 500, 500, 3, false);
    const b = applyPanDelta({ x: 0, y: 0 }, 0, 100, 500, 500, 3, true);
    expect(a.y).toBe(b.y);
  });

  it("accumulates small drags and is reversible", () => {
    let pan = { x: 0, y: 0 };
    for (let i = 0; i < 10; i++) pan = applyPanDelta(pan, 10, -10, 500, 500, 2);
    expect(pan.x).toBeCloseTo(-0.4, 9);
    expect(pan.y).toBeCloseTo(0.4, 9);
    for (let i = 0; i < 10; i++) pan = applyPanDelta(pan, -10, 10, 500, 500, 2);
    expect(pan.x).toBeCloseTo(0, 9);
    expect(pan.y).toBeCloseTo(0, 9);
  });

  it("clamps at the frame edge and moves 1:1 with the finger in source pixels", () => {
    expect(applyPanDelta({ x: 0.9, y: 0 }, -10_000, 0, 500, 500, 4)).toEqual({ x: 1, y: 0 });
    // 2x zoom of a 1000px-wide source shown in a 500px viewport: 1 viewport px = 1 source px.
    const before = computeCropRect(1000, 1000, 2, { x: 0, y: 0 });
    const after = computeCropRect(1000, 1000, 2, applyPanDelta({ x: 0, y: 0 }, 50, 0, 500, 500, 2));
    expect(before.sx - after.sx).toBeCloseTo(50, 9);
  });
});

describe("formatZoom & applyNativeZoom edge cases", () => {
  it("formats sub-1x and near-integer zooms", () => {
    expect(formatZoom(0.5)).toBe("0.5×");
    expect(formatZoom(0.96)).toBe("1×");
    expect(formatZoom(10)).toBe("10×");
  });

  it("returns false without a track or applyConstraints", async () => {
    expect(await applyNativeZoom(null, 2)).toBe(false);
    expect(await applyNativeZoom(undefined, 2)).toBe(false);
    expect(await applyNativeZoom({}, 2)).toBe(false);
  });

  it("returns false when applyConstraints throws synchronously", async () => {
    const track = {
      applyConstraints: () => {
        throw new TypeError("sync");
      },
    };
    expect(await applyNativeZoom(track as never, 2)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// DigitalZoomProcessor lifecycle
// ---------------------------------------------------------------------------

type Listener = () => void;

function makeVideo(opts: { rvfc?: boolean; readyState?: number; width?: number; height?: number } = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const pending = new Map<number, Listener>();
  let nextId = 1;
  const video = {
    playsInline: false,
    muted: false,
    readyState: opts.readyState ?? 4,
    videoWidth: opts.width ?? 1920,
    videoHeight: opts.height ?? 1080,
    addEventListener: (ev: string, cb: Listener) => {
      if (!listeners.has(ev)) listeners.set(ev, new Set());
      listeners.get(ev)?.add(cb);
    },
    removeEventListener: (ev: string, cb: Listener) => listeners.get(ev)?.delete(cb),
    ...(opts.rvfc === false
      ? {}
      : {
          requestVideoFrameCallback: vi.fn((cb: Listener) => {
            const id = nextId++;
            pending.set(id, cb);
            return id;
          }),
          cancelVideoFrameCallback: vi.fn((id: number) => pending.delete(id)),
        }),
  };
  return {
    video,
    el: video as unknown as HTMLVideoElement,
    emit: (ev: string) => [...(listeners.get(ev) ?? [])].forEach((cb) => cb()),
    listenerCount: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
    /** Fires every pending rVFC callback once. */
    frame: () => {
      const cbs = [...pending.entries()];
      pending.clear();
      cbs.forEach(([, cb]) => cb());
    },
    pendingCount: () => pending.size,
  };
}

function makeCanvasEnv(opts: { ctx?: boolean; tracks?: boolean } = {}) {
  const drawImage = vi.fn();
  const processedTracks: Array<{ stop: ReturnType<typeof vi.fn>; readyState: string }> = [];
  const canvases: Array<{ width: number; height: number }> = [];
  const createElement = vi.fn(() => {
    const canvas = {
      width: 300,
      height: 150,
      getContext: vi.fn(() =>
        opts.ctx === false ? null : { drawImage, imageSmoothingEnabled: false, imageSmoothingQuality: "low" },
      ),
      captureStream: vi.fn(() => {
        const t = { stop: vi.fn(), readyState: "live" };
        processedTracks.push(t);
        return { getVideoTracks: () => (opts.tracks === false ? [] : [t]) };
      }),
    };
    canvases.push(canvas);
    return canvas;
  });
  vi.stubGlobal("document", { createElement });
  return { drawImage, processedTracks, canvases, createElement };
}

const trackWith = (settings: Partial<MediaTrackSettings> | undefined) =>
  ({ getSettings: () => settings }) as unknown as MediaStreamTrack;

const optsFor = (el: HTMLVideoElement | undefined, settings: Partial<MediaTrackSettings> | undefined = { width: 1920, height: 1080 }) => ({
  kind: "video" as never,
  track: trackWith(settings),
  element: el,
});

describe("DigitalZoomProcessor lifecycle", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sizes the canvas from track settings, defaulting to 1280x720", async () => {
    const env = makeCanvasEnv();
    const a = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await a.init(optsFor(makeVideo().el, { width: 1080, height: 1920 }));
    expect(env.canvases[0]).toMatchObject({ width: 1080, height: 1920 });

    const b = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await b.init(optsFor(makeVideo().el, {}));
    expect(env.canvases[1]).toMatchObject({ width: 1280, height: 720 });
  });

  it("throws when the canvas has no 2D context or captureStream yields no track", async () => {
    makeCanvasEnv({ ctx: false });
    await expect(new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } }).init(optsFor(makeVideo().el))).rejects.toThrow(
      /2D canvas context/,
    );
    vi.unstubAllGlobals();
    makeCanvasEnv({ tracks: false });
    await expect(new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } }).init(optsFor(makeVideo().el))).rejects.toThrow(
      /did not produce a video track/,
    );
  });

  it("does not mutate the caller's pan object", async () => {
    const env = makeCanvasEnv();
    const pan = { x: 0, y: 0 };
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan });
    const v = makeVideo();
    await p.init(optsFor(v.el));
    pan.x = 1; // caller mutates after handing it over
    v.frame();
    expect(env.drawImage).toHaveBeenLastCalledWith(v.el, 480, 270, 960, 540, 0, 0, 1920, 1080);
    const next = { digitalZoom: 2, pan: { x: 0, y: 0 } };
    p.setTransform(next);
    next.pan.x = -1;
    v.frame();
    expect(env.drawImage).toHaveBeenLastCalledWith(v.el, 480, 270, 960, 540, 0, 0, 1920, 1080);
  });

  it("skips drawing until the video has decoded frames", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo({ readyState: 1 });
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    v.frame();
    expect(env.drawImage).not.toHaveBeenCalled();
    // Loop keeps itself alive while waiting.
    expect(v.pendingCount()).toBe(1);

    v.video.readyState = 2;
    v.frame();
    expect(env.drawImage).toHaveBeenCalledTimes(1);
  });

  it("re-kicks the draw loop on loadeddata/playing without stacking callbacks", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    expect(v.pendingCount()).toBe(1);

    v.emit("loadeddata");
    expect(env.drawImage).toHaveBeenCalledTimes(1);
    expect(v.video.cancelVideoFrameCallback).toHaveBeenCalledTimes(1);
    expect(v.pendingCount()).toBe(1);

    v.emit("playing");
    expect(env.drawImage).toHaveBeenCalledTimes(2);
    expect(v.pendingCount()).toBe(1);
  });

  it("ignores ready events after destroy", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    await p.destroy();
    expect(v.listenerCount()).toBe(0);
    expect(v.pendingCount()).toBe(0);
    v.emit("playing");
    v.frame();
    expect(env.drawImage).not.toHaveBeenCalled();
    expect(env.processedTracks[0]?.stop).toHaveBeenCalledTimes(1);
    // destroy is idempotent
    await p.destroy();
    expect(env.processedTracks[0]?.stop).toHaveBeenCalledTimes(1);
  });

  it("resizes the canvas when the camera rotates between landscape and portrait", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo({ width: 1920, height: 1080 });
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    v.frame();
    expect(env.drawImage).toHaveBeenLastCalledWith(v.el, 480, 270, 960, 540, 0, 0, 1920, 1080);

    v.video.videoWidth = 1080;
    v.video.videoHeight = 1920;
    v.frame();
    expect(env.canvases[0]).toMatchObject({ width: 1080, height: 1920 });
    expect(env.drawImage).toHaveBeenLastCalledWith(v.el, 270, 480, 540, 960, 0, 0, 1080, 1920);
  });

  it("falls back to requestAnimationFrame when rVFC is unavailable", async () => {
    const env = makeCanvasEnv();
    const rafs = new Map<number, FrameRequestCallback>();
    let id = 0;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        rafs.set(++id, cb);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((h: number) => rafs.delete(h)),
    );
    const tick = () => {
      const cbs = [...rafs.values()];
      rafs.clear();
      cbs.forEach((cb) => cb(0));
    };

    const v = makeVideo({ rvfc: false });
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    expect(rafs.size).toBe(1);
    tick();
    expect(env.drawImage).toHaveBeenCalledTimes(1);
    expect(rafs.size).toBe(1);

    v.emit("playing");
    expect(cancelAnimationFrame).toHaveBeenCalled();
    expect(rafs.size).toBe(1);

    await p.destroy();
    expect(rafs.size).toBe(0);
    tick();
    expect(env.drawImage).toHaveBeenCalledTimes(2);
  });

  it("does nothing (no throw) when neither rVFC nor rAF exist", async () => {
    makeCanvasEnv();
    vi.stubGlobal("requestAnimationFrame", undefined);
    vi.stubGlobal("cancelAnimationFrame", undefined);
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await expect(p.init(optsFor(makeVideo({ rvfc: false }).el))).resolves.toBeUndefined();
    await p.destroy();
  });

  it("restart() keeps the same processed track and rebinds to the (new) source element", async () => {
    const env = makeCanvasEnv();
    const v1 = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v1.el));
    const processed = p.processedTrack;

    const v2 = makeVideo({ width: 1280, height: 720 });
    await p.restart(optsFor(v2.el));
    expect(p.processedTrack).toBe(processed);
    expect(env.createElement).toHaveBeenCalledTimes(1);
    // Old element fully released.
    expect(v1.listenerCount()).toBe(0);
    expect(v1.pendingCount()).toBe(0);
    expect(v2.video.playsInline).toBe(true);
    expect(v2.video.muted).toBe(true);

    v2.frame();
    expect(env.drawImage).toHaveBeenLastCalledWith(v2.el, 320, 180, 640, 360, 0, 0, 1280, 720);
  });

  it("restart() on the same element (LiveKit's normal path) leaves exactly one loop and one listener pair", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    await p.restart(optsFor(v.el));
    await p.restart(optsFor(v.el));
    expect(v.pendingCount()).toBe(1);
    expect(v.listenerCount()).toBe(2);
    v.frame();
    expect(env.drawImage).toHaveBeenCalledTimes(1);
  });

  it("restart() re-initializes when the processed track has ended", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    const first = env.processedTracks[0];
    if (first) first.readyState = "ended";
    await p.restart(optsFor(v.el));
    expect(env.createElement).toHaveBeenCalledTimes(2);
    expect(p.processedTrack).toBe(env.processedTracks[1]);
    expect(v.pendingCount()).toBe(1);
    expect(v.listenerCount()).toBe(2);
  });

  it("restart() after destroy() rebuilds a fresh pipeline", async () => {
    const env = makeCanvasEnv();
    const v = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 3, pan: { x: 0, y: 0 } });
    await p.init(optsFor(v.el));
    await p.destroy();
    await p.restart(optsFor(v.el));
    expect(p.processedTrack).toBe(env.processedTracks[1]);
    v.frame();
    expect(env.drawImage).toHaveBeenCalledTimes(1);
  });

  it("tracks the latest raw sourceTrack across init, restart, and destroy", async () => {
    makeCanvasEnv();
    const v = makeVideo();
    const p = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
    const firstOpts = optsFor(v.el);
    await p.init(firstOpts);
    expect(p.sourceTrack).toBe(firstOpts.track);

    const secondOpts = optsFor(v.el);
    await p.restart(secondOpts);
    expect(p.sourceTrack).toBe(secondOpts.track);

    await p.destroy();
    expect(p.sourceTrack).toBeUndefined();
  });
});

describe("computeDisplayedVideoSize", () => {
  it("accounts for letterboxing in both portrait and landscape viewports", () => {
    // 16:9 landscape video inside 400x800 portrait phone screen -> width-limited (400x225).
    expect(computeDisplayedVideoSize(400, 800, 1920, 1080)).toEqual({ width: 400, height: 225 });
    // 9:16 portrait video inside 800x400 landscape screen -> height-limited (225x400).
    expect(computeDisplayedVideoSize(800, 400, 1080, 1920)).toEqual({ width: 225, height: 400 });
    // Missing video dimensions falls back to viewport size.
    expect(computeDisplayedVideoSize(400, 800, 0, 0)).toEqual({ width: 400, height: 800 });
  });
});
