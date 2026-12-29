import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { readJson, writeJson } from "./fsx.js";

// Token usage read from the logs the coding CLIs already keep on this machine. Nothing is sent
// anywhere and no API is called: Claude Code, Codex, Grok Build, Antigravity CLI, Gemini CLI, Kimi Code, Muse Code, OpenCode
// and Copilot CLI each write what every model call used, and this adds it up per day. Append-only
// logs are read from where the last pass stopped, so a rescan costs only what was written since.
// This runs in Electron's main process, which relays every terminal byte, so logs are read a slice
// at a time with a turn for everything else in between: a first pass over a few GB of logs then
// takes a while but never stalls the app, and costs about one slice of memory.
// Cursor Agent keeps no token counts on disk, and Crush keeps only each session's latest context
// size, which goes down as well as up, so neither can be added up.
//
// The CLIs clear their own old logs (Claude Code after 30 days), so each day's count is also kept
// in a small ledger of VibeForge's own. That is what the month and all time add up, and a day
// stays counted after its logs are gone.

/** How far back the logs are read on every pass, in days, today included. Older days come from the ledger. */
export const USAGE_DAYS = 7;
/** The days the month adds up, today included. */
export const MONTH_DAYS = 30;
/** At most this many weeks of bars for all time; the total still covers every day. */
export const ALL_WEEKS = 16;
/** How much of a log is read at a time. */
export const SLICE_BYTES = 1024 * 1024;
/** How many CLIs a paired machine's counts can add that this machine doesn't know. */
const MAX_EXTRA_SOURCES = 4;
/** How old the last pass may be before `snapshot()` reads the logs itself: longer than the window's minute. */
const SNAPSHOT_MAX_AGE_MS = 90_000;

export type UsagePeriod = "today" | "week" | "month" | "all";

export interface Tokens {
  /** Everything the model read and wrote: fresh input, cache reads and writes, and output. */
  total: number;
  /** The part of `total` that was read back from a prompt cache, which plans count for less. */
  cached: number;
  output: number;
}

/** A limit the CLI reported for its plan, such as Codex's 5-hour window. */
export interface UsageLimit {
  /** The window, in minutes (300 for five hours, 10080 for a week). */
  windowMinutes: number;
  usedPercent: number;
  resetsAt: string | null;
  /** What the card calls it, when not just its length ("Claude & GPT 7-day" on Gemini's card). */
  name?: string;
}

/** What one CLI used over a period. */
export interface UsageSpan {
  tokens: Tokens;
  /** The period's total per model, largest first. */
  models: Array<{ model: string; total: number }>;
  /**
   * Totals for the bars, oldest first, the last one ending today: a column per day for today
   * (the last 7 days, for scale), the week and the month; a column per 7 days for all time.
   */
  bars: number[];
}

export interface UsageSource {
  /** The engine it belongs to: claude, codex, grok, agy, gemini, kimi, muse, opencode or copilot. */
  id: string;
  /** Today; the last 7 days; the last 30 days; every day counted. */
  periods: Record<UsagePeriod, UsageSpan>;
  /** The first day with tokens, YYYY-MM-DD; null when there are none. */
  since: string | null;
  limits: UsageLimit[];
  /** When the CLI wrote `limits`, if that log line said. Null when `limits` is empty. */
  limitsAt: string | null;
  /** When the newest counted call happened. */
  lastAt: string | null;
}

export interface WorkspaceUsageEntry {
  workspaceId: string | null;
  name: string;
  path: string;
  periods: Record<UsagePeriod, Tokens>;
}

export interface UsageSummary {
  sources: UsageSource[];
  scannedAt: string;
  /** Token attribution by workspace/project folder, largest first. */
  byWorkspace?: WorkspaceUsageEntry[];
  /** Names of paired Sync machines whose token counts are pooled into `sources`. */
  pooledMachines?: string[];
  /** Paired Sync machines that have not shared token usage yet while pooling is on. */
  waitingMachines?: string[];
  /** Pooling is on but Sync is off (or Strict Offline is on): only this machine's counts are shown. */
  poolPaused?: boolean;
}

/** Per-CLI, per-YYYY-MM-DD, per-model token counts. */
export type UsageDays = Record<string, Record<string, Record<string, Tokens>>>;

/** This machine's own token ledger snapshot, for sharing with paired Sync machines. */
export interface UsageLocalSnapshot {
  days: UsageDays;
  lastAt: Record<string, string>;
  /** Local IANA time zone the daily buckets were grouped in. */
  zone?: string;
}

/** A paired machine's synced token ledger, pooled at read time without altering this machine's ledger. */
export interface PeerUsageInput {
  name: string;
  days: UsageDays;
  lastAt?: Record<string, string>;
}

type Tally = Map<string, Map<string, Tokens>>;

/** VibeForge's own count: tokens per CLI, per day, per model. */
interface Ledger {
  /**
   * The day of the last pass, per CLI. Every day from then on is read from its logs on the next
   * pass; a CLI with none (new to VibeForge) has all its logs read once.
   */
  scanned: Record<string, string>;
  days: UsageDays;
  /** Per-YYYY-MM-DD, per-normalized-folder token totals for workspace attribution. */
  folders?: Record<string, Record<string, Tokens>>;
  /**
   * The time zone the days were counted in. A token's day is its local date, so after a move to
   * another zone the days still read from the logs are counted again from nothing; otherwise
   * tokens that moved to the next day would count on both. Missing in ledgers before 2.16.
   */
  zone?: string;
}

/** The time zone this machine's local dates are in now. */
function currentZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

interface FileState {
  size: number;
  mtimeMs: number;
  /** Bytes already read, for logs that only grow: the end of the last whole line. */
  offset: number;
  tally: Tally;
  /** Claude Code message ids this file counted; a resumed session repeats them in its new file. */
  keys: Set<string>;
  /** Codex writes the model once per turn; token counts after it belong to it. */
  model: string;
  /** Active working directory extracted from session logs for workspace attribution. */
  cwd?: string;
  /** Per-day, per-folder token totals collected from this file. */
  folderTally?: Map<string, Map<string, Tokens>>;
  limits: { at: string; limits: UsageLimit[] } | null;
  /** Incremental SQLite cursors so growing `agy` and `opencode` DBs only scan newly written rows. */
  lastStepIdx?: number;
  lastGenIdx?: number;
  lastStepCount?: number;
  lastGenCount?: number;
  stepTimes?: Map<number, string>;
  msgTimes?: Map<string, string>;
  lastOpencodeAt?: number;
  lastOpencodeCount?: number;
  opencodeMsgTokens?: Map<string, { at: string | null; model: string; total: number; cached: number; output: number }>;
  firstSince?: number;
}

const zero = (): Tokens => ({ total: 0, cached: 0, output: 0 });

function add(into: Tokens, from: Tokens): void {
  into.total += from.total;
  into.cached += from.cached;
  into.output += from.output;
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The local date of an ISO time, as YYYY-MM-DD. */
export function dayOf(time: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

function normalizeFolderKey(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed || !path.isAbsolute(trimmed)) return "";
  return trimmed.replace(/\/+$/, "") || "/";
}

function countFolder(state: FileState, iso: unknown, folder: string | undefined, tokens: Tokens): void {
  const clean = normalizeFolderKey(folder);
  if (!clean || typeof iso !== "string" || !tokens.total) return;
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return;
  const day = dayOf(time);
  if (!state.folderTally) state.folderTally = new Map();
  const byFolder = state.folderTally.get(day) ?? new Map<string, Tokens>();
  const into = byFolder.get(clean) ?? zero();
  add(into, tokens);
  byFolder.set(clean, into);
  state.folderTally.set(day, byFolder);
}

function count(tally: Tally, iso: unknown, model: string, tokens: Tokens): void {
  if (typeof iso !== "string" || !tokens.total) return;
  const time = new Date(iso);
  if (Number.isNaN(time.getTime())) return;
  const day = dayOf(time);
  const models = tally.get(day) ?? new Map<string, Tokens>();
  const into = models.get(model) ?? zero();
  add(into, tokens);
  models.set(model, into);
  tally.set(day, models);
}

/** A file's size and last change. */
type Stamp = Pick<fs.Stats, "size" | "mtimeMs">;

/** A turn for the rest of the main process: IPC, terminal output, timers. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

async function stampOf(file: string, wal: boolean): Promise<Stamp | null> {
  try {
    const stat = await fs.promises.stat(file);
    if (!wal) return stat;
    try {
      const log = await fs.promises.stat(`${file}-wal`);
      return { size: stat.size + log.size, mtimeMs: Math.max(stat.mtimeMs, log.mtimeMs) };
    } catch {
      return stat; /* no write-ahead log */
    }
  } catch {
    return null; /* gone since the listing */
  }
}

/**
 * Files under `root` (to `depth` folders down) matching `pattern`, changed since `since`. With
 * `wal`, a SQLite database's stamp takes in its `-wal` file, where writes wait until a checkpoint.
 */
async function recentFiles(root: string, pattern: RegExp, since: number, depth: number, wal = false): Promise<Array<{ file: string; stat: Stamp }>> {
  const found: Array<{ file: string; stat: Stamp }> = [];
  const walk = async (dir: string, level: number) => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    // A folder's files are looked at together, then taken in the order listed, folders and all.
    const stamps = new Map(entries.filter((entry) => entry.isFile() && pattern.test(entry.name)).map((entry) => [entry, stampOf(path.join(dir, entry.name), wal)]));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (level < depth) await walk(full, level + 1);
        continue;
      }
      const stat = await stamps.get(entry);
      if (stat && stat.mtimeMs >= since) found.push({ file: full, stat });
    }
  };
  await walk(root, 0);
  return found;
}

/**
 * The whole lines of a log from `state.offset` to `end`, a slice at a time. The offset moves to
 * the end of each whole line, so a line still being written is read again on the next pass.
 */
async function readLines(file: string, state: FileState, end: number, onLine: (line: string) => void): Promise<void> {
  const handle = await fs.promises.open(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(Math.min(SLICE_BYTES, end - state.offset));
    // The start of a line cut off by the end of a slice; copied, as the buffer is reused.
    let carry: Buffer[] = [];
    let position = state.offset;
    while (position < end) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
      if (!bytesRead) break;
      const slice = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let newline = slice.indexOf(10); newline !== -1; newline = slice.indexOf(10, start)) {
        const piece = slice.subarray(start, newline);
        onLine((carry.length ? Buffer.concat([...carry, piece]) : piece).toString("utf8"));
        carry = [];
        start = newline + 1;
        state.offset = position + start;
      }
      if (start < bytesRead) carry.push(Buffer.from(slice.subarray(start)));
      position += bytesRead;
      await breathe();
    }
  } finally {
    await handle.close();
  }
}

// ------------------------------------------------------------------ the formats

/** Claude Code: one line per content block, each repeating its message's usage. */
function claudeLine(state: FileState, line: string, seen: Set<string>): void {
  if (!line.includes('"usage"')) return;
  let record: { timestamp?: string; requestId?: string; cwd?: string; message?: { id?: string; model?: string; usage?: Record<string, unknown> } };
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  if (typeof record.cwd === "string" && record.cwd) state.cwd = record.cwd;
  const usage = record.message?.usage;
  if (!usage) return;
  const model = record.message?.model || "claude";
  if (model === "<synthetic>") return;
  const key = `${record.message?.id ?? ""}:${record.requestId ?? ""}`;
  if (key !== ":" && seen.has(key)) return;
  if (key !== ":") {
    seen.add(key);
    state.keys.add(key);
  }
  const cached = num(usage.cache_read_input_tokens);
  const output = num(usage.output_tokens);
  const total = num(usage.input_tokens) + num(usage.cache_creation_input_tokens) + cached + output;
  const tokens = { total, cached, output };
  count(state.tally, record.timestamp, model, tokens);
  countFolder(state, record.timestamp, record.cwd || state.cwd, tokens);
}

function codexLimit(value: unknown, at: Date): UsageLimit | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const windowMinutes = num(record.window_minutes);
  if (!windowMinutes || typeof record.used_percent !== "number") return null;
  let resetsAt: string | null = null;
  if (num(record.resets_at)) resetsAt = new Date(num(record.resets_at) * 1000).toISOString();
  else if (num(record.resets_in_seconds)) resetsAt = new Date(at.getTime() + num(record.resets_in_seconds) * 1000).toISOString();
  return { windowMinutes, usedPercent: Math.min(100, Math.max(0, record.used_percent)), resetsAt };
}

/** Codex: a token_count event after each model call, with what that call used and the plan's limits. */
function codexLine(state: FileState, line: string): void {
  if (!line.includes('"token_count"') && !line.includes('"turn_context"') && !line.includes('"session_meta"')) return;
  let record: { timestamp?: string; type?: string; payload?: Record<string, unknown> };
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  const payload = record.payload ?? {};
  if (record.type === "session_meta" || record.type === "turn_context") {
    if (typeof payload.model === "string") state.model = payload.model;
    if (typeof payload.cwd === "string" && payload.cwd) state.cwd = payload.cwd;
    return;
  }
  if (payload.type !== "token_count") return;
  const last = (payload.info as { last_token_usage?: Record<string, unknown> } | null)?.last_token_usage;
  if (last) {
    const cached = num(last.cached_input_tokens);
    const output = num(last.output_tokens);
    const total = num(last.total_tokens) || num(last.input_tokens) + output;
    const tokens = { total, cached, output };
    count(state.tally, record.timestamp, state.model || "codex", tokens);
    countFolder(state, record.timestamp, state.cwd, tokens);
  }
  const limits = payload.rate_limits as { primary?: unknown; secondary?: unknown } | undefined;
  if (limits && typeof record.timestamp === "string") {
    const at = new Date(record.timestamp);
    const found = [codexLimit(limits.primary, at), codexLimit(limits.secondary, at)].filter((item): item is UsageLimit => item !== null);
    if (found.length) state.limits = { at: record.timestamp, limits: found };
  }
}

/** Grok Build: usage.json per session, with each turn's tokens per model. */
function grokFile(state: FileState, text: string): void {
  let record: { cwd?: string; workspace?: string; turns?: Array<{ endedAt?: string; modelUsage?: Record<string, Record<string, unknown>> }> };
  try {
    record = JSON.parse(text);
  } catch {
    return;
  }
  const folder = typeof record.cwd === "string" ? record.cwd : typeof record.workspace === "string" ? record.workspace : undefined;
  for (const turn of record.turns ?? []) {
    for (const [model, usage] of Object.entries(turn.modelUsage ?? {})) {
      const tokens = { total: num(usage.totalTokens), cached: num(usage.cachedReadTokens), output: num(usage.outputTokens) };
      count(state.tally, turn.endedAt, model, tokens);
      countFolder(state, turn.endedAt, folder, tokens);
    }
  }
}

/** Microseconds, milliseconds or seconds since the epoch, as ISO. */
function museTime(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  const ms = value > 1e14 ? value / 1000 : value > 1e11 ? value : value * 1000;
  const time = new Date(ms);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

function museLimit(minutes: number, row: Record<string, unknown> | null): UsageLimit | null {
  if (!row || typeof row.used_percent !== "number" || !Number.isFinite(row.used_percent) || minutes <= 0) return null;
  let resetsAt: string | null = null;
  const resets = row.resets_at;
  if (typeof resets === "number" && resets > 10_000) resetsAt = new Date(resets > 1e12 ? resets : resets * 1000).toISOString();
  else if (typeof resets === "string" && !Number.isNaN(Date.parse(resets))) resetsAt = new Date(resets).toISOString();
  return { windowMinutes: minutes, usedPercent: Math.min(100, Math.max(0, row.used_percent)), resetsAt };
}

/**
 * Muse Code: one `model_completed` event per model call in session.jsonl. `input_tokens` already
 * includes cache reads. A subscription frame in the same log, when Muse wrote one, carries the
 * plan's windows. Child sessions count too; the same record is counted once.
 */
function museLine(state: FileState, line: string, seen: Set<string>): void {
  if (!line.includes('"model_completed"') && !line.includes('"subscription"') && !line.includes('"subs_usage"')) return;
  let record: { id?: string; recorded_at?: number; stream?: { id?: string }; payload?: { event?: Record<string, unknown> } };
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  const event = record.payload?.event;
  if (!event) return;
  const subscription = (event.subscription ?? event.subs_usage) as Record<string, unknown> | undefined;
  if (subscription && typeof subscription === "object") {
    const window = subscription.window as Record<string, unknown> | undefined;
    const weekly = subscription.weekly as Record<string, unknown> | undefined;
    const minutes = typeof window?.window_duration_mins === "number" ? window.window_duration_mins : 300;
    const found = [museLimit(minutes, window && typeof window === "object" ? window : null), museLimit(7 * 24 * 60, weekly && typeof weekly === "object" ? weekly : null)].filter(
      (item): item is UsageLimit => item !== null,
    );
    const at = museTime(record.recorded_at);
    if (found.length && at) state.limits = { at, limits: found };
  }
  if (event.kind !== "model_completed") return;
  const usage = event.usage as Record<string, unknown> | undefined;
  if (!usage) return;
  const key = `${record.stream?.id ?? ""}:${record.id ?? ""}`;
  if (key !== ":" && seen.has(key)) return;
  if (key !== ":") {
    seen.add(key);
    state.keys.add(key);
  }
  const cached = num(usage.cache_read_tokens);
  const output = num(usage.output_tokens);
  const total = num(usage.input_tokens) + num(usage.cache_write_tokens) + output;
  const model = typeof event.model === "string" && event.model ? event.model : "muse";
  const iso = museTime(record.recorded_at);
  const tokens = { total, cached, output };
  count(state.tally, iso, model, tokens);
  const cwd = typeof event.cwd === "string" ? event.cwd : state.cwd;
  if (cwd) countFolder(state, iso, cwd, tokens);
}

/**
 * Kimi Code: a `usage.record` line per model call in each agent's wire.jsonl. Most are scoped to a
 * turn; the few scoped to the session are calls outside a turn (such as squeezing the context),
 * not a sum of the turns, so they count too.
 */
function kimiLine(state: FileState, line: string): void {
  if (!line.includes('"usage.record"')) return;
  let record: { type?: string; model?: string; time?: number; usage?: Record<string, unknown> };
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  const usage = record.usage;
  if (record.type !== "usage.record" || !usage) return;
  const cached = num(usage.inputCacheRead);
  const output = num(usage.output);
  const total = num(usage.inputOther) + num(usage.inputCacheCreation) + cached + output;
  count(state.tally, museTime(record.time), typeof record.model === "string" && record.model ? record.model : "kimi", { total, cached, output });
}

/**
 * Copilot CLI (1.0.95 on): a `session.usage_record` line per model call in each session's
 * events.jsonl. `inputTokens` already includes the cache, and `outputTokens` the reasoning. A
 * forked session starts with its parent's lines, so a call is counted once, by its `usageId`.
 */
function copilotLine(state: FileState, line: string, seen: Set<string>): void {
  if (!line.includes('"session.usage_record"')) return;
  let record: { id?: string; type?: string; timestamp?: string; data?: { usage?: Record<string, unknown> } };
  try {
    record = JSON.parse(line);
  } catch {
    return;
  }
  const usage = record.data?.usage;
  if (record.type !== "session.usage_record" || !usage) return;
  const usageId = (usage.accounting as { usageId?: unknown } | undefined)?.usageId;
  const key = typeof usageId === "string" && usageId ? usageId : (record.id ?? "");
  if (key && seen.has(key)) return;
  if (key) {
    seen.add(key);
    state.keys.add(key);
  }
  const output = num(usage.outputTokens);
  const total = num(usage.inputTokens) + output;
  count(state.tally, record.timestamp, typeof usage.model === "string" && usage.model ? usage.model : "copilot", { total, cached: num(usage.cacheReadTokens), output });
}

/** Gemini CLI: a chat file per session, whose answers carry their tokens. */
function geminiFile(state: FileState, text: string): void {
  let record: { messages?: Array<{ type?: string; timestamp?: string; model?: string; tokens?: Record<string, unknown> }> };
  try {
    record = JSON.parse(text);
  } catch {
    return;
  }
  for (const message of record.messages ?? []) {
    const tokens = message.tokens;
    if (!tokens) continue;
    const output = num(tokens.output) + num(tokens.thoughts);
    const total = num(tokens.total) || num(tokens.input) + output + num(tokens.tool);
    count(state.tally, message.timestamp, message.model || "gemini", { total, cached: num(tokens.cached), output });
  }
}

function readVarint(buf: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  let index = pos;
  while (index < buf.length) {
    const byte = buf[index++];
    if (shift >= 63) {
      while (index < buf.length && (buf[index] & 0x80) !== 0) index++;
      if (index < buf.length) index++;
      return [result, index];
    }
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return [result, index];
    shift += 7;
  }
  return [result, index];
}

function walkProto(buf: Uint8Array, onField: (field: number, wire: number, value: number | Uint8Array) => void): void {
  let pos = 0;
  while (pos < buf.length) {
    const [tag, nextPos] = readVarint(buf, pos);
    pos = nextPos;
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field <= 0) break;
    if (wire === 0) {
      const [val, after] = readVarint(buf, pos);
      pos = after;
      onField(field, wire, val);
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 2) {
      const [len, after] = readVarint(buf, pos);
      if (len < 0 || after + len > buf.length) break;
      onField(field, wire, buf.subarray(after, after + len));
      pos = after + len;
    } else if (wire === 5) {
      pos += 4;
    } else {
      break;
    }
  }
}

/**
 * Antigravity CLI (`agy`): a SQLite `.db` per conversation under `~/.gemini/antigravity-cli/conversations`
 * (and `~/.gemini/antigravity/conversations`), with protobuf-encoded `steps` and `gen_metadata`.
 */
function agyDb(state: FileState, file: string, fallbackIso: string, seen: Set<string>, forget: (keys: Iterable<string>) => void): boolean {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    return false;
  }
  let ok = false;
  try {
    let lastStepIdx = state.lastStepIdx ?? -1;
    let lastGenIdx = state.lastGenIdx ?? -1;
    const stepStats = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(idx), -1) AS m FROM steps").get() as { c?: unknown; m?: unknown } | undefined;
    const genStats = db.prepare("SELECT COUNT(*) AS c, COALESCE(MAX(idx), -1) AS m FROM gen_metadata").get() as { c?: unknown; m?: unknown } | undefined;
    const stepCount = typeof stepStats?.c === "number" ? stepStats.c : 0;
    const maxStep = typeof stepStats?.m === "number" ? stepStats.m : -1;
    const genCount = typeof genStats?.c === "number" ? genStats.c : 0;
    const maxGen = typeof genStats?.m === "number" ? genStats.m : -1;
    if (
      (lastStepIdx >= 0 || lastGenIdx >= 0) &&
      (maxStep < lastStepIdx || maxGen < lastGenIdx || stepCount < (state.lastStepCount ?? 0) || genCount < (state.lastGenCount ?? 0))
    ) {
      forget(state.keys);
      state.tally.clear();
      state.keys.clear();
      state.stepTimes = new Map();
      state.msgTimes = new Map();
      lastStepIdx = -1;
      lastGenIdx = -1;
    }
    if (!state.stepTimes) state.stepTimes = new Map<number, string>();
    if (!state.msgTimes) state.msgTimes = new Map<string, string>();
    const stepTimes = state.stepTimes;
    const msgTimes = state.msgTimes;
    for (const row of db.prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL AND idx > ?").all(lastStepIdx)) {
      if (typeof row.idx === "number" && row.idx > lastStepIdx) lastStepIdx = row.idx;
      const meta = row.metadata as Uint8Array | null;
      if (!meta?.length) continue;
      let iso: string | null = null;
      let msgId = "";
      walkProto(meta, (field, wire, val) => {
        if (field === 1 && wire === 2 && val instanceof Uint8Array) {
          walkProto(val, (tf, tw, tv) => {
            if (tf === 1 && tw === 0 && typeof tv === "number" && tv > 1_000_000_000) iso = new Date(tv * 1000).toISOString();
          });
        } else if (field === 9 && wire === 2 && val instanceof Uint8Array) {
          walkProto(val, (uf, uw, uv) => {
            if (uf === 7 && uw === 2 && uv instanceof Uint8Array) msgId = Buffer.from(uv).toString("utf8");
          });
        }
      });
      if (iso) {
        if (typeof row.idx === "number") stepTimes.set(row.idx, iso);
        if (msgId) msgTimes.set(msgId, iso);
      }
    }

    for (const row of db.prepare("SELECT idx, data FROM gen_metadata WHERE data IS NOT NULL AND idx > ?").all(lastGenIdx)) {
      if (typeof row.idx === "number" && row.idx > lastGenIdx) lastGenIdx = row.idx;
      const data = row.data as Uint8Array | null;
      if (!data?.length) continue;
      walkProto(data, (outerField, outerWire, outerVal) => {
        if (outerField !== 1 || outerWire !== 2 || !(outerVal instanceof Uint8Array)) return;
        let model = "";
        let fallbackModel = "";
        let lastStep = -1;
        let input = 0;
        let output = 0;
        let cacheWrite = 0;
        let cacheRead = 0;
        let thinking = 0;
        let responseOut = 0;
        let msgId = "";
        let respId = "";
        walkProto(outerVal, (field, wire, val) => {
          if (field === 4 && wire === 2 && val instanceof Uint8Array) {
            walkProto(val, (uf, uw, uv) => {
              if (uw === 0 && typeof uv === "number") {
                if (uf === 2) input = uv;
                else if (uf === 3) output = uv;
                else if (uf === 4) cacheWrite = uv;
                else if (uf === 5) cacheRead = uv;
                else if (uf === 9) thinking = uv;
                else if (uf === 10) responseOut = uv;
              } else if (uw === 2 && uv instanceof Uint8Array) {
                if (uf === 7) msgId = Buffer.from(uv).toString("utf8");
                else if (uf === 11) respId = Buffer.from(uv).toString("utf8");
              }
            });
          } else if (field === 19 && wire === 2 && val instanceof Uint8Array) {
            model = Buffer.from(val).toString("utf8");
          } else if ((field === 21 || field === 22) && wire === 2 && val instanceof Uint8Array && !fallbackModel) {
            fallbackModel = Buffer.from(val).toString("utf8");
          } else if (field === 20 && wire === 2 && val instanceof Uint8Array) {
            let k = "";
            let v = "";
            walkProto(val, (mf, mw, mv) => {
              if (mw === 2 && mv instanceof Uint8Array) {
                if (mf === 1) k = Buffer.from(mv).toString("utf8");
                else if (mf === 2) v = Buffer.from(mv).toString("utf8");
              }
            });
            if (k === "last_step_index") lastStep = Number(v);
          }
        });
        const outTokens = output || thinking + responseOut;
        const total = input + cacheWrite + cacheRead + outTokens;
        if (total <= 0) return;
        const key = msgId || respId || `${file}:${String(row.idx)}`;
        if (seen.has(key)) return;
        seen.add(key);
        state.keys.add(key);
        let iso = (msgId && msgTimes.get(msgId)) || null;
        if (!iso && lastStep >= 0) {
          for (let step = lastStep; step >= Math.max(0, lastStep - 5); step -= 1) {
            const candidate = stepTimes.get(step);
            if (candidate) {
              iso = candidate;
              break;
            }
          }
        }
        count(state.tally, iso ?? fallbackIso, model || fallbackModel || "gemini", { total, cached: cacheRead, output: outTokens });
      });
    }
    state.lastStepIdx = lastStepIdx;
    state.lastGenIdx = lastGenIdx;
    state.lastStepCount = stepCount;
    state.lastGenCount = genCount;
    ok = true;
  } catch {
    /* unreadable or mid-write SQLite file; counted on the next pass */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  return ok;
}

/**
 * OpenCode: one SQLite database for every project (`opencode.db` in its data folder), with an
 * assistant message per model call whose JSON carries its tokens. 2.x keeps them in
 * `session_message` (`model.id`); 1.x in `message` (`role`, `modelID`), and 2.x copies that history
 * under the same ids. `input` leaves out the cache and `output` leaves out reasoning. A fork starts
 * with copies of its parent's messages, which are skipped the way `opencode stats` skips them.
 */
function opencodeDb(state: FileState, file: string, since: number, seen: Set<string>, forget: (keys: Iterable<string>) => void): boolean {
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(file, { readOnly: true });
  } catch {
    return false;
  }
  let ok = false;
  try {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
    const columns = (table: string) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
    const usage = (data: string) =>
      ["input", "output", "reasoning", "cache.read", "cache.write"].map((name) => `json_extract(${data}, '$.tokens.${name}') AS "${name}"`).join(", ");
    let totalRows = 0;
    if (tables.has("session_message")) {
      const row = db.prepare("SELECT COUNT(*) AS c FROM session_message WHERE type = 'assistant'").get() as { c?: unknown } | undefined;
      if (typeof row?.c === "number") totalRows += row.c;
    }
    if (tables.has("message")) {
      const row = db.prepare("SELECT COUNT(*) AS c FROM message").get() as { c?: unknown } | undefined;
      if (typeof row?.c === "number") totalRows += row.c;
    }
    if (state.lastOpencodeCount !== undefined && totalRows < state.lastOpencodeCount) {
      forget(state.keys);
      state.tally.clear();
      state.keys.clear();
      state.opencodeMsgTokens?.clear();
      state.lastOpencodeAt = undefined;
    }
    const querySince =
      state.firstSince !== undefined && since < state.firstSince
        ? since
        : state.lastOpencodeAt !== undefined
          ? Math.max(since, state.lastOpencodeAt - 300_000)
          : since;
    if (state.firstSince === undefined || since < state.firstSince) state.firstSince = since;
    const rows: Array<Record<string, unknown>> = [];
    if (tables.has("session_message")) {
      const sessions = tables.has("session_v2") ? "session_v2" : "session";
      const sessionCols = tables.has(sessions) ? columns(sessions) : new Set<string>();
      const forks = sessionCols.has("fork_session_id");
      const hasDir = sessionCols.has("directory");
      const needJoin = forks || hasDir;
      rows.push(
        ...db
          .prepare(
            `SELECT message.id AS id, message.time_created AS at, json_extract(message.data, '$.model.id') AS model, ${hasDir ? "session.directory AS dir," : ""} ${usage("message.data")}
             FROM session_message AS message
             ${needJoin ? `JOIN ${sessions} AS session ON session.id = message.session_id` : ""}
             WHERE message.type = 'assistant' AND message.time_created >= ?
             ${forks ? "AND (session.fork_session_id IS NULL OR message.time_created >= session.time_created)" : ""}`,
          )
          .all(querySince),
      );
    }
    if (tables.has("message")) {
      rows.push(
        ...db
          .prepare(
            `SELECT id, time_created AS at, json_extract(data, '$.modelID') AS model, ${usage("data")}
             FROM message WHERE json_extract(data, '$.role') = 'assistant' AND time_created >= ?`,
          )
          .all(querySince),
      );
    }
    if (!state.opencodeMsgTokens) state.opencodeMsgTokens = new Map();
    const msgTokens = state.opencodeMsgTokens;
    let maxAt = state.lastOpencodeAt ?? 0;
    let minIncompleteAt = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      const key = String(row.id);
      const rawAt = typeof row.at === "number" && Number.isFinite(row.at) ? row.at : 0;
      const cached = num(row["cache.read"]);
      const output = num(row.output) + num(row.reasoning);
      const total = num(row.input) + num(row["cache.write"]) + cached + output;
      if (total <= 0) {
        if (rawAt > 0 && rawAt < minIncompleteAt) minIncompleteAt = rawAt;
        continue;
      }
      if (rawAt > maxAt) maxAt = rawAt;
      const iso = museTime(row.at);
      const model = typeof row.model === "string" && row.model ? row.model : "opencode";
      const dir = typeof row.dir === "string" ? row.dir : undefined;
      if (seen.has(key)) {
        const prev = msgTokens.get(key);
        if (!prev || total <= prev.total) continue;
        const delta = {
          total: total - prev.total,
          cached: Math.max(0, cached - prev.cached),
          output: Math.max(0, output - prev.output),
        };
        count(state.tally, iso ?? prev.at, model, delta);
        if (dir) countFolder(state, iso ?? prev.at, dir, delta);
        prev.total = total;
        prev.cached = Math.max(prev.cached, cached);
        prev.output = Math.max(prev.output, output);
        continue;
      }
      seen.add(key);
      state.keys.add(key);
      msgTokens.set(key, { at: iso, model, total, cached, output });
      const tokens = { total, cached, output };
      count(state.tally, iso, model, tokens);
      if (dir) countFolder(state, iso, dir, tokens);
    }
    if (minIncompleteAt < Number.POSITIVE_INFINITY) state.lastOpencodeAt = Math.min(maxAt || minIncompleteAt, minIncompleteAt);
    else if (maxAt > 0) state.lastOpencodeAt = maxAt;
    state.lastOpencodeCount = totalRows;
    ok = true;
  } catch {
    /* unreadable, mid-migration or an unknown layout; counted on the next pass */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
  return ok;
}

// ------------------------------------------------------------------ the ledger

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Midnight at the start of a YYYY-MM-DD day, local time. */
function startOf(day: string): number {
  const [year, month, date] = day.split("-").map(Number);
  return new Date(year, month - 1, date).getTime();
}

/** The `count` days ending on `now`'s, oldest first, as YYYY-MM-DD. */
function lastDays(now: Date, count: number): string[] {
  const days: string[] = [];
  for (let back = count - 1; back >= 0; back -= 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back);
    days.push(dayOf(day));
  }
  return days;
}

/** A ledger file as read, keeping only well-formed days and numbers. */
function cleanLedger(value: unknown): Ledger {
  const ledger: Ledger = { scanned: {}, days: {} };
  if (!value || typeof value !== "object") return ledger;
  const record = value as { scanned?: unknown; days?: unknown; folders?: unknown; zone?: unknown };
  if (!record.days || typeof record.days !== "object") return ledger;
  if (typeof record.zone === "string" && record.zone) ledger.zone = record.zone;
  if (typeof record.scanned === "string" && DAY.test(record.scanned)) {
    // 2.3.0 kept one day for every CLI it read then, each of which has an entry in `days`.
    for (const id of Object.keys(record.days)) ledger.scanned[id] = record.scanned;
  } else if (record.scanned && typeof record.scanned === "object") {
    for (const [id, day] of Object.entries(record.scanned)) if (typeof day === "string" && DAY.test(day)) ledger.scanned[id] = day;
  }
  for (const [id, days] of Object.entries(record.days as Record<string, unknown>)) {
    if (!days || typeof days !== "object") continue;
    const into: Ledger["days"][string] = {};
    for (const [day, models] of Object.entries(days as Record<string, unknown>)) {
      if (!DAY.test(day) || !models || typeof models !== "object") continue;
      const kept: Record<string, Tokens> = {};
      for (const [model, tokens] of Object.entries(models as Record<string, Record<string, unknown> | null>)) {
        if (!tokens || typeof tokens !== "object" || !num(tokens.total)) continue;
        kept[model] = { total: num(tokens.total), cached: num(tokens.cached), output: num(tokens.output) };
      }
      if (Object.keys(kept).length) into[day] = kept;
    }
    ledger.days[id] = into;
  }
  if (record.folders && typeof record.folders === "object" && !Array.isArray(record.folders)) {
    const cleanFolders: Record<string, Record<string, Tokens>> = {};
    for (const [day, map] of Object.entries(record.folders as Record<string, unknown>)) {
      if (!DAY.test(day) || !map || typeof map !== "object" || Array.isArray(map)) continue;
      const kept: Record<string, Tokens> = {};
      for (const [folder, tokens] of Object.entries(map as Record<string, Record<string, unknown> | null>)) {
        const clean = normalizeFolderKey(folder);
        if (!clean || !tokens || typeof tokens !== "object" || !num(tokens.total)) continue;
        kept[clean] = { total: num(tokens.total), cached: num(tokens.cached), output: num(tokens.output) };
      }
      if (Object.keys(kept).length) cleanFolders[day] = kept;
    }
    if (Object.keys(cleanFolders).length) ledger.folders = cleanFolders;
  }
  return ledger;
}

/** Attribute recorded per-day folder tokens to configured workspaces via longest-prefix match. */
export function aggregateWorkspaceUsage(
  folders: Record<string, Record<string, Tokens>> | undefined,
  workspaces: ReadonlyArray<{ id: string; name: string; path: string }>,
  now: Date,
): WorkspaceUsageEntry[] {
  if (!folders || !Object.keys(folders).length) return [];
  const normWorkspaces = workspaces
    .map((ws) => ({ id: ws.id, name: ws.name, path: normalizeFolderKey(ws.path) }))
    .filter((ws) => ws.path)
    .sort((a, b) => b.path.length - a.path.length);
  const weekSet = new Set(lastDays(now, USAGE_DAYS));
  const todayKey = dayOf(now);
  const monthSet = new Set(lastDays(now, MONTH_DAYS));

  const buckets = new Map<string, WorkspaceUsageEntry>();
  const resolveBucket = (folderPath: string): WorkspaceUsageEntry => {
    const matched = normWorkspaces.find((ws) => folderPath === ws.path || folderPath.startsWith(`${ws.path}/`));
    const key = matched ? `ws:${matched.id}` : `dir:${folderPath}`;
    let entry = buckets.get(key);
    if (!entry) {
      entry = {
        workspaceId: matched ? matched.id : null,
        name: matched ? matched.name : path.basename(folderPath) || folderPath,
        path: matched ? matched.path : folderPath,
        periods: { today: zero(), week: zero(), month: zero(), all: zero() },
      };
      buckets.set(key, entry);
    }
    return entry;
  };

  for (const [day, byFolder] of Object.entries(folders)) {
    const isToday = day === todayKey;
    const isWeek = weekSet.has(day);
    const isMonth = monthSet.has(day);
    for (const [folder, tokens] of Object.entries(byFolder)) {
      if (!tokens.total) continue;
      const entry = resolveBucket(folder);
      add(entry.periods.all, tokens);
      if (isMonth) add(entry.periods.month, tokens);
      if (isWeek) add(entry.periods.week, tokens);
      if (isToday) add(entry.periods.today, tokens);
    }
  }

  return [...buckets.values()]
    .sort((a, b) => b.periods.week.total - a.periods.week.total || b.periods.all.total - a.periods.all.total)
    .slice(0, 10);
}

/** The first day with tokens in a CLI's ledger, or null. */
function firstDay(kept: Ledger["days"][string]): string | null {
  return (
    Object.keys(kept)
      .filter((day) => Object.values(kept[day]).some((tokens) => tokens.total > 0))
      .sort()[0] ?? null
  );
}

/** Weeks of bars for all time: back to the week of `since`, at most ALL_WEEKS. */
function weeksSince(since: string | null, now: Date): number {
  if (!since) return 1;
  const spanDays = Math.round((startOf(dayOf(now)) - startOf(since)) / 86_400_000) + 1;
  return Math.min(ALL_WEEKS, Math.max(1, Math.ceil(spanDays / 7)));
}

/** Each period's totals for one CLI, from its days in the ledger; all time in `weeks` columns. */
function periodsOf(kept: Ledger["days"][string], now: Date, weeks: number): Record<UsagePeriod, UsageSpan> {
  const dayTotal = (day: string) => Object.values(kept[day] ?? {}).reduce((sum, tokens) => sum + tokens.total, 0);
  const span = (days: string[], bars: number[]): UsageSpan => {
    const tokens = zero();
    const models = new Map<string, number>();
    for (const day of days) {
      for (const [model, used] of Object.entries(kept[day] ?? {})) {
        add(tokens, used);
        models.set(model, (models.get(model) ?? 0) + used.total);
      }
    }
    return { tokens, models: [...models].map(([model, total]) => ({ model, total })).sort((a, b) => b.total - a.total), bars };
  };
  const week = lastDays(now, USAGE_DAYS);
  const month = lastDays(now, MONTH_DAYS);
  const weekBars = week.map(dayTotal);
  // A column per 7 days, the last one ending today.
  const allDays = lastDays(now, weeks * 7).map(dayTotal);
  const allBars = Array.from({ length: weeks }, (_, column) => allDays.slice(column * 7, column * 7 + 7).reduce((sum, value) => sum + value, 0));
  return {
    today: span(week.slice(-1), weekBars),
    week: span(week, weekBars),
    month: span(month, month.map(dayTotal)),
    all: span(Object.keys(kept), allBars),
  };
}

/** A map with nothing inherited, so a name like `toString` or `__proto__` is a key like any other. */
export const bare = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Combines this machine's daily token counts with paired machines' without altering any input
 * ledger. Models' names come from other computers and from the models themselves, so they are only
 * ever keys of maps that inherit nothing: one called `toString` or `__proto__` counts like any
 * other, and nothing it is added to is a function every object shares.
 */
export function mergeUsageDays(own: UsageDays, peers: ReadonlyArray<UsageDays>): UsageDays {
  const out: UsageDays = bare();
  for (const ledger of [own, ...peers]) {
    for (const [sourceId, days] of Object.entries(ledger)) {
      // No CLI is called these.
      if (UNSAFE_KEYS.has(sourceId) || !days || typeof days !== "object") continue;
      for (const [day, models] of Object.entries(days)) {
        if (!DAY.test(day) || !models || typeof models !== "object") continue;
        for (const [model, tokens] of Object.entries(models)) {
          if (!tokens || typeof tokens !== "object" || !num(tokens.total)) continue;
          if (!Object.hasOwn(out, sourceId)) out[sourceId] = bare();
          const intoSource = out[sourceId];
          if (!Object.hasOwn(intoSource, day)) intoSource[day] = bare();
          const intoDay = intoSource[day];
          if (!Object.hasOwn(intoDay, model)) intoDay[model] = zero();
          add(intoDay[model], { total: num(tokens.total), cached: num(tokens.cached), output: num(tokens.output) });
        }
      }
    }
  }
  return out;
}

function latestIso(values: ReadonlyArray<string | null | undefined>): string | null {
  let bestTime = Number.NEGATIVE_INFINITY;
  let bestIso: string | null = null;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (!Number.isNaN(ms) && ms > bestTime) {
      bestTime = ms;
      bestIso = value;
    }
  }
  return bestIso;
}

// ------------------------------------------------------------------ the scanner

interface Source {
  id: string;
  roots: string[];
  pattern: RegExp;
  depth: number;
  /** Logs that only grow are read line by line from where the last pass stopped. */
  lines?: (state: FileState, line: string) => void;
  whole?: (state: FileState, text: string) => void;
  /** A SQLite database is read again whole when it changes, from `since` (ms) on; false skips caching failed reads. */
  db?: (state: FileState, file: string, stat: Stamp, since: number) => boolean;
}

export class UsageScanner {
  private readonly files = new Map<string, FileState>();
  /** Claude Code message ids counted so far, across files. */
  private readonly claudeSeen = new Set<string>();
  /** Muse record ids counted so far, across a session and its child sessions. */
  private readonly museSeen = new Set<string>();
  /** Antigravity message ids counted so far, across conversation databases. */
  private readonly agySeen = new Set<string>();
  /** OpenCode message ids counted so far, across its tables and databases. */
  private readonly opencodeSeen = new Set<string>();
  /** Copilot call ids counted so far, across a session and its forks. */
  private readonly copilotSeen = new Set<string>();
  private readonly sources: Source[];
  private readonly now: () => Date;
  /** Where the ledger is kept; without one it lasts only as long as this scanner. */
  private readonly ledgerFile: string | null;
  /** The least time between two writes of the ledger while counts keep growing; 0 writes after every pass that found more. */
  private readonly ledgerEveryMs: number;
  private readonly onChanged?: () => void;
  private readonly workspaces?: () => ReadonlyArray<{ id: string; name: string; path: string }>;
  private ledger: Ledger | null = null;
  private lastLocalAt: Record<string, string> = {};
  /** The last pass's result and when it ended, for callers that don't need a newer one. */
  private last: { summary: UsageSummary; at: number } | null = null;
  private ledgerDirty = false;
  private ledgerWrittenAt = 0;
  private ledgerTimer: NodeJS.Timeout | null = null;

  constructor(
    home: string,
    {
      now = () => new Date(),
      env = process.env,
      ledger = null,
      ledgerEveryMs = 0,
      onChanged,
      workspaces,
    }: {
      now?: () => Date;
      env?: NodeJS.ProcessEnv;
      ledger?: string | null;
      ledgerEveryMs?: number;
      onChanged?: () => void;
      workspaces?: () => ReadonlyArray<{ id: string; name: string; path: string }>;
    } = {},
  ) {
    this.now = now;
    this.ledgerFile = ledger;
    this.ledgerEveryMs = ledgerEveryMs;
    this.onChanged = onChanged;
    this.workspaces = workspaces;
    const claudeRoots = (env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR.split(",") : [path.join(home, ".claude"), path.join(home, ".config", "claude")]).map((root) =>
      path.join(root.trim(), "projects"),
    );
    const geminiHome = path.join(env.GEMINI_CLI_HOME || home, ".gemini");
    const dataHome = env.XDG_DATA_HOME || path.join(home, ".local", "share");
    this.sources = [
      { id: "claude", roots: claudeRoots, pattern: /\.jsonl$/, depth: 3, lines: (state, line) => claudeLine(state, line, this.claudeSeen) },
      { id: "codex", roots: [path.join(env.CODEX_HOME || path.join(home, ".codex"), "sessions")], pattern: /\.jsonl$/, depth: 4, lines: codexLine },
      { id: "grok", roots: [path.join(home, ".grok", "sessions")], pattern: /^usage\.json$/, depth: 2, whole: grokFile },
      {
        id: "agy",
        roots: [path.join(geminiHome, "antigravity-cli", "conversations"), path.join(geminiHome, "antigravity", "conversations")],
        pattern: /\.db$/,
        depth: 1,
        db: (state, file, stat) => agyDb(state, file, new Date(stat.mtimeMs).toISOString(), this.agySeen, (keys) => this.forget(keys)),
      },
      { id: "gemini", roots: [path.join(geminiHome, "tmp")], pattern: /^session-.*\.json$/, depth: 2, whole: geminiFile },
      { id: "kimi", roots: [path.join(env.KIMI_CODE_HOME || path.join(home, ".kimi-code"), "sessions")], pattern: /^wire\.jsonl$/, depth: 5, lines: kimiLine },
      {
        id: "muse",
        roots: [path.join(dataHome, "muse", "sessions")],
        pattern: /^session\.jsonl$/,
        depth: 6,
        lines: (state, line) => museLine(state, line, this.museSeen),
      },
      {
        id: "opencode",
        // `opencode.db`, or `opencode-<channel>.db` for a beta or preview build.
        roots: [path.join(dataHome, "opencode")],
        pattern: /^opencode(-[\w.-]+)?\.db$/,
        depth: 0,
        db: (state, file, _stat, since) => opencodeDb(state, file, since, this.opencodeSeen, (keys) => this.forget(keys)),
      },
      {
        id: "copilot",
        roots: [path.join(env.COPILOT_HOME || path.join(home, ".copilot"), "session-state")],
        pattern: /^events\.jsonl$/,
        depth: 1,
        lines: (state, line) => copilotLine(state, line, this.copilotSeen),
      },
    ];
  }

  /** Lets go of ids a file counted, before it is read again or once it is gone. */
  private forget(keys: Iterable<string>): void {
    for (const key of keys) {
      for (const seen of [this.claudeSeen, this.museSeen, this.agySeen, this.opencodeSeen, this.copilotSeen]) seen.delete(key);
    }
  }

  private seenSetFor(sourceId: string): Set<string> {
    return sourceId === "agy" ? this.agySeen : this.opencodeSeen;
  }

  /** Only one pass at a time; callers during a pass get its result. */
  private pass: Promise<UsageSummary> | null = null;

  /**
   * Reads the logs again. With `maxAgeMs`, a pass that ended no longer ago than that is answered
   * with instead: several things ask within the same seconds (the window, plan limits, Viby), and
   * none of them needs counts newer than the others'.
   */
  scan(options: { maxAgeMs?: number } = {}): Promise<UsageSummary> {
    if (this.pass) return this.pass;
    if (options.maxAgeMs && this.last && Date.now() - this.last.at <= options.maxAgeMs) return Promise.resolve(this.last.summary);
    this.pass = this.scanNow().finally(() => {
      this.pass = null;
    });
    return this.pass;
  }

  /**
   * This machine's own daily token counts and latest call timestamps, as the last pass left them.
   * It reads the logs itself only when nothing has for longer than the window's minute (or ever):
   * what asks for this is told by a pass that counts grew, and a pass of its own would tell it again.
   */
  async snapshot(): Promise<UsageLocalSnapshot> {
    await this.scan({ maxAgeMs: SNAPSHOT_MAX_AGE_MS });
    const ledger = this.loadLedger();
    return {
      days: mergeUsageDays(ledger.days, []),
      lastAt: { ...this.lastLocalAt },
      ...(ledger.zone ? { zone: ledger.zone } : {}),
    };
  }

  /** Writes the ledger now if a pass changed it since it was last written (at quit, say). */
  flush(): void {
    if (this.ledgerTimer) clearTimeout(this.ledgerTimer);
    this.ledgerTimer = null;
    if (!this.ledgerDirty || !this.ledgerFile || !this.ledger) return;
    this.ledgerDirty = false;
    this.ledgerWrittenAt = Date.now();
    try {
      writeJson(this.ledgerFile, this.ledger);
    } catch {
      // Kept in memory; written with the next pass that finds more, or the next flush.
      this.ledgerDirty = true;
    }
  }

  /** The ledger changed: written now, or once `ledgerEveryMs` have passed since it last was. */
  private saveLedger(): void {
    if (!this.ledgerFile) return;
    this.ledgerDirty = true;
    const wait = this.ledgerWrittenAt + this.ledgerEveryMs - Date.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    if (this.ledgerTimer) return;
    this.ledgerTimer = setTimeout(() => {
      this.ledgerTimer = null;
      this.flush();
    }, wait);
    this.ledgerTimer.unref();
  }

  /**
   * Scans this machine's logs, then pools in paired machines' synced daily counts at read time.
   * Local `usage-days.json` and plan rate limits stay strictly this machine's own.
   */
  async scanPooled(input: { peers: ReadonlyArray<PeerUsageInput>; waitingNames?: readonly string[]; maxAgeMs?: number }): Promise<UsageSummary> {
    const local = await this.scan({ maxAgeMs: input.maxAgeMs });
    const waiting = input.waitingNames?.length ? { waitingMachines: [...input.waitingNames] } : {};
    if (!input.peers.length) return { ...local, ...waiting };
    const combined = mergeUsageDays(
      this.loadLedger().days,
      input.peers.map((peer) => peer.days),
    );
    const knownOrder = this.sources.map((source) => source.id);
    // A CLI this version doesn't count yet, on a paired machine that does. Only a few: the rows are another computer's say-so.
    const extraIds = Object.keys(combined)
      .filter((id) => !knownOrder.includes(id))
      .sort()
      .slice(0, MAX_EXTRA_SOURCES);
    const localById = new Map(local.sources.map((source) => [source.id, source]));
    const found: Array<Omit<UsageSource, "periods">> = [];
    for (const id of [...knownOrder, ...extraIds]) {
      const kept = combined[id] ?? {};
      const first = firstDay(kept);
      const own = localById.get(id);
      const liveLimits = own?.limits ?? [];
      if (!first && !liveLimits.length) continue;
      found.push({
        id,
        since: first,
        limits: liveLimits,
        limitsAt: own?.limitsAt ?? null,
        lastAt: latestIso([own?.lastAt, ...input.peers.map((peer) => peer.lastAt?.[id])]),
      });
    }
    const now = new Date(local.scannedAt);
    const weeks = weeksSince(
      found
        .map((source) => source.since)
        .filter((day): day is string => day !== null)
        .sort()[0] ?? null,
      now,
    );
    const sources: UsageSource[] = found.map((source) => ({ ...source, periods: periodsOf(combined[source.id] ?? {}, now, weeks) }));
    return {
      sources,
      scannedAt: local.scannedAt,
      ...(local.byWorkspace?.length ? { byWorkspace: local.byWorkspace } : {}),
      pooledMachines: input.peers.map((peer) => peer.name),
      ...waiting,
    };
  }

  private loadLedger(): Ledger {
    this.ledger ??= cleanLedger(this.ledgerFile ? readJson<unknown>(this.ledgerFile, null) : null);
    return this.ledger;
  }

  private async scanNow(): Promise<UsageSummary> {
    const now = this.now();
    const today = dayOf(now);
    const ledger = this.loadLedger();
    const windowStart = startOf(lastDays(now, USAGE_DAYS)[0]);
    let changed = false;
    const zone = currentZone();
    // Another time zone since the last pass: what each file was read as is in the old one's days.
    // Those files are read again, and the days they fill are counted from nothing, not "only grows".
    const moved = Boolean(ledger.zone && zone && ledger.zone !== zone);
    if (moved) {
      for (const state of this.files.values()) this.forget(state.keys);
      this.files.clear();
    }
    if (zone && ledger.zone !== zone) {
      ledger.zone = zone;
      changed = true;
    }
    const live = new Set<string>();
    const found: Array<Omit<UsageSource, "periods">> = [];
    const nextLastAt: Record<string, string> = {};
    const scannedFolders = new Map<string, Map<string, Tokens>>();

    for (const source of this.sources) {
      // The days since the last pass may have grown while VibeForge was closed, so they are read
      // again in full; a CLI's first pass reads every log it still keeps.
      const last = ledger.scanned[source.id];
      const since = last ? Math.min(windowStart, startOf(last)) : 0;
      if (last !== today) changed = true;
      ledger.scanned[source.id] = today;
      const days = new Map<string, Map<string, Tokens>>();
      let limits: FileState["limits"] = null;
      let lastAt = 0;
      for (const root of source.roots) {
        for (const { file, stat } of await recentFiles(root, source.pattern, since, source.depth, Boolean(source.db))) {
          live.add(file);
          const { state, didRead } = await this.read(source, file, stat, since);
          if (didRead) await breathe();
          lastAt = Math.max(lastAt, stat.mtimeMs);
          if (state.limits && (!limits || state.limits.at > limits.at)) limits = state.limits;
          for (const [day, models] of state.tally) {
            const into = days.get(day) ?? new Map<string, Tokens>();
            for (const [model, tokens] of models) {
              const sum = into.get(model) ?? zero();
              add(sum, tokens);
              into.set(model, sum);
            }
            days.set(day, into);
          }
          if (state.folderTally) {
            for (const [day, byFolder] of state.folderTally) {
              const intoDay = scannedFolders.get(day) ?? new Map<string, Tokens>();
              for (const [folder, tokens] of byFolder) {
                const sum = intoDay.get(folder) ?? zero();
                add(sum, tokens);
                intoDay.set(folder, sum);
              }
              scannedFolders.set(day, intoDay);
            }
          }
        }
      }
      ledger.days[source.id] ??= {};
      const kept = ledger.days[source.id];
      // The week's days, whose logs are all still there, are counted again; older ones stay.
      if (moved) for (const day of Object.keys(kept)) if (startOf(day) >= windowStart) delete kept[day];
      for (const [day, models] of days) {
        kept[day] ??= {};
        const into = kept[day];
        for (const [model, tokens] of models) {
          // A day's count only grows: a smaller one means its logs were cleared, not that tokens came back.
          if (tokens.total <= (into[model]?.total ?? 0)) continue;
          into[model] = { ...tokens };
          changed = true;
        }
      }
      const isoLastAt = lastAt ? new Date(lastAt).toISOString() : null;
      if (isoLastAt) nextLastAt[source.id] = isoLastAt;
      const first = firstDay(kept);
      const liveLimits = (limits?.limits ?? []).filter((limit) => !limit.resetsAt || Date.parse(limit.resetsAt) > now.getTime());
      if (!first && !liveLimits.length) continue;
      found.push({
        id: source.id,
        since: first,
        // A limit that has reset since it was written says nothing any more.
        limits: liveLimits,
        limitsAt: liveLimits.length ? (limits?.at ?? null) : null,
        lastAt: isoLastAt,
      });
    }
    // Merge scanned folder token totals into the ledger (monotonic per day/folder, reset on timezone move).
    if (scannedFolders.size) {
      ledger.folders ??= {};
      if (moved) for (const day of Object.keys(ledger.folders)) if (startOf(day) >= windowStart) delete ledger.folders[day];
      for (const [day, byFolder] of scannedFolders) {
        ledger.folders[day] ??= {};
        const into = ledger.folders[day];
        for (const [folder, tokens] of byFolder) {
          if (tokens.total <= (into[folder]?.total ?? 0)) continue;
          into[folder] = { ...tokens };
          changed = true;
        }
      }
    }
    // Every CLI's all-time bars go back as far as the oldest one's, so their columns line up.
    const weeks = weeksSince(found.map((source) => source.since).filter((day): day is string => day !== null).sort()[0] ?? null, now);
    const sources: UsageSource[] = found.map((source) => ({ ...source, periods: periodsOf(ledger.days[source.id], now, weeks) }));
    const byWorkspace = aggregateWorkspaceUsage(ledger.folders, this.workspaces?.() ?? [], now);

    // Forget files that fell out of the window; their days are in the ledger.
    for (const [file, state] of this.files) {
      if (live.has(file)) continue;
      this.forget(state.keys);
      this.files.delete(file);
    }
    this.lastLocalAt = nextLastAt;
    const summary: UsageSummary = {
      sources,
      scannedAt: now.toISOString(),
      ...(byWorkspace.length ? { byWorkspace } : {}),
    };
    this.last = { summary, at: Date.now() };
    if (changed) {
      this.saveLedger();
      this.onChanged?.();
    }
    return summary;
  }

  private async read(source: Source, file: string, stat: Stamp, since: number): Promise<{ state: FileState; didRead: boolean }> {
    let state = this.files.get(file);
    if (state && state.size === stat.size && state.mtimeMs === stat.mtimeMs) return { state, didRead: false };
    const prev = state;
    const prevKeys = prev ? [...prev.keys] : [];
    const fresh = (): FileState => ({ size: 0, mtimeMs: 0, offset: 0, tally: new Map(), keys: new Set(), model: "", limits: null });
    const resetDb = Boolean(source.db && prev && stat.size < prev.size);
    if (!state || source.whole || resetDb || (!source.db && stat.size < state.offset)) {
      this.forget(prevKeys);
      state = fresh();
    }
    try {
      if (source.db) {
        const ok = source.db(state, file, stat, since);
        if (!ok) {
          // Do not cache an empty 0-token reading on SQLITE_BUSY / locked DB; restore previous keys and retry next pass.
          const seen = this.seenSetFor(source.id);
          if (seen) for (const key of prevKeys) seen.add(key);
          return { state: prev ?? fresh(), didRead: true };
        }
      } else if (source.whole) {
        source.whole(state, await fs.promises.readFile(file, "utf8"));
      } else if (source.lines && stat.size > state.offset) {
        const lines = source.lines;
        const into = state;
        await readLines(file, into, stat.size, (line) => lines(into, line));
      }
      state.size = stat.size;
      state.mtimeMs = stat.mtimeMs;
      this.files.set(file, state);
    } catch {
      /* unreadable now; counted as it was */
    }
    return { state, didRead: true };
  }
}
