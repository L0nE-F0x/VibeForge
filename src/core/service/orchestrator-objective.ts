// Durable multi-step orchestration objective ledger, idempotent retry matching, and
// authoritative postcondition verification against live VibeForge state.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyCommandRisk } from "../../shared/command-risk.js";
import {
  normalizeAgentAction,
  normalizeRoutineStepAction,
  normalizeRunAction,
  normalizeSkillAction,
  normalizeTalkAction,
  normalizeTaskStepAction,
  normalizeWatchAction,
  normalizeWorkspaceAction,
  parseOptions,
  tellsWhenFree,
} from "../../shared/orchestrator-actions.js";
import {
  countObjectiveItems,
  resolveItemLifecycleState,
  type ActionLifecycleState,
  type ObjectiveItem,
  type ObjectiveItemState,
  type ObjectiveStatus,
  type VibyObjective,
} from "../../shared/orchestrator-objective.js";
import { PLANNED_PREFIX, type OrchestratorStep } from "../../shared/orchestrator.js";
import { WATCH_EXTRAS, type WatchExtra } from "../../shared/watch.js";
import { isCodingCli } from "../checkout.js";
import type { LayoutNode } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { MessageDesk } from "./messages.js";
import type { CrewChannel } from "./orchestrator-crew.js";
import { describeStepBrief, expandHome, oneLine } from "./orchestrator-utils.js";
import type { WatchDesk } from "./watch.js";

const UI_CAPTURE_ACTIONS = new Set(["app-ui", "browser-ui", "screen", "desktop", "zoom", "windows"]);
const PURE_OBSERVE_KINDS = new Set(["inspect", "lookup", "web"]);

const STATUS_QUERY_RE =
  /\b(?:give me an? (?:status )?update|status update|what(?:'s| is) the status|what (?:did you|have you) (?:finish|complete|do|get done|set up|start|verify)|what(?:'s| is) (?:left|remaining|still pending|blocked|still to do)|how(?:'s| is) (?:it|that|everything|the plan|progress) going|are (?:they|all|the (?:clis?|agents?|sessions?)) (?:running|working|started|watched|on auto[- ]?reply)|where are we at|progress (?:report|update)|update me on)\b/i;

const NEW_MUTATION_RE =
  /\b(?:create|make|delete|remove|launch|spawn|stop|kill|cancel|switch to|change|update the watch|turn on|turn off|enable|disable|rename|move|apply|discard|install|remember|remind me|start (?:a |the |codex|claude|grok|agy|antigravity))\b/i;

/**
 * Whether the user is asking for a progress/status update on the active objective rather than
 * initiating a brand-new mutating task. When true, the active objective is preserved instead of
 * overwritten or abandoned.
 */
export function isStatusUpdateQuestion(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return STATUS_QUERY_RE.test(trimmed) && !NEW_MUTATION_RE.test(trimmed);
}

const PLAN_APPROVAL_UTTERANCE_RE =
  /^(?:(?:yes|yeah|yep|yup|sure|ok|okay|alright|approved?|i approve|looks good|sounds good|go ahead|do it|do that|proceed|execute|run (?:it|that|the plan|the recovery plan)|carry (?:it|that) out|please (?:do|proceed|go ahead|execute|continue|restore|recover))[\s,!.:;-]*)+(?:with (?:that|the|it|your) (?:recovery )?(?:plan|steps|proposal|approach).*)?$/i;

const PRIOR_PLAN_PROPOSAL_RE =
  /\b(?:plan|steps?|1[.)]\s+\S|first[, ]|then[, ]|restore|resume|continue|recover|re-?enable|watch|auto[- ]?reply|shall i|would you like me to|ready to|press go|approve)\b/i;

/**
 * When the user replies with an approval utterance ("Approved, go ahead with the recovery plan")
 * to a substantive multi-step plan proposed in prose on the immediately preceding assistant turn,
 * capture both the user's approval and the proposed plan text as durable `authorizedScope`.
 */
export function extractApprovedPlanScope(words: string, priorAssistantText: string | undefined): string | null {
  const cleanWords = words.trim();
  const cleanPrior = (priorAssistantText ?? "").trim();
  if (!cleanWords || cleanWords.length > 260 || cleanPrior.length < 30) return null;
  const approvesPrior =
    PLAN_APPROVAL_UTTERANCE_RE.test(cleanWords) ||
    (/\b(?:approv(?:e|ed)|go ahead|proceed|carry out|execute)\b/i.test(cleanWords) &&
      /\b(?:plan|recovery|that|those steps|proposal|everything)\b/i.test(cleanWords));
  if (!approvesPrior || !PRIOR_PLAN_PROPOSAL_RE.test(cleanPrior)) return null;
  return `${oneLine(cleanWords, 300)} — Approved plan: ${oneLine(cleanPrior, 1800)}`;
}

const ACTION_VERB_RE =
  /\b(?:restore|resume|continue|recover|reopen|reconnect|start|launch|open|create|make|set up|configure|enable|turn on|turn off|disable|update|change|watch|auto[- ]?reply|stop|close|clean up|delete|remove|apply|discard|run|execute|fix|adopt|move)\b/gi;

/** Whether a user message asks for multi-step orchestration actions (2+ distinct action clauses or recovery workflow). */
export function isMultiStepActionRequest(words: string): boolean {
  const trimmed = words.trim();
  if (!trimmed || isStatusUpdateQuestion(trimmed)) return false;
  if (/^\s*(?:what|why|how|when|where|who|is|are|can you explain|tell me about)\b/i.test(trimmed) && !/\b(?:and then|then |after that)\b/i.test(trimmed)) {
    return false;
  }
  const matches = new Set((trimmed.match(ACTION_VERB_RE) ?? []).map((m) => m.toLowerCase()));
  if (matches.size >= 2 && /\b(?:and|then|also|plus|after|once|while|with)\b|[,;]/i.test(trimmed)) return true;
  return /\b(?:recovery plan|restore (?:all|the|my)|cut[- ]?off sessions?.*watch|re-?enable watch)\b/i.test(trimmed);
}

const UNFULFILLED_PROMISE_RE =
  /\b(?:i(?:'ll| will| am going to|'m going to)|let me|let's|going to|next i(?:'ll| will)|now i(?:'ll| will))\s+(?:now\s+|next\s+|first\s+|also\s+)?(?:look up|search|check|inspect|locate|find|open|start|launch|make|create|set up|restore|resume|continue|recover|reopen|reconnect|close|stop|clean up|enable|turn on|turn off|disable|configure|update|change|apply|run|execute|fix)\b/i;

/** Detects planner prose promising immediate next actions while returning `steps: []`. */
export function hasUnfulfilledActionPromise(say: string): boolean {
  const trimmed = say.trim();
  if (!trimmed || /\?\s*$/.test(trimmed)) return false;
  if (/\b(?:press go|say go|once you approve|if you(?:'d| would) like|want me to|shall i)\b/i.test(trimmed)) return false;
  return UNFULFILLED_PROMISE_RE.test(trimmed);
}

/** Whether a step launches asynchronous work whose postcondition is `"started"`/`"working"` rather than assignment-finished. */
export function isAsyncLaunchStep(step: Pick<OrchestratorStep, "kind" | "action" | "prompt" | "target" | "options">): boolean {
  if (step.kind === "start" || step.kind === "adopt" || step.kind === "shell") return true;
  if (step.kind === "run") {
    return normalizeRunAction(step.action) === "continue";
  }
  if (step.kind === "workbench") {
    return /^continue[- ]?cutoff$/i.test((step.action ?? "").trim());
  }
  if (step.kind === "chat") {
    const act = (step.action ?? "").trim().toLowerCase();
    return act === "send" || act === "continue" || act === "create-with-prompt";
  }
  if (step.kind === "task") {
    const act = normalizeTaskStepAction(step.action, Boolean(step.target), false);
    return act === "run" || act === "create-run" || act === "run-now" || act === "continue";
  }
  if (step.kind === "routine") {
    return normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), false) === "run";
  }
  if (step.kind === "command") {
    return Boolean(parseOptions(step.options).bool("background"));
  }
  return false;
}

/** Whether a step represents a durable user-facing work item to track on `VibyObjective.items`. */
export function isTrackedObjectiveStep(step: OrchestratorStep, allSteps?: readonly OrchestratorStep[]): boolean {
  if (PURE_OBSERVE_KINDS.has(step.kind)) return false;
  if (step.kind === "command") {
    const act = (step.action ?? "").trim().toLowerCase();
    if (act === "status") return false;
    const opts = parseOptions(step.options);
    if (act !== "stop" && !opts.bool("terminal") && !opts.bool("background") && classifyCommandRisk(step.prompt).risk === "read") {
      return false;
    }
  }
  if (step.kind === "show" && allSteps && allSteps.some((s) => s.kind !== "show" && !PURE_OBSERVE_KINDS.has(s.kind))) {
    return false;
  }
  if (step.kind === "computer" && step.action === "wait") return false;
  return true;
}

/** Whether an inspect step is an internal UI/screen capture that should never be surfaced as a completion receipt. */
export function isUiCaptureStep(step: Pick<OrchestratorStep, "kind" | "action">): boolean {
  return step.kind === "inspect" && Boolean(step.action && UI_CAPTURE_ACTIONS.has(step.action));
}

/** Extract upstream planned step ids (`new:<stepId>`) referenced anywhere on `step`. */
export function extractStepDependencies(step: OrchestratorStep): string[] {
  const deps = new Set<string>();
  const add = (value: string | undefined) => {
    if (value?.startsWith(PLANNED_PREFIX)) {
      const id = value.slice(PLANNED_PREFIX.length).trim();
      if (id) deps.add(id);
    }
  };
  add(step.workspaceId);
  add(step.target);
  add(step.agentId);
  add(step.taskId);
  for (const p of step.places ?? []) add(p);
  for (const s of step.skills ?? []) add(s);
  for (const a of step.agents ?? []) add(a);
  if (step.route) for (const v of Object.values(step.route)) add(v);
  return [...deps];
}

/** Compute the top-level `ObjectiveStatus` from item states and execution lifecycle flags. */
export function computeObjectiveStatus(
  items: readonly ObjectiveItem[],
  opts: { waitingApproval?: boolean; cancelled?: boolean; running?: boolean } = {},
): ObjectiveStatus {
  if (opts.cancelled) return "cancelled";
  if (opts.waitingApproval) return "waiting_approval";
  if (opts.running || items.some((item) => item.state === "running")) return "running";
  if (!items.length) return "completed";
  const hasSuccess = items.some((item) => {
    const lc = resolveItemLifecycleState(item);
    return lc === "completed" || lc === "working" || lc === "attached" || lc === "launched" || lc === "waiting" || lc === "accepted";
  });
  const hasDiscrepancy = items.some((item) => Boolean(item.discrepancy));
  const hasBlocked = items.some((item) => resolveItemLifecycleState(item) === "blocked");
  const hasFailedOrSkipped = items.some((item) => {
    const lc = resolveItemLifecycleState(item);
    return lc === "failed" || lc === "skipped";
  });
  const hasPending = items.some((item) => resolveItemLifecycleState(item) === "planned");
  if (!hasBlocked && !hasFailedOrSkipped && !hasPending && !hasDiscrepancy) return "completed";
  if (!hasSuccess) return "blocked";
  return "partial";
}

const VALID_ITEM_STATES = new Set<ObjectiveItemState>([
  "planned",
  "requested",
  "pending",
  "accepted",
  "running",
  "launched",
  "attached",
  "working",
  "waiting",
  "started",
  "completed",
  "verified",
  "skipped",
  "failed",
  "blocked",
]);

const VALID_LIFECYCLE_STATES = new Set<ActionLifecycleState>([
  "planned",
  "accepted",
  "launched",
  "attached",
  "working",
  "waiting",
  "completed",
  "skipped",
  "blocked",
  "failed",
]);

const VALID_OBJECTIVE_STATUSES = new Set<ObjectiveStatus>([
  "running",
  "waiting_approval",
  "completed",
  "partial",
  "blocked",
  "cancelled",
]);

/** Validate and recover a persisted objective loaded from `conversation.json` or a thread snapshot. */
export function sanitizeSavedObjective(raw: unknown): VibyObjective | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Partial<VibyObjective>;
  if (typeof obj.id !== "string" || !obj.id || typeof obj.threadId !== "string" || typeof obj.requestText !== "string") {
    return null;
  }
  const items: ObjectiveItem[] = [];
  if (Array.isArray(obj.items)) {
    for (const entry of obj.items) {
      if (!entry || typeof entry !== "object") continue;
      const item = entry as Partial<ObjectiveItem>;
      if (typeof item.id !== "string" || typeof item.kind !== "string" || typeof item.label !== "string") continue;
      let state: ObjectiveItemState = VALID_ITEM_STATES.has(item.state as ObjectiveItemState) ? (item.state as ObjectiveItemState) : "pending";
      let lifecycleState: ActionLifecycleState | undefined = VALID_LIFECYCLE_STATES.has(item.lifecycleState as ActionLifecycleState)
        ? (item.lifecycleState as ActionLifecycleState)
        : undefined;
      let reason = typeof item.reason === "string" ? item.reason : undefined;
      // An item that was mid-flight when VibeForge exited is no longer running.
      if (state === "running") {
        state = "blocked";
        lifecycleState = "blocked";
        reason = reason || "VibeForge restarted before this step finished.";
      }
      items.push({
        id: item.id,
        ...(typeof item.stepId === "string" ? { stepId: item.stepId } : {}),
        kind: item.kind,
        ...(typeof item.action === "string" ? { action: item.action } : {}),
        label: item.label,
        state,
        ...(lifecycleState ? { lifecycleState } : {}),
        ...(Array.isArray(item.dependsOn) ? { dependsOn: item.dependsOn.filter((d): d is string => typeof d === "string") } : {}),
        ...(typeof item.resourceId === "string" ? { resourceId: item.resourceId } : {}),
        ...(typeof item.verification === "string" ? { verification: item.verification } : {}),
        ...(typeof item.discrepancy === "string" && item.discrepancy ? { discrepancy: item.discrepancy } : {}),
        ...(reason ? { reason } : {}),
        ...(typeof item.needsHuman === "string" ? { needsHuman: item.needsHuman } : {}),
      });
    }
  }
  const savedStatus: ObjectiveStatus = VALID_OBJECTIVE_STATUSES.has(obj.status as ObjectiveStatus)
    ? (obj.status as ObjectiveStatus)
    : computeObjectiveStatus(items);
  const status =
    savedStatus === "running"
      ? computeObjectiveStatus(items)
      : savedStatus;
  const origin = obj.origin === "desktop" || obj.origin === "voice" || obj.origin === "phone" ? obj.origin : undefined;
  return {
    id: obj.id,
    threadId: obj.threadId,
    requestText: obj.requestText,
    ...(typeof obj.authorizedScope === "string" && obj.authorizedScope ? { authorizedScope: obj.authorizedScope } : {}),
    ...(typeof obj.continuationCount === "number" && Number.isFinite(obj.continuationCount) ? { continuationCount: obj.continuationCount } : {}),
    ...(origin ? { origin } : {}),
    createdAt: typeof obj.createdAt === "string" ? obj.createdAt : new Date().toISOString(),
    updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : new Date().toISOString(),
    status,
    items,
  };
}

export interface PostconditionDeps {
  core: ServiceCore;
  crew: CrewChannel;
  watch: WatchDesk;
  messages: MessageDesk;
  screens?: ReadonlyMap<string, string>;
  readScreen?: (ptyId: string) => string | null | undefined;
}

export interface StepPostconditionResult {
  state: ObjectiveItemState;
  lifecycleState?: ActionLifecycleState;
  resourceId?: string;
  verification?: string;
  discrepancy?: string;
  reason?: string;
  needsHuman?: string;
}

const CONVERSATION_LOCK_RE =
  /this conversation is open in another app|close it there and press r to continue here|conversation is (?:already )?locked|session is already (?:open|in use)|already in use by another process/i;

function stripAnsiForLock(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, " ");
}

function readRecentTranscriptTail(runDir: string | undefined): string | null {
  if (!runDir) return null;
  try {
    const file = path.join(runDir, "transcript.txt");
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0) return null;
    const len = Math.min(stat.size, 8192);
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      return buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function detectLockText(text: string | null | undefined): string | null {
  if (!text) return null;
  const cleaned = stripAnsiForLock(text).replace(/\s+/g, " ");
  const match = CONVERSATION_LOCK_RE.exec(cleaned);
  return match ? oneLine(match[0], 140) : null;
}

function collectLayoutPaneIds(node: LayoutNode | null | undefined, out = new Set<string>()): Set<string> {
  if (!node) return out;
  if (node.kind === "pane") {
    out.add(node.id);
    return out;
  }
  collectLayoutPaneIds(node.a, out);
  collectLayoutPaneIds(node.b, out);
  return out;
}

const WATCH_EXTRA_SET: ReadonlySet<string> = new Set<string>(WATCH_EXTRAS);
const WATCH_EXTRA_ALIASES: Record<string, WatchExtra | "all" | "none"> = {
  prompts: "prompts",
  prompt: "prompts",
  replies: "prompts",
  approvals: "prompts",
  terminal: "prompts",
  merge: "merge",
  merges: "merge",
  apply: "merge",
  push: "push",
  pushes: "push",
  discard: "discard",
  delete: "discard",
  stop: "discard",
  start: "start",
  starts: "start",
  launch: "start",
  all: "all",
  everything: "all",
  true: "all",
  none: "none",
  false: "none",
};

function parseRequestedWatchAllow(options: string | undefined): { kind: "unset" } | { kind: "ok"; allowed: WatchExtra[] } | { kind: "invalid"; unknown: string[] } {
  const raw = (options ?? "").trim();
  if (!raw) return { kind: "unset" };
  let valueText: string | null = null;
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const candidate = parsed.allow ?? parsed.allowed ?? parsed.permissions;
      if (Array.isArray(candidate)) {
        valueText = candidate.map((v) => String(v)).join(",");
      } else if (typeof candidate === "string" || typeof candidate === "boolean") {
        valueText = String(candidate);
      } else if (candidate && typeof candidate === "object") {
        const enabled = Object.entries(candidate as Record<string, unknown>)
          .filter(([, v]) => Boolean(v))
          .map(([k]) => k);
        valueText = enabled.length ? enabled.join(",") : "none";
      }
    } catch {
      /* fall through to key=value parsing */
    }
  }
  if (valueText === null) {
    const match = /\b(?:allow(?:ed)?|permissions?)["']?\s*[=:]\s*([^;}\]]*)/i.exec(raw);
    if (!match) return { kind: "unset" };
    valueText = match[1].trim();
  }
  const tokens = valueText
    .replace(/^["'[\s]+|["'\]\s]+$/g, "")
    .split(/[\s,|]+/)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => Boolean(t) && !t.includes("="));
  if (!tokens.length) return { kind: "ok", allowed: [] };
  const unknown: string[] = [];
  const chosen = new Set<WatchExtra>();
  for (const tok of tokens) {
    if ( tok === "wait" ) continue; // Watch always waits/looks by baseline design.
    const mapped = WATCH_EXTRA_ALIASES[tok] ?? (WATCH_EXTRA_SET.has(tok) ? (tok as WatchExtra) : undefined);
    if (!mapped) {
      unknown.push(tok);
    } else if (mapped === "all") {
      for (const extra of WATCH_EXTRAS) chosen.add(extra);
    } else if (mapped === "none") {
      chosen.clear();
    } else {
      chosen.add(mapped);
    }
  }
  if (unknown.length) return { kind: "invalid", unknown };
  return { kind: "ok", allowed: WATCH_EXTRAS.filter((e) => chosen.has(e)) };
}

function normalizeModelComparable(model: string | undefined): string {
  return (model ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
}

function verifyLiveSessionPostcondition(
  deps: PostconditionDeps,
  step: OrchestratorStep,
  ptyId: string | null | undefined,
): StepPostconditionResult {
  const { core, crew, messages } = deps;
  const session = ptyId ? core.live.get(ptyId) : undefined;
  if (!ptyId || !session || !core.isLive(ptyId)) {
    return {
      state: "failed",
      lifecycleState: "failed",
      reason: step.error || "Session is not running after launch.",
    };
  }
  const run = session.runId ? core.store.getRun(session.runId) : null;
  const screenText = deps.screens?.get(ptyId) ?? deps.readScreen?.(ptyId) ?? readRecentTranscriptTail(run?.dir);
  const doingState = messages.doing(ptyId) as ({ doing?: string; prompt?: string | null; screen?: string } | null);
  const lockDetail =
    session.conversationLock ||
    detectLockText(screenText) ||
    detectLockText(doingState?.screen) ||
    detectLockText(doingState?.prompt) ||
    detectLockText(step.result);
  if (lockDetail) {
    return {
      state: "blocked",
      lifecycleState: "blocked",
      resourceId: ptyId,
      discrepancy: `Blocked by CLI conversation lock (${lockDetail}).`,
      reason: `Session hit a conversation lock: ${lockDetail}.`,
      needsHuman: "That CLI thread is already open in another pane or process; resume a dedicated session instead.",
    };
  }

  // Verify requested model/effort launch config when populated on live session or saved run metadata.
  const opts = session.launchOptions ?? run?.launchOptions;
  if (step.model && opts?.model && normalizeModelComparable(step.model) !== normalizeModelComparable(opts.model)) {
    return {
      state: "failed",
      lifecycleState: "failed",
      resourceId: ptyId,
      discrepancy: `Requested model "${step.model}", but session launched with "${opts.model}".`,
      reason: `Session launched with model "${opts.model}" instead of requested "${step.model}".`,
    };
  }
  if (step.effort && opts?.effort && step.effort.trim().toLowerCase() !== opts.effort.trim().toLowerCase()) {
    return {
      state: "failed",
      lifecycleState: "failed",
      resourceId: ptyId,
      discrepancy: `Requested effort "${step.effort}", but session launched with "${opts.effort}".`,
      reason: `Session launched with effort "${opts.effort}" instead of requested "${step.effort}".`,
    };
  }

  const handle = messages.list().find((c) => c.ptyId === ptyId)?.handle;
  const detailBits = [
    handle || ptyId,
    session.runId ? `run ${session.runId}` : "",
    opts?.model || "",
    opts?.effort || "",
    opts?.swarm ? "swarm" : "",
  ].filter(Boolean);

  // Check backend-vs-UI panel attachment for Code-mode non-chat/non-task sessions.
  const isCodePanelSession = !session.chatId && !session.taskId && (session.origin === "code" || session.origin === null);
  const wsId = session.workspaceId || step.openedWorkspaceId || step.workspaceId || null;
  if (isCodePanelSession) {
    const layout = wsId ? core.store.readLayout(wsId) : null;
    const paneIds = collectLayoutPaneIds(layout);
    const missingPlacementFlag = !session.orchestrated && !session.placeInCode && !session.paneId && !session.continuedFrom;
    const stalePaneId = Boolean(session.paneId && layout && !paneIds.has(session.paneId));
    if (missingPlacementFlag || stalePaneId) {
      const discrepancy = stalePaneId
        ? `Session is running in background, but panel "${session.paneId}" is missing from the workspace layout.`
        : "Session launched in background, but no workspace panel is attached to display it.";
      return {
        state: "launched",
        lifecycleState: "launched",
        resourceId: ptyId,
        discrepancy,
        verification: `Launched in background (${detailBits.join(", ")}); workspace panel is not attached yet.`,
        reason: discrepancy,
      };
    }
  }

  const wantsAuto = Boolean(step.autoReply === true || parseOptions(step.options).bool("autoReply") === true);
  const crewStatus = crew.statusOf(ptyId);
  if (wantsAuto && crewStatus.auto) {
    detailBits.push("auto-reply on");
  }

  if (doingState?.doing === "needsYou") {
    const promptNote = doingState.prompt ? `: "${oneLine(doingState.prompt, 100)}"` : "";
    return {
      state: "waiting",
      lifecycleState: "waiting",
      resourceId: ptyId,
      verification: `Attached and waiting on terminal prompt (${detailBits.join(", ")})${promptNote}.`,
      ...(doingState.prompt ? { needsHuman: `Answer the terminal prompt${promptNote} or enable Watch prompt permission.` } : {}),
    };
  }

  const lifecycleState: ActionLifecycleState = session.working === false && !step.prompt?.trim() ? "attached" : "working";
  if (wantsAuto && !crewStatus.auto) {
    return {
      state: "started",
      lifecycleState,
      resourceId: ptyId,
      verification: `Started and working (${detailBits.join(", ")}); Auto-reply could not be enabled.`,
      reason: step.result || "Auto-reply did not activate on the launched session.",
      needsHuman: "Check Settings → Viby / Agent Talk if you want Auto-reply on this session.",
    };
  }
  return {
    state: "started",
    lifecycleState,
    resourceId: ptyId,
    verification: `Started and working (${detailBits.join(", ")}).`,
  };
}

function formatWatchTime(untilMs: number): string {
  const date = new Date(untilMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/**
 * Authoritative live-state postcondition verification run immediately after a step reports success.
 * Checks Store / core.live / CrewChannel / WatchDesk / MessageDesk rather than trusting planner text.
 */
export function verifyStepPostcondition(deps: PostconditionDeps, step: OrchestratorStep): StepPostconditionResult {
  const { core, crew, watch } = deps;

  if (step.kind === "start" || step.kind === "adopt") {
    return verifyLiveSessionPostcondition(deps, step, step.ptyId);
  }

  if (step.kind === "run") {
    const act = normalizeRunAction(step.action);
    if (act === "continue") {
      const ptyId =
        step.ptyId ||
        (step.target
          ? [...core.live.values()].find((s) => s.continuedFrom === step.target || s.runId === step.target)?.ptyId ?? null
          : null);
      return verifyLiveSessionPostcondition(deps, step, ptyId);
    }
    if (act === "stop") {
      const targetId = step.ptyId || step.target;
      const liveSession = targetId
        ? (core.live.get(targetId) ?? [...core.live.values()].find((s) => s.runId === targetId))
        : undefined;
      if (liveSession && core.isLive(liveSession.ptyId)) {
        const run = liveSession.runId ? core.store.getRun(liveSession.runId) : null;
        if (!run?.stopRequested) {
          return { state: "failed", lifecycleState: "failed", reason: "Run is still active after stop." };
        }
        return {
          state: "verified",
          lifecycleState: "accepted",
          resourceId: step.target || liveSession.ptyId,
          verification: step.result || "Stop signal sent; waiting for session to exit.",
        };
      }
      return { state: "verified", lifecycleState: "completed", resourceId: step.target || undefined, verification: step.result || describeStepBrief(step) };
    }
  }

  if (step.kind === "stop") {
    const targets = step.agents?.length ? step.agents : step.target ? [step.target] : [];
    const stillUnstopped: string[] = [];
    let anyStoppingInFlight = false;
    for (const id of targets) {
      const liveSession = core.live.get(id) ?? [...core.live.values()].find((s) => s.runId === id);
      if (liveSession && core.isLive(liveSession.ptyId)) {
        const run = liveSession.runId ? core.store.getRun(liveSession.runId) : core.store.getRun(id);
        if (run?.stopRequested) {
          anyStoppingInFlight = true;
        } else {
          stillUnstopped.push(id);
        }
      }
    }
    if (stillUnstopped.length > 0) {
      return {
        state: "failed",
        lifecycleState: "failed",
        reason: `${stillUnstopped.length} targeted session${stillUnstopped.length === 1 ? " is" : "s are"} still running after stop.`,
      };
    }
    if (parseOptions(step.options).bool("closePane") === true && step.workspaceId) {
      const paneIdOpt = parseOptions(step.options).str("paneId");
      const paneIds = collectLayoutPaneIds(core.store.readLayout(step.workspaceId));
      if (paneIdOpt && paneIds.has(paneIdOpt)) {
        const discrepancy = "Session stopped, but its panel is still open in the workspace layout.";
        return {
          state: "blocked",
          lifecycleState: "blocked",
          discrepancy,
          reason: discrepancy,
        };
      }
    }
    return {
      state: "verified",
      lifecycleState: anyStoppingInFlight ? "accepted" : "completed",
      resourceId: targets[0] || undefined,
      verification: step.result || describeStepBrief(step),
    };
  }

  if (step.kind === "workbench") {
    const act = (step.action ?? "").trim().toLowerCase();
    if (/^continue[- ]?cutoff$/.test(act)) {
      if (/no cut-?off sessions/i.test(step.result ?? "")) {
        return {
          state: "verified",
          lifecycleState: "completed",
          verification: step.result || "No cut-off sessions needed resuming.",
        };
      }
      const wsId = step.workspaceId || null;
      const liveInScope = core
        .listLive()
        .filter((s) => isCodingCli(s) && (!wsId || s.workspaceId === wsId));
      if (!liveInScope.length) {
        return {
          state: "failed",
          lifecycleState: "failed",
          reason: step.error || "No resumed coding CLI sessions are live after continue-cutoff.",
        };
      }
      const results = liveInScope.map((s) => verifyLiveSessionPostcondition(deps, step, s.ptyId));
      const blocked = results.find((r) => r.lifecycleState === "blocked");
      if (blocked) return blocked;
      const failed = results.find((r) => r.lifecycleState === "failed");
      if (failed) return failed;
      const unattached = results.filter((r) => r.lifecycleState === "launched");
      if (unattached.length > 0) {
        const discrepancy = `${unattached.length} of ${results.length} resumed session${results.length === 1 ? "" : "s"} launched in background without an attached workspace panel.`;
        return {
          state: "launched",
          lifecycleState: "launched",
          resourceId: liveInScope.map((s) => s.ptyId).join(","),
          discrepancy,
          verification: discrepancy,
          reason: discrepancy,
        };
      }
      const waiting = results.filter((r) => r.lifecycleState === "waiting");
      if (waiting.length > 0) {
        return {
          state: "waiting",
          lifecycleState: "waiting",
          resourceId: liveInScope.map((s) => s.ptyId).join(","),
          verification: `Restored ${results.length} session${results.length === 1 ? "" : "s"} (${waiting.length} waiting on terminal prompt).`,
        };
      }
      return {
        state: "started",
        lifecycleState: "working",
        resourceId: liveInScope.map((s) => s.ptyId).join(","),
        verification: `Restored and attached ${results.length} session${results.length === 1 ? "" : "s"}.`,
      };
    }
    if (/^close[- ]?panes?$/.test(act)) {
      const opts = parseOptions(step.options);
      const paneId = opts.str("paneId") || (step.target?.startsWith("pane") ? step.target : "");
      if (step.workspaceId && paneId) {
        const paneIds = collectLayoutPaneIds(core.store.readLayout(step.workspaceId));
        if (paneIds.has(paneId)) {
          return {
            state: "failed",
            lifecycleState: "failed",
            discrepancy: `Panel "${paneId}" is still present in workspace layout after close.`,
            reason: "Target panel is still open in workspace layout.",
          };
        }
      }
      return {
        state: "verified",
        lifecycleState: "completed",
        resourceId: step.workspaceId || step.target || undefined,
        verification: step.result || describeStepBrief(step),
      };
    }
  }

  if (step.kind === "workspace") {
    const act = normalizeWorkspaceAction(step.action);
    if (!act || act === "create") {
      const wsId = step.openedWorkspaceId || step.workspaceId;
      const ws = wsId ? core.workspaceById(wsId) : null;
      if (!ws) {
        return { state: "failed", lifecycleState: "failed", reason: "Workspace was not found in store after creation." };
      }
      const hasGit = fs.existsSync(path.join(ws.path, ".git"));
      return {
        state: "verified",
        lifecycleState: "completed",
        resourceId: ws.id,
        verification: `Workspace "${ws.name}" verified${step.git ? (hasGit ? " (git initialized)" : " (folder exists)") : ""}.`,
      };
    }
    if (act === "remove") {
      const stillThere = step.workspaceId ? core.workspaceById(step.workspaceId) : null;
      if (stillThere) {
        return { state: "failed", lifecycleState: "failed", reason: `Workspace "${stillThere.name}" is still registered after remove.` };
      }
      return {
        state: "verified",
        lifecycleState: "completed",
        resourceId: step.workspaceId || undefined,
        verification: step.result || "Workspace removed.",
      };
    }
    if (act === "rename") {
      const ws = step.workspaceId ? core.workspaceById(step.workspaceId) : null;
      if (!ws) return { state: "failed", lifecycleState: "failed", reason: "Workspace not found after rename." };
      return { state: "verified", lifecycleState: "completed", resourceId: ws.id, verification: `Workspace renamed to "${ws.name}".` };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.openedWorkspaceId || step.workspaceId || undefined,
      verification: step.result || "Workspace updated.",
    };
  }

  if (step.kind === "skill") {
    const act = normalizeSkillAction(step.action, Boolean(step.target));
    if (act === "delete") {
      if (step.target && core.store.getSkill(step.target)) {
        return { state: "failed", lifecycleState: "failed", reason: "Skill still exists after deletion." };
      }
      return { state: "verified", lifecycleState: "completed", resourceId: step.target || undefined, verification: "Skill deleted." };
    }
    const skill =
      (step.target ? core.store.getSkill(step.target) : null) ??
      core.store.listSkills().find((s) => s.name.toLowerCase() === (step.name ?? "").trim().toLowerCase()) ??
      null;
    if (!skill) {
      return { state: "failed", lifecycleState: "failed", reason: "Skill was not found in store after saving." };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: skill.id,
      verification: `Skill "${skill.name}" verified.`,
    };
  }

  if (step.kind === "agent") {
    const act = normalizeAgentAction(step.action, Boolean(step.target));
    if (act === "delete") {
      if (step.target && core.store.getAgent(step.target)) {
        return { state: "failed", lifecycleState: "failed", reason: "Agent still exists after deletion." };
      }
      return { state: "verified", lifecycleState: "completed", resourceId: step.target || undefined, verification: "Agent deleted." };
    }
    if (!act || act === "create" || act === "edit") {
      const id = step.agentId || step.target;
      const agent =
        (id ? core.store.getAgent(id) : null) ??
        core.store.listAgents().find((a) => a.name.toLowerCase() === (step.name ?? "").trim().toLowerCase()) ??
        null;
      if (!agent) {
        return { state: "failed", lifecycleState: "failed", reason: "Agent was not found in store after saving." };
      }
      return {
        state: "verified",
        lifecycleState: "completed",
        resourceId: agent.id,
        verification: `Agent "${agent.name}" verified (${agent.skills.length} skill${agent.skills.length === 1 ? "" : "s"}).`,
      };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.agentId || step.target || undefined,
      verification: step.result || "Agent updated.",
    };
  }

  if (step.kind === "talk") {
    const norm = (step.action ?? "").toLowerCase().replace(/[^a-z]+/g, "");
    if (norm === "autoreply" || norm === "stopautoreply") {
      const wantAuto = norm === "autoreply";
      let targets: string[] = [];
      if (step.agents?.length) {
        targets = step.agents.filter((id) => Boolean(id) && !id.startsWith(PLANNED_PREFIX));
      } else if (step.target && step.target !== "all" && !step.target.startsWith(PLANNED_PREFIX)) {
        targets = [step.target];
      } else if (step.workspaceId && !step.workspaceId.startsWith(PLANNED_PREFIX)) {
        targets = core.listLive().filter((s) => isCodingCli(s) && s.workspaceId === step.workspaceId).map((s) => s.ptyId);
      } else {
        targets = core.listLive().filter(isCodingCli).map((s) => s.ptyId);
      }
      if (!targets.length) {
        if (wantAuto || (step.target && step.target !== "all")) {
          return {
            state: "failed",
            lifecycleState: "failed",
            reason: "No matching live CLI sessions were running to enable Auto-reply.",
          };
        }
        return {
          state: "verified",
          lifecycleState: "completed",
          verification: "No live sessions needed Auto-reply paused.",
        };
      }
      const liveTargets = targets.filter((id) => core.isLive(id));
      if (!liveTargets.length && wantAuto) {
        return {
          state: "failed",
          lifecycleState: "failed",
          reason: "Target session is not currently running.",
        };
      }
      const verifiedIds = targets.filter((id) => crew.statusOf(id).auto === wantAuto);
      if (verifiedIds.length === targets.length) {
        return {
          state: "verified",
          lifecycleState: "completed",
          resourceId: verifiedIds.join(","),
          verification:
            step.result ||
            `Auto-reply ${wantAuto ? "enabled" : "paused"} on ${verifiedIds.length}/${targets.length} session${targets.length === 1 ? "" : "s"}.`,
        };
      }
      if (verifiedIds.length > 0) {
        return {
          state: "blocked",
          lifecycleState: "blocked",
          resourceId: verifiedIds.join(","),
          verification: `Auto-reply ${wantAuto ? "enabled" : "paused"} on ${verifiedIds.length}/${targets.length} sessions.`,
          reason: step.result || `${targets.length - verifiedIds.length} session(s) could not be updated.`,
          needsHuman: "Check stopped or exited sessions if they also need Auto-reply.",
        };
      }
      return {
        state: "failed",
        lifecycleState: "failed",
        reason: step.error || step.result || `Auto-reply could not be verified ${wantAuto ? "on" : "off"}.`,
      };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.target || undefined,
      verification: step.result || "Talk action completed.",
    };
  }

  if (step.kind === "watch") {
    const act = normalizeWatchAction(step.action, false);
    const activeWatch = watch.current();
    if (act === "stop") {
      if (activeWatch) {
        return { state: "failed", lifecycleState: "failed", reason: "Watch is still active after stop." };
      }
      return { state: "verified", lifecycleState: "completed", verification: "Watch stopped." };
    }
    if (!activeWatch) {
      return { state: "failed", lifecycleState: "failed", reason: "Watch is not active after step completed." };
    }
    const parsedAllow = parseRequestedWatchAllow(step.options);
    if (parsedAllow.kind === "invalid") {
      return {
        state: "failed",
        lifecycleState: "failed",
        resourceId: activeWatch.id,
        reason: `Unknown Watch permission(s): ${parsedAllow.unknown.join(", ")}.`,
      };
    }
    if (parsedAllow.kind === "ok") {
      const activeSet = new Set(activeWatch.allowed);
      const missingPerms = parsedAllow.allowed.filter((p) => !activeSet.has(p));
      const extraPerms = (act === "start" || act === "change")
        ? activeWatch.allowed.filter((p) => !parsedAllow.allowed.includes(p))
        : [];
      if (missingPerms.length > 0 || extraPerms.length > 0) {
        const discrepancy = missingPerms.length > 0
          ? `Requested Watch permission(s) remained OFF: ${missingPerms.join(", ")} (active: ${activeWatch.allowed.join(", ") || "none"}).`
          : `Watch enabled unrequested permission(s): ${extraPerms.join(", ")}.`;
        return {
          state: "failed",
          lifecycleState: "failed",
          resourceId: activeWatch.id,
          discrepancy,
          reason: discrepancy,
        };
      }
    }
    if ((act === "start" || act === "change") && step.prompt?.trim() && activeWatch.goal.trim() !== step.prompt.trim()) {
      const discrepancy = `Watch goal is "${oneLine(activeWatch.goal, 80)}" instead of requested "${oneLine(step.prompt, 80)}".`;
      return {
        state: "failed",
        lifecycleState: "failed",
        resourceId: activeWatch.id,
        discrepancy,
        reason: discrepancy,
      };
    }
    const coveredPtys = new Set(activeWatch.watched.map((w) => w.ptyId).filter((id): id is string => Boolean(id)));
    const requested = (step.agents ?? []).filter((id) => Boolean(id) && !id.startsWith(PLANNED_PREFIX));
    const missing = requested.filter((id) => !coveredPtys.has(id));
    const untilText = formatWatchTime(activeWatch.until);
    const permSuffix = activeWatch.allowed.length ? ` (allowed: ${activeWatch.allowed.join(", ")})` : "";
    if (missing.length > 0) {
      return {
        state: "blocked",
        lifecycleState: "blocked",
        resourceId: activeWatch.id,
        verification: `Watch active over ${activeWatch.watched.length} session(s) until ${untilText}${permSuffix}.`,
        reason: `${missing.length} requested session(s) are not covered by Watch.`,
      };
    }
    if (activeWatch.watched.length === 0) {
      return {
        state: "verified",
        lifecycleState: "completed",
        resourceId: activeWatch.id,
        verification: `Watch active until ${untilText} (0 watched sessions currently running)${permSuffix}.`,
      };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: activeWatch.id,
      verification: `Watch active over ${activeWatch.watched.length} session${activeWatch.watched.length === 1 ? "" : "s"} until ${untilText}${permSuffix}.`,
    };
  }

  if (step.kind === "tell") {
    if (!core.isLive(step.target)) {
      return { state: "failed", lifecycleState: "failed", reason: "Target CLI is no longer running." };
    }
    const queued =
      tellsWhenFree(step) ||
      /\b(?:goes in|queued|when free|waiting in line)\b/i.test(step.result ?? "");
    if (queued) {
      return {
        state: "accepted",
        lifecycleState: "accepted",
        resourceId: step.target,
        verification: step.result || `Queued message for ${step.asked || "CLI"} when free.`,
      };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.target,
      verification: step.result || describeStepBrief(step),
    };
  }

  if (step.kind === "settings") {
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.target || undefined,
      verification: step.result || "Settings updated.",
    };
  }

  if (step.kind === "task") {
    const act = normalizeTaskStepAction(step.action, Boolean(step.target), false);
    if (act === "run" || act === "create-run" || act === "run-now" || act === "continue") {
      const isQueued = !step.ptyId || /\b(?:queued|waiting (?:for|behind|in line))\b/i.test(step.result ?? "");
      if (isQueued) {
        return {
          state: "waiting",
          lifecycleState: "waiting",
          resourceId: step.taskId || step.target || undefined,
          verification: step.result || "Task queued and waiting for folder turn.",
        };
      }
      if (step.ptyId && !core.isLive(step.ptyId)) {
        const run = step.runId ? core.store.getRun(step.runId) : null;
        if (run?.status === "failed") {
          return { state: "failed", lifecycleState: "failed", reason: run.error || "Task run failed immediately." };
        }
      }
      return {
        state: "started",
        lifecycleState: "working",
        resourceId: step.ptyId || step.target || undefined,
        verification: step.result || "Task started and working.",
      };
    }
    if (act === "delete") {
      if (step.target && core.store.getTask(step.target)) {
        return { state: "failed", lifecycleState: "failed", reason: "Task still exists after deletion." };
      }
      return { state: "verified", lifecycleState: "completed", resourceId: step.target || undefined, verification: "Task deleted." };
    }
    if (act === "create" || act === "edit") {
      const id = step.taskId || step.target;
      const task =
        (id ? core.store.getTask(id) : null) ??
        core.store.listTasks().find((t) => t.title.toLowerCase() === (step.name || step.asked || "").trim().toLowerCase()) ??
        null;
      if (!task && id && !id.startsWith(PLANNED_PREFIX)) {
        return { state: "failed", lifecycleState: "failed", reason: "Task was not found in store after saving." };
      }
      return {
        state: "verified",
        lifecycleState: "completed",
        resourceId: task?.id || id || undefined,
        verification: step.result || (task ? `Task "${task.title}" verified.` : "Task updated."),
      };
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.target || undefined,
      verification: step.result || "Task updated.",
    };
  }

  if (step.kind === "routine") {
    const act = normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), false);
    if (act === "run") {
      const isQueued = !step.ptyId || /\b(?:queued|waiting (?:for|behind|in line))\b/i.test(step.result ?? "");
      if (isQueued) {
        return {
          state: "waiting",
          lifecycleState: "waiting",
          resourceId: step.target || undefined,
          verification: step.result || "Routine run queued and waiting for folder turn.",
        };
      }
      return {
        state: "started",
        lifecycleState: "working",
        resourceId: step.ptyId || step.target || undefined,
        verification: step.result || "Routine run started and working.",
      };
    }
    if (act === "delete") {
      if (step.target && core.store.getRoutine(step.target)) {
        return { state: "failed", lifecycleState: "failed", reason: "Routine still exists after deletion." };
      }
      return { state: "verified", lifecycleState: "completed", resourceId: step.target || undefined, verification: "Routine deleted." };
    }
    if (act === "enable" || act === "disable") {
      const routine = step.target ? core.store.getRoutine(step.target) : null;
      if (routine && routine.enabled !== (act === "enable")) {
        return {
          state: "failed",
          lifecycleState: "failed",
          reason: `Routine "${routine.name}" remained ${routine.enabled ? "enabled" : "disabled"}.`,
        };
      }
    }
    return {
      state: "verified",
      lifecycleState: "completed",
      resourceId: step.target || undefined,
      verification: step.result || "Routine updated.",
    };
  }

  if (step.kind === "command" && parseOptions(step.options).bool("background")) {
    return {
      state: "started",
      lifecycleState: "working",
      resourceId: step.target || undefined,
      verification: step.result || "Background command started.",
    };
  }

  return {
    state: "verified",
    lifecycleState: "completed",
    resourceId: step.ptyId || step.openedWorkspaceId || step.target || step.workspaceId || undefined,
    verification: step.kind === "memory" ? describeStepBrief(step) : (step.result || describeStepBrief(step)),
  };
}

/** Normalized natural key for idempotent create/start/recovery deduplication across retries/resumes. */
function idempotencyKey(step: OrchestratorStep): string | null {
  const norm = (s: string | undefined) => (s ?? "").trim().toLowerCase();
  if (step.kind === "workspace") {
    const act = normalizeWorkspaceAction(step.action);
    if (!act || act === "create") {
      const folder = norm(step.folder);
      const name = norm(step.name);
      return folder || name ? `workspace:create:${folder || name}` : null;
    }
    return null;
  }
  if (step.kind === "skill") {
    const act = normalizeSkillAction(step.action, Boolean(step.target));
    if (act === "create" && norm(step.name)) return `skill:create:${norm(step.name)}`;
    return null;
  }
  if (step.kind === "agent") {
    const act = normalizeAgentAction(step.action, Boolean(step.target));
    if (act === "create" && norm(step.name)) return `agent:create:${norm(step.name)}`;
    return null;
  }
  if (step.kind === "task") {
    const act = normalizeTaskStepAction(step.action, Boolean(step.target), false);
    if (act === "create" && norm(step.name || step.asked)) return `task:create:${norm(step.name || step.asked)}`;
    return null;
  }
  if (step.kind === "routine") {
    const act = normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), false);
    if (act === "create" && norm(step.name || step.asked)) return `routine:create:${norm(step.name || step.asked)}`;
    return null;
  }
  if (step.kind === "start") {
    return `start:${norm(step.workspaceId)}:${norm(step.agentId)}:${norm(step.engineId)}:${norm(step.branch)}:${norm(step.model)}:${norm(step.effort)}:${norm(oneLine(step.prompt, 160))}`;
  }
  if (step.kind === "run" && normalizeRunAction(step.action) === "continue" && norm(step.target)) {
    return `run:continue:${norm(step.target)}`;
  }
  if (step.kind === "workbench" && /^continue[- ]?cutoff$/i.test(norm(step.action))) {
    return `workbench:continue-cutoff:${norm(step.workspaceId || "all")}`;
  }
  if (step.kind === "stop" && norm(step.target)) {
    return `stop:${norm(step.target)}`;
  }
  if (step.kind === "watch") {
    const act = normalizeWatchAction(step.action, false);
    if (act === "start" || act === "change") {
      return `watch:${act}:${norm(step.options)}:${norm(step.prompt)}`;
    }
  }
  if (step.kind === "talk") {
    const act = normalizeTalkAction(step.action);
    if (act === "auto-reply" || act === "stop-auto-reply") {
      return `talk:${act}:${norm(step.workspaceId)}:${norm(step.target)}:${(step.agents ?? []).map(norm).sort().join(",")}`;
    }
  }
  return null;
}

/** Check whether a previously recorded resource still exists live so an idempotent skip is genuinely safe. */
export function resourceStillLive(deps: PostconditionDeps, item: ObjectiveItem): boolean {
  if (item.discrepancy) return false;
  if (item.kind === "stop") {
    return item.resourceId ? !deps.core.isLive(item.resourceId) : false;
  }
  if (item.kind === "watch") {
    const cur = deps.watch.current();
    return Boolean(cur && (!item.resourceId || cur.id === item.resourceId));
  }
  if (!item.resourceId) return false;
  if (item.kind === "workspace") return Boolean(deps.core.workspaceById(item.resourceId));
  if (item.kind === "skill") return Boolean(deps.core.store.getSkill(item.resourceId));
  if (item.kind === "agent") return Boolean(deps.core.store.getAgent(item.resourceId));
  if (item.kind === "task") return Boolean(deps.core.store.getTask(item.resourceId));
  if (item.kind === "routine") return Boolean(deps.core.store.getRoutine(item.resourceId));
  if (item.kind === "start" || item.kind === "adopt" || item.kind === "run") {
    return item.resourceId.split(",").filter(Boolean).every((id) => deps.core.isLive(id) && !deps.core.live.get(id)?.conversationLock);
  }
  if (item.kind === "workbench" || item.kind === "talk") {
    const ids = item.resourceId.split(",").filter(Boolean);
    return ids.length > 0 && ids.every((id) => deps.core.isLive(id));
  }
  return false;
}

function itemLabel(step: OrchestratorStep): string {
  const brief = describeStepBrief(step);
  return brief ? `${brief[0].toUpperCase()}${brief.slice(1)}` : step.kind;
}

/**
 * Pure state-transition helpers managing a `VibyObjective` across multi-round planning,
 * Go-gated plans, post-Go continuations, partial failures, and idempotent resumes.
 */
export class ObjectiveTracker {
  /** Create a new durable objective for a user request. */
  static create(input: {
    threadId: string;
    requestText: string;
    authorizedScope?: string;
    origin?: "desktop" | "voice" | "phone";
    now: string;
    steps?: readonly OrchestratorStep[];
  }): VibyObjective {
    const obj: VibyObjective = {
      id: `obj-${randomUUID().slice(0, 12)}`,
      threadId: input.threadId,
      requestText: oneLine(input.requestText, 500),
      ...(input.authorizedScope ? { authorizedScope: oneLine(input.authorizedScope, 2400) } : {}),
      ...(input.origin ? { origin: input.origin } : {}),
      createdAt: input.now,
      updatedAt: input.now,
      status: "running",
      items: [],
    };
    if (input.steps?.length) {
      ObjectiveTracker.syncPlannedSteps(obj, input.steps, input.now);
    }
    return obj;
  }

  /**
   * Merge newly planned steps into the objective without losing earlier verified/started items.
   * Updates existing items matched by `stepId` and appends new tracked items.
   */
  static syncPlannedSteps(objective: VibyObjective, steps: readonly OrchestratorStep[], now: string): void {
    for (const step of steps) {
      if (!isTrackedObjectiveStep(step, steps)) continue;
      const existing = objective.items.find((item) => item.stepId === step.id);
      const dependsOn = extractStepDependencies(step);
      if (existing) {
        existing.label = itemLabel(step);
        if (step.action) existing.action = step.action;
        if (dependsOn.length) existing.dependsOn = dependsOn;
        continue;
      }
      const state: ObjectiveItemState =
        step.state === "running"
          ? "running"
          : step.state === "failed"
            ? "failed"
            : step.state === "skipped"
              ? "skipped"
              : step.state === "done"
                ? (isAsyncLaunchStep(step) ? "started" : "verified")
                : "pending";
      const lifecycleState: ActionLifecycleState | undefined =
        step.state === "failed"
          ? "failed"
          : step.state === "skipped"
            ? "skipped"
            : step.state === "done"
              ? (isAsyncLaunchStep(step) ? "working" : "completed")
              : step.state === "planned"
                ? "planned"
                : undefined;
      objective.items.push({
        id: `oi-${step.id}`,
        stepId: step.id,
        kind: step.kind,
        ...(step.action ? { action: step.action } : {}),
        label: itemLabel(step),
        state,
        ...(lifecycleState ? { lifecycleState } : {}),
        ...(dependsOn.length ? { dependsOn } : {}),
        ...(step.error ? { reason: step.error } : {}),
      });
    }
    objective.updatedAt = now;
  }

  private static ensureItem(objective: VibyObjective, step: OrchestratorStep): ObjectiveItem {
    const existing = objective.items.find((item) => item.stepId === step.id);
    if (existing) {
      existing.label = itemLabel(step);
      return existing;
    }
    const dependsOn = extractStepDependencies(step);
    const created: ObjectiveItem = {
      id: `oi-${step.id}`,
      stepId: step.id,
      kind: step.kind,
      ...(step.action ? { action: step.action } : {}),
      label: itemLabel(step),
      state: "pending",
      ...(dependsOn.length ? { dependsOn } : {}),
    };
    objective.items.push(created);
    return created;
  }

  /**
   * Look up an already-completed item in `objective` that authoritatively satisfies `step`, so
   * retrying or resuming a partially failed objective does not duplicate workspaces, agents,
   * skills, or already-running sessions. Never collapses distinct sibling `start` steps within
   * the same plan wave (`siblingStepIds`).
   */
  static findDuplicateCompleted(
    objective: VibyObjective | null | undefined,
    step: OrchestratorStep,
    deps: PostconditionDeps,
    siblingStepIds?: ReadonlySet<string>,
  ): ObjectiveItem | null {
    if (!objective) return null;
    const isSatisfied = (item: ObjectiveItem) => {
      if (item.discrepancy) return false;
      const lc = resolveItemLifecycleState(item);
      return lc === "completed" || lc === "working" || lc === "attached";
    };
    // Exact step id already verified/started.
    const sameId = objective.items.find(
      (item) => item.stepId === step.id && isSatisfied(item) && resourceStillLive(deps, item),
    );
    if (sameId) return sameId;

    const targetKey = idempotencyKey(step);
    if (!targetKey) return null;
    for (const item of objective.items) {
      if (!isSatisfied(item)) continue;
      if (!resourceStillLive(deps, item)) continue;
      // Two distinct `start` steps in the SAME batch (e.g. launching 2 identical agents intentionally)
      // must NEVER collapse into one another!
      if (step.kind === "start" && item.stepId && siblingStepIds?.has(item.stepId)) continue;
      if (item.kind !== step.kind) continue;
      if (step.kind === "workspace" && item.resourceId) {
        const ws = deps.core.workspaceById(item.resourceId);
        if (
          ws &&
          ((step.name && ws.name.toLowerCase() === step.name.trim().toLowerCase()) ||
            (step.folder && path.resolve(ws.path) === path.resolve(expandHome(step.folder))))
        ) {
          return item;
        }
      } else if (step.kind === "skill" && item.resourceId) {
        const sk = deps.core.store.getSkill(item.resourceId);
        if (sk && step.name && sk.name.toLowerCase() === step.name.trim().toLowerCase()) return item;
      } else if (step.kind === "agent" && item.resourceId) {
        const ag = deps.core.store.getAgent(item.resourceId);
        if (ag && step.name && ag.name.toLowerCase() === step.name.trim().toLowerCase()) return item;
      } else if (step.kind === "task" && item.resourceId) {
        const tk = deps.core.store.getTask(item.resourceId);
        if (tk && (step.name || step.asked) && tk.title.toLowerCase() === (step.name || step.asked || "").trim().toLowerCase()) return item;
      } else if (step.kind === "routine" && item.resourceId) {
        const rt = deps.core.store.getRoutine(item.resourceId);
        if (rt && (step.name || step.asked) && rt.name.toLowerCase() === (step.name || step.asked || "").trim().toLowerCase()) return item;
      } else if (step.kind === "start" && item.resourceId) {
        const session = deps.core.live.get(item.resourceId);
        const run = session?.runId ? deps.core.store.getRun(session.runId) : null;
        if (
          session &&
          (!step.workspaceId || session.workspaceId === step.workspaceId) &&
          (step.agentId ? session.agentId === step.agentId : !session.agentId) &&
          (!step.engineId || (session.programEngineId || session.engineId || run?.engine) === step.engineId) &&
          (!step.model || normalizeModelComparable(session.launchOptions?.model) === normalizeModelComparable(step.model)) &&
          (!step.effort || (session.launchOptions?.effort ?? "").toLowerCase() === step.effort.trim().toLowerCase()) &&
          oneLine(run?.prompt ?? "", 160).toLowerCase() === oneLine(step.prompt, 160).toLowerCase()
        ) {
          return item;
        }
      } else if (step.kind === "run" && normalizeRunAction(step.action) === "continue" && item.resourceId) {
        const session = deps.core.live.get(item.resourceId);
        if (session && (session.continuedFrom === step.target || session.runId === step.target)) {
          return item;
        }
      } else if (step.kind === "workbench" && /^continue[- ]?cutoff$/i.test((step.action ?? "").trim())) {
        return item;
      } else if (step.kind === "stop" && step.target && item.resourceId === step.target) {
        return item;
      } else if (step.kind === "watch") {
        const check = verifyStepPostcondition(deps, step);
        if (check.lifecycleState === "completed") return item;
      } else if (step.kind === "talk") {
        const check = verifyStepPostcondition(deps, step);
        if (check.lifecycleState === "completed") return item;
      }
    }
    return null;
  }

  static markRunning(objective: VibyObjective, step: OrchestratorStep, now: string, allSteps?: readonly OrchestratorStep[]): void {
    if (!isTrackedObjectiveStep(step, allSteps)) return;
    const item = ObjectiveTracker.ensureItem(objective, step);
    item.state = "running";
    delete item.lifecycleState;
    delete item.discrepancy;
    delete item.reason;
    delete item.needsHuman;
    objective.status = "running";
    objective.updatedAt = now;
  }

  static markPostcondition(
    objective: VibyObjective,
    step: OrchestratorStep,
    post: StepPostconditionResult,
    now: string,
    allSteps?: readonly OrchestratorStep[],
  ): void {
    if (!isTrackedObjectiveStep(step, allSteps)) return;
    const item = ObjectiveTracker.ensureItem(objective, step);
    item.state = post.state;
    if (post.lifecycleState) item.lifecycleState = post.lifecycleState;
    if (post.resourceId) item.resourceId = post.resourceId;
    if (post.verification) item.verification = post.verification;
    if (post.discrepancy) item.discrepancy = post.discrepancy;
    else delete item.discrepancy;
    if (post.reason) item.reason = post.reason;
    else delete item.reason;
    if (post.needsHuman) item.needsHuman = post.needsHuman;
    else delete item.needsHuman;
    objective.updatedAt = now;
  }

  static markFailed(
    objective: VibyObjective,
    step: OrchestratorStep,
    error: string,
    now: string,
    opts: { blocked?: boolean; discrepancy?: string; needsHuman?: string; allSteps?: readonly OrchestratorStep[] } = {},
  ): void {
    if (!isTrackedObjectiveStep(step, opts.allSteps)) return;
    const item = ObjectiveTracker.ensureItem(objective, step);
    item.state = opts.blocked ? "blocked" : "failed";
    item.lifecycleState = opts.blocked ? "blocked" : "failed";
    item.reason = oneLine(error, 240);
    if (opts.discrepancy) item.discrepancy = oneLine(opts.discrepancy, 240);
    if (opts.needsHuman) item.needsHuman = oneLine(opts.needsHuman, 240);
    objective.updatedAt = now;
  }

  static markSkipped(
    objective: VibyObjective,
    step: OrchestratorStep,
    reason: string | undefined,
    now: string,
    allSteps?: readonly OrchestratorStep[],
  ): void {
    if (!isTrackedObjectiveStep(step, allSteps)) return;
    const item = ObjectiveTracker.ensureItem(objective, step);
    item.state = "skipped";
    item.lifecycleState = "skipped";
    if (reason) item.reason = oneLine(reason, 240);
    objective.updatedAt = now;
  }

  static finalize(
    objective: VibyObjective,
    now: string,
    opts: { waitingApproval?: boolean; cancelled?: boolean; running?: boolean } = {},
  ): void {
    if (opts.cancelled) {
      for (const item of objective.items) {
        if (item.state === "running" || item.state === "pending" || item.state === "requested" || item.state === "planned") {
          item.state = "skipped";
          item.lifecycleState = "skipped";
        }
      }
    }
    objective.status = computeObjectiveStatus(objective.items, opts);
    objective.updatedAt = now;
  }

  /** Concise prompt line describing the active objective for planner continuity and status updates. */
  static formatForPrompt(objective: VibyObjective): string {
    const counts = countObjectiveItems(objective);
    const scopeNote =
      objective.authorizedScope && objective.authorizedScope !== objective.requestText
        ? `\n  Authorized scope: "${oneLine(objective.authorizedScope, 600)}"`
        : "";
    const lines = [
      `Active objective (${objective.status}; ${counts.verified} verified, ${counts.started} started/working, ${counts.pending + counts.running} pending, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped): "${oneLine(objective.requestText, 240)}"${scopeNote}`,
    ];
    for (const item of objective.items.slice(0, 24)) {
      const lc = resolveItemLifecycleState(item);
      const doNotRepeat = (lc === "completed" || lc === "working" || lc === "attached") && !item.discrepancy ? " [DO NOT REPEAT]" : "";
      const detail = item.discrepancy || item.verification || item.reason || "";
      const human = item.needsHuman ? ` [needs human: ${item.needsHuman}]` : "";
      lines.push(`  - [${item.lifecycleState ?? item.state}]${doNotRepeat} ${item.label}${item.resourceId ? ` (${item.resourceId})` : ""}${detail ? `: ${oneLine(detail, 140)}` : ""}${human}`);
    }
    return lines.join("\n");
  }

  /** Human-readable status summary when the user asks for a mid-objective update. */
  static summarizeStatus(objective: VibyObjective): string {
    const verified = objective.items.filter((i) => resolveItemLifecycleState(i) === "completed" && !i.discrepancy);
    const started = objective.items.filter((i) => {
      const lc = resolveItemLifecycleState(i);
      return (lc === "working" || lc === "attached" || lc === "waiting" || lc === "accepted") && !i.discrepancy;
    });
    const unattached = objective.items.filter((i) => resolveItemLifecycleState(i) === "launched" || Boolean(i.discrepancy));
    const pending = objective.items.filter((i) => {
      const lc = resolveItemLifecycleState(i);
      return lc === "planned" || lc === "running";
    });
    const issues = objective.items.filter((i) => {
      const lc = resolveItemLifecycleState(i);
      return lc === "failed" || lc === "blocked" || lc === "skipped";
    });
    const parts: string[] = [];
    if (verified.length) parts.push(`Verified: ${verified.map((i) => i.label).join(", ")}.`);
    if (started.length) parts.push(`Started and working: ${started.map((i) => i.label).join(", ")}.`);
    if (unattached.length) {
      parts.push(`Launched with discrepancy: ${unattached.map((i) => `${i.label}${i.discrepancy ? ` (${i.discrepancy})` : ""}`).join("; ")}.`);
    }
    if (pending.length) {
      const prefix = objective.status === "waiting_approval" ? "Waiting for your Go" : "Remaining";
      parts.push(`${prefix}: ${pending.map((i) => i.label).join(", ")}.`);
    }
    if (issues.length) {
      parts.push(`Needs attention: ${issues.map((i) => `${i.label}${i.reason ? ` (${i.reason})` : ""}`).join("; ")}.`);
    }
    return parts.join(" ") || `Objective status: ${objective.status}.`;
  }
}
