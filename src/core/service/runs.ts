import fs from "node:fs";
import path from "node:path";
import { parseArgsLaunchConfig, type SessionLaunchConfig } from "../../shared/launch-options.js";
import { detectConversationLock } from "../../shared/orchestrator-intel.js";
import { isDirectory } from "../fsx.js";
import { diffSince, leaveOutUntouched } from "../vcs.js";
import { plainPrompt } from "../preamble.js";
import { readRunFiles, RUN_FILES, type RunFiles } from "../runs.js";
import { repairBlankCapture } from "../restore-screen.js";
import { runMarkdown } from "../run-markdown.js";
import { compressRun, folderBytes, hasRunFile, planCleanup, readRunText } from "../run-storage.js";
import { grokHome, museHome, readGrokPrompts, readMusePrompts } from "../session-prompts.js";
import {
  checkRunRestoreAvailability,
  getRunRestoreAvailability,
  previewRunRestore,
  removeRunSnapshots,
  restoreRunFiles,
  sweepRunSnapshots,
  type RestorePick,
  type RunRestorePreview,
  type RunRestoreResult,
} from "../snapshots.js";
import type { RunQuery } from "../store.js";
import type { EngineRow, LayoutNode, RunMeta } from "../types.js";
import { type Launched, REVIEW_ORIGINS, type RunBundle, type RunHit, type RunUpkeep, type RunView, type StorageSummary, type TermSize, TWO_DAYS_MS } from "./types.js";
import { type ServiceCore } from "./core.js";
import type { ChatDesk } from "./chats.js";
import type { TaskDesk } from "./tasks.js";

function readSavedLaunchConfig(row: EngineRow | undefined, argv: readonly string[]): SessionLaunchConfig {
  return parseArgsLaunchConfig(row, argv);
}

function readConversationLock(screen: string): string | null {
  return detectConversationLock(screen);
}

function findMatchingLayoutPaneId(
  layout: LayoutNode | null,
  run: Pick<RunMeta, "engine" | "agentId">,
  model: string | undefined,
  effort: string | undefined,
  takenPaneIds: ReadonlySet<string>,
): string | null {
  if (!layout) return null;
  const panes: Array<Extract<LayoutNode, { kind: "pane" }>> = [];
  const walk = (node: LayoutNode) => {
    if (node.kind === "pane") panes.push(node);
    else {
      walk(node.a);
      walk(node.b);
    }
  };
  walk(layout);
  const candidates = panes.filter(
    (p) =>
      !takenPaneIds.has(p.id) &&
      p.launch.type === "engine" &&
      p.launch.engineId === run.engine &&
      (p.launch.agentId ?? "") === (run.agentId ?? ""),
  );
  if (!candidates.length) return null;
  const exact = candidates.find(
    (p) =>
      p.launch.type === "engine" &&
      (p.launch.model ?? "") === (model ?? "") &&
      (p.launch.effort ?? "") === (effort ?? ""),
  );
  if (exact) return exact.id;
  if (model) {
    const byModel = candidates.find((p) => p.launch.type === "engine" && (p.launch.model ?? "") === model);
    if (byModel) return byModel.id;
  }
  return candidates.length === 1 ? candidates[0].id : candidates[0].id;
}

/**
 * A run folder changed this recently is measured again on every pass: a change within the same
 * tick of the file system's clock would leave its modified time as it was.
 */
const SETTLE_MS = 2000;

/** The run index as the app reads it: lists, the review inbox, one run's files, its diff, and continuing it. */
export class RunDesk {
  constructor(
    private readonly core: ServiceCore,
    private readonly chats: ChatDesk,
    private readonly tasks: TaskDesk,
  ) {}

  /** The tidy-up pass in progress, if any. */
  private upkeep: Promise<RunUpkeep> | null = null;

  /**
   * Each ended run's folder size, kept while the folder holds still: compressing, removing a file
   * or saving the run's meta.json (a write and rename) all move the folder's modified time.
   */
  private readonly sizes = new Map<string, { mtimeMs: number; bytes: number }>();

  listRuns(query: RunQuery = {}): RunView[] {
    return this.core.store.queryRuns(query).map((run) => this.core.view(run));
  }

  inbox(now: Date = this.core.now()): RunView[] {
    // A Code session was watched as it happened; it only waits for review when it changed something.
    return this.listRuns({
      status: ["exited", "stopped", "failed"],
      unopened: true,
      origin: REVIEW_ORIGINS,
      since: new Date(now.getTime() - TWO_DAYS_MS).toISOString(),
    }).filter((run) => run.origin !== "code" || (run.changes !== null && run.changes !== "No changes"));
  }

  getRun(id: string): RunBundle {
    const run = this.core.store.getRun(id);
    if (!run) throw new Error("That run no longer exists.");
    // While live, the UI mounts <LiveTerminal> and never replays scrollback.txt (which can be 2.5 MB).
    const skipScrollback = this.core.ptyByRun.has(run.id) || run.status === "running";
    const files: RunFiles = run.dir && isDirectory(run.dir)
      ? readRunFiles(run.dir, { skipScrollback })
      : { preamble: "", prompts: "", screen: "", scrollback: "", transcript: "", git: "", patchSaved: false };
    return { run: this.core.view(run), files, restore: getRunRestoreAvailability(run, this.core.options.dataRoot, files.git) };
  }

  /** The run plus its screen, transcript and, for a typed Grok or Muse, the prompts it was given. */
  async loadRun(id: string): Promise<RunBundle> {
    const bundle = this.getRun(id);
    let files = bundle.files;
    if (bundle.run.dir && bundle.run.status !== "running") {
      try {
        files = await repairBlankCapture(bundle.run.dir, files);
      } catch {
        /* the stored files still open */
      }
      // A repaired frame is written over the old one, which leaves the folder's time alone.
      this.sizes.delete(bundle.run.id);
    }
    if (!files.preamble.trim() && bundle.run.cwd && (bundle.run.engine === "grok" || bundle.run.engine === "muse")) {
      try {
        const prompts =
          bundle.run.engine === "grok"
            ? readGrokPrompts(grokHome(), bundle.run.cwd, bundle.run.startedAt)
            : readMusePrompts(museHome(), bundle.run.cwd, bundle.run.startedAt);
        if (prompts) files = { ...files, prompts };
      } catch {
        /* the prompt tab explains that none was handed over */
      }
    }
    const restore = await checkRunRestoreAvailability(bundle.run, this.core.options.dataRoot, files.git);
    return { ...bundle, files, restore };
  }

  /** Preview which files from this run can be put back and which will be left alone. */
  async previewRestore(id: string): Promise<RunRestorePreview> {
    await this.core.lateSnapshots;
    const run = this.core.store.getRun(id);
    const others = run ? this.core.store.overlappingRuns(run.startedAt, run.endedAt ?? this.core.now().toISOString()) : [];
    return previewRunRestore(run, this.core.options.dataRoot, others);
  }

  /**
   * Put back exactly the files the person confirmed in the preview (`picks`), where still as the
   * preview found them, keeping an Undo token for those exact files.
   */
  async restoreRun(id: string, picks: readonly RestorePick[]): Promise<RunRestoreResult> {
    await this.core.lateSnapshots;
    const run = this.core.store.getRun(id);
    const others = run ? this.core.store.overlappingRuns(run.startedAt, run.endedAt ?? this.core.now().toISOString()) : [];
    const { result, undoData } = await restoreRunFiles(run, this.core.options.dataRoot, picks, others);
    const undo = undoData ? this.core.keepRestoreForUndo(undoData) : null;
    if (result.restored.length > 0) this.core.emit("workspaces");
    return { ...result, undo };
  }

  markRunOpened(id: string, opened = true): void {
    const run = this.core.store.getRun(id);
    if (!run) return;
    if (opened && (run.openedAt || run.status === "running")) return;
    this.core.store.saveRun({ ...run, openedAt: opened ? this.core.now().toISOString() : null });
    this.core.emit("runs");
  }

  markAllOpened(): void {
    const now = this.core.now().toISOString();
    const unread = this.inbox();
    if (!unread.length) return;
    this.core.store.withRunTransaction(() => {
      for (const run of unread) this.core.store.saveRun({ ...run, openedAt: now });
    });
    this.core.emit("runs");
  }


  /**
   * Start the next attempt of a finished run, in the same place it belongs to. `followUp` is the
   * next instruction, when there is one: it is typed in once a picked-up session is ready.
   */
  async continueRun(id: string, size: TermSize = {}, followUp: string | null = null): Promise<Launched & { chatId: string | null; taskId: string | null }> {
    // Runs left over from a crash are still being recorded; starting now could race them.
    await this.core.settled;
    const run = this.core.store.getRun(id);
    if (!run) throw new Error("That run no longer exists.");
    const livePty = this.core.ptyByRun.get(id);
    // A shell run stays in the map until its recording finishes closing. A follow-up in that
    // window used to come back as delivered and then be dropped. Wait the close out first.
    if (livePty && followUp) await this.waitForShellClose(livePty);
    const still = this.core.ptyByRun.get(id);
    if (still) {
      if (followUp) throw new Error("That session is still closing.");
      return { runId: id, ptyId: still, chatId: run.chatId, taskId: run.taskId };
    }
    // Already picked back up (Continue all and a pane's button, or a second click): that one, not another.
    const again = this.core.continuedLive(id);
    if (again && !followUp) return { ...again, chatId: run.chatId, taskId: run.taskId };
    if (run.chatId && this.core.store.getChat(run.chatId)) {
      const result = followUp ? await this.chats.sendChat(run.chatId, followUp, size) : await this.chats.continueChat(run.chatId, size);
      return { runId: result.runId, ptyId: result.ptyId, chatId: run.chatId, taskId: null };
    }
    if (run.taskId && this.core.store.getTask(run.taskId)) {
      const launched = await this.tasks.continueTask(run.taskId, size, followUp);
      return { ...launched, chatId: null, taskId: run.taskId };
    }
    const row = this.core.store.readEngineRows().find((item) => item.id === run.engine);
    const parsedFromArgv = readSavedLaunchConfig(row, run.argv);
    const savedOpts = run.launchOptions;
    const agent = run.agentId ? this.core.store.getAgent(run.agentId) : null;
    const explicitEngineOverride = Boolean(agent && run.engine !== agent.engine);
    const restoredModel =
      run.localModel ||
      savedOpts?.model ||
      parsedFromArgv.model ||
      (!explicitEngineOverride ? agent?.model : undefined);
    const restoredEffort =
      savedOpts?.effort ||
      parsedFromArgv.effort ||
      (!explicitEngineOverride ? agent?.effort : undefined);
    const restoredCliMode =
      run.cliMode ||
      savedOpts?.cliMode ||
      parsedFromArgv.cliMode ||
      (!explicitEngineOverride ? agent?.cliMode : undefined);
    const restoredAgyOrch =
      run.agyOrchestrator ??
      savedOpts?.agyOrchestrator ??
      parsedFromArgv.agyOrchestrator ??
      (!explicitEngineOverride ? agent?.agyOrchestrator : undefined);

    const target = this.core.resolveLaunchTarget({
      engineId: run.engine,
      fromAgent: Boolean(agent && !explicitEngineOverride),
      model: restoredModel,
    });
    const engine = this.core.requireEngine(target.engineId, { model: target.model });
    const resume = this.core.resumePlan(engine, run, run.cwd);
    const nativeContinue = resume.native;
    const next = followUp || run.prompt || "Continue where the previous attempt stopped.";
    const placeInCode = run.origin === "code" && !run.chatId && !run.taskId && !run.routineId;
    const takenPanes = new Set<string>();
    if (run.workspaceId) {
      for (const liveSess of this.core.live.values()) {
        if (liveSess.workspaceId === run.workspaceId && liveSess.paneId) takenPanes.add(liveSess.paneId);
      }
    }
    const preferredPaneId =
      (run.paneId && !takenPanes.has(run.paneId) ? run.paneId : null) ??
      (placeInCode && run.workspaceId
        ? findMatchingLayoutPaneId(this.core.store.readLayout(run.workspaceId), run, target.model, restoredEffort, takenPanes)
        : null);

    const launchAttempt = (attemptNative: boolean, attemptResumeArgs: string[] | null) => {
      const attemptPrior = attemptNative ? null : this.core.transcriptPath(run);
      return this.core.launch({
        origin: run.origin,
        title: run.title,
        engine,
        cwd: run.cwd,
        prompt: run.prompt,
        promptText: attemptNative ? null : agent ? this.core.preambleFor(agent, next, attemptPrior) : plainPrompt(next, attemptPrior),
        pasteAfter: attemptNative ? followUp : null,
        continueSession: attemptNative,
        resumeArgs: attemptResumeArgs,
        agentId: run.agentId,
        routineId: run.routineId,
        workspaceId: run.workspaceId,
        continuedFrom: run.id,
        paneId: preferredPaneId,
        placeInCode,
        model: target.model,
        effort: restoredEffort,
        cliMode: restoredCliMode,
        agyOrchestrator: restoredAgyOrch,
        ...size,
      });
    };

    let launched = await launchAttempt(nativeContinue, resume.resumeArgs);
    if (nativeContinue && this.core.options.host.screen) {
      const locked = await this.probeEarlyConversationLock(launched.ptyId);
      if (locked) {
        await this.core.stopSessionAndWait(launched.ptyId, 3000);
        // Clear poisoned/colliding resumeArgs on both the original run and the aborted attempt.
        const latestOrig = this.core.store.getRun(run.id);
        if (latestOrig?.resumeArgs?.length) this.core.store.saveRun({ ...latestOrig, resumeArgs: null });
        const aborted = this.core.store.getRun(launched.runId);
        if (aborted) this.core.store.saveRun({ ...aborted, resumeArgs: null, error: `Recovered from locked conversation: ${locked}` });
        launched = await launchAttempt(false, null);
      } else {
        this.watchLateConversationLock(launched.ptyId, run.id, preferredPaneId, launchAttempt);
      }
    }
    return { ...launched, chatId: null, taskId: null };
  }

  private async probeEarlyConversationLock(ptyId: string): Promise<string | null> {
    const readScreen = this.core.options.host.screen;
    if (!readScreen || !this.core.isLive(ptyId)) return null;
    const first = await readScreen(ptyId).catch(() => "");
    return readConversationLock(first);
  }

  private watchLateConversationLock(
    ptyId: string,
    originalRunId: string,
    paneId: string | null,
    relaunchFresh: (attemptNative: boolean, attemptResumeArgs: string[] | null) => Promise<Launched>,
  ): void {
    const delays = [80, 450, 1200, 2500];
    let recovered = false;
    for (const ms of delays) {
      const timer = setTimeout(() => {
        if (recovered || !this.core.isLive(ptyId)) return;
        void this.core.checkConversationLock(ptyId).then(async (locked) => {
          if (!locked || recovered || !this.core.isLive(ptyId)) return;
          recovered = true;
          const activePane = this.core.live.get(ptyId)?.paneId ?? paneId;
          await this.core.stopSessionAndWait(ptyId, 3000);
          const orig = this.core.store.getRun(originalRunId);
          if (orig?.resumeArgs?.length) this.core.store.saveRun({ ...orig, resumeArgs: null });
          const next = await relaunchFresh(false, null).catch(() => null);
          if (next && activePane) this.core.assignPane(next.ptyId, activePane);
        });
      }, ms);
      timer.unref?.();
    }
  }

  /** A shell whose CLI has already left, and whose run is still being closed. */
  private async waitForShellClose(ptyId: string): Promise<void> {
    const session = this.core.live.get(ptyId);
    if (!session || session.kind !== "shell" || session.programEngineId) return;
    const pending = this.core.recordings.get(ptyId);
    if (pending) await pending;
  }

  /**
   * The patch for a run. Once the run has ended and diff.patch is on disk, that file is what
   * comes back: it is the tree at the moment the run ended. `now` reads the folder as it is.
   */
  /**
   * What a run changed: the patch saved when it ended ("saved"), the folder as it is now ("now"), or
   * what is the run's own so far ("own"): while it is open, without files that were already changed
   * when it started and still are just that, as the saved patch leaves them out too.
   */
  async runDiff(id: string, source: "saved" | "now" | "own" = "saved"): Promise<string> {
    const run = this.core.store.getRun(id);
    if (!run) throw new Error("That run no longer exists.");
    if (source !== "now" && run.status !== "running" && run.dir) {
      if (hasRunFile(run.dir, RUN_FILES.patch)) return readRunText(run.dir, RUN_FILES.patch);
    }
    const patch = await diffSince(run.cwd, run.gitStart);
    return source === "own" ? leaveOutUntouched(patch, run.cwd, await this.core.dirtyAtStart.get(id)) : patch;
  }

  /** A finished run as Markdown for an issue or a pull request: the prompt, how it ended, its patch. */
  async runMarkdown(id: string): Promise<string> {
    const { run, files } = await this.loadRun(id);
    const patch = run.dir && run.status !== "running" && hasRunFile(run.dir, RUN_FILES.patch) ? readRunText(run.dir, RUN_FILES.patch) : "";
    const agent = run.agentId ? this.core.store.getAgent(run.agentId) : null;
    return runMarkdown({
      run,
      engineLabel: this.core.store.readEngineRows().find((row) => row.id === run.engine)?.label ?? null,
      agentName: agent?.name ?? null,
      typedPrompts: files.prompts,
      transcript: files.transcript || files.scrollback,
      patch,
      gitSummary: files.git,
      home: this.core.home,
    });
  }

  private backfillScheduled = false;

  /** Runs matching the words typed, in their title, prompt, transcript or folder; best first. */
  searchRuns(text: string, limit = 50): RunHit[] {
    // Index a bounded slice immediately so first search stays snappy; finish any huge backlog off-turn.
    const indexed = this.indexMissingText(40);
    if (indexed === 40 && !this.backfillScheduled) {
      this.backfillScheduled = true;
      setImmediate(() => {
        this.backfillScheduled = false;
        if (!this.core.isClosed) this.indexMissingText(200);
      });
    }
    return this.core.store.searchRuns(text, limit).map(({ run, snippet }) => ({ ...this.core.view(run), snippet }));
  }

  /** Put ended runs the search index doesn't have yet into it, newest first. Returns how many. */
  private indexMissingText(limit: number): number {
    const missing = this.core.store.runsMissingText(limit);
    if (!missing.length) return 0;
    this.core.store.withRunTransaction(() => {
      for (const run of missing) this.core.indexText(run);
    });
    return missing.length;
  }

  /**
   * Compress every ended run's big files, then remove the runs Settings → Storage says not to keep.
   * One pass at a time; a second call while one is going waits for it.
   */
  maintainRuns(): Promise<RunUpkeep> {
    this.upkeep ??= this.upkeepPass().finally(() => {
      this.upkeep = null;
    });
    return this.upkeep;
  }

  private async upkeepPass(): Promise<RunUpkeep> {
    await this.core.settled;
    const result: RunUpkeep = { compressed: 0, removed: 0, freed: 0 };
    // Runs from before search, a few hundred at a time between passes.
    this.indexMissingText(1000);
    const runs = this.core.store.allRuns().filter((run) => run.dir && run.status !== "running" && !this.core.ptyByRun.has(run.id));
    for (const run of runs) {
      const saved = await compressRun(run.dir);
      if (saved > 0) {
        result.compressed += 1;
        result.freed += saved;
      }
    }
    const rule = this.core.store.readSettings().keepRuns;
    const keep = new Set<string>(this.inbox().map((run) => run.id));
    for (const chat of this.core.store.listChats()) if (chat.runIds.length) keep.add(chat.runIds[chat.runIds.length - 1]);
    // A last-known-good chat list may predate the latest run. Defer deletion until the index recovers.
    if (this.core.store.unreadableFiles().some((file) => file.name === "chats.json")) return result;
    // A tasks folder that can't be read throws here, before anything is removed. A task file that
    // can't be read would leave its run unguarded, so nothing is removed this time.
    for (const task of this.core.store.listTasks()) if (task.runIds.length) keep.add(task.runIds[task.runIds.length - 1]);
    if (this.core.store.unreadableItems().some((file) => file.kind === "task")) return result;
    // Only a size limit needs every run's size; otherwise only the runs removed are measured.
    const candidates: Array<{ run: RunMeta; bytes: number }> = [];
    for (const run of runs) candidates.push({ run, bytes: rule.maxMb > 0 ? await this.runBytes(run) : 0 });
    const doomed = planCleanup(candidates, rule, this.core.now(), keep);
    for (const { run, bytes } of doomed) {
      // Still ended, and still not picked up again, since the list was read.
      const latest = this.core.store.getRun(run.id);
      if (!latest || latest.status === "running" || this.core.ptyByRun.has(run.id)) continue;
      const freed = rule.maxMb > 0 ? bytes : folderBytes(latest.dir);
      await removeRunSnapshots(latest);
      this.core.store.deleteRun(latest);
      this.sizes.delete(run.id);
      result.removed += 1;
      result.freed += freed;
    }
    // Snapshot refs whose run is gone (deleted outside VibeForge too) or older than 30 days.
    await this.core.lateSnapshots;
    try {
      await sweepRunSnapshots({ dataRoot: this.core.options.dataRoot, getRun: (id) => this.core.store.getRun(id), now: this.core.now() });
    } catch {
      /* tried again at the next pass */
    }
    const ended = new Set(runs.map((run) => run.id));
    for (const id of this.sizes.keys()) if (!ended.has(id)) this.sizes.delete(id);
    if (result.removed) this.core.emit("runs");
    return result;
  }

  /** A run folder's size: measured again only when the folder has changed since the last pass. */
  private async runBytes(run: RunMeta): Promise<number> {
    let mtimeMs: number;
    try {
      mtimeMs = (await fs.promises.stat(run.dir)).mtimeMs;
    } catch {
      this.sizes.delete(run.id);
      return 0;
    }
    const kept = this.sizes.get(run.id);
    if (kept && kept.mtimeMs === mtimeMs) return kept.bytes;
    const bytes = folderBytes(run.dir);
    if (Date.now() - mtimeMs > SETTLE_MS) this.sizes.set(run.id, { mtimeMs, bytes });
    else this.sizes.delete(run.id);
    return bytes;
  }

  private folderSizeCache = new Map<string, { mtimeMs: number; bytes: number }>();

  private cachedFolderBytes(dir: string): number {
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(dir).mtimeMs;
    } catch {
      this.folderSizeCache.delete(dir);
      return 0;
    }
    const hit = this.folderSizeCache.get(dir);
    if (hit && hit.mtimeMs === mtimeMs) return hit.bytes;
    const bytes = folderBytes(dir);
    if (Date.now() - mtimeMs > SETTLE_MS) this.folderSizeCache.set(dir, { mtimeMs, bytes });
    return bytes;
  }

  storageSummary(): StorageSummary {
    const root = this.core.options.dataRoot;
    let runsBytes = 0;
    const runsRoot = path.join(root, "runs");
    try {
      for (const entry of fs.readdirSync(runsRoot, { withFileTypes: true })) {
        const full = path.join(runsRoot, entry.name);
        if (!entry.isDirectory()) {
          if (entry.isFile()) {
            try {
              runsBytes += fs.statSync(full).size;
            } catch {
              /* gone meanwhile */
            }
          }
          continue;
        }
        let mtimeMs: number;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          continue;
        }
        const hit = this.sizes.get(entry.name);
        if (hit && hit.mtimeMs === mtimeMs) {
          runsBytes += hit.bytes;
        } else {
          const bytes = folderBytes(full);
          if (Date.now() - mtimeMs > SETTLE_MS) this.sizes.set(entry.name, { mtimeMs, bytes });
          runsBytes += bytes;
        }
      }
    } catch {
      /* runs folder missing */
    }
    return {
      dataRoot: root,
      runs: runsBytes,
      runCount: this.core.store.countRuns(),
      voice:
        this.cachedFolderBytes(path.join(root, "models")) +
        this.cachedFolderBytes(path.join(root, "voices")) +
        this.cachedFolderBytes(path.join(root, "sherpa-onnx")),
      logs: folderBytes(path.join(root, "logs")),
      scratch: folderBytes(path.join(root, "scratch")),
    };
  }
}
