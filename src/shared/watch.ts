import { cleanModel } from "./launch-options.js";
import { actsIn, asksLeave, asksToGoOn, beyondLeave, givesLeave, isConsent, LIVE, needsPerson } from "./leave.js";
import type { OrchestratorStep } from "./orchestrator.js";
import type { WatchCondition } from "./proactive-voice.js";

// Viby on watch: the person names some CLIs, what they should get done and until when, and Viby
// looks after them meanwhile. What a watch is, when it may wake Viby, what Viby may do on one by
// itself, and how its log becomes a report. Pure, so the service, the window and the phone agree.

/**
 * What every watch may do is look, send messages and answer questions. These the person can allow
 * besides, when they start one. Everything else waits for them.
 */
export const WATCH_EXTRAS = ["prompts", "merge", "push", "discard", "start"] as const;
export type WatchExtra = (typeof WATCH_EXTRAS)[number];

/** What keeps watch, and how often it may be woken (Settings → Viby). */
export interface WatchSettings {
  /** The CLI that thinks on a watch; empty for the one that plans for Viby. */
  engine: string;
  /** Its model and effort; empty for its own. */
  model: string;
  effort: string;
  /** How often it may be woken in an hour. */
  perHour: number;
}

/** The settings of a watch, from whatever settings.json has. A model and an effort belong to a CLI: without one picked they mean nothing. */
export function normalizeWatchSettings(raw: unknown): WatchSettings {
  const from = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof WatchSettings, unknown>>;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
  const engine = text(from.engine).slice(0, 80);
  const effort = text(from.effort).toLowerCase();
  const { min, max } = WATCH_PER_HOUR_RANGE;
  const perHour = typeof from.perHour === "number" && Number.isFinite(from.perHour) ? Math.round(from.perHour) : WATCH_PER_HOUR;
  return {
    engine,
    model: engine ? cleanModel(text(from.model)) : "",
    effort: engine && /^[a-z]{2,12}$/.test(effort) ? effort : "",
    perHour: Math.min(max, Math.max(min, perHour)),
  };
}

/** What can wake Viby. */
export const WATCH_EVENTS = [
  /** A CLI ended its turn. */
  "finished",
  /** An approval, a question or a menu is open on its screen. */
  "prompt",
  /** It asked Viby something. */
  "question",
  /** A message to it waits too long, or its answer does. */
  "late",
  /** Two of them have traded as many messages as Settings allows. */
  "limit",
  /** The first message between two workspaces, which only a person can let through. */
  "introduce",
  /** Nothing shows that a message of Viby's arrived. */
  "lost",
  /** It is in a turn that shows nothing new. */
  "stuck",
  /** Some of them wait on each other. */
  "ring",
  /** A plan limit gets close. */
  "quota",
  /** It closed. */
  "closed",
  /** VibeForge started again in the middle of the watch. */
  "restart",
  /** The slow regular look, when something has changed since Viby last saw them. */
  "check",
  /** The time Viby asked to be woken at. */
  "alarm",
] as const;
export type WatchEvent = (typeof WATCH_EVENTS)[number];

/** What Viby did, for the log. */
export type WatchDeed =
  /** It wrote to a CLI, answered a question, let two go on past their limit, or took a message back. */
  | "told"
  | "answered"
  | "letGoOn"
  | "withdrew"
  /** With the person's leave: it answered a prompt, merged a copy or threw one away, or started a CLI. */
  | "pressed"
  | "merged"
  | "discarded"
  | "started";

/** What a line of the log says: an event, or what came of it. */
export type WatchWhat =
  | WatchEvent
  | WatchDeed
  /** It asked to be woken at a time. */
  | "later"
  /** Something waits for the person. */
  | "wants"
  /** What Viby had to say about it. */
  | "said"
  /** Viby couldn't be woken, or a step failed. */
  | "problem"
  /** The person changed the watch. */
  | "changed"
  /** Nothing was looked at for a while: VibeForge was closed or held back by its lock, or the computer slept. */
  | "gap";

/** What a thing that waits for the person is. */
export type WatchAsk =
  /** An approval or a question is open on a CLI's screen. */
  | "prompt"
  /** A CLI asked Viby something, and has no answer. */
  | "question"
  /** Two CLIs have reached the limit, or it is the first message between two workspaces. */
  | "limit"
  | "introduce"
  /** A CLI hasn't been opened again since VibeForge started. */
  | "away"
  /** Viby hands it to them, in its own words. */
  | "person"
  /** What Viby would do and may not: write this to a CLI, answer so, take a message back, press that, and so on. */
  | "tell"
  | "answer"
  | "withdraw"
  | "press"
  | "merge"
  | "discard"
  | "start"
  | "other"
  /** Viby can't be woken. */
  | "asleep";

export interface WatchEntry {
  /** When (ms). */
  at: number;
  what: WatchWhat;
  /** For `wants`: what it is. For `problem`: what Viby tried, when it was something it does. */
  ask?: WatchAsk;
  /** Which CLI it is about, as it is called, and its run, to find it by. */
  name?: string;
  runId?: string;
  /** The rest of it, in its own words: a question, an answer, a copy's name, what Viby said. */
  detail?: string;
  /** For `problem`: why, in VibeForge's words or a CLI's. */
  why?: string;
  /** For `wants`: what tells one such thing from another, so that it is noted once and goes when it is dealt with. */
  key?: string;
  /** For `gap`: when it began (ms). It was over at `at`. */
  since?: number;
  /** For `later`: the time (ms). */
  due?: number;
}

/** A CLI a watch looks after. */
export interface Watched {
  /** Its run, to find it again after a restart. Empty when none is kept of it. */
  runId: string;
  label: string;
  /** Its terminal, while it is open. */
  ptyId: string | null;
  /** It ended by itself or a person closed it. Without this, one that has no terminal is waited for: VibeForge restarted. */
  closed?: boolean;
}

/** How a watch ended. */
export type WatchEnd = "time" | "stopped" | "lockdown" | "gone";

export interface Watch {
  id: string;
  /** What the person wants of it, in their words. */
  goal: string;
  /** When it began, and when it is over (ms). */
  from: number;
  until: number;
  watched: Watched[];
  allowed: WatchExtra[];
  /** What thinks on it: the engine the person started it with. Never another one by itself. */
  engineId: string;
  log: WatchEntry[];
  /** When it woke Viby (ms), the last hour's worth. */
  wakes: number[];
  /** How often it has woken Viby in all. */
  woken: number;
  /** Optional natural-language proactive call conditions attached to this watch. */
  proactiveNaturalText?: string;
  /** Interpreted, editable proactive call conditions attached to this watch. */
  proactiveConditions?: WatchCondition[];
  ended?: { how: WatchEnd; at: number };
}

/** What the person asks for when they start a watch, or change one. */
export interface WatchRequest {
  goal: string;
  /** Until when (ms); null for the usual time. */
  until?: number | null;
  /** The terminals of the CLIs. */
  ptyIds: readonly string[];
  allowed?: readonly WatchExtra[];
  /** Optional natural-language proactive call conditions ("only call me if..."). */
  proactiveNaturalText?: string;
  /** Optional explicit editable proactive call conditions. */
  proactiveConditions?: readonly WatchCondition[];
}

/** The same from the window, whatever it holds: only what is there and makes sense. */
export function readWatchRequest(raw: unknown): Partial<WatchRequest> {
  const from = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof WatchRequest, unknown>>;
  const rawConditions = Array.isArray(from.proactiveConditions)
    ? from.proactiveConditions.filter(
        (item): item is WatchCondition =>
          Boolean(item && typeof item === "object" && typeof (item as WatchCondition).id === "string" && typeof (item as WatchCondition).kind === "string" && typeof (item as WatchCondition).label === "string" && Array.isArray((item as WatchCondition).keywords)),
      )
    : undefined;
  return {
    ...(isText(from.goal) ? { goal: from.goal } : {}),
    ...(isTime(from.until) || from.until === null ? { until: from.until } : {}),
    ...(Array.isArray(from.ptyIds) ? { ptyIds: from.ptyIds.filter(isText) } : {}),
    ...(Array.isArray(from.allowed) ? { allowed: parseExtras(from.allowed.filter(isText)) } : {}),
    ...(isText(from.proactiveNaturalText) ? { proactiveNaturalText: from.proactiveNaturalText } : {}),
    ...(rawConditions ? { proactiveConditions: rawConditions } : {}),
  };
}

/** The watch that is on, as the window and the phone are shown it. */
export interface WatchView extends Pick<Watch, "id" | "goal" | "from" | "until" | "watched" | "allowed" | "engineId" | "woken" | "proactiveNaturalText" | "proactiveConditions"> {
  /** What waits for the person, oldest first. */
  needs: WatchLine[];
  /** The end of its log, oldest first. */
  log: WatchEntry[];
  /** Viby is looking at them right now. */
  thinking: boolean;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Longer than this, a watch is a mistake: nobody has looked for two days. */
export const WATCH_LONGEST_MS = 48 * HOUR;
/** How long one lasts when the person doesn't say. */
export const WATCH_DEFAULT_MS = 8 * HOUR;
/** The most CLIs one looks after: each costs room in what Viby is told. */
export const WATCH_MOST = 12;
/** How often Viby may be woken in an hour unless Settings says otherwise, and what Settings offers. */
export const WATCH_PER_HOUR = 10;
export const WATCH_PER_HOUR_RANGE = { min: 1, max: 30 } as const;
/** The slow regular look. */
export const WATCH_CHECK_MS = 30 * MINUTE;
/** The log keeps this many lines: the newest, and what still waits for the person. */
export const WATCH_LOG_MOST = 400;

/** Someone does nothing until these are dealt with. */
const PRESSING: ReadonlySet<WatchEvent> = new Set(["prompt", "question", "limit", "ring", "alarm"]);

/** Events that come together wake Viby once: how long after the first the rest may still come. */
export function gatherMs(events: readonly WatchEvent[]): number {
  return events.some((event) => PRESSING.has(event)) ? 5_000 : 20_000;
}

/** The least time between two wakes: shorter when someone is held up. */
function gapMs(events: readonly WatchEvent[]): number {
  return events.some((event) => PRESSING.has(event)) ? 30_000 : 2 * MINUTE;
}

/**
 * The earliest Viby may be woken for these events (ms): after they have gathered, not right after
 * the last time, and no more than `perHour` times in any hour. When `perHour` is at least 6,
 * routine non-pressing wakes (`"finished"`, `"check"`) leave up to 3 slots in reserve so an
 * interactive `"prompt"` or `"question"` is not starved for an hour by background completions.
 */
export function wakeAt(events: readonly WatchEvent[], first: number, wakes: readonly number[], perHour: number): number {
  const last = wakes.at(-1);
  const pressing = events.some((event) => PRESSING.has(event));
  const reserve = !pressing && perHour >= 6 ? Math.min(3, Math.floor(perHour / 3)) : 0;
  const cap = Math.max(1, perHour - reserve);
  const full = wakes.length >= cap ? wakes[wakes.length - cap] + HOUR : 0;
  return Math.max(first + gatherMs(events), last === undefined ? 0 : last + gapMs(events), full);
}

/** The wakes that still count towards an hour's worth. */
export function recentWakes(wakes: readonly number[], now: number): number[] {
  return wakes.filter((at) => now - at < HOUR);
}

/** Until when a watch goes that the person asked for until `until` (ms), or for no time in particular. */
export function watchEnd(until: number | null, now: number): number {
  const asked = until !== null && Number.isFinite(until) ? until : now + WATCH_DEFAULT_MS;
  return Math.min(Math.max(asked, now + MINUTE), now + WATCH_LONGEST_MS);
}

/** The extras among these words ("push, merge", or what a planner wrote). */
export function parseExtras(text: string | readonly string[] | null | undefined): WatchExtra[] {
  const words = (typeof text === "string" ? text.split(/[\s,;|]+/) : (text ?? [])).map((word) => word.trim().toLowerCase());
  return WATCH_EXTRAS.filter((extra) => words.includes(extra));
}

export type ParsedWatchAllow =
  | { kind: "unset" }
  | { kind: "ok"; allowed: WatchExtra[] }
  | { kind: "invalid"; unknown: string[] };

const WATCH_EXTRA_SET: ReadonlySet<string> = new Set<string>(WATCH_EXTRAS);
const WATCH_NONE_WORDS: ReadonlySet<string> = new Set(["none", "nothing", "off", "false"]);
const WATCH_ALL_WORDS: ReadonlySet<string> = new Set(["all", "everything"]);

function classifyWatchTokens(tokens: readonly string[]): ParsedWatchAllow {
  const cleaned = tokens.map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (!cleaned.length) return { kind: "ok", allowed: [] };
  const unknown: string[] = [];
  const picked = new Set<WatchExtra>();
  let wantsAll = false;
  let wantsNone = false;
  for (const tok of cleaned) {
    if (WATCH_EXTRA_SET.has(tok)) picked.add(tok as WatchExtra);
    else if (WATCH_ALL_WORDS.has(tok)) wantsAll = true;
    else if (WATCH_NONE_WORDS.has(tok)) wantsNone = true;
    else if (!unknown.includes(tok)) unknown.push(tok);
  }
  if (unknown.length > 0) return { kind: "invalid", unknown };
  if (wantsAll) return { kind: "ok", allowed: [...WATCH_EXTRAS] };
  if (wantsNone && picked.size === 0) return { kind: "ok", allowed: [] };
  return { kind: "ok", allowed: WATCH_EXTRAS.filter((extra) => picked.has(extra)) };
}

/**
 * Deterministically parse Watch permission flags from a step's `options` string (`allow=prompts,push`,
 * `allow=all`, `allow=none`, `permissions=...`, JSON `{"allow":[...]}`, or JSON boolean map
 * `{"prompts":true,...}`), rejecting unrecognized permission tokens instead of silently dropping them.
 */
export function parseWatchAllowOption(options: string | undefined): ParsedWatchAllow {
  const raw = (options ?? "").trim();
  if (!raw) return { kind: "unset" };

  if (raw.startsWith("{") && raw.endsWith("}")) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const direct = rec.allow ?? rec.allowed ?? rec.permissions ?? rec.permission;
        if (direct !== undefined) {
          if (typeof direct === "boolean") {
            return { kind: "ok", allowed: direct ? [...WATCH_EXTRAS] : [] };
          }
          if (Array.isArray(direct)) {
            const items = direct.map((v) => String(v ?? "").trim()).filter(Boolean);
            return classifyWatchTokens(items);
          }
          if (typeof direct === "string") {
            const words = direct.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
            return classifyWatchTokens(words);
          }
        }
        const extraEntries = Object.entries(rec).filter(([k]) => WATCH_EXTRA_SET.has(k.trim().toLowerCase()));
        if (extraEntries.length > 0) {
          const picked = new Set<WatchExtra>();
          for (const [k, v] of extraEntries) {
            const flag = typeof v === "boolean" ? v : /^(?:true|1|yes|on)$/i.test(String(v ?? "").trim());
            if (flag) picked.add(k.trim().toLowerCase() as WatchExtra);
          }
          return { kind: "ok", allowed: WATCH_EXTRAS.filter((extra) => picked.has(extra)) };
        }
      }
    } catch {
      /* fall through to key=value parsing */
    }
  }

  const said = /\b(?:allow(?:ed)?|permissions?)["']?\s*[=:]\s*([^=:;}\]]*)/i.exec(raw);
  if (said) {
    const tokens = said[1].toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
    return classifyWatchTokens(tokens);
  }

  if (!/[=:]/.test(raw)) {
    const bare = raw.toLowerCase().match(/[a-z0-9_-]+/g) ?? [];
    if (
      bare.length > 0 &&
      bare.every((tok) => WATCH_EXTRA_SET.has(tok) || WATCH_ALL_WORDS.has(tok) || WATCH_NONE_WORDS.has(tok))
    ) {
      return classifyWatchTokens(bare);
    }
  }

  return { kind: "unset" };
}

/**
 * What a `watch` step lets Viby do besides, by its options ("allow=prompts,push"; "allow=none" for
 * nothing more; "allow=all" for all 5 permissions). Null when unset or invalid.
 */
export function allowedBy(options: string | undefined): WatchExtra[] | null {
  const parsed = parseWatchAllowOption(options);
  return parsed.kind === "ok" ? parsed.allowed : null;
}

/** The same as a step keeps it. */
export function allowOption(extras: readonly WatchExtra[]): string {
  return `allow=${extras.join(",") || "none"}`;
}

// ---------------------------------------------------------------- what Viby may do by itself

/** Besides the words of leave.ts, which are the same for every answer of Viby's: commands. */
const COMMANDS: ReadonlyArray<readonly [extra: WatchExtra, words: RegExp]> = [
  ["push", LIVE],
  ["push", /\bnpm\s+version\b|\bgh\s+(?:pr\s+create|release|repo|workflow)\b|\b(?:terraform|kubectl)\s+apply\b|--prod(?:uction)?\b|\b(?:vercel|netlify)\s+\S/i],
  [
    "discard",
    /(?:^|[\s;&|("'`])(?:rm|unlink|shred|dropdb|mkfs\S*)\s+\S|\btruncate\s+-|\bprune\b|\bclean\s+-\w*f\w*|--hard\b|\bforce[- ]push|\bpush\b.*\s(?:--force\S*|-f\b)|\b(?:branch|tag)\s+-d\b|\bstash\s+(?:drop|clear)\b|\bgit\s+(?:restore\b|(?:checkout|switch)\s+(?:.*\s)?(?:--|\.|-f|--force)(?:\s|$))|\bterraform\s+destroy\b/i,
  ],
];
/** It acts as somebody else, or on another computer: nothing a watch has a leave for. */
const ELSEWHERE = /(?:^|[\s;&|("'`])(?:sudo|doas|pkexec|su|ssh|scp|sftp|rsync)\s+\S/i;
export function actsElsewhere(command: string): boolean {
  return ELSEWHERE.test(command.replace(/\s+/g, " "));
}

/** Said right before one of those words, it isn't an order to do it: "don't push", "without merging". Not "don't forget to push", nor a "don't" about something else. */
const NOT = /\b(?:(?:is|are|was|were|does|did|should|must|need)n['’]t|don['’]?t|do\s+not|never|not|without|no\s+need|no|nobody|leave|until|before|instead\s+of|avoid)(?:\s+(?:to|the|a|an|any|anything|ever|even|yet|you|we|it|this|that|your))*\s*$/i;
/** "Don't commit, push or merge": one "don't" for all of them. Not in "don't worry, push it or merge it". */
const NOT_ANY = /\b(don['’]?t|do\s+not|never|without|no\s+need\s+to|not)\s+(?!worry|wait|hesitate|forget|stop|bother|mind|panic|hold|be\b)((?:[\w'’-]+(?:\s+[\w'’-]+){0,2},\s*){0,4}?)([\w'’-]+(?:\s+[\w'’-]+){0,2}),?\s+(?:or|nor)\s+/gi;
const eachRefused = (text: string) => text.replace(NOT_ANY, (_all, not: string, first: string, last: string) => `${[...first.split(","), last].map((one) => one.trim()).filter(Boolean).map((one) => `${not} ${one}`).join(". ")}. ${not} `);
/** "Pushing waits for the person", "leave the merge to them": said of who does it. */
const THEIRS = /\b(?:waits?|stays?|left|leave|up|decides?|belongs?)\b(?:\s+[\w'’]+){0,4}\s+(?:the person|them)\b|\bthe person\b(?:\s+[\w'’]+){0,3}\s+decides?\b/i;
/** Where one part of a sentence ends: "No problem, merge it" says to merge. */
const PARTS = /([.,:;!?]+(?:\s|$)|\n|\s[—–-]+\s|[()→]|\s(?:and|but|then|so)\s)/i;
const PAST = /(?:ed|ten)$/i;
/** "Codex has merged it" and "the merged branch" are news. "It is merged", said of what should be, isn't. */
const NEWS = /\b(?:has|had|was|were|already|just)(?:\s+(?!to\b)[\w'’]+){0,2}\s*$|\b(?:i|we|you|they)(?:\s+have|['’]ve)(?:\s+(?!to\b)[\w'’]+)?\s*$/i;
const ADJECTIVE = /\b(?:the|a|an|your|its|any|this|that)\s*$/i;
/** "When Codex pushes": somebody else does it. */
const THEY_DO = /(?:es|s)$/i;
/** The merge of something, or a push the other way, is no order either. */
const NO_ORDER = /^merge\s+(?:base|marker)|^push(?:ing)?\s+back(?=\s+(?:if|when|on)\b|\W*$)/i;

/**
 * Which extras a message to a CLI needs: "yes, merge it" has it do what waits for the person as
 * surely as doing it. "Don't push yet" needs none. English only, and a second line of defence: the
 * CLI is also told, with every message, what Viby can't approve. `command`: it is what a prompt asks
 * leave for, where no word takes another back (`echo "not yet" && git push`).
 */
export function extrasIn(text: string, { command: asCommand = false } = {}): WatchExtra[] {
  const found = new Set<WatchExtra>();
  if (asCommand) {
    // A narrow terminal breaks a command where it likes: between two words, or in the middle of one.
    for (const whole of [text.replace(/\s+/g, " "), text.replace(/\n/g, "")]) {
      for (const { leave } of actsIn(whole)) found.add(leave);
      for (const [extra, words] of COMMANDS) if (words.test(whole)) found.add(extra);
    }
    return WATCH_EXTRAS.filter((extra) => found.has(extra));
  }
  const words = eachRefused(text);
  const code = actsIn(words).some(({ to }) => to === "code");
  let news = false;
  const parts = words.split(PARTS);
  for (let index = 0; index < parts.length; index += 2) {
    const part = parts[index];
    // "Codex has pushed its branch and merged main": one "has" for both.
    if (index && !/and/i.test(parts[index - 1])) news = false;
    if (THEIRS.test(part)) continue;
    for (const { leave, to, word, at } of actsIn(part)) {
      const before = part.slice(0, at);
      if (PAST.test(word)) {
        news ||= NEWS.test(before) && !/\buntil\b/i.test(before);
        if (news || ADJECTIVE.test(before)) continue;
      } else if (THEY_DO.test(word)) continue;
      // Its own work on the code: an import, two functions.
      if (NO_ORDER.test(part.slice(at)) || to === "code" || (to === "before" && code) || NOT.test(before)) continue;
      found.add(leave);
    }
  }
  const line = words.replace(/\s+/g, " ");
  for (const [extra, command] of COMMANDS) {
    const said = command.exec(line);
    if (said && !NOT.test(line.slice(0, said.index))) found.add(extra);
  }
  return WATCH_EXTRAS.filter((extra) => found.has(extra));
}

/** The questions at the end of what a CLI last said: what a "go ahead" to it is about. */
function questionsIn(answer: string): string {
  return (answer.slice(-1500).match(/[^.?!\n]*\?/g) ?? []).join("\n");
}

/** What an inspection may look at on a watch: the CLIs, their work and the plan limits. Not the person's screen. */
const NOT_ON_WATCH = new Set(["screen", "desktop", "zoom", "app-ui", "browser-ui", "windows"]);

export type WatchVerdict =
  | { ok: true }
  /** Not by itself: `needs` is what the person would have to have allowed, or null when it is always theirs. */
  | { ok: false; needs: WatchExtra | null };

/**
 * Whether Viby may carry out this step on a watch by itself. This is what holds it to its limits,
 * whatever its planner answers and whatever Settings → Viby says about asking. `covers`: whether a
 * terminal is one the watch looks after. `asked`: the question an answer is for, what the CLI last
 * said to which a message goes, or what the prompt says that a key step answers. `ours`: whether the
 * message that a talk step names is one Viby may see to: a watched CLI's, and not kept back. `refuses`: whether that key says no. `theirs`: whether it is the
 * person's in any case.
 */
export function watchVerdict(
  step: Pick<OrchestratorStep, "kind" | "action" | "prompt" | "target">,
  allowed: readonly WatchExtra[],
  covers: (ptyId: string) => boolean,
  { asked = "", refuses = false, theirs = false, ours = true }: { asked?: string; refuses?: boolean; theirs?: boolean; ours?: boolean } = {},
): WatchVerdict {
  const yes: WatchVerdict = { ok: true };
  const never: WatchVerdict = { ok: false, needs: null };
  const need = (...extras: WatchExtra[]): WatchVerdict => {
    const missing = extras.find((extra) => !allowed.includes(extra));
    return missing ? { ok: false, needs: missing } : yes;
  };
  /** What these words to a CLI come to, with the question they are for. */
  const says = (words: string, question = ""): WatchVerdict => {
    const both = `${question}\n${words}`;
    if (beyondLeave(both) || givesLeave(words)) return never;
    const extras = extrasIn(both);
    if (extras.length) return need(...extras);
    return asksLeave(question) && !asksToGoOn(question) ? never : yes;
  };
  switch (step.kind) {
    case "read":
      return yes;
    case "inspect":
      return NOT_ON_WATCH.has(step.action ?? "") ? never : yes;
    case "tell":
      // "/compact" or "!rm" is a command to the CLI, not a message.
      if (!covers(step.target) || /^\s*[/!]/.test(step.prompt)) return never;
      // "Yes, go ahead" is an answer to what it asked at the end of its turn.
      return isConsent(step.prompt) ? says(step.prompt, questionsIn(asked)) : says(step.prompt);
    case "talk": {
      if (!ours) return never;
      if (step.action === "go-on" || step.action === "withdraw") return yes;
      if (step.action !== "answer") return never;
      // "Yes" to "May I push?" allows as much as "push it" does.
      const verdict = says(step.prompt, asked);
      return verdict.ok && !extrasIn(`${asked}\n${step.prompt}`).length && needsPerson(step.prompt, asked) ? never : verdict;
    }
    case "key":
      if (!covers(step.target) || theirs || (!refuses && actsElsewhere(asked))) return never;
      // "Yes" to a prompt that wants to push is as good as pushing.
      return need("prompts", ...(refuses ? [] : extrasIn(asked, { command: true })));
    case "apply":
      return need("merge");
    case "discard":
      return need("discard");
    case "start":
      return beyondLeave(step.prompt) || givesLeave(step.prompt) ? never : need("start", ...extrasIn(step.prompt));
    case "reminder":
      return yes;
    default:
      return never;
  }
}

// ---------------------------------------------------------------- the log and the report

/** The log with `entry`, without a second line about a thing that still waits for the person. A full one lets go of its oldest line that nothing waits on. */
export function logged(log: readonly WatchEntry[], entry: WatchEntry): WatchEntry[] {
  if (entry.key && log.some((line) => line.key === entry.key)) return [...log];
  const lines = [...log, entry];
  if (lines.length > WATCH_LOG_MOST) lines.splice(Math.max(0, lines.findIndex((line) => !line.key)), 1);
  return lines;
}

/** Something that waited for the person has been dealt with: it happened, and it waits no more. */
export function dealtWith(log: readonly WatchEntry[], waits: (key: string) => boolean): WatchEntry[] {
  return log.map((line) => {
    if (!line.key || waits(line.key)) return line;
    const { key: _key, ...rest } = line;
    return rest;
  });
}

/** One line of a report: the same thing about the same CLI, counted. */
export interface WatchLine extends Pick<WatchEntry, "what" | "ask" | "name" | "runId" | "detail" | "why"> {
  count: number;
  /** When it last was (ms). */
  at: number;
  /** For `gap`: when it began (ms). */
  since?: number;
}

export interface WatchReport {
  goal: string;
  from: number;
  to: number;
  how: WatchEnd;
  names: string[];
  /** What happened, and what Viby did about it, oldest first. */
  happened: WatchLine[];
  decided: WatchLine[];
  /** What still waits for the person. */
  needs: WatchLine[];
  /** How often Viby was woken. */
  woken: number;
}

const DECIDED: ReadonlySet<WatchWhat> = new Set(["told", "answered", "letGoOn", "withdrew", "pressed", "merged", "discarded", "started", "said"]);
/** Said once each, in their own words, rather than counted. */
const EACH: ReadonlySet<WatchWhat> = new Set(["told", "answered", "pressed", "merged", "discarded", "started", "wants", "said", "gap"]);
/** How Viby keeps up, not something that happened. */
const ROUTINE: ReadonlySet<WatchWhat> = new Set(["check", "alarm", "later", "wants", "introduce"]);
/** The most lines of what happened and of what was done: it is read in the morning. What waits is listed whole. */
const LINES_MOST = 12;

function counted(entries: readonly WatchEntry[]): WatchLine[] {
  const lines = new Map<string, WatchLine>();
  let gaps = 0;
  for (const { key: _key, due: _due, ...entry } of entries) {
    const { what, ask, name, detail, since } = entry;
    if (what === "gap") gaps += 1;
    if (what === "restart") {
      // One line for all that were opened again after the same restart.
      const key = `${what}|${gaps}`;
      const names = [...new Set([lines.get(key)?.name, name])].filter(Boolean).join(", ");
      lines.set(key, { what, at: entry.at, name: names, count: 1 });
      continue;
    }
    const key = EACH.has(what) ? `${what}|${ask}|${name}|${detail}|${since}` : `${what}|${name}`;
    lines.set(key, { ...entry, count: (lines.get(key)?.count ?? 0) + 1 });
  }
  return [...lines.values()].sort((a, b) => a.at - b.at);
}

/** What still waits for the person: what the log still has a key for (see dealtWith). */
export function watchNeeds(watch: Pick<Watch, "log">): WatchLine[] {
  return counted(watch.log.filter((entry) => entry.what === "wants" && entry.key));
}

/** The report at the end of a watch, from its own log, so it says what was so and costs no call to a model. */
export function watchReport(watch: Watch): WatchReport {
  return {
    goal: watch.goal,
    from: watch.from,
    to: watch.ended?.at ?? watch.until,
    how: watch.ended?.how ?? "time",
    names: watch.watched.map((cli) => cli.label),
    happened: counted(watch.log.filter((entry) => !DECIDED.has(entry.what) && !ROUTINE.has(entry.what))).slice(-LINES_MOST),
    decided: counted(watch.log.filter((entry) => DECIDED.has(entry.what))).slice(-LINES_MOST),
    needs: watchNeeds(watch),
    woken: watch.woken,
  };
}

// ---------------------------------------------------------------- from disk

const isText = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

const WHATS: ReadonlySet<string> = new Set<WatchWhat>([...WATCH_EVENTS, ...DECIDED, "later", "wants", "problem", "changed", "gap"]);
const ASKS: ReadonlySet<string> = new Set<WatchAsk>(["prompt", "question", "limit", "introduce", "away", "person", "tell", "answer", "withdraw", "press", "merge", "discard", "start", "other", "asleep"]);
const ENDS: ReadonlySet<string> = new Set<WatchEnd>(["time", "stopped", "lockdown", "gone"]);

/** Whether a saved line is one there are words for. */
export function isEntry(line: unknown): line is WatchEntry {
  const { at, what, ask, name, runId, detail, why, key, since, due } = (line ?? {}) as Partial<Record<keyof WatchEntry, unknown>>;
  return (
    isTime(at) &&
    isText(what) &&
    WHATS.has(what) &&
    ((ask === undefined && what !== "wants") || (isText(ask) && ASKS.has(ask))) &&
    [name, runId, detail, why, key].every((text) => text === undefined || isText(text)) &&
    [since, due].every((time) => time === undefined || isTime(time))
  );
}

/** A watch as it was saved, or null when it can't be made sense of. A person may have edited the file. */
export function readWatch(value: unknown, now: number): Watch | null {
  const raw = value as Partial<Watch> | null;
  if (!raw || !isText(raw.id) || !raw.id || !isText(raw.goal) || !isTime(raw.from) || !isTime(raw.until) || !isText(raw.engineId) || !Array.isArray(raw.watched)) return null;
  const watched = raw.watched.filter((cli) => cli && isText(cli.runId) && isText(cli.label)).map(({ runId, label, closed }) => ({ runId, label, ptyId: null, ...(closed === true || !runId ? { closed: true } : {}) }));
  const log = (Array.isArray(raw.log) ? raw.log : []).filter(isEntry);
  const ended = raw.ended && isTime(raw.ended.at) && ENDS.has(raw.ended.how) ? raw.ended : undefined;
  return {
    id: raw.id,
    goal: raw.goal,
    from: raw.from,
    // Whatever the file says, one never goes on for longer than it may.
    until: Math.min(raw.until, now + WATCH_LONGEST_MS),
    watched,
    // Only what is known to be a thing one can allow.
    allowed: parseExtras(Array.isArray(raw.allowed) ? raw.allowed.filter(isText) : []),
    engineId: raw.engineId,
    log,
    wakes: (Array.isArray(raw.wakes) ? raw.wakes : []).filter((at) => isTime(at) && at <= now),
    woken: isTime(raw.woken) ? raw.woken : 0,
    ...(ended ? { ended } : {}),
  };
}
