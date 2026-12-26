import { afterEach, beforeEach, expect, it, vi } from "vitest";

/** Taps as a phone sends them: the pointer goes down, and a click may follow wherever the finger was. */
let page: EventTarget;
let onPress: (typeof import("./pad"))["onPress"];
beforeEach(async () => {
  vi.resetModules();
  vi.stubGlobal("window", (page = new EventTarget()));
  ({ onPress } = await import("./pad"));
});
afterEach(() => vi.unstubAllGlobals());

const touch = (key?: ReturnType<typeof onPress>) => {
  page.dispatchEvent(new Event("pointerdown"));
  key?.onPointerDown({ currentTarget: { disabled: false }, pointerType: "touch", button: 0 } as never);
};
/** Whether a click gets through to what's under the finger. */
const click = (detail = 1) => {
  const e = Object.assign(new Event("click", { cancelable: true }), { detail });
  const stop = vi.spyOn(e, "stopPropagation");
  page.dispatchEvent(e);
  return !stop.mock.calls.length;
};

it("scores on touch, and the click as the finger lifts presses nothing that took the key's place", () => {
  const action = vi.fn();
  touch(onPress(action));
  expect(action).toHaveBeenCalledOnce();
  expect(click()).toBe(false);
});

it("lets the next tap on another button through, however quick, even when no click followed the key", () => {
  touch(onPress(() => {}));
  touch();
  expect(click()).toBe(true);
});

it("never swallows a keyboard or screen reader press", () => {
  touch(onPress(() => {}));
  expect(click(0)).toBe(true);
});
