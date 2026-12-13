import { useSyncExternalStore } from "react";
import type { LiveSession, RunOrigin } from "../shared/api.js";

// Which coding CLIs want you, one mark per terminal: one that was working and went quiet, or sat
// on its first screen asking something ("waiting"), or one that finished ("done"), while you
// weren't looking at it. Looking at that terminal, or at its chat or task, clears its mark and no
// other. Each mark belongs to one place, the one a click on it opens: a chat (Agents or Chat), a
// task (Tasks), or a workspace (Code). That place's rail button glows while it has a mark.

export type Attention = "waiting" | "done";

export interface AttentionMark {
  ptyId: string;
  attention: Attention;
  label: string;
  origin: RunOrigin | null;
  workspaceId: string | null;
  chatId: string | null;
  agentId: string | null;
  taskId: string | null;
  routineId: string | null;
  runId: string | null;
  /** When it was marked (ms). */
  since: number;
}

/** What you're looking at: the terminals on screen and the chat in view. Null while VibeForge is in the background. */
export interface Looking {
  ptys: ReadonlySet<string>;
  chatId: string | null;
  workspaceId: string | null;
  /** The task open in Tasks. */
  taskId?: string | null;
}

/** Where a mark is shown and cleared: the view a click on it opens. */
export type MarkPlace = "chat" | "agents" | "tasks" | "code";

export function markPlace(mark: Pick<AttentionMark, "origin" | "chatId" | "agentId" | "taskId" | "workspaceId">): MarkPlace | null {
  if (mark.chatId) return mark.agentId ? "agents" : "chat";
  if (mark.origin === "task" && mark.taskId) return "tasks";
  return mark.workspaceId ? "code" : null;
}

/**
 * A CLI that opens straight onto a question (trust this folder? sign in?) never works first, so
 * it never goes quiet either. After this long on its first screen, it counts as waiting.
 */
export const FIRST_SCREEN_MS = 12_000;
/** A CLI flickering between busy and quiet knocks once, not every time. */
const REFLAG_QUIET_MS = 60_000;

let marks: ReadonlyMap<string, AttentionMark> = new Map();
let workspaces: ReadonlyMap<string, Attention> = new Map();
let chats: ReadonlyMap<string, { agentId: string | null; attention: Attention }> = new Map();
let tasks: ReadonlyMap<string, Attention> = new Map();
let workspaceInView: string | null = null;
let ptysInView: ReadonlyMap<string, string> = new Map();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function changed(): void {
  for (const listener of listeners) listener();
}

const currentMarks = () => marks;
const currentWorkspaces = () => workspaces;

/** Every terminal that wants you, by pty id. */
export function usePtyAttention(): ReadonlyMap<string, AttentionMark> {
  return useSyncExternalStore(subscribe, currentMarks);
}

/** Workspaces that want you, by id: waiting when any of their terminals is. */
export function useAttention(): ReadonlyMap<string, Attention> {
  return useSyncExternalStore(subscribe, currentWorkspaces);
}

/** The same, outside React (tests). */
export function workspaceAttention(): ReadonlyMap<string, Attention> {
  return workspaces;
}

/** Every mark, outside React (tests). */
export function attentionMarks(): ReadonlyMap<string, AttentionMark> {
  return marks;
}

/** Tasks whose run wants you, by task id. */
export function useTaskAttention(): ReadonlyMap<string, Attention> {
  return useSyncExternalStore(subscribe, () => tasks);
}

/** Chats that want you, by chat id, with the agent they belong to. */
export function useChatAttention(): ReadonlyMap<string, { agentId: string | null; attention: Attention }> {
  return useSyncExternalStore(subscribe, () => chats);
}

/** Code says which workspace it shows while it is the open view; null otherwise. */
export function setWorkspaceInView(id: string | null): void {
  if (workspaceInView === id) return;
  workspaceInView = id;
  changed();
}

export function useWorkspaceInView(): string | null {
  return useSyncExternalStore(subscribe, () => workspaceInView);
}

let taskInView: string | null = null;

/** Tasks says which task it shows while it is the open view; null otherwise. */
export function setTaskInView(id: string | null): void {
  if (taskInView === id) return;
  taskInView = id;
  changed();
}

export function useTaskInView(): string | null {
  return useSyncExternalStore(subscribe, () => taskInView);
}

/**
 * A view says which terminal it shows with focus (Code's focused pane, a task's or a run's live
 * terminal), or null when it stops. `owner` names the view, so two views can't clear each other.
 */
export function setPtyInView(owner: string, ptyId: string | null): void {
  if ((ptysInView.get(owner) ?? null) === ptyId) return;
  const next = new Map(ptysInView);
  if (ptyId) next.set(owner, ptyId);
  else next.delete(owner);
  ptysInView = next;
  changed();
}

/** The terminal a view shows with focus, by the view that said so ("code", a task, a run). */
export function usePtyInView(owner: string): string | null {
  return useSyncExternalStore(subscribe, () => ptysInView.get(owner) ?? null);
}

export function usePtysInView(): ReadonlySet<string> {
  return new Set(useSyncExternalStore(subscribe, () => ptysInView).values());
}

interface Seen {
  cli: boolean;
  working: boolean;
  /** It has been busy at least once, so its first screen wasn't a question. */
  worked: boolean;
  /** When it became a coding CLI (ms). */
  cliSince: number;
  /** Its first screen has been looked at already. */
  firstChecked: boolean;
  /** A routine run whose turn ended asking the person a question. */
  needsInput: boolean;
  /** When it last made a sound (ms). */
  knockedAt: number;
  mark: Omit<AttentionMark, "attention" | "since">;
}

const seen = new Map<string, Seen>();

const isCli = (session: LiveSession) => session.kind === "run" || Boolean(session.programEngineId);

function details(session: LiveSession): Seen["mark"] {
  return {
    ptyId: session.ptyId,
    label: session.program || session.title,
    origin: session.origin,
    workspaceId: session.workspaceId,
    chatId: session.chatId,
    agentId: session.agentId,
    taskId: session.taskId,
    routineId: session.routineId ?? null,
    runId: session.runId,
  };
}

/**
 * Compare the live sessions with the last look and update the marks. Returns what was newly
 * marked and should be heard about (a knock, and a notification when in the background).
 * Keep following muted terminals so unmuting never replays an earlier change.
 */
export function trackLive(live: readonly LiveSession[], looking: Looking | null, now: number = Date.now(), muted?: ReadonlySet<string>): AttentionMark[] {
  const next = new Map(marks);
  const fresh: AttentionMark[] = [];
  const watchedOrMuted = (mark: Seen["mark"]) =>
    (mark.workspaceId !== null && muted?.has(mark.workspaceId)) ||
    Boolean(looking && (looking.ptys.has(mark.ptyId) || (mark.chatId && mark.chatId === looking.chatId) || (mark.taskId && mark.taskId === looking.taskId)));
  const flag = (was: Seen, attention: Attention) => {
    if (watchedOrMuted(was.mark)) return;
    // Already reviewed in Runs: nothing left to tell.
    if (attention === "done" && was.mark.runId && reviewed.has(was.mark.runId)) return;
    const existing = next.get(was.mark.ptyId);
    if (existing?.attention === "waiting" && attention === "waiting") return;
    const mark: AttentionMark = { ...was.mark, attention, since: now };
    next.set(mark.ptyId, mark);
    // A waiting CLI that ended is only "done" now; it was already heard about.
    if (existing?.attention === "waiting") return;
    if (attention === "waiting" && now - was.knockedAt < REFLAG_QUIET_MS) return;
    was.knockedAt = now;
    fresh.push(mark);
  };

  const present = new Set<string>();
  for (const session of live) {
    present.add(session.ptyId);
    const cli = isCli(session);
    const working = Boolean(session.working);
    const needsInput = Boolean(session.needsInput);
    const before = seen.get(session.ptyId);
    const was: Seen = before
      ? { ...before, mark: details(session) }
      : { cli: false, working: false, worked: false, cliSince: now, firstChecked: false, needsInput: false, knockedAt: -Infinity, mark: details(session) };
    if (cli && !was.cli) Object.assign(was, { worked: working, cliSince: now, firstChecked: false });
    // Seen by you or muted: its next quiet spell can be news again.
    if (watchedOrMuted(was.mark)) was.knockedAt = -Infinity;
    if (session.origin === "routine") {
      // A routine's run ends by itself once its turn finishes, so a quiet spell isn't news: it's
      // flagged when it stops on a question, or when its first screen sat still from the start
      // (a trust or sign-in screen VibeForge doesn't know).
      if (needsInput && !before?.needsInput) flag(was, "waiting");
      else if (cli && !working && !was.worked && !was.firstChecked && now - was.cliSince >= FIRST_SCREEN_MS) {
        was.firstChecked = true;
        flag(was, "waiting");
      }
      if (!needsInput && before?.needsInput && next.get(session.ptyId)?.attention === "waiting") next.delete(session.ptyId);
    } else {
      if (before?.cli && cli && before.working && !working) flag(was, "waiting");
      else if (before?.cli && !cli) flag(was, "done");
      else if (cli && !working && !was.worked && !was.firstChecked && now - was.cliSince >= FIRST_SCREEN_MS) {
        was.firstChecked = true;
        flag(was, "waiting");
      }
    }
    // Busy again: whatever it was waiting for was answered.
    if (cli && working && next.get(session.ptyId)?.attention === "waiting") next.delete(session.ptyId);
    seen.set(session.ptyId, { ...was, cli, working, needsInput, worked: was.worked || (cli && working) });
  }
  for (const [ptyId, was] of seen) {
    if (present.has(ptyId)) continue;
    // Routine runs already notify through ServiceCore.notifyFinished with their result.
    if (was.cli && was.mark.origin !== "routine") flag(was, "done");
    seen.delete(ptyId);
  }

  // Muting clears existing marks too, including finished terminals and marks in the tray.
  for (const mark of next.values()) {
    const ended = !present.has(mark.ptyId);
    if (watchedOrMuted(mark) || (looking && ended && markPlace(mark) === "code" && mark.workspaceId === looking.workspaceId)) next.delete(mark.ptyId);
  }
  if (!sameMarks(marks, next)) commit(next);
  return fresh;
}

/** Runs on Runs' review list at its last read; one that leaves it has been reviewed. */
const awaitingReview = new Set<string>();
/** Runs reviewed this session, so a mark that lands after the review isn't made at all. */
const reviewed = new Set<string>();

/**
 * Runs keeps its own list of finished runs to review. A run's "done" mark is the same news, so
 * reviewing the run there (opening it, or Mark all reviewed) clears its mark too; otherwise a
 * finished task's mark kept Code's rail dot lit until you happened to open its workspace.
 * Only a run seen on that list and then gone from it counts as reviewed: one that never got
 * there (a Code session that changed nothing) is left to the workspace rule above.
 */
export function settleReviewed(unreviewed: readonly string[]): void {
  const current = new Set(unreviewed);
  for (const runId of awaitingReview) {
    if (current.has(runId)) continue;
    awaitingReview.delete(runId);
    reviewed.add(runId);
  }
  for (const runId of current) {
    awaitingReview.add(runId);
    reviewed.delete(runId);
  }
  forget((mark) => mark.attention === "done" && Boolean(mark.runId && reviewed.has(mark.runId)));
}

/** What still exists, so a mark on a deleted workspace, chat or task can't stay lit with nowhere to clear it. Lists not loaded yet are left out. */
export interface Known {
  live: ReadonlySet<string>;
  workspaces?: ReadonlySet<string>;
  chats?: ReadonlySet<string>;
  tasks?: ReadonlySet<string>;
}

/** Drops the marks of finished terminals whose place is gone. A live terminal keeps its mark: its place may just not be listed yet. */
export function forgetGone(known: Known): void {
  forget((mark) => {
    if (known.live.has(mark.ptyId)) return false;
    const place = markPlace(mark);
    if (place === null) return true;
    if (place === "chat" || place === "agents") return Boolean(known.chats && !known.chats.has(mark.chatId!));
    if (place === "tasks") return Boolean(known.tasks && !known.tasks.has(mark.taskId!));
    return Boolean(known.workspaces && !known.workspaces.has(mark.workspaceId!));
  });
}

/** Clears every mark one rail button shows (its right-click "Clear"). */
export function clearPlace(place: MarkPlace): void {
  forget((mark) => markPlace(mark) === place);
}

/** The marks one rail button shows, oldest first. */
export function marksIn(all: ReadonlyMap<string, AttentionMark>, place: MarkPlace): AttentionMark[] {
  return [...all.values()].filter((mark) => markPlace(mark) === place).sort((a, b) => a.since - b.since);
}

function forget(drop: (mark: AttentionMark) => boolean): void {
  const next = new Map(marks);
  for (const mark of marks.values()) if (drop(mark)) next.delete(mark.ptyId);
  if (next.size !== marks.size) commit(next);
}

function commit(next: ReadonlyMap<string, AttentionMark>): void {
  marks = next;
  workspaces = byWorkspace(next);
  chats = byChat(next);
  tasks = byTask(next);
  changed();
}

function sameMarks(a: ReadonlyMap<string, AttentionMark>, b: ReadonlyMap<string, AttentionMark>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, mark] of a) {
    const other = b.get(key);
    if (!other || other.attention !== mark.attention || other.since !== mark.since) return false;
  }
  return true;
}

const louder = (a: Attention | undefined, b: Attention): Attention => (a === "waiting" || b === "waiting" ? "waiting" : "done");

function byWorkspace(all: ReadonlyMap<string, AttentionMark>): Map<string, Attention> {
  const out = new Map<string, Attention>();
  for (const mark of all.values()) if (markPlace(mark) === "code") out.set(mark.workspaceId!, louder(out.get(mark.workspaceId!), mark.attention));
  return out;
}

function byTask(all: ReadonlyMap<string, AttentionMark>): Map<string, Attention> {
  const out = new Map<string, Attention>();
  for (const mark of all.values()) if (markPlace(mark) === "tasks") out.set(mark.taskId!, louder(out.get(mark.taskId!), mark.attention));
  return out;
}

function byChat(all: ReadonlyMap<string, AttentionMark>): Map<string, { agentId: string | null; attention: Attention }> {
  const out = new Map<string, { agentId: string | null; attention: Attention }>();
  for (const mark of all.values()) {
    if (!mark.chatId) continue;
    out.set(mark.chatId, { agentId: mark.agentId, attention: louder(out.get(mark.chatId)?.attention, mark.attention) });
  }
  return out;
}

/** Forget everything (tests). */
export function resetAttention(): void {
  seen.clear();
  awaitingReview.clear();
  reviewed.clear();
  marks = new Map();
  workspaces = new Map();
  chats = new Map();
  tasks = new Map();
  ptysInView = new Map();
  workspaceInView = null;
  taskInView = null;
  changed();
}
