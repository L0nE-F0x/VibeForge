import type { DictateButton, DictateKeys, SendButton } from "../shared/dictation.js";
import type { MessageView } from "../shared/inbox.js";
import type { AgyOrchestratorConfig, SessionLaunchConfig } from "../shared/launch-options.js";
import type { WorkspaceServiceConfig } from "../shared/playbooks.js";
import type { TaskChecklistItem } from "../shared/task-graph.js";
import type { MessageLimit } from "../shared/message-limit.js";
import type { SecuritySettings } from "../shared/security.js";
import type { ProgramStatus } from "../shared/terminal-look.js";
import type { TerminalFileTarget, TerminalUrlTarget } from "../shared/terminal-links.js";
import type { DoingView } from "../shared/waits.js";
import type { WatchSettings } from "../shared/watch.js";
import type { ProactiveVoiceSettings } from "../shared/proactive-voice.js";
export type { ProactiveVoiceSettings };
import type { WorkingCopy } from "./worktrees.js";

export type {
  AuditCategory,
  AuditEvent,
  AuditOutcome,
  AuditQuery,
  AuthResult,
  ControlSocketPolicy,
  IdleLockMinutes,
  KeyringBackend,
  KeyringStatus,
  LockdownOptions,
  LockdownResult,
  LockReason,
  LockState,
  PasscodeKind,
  PostureSummary,
  PostureSurface,
  PostureSurfaceId,
  SecuritySettings,
  SecurityStatus,
  StepUpAction,
  StepUpAuthResult,
  SurfaceRiskLevel,
  SystemAuthAvailability,
  SystemAuthBackend,
} from "../shared/security.js";
export { DEFAULT_PROTECTED_PATHS, KEYRING_TOKEN_SENTINEL } from "../shared/security.js";

export type Schedule =
  | { kind: "cron"; expr: string }
  | { kind: "every"; minutes: number };

export type RunOrigin = "agent-chat" | "routine" | "task" | "code" | "chat";

export type RunStatus = "running" | "exited" | "stopped" | "failed";

/** How a routine run ended, or why it stays open for the person ("question"). */
/**
 * How a routine run ended, or why it stays open: `finished` (the CLI's log said its turn ended, or
 * it quit by itself with code 0), `question` (open, waiting for a person), `timeout` (hit its time
 * limit while working), `stuck` (ended after a question waited its time limit; not a failure),
 * `cutoff` (VibeForge closed or lost the terminal host under it), `failed` (couldn't start, or the
 * CLI quit with an error or a signal).
 */
/**
 * How a routine's run ended. "limit": a CLI whose log VibeForge can't read ran until its time limit,
 * the only way such a run ends on its own; not a failure.
 */
export type RoutineRunResult = "finished" | "question" | "timeout" | "limit" | "stuck" | "cutoff" | "failed";

export type TaskStatus = "todo" | "running" | "review" | "done";

/** What an agent costs to hand work to, as its owner rates it; "" when they haven't said. */
export type AgentTier = "fast" | "everyday" | "strong" | "";

export interface Agent {
  id: string;
  name: string;
  engine: string;
  brief: string;
  memoryFile: string;
  places: string[];
  skills: string[];
  allowRoutines: boolean;
  /** One line for a lead deciding whom to hand work to: "small, well-defined edits", "icons and images". */
  goodAt: string;
  tier: AgentTier;
  /** Optional default model passed before the first prompt. */
  model?: string;
  /** Optional default reasoning effort passed before the first prompt. */
  effort?: string;
  /** Optional default CLI execution/permission mode (e.g. `plan`, `accept-edits`, `auto`). */
  cliMode?: string;
  /** Optional Antigravity CLI Orchestrator mode (Planner + Executor models and efforts). */
  agyOrchestrator?: AgyOrchestratorConfig;
  createdAt: string;
  updatedAt: string;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  body: string;
}

/** The four kinds of thing kept as files under agents/, skills/, routines/ and tasks/. */
export type LibraryKind = "agent" | "skill" | "routine" | "task";

/** One a list left out because its file is there but couldn't be read: named so it isn't taken for deleted. */
export interface UnreadableItem {
  kind: LibraryKind;
  id: string;
  file: string;
  /** Why, as a sentence (English from the main process; the window translates it). */
  error: string;
}

export interface Routine {
  id: string;
  name: string;
  agentId: string;
  enabled: boolean;
  schedule: Schedule;
  prompt: string;
  notify: boolean;
  /**
   * Per-run time limit in minutes: new routines get 120 (2 hours), routines saved before time
   * limits existed have none (null) until the person sets one.
   */
  timeoutMinutes: number | null;
  /** Work in a separate git worktree of the agent's folder instead of the folder itself. */
  isolated: boolean;
  /** That worktree, once a run has made it; gone again after Apply or Discard. */
  copy: WorkingCopy | null;
  lastFiredAt: string | null;
  lastMissedAt: string | null;
  /** Slots that passed while a run was still open: how many, the latest, and which run held them up. */
  skippedSlots: SkippedSlots | null;
  /** Start even while another coding CLI is busy in the agent's folder, instead of waiting a turn. */
  shareCheckout: boolean;
  /** Optional target folder chosen from the agent's allowed folders; omitted uses the agent's first folder. */
  cwd?: string;
  /** Optional CLI override when running this routine with a different engine than the agent's own. */
  engine?: string;
  /** Optional model override passed before the first prompt. */
  model?: string;
  /** Optional reasoning effort override passed before the first prompt. */
  effort?: string;
  /** Optional CLI mode override (e.g. `plan`, `accept-edits`, `auto`). */
  cliMode?: string;
  /** Optional Antigravity Orchestrator config override. */
  agyOrchestrator?: AgyOrchestratorConfig;
}

export interface SkippedSlots {
  runId: string;
  count: number;
  lastAt: string;
}

export interface Task {
  id: string;
  title: string;
  body: string;
  status: TaskStatus;
  agentId: string | null;
  workspaceId: string | null;
  runIds: string[];
  /** Work in a separate git worktree of the workspace instead of the workspace itself. */
  isolated: boolean;
  /** That worktree, once Execute has made it; gone again after Apply or Discard. */
  copy: WorkingCopy | null;
  /** Start even while another coding CLI is busy in the workspace, instead of waiting a turn. */
  shareCheckout: boolean;
  /** The run this task was handed off from, when it was. */
  sourceRunId: string | null;
  /** The CLI that handed this task out with `vibeforge task`, by name ("Claude Code"); null when a person made it. */
  askedBy: string | null;
  /** Optional CLI override when running this task with a different engine than the agent's own. */
  engine?: string;
  /** Optional model override passed before the first prompt. */
  model?: string;
  /** Optional reasoning effort override passed before the first prompt. */
  effort?: string;
  /** Optional CLI mode override (e.g. `plan`, `accept-edits`, `auto`). */
  cliMode?: string;
  /** Optional Antigravity Orchestrator config override. */
  agyOrchestrator?: AgyOrchestratorConfig;
  /** Upstream task IDs that must reach "done" before this task is unblocked. */
  blockedBy?: string[];
  /** Optional interactive acceptance checklist rendered on the task and injected into its prompt. */
  checklist?: TaskChecklistItem[];
  /** Explicitly armed by the user ("Start when dependencies finish"); never set automatically on create/save. */
  queuedOnDeps?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface RunMeta {
  id: string;
  origin: RunOrigin;
  title: string;
  agentId: string | null;
  routineId: string | null;
  taskId: string | null;
  chatId: string | null;
  workspaceId: string | null;
  engine: string;
  argv: string[];
  cwd: string;
  prompt: string;
  startedAt: string;
  endedAt: string | null;
  status: RunStatus;
  exitCode: number | null;
  signal: number | null;
  stopRequested: boolean;
  openedAt: string | null;
  notifiedAt: string | null;
  dir: string;
  error: string | null;
  /** One-line summary of git.txt, e.g. "2 commits · 3 files changed", or null outside a repo. */
  changes: string | null;
  /** HEAD when the run started, so review can show what changed since. */
  gitStart: string | null;
  /** The run this one continues, if any. */
  continuedFrom: string | null;
  /** How a routine run ended, or why it stays open ("question"). */
  result?: RoutineRunResult | null;
  /** Resolved local CLI harness (`"opencode" | "claude" | "codex" | "pi"`) when run via Local AI. */
  localHarness?: string | null;
  /** Resolved model id when run via Local AI. */
  localModel?: string | null;
  /** The Code pane it ran in, so a restart can offer to pick it back up there. */
  paneId?: string | null;
  /** The CLI's exact session, read from its own session log while it ran: what reopens it. */
  resumeArgs?: string[] | null;
  /** It ended because VibeForge closed: quit, restarted for an update, or went down without quitting. */
  cutOff?: CutOff | null;
  /** Pre-launch configuration (model, effort, cliMode, agyOrchestrator) used when this run started. */
  launchOptions?: SessionLaunchConfig;
  /** Optional Antigravity CLI Orchestrator mode configuration used when this run launched. */
  agyOrchestrator?: AgyOrchestratorConfig;
  /** Optional CLI execution/permission mode used when this run launched. */
  cliMode?: string;
  /** Account id and label used when the provider had multiple accounts configured. */
  accountId?: string | null;
  accountLabel?: string | null;
}

export type CutOff = "quit" | "update" | "crash";

export interface EngineRow {
  id: string;
  label: string;
  bin: string;
  args: string[];
  /**
   * How the starting prompt reaches the CLI. `{prompt}` is replaced with the text.
   * Leave empty and VibeForge pastes the prompt into the session once it is ready.
   */
  promptArgs?: string[];
  /** Arguments that reopen the CLI's latest session in the same folder. */
  continueArgs?: string[];
}

export interface Engine extends EngineRow {
  available: boolean;
  path: string | null;
  /** Managed virtual engine backed by Settings → Local AI. */
  local?: boolean;
}

export type LocalHarness = "auto" | "opencode" | "claude" | "codex" | "pi";

/** What Viby plans with while Local mode is on: its own planner from the Viby settings, or the Local AI server. */
export type VibyRoute = "cloud" | "local";

export interface LocalSettings {
  /** Enable Local AI in pickers and show the Cloud / Local switch. */
  enabled: boolean;
  /** Quick switch: prefer Local for Viby and default new launches when configured. */
  active: boolean;
  /**
   * What Viby uses while Local mode (`active`) is on: "cloud" keeps the planner, model and effort
   * from the Viby settings; "local" plans on this server with `vibyModel` (or `model`). With Local
   * mode off, Viby always uses the Viby settings, whose planner may itself be Local.
   */
  viby: VibyRoute;
  /** When Local mode (`active`) is on, also run saved Agents (tasks, routines, agent chats, Viby starts) through Local without editing agent.yaml. */
  overrideAgents: boolean;
  /** Base URL of an OpenAI-compatible server on this computer or home network / Tailscale. */
  url: string;
  /** Active model id picked from the server (shared default for coding and Viby). */
  model: string;
  /** Optional separate model id for Viby; empty uses `model`. */
  vibyModel: string;
  /** Installed coding CLI that drives local coding sessions. */
  harness: LocalHarness;
  /** How VibeForge starts and stops a server on this computer (Settings → Local AI → Run a server). */
  server: LocalServerSettings;
}

/** The kinds of server VibeForge can start: three it knows, or a command line of your own. */
export type LocalServerLaunch = "llamacpp" | "ollama" | "lmstudio" | "command";

export interface LocalServerSettings {
  /**
   * Where the model runs: true when VibeForge starts the server (Run a server), false when it is
   * already running or on another machine and VibeForge only connects to its address.
   */
  managed: boolean;
  /** What to start; "" until one is picked (the card then suggests what is installed). */
  kind: LocalServerLaunch | "";
  /** llama.cpp: the llama-server program, or a script that runs it; "" finds llama-server on PATH. */
  program: string;
  /** llama.cpp: a folder of models (one .gguf or one subfolder per model), or a single .gguf file. */
  models: string;
  /** llama.cpp: an optional presets .ini with settings per model (llama-server --models-preset). */
  presets: string;
  /** llama.cpp: more options for llama-server, as you would type them after it. */
  extraArgs: string;
  /** "command": the line VibeForge runs in a shell, such as a launch script of your own. */
  command: string;
  /** Start it when Local mode turns on (and when VibeForge opens in Local mode), stop it when Local mode turns off. */
  withLocalMode: boolean;
}

export interface Settings {
  defaultEngine: string;
  defaultShell: string;
  notify: boolean;
  terminalFontSize: number;
  terminalFontFamily: string;
  /** Let terminal-first chords like plain Ctrl+V (Vim visual block) and Alt+1..9 (tmux) pass straight to programs. */
  terminalPassthrough: boolean;
  /** Where clicked local dev URLs (localhost / 127.0.0.1 / *.local) open from a terminal. */
  terminalLocalLinkTarget: TerminalUrlTarget;
  /** Where clicked external http(s) URLs open from a terminal. */
  terminalWebLinkTarget: TerminalUrlTarget;
  /** Where clicked local file links (OSC 8 file:// and verified file paths) open from a terminal. */
  terminalFileLinkTarget: TerminalFileTarget;
  /** Require Ctrl/Cmd+Click to open links in terminals instead of plain left-click. */
  terminalCtrlClickLinks: boolean;
  /** ZERG MODE: a CLI's pane splits into one small panel per sub-agent while it runs a swarm. */
  zergMode: boolean;
  /** "omarchy" follows the desktop's theme; anything else pins one by its folder name, such as "tokyo-night". */
  theme: string;
  /** The welcome tour has been finished or skipped; it opens by itself until then. */
  tourDone: boolean;
  /** Ask GitHub for the newest release at start and every few hours. */
  checkUpdates: boolean;
  /** "system" follows the desktop's language; otherwise a code such as "de". */
  language: string;
  voice: VoiceSettings;
  sounds: SoundSettings;
  /** An icon in the system tray (Omarchy's bar), with a small menu. */
  tray: boolean;
  /** With the tray icon, closing the window leaves VibeForge running there: terminals and routines go on. */
  closeToTray: boolean;
  /** Add up token usage from the logs the CLIs keep on this machine. Read locally, never sent. */
  usage: boolean;
  /**
   * Combine daily token counts with paired Sync machines that also have this on. Travels privately
   * over Sync's link folder; off until turned on, and each machine's own ledger stays intact.
   */
  poolUsage: boolean;
  /**
   * Ask the providers how much of each coding plan is used (Claude, Grok, Kimi, Codex and Muse
   * with the sign-in each CLI saved, plus Gemini through `agy -p /usage`). Contacts those
   * services, so it starts off.
   */
  planLimits: boolean;
  /** A notification when a plan window passes 80, 95 and 100 percent. Off, since Omarchy's widget may already say so. */
  quotaAlerts: boolean;
  /** The contribution graph on Home: off, your commits in the workspaces, or GitHub through `gh`. */
  activity: "off" | "git" | "github";
  /** The views in the rail: their order, which ones are hidden, and where the rail sits ("left" default, or "top"). */
  rail: { order: string[]; hidden: string[]; position: RailPosition };
  /** How long finished runs are kept, and how much room they may take. Zeros keep everything. */
  keepRuns: { days: number; maxMb: number };
  /** The phone page served on this machine. Off until turned on. */
  companion: CompanionSettings;
  /** Coding CLIs messaging each other and handing out tasks (`vibeforge tell`, `vibeforge task`). */
  agentTalk: AgentTalkSettings;
  /** The Orchestrator: which CLI plans, and whether a plan waits for Go. */
  orchestrator: OrchestratorSettings;
  /** Local AI server (this computer or home network / Tailscale) and Cloud / Local mode. */
  local: LocalSettings;
  /** What Viby may see and do on the screen. Only a person changes it, in Settings; Viby can't. */
  computerUse: ComputerUseSettings;
  /** Workspaces synced with your other machines. Off until turned on. */
  sync: SyncSettings;
  /** Local-first app lock, privacy/streamer mode, secret scrubbing, external surface controls, and protected paths. */
  security: SecuritySettings;
}

/** Sync between machines. Which workspaces and which machines is kept with the data (`sync/state.json`), not here. */
export interface SyncSettings {
  enabled: boolean;
  /** What the other machine calls this one; empty uses the computer's name. */
  name: string;
}

export type OrchestratorMode = "plan" | "go" | "never";

export interface OrchestratorSettings {
  /** The engine that turns what the person says into a plan; empty until one is picked (see plannerFor). */
  engine: string;
  /** "plan": ask before everything; "go": ask only for risky actions (default); "never": never ask. */
  mode: OrchestratorMode;
  /**
   * Explicit opt-in full Viby self-control (off by default). When true, Viby may edit its own
   * settings, Computer use permissions, Security & privacy settings, and interact anywhere inside
   * VibeForge's own window. Only the person can turn it on (Step-Up gated when active).
   */
  fullControl?: boolean;
  /** A model for that CLI to plan with; empty keeps its own default. */
  model: string;
  /** Reasoning effort for the planning CLI ("low", "medium", "high"…); omitted/empty uses "low". */
  effort?: string;
  /** Where a workspace Maestro makes gets its folder; empty: where most workspaces are, else ~/Projects. */
  projectsFolder: string;
  /** Keep spoken replies ultra-short (or silent) when actions run straight away without Go. Default: true. */
  terse?: boolean;
  /** Let Viby run headless terminal commands without opening a workspace (default true; gated by approval modes and risk checks). */
  commands?: boolean;
  /** Viby's read-only web steps (search the web, read a page). Missing means the defaults (src/shared/web.ts). */
  web?: VibyWebSettings;
  /** What keeps watch while the person is away, and how often it may be woken. Missing means the defaults (src/shared/watch.ts). */
  watch?: WatchSettings;
  /** Proactive spoken calling integrated with Watch (default off; mic stays closed unless accepted or explicitly opted in). */
  proactiveVoice?: ProactiveVoiceSettings;
}

/**
 * Where Viby's web searches go: "planner" asks Viby's own planning CLI to run its built-in web
 * search (Claude Code, Grok Build, Codex; no key needed), the others are search services the person
 * set up in Settings → Viby.
 */
export type VibyWebSearch = "planner" | "brave" | "tavily" | "searxng";

/** The search services that take an API key. */
export type VibyWebKeyService = "brave" | "tavily";

/** Viby's web access: whether it may search and read public pages, and how it searches. */
export interface VibyWebSettings {
  on: boolean;
  search: VibyWebSearch;
  /** A SearXNG instance's address (searxng only). */
  url: string;
  /**
   * 3.24.0's one key for whichever service was picked. Read once more: it moves into `keys`, under
   * the service it belongs to, and is empty from then on.
   */
  key: string;
  /**
   * Each search service's own API key, so one service's key is never sent to another. In
   * settings.json a key is the keyring sentinel when the OS keyring holds it; the window only ever
   * sees that sentinel, never the key. Missing when no key is saved.
   */
  keys?: Partial<Record<VibyWebKeyService, string>>;
}

/** What Viby may do in one place on the screen. */
export interface ComputerUseGrant {
  /** Take screenshots of it (and, on the desktop, list the open windows). */
  see: boolean;
  /** Click, scroll, drag and move the pointer (on the desktop, also bring a window to the front). */
  pointer: boolean;
  /** Type text and press keys. */
  keys: boolean;
}

/**
 * Viby's computer use. Off until a person turns it on; then each place has its own grants. Whether
 * allowed actions wait for Go follows `orchestrator.mode`.
 */
export type ComputerUsePace = "fastest" | "balanced" | "careful";

export interface ComputerUseSettings {
  on: boolean;
  /** VibeForge's own window. */
  app: ComputerUseGrant;
  /** The Browser Dock in Code. */
  browser: ComputerUseGrant;
  /** The whole desktop: every window that's open. */
  desktop: ComputerUseGrant;
  /** Action pacing for settle delays and drag smoothness (default "balanced"). */
  pace?: ComputerUsePace;
  /** Pause desktop computer use immediately if the physical mouse moves away (default true). */
  pauseOnMouseMove?: boolean;
  /** Show subtle non-blocking action highlights in VibeForge and the Browser Dock (default true). */
  highlightActions?: boolean;
}

/** How far CLIs may go on their own when they talk to each other. */
export interface AgentTalkSettings {
  on: boolean;
  /** Messages between two CLIs, either way, before the next one waits in line until a person sends it. "unlimited": none does. */
  maxMessages: MessageLimit;
  /** Review rounds for Review with…: the reviewer answers, the author fixes, this many times. */
  reviewRounds: number;
  /** The engine whose CLI leads when a Code pane starts it: it is told the team and hands work out. "" for none. */
  lead: string;
  /** "ask": a task a CLI hands out waits for a person to press Start. "go": it starts at once, within the limits below. */
  handOff: "ask" | "go";
  /** Handed-out tasks one CLI may have working (not yet reported back) at once. */
  maxWorking: number;
  /** Tasks one CLI may hand out between two things a person types into it; more wait for Start. */
  maxHandOffs: number;
  /** The CLI that handed a task out may apply its changes itself with `vibeforge apply`. */
  leadApplies: boolean;
}

/** The phone page. `token` is empty until the page is turned on. */
export interface CompanionSettings {
  enabled: boolean;
  port: number;
  /** The pairing code: a phone that gives it gets a key of its own. */
  token: string;
  nudges: string[];
  /** Phones paired with a key of their own; only a hash of each key is kept (decision D18). */
  devices?: CompanionDevice[];
  /**
   * Remote Screen: paired phones may see and control this computer's whole desktop (keyboard, mouse,
   * lock, shut down). Off until a person turns it on in Settings → Phone; Viby can't.
   */
  screen: boolean;
}

/** A paired phone. */
export interface CompanionDevice {
  id: string;
  /** SHA-256 of its key, hex. */
  hash: string;
  name: string;
  addedAt: string;
}

/** Short tones, made in the app, for moments worth hearing about. */
export interface SoundSettings {
  on: boolean;
  /** 0 to 1. */
  volume: number;
  /** Recording starts, stops, or is dropped. Your own action, so Do Not Disturb doesn't silence it. */
  voice: boolean;
  /** A coding CLI or agent went quiet and it's your turn. */
  attention: boolean;
  /** A task, routine or typed CLI finished, or failed. */
  finished: boolean;
  /** A routine started on its schedule. */
  routines: boolean;
  /** Also play the event sounds while you're looking at VibeForge. Off: only when it's in the background. */
  inFront: boolean;
}

/** Dictation: speech to text on this machine with whisper.cpp. */
export interface VoiceSettings {
  /** A whisper.cpp model file; empty picks the best one found in the usual folders. */
  model: string;
  /** "auto" lets whisper tell; otherwise a code such as "de". English-only models always hear English. */
  language: string;
  /** Speak Viby's replies aloud on a call. Turning this off silences Viby. */
  talkBack: boolean;
  /** The Piper voice (.onnx) Viby speaks in; empty picks one in the app's language. */
  speaker: string;
  /** Who Super+Alt+V talks to. Empty: the agent you last dictated to. */
  agent: string;
  /** The keys held to dictate in the window (Ctrl+Shift+Space unless changed). */
  keys: DictateKeys;
  /** A mouse button that dictates in the window, like the mic. A side button taken here stops going back or forward. */
  mouseButton: DictateButton;
  /** A Send button over a terminal once dictated words are in it, for sending without Enter. */
  sendButton: SendButton;
  /**
   * In a call, talking while Viby speaks stops it: "auto" when PipeWire's echo cancellation is
   * running for the call (VibeForge starts it), "always" (headphones: Viby can't hear itself),
   * or "never" (one side talks at a time, as before).
   */
  talkOver: TalkOver;
}

export type TalkOver = "auto" | "always" | "never";

export interface WorkspaceCategory {
  id: string;
  name: string;
}

export interface WorkspaceCopySetup {
  /** Gitignore-style patterns of git-ignored files to bring along; defaults to [".env*"] when omitted. */
  files?: string[];
  /** Project-relative folders to clone with `cp -a --reflink=auto` when making a copy (e.g. ["node_modules"]). */
  folders?: string[];
  /** Optional command run visibly in a terminal in the copy before the CLI starts. */
  setupCommand?: string;
  /** false: leave out what the project's `.worktreeinclude` names (used by default). */
  worktreeInclude?: false;
}

export interface Workspace {
  id: string;
  name: string;
  path: string;
  dockUrl: string;
  /** Silence this workspace's notifications and sounds on this machine. */
  muted?: boolean;
  /** Custom category tab ids this workspace belongs to; omitted when in none (still shown in All). */
  categories?: string[];
  /** What files/folders to bring into separate copies of this workspace, and an optional setup command. */
  copySetup?: WorkspaceCopySetup;
  /** User-saved companion services / dev commands for this workspace (in addition to `.vibeforge/playbook.yaml`). */
  services?: WorkspaceServiceConfig[];
}

export type RailPosition = "left" | "top";

export interface ChatRecord {
  id: string;
  title: string;
  agentId: string | null;
  engine: string;
  /** True when an agent chat was explicitly launched on an engine different from the agent's default. */
  engineOverride?: boolean;
  cwd: string;
  runIds: string[];
  /** Optional model override passed before the first prompt. */
  model?: string;
  /** Optional reasoning effort override passed before the first prompt. */
  effort?: string;
  /** Optional CLI execution/permission mode override. */
  cliMode?: string;
  /** Optional Antigravity CLI Orchestrator mode configuration. */
  agyOrchestrator?: AgyOrchestratorConfig;
  createdAt: string;
  updatedAt: string;
}

export type PaneLaunch =
  | { type: "shell" }
  | {
      type: "engine";
      engineId: string;
      agentId?: string;
      runId?: string;
      model?: string;
      effort?: string;
      cliMode?: string;
      swarm?: boolean;
      agyOrchestrator?: AgyOrchestratorConfig;
    };

export type LayoutNode =
  | { kind: "pane"; id: string; launch: PaneLaunch }
  | { kind: "split"; dir: "row" | "col"; ratio: number; a: LayoutNode; b: LayoutNode };

export interface LiveSession {
  ptyId: string;
  runId: string | null;
  kind: "shell" | "run";
  title: string;
  cwd: string;
  pid: number;
  startedAt: string;
  origin: RunOrigin | null;
  agentId: string | null;
  chatId: string | null;
  taskId: string | null;
  workspaceId: string | null;
  routineId?: string | null;
  /** What a shell is running in its foreground right now ("vim", or an engine's label), if anything. */
  program?: string | null;
  /** The engine behind `program`, when it is one of the coding CLIs. */
  programEngineId?: string | null;
  /** The engine id for a `kind === "run"` session so Code pane adoption keeps the exact CLI (even when `title` starts with an agent name). */
  engineId?: string;
  /** Optional launch options carried on a live run so adopted Code panes preserve them across Restart/Continue. */
  launchOptions?: { model?: string; effort?: string; cliMode?: string; swarm?: boolean; agyOrchestrator?: AgyOrchestratorConfig };
  /** The folder `program` runs in. */
  programCwd?: string | null;
  /** The Code pane it was started for. */
  paneId?: string | null;
  /** A coding CLI here is busy (its output keeps coming); false once it has gone quiet. */
  working?: boolean;
  /** When the coding CLI here started: the run's start, or when it was typed into a shell. */
  cliSince?: string | null;
  /** When it last went quiet after working. */
  quietAt?: string | null;
  /** What the program here last said about itself (OSC 7501), when it says anything. */
  status?: ProgramStatus | null;
  /** The other coding CLIs in the same folder (filled in for the window, not stored). */
  alsoHere?: Array<{ ptyId: string; label: string; agentId: string | null }>;
  /** Messages with other CLIs, while there are any (filled in for the window, not stored). */
  talk?: TalkState | null;
  /** What the coding CLI here is doing, and who waits for whom (filled in for the window, not stored). */
  doing?: DoingView | null;
  /** The Orchestrator started it: Code gives it a pane in its workspace. */
  orchestrated?: boolean;
  /** Started or continued for Code mode from the backend: Code attaches it to its matching pane. */
  placeInCode?: boolean;
  /** The earlier run ID this live session continues, if any, for deterministic pane reattachment. */
  continuedFrom?: string | null;
  /** Detected CLI conversation lock message when another process holds the same conversation open. */
  conversationLock?: string | null;
  /** A routine run whose turn ended asking the person a question, left open for them; or a task's CLI quiet on a menu. */
  needsInput?: boolean;
  /** Local model id when launched through the Local AI engine. */
  localModel?: string | null;
  /** Companion service metadata when launched from a workspace playbook. */
  serviceId?: string | null;
  serviceName?: string | null;
  serviceUrl?: string | null;
  /** Account id and label this live session started with (when multi-account is configured). */
  accountId?: string | null;
  accountLabel?: string | null;
}

export type CodeWorkbenchScope = "exited" | "idle" | "stale" | "all";

/** A workbench UI action triggered by Viby or `vibeforge show` in Code: browser preview, Viewer, side panel, or pane splits/zoom/close. */
export type CodeWorkbenchEvent =
  | { kind: "browser-open"; workspaceId: string; url: string }
  | { kind: "side"; workspaceId?: string; tab: "files" | "browser" | "preview" | "close" }
  | {
      kind: "viewer-open";
      workspaceId?: string;
      path: string;
      paths?: string[];
      line?: number;
      mode?: "docked" | "expanded" | "fullscreen";
      title?: string;
      preserveFocus?: boolean;
    }
  | {
      kind: "viewer-mode";
      workspaceId?: string;
      mode: "docked" | "expanded" | "fullscreen";
    }
  | {
      kind: "viewer-nav";
      workspaceId?: string;
      direction: "next" | "prev";
    }
  | {
      kind: "pane";
      workspaceId?: string;
      action: "split-right" | "split-down" | "zoom" | "close" | "focus-next" | "focus-prev";
      paneIds?: string[];
      ptyIds?: string[];
      runIds?: string[];
      scope?: CodeWorkbenchScope;
      force?: boolean;
      preserveFocus?: boolean;
    }
  | {
      kind: "close-panes";
      workspaceId: string;
      paneIds?: string[];
      ptyIds?: string[];
      runIds?: string[];
      scope?: CodeWorkbenchScope;
      force?: boolean;
      preserveFocus?: boolean;
    };

/** A terminal talking with other CLIs through VibeForge, for its pane. */
export interface TalkState {
  /** Who it has traded messages with since a person last typed in it. */
  with: string[];
  /** The most messages traded with any one of them, against `max`. */
  messages: number;
  max: MessageLimit;
  /** Messages waiting to go to or from it, oldest first. */
  waiting: MessageView[];
  /** One of them waits for a person to let it go in: the limit was reached, or it is the first one between two workspaces. */
  held: boolean;
  review: { role: "author" | "reviewer"; other: string; phase: "author" | "reviewer" | "fixing"; round: number; rounds: number } | null;
  /** A task handed out by that CLI: what this one does goes back to it as a report. */
  reportsTo: string | null;
  /** Tasks this CLI handed out that wait for a person to press Start. */
  toStart: Array<{ taskId: string; title: string; agent: string }>;
}

export type Topic =
  | "agents"
  | "skills"
  | "routines"
  | "tasks"
  | "runs"
  | "chats"
  | "workspaces"
  | "engines"
  | "settings"
  | "live"
  /** Only a coding CLI going busy or quiet: the live list and who waits behind whom. */
  | "working"
  /** ZERG MODE: the sub-agents a CLI started, or what one of them is doing. */
  | "swarm"
  | "updates"
  | "voice"
  | "orchestrator"
  | "proactive"
  | "rambles"
  | "sync"
  /** Token counts pooled from paired machines arrived, went, or were switched on or off. */
  | "usage"
  /** The Local AI server VibeForge starts: starting, running, stopped, or what it printed. */
  | "localServer"
  /** Security lock, posture, privacy mode, keyring, or audit log changed. */
  | "security"
  /** Paired remote machines or their probed status changed. */
  | "remote"
  /** Which of settings.json, engines.json, workspaces.json and chats.json can't be read (UnreadableFile). */
  | "unreadable"
  /** Multi-account definitions, active selection, or login status changed. */
  | "accounts";

/** settings.json, engines.json, workspaces.json or chats.json, there on disk but not readable. */
export interface UnreadableFile {
  /** Its full path. */
  file: string;
  /** Its name, as the window shows it. */
  name: string;
  /** Why it can't be read: the parser's words, or EMPTY_FILE / NOT_A_LIST (store/json-files.ts). */
  error: string;
  /** VibeForge has a copy from the last time it read correctly, and serves that meanwhile. */
  saved: boolean;
}
