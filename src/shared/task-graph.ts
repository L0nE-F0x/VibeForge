// Pure browser-safe DAG task dependency & acceptance checklist helpers. No Node built-ins.

export interface TaskChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export interface TaskGraphNode {
  id: string;
  title?: string;
  status?: string;
  blockedBy?: readonly string[];
  queuedOnDeps?: boolean;
}

const MAX_CHECKLIST_ITEMS = 100;
const MAX_CHECKLIST_TEXT = 300;

/** Normalize a raw checklist array into bounded, trimmed items with unique ids. */
export function normalizeChecklist(raw: unknown): TaskChecklistItem[] {
  if (!Array.isArray(raw)) return [];
  const out: TaskChecklistItem[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length && out.length < MAX_CHECKLIST_ITEMS; i += 1) {
    const entry = raw[i];
    if (typeof entry === "string") {
      const text = entry.trim().slice(0, MAX_CHECKLIST_TEXT);
      if (!text) continue;
      const id = `chk-${out.length + 1}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ id, text, done: false });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as { id?: unknown; text?: unknown; done?: unknown };
    const text = typeof rec.text === "string" ? rec.text.trim().slice(0, MAX_CHECKLIST_TEXT) : "";
    if (!text) continue;
    let id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 48) : `chk-${out.length + 1}`;
    while (seen.has(id)) id = `${id}-x`;
    seen.add(id);
    out.push({ id, text, done: rec.done === true });
  }
  return out;
}

/** True when adding `candidateDepId` to `taskId.blockedBy` would create a cycle (including self). */
export function wouldCreateTaskCycle(
  taskId: string,
  candidateDepId: string,
  tasks: readonly Pick<TaskGraphNode, "id" | "blockedBy">[],
): boolean {
  if (!taskId || !candidateDepId) return false;
  if (taskId === candidateDepId) return true;
  const byId = new Map(tasks.map((t) => [t.id, t.blockedBy ?? []]));
  const visited = new Set<string>();
  const stack: string[] = [candidateDepId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === taskId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    for (const dep of byId.get(cur) ?? []) {
      if (!visited.has(dep)) stack.push(dep);
    }
  }
  return false;
}

export interface TaskDepBlockerState {
  blocked: boolean;
  pendingIds: string[];
  pendingTitles: string[];
}

/**
 * Unfinished dependencies of `task`. Missing/deleted dependency IDs are ignored so deleting a
 * finished or obsolete task never permanently deadlocks downstream work.
 */
export function taskBlockerState(
  task: Pick<TaskGraphNode, "blockedBy">,
  tasksById: ReadonlyMap<string, Pick<TaskGraphNode, "id" | "title" | "status">>,
): TaskDepBlockerState {
  const pendingIds: string[] = [];
  const pendingTitles: string[] = [];
  for (const depId of task.blockedBy ?? []) {
    const dep = tasksById.get(depId);
    if (!dep || dep.status === "done") continue;
    pendingIds.push(dep.id);
    pendingTitles.push(dep.title || dep.id);
  }
  return {
    blocked: pendingIds.length > 0,
    pendingIds,
    pendingTitles,
  };
}

/** Topological ordering placing upstream dependencies before downstream dependents (stable fallback on cycles). */
export function topologicalTaskOrder<T extends Pick<TaskGraphNode, "id" | "blockedBy">>(tasks: readonly T[]): T[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const t of tasks) {
    inDegree.set(t.id, 0);
    children.set(t.id, []);
  }
  for (const t of tasks) {
    const seen = new Set<string>();
    for (const depId of t.blockedBy ?? []) {
      if (depId === t.id || !byId.has(depId) || seen.has(depId)) continue;
      seen.add(depId);
      inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
      children.get(depId)!.push(t.id);
    }
  }
  const queue: T[] = [];
  for (const t of tasks) {
    if ((inDegree.get(t.id) ?? 0) === 0) queue.push(t);
  }
  const out: T[] = [];
  const placed = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    out.push(cur);
    placed.add(cur.id);
    for (const childId of children.get(cur.id) ?? []) {
      const nextDeg = (inDegree.get(childId) ?? 1) - 1;
      inDegree.set(childId, nextDeg);
      if (nextDeg === 0) queue.push(byId.get(childId)!);
    }
  }
  if (out.length < tasks.length) {
    for (const t of tasks) {
      if (!placed.has(t.id)) out.push(t);
    }
  }
  return out;
}

/** Count completed vs total checklist items. */
export function checklistProgress(items: readonly TaskChecklistItem[] | undefined): { done: number; total: number } {
  if (!items?.length) return { done: 0, total: 0 };
  let done = 0;
  for (const item of items) if (item.done) done += 1;
  return { done, total: items.length };
}
