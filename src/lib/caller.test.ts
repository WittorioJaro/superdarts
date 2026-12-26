import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Just enough Web Audio to watch which context plays what. */
class FakeContext extends EventTarget {
  static all: FakeContext[] = [];
  /** Whether resume() is allowed right now, as inside a tap. */
  static allowed = true;
  state = "suspended";
  currentTime = 0;
  destination = {};
  started = 0;
  constructor() {
    super();
    FakeContext.all.push(this);
  }
  createGain() {
    return { gain: { value: 0 }, connect() {} };
  }
  createBufferSource() {
    return { connect() {}, start: () => this.started++, stop() {} };
  }
  async decodeAudioData() {
    return { getChannelData: () => new Float32Array(100).fill(0.5), sampleRate: 100, length: 100 };
  }
  async resume() {
    if (FakeContext.allowed) this.state = "running";
  }
  async close() {
    this.state = "closed";
  }
}

let page: EventTarget & { visibilityState: string };
const flush = () => vi.advanceTimersByTimeAsync(1);
const latest = () => FakeContext.all.at(-1)!;
function show(state: "hidden" | "visible") {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
}
const tap = () => {
  for (const type of ["pointerup", "touchend", "click"]) window.dispatchEvent(new Event(type));
};

let caller: typeof import("./caller");
let fetched: string[];
beforeEach(async () => {
  vi.useFakeTimers();
  vi.resetModules();
  FakeContext.all = [];
  FakeContext.allowed = true;
  fetched = [];
  page = Object.assign(new EventTarget(), { visibilityState: "visible" });
  vi.stubGlobal("window", Object.assign(new EventTarget(), { AudioContext: FakeContext }));
  vi.stubGlobal("document", page);
  vi.stubGlobal("AudioContext", FakeContext);
  vi.stubGlobal("navigator", { audioSession: { type: "auto" } });
  vi.stubGlobal("localStorage", { getItem: () => null, setItem() {} });
  vi.stubGlobal("fetch", async (url: string) => {
    fetched.push(url);
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(8) };
  });
  caller = await import("./caller");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("getting the sound back", () => {
  it("one tap makes one context, however many events it sends", async () => {
    tap();
    await flush();
    tap();
    expect(FakeContext.all).toHaveLength(1);
    expect(latest().state).toBe("running");
  });

  it("replaces the context on the first tap after the app was in the background, even if it claims to be running", async () => {
    tap();
    await flush();
    show("hidden");
    show("visible");
    tap();
    await flush();
    expect(FakeContext.all).toHaveLength(2);
    expect(FakeContext.all[0].state).toBe("closed");
    expect(latest().state).toBe("running");
  });

  it("says the score again when the tap that scored it also brought the sound back", async () => {
    tap();
    await flush();
    show("hidden");
    show("visible");
    caller.say(["score-60"]); // The pad scores on touch…
    tap(); // …and the finger lifts a moment later.
    await flush();
    expect(latest().started).toBe(1);
  });

  it("doesn't bring back a call that was undone", async () => {
    tap();
    await flush();
    show("hidden");
    caller.say(["score-60"]);
    caller.hush();
    tap();
    await flush();
    expect(latest().started).toBe(0);
  });

  it("replaces a context interrupted by a phone call without the page being hidden", async () => {
    tap();
    await flush();
    latest().state = "interrupted";
    latest().dispatchEvent(new Event("statechange"));
    tap();
    expect(FakeContext.all).toHaveLength(2);
  });

  it("gives up on a context that a tap couldn't start, and tries a new one next time", async () => {
    FakeContext.allowed = false;
    tap();
    await vi.advanceTimersByTimeAsync(600);
    FakeContext.allowed = true;
    tap();
    await flush();
    expect(FakeContext.all).toHaveLength(2);
    expect(latest().state).toBe("running");
  });

  it("starts the sound with the tap that turns the caller on", async () => {
    caller.setCallerSettings({ on: false });
    tap();
    expect(FakeContext.all).toHaveLength(0);
    caller.setCallerSettings({ on: true });
    await flush();
    expect(latest().state).toBe("running");
  });

  it("still plays after coming back untouched, for a screen nobody taps", async () => {
    tap();
    await flush();
    show("hidden");
    latest().state = "suspended";
    show("visible");
    await flush();
    caller.say(["score-60"]);
    await flush();
    expect(FakeContext.all).toHaveLength(1);
    expect(latest().state).toBe("running");
    expect(latest().started).toBe(1);
  });
});

it("fetches the re-recorded 45 from a new address, past phones' permanent cache", async () => {
  caller.say(["score-45", "score-60"]);
  await flush();
  expect(fetched).toEqual(["/caller/v2/score-45.mp3?r=2", "/caller/v2/score-60.mp3"]);
});
