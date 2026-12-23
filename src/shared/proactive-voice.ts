// Pure, Node-free contracts and helpers for Viby's proactive voice calling with Watch.
// Keeps interruption gating, natural-language condition parsing, quiet hours, milestone
// verification, and speech privacy sanitization identical across core, main, and UI.

import { scrubSecrets } from "./secret-scrub.js";

export type ProactiveVoiceMode = "off" | "important" | "custom";

export type ProactiveEventKind = "approval" | "decision" | "blocker" | "milestone" | "swarm" | "review";

export const PROACTIVE_EVENT_KINDS: readonly ProactiveEventKind[] = [
  "approval",
  "decision",
  "blocker",
  "milestone",
  "swarm",
  "review",
];

export const IMPORTANT_EVENT_KINDS: readonly ProactiveEventKind[] = ["approval", "decision", "blocker"];

export const MAX_CUSTOM_CONDITIONS = 20;
export const MAX_CONDITION_LENGTH = 200;
export const MIN_COOLDOWN_SECONDS = 15;
export const MAX_COOLDOWN_SECONDS = 3600;
export const MIN_SNOOZE_MINUTES = 1;
export const MAX_SNOOZE_MINUTES = 240;

export interface QuietHours {
  enabled: boolean;
  /** Local 24-hour clock time `HH:MM`. */
  start: string;
  /** Local 24-hour clock time `HH:MM`. May be earlier than `start` to cross midnight. */
  end: string;
}

export interface ProactiveVoiceSettings {
  mode: ProactiveVoiceMode;
  /**
   * Separate explicit opt-in for opening the microphone automatically after a proactive
   * announcement finishes. Always defaults to false and requires a person to enable it.
   */
  autoListen: boolean;
  /** Event kinds eligible when `mode === "custom"`. */
  events: ProactiveEventKind[];
  /** Reusable natural-language condition phrases applied in `custom` mode. */
  customConditions: string[];
  quietHours: QuietHours;
  /** Minimum seconds between separate proactive calls (15–3600). */
  cooldownSeconds: number;
  /** Default snooze duration in minutes (1–240). */
  snoozeMinutes: number;
}

export interface WatchScope {
  workspaceIds?: string[];
  agentIds?: string[];
  projectNames?: string[];
  includeSwarms?: boolean;
}

export interface WatchCondition {
  id: string;
  kind: ProactiveEventKind;
  label: string;
  keywords: string[];
  raw?: string;
  requireVerification?: boolean;
}

export interface VibyWatch {
  id: string;
  name: string;
  active: boolean;
  mode: Exclude<ProactiveVoiceMode, "off">;
  scope: WatchScope;
  events: ProactiveEventKind[];
  conditions: WatchCondition[];
  naturalText?: string;
  snoozedUntil?: string;
  createdAt: string;
  updatedAt: string;
}

export type WatchRule = VibyWatch;

export interface WatchInput {
  id?: string;
  name?: string;
  active?: boolean;
  mode?: Exclude<ProactiveVoiceMode, "off">;
  scope?: WatchScope;
  events?: ProactiveEventKind[];
  conditions?: WatchCondition[];
  naturalText?: string;
}

export interface LiveRequestBinding {
  kind: "pty" | "crew" | "talk" | "milestone" | "routine";
  ptyId?: string;
  promptHash?: string;
  taskId?: string;
  runId?: string;
  workspaceId?: string;
  requestId?: string;
  createdAt: string;
}

export interface ProactiveTriggerEvent {
  id: string;
  issueKey: string;
  watchId?: string;
  /** Optional id of an active timed Watch (WatchDesk) that originated this event. */
  timedWatchId?: string;
  kind: ProactiveEventKind;
  workspaceId?: string;
  workspaceName?: string;
  agentId?: string;
  agentName?: string;
  ptyId?: string;
  runId?: string;
  taskId?: string;
  title: string;
  summary: string;
  detail?: string;
  evidence?: string;
  verified?: boolean;
  occurredAt: string;
  binding?: LiveRequestBinding;
}

export type ProactiveCallPhase = "idle" | "announcing" | "awaiting" | "listening" | "ended" | "missed";

export interface ProactiveCallState {
  phase: ProactiveCallPhase;
  callId: string | null;
  events: ProactiveTriggerEvent[];
  text: string;
  micOpen: boolean;
  autoListenUsed: boolean;
  startedAt: string | null;
  endsAt: string | null;
  voiceFallback?: boolean;
  voiceError?: string;
  isTest?: boolean;
  reason?: string;
  muted?: boolean;
}

export type MissedProactiveReason =
  | "quiet-hours"
  | "snoozed"
  | "locked"
  | "busy"
  | "declined"
  | "timeout"
  | "voice-unavailable"
  | "cancelled";

export interface MissedProactiveCall {
  id: string;
  issueKey: string;
  kind: ProactiveEventKind;
  workspaceId?: string;
  workspaceName?: string;
  agentName?: string;
  title: string;
  summary: string;
  reason: MissedProactiveReason;
  at: string;
  seen?: boolean;
}

export interface WatchView {
  watches: VibyWatch[];
  snoozedUntil: string | null;
  missed: MissedProactiveCall[];
  activeCall: ProactiveCallState;
}

export const DEFAULT_PROACTIVE_VOICE: ProactiveVoiceSettings = {
  mode: "off",
  autoListen: false,
  events: [...IMPORTANT_EVENT_KINDS],
  customConditions: [],
  quietHours: { enabled: false, start: "22:00", end: "08:00" },
  cooldownSeconds: 120,
  snoozeMinutes: 15,
};

export const IDLE_PROACTIVE_CALL: ProactiveCallState = {
  phase: "idle",
  callId: null,
  events: [],
  text: "",
  micOpen: false,
  autoListenUsed: false,
  startedAt: null,
  endsAt: null,
};

export function freshDefaultProactiveVoice(): ProactiveVoiceSettings {
  return {
    mode: DEFAULT_PROACTIVE_VOICE.mode,
    autoListen: DEFAULT_PROACTIVE_VOICE.autoListen,
    events: [...DEFAULT_PROACTIVE_VOICE.events],
    customConditions: [...DEFAULT_PROACTIVE_VOICE.customConditions],
    quietHours: { ...DEFAULT_PROACTIVE_VOICE.quietHours },
    cooldownSeconds: DEFAULT_PROACTIVE_VOICE.cooldownSeconds,
    snoozeMinutes: DEFAULT_PROACTIVE_VOICE.snoozeMinutes,
  };
}

export function isProactiveEventKind(value: unknown): value is ProactiveEventKind {
  return typeof value === "string" && (PROACTIVE_EVENT_KINDS as readonly string[]).includes(value);
}

export function isValidClockHHMM(value: string): boolean {
  return /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function parseHHMM(value: string): number | null {
  if (typeof value !== "string" || !isValidClockHHMM(value)) return null;
  const [hours, minutes] = value.split(":").map(Number);
  return hours * 60 + minutes;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function normalizeEventKinds(raw: unknown, fallback: readonly ProactiveEventKind[] = IMPORTANT_EVENT_KINDS): ProactiveEventKind[] {
  if (!Array.isArray(raw)) return [...fallback];
  const seen = new Set<ProactiveEventKind>();
  for (const item of raw) {
    if (isProactiveEventKind(item)) seen.add(item);
  }
  return [...seen];
}

export function normalizeCustomConditions(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const clean = item.replace(/\s+/g, " ").trim().slice(0, MAX_CONDITION_LENGTH);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_CUSTOM_CONDITIONS) break;
  }
  return out;
}

export function normalizeProactiveVoiceSettings(raw: unknown): ProactiveVoiceSettings {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<ProactiveVoiceSettings>;
  const mode: ProactiveVoiceMode = input.mode === "important" || input.mode === "custom" ? input.mode : "off";
  const rawQuiet = (input.quietHours && typeof input.quietHours === "object" ? input.quietHours : {}) as Partial<QuietHours>;
  const start = typeof rawQuiet.start === "string" && isValidClockHHMM(rawQuiet.start) ? rawQuiet.start : DEFAULT_PROACTIVE_VOICE.quietHours.start;
  const end = typeof rawQuiet.end === "string" && isValidClockHHMM(rawQuiet.end) ? rawQuiet.end : DEFAULT_PROACTIVE_VOICE.quietHours.end;
  return {
    mode,
    autoListen: input.autoListen === true,
    events: Array.isArray(input.events) ? normalizeEventKinds(input.events, []) : [...IMPORTANT_EVENT_KINDS],
    customConditions: normalizeCustomConditions(input.customConditions),
    quietHours: { enabled: rawQuiet.enabled === true, start, end },
    cooldownSeconds: clampInt(input.cooldownSeconds, MIN_COOLDOWN_SECONDS, MAX_COOLDOWN_SECONDS, DEFAULT_PROACTIVE_VOICE.cooldownSeconds),
    snoozeMinutes: clampInt(input.snoozeMinutes, MIN_SNOOZE_MINUTES, MAX_SNOOZE_MINUTES, DEFAULT_PROACTIVE_VOICE.snoozeMinutes),
  };
}

/** True when `now` falls inside the configured local quiet-hours window (supports overnight windows). */
export function isInQuietHours(quietHours: QuietHours, now = new Date()): boolean {
  if (!quietHours.enabled) return false;
  const startMins = parseHHMM(quietHours.start);
  const endMins = parseHHMM(quietHours.end);
  if (startMins === null || endMins === null || startMins === endMins) return false;
  const currentMins = now.getHours() * 60 + now.getMinutes();
  if (startMins < endMins) return currentMins >= startMins && currentMins < endMins;
  return currentMins >= startMins || currentMins < endMins;
}

const STOPWORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "been",
  "before",
  "call",
  "can",
  "could",
  "do",
  "for",
  "from",
  "has",
  "have",
  "hey",
  "i",
  "if",
  "in",
  "into",
  "is",
  "it",
  "its",
  "let",
  "me",
  "my",
  "need",
  "needs",
  "notify",
  "of",
  "on",
  "only",
  "or",
  "please",
  "should",
  "that",
  "the",
  "their",
  "them",
  "there",
  "these",
  "they",
  "this",
  "to",
  "until",
  "us",
  "watch",
  "we",
  "when",
  "will",
  "with",
  "would",
  "you",
  "your",
  "agent",
  "agents",
  "alert",
  "ping",
  "reach",
  "tell",
  "team",
]);

const APPROVAL_PATTERN = /\b(?:approv(?:al|e|ed|ing)|permission|confirm(?:ation)?|sign[\s-]?off|authorize|go[\s-]?ahead|allow)\b/i;
const DECISION_PATTERN = /\b(?:decision|decide|choose|choice|question|input|clarif(?:y|ication)|answer|pick|which)\b/i;
const BLOCKER_PATTERN = /\b(?:block(?:ed|er|ers)?|stuck|fail(?:ed|ure|ing)?|error|crash(?:ed)?|broken|sign[\s-]?in|log[\s-]?in|auth(?:enticat(?:e|ion))?|merge conflict|cannot continue|can't continue|need help|needs help)\b/i;
const REVIEW_PATTERN = /\b(?:review|pull request|\bpr\b|diff|ready for review|code review)\b/i;
const SWARM_PATTERN = /\b(?:swarm|swarms|sub[\s-]?agents?|workers?|zerg)\b/i;
const MILESTONE_PATTERN = /\b(?:build|playable|ready|done|finish(?:ed)?|complete(?:d)?|deploy(?:ed)?|pass(?:ed|ing)?|green|release(?:d)?|compil(?:e|ed)|bundle(?:d)?|milestone|shipped|live|running|prototype|demo|works?)\b/i;
const TRIGGER_CLAUSE_SPLIT = /\b(?:only\s+(?:call|alert|notify|tell|ping)\s+me\s+(?:if|when)|(?:call|alert|notify|tell|ping)\s+me\s+(?:only\s+)?(?:if|when)|only\s+(?:if|when)|whenever|if|when)\b/i;

function conditionSlug(prefix: string, label: string, index: number): string {
  const base = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `${prefix}-${base || index}`;
}

export function extractConditionKeywords(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^-+|-+$/g, ""))
    .filter((word) => word.length >= 2 && !STOPWORDS.has(word));
  return [...new Set(words)].slice(0, 8);
}

/**
 * Parse natural-language watch instructions into structured, editable event kinds and
 * conditions. Handles prompts like:
 * "Watch these agents and only call me if they need approval or the playable build is ready."
 */
export function parseNaturalWatchConditions(
  text: string,
  fallbackEvents: readonly ProactiveEventKind[] = IMPORTANT_EVENT_KINDS,
): { events: ProactiveEventKind[]; conditions: WatchCondition[]; includeSwarms: boolean } {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) {
    return { events: [...fallbackEvents], conditions: [], includeSwarms: fallbackEvents.includes("swarm") };
  }

  const triggerMatch = TRIGGER_CLAUSE_SPLIT.exec(clean);
  const body = triggerMatch ? clean.slice(triggerMatch.index + triggerMatch[0].length).trim() : clean;
  const clauses = body
    .split(/\s*(?:,|;|\n|\bor\b|\band\b)\s*/i)
    .map((part) => part.replace(/^(?:they|it|someone|something|anything|the agents?|the team|my agents?)\s+/i, "").replace(/[.!?]+$/g, "").trim())
    .filter((part) => part.length >= 2);

  const events = new Set<ProactiveEventKind>();
  const conditions: WatchCondition[] = [];
  const seenKeys = new Set<string>();
  let includeSwarms = false;

  const pushCondition = (kind: ProactiveEventKind, label: string, raw: string, requireVerification = false, keywords?: string[]) => {
    const cleanLabel = label.replace(/\s+/g, " ").trim().slice(0, 80);
    const key = `${kind}:${cleanLabel.toLowerCase()}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    conditions.push({
      id: conditionSlug(kind, cleanLabel, conditions.length + 1),
      kind,
      label: cleanLabel,
      keywords: keywords ?? extractConditionKeywords(raw),
      raw: raw.slice(0, MAX_CONDITION_LENGTH),
      ...(requireVerification ? { requireVerification: true } : {}),
    });
  };

  for (const clause of clauses) {
    let matched = false;
    if (APPROVAL_PATTERN.test(clause)) {
      events.add("approval");
      pushCondition("approval", "Approval needed", clause, false, extractConditionKeywords(clause));
      matched = true;
    }
    if (DECISION_PATTERN.test(clause)) {
      events.add("decision");
      pushCondition("decision", "Decision needed", clause, false, extractConditionKeywords(clause));
      matched = true;
    }
    if (BLOCKER_PATTERN.test(clause)) {
      events.add("blocker");
      pushCondition("blocker", "Blocker or failure", clause, false, extractConditionKeywords(clause));
      matched = true;
    }
    if (REVIEW_PATTERN.test(clause)) {
      events.add("review");
      pushCondition("review", "Ready for review", clause, false, extractConditionKeywords(clause));
      matched = true;
    }
    if (SWARM_PATTERN.test(clause)) {
      events.add("swarm");
      includeSwarms = true;
      pushCondition("swarm", "Swarm update", clause, false, extractConditionKeywords(clause));
      matched = true;
    }
    if (MILESTONE_PATTERN.test(clause) && !/ready\s+for\s+review/i.test(clause)) {
      events.add("milestone");
      const milestoneLabel = clause.replace(/^(?:the\s+)?/i, "").trim();
      const keywords = extractConditionKeywords(milestoneLabel);
      pushCondition("milestone", milestoneLabel, clause, true, keywords);
      matched = true;
    }
    // Preserve short unrecognized clauses after "only if ..." as custom milestone phrases so
    // nothing the user wrote disappears silently during review.
    if (!matched && triggerMatch && clause.length >= 4) {
      const keywords = extractConditionKeywords(clause);
      if (keywords.length) {
        events.add("milestone");
        pushCondition("milestone", clause, clause, true, keywords);
      }
    }
  }

  if (!events.size) {
    for (const kind of fallbackEvents) events.add(kind);
    if (events.has("swarm")) includeSwarms = true;
  }

  return { events: [...events], conditions, includeSwarms };
}

/** Deterministic FNV-1a hex fingerprint for prompt text (trailing window where prompts sit). */
export function promptFingerprint(text: string): string {
  const normalized = text.replace(/\r/g, "").replace(/\s+/g, " ").trim().toLowerCase().slice(-500);
  let hash = 0x811c9dc5;
  for (let i = 0; i < normalized.length; i += 1) {
    hash ^= normalized.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

const RETRY_TEXT_PATTERN = /\b(?:retrying|retry\s+\d|attempt\s+\d+\s*(?:of|\/)\s*\d+|backoff|rate[\s-]?limit(?:ed)?|429|temporarily unavailable|connection reset|will retry)\b/i;
const BACKGROUND_TEXT_PATTERN = /(?:\b(?:running in (?:the )?background|background (?:job|command|task|process)|watching for changes|listening on|dev server running|waiting for file|\d+\s+background\s+terminals?\s+running)\b|\b\d+\s+task\(s\))/i;
const ORDINARY_WAIT_PATTERN = /\b(?:how can i help|what would you like to (?:do|build)|ready for your next|type a message|enter a prompt|send a message|waiting for input)\b/i;
const EXPLICIT_ASK_PATTERN = /\b(?:approve|approval|allow once|allow always|permission|confirm|proceed\?|continue\?|\[y\/n\]|\(y\/n\)|choose an option|select an option|sign in|log in|password|passcode)\b/i;

export type WaitingNoiseClass = "signal" | "background" | "retry" | "stale" | "ordinary-wait";

/** Distinguish genuine blockers/approvals from ordinary waiting, background work, retries, and stale signals. */
export function classifyWaitingNoise(input: {
  text?: string;
  working?: boolean;
  isBackgroundCommand?: boolean;
  isRetry?: boolean;
  isStale?: boolean;
  hasLivePrompt?: boolean;
  isCrewQuestion?: boolean;
  isRoutineQuestion?: boolean;
  hasHeldTalk?: boolean;
  hasPendingTaskApproval?: boolean;
  exitFailed?: boolean;
  stopRequested?: boolean;
}): WaitingNoiseClass {
  if (input.isStale || input.stopRequested) return "stale";
  if (input.isBackgroundCommand) return "background";
  if (input.isRetry) return "retry";
  const structuredAsk = Boolean(
    input.isCrewQuestion ||
      input.isRoutineQuestion ||
      input.hasHeldTalk ||
      input.hasPendingTaskApproval ||
      input.exitFailed,
  );
  if (structuredAsk) return "signal";
  const text = (input.text ?? "").trim();
  if (input.working) return "ordinary-wait";
  // Terminal text only counts as a live signal when a real interactive prompt was detected on screen;
  // incidental prose words like "confirm", "permission" or "let me know" in scrollback must never trigger a call.
  if (input.hasLivePrompt) {
    if (text && EXPLICIT_ASK_PATTERN.test(text)) return "signal";
    if (text && BACKGROUND_TEXT_PATTERN.test(text)) return "background";
    if (text && RETRY_TEXT_PATTERN.test(text)) return "retry";
    if (text && ORDINARY_WAIT_PATTERN.test(text)) return "ordinary-wait";
    return "signal";
  }
  if (text && BACKGROUND_TEXT_PATTERN.test(text)) return "background";
  if (text && RETRY_TEXT_PATTERN.test(text)) return "retry";
  return "ordinary-wait";
}

const FAILURE_OR_ACTIVE_PATTERN = /\b(?:fail(?:ed|ing|ure)?|error(?:s)?|exception|cannot|can't|couldn't|still\s+(?:building|running|working)|retrying|pending|in progress|not ready|broken|crash(?:ed)?|aborted|timed?\s*out)\b/i;
const ZERO_ERRORS_PATTERN = /\b(?:0|no|zero)\s+(?:errors?|failures?|failed|warnings?|issues?)\b/gi;
const COMPLETION_TEXT_PATTERN = /\b(?:build\s+(?:succeeded|passed|complete|ready)|playable|all\s+tests?\s+pass(?:ed)?|tests?\s+pass(?:ed)?|ready\s+(?:to\s+play|for\s+testing|to\s+review)|completed|finished|succeeded|deployed|bundled)\b/i;
const GENERIC_MILESTONE_WORDS = new Set(["ready", "done", "finished", "complete", "completed", "works", "work", "live", "running"]);

/** Verify that a milestone condition is backed by completion evidence and not a retry, active build, or failure. */
export function evaluateMilestoneEvidence(
  condition: WatchCondition,
  evidence: {
    text?: string;
    exitCode?: number | null;
    verifyPassed?: boolean;
    completed?: boolean;
    working?: boolean;
    retrying?: boolean;
  },
): { verified: boolean; reason: string } {
  if (evidence.working) return { verified: false, reason: "still-working" };
  if (evidence.retrying) return { verified: false, reason: "retrying" };
  if (evidence.verifyPassed === false) return { verified: false, reason: "verify-failed" };
  if (typeof evidence.exitCode === "number" && evidence.exitCode !== 0) return { verified: false, reason: "nonzero-exit" };

  const text = (evidence.text ?? "").replace(ZERO_ERRORS_PATTERN, "clean").trim();
  if (text && FAILURE_OR_ACTIVE_PATTERN.test(text)) return { verified: false, reason: "failure-or-active-marker" };

  const lower = text.toLowerCase();
  const keywords = condition.keywords.map((word) => word.toLowerCase()).filter(Boolean);
  const specific = keywords.filter((word) => !GENERIC_MILESTONE_WORDS.has(word));
  const checkWords = specific.length ? specific : keywords;
  const matchedCount = checkWords.filter((word) => lower.includes(word)).length;
  const requiredMatches = checkWords.length <= 1 ? checkWords.length : Math.min(2, checkWords.length);
  const keywordsMatch = checkWords.length === 0 ? true : matchedCount >= requiredMatches;
  const hasCompletion = evidence.verifyPassed === true || evidence.completed === true || (Boolean(text) && COMPLETION_TEXT_PATTERN.test(text));

  if (evidence.verifyPassed === true) {
    if (keywordsMatch || evidence.completed) return { verified: true, reason: "verify-command-passed" };
    return { verified: false, reason: "keywords-not-matched" };
  }
  if (condition.requireVerification && !evidence.completed) {
    return { verified: false, reason: "missing-completion-evidence" };
  }
  if (!hasCompletion) return { verified: false, reason: "no-completion-signal" };
  if (!keywordsMatch) return { verified: false, reason: "keywords-not-matched" };
  return { verified: true, reason: "verified" };
}

function eventMatchesCondition(condition: WatchCondition, event: ProactiveTriggerEvent): boolean {
  if (condition.kind !== event.kind) return false;
  if (condition.kind === "milestone") {
    if (condition.requireVerification && !event.verified) return false;
    if (!condition.keywords.length) return true;
    const haystack = `${event.title} ${event.summary} ${event.detail ?? ""} ${event.evidence ?? ""}`.toLowerCase();
    const specific = condition.keywords.map((word) => word.toLowerCase()).filter((word) => !GENERIC_MILESTONE_WORDS.has(word));
    const check = specific.length ? specific : condition.keywords.map((word) => word.toLowerCase());
    const needed = check.length <= 1 ? check.length : Math.min(2, check.length);
    return check.filter((word) => haystack.includes(word)).length >= needed;
  }
  return true;
}

/** Check whether an active watch's scope, mode, events, and conditions match an incoming event. */
export function watchMatchesEvent(watch: VibyWatch, event: ProactiveTriggerEvent): boolean {
  if (!watch.active) return false;
  if (watch.scope.workspaceIds?.length && (!event.workspaceId || !watch.scope.workspaceIds.includes(event.workspaceId))) {
    return false;
  }
  if (watch.scope.agentIds?.length && (!event.agentId || !watch.scope.agentIds.includes(event.agentId))) {
    return false;
  }
  if (watch.scope.projectNames?.length) {
    const haystack = `${event.workspaceName ?? ""} ${event.title} ${event.summary}`.toLowerCase();
    if (!watch.scope.projectNames.some((name) => name.trim() && haystack.includes(name.trim().toLowerCase()))) {
      return false;
    }
  }
  if (event.kind === "swarm" && watch.scope.includeSwarms === false) return false;

  if (watch.mode === "important") {
    return IMPORTANT_EVENT_KINDS.includes(event.kind);
  }
  if (!watch.events.includes(event.kind)) return false;

  const sameKindConditions = watch.conditions.filter((cond) => cond.kind === event.kind);
  if (event.kind === "milestone") {
    if (!event.verified) return false;
    if (sameKindConditions.length) return sameKindConditions.some((cond) => eventMatchesCondition(cond, event));
    return true;
  }
  if (sameKindConditions.length) {
    return sameKindConditions.some((cond) => eventMatchesCondition(cond, event));
  }
  return true;
}

const ANSI_CSI = /\x1b\[[0-9;?]*[A-Za-z]/g;
const CODE_FENCE = /```[\s\S]*?```/g;
const URL_PATTERN = /\bhttps?:\/\/[^\s)>"']+/gi;
const ABS_PATH_PATTERN = /(?:~\/|\/(?:home|Users|var|etc|tmp|opt|srv|root)\/[^\s:,;"')]+|[A-Za-z]:\\[^\s:,;"')]+)/g;
const IPV4_PATTERN = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const TAILNET_PATTERN = /\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b/gi;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function truncateAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const slice = text.slice(0, max);
  const space = slice.lastIndexOf(" ");
  return (space > max * 0.6 ? slice.slice(0, space) : slice).trim();
}

/** Scrub secrets, markdown, ANSI codes, and (under privacyMode) paths/IPs/emails before speaking. */
export function sanitizeForSpeech(text: string, privacyMode = false): string {
  if (!text) return "";
  let out = scrubSecrets(text);
  out = out.replace(ANSI_CSI, "");
  out = out.replace(CODE_FENCE, " ");
  out = out.replace(/\[REDACTED\]/g, "a sensitive value");
  out = out.replace(URL_PATTERN, "a link");
  if (privacyMode) {
    out = out.replace(EMAIL_PATTERN, "an email address");
    out = out.replace(TAILNET_PATTERN, "a private host");
    out = out.replace(IPV4_PATTERN, "an address");
    out = out.replace(ABS_PATH_PATTERN, "a local path");
  }
  out = out.replace(/`([^`]*)`/g, "$1");
  out = out.replace(/[*_~#>]+/g, " ");
  out = out.replace(/\s+/g, " ").trim();
  return truncateAtWord(out, 260);
}

function teamPhrase(event: ProactiveTriggerEvent, privacyMode: boolean): string {
  if (privacyMode) return event.workspaceName ? "one of your workspaces" : "an agent";
  const rawName = sanitizeForSpeech(event.workspaceName || event.agentName || "", false);
  if (!rawName) return "one of your agents";
  if (/\bteam$/i.test(rawName)) return `the ${rawName}`;
  return `the ${rawName} team`;
}

function singleEventSentence(event: ProactiveTriggerEvent, privacyMode: boolean): string {
  const who = teamPhrase(event, privacyMode);
  switch (event.kind) {
    case "approval":
      return `Hey, ${who} needs your approval before it can continue.`;
    case "decision":
      return `Hey, ${who} needs your decision before it can continue.`;
    case "blocker":
      return `Hey, ${who} hit a blocker and needs your help before it can continue.`;
    case "milestone": {
      const label = privacyMode ? "a watched milestone" : sanitizeForSpeech(event.title || event.summary, false);
      return label
        ? `Hey, ${who} finished a verified milestone: ${label}.`
        : `Hey, ${who} finished a verified milestone.`;
    }
    case "swarm":
      return `Hey, the swarm in ${who} has an update that needs your attention.`;
    case "review":
      return `Hey, ${who} has work ready for your review.`;
  }
}

function shortLead(event: ProactiveTriggerEvent): string {
  switch (event.kind) {
    case "approval":
      return "an approval";
    case "decision":
      return "a decision";
    case "blocker":
      return "a blocker";
    case "milestone":
      return "a verified milestone";
    case "swarm":
      return "a swarm update";
    case "review":
      return "a review";
  }
}

/** Format one or more grouped proactive events into concise, natural spoken text. */
export function formatProactiveSpeech(
  events: readonly ProactiveTriggerEvent[],
  opts: { privacyMode?: boolean; includeFollowUpOffer?: boolean } = {},
): string {
  if (!events.length) return "";
  const privacyMode = opts.privacyMode === true;
  const offer = opts.includeFollowUpOffer === false ? "" : " Would you like to hear the details?";
  if (events.length === 1) {
    return `${singleEventSentence(events[0], privacyMode)}${offer}`;
  }
  const workspaces = new Set(events.map((event) => event.workspaceId || event.workspaceName || event.agentId || "default"));
  const first = events[0];
  if (workspaces.size === 1) {
    return `Hey, ${teamPhrase(first, privacyMode)} has ${events.length} updates waiting for you, including ${shortLead(first)}.${offer}`;
  }
  if (privacyMode) {
    return `Hey, ${workspaces.size} workspaces have ${events.length} updates waiting for you.${offer}`;
  }
  return `Hey, ${workspaces.size} workspaces have ${events.length} updates waiting for you, starting with ${teamPhrase(first, false)}.${offer}`;
}
