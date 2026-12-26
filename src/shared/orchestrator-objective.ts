// Shared durable objective ledger types for multi-step Viby orchestration.
// No Node imports here so desktop UI, phone companion, and core service share one contract.

export type ObjectiveItemState =
  | "requested"
  | "pending"
  | "running"
  | "started"
  | "verified"
  | "skipped"
  | "failed"
  | "blocked";

export interface ObjectiveItem {
  id: string;
  stepId?: string;
  kind: string;
  action?: string;
  label: string;
  state: ObjectiveItemState;
  dependsOn?: string[];
  resourceId?: string;
  verification?: string;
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
  };
  for (const item of objective.items) {
    if (item.state === "verified") counts.verified += 1;
    else if (item.state === "started") counts.started += 1;
    else if (item.state === "running") counts.running += 1;
    else if (item.state === "blocked") counts.blocked += 1;
    else if (item.state === "failed") counts.failed += 1;
    else if (item.state === "skipped") counts.skipped += 1;
    else counts.pending += 1;
  }
  return counts;
}

/** Whether an objective is still active (running or waiting for user approval). */
export function isObjectiveActive(objective: Pick<VibyObjective, "status"> | null | undefined): boolean {
  return Boolean(objective && (objective.status === "running" || objective.status === "waiting_approval"));
}
