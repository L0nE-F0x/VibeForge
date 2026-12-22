import { memoryLineFlags } from "./memory.js";

// Messages between the coding CLIs in VibeForge, and to and from Viby: the kinds there are, when
// each goes in, its id, and how old it is in words. Pure, so the service, the window and the phone
// say the same about one.

/**
 * What a message is for. A question and a blocker want an answer, an answer closes one of those,
 * an update is news. A report is what a handed-out task did, a review is Review with…'s own, and a
 * notice is VibeForge telling a sender that it can't count on a message.
 */
export const MESSAGE_KINDS = ["question", "answer", "blocker", "update", "report", "review", "notice"] as const;
export type MessageKind = (typeof MESSAGE_KINDS)[number];

/** The kinds a CLI may give its own message (`vibeforge tell --ask`, `--blocker`, `--update`). */
export const SENDER_KINDS = ["question", "blocker", "update"] as const satisfies readonly MessageKind[];
export type SenderKind = (typeof SENDER_KINDS)[number];

/** When a message goes in: at the CLI's next step, so also in the middle of a turn, or once it is free. */
export type MessageTiming = "next" | "free";

/** Someone may be held up by a question, a blocker, an answer or the word that none will come, so those go in at the next step. News waits. */
export function timingOf(kind: MessageKind): MessageTiming {
  return kind === "question" || kind === "answer" || kind === "blocker" || kind === "notice" ? "next" : "free";
}

/** Whether a message of this kind stays open until it is answered. */
export function wantsAnswer(kind: MessageKind): boolean {
  return kind === "question" || kind === "blocker";
}

/** "m4f2a91": short enough to type back, and nothing else in a CLI's log looks like it. */
export const MESSAGE_ID = /^m[0-9a-f]{6}$/;

/** A message id as someone typed it ("M4F2A91", "#m4f2a91"), or null when it isn't one. */
export function messageId(typed: string | null | undefined): string | null {
  const id = (typed ?? "").trim().toLowerCase().replace(/^#/, "");
  return MESSAGE_ID.test(id) ? id : null;
}

/** The ids in what someone typed after `--re` ("m4f2a91", "m4f2a91,m0c33d7"), each once; null when anything else is in it. */
export function messageIds(typed: string | null | undefined): string[] | null {
  const ids = (typed ?? "").split(",").map(messageId);
  return ids.every((id) => id !== null) ? [...new Set(ids)] : null;
}

/** Fenced and inline code, and web addresses: a "?" in those asks nothing. */
const NOT_WORDS = /```[\s\S]*?(?:```|$)|`[^`\n]*`|\bhttps?:\/\/\S+/g;
/** A "?" that ends a sentence, in any of the scripts people write in, past closing quotes and brackets. */
const ASKS = /[?？؟](?=["'”’»)\]*_]*(?:\s|$))/u;
/** "- 8080", "2. Postgres", "b) neither". */
const LISTED = /^(?:[-*•–]|\(?(?:\d{1,3}|[a-z])[.)])\s/i;

/**
 * Whether the end of a message asks something, for a sender that didn't say what kind it is. Only
 * its last lines count, and the one its choices are listed under: a question that comes first and
 * is then answered isn't one. It leans towards yes, because a question taken for news would wait
 * for the end of a long turn.
 */
export function asksSomething(text: string): boolean {
  const lines = text
    .replace(NOT_WORDS, " ")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const over = lines.findLast((line) => !LISTED.test(line)) ?? "";
  return [...lines.slice(-6), over].some((line) => ASKS.test(line));
}

/**
 * Whether words touch what only a person may allow: approving, deploying, pushing, a command or a
 * link. Viby doesn't send an answer like that, or one to a question like that, without them.
 */
export function needsPerson(text: string): boolean {
  return memoryLineFlags(text).length > 0 || /\b(?:approv(?:al|e|ed)|permission|deploy|publish|sudo|git push)\b/i.test(text);
}

/** How long ago, in the words a message carries: "just now", "4 minutes", "2 hours", "3 days". */
export function ageWords(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (!(minutes >= 1)) return "just now";
  const say = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  if (minutes < 60) return say(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 >= 30 && hours < 6 ? `${hours}½ hours` : say(hours, "hour");
  return say(Math.floor(hours / 24), "day");
}
