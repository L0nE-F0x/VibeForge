import type { LiveSession, TaskStatus, TaskView } from "../../../shared/api.js";
import { splitPatch } from "../../../shared/review.js";
import { getsOn } from "../../../shared/waits.js";
import { FIRST_SCREEN_MS } from "../../attention.js";
import type { Key } from "../../i18n/index.js";
import { runWentWrong } from "../../list-view.js";

// What a task is up to, worked out in one place for its card, its row in the list and its page.

export const COLUMNS: Array<{ status: TaskStatus; label: Key }> = [
  { status: "todo", label: "tasks.col.todo" },
  { status: "running", label: "tasks.col.running" },
  { status: "review", label: "tasks.col.review" },
  { status: "done", label: "tasks.col.done" },
];

/** The order of the list beside an open task: what is going on first, what is over last. */
export const LIST_ORDER: readonly TaskStatus[] = ["running", "review", "todo", "done"];

export const blockerKey = (blocker: NonNullable<TaskView["blocker"]>): Key => `tasks.blocker.${blocker}`;

/**
 * Finer than the board's columns. A coding CLI stays open at its prompt once it has finished, so a
 * Running task is "working" (also while it waits for another CLI's answer), "quiet" (it stopped
 * writing: done, or stuck) or "asking" (it sits on a question, such as whether to trust the folder).
 */
export type TaskMood = "ready" | "blocked" | "queued" | "working" | "quiet" | "asking" | "review" | "wrong" | "done";

type MoodTask = Pick<TaskView, "status" | "waiting" | "blocker" | "lastRun">;
type MoodSession = Pick<LiveSession, "working" | "doing" | "quietAt" | "needsInput" | "startedAt">;

export function taskMood(task: MoodTask, session: MoodSession | null | undefined, now = Date.now()): TaskMood {
  if (task.status === "running") {
    if (!session) return "working";
    if (session.needsInput) return "asking";
    if (getsOn(session)) return "working";
    if (session.quietAt) return "quiet";
    // It drew one screen and never worked: a question at the door.
    return now - Date.parse(session.startedAt) > FIRST_SCREEN_MS ? "asking" : "working";
  }
  if (task.waiting) return "queued";
  if (task.status === "todo") return task.blocker ? "blocked" : "ready";
  if (task.status === "done") return "done";
  return task.lastRun && runWentWrong(task.lastRun) ? "wrong" : "review";
}

/** The live session of a task's last run. */
export function sessionOf<T extends Pick<LiveSession, "ptyId">>(task: Pick<TaskView, "lastRun">, live: readonly T[]): T | null {
  const ptyId = task.lastRun?.live ? task.lastRun.ptyId : null;
  return (ptyId && live.find((session) => session.ptyId === ptyId)) || null;
}

/**
 * Where a task is in its life, which decides what its page opens on: written and never run, a CLI
 * open in it now, or run before.
 */
export type TaskStage = "new" | "live" | "ended";
export function taskStage(task: Pick<TaskView, "runIds" | "lastRun">): TaskStage {
  if (task.lastRun?.live) return "live";
  return task.runIds.length ? "ended" : "new";
}

export type TaskTab = "overview" | "session" | "changes";
export const isTaskTab = (value: unknown): value is TaskTab => value === "overview" || value === "session" || value === "changes";
/**
 * What a task opens on. While its CLI works, or sits on a question, that is its terminal. Once it has
 * gone quiet, or its run is over, it is what was asked and what came of it.
 */
export const firstTab = (stage: TaskStage, mood: TaskMood): TaskTab => (stage === "live" && mood !== "quiet" ? "session" : "overview");

/**
 * A title as it reads on a card. A CLI handing out a task often writes Markdown, whose first line
 * becomes the title: "# Task: Save slots" reads "Save slots". The stored title stays as it is.
 */
export function shownTitle(title: string): string {
  const plain = title
    .replace(/^#{1,6}\s+(?:task:\s*)?/i, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
  return plain || title;
}

export interface ChangedFile {
  path: string;
  status: "added" | "deleted" | "renamed" | "modified";
  added: number;
  removed: number;
  binary: boolean;
}

/** The files in a patch with their line counts, for the summary on a task's page. */
export function changedFiles(patch: string): ChangedFile[] {
  return splitPatch(patch).files.map((file) => ({
    path: file.path,
    status: file.status === "added" || file.status === "deleted" || file.status === "renamed" ? file.status : "modified",
    added: file.added,
    removed: file.removed,
    binary: file.binary,
  }));
}

/** Five blocks for a file's line counts, as `git diff --stat` draws them: how many added, how many removed. */
export function changeBlocks(added: number, removed: number, blocks = 5): { add: number; del: number } {
  const total = added + removed;
  if (!total) return { add: 0, del: 0 };
  const filled = Math.min(blocks, total);
  let add = Math.round((added / total) * filled);
  if (added && !add) add = 1;
  if (removed && add === filled && filled > 1) add = filled - 1;
  return { add, del: filled - add };
}
