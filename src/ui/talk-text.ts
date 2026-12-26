import type { TalkState } from "../shared/api.js";
import { waitsForPerson, type Hold, type MessageView } from "../shared/inbox.js";
import { UNLIMITED, type MessageLimit } from "../shared/message-limit.js";
import type { Said } from "../shared/waits.js";
import type { Key, Translator } from "./i18n/index.js";

// The words for a terminal's messages: its chip, and the list of those that wait behind it.

/**
 * What the chip says; null when this CLI only has tasks to start. What waits for you comes first
 * and alone: a narrow header cuts off the end. `said` stands beside it (DoingChip): the one it names
 * isn't named again, and nothing is left ("") when an open question is all there is to say.
 */
export function talkText(t: Translator, talk: TalkState, said: Said | null = null): string | null {
  const { review, waiting } = talk;
  const forYou = waiting.filter((message) => waitsForPerson(message.hold));
  if (forYou.length) {
    const text = t.count("talk.forYou", forYou.length);
    return forYou.some((message) => message.hold === "limit") ? `${text} · ${talk.max}/${talk.max}` : text;
  }
  const named = said && "wait" in said ? said.wait.name : null;
  const parts: string[] = [];
  if (review) {
    const step = review.role === "reviewer" ? "talk.reviewing" : review.phase === "author" ? "talk.reviewNext" : review.phase === "reviewer" ? "talk.beingReviewed" : "talk.fixing";
    parts.push(t(step, { name: review.other }));
    if (review.rounds > 1) parts.push(t("talk.round", { round: review.round, rounds: review.rounds }));
  } else if (talk.with.length) {
    const max = talk.max === UNLIMITED ? "∞" : talk.max;
    parts.push(talk.with.join() === named ? `${talk.messages}/${max}` : t("talk.with", { names: talk.with.join(", "), count: talk.messages, max }));
  } else if (talk.reportsTo) {
    parts.push(t("talk.reportsTo", { name: talk.reportsTo }));
  }
  if (waiting.length) parts.push(t.count("talk.queued", waiting.length));
  if (!parts.length && named) return "";
  if (!parts.length && !talk.toStart.length) parts.push(t("talk.answerExpected"));
  return parts.join(" · ") || null;
}

/** Who a waiting message is from, and for whom. */
export function messageRoute(t: Translator, message: MessageView): string {
  return `${message.from ?? t(message.person ? "talk.you" : "talk.outside")} → ${message.to}`;
}

/** Most say what Viby's own messages say while they wait. */
const HOLD_TEXT: Record<Hold, Key> = {
  busy: "core.tellBusy",
  soon: "core.tellSoon",
  prompt: "core.tellPrompt",
  typing: "core.tellTyping",
  mode: "core.tellMode",
  compacting: "core.tellCompacting",
  limit: "talk.hold.limit",
  introduce: "talk.hold.introduce",
  away: "talk.hold.away",
  restart: "talk.hold.restart",
};

/** What a waiting message waits for. One on its way in has no reason of its own any more. `max`: how many messages two CLIs may trade. */
export function messageHold(t: Translator, message: MessageView, max: MessageLimit): string {
  return t(HOLD_TEXT[message.hold ?? "soon"], { name: message.to, max });
}
