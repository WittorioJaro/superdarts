import { describe, expect, it, vi } from "vitest";
import {
  applyNativeZoom,
  applyPanDelta,
  computeCropRect,
  formatZoom,
  parseCameraDevices,
  pickDefaultLens,
  planZoom,
  readNativeZoomRange,
} from "./camera-controls";
import { DigitalZoomProcessor } from "./camera-zoom-processor";

describe("parseCameraDevices", () => {
  it("classifies, sorts, and labels iPhone multi-lens cameras cleanly", () => {
    const lenses = parseCameraDevices([
      { deviceId: "mic-1", kind: "audioinput", label: "iPhone Microphone" },
      { deviceId: "front-1", kind: "videoinput", label: "Front Camera" },
      { deviceId: "tele-1", kind: "videoinput", label: "Back Telephoto Camera" },
      { deviceId: "wide-1", kind: "videoinput", label: "Back Camera" },
      { deviceId: "ultra-1", kind: "videoinput", label: "Back Ultra Wide Camera" },
      { deviceId: "triple-1", kind: "videoinput", label: "Back Triple Camera" },
    ]);

    expect(lenses.map((l) => [l.deviceId, l.kind, l.shortLabel])).toEqual([
      ["ultra-1", "ultra-wide", "0.5×"],
      ["wide-1", "wide", "1×"],
      ["tele-1", "telephoto", "Tele"],
      ["triple-1", "multi", "Auto"],
      ["front-1", "front", "Front"],
    ]);
  });

  it("assigns unique pill labels to generic Android camera2 devices", () => {
    const lenses = parseCameraDevices([
      { deviceId: "c0", kind: "videoinput", label: "camera2 0, facing back" },
      { deviceId: "c2", kind: "videoinput", label: "camera2 2, facing back" },
      { deviceId: "c3", kind: "videoinput", label: "camera2 3, facing back" },
      { deviceId: "c1", kind: "videoinput", label: "camera2 1, facing front" },
    ]);

    expect(lenses.map((l) => l.shortLabel)).toEqual(["Back 1", "Back 2", "Back 3", "Front"]);
  });

  it("extracts explicit optical multiplier on telephoto labels and deduplicates deviceIds", () => {
    const lenses = parseCameraDevices([
      { deviceId: "t1", kind: "videoinput", label: "Back 3x Telephoto Camera" },
      { deviceId: "t1", kind: "videoinput", label: "Back 3x Telephoto Camera" },
      { deviceId: "", kind: "videoinput", label: "No ID" },
    ]);

    expect(lenses).toHaveLength(1);
    expect(lenses[0]?.shortLabel).toBe("3× Tele");
  });

  it("picks main wide rear lens before ultra-wide or telephoto", () => {
    const lenses = parseCameraDevices([
      { deviceId: "ultra", kind: "videoinput", label: "Back Ultra Wide Camera" },
      { deviceId: "tele", kind: "videoinput", label: "Back Telephoto Camera" },
      { deviceId: "wide", kind: "videoinput", label: "Back Camera" },
      { deviceId: "front", kind: "videoinput", label: "Front Camera" },
    ]);

    expect(pickDefaultLens(lenses, "back")?.deviceId).toBe("wide");
    expect(pickDefaultLens(lenses, "front")?.deviceId).toBe("front");
  });
});

describe("readNativeZoomRange & planZoom", () => {
  it("reads valid zoom capabilities and falls back safely when unsupported", () => {
    expect(readNativeZoomRange(null)).toBeNull();
    expect(readNativeZoomRange({ getCapabilities: () => ({}) })).toBeNull();
    expect(
      readNativeZoomRange({
        getCapabilities: () => {
          throw new Error("not supported");
        },
      }),
    ).toBeNull();

    const range = readNativeZoomRange({
      getCapabilities: () => ({ zoom: { min: 1, max: 3, step: 0.1 } }),
      getSettings: () => ({ zoom: 1.5 }),
    });
    expect(range).toEqual({ min: 1, max: 3, step: 0.1, current: 1.5 });
  });

  it("uses digital crop only when native zoom is absent", () => {
    expect(planZoom(1, null)).toEqual({
      totalZoom: 1,
      nativeZoom: null,
      digitalZoom: 1,
      needsProcessor: false,
    });
    expect(planZoom(2.5, null)).toEqual({
      totalZoom: 2.5,
      nativeZoom: null,
      digitalZoom: 2.5,
      needsProcessor: true,
    });
  });

  it("prefers native zoom within hardware range and layers digital zoom above hardware max", () => {
    const native = { min: 1, max: 2, step: 0.1, current: 1 };

    expect(planZoom(1.5, native)).toEqual({
      totalZoom: 1.5,
      nativeZoom: 1.5,
      digitalZoom: 1,
      needsProcessor: false,
    });

    const hybrid = planZoom(4, native);
    expect(hybrid.nativeZoom).toBe(2);
    expect(hybrid.digitalZoom).toBeCloseTo(2, 5);
    expect(hybrid.needsProcessor).toBe(true);
  });

  it("supports native ultra-wide zoom below 1x when hardware allows it", () => {
    const native = { min: 0.5, max: 5, step: 0.1, current: 1 };
    const plan = planZoom(0.5, native);
    expect(plan.totalZoom).toBe(0.5);
    expect(plan.nativeZoom).toBe(0.5);
    expect(plan.digitalZoom).toBe(1);
    expect(plan.needsProcessor).toBe(false);
  });

  it("applies native zoom safely and swallows driver errors", async () => {
    const apply = vi.fn().mockResolvedValue(undefined);
    expect(await applyNativeZoom({ applyConstraints: apply }, 2)).toBe(true);
    expect(apply).toHaveBeenCalledWith({ advanced: [{ zoom: 2 }] });

    const failing = vi.fn().mockRejectedValue(new Error("OverconstrainedError"));
    expect(await applyNativeZoom({ applyConstraints: failing }, 2)).toBe(false);
  });
});

describe("computeCropRect & applyPanDelta", () => {
  it("returns full frame at 1x and centered crop at 2x", () => {
    expect(computeCropRect(1920, 1080, 1)).toEqual({ sx: 0, sy: 0, sw: 1920, sh: 1080 });
    expect(computeCropRect(1920, 1080, 2)).toEqual({ sx: 480, sy: 270, sw: 960, sh: 540 });
  });

  it("clamps crop coordinates to source edges at extreme pan", () => {
    expect(computeCropRect(1920, 1080, 2, { x: 1, y: -1 })).toEqual({
      sx: 960,
      sy: 0,
      sw: 960,
      sh: 540,
    });
    expect(computeCropRect(1920, 1080, 2, { x: -5, y: 5 })).toEqual({
      sx: 0,
      sy: 540,
      sw: 960,
      sh: 540,
    });
  });

  it("maps finger drags to 1:1 natural panning and respects front-camera mirroring", () => {
    // At 2x zoom, dragging right by half viewport shifts pan.x from 0 to -1 (left edge).
    const panned = applyPanDelta({ x: 0, y: 0 }, 250, 0, 500, 500, 2, false);
    expect(panned.x).toBeCloseTo(-1, 5);
    expect(panned.y).toBe(0);

    // Mirrored front camera flips horizontal drag direction.
    const mirrored = applyPanDelta({ x: 0, y: 0 }, 250, 0, 500, 500, 2, true);
    expect(mirrored.x).toBeCloseTo(1, 5);

    // At 1x zoom, pan resets to origin.
    expect(applyPanDelta({ x: 0.5, y: 0.5 }, 100, 100, 500, 500, 1)).toEqual({ x: 0, y: 0 });
  });

  it("formats zoom labels concisely", () => {
    expect(formatZoom(1)).toBe("1×");
    expect(formatZoom(1.5)).toBe("1.5×");
    expect(formatZoom(2.02)).toBe("2×");
    expect(formatZoom(3.46)).toBe("3.5×");
  });
});

describe("DigitalZoomProcessor", () => {
  it("initializes canvas stream, draws cropped frames, and cleans up on destroy", async () => {
    const drawImage = vi.fn();
    const stopTrack = vi.fn();
    const fakeProcessedTrack = { stop: stopTrack, readyState: "live" } as unknown as MediaStreamTrack;
    const fakeCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn().mockReturnValue({
        drawImage,
        imageSmoothingEnabled: false,
        imageSmoothingQuality: "low",
      }),
      captureStream: vi.fn().mockReturnValue({
        getVideoTracks: () => [fakeProcessedTrack],
      }),
    };

    const origDocument = globalThis.document;
    vi.stubGlobal("document", {
      createElement: vi.fn().mockReturnValue(fakeCanvas),
    });

    const listeners = new Map<string, Set<() => void>>();
    const frameSlot: { cb: (() => void) | null } = { cb: null };
    const fakeVideo = {
      playsInline: false,
      muted: false,
      readyState: 2,
      videoWidth: 1920,
      videoHeight: 1080,
      addEventListener: (ev: string, cb: () => void) => {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev)?.add(cb);
      },
      removeEventListener: (ev: string, cb: () => void) => {
        listeners.get(ev)?.delete(cb);
      },
      requestVideoFrameCallback: vi.fn((cb: () => void) => {
        frameSlot.cb = cb;
        return 42;
      }),
      cancelVideoFrameCallback: vi.fn(),
    } as unknown as HTMLVideoElement;

    try {
      const processor = new DigitalZoomProcessor({ digitalZoom: 2, pan: { x: 0, y: 0 } });
      await processor.init({
        kind: "video" as never,
        track: { getSettings: () => ({ width: 1920, height: 1080 }) } as unknown as MediaStreamTrack,
        element: fakeVideo,
      });

      expect(fakeVideo.playsInline).toBe(true);
      expect(fakeVideo.muted).toBe(true);
      expect(processor.processedTrack).toBe(fakeProcessedTrack);

      // Simulate a video frame arriving.
      frameSlot.cb?.();
      expect(drawImage).toHaveBeenLastCalledWith(fakeVideo, 480, 270, 960, 540, 0, 0, 1920, 1080);

      // Update zoom + pan live and simulate next frame.
      processor.setTransform({ digitalZoom: 4, pan: { x: 1, y: 0 } });
      frameSlot.cb?.();
      expect(drawImage).toHaveBeenLastCalledWith(fakeVideo, 1440, 405, 480, 270, 0, 0, 1920, 1080);

      await processor.destroy();
      expect(stopTrack).toHaveBeenCalledTimes(1);
      expect(processor.processedTrack).toBeUndefined();
      expect(listeners.get("playing")?.size ?? 0).toBe(0);
    } finally {
      vi.stubGlobal("document", origDocument);
    }
  });
});
