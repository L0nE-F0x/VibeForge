import { wantsAnswer, type MessageKind } from "./messages.js";
import type { ProgramStatus } from "./terminal-look.js";

// Who is waiting on whom, and what a coding CLI is doing now, in one place: Viby's live state,
// `vibeforge who`, the pane and the watch all read it here. Pure.

/** Viby, where a terminal's id goes. */
export const VIBY = "viby";

/** Someone waits for an answer. */
export interface Wait {
  /** The question's message id. */
  id: string;
  /** Who waits, and for whom: terminals, or VIBY. */
  from: string;
  to: string;
  kind: MessageKind;
  /** When it was asked (ms). */
  since: number;
  /** How the question begins. */
  began: string;
  /** It hasn't reached the one it is for yet. */
  onItsWay: boolean;
  /** The one who asked holds its own turn open until the answer is there. */
  held: boolean;
  /** No answer comes by itself: the one who asked was told not to count on it, or a person has to do something first. */
  stalled: boolean;
}

/** The part of a saved message that says who waits (InboxMessage in ./inbox.ts, with its open ends named). */
export interface OpenQuestionLike {
  id: string;
  kind: MessageKind;
  at: number;
  from: string | null;
  to: string | null;
  began: string;
  onItsWay: boolean;
  held?: boolean;
  stalled?: boolean;
}

/** The waits in these open questions, oldest first. One from outside VibeForge, or for a CLI that is away, keeps nobody here waiting. */
export function waitsIn(open: readonly OpenQuestionLike[]): Wait[] {
  return open
    .filter((question): question is OpenQuestionLike & { from: string; to: string } => wantsAnswer(question.kind) && Boolean(question.from && question.to))
    .map(({ id, from, to, kind, at, began, onItsWay, held, stalled }) => ({ id, from, to, kind, since: at, began, onItsWay, held: Boolean(held), stalled: Boolean(stalled) }))
    .sort((a, b) => a.since - b.since);
}

/**
 * CLIs that wait on each other in a ring: a for b while b waits for a, or a longer one. `idle` says
 * whether a CLI does nothing meanwhile; one that works on while it waits holds nobody up. Each ring
 * comes once, from the one that has waited longest.
 */
export function rings(waits: readonly Wait[], idle: (id: string) => boolean): string[][] {
  const next = new Map<string, string[]>();
  for (const wait of waits) {
    if (wait.from === VIBY || wait.to === VIBY || wait.from === wait.to || !idle(wait.from)) continue;
    next.set(wait.from, [...(next.get(wait.from) ?? []), wait.to]);
  }
  const found: string[][] = [];
  const seen = new Set<string>();
  // The waits are oldest first, so the first way into a ring is its longest wait.
  for (const start of next.keys()) {
    const path: string[] = [];
    const walk = (id: string): string[] | null => {
      if (id === start && path.length) return [...path];
      if (path.includes(id)) return null;
      path.push(id);
      for (const to of next.get(id) ?? []) {
        const ring = walk(to);
        if (ring) return ring;
      }
      path.pop();
      return null;
    };
    const ring = walk(start);
    if (!ring || ring.some((id) => seen.has(id))) continue;
    for (const id of ring) seen.add(id);
    found.push(ring);
  }
  return found;
}

/**
 * What a coding CLI is doing:
 * - `working`: in a turn. `stuck`: in a turn, and nothing new has come of it for a long time.
 * - `needsYou`: an approval, a question, a menu or a sign-in is open on its screen.
 * - `waiting`: its turn is over, or held open, and an answer it asked for hasn't come.
 * - `background`: its turn is over, and commands it started still run.
 * - `finished`: its turn is over and nothing is left of it. `ready`: it hasn't had a turn yet.
 */
export const DOING = ["working", "stuck", "needsYou", "waiting", "background", "finished", "ready"] as const;
export type Doing = (typeof DOING)[number];

/** A CLI in a turn that shows nothing new for this long is taken for stuck. A test suite or a build can take a quarter of an hour. */
export const STUCK_AFTER_MS = 20 * 60 * 1000;

/** The other end of an open question, as the window names it. */
export interface WaitView {
  /** The question's message id. */
  id: string;
  name: string;
  /** Its terminal, or VIBY. */
  at: string;
  /** When it was asked (ms), and how it begins. */
  since: number;
  began: string;
  /** Only a person gets the answer going. */
  stalled?: boolean;
}

/** What a coding CLI is doing and who waits for whom, for its pane and the phone. */
export interface DoingView {
  doing: Doing;
  /** Since when (ms): see CliState. */
  since: number;
  /** How many commands it started still run, as far as it says. */
  background: number;
  /** Who it waits for, and who waits for it, the longest wait first. */
  waitsFor: WaitView[];
  waitedOnBy: WaitView[];
  /** The names of those it waits in a circle with, in their order: each waits for the next, and the last for it. */
  ring: string[];
}

/**
 * Whether a CLI gets on without a person: it is in a turn, or another one owes it an answer. Those
 * that wait in a circle don't, nor does one whose answers only a person gets going, and one that
 * only left commands running has ended its turn.
 */
export function getsOn(session: { working?: boolean; doing?: DoingView | null }): boolean {
  const { doing } = session;
  if (!doing) return Boolean(session.working);
  if (doing.doing === "working" || doing.doing === "stuck") return true;
  // One that left commands running can wait for an answer as well.
  const waits = doing.doing === "waiting" || (doing.doing === "background" && doing.waitsFor.length > 0);
  const stalled = doing.waitsFor.length > 0 && doing.waitsFor.every((wait) => wait.stalled);
  return waits && !doing.ring.length && !stalled;
}

/** The one thing that is said of a CLI beside its name. `wait` is the question it is about, `last` the one in the circle that waits for this CLI. */
export type Said =
  | { kind: "ring"; wait: WaitView; last: string }
  | { kind: "waitsFor" | "waitedOnBy"; wait: WaitView }
  | { kind: "background"; count: number }
  | { kind: "stuck"; since: number };

/** The most important first; null when its other marks say enough. */
export function worthSaying(doing: DoingView | null | undefined): Said | null {
  if (!doing) return null;
  const { ring, waitsFor, waitedOnBy } = doing;
  if (ring.length) return { kind: "ring", wait: waitsFor.find((wait) => wait.name === ring[0]) ?? waitsFor[0], last: ring[ring.length - 1] };
  if (waitsFor.length) return { kind: "waitsFor", wait: waitsFor[0] };
  if (doing.doing === "background") return { kind: "background", count: doing.background };
  if (doing.doing === "stuck") return { kind: "stuck", since: doing.since };
  return waitedOnBy.length ? { kind: "waitedOnBy", wait: waitedOnBy[0] } : null;
}

/** A circle as one of those in it sees it: the others, from the one it waits for on; none when it isn't in one. */
export function restOfRing(found: readonly string[][], id: string): string[] {
  const ring = found.find((one) => one.includes(id));
  if (!ring) return [];
  const at = ring.indexOf(id);
  return [...ring.slice(at + 1), ...ring.slice(0, at)];
}

export interface Seen {
  /** Its screen changes: it is in a turn. */
  working: boolean;
  /** What it says about itself, when it does. */
  status: ProgramStatus | null;
  /** The prompt or the menu open on its screen, when one is. */
  prompt: string | null;
  /** An interactive prompt menu has taken the place of its input box. */
  hasMenu?: boolean;
  /** How many commands its own screen says still run. */
  background: number;
  /** An answer it asked for hasn't come. */
  asks: boolean;
  /** It holds its turn open for that answer. */
  holds: boolean;
  /** It has had a turn since it started. */
  worked: boolean;
  /** When anything last came of its turn (ms), while it is in one and that is known. */
  progressAt: number | null;
}

/** What a CLI is doing, from what is seen of it. A person who is needed comes before everything else. */
export function doing(seen: Seen, now: number): Doing {
  const menuNeedsYou = Boolean(seen.hasMenu && seen.status?.state !== "working");
  if (seen.status?.state === "blocked" || ((!seen.working || menuNeedsYou) && seen.prompt)) return "needsYou";
  if (seen.holds) return "waiting";
  if (seen.working) return seen.progressAt !== null && now - seen.progressAt >= STUCK_AFTER_MS ? "stuck" : "working";
  // Quiet while it says it works: what it started still runs, and it goes on by itself after that.
  if (seen.background > 0 || seen.status?.state === "working") return "background";
  if (seen.asks) return "waiting";
  return seen.worked ? "finished" : "ready";
}
