import { holds, rowsOf, sentIn, type LogInput, type LogRow, type ReplyLog } from "./replies.js";

// Whether a message typed into a CLI got there, by that CLI's own log. Only the person's side of a
// log counts: the log of the CLI that sent the message has the same words in it, in the output of
// the command it sent it with.

/** "taken": a turn has the message. "queued": the CLI holds it for its next step or its next turn. */
export type Arrival = "taken" | "queued";

/** Claude Code writes a message's time down more than once, some a little before the others. */
const SLACK_MS = 1000;

/** A row of Claude Code's queue, with where it leaves the message: held, taken by the running turn, or null when it went back to the person. */
function queueRow(row: LogRow): { at: number; text: string; now: Arrival | null } | null {
  // What background work reports waits in the same queue.
  if (row.type !== "queue-operation" || typeof row.content !== "string" || /^\s*<task-notification/.test(row.content)) return null;
  const now = row.reason === "absorbed_mid_turn" ? "taken" : /^(?:remove|popAll)$/.test(String(row.operation)) ? null : "queued";
  return { at: Date.parse(String(row.timestamp)), text: row.content, now };
}

/** Where the message holding `find` is in this log, among what was sent at or after `since`; null when it isn't there. */
export function arrivalIn(kind: ReplyLog, log: LogInput, find: string, since: number): Arrival | null {
  let now: Arrival | null = null;
  for (const row of rowsOf(log)) {
    const queue = queueRow(row);
    const sent = queue ?? sentIn(kind, row);
    // Grok Build's messages have no time: there the words alone have to do.
    if (!sent || sent.at < since - SLACK_MS || !holds(sent.text, find)) continue;
    now = queue ? queue.now : "taken";
    if (now === "taken") return now;
  }
  return now;
}

/** Whether `arrivalIn` goes by a row; the rest of a log can be let go. */
export const showsArrival = (kind: ReplyLog, row: LogRow): boolean => Boolean(queueRow(row) ?? sentIn(kind, row));
