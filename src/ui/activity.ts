import { useEffect } from "react";
import { call } from "./api.js";

/** How often, at most, the main process hears that the person is here. */
export const ACTIVITY_EVERY_MS = 5_000;

/** `send`, at most once every `everyMs`: the first call goes through at once. */
export function activityPinger(send: () => void, now: () => number = Date.now, everyMs: number = ACTIVITY_EVERY_MS): () => void {
  let last = Number.NEGATIVE_INFINITY;
  return () => {
    const at = now();
    if (at - last < everyMs) return;
    last = at;
    send();
  };
}

/**
 * Tells the main process when the person does something in the window (a key, a click, the wheel,
 * or bringing it forward), for App Lock's idle timer. Only what the person does: the window's own
 * refreshes say nothing here, so they can't hold the lock off.
 */
export function useActivityPings(enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const ping = activityPinger(() => void call("security.activity").catch(() => undefined));
    const options = { passive: true, capture: true } as const;
    const events = ["pointerdown", "keydown", "wheel", "focus"] as const;
    for (const name of events) window.addEventListener(name, ping, options);
    return () => {
      for (const name of events) window.removeEventListener(name, ping, options);
    };
  }, [enabled]);
}
