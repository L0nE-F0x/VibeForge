import { asksPerson, choicesOpen, numberedMenuOpen } from "../../shared/orchestrator-intel.js";
import { answerFromScreen, beganWith, belowOnScreen, cleanText, SETTLE_MS } from "../agent-talk.js";
import { cliIn, isCodingCli } from "../checkout.js";
import { holds, replyLogFor, type ReplyLog, type TakenBy } from "../replies.js";
import { sessionIdFromArgs } from "../session-ids.js";
import type { LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { Inbox } from "./messages-inbox.js";
import type { Roster } from "./messages-who.js";

/** A CLI whose log should have the answer, but doesn't after this long quiet, is read from its screen. */
const LOG_PATIENCE_MS = 30_000;
/** An answer to something that isn't a question of its own is given up on this long after the sender stopped waiting. */
const LATE_ANSWER_MS = 30 * 60 * 1000;

export type Answered = {
  reply: string | null;
  fromScreen: boolean;
  /** Who answered for the CLI that was asked, when it didn't itself. */
  by?: "viby" | "person";
  /** Read off the screen because the CLI never got going (it never worked, then went quiet). */
  stuck?: boolean;
  /** Not an answer the CLI gave itself: the last message of a turn that read other things besides the question. */
  endOfTurn?: boolean;
  /** The asker's other questions which that turn read too: no other answer comes to those. */
  also?: string[];
};

/** Why a wait ends without an answer, when that isn't for its time. */
export interface NoAnswer {
  /** Who wrote to the one that waits. */
  by?: string;
  /** The CLI that has the question is quiet, and its turn gave no answer: it was stopped, most likely. */
  quiet?: boolean;
}

/** A quiet CLI that asks a person something is looked at again this often, for whether that is over. */
const LOOK_AGAIN_MS = 10_000;
/** Words that only read like a prompt are an answer after all when they still stand there after this many looks, "(y/n)" after more. An open menu never is. */
const PROMPT_LOOKS = 6;
const CHOICE_LOOKS = 30;

/** A question one CLI has open with another, which was given it. */
export interface OpenQuestion {
  /** The terminal that asked. */
  asker: string;
  id: string;
  began: string;
}

/** What Answers needs of the rest. */
export interface AnswerHooks {
  /** Starts the once-a-second pass that checks on each waiter (see MessageDesk.pump). */
  wake: () => void;
  /** An answer that came after its sender stopped waiting, to the sender as a message. Returns that message's id. */
  forward: (from: string, to: string, answer: LateAnswer) => string | null;
  /** The CLI that was asked closed, or went quiet without an answer: the asker, which has stopped waiting, hears of it. */
  unanswered: (question: { id: string; began: string; asker: string; asked: string; cli: string | null }, how: "closed" | "quiet") => void;
  /** `by` wrote to `asker`: a command of its that waits for Viby's answer lets go of its turn too. */
  called: (asker: string, by: string) => void;
}

/** An answer on its way to an asker that has stopped waiting for it. */
export interface LateAnswer {
  reply: string;
  /** The questions it answers, when it was those. */
  questions: Array<{ id: string; began: string }>;
  endOfTurn?: boolean;
  fromScreen?: boolean;
  /** Which CLI asked (see cliIn): another one that runs in its terminal now isn't sent the answer. */
  cli: string | null;
}

/**
 * What waiting for an answer is for: `done` gets the answer, or null once the deadline passes or
 * something else ends the wait (`why`).
 */
export interface WaitSpec {
  /** The message's id, when it is a question or a blocker: it stays open until it is answered, and only the turn that took it has the answer. */
  id?: string;
  /** How the question began, to remind the asker when the answer comes late. */
  began?: string;
  /** What the CLI that was asked is called, for when it has closed. */
  asked?: string;
  /** It went in in the middle of a turn, so that turn's last message isn't an answer to this alone. */
  midTurn?: boolean;
  /** Nor is it when the CLI was asked other things in the same paste. */
  shared?: boolean;
  /** Its CLI read it by its own command (`vibeforge inbox`): its log doesn't have it as something it was told. */
  itself?: boolean;
  /**
   * Only the CLI's own log can say that it was answered, not its screen: nothing showed that the
   * message arrived, a person has yet to send it, its CLI went quiet without an answer, or was
   * continued after a restart and still shows what was there before.
   */
  logOnly?: boolean;
  /** Nobody waits for it any more, from the start: the answer goes to the sender as a message. */
  over?: boolean;
  /** Words only this message has (its id), or the first line of what was sent, to find that prompt in the CLI's log. */
  words: string;
  /** All of what was sent, to find where the answer starts on a screen. */
  sent?: string;
  deadline: number;
  done: (answered: Answered | null, why?: NoAnswer) => void;
  /** The CLI went away, or (`stopped`) a person pressed Stop on it or on the sender. */
  dropped?: (why: string, stopped: boolean) => void;
  /** Aborts when the sender stops waiting early (its own tool timed out): the answer then goes to it as a message. */
  gone?: AbortSignal;
  /** Once the sender has stopped waiting: what to do with an answer or an end, and for how long to keep watching. Without it, an answer is forwarded as a message. */
  after?: { answered: (answered: Answered) => void; ended: () => void; forMs: number };
  /**
   * A CLI that drew one screen and never moved (a trust question as it starts) never goes "quiet":
   * it counts as quiet this long after the watch began.
   */
  stuckMs?: number;
  /** Internal watcher (e.g. routine turn completion): does not show agent-talk chips on the pane. */
  internal?: boolean;
  /**
   * Read the screen only for a quiet spell that began after this (ms), not one since `since`: a
   * routine that looked at its screen once waits for the CLI's next quiet spell before looking again.
   */
  quietAfter?: number;
}

interface Waiter extends WaitSpec {
  /** When the message was pasted; the answer is the turn after it. */
  since: number;
  abort: AbortController;
  logKind: ReplyLog | null;
  /** The folder its CLI works in, whose log has the answer. */
  cwd: string;
  /** Distinct secondary folder (e.g. startup cwd vs. shell-moved programCwd) to search alongside `cwd`. */
  altCwd?: string;
  /** The deadline passed and the sender was told; the answer goes to `forwardTo` as a message. */
  gaveUp: boolean;
  /** Its screen isn't read again before this (ms). */
  notBefore?: number;
  /** How often its screen read like a prompt for a person. */
  prompts?: number;
  forwardTo: string | null;
  /** The CLI in front in `forwardTo` when it asked. */
  askerCli: string | null;
  /** The CLI that was asked: another one that has started in its terminal since won't answer. */
  askedCli: string | null;
  /** Its session as it last was, for a question it read by itself: once it has closed, only that says whose log to read. */
  session?: LiveSession;
}

/**
 * Answers to what was sent: from the CLI itself when it answers a question with `vibeforge tell`,
 * from its own log when VibeForge reads that CLI's logs, else the end of its screen once it has
 * worked and gone quiet. Past the deadline the sender is told it's still going, and the answer
 * follows as a message (or goes where `WaitSpec.after` says). A question stays open until then.
 */
export class Answers {
  /** Who is waited on, by terminal. */
  private readonly waiting = new Map<string, Waiter[]>();

  constructor(
    private readonly core: ServiceCore,
    private readonly roster: Roster,
    /** Which questions are open. */
    private readonly inbox: Inbox,
    private readonly hooks: AnswerHooks,
  ) {}

  /** How many terminals are waited on. */
  get size(): number {
    return this.waiting.size;
  }

  close(): void {
    for (const list of this.waiting.values()) for (const waiter of list) waiter.abort.abort();
  }

  /** What was sent and is still being answered: a saved file one names is kept. */
  texts(): string[] {
    return [...this.waiting.values()].flat().map((waiter) => waiter.sent ?? "");
  }

  /** For `ptyId`'s pane: whether a command waits for it, and the terminal a task it works on reports to. */
  waitedOn(ptyId: string): { any: boolean; reportsTo: string | null } {
    const mine = (this.waiting.get(ptyId) ?? []).filter((waiter) => !waiter.internal && (waiter.after || !waiter.gaveUp));
    const reporting = mine.find((waiter) => waiter.after && waiter.forwardTo);
    return { any: mine.length > 0, reportsTo: reporting?.forwardTo ?? null };
  }

  /** Tasks `asker` handed out that are still working: started, and not reported back yet. */
  reportingTo(asker: string): number {
    let count = 0;
    for (const list of this.waiting.values()) for (const waiter of list) if (waiter.after && waiter.forwardTo === asker) count += 1;
    return count;
  }

  /** Who still owes `asker` an answer to a question: not one that was told not to count on it. */
  owing(asker: string): string[] {
    return [...this.waiting.values()].flat().flatMap((waiter) => (waiter.id && waiter.forwardTo === asker && !waiter.logOnly && this.askerThere(waiter) ? [waiter.asked ?? "another CLI"] : []));
  }

  /** Whether the answer to this question, which has gone in, is still counted on. */
  owes(id: string): boolean {
    return [...this.waiting.values()].flat().some((waiter) => waiter.id === id && !waiter.logOnly);
  }

  /** The questions other CLIs have open with `asked`, which has been given them, oldest first. */
  openFor(asked: string): OpenQuestion[] {
    return this.inbox.askedOf(asked).flatMap(({ id, from, text }) => (from?.ptyId ? [{ asker: from.ptyId, id, began: beganWith(text) }] : []));
  }

  /** Whether the command that asked this is holding its turn open for the answer. */
  held(id: string): boolean {
    return [...this.waiting.values()].flat().some((waiter) => waiter.id === id && !waiter.gaveUp);
  }

  /** Whether the answer to this question is waited for: after a restart nobody does, until its CLIs are open again. */
  waitsFor(id: string): boolean {
    return [...this.waiting.values()].flat().some((waiter) => waiter.id === id);
  }

  /** Its asker has replaced this question: nothing is waited for any more. */
  forget(id: string, why: string): void {
    for (const [target, list] of [...this.waiting]) {
      for (const waiter of list.filter((item) => item.id === id)) if (this.takeWaiter(target, waiter) && !waiter.gaveUp) waiter.dropped?.(why, false);
    }
  }

  private settled(id: string | undefined, how: "turn" | "closed" | "stopped", by?: string | null): void {
    const question = this.inbox.get(id);
    if (question) this.inbox.settle(question, how, by ?? undefined);
  }

  /** The turn that took what a waiter waits for, by its CLI's log. */
  private async turnOf(waiter: Waiter): Promise<TakenBy | null> {
    const { turnOf } = this.core.options.host;
    if (!waiter.logKind || !turnOf) return null;
    return turnOf({
      kind: waiter.logKind,
      cwd: waiter.cwd,
      ...(waiter.altCwd ? { altCwd: waiter.altCwd } : {}),
      since: waiter.since - 2000,
      words: waiter.words,
    }).catch(() => null);
  }

  /** Whether the CLI that asked still runs: its terminal may have closed, or run another one by now. */
  private askerThere(waiter: Waiter): boolean {
    const asker = waiter.forwardTo ? this.core.live.get(waiter.forwardTo) : undefined;
    return Boolean(asker && cliIn(asker) === waiter.askerCli);
  }

  /**
   * `asked` answered this question of `asker` itself. True when the asker's command was waiting and
   * has the answer now; false when it is for a message to bring.
   */
  answered(asker: string, asked: string, id: string, reply: string): boolean {
    const waiter = (this.waiting.get(asked) ?? []).find((item) => item.id === id && item.forwardTo === asker);
    if (!waiter || !this.takeWaiter(asked, waiter) || waiter.gaveUp) return false;
    waiter.done({ reply, fromScreen: false });
    return true;
  }

  /**
   * Somebody else answered this question, which its CLI has: nothing more is waited for. True when
   * the asker's command waited and has the answer now.
   */
  answeredElsewhere(id: string, reply: string, by: "viby" | "person"): boolean {
    for (const [target, list] of [...this.waiting]) {
      const waiter = list.find((item) => item.id === id);
      if (!waiter || !this.takeWaiter(target, waiter) || waiter.gaveUp) continue;
      waiter.done({ reply, fromScreen: false, by });
      return true;
    }
    return false;
  }

  /**
   * `by` wrote to `asker`, whose command is holding its turn open for an answer. The command ends,
   * so that the message can be read; what it waited for stays open and follows as a message.
   */
  letGo(asker: string, by: string): void {
    for (const list of this.waiting.values()) {
      for (const waiter of [...list]) {
        if (waiter.forwardTo !== asker || waiter.gaveUp || waiter.internal) continue;
        waiter.gaveUp = true;
        waiter.done(null, { by });
      }
    }
    this.hooks.called(asker, by);
  }

  /**
   * Nothing showed that this message arrived. Its asker is told so and waits no longer; an answer
   * in the CLI's own log still counts, what its screen shows doesn't.
   */
  unsure(asked: string, id: string): void {
    for (const waiter of this.waiting.get(asked) ?? []) if (waiter.id === id) waiter.logOnly = waiter.gaveUp = true;
  }

  /** Stop: nothing more is waited for from `ptyId`, or for it. */
  stop(ptyId: string): void {
    for (const [target, list] of [...this.waiting]) {
      for (const waiter of [...list]) if (target === ptyId || waiter.forwardTo === ptyId) this.dropWaiter(target, waiter, "A person stopped this conversation.", false);
    }
  }

  /** Reads the answers that are ready, and settles waits that are over. */
  async check(now: number): Promise<void> {
    for (const [target, list] of [...this.waiting]) for (const waiter of [...list]) await this.checkWaiter(target, waiter, now);
  }

  /**
   * Waits for the answer to what was just sent to `target`: from its own log when VibeForge reads
   * that CLI's logs, else the end of its screen once it has worked and gone quiet. Past the
   * deadline the sender is told it's still going, and the answer follows as a message.
   */
  watchAnswer(target: string, spec: WaitSpec, since: number, forwardTo: string | null = null): () => void {
    const session = this.core.live.get(target);
    const engine = session ? this.roster.engineOf(session) : null;
    const watch = this.core.options.host.watchReply;
    const logKind = engine && watch && !spec.itself ? replyLogFor(engine.id, engine.bin) : null;
    const asker = forwardTo ? this.core.live.get(forwardTo) : undefined;
    const runCwd = session?.runId ? (this.core.store.getRun(session.runId)?.cwd ?? "") : "";
    const primaryCwd = session ? runCwd || session.programCwd || session.cwd : "";
    const secondaryCwd = session ? (session.programCwd && session.programCwd !== primaryCwd ? session.programCwd : session.cwd !== primaryCwd ? session.cwd : "") : "";
    const waiter: Waiter = {
      ...spec,
      since,
      abort: new AbortController(),
      logKind,
      cwd: primaryCwd,
      ...(secondaryCwd ? { altCwd: secondaryCwd } : {}),
      gaveUp: Boolean(spec.over || spec.gone?.aborted),
      forwardTo,
      askerCli: asker ? cliIn(asker) : null,
      askedCli: session ? cliIn(session) : null,
    };
    // A sender that hangs up early has stopped waiting, as if its deadline had passed. Let go of
    // once the waiter is done (takeWaiter aborts its own signal), or the sender's keeps it.
    spec.gone?.addEventListener(
      "abort",
      () => {
        if (waiter.gaveUp) return;
        waiter.gaveUp = true;
        waiter.done(null);
      },
      { once: true, signal: waiter.abort.signal },
    );
    this.waiting.set(target, [...(this.waiting.get(target) ?? []), waiter]);
    // Checked every second from now: a CLI that never moves would otherwise never be looked at again.
    this.hooks.wake();
    if (logKind && watch) {
      // One a person may never send has to be found by its own words, or the CLI's next answer to something else would do.
      const exact = spec.id || spec.logOnly ? { exact: true } : {};
      void watch({
        kind: logKind,
        cwd: waiter.cwd,
        ...(waiter.altCwd ? { altCwd: waiter.altCwd } : {}),
        since: since - 2000,
        words: spec.words,
        ...exact,
        signal: waiter.abort.signal,
      })
        .then(async (reply) => {
          if (reply === null) return;
          if (spec.id) this.finishTurn(target, waiter, reply, { took: (await this.turnOf(waiter))?.took ?? [] });
          else this.finishWaiter(target, waiter, { reply, fromScreen: false, ...(waiter.midTurn ? { endOfTurn: true } : {}) });
        })
        .catch(() => undefined);
    }
    return () => {
      this.takeWaiter(target, waiter);
    };
  }

  private async checkWaiter(target: string, waiter: Waiter, now: number): Promise<void> {
    const session = this.core.live.get(target);
    if (!session || !isCodingCli(session) || (waiter.id && waiter.askedCli && cliIn(session) !== waiter.askedCli)) {
      // It may have answered right before it closed: its log is looked at only every few seconds.
      const turn = !waiter.id ? null : waiter.itself ? waiter.session && (await this.ownTurn(target, waiter, waiter.session)) : await this.turnOf(waiter);
      if (turn?.reply) return this.finishTurn(target, waiter, turn.reply, turn);
      return this.dropWaiter(target, waiter, "That CLI isn't running any more.");
    }
    if (waiter.itself) waiter.session = { ...session };
    // The asker has closed: there is nobody to bring an answer to.
    if (waiter.id && waiter.gaveUp && !this.askerThere(waiter)) {
      this.takeWaiter(target, waiter);
      this.settled(waiter.id, "closed");
      return;
    }
    const quietAt = Date.parse(session.quietAt ?? "");
    const after = Math.max(waiter.since, waiter.quietAfter ?? 0);
    const quietSince = quietAt > after ? quietAt : waiter.stuckMs ? waiter.since + waiter.stuckMs : Number.NaN;
    const answered = !session.working && Number.isFinite(quietSince) && now - quietSince >= (waiter.logKind ? LOG_PATIENCE_MS : SETTLE_MS);
    if (answered && !waiter.logOnly && now >= (waiter.notBefore ?? 0)) await this.readScreen(target, waiter, session, now, !(quietAt > after));
    if (!waiter.gaveUp && now >= waiter.deadline) {
      waiter.gaveUp = true;
      waiter.done(null);
    }
    // Its answer never came (the CLI never took the message up): stop looking, or the pane says it's waiting forever.
    // A question has no such end: the turn that read it can last all night.
    if (!waiter.id && waiter.gaveUp && now >= waiter.deadline + (waiter.after?.forMs ?? LATE_ANSWER_MS)) this.takeWaiter(target, waiter);
  }

  /** Its CLI has been quiet for a while and its log gave no answer: the end of its screen may be one. */
  private async readScreen(target: string, waiter: Waiter, session: LiveSession, now: number, stuck: boolean): Promise<void> {
    const screen = (await this.core.options.host.screen?.(target).catch(() => "")) ?? "";
    if (waiter.id) {
      // The message itself can read like a prompt ("Is this safe? (yes/no)"): only what stands below it counts.
      const below = belowOnScreen(screen, waiter.sent ?? "") ?? screen;
      const state = session.status?.state;
      const prompt = asksPerson(below);
      if (prompt) waiter.prompts = (waiter.prompts ?? 0) + 1;
      // Quiet because it asks a person something, or still at work without drawing anything: that isn't an answer to a CLI's question.
      if (state === "blocked" || state === "working" || numberedMenuOpen(below) || (prompt && waiter.prompts! <= (choicesOpen(below) ? CHOICE_LOOKS : PROMPT_LOOKS))) {
        waiter.notBefore = now + LOOK_AGAIN_MS;
        return;
      }
      const turn = waiter.itself ? await this.ownTurn(target, waiter, session) : await this.turnOf(waiter);
      if (turn?.reply) return this.finishTurn(target, waiter, turn.reply, turn);
      // The turn that took it was stopped, and the screen shows what came after. Nor does a screen
      // say what a question in the middle of other work came to.
      if (turn || waiter.midTurn) return this.wentQuiet(waiter);
    }
    const seen = { fromScreen: true, ...(stuck ? { stuck: true } : {}) };
    const reply = cleanText(answerFromScreen(screen, waiter.sent ?? ""));
    if (waiter.id) return this.finishTurn(target, waiter, reply, { took: [waiter.sent ?? ""] }, seen);
    this.finishWaiter(target, waiter, { reply, ...seen });
  }

  /** The turn in which its CLI read this question by itself: how it ended, and the other questions it read in it. Those of the next turn, right after it, get that one's end. */
  private async ownTurn(target: string, waiter: Waiter, session: LiveSession): Promise<{ reply: string; took: string[]; along: Waiter[] }> {
    const reply = await this.lastSaid(session, waiter.since);
    const along: Waiter[] = [];
    for (const item of [...(this.waiting.get(target) ?? [])]) {
      if (reply && item !== waiter && item.itself && (await this.lastSaid(session, item.since)) === reply) along.push(item);
    }
    return { reply, took: [], along };
  }

  /** The last message of this CLI's own session, for a question it read by itself. Another one's in the same folder won't do. */
  private async lastSaid(session: LiveSession, at: number): Promise<string> {
    const engine = this.roster.engineOf(session);
    const kind = engine ? replyLogFor(engine.id, engine.bin) : null;
    const run = session.runId ? this.core.store.getRun(session.runId) : null;
    const own = run ? sessionIdFromArgs(this.core.exactResume(run)) : null;
    if (!kind || !own || !this.core.options.host.lastReply) return "";
    const since = Date.parse(session.cliSince ?? session.startedAt) - 5000;
    const primaryCwd = run?.cwd || session.programCwd || session.cwd;
    const altCwd = session.programCwd && session.programCwd !== primaryCwd ? session.programCwd : session.cwd !== primaryCwd ? session.cwd : undefined;
    const reply = await this.core.options.host
      .lastReply({ kind, cwd: primaryCwd, ...(altCwd ? { altCwd } : {}), since, of: { session: own, at } })
      .catch(() => null);
    return cleanText(reply ?? "");
  }

  /** Its CLI is quiet and gave no answer. The question stays open, for the CLI to answer by itself; the asker is told not to count on it. */
  private wentQuiet(waiter: Waiter): void {
    if (waiter.logOnly) return;
    waiter.logOnly = true;
    this.inbox.toldQuiet(waiter.id);
    if (!waiter.gaveUp) {
      waiter.gaveUp = true;
      waiter.done(null, { quiet: true });
    } else if (waiter.forwardTo) this.tellUnanswered(waiter, "quiet");
    this.core.emit("live");
  }

  private tellUnanswered(waiter: Waiter, how: "closed" | "quiet"): void {
    if (waiter.id && waiter.forwardTo) this.hooks.unanswered({ id: waiter.id, began: waiter.began ?? "", asker: waiter.forwardTo, asked: waiter.asked ?? "That CLI", cli: waiter.askerCli }, how);
  }

  /** The turn that took this question has ended with `reply`: that is for the asker's others too which it `took`, or read by itself (`along`), in one message. */
  private finishTurn(target: string, waiter: Waiter, reply: string, { took, along = [] }: { took: readonly string[]; along?: readonly Waiter[] }, seen: Pick<Answered, "fromScreen" | "stuck"> = { fromScreen: false }): void {
    const { forwardTo, askerCli } = waiter;
    const read = (item: Waiter) => item.id && item.forwardTo === forwardTo && item.askerCli === askerCli && (along.includes(item) || took.some((text) => holds(text, item.words)));
    const settled = (this.waiting.get(target) ?? []).filter((item) => item === waiter || read(item)).filter((item) => this.takeWaiter(target, item));
    const waiting = settled.filter((item) => !item.gaveUp);
    const others = settled.filter((item) => item.gaveUp);
    // It is an answer to this question alone when the turn had nothing else to answer.
    const endOfTurn = waiter.shared || (took.length ? took.length > 1 : waiter.midTurn) ? { endOfTurn: true } : {};
    const also = others.length ? { also: others.map((item) => item.id!) } : {};
    for (const item of waiting) item.done({ reply, ...seen, ...endOfTurn, ...also });
    const questions = others.map((item) => ({ id: item.id!, began: item.began ?? "" }));
    const by = !waiting.length && others.length && forwardTo ? this.hooks.forward(target, forwardTo, { reply, cli: askerCli, questions, fromScreen: seen.fromScreen, ...endOfTurn }) : null;
    for (const item of settled) this.settled(item.id, "turn", by);
  }

  private takeWaiter(target: string, waiter: Waiter): boolean {
    const list = this.waiting.get(target);
    if (!list?.includes(waiter)) return false;
    list.splice(list.indexOf(waiter), 1);
    if (!list.length) this.waiting.delete(target);
    waiter.abort.abort();
    this.core.emit("live");
    return true;
  }

  private finishWaiter(target: string, waiter: Waiter, answered: Answered): void {
    if (!this.takeWaiter(target, waiter)) return;
    if (!waiter.gaveUp) {
      this.settled(waiter.id, "turn");
      waiter.done(answered);
      return;
    }
    if (waiter.after) {
      waiter.after.answered(answered);
      return;
    }
    // The sender gave up waiting: the answer reaches it as a message instead.
    if (!waiter.forwardTo || !answered.reply?.trim()) {
      this.settled(waiter.id, "turn");
      return;
    }
    const by = this.hooks.forward(target, waiter.forwardTo, {
      reply: answered.reply,
      cli: waiter.askerCli,
      questions: waiter.id ? [{ id: waiter.id, began: waiter.began ?? "" }] : [],
      ...(answered.endOfTurn ? { endOfTurn: true } : {}),
      ...(answered.fromScreen ? { fromScreen: true } : {}),
    });
    this.settled(waiter.id, "turn", by);
  }

  /** The CLI went away (or, with `ended` false, a person pressed Stop): nothing more will come. */
  private dropWaiter(target: string, waiter: Waiter, why: string, ended = true): void {
    if (!this.takeWaiter(target, waiter)) return;
    this.settled(waiter.id, ended ? "closed" : "stopped");
    if (waiter.gaveUp) {
      if (ended) waiter.after?.ended();
      if (ended) this.tellUnanswered(waiter, "closed");
      return;
    }
    if (waiter.dropped) waiter.dropped(why, !ended);
    else waiter.done(null);
  }
}
