// The person's reactions to what Viby says and does, and what the planner is told of them so its
// next answers fit their taste. Node-free.

import { cutText } from "./text.js";

export const REACTIONS = ["up", "heart", "laugh", "confused", "down"] as const;
export type VibyReaction = (typeof REACTIONS)[number];

export const REACTION_EMOJI: Record<VibyReaction, string> = { up: "👍", heart: "❤️", laugh: "😂", confused: "😕", down: "👎" };

/** Reactions that ask what Viby should do differently. */
export const WANTS_NOTE: readonly VibyReaction[] = ["confused", "down"];

export const MAX_REACTIONS = 200;
export const REACTION_NOTE_LIMIT = 300;
/** What one planning session is told at most: this many reactions, in this many characters. */
const TASTE_COUNT = 24;
const TASTE_CHARS = 4000;

export interface ReactionRecord {
  /** The turn reacted to; one reaction each. */
  turnId: string;
  at: string;
  reaction: VibyReaction;
  /** What the person had asked. */
  asked?: string;
  /** How Viby answered. Left out when the answer was made from something it read. */
  said?: string;
  /** The kinds of steps Viby took. */
  did?: string[];
  /** What the person wants instead, in their own words. */
  note?: string;
  /** Viby had read a screen, a file or a web page for this answer. */
  fromReading?: boolean;
}

export function isReaction(value: unknown): value is VibyReaction {
  return typeof value === "string" && (REACTIONS as readonly string[]).includes(value);
}

const MEANING: Record<VibyReaction, string> = {
  up: "liked",
  heart: "loved",
  laugh: "found funny",
  confused: "didn't follow",
  down: "disliked",
};

/** One line, cut short and quoted, so nothing in it reads as a line of the rules. */
function quoted(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  const cut = cutText(line, max);
  return JSON.stringify(cut.length < line.length ? `${cut}…` : cut);
}

function tasteLine(record: ReactionRecord): string {
  const parts: string[] = [];
  if (record.asked) parts.push(`asked ${quoted(record.asked, 120)}`);
  // Words that came from a page or a file must not stay in the rules, so only their shape is kept.
  if (record.fromReading) parts.push("you answered from something you had read");
  else if (record.said) parts.push(`you said ${quoted(record.said, 160)}`);
  if (record.did?.length) parts.push(`you did: ${record.did.join(", ")}`);
  if (record.note) parts.push(`they want: ${quoted(record.note, REACTION_NOTE_LIMIT)}`);
  return `- ${MEANING[record.reaction]}${parts.length ? `: ${parts.join("; ")}` : ""}`;
}

/**
 * What the planner is told of the person's taste, newest first. Ones with a note come before the
 * rest when there isn't room for all, as they say the most.
 */
export function tasteLines(records: readonly ReactionRecord[]): string[] {
  const newest = [...records].sort((a, b) => b.at.localeCompare(a.at));
  const picked = new Set([...newest.filter((item) => item.note), ...newest.filter((item) => !item.note)].slice(0, TASTE_COUNT));
  const lines: string[] = [];
  let room = TASTE_CHARS;
  for (const record of newest) {
    if (!picked.has(record)) continue;
    const line = tasteLine(record);
    if (line.length > room) break;
    room -= line.length + 1;
    lines.push(line);
  }
  return lines;
}

/** The list with this turn's reaction set, replaced, or (null) taken off; the oldest go past the limit. */
export function withReaction(records: readonly ReactionRecord[], turnId: string, next: ReactionRecord | null): ReactionRecord[] {
  const others = records.filter((item) => item.turnId !== turnId);
  return (next ? [...others, next] : others).slice(-MAX_REACTIONS);
}
