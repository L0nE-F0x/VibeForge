import { wantsAnswer, type MessageKind } from "./messages.js";

// The messages between the coding CLIs as VibeForge keeps them: where each one is, what a waiting
// one waits for, and which questions are still open. Pure, so the service, the window and the
// phone read a message the same way.

/**
 * Where a message is. It starts out waiting; the rest is what became of it:
 * - `typing`: it is going into its CLI's prompt this moment. One found like this when VibeForge
 *   starts was cut off halfway, so it becomes unconfirmed and isn't typed again.
 * - `sent`: its CLI has it. `read`: its CLI picked it up with `vibeforge inbox`.
 * - `unconfirmed`: it was typed, and nothing shows that it arrived.
 * - `draft`: it is in that prompt without Enter, so it is a person's to send: one began to type
 *   there as it went in, or its CLI seemed to be asking them something.
 * - `replaced`, `withdrawn`: its sender changed their mind. `dropped`: it can't go in any more.
 */
export const MESSAGE_STATES = ["waiting", "typing", "sent", "read", "unconfirmed", "draft", "replaced", "withdrawn", "dropped"] as const;
export type MessageState = (typeof MESSAGE_STATES)[number];

/** What keeps a waiting message in line. */
export const HOLDS = [
  /** Its CLI is working, and this message or this CLI waits for the turn to end. */
  "busy",
  /** Only for a moment: the CLI is starting, just went quiet, or was just sent something. */
  "soon",
  /** An approval prompt, a question, a menu or a dialog is open there. */
  "prompt",
  /** Somebody's half-written message is in that prompt. */
  "typing",
  /** That prompt is in shell mode, or in one of vim's modes: Enter wouldn't send there. */
  "mode",
  "compacting",
  /** The two CLIs have traded as many messages as Settings allows: a person lets them go on. */
  "limit",
  /** The first message between CLIs in two workspaces: a person sends it. */
  "introduce",
  /** VibeForge closed, and its CLI hasn't been continued yet. */
  "away",
  /** A person's own words that waited through a restart: what they were about may be over, so the person sends them. */
  "restart",
] as const;
export type Hold = (typeof HOLDS)[number];

/** Whether a waiting message waits for a person, not for its CLI. */
export function waitsForPerson(hold: Hold | null | undefined): hold is "limit" | "introduce" | "restart" {
  return hold === "limit" || hold === "introduce" || hold === "restart";
}

/** One end of a message. */
export interface Party {
  /** What it is called, also once it has closed: "Notes (Claude Code)". */
  label: string;
  /** What to type after `vibeforge tell` to write to it. */
  handle: string | null;
  /** Its terminal; null once that has closed, and after a restart until its CLI is continued. */
  ptyId: string | null;
  /** Which CLI in that terminal it is (cliIn in src/core/checkout.ts). */
  cli: string | null;
  /** Its run, to find it again after a restart: the run that continues it leads back here. */
  runId: string | null;
  /** The workspace it was in when the message was sent: it may have closed since. */
  workspaceId?: string | null;
  /** The terminal it was in before it closed: what it sent still counts as from there. */
  was?: string;
  /** Since when (ms) it is away: VibeForge closed, and its session hasn't been continued yet. */
  away?: number;
}

/** An end of a message that nothing can be sent to: VibeForge itself, or a CLI that is gone. */
export function nameOnly(label: string): Party {
  return { label, handle: null, ptyId: null, cli: null, runId: null };
}

/** Viby as one end of a message. Nothing is typed anywhere for it: a question to Viby waits here until it, or the person, answers. */
export const VIBY_PARTY: Readonly<Party> = { label: "Viby", handle: "viby", ptyId: null, cli: "viby", runId: null };

/** The person, who answers a CLI's question through Viby. */
export const PERSON_PARTY: Readonly<Party> = { label: "the person", handle: null, ptyId: null, cli: "person", runId: null };

export function isViby(party: Pick<Party, "cli"> | null): boolean {
  return party?.cli === VIBY_PARTY.cli;
}

export function isPerson(party: Pick<Party, "cli"> | null): boolean {
  return party?.cli === PERSON_PARTY.cli;
}

/** Whether this end is a CLI: it can close, or be away until it is continued. Viby and the person can't. */
export function isCli(party: Pick<Party, "cli">): boolean {
  return !isViby(party) && !isPerson(party);
}

/** Whether two ends of messages are the same: a CLI in one terminal, away and to be continued from the same run, or closed in the same terminal; or both Viby, or the person. */
export function isSame(a: Party | null, b: Party | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (!isCli(a) || !isCli(b)) return a.cli === b.cli;
  if (a.ptyId || b.ptyId) return a.ptyId === b.ptyId;
  if (a.runId || b.runId) return a.runId === b.runId;
  return a.was !== undefined && a.was === b.was;
}

/** How a question was settled. */
export interface Settled {
  /** The message that brought the answer, when one did. */
  by?: string;
  /**
   * `answer`: its CLI answered it. `turn`: the end of the turn that read it went back. The others
   * say why no answer comes: `closed`, one of the two has closed; `stopped`, a person ended the
   * conversation; `withdrawn`, a person took the answer back before it went in.
   */
  how: "answer" | "turn" | "closed" | "stopped" | "withdrawn";
  /** When (ms). */
  at: number;
}

/** A message that is answered: its id, and how it began. */
export interface Asked {
  id: string;
  began?: string | null;
}

export interface InboxMessage {
  id: string;
  kind: MessageKind;
  /** When it was sent, or last edited (ms). */
  at: number;
  /** Null for a terminal outside VibeForge. */
  from: Party | null;
  to: Party;
  text: string;
  /** Where a long text is saved, for its CLI to read. */
  savedAt?: string;
  /** A person's own words, sent through Viby: typed as they are. */
  person?: boolean;
  /** They are for when its CLI is done with the turn it is in, not for its next step. */
  whenFree?: boolean;
  /** Complete as it is, with a first line of its own: VibeForge's own notes and Review with…. */
  whole?: boolean;
  /** VibeForge wrote it in its sender's name: a task's report, or the end of a turn that goes back as an answer. That CLI can't change it or take it back. */
  made?: boolean;
  /** The message it answers, and how that one began; `also` when it answers more than one. */
  re?: Asked;
  also?: Asked[];
  /** One of those was still open: its asker is held up by it, so the two CLIs' limit doesn't keep it back. */
  settles?: boolean;
  /** The message it takes the place of, which had gone in already. */
  instead?: string;
  /** It is the last message of the turn that read the question, not an answer the CLI gave itself. */
  endOfTurn?: boolean;
  /** It was read off the CLI's screen, so it can hold more than the answer. */
  fromScreen?: boolean;
  /** Its sender said that it is only news (`--update`). */
  onlyNews?: boolean;
  /** What VibeForge says under it, when it isn't another CLI's word: Viby's, which is never the person's yes. */
  foot?: string;
  /** Counted against the two CLIs' limit. */
  counts: boolean;
  /** Held by that limit: how many the two had traded by then. It counts on after a restart, when nothing else remembers that. */
  limited?: number;
  /** A person said to send it: past the limit, as the first one between two workspaces, and before the turn ends. */
  now?: boolean;
  /** A secret in it was blanked when it was saved, and this is what came back after a restart. */
  blanked?: boolean;
  state: MessageState;
  /** When it came to be in that state (ms). */
  since: number;
  /** When it was typed in, or its CLI read it (ms). */
  wentAt?: number;
  /** Why it was dropped or taken back, which message replaced it, or what of its way in is still to be looked up after a restart. */
  why?: string;
  /** A question or blocker: how it was settled. Without, it is still open. */
  settled?: Settled;
  /** Its CLI took its answer back then (ms), or that got lost: what that said before isn't an answer to it. */
  reopened?: number;
  /** It was left in its CLI's prompt when VibeForge closed, for a person who may have deleted it. */
  leftIn?: boolean;
  /** A question: its CLI went quiet without an answer, and whoever asked has been told so. */
  quiet?: boolean;
}

/** Whether a message still goes somewhere: it waits, or it is being typed. */
export function inLine(message: Pick<InboxMessage, "state">): boolean {
  return message.state === "waiting" || message.state === "typing";
}

/** Whether a message's CLI may have it, so that an answer can come. */
export function gone(message: Pick<InboxMessage, "state">): boolean {
  return message.state === "sent" || message.state === "read" || message.state === "unconfirmed" || message.state === "draft";
}

/** Whether a message is a question (or a blocker) that has no answer yet, whether or not it has gone in. */
export function isOpen(message: Pick<InboxMessage, "kind" | "state" | "settled">): boolean {
  return wantsAnswer(message.kind) && !message.settled && (inLine(message) || gone(message));
}

/** A message as the window lists it. */
export interface MessageView {
  id: string;
  kind: MessageKind;
  state: MessageState;
  /** What it waits for, while it does. */
  hold: Hold | null;
  /** A person has said to send it: it goes in as soon as that is possible. */
  now?: boolean;
  /** Its sender's name; null for a terminal outside VibeForge. */
  from: string | null;
  to: string;
  /** The terminals, while they are open. */
  fromPty: string | null;
  toPty: string | null;
  person: boolean;
  /** When it was sent (ms). */
  at: number;
  /** The start of it, on one line. */
  began: string;
  /** All it says, for one that waits for a person: they see what they let through. A very long one is cut. */
  text?: string;
  /** Where all of a text that was cut is saved. */
  savedAt?: string;
}
