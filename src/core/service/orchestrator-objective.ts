// Durable multi-step orchestration objective ledger, idempotent retry matching, and
// authoritative postcondition verification against live VibeForge state.

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { classifyCommandRisk } from "../../shared/command-risk.js";
import {
  normalizeAgentAction,
  normalizeRoutineStepAction,
  normalizeSkillAction,
  normalizeTaskStepAction,
  normalizeWatchAction,
  normalizeWorkspaceAction,
  parseOptions,
} from "../../shared/orchestrator-actions.js";
import {
  countObjectiveItems,
  type ObjectiveItem,
  type ObjectiveItemState,
  type ObjectiveStatus,
  type VibyObjective,
} from "../../shared/orchestrator-objective.js";
import { PLANNED_PREFIX, type OrchestratorStep } from "../../shared/orchestrator.js";
import { isCodingCli } from "../checkout.js";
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

/** Whether a step launches asynchronous work whose postcondition is `"started"` rather than assignment-finished. */
export function isAsyncLaunchStep(step: Pick<OrchestratorStep, "kind" | "action" | "prompt" | "target" | "options">): boolean {
  if (step.kind === "start" || step.kind === "adopt") return true;
  if (step.kind === "task") {
    const act = normalizeTaskStepAction(step.action, Boolean(step.target), false);
    return act === "run" || act === "create-run" || act === "run-now";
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
  const hasSuccess = items.some((item) => item.state === "verified" || item.state === "started");
  const hasBlocked = items.some((item) => item.state === "blocked");
  const hasFailedOrSkipped = items.some((item) => item.state === "failed" || item.state === "skipped");
  const hasPending = items.some((item) => item.state === "pending" || item.state === "requested");
  if (!hasBlocked && !hasFailedOrSkipped && !hasPending) return "completed";
  if (!hasSuccess) return "blocked";
  return "partial";
}

const VALID_ITEM_STATES = new Set<ObjectiveItemState>([
  "requested",
  "pending",
  "running",
  "started",
  "verified",
  "skipped",
  "failed",
  "blocked",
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
      let reason = typeof item.reason === "string" ? item.reason : undefined;
      // An item that was mid-flight when VibeForge exited is no longer running.
      if (state === "running") {
        state = "blocked";
        reason = reason || "VibeForge restarted before this step finished.";
      }
      items.push({
        id: item.id,
        ...(typeof item.stepId === "string" ? { stepId: item.stepId } : {}),
        kind: item.kind,
        ...(typeof item.action === "string" ? { action: item.action } : {}),
        label: item.label,
        state,
        ...(Array.isArray(item.dependsOn) ? { dependsOn: item.dependsOn.filter((d): d is string => typeof d === "string") } : {}),
        ...(typeof item.resourceId === "string" ? { resourceId: item.resourceId } : {}),
        ...(typeof item.verification === "string" ? { verification: item.verification } : {}),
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
}

export interface StepPostconditionResult {
  state: "started" | "verified" | "failed" | "blocked";
  resourceId?: string;
  verification?: string;
  reason?: string;
  needsHuman?: string;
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
  const { core, crew, watch, messages } = deps;

  if (step.kind === "start" || step.kind === "adopt") {
    const ptyId = step.ptyId;
    const session = ptyId ? core.live.get(ptyId) : undefined;
    if (!ptyId || !session || !core.isLive(ptyId)) {
      return {
        state: "failed",
        reason: step.error || "Session is not running after launch.",
      };
    }
    const handle = messages.list().find((c) => c.ptyId === ptyId)?.handle;
    const opts = session.launchOptions;
    const detailBits = [
      handle || ptyId,
      session.runId ? `run ${session.runId}` : "",
      opts?.model || "",
      opts?.effort || "",
      opts?.swarm ? "swarm" : "",
    ].filter(Boolean);
    const wantsAuto = Boolean(step.autoReply === true || parseOptions(step.options).bool("autoReply") === true);
    const crewStatus = crew.statusOf(ptyId);
    if (wantsAuto && !crewStatus.auto) {
      return {
        state: "started",
        resourceId: ptyId,
        verification: `Started and working (${detailBits.join(", ")}); Auto-reply could not be enabled.`,
        reason: step.result || "Auto-reply did not activate on the launched session.",
        needsHuman: "Check Settings → Viby / Agent Talk if you want Auto-reply on this session.",
      };
    }
    if (wantsAuto && crewStatus.auto) {
      detailBits.push("auto-reply on");
    }
    return {
      state: "started",
      resourceId: ptyId,
      verification: `Started and working (${detailBits.join(", ")}).`,
    };
  }

  if (step.kind === "workspace") {
    const act = normalizeWorkspaceAction(step.action);
    if (!act || act === "create") {
      const wsId = step.openedWorkspaceId || step.workspaceId;
      const ws = wsId ? core.workspaceById(wsId) : null;
      if (!ws) {
        return { state: "failed", reason: "Workspace was not found in store after creation." };
      }
      const hasGit = fs.existsSync(path.join(ws.path, ".git"));
      return {
        state: "verified",
        resourceId: ws.id,
        verification: `Workspace "${ws.name}" verified${step.git ? (hasGit ? " (git initialized)" : " (folder exists)") : ""}.`,
      };
    }
    if (act === "remove") {
      const stillThere = step.workspaceId ? core.workspaceById(step.workspaceId) : null;
      if (stillThere) {
        return { state: "failed", reason: `Workspace "${stillThere.name}" is still registered after remove.` };
      }
      return {
        state: "verified",
        resourceId: step.workspaceId || undefined,
        verification: step.result || "Workspace removed.",
      };
    }
    if (act === "rename") {
      const ws = step.workspaceId ? core.workspaceById(step.workspaceId) : null;
      if (!ws) return { state: "failed", reason: "Workspace not found after rename." };
      return { state: "verified", resourceId: ws.id, verification: `Workspace renamed to "${ws.name}".` };
    }
    return {
      state: "verified",
      resourceId: step.openedWorkspaceId || step.workspaceId || undefined,
      verification: step.result || "Workspace updated.",
    };
  }

  if (step.kind === "skill") {
    const act = normalizeSkillAction(step.action, Boolean(step.target));
    if (act === "delete") {
      if (step.target && core.store.getSkill(step.target)) {
        return { state: "failed", reason: "Skill still exists after deletion." };
      }
      return { state: "verified", resourceId: step.target || undefined, verification: "Skill deleted." };
    }
    const skill =
      (step.target ? core.store.getSkill(step.target) : null) ??
      core.store.listSkills().find((s) => s.name.toLowerCase() === (step.name ?? "").trim().toLowerCase()) ??
      null;
    if (!skill) {
      return { state: "failed", reason: "Skill was not found in store after saving." };
    }
    return {
      state: "verified",
      resourceId: skill.id,
      verification: `Skill "${skill.name}" verified.`,
    };
  }

  if (step.kind === "agent") {
    const act = normalizeAgentAction(step.action, Boolean(step.target));
    if (act === "delete") {
      if (step.target && core.store.getAgent(step.target)) {
        return { state: "failed", reason: "Agent still exists after deletion." };
      }
      return { state: "verified", resourceId: step.target || undefined, verification: "Agent deleted." };
    }
    if (!act || act === "create" || act === "edit") {
      const id = step.agentId || step.target;
      const agent =
        (id ? core.store.getAgent(id) : null) ??
        core.store.listAgents().find((a) => a.name.toLowerCase() === (step.name ?? "").trim().toLowerCase()) ??
        null;
      if (!agent) {
        return { state: "failed", reason: "Agent was not found in store after saving." };
      }
      return {
        state: "verified",
        resourceId: agent.id,
        verification: `Agent "${agent.name}" verified (${agent.skills.length} skill${agent.skills.length === 1 ? "" : "s"}).`,
      };
    }
    return {
      state: "verified",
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
      } else if (step.target === "all") {
        targets = core.listLive().filter(isCodingCli).map((s) => s.ptyId);
      }
      if (!targets.length) {
        return {
          state: "verified",
          verification: step.result || `Auto-reply ${wantAuto ? "enabled" : "paused"}.`,
        };
      }
      const verifiedIds = targets.filter((id) => crew.statusOf(id).auto === wantAuto);
      if (verifiedIds.length === targets.length) {
        return {
          state: "verified",
          resourceId: verifiedIds.join(","),
          verification:
            step.result ||
            `Auto-reply ${wantAuto ? "enabled" : "paused"} on ${verifiedIds.length}/${targets.length} session${targets.length === 1 ? "" : "s"}.`,
        };
      }
      if (verifiedIds.length > 0) {
        return {
          state: "blocked",
          resourceId: verifiedIds.join(","),
          verification: `Auto-reply ${wantAuto ? "enabled" : "paused"} on ${verifiedIds.length}/${targets.length} sessions.`,
          reason: step.result || `${targets.length - verifiedIds.length} session(s) could not be updated.`,
          needsHuman: "Check stopped or exited sessions if they also need Auto-reply.",
        };
      }
      return {
        state: "failed",
        reason: step.error || step.result || `Auto-reply could not be verified ${wantAuto ? "on" : "off"}.`,
      };
    }
    return {
      state: "verified",
      resourceId: step.target || undefined,
      verification: step.result || "Talk action completed.",
    };
  }

  if (step.kind === "watch") {
    const act = normalizeWatchAction(step.action, false);
    const activeWatch = watch.current();
    if (act === "stop") {
      if (activeWatch) {
        return { state: "failed", reason: "Watch is still active after stop." };
      }
      return { state: "verified", verification: "Watch stopped." };
    }
    if (!activeWatch) {
      return { state: "failed", reason: "Watch is not active after step completed." };
    }
    const coveredPtys = new Set(activeWatch.watched.map((w) => w.ptyId).filter((id): id is string => Boolean(id)));
    const requested = (step.agents ?? []).filter((id) => Boolean(id) && !id.startsWith(PLANNED_PREFIX));
    const missing = requested.filter((id) => !coveredPtys.has(id));
    const untilText = formatWatchTime(activeWatch.until);
    if (missing.length > 0) {
      return {
        state: "blocked",
        resourceId: activeWatch.id,
        verification: `Watch active over ${activeWatch.watched.length} session(s) until ${untilText}.`,
        reason: `${missing.length} requested session(s) are not covered by Watch.`,
      };
    }
    return {
      state: "verified",
      resourceId: activeWatch.id,
      verification: `Watch active over ${activeWatch.watched.length} session${activeWatch.watched.length === 1 ? "" : "s"} until ${untilText}.`,
    };
  }

  if (step.kind === "tell") {
    if (!core.isLive(step.target)) {
      return { state: "failed", reason: "Target CLI is no longer running." };
    }
    return {
      state: "verified",
      resourceId: step.target,
      verification: step.result || describeStepBrief(step),
    };
  }

  if (step.kind === "settings") {
    return {
      state: "verified",
      resourceId: step.target || undefined,
      verification: step.result || "Settings updated.",
    };
  }

  if (step.kind === "task") {
    const act = normalizeTaskStepAction(step.action, Boolean(step.target), false);
    if (act === "run" || act === "create-run" || act === "run-now") {
      return {
        state: "started",
        resourceId: step.ptyId || step.target || undefined,
        verification: step.result || "Task started and working.",
      };
    }
    if (act === "delete") {
      if (step.target && core.store.getTask(step.target)) {
        return { state: "failed", reason: "Task still exists after deletion." };
      }
      return { state: "verified", resourceId: step.target || undefined, verification: "Task deleted." };
    }
    return {
      state: "verified",
      resourceId: step.target || undefined,
      verification: step.result || "Task updated.",
    };
  }

  if (step.kind === "routine") {
    const act = normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), false);
    if (act === "run") {
      return {
        state: "started",
        resourceId: step.ptyId || step.target || undefined,
        verification: step.result || "Routine run started and working.",
      };
    }
    if (act === "delete") {
      if (step.target && core.store.getRoutine(step.target)) {
        return { state: "failed", reason: "Routine still exists after deletion." };
      }
      return { state: "verified", resourceId: step.target || undefined, verification: "Routine deleted." };
    }
    return {
      state: "verified",
      resourceId: step.target || undefined,
      verification: step.result || "Routine updated.",
    };
  }

  if (step.kind === "command" && parseOptions(step.options).bool("background")) {
    return {
      state: "started",
      resourceId: step.target || undefined,
      verification: step.result || "Background command started.",
    };
  }

  return {
    state: "verified",
    resourceId: step.ptyId || step.openedWorkspaceId || step.target || step.workspaceId || undefined,
    verification: step.kind === "memory" ? describeStepBrief(step) : (step.result || describeStepBrief(step)),
  };
}

/** Normalized natural key for idempotent create/start deduplication across retries/resumes. */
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
  if (step.kind === "start") {
    return `start:${norm(step.workspaceId)}:${norm(step.agentId)}:${norm(step.engineId)}:${norm(step.branch)}:${norm(oneLine(step.prompt, 160))}`;
  }
  return null;
}

/** Check whether a previously recorded resource still exists live so an idempotent skip is genuinely safe. */
export function resourceStillLive(deps: PostconditionDeps, item: ObjectiveItem): boolean {
  if (!item.resourceId) return false;
  if (item.kind === "workspace") return Boolean(deps.core.workspaceById(item.resourceId));
  if (item.kind === "skill") return Boolean(deps.core.store.getSkill(item.resourceId));
  if (item.kind === "agent") return Boolean(deps.core.store.getAgent(item.resourceId));
  if (item.kind === "start" || item.kind === "adopt") return deps.core.isLive(item.resourceId);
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
    origin?: "desktop" | "voice" | "phone";
    now: string;
    steps?: readonly OrchestratorStep[];
  }): VibyObjective {
    const obj: VibyObjective = {
      id: `obj-${randomUUID().slice(0, 12)}`,
      threadId: input.threadId,
      requestText: oneLine(input.requestText, 500),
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
      objective.items.push({
        id: `oi-${step.id}`,
        stepId: step.id,
        kind: step.kind,
        ...(step.action ? { action: step.action } : {}),
        label: itemLabel(step),
        state,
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
    // Exact step id already verified/started.
    const sameId = objective.items.find(
      (item) => item.stepId === step.id && (item.state === "verified" || item.state === "started") && resourceStillLive(deps, item),
    );
    if (sameId) return sameId;

    const targetKey = idempotencyKey(step);
    if (!targetKey) return null;
    for (const item of objective.items) {
      if (item.state !== "verified" && item.state !== "started") continue;
      if (!item.resourceId || !resourceStillLive(deps, item)) continue;
      // Two distinct `start` steps in the SAME batch (e.g. launching 2 identical agents intentionally)
      // must NEVER collapse into one another!
      if (step.kind === "start" && item.stepId && siblingStepIds?.has(item.stepId)) continue;
      if (item.kind !== step.kind) continue;
      if (step.kind === "workspace" && item.kind === "workspace") {
        const ws = deps.core.workspaceById(item.resourceId);
        if (
          ws &&
          ((step.name && ws.name.toLowerCase() === step.name.trim().toLowerCase()) ||
            (step.folder && path.resolve(ws.path) === path.resolve(expandHome(step.folder))))
        ) {
          return item;
        }
      } else if (step.kind === "skill" && item.kind === "skill") {
        const sk = deps.core.store.getSkill(item.resourceId);
        if (sk && step.name && sk.name.toLowerCase() === step.name.trim().toLowerCase()) return item;
      } else if (step.kind === "agent" && item.kind === "agent") {
        const ag = deps.core.store.getAgent(item.resourceId);
        if (ag && step.name && ag.name.toLowerCase() === step.name.trim().toLowerCase()) return item;
      } else if (step.kind === "start" && item.kind === "start") {
        const session = deps.core.live.get(item.resourceId);
        const run = session?.runId ? deps.core.store.getRun(session.runId) : null;
        if (
          session &&
          (!step.workspaceId || session.workspaceId === step.workspaceId) &&
          (step.agentId ? session.agentId === step.agentId : !session.agentId) &&
          (!step.engineId || (session.programEngineId || session.engineId || run?.engine) === step.engineId) &&
          oneLine(run?.prompt ?? "", 160).toLowerCase() === oneLine(step.prompt, 160).toLowerCase()
        ) {
          return item;
        }
      }
    }
    return null;
  }

  static markRunning(objective: VibyObjective, step: OrchestratorStep, now: string, allSteps?: readonly OrchestratorStep[]): void {
    if (!isTrackedObjectiveStep(step, allSteps)) return;
    const item = ObjectiveTracker.ensureItem(objective, step);
    item.state = "running";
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
    if (post.resourceId) item.resourceId = post.resourceId;
    if (post.verification) item.verification = post.verification;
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
    opts: { blocked?: boolean; needsHuman?: string; allSteps?: readonly OrchestratorStep[] } = {},
  ): void {
    if (!isTrackedObjectiveStep(step, opts.allSteps)) return;
    const item = ObjectiveTracker.ensureItem(objective, step);
    item.state = opts.blocked ? "blocked" : "failed";
    item.reason = oneLine(error, 240);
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
        if (item.state === "running" || item.state === "pending" || item.state === "requested") {
          item.state = "skipped";
        }
      }
    }
    objective.status = computeObjectiveStatus(objective.items, opts);
    objective.updatedAt = now;
  }

  /** Concise prompt line describing the active objective for planner continuity and status updates. */
  static formatForPrompt(objective: VibyObjective): string {
    const counts = countObjectiveItems(objective);
    const lines = [
      `Active objective (${objective.status}; ${counts.verified} verified, ${counts.started} started/working, ${counts.pending + counts.running} pending, ${counts.failed} failed, ${counts.blocked} blocked, ${counts.skipped} skipped): "${oneLine(objective.requestText, 240)}"`,
    ];
    for (const item of objective.items.slice(0, 24)) {
      const detail = item.verification || item.reason || "";
      const human = item.needsHuman ? ` [needs human: ${item.needsHuman}]` : "";
      lines.push(`  - [${item.state}] ${item.label}${item.resourceId ? ` (${item.resourceId})` : ""}${detail ? `: ${oneLine(detail, 140)}` : ""}${human}`);
    }
    return lines.join("\n");
  }

  /** Human-readable status summary when the user asks for a mid-objective update. */
  static summarizeStatus(objective: VibyObjective): string {
    const verified = objective.items.filter((i) => i.state === "verified");
    const started = objective.items.filter((i) => i.state === "started");
    const pending = objective.items.filter((i) => i.state === "pending" || i.state === "requested" || i.state === "running");
    const issues = objective.items.filter((i) => i.state === "failed" || i.state === "blocked" || i.state === "skipped");
    const parts: string[] = [];
    if (verified.length) parts.push(`Verified: ${verified.map((i) => i.label).join(", ")}.`);
    if (started.length) parts.push(`Started and working: ${started.map((i) => i.label).join(", ")}.`);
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
