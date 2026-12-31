import path from "node:path";
import type { AuditEvent } from "../../shared/security.js";
import type { BrowserCommand } from "../../shared/browser.js";
import type { AgyOrchestratorConfig } from "../../shared/launch-options.js";
import type { TaskChecklistItem } from "../../shared/task-graph.js";
import type { VibyReminder } from "../../shared/reminders.js";
import { cutText } from "../../shared/text.js";
import type { TerminalLook } from "../../shared/terminal-look.js";
import type { Arrival } from "../arrivals.js";
import type { ComputerUseDriver } from "../computer-use.js";
import type { RunFiles } from "../runs.js";
import type { ExecuteBlocker } from "../tasks.js";
import type { AgentTier, CodeWorkbenchEvent, Routine, RunMeta, RunOrigin, Schedule, Settings, Task, ChatRecord, VibyWebKeyService } from "../types.js";
import type { Writer } from "../checkout.js";
import type { ReplyLog, ReplyOf, TakenBy } from "../replies.js";
import type { SessionLog } from "../session-ids.js";
import type {
  LeftAloneReason,
  RestoreFileAction,
  RestoreItem,
  RestorePick,
  RunRestoreAvailability,
  RunRestorePreview,
  RunRestoreResult,
  RunRestoreUndoResult,
} from "../snapshots.js";
import type { WatchEntry, WatchReport } from "../../shared/watch.js";
import type { PlanSummary } from "../plans.js";
import type { FoundSwarm, SwarmQuery } from "./swarms.js";
import type { Waiting } from "./turns.js";

export type { LeftAloneReason, RestoreFileAction, RestoreItem, RestorePick, RunRestoreAvailability, RunRestorePreview, RunRestoreResult, RunRestoreUndoResult };
export type { TaskChecklistItem };

// ------------------------------------------------------------------ host contract

export interface SpawnRequest {
  cwd: string;
  argv: string[];
  /** Ephemeral per-spawn environment variables (Local AI overrides or multi-account env vars; null unsets inherited keys). */
  env?: Record<string, string | null>;
  /** Run directory the PTY host writes scrollback, the final screen, and a text transcript into. */
  runDir: string | null;
  /** Pasted once the CLI has drawn its UI and gone quiet. */
  pasteInput: string | null;
  cols?: number;
  rows?: number;
}

export interface DeskHost {
  spawn(request: SpawnRequest): Promise<{ ptyId: string; pid: number; ptyToken?: string }>;
  /** Paste text into a live session and press Enter, or (`enter` false) leave it there for a person to send. */
  send(ptyId: string, text: string, enter?: boolean): Promise<void>;
  /** Write raw keystrokes directly to a live PTY (e.g. answering an interactive TUI prompt). */
  write?(ptyId: string, data: string): Promise<void>;
  /** What a live terminal shows now, as plain text, with its scrollback. */
  screen?(ptyId: string): Promise<string>;
  /** Whether the CLI in a terminal has started (a copy's setup command is over) and takes pasted text. */
  ready?(ptyId: string): Promise<boolean>;
  /** What a live terminal shows now, row by row, with its cursor and what its program says about itself; null once it has ended. */
  look?(ptyId: string): Promise<TerminalLook | null>;
  /**
   * Press a key, but only if these rows are still on the screen, one under the other and with the
   * cursor in them, and the program hasn't said it is blocked: the look and the key are one step,
   * so an approval prompt that opened in between can't take the Enter. With `menu` the rows are
   * such a prompt, from its question to its last answer: the key is for that one and no other, and
   * can be Up or Down as well. False when the key wasn't pressed.
   */
  press?(ptyId: string, key: string, rows: readonly string[], menu?: boolean): Promise<boolean>;
  /** The foreground process in a shell pane right now (not the 1s poll). */
  foreground?(ptyId: string): Promise<{ known: boolean; argv: string[] | null; cwd: string | null }>;
  /**
   * The answer to a prompt sent at or after `since`, from the CLI's own session log; null on abort or
   * timeout. With `exact`, only the answer of the turn that took these words, however long that turn
   * is, and never the answer to something else sent there.
   */
  watchReply?(opts: { kind: ReplyLog; cwd: string; altCwd?: string | null; since: number; words: string; exact?: boolean; signal: AbortSignal }): Promise<string | null>;
  /**
   * Where a message typed into a CLI since `since` is, by that CLI's own log: "taken" once a turn
   * has it, "queued" while the CLI holds it for later, null when the log doesn't show it (yet).
   * `find` is words only that message has, such as its id.
   */
  arrived?(opts: { kind: ReplyLog; cwd: string; altCwd?: string | null; since: number; find: string }): Promise<Arrival | null>;
  /**
   * One look, by the CLI's own log, at the turn that took a message typed since `since`: all that
   * turn was sent, and its last message once it has one. Null when no log shows a turn that has it.
   * `words` is words only that message has.
   */
  turnOf?(opts: { kind: ReplyLog; cwd: string; altCwd?: string | null; since: number; words: string }): Promise<TakenBy | null>;
  /**
   * The CLI's latest finished answer in `cwd`, from its own session log, if it left one since `since`.
   * With `of`, the newest answer in one run's own session, and null when it can't be told which that
   * is: another CLI's answer in the same folder is never given instead.
   */
  lastReply?(opts: { kind: ReplyLog; cwd: string; altCwd?: string | null; since: number; words?: string; of?: ReplyOf }): Promise<string | null>;
  /** The session logs a CLI has written in `cwd` since `since`, with when each last changed (core/session-ids.ts). */
  sessionLogs?(opts: { kind: ReplyLog; cwd: string; since: number }): Promise<SessionLog[]>;
  /** Resolve exact CLI session ID directly from a live PTY process tree (argv + open file descriptors). */
  resolveProcessSessionId?(pid: number, engineId: string, cwd: string, startedMs: number): Promise<string | null>;
  /** The sub-agents a CLI started in a folder, from the logs it keeps of them (ZERG MODE). */
  swarms?(query: SwarmQuery): Promise<FoundSwarm[]>;
  kill(ptyId: string): Promise<void>;
  /** Turns syncing a saved agent or skill with the paired machines on or off (Settings → Sync). */
  syncLibrary?(kind: "agent" | "skill", id: string, on: boolean): Promise<void>;
  /** Record a shell's terminal into a run folder from now on, or (null) stop and write its files. */
  record(ptyId: string, runDir: string | null): Promise<void>;
  resolveBin(bin: string): string | null;
  notify(note: { title: string; body: string; runId?: string; taskId?: string; routineId?: string }): void;
  /**
   * One of Viby's reminders came due: shows it on the desktop, and answers with what it says, in the
   * window's language, for the conversation and a call.
   */
  reminder?(item: { reminder: VibyReminder; workspace: string | null }): string;
  /** A CLI's question to Viby waits for the person. `passed`: what they have to decide, when Viby left it to them. */
  asked?(question: { engine: string; workspace: string; text: string; passed?: string }): void;
  /** Something waits for the person on Viby's watch. */
  watchNeeds?(entry: WatchEntry): void;
  /** Viby's watch is over: says so on the desktop, and answers with the report and one sentence for a call, in the window's language. */
  watchEnded?(report: WatchReport): { text: string; short: string };
  /** The lock holds back what goes on by itself (Settings → Security). */
  remotePaused?(): boolean;
  /** Request a finished or failed sound for a run outside a muted workspace. */
  finished?(run: { runId: string; origin: RunOrigin; outcome: "ok" | "failed" | "stopped" }): void;
  snapshotGit(cwd: string, startHead: string | null): Promise<string>;
  gitHead(cwd: string): Promise<string | null>;
  /**
   * Take the window to a place in it (a view, a workspace, a terminal in Code, or a specific
   * agent/task/routine/skill/chat/run/settings section), as a notification's click does.
   * It is brought to the front too unless `raise` is false.
   */
  show?(
    route: {
      view: string;
      workspaceId?: string;
      ptyId?: string;
      copyId?: string;
      runId?: string;
      agentId?: string;
      tab?: string;
      chatId?: string;
      taskId?: string;
      routineId?: string;
      skillId?: string;
      section?: string;
      filter?: string;
    },
    raise?: boolean,
  ): void;
  /** Drive the browser dock (reload, back, forward, stop). */
  dockCommand?(command: "back" | "forward" | "reload" | "stop"): void;
  /** Open a URL in the dedicated Browser view (Viby's default browser surface). */
  browserOpen?(url: string, opts?: { newTab?: boolean }): void;
  /** Drive the dedicated Browser view (back, forward, reload, stop, zoom, tabs, etc.). */
  browserCommand?(command: BrowserCommand): void;
  /** Drive Code's side panel, browser preview URL, or pane layout. */
  codeWorkbench?(event: CodeWorkbenchEvent): void;
  /** Open a local folder in the desktop file manager. */
  openFolder?(folderPath: string): Promise<void>;
  /** Copy plain/markdown text to the system clipboard. */
  writeClipboard?(text: string): void;
  /** Trigger an app update check and return a short summary. */
  checkUpdates?(): Promise<string>;
  /** Formatted plan limits and token usage summary for Viby's `inspect` step. */
  quotas?(): Promise<string>;
  /** The plan limits as they were last read; null while Settings has them off. */
  plans?(): Promise<PlanSummary | null>;
  /** Live voice, STT and TTS status on this machine, for Viby's context and `inspect` step. */
  voiceStatus?(): {
    ready: boolean;
    recorder: string | null;
    server: string | null;
    cli: string | null;
    sherpa?: string | null;
    model: string | null;
    models: string[];
    modelDir: string;
    language: string;
    piper: string | null;
    voices: string[];
    speaker: string | null;
    voiceDir: string;
    download: { kind: "model" | "voice" | "sherpa"; id: string; received: number; total: number } | null;
    downloadError: string | null;
  };
  /** Start downloading a pinned STT model, Piper voice, or sherpa-onnx runtime from Viby's `settings` step. */
  voiceDownload?(kind: "model" | "voice" | "sherpa", id: string): void;
  /** Cancel an active voice model/runtime download from Viby's `settings` step. */
  voiceStopDownload?(): void;
  /** Login autostart state and setter, for Viby's `settings` step. */
  autostart?: { get(): boolean; set(on: boolean): boolean };
  /** Write a privacy-safe single-line Viby diagnostic event to the app log (never prompts or output). */
  logDiagnostics?(line: string): void;
  /** Write a non-fatal warning to the app log (never prompts or output). */
  logWarn?(line: string): void;
  /** Desktop + app UI computer-use observation and control driver. */
  computer?: ComputerUseDriver;
  /** An agent proposed a line for its memory (`vibeforge remember`); it waits for the person to keep or drop it. */
  memoryProposed?(item: { agentId: string; agentName: string; note: string; flagged: boolean; waiting: number }): void;
  /** Record a security audit event in the local 0o600 JSONL audit log. */
  audit?(event: Omit<AuditEvent, "id" | "at">): void;
  /** True when Strict Offline / Zero-Network Mode is enabled. */
  isStrictOffline?(): boolean;
  /** One search service's key as settings.json holds it (the keyring sentinel when sealed), resolved to the key itself. */
  webSearchKey?(stored: string, service: VibyWebKeyService): string;
  /** True when App Lock + Step-Up Auth are both active (blocks autonomous Viby elevation). */
  isStepUpActive?(): boolean;
  /** True if at least one working unlock method (passcode or enabled+available system auth) exists. */
  canUnlock?(override?: { systemAuthEnabled?: boolean }): boolean;
  /**
   * Settings were saved from inside the service (a Viby settings step), not through the window: what
   * a save from Settings does afterwards is done for these too (a new pairing code goes into the keyring).
   */
  settingsSaved?(saved: Settings): void;
}

/** A run the last close of VibeForge cut off, as the window offers it back. */
export interface CutOffRun {
  runId: string;
  title: string;
  origin: RunOrigin;
  engine: string;
  workspaceId: string | null;
  /** The Code pane it ran in, when it ran in one. */
  paneId: string | null;
  chatId: string | null;
  taskId: string | null;
  /** Its exact session is known, so Continue reopens that one and not the folder's latest. */
  exact: boolean;
  /** Viby keeps watch over it, which goes on: it is opened again without asking. */
  watched?: boolean;
}

export interface DeskOptions {
  configRoot: string;
  dataRoot: string;
  /** The home folder voice models and themes are looked for in; the person's own unless a test gives another. */
  home?: string;
  appStartedAt: Date;
  now: () => Date;
  host: DeskHost;
}

// ------------------------------------------------------------------ inputs and views

export interface AgentInput {
  id?: string;
  name: string;
  engine: string;
  brief: string;
  places: string[];
  skills?: string[];
  allowRoutines?: boolean;
  goodAt?: string;
  tier?: AgentTier;
  model?: string;
  effort?: string;
  cliMode?: string;
  agyOrchestrator?: AgyOrchestratorConfig | null;
}

export interface SkillInput {
  id?: string;
  name: string;
  description?: string;
  body?: string;
}

export interface RoutineInput {
  id?: string;
  name: string;
  agentId: string;
  enabled?: boolean;
  schedule: Schedule;
  prompt?: string;
  notify?: boolean;
  /** Per-run time limit in minutes; null for none. Left out: a new routine gets 120, a saved one keeps its own. */
  timeoutMinutes?: number | null;
  /** Work in a separate git worktree of the agent's folder. */
  isolated?: boolean;
  /** Start even while another coding CLI is busy in the agent's folder. */
  shareCheckout?: boolean;
  /** Optional target folder chosen from the agent's allowed folders (null/empty resets to first folder). */
  cwd?: string | null;
  /** Optional CLI override when running with a different CLI than the agent's own. */
  engine?: string | null;
  /** Optional model override before the first prompt. */
  model?: string | null;
  /** Optional reasoning effort override before the first prompt. */
  effort?: string | null;
  /** Optional CLI mode override before the first prompt. */
  cliMode?: string | null;
  /** Optional Antigravity Orchestrator config override. */
  agyOrchestrator?: AgyOrchestratorConfig | null;
  /** Upstream task IDs that must reach "done" before this task is unblocked. */
  blockedBy?: string[];
  /** Acceptance checklist items for this task. */
  checklist?: TaskChecklistItem[];
}

export interface TaskInput {
  /** The task to change; what isn't given stays as it is. Without one, a new task is written. */
  id?: string;
  title?: string;
  body?: string;
  agentId?: string | null;
  workspaceId?: string | null;
  /** Work in a separate git worktree of the workspace. */
  isolated?: boolean;
  /** Start even while another coding CLI is busy in the workspace. */
  shareCheckout?: boolean;
  /** Optional CLI override when running with a different CLI than the agent's own. */
  engine?: string | null;
  /** Optional model override before the first prompt. */
  model?: string | null;
  /** Optional reasoning effort override before the first prompt. */
  effort?: string | null;
  /** Optional CLI mode override before the first prompt. */
  cliMode?: string | null;
  /** Optional Antigravity Orchestrator config override. */
  agyOrchestrator?: AgyOrchestratorConfig | null;
  /** Upstream task IDs that must reach "done" before this task is unblocked. */
  blockedBy?: string[];
  /** Acceptance checklist items for this task. */
  checklist?: TaskChecklistItem[];
}

export interface TermSize {
  cols?: number;
  rows?: number;
}

export interface RunView extends RunMeta {
  live: boolean;
  ptyId: string | null;
}

export interface RoutineView extends Routine {
  agentName: string | null;
  issues: string[];
  stillRunning: boolean;
  /** True when a live run of this routine stopped on a question and stayed open for the person. */
  needsInput: boolean;
  description: string;
  nextFires: string[];
  lastRun: RunView | null;
  /** Recent runs for this routine, newest first, for the routine's run list. */
  recentRuns: RunView[];
  /** False when the routine file points its copy somewhere other than its own worktree. */
  copyOwned: boolean;
  /** Name of the routine's target workspace or folder, for Apply labels. */
  workspaceName: string | null;
  /** Its latest runs that failed in a row. */
  failStreak: number;
  /** Failed often enough in a row (ROUTINE_FAILING) to glow on Routines and Home. */
  failing: boolean;
  /** Other coding CLIs in the routine's folder right now (none when `isolated` is on). */
  writers: Writer[];
  /** A due slot or Run now waiting for the folder, and who it waits for. */
  waiting: Waiting | null;
}

export interface TaskView extends Task {
  lastRun: RunView | null;
  blocker: ExecuteBlocker | "engine-missing" | null;
  /** False when the task file points its copy somewhere other than its own worktree. */
  copyOwned: boolean;
  /** Other coding CLIs in the task's workspace right now (none for a task in its own copy). */
  writers: Writer[];
  /** Execute waiting for the workspace, and who it waits for. */
  waiting: Waiting | null;
  /** Unfinished upstream dependencies blocking this task, or null when none are pending. */
  depBlocked?: { pendingIds: string[]; pendingTitles: string[] } | null;
}

/** What came of sending words to a task's open CLI. */
export interface TaskSaid {
  /** What it is asking, when it sits on a question that Enter would answer: nothing was sent. */
  asking: string | null;
}

/** What a task's CLI said last. */
export interface TaskAnswer {
  text: string;
  /** VibeForge can't read this CLI's log, so this is the end of its screen. */
  fromScreen: boolean;
}

export interface ChatView extends ChatRecord {
  live: boolean;
  ptyId: string | null;
  lastRun: RunView | null;
}

export interface RunBundle {
  run: RunView;
  files: RunFiles;
  restore: RunRestoreAvailability;
}

export interface Launched {
  runId: string;
  ptyId: string;
}

/** Execute or Run now found another coding CLI busy in the folder: it starts once that one is quiet. */
export interface Queued {
  queued: true;
  /** Who it waits for. */
  behind: string[];
}

export interface SendResult extends Launched {
  chatId: string;
  /** True when the send started a new process instead of typing into a live one. */
  started: boolean;
  note: string | null;
}

export interface SchedulePreview {
  valid: boolean;
  description: string;
  next: string[];
}

export const TWO_DAYS_MS = 2 * 24 * 60 * 60 * 1000;
export const REVIEW_ORIGINS: RunOrigin[] = ["routine", "task", "agent-chat", "code"];
/** A CLI typed into a shell that ends this quickly without changing anything (`claude --version`) isn't kept. */
export const BLIP_MS = 5000;
/**
 * How long a delete can be undone. The toast that offers Undo goes sooner; this is the margin.
 * After it, or when the app closes, the files are removed for good.
 */
export const UNDO_MS = 30_000;

/** What a delete hands back: the token that undoes it. */
export interface Deleted {
  undo: string;
  /** A task's copy was left on disk because its path wasn't the task's own worktree. */
  copyLeft?: boolean;
}

/**
 * Result of `vibeforge remember "<one line>"` from an agent's terminal: the line is proposed, and
 * waits for the person. `already` says it was there before (waiting, or in memory) and wasn't added again.
 */
export type RememberResult =
  | { ok: true; agent: string; note: string; flagged: boolean; waiting: number; already?: "waiting" | "memory" }
  | { ok: false; error: string };

/** Written on a patch that could not be taken at exit, because the app was already gone. */
export const LATE_PATCH_NOTE = "# Saved when VibeForge next opened, because it closed during this run.\n";

export const BLOCKER_TEXT: Record<ExecuteBlocker | "engine-missing", string> = {
  "missing-agent": "Assign an agent first.",
  "missing-workspace": "Pick a workspace first.",
  "outside-places": "That workspace is not one of the agent's allowed folders.",
  "engine-missing": "The agent's CLI is not on PATH.",
};

export function normalizePlaces(places: readonly string[]): string[] {
  const out: string[] = [];
  for (const place of places) {
    if (typeof place !== "string" || !place.trim()) continue;
    const resolved = path.resolve(place.trim());
    if (!out.includes(resolved)) out.push(resolved);
  }
  return out;
}

export function titleFromPrompt(text: string): string {
  const line = text.trim().split("\n").find((item) => item.trim()) ?? "Chat";
  const clean = line.replace(/\s+/g, " ").trim();
  return clean.length > 48 ? `${cutText(clean, 47).trimEnd()}…` : clean;
}

export const DEFAULT_CHAT_TITLE = "New chat";

/** What a tidy-up of the run folders did. */
export interface RunUpkeep {
  compressed: number;
  removed: number;
  /** Bytes given back to the disk. */
  freed: number;
}

/** Where VibeForge's disk space goes, for Settings. Bytes. */
export interface StorageSummary {
  dataRoot: string;
  runs: number;
  runCount: number;
  /** Whisper models and Piper voices VibeForge downloaded. */
  voice: number;
  logs: number;
  /** Chats without an agent work in folders here. */
  scratch: number;
}

/** A run found by search, with the words around the match (see SNIPPET_OPEN in store.ts). */
export interface RunHit extends RunView {
  snippet: string;
}

/** Git state and recent run timestamp for a workspace in Code's workspace list. */
export interface WorkspaceSummary {
  exists: boolean;
  git: boolean;
  branch: string | null;
  dirty: number;
  ahead: number;
  behind: number;
  lastRunAt: string | null;
  lastCommitAt: string | null;
}

