import { nameOnly } from "../../shared/inbox.js";
import { asSaid, cleanText, DEFAULT_WAIT_MS, sameName, taskReportText } from "../agent-talk.js";
import { isCodingCli } from "../checkout.js";
import { cwdAllowed } from "../places.js";
import { replyLogFor } from "../replies.js";
import { hasSlug, slugify } from "../slug.js";
import { createTask } from "../tasks.js";
import type { TalkState, Task } from "../types.js";
import { cutText } from "../../shared/text.js";
import { isGitRepo } from "../vcs.js";
import { copyPatch, patchFiles, type ApplyResult } from "../worktrees.js";
import type { ServiceCore } from "./core.js";
import type { Answered, Answers } from "./messages-answers.js";
import type { Delivery } from "./messages-delivery.js";
import type { SavedFiles } from "./messages-files.js";
import type { Roster } from "./messages-who.js";
import type { TaskDesk } from "./tasks.js";

/** How long a handed-out task is watched for its first answer, to report it to the CLI that handed it out. */
const REPORT_MS = 4 * 60 * 60 * 1000;
/** A handed-out task's CLI that hasn't moved since it started counts as quiet after this long. */
const STUCK_MS = 30_000;
/** Reports of a task waiting for a person, after each of which its answer is watched for again. */
const MAX_REWATCH = 3;

export type TaskResult = { ok: true; taskId: string; title: string; started: boolean; reply?: string | null; note?: string } | { ok: false; error: string };

/**
 * `vibeforge task`: a CLI hands a task to an agent, which works in its own copy. Past Settings'
 * limits it waits for a person to press Start; its first answer, its changes and where they are
 * go back to the CLI that handed it out as a report, and `vibeforge apply` can bring them in.
 */
/** Bucket key for external control-socket callers without a live VibeForge PTY. */
const OUTSIDE_KEY = "outside";

export class HandedTasks {
  /** VibeForge has closed. */
  private shut = false;
  /** Handed-out tasks and the terminal that handed each one out, which hears back from it. */
  private readonly handed = new Map<string, string>();
  /** Tasks handed out from an outside terminal (tracked while running for concurrency caps). */
  private readonly outsideHanded = new Set<string>();
  /** Handed-out tasks waiting for a person to press Start, by the terminal that handed them out. */
  private readonly proposed = new Map<string, string>();
  /** Tasks each terminal (or `"outside"`) has handed out since a person last typed in it. */
  private readonly handedSince = new Map<string, number>();
  /** How many times each task has been watched again after a report that it waits for a person. */
  private readonly rewatched = new Map<string, number>();
  /**
   * Hand-offs from each terminal that are past their limit checks but haven't started yet: their
   * copy is still being made. Counted with the ones working, so a lead that hands out several at
   * once (Claude Code runs its tool calls side by side) can't get past "at most this many working".
   */
  private readonly starting = new Map<string, number>();
  /** Reports being put together, by the terminal they go to: until one is in line nothing else shows that it is still to come. */
  private readonly reporting = new Map<string, number>();
  /** In-flight handTask calls before `await isGitRepo` so concurrent bursts cannot slip past pre-create caps. */
  private readonly creating = new Map<string, number>();
  /** `--wait` callers, by task, until its first answer; `end` when none will come: its CLI ended, or a person pressed Stop. */
  private readonly waitFor = new Map<string, (answered: Answered | null, end: "ended" | "stopped" | null, more?: { by?: string; awaits?: string[] }) => void>();

  constructor(
    private readonly core: ServiceCore,
    private readonly tasks: TaskDesk,
    private readonly roster: Roster,
    private readonly delivery: Delivery,
    private readonly answers: Answers,
    private readonly files: SavedFiles,
    /** Delivers what can go now (MessageDesk.pump). */
    private readonly pump: () => void,
    /** Who still owes the CLI in a terminal an answer (MessageDesk.owing): it goes on once that comes. */
    private readonly owing: (ptyId: string) => string[],
  ) {}

  private settings() {
    return this.core.store.readSettings().agentTalk;
  }

  private nowMs(): number {
    return this.core.now().getTime();
  }

  /** How many handed-out tasks wait for a person to press Start. */
  get waitingToStart(): number {
    return this.proposed.size;
  }

  /** A person typed in `ptyId`: its hand-offs are counted from none again. */
  personTyped(ptyId: string): void {
    this.handedSince.delete(ptyId);
  }

  /** Whether a report for this terminal is being put together: its task has answered, and nothing is in line yet. */
  reportingTo(ptyId: string): boolean {
    return this.reporting.has(ptyId);
  }

  /**
   * Lets go of tasks that are gone and of terminals that ended: nothing asks about them again, and
   * these lists would otherwise grow for as long as VibeForge runs. Done tasks stay while their
   * terminal does, as one can still be executed again or applied from its copy. Run as a task is
   * handed out, the only time the lists grow, so a deleted task's Undo has until the next one.
   */
  private forget(): void {
    for (const [taskId, asker] of [...this.handed]) {
      if (this.core.live.has(asker) && this.core.store.getTask(taskId)) continue;
      this.handed.delete(taskId);
      this.rewatched.delete(taskId);
    }
    for (const taskId of [...this.outsideHanded]) {
      const task = this.core.store.getTask(taskId);
      if (!task || !this.core.listLive().some((session) => session.taskId === taskId)) this.outsideHanded.delete(taskId);
    }
    for (const [taskId, asker] of [...this.proposed]) if (asker !== OUTSIDE_KEY && !this.core.live.has(asker)) this.proposed.delete(taskId);
    for (const asker of [...this.handedSince.keys()]) if (asker !== OUTSIDE_KEY && !this.core.live.has(asker)) this.handedSince.delete(asker);
  }

  /** `vibeforge task <agent> "…"`: a task for a VibeForge agent, in its own copy so it never works in the sender's folder. */
  async handTask(input: { fromPty: string | null; agent: string; text: string; title?: string; start?: boolean; wait?: boolean; timeoutMs?: number; gone?: AbortSignal }): Promise<TaskResult> {
    const talk = this.settings();
    if (!talk.on) return { ok: false, error: "Agents talking to each other is turned off in VibeForge's Settings." };
    const agents = this.core.store.listAgents();
    const agent = findAgent(agents, input.agent);
    if (!agent) return { ok: false, error: `No agent called "${input.agent}".${agents.length ? ` Agents: ${agents.map((item) => item.id).join(", ")}.` : " There are no agents yet."}` };
    const text = cleanText(input.text);
    if (!text) return { ok: false, error: "The task is empty." };
    const from = this.roster.list().find((item) => item.ptyId === input.fromPty) ?? null;
    const session = input.fromPty ? this.core.live.get(input.fromPty) : undefined;
    const parent = session?.taskId ? this.core.store.getTask(session.taskId) : null;
    if (parent?.askedBy) return { ok: false, error: "This task was handed out by another CLI, so it can't hand out tasks of its own. Ask the CLI that started it." };
    const workspace =
      this.core.workspaceById(session?.workspaceId) ??
      this.core.workspaceById(parent?.workspaceId) ??
      this.core.store.readWorkspaces().workspaces.find((item) => cwdAllowed(item.path, agent.places)) ??
      null;
    if (!workspace) return { ok: false, error: "Start this from a terminal in a workspace, so VibeForge knows where the task belongs." };
    if (!cwdAllowed(workspace.path, agent.places)) return { ok: false, error: `${agent.name} is not allowed in ${workspace.name}.` };

    const asker = from?.ptyId ?? null;
    const callerKey = asker ?? OUTSIDE_KEY;
    this.forget();
    // Enforce hard limits BEFORE creating or writing any task file to disk.
    const pendingCreate = this.creating.get(callerKey) ?? 0;
    const priorHanded = (this.handedSince.get(callerKey) ?? 0) + pendingCreate;
    if (!asker) {
      if (priorHanded >= talk.maxHandOffs) {
        return { ok: false, error: `Outside callers can't hand out more than ${talk.maxHandOffs} tasks without a person resetting them.` };
      }
    } else {
      const held = this.toStart(asker).length + pendingCreate;
      let owned = pendingCreate;
      for (const owner of this.handed.values()) if (owner === asker) owned += 1;
      const heldCap = Math.max(talk.maxHandOffs, 4);
      const handCap = Math.max(talk.maxHandOffs * 2, 10);
      if (held >= heldCap || priorHanded >= handCap || owned >= Math.max(talk.maxHandOffs * 4, 20)) {
        return { ok: false, error: "Too many handed-out tasks are waiting from this terminal; let a person start or clear them first." };
      }
    }

    const askedBy = from?.label ?? "a terminal outside VibeForge";
    const title = taskTitle(input.title?.trim() || text.split("\n")[0]);
    this.creating.set(callerKey, pendingCreate + 1);
    let isolated = false;
    let taskId = "";
    try {
      isolated = await isGitRepo(workspace.path).catch(() => false);
      const task = createTask({
        title,
        body: `${text}\n\nAsked by ${askedBy}.`,
        agentId: agent.id,
        workspaceId: workspace.id,
        isolated,
        askedBy,
        sourceRunId: session?.runId ?? null,
        now: this.core.now(),
      });
      this.core.store.writeTask(task);
      this.core.emit("tasks");
      taskId = task.id;
      if (asker) this.handed.set(task.id, asker);
      else {
        this.outsideHanded.add(task.id);
        this.handedSince.set(OUTSIDE_KEY, (this.handedSince.get(OUTSIDE_KEY) ?? 0) + 1);
      }
    } finally {
      const leftCreating = (this.creating.get(callerKey) ?? 1) - 1;
      if (leftCreating > 0) this.creating.set(callerKey, leftCreating);
      else this.creating.delete(callerKey);
    }

    const reports = asker ? " What it did comes back to you as a message when it finishes." : "";
    if (input.start === false) return { ok: true, taskId, title, started: false, note: "It waits in To do until a person executes it." };
    if (!isolated) return { ok: true, taskId, title, started: false, note: `${workspace.path} isn't a git repository, so the task can't have its own copy. It waits in To do for a person to start it.` };
    // How far a CLI goes on its own (Settings → Agents together): a task past it waits for a
    // person to press Start on the terminal that handed it out (or in To do for outside callers).
    const held = (why: string): TaskResult => {
      if (asker) this.proposed.set(taskId, asker);
      this.core.emit("live");
      return { ok: true, taskId, title, started: false, note: asker ? `${why}${reports}` : "It waits in To do for a person to start it." };
    };
    const handedNow = asker ? (this.handedSince.get(callerKey) ?? 0) + 1 : (this.handedSince.get(callerKey) ?? 0);
    if (asker) this.handedSince.set(callerKey, handedNow);
    if (talk.handOff === "ask") return held("It waits for the person to press Start on your terminal's title bar (Ask first, in VibeForge's Settings → Agents together).");
    if (handedNow > talk.maxHandOffs) return held(`You've handed out ${talk.maxHandOffs} tasks since the person last wrote to you, so this one waits for them to press Start.`);
    const workingCount = asker
      ? this.answers.reportingTo(asker)
      : this.core.listLive().filter((liveSession) => liveSession.taskId && this.outsideHanded.has(liveSession.taskId)).length;
    if (workingCount + (this.starting.get(callerKey) ?? 0) >= talk.maxWorking) {
      return held(`${talk.maxWorking} of your tasks are still working, so this one waits for the person to start it.`);
    }
    // Counted from here, with no wait in between, until it is watched as working (or didn't start).
    this.starting.set(callerKey, (this.starting.get(callerKey) ?? 0) + 1);
    let counted = true;
    const release = () => {
      if (!counted) return;
      counted = false;
      const left = (this.starting.get(callerKey) ?? 1) - 1;
      if (left > 0) this.starting.set(callerKey, left);
      else this.starting.delete(callerKey);
    };
    try {
      return await this.startHanded(taskId, asker, { ...input, started: release });
    } finally {
      release();
    }
  }

  /**
   * Start a handed-out task and watch for its first answer. `--wait` gets it as the result;
   * otherwise, or once the wait is over, it goes to the CLI that handed it out as a report.
   */
  private async startHanded(taskId: string, asker: string | null, opts: { wait?: boolean; timeoutMs?: number; gone?: AbortSignal; started?: () => void } = {}): Promise<TaskResult> {
    // Out of the held ones while it starts, so a second Start can't start it twice; back if it doesn't.
    const heldBy = this.proposed.get(taskId);
    this.proposed.delete(taskId);
    const task = this.core.store.getTask(taskId);
    if (!task) return { ok: false, error: "That task no longer exists." };
    const agent = task.agentId ? this.core.store.getAgent(task.agentId) : null;
    const workspace = this.core.workspaceById(task.workspaceId);
    const title = task.title;
    let launched: Awaited<ReturnType<TaskDesk["executeTask"]>>;
    try {
      launched = await this.tasks.executeTask(taskId);
    } catch (error) {
      if (heldBy) this.proposed.set(taskId, heldBy);
      return { ok: true, taskId, title, started: false, note: `It couldn't start: ${error instanceof Error ? error.message : String(error)} It waits in To do.` };
    }
    const name = agent?.name ?? "The agent";
    const note = `${name} works in its own copy of ${workspace?.path ?? "the workspace"}. ${this.settings().leadApplies && asker ? "You can apply its changes with vibeforge apply once it reports." : "A person applies its changes from the task."}`;
    const reports = asker ? " What it did comes back to you as a message when it finishes." : "";
    // Nobody to answer or report to: a terminal outside VibeForge gets the usual notification.
    if (!("ptyId" in launched) || (!opts.wait && !asker)) return { ok: true, taskId, title, started: true, note };
    if (!opts.wait) {
      this.watchReport(taskId, launched.ptyId, asker, opts);
      // Watched now, so counted as working from here on.
      opts.started?.();
      return { ok: true, taskId, title, started: true, note: `${note}${reports}` };
    }
    return new Promise<TaskResult>((resolve) => {
      this.waitFor.set(taskId, (answered, end, { by, awaits = [] } = {}) =>
        resolve(
          end === "ended"
            ? { ok: true, taskId, title, started: true, reply: null, note: `It ended before ${name} answered. ${note}` }
            : end === "stopped"
              ? {
                  ok: true,
                  taskId,
                  title,
                  started: true,
                  reply: null,
                  // Stop holds the conversation, not the task: it goes on, and nothing of it comes back here.
                  note: `A person stopped this conversation, so ${name}'s answer won't come back to you. It goes on in its own copy of ${workspace?.path ?? "the workspace"}; a person applies its changes from the task.`,
                }
              : {
                  ok: true,
                  taskId,
                  title,
                  started: true,
                  reply: answered?.reply ? asSaid(answered.reply) : (answered?.reply ?? null),
                  note: !answered
                    ? `${by ? `${by} wrote to you, so this stopped waiting. ` : ""}${name} is still working on it. ${note}${reports}`
                    : awaits.length
                      ? `${name} ended its turn to wait for an answer from ${awaits.join(" and ")}, and goes on once that comes. ${note}${reports}`
                      : note,
                },
        ),
      );
      this.watchReport(taskId, launched.ptyId, asker, opts);
      // Watched now, so counted as working from here on.
      opts.started?.();
      if (opts.gone?.aborted) {
        const waiting = this.waitFor.get(taskId);
        this.waitFor.delete(taskId);
        waiting?.(null, null);
      }
    });
  }

  /** Watches a started task's first answer (from `since`, its start by default); see startHanded. */
  private watchReport(taskId: string, ptyId: string, asker: string | null, opts: { wait?: boolean; timeoutMs?: number; gone?: AbortSignal }, since?: number): void {
    const settle = (answered: Answered | null, end: "ended" | "stopped" | null, more?: { by?: string; awaits?: string[] }) => {
      const waiting = this.waitFor.get(taskId);
      this.waitFor.delete(taskId);
      waiting?.(answered, end, more);
    };
    this.answers.watchAnswer(
      ptyId,
      {
        words: "",
        deadline: this.nowMs() + (opts.wait ? Math.max(1000, opts.timeoutMs ?? DEFAULT_WAIT_MS) : 0),
        done: (answered, why) => {
          const awaits = answered && asker ? this.owing(ptyId) : [];
          settle(answered, null, { by: why?.by, awaits });
          if (awaits.length) this.watchReport(taskId, ptyId, asker, {}, this.nowMs());
        },
        dropped: (_why, stopped) => settle(null, stopped ? "stopped" : "ended"),
        // Not waiting: the answer is a report from the start. Waiting: it becomes one if the
        // asking CLI hangs up first (its tool call timed out), as a `tell --wait` answer does.
        gone: opts.wait ? opts.gone : AbortSignal.abort(),
        // Only from its start: once reported as waiting for a person, it has to move before it's heard from again.
        stuckMs: since === undefined ? STUCK_MS : undefined,
        after: asker
          ? {
              answered: (answered) =>
                void this.reportTask(taskId, ptyId, asker, answered, false).then((goesOn) => {
                  // Watched again, so that what it answers after that still comes back.
                  const times = this.rewatched.get(taskId) ?? 0;
                  if (!goesOn || (goesOn === "person" && times >= MAX_REWATCH) || !this.core.live.has(ptyId)) return;
                  if (goesOn === "person") this.rewatched.set(taskId, times + 1);
                  this.watchReport(taskId, ptyId, asker, {}, this.nowMs());
                }),
              ended: () => void this.reportTask(taskId, ptyId, asker, null, true),
              forMs: REPORT_MS,
            }
          : undefined,
      },
      since ?? (Date.parse(this.core.live.get(ptyId)?.startedAt ?? "") || this.nowMs()),
      asker,
    );
  }

  /** This terminal's held tasks that are still there to start; ones deleted or started from the board drop out. */
  toStart(ptyId: string): TalkState["toStart"] {
    const out: TalkState["toStart"] = [];
    for (const [taskId, asker] of [...this.proposed]) {
      if (asker !== ptyId) continue;
      const task = this.core.store.getTask(taskId);
      if (!task || task.status !== "todo") {
        this.proposed.delete(taskId);
        continue;
      }
      out.push({ taskId, title: task.title, agent: (task.agentId && this.core.store.getAgent(task.agentId)?.name) || "" });
    }
    return out;
  }

  /** Start: a person starts tasks a CLI handed out that were held for them (all of this terminal's, or the ones named). */
  async startHeld(ptyId: string, taskIds: readonly string[] | null): Promise<{ started: number; failed: string[] }> {
    const ids = [...this.proposed].filter(([id, asker]) => asker === ptyId && (!taskIds || taskIds.includes(id))).map(([id]) => id);
    let started = 0;
    const failed: string[] = [];
    for (const id of ids) {
      const result = await this.startHanded(id, ptyId);
      if (result.ok && result.started) started += 1;
      else failed.push(result.ok ? (result.note ?? id) : result.error);
    }
    this.core.emit("live");
    return { started, failed };
  }

  /**
   * The terminal that handed `task` out: as noted when it did, or, after a restart forgot that, the
   * live CLI whose run picks up the session that did (Continue keeps the chain in `continuedFrom`).
   */
  private handedBy(task: Task): string | null {
    const noted = this.handed.get(task.id);
    if (noted) return noted;
    if (!task.askedBy || !task.sourceRunId) return null;
    for (const session of this.core.live.values()) {
      let runId = session.runId;
      for (let step = 0; runId && step < 50; step += 1) {
        if (runId === task.sourceRunId) {
          this.handed.set(task.id, session.ptyId);
          return session.ptyId;
        }
        runId = this.core.store.getRun(runId)?.continuedFrom ?? null;
      }
    }
    return null;
  }

  /** A person executed a handed-out task from the board: it reports to the CLI that handed it out all the same. */
  adoptStarted(taskId: string, ptyId: string): void {
    const task = this.core.store.getTask(taskId);
    const asker = task ? this.handedBy(task) : null;
    if (!asker || !this.core.live.has(asker)) return;
    if (this.proposed.delete(taskId)) this.core.emit("live");
    this.watchReport(taskId, ptyId, asker, {});
  }

  /**
   * `vibeforge apply <task>`: the CLI that handed a task out brings its changes into the workspace,
   * when Settings lets it. The task's session ends first, as its work is done.
   */
  async applyHanded(input: { fromPty: string | null; task: string }): Promise<{ ok: true; files: string[]; conflicts: string[]; note: string } | { ok: false; error: string }> {
    const talk = this.settings();
    if (!talk.on) return { ok: false, error: "Agents talking to each other is turned off in VibeForge's Settings." };
    if (!talk.leadApplies) return { ok: false, error: "A person applies handed-out tasks' changes. VibeForge's Settings → Agents together can let the CLI that handed one out do it." };
    // By id, else by title: of tasks with that title, the one this CLI handed out (another CLI's may share it).
    const byId = this.core.store.getTask(input.task);
    const titled = byId ? [] : this.core.store.listTasks().filter((item) => item.title === input.task);
    const task = byId ?? titled.find((item) => input.fromPty && this.handedBy(item) === input.fromPty) ?? titled[0] ?? null;
    if (!task) return { ok: false, error: `No task called "${input.task}".` };
    if (!input.fromPty || this.handedBy(task) !== input.fromPty) return { ok: false, error: "Only the CLI that handed this task out can apply it. A person can apply it from the task in VibeForge." };
    if (!task.copy) return { ok: false, error: "This task has no changes of its own to apply." };
    try {
      // Conflict markers an earlier apply left are sorted out in the workspace first: until then
      // nothing of the task is finished, and its session is left as it is.
      const plan = await this.tasks.applyPlan(task.id);
      if (plan.unresolved?.length && !plan.files.length) return { ok: false, error: unresolvedNote(plan.unresolved) };
      const live = task.runIds.at(-1) ? this.core.ptyByRun.get(task.runIds.at(-1)!) : undefined;
      await this.tasks.stopTask(task.id);
      if (live) await this.core.waitForExit(live, 5000);
      const result = await this.tasks.applyCopy(task.id);
      const how = result.pulled
        ? result.pulled.alreadyUpToDate
          ? `Already merged in ${result.pulled.branch}`
          : `Already merged on ${result.pulled.upstream}; fast-forwarded ${result.pulled.branch}`
        : result.files.length
          ? "Applied as uncommitted changes"
          : result.already
            ? "Its changes were already in this folder"
            : "It had no changes to apply";
      return {
        ok: true,
        files: result.files,
        conflicts: result.conflicts,
        note: result.conflicts.length ? conflictNote(result) : result.left ? `${how}. Files git ignores were left only in the task's copy (${result.left.files.join(", ")}), so it stays at ${result.left.folder} until a person discards it.` : `${how}, and the task is done.`,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * A handed-out task's first answer (or its end), its changes and where they are, to the CLI that
   * handed it out. Returns what the task still waits for, when it isn't done by that: a person in its
   * terminal, or the answer another CLI owes it.
   */
  private async reportTask(taskId: string, taskPty: string, asker: string, answered: Answered | null, ended: boolean): Promise<"person" | "answer" | null> {
    this.reporting.set(asker, (this.reporting.get(asker) ?? 0) + 1);
    try {
      return await this.sendReport(taskId, taskPty, asker, answered, ended);
    } finally {
      const left = (this.reporting.get(asker) ?? 1) - 1;
      if (left > 0) this.reporting.set(asker, left);
      else this.reporting.delete(asker);
    }
  }

  /** VibeForge closes: a report still being put together goes nowhere. */
  close(): void {
    this.shut = true;
  }

  private async sendReport(taskId: string, taskPty: string, asker: string, answered: Answered | null, ended: boolean): Promise<"person" | "answer" | null> {
    const to = this.core.live.get(asker);
    const task = this.core.store.getTask(taskId);
    if (!to || !isCodingCli(to) || !task || this.delivery.isStopped(asker) || this.delivery.isStopped(taskPty)) return null;
    // Read from the screen although VibeForge reads this CLI's log: nothing came into the log, so
    // it never got going (a trust or permission question on screen, most likely). The same when it
    // never moved at all.
    const session = this.core.live.get(taskPty);
    const engine = session ? this.roster.engineOf(session) : null;
    // A CLI that never moved since it started is held up too (a trust question on screen), whether
    // or not VibeForge reads its log.
    const waiting = Boolean(!ended && answered?.fromScreen && (answered.stuck || (engine && replyLogFor(engine.id, engine.bin))));
    const awaits = ended || waiting ? [] : this.owing(taskPty);
    const from = this.roster.list().find((item) => item.ptyId === taskPty) ?? null;
    const agent = task.agentId ? this.core.store.getAgent(task.agentId) : null;
    let patch = "";
    let changesError: string | null = null;
    if (task.copy) {
      try {
        patch = await copyPatch(task.copy, { dataRoot: this.core.options.dataRoot, taskId });
      } catch (error) {
        changesError = error instanceof Error ? error.message : String(error);
      }
      // VibeForge closed while git was reading them: there is nobody to report to, and no store to ask.
      if (this.shut) return null;
    }
    const reply = answered?.reply ? cleanText(answered.reply) : null;
    const agentLabel = from?.label ?? agent?.name ?? "The agent";
    const text = taskReportText({
      agentLabel,
      handle: from?.handle ?? null,
      title: task.title,
      ended,
      reply,
      savedAt: reply ? this.files.saveIfLong("messages", reply) : null,
      patchPath: patch.trim() ? this.files.savePatch(patch) : null,
      files: patchFiles(patch),
      copyPath: task.copy?.path ?? null,
      applyWith: this.settings().leadApplies && !ended ? task.id : null,
      waiting,
      awaits,
      changesError,
    });
    // Counted like any message between the two: past the limit it waits for a person
    // (checked as it goes in, see Delivery.needsPerson).
    const back = this.roster.partyAt(asker);
    if (back) this.delivery.queue({ kind: "report", from: from ? this.roster.party(from) : nameOnly(agentLabel), to: back, text, made: true, counts: true, waiter: null, dropped: () => undefined });
    this.core.emit("live");
    this.pump();
    return waiting ? "person" : awaits.length ? "answer" : null;
  }
}

/**
 * The agent `vibeforge task` names: by id (what `vibeforge who` prints), by name, or by the
 * 24-letter cut of its name that `who` printed before 2.10. The name is tried as written before its
 * slug: one in other letters (テスト) has only the slug every such name has.
 */
export function findAgent<T extends { id: string; name: string }>(agents: readonly T[], wanted: string): T | null {
  const named = agents.find((item) => item.id === wanted) ?? agents.find((item) => sameName(item.name, wanted));
  if (named || !hasSlug(wanted)) return named ?? null;
  const slug = slugify(wanted, 48);
  return (
    agents.find((item) => item.id === slug || slugify(item.name, 48) === slug) ??
    agents.find((item) => slugify(item.name, 24) === slug) ??
    null
  );
}

/** A task's title from its first line: up to 80 characters, cut at a word ("…the single word: hi" kept its "hi" only once this did). */
export function taskTitle(line: string, max = 80): string {
  const text = line.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = cutText(text, max - 1);
  // A word that ends right at the cut stays; one cut in half goes.
  const whole = /[\s,;:.!?]/.test(text[cut.length]);
  const space = cut.lastIndexOf(" ");
  return `${(whole || space <= max / 2 ? cut : cut.slice(0, space)).replace(/[\s,;:.-]+$/, "")}…`;
}

const RESOLVE = "Resolve them in this folder (edit each file to the version that should stay and delete its <<<<<<<, ======= and >>>>>>> lines), then run vibeforge apply again";

/** What `vibeforge apply` answers when files still hold an earlier apply's conflict markers and nothing new can come in. */
function unresolvedNote(files: readonly string[]): string {
  return `Not applied: ${files.join(", ")} still ${files.length === 1 ? "has" : "have"} conflict markers from an earlier apply. ${RESOLVE}. The task is not done, and its copy stays until then.`;
}

/** What `vibeforge apply` says of an apply that left something to sort out: where markers are now, what was kept as it was, and that the task isn't done. */
function conflictNote(result: ApplyResult): string {
  const kept = new Set(result.kept ?? []);
  const before = new Set(result.unresolved ?? []);
  const marked = result.conflicts.filter((file) => !kept.has(file) && !before.has(file));
  const parts = [
    marked.length ? `This folder had changed ${marked.join(", ")} too, so conflict markers were written into ${marked.length === 1 ? "it" : "them"}` : "",
    before.size ? `${[...before].join(", ")} still ${before.size === 1 ? "has" : "have"} conflict markers from an earlier apply and ${before.size === 1 ? "was" : "were"} left as ${before.size === 1 ? "it is" : "they are"}` : "",
    kept.size ? `${[...kept].join(", ")} couldn't be merged line by line, so this folder's version was kept and the task's version is only in its copy` : "",
  ].filter(Boolean);
  const todo = marked.length || before.size ? `${RESOLVE}.` : "A person sorts that out in VibeForge.";
  return `${parts.join("; ")}. The rest is in. ${todo} The task is not done, and its copy stays until then.`;
}
