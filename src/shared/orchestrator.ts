// The Orchestrator's plans as both sides see them: the main process makes and carries them out
// (src/core/orchestrator.ts), the window shows them and lets a person fix one before Go. No Node
// here, so the window can check a step the same way the main process does.

import { copySetupChange } from "./copy-setup.js";
import type { EngineRow, OrchestratorMode } from "../core/types.js";
import type { en } from "../ui/i18n/en.js";
import { cliModes, isAgyOrchestratorRow, launchKind, validateLaunchConfig, type AgyOrchestratorConfig, type PlannerModel } from "./launch-options.js";
import {
  inspectsProblems,
  inspectsStorage,
  isClearWord,
  normalizeAgentAction,
  normalizeChatAction,
  normalizeMemoryAction,
  normalizeReminderAction,
  normalizeRoutineStepAction,
  normalizeRunAction,
  normalizeSkillAction,
  normalizeTalkAction,
  normalizeWatchAction,
  normalizeTaskStepAction,
  normalizeWorkspaceAction,
  parseOptions,
  parseRoutineSchedule,
  parseTaskStatus,
  SESSION_BULK_TALK_ACTIONS,
} from "./orchestrator-actions.js";
import { inspectsQuotas, keySequenceFor, parseWorkbenchAction } from "./orchestrator-intel.js";
import type { VibyObjective } from "./orchestrator-objective.js";
import { inspectsSettings, resolveSettingsStep, type PlanSettingsContext, type SettingsDetail } from "./orchestrator-settings.js";
import { computerStepIssue } from "./computer-use.js";
import type { VibyReaction } from "./reactions.js";
import { wantsAnswer, type MessageKind } from "./messages.js";
import type { Doing } from "./waits.js";
import { parseWatchAllowOption, WATCH_EXTRAS, type WatchView } from "./watch.js";
import type { LiveRequestBinding, MissedProactiveCall, WatchRule } from "./proactive-voice.js";
import { describeScheduleIssue, parseLeads, parseReminderTime, type VibyReminder } from "./reminders.js";
import { webStepIssue } from "./web.js";

export * from "./computer-use.js";
export * from "./orchestrator-actions.js";
export * from "./orchestrator-fuzzy.js";
export * from "./orchestrator-intel.js";
export * from "./orchestrator-objective.js";
export * from "./orchestrator-reflex.js";
export * from "./orchestrator-repair.js";
export * from "./orchestrator-risk.js";
export * from "./orchestrator-settings.js";
export * from "./web.js";

/**
 * start, tell, stop: a CLI (or an agent). workspace: make, rename, move, or remove a workspace.
 * apply, discard: a copy waiting for review. show: a running CLI, workspace, view, or specific item.
 * read: what a running CLI last answered, shown on the card and read out in a call.
 * inspect: read a CLI's screen/reply, a copy's diff, a workspace's git status/files/branches, quotas, settings, storage, or an agent/skill/routine/task/chat/run.
 * key: send a keystroke/answer (yes, no, enter, escape, option number) to an interactive TUI prompt.
 * shell: open a shell terminal or run a command in a workspace.
 * workbench: folders, git branches, browser dock, panes, diffs, undo last delete, or marking runs reviewed.
 * settings: change VibeForge settings, rail, custom CLIs, Viby's own planner/model/effort, and voice/STT models.
 * lookup: search runs, git branches and project folders on disk.
 * web: search the web, or read one public page (read-only; what comes back is untrusted information).
 * task: create, edit, delete, run, continue, stop, move status, apply/discard copy, or hand off tasks.
 * routine: create, edit, delete, schedule, attach agent/task, run, pause/resume, or cancel wait on routines.
 * agent: create, edit, delete, manage folders/skills, or read/write/clear memory of saved agents.
 * skill: create, edit, delete skills and attach/detach agents.
 * chat: create, send messages to, continue, stop, rename, switch CLI, or delete plain/agent chats.
 * run: continue, stop, mark reviewed/unreviewed, hand off a run, or tidy run storage.
 * talk: coordinate live CLIs (start review loop, send draft between panes, stop talk, start held handed-out tasks, answer a question, change a waiting message, let it go or take it back).
 * watch: keep watch over running CLIs while the person is away (src/shared/watch.ts), change that watch, or end it.
 * verify: run a test/build/lint check in a workspace or copy and auto-nudge a live CLI to fix failures.
 * memory: append, set, or clear Viby's own durable plain-text memory (~/.config/vibeforge/viby.md).
 * reminder: create, edit, snooze, finish or delete a reminder that alerts the person at a time (src/shared/reminders.ts).
 */
export type OrchestratorStepKind =
  | "start"
  | "tell"
  | "stop"
  | "workspace"
  | "apply"
  | "discard"
  | "show"
  | "read"
  | "inspect"
  | "key"
  | "shell"
  | "workbench"
  | "settings"
  | "lookup"
  | "task"
  | "routine"
  | "agent"
  | "skill"
  | "chat"
  | "run"
  | "talk"
  | "watch"
  | "verify"
  | "memory"
  | "reminder"
  | "computer"
  | "web"
  | "adopt"
  | "command";

/** Every kind of step, for checking what a planner wrote. */
export const STEP_KINDS: readonly OrchestratorStepKind[] = [
  "start",
  "tell",
  "stop",
  "workspace",
  "apply",
  "discard",
  "show",
  "read",
  "inspect",
  "key",
  "shell",
  "workbench",
  "settings",
  "lookup",
  "task",
  "routine",
  "agent",
  "skill",
  "chat",
  "run",
  "talk",
  "watch",
  "verify",
  "memory",
  "reminder",
  "computer",
  "web",
  "adopt",
  "command",
];

/** Why a step can't run as it stands; the plan card asks the person to fix it. */
export type StepIssue =
  | "workspace"
  | "engine"
  | "engineMissing"
  | "target"
  | "prompt"
  | "effort"
  | "options"
  | "folder"
  | "copy"
  | "schedule"
  | "name"
  | "reminder"
  | "message";

/** A workspace a plan makes, until its step has run: later steps name it by this id. */
export const PLANNED_PREFIX = "new:";
export const plannedId = (stepId: string) => `${PLANNED_PREFIX}${stepId}`;

export interface OrchestratorStep {
  id: string;
  kind: OrchestratorStepKind;
  /** start: the CLI to open. */
  engineId: string;
  /** start, task: a saved VibeForge agent when one was named. */
  agentId?: string;
  /** start, task: the workspace it works on. */
  workspaceId: string;
  /** start: the new branch, in its own copy of the workspace. Empty when the folder isn't a git repository. */
  branch: string;
  /** start: its first instruction. tell: the message. read: "all" for the whole answer, empty for the start of it. */
  prompt: string;
  /** tell, stop, read: the terminal. */
  target: string;
  /** What the plan named, for a workspace, engine or terminal VibeForge couldn't find. */
  asked: string;
  /** settings: what it saves, line by line, when one line can't hold it (a CLI's arguments, a command, a path). */
  details?: SettingsDetail[];
  state: "planned" | "running" | "done" | "failed" | "skipped";
  /** Why it failed: the main process's own message. */
  error: string | null;
  /** start: the terminal it opened, and the workspace that terminal is in (the copy's). */
  ptyId: string | null;
  runId?: string | null;
  openedWorkspaceId: string | null;
  /** start: its own copy (a MaestroCopy's id), made when it ran in a git workspace on a branch. */
  copyId?: string | null;
  /** start: what became of that copy, once a person applied or discarded it. */
  outcome?: "applied" | "discarded" | null;
  /** start: the model and reasoning effort it starts with; empty keeps the CLI's own. */
  model?: string;
  effort?: string;
  /** start / task / routine / chat: optional CLI execution/permission mode flag. */
  cliMode?: string;
  /** start / agent / task / routine / chat: Antigravity CLI Orchestrator mode (Planner + Executor). */
  agyOrchestrator?: AgyOrchestratorConfig;
  /** Explicit validation error message when a pre-launch combo is invalid (never silently falls back). */
  issueDetail?: string;
  /** start: on the job with a swarm of sub-agents, each CLI in its own way (launch-options.ts swarmWay). */
  swarm?: boolean;
  /** start / adopt: enable per-session Viby auto-reply immediately after launch (before any status card exists). */
  autoReply?: boolean;
  /** Authoritative postcondition verification status set after carrying out this step. */
  verified?: boolean;
  /** Human-readable postcondition verification summary for this step. */
  verification?: string;
  /** Fine-grained execution/verification lifecycle state (planned, launched, attached, working, waiting, completed, blocked, skipped, failed). */
  lifecycleState?: string;
  /** Discrepancy detail when observed runtime/UI state disagrees with requested step outcome. */
  discrepancy?: string;
  /** start, on a branch: files changed in the workspace and not committed, which the copy won't have. */
  dirty?: number;
  /** workspace: its name, the folder it is (made if missing), and whether to `git init` a folder it makes. */
  name?: string;
  folder?: string;
  git?: boolean;
  /** apply: how it went, when there's more to say than done (conflicts to sort out). */
  result?: string | null;
  /** discard: the token that undoes it, while it can be undone. */
  undo?: string | null;
  /** read: what that CLI last answered, as it wrote it. It stays on this machine: the planner is never sent it. */
  reply?: string;
  /** show: a view of the window (SHOW_VIEWS), when it shows one instead of a terminal or a workspace. */
  view?: string;
  /** Wait for the preceding step's terminal turn to finish before carrying this step out. */
  after?: boolean;
  /** The same message as the step before it, to one more CLI: they go out together. */
  also?: boolean;
  /** Sub-action for multi-operation step kinds (agent, routine, task, skill, workspace, chat, run, talk). */
  action?: string;
  /** Short description (skill description, agent goodAt). */
  description?: string;
  /** Routine schedule (5-field cron, interval like "every 30 minutes", or natural phrase). */
  schedule?: string;
  /** Task id attached to a routine step. */
  taskId?: string;
  /** Status, target index, or sub-mode (e.g. task status "todo" | "review" | "done"). */
  status?: string;
  /** Allowed folder paths or planned workspace ids (for agent steps). */
  places?: string[];
  /** Skill ids attached to an agent step. */
  skills?: string[];
  /** Agent ids attached to a skill step, the secondary target PTY id of a talk step, or the terminals a watch step covers. */
  agents?: string[];
  /** Raw options string ("notify=false, shareCheckout=true, isolated=true, tier=strong"). */
  options?: string;
  /** Deep-link route extras for `show` steps (e.g. agentId, tab, taskId, routineId, skillId, chatId, runId, section). */
  route?: Record<string, string>;
  /**
   * computer: why Viby's computer use won't press what this step aims at, found by VibeForge when the
   * plan was made (one of its own controls: Settings, approvals, review copies, a confirmation, a
   * terminal, Viby's box). Never from the planner. The step waits for Go, and is refused when it runs.
   */
  offLimits?: string;
  /**
   * computer, on the desktop: the window a step that acts in a named window was matched to when the
   * plan was made, shown on the card. The step fails if that window is gone or now shows another title.
   */
  window?: { address: string; title: string; class: string };
}

/** The views a show step can open: the window's own names for them. */
export const SHOW_VIEWS = ["home", "agents", "code", "chat", "tasks", "routines", "skills", "runs", "orchestrator", "browser", "remote", "settings"] as const;

/** Where the person is in the window when they speak to Viby: the view, and in Code the workspace and the terminal with focus. */
export interface Looking {
  view: string;
  workspaceId?: string;
  ptyId?: string;
}

/**
 * A start step's own copy of its workspace, made the way a task's is: a git worktree in
 * VibeForge's worktrees folder on a `vibeforge/` branch, opened as a workspace of its own. Like a
 * task's, it waits for a person: its changes to review, then Apply into the workspace it came
 * from, or Discard (with Undo), which takes the copy, its branch and its workspace away.
 */
export interface MaestroCopy {
  /** Its folder's name under worktrees/, and its branch's after `vibeforge/`. */
  id: string;
  /** The plan step that made it. */
  turnId: string;
  stepId: string;
  engineId: string;
  prompt: string;
  /** The branch name the plan asked for, for its label. */
  name: string;
  /** The workspace it was made from, which Apply brings the changes into. */
  workspaceId: string;
  /** Its own workspace in Code. */
  openedWorkspaceId: string | null;
  at: string;
  /** The worktree, as src/core/worktrees.ts's WorkingCopy: its folder, branch, base commit and repository. */
  path: string;
  branch: string;
  base: string;
  repo: string;
  seeded?: string[];
  /** Files an earlier Apply of only some files brought in, with their content ids then. */
  applied?: Array<{ path: string; id: string }>;
}

/** The fields a plan card can change on a step before Go. */
export type StepPatch = Partial<
  Pick<OrchestratorStep, "engineId" | "agentId" | "workspaceId" | "branch" | "prompt" | "target" | "model" | "effort" | "cliMode" | "swarm" | "autoReply" | "name" | "folder" | "git" | "description" | "schedule" | "status" | "options">
> & { agyOrchestrator?: AgyOrchestratorConfig | null };

export type OrchestratorProblem = "noEngine" | "failed" | "unreadable" | "timeout" | "stopped" | "signIn";

/** A word from VibeForge itself about a CLI Maestro started or told: its turn ended, it closed, or it is blocked on a prompt. */
export interface MaestroNote {
  kind: "finished" | "ended" | "waiting" | "status" | "question";
  /** A question: the id of its message, which is kept until it has its answer (src/shared/inbox.ts). */
  question?: string;
  /** Its answer, and whose it is. `lost`: nothing shows that it arrived ("unsure"), or it never went in ("unsent"). */
  answer?: { by: "viby" | "person"; text: string; lost?: "unsure" | "unsent" };
  /**
   * Live desktop controls only. Never saved or used as authorization. `pending`: the question is
   * open. `alone`: Viby sees to it now without the person, on watch or with Auto-reply on. `passed`:
   * what the person has to decide first, in Viby's words. `limited`: Viby has set about answering
   * its CLI this often by itself and may do so no more. `away`: its CLI isn't open.
   */
  crew?: { id: string; auto: boolean; canDraft: boolean; pending: boolean; drafting: boolean; alone?: boolean; draft?: string; failed?: boolean; passed?: string; limited?: number; away?: boolean; review: boolean };
  ptyId: string;
  runId: string | null;
  /** "Claude Code", and where: "VibeForge · fix-tray". */
  engine: string;
  workspace: string;
  workspaceId: string | null;
  /** Its copy, if it works in one, for Review. */
  copyId: string | null;
  /** "2 commits · 3 files changed", when git could say. */
  changes: string | null;
  /** The start of what it answered, when its own log has that. */
  reply?: string | null;
  /** How many commands it started still run, though its turn is over. */
  background?: number;
  /** Full scrubbed reply kept for the Full reply popover when a concise summary is shown inline. */
  fullReply?: string | null;
  /** Concise plain-language answer synthesized for a finished CLI Viby started or messaged. */
  summary?: string | null;
  /** Short reminder of what the person originally asked that CLI to do. */
  asked?: string | null;
}

/** What Viby says or does by itself while a call is on: a note about a CLI, an answer a read step fetched, or ending the call. */
export type VibyWord =
  | { kind: "note"; note: MaestroNote }
  | { kind: "read"; engine: string; workspace: string; reply: string; all: boolean; fromScreen: boolean }
  /** A reminder came due, in the person's language. */
  | { kind: "reminder"; text: string }
  /** Verified multi-step or post-Go completion report spoken on an active call. */
  | { kind: "report"; text: string; turnId?: string }
  | { kind: "problem" }
  | { kind: "hangup" };

export interface OrchestratorCheck {
  id: string;
  kind: "lookup" | "inspect" | "verify" | "web" | "command";
  /** Short target label for the chip ("Claude Code · VibeForge", "auth", "npm test"). */
  label: string;
  summary: string;
  details: string;
  /**
   * The web addresses this finding brought from outside (search results, a page and its links, a
   * terminal or file that was read), as `comparableUrl` gives them: what a later web step may open
   * without Go. Never an address Viby wrote itself and had said back. Missing on a check from
   * before 3.25, which brings none.
   */
  seen?: string[];
  ptyId?: string | null;
  workspaceId?: string | null;
  copyId?: string | null;
  commandId?: string;
  running?: boolean;
  /** True when the check read untrusted external content (web, CLI terminal output, workspace files/diffs) rather than app-owned state. */
  untrusted?: boolean;
}

export interface OrchestratorThreadSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  turnCount: number;
  preview: string;
}

export interface OrchestratorActivity {
  kind: OrchestratorStepKind;
  /** Short target label for the live line ("Claude Code · VibeForge", "fix-tray"). */
  label: string;
}

export type PlanConfirmed = "ran" | "risky" | "read" | "fix";

/** The words for a yes the planner heard (`confirmed` on a turn), in the person's language where the window or a call says them. */
export const CONFIRMED_KEY = {
  ran: "core.orchConfirmedRan",
  risky: "core.orchConfirmedRisky",
  read: "core.orchConfirmedRead",
  fix: "core.orchConfirmedFix",
} as const satisfies Record<PlanConfirmed, keyof typeof en>;

export interface OrchestratorTurn {
  id: string;
  at: string;
  from: "you" | "vibeforge";
  text: string;
  /** Image filenames attached to this turn, saved under dataRoot/orchestrator/images/. */
  images?: string[];
  /** VibeForge's own word about a CLI, not the planner's answer. */
  note?: MaestroNote;
  /** A reminder that came due (its id): VibeForge's own word too, with what it said in `text`. */
  reminderId?: string;
  /** The report of a watch (its id), in `text`. */
  watchId?: string;
  /** A proactive voice call initiated by Watch / Proactive Voice (its call id), with spoken summary in `text`. */
  proactiveId?: string;
  /** Live approval target bound to a proactive call turn so approvals never leak to stale or wrong requests. */
  proactiveBinding?: LiveRequestBinding;
  /** All live bindings captured when multiple concurrent proactive Watch events were grouped. */
  proactiveBindings?: LiveRequestBinding[];
  /** What the person thought of this answer. */
  reaction?: VibyReaction;
  /** Inline inspections or lookups Viby carried out while forming this answer. */
  checks?: OrchestratorCheck[];
  /** A plan: steps, and where it is. "replaced" is a plan the next answer took over. */
  steps?: OrchestratorStep[];
  plan?: "waiting" | "running" | "done" | "cancelled" | "replaced";
  /** What the person's request still needs once these steps have run: Viby goes back for it. */
  remaining?: string;
  /** The request this plan carries out, when it isn't simply the message before it. */
  job?: string;
  /** End the active voice call once this turn (and any plan it runs) has been carried out. */
  hangup?: boolean;
  /**
   * The planner took what the person said as a yes to the plan waiting for Go. "ran": that plan is
   * carried out as it stood. Otherwise this turn puts the same plan back, still waiting for their own
   * Go, and says why: a step changes or stops something ("risky"), it came from what Viby read ("read"),
   * or a step needs something picked first ("fix").
   */
  confirmed?: PlanConfirmed;
  /**
   * The plan is the same as one still waiting that Viby made from what it read (a screen, a file, a
   * diff or a reply): it waits for Go as that one did, though this turn read nothing (decision D1).
   */
  fromReading?: boolean;
  /** Desktop coordinates or focus were established in memory. Never restore those handles from a file. */
  requiresComputerSession?: boolean;
  /** The CLI that gave this answer (an engine id), so its words keep its name after the planner changes. */
  by?: string;
  /** The answer went wrong. `detail` is what the CLI said, if anything. */
  problem?: OrchestratorProblem;
  detail?: string;
}

/** Whether a turn is VibeForge speaking up by itself, rather than part of the back and forth with the planner. */
export function isAside(turn: Pick<OrchestratorTurn, "note" | "reminderId" | "watchId" | "proactiveId">): boolean {
  return Boolean(turn.note || turn.reminderId || turn.watchId || turn.proactiveId);
}

/** Live watch-planner eligibility summary surfaced to the UI and Watch modal. */
export interface WatchStatus {
  /** Configured Settings → Viby → On watch override ("" means same as Viby planner). */
  configuredEngine: string;
  /** Effective engine id that would think on a watch right now. */
  engineId: string;
  /** Human-readable label of the effective watch engine. */
  engineLabel: string;
  /** True when `engineId` can safely run sealed watch turns right now. */
  ready: boolean;
  /** Exact plain-language explanation when `ready` is false. */
  reason?: string;
  /** True when global ~/.codex/AGENTS.md or AGENTS.override.md blocks Codex on watch. */
  codexHasAgentsMd?: boolean;
  /** Watch-capable engines currently available on this machine for one-click switching. */
  eligible: Array<{ id: string; label: string }>;
}

export interface OrchestratorView {
  /** The engine that plans, and whether it is on this machine. */
  engineId: string;
  engineReady: boolean;
  mode: OrchestratorMode;
  /** Waiting for the planning CLI's answer. */
  thinking: boolean;
  /** What Viby is actively checking or carrying out right now, for the thin live status line. */
  activity?: OrchestratorActivity | null;
  turns: OrchestratorTurn[];
  /** Messages between the CLIs, and to Viby, that wait to go in or for their answer, oldest first. */
  messages?: PlanMessage[];
  /** Copies waiting for a person to apply or discard them, oldest first. */
  copies?: MaestroCopy[];
  /** Where a new workspace's folder goes unless a step says otherwise (Settings, or where most are). */
  projectsFolder?: string;
  /** Codex's models here and the effort levels each takes, for the plan card. */
  codexModels?: PlannerModel[];
  /** Active conversation thread id, and saved threads for quick switching/search. */
  activeThreadId?: string;
  threads?: OrchestratorThreadSummary[];
  /** Whether ~/.config/vibeforge/viby.md currently holds non-empty memory. */
  hasMemory?: boolean;
  /** Viby's reminders, the ones showing an alert first, then the soonest. */
  reminders?: VibyReminder[];
  /** The watch that is on. */
  watch?: WatchView;
  /** Whether the configured/effective watch planner can keep watch right now, and eligible alternatives. */
  watchStatus?: WatchStatus;
  /** Missed or suppressed proactive voice calls waiting for review. */
  proactiveMissed?: MissedProactiveCall[];
  /** Number of distilled RambleVibes prompts waiting in Viby's inbox. */
  rambleCount?: number;
  /** Active or most recent durable multi-step orchestration objective for this thread. */
  objective?: VibyObjective | null;
  /** Authoritative per-session auto-reply, watch, and open-question status for live coding CLIs. */
  runningStatuses?: Array<{
    ptyId: string;
    handle: string;
    autoReply: boolean;
    autoReplyPlanner?: string | null;
    linked: boolean;
    watched: boolean;
    openQuestions: number;
  }>;
  /** Set when Local Viby is active and the server's reported context window is smaller than the rules need. */
  localContextWarning?: { contextLength: number; neededTokens: number } | null;
}

/** The engines that can plan: the ones with a headless turn, structured output and a way to turn tools off. */
export function canOrchestrate(row: Pick<EngineRow, "id" | "bin">): boolean {
  return brainKind(row) !== null;
}

/**
 * The planners a Viby picker lists: one per CLI. An engine saved to start the same CLI with its
 * arguments already set ("Claude Code · opus xhigh", runs `claude --model opus --effort xhigh`) is
 * a launch variant for workspaces: the planner menu picks the CLI, and the model and effort menus
 * beside it do the rest. A variant stays listed while it is the planner already picked, so the pick
 * still shows, and when no plain row of that CLI is here, so it can still plan.
 */
export function plannerChoices<T extends Pick<EngineRow, "id" | "bin"> & { args?: readonly string[] }>(engines: readonly T[], picked = ""): T[] {
  const usable = engines.filter((engine) => canOrchestrate(engine));
  const plain = new Set(usable.filter((engine) => !engine.args?.length).map((engine) => brainKind(engine)));
  return usable.filter((engine) => engine.id === picked || !engine.args?.length || !plain.has(brainKind(engine)));
}

export type BrainKind = "grok" | "claude" | "codex" | "agy" | "local";

/**
 * The CLI that plans: the one picked in Settings while it is on this machine; until one is picked
 * (or once it's gone), Grok Build, else the first CLI here that can plan, so a machine with only
 * Claude Code plans with Claude Code. Antigravity CLI plans only when picked manually: Viby's
 * multi-step planning loop is a gray area under Google's Antigravity terms clause (b)
 * (src/shared/antigravity.ts). Empty when none can.
 */
export function plannerFor(picked: string, engines: ReadonlyArray<Pick<EngineRow, "id" | "bin"> & { available: boolean }>): string {
  const usable = engines.filter((engine) => engine.available && canOrchestrate(engine));
  const unasked = usable.filter((engine) => brainKind(engine) !== "agy");
  return (usable.find((engine) => engine.id === picked) ?? unasked.find((engine) => brainKind(engine) === "grok") ?? unasked[0])?.id ?? "";
}

/**
 * Which planner a CLI is: the four frontier labs' own CLIs, each with a headless turn, output held
 * to a JSON schema, and a way to keep it from changing anything. Grok Build, Claude Code, Codex,
 * and Antigravity CLI (Google's, for Gemini).
 */
export function brainKind(row: Pick<EngineRow, "id" | "bin">): BrainKind | null {
  if (row.id === "local") return "local";
  const name = `${row.id} ${row.bin.split("/").pop() ?? row.bin}`.toLowerCase();
  if (/\bgrok\b/.test(name)) return "grok";
  if (/\bclaude\b/.test(name)) return "claude";
  if (/\bcodex\b/.test(name)) return "codex";
  if (/\bagy\b|antigravity/.test(name)) return "agy";
  return null;
}

/** Model names a planner takes without asking it: Claude Code's aliases. The others list theirs. */
export const KNOWN_MODELS: Partial<Record<BrainKind, string[]>> = {
  claude: ["haiku", "sonnet", "opus", "fable"],
};

/**
 * What whisper is told to listen for when someone talks to the Orchestrator, on the desktop or the
 * phone: workspace names are what gets misheard ("Star Ledger", "frontier-halls"), and a few words
 * every request has.
 */
export function orchestratorVoiceWords(
  workspaces: readonly string[],
  extra?: {
    agents?: readonly string[];
    engines?: readonly string[];
    skills?: readonly string[];
    routines?: readonly string[];
    copies?: readonly string[];
    tasks?: readonly string[];
  },
): string[] {
  const wsWords = workspaces.flatMap((name) => [name, name.replace(/[-_.]+/g, " ")]);
  if (!extra) return ["Viby", "Vibey", ...wsWords, "branch", "workspace"];
  const all = [
    "VibeForge",
    "Omarchy",
    "Hyprland",
    ...(extra.agents ?? []),
    ...(extra.engines ?? []),
    ...(extra.skills ?? []),
    ...(extra.routines ?? []),
    ...(extra.copies ?? []),
    ...(extra.tasks ?? []),
    "Viby",
    "Vibey",
    ...wsWords,
  ];
  const deduped = [...new Set(all.map((w) => w.trim()).filter(Boolean))];
  return [...deduped, "branch", "workspace"];
}

/** A saved CLI as a plan's context in the main process has it, arguments and all (see PlanContext.engines). */
export function engineForPlan(row: EngineRow & { available: boolean }): PlanContext["engines"][number] {
  const modes = cliModes(row);
  return {
    id: row.id,
    label: row.label,
    available: row.available,
    bin: row.bin,
    args: [...row.args],
    ...(row.promptArgs ? { promptArgs: [...row.promptArgs] } : {}),
    ...(row.continueArgs ? { continueArgs: [...row.continueArgs] } : {}),
    ...(modes.length ? { modes } : {}),
    ...(isAgyOrchestratorRow(row) ? { isOrchestratorRow: true } : {}),
  };
}

/** Codex's own list of models, kept with each Codex CLI: which effort levels it takes depends on its model. */
export function withModels(row: Pick<EngineRow, "id" | "bin">, models: PlannerModel[] | undefined): { models?: PlannerModel[] } {
  return models?.length && launchKind(row) === "codex" ? { models } : {};
}

/** A message between CLIs, or one to Viby, that waits to go in or for its answer, as Viby is told of it. */
export interface PlanMessage {
  id: string;
  kind: MessageKind;
  /** Who it is from and for: a running CLI's id, "viby", or the name of one that isn't open. */
  from: string;
  to: string;
  /** How long ago it was sent (ms). */
  age: number;
  /** What it waits for, in words. */
  waits: string;
  /** It hasn't gone in yet, so it can still be let through or taken back. */
  inLine?: boolean;
  /** The person's own words, or an answer they or Viby gave: those can be changed while they wait. */
  ours?: boolean;
  /** An answer: the question it is for. */
  answers?: string;
  text: string;
}

export interface PlanContext {
  workspaces: Array<{ id: string; name: string; folder: string; git: boolean; specFiles?: string[] }>;
  /**
   * `bin` tells which model and effort options a CLI takes; without it, none are checked. Its saved
   * arguments are there in the main process, for a settings step that edits the CLI to be shown
   * against; they are never part of what the planner is told.
   */
  engines: Array<{
    id: string;
    label: string;
    available: boolean;
    bin?: string;
    args?: string[];
    promptArgs?: string[];
    continueArgs?: string[];
    models?: PlannerModel[];
    /** Live or cached raw `agy models` IDs for Antigravity rows. */
    agyModels?: readonly string[];
    /** Supported pre-launch CLI modes (e.g. `auto`, `accept-edits`, `plan`). */
    modes?: readonly string[];
    /** True when the CLI row is pinned to an Antigravity Orchestrator entry model in its saved args. */
    isOrchestratorRow?: boolean;
  }>;
  /** Default CLI id when the person asks to start work without naming a specific CLI. */
  defaultEngine?: string;
  running: Array<{
    engineId?: string;
    agentId?: string;
    id: string;
    handle?: string;
    runId?: string | null;
    workspaceId?: string;
    agentName?: string;
    instance?: number;
    model?: string;
    effort?: string;
    swarm?: boolean;
    linked?: boolean;
    autoReply?: boolean;
    autoReplyPlanner?: string | null;
    watched?: boolean;
    openQuestions?: number;
    queuedMessages?: number;
    plannedStepId?: string;
    engine: string;
    workspace: string;
    folder: string;
    working: boolean;
    orchestrated: boolean;
    /** What it was first asked to do, cut short. */
    asked?: string;
    /** Its copy's branch, when it works in one. */
    branch?: string;
    /** Interactive TUI prompt on screen waiting for a person (folder trust, y/n confirmation). */
    waiting?: string;
    /** Conversation-lock error/banner on screen (e.g. "This conversation is open in another app"). */
    locked?: string;
    /** What it is doing, for how long (ms), and how many commands it started still run. */
    doing?: Doing;
    since?: number;
    background?: number;
  }>;
  /** Workspace categories configured in Code, for resolving category actions by name or id. */
  categories?: Array<{ id: string; name: string }>;
  /** Active or most recent durable multi-step objective so continuation turns preserve progress. */
  objective?: VibyObjective | null;
  /** Messages between them, and to Viby, that wait to go in or for their answer, oldest first. */
  messages?: PlanMessage[];
  /** Those of them that wait on each other in a circle, by id. */
  circles?: string[][];
  /** The watch Viby keeps: over which of them (by id), until when (ms), and how many things wait for the person. */
  watch?: Pick<WatchView, "goal" | "until" | "allowed"> & { id?: string; over: string[]; needs: number };
  /** Saved proactive voice Watch rules (conditions & scopes). */
  proactiveRules?: Array<Pick<WatchRule, "id" | "name" | "active" | "naturalText" | "conditions">>;
  /** Currently active proactive voice call (when spoken follow-up is bound to a live request). */
  activeProactive?: {
    callId: string;
    workspace: string;
    workspaceId: string | null;
    summary: string;
    binding?: LiveRequestBinding;
  };
  /** Copies waiting for review (Apply or Discard). */
  copies?: Array<{ id: string; name: string; branch: string; workspace: string }>;
  /** Saved VibeForge agents (teammates with their own brief, memory, skills and engine). */
  agents?: Array<{
    id: string;
    name: string;
    engine: string;
    goodAt?: string;
    places?: string[];
    skills?: string[];
    allowRoutines?: boolean;
    tier?: string;
    model?: string;
    effort?: string;
    cliMode?: string;
    agyOrchestrator?: string;
    /** Structured Antigravity Orchestrator config for saved agents, used to preserve unspecified roles on partial overrides. */
    agyOrchestratorConfig?: AgyOrchestratorConfig;
  }>;
  /** Reusable skills (SKILL.md know-how attached to agents). */
  skills?: Array<{ id: string; name: string; description?: string; agents?: string[] }>;
  /** Tasks on the board. */
  tasks?: Array<{
    id: string;
    title: string;
    status: string;
    workspace?: string;
    workspaceId?: string;
    agent?: string;
    agentId?: string;
    isolated?: boolean;
    hasCopy?: boolean;
    waiting?: boolean;
    /** A CLI handed it out (which one): starting it is the person's call (it waits for Go). */
    askedBy?: string;
  }>;
  /** Scheduled routines. */
  routines?: Array<{
    id: string;
    name: string;
    schedule: string;
    enabled: boolean;
    agent?: string;
    agentId?: string;
    notify?: boolean;
    shareCheckout?: boolean;
    waiting?: boolean;
    running?: boolean;
  }>;
  /** Plain and agent chats. */
  chats?: Array<{ id: string; title: string; engine: string; agent?: string; agentId?: string | null; live: boolean }>;
  /** Recent runs (for continuing, marking reviewed, inspecting, or handing off). */
  runs?: Array<{ id: string; title: string; status: string; engine: string; origin: string; opened: boolean; changes?: string | null; agent?: string }>;
  /** Where a new workspace goes when the person doesn't say. */
  projectsFolder?: string;
  /** Viby's own durable plain-text memory (~/.config/vibeforge/viby.md). */
  memory?: string;
  /** Reminders not done yet, soonest first. */
  reminders?: Array<{ id: string; text: string; due: string; leads: number[]; workspace?: string; showing?: boolean }>;
  /** Distilled RambleVibes prompts waiting in Viby's inbox. */
  rambles?: Array<{ title: string; targetName: string; targetKind: "existing" | "new" | "general" }>;
  /** What VibeForge's integrated Viewer is currently displaying (if open or loaded). */
  viewer?: {
    open: boolean;
    mode: "docked" | "expanded" | "fullscreen";
    path?: string;
    name?: string;
    kind?: string;
    workspaceId?: string;
    count?: number;
  };
  /** Recent generated/viewed local artifacts (non-protected) for conversational "show that in the viewer" resolution. */
  recentArtifacts?: Array<{
    path: string;
    name: string;
    relPath?: string;
    kind: string;
    workspace?: string;
    workspaceId?: string;
    agent?: string;
    source: string;
    ageSec: number;
  }>;
  /** What the person thought of earlier answers, a line each (src/shared/reactions.ts). */
  taste?: string[];
  /** The time the plan is made or checked at, in milliseconds; the clock's when left out. */
  now?: number;
  /** Agents, skills, routines or tasks that are there but couldn't be read, each as why: not missing, so not to be made again. */
  unreadable?: string[];
  /** Viby's own settings, voice/STT models, and VibeForge configuration. */
  settings?: PlanSettingsContext;
}

/**
 * The context a plan's steps are checked against: what is here, plus any workspaces, agents, skills,
 * tasks, routines, chats, categories, or newly started/adopted CLI sessions that earlier steps in
 * the same plan will create, under placeholder ids (`new:<stepId>`).
 */
export function withPlannedWorkspaces(context: PlanContext, steps: readonly OrchestratorStep[]): PlanContext {
  const active = steps.filter((step) => step.state === "planned" || step.state === "running");
  const plannedWs = active.filter((step) => step.kind === "workspace" && (!step.action || step.action === "create"));
  const plannedCats = active.filter((step) => step.kind === "workspace" && normalizeWorkspaceAction(step.action) === "category-create");
  const plannedAgents = active.filter((step) => step.kind === "agent" && step.action === "create");
  const plannedSkills = active.filter((step) => step.kind === "skill" && step.action === "create");
  const plannedTasks = active.filter((step) => step.kind === "task" && (step.action === "create" || step.action === "create-run" || (!step.action && !step.target)));
  const plannedRoutines = active.filter((step) => step.kind === "routine" && step.action === "create");
  const plannedChats = active.filter((step) => step.kind === "chat" && step.action === "create");
  const plannedStarts = active.filter((step) => step.kind === "start" || step.kind === "adopt");
  if (
    !plannedWs.length &&
    !plannedCats.length &&
    !plannedAgents.length &&
    !plannedSkills.length &&
    !plannedTasks.length &&
    !plannedRoutines.length &&
    !plannedChats.length &&
    !plannedStarts.length
  ) {
    return context;
  }
  const workspaces = [
    ...context.workspaces,
    ...plannedWs.map((step) => ({ id: plannedId(step.id), name: step.name ?? "", folder: step.folder ?? "", git: Boolean(step.git) })),
  ];
  const agents = plannedAgents.length
    ? [
        ...(context.agents ?? []),
        ...plannedAgents.map((step) => ({
          id: plannedId(step.id),
          name: step.name ?? "",
          engine: step.engineId,
          places: step.places ?? [],
          ...(step.model ? { model: step.model } : {}),
          ...(step.effort ? { effort: step.effort } : {}),
          ...(step.cliMode ? { cliMode: step.cliMode } : {}),
        })),
      ]
    : context.agents;
  const existingRunningIds = new Set(context.running.map((item) => item.id));
  const synthesizedRunning: PlanContext["running"] = [];
  for (const step of plannedStarts) {
    const id = plannedId(step.id);
    if (existingRunningIds.has(id)) continue;
    existingRunningIds.add(id);
    const ws = workspaces.find((item) => item.id === step.workspaceId);
    const agent = step.agentId ? (agents ?? []).find((item) => item.id === step.agentId) : undefined;
    const engineRow = step.engineId ? context.engines.find((item) => item.id === step.engineId) : undefined;
    const engine = agent?.name || engineRow?.label || step.engineId || (step.kind === "adopt" ? step.asked || "External CLI" : "CLI");
    const effectiveEngineId = step.engineId || agent?.engine || undefined;
    synthesizedRunning.push({
      id,
      ...(effectiveEngineId ? { engineId: effectiveEngineId } : {}),
      ...(step.agentId ? { agentId: step.agentId } : {}),
      ...(agent?.name ? { agentName: agent.name } : {}),
      ...(ws?.id ? { workspaceId: ws.id } : step.workspaceId ? { workspaceId: step.workspaceId } : {}),
      engine,
      workspace: ws?.name ?? "",
      folder: ws?.folder ?? step.folder ?? "",
      working: true,
      orchestrated: true,
      ...(step.branch ? { branch: step.branch } : {}),
      ...(step.prompt ? { asked: step.prompt.slice(0, 120) } : {}),
      ...(step.model ? { model: step.model } : {}),
      ...(step.effort ? { effort: step.effort } : {}),
      ...(step.swarm ? { swarm: true } : {}),
      ...(step.autoReply ? { autoReply: true } : {}),
      plannedStepId: step.id,
    });
  }
  return {
    ...context,
    workspaces,
    ...(synthesizedRunning.length ? { running: [...context.running, ...synthesizedRunning] } : {}),
    ...(plannedCats.length
      ? {
          categories: [
            ...(context.categories ?? []),
            ...plannedCats.map((step) => ({ id: plannedId(step.id), name: (step.name ?? step.prompt ?? "").trim() })),
          ],
        }
      : {}),
    ...(plannedAgents.length ? { agents } : {}),
    ...(plannedSkills.length
      ? {
          skills: [
            ...(context.skills ?? []),
            ...plannedSkills.map((step) => ({ id: plannedId(step.id), name: step.name ?? "", description: step.description ?? "" })),
          ],
        }
      : {}),
    ...(plannedTasks.length
      ? {
          tasks: [
            ...(context.tasks ?? []),
            ...plannedTasks.map((step) => ({
              id: plannedId(step.id),
              title: step.name ?? "",
              status: "todo",
              ...(step.agentId ? { agentId: step.agentId } : {}),
              ...(step.workspaceId ? { workspaceId: step.workspaceId } : {}),
            })),
          ],
        }
      : {}),
    ...(plannedRoutines.length
      ? {
          routines: [
            ...(context.routines ?? []),
            ...plannedRoutines.map((step) => ({ id: plannedId(step.id), name: step.name ?? "", schedule: step.schedule ?? "", enabled: true })),
          ],
        }
      : {}),
    ...(plannedChats.length
      ? {
          chats: [
            ...(context.chats ?? []),
            ...plannedChats.map((step) => ({ id: plannedId(step.id), title: step.name ?? "New chat", engine: step.engineId, live: false })),
          ],
        }
      : {}),
  };
}

/** A workspace's name as a folder's: something, and nothing that would put it somewhere else. */
export function folderNameOk(name: string): boolean {
  const clean = name.trim();
  return clean.length > 0 && clean.length <= 120 && !/[\\/\0]/.test(clean) && clean !== "." && clean !== "..";
}

function folderPathOk(folder: string): boolean {
  const trimmed = folder.trim();
  const stripped = trimmed.replace(/\/+$/, "");
  return Boolean(stripped && stripped !== "~" && (trimmed.startsWith("/") || trimmed.startsWith("~/")) && !trimmed.split("/").includes(".."));
}

function placeOk(place: string, context: PlanContext): boolean {
  const trimmed = place.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith(PLANNED_PREFIX)) return context.workspaces.some((item) => item.id === trimmed);
  return folderPathOk(trimmed);
}

function checkEngine(engineId: string, context: PlanContext): StepIssue | null {
  const engine = context.engines.find((item) => item.id === engineId);
  if (!engine) return "engine";
  if (!engine.available) return "engineMissing";
  return null;
}

function launchConfigCheck(step: OrchestratorStep, context: PlanContext) {
  if (!(step.model || step.effort || step.cliMode || step.agyOrchestrator?.enabled)) return null;
  const engineId = step.engineId || (step.agentId ? context.agents?.find((a) => a.id === step.agentId)?.engine ?? "" : "");
  const engine = engineId ? context.engines.find((item) => item.id === engineId) : undefined;
  if (!engine) return null;
  const bin = engine.bin ?? "";
  if (engine.bin === undefined && launchKind({ id: engine.id, bin }) === null) return null;
  return validateLaunchConfig(
    { ...engine, bin },
    { model: step.model, effort: step.effort, cliMode: step.cliMode, agyOrchestrator: step.agyOrchestrator, agyCatalog: engine.agyModels },
  );
}

function checkOptionalLaunch(step: OrchestratorStep, context: PlanContext): StepIssue | null {
  const engineErr = step.engineId ? checkEngine(step.engineId, context) : null;
  if (engineErr) return engineErr;
  const check = launchConfigCheck(step, context);
  return check && !check.ok ? check.issue : null;
}

/** Return the exact human-readable validation error for an invalid pre-launch combo, or null when valid. */
export function stepValidationError(step: OrchestratorStep, context: PlanContext): string | null {
  if (step.issueDetail) return step.issueDetail;
  const watchParsed = step.kind === "watch" ? parseWatchAllowOption(step.options) : null;
  if (watchParsed?.kind === "invalid") return `Unknown Watch permission ${watchParsed.unknown.map((u) => `"${u}"`).join(", ")}. Valid permissions: ${WATCH_EXTRAS.join(", ")}, all, or none.`;
  if (step.kind === "start" || step.kind === "agent" || step.kind === "task" || step.kind === "routine" || step.kind === "chat") {
    const check = launchConfigCheck(step, context);
    if (check && !check.ok) return check.reason;
  }
  return null;
}

/** What stands in a step's way, given what's here now. */
export function stepIssue(step: OrchestratorStep, context: PlanContext): StepIssue | null {
  if (step.kind !== "start" && step.issueDetail) return "prompt";
  if (step.kind === "workspace") {
    const action = normalizeWorkspaceAction(step.action);
    if (!action) return "prompt";
    if (action === "create") {
      if (!folderNameOk(step.name ?? "") || !folderPathOk(step.folder ?? "")) return "folder";
      return null;
    }
    if (action === "category-create") {
      return (step.name ?? step.prompt ?? "").trim() ? null : "name";
    }
    if (action === "category-rename") {
      if (!step.target.trim()) return "target";
      return (step.name ?? step.prompt ?? "").trim() ? null : "name";
    }
    if (action === "category-move") {
      if (!step.target.trim()) return "target";
      const pos = (step.status || step.prompt || parseOptions(step.options).str("index") || "").trim().toLowerCase();
      return pos && /^(?:top|first|bottom|last|up|down|\d+)$/.test(pos) ? null : "prompt";
    }
    if (action === "category-delete") {
      return step.target.trim() ? null : "target";
    }
    if (action === "category-assign" || action === "category-unassign") {
      if (!step.workspaceId || !context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
      return step.target.trim() ? null : "target";
    }
    const wsId = step.workspaceId || step.target;
    if (!wsId || !context.workspaces.some((item) => item.id === wsId)) return "workspace";
    if (action === "rename") return folderNameOk(step.name ?? step.prompt ?? "") ? null : "name";
    if (action === "open-branch") return (step.branch || step.prompt || "").trim() ? null : "prompt";
    if (action === "move") {
      const pos = (step.status || step.prompt || parseOptions(step.options).str("index") || "").trim().toLowerCase();
      if (!pos) return "prompt";
      if (/^(?:top|first|bottom|last|up|down|\d+)$/.test(pos)) return null;
      return "prompt";
    }
    if (action === "copy-setup") {
      // A step that would change nothing has nothing to say yet.
      return Object.keys(copySetupChange(step) ?? {}).length ? null : "prompt";
    }
    return null;
  }
  if (step.kind === "start") {
    if (!context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
    const engineErr = checkEngine(step.engineId, context);
    if (engineErr) return engineErr;
    const check = launchConfigCheck(step, context);
    if (check && !check.ok) return check.issue;
    if (step.issueDetail) return "prompt";
    return null;
  }
  if (step.kind === "apply" || step.kind === "discard") {
    return (context.copies ?? []).some((item) => item.id === step.target) ? null : "copy";
  }
  if (step.kind === "lookup") {
    return step.prompt.trim() ? null : "prompt";
  }
  if (step.kind === "web") {
    return webStepIssue(step);
  }
  if (step.kind === "computer") {
    return computerStepIssue(step);
  }
  if (step.kind === "inspect") {
    const inspectAct = (step.action ?? "").trim().toLowerCase();
    if (
      inspectsQuotas(step.prompt) ||
      inspectsQuotas(step.target) ||
      inspectsSettings(step.prompt) ||
      inspectsSettings(step.target) ||
      inspectsStorage(step.prompt) ||
      inspectsStorage(step.target) ||
      inspectsProblems(step.prompt) ||
      inspectsProblems(step.target) ||
      inspectAct === "storage" ||
      inspectAct === "problems" ||
      inspectAct === "diagnostics" ||
      inspectAct === "external-sessions" ||
      inspectAct === "screen" ||
      inspectAct === "desktop" ||
      inspectAct === "zoom" ||
      inspectAct === "windows" ||
      inspectAct === "app-ui" ||
      inspectAct === "browser-ui" ||
      inspectAct === "watch" ||
      inspectAct === "sessions" ||
      inspectAct === "auto-reply" ||
      inspectAct === "questions" ||
      inspectAct === "messages" ||
      inspectAct === "rambles" ||
      inspectAct === "cutoff" ||
      inspectAct === "proactive" ||
      inspectAct === "updates"
    ) {
      return null;
    }
    if (inspectAct === "proposals") {
      if (step.target && context.agents && !context.agents.some((a) => a.id === step.target)) return "target";
      return null;
    }
    if (inspectAct === "compare") {
      return (context.copies ?? []).length > 0 ? null : "copy";
    }
    if (inspectAct === "search" && !step.prompt.trim()) {
      return "prompt";
    }
    if (step.action && ["agent", "skill", "routine", "task", "chat", "run"].includes(step.action)) {
      if (!step.target) return "target";
      if (step.action === "agent" && context.agents && !context.agents.some((a) => a.id === step.target)) return "target";
      if (step.action === "skill" && context.skills && !context.skills.some((s) => s.id === step.target)) return "target";
      if (step.action === "routine" && context.routines && !context.routines.some((r) => r.id === step.target)) return "target";
      if (step.action === "task" && context.tasks && !context.tasks.some((t) => t.id === step.target)) return "target";
      if (step.action === "chat" && context.chats && !context.chats.some((c) => c.id === step.target)) return "target";
      return null;
    }
    if (step.target) {
      const hasCli = context.running.some((item) => item.id === step.target);
      const hasCopy = (context.copies ?? []).some((item) => item.id === step.target);
      const hasAgent = (context.agents ?? []).some((item) => item.id === step.target);
      const hasSkill = (context.skills ?? []).some((item) => item.id === step.target);
      const hasRoutine = (context.routines ?? []).some((item) => item.id === step.target);
      const hasTask = (context.tasks ?? []).some((item) => item.id === step.target);
      const hasChat = (context.chats ?? []).some((item) => item.id === step.target);
      const hasRun = (context.runs ?? []).some((item) => item.id === step.target);
      return hasCli || hasCopy || hasAgent || hasSkill || hasRoutine || hasTask || hasChat || hasRun ? null : "target";
    }
    if (step.workspaceId) return context.workspaces.some((item) => item.id === step.workspaceId) ? null : "workspace";
    return "workspace";
  }
  if (step.kind === "settings") {
    return resolveSettingsStep(step, context).issue;
  }
  if (step.kind === "key") {
    if (!context.running.some((item) => item.id === step.target)) return "target";
    return keySequenceFor(step.prompt) ? null : "prompt";
  }
  if (step.kind === "shell") {
    return context.workspaces.some((item) => item.id === step.workspaceId) ? null : "workspace";
  }
  if (step.kind === "adopt") {
    if (step.workspaceId && !context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
    return null;
  }
  if (step.kind === "command") {
    const act = (step.action ?? "").trim().toLowerCase();
    if (act === "stop" || act === "status") return step.target.trim() ? null : "target";
    return step.prompt.trim() ? null : "prompt";
  }
  if (step.kind === "workbench") {
    const action = parseWorkbenchAction(step);
    if (!action) return "prompt";
    const needsWorkspace = action.op === "branch" || action.op === "open-folder" || (action.op === "browser-open" && action.target === "dock");
    if (needsWorkspace && !context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
    return null;
  }
  if (step.kind === "agent") {
    const action = normalizeAgentAction(step.action, Boolean(step.target));
    if (!action) return "prompt";
    if (action === "create") {
      if (!(step.name ?? "").trim()) return "name";
      const engineErr = checkEngine(step.engineId, context);
      if (engineErr) return engineErr;
      if (!step.prompt.trim()) return "prompt";
      const places = step.places ?? [];
      if (!places.length || !places.every((p) => placeOk(p, context))) return "folder";
      if (step.skills?.length && context.skills && !step.skills.every((id) => context.skills!.some((s) => s.id === id))) return "target";
      return checkOptionalLaunch(step, context);
    }
    if (!step.target || (context.agents && !context.agents.some((item) => item.id === step.target))) return "target";
    if (action === "delete" || action === "memory-clear" || action === "drop-proposal" || action === "keep-proposal") return null;
    if (action === "memory-set" || action === "memory-append") return step.prompt.trim() ? null : "prompt";
    if (action === "add-folder" || action === "remove-folder") {
      const places = step.places ?? [];
      return places.length > 0 && places.every((p) => placeOk(p, context)) ? null : "folder";
    }
    if (action === "add-skill" || action === "remove-skill") {
      const skills = step.skills ?? [];
      if (!skills.length) return "target";
      if (context.skills && !skills.every((id) => context.skills!.some((s) => s.id === id))) return "target";
      return null;
    }
    // edit
    if (step.places?.length && !step.places.every((p) => placeOk(p, context))) return "folder";
    if (step.skills?.length && context.skills && !step.skills.every((id) => context.skills!.some((s) => s.id === id))) return "target";
    return checkOptionalLaunch(step, context);
  }
  if (step.kind === "skill") {
    const action = normalizeSkillAction(step.action, Boolean(step.target));
    if (!action) return "prompt";
    if (action === "create") {
      if (!(step.name ?? "").trim()) return "name";
      if (step.agents?.length && context.agents && !step.agents.every((id) => context.agents!.some((a) => a.id === id))) return "engine";
      return null;
    }
    if (!step.target || (context.skills && !context.skills.some((item) => item.id === step.target))) return "target";
    if (action === "delete" || action === "edit") return null;
    if (action === "attach" || action === "detach") {
      const agents = step.agents ?? [];
      if (!agents.length) return "engine";
      if (context.agents && !agents.every((id) => context.agents!.some((a) => a.id === id))) return "engine";
      return null;
    }
    // set-agents
    const opts = parseOptions(step.options);
    const clearing = isClearWord(opts.str("agents"));
    const agents = step.agents ?? [];
    if (!agents.length && !clearing) return "engine";
    if (context.agents && !agents.every((id) => context.agents!.some((a) => a.id === id))) return "engine";
    return null;
  }
  if (step.kind === "routine") {
    const hasCreateFields = Boolean(step.schedule?.trim() || step.name?.trim() || step.agentId || step.taskId);
    const action = normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), hasCreateFields);
    if (!action) return "prompt";
    if (action === "create") {
      const task = step.taskId ? (context.tasks ?? []).find((item) => item.id === step.taskId) : undefined;
      if (step.taskId && context.tasks && !task) return "target";
      if (!(step.name ?? "").trim() && !step.taskId) return "name";
      const effectiveAgentId = step.agentId || task?.agentId || "";
      const hasAgentViaTaskName = Boolean(!effectiveAgentId && task?.agent);
      if (!effectiveAgentId && !hasAgentViaTaskName) return "engine";
      if (effectiveAgentId && context.agents && !context.agents.some((item) => item.id === effectiveAgentId)) return "engine";
      if (!parseRoutineSchedule(step.schedule)) return "schedule";
      if (!step.prompt.trim() && !step.taskId) return "prompt";
      return checkOptionalLaunch(step, context);
    }
    if (!step.target || (context.routines && !context.routines.some((item) => item.id === step.target))) return "target";
    if (action === "edit") {
      if (step.schedule?.trim() && !parseRoutineSchedule(step.schedule)) return "schedule";
      if (step.agentId && context.agents && !context.agents.some((item) => item.id === step.agentId)) return "engine";
      if (step.taskId && context.tasks && !context.tasks.some((item) => item.id === step.taskId)) return "target";
      return checkOptionalLaunch(step, context);
    }
    // Legacy prompt safety check when action was omitted
    if (!step.action && step.prompt !== "" && step.prompt !== "enable" && step.prompt !== "disable") return "prompt";
    return null;
  }
  if (step.kind === "task") {
    const action = normalizeTaskStepAction(step.action, Boolean(step.target), Boolean(step.workspaceId || step.agentId || step.name || step.prompt));
    if (!action) return "prompt";
    if (action === "handoff") {
      if (!step.target.trim()) return "target";
      if (!step.agentId || (context.agents && !context.agents.some((item) => item.id === step.agentId))) return "engine";
      return null;
    }
    if (action === "create") {
      if (!(step.name ?? "").trim() && !step.prompt.trim()) return "name";
      if (step.workspaceId && !context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
      if (step.agentId && context.agents && !context.agents.some((item) => item.id === step.agentId)) return "engine";
      return checkOptionalLaunch(step, context);
    }
    if (action === "create-run") {
      if (!context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
      if (!step.agentId || (context.agents && !context.agents.some((item) => item.id === step.agentId))) return "engine";
      if (!step.prompt.trim()) return "prompt";
      return checkOptionalLaunch(step, context);
    }
    if (!step.target || (context.tasks && !context.tasks.some((item) => item.id === step.target))) return "target";
    if (action === "say") return step.prompt.trim() ? null : "prompt";
    if (action === "status") return parseTaskStatus(step.status || step.prompt) ? null : "prompt";
    if (action === "edit") {
      if (step.workspaceId && !context.workspaces.some((item) => item.id === step.workspaceId)) return "workspace";
      if (step.agentId && context.agents && !context.agents.some((item) => item.id === step.agentId)) return "engine";
      if (step.status?.trim() && !parseTaskStatus(step.status)) return "prompt";
      return checkOptionalLaunch(step, context);
    }
    return null;
  }
  if (step.kind === "chat") {
    const action = normalizeChatAction(step.action, Boolean(step.target), Boolean(step.prompt.trim()));
    if (!action) return "prompt";
    if (action === "create") {
      if (step.agentId) {
        if (context.agents && !context.agents.some((item) => item.id === step.agentId)) return "engine";
      } else {
        const engineErr = checkEngine(step.engineId, context);
        if (engineErr) return engineErr;
      }
      const launchErr = launchConfigCheck(step, context);
      return launchErr && !launchErr.ok ? launchErr.issue : null;
    }
    if (action === "send") {
      if (!step.prompt.trim()) return "prompt";
      if (step.target) return context.chats && !context.chats.some((item) => item.id === step.target) ? "target" : null;
      if (step.agentId) return context.agents && !context.agents.some((item) => item.id === step.agentId) ? "engine" : null;
      return "target";
    }
    if (!step.target || (context.chats && !context.chats.some((item) => item.id === step.target))) return "target";
    if (action === "rename") return (step.name ?? step.prompt ?? "").trim() ? null : "name";
    if (action === "set-engine") {
      return checkEngine(step.engineId, context) ?? checkOptionalLaunch(step, context);
    }
    return null;
  }
  if (step.kind === "run") {
    const action = normalizeRunAction(step.action);
    if (!action) return "prompt";
    if (action === "mark-all-reviewed" || action === "tidy") return null;
    if (!step.target.trim()) return "target";
    if (action === "handoff") {
      if (!step.agentId || (context.agents && !context.agents.some((item) => item.id === step.agentId))) return "engine";
    }
    return null;
  }
  if (step.kind === "talk") {
    const action = normalizeTalkAction(step.action, step.prompt, step.options);
    if (!action) return "prompt";
    if (action === "answer") {
      if (!context.messages?.some((item) => item.id === step.target && wantsAnswer(item.kind))) return "message";
      return step.prompt.trim() ? null : "prompt";
    }
    if (action === "draft" || action === "dismiss") {
      return context.messages?.some((item) => item.id === step.target && wantsAnswer(item.kind)) ? null : "message";
    }
    if (action === "go-on" || action === "withdraw") return context.messages?.some((item) => item.id === step.target && item.inLine) ? null : "message";
    // What a CLI wrote stays its own.
    if (action === "edit") {
      if (!context.messages?.some((item) => item.id === step.target && item.inLine && item.ours)) return "message";
      return step.prompt.trim() ? null : "prompt";
    }
    // Only a turn beside the conversation hands something to the person: here the person is the one it talks to.
    if (action === "person") return "prompt";
    if (SESSION_BULK_TALK_ACTIONS.includes(action)) {
      if (step.target === "all") return context.running.length > 0 ? null : "target";
      if (step.agents?.length) {
        if (step.target && !context.running.some((item) => item.id === step.target)) return "target";
        return step.agents.every((id) => context.running.some((item) => item.id === id)) ? null : "target";
      }
      if (step.workspaceId) {
        return context.workspaces.some((item) => item.id === step.workspaceId) ? null : "workspace";
      }
      return context.running.some((item) => item.id === step.target) ? null : "target";
    }
    if (!context.running.some((item) => item.id === step.target)) return "target";
    if (action === "review" || action === "send-draft") {
      const other = step.agents?.[0] ?? "";
      if (!other || other === step.target || !context.running.some((item) => item.id === other)) return "target";
    }
    return null;
  }
  if (step.kind === "watch") {
    const action = normalizeWatchAction(step.action, false);
    if (!action) return "prompt";
    if (action === "stop") return null;
    if (parseWatchAllowOption(step.options).kind === "invalid") return "options";
    if (step.schedule?.trim()) {
      const now = context.now ?? Date.now();
      if (describeScheduleIssue(step.schedule, now, "watch")) return "schedule";
    }
    if (step.agents?.some((id) => !context.running.some((item) => item.id === id))) return "target";
    if (action === "change") return null;
    if (!step.agents?.length) return "target";
    return step.prompt.trim() ? null : "prompt";
  }
  if (step.kind === "verify") {
    if (!step.prompt.trim()) return "prompt";
    if (step.workspaceId) return context.workspaces.some((item) => item.id === step.workspaceId) ? null : "workspace";
    if (step.target) return context.running.some((item) => item.id === step.target) ? null : "target";
    return "workspace";
  }
  if (step.kind === "reminder") {
    const action = normalizeReminderAction(step.action, Boolean(step.target));
    if (!action) return "prompt";
    if (action !== "create" && !context.reminders?.some((item) => item.id === step.target)) return "reminder";
    if (action === "create" && !step.prompt.trim()) return "prompt";
    if (action === "done" || action === "delete") return null;
    if (!step.schedule?.trim()) return action === "create" ? "schedule" : null;
    const now = context.now ?? Date.now();
    const due = parseReminderTime(step.schedule, new Date(now));
    return due && due.getTime() > now && parseLeads(step.options) ? null : "schedule";
  }
  if (step.kind === "memory") {
    const action = normalizeMemoryAction(step.action, Boolean(step.prompt.trim()));
    if (!action || (action !== "clear" && !step.prompt.trim())) return "prompt";
    return null;
  }
  if (step.kind === "show" && !step.target) {
    // A view (optionally deep-linked), or a workspace opened in Code; neither needs anything to be running.
    if (step.view) return (SHOW_VIEWS as readonly string[]).includes(step.view) ? null : "workspace";
    return context.workspaces.some((item) => item.id === step.workspaceId) ? null : "workspace";
  }
  if (!context.running.some((item) => item.id === step.target)) return "target";
  if (step.kind === "tell" && !step.prompt.trim()) return "prompt";
  return null;
}
