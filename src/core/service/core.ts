import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyEnvOverrides } from "../accounts.js";
import type { AccountProviderId } from "../../shared/accounts.js";
import { newCompanionToken, normalizeCompanion } from "../companion.js";
import { prepareCodexEffortArgs } from "../codex-effort.js";
import { instructionArgs, launchOptionArgs, planLaunch, programOf, resumeArgsFromTranscript, withAvailability } from "../engines.js";
import { recoverUnclaimedSessionArgs, sessionIdFromArgv } from "../external-sessions.js";
import {
  agyOrchestratorSettingsPatch,
  argsModel,
  hasSettings,
  launchKind,
  normalizeAgyOrchestrator,
  openingCommand,
  resolveAgyOrchestratorLaunch,
  stripArgsEffort,
  stripArgsModel,
  SWARM_COMMAND,
  swarmWay,
  typesCommands,
  withAgySettings,
  withSwarmWords,
  withUltracode,
  type AgyModelEntry,
  type AgyOrchestratorConfig,
  type SessionLaunchConfig,
} from "../../shared/launch-options.js";
import * as intelMod from "../../shared/orchestrator-intel.js";
import { type OpeningLine, type OpeningOutcome, typeOpening, TYPED_START } from "./typed-start.js";
import { LOCAL_ENGINE_ID, cleanLocalModel, localEngineSpec, normalizeLocalUrl, type ConcreteLocalHarness, type LocalServerProbe } from "../local.js";
import { isLoopbackLocalUrl, normalizeLocalServer, normalizeVibyRoute, vibyLocalModel } from "../../shared/local.js";
import { normalizeSecuritySettings, PAIRING_CODE_MS } from "../../shared/security.js";
import { normalizeProactiveVoiceSettings } from "../../shared/proactive-voice.js";
import type { SettingsPatch } from "../../shared/api.js";
import { isDirectory, readJson, readText, writeFileAtomic } from "../fsx.js";
import { isPathInside } from "../places.js";
import { scrubRunDir, scrubSecrets } from "../secret-scrub.js";
import { diffSince, dirtyFiles, fileStamp, gitMetadataHint, leaveOutUntouched, summarizeSnapshot, type DirtyFiles } from "../vcs.js";
import { applyUndoRestore, isRunInCopy, markLateEndTried, needsLateEndSnapshot, removeRunSnapshots, takeEndSnapshot, takeStartSnapshot, type RestoreUndoData, type RunRestoreUndoResult } from "../snapshots.js";
import { buildPreamble } from "../preamble.js";
import { allocateRunDir, RUN_FILES } from "../runs.js";
import { hasRunFile, readRunHeadAndTail, readRunTail } from "../run-storage.js";
import { Store } from "../store.js";
import { Trash, type Bin } from "../trash.js";
import { failStreak, isCutOffRun, ROUTINE_FAILING } from "../routines.js";
import { sessionIdFromArgs } from "../session-ids.js";
import { syncTaskWithRun } from "../tasks.js";
import type { Agent, CodeWorkbenchEvent, CodeWorkbenchScope, CutOff, Engine, EngineRow, LayoutNode, LiveSession, RoutineRunResult, RunMeta, RunOrigin, Settings, Topic, UnreadableFile, Workspace } from "../types.js";
import { readCutOff, settleCutOff, writeCutOff, type CutOffNote } from "../cut-off.js";
import { wrapForCopy } from "../copy-setup.js";
import { catalog, fill, phoneLanguage } from "../companion-text.js";
import { matchCoreText } from "../../ui/core-match.js";
import { removeCopy, type WorkingCopy } from "../worktrees.js";
import { type CutOffRun, type Deleted, type DeskOptions, LATE_PATCH_NOTE, type Launched, type RunView, UNDO_MS } from "./types.js";

/** What tidies up after a delete once its Undo has passed; a promise when that takes a while. */
type Settle = () => unknown;

/** How far back a run's chain of continued sessions is followed. */
const CHAIN = 50;

export interface ResolvedEngine {
  row: EngineRow;
  binPath: string;
  harness?: ConcreteLocalHarness | null;
  extraArgs?: string[];
  env?: Record<string, string | null>;
  localModel?: string;
  accountId?: string | null;
  accountLabel?: string | null;
}

/** Strip terminal escape sequences so post-exit resume commands in raw scrollback read cleanly. */
function stripTerminalCodes(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r\n?/g, "\n");
}

export function detectCliConversationLock(screen: string): string | null {
  return intelMod.detectConversationLock(screen);
}

const FOLDER_TRUST_STALE_RE =
  /(?:do you trust (?:the files in |the contents of )?this (?:folder|directory|workspace|project)|trust (?:the files in |the contents of )?this (?:folder|directory|workspace|project)|yes,\s*i\s*trust\s*this\s*folder|1[.)]\s*trust and continue|is this a project you created or one you trust)/i;

function isFolderTrustScreen(screen: string): boolean {
  if (!screen.trim()) return false;
  const plain = stripTerminalCodes(screen);
  const waiting = intelMod.detectWaitingPrompt(plain);
  if (waiting && intelMod.isFreeWaitingPrompt(waiting) && !intelMod.isSignInLine(waiting)) return true;
  return FOLDER_TRUST_STALE_RE.test(plain);
}

function collectLayoutPanes(node: LayoutNode | null): Array<Extract<LayoutNode, { kind: "pane" }>> {
  if (!node) return [];
  return node.kind === "pane" ? [node] : [...collectLayoutPanes(node.a), ...collectLayoutPanes(node.b)];
}

function removeLayoutPanes(node: LayoutNode | null, removeIds: ReadonlySet<string>): LayoutNode | null {
  if (!node) return null;
  if (node.kind === "pane") return removeIds.has(node.id) ? null : node;
  const a = removeLayoutPanes(node.a, removeIds);
  const b = removeLayoutPanes(node.b, removeIds);
  if (!a) return b;
  if (!b) return a;
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

export interface CloseWorkspacePanesInput {
  workspaceId: string;
  paneIds?: readonly string[];
  ptyIds?: readonly string[];
  runIds?: readonly string[];
  scope?: CodeWorkbenchScope;
  stopLive?: boolean;
  timeoutMs?: number;
}

export interface CloseWorkspacePanesResult {
  workspaceId: string;
  closedPaneIds: string[];
  stoppedPtyIds: string[];
  remainingPaneIds: string[];
}

/**
 * The state every part of the service shares, and the lifecycle of a run: launching it, its exit,
 * and what is written when it ends. The desks in this folder hold the rest; `TeamService` puts
 * them together behind one API.
 */
/** Who wrote into a pane: a person (or Viby, or a chat, for one), or another CLI's message. */
/** Who wrote into a pane: the person typing, or a CLI or Viby (which never reset what a person's typing does). */
export type PaneInputFrom = "person" | "cli";

export class ServiceCore {
  readonly options: DeskOptions;
  readonly store: Store;
  readonly live = new Map<string, LiveSession>();
  readonly ptyByRun = new Map<string, string>();
  readonly ptyTokens = new Map<string, string>();
  private readonly listeners = new Set<(topics: Topic[]) => void>();
  private readonly exitWaiters = new Map<string, Array<() => void>>();
  private readonly finishing = new Set<Promise<void>>();
  /** Explicit end state for a run VibeForge closes on purpose (routine turn end or time limit). */
  private readonly pendingOutcome = new Map<string, { status: "exited" | "stopped"; exitCode?: number | null; result: RoutineRunResult; error?: string }>();
  /** Per shell: the latest command line in its foreground, and the queue that records it. */
  readonly shellArgv = new Map<string, string[]>();
  readonly recordings = new Map<string, Promise<void>>();
  /** Per shell: the cut-off run its first CLI picks back up (typed in by Continue its session). */
  readonly shellContinues = new Map<string, string>();
  /** Per shell: the host's last word on activity, kept while no coding CLI is in front to use it. */
  readonly hostWorking = new Map<string, boolean>();
  /** The git snapshot when a run started: a tree that was already dirty isn't this run's doing. */
  readonly gitAtStart = new Map<string, string>();
  private readonly localProbeCache = new Map<string, LocalServerProbe>();
  private readonly knownLocalModels = new Set<string>();
  private agyCatalogEntries: AgyModelEntry[] = [];
  /** Connected by TeamService so engine resolution, planning, and Codex lookups honor active multi-account selections. */
  accountEnvProvider: ((row: Pick<EngineRow, "id" | "bin">) => { env: Record<string, string | null>; accountId: string | null; accountLabel: string | null }) | null = null;
  activeAccountHomeProvider: ((providerId: AccountProviderId) => string | null) | null = null;

  accountEnvForRow(row: Pick<EngineRow, "id" | "bin">): { env: Record<string, string | null>; accountId: string | null; accountLabel: string | null } {
    return this.accountEnvProvider?.(row) ?? { env: {}, accountId: null, accountLabel: null };
  }

  activeAccountHome(providerId: AccountProviderId): string | null {
    return this.activeAccountHomeProvider?.(providerId) ?? null;
  }

  getAgyCatalog(): readonly AgyModelEntry[] {
    return this.agyCatalogEntries;
  }

  setAgyCatalog(entries: readonly AgyModelEntry[]): void {
    this.agyCatalogEntries = [...entries];
  }
  /** Per live run: the files already changed when it started, so its own changes can be told apart. */
  readonly dirtyAtStart = new Map<string, Promise<DirtyFiles | null>>();
  /** Per live run: repo-relative paths modified by Sync while the run was executing. */
  readonly syncedDuringRun = new Map<string, Set<string>>();
  readonly trash: Trash;
  private readonly undoable = new Map<string, { bin: Bin; restore: (restored: string[]) => void; timer: ReturnType<typeof setTimeout>; settle?: Settle }>();
  private readonly restoreUndos = new Map<string, { data: RestoreUndoData; timer: ReturnType<typeof setTimeout> }>();
  private pending = new Set<Topic>();
  private flushQueued = false;
  protected closed = false;
  private closePromise: Promise<void> | null = null;

  isClosed(): boolean {
    return this.closed;
  }
  readonly settled: Promise<void>;
  /** Resolves once runs cut off by the last close have their end snapshots (see settleCutOffSnapshots). */
  readonly lateSnapshots: Promise<void>;

  constructor(options: DeskOptions) {
    this.options = options;
    this.store = new Store(options.configRoot, options.dataRoot);
    // A settings file that stops (or starts again) reading correctly: the window says so.
    this.store.onUnreadableChange(() => this.emit("unreadable"));
    // Anything left in the trash was deleted in an earlier session, past its undo; settle any copy branches that didn't finish clearing.
    this.trash = new Trash(path.join(options.dataRoot, "trash"));
    const trashed = this.trash.empty();
    // Anything still "running" in the index belongs to a process that died with the last app session.
    const orphans = this.store.queryRuns({ status: "running", limit: 2000 });
    this.settled = Promise.all([this.settleOrphans(orphans), this.settleTrash(trashed)]).then(() => undefined);
    // Then, without holding anything up, the end snapshots those runs never got.
    this.lateSnapshots = this.settled.then(() => this.settleCutOffSnapshots()).catch(() => undefined);
  }

  whenSettled(): Promise<void> {
    return this.settled;
  }

  now(): Date {
    return this.options.now();
  }

  /** Effective home folder for this service instance (isolated in tests when `options.home` is set). */
  get home(): string {
    return this.options.home ?? os.homedir();
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * When the pairing code's time began, in this run of the app: the code was made, or Pairing codes
   * expire was turned on. Kept in memory only, so after a restart the code counts as expired until a
   * new one is made.
   */
  private pairingCodeFrom = 0;

  /** When the pairing code stops working (ms), or null while Pairing codes expire is off. */
  pairingCodeExpiresAt(): number | null {
    if (!this.store.readSettings().security.companionCodeExpires) return null;
    return this.pairingCodeFrom ? this.pairingCodeFrom + PAIRING_CODE_MS : 0;
  }

  /** The pairing code is past its time: it pairs nothing, and opens nothing as a key. */
  pairingCodeExpired(): boolean {
    const at = this.pairingCodeExpiresAt();
    return at !== null && this.now().getTime() >= at;
  }

  /**
   * Pair another device: the code on show gets five minutes from now, as a new code would, without
   * making one, so no paired device is signed out. Only while Pairing codes expire is on, and only
   * from the window (the person at this computer). Returns when the code stops working.
   */
  pairingCodeRenew(): number {
    const settings = this.store.readSettings();
    if (!settings.security.companionCodeExpires) throw new Error("Pairing codes don't expire, so there is nothing to renew.");
    if (!settings.companion.enabled || !settings.companion.token) throw new Error("Turn on the phone page first.");
    this.pairingCodeFrom = this.now().getTime();
    return this.pairingCodeFrom + PAIRING_CODE_MS;
  }

  /**
   * Done: a delete still undoable is final now, and what it leaves outside its files (a task
   * copy's worktree entry and branch) is tidied. Resolves once that tidying has finished, which a
   * quit waits for a moment: git still had a few steps to go when the app went.
   */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const entry of this.undoable.values()) clearTimeout(entry.timer);
    for (const entry of this.restoreUndos.values()) clearTimeout(entry.timer);
    const settling = [...this.undoable.values()].flatMap((entry) => (entry.settle ? [entry.settle] : []));
    this.undoable.clear();
    this.restoreUndos.clear();
    this.trash.empty();
    this.store.close();
    const tidied = settling.map((settle) => {
      try {
        return Promise.resolve(settle()).then(
          () => undefined,
          () => undefined,
        );
      } catch {
        return Promise.resolve();
      }
    });
    this.closePromise = Promise.all(tidied).then(() => undefined);
    return this.closePromise;
  }

  // ---------------------------------------------------------------- undo

  /**
   * Keep a delete undoable for a while; after that its files go for good, and `settle` tidies
   * whatever lived outside them (a task copy's git branch). `restore` hears which paths went back.
   */
  keepForUndo(bin: Bin, restore: (restored: string[]) => void, settle?: Settle): Deleted {
    const timer = setTimeout(() => {
      this.undoable.delete(bin.token);
      this.trash.drop(bin);
      void Promise.resolve(settle?.()).catch(() => undefined);
    }, UNDO_MS);
    timer.unref?.();
    this.undoable.set(bin.token, { bin, restore, timer, settle });
    return { undo: bin.token };
  }

  /** Put back what a delete removed. */
  undoDelete(token: string): void {
    const entry = this.undoable.get(token);
    if (!entry) throw new Error("It is too late to undo that.");
    clearTimeout(entry.timer);
    this.undoable.delete(token);
    entry.restore(this.trash.restore(entry.bin));
  }

  /** The most recent delete still inside its undo window, or null when none is left. */
  latestUndoToken(): string | null {
    return [...this.undoable.keys()].at(-1) ?? null;
  }

  /** Keep a file-restore operation undoable for a short window, putting the end state back for those exact files. */
  keepRestoreForUndo(data: RestoreUndoData): string {
    const token = randomUUID();
    const timer = setTimeout(() => {
      this.restoreUndos.delete(token);
    }, UNDO_MS);
    timer.unref?.();
    this.restoreUndos.set(token, { data, timer });
    return token;
  }

  /** Undo a previous "Put files back as before this run" action, saying which files it had to leave alone. */
  async undoRunRestore(token: string): Promise<RunRestoreUndoResult> {
    const entry = this.restoreUndos.get(token);
    if (!entry) throw new Error("It is too late to undo that.");
    clearTimeout(entry.timer);
    this.restoreUndos.delete(token);
    const result = await applyUndoRestore(entry.data);
    if (result.reverted.length > 0) this.emit("workspaces");
    return result;
  }

  // ---------------------------------------------------------------- input into a pane

  /**
   * Something went into a pane from outside its program: a person typing, or something sent on a
   * person's behalf (Viby answering a prompt, a chat message), or (`from` "cli") another CLI's
   * message through `vibeforge tell`. Every write into a pane reports here once it's in, so
   * routines, messages and the attention marks all see the same input. TeamService hands it on.
   */
  paneInput(_ptyId: string, _data: string, _from: PaneInputFrom): void {}

  /** Whether a person has typed something in this terminal that they haven't sent yet. */
  personTyping(_ptyId: string): boolean {
    return false;
  }

  /** Terminals whose first words are still to be typed (typed-start.ts): nothing else goes in until they are. */
  private readonly openings = new Set<string>();
  /** How long typing a first command waits between looks; tests shorten it. */
  typedStart = TYPED_START;

  /** Whether this CLI is still waiting for the first words VibeForge types into it. */
  isOpening(ptyId: string): boolean {
    return this.openings.has(ptyId);
  }

  private canTypeOpenings(): boolean {
    const { screen, ready, write } = this.options.host;
    return Boolean(screen && ready && write);
  }

  /** Type a first prompt that starts with the CLI's own command, once the CLI is ready for it. */
  private async open(ptyId: string, line: OpeningLine): Promise<OpeningOutcome> {
    const host = this.options.host;
    this.openings.add(ptyId);
    try {
      return await typeOpening(
        {
          screen: () => host.screen!(ptyId),
          ready: () => host.ready!(ptyId),
          write: (data) => host.write!(ptyId, data),
          paste: (text, enter) => host.send(ptyId, text, enter),
          alive: () => this.live.has(ptyId),
          personTyping: () => this.personTyping(ptyId),
          sleep: (ms) =>
            new Promise((resolve) => {
              setTimeout(resolve, ms).unref();
            }),
        },
        line,
        this.typedStart,
      );
    } finally {
      // Others wait a little longer, so that nothing lands in the same input as the words just pasted.
      setTimeout(() => {
        this.openings.delete(ptyId);
        this.emit("live");
      }, this.typedStart.restMs).unref();
    }
  }

  /** Text for a CLI from a person: refused while its first words are still being typed, so the two can't mix. */
  refuseWhileOpening(ptyId: string): void {
    if (this.isOpening(ptyId)) throw new Error("That CLI hasn't had its first message yet. Answer any question in its terminal, or try again in a moment.");
  }

  /** Whether something will still come back to this terminal (a task it handed out reporting back). */
  expectsReply(_ptyId: string): boolean {
    return false;
  }

  // ---------------------------------------------------------------- events

  onChange(listener: (topics: Topic[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * A copy's CLI argv, wrapped to show first what copy setup couldn't bring along and to run its
   * setup command (copy-setup.ts), in the window's language.
   */
  private async wrapForCopy(argv: string[], setupCommand?: string | null, notes?: readonly string[]): Promise<string[]> {
    if (!setupCommand?.trim() && !notes?.length) return argv;
    const settings = this.store.readSettings();
    const words = await catalog(phoneLanguage(settings.language, process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG));
    const say = (text: string) => {
      const found = matchCoreText(text);
      return found ? fill(words[found.key], found.vars) : text;
    };
    return wrapForCopy(argv, { setupCommand, notes: notes?.map(say), words: { failed: words["core.copySetupFailed"] }, userShell: settings.defaultShell });
  }

  emit(...topics: Topic[]): void {
    for (const topic of topics) this.pending.add(topic);
    if (this.flushQueued) return;
    this.flushQueued = true;
    queueMicrotask(() => {
      this.flushQueued = false;
      const batch = [...this.pending];
      this.pending = new Set();
      if (batch.length === 0) return;
      for (const listener of this.listeners) {
        try {
          listener(batch);
        } catch {
          /* a listener failing must not break the service */
        }
      }
    });
  }

  // ---------------------------------------------------------------- settings & engines

  getSettings(): Settings {
    return this.store.readSettings();
  }

  saveSettings(patch: SettingsPatch): Settings {
    const current = this.store.readSettings();
    const { companion: companionPatch, local: localPatch, security: securityPatch, rail: railPatch, ...rest } = patch;
    const next: Settings = { ...current, ...rest };
    if (railPatch) {
      next.rail = {
        order: Array.isArray(railPatch.order) ? railPatch.order : current.rail.order,
        hidden: Array.isArray(railPatch.hidden) ? railPatch.hidden : current.rail.hidden,
        position: railPatch.position === "top" ? "top" : railPatch.position === "left" ? "left" : current.rail.position,
      };
    }
    // A Viby settings patch written before web access, commands, fullControl or the watch existed (or by a caller that leaves them out) keeps them as they were.
    if (rest.orchestrator) {
      next.orchestrator = {
        ...rest.orchestrator,
        web: rest.orchestrator.web === undefined ? current.orchestrator.web : rest.orchestrator.web,
        watch: rest.orchestrator.watch === undefined ? current.orchestrator.watch : rest.orchestrator.watch,
        proactiveVoice:
          rest.orchestrator.proactiveVoice === undefined
            ? current.orchestrator.proactiveVoice
            : normalizeProactiveVoiceSettings(rest.orchestrator.proactiveVoice),
        commands: rest.orchestrator.commands === undefined ? (current.orchestrator.commands ?? true) : Boolean(rest.orchestrator.commands),
        fullControl: rest.orchestrator.fullControl === undefined ? Boolean(current.orchestrator.fullControl) : Boolean(rest.orchestrator.fullControl),
      };
    }
    // A partial phone-page patch must not drop the pairing code or the saved nudges.
    if (companionPatch) {
      next.companion = normalizeCompanion({ ...current.companion, ...companionPatch });
      // A new code (the old one cleared) unpairs every phone: each pairs again with the new one.
      if (companionPatch.token === "" && current.companion.token) next.companion.devices = [];
      if (next.companion.enabled && !next.companion.token) {
        next.companion.token = newCompanionToken();
        this.pairingCodeFrom = this.now().getTime();
      }
    }
    if (localPatch) {
      // Viby's own route (local.viby) stays as it was saved: switching coding to Local or back never moves Viby.
      // A partial server patch keeps the rest of how the server starts.
      const server = localPatch.server ? normalizeLocalServer({ ...current.local.server, ...localPatch.server }) : current.local.server;
      next.local = { ...current.local, ...localPatch, server, viby: normalizeVibyRoute(localPatch.viby) ?? current.local.viby };
    }
    if (securityPatch) {
      next.security = normalizeSecuritySettings({ ...current.security, ...securityPatch });
      // Turned on, the code on show gets its five minutes from now.
      if (next.security.companionCodeExpires && !current.security.companionCodeExpires) this.pairingCodeFrom = this.now().getTime();
    }
    this.store.writeSettings(next);
    const postureTouched = Boolean(
      securityPatch || companionPatch || localPatch || rest.orchestrator || rest.computerUse || rest.sync || rest.agentTalk,
    );
    const proactiveTouched = rest.orchestrator?.proactiveVoice !== undefined;
    if (localPatch) {
      this.emit(
        "settings",
        "security",
        "engines",
        "orchestrator",
        "agents",
        "routines",
        "tasks",
        ...(proactiveTouched ? (["proactive"] as const) : []),
      );
    } else if (postureTouched) {
      this.emit("settings", "security", ...(proactiveTouched ? (["proactive"] as const) : []));
    } else {
      this.emit("settings");
    }
    return this.store.readSettings();
  }

  /** settings.json, engines.json, workspaces.json or chats.json, there but not readable right now. */
  unreadableFiles(): UnreadableFile[] {
    return this.store.unreadableFiles();
  }

  /**
   * "Use the saved copy" for a file the window listed as unreadable: it moves to `<name>.broken`, and
   * the copy from the last read that worked goes back in its place. Anything else is refused.
   */
  restoreSavedCopy(file: string): void {
    if (!this.store.unreadableFiles().some((item) => item.file === file)) return;
    this.store.restoreSavedCopy(file);
    this.emit("unreadable", "settings", "engines", "agents", "routines", "tasks", "workspaces", "chats");
  }

  recordLocalProbe(probe: LocalServerProbe): boolean {
    let changed = false;
    const url = normalizeLocalUrl(probe.url);
    if (url && probe.reachable) {
      const prev = this.localProbeCache.get(url);
      const signature = (p: LocalServerProbe) => `${p.contextLength ?? ""}|${p.models.map((m) => `${m.id}:${m.contextLength ?? ""}`).join(",")}`;
      if (!prev || signature(prev) !== signature(probe)) changed = true;
      this.localProbeCache.set(url, probe);
    }
    for (const m of probe.models) {
      const clean = cleanLocalModel(m.id);
      if (clean && !this.knownLocalModels.has(clean)) {
        this.knownLocalModels.add(clean);
      }
    }
    return changed;
  }

  cachedLocalContext(url: string, model: string): number | null {
    const probe = this.localProbeCache.get(normalizeLocalUrl(url));
    if (!probe) return null;
    const clean = cleanLocalModel(model);
    const exact = clean ? probe.models.find((m) => m.id === clean)?.contextLength : null;
    return exact ?? probe.contextLength ?? null;
  }

  private isKnownLocalModel(model: string): boolean {
    const clean = cleanLocalModel(model);
    if (!clean) return false;
    const { local } = this.store.readSettings();
    return clean === local.model || clean === local.vibyModel || this.knownLocalModels.has(clean);
  }

  localBrainConfig(): { url: string; model: string } | null {
    const { local } = this.store.readSettings();
    if (!local.enabled) return null;
    const url = normalizeLocalUrl(local.url);
    const model = cleanLocalModel(vibyLocalModel(local));
    return url && model ? { url, model } : null;
  }

  /**
   * Whether Strict Offline keeps VibeForge from this Local AI address: one that is not this
   * computer. A server on loopback is not the network; one on the home network or a tailnet is.
   */
  localBlockedOffline(url: string): boolean {
    if (!url || isLoopbackLocalUrl(url)) return false;
    return Boolean(this.options.host.isStrictOffline?.() || this.store.readSettings().security.strictOffline);
  }

  isLocalCodingActive(): boolean {
    const { local } = this.store.readSettings();
    return local.enabled && local.active && Boolean(this.resolveEngine(LOCAL_ENGINE_ID));
  }

  isLocalAgentOverrideActive(): boolean {
    return this.isLocalCodingActive() && this.store.readSettings().local.overrideAgents;
  }

  effectiveDefaultEngine(): string {
    return this.isLocalCodingActive() ? LOCAL_ENGINE_ID : this.store.readSettings().defaultEngine;
  }

  effectiveEngineId(engineId: string, opts?: { fromAgent?: boolean }): string {
    if (engineId === LOCAL_ENGINE_ID) return LOCAL_ENGINE_ID;
    if (opts?.fromAgent && this.isLocalAgentOverrideActive()) return LOCAL_ENGINE_ID;
    return engineId;
  }

  /** Single entry point choosing engine + model for Code, Agents, Chat, Tasks, Routines, and Viby start steps. */
  resolveLaunchTarget(input: { engineId?: string | null; fromAgent?: boolean; model?: string | null }): { engineId: string; model?: string } {
    const baseId = input.engineId?.trim() || this.effectiveDefaultEngine();
    const engineId = this.effectiveEngineId(baseId, { fromAgent: input.fromAgent });
    const rawModel = typeof input.model === "string" ? input.model.trim() : "";
    if (engineId === LOCAL_ENGINE_ID) {
      const clean = cleanLocalModel(rawModel);
      const model = baseId === LOCAL_ENGINE_ID && clean && this.isKnownLocalModel(clean) ? clean : undefined;
      return model ? { engineId, model } : { engineId };
    }
    return rawModel ? { engineId, model: rawModel } : { engineId };
  }

  listEngines(): Engine[] {
    const rows = this.store.readEngineRows();
    const engines = withAvailability(rows, (bin) => this.options.host.resolveBin(bin));
    const { local } = this.store.readSettings();
    if (local.enabled && !engines.some((engine) => engine.id === LOCAL_ENGINE_ID)) {
      engines.push(localEngineSpec(local, rows, (bin) => this.options.host.resolveBin(bin), undefined, { dataRoot: this.options.dataRoot }).engine);
    }
    return engines;
  }

  saveEngines(rows: EngineRow[]): Engine[] {
    this.store.writeEngineRows(rows.filter((row) => row.id !== LOCAL_ENGINE_ID));
    this.emit("engines", "agents", "routines", "tasks");
    return this.listEngines();
  }

  resolveEngine(engineId: string, opts?: { model?: string }): ResolvedEngine | null {
    const rows = this.store.readEngineRows();
    if (engineId === LOCAL_ENGINE_ID) {
      const { local } = this.store.readSettings();
      if (!local.enabled) return null;
      const spec = localEngineSpec(local, rows, (bin) => this.options.host.resolveBin(bin), opts?.model, {
        dataRoot: this.options.dataRoot,
        writePiConfig: true,
      });
      if (!spec.engine.available || !spec.binPath) return null;
      return {
        row: spec.engine,
        binPath: spec.binPath,
        harness: spec.harness,
        extraArgs: spec.extraArgs,
        env: spec.env,
        localModel: spec.localModel,
      };
    }
    const row = rows.find((engine) => engine.id === engineId);
    if (!row) return null;
    const binPath = this.options.host.resolveBin(row.bin);
    if (!binPath) return null;
    const account = this.accountEnvForRow(row);
    return {
      row,
      binPath,
      ...(Object.keys(account.env).length ? { env: account.env } : {}),
      ...(account.accountId ? { accountId: account.accountId } : {}),
      ...(account.accountLabel ? { accountLabel: account.accountLabel } : {}),
    };
  }

  requireEngine(engineId: string, opts?: { model?: string }): ResolvedEngine {
    const engine = this.resolveEngine(engineId, opts);
    if (engine) return engine;
    if (engineId === LOCAL_ENGINE_ID) {
      throw new Error("Local AI needs a connected server, a model, and OpenCode, Claude Code, Codex, or Pi installed.");
    }
    const row = this.store.readEngineRows().find((item) => item.id === engineId);
    throw new Error(row ? `${row.label} (${row.bin}) is not on PATH.` : `There is no CLI called "${engineId}".`);
  }

  engineMissingText(engineId: string): string {
    if (engineId === LOCAL_ENGINE_ID) {
      return "Local AI is not ready (check server, model, and OpenCode/Claude/Codex/Pi).";
    }
    const row = this.store.readEngineRows().find((item) => item.id === engineId);
    return row ? `${row.label} (${row.bin}) is not on PATH.` : `The CLI "${engineId}" is not configured.`;
  }

  workspaceById(id: string | null | undefined): Workspace | null {
    if (!id) return null;
    return this.store.readWorkspaces().workspaces.find((item) => item.id === id) ?? null;
  }

  // ---------------------------------------------------------------- runs

  view(run: RunMeta): RunView {
    const ptyId = this.ptyByRun.get(run.id) ?? null;
    return { ...run, live: Boolean(ptyId), ptyId };
  }


  async stopRun(id: string): Promise<void> {
    const run = this.store.getRun(id);
    if (!run || run.status !== "running") return;
    this.pendingOutcome.delete(id);
    const ptyId = this.ptyByRun.get(id);
    this.store.saveRun({ ...run, stopRequested: true, result: undefined });
    if (ptyId) {
      await this.options.host.kill(ptyId);
      return;
    }
    await this.finishRun(run.id, { exitCode: null, signal: null, status: "stopped" });
  }

  /**
   * Ends a running session with an explicit outcome (e.g. a routine whose turn ended cleanly,
   * or a routine that hit its time limit) so its exit records that result instead of plain "stopped".
   */
  async endRunWithResult(
    id: string,
    outcome: { status: "exited" | "stopped"; exitCode?: number | null; result: RoutineRunResult; error?: string },
  ): Promise<void> {
    const run = this.store.getRun(id);
    if (!run || run.status !== "running") return;
    const ptyId = this.ptyByRun.get(id);
    this.pendingOutcome.set(id, outcome);
    this.store.saveRun({
      ...run,
      stopRequested: outcome.status === "stopped",
      result: outcome.result,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
    if (ptyId) {
      await this.options.host.kill(ptyId);
      return;
    }
    this.pendingOutcome.delete(id);
    await this.finishRun(run.id, {
      exitCode: outcome.exitCode ?? null,
      signal: null,
      status: outcome.status,
      ...(outcome.error ? { error: outcome.error } : {}),
      result: outcome.result,
    });
  }


  /**
   * True when `sessionId` is currently held by an active live session outside `forRunId`'s own
   * continuation chain, preventing two live peers from opening the same locked conversation.
   */
  isSessionIdHeldByLivePeer(sessionId: string | null | undefined, forRunId?: string | null): boolean {
    const id = sessionId?.trim() ?? "";
    if (!id) return false;
    const ownChain = new Set(this.sessionRuns(forRunId));
    for (const session of this.live.values()) {
      if (session.runId && ownChain.has(session.runId)) continue;
      const liveRun = session.runId ? this.store.getRun(session.runId) : null;
      const heldId = sessionIdFromArgs(liveRun?.resumeArgs) ?? (liveRun ? sessionIdFromArgv(liveRun.argv) : null);
      if (heldId === id) return true;
    }
    return false;
  }

  /** All exact CLI session IDs already claimed by live or saved runs outside `excludeRunId`'s continuation chain. */
  claimedSessionIds(excludeRunId?: string | null): Set<string> {
    const ownChain = new Set(this.sessionRuns(excludeRunId));
    const claimed = new Set<string>();
    const addFromRun = (run: Pick<RunMeta, "id" | "resumeArgs" | "argv"> | null | undefined) => {
      if (!run || ownChain.has(run.id)) return;
      const fromResume = sessionIdFromArgs(run.resumeArgs);
      if (fromResume) claimed.add(fromResume);
      const fromArgv = sessionIdFromArgv(run.argv);
      if (fromArgv) claimed.add(fromArgv);
    };
    for (const session of this.live.values()) {
      if (session.runId) addFromRun(this.store.getRun(session.runId));
    }
    for (const run of this.store.queryRuns({ limit: 250 })) {
      addFromRun(run);
    }
    return claimed;
  }

  /**
   * The arguments that reopen exactly the session `run` was in: the "--resume <id>" line the CLI
   * printed as it exited, else the session read from its log while it ran, else deterministic
   * unclaimed disk recovery matching its preamble/prompt. Null when none can be proven uniquely.
   */
  exactResume(run: RunMeta, row?: EngineRow): string[] | null {
    const engine = row ?? this.store.readEngineRows().find((item) => item.id === run.engine);
    const accept = (args: string[] | null | undefined): string[] | null => {
      if (!args?.length) return null;
      const id = sessionIdFromArgs(args);
      if (id && this.isSessionIdHeldByLivePeer(id, run.id)) return null;
      return [...args];
    };
    if (engine && run.dir) {
      const fromTranscript = accept(resumeArgsFromTranscript(engine, readText(path.join(run.dir, RUN_FILES.transcript))));
      if (fromTranscript) return fromTranscript;
      // Full-screen CLIs keep their alt-screen frame in transcript.txt, leaving any post-exit resume line only in scrollback.
      const fromScrollback = accept(resumeArgsFromTranscript(engine, stripTerminalCodes(readRunTail(run.dir, RUN_FILES.scrollback))));
      if (fromScrollback) return fromScrollback;
    }
    const saved = accept(run.resumeArgs);
    if (saved) return saved;
    if (run.cwd) {
      const agent = run.agentId ? this.store.getAgent(run.agentId) : null;
      const engineId = run.engine === LOCAL_ENGINE_ID ? (run.localHarness ?? run.engine) : run.engine;
      const recovered = accept(
        recoverUnclaimedSessionArgs({
          engineId,
          engineBin: engine?.bin,
          cwd: run.cwd,
          startedMs: Date.parse(run.startedAt),
          endedMs: run.endedAt ? Date.parse(run.endedAt) : null,
          prompt: run.prompt,
          agentName: agent?.name ?? null,
          claimedSessionIds: this.claimedSessionIds(run.id),
          ...(this.options.home ? { home: this.options.home } : {}),
        }),
      );
      if (recovered) {
        const latest = this.store.getRun(run.id);
        if (latest) this.store.saveRun({ ...latest, resumeArgs: recovered });
        return recovered;
      }
    }
    return null;
  }

  /**
   * How to pick a finished session back up with the same engine: its exact session id when proven,
   * the engine's continue flag ONLY when no live peer or other agent/run in that folder could be
   * hijacked by `--last`/`--continue`, or starting fresh from the transcript otherwise.
   */
  resumePlan(
    target: ResolvedEngine | EngineRow,
    previous: RunMeta | null,
    cwd?: string,
    opts?: { allowBareWithoutPrevious?: boolean; agentId?: string | null },
  ): { native: boolean; resumeArgs: string[] | null } {
    const row = "row" in target ? target.row : target;
    const harness = "row" in target ? (target.harness ?? null) : null;
    if (previous) {
      // A different CLI cannot pick up another CLI's session; start fresh with the transcript instead.
      if (previous.engine !== row.id) return { native: false, resumeArgs: null };
      if (row.id === LOCAL_ENGINE_ID && previous.localHarness && harness && previous.localHarness !== harness) {
        return { native: false, resumeArgs: null };
      }
      const exact = this.exactResume(previous, row);
      if (exact) return { native: true, resumeArgs: exact };
    } else if (!opts?.allowBareWithoutPrevious) {
      return { native: false, resumeArgs: null };
    }
    if (!row.continueArgs?.length) return { native: false, resumeArgs: null };
    // Bare continue flags (e.g. `claude --continue`, `codex resume --last`) resume whatever session
    // last ran in that folder on the underlying CLI; block them if a live peer or another agent/run
    // shares that folder on the same CLI.
    const folder = path.resolve(cwd || previous?.cwd || ".");
    const rows = this.store.readEngineRows();
    const underlyingCli = (run: Pick<RunMeta, "engine" | "localHarness" | "argv">): string => {
      if (run.engine === LOCAL_ENGINE_ID) return run.localHarness || path.basename(run.argv[0] ?? "");
      const known = rows.find((item) => item.id === run.engine);
      return known?.bin ? path.basename(known.bin) : run.engine || path.basename(run.argv[0] ?? "");
    };
    const currentCli = row.id === LOCAL_ENGINE_ID ? (harness || path.basename(row.bin)) : path.basename(row.bin || row.id);
    for (const session of this.live.values()) {
      if (!session.cwd || path.resolve(session.cwd) !== folder) continue;
      if (previous && session.runId && this.sessionRuns(previous.id).includes(session.runId)) continue;
      const liveRun = session.runId ? this.store.getRun(session.runId) : null;
      const liveEngine = session.engineId ?? session.programEngineId ?? liveRun?.engine ?? "";
      if (!liveEngine) continue;
      const liveCli = liveRun
        ? underlyingCli(liveRun)
        : (() => {
            const known = rows.find((item) => item.id === liveEngine);
            return known?.bin ? path.basename(known.bin) : liveEngine;
          })();
      if (liveCli === currentCli) return { native: false, resumeArgs: null };
    }
    const folderRuns = this.store.queryRuns({ limit: 50 }).filter((run) => run.cwd && path.resolve(run.cwd) === folder);
    const sameCliRuns = folderRuns.filter((run) => underlyingCli(run) === currentCli);
    const recentInFolder = sameCliRuns[0];
    if (recentInFolder) {
      const sameMode = (recentInFolder.engine === LOCAL_ENGINE_ID) === (row.id === LOCAL_ENGINE_ID);
      if (!sameMode) return { native: false, resumeArgs: null };
      if (row.id === LOCAL_ENGINE_ID && recentInFolder.localHarness && harness && recentInFolder.localHarness !== harness) {
        return { native: false, resumeArgs: null };
      }
      if (this.continuedLive(recentInFolder.id)) return { native: false, resumeArgs: null };
      if (previous) {
        if (recentInFolder.id !== previous.id) return { native: false, resumeArgs: null };
        if ((recentInFolder.agentId ?? null) !== (previous.agentId ?? null)) return { native: false, resumeArgs: null };
        if (sameCliRuns.some((other) => other.id !== previous.id && (other.agentId ?? null) !== (previous.agentId ?? null))) {
          return { native: false, resumeArgs: null };
        }
      } else if (opts?.agentId && recentInFolder.agentId && recentInFolder.agentId !== opts.agentId) {
        return { native: false, resumeArgs: null };
      }
    }
    if (row.id === LOCAL_ENGINE_ID && harness) {
      const recentLocalInFolder = folderRuns.find((run) => run.engine === LOCAL_ENGINE_ID);
      if (recentLocalInFolder?.localHarness && recentLocalInFolder.localHarness !== harness) {
        return { native: false, resumeArgs: null };
      }
    }
    return { native: true, resumeArgs: null };
  }

  transcriptPath(run: RunMeta): string | null {
    if (!run.dir) return null;
    for (const file of [RUN_FILES.transcript, RUN_FILES.scrollback]) {
      for (const candidate of [path.join(run.dir, file), `${path.join(run.dir, file)}.gz`]) {
        try {
          if (fs.statSync(candidate).size > 0) return candidate;
        } catch {
          /* try the next file */
        }
      }
    }
    return null;
  }

  // ---------------------------------------------------------------- live sessions

  listLive(): LiveSession[] {
    return [...this.live.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  }

  liveCount(): number {
    return this.live.size;
  }

  /**
   * Records a file written by Sync inside `workspacePath` while real-folder runs may be live there.
   * Overlapping live runs mark the path as peer-synced so *Put files back* never silently reverts
   * the synced file, and unmodified synced files are excluded from this run's own diff attribution.
   */
  noteSyncedFile(workspacePath: string, relativePath: string): void {
    const cleanRel = relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanRel || cleanRel === ".git" || cleanRel.startsWith(".git/") || cleanRel.includes(".sync-conflict-")) return;
    const shareRoot = path.resolve(workspacePath);
    const full = path.resolve(shareRoot, cleanRel);
    if (!isPathInside(shareRoot, full)) return;
    const stamp = fileStamp(full);
    for (const session of this.live.values()) {
      if (!session.runId || !session.cwd || isRunInCopy(session.cwd, this.options.dataRoot)) continue;
      const runCwd = path.resolve(session.cwd);
      if (!isPathInside(shareRoot, runCwd) && !isPathInside(runCwd, shareRoot)) continue;
      const runId = session.runId;
      const dirtyPromise = this.dirtyAtStart.get(runId);
      const recordPath = (repoRootDir: string) => {
        const relToRepo = path.relative(repoRootDir, full).split(path.sep).join("/");
        if (!relToRepo || relToRepo.startsWith("..") || path.isAbsolute(relToRepo)) return;
        const set = this.syncedDuringRun.get(runId) ?? new Set<string>();
        set.add(relToRepo);
        this.syncedDuringRun.set(runId, set);
      };
      if (dirtyPromise) {
        void dirtyPromise
          .then((dirty) => {
            if (!this.ptyByRun.has(runId) && !this.live.has(session.ptyId)) return;
            const root = dirty?.root ?? shareRoot;
            const relToRepo = path.relative(root, full).split(path.sep).join("/");
            if (!relToRepo || relToRepo.startsWith("..") || path.isAbsolute(relToRepo)) return;
            recordPath(root);
            if (dirty) dirty.set(relToRepo, stamp);
            else {
              const next: DirtyFiles = Object.assign(new Map<string, string>([[relToRepo, stamp]]), { root });
              this.dirtyAtStart.set(runId, Promise.resolve(next));
            }
          })
          .catch(() => undefined);
      } else {
        recordPath(shareRoot);
      }
    }
  }

  /** Close a terminal. A run is stopped (and keeps its transcript); a shell just ends. */
  async killPty(ptyId: string): Promise<void> {
    const session = this.live.get(ptyId);
    if (session?.runId) {
      await this.stopRun(session.runId);
      return;
    }
    await this.options.host.kill(ptyId);
  }

  /**
   * Stops a live PTY or run ID and waits up to `timeoutMs` for actual process exit so callers never
   * mistake an asynchronous SIGHUP signal for confirmed termination.
   */
  async stopSessionAndWait(ptyIdOrRunId: string, timeoutMs = 5000): Promise<boolean> {
    const clean = ptyIdOrRunId.trim();
    if (!clean) return true;
    const ptyId = this.live.has(clean) ? clean : (this.ptyByRun.get(clean) ?? null);
    if (ptyId) {
      await this.killPty(ptyId);
      await this.waitForExit(ptyId, timeoutMs);
      return !this.isLive(ptyId);
    }
    const run = this.store.getRun(clean);
    if (run && run.status === "running") {
      await this.stopRun(run.id);
    }
    return true;
  }

  /** Persist bidirectional Code pane ownership onto both `LiveSession` and `RunMeta`. */
  assignPane(ptyIdOrRunId: string, paneId: string): boolean {
    const cleanTarget = ptyIdOrRunId.trim();
    const cleanPane = paneId.trim();
    if (!cleanTarget || !cleanPane) return false;
    let changed = false;
    const ptyId = this.live.has(cleanTarget) ? cleanTarget : (this.ptyByRun.get(cleanTarget) ?? null);
    const session = ptyId ? this.live.get(ptyId) : undefined;
    if (session && session.paneId !== cleanPane) {
      session.paneId = cleanPane;
      changed = true;
    }
    const runId = session?.runId ?? cleanTarget;
    const run = this.store.getRun(runId);
    if (run && run.paneId !== cleanPane) {
      this.store.saveRun({ ...run, paneId: cleanPane });
      changed = true;
    }
    if (changed) this.emit("live", "runs");
    return changed;
  }

  /** Inspect a live PTY's screen for an interactive CLI conversation-lock error and update `LiveSession.conversationLock`. */
  async checkConversationLock(ptyId: string): Promise<string | null> {
    const session = this.live.get(ptyId);
    if (!session) return null;
    let screen = "";
    if (this.options.host.screen) {
      screen = await this.options.host.screen(ptyId).catch(() => "");
    } else if (this.options.host.look) {
      const looked = await this.options.host.look(ptyId).catch(() => null);
      screen = looked ? looked.rows.join("\n") : "";
    }
    if (!screen) return null;
    const locked = detectCliConversationLock(screen);
    if ((session.conversationLock ?? null) !== locked) {
      session.conversationLock = locked;
      this.emit("live");
    }
    return locked;
  }

  /**
   * Workspace-scoped native panel + PTY closer: terminates matched live PTYs inside `workspaceId`
   * (never spilling into any other workspace) and removes matched panes (including exited
   * placeholders, idle placeholders, and stale folder-trust / locked panes) from both the saved
   * workspace layout and any mounted `CodeView`.
   */
  async closeWorkspacePanes(input: CloseWorkspacePanesInput): Promise<CloseWorkspacePanesResult> {
    const workspace = this.workspaceById(input.workspaceId);
    if (!workspace) throw new Error(`Workspace "${input.workspaceId}" was not found.`);
    const layout = this.store.readLayout(workspace.id);
    const panes = collectLayoutPanes(layout);
    const paneById = new Map(panes.map((p) => [p.id, p]));
    const wantPanes = new Set((input.paneIds ?? []).map((id) => id.trim()).filter(Boolean));
    const wantPtys = new Set((input.ptyIds ?? []).map((id) => id.trim()).filter(Boolean));
    const wantRuns = new Set((input.runIds ?? []).map((id) => id.trim()).filter(Boolean));
    const scope = input.scope;
    const stopLive = input.stopLive !== false;
    const timeoutMs = input.timeoutMs ?? 5000;

    // Map live sessions strictly belonging to `workspace.id` to panes in `layout`.
    const wsSessions = [...this.live.values()].filter((session) => session.workspaceId === workspace.id);
    const sessionByPane = new Map<string, LiveSession>();
    const paneByPty = new Map<string, string>();
    const bindPane = (paneId: string, session: LiveSession) => {
      if (!paneById.has(paneId) || sessionByPane.has(paneId) || paneByPty.has(session.ptyId)) return;
      sessionByPane.set(paneId, session);
      paneByPty.set(session.ptyId, paneId);
    };
    for (const session of wsSessions) {
      if (session.paneId) bindPane(session.paneId, session);
    }
    for (const session of wsSessions) {
      if (paneByPty.has(session.ptyId) || !session.runId) continue;
      const run = this.store.getRun(session.runId);
      if (run?.paneId) bindPane(run.paneId, session);
    }
    for (const session of wsSessions) {
      if (paneByPty.has(session.ptyId)) continue;
      const engineId = session.engineId ?? session.programEngineId ?? "";
      const candidates = panes.filter((pane) => {
        if (sessionByPane.has(pane.id)) return false;
        if (session.kind === "shell" && !engineId) return pane.launch.type === "shell";
        return pane.launch.type === "engine" && pane.launch.engineId === engineId && (pane.launch.agentId ?? "") === (session.agentId ?? "");
      });
      if (candidates.length === 1) bindPane(candidates[0].id, session);
    }

    const panesToClose = new Set<string>();
    const ptysToStop = new Set<string>();

    for (const paneId of wantPanes) {
      if (paneById.has(paneId)) {
        panesToClose.add(paneId);
        const liveSess = sessionByPane.get(paneId);
        if (liveSess) ptysToStop.add(liveSess.ptyId);
      }
    }

    for (const session of wsSessions) {
      const matchesExplicitPty = wantPtys.has(session.ptyId);
      const matchesExplicitRun = Boolean(session.runId && (wantRuns.has(session.runId) || this.sessionRuns(session.runId).some((id) => wantRuns.has(id))));
      if (matchesExplicitPty || matchesExplicitRun) {
        ptysToStop.add(session.ptyId);
        const mappedPane = paneByPty.get(session.ptyId);
        if (mappedPane) panesToClose.add(mappedPane);
      }
    }

    if (wantRuns.size > 0) {
      for (const runId of wantRuns) {
        const run = this.store.getRun(runId);
        if (run && run.workspaceId === workspace.id && run.paneId && paneById.has(run.paneId)) {
          panesToClose.add(run.paneId);
          const liveSess = sessionByPane.get(run.paneId);
          if (liveSess) ptysToStop.add(liveSess.ptyId);
        }
      }
    }

    if (scope) {
      for (const pane of panes) {
        const liveSess = sessionByPane.get(pane.id);
        if (scope === "all") {
          panesToClose.add(pane.id);
          if (liveSess) ptysToStop.add(liveSess.ptyId);
          continue;
        }
        if (!liveSess) {
          // Exited or idle placeholder pane (`"Continue its session"` / `[Continue] [Restart] [Close]`).
          panesToClose.add(pane.id);
          continue;
        }
        if (scope === "idle" && liveSess.kind === "shell" && !liveSess.programEngineId) {
          panesToClose.add(pane.id);
          ptysToStop.add(liveSess.ptyId);
          continue;
        }
        if (scope === "stale") {
          if (liveSess.kind === "shell" && !liveSess.programEngineId) {
            panesToClose.add(pane.id);
            ptysToStop.add(liveSess.ptyId);
            continue;
          }
          if (this.options.host.screen) {
            const screen = await this.options.host.screen(liveSess.ptyId).catch(() => "");
            if (isFolderTrustScreen(screen) || Boolean(detectCliConversationLock(screen))) {
              panesToClose.add(pane.id);
              ptysToStop.add(liveSess.ptyId);
            }
          }
        }
      }
      if (scope === "all") {
        for (const session of wsSessions) ptysToStop.add(session.ptyId);
      } else if (scope === "stale" && this.options.host.screen) {
        for (const session of wsSessions) {
          if (ptysToStop.has(session.ptyId)) continue;
          const screen = await this.options.host.screen(session.ptyId).catch(() => "");
          if (isFolderTrustScreen(screen) || Boolean(detectCliConversationLock(screen))) {
            ptysToStop.add(session.ptyId);
          }
        }
      }
    }

    const stoppedPtyIds: string[] = [];
    if (stopLive && ptysToStop.size > 0) {
      for (const ptyId of ptysToStop) {
        if (!this.isLive(ptyId)) continue;
        await this.stopSessionAndWait(ptyId, timeoutMs);
        if (!this.isLive(ptyId)) stoppedPtyIds.push(ptyId);
      }
    }

    const closedPaneIds = [...panesToClose];
    const nextLayout = closedPaneIds.length ? removeLayoutPanes(layout, panesToClose) : layout;
    if (nextLayout !== layout) {
      this.store.writeLayout(workspace.id, nextLayout);
    }
    for (const paneId of closedPaneIds) {
      this.settleCutOffInPane(paneId);
    }
    const remainingPaneIds = collectLayoutPanes(nextLayout).map((p) => p.id);

    const dispatchWorkbench = this.options.host.codeWorkbench as ((event: CodeWorkbenchEvent) => void) | undefined;
    if (dispatchWorkbench && (closedPaneIds.length > 0 || stoppedPtyIds.length > 0 || wantPanes.size > 0 || wantPtys.size > 0 || wantRuns.size > 0 || Boolean(scope))) {
      dispatchWorkbench({
        kind: "close-panes",
        workspaceId: workspace.id,
        ...(closedPaneIds.length || wantPanes.size ? { paneIds: [...new Set([...closedPaneIds, ...wantPanes])] } : {}),
        ...(stoppedPtyIds.length || wantPtys.size ? { ptyIds: [...new Set([...stoppedPtyIds, ...wantPtys])] } : {}),
        ...(wantRuns.size ? { runIds: [...wantRuns] } : {}),
        ...(scope ? { scope } : {}),
        force: true,
        preserveFocus: true,
      });
    }
    if (closedPaneIds.length > 0 || stoppedPtyIds.length > 0) {
      this.emit("workspaces", "live", "runs");
    }
    return {
      workspaceId: workspace.id,
      closedPaneIds,
      stoppedPtyIds,
      remainingPaneIds,
    };
  }

  /**
   * A new id for an agent, skill or routine named `name` in its config folder. One whose deleted
   * namesake is still waiting for Undo is taken, so Undo can put that one back; so is one old runs
   * still point to (`hasRuns`), so a new routine or agent doesn't take over the old one's history
   * (its last run, a failing streak). It gets a number instead: `helper-2`.
   */
  freeId(folder: "agents" | "skills" | "routines", name: string, extension: string, hasRuns: (id: string) => boolean = () => false): string {
    const dir = path.join(this.options.configRoot, folder);
    return this.store.uniqueId(dir, name, extension, (id) => this.trash.holds(path.join(dir, `${id}${extension}`)) || hasRuns(id));
  }

  isLive(ptyId: string): boolean {
    return this.live.has(ptyId);
  }

  onPtyProgram(_ptyId: string, _argv: string[] | null, _cwd: string | null = null): void {}

  /** Re-reads a shell pane's foreground right now so stale 1 s poll state never lets keys or text hit bare bash. `sameCli`: it has to be the CLI that is known to run there. */
  async refreshShellForeground(ptyId: string, sameCli = false): Promise<boolean> {
    const session = this.live.get(ptyId);
    if (!session) return false;
    if (session.kind !== "shell" || !this.options.host.foreground) return true;
    const seen = await this.options.host.foreground(ptyId).catch(() => ({ known: false, argv: null, cwd: null }));
    if (!seen.known) return false;
    const engine = (seen.argv?.length && programOf(seen.argv, this.store.readEngineRows()).engineId) || null;
    const same = engine === (session.programEngineId ?? null);
    // One in another folder is the same CLI: some move to a copy of the project while they work.
    this.onPtyProgram(ptyId, seen.argv, seen.cwd ?? (same ? (session.programCwd ?? null) : null));
    return engine !== null && (same || !sameCli);
  }

  /** Resolves once the PTY has exited and its run is finished, or after the timeout. */
  waitForExit(ptyId: string, timeoutMs: number): Promise<void> {
    if (!this.live.has(ptyId)) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      const list = this.exitWaiters.get(ptyId) ?? [];
      list.push(() => {
        clearTimeout(timer);
        resolve();
      });
      this.exitWaiters.set(ptyId, list);
    });
  }

  // ---------------------------------------------------------------- launching

  preambleFor(agent: Agent, prompt: string, priorTranscript: string | null = null, workingCopy: { path: string; of: string } | null = null): string {
    // A skill or memory that is there but can't be read stops the start, with why, rather than
    // starting the agent without it.
    const skills = agent.skills.flatMap((id) => {
      const skill = this.store.readSkill(id);
      return skill ? [{ name: skill.name, body: skill.body }] : [];
    });
    return buildPreamble({
      agentName: agent.name,
      places: agent.places,
      brief: agent.brief,
      memory: this.store.readMemory(agent.id),
      skills,
      prompt,
      priorTranscript,
      workingCopy,
      talk: this.store.readSettings().agentTalk.on,
    });
  }

  /**
   * The command a CLI's first prompt starts with, when it has to be typed once the CLI is ready: its
   * own swarm command, or one the person wrote. Null sends the prompt the usual way. A session that is
   * picked up again isn't asked: what it said last is on the screen, and can look like a question.
   */
  private openingFor(row: EngineRow, swarm: boolean, prompt: string | null): OpeningLine | null {
    if (!this.canTypeOpenings()) return null;
    const words = prompt?.trim() ?? "";
    if (swarm) {
      // With no job yet, Kimi Code turns the mode on; Antigravity's command waits in the input for the job.
      if (!words && launchKind(row) === "kimi") return { command: SWARM_COMMAND, rest: "on", enter: true };
      return { command: SWARM_COMMAND, rest: words, enter: Boolean(words) };
    }
    const own = words && typesCommands(row) ? openingCommand(words) : null;
    return own ? { ...own, enter: true } : null;
  }

  async launch(input: {
    origin: RunOrigin;
    title: string;
    engine: ResolvedEngine;
    cwd: string;
    /** What the human asked for, kept for the record. */
    prompt: string;
    /** What reaches the CLI as its first message: a preamble, the plain prompt, or nothing. */
    promptText: string | null;
    /** Text pasted after a continued session loads. */
    pasteAfter?: string | null;
    /** Added to the CLI's own instructions where it takes some at start (see instructionArgs). */
    instructions?: string | null;
    /** A lead: Claude Code may run `vibeforge` without asking. */
    allowVibeforge?: boolean;
    continueSession?: boolean;
    /** The exact session to reopen, read from the previous run's transcript. */
    resumeArgs?: string[] | null;
    agentId?: string | null;
    routineId?: string | null;
    taskId?: string | null;
    chatId?: string | null;
    workspaceId?: string | null;
    continuedFrom?: string | null;
    /** The Code pane it is started in. */
    paneId?: string | null;
    /** The Orchestrator started it (Code gives it a pane). */
    orchestrated?: boolean;
    /** Backend-launched/continued Code session that CodeView should attach to its matching pane. */
    placeInCode?: boolean;
    /** The model and reasoning effort to start the CLI with, where it takes them (launchOptionArgs). */
    model?: string;
    effort?: string;
    /** Optional CLI execution/permission mode flag passed before the first prompt. */
    cliMode?: string;
    /** Antigravity CLI Orchestrator mode (Planner + Executor). */
    agyOrchestrator?: AgyOrchestratorConfig | null;
    /** Start it on the job with a swarm of sub-agents, each CLI in its own way (swarmWay). */
    swarm?: boolean;
    /** How a first prompt that starts with the CLI's own command went in, once it has. */
    onOpening?: (outcome: OpeningOutcome, command: string) => void;
    /** Optional per-workspace setup command run visibly in the copy's terminal before the CLI starts. */
    setupCommand?: string | null;
    /** What copy setup couldn't bring along, shown in the copy's terminal before the CLI starts. */
    setupNotes?: readonly string[];
    cols?: number;
    rows?: number;
  }): Promise<Launched> {
    const started = this.now();
    const { id, dir } = allocateRunDir(this.options.dataRoot, started, input.title);
    const preamblePath = path.join(dir, RUN_FILES.preamble);
    const { row } = input.engine;
    const ownWay = input.swarm ? swarmWay(row) : null;
    // A host that can't show the screen can't type a command at the right moment: it asks in words.
    const way = ownWay === "command" && !this.canTypeOpenings() ? "words" : ownWay;
    // A CLI without a swarm command of its own is asked in words, beside the job.
    const promptText = way && way !== "command" && input.promptText?.trim() ? withSwarmWords(input.promptText) : input.promptText;
    const opening = input.continueSession || input.resumeArgs?.length ? null : this.openingFor(row, way === "command", promptText);
    const preambleBody = this.store.readSettings().security.secretScrubbing ? scrubSecrets(promptText ?? "") : (promptText ?? "");
    writeFileAtomic(preamblePath, preambleBody);
    const isAgy = launchKind(row) === "agy";
    const resolvedAgy = isAgy
      ? resolveAgyOrchestratorLaunch(row, {
          explicit: input.agyOrchestrator,
          model: input.model,
          effort: input.effort,
        })
      : { agyOrchestrator: undefined, effort: input.effort };
    const agyOrch = isAgy ? normalizeAgyOrchestrator(resolvedAgy.agyOrchestrator) : undefined;
    const effectiveEffort = resolvedAgy.effort;
    const options = [
      ...(input.engine.extraArgs ?? []),
      ...launchOptionArgs(input.engine.row, {
        ...(input.engine.row.id === LOCAL_ENGINE_ID ? {} : { model: input.model }),
        effort: effectiveEffort,
        cliMode: input.cliMode,
        agyOrchestrator: agyOrch,
      }),
    ];
    // Claude Code's ultracode goes into the settings it is given anyway, its own saved ones or Local mode's.
    const ultracode = way === "ultracode";
    const savedSettings = ultracode && hasSettings(row.args);
    let launchRow = savedSettings ? { ...row, args: withUltracode(row.args) } : row;
    let launchArgs = ultracode && !savedSettings ? withUltracode(options) : options;
    if (isAgy) {
      const overridesModel = Boolean(agyOrch?.enabled || input.model?.trim() || launchArgs.includes("--model"));
      const overridesEffort = Boolean(agyOrch?.enabled || effectiveEffort?.trim() || launchArgs.includes("--effort") || overridesModel);
      if (overridesModel && argsModel(launchRow.args)) launchRow = { ...launchRow, args: stripArgsModel(launchRow.args) };
      if (overridesEffort) launchRow = { ...launchRow, args: stripArgsEffort(launchRow.args) };
    }
    const agyPatch = agyOrch ? agyOrchestratorSettingsPatch(agyOrch, this.agyCatalogEntries) : null;
    if (agyPatch) {
      if (hasSettings(launchRow.args)) launchRow = { ...launchRow, args: withAgySettings(launchRow.args, agyPatch) };
      else launchArgs = withAgySettings(launchArgs, agyPatch);
    }
    const spawnEnv = input.engine.env;
    const effectiveEnv = applyEnvOverrides(process.env, spawnEnv);
    const codexLookupHome = spawnEnv?.CODEX_HOME ? undefined : this.options.home;
    if (launchKind(launchRow) === "codex") {
      launchArgs = await prepareCodexEffortArgs(launchRow, input.engine.binPath, launchArgs, { home: codexLookupHome, env: effectiveEnv });
    }
    const instArgv =
      input.instructions || input.allowVibeforge
        ? instructionArgs(input.engine.row, input.instructions ?? "", { allowVibeforge: input.allowVibeforge, home: codexLookupHome, env: effectiveEnv })
        : [];
    const instRecord =
      input.instructions || input.allowVibeforge
        ? instructionArgs(input.engine.row, input.instructions ? "{VibeForge note}" : "", { allowVibeforge: input.allowVibeforge, home: codexLookupHome, env: effectiveEnv })
        : [];
    const plan = planLaunch(launchRow, input.engine.binPath, {
      prompt: opening ? null : promptText,
      continueSession: input.continueSession,
      resumeArgs: input.resumeArgs,
      promptFile: preamblePath,
      instructions: instArgv.length ? { argv: instArgv, record: instRecord } : null,
      options: launchArgs,
    });
    const pasteInput = opening ? null : (plan.pasteInput ?? input.pasteAfter ?? null);
    const spawnArgv = await this.wrapForCopy(plan.argv, input.setupCommand, input.setupNotes);
    let gitStart: string | null = null;
    const captureStartGit = async () => {
      try {
        gitStart = await this.options.host.gitHead(input.cwd);
        // What the tree looked like: a run that only answers a question ends with "No changes",
        // however many edits were already there, and doesn't go to Review for them.
        if (gitStart) this.gitAtStart.set(id, await this.options.host.snapshotGit(input.cwd, gitStart));
      } catch {
        /* not a repository, or git is slow: the run is recorded without */
      }
    };
    const captureStartSnapshot = async () => {
      if (isRunInCopy(input.cwd, this.options.dataRoot)) return;
      // No cached inventory here. A workspace can have gained a repository since planning.
      // A slow or inconclusive lookup falls through to normal snapshotting.
      if ((await gitMetadataHint(input.cwd, 25)) === false) return "plain";
      await takeStartSnapshot({
        cwd: input.cwd,
        runId: id,
        runDir: dir,
        dataRoot: this.options.dataRoot,
        onWarn: (message) => this.options.host.logWarn?.(message),
      });
    };
    const [, snapshot] = await Promise.all([captureStartGit(), captureStartSnapshot()]);
    this.dirtyAtStart.set(id, snapshot === "plain" ? Promise.resolve(null) : dirtyFiles(input.cwd).catch(() => null));
    const savedLaunchOptions: SessionLaunchConfig = {
      engine: input.engine.row.id,
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
      ...(effectiveEffort?.trim() ? { effort: effectiveEffort.trim() } : {}),
      ...(input.cliMode?.trim() ? { cliMode: input.cliMode.trim() } : {}),
      ...(agyOrch ? { agyOrchestrator: agyOrch } : {}),
    };
    const meta: RunMeta = {
      id,
      origin: input.origin,
      title: input.title,
      agentId: input.agentId ?? null,
      routineId: input.routineId ?? null,
      taskId: input.taskId ?? null,
      chatId: input.chatId ?? null,
      workspaceId: input.workspaceId ?? null,
      engine: input.engine.row.id,
      argv: plan.recordArgv,
      cwd: input.cwd,
      prompt: input.prompt,
      startedAt: started.toISOString(),
      endedAt: null,
      status: "running",
      exitCode: null,
      signal: null,
      stopRequested: false,
      openedAt: null,
      notifiedAt: null,
      dir,
      error: null,
      changes: null,
      gitStart,
      continuedFrom: input.continuedFrom ?? null,
      ...(input.paneId ? { paneId: input.paneId } : {}),
      // The session it reopens, until its own log says otherwise: a second close before it writes keeps it exact.
      ...(input.resumeArgs?.length ? { resumeArgs: input.resumeArgs } : {}),
      ...(input.engine.harness ? { localHarness: input.engine.harness } : {}),
      ...(input.engine.localModel ? { localModel: input.engine.localModel } : {}),
      launchOptions: savedLaunchOptions,
      ...(agyOrch ? { agyOrchestrator: agyOrch } : {}),
      ...(input.cliMode?.trim() ? { cliMode: input.cliMode.trim() } : {}),
      ...(input.engine.accountId ? { accountId: input.engine.accountId } : {}),
      ...(input.engine.accountLabel ? { accountLabel: input.engine.accountLabel } : {}),
    };
    this.store.saveRun(meta);
    let spawned: { ptyId: string; pid: number; ptyToken?: string };
    try {
      spawned = await this.options.host.spawn({
        cwd: input.cwd,
        argv: spawnArgv,
        ...(input.engine.env && Object.keys(input.engine.env).length ? { env: input.engine.env } : {}),
        runDir: dir,
        pasteInput,
        cols: input.cols,
        rows: input.rows,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.dirtyAtStart.delete(id);
      this.gitAtStart.delete(id);
      await removeRunSnapshots(meta);
      this.store.saveRun({ ...meta, status: "failed", endedAt: this.now().toISOString(), error: message, ...(meta.origin === "routine" ? { result: "failed" as const } : {}) });
      this.emit("runs");
      throw new Error(`Could not start ${input.engine.row.label}: ${message}`);
    }
    if (spawned.ptyToken) this.ptyTokens.set(spawned.ptyId, spawned.ptyToken);
    this.ptyByRun.set(id, spawned.ptyId);
    const liveLaunchOptions = {
      ...(input.model?.trim() ? { model: input.model.trim() } : {}),
      ...(effectiveEffort?.trim() ? { effort: effectiveEffort.trim() } : {}),
      ...(input.cliMode?.trim() ? { cliMode: input.cliMode.trim() } : {}),
      ...(input.swarm ? { swarm: true } : {}),
      ...(agyOrch?.enabled ? { agyOrchestrator: agyOrch } : {}),
    };
    this.live.set(spawned.ptyId, {
      ptyId: spawned.ptyId,
      runId: id,
      kind: "run",
      title: input.title,
      cwd: input.cwd,
      pid: spawned.pid,
      startedAt: meta.startedAt,
      origin: input.origin,
      agentId: meta.agentId,
      chatId: meta.chatId,
      taskId: meta.taskId,
      workspaceId: meta.workspaceId,
      routineId: meta.routineId,
      engineId: input.engine.row.id,
      ...(Object.keys(liveLaunchOptions).length ? { launchOptions: liveLaunchOptions } : {}),
      ...(input.paneId ? { paneId: input.paneId } : {}),
      ...(input.orchestrated ? { orchestrated: true } : {}),
      ...(input.placeInCode ? { placeInCode: true } : {}),
      ...(input.continuedFrom ? { continuedFrom: input.continuedFrom } : {}),
      ...(input.engine.localModel ? { localModel: input.engine.localModel } : {}),
      ...(input.engine.accountId ? { accountId: input.engine.accountId } : {}),
      ...(input.engine.accountLabel ? { accountLabel: input.engine.accountLabel } : {}),
    });
    if (input.chatId) {
      const chat = this.store.getChat(input.chatId);
      if (chat) {
        try {
          this.store.writeChat({ ...chat, runIds: [...chat.runIds, id], cwd: input.cwd, updatedAt: meta.startedAt });
        } catch {
          // chats.json can't be read, so it isn't saved over (the window says so). The run has started and is in Runs.
        }
      }
    }
    if (input.continuedFrom) this.settleCutOff([input.continuedFrom]);
    if (opening) {
      void this.open(spawned.ptyId, opening).then(
        (outcome) => {
          if (outcome === "plain") this.options.host.logWarn?.(`${input.engine.row.label} never offered ${opening.command}: its first prompt went in as plain words.`);
          input.onOpening?.(outcome, opening.command);
        },
        (error: unknown) => {
          this.options.host.logWarn?.(`Could not type the first prompt into ${input.engine.row.label}: ${error instanceof Error ? error.message : String(error)}`);
          // The terminal closed under it: the run's own end says so.
          input.onOpening?.(this.live.has(spawned.ptyId) ? "lost" : "ended", opening.command);
        },
      );
    }
    if (launchKind(row) === "codex" && (this.options.host.screen || this.options.host.look)) {
      void this.checkConversationLock(spawned.ptyId).catch(() => undefined);
    }
    this.emit("runs", "live", "chats", "routines", "tasks");
    return { runId: id, ptyId: spawned.ptyId };
  }

  // ---------------------------------------------------------------- exits

  /** A terminal ended. `error` says why when it wasn't the program's own doing (the terminal host stopped). */
  async onPtyExit(ptyId: string, exitCode: number | null, signal: number | null, error: string | null = null, cutOff?: CutOff): Promise<void> {
    const session = this.live.get(ptyId);
    this.live.delete(ptyId);
    this.ptyTokens.delete(ptyId);
    this.dropContinue(ptyId);
    this.shellArgv.delete(ptyId);
    this.hostWorking.delete(ptyId);
    try {
      if (this.closed || !session?.runId) {
        if (!this.closed) this.emit("live");
        return;
      }
      this.ptyByRun.delete(session.runId);
      const run = this.store.getRun(session.runId);
      const planned = this.pendingOutcome.get(session.runId);
      this.pendingOutcome.delete(session.runId);
      const hostCrashed = cutOff === "crash" || Boolean(error && error.startsWith("The terminal host stopped"));
      const resolvedCutOff: CutOff | undefined = cutOff ?? (hostCrashed ? "crash" : undefined);
      const resolvedStatus: "exited" | "stopped" = planned ? planned.status : run?.stopRequested ? "stopped" : "exited";
      const resolvedExit = planned && planned.exitCode !== undefined ? planned.exitCode : exitCode;
      const resolvedSignal = planned?.status === "exited" && planned.exitCode === 0 ? null : signal;
      const resolvedError = planned?.error ?? error ?? undefined;
      const resolvedResult: RoutineRunResult | undefined = planned?.result ?? (run?.origin === "routine" ? routineExitResult(run, resolvedStatus, resolvedExit, signal, error) : undefined);
      const done = this.finishRun(session.runId, {
        exitCode: resolvedExit,
        signal: resolvedSignal,
        status: resolvedStatus,
        ...(resolvedError ? { error: resolvedError } : {}),
        ...(resolvedResult ? { result: resolvedResult } : {}),
        ...(resolvedCutOff ? { cutOff: resolvedCutOff } : {}),
      });
      this.finishing.add(done);
      try {
        await done;
      } finally {
        this.finishing.delete(done);
      }
    } finally {
      const waiters = this.exitWaiters.get(ptyId) ?? [];
      this.exitWaiters.delete(ptyId);
      for (const wake of waiters) wake();
    }
  }

  async finishRun(
    runId: string,
    outcome: { exitCode: number | null; signal: number | null; status: "exited" | "stopped"; error?: string; result?: RoutineRunResult; cutOff?: CutOff },
  ): Promise<void> {
    if (this.closed) return;
    const run = this.store.getRun(runId);
    if (!run) return;
    const git = await this.writeSnapshot(run);
    if (this.closed) return;
    const dirty = (await this.dirtyAtStart.get(runId)) ?? null;
    if (this.closed) return;
    const own = await this.writePatch(run, "", dirty);
    if (this.closed) return;
    const syncedPaths = [...(this.syncedDuringRun.get(runId) ?? [])];
    if (!isRunInCopy(run.cwd, this.options.dataRoot)) {
      await takeEndSnapshot({
        cwd: run.cwd,
        runId: run.id,
        runDir: run.dir,
        ...(syncedPaths.length ? { syncedPaths } : {}),
        onWarn: (message) => this.options.host.logWarn?.(message),
      });
      if (this.closed) return;
    }
    if (this.store.readSettings().security.secretScrubbing && run.dir) {
      await scrubRunDir(run.dir).catch(() => undefined);
      if (this.closed) return;
    }
    const latest = this.store.getRun(runId) ?? run;
    const before = this.gitAtStart.get(runId);
    this.gitAtStart.delete(runId);
    this.dirtyAtStart.delete(runId);
    this.syncedDuringRun.delete(runId);
    // Only edits that were there before it started, left as they were: none of this run's doing.
    const untouched = Boolean(dirty?.size) && own !== null && !own.trim() && !git.includes("commits since the run started");
    const status = latest.stopRequested ? "stopped" : outcome.status;
    const result = outcome.result ?? (status === "stopped" ? (latest.result ?? undefined) : latest.result === "question" ? undefined : (latest.result ?? undefined));
    const finished = this.store.saveRun({
      ...latest,
      status,
      exitCode: outcome.exitCode,
      signal: outcome.signal,
      endedAt: this.now().toISOString(),
      ...(outcome.error ? { error: outcome.error } : {}),
      ...(outcome.cutOff ? { cutOff: outcome.cutOff } : {}),
      result,
      changes: (before !== undefined && before === git) || untouched ? "No changes" : summarizeSnapshot(git),
    });
    if (outcome.cutOff === "crash" && finished.origin !== "routine") {
      const currentNote = this.cutOffNote ?? readCutOff(this.options.dataRoot);
      const prevIds = currentNote?.reason === "crash" ? currentNote.runIds : [];
      this.noteCutOff({
        reason: "crash",
        at: finished.endedAt ?? this.now().toISOString(),
        runIds: [...new Set([...prevIds, finished.id])],
        offered: false,
      });
    }
    this.indexText(finished);
    if (finished.taskId) {
      const task = this.store.getTask(finished.taskId);
      if (task && task.runIds[task.runIds.length - 1] === finished.id) {
        const status = syncTaskWithRun(task, finished.status);
        if (status !== task.status) this.store.writeTask({ ...task, status, updatedAt: this.now().toISOString() });
      }
    }
    this.notifyFinished(finished, { sound: true });
    this.emit("runs", "live", "tasks", "chats", "routines");
  }

  private finishSound(finished: RunMeta): void {
    try {
      this.options.host.finished?.({
        runId: finished.id,
        origin: finished.origin,
        outcome:
          finished.result === "timeout" || finished.result === "cutoff" || finished.result === "failed"
            ? "failed"
            : finished.status === "stopped" || finished.result === "stuck"
              ? "stopped"
              : finished.status === "failed" || endedBadly(finished)
                ? "failed"
                : "ok",
      });
    } catch {
      /* a sound is never worth failing a run over */
    }
  }

  /** An exit can play a sound. Task and routine results also get a note, even for a failed start. */
  notifyFinished(run: RunMeta, { sound = false } = {}): void {
    if (this.workspaceById(run.workspaceId)?.muted) return;
    if (sound) this.finishSound(run);
    if (run.notifiedAt) return;
    if (run.origin !== "routine" && run.origin !== "task") return;
    const settings = this.store.readSettings();
    if (!settings.notify) return;
    if (run.origin === "routine") {
      const routine = run.routineId ? this.store.getRoutine(run.routineId) : null;
      if (routine && !routine.notify) return;
    }
    const outcome =
      run.result === "timeout"
        ? "hit its time limit"
        : run.result === "limit"
          ? "ended at its time limit"
          : run.result === "stuck"
          ? "stuck on a question"
          : isCutOffRun(run)
          ? "cut off"
          : run.status === "stopped"
            ? "stopped"
            : run.status === "failed" && run.exitCode === null
              ? `couldn't start: ${run.error ?? "unknown error"}`
              : run.signal
                ? `ended by signal ${run.signal}`
                : run.exitCode && run.exitCode !== 0
                  ? `exited with code ${run.exitCode}`
                  : "finished";
    // Said once, on the run that makes it a streak; Routines and Home keep it lit after that.
    const streak = run.routineId ? failStreak(this.store.queryRuns({ routineId: run.routineId, limit: ROUTINE_FAILING + 1 })) : 0;
    const failing = streak === ROUTINE_FAILING ? `failed ${streak} times in a row` : null;
    try {
      this.options.host.notify({
        title: run.title,
        body: [outcome, run.changes, failing].filter(Boolean).join(" · "),
        runId: run.id,
      });
    } catch {
      return;
    }
    this.store.saveRun({ ...run, notifiedAt: this.now().toISOString() });
  }

  private async settleOrphans(orphans: RunMeta[]): Promise<void> {
    for (const run of orphans) {
      if (this.closed) return;
      const dir = run.dir;
      let changes = run.changes;
      if (dir && run.cwd && isDirectory(dir)) {
        if (!fs.existsSync(path.join(dir, RUN_FILES.git))) {
          changes = summarizeSnapshot(await this.writeSnapshot(run));
        }
        if (this.closed) return;
        // The exit that should have frozen the patch never arrived. This is the tree now.
        if (!hasRunFile(dir, RUN_FILES.patch)) await this.writePatch(run, LATE_PATCH_NOTE);
      }
      if (this.closed) return;
      this.store.saveRun({
        ...run,
        status: "stopped",
        endedAt: run.endedAt ?? this.now().toISOString(),
        error: run.error ?? "VibeForge closed while this run was going.",
        ...(run.origin === "routine" && run.result !== "timeout" ? { result: "cutoff" as const } : {}),
        changes,
        cutOff: run.cutOff ?? "crash",
      });
      if (run.taskId) {
        // Only when this orphan is still the task's run: an Execute during settling owns it now.
        const task = this.store.getTask(run.taskId);
        if (task?.status === "running" && task.runIds.at(-1) === run.id) this.store.writeTask({ ...task, status: "review" });
      }
    }
    if (orphans.length) {
      // Offered back at this start, as a quit's are; a routine's next slot is its own retry.
      const runIds = orphans.filter((run) => run.origin !== "routine").map((run) => run.id);
      // A quit or update whose last runs were never recorded left these behind: they join its note,
      // which keeps its reason. Otherwise VibeForge went down, and this start offers what it cut off.
      const noted = this.readNote();
      if (noted && runIds.some((id) => noted.runIds.includes(id))) this.noteCutOff({ ...noted, runIds: [...new Set([...noted.runIds, ...runIds])] });
      else if (runIds.length) this.noteCutOff({ reason: "crash", at: this.now().toISOString(), runIds, offered: true });
      this.emit("runs", "tasks", "routines");
    }
  }

  /**
   * A run a close cut off may have ended before its end snapshot was saved: the folder as this
   * start finds it stands in for that, marked as taken late, so the run keeps its undo.
   */
  private async lateEndSnapshot(run: RunMeta): Promise<void> {
    if (!run.dir || !run.cwd || isRunInCopy(run.cwd, this.options.dataRoot) || !needsLateEndSnapshot(run)) return;
    const done = await takeEndSnapshot({
      cwd: run.cwd,
      runId: run.id,
      runDir: run.dir,
      late: true,
      onWarn: (message) => this.options.host.logWarn?.(message),
    });
    // Tried once: a folder too big to snapshot isn't tried again at every start.
    if (!done) markLateEndTried(run);
  }

  /** Runs a crash, quit or update cut off whose end snapshot didn't get saved in time. */
  private async settleCutOffSnapshots(): Promise<void> {
    for (const run of this.store.cutOffRuns()) {
      if (this.closed) return;
      await this.lateEndSnapshot(run);
    }
  }

  private async settleTrash(trashed: unknown[]): Promise<void> {
    if (!trashed.length) return;
    const copies = readJson<{ copies?: Array<{ id?: string }> } | null>(path.join(this.options.dataRoot, "orchestrator", "copies.json"), null)?.copies ?? [];
    for (const item of trashed) {
      if (this.closed) return;
      if (!item || typeof item !== "object") continue;
      const note = item as { kind?: unknown; taskId?: unknown; copy?: WorkingCopy };
      if (note.kind !== "copy" || typeof note.taskId !== "string" || !note.copy) continue;
      // A task, routine, or Viby copy that still holds this folder/branch keeps it.
      const ownedByRoutine =
        note.taskId.startsWith("routine-") && Boolean(this.store.getRoutine(note.taskId.slice("routine-".length))?.copy);
      if (this.store.getTask(note.taskId)?.copy || ownedByRoutine || copies.some((entry) => entry?.id === note.taskId)) continue;
      await removeCopy(note.copy, { dataRoot: this.options.dataRoot, taskId: note.taskId }, true).catch(() => undefined);
    }
  }

  /** Make an ended run findable by what it said. Search is a nicety: a failure here is ignored. */
  indexText(run: RunMeta): void {
    try {
      this.store.indexRunText(run, run.dir ? readRunHeadAndTail(run.dir, RUN_FILES.transcript) : "");
    } catch {
      /* the index can be rebuilt; the run itself is saved */
    }
  }

  /** Status summary for git.txt. The string returned is the one compared with the snapshot from start. */
  private async writeSnapshot(run: RunMeta): Promise<string> {
    let git = "not a git repo\n";
    try {
      git = await this.options.host.snapshotGit(run.cwd, run.gitStart);
    } catch {
      git = "not a git repo\n";
    }
    this.writeRunFile(run, RUN_FILES.git, git.endsWith("\n") ? git : `${git}\n`);
    return git;
  }

  /**
   * Freeze diff.patch. The first write wins, so a later pass cannot replace the tree from
   * the moment the run ended with whatever the folder looks like afterwards.
   * `preface` marks a patch taken on the next open, when the exit itself never wrote one. Files
   * that were already changed when the run started (`before`) and still hold exactly that are
   * left out: they're someone else's edits. Returns the patch written, or null when none was.
   */
  private async writePatch(run: RunMeta, preface = "", before: DirtyFiles | null = null): Promise<string | null> {
    if (!run.dir || !isDirectory(run.dir)) return null;
    if (hasRunFile(run.dir, RUN_FILES.patch)) return null;
    let patch = "";
    try {
      patch = leaveOutUntouched(await diffSince(run.cwd, run.gitStart), run.cwd, before);
    } catch {
      return null;
    }
    const scrubbed = this.store.readSettings().security.secretScrubbing ? scrubSecrets(patch) : patch;
    const body = preface + scrubbed;
    this.writeRunFile(run, RUN_FILES.patch, body.length === 0 || body.endsWith("\n") ? body : `${body}\n`);
    return patch;
  }

  private writeRunFile(run: RunMeta, name: string, text: string): void {
    if (!run.dir || !isDirectory(run.dir)) return;
    try {
      writeFileAtomic(path.join(run.dir, name), text);
    } catch {
      /* the run folder can vanish if the human deletes it */
    }
  }

  /**
   * Before the app quits: mark every live run as stopped on purpose, so its exit records "stopped",
   * and as cut off by this close (`reason`), so the next start offers to pick it back up. A
   * routine's run is recorded as cut off; its next slot is its own retry, so it isn't offered.
   */
  prepareShutdown(reason: CutOff = "quit"): void {
    const cut: string[] = [];
    for (const session of this.live.values()) {
      if (!session.runId) continue;
      const run = this.store.getRun(session.runId);
      if (!run || run.status !== "running" || run.stopRequested) continue;
      if (run.origin === "routine") {
        // One waiting on a question was waiting on the person, not failing: it ends stuck on it.
        const result = run.result === "question" ? ("stuck" as const) : ("cutoff" as const);
        this.pendingOutcome.set(run.id, { status: "stopped", result, error: "Stopped when VibeForge quit." });
        this.store.saveRun({ ...run, stopRequested: true, cutOff: reason, result, error: "Stopped when VibeForge quit." });
        continue;
      }
      this.store.saveRun({ ...run, stopRequested: true, cutOff: reason });
      cut.push(run.id);
    }
    this.noteCutOff({ reason, at: this.now().toISOString(), runIds: cut });
  }

  // ---------------------------------------------------------------- runs cut off by a close

  /** The runs the last close cut off, still to be picked back up or let go. */
  private cutOffNote: CutOffNote | null | undefined;

  private noteCutOff(note: CutOffNote): void {
    if (this.closed) return;
    this.cutOffNote = note;
    try {
      writeCutOff(this.options.dataRoot, note);
    } catch {
      /* the offer is a nicety; the runs themselves are recorded */
    }
  }

  /**
   * The note as this start found it. It is offered at this start only: the next one drops it unless
   * a close wrote a new one, so an offer ignored once doesn't come back days later.
   */
  private readNote(): CutOffNote | null {
    if (this.cutOffNote !== undefined) return this.cutOffNote;
    const found = readCutOff(this.options.dataRoot);
    if (found?.offered) {
      this.noteCutOff({ ...found, runIds: [] });
      return this.cutOffNote ?? null;
    }
    this.cutOffNote = found;
    if (found?.runIds.length) this.noteCutOff({ ...found, offered: true });
    return this.cutOffNote;
  }

  /** What the last close cut off and how it closed, with what each run needs to reopen its session. */
  async cutOffRuns(): Promise<{ reason: CutOff; at: string; runs: CutOffRun[] } | null> {
    // A crash's runs are noted once they are settled, which can take a moment after start.
    await this.settled;
    const note = this.readNote();
    if (!note?.runIds.length) return null;
    const runs: CutOffRun[] = [];
    for (const id of note.runIds) {
      const run = this.store.getRun(id);
      // Already picked up (a live run again), or deleted since.
      if (!run || run.status === "running" || this.ptyByRun.has(id)) continue;
      runs.push({
        runId: run.id,
        title: run.title,
        origin: run.origin,
        engine: run.engine,
        workspaceId: run.workspaceId,
        paneId: run.paneId ?? null,
        chatId: run.chatId,
        taskId: run.taskId,
        exact: Boolean(this.exactResume(run)),
      });
    }
    return runs.length ? { reason: note.reason, at: note.at, runs } : null;
  }

  /** These were picked back up, or let go: they are not offered again. */
  settleCutOff(runIds: readonly string[]): void {
    const note = this.readNote();
    if (!note || !runIds.some((id) => note.runIds.includes(id))) return;
    this.noteCutOff(settleCutOff(note, runIds) ?? note);
    this.emit("runs");
  }

  /** The CLI that was to pick a cut-off run back up in this shell never came up. */
  dropContinue(ptyId: string): void {
    const runId = this.shellContinues.get(ptyId);
    this.shellContinues.delete(ptyId);
    if (runId && !this.closed) this.settleCutOff([runId]);
  }

  /** The pane's cut-off run is let go: something else started there. */
  settleCutOffInPane(paneId: string): void {
    const note = this.readNote();
    const ids = note?.runIds.filter((id) => this.store.getRun(id)?.paneId === paneId) ?? [];
    if (ids.length) this.settleCutOff(ids);
  }

  /** The terminal that goes on with this run: the one it ran in, or the one of a run that continues it. */
  continuing(runId: string): LiveSession | null {
    return [...this.live.values()].find((session) => this.sessionRuns(session.runId).includes(runId)) ?? null;
  }

  /** This run and those whose session it goes on with, newest first. */
  sessionRuns(runId: string | null | undefined): string[] {
    const chain: string[] = [];
    for (let id = runId; id && !chain.includes(id) && chain.length < CHAIN; id = this.store.getRun(id)?.continuedFrom) chain.push(id);
    return chain;
  }

  /** The live run that already picks `runId` back up, if one does: a second Continue goes there. */
  continuedLive(runId: string): { runId: string; ptyId: string } | null {
    for (const session of this.live.values()) {
      if (!session.runId) continue;
      if (this.store.getRun(session.runId)?.continuedFrom === runId) return { runId: session.runId, ptyId: session.ptyId };
    }
    return null;
  }

  /** Resolves when every exit already reported has finished writing its run. */
  async whenIdle(): Promise<void> {
    while (this.finishing.size) await Promise.allSettled([...this.finishing]);
  }

  /** Last step before quitting: anything the PTY host never reported is recorded as stopped now. */
  shutdown(): string[] {
    const ended = this.now().toISOString();
    for (const session of this.live.values()) {
      if (!session.runId) continue;
      const run = this.store.getRun(session.runId);
      if (!run || run.status !== "running") continue;
      this.store.saveRun({
        ...run,
        status: "stopped",
        stopRequested: true,
        endedAt: ended,
        error: "Stopped when VibeForge quit.",
        cutOff: run.cutOff ?? "quit",
        ...(run.origin === "routine" ? { result: "cutoff" as const } : {}),
      });
      if (run.taskId) {
        const task = this.store.getTask(run.taskId);
        if (task?.status === "running") this.store.writeTask({ ...task, status: "review" });
      }
    }
    return [...this.live.keys()];
  }

  // ---------------------------------------------------------------- helpers

  firstPlace(places: readonly string[]): string | null {
    for (const place of places) if (isDirectory(place)) return path.resolve(place);
    return null;
  }
}

/**
 * How a routine's run ended when its terminal did, with no outcome planned for it: cut off when
 * the terminal host stopped under it (`error` is only given then), finished when the CLI quit by
 * itself with code 0, failed when it quit with an error code or was ended by a signal. A person's
 * Stop records no result; neither does an exit that says nothing (no code, no signal).
 */
function routineExitResult(run: RunMeta, status: "exited" | "stopped", exitCode: number | null, signal: number | null, error: string | null): RoutineRunResult | undefined {
  if (error) return "cutoff";
  if (status !== "exited") return run.result === "question" ? undefined : (run.result ?? undefined);
  // A signal first: node-pty reports a CLI killed by one (out of memory, a crash) with code 0.
  if (signal) return "failed";
  if (exitCode === 0) return "finished";
  if (exitCode !== null) return "failed";
  return undefined;
}

/**
 * A program that ended by itself, but not well: an error code, or a signal (a crash, the out-of-
 * memory killer), which node-pty reports beside a code of 0.
 */
function endedBadly(run: Pick<RunMeta, "exitCode" | "signal">): boolean {
  return Boolean(run.signal) || Boolean(run.exitCode);
}
