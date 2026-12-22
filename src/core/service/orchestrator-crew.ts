import { isOpen, type InboxMessage } from "../../shared/inbox.js";
import { asksSomething, needsPerson } from "../../shared/messages.js";
import type { MaestroNote, OrchestratorTurn } from "../../shared/orchestrator.js";
import { VIBY_FOOT } from "../agent-talk.js";
import { isCodingCli } from "../checkout.js";
import type { TalkAnswers } from "../control.js";
import type { LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { MessageDesk, TellInput, TellResult } from "./messages.js";
import { unfit } from "./orchestrator-utils.js";

type Result = TalkAnswers["viby"];
type Action = "draft" | "send" | "dismiss" | "auto" | "pause";
type CrewKind = Extract<MaestroNote["kind"], "status" | "question">;

/** A CLI that Viby started or wrote to. Only while VibeForge runs. */
interface Link {
  pty: string;
  token: string;
  session: string;
  assignment: string;
  /** What the two last said to each other. */
  history: string[];
  /** What it last reported, when (ms), and on which card. */
  report?: { text: string; at: number; card: string };
  /** Its reports, and the answers Viby gave it by itself, since a person last wrote to it. */
  reports: number;
  answers: number;
  /** The planner a person lets answer it, as crewPlanner names it. */
  auto?: string;
  /** Its newest card in the conversation. */
  latest?: string;
}

/** What is going on about one open question. Only while VibeForge runs: the question itself is kept (Inbox). */
interface Work {
  /** Ends the command that asked, while it waits for the answer. */
  complete?: (result: Result) => void;
  /** Viby is thinking of an answer; `alone`, to give it by itself. */
  controller?: AbortController;
  alone?: boolean;
  draft?: string;
  failed?: boolean;
  /** What the person has to decide: Viby left the question to them. */
  passed?: string;
  /** Viby has given its CLI this many answers by itself, which is the most it may. */
  limited?: number;
}

/** What Viby is told to answer a question with. */
export interface CrewAsk {
  question: InboxMessage;
  ptyId: string;
  assignment: string;
  recent: string[];
}

/** An answer, or what the person has to decide first. */
export type CrewThought = { say: string } | { person: string };

interface Hooks {
  /** Puts a card in the conversation, in place of an earlier one when that is given. */
  post: (session: LiveSession, kind: CrewKind, body: string, more: { question?: string; instead?: string }) => { id: string; note: MaestroNote };
  /** The card a question has there. */
  card: (question: string) => OrchestratorTurn | undefined;
  save: () => void;
  planner: () => string;
  think: (ask: CrewAsk, signal: AbortSignal, planner: string) => Promise<CrewThought | null>;
  /** This question waits for the person now. `passed`: what they have to decide, when Viby says so. */
  needed: (question: InboxMessage, passed?: string) => void;
  /** Viby keeps watch over the CLI in this terminal, and sees to this question of its there. */
  watched: (question: InboxMessage, pty: string) => boolean;
}

function identity(s: LiveSession): string {
  return JSON.stringify([s.startedAt, s.workspaceId, s.kind === "run" ? s.runId : [s.programEngineId, s.cliSince, s.programCwd]]);
}

/** Questions a CLI may have open with Viby at once, and all of them together. */
const MOST_EACH = 3;
const MOST = 12;
/** How long `vibeforge viby ask` waits, unless told otherwise, and at most. The question stays open after that. */
const WAIT_MS = 2 * 60 * 1000;
const WAIT_MOST_MS = 9 * 60 * 1000;

const refuse = (error: string) => ({ ok: false as const, error });
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const CLOSED = "Viby isn't taking messages from this CLI any more.";
const NOT_LINKED = "Viby takes messages only from CLIs it started, wrote to or keeps watch over. Ask the person in your own terminal instead.";
const STAYS_OPEN = "Your question stays open, and the answer comes to you as a message. Carry on with something else until then.";

/**
 * The CLIs that Viby started or wrote to can write back: a report goes on a card in the
 * conversation, and a question stays open until Viby or the person answers it. The command that
 * asked prints the answer while it waits; after that it goes to the CLI as a message, like any
 * other. A CLI stays linked for as long as it runs, whatever the conversation, and is known by its
 * terminal's token, never by a name it gives. Viby answers by itself only a CLI a person has
 * allowed that for, or put under its watch (watch.ts), and never allows anything.
 */
export class CrewChannel {
  private readonly links = new Map<string, Link>();
  /** By the question's message id. */
  private readonly work = new Map<string, Work>();
  private closed = false;

  constructor(
    private readonly core: ServiceCore,
    private readonly messages: MessageDesk,
    private readonly hooks: Hooks,
  ) {}

  private clean(raw: string): string | null {
    if (typeof raw !== "string" || raw.length > 1200 || /[\x00-\x1f\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/u.test(raw.trim())) return null;
    const text = raw.trim();
    return text && !unfit(this.core, text) ? text : null;
  }

  // ---------------------------------------------------------------- who is linked

  /** Whether CLIs may write to Viby at all, by Settings. */
  private get on(): boolean {
    const { agentTalk, security } = this.core.store.readSettings();
    return !this.closed && agentTalk.on && security.controlSocketPolicy === "full";
  }

  /** Bind only after a launch or actual message delivery, never from a claimed handle. A new assignment starts afresh; what is still open stays open. */
  connect(pty: string, assignment: string): void {
    const session = this.core.live.get(pty);
    const token = this.core.ptyTokens.get(pty);
    if (!this.on || this.messages.stopped(pty) || !session || !token || !isCodingCli(session)) return;
    const known = this.links.get(pty);
    const { report, latest } = known && this.current(known) ? known : {};
    this.links.set(pty, { pty, token, session: identity(session), assignment: this.clean(assignment) ?? "", history: [], reports: 0, answers: 0, report, latest });
    this.core.emit("orchestrator");
  }

  /** Viby has to do with this CLI from now on, so it may write to Viby. What is known of one it has to do with already stays. */
  link(pty: string): void {
    const known = this.links.get(pty);
    if (!known || !this.current(known)) this.connect(pty, "");
  }

  /** A CLI that has asked Viby something was linked then: it is again once it is back after a restart, in another terminal. */
  private relink(pty: string): Link | undefined {
    const asked = this.messages.askedVibyBy(pty);
    const question = asked.findLast(isOpen);
    // Its answer may have come while it was away, so that nothing is open any more.
    const began = Date.parse(this.core.live.get(pty)?.startedAt ?? "");
    if (!question && !asked.some(({ at }) => at < began)) return undefined;
    this.connect(pty, "");
    const link = this.links.get(pty);
    const card = question && this.hooks.card(question.id);
    if (link && card?.note) {
      link.latest = card.id;
      card.note.ptyId = pty;
    }
    return link;
  }

  private current(link: Link): LiveSession | null {
    const session = this.core.live.get(link.pty);
    if (!this.on || this.links.get(link.pty) !== link || this.messages.stopped(link.pty)) return null;
    return session && isCodingCli(session) && this.core.ptyTokens.get(link.pty) === link.token && identity(session) === link.session ? session : null;
  }

  /** What a CLI last reported to Viby, and when (ms). */
  reportOf(pty: string): Pick<NonNullable<Link["report"]>, "text" | "at"> | null {
    return this.links.get(pty)?.report ?? null;
  }

  // ---------------------------------------------------------------- the conversation

  private isOpen(id: string | undefined): boolean {
    const question = this.messages.message(id);
    return Boolean(question && isOpen(question));
  }

  /** Whether this turn is the card of a question that is still open. */
  holds(turn: OrchestratorTurn): boolean {
    return this.isOpen(turn.note?.question);
  }

  private forgetCard(turn: OrchestratorTurn): void {
    const link = turn.note && this.links.get(turn.note.ptyId);
    if (link?.latest === turn.id) {
      link.latest = undefined;
      link.auto = undefined;
    }
  }

  /** Keep open questions addressable even while other CLIs send updates. */
  trim(turns: OrchestratorTurn[], limit: number): void {
    const reports = turns.filter((turn) => turn.note?.kind === "status" || turn.note?.kind === "question");
    if (reports.length <= 40 && turns.length <= limit) return;
    for (const turn of reports.filter((item) => !this.holds(item)).slice(0, Math.max(0, reports.length - 40))) {
      this.forgetCard(turn);
      turns.splice(turns.indexOf(turn), 1);
    }
    while (turns.length > limit) {
      const index = turns.findIndex((turn) => !this.holds(turn) && turn.plan !== "running" && turn.plan !== "waiting");
      this.forgetCard(turns.splice(Math.max(0, index), 1)[0]);
    }
  }

  /** A card with its controls: an open question's, and a CLI's newest one. None of that goes to disk. */
  visible(turn: OrchestratorTurn, canDraft: () => boolean): OrchestratorTurn {
    const { note } = turn;
    if (!note || (note.kind !== "question" && note.kind !== "status")) return turn;
    const question = this.messages.message(note.question);
    const open = question && isOpen(question) ? question : null;
    // After a restart its CLI has another terminal, or none until it is continued.
    const pty = open ? (open.from?.ptyId ?? "") : note.ptyId;
    const link = this.links.get(pty) ?? (open ? this.relink(pty) : undefined);
    const linked = link && this.current(link) ? link : null;
    if (!open && linked?.latest !== turn.id) return turn;
    const work = open ? this.work.get(open.id) : undefined;
    const crew = {
      id: open?.id ?? turn.id,
      auto: Boolean(linked?.auto),
      canDraft: Boolean(linked) && canDraft(),
      pending: Boolean(open),
      drafting: Boolean(work?.controller),
      alone: Boolean(open && this.answers(open.id)),
      draft: work?.draft,
      failed: work?.failed,
      passed: work?.passed,
      limited: linked?.auto ? work?.limited : undefined,
      away: Boolean(open && !pty),
      review: this.core.store.readSettings().orchestrator.mode === "plan",
    };
    return { ...turn, note: { ...note, ptyId: pty, crew } };
  }

  // ---------------------------------------------------------------- a CLI writes

  /**
   * `vibeforge viby status|ask`. `more.hold` false: a question whose command doesn't wait for the
   * answer. When the wait runs out, or the command goes away, the question stays open.
   */
  async receive(
    pty: string,
    kind: "status" | "ask",
    raw: string,
    timeoutMs: number | undefined,
    gone: AbortSignal,
    more: { hold?: boolean; blocker?: boolean } = {},
  ): Promise<Result> {
    if (!this.on) return refuse(CLOSED);
    const link = this.links.get(pty) ?? this.relink(pty);
    if (!link || gone.aborted || !this.current(link)) return refuse(NOT_LINKED);
    if (!(await this.core.refreshShellForeground(pty, true))) return refuse(CLOSED);
    const session = this.current(link);
    if (!session || gone.aborted) return refuse(CLOSED);
    const text = this.clean(raw);
    if (!text) return refuse("Use one short line without secrets, hidden characters or protected paths.");
    if (kind === "status") return this.report(link, session, text);

    const open = this.messages.askedViby();
    const mine = open.filter((question) => question.from?.ptyId === pty);
    // The same words again: it waits again for the question it has open.
    const again = mine.find((question) => question.text === text);
    if (!again && mine.length >= MOST_EACH) return refuse(`You have ${mine.length} questions open with Viby. Their answers come to you as messages. Take one back first: vibeforge inbox withdraw ${mine[0].id}`);
    if (!again && open.length >= MOST) return refuse("Viby has too many open questions. Try again later.");
    const question = again ?? this.messages.askViby(pty, more.blocker ? "blocker" : "question", text);
    if (!question) return refuse(CLOSED);
    if (!again) {
      link.latest = this.hooks.post(session, "question", text, { question: question.id }).id;
      this.consider(question, link);
    }
    const stillOpen = (note = STAYS_OPEN): Result => ({ ok: true, id: question.id, timedOut: true, note });
    if (more.hold === false) {
      this.hooks.save();
      return stillOpen();
    }
    const work = this.workOn(question.id);
    // A command that waited for it before has gone, or this one takes its place.
    work.complete?.(stillOpen());
    return new Promise<Result>((resolve) => {
      const ms = Math.max(1000, Math.min(timeoutMs ?? WAIT_MS, WAIT_MOST_MS));
      const timer = setTimeout(() => complete(stillOpen()), ms);
      timer.unref();
      const left = () => complete(stillOpen());
      const complete = (result: Result) => {
        if (work.complete !== complete) return;
        work.complete = undefined;
        clearTimeout(timer);
        gone.removeEventListener("abort", left);
        resolve(result);
        this.core.emit("live");
      };
      work.complete = complete;
      gone.addEventListener("abort", left, { once: true });
      if (gone.aborted) left();
      this.hooks.save();
    });
  }

  /** `vibeforge tell viby "…"`: a question, like `viby ask` without waiting for it, or a report. */
  async told({ fromPty, text, kind, re, wait, timeoutMs, gone }: TellInput): Promise<TellResult> {
    if (!fromPty) return refuse("Only a CLI in a VibeForge terminal can write to Viby.");
    const asks = wait || kind === "question" || kind === "blocker" || (!kind && !re && asksSomething(text));
    const result = await this.receive(fromPty, asks ? "ask" : "status", text, timeoutMs, gone ?? new AbortController().signal, { hold: Boolean(wait), blocker: kind === "blocker" });
    if (!result.ok) return result;
    const { id = "", reply = null, by, note } = result;
    const whose = by === "person" ? "This is the person's answer." : by === "viby" ? VIBY_FOOT : note;
    return { ok: true, to: "viby", id, delivered: "sent", ...(wait ? { reply, ...(reply ? {} : { timedOut: true }) } : {}), ...(whose ? { note: whose } : {}) };
  }

  private report(link: Link, session: LiveSession, text: string): Result {
    // Past the limit the newest one takes the place of the last, so a long night doesn't bury the rest.
    const full = link.reports >= this.core.store.readSettings().agentTalk.maxMessages;
    const card = this.hooks.post(session, "status", text, { instead: full ? link.report?.card : undefined }).id;
    link.reports += 1;
    link.report = { text, at: this.core.now().getTime(), card };
    link.latest = card;
    this.remember(link, "Status", text);
    this.hooks.save();
    return { ok: true };
  }

  private remember(link: Link, role: string, text: string): void {
    link.history = [...link.history, `${role}: ${text}`].slice(-6);
  }

  private workOn(id: string): Work {
    const known = this.work.get(id);
    if (known) return known;
    const work: Work = {};
    this.work.set(id, work);
    return work;
  }

  /** A new question: Viby answers it by itself where a person allowed that, and otherwise the person hears of it. */
  private consider(question: InboxMessage, link: Link): void {
    if (this.hooks.watched(question, link.pty)) return;
    const most = this.core.store.readSettings().agentTalk.maxMessages;
    if (link.auto && link.answers < most) this.think(question, true);
    else {
      if (link.auto) this.workOn(question.id).limited = most;
      this.hooks.needed(question);
    }
  }

  // ---------------------------------------------------------------- answering

  /** No automatic call to a planner until a person opts this specific CLI in. A draft may only answer the question it was made for. */
  private think(question: InboxMessage, automatic = false): void {
    const link = this.links.get(question.from?.ptyId ?? "");
    const work = this.workOn(question.id);
    if (!link || work.controller) return;
    const planner = this.hooks.planner();
    if (!planner || (automatic && planner !== link.auto)) {
      link.auto = undefined;
      work.failed = true;
      this.hooks.save();
      if (automatic) this.hooks.needed(question);
      return;
    }
    const controller = new AbortController();
    Object.assign(work, { controller, alone: automatic, failed: false, passed: undefined });
    this.hooks.save();
    this.core.emit("working");
    const ask: CrewAsk = {
      question,
      ptyId: link.pty,
      assignment: this.clean(link.assignment) ?? "",
      recent: link.history.filter((line) => this.clean(line)),
    };
    const over = () => controller.signal.aborted || !this.isOpen(question.id);
    // Whether a person still lets this planner answer by itself is looked at again right before it does.
    const may = () => !controller.signal.aborted && this.links.get(link.pty)?.auto === this.hooks.planner() && this.core.store.readSettings().orchestrator.mode !== "plan";
    void this.hooks
      .think(ask, controller.signal, planner)
      .catch(() => null)
      .then(async (thought) => {
        if (over()) return;
        const draft = thought && "say" in thought ? this.clean(oneLine(thought.say)) : null;
        if (automatic && draft && !needsPerson(draft) && !needsPerson(question.text) && (await this.send(question.id, draft, "viby", may))) return;
        if (over()) return;
        work.controller = undefined;
        work.draft = draft ?? undefined;
        work.passed = thought && "person" in thought ? (this.clean(oneLine(thought.person)) ?? undefined) : undefined;
        work.failed = !draft && !(thought && "person" in thought);
        this.hooks.save();
        this.core.emit("working");
        if (automatic) this.hooks.needed(question, work.passed);
      });
  }

  /** An answer from the person's conversation with Viby, or Viby's own on a watch, which is their leave for it. Throws when it can't go out. */
  async answer(id: string, text: string, by: "person" | "viby"): Promise<void> {
    const answer = oneLine(text);
    if (!this.clean(answer)) throw new Error("That answer can't be sent. Keep it short, without secrets or protected paths.");
    if (!(await this.send(id, answer, by))) throw new Error("That question isn't open any more.");
  }

  private async send(id: string, raw: string, by: "person" | "viby", may: () => boolean = () => true): Promise<boolean> {
    const text = this.clean(raw);
    const pty = this.messages.message(id)?.from?.ptyId;
    // Another CLI may run in its terminal by now: its questions close with that.
    if (pty) await this.core.refreshShellForeground(pty, true);
    if (!text || !may() || !this.on || !this.messages.askedViby().some((question) => question.id === id)) return false;
    const link = this.links.get(pty ?? "");
    const work = this.work.get(id);
    const question = this.messages.message(id);
    if (!question || !this.messages.answerFor(id, by, text, Boolean(work?.complete))) return false;
    const card = this.hooks.card(id)?.note;
    if (card) card.answer = { by, text };
    if (link) {
      this.remember(link, "Question", question.text);
      this.remember(link, by === "person" ? "Person" : "Viby", text);
      if (by === "viby") link.answers += 1;
      else link.reports = link.answers = 0;
    }
    this.finish(id, { ok: true, id, by, reply: text });
    this.hooks.save();
    return true;
  }

  /** Nothing more goes on about this question; a command that still waits for it gets `result`. */
  private finish(id: string, result: Result): void {
    const work = this.work.get(id);
    if (!work) return;
    this.work.delete(id);
    work.controller?.abort();
    work.complete?.(result);
  }

  /** What a person does on a card. `id` is the question's, or the card's own when nothing is asked there. */
  async respond(id: string, action: Action, text?: string): Promise<boolean> {
    if (!id || typeof id !== "string" || !this.on) return false;
    const question = this.messages.askedViby().find((item) => item.id === id);
    const link = question ? this.links.get(question.from?.ptyId ?? "") : [...this.links.values()].find((item) => item.latest === id);
    const linked = link && this.current(link) ? link : null;
    if (!question && !linked) return false;
    const work = question ? this.workOn(question.id) : null;
    switch (action) {
      case "send":
        return Boolean(question && (await this.send(question.id, text ?? "", "person")));
      case "dismiss":
        if (!question) return false;
        this.messages.closeQuestion(question.id, work?.complete ? undefined : "The person closed it without an answer.");
        this.finish(question.id, refuse("The person closed the question without an answer."));
        this.hooks.save();
        return true;
      case "pause":
        if (!linked) return false;
        linked.auto = undefined;
        this.stopThinking(linked.pty);
        this.hooks.save();
        return true;
      case "auto": {
        const planner = this.hooks.planner();
        if (!linked || !planner) return false;
        Object.assign(linked, { auto: planner, answers: 0 });
        for (const open of this.messages.askedViby()) {
          const { draft, controller } = this.workOn(open.id);
          if (open.from?.ptyId === linked.pty && !draft && !controller && !this.hooks.watched(open, linked.pty)) this.think(open, true);
        }
        this.hooks.save();
        return true;
      }
      case "draft":
        if (!question || !linked || work?.controller) return false;
        this.think(question);
        return true;
      default:
        return false;
    }
  }

  /** Ends what Viby is thinking of, for one terminal or for all. The questions stay open. */
  private stopThinking(pty?: string): void {
    for (const [id, work] of this.work) {
      if (!work.controller || (pty && this.messages.message(id)?.from?.ptyId !== pty)) continue;
      work.controller.abort();
      work.controller = undefined;
      this.core.emit("working");
    }
  }

  // ---------------------------------------------------------------- what else happens

  personTyped(pty: string): void {
    const link = this.links.get(pty);
    if (link) link.reports = link.answers = 0;
  }

  /** `by` wants this CLI now: its commands that wait for an answer let go of its turn, so that it can read what came. */
  letGo(pty: string, by: string): void {
    for (const [id, work] of this.work) {
      if (this.messages.message(id)?.from?.ptyId !== pty) continue;
      work.complete?.({ ok: true, id, timedOut: true, note: `${by} wrote to you, so this stopped waiting. ${STAYS_OPEN}` });
    }
  }

  /** Whether the command that asked this still waits for the answer. */
  waitsFor(id: string): boolean {
    return Boolean(this.work.get(id)?.complete);
  }

  /** Whether Viby sees to this question by itself now, without the person. */
  answers(id: string): boolean {
    const work = this.work.get(id);
    const question = this.messages.message(id);
    return Boolean(work?.controller && work.alone) || Boolean(question?.from?.ptyId && isOpen(question) && this.hooks.watched(question, question.from.ptyId));
  }

  /** Viby, on watch, leaves a question to the person: with what it would answer, or what they have to decide. */
  leave(id: string, { draft, passed }: { draft?: string; passed?: string } = {}): void {
    if (!this.isOpen(id)) return;
    const work = this.workOn(id);
    if (draft && !work.draft) work.draft = this.clean(oneLine(draft)) ?? undefined;
    if (passed) work.passed = this.clean(oneLine(passed)) ?? undefined;
    this.hooks.save();
    this.core.emit("working");
  }

  /** Commands that wait for a question nobody can answer any more end. */
  private sweep(): void {
    this.messages.askedViby();
    for (const id of [...this.work.keys()]) if (!this.isOpen(id)) this.finish(id, refuse(CLOSED));
  }

  /** The CLI in this terminal is gone, or a person pressed Stop on it: nothing more goes between it and Viby. */
  disconnect(pty: string): void {
    const link = this.links.get(pty);
    this.links.delete(pty);
    for (const question of this.messages.askedViby()) if (question.from?.ptyId === pty) this.messages.closeQuestion(question.id);
    this.sweep();
    if (link?.latest) this.core.emit("orchestrator");
  }

  /** Another CLI may run in this terminal now, or the same one in another folder. */
  recheck(pty: string): void {
    const link = this.links.get(pty);
    if (link && !this.current(link)) this.disconnect(pty);
  }

  /** Viby answers nobody by itself any more, until a person allows it again. Questions stay open, and who is linked stays linked. */
  endAuto(): void {
    const thinking = [...this.work].filter(([, work]) => work.controller).map(([id]) => this.messages.message(id));
    const were = new Set([...this.links.values()].filter((link) => link.auto).map((link) => link.pty));
    for (const link of this.links.values()) link.auto = undefined;
    this.stopThinking();
    // It was about to answer these: now they wait for the person.
    for (const question of thinking) if (question?.from?.ptyId && were.has(question.from.ptyId)) this.hooks.needed(question);
    if (were.size || thinking.length) this.core.emit("orchestrator");
  }

  /** CLIs may not write to Viby any more (Settings): every link and question ends. */
  reset(): void {
    for (const question of this.messages.askedViby()) this.messages.closeQuestion(question.id);
    this.links.clear();
    this.sweep();
    this.core.emit("orchestrator");
  }

  /** What a person allowed doesn't go on behind a locked screen. */
  setLocked(locked: boolean): void {
    if (locked) this.endAuto();
  }

  /** VibeForge closes. The questions are kept for the next start (Inbox). */
  close(): void {
    this.closed = true;
    this.stopThinking();
    for (const [id, work] of [...this.work]) work.complete?.({ ok: true, id, timedOut: true, note: STAYS_OPEN });
    this.work.clear();
    this.links.clear();
  }
}
