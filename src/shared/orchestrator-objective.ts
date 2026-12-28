// Shared durable objective ledger types for multi-step Viby orchestration.
// No Node imports here so desktop UI, phone companion, and core service share one contract.

/** Canonical 10-state action lifecycle distinguishing dispatch, panel attachment, active work, waits, and verified completion. */
export type ActionLifecycleState =
  | "planned"
  | "accepted"
  | "launched"
  | "attached"
  | "working"
  | "waiting"
  | "completed"
  | "skipped"
  | "blocked"
  | "failed";

export type ObjectiveItemState =
  | ActionLifecycleState
  | "requested"
  | "pending"
  | "running"
  | "started"
  | "verified";

export interface ObjectiveItem {
  id: string;
  stepId?: string;
  kind: string;
  action?: string;
  label: string;
  state: ObjectiveItemState;
  lifecycleState?: ActionLifecycleState;
  dependsOn?: string[];
  resourceId?: string;
  verification?: string;
  discrepancy?: string;
  reason?: string;
  needsHuman?: string;
}

export type ObjectiveStatus =
  | "running"
  | "waiting_approval"
  | "completed"
  | "partial"
  | "blocked"
  | "cancelled";

export interface VibyObjective {
  id: string;
  threadId: string;
  requestText: string;
  authorizedScope?: string;
  continuationCount?: number;
  origin?: "desktop" | "voice" | "phone";
  createdAt: string;
  updatedAt: string;
  status: ObjectiveStatus;
  items: ObjectiveItem[];
}

export interface ObjectiveCounts {
  total: number;
  verified: number;
  started: number;
  pending: number;
  running: number;
  blocked: number;
  failed: number;
  skipped: number;
  planned: number;
  accepted: number;
  launched: number;
  attached: number;
  working: number;
  waiting: number;
  completed: number;
}

/** Map any legacy or explicit `ObjectiveItemState` onto its canonical 10-state `ActionLifecycleState` (or `"running"` while mid-flight). */
export function resolveItemLifecycleState(item: Pick<ObjectiveItem, "state" | "lifecycleState">): ActionLifecycleState | "running" {
  if (item.state === "running") return "running";
  if (item.lifecycleState) return item.lifecycleState;
  switch (item.state) {
    case "verified":
    case "completed":
      return "completed";
    case "started":
    case "working":
      return "working";
    case "attached":
    case "launched":
    case "waiting":
    case "accepted":
    case "skipped":
    case "blocked":
    case "failed":
      return item.state;
    case "planned":
    case "pending":
    case "requested":
    default:
      return "planned";
  }
}

/** Whether an item's requested outcome is satisfied (synchronous verified completion or live async session without discrepancy). */
export function isTerminalSatisfiedState(item: Pick<ObjectiveItem, "state" | "lifecycleState" | "discrepancy">): boolean {
  if (item.discrepancy) return false;
  const lc = resolveItemLifecycleState(item);
  return lc === "completed" || lc === "working" || lc === "attached" || lc === "accepted" || lc === "waiting" || lc === "launched";
}

/** Whether an item is still queued/planned or actively executing in flight. */
export function isInProgressState(item: Pick<ObjectiveItem, "state" | "lifecycleState">): boolean {
  const lc = resolveItemLifecycleState(item);
  return lc === "planned" || lc === "running";
}

/** Whether an item failed, was blocked, was skipped without completion, or surfaced a backend-vs-UI discrepancy. */
export function isUnsatisfiedState(item: Pick<ObjectiveItem, "state" | "lifecycleState" | "discrepancy">): boolean {
  if (item.discrepancy) return true;
  const lc = resolveItemLifecycleState(item);
  return lc === "failed" || lc === "blocked" || lc === "skipped";
}

/** Count objective items by lifecycle bucket for UI strips, phone summaries, and reports. */
export function countObjectiveItems(objective: Pick<VibyObjective, "items">): ObjectiveCounts {
  const counts: ObjectiveCounts = {
    total: objective.items.length,
    verified: 0,
    started: 0,
    pending: 0,
    running: 0,
    blocked: 0,
    failed: 0,
    skipped: 0,
    planned: 0,
    accepted: 0,
    launched: 0,
    attached: 0,
    working: 0,
    waiting: 0,
    completed: 0,
  };
  for (const item of objective.items) {
    const lc = resolveItemLifecycleState(item);
    if (lc === "running") {
      counts.running += 1;
    } else if (lc === "completed") {
      counts.verified += 1;
      counts.completed += 1;
    } else if (lc === "working") {
      counts.started += 1;
      counts.working += 1;
    } else if (lc === "attached") {
      counts.started += 1;
      counts.attached += 1;
    } else if (lc === "launched") {
      counts.started += 1;
      counts.launched += 1;
    } else if (lc === "waiting") {
      counts.started += 1;
      counts.waiting += 1;
    } else if (lc === "accepted") {
      counts.started += 1;
      counts.accepted += 1;
    } else if (lc === "blocked") {
      counts.blocked += 1;
    } else if (lc === "failed") {
      counts.failed += 1;
    } else if (lc === "skipped") {
      counts.skipped += 1;
    } else {
      counts.pending += 1;
      counts.planned += 1;
    }
  }
  return counts;
}

/** Whether an objective is still active (running or waiting for user approval). */
export function isObjectiveActive(objective: Pick<VibyObjective, "status"> | null | undefined): boolean {
  return Boolean(objective && (objective.status === "running" || objective.status === "waiting_approval"));
}
