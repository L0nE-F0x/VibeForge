import { randomBytes } from "node:crypto";
import { backgroundWork, boxHolds, isCompacting, MID_TURN, pastedRows, readInputBox, timesShown, viewOpen, waitsForTurnEnd, wordsBefore, type InputBox, type MidTurn } from "../../shared/input-box.js";
import { launchKind, type LaunchKind } from "../../shared/launch-options.js";
import { timingOf, wantsAnswer, type MessageKind, type MessageTiming } from "../../shared/messages.js";
import { asksPerson, choicesOpen } from "../../shared/orchestrator-intel.js";
import type { TerminalLook } from "../../shared/terminal-look.js";
import { belowMessages, HUMAN_DRAFT_MS, logWords, messageText, pairKey, type Asked } from "../agent-talk.js";
import { cliIn, isCodingCli } from "../checkout.js";
import { replyLogFor } from "../replies.js";
import type { LiveSession } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { Answers, WaitSpec } from "./messages-answers.js";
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

/** Why a person has to send a message: the two reached their limit, or they hadn't been introduced. */
type ForPerson = "limit" | "introduce";
/** Why a message is in a prompt without Enter: also as its CLI seemed to ask a person something there, or someone typed as it went in. */
export type DraftReason = ForPerson | "prompt" | "typing";

/** What keeps a message in line for now. */
export type Hold =
  /** Its CLI is working, and this message or this CLI waits for the turn to end. */
  | "busy"
  /** Only for a moment: the CLI is starting, just went quiet, or was just sent something. */
  | "soon"
  /** An approval prompt, a question, a menu or a dialog is open. */
  | "prompt"
  /** Somebody's half-written message is in its prompt. */
  | "typing"
  /** Its prompt is in shell mode, or in one of vim's modes: Enter wouldn't send there. */
  | "mode"
  | "compacting"
  /** A person has to send it, and can't be handed it yet. */
  | ForPerson;

/** What became of a message that left the line. */
export type Went =
  /** The CLI has it; `midTurn` when it was working, so it reads it at its next step. */
  | { how: "sent"; midTurn: boolean }
  /** It is in the CLI's prompt, for a person to press Enter. */
  | { how: "draft"; why: DraftReason }
  /** It was typed, but neither the CLI's log nor its screen shows it. It is never typed again. */
  | { how: "unconfirmed" };

/** A message to put in line (see Delivery.queue). */
export interface Outgoing {
  kind: MessageKind;
  fromPty: string | null;
  toPty: string;
  /** Who it says it is from, and what to type to write back (null when that can't be). */
  fromLabel: string;
  fromHandle: string | null;
  text: string;
  savedAt?: string | null;
  /** Complete as it is: a review or VibeForge's own notice has its own first line. */
  whole?: boolean;
  /** A person's own words, sent through Viby: typed as they are, at the CLI's next step. */
  person?: boolean;
  /** The message it answers, and the others it answers with it. */
  re?: Asked | null;
  also?: readonly Asked[];
  /** One of those was an open question: its asker is held up by it, so the limit doesn't keep it back. */
  settles?: boolean;
  endOfTurn?: boolean;
  fromScreen?: boolean;
  onlyNews?: boolean;
  /** Counted against the two CLIs' limit (a person's words and review steps aren't). */
  counts: boolean;
  /** Which CLI in `toPty` it is for (see cliIn), when that isn't simply the one in front now. */
  cli?: string | null;
  waiter: WaitSpec | null;
  went?: (went: Went) => void;
  /** It stays in line for now, told each time the reason changes. */
  held?: (why: Hold) => void;
  dropped: (why: string) => void;
}

interface Message extends Outgoing {
  id: string;
  /** When it was sent (ms). */
  at: number;
  timing: MessageTiming;
  /** The CLI it is for: another one in that terminal by now isn't sent it. */
  cli: string | null;
  /** The CLI that sent it. */
  fromCli: string | null;
  hold?: Hold;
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
  message: Message;
  text: string;
  kind: LaunchKind;
  /** The CLI is working, so it reads this at its next step. */
  midTurn: boolean;
  /** What sends it: Enter, or the key that puts it into the running turn. */
  key: MidTurn["key"];
  /** When it was pasted (ms), and how many messages with the same first line the screen showed then. */
  began: number;
  before: number;
  /** The screen as it was last seen (see shownBy), and how often it was seen drawn anew since the paste, or later the key. */
  shown: string;
  drawn: number;
  /** A prompt or a menu lay over it. */
  covered?: boolean;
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

const GONE = "That CLI isn't running any more.";
const STOPPED = "A person stopped this conversation.";
const UNASKED = "The CLI that asked has closed.";

/**
 * Delivery: messages wait in line for their terminal. A question, an answer, a blocker or a
 * person's own words go in at the CLI's next step, also in the middle of a turn, where the CLI is
 * one that was seen to take that (MID_TURN); everything else goes in once the CLI is free. What is
 * typed is checked before and after: only into an empty input box, with the key pressed only while
 * the box holds the message, and never typed a second time. Two CLIs trade so many before the next
 * waits in the prompt for a person to press Enter, and Stop holds a terminal until a person types
 * in it.
 */
export class Delivery {
  private readonly line: Message[] = [];
  /** By terminal: one at a time, and nothing else is typed there meanwhile. */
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

  constructor(
    private readonly core: ServiceCore,
    private readonly roster: Roster,
    /** Watches for the answer to a message sent with a waiter. */
    private readonly answers: Answers,
  ) {}

  private nowMs(): number {
    return this.core.now().getTime();
  }

  /** How many messages are in line or on their way in. */
  get queued(): number {
    return this.line.length + this.typing.size + this.sent.length;
  }

  /** Whether any two terminals have traded messages since a person stepped in. */
  get counting(): boolean {
    return this.counts.size > 0;
  }

  /** The messages in line: a saved file one names is kept. */
  texts(): string[] {
    return [...this.line, ...[...this.typing.values(), ...this.sent].map((item) => item.message)].map((message) => message.savedAt ?? message.text);
  }

  /** Messages in line to or from `ptyId`. */
  queuedFor(ptyId: string): number {
    return [...this.line, ...[...this.typing.values()].map((item) => item.message)].filter((message) => message.toPty === ptyId || message.fromPty === ptyId).length;
  }

  /** Who still owes `asker` an answer, by the line: a question of its own is in it, or an answer to one is. Not when a person has to send that first. */
  owing(asker: string): string[] {
    return this.onTheWay().flatMap((message) => {
      if (this.needsPerson(message)) return [];
      if (message.toPty === asker && message.settles) return [message.fromLabel];
      return message.fromPty === asker && message.waiter?.id ? [message.waiter.asked ?? "another CLI"] : [];
    });
  }

  /** Whether something is about to go into this terminal, without a person sending it. */
  comingTo(ptyId: string): boolean {
    return this.onTheWay().some((message) => message.toPty === ptyId && !this.needsPerson(message));
  }

  /** The CLI in this terminal sent a message, whose words are on its screen too: it ran a command with them. */
  shows(ptyId: string, text: string): void {
    this.shown.set(ptyId, [...(this.shown.get(ptyId) ?? []), text].slice(-SHOWN));
  }

  /** The messages in line, and those being typed. */
  private onTheWay(): Message[] {
    return [...this.line, ...[...this.typing.values()].map((item) => item.message)];
  }

  /** Whether words a person sent through Viby still wait to go into this terminal. */
  personWaits(ptyId: string): boolean {
    return this.line.some((message) => message.person && message.toPty === ptyId) || Boolean(this.typing.get(ptyId)?.message.person);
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
    for (const message of [...this.line]) {
      if (message.toPty !== ptyId && message.fromPty !== ptyId) continue;
      this.takeOut(message);
      message.dropped(STOPPED);
    }
    // One that is in a prompt and not sent stays there: it is the person's to send or delete now.
    for (const [toPty, item] of [...this.typing]) {
      if (toPty !== ptyId && item.message.fromPty !== ptyId) continue;
      this.typing.delete(toPty);
      this.leftUnsent(toPty, item.text);
      item.message.dropped(STOPPED);
    }
  }

  /** Pairs of CLIs in different workspaces a person has let talk: their first message went in as a draft and a person sent it. */
  private readonly introduced = new Set<string>();
  /** First messages waiting as drafts, by the terminal they wait in. */
  private readonly introductions = new Map<string, Set<string>>();

  /**
   * Under Ask first, the first message between two CLIs in different workspaces goes in as a draft
   * for a person to send (decision D1, 2026-11-25): a CLI shouldn't start instructing one working
   * on another project without anyone seeing it. Once a person sends one, the two talk freely.
   */
  needsIntroduction(fromPty: string | null, toPty: string): boolean {
    if (!fromPty || this.core.store.readSettings().agentTalk.handOff !== "ask") return false;
    const from = this.core.live.get(fromPty);
    const to = this.core.live.get(toPty);
    // Only two workspaces count: a chat or a terminal outside any workspace isn't another project.
    if (!from?.workspaceId || !to?.workspaceId || from.workspaceId === to.workspaceId) return false;
    return !this.introduced.has(pairKey(fromPty, toPty));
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
    // Sending a first message that waited here introduces the two.
    const waiting = this.introductions.get(ptyId);
    if (waiting && sent) {
      for (const key of waiting) this.introduced.add(key);
      this.introductions.delete(ptyId);
    }
    const lifted = this.stopped.delete(ptyId);
    return this.forget(ptyId) || lifted;
  }

  /** `ptyId`'s counts start again. True when it had any. */
  private forget(ptyId: string): boolean {
    let changed = false;
    for (const key of [...this.counts.keys()]) {
      if (key.split("|").includes(ptyId)) {
        this.counts.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  /** An id no message in line has. */
  newId(): string {
    return `m${randomBytes(3).toString("hex")}`;
  }

  /** Put a message in line for `toPty`, meant for the CLI in front there now. Its id. */
  queue(item: Outgoing, id = this.newId()): string {
    const cliOf = (ptyId: string | null) => {
      const session = ptyId ? this.core.live.get(ptyId) : undefined;
      return session ? cliIn(session) : null;
    };
    this.line.push({ ...item, id, at: this.nowMs(), timing: item.person ? "next" : timingOf(item.kind), cli: item.cli ?? cliOf(item.toPty), fromCli: cliOf(item.fromPty) });
    return id;
  }

  /** The two CLIs or caller have traded as many messages as Settings allows without a person stepping in. */
  atLimit(fromPty: string | null, toPty: string): boolean {
    return (this.counts.get(pairKey(fromPty ?? "outside", toPty)) ?? 0) >= this.core.store.readSettings().agentTalk.maxMessages;
  }

  /** Why a person has to send this message, if one does. */
  private needsPerson(message: Message): ForPerson | null {
    if (!message.counts) return null;
    if (!message.settles && this.atLimit(message.fromPty, message.toPty)) return "limit";
    return this.needsIntroduction(message.fromPty, message.toPty) ? "introduce" : null;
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

  /** Types what can go now: one message for each terminal, the rest wait their turn. */
  async deliver(now: number): Promise<void> {
    for (const message of [...this.line]) {
      const why = this.over(message);
      if (!why) continue;
      this.takeOut(message);
      message.dropped(why);
    }
    // A sender whose time is up stops waiting; its message stays in line, and an answer follows as a message.
    for (const { waiter } of this.onTheWay()) {
      if (!waiter || waiter.over || now < waiter.deadline) continue;
      waiter.over = true;
      waiter.done(null);
    }
    await Promise.all(this.sent.map((item) => this.settle(item)));
    await Promise.all([...new Set([...this.typing.keys(), ...this.line.map((message) => message.toPty)])].map((ptyId) => this.serve(ptyId, now)));
  }

  /** Why a message can't go any more: its CLI is gone, or the terminal runs another one (back at its shell and into a new one), or a Stop. Nor does a question whose asker is gone. */
  private over(message: Message): string | null {
    const session = this.core.live.get(message.toPty);
    if (!session || !isCodingCli(session) || (message.cli !== null && cliIn(session) !== message.cli)) return GONE;
    const from = message.fromPty ? this.core.live.get(message.fromPty) : undefined;
    if (message.fromPty && wantsAnswer(message.kind) && (!from || cliIn(from) !== message.fromCli)) return UNASKED;
    return this.stopped.has(message.toPty) || (message.fromPty && this.stopped.has(message.fromPty)) ? STOPPED : null;
  }

  private takeOut(message: Message): void {
    const at = this.line.indexOf(message);
    if (at >= 0) this.line.splice(at, 1);
  }

  /** Tells a message's sender what keeps it in line, once for each reason. */
  private hold(message: Message, why: Hold): void {
    if (message.hold === why || (why === "soon" && !message.hold && !message.person && this.nowMs() - message.at < SOON_MS)) return;
    message.hold = why;
    message.held?.(why);
  }

  /** `by` wrote to the CLI in this terminal, which holds its turn open by a command of its own that waits for an answer: that ends, so that it can read what they wrote. The answer comes as a message. */
  private letGo(ptyId: string, message: Message): void {
    const by = message.person ? "A person" : message.fromLabel;
    for (const { fromPty, waiter } of this.onTheWay()) {
      if (fromPty !== ptyId || !waiter || waiter.over || waiter.gone?.aborted) continue;
      waiter.over = true;
      waiter.done(null, { by });
    }
    this.answers.letGo(ptyId, by);
  }

  /** One terminal's turn in a pass. */
  private async serve(ptyId: string, now: number): Promise<void> {
    const waiting = () => this.line.filter((message) => message.toPty === ptyId);
    const { busy: drawing, soon } = this.clock(ptyId, now);
    let busy = drawing;
    // A command to the CLI itself isn't something to read in the middle of a turn.
    const fits = (message: Message) => !busy || (message.timing === "next" && !isCommand(message));
    /** `why` nothing goes in now, or nothing more: each message's sender hears what its own waits for. */
    const wait = (why: Hold) => {
      const blocked = why === "soon" && this.core.live.get(ptyId)?.status?.state === "blocked";
      for (const message of waiting()) this.hold(message, (busy || why === "soon" ? this.needsPerson(message) : null) ?? (fits(message) ? (blocked ? "prompt" : why) : "busy"));
    };
    const typing = this.typing.get(ptyId);
    if (typing) {
      wait((typing.covered && typing.message.hold) || "soon");
      return this.finishTyping(ptyId);
    }
    // Nor while the last one is still looked for: what is wrong with that one may be wrong for the next.
    if (soon || this.sent.some((item) => item.message.toPty === ptyId)) return wait("soon");
    const free = waiting().filter((message) => !this.needsPerson(message));
    // A command to the CLI itself is nothing to read: no wait has to end for it.
    const urgent = free.find((message) => message.timing === "next" && !isCommand(message));
    /** Its turn has to end before that can go in. */
    const hurry = () => {
      if (busy && urgent) this.letGo(ptyId, urgent);
    };
    // One for a person to send goes into the prompt once nothing else is to go in there.
    let message = free.find(fits) ?? (busy ? undefined : waiting()[0]);
    const session = this.core.live.get(ptyId);
    if (!message || !session) {
      hurry();
      return wait("busy");
    }
    const there = await this.core.refreshShellForeground(ptyId);
    if (!this.line.includes(message)) return;
    const gone = this.over(message) ?? (there ? null : GONE);
    if (gone) {
      this.takeOut(message);
      message.dropped(gone);
      return;
    }
    const way = await this.lookFor(session, busy);
    if ("hold" in way) {
      if (way.hold === "busy") hurry();
      return wait(way.hold);
    }
    // Its screen stands still, but by its own word it is in the middle of a turn: only what is to go in there does.
    if (way.busy && !busy) {
      busy = true;
      message = free.find((one) => fits(one) && !this.over(one));
      if (!message) return wait("busy");
    }
    if (!this.line.includes(message)) return;
    const draft = this.needsPerson(message);
    this.takeOut(message);
    wait("soon");
    if (draft || way.draft) await this.leaveDraft(message, draft ?? "prompt");
    else if (way.seen && !isCommand(message)) await this.typeInto(message, way.seen, busy);
    else await this.sendPlain(message);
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
    const end = belowMessages(screen, this.shown.get(ptyId) ?? []);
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

  /** `draft`: a person has yet to send it, and by then no command waits for its answer. */
  private wordsOf(message: Message, midTurn: boolean, draft = false): string {
    if (message.whole || message.person) return message.text;
    const waiting = !draft && Boolean(message.waiter && !message.waiter.over && !message.waiter.gone?.aborted);
    return messageText({ ...message, waiting, age: this.nowMs() - message.at }, midTurn);
  }

  /** What only this message has in its first line, to find it on the CLI's screen and in its log. */
  private findOf(message: Message): { screen: string; log: string } {
    if (!message.whole && !message.person) return { screen: message.id, log: logWords(message) };
    const first = (message.text.split("\n").find((line) => line.trim()) ?? "").trim().slice(0, 60);
    return { screen: first, log: first };
  }

  /** Paste and Enter in one go, for a CLI whose screen VibeForge can't read, and for a command to any. */
  private async sendPlain(message: Message): Promise<void> {
    const text = this.wordsOf(message, false);
    const began = this.nowMs();
    try {
      await this.core.options.host.send(message.toPty, text, true);
    } catch {
      if (!this.core.live.has(message.toPty)) return message.dropped(GONE);
      // Without word back it may have gone in all the same.
      this.watchLog(message, text, began);
      message.went?.({ how: "unconfirmed" });
      return;
    }
    this.passed(message, text, began, false);
    message.went?.({ how: "sent", midTurn: false });
  }

  /** Left in the prompt without Enter, for a person to read and send. */
  private async leaveDraft(message: Message, why: DraftReason): Promise<void> {
    const text = this.wordsOf(message, false, true);
    if (this.needsIntroduction(message.fromPty, message.toPty) && message.fromPty) {
      const keys = this.introductions.get(message.toPty) ?? new Set<string>();
      keys.add(pairKey(message.fromPty, message.toPty));
      this.introductions.set(message.toPty, keys);
    }
    try {
      await this.core.options.host.send(message.toPty, text, false);
    } catch {
      if (!this.core.live.has(message.toPty)) return message.dropped(GONE);
    }
    this.lastSent.set(message.toPty, this.nowMs());
    this.nowDraft(message, text, this.nowMs(), why);
    this.core.emit("live");
  }

  /** It is in the prompt now, for a person to send or delete. */
  private nowDraft(message: Message, text: string, since: number, why: DraftReason): void {
    this.leftUnsent(message.toPty, text);
    this.shows(message.toPty, text);
    this.watchLog(message, text, since);
    message.went?.({ how: "draft", why });
  }

  /** Nobody knows whether the CLI will have this message. Once it does its log says so, and an answer still gets back. A question's asker is told, and waits no longer; a review goes on when there is one. */
  private watchLog({ waiter, toPty, fromPty }: Message, text: string, since: number): void {
    if (waiter) this.answers.watchAnswer(toPty, { ...waiter, sent: text, logOnly: true, ...(waiter.id ? { over: true } : {}) }, since, fromPty);
  }

  /** Paste into a box that was just seen empty, or into a CLI whose box doesn't look like one VibeForge knows. The key follows once the screen shows the paste. */
  private async typeInto(message: Message, { kind, look }: NonNullable<Way["seen"]>, midTurn: boolean): Promise<void> {
    const { toPty } = message;
    const words = this.wordsOf(message, midTurn);
    // A name with @ at the very end opens a list of files, where Enter would pick one.
    const text = /(?:^|\s)[@$]\S*$/.test(words) ? `${words} ` : words;
    const before = timesShown(kind, look, this.findOf(message).screen);
    this.typing.set(toPty, { message, text, kind, midTurn, key: "\r", began: this.nowMs(), before, shown: shownBy(look), drawn: 0, looks: 0, empty: 0, strange: 0 });
    // Without word back it may have gone in all the same: the box shows whether it did.
    await this.core.options.host.send(toPty, text, false).catch(() => undefined);
    await this.finishTyping(toPty);
  }

  /** Presses the key once the box holds what was pasted and nothing has opened over it. What isn't done now is looked at again next pass. */
  private async finishTyping(ptyId: string): Promise<void> {
    const item = this.typing.get(ptyId);
    if (!item) return;
    const { message, kind } = item;
    const { host } = this.core.options;
    for (const most = item.looks ? item.looks + 1 : LOOKS; item.looks < most; ) {
      if (item.looks && item.looks < LOOKS) await pause(LOOK_MS);
      item.looks += 1;
      const look = await host.look?.(ptyId).catch(() => null);
      // Stopped while it was being looked at.
      if (this.typing.get(ptyId) !== item) return;
      const session = this.core.live.get(ptyId);
      if (!session || (message.cli !== null && cliIn(session) !== message.cli)) {
        this.typing.delete(ptyId);
        message.dropped(GONE);
        return;
      }
      if (!look) continue;
      drawnAnew(item, look);
      const box = this.boxWith(item, session, look);
      // Something opened over the box between the paste and the key, or a compaction began: the message waits there.
      if (box.state === "none" || look.status?.state === "blocked" || isCompacting(kind, look)) {
        item.covered = true;
        // Once the box is back, the CLI has read whatever came before the key that closed this.
        item.drawn = Math.max(item.drawn, READ_BY - 1);
        this.hold(message, box.state !== "none" && look.status?.state !== "blocked" ? "compacting" : "prompt");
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
        if (await this.hasArrived(item, session, look)) return this.pressed(item);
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
      // or for one that may hold the message twice, as the first paste came in late.
      if (typedOver || before || box.state === "other" || (strange && (theirWords || message.lost))) {
        this.typing.delete(ptyId);
        return this.nowDraft(message, item.text, item.began, "typing");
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
    const { message } = item;
    this.typing.delete(message.toPty);
    if (message.lost || item.drawn < READ_BY) {
      this.watchLog(message, item.text, item.began);
      message.went?.({ how: "unconfirmed" });
      return;
    }
    message.lost = true;
    this.line.unshift(message);
    this.hold(message, "soon");
  }

  /** The key was pressed: the message counts as sent, and is looked for in the CLI's log and on its screen. */
  private async pressed(item: Typing): Promise<void> {
    const { message, text, began, midTurn } = item;
    this.typing.delete(message.toPty);
    this.passed(message, text, began, midTurn);
    const sent: Sent = { ...item, at: this.nowMs() };
    this.sent.push(sent);
    for (let tries = 0; tries < ARRIVE_LOOKS && this.sent.includes(sent); tries += 1) {
      if (tries) await pause(ARRIVE_LOOK_MS);
      await this.settle(sent);
    }
  }

  /** Whether the CLI has a message, by its screen or its log. */
  private async hasArrived({ message, kind, began, before }: Typing, session: LiveSession, look: TerminalLook | null | undefined): Promise<boolean> {
    const find = this.findOf(message);
    return (look ? timesShown(kind, look, find.screen) > before : false) || this.inLog(session, find.log, began);
  }

  /** Looks once more whether the CLI has a message; after a while without a sign it is unconfirmed. */
  private async settle(sent: Sent): Promise<void> {
    const { message, kind } = sent;
    const session = this.core.live.get(message.toPty);
    const look = session ? await this.core.options.host.look?.(message.toPty).catch(() => null) : null;
    const there = session ? await this.hasArrived(sent, session, look) : false;
    if (!this.sent.includes(sent)) return;
    if (there) {
      this.sent.splice(this.sent.indexOf(sent), 1);
      // The CLI keeps it until its turn is over, so the other key is the one that sends into the turn.
      const waits = look ? waitsForTurnEnd(kind, look, this.findOf(message).screen) : null;
      if (waits && sent.key === "\r") this.swapped.delete(message.toPty);
      else if (waits) this.swapped.add(message.toPty);
      message.went?.({ how: "sent", midTurn: sent.midTurn && waits === false });
      this.core.emit("live");
      return;
    }
    if (session && this.nowMs() - sent.at < ARRIVE_MS) return;
    this.sent.splice(this.sent.indexOf(sent), 1);
    if (message.waiter?.id) this.answers.unsure(message.toPty, message.waiter.id);
    message.went?.({ how: "unconfirmed" });
    this.core.emit("live");
  }

  private async inLog(session: LiveSession, find: string, since: number): Promise<boolean> {
    const engine = this.roster.engineOf(session);
    const log = engine ? replyLogFor(engine.id, engine.bin) : null;
    const { arrived } = this.core.options.host;
    if (!log || !arrived || !find) return false;
    const cwd = session.programCwd || (session.runId ? this.core.store.getRun(session.runId)?.cwd : null) || session.cwd;
    return Boolean(await arrived({ kind: log, cwd, since: since - 2000, find }).catch(() => null));
  }

  /** What follows from a message going in: it counts, whoever follows that terminal hears of it, and its answer is watched for. */
  private passed(message: Message, text: string, since: number, midTurn: boolean): void {
    // Input like any other: a routine waiting on a question hears it was answered. It isn't a
    // person, so the counts stand.
    this.core.paneInput(message.toPty, `${text}\r`, "cli");
    this.lastSent.set(message.toPty, this.nowMs());
    this.shows(message.toPty, text);
    if (message.counts) {
      const key = pairKey(message.fromPty ?? "outside", message.toPty);
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    }
    if (message.waiter) this.answers.watchAnswer(message.toPty, { ...message.waiter, sent: text, midTurn }, since, message.fromPty);
    // It reads this once the command it runs has ended.
    if (midTurn && message.timing === "next") this.letGo(message.toPty, message);
    this.core.emit("live");
  }
}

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
const isCommand = (message: Message) => Boolean(message.person) && /^\s*[/!]/.test(message.text);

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
