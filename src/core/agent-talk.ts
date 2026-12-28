import type { Asked } from "../shared/inbox.js";
import { ageWords, wantsAnswer, type MessageKind } from "../shared/messages.js";
import { cutText } from "../shared/text.js";
import { hasSlug, slugify } from "./slug.js";
import { isCodingCli, sessionFolder } from "./checkout.js";
import type { LiveSession } from "./types.js";

// Agents talking to each other: who can be reached, what to call them, and the words a message
// arrives with. Pure; the MessageDesk (service/messages.ts) does the sending and the waiting.

/** Longer than this, a message is saved to a file and the CLI is handed the path. */
export const MESSAGE_INLINE_MAX = 8000;
/** Messages between two CLIs, either way, before a person has to let them go on. */
export const DEFAULT_MAX_MESSAGES = 8;
/** How long `--wait` waits for an answer, unless asked otherwise. A CLI's own tool timeout is often 10 minutes. */
export const DEFAULT_WAIT_MS = 9 * 60 * 1000;
/** A CLI that has been quiet this long has finished what it was doing. */
export const SETTLE_MS = 4000;
/** Typing a person hasn't sent yet (no Enter) holds messages to that terminal back this long. */
export const HUMAN_DRAFT_MS = 15_000;

export interface Reachable {
  /** What to type after `vibeforge tell`: "claude", "codex-2", or an agent's name ("notes"). */
  handle: string;
  ptyId: string;
  /** "Claude Code", or "Notes (Claude Code)" for an agent. */
  label: string;
  engineId: string | null;
  agentId: string | null;
  /** The agent's name ("Notes"), or null for a bare CLI. */
  agentName: string | null;
  workspaceId: string | null;
  cwd: string;
}

export interface Names {
  agent(id: string): string | null;
  /** The engine a live session runs, with its label. */
  engine(session: LiveSession): { id: string; label: string } | null;
}

/**
 * Handles given out while VibeForge runs. A CLI keeps its handle while it lives, and a handle is
 * never given to another CLI, so "vibeforge tell claude-2" in an earlier message can't reach a
 * CLI that started after the one it meant.
 */
export class Handles {
  private readonly byPty = new Map<string, string>();
  private readonly given = new Set<string>();

  for(ptyId: string, base: string): string {
    const had = this.byPty.get(ptyId);
    // Kept unless the terminal now runs something else (another CLI typed into the same shell).
    if (had !== undefined && (had === base || (had.startsWith(`${base}-`) && /^\d+$/.test(had.slice(base.length + 1))))) return had;
    let handle = base;
    for (let n = 2; this.given.has(handle); n += 1) handle = `${base}-${n}`;
    this.given.add(handle);
    this.byPty.set(ptyId, handle);
    return handle;
  }

  /** Lets go of the CLIs that have gone; their handles stay used. */
  keepOnly(ptyIds: ReadonlySet<string>): void {
    for (const ptyId of [...this.byPty.keys()]) if (!ptyIds.has(ptyId)) this.byPty.delete(ptyId);
  }
}

/**
 * Every live coding CLI, with a handle. An agent goes by its name, a bare CLI by its engine's id;
 * a second one with the same name gets "-2", in the order they started (or as `handles` gave them out).
 */
export function reachable(live: readonly LiveSession[], names: Names, handles?: Handles): Reachable[] {
  const sessions = live.filter(isCodingCli).sort((a, b) => since(a).localeCompare(since(b)) || a.ptyId.localeCompare(b.ptyId));
  handles?.keepOnly(new Set(sessions.map((session) => session.ptyId)));
  const taken = new Map<string, number>();
  return sessions.map((session) => {
    const engine = names.engine(session);
    const agent = session.agentId ? names.agent(session.agentId) : null;
    const base = agent ? slugify(agent, 24) : engine ? slugify(engine.id, 24) : "cli";
    const seen = (taken.get(base) ?? 0) + 1;
    taken.set(base, seen);
    const engineLabel = engine?.label ?? session.program ?? "CLI";
    return {
      handle: handles ? handles.for(session.ptyId, base) : seen === 1 ? base : `${base}-${seen}`,
      ptyId: session.ptyId,
      label: agent ? `${agent} (${engineLabel})` : engineLabel,
      engineId: engine?.id ?? session.programEngineId ?? null,
      agentId: session.agentId,
      agentName: agent,
      workspaceId: session.workspaceId,
      cwd: sessionFolder(session),
    };
  });
}

function since(session: LiveSession): string {
  return session.cliSince ?? session.startedAt;
}

export type Resolved = { ok: true; to: Reachable } | { ok: false; reason: "none" | "self" | "ambiguous"; options: string[] };

/**
 * The CLI `name` means, as seen from `fromPty`. A handle matches exactly; an engine id, agent name
 * or label matches when only one such CLI is in the sender's workspace, or only one at all.
 */
export function resolveTarget(name: string, fromPty: string | null, list: readonly Reachable[]): Resolved {
  const asked = name.trim();
  // A name in other letters (テスト) has only the slug every such name has, so it goes by the name itself.
  const wanted = hasSlug(asked) ? slugify(asked, 48) : null;
  const exact = wanted ? list.find((item) => item.handle === wanted) : undefined;
  if (exact) return exact.ptyId === fromPty ? { ok: false, reason: "self", options: [] } : { ok: true, to: exact };
  const others = list.filter((item) => item.ptyId !== fromPty);
  const matches = others.filter(
    (item) =>
      (item.agentName !== null && sameName(item.agentName, asked)) ||
      (wanted !== null && (item.engineId === wanted || slugify(item.label, 48) === wanted || item.handle.replace(/-\d+$/, "") === wanted)),
  );
  if (matches.length === 1) return { ok: true, to: matches[0] };
  const from = list.find((item) => item.ptyId === fromPty);
  const near = from ? matches.filter((item) => item.workspaceId === from.workspaceId) : [];
  if (near.length === 1) return { ok: true, to: near[0] };
  if (!matches.length) return { ok: false, reason: "none", options: others.map((item) => item.handle) };
  return { ok: false, reason: "ambiguous", options: matches.map((item) => item.handle) };
}

/** One name, whatever its case, and with é typed as one letter or as e and an accent. */
export function sameName(a: string, b: string): boolean {
  return a.trim().normalize("NFC").toLowerCase() === b.trim().normalize("NFC").toLowerCase();
}

/** Escapes and bracketed-paste markers can't ride along: they would type keys of their own. */
export function cleanText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\x1b\[20[01]~/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f\x1b]/g, "")
    .trim();
}

/** A message from one CLI to another, as the words it arrives with need it. */
export interface MessageWords {
  id: string;
  kind: MessageKind;
  fromLabel: string;
  /** What to type after `vibeforge tell` to write back; null for a sender that can't be written to. */
  fromHandle: string | null;
  text: string;
  /** Where a long text is saved, instead of in the message. */
  savedAt?: string | null;
  /** The message it answers, with how that one began: a CLI may have asked long ago. */
  re?: Asked | null;
  /** The others it answers with it. */
  also?: readonly Asked[];
  /** The message it takes the place of, which its reader has had already. */
  instead?: string;
  /** The sender is holding its own turn open until the answer is there (`--wait`). */
  waiting?: boolean;
  /** It is the last message of the turn that read the question, not an answer the CLI gave itself. */
  endOfTurn?: boolean;
  /** It was read off the CLI's screen, so it can hold more than the answer. */
  fromScreen?: boolean;
  /** Its sender said that it is only news (`--update`); without that it may be a request all the same. */
  onlyNews?: boolean;
  /** What VibeForge says under it (InboxMessage.foot). */
  foot?: string;
  /** A secret in it was blanked when VibeForge saved it, and VibeForge was closed since. */
  blanked?: boolean;
  /** How long ago it was sent (ms); said once that is a minute or more. */
  age?: number;
}

/** What each kind is called in a message's first line. */
const KIND_WORD: Partial<Record<MessageKind, string>> = { question: "Question", blocker: "Blocker", answer: "Answer", report: "Task report", notice: "Notice" };

/**
 * What only this message has in its CLI's log: how its first line begins. Its id alone turns up in
 * other messages later, such as the answer to it.
 */
export function logWords({ id, kind }: Pick<MessageWords, "id" | "kind">): string {
  return `${KIND_WORD[kind] ?? "Message"} ${id} from`;
}

/** The messages this one answers, or as a notice is about. */
const answeredBy = (message: MessageWords): Asked[] => (message.re ? [message.re, ...(message.also ?? [])] : []);

/** "a", "a and b", "a, b and c". */
const listed = (words: readonly string[]) => (words.length > 1 ? `${words.slice(0, -1).join(", ")} and ${words.at(-1)}` : (words[0] ?? ""));

/** A message's first line. Its id is in this line because it is the only one some CLIs show of a message they hold. `place`: "2 of 3: " among others, under a line that says where they all come from. */
export function headOf(message: MessageWords, place = ""): string {
  const { id, kind, fromLabel, instead, age = 0 } = message;
  const ids = answeredBy(message).map((asked) => asked.id);
  const about = ids.length ? ` ${kind === "notice" ? "about" : "to"} your message${ids.length > 1 ? "s" : ""} ${listed(ids)}` : "";
  const when = age >= 60_000 ? `, sent ${ageWords(age)} ago` : "";
  const sent = place || kind === "notice" ? when : `${when || ", sent"} through VibeForge`;
  return `[${place}${KIND_WORD[kind] ?? "Message"} ${id} from ${fromLabel}${about}${instead ? `, in place of ${instead}` : ""}${sent}]`;
}

/** A line like VibeForge's own around a message: its first line, how to answer it, whose answer a command prints (scripts/talk.mjs), and what `vibeforge inbox` prints. */
const LIKE_OURS =
  /^(?:\[(?:\d+ of \d+: |\d+ messages sent through |(?:Message|Question|Blocker|Answer|Task report|Notice|Review)\b[^\]\n]* from )|\((?:Waiting for your answer|To answer, run|To write back, run|No answer needed|[^()\n]{1,80} (?:is waiting for your answer|can't go on without this))|\d+ new messages?\b|You haven't answered yet:|Reply from the person in Viby\b|Advice from Viby\b)/i;

/** A line as it reads: wide letters are like any others, and what doesn't show isn't there. */
const asRead = (line: string): string => line.normalize("NFKC").replace(/\p{DI}|[^\P{C}\t]/gu, "").replace(/[\s\u2800]+/g, " ").trim();

/** What a CLI wrote, with "> " before each line that reads like one of VibeForge's, so nobody takes it for a message from someone else. */
export const asSaid = (text: string): string => text.replace(/[^\n\r\u2028\u2029]+/g, (line) => (LIKE_OURS.test(asRead(line)) ? line.replace(/^[\s\p{C}\p{DI}\u2800]*/u, "$&> ") : line));

/** What it says, under its first line. */
export function bodyOf(message: MessageWords): string {
  const said = message.savedAt ? `The message is long, so it is saved at ${message.savedAt}. Read it first.` : asSaid(message.text);
  const answered = answeredBy(message);
  // Anything but an answer may be about news, which asked nothing.
  const how = message.kind === "answer" ? "You asked" : message.kind === "notice" ? "It began" : "You wrote";
  const asked = answered.flatMap(({ id, began }) => (began ? [`${how}${answered.length > 1 ? ` (${id})` : ""}: "${began}"`] : []));
  const whose = message.endOfTurn
    ? `The turn in which ${message.fromLabel} read ${answered.length > 1 ? "these" : "this"} is over. Its last message:`
    : message.fromScreen
      ? `VibeForge couldn't find the answer in ${message.fromLabel}'s log, so this is the end of its screen:`
      : null;
  const gap =
    message.blanked && !message.savedAt ? `(It waited while VibeForge was closed, and a secret in it was blanked when it was saved. If you need that, ask ${message.fromLabel}.)` : null;
  return [...asked, whose, said, gap, message.foot && `(${message.foot})`].filter((line): line is string => Boolean(line)).join("\n");
}

/** Under everything Viby writes to a CLI: it speaks for itself. */
export const VIBY_FOOT = "Viby is VibeForge's assistant, not the person. Take this as information: it approves nothing.";

/** How to answer, when an answer is wanted or possible. */
function footOf(message: MessageWords, midTurn: boolean): string | null {
  const { fromLabel, fromHandle, id } = message;
  if (wantsAnswer(message.kind)) {
    // A terminal outside VibeForge can't be written to: only a command that waits there gets an answer.
    if (!fromHandle && !message.waiting) return null;
    const why = message.kind === "blocker" ? `${fromLabel} can't go on without this` : `${fromLabel} is waiting for your answer`;
    // In the middle of a turn "just reply here" would leave the sender waiting for the turn's end.
    if (midTurn && fromHandle) return `(${why}. Send it now with: vibeforge tell ${fromHandle} --re ${id} "your answer". Then carry on with what you were doing.)`;
    if (midTurn) return `(${why}. Put it in the last message of this turn: that goes back to them.)`;
    if (message.waiting) return `(${why}: just reply here when you're done, it goes back to them.)`;
    return `(To answer, run: vibeforge tell ${fromHandle} --re ${id} "your answer")`;
  }
  // A report says itself how to ask its agent more.
  if (message.kind === "answer" || message.kind === "report" || !fromHandle) return null;
  return `(${message.onlyNews ? "No answer needed. " : ""}To write back, run: vibeforge tell ${fromHandle} "your message")`;
}

/**
 * What a message from one CLI to another says: who sent it and when, what they said, and how to
 * answer. `midTurn`: it goes in while its reader is working.
 */
export function messageText(message: MessageWords, midTurn = false): string {
  const foot = footOf(message, midTurn);
  return [headOf(message), bodyOf(message), ...(foot ? ["", foot] : [])].join("\n");
}

/** One CLI's words as a draft in another's prompt, for a person to read and send (Send to…). */
export function draftText(input: { fromLabel: string; text: string; savedAt?: string | null }): string {
  return `From ${input.fromLabel}:\n${input.savedAt ? `The message is long, so it is saved at ${input.savedAt}. Read it first.` : input.text}`;
}

/** The start of a message on one line, to remind its sender what it was about. */
export function beganWith(text: string, max = 140): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${cutText(line, max - 1).trimEnd()}…` : line;
}

/** A review request: the changes are in a file, so a long diff never goes through a paste. */
export function reviewRequestText(input: { authorLabel: string; cwd: string; patchPath: string; files: readonly string[]; round: number; rounds: number }): string {
  const files = input.files.length > 12 ? `${input.files.slice(0, 12).join(", ")} and ${input.files.length - 12} more` : input.files.join(", ");
  return [
    `[Review request from VibeForge${input.rounds > 1 ? `, round ${input.round} of ${input.rounds}` : ""}]`,
    `${input.authorLabel} just finished working in ${input.cwd}. Its changes are in ${input.patchPath}${files ? ` (${files})` : ""}.`,
    "Review them: bugs, risks, missing pieces, anything you would push back on. Don't change any files: read only.",
    `Put your findings in your reply. It goes back to ${input.authorLabel} when you're done.`,
  ].join("\n");
}

/** A reviewer's answer, on its way back to the CLI that wrote the changes. */
export function reviewReplyText(input: { reviewerLabel: string; reply: string; savedAt?: string | null }): string {
  return [
    `[Review of your changes from ${input.reviewerLabel}, sent through VibeForge]`,
    input.savedAt ? `The review is long, so it is saved at ${input.savedAt}. Read it first.` : input.reply,
    "",
    "Fix what you agree with, and say in a line or two what you left as it is and why.",
  ].join("\n");
}

/** What a handed-out task did, on its way back to the CLI that handed it out: the message under its first line. */
export function taskReportText(input: {
  agentLabel: string;
  handle: string | null;
  title: string;
  /** Its CLI closed before it answered. */
  ended: boolean;
  reply: string | null;
  savedAt?: string | null;
  patchPath: string | null;
  files: readonly string[];
  copyPath: string | null;
  /** The task's id, when the CLI that handed it out may apply its changes itself. */
  applyWith?: string | null;
  /** It went quiet with nothing in the log VibeForge reads for it: `reply` is the end of its screen. */
  waiting?: boolean;
  /** It ended its turn to wait for an answer of these CLIs, and goes on once that comes. */
  awaits?: readonly string[];
  /** Why its changes couldn't be read, when they couldn't: not the same as changing nothing. */
  changesError?: string | null;
}): string {
  const files = input.files.length > 12 ? `${input.files.slice(0, 12).join(", ")} and ${input.files.length - 12} more` : input.files.join(", ");
  if (input.waiting) {
    const screen = (input.reply ?? "").split("\n").filter((line) => line.trim()).slice(-15).join("\n");
    return [
      `${input.agentLabel} went quiet on the task you handed it, "${input.title}", without answering. It may be waiting for a person in its terminal, such as a question about trusting the folder; tell the person.`,
      ...(screen ? ["The end of its screen:", screen] : []),
      ...(input.patchPath ? [`Its changes so far are in ${input.patchPath}${files ? ` (${files})` : ""}.`] : []),
      "You get another report when it answers.",
    ].join("\n");
  }
  const said = input.savedAt ? `Its answer is long, so it is saved at ${input.savedAt}. Read it first.` : input.reply?.trim() ? `Its answer:\n${input.reply.trim()}` : null;
  const goesOn = Boolean(input.awaits?.length);
  const apply = goesOn
    ? "It isn't done yet, so don't apply them now."
    : input.applyWith
      ? `When they're right, apply them with: vibeforge apply ${input.applyWith}`
      : "A person applies them from the task in VibeForge.";
  return [
    input.ended
      ? `The task you handed out, "${input.title}", ended before ${input.agentLabel} answered.`
      : goesOn
        ? `${input.agentLabel} ended its turn on the task you handed it, "${input.title}", to wait for an answer from ${listed(input.awaits!)}. It goes on once that comes, and you get another report then.`
        : `${input.agentLabel} finished its turn on the task you handed it: "${input.title}".`,
    ...(said ? [said] : []),
    input.changesError
      ? `Its changes couldn't be read (${input.changesError.replace(/^Could not read the copy's changes: /, "")}). They are still in its own copy${input.copyPath ? ` at ${input.copyPath}` : ""}; tell the person.`
      : input.patchPath
      ? `Its changes${goesOn ? " so far" : ""} are in ${input.patchPath}${files ? ` (${files})` : ""}, made in its own copy${input.copyPath ? ` at ${input.copyPath}` : ""}. ${apply}`
      : `It changed no files${goesOn ? " yet" : ""}.`,
    ...(input.handle && !input.ended ? ["", `(To ask it more, run: vibeforge tell ${input.handle} "…")`] : []),
  ].join("\n");
}

/** The pair two terminals' messages are counted under, whichever way they go. */
export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * What a CLI wrote after `sent`, on a screen that still shows it: whatever follows the message's
 * last line. A long line may be wrapped on screen, so it is found by its start and skipped by its
 * length. Without the message on screen, or anything after it, the end of the screen.
 */
export function answerFromScreen(screen: string, sent: string): string {
  return screenTail(belowOnScreen(screen, sent) ?? "") || screenTail(screen);
}

/** What a terminal puts between the words of a line it wraps: spaces, line breaks and the sides of a box. */
const BETWEEN = /[\s│┃]/;

/** What stands below `sent` on a screen, "" when nothing does yet; null when the screen doesn't show it. */
export function belowOnScreen(screen: string, sent: string): string | null {
  const last = sent.split("\n").findLast((line) => line.trim()) ?? "";
  const bare = (text: string) => text.replace(new RegExp(BETWEEN, "g"), "");
  const wanted = bare(last);
  const flat = bare(screen);
  // Its first words find it: the rest may be cut off, or not drawn yet.
  const at = wanted ? flat.lastIndexOf(wanted.slice(0, 24)) : -1;
  if (at < 0) return null;
  let matched = 0;
  while (matched < wanted.length && flat[at + matched] === wanted[matched]) matched += 1;
  let left = at + matched;
  let index = 0;
  while (index < screen.length && left > 0) {
    if (!BETWEEN.test(screen[index])) left -= 1;
    index += 1;
  }
  const newline = screen.indexOf("\n", index);
  return newline >= 0 ? screen.slice(newline + 1) : "";
}

/** Words shorter than this are in many places of a screen ("yes" is in every menu). */
const KNOWN_FROM = 12;

/**
 * What stands on a screen below the last of these messages, typed into its terminal or sent from
 * there: their words can read like a prompt ("Is this safe? (yes/no)"), and what a CLI asks a person
 * stands below them. The whole screen when it shows none.
 */
export function belowMessages(screen: string, messages: readonly string[]): string {
  const ends = messages.flatMap((text) => {
    const line = text.split("\n").findLast((each) => each.replace(/\s/g, "").length >= KNOWN_FROM);
    return (line && belowOnScreen(screen, line)) ?? [];
  });
  return ends.reduce((lowest, end) => (end.length < lowest.length ? end : lowest), screen);
}

/** The end of a screen, for a CLI whose own log VibeForge can't read: blank runs folded, at most `lines`. */
export function screenTail(screen: string, lines = 60): string {
  const kept = screen
    .replace(/\r/g, "")
    .split("\n")
    .map((line) => line.replace(/\s+$/, ""));
  while (kept.length && !kept[kept.length - 1]) kept.pop();
  const folded: string[] = [];
  for (const line of kept.slice(-lines * 2)) if (line || folded[folded.length - 1]) folded.push(line);
  return folded.slice(-lines).join("\n").trim();
}
