import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DesktopWindowInfo } from "./computer-use.js";
import { programOf } from "./engines.js";
import type { EngineRow } from "./types.js";

// Discover, identify, cleanly quit, and resume coding CLI sessions running in external desktop
// terminals (Ghostty, Kitty, Alacritty, Foot, WezTerm, Konsole, etc.). All /proc access goes
// through an injectable adapter so tests never touch live desktop processes.

const TERMINAL_NAMES = new Set([
  "ghostty",
  "kitty",
  "alacritty",
  "foot",
  "footclient",
  "wezterm-gui",
  "wezterm",
  "konsole",
  "gnome-terminal-server",
  "xterm",
  "urxvt",
  "st",
  "tmux",
  "zellij",
]);

const SESSION_ID_RE = /^[0-9A-Za-z][\w-]{7,}$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export interface ProcEntry {
  pid: number;
  ppid: number;
  argv: string[];
  cwd: string;
  startedMs: number;
  openFds: string[];
}

export interface ProcFs {
  listPids(): number[];
  readEntry(pid: number): ProcEntry | null;
  readDir(dir: string): string[];
  readFile(file: string): string | null;
  statMtimeMs(file: string): number | null;
  /** Optional synchronous read-only sqlite query returning matching rows. */
  querySqlite?(dbPath: string, sql: string, params: readonly string[]): Array<Record<string, unknown>>;
}

export interface ExternalCliSession {
  id: string;
  pid: number;
  pidsToWatch: number[];
  engineId: string;
  engineLabel: string;
  cwd: string;
  argv: string[];
  startedMs: number;
  sessionId: string | null;
  resumeArgs: string[] | null;
  exactResume: boolean;
  window?: {
    address: string;
    class: string;
    title: string;
    workspace: string;
  };
}

function readBootTimeMs(): number {
  try {
    const stat = fs.readFileSync("/proc/stat", "utf8");
    const m = /^btime\s+(\d+)/m.exec(stat);
    if (m) return Number(m[1]) * 1000;
  } catch {
    /* ignore */
  }
  return Date.now() - Math.floor(os.uptime() * 1000);
}

function parseProcStartMs(statText: string, bootMs: number, ticksPerSec = 100): number {
  const close = statText.lastIndexOf(")");
  if (close < 0) return 0;
  const fields = statText.slice(close + 2).trim().split(/\s+/);
  // Field 22 in /proc/<pid>/stat (index 19 after comm + state).
  const startTicks = Number(fields[19]);
  if (!Number.isFinite(startTicks) || startTicks < 0) return 0;
  return bootMs + Math.round((startTicks / ticksPerSec) * 1000);
}

function parseProcPpid(statText: string): number {
  const close = statText.lastIndexOf(")");
  if (close < 0) return 0;
  const fields = statText.slice(close + 2).trim().split(/\s+/);
  // Field 4 in /proc/<pid>/stat (index 1 after comm + state).
  const ppid = Number(fields[1]);
  return Number.isInteger(ppid) && ppid >= 0 ? ppid : 0;
}

export function systemProcFs(): ProcFs {
  const bootMs = readBootTimeMs();
  return {
    listPids: () => {
      try {
        return fs
          .readdirSync("/proc")
          .filter((name) => /^\d+$/.test(name))
          .map((name) => Number(name));
      } catch {
        return [];
      }
    },
    readEntry: (pid: number) => {
      try {
        const base = `/proc/${pid}`;
        const rawCmd = fs.readFileSync(`${base}/cmdline`);
        const argv = rawCmd
          .toString("utf8")
          .split("\0")
          .filter((part, idx, arr) => idx < arr.length - 1 || part.length > 0);
        if (!argv.length) return null;
        const statText = fs.readFileSync(`${base}/stat`, "utf8");
        const ppid = parseProcPpid(statText);
        const startedMs = parseProcStartMs(statText, bootMs);
        let cwd = "";
        try {
          cwd = fs.readlinkSync(`${base}/cwd`);
        } catch {
          /* unreadable cwd */
        }
        const openFds: string[] = [];
        try {
          for (const fd of fs.readdirSync(`${base}/fd`)) {
            try {
              openFds.push(fs.readlinkSync(`${base}/fd/${fd}`));
            } catch {
              /* fd closed concurrently */
            }
          }
        } catch {
          /* unreadable fd dir */
        }
        return { pid, ppid, argv, cwd, startedMs, openFds };
      } catch {
        return null;
      }
    },
    readDir: (dir: string) => {
      try {
        return fs.readdirSync(dir);
      } catch {
        return [];
      }
    },
    readFile: (file: string) => {
      try {
        return fs.readFileSync(file, "utf8");
      } catch {
        return null;
      }
    },
    statMtimeMs: (file: string) => {
      try {
        return fs.statSync(file).mtimeMs;
      } catch {
        return null;
      }
    },
    querySqlite: (dbPath: string, sql: string, params: readonly string[]) => {
      try {
        // node:sqlite is built into Node 22+/26; keep optional so environments without it fall back cleanly.
        const mod = process.getBuiltinModule?.("node:sqlite") as
          | { DatabaseSync?: new (file: string, opts?: { readOnly?: boolean }) => { prepare(q: string): { all(...args: unknown[]): Array<Record<string, unknown>> }; close(): void } }
          | undefined;
        if (!mod?.DatabaseSync) return [];
        const db = new mod.DatabaseSync(dbPath, { readOnly: true });
        try {
          return db.prepare(sql).all(...params);
        } finally {
          db.close();
        }
      } catch {
        return [];
      }
    },
  };
}

function defaultContinueArgs(engineId: string): string[] | undefined {
  if (engineId === "codex") return ["resume", "--last"];
  if (["claude", "grok", "agy", "opencode", "copilot", "kimi", "crush", "cursor-agent"].includes(engineId)) {
    return ["--continue"];
  }
  return undefined;
}

/** Exact CLI resume arguments for reopening session `sessionId` across supported coding CLIs. */
export function resumeArgsForEngine(
  engineId: string,
  sessionId: string | null,
  fallbackContinueArgs?: readonly string[],
): { resumeArgs: string[] | null; exact: boolean } {
  const id = sessionId?.trim() ?? "";
  if (id && SESSION_ID_RE.test(id)) {
    if (engineId === "codex" || engineId === "muse") return { resumeArgs: ["resume", id], exact: true };
    if (engineId === "claude" || engineId === "grok") return { resumeArgs: ["--resume", id], exact: true };
    if (engineId === "copilot") return { resumeArgs: [`--resume=${id}`], exact: true };
    if (engineId === "agy") return { resumeArgs: ["--conversation", id], exact: true };
    if (engineId === "kimi" || engineId === "crush" || engineId === "opencode") return { resumeArgs: ["--session", id], exact: true };
    if (engineId === "cursor-agent") return { resumeArgs: ["--resume", id], exact: true };
  }
  const fallback = fallbackContinueArgs?.length ? fallbackContinueArgs : defaultContinueArgs(engineId);
  if (fallback?.length) {
    return { resumeArgs: [...fallback], exact: false };
  }
  return { resumeArgs: null, exact: false };
}

/** Reads an explicit session ID directly from a CLI's argv (e.g. `codex resume <id>`, `claude --resume <id>`). */
export function sessionIdFromArgv(argv: readonly string[]): string | null {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const eq = /^--(?:resume|session|conversation)=(.+)$/.exec(arg);
    if (eq && SESSION_ID_RE.test(eq[1])) return eq[1];
    if (/^(?:--resume|--session|--conversation|-S|-s|-r)$/.test(arg)) {
      const next = argv[i + 1];
      if (next && !next.startsWith("-") && SESSION_ID_RE.test(next)) return next;
    }
    if (arg === "resume") {
      const next = argv[i + 1];
      if (next && !next.startsWith("-") && SESSION_ID_RE.test(next)) return next;
    }
  }
  return null;
}

/** Reads a session ID from open file descriptors (`/proc/<pid>/fd/*`). */
export function sessionIdFromOpenFds(engineId: string, openFds: readonly string[]): string | null {
  for (const raw of openFds) {
    const target = raw.replace(/\s+\(deleted\)$/, "");
    if (engineId === "codex" && target.includes("/.codex/sessions/") && target.endsWith(".jsonl")) {
      const match = UUID_RE.exec(path.basename(target));
      if (match) return match[0];
    }
    if (engineId === "claude" && target.includes("/.claude/projects/") && target.endsWith(".jsonl")) {
      const base = path.basename(target, ".jsonl");
      if (SESSION_ID_RE.test(base)) return base;
    }
    if ((engineId === "grok" || engineId === "copilot") && target.includes("/session")) {
      const parent = path.basename(path.dirname(target));
      if (SESSION_ID_RE.test(parent)) return parent;
    }
    if (engineId === "muse" && target.includes("/.muse/") && target.endsWith(".jsonl")) {
      const match = UUID_RE.exec(target);
      if (match) return match[0];
    }
    if (engineId === "kimi" && target.includes("/.kimi") && target.endsWith(".jsonl")) {
      const match = UUID_RE.exec(target);
      if (match) return match[0];
    }
  }
  return null;
}

function readCodexSessionFromDisk(cwd: string, startedMs: number, home: string, procFs: ProcFs): string | null {
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(home, ".codex");
  const sessionsRoot = path.join(codexHome, "sessions");
  const candidates: Array<{ id: string; mtimeMs: number; score: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    for (const name of procFs.readDir(dir)) {
      const full = path.join(dir, name);
      if (/^\d+$/.test(name)) {
        walk(full, depth + 1);
        continue;
      }
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const mtimeMs = procFs.statMtimeMs(full);
      if (mtimeMs === null || (startedMs > 0 && mtimeMs < startedMs - 10_000)) continue;
      const head = procFs.readFile(full);
      if (!head) continue;
      const firstLine = head.split("\n", 1)[0];
      try {
        const meta = JSON.parse(firstLine) as { type?: string; payload?: { id?: string; cwd?: string } };
        const id = meta.payload?.id ?? UUID_RE.exec(name)?.[0] ?? "";
        const metaCwd = meta.payload?.cwd ?? "";
        if (!id || !SESSION_ID_RE.test(id)) continue;
        if (metaCwd && path.resolve(metaCwd) === path.resolve(cwd)) {
          candidates.push({ id, mtimeMs, score: startedMs > 0 ? Math.abs(mtimeMs - startedMs) : -mtimeMs });
        }
      } catch {
        /* ignore malformed header */
      }
    }
  };
  walk(sessionsRoot, 0);
  if (candidates.length) {
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return candidates[0].id;
  }
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (procFs.querySqlite && procFs.statMtimeMs(dbPath) !== null) {
    const rows = procFs.querySqlite(
      dbPath,
      "SELECT id, cwd, updated_at FROM threads WHERE cwd = ? ORDER BY updated_at DESC LIMIT 5",
      [path.resolve(cwd)],
    );
    for (const row of rows) {
      const id = typeof row.id === "string" ? row.id : "";
      if (SESSION_ID_RE.test(id)) return id;
    }
  }
  return null;
}

function readClaudeSessionFromDisk(cwd: string, startedMs: number, home: string, procFs: ProcFs): string | null {
  const encoded = path.resolve(cwd).replace(/[^A-Za-z0-9]/g, "-");
  const claudeHome = process.env.CLAUDE_CONFIG_DIR?.split(",")[0]?.trim() || path.join(home, ".claude");
  const dir = path.join(claudeHome, "projects", encoded);
  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  for (const name of procFs.readDir(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const id = name.slice(0, -".jsonl".length);
    if (!SESSION_ID_RE.test(id)) continue;
    const mtimeMs = procFs.statMtimeMs(path.join(dir, name));
    if (mtimeMs === null || (startedMs > 0 && mtimeMs < startedMs - 10_000)) continue;
    candidates.push({ id, mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.id ?? null;
}

function readOpencodeSessionFromDisk(cwd: string, home: string, procFs: ProcFs): string | null {
  const dbPath = path.join(home, ".local", "share", "opencode", "opencode.db");
  if (!procFs.querySqlite || procFs.statMtimeMs(dbPath) === null) return null;
  const rows = procFs.querySqlite(
    dbPath,
    "SELECT id FROM session WHERE directory = ? ORDER BY time_updated DESC LIMIT 3",
    [path.resolve(cwd)],
  );
  for (const row of rows) {
    const id = typeof row.id === "string" ? row.id : "";
    if (SESSION_ID_RE.test(id)) return id;
  }
  return null;
}

function readCopilotSessionFromDisk(cwd: string, startedMs: number, home: string, procFs: ProcFs): string | null {
  const root = path.join(home, ".copilot", "session-state");
  const candidates: Array<{ id: string; mtimeMs: number }> = [];
  for (const name of procFs.readDir(root)) {
    if (!SESSION_ID_RE.test(name)) continue;
    const dir = path.join(root, name);
    const meta = procFs.readFile(path.join(dir, "workspace.yaml"));
    if (meta && !meta.includes(path.resolve(cwd))) continue;
    const mtimeMs = procFs.statMtimeMs(path.join(dir, "events.jsonl")) ?? procFs.statMtimeMs(dir);
    if (mtimeMs === null || (startedMs > 0 && mtimeMs < startedMs - 10_000)) continue;
    candidates.push({ id: name, mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.id ?? null;
}

/** Resolves the session ID for an external CLI process from argv, open fds, or its session store on disk. */
export function resolveExternalSessionId(
  engineId: string,
  entry: ProcEntry,
  home: string,
  procFs: ProcFs,
): string | null {
  const fromArgv = sessionIdFromArgv(entry.argv);
  if (fromArgv) return fromArgv;
  const fromFds = sessionIdFromOpenFds(engineId, entry.openFds);
  if (fromFds) return fromFds;
  if (!entry.cwd) return null;
  if (engineId === "codex") return readCodexSessionFromDisk(entry.cwd, entry.startedMs, home, procFs);
  if (engineId === "claude") return readClaudeSessionFromDisk(entry.cwd, entry.startedMs, home, procFs);
  if (engineId === "opencode") return readOpencodeSessionFromDisk(entry.cwd, home, procFs);
  if (engineId === "copilot") return readCopilotSessionFromDisk(entry.cwd, entry.startedMs, home, procFs);
  return null;
}

function collectDescendants(roots: Iterable<number>, childrenByPid: ReadonlyMap<number, number[]>): Set<number> {
  const out = new Set<number>();
  const stack = [...roots];
  while (stack.length) {
    const pid = stack.pop()!;
    if (out.has(pid)) continue;
    out.add(pid);
    for (const child of childrenByPid.get(pid) ?? []) {
      if (!out.has(child)) stack.push(child);
    }
  }
  return out;
}

/**
 * Discovers coding CLIs currently running inside external desktop terminals, strictly excluding
 * VibeForge's own process tree and every PID in `excludePids` so managed panes are never touched.
 */
export function discoverExternalSessions(opts: {
  windows: readonly DesktopWindowInfo[];
  engineRows: readonly EngineRow[];
  home?: string;
  excludePids?: readonly number[];
  selfPid?: number;
  procFs?: ProcFs;
}): ExternalCliSession[] {
  const procFs = opts.procFs ?? systemProcFs();
  const home = opts.home ?? os.homedir();
  const entries = new Map<number, ProcEntry>();
  const childrenByPid = new Map<number, number[]>();
  for (const pid of procFs.listPids()) {
    const entry = procFs.readEntry(pid);
    if (!entry) continue;
    entries.set(pid, entry);
    const list = childrenByPid.get(entry.ppid) ?? [];
    list.push(pid);
    childrenByPid.set(entry.ppid, list);
  }
  const excludedRoots = [opts.selfPid ?? process.pid, ...(opts.excludePids ?? [])].filter((p) => p > 0);
  const excluded = collectDescendants(excludedRoots, childrenByPid);

  const windowByPid = new Map<number, DesktopWindowInfo>();
  for (const win of opts.windows) {
    if (win.pid && win.pid > 0) windowByPid.set(win.pid, win);
  }

  const findAncestorWindow = (pid: number): DesktopWindowInfo | undefined => {
    let cur: number | undefined = pid;
    const seen = new Set<number>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const win = windowByPid.get(cur);
      if (win) return win;
      cur = entries.get(cur)?.ppid;
    }
    return undefined;
  };

  const hasTerminalAncestor = (pid: number): boolean => {
    let cur = entries.get(pid)?.ppid;
    const seen = new Set<number>();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const parent = entries.get(cur);
      if (!parent) break;
      const base = path.basename(parent.argv[0] ?? "").toLowerCase();
      if (TERMINAL_NAMES.has(base)) return true;
      cur = parent.ppid;
    }
    return false;
  };

  const matched = new Map<number, { entry: ProcEntry; engineId: string; engineLabel: string; window?: DesktopWindowInfo }>();
  for (const entry of entries.values()) {
    if (excluded.has(entry.pid)) continue;
    const win = findAncestorWindow(entry.pid);
    if (!win && !hasTerminalAncestor(entry.pid)) continue;
    const prog = programOf(entry.argv, opts.engineRows);
    if (!prog.engineId) continue;
    matched.set(entry.pid, { entry, engineId: prog.engineId, engineLabel: prog.label, ...(win ? { window: win } : {}) });
  }

  // Collapse shell-wrapper -> real-binary pairs (e.g. /usr/bin/codex -> /usr/lib/openai-codex/bin/codex).
  const results: ExternalCliSession[] = [];
  for (const info of matched.values()) {
    const parentMatch = matched.get(info.entry.ppid);
    if (parentMatch && parentMatch.engineId === info.engineId) continue;
    const pidsToWatch = [info.entry.pid];
    let primary = info.entry;
    for (const childPid of childrenByPid.get(info.entry.pid) ?? []) {
      const childMatch = matched.get(childPid);
      if (childMatch && childMatch.engineId === info.engineId) {
        pidsToWatch.push(childPid);
        primary = childMatch.entry;
      }
    }
    const row = opts.engineRows.find((r) => r.id === info.engineId);
    const sessionId =
      resolveExternalSessionId(info.engineId, primary, home, procFs) ??
      (primary.pid !== info.entry.pid ? resolveExternalSessionId(info.engineId, info.entry, home, procFs) : null);
    const { resumeArgs, exact } = resumeArgsForEngine(info.engineId, sessionId, row?.continueArgs);
    results.push({
      id: `ext-${primary.pid}`,
      pid: primary.pid,
      pidsToWatch,
      engineId: info.engineId,
      engineLabel: info.engineLabel,
      cwd: primary.cwd || info.entry.cwd,
      argv: primary.argv,
      startedMs: primary.startedMs || info.entry.startedMs,
      sessionId,
      resumeArgs,
      exactResume: exact,
      ...(info.window
        ? {
            window: {
              address: info.window.address,
              class: info.window.class,
              title: info.window.title,
              workspace: info.window.workspace,
            },
          }
        : {}),
    });
  }
  return results;
}

/** Matches a target query (window name, class, workspace number, or session id) and optional engine id. */
export function matchExternalSession(
  sessions: readonly ExternalCliSession[],
  query: { target?: string; engineId?: string },
): { match: ExternalCliSession | null; ambiguous: ExternalCliSession[] } {
  const engine = query.engineId?.trim().toLowerCase() ?? "";
  let pool = engine ? sessions.filter((s) => s.engineId.toLowerCase() === engine || s.engineLabel.toLowerCase() === engine) : [...sessions];
  const raw = query.target?.trim().toLowerCase() ?? "";
  if (raw) {
    const wsMatch = /\b(?:workspace|ws)\s*(\d+)\b/i.exec(raw);
    const wantedWs = wsMatch?.[1] ?? "";
    const terms = raw
      .replace(/\b(?:workspace|ws)\s*\d+\b/gi, " ")
      .replace(/[^a-z0-9._-]+/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    pool = pool.filter((s) => {
      if (wantedWs && s.window?.workspace !== wantedWs) return false;
      if (!terms.length) return true;
      const hay = [
        s.id,
        s.sessionId ?? "",
        s.engineId,
        s.engineLabel,
        s.cwd,
        path.basename(s.cwd),
        s.window?.class ?? "",
        s.window?.title ?? "",
        s.window?.workspace ?? "",
      ]
        .join(" ")
        .toLowerCase();
      return terms.every((term) => hay.includes(term));
    });
  }
  if (pool.length === 1) return { match: pool[0], ambiguous: [] };
  if (pool.length > 1) return { match: null, ambiguous: pool };
  return { match: null, ambiguous: [] };
}

function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * Quits an external CLI cleanly (SIGTERM, then SIGHUP if still alive) and confirms every watched
 * process exited before returning so two copies never run the same session at once.
 */
export async function quitExternalSession(
  session: Pick<ExternalCliSession, "pid" | "pidsToWatch" | "engineLabel">,
  opts?: {
    killFn?: (pid: number, signal: NodeJS.Signals) => void;
    isAliveFn?: (pid: number) => boolean;
    sigtermTimeoutMs?: number;
    sighupTimeoutMs?: number;
    pollMs?: number;
  },
): Promise<{ exited: true; signal: NodeJS.Signals }> {
  const killFn = opts?.killFn ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const isAlive = opts?.isAliveFn ?? defaultIsAlive;
  const sigtermTimeoutMs = opts?.sigtermTimeoutMs ?? 3500;
  const sighupTimeoutMs = opts?.sighupTimeoutMs ?? 2000;
  const pollMs = opts?.pollMs ?? 50;
  const pids = [...new Set([session.pid, ...session.pidsToWatch])].filter((p) => p > 0);
  const anyAlive = () => pids.some((p) => isAlive(p));
  const sendAll = (sig: NodeJS.Signals) => {
    for (const p of pids) {
      if (!isAlive(p)) continue;
      try {
        killFn(p, sig);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ESRCH") throw err;
      }
    }
  };
  const waitExit = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    while (anyAlive()) {
      if (Date.now() >= deadline) return false;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    return true;
  };
  if (!anyAlive()) return { exited: true, signal: "SIGTERM" };
  sendAll("SIGTERM");
  if (await waitExit(sigtermTimeoutMs)) return { exited: true, signal: "SIGTERM" };
  sendAll("SIGHUP");
  if (await waitExit(sighupTimeoutMs)) return { exited: true, signal: "SIGHUP" };
  throw new Error(`${session.engineLabel} (pid ${session.pid}) did not exit cleanly, so it wasn't resumed in VibeForge.`);
}

export function formatExternalSessionLine(session: ExternalCliSession): string {
  const where = session.window
    ? `in "${session.window.title || session.window.class}" [${session.window.class}] ws=${session.window.workspace || "?"}`
    : `pid ${session.pid}`;
  const sid = session.sessionId ? `session ${session.sessionId}` : "session id unknown (will use --continue/last)";
  return `- ${session.engineLabel} (${session.engineId}) ${where} · folder ${session.cwd || "unknown"} · ${sid}`;
}
