// ProactiveVoiceDesk manages Viby's persisted proactive voice Watch rules, interruption gating,
// grouping, deduplication, quiet hours, snooze, missed calls, revalidation, and live approval
// bindings, and integrates directly with WatchDesk (`wants` / `stopping`).
// It keeps zero timers running when proactive voice mode is "off".

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  classifyWaitingNoise,
  DEFAULT_PROACTIVE_VOICE,
  evaluateMilestoneEvidence,
  freshDefaultProactiveVoice,
  IMPORTANT_EVENT_KINDS,
  isInQuietHours,
  normalizeEventKinds,
  parseNaturalWatchConditions,
  promptFingerprint,
  watchMatchesEvent,
  type LiveRequestBinding,
  type MissedProactiveCall,
  type MissedProactiveReason,
  type ProactiveCallState,
  type ProactiveEventKind,
  type ProactiveTriggerEvent,
  type ProactiveVoiceSettings,
  type VibyWatch,
  type WatchCondition,
  type WatchInput,
  type WatchScope,
  type WatchView,
  IDLE_PROACTIVE_CALL,
} from "../../shared/proactive-voice.js";
import { backgroundWork, readInputBox } from "../../shared/input-box.js";
import { launchKind } from "../../shared/launch-options.js";
import { isSignInLine, openPrompt } from "../../shared/orchestrator-intel.js";
import type { Watch, WatchEntry } from "../../shared/watch.js";
import type { Swarm } from "../../shared/swarm.js";
import { writeFileAtomic } from "../fsx.js";
import { settledFileStamp } from "../store/read-cache.js";
import { isApprovalPrompt } from "../orchestrator.js";
import { cutText } from "../../shared/text.js";
import type { LiveSession, RunOrigin, Topic, Workspace } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { CliState } from "./messages-doing.js";
import type { Deleted } from "./types.js";

const ISSUE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_MISSED = 30;
const MAX_WATCHES = 50;
const DEFAULT_GROUP_WINDOW_MS = 1_500;
const DEFAULT_PROMPT_CHECK_DELAY_MS = 1_500;
const WATCH_VERSION = 1;
/** Sign-in wording that explicitly indicates the CLI itself is signed out (as opposed to prose about signing into an external site). */
const EXPLICIT_CLI_AUTH_PATTERN = /\b(?:session expired|run \/login|\/login|not (?:logged|signed) in|sign in again|log in again|re-?authenticate)\b/i;

interface WatchStoreFile {
  version: number;
  watches: VibyWatch[];
  snoozedUntil: string | null;
  announcedIssues: Record<string, string>;
  dismissedIssues: Record<string, string>;
  missed: MissedProactiveCall[];
  [key: string]: unknown;
}

export interface ProactiveVoiceHooks {
  /** Called whenever rules or missed state change so planner context invalidates. */
  changed?: () => void;
  /** Returns true when a crew question is still live and awaiting a reply on `ptyId`. */
  hasCrewQuestion?: (ptyId: string, requestId?: string) => boolean;
  /** Returns true when a held talk message or pending task approval is still waiting on `ptyId`. */
  hasPendingTalk?: (ptyId: string, taskId?: string) => boolean;
  /** Inspects a coding CLI through Doings (input box, background commands, open prompt); returns null for non-CLI shells. */
  lookCli?: (ptyId: string) => Promise<CliState | null>;
  /** Testing overrides for deterministic timing. */
  groupWindowMs?: number;
  promptCheckDelayMs?: number;
  /** Override startup timestamp (defaults to `core.now().getTime()`). */
  appStartedAtMs?: number;
}

export function proactiveFile(configRoot: string): string {
  return path.join(configRoot, "viby-proactive.json");
}

function emptyStore(): WatchStoreFile {
  return {
    version: WATCH_VERSION,
    watches: [],
    snoozedUntil: null,
    announcedIssues: {},
    dismissedIssues: {},
    missed: [],
  };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isWatchCondition(value: unknown): value is WatchCondition {
  const item = value as Partial<WatchCondition> | null;
  return Boolean(
    item &&
      typeof item.id === "string" &&
      item.id &&
      typeof item.kind === "string" &&
      typeof item.label === "string" &&
      isStringArray(item.keywords),
  );
}

function isWatch(value: unknown): value is VibyWatch {
  const item = value as Partial<VibyWatch> | null;
  return Boolean(
    item &&
      typeof item.id === "string" &&
      item.id &&
      typeof item.name === "string" &&
      typeof item.active === "boolean" &&
      (item.mode === "important" || item.mode === "custom") &&
      item.scope &&
      typeof item.scope === "object" &&
      Array.isArray(item.events) &&
      Array.isArray(item.conditions) &&
      item.conditions.every(isWatchCondition) &&
      typeof item.createdAt === "string" &&
      typeof item.updatedAt === "string",
  );
}

function isMissedCall(value: unknown): value is MissedProactiveCall {
  const item = value as Partial<MissedProactiveCall> | null;
  return Boolean(
    item &&
      typeof item.id === "string" &&
      item.id &&
      typeof item.issueKey === "string" &&
      typeof item.kind === "string" &&
      typeof item.title === "string" &&
      typeof item.summary === "string" &&
      typeof item.reason === "string" &&
      typeof item.at === "string",
  );
}

function normalizeScope(scope: WatchScope | undefined): WatchScope {
  if (!scope || typeof scope !== "object") return {};
  const cleanList = (list: unknown) =>
    Array.isArray(list) ? [...new Set(list.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0).map((entry) => entry.trim()))] : undefined;
  const workspaceIds = cleanList(scope.workspaceIds);
  const agentIds = cleanList(scope.agentIds);
  const projectNames = cleanList(scope.projectNames);
  return {
    ...(workspaceIds?.length ? { workspaceIds } : {}),
    ...(agentIds?.length ? { agentIds } : {}),
    ...(projectNames?.length ? { projectNames } : {}),
    ...(typeof scope.includeSwarms === "boolean" ? { includeSwarms: scope.includeSwarms } : {}),
  };
}

function normalizeTimestampMap(raw: unknown, cutoffMs: number): Record<string, string> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") continue;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms) || ms <= cutoffMs) continue;
    out[key] = value;
  }
  return out;
}

function parseWatchStore(raw: unknown, nowMs: number): WatchStoreFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyStore();
  const obj = raw as Record<string, unknown>;
  const cutoff = nowMs - ISSUE_TTL_MS;
  const watches = Array.isArray(obj.watches) ? obj.watches.filter(isWatch).slice(0, MAX_WATCHES) : [];
  const missed = Array.isArray(obj.missed) ? obj.missed.filter(isMissedCall).slice(0, MAX_MISSED) : [];
  const snoozedUntil = typeof obj.snoozedUntil === "string" && Date.parse(obj.snoozedUntil) > nowMs ? obj.snoozedUntil : null;
  return {
    ...obj,
    version: typeof obj.version === "number" ? obj.version : WATCH_VERSION,
    watches,
    snoozedUntil,
    announcedIssues: normalizeTimestampMap(obj.announcedIssues, cutoff),
    dismissedIssues: normalizeTimestampMap(obj.dismissedIssues, cutoff),
    missed,
  };
}

export class ProactiveVoiceDesk {
  private readonly groupWindowMs: number;
  private readonly promptCheckDelayMs: number;
  private readonly appStartedAtMs: number;
  private triggerHandler: ((events: ProactiveTriggerEvent[]) => Promise<void> | void) | null = null;
  private cancelHandler: ((reason: string, watchId?: string) => void) | null = null;
  private groupTimer: NodeJS.Timeout | null = null;
  private readonly promptTimers = new Map<string, NodeJS.Timeout>();
  private readonly pendingBatch: ProactiveTriggerEvent[] = [];
  private readonly knownSwarmAlerts = new Set<string>();
  private swarmsInitialized = false;
  private lastCallAtMs = 0;
  private closed = false;
  private cachedRaw: { key: string; parsed: unknown } | null = null;

  constructor(
    private readonly core: ServiceCore,
    private readonly hooks: ProactiveVoiceHooks = {},
  ) {
    this.groupWindowMs = hooks.groupWindowMs ?? DEFAULT_GROUP_WINDOW_MS;
    this.promptCheckDelayMs = hooks.promptCheckDelayMs ?? DEFAULT_PROMPT_CHECK_DELAY_MS;
    this.appStartedAtMs = hooks.appStartedAtMs ?? core.now().getTime();
  }

  private get file(): string {
    return proactiveFile(this.core.options.configRoot);
  }

  private proactiveSettings(): ProactiveVoiceSettings {
    return this.core.store.readSettings().orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
  }

  private readStore(): WatchStoreFile {
    const nowMs = this.core.now().getTime();
    const stamp = settledFileStamp(this.file);
    if (stamp && this.cachedRaw?.key === stamp.key) {
      return parseWatchStore(this.cachedRaw.parsed, nowMs);
    }
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      this.cachedRaw = null;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyStore();
      this.core.options.host.logWarn?.(`Watch: could not read ${this.file}: ${error instanceof Error ? error.message : String(error)}`);
      return emptyStore();
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (stamp?.settled) this.cachedRaw = { key: stamp.key, parsed };
      else this.cachedRaw = null;
      return parseWatchStore(parsed, nowMs);
    } catch (error) {
      this.cachedRaw = null;
      try {
        const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, "-");
        const backup = `${this.file}.corrupt-${stamp}`;
        fs.renameSync(this.file, backup);
        try {
          fs.chmodSync(backup, 0o600);
        } catch {
          /* best effort */
        }
        this.core.options.host.logWarn?.(`Watch: quarantined corrupt ${path.basename(this.file)} to ${path.basename(backup)}: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
        this.core.options.host.logWarn?.(`Watch: corrupt ${this.file}, starting fresh: ${error instanceof Error ? error.message : String(error)}`);
      }
      return emptyStore();
    }
  }

  private writeStore(store: WatchStoreFile, notify = true): void {
    const cutoff = this.core.now().getTime() - ISSUE_TTL_MS;
    const pruned: WatchStoreFile = {
      ...store,
      version: store.version || WATCH_VERSION,
      announcedIssues: normalizeTimestampMap(store.announcedIssues, cutoff),
      dismissedIssues: normalizeTimestampMap(store.dismissedIssues, cutoff),
      missed: store.missed.slice(0, MAX_MISSED),
    };
    this.cachedRaw = null;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, `${JSON.stringify(pruned, null, 2)}\n`, { mode: 0o600 });
    if (notify) {
      this.hooks.changed?.();
      this.core.emit("proactive" as Topic, "orchestrator");
    }
  }

  private workspaceById(id: string | null | undefined): Workspace | undefined {
    if (!id) return undefined;
    try {
      return this.core.store.readWorkspaces().workspaces.find((ws) => ws.id === id);
    } catch {
      return undefined;
    }
  }

  private agentNameById(id: string | null | undefined): string | undefined {
    if (!id) return undefined;
    try {
      return this.core.store.listAgents().find((agent) => agent.id === id)?.name;
    } catch {
      return undefined;
    }
  }

  private workspaceMuted(workspaceId: string | undefined): boolean {
    if (!workspaceId) return false;
    return this.workspaceById(workspaceId)?.muted === true;
  }

  setTriggerHandler(handler: ((events: ProactiveTriggerEvent[]) => Promise<void> | void) | null): void {
    this.triggerHandler = handler;
  }

  setCancelHandler(handler: ((reason: string, watchId?: string) => void) | null): void {
    this.cancelHandler = handler;
  }

  /** Called when settings change so turning proactive voice off immediately cancels pending calls and timers. */
  onSettingsChanged(before: ProactiveVoiceSettings | undefined, after: ProactiveVoiceSettings | undefined): void {
    const prevMode = before?.mode ?? DEFAULT_PROACTIVE_VOICE.mode;
    const nextMode = after?.mode ?? DEFAULT_PROACTIVE_VOICE.mode;
    if (nextMode === "off") {
      this.clearAllTimersAndPending();
      if (prevMode !== "off") this.cancelHandler?.("disabled");
    }
  }

  list(): VibyWatch[] {
    return this.readStore().watches;
  }

  view(activeCall: ProactiveCallState = IDLE_PROACTIVE_CALL): WatchView {
    const store = this.readStore();
    return {
      watches: store.watches,
      snoozedUntil: store.snoozedUntil,
      missed: store.missed,
      activeCall,
    };
  }

  interpret(text: string): { events: ProactiveEventKind[]; conditions: WatchCondition[]; includeSwarms: boolean } {
    return parseNaturalWatchConditions(text);
  }

  saveWatch(input: WatchInput): VibyWatch {
    const now = this.core.now().toISOString();
    const store = this.readStore();
    const existing = input.id ? store.watches.find((item) => item.id === input.id) : undefined;
    if (!existing && store.watches.length >= MAX_WATCHES) {
      throw new Error("There are too many watches. Pause or delete one first.");
    }
    const naturalText = input.naturalText !== undefined ? cutText(input.naturalText.replace(/\s+/g, " ").trim(), 400) : existing?.naturalText;
    const parsed = naturalText && input.conditions === undefined ? parseNaturalWatchConditions(naturalText) : null;
    const mode: "important" | "custom" = input.mode ?? existing?.mode ?? (parsed?.conditions.some((cond) => cond.kind === "milestone" || cond.kind === "review" || cond.kind === "swarm") ? "custom" : "important");
    const events = input.events !== undefined
      ? normalizeEventKinds(input.events, mode === "important" ? IMPORTANT_EVENT_KINDS : [])
      : parsed
        ? parsed.events
        : existing?.events ?? [...IMPORTANT_EVENT_KINDS];
    const conditions = input.conditions !== undefined
      ? input.conditions.filter(isWatchCondition)
      : parsed
        ? parsed.conditions
        : existing?.conditions ?? [];
    const scope = normalizeScope(input.scope ?? existing?.scope);
    if (parsed?.includeSwarms && scope.includeSwarms === undefined) scope.includeSwarms = true;

    const rawName = (input.name ?? existing?.name ?? naturalText ?? "Watch").replace(/\s+/g, " ").trim();
    const watch: VibyWatch = {
      id: existing?.id ?? randomUUID(),
      name: cutText(rawName || "Watch", 80),
      active: input.active ?? existing?.active ?? true,
      mode,
      scope,
      events,
      conditions,
      ...(naturalText ? { naturalText } : {}),
      ...(existing?.snoozedUntil ? { snoozedUntil: existing.snoozedUntil } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    const watches = existing ? store.watches.map((item) => (item.id === watch.id ? watch : item)) : [...store.watches, watch];
    this.writeStore({ ...store, watches });
    if (!watch.active) this.cancelPendingForWatch(watch.id, "watch-paused");
    return watch;
  }

  deleteWatch(id: string): Deleted {
    const store = this.readStore();
    const gone = store.watches.find((item) => item.id === id);
    if (!gone) throw new Error("That watch is gone.");
    const watches = store.watches.filter((item) => item.id !== id);
    this.writeStore({ ...store, watches });
    this.cancelPendingForWatch(id, "watch-deleted");
    return this.core.keepForUndo(this.core.trash.stash([]), () => {
      const latest = this.readStore();
      if (latest.watches.some((item) => item.id === gone.id)) return;
      this.writeStore({ ...latest, watches: [...latest.watches, gone] });
    });
  }

  setWatchActive(id: string, active: boolean): VibyWatch {
    const store = this.readStore();
    const found = store.watches.find((item) => item.id === id);
    if (!found) throw new Error("That watch is gone.");
    const updated: VibyWatch = { ...found, active, updatedAt: this.core.now().toISOString() };
    this.writeStore({ ...store, watches: store.watches.map((item) => (item.id === id ? updated : item)) });
    if (!active) this.cancelPendingForWatch(id, "watch-paused");
    return updated;
  }

  snooze(minutes?: number, watchId?: string): WatchView {
    const settings = this.proactiveSettings();
    const mins = Math.min(240, Math.max(1, Math.round(typeof minutes === "number" && Number.isFinite(minutes) ? minutes : settings.snoozeMinutes)));
    const until = new Date(this.core.now().getTime() + mins * 60_000).toISOString();
    const store = this.readStore();
    if (watchId) {
      const found = store.watches.find((item) => item.id === watchId);
      if (!found) throw new Error("That watch is gone.");
      const watches = store.watches.map((item) => (item.id === watchId ? { ...item, snoozedUntil: until, updatedAt: this.core.now().toISOString() } : item));
      this.writeStore({ ...store, watches });
      this.cancelPendingForWatch(watchId, "snoozed");
    } else {
      this.writeStore({ ...store, snoozedUntil: until });
      this.clearAllTimersAndPending();
      this.cancelHandler?.("snoozed");
    }
    return this.view();
  }

  clearSnooze(watchId?: string): WatchView {
    const store = this.readStore();
    if (watchId) {
      const watches = store.watches.map((item) => {
        if (item.id !== watchId) return item;
        const { snoozedUntil: _removed, ...rest } = item;
        return rest;
      });
      this.writeStore({ ...store, watches });
    } else {
      this.writeStore({ ...store, snoozedUntil: null });
    }
    return this.view();
  }

  dismissIssue(issueKey: string): void {
    const store = this.readStore();
    store.dismissedIssues[issueKey] = this.core.now().toISOString();
    this.writeStore(store);
    const keep = this.pendingBatch.filter((event) => event.issueKey !== issueKey);
    this.pendingBatch.length = 0;
    this.pendingBatch.push(...keep);
  }

  markAnnounced(issueKey: string): void {
    const store = this.readStore();
    store.announcedIssues[issueKey] = this.core.now().toISOString();
    this.lastCallAtMs = this.core.now().getTime();
    this.writeStore(store, false);
  }

  recordMissed(event: ProactiveTriggerEvent, reason: MissedProactiveReason): MissedProactiveCall {
    return this.recordMissedBatch([event], reason)[0];
  }

  private recordMissedBatch(events: readonly ProactiveTriggerEvent[], reason: MissedProactiveReason): MissedProactiveCall[] {
    const store = this.readStore();
    let missed = store.missed;
    const nowIso = this.core.now().toISOString();
    const created: MissedProactiveCall[] = [];
    for (const event of events) {
      const existingIndex = missed.findIndex((item) => item.issueKey === event.issueKey && item.reason === reason);
      const entry: MissedProactiveCall = {
        id: existingIndex >= 0 ? missed[existingIndex].id : randomUUID(),
        issueKey: event.issueKey,
        kind: event.kind,
        ...(event.workspaceId ? { workspaceId: event.workspaceId } : {}),
        ...(event.workspaceName ? { workspaceName: event.workspaceName } : {}),
        ...(event.agentName ? { agentName: event.agentName } : {}),
        title: event.title,
        summary: event.summary,
        reason,
        at: nowIso,
        seen: false,
      };
      missed = existingIndex >= 0 ? [entry, ...missed.filter((_, index) => index !== existingIndex)] : [entry, ...missed];
      created.push(entry);
    }
    this.writeStore({ ...store, missed: missed.slice(0, MAX_MISSED) });
    return created;
  }

  clearMissed(id?: string): WatchView {
    const store = this.readStore();
    const missed = id ? store.missed.filter((item) => item.id !== id) : [];
    this.writeStore({ ...store, missed });
    return this.view();
  }

  // ---------------------------------------------------------------- WatchDesk integration

  /** Bridge an item that timed WatchDesk escalated for the person into proactive voice calling. */
  onWatchNeeds(entry: WatchEntry, watch: Watch): void {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const ask = entry.ask;
    if (!ask) return;
    const kind: ProactiveEventKind =
      ask === "prompt" || ask === "limit" || ask === "introduce" || ask === "merge" || ask === "discard" || ask === "start" || ask === "press" || ask === "withdraw"
        ? "approval"
        : ask === "away" || ask === "asleep"
          ? "blocker"
          : "decision";
    const matchedCli = entry.runId
      ? watch.watched.find((cli) => cli.runId === entry.runId)
      : entry.name
        ? watch.watched.find((cli) => cli.label === entry.name)
        : undefined;
    const ptyId = matchedCli?.ptyId ?? undefined;
    const session = ptyId ? this.core.live.get(ptyId) : undefined;
    const run = entry.runId ? this.core.store.getRun(entry.runId) : null;
    const workspaceId = session?.workspaceId ?? run?.workspaceId ?? undefined;
    const ws = this.workspaceById(workspaceId);
    const agentId = session?.agentId ?? run?.agentId ?? undefined;
    const agentName = this.agentNameById(agentId);
    const detailText = (entry.detail || entry.why || watch.goal || "").trim();
    const title = entry.name
      ? kind === "approval"
        ? `${entry.name} needs approval`
        : kind === "blocker"
          ? `${entry.name} needs attention`
          : `${entry.name} needs a decision`
      : kind === "approval"
        ? "Watch needs your approval"
        : kind === "blocker"
          ? "Watch hit a blocker"
          : "Watch needs a decision";
    // If the active timed Watch declared explicit proactiveConditions, check them against this entry.
    if (watch.proactiveConditions?.length) {
      const hay = `${title} ${detailText} ${entry.name ?? ""} ${ws?.name ?? ""}`.toLowerCase();
      const matched = watch.proactiveConditions.some((cond) => {
        if (cond.kind === kind) return true;
        if (cond.keywords.length && cond.keywords.some((kw) => kw && hay.includes(kw.toLowerCase()))) return true;
        return false;
      });
      if (!matched) return;
    }
    const issueKey = `watch:${watch.id}:${entry.key || `${ask}:${entry.runId || entry.name || promptFingerprint(detailText)}`}`;
    this.admitCandidate({
      id: randomUUID(),
      issueKey,
      timedWatchId: watch.id,
      kind,
      ...(workspaceId ? { workspaceId } : {}),
      ...(ws?.name ? { workspaceName: ws.name } : {}),
      ...(agentId ? { agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ...(ptyId ? { ptyId } : {}),
      ...(entry.runId ? { runId: entry.runId } : {}),
      title,
      summary: cutText(detailText || title, 200),
      ...(detailText ? { detail: cutText(detailText, 260) } : {}),
      occurredAt: this.core.now().toISOString(),
    });
  }

  /** Cancel any buffered or active proactive calls tied to a timed Watch when it stops or expires. */
  onWatchEnded(watchId: string, reason = "watch-ended"): void {
    this.cancelPendingForWatch(watchId, reason);
  }

  // ---------------------------------------------------------------- signal intake

  onPtyActivity(ptyId: string, working: boolean): void {
    if (this.closed) return;
    if (working) {
      const existing = this.promptTimers.get(ptyId);
      if (existing) {
        clearTimeout(existing);
        this.promptTimers.delete(ptyId);
      }
      return;
    }
    if (this.proactiveSettings().mode === "off") return;
    const prev = this.promptTimers.get(ptyId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.promptTimers.delete(ptyId);
      void this.inspectQuietPty(ptyId);
    }, this.promptCheckDelayMs);
    timer.unref?.();
    this.promptTimers.set(ptyId, timer);
  }

  private cliLaunchKind(session: Pick<LiveSession, "programEngineId" | "engineId">) {
    const id = session.programEngineId ?? session.engineId;
    if (!id) return null;
    try {
      const row = this.core.store.readEngineRows().find((item) => item.id === id);
      return launchKind(row ?? { id, bin: id });
    } catch {
      return launchKind({ id, bin: id });
    }
  }

  /**
   * Inspect a quiet terminal for a genuine live interactive prompt, preferring Doings (which
   * recognizes open CLI input boxes and background commands) and falling back cleanly for plain shells.
   */
  private async inspectPtyPrompt(ptyId: string): Promise<{
    screen: string;
    prompt: string | null;
    approval: boolean;
    background: boolean;
    busy: boolean;
    finished: boolean;
  }> {
    const none = { screen: "", prompt: null, approval: false, background: false, busy: false, finished: false };
    const session = this.core.live.get(ptyId);
    if (!session || session.working) return { ...none, busy: true };

    const cliState = this.hooks.lookCli ? await this.hooks.lookCli(ptyId).catch(() => null) : null;
    const still = this.core.live.get(ptyId);
    if (!still || still.working) return { ...none, busy: true };

    if (cliState) {
      if (cliState.doing === "working" || cliState.doing === "stuck" || cliState.doing === "waiting") {
        return { ...none, busy: true };
      }
      if (cliState.doing === "needsYou" && cliState.prompt) {
        const screen = (await this.core.options.host.screen?.(ptyId).catch(() => "")) ?? "";
        const fresh = this.core.live.get(ptyId);
        if (!fresh || fresh.working) return { ...none, busy: true };
        // Ignore prose lines matching sign-in words (e.g. "Sign in to YouTube Studio") while background work runs or the input box is open.
        if (isSignInLine(cliState.prompt) && !EXPLICIT_CLI_AUTH_PATTERN.test(cliState.prompt) && !EXPLICIT_CLI_AUTH_PATTERN.test(screen)) {
          if (cliState.background > 0 || fresh.status?.state === "working") {
            return { ...none, screen, background: true };
          }
          const look = await this.core.options.host.look?.(ptyId).catch(() => null);
          const kind = this.cliLaunchKind(fresh);
          const box = look && kind ? readInputBox(kind, look) : null;
          if (box && box.state !== "none" && !(box.state === "other" && box.why === "menu")) {
            return { ...none, screen, finished: true };
          }
        }
        const approval = isApprovalPrompt(cliState.prompt) || (Boolean(screen) && isApprovalPrompt(screen));
        const noise = classifyWaitingNoise({
          text: cliState.prompt,
          working: false,
          hasLivePrompt: true,
        });
        if (noise !== "signal") {
          return { ...none, screen, background: noise === "background" || cliState.background > 0 };
        }
        return { screen, prompt: cliState.prompt, approval, background: false, busy: false, finished: false };
      }
      const background = cliState.doing === "background" || cliState.background > 0 || still.status?.state === "working";
      if (background || cliState.doing !== "finished") {
        return { ...none, background, finished: false };
      }
      const screen = (await this.core.options.host.screen?.(ptyId).catch(() => "")) ?? "";
      return { ...none, screen, finished: true };
    }

    if (still.status?.state === "working") return { ...none, background: true };
    const look = await this.core.options.host.look?.(ptyId).catch(() => null);
    const screen = ((await this.core.options.host.screen?.(ptyId).catch(() => null)) ?? (look ? look.rows.join("\n") : "")) || "";
    const fresh = this.core.live.get(ptyId);
    if (!fresh || fresh.working) return { ...none, busy: true };
    if (fresh.status?.state === "working") return { ...none, screen, background: true };
    if (!screen) return none;

    const kind = this.cliLaunchKind(fresh);
    const bgCount = look && kind ? backgroundWork(kind, look) : 0;
    const box = look && kind ? readInputBox(kind, look) : null;
    const boxOpen = Boolean(box && box.state !== "none" && !(box.state === "other" && box.why === "menu"));
    const detected = openPrompt(screen);
    if (boxOpen) {
      const explicitAuth = Boolean(detected && isSignInLine(detected) && bgCount === 0 && EXPLICIT_CLI_AUTH_PATTERN.test(detected));
      if (!explicitAuth) {
        return { ...none, screen, background: bgCount > 0, finished: bgCount === 0 };
      }
    }
    if (!detected) {
      const noise = classifyWaitingNoise({ text: screen, working: false, isBackgroundCommand: bgCount > 0, hasLivePrompt: false });
      const background = bgCount > 0 || noise === "background";
      return { ...none, screen, background, finished: !background && noise !== "retry" };
    }
    const approval = isApprovalPrompt(detected) || isApprovalPrompt(screen);
    const noise = classifyWaitingNoise({
      text: detected,
      working: false,
      isBackgroundCommand: bgCount > 0 && !approval && isSignInLine(detected),
      hasLivePrompt: true,
    });
    if (noise !== "signal") {
      return { ...none, screen, background: bgCount > 0 || noise === "background" };
    }
    return { screen, prompt: detected, approval, background: false, busy: false, finished: false };
  }

  private async inspectQuietPty(ptyId: string): Promise<void> {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const inspected = await this.inspectPtyPrompt(ptyId);
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const still = this.core.live.get(ptyId);
    if (!still || still.working || inspected.busy) return;

    if (!inspected.prompt) {
      if (inspected.finished && !inspected.background && inspected.screen) {
        const noise = classifyWaitingNoise({ text: inspected.screen, working: false, hasLivePrompt: false });
        if (noise !== "background" && noise !== "retry") {
          // Check if a genuinely finished quiet terminal screen carries verified milestone evidence.
          this.onMilestoneEvidence({
            workspaceId: still.workspaceId,
            agentId: still.agentId,
            runId: still.runId,
            ptyId,
            text: inspected.screen.slice(-2000),
            completed: true,
            working: false,
          });
        }
      }
      return;
    }
    const kind: ProactiveEventKind = inspected.approval
      ? "approval"
      : isSignInLine(inspected.prompt)
        ? "blocker"
        : "decision";
    const hash = promptFingerprint(inspected.screen || inspected.prompt);
    const ws = this.workspaceById(still.workspaceId);
    const agentName = this.agentNameById(still.agentId);
    const issueKey = `${kind}:pty:${ptyId}:${hash}`;
    const tail = inspected.prompt || inspected.screen.trim().split(/\r?\n/).slice(-4).join(" ").trim();
    const event: ProactiveTriggerEvent = {
      id: randomUUID(),
      issueKey,
      kind,
      ...(still.workspaceId ? { workspaceId: still.workspaceId } : {}),
      ...(ws?.name ? { workspaceName: ws.name } : {}),
      ...(still.agentId ? { agentId: still.agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ptyId,
      ...(still.runId ? { runId: still.runId } : {}),
      title: kind === "approval" ? "Approval requested" : kind === "blocker" ? "Sign-in required" : "Decision requested",
      summary: cutText(tail || still.title, 200),
      detail: cutText(tail, 260),
      occurredAt: this.core.now().toISOString(),
      binding: {
        kind: "pty",
        ptyId,
        promptHash: hash,
        ...(still.runId ? { runId: still.runId } : {}),
        ...(still.workspaceId ? { workspaceId: still.workspaceId } : {}),
        createdAt: this.core.now().toISOString(),
      },
    };
    this.admitCandidate(event);
  }

  onPtyExit(meta: {
    ptyId: string;
    runId?: string | null;
    origin?: RunOrigin | null;
    workspaceId?: string | null;
    agentId?: string | null;
    title?: string;
    exitCode?: number | null;
    signal?: number | null;
    stopRequested?: boolean;
    cutOff?: string | null;
    startedAt?: string | null;
  }): void {
    const existing = this.promptTimers.get(meta.ptyId);
    if (existing) {
      clearTimeout(existing);
      this.promptTimers.delete(meta.ptyId);
    }
    if (this.closed || this.proactiveSettings().mode === "off") return;
    if (meta.stopRequested || meta.cutOff) return;
    if (meta.startedAt && Date.parse(meta.startedAt) < this.appStartedAtMs && !meta.runId) return;
    const failed = (typeof meta.exitCode === "number" && meta.exitCode !== 0) || (typeof meta.signal === "number" && meta.signal !== 0);
    if (!failed) return;
    const ws = this.workspaceById(meta.workspaceId);
    const agentName = this.agentNameById(meta.agentId);
    const issueKey = `blocker:exit:${meta.runId || meta.ptyId}:${meta.exitCode ?? meta.signal}`;
    const event: ProactiveTriggerEvent = {
      id: randomUUID(),
      issueKey,
      kind: "blocker",
      ...(meta.workspaceId ? { workspaceId: meta.workspaceId } : {}),
      ...(ws?.name ? { workspaceName: ws.name } : {}),
      ...(meta.agentId ? { agentId: meta.agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ptyId: meta.ptyId,
      ...(meta.runId ? { runId: meta.runId } : {}),
      title: meta.title ? `${meta.title} exited with an error` : "A session exited with an error",
      summary: meta.exitCode !== null && meta.exitCode !== undefined ? `Exited with code ${meta.exitCode}` : `Stopped by signal ${meta.signal}`,
      occurredAt: this.core.now().toISOString(),
    };
    this.admitCandidate(event);
  }

  onCrewQuestion(input: {
    ptyId: string;
    workspaceId?: string | null;
    agentId?: string | null;
    title: string;
    body: string;
    requestId?: string;
  }): void {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const ws = this.workspaceById(input.workspaceId);
    const agentName = this.agentNameById(input.agentId);
    const isApproval = /\b(?:approv(?:al|e)|permission|allow|confirm|go[\s-]?ahead|authorize|deploy|publish|push)\b/i.test(input.body);
    const kind: ProactiveEventKind = isApproval ? "approval" : "decision";
    const hash = promptFingerprint(input.body);
    const issueKey = `${kind}:crew:${input.ptyId}:${input.requestId || hash}`;
    const event: ProactiveTriggerEvent = {
      id: randomUUID(),
      issueKey,
      kind,
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(ws?.name ? { workspaceName: ws.name } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ptyId: input.ptyId,
      title: input.title,
      summary: cutText(input.body, 200),
      detail: cutText(input.body, 260),
      occurredAt: this.core.now().toISOString(),
      binding: {
        kind: "crew",
        ptyId: input.ptyId,
        promptHash: hash,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        createdAt: this.core.now().toISOString(),
      },
    };
    this.admitCandidate(event);
  }

  onRoutineQuestion(input: {
    ptyId: string;
    runId: string;
    workspaceId?: string | null;
    agentId?: string | null;
    name: string;
    prompt?: string;
  }): void {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const ws = this.workspaceById(input.workspaceId);
    const agentName = this.agentNameById(input.agentId);
    const hash = promptFingerprint(input.prompt || input.name);
    const issueKey = `decision:routine:${input.runId}:${hash}`;
    const event: ProactiveTriggerEvent = {
      id: randomUUID(),
      issueKey,
      kind: "decision",
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(ws?.name ? { workspaceName: ws.name } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(agentName ? { agentName } : {}),
      ptyId: input.ptyId,
      runId: input.runId,
      title: `${input.name} needs input`,
      summary: cutText(input.prompt || "A routine paused waiting for your answer.", 200),
      occurredAt: this.core.now().toISOString(),
      binding: {
        kind: "routine",
        ptyId: input.ptyId,
        runId: input.runId,
        promptHash: hash,
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        createdAt: this.core.now().toISOString(),
      },
    };
    this.admitCandidate(event);
  }

  onTalkChanged(input: {
    ptyId: string;
    workspaceId?: string | null;
    agentId?: string | null;
    held?: boolean;
    toStart?: ReadonlyArray<{ taskId: string; title: string; agent: string }>;
    reviewReady?: boolean;
  }): void {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const ws = this.workspaceById(input.workspaceId);
    const agentName = this.agentNameById(input.agentId);
    if (input.held) {
      this.admitCandidate({
        id: randomUUID(),
        issueKey: `approval:talk-held:${input.ptyId}`,
        kind: "approval",
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(ws?.name ? { workspaceName: ws.name } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(agentName ? { agentName } : {}),
        ptyId: input.ptyId,
        title: "Message limit reached",
        summary: "An agent conversation paused waiting for your approval to continue.",
        occurredAt: this.core.now().toISOString(),
        binding: {
          kind: "talk",
          ptyId: input.ptyId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          createdAt: this.core.now().toISOString(),
        },
      });
    }
    for (const task of input.toStart ?? []) {
      this.admitCandidate({
        id: randomUUID(),
        issueKey: `approval:talk-task:${task.taskId}`,
        kind: "approval",
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(ws?.name ? { workspaceName: ws.name } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(agentName ? { agentName } : {}),
        ptyId: input.ptyId,
        taskId: task.taskId,
        title: `Start handed-off task: ${task.title}`,
        summary: `${task.agent} is waiting for your approval to start "${task.title}".`,
        occurredAt: this.core.now().toISOString(),
        binding: {
          kind: "talk",
          ptyId: input.ptyId,
          taskId: task.taskId,
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          createdAt: this.core.now().toISOString(),
        },
      });
    }
    if (input.reviewReady) {
      this.admitCandidate({
        id: randomUUID(),
        issueKey: `review:talk:${input.ptyId}`,
        kind: "review",
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(ws?.name ? { workspaceName: ws.name } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(agentName ? { agentName } : {}),
        ptyId: input.ptyId,
        title: "Review ready",
        summary: "Work is ready for your review.",
        occurredAt: this.core.now().toISOString(),
      });
    }
  }

  onSwarmChanged(swarms: readonly Swarm[]): void {
    if (!this.swarmsInitialized) {
      // Skip initial startup state so stale swarm entries are never replayed on launch.
      this.swarmsInitialized = true;
      for (const swarm of swarms) {
        for (const agent of swarm.agents) {
          if (agent.state === "failed") {
            this.knownSwarmAlerts.add(`${swarm.ptyId}:${agent.id}:failed`);
          }
        }
      }
      return;
    }
    if (this.closed || this.proactiveSettings().mode === "off") return;
    for (const swarm of swarms) {
      const session = this.core.live.get(swarm.ptyId);
      const ws = this.workspaceById(session?.workspaceId);
      const agentName = this.agentNameById(session?.agentId);
      for (const agent of swarm.agents) {
        if (agent.state !== "failed") continue;
        const key = `${swarm.ptyId}:${agent.id}:failed`;
        if (this.knownSwarmAlerts.has(key)) continue;
        this.knownSwarmAlerts.add(key);
        this.admitCandidate({
          id: randomUUID(),
          issueKey: `swarm:${key}`,
          kind: "swarm",
          ...(session?.workspaceId ? { workspaceId: session.workspaceId } : {}),
          ...(ws?.name ? { workspaceName: ws.name } : {}),
          ...(session?.agentId ? { agentId: session.agentId } : {}),
          ...(agentName ? { agentName } : {}),
          ptyId: swarm.ptyId,
          title: `Swarm worker ${agent.name} failed`,
          summary: `${agent.name} in the swarm needs attention.`,
          occurredAt: this.core.now().toISOString(),
        });
      }
    }
  }

  onVerifyOutcome(input: {
    workspaceId?: string | null;
    agentId?: string | null;
    runId?: string | null;
    ptyId?: string | null;
    command: string;
    exitCode: number | null;
    output: string;
    label?: string;
  }): void {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    this.onMilestoneEvidence({
      workspaceId: input.workspaceId,
      agentId: input.agentId,
      runId: input.runId,
      ptyId: input.ptyId,
      text: `${input.label ?? ""} ${input.command} ${input.output}`.trim(),
      exitCode: input.exitCode,
      verifyPassed: input.exitCode === 0,
      completed: input.exitCode === 0,
      working: false,
    });
  }

  onMilestoneEvidence(input: {
    workspaceId?: string | null;
    agentId?: string | null;
    runId?: string | null;
    ptyId?: string | null;
    text: string;
    exitCode?: number | null;
    verifyPassed?: boolean;
    completed?: boolean;
    working?: boolean;
    retrying?: boolean;
  }): void {
    if (this.closed || this.proactiveSettings().mode === "off") return;
    const store = this.readStore();
    const settings = this.proactiveSettings();
    const milestoneConditions: Array<{ watchId?: string; condition: WatchCondition }> = [];
    for (const watch of store.watches) {
      if (!watch.active || watch.mode !== "custom") continue;
      for (const condition of watch.conditions) {
        if (condition.kind === "milestone") milestoneConditions.push({ watchId: watch.id, condition });
      }
    }
    if (!milestoneConditions.length && settings.mode === "custom") {
      for (const phrase of settings.customConditions) {
        const parsed = parseNaturalWatchConditions(phrase, []);
        for (const condition of parsed.conditions) {
          if (condition.kind === "milestone") milestoneConditions.push({ condition });
        }
      }
    }
    if (!milestoneConditions.length) return;

    const ws = this.workspaceById(input.workspaceId);
    const agentName = this.agentNameById(input.agentId);
    for (const { watchId, condition } of milestoneConditions) {
      const verdict = evaluateMilestoneEvidence(condition, {
        text: input.text,
        exitCode: input.exitCode,
        verifyPassed: input.verifyPassed,
        completed: input.completed,
        working: input.working,
        retrying: input.retrying,
      });
      if (!verdict.verified) continue;
      const issueKey = `milestone:${watchId ?? "global"}:${condition.id}:${input.runId ?? input.workspaceId ?? "any"}`;
      this.admitCandidate({
        id: randomUUID(),
        issueKey,
        ...(watchId ? { watchId } : {}),
        kind: "milestone",
        ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
        ...(ws?.name ? { workspaceName: ws.name } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(agentName ? { agentName } : {}),
        ...(input.ptyId ? { ptyId: input.ptyId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        title: condition.label,
        summary: `Verified: ${condition.label}`,
        evidence: cutText(input.text, 240),
        verified: true,
        occurredAt: this.core.now().toISOString(),
        binding: {
          kind: "milestone",
          ...(input.ptyId ? { ptyId: input.ptyId } : {}),
          ...(input.runId ? { runId: input.runId } : {}),
          ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
          createdAt: this.core.now().toISOString(),
        },
      });
    }
  }

  /** Admit an event through mode, workspace mute, watch matching, dedupe, quiet hours, snooze, and grouping. */
  admitCandidate(event: ProactiveTriggerEvent): boolean {
    if (this.closed) return false;
    const settings = this.proactiveSettings();
    if (settings.mode === "off") return false;
    if (this.workspaceMuted(event.workspaceId)) return false;

    const store = this.readStore();
    const now = this.core.now();
    const nowMs = now.getTime();
    let matchedWatch: VibyWatch | undefined;

    if (event.watchId) {
      const explicit = store.watches.find((item) => item.id === event.watchId && item.active);
      if (explicit && watchMatchesEvent(explicit, event)) matchedWatch = explicit;
      else if (store.watches.length) return false;
    } else if (store.watches.some((item) => item.active)) {
      matchedWatch = store.watches.find((item) => watchMatchesEvent(item, event));
      if (!matchedWatch) return false;
    } else if (settings.mode === "important") {
      if (!IMPORTANT_EVENT_KINDS.includes(event.kind)) return false;
    } else if (settings.mode === "custom") {
      if (!settings.events.includes(event.kind)) return false;
      if (event.kind === "milestone" && !event.verified) return false;
    }

    if (store.announcedIssues[event.issueKey] || store.dismissedIssues[event.issueKey]) return false;
    if (this.pendingBatch.some((item) => item.issueKey === event.issueKey)) return false;

    if (isInQuietHours(settings.quietHours, now)) {
      this.recordMissed(event, "quiet-hours");
      return false;
    }
    const globalSnoozed = Boolean(store.snoozedUntil && Date.parse(store.snoozedUntil) > nowMs);
    const watchSnoozed = Boolean(matchedWatch?.snoozedUntil && Date.parse(matchedWatch.snoozedUntil) > nowMs);
    if (globalSnoozed || watchSnoozed) {
      this.recordMissed(event, "snoozed");
      return false;
    }

    const enriched: ProactiveTriggerEvent = matchedWatch ? { ...event, watchId: matchedWatch.id } : event;
    this.pendingBatch.push(enriched);
    this.scheduleFlush();
    return true;
  }

  private scheduleFlush(): void {
    if (this.groupTimer || this.closed) return;
    this.groupTimer = setTimeout(() => {
      this.groupTimer = null;
      void this.flushPending();
    }, this.groupWindowMs);
    this.groupTimer.unref?.();
  }

  /** Re-check every event against live state right before speaking. */
  async revalidateBatch(events: readonly ProactiveTriggerEvent[]): Promise<ProactiveTriggerEvent[]> {
    const settings = this.proactiveSettings();
    if (this.closed || settings.mode === "off") return [];
    const store = this.readStore();
    const nowMs = this.core.now().getTime();
    if (store.snoozedUntil && Date.parse(store.snoozedUntil) > nowMs) return [];

    const valid: ProactiveTriggerEvent[] = [];
    for (const event of events) {
      if (this.workspaceMuted(event.workspaceId)) continue;
      if (store.dismissedIssues[event.issueKey] || store.announcedIssues[event.issueKey]) continue;
      if (event.watchId) {
        const watch = store.watches.find((item) => item.id === event.watchId);
        if (!watch || !watch.active) continue;
        if (watch.snoozedUntil && Date.parse(watch.snoozedUntil) > nowMs) continue;
      }
      if (event.binding) {
        const check = await this.validateBinding(event.binding);
        if (!check.ok) continue;
      }
      valid.push(event);
    }
    return valid;
  }

  /** Bind an approval or follow-up action strictly to the live request it was raised for. */
  async validateBinding(binding: LiveRequestBinding): Promise<{ ok: boolean; reason?: string }> {
    if (binding.kind === "milestone") return { ok: true };
    if (!binding.ptyId) return { ok: false, reason: "Missing live session reference." };
    const session = this.core.live.get(binding.ptyId);
    if (!session) return { ok: false, reason: "That session has already ended." };
    if (binding.kind === "crew") {
      if (this.hooks.hasCrewQuestion && !this.hooks.hasCrewQuestion(binding.ptyId, binding.requestId)) {
        return { ok: false, reason: "That question is no longer open." };
      }
      return { ok: true };
    }
    if (binding.kind === "talk") {
      if (this.hooks.hasPendingTalk && !this.hooks.hasPendingTalk(binding.ptyId, binding.taskId)) {
        return { ok: false, reason: "That request is no longer waiting for approval." };
      }
      return { ok: true };
    }
    if (binding.kind === "routine") {
      if (session.needsInput === false) return { ok: false, reason: "That routine is no longer waiting for input." };
      return { ok: true };
    }
    // binding.kind === "pty"
    if (session.working) return { ok: false, reason: "That session is busy again." };
    if (binding.promptHash && (this.core.options.host.screen || this.core.options.host.look || this.hooks.lookCli)) {
      const inspected = await this.inspectPtyPrompt(binding.ptyId);
      if (inspected.busy) return { ok: false, reason: "That session is busy again." };
      if (inspected.background) return { ok: false, reason: "That session is still running background work." };
      if (!inspected.prompt) {
        return { ok: false, reason: "That session is no longer waiting for an answer." };
      }
      if (inspected.screen && promptFingerprint(inspected.screen) !== binding.promptHash) {
        return { ok: false, reason: "That prompt changed before you answered." };
      }
    }
    return { ok: true };
  }

  /** Flush buffered events immediately (also used directly in unit tests). */
  async flushPending(): Promise<void> {
    if (this.groupTimer) {
      clearTimeout(this.groupTimer);
      this.groupTimer = null;
    }
    if (this.closed || !this.pendingBatch.length) return;
    const settings = this.proactiveSettings();
    const raw = this.pendingBatch.splice(0, this.pendingBatch.length);
    if (settings.mode === "off") return;

    const now = this.core.now();
    if (isInQuietHours(settings.quietHours, now)) {
      this.recordMissedBatch(raw, "quiet-hours");
      return;
    }
    if (this.lastCallAtMs > 0 && now.getTime() - this.lastCallAtMs < settings.cooldownSeconds * 1000) {
      this.recordMissedBatch(raw, "busy");
      return;
    }
    const valid = await this.revalidateBatch(raw);
    if (!valid.length) return;
    await this.triggerHandler?.(valid);
  }

  private cancelPendingForWatch(watchId: string, reason: string): void {
    const keep = this.pendingBatch.filter((item) => item.watchId !== watchId && item.timedWatchId !== watchId);
    this.pendingBatch.length = 0;
    this.pendingBatch.push(...keep);
    if (!this.pendingBatch.length && this.groupTimer) {
      clearTimeout(this.groupTimer);
      this.groupTimer = null;
    }
    this.cancelHandler?.(reason, watchId);
  }

  private clearAllTimersAndPending(): void {
    if (this.groupTimer) {
      clearTimeout(this.groupTimer);
      this.groupTimer = null;
    }
    for (const timer of this.promptTimers.values()) clearTimeout(timer);
    this.promptTimers.clear();
    this.pendingBatch.length = 0;
  }

  close(): void {
    this.closed = true;
    this.clearAllTimersAndPending();
  }
}
