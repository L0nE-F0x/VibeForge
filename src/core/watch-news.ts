import { createHash } from "node:crypto";
import { cutText } from "../shared/text.js";
import type { Doing } from "../shared/waits.js";
import { WATCH_CHECK_MS, type WatchEntry, type WatchEvent } from "../shared/watch.js";
import type { PlanMessage } from "../shared/orchestrator.js";
import type { CliFacts } from "./side-rules.js";

// What is new on a watch, from what was seen at two moments. Every condition worth a word has a key:
// one that wasn't there before is news, and one that is gone can be news again. So nothing is told
// twice, not even after a restart, and nothing is missed while VibeForge was busy. Pure.

/** A CLI a watch looks after, as it is now. `id` in its facts is its terminal. */
export interface SeenCli {
  /** Its run, by which the watch knows it. */
  runId: string;
  facts: CliFacts;
  /** When it came to be doing what it does (ms). */
  since: number;
  /** The newest commit where it works. */
  head: string | null;
}

/** A message between them that waits to go in, or a question that waits for its answer. */
export interface SeenMessage {
  facts: PlanMessage;
  /** The terminals at both ends. `toViby`: it is a question to Viby. */
  from: string | null;
  to: string | null;
  toViby: boolean;
  /** `in`: it hasn't gone in yet. `answer`: its answer hasn't come. `limit`: the two have reached their limit. */
  waits: "in" | "answer" | "limit";
}

export interface WatchSight {
  clis: SeenCli[];
  messages: SeenMessage[];
  /** CLIs that wait on each other, by terminal. */
  rings: string[][];
  /** Plan limits that are close: a key that changes when they start over, and what to say. */
  limits: Array<{ key: string; text: string }>;
}

/** A message that waits longer than this to go in, or for its answer, is worth a look. */
export const LATE_IN_MS = 15 * 60 * 1000;
export const LATE_ANSWER_MS = 30 * 60 * 1000;
/** A CLI whose turn is over while its commands run on may be waiting for them. After this long it counts as finished: a server runs for good. */
export const BACKGROUND_MS = 10 * 60 * 1000;

const short = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 10);

/** The key of a prompt on a CLI's screen, also for what Viby hands to the person about it. */
export function promptKey(runId: string, prompt: string): string {
  return `prompt:${runId}:${short(prompt)}`;
}

/** One condition of now. */
export interface Condition {
  key: string;
  what: WatchEvent;
  name?: string;
  detail?: string;
}

const OVER: ReadonlySet<Doing> = new Set(["finished", "background"]);

/** Everything that is worth a word now. */
export function conditions(sight: WatchSight, now: number): Condition[] {
  const found: Condition[] = [];
  const nameOf = (ptyId: string | null) => sight.clis.find((cli) => cli.facts.id === ptyId)?.facts.name;
  for (const { runId, facts, since } of sight.clis) {
    const { doing, name } = facts;
    if (doing === "needsYou") found.push({ key: promptKey(runId, facts.prompt ?? ""), what: "prompt", name, ...(facts.prompt ? { detail: facts.prompt } : {}) });
    if (doing === "stuck") found.push({ key: `stuck:${runId}:${since}`, what: "stuck", name });
    if (OVER.has(doing) && (doing === "finished" || now - since >= BACKGROUND_MS)) found.push({ key: `finished:${runId}:${since}`, what: "finished", name, ...(facts.lastAnswer ? { detail: cutText(facts.lastAnswer, 200) } : {}) });
  }
  const pairs = new Set<string>();
  for (const { facts, from, to, toViby, waits } of sight.messages) {
    if (toViby) found.push({ key: `question:${facts.id}`, what: "question", name: facts.from, detail: cutText(facts.text, 200) });
    else if (waits === "limit") {
      const pair = [from ?? facts.from, to ?? facts.to].sort().join("|");
      if (!pairs.has(pair)) found.push({ key: `limit:${pair}`, what: "limit", name: facts.from, detail: facts.to });
      pairs.add(pair);
    } else if (facts.age >= (waits === "in" ? LATE_IN_MS : LATE_ANSWER_MS)) {
      found.push({ key: `late-${waits}:${facts.id}`, what: "late", name: facts.to, detail: `${facts.from}: ${cutText(facts.text, 160)}` });
    }
  }
  for (const ring of sight.rings) {
    const names = ring.map((ptyId) => nameOf(ptyId) ?? ptyId);
    found.push({ key: `ring:${[...ring].sort().join("|")}`, what: "ring", name: names[0], detail: names.slice(1).join(", ") });
  }
  for (const limit of sight.limits) found.push({ key: `quota:${limit.key}`, what: "quota", detail: limit.text });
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
      sight.clis.map(({ runId, facts, head }) => [runId, facts.doing, facts.prompt ?? "", facts.lastAnswer ?? "", head]),
      sight.messages.map(({ facts, waits }) => [facts.id, waits]).sort(),
      sight.limits.map((limit) => limit.key).sort(),
    ]),
  );
}

/** Whether the slow look has something to show Viby: long enough after the last time, and not the same as then. */
export function checkDue(lastWake: number, before: string, sight: WatchSight, now: number): boolean {
  return now - lastWake >= WATCH_CHECK_MS && fingerprint(sight) !== before;
}
