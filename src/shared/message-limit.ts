// How many messages CLIs may send before a person steps in (Settings → Agents together): between two
// CLIs, and from one CLI to Viby. A number, or Unlimited.

/**
 * No limit. A word, as settings.json, the window and Viby's settings steps all carry it: JSON turns
 * Infinity into null, and a VibeForge from before Unlimited reads 0 as 1, but this as its default.
 */
export const UNLIMITED = "unlimited";
export type MessageLimit = number | typeof UNLIMITED;

/** The most a limit in numbers can be. */
export const MESSAGE_LIMIT_MOST = 50;

/** `value` as a limit; null for anything that isn't one. */
export function messageLimit(value: unknown): MessageLimit | null {
  if (typeof value === "string") return value.trim().toLowerCase() === UNLIMITED ? UNLIMITED : null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.max(1, Math.min(Math.round(value), MESSAGE_LIMIT_MOST));
}

/** Whether `count` messages are all that `limit` allows. Never, when it is Unlimited. */
export const atLimit = (count: number, limit: MessageLimit): boolean => limit !== UNLIMITED && count >= limit;

/** Whether `next` allows more messages than `now`. */
export const allowsMore = (next: MessageLimit, now: MessageLimit): boolean => now !== UNLIMITED && (next === UNLIMITED || next > now);
