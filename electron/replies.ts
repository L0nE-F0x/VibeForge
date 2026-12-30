import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { arrivalIn, showsArrival, type Arrival } from "../src/core/arrivals.js";
import {
  agyDir,
  answerTo,
  asksFor,
  claudeConfigRoots,
  claudeLogCwd,
  claudeProjectDir,
  codexDayDir,
  codexLogCwd,
  copilotLogCwd,
  copilotRoots,
  grokSessionsDir,
  grokTurn,
  kimiHomeDirs,
  kimiStateCwd,
  lastReplyIn,
  logRows,
  marksTurn,
  opencodeTurn,
  rowTime,
  startsTurn,
  turnFor,
  turnThatTook,
  type LogRow,
  type ReplyLog,
  type ReplyOf,
  type TakenBy,
  type Turn,
} from "../src/core/replies.js";
import { sessionIdOf } from "../src/core/session-ids.js";
import { codexDelegated, codexThread } from "../src/core/swarm-logs.js";

// These run in Electron's main process, which relays every terminal byte, for as long as an
// answer is awaited: up to half an hour, or all night for a question, several at once. So logs are
// read with fs.promises, each from where the last poll stopped; a log that hasn't grown keeps the
// turn made of it; and a folder is listed again only once it has changed. Each line is parsed
// once, as it arrives, and the rows a turn starts and ends with are kept however much a long turn
// writes after them.

const POLL_MS = 700;
/** The answer to a question can take hours, so after this long its logs are looked at this seldom. */
const SLOW_AFTER_MS = 10 * 60 * 1000;
const SLOW_POLL_MS = 5000;
const TIMEOUT_MS = 30 * 60 * 1000;
/** A log changed this long before the prompt may still be the session it lands in. */
export const RECENT_MS = 10 * 60 * 1000;
/** Existing logs are read from this far before their end, which covers a prompt written just before watching began. */
const LOOKBACK_BYTES = 256 * 1024;
const KEEP_BYTES = 4 * 1024 * 1024;
/** The furthest a log is read back for something that was sent a while ago. */
const SENT_BYTES = 16 * 1024 * 1024;
/** A file's modified time and a log's own times can be a little behind the clock here. */
const SLACK_MS = 1000;
/** The start of a log, where the CLIs write the folder the session runs in. */
const HEAD_BYTES = 32 * 1024;
/** Codex writes its instructions and tools before the first message, some 90 KB in. */
const CODEX_HEAD_BYTES = 256 * 1024;
/**
 * A folder changed this recently is listed again on every look: an entry added within the same
 * tick of the file system's clock would leave its modified time as it was.
 */
const SETTLE_MS = 2000;
/** The most folder listings kept; past that they are all let go. */
const MAX_LISTINGS = 4000;

const listings = new Map<string, { mtimeMs: number; entries: fs.Dirent[] }>();

/** A folder's entries, read again only when the folder has changed since the last look. */
export async function list(dir: string): Promise<fs.Dirent[]> {
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.promises.stat(dir)).mtimeMs;
  } catch {
    listings.delete(dir);
    return [];
  }
  const kept = listings.get(dir);
  if (kept && kept.mtimeMs === mtimeMs) return kept.entries;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  if (Date.now() - mtimeMs > SETTLE_MS) {
    if (listings.size >= MAX_LISTINGS) listings.clear();
    listings.set(dir, { mtimeMs, entries });
  } else {
    listings.delete(dir);
  }
  return entries;
}

export async function subdirs(dir: string): Promise<string[]> {
  return (await list(dir)).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name));
}

export async function mtime(file: string): Promise<number> {
  try {
    return (await fs.promises.stat(file)).mtimeMs;
  } catch {
    return 0;
  }
}

async function recentFile(file: string, since: number): Promise<boolean> {
  const changed = await mtime(file);
  return changed > 0 && changed >= since - RECENT_MS;
}

/** Up to `length` bytes of a file from its start, as text; null when it can't be read. */
export async function readStart(file: string, length: number): Promise<string | null> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, "r");
    const buffer = Buffer.alloc(Math.min(length, (await handle.stat()).size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * A log read as it grows: its whole lines as rows (the last KEEP_BYTES of them, and every row a turn
 * starts with that the caller asked to keep), then what follows the last one.
 */
export interface Tail {
  /** The size at the last read; -1 until a read succeeds. */
  size: number;
  /** Where the next read starts, usually the end of the last whole line. */
  offset: number;
  /** A record larger than the entire history window is still being written. */
  skipping: boolean;
  rows: LogRow[];
  /** Each row's length, beside it; 0 for a row kept past the window. */
  sizes: number[];
  /** The rows' length, those kept past the window left out. */
  bytes: number;
  rest: string;
  /** What was made of the rows at the last read, kept while the log doesn't grow. */
  turn: Turn | null;
}

export const newTail = (): Tail => ({ size: -1, offset: 0, skipping: false, rows: [], sizes: [], bytes: 0, rest: "", turn: null });

/** The rows read so far, with the line still being written if it already reads as one. */
export const rowsIn = (tail: Tail): LogRow[] => (tail.rest.trim() ? [...tail.rows, ...logRows(tail.rest)] : tail.rows);

/** Whether to hold on to a row when older ones are let go; `next` is the row after it. */
type Keep = (row: LogRow, next?: LogRow) => boolean;

/** Let the oldest rows go past `most` bytes, except those `keep` holds on to (a turn's prompt). */
function trim(tail: Tail, keep: Keep, most: number): void {
  if (tail.bytes <= most) return;
  const held: LogRow[] = [];
  let at = 0;
  for (; at < tail.rows.length && tail.bytes > most; at += 1) {
    const size = tail.sizes[at];
    if (size === 0 || keep(tail.rows[at], tail.rows[at + 1])) held.push(tail.rows[at]);
    tail.bytes -= size;
  }
  tail.rows = [...held, ...tail.rows.slice(at)];
  tail.sizes = [...held.map(() => 0), ...tail.sizes.slice(at)];
}

/**
 * Reads what a log gained since the last call; true when there was any. A first read starts
 * `back` bytes before the end, and so does one of a log cut shorter than before. `keep` names rows
 * to hold on to when older ones are let go, past `most` bytes.
 */
export async function follow(file: string, tail: Tail, back: number, keep: Keep = () => false, most = KEEP_BYTES): Promise<boolean> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(file, "r");
    const size = (await handle.stat()).size;
    if (size === tail.size) return false;
    if (tail.size < 0 || size < tail.size) Object.assign(tail, newTail(), { offset: Math.max(0, size - back) });

    // A build or tool can append far more than our window between two polls. Read in slices
    // and trim as we go, retaining prompt markers even if the answer is many slices later.
    let position = tail.offset;
    const buffer = Buffer.allocUnsafe(Math.min(LOOKBACK_BYTES, size - position));
    let parts: Buffer[] = [];
    while (position < size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (!bytesRead) break;
      const bytes = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let nl = bytes.indexOf(10); nl !== -1; nl = bytes.indexOf(10, start)) {
        const length = position + nl - tail.offset;
        if (!tail.skipping && length <= SENT_BYTES) {
          const piece = bytes.subarray(start, nl);
          const [row] = logRows((parts.length ? Buffer.concat([...parts, piece]) : piece).toString("utf8"));
          if (row) {
            tail.rows.push(row);
            tail.sizes.push(length + 1);
            tail.bytes += length + 1;
          }
        }
        parts = [];
        tail.skipping = false;
        start = nl + 1;
        tail.offset = position + start;
      }
      position += bytesRead;
      if (tail.skipping || position - tail.offset > SENT_BYTES) {
        // Never keep re-reading an unbounded partial record or parse its suffix as a new row.
        parts = [];
        tail.skipping = true;
        tail.offset = position;
      } else if (start < bytesRead) {
        // Copy only the unfinished bytes. The next read reuses the buffer, possibly mid-character.
        parts.push(Buffer.from(bytes.subarray(start)));
      }
      trim(tail, keep, most);
    }
    tail.size = position;
    tail.rest = parts.length ? Buffer.concat(parts).toString("utf8") : "";
    return true;
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Follows a log for one message: the first read goes back to when that was sent, however much was
 * written since, and between looks only the rows `keep` names and the newest others are held on
 * to, as it can go on for hours.
 */
async function followSent(file: string, tail: Tail, since: number, keep: Keep): Promise<boolean> {
  if (tail.size >= 0) return follow(file, tail, LOOKBACK_BYTES, keep, LOOKBACK_BYTES);
  for (let back = LOOKBACK_BYTES; ; back *= 4) {
    Object.assign(tail, newTail());
    await follow(file, tail, back, keep, SENT_BYTES);
    // Without any row the end of the log is one huge one; without any time (Grok Build) nothing tells how far back this is.
    const oldest = tail.rows.map(rowTime).find(Number.isFinite) ?? 0;
    if (back >= Math.min(tail.size, SENT_BYTES) || (tail.rows.length && oldest < since)) break;
  }
  trim(tail, keep, LOOKBACK_BYTES);
  return tail.size >= 0;
}

/** `.jsonl` files in `dir` changed lately, in listing order; `skip` leaves out files already known not to matter. */
export async function recentJsonl(dir: string, since: number, prefix = "", skip: (file: string) => boolean = () => false): Promise<string[]> {
  const files = (await list(dir))
    .map((entry) => entry.name)
    .filter((name) => name.endsWith(".jsonl") && name.startsWith(prefix))
    .map((name) => path.join(dir, name))
    .filter((file) => !skip(file));
  const recent = await Promise.all(files.map((file) => recentFile(file, since)));
  return files.filter((_, index) => recent[index]);
}

/** The files written in `cwd`, by the folder each one's first lines name; `cwdOk` remembers each answer. */
async function inCwd(files: string[], cwd: string, cwdOf: (head: string) => string | null, cwdOk: Map<string, boolean>): Promise<string[]> {
  for (const file of files) if (!cwdOk.has(file)) cwdOk.set(file, cwdOf((await readStart(file, HEAD_BYTES)) ?? "") === cwd);
  return files.filter((file) => cwdOk.get(file));
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** The most of Codex's day folders looked through for one run. */
const MAX_DAYS = 366;

/** A moment in every day from `since` to `until`, both included. */
function daysBetween(since: number, until: number): number[] {
  const days: number[] = [];
  for (let at = since; at < until && days.length < MAX_DAYS; at += DAY_MS) days.push(at);
  return [...days, until];
}

/** The last week, for Codex: a session stays in the folder of the day it began, however long it is open and however often resumed. */
const lastWeek = (): number[] => daysBetween(Date.now() - 6 * DAY_MS, Date.now());

/** Unique non-empty working directories to search (`cwd` plus optional `altCwd` when a shell moved). */
function uniqueCwds(cwd: string, altCwd?: string | null): string[] {
  const out = [cwd];
  if (altCwd && altCwd !== cwd) out.push(altCwd);
  return out;
}

/**
 * The session logs `kind` may have written in `cwd` (and optional `altCwd`) since `since`; `cwdOk`
 * remembers which files were checked. Codex keeps its logs by day: those of `days` are looked in,
 * today and yesterday unless given.
 */
async function logFiles(
  opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number },
  cwdOk: Map<string, boolean>,
  days = [Date.now(), Date.now() - DAY_MS],
): Promise<string[]> {
  if (opts.kind === "agy") return (await agyLogs(opts)).files;
  const cwds = uniqueCwds(opts.cwd, opts.altCwd);
  const all = new Set<string>();
  for (let i = 0; i < cwds.length; i += 1) {
    const dir = cwds[i];
    const checks = i === 0 ? cwdOk : cwdChecks(dir);
    for (const file of await logFilesOf({ ...opts, cwd: dir }, checks, days)) all.add(file);
    // In a folder reached through a link, most CLIs write down where that leads.
    const real = await fs.promises.realpath(dir).catch(() => dir);
    if (real !== dir) {
      for (const file of await logFilesOf({ ...opts, cwd: real }, cwdChecks(real), days)) all.add(file);
    }
  }
  return [...all];
}

/** Those that name exactly this folder. */
async function logFilesOf(opts: { kind: ReplyLog; home: string; cwd: string; since: number }, cwdOk: Map<string, boolean>, days: number[]): Promise<string[]> {
  const elsewhere = (file: string) => cwdOk.get(file) === false;
  if (opts.kind === "kimi") {
    const files: string[] = [];
    for (const base of kimiHomeDirs(opts.home)) {
      const root = path.join(base, "sessions");
      for (const folder of await subdirs(root)) {
        for (const session of await subdirs(folder)) {
          if (!cwdOk.has(session)) cwdOk.set(session, kimiStateCwd((await readStart(path.join(session, "state.json"), KEEP_BYTES)) ?? "") === opts.cwd);
          if (!cwdOk.get(session)) continue;
          const agents = await subdirs(path.join(session, "agents"));
          // "main" is the one the person talks to; the rest are the sub-agents it started.
          const main = agents.filter((agent) => path.basename(agent) === "main");
          for (const agent of main.length ? main : agents) {
            const file = path.join(agent, "wire.jsonl");
            if (await recentFile(file, opts.since)) files.push(file);
          }
        }
      }
    }
    return files;
  }
  if (opts.kind === "copilot") {
    const files: string[] = [];
    for (const root of copilotRoots(opts.home)) {
      for (const session of await subdirs(root)) {
        const file = path.join(session, "events.jsonl");
        if (!(await recentFile(file, opts.since))) continue;
        if (!cwdOk.has(session)) {
          const yaml = await readStart(path.join(session, "workspace.yaml"), 2048);
          const yamlCwd = yaml?.match(/^cwd:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, "");
          cwdOk.set(session, (yamlCwd ?? copilotLogCwd((await readStart(file, HEAD_BYTES)) ?? "")) === opts.cwd);
        }
        if (cwdOk.get(session)) files.push(file);
      }
    }
    return files;
  }
  if (opts.kind === "claude") {
    const roots = claudeConfigRoots(opts.home);
    const direct: string[] = [];
    const encoded = opts.cwd.replace(/[^A-Za-z0-9]/g, "-");
    for (const base of roots) {
      const dir = base === roots[0] ? claudeProjectDir(opts.home, opts.cwd) : path.join(base, "projects", encoded);
      if ((await mtime(dir)) > 0) direct.push(...(await recentJsonl(dir, opts.since)));
    }
    if (direct.length) return [...new Set(direct)];
    // A folder name Claude Code spells differently, or logs under another config root: find by cwd inside them.
    const files: string[] = [];
    for (const base of roots) {
      const root = path.join(base, "projects");
      for (const entry of await list(root)) files.push(...(await recentJsonl(path.join(root, entry.name), opts.since, "", elsewhere)));
    }
    return inCwd(files, opts.cwd, claudeLogCwd, cwdOk);
  }
  const folders = days.map((day) => codexDayDir(opts.home, new Date(day)));
  const files: string[] = [];
  for (const dir of new Set(folders)) files.push(...(await recentJsonl(dir, opts.since, "rollout-", elsewhere)));
  const own: string[] = [];
  for (const file of files) {
    if (cwdOk.has(file)) {
      if (cwdOk.get(file)) own.push(file);
      continue;
    }
    const head = (await readStart(file, CODEX_HEAD_BYTES)) ?? "";
    // Its first line isn't whole yet: next time.
    if (!head.includes("\n")) continue;
    // A sub-agent's thread is a log beside its parent's, some with the parent's prompt copied into them: never the session.
    const ok = codexLogCwd(head) === opts.cwd && !codexThread(logRows(head)[0])?.child && !codexDelegated(head);
    // Until its first message is written, it can't be told from one the person started: looked at again next time.
    if (!ok || /"(?:user_message|UserMessage)"/.test(head) || head.length >= CODEX_HEAD_BYTES) cwdOk.set(file, ok);
    if (ok) own.push(file);
  }
  return own;
}

/** The conversation an Antigravity transcript is of: `brain/<conversation>/.system_generated/logs/transcript_full.jsonl`. */
const agyId = (file: string): string => path.basename(path.resolve(file, "../../.."));

/**
 * The Antigravity transcripts written to since `since`. They don't say which folder they are from,
 * and Antigravity only keeps the newest conversation of each folder. So `newest` is the one it has
 * for `cwd`, and `files` can be from any folder, except those it has for another one.
 */
async function agyLogs(opts: { home: string; cwd: string; altCwd?: string | null; since: number }): Promise<{ files: string[]; newest: string | null }> {
  let known: Record<string, unknown> = {};
  try {
    known = (JSON.parse(await fs.promises.readFile(path.join(agyDir(opts.home), "cache", "last_conversations.json"), "utf8")) as Record<string, unknown> | null) ?? {};
  } catch {
    /* none yet, or being written: then only the words can tell */
  }
  const ownIds = new Set(uniqueCwds(opts.cwd, opts.altCwd).map((dir) => known[dir]).filter((id): id is string => typeof id === "string" && id.length > 0));
  const own = known[opts.cwd] ?? (opts.altCwd ? known[opts.altCwd] : undefined);
  const elsewhere = new Set(ownIds.size ? Object.values(known).filter((id): id is string => typeof id === "string" && !ownIds.has(id)) : []);
  const all = (await subdirs(path.join(agyDir(opts.home), "brain")))
    .filter((dir) => !elsewhere.has(path.basename(dir)))
    .map((dir) => path.join(dir, ".system_generated", "logs", "transcript_full.jsonl"));
  const changed = await Promise.all(all.map(mtime));
  const files = all.filter((_, index) => changed[index] >= opts.since - SLACK_MS);
  return { files, newest: files.find((file) => agyId(file) === own) ?? files.find((file) => ownIds.has(agyId(file))) ?? null };
}

/** Stat-keyed cache for OpenCode SQLite reads so rapid polls skip unchanged databases. */
const opencodeRowCache = new Map<string, { stamp: string; rows: LogRow[] }>();

async function fileStampTriplet(file: string): Promise<string> {
  const statPair = async (target: string) => {
    try {
      const st = await fs.promises.stat(target);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return "0:0";
    }
  };
  const [db, wal] = await Promise.all([statPair(file), statPair(`${file}-wal`)]);
  return `${db}|${wal}`;
}

/** Partition OpenCode rows by `sessionId` so parallel sessions in one folder never abort each other's turns. */
function groupOpencodeSessions(rows: readonly LogRow[]): Array<{ sessionId: string; rows: LogRow[] }> {
  const bySession = new Map<string, LogRow[]>();
  for (const row of rows) {
    const sid = typeof row.sessionId === "string" && row.sessionId ? row.sessionId : "_default";
    const bucket = bySession.get(sid) ?? [];
    bucket.push(row);
    bySession.set(sid, bucket);
  }
  return [...bySession.entries()]
    .map(([sessionId, list]) => ({ sessionId, rows: list, latest: list.reduce((max, r) => Math.max(max, Number(r.time) || 0), 0) }))
    .sort((a, b) => b.latest - a.latest)
    .map(({ sessionId, rows: list }) => ({ sessionId, rows: list }));
}

/** OpenCode SQLite databases in `$XDG_DATA_HOME/opencode` (or `~/.local/share/opencode`). */
async function opencodeRowsForCwd(
  home: string,
  cwd: string,
  since: number,
  altCwd?: string | null,
  sessionId?: string | null,
): Promise<LogRow[]> {
  const dataHome = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  const dir = path.join(dataHome, "opencode");
  const entries = (await list(dir)).filter((entry) => entry.isFile() && /^opencode(-[\w.-]+)?\.db$/.test(entry.name));
  const cwds = uniqueCwds(cwd, altCwd);
  const out: LogRow[] = [];
  for (const entry of entries) {
    const file = path.join(dir, entry.name);
    const stamp = await fileStampTriplet(file);
    const cacheKey = `${file}\0${cwds.join("\0")}\0${sessionId ?? ""}\0${Math.floor((since - RECENT_MS) / 60_000)}`;
    const cached = opencodeRowCache.get(cacheKey);
    if (cached && cached.stamp === stamp) {
      out.push(...cached.rows);
      continue;
    }
    const fileRows: LogRow[] = [];
    let db: DatabaseSync | null = null;
    try {
      const conn = new DatabaseSync(file, { readOnly: true });
      db = conn;
      const tables = new Set(conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => String(row.name)));
      const colsOf = (table: string) => new Set(conn.prepare(`PRAGMA table_info(${table})`).all().map((row) => String(row.name)));
      const sessionTable = tables.has("session_v2") ? "session_v2" : tables.has("session") ? "session" : null;
      const sessionCols = sessionTable ? colsOf(sessionTable) : new Set<string>();
      const dirCol = sessionCols.has("directory") ? "directory" : sessionCols.has("cwd") ? "cwd" : null;
      const sessionIds = new Set<string>();
      if (sessionId) {
        sessionIds.add(sessionId);
      } else if (sessionTable && dirCol) {
        const orderCol = sessionCols.has("time_updated") ? "time_updated" : sessionCols.has("time_created") ? "time_created" : null;
        const dirPlaceholders = cwds.map(() => "?").join(", ");
        const rows = db
          .prepare(`SELECT id FROM ${sessionTable} WHERE ${dirCol} IN (${dirPlaceholders})${orderCol ? ` ORDER BY ${orderCol} DESC` : ""} LIMIT 12`)
          .all(...cwds) as Array<{ id?: unknown }>;
        for (const r of rows) if (typeof r.id === "string") sessionIds.add(r.id);
      }
      const msgTable = tables.has("session_message") ? "session_message" : tables.has("message") ? "message" : null;
      if (!msgTable) continue;
      if (!sessionId && sessionTable && dirCol && !sessionIds.size) continue;
      const msgCols = colsOf(msgTable);
      const timeCol = msgCols.has("time_created") ? "time_created" : "created_at";
      const minAt = since - RECENT_MS;
      const roleExpr = msgCols.has("type") ? "type" : "json_extract(data, '$.role')";
      let filtered: Array<{ id?: unknown; session_id?: unknown; at?: unknown; role?: unknown; data?: unknown }>;
      if (sessionIds.size > 0 && msgCols.has("session_id")) {
        const sidList = [...sessionIds];
        const placeholders = sidList.map(() => "?").join(", ");
        filtered = db
          .prepare(
            `SELECT id, session_id, ${timeCol} AS at, ${roleExpr} AS role, data FROM ${msgTable} WHERE ${timeCol} >= ? AND session_id IN (${placeholders}) ORDER BY ${timeCol} ASC`,
          )
          .all(minAt, ...sidList) as Array<{ id?: unknown; session_id?: unknown; at?: unknown; role?: unknown; data?: unknown }>;
      } else {
        const msgRows = db
          .prepare(`SELECT id, session_id, ${timeCol} AS at, ${roleExpr} AS role, data FROM ${msgTable} WHERE ${timeCol} >= ? ORDER BY ${timeCol} ASC`)
          .all(minAt) as Array<{ id?: unknown; session_id?: unknown; at?: unknown; role?: unknown; data?: unknown }>;
        filtered = msgRows.filter((row) => !sessionIds.size || (typeof row.session_id === "string" && sessionIds.has(row.session_id)));
      }
      const partTable = tables.has("session_part") ? "session_part" : tables.has("part") ? "part" : null;
      const partsByMsg = new Map<string, string[]>();
      const wantedIds = filtered.map((row) => row.id).filter((id): id is string => typeof id === "string" && id.length > 0);
      if (partTable && wantedIds.length) {
        const partCols = colsOf(partTable);
        const orderSuffix = partCols.has("time_created") ? " ORDER BY time_created ASC" : "";
        const wantedSet = new Set(wantedIds);
        const partRows: Array<{ message_id?: unknown; data?: unknown }> = [];
        if (partCols.has("message_id")) {
          const uniqueIds = [...wantedSet];
          for (let offset = 0; offset < uniqueIds.length; offset += 400) {
            const chunk = uniqueIds.slice(offset, offset + 400);
            const placeholders = chunk.map(() => "?").join(", ");
            partRows.push(
              ...(db
                .prepare(`SELECT message_id, data FROM ${partTable} WHERE message_id IN (${placeholders})${orderSuffix}`)
                .all(...chunk) as Array<{ message_id?: unknown; data?: unknown }>),
            );
          }
        } else {
          partRows.push(
            ...(db.prepare(`SELECT message_id, data FROM ${partTable}${orderSuffix}`).all() as Array<{ message_id?: unknown; data?: unknown }>),
          );
        }
        for (const pr of partRows) {
          if (typeof pr.message_id !== "string" || typeof pr.data !== "string" || !wantedSet.has(pr.message_id)) continue;
          try {
            const parsed = JSON.parse(pr.data) as { type?: unknown; text?: unknown; content?: unknown };
            if (parsed.type === "reasoning" || parsed.type === "tool") continue;
            const piece = typeof parsed.text === "string" ? parsed.text : typeof parsed.content === "string" ? parsed.content : "";
            if (piece.trim()) {
              const bucket = partsByMsg.get(pr.message_id) ?? [];
              bucket.push(piece.trim());
              partsByMsg.set(pr.message_id, bucket);
            }
          } catch {
            /* skip unreadable part */
          }
        }
      }
      for (const row of filtered) {
        const id = typeof row.id === "string" ? row.id : "";
        const role = row.role === "user" ? "user" : row.role === "assistant" ? "assistant" : "";
        if (!role) continue;
        let dataObj: Record<string, unknown> = {};
        if (typeof row.data === "string") {
          try {
            dataObj = JSON.parse(row.data) as Record<string, unknown>;
          } catch {
            dataObj = {};
          }
        }
        const fromParts = id ? (partsByMsg.get(id) ?? []).join("\n\n") : "";
        const fallbackText =
          typeof dataObj.content === "string"
            ? dataObj.content
            : typeof dataObj.text === "string"
              ? dataObj.text
              : typeof (dataObj.summary as { body?: unknown } | undefined)?.body === "string"
                ? String((dataObj.summary as { body?: unknown }).body)
                : "";
        const text = (fromParts || fallbackText).trim();
        if (!text) continue;
        const rawTime = Number(row.at);
        const timeMs = rawTime > 0 && rawTime < 1e12 ? rawTime * 1000 : rawTime;
        const done = Boolean((dataObj.time as { completed?: unknown } | undefined)?.completed || dataObj.finish);
        const rowSid = typeof row.session_id === "string" ? row.session_id : undefined;
        fileRows.push({ type: role, time: timeMs, text, done, ...(rowSid ? { sessionId: rowSid } : {}) });
      }
      if (opencodeRowCache.size > 128) opencodeRowCache.clear();
      opencodeRowCache.set(cacheKey, { stamp, rows: fileRows });
      out.push(...fileRows);
    } catch {
      /* SQLite locked or missing */
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return out;
}

/** Grok Build sessions in `cwd` (and optional `altCwd`) whose events changed lately, each with when; sub-agents left out. */
export async function grokSessions(home: string, cwd: string, since: number, altCwd?: string | null): Promise<Array<{ session: string; at: number }>> {
  const seen = new Map<string, number>();
  for (const dir of uniqueCwds(cwd, altCwd)) {
    const all = await subdirs(grokSessionsDir(home, dir));
    const children = new Set((await Promise.all(all.map((session) => list(path.join(session, "subagents"))))).flatMap((entries) => entries.map((entry) => entry.name)));
    const sessions = all.filter((session) => !children.has(path.basename(session)));
    const changed = await Promise.all(sessions.map((session) => mtime(path.join(session, "events.jsonl"))));
    for (let i = 0; i < sessions.length; i += 1) {
      const at = changed[i];
      if (at > 0 && at >= since - RECENT_MS) seen.set(sessions[i], Math.max(seen.get(sessions[i]) ?? 0, at));
    }
  }
  return [...seen.entries()].map(([session, at]) => ({ session, at }));
}

/**
 * The CLI's latest finished answer in `cwd`, from the session log written to most recently since
 * `since` (preferring one matching `words` when multiple sessions run in `cwd`). Null when there is none yet.
 */
export async function lastReply(opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number; words?: string; of?: ReplyOf }): Promise<string | null> {
  if (opts.of) return replyOf({ ...opts, of: opts.of });
  if (opts.kind === "opencode") {
    const rows = await opencodeRowsForCwd(opts.home, opts.cwd, opts.since, opts.altCwd);
    const groups = groupOpencodeSessions(rows);
    if (opts.words) {
      for (const group of groups) {
        const turn = opencodeTurn(group.rows, opts.since, opts.words);
        if (turn.matched && turn.reply?.trim()) return turn.reply.trim();
      }
    }
    for (const group of groups) {
      const found = lastReplyIn("opencode", group.rows, "", opts.words ?? "");
      if (found) return found;
    }
    return null;
  }
  if (opts.kind === "grok") {
    const sorted = (await grokSessions(opts.home, opts.cwd, opts.since, opts.altCwd)).sort((a, b) => b.at - a.at);
    if (!sorted.length) return null;
    for (const item of sorted.slice(0, opts.words ? 4 : 1)) {
      const [history, events] = [newTail(), newTail()];
      await follow(path.join(item.session, "chat_history.jsonl"), history, KEEP_BYTES);
      await follow(path.join(item.session, "events.jsonl"), events, KEEP_BYTES);
      const hRows = rowsIn(history);
      const eRows = rowsIn(events);
      if (opts.words && grokTurn(hRows, eRows, opts.since, opts.words).matched) {
        return lastReplyIn("grok", hRows, eRows, opts.words);
      }
      if (!opts.words) return lastReplyIn("grok", hRows, eRows);
    }
    const [history, events] = [newTail(), newTail()];
    await follow(path.join(sorted[0].session, "chat_history.jsonl"), history, KEEP_BYTES);
    await follow(path.join(sorted[0].session, "events.jsonl"), events, KEEP_BYTES);
    return lastReplyIn("grok", rowsIn(history), rowsIn(events));
  }
  const agy = opts.kind === "agy" ? await agyLogs(opts) : null;
  const files = agy?.files ?? (await logFiles(opts, new Map()));
  const times = await Promise.all(files.map(mtime));
  const own = (file: string) => Number(file === agy?.newest);
  const sorted = files.map((file, index) => ({ file, at: times[index] })).sort((a, b) => own(b.file) - own(a.file) || b.at - a.at);
  // Antigravity's can be from another folder: without the words, only this one's own when there is no other it could be.
  let latest = agy ? (sorted.length === 1 ? agy.newest : null) : (sorted[0]?.file ?? null);
  if (opts.words) {
    for (const item of agy ? sorted : sorted.slice(0, 4)) {
      const tail = newTail();
      await follow(item.file, tail, KEEP_BYTES);
      const turn = turnFor(opts.kind, rowsIn(tail), "", opts.since, opts.words);
      if (turn.matched && turn.reply?.trim()) return turn.reply.trim();
      if (agy && turn.matched) {
        latest = item.file;
        break;
      }
    }
  }
  if (!latest) return null;
  const tail = newTail();
  await follow(latest, tail, KEEP_BYTES);
  return lastReplyIn(opts.kind, rowsIn(tail), "", opts.words ?? "");
}

/** Sessions in one folder looked through for the one that was asked, the likeliest first. */
const ASKED_SESSIONS = 8;
/** Prompts without an answer looked past: what a CLI's own background work reports comes in as prompts too. */
const PROMPTS_BACK = 12;
/** How much of a log's start is read for its first prompt: an agent's brief and memory come before the task. */
const ASKED_HEAD_BYTES = 512 * 1024;

/**
 * The end of a session's log, after the prompts its start holds. A task is often one prompt and hours
 * of work: without its prompt, the end of a long log is a turn that never began and has no answer.
 */
async function sessionRows(kind: ReplyLog, file: string): Promise<LogRow[]> {
  const tail = newTail();
  await follow(file, tail, KEEP_BYTES);
  const rows = rowsIn(tail);
  const prompts = (from: LogRow[]) => from.filter((row) => startsTurn(kind, row));
  const kept = new Set(prompts(rows).map((row) => JSON.stringify(row)));
  const start = prompts(logRows((await readStart(file, ASKED_HEAD_BYTES)) ?? ""));
  return [...start.filter((row) => !kept.has(JSON.stringify(row))), ...rows];
}

/** The newest finished answer in one run's session; null when none is known to be that run's. */
async function replyOf(opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number; of: ReplyOf }): Promise<string | null> {
  const { kind, home, cwd, altCwd, since, of } = opts;
  if (kind === "opencode") {
    const rows = await opencodeRowsForCwd(home, cwd, since, altCwd, of.session);
    const groups = groupOpencodeSessions(rows);
    if (of.session) {
      return lastReplyIn(kind, rows, "", "", PROMPTS_BACK, of.at);
    }
    if (!of.words) {
      for (const group of groups) {
        const reply = lastReplyIn(kind, group.rows, "", "", PROMPTS_BACK, of.at);
        if (reply) return reply;
      }
      return null;
    }
    for (const group of groups) {
      const asked = group.rows.find((row) => asksFor(kind, row, of.words!) && Number(row.time) >= since);
      if (asked) return opencodeTurn(group.rows, Number(asked.time)).reply?.trim() || null;
    }
    return null;
  }
  const agy = kind === "agy" ? await agyLogs({ home, cwd, altCwd, since }) : null;
  const sessions =
    kind === "grok"
      ? (await grokSessions(home, cwd, since, altCwd)).map(({ session, at }) => ({ id: path.basename(session), at, files: ["chat_history.jsonl", "events.jsonl"].map((name) => path.join(session, name)) }))
      : await Promise.all(
          (agy?.files ?? (await logFiles({ kind, home, cwd, altCwd, since }, new Map(), daysBetween(since, of.until ?? Date.now())))).map(async (file) => ({ id: agy ? agyId(file) : sessionIdOf(kind, file), at: await mtime(file), files: [file] })),
        );
  const end = of.until ?? Number.MAX_SAFE_INTEGER;
  const newest = (item: { files: string[] }) => Number(item.files[0] === agy?.newest);
  sessions.sort((a, b) => newest(b) - newest(a) || Math.abs(a.at - end) - Math.abs(b.at - end));
  const read = async (files: string[]) => Promise.all(files.map((file) => sessionRows(kind, file)));
  const exact = of.session ? sessions.find((item) => item.id === of.session) : undefined;
  // Without words to know it by, only one of Antigravity's is sure to be of this folder.
  const likely = agy && !of.words ? sessions.filter(newest) : sessions;
  for (const { files } of exact ? [exact] : likely.slice(0, ASKED_SESSIONS)) {
    const [log, events = []] = await read(files);
    if (exact || !of.words || log.some((row) => asksFor(kind, row, of.words!))) return lastReplyIn(kind, log, events, "", PROMPTS_BACK, of.at);
  }
  return null;
}

/** How long to the next look for an answer that can take hours, `waited` ms in: often at first, seldom after ten minutes. */
const nextLook = (waited: number): number => Math.min(SLOW_POLL_MS, POLL_MS + ((SLOW_POLL_MS - POLL_MS) * waited) / SLOW_AFTER_MS);

/**
 * Waits for the answer to a prompt sent from `cwd` at or after `since`, reading the CLI's own
 * session logs as they grow. Resolves with the reply's text, or null on timeout or abort. With
 * `exact` only the turn that took `words` counts, and it is waited for until the abort.
 */
export function watchReply(opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number; words: string; exact?: boolean; signal: AbortSignal }): Promise<string | null> {
  const { kind, since, words, exact } = opts;
  const tails = new Map<string, Tail>();
  const tailOf = (file: string): Tail => {
    const tail = tails.get(file) ?? newTail();
    tails.set(file, tail);
    return tail;
  };
  const cwdOk = new Map<string, boolean>();
  const started = Date.now();
  const parse = (rows: LogRow[], events: LogRow[] = []): Turn => (exact ? answerTo : turnFor)(kind, rows, events, since, words);
  // A turn's own prompt stays however long the turn runs: past KEEP_BYTES of tool output after it,
  // the turn could no longer be found and the wait ran to its half hour.
  const keep: Keep = (row, next) => marksTurn(kind, row, next);
  /** With `exact`, the log the words were first found in. Others can have them later: a copy of the session, or the sender's own, in the answer it gets. */
  let asked: string | null = null;

  /** Each log's turn. `own` is false for one that can be another folder's: it counts only if it took the words. */
  const turnsNow = async (): Promise<Array<{ log: string; turn: Turn; own: boolean }>> => {
    if (kind === "opencode") {
      const rows = await opencodeRowsForCwd(opts.home, opts.cwd, since, opts.altCwd, asked);
      return groupOpencodeSessions(rows)
        .filter((group) => !asked || group.sessionId === asked)
        .map((group) => ({ log: group.sessionId, turn: parse(group.rows), own: true }));
    }
    const turns: Array<{ log: string; turn: Turn; own: boolean }> = [];
    if (kind === "grok") {
      // Grok Build keeps the messages and the turns in two files, so each recent session reads both.
      for (const { session } of await grokSessions(opts.home, opts.cwd, since, opts.altCwd)) {
        if (asked && session !== asked) continue;
        const history = tailOf(path.join(session, "chat_history.jsonl"));
        const events = tailOf(path.join(session, "events.jsonl"));
        const grew = [await follow(path.join(session, "chat_history.jsonl"), history, KEEP_BYTES, keep), await follow(path.join(session, "events.jsonl"), events, KEEP_BYTES, keep)];
        if (grew.includes(true) || !events.turn) events.turn = parse(rowsIn(history), rowsIn(events));
        turns.push({ log: session, turn: events.turn, own: true });
      }
      return turns;
    }
    const agy = kind === "agy" && !asked ? await agyLogs(opts) : null;
    for (const file of asked ? [asked] : (agy?.files ?? (await logFiles(opts, cwdOk, exact ? lastWeek() : undefined)))) {
      const tail = tailOf(file);
      if (exact ? await followSent(file, tail, since, keep) : await follow(file, tail, LOOKBACK_BYTES, keep)) tail.turn = parse(rowsIn(tail));
      if (tail.turn) turns.push({ log: file, turn: tail.turn, own: !agy || file === agy.newest });
    }
    return turns;
  };

  return new Promise((resolve) => {
    let timer: NodeJS.Timeout | null = null;
    let done = false;
    const finish = (reply: string | null) => {
      done = true;
      if (timer) clearTimeout(timer);
      opts.signal.removeEventListener("abort", onAbort);
      resolve(reply);
    };
    const onAbort = () => finish(null);
    opts.signal.addEventListener("abort", onAbort);

    const poll = async () => {
      if (done || opts.signal.aborted) return;
      let turns: Awaited<ReturnType<typeof turnsNow>> = [];
      try {
        turns = await turnsNow();
      } catch {
        /* a log moved mid-read; the next poll looks again */
      }
      if (done) return;
      const waited = Date.now() - started;
      if (exact) {
        const hit = turns.find(({ turn }) => turn.matched);
        if (hit?.turn.reply) return finish(hit.turn.reply);
        if (hit && !asked) {
          asked = hit.log;
          for (const file of tails.keys()) if (!file.startsWith(asked)) tails.delete(file);
        }
        timer = setTimeout(() => void poll(), nextLook(waited));
        return;
      }
      // The session whose prompt holds the dictated words wins; after a few seconds any prompted one will do.
      const matched = turns.find(({ turn }) => turn.matched && turn.reply !== null);
      // Without words, one that can be another folder's says nothing: a second Antigravity in use can't be told from it.
      const prompted = turns.filter(({ turn, own }) => turn.prompted && (own || Boolean(words)));
      if (matched) return finish(matched.turn.reply);
      const patient = !words || waited > 8000;
      if (patient && !turns.some(({ turn }) => turn.matched) && prompted.length === 1 && prompted[0].own && prompted[0].turn.reply !== null) return finish(prompted[0].turn.reply);
      if (waited > TIMEOUT_MS) return finish(null);
      timer = setTimeout(() => void poll(), POLL_MS);
    };
    void poll();
  });
}

/** The logs a message sent from `cwd` at or after `since` can be in, for one look: with Grok Build, each with the file that has its turns. */
async function sentLogs(opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number }): Promise<Array<{ file: string; events?: string }>> {
  if (opts.kind === "grok") return (await grokSessions(opts.home, opts.cwd, opts.since, opts.altCwd)).map(({ session }) => ({ file: path.join(session, "chat_history.jsonl"), events: path.join(session, "events.jsonl") }));
  const files = await logFiles(opts, cwdChecks(opts.cwd), lastWeek());
  const times = await Promise.all(files.map(mtime));
  return files.filter((_, index) => times[index] >= opts.since - SLACK_MS).map((file) => ({ file }));
}

/**
 * One look, by the CLI's own log, for the turn that took a message sent from `cwd` at or after
 * `since`: what else it took, and its last message once it has one. Null when no log shows a turn
 * that has the message. `words` is what only that message has.
 */
export async function turnOf(opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number; words: string }): Promise<TakenBy | null> {
  const { kind, home, cwd, altCwd, since, words } = opts;
  if (kind === "opencode") {
    const rows = await opencodeRowsForCwd(home, cwd, since, altCwd);
    let found: TakenBy | null = null;
    for (const group of groupOpencodeSessions(rows)) {
      const turn = turnThatTook(kind, group.rows, [], since, words);
      if (turn?.reply) return turn;
      found ??= turn;
    }
    return found;
  }
  const keep: Keep = (row, next) => marksTurn(kind, row, next);
  const rowsSince = async (file: string) => {
    const tail = newTail();
    await followSent(file, tail, since - SLACK_MS, keep);
    return rowsIn(tail);
  };
  let found: TakenBy | null = null;
  for (const { file, events } of await sentLogs(opts)) {
    const turn = turnThatTook(kind, await rowsSince(file), events ? await rowsSince(events) : [], since, words);
    if (turn?.reply) return turn;
    found ??= turn;
  }
  return found;
}

/**
 * Whether a message sent from `cwd` at or after `since` is with its CLI, by the logs that CLI has
 * written to since: "taken" once a turn has it, "queued" while the CLI holds it, null when no log
 * shows it. `find` is words only that message has. Each look reads those logs from the end, as far
 * back as the message.
 */
export async function arrived(opts: { kind: ReplyLog; home: string; cwd: string; altCwd?: string | null; since: number; find: string }): Promise<Arrival | null> {
  const { kind, home, cwd, altCwd, since, find } = opts;
  if (kind === "opencode") {
    const rows = await opencodeRowsForCwd(home, cwd, since, altCwd);
    let found: Arrival | null = null;
    for (const group of groupOpencodeSessions(rows)) {
      const now = arrivalIn(kind, group.rows, find, since);
      if (now === "taken") return now;
      found ??= now;
    }
    return found;
  }
  let found: Arrival | null = null;
  for (const { file } of await sentLogs(opts)) {
    const tail = newTail();
    await followSent(file, tail, since - SLACK_MS, (row) => showsArrival(kind, row));
    const now = arrivalIn(kind, rowsIn(tail), find, since);
    if (now === "taken") return now;
    found ??= now;
  }
  return found;
}

/**
 * The session logs `kind` has written in `cwd` since `since`, each with when it last changed, so
 * the service can tell which session each live run is in (core/session-ids.ts). OpenCode keeps
 * its sessions in a database, and Antigravity's don't say which folder they are from, so those
 * have none here.
 */
export async function sessionLogs(opts: { kind: ReplyLog; home: string; cwd: string; since: number }): Promise<Array<{ file: string; mtimeMs: number }>> {
  if (opts.kind === "opencode" || opts.kind === "agy") return [];
  const files =
    opts.kind === "grok"
      ? (await grokSessions(opts.home, opts.cwd, opts.since)).map(({ session }) => path.join(session, "events.jsonl"))
      : await logFiles(opts, cwdChecks(opts.cwd));
  const times = await Promise.all(files.map(mtime));
  return files.map((file, index) => ({ file, mtimeMs: times[index] })).filter((log) => log.mtimeMs > 0);
}

/** Per folder, which logs were found to be in it, kept between looks; let go past a few hundred folders. */
const sessionCwdOk = new Map<string, Map<string, boolean>>();

function cwdChecks(cwd: string): Map<string, boolean> {
  let checks = sessionCwdOk.get(cwd);
  if (!checks || checks.size > 4000) {
    if (sessionCwdOk.size > 200) sessionCwdOk.clear();
    checks = new Map();
    sessionCwdOk.set(cwd, checks);
  }
  return checks;
}
