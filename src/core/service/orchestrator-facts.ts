import path from "node:path";
import { inLine, isCli, isViby, type Hold, type InboxMessage, type Party } from "../../shared/inbox.js";
import { scrubSecrets } from "../../shared/secret-scrub.js";
import { VIBY } from "../../shared/waits.js";
import { isCodingCli } from "../checkout.js";
import { whatBecame } from "../inbox-text.js";
import type { OrchestratorStep, PlanContext, PlanMessage } from "../orchestrator.js";
import type { CliFacts } from "../side-rules.js";
import type { LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { MessageDesk } from "./messages.js";
import type { MaestroCopies } from "./orchestrator-copies.js";
import { inspectCliOrCopy, inspectWorkspace, type Inspected, type WorkDeps } from "./orchestrator-inspect.js";
import { oneLine } from "./orchestrator-utils.js";

/** What a look into a workspace may be for, besides a file's path. */
const GIT_WORD = /^(?:status|diff|log|commits?|files|branch(?:es)?)$/i;
const SEARCH = /^(?:tree(?:\s+[^\s].*)?|(?:search|grep)\s*[:=]\s*.+)$/i;

export interface RunningSessionMeta {
  ptyId: string;
  handle: string;
  agentName?: string;
  /** 1-based ordinal when multiple live coding CLIs share the same agent/engine in the same workspace. */
  instance?: number;
  linked: boolean;
  autoReply: boolean;
  autoReplyPlanner: string | null;
  openQuestions: number;
  watched: boolean;
}

/**
 * Compute deterministic 1-based `#1`/`#2` instance numbers only for live sessions that share
 * the same workspace and identical agent/engine identity.
 */
export function computeInstanceNumbers(
  sessions: ReadonlyArray<{ ptyId: string; workspaceKey: string; workerKey: string; startedAt?: string }>,
): Map<string, number> {
  const groups = new Map<string, Array<{ ptyId: string; startedAt: string }>>();
  for (const s of sessions) {
    const key = `${s.workspaceKey}\0${s.workerKey}`;
    const list = groups.get(key) ?? [];
    list.push({ ptyId: s.ptyId, startedAt: s.startedAt ?? "" });
    groups.set(key, list);
  }
  const out = new Map<string, number>();
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    list.sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.ptyId.localeCompare(b.ptyId));
    for (let i = 0; i < list.length; i += 1) out.set(list[i].ptyId, i + 1);
  }
  return out;
}

/**
 * What Viby is told, and may look at, when it answers a CLI or keeps watch: the CLIs that work on
 * one project, what they are doing, and the messages between them. Everything here is made from
 * what VibeForge sees by itself, so a turn like that reaches nothing else. Secrets are blanked in
 * all of it, whatever Settings says about logs: what Viby answers goes on to a CLI or into a log.
 */
export class VibyFacts {
  constructor(
    private readonly core: ServiceCore,
    private readonly messages: MessageDesk,
    private readonly copies: MaestroCopies,
    /** What a CLI last reported to Viby, and when (ms). */
    private readonly reportOf: (ptyId: string) => { text: string; at: number } | null,
    /** Independent per-session Auto-reply status from CrewChannel. */
    private readonly crewStatusOf?: (ptyId: string) => { linked: boolean; auto: boolean; planner: string | null; openQuestions: number },
    /** Independent Watch membership check from WatchDesk. */
    private readonly isWatched?: (ptyId: string) => boolean,
  ) {}

  /** Disambiguated handles, duplicate instance numbers (#1/#2), Auto-reply and Watch flags for live coding CLIs. */
  runningMeta(sessions: readonly LiveSession[] = this.core.listLive().filter(isCodingCli)): Map<string, RunningSessionMeta> {
    const handles = this.handles();
    const agentNames = new Map<string, string>();
    try {
      for (const agent of this.core.store.listAgents()) agentNames.set(agent.id, agent.name);
    } catch {
      /* Unreadable agents directory is reported separately via context.unreadable. */
    }
    const instances = computeInstanceNumbers(
      sessions.map((session) => {
        const run = session.runId ? this.core.store.getRun(session.runId) : null;
        const { engine } = this.nameOf(session);
        const workspaceKey = session.workspaceId || path.resolve(session.programCwd || session.cwd);
        const workerKey = session.agentId
          ? `agent:${session.agentId}`
          : `engine:${(session.programEngineId || session.engineId || run?.engine || engine).toLowerCase()}`;
        return { ptyId: session.ptyId, workspaceKey, workerKey, startedAt: session.startedAt };
      }),
    );
    const out = new Map<string, RunningSessionMeta>();
    for (const session of sessions) {
      const crew = this.crewStatusOf?.(session.ptyId);
      const agentName = session.agentId ? agentNames.get(session.agentId) : undefined;
      const instance = instances.get(session.ptyId);
      out.set(session.ptyId, {
        ptyId: session.ptyId,
        handle: handles.get(session.ptyId) ?? session.ptyId,
        ...(agentName ? { agentName } : {}),
        ...(instance !== undefined ? { instance } : {}),
        linked: Boolean(crew?.linked),
        autoReply: Boolean(crew?.auto),
        autoReplyPlanner: crew?.planner ?? null,
        openQuestions: crew?.openQuestions ?? 0,
        watched: Boolean(this.isWatched?.(session.ptyId)),
      });
    }
    return out;
  }

  /** A coding CLI as a card, a step and a planner name it: "Claude Code", and its workspace. */
  nameOf(session: LiveSession): { engine: string; workspace: string } {
    const workspace = session.workspaceId ? this.core.workspaceById(session.workspaceId) : null;
    return { engine: session.program || session.title.split(" · ")[0] || session.title, workspace: workspace?.name ?? session.title };
  }

  /** The workspace a CLI's work comes from: for a copy, the one it is a copy of. */
  private home(session: LiveSession): string {
    const task = session.taskId ? this.core.store.listTasks().find((item) => item.id === session.taskId) : null;
    const copy = this.copies.list().find((item) => item.openedWorkspaceId === session.workspaceId);
    return task?.workspaceId || copy?.workspaceId || session.workspaceId || path.resolve(session.programCwd || session.cwd);
  }

  /** This CLI, and those that work on the same project, copies included. */
  around(ptyId: string): string[] {
    const session = this.core.live.get(ptyId);
    if (!session) return [];
    const home = this.home(session);
    const others = [...this.core.live.values()].filter((other) => isCodingCli(other) && other.ptyId !== ptyId && this.home(other) === home);
    return [ptyId, ...others.map((other) => other.ptyId)];
  }

  /** The CLIs of other projects that these have messages open with: who they are and what they're doing, and nothing of their work. */
  elsewhere(ptyIds: readonly string[]): CliFacts[] {
    const ends = this.met(ptyIds).flatMap(({ message }) => [message.from?.ptyId, message.to.ptyId]);
    const handles = this.handles();
    return [...new Set(ends)].flatMap((id) => {
      const session = id && !ptyIds.includes(id) ? this.core.live.get(id) : undefined;
      const state = id ? this.messages.doing(id) : null;
      if (!session || !state) return [];
      const { engine, workspace } = this.nameOf(session);
      const agent = session.agentId ? this.core.store.getAgent(session.agentId)?.name : undefined;
      return [{ id: session.ptyId, name: engine, ...(agent ? { agent } : {}), handle: handles.get(session.ptyId) ?? session.ptyId, workspace, doing: state.doing, for: Math.max(0, this.core.now().getTime() - state.since) }];
    });
  }

  /** The messages of these CLIs, but for the first between two projects while it waits for a person to let it through. */
  private met(ptyIds: readonly string[]) {
    return this.messages.between(ptyIds).filter(({ hold }) => hold !== "introduce");
  }

  private handles(): Map<string, string> {
    return new Map(this.messages.list().map((cli) => [cli.ptyId, cli.handle]));
  }

  /** What a CLI last answered, by its own log. */
  async lastAnswer(ptyId: string): Promise<string> {
    return (await this.messages.answerOf(ptyId, true).catch(() => ({ reply: "" }))).reply;
  }

  async clis(ptyIds: readonly string[], answerOf = (ptyId: string) => this.lastAnswer(ptyId)): Promise<CliFacts[]> {
    const now = this.core.now().getTime();
    const handles = this.handles();
    const facts = await Promise.all(
      ptyIds.map(async (id): Promise<CliFacts | null> => {
        const session = this.core.live.get(id);
        const state = this.messages.doing(id);
        if (!session || !state) return null;
        const { engine, workspace } = this.nameOf(session);
        const agent = session.agentId ? this.core.store.getAgent(session.agentId)?.name : undefined;
        const reply = await answerOf(id);
        const job = session.runId ? oneLine(scrubSecrets(this.core.store.getRun(session.runId)?.prompt ?? ""), 300) : "";
        const report = this.reportOf(id);
        return {
          id,
          name: engine,
          ...(agent ? { agent } : {}),
          handle: handles.get(id) ?? id,
          workspace,
          doing: state.doing,
          for: Math.max(0, now - state.since),
          ...(state.prompt ? { prompt: scrubSecrets(state.prompt) } : {}),
          ...(state.background ? { background: state.background } : {}),
          ...(job ? { job } : {}),
          ...(reply ? { lastAnswer: scrubSecrets(reply) } : {}),
          ...(report ? { report: { text: report.text, age: Math.max(0, now - report.at) } } : {}),
        };
      }),
    );
    return facts.filter((one): one is CliFacts => one !== null);
  }

  /** The messages of these CLIs that wait, or whose answer does. `met`: without those a person has yet to let through. `away`: see MessageDesk.between. */
  messagesOf(ptyIds: readonly string[], { met = false, away = false } = {}): PlanMessage[] {
    return (met ? this.met(ptyIds) : this.messages.between(ptyIds, away)).map(({ message, hold }) => this.messageFacts(message, hold));
  }

  messageFacts(message: InboxMessage, hold: Hold | null): PlanMessage {
    const question = message.kind === "answer" && message.re ? this.messages.message(message.re.id)?.text : undefined;
    const end = (party: Party | null) => (party ? (isViby(party) ? VIBY : (party.ptyId ?? party.label)) : "a terminal outside VibeForge");
    return {
      id: message.id,
      kind: message.kind,
      from: message.person ? "the person" : end(message.from),
      to: end(message.to),
      age: Math.max(0, this.core.now().getTime() - message.at),
      waits: whatBecame(message, hold),
      ...(inLine(message) ? { inLine: true } : {}),
      ...(message.state === "waiting" && !message.whole && (message.person || (message.from && !isCli(message.from))) ? { ours: true } : {}),
      ...(question ? { answers: scrubSecrets(question) } : {}),
      text: scrubSecrets(message.text),
    };
  }

  /** All that a step of such a turn can name: these CLIs, and the workspaces and copies they are in. */
  context(ptyIds: readonly string[], more: Partial<PlanContext> = {}): PlanContext {
    const sessions = ptyIds.flatMap((id) => this.core.live.get(id) ?? []);
    const homes = new Set(sessions.flatMap((session) => [session.workspaceId, this.home(session)]));
    const workspaces = this.core.store.readWorkspaces().workspaces.filter((item) => homes.has(item.id));
    const names = new Map(workspaces.map((item) => [item.id, item.name]));
    const meta = this.runningMeta(sessions);
    return {
      now: this.core.now().getTime(),
      workspaces: workspaces.map(({ id, name, path: folder }) => ({ id, name, folder, git: true })),
      engines: [],
      running: sessions.map((session) => {
        const info = meta.get(session.ptyId);
        return {
          id: session.ptyId,
          ...this.nameOf(session),
          ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
          ...(session.runId ? { runId: session.runId } : {}),
          ...(session.agentId ? { agentId: session.agentId } : {}),
          ...(info?.handle ? { handle: info.handle } : {}),
          ...(info?.agentName ? { agentName: info.agentName } : {}),
          ...(info?.instance !== undefined ? { instance: info.instance } : {}),
          ...(info ? { linked: info.linked, autoReply: info.autoReply, autoReplyPlanner: info.autoReplyPlanner, watched: info.watched, openQuestions: info.openQuestions } : {}),
          folder: session.programCwd || session.cwd,
          working: Boolean(session.working),
          orchestrated: Boolean(session.orchestrated),
        };
      }),
      copies: this.copies
        .list()
        .filter((copy) => homes.has(copy.workspaceId))
        .map(({ id, name, branch, workspaceId }) => ({ id, name, branch, workspace: names.get(workspaceId) ?? workspaceId })),
      messages: this.messagesOf(ptyIds),
      ...more,
    };
  }

  /**
   * Looks at a CLI, a copy, or a workspace's git state and files, for one of the things `context` has
   * in it. Never at the person's screen, their settings, their plan limits or their other projects.
   */
  async look(deps: WorkDeps, step: OrchestratorStep, context: PlanContext): Promise<Inspected> {
    const { summary, details } = await this.lookAt({ ...deps, clean: scrubSecrets }, step, context);
    return { summary: scrubSecrets(summary), details: scrubSecrets(details) };
  }

  private async lookAt(deps: WorkDeps, step: OrchestratorStep, context: PlanContext): Promise<Inspected> {
    const nothing: Inspected = { summary: "Nothing to see.", details: "You can look only at these CLIs, their copies and their workspaces." };
    const { target, workspaceId, action = "" } = step;
    if (target) {
      const known = context.running.some((item) => item.id === target) || context.copies?.some((item) => item.id === target);
      return (known && (await inspectCliOrCopy(deps, step))) || nothing;
    }
    if (!context.workspaces.some((item) => item.id === workspaceId)) return nothing;
    const prompt = step.prompt.trim();
    const folder = step.folder?.trim() || prompt;
    const asked = (what: Partial<OrchestratorStep>) => inspectWorkspace(deps, { ...step, action: "", prompt: "", folder: "", ...what }).then((found) => found ?? nothing);
    if (action === "search" || action === "tree") return asked({ action, prompt, folder: step.folder });
    if (GIT_WORD.test(action)) return asked({ prompt: action, folder });
    if (action) return nothing;
    if (!prompt || GIT_WORD.test(prompt) || SEARCH.test(prompt)) return asked({ prompt, folder: step.folder });
    // Not one of git's words, so a path in the workspace, whatever it is called.
    return asked({ folder });
  }
}
