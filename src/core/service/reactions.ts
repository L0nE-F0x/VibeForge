// The person's reactions to Viby's answers, kept in the config folder apart from the conversations
// they were given in, so what Viby learned from them outlasts a deleted one.

import path from "node:path";
import { isReaction, tasteLines, withReaction, type ReactionRecord } from "../../shared/reactions.js";
import { writeJson } from "../fsx.js";
import { readRecords } from "./records.js";

export function reactionsFile(configRoot: string): string {
  return path.join(configRoot, "viby-reactions.json");
}

function isRecord(value: unknown): value is ReactionRecord {
  const item = value as Partial<ReactionRecord> | null;
  const words = (text: unknown) => text === undefined || typeof text === "string";
  return Boolean(
    item &&
      typeof item.turnId === "string" &&
      item.turnId &&
      typeof item.at === "string" &&
      isReaction(item.reaction) &&
      words(item.asked) &&
      words(item.said) &&
      words(item.note) &&
      (item.did === undefined || (Array.isArray(item.did) && item.did.every((kind) => typeof kind === "string"))),
  );
}

/** Newest first. Throws when the file is there but can't be opened. */
export function readReactions(configRoot: string): ReactionRecord[] {
  return readRecords(reactionsFile(configRoot), isRecord).sort((a, b) => b.at.localeCompare(a.at));
}

/** Set this turn's reaction, or (null) take it off. */
export function saveReaction(configRoot: string, turnId: string, next: ReactionRecord | null): void {
  const oldestFirst = readReactions(configRoot).reverse();
  writeJson(reactionsFile(configRoot), withReaction(oldestFirst, turnId, next));
}

/** What a planning turn is told of them. A file that can't be read leaves them out rather than stopping Viby. */
export function readTaste(configRoot: string): string[] {
  try {
    return tasteLines(readReactions(configRoot));
  } catch {
    return [];
  }
}
