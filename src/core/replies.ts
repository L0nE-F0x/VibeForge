import os from "node:os";
import path from "node:path";
import { resolveCodexHomeSync } from "./codex-effort.js";

// Reading a CLI's own session log, and turning Markdown into spoken words for Viby.
// A CLI's own session log says it better than its screen does: Claude Code keeps one JSONL file
// per session under ~/.claude/projects, Codex under ~/.codex/sessions, Grok Build under
// ~/.grok/sessions, Kimi Code under ~/.kimi-code/sessions and Antigravity one per conversation
// under ~/.gemini/antigravity-cli/brain. Pure; electron/replies.ts watches the files.

export interface Turn {
  /** A prompt was sent after the time asked about. */
  prompted: boolean;
  /** The prompt mentions the words that were dictated. */
  matched: boolean;
  /** The agent's final words for that turn, once it has finished; null while it works, and when it was stopped. */
  reply: string | null;
}

const NO_TURN: Turn = { prompted: false, matched: false, reply: null };

/** One parsed line of a CLI's session log. */
export type LogRow = Record<string, unknown>;

/** A log as text, or as rows a caller already parsed (a watcher keeps them as the log grows). */
export type LogInput = string | readonly LogRow[];

export const rowsOf = (log: LogInput): readonly LogRow[] => (typeof log === "string" ? parseLines(log) : log);

/** A log's lines as rows; a line that isn't a JSON object (one still being written) is left out. */
export function logRows(text: string): LogRow[] {
  return parseLines(text);
}

function parseLines(text: string): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as unknown;
      if (row && typeof row === "object") rows.push(row as Record<string, unknown>);
    } catch {
      /* a line still being written */
    }
  }
  return rows;
}

function time(row: Record<string, unknown>): number {
  return typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
}

/** When a row of any of these logs was written; NaN for one that doesn't say. */
export function rowTime(row: LogRow): number {
  const at = row.timestamp ?? row.created_at ?? row.time ?? row.ts;
  return typeof at === "number" ? at : Date.parse(String(at));
}

/** Lower case letters and digits only, so "Fix the build!" matches "fix the build". */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** Pre-normalized prefix of `words` for repeated `mentions` checks. */
function mentionNeedle(words: string): string {
  return squash(words).split(" ").slice(0, 8).join(" ");
}

/** True when `prompt` contains the start of the dictated words (the person may have added to them). */
export function mentions(prompt: string, words: string): boolean {
  const said = mentionNeedle(words);
  return Boolean(said) && squash(prompt).includes(said);
}

/** True when `text` holds all of `words`, whatever the case and the signs between them; words that are only signs ("?") as they are. */
export function holds(text: string, words: string): boolean {
  const said = squash(words);
  return said ? squash(text).includes(said) : Boolean(words.trim()) && text.includes(words.trim());
}

// ------------------------------------------------------------------ turns

/** A message a CLI was sent, and when. */
export interface Sent {
  at: number;
  text: string;
}

/** One turn of a CLI that takes messages in the middle of one: Claude Code, Codex and Antigravity. */
interface LogTurn {
  /** When its first row was written. */
  began: number;
  /** The message that opened it, then those it took on its way. None when the CLI began it by itself, or before the rows that were read. */
  took: Sent[];
  /** What the CLI wrote in it so far, with the message each piece is from. */
  said: Array<{ id?: unknown; text: string }>;
  /** Its last message, "" when it ended without words; null while it works, and for good when it was stopped. */
  reply: string | null;
}

function begin(turns: LogTurn[], began: number): LogTurn {
  const turn: LogTurn = { began, took: [], said: [], reply: null };
  turns.push(turn);
  return turn;
}

/**
 * The turn that took the first message sent at or after `since` that mentions `words`, whether the
 * message opened that turn or came in on its way; without words, or when none mentions them, the
 * turn of the first message sent since.
 */
function turnOf(turns: readonly LogTurn[], since: number, words: string): Turn {
  const sent = turns.flatMap(({ took, reply }) => took.filter(({ at }) => at >= since).map(({ text }) => ({ text, reply })));
  const needle = words ? mentionNeedle(words) : "";
  const hit = needle ? sent.find(({ text }) => squash(text).includes(needle)) : undefined;
  const found = hit ?? sent[0];
  return found ? { prompted: true, matched: Boolean(hit), reply: found.reply } : NO_TURN;
}

/** The newest answer, first one to a message that mentions `words`, in the `back` newest turns that were sent something and those the CLI began by itself since. */
function newestReply(turns: readonly LogTurn[], words: string, back: number): string | null {
  const newest = [...turns].reverse();
  const sent = newest.filter(({ took }) => took.length);
  const needle = words ? mentionNeedle(words) : "";
  const hit = needle ? sent.slice(0, 4).find(({ took, reply }) => reply?.trim() && took.some(({ text }) => squash(text).includes(needle))) : undefined;
  if (hit?.reply) return hit.reply.trim();
  // The newest turn may still be going; then the one before it is the latest answer.
  const last = sent[back - 1];
  const found = newest.slice(0, last ? newest.indexOf(last) + 1 : undefined).find(({ reply }) => reply?.trim());
  return found?.reply?.trim() ?? null;
}

// ------------------------------------------------------------------ Claude Code

/** Claude Code's config directories from CLAUDE_CONFIG_DIR, defaulting to `~/.claude`. */
export function claudeConfigRoots(home: string): string[] {
  const raw = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (!raw) return [path.join(home, ".claude")];
  const dirs = raw.split(",").map((dir) => dir.trim()).filter(Boolean);
  return dirs.length ? dirs : [path.join(home, ".claude")];
}

/** Claude Code's folder for a working directory: every character but letters and digits becomes "-". */
export function claudeProjectDir(home: string, cwd: string): string {
  return path.join(claudeConfigRoots(home)[0], "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
}

/** The text of a row from the person's side, "" when it has none. */
function claudeSideText(row: LogRow): string {
  // A message taken in the middle of a turn has no user row: it is attached to that turn.
  if (row.type === "attachment") {
    const taken = row.attachment as { type?: unknown; prompt?: unknown } | undefined;
    return taken?.type === "queued_command" ? plainText(taken.prompt) : "";
  }
  if (row.type !== "user") return "";
  const content = (row.message as { content?: unknown } | undefined)?.content;
  if (typeof content === "string") return content;
  // Tool results come back as user rows too; only typed text is a prompt.
  if (!Array.isArray(content) || content.some((block) => (block as { type?: unknown })?.type === "tool_result")) return "";
  return content
    .filter((block) => (block as { type?: unknown })?.type === "text")
    .map((block) => String((block as { text?: unknown }).text ?? ""))
    .join("\n");
}

function claudePromptText(row: LogRow): string | null {
  // The summary after a compaction quotes earlier messages, but nobody sent it.
  if (row.isMeta === true || row.isSidechain === true || row.isCompactSummary === true) return null;
  const text = claudeSideText(row);
  // Slash commands and their output are recorded as tagged user rows, and so is what background work reports.
  if (!text.trim() || /^\s*<(command-|local-command|bash-|system-reminder|task-notification)/.test(text) || CLAUDE_STOPPED.test(text)) return null;
  return text;
}

/** What Claude Code writes when a person stops a turn. */
const CLAUDE_STOPPED = /^\s*\[Request interrupted by user/;

/** A row that ends the running turn without words: it was stopped, or it is over, or Claude Code begins one by itself. */
function claudeEnds(row: LogRow): boolean {
  if (row.type === "system") return row.subtype === "turn_duration";
  const text = claudeSideText(row);
  return CLAUDE_STOPPED.test(text) || (row.type === "user" && /^\s*<task-notification/.test(text));
}

function textBlocks(row: Record<string, unknown>): string[] {
  const content = (row.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => (block as { type?: unknown })?.type === "text")
    .map((block) => String((block as { text?: unknown }).text ?? ""))
    .filter((text) => text.trim());
}

/** Messages that had to wait go out together, each in a prompt row of its own, written this close to one another. */
const TOGETHER_MS = 1000;

/**
 * The turns in a Claude Code session log. A prompt row begins one, except right behind another. It
 * has ended when an assistant row stops with "end_turn"; its reply is that message's text (its
 * blocks are written one row each), else the last text of the turn.
 */
function claudeTurns(log: LogInput): LogTurn[] {
  const turns: LogTurn[] = [];
  let open: LogTurn | null = null;
  let answer: unknown;
  for (const row of rowsOf(log)) {
    if (row.isSidechain === true) continue;
    const text = claudePromptText(row);
    if (text !== null) {
      const at = time(row);
      const before: number = open?.took.at(-1)?.at ?? Number.NaN;
      if (!open || open.reply !== null || (row.type === "user" && !(at - before <= TOGETHER_MS))) open = begin(turns, at);
      open.took.push({ at, text });
    } else if (claudeEnds(row)) {
      open = null;
    } else if (row.type === "assistant") {
      const message = row.message as { stop_reason?: unknown; id?: unknown } | undefined;
      // Another message after the answer, with no prompt in between, is a turn of Claude Code's own.
      if (!open || (open.reply !== null && message?.id !== answer)) open = begin(turns, time(row));
      const words = textBlocks(row).join("\n\n");
      if (words) open.said.push({ id: message?.id, text: words });
      if (message?.stop_reason !== "end_turn") continue;
      answer = message.id;
      const last = open.said.filter(({ id }) => id === answer).map((part) => part.text);
      open.reply = (last.join("\n\n") || (open.said.at(-1)?.text ?? "")).trim();
    }
  }
  return turns;
}

/** The turn that took the first prompt at or after `since` in a Claude Code session log (see turnOf). */
export function claudeTurn(log: LogInput, since: number, words = ""): Turn {
  return turnOf(claudeTurns(log), since, words);
}

/** The working directory a Claude Code log was written in, from its first rows. */
export function claudeLogCwd(head: string): string | null {
  for (const row of parseLines(head)) if (typeof row.cwd === "string") return row.cwd;
  return null;
}

// ------------------------------------------------------------------ Codex

/** Codex's day folder for a date: `$CODEX_HOME/sessions/YYYY/MM/DD`, Omarchy's active Codex home, or `~/.codex/sessions/YYYY/MM/DD`. */
export function codexDayDir(home: string, date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const root =
    process.env.CODEX_HOME?.trim() ||
    (path.resolve(home) === path.resolve(os.homedir()) ? resolveCodexHomeSync() : path.join(home, ".codex"));
  return path.join(root, "sessions", String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
}

export function codexLogCwd(head: string): string | null {
  for (const row of parseLines(head)) {
    const payload = row.payload as { cwd?: unknown } | undefined;
    if (row.type === "session_meta" && typeof payload?.cwd === "string") return payload.cwd;
  }
  return null;
}

/**
 * An event in a Codex rollout log. The "response_item" rows beside them are what the model is
 * sent, where texts nobody typed (the folder, the date) are user messages too.
 */
function codexEvent(row: LogRow): Record<string, unknown> | undefined {
  return row.type === "event_msg" ? (row.payload as Record<string, unknown> | undefined) : undefined;
}

/** A message in a Codex event: a row of its own in older sessions, an "item_completed" in those begun with 0.178. */
function codexMessage(event: Record<string, unknown> | undefined, from: "user" | "agent"): { text: string; phase: unknown } | null {
  if (event?.type === `${from}_message`) return typeof event.message === "string" ? { text: event.message, phase: event.phase } : null;
  const item = event?.type === "item_completed" ? (event.item as { type?: unknown; content?: unknown; phase?: unknown } | undefined) : undefined;
  return item?.type === (from === "user" ? "UserMessage" : "AgentMessage") ? { text: plainText(item.content), phase: item.phase } : null;
}

/**
 * The turns in a Codex rollout log. "task_started" opens one, and what is sent while it runs is one
 * more user message in it. It ends with "task_complete", whose last_agent_message (else its last
 * message that isn't a remark on the way) is the reply, or with "turn_aborted".
 */
function codexTurns(log: LogInput): LogTurn[] {
  const turns: LogTurn[] = [];
  let open: LogTurn | null = null;
  for (const row of rowsOf(log)) {
    const event = codexEvent(row);
    const sent = codexMessage(event, "user");
    const said = codexMessage(event, "agent");
    if (event?.type === "task_started") open = begin(turns, time(row));
    else if (event?.type === "turn_aborted") open = null;
    else if (sent || said || event?.type === "task_complete") {
      // Its start isn't always among the rows: an older log may lack it, and a long turn's is far back.
      open ??= begin(turns, time(row));
      if (sent) open.took.push({ at: time(row), text: sent.text });
      if (said && said.phase !== "commentary") open.said.push({ text: said.text });
      if (event?.type !== "task_complete") continue;
      const last = typeof event.last_agent_message === "string" ? event.last_agent_message : "";
      open.reply = (last || (open.said.at(-1)?.text ?? "")).trim();
      open = null;
    }
  }
  return turns;
}

/** The turn that took the first prompt at or after `since` in a Codex rollout log (see turnOf). */
export function codexTurn(log: LogInput, since: number, words = ""): Turn {
  return turnOf(codexTurns(log), since, words);
}

// ------------------------------------------------------------------ Antigravity

/** Antigravity CLI's folder: `brain` has a folder for each conversation, `cache` the newest one of each working directory. */
export function agyDir(home: string): string {
  return path.join(home, ".gemini", "antigravity-cli");
}

/** Its rows keep whole seconds. */
const AGY_SECOND = 1000;

/** What a person sent: the text between its tags, without the notes put after it. Text a hook put in has another source. */
function agyPromptText(row: LogRow): string | null {
  if (row.type !== "USER_INPUT" || !String(row.source).startsWith("USER") || typeof row.content !== "string") return null;
  return /<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/.exec(row.content)?.[1].trim() ?? row.content;
}

const agyTime = (row: LogRow) => Date.parse(String(row.created_at));

/** When a tool was done (its result says so first), or never for one that went on in the background. */
function agyDone(row: LogRow): number {
  const done = Date.parse(/^Created At: .*\nCompleted At: (\S+)/.exec(String(row.content))?.[1] ?? "");
  return Number.isFinite(done) ? done : Number.POSITIVE_INFINITY;
}

const agyCalls = (row: LogRow) => Array.isArray(row.tool_calls) && row.tool_calls.length > 0;

/** A conversation's rows by their step. A prompt that takes a step used before was sent after the person went back to there. */
function agySteps(log: LogInput): LogRow[] {
  const step = (row: LogRow) => Number(row.step_index);
  const steps: LogRow[] = [];
  let maxStep = -Infinity;
  let monotonic = true;
  for (const row of rowsOf(log)) {
    const s = step(row);
    if (row.type === "USER_INPUT" && Number.isFinite(s) && s <= maxStep) {
      if (monotonic) {
        while (steps.length > 0 && step(steps[steps.length - 1]) >= s) steps.pop();
      } else {
        let write = 0;
        for (let read = 0; read < steps.length; read += 1) {
          if (!(step(steps[read]) >= s)) steps[write++] = steps[read];
        }
        steps.length = write;
      }
      maxStep = steps.length ? step(steps[steps.length - 1]) : -Infinity;
    }
    if (Number.isFinite(s)) {
      if (s < maxStep) monotonic = false;
      else maxStep = s;
    }
    steps.push(row);
  }
  return monotonic ? steps : steps.sort((a, b) => step(a) - step(b) || 0);
}

/**
 * The turns in an Antigravity transcript. No row says that a turn is over: the first response that
 * calls no tool ends it. Nor does one say that a message was taken on the way: that shows in where
 * it stands, right after a tool's result, and in its time, which is before that tool was done.
 * Nothing is written when a person stops a turn while the model thinks, so a message sent after
 * the tool was done opened the next turn.
 */
function agyTurns(log: LogInput): LogTurn[] {
  const turns: LogTurn[] = [];
  let open: LogTurn | null = null;
  let stopped = false;
  /** The open turn took what was sent up to then. */
  let until = 0;
  /** When the last of the tools called in one step was done. */
  let done = 0;
  for (const row of agySteps(log)) {
    const text = agyPromptText(row);
    if (text !== null) {
      const at = agyTime(row);
      if (!open || stopped || at > until + AGY_SECOND) {
        open = begin(turns, at);
        stopped = false;
        until = at;
      }
      open.took.push({ at: at + AGY_SECOND - 1, text });
    } else if (row.status === "CANCELED") {
      // Stopped by a person, unless the model goes on after it.
      stopped = true;
    } else if (row.type === "PLANNER_RESPONSE") {
      open ??= begin(turns, agyTime(row));
      stopped = false;
      if (agyCalls(row)) {
        until = Number.POSITIVE_INFINITY;
        done = 0;
      } else if (row.status !== "ERROR") {
        open.reply = String(row.content ?? "").trim();
        open = null;
      }
    } else if (row.type === "CHECKPOINT") {
      // Compacted. The turn can go on after it, but a message right behind it opens one.
      until = 0;
    } else if (row.type === "SYSTEM_MESSAGE") {
      // Background work reports. A turn that was stopped doesn't go on for that: what follows is another one.
      if (stopped) open = null;
    } else if (row.source === "MODEL") {
      done = Math.max(done, agyDone(row));
      until = done;
    }
  }
  return turns;
}

/** The turn that took the first prompt at or after `since` in an Antigravity transcript (see turnOf). */
export function agyTurn(log: LogInput, since: number, words = ""): Turn {
  return turnOf(agyTurns(log), since, words);
}

// ------------------------------------------------------------------ Grok Build

/** Grok Build's folder of sessions for a working directory: the directory, percent-encoded. */
export function grokSessionsDir(home: string, cwd: string): string {
  const root = process.env.GROK_HOME?.trim() || path.join(home, ".grok");
  return path.join(root, "sessions", encodeURIComponent(cwd));
}

function plainText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (typeof block === "string" ? block : typeof (block as { text?: unknown })?.text === "string" ? String((block as { text: string }).text) : ""))
    .filter(Boolean)
    .join("\n");
}

function isGrokPrompt(row: LogRow): boolean {
  if (row.type !== "user" || Boolean(row.synthetic_reason)) return false;
  const text = plainText(row.content).trim();
  return Boolean(text) && !/^\s*<(user_info|system-reminder)\b/.test(text);
}

/**
 * A Grok Build session: `chat_history.jsonl` holds the messages without times, `events.jsonl` the
 * turns with them. The turn that started at or after `since` has ended once a "turn_ended" follows
 * it; the reply is the last assistant text after the prompt (the one mentioning `words`, else the
 * last typed one). Rows Grok adds itself carry a `synthetic_reason` and are not prompts.
 */
export function grokTurn(history: LogInput, events: LogInput, since: number, words = ""): Turn {
  const turns = rowsOf(events);
  const starts = turns.map((row, index) => ({ row, index })).filter(({ row }) => row.type === "turn_started");
  const first = starts.findIndex(({ row }) => Date.parse(String(row.ts ?? "")) >= since);
  if (first < 0) return NO_TURN;
  const rows = rowsOf(history);
  const prompts = rows.map((row, index) => ({ row, index })).filter(({ row }) => isGrokPrompt(row));
  const offset = Math.max(0, prompts.length - starts.length);
  const recentPrompts = prompts.slice(offset + first);
  const hit = words ? [...recentPrompts].reverse().find(({ row }) => mentions(plainText(row.content), words)) : undefined;
  const prompt = hit ?? recentPrompts[0];
  const matched = Boolean(hit);
  const promptPos = hit ? prompts.indexOf(hit) : offset + first;
  const startIndex = starts[Math.min(starts.length - 1, Math.max(first, promptPos - offset))].index;
  const nextStart = turns.findIndex((row, index) => index > startIndex && row.type === "turn_started");
  const ended = turns.slice(startIndex + 1, nextStart < 0 ? undefined : nextStart).some((row) => row.type === "turn_ended");
  if (!prompt || !ended) return { prompted: true, matched, reply: null };
  let reply = "";
  for (const row of rows.slice(prompt.index + 1)) {
    if (isGrokPrompt(row)) break;
    if (row.type === "assistant" && plainText(row.content).trim()) reply = plainText(row.content);
  }
  return { prompted: true, matched, reply: reply.trim() };
}

// ------------------------------------------------------------------ Kimi Code

/** Kimi Code's data folders from KIMI_SHARE_DIR / KIMI_CODE_HOME, falling back to ~/.kimi-code and ~/.kimi. */
export function kimiHomeDirs(home: string): string[] {
  const envDirs = [process.env.KIMI_SHARE_DIR?.trim(), process.env.KIMI_CODE_HOME?.trim()].filter((d): d is string => Boolean(d));
  return envDirs.length ? envDirs : [path.join(home, ".kimi-code"), path.join(home, ".kimi")];
}

/** The working directory a Kimi Code session ran in, from the session's state.json. */
export function kimiStateCwd(state: string): string | null {
  try {
    const cwd = (JSON.parse(state) as { cwd?: unknown }).cwd;
    return typeof cwd === "string" ? cwd : null;
  } catch {
    return null;
  }
}

/**
 * A Kimi Code `wire.jsonl`: a "turn.prompt" (time in milliseconds) opens a turn, and its
 * "turn.ended" closes it; the reply is the last assistant text appended in between.
 */
export function kimiTurn(log: LogInput, since: number, words = ""): Turn {
  const rows = rowsOf(log);
  let start = -1;
  let matched = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type !== "turn.prompt" || !(Number(row.time) >= since)) continue;
    const text = plainText(row.input);
    if (start < 0 || (!matched && words && mentions(text, words))) {
      start = i;
      matched = Boolean(words) && mentions(text, words);
      if (matched || !words) break;
    }
  }
  if (start < 0) return NO_TURN;
  const turnId = rows[start].turnId;
  let lastText = "";
  for (const row of rows.slice(start + 1)) {
    if (row.type === "turn.prompt") return { prompted: true, matched, reply: lastText || null };
    const message = (row.message as { message?: { role?: unknown; content?: unknown } } | undefined)?.message;
    if (row.type === "agent.message.appended" && message?.role === "assistant" && Array.isArray(message.content)) {
      const text = message.content
        .filter((block) => (block as { type?: unknown })?.type === "text")
        .map((block) => String((block as { text?: unknown }).text ?? ""))
        .join("\n")
        .trim();
      if (text) lastText = text;
    }
    if (row.type === "turn.ended" && row.turnId === turnId) return { prompted: true, matched, reply: lastText };
  }
  return { prompted: true, matched, reply: null };
}

// ------------------------------------------------------------------ Copilot CLI

/** Copilot CLI's session state roots (`$COPILOT_HOME/session-state` or `~/.copilot/session-state`). */
export function copilotRoots(home: string): string[] {
  const root = process.env.COPILOT_HOME?.trim() || path.join(home, ".copilot");
  return [path.join(root, "session-state")];
}

export function copilotLogCwd(head: string): string | null {
  for (const row of parseLines(head)) {
    const data = row.data as { cwd?: unknown; context?: { cwd?: unknown } } | undefined;
    if (typeof data?.context?.cwd === "string") return data.context.cwd;
    if (typeof data?.cwd === "string") return data.cwd;
  }
  return null;
}

function copilotPromptText(row: Record<string, unknown>): string | null {
  if (row.type !== "user.message") return null;
  const data = row.data as { content?: unknown; prompt?: unknown } | undefined;
  const text = typeof data?.content === "string" ? data.content : typeof data?.prompt === "string" ? data.prompt : "";
  return text.trim() ? text : null;
}

function copilotTime(row: Record<string, unknown>): number {
  const raw = row.timestamp;
  if (typeof raw === "number") return raw;
  return typeof raw === "string" ? Date.parse(raw) : NaN;
}

export function copilotTurn(log: LogInput, since: number, words = ""): Turn {
  const rows = rowsOf(log);
  let start = -1;
  let matched = false;
  for (let i = 0; i < rows.length; i++) {
    const prompt = copilotPromptText(rows[i]);
    if (prompt === null || !(copilotTime(rows[i]) >= since)) continue;
    if (start < 0 || (!matched && words && mentions(prompt, words))) {
      start = i;
      matched = Boolean(words) && mentions(prompt, words);
      if (matched || !words) break;
    }
  }
  if (start < 0) return NO_TURN;
  let lastText = "";
  for (let i = start + 1; i < rows.length; i++) {
    const row = rows[i];
    if (copilotPromptText(row) !== null) return { prompted: true, matched, reply: lastText || null };
    if (row.type === "assistant.message") {
      const data = row.data as { content?: unknown; text?: unknown } | undefined;
      const text = typeof data?.content === "string" ? data.content : typeof data?.text === "string" ? data.text : "";
      if (text.trim()) lastText = text.trim();
    } else if (row.type === "assistant.turn_end" && lastText) {
      return { prompted: true, matched, reply: lastText };
    }
  }
  return { prompted: true, matched, reply: null };
}

// ------------------------------------------------------------------ OpenCode

/** Normalized turn parser over OpenCode rows read from `opencode.db`. */
export function opencodeTurn(log: LogInput, since: number, words = ""): Turn {
  const rows = rowsOf(log);
  let start = -1;
  let matched = false;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.type !== "user" || typeof row.text !== "string" || !(Number(row.time) >= since)) continue;
    if (start < 0 || (!matched && words && mentions(row.text, words))) {
      start = i;
      matched = Boolean(words) && mentions(row.text, words);
      if (matched || !words) break;
    }
  }
  if (start < 0) return NO_TURN;
  let lastText = "";
  let completed = false;
  for (let i = start + 1; i < rows.length; i++) {
    const row = rows[i];
    if (row.type === "user") return { prompted: true, matched, reply: lastText || null };
    if (row.type === "assistant" && typeof row.text === "string" && row.text.trim()) {
      lastText = row.text.trim();
      if (row.done === true) completed = true;
    } else if (row.type === "turn_end" && lastText) {
      return { prompted: true, matched, reply: lastText };
    }
  }
  return { prompted: true, matched, reply: completed && lastText ? lastText : null };
}

/** Which engines leave a log VibeForge can read replies from. */
export type ReplyLog = "claude" | "codex" | "grok" | "kimi" | "copilot" | "opencode" | "agy";

/** Which run's answer is wanted from a folder that several sessions of one CLI may have worked in. */
export interface ReplyOf {
  /** The session the run was in, when that is known. */
  session?: string | null;
  /** Else a session that was sent all of these words; without them, any session in the folder will do. */
  words?: string;
  /** Only the turn that was under way then (ms). */
  at?: number;
  /** When the run ended (ms): sessions written to around then are looked at first. Not given while it is open. */
  until?: number;
}

export function replyLogFor(engineId: string, bin: string): ReplyLog | null {
  const name = `${engineId} ${path.basename(bin)}`.toLowerCase();
  if (/\bclaude\b/.test(name)) return "claude";
  if (/\bcodex\b/.test(name)) return "codex";
  if (/\bgrok\b/.test(name)) return "grok";
  if (/\bagy\b|antigravity/.test(name)) return "agy";
  if (/\bkimi\b/.test(name)) return "kimi";
  if (/\bcopilot\b/.test(name)) return "copilot";
  if (/\bopencode\b/.test(name)) return "opencode";
  return null;
}

// ------------------------------------------------------------------ the latest answer

/** The turns in a log of a CLI that takes messages in the middle of one; null for the others, which are read prompt by prompt. */
function turnsIn(kind: ReplyLog, log: LogInput): LogTurn[] | null {
  if (kind === "claude") return claudeTurns(log);
  if (kind === "codex") return codexTurns(log);
  if (kind === "agy") return agyTurns(log);
  return null;
}

/** When each prompt in a log of one of those others was sent (for Grok Build, when each turn started), oldest first. */
function promptTimes(kind: ReplyLog, log: LogInput): number[] {
  const rows = rowsOf(log);
  const times =
    kind === "kimi"
      ? rows.filter((row) => row.type === "turn.prompt").map((row) => Number(row.time))
      : kind === "copilot"
        ? rows.filter((row) => copilotPromptText(row) !== null).map(copilotTime)
        : kind === "opencode"
          ? rows.filter((row) => row.type === "user").map((row) => Number(row.time))
          : rows.filter((row) => row.type === "turn_started").map((row) => Date.parse(String(row.ts ?? "")));
  return times.filter((at) => Number.isFinite(at));
}

/** The turn of what was sent at or after `since`, in one CLI's log (`events` is Grok Build's second file). */
export function turnFor(kind: ReplyLog, log: LogInput, events: LogInput, since: number, words = ""): Turn {
  if (kind === "claude") return claudeTurn(log, since, words);
  if (kind === "codex") return codexTurn(log, since, words);
  if (kind === "agy") return agyTurn(log, since, words);
  if (kind === "kimi") return kimiTurn(log, since, words);
  if (kind === "copilot") return copilotTurn(log, since, words);
  if (kind === "opencode") return opencodeTurn(log, since, words);
  return grokTurn(log, events, since, words);
}

/** The turn that took a message. */
export interface TakenBy {
  /** All that turn was sent, the message that opened it first. */
  took: string[];
  /** Its last message; null while it has none, and for good when it was stopped. */
  reply: string | null;
}

/**
 * The turn that took all of `words`, sent at or after `since`, for a message that has to be answered
 * itself; null when none did. Only an answer with words in it counts. A turn that was stopped has
 * none, but the message may be sent once more, and the turn that takes it then can have one.
 */
export function turnThatTook(kind: ReplyLog, log: LogInput, events: LogInput, since: number, words: string): TakenBy | null {
  const turns = turnsIn(kind, log);
  if (!turns) {
    const { matched, reply } = turnFor(kind, log, events, since, words);
    return matched ? { took: [words], reply: reply || null } : null;
  }
  const said = squash(words);
  const trimmed = words.trim();
  const hasWords = (text: string) => (said ? squash(text).includes(said) : Boolean(trimmed) && text.includes(trimmed));
  const asked = turns.filter(({ took }) => took.some(({ at, text }) => at >= since && hasWords(text)));
  const turn = asked.find(({ reply }) => reply) ?? asked.at(-1);
  return turn ? { took: turn.took.map(({ text }) => text), reply: turn.reply || null } : null;
}

/** The same as turnFor says it. */
export function answerTo(kind: ReplyLog, log: LogInput, events: LogInput, since: number, words: string): Turn {
  const turn = turnThatTook(kind, log, events, since, words);
  return { prompted: Boolean(turn), matched: Boolean(turn), reply: turn?.reply ?? null };
}

/**
 * The answer of the last turn that has finished in one CLI's log (`events` is Grok Build's second
 * file), looking at the `back` newest prompts. With `at` it is the turn that was under way then,
 * also one the CLI began by itself, whatever came after it: null when that one was stopped, or still goes on.
 */
export function lastReplyIn(kind: ReplyLog, log: LogInput, events: LogInput = "", words = "", back = 2, at?: number): string | null {
  const turns = turnsIn(kind, log);
  if (turns && at !== undefined) return turns.findLast(({ took, began }) => (took[0]?.at ?? began) <= at)?.reply?.trim() || null;
  if (turns) return newestReply(turns, words, back);
  const starts = promptTimes(kind, kind === "grok" ? events : log);
  if (at !== undefined) {
    const start = starts.findLast((time) => time <= at);
    return (start !== undefined && turnFor(kind, log, events, start).reply?.trim()) || null;
  }
  if (words) {
    for (const since of starts.slice(-4).reverse()) {
      const turn = turnFor(kind, log, events, since, words);
      if (turn.matched && turn.reply?.trim()) return turn.reply.trim();
    }
  }
  // The newest turn may still be going; then the one before it is the latest answer.
  for (const since of starts.slice(-back).reverse()) {
    const turn = turnFor(kind, log, events, since);
    if (turn.reply?.trim()) return turn.reply.trim();
  }
  return null;
}

/**
 * What a row sent the CLI, for a row that is the person's side of it: a prompt, or a message that a
 * running turn took. Null for any other, such as the output of a command that has the same words
 * in it. `at` is NaN in Grok Build's history, which has no times.
 */
export function sentIn(kind: ReplyLog, row: LogRow): Sent | null {
  const sent = (at: number, text: string | null | undefined) => (typeof text === "string" ? { at, text } : null);
  if (kind === "claude") return sent(time(row), claudePromptText(row));
  if (kind === "codex") return sent(time(row), codexMessage(codexEvent(row), "user")?.text);
  if (kind === "agy") return sent(agyTime(row) + AGY_SECOND - 1, agyPromptText(row));
  if (kind === "kimi") return sent(Number(row.time), row.type === "turn.prompt" ? plainText(row.input) : null);
  if (kind === "copilot") return sent(copilotTime(row), copilotPromptText(row));
  if (kind === "opencode") return sent(Number(row.time), row.type === "user" ? plainText(row.text) : null);
  return sent(Number.NaN, isGrokPrompt(row) ? plainText(row.content) : null);
}

/**
 * A row a turn begins with: a prompt (Claude Code, Codex, Antigravity, Kimi Code, Copilot, OpenCode;
 * for the first three also a message their turn took on its way), Grok Build's turn start or a
 * message the person wrote in its history.
 */
export function startsTurn(kind: ReplyLog, row: LogRow): boolean {
  if (kind === "kimi") return row.type === "turn.prompt";
  if (kind === "opencode") return row.type === "user";
  if (kind === "grok") return row.type === "turn_started" || (row.type === "user" && !row.synthetic_reason);
  return sentIn(kind, row) !== null;
}

/**
 * A row that says what a turn took, what the CLI said in it or how it ended. A watcher keeps these
 * when it lets older rows of a long turn go, so the turn reads the same without the rest, which is
 * most of it. `next` is the row after it: whether an Antigravity turn took a message shows in the
 * row before.
 */
export function marksTurn(kind: ReplyLog, row: LogRow, next?: LogRow): boolean {
  if (startsTurn(kind, row)) return true;
  if (kind === "claude") {
    const stop = (row.message as { stop_reason?: unknown } | undefined)?.stop_reason;
    return claudeEnds(row) || (row.type === "assistant" && (stop === "end_turn" || textBlocks(row).length > 0));
  }
  if (kind === "codex") {
    const event = codexEvent(row);
    const said = codexMessage(event, "agent");
    return said ? said.phase !== "commentary" : /^(?:task_started|task_complete|turn_aborted)$/.test(String(event?.type));
  }
  if (kind !== "agy") return false;
  const work = row.source === "MODEL" && row.status !== "CANCELED" && (row.type !== "PLANNER_RESPONSE" || agyCalls(row));
  return !work || next?.type === "USER_INPUT";
}

/** Every text in a row of a log, however deep. */
function textsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(textsIn) : [];
}

/**
 * Whether a row is a prompt that holds all of `words`. Stricter than `mentions`, which is for words
 * that were just spoken: two tasks can begin alike and ask for different things.
 */
export function asksFor(kind: ReplyLog, row: LogRow, words: string): boolean {
  const said = squash(words);
  return Boolean(said) && startsTurn(kind, row) && textsIn(row).some((text) => squash(text).includes(said));
}

// ------------------------------------------------------------------ what gets said

export type TalkBack = "off" | "summary" | "full";

/** Markdown as it would be read aloud: no markers, links by their text, tables and code left out. */
function plain(markdown: string, describeCode: boolean): string[] {
  const paragraphs: string[] = [];
  let current: string[] = [];
  let inCode = false;
  let codeLines = 0;
  const flush = () => {
    const text = current.join(" ").replace(/\s+/g, " ").trim();
    if (text) paragraphs.push(text);
    current = [];
  };
  for (const raw of markdown.split("\n")) {
    const line = raw.trimEnd();
    if (/^\s*(```|~~~)/.test(line)) {
      if (inCode) {
        inCode = false;
        if (describeCode) paragraphs.push(`A code block, ${codeLines} line${codeLines === 1 ? "" : "s"}.`);
      } else {
        flush();
        inCode = true;
        codeLines = 0;
      }
      continue;
    }
    if (inCode) {
      codeLines += 1;
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^\s*\|/.test(line) || /^\s*[-*_]{3,}\s*$/.test(line)) {
      flush();
      continue;
    }
    let text = line
      .replace(/^\s*#{1,6}\s+/, "")
      .replace(/^\s*>\s?/, "")
      .replace(/^\s*[-*+]\s+(\[[ xX]\]\s+)?/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/\S+/g, "a link")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/(\*\*|__)(.+?)\1/g, "$2")
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
      .replace(/<[^>]+>/g, " ");
    // A heading or list item reads as its own sentence.
    if (/^\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s)/.test(line)) {
      text = text.replace(/^\s*\d+[.)]\s+/, "");
      if (!/[.!?:]$/.test(text.trim())) text = `${text.trim()}.`;
    }
    current.push(text);
  }
  flush();
  return paragraphs;
}

/** Cut at the last sentence end before `max` characters, or at a word if there is none. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (sentence > max * 0.4) return cut.slice(0, sentence + 1);
  return `${cut.slice(0, cut.lastIndexOf(" ")).trim()}…`;
}

/** The most of a reply that is read aloud in one go: some four minutes of speech. */
export const SPEAK_MAX = 4000;

/** What to say for a reply: its first paragraph for a summary, all of it (within reason, or up to `max` characters) otherwise. */
export function speakable(markdown: string, mode: TalkBack, max = SPEAK_MAX): string {
  if (mode === "off") return "";
  const paragraphs = plain(markdown, mode === "full");
  if (mode === "summary") return clip(paragraphs.find((paragraph) => !/^A code block/.test(paragraph)) ?? "", 360);
  return clip(paragraphs.join(" "), max);
}

/** Splits spoken prose into natural sentence chunks so TTS starts on the first sentence quickly. */
export function splitForSpeech(text: string, firstMax = 160, chunkMax = 280): string[] {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return [];
  if (clean.length <= firstMax) return [clean];
  const sentences =
    clean
      .match(/[^.!?]+(?:[.!?]+|$)/g)
      ?.map((s) => s.trim())
      .filter(Boolean) ?? [clean];
  const chunks: string[] = [];
  let current = "";
  const limitFor = () => (chunks.length === 0 ? firstMax : chunkMax);
  for (const sentence of sentences) {
    if (sentence.length > limitFor() && !current) {
      let rest = sentence;
      while (rest.length > limitFor()) {
        const lim = limitFor();
        const slice = rest.slice(0, lim);
        const cut = Math.max(slice.lastIndexOf(", "), slice.lastIndexOf("; "), slice.lastIndexOf(" "));
        const splitAt = cut > lim * 0.35 ? cut + 1 : lim;
        chunks.push(rest.slice(0, splitAt).trim());
        rest = rest.slice(splitAt).trim();
      }
      current = rest;
      continue;
    }
    const joined = current ? `${current} ${sentence}` : sentence;
    if (current && joined.length > limitFor()) {
      chunks.push(current);
      current = sentence;
    } else {
      current = joined;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}
