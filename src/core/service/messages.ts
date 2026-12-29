import { scrubSecrets } from "../../shared/secret-scrub.js";
import { gone, inLine, isCli, isOpen, isPerson, isSame, isViby, nameOnly, PERSON_PARTY, VIBY_PARTY, waitsForPerson, type Asked, type Hold, type InboxMessage, type MessageView, type Party } from "../../shared/inbox.js";
import { MID_TURN } from "../../shared/input-box.js";
import { launchKind } from "../../shared/launch-options.js";
import type { MessageLimit } from "../../shared/message-limit.js";
import { asksSomething, messageId, messageIds, timingOf, wantsAnswer, type MessageKind, type SenderKind } from "../../shared/messages.js";
import { typedIn } from "../../shared/terminal-input.js";
import { cutText } from "../../shared/text.js";
import { restOfRing, rings, VIBY, waitsIn, type Doing, type DoingView, type Wait, type WaitView } from "../../shared/waits.js";
import { en } from "../../ui/i18n/en.js";
import { asSaid, beganWith, cleanText, DEFAULT_WAIT_MS, draftText, logWords, MESSAGE_INLINE_MAX, resolveTarget, screenTail, VIBY_FOOT, type Reachable } from "../agent-talk.js";
import { isCodingCli } from "../checkout.js";
import { fill } from "../companion-text.js";
import type { TalkAnswers } from "../control.js";
import { doingWords, ringLines, waitLines } from "../doing-text.js";
import { draftNote, heldNote, inboxText, sentText, stillAsked, whatBecame } from "../inbox-text.js";
import { replyLogFor } from "../replies.js";
import type { TalkState } from "../types.js";
import { patchFiles } from "../worktrees.js";
import type { ServiceCore } from "./core.js";
import { Answers, type LateAnswer, type NoAnswer, type WaitSpec } from "./messages-answers.js";
import { Delivery, OUTSIDE, type Follow, type Outgoing, type Went } from "./messages-delivery.js";
import { Doings, type CliState } from "./messages-doing.js";
import { SavedFiles } from "./messages-files.js";
import { CUT_OFF, Inbox } from "./messages-inbox.js";
import { changesOf, Reviews } from "./messages-review.js";
import { HandedTasks, type TaskResult } from "./messages-tasks.js";
import { Roster, type Teammate } from "./messages-who.js";
import type { TaskDesk } from "./tasks.js";

export { findAgent, taskTitle, type TaskResult } from "./messages-tasks.js";

// CLIs talking to each other through VibeForge: `vibeforge tell` from one terminal pastes into
// another, at its next step when someone is held up by it and once it is free when it is news;
// `--wait` hands the answer back, Send to… leaves a draft for a person, Review with… runs a review
// loop, and `vibeforge task` hands a task to an agent in its own copy.
// Every message has an id, is labelled with its sender, and is kept in a file until a day after it
// is settled, so one that waits outlives a restart. A question stays open until it is answered. Two
// CLIs may trade a limited number of messages before a person has to let them go on, or as many as
// they like where that person chose Unlimited; Stop ends it.
// A person typing into a terminal resets its count.
//
// MessageDesk is what the rest of the service uses. The work is in the parts beside it, each the
// one owner of its own state, given only the other parts it needs:
//   messages-who.ts       Roster: the CLIs that can be reached, by their handles, and the agents
//   messages-inbox.ts     Inbox: every message and what became of it, saved in the data folder
//   messages-delivery.ts  Delivery: the line of messages, the two CLIs' limit, Stop, typing into a CLI
//   messages-answers.ts   Answers: open questions and waiting for an answer, from the CLI, its log or its screen
//   messages-review.ts    Reviews: Review with…, round by round
//   messages-tasks.ts     HandedTasks: `vibeforge task` and `apply`, held tasks, reports to the CLI that handed one out
//   messages-files.ts     SavedFiles: long messages and patches, saved for a CLI to read by their path
//   messages-doing.ts     Doings: what each CLI is doing: working, stuck, finished, waiting for an answer
// The pump here takes them all a step on, every second while anything is in flight.

const PUMP_MS = 1000;
/** A CLI that hasn't moved this long after its question is followed again counts as quiet. */
const STILL_MS = 60_000;
/** Words a person hasn't sent this long after a question came for that prompt are left lying there, not being typed. */
const LEFT_LYING_MS = 60_000;
/** `vibeforge inbox` names what went into its CLI's prompt this recently: a command that runs since then keeps it from being read. */
const JUST_TYPED_MS = 30 * 60_000;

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
  /** The id of an earlier message of the sender's it goes instead of; empty for the last one that still waits for the same CLI. */
  replace?: string;
  /** Hold the result back for the answer. */
  wait?: boolean;
  timeoutMs?: number;
  gone?: AbortSignal;
  /**
   * Words a person sent through Viby. They go in as typed, with no sender line, and aren't CLIs
   * talking to each other: that setting and the message limit don't apply to them.
   */
  fromPerson?: boolean;
  /** They are for when that CLI is done with the turn it is in, instead of its next step. */
  whenFree?: boolean;
  onSent?: () => void;
}

/** What `vibeforge who` prints. */
export interface WhoResult {
  you: string | null;
  clis: Array<{ handle: string; label: string; folder: string; state: string; you: boolean }>;
  /** Who waits for whose answer, a line each. */
  waits: string[];
  agents: Teammate[];
}

/** `vibeforge inbox` and what may follow it. */
export interface InboxCommand {
  fromPty: string | null;
  action: "read" | "sent" | "edit" | "withdraw";
  /** The message to change or take back. */
  id?: string;
  /** Its new words. */
  text?: string;
}

/** What the rest of the service hears from MessageDesk, and what it is asked. */
export interface DeskEvents {
  /** A person pressed Stop on this terminal, or typed in it. */
  stopped: (ptyId: string) => void;
  typed: (ptyId: string) => void;
  /** `by` wants the CLI in it now, so a command of its that waits for Viby's answer ends. */
  called: (ptyId: string, by: string) => void;
  /** Whether the command that asked Viby this holds its CLI's turn open for the answer. */
  holds: (questionId: string) => boolean;
  /** Whether Viby sees to this question by itself now, without the person. */
  answers: (questionId: string) => boolean;
  /** The CLI that asked Viby this takes it back. */
  takeBack: (question: InboxMessage) => void;
  /** The answer that Viby or the person gave to this question isn't with its CLI: nothing shows that it arrived ("unsure"), or it never went in ("unsent"). */
  astray: (questionId: string, how: "unsure" | "unsent") => void;
  /** A person's own words from before a restart went into this terminal. */
  reached: (ptyId: string, words: string) => void;
  /** When this run's own log was last written to (ms), when that is known. */
  wroteAt: (runId: string) => number | null;
  /** A CLI does something else now. */
  changed: (ptyId: string, now: CliState, before: Doing) => void;
}

export class MessageDesk {
  private readonly roster: Roster;
  private readonly inbox: Inbox;
  private readonly answers: Answers;
  private readonly delivery: Delivery;
  private readonly files: SavedFiles;
  private readonly reviews: Reviews;
  private readonly handed: HandedTasks;
  /** The questions only a person gets answered, at the pump's last pass. */
  private stalledWaits = "";
  private readonly doings: Doings;
  private timer: NodeJS.Timeout | null = null;
  private readonly stopTidying: () => void;
  private running: Promise<void> | null = null;
  private again = false;
  /** Set by close(): a pass still under way ends quietly, and nothing starts another. */
  private shut = false;
  /** CLIs' logs are being asked what became of messages from before a restart. */
  private lookingUp = false;
  private readonly lastPromptWords = new Map<string, string>();

  constructor(
    private readonly core: ServiceCore,
    tasks: TaskDesk,
    private readonly events: DeskEvents,
  ) {
    this.roster = new Roster(core);
    this.inbox = new Inbox(core);
    this.answers = new Answers(core, this.roster, this.inbox, {
      wake: () => this.ensureTimer(),
      forward: (from, to, answer) => this.forward(from, to, answer),
      unanswered: ({ id, asked }, how) => {
        const question = this.inbox.get(id);
        if (question) this.notice(question, how === "closed" ? `${asked} closed before it answered.` : `${asked} went quiet without answering this. ${STAYS_OPEN}`);
      },
      called: (asker, by) => events.called(asker, by),
    });
    this.doings = new Doings(core, this.roster, {
      waits: () => this.waits(),
      wroteAt: events.wroteAt,
      belowMessages: (ptyId, screen) => this.delivery.belowMessages(ptyId, screen),
      wroteTo: (ptyId, since) => this.inbox.all().some(({ to, wentAt }) => to.ptyId === ptyId && (wentAt ?? 0) > since),
      changed: events.changed,
    });
    this.delivery = new Delivery(core, this.roster, this.answers, this.inbox);
    // From before a restart: they wait on, until the CLIs they are for are continued.
    for (const message of this.inbox.all()) if (message.state === "waiting") this.delivery.adopt(message, this.followOld(message));
    this.files = new SavedFiles(core, () => [...this.inbox.all().filter((message) => inLine(message) || isOpen(message)).map((message) => message.savedAt ?? message.text), ...this.answers.texts()]);
    this.stopTidying = this.files.tidyNowAndHourly(() => {
      this.inbox.prune();
      this.inbox.flush();
    });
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
    const viby = this.inbox.all().filter((message) => isViby(message.to) && isOpen(message) && message.from?.ptyId === ptyId);
    return [...new Set([...this.answers.owing(ptyId), ...this.delivery.owing(ptyId), ...viby.map((message) => message.to.label)])];
  }

  close(): void {
    this.shut = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopTidying();
    this.doings.close();
    this.answers.close();
    this.handed.close();
    this.inbox.flush();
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

  /** Who is there, what each is doing, and who waits for whom. A CLI is shown the words of a question only when it is one of the two. */
  who(fromPty: string | null): WhoResult {
    const now = this.nowMs();
    const list = this.list();
    const waits = this.waits();
    const name = (id: string) => (id === VIBY ? VIBY_PARTY.label : (list.find((cli) => cli.ptyId === id)?.handle ?? id));
    return {
      you: list.find((cli) => cli.ptyId === fromPty)?.handle ?? null,
      clis: list.map(({ ptyId, handle, label, cwd }) => {
        const state = this.doings.of(ptyId, waits);
        return { handle, label, folder: cwd, state: state ? doingWords({ ...state, since: now - state.since }) : "", you: ptyId === fromPty };
      }),
      waits: [...waitLines(waits, now, name, ({ from, to }) => from === fromPty || to === fromPty), ...ringLines(this.circles(waits), name)],
      agents: this.roster.teamFor(fromPty),
    };
  }

  // ---------------------------------------------------------------- tell

  /** `vibeforge tell <to> "…"`: a message from one CLI (or a terminal outside VibeForge) to another. */
  tell(input: TellInput): Promise<TellResult> {
    const refuse = (error: string): Promise<TellResult> => Promise.resolve({ ok: false, error });
    const person = Boolean(input.fromPerson) && !input.fromPty;
    if (!person && !this.settings().on) return refuse(OFF);
    if (this.closing) return refuse(CLOSING);
    this.refresh();
    const list = this.list();
    const from = list.find((item) => item.ptyId === input.fromPty) ?? null;
    const re = messageIds(input.re) ?? [];
    const to = this.targetOf(input.to, re, from, list);
    if (typeof to === "string") return refuse(to);
    const text = cleanText(input.text);
    if (!text) return refuse("The message is empty.");
    if ((to.ptyId && this.delivery.isStopped(to.ptyId)) || (from && this.delivery.isStopped(from.ptyId))) {
      return refuse(`A person stopped the conversation with ${from && this.delivery.isStopped(from.ptyId) ? "you" : to.label}. It starts again once they type in that terminal.`);
    }
    const old = input.replace === undefined ? null : this.toReplace(input.replace, from, to);
    if (typeof old === "string") return refuse(old);
    if (from) this.delivery.shows(from.ptyId, text);

    // In place of an answer goes one to the same questions, unless it says otherwise.
    const instead = old?.kind === "answer" && !re.length && !input.wait && !input.kind ? old : null;
    const about: Asked[] = instead
      ? [instead.re, ...(instead.also ?? [])].flatMap((one) => one ?? [])
      : re.flatMap((id) => {
          // Its reader is told which of its own messages this is about, never one of somebody else's.
          const theirs = this.inbox.get(id);
          if (theirs && !isSame(theirs.from, to)) return [];
          return { id, began: (theirs && beganWith(theirs.text)) || null };
        });
    // The questions other CLIs have open with the sender. Only --re answers one: anything else it
    // says may have been on its way already, or be how far it is.
    const open = from ? this.inbox.askedOf(from.ptyId) : [];
    // It may answer before VibeForge has seen that the question arrived.
    const named = from
      ? about.flatMap(({ id }) => this.inbox.get(id) ?? []).filter((question) => question.to.ptyId === from.ptyId && isOpen(question) && (gone(question) || question.state === "typing"))
      : [];
    const asks = asksSomething(text);
    // Before anything changes: on a full disk this fails, and then nothing is settled, taken back or answered.
    const savedAt = person ? null : this.files.saveIfLong("messages", text);
    const kind: MessageKind = person
      ? "update"
      : input.wait
        ? input.kind === "blocker" ? "blocker" : "question"
        : (input.kind ?? (instead || named.length || this.answersOne(re, from, asks) ? "answer" : asks ? (old?.kind === "blocker" ? "blocker" : "question") : "update"));
    const id = this.delivery.newId();
    const settles = kind === "answer" ? named : [];
    for (const question of settles) this.inbox.settle(question, "answer", id);
    // An answer that still waits was to the same questions: this one settles them instead.
    const takesOver = kind === "answer" && old?.state === "waiting" && this.inbox.handOver(old.id, id, about);
    // The older one still waits: it leaves the line, and this one goes instead. One that has gone in is named by the new one.
    const inPlace = old && !this.delivery.takeBack(old.id, "replaced", id) ? old : null;
    if (inPlace) {
      this.delivery.replaced(inPlace.id, id);
      this.inbox.move(inPlace, "replaced", id);
      this.answers.forget(inPlace.id, `You replaced this message with ${id}.`);
    } else if (old) this.inbox.unsettle(old.id);
    const sender = from && this.roster.party(from);
    const answer = { kind, from: sender, to, text, re: about[0] ?? null, also: about.slice(1), instead: inPlace?.id };
    const replaces = old ? { instead: old.id } : {};
    // A command of the one who asked is waiting right now: it prints the answer, and nothing has to be typed anywhere.
    if (from && to.ptyId && settles.filter((question) => this.answers.answered(to.ptyId!, from.ptyId, question.id, text)).length) {
      this.delivery.handed({ ...answer, counts: false }, id);
      return Promise.resolve({ ok: true, to: to.handle ?? to.label, id, delivered: "sent", ...replaces });
    }
    const still = person ? "" : stillAsked(to.label, open.filter((question) => isSame(question.from, to) && !settles.includes(question)).map((question) => question.id));

    const question = wantsAnswer(kind);
    const words = person ? firstLine(text) : logWords({ id, kind });
    const later = from && question ? "Its answer comes to you as a message." : "";
    const onlyNews = input.kind === "update";
    const waiting = (why: Hold) =>
      person ? personNote(why, to.label) : heldNote(why, { id, name: to.label, urgent: timingOf(kind) === "next", onlyNews, max: this.settings().maxMessages, midTurn: Boolean(to.ptyId && this.takesMidTurn(to.ptyId)) });
    return new Promise<TellResult>((resolve) => {
      /** Listens for the command hanging up, until the message has gone in: from there on its waiter does (Answers.watchAnswer). */
      const listening = new AbortController();
      let over = false;
      const finish = (result: TellResult) => {
        over = true;
        listening.abort();
        resolve(result);
      };
      const say = (delivered: "sent" | "draft" | "queued" | "unconfirmed", ...notes: string[]): TellResult => {
        const note = [...notes, still].filter(Boolean).join(" ");
        return { ok: true, to: to.handle ?? to.label, id, delivered, ...replaces, ...(note ? { note } : {}) };
      };
      let held: Hold | null = null;
      let sent = false;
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
          !from ? "" : quiet ? STAYS_OPEN : "Your question stays open, and its answer comes to you as a message.",
        ),
        ok: true,
        reply: null,
        timedOut: true,
      } as TellResult);
      if (input.wait) {
        if (input.gone?.aborted) finish(stillOpen());
        else input.gone?.addEventListener("abort", () => finish(stillOpen()), { once: true, signal: listening.signal });
      }
      /** From when the command has ended: what becomes of the message then takes a message of its own. */
      let after: Follow | null = null;
      // A question is followed until it is answered, also when nobody holds a command open for it.
      const waiter: WaitSpec | null =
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
                        reply: answered.reply && asSaid(answered.reply),
                        ...(answered.by ? { by: answered.by } : {}),
                        ...(answered.fromScreen ? { fromScreen: true } : {}),
                        ...(answered.endOfTurn ? { endOfTurn: true } : {}),
                      } as TellResult
                    : stillOpen(why),
                ),
              dropped: (why) => finish({ ok: false, error: why }),
              gone: input.gone,
            }
          : null;
      const message = this.delivery.queue(
        {
          ...answer,
          savedAt,
          person,
          whenFree: person && input.whenFree,
          settles: settles.length > 0 || takesOver,
          onlyNews,
          counts: !person,
          waiter,
          went: (went) => {
            if (went.how !== "draft") this.lastPromptWords.set(message.to.ptyId!, words);
            if (went.how === "sent") {
              sent = true;
              listening.abort();
              input.onSent?.();
            }
            if (over) return after?.went?.(went);
            if (went.how === "draft") return finish(say("draft", person ? en["core.orchTellDraft"] : draftNote(went.why, to.label), later && "If they send it, its answer comes to you as a message."));
            if (went.how === "unconfirmed") return finish(say("unconfirmed", person ? fill(en["core.tellUnconfirmed"], { name: to.label }) : later && "If it did arrive, its answer comes to you as a message."));
            // With --wait, the answer settles it.
            if (!input.wait) finish(say("sent", went.midTurn ? (person ? fill(en["core.tellNextStep"], { name: to.label }) : `${to.label} is working and reads it at its next step.`) : "", later));
          },
          // Not now: say so at once rather than holding the sender until there's room. Nor does one that waits get anywhere while a person is needed.
          held: (why) => {
            held = why;
            if (over) return;
            if (!input.wait) finish(say("queued", waiting(why), later));
            else if (waitsForPerson(why) || why === "away") {
              waiter!.over = true;
              finish(stillOpen());
            }
          },
          dropped: (why, how) => {
            if (over) return after?.dropped(why, how);
            finish(how === "answered" ? say("queued", why) : { ok: false, error: why });
          },
        },
        id,
      );
      after = this.followOf(message);
      this.core.emit("live");
      void this.pump();
    });
  }

  /** Whether a message that names others with --re answers one: a question its sender was asked, or, where VibeForge doesn't know the id (any more), one that asks nothing itself. */
  private answersOne(re: readonly string[], from: Reachable | null, asks: boolean): boolean {
    return re.some((id) => {
      const message = this.inbox.get(id);
      return message ? wantsAnswer(message.kind) && Boolean(from && message.to.ptyId === from.ptyId) : !asks;
    });
  }

  /** The CLI a message is for: by its name, or by the questions it answers (`re`), whose asker may be away. In words when there is none. */
  private targetOf(name: string, re: readonly string[], from: Reachable | null, list: readonly Reachable[]): Party | string {
    const found = resolveTarget(name, from?.ptyId ?? null, list);
    const known = from ? re.flatMap((id) => this.inbox.get(id) ?? []) : [];
    const strange = known.find((message) => message.to.ptyId !== from!.ptyId);
    if (strange) return `${strange.id} isn't a message to you. See what you haven't answered with: vibeforge inbox`;
    const [first] = known;
    if (!first) {
      if (found.ok) return this.roster.party(found.to);
      const others = found.options.length ? ` Running now: ${found.options.join(", ")}.` : " No other coding CLI is running in VibeForge.";
      return found.reason === "self" ? "That's you." : found.reason === "ambiguous" ? `"${name}" could be more than one CLI.${others}` : `No CLI called "${name}" is running.${others}`;
    }
    const other = known.find((message) => !isSame(message.from, first.from));
    if (other) return `${first.id} is from ${first.from?.label ?? OUTSIDE} and ${other.id} is from ${other.from?.label ?? OUTSIDE}. Answer each one with a command of its own.`;
    if (!first.from) return `${first.id} came from ${OUTSIDE}, which can't be written to. Put your answer in the last message of this turn.`;
    if (isViby(first.from)) return `${first.id} is from Viby. To write back, run: vibeforge tell viby "your message"`;
    if (!isCli(first.from)) return `${first.id} is from the person, who reads what you write in this terminal.`;
    const live = first.from.ptyId ? list.find((item) => item.ptyId === first.from!.ptyId) : undefined;
    if (live) {
      // Another CLI by that name would get an answer to something it never asked.
      if (found.ok && found.to.ptyId !== live.ptyId) return `${first.id} is from ${live.label}. To answer it, run: vibeforge tell ${live.handle} --re ${re.join(",")} "your answer"`;
      return this.roster.party(live);
    }
    // VibeForge was closed since: the answer waits until the one who asked is continued.
    if (first.from.runId) return first.from;
    return `${first.from.label} has closed, so nobody waits for that answer any more.`;
  }

  /**
   * The message a new one is to go instead of: the one named, or what has replaced that since, or the
   * sender's last one that still waits for the same CLI. In words when there is none.
   */
  private toReplace(id: string, from: Reachable | null, to: Party): InboxMessage | string {
    if (!from) return "Only a CLI in VibeForge can replace a message it sent.";
    const mine = this.inbox.sentBy(from.ptyId).filter((message) => isSame(message.to, to));
    if (!id) return mine.findLast((message) => inLine(message) && !message.made) ?? `None of your messages to ${to.label} still waits. Send this one without --replace, or name the one it is for: --replace <id>`;
    const wanted = messageId(id);
    const named = mine.find((message) => message.id === wanted);
    if (!named) return `You haven't sent ${to.label} a message ${id}. See yours with: vibeforge inbox sent`;
    if (named.made) return `VibeForge wrote ${named.id}, so it can't be replaced. Send this one without --replace.`;
    let last = named;
    for (let next: InboxMessage | null | undefined = last; next; next = last.state === "replaced" ? mine.find((message) => message.id === last.why) : null) last = next;
    if (inLine(last) || gone(last)) return last;
    return `${last.id} never went in: ${whatBecame(last, null)}. Send this one without --replace.`;
  }

  /**
   * Who hears what becomes of a message once no command waits for it: the CLI that sent it, when
   * that changes what it can count on. News that got lost is seen in `vibeforge inbox sent`; a
   * message about it would cost a turn.
   */
  private followOf(message: InboxMessage): Follow {
    const { from, to, kind } = message;
    // Nobody waits for word from there any more once Viby or the person has answered it.
    const asks = () => wantsAnswer(kind) && !message.settled;
    // Viby's, or the person's through it: whoever asked is the one to know, and its card.
    const given = kind === "answer" && from && !isCli(from);
    return {
      waiter: this.waiterFor(message),
      went: (went: Went) => {
        if (given && went.how === "unconfirmed") return this.answerLost(message, `${whose(from)} answer was typed in, but nothing shows that it arrived.`);
        // In the prompt, for a person to send or delete.
        if (given && went.how === "draft") return this.astray(message, "unsure");
        // One whose CLI closed meanwhile is told that instead (Answers).
        if (went.how === "sent" || !this.core.live.has(to.ptyId ?? "")) return;
        if (went.how === "draft") {
          if (asks()) this.notice(message, `${draftNote(went.why, to.label)} If they do, its answer comes to you.`);
        } else if (asks()) this.notice(message, `It was typed into ${to.label}, but nothing shows that it arrived. Don't send it again: if it did arrive, its answer still comes to you.`);
        else if (kind === "answer" && !message.made) this.notice(message, `Your answer was typed into ${to.label}, but nothing shows that it arrived. If it matters, send it again.`);
      },
      dropped: (_why, how) => {
        if (how === "gone" && asks()) this.notice(message, `${to.label} closed before the message went in.`);
        if ((how === "person" || how === "viby") && asks()) this.notice(message, `${how === "viby" ? "Viby" : "A person"} took it back before it went in.`);
        if (!given) return;
        this.astray(message, message.state === "draft" ? "unsure" : "unsent");
        if (how !== "off") return;
        for (const { id } of askedIn(message)) {
          const question = this.inbox.get(id);
          if (question) this.notice(question, `${whose(from)} answer didn't go in: messages to Viby were turned off.`);
        }
      },
    };
  }

  /** The same for one from before a restart. A CLI that a person's words reach then may write back to Viby. */
  private followOld(message: InboxMessage): Follow {
    const follow = this.followOf(message);
    if (!message.person) return follow;
    const went = ({ how }: Went) => {
      if (how === "sent") this.events.reached(message.to.ptyId!, message.text);
    };
    return { ...follow, went };
  }

  /** An answer that isn't its sender's to send again may not have arrived: whoever asked hears so, and may ask again. */
  private answerLost(answer: InboxMessage, how: string): void {
    for (const question of this.inbox.answeredBy(answer.id)) this.notice(question, `${how} If you still need it, ask again.`);
    this.astray(answer, "unsure");
  }

  /** The card of what this answers says what became of it. Not as VibeForge closes: an answer that waits goes in after the next start. */
  private astray(answer: InboxMessage, how: "unsure" | "unsent"): void {
    if (!this.inbox.isFrozen) for (const { id } of askedIn(answer)) this.events.astray(id, how);
  }

  /** What waits for the answer to a question nobody's command waits for: it comes as a message. */
  private waiterFor(message: InboxMessage): WaitSpec | null {
    if (!message.from || !wantsAnswer(message.kind)) return null;
    return { id: message.id, began: beganWith(message.text), asked: message.to.label, words: logWords(message), deadline: 0, over: true, done: () => undefined };
  }

  // ---------------------------------------------------------------- the inbox

  /** How many messages a CLI could read now with `vibeforge inbox`: those not yet typed into it. */
  unread(ptyId: string): number {
    return this.settings().on ? this.delivery.readableBy(ptyId) : 0;
  }

  /** `vibeforge inbox`: a CLI reads what waits for it, sees what became of its own messages, and changes or takes back one that still waits. */
  inboxCommand(input: InboxCommand): { ok: true; text: string } | { ok: false; error: string } {
    const refuse = (error: string) => ({ ok: false as const, error });
    if (!this.settings().on) return refuse(OFF);
    // What is read or taken back now would be typed all the same after the next start.
    if (this.closing) return refuse(CLOSING);
    this.refresh();
    const me = this.list().find((item) => item.ptyId === input.fromPty);
    if (!me) return refuse("Only a coding CLI in a VibeForge terminal has an inbox.");
    const now = this.nowMs();
    if (input.action === "read") return { ok: true, text: this.readInbox(me.ptyId, now) };
    const mine = this.inbox.sentBy(me.ptyId);
    if (input.action === "sent") return { ok: true, text: sentText([...mine].reverse().map((message) => ({ message, hold: this.delivery.holdOf(message.id) })), now) };
    const id = messageId(input.id);
    const message = mine.find((item) => item.id === id);
    if (!message) return refuse(`You haven't sent a message ${input.id ?? ""}. See yours with: vibeforge inbox sent`);
    const edit = input.action === "edit";
    const { label, handle } = message.to;
    if (isViby(message.to)) {
      if (!isOpen(message)) return refuse(`${message.id} is over: ${whatBecame(message, null)}.`);
      if (edit) return refuse(`Viby has ${message.id} already, so it can't be changed. Take it back with vibeforge inbox withdraw ${message.id}, then ask again.`);
      this.events.takeBack(message);
      return { ok: true, text: `${message.id} is taken back. Viby won't answer it.` };
    }
    const instead = `vibeforge tell ${handle} --replace ${message.id} "…"`;
    if (message.made) return refuse(`VibeForge wrote ${message.id}, so it can't be ${edit ? "changed" : "taken back"}. To add something, send ${label} a message of your own.`);
    if (message.state !== "waiting") {
      const over = `${message.id} doesn't wait any more`;
      if (!gone(message) && message.state !== "typing") return refuse(`${over}: ${whatBecame(message, null)}.`);
      return refuse(message.to.ptyId ? `${over}: it can't be ${edit ? "changed" : "taken back"}. If something in it is wrong, send: ${instead}` : `${over}, and ${label} isn't running.`);
    }
    if (!edit) {
      this.delivery.takeBack(message.id, "withdrawn");
      this.inbox.unsettle(message.id);
      void this.pump();
      return { ok: true, text: `${message.id} is taken back. ${label} hasn't seen it.` };
    }
    if (message.now) return refuse(`A person has sent ${message.id} as it is, so it can't be changed. You can still take it back: vibeforge inbox withdraw ${message.id}`);
    const text = cleanText(input.text ?? "");
    if (!text) return refuse("The message is empty.");
    // Whether an answer is waited for was decided when it was sent.
    const asks = asksSomething(text);
    if ((message.kind === "question" || message.kind === "update") && !message.onlyNews && asks !== asksSomething(message.text) && asks !== wantsAnswer(message.kind)) {
      return refuse(`${asks ? `${message.id} asks nothing, and your new text does` : `${message.id} is a question, and your new text isn't`}. Send it instead of that one: ${instead}`);
    }
    this.inbox.reword(message, text, this.files.saveIfLong("messages", text));
    this.core.emit("live");
    void this.pump();
    return { ok: true, text: `${message.id} now says that. It still waits for ${label}.` };
  }

  /** What `vibeforge inbox` prints. The messages in it count as read from here on. */
  private readInbox(ptyId: string, now: number): string {
    const session = this.core.live.get(ptyId);
    const turnBegan = Math.max(Date.parse(session?.quietAt ?? session?.cliSince ?? session?.startedAt ?? "") || 0, now - JUST_TYPED_MS);
    // Its CLI shows it these once the command that runs now has ended: one that waits for them here would wait in vain. A person's words come without a sender, as if typed there.
    const open = this.inbox.askedOf(ptyId);
    const typed = this.inbox.all().filter((message) => message.to.ptyId === ptyId && !message.person && (message.state === "sent" || message.state === "typing") && (message.wentAt ?? 0) > turnBegan && !open.includes(message));
    const messages = this.delivery.takeIn(ptyId);
    const text = inboxText({
      messages,
      more: this.delivery.readableBy(ptyId),
      typed: typed.map((message) => this.delivery.wordsOf(message)),
      open: open.map((question) => ({ words: this.delivery.wordsOf(question), sure: question.state !== "unconfirmed" })),
      forPerson: this.inbox.waitingFor(ptyId).filter((message) => waitsForPerson(this.delivery.holdOf(message.id))).length,
    });
    this.inbox.flush();
    this.delivery.shows(ptyId, text);
    void this.pump();
    return text;
  }

  /** VibeForge is closing: the messages stay as they are, for the next start. */
  get closing(): boolean {
    return this.inbox.isFrozen;
  }

  // ---------------------------------------------------------------- Viby

  /**
   * A CLI asks Viby something. Viby has the question from this moment; it stays open until Viby or
   * the person answers it, or its CLI is gone. Null when no coding CLI runs in that terminal.
   */
  askViby(ptyId: string, kind: "question" | "blocker", text: string): InboxMessage | null {
    this.refresh();
    const from = this.roster.partyAt(ptyId);
    if (!from || this.closing) return null;
    const question = this.inbox.add({ id: this.delivery.newId(), kind, at: this.nowMs(), from, to: { ...VIBY_PARTY }, text, counts: false }, "sent");
    this.inbox.flush();
    this.core.emit("live");
    return question;
  }

  /** The questions CLIs have open with Viby, oldest first. */
  askedViby(): InboxMessage[] {
    this.refresh();
    return this.inbox.all().filter((message) => isViby(message.to) && isOpen(message));
  }

  /** The questions this terminal's CLI has asked Viby, open or not, also before a restart; for as long as they are kept. */
  askedVibyBy(ptyId: string): InboxMessage[] {
    this.refresh();
    return this.inbox.sentBy(ptyId).filter((message) => isViby(message.to));
  }

  /**
   * What became of a question with the same words that Viby or the person has answered, while that
   * answer hasn't gone in yet. `take`: a command of the CLI's prints it now, so it doesn't go in as well.
   */
  answerOnItsWay(ptyId: string, text: string, take: boolean): { id: string; by?: "viby" | "person"; reply?: string } | null {
    for (const question of this.askedVibyBy(ptyId)) {
      const answer = question.text === text ? this.inbox.get(question.settled?.by) : null;
      if (!answer || !inLine(answer)) continue;
      if (!take || !this.delivery.takeIn(ptyId, answer.id).length) return { id: question.id };
      this.inbox.flush();
      return { id: question.id, by: isPerson(answer.from) ? "person" : "viby", reply: asSaid(answer.text) };
    }
    return null;
  }

  /** A message by its id, for as long as it is kept. */
  message(id: string | null | undefined): InboxMessage | null {
    return this.inbox.get(id);
  }

  /**
   * An answer that the CLI that was asked didn't give itself: Viby's, or the person's through Viby.
   * It settles the question and goes to the one who asked, also when that one is away. `handed`: a
   * command of its waits for it and prints it, so it isn't sent as well. False when the question
   * isn't open any more, or VibeForge is closing.
   */
  answerFor(id: string, by: "viby" | "person", text: string, handed = false): boolean {
    this.refresh();
    const question = this.inbox.get(id);
    if (!question || !isOpen(question) || !question.from || this.closing) return false;
    const answer = this.delivery.newId();
    this.inbox.settle(question, "answer", handed ? undefined : answer);
    // `vibeforge tell --wait` prints it, wherever the question is by now.
    if (!handed && !this.delivery.answered(id, text, by)) {
      const given: Outgoing = {
        kind: "answer",
        from: by === "viby" ? VIBY_PARTY : PERSON_PARTY,
        to: question.from,
        text,
        re: { id, began: beganWith(question.text) },
        ...(by === "viby" ? { foot: VIBY_FOOT } : {}),
        counts: false,
        waiter: null,
        dropped: () => undefined,
      };
      Object.assign(given, this.followOf(this.delivery.queue(given, answer)));
    }
    this.inbox.flush();
    this.core.emit("live");
    void this.pump();
    return true;
  }

  /**
   * Viby writes to a CLI by itself, on a watch: under its own name, with what it can't approve in
   * `foot`, and never as the person's words. `lost` when nothing shows that the CLI got it.
   */
  tellAsViby(ptyId: string, text: string, foot: string, lost: () => void): void {
    this.refresh();
    const to = this.roster.partyAt(ptyId);
    if (!to) throw new Error("That CLI isn't running any more.");
    if (this.core.store.readSettings().security.controlSocketPolicy !== "full") throw new Error("Settings → Security keeps VibeForge from writing to CLIs by itself.");
    if (this.delivery.isStopped(ptyId)) throw new Error("You stopped the messages to that CLI. They start again once you type in its terminal.");
    this.delivery.queue({
      kind: "update",
      from: VIBY_PARTY,
      to,
      text,
      savedAt: this.files.saveIfLong("messages", text),
      foot,
      counts: false,
      waiter: null,
      went: ({ how }) => {
        if (how !== "sent") lost();
      },
      dropped: () => undefined,
    });
    this.core.emit("live");
    void this.pump();
  }

  /** Viby lets the two CLIs of this message go on past their limit, on a watch. */
  letGoOn(id: string): void {
    if (!this.delivery.goOn(id)) throw new Error("No message limit holds that message any more.");
    void this.pump();
  }

  /** A question to Viby that nobody will answer: its CLI took it back, or `said` is what that CLI hears about it. */
  closeQuestion(id: string, said?: string): void {
    const question = this.inbox.get(id);
    if (!question || !isOpen(question) || this.closing) return;
    this.inbox.settle(question, "closed");
    if (said) this.notice(question, said);
    this.inbox.flush();
    this.core.emit("live", "orchestrator");
  }

  // ---------------------------------------------------------------- what they are doing

  /** Who waits for an answer, and from whom. */
  waits(): Wait[] {
    const open = this.inbox.all().filter(isOpen);
    return waitsIn(
      open.map((message) => {
        const held = isViby(message.to) ? this.events.holds(message.id) : this.answers.held(message.id) || this.delivery.holds(message.id);
        return {
          id: message.id,
          kind: message.kind,
          at: message.at,
          from: message.from?.ptyId ?? null,
          to: isViby(message.to) ? VIBY : message.to.ptyId,
          began: beganWith(message.text),
          onItsWay: inLine(message),
          held,
          stalled: !held && this.stalled(message),
        };
      }),
    );
  }

  /** Whether only a person gets the answer to this open question going. */
  private stalled(message: InboxMessage): boolean {
    if (isViby(message.to)) return !this.events.answers(message.id);
    if (!inLine(message)) return !this.answers.owes(message.id);
    const hold = this.delivery.holdOf(message.id);
    // Words a person is still typing go off by themselves; those left lying in a prompt don't.
    return waitsForPerson(hold) || ((hold === "typing" || hold === "mode") && this.nowMs() - message.at >= LEFT_LYING_MS);
  }

  /** The CLIs that wait on each other in a circle, by terminal, so that none of them goes on by itself. */
  circles(waits: readonly Wait[] = this.waits()): string[][] {
    return rings(waits, (ptyId) => this.doings.of(ptyId, waits)?.doing === "waiting");
  }

  /** What the CLI in this terminal is doing; null when there is none. */
  doing(ptyId: string): CliState | null {
    return this.doings.of(ptyId);
  }

  /** The same after a look at its screen now, or at every CLI's. */
  look(ptyIds?: readonly string[]): Promise<void> {
    return this.doings.look(ptyIds);
  }

  /** Something changed in this terminal: it went busy or quiet, or said something about itself. */
  noticed(ptyId: string): void {
    this.doings.noticed(ptyId);
  }

  /** The messages between these CLIs that still matter, oldest first: they wait to go in, or for their answer. `away`: and what CLIs that VibeForge closed on, and nobody has continued yet, have asked Viby. */
  between(ptyIds: readonly string[], away = false): Array<{ message: InboxMessage; hold: Hold | null }> {
    const theirs = (party: Party | null) => Boolean(party?.ptyId && ptyIds.includes(party.ptyId));
    return this.inbox
      .all()
      .filter((message) => (inLine(message) || isOpen(message)) && (theirs(message.from) || theirs(message.to) || (away && isViby(message.to) && !message.from?.ptyId)))
      .map((message) => ({ message, hold: this.delivery.holdOf(message.id) }));
  }

  /** What Viby wrote that hasn't gone in, to whichever CLI. */
  waitingFromViby(): InboxMessage[] {
    return this.inbox.all().filter((message) => isViby(message.from) && message.state === "waiting");
  }

  // ---------------------------------------------------------------- the inbox, for a person

  /** A person lets a waiting message go in now. `at`: the time of the text they saw, which its CLI may have changed since. */
  sendNow(id: string, at?: number, text?: string): void {
    const message = this.inbox.get(id);
    if (message?.state === "waiting" && ((at !== undefined && message.at !== at) || (text !== undefined && scrubSecrets(message.text) !== text))) throw new Error("That message has changed since you read it. Read it again before you send it.");
    if (!this.delivery.sendNow(id)) throw new Error("That message doesn't wait any more.");
    void this.pump();
  }

  /** A person takes a waiting message back, or Viby does on a watch: that one never what a person wrote or began. */
  withdraw(id: string, who: "person" | "viby" = "person"): void {
    const message = this.inbox.get(id);
    const by = message?.from;
    if (who === "viby" && (message?.person || message?.whole || by?.cli === PERSON_PARTY.cli)) throw new Error("Only you can take that message back.");
    if (!this.delivery.takeBack(id, "withdrawn", null, who)) throw new Error("That message doesn't wait any more.");
    // An answer: whoever asked hears that this one doesn't come. The end of the same turn mustn't go to them all the same.
    const whose = isPerson(by ?? null) ? "their" : `${by?.label}'s`;
    for (const question of this.inbox.unsettle(id, "withdrawn")) this.notice(question, `${who === "viby" ? "Viby" : "A person"} took back ${whose} answer before it went in.`);
    void this.pump();
  }

  /** A person changes a message of theirs that still waits: words they sent through Viby, or an answer they or Viby gave. What a CLI wrote stays its own. */
  edit(id: string, words: string): void {
    const message = this.inbox.get(id);
    if (message?.state !== "waiting") throw new Error("That message doesn't wait any more.");
    if (message.whole || !(message.person || (message.from && !isCli(message.from)))) throw new Error("A CLI wrote that message, so only that CLI can change it. You can take it back and send your own.");
    const text = cleanText(words);
    if (!text) throw new Error("The message is empty.");
    this.inbox.reword(message, text, message.person ? null : this.files.saveIfLong("messages", text));
    this.delivery.confirmed(id);
    this.core.emit("live");
    void this.pump();
  }

  /** VibeForge is closing: what waits is kept for the next start, and the CLIs that end now didn't close by themselves. */
  freeze(): void {
    this.inbox.freeze();
  }

  /** Runs that a close cut off were picked back up, or a person let them go: messages don't wait for those any longer. */
  letGo(runIds: readonly string[]): void {
    this.refresh();
    this.inbox.letGo(runIds);
    void this.pump();
  }

  /** Lets go of the CLIs that have closed, finds the ones again that messages from before a restart are between, and follows every open question. */
  private refresh(): void {
    if (this.inbox.isFrozen) return;
    this.inbox.sweep();
    this.inbox.giveUp();
    const found = this.inbox.link((ptyId) => this.list().find((item) => item.ptyId === ptyId) ?? null);
    for (const question of this.inbox.orphans()) {
      // One that is waited on is Answers' to end. And telling an asker starts another pass, which may have seen to the rest.
      if (!isOpen(question) || this.answers.waitsFor(question.id)) continue;
      this.inbox.settle(question, "closed");
      this.notice(question, `${question.to.label} closed before it answered.`);
      this.core.emit("live", "orchestrator");
    }
    for (const question of this.inbox.all()) if (gone(question) && isOpen(question) && question.why !== CUT_OFF) this.followAgain(question);
    if (!found) return;
    void this.lookUp();
    // The card of a question to Viby says whether its CLI is there.
    this.core.emit("live", "orchestrator");
  }

  /** Nobody follows this open question any more: VibeForge was closed since it went in, or its answer was taken back. */
  private followAgain(question: InboxMessage): void {
    const { id, from, to, state, reopened } = question;
    if (!to.ptyId || !from?.ptyId || this.answers.waitsFor(id)) return;
    const since = reopened ?? question.wentAt ?? question.at;
    this.answers.watchAnswer(
      to.ptyId,
      {
        ...this.waiterFor(question)!,
        // Its screen shows other things by now: only an answer of its own counts, or what its log has of the turn that read it.
        midTurn: true,
        itself: state === "read" && !reopened,
        // Nor is its asker told a second time that no answer came.
        logOnly: state === "unconfirmed" || state === "draft" || Boolean(question.quiet),
        stuckMs: this.nowMs() - since + STILL_MS,
      },
      since,
      from.ptyId,
    );
  }

  /** Asks the CLIs' logs about the messages that were on their way in when VibeForge closed: one after the other, as each may have to read a long log. */
  private async lookUp(): Promise<void> {
    if (this.lookingUp) return;
    this.lookingUp = true;
    try {
      while (!this.shut && !this.inbox.isFrozen) {
        const message = this.inbox.all().find(({ to, why }) => to.ptyId && why === CUT_OFF);
        if (!message) return;
        const arrival = await this.delivery.arrivalOf(message);
        // Replaced meanwhile, say.
        if (message.why !== CUT_OFF || this.shut) continue;
        if (message.person && arrival !== "taken" && arrival !== undefined) {
          // Its CLI closed before a turn got a person's words: that person says whether they still hold, as with those that never went in.
          this.inbox.move(message, "waiting");
          this.delivery.adopt(message, this.followOf(message));
        } else {
          this.inbox.move(message, arrival === "taken" ? "sent" : "unconfirmed");
          if (arrival !== "taken") this.tellLost(message);
        }
        this.core.emit("live");
        void this.pump();
      }
    } finally {
      this.lookingUp = false;
    }
  }

  /** Whoever counts on a message that got lost as VibeForge closed hears of it: the one that asked, or that wrote the answer. What that was to settle is open again, so its asker hears when no other one can come. */
  private tellLost(message: InboxMessage): void {
    const nothing = "nothing shows that it arrived.";
    const lost = `VibeForge closed as it went into ${message.to.label}, and ${nothing}`;
    if (isOpen(message)) this.notice(message, `${lost} If you still need the answer, ask again.`);
    else if (message.kind === "answer" && !message.made && message.from && isCli(message.from)) {
      this.inbox.unsettle(message.id);
      this.notice(message, `${lost} If it matters, send it again.`);
    } else {
      // One it was only given in its sender's name, or that came from Viby or the person.
      this.answerLost(message, `VibeForge closed as ${message.from?.label}'s answer went in, and ${nothing}`);
    }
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
    const runCwd = session.runId ? (this.core.store.getRun(session.runId)?.cwd ?? "") : "";
    const cwd = runCwd || from.cwd;
    const altCwd = from.cwd && from.cwd !== cwd ? from.cwd : session.cwd !== cwd ? session.cwd : undefined;
    const reply = await this.core.options.host
      .lastReply({ kind, cwd, ...(altCwd ? { altCwd } : {}), since, ...(words ? { words } : {}) })
      .catch(() => null);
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
    const runCwd = session.runId ? (this.core.store.getRun(session.runId)?.cwd ?? "") : "";
    const cwd = runCwd || session.programCwd || session.cwd;
    const altCwd = session.programCwd && session.programCwd !== cwd ? session.programCwd : session.cwd !== cwd ? session.cwd : undefined;
    return watch({ kind, cwd, ...(altCwd ? { altCwd } : {}), since: this.nowMs() - 2000, words: cleanText(words).split("\n")[0], signal })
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
    this.events.typed(ptyId);
    // A line break inside a paste, or one typed with Shift or Alt, sends nothing: only Enter does.
    const sent = /[\r\n]/.test(typedIn(data.replace(PASTED, "").replace(/\x1b[\r\n]/g, "")));
    const changed = this.delivery.personTyped(ptyId, typed, sent);
    this.handed.personTyped(ptyId);
    if (sent) this.doings.given(ptyId);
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
    this.events.stopped(ptyId);
    this.delivery.stop(ptyId);
    this.answers.stop(ptyId);
    this.reviews.stop(ptyId);
    this.core.emit("live");
    void this.pump();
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
    return this.forWindow([ptyId]).get(ptyId)?.talk ?? null;
  }

  /**
   * How each of these terminals is talking and what its CLI is doing, for the window's list of them
   * and the phone's. Who is there and the settings are read once for all of them, and only when
   * something goes on between them: a refresh happens whenever any CLI goes busy or quiet.
   */
  forWindow(ptyIds: readonly string[]): Map<string, { talk: TalkState | null; doing: DoingView | null }> {
    // With those for a CLI that is still to be continued: their sender's pane shows them.
    const line = this.inbox.all().filter(inLine);
    const waits = this.waits();
    const busy = Boolean(this.delivery.counting || line.length || this.answers.size || this.reviews.size || this.handed.waitingToStart);
    const list = busy || waits.length ? this.list() : [];
    const max = busy ? this.settings().maxMessages : 0;
    const waiting = line.map((message) => this.viewOf(message));
    const circles = this.circles(waits);
    return new Map(ptyIds.map((ptyId) => [ptyId, { talk: busy ? this.talkOf(ptyId, list, max, waiting) : null, doing: this.doingOf(ptyId, list, waits, circles) }]));
  }

  private doingOf(ptyId: string, list: readonly Reachable[], waits: readonly Wait[], circles: readonly string[][]): DoingView | null {
    const state = this.doings.of(ptyId, waits);
    if (!state) return null;
    const labels = new Map(list.map((cli) => [cli.ptyId, cli.label]));
    // One that has just closed keeps its name until its questions are closed too.
    const end = ({ id, since, began, stalled, ...wait }: Wait, side: "from" | "to"): WaitView => ({
      id,
      name: labels.get(wait[side]) ?? this.inbox.get(id)?.[side]?.label ?? wait[side],
      at: wait[side],
      since,
      began,
      ...(stalled ? { stalled } : {}),
    });
    return {
      doing: state.doing,
      since: state.since,
      background: state.background,
      waitsFor: waits.filter((wait) => wait.from === ptyId).map((wait) => end(wait, "to")),
      waitedOnBy: waits.filter((wait) => wait.to === ptyId).map((wait) => end(wait, "from")),
      ring: restOfRing(circles, ptyId).map((id) => labels.get(id) ?? id),
    };
  }

  /** A message as the window lists it. */
  private viewOf(message: InboxMessage): MessageView {
    const { id, kind, state, from, to, at, text, savedAt } = message;
    const hold = this.delivery.holdOf(id);
    return {
      id,
      kind,
      state,
      hold,
      ...(message.now ? { now: true } : {}),
      from: from?.label ?? null,
      to: to.label,
      fromPty: from?.ptyId ?? null,
      toPty: to.ptyId,
      person: Boolean(message.person) || isPerson(from),
      at,
      began: beganWith(text),
      ...(waitsForPerson(hold) ? { text: text.length > MESSAGE_INLINE_MAX ? `${cutText(text, MESSAGE_INLINE_MAX)}…` : text, ...(savedAt ? { savedAt } : {}) } : {}),
    };
  }

  private talkOf(ptyId: string, list: readonly Reachable[], max: MessageLimit, line: readonly MessageView[]): TalkState | null {
    const name = (id: string) => list.find((item) => item.ptyId === id)?.label ?? null;
    const partners = this.delivery.partnersOf(ptyId);
    const waiting = line.filter((message) => message.toPty === ptyId || message.fromPty === ptyId);
    const waited = this.answers.waitedOn(ptyId);
    const review = this.reviews.viewFor(ptyId, name);
    const toStart = this.handed.toStart(ptyId);
    if (!partners.size && !waiting.length && !waited.any && !review && !toStart.length) return null;
    return {
      with: [...partners.keys()].map(name).filter((label): label is string => Boolean(label)),
      messages: Math.max(0, ...partners.values()),
      max,
      waiting,
      held: waiting.some((message) => waitsForPerson(message.hold)),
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
    // What a pass does at once may ask for another one: that comes after it, not beside it.
    this.running = Promise.resolve();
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
    this.refresh();
    await this.reviews.step(now);
    await this.delivery.deliver(now);
    await this.answers.check(now);
    this.inbox.flush();
    // The window marks one that waits for a person, and nothing else may have changed when it comes to that.
    const stalled = this.waits().flatMap((wait) => (wait.stalled ? [wait.id] : [])).join();
    if (stalled === this.stalledWaits) return;
    this.stalledWaits = stalled;
    this.core.emit("working");
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.pump(), PUMP_MS);
    this.timer.unref?.();
  }

  /** An answer that came after its sender stopped waiting: to the sender as a message. Its id. */
  private forward(target: string, to: string, answer: LateAnswer): string | null {
    // Cleaned before it's measured and saved, as a report's answer is: a log's answer can carry a terminal's bytes.
    const text = cleanText(answer.reply);
    if (!text) return null;
    const there = this.roster.partyAt(target);
    const asked = this.inbox.get(answer.questions[0]?.id)?.to;
    const { id } = this.delivery.queue({
      kind: "answer",
      // It may have closed right after it answered.
      from: asked && !isSame(asked, there) ? { ...asked } : (there ?? nameOnly("The other CLI")),
      to: { ...(this.roster.partyAt(to) ?? nameOnly("The one who asked")), cli: answer.cli },
      text,
      savedAt: this.files.saveIfLong("messages", text),
      re: answer.questions[0] ?? null,
      also: answer.questions.slice(1),
      settles: answer.questions.length > 0,
      endOfTurn: answer.endOfTurn,
      fromScreen: answer.fromScreen,
      made: true,
      counts: true,
      waiter: null,
      dropped: () => undefined,
    });
    // Before anything looks at them again: they are answered, by this.
    for (const asked of answer.questions) {
      const question = this.inbox.get(asked.id);
      if (question) this.inbox.settle(question, "turn", id);
    }
    void this.pump();
    return id;
  }

  /** VibeForge's own word to the sender of a message, when that can't count on it. */
  private notice(message: InboxMessage, said: string): void {
    const to = message.from;
    if (this.shut || this.inbox.isFrozen || !to || (!to.ptyId && !to.runId)) return;
    this.delivery.queue({
      kind: "notice",
      from: nameOnly("VibeForge"),
      to,
      text: said,
      re: { id: message.id, began: beganWith(message.text) },
      counts: false,
      waiter: null,
      dropped: () => undefined,
    });
    void this.pump();
  }
}

const OFF = "Agents talking to each other is turned off in VibeForge's Settings.";
/** Said while VibeForge closes: what came in now would be gone after the restart. */
export const CLOSING = "VibeForge is closing. Its messages wait until it is open again.";
const STAYS_OPEN = "Your question stays open: if an answer comes after all, you get it as a message.";

/** Text a terminal marks as pasted. */
const PASTED = /\x1b\[200~[\s\S]*?(?:\x1b\[201~|$)/g;

/** The messages this one answers. */
const askedIn = ({ re, also }: InboxMessage): Asked[] => (re ? [re, ...(also ?? [])] : []);

/** "Viby's", "The person's". */
const whose = ({ label }: Party) => `${label[0].toUpperCase()}${label.slice(1)}'s`;

const firstLine = (text: string) => text.split("\n").map((line) => line.trim()).find(Boolean) ?? text.slice(0, 80);

/** What a person's own words wait for, on Viby's card: in their language, through core-match. */
function personNote(why: Hold, name: string): string {
  const key = { busy: "core.tellBusy", soon: "core.tellSoon", prompt: "core.tellPrompt", typing: "core.tellTyping", mode: "core.tellMode", compacting: "core.tellCompacting", limit: "core.tellBusy", introduce: "core.tellBusy", away: "core.tellBusy", restart: "core.tellBusy" } as const;
  return fill(en[key[why]], { name });
}
