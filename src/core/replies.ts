import path from "node:path";

// Reading a CLI's own session log, and turning Markdown into spoken words for Viby.
// A CLI's own session log says it better than its screen does: Claude Code keeps one JSONL file
// per session under ~/.claude/projects, Codex under ~/.codex/sessions, Grok Build under
// ~/.grok/sessions and Kimi Code under ~/.kimi-code/sessions. Pure; electron/replies.ts watches
// the files.

export interface Turn {
  /** A prompt was sent after the time asked about. */
  prompted: boolean;
  /** The prompt mentions the words that were dictated. */
  matched: boolean;
  /** The agent's final words for that turn, once it has finished; null while it works. */
  reply: string | null;
}

const NO_TURN: Turn = { prompted: false, matched: false, reply: null };

/** One parsed line of a CLI's session log. */
export type LogRow = Record<string, unknown>;

/** A log as text, or as rows a caller already parsed (a watcher keeps them as the log grows). */
type LogInput = string | readonly LogRow[];

const rowsOf = (log: LogInput): readonly LogRow[] => (typeof log === "string" ? parseLines(log) : log);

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

/** Lower case letters and digits only, so "Fix the build!" matches "fix the build". */
function squash(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** True when `prompt` contains the start of the dictated words (the person may have added to them). */
export function mentions(prompt: string, words: string): boolean {
  const said = squash(words).split(" ").slice(0, 8).join(" ");
  return Boolean(said) && squash(prompt).includes(said);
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

function claudePromptText(row: Record<string, unknown>): string | null {
  if (row.type !== "user" || row.isMeta === true || row.isSidechain === true) return null;
  const content = (row.message as { content?: unknown } | undefined)?.content;
  let text = "";
  if (typeof content === "string") text = content;
  else if (Array.isArray(content)) {
    // Tool results come back as user rows too; only typed text is a prompt.
    if (content.some((block) => (block as { type?: unknown })?.type === "tool_result")) return null;
    text = content
      .filter((block) => (block as { type?: unknown })?.type === "text")
      .map((block) => String((block as { text?: unknown }).text ?? ""))
      .join("\n");
  }
  // Slash commands and their output are recorded as tagged user rows.
  if (!text.trim() || /^\s*<(command-|local-command|bash-|system-reminder)/.test(text)) return null;
  return text;
}

function textBlocks(row: Record<string, unknown>): string[] {
  const content = (row.message as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(content)) return [];
  return content
    .filter((block) => (block as { type?: unknown })?.type === "text")
    .map((block) => String((block as { text?: unknown }).text ?? ""))
    .filter((text) => text.trim());
}

/**
 * The turn that began with the first prompt at or after `since` in a Claude Code session log.
 * It has ended when an assistant row stops with "end_turn"; the reply is that message's text
 * (its blocks are written one row each), else the last text of the turn.
 */
export function claudeTurn(log: LogInput, since: number, words = ""): Turn {
  const rows = rowsOf(log);
  let start = -1;
  let matched = false;
  for (let i = 0; i < rows.length; i++) {
    const prompt = claudePromptText(rows[i]);
    if (prompt === null || !(time(rows[i]) >= since)) continue;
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
    if (claudePromptText(row) !== null) return { prompted: true, matched, reply: null }; // a new prompt before an answer
    if (row.type !== "assistant") continue;
    const blocks = textBlocks(row);
    if (blocks.length) lastText = blocks.join("\n\n");
    const message = row.message as { stop_reason?: unknown; id?: unknown } | undefined;
    if (message?.stop_reason !== "end_turn") continue;
    const id = message.id;
    const same = rows.slice(start + 1, i + 1).filter((other) => other.type === "assistant" && (other.message as { id?: unknown } | undefined)?.id === id);
    const reply = same.flatMap(textBlocks).join("\n\n").trim() || lastText.trim();
    return { prompted: true, matched, reply: reply || "" };
  }
  return { prompted: true, matched, reply: null };
}

/** The working directory a Claude Code log was written in, from its first rows. */
export function claudeLogCwd(head: string): string | null {
  for (const row of parseLines(head)) if (typeof row.cwd === "string") return row.cwd;
  return null;
}

// ------------------------------------------------------------------ Codex

/** Codex's day folder for a date: `$CODEX_HOME/sessions/YYYY/MM/DD` or `~/.codex/sessions/YYYY/MM/DD`. */
export function codexDayDir(home: string, date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const root = process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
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
 * The same for a Codex rollout log: the prompt is an event_msg "user_message", the turn ends with
 * "task_complete", and its last_agent_message (else the last "agent_message") is the reply.
 */
export function codexTurn(log: LogInput, since: number, words = ""): Turn {
  const rows = rowsOf(log);
  let start = -1;
  let matched = false;
  const payload = (row: Record<string, unknown>) => (row.type === "event_msg" ? (row.payload as Record<string, unknown> | undefined) : undefined);
  for (let i = 0; i < rows.length; i++) {
    const event = payload(rows[i]);
    if (event?.type !== "user_message" || typeof event.message !== "string" || !(time(rows[i]) >= since)) continue;
    if (start < 0 || (!matched && words && mentions(event.message, words))) {
      start = i;
      matched = Boolean(words) && mentions(event.message, words);
      if (matched || !words) break;
    }
  }
  if (start < 0) return NO_TURN;
  let lastText = "";
  for (let i = start + 1; i < rows.length; i++) {
    const event = payload(rows[i]);
    if (!event) continue;
    if (event.type === "user_message") return { prompted: true, matched, reply: null };
    if (event.type === "agent_message" && typeof event.message === "string") lastText = event.message;
    if (event.type === "task_complete") {
      const last = typeof event.last_agent_message === "string" ? event.last_agent_message : "";
      return { prompted: true, matched, reply: (last || lastText).trim() };
    }
  }
  return { prompted: true, matched, reply: null };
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
    if (row.type === "turn.prompt") return { prompted: true, matched, reply: null };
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
    if (copilotPromptText(row) !== null) return { prompted: true, matched, reply: null };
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
    if (row.type === "user") return { prompted: true, matched, reply: null };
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
export type ReplyLog = "claude" | "codex" | "grok" | "kimi" | "copilot" | "opencode";

/** Which run's answer is wanted from a folder that several sessions of one CLI may have worked in. */
export interface ReplyOf {
  /** The session the run was in, when that is known. */
  session?: string | null;
  /** Else a session that was sent all of these words; without them, any session in the folder will do. */
  words?: string;
  /** When the run ended (ms): sessions written to around then are looked at first. Not given while it is open. */
  until?: number;
}

export function replyLogFor(engineId: string, bin: string): ReplyLog | null {
  const name = `${engineId} ${path.basename(bin)}`.toLowerCase();
  if (/\bclaude\b/.test(name)) return "claude";
  if (/\bcodex\b/.test(name)) return "codex";
  if (/\bgrok\b/.test(name)) return "grok";
  if (/\bkimi\b/.test(name)) return "kimi";
  if (/\bcopilot\b/.test(name)) return "copilot";
  if (/\bopencode\b/.test(name)) return "opencode";
  return null;
}

// ------------------------------------------------------------------ the latest answer

/** When each prompt in a log was sent (for Grok Build, when each turn started), oldest first. */
function promptTimes(kind: ReplyLog, log: LogInput): number[] {
  const rows = rowsOf(log);
  const times =
    kind === "claude"
      ? rows.filter((row) => claudePromptText(row) !== null).map(time)
      : kind === "codex"
        ? rows.filter((row) => row.type === "event_msg" && (row.payload as { type?: unknown } | undefined)?.type === "user_message").map(time)
        : kind === "kimi"
          ? rows.filter((row) => row.type === "turn.prompt").map((row) => Number(row.time))
          : kind === "copilot"
            ? rows.filter((row) => copilotPromptText(row) !== null).map(copilotTime)
            : kind === "opencode"
              ? rows.filter((row) => row.type === "user").map((row) => Number(row.time))
              : rows.filter((row) => row.type === "turn_started").map((row) => Date.parse(String(row.ts ?? "")));
  return times.filter((at) => Number.isFinite(at));
}

function turnFor(kind: ReplyLog, log: LogInput, events: LogInput, since: number, words = ""): Turn {
  if (kind === "claude") return claudeTurn(log, since, words);
  if (kind === "codex") return codexTurn(log, since, words);
  if (kind === "kimi") return kimiTurn(log, since, words);
  if (kind === "copilot") return copilotTurn(log, since, words);
  if (kind === "opencode") return opencodeTurn(log, since, words);
  return grokTurn(log, events, since, words);
}

/**
 * The answer of the last turn that has finished in one CLI's log (`events` is Grok Build's second
 * file), looking at the `back` newest prompts.
 */
export function lastReplyIn(kind: ReplyLog, log: LogInput, events: LogInput = "", words = "", back = 2): string | null {
  const starts = promptTimes(kind, kind === "grok" ? events : log);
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
 * A row a turn begins with: a prompt (Claude Code, Codex, Kimi Code, Copilot, OpenCode), Grok Build's turn start or a
 * message the person wrote in its history. A watcher keeps these when it lets older rows of a long
 * turn go, so the turn can still be found however much the CLI wrote after its prompt.
 */
export function startsTurn(kind: ReplyLog, row: LogRow): boolean {
  if (kind === "claude") return claudePromptText(row) !== null;
  if (kind === "codex") return row.type === "event_msg" && (row.payload as { type?: unknown } | undefined)?.type === "user_message";
  if (kind === "kimi") return row.type === "turn.prompt";
  if (kind === "copilot") return copilotPromptText(row) !== null;
  if (kind === "opencode") return row.type === "user";
  return row.type === "turn_started" || (row.type === "user" && !row.synthetic_reason);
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
