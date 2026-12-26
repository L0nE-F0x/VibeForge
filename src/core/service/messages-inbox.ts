import fs from "node:fs";
import path from "node:path";
import { gone, inLine, isCli, isOpen, isSame, MESSAGE_STATES, type Asked, type InboxMessage, type MessageState, type Party, type Settled } from "../../shared/inbox.js";
import { MESSAGE_ID, MESSAGE_KINDS } from "../../shared/messages.js";
import { scrubSecrets } from "../../shared/secret-scrub.js";
import { cliIn, isCodingCli } from "../checkout.js";
import type { ServiceCore } from "./core.js";
import { readRecords, writeRecords } from "./records.js";

/** What became of a message can be looked up for this long. */
const KEEP_MS = 24 * 60 * 60 * 1000;
/** What waits for a CLI nobody continues after a restart is given up on after this long. */
const KEEP_AWAY_MS = 7 * 24 * 60 * 60 * 1000;
/** Of the settled ones, only the newest this many stay. */
const KEEP_MOST = 200;
/** Why a message found halfway in after a restart is unconfirmed: its CLI's log may still show it. */
export const CUT_OFF = "VibeForge closed as it went in.";
/** Its CLI had it, and held it for its next step: its log or its screen said so. */
export const HELD = "Its CLI held it for its next step.";

export function inboxFile(dataRoot: string): string {
  return path.join(dataRoot, "inbox.json");
}

/**
 * Inbox: every message between the CLIs, from when it is sent until a day after it is settled, in
 * a plain JSON file in the data folder. It only keeps them; Delivery types them in and Answers
 * waits for what comes back. After a restart the ones still waiting go on waiting for the CLI they
 * were for, which is found by the run that continues its session, and nothing that may have been
 * typed already is typed again.
 */
export class Inbox {
  private messages: InboxMessage[];
  /** Something changed since the file was written. */
  private dirty = false;
  /** The file is there and can't be read, so it isn't written over either: the messages are only in memory. */
  private unreadable = false;
  /** The log has been told that they can't be saved. */
  private warned = false;
  /** VibeForge is closing: what happens to the CLIs from here on isn't news about their messages. */
  private frozen = false;
  /** The live runs the last look for returned CLIs went by. */
  private linkedWith = "";
  /** Memoized scrubbed text/re/also fields per message when secret scrubbing is on. */
  private readonly scrubbedFields = new WeakMap<
    InboxMessage,
    {
      rawText: string;
      rawRe: Asked | undefined;
      rawAlso: Asked[] | undefined;
      fromLabel: string | undefined;
      toLabel: string;
      text: string;
      blanked: boolean;
      re?: Asked;
      also?: Asked[];
    }
  >();

  constructor(private readonly core: ServiceCore) {
    this.messages = this.load();
    this.prune();
  }

  private nowMs(): number {
    return this.core.now().getTime();
  }

  private load(): InboxMessage[] {
    let saved: InboxMessage[] = [];
    try {
      saved = readRecords(inboxFile(this.core.options.dataRoot), isMessage);
    } catch {
      this.unreadable = true;
    }
    // The terminals of last time are gone, and a new one may have the same id.
    const away = ({ was: _was, ...party }: Party): Party => {
      if (!isCli(party)) return party;
      // Since when is kept as well, or every further restart would start its week again.
      if (party.runId && party.away === undefined) this.dirty = true;
      return { ...party, ptyId: null, cli: null, ...(party.runId ? { away: party.away ?? this.nowMs() } : {}) };
    };
    return saved.map((message) => {
      const back: InboxMessage = { ...message, from: message.from && away(message.from), to: away(message.to) };
      // A person's own words wait for them to say so again: see the hold "restart".
      if (back.person) delete back.now;
      // Its CLI only held it, and has closed since: its log says whether a turn got it by then.
      if (back.state === "sent" && back.why === HELD) return { ...back, why: CUT_OFF };
      // Cut off while it went in, or left in a prompt that is gone now: it may have been sent, so it is never typed again.
      if (back.state !== "typing" && back.state !== "draft") return back;
      this.dirty = true;
      return { ...back, ...(back.state === "draft" ? { leftIn: true } : {}), state: "unconfirmed", why: CUT_OFF };
    });
  }

  /**
   * Writes the file when something changed. Always done before a message is typed: false says that
   * the file still has it as waiting, so a restart would type it a second time.
   */
  flush(): boolean {
    if (!this.dirty || this.unreadable) return true;
    if (this.frozen) return false;
    const file = inboxFile(this.core.options.dataRoot);
    try {
      writeRecords(file, this.clean(), isMessage);
      this.dirty = this.warned = false;
      return true;
    } catch (error) {
      if (!this.warned) this.core.options.host.logWarn?.(`The messages between CLIs couldn't be saved: ${error instanceof Error ? error.message : String(error)}`);
      this.warned = true;
    }
    // The disk is full, say. What the file says is out of date, and going by it after a restart
    // would type messages again: better that a restart forgets the ones that wait.
    try {
      fs.rmSync(file, { force: true });
      return true;
    } catch {
      return false;
    }
  }

  /** The messages as they are saved: without secrets, while Settings says so. A review is asked for in the window, which waits for it, so it doesn't outlive a restart. */
  private clean(): InboxMessage[] {
    const scrubbing = Boolean(this.core.store.readSettings().security.secretScrubbing);
    if (!scrubbing) return this.messages.filter((message) => message.kind !== "review");
    const asked = (one: Asked): Asked => (one.began ? { ...one, began: scrubSecrets(one.began) } : one);
    return this.messages.filter((message) => message.kind !== "review").map((message) => {
      let cached = this.scrubbedFields.get(message);
      if (
        !cached ||
        cached.rawText !== message.text ||
        cached.rawRe !== message.re ||
        cached.rawAlso !== message.also ||
        cached.fromLabel !== message.from?.label ||
        cached.toLabel !== message.to.label
      ) {
        const text = scrubSecrets(message.text);
        cached = {
          rawText: message.text,
          rawRe: message.re,
          rawAlso: message.also,
          fromLabel: message.from?.label,
          toLabel: message.to.label,
          text,
          blanked: text !== message.text,
          ...(message.re ? { re: asked(message.re) } : {}),
          ...(message.also ? { also: message.also.map(asked) } : {}),
        };
        this.scrubbedFields.set(message, cached);
      }
      return {
        ...message,
        text: cached.text,
        ...(cached.blanked ? { blanked: true } : {}),
        ...(cached.re ? { re: cached.re } : {}),
        ...(cached.also ? { also: cached.also } : {}),
      };
    });
  }

  /** VibeForge is closing: the messages stay as they are now, for the next start. */
  freeze(): void {
    this.sweep();
    this.flush();
    this.frozen = true;
  }

  get isFrozen(): boolean {
    return this.frozen;
  }

  // ---------------------------------------------------------------- one message

  add(message: Omit<InboxMessage, "state" | "since">, state: MessageState = "waiting"): InboxMessage {
    const added: InboxMessage = { ...message, state, since: this.nowMs() };
    this.messages.push(added);
    this.prune();
    this.dirty = true;
    return added;
  }

  get(id: string | null | undefined): InboxMessage | null {
    return (id && this.messages.find((message) => message.id === id)) || null;
  }

  /** Where a message is now, and why when that needs saying. */
  move(message: InboxMessage, state: MessageState, why?: string): void {
    if (this.frozen) return;
    message.state = state;
    message.since = this.nowMs();
    if (state === "typing" || state === "read") message.wentAt = message.since;
    if (state === "sent") delete message.leftIn;
    if (why) message.why = why;
    else delete message.why;
    this.dirty = true;
  }

  /** New words for one that still waits. It counts as sent now, and keeps its place in line. */
  reword(message: InboxMessage, text: string, savedAt: string | null): void {
    if (this.frozen) return;
    message.text = text;
    message.at = this.nowMs();
    if (savedAt) message.savedAt = savedAt;
    else delete message.savedAt;
    delete message.blanked;
    this.dirty = true;
  }

  /** A question has its answer, or will never get one. The first word on it stands. */
  settle(message: InboxMessage, how: Settled["how"], by?: string): void {
    if (this.frozen || message.settled || !isOpen(message)) return;
    message.settled = { how, at: this.nowMs(), ...(by ? { by } : {}) };
    this.dirty = true;
  }

  /** The answer `by` never went in. What it was to settle is open again, or over for the reason in `how`. Returns those questions. */
  unsettle(by: string, how?: Settled["how"]): InboxMessage[] {
    const theirs = this.frozen ? [] : this.answeredBy(by);
    for (const question of theirs) {
      delete question.settled;
      this.dirty = true;
      if (how) this.settle(question, how);
      else question.reopened = this.nowMs();
    }
    return theirs;
  }

  /** The questions this answer settles. */
  answeredBy(id: string): InboxMessage[] {
    return this.messages.filter((message) => message.settled?.by === id);
  }

  /** The answer `by` goes instead of `old`, which still waits, and settles those of its questions that it is `about`. False when there are none. */
  handOver(old: string, by: string, about: readonly Asked[]): boolean {
    const theirs = this.frozen ? [] : this.answeredBy(old).filter(({ id }) => about.some((asked) => asked.id === id));
    for (const { settled } of theirs) settled!.by = by;
    if (theirs.length) this.dirty = true;
    return theirs.length > 0;
  }

  /** The limit holds it, after `traded` messages between the two; 0 once a person lets them go on. */
  limit(message: InboxMessage, traded: number): void {
    if (this.frozen || (message.limited ?? 0) === traded) return;
    if (traded) message.limited = traded;
    else delete message.limited;
    this.dirty = true;
  }

  /** Whoever asked this knows by now that its CLI went quiet without an answer. */
  toldQuiet(id: string | undefined): void {
    const question = this.get(id);
    if (this.frozen || !question || question.quiet) return;
    question.quiet = true;
    this.dirty = true;
  }

  /** A person says to send it. */
  sendNow(message: InboxMessage): void {
    if (this.frozen) return;
    message.now = true;
    this.dirty = true;
  }

  // ---------------------------------------------------------------- lists, oldest first

  /** All that are still to go into a terminal that is open. */
  line(): InboxMessage[] {
    return this.messages.filter((message) => inLine(message) && message.to.ptyId);
  }

  /** The ones waiting to go into this terminal. */
  waitingFor(ptyId: string): InboxMessage[] {
    return this.messages.filter((message) => message.state === "waiting" && message.to.ptyId === ptyId);
  }

  /** Whether a person has sent a message from one of these two to the other, also before a restart. */
  haveMet(a: Party | null, b: Party | null): boolean {
    const between = ({ from, to }: InboxMessage) => (isSame(from, a) && isSame(to, b)) || (isSame(from, b) && isSame(to, a));
    return this.messages.some((message) => message.now && gone(message) && between(message));
  }

  /** The questions this terminal's CLI has been given and hasn't answered. Not one that was left in its prompt, for a person who may have deleted it. */
  askedOf(ptyId: string): InboxMessage[] {
    return this.messages.filter((message) => message.to.ptyId === ptyId && gone(message) && message.state !== "draft" && !message.leftIn && isOpen(message));
  }

  /** Everything this terminal's CLI has sent. */
  sentBy(ptyId: string): InboxMessage[] {
    return this.messages.filter((message) => message.from?.ptyId === ptyId);
  }

  all(): readonly InboxMessage[] {
    return this.messages;
  }

  // ---------------------------------------------------------------- after a restart

  /**
   * Finds the CLIs of messages from before a restart again, once their sessions are continued: the
   * run that continues one leads back to the run the message names. `name` says what it is called
   * now. True when one was found.
   */
  link(name: (ptyId: string) => { label: string; handle: string } | null): boolean {
    if (this.frozen) return false;
    const away = this.messages
      .flatMap((message) => [message.to, ...(message.from ? [message.from] : [])])
      .filter((party) => !party.ptyId && party.runId);
    if (!away.length) return false;
    const live = [...this.core.live.values()].filter((session) => session.runId && isCodingCli(session));
    // Nobody new since the last look.
    const key = live.map((session) => session.runId).join(" ");
    if (key === this.linkedWith) return false;
    this.linkedWith = key;
    let found = false;
    for (const session of live) {
      const chain = this.core.sessionRuns(session.runId);
      for (const party of away) {
        if (party.ptyId || !party.runId || !chain.includes(party.runId)) continue;
        Object.assign(party, { ptyId: session.ptyId, cli: cliIn(session), runId: session.runId }, name(session.ptyId) ?? {});
        delete party.away;
        found = this.dirty = true;
      }
    }
    return found;
  }

  /** The runs that VibeForge's close cut off and a person has let go: whoever still names one isn't coming back. */
  letGo(runIds: readonly string[]): void {
    if (this.frozen) return;
    for (const party of this.messages.flatMap((message) => [message.to, ...(message.from ? [message.from] : [])])) {
      if (party.ptyId || !party.runId || !runIds.includes(party.runId)) continue;
      party.runId = null;
      this.dirty = true;
    }
  }

  /** Open questions that their CLI has and that nothing can come of any more: that CLI is gone for good, or the one that asked is, as is a command outside VibeForge once it has stopped waiting. */
  orphans(): InboxMessage[] {
    const over = (party: Party | null) => !party || (isCli(party) && !party.ptyId && !party.runId);
    return this.messages.filter((message) => gone(message) && isOpen(message) && (over(message.to) || over(message.from)));
  }

  /** A CLI that has closed keeps its name in its messages, and nothing goes there any more: neither to its terminal nor to one that continues its run. */
  sweep(): void {
    if (this.frozen) return;
    for (const message of this.messages) {
      for (const party of [message.from, message.to]) {
        if (!party?.ptyId) continue;
        const session = this.core.live.get(party.ptyId);
        if (session && (party.cli === null || cliIn(session) === party.cli)) {
          // A CLI typed into a shell gets its run a moment after it starts.
          if (!party.runId && session.runId) {
            party.runId = session.runId;
            this.dirty = true;
          }
          // Once its turn is over, a CLI has read what it held. One that is quiet at a question of its own still holds it.
          if (party === message.to && message.why === HELD && !session.working && session.status?.state !== "blocked" && Date.parse(session.quietAt ?? "") > (message.wentAt ?? 0)) {
            delete message.why;
            this.dirty = true;
          }
          continue;
        }
        party.was = party.ptyId;
        party.ptyId = party.runId = null;
        this.dirty = true;
      }
    }
  }

  /** A CLI nobody has continued in a week isn't coming back: what waits for it can't go in any more, and whoever asked it something is told. */
  giveUp(): void {
    if (this.frozen) return;
    const now = this.nowMs();
    for (const message of this.messages) {
      if (!goesOn(message)) continue;
      // With both away, only the one it is for: the other one hears of it if it does come back.
      const party = message.to.ptyId || !isCli(message.to) ? message.from : message.to;
      // Not before a message has waited that long itself: what the asker is told of it is written only now.
      if (!party?.runId || party.ptyId || now - Math.max(party.away ?? 0, message.since) < KEEP_AWAY_MS) continue;
      party.runId = null;
      this.dirty = true;
    }
  }

  /** Lets go of the ones that were settled a day ago. A question stays for as long as its answer can still be taken back or get lost: it is open again then. */
  prune(): void {
    if (this.frozen) return;
    const now = this.nowMs();
    // What one that still goes on is about stays too: a question is open again if its answer never goes in, say.
    const on = this.messages.filter(goesOn);
    const going = new Set(on.flatMap(({ id, re, also }) => [id, ...(re ? [re.id] : []), ...(also ?? []).map(({ id }) => id)]));
    const over = ({ id, settled }: InboxMessage) => !going.has(id) && !going.has(settled?.by ?? "");
    const since = (message: InboxMessage) => Math.max(message.since, message.settled?.at ?? 0);
    let kept = this.messages.filter((message) => !over(message) || now - since(message) < KEEP_MS);
    const settled = kept.filter(over).sort((a, b) => since(a) - since(b));
    if (settled.length > KEEP_MOST) {
      const old = new Set(settled.slice(0, settled.length - KEEP_MOST));
      kept = kept.filter((message) => !old.has(message));
    }
    if (kept.length === this.messages.length) return;
    this.messages = kept;
    this.dirty = true;
  }
}

/** Whether something is still to come of a message: it is in line, open, or to be looked up in the log of its CLI, which can still come back. */
const goesOn = (message: InboxMessage) => inLine(message) || isOpen(message) || (message.why === CUT_OFF && Boolean(message.to.ptyId || message.to.runId));

const isText = (value: unknown): value is string => typeof value === "string";
const isTime = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function isParty(value: unknown): value is Party {
  const party = value as Partial<Party> | null;
  return Boolean(party && isText(party.label) && (party.handle === null || isText(party.handle)) && (party.runId === null || isText(party.runId)) && (party.away === undefined || isTime(party.away)));
}

function isAsked(value: unknown): value is Asked {
  const asked = value as Partial<Asked> | null;
  return Boolean(asked && isText(asked.id) && (asked.began === undefined || asked.began === null || isText(asked.began)));
}

/** A person may have edited the file, and an older version may have written it. */
function isMessage(value: unknown): value is InboxMessage {
  const message = value as Partial<InboxMessage> | null;
  return Boolean(
    message &&
      isText(message.id) &&
      MESSAGE_ID.test(message.id) &&
      MESSAGE_KINDS.includes(message.kind!) &&
      MESSAGE_STATES.includes(message.state!) &&
      isTime(message.at) &&
      isTime(message.since) &&
      (message.wentAt === undefined || isTime(message.wentAt)) &&
      (message.limited === undefined || isTime(message.limited)) &&
      (message.reopened === undefined || isTime(message.reopened)) &&
      isText(message.text) &&
      typeof message.counts === "boolean" &&
      (message.from === null || isParty(message.from)) &&
      isParty(message.to) &&
      (message.re === undefined || isAsked(message.re)) &&
      (message.also === undefined || (Array.isArray(message.also) && message.also.every(isAsked))),
  );
}
