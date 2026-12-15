import { describe, expect, it } from "vitest";
import { CaptureMotionDetector, changedPixelScore, meanAbsDiff, rgbaToGray } from "./capture-motion";

function blankFrame(w = 40, h = 30, value = 40): Uint8Array {
  return new Uint8Array(w * h).fill(value);
}

function addDartBlob(base: Uint8Array, w: number, x0: number, y0: number, bw = 4, bh = 12, value = 220): Uint8Array {
  const out = Uint8Array.from(base);
  for (let y = y0; y < y0 + bh; y++) {
    for (let x = x0; x < x0 + bw; x++) {
      out[y * w + x] = value;
    }
  }
  return out;
}

describe("capture-motion helpers", () => {
  it("computes luminance, meanAbsDiff, and localized changedPixelScore", () => {
    const gray = rgbaToGray(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]));
    expect(Array.from(gray)).toEqual([255, 0]);

    const empty = blankFrame(40, 30, 40);
    const withDart = addDartBlob(empty, 40, 10, 5, 4, 10, 220);
    expect(meanAbsDiff(empty, empty)).toBe(0);
    expect(changedPixelScore(empty, withDart)).toBeGreaterThan(5);
  });
});

describe("CaptureMotionDetector state machine", () => {
  it("tracks a full 3-dart visit and board pull-out cleanly", () => {
    const det = new CaptureMotionDetector({ settleFrames: 2 });
    const empty = blankFrame(40, 30, 40);
    const hand = blankFrame(40, 30, 150);
    const d1 = addDartBlob(empty, 40, 6, 4);
    const d2 = addDartBlob(d1, 40, 18, 6);
    const d3 = addDartBlob(d2, 40, 28, 8);

    det.setEmptyReference(empty);
    expect(det.state).toEqual({ phase: "empty", dartCount: 0 });

    // Dart 1 flies in and settles for 2 frames
    expect(det.processFrame(d1).type).toBe("motion_started");
    expect(det.processFrame(d1).type).toBe("none");
    const ev1 = det.processFrame(d1);
    expect(ev1.type).toBe("dart_settled");
    if (ev1.type === "dart_settled") expect(ev1.dartNumber).toBe(1);

    // Dart 2 lands and settles
    det.processFrame(d2);
    det.processFrame(d2);
    const ev2 = det.processFrame(d2);
    expect(ev2.type).toBe("dart_settled");
    if (ev2.type === "dart_settled") expect(ev2.dartNumber).toBe(2);

    // Dart 3 lands and settles
    det.processFrame(d3);
    det.processFrame(d3);
    const ev3 = det.processFrame(d3);
    expect(ev3.type).toBe("dart_settled");
    if (ev3.type === "dart_settled") expect(ev3.dartNumber).toBe(3);

    // Hand blocks board, pulls all 3 darts out, returns to empty
    expect(det.processFrame(hand).type).toBe("motion_started");
    det.processFrame(empty);
    det.processFrame(empty);
    const cleared = det.processFrame(empty);
    expect(cleared.type).toBe("board_cleared");
    if (cleared.type === "board_cleared") expect(cleared.hadDarts).toBe(3);
    expect(det.state).toEqual({ phase: "empty", dartCount: 0 });
  });

  it("ignores a person walking past an empty board without creating phantom darts", () => {
    const det = new CaptureMotionDetector({ settleFrames: 2 });
    const empty = blankFrame(40, 30, 40);
    const person = blankFrame(40, 30, 170);

    det.setEmptyReference(empty);
    expect(det.processFrame(person).type).toBe("motion_started");
    expect(det.processFrame(empty).type).toBe("none");
    expect(det.processFrame(empty).type).toBe("none");
    expect(det.processFrame(empty).type).toBe("none");
    expect(det.state).toEqual({ phase: "empty", dartCount: 0 });
  });

  it("handles a bounce-out after dart 1 by clearing back to empty", () => {
    const det = new CaptureMotionDetector({ settleFrames: 2 });
    const empty = blankFrame(40, 30, 40);
    const d1 = addDartBlob(empty, 40, 10, 6);

    det.setEmptyReference(empty);
    det.processFrame(d1);
    det.processFrame(d1);
    expect(det.processFrame(d1).type).toBe("dart_settled");

    // Dart falls out -> board returns to empty
    det.processFrame(empty);
    det.processFrame(empty);
    const cleared = det.processFrame(empty);
    expect(cleared.type).toBe("board_cleared");
    if (cleared.type === "board_cleared") expect(cleared.hadDarts).toBe(1);
  });

  it("supports manual markEmptyNow reset", () => {
    const det = new CaptureMotionDetector({ settleFrames: 2 });
    const empty = blankFrame(40, 30, 40);
    const d1 = addDartBlob(empty, 40, 10, 6);
    det.setEmptyReference(empty);
    det.processFrame(d1);
    det.processFrame(d1);
    det.processFrame(d1);
    expect(det.state.dartCount).toBe(1);

    const reset = det.markEmptyNow();
    expect(reset.type).toBe("board_cleared");
    expect(det.state).toEqual({ phase: "empty", dartCount: 0 });
  });
});
