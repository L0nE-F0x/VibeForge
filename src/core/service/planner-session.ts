import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { applyEnvOverrides } from "../accounts.js";
import { cleanModel, effortLevels } from "../../shared/launch-options.js";
import { createEarlySayState, extractEarlySayDelta } from "../../shared/orchestrator-repair.js";
import { brainKind, PLAN_SCHEMA, type BrainOptions, type ClaudeInlineImage } from "../orchestrator.js";
import type { EngineRow } from "../types.js";
import { plannerEnv, type BrainRun } from "./orchestrator.js";

const WARM_IDLE_MS = 5 * 60_000;
const KILL_GRACE_MS = 3000;
const MAX_LINE_BYTES = 4 * 1024 * 1024;

export interface WarmBrainRun extends BrainRun {
  /** True when this turn reused an already-running warm process rather than spawning fresh. */
  reused: boolean;
}

function normalizedClaudeEffort(row: EngineRow, effort?: string): string {
  const allowedEfforts = effortLevels(row);
  const requestedEffort = (effort ?? "").trim().toLowerCase();
  return requestedEffort && allowedEfforts.includes(requestedEffort) ? requestedEffort : "low";
}

function isEmptySayClosed(text: string): boolean {
  return /^\s*\{\s*"say"\s*:\s*""/.test(text);
}

export interface ClaudeStreamTurnRequest {
  binPath: string;
  row: EngineRow;
  opts: BrainOptions;
  images?: ClaudeInlineImage[];
  cwd: string;
  signal: AbortSignal;
  timeoutMs: number;
  extraEnv?: Record<string, string | null>;
  onEarlySay?: (say: string) => void;
}

/** Build persistent stdio `stream-json` arguments for Claude Code multi-turn planning sessions. */
export function claudeStreamArgs(row: EngineRow, opts: BrainOptions): string[] | null {
  if (brainKind(row) !== "claude") return null;
  const model = cleanModel(opts.model);
  const effort = normalizedClaudeEffort(row, opts.effort);
  return [
    ...row.args,
    "--tools",
    "",
    "--print",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
    "--json-schema",
    JSON.stringify(PLAN_SCHEMA),
    "--append-system-prompt",
    opts.rules,
    "--effort",
    effort,
    "--strict-mcp-config",
    ...(model ? ["--model", model] : []),
    opts.resume ? "--resume" : "--session-id",
    opts.sessionId,
  ];
}

export function claudeStreamUserLine(text: string, images?: ReadonlyArray<ClaudeInlineImage>): string {
  const content: Array<Record<string, unknown>> = (images ?? []).map((img) => ({
    type: "image",
    source: { type: "base64", media_type: img.mediaType, data: img.base64 },
  }));
  content.push({ type: "text", text });
  return `${JSON.stringify({ type: "user", message: { role: "user", content } })}\n`;
}

interface WarmClaudeSession {
  key: string;
  child: ChildProcess;
  cwd: string;
  stderr: string;
  dead: boolean;
  busy: boolean;
  lastUsed: number;
  idleTimer: NodeJS.Timeout | null;
  onLine: ((line: string) => void) | null;
  onDead: ((code: number | null) => void) | null;
  onProcessExit: () => void;
}

const DEFAULT_MAX_SLOTS = 3;

/**
 * 3-slot LRU pool of warm persistent `stream-json` Claude Code planner processes keyed by
 * `(binPath, cwd, sessionId, model, effort, rulesDigest)` so switching between recent Viby
 * threads avoids CLI cold-start latency while streaming `"say"` early before exit.
 */
export class PlannerSessionPool {
  private readonly sessions = new Map<string, WarmClaudeSession>();
  readonly idleMs: number;
  readonly maxSlots: number;

  constructor(idleMs = WARM_IDLE_MS, maxSlots = DEFAULT_MAX_SLOTS) {
    this.idleMs = idleMs;
    this.maxSlots = Math.max(1, maxSlots);
  }

  get activePid(): number | null {
    let newest: WarmClaudeSession | null = null;
    for (const entry of this.sessions.values()) {
      if (entry.dead) continue;
      if (!newest || entry.lastUsed > newest.lastUsed) newest = entry;
    }
    return newest?.child.pid ?? null;
  }

  get size(): number {
    let count = 0;
    for (const entry of this.sessions.values()) if (!entry.dead) count += 1;
    return count;
  }

  private touchIdle(entry: WarmClaudeSession): void {
    entry.lastUsed = Date.now();
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (entry.busy) this.touchIdle(entry);
      else this.dropEntry(entry);
    }, this.idleMs);
    entry.idleTimer.unref();
  }

  private killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      /* already exited */
    }
  }

  private dropEntry(entry: WarmClaudeSession): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (this.sessions.get(entry.key) === entry) this.sessions.delete(entry.key);
    if (entry.dead) return;
    entry.dead = true;
    process.removeListener("exit", entry.onProcessExit);
    const child = entry.child;
    this.killGroup(child, "SIGTERM");
    const hard = setTimeout(() => this.killGroup(child, "SIGKILL"), KILL_GRACE_MS);
    hard.unref();
    entry.onDead?.(null);
  }

  dropSession(key?: string): void {
    if (key !== undefined) {
      const entry = this.sessions.get(key);
      if (entry) this.dropEntry(entry);
      return;
    }
    for (const entry of [...this.sessions.values()]) this.dropEntry(entry);
  }

  dispose(): void {
    this.dropSession();
  }

  private evictIfFull(): void {
    if (this.sessions.size < this.maxSlots) return;
    let victim: WarmClaudeSession | null = null;
    for (const entry of this.sessions.values()) {
      if (entry.busy) continue;
      if (!victim || entry.lastUsed < victim.lastUsed) victim = entry;
    }
    if (victim) this.dropEntry(victim);
  }

  private spawnSession(
    key: string,
    binPath: string,
    args: string[],
    cwd: string,
    extraEnv?: Record<string, string | null>,
  ): WarmClaudeSession {
    this.evictIfFull();
    const child = spawn(binPath, args, {
      cwd: path.resolve(cwd),
      env: plannerEnv(applyEnvOverrides(process.env, extraEnv)),
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    const onProcessExit = () => this.killGroup(child, "SIGKILL");
    process.once("exit", onProcessExit);
    const entry: WarmClaudeSession = {
      key,
      child,
      cwd: path.resolve(cwd),
      stderr: "",
      dead: false,
      busy: false,
      lastUsed: Date.now(),
      idleTimer: null,
      onLine: null,
      onDead: null,
      onProcessExit,
    };
    let lineBuf = "";
    let lineBytes = 0;
    let skipping = false;
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      // Drop one oversized event through its delimiter. A full buffer must not wedge later turns.
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf("\n", start);
        if (!skipping) {
          const part = chunk.slice(start, nl < 0 ? undefined : nl);
          lineBytes += Buffer.byteLength(part);
          if (lineBytes <= MAX_LINE_BYTES) lineBuf += part;
          else {
            skipping = true;
            lineBuf = "";
          }
        }
        if (nl < 0) break;
        const line = lineBuf.trim();
        if (line) entry.onLine?.(line);
        lineBuf = "";
        lineBytes = 0;
        skipping = false;
        start = nl + 1;
      }
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      entry.stderr = (entry.stderr + chunk).slice(-8000);
    });
    child.stdin?.on("error", () => undefined);
    const finish = (code: number | null) => {
      if (entry.dead) return;
      entry.dead = true;
      if (entry.idleTimer) {
        clearTimeout(entry.idleTimer);
        entry.idleTimer = null;
      }
      process.removeListener("exit", entry.onProcessExit);
      if (this.sessions.get(entry.key) === entry) this.sessions.delete(entry.key);
      if (lineBuf.trim()) entry.onLine?.(lineBuf.trim());
      lineBuf = "";
      entry.onDead?.(code);
    };
    child.on("error", (err) => {
      entry.stderr += err.message;
      finish(127);
    });
    child.on("close", (code) => finish(code));
    this.sessions.set(key, entry);
    this.touchIdle(entry);
    return entry;
  }

  /**
   * Execute one turn on a compatible warm LRU slot if available, or start one; returns `null` if
   * args cannot use streaming persistent mode.
   */
  runTurn(req: ClaudeStreamTurnRequest): Promise<WarmBrainRun | null> {
    const args = claudeStreamArgs(req.row, req.opts);
    if (!args) return Promise.resolve(null);
    const model = cleanModel(req.opts.model);
    const effort = normalizedClaudeEffort(req.row, req.opts.effort);
    const resolvedCwd = path.resolve(req.cwd);
    const rulesDigest = createHash("sha256").update(req.opts.rules).digest("hex").slice(0, 12);
    const envDigest = req.extraEnv ? JSON.stringify(Object.entries(req.extraEnv).sort(([a], [b]) => a.localeCompare(b))) : "";
    const sessionKey = `${req.binPath}\0${resolvedCwd}\0${req.opts.sessionId}\0${model}\0${effort}\0${rulesDigest}\0${envDigest}`;

    const existing = this.sessions.get(sessionKey);
    if (existing && (existing.dead || existing.busy || existing.child.exitCode !== null)) {
      this.dropEntry(existing);
    }
    const reusable = this.sessions.get(sessionKey);
    const reused = Boolean(reusable && !reusable.dead && !reusable.busy && reusable.child.exitCode === null);
    const entry = reused && reusable ? reusable : this.spawnSession(sessionKey, req.binPath, args, resolvedCwd, req.extraEnv);
    entry.stderr = "";
    entry.busy = true;
    this.touchIdle(entry);

    return new Promise((resolve) => {
      let finished = false;
      let timedOut = false;
      let rawBuffer = "";
      let resultLine = "";
      let earlySayDone = !req.onEarlySay;
      const earlyState = createEarlySayState();

      const finish = (code: number | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        req.signal.removeEventListener("abort", onAbort);
        entry.busy = false;
        entry.onLine = null;
        entry.onDead = null;
        if (!entry.dead) this.touchIdle(entry);
        resolve({
          code,
          stdout: resultLine || rawBuffer,
          stderr: entry.stderr,
          timedOut,
          reused,
        });
      };

      const onAbort = () => {
        this.dropEntry(entry);
        finish(null);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        this.dropEntry(entry);
        finish(null);
      }, req.timeoutMs);

      if (req.signal.aborted) {
        onAbort();
        return;
      }
      req.signal.addEventListener("abort", onAbort, { once: true });

      entry.onDead = (code) => finish(code);
      entry.onLine = (line) => {
        if (rawBuffer.length < MAX_LINE_BYTES) rawBuffer += `${line}\n`;
        let ev: Record<string, unknown> | null = null;
        try {
          const parsed = JSON.parse(line) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) ev = parsed as Record<string, unknown>;
        } catch {
          /* ignore non-json line */
        }
        if (!ev) return;
        if (!earlySayDone && req.onEarlySay) {
          let deltaText = "";
          if (ev.type === "stream_event" && ev.event && typeof ev.event === "object") {
            const delta = (ev.event as { delta?: unknown }).delta;
            if (delta && typeof delta === "object") {
              const d = delta as { partial_json?: unknown; text?: unknown };
              if (typeof d.partial_json === "string") deltaText = d.partial_json;
              else if (typeof d.text === "string") deltaText = d.text;
            }
          } else if (ev.type === "content_block_delta" && ev.delta && typeof ev.delta === "object") {
            const d = ev.delta as { partial_json?: unknown; text?: unknown };
            if (typeof d.partial_json === "string") deltaText = d.partial_json;
            else if (typeof d.text === "string") deltaText = d.text;
          } else if (ev.type === "result" && ev.structured_output && typeof ev.structured_output === "object") {
            const rawSay = (ev.structured_output as { say?: unknown }).say;
            if (typeof rawSay === "string") {
              earlySayDone = true;
              const trimmed = rawSay.trim();
              if (trimmed) req.onEarlySay(trimmed);
            }
          }
          if (!earlySayDone && deltaText) {
            const say = extractEarlySayDelta(earlyState, deltaText);
            if (say) {
              earlySayDone = true;
              req.onEarlySay(say);
            } else if (isEmptySayClosed(earlyState.text)) {
              earlySayDone = true;
            }
          }
        }
        if (ev.type === "result") {
          resultLine = line;
          finish(0);
        }
      };

      try {
        entry.child.stdin?.write(claudeStreamUserLine(req.opts.text, req.images));
      } catch (err) {
        entry.stderr += err instanceof Error ? err.message : String(err);
        this.dropEntry(entry);
        finish(1);
      }
    });
  }
}
