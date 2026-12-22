import { createHash } from "node:crypto";
import { cutText } from "../shared/text.js";
import type { PromptMenu } from "../shared/prompt-menu.js";
import type { Doing } from "../shared/waits.js";
import { WATCH_CHECK_MS, type WatchEntry, type WatchEvent } from "../shared/watch.js";
import type { PlanMessage } from "../shared/orchestrator.js";
import { withoutClocks } from "./doing-text.js";
import type { CliFacts } from "./side-rules.js";

// What is new on a watch, from what was seen at two moments. Every condition worth a word has a key:
// one that wasn't there before is news, and one that is gone can be news again. So nothing is told
// twice, not even after a restart, and nothing is missed while VibeForge was busy. Pure.

/** A CLI a watch looks after, as it is now. `id` in its facts is its terminal. */
export interface SeenCli {
  /** Its run, by which the watch knows it. */
  runId: string;
  /** Its name in the log. */
  label: string;
  facts: CliFacts;
  /** The menu open on its screen: in one line for the log, and as it was read, so that an answer is for exactly that one. */
  asks?: { words: string; menu: PromptMenu };
  /** A person pressed Stop on it: it is theirs until they type in it. */
  stopped?: boolean;
  /** When it came to be doing what it does (ms). */
  since: number;
  /** It has had no turn since it was opened: what it has finished was over before that. */
  fresh?: boolean;
  /** The newest commit where it works. */
  head: string | null;
}

/** A message between them that waits to go in, or a question that waits for its answer. */
export interface SeenMessage {
  facts: PlanMessage;
  from: MessageEnd;
  to: MessageEnd;
  /** It is a question to Viby. */
  toViby: boolean;
  /**
   * `in`: it hasn't gone in yet. `away`: nor can it, until its CLI is opened again. `answer`: its
   * answer hasn't come. `limit`: the two have reached their limit. `introduce`: it is the first one
   * between two workspaces.
   */
  waits: "in" | "away" | "answer" | "limit" | "introduce";
}

/** Who sent a message, or gets it: the terminal, while it has one, and the name in the log. The person, and a terminal outside VibeForge, have none. */
export interface MessageEnd {
  ptyId: string | null;
  name: string;
}

/** A plan whose limit is close. */
export interface SeenLimit {
  /** Another one once the limit has started over. */
  key: string;
  name: string;
  /** The share of it that is used. */
  percent: number;
  /** When it starts over (ms). */
  resetsAt: number | null;
}

export interface WatchSight {
  clis: SeenCli[];
  messages: SeenMessage[];
  /** CLIs that wait on each other, one of them on the watch. */
  rings: MessageEnd[][];
  limits: SeenLimit[];
}

/** A message that waits longer than this to go in, or for its answer, is worth a look. */
export const LATE_IN_MS = 15 * 60 * 1000;
export const LATE_ANSWER_MS = 30 * 60 * 1000;
/** A CLI whose turn is over while its commands run on may be waiting for them. After this long it counts as finished: a server runs for good. */
export const BACKGROUND_MS = 10 * 60 * 1000;

const short = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 10);

/** The key of a prompt on a CLI's screen. `since`: two in a row can ask the same, and are two all the same. A clock that runs beside one makes it no other. */
export function promptKey({ runId, facts, since }: Pick<SeenCli, "runId" | "facts" | "since">): string {
  return `prompt:${runId}:${since}:${short(withoutClocks(facts.prompt ?? ""))}`;
}

/** The key of a limit two CLIs have reached. */
export function limitKey(message: Pick<SeenMessage, "from" | "to">): string {
  return `limit:${[message.from, message.to].map((end) => end.ptyId ?? end.name).sort().join("|")}`;
}

/** One condition of now. */
export interface Condition {
  key: string;
  what: WatchEvent;
  name?: string;
  runId?: string;
  detail?: string;
}

const OVER: ReadonlySet<Doing> = new Set(["finished", "background"]);

/** Everything that is worth a word now. */
export function conditions(sight: WatchSight, now: number): Condition[] {
  const found: Condition[] = [];
  const cliAt = (ptyId: string | null) => sight.clis.find((cli) => cli.facts.id === ptyId);
  const about = (end: MessageEnd) => {
    const runId = cliAt(end.ptyId)?.runId;
    return { ...(end.name ? { name: end.name } : {}), ...(runId ? { runId } : {}) };
  };
  for (const cli of sight.clis) {
    const { runId, label: name, facts, since, fresh, stopped } = cli;
    const { doing, prompt, lastAnswer } = facts;
    if (stopped) continue;
    const who = { name, runId };
    const asks = cli.asks?.words || prompt;
    if (doing === "needsYou") found.push({ key: promptKey(cli), what: "prompt", ...who, ...(asks ? { detail: asks } : {}) });
    if (doing === "stuck") found.push({ key: `stuck:${runId}:${since}`, what: "stuck", ...who });
    if (OVER.has(doing) && !fresh && (doing === "finished" || now - since >= BACKGROUND_MS)) found.push({ key: `finished:${runId}:${since}`, what: "finished", ...who, ...(lastAnswer ? { detail: cutText(lastAnswer, 200) } : {}) });
  }
  for (const message of sight.messages) {
    const { facts, from, to, toViby, waits } = message;
    if (toViby) found.push({ key: `question:${facts.id}`, what: "question", ...about(from), detail: cutText(facts.text, 200) });
    else if (waits === "limit") {
      const key = limitKey(message);
      if (!found.some((one) => one.key === key)) found.push({ key, what: "limit", ...about(from), detail: to.name });
    } else if (waits === "introduce") found.push({ key: `introduce:${facts.id}`, what: "introduce", ...about(from), detail: to.name });
    else if (waits !== "away" && facts.age >= (waits === "in" ? LATE_IN_MS : LATE_ANSWER_MS)) {
      found.push({ key: `late-${waits}:${facts.id}`, what: "late", ...about(to), detail: [from.name, cutText(facts.text, 160)].filter(Boolean).join(": ") });
    }
  }
  for (const ring of sight.rings) {
    const [first, ...rest] = ring;
    found.push({ key: `ring:${ring.map((end) => end.ptyId).sort().join("|")}`, what: "ring", ...about(first), detail: rest.map((end) => end.name).join(", ") });
  }
  for (const limit of sight.limits) found.push({ key: `quota:${limit.key}`, what: "quota", name: limit.name, detail: `${Math.floor(limit.percent)}%` });
  return found;
}

/** The conditions that weren't there before, as lines for the log. `known` are the keys that were. */
export function news(now: readonly Condition[], known: ReadonlySet<string>, at: number): Array<WatchEntry & { key: string; what: WatchEvent }> {
  return now.filter((condition) => !known.has(condition.key)).map((condition) => ({ at, ...condition }));
}

/**
 * What the slow look compares: what each CLI is doing, its last answer, the commits, and the
 * messages that wait. A CLI that works on without any of that changing is no reason to wake Viby.
 */
export function fingerprint(sight: WatchSight): string {
  return short(
    JSON.stringify([
      sight.clis.map(({ runId, facts, head, stopped }) => (stopped ? [runId] : [runId, facts.doing, withoutClocks(facts.prompt ?? ""), facts.lastAnswer ?? "", head])),
      sight.messages.map(({ facts, waits }) => [facts.id, waits]).sort(),
      sight.limits.map((limit) => limit.key).sort(),
    ]),
  );
}

/** Whether the slow look has something to show Viby: long enough after the last time, and not the same as then. */
export function checkDue(lastWake: number, before: string, sight: WatchSight, now: number): boolean {
  return now - lastWake >= WATCH_CHECK_MS && fingerprint(sight) !== before;
}
