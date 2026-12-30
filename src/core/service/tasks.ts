import fs from "node:fs";
import path from "node:path";
import { handoffBody, handoffTitle } from "../handoff.js";
import { readRunText } from "../run-storage.js";
import { RUN_FILES } from "../runs.js";
import { isDirectory } from "../fsx.js";
import { taskPrompt } from "../preamble.js";
import { createTask, markStopped, requestExecute } from "../tasks.js";
import type { Agent, RunMeta, Task, TaskStatus, Workspace, WorkspaceCopySetup } from "../types.js";
import { isSafeId } from "../slug.js";
import type { Bin } from "../trash.js";
import { applyCopyFiles, copyBranch, copyPatch, copyReview, folderInCopy, leftInCopy, lockCopy, ownedCopyPath, patchFiles, prepareCopy, removeCopy, repoRoot, unlockCopy, type ApplyResult, type CopyOwner, type CopyReview, type WorkingCopy } from "../worktrees.js";
import { normalizeAgyOrchestrator, normalizeEffort, resolveAgyOrchestratorLaunch, validateLaunchConfig } from "../../shared/launch-options.js";
import { normalizeChecklist, taskBlockerState, wouldCreateTaskCycle } from "../../shared/task-graph.js";
import { LOCAL_ENGINE_ID } from "../../shared/local.js";
import { cleanText, screenTail } from "../agent-talk.js";
import { isRunInCopy } from "../snapshots.js";
import { replyLogFor } from "../replies.js";
import { sessionIdFromArgs } from "../session-ids.js";
import { detectWaitingPrompt, numberedMenuOpen } from "../../shared/orchestrator-intel.js";
import { BLOCKER_TEXT, type Deleted, type Launched, type Queued, type TaskAnswer, type TaskInput, type TaskSaid, type TaskView, type TermSize } from "./types.js";
import type { ServiceCore } from "./core.js";
import type { FolderTurns } from "./turns.js";

/** How much of the end of a screen stands in for an answer. */
const ANSWER_LINES = 40;
/** How long after typing into a CLI that was asking its screen is read again. */
const LOOK_AGAIN_MS = 1200;

/** Tasks: a title and a body an agent executes in a workspace, then waits for review. */
export class TaskDesk {
  /**
   * Tasks whose CLI is being started: a copy made, a run allocated, not yet in the task's runs. A
   * second Execute or Continue then (a double click, the board and a lead's Start together) would
   * start a second CLI in the same copy.
   */
  private readonly launching = new Set<string>();
  /**
   * Tasks whose copy is being applied or discarded. Execute, Continue, a second Apply or Discard,
   * or a delete then would start a CLI in a copy that is about to go, or remove it twice.
   */
  private readonly settling = new Set<string>();

  constructor(
    private readonly core: ServiceCore,
    private readonly turns: FolderTurns,
  ) {}

  listTasks(): TaskView[] {
    const tasks = this.core.store.listTasks();
    if (!tasks.length) return [];
    const workspacesById = new Map(this.core.store.readWorkspaces().workspaces.map((ws) => [ws.id, ws]));
    const agentsById = new Map(this.core.store.listAgents().map((agent) => [agent.id, agent]));
    const tasksById = new Map(tasks.map((task) => [task.id, task]));
    const lastIds = tasks.map((task) => task.runIds[task.runIds.length - 1]).filter((id): id is string => Boolean(id));
    const runsById = this.core.store.getRunsByIds(lastIds);
    const engineReady = new Map<string, boolean>();
    const cache = { workspacesById, agentsById, tasksById, runsById, engineReady };
    return tasks.map((task) => this.taskView(task, cache));
  }

  private taskView(
    task: Task,
    cache?: {
      workspacesById: ReadonlyMap<string, Workspace>;
      agentsById: ReadonlyMap<string, Agent>;
      tasksById?: ReadonlyMap<string, Task>;
      runsById: ReadonlyMap<string, RunMeta>;
      engineReady: Map<string, boolean>;
    },
  ): TaskView {
    const lastId = task.runIds[task.runIds.length - 1];
    const last = lastId ? (cache ? (cache.runsById.get(lastId) ?? null) : this.core.store.getRun(lastId)) : null;
    const copyOwned = task.copy ? Boolean(ownedCopyPath(this.owner(task.id), task.copy.path)) : true;
    const workspace = task.isolated
      ? null
      : cache
        ? (task.workspaceId ? (cache.workspacesById.get(task.workspaceId) ?? null) : null)
        : this.core.workspaceById(task.workspaceId);
    const ownPty = this.livePty(task);
    const own = new Set(ownPty ? [ownPty] : []);
    const tasksById = cache?.tasksById ?? (task.blockedBy?.length ? new Map(this.core.store.listTasks().map((item) => [item.id, item])) : null);
    const depState = task.blockedBy?.length && tasksById ? taskBlockerState(task, tasksById) : null;
    return {
      ...task,
      lastRun: last ? this.core.view(last) : null,
      blocker: this.taskBlocker(task, cache),
      copyOwned,
      writers: workspace ? this.turns.writersNow(workspace.path, own) : [],
      waiting: this.turns.waiting("task", task.id),
      depBlocked: depState?.blocked ? { pendingIds: depState.pendingIds, pendingTitles: depState.pendingTitles } : null,
    };
  }

  private owner(taskId: string): CopyOwner {
    return { dataRoot: this.core.options.dataRoot, taskId };
  }

  /**
   * Whether the copy's `repo` is the repository of the task's workspace. The task file is plain
   * YAML anyone can edit, so the repository it names is checked before git applies or deletes there.
   */
  private async repoTrusted(task: Task, copy: WorkingCopy): Promise<boolean> {
    const workspace = this.core.workspaceById(task.workspaceId);
    const repo = workspace ? await repoRoot(workspace.path) : null;
    return repo !== null && repo === path.resolve(copy.repo);
  }

  private taskBlocker(
    task: Task,
    cache?: {
      workspacesById: ReadonlyMap<string, Workspace>;
      agentsById: ReadonlyMap<string, Agent>;
      engineReady: Map<string, boolean>;
    },
  ): TaskView["blocker"] {
    const agent = task.agentId ? (cache ? (cache.agentsById.get(task.agentId) ?? null) : this.core.store.getAgent(task.agentId)) : null;
    const workspace = cache ? (task.workspaceId ? (cache.workspacesById.get(task.workspaceId) ?? null) : null) : this.core.workspaceById(task.workspaceId);
    const decision = requestExecute(task, {
      hasAgent: Boolean(agent),
      workspacePath: workspace?.path ?? "",
      agentPlaces: agent?.places ?? [],
    });
    if (!decision.ok) return decision.reason;
    if (agent) {
      const engineId = task.engine || agent.engine;
      const fromAgent = !task.engine || task.engine === agent.engine;
      const key = `${fromAgent ? "1" : "0"}\0${engineId}`;
      let ok = cache?.engineReady.get(key);
      if (ok === undefined) {
        ok = Boolean(this.core.resolveEngine(this.core.resolveLaunchTarget({ engineId, fromAgent }).engineId));
        cache?.engineReady.set(key, ok);
      }
      if (!ok) return "engine-missing";
    }
    return null;
  }

  saveTask(input: TaskInput): TaskView {
    const now = this.core.now();
    const existing = input.id ? this.core.store.getTask(input.id) : null;
    // Deleted while someone was still writing in it: a save must not bring it back as another task.
    if (input.id && !existing) throw new Error("That task no longer exists.");
    const title = (input.title ?? existing?.title ?? "").trim();
    if (!title) throw new Error("Give the task a title.");
    const launchPatch = (base?: Partial<Task>): Pick<Task, "engine" | "model" | "effort" | "cliMode" | "agyOrchestrator"> => {
      const nextEngine = input.engine === undefined ? base?.engine : input.engine?.trim() || undefined;
      const sameEngine = input.engine === undefined || nextEngine === base?.engine;
      const nextModel = input.model === undefined ? (sameEngine ? base?.model : undefined) : input.model?.trim() || undefined;
      const nextEffort = input.effort === undefined ? (sameEngine ? base?.effort : undefined) : normalizeEffort(input.effort ?? undefined) || undefined;
      const nextMode = input.cliMode === undefined ? (sameEngine ? base?.cliMode : undefined) : input.cliMode?.trim() || undefined;
      const nextOrch = input.agyOrchestrator === undefined ? (sameEngine ? base?.agyOrchestrator : undefined) : normalizeAgyOrchestrator(input.agyOrchestrator);
      return {
        ...(nextEngine ? { engine: nextEngine } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
        ...(nextMode ? { cliMode: nextMode } : {}),
        ...(nextOrch ? { agyOrchestrator: nextOrch } : {}),
      };
    };
    const overrides = launchPatch(existing ?? undefined);
    const allTasks = input.blockedBy !== undefined ? this.core.store.listTasks() : null;
    const cleanBlockedBy =
      input.blockedBy === undefined
        ? existing?.blockedBy
        : [...new Set(input.blockedBy.map((dep) => dep.trim()).filter((dep) => dep && dep !== existing?.id))];
    if (existing && cleanBlockedBy?.length && allTasks) {
      for (const depId of cleanBlockedBy) {
        if (wouldCreateTaskCycle(existing.id, depId, allTasks)) {
          throw new Error("That dependency would create a cycle between tasks.");
        }
      }
    }
    const cleanChecklist = input.checklist === undefined ? existing?.checklist : normalizeChecklist(input.checklist);
    const task: Task = existing
      ? {
          ...(({
            engine: _e,
            model: _m,
            effort: _ef,
            cliMode: _cm,
            agyOrchestrator: _ao,
            blockedBy: _bb,
            checklist: _cl,
            queuedOnDeps: _qd,
            ...rest
          }) => rest)(existing),
          title,
          body: input.body ?? existing.body,
          agentId: input.agentId === undefined ? existing.agentId : input.agentId || null,
          workspaceId: input.workspaceId === undefined ? existing.workspaceId : input.workspaceId || null,
          isolated: typeof input.isolated === "boolean" ? input.isolated : existing.isolated,
          shareCheckout: typeof input.shareCheckout === "boolean" ? input.shareCheckout : existing.shareCheckout,
          ...overrides,
          ...(cleanBlockedBy?.length ? { blockedBy: cleanBlockedBy } : {}),
          ...(cleanChecklist?.length ? { checklist: cleanChecklist } : {}),
          ...(existing.queuedOnDeps && cleanBlockedBy?.length ? { queuedOnDeps: true } : {}),
          updatedAt: now.toISOString(),
        }
      : {
          ...createTask({
            title,
            body: input.body,
            agentId: input.agentId || null,
            workspaceId: input.workspaceId || null,
            isolated: input.isolated === true,
            shareCheckout: input.shareCheckout === true,
            blockedBy: cleanBlockedBy,
            checklist: cleanChecklist,
            now,
          }),
          ...overrides,
        };
    if (existing?.copy && existing.workspaceId !== task.workspaceId) throw new Error("Apply or discard the task's copy before moving it to another workspace.");
    this.core.store.writeTask(task);
    this.core.emit("tasks");
    return this.taskView(task);
  }

  async deleteTask(id: string): Promise<Deleted> {
    if (this.launching.has(id)) throw new Error("Wait for this task to finish starting.");
    return this.settleCopy(id, () => this.deleteNow(id));
  }

  private async deleteNow(id: string): Promise<Deleted> {
    const task = this.core.store.getTask(id);
    const file = this.core.store.pathOf("task", id);
    if (!task || !file) throw new Error("That task no longer exists.");
    if (task.status === "running") await this.stopTask(id);
    this.turns.cancel("task", id);
    // Its copy goes with it, and comes back on Undo; the branch goes once Undo has passed. A copy
    // path that isn't this task's own worktree stays where it is: it could be someone's real work.
    const copy = task.copy;
    const owned = copy ? ownedCopyPath(this.owner(id), copy.path) : null;
    const trusted = copy && owned ? await this.repoTrusted(task, copy) : false;
    // Locked first: a `git worktree prune` while it waits (another task's Execute runs one) would forget it.
    const locked = copy && owned?.real && trusted ? await lockCopy(copy, this.owner(id)).catch(() => false) : false;
    let bin: Bin;
    try {
      bin = this.core.trash.stash(owned?.real ? [file, owned.real] : [file], copy && owned && trusted ? { kind: "copy", taskId: id, copy } : undefined, { keepIfTaken: owned?.real ? [owned.real] : [] });
    } catch (error) {
      if (copy && locked) await unlockCopy(copy, this.owner(id)).catch(() => undefined);
      throw error;
    }
    this.core.emit("tasks");
    const deleted = this.core.keepForUndo(
      bin,
      () => {
        if (copy && locked) void unlockCopy(copy, this.owner(id)).catch(() => undefined);
        this.sayKeptAside(task, bin);
        this.core.emit("tasks");
      },
      copy && owned
        ? () =>
            // A new task given the same name since owns that folder and branch now.
            this.core.store.getTask(id) ? undefined : removeCopy(copy, this.owner(id), trusted).catch(() => undefined)
        : undefined,
    );
    return copy && !owned ? { ...deleted, copyLeft: true } : deleted;
  }

  /**
   * Execute a task. In the workspace itself it takes its turn: while another coding CLI is busy
   * there it waits, and starts on its own once that one is quiet, unless `now` or the task's
   * `shareCheckout` says to start anyway. A task in its own copy, or a Continue, starts at once.
   */
  async executeTask(id: string, size: TermSize = {}, continueSession = false, now = false): Promise<Launched | Queued> {
    // Runs left over from a crash are still being recorded; starting now could race them.
    await this.core.settled;
    const task = this.ready(id);
    const workspace = this.core.workspaceById(task.workspaceId)!;
    if (task.isolated || continueSession) {
      this.turns.cancel("task", id);
      return this.launchTask(task, size, continueSession);
    }
    return this.turns.withFolderLock(workspace.path, async () => {
      const before = this.ready(id);
      const busy = now || before.shareCheckout || before.isolated ? [] : await this.turns.busyIn(workspace.path);
      // Git and the folder lock can both take time. A move or reassignment during either wins.
      const current = this.ready(id);
      if (current.status !== task.status || current.workspaceId !== task.workspaceId || current.agentId !== task.agentId) {
        throw new Error("The task changed while waiting for its folder. Check it before starting again.");
      }
      if (busy.length) {
        this.turns.enqueue({
          kind: "task",
          id,
          folder: workspace.path,
          start: () => this.executeTask(id, size),
          failed: (message) => this.notifyStartFailed(current, message),
        });
        this.core.emit("tasks");
        return { queued: true, behind: busy.map((writer) => writer.label) };
      }
      this.turns.cancel("task", id);
      return this.launchTask(current, size, false);
    });
  }

  notifyStartFailed(task: Task, message: string): void {
    if (this.core.workspaceById(task.workspaceId)?.muted) return;
    this.core.options.host.notify({ title: task.title, body: message, taskId: task.id });
  }

  /** Stop waiting for the workspace. */
  cancelWait(id: string): TaskView {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    this.turns.cancel("task", id);
    this.core.emit("tasks");
    return this.taskView(task);
  }

  /** Pick the task's last session back up. A person is there, so it never waits. `followUp` is typed in once it is ready. */
  async continueTask(id: string, size: TermSize = {}, followUp: string | null = null): Promise<Launched> {
    await this.core.settled;
    this.turns.cancel("task", id);
    return this.launchTask(this.ready(id), size, true, followUp);
  }

  /** The task, if it can start: it exists, isn't running, and has an agent, a workspace and an engine. */
  private ready(id: string): Task {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    if ((task.status === "running" && this.taskLive(task)) || this.launching.has(id)) throw new Error("This task is already running.");
    if (this.settling.has(id)) throw new Error("Wait for this task's Apply or Discard to finish.");
    const blocker = this.taskBlocker(task);
    if (blocker) throw new Error(BLOCKER_TEXT[blocker]);
    return task;
  }

  private async launchTask(task: Task, size: TermSize, continueSession: boolean, followUp: string | null = null): Promise<Launched> {
    // Taken in the same tick as ready()'s check, before anything here waits.
    this.launching.add(task.id);
    try {
      return await this.launchOnce(task, size, continueSession, followUp);
    } finally {
      this.launching.delete(task.id);
    }
  }

  private async launchOnce(task: Task, size: TermSize, continueSession: boolean, followUp: string | null): Promise<Launched> {
    const id = task.id;
    const agent = this.core.store.getAgent(task.agentId!)!;
    const workspace = this.core.workspaceById(task.workspaceId)!;
    const explicitOverride = Boolean(task.engine && task.engine !== agent.engine);
    const requestedModel = task.model || (!explicitOverride ? agent.model : undefined);
    const requestedEffort = task.effort || (!explicitOverride ? agent.effort : undefined);
    const requestedCliMode = task.cliMode || (!explicitOverride ? agent.cliMode : undefined);
    const target = this.core.resolveLaunchTarget({ engineId: task.engine || agent.engine, fromAgent: !explicitOverride, model: requestedModel });
    const engine = this.core.requireEngine(target.engineId, { model: target.model });
    const resolvedAgy = resolveAgyOrchestratorLaunch(engine.row, {
      explicit: task.agyOrchestrator,
      agentOrch: agent.agyOrchestrator,
      model: target.model,
      effort: requestedEffort,
    });
    const agyOrchestrator = resolvedAgy.agyOrchestrator ?? undefined;
    const check = validateLaunchConfig(engine.row, {
      model: target.model,
      effort: requestedEffort,
      cliMode: requestedCliMode,
      agyOrchestrator,
    });
    if (!check.ok) throw new Error(check.reason);
    const basePrompt = taskPrompt(task.title, task.body);
    const promptExtras: string[] = [];
    if (task.checklist?.length) {
      promptExtras.push(
        "## Acceptance checklist\n" +
          task.checklist.map((item) => `- [${item.done ? "x" : " "}] ${item.text}`).join("\n"),
      );
    }
    if (task.blockedBy?.length) {
      const upstreamBlocks: string[] = [];
      for (const depId of task.blockedBy) {
        const dep = this.core.store.getTask(depId);
        if (!dep) continue;
        const depRunId = dep.runIds[dep.runIds.length - 1];
        const depRun = depRunId ? this.core.store.getRun(depRunId) : null;
        const lines: string[] = [`### ${dep.title} (${dep.status})`];
        if (depRun?.changes) lines.push(`Changes: ${depRun.changes}`);
        if (depRun?.dir) {
          const depPatch = safeRead(() => readRunText(depRun.dir, RUN_FILES.patch));
          const touched = patchFiles(depPatch).slice(0, 12);
          if (touched.length) lines.push(`Files: ${touched.join(", ")}`);
          const transcript = safeRead(() => readRunText(depRun.dir, RUN_FILES.transcript));
          const tail = cleanText(screenTail(transcript, 14)).slice(-600).trim();
          if (tail) lines.push(`Summary:\n${tail}`);
        }
        upstreamBlocks.push(lines.join("\n"));
      }
      if (upstreamBlocks.length) {
        promptExtras.push(`## Completed upstream tasks\n${upstreamBlocks.join("\n\n")}`);
      }
    }
    const prompt = promptExtras.length ? `${basePrompt}\n\n${promptExtras.join("\n\n")}` : basePrompt;
    const previous = task.runIds[task.runIds.length - 1] ? this.core.store.getRun(task.runIds[task.runIds.length - 1]) : null;
    const { cwd, setupCommand, warnings } = task.isolated ? await this.copyFor(task, workspace) : { cwd: workspace.path, setupCommand: null, warnings: [] };
    const resume = continueSession ? this.core.resumePlan(engine, previous, cwd) : { native: false, resumeArgs: null };
    const canContinue = resume.native;
    const prior = continueSession && previous && !canContinue ? this.core.transcriptPath(previous) : null;
    const launched = await this.core.launch({
      origin: "task",
      title: task.title,
      engine,
      cwd,
      setupCommand,
      setupNotes: warnings,
      prompt,
      promptText: canContinue ? null : this.core.preambleFor(agent, followUp ? `${prompt}\n\n${followUp}` : prompt, prior, task.isolated ? { path: cwd, of: workspace.path } : null),
      pasteAfter: canContinue ? followUp : null,
      continueSession: canContinue,
      resumeArgs: resume.resumeArgs,
      agentId: agent.id,
      taskId: task.id,
      workspaceId: workspace.id,
      continuedFrom: continueSession && previous ? previous.id : null,
      model: target.model,
      effort: resolvedAgy.effort || undefined,
      cliMode: requestedCliMode,
      agyOrchestrator,
      ...size,
    });
    // Deleted while its CLI was starting: the run stands on its own, and the task isn't written back.
    const current = this.core.store.getTask(id);
    if (current) {
      const { queuedOnDeps: _qd, ...restCurrent } = current;
      this.core.store.writeTask({
        ...restCurrent,
        status: "running",
        runIds: [...current.runIds, launched.runId],
        updatedAt: this.core.now().toISOString(),
      });
    }
    this.core.emit("tasks");
    return launched;
  }

  async stopTask(id: string): Promise<TaskView> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    this.turns.cancel("task", id);
    const runId = task.runIds[task.runIds.length - 1];
    if (runId) await this.core.stopRun(runId);
    // Deleted while its run was stopping: not written back.
    const current = this.core.store.getTask(id);
    if (!current) throw new Error("That task no longer exists.");
    const next = { ...markStopped(current), updatedAt: this.core.now().toISOString() };
    this.core.store.writeTask(next);
    this.core.emit("tasks");
    return this.taskView(next);
  }

  setTaskStatus(id: string, status: TaskStatus): TaskView {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    if (status === "running") throw new Error("Use Execute to run a task.");
    if (task.status === "running" && this.taskLive(task)) throw new Error("Stop the task before moving it.");
    if (this.launching.has(id)) throw new Error("Wait for this task to finish starting.");
    const wasDone = task.status === "done";
    const next: Task = { ...task, status, updatedAt: this.core.now().toISOString() };
    if (status !== "todo") delete next.queuedOnDeps;
    this.core.store.writeTask(next);
    if (status !== task.status || status === "done") this.turns.cancel("task", id);
    this.core.emit("tasks");
    if (!wasDone && status === "done") this.triggerReadyDownstream(id);
    return this.taskView(next);
  }

  /**
   * Explicitly arm or disarm "Start when dependencies finish" on a blocked To-do task.
   * Never enabled automatically on creation; if all dependencies are already done when armed,
   * launches immediately.
   */
  async setQueuedOnDeps(id: string, on: boolean, size: TermSize = {}): Promise<TaskView | Launched | Queued> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    if (!on) {
      const { queuedOnDeps: _qd, ...rest } = task;
      const next: Task = { ...rest, updatedAt: this.core.now().toISOString() };
      this.core.store.writeTask(next);
      this.core.emit("tasks");
      return this.taskView(next);
    }
    this.ready(id);
    if (!task.blockedBy?.length) {
      throw new Error("Add at least one dependency first, or press Execute.");
    }
    const tasksById = new Map(this.core.store.listTasks().map((item) => [item.id, item]));
    const depState = taskBlockerState(task, tasksById);
    if (!depState.blocked) {
      return this.executeTask(id, size);
    }
    const next: Task = { ...task, queuedOnDeps: true, updatedAt: this.core.now().toISOString() };
    this.core.store.writeTask(next);
    this.core.emit("tasks");
    return this.taskView(next);
  }

  /** Toggle one acceptance checklist item without overwriting concurrent edits to the task. */
  toggleChecklistItem(id: string, itemId: string, done: boolean): TaskView {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    const list = task.checklist ?? [];
    if (!list.some((item) => item.id === itemId)) throw new Error("That checklist item no longer exists.");
    const next: Task = {
      ...task,
      checklist: list.map((item) => (item.id === itemId ? { ...item, done } : item)),
      updatedAt: this.core.now().toISOString(),
    };
    this.core.store.writeTask(next);
    this.core.emit("tasks");
    return this.taskView(next);
  }

  /** Stash all Done tasks (that do not still hold an unapplied copy) into one Undo-able bin. */
  async clearDoneTasks(): Promise<Deleted> {
    const doneTasks = this.core.store.listTasks().filter((task) => task.status === "done" && !task.copy);
    if (!doneTasks.length) throw new Error("There are no completed tasks to clear.");
    const files: string[] = [];
    for (const task of doneTasks) {
      const file = this.core.store.pathOf("task", task.id);
      if (file) files.push(file);
    }
    const bin = this.core.trash.stash(files);
    this.core.emit("tasks");
    return this.core.keepForUndo(bin, () => {
      this.core.emit("tasks");
    });
  }

  /** Start any downstream tasks explicitly armed with `queuedOnDeps` once every dependency is done. */
  private triggerReadyDownstream(completedTaskId: string): void {
    const all = this.core.store.listTasks();
    const byId = new Map(all.map((item) => [item.id, item]));
    const readyToStart = all.filter(
      (candidate) =>
        candidate.id !== completedTaskId &&
        candidate.status === "todo" &&
        candidate.queuedOnDeps === true &&
        candidate.blockedBy?.includes(completedTaskId) &&
        !taskBlockerState(candidate, byId).blocked,
    );
    if (!readyToStart.length) return;
    for (const downstream of readyToStart) {
      // Disarm on disk first so a concurrent completion or restart can never double-fire it.
      const { queuedOnDeps: _qd, ...rest } = downstream;
      this.core.store.writeTask({ ...rest, updatedAt: this.core.now().toISOString() });
      this.core.emit("tasks");
      void this.executeTask(downstream.id).catch((error) => {
        this.notifyStartFailed(downstream, error instanceof Error ? error.message : String(error));
      });
    }
  }

  /**
   * Hand a finished run to another agent: a To do task whose body says what the run did and where
   * its record is. Nothing starts until you Execute it.
   */
  handOff(runId: string, agentId: string): TaskView {
    const run = this.core.store.getRun(runId);
    if (!run) throw new Error("That run no longer exists.");
    if (!this.core.store.getAgent(agentId)) throw new Error("That agent no longer exists.");
    const from = run.agentId ? this.core.store.getAgent(run.agentId) : null;
    const workspace = this.core.workspaceById(run.workspaceId);
    const patchPath = run.dir && fs.existsSync(path.join(run.dir, RUN_FILES.patch)) ? path.join(run.dir, RUN_FILES.patch) : null;
    const patch = run.dir ? safeRead(() => readRunText(run.dir, RUN_FILES.patch)) : "";
    const body = handoffBody({
      runId: run.id,
      title: run.title,
      agentName: from?.name ?? null,
      engine: this.core.resolveEngine(run.engine)?.row.label ?? run.engine,
      workspacePath: workspace?.path ?? null,
      sourceCwd: run.cwd,
      changes: run.changes,
      files: patchFiles(patch),
      transcript: run.dir ? safeRead(() => readRunText(run.dir, RUN_FILES.transcript)) : "",
      transcriptPath: this.core.transcriptPath(run),
      patchPath: patchPath ?? (run.dir && fs.existsSync(`${path.join(run.dir, RUN_FILES.patch)}.gz`) ? `${path.join(run.dir, RUN_FILES.patch)}.gz` : null),
    });
    const task = createTask({ title: handoffTitle(run.title), body, agentId, workspaceId: workspace?.id ?? null, sourceRunId: run.id, now: this.core.now() });
    // Written as is: saving through saveTask would treat it as new input and drop `sourceRunId`.
    this.core.store.writeTask(task);
    this.core.emit("tasks");
    return this.taskView(task);
  }

  /**
   * The folder an isolated task or routine runs in: its own copy of `folder` under
   * `<dataRoot>/worktrees/<ownerId>`. Reused by both tasks and isolated routines so copy creation
   * goes through one shared path. A new copy is handed to `record` as soon as git has made it, so
   * the owner keeps it even if bringing files in goes wrong.
   */
  async ensureCopy(
    ownerId: string,
    folder: string,
    previous: WorkingCopy | null,
    untrustedError: string,
    otherRepoError: string,
    /** The workspace's "when a copy is made" setting: files brought along, folders cloned, a setup command. */
    copySetup?: WorkspaceCopySetup | null,
    record?: (copy: WorkingCopy) => void,
    /** Optional override list of Protected Paths; defaults to settings with default `.env*` exempt when `copySetup.files` is default. */
    protectedPaths?: readonly string[],
  ): Promise<{ copy: WorkingCopy; cwd: string; created: boolean; setupCommand: string | null; warnings: string[] }> {
    const owner = this.owner(ownerId);
    if (previous && isDirectory(previous.path)) {
      if (!ownedCopyPath(owner, previous.path)?.real) throw new Error(untrustedError);
      const repo = await repoRoot(folder);
      if (!repo || repo !== path.resolve(previous.repo)) throw new Error(otherRepoError);
      return { copy: previous, cwd: folderInCopy(previous, folder), created: false, setupCommand: null, warnings: [] };
    }
    if (!isSafeId(ownerId)) throw new Error(untrustedError);
    const allProtected = this.core.store.readSettings().security.protectedPaths;
    const effectiveProtected =
      protectedPaths ?? (copySetup?.files === undefined ? allProtected.filter((p) => p.trim() !== ".env*") : allProtected);
    // A copy whose folder went (deleted by hand, say) picks its branch's commits back up.
    const { copy, setupCommand, warnings } = await prepareCopy({
      folder,
      target: path.join(this.core.options.dataRoot, "worktrees", ownerId),
      branch: copyBranch(ownerId),
      previous,
      copySetup,
      protectedPaths: effectiveProtected,
      record,
    });
    for (const warning of warnings) this.core.options.host.logWarn?.(`copy setup: ${warning}`);
    return { copy, cwd: folderInCopy(copy, folder), created: true, setupCommand, warnings };
  }

  /** The folder an isolated task runs in: its copy of the workspace, made on first Execute. */
  private async copyFor(task: Task, workspace: Workspace): Promise<{ cwd: string; setupCommand: string | null; warnings: string[] }> {
    const { cwd, setupCommand, warnings } = await this.ensureCopy(
      task.id,
      workspace.path,
      task.copy,
      "This task's copy is not in VibeForge's worktrees folder, so it was left alone.",
      "This task's copy names another repository, so it was left alone.",
      workspace.copySetup,
      (copy) => {
        // A task deleted meanwhile isn't brought back to hold it: its copy is still in the worktrees folder.
        const current = this.core.store.getTask(task.id);
        if (current) this.core.store.writeTask({ ...current, copy, updatedAt: this.core.now().toISOString() });
      },
    );
    return { cwd, setupCommand, warnings };
  }

  // ---------------------------------------------------------------- a task's open CLI

  /** What a terminal is asking, when Enter there would answer it: a permission menu, a trust screen. */
  private async questionOn(ptyId: string): Promise<string | null> {
    const screen = (await this.core.options.host.screen?.(ptyId).catch(() => "")) ?? "";
    return detectWaitingPrompt(screen) ?? (numberedMenuOpen(screen) ? "A menu is open." : null);
  }

  /**
   * Words for the CLI that is open in a task, typed in and entered. One that sits on a question gets
   * nothing, as Enter would pick whatever its menu has highlighted: the question comes back instead,
   * for the person to answer in the terminal.
   */
  async say(id: string, text: string): Promise<TaskSaid> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    const ptyId = this.livePty(task);
    if (!ptyId) throw new Error("That CLI isn't running any more.");
    this.core.refuseWhileOpening(ptyId);
    const asking = await this.questionOn(ptyId);
    if (asking) {
      this.markAsking(ptyId, true);
      return { asking };
    }
    this.core.paneInput(ptyId, "\r", "person");
    await this.core.options.host.send(ptyId, text);
    return { asking: null };
  }

  private markAsking(ptyId: string, asking: boolean): void {
    const session = this.core.live.get(ptyId);
    if (!session || Boolean(session.needsInput) === asking) return;
    this.core.live.set(ptyId, { ...session, needsInput: asking });
    this.core.emit("live");
  }

  /** A task's CLI went quiet or got going: quiet on a question, it needs the person, and isn't done. */
  async look(ptyId: string): Promise<void> {
    const session = this.core.live.get(ptyId);
    if (session?.origin !== "task") return;
    const asking = !session.working && Boolean(await this.questionOn(ptyId));
    // Back at work while its screen was read: it isn't asking any more.
    this.markAsking(ptyId, asking && !this.core.live.get(ptyId)?.working);
  }

  private readonly looks = new Map<string, ReturnType<typeof setTimeout>>();

  /** Something was typed into a CLI that was asking: look again once its screen has had time to change. */
  onPaneInput(ptyId: string): void {
    const session = this.core.live.get(ptyId);
    if (session?.origin !== "task" || !session.needsInput) return;
    clearTimeout(this.looks.get(ptyId));
    const timer = setTimeout(() => {
      this.looks.delete(ptyId);
      void this.look(ptyId);
    }, LOOK_AGAIN_MS);
    timer.unref?.();
    this.looks.set(ptyId, timer);
  }

  /**
   * What the task's CLI said last: its newest finished answer from its own log, else the end of its
   * screen for a CLI whose log VibeForge can't read. Null before it has said anything. Only a session
   * that was given this task counts, as another CLI may have worked in the same folder since.
   */
  async answer(id: string): Promise<TaskAnswer | null> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    const runs = task.runIds.map((runId) => this.core.store.getRun(runId)).filter((run) => run !== null);
    const last = runs[runs.length - 1];
    if (!last) return null;
    const bin = last.engine === LOCAL_ENGINE_ID ? last.localHarness : (this.core.store.readEngineRows().find((row) => row.id === last.engine)?.bin ?? last.engine);
    const kind = bin ? replyLogFor(last.engine === LOCAL_ENGINE_ID ? bin : last.engine, bin) : null;
    if (kind) {
      if (!this.core.options.host.lastReply) return null;
      const session = sessionIdFromArgs(this.core.exactResume(last));
      // A copy is this task's alone. In a shared folder it must be the session this run was in, or one given these words.
      const words = isRunInCopy(last.cwd, this.core.options.dataRoot) ? undefined : cleanText(last.prompt).slice(0, 300);
      if (words === "" && !session) return null;
      // From the first run on this CLI: one picked back up goes on in the session that run started.
      const since = Date.parse((runs.find((run) => run.engine === last.engine) ?? last).startedAt) - 5000;
      const until = last.endedAt ? Date.parse(last.endedAt) : undefined;
      const reply = await this.core.options.host.lastReply({ kind, cwd: last.cwd, since, of: { session, words, until } }).catch(() => null);
      const text = reply?.trim() ? cleanText(reply) : "";
      if (text) return { text, fromScreen: false };
      // Antigravity's logs don't say which folder they are from, so its own can't always be told: then its screen says it.
      if (kind !== "agy") return null;
    }
    const ptyId = this.core.ptyByRun.get(last.id);
    const screen = ptyId ? ((await this.core.options.host.screen?.(ptyId).catch(() => "")) ?? "") : last.dir ? safeRead(() => readRunText(last.dir, RUN_FILES.transcript)) : "";
    const text = cleanText(screenTail(screen, ANSWER_LINES));
    return text ? { text, fromScreen: true } : null;
  }

  /** Everything the task's separate copy changed since it started, as a patch, with its list of files. */
  async copyDiff(id: string): Promise<CopyReview> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    if (!task.copy) throw new Error("This task has no separate copy.");
    if (!ownedCopyPath(this.owner(id), task.copy.path)?.real) throw new Error("This task's copy is not in VibeForge's worktrees folder, so it was left alone.");
    if (!(await this.repoTrusted(task, task.copy))) throw new Error("This task's copy names another repository, so it was left alone.");
    return copyReview(task.copy, this.owner(id));
  }

  /**
   * What applying a task's copy now would do, with nothing written and its CLI left running: the
   * files that would come in, and those still holding an earlier Apply's conflict markers.
   */
  async applyPlan(id: string): Promise<ApplyResult> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    if (!task.copy) throw new Error("This task has no separate copy.");
    if (!(await this.repoTrusted(task, task.copy))) throw new Error("This task's copy names another repository, so it was left alone.");
    return (await applyCopyFiles(task.copy, await copyPatch(task.copy, this.owner(id)), { dryRun: true })).result;
  }

  /**
   * Bring a task copy's changes into the workspace as uncommitted edits, leaving out the files in
   * `skip` (those unticked in the review). A clean apply removes the copy and marks the task done,
   * and so does a copy whose changes are all in the workspace already; with conflicts (conflict
   * markers still in a file from an earlier Apply among them), or files left unticked, the copy
   * stays and remembers what was applied, so the next review starts those unticked.
   */
  async applyCopy(id: string, skip?: readonly string[]): Promise<ApplyResult> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    const copy = task.copy;
    if (!copy) throw new Error("This task has no separate copy.");
    if (this.taskLive(task) || this.launching.has(id)) throw new Error("Stop the task before applying its changes.");
    return this.settleCopy(id, async () => {
      if (!(await this.repoTrusted(task, copy))) throw new Error("This task's copy names another repository, so it was left alone.");
      const patch = await copyPatch(copy, this.owner(id));
      const offline = Boolean(this.core.options.host.isStrictOffline?.() || this.core.store.readSettings().security.strictOffline);
      const { result, applied } = await applyCopyFiles(copy, patch, { skip, offline });
      // Files left unticked keep the copy, as conflicts and files git ignores do, until it is discarded.
      const left = result.conflicts.length || result.stayed ? [] : await leftInCopy(copy);
      if (left.length) result.left = { folder: copy.path, files: left };
      const markedDone = !result.conflicts.length && !result.stayed && !left.length;
      if (markedDone) await removeCopy(copy, this.owner(id));
      // Keep any edits made while Git was removing the worktree.
      const current = this.core.store.getTask(id);
      if (markedDone && current) {
        const { queuedOnDeps: _qd, ...rest } = current;
        this.core.store.writeTask({ ...rest, copy: null, status: "done", updatedAt: this.core.now().toISOString() });
        this.turns.cancel("task", id);
      } else if (current?.copy && path.resolve(current.copy.path) === path.resolve(copy.path)) {
        this.core.store.writeTask({ ...current, copy: { ...current.copy, applied }, updatedAt: this.core.now().toISOString() });
      }
      this.core.emit("tasks");
      if (markedDone && current && current.status !== "done") this.triggerReadyDownstream(id);
      if (result.pulled) this.core.emit("workspaces");
      return result;
    });
  }

  /** One Apply or Discard of a task's copy at a time, and none while its CLI is starting (see `settling`). */
  private async settleCopy<T>(id: string, job: () => Promise<T>): Promise<T> {
    if (this.settling.has(id)) throw new Error("Wait for this task's Apply or Discard to finish.");
    this.settling.add(id);
    try {
      return await job();
    } finally {
      this.settling.delete(id);
    }
  }

  /** Undo found a new copy in the old one's folder: the old one's files were kept beside it, and the person is told where. */
  private sayKeptAside(task: Task, bin: Bin): void {
    for (const { at } of bin.keptAside ?? []) {
      this.core.options.host.notify({ title: task.title, body: `The copy couldn't go back to its folder, as a new copy is there now. Its files are in ${at}.`, taskId: task.id });
    }
  }

  /**
   * Throw a task's copy away, changes and all, as deleting does: its folder waits in the trash
   * and Undo puts it back, with the task pointing at it again. The branch goes once the chance
   * to undo has passed. A copy that isn't the task's own is only forgotten, and Undo remembers it.
   */
  async discardCopy(id: string): Promise<Deleted> {
    const task = this.core.store.getTask(id);
    if (!task) throw new Error("That task no longer exists.");
    if (this.taskLive(task) || this.launching.has(id)) throw new Error("Stop the task before discarding its copy.");
    return this.settleCopy(id, () => this.discardNow(task));
  }

  private async discardNow(task: Task): Promise<Deleted> {
    const id = task.id;
    const copy = task.copy;
    const owned = copy ? ownedCopyPath(this.owner(id), copy.path) : null;
    const trusted = copy && owned ? await this.repoTrusted(task, copy) : false;
    // Locked first: a `git worktree prune` while Undo is up (another task's Execute runs one) would forget it.
    const locked = copy && owned?.real && trusted ? await lockCopy(copy, this.owner(id)).catch(() => false) : false;
    let bin: Bin;
    try {
      bin = this.core.trash.stash(owned?.real ? [owned.real] : [], copy && owned && trusted ? { kind: "copy", taskId: id, copy } : undefined, { keepIfTaken: owned?.real ? [owned.real] : [] });
    } catch (error) {
      if (copy && locked) await unlockCopy(copy, this.owner(id)).catch(() => undefined);
      throw error;
    }
    // A task deleted while its copy was being locked isn't written back.
    const current = this.core.store.getTask(id);
    if (current) this.core.store.writeTask({ ...current, copy: null, updatedAt: this.core.now().toISOString() });
    this.core.emit("tasks");
    const deleted = this.core.keepForUndo(
      bin,
      (restored) => {
        if (copy && locked) void unlockCopy(copy, this.owner(id)).catch(() => undefined);
        this.sayKeptAside(task, bin);
        const now = this.core.store.getTask(id);
        // Only into a task that hasn't made a new copy since, and only once its folder is back.
        const back = copy !== null && now !== null && !now.copy && (!owned?.real || restored.includes(owned.real));
        if (back) this.core.store.writeTask({ ...now, copy, updatedAt: this.core.now().toISOString() });
        // The task itself was deleted meanwhile: the folder that came back has no one to come back to.
        else if (copy && owned && !now && restored.length) void removeCopy(copy, this.owner(id), trusted).catch(() => undefined);
        this.core.emit("tasks");
      },
      copy && owned
        ? () =>
            // A copy made since (Execute again) owns that folder and branch now, and so does one
            // still waiting in the trash for its own Undo.
            this.core.store.getTask(id)?.copy || (owned.real && this.core.trash.holds(owned.real)) ? undefined : removeCopy(copy, this.owner(id), trusted).catch(() => undefined)
        : undefined,
    );
    return copy && !owned ? { ...deleted, copyLeft: true } : deleted;
  }

  private taskLive(task: Task): boolean {
    return Boolean(this.livePty(task));
  }

  private livePty(task: Task): string | null {
    const runId = task.runIds[task.runIds.length - 1];
    return (runId && this.core.ptyByRun.get(runId)) || null;
  }
}

function safeRead(read: () => string): string {
  try {
    return read();
  } catch {
    return "";
  }
}
