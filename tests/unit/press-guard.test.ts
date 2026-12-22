import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PressGuard } from "../../src/ui/press-guard.js";

describe("presses in a list whose rows come and go by themselves", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Whether a key on one of the list's buttons presses it. */
  const presses = (guard: PressGuard, key: string, repeat = false) => {
    const preventDefault = vi.fn();
    guard.onKeyDown({ key, repeat, preventDefault });
    return !preventDefault.mock.calls.length && guard.takes({ detail: 0 });
  };
  /** Whether a click counts whose button is down for `ms`; `detail` 2 for the second one of a double click. */
  const clicks = (guard: PressGuard, { ms = 0, detail = 1 } = {}) => {
    guard.onMouseDown();
    vi.advanceTimersByTime(ms);
    return guard.takes({ detail });
  };
  /** A list that has been open for a while, with what is in it. */
  const opened = (...parts: Array<{ isConnected: boolean }>) => {
    const guard = new PressGuard();
    guard.look(parts);
    vi.advanceTimersByTime(250);
    return guard;
  };
  const part = () => ({ isConnected: true });
  /** Each way to press one of its buttons. */
  const WAYS = [(guard: PressGuard) => presses(guard, "Enter"), (guard: PressGuard) => presses(guard, " "), (guard: PressGuard) => clicks(guard)];

  it("don't count in the moment after it opened", () => {
    for (const press of WAYS) {
      const guard = new PressGuard();
      guard.look([part()]);
      expect(press(guard)).toBe(false);
      vi.advanceTimersByTime(249);
      expect(press(guard)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(press(guard)).toBe(true);
    }
  });

  it("count once for a key that is held", () => {
    for (const key of ["Enter", " "]) {
      const guard = opened(part());
      expect(presses(guard, key)).toBe(true);
      vi.advanceTimersByTime(5000);
      expect(presses(guard, key, true)).toBe(false);
      expect(presses(guard, key)).toBe(true);
    }
  });

  it("count once when they come twice, also before the row has gone", () => {
    const guard = opened(part());
    expect(presses(guard, "Enter")).toBe(true);
    vi.advanceTimersByTime(100);
    expect(presses(guard, "Enter")).toBe(false);
    vi.advanceTimersByTime(300);
    expect(clicks(guard)).toBe(true);
    vi.advanceTimersByTime(400);
    expect(clicks(guard, { detail: 2 })).toBe(false);
  });

  it("don't count in the moment after something has gone, when the next one is in its place", () => {
    const [row, next, last] = [part(), part(), part()];
    for (const press of WAYS) {
      row.isConnected = true;
      const guard = opened(row, next);
      row.isConnected = false;
      guard.look([next, last]);
      expect(press(guard)).toBe(false);
      vi.advanceTimersByTime(399);
      // Drawn again meanwhile, with nothing new in it.
      guard.look([next, last]);
      expect(press(guard)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(press(guard)).toBe(true);
    }
  });

  it("don't count in the moment after something has come: a list that opened upwards has it where the last one was", () => {
    const [row, next] = [part(), part()];
    for (const press of WAYS) {
      const guard = opened(row);
      guard.look([row, next]);
      expect(press(guard)).toBe(false);
      vi.advanceTimersByTime(399);
      expect(press(guard)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(press(guard)).toBe(true);
    }
  });

  it("go by when the mouse went down", () => {
    const [row, next] = [part(), part()];
    const guard = opened(row, next);
    // On the next one's button, and only then the row above it went: that is the one that was meant.
    guard.onMouseDown();
    row.isConnected = false;
    guard.look([next]);
    expect(guard.takes({ detail: 1 })).toBe(true);
    // Too soon after it, however late it came up.
    expect(clicks(guard, { ms: 1000 })).toBe(false);
    expect(clicks(guard)).toBe(true);
  });

  it("leave every other key alone", () => {
    const guard = new PressGuard();
    const preventDefault = vi.fn();
    for (const key of ["Tab", "Escape", "ArrowDown"]) guard.onKeyDown({ key, repeat: true, preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
  });
});
