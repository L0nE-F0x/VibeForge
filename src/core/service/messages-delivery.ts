import { randomBytes } from "node:crypto";
import { backgroundWork, boxHolds, heldOnScreen, isCompacting, MID_TURN, pastedRows, readInputBox, timesShown, viewOpen, waitsForTurnEnd, wordsBefore, type InputBox, type MidTurn } from "../../shared/input-box.js";
import { isCli, isPerson, isViby, waitsForPerson, type Asked, type Hold, type InboxMessage, type Party } from "../../shared/inbox.js";
import { launchKind, type LaunchKind } from "../../shared/launch-options.js";
import { atLimit } from "../../shared/message-limit.js";
import { timingOf, wantsAnswer, type MessageKind, type MessageTiming } from "../../shared/messages.js";
import { asksPerson, choicesOpen } from "../../shared/orchestrator-intel.js";
import type { TerminalLook } from "../../shared/terminal-look.js";
import { beganWith, belowMessages, HUMAN_DRAFT_MS, logWords, MESSAGE_INLINE_MAX, pairKey, type MessageWords } from "../agent-talk.js";
import { cliIn, isCodingCli } from "../checkout.js";
import { batchText } from "../inbox-text.js";
import type { Arrival } from "../arrivals.js";
import { replyLogFor } from "../replies.js";
import type { LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { Answers, WaitSpec } from "./messages-answers.js";
import { HELD, type Inbox } from "./messages-inbox.js";
import type { Roster } from "./messages-who.js";

/** A CLI that just went quiet, was just sent something, or just said that it does something else now, isn't sent the next message straight away. */
const IDLE_MS = 1500;
const BETWEEN_MS = 3000;
/** A CLI that hasn't gone quiet once since it started may still be drawing its first screen. */
const BOOT_MS = 5000;
/** Right after a paste its CLI is looked at this often, this many times: a box shows a paste within a tenth of a second. After that once a pass, for as long as a prompt lies over it. */
const LOOK_MS = 60;
const LOOKS = 12;
/** From this look on, whatever is in a box that was empty before the paste is the paste, also where the CLI shows it in a way VibeForge doesn't know. Unless any other key went into that terminal meanwhile: an arrow or Escape can bring back somebody's earlier words. */
const SURE_LOOKS = 8;
/** A box still empty after this many looks (six more passes) never got the paste: something took its place at that moment. Looks, not time, or a computer that slept in between would count as a wait. */
const LOST_LOOKS = LOOKS + 6;
/** And only when its screen was drawn this often since: a CLI that stands still hasn't read the paste yet, and would find a second one behind it. */
const READ_BY = 2;
/** A box empty for this many looks shows what a person's own key did to it: before that the CLI may not have drawn that yet. */
const THEIR_KEY_LOOKS = 4;
/** A person's keystrokes this recent mean they're at that prompt, whatever it shows. */
const TYPING_MS = 2000;
/** What a person sends from the phone or a chat view goes in as text first, and the Enter for it this much later at most. */
const SENDING_MS = 400;
/** A key that brings back a person's earlier words may show in the box only after it was looked at. */
const BEFORE_MS = 1000;
/** After the key, the CLI's log and screen are looked at this often at first, then once a pass, for this long. */
const ARRIVE_LOOK_MS = 120;
const ARRIVE_LOOKS = 8;
const ARRIVE_MS = 20_000;
/** So many of the last messages into and out of a terminal are looked for on its screen. */
const SHOWN = 4;
/** Most senders hear only the first reason their message waits for. One that is over in a moment isn't told before this, as by then it went in or there is a better one. */
const SOON_MS = 6000;
/** Messages that go in together are this long at most, like one that is typed whole. */
const TOGETHER_MOST = MESSAGE_INLINE_MAX;

/** Why a message is in a prompt without Enter: its CLI seemed to ask a person something there, or someone typed as it went in. */
export type DraftReason = "prompt" | "typing";

/** What became of a message that left the line. */
export type Went =
  /** The CLI has it; `midTurn` when it was working, so it reads it at its next step. */
  | { how: "sent"; midTurn: boolean }
  /** It is in the CLI's prompt, for a person to press Enter. */
  | { how: "draft"; why: DraftReason }
  /** It was typed, but neither the CLI's log nor its screen shows it. It is never typed again. */
  | { how: "unconfirmed" };

/** What hears about a message on its way. None of it outlives VibeForge: after a restart MessageDesk gives a waiting message a new one (see adopt). */
export interface Follow {
  waiter: WaitSpec | null;
  went?: (went: Went) => void;
  /** It stays in line for now, told each time the reason changes. */
  held?: (why: Hold) => void;
  dropped: (why: string, how: Dropped) => void;
}

/** How a message came to leave the line without going in: its CLI closed, a person pressed Stop, took it back or turned such messages off, its sender or Viby took it back, that one closed before it had an answer, or somebody else gave the answer. */
export type Dropped = "gone" | "stopped" | "off" | "person" | "sender" | "viby" | "unasked" | "answered";
/** Those who can take a waiting message back. */
export type TakenBackBy = Extract<Dropped, "person" | "sender" | "viby">;

/** A message to put in line (see Delivery.queue). */
export interface Outgoing extends Follow {
  kind: MessageKind;
  /** Null for a terminal outside VibeForge, and for a person's own words. */
  from: Party | null;
  to: Party;
  text: string;
  savedAt?: string | null;
  /** Complete as it is: a review has its own first line, and goes in alone. */
  whole?: boolean;
  /** VibeForge wrote it in its sender's name. */
  made?: boolean;
  /** A person's own words, sent through Viby: typed as they are, at the CLI's next step, or once its turn has ended. */
  person?: boolean;
  whenFree?: boolean;
  /** The message it answers, and the others it answers with it. */
  re?: Asked | null;
  also?: readonly Asked[];
  /** One of those was an open question: its asker is held up by it, so the limit doesn't keep it back. */
  settles?: boolean;
  /** The message it takes the place of, which had gone in already. */
  instead?: string;
  endOfTurn?: boolean;
  fromScreen?: boolean;
  onlyNews?: boolean;
  /** What VibeForge says under it (InboxMessage.foot). */
  foot?: string;
  /** Counted against the two CLIs' limit (a person's words and review steps aren't). */
  counts: boolean;
}

/** A message in line, with who hears about it. */
interface Entry {
  message: InboxMessage;
  follow: Follow;
  hold?: Hold;
  /** It is from before a restart. */
  old?: boolean;
  /** It was pasted once and the box never got it. */
  lost?: boolean;
}

/** How something can be typed into a terminal now. */
interface Way {
  /** Its CLI, when that is one whose screen VibeForge can read, and that screen: what is typed is checked there before the key. */
  seen?: { kind: LaunchKind; look: TerminalLook };
  /** It is in the middle of a turn. */
  busy: boolean;
  /** It may be asking a person something: without Enter. */
  draft?: boolean;
}

/** Pasted into a CLI's box, and the key not pressed yet. */
interface Typing {
  toPty: string;
  /** The messages in this paste, oldest first. */
  entries: Entry[];
  text: string;
  kind: LaunchKind;
  /** The CLI is working, so it reads this at its next step. */
  midTurn: boolean;
  /** What sends it: Enter, or the key that puts it into the running turn. */
  key: MidTurn["key"];
  /** When it was pasted (ms), and how many pastes with the same first line the screen showed then. */
  began: number;
  before: number;
  /** The screen as it was last seen (see shownBy), and how often it was seen drawn anew since the paste, or later the key. */
  shown: string;
  drawn: number;
  /** What lay over it, a prompt or a compaction. */
  covered?: Hold;
  /** How often the box was looked at since, and seen empty, or with something in it that doesn't read as the message. */
  looks: number;
  empty: number;
  strange: number;
}

/** The key was pressed; whether the CLI has it is still to be seen. It isn't pressed again: a CLI that is only slow would read both, and what the second does to its turn nobody has tried. */
interface Sent extends Typing {
  /** When the key was pressed (ms). */
  at: number;
}

/** For the command that sent it, when that still waits. */
const WHY: Record<Dropped, string> = {
  gone: "That CLI isn't running any more.",
  stopped: "A person stopped this conversation.",
  off: "Messages between CLIs were turned off.",
  person: "A person took your message back before it went in.",
  sender: "You took this message back.",
  viby: "Viby took your message back before it went in.",
  unasked: "The CLI that asked has closed.",
  answered: "It is answered already, and the answer comes to you as a message.",
};

/**
 * Delivery: messages wait in line for their terminal, and those that can go go in together. A
 * question, an answer, a blocker or a person's own words go in at the CLI's next step, also in the
 * middle of a turn, where the CLI is one that was seen to take that (MID_TURN); news comes along,
 * or goes in once the CLI is free. What is typed is checked before and after: only into an empty
 * input box, with the key pressed only while the box holds the message, and never typed a second
 * time. Two CLIs trade so many before a person has to let them go on, unless that person chose
 * Unlimited, and Stop holds a terminal until a person types in it.
 */
export class Delivery {
  private readonly line: Entry[] = [];
  /** By terminal: one paste at a time, and nothing else is typed there meanwhile. */
  private readonly typing = new Map<string, Typing>();
  private readonly sent: Sent[] = [];
  /** Terminals whose CLI's input box has been read: when it is gone from the screen, something took its place. */
  private readonly boxSeen = new Set<string>();
  /** Terminals whose CLI is set up the other way round: Enter sends into the running turn, and the other key queues. */
  private readonly swapped = new Set<string>();
  /** Text in a prompt for a person to send, by terminal: when it was put there, and whether its CLI was in the middle of a turn then. */
  private readonly drafts = new Map<string, { text: string; at: number; midTurn: boolean }>();
  /** Messages each two terminals have traded since a person stepped in, by pairKey ("outside" for a terminal outside VibeForge). */
  private readonly counts = new Map<string, number>();
  private readonly stopped = new Set<string>();
  /** What a person last typed in each terminal: when, and what of it isn't sent yet. */
  private readonly human = new Map<string, { at: number; unsent: string }>();
  /** When anything but a message last went into each terminal: a person's keys, arrows and Escape too, or Viby's. */
  private readonly touched = new Map<string, number>();
  private readonly lastSent = new Map<string, number>();
  /** When each terminal's CLI last said that it does something else now (OSC 7501): its screen shows that a moment later. */
  private readonly turned = new Map<string, number>();
  /** The last messages into and out of each terminal: their words stay on its screen for a while. */
  private readonly shown = new Map<string, string[]>();
  /** Pairs of CLIs in different workspaces a person has let talk, by sending the first message between them. */
  private readonly introduced = new Set<string>();

  constructor(
    private readonly core: ServiceCore,
    private readonly roster: Roster,
    /** Watches for the answer to a message sent with a waiter. */
    private readonly answers: Answers,
    /** Keeps every message, and what became of it. */
    private readonly inbox: Inbox,
  ) {}

  private nowMs(): number {
    return this.core.now().getTime();
  }

  /** The messages in line, and those being typed. */
  private onTheWay(): Entry[] {
    return [...this.line, ...[...this.typing.values()].flatMap((item) => item.entries)];
  }

  /** How many messages are in line for an open terminal, or on their way in. */
  get queued(): number {
    return [...this.onTheWay(), ...this.sent.flatMap((item) => item.entries)].filter((entry) => entry.message.to.ptyId).length;
  }

  /** Whether any two terminals have traded messages since a person stepped in. */
  get counting(): boolean {
    return this.counts.size > 0;
  }

  /** Who still owes `asker` an answer, by the line: a question of its own is in it, or an answer to one is. Not when a person has to send that first, or continue its CLI. */
  owing(asker: string): string[] {
    return this.onTheWay().flatMap((entry) => {
      const { from, to, settles } = entry.message;
      if (!to.ptyId || this.needsPerson(entry)) return [];
      if (to.ptyId === asker && settles) return [from?.label ?? "another CLI"];
      return from?.ptyId === asker && entry.follow.waiter?.id ? [to.label] : [];
    });
  }

  /** Whether something is about to go into this terminal, without a person sending it. */
  comingTo(ptyId: string): boolean {
    return this.onTheWay().some((entry) => entry.message.to.ptyId === ptyId && !this.needsPerson(entry));
  }

  /** The CLI in this terminal sent a message or read some, whose words are on its screen too: it ran a command with them. */
  shows(ptyId: string, text: string): void {
    this.shown.set(ptyId, [...(this.shown.get(ptyId) ?? []), text].slice(-SHOWN));
  }

  /** This terminal's screen from below the last message on it: the words of a message can read like a prompt. */
  belowMessages(ptyId: string, screen: string): string {
    return belowMessages(screen, this.shown.get(ptyId) ?? []);
  }

  /** Whether words a person sent through Viby are still to go into this terminal. Not those from before a restart, which wait for that person. */
  personWaits(ptyId: string): boolean {
    return this.onTheWay().some((entry) => entry.message.person && entry.message.to.ptyId === ptyId && !this.needsPerson(entry));
  }

  /** What keeps a waiting message in line, or one that is in the prompt already with something open over that; null for one that isn't on its way, or was only just put in line. */
  holdOf(id: string): Hold | null {
    const entry = this.line.find(({ message }) => message.id === id);
    // A person's leave, or another limit, counts at once: the reason noted before that is over.
    if (entry) return this.needsPerson(entry) ?? (waitsForPerson(entry.hold) ? "soon" : (entry.hold ?? null));
    return this.typingOf(id)?.covered ?? null;
  }

  /** The paste this message is part of, while its key hasn't been pressed yet. */
  private typingOf(id: string): Typing | undefined {
    return [...this.typing.values()].find((item) => item.entries.some(({ message }) => message.id === id));
  }

  /** Whether the command that sent this, which hasn't gone in yet, waits for its answer. */
  holds(id: string): boolean {
    return this.onTheWay().some(({ message, follow }) => message.id === id && Boolean(follow.waiter && !follow.waiter.over && !follow.waiter.gone?.aborted));
  }

  /**
   * Viby or the person answered this question for the CLI it is for: it needn't go in any more, or
   * be waited for. One that is in the prompt already may still be sent there. True when the command
   * that asked waits, and prints the answer.
   */
  answered(id: string, reply: string, by: "viby" | "person"): boolean {
    const entry = this.onTheWay().find(({ message }) => message.id === id);
    if (!entry) return this.answers.answeredElsewhere(id, reply, by);
    const waits = this.holds(id);
    if (this.line.includes(entry)) {
      this.takeOut(entry);
      this.inbox.move(entry.message, "withdrawn");
    }
    if (waits) {
      entry.follow.waiter!.over = true;
      entry.follow.waiter!.done({ reply, fromScreen: false, by });
    } else entry.follow.dropped(WHY.answered, "answered");
    return waits;
  }

  /** The terminals `ptyId` has traded messages with since a person stepped in, and how many. */
  partnersOf(ptyId: string): Map<string, number> {
    const partners = new Map<string, number>();
    for (const [key, count] of this.counts) {
      const [a, b] = key.split("|");
      if (a === ptyId && b !== "outside") partners.set(b, count);
      if (b === ptyId && a !== "outside") partners.set(a, count);
    }
    return partners;
  }

  isStopped(ptyId: string): boolean {
    return this.stopped.has(ptyId);
  }

  /** A Stop on `ptyId` is lifted (a person started a review there). */
  unstop(ptyId: string): void {
    this.stopped.delete(ptyId);
  }

  /** Stop: nothing more goes to or from this terminal until a person types in it. */
  stop(ptyId: string): void {
    this.stopped.add(ptyId);
    this.forget(ptyId);
    const theirs = ({ message }: Entry) => message.to.ptyId === ptyId || message.from?.ptyId === ptyId;
    for (const entry of this.line.filter(theirs)) this.drop(entry, "stopped");
    // One that is in a prompt and not sent stays there: it is the person's to send or delete now.
    for (const [toPty, item] of [...this.typing]) {
      if (!item.entries.some(theirs)) continue;
      this.typing.delete(toPty);
      // What others wrote is in the same paste: it stays there for the person too, and those hear so.
      this.nowDraft(toPty, item.entries.filter((entry) => !theirs(entry)), item.text, item.began, "typing");
      for (const entry of item.entries.filter((one) => theirs(one) && one.message.state !== "replaced")) {
        this.inbox.move(entry.message, "draft");
        this.inbox.settle(entry.message, "stopped");
        entry.follow.dropped(WHY.stopped, "stopped");
      }
    }
  }

  /**
   * Under Ask first, a person sends the first message between two CLIs in different workspaces
   * (decision D1, 2026-11-25): a CLI shouldn't start instructing one working on another project
   * without anyone seeing it. Once a person has sent one, the two talk freely.
   */
  private needsIntroduction({ from, to }: InboxMessage): boolean {
    if (this.core.store.readSettings().agentTalk.handOff !== "ask") return false;
    const workspaceOf = (party: Party | null) => (party?.ptyId && this.core.live.get(party.ptyId)?.workspaceId) || party?.workspaceId || null;
    const [theirs, its] = [workspaceOf(from), workspaceOf(to)];
    // Only two workspaces count: a chat or a terminal outside any workspace isn't another project.
    if (!theirs || !its || theirs === its) return false;
    return !this.introduced.has(pairKeyOf(from, to)) && !this.inbox.haveMet(from, to);
  }

  /** Text goes into this prompt for a person to send: a message, or what they put there through the window ("Send to…"). */
  leftUnsent(ptyId: string, text: string): void {
    this.touch(ptyId);
    this.drafts.set(ptyId, { text, at: this.nowMs(), midTurn: Boolean(this.core.live.get(ptyId)?.working) });
  }

  /** The CLI in a terminal said that it does something else now: it works, is done, or waits for a person. */
  stateChanged(ptyId: string): void {
    this.turned.set(ptyId, this.nowMs());
  }

  /** Something other than a message went into a terminal: a key, or what the terminal says on its own. */
  touch(ptyId: string): void {
    this.touched.set(ptyId, this.nowMs());
  }

  /**
   * A person typed `typed` (see typedIn) into a terminal: its counts start again, and a Stop on it
   * is lifted. `sent` when they pressed Enter, not only pasted lines. True when either changed.
   */
  personTyped(ptyId: string, typed: string, sent = /[\r\n]/.test(typed)): boolean {
    const before = sent ? "" : (this.human.get(ptyId)?.unsent ?? "");
    const after = sent ? typed.slice(Math.max(typed.lastIndexOf("\r"), typed.lastIndexOf("\n")) + 1) : typed;
    this.human.set(ptyId, { at: this.nowMs(), unsent: edited(before + after) });
    if (sent) this.drafts.delete(ptyId);
    const lifted = this.stopped.delete(ptyId);
    return this.forget(ptyId) || lifted;
  }

  /** `ptyId`'s counts start again. True when it had any. */
  private forget(ptyId: string): boolean {
    let changed = false;
    for (const { message } of this.line) if (message.to.ptyId === ptyId || message.from?.ptyId === ptyId) this.inbox.limit(message, 0);
    for (const key of [...this.counts.keys()]) {
      if (key.split("|").includes(ptyId)) {
        this.counts.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  // ---------------------------------------------------------------- the line

  /** An id no message has. */
  newId(): string {
    for (;;) {
      const id = `m${randomBytes(3).toString("hex")}`;
      if (!this.inbox.get(id)) return id;
    }
  }

  /** Put a message in line for the CLI it is to. */
  queue(item: Outgoing, id = this.newId()): InboxMessage {
    const message = this.note(item, id);
    this.line.push({ message, follow: item });
    return message;
  }

  /** Keeps a message that its CLI has by another way than its prompt: a command of its own waited for it. */
  handed(item: Omit<Outgoing, keyof Follow>, id: string): void {
    this.inbox.move(this.note(item, id), "sent");
  }

  private note(item: Omit<Outgoing, keyof Follow>, id: string): InboxMessage {
    const { kind, from, to, text, savedAt, whole, made, person, whenFree, re, also, settles, instead, endOfTurn, fromScreen, onlyNews, foot, counts } = item;
    return this.inbox.add({
      id,
      kind,
      at: this.nowMs(),
      from: from && { ...from },
      to: { ...to },
      text,
      counts,
      ...(savedAt ? { savedAt } : {}),
      ...(person ? { person } : {}),
      ...(whenFree ? { whenFree } : {}),
      ...(whole ? { whole } : {}),
      ...(made ? { made } : {}),
      ...(re ? { re } : {}),
      ...(also?.length ? { also: [...also] } : {}),
      ...(settles ? { settles } : {}),
      ...(instead ? { instead } : {}),
      ...(endOfTurn ? { endOfTurn } : {}),
      ...(fromScreen ? { fromScreen } : {}),
      ...(onlyNews ? { onlyNews } : {}),
      ...(foot ? { foot } : {}),
    });
  }

  /** A saved message is in line again: one from before a restart, or an answer to a CLI that is still away. */
  adopt(message: InboxMessage, follow: Follow): void {
    if (!this.onTheWay().some((entry) => entry.message === message)) this.line.push({ message, follow, old: true });
  }

  /** How many of the messages in line for this terminal its CLI may read by itself: not a person's words, a review, or one that waits for a person. */
  readableBy(ptyId: string): number {
    return this.withinLimit(this.mayRead(ptyId)).length;
  }

  private mayRead(ptyId: string): Entry[] {
    return this.waitingAt(ptyId).filter((entry) => !isAlone(entry));
  }

  /**
   * The CLI in this terminal reads what waits for it (`vibeforge inbox`), as much at once as would
   * be typed: CLIs cut what is longer than they show their model, and what was printed counts as
   * sent. Answers are waited for. `only`: one message, which a command of its prints.
   */
  takeIn(ptyId: string, only?: string): MessageWords[] {
    const entries = only ? this.mayRead(ptyId).filter(({ message }) => message.id === only) : this.together(this.mayRead(ptyId), false);
    const words = entries.map((entry) => this.wordsOf(entry.message, isAwaited(entry)));
    for (const entry of entries) this.takeOut(entry);
    this.passed(ptyId, entries, this.nowMs(), { itself: true });
    for (const entry of entries) this.went(entry, "read", { how: "sent", midTurn: true });
    return words;
  }

  /** Takes a message that still waits out of line: whoever that was changed their mind, or `by` goes instead. False when it has gone in already. */
  takeBack(id: string, how: "withdrawn" | "replaced", by: string | null = null, who: TakenBackBy = "sender"): boolean {
    const entry = this.line.find(({ message }) => message.id === id);
    if (!entry) return false;
    this.takeOut(entry);
    this.inbox.move(entry.message, how, by ?? (who === "sender" ? undefined : WHY[who]));
    entry.follow.dropped(by ? replacedBy(by) : WHY[who], who);
    this.core.emit("live");
    return true;
  }

  /** `id` was replaced by `by` while it is in the prompt or on its way there. It is with its CLI, or soon will be, and nobody waits for its answer any more. */
  replaced(id: string, by: string): void {
    const entry = [...this.typing.values(), ...this.sent].flatMap((item) => item.entries).find(({ message }) => message.id === id);
    entry?.follow.dropped(replacedBy(by), "sender");
  }

  /** A person says to send it now: past the limit, as the first one between two workspaces, or before the turn ends. The rest between the two may follow. */
  sendNow(id: string): boolean {
    const entry = this.line.find(({ message }) => message.id === id);
    if (!entry) return false;
    if (this.needsIntroduction(entry.message)) this.introduced.add(pairOf(entry.message));
    this.inbox.sendNow(entry.message);
    this.startOver(entry.message);
    return true;
  }

  /** A person has just said anew what this message of theirs is to say: it doesn't wait for them any more, as one from before a restart does. */
  confirmed(id: string): void {
    const entry = this.line.find(({ message }) => message.id === id);
    if (entry) entry.old = false;
  }

  /** The two of this message may go on past their limit, by Viby's word on a watch. False when no limit holds it: a first message between two workspaces is always a person's to send. */
  goOn(id: string): boolean {
    const entry = this.line.find(({ message }) => message.id === id);
    if (!entry || this.needsPerson(entry) !== "limit") return false;
    this.startOver(entry.message);
    return true;
  }

  /** The count of the two CLIs of this message begins again. */
  private startOver(of: InboxMessage): void {
    const key = pairOf(of);
    for (const { message } of this.line) if (pairOf(message) === key) this.inbox.limit(message, 0);
    this.counts.delete(key);
    this.core.emit("live");
  }

  private waitingAt(ptyId: string): Entry[] {
    return this.line.filter(({ message }) => message.to.ptyId === ptyId);
  }

  private takeOut(entry: Entry): void {
    const at = this.line.indexOf(entry);
    if (at >= 0) this.line.splice(at, 1);
  }

  /** It can't go in any more. */
  private drop(entry: Entry, how: Dropped): void {
    this.takeOut(entry);
    if (entry.message.state === "replaced") return;
    this.inbox.move(entry.message, "dropped", WHY[how]);
    this.inbox.unsettle(entry.message.id, how === "stopped" || how === "off" ? "stopped" : "closed");
    entry.follow.dropped(WHY[how], how);
    this.core.emit("live");
  }

  /** It left the line, one way or another. One that was replaced on its way in stays that, whatever became of the paste it was in. */
  private went(entry: Entry, state: "sent" | "read" | "draft" | "unconfirmed", went: Went, why?: string): void {
    if (entry.message.state === "replaced") return;
    this.inbox.move(entry.message, state, why);
    entry.follow.went?.(went);
  }

  /** Notes what keeps a message in line, and tells its sender once for each reason. */
  private hold(entry: Entry, why: Hold): void {
    const { message } = entry;
    if (entry.hold === why || (why === "soon" && !entry.hold && !message.person && this.nowMs() - message.at < SOON_MS)) return;
    entry.hold = why;
    if (why === "limit") this.inbox.limit(message, this.traded(message));
    entry.follow.held?.(why);
    this.core.emit("live");
  }

  /** `by` wrote to the CLI in this terminal, which holds its turn open by a command of its own that waits for an answer: that ends, so that it can read what they wrote. The answer comes as a message. */
  private letGo(ptyId: string, { message }: Entry): void {
    const by = message.person ? "A person" : (message.from?.label ?? "Someone");
    for (const { message: theirs, follow } of this.onTheWay()) {
      const { waiter } = follow;
      if (theirs.from?.ptyId !== ptyId || !waiter || waiter.over || waiter.gone?.aborted) continue;
      waiter.over = true;
      waiter.done(null, { by });
    }
    this.answers.letGo(ptyId, by);
  }

  /** Viby writes when something is to be done differently, or to go on: a busy CLI gets that at its next step, like a person's words. */
  private timing({ message }: Entry): MessageTiming {
    if (message.whenFree && !message.now) return "free";
    return message.now || message.person || isViby(message.from) ? "next" : timingOf(message.kind);
  }

  /** Why a person has to let this message go, if one does. `more`: messages between the same two that go in with it. */
  private needsPerson(entry: Entry, more = 0): "limit" | "introduce" | "restart" | null {
    const { message } = entry;
    if (message.now) return null;
    if (message.person && entry.old) return "restart";
    // An answer is waited for by a CLI that a person has let ask.
    if (!message.counts || message.settles) return null;
    if (message.to.ptyId && atLimit(this.traded(message) + more, this.core.store.readSettings().agentTalk.maxMessages)) return "limit";
    return this.needsIntroduction(message) ? "introduce" : null;
  }

  /** How many messages the two of this one have traded since a person stepped in: after a restart, what those the limit held then say. */
  private traded(message: InboxMessage): number {
    const pair = pairOf(message);
    return Math.max(this.counts.get(pair) ?? 0, ...this.line.flatMap((entry) => (entry.message.limited && pairOf(entry.message) === pair ? [entry.message.limited] : [])));
  }

  /** A person typed something here a moment ago and hasn't sent it. */
  personTyping(ptyId: string, now = this.nowMs()): boolean {
    const human = this.human.get(ptyId);
    return Boolean(human?.unsent && now - human.at < HUMAN_DRAFT_MS);
  }

  /** What this terminal waits for by the clock alone: the end of its CLI's turn (`busy`), or only a moment (`soon`). */
  private clock(ptyId: string, now: number): { busy: boolean; soon: boolean } {
    const session = this.core.live.get(ptyId);
    const busy = Boolean(session?.working);
    // Its first words are still to be typed: they go in before anything else does.
    if (!session || this.core.isOpening(ptyId) || now - (this.lastSent.get(ptyId) ?? 0) < BETWEEN_MS) return { busy, soon: true };
    // After an approval, say: whether it goes on with its turn isn't on its screen yet.
    if (now - (this.turned.get(ptyId) ?? 0) < IDLE_MS) return { busy, soon: true };
    const quiet = Date.parse(session.quietAt ?? session.cliSince ?? session.startedAt);
    return { busy, soon: !busy && Number.isFinite(quiet) && now - quiet < (session.quietAt ? IDLE_MS : BOOT_MS) };
  }

  // ---------------------------------------------------------------- one pass

  /** Types what can go now: one paste for each terminal, the rest wait their turn. */
  async deliver(now: number): Promise<void> {
    for (const entry of [...this.line]) {
      const why = this.over(entry.message);
      if (why) this.drop(entry, why);
      else if (!entry.message.to.ptyId) this.hold(entry, "away");
    }
    // A sender whose time is up stops waiting; its message stays in line, and an answer follows as a message.
    for (const { follow } of this.onTheWay()) {
      const { waiter } = follow;
      if (!waiter || waiter.over || now < waiter.deadline) continue;
      waiter.over = true;
      waiter.done(null);
    }
    await Promise.all(this.sent.map((item) => this.settle(item)));
    const terminals = new Set([...this.typing.keys(), ...this.line.flatMap((entry) => entry.message.to.ptyId ?? [])]);
    await Promise.all([...terminals].map((ptyId) => this.serve(ptyId, now)));
  }

  /** Whether it may still go in as far as Settings are concerned. What Viby or the person answers isn't a message between CLIs, nor is what became of a question to Viby: its CLI hears that whatever is turned off. */
  private allowed({ kind, from, person, whole, re }: InboxMessage): boolean {
    if (person || whole || isPerson(from)) return true;
    if (kind === "notice" && isViby(this.inbox.get(re?.id)?.to ?? null)) return true;
    const { agentTalk, security } = this.core.store.readSettings();
    return security.controlSocketPolicy === "full" && (agentTalk.on || Boolean(from && !isCli(from)));
  }

  /** Why a message can't go any more: its CLI is gone, or the terminal runs another one (back at its shell and into a new one), a Stop, a question nobody has any more, or no messages between CLIs at all. One whose CLI is away may still go. */
  private over(message: InboxMessage): Dropped | null {
    const { kind, from, to } = message;
    if (!this.allowed(message)) return "off";
    if (wantsAnswer(kind) && from && isCli(from) && !from.ptyId && !from.runId) return "unasked";
    if (!to.ptyId) return to.runId ? null : "gone";
    const session = this.core.live.get(to.ptyId);
    if (!session || !isCodingCli(session) || (to.cli !== null && cliIn(session) !== to.cli)) return "gone";
    return this.stopped.has(to.ptyId) || (from?.ptyId && this.stopped.has(from.ptyId)) ? "stopped" : null;
  }

  /** One terminal's turn in a pass. */
  private async serve(ptyId: string, now: number): Promise<void> {
    const { busy: drawing, soon } = this.clock(ptyId, now);
    let busy = drawing;
    /** `why` nothing goes in now, or nothing more: each message's sender hears what its own waits for. */
    const wait = (why: Hold) => {
      const blocked = why === "soon" && this.core.live.get(ptyId)?.status?.state === "blocked";
      for (const entry of this.waitingAt(ptyId)) this.hold(entry, this.needsPerson(entry) ?? (this.fits(entry, busy) ? (blocked ? "prompt" : why) : "busy"));
    };
    const typing = this.typing.get(ptyId);
    if (typing) {
      wait(typing.covered ?? "soon");
      return this.finishTyping(ptyId);
    }
    // Nor while the last one is still looked for: what is wrong with that one may be wrong for the next.
    if (soon || this.sent.some((item) => item.toPty === ptyId)) return wait("soon");
    const free = () => this.waitingAt(ptyId).filter((entry) => !this.needsPerson(entry));
    /** Its turn has to end before one that someone is held up by can go in. A command to the CLI itself is nothing to read: no wait has to end for it. */
    const hurry = () => {
      const urgent = busy && free().find((entry) => this.timing(entry) === "next" && !isCommand(entry.message));
      if (urgent) this.letGo(ptyId, urgent);
    };
    const session = this.core.live.get(ptyId);
    if (!session || !this.together(free(), busy).length) {
      hurry();
      return wait("busy");
    }
    const there = await this.core.refreshShellForeground(ptyId);
    for (const entry of this.waitingAt(ptyId)) {
      const why = this.over(entry.message);
      if (why) this.drop(entry, why);
    }
    if (!this.waitingAt(ptyId).length) return;
    // Which program is in front there couldn't be seen just now.
    if (!there) return wait("soon");
    const way = await this.lookFor(session, busy);
    if ("hold" in way) {
      if (way.hold === "busy") hurry();
      return wait(way.hold);
    }
    // Its screen may stand still while it is in the middle of a turn by its own word: only what is to go in there does.
    busy = way.busy;
    // Read off the line now: some were withdrawn, stopped or read by the CLI itself while it was looked at, or came in.
    const batch = this.together(
      free().filter((entry) => !this.over(entry.message)),
      busy,
    );
    if (!batch.length) return wait("busy");
    const saved = this.commit(batch);
    wait("soon");
    if (!saved) return;
    if (way.draft) await this.leaveDraft(ptyId, batch);
    else if (way.seen && !isCommand(batch[0].message)) await this.typeInto(ptyId, batch, way.seen, busy);
    else await this.sendPlain(ptyId, batch);
  }

  /** Whether a message may go in now, going by its CLI's turn. A command to the CLI itself isn't something to read in the middle of one. */
  private fits(entry: Entry, busy: boolean): boolean {
    return !busy || (this.timing(entry) === "next" && !isCommand(entry.message));
  }

  /**
   * The messages that go in as one, oldest first: as many as fit, those that someone is held up by
   * before the news, which costs no turn of its own then. A person's words go first and alone, and
   * so does a review.
   */
  private together(free: readonly Entry[], busy: boolean): Entry[] {
    const first = free.find((entry) => entry.message.person && this.fits(entry, busy)) ?? free.find((entry) => this.fits(entry, busy));
    if (first && isAlone(first)) return [first];
    if (!first) return [];
    const picked: Entry[] = [];
    let room = TOGETHER_MOST;
    /** Pairs one of whose messages has no room and waits for the next time: what was sent after it does too. */
    const full = new Set<string>();
    for (const entry of this.withinLimit(free.filter((one) => !isAlone(one)))) {
      const pair = pairOf(entry.message);
      const size = sizeOf(entry.message);
      if (full.has(pair)) continue;
      if (picked.length && size > room) {
        full.add(pair);
        continue;
      }
      picked.push(entry);
      room -= size;
    }
    return free.filter((entry) => picked.includes(entry));
  }

  /** Those that no person has to let go, by what each two CLIs have left of their limit: the ones someone is held up by come first. */
  private withinLimit(entries: readonly Entry[]): Entry[] {
    const traded = new Map<string, number>();
    return (["next", "free"] as const)
      .flatMap((timing) => entries.filter((entry) => this.timing(entry) === timing))
      .filter((entry) => {
        const pair = pairOf(entry.message);
        if (this.needsPerson(entry, traded.get(pair))) return false;
        if (entry.message.counts) traded.set(pair, (traded.get(pair) ?? 0) + 1);
        return true;
      });
  }

  /**
   * Out of line, and noted as being typed before it is: a VibeForge that is cut off now finds them
   * like that, and doesn't type them again. False when that can't be noted, so nothing is typed.
   */
  private commit(entries: readonly Entry[]): boolean {
    for (const { message } of entries) this.inbox.move(message, "typing");
    if (!this.inbox.flush() || this.inbox.isFrozen) {
      for (const { message } of entries) this.inbox.move(message, "waiting");
      return false;
    }
    for (const entry of entries) this.takeOut(entry);
    return true;
  }

  /** Whether something can be typed here now, by what the terminal shows. */
  private async lookFor(session: LiveSession, busy: boolean): Promise<{ hold: Hold } | Way> {
    const { host } = this.core.options;
    const { ptyId } = session;
    if (session.status?.state === "blocked") return { hold: "prompt" };
    const kind = this.readable(session);
    let seen: Way["seen"];
    const human = () => {
      const last = this.human.get(ptyId);
      return { unsent: Boolean(last?.unsent), ago: this.nowMs() - (last?.at ?? -Infinity) };
    };
    if (kind) {
      const look = await host.look?.(ptyId).catch(() => null);
      if (!look) return { hold: "soon" };
      if (look.status?.state === "blocked") return { hold: "prompt" };
      seen = { kind, look };
      const box = readInputBox(kind, look);
      if (box.state !== "none") {
        this.boxSeen.add(boxKey(session));
        if (isCompacting(kind, look)) return { hold: "compacting" };
        if (box.state === "draft") return { hold: "typing" };
        if (box.state === "other") return { hold: box.why === "menu" ? "prompt" : "mode" };
        const { unsent, ago } = human();
        if (unsent && ago < TYPING_MS) return { hold: "typing" };
        if (ago < SENDING_MS) return { hold: "soon" };
        // Claude Code and Antigravity go on saying that they work while a command they left running does, also when their turn is over.
        return { seen, busy: busy || (look.status?.state === "working" && !backgroundWork(kind, look)) };
      }
      // Its box was there before and isn't now, or a view of its own names its keys: something has taken its place.
      if (this.boxSeen.has(boxKey(session)) || viewOpen(look)) return { hold: "prompt" };
    }
    // A CLI whose screen VibeForge can't read, or a version of one it doesn't know: only between turns.
    if (busy) return { hold: "busy" };
    if (this.personTyping(ptyId)) return { hold: "typing" };
    const screen = (await host.screen?.(ptyId).catch(() => "")) ?? "";
    const end = this.belowMessages(ptyId, screen);
    const asks = asksPerson(end);
    if (asks && choicesOpen(end)) return { hold: "prompt" };
    if (this.unsentThere(session, screen)) return { hold: "typing" };
    // Perhaps only how its last answer ends. A person sees which, and sends it.
    return { seen, busy, ...(asks ? { draft: true } : {}) };
  }

  /** The kind of CLI here, when it is one whose input box VibeForge reads and the host can look and press. */
  private readable(session: LiveSession): LaunchKind | null {
    const { look, press } = this.core.options.host;
    const engine = look && press ? this.roster.engineOf(session) : null;
    const kind = engine ? launchKind(engine) : null;
    return kind && MID_TURN[kind] ? kind : null;
  }

  /** Whether words nobody has sent are still in a prompt VibeForge can't read: a draft it left there, or what a person typed, seen at the end of the screen. */
  private unsentThere(session: LiveSession, screen: string): boolean {
    const bare = (text: string) => text.replace(/\s+/g, "");
    const end = bare(screen.split("\n").slice(-20).join(""));
    const typed = bare(this.human.get(session.ptyId)?.unsent ?? "").slice(-24);
    if (typed.length >= 3 && end.includes(typed)) return true;
    const draft = this.drafts.get(session.ptyId);
    if (!draft) return false;
    const quietAt = Date.parse(session.quietAt ?? "");
    // The turn it was put there in has ended, which says nothing about it.
    if (draft.midTurn && quietAt > draft.at) Object.assign(draft, { midTurn: false, at: quietAt });
    // It worked since: the draft was sent. Without a screen to look at, that or a person's Enter is all there is to go by.
    const sent = quietAt > draft.at;
    if (!sent && (!screen || end.includes(bare(draft.text).slice(-24)))) return true;
    this.drafts.delete(session.ptyId);
    return false;
  }

  // ---------------------------------------------------------------- typing

  /** A message as the words it arrives with need it. `awaited`: a command of its sender's waits for the answer. */
  wordsOf(message: InboxMessage, awaited = this.answers.held(message.id)): MessageWords {
    return {
      id: message.id,
      kind: message.kind,
      fromLabel: message.from?.label ?? OUTSIDE,
      // The name of one that is gone may be another CLI's by now. An answer finds whoever asked by the question's id.
      fromHandle: message.from?.ptyId || wantsAnswer(message.kind) ? (message.from?.handle ?? null) : null,
      text: message.text,
      savedAt: message.savedAt,
      re: message.re,
      also: message.also,
      instead: message.instead,
      waiting: awaited,
      blanked: message.blanked,
      endOfTurn: message.endOfTurn,
      fromScreen: message.fromScreen,
      onlyNews: message.onlyNews,
      foot: message.foot,
      age: this.nowMs() - message.at,
    };
  }

  /** `draft`: a person has yet to send it, and by then no command waits for its answer. */
  private textOf(entries: readonly Entry[], midTurn: boolean, draft = false): string {
    const [{ message }] = entries;
    return message.whole || message.person ? message.text : batchText(entries.map((entry) => this.wordsOf(entry.message, !draft && isAwaited(entry))), midTurn);
  }

  /** What only this paste has, to find it on the CLI's screen, by its first line, and in its log. */
  private findOf([{ message }]: ReadonlyArray<Pick<Entry, "message">>): { screen: string; log: string } {
    if (!message.whole && !message.person) return { screen: message.id, log: logWords(message) };
    const first = (message.text.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, 60);
    return { screen: first, log: first };
  }

  /** Paste and Enter in one go, for a CLI whose screen VibeForge can't read, and for a command to any. */
  private async sendPlain(ptyId: string, entries: Entry[]): Promise<void> {
    const text = this.textOf(entries, false);
    const began = this.nowMs();
    try {
      await this.core.options.host.send(ptyId, text, true);
    } catch {
      if (!this.core.live.has(ptyId)) return this.allGone(entries);
      // Without word back it may have gone in all the same.
      this.unsure(ptyId, entries, text, began);
      return;
    }
    this.passed(ptyId, entries, began, { text });
    for (const entry of entries) this.went(entry, "sent", { how: "sent", midTurn: false });
  }

  /** Left in the prompt without Enter, for a person to read and send. */
  private async leaveDraft(ptyId: string, entries: Entry[]): Promise<void> {
    const text = this.textOf(entries, false, true);
    try {
      await this.core.options.host.send(ptyId, text, false);
    } catch {
      if (!this.core.live.has(ptyId)) return this.allGone(entries);
    }
    this.lastSent.set(ptyId, this.nowMs());
    this.nowDraft(ptyId, entries, text, this.nowMs(), "prompt");
  }

  /** They are in the prompt now, for a person to send or delete. */
  private nowDraft(ptyId: string, entries: readonly Entry[], text: string, since: number, why: DraftReason): void {
    this.leftUnsent(ptyId, text);
    this.shows(ptyId, text);
    this.watchLog(ptyId, entries, text, since);
    for (const entry of entries) this.went(entry, "draft", { how: "draft", why });
    this.core.emit("live");
  }

  /** They may have gone in, and nothing says so. */
  private unsure(ptyId: string, entries: readonly Entry[], text: string, since: number): void {
    this.watchLog(ptyId, entries, text, since);
    for (const entry of entries) this.went(entry, "unconfirmed", { how: "unconfirmed" });
    this.core.emit("live");
  }

  private allGone(entries: readonly Entry[]): void {
    for (const entry of entries) this.drop(entry, "gone");
  }

  /** Nobody knows whether the CLI will have these. Once it does its log says so, and an answer still gets back. A question's asker is told, and waits no longer; a review goes on when there is one. */
  private watchLog(ptyId: string, entries: readonly Entry[], text: string, since: number): void {
    const shared = isShared(entries);
    for (const entry of entries) this.follow(ptyId, entry, since, { sent: text, shared, logOnly: true, ...(entry.follow.waiter?.id ? { over: true } : {}) });
  }

  /** Paste into a box that was just seen empty, or into a CLI whose box doesn't look like one VibeForge knows. The key follows once the screen shows the paste. */
  private async typeInto(toPty: string, entries: Entry[], { kind, look }: NonNullable<Way["seen"]>, midTurn: boolean): Promise<void> {
    const words = this.textOf(entries, midTurn);
    // A name with @ at the very end opens a list of files, where Enter would pick one.
    const text = /(?:^|\s)[@$]\S*$/.test(words) ? `${words} ` : words;
    const before = timesShown(kind, look, this.findOf(entries).screen);
    this.typing.set(toPty, { toPty, entries, text, kind, midTurn, key: "\r", began: this.nowMs(), before, shown: shownBy(look), drawn: 0, looks: 0, empty: 0, strange: 0 });
    // Without word back it may have gone in all the same: the box shows whether it did.
    await this.core.options.host.send(toPty, text, false).catch(() => undefined);
    await this.finishTyping(toPty);
  }

  /** Presses the key once the box holds what was pasted and nothing has opened over it. What isn't done now is looked at again next pass. */
  private async finishTyping(ptyId: string): Promise<void> {
    const item = this.typing.get(ptyId);
    if (!item) return;
    const { entries, kind } = item;
    const { cli } = entries[0].message.to;
    const { host } = this.core.options;
    for (const most = item.looks ? item.looks + 1 : LOOKS; item.looks < most; ) {
      if (item.looks && item.looks < LOOKS) await pause(LOOK_MS);
      item.looks += 1;
      const look = await host.look?.(ptyId).catch(() => null);
      // Stopped while it was being looked at.
      if (this.typing.get(ptyId) !== item) return;
      const session = this.core.live.get(ptyId);
      if (!session || (cli !== null && cliIn(session) !== cli)) {
        this.typing.delete(ptyId);
        return this.allGone(entries);
      }
      if (!look) continue;
      drawnAnew(item, look);
      const box = this.boxWith(item, session, look);
      // Something opened over the box between the paste and the key, or a compaction began: the message waits there.
      if (box.state === "none" || look.status?.state === "blocked" || isCompacting(kind, look)) {
        item.covered = box.state !== "none" && look.status?.state !== "blocked" ? "compacting" : "prompt";
        // Once the box is back, the CLI has read whatever came before the key that closed this.
        item.drawn = Math.max(item.drawn, READ_BY - 1);
        for (const entry of entries) this.hold(entry, item.covered);
        continue;
      }
      const ours = boxHolds(kind, box, item.text);
      const human = this.human.get(ptyId);
      // A key for what lay over the box isn't one for the box.
      const typedOver = (human?.at ?? 0) >= item.began && !(item.covered && ours);
      if (box.state === "empty") {
        item.empty += 1;
        // They sent it, or deleted it: the CLI's log says which.
        if (typedOver && (!human?.unsent || item.empty >= THEIR_KEY_LOOKS)) return this.pressed(item);
        if (item.empty < LOST_LOOKS) continue;
        // Someone else's Enter can have sent it: from the phone just now, or Viby's to a prompt that lay over it.
        if ((await this.hasArrived(item, session, look)).there) return this.pressed(item);
        if (this.typing.get(ptyId) !== item) return;
        if (item.drawn < READ_BY && this.nowMs() - item.began < ARRIVE_MS) continue;
        return this.putBack(item);
      }
      const before = !ours && wordsBefore(box, item.text);
      const strange = !typedOver && !before && !ours;
      if (strange) {
        item.strange += 1;
        if (item.strange < SURE_LOOKS) continue;
      }
      const theirWords = Boolean(human?.unsent) || (this.touched.get(ptyId) ?? 0) >= item.began - BEFORE_MS;
      // Theirs now. Nor is Enter for a box where it would run the words as a command, or pick from a list,
      // or for one that may hold a message twice, as the first paste came in late.
      if (typedOver || before || box.state === "other" || (strange && (theirWords || entries.some((entry) => entry.lost)))) {
        this.typing.delete(ptyId);
        return this.nowDraft(ptyId, entries, item.text, item.began, "typing");
      }
      const says = look.status?.state === "working";
      item.midTurn = Boolean(session.working) || (says && !backgroundWork(kind, look));
      // Between turns the key for the running one does what Enter does.
      item.key = ((session.working || says) && !this.swapped.has(ptyId) && MID_TURN[kind]?.key) || "\r";
      item.drawn = 0;
      // Without word back it may have been pressed all the same: then the log and the screen say so.
      if (await host.press?.(ptyId, item.key, box.rows).catch(() => true)) return this.pressed(item);
    }
  }

  /** The box after a paste. Where VibeForge never saw one it knows, the pasted words themselves have to be on the screen: a view or a question it doesn't know swallows them, and gets no key. */
  private boxWith({ kind, text }: Typing, session: LiveSession, look: TerminalLook): InputBox {
    const box = readInputBox(kind, look);
    if (box.state !== "none") this.boxSeen.add(boxKey(session));
    const rows = this.boxSeen.has(boxKey(session)) || viewOpen(look) ? null : pastedRows(look, text);
    return rows ? { state: "draft", text, rows } : box;
  }

  /** The box never got the paste and the key was never pressed, so nothing was sent. It is tried once more; after that, or when the paste may be on its way yet, its sender is told. */
  private putBack(item: Typing): void {
    const { toPty, entries, text, began } = item;
    this.typing.delete(toPty);
    // Viby or the person has answered it meanwhile: it isn't put to its CLI any more.
    for (const { message } of entries) if (message.state === "typing" && message.settled) this.inbox.move(message, "withdrawn");
    const left = entries.filter(({ message }) => message.state === "typing");
    const again = left.filter((entry) => !entry.lost && item.drawn >= READ_BY);
    const over = left.filter((entry) => !again.includes(entry));
    if (over.length) this.unsure(toPty, over, text, began);
    for (const entry of again) {
      entry.lost = true;
      this.inbox.move(entry.message, "waiting");
    }
    this.line.unshift(...again);
    for (const entry of again) this.hold(entry, "soon");
  }

  /** The key was pressed: the messages count as sent, and are looked for in the CLI's log and on its screen. */
  private async pressed(item: Typing): Promise<void> {
    const { toPty, entries, text, began, midTurn } = item;
    this.typing.delete(toPty);
    this.passed(toPty, entries, began, { text, midTurn });
    const sent: Sent = { ...item, at: this.nowMs() };
    this.sent.push(sent);
    for (let tries = 0; tries < ARRIVE_LOOKS && this.sent.includes(sent); tries += 1) {
      if (tries) await pause(ARRIVE_LOOK_MS);
      await this.settle(sent);
    }
  }

  /** Whether the CLI has a paste, by its screen or its log. */
  private async hasArrived(
    { entries, kind, began, before }: Typing,
    session: LiveSession,
    look: TerminalLook | null | undefined,
  ): Promise<{ there: boolean; log: Awaited<ReturnType<Delivery["logged"]>> | undefined }> {
    const find = this.findOf(entries);
    if (look && timesShown(kind, look, find.screen) > before) return { there: true, log: undefined };
    const log = await this.logged(session, find.log, began);
    return { there: Boolean(log), log };
  }

  /** Looks once more whether the CLI has them; after a while without a sign they are unconfirmed. */
  private async settle(sent: Sent): Promise<void> {
    const { toPty, entries, kind } = sent;
    const session = this.core.live.get(toPty);
    const look = session ? await this.core.options.host.look?.(toPty).catch(() => null) : null;
    // An answer of its own says so too, wherever its CLI keeps its log. Viby's or the person's doesn't.
    const answered = entries.some(({ message }) => this.inbox.get(message.settled?.by)?.from?.ptyId === toPty);
    const arrived = session && !answered ? await this.hasArrived(sent, session, look) : { there: Boolean(session && answered), log: undefined };
    const there = arrived.there;
    // What its CLI only holds ends with that CLI: noted, so that after a restart its log is asked whether a turn got it.
    const log = session && there ? (arrived.log !== undefined ? arrived.log : await this.logged(session, this.findOf(entries).log, sent.began)) : undefined;
    if (!this.sent.includes(sent)) return;
    if (there) {
      this.sent.splice(this.sent.indexOf(sent), 1);
      // The CLI keeps it until its turn is over, so the other key is the one that sends into the turn.
      const { screen } = this.findOf(entries);
      const waits = look ? waitsForTurnEnd(kind, look, screen) : null;
      if (waits && sent.key === "\r") this.swapped.delete(toPty);
      else if (waits) this.swapped.add(toPty);
      const held = log === "queued" || (log !== "taken" && look && heldOnScreen(kind, look, screen)) ? HELD : undefined;
      for (const entry of entries) this.went(entry, "sent", { how: "sent", midTurn: sent.midTurn && waits === false }, held);
      this.core.emit("live");
      return;
    }
    if (session && this.nowMs() - sent.at < ARRIVE_MS) return;
    this.sent.splice(this.sent.indexOf(sent), 1);
    for (const entry of entries) {
      if (entry.follow.waiter?.id) this.answers.unsure(toPty, entry.follow.waiter.id);
      this.went(entry, "unconfirmed", { how: "unconfirmed" });
    }
    this.core.emit("live");
  }

  /** What its CLI's log says of a message that was on its way in when VibeForge closed. */
  async arrivalOf(message: InboxMessage): Promise<Arrival | null | undefined> {
    const session = message.to.ptyId ? this.core.live.get(message.to.ptyId) : undefined;
    return session && this.logged(session, this.findOf([{ message }]).log, message.wentAt ?? message.at);
  }

  /** What the CLI's own log says of a message with `find` in it that it was given since `since`: null when it isn't there, undefined when there is no log to ask. */
  private async logged(session: LiveSession, find: string, since: number): Promise<Arrival | null | undefined> {
    const engine = this.roster.engineOf(session);
    const kind = engine ? replyLogFor(engine.id, engine.bin) : null;
    const { arrived } = this.core.options.host;
    if (!kind || !arrived || !find) return undefined;
    const runCwd = session.runId ? (this.core.store.getRun(session.runId)?.cwd ?? "") : "";
    const cwd = runCwd || session.programCwd || session.cwd;
    const altCwd = session.programCwd && session.programCwd !== cwd ? session.programCwd : session.cwd !== cwd ? session.cwd : undefined;
    return arrived({ kind, cwd, ...(altCwd ? { altCwd } : {}), since: since - 2000, find }).catch(() => null);
  }

  /**
   * What follows from messages going in: they count, whoever follows that terminal hears of it, and
   * their answers are watched for. `itself`: the CLI read them by its own command, so nothing was typed.
   */
  private passed(toPty: string, entries: readonly Entry[], since: number, { text, midTurn, itself }: { text?: string; midTurn?: boolean; itself?: boolean }): void {
    if (text !== undefined) {
      // Input like any other: a routine waiting on a question hears it was answered. It isn't a
      // person, so the counts stand.
      this.core.paneInput(toPty, `${text}\r`, "cli");
      this.lastSent.set(toPty, this.nowMs());
      this.shows(toPty, text);
    }
    const shared = isShared(entries);
    for (const entry of entries) {
      const { message } = entry;
      if (message.counts) this.counts.set(pairOf(message), this.traded(message) + 1);
      if (message.now) this.introduced.add(pairOf(message));
      this.follow(toPty, entry, since, { sent: text, midTurn: Boolean(midTurn || itself), shared, itself });
    }
    // It reads this once the command it runs has ended.
    const urgent = midTurn && entries.find((entry) => this.timing(entry) === "next");
    if (urgent) this.letGo(toPty, urgent);
    this.core.emit("live");
  }

  /** Waits for a message's answer from here on. Not for one that was replaced or answered as it went in; and a question nobody can be brought an answer to isn't open: its CLI answers it in its own window. */
  private follow(toPty: string, { message, follow }: Entry, since: number, more: Partial<WaitSpec>): void {
    if (message.state === "replaced" || message.settled) return;
    const { from } = message;
    // Its asker isn't back since a restart: it is waited for from then on (see MessageDesk.refresh).
    if (follow.waiter?.id && from && !from.ptyId && from.runId) return;
    // Its words may have changed while it waited.
    const began = follow.waiter?.id ? { began: beganWith(message.text) } : {};
    if (follow.waiter) this.answers.watchAnswer(toPty, { ...follow.waiter, ...began, ...more }, since, from?.ptyId ?? null);
    else if (wantsAnswer(message.kind)) this.inbox.settle(message, "closed");
  }
}

/** Who a message is from when it comes from a terminal VibeForge didn't open. */
export const OUTSIDE = "a terminal outside VibeForge";

/** What the messages between two CLIs are counted under: their terminals, also when the sender's has closed since. */
const pairKeyOf = (from: Party | null, to: Party) => pairKey(from ? (from.ptyId ?? from.was ?? from.runId ?? from.label) : "outside", to.ptyId ?? to.runId ?? "");
const pairOf = ({ from, to }: InboxMessage) => pairKeyOf(from, to);

/** How much of a paste, or of what `vibeforge inbox` prints, a message takes up. */
const sizeOf = ({ savedAt, text }: InboxMessage) => (savedAt ?? text).length;

const replacedBy = (id: string) => `You replaced this message with ${id}.`;

/** Whether these ask their CLI for more than one thing, so that the end of the turn that read them answers none of them for certain. */
const isShared = (entries: readonly Entry[]) => entries.filter(({ message }) => wantsAnswer(message.kind) || (message.kind === "update" && !message.onlyNews)).length > 1;

/** A person's words go in by themselves, and so does a review. */
const isAlone = ({ message }: Entry) => Boolean(message.person || message.whole);

/** Whether a command holds its sender's turn open for the answer to this one. */
const isAwaited = ({ follow: { waiter } }: Entry) => Boolean(waiter && !waiter.over && !waiter.gone?.aborted);

/** A terminal and the CLI in it. */
const boxKey = (session: LiveSession) => `${session.ptyId}|${cliIn(session)}`;

/** A screen as one string, to see whether it was drawn anew. */
const shownBy = ({ rows, cursor, status }: TerminalLook) => JSON.stringify([rows, cursor, status]);

function drawnAnew(item: Typing, look: TerminalLook): void {
  const shown = shownBy(look);
  if (shown !== item.shown) item.drawn += 1;
  item.shown = shown;
}

/** A person's words that are a command to the CLI itself ("/compact", "!ls"): typed in one go, as they would, once the CLI is free. */
const isCommand = (message: InboxMessage) => Boolean(message.person) && /^\s*[/!]/.test(message.text);

/** What is left of typed keys once Backspace, Ctrl+W, Ctrl+U and Ctrl+C have done their work; only the end matters. */
function edited(typed: string): string {
  let left = "";
  for (const key of typed) {
    if (key === "\x7f" || key === "\b") left = left.slice(0, -1);
    else if (key === "\x17") left = left.replace(/\S*\s*$/, "");
    else if (key === "\x15" || key === "\x03") left = "";
    else left += key;
  }
  return left.slice(-200);
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
