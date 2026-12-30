import path from "node:path";
import { normalizeAgyOrchestrator, normalizeEffort, resolveAgyOrchestratorLaunch, validateLaunchConfig } from "../../shared/launch-options.js";
import { typedIn } from "../../shared/terminal-input.js";
import { isDirectory } from "../fsx.js";
import { isPathInside } from "../places.js";
import { matchProtectedPath } from "../protected-paths.js";
import {
  classifyRoutineTurn,
  decideRoutineTick,
  decideRunNow,
  DEFAULT_ROUTINE_TIMEOUT_MINUTES,
  describeSchedule,
  failStreak,
  firedAtOrAfter,
  isRoutineTimeoutValid,
  isScheduleValid,
  mostRecentSlot,
  nextFireTimes,
  ROUTINE_FAILING,
  type TickDecision,
} from "../routines.js";
import { allocateRunDir } from "../runs.js";
import type { Bin } from "../trash.js";
import type { Agent, Routine, RunMeta, Schedule } from "../types.js";
import { applyCopyFiles, copyPatch, copyReview, insideGitRepo, leftInCopy, lockCopy, ownedCopyPath, removeCopy, repoRoot, unlockCopy, type ApplyResult, type CopyOwner, type CopyReview, type WorkingCopy } from "../worktrees.js";
import type { Deleted, Launched, Queued, RoutineInput, RoutineView, SchedulePreview, TermSize } from "./types.js";
import { replyLogFor } from "../replies.js";
import { LOCAL_ENGINE_ID } from "../local.js";
import type { ServiceCore } from "./core.js";
import type { MessageDesk } from "./messages.js";
import type { TaskDesk } from "./tasks.js";
import type { FolderTurns } from "./turns.js";

/** Initial screen check delay for a routine whose CLI might open directly on a trust or login question. */
const ROUTINE_STUCK_MS = 30_000;
/** Words sent in find their turn in the CLI's log from this length on: "yes" is in many. */
const WORDS_MIN = 12;
/** A run whose turn is over waits this long at most for what is still to come to it, when its routine has no time limit: as long as a handed-out task is waited for. */
const PARKED_MS = 4 * 60 * 60 * 1000;
/** What went into such a run has this long to start a turn. */
const RESUME_MS = 60_000;
/** How many recent runs are attached to each routine view for its run list. */
const ROUTINE_RECENT_RUNS = 5;

/**
 * A routine run being watched until its turn ends. Its time limit counts from `startedAt`, less
 * the time it spent waiting on answered questions; a question waits its own time limit from when
 * it appeared. Typing into it never moves either.
 */
interface ActiveRoutineRun {
  routineId: string;
  ptyId: string;
  /** The first line of what was sent, to find the watched turn in the CLI's log; "" once a later turn is watched. */
  words: string;
  sent: string;
  startedAt: number;
  /** When the watched turn began: its log is read from here. */
  turnSince: number;
  /** The screen is read only for a quiet spell that began after this. */
  quietAfter: number;
  /** Time spent on questions that were answered, not counted against the time limit. */
  pausedMs: number;
  /** The question it waits on now: when it appeared, and whether the CLI's log ended its turn with it. */
  question: { since: number; fromLog: boolean } | null;
  /** When a line was last sent in (a person pressed Enter, or a message went in), and the first line of that message. */
  submittedAt: number;
  submitted: string;
  /** When its turn ended with something still to come to it (a task's report, an answer): no turn is watched until that goes in. */
  parkedAt: number | null;
  /** When that went in, until the turn it started has ended. */
  resumedAt: number | null;
  unwatch: (() => void) | null;
  timer: NodeJS.Timeout | null;
  questionNotified: boolean;
}

/** What a tick decided for one routine, and why it couldn't start when it tried. */
type TickResult = { routineId: string; decision: TickDecision; error?: string };

/** A routine's start that failed, and the run that start saved for it, if it got that far (a spawn that failed). */
class RoutineStartFailed extends Error {
  constructor(
    message: string,
    readonly runId: string | null,
  ) {
    super(message);
  }
}

/** Routines: scheduled prompts for an agent, fired by `tick`. */
export class RoutineDesk {
  private readonly activeRuns = new Map<string, ActiveRoutineRun>();
  /** Routines being started now: a second Run now, or a due slot coming meanwhile, never starts one twice. */
  private readonly launching = new Set<string>();
  /** Apply, Discard and deletion all own the same worktree until the last Git operation finishes. */
  private readonly settling = new Set<string>();
  /** The tick under way. The clock's tick and the one after a resume never decide the same slot twice. */
  private ticking: Promise<TickResult[]> | null = null;

  constructor(
    private readonly core: ServiceCore,
    private readonly turns: FolderTurns,
    private readonly tasks: TaskDesk,
    private readonly messages: MessageDesk,
    private readonly onQuestion?: (input: {
      ptyId: string;
      runId: string;
      workspaceId?: string | null;
      agentId?: string | null;
      name: string;
      prompt?: string;
    }) => void,
  ) {}

  close(): void {
    for (const runId of [...this.activeRuns.keys()]) this.clearActive(runId);
  }

  private copyId(routineId: string): string {
    return `routine-${routineId}`;
  }

  private copyOwner(routineId: string): CopyOwner {
    return { dataRoot: this.core.options.dataRoot, taskId: this.copyId(routineId) };
  }

  private workspaceFor(folder: string | null) {
    if (!folder) return null;
    return this.core.store.readWorkspaces().workspaces.find((ws) => isPathInside(ws.path, folder));
  }

  private routineFolder(routine: Pick<Routine, "cwd">, agent: Agent | null): string | null {
    if (!agent) return null;
    const chosen = routine.cwd?.trim();
    if (chosen) {
      const resolved = path.resolve(chosen);
      if (isDirectory(resolved) && agent.places.some((place) => isPathInside(place, resolved))) return resolved;
    }
    return this.core.firstPlace(agent.places);
  }

  private async repoTrusted(routine: Pick<Routine, "cwd">, agent: Agent | null, copy: WorkingCopy): Promise<boolean> {
    const folder = this.routineFolder(routine, agent);
    const repo = folder ? await repoRoot(folder) : null;
    return repo !== null && repo === path.resolve(copy.repo);
  }

  listRoutines(): RoutineView[] {
    this.pruneInactive();
    const routines = this.core.store.listRoutines();
    if (!routines.length) return [];
    const now = this.core.now();
    const workspaces = this.core.store.readWorkspaces().workspaces;
    const agentsById = new Map(this.core.store.listAgents().map((agent) => [agent.id, agent]));
    const live = this.core.listLive();
    const liveRunsById = this.core.store.getRunsByIds(live.map((session) => session.runId).filter((id): id is string => Boolean(id)));
    const ownPtysByRoutine = new Map<string, Set<string>>();
    const liveStatusByRoutine = new Map<string, { running: boolean; needsInput: boolean }>();
    for (const session of live) {
      if (session.routineId) {
        const set = ownPtysByRoutine.get(session.routineId) ?? new Set<string>();
        set.add(session.ptyId);
        ownPtysByRoutine.set(session.routineId, set);
      }
      if (!session.runId) continue;
      const run = liveRunsById.get(session.runId);
      if (!run?.routineId) continue;
      const entry = liveStatusByRoutine.get(run.routineId) ?? { running: true, needsInput: false };
      if (run.result === "question" || Boolean(session.needsInput)) entry.needsInput = true;
      liveStatusByRoutine.set(run.routineId, entry);
    }
    const engineIssueByAgentEngine = new Map<string, string | null>();
    const firstPlaceByAgent = new Map<string, string | null>();
    const recentByRoutine = this.core.store.recentRunsForRoutines(
      routines.map((routine) => routine.id),
      20,
    );
    return routines.map((routine) => {
      const agent = routine.agentId ? (agentsById.get(routine.agentId) ?? null) : null;
      const recent = recentByRoutine.get(routine.id) ?? [];
      const last = recent[0] ?? null;
      const streak = failStreak(recent);
      let folder: string | null = null;
      if (agent) {
        if (routine.cwd?.trim()) {
          folder = this.routineFolder(routine, agent);
        } else if (firstPlaceByAgent.has(agent.id)) {
          folder = firstPlaceByAgent.get(agent.id) ?? null;
        } else {
          folder = this.core.firstPlace(agent.places);
          firstPlaceByAgent.set(agent.id, folder);
        }
      }
      const own = ownPtysByRoutine.get(routine.id) ?? new Set<string>();
      const liveStatus = liveStatusByRoutine.get(routine.id);
      const stillRunning = Boolean(liveStatus?.running);
      const needsInput = Boolean(liveStatus?.needsInput);
      const copyOwned = routine.copy ? Boolean(ownedCopyPath(this.copyOwner(routine.id), routine.copy.path)) : true;
      const workspaceName = folder ? (workspaces.find((ws) => isPathInside(ws.path, folder))?.name ?? path.basename(folder)) : null;
      return {
        ...routine,
        agentName: agent?.name ?? null,
        issues: this.routineIssues(routine, agent, { engineIssueByAgentEngine, folder }),
        stillRunning,
        needsInput,
        description: describeSchedule(routine.schedule),
        nextFires: routine.enabled ? nextFireTimes(routine.schedule, now, 3).map((date) => date.toISOString()) : [],
        lastRun: last ? this.core.view(last) : null,
        recentRuns: recent.slice(0, ROUTINE_RECENT_RUNS).map((run) => this.core.view(run)),
        copyOwned,
        workspaceName,
        failStreak: streak,
        failing: streak >= ROUTINE_FAILING,
        writers: !routine.isolated && folder ? this.turns.writersNow(folder, own) : [],
        waiting: this.turns.waiting("routine", routine.id),
      };
    });
  }

  previewSchedule(schedule: Schedule): SchedulePreview {
    const valid = isScheduleValid(schedule);
    return {
      valid,
      description: describeSchedule(schedule),
      next: valid ? nextFireTimes(schedule, this.core.now(), 3).map((date) => date.toISOString()) : [],
    };
  }

  saveRoutine(input: RoutineInput): Routine {
    const name = input.name?.trim() ?? "";
    if (!name) throw new Error("Give the routine a name.");
    if (!input.agentId?.trim() || !this.core.store.getAgent(input.agentId)) throw new Error("Pick an agent for the routine.");
    const schedule: Schedule =
      input.schedule?.kind === "cron"
        ? { kind: "cron", expr: input.schedule.expr.trim().replace(/\s+/g, " ") }
        : { kind: "every", minutes: Math.round(Number(input.schedule?.minutes)) };
    if (!isScheduleValid(schedule)) {
      throw new Error(schedule.kind === "cron" ? "That cron expression is not valid (five fields, local time)." : "Intervals must be at least 5 minutes.");
    }
    if (!input.prompt?.trim()) throw new Error("Write the routine's prompt.");
    const existing = input.id ? this.core.store.getRoutine(input.id) : null;
    // A new routine gets the default limit; a saved one keeps its own (none, for one saved before limits).
    const timeoutMinutes =
      input.timeoutMinutes === null
        ? null
        : input.timeoutMinutes !== undefined
          ? Math.round(Number(input.timeoutMinutes))
          : existing
            ? existing.timeoutMinutes
            : DEFAULT_ROUTINE_TIMEOUT_MINUTES;
    if (timeoutMinutes !== null && !isRoutineTimeoutValid(timeoutMinutes)) throw new Error("Time limits must be between 5 minutes and 7 days.");
    if (existing?.copy && existing.agentId !== input.agentId) {
      throw new Error("Apply or discard the routine's copy before changing its agent.");
    }
    const chosenAgent = this.core.store.getAgent(input.agentId)!;
    const sameAgent = !existing || existing.agentId === input.agentId;
    let nextCwd: string | undefined;
    if (input.cwd === undefined) {
      nextCwd = sameAgent ? existing?.cwd : undefined;
    } else if (input.cwd && input.cwd.trim()) {
      const resolved = path.resolve(input.cwd.trim());
      if (!chosenAgent.places.some((place) => isPathInside(place, resolved))) {
        throw new Error(`That folder is not one of ${chosenAgent.name}'s allowed folders.`);
      }
      if (!isDirectory(resolved)) throw new Error(`This folder does not exist: ${resolved}`);
      nextCwd = resolved;
    } else {
      nextCwd = undefined;
    }
    if (existing?.copy && (existing.cwd ?? "") !== (nextCwd ?? "")) {
      throw new Error("Apply or discard the routine's copy before changing its folder.");
    }
    const isolated = typeof input.isolated === "boolean" ? input.isolated : (existing?.isolated ?? false);
    if (isolated) {
      const folder = this.routineFolder({ cwd: nextCwd }, chosenAgent);
      if (folder && !insideGitRepo(folder)) throw new Error("A separate copy needs the agent's folder to be in a git repository.");
    }
    const nextEngine = input.engine === undefined ? existing?.engine : input.engine?.trim() || undefined;
    const sameEngine = input.engine === undefined || nextEngine === existing?.engine;
    const nextModel = input.model === undefined ? (sameEngine ? existing?.model : undefined) : input.model?.trim() || undefined;
    const nextEffort = input.effort === undefined ? (sameEngine ? existing?.effort : undefined) : normalizeEffort(input.effort ?? undefined) || undefined;
    const nextMode = input.cliMode === undefined ? (sameEngine ? existing?.cliMode : undefined) : input.cliMode?.trim() || undefined;
    const nextOrch = input.agyOrchestrator === undefined ? (sameEngine ? existing?.agyOrchestrator : undefined) : normalizeAgyOrchestrator(input.agyOrchestrator);
    const routine: Routine = {
      id: existing?.id ?? this.core.freeId("routines", name, ".yaml", (id) => this.core.store.queryRuns({ routineId: id, limit: 1 }).length > 0),
      name,
      agentId: input.agentId,
      enabled: typeof input.enabled === "boolean" ? input.enabled : (existing?.enabled ?? true),
      schedule,
      prompt: input.prompt.trimEnd(),
      notify: typeof input.notify === "boolean" ? input.notify : (existing?.notify ?? true),
      timeoutMinutes,
      isolated,
      copy: existing?.copy ?? null,
      lastFiredAt: existing?.lastFiredAt ?? null,
      lastMissedAt: existing?.lastMissedAt ?? null,
      skippedSlots: existing?.skippedSlots ?? null,
      shareCheckout: typeof input.shareCheckout === "boolean" ? input.shareCheckout : (existing?.shareCheckout ?? false),
      ...(nextCwd ? { cwd: nextCwd } : {}),
      ...(nextEngine ? { engine: nextEngine } : {}),
      ...(nextModel ? { model: nextModel } : {}),
      ...(nextEffort ? { effort: nextEffort } : {}),
      ...(nextMode ? { cliMode: nextMode } : {}),
      ...(nextOrch ? { agyOrchestrator: nextOrch } : {}),
    };
    return this.saveSchedule(routine, existing);
  }

  /** The editor and the list toggle must agree on paused work and the first eligible slot. */
  private saveSchedule(routine: Routine, previous: Routine | null): Routine {
    const rescheduled = !previous || JSON.stringify(previous.schedule) !== JSON.stringify(routine.schedule);
    if (rescheduled || (routine.enabled && !previous?.enabled)) {
      routine.lastFiredAt = this.core.now().toISOString();
      routine.lastMissedAt = null;
    }
    this.core.store.writeRoutine(routine);
    if (!routine.enabled && previous?.enabled) this.turns.cancel("routine", routine.id);
    this.core.emit("routines");
    return routine;
  }

  private async settleCopy<T>(id: string, change: () => Promise<T>): Promise<T> {
    if (this.settling.has(id)) throw new Error("Wait for the previous change to this routine's copy to finish.");
    if (this.launching.has(id)) throw new Error("Wait for this routine to finish starting.");
    this.settling.add(id);
    try {
      return await change();
    } finally {
      this.settling.delete(id);
    }
  }

  deleteRoutine(id: string): Promise<Deleted> {
    return this.settleCopy(id, () => this.deleteNow(id));
  }

  private async deleteNow(id: string): Promise<Deleted> {
    const routine = this.core.store.getRoutine(id);
    const file = this.core.store.pathOf("routine", id);
    if (!routine || !file) throw new Error("That routine no longer exists.");
    for (const session of this.core.live.values()) {
      if (session.routineId === id && session.runId) await this.core.stopRun(session.runId);
    }
    this.turns.cancel("routine", id);
    const copy = routine.copy;
    const owner = this.copyOwner(id);
    const owned = copy ? ownedCopyPath(owner, copy.path) : null;
    const agent = routine.agentId ? this.core.store.getAgent(routine.agentId) : null;
    const trusted = copy && owned ? await this.repoTrusted(routine, agent, copy) : false;
    const locked = copy && owned?.real && trusted ? await lockCopy(copy, owner).catch(() => false) : false;
    let bin: Bin;
    try {
      bin = this.core.trash.stash(owned?.real ? [file, owned.real] : [file], copy && owned && trusted ? { kind: "copy", taskId: owner.taskId, copy } : undefined, {
        keepIfTaken: owned?.real ? [owned.real] : [],
      });
    } catch (error) {
      if (copy && locked) await unlockCopy(copy, owner).catch(() => undefined);
      throw error;
    }
    this.core.emit("routines");
    const deleted = this.core.keepForUndo(
      bin,
      () => {
        if (copy && locked) void unlockCopy(copy, owner).catch(() => undefined);
        this.sayKeptAside(routine, bin);
        this.core.emit("routines");
      },
      copy && owned ? () => (this.core.store.getRoutine(id) ? undefined : removeCopy(copy, owner, trusted).catch(() => undefined)) : undefined,
    );
    return copy && !owned ? { ...deleted, copyLeft: true } : deleted;
  }

  /** Everything an isolated routine's separate copy changed since it started, as a patch and file list. */
  async copyDiff(id: string): Promise<CopyReview> {
    const routine = this.core.store.getRoutine(id);
    if (!routine) throw new Error("That routine no longer exists.");
    if (!routine.copy) throw new Error("This routine has no separate copy.");
    const owner = this.copyOwner(id);
    if (!ownedCopyPath(owner, routine.copy.path)?.real) {
      throw new Error("This routine's copy is not in VibeForge's worktrees folder, so it was left alone.");
    }
    const agent = routine.agentId ? this.core.store.getAgent(routine.agentId) : null;
    if (!(await this.repoTrusted(routine, agent, routine.copy))) {
      throw new Error("This routine's copy names another repository, so it was left alone.");
    }
    return copyReview(routine.copy, owner);
  }

  /**
   * Bring an isolated routine copy's changes into its folder as uncommitted edits, optionally
   * skipping unticked files. A clean apply removes the copy (or nothing to apply); with conflicts,
   * unticked files or ignored files the copy stays, and remembers what came in.
   */
  applyCopy(id: string, skip?: readonly string[]): Promise<ApplyResult> {
    return this.settleCopy(id, () => this.applyNow(id, skip));
  }

  private async applyNow(id: string, skip?: readonly string[]): Promise<ApplyResult> {
    const routine = this.core.store.getRoutine(id);
    if (!routine) throw new Error("That routine no longer exists.");
    if (!routine.copy) throw new Error("This routine has no separate copy.");
    if (this.routineStillRunning(id)) throw new Error("Stop the routine before applying its changes.");
    const agent = routine.agentId ? this.core.store.getAgent(routine.agentId) : null;
    if (!(await this.repoTrusted(routine, agent, routine.copy))) throw new Error("This routine's copy names another repository, so it was left alone.");
    const owner = this.copyOwner(id);
    const patch = await copyPatch(routine.copy, owner);
    const offline = Boolean(this.core.options.host.isStrictOffline?.() || this.core.store.readSettings().security.strictOffline);
    const { result, applied } = await applyCopyFiles(routine.copy, patch, { skip, offline });
    const left = result.conflicts.length || result.stayed ? [] : await leftInCopy(routine.copy);
    if (left.length) result.left = { folder: routine.copy.path, files: left };
    // Only the routine's record of its copy is written: an edit made while Apply ran stands, and a
    // routine deleted meanwhile isn't brought back.
    const current = this.core.store.getRoutine(id);
    if (!result.conflicts.length && !result.stayed && !left.length) {
      await removeCopy(routine.copy, owner);
      this.core.store.writeRoutineState(id, { copy: null });
    } else if (current?.copy && path.resolve(current.copy.path) === path.resolve(routine.copy.path)) {
      // The copy stays, and remembers what came in: the next Apply leaves that be.
      this.core.store.writeRoutineState(id, { copy: { ...current.copy, applied } });
    }
    this.core.emit("routines");
    if (result.pulled) this.core.emit("workspaces");
    return result;
  }

  /** Throw an isolated routine's copy away, with Undo support. */
  discardCopy(id: string): Promise<Deleted> {
    return this.settleCopy(id, () => this.discardNow(id));
  }

  private async discardNow(id: string): Promise<Deleted> {
    const routine = this.core.store.getRoutine(id);
    if (!routine) throw new Error("That routine no longer exists.");
    if (this.routineStillRunning(id)) throw new Error("Stop the routine before discarding its copy.");
    const copy = routine.copy;
    const owner = this.copyOwner(id);
    const owned = copy ? ownedCopyPath(owner, copy.path) : null;
    const agent = routine.agentId ? this.core.store.getAgent(routine.agentId) : null;
    const trusted = copy && owned ? await this.repoTrusted(routine, agent, copy) : false;
    const locked = copy && owned?.real && trusted ? await lockCopy(copy, owner).catch(() => false) : false;
    let bin: Bin;
    try {
      // A copy the routine made again before Undo (it ran since) keeps its folder: the old one's files
      // are then kept beside it, never thrown away with the bin.
      bin = this.core.trash.stash(owned?.real ? [owned.real] : [], copy && owned && trusted ? { kind: "copy", taskId: owner.taskId, copy } : undefined, {
        keepIfTaken: owned?.real ? [owned.real] : [],
      });
    } catch (error) {
      if (copy && locked) await unlockCopy(copy, owner).catch(() => undefined);
      throw error;
    }
    this.core.store.writeRoutineState(id, { copy: null });
    this.core.emit("routines");
    const deleted = this.core.keepForUndo(
      bin,
      (restored) => {
        if (copy && locked) void unlockCopy(copy, owner).catch(() => undefined);
        this.sayKeptAside(routine, bin);
        const now = this.core.store.getRoutine(id);
        const back = copy !== null && now !== null && !now.copy && (!owned?.real || restored.includes(owned.real));
        if (back) this.core.store.writeRoutineState(id, { copy });
        else if (copy && owned && !now && restored.length) void removeCopy(copy, owner, trusted).catch(() => undefined);
        this.core.emit("routines");
      },
      copy && owned
        ? () =>
            this.core.store.getRoutine(id)?.copy || (owned.real && this.core.trash.holds(owned.real))
              ? undefined
              : removeCopy(copy, owner, trusted).catch(() => undefined)
        : undefined,
    );
    return copy && !owned ? { ...deleted, copyLeft: true } : deleted;
  }

  /** Undo found a new copy in the old one's folder: the old one's files were kept beside it, and the person is told where. */
  private sayKeptAside(routine: Routine, bin: Bin): void {
    for (const { at } of bin.keptAside ?? []) {
      this.core.options.host.notify({ title: routine.name, body: `The copy couldn't go back to its folder, as a new copy is there now. Its files are in ${at}.`, routineId: routine.id });
    }
  }

  setRoutineEnabled(id: string, enabled: boolean): Routine {
    const routine = this.core.store.getRoutine(id);
    if (!routine) throw new Error("That routine no longer exists.");
    return this.saveSchedule({ ...routine, enabled }, routine);
  }

  /**
   * Run a routine now. Like a due slot, it waits its turn while another coding CLI is busy in the
   * agent's folder, unless `now`, `isolated`, or the routine's `shareCheckout` says to start anyway.
   */
  async runRoutineNow(id: string, size: TermSize = {}, now = false): Promise<Launched | Queued> {
    await this.core.settled;
    const routine = this.core.store.getRoutine(id);
    if (!routine) throw new Error("That routine no longer exists.");
    const agent = this.core.store.getAgent(routine.agentId);
    if (!agent) throw new Error("The routine's agent no longer exists.");
    const requestedEngine = routine.engine?.trim() || agent.engine;
    const requestedModel = routine.model?.trim() || (!routine.engine?.trim() ? agent.model : undefined);
    const target = this.core.resolveLaunchTarget({
      engineId: requestedEngine,
      model: requestedModel,
      fromAgent: !routine.engine?.trim(),
    });
    const engine = this.core.resolveEngine(target.engineId, { model: target.model });
    const decision = decideRunNow({
      allowRoutines: agent.allowRoutines,
      engineAvailable: Boolean(engine),
      previousStillRunning: this.routineStillRunning(routine.id) || this.launching.has(routine.id),
    });
    if (!decision.ok) {
      throw new Error(
        decision.reason === "disallowed"
          ? `${agent.name} does not allow routines. Turn it on in the agent's settings.`
          : decision.reason === "engine-missing"
            ? this.core.engineMissingText(target.engineId)
            : "The previous run of this routine is still going.",
      );
    }
    return this.fire(routine.id, null, size, now);
  }

  /** Stop a routine waiting for its folder. A due slot that was waiting is let go, as if missed. */
  cancelWait(id: string): void {
    const waited = this.turns.waiting("routine", id);
    this.turns.cancel("routine", id);
    if (waited) this.core.store.writeRoutineState(id, { lastFiredAt: this.core.now().toISOString() });
    this.core.emit("routines");
  }

  /**
   * Start a routine in the agent's first folder (or its own copy when `isolated` is on), taking
   * its turn there when sharing the checkout.
   */
  private async fire(id: string, scheduledAt: string | null, size: TermSize, now = false): Promise<Launched | Queued> {
    // One start of a routine at a time, whoever asks: Run now pressed twice, or a due slot coming
    // while Run now starts it, launches it once. The slot is left for the next tick, which finds it running.
    if (this.settling.has(id)) {
      // Leave a due slot for the next tick, just as for a launch already in progress.
      if (scheduledAt) return { queued: true, behind: [] };
      throw new Error("Wait for the previous change to this routine's copy to finish.");
    }
    if (this.launching.has(id)) {
      if (scheduledAt) return { queued: true, behind: [] };
      throw new Error("The previous run of this routine is still going.");
    }
    this.launching.add(id);
    try {
      return await this.fireOnce(id, scheduledAt, size, now);
    } finally {
      this.launching.delete(id);
    }
  }

  private async fireOnce(id: string, scheduledAt: string | null, size: TermSize, now: boolean): Promise<Launched | Queued> {
    const found = this.core.store.getRoutine(id);
    const agent = found ? this.core.store.getAgent(found.agentId) : null;
    if (!found || !agent) throw new Error("That routine no longer exists.");
    const cwd = this.routineFolder(found, agent);
    if (!cwd) throw new Error(`None of ${agent.name}'s allowed folders exist any more.`);
    const protectedHit = matchProtectedPath(cwd, this.core.store.readSettings().security.protectedPaths, { resolveSymlinks: true });
    if (protectedHit) {
      this.core.options.host.audit?.({
        category: "policy",
        action: "protected-path",
        outcome: "denied",
        summary: `Blocked routine "${found.name}" in protected folder (${protectedHit}).`,
      });
      throw new Error("Blocked by Protected Paths in Settings → Security.");
    }
    if (found.isolated) {
      this.turns.cancel("routine", id);
      // As in the folder's turn below: a slot is only started for a routine still on, still allowed,
      // not running, and whose slot nobody used up while this one was decided.
      if (scheduledAt && this.slotGone(found, agent, scheduledAt)) return { queued: true, behind: [] };
      if (scheduledAt && !this.core.store.writeRoutineState(id, { lastFiredAt: scheduledAt })) return { queued: true, behind: [] };
      return this.launchRoutine(found, agent, size);
    }
    return this.turns.withFolderLock(cwd, async () => {
      const routine = this.core.store.getRoutine(id);
      const currentAgent = routine ? this.core.store.getAgent(routine.agentId) : null;
      if (!routine || !currentAgent) return { queued: true, behind: [] };
      if (scheduledAt && this.slotGone(routine, currentAgent, scheduledAt)) {
        this.turns.cancel("routine", id);
        return { queued: true, behind: [] };
      }
      const busy = now || routine.shareCheckout || routine.isolated ? [] : await this.turns.busyIn(cwd);
      if (busy.length) {
        const first = !this.turns.waiting("routine", id);
        this.turns.enqueue({
          kind: "routine",
          id,
          folder: cwd,
          slot: scheduledAt,
          start: () => this.fire(id, scheduledAt && this.slotAfterWait(id, scheduledAt), size),
          failed: (message) => scheduledAt
            ? this.failedStart(routine, currentAgent, message, this.slotAfterWait(id, scheduledAt))
            : this.tell(routine, message, cwd),
        });
        // A due slot is nobody's click: say once that it is waiting, and for whom.
        if (first && scheduledAt) this.tell(routine, `waiting for ${busy.map((writer) => writer.label).join(", ")} to finish`, cwd);
        this.core.emit("routines");
        return { queued: true, behind: busy.map((writer) => writer.label) };
      }
      this.turns.cancel("routine", id);
      // Use up the slot first so a failed start never hot-loops on every tick.
      if (scheduledAt && !this.core.store.writeRoutineState(id, { lastFiredAt: scheduledAt })) return { queued: true, behind: [] };
      return this.launchRoutine(routine, currentAgent, size);
    });
  }

  /** A due slot that is no longer this routine's to start: paused, disallowed, running, or used up meanwhile. */
  private slotGone(routine: Routine, agent: Agent, scheduledAt: string): boolean {
    return !routine.enabled || !agent.allowRoutines || this.routineStillRunning(routine.id) || firedAtOrAfter(routine.lastFiredAt, new Date(scheduledAt));
  }

  /**
   * The slot a routine that waited for its folder stands for once it starts: the newest one due by
   * then. A wait that ran past the next slot is one run, not one for each slot it waited through.
   */
  private slotAfterWait(id: string, lined: string): string {
    const routine = this.core.store.getRoutine(id);
    const latest = routine ? mostRecentSlot(routine.schedule, this.core.now())?.toISOString() : undefined;
    return latest && latest > lined ? latest : lined;
  }

  /** A due slot that failed to start after waiting for its folder. */
  private failedStart(routine: Routine, agent: Agent, message: string, scheduledAt: string): void {
    const current = this.core.store.getRoutine(routine.id);
    // Deleted while it waited: nothing to record it against.
    if (!current) return;
    if (current.lastFiredAt !== scheduledAt) {
      this.core.store.writeRoutineState(routine.id, { lastFiredAt: scheduledAt });
      this.core.emit("routines");
    }
    const latest = this.core.store.queryRuns({ routineId: routine.id, limit: 1 })[0];
    if (!latest || latest.startedAt < scheduledAt) this.recordFailedStart(current, agent, message);
    // A spawn that failed has its run already.
    else this.core.notifyFinished(latest);
  }

  /** Before launch only the folder is known. A running routine has its workspace even in a separate copy. */
  tell(routine: Routine, body: string, source: string | RunMeta): void {
    if (!this.core.store.readSettings().notify || !routine.notify) return;
    const workspace = typeof source === "string" ? this.workspaceFor(source) : this.core.workspaceById(source.workspaceId);
    if (workspace?.muted) return;
    const target = typeof source === "string" ? { title: routine.name } : { title: source.title, runId: source.id };
    this.core.options.host.notify({ ...target, body, routineId: routine.id });
  }

  /**
   * Something went into a routine's pane (a person typing, Viby, a chat message, another CLI's
   * message). A question it waited on counts as answered, and the turn after it is watched. Its
   * time limit stays where it was.
   */
  onPaneInput(ptyId: string, data: string): void {
    const typed = typedIn(data);
    if (!typed) return;
    this.pruneInactive();
    for (const [runId, entry] of this.activeRuns) {
      if (entry.ptyId !== ptyId) continue;
      const now = this.core.now().getTime();
      // Without its words, a message to another CLI of this kind in this folder could be taken for this one.
      const words = typed.split(/[\r\n]/).map((line) => line.trim()).find((line) => line.length >= WORDS_MIN) ?? "";
      const sent = /[\r\n]/.test(typed);
      if (sent) Object.assign(entry, { submittedAt: now, submitted: words });
      if (entry.parkedAt !== null) {
        if (!sent) break;
        Object.assign(entry, { parkedAt: null, resumedAt: now, turnSince: now, words, quietAfter: now });
        this.armRun(runId, false);
        break;
      }
      const question = entry.question;
      if (!question) break;
      // A question detected in the CLI log waits until the user submits their reply (Enter), not the first typed character.
      if (question.fromLog && !sent) break;
      this.leaveQuestion(runId, entry, now);
      // A turn that ended on a question goes on in a new turn: watch that one in the log.
      if (question.fromLog) {
        entry.turnSince = now;
        entry.words = words;
      }
      entry.quietAfter = now;
      this.armRun(runId, false);
      break;
    }
  }

  /**
   * Decide every routine's slot. One tick at a time: a tick asked for while one runs (the clock's,
   * and the one after a resume from sleep) gets that one's answer instead of deciding again.
   */
  tick(now: Date = this.core.now()): Promise<TickResult[]> {
    if (this.ticking) return this.ticking;
    const run = this.tickOnce(now).finally(() => {
      if (this.ticking === run) this.ticking = null;
    });
    this.ticking = run;
    return run;
  }

  private async tickOnce(now: Date): Promise<TickResult[]> {
    await this.core.settled;
    this.pruneInactive();
    if (this.activeRuns.size) {
      await this.messages.pump();
      // Give any screen reader resolved by pump() a turn to inspect and schedule exit before timeout/slot checks.
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await this.finishParked();
    await this.enforceTimeouts(now);
    const results: TickResult[] = [];
    for (const { id } of this.core.store.listRoutines()) {
      // Read again for each decision: an earlier routine's start can wait (on its folder, on a launch),
      // and a pause, an edit or a delete made meanwhile must stand. One deleted meanwhile is skipped.
      const routine = this.core.store.getRoutine(id);
      if (!routine) continue;
      const agent = routine.agentId ? this.core.store.getAgent(routine.agentId) : null;
      const engine = agent
        ? (() => {
            const requestedEngine = routine.engine?.trim() || agent.engine;
            const requestedModel = routine.model?.trim() || (!routine.engine?.trim() ? agent.model : undefined);
            const target = this.core.resolveLaunchTarget({
              engineId: requestedEngine,
              model: requestedModel,
              fromAgent: !routine.engine?.trim(),
            });
            return this.core.resolveEngine(target.engineId, { model: target.model });
          })()
        : null;
      const last = this.core.store.queryRuns({ routineId: routine.id, limit: 1 })[0] ?? null;
      const decision = decideRoutineTick({
        now,
        appStartedAt: this.core.options.appStartedAt,
        enabled: routine.enabled,
        allowRoutines: agent ? agent.allowRoutines : false,
        engineAvailable: Boolean(engine),
        schedule: routine.schedule,
        lastFiredAt: routine.lastFiredAt,
        lastMissedAt: routine.lastMissedAt,
        previousStillRunning: this.routineStillRunning(routine.id),
        previousEndedAt: last?.endedAt ?? null,
        lastRunStartedAt: last?.startedAt ?? null,
      });
      const result: TickResult = { routineId: routine.id, decision };
      results.push(result);
      // Everything written below is the scheduler's own record (writeRoutineState): never the
      // routine's file, and nothing for a routine that is gone.
      if (decision.action === "skip" && decision.reason === "still-running" && decision.scheduledAt) {
        this.recordSkipped(routine, decision.scheduledAt, last);
      } else if (decision.action === "miss") {
        // Already queued behind a busy CLI: keep its wait instead of marking it missed while waiting.
        if (this.turns.waiting("routine", routine.id)) continue;
        if (routine.lastMissedAt !== decision.scheduledAt) {
          this.core.store.writeRoutineState(routine.id, { lastMissedAt: decision.scheduledAt, lastFiredAt: decision.scheduledAt });
          this.core.emit("routines");
        }
      } else if (decision.action === "fire" && agent) {
        // Already in line for its folder: it starts from there.
        if (this.turns.waiting("routine", routine.id)) continue;
        // A slot written off as missed, and saved as fired, runs late after all (a routine that
        // fires rarely): it is given back first, and no longer shown as missed.
        if (routine.lastMissedAt === decision.scheduledAt) {
          this.core.store.writeRoutineState(routine.id, { lastMissedAt: null, lastFiredAt: new Date(Date.parse(decision.scheduledAt) - 1).toISOString() });
        }
        try {
          await this.fire(routine.id, decision.scheduledAt, {});
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result.error = message;
          // Deleted while it started: nothing to record it against.
          const current = this.core.store.getRoutine(routine.id);
          if (current) {
            if (current.lastFiredAt !== decision.scheduledAt) this.core.store.writeRoutineState(routine.id, { lastFiredAt: decision.scheduledAt });
            // A spawn failure has already recorded its run, and says which; a missing folder or CLI fails
            // before there is one, so record it here or the slot would pass with nothing to show for it.
            const recorded = error instanceof RoutineStartFailed && error.runId ? this.core.store.getRun(error.runId) : null;
            if (recorded) this.core.notifyFinished(recorded);
            else this.recordFailedStart(current, agent, message);
          }
        }
        this.core.emit("routines");
      }
    }
    return results;
  }

  private async launchRoutine(routine: Routine, agent: Agent, size: TermSize): Promise<Launched> {
    const folder = this.routineFolder(routine, agent);
    if (!folder) throw new Error(`None of ${agent.name}'s allowed folders exist any more.`);
    const protectedPaths = this.core.store.readSettings().security.protectedPaths;
    const protectedHit = matchProtectedPath(folder, protectedPaths, { resolveSymlinks: true });
    if (protectedHit) {
      this.core.options.host.audit?.({
        category: "policy",
        action: "protected-path",
        outcome: "denied",
        summary: `Blocked routine "${routine.name}" in protected folder (${protectedHit}).`,
      });
      throw new Error("Blocked by Protected Paths in Settings → Security.");
    }
    const workspace = this.workspaceFor(folder);
    let cwd = folder;
    let workingCopy: { path: string; of: string } | null = null;
    let setupCommand: string | null = null;
    let setupNotes: string[] = [];
    let made: WorkingCopy | null = null;
    if (routine.isolated) {
      const previous = await this.freshCopyFor(routine, agent);
      const prepared = await this.tasks.ensureCopy(
        this.copyId(routine.id),
        folder,
        previous,
        "This routine's copy is not in VibeForge's worktrees folder, so it was left alone.",
        "This routine's copy names another repository, so it was left alone.",
        // Its workspace's "when a copy is made" setting, as a task's copy has.
        workspace?.copySetup,
        (copy) => {
          this.core.store.writeRoutineState(routine.id, { copy });
          this.core.emit("routines");
        },
        protectedPaths,
      );
      cwd = prepared.cwd;
      setupCommand = prepared.setupCommand;
      setupNotes = prepared.warnings;
      workingCopy = { path: cwd, of: folder };
      if (prepared.created) made = prepared.copy;
    }
    const explicitOverride = Boolean(routine.engine && routine.engine !== agent.engine);
    const requestedModel = routine.model || (!explicitOverride ? agent.model : undefined);
    const requestedEffort = routine.effort || (!explicitOverride ? agent.effort : undefined);
    const requestedCliMode = routine.cliMode || (!explicitOverride ? agent.cliMode : undefined);
    const target = this.core.resolveLaunchTarget({ engineId: routine.engine || agent.engine, fromAgent: !explicitOverride, model: requestedModel });
    const engine = this.core.requireEngine(target.engineId, { model: target.model });
    const resolvedAgy = resolveAgyOrchestratorLaunch(engine.row, {
      explicit: routine.agyOrchestrator,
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
    const promptText = this.core.preambleFor(agent, routine.prompt, null, workingCopy);
    // Deleted while its copy was made: it isn't started for nobody, and the copy made just now goes.
    if (!this.core.store.getRoutine(routine.id)) {
      if (made) await removeCopy(made, this.copyOwner(routine.id)).catch(() => undefined);
      throw new Error("That routine no longer exists.");
    }
    const before = new Set(this.core.store.queryRuns({ routineId: routine.id, limit: 5 }).map((run) => run.id));
    let launched: Launched;
    try {
      launched = await this.core.launch({
        origin: "routine",
        title: `${agent.name} · ${routine.name}`,
        engine,
        cwd,
        prompt: routine.prompt,
        promptText,
        agentId: agent.id,
        routineId: routine.id,
        ...(workspace ? { workspaceId: workspace.id } : {}),
        model: target.model,
        effort: resolvedAgy.effort || undefined,
        cliMode: requestedCliMode,
        agyOrchestrator,
        setupCommand,
        setupNotes,
        ...size,
      });
    } catch (error) {
      // A spawn that failed has saved its run. Only this start can have made it (one start of a
      // routine at a time, see `launching`), so the failure names that run and no other.
      const recorded = this.core.store.queryRuns({ routineId: routine.id, limit: 5 }).find((run) => !before.has(run.id));
      throw new RoutineStartFailed(error instanceof Error ? error.message : String(error), recorded?.id ?? null);
    }
    this.watchLaunched(launched.runId, launched.ptyId, routine, promptText);
    return launched;
  }

  /**
   * The copy a routine's next run works in. One the last run left nothing in is removed, so the
   * next run starts from the folder as it is now instead of a copy that fell behind it; one with
   * changes stays, for Apply or Discard. Null when a new copy is to be made.
   */
  private async freshCopyFor(routine: Routine, agent: Agent): Promise<WorkingCopy | null> {
    const copy = routine.copy;
    if (!copy) return null;
    const owner = this.copyOwner(routine.id);
    if (!ownedCopyPath(owner, copy.path)?.real || !(await this.repoTrusted(routine, agent, copy))) return copy;
    try {
      const [patch, left] = await Promise.all([copyPatch(copy, owner), leftInCopy(copy)]);
      if (patch.trim() || left.length) return copy;
      await removeCopy(copy, owner);
    } catch {
      // Couldn't read it: keep it as it is.
      return copy;
    }
    this.core.store.writeRoutineState(routine.id, { copy: null });
    this.core.emit("routines");
    return null;
  }

  private watchLaunched(runId: string, ptyId: string, routine: Routine, sentText: string): void {
    if (!this.core.live.has(ptyId)) return;
    const words =
      sentText
        .split("\n")
        .map((line) => line.trim())
        .find(Boolean) ?? routine.prompt.slice(0, 80);
    this.clearActive(runId);
    const now = this.core.now().getTime();
    this.activeRuns.set(runId, {
      routineId: routine.id,
      ptyId,
      words,
      sent: sentText,
      startedAt: now,
      turnSince: now,
      quietAfter: now,
      pausedMs: 0,
      question: null,
      submittedAt: 0,
      submitted: "",
      parkedAt: null,
      resumedAt: null,
      unwatch: null,
      timer: null,
      questionNotified: false,
    });
    this.armRun(runId, true);
  }

  /** The routine's time limit in ms, or null for none. */
  private limitMs(routineId: string): number | null {
    const minutes = this.core.store.getRoutine(routineId)?.timeoutMinutes;
    return typeof minutes === "number" ? minutes * 60_000 : null;
  }

  /** When the run's time limit (or its question's) runs out, or null with no limit. */
  private deadline(entry: ActiveRoutineRun): number | null {
    const limit = this.limitMs(entry.routineId);
    if (limit === null) return entry.parkedAt === null ? null : entry.parkedAt + PARKED_MS;
    return entry.question ? entry.question.since + limit : entry.startedAt + entry.pausedMs + limit;
  }

  /** Watch the run's turn again (from `turnSince`, its screen after `quietAfter`) unless it is parked, and set its time limit. */
  private armRun(runId: string, initial: boolean): void {
    const entry = this.activeRuns.get(runId);
    if (!entry) return;
    entry.unwatch?.();
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    entry.unwatch =
      entry.parkedAt !== null
        ? null
        : this.messages.watchRoutineTurn(entry.ptyId, {
            words: entry.words,
            sent: entry.sent,
            since: entry.turnSince - 1,
            quietAfter: entry.quietAfter,
            ...(initial ? { stuckMs: ROUTINE_STUCK_MS } : {}),
            onTurn: (info) => this.handleTurn(runId, info),
          });
    const deadline = this.deadline(entry);
    if (deadline === null) return;
    const delay = Math.max(10, deadline - this.core.now().getTime());
    entry.timer = setTimeout(() => void this.enforceTimeouts(this.core.now()), delay);
    entry.timer.unref?.();
  }

  private async handleTurn(
    runId: string,
    info: { reply: string | null; fromScreen: boolean; screen: string; hasLogReader: boolean },
  ): Promise<void> {
    const entry = this.activeRuns.get(runId);
    if (!entry) return;
    entry.unwatch = null;
    const session = this.core.live.get(entry.ptyId);
    const run = this.core.store.getRun(runId);
    if (!session || !run || run.status !== "running") {
      this.clearActive(runId);
      return;
    }
    const now = this.core.now().getTime();
    const verdict = classifyRoutineTurn({ reply: info.reply, screen: info.screen, fromScreen: info.fromScreen, hasLogReader: info.hasLogReader });
    if (verdict === "question") {
      // A turn the log says ended on a question is a new question, even while an older one showed.
      if (!info.fromScreen && entry.question) this.leaveQuestion(runId, entry, now);
      entry.resumedAt = null;
      this.enterQuestion(runId, entry, !info.fromScreen, now);
      // Keep watching: an answer that comes some other way, or the turn going on, is seen too.
      if (!info.fromScreen) {
        entry.turnSince = now;
        entry.words = "";
      }
      entry.quietAfter = now;
      this.armRun(runId, false);
      return;
    }
    if (verdict === "working") {
      // Quiet, but not asking anything: never ended on its screen. A question it showed there is
      // gone; one its log ended the turn with stands until something is sent in.
      if (entry.question && !entry.question.fromLog) this.leaveQuestion(runId, entry, now);
      const quietAt = Date.parse(session.quietAt ?? "");
      entry.quietAfter = Number.isFinite(quietAt) ? Math.max(quietAt, entry.quietAfter) : now;
      this.armRun(runId, false);
      return;
    }
    // The log says the watched turn ended. A line sent in since then that the CLI is working on is a
    // turn of its own: wait for that one to end instead.
    if (entry.submittedAt > entry.turnSince && session.working) {
      if (entry.question) this.leaveQuestion(runId, entry, now);
      entry.turnSince = entry.submittedAt;
      entry.words = entry.submitted;
      entry.quietAfter = now;
      this.armRun(runId, false);
      return;
    }
    // A task it handed out still reports back here, or an answer comes: ended now, that would have
    // nowhere to go. It stays open (its time limit still counts), and what comes starts a turn of its own.
    if (this.core.expectsReply(entry.ptyId)) {
      this.park(runId, entry, now);
      return;
    }
    await this.finish(runId, entry);
  }

  private async finish(runId: string, entry: ActiveRoutineRun): Promise<void> {
    this.clearActive(runId);
    await this.core.endRunWithResult(runId, { status: "exited", exitCode: 0, result: "finished" });
    await this.core.waitForExit(entry.ptyId, 200);
  }

  /** Its turn is over, and watched again that would only end at once: the next thing to go in starts the turn that is watched. */
  private park(runId: string, entry: ActiveRoutineRun, now: number): void {
    this.leaveQuestion(runId, entry, now);
    entry.parkedAt = now;
    entry.resumedAt = null;
    this.armRun(runId, false);
  }

  /** Ends the runs that only waited for something still to come, once nothing is: it was withdrawn, or the CLI it was to come from closed. */
  private async finishParked(): Promise<void> {
    const now = this.core.now().getTime();
    for (const [runId, entry] of [...this.activeRuns]) {
      const session = this.core.live.get(entry.ptyId);
      if (!session || session.working) continue;
      // What went in never started a turn, so there is none to wait for.
      if (entry.resumedAt !== null && now - entry.resumedAt >= RESUME_MS && !(Date.parse(session.quietAt ?? "") > entry.resumedAt)) this.park(runId, entry, now);
      if (entry.parkedAt !== null && !this.core.expectsReply(entry.ptyId)) await this.finish(runId, entry);
    }
  }

  /** The run waits on a question: the pane shows it, the person hears once, and its time limit pauses. */
  private enterQuestion(runId: string, entry: ActiveRoutineRun, fromLog: boolean, now: number): void {
    if (!entry.question) entry.question = { since: now, fromLog };
    else if (fromLog) entry.question.fromLog = true;
    const session = this.core.live.get(entry.ptyId);
    if (session && !session.needsInput) this.core.live.set(entry.ptyId, { ...session, needsInput: true });
    const run = this.core.store.getRun(runId);
    if (run && run.result !== "question") this.core.store.saveRun({ ...run, result: "question" });
    if (!entry.questionNotified) {
      entry.questionNotified = true;
      const routine = this.core.store.getRoutine(entry.routineId);
      if (routine && run) {
        this.tell(routine, "waiting on a question", run);
        this.onQuestion?.({
          ptyId: entry.ptyId,
          runId,
          workspaceId: session?.workspaceId ?? null,
          agentId: routine.agentId ?? null,
          name: routine.name,
          prompt: routine.prompt,
        });
      }
    }
    this.core.emit("live", "runs", "routines");
  }

  /** The question was answered (or went away): the time it waited isn't counted against the limit. */
  private leaveQuestion(runId: string, entry: ActiveRoutineRun, now: number): void {
    if (!entry.question) return;
    entry.pausedMs += Math.max(0, now - entry.question.since);
    entry.question = null;
    entry.questionNotified = false;
    const session = this.core.live.get(entry.ptyId);
    if (session?.needsInput) this.core.live.set(entry.ptyId, { ...session, needsInput: false });
    const run = this.core.store.getRun(runId);
    if (run?.result === "question") this.core.store.saveRun({ ...run, result: undefined });
    this.core.emit("live", "runs", "routines");
  }

  /**
   * Ends routine runs past their time limit: one working that long hit its limit (a failure); one
   * whose question waited that long ends stuck on a question (not a failure, and its next slot
   * runs as usual). A routine without a limit is left open.
   */
  private async enforceTimeouts(now: Date): Promise<void> {
    this.pruneInactive();
    for (const session of [...this.core.live.values()]) {
      if (!session.runId) continue;
      const run = this.core.store.getRun(session.runId);
      if (!run || run.origin !== "routine" || !run.routineId || run.status !== "running") continue;
      if (run.result === "timeout" || run.result === "stuck") {
        await this.core.waitForExit(session.ptyId, 200);
        continue;
      }
      const entry = this.activeRuns.get(run.id);
      // Not watched (it can't be told when its question came): left for the person.
      if (!entry && run.result === "question") continue;
      const limit = this.limitMs(run.routineId);
      const deadline = entry ? this.deadline(entry) : limit === null ? null : Date.parse(run.startedAt) + limit;
      if (deadline === null || !Number.isFinite(deadline) || now.getTime() < deadline) continue;
      if (entry && limit === null) {
        await this.finish(run.id, entry);
        continue;
      }
      const stuck = Boolean(entry?.question);
      const parked = entry ? entry.parkedAt !== null : false;
      this.clearActive(run.id);
      await this.core.endRunWithResult(
        run.id,
        stuck
          ? { status: "stopped", result: "stuck", error: "Ended after waiting on a question for its time limit." }
          : this.readsLog(run) && !parked
            ? { status: "stopped", result: "timeout", error: "Stopped after reaching its time limit." }
            : // Its turn's end can't be read, or was long ago, so the time limit is how it ends: not a failure.
              { status: "stopped", result: "limit", error: "Ended at its time limit." },
      );
      await this.core.waitForExit(session.ptyId, 200);
    }
    await this.core.whenIdle();
  }

  /** Whether VibeForge reads this run's CLI's own session log (so it can tell when a turn ends). */
  private readsLog(run: RunMeta): boolean {
    const engine = run.engine === LOCAL_ENGINE_ID ? (run.localHarness ?? "") : run.engine;
    const row = this.core.store.readEngineRows().find((item) => item.id === engine);
    return Boolean(engine && replyLogFor(engine, row?.bin ?? engine));
  }

  /**
   * A slot that came while the routine's last run was still open: used up and counted, so the
   * routine shows how many it skipped while that run stayed open.
   */
  private recordSkipped(routine: Routine, scheduledAt: string, last: RunMeta | null): void {
    if (firedAtOrAfter(routine.lastFiredAt, new Date(scheduledAt))) return;
    const runId = this.openRunOf(routine.id) ?? last?.id ?? "";
    const before = routine.skippedSlots;
    const count = before && before.runId === runId ? before.count + 1 : 1;
    this.core.store.writeRoutineState(routine.id, { lastFiredAt: scheduledAt, skippedSlots: { runId, count, lastAt: scheduledAt } });
    this.core.emit("routines");
  }

  private clearActive(runId: string): void {
    const entry = this.activeRuns.get(runId);
    if (!entry) return;
    this.activeRuns.delete(runId);
    entry.unwatch?.();
    if (entry.timer) clearTimeout(entry.timer);
  }

  private pruneInactive(): void {
    for (const [runId, entry] of this.activeRuns) {
      if (!this.core.live.has(entry.ptyId)) this.clearActive(runId);
    }
  }

  /** A routine that could not even start: a failed run, so Review shows why the slot passed. */
  private recordFailedStart(routine: Routine, agent: Agent, message: string): void {
    const started = this.core.now();
    const title = `${agent.name} · ${routine.name}`;
    const { id, dir } = allocateRunDir(this.core.options.dataRoot, started, title);
    const at = started.toISOString();
    const cwd = this.routineFolder(routine, agent) ?? agent.places[0] ?? "";
    const run: RunMeta = {
      id,
      origin: "routine",
      title,
      agentId: agent.id,
      routineId: routine.id,
      taskId: null,
      chatId: null,
      workspaceId: this.workspaceFor(cwd)?.id ?? null,
      engine: routine.engine?.trim() || agent.engine,
      argv: [],
      cwd,
      prompt: routine.prompt,
      startedAt: at,
      endedAt: at,
      status: "failed",
      exitCode: null,
      signal: null,
      stopRequested: false,
      openedAt: null,
      notifiedAt: null,
      dir,
      error: message,
      changes: null,
      gitStart: null,
      continuedFrom: null,
    };
    this.core.store.saveRun(run);
    this.core.notifyFinished(run);
    this.core.emit("runs");
  }

  private routineStillRunning(routineId: string): boolean {
    return this.openRunOf(routineId) !== null;
  }

  /** The routine's run that is live now, if any. */
  private openRunOf(routineId: string): string | null {
    for (const session of this.core.live.values()) {
      if (!session.runId) continue;
      const run = this.core.store.getRun(session.runId);
      if (run?.routineId === routineId) return run.id;
    }
    return null;
  }

  private routineIssues(
    routine: Routine,
    agent: Agent | null,
    cache?: { engineIssueByAgentEngine: Map<string, string | null>; folder: string | null },
  ): string[] {
    if (!agent) return ["The agent for this routine is gone."];
    const issues: string[] = [];
    if (!agent.allowRoutines) issues.push(`${agent.name} does not allow routines.`);
    const requestedEngine = routine.engine?.trim() || agent.engine;
    const requestedModel = routine.model?.trim() || (!routine.engine?.trim() ? agent.model : undefined);
    const engineCacheKey = `${requestedEngine}\0${requestedModel ?? ""}\0${routine.engine?.trim() ? "override" : "agent"}`;
    let engineIssue = cache?.engineIssueByAgentEngine.get(engineCacheKey);
    if (engineIssue === undefined) {
      const target = this.core.resolveLaunchTarget({
        engineId: requestedEngine,
        model: requestedModel,
        fromAgent: !routine.engine?.trim(),
      });
      engineIssue = this.core.resolveEngine(target.engineId, { model: target.model }) ? null : this.core.engineMissingText(target.engineId);
      cache?.engineIssueByAgentEngine.set(engineCacheKey, engineIssue);
    }
    if (engineIssue) issues.push(engineIssue);
    const folder = cache ? cache.folder : this.routineFolder(routine, agent);
    if (!folder) issues.push("None of the agent's allowed folders exist.");
    if (!isScheduleValid(routine.schedule)) issues.push("The schedule is not valid.");
    if (routine.timeoutMinutes !== null && !isRoutineTimeoutValid(routine.timeoutMinutes)) issues.push("Time limits must be between 5 minutes and 7 days.");
    return issues;
  }
}
