// The contract between the renderer and the main process. The renderer calls
// `call("agents.list")`; the main process implements every key of DeskMethods.
import type {
  AccountIdentity,
  AccountLoginLaunch,
  AccountProviderId,
  AccountProviderMode,
  AccountProviderSpec,
  AccountsFile,
  AccountView,
  AddAccountInput,
  ProviderAccountsView,
  SavedAccount,
  SavedProviderAccounts,
  SwitchAccountResult,
} from "./accounts.js";
export type {
  AccountIdentity,
  AccountLoginLaunch,
  AccountProviderId,
  AccountProviderMode,
  AccountProviderSpec,
  AccountsFile,
  AccountView,
  AddAccountInput,
  ProviderAccountsView,
  SavedAccount,
  SavedProviderAccounts,
  SwitchAccountResult,
};
import type { AgyOrchestratorConfig, AgyOrchestratorRole, PlannerModel } from "./launch-options.js";
export type { AgyOrchestratorConfig, AgyOrchestratorRole };
import type {
  BrowserBookmark,
  BrowserClosedTab,
  BrowserCommand,
  BrowserDownloadItem,
  BrowserFindState,
  BrowserHistoryEntry,
  BrowserMemorySummary,
  BrowserPrefs,
  BrowserSearchEngine,
  BrowserSleepMinutes,
  BrowserSoundState,
  BrowserState,
  BrowserSuggestion,
  BrowserSuggestions,
  BrowserTab,
} from "./browser.js";
export type {
  BrowserBookmark,
  BrowserClosedTab,
  BrowserCommand,
  BrowserDownloadItem,
  BrowserFindState,
  BrowserHistoryEntry,
  BrowserMemorySummary,
  BrowserPrefs,
  BrowserSearchEngine,
  BrowserSleepMinutes,
  BrowserSoundState,
  BrowserState,
  BrowserSuggestion,
  BrowserSuggestions,
  BrowserTab,
};
import type { MemoryProposal } from "./memory.js";
import type { FilePreviewData, ResolvedTerminalFile, TerminalFileKind, TerminalFileTarget, TerminalUrlTarget } from "./terminal-links.js";
export type { FilePreviewData, ResolvedTerminalFile, TerminalFileKind, TerminalFileTarget, TerminalUrlTarget };
import type { ComputerFacts } from "./computer.js";
import type { Swarm } from "./swarm.js";
import type {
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
} from "./security.js";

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
};
export { DEFAULT_PROTECTED_PATHS, KEYRING_TOKEN_SENTINEL } from "./security.js";
import type {
  DeskAgent,
  DeskPayload,
  DeskSession,
  DeskState,
  DeskWorkspace,
  PhoneKeyName,
  PhoneOrchestrator,
  PhoneRunning,
  PhoneStep,
  PhoneTurn,
  RemoteDeskPayload,
  RemoteDiffPayload,
  RemoteLaunchInput,
  RemoteMachine,
  RemoteMachineState,
  RemoteOrchestratorPayload,
  RemoteScreenControl,
  RemoteScreenEvent,
  RemoteScreenInfo,
  RemoteSessionPayload,
  ScreenChoice,
  ScreenMonitor,
  ScreenStatus,
  ScreenUnavailableReason,
  ScreenWorkspace,
} from "./remote.js";
export type {
  DeskAgent,
  DeskPayload,
  DeskSession,
  DeskState,
  DeskWorkspace,
  PhoneKeyName,
  PhoneOrchestrator,
  PhoneRunning,
  PhoneStep,
  PhoneTurn,
  RemoteDeskPayload,
  RemoteDiffPayload,
  RemoteLaunchInput,
  RemoteMachine,
  RemoteMachineState,
  RemoteOrchestratorPayload,
  RemoteScreenControl,
  RemoteScreenEvent,
  RemoteScreenInfo,
  RemoteSessionPayload,
  ScreenChoice,
  ScreenMonitor,
  ScreenStatus,
  ScreenUnavailableReason,
  ScreenWorkspace,
};
export {
  cleanTailnetUrl,
  normalizeRemoteUrl,
  packScreenOps,
  parseRemotePairInput,
  REMOTE_WS_CLOSE_LOCKED,
  REMOTE_WS_CLOSE_SCREEN_OFF,
  REMOTE_WS_CLOSE_UNPAIRED,
  SCREEN_BTN_LEFT,
  SCREEN_BTN_MIDDLE,
  SCREEN_BTN_RIGHT,
  SCREEN_BTN_WHEEL_DOWN,
  SCREEN_BTN_WHEEL_LEFT,
  SCREEN_BTN_WHEEL_RIGHT,
  SCREEN_BTN_WHEEL_UP,
  SCREEN_OP_COMMIT,
  SCREEN_OP_COPY,
  SCREEN_OP_FILL,
  SCREEN_OP_JPEG,
  SCREEN_OP_KEY,
  SCREEN_OP_POINTER,
  SCREEN_OP_RESIZE,
  SCREEN_OP_RGBA,
  unpackScreenOps,
} from "./remote.js";
export type { KeyEventLike } from "./keysyms.js";
export { fKey, KEY, keysymForCodePoint, keysymForDomKey, keysymForKeyEvent } from "./keysyms.js";
import type { ExternalSkillCandidate } from "../core/skill-bridge.js";
export type { ExternalSkillCandidate };
import type { PlaybookService, PlaybookServiceSource, WorkspaceServiceConfig } from "./playbooks.js";
export type { PlaybookService, PlaybookServiceSource, WorkspaceServiceConfig };
import type { TaskChecklistItem } from "./task-graph.js";
export type { TaskChecklistItem };
import type { FileLinesResult, FileNode, WorkspaceFileHit } from "../core/files.js";
import type { RunQuery } from "../core/store.js";
import type {
  AgentInput,
  ChatView,
  CutOffRun,
  Launched,
  Queued,
  RoutineInput,
  RoutineView,
  RunBundle,
  RunHit,
  RunRestoreAvailability,
  RunRestorePreview,
  RunRestoreResult,
  RunRestoreUndoResult,
  RunUpkeep,
  RunView,
  LeftAloneReason,
  RestoreFileAction,
  RestoreItem,
  RestorePick,
  SchedulePreview,
  SendResult,
  SkillInput,
  StorageSummary,
  TaskAnswer,
  TaskSaid,
  TaskInput,
  TaskView,
  TermSize,
  WorkspaceSummary,
} from "../core/team-service.js";
import type { Palette, ThemeChoice, ThemeList } from "../core/theme.js";
import type {
  Agent,
  AgentTier,
  Engine,
  EngineRow,
  LayoutNode,
  LiveSession,
  LocalHarness,
  LocalServerSettings,
  LocalSettings,
  VibyRoute,
  Routine,
  RunOrigin,
  Schedule,
  Settings,
  Skill,
  AgentTalkSettings,
  OrchestratorMode,
  OrchestratorSettings,
  VibyWebSettings,
  VibyWebSearch,
  ComputerUseSettings,
  ComputerUseGrant,
  ComputerUsePace,
  CodeWorkbenchEvent,
  CodeWorkbenchScope,
  CutOff,
  SoundSettings,
  TalkState,
  TaskStatus,
  Topic,
  UnreadableFile,
  UnreadableItem,
  LibraryKind,
  VoiceSettings,
  WorkspaceCategory,
} from "../core/types.js";
import type { InstallKind, Release } from "../core/updates.js";
import type { LocalModelInfo, LocalRuntimeStatus, LocalServerKind, LocalServerProbe } from "../core/local.js";
import type { LocalServerState, LocalServerView } from "./local.js";

export type { LocalServerState, LocalServerView };
import type { UsageSummary } from "../core/usage.js";
import type { PlanSummary } from "../core/plans.js";
import type { Activity } from "../core/activity.js";
import type { VoiceAction } from "../core/control.js";
import type { ModelChoice, SpeechPhase, VoiceChoice } from "../core/voice.js";
import type { BranchList } from "../core/branches.js";
import type { Cue } from "./chimes.js";
import type { ReactionRecord, VibyReaction } from "./reactions.js";
import type { VibyReminder } from "./reminders.js";
import type { WatchRequest } from "./watch.js";
import type {
  LiveRequestBinding,
  MissedProactiveCall,
  MissedProactiveReason,
  ProactiveCallPhase,
  ProactiveCallState,
  ProactiveEventKind,
  ProactiveTriggerEvent,
  ProactiveVoiceMode,
  ProactiveVoiceSettings,
  QuietHours,
  VibyWatch,
  WatchCondition,
  WatchInput,
  WatchScope,
  WatchView as ProactiveVoiceView,
} from "./proactive-voice.js";
export type {
  LiveRequestBinding,
  MissedProactiveCall,
  MissedProactiveReason,
  ProactiveCallPhase,
  ProactiveCallState,
  ProactiveEventKind,
  ProactiveTriggerEvent,
  ProactiveVoiceMode,
  ProactiveVoiceSettings,
  ProactiveVoiceView,
  QuietHours,
  VibyWatch,
  WatchCondition,
  WatchInput,
  WatchScope,
};
import type { RambleDistillInput, RambleEngineOption, RambleItem, RambleItemPatch, RambleMeta, RambleTargetKind } from "./rambles.js";
export type { RambleDistillInput, RambleEngineOption, RambleItem, RambleItemPatch, RambleMeta, RambleTargetKind };
import type { WorkspaceFile, WorkspacePatch } from "../core/workspaces.js";
import type {
  Looking,
  MaestroCopy,
  MaestroNote,
  OrchestratorActivity,
  OrchestratorCheck,
  OrchestratorProblem,
  OrchestratorStep,
  OrchestratorThreadSummary,
  OrchestratorTurn,
  OrchestratorView,
  StepIssue,
  StepPatch,
  WatchStatus,
} from "../core/orchestrator.js";

import type { MergeResult } from "../core/sync/git-rescue.js";
import type { SyncMode } from "../core/sync/protocol.js";
import type { SyncConflict, SyncMachine, SyncOffer, SyncRequest, SyncShare, SyncView } from "../core/sync/types.js";
import type { LibraryItemView, LibraryView } from "../core/sync/library.js";

export type { LibraryItemView, LibraryView, MergeResult, SyncConflict, SyncMachine, SyncMode, SyncOffer, SyncRequest, SyncShare, SyncView };
export type {
  MaestroCopy,
  MaestroNote,
  OrchestratorActivity,
  OrchestratorCheck,
  OrchestratorProblem,
  OrchestratorStep,
  OrchestratorThreadSummary,
  OrchestratorTurn,
  OrchestratorView,
  StepIssue,
  StepPatch,
  WatchStatus,
};
import type { ApplyResult, CopyReview, ReviewFile, WorkingCopy } from "../core/worktrees.js";

export type { ApplyResult, CopyReview, ReviewFile, WorkingCopy, BranchList };
import type {
  ViewerArtifact,
  ViewerArtifactSource,
  ViewerContextData,
  ViewerMode,
  ViewerOpenRequest,
  ViewerResolution,
  ViewerStateSnapshot,
} from "./viewer.js";

export type {
  ViewerArtifact,
  ViewerArtifactSource,
  ViewerContextData,
  ViewerMode,
  ViewerOpenRequest,
  ViewerResolution,
  ViewerStateSnapshot,
};
import type { Deleted } from "../core/team-service.js";

export type { Deleted };
export type { VibyReminder };

export type {
  Agent,
  AgentTier,
  AgentInput,
  ChatView,
  Engine,
  EngineRow,
  FileLinesResult,
  FileNode,
  WorkspaceFileHit,
  LayoutNode,
  Launched,
  Queued,
  LiveSession,
  LocalHarness,
  LocalModelInfo,
  LocalRuntimeStatus,
  LocalServerKind,
  LocalServerProbe,
  LocalServerSettings,
  LocalSettings,
  VibyRoute,
  Palette,
  ThemeChoice,
  ThemeList,
  Routine,
  RoutineInput,
  RoutineView,
  RunBundle,
  RunHit,
  RunQuery,
  RunRestoreAvailability,
  RunRestorePreview,
  RunRestoreResult,
  RunRestoreUndoResult,
  RunUpkeep,
  RunView,
  LeftAloneReason,
  RestoreFileAction,
  RestoreItem,
  RestorePick,
  Schedule,
  SchedulePreview,
  StorageSummary,
  SendResult,
  Settings,
  Skill,
  SkillInput,
  TaskInput,
  TalkState,
  TaskAnswer,
  TaskSaid,
  TaskStatus,
  TaskView,
  TermSize,
  WorkspaceSummary,
  Topic,
  UnreadableItem,
  LibraryKind,
  AgentTalkSettings,
  OrchestratorMode,
  OrchestratorSettings,
  VibyWebSettings,
  VibyWebSearch,
  ComputerUseSettings,
  ComputerUseGrant,
  ComputerUsePace,
  SoundSettings,
  VoiceSettings,
  WorkspaceFile,
  InstallKind,
  Release,
  UsageSummary,
  PlanSummary,
  Activity,
};
export type { UsageSource, UsageSpan, UsagePeriod, UsageLimit, Tokens, WorkspaceUsageEntry } from "../core/usage.js";
export type { PlanProvider, PlanWindow, PlanPoint, PlanProblem, PlanId } from "../core/plans.js";
export type { Workspace, WorkspaceCategory, WorkspaceCopySetup, RoutineRunResult, RunOrigin, RunStatus, PaneLaunch, UnreadableFile, CutOff, CodeWorkbenchEvent, CodeWorkbenchScope } from "../core/types.js";
export type { CutOffRun } from "../core/team-service.js";

/** Partial settings patch supporting nested partial updates for `companion`, `local`, and `security`. */
export type SettingsPatch = Partial<Omit<Settings, "companion" | "local" | "security" | "rail">> & {
  companion?: Partial<Settings["companion"]>;
  local?: Partial<Omit<LocalSettings, "server">> & { server?: Partial<LocalServerSettings> };
  security?: Partial<SecuritySettings>;
  rail?: Partial<Settings["rail"]>;
};

export interface AppInfo {
  version: string;
  configRoot: string;
  dataRoot: string;
  home: string;
  hostRunning: boolean;
  /** Why the terminal host isn't running, when it failed to start or kept crashing. */
  hostError: string | null;
  /** The Node and libuv the terminal host runs on (Electron's own), once it has started. */
  hostRuntime: { node: string; uv: string } | null;
  electron: string;
  chrome: string;
  node: string;
  os: string;
  repo: string;
  /** Where the app itself lives, and how it was installed there. */
  appPath: string;
  install: InstallKind;
  /** VibeForge's own log (events and errors; never prompts or terminal output). */
  logFile: string;
  /** Errors nothing was there to handle, in the main process and the terminal host, since VibeForge started. */
  unexpectedErrors: number;
}

/**
 * Something the main process tells the person, said once. The page words it (app.notice.*): a
 * window that crashed and was reloaded, terminals cut off by the terminal host stopping, a host
 * that stopped answering, and errors nothing handled.
 */
export type DeskNotice =
  | { id: "window-reloaded"; reason: string }
  | { id: "host-stopped"; terminals: number; runIds: string[] }
  | { id: "host-stalled" }
  | { id: "host-answering" }
  | { id: "errors"; count: number }
  /** An agent proposed a line for its memory; it waits on the agent's Memory tab. */
  | { id: "memory-proposed"; agentId: string; agentName: string; note: string; flagged: boolean; waiting: number }
  /** A desktop notification said inside the window instead, while you're using VibeForge; Open goes where its click would. */
  | { id: "note"; title: string; body: string; target: NoteTarget };

/** Where a notification's click goes: a route the page gave, else the task, routine, run, chat or workspace it names. */
export interface NoteTarget {
  runId?: string;
  taskId?: string;
  routineId?: string;
  workspaceId?: string | null;
  chatId?: string | null;
  agentId?: string | null;
  route?: unknown;
}

export interface UpdateInfo {
  current: string;
  /** The newest published release, or null when none is known (not checked yet, or none published). */
  latest: Release | null;
  available: boolean;
  checking: boolean;
  checkedAt: string | null;
  error: string | null;
  install: InstallKind;
  /** What "Update now" runs in a terminal; null when this copy updates some other way. */
  command: string | null;
  /**
   * The releases between this version and the newest, newest first, so someone who skipped some
   * reads what each changed. Empty when none were skipped or the list couldn't be read.
   */
  between: Release[];
  /** The version installed before this one, still on disk, that Go back returns to; null when there is none. */
  goBack: { version: string; command: string } | null;
}

export type VoicePhase = "idle" | "recording" | "transcribing";

/** Sent many times a second while recording, for the level meter and the timer. */
export interface VoiceState {
  phase: VoicePhase;
  /** 0–1, for the meter. */
  level: number;
  seconds: number;
  /** In conversation mode: whether someone has started, or finished, speaking. */
  speech: SpeechPhase | null;
}

/** Where a call with Viby is: waiting for you, hearing you, working out the words, waiting for Viby, or Viby talking. */
export type CallPhase = "listening" | "hearing" | "transcribing" | "thinking" | "speaking";

/** A call with Viby: the microphone stays open, what you say goes to Viby, and the answer is read aloud. */
export interface CallState {
  on: boolean;
  phase: CallPhase;
  /** 0–1, for the meter, while it is listening. */
  level: number;
  /** What was last heard. */
  heard: string;
  /** What Viby last answered. */
  said: string;
  /** A plan waits for a spoken "go" or "cancel" (or its card's buttons). */
  waiting: boolean;
  /** Viby's answers can be read aloud here: talk-back is on and Piper, a voice and a player are all found. */
  spoken: boolean;
  /** Why the call ended, when it ended by itself (the microphone closed). */
  error: string | null;
  /** Talking while Viby speaks stops it: the speech detector is listening, and Viby can't hear itself (echo cancellation, or headphones as Settings say). */
  talkOver: boolean;
  /** Viby heard its own voice in this call and took it for the person's; talking over it is off until the call ends. */
  heardItself: boolean;
  /** The microphone is muted by the person while keeping the call open. */
  muted?: boolean;
  /** Words heard so far while the person is still speaking in this utterance. */
  liveHeard?: string;
  /** Epoch ms when Piper audio playback started for the current `speaking` turn. */
  speechStartedAt?: number;
  /** Known audio duration in ms for the current `speaking` turn once Piper finishes synthesizing. */
  speechDurationMs?: number;
}

export type DownloadKind = "model" | "voice" | "sherpa";

/** What dictation found on this machine. */
export interface VoiceStatus {
  /** The recorder's name ("pw-record"), or null when none was found. */
  recorder: string | null;
  server: string | null;
  cli: string | null;
  /** sherpa-onnx-offline path for ONNX models (Parakeet, Canary, Moonshine), or null when not installed yet. */
  sherpa?: string | null;
  /** The model that will be loaded, or null when none was found. */
  model: string | null;
  /** Every model file found, best first. */
  models: string[];
  /** Where downloaded models go. */
  modelDir: string;
  /** What whisper listens for with this model and setting: a code, or "auto". */
  language: string;
  ready: boolean;
  catalog: Array<ModelChoice & { path: string | null }>;
  download: { kind: DownloadKind; id: string; received: number; total: number } | null;
  downloadError: string | null;
  /** Piper, for Viby's spoken replies; null when it isn't installed. */
  piper: string | null;
  /** The audio player's name ("pw-play"), or null. */
  player: string | null;
  /** A call listens for speech itself: the detector's model that comes with VibeForge can be read. */
  detector: boolean;
  /** PipeWire can be asked to cancel echo for a call: its recorder, `pipewire` and `pw-cli` are all here. */
  echoCancel: boolean;
  /** Every Piper voice found. */
  voices: string[];
  /** Viby's Piper voice. */
  speaker: string | null;
  voiceDir: string;
  voiceCatalog: Array<VoiceChoice & { path: string | null }>;
  /** Something is being read aloud right now. */
  speaking: boolean;
  /** Where `vibeforge --voice …` reaches this window. */
  controlSocket: string;
  /** Lines for Hyprland that reach VibeForge's voice from anywhere, and the file they belong in. */
  hyprland: { file: string; text: string; installed: boolean };
}

export interface Dictation {
  text: string;
  seconds: number;
  /** Milliseconds from key-up to words. */
  tookMs: number;
  /** Why nothing came back: a stray tap, a silent mic, or whisper heard no words. */
  empty: "short" | "silent" | "nothing" | null;
  /** The recording ran to the limit (MAX_SECONDS) and stopped there by itself. */
  full?: boolean;
  /** The microphone stopped by itself partway (unplugged, PipeWire restarting): what it said. */
  micStopped?: string;
  /** Pieces of a long dictation that couldn't be heard; each is marked […] in `text`. */
  gaps?: number;
  /** None of it could be turned into text: why. */
  failed?: string;
  /** Its audio is kept (in memory, for a while) for voice.retry: with gaps, or when it failed. */
  retryId?: string;
}

export interface CompanionStatus {
  listening: boolean;
  /** http://127.0.0.1:port while the page is up. */
  url: string | null;
  error: string | null;
  /**
   * Requests since the page started that came through a tailnet name without Tailscale's sign-in
   * header: Tailscale Funnel (the page open to the internet), or a tagged device.
   */
  unsigned?: number;
  /**
   * While Pairing codes expire is on (Settings → Security & privacy): when the code stops pairing
   * (ms since 1970; in the past once it has expired). Null while it is off.
   */
  codeExpiresAt?: number | null;
}

/** How a phone reaches the phone page, as this computer's Tailscale tells it. */
export interface PhoneReach {
  /** Tailscale on this computer: not installed, installed but not connected, or connected. */
  tailscale: "missing" | "off" | "on";
  /** What this computer is called on the tailnet ("desktop.tail1234.ts.net"), once connected. */
  name: string | null;
  /** The https address a phone opens: where Tailscale Serve shares the page. Null until it does. */
  url: string | null;
  /** That address is open to the internet too (Tailscale Funnel), not only to your own devices. */
  funnel: boolean;
  /** The command that shares the page, to run once in a terminal. */
  command?: string;
}

/** Remote screen readiness on this computer, for Settings → Phone step 5. */
export interface PhoneScreenSetup {
  available: boolean;
  reason?: import("../core/companion-screen.js").ScreenUnavailableReason;
  installHint?: string;
  compositor?: string;
  monitors: number;
}

export interface PtySnapshot {
  ansi: string;
  /** The screen as text, for the phone. The window keeps using `ansi`. */
  plain: string;
  seq: number;
  cols: number;
  rows: number;
  alive: boolean;
}

export interface DockBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type DockViewport = "desktop" | "tablet" | "mobile";

export interface DockLogEntry {
  id: string;
  kind: "console" | "http";
  level: "warn" | "error";
  text: string;
  url?: string;
  status?: number;
  at: string;
}

export interface DockState {
  /** The workspace this page belongs to. A late event from another workspace is ignored. */
  workspaceId: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
  zoom?: number;
  viewport?: DockViewport;
  logs?: DockLogEntry[];
  find?: { active: number; total: number } | null;
}

export interface DeskMethods {
  "app.info": () => AppInfo;
  /** What the main process had to say while no page was listening (a window that crashed and came back); taking them marks the page as listening. */
  "app.notices": () => DeskNotice[];
  "app.palette": () => Palette;
  /** Every theme Settings can pin, and the desktop's own. */
  "app.themes": () => ThemeList;
  "app.openPath": (target: string) => void;
  "app.showInFolder": (target: string) => void;
  "app.openExternal": (url: string) => void;
  "app.pickFolder": (title?: string) => string | null;
  /** What VibeForge depends on, looked for now: Settings → This computer and Copy diagnostics. */
  "app.computer": () => ComputerFacts;
  "app.pathExists": (target: string) => boolean;
  "app.toggleDevTools": () => void;
  /** Restart VibeForge; `update` says it is to finish an update, so cut-off CLIs reopen by themselves. */
  "app.restart": (opts?: { reason?: "update" }) => void;
  "app.copyText": (text: string) => void;
  /** Bring the window forward, so a transcript dictated from another desktop is on screen. */
  "app.focus": () => void;
  /** The clipboard's text, and whether it also holds an image. */
  "app.clipboard": () => { text: string; image: boolean };
  /** First raster image on the clipboard as a data URL, or null (used when DOM paste hides images on Wayland). */
  "app.clipboardImage": () => string | null;
  /** Token usage from the CLIs' own logs, or null when Settings turn it off. */
  "usage.summary": () => UsageSummary | null;
  /**
   * How much of each coding plan is used: Codex from its logs, and Claude, Grok and Kimi when
   * Settings allow asking them. Null when there's nothing to show. `fresh` asks again now.
   */
  "plans.summary": (fresh?: boolean) => PlanSummary | null;
  /** The contribution graph for Home, or null when Settings turn it off. `fresh` skips the cache. */
  "activity.get": (fresh?: boolean) => Activity | null;
  /** A desktop notification (when Settings allow them) that opens the chat or workspace when clicked. */
  /** `route` is where a click on it goes, handed back as it was in "open-route". */
  /** `always`: shown even with notifications off in Settings (a test, or the answer to a key just pressed); `silent`: no desktop sound. */
  "app.notify": (note: { title: string; body: string; workspaceId?: string | null; chatId?: string | null; agentId?: string | null; route?: unknown; always?: boolean; silent?: boolean }) => void;
  /** Omarchy's Do Not Disturb is on. */
  "app.doNotDisturb": () => boolean;
  /** Plays a chime through pw-play at `volume` (0 to 1). False when this machine can't, and the window plays it itself. */
  "app.chime": (name: Cue, volume: number) => boolean;
  /** "Start at login, in the tray": whether the autostart entry is there, and setting it. */
  "app.autostart": () => boolean;
  "app.setAutostart": (on: boolean) => boolean;
  /** How many CLIs and chats are waiting for you, for the tray icon's dot. */
  /** The CLIs and chats waiting for you, for the tray: how many, and each one's name and place. */
  "app.attention": (state: { count: number; waiters: TrayWaiter[] }) => void;
  /** The last lines of VibeForge's own log, oldest first. */
  "app.logTail": (lines: number) => string[];

  "updates.get": () => UpdateInfo;
  "updates.check": () => UpdateInfo;
  /** Starts the update command in a terminal. */
  "updates.run": (size?: TermSize) => { ptyId: string };
  /** Starts Go back (the installer's --rollback) in a terminal. */
  "updates.rollback": (size?: TermSize) => { ptyId: string };

  "settings.get": () => Settings;
  "settings.save": (patch: SettingsPatch) => Settings;
  /** settings.json, engines.json, workspaces.json or chats.json, there but not readable right now. */
  "files.unreadable": () => UnreadableFile[];
  /** Moves an unreadable file (one listed above) to `<name>.broken` and puts back its last good copy. */
  "files.restoreSaved": (file: string) => void;
  /** Whether the phone page is listening, and why not when it failed to bind. */
  "companion.status": () => CompanionStatus;
  /**
   * Pair another device (Pairing codes expire on): the current code gets five more minutes, nobody is
   * signed out. Returns when it stops working (ms). The window's own button; Viby and phones can't.
   */
  "companion.renewCode": () => number;
  /** Where a phone can open the page, asked of this computer's Tailscale. Nothing is changed. */
  "companion.reach": () => PhoneReach;
  /** Whether wayvnc and a supported Wayland compositor are ready for phone Remote Screen. */
  "companion.screenStatus": () => PhoneScreenSetup;
  "engines.list": () => Engine[];
  "engines.recheck": () => Engine[];
  "engines.save": (rows: EngineRow[]) => Engine[];

  "accounts.list": () => ProviderAccountsView[];
  "accounts.add": (input: AddAccountInput) => AccountView;
  "accounts.use": (provider: AccountProviderId, accountId: string) => SwitchAccountResult;
  "accounts.rename": (provider: AccountProviderId, accountId: string, label: string) => AccountView;
  "accounts.remove": (provider: AccountProviderId, accountId: string) => void;
  "accounts.login": (provider: AccountProviderId, accountId: string, size?: TermSize) => AccountLoginLaunch;
  "accounts.handoffPane": (ptyId: string) => { switched: boolean; ptyId?: string };
  /** Detect local AI binaries, coding CLIs, loopback servers, and the configured Local AI server. */
  "local.status": (url?: string) => LocalRuntimeStatus;
  /** Probe a specific OpenAI-compatible Local AI or home-network server address. */
  "local.probe": (url: string) => LocalServerProbe;
  /** The server VibeForge starts from Settings → Local AI: what it would run, and how it is doing. */
  "local.server": () => LocalServerView;
  /** Start that server; it answers at `state.url` once `state.status` is "running". */
  "local.serverStart": () => LocalServerView;
  /** Stop the server VibeForge started (one it didn't start is left alone). */
  "local.serverStop": () => LocalServerView;

  "workspaces.list": () => WorkspaceFile;
  /** Git state and recent run timestamp per workspace id, for filtering and sorting the workspace list. */
  "workspaces.status": () => Record<string, WorkspaceSummary>;
  "workspaces.add": (folder: string, categoryId?: string | null) => WorkspaceFile;
  /** Takes a workspace out of VibeForge (its folder stays on disk), with Undo. Its terminals in Code stop. */
  "workspaces.remove": (id: string) => Deleted;
  "workspaces.select": (id: string) => void;
  "workspaces.move": (id: string, toIndex: number) => WorkspaceFile;
  "workspaces.update": (id: string, patch: WorkspacePatch) => WorkspaceFile;
  "workspaces.addCategory": (name: string) => { file: WorkspaceFile; category: WorkspaceCategory };
  "workspaces.renameCategory": (id: string, name: string) => WorkspaceFile;
  "workspaces.moveCategory": (id: string, toIndex: number) => WorkspaceFile;
  /** Deletes a category tab while keeping every workspace intact (Undo brings the tab and assignments back). */
  "workspaces.deleteCategory": (id: string) => Deleted;
  "workspaces.setCategory": (workspaceIds: string[], categoryId: string, on: boolean) => WorkspaceFile;
  /** Local branches of a workspace's repository. An empty repo means the folder is not one. */
  "workspaces.branches": (id: string) => BranchList;
  /** Check a branch out beside this workspace. The workspace folder stays on its current branch. */
  "workspaces.openBranch": (id: string, branch: string) => WorkspaceFile;
  /** Stop and close targeted or stale/exited panes strictly inside `workspaceId`. */
  "workspaces.closePanes": (input: {
    workspaceId: string;
    paneIds?: string[];
    ptyIds?: string[];
    runIds?: string[];
    scope?: CodeWorkbenchScope;
    stopLive?: boolean;
  }) => { workspaceId: string; closedPaneIds: string[]; stoppedPtyIds: string[]; remainingPaneIds: string[] };
  /** Saved, `.vibeforge/playbook.yaml`, and auto-discovered companion services for a workspace. */
  "workspaces.playbook": (workspaceId: string) => PlaybookService[];
  /** Start a workspace companion service in a managed terminal (always user-triggered). */
  "workspaces.runService": (
    workspaceId: string,
    opts: { id?: string; name: string; command: string; cwd?: string; url?: string } & TermSize,
  ) => { ptyId: string };
  "layouts.get": (workspaceId: string) => LayoutNode | null;
  "layouts.save": (workspaceId: string, layout: LayoutNode | null) => void;
  "files.list": (dir: string) => FileNode[];
  /** Watch a workspace root folder for live changes (`null` stops watching). */
  "files.watch": (dir: string | null) => void;
  /** Git status badge map (`M`/`A`/`D`/`R`/`U`/`?` for files, `"dirty"` for ancestor folders). */
  "files.gitStatus": (dir: string) => Record<string, string>;
  /** Fuzzy-search workspace files (respecting `.gitignore` and Protected Paths). */
  "files.search": (dir: string, query: string, limit?: number) => WorkspaceFileHit[];
  "files.resolveLinks": (candidates: string[], cwd: string) => ResolvedTerminalFile[];
  "files.readPreview": (target: string) => FilePreviewData;
  "files.readLines": (target: string, startLine: number, endLine: number) => FileLinesResult;
  "files.viewerContext": (target: string, workspaceId?: string) => ViewerContextData;
  "files.viewerRecent": (workspaceId?: string) => ViewerArtifact[];
  "files.viewerMediaUrl": (target: string) => string | null;
  "files.viewerPick": (defaultDir?: string) => string | null;
  "files.copyImage": (target: string) => boolean;
  "viewer.reportState": (state: Partial<ViewerStateSnapshot>) => ViewerStateSnapshot;
  "app.setFullscreen": (on: boolean) => boolean;

  /** The agent, skill, routine and task files the lists left out because they couldn't be read. */
  "library.unreadable": () => UnreadableItem[];
  "agents.list": () => Agent[];
  "agents.save": (input: AgentInput) => Agent;
  "agents.delete": (id: string) => Deleted;
  "agents.readMemory": (id: string) => string;
  "agents.writeMemory": (id: string, text: string) => void;
  /** Lines the agent proposed for its memory (`vibeforge remember`), waiting for the person; never sent to a CLI. */
  "agents.proposals": (id: string) => MemoryProposal[];
  /** How many proposed lines wait, per agent id (agents with none left out). */
  "agents.proposalCounts": () => Record<string, number>;
  /** Keep proposals: each goes into memory.md as a dated bullet. Gives the lines added. */
  "agents.keepProposals": (id: string, proposalIds: string[]) => { lines: string[] };
  /** Drop proposals, undone with undo.delete. */
  "agents.dropProposals": (id: string, proposalIds: string[]) => Deleted;

  "skills.list": () => Skill[];
  "skills.save": (input: SkillInput) => Skill;
  "skills.delete": (id: string) => Deleted;
  "skills.setAgents": (skillId: string, agentIds: string[]) => void;
  "skills.discoverExternal": () => ExternalSkillCandidate[];
  "skills.importExternal": (filePath: string) => Skill;
  "skills.exportToFolder": (skillId: string, targetRootDir: string) => { path: string };

  "routines.list": () => RoutineView[];
  "routines.save": (input: RoutineInput) => Routine;
  "routines.delete": (id: string) => Deleted;
  "routines.setEnabled": (id: string, enabled: boolean) => Routine;
  /** Waits its turn (Queued) while another coding CLI is busy in the folder, unless `now`. */
  "routines.runNow": (id: string, size?: TermSize, now?: boolean) => Launched | Queued;
  "routines.cancelWait": (id: string) => void;
  "routines.preview": (schedule: Schedule) => SchedulePreview;
  /** Everything an isolated routine's copy changed since it started, as a patch and file list. */
  "routines.copyDiff": (id: string) => CopyReview;
  /** Bring an isolated routine copy's changes into its folder as uncommitted edits, optionally skipping unticked files. */
  "routines.applyCopy": (id: string, skip?: string[]) => ApplyResult;
  /** Throw an isolated routine's copy away. */
  "routines.discardCopy": (id: string) => Deleted;

  "tasks.list": () => TaskView[];
  "tasks.save": (input: TaskInput) => TaskView;
  "tasks.delete": (id: string) => Deleted;
  /** Waits its turn (Queued) while another coding CLI is busy in the workspace, unless `now`. */
  "tasks.execute": (id: string, size?: TermSize, now?: boolean) => Launched | Queued;
  "tasks.cancelWait": (id: string) => TaskView;
  /** A finished run as a To do task for another agent. Nothing starts until Execute. */
  "tasks.handOff": (runId: string, agentId: string) => TaskView;
  /** Pick the task's last session back up; `followUp` is typed in and sent once it is ready. */
  "tasks.continue": (id: string, size?: TermSize, followUp?: string) => Launched;
  /** Words for the CLI that is open in a task. One that is asking something gets nothing; `asking` says what. */
  "tasks.say": (id: string, text: string) => TaskSaid;
  /** What the task's CLI said last; null before it has said anything. */
  "tasks.answer": (id: string) => TaskAnswer | null;
  "tasks.stop": (id: string) => TaskView;
  "tasks.setStatus": (id: string, status: TaskStatus) => TaskView;
  /** Arm or cancel automatic launch once all upstream `blockedBy` dependencies reach Done. */
  "tasks.setQueuedOnDeps": (id: string, on: boolean, size?: TermSize) => TaskView | Launched | Queued;
  /** Toggle one acceptance checklist item on a task. */
  "tasks.toggleChecklist": (id: string, itemId: string, done: boolean) => TaskView;
  /** Clear all Done tasks without pending copies into one Undo-able bin. */
  "tasks.clearDone": () => Deleted;
  /** Everything an isolated task's copy changed since it started, as a patch, with its list of files as Apply sees them. */
  "tasks.copyDiff": (id: string) => CopyReview;
  /**
   * Bring an isolated task's changes into its workspace as uncommitted edits, leaving out `skip`
   * (the files unticked in the review; both names of a rename). Without it, files an earlier
   * Apply brought in are left out.
   */
  "tasks.applyCopy": (id: string, skip?: string[]) => ApplyResult;
  /** Throw an isolated task's copy away. */
  "tasks.discardCopy": (id: string) => Deleted;

  "chats.list": (filter?: { agentId?: string | null }) => ChatView[];
  "chats.create": (input: {
    agentId?: string | null;
    engine?: string;
    prompt?: string;
    model?: string;
    effort?: string;
    cliMode?: string;
    agyOrchestrator?: AgyOrchestratorConfig | null;
  }) => ChatView;
  "chats.rename": (id: string, title: string) => ChatView;
  "chats.setEngine": (id: string, engine: string) => ChatView;
  "chats.setLaunchOptions": (
    id: string,
    options:
      | AgyOrchestratorConfig
      | { model?: string | null; effort?: string | null; cliMode?: string | null; agyOrchestrator?: AgyOrchestratorConfig | null }
      | null,
  ) => ChatView;
  "chats.delete": (id: string) => Deleted;
  /** Put back what a delete removed, while its Undo is still offered. */
  "undo.delete": (token: string) => void;
  "chats.send": (id: string, text: string, size?: TermSize) => SendResult;
  "chats.continue": (id: string, size?: TermSize) => SendResult;
  "chats.stop": (id: string) => void;

  /** A shell in the workspace; `command` is typed at its prompt with Enter once the shell is ready (a CLI the person clicked to start). */
  "code.shell": (opts: { workspaceId?: string; cwd?: string; command?: string; paneId?: string; continueRun?: string } & TermSize) => { ptyId: string; reopenFailed?: string };
  /** Type the command that reopens a cut-off run's session into this Code shell, at its prompt. */
  "code.reopen": (ptyId: string, runId: string) => void;
  "code.engine": (
    opts: {
      workspaceId: string;
      engineId: string;
      agentId?: string;
      prompt?: string;
      continueSession?: boolean;
      paneId?: string;
      continueRun?: string;
      model?: string;
      effort?: string;
      cliMode?: string;
      swarm?: boolean;
      orchestrated?: boolean;
      agyOrchestrator?: AgyOrchestratorConfig | null;
    } & TermSize,
  ) => Launched;
  "code.startInCopy": (
    opts: {
      workspaceId: string;
      engineId?: string;
      agentId?: string;
      branch?: string;
      prompt?: string;
      model?: string;
      effort?: string;
      cliMode?: string;
      agyOrchestrator?: AgyOrchestratorConfig | null;
      swarm?: boolean;
    } & TermSize,
  ) => Launched & { workspaceId: string; copyId: string; branch: string };

  "runs.list": (query?: RunQuery) => RunView[];
  "runs.inbox": () => RunView[];
  "runs.get": (id: string) => RunBundle;
  "runs.markOpened": (id: string, opened?: boolean) => void;
  "runs.markAllOpened": () => void;
  "runs.stop": (id: string) => void;
  "runs.continue": (id: string, size?: TermSize, followUp?: string) => Launched & { chatId: string | null; taskId: string | null };
  /** Record which Code pane owns a live or saved run so restarts and continues reattach 1-to-1. */
  "runs.assignPane": (ptyIdOrRunId: string, paneId: string) => boolean;
  /** What the last close of VibeForge cut off, to offer back; null when nothing is left to offer. */
  "runs.cutOff": () => { reason: CutOff; at: string; runs: CutOffRun[] } | null;
  /** Stop offering these (picked back up another way, or let go). */
  "runs.cutOffSettle": (runIds: string[]) => void;
  /** Runs whose title, prompt, transcript or folder hold the words typed, best first, with a snippet. */
  "runs.search": (text: string, limit?: number) => RunHit[];
  /** `saved` is the patch frozen when the run ended. `now` reads the folder as it is. */
  "runs.diff": (id: string, source?: "saved" | "now" | "own") => string;
  /** A finished run as Markdown for an issue or a pull request (src/core/run-markdown.ts). */
  "runs.markdown": (id: string) => string;
  /** Preview which files will be restored vs. left alone if putting files back as before this run. */
  "runs.restorePreview": (id: string) => RunRestorePreview;
  /** Put back exactly the files confirmed from the preview (path and what was on disk then); anything changed since is left alone. */
  "runs.restore": (id: string, picks: RestorePick[]) => RunRestoreResult;
  /** Put the run's end state back for the exact files restored by `runs.restore`, saying which it left alone. */
  "runs.undoRestore": (token: string) => RunRestoreUndoResult;

  /** Where VibeForge's disk space goes. */
  "storage.summary": () => StorageSummary;
  /** Compress ended runs and remove the ones Settings → Storage doesn't keep, now. */
  "storage.tidy": () => RunUpkeep;

  "live.list": () => LiveSession[];
  /** ZERG MODE: the sub-agents each live CLI has started; empty while it is off. */
  "swarms.list": () => Swarm[];

  /** The Orchestrator's conversation, and whether its planning CLI is answering. */
  "orchestrator.get": () => OrchestratorView;
  /** Say something to the Orchestrator. Resolves once it has answered (the answer comes as a turn). */
  "orchestrator.ask": (text: string, images?: string[]) => void;
  /** Read a saved image attachment from a Viby turn as a data URL, or null if missing. */
  "orchestrator.imageData": (name: string) => string | null;
  /** Where the person is in the window now, for Viby: said whenever it changes. */
  "app.looking": (looking: Looking | null) => void;
  "orchestrator.stopThinking": () => void;
  /** Stops a running headless Viby background command by id. */
  "orchestrator.stopCommand": (id: string) => boolean;
  /** Stops Viby thinking and halts any running plan (used by Double-Esc and the floating Stop pill). */
  "orchestrator.abortRun": () => void;
  /** The models a planning CLI offers (Claude Code's aliases, or what Grok Build and Antigravity list). */
  "orchestrator.models": (engineId: string) => PlannerModel[];
  /** Start a new conversation (archiving non-empty turns to threads). */
  "orchestrator.clear": () => void;
  /** Switch to a saved Viby conversation thread. */
  "orchestrator.selectThread": (threadId: string) => void;
  /** Rename a Viby conversation thread. */
  "orchestrator.renameThread": (threadId: string, title: string) => void;
  /** Delete a saved Viby conversation thread (with Undo). */
  "orchestrator.deleteThread": (threadId: string) => Deleted;
  /** Read Viby's durable plain-text memory (~/.config/vibeforge/viby.md). */
  "orchestrator.readMemory": () => string;
  /** Save Viby's durable plain-text memory (~/.config/vibeforge/viby.md). */
  "orchestrator.writeMemory": (text: string) => void;
  /** What the person thought of one of Viby's answers (null takes it back), and what they want instead. */
  "orchestrator.react": (turnId: string, reaction: VibyReaction | null, note?: string) => void;
  /** Every reaction Viby learns from, newest first. */
  "orchestrator.reactions": () => ReactionRecord[];
  "orchestrator.forgetReaction": (turnId: string) => void;
  /** Make a reminder, or (with an id) change one. `due` is an ISO time, `leads` the minutes ahead to alert at too. */
  "reminders.save": (input: { id?: string; text: string; due: string; leads: number[]; workspaceId?: string }) => VibyReminder;
  /** Put a reminder's alert away for this many minutes. */
  "reminders.snooze": (id: string, minutes: number) => void;
  /** Put the alert away. Later ones still come; after the last, the reminder is done. */
  "reminders.dismiss": (id: string) => void;
  "reminders.done": (id: string) => void;
  /** Viby's reminders, the ones showing an alert first, then the soonest. */
  "reminders.delete": (id: string) => Deleted;
  /** Put Viby on watch over some open CLIs, change the watch that is on (what is left out stays), or stop it. */
  "watch.start": (request: WatchRequest) => void;
  "watch.change": (patch: Partial<WatchRequest>) => void;
  "watch.stop": () => void;
  /** Proactive voice calling rules, snooze, missed calls, and live announcement controls. */
  "proactive.view": () => ProactiveVoiceView;
  "proactive.interpret": (text: string) => { events: ProactiveEventKind[]; conditions: WatchCondition[]; includeSwarms: boolean };
  "proactive.saveRule": (input: WatchInput) => VibyWatch;
  "proactive.deleteRule": (id: string) => Deleted;
  "proactive.setRuleActive": (id: string, active: boolean) => VibyWatch;
  "proactive.snooze": (minutes?: number, ruleId?: string) => ProactiveVoiceView;
  "proactive.clearSnooze": (ruleId?: string) => ProactiveVoiceView;
  "proactive.clearMissed": (id?: string) => ProactiveVoiceView;
  "proactive.get": () => ProactiveCallState;
  "proactive.accept": (callId?: string) => ProactiveCallState;
  "proactive.decline": (callId?: string) => ProactiveCallState;
  "proactive.callSnooze": (minutes?: number, callId?: string) => ProactiveCallState;
  "proactive.end": (callId?: string) => ProactiveCallState;
  "proactive.test": () => ProactiveCallState;
  /** Go: carry out a waiting plan. */
  "orchestrator.crew": (id: string, action: "draft" | "send" | "dismiss" | "auto" | "pause", text?: string) => boolean;
  "orchestrator.run": (turnId: string) => void;
  "orchestrator.cancel": (turnId: string) => void;
  "orchestrator.editStep": (turnId: string, stepId: string, patch: StepPatch) => void;
  "orchestrator.removeStep": (turnId: string, stepId: string) => void;
  /** A step's copy: its changes, Apply into the workspace it came from, or Discard (undone with undo.delete). */
  "orchestrator.copyDiff": (copyId: string) => CopyReview;
  "orchestrator.applyCopy": (copyId: string, skip?: string[]) => ApplyResult;
  "orchestrator.discardCopy": (copyId: string) => Deleted;

  /** RambleVibes inbox: offline voice/text rambles distilled into agent-legible prompts. */
  "rambles.list": () => RambleItem[];
  "rambles.update": (id: string, patch: RambleItemPatch) => RambleItem;
  "rambles.delete": (id: string) => Deleted;
  "rambles.clear": () => Deleted;
  "rambles.sendToViby": (id: string) => { text: string; deleted: Deleted };

  /** Sync between machines: this machine, the paired ones, what is shared, offered and waiting for a choice. */
  "sync.view": () => SyncView;
  /** Fetches the pinned Syncthing into a copy that doesn't carry it (a git checkout). */
  "sync.install": () => void;
  /** Pairs with the machine whose code was pasted. */
  "sync.addMachine": (code: string) => void;
  "sync.acceptMachine": (id: string) => void;
  "sync.ignoreMachine": (id: string) => void;
  /** Unpairs: everything synced with it stops, the files stay. */
  "sync.removeMachine": (id: string) => void;
  "sync.share": (workspaceId: string, machineId: string, options: { mode: SyncMode; filesOnly: boolean }) => void;
  "sync.updateShare": (folderId: string, options: { mode: SyncMode; filesOnly: boolean }) => void;
  "sync.stopShare": (folderId: string) => void;
  /** Takes up a workspace another machine offered, in `folder`. */
  "sync.acceptOffer": (folderId: string, folder: string) => void;
  "sync.declineOffer": (folderId: string) => void;
  /** What putting this machine's version of a file back would change, as a diff. */
  "sync.conflictDiff": (id: string) => string;
  "sync.resolveConflict": (id: string, keep: "mine" | "theirs") => void;
  /** Merges the branch this machine's commits were kept on. */
  "sync.mergeConflict": (id: string) => MergeResult;
  /** Which saved agents and skills sync with the paired machines, and what each waits for here. */
  "sync.library": () => LibraryView;
  /** Turns syncing an agent (with its skills and memory) on or off, on every paired machine. */
  "sync.setAgent": (agentId: string, on: boolean) => void;
  "sync.setSkill": (skillId: string, on: boolean) => void;
  /** Uses `folder` here for one of a synced agent's folders that wasn't found on this machine. */
  "sync.placeFolder": (agentId: string, key: string, folder: string) => void;

  "voice.status": () => VoiceStatus;
  "voice.start": () => void;
  /** Stops recording and returns the words. `prompt` names things whisper should expect. */
  "voice.stop": (prompt?: string) => Dictation;
  "voice.cancel": () => void;
  /** Hear a kept dictation (Dictation.retryId) again. */
  "voice.retry": (id: string) => Dictation;
  "voice.download": (kind: DownloadKind, id: string) => void;
  "voice.stopDownload": () => void;
  /** Reads a sample phrase aloud in Viby's voice. */
  "voice.speak": (text: string) => void;
  "voice.silence": () => void;
  /** Appends the keybinding lines to the Hyprland config (after a backup); returns the file. */
  "voice.installBindings": () => string;

  "call.get": () => CallState;
  /** Opens the microphone and starts a call with Viby; what is heard goes to Viby without waiting for Enter. */
  "call.start": () => CallState;
  "call.stop": () => void;
  /** Mutes or unmutes the call's microphone without hanging up (toggles when omitted). */
  "call.mute": (muted?: boolean) => CallState;

  "pty.write": (ptyId: string, data: string) => void;
  "pty.send": (ptyId: string, text: string) => void;

  /** Send to…: a pane's last answer, selection, changes, or review notes, left as a draft in another pane. False when there was nothing to send. */
  "talk.sendDraft": (fromPty: string | null, toPty: string, what: "reply" | "selection" | "changes" | "notes", selection?: string) => { sent: boolean };
  /**
   * Review with…: once the author's turn ends, the reviewer reads its changes and the review goes
   * back to it. `changes` is false when the author hasn't changed anything yet: it waits for its next turn.
   */
  "talk.review": (authorPty: string, reviewerPty: string) => { changes: boolean };
  /** Stop messages to and from this terminal until a person types in it. */
  "talk.stop": (ptyId: string) => void;
  /** Let a message that waits go in now: past the limit, as the first one between two workspaces, or before its CLI's turn ends. `at` is that of the text that was shown: its CLI may have changed it since. */
  "talk.sendNow": (id: string, at: number) => void;
  /** Take a message that waits back before it goes in. */
  "talk.withdraw": (id: string) => void;
  /** Start tasks this terminal's CLI handed out that wait for a person (all of them, or the ones named). */
  "talk.startTasks": (ptyId: string, taskIds: string[] | null) => { started: number; failed: string[] };
  "pty.resize": (ptyId: string, cols: number, rows: number) => void;
  "pty.snapshot": (ptyId: string) => PtySnapshot;
  "pty.kill": (ptyId: string) => void;
  /** End a shell nothing was typed in and nothing runs in; false when it goes on. */
  "pty.endUnused": (ptyId: string) => boolean;

  "dock.show": (bounds: DockBounds, url: string, workspaceId: string) => void;
  /** Hides the page. With a workspace id, that workspace stays the one back, forward and reload act on. */
  "dock.hide": (workspaceId?: string) => void;
  /** Drops a workspace's page. Called when the workspace is removed. */
  "dock.release": (workspaceId: string) => void;
  /** The dock's page as a JPEG data URL, or null when it has nothing on screen. */
  "dock.capture": () => string | null;
  "dock.command": (command: "back" | "forward" | "reload" | "hard-reload" | "stop" | "devtools" | "zoom-in" | "zoom-out" | "zoom-reset" | "clear-logs") => void;
  "dock.viewport": (mode: DockViewport) => void;
  "dock.find": (query: string, opts?: { forward?: boolean; findNext?: boolean }) => void;
  "dock.findStop": () => void;

  /** Where a stack of notifications drawn over a live web page is, by its window's name. */
  "overPage.place": (name: string, bounds: DockBounds) => void;
  /** The keys go to that stack. */
  "overPage.focus": (name: string) => void;
  /** Its last card is gone. */
  "overPage.close": (name: string) => void;
  /** The keys go back from it to the page being used. */
  "overPage.release": () => void;

  /** Dedicated multi-tab Browser view (separate from Code's per-workspace Browser Dock). */
  "browser.state": () => BrowserState;
  "browser.show": (bounds: DockBounds) => BrowserState;
  "browser.hide": () => void;
  "browser.capture": () => string | null;
  "browser.newTab": (url?: string, activate?: boolean) => BrowserState;
  "browser.openUrl": (url: string, opts?: { newTab?: boolean; activate?: boolean }) => BrowserState;
  "browser.closeTab": (tabId?: string) => BrowserState;
  "browser.activateTab": (tabId: string) => BrowserState;
  "browser.navigate": (input: string, tabId?: string) => BrowserState;
  "browser.command": (command: BrowserCommand, tabId?: string) => BrowserState;
  "browser.find": (query: string, opts?: { forward?: boolean; findNext?: boolean }) => BrowserState;
  "browser.findStop": () => BrowserState;
  "browser.openExternal": (tabId?: string) => void;
  /** Move a tab to a place in the strip; pinned tabs stay first. */
  "browser.moveTab": (tabId: string, index: number) => BrowserState;
  /** Give the keys to the page itself. */
  "browser.focusPage": () => void;
  "browser.suggest": (typed: string) => BrowserSuggestions;
  /** The keys go from the page to the window around it. */
  "browser.focusWindow": () => void;
  /** Types dictated words into the field of the page (Browser or Code's side browser) they were meant for. */
  "browser.dictate": (text: string) => boolean;
  /** Each known site's icon as a data URL, by its origin. */
  "browser.icons": () => Record<string, string>;
  "browser.savePrefs": (patch: Partial<BrowserPrefs>) => BrowserState;
  /** Answer a server that asked for a name and password; they go to that server only and aren't kept. */
  "browser.signIn": (tabId: string, username: string, password: string) => BrowserState;
  "browser.bookmarks.list": () => BrowserBookmark[];
  "browser.bookmarks.toggle": (target?: string) => BrowserState;
  "browser.bookmarks.update": (id: string, patch: { title?: string }) => BrowserState;
  "browser.bookmarks.move": (id: string, index: number) => BrowserState;
  "browser.bookmarks.remove": (id: string) => BrowserState;
  "browser.reopenClosed": (index: number) => BrowserState;
  "browser.memory": () => BrowserMemorySummary;
  "browser.history.list": (query?: string) => BrowserHistoryEntry[];
  "browser.history.remove": (id: string) => BrowserState;
  "browser.history.clear": () => BrowserState;
  "browser.downloads.cancel": (id: string) => BrowserState;
  "browser.downloads.open": (id: string) => void;
  "browser.downloads.showInFolder": (id: string) => void;
  "browser.downloads.pause": (id: string) => BrowserState;
  "browser.downloads.retry": (id: string) => BrowserState;
  "browser.downloads.clear": () => BrowserState;
  "browser.clearData": () => BrowserState;

  /** Local security state safe to read while locked (no workspace, run, path, or secret data). */
  "security.lockState": () => LockState;
  "security.status": () => SecurityStatus;
  "security.lock": (reason?: LockReason) => LockState;
  "security.unlock": (secret: string) => AuthResult;
  "security.unlockSystem": () => AuthResult;
  "security.activity": () => void;
  "security.setPasscode": (input: { kind: PasscodeKind; secret: string; currentSecret?: string; useSystemAuth?: boolean }) => AuthResult;
  "security.clearPasscode": (proof?: { currentSecret?: string; useSystemAuth?: boolean }) => AuthResult;
  "security.stepUp": (action: StepUpAction, proof: { kind: "passcode"; secret: string } | { kind: "system" }) => StepUpAuthResult;
  "security.lockdown": (options?: LockdownOptions) => LockdownResult;
  "security.clearDockData": () => void;
  "security.auditList": (query?: AuditQuery) => AuditEvent[];
  "security.auditClear": () => void;
  "security.auditExport": (query?: AuditQuery) => string;

  /** Paired remote VibeForge machines (over Tailscale Serve / Companion HTTP + WebSocket). */
  "remote.list": () => RemoteMachine[];
  "remote.probe": (machineId?: string) => RemoteMachine[];
  "remote.pair": (input: { address: string; code?: string; name?: string; syncDeviceId?: string | null }) => RemoteMachine;
  "remote.rename": (machineId: string, name: string) => RemoteMachine;
  "remote.remove": (machineId: string) => Deleted;
  "remote.desk": (machineId: string) => RemoteDeskPayload;
  "remote.session": (machineId: string, query: { ptyId: string; runId: string }) => RemoteSessionPayload;
  "remote.sessionSend": (machineId: string, input: { ptyId: string; runId: string; text: string; force?: boolean }) => { working: true } | { working: false; ptyId: string; runId: string };
  "remote.sessionStop": (machineId: string, ptyId: string) => void;
  "remote.sessionKey": (machineId: string, input: { ptyId: string; key: PhoneKeyName }) => void;
  "remote.launch": (machineId: string, input: RemoteLaunchInput) => { ptyId: string; runId: string };
  "remote.diff": (machineId: string, query: { kind: "run" | "task" | "copy" | "routine"; id: string }) => RemoteDiffPayload;
  "remote.applyCopy": (machineId: string, input: { kind: "task" | "copy" | "routine"; id: string; skip?: string[] }) => { applied: number; conflicts?: string[] };
  "remote.discardCopy": (machineId: string, input: { kind: "task" | "copy" | "routine"; id: string }) => { ok: true };
  "remote.orchestratorGet": (machineId: string) => RemoteOrchestratorPayload;
  "remote.orchestratorAsk": (machineId: string, text: string, images?: string[]) => void;
  "remote.orchestratorRun": (machineId: string, turnId: string) => void;
  "remote.orchestratorCancel": (machineId: string, turnId: string) => void;
  "remote.orchestratorStop": (machineId: string) => void;
  "remote.orchestratorClear": (machineId: string) => void;
  "remote.screenOpen": (machineId: string, options?: { output?: string; quality?: number }) => { sessionId: string };
  "remote.screenClose": (sessionId: string) => void;
  "remote.screenPointer": (sessionId: string, buttons: number, x: number, y: number) => void;
  "remote.screenKey": (sessionId: string, down: boolean, keysym: number) => void;
  "remote.screenControl": (sessionId: string, control: RemoteScreenControl) => void;
}

/**
 * The dictation keys or button used while a web page has the keyboard or the pointer. The keys come
 * to the window as they go down, so it sees them let go itself.
 */
export interface PageDictate {
  via: "keys" | "mouse";
  type: "down" | "up" | "cancel";
  /** The site whose field the words would go to, or null when no field on the page is in use. */
  field: string | null;
  /** When it was pressed or let go: finding the field takes a moment. */
  at: number;
}

/** One waiting CLI or chat in the tray's menu; `route` comes back in "open-route" when it's picked. */
export interface TrayWaiter {
  label: string;
  route: unknown;
}

export interface DeskEvents {
  changed: Topic[];
  "pty-data": { ptyId: string; data: string; first: number; seq: number };
  "pty-exit": { ptyId: string; exitCode: number | null; signal: number | null };
  palette: Palette;
  "code-workbench": CodeWorkbenchEvent;
  dock: DockState;
  browser: BrowserState;
  "browser-sound": BrowserSoundState | null;
  "page-dictate": PageDictate;
  "browser-action": { action: "focus-url" | "find" | "find-next" | "find-prev" | "close-find" | "bookmarks" | "history" | "downloads" | "tab-search" | "view-1" | "view-2" | "view-3" | "view-4" | "view-5" | "view-6" | "view-7" | "view-8" | "view-9" };
  "open-run": { runId: string };
  "open-workspace": { workspaceId: string };
  "open-chat": { chatId: string; agentId: string | null };
  /** Somewhere the page asked to be taken back to: a waiter in the tray or a notification. */
  "open-route": { route: unknown };
  /** From the tray menu. */
  "open-view": { view: "settings" | "browser" };
  "open-switcher": true;
  /** A run ended: for the finished and failed sounds. */
  "run-finished": RunEnded;
  "host-crash": string;
  notice: DeskNotice;
  voice: VoiceState;
  /** A call with Viby began, moved on or ended; many times a second while it listens, for the meter. */
  call: CallState;
  /** Proactive voice call initiated by Watch: announcing, awaiting explicit accept, listening, or ended. */
  "proactive-call": ProactiveCallState;
  /** `vibeforge --voice …` from a keybinding. */
  "voice-command": { action: VoiceAction };
  /** Main-process App Lock state push (always forwarded even while locked). */
  "security-lock": LockState;
  /** Live remote desktop screen stream frames and status events. */
  "remote-screen": RemoteScreenEvent;
  "window-fullscreen": boolean;
  /** Debounced filesystem change batch inside the actively watched workspace root. */
  "files-changed": { root: string; paths: string[] };
}

export interface RunEnded {
  runId: string;
  origin: RunOrigin;
  outcome: "ok" | "failed" | "stopped";
}

export type Method = keyof DeskMethods;
export type MethodArgs<K extends Method> = Parameters<DeskMethods[K]>;
export type MethodResult<K extends Method> = Awaited<ReturnType<DeskMethods[K]>>;

export interface VibeForgeBridge {
  call(method: string, ...args: unknown[]): Promise<unknown>;
  on(event: string, listener: (payload: unknown) => void): () => void;
  pathForFile(file: File): string;
}
