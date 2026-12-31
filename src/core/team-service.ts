import { resolveAgyOrchestratorLaunch, validateLaunchConfig, type AgyOrchestratorConfig } from "../shared/launch-options.js";
import type { PlaybookService } from "../shared/playbooks.js";
import type { RambleDistillInput, RambleItem, RambleItemPatch, RambleMeta } from "../shared/rambles.js";
import { isDirectory } from "./fsx.js";
import { cwdAllowed } from "./places.js";
import { hasCommit } from "./service/orchestrator-utils.js";
import { isGitRepo } from "./vcs.js";
import type { AccountLoginLaunch, AccountProviderId, AccountView, AddAccountInput, ProviderAccountsView, SwitchAccountResult } from "../shared/accounts.js";
import { AccountsDesk } from "./service/accounts.js";
import { type AgyQuota, AgyQuotaWatch } from "./service/agy-quota.js";
import { ServiceCore, type PaneInputFrom } from "./service/core.js";
import { LibraryDesk } from "./service/library.js";
import { WorkspaceDesk } from "./service/workspaces.js";
import { RoutineDesk } from "./service/routines.js";
import { TaskDesk } from "./service/tasks.js";
import { ChatDesk } from "./service/chats.js";
import { RunDesk } from "./service/runs.js";
import { ShellRecorder } from "./service/shell-runs.js";
import { SessionTracker } from "./service/session-tracker.js";
import { SwarmWatch } from "./service/swarms.js";
import { FolderTurns, type SavedTurn } from "./service/turns.js";
import { MessageDesk, type InboxCommand, type TaskResult, type TellInput, type TellResult, type WhoResult } from "./service/messages.js";
import { OrchestratorDesk } from "./service/orchestrator.js";
import { RambleDesk } from "./service/rambles.js";
import { ViewerDesk, type PresentViewerInput, type PresentViewerResult } from "./service/viewer.js";
import type { ViewerArtifact, ViewerContextData, ViewerStateSnapshot } from "../shared/viewer.js";
import path from "node:path";
import { detectLocalRuntimes, probeLocalServer, LOCAL_ENGINE_ID, normalizeLocalUrl, type LocalRuntimeStatus, type LocalServerProbe } from "./local.js";
import { LocalServerRunner } from "./local-server.js";
import { listLlamaServerPrograms } from "./llama-programs.js";
import { localServerPlan, localServerWanted, type LocalServerView } from "../shared/local.js";
import type { CutOff, Settings } from "./types.js";
import type { Looking, OrchestratorView, StepPatch, VibyWord } from "./orchestrator.js";
import type { TickDecision } from "./routines.js";
import type { RunQuery } from "./store.js";
import type { Agent, LayoutNode, LiveSession, Routine, Schedule, Skill, TaskStatus, UnreadableItem, WorkspaceCategory } from "./types.js";
import type { WorkspaceFile, WorkspacePatch } from "./workspaces.js";
import type { BranchList } from "./branches.js";
import type { ApplyResult, CopyReview } from "./worktrees.js";
import type { Writer } from "./checkout.js";
import { typedIn } from "../shared/terminal-input.js";
import type { MemoryProposal } from "../shared/memory.js";
import type { Swarm } from "../shared/swarm.js";
import { VIBY } from "../shared/waits.js";
import type { ProgramStatus } from "../shared/terminal-look.js";
import type { AgentInput, ChatView, Deleted, DeskOptions, Launched, Queued, RememberResult, RoutineInput, RoutineView, RunBundle, RunHit, RestorePick, RunRestorePreview, RunRestoreResult, RunRestoreUndoResult, RunView, SchedulePreview, SendResult, SkillInput, StorageSummary, RunUpkeep, TaskAnswer, TaskInput, TaskSaid, TaskView, TermSize, WorkspaceSummary } from "./service/types.js";

/** How long what Settings → Local AI could start here (the programs on PATH, the scripts in ~/AI) is taken as still so. */
const LOCAL_SERVER_LOOKUP_MS = 5000;

export * from "./service/types.js";

/**
 * Everything VibeForge does with agents, routines, tasks, chats and runs, behind one API for the
 * main process. The work is split by subject into `./service/`; this class only puts it together.
 */
export class TeamService extends ServiceCore {
  private readonly library = new LibraryDesk(this);
  private readonly workspaces = new WorkspaceDesk(this);
  private readonly turns = new FolderTurns(this);
  private readonly tasks = new TaskDesk(this, this.turns);
  private readonly chats = new ChatDesk(this);
  private readonly runs = new RunDesk(this, this.chats, this.tasks);
  private readonly shellRuns = new ShellRecorder(this);
  private readonly sessions = new SessionTracker(this);
  private readonly swarmWatch = new SwarmWatch(
    this,
    (runId) => this.sessions.sessionId(runId),
    (swarms) => this.orchestrator.proactive.onSwarmChanged(swarms),
  );
  private readonly messages: MessageDesk = new MessageDesk(this, this.tasks, {
    stopped: (pty) => this.orchestrator.crew.stop(pty),
    typed: (pty) => this.orchestrator.crew.personTyped(pty),
    called: (pty, by) => this.orchestrator.crew.letGo(pty, by),
    holds: (question) => this.orchestrator.crew.waitsFor(question),
    answers: (question) => this.orchestrator.crew.answers(question),
    takeBack: (question) => this.orchestrator.crew.takeBack(question),
    astray: (question, how) => this.orchestrator.crew.astray(question, how),
    reached: (pty, words) => this.orchestrator.crew.connect(pty, words),
    wroteAt: (runId) => this.sessions.wroteAt(runId),
    changed: (pty) => {
      this.emit("working");
      this.orchestrator.watch.nudge(pty);
    },
  });
  private readonly agyQuota = new AgyQuotaWatch(this);
  private readonly routines = new RoutineDesk(this, this.turns, this.tasks, this.messages, (input) =>
    this.orchestrator.proactive.onRoutineQuestion(input),
  );
  readonly orchestrator = new OrchestratorDesk(this, this.workspaces, this.messages, this.tasks, this.routines, this.runs, this.library, this.chats);
  readonly accounts = new AccountsDesk(this, this.runs, {
    lookSessions: () => this.sessions.look(),
    onSwitched: () => this.orchestrator.dropPlannerSession(),
  });
  readonly rambles = new RambleDesk(this, this.orchestrator);
  readonly viewer = new ViewerDesk(this);

  /** The Local AI server started from Settings → Local AI → Run a server. */
  private readonly localServer: LocalServerRunner;

  constructor(options: DeskOptions) {
    super(options);
    this.accountEnvProvider = (row) => this.accounts.envForEngine(row);
    this.activeAccountHomeProvider = (providerId) => this.accounts.activeHomeFor(providerId);
    this.accounts.syncShims();
    this.orchestrator.rambleSummaryProvider = () => ({ count: this.rambles.count(), items: this.rambles.summaries(10) });
    this.orchestrator.ramblesAdapter = this.rambles;
    this.orchestrator.viewer = this.viewer;
    // Each live CLI's exact session, read from its own log, so a close can't lose which one it was.
    this.sessions.start();
    this.swarmWatch.start();
    // What was waiting for its folder when VibeForge last closed waits again.
    this.turns.restore((saved) => this.resumeWait(saved));
    // So do the questions CLIs asked Viby.
    this.orchestrator.begin();
    this.localServer = new LocalServerRunner({
      logFile: path.join(options.dataRoot, "logs", "local-server.log"),
      pidFile: path.join(options.dataRoot, "local-server.pid.json"),
      probe: async (url) => (await probeLocalServer(url, { timeoutMs: 1000 })).reachable,
      onChange: () => this.emit("localServer"),
      onReady: (url) => void this.localServerReady(url),
    });
    // Opened in Local mode with "Start with Local mode" on: the server comes up with VibeForge.
    const settings = this.store.readSettings();
    if (settings.local.server.managed && settings.local.server.withLocalMode && this.wantsLocalServer(settings)) queueMicrotask(() => void this.localServerStart().catch(() => undefined));
    // One a VibeForge that crashed left running is ended either way: it holds its port and the GPU's memory, and nothing can stop it from the window.
    else queueMicrotask(() => void this.localServer.reap().catch(() => undefined));
  }

  /** A task's Execute or a routine's Run now, saved while it waited, with its start again; null once it's gone. */
  private resumeWait(saved: SavedTurn): { start: () => Promise<unknown>; failed: (message: string) => void } | null {
    if (saved.kind === "task") {
      const task = this.store.getTask(saved.id);
      if (!task) return null;
      // A crash after writing Done, or an older version, can leave the previous wait behind.
      // Preserve an explicit re-run queued after completion.
      if (task.status === "done" && Date.parse(task.updatedAt) > Date.parse(saved.since)) return null;
      return {
        start: () => this.tasks.executeTask(saved.id),
        failed: (message) => this.tasks.notifyStartFailed(task, message),
      };
    }
    const routine = this.store.getRoutine(saved.id);
    if (!routine) return null;
    return {
      start: () => this.routines.runRoutineNow(saved.id),
      failed: (message) => this.routines.tell(routine, message, saved.folder),
    };
  }

  override prepareShutdown(reason: CutOff = "quit"): void {
    // The CLIs are about to end, which frees their folders: nothing waiting should start now.
    this.turns.hold();
    // Nor did they close by themselves: what waits for them waits on for the next start, and Viby looks after them again then.
    this.messages.freeze();
    this.orchestrator.watch.close();
    this.sessions.stop();
    this.swarmWatch.stop();
    // The Local AI server VibeForge started ends with it (it holds the GPU's memory).
    void this.localServer.stop();
    super.prepareShutdown(reason);
  }

  /** The runs the last close cut off. The ones Viby keeps watch over are opened again without asking. */
  override async cutOffRuns() {
    const found = await super.cutOffRuns();
    const watched = this.orchestrator.watch.away();
    return found && { ...found, runs: found.runs.map((run) => (watched.includes(run.runId) ? { ...run, watched: true } : run)) };
  }

  /** The sub-agents each live CLI has started, while ZERG MODE is on. */
  swarms(): Swarm[] {
    return this.swarmWatch.list();
  }

  /** One more look at which session each live CLI is in, before a quit ends them. */
  lookForSessions(): Promise<void> {
    return this.sessions.look();
  }

  override close(): Promise<void> {
    this.sessions.stop();
    this.swarmWatch.stop();
    this.routines.close();
    this.turns.close();
    this.messages.close();
    this.orchestrator.close();
    const stopped = this.localServer.stop().then(() => undefined);
    return Promise.all([super.close(), stopped]).then(() => undefined);
  }

  /** A close that couldn't wait: the server is told to end on the way out. */
  disposeLocalServer(): void {
    this.localServer.dispose();
  }

  // ---------------------------------------------------------------- settings

  override saveSettings(patch: Parameters<ServiceCore["saveSettings"]>[0]): Settings {
    const before = this.store.readSettings();
    const next = super.saveSettings(patch);
    const { crew } = this.orchestrator;
    // What a person allowed Viby to answer with, and under which rules.
    const allowed = ({ security, orchestrator, local }: Settings) => JSON.stringify([security.strictOffline, security.protectedPaths, orchestrator.engine, orchestrator.model, local]);
    if (!next.agentTalk.on || next.security.controlSocketPolicy !== "full") crew.reset();
    else if (allowed(next) !== allowed(before)) crew.endAuto();
    // What only the old limit held goes on at once.
    if (next.agentTalk.maxMessages !== before.agentTalk.maxMessages) {
      crew.limitChanged();
      void this.messages.pump();
    }
    if (patch.local || patch.orchestrator) this.followLocalMode(before, next);
    if (patch.orchestrator?.proactiveVoice !== undefined || before.orchestrator.proactiveVoice?.mode !== next.orchestrator.proactiveVoice?.mode) {
      this.orchestrator.proactive.onSettingsChanged(before.orchestrator.proactiveVoice, next.orchestrator.proactiveVoice);
    }
    return next;
  }

  /** Local mode wants the server: Local AI on, and in Local mode or with Viby planning on Local. */
  private wantsLocalServer(settings: Settings): boolean {
    return localServerWanted(settings.local, settings.orchestrator.engine === LOCAL_ENGINE_ID);
  }

  /** "Start with Local mode": the server comes up as Local mode turns on, and goes as it turns off. */
  private followLocalMode(before: Settings, after: Settings): void {
    // Switched to a server that is already running (or elsewhere): the one VibeForge started goes.
    if (before.local.server.managed && !after.local.server.managed) {
      void this.localServer.stop();
      return;
    }
    if (!after.local.server.managed || !after.local.server.withLocalMode) return;
    const wanted = this.wantsLocalServer(after);
    if (wanted === this.wantsLocalServer(before)) return;
    if (wanted) void this.localServerStart().catch(() => undefined);
    else void this.localServer.stop();
  }

  // ---------------------------------------------------------------- the Local AI server VibeForge runs

  /** What could be started here, looked up at most every few seconds: the card asks again with every line a running server prints. */
  private localServerFound: { at: number; found: LocalServerView["found"]; programs: LocalServerView["programs"] } | null = null;

  private localServerLookup(): Pick<LocalServerView, "found" | "programs"> {
    const kept = this.localServerFound;
    if (kept && Date.now() - kept.at < LOCAL_SERVER_LOOKUP_MS) return kept;
    const resolve = this.options.host.resolveBin;
    this.localServerFound = {
      at: Date.now(),
      found: {
        llamacpp: Boolean(resolve("llama-server")),
        ollama: Boolean(resolve("ollama")),
        lmstudio: Boolean(resolve("lms") ?? resolve(path.join(this.home, ".lmstudio", "bin", "lms"))),
      },
      programs: listLlamaServerPrograms(this.home),
    };
    return this.localServerFound;
  }

  localServerView(): LocalServerView {
    const local = this.store.readSettings().local;
    const worked = localServerPlan(local.server, local.url, this.options.host.resolveBin, this.home);
    const { found, programs } = this.localServerLookup();
    return { state: this.localServer.view(), plan: worked.plan, problem: worked.problem, found, programs };
  }

  async localServerStart(): Promise<LocalServerView> {
    // A program installed since the card last looked is found by pressing Start.
    this.localServerFound = null;
    const local = this.store.readSettings().local;
    const worked = localServerPlan(local.server, local.url, this.options.host.resolveBin, this.home);
    if (worked.plan) await this.localServer.start(worked.plan);
    else this.localServer.refuse(worked.problem);
    return this.localServerView();
  }

  async localServerStop(): Promise<LocalServerView> {
    await this.localServer.stop();
    return this.localServerView();
  }

  /** It answers: Local AI points at it, and its models are listed in the pickers. */
  private async localServerReady(url: string): Promise<void> {
    const local = this.store.readSettings().local;
    if (normalizeLocalUrl(local.url) !== url || !local.enabled) this.saveSettings({ local: { enabled: true, url } });
    const probe = await probeLocalServer(url).catch(() => null);
    if (!probe?.reachable) return;
    const current = this.store.readSettings().local;
    const ids = probe.models.map((m) => m.id);
    // A model picked that this server doesn't have: its first one, so Local mode can start at once.
    if (ids.length && (!current.model || !ids.includes(current.model))) this.saveSettings({ local: { model: probe.models.find((m) => m.loaded)?.id ?? ids[0] } });
    if (this.recordLocalProbe(probe)) this.emit("orchestrator");
    this.emit("settings");
  }

  // ---------------------------------------------------------------- library

  listAgents(): Agent[] {
    return this.library.listAgents();
  }

  getAgent(id: string): Agent | null {
    return this.library.getAgent(id);
  }

  saveAgent(input: AgentInput): Agent {
    return this.library.saveAgent(input);
  }

  deleteAgent(id: string): Promise<Deleted> {
    return this.library.deleteAgent(id);
  }

  readMemory(agentId: string): string {
    return this.library.readMemory(agentId);
  }

  writeMemory(agentId: string, text: string): void {
    this.library.writeMemory(agentId, text);
  }

  rememberFromPty(input: { fromPty: string | null; text: string }): RememberResult {
    return this.library.rememberFromPty(input);
  }

  listProposals(agentId: string): MemoryProposal[] {
    return this.library.listProposals(agentId);
  }

  proposalCounts(): Record<string, number> {
    return this.library.proposalCounts();
  }

  keepProposals(agentId: string, ids: readonly string[]): { lines: string[] } {
    return this.library.keepProposals(agentId, ids);
  }

  dropProposals(agentId: string, ids: readonly string[]): Deleted {
    return this.library.dropProposals(agentId, ids);
  }

  listSkills(): Skill[] {
    return this.library.listSkills();
  }

  /** The agent, skill, routine and task files the lists left out because they couldn't be read. */
  unreadableItems(): UnreadableItem[] {
    return this.store.unreadableItems();
  }

  saveSkill(input: SkillInput): Skill {
    return this.library.saveSkill(input);
  }

  deleteSkill(id: string): Deleted {
    return this.library.deleteSkill(id);
  }

  setSkillAgents(skillId: string, agentIds: string[]): void {
    this.library.setSkillAgents(skillId, agentIds);
  }

  discoverExternalSkills() {
    return this.library.discoverExternalSkills();
  }

  importExternalSkill(filePath: string): Skill {
    return this.library.importExternalSkill(filePath);
  }

  exportSkillToFolder(skillId: string, targetRootDir: string): { path: string } {
    return this.library.exportSkillToFolder(skillId, targetRootDir);
  }

  // ---------------------------------------------------------------- workspaces

  listWorkspaces(): WorkspaceFile {
    return this.workspaces.listWorkspaces();
  }

  summarizeWorkspaces(): Promise<Record<string, WorkspaceSummary>> {
    return this.workspaces.summarizeWorkspaces();
  }

  addWorkspace(folder: string, categoryId?: string | null): WorkspaceFile {
    return this.workspaces.addWorkspace(folder, categoryId);
  }

  removeWorkspace(id: string): Promise<Deleted> {
    return this.workspaces.removeWorkspace(id);
  }

  selectWorkspace(id: string): void {
    this.workspaces.selectWorkspace(id);
  }

  moveWorkspace(id: string, toIndex: number): WorkspaceFile {
    return this.workspaces.moveWorkspace(id, toIndex);
  }

  updateWorkspace(id: string, patch: WorkspacePatch): WorkspaceFile {
    return this.workspaces.updateWorkspace(id, patch);
  }

  addCategory(name: string): { file: WorkspaceFile; category: WorkspaceCategory } {
    return this.workspaces.addCategory(name);
  }

  renameCategory(id: string, name: string): WorkspaceFile {
    return this.workspaces.renameCategory(id, name);
  }

  moveCategory(id: string, toIndex: number): WorkspaceFile {
    return this.workspaces.moveCategory(id, toIndex);
  }

  deleteCategory(id: string): Deleted {
    return this.workspaces.deleteCategory(id);
  }

  setWorkspaceCategory(workspaceIds: string[], categoryId: string, on: boolean): WorkspaceFile {
    return this.workspaces.setWorkspaceCategory(workspaceIds, categoryId, on);
  }

  /** A folder as a workspace of its own, without making it the one Code shows (a workspace another machine synced here). */
  addWorkspaceQuietly(folder: string, name: string): string {
    return this.workspaces.addQuietly(folder, name);
  }

  listBranches(id: string): Promise<BranchList> {
    return this.workspaces.listBranches(id);
  }

  openBranch(id: string, branch: string): Promise<WorkspaceFile> {
    return this.workspaces.openBranch(id, branch);
  }

  workspacePlaybook(id: string): PlaybookService[] {
    return this.workspaces.playbook(id);
  }

  runWorkspaceService(
    id: string,
    opts: { id?: string; name: string; command: string; cwd?: string; url?: string } & TermSize,
  ): Promise<{ ptyId: string }> {
    return this.workspaces.runService(id, opts);
  }

  getLayout(workspaceId: string): LayoutNode | null {
    return this.workspaces.getLayout(workspaceId);
  }

  saveLayout(workspaceId: string, layout: LayoutNode | null): void {
    this.workspaces.saveLayout(workspaceId, layout);
  }

  startShell(opts: { workspaceId?: string; cwd?: string; command?: string; paneId?: string; continueRun?: string } & TermSize): Promise<{ ptyId: string; reopenFailed?: string }> {
    return this.workspaces.startShell(opts);
  }

  startCommand(opts: { command: string; title: string; cwd: string } & TermSize): Promise<{ ptyId: string }> {
    return this.workspaces.startCommand(opts);
  }

  reopenInShell(ptyId: string, runId: string): Promise<void> {
    return this.workspaces.reopenInShell(ptyId, runId);
  }

  startEngine(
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
  ): Promise<Launched> {
    return this.workspaces.startEngine(opts);
  }

  async startInCopy(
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
  ): Promise<Launched & { workspaceId: string; copyId: string; branch: string }> {
    await this.settled;
    const workspace = this.workspaceById(opts.workspaceId);
    if (!workspace) throw new Error("Open a workspace first.");
    if (!isDirectory(workspace.path)) throw new Error(`The workspace folder is gone: ${workspace.path}`);
    const agent = opts.agentId ? this.store.getAgent(opts.agentId) : null;
    if (opts.agentId && !agent) throw new Error("That agent no longer exists.");
    if (agent && !cwdAllowed(workspace.path, agent.places)) throw new Error(`${agent.name} is not allowed in ${workspace.name}.`);
    // Validate launch options before creating a worktree so bad input leaves no orphan copy behind.
    const explicitOverride = Boolean(agent && opts.engineId && opts.engineId !== agent.engine);
    const chosenEngineId = opts.engineId || agent?.engine || "";
    const target = this.resolveLaunchTarget({ engineId: chosenEngineId, fromAgent: Boolean(agent && !explicitOverride), model: opts.model });
    const engine = this.requireEngine(target.engineId, { model: target.model });
    const resolvedAgy = resolveAgyOrchestratorLaunch(engine.row, {
      explicit: opts.agyOrchestrator,
      agentOrch: agent?.agyOrchestrator,
      model: target.model,
      effort: opts.effort,
    });
    const check = validateLaunchConfig(engine.row, {
      model: target.model,
      effort: opts.effort,
      cliMode: opts.cliMode,
      agyOrchestrator: resolvedAgy.agyOrchestrator,
    });
    if (!check.ok) throw new Error(check.reason);
    if (!(await isGitRepo(workspace.path).catch(() => false)) || !(await hasCommit(workspace.path))) {
      throw new Error("A review copy needs a git repository with at least one commit.");
    }
    const copy = await this.orchestrator.makeCopy({
      turnId: "",
      stepId: "",
      engineId: target.engineId,
      prompt: opts.prompt?.trim() ?? "",
      branch: opts.branch?.trim() || agent?.name || target.engineId || "agent",
      workspace,
    });
    const launched = await this.workspaces.startEngine({
      workspaceId: copy.openedWorkspaceId,
      engineId: opts.engineId ?? "",
      agentId: opts.agentId,
      copyOf: { path: copy.path, of: workspace.path },
      prompt: opts.prompt,
      setupCommand: copy.setupCommand,
      setupNotes: copy.setupNotes,
      model: opts.model,
      effort: opts.effort,
      cliMode: opts.cliMode,
      agyOrchestrator: opts.agyOrchestrator,
      swarm: opts.swarm,
      orchestrated: true,
      cols: opts.cols,
      rows: opts.rows,
    });
    return { ...launched, workspaceId: copy.openedWorkspaceId, copyId: copy.id, branch: copy.branch };
  }

  // ---------------------------------------------------------------- the Orchestrator

  orchestratorCallState() {
    return this.orchestrator.callState();
  }

  orchestratorView(): OrchestratorView {
    return this.orchestrator.view();
  }

  orchestratorAsk(text: string, looking?: Looking | null, images?: string[]): Promise<void> {
    return this.orchestrator.ask(text, looking, images);
  }

  orchestratorImageData(name: string): string | null {
    return this.orchestrator.imageData(name);
  }

  orchestratorLooking(looking: Looking | null): void {
    this.orchestrator.looking = looking;
  }

  /**
   * A call is on (`heard` takes what Viby says by itself: a note about a CLI, an answer read out),
   * or over (null). While one is on, the window follows what Viby starts and tells.
   */
  orchestratorCall(heard: ((word: VibyWord) => void) | null): void {
    this.orchestrator.onCall = heard;
  }

  /** Receives completed top-level `"say"` strings mid-stream so active voice calls can pre-synthesize Piper audio. */
  orchestratorEarlySay(listener: ((say: string) => void) | null): void {
    this.orchestrator.onEarlySay = listener;
  }

  /** Registers a privacy-safe numeric-only voice metrics provider for VibyDiagnostics. */
  orchestratorVoiceMetrics(provider: (() => import("./service/orchestrator-diagnostics.js").VibyVoiceMetrics | null) | null): void {
    this.orchestrator.voiceMetricsProvider = provider;
  }

  orchestratorModels(engineId: string): Promise<string[]> {
    return this.orchestrator.listModels(engineId);
  }

  // ---------------------------------------------------------------- ramblevibes

  listRambles(): RambleItem[] {
    return this.rambles.list();
  }

  rambleMeta(canHear: boolean): Promise<RambleMeta> {
    return this.rambles.meta(canHear);
  }

  distillRamble(input: RambleDistillInput): Promise<{ items: RambleItem[]; duplicate?: boolean }> {
    return this.rambles.distill(input);
  }

  updateRamble(id: string, patch: RambleItemPatch): RambleItem {
    return this.rambles.update(id, patch);
  }

  deleteRamble(id: string): Deleted {
    return this.rambles.remove(id);
  }

  clearRambles(): Deleted {
    return this.rambles.clear();
  }

  sendRambleToViby(id: string): { text: string; deleted: Deleted } {
    return this.rambles.sendToViby(id);
  }

  async localStatus(url?: string): Promise<LocalRuntimeStatus> {
    const local = this.store.readSettings().local;
    const rows = this.store.readEngineRows();
    const status = await detectLocalRuntimes({ url: url ?? local.url }, rows, this.options.host.resolveBin);
    let changed = false;
    for (const srv of status.servers) if (srv.reachable && this.recordLocalProbe(srv)) changed = true;
    if (status.configured?.reachable && this.recordLocalProbe(status.configured)) changed = true;
    if (changed) this.emit("orchestrator");
    return status;
  }

  async localProbe(url: string): Promise<LocalServerProbe> {
    const probe = await probeLocalServer(url);
    if (probe.reachable && this.recordLocalProbe(probe)) this.emit("orchestrator");
    return probe;
  }

  orchestratorStopThinking(silent = false): void {
    this.orchestrator.stopThinking(silent);
  }

  orchestratorStopCommand(id: string): boolean {
    return this.orchestrator.stopCommand(id);
  }

  orchestratorSteer(text: string): boolean {
    return this.orchestrator.steer(text);
  }

  orchestratorDrainFollowUps(): string[] {
    return this.orchestrator.drainUnconsumedSteer();
  }

  /** Stops Viby thinking and halts any running plan (used by Double-Esc and the floating Stop pill). */
  orchestratorAbortRun(): void {
    this.orchestrator.halt();
  }

  orchestratorQuickShow(target: string, rawSaid: string, sayText: (label: string) => string): Promise<string | null> {
    return this.orchestrator.quickShow(target, rawSaid, sayText);
  }

  orchestratorQuickAct(
    text: string,
    looking?: Looking | null,
    words?: Parameters<OrchestratorDesk["quickAct"]>[2],
  ): Promise<{ handled: boolean; reply?: string }> {
    return this.orchestrator.quickAct(text, looking, words);
  }

  orchestratorClear(): void {
    this.orchestrator.clear();
  }

  orchestratorSelectThread(id: string): void {
    this.orchestrator.selectThread(id);
  }

  orchestratorRenameThread(id: string, title: string): void {
    this.orchestrator.renameThread(id, title);
  }

  orchestratorDeleteThread(id: string): Deleted {
    return this.orchestrator.deleteThread(id);
  }

  orchestratorReadMemory(): string {
    return this.orchestrator.readMemory();
  }

  orchestratorWriteMemory(text: string): void {
    this.orchestrator.writeMemory(text);
  }

  orchestratorRun(turnId: string): Promise<void> {
    return this.orchestrator.run(turnId);
  }

  orchestratorCancel(turnId: string): void {
    this.orchestrator.cancel(turnId);
  }

  orchestratorEditStep(turnId: string, stepId: string, patch: StepPatch): void {
    this.orchestrator.editStep(turnId, stepId, patch);
  }

  orchestratorRemoveStep(turnId: string, stepId: string): void {
    this.orchestrator.removeStep(turnId, stepId);
  }

  orchestratorCopyDiff(copyId: string): Promise<CopyReview> {
    return this.orchestrator.copyDiff(copyId);
  }

  orchestratorApplyCopy(copyId: string, skip?: readonly string[]): Promise<ApplyResult> {
    return this.orchestrator.applyCopy(copyId, skip);
  }

  orchestratorDiscardCopy(copyId: string): Promise<Deleted> {
    return this.orchestrator.discardCopy(copyId);
  }

  // ---------------------------------------------------------------- routines

  listRoutines(): RoutineView[] {
    return this.routines.listRoutines();
  }

  previewSchedule(schedule: Schedule): SchedulePreview {
    return this.routines.previewSchedule(schedule);
  }

  saveRoutine(input: RoutineInput): Routine {
    return this.routines.saveRoutine(input);
  }

  deleteRoutine(id: string): Promise<Deleted> {
    return this.routines.deleteRoutine(id);
  }

  routineCopyDiff(id: string): Promise<CopyReview> {
    return this.routines.copyDiff(id);
  }

  applyRoutineCopy(id: string, skip?: readonly string[]): Promise<ApplyResult> {
    return this.routines.applyCopy(id, skip);
  }

  discardRoutineCopy(id: string): Promise<Deleted> {
    return this.routines.discardCopy(id);
  }

  setRoutineEnabled(id: string, enabled: boolean): Routine {
    return this.routines.setRoutineEnabled(id, enabled);
  }

  runRoutineNow(id: string, size: TermSize = {}, now = false): Promise<Launched | Queued> {
    return this.routines.runRoutineNow(id, size, now);
  }

  cancelRoutineWait(id: string): void {
    this.routines.cancelWait(id);
  }

  tick(now: Date = this.now()): Promise<Array<{ routineId: string; decision: TickDecision; error?: string }>> {
    return this.routines.tick(now);
  }

  // ---------------------------------------------------------------- tasks

  listTasks(): TaskView[] {
    return this.tasks.listTasks();
  }

  saveTask(input: TaskInput): TaskView {
    return this.tasks.saveTask(input);
  }

  deleteTask(id: string): Promise<Deleted> {
    return this.tasks.deleteTask(id);
  }

  async executeTask(id: string, size: TermSize = {}, now = false): Promise<Launched | Queued> {
    const launched = await this.tasks.executeTask(id, size, false, now);
    // A handed-out task started from the board still reports to the CLI that handed it out.
    if ("ptyId" in launched) this.messages.adoptStarted(id, launched.ptyId);
    return launched;
  }

  continueTask(id: string, size: TermSize = {}, followUp: string | null = null): Promise<Launched> {
    return this.tasks.continueTask(id, size, followUp);
  }

  cancelTaskWait(id: string): TaskView {
    return this.tasks.cancelWait(id);
  }

  handOff(runId: string, agentId: string): TaskView {
    return this.tasks.handOff(runId, agentId);
  }

  /** Start whatever is waiting for a folder that has come free (also every few seconds on its own). */
  checkWaiting(): Promise<void> {
    return this.turns.check();
  }

  /** The live sessions for the window, each with who else is in its folder. */
  liveForView(): LiveSession[] {
    const sessions = this.turns.withNeighbours();
    const more = this.messages.forWindow(sessions.map((session) => session.ptyId));
    return sessions.map((session) => ({ ...session, ...more.get(session.ptyId) }));
  }

  // ---------------------------------------------------------------- agents talking

  /** The coding CLIs `vibeforge tell` can reach, and the agents `vibeforge task` can hand to. */
  whoIsHere(fromPty: string | null): WhoResult {
    return this.messages.who(fromPty);
  }

  tell(input: TellInput): Promise<TellResult> {
    // Unless a CLI goes by that name.
    const toViby = input.to.trim().toLowerCase() === VIBY && !this.messages.list().some((cli) => cli.handle === VIBY);
    return toViby ? this.orchestrator.crew.told(input) : this.messages.tell(input);
  }

  handTask(input: { fromPty: string | null; agent: string; text: string; title?: string; start?: boolean; wait?: boolean; timeoutMs?: number; gone?: AbortSignal }): Promise<TaskResult> {
    return this.messages.handTask(input).then((result) => {
      if (input.fromPty && result.ok) {
        const talk = this.messages.talkFor(input.fromPty);
        const session = this.live.get(input.fromPty);
        if (talk && (talk.held || talk.toStart.length)) {
          this.orchestrator.proactive.onTalkChanged({
            ptyId: input.fromPty,
            workspaceId: session?.workspaceId ?? null,
            agentId: session?.agentId ?? null,
            held: talk.held,
            toStart: talk.toStart,
          });
        }
      }
      return result;
    });
  }

  /** Start on a terminal's title bar: the tasks it handed out that wait for a person. */
  startHeldTasks(ptyId: string, taskIds: readonly string[] | null = null): Promise<{ started: number; failed: string[] }> {
    return this.messages.startHeld(ptyId, taskIds);
  }

  /** `vibeforge apply <task>` from the CLI that handed the task out, when Settings allows it. */
  applyHandedTask(input: { fromPty: string | null; task: string }) {
    return this.messages.applyHanded(input);
  }

  /** Send to…: one pane's last answer, selection or changes, or review notes, as a draft in another pane. */
  sendDraft(input: { fromPty: string | null; toPty: string; what: "reply" | "selection" | "changes" | "notes"; selection?: string }): Promise<{ sent: boolean }> {
    return this.messages.sendDraft(input);
  }

  startReview(authorPty: string, reviewerPty: string): Promise<{ changes: boolean }> {
    return this.messages.startReview(authorPty, reviewerPty);
  }

  stopTalk(ptyId: string): void {
    this.messages.stop(ptyId);
  }

  /** `vibeforge inbox`: a CLI reads what waits for it, sees what became of its own messages, changes or takes back one that waits. */
  inboxCommand(input: InboxCommand) {
    return this.messages.inboxCommand(input);
  }

  /** How many messages wait for this CLI that it can read with `vibeforge inbox`. */
  unreadMessages(ptyId: string): number {
    return this.messages.unread(ptyId);
  }

  /** Runs a close cut off were picked back up, or let go: messages for the ones let go have nowhere to go. */
  override settleCutOff(runIds: readonly string[]): void {
    super.settleCutOff(runIds);
    // One that is being reopened in a shell is on its way back: its new run only begins once its CLI is up.
    const coming = new Set(this.shellContinues.values());
    this.messages.letGo(runIds.filter((id) => !coming.has(id)));
  }

  /** A person lets a waiting message go in now (see MessageDesk.sendNow). */
  sendMessageNow(id: string, at?: number): void {
    this.messages.sendNow(id, at);
  }

  /** A person takes a waiting message back. */
  withdrawMessage(id: string): void {
    this.messages.withdraw(id);
  }

  /** A person typed into a terminal (not a message from another CLI). */
  onHumanInput(ptyId: string, data: string): void {
    this.paneInput(ptyId, data, "person");
  }

  /** Terminals something was typed in, from this window, the phone, Viby or another CLI. */
  private readonly usedShells = new Set<string>();

  /**
   * End a shell something else takes the place of in its pane, but only an unused one: nothing was
   * typed in it from anywhere, and nothing runs in it now. False when it goes on.
   */
  async endUnusedShell(ptyId: string): Promise<boolean> {
    const session = this.live.get(ptyId);
    if (!session) return true;
    const unused = () => session.kind === "shell" && !this.live.get(ptyId)?.runId && !this.usedShells.has(ptyId);
    if (!unused() || !this.options.host.foreground) return false;
    const seen = await this.options.host.foreground(ptyId).catch(() => ({ known: false, argv: null }));
    // Asked again: someone may have typed there meanwhile.
    if (!seen.known || seen.argv?.length || !unused()) return false;
    await this.killPty(ptyId);
    return true;
  }

  /** Every write into a pane: a person's counts start again; a routine hears it was answered. */
  override paneInput(ptyId: string, data: string, from: PaneInputFrom): void {
    this.messages.touched(ptyId);
    if (from === "person") this.messages.onHumanInput(ptyId, data);
    this.routines.onPaneInput(ptyId, data);
    this.tasks.onPaneInput(ptyId);
    if (typedIn(data)) this.usedShells.add(ptyId);
  }

  override personTyping(ptyId: string): boolean {
    return this.messages.personTyping(ptyId);
  }

  override expectsReply(ptyId: string): boolean {
    return this.messages.expectsReport(ptyId);
  }

  /** Delivers waiting messages and reads answers now (also every second while any are in flight). */
  async pumpMessages(): Promise<void> {
    await this.messages.pump();
    const sessions = this.listLive();
    if (!sessions.length) return;
    const states = this.messages.forWindow(sessions.map((session) => session.ptyId));
    for (const session of sessions) {
      const talk = states.get(session.ptyId)?.talk;
      if (!talk) continue;
      if (talk.held || talk.toStart.length) {
        this.orchestrator.proactive.onTalkChanged({
          ptyId: session.ptyId,
          workspaceId: session.workspaceId,
          agentId: session.agentId,
          held: talk.held,
          toStart: talk.toStart,
        });
      }
    }
  }

  /** The coding CLIs in a folder right now, for "also in this folder". */
  writersIn(folder: string): Promise<Writer[]> {
    return this.turns.writers(folder);
  }

  stopTask(id: string): Promise<TaskView> {
    return this.tasks.stopTask(id);
  }

  setTaskStatus(id: string, status: TaskStatus): TaskView {
    return this.tasks.setTaskStatus(id, status);
  }

  setTaskQueuedOnDeps(id: string, on: boolean, size: TermSize = {}): Promise<TaskView | Launched | Queued> {
    return this.tasks.setQueuedOnDeps(id, on, size);
  }

  toggleTaskChecklistItem(id: string, itemId: string, done: boolean): TaskView {
    return this.tasks.toggleChecklistItem(id, itemId, done);
  }

  clearDoneTasks(): Promise<Deleted> {
    return this.tasks.clearDoneTasks();
  }

  taskSay(id: string, text: string): Promise<TaskSaid> {
    return this.tasks.say(id, text);
  }

  taskAnswer(id: string): Promise<TaskAnswer | null> {
    return this.tasks.answer(id);
  }

  taskCopyDiff(id: string): Promise<CopyReview> {
    return this.tasks.copyDiff(id);
  }

  applyTaskCopy(id: string, skip?: readonly string[]): Promise<ApplyResult> {
    return this.tasks.applyCopy(id, skip);
  }

  discardTaskCopy(id: string): Promise<Deleted> {
    return this.tasks.discardCopy(id);
  }

  // ---------------------------------------------------------------- chats

  listChats(filter: { agentId?: string | null } = {}): ChatView[] {
    return this.chats.listChats(filter);
  }

  createChat(input: {
    agentId?: string | null;
    engine?: string;
    prompt?: string;
    model?: string;
    effort?: string;
    cliMode?: string;
    agyOrchestrator?: AgyOrchestratorConfig | null;
  }): ChatView {
    return this.chats.createChat(input);
  }

  renameChat(id: string, title: string): ChatView {
    return this.chats.renameChat(id, title);
  }

  setChatEngine(id: string, engineId: string): ChatView {
    return this.chats.setChatEngine(id, engineId);
  }

  setChatLaunchOptions(
    id: string,
    options:
      | AgyOrchestratorConfig
      | { model?: string | null; effort?: string | null; cliMode?: string | null; agyOrchestrator?: AgyOrchestratorConfig | null }
      | null,
  ): ChatView {
    return this.chats.setChatLaunchOptions(id, options);
  }

  deleteChat(id: string): Promise<Deleted> {
    return this.chats.deleteChat(id);
  }

  async sendChat(id: string, text: string, size: TermSize = {}): Promise<SendResult> {
    // Typed into a live session, it reports itself as a person's input (ChatDesk.sendChat).
    return this.chats.sendChat(id, text, size);
  }

  /** Start an agent in a Code pane in a workspace it is allowed to use, with its brief and full Code features. */
  async launchAgent(workspaceId: string, agentId: string, prompt: string | null, size: TermSize = {}): Promise<SendResult> {
    await this.settled;
    const workspace = this.workspaceById(workspaceId);
    if (!workspace) throw new Error("That workspace is gone.");
    if (!isDirectory(workspace.path)) throw new Error(`The workspace folder is gone: ${workspace.path}`);
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new Error("That agent no longer exists.");
    if (!cwdAllowed(workspace.path, agent.places)) throw new Error(`${agent.name} is not allowed in ${workspace.name}.`);
    const cwd = path.resolve(workspace.path);
    const already = this.listLive().find((session) => {
      if (session.agentId !== agent.id) return false;
      return session.workspaceId === workspace.id || path.resolve(session.cwd) === cwd;
    });
    if (already) throw new Error(`${agent.name} is already running in ${workspace.name}.`);
    const launched = await this.workspaces.startEngine({
      workspaceId,
      engineId: "",
      agentId,
      prompt: prompt?.trim() ?? "",
      orchestrated: true,
      ...size,
    });
    return { chatId: "", runId: launched.runId, ptyId: launched.ptyId, started: true, note: null };
  }

  continueChat(id: string, size: TermSize = {}): Promise<SendResult> {
    return this.chats.continueChat(id, size);
  }

  stopChat(id: string): Promise<void> {
    return this.chats.stopChat(id);
  }

  // ---------------------------------------------------------------- runs

  listRuns(query: RunQuery = {}): RunView[] {
    return this.runs.listRuns(query);
  }

  /** One run's index row, without reading its transcript or patch. */
  findRun(id: string): RunView | null {
    const run = this.store.getRun(id);
    return run ? this.view(run) : null;
  }

  inbox(now: Date = this.now()): RunView[] {
    return this.runs.inbox(now);
  }

  getRun(id: string): RunBundle {
    return this.runs.getRun(id);
  }

  loadRun(id: string): Promise<RunBundle> {
    return this.runs.loadRun(id);
  }

  markRunOpened(id: string, opened = true): void {
    this.runs.markRunOpened(id, opened);
  }

  markAllOpened(): void {
    this.runs.markAllOpened();
  }

  continueRun(id: string, size: TermSize = {}, followUp: string | null = null): Promise<Launched & { chatId: string | null; taskId: string | null }> {
    return this.runs.continueRun(id, size, followUp);
  }

  runDiff(id: string, source: "saved" | "now" | "own" = "saved"): Promise<string> {
    return this.runs.runDiff(id, source);
  }

  runMarkdown(id: string): Promise<string> {
    return this.runs.runMarkdown(id);
  }

  previewRunRestore(id: string): Promise<RunRestorePreview> {
    return this.runs.previewRestore(id);
  }

  restoreRun(id: string, picks: readonly RestorePick[]): Promise<RunRestoreResult> {
    return this.runs.restoreRun(id, picks);
  }

  override undoRunRestore(token: string): Promise<RunRestoreUndoResult> {
    return super.undoRunRestore(token);
  }

  searchRuns(text: string, limit?: number): RunHit[] {
    return this.runs.searchRuns(text, limit);
  }

  maintainRuns(): Promise<RunUpkeep> {
    return this.runs.maintainRuns();
  }

  storageSummary(): StorageSummary {
    return this.runs.storageSummary();
  }

  // ---------------------------------------------------------------- viewer

  presentInViewer(input: PresentViewerInput): PresentViewerResult {
    return this.viewer.present(input);
  }

  viewerRecent(workspaceId?: string, limit?: number): Promise<ViewerArtifact[]> {
    return this.viewer.listRecent(workspaceId, limit);
  }

  viewerContext(targetPath: string, workspaceId?: string): Promise<ViewerContextData> {
    return this.viewer.contextForFile(targetPath, workspaceId);
  }

  reportViewerState(state: Partial<ViewerStateSnapshot>): ViewerStateSnapshot {
    return this.viewer.reportState(state);
  }

  // ---------------------------------------------------------------- shell runs

  override onPtyProgram(ptyId: string, argv: string[] | null, cwd: string | null = null): void {
    this.shellRuns.onPtyProgram(ptyId, argv, cwd);
    this.messages.noticed(ptyId);
    this.orchestrator.crew.recheck(ptyId);
  }

  onPtyActivity(ptyId: string, working: boolean): void {
    this.shellRuns.onPtyActivity(ptyId, working);
    this.messages.noticed(ptyId);
    this.orchestrator.onActivity(ptyId, working);
    void this.tasks.look(ptyId);
    if (!working) {
      void this.messages.pump();
      void this.agyQuota.quiet(ptyId);
    }
  }

  /** What the program in a terminal says about itself changed (OSC 7501); null once it says nothing any more. */
  onPtyStatus(ptyId: string, status: ProgramStatus | null): void {
    const session = this.live.get(ptyId);
    if (!session) return;
    if (status?.state !== session.status?.state) this.messages.stateChanged(ptyId);
    session.status = status;
    this.messages.noticed(ptyId);
    this.emit("live");
  }

  /** Gemini's limits as last shown by Antigravity's own `/usage` in a VibeForge terminal, or null. */
  antigravityQuota(): AgyQuota | null {
    return this.agyQuota.latest();
  }

  // ---------------------------------------------------------------- accounts

  listAccounts(): ProviderAccountsView[] {
    return this.accounts.list();
  }

  addAccount(input: AddAccountInput): AccountView {
    return this.accounts.add(input);
  }

  useAccount(provider: AccountProviderId, accountId: string): Promise<SwitchAccountResult> {
    return this.accounts.use(provider, accountId);
  }

  renameAccount(provider: AccountProviderId, accountId: string, label: string): AccountView {
    return this.accounts.rename(provider, accountId, label);
  }

  removeAccount(provider: AccountProviderId, accountId: string): void {
    this.accounts.remove(provider, accountId);
  }

  loginAccount(provider: AccountProviderId, accountId: string, size?: TermSize): Promise<AccountLoginLaunch> {
    return this.accounts.startLogin(provider, accountId, size);
  }

  handoffAccountPane(ptyId: string): Promise<{ switched: boolean; ptyId?: string }> {
    return this.accounts.handoffPane(ptyId);
  }

  activeAccountEnv(): Record<string, string | null> {
    return this.accounts.activeEnv();
  }

  activeAccountId(provider: AccountProviderId): string {
    return this.accounts.activeAccountId(provider);
  }

  override async onPtyExit(ptyId: string, exitCode: number | null, signal: number | null, error: string | null = null): Promise<void> {
    this.usedShells.delete(ptyId);
    const session = this.live.get(ptyId);
    this.orchestrator.crew.disconnect(ptyId);
    this.accounts.handlePtyExit(ptyId);
    await super.onPtyExit(ptyId, exitCode, signal, error);
    // After the run is written, so what it changed is known.
    if (!this.closed) this.orchestrator.onExit(session);
  }
}
