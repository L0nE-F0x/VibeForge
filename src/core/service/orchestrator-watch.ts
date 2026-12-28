import { classifyCommandRisk } from "../../shared/command-risk.js";
import { inLine, isCli, isViby, type Hold, type InboxMessage, type Party } from "../../shared/inbox.js";
import { launchKind } from "../../shared/launch-options.js";
import { asksTrust, extractPromptCommand, promptAnswer, promptDoes, promptText, promptWords, saysNo } from "../../shared/prompt-menu.js";
import { scrubSecrets } from "../../shared/secret-scrub.js";
import { cutText } from "../../shared/text.js";
import { WATCH_MOST, WATCH_PER_HOUR, watchVerdict, type Watch, type WatchEnd, type WatchEntry, type WatchReport, type Watched } from "../../shared/watch.js";
import { branchFromPrompt, stepIssue, type OrchestratorStep, type PlanContext } from "../orchestrator.js";
import { cwdAllowed } from "../places.js";
import { PLAN_NAMES } from "../plans.js";
import { QUOTA_STEPS } from "../quota-alerts.js";
import { watchFoot, type CliFacts } from "../side-rules.js";
import { isGitRepo } from "../vcs.js";
import { BACKGROUND_MS, promptKey, type Condition, type MessageEnd, type SeenCli, type SeenLimit, type SeenMessage, type WatchSight } from "../watch-news.js";
import type { ServiceCore } from "./core.js";
import type { MessageDesk } from "./messages.js";
import type { MaestroCopies } from "./orchestrator-copies.js";
import type { CrewChannel } from "./orchestrator-crew.js";
import type { VibyFacts } from "./orchestrator-facts.js";
import { formatApplyResult, unfit } from "./orchestrator-utils.js";
import { answerPrompt, openMenu } from "./prompt-answer.js";
import { runSideTurn, type SideBrain, type SideTurnDeps, type SideTurnResult } from "./side-turn.js";
import type { Carried, WatchHooks } from "./watch.js";

/** One look and its answer: longer than for a question, as it is told more. */
const THINK_MS = 5 * 60 * 1000;
/** A CLI's log may have its last answer a little later than its screen. */
const LOG_MS = 30 * 1000;
/** Commits are looked at this often: one costs a run of git. */
const HEAD_MS = 5 * 60 * 1000;
/** Plan limits are looked at this often, and one is close from here on. A reading older than that says nothing new. */
const PLANS_MS = 10 * 60 * 1000;
const PLAN_CLOSE = QUOTA_STEPS[0];
const PLAN_FRESH_MS = 15 * 60 * 1000;

interface Parts {
  core: ServiceCore;
  messages: MessageDesk;
  facts: VibyFacts;
  copies: MaestroCopies;
  crew: CrewChannel;
  /** What thinks with this engine, by Settings as they are now; null when it can't. */
  brain: (engineId: string) => SideBrain | null;
  deps: (context: PlanContext) => SideTurnDeps;
  /** Everything there is, as Viby's own planner is told of it. */
  everything: () => Promise<PlanContext>;
  /** Starts a CLI like a plan does. The step says where it went. */
  start: (step: OrchestratorStep, signal: AbortSignal) => Promise<void>;
  /** Nothing shows that what Viby wrote to this CLI arrived. */
  lost: (ptyId: string, detail: string) => void;
  /** Forward Watch needs to ProactiveVoiceDesk when proactive voice is active. */
  onWatchNeeds?: (entry: WatchEntry, watch: Watch) => void;
  /** Cancel pending proactive calls tied to this Watch when it stops or ends. */
  onWatchStopping?: (watchId: string, how: WatchEnd) => void;
  ended: (watch: Watch, report: WatchReport) => void;
}

/**
 * Viby's eyes and hands on a watch (watch.ts decides when it looks and what it may do): what the
 * watched CLIs are at, from what VibeForge knows of them, and the steps the watch lets through,
 * each done by the desk that does it for a person. What Viby is told has no secrets in it, and what
 * it writes to a CLI may hold none, nor a protected path.
 */
export class WatchHands implements WatchHooks {
  /** What each CLI last answered, for as long as it can't have answered anything else. */
  private readonly answers = new Map<string, { quiet: string; text: string }>();
  private readonly heads = new Map<string, { at: number; head: string | null }>();
  private plans: { at: number; close: Map<string, SeenLimit> } = { at: Number.NEGATIVE_INFINITY, close: new Map() };

  constructor(private readonly parts: Parts) {}

  private get host() {
    return this.parts.core.options.host;
  }

  private nowMs(): number {
    return this.parts.core.now().getTime();
  }

  // ---------------------------------------------------------------- what the CLIs are called

  /** What every CLI here is called on a watch: "Claude Code · shop", and its handle besides where there are two of those. */
  private names(): Map<string, string> {
    const { core, facts, messages } = this.parts;
    const all = messages.list().flatMap(({ ptyId, handle }) => {
      const session = core.live.get(ptyId);
      if (!session) return [];
      const { engine, workspace } = facts.nameOf(session);
      return [{ ptyId, handle, name: `${engine} · ${workspace}` }];
    });
    return new Map(all.map(({ ptyId, handle, name }) => [ptyId, all.filter((one) => one.name === name).length > 1 ? `${name} (${handle})` : name]));
  }

  /** These terminals, as a watch keeps them. One keeps its name for as long as the watch goes. */
  watched(ptyIds: readonly string[], known: readonly Watched[] = []): Watched[] {
    const names = this.names();
    return [...new Set(ptyIds)].map((ptyId) => {
      const label = names.get(ptyId);
      if (label === undefined) throw new Error("That CLI isn't running any more.");
      return known.find((cli) => cli.ptyId === ptyId) ?? { runId: this.runOf(ptyId), label, ptyId };
    });
  }

  /** The run a watch knows a CLI by. One that has none can't be found again after a restart, which is then said. */
  private runOf(ptyId: string): string {
    return this.parts.core.live.get(ptyId)?.runId ?? ptyId;
  }

  find(runId: string, taken?: ReadonlySet<string>): { ptyId: string; runId: string } | null {
    const session = this.parts.core.continuing(runId);
    if (session && !taken?.has(session.ptyId) && this.parts.messages.doing(session.ptyId)) {
      return { ptyId: session.ptyId, runId: this.runOf(session.ptyId) };
    }
    const oldRun = this.parts.core.store.getRun(runId);
    if (!oldRun?.agentId || !oldRun.workspaceId) return null;
    const candidates = [...this.parts.core.live.values()].filter(
      (live) =>
        !taken?.has(live.ptyId) &&
        live.agentId === oldRun.agentId &&
        live.workspaceId === oldRun.workspaceId &&
        (!oldRun.engine || !live.programEngineId || live.programEngineId === oldRun.engine) &&
        Boolean(this.parts.messages.doing(live.ptyId)),
    );
    if (candidates.length !== 1) return null;
    return { ptyId: candidates[0].ptyId, runId: this.runOf(candidates[0].ptyId) };
  }

  // ---------------------------------------------------------------- looking

  /** Whether it still runs in its terminal: a person can have started another CLI in the same shell. */
  private runs(runId: string, ptyId: string): boolean {
    const { live, store } = this.parts.core;
    const engine = live.get(ptyId)?.programEngineId;
    return live.has(ptyId) && (!engine || engine === (store.getRun(runId)?.engine ?? engine));
  }

  async sight(watched: readonly Watched[]): Promise<WatchSight> {
    const { crew, facts, messages } = this.parts;
    const open = watched.flatMap((cli) => (cli.ptyId && this.runs(cli.runId, cli.ptyId) ? [{ ...cli, ptyId: cli.ptyId }] : []));
    const ids = open.map((cli) => cli.ptyId);
    for (const kept of this.answers.keys()) if (!ids.includes(kept)) this.answers.delete(kept);
    // They can write to Viby while it looks after them. `link()` never mutates per-session Auto-reply
    // (`link.auto`), keeping Watch permissions (`watch.allowed`) and CrewChannel Auto-reply strictly independent.
    for (const ptyId of ids) crew.link(ptyId);
    await messages.look(ids);
    const seen = await facts.clis(ids, (ptyId) => this.lastAnswer(ptyId));
    const clis = await Promise.all(seen.map((one) => this.seen(one, open.find((cli) => cli.ptyId === one.id)!.label)));
    const limits = await this.limits(ids);
    const names = new Map([...this.names(), ...open.map((cli): [string, string] => [cli.ptyId, cli.label])]);
    const end = (ptyId: string): MessageEnd => ({ ptyId, name: names.get(ptyId) ?? ptyId });
    return {
      clis,
      messages: messages.between(ids).map(({ message, hold }) => this.message(message, hold, names)),
      rings: messages.circles().filter((ring) => ring.some((ptyId) => ids.includes(ptyId))).map((ring) => ring.map(end)),
      limits,
    };
  }

  private async seen(facts: CliFacts, label: string): Promise<SeenCli> {
    const { core, messages } = this.parts;
    const { id } = facts;
    const session = core.live.get(id);
    const menu = facts.doing === "needsYou" || Boolean(facts.prompt) ? await openMenu(this.host, id) : null;
    const head = session ? await this.head(session.programCwd || session.cwd) : null;
    const state = messages.doing(id);
    return {
      runId: this.runOf(id),
      label,
      facts: {
        ...facts,
        name: label,
        ...(menu ? { doing: "needsYou", prompt: scrubSecrets(promptText(menu, 1100)) } : {}),
      },
      ...(menu ? { asks: { words: scrubSecrets(promptWords(menu, 200)), menu } } : {}),
      ...(messages.stopped(id) ? { stopped: true } : {}),
      since: state?.since ?? this.nowMs(),
      ...(state?.fresh ? { fresh: true } : {}),
      head,
    };
  }

  /** Its log is read again only when another turn of it may be over. */
  private async lastAnswer(ptyId: string): Promise<string> {
    const session = this.parts.core.live.get(ptyId);
    const quiet = session?.quietAt ?? "";
    const kept = this.answers.get(ptyId);
    if (kept && (session?.working || kept.quiet === quiet)) return kept.text;
    const text = await this.parts.facts.lastAnswer(ptyId);
    if (session?.working || !(this.nowMs() - Date.parse(quiet) < LOG_MS)) this.answers.set(ptyId, { quiet, text });
    return text;
  }

  private async head(folder: string): Promise<string | null> {
    const now = this.nowMs();
    const kept = this.heads.get(folder);
    if (kept && now - kept.at < HEAD_MS) return kept.head;
    const head = await this.host.gitHead(folder).catch(() => null);
    this.heads.set(folder, { at: now, head });
    return head;
  }

  /** The limits that are close, of the plans these CLIs work on. One stays close until a newer reading says otherwise, or it has started over. */
  private async limits(ptyIds: readonly string[]): Promise<SeenLimit[]> {
    const { core, messages } = this.parts;
    const now = this.nowMs();
    const { close } = this.plans;
    if (now - this.plans.at >= PLANS_MS) {
      this.plans.at = now;
      const summary = await this.host.plans?.().catch(() => null);
      for (const { id, problem, readAt, windows } of summary?.providers ?? []) {
        if (problem || !readAt || now - Date.parse(readAt) > PLAN_FRESH_MS) continue;
        for (const { name, percent, resetsAt } of windows) {
          const key = `${id}|${name}`;
          if (percent >= PLAN_CLOSE) close.set(key, { key, name: `${PLAN_NAMES[id]} · ${name}`, percent, resetsAt: resetsAt ? Date.parse(resetsAt) : null });
          else close.delete(key);
        }
      }
    }
    for (const [key, limit] of close) if (limit.resetsAt !== null && limit.resetsAt <= now) close.delete(key);
    if (!close.size) return [];
    const rows = core.store.readEngineRows();
    const kinds = messages
      .list()
      .filter((cli) => ptyIds.includes(cli.ptyId))
      .map(({ engineId }) => engineId && launchKind(rows.find((row) => row.id === engineId) ?? { id: engineId, bin: engineId }));
    return [...close.values()].filter((limit) => kinds.some((kind) => limit.key.startsWith(`${kind}|`)));
  }

  private message(message: InboxMessage, hold: Hold | null, names: ReadonlyMap<string, string>): SeenMessage {
    const facts = this.parts.facts.messageFacts(message, hold);
    return {
      // What a CLI of another project wrote isn't Viby's to read before a person has let the first one through.
      facts: hold === "introduce" ? { ...facts, text: "(kept back until the person lets it through)" } : facts,
      from: this.end(message.from, names),
      to: this.end(message.to, names),
      toViby: isViby(message.to),
      waits: hold === "limit" || hold === "introduce" || hold === "away" ? hold : inLine(message) ? "in" : "answer",
    };
  }

  /** One end of a message. The person, and a terminal outside VibeForge, have no name in the log. */
  private end(party: Party | null, names: ReadonlyMap<string, string>): MessageEnd {
    const ptyId = party?.ptyId ?? null;
    return { ptyId, name: (ptyId && names.get(ptyId)) || (party && (isCli(party) || isViby(party)) ? party.label : "") };
  }

  // ---------------------------------------------------------------- thinking

  async think(turn: { rules: string; text: string; rounds: number; signal: AbortSignal }, watch: Watch): Promise<SideTurnResult> {
    const context = await this.context(watch);
    const brain = this.parts.brain(watch.engineId);
    if (!brain) return { ok: false, why: "failed", detail: "The CLI this watch thinks with can't be used right now. Look at Settings → Viby.", looked: [], calls: 0 };
    const result = await runSideTurn(this.parts.deps(context), { ...turn, brain, sealed: true, context, looks: (step) => step.kind === "inspect" || step.kind === "read", timeoutMs: THINK_MS });
    if (!result.ok) return result;
    const resolvedSteps = result.steps.map((step) => {
      if ((step.kind === "key" || step.kind === "tell") && !context.running.some((item) => item.id === step.target)) {
        const raw = (step.target || step.asked || "").trim().toLowerCase();
        if (raw) {
          const matches = watch.watched.filter((cli) => {
            if (!cli.ptyId || !context.running.some((item) => item.id === cli.ptyId)) return false;
            const run = context.running.find((item) => item.id === cli.ptyId);
            const label = cli.label.toLowerCase();
            const agent = run?.agentName?.toLowerCase() ?? "";
            const handle = run?.handle?.toLowerCase() ?? "";
            return label === raw || (agent !== "" && agent === raw) || (handle !== "" && handle === raw) || (agent !== "" && raw.includes(agent));
          });
          if (matches.length === 1 && matches[0].ptyId) return { ...step, target: matches[0].ptyId };
        }
      }
      return step;
    });
    // What it names has to be there. A word for the person may be about nothing in particular.
    const steps = resolvedSteps.filter((step) => {
      if (step.kind === "talk" && step.action === "person") return Boolean(step.prompt.trim());
      const issue = stepIssue(step, context);
      if (issue) this.host.logWarn?.(`Watch: a step that names nothing here was left out (${step.kind}, ${issue}).`);
      return !issue;
    });
    return { ...result, steps };
  }

  /** What its steps can name: the watched CLIs, their workspaces and copies, and what can be started there. Without the leave for that, the person hears what Viby would start. */
  private async context(watch: Watch): Promise<PlanContext> {
    const context = this.here(watch);
    const { workspaces, engines, defaultEngine, agents = [] } = await this.parts.everything();
    const here = workspaces.filter((item) => context.workspaces.some((one) => one.id === item.id));
    // Each copy twice: a name that fits two fits none, so a step finds a copy by its id alone. Else one that is gone would find another that is called much like it.
    const copies = context.copies?.flatMap((copy) => [copy, copy]);
    return { ...context, workspaces: here, copies, engines, defaultEngine, agents: agents.filter((agent) => this.agentsFor(watch).some((one) => one.id === agent.id)) };
  }

  /** Its CLIs that are open, and the workspaces and copies they are in. */
  private here(watch: Watch): PlanContext {
    return this.parts.facts.context(watch.watched.flatMap((cli) => cli.ptyId ?? []));
  }

  /** The folders of those workspaces. */
  private folders(watch: Watch): Array<{ name: string; path: string }> {
    return this.here(watch).workspaces.flatMap(({ id }) => this.parts.core.workspaceById(id) ?? []);
  }

  private agentsFor(watch: Watch) {
    const folders = this.folders(watch);
    return this.parts.core.store.listAgents().filter((agent) => folders.some((folder) => cwdAllowed(folder.path, agent.places)));
  }

  copies(watch: Watch): NonNullable<PlanContext["copies"]> {
    return this.here(watch).copies ?? [];
  }

  canStart(watch: Watch): { clis: string[]; agents: string[]; workspaces: string[] } {
    return {
      clis: this.parts.core.listEngines().filter((engine) => engine.available).map((engine) => engine.label),
      agents: this.agentsFor(watch).map((agent) => agent.name),
      workspaces: this.folders(watch).map((folder) => folder.name),
    };
  }

  // ---------------------------------------------------------------- doing

  question(id: string): string {
    return this.parts.messages.message(id)?.text ?? "";
  }

  open(watch: Watch): Condition[] {
    return this.parts.messages.askedViby().flatMap(({ id, from, text }) => {
      const cli = watch.watched.find((one) => (from?.ptyId ? one.ptyId === from.ptyId : one.runId && one.runId === from?.runId));
      return cli ? [{ key: `question:${id}`, what: "question" as const, name: cli.label, runId: cli.runId, detail: cutText(text, 200) }] : [];
    });
  }

  takeBack(watch: Watch): Carried[] {
    const { messages } = this.parts;
    // Also to one that hasn't been opened again since a restart: it would go in as soon as that is.
    const theirs = (to: Party) => watch.watched.some((cli) => (to.ptyId ? cli.ptyId === to.ptyId : Boolean(cli.runId) && this.parts.core.sessionRuns(cli.runId).includes(to.runId ?? "")));
    const waiting = messages.waitingFromViby().filter((message) => message.kind === "update" && theirs(message.to));
    return waiting.map((message) => {
      messages.withdraw(message.id, "viby");
      return { what: "withdrew", ...this.partyAbout(message.to, watch), detail: message.text };
    });
  }

  /**
   * Fail-closed deterministic auto-approval for safe ("read" | "low") one-time CLI command prompts
   * when `watch.allowed` includes `"prompts"` and the Watch LLM is rate-limited or degraded.
   */
  async autoApprove(watch: Watch, sight: WatchSight, signal: AbortSignal): Promise<Array<Carried & { key: string; ptyId: string }>> {
    if (!watch.allowed.includes("prompts")) return [];
    const { core, messages } = this.parts;
    const settings = core.store.readSettings();
    const approved: Array<Carried & { key: string; ptyId: string }> = [];
    for (const cli of sight.clis) {
      if (signal.aborted) break;
      const ptyId = cli.facts.id;
      const menu = cli.asks?.menu;
      if (!menu || !menu.whole || asksTrust(menu) || messages.stopped(ptyId)) continue;
      if (!watch.watched.some((one) => one.ptyId === ptyId)) continue;
      if (promptAnswer(menu, "yes") < 0) continue;
      if (unfit(core, menu.asks.join("\n"))) continue;
      const command = extractPromptCommand(menu);
      if (!command) continue;
      const risk = classifyCommandRisk(command, {
        protectedPaths: settings.security.protectedPaths,
        strictOffline: settings.security.strictOffline,
      });
      if ((risk.risk !== "read" && risk.risk !== "low") || risk.blocked) continue;
      const syntheticStep: OrchestratorStep = {
        id: `auto-key-${ptyId}`,
        kind: "key",
        engineId: "",
        workspaceId: "",
        branch: "",
        prompt: "yes",
        target: ptyId,
        asked: cli.label,
        state: "planned",
        error: null,
        ptyId: null,
        openedWorkspaceId: null,
      };
      const verdict = watchVerdict(
        syntheticStep,
        watch.allowed,
        (id) => watch.watched.some((one) => one.ptyId === id),
        { asked: promptDoes(menu), refuses: false, theirs: false },
      );
      if (!verdict.ok) continue;
      try {
        const pressed = await answerPrompt(this.host, ptyId, menu, "yes", signal);
        core.paneInput(ptyId, "\r", "cli");
        approved.push({
          what: "pressed",
          ...this.about(ptyId, watch),
          detail: `${scrubSecrets(promptWords(menu, 200))} → ${pressed}`,
          key: promptKey(cli),
          ptyId,
        });
      } catch {
        /* leave in pending so the next look or wake retries */
      }
    }
    return approved;
  }

  async carry(step: OrchestratorStep, watch: Watch, sight: WatchSight, signal: AbortSignal): Promise<Carried> {
    const { core, crew, messages } = this.parts;
    const { target } = step;
    switch (step.kind) {
      case "tell": {
        this.fit(step.prompt);
        messages.tellAsViby(target, step.prompt, watchFoot(watch.allowed), () => this.parts.lost(target, step.prompt));
        crew.link(target);
        return { what: "told", ...this.about(target, watch), detail: step.prompt };
      }
      case "talk":
        return this.talk(step, watch);
      case "key": {
        // Stop holds for a key as it does for a message.
        if (messages.stopped(target)) throw new Error("You stopped the messages to that CLI. They start again once you type in its terminal.");
        const menu = sight.clis.find((cli) => cli.facts.id === target)?.asks?.menu;
        if (!menu) throw new Error("It shows no menu that VibeForge can answer.");
        if (!saysNo(menu, step.prompt)) {
          this.fit(menu.asks.join("\n"));
          if (!menu.whole) throw new Error("It asks more than fits on its screen, so nothing was answered.");
        }
        const pressed = await answerPrompt(this.host, target, menu, step.prompt, signal);
        // Viby's key, not the person's: it lifts no Stop and starts no limit over.
        core.paneInput(target, "\r", "cli");
        return { what: "pressed", ...this.about(target, watch), detail: `${scrubSecrets(promptWords(menu, 200))} → ${pressed}` };
      }
      case "apply": {
        const { name, ended } = this.quiet(target);
        const result = await this.parts.copies.apply(target, undefined, { clean: true });
        const note = formatApplyResult(result, "");
        return { what: "merged", name, ...(note ? { detail: note } : {}), ended };
      }
      case "discard": {
        const { name, ended } = this.quiet(target);
        await this.parts.copies.discard(target);
        return { what: "discarded", name, ended };
      }
      case "start":
        return this.start(step, watch, signal);
      default:
        throw new Error("A watch can't do that.");
    }
  }

  private async talk(step: OrchestratorStep, watch: Watch): Promise<Carried> {
    const { crew, messages } = this.parts;
    const { target, prompt } = step;
    const message = messages.message(target);
    if (!message) throw new Error("That question isn't open any more.");
    const names = this.names();
    const from = this.partyAbout(message.from, watch);
    if (step.action === "go-on") {
      messages.letGoOn(target);
      return { what: "letGoOn", ...from, detail: this.end(message.to, names).name };
    }
    if (step.action === "withdraw") {
      messages.withdraw(target, "viby");
      return { what: "withdrew", ...this.partyAbout(message.to, watch), detail: message.text };
    }
    this.fit(prompt);
    if (isViby(message.to)) await crew.answer(target, prompt, "viby");
    else if (!messages.answerFor(target, "viby", prompt)) throw new Error("That question isn't open any more.");
    return { what: "answered", ...from, detail: prompt };
  }

  private async start(step: OrchestratorStep, watch: Watch, signal: AbortSignal): Promise<Carried> {
    const { core } = this.parts;
    this.fit(step.prompt);
    if (watch.watched.filter((cli) => !cli.closed).length >= WATCH_MOST) throw new Error("Those are too many CLIs for one watch.");
    const workspace = core.workspaceById(step.workspaceId);
    // In a copy of its own wherever there can be one, and set up the way the person has it: no other mode, and no swarm.
    const branch = workspace && (await isGitRepo(workspace.path).catch(() => false)) ? step.branch.trim() || branchFromPrompt(step.prompt) : "";
    // Watch-started CLIs stay strictly scoped to Watch permissions and never silently inherit per-session Auto-reply.
    const started: OrchestratorStep = { ...step, branch, model: "", effort: "", cliMode: undefined, agyOrchestrator: undefined, swarm: false, autoReply: false };
    await this.parts.start(started, signal);
    const [cli] = this.watched(started.ptyId ? [started.ptyId] : []);
    if (!cli) throw new Error("That CLI isn't running any more.");
    return { what: "started", name: cli.label, runId: cli.runId, detail: step.prompt, started: cli };
  }

  /** What goes to a CLI goes on to its provider, and an approval may read what it names. */
  private fit(text: string): void {
    const why = unfit(this.parts.core, text);
    if (why === "secret") throw new Error("It holds what looks like a secret, so nothing was done.");
    if (why) throw new Error("Blocked by Protected Paths in Settings → Security.");
  }

  /** A copy nobody works in any more, and the terminals that end with it. It isn't taken from under a CLI. */
  private quiet(id: string): { name: string; ended: string[] } {
    const { copies, messages } = this.parts;
    const copy = copies.list().find((item) => item.id === id);
    if (!copy) throw new Error("That copy is gone.");
    const inside = copies.clisIn(id);
    const now = this.nowMs();
    const rests = (ptyId: string) => {
      const state = messages.doing(ptyId);
      // A shell or an editor: only the person knows what is in it.
      if (!state) return false;
      return state.doing === "finished" || state.doing === "ready" || (state.doing === "background" && now - state.since >= BACKGROUND_MS);
    };
    if (!inside.every(rests)) throw new Error("Something is still open in this copy: a CLI at work, or a terminal of yours.");
    return { name: copy.name, ended: inside };
  }

  // ---------------------------------------------------------------- what is for the person

  asks(step: OrchestratorStep, watch: Watch, sight: WatchSight): ReturnType<WatchHooks["asks"]> {
    const { copies, core, messages } = this.parts;
    const { target, prompt } = step;
    const copy = () => ({ name: copies.list().find((item) => item.id === target)?.name ?? target });
    switch (step.kind) {
      case "tell":
        return { ask: "tell", ...this.about(target, watch), detail: prompt };
      case "talk": {
        const message = messages.message(target);
        if (step.action === "answer") return { ask: "answer", ...this.partyAbout(message?.from ?? null, watch), detail: prompt };
        if (step.action === "go-on") return { ask: "limit", ...this.partyAbout(message?.from ?? null, watch), detail: this.end(message?.to ?? null, this.names()).name };
        return { ask: "withdraw", ...this.partyAbout(message?.to ?? null, watch), detail: sight.messages.find(({ facts }) => facts.id === target)?.facts.text ?? "" };
      }
      case "key": {
        const words = sight.clis.find((cli) => cli.facts.id === target)?.asks?.words;
        return { ask: "press", ...this.about(target, watch), detail: [words, prompt].filter(Boolean).join(" → ") };
      }
      case "apply":
        return { ask: "merge", ...copy() };
      case "discard":
        return { ask: "discard", ...copy() };
      case "start": {
        const agent = step.agentId ? core.store.getAgent(step.agentId)?.name : null;
        return { ask: "start", name: agent ?? core.resolveEngine(step.engineId)?.row.label ?? step.engineId, detail: prompt };
      }
      default:
        return { ask: "other", detail: [step.kind, step.action, prompt || target].filter(Boolean).join(" · ") };
    }
  }

  wants(entry: WatchEntry, watch: Watch): void {
    const { core, crew } = this.parts;
    const question = /^question:(.+)$/.exec(entry.key ?? "")?.[1];
    // Its card has what Viby would answer, or what there is to decide.
    if (question) crew.leave(question, entry.ask === "answer" ? { draft: entry.detail } : entry.ask === "person" ? { passed: entry.detail } : {});
    const run = entry.runId ? core.store.getRun(entry.runId) : null;
    if (core.workspaceById(run?.workspaceId)?.muted) return;
    // A prompt on a CLI's screen, and a message that waits for the person, are said by the window for every CLI, watched or not (ui/watch.tsx).
    if (entry.ask !== "prompt" && entry.ask !== "limit" && entry.ask !== "introduce") this.host.watchNeeds?.(entry);
    this.parts.onWatchNeeds?.(entry, watch);
  }

  stopping(watchId: string, how: WatchEnd): void {
    this.parts.onWatchStopping?.(watchId, how);
  }

  ended(watch: Watch, report: WatchReport): void {
    // Watch ending clears only watch-local caches; per-session CrewChannel Auto-reply stays untouched.
    this.answers.clear();
    this.heads.clear();
    this.parts.ended(watch, report);
  }

  held(): boolean {
    return this.host.remotePaused?.() ?? false;
  }

  perHour(): number {
    return this.parts.core.store.readSettings().orchestrator.watch?.perHour ?? WATCH_PER_HOUR;
  }

  /** A CLI in the log: as the watch calls it, or by its name of now. */
  private about(ptyId: string, watch: Watch): Pick<WatchEntry, "name" | "runId"> {
    const known = watch.watched.find((cli) => cli.ptyId === ptyId);
    const name = known?.label ?? this.names().get(ptyId);
    return { ...(name ? { name } : {}), runId: known?.runId ?? this.runOf(ptyId) };
  }

  private partyAbout(party: Party | null, watch: Watch): Pick<WatchEntry, "name" | "runId"> {
    if (party?.ptyId) return this.about(party.ptyId, watch);
    return party && isCli(party) ? { name: party.label, ...(party.runId ? { runId: party.runId } : {}) } : {};
  }
}
