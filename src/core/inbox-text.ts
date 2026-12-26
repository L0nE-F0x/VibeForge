import { isCli, type Hold, type InboxMessage } from "../shared/inbox.js";
import { UNLIMITED, type MessageLimit } from "../shared/message-limit.js";
import { ageWords, wantsAnswer, type MessageKind } from "../shared/messages.js";
import { beganWith, bodyOf, headOf, messageText, type MessageWords } from "./agent-talk.js";

// The words of messages that arrive together, and of `vibeforge inbox`. Written for CLIs, so in
// English, like everything VibeForge types into one. Pure; MessageDesk (service/messages.ts) says
// which messages.

/** The command that answers a question. */
const answerWith = ({ id, fromHandle }: MessageWords) => `vibeforge tell ${fromHandle} --re ${id} "your answer"`;
/** Nothing can be sent to a terminal outside VibeForge, but a command that waits there gets the end of the turn. */
const AT_THE_END = "in the last message of this turn: that goes back to them.";

/** How to answer the questions in `messages`: each with a command of its own, or at the end of the turn. */
function answersWanted(messages: readonly MessageWords[], midTurn: boolean): string | null {
  const open = messages.filter((message) => wantsAnswer(message.kind) && (message.fromHandle || message.waiting));
  if (!open.length) return null;
  const [byCommand, atTheEnd] = [open.filter((message) => message.fromHandle), open.filter((message) => !message.fromHandle)];
  const all = `Waiting for your answer: ${open.map((message) => `${message.id} from ${message.fromLabel}`).join(", ")}.`;
  const which = byCommand.length > 1 ? "each one" : atTheEnd.length ? byCommand[0]?.id : "it";
  const lines = [
    byCommand.length ? `${all} Answer ${which} with its own id${midTurn ? " now, then carry on with what you were doing" : ""}:` : `${all} Put your answer ${AT_THE_END}`,
    ...byCommand.map(answerWith),
    ...(byCommand.length && atTheEnd.length ? [`Put your answer to ${atTheEnd.map((message) => message.id).join(" and ")} ${AT_THE_END}`] : []),
  ];
  return `(${lines.join("\n")})`;
}

/** The messages one under the other, each with its place, its age and its sender. */
function listed(messages: readonly MessageWords[]): string[] {
  return messages.flatMap((message, index) => ["", headOf(message, messages.length > 1 ? `${index + 1} of ${messages.length}: ` : ""), bodyOf(message)]);
}

/**
 * What goes into a CLI's prompt when several messages wait for it: all of them at once, oldest
 * first. Their ids are in the first line, because that line is all some CLIs show of a message
 * they hold.
 */
export function batchText(messages: readonly MessageWords[], midTurn: boolean): string {
  if (messages.length === 1) return messageText(messages[0], midTurn);
  const foot = answersWanted(messages, midTurn);
  return [`[${messages.length} messages sent through VibeForge, oldest first: ${messages.map((message) => message.id).join(", ")}]`, ...listed(messages), ...(foot ? ["", foot] : [])].join("\n");
}

/** A question its reader was given and hasn't answered. */
export interface OpenLine {
  words: MessageWords;
  /** False when nothing showed that it arrived: then it is printed whole. */
  sure: boolean;
}

/** What a CLI reads with `vibeforge inbox`. */
export interface InboxLines {
  /** What waited for it, which counts as read from now on. */
  messages: readonly MessageWords[];
  /** How many more wait behind those: too much to print at once. */
  more: number;
  /** What went into its prompt in the turn it is in. A CLI shows its model that once the command that runs has ended. */
  typed: readonly MessageWords[];
  /** What it still owes an answer. */
  open: readonly OpenLine[];
  /** How many more wait for the person. */
  forPerson: number;
}

function openLine({ words, sure }: OpenLine): string {
  const { id, fromLabel, text, age = 0 } = words;
  const began = sure ? `: "${beganWith(text)}"` : `, and nothing shows that it reached you. It says:\n${bodyOf(words)}`;
  return `${id} from ${fromLabel}, ${ago(age)}${began}\n  ${words.fromHandle ? answerWith(words) : `Put your answer ${AT_THE_END}`}`;
}

/** What `vibeforge inbox` prints. */
export function inboxText({ messages, more, typed, open, forPerson }: InboxLines): string {
  const parts: string[] = [];
  if (!messages.length) parts.push("No new messages.");
  else {
    const foot = answersWanted(messages, true);
    parts.push([`${messages.length === 1 ? "1 new message" : `${messages.length} new messages, oldest first`}:`, ...listed(messages), ...(foot ? ["", foot] : [])].join("\n"));
  }
  if (more) parts.push(`${more === 1 ? "1 more waits" : `${more} more wait`} for you. Run vibeforge inbox again.`);
  if (typed.length) {
    parts.push(["Already in your prompt:", ...typed.map((message) => headOf(message)), `If you haven't seen ${typed.length === 1 ? "it, it comes" : "them, they come"} once this command ends.`].join("\n"));
  }
  if (open.length) parts.push(["You haven't answered yet:", ...open.map(openLine)].join("\n"));
  if (forPerson) parts.push(`${forPerson === 1 ? "1 message waits" : `${forPerson} messages wait`} for the person in VibeForge to let ${forPerson === 1 ? "it" : "them"} through.`);
  return parts.join("\n\n");
}

/** What one of this CLI's own messages is called in a list. */
const KIND_NAME: Record<MessageKind, string> = { question: "question", blocker: "blocker", answer: "answer", update: "message", report: "task report", review: "review request", notice: "notice" };

/** Where a waiting message stands, as a clause: "waiting, Codex is working". */
const HOLD_WORDS: Record<Hold, (to: string) => string> = {
  busy: (to) => `waiting until ${to} is free`,
  soon: () => "about to go in",
  prompt: (to) => `waiting: ${to} asks its person something first`,
  typing: (to) => `waiting: there is unsent text in ${to}'s prompt`,
  mode: (to) => `waiting: ${to}'s prompt is in a shell or vim mode`,
  compacting: (to) => `waiting: ${to} is compacting`,
  limit: () => "waiting for the person: you two have reached the message limit",
  introduce: () => "waiting for the person: it is the first one between your two workspaces",
  away: (to) => `waiting until the person continues ${to}`,
  restart: () => "waiting for the person to send it again",
};

/** What `vibeforge tell` says of a message that has to wait. `midTurn`: its CLI is one that is written to while it works. */
export function heldNote(why: Hold, message: { id: string; name: string; urgent: boolean; onlyNews: boolean; max: MessageLimit; midTurn: boolean }): string {
  const { name, max } = message;
  // Held by a limit that is gone since: nothing keeps it now.
  switch (why === "limit" && max === UNLIMITED ? "soon" : why) {
    case "busy": {
      if (!message.midTurn || message.urgent) return `${name} is working, and your message goes in once its turn ends.`;
      return `${name} is working, and an update goes in once its turn ends.${message.onlyNews ? "" : ` If it can't wait that long, send it again with --replace ${message.id} and --ask or --blocker.`}`;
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
      return `You and ${name} have sent each other ${max === 1 ? "a message" : `${max} messages`} without a person stepping in, so this one waits until a person lets you go on.`;
    case "introduce":
      return `${name} works in another workspace and this is your first message to it, so it waits until a person sends it. After that you two can talk freely.`;
    case "away":
      return `VibeForge was closed since ${name} was last here. Your message goes in once a person continues it.`;
    case "restart":
      return "VibeForge was closed since this was written, so it waits until the person sends it again.";
  }
}

/** Why a message went into a prompt without Enter, for the CLI that sent it. */
export function draftNote(why: "prompt" | "typing", name: string): string {
  if (why === "prompt") return `${name} seems to be asking a person something, so this waits in its prompt for a person to press Enter.`;
  return `Someone began to type in ${name}'s prompt as it went in, so it waits there for them to send.`;
}

/** What a CLI hears after it wrote to one whose questions (`ids`) it hasn't answered by that. */
export function stillAsked(name: string, ids: readonly string[]): string {
  if (!ids.length) return "";
  return ids.length === 1
    ? `${name} still has a question open with you (${ids[0]}). To answer it, add --re ${ids[0]}.`
    : `${name} still has ${ids.length} questions open with you (${ids.join(", ")}). To answer one, add --re and its id, or --re ${ids.join(",")} for all of them.`;
}

/** What became of a message, for its sender. */
export function whatBecame(message: InboxMessage, hold: Hold | null): string {
  const to = message.to.label;
  if (message.settled) {
    const { how } = message.settled;
    if (how === "closed") return isCli(message.to) ? `not answered, ${to} closed` : "closed without an answer";
    if (how === "stopped") return "not answered, a person stopped this conversation";
    if (how === "withdrawn") return "not answered, its answer was taken back";
    return how === "turn" ? "answered by the end of its turn" : "answered";
  }
  const open = wantsAnswer(message.kind) ? ", no answer yet" : "";
  switch (message.state) {
    case "waiting":
      return hold ? HOLD_WORDS[hold](to) : "waiting";
    case "typing":
      return hold ? HOLD_WORDS[hold](to) : "going in now";
    case "sent":
      return `sent${open}`;
    case "read":
      return `read${open}`;
    case "unconfirmed":
      return `typed in, but nothing shows that it arrived${open}`;
    case "draft":
      return `left in ${to}'s prompt for its person to send${open}`;
    case "replaced":
      return `replaced${message.why ? ` by ${message.why}` : ""}`;
    case "withdrawn":
      return message.why ? `taken back by ${message.why.startsWith("Viby") ? "Viby" : "a person"}` : "withdrawn";
    case "dropped":
      return `not sent${message.why ? `: ${message.why.replace(/\.$/, "")}` : ""}`;
  }
}

/** What `vibeforge inbox sent` prints: this CLI's own messages, newest first, and what became of each. */
export function sentText(sent: ReadonlyArray<{ message: InboxMessage; hold: Hold | null }>, now: number): string {
  if (!sent.length) return "You haven't sent any messages in the last day.";
  return [
    "What you sent, newest first:",
    ...sent.map(({ message, hold }) => `${message.id}  ${KIND_NAME[message.kind]} to ${message.to.label}, ${ago(now - message.at)}: ${whatBecame(message, hold)}. "${beganWith(message.text, 80)}"`),
    ...(sent.some(({ message }) => message.state === "waiting" && !message.made) ? ['One that still waits can change: vibeforge inbox edit <id> "new text", or vibeforge inbox withdraw <id>'] : []),
  ].join("\n");
}

const ago = (ms: number) => {
  const words = ageWords(ms);
  return words === "just now" ? words : `${words} ago`;
};
