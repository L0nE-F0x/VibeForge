import { MID_TURN } from "../../shared/input-box.js";
import { launchKind } from "../../shared/launch-options.js";
import { asksSomething, messageIds, timingOf, wantsAnswer, type MessageKind, type SenderKind } from "../../shared/messages.js";
import { typedIn } from "../../shared/terminal-input.js";
import { en } from "../../ui/i18n/en.js";
import { beganWith, cleanText, DEFAULT_WAIT_MS, draftText, logWords, resolveTarget, screenTail, type Asked, type Reachable } from "../agent-talk.js";
import { cliIn, isCodingCli } from "../checkout.js";
import { fill } from "../companion-text.js";
import type { TalkAnswers } from "../control.js";
import { replyLogFor } from "../replies.js";
import type { TalkState } from "../types.js";
import { patchFiles } from "../worktrees.js";
import type { ServiceCore } from "./core.js";
import { Answers, type LateAnswer, type NoAnswer } from "./messages-answers.js";
import { Delivery, type DraftReason, type Hold } from "./messages-delivery.js";
import { SavedFiles } from "./messages-files.js";
import { changesOf, Reviews } from "./messages-review.js";
import { HandedTasks, type TaskResult } from "./messages-tasks.js";
import { Roster, type WhoResult } from "./messages-who.js";
import type { TaskDesk } from "./tasks.js";

export { findAgent, taskTitle, type TaskResult } from "./messages-tasks.js";
export type { WhoResult } from "./messages-who.js";

// CLIs talking to each other through VibeForge: `vibeforge tell` from one terminal pastes into
// another, at its next step when someone is held up by it and once it is free when it is news;
// `--wait` hands the answer back, Send to… leaves a draft for a person, Review with… runs a review
// loop, and `vibeforge task` hands a task to an agent in its own copy.
// Every message has an id and is labelled with its sender. A question stays open until it is
// answered. Two CLIs may trade a limited number of messages before a person has to press Enter;
// Stop ends it. A person typing into a terminal resets its count.
//
// MessageDesk is what the rest of the service uses. The work is in the parts beside it, each the
// one owner of its own state, given only the other parts it needs:
//   messages-who.ts       Roster: the CLIs that can be reached, by their handles, and the agents
//   messages-delivery.ts  Delivery: the line of messages, the two CLIs' limit, Stop, typing into a CLI
//   messages-answers.ts   Answers: open questions and waiting for an answer, from the CLI, its log or its screen
//   messages-review.ts    Reviews: Review with…, round by round
//   messages-tasks.ts     HandedTasks: `vibeforge task` and `apply`, held tasks, reports to the CLI that handed one out
//   messages-files.ts     SavedFiles: long messages and patches, saved for a CLI to read by their path
// The pump here takes them all a step on, every second while anything is in flight.

const PUMP_MS = 1000;

/** What `vibeforge tell` prints, and Viby's own tell step reads. */
export type TellResult = TalkAnswers["tell"];

export interface TellInput {
  /** The terminal it is from; null for one outside VibeForge, and for a person's words. */
  fromPty: string | null;
  to: string;
  text: string;
  /** What the sender says it is. Without, VibeForge goes by the text and by what is open between the two. */
  kind?: SenderKind;
  /** The id of the message it answers, or of several, with commas between them. */
  re?: string;
  /** Hold the result back for the answer. */
  wait?: boolean;
  timeoutMs?: number;
  gone?: AbortSignal;
  /**
   * Words a person sent through Viby. They go in as typed, with no sender line, and aren't CLIs
   * talking to each other: that setting and the message limit don't apply to them.
   */
  fromPerson?: boolean;
  onSent?: () => void;
}

export class MessageDesk {
  private readonly roster: Roster;
  private readonly answers: Answers;
  private readonly delivery: Delivery;
  private readonly files: SavedFiles;
  private readonly reviews: Reviews;
  private readonly handed: HandedTasks;
  private timer: NodeJS.Timeout | null = null;
  private readonly stopTidying: () => void;
  private running: Promise<void> | null = null;
  private again = false;
  /** Set by close(): a pass still under way ends quietly, and nothing starts another. */
  private shut = false;
  private readonly lastPromptWords = new Map<string, string>();

  constructor(
    private readonly core: ServiceCore,
    tasks: TaskDesk,
    private readonly events?: { stopped: (pty: string) => void; typed: (pty: string) => void },
  ) {
    this.roster = new Roster(core);
    this.answers = new Answers(
      core,
      this.roster,
      () => this.ensureTimer(),
      (from, to, answer) => this.forward(from, to, answer),
      ({ asker, asked, cli, ...question }, how) =>
        this.notice(asker, cli, question, how === "closed" ? `${asked} closed before it answered.` : `${asked} went quiet without answering this. Your question stays open: if an answer comes after all, you get it as a message.`),
    );
    this.delivery = new Delivery(core, this.roster, this.answers);
    this.files = new SavedFiles(core, () => [...this.delivery.texts(), ...this.answers.texts()]);
    this.stopTidying = this.files.tidyNowAndHourly();
    const pump = () => void this.pump();
    this.reviews = new Reviews(core, this.roster, this.delivery, this.files, pump);
    this.handed = new HandedTasks(core, tasks, this.roster, this.delivery, this.answers, this.files, pump, (ptyId) => this.owing(ptyId));
  }

  /** Whether something is still to come to this terminal: the report of a task it handed out, the answer to a question, or a message in line for it. */
  expectsReport(ptyId: string): boolean {
    return this.answers.reportingTo(ptyId) > 0 || this.handed.reportingTo(ptyId) || this.owing(ptyId).length > 0 || this.delivery.comingTo(ptyId);
  }

  /** Who still owes the CLI in this terminal an answer. */
  private owing(ptyId: string): string[] {
    return [...new Set([...this.answers.owing(ptyId), ...this.delivery.owing(ptyId)])];
  }

  close(): void {
    this.shut = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopTidying();
    this.answers.close();
  }

  private settings() {
    return this.core.store.readSettings().agentTalk;
  }

  private nowMs(): number {
    return this.core.now().getTime();
  }

  // ---------------------------------------------------------------- who is there

  /** Every coding CLI that can be reached. The engines and each agent are read once for the lot, not once per CLI. */
  list(): Reachable[] {
    return this.roster.list();
  }

  who(fromPty: string | null): WhoResult {
    return this.roster.who(fromPty);
  }

  // ---------------------------------------------------------------- tell

  /** `vibeforge tell <to> "…"`: a message from one CLI (or a terminal outside VibeForge) to another. */
  tell(input: TellInput): Promise<TellResult> {
    const refuse = (error: string): Promise<TellResult> => Promise.resolve({ ok: false, error });
    const person = Boolean(input.fromPerson) && !input.fromPty;
    if (!person && !this.settings().on) return refuse("Agents talking to each other is turned off in VibeForge's Settings.");
    const list = this.list();
    const from = list.find((item) => item.ptyId === input.fromPty) ?? null;
    const found = resolveTarget(input.to, from?.ptyId ?? null, list);
    if (!found.ok) {
      const others = found.options.length ? ` Running now: ${found.options.join(", ")}.` : " No other coding CLI is running in VibeForge.";
      return refuse(
        found.reason === "self" ? "That's you." : found.reason === "ambiguous" ? `"${input.to}" could be more than one CLI.${others}` : `No CLI called "${input.to}" is running.${others}`,
      );
    }
    const to = found.to;
    const text = cleanText(input.text);
    if (!text) return refuse("The message is empty.");
    if (this.delivery.isStopped(to.ptyId) || (from && this.delivery.isStopped(from.ptyId))) {
      return refuse(`A person stopped the conversation with ${from && this.delivery.isStopped(from.ptyId) ? "you" : to.label}. It starts again once they type in that terminal.`);
    }

    if (from) this.delivery.shows(from.ptyId, text);

    // The questions other CLIs have open with the sender. Only --re answers one: anything else it
    // says may have been on its way already, or be how far it is.
    const res = messageIds(input.re) ?? [];
    const open = from ? this.answers.openFor(from.ptyId) : [];
    const named = open.filter((question) => res.includes(question.id));
    const elsewhere = named.find((question) => question.asker !== to.ptyId);
    const asker = elsewhere && list.find((item) => item.ptyId === elsewhere.asker);
    if (elsewhere && asker) return refuse(`${elsewhere.id} is from ${asker.label}. To answer it, run: vibeforge tell ${asker.handle} --re ${elsewhere.id} "your answer"`);
    const asks = asksSomething(text);
    const kind: MessageKind = person
      ? "update"
      : input.wait
        ? input.kind === "blocker" ? "blocker" : "question"
        : (input.kind ?? (named.length || (res.length && !asks) ? "answer" : asks ? "question" : "update"));
    const id = this.delivery.newId();
    const settles = kind === "answer" ? named : [];
    // A command of the one who asked is waiting right now: it prints the answer, and nothing has to be typed anywhere.
    if (from && settles.filter((question) => this.answers.answered(to.ptyId, from.ptyId, question.id, text)).length) return Promise.resolve({ ok: true, to: to.handle, id, delivered: "sent" });
    const answered: Asked[] = res.map((one) => named.find((question) => question.id === one) ?? { id: one });
    const still = person ? "" : stillAsked(to.label, open.filter((question) => question.asker === to.ptyId && !settles.includes(question)).map((question) => question.id));

    const question = wantsAnswer(kind);
    const words = person ? firstLine(text) : logWords({ id, kind });
    const later = from && question ? "Its answer comes to you as a message." : "";
    const onlyNews = input.kind === "update";
    const waiting = (why: Hold) =>
      person ? personNote(why, to.label) : heldNote(why, { name: to.label, urgent: timingOf(kind) === "next", onlyNews, max: this.settings().maxMessages, midTurn: this.takesMidTurn(to.ptyId) });
    /** What becomes of a message whose sender was told that it waits, or that its answer comes later. */
    const sender = from && this.core.live.get(from.ptyId);
    const tellSender = (said: string) => sender && this.notice(sender.ptyId, cliIn(sender), { id, began: beganWith(text) }, said);
    return new Promise<TellResult>((resolve) => {
      /** Listens for the command hanging up, until the message has gone in: from there on its waiter does (Answers.watchAnswer). */
      const listening = new AbortController();
      let over = false;
      let held: Hold | null = null;
      /** What its sender was told it waits for, when its command ended with that. */
      let toldOf: Hold | null = null;
      const finish = (result: TellResult) => {
        if (!over) toldOf = held;
        over = true;
        listening.abort();
        resolve(result);
      };
      const say = (delivered: "sent" | "draft" | "queued" | "unconfirmed", ...notes: string[]): TellResult => {
        const note = [...notes, still].filter(Boolean).join(" ");
        return { ok: true, to: to.handle, id, delivered, ...(note ? { note } : {}) };
      };
      let sent = false;
      /** Its command has ended with word that the question waits: what becomes of it now takes a message. */
      const wasTold = () => Boolean(from && question && over);
      /** The wait is over without an answer: its time ran out, the command hung up, or what `why` says. */
      const stillOpen = ({ by, quiet }: NoAnswer = {}): TellResult => ({
        ...say(
          sent ? "sent" : "queued",
          by
            ? `${by} wrote to you, so this stopped waiting.`
            : quiet
              ? `${to.label} went quiet without answering this.`
              : sent
                ? `${to.label} is still working.`
                : `${to.label} doesn't have your message yet. ${waiting(held ?? "soon")}`,
          !from ? "" : quiet ? "Your question stays open: if an answer comes after all, you get it as a message." : "Your question stays open, and its answer comes to you as a message.",
        ),
        ok: true,
        reply: null,
        timedOut: true,
      } as TellResult);
      if (input.wait) {
        if (input.gone?.aborted) finish(stillOpen());
        else input.gone?.addEventListener("abort", () => finish(stillOpen()), { once: true, signal: listening.signal });
      }
      this.delivery.queue(
        {
          kind,
          fromPty: from?.ptyId ?? null,
          toPty: to.ptyId,
          fromLabel: from?.label ?? "a terminal outside VibeForge",
          fromHandle: from?.handle ?? null,
          text,
          savedAt: person ? null : this.files.saveIfLong("messages", text),
          person,
          re: answered[0] ?? null,
          also: answered.slice(1),
          settles: settles.length > 0,
          onlyNews,
          counts: !person,
          // A question is followed until it is answered, also when nobody holds a command open for it.
          waiter:
            input.wait || (from && question)
              ? {
                  ...(question ? { id, began: beganWith(text), asked: to.label } : {}),
                  words,
                  deadline: this.nowMs() + (input.wait ? Math.max(1000, input.timeoutMs ?? DEFAULT_WAIT_MS) : 0),
                  over: !input.wait,
                  done: (answered, why) =>
                    finish(
                      answered
                        ? {
                            ...say("sent", answered.also ? `That turn read your ${answered.also.join(" and ")} too: no other answer to ${answered.also.length > 1 ? "those" : "that"} comes.` : ""),
                            ok: true,
                            reply: answered.reply,
                            ...(answered.fromScreen ? { fromScreen: true } : {}),
                            ...(answered.endOfTurn ? { endOfTurn: true } : {}),
                          } as TellResult
                        : stillOpen(why),
                    ),
                  dropped: (why) => finish({ ok: false, error: why }),
                  gone: input.gone,
                }
              : null,
          went: (went) => {
            if (went.how === "sent" || went.how === "unconfirmed") this.lastPromptWords.set(to.ptyId, words);
            if (went.how === "draft") {
              const why = draftNote(went.why, to.label, this.settings().maxMessages);
              // The note about its limit or the first contact said already that a person sends it.
              if (wasTold() && toldOf !== went.why) tellSender(`${why} If they do, its answer comes to you.`);
              return finish(say("draft", person ? en["core.orchTellDraft"] : why, later && "If they send it, its answer comes to you as a message."));
            }
            if (went.how === "unconfirmed") {
              if (wasTold()) tellSender(`It was typed into ${to.label}, but nothing shows that it arrived. Don't send it again: if it did arrive, its answer still comes to you.`);
              return finish(say("unconfirmed", person ? fill(en["core.tellUnconfirmed"], { name: to.label }) : later && "If it did arrive, its answer comes to you as a message."));
            }
            sent = true;
            listening.abort();
            input.onSent?.();
            // With --wait, the answer settles it.
            if (!input.wait) finish(say("sent", went.midTurn ? (person ? fill(en["core.tellNextStep"], { name: to.label }) : `${to.label} is working and reads it at its next step.`) : "", later));
          },
          // Not now: say so at once rather than holding the sender until there's room.
          held: (why) => {
            held = why;
            if (!input.wait) finish(say("queued", waiting(why), later));
          },
          dropped: (why) => {
            if (wasTold() && !this.delivery.isStopped(to.ptyId) && !this.delivery.isStopped(from!.ptyId)) tellSender(`${to.label} closed before the message went in.`);
            finish({ ok: false, error: why });
          },
        },
        id,
      );
      this.core.emit("live");
      void this.pump();
    });
  }

  /** Whether VibeForge writes to the CLI in this terminal in the middle of a turn. */
  private takesMidTurn(ptyId: string): boolean {
    const session = this.core.live.get(ptyId);
    const engine = session ? this.roster.engineOf(session) : null;
    const kind = engine ? launchKind(engine) : null;
    return Boolean(kind && MID_TURN[kind] && this.core.options.host.look);
  }

  /** Send to…: a draft from one pane into another, or review notes from a diff, for a person to read and send. */
  async sendDraft(input: { fromPty: string | null; toPty: string; what: "reply" | "selection" | "changes" | "notes"; selection?: string }): Promise<{ sent: boolean }> {
    const to = this.core.live.get(input.toPty);
    if (!to || !isCodingCli(to)) throw new Error("That CLI isn't running any more.");
    this.core.refuseWhileOpening(input.toPty);
    if (input.what === "notes") {
      const text = cleanText(input.selection ?? "");
      if (!text) return { sent: false };
      const saved = this.files.saveIfLong("messages", text);
      const body = saved ? `Review notes saved at ${saved}. Read them first.` : text;
      this.delivery.leftUnsent(input.toPty, body);
      await this.core.options.host.send(input.toPty, body, false);
      return { sent: true };
    }
    const from = input.fromPty ? this.list().find((item) => item.ptyId === input.fromPty) : null;
    if (!from) throw new Error("That CLI isn't running any more.");
    let text = "";
    if (input.what === "selection") text = cleanText(input.selection ?? "");
    else if (input.what === "reply") text = await this.lastAnswer(from);
    else {
      const patch = await changesOf(this.core, from.ptyId);
      if (patch.trim()) {
        const file = this.files.savePatch(patch);
        const files = patchFiles(patch);
        text = `My changes are in ${file}${files.length ? ` (${files.slice(0, 12).join(", ")}${files.length > 12 ? "…" : ""})` : ""}.`;
      }
    }
    if (!text) return { sent: false };
    const saved = this.files.saveIfLong("messages", text);
    const draft = draftText({ fromLabel: from.label, text, savedAt: saved });
    this.delivery.leftUnsent(input.toPty, draft);
    await this.core.options.host.send(input.toPty, draft, false);
    return { sent: true };
  }

  /** The CLI's last finished answer: its own log when VibeForge can read it, else the end of its screen. */
  private async lastAnswer(from: Reachable): Promise<string> {
    return (await this.loggedAnswer(from)) || this.screenOf(from.ptyId);
  }

  /** The CLI's last finished answer from its own log; empty when VibeForge can't read that CLI's log, or it holds none yet. */
  private async loggedAnswer(from: Reachable): Promise<string> {
    const session = this.core.live.get(from.ptyId);
    const engine = session ? this.roster.engineOf(session) : null;
    const kind = engine ? replyLogFor(engine.id, engine.bin) : null;
    if (!kind || !this.core.options.host.lastReply || !session) return "";
    const since = Date.parse(session.cliSince ?? session.startedAt) - 5000;
    const rawWords = this.lastPromptWords.get(from.ptyId) ?? (session.runId ? this.core.store.getRun(session.runId)?.prompt : undefined);
    const words = rawWords ? cleanText(rawWords).split("\n")[0]?.trim() : undefined;
    const reply = await this.core.options.host.lastReply({ kind, cwd: from.cwd, since, ...(words ? { words } : {}) }).catch(() => null);
    return reply?.trim() ? cleanText(reply) : "";
  }

  /**
   * What the coding CLI in `ptyId` last answered, for Viby to show and read out. `fromScreen` when
   * its log couldn't say and the end of its screen stands in; with `logOnly` that is left out.
   */
  async answerOf(ptyId: string, logOnly = false): Promise<{ reply: string; fromScreen: boolean }> {
    const from = this.list().find((item) => item.ptyId === ptyId);
    if (!from) return { reply: "", fromScreen: false };
    const logged = await this.loggedAnswer(from);
    if (logged || logOnly) return { reply: logged, fromScreen: false };
    return { reply: await this.screenOf(ptyId), fromScreen: true };
  }

  /**
   * Waits for the answer to words just sent to `ptyId`, in that CLI's own log. Null at once for a
   * CLI whose log VibeForge can't read; else the answer, or null when none came or `signal` aborted.
   */
  awaitAnswer(ptyId: string, words: string, signal: AbortSignal): Promise<string | null> | null {
    const session = this.core.live.get(ptyId);
    const engine = session ? this.roster.engineOf(session) : null;
    const watch = this.core.options.host.watchReply;
    const kind = engine && watch ? replyLogFor(engine.id, engine.bin) : null;
    if (!session || !kind || !watch) return null;
    const cwd = session.programCwd || (session.runId ? this.core.store.getRun(session.runId)?.cwd : null) || session.cwd;
    return watch({ kind, cwd, since: this.nowMs() - 2000, words: cleanText(words).split("\n")[0], signal })
      .then((reply) => (reply?.trim() ? cleanText(reply) : null))
      .catch(() => null);
  }

  /**
   * Watches one routine turn until its CLI writes a log answer or goes quiet on screen, then reads
   * the screen too so callers can tell a finished turn apart from one waiting on a question.
   */
  watchRoutineTurn(
    ptyId: string,
    opts: {
      words: string;
      sent: string;
      since: number;
      /** Read the screen only for a quiet spell that began after this (see WaitSpec.quietAfter). */
      quietAfter?: number;
      stuckMs?: number;
      onTurn: (info: { reply: string | null; fromScreen: boolean; screen: string; hasLogReader: boolean }) => void | Promise<void>;
    },
  ): () => void {
    const session = this.core.live.get(ptyId);
    const engine = session ? this.roster.engineOf(session) : null;
    const hasLogReader = Boolean(engine && this.core.options.host.watchReply && replyLogFor(engine.id, engine.bin));
    let cancelled = false;
    const stopWatch = this.answers.watchAnswer(
      ptyId,
      {
        words: opts.words,
        sent: opts.sent,
        deadline: Number.MAX_SAFE_INTEGER,
        ...(opts.stuckMs ? { stuckMs: opts.stuckMs } : {}),
        ...(opts.quietAfter !== undefined ? { quietAfter: opts.quietAfter } : {}),
        internal: true,
        done: (answered) => {
          if (cancelled || !answered) return;
          void (this.core.options.host.screen?.(ptyId).catch(() => "") ?? Promise.resolve("")).then((screen) => {
            if (cancelled) return;
            void opts.onTurn({ reply: answered.reply, fromScreen: answered.fromScreen, screen, hasLogReader });
          });
        },
        dropped: () => undefined,
      },
      opts.since,
    );
    return () => {
      cancelled = true;
      stopWatch();
    };
  }

  private async screenOf(ptyId: string): Promise<string> {
    const screen = await this.core.options.host.screen?.(ptyId).catch(() => "");
    return cleanText(screenTail(screen ?? ""));
  }

  // ---------------------------------------------------------------- a person steps in

  /** Something went into a terminal that isn't one of the messages here. */
  touched(ptyId: string): void {
    this.delivery.touch(ptyId);
  }

  /** The CLI in a terminal said that it does something else now (OSC 7501). */
  stateChanged(ptyId: string): void {
    this.delivery.stateChanged(ptyId);
  }

  /** A person typed into a terminal: its counts start again, and a Stop on it is lifted. */
  onHumanInput(ptyId: string, data: string): void {
    const typed = typedIn(data);
    if (!typed) return;
    this.events?.typed(ptyId);
    // A line break inside a paste, or one typed with Shift or Alt, sends nothing: only Enter does.
    const sent = /[\r\n]/.test(typedIn(data.replace(PASTED, "").replace(/\x1b[\r\n]/g, "")));
    const changed = this.delivery.personTyped(ptyId, typed, sent);
    this.handed.personTyped(ptyId);
    if (changed) this.core.emit("live");
  }

  /** Whether a person is halfway through typing something in this terminal. */
  personTyping(ptyId: string): boolean {
    return this.delivery.personTyping(ptyId);
  }

  stopped(ptyId: string): boolean {
    return this.delivery.isStopped(ptyId);
  }

  /** Whether words a person sent through Viby still wait to go into this terminal. */
  personWaits(ptyId: string): boolean {
    return this.delivery.personWaits(ptyId);
  }

  /** Stop: nothing more goes to or from this terminal until a person types in it. */
  stop(ptyId: string): void {
    this.events?.stopped(ptyId);
    this.delivery.stop(ptyId);
    this.answers.stop(ptyId);
    this.reviews.stop(ptyId);
    this.core.emit("live");
  }

  // ---------------------------------------------------------------- review with…

  /**
   * Review with…: when the author's turn ends, the reviewer reads its changes, and the author gets
   * the review back. `changes` says whether the author has changed anything yet; without, the
   * review waits for its next turn.
   */
  startReview(authorPty: string, reviewerPty: string): Promise<{ changes: boolean }> {
    return this.reviews.startReview(authorPty, reviewerPty);
  }

  // ---------------------------------------------------------------- task

  /** `vibeforge task <agent> "…"`: a task for a VibeForge agent, in its own copy so it never works in the sender's folder. */
  handTask(input: { fromPty: string | null; agent: string; text: string; title?: string; start?: boolean; wait?: boolean; timeoutMs?: number; gone?: AbortSignal }): Promise<TaskResult> {
    return this.handed.handTask(input);
  }

  /** Start: a person starts tasks a CLI handed out that were held for them (all of this terminal's, or the ones named). */
  startHeld(ptyId: string, taskIds: readonly string[] | null): Promise<{ started: number; failed: string[] }> {
    return this.handed.startHeld(ptyId, taskIds);
  }

  /** A person executed a handed-out task from the board: it reports to the CLI that handed it out all the same. */
  adoptStarted(taskId: string, ptyId: string): void {
    this.handed.adoptStarted(taskId, ptyId);
  }

  /** `vibeforge apply <task>`: the CLI that handed a task out brings its changes into the workspace, when Settings lets it. */
  applyHanded(input: { fromPty: string | null; task: string }): Promise<{ ok: true; files: string[]; conflicts: string[]; note: string } | { ok: false; error: string }> {
    return this.handed.applyHanded(input);
  }

  // ---------------------------------------------------------------- the window

  /** How a terminal is talking right now, for its pane. Null when it isn't. */
  talkFor(ptyId: string): TalkState | null {
    return this.talkForEach([ptyId]).get(ptyId) ?? null;
  }

  /**
   * How each of these terminals is talking, for the window's list of them. Who is there and the
   * settings are read once for all of them: a refresh happens whenever any CLI goes busy or quiet.
   */
  talkForEach(ptyIds: readonly string[]): Map<string, TalkState | null> {
    const out = new Map<string, TalkState | null>();
    const busy = this.delivery.counting || this.delivery.queued || this.answers.size || this.reviews.size || this.handed.waitingToStart;
    if (!busy) {
      for (const ptyId of ptyIds) out.set(ptyId, null);
      return out;
    }
    const list = this.list();
    const max = this.settings().maxMessages;
    for (const ptyId of ptyIds) out.set(ptyId, this.talkOf(ptyId, list, max));
    return out;
  }

  private talkOf(ptyId: string, list: readonly Reachable[], max: number): TalkState | null {
    const name = (id: string) => list.find((item) => item.ptyId === id)?.label ?? null;
    const partners = this.delivery.partnersOf(ptyId);
    const queued = this.delivery.queuedFor(ptyId);
    const waited = this.answers.waitedOn(ptyId);
    const review = this.reviews.viewFor(ptyId, name);
    const toStart = this.handed.toStart(ptyId);
    if (!partners.size && !queued && !waited.any && !review && !toStart.length) return null;
    return {
      with: [...partners.keys()].map(name).filter((label): label is string => Boolean(label)),
      messages: Math.max(0, ...partners.values()),
      max,
      queued,
      held: [...partners.values()].some((count) => count >= max),
      review,
      reportsTo: waited.reportsTo ? name(waited.reportsTo) : null,
      toStart,
    };
  }

  // ---------------------------------------------------------------- the pump

  /**
   * Delivers what can go now and reads answers that are ready. Runs every second while anything is
   * in flight. A call while a pass is running waits for it and one more pass.
   */
  pump(): Promise<void> {
    // Closed: nothing more goes out, and no timer starts again.
    if (this.shut) return this.running ?? Promise.resolve();
    this.ensureTimer();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again && !this.shut);
      } catch (error) {
        // A pass that was under way when the service closed finds its store shut: that is the close, not a fault.
        if (!this.shut) throw error;
      } finally {
        // In the same step as the last look at `again`, so a call in between can't be lost.
        this.running = null;
        if (!this.delivery.queued && !this.answers.size && !this.reviews.size && this.timer) {
          clearInterval(this.timer);
          this.timer = null;
        }
      }
    })();
    this.running = run;
    return run;
  }

  /** One step for everything in flight: reviews whose author's turn ended, then messages that can go, then answers. */
  private async pass(): Promise<void> {
    const now = this.nowMs();
    await this.reviews.step(now);
    await this.delivery.deliver(now);
    await this.answers.check(now);
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pump(), PUMP_MS);
    this.timer.unref?.();
  }

  /** An answer that came after its sender stopped waiting: to the sender as a message. */
  private forward(target: string, to: string, answer: LateAnswer): void {
    // Cleaned before it's measured and saved, as a report's answer is: a log's answer can carry a terminal's bytes.
    const text = cleanText(answer.reply);
    if (!text) return;
    const from = this.list().find((item) => item.ptyId === target);
    this.delivery.queue({
      kind: "answer",
      fromPty: target,
      toPty: to,
      cli: answer.cli,
      fromLabel: from?.label ?? "The other CLI",
      fromHandle: from?.handle ?? null,
      text,
      savedAt: this.files.saveIfLong("messages", text),
      re: answer.questions[0] ?? null,
      also: answer.questions.slice(1),
      settles: answer.questions.length > 0,
      endOfTurn: answer.endOfTurn,
      fromScreen: answer.fromScreen,
      counts: true,
      waiter: null,
      dropped: () => undefined,
    });
    void this.pump();
  }

  /** VibeForge's own word to a CLI about a question it asked, when no answer to it will come. */
  private notice(to: string, cli: string | null, question: { id: string; began: string }, said: string): void {
    if (this.shut || !this.core.live.has(to)) return;
    const id = this.delivery.newId();
    this.delivery.queue(
      {
        kind: "answer",
        whole: true,
        fromPty: null,
        toPty: to,
        cli,
        fromLabel: "VibeForge",
        fromHandle: null,
        text: `[Message ${id} from VibeForge about your message ${question.id}]\nYou asked: "${question.began}"\n${said}`,
        counts: false,
        waiter: null,
        dropped: () => undefined,
      },
      id,
    );
    void this.pump();
  }
}

/** Text a terminal marks as pasted. */
const PASTED = /\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g;

const firstLine = (text: string) => text.split("\n").map((line) => line.trim()).find(Boolean) ?? text.slice(0, 80);

/** What a CLI hears after it wrote to one whose questions (`ids`) it hasn't answered by that. */
function stillAsked(name: string, ids: readonly string[]): string {
  if (!ids.length) return "";
  return ids.length === 1
    ? `${name} still has a question open with you (${ids[0]}). To answer it, add --re ${ids[0]}.`
    : `${name} still has ${ids.length} questions open with you (${ids.join(", ")}). To answer one, add --re and its id, or --re ${ids.join(",")} for all of them.`;
}

/** What a CLI is told about its message while that waits in line. */
function heldNote(why: Hold, message: { name: string; urgent: boolean; onlyNews: boolean; max: number; midTurn: boolean }): string {
  const { name } = message;
  switch (why) {
    case "busy": {
      if (!message.midTurn || message.urgent) return `${name} is working, and your message goes in once its turn ends.`;
      return `${name} is working, and an update goes in once its turn ends.${message.onlyNews ? "" : " What can't wait that long goes with --ask or --blocker."}`;
    }
    case "soon":
      return "It goes in in a moment.";
    case "prompt":
      return `${name} is waiting for a person to answer something in its terminal. Your message goes in after that.`;
    case "typing":
      return `There is unsent text in ${name}'s prompt. Your message goes in once that is sent or deleted.`;
    case "mode":
      return `${name}'s prompt is in a shell or vim mode in which Enter doesn't send. Your message goes in once it has left that mode.`;
    case "compacting":
      return `${name} is compacting its conversation. Your message goes in right after.`;
    case "limit":
      return `You and ${name} have sent each other ${message.max} messages without a person stepping in, so a person sends this one. It goes into ${name}'s prompt for them once ${name} is free.`;
    case "introduce":
      return `${name} works in another workspace and this is your first message to it, so a person sends it. It goes into ${name}'s prompt for them once ${name} is free.`;
  }
}

/** Why a message went into a prompt without Enter, for the CLI that sent it. */
function draftNote(why: DraftReason, name: string, max: number): string {
  if (why === "limit") return `You and ${name} have sent each other ${max} messages without a person stepping in, so this one waits in its prompt for a person to press Enter.`;
  if (why === "introduce") return `${name} works in another workspace and this is your first message to it, so it waits in its prompt for a person to press Enter. Once they do, you can talk freely.`;
  if (why === "prompt") return `${name} seems to be asking a person something, so this waits in its prompt for a person to press Enter.`;
  return `Someone began to type in ${name}'s prompt as it went in, so it waits there for them to send.`;
}

/** The same on Viby's card, for the person whose words they are: in their language, through core-match. */
function personNote(why: Hold, name: string): string {
  const key = { busy: "core.tellBusy", soon: "core.tellSoon", prompt: "core.tellPrompt", typing: "core.tellTyping", mode: "core.tellMode", compacting: "core.tellCompacting", limit: "core.tellBusy", introduce: "core.tellBusy" } as const;
  return fill(en[key[why]], { name });
}
