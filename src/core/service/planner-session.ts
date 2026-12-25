import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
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
  onLine: ((line: string) => void) | null;
  onDead: ((code: number | null) => void) | null;
  onProcessExit: () => void;
}

/**
 * Pool storing at most one warm persistent `stream-json` Claude Code planner process so consecutive
 * turns in the same conversation avoid CLI startup latency and stream `"say"` early before exit.
 */
export class PlannerSessionPool {
  private session: WarmClaudeSession | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  readonly idleMs: number;

  constructor(idleMs = WARM_IDLE_MS) {
    this.idleMs = idleMs;
  }

  get activePid(): number | null {
    return this.session && !this.session.dead ? (this.session.child.pid ?? null) : null;
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.session?.busy) this.touchIdle();
      else this.dropSession();
    }, this.idleMs);
    this.idleTimer.unref();
  }

  private killGroup(child: ChildProcess, sig: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, sig);
    } catch {
      /* already exited */
    }
  }

  dropSession(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const cur = this.session;
    this.session = null;
    if (!cur || cur.dead) return;
    cur.dead = true;
    process.removeListener("exit", cur.onProcessExit);
    const child = cur.child;
    this.killGroup(child, "SIGTERM");
    const hard = setTimeout(() => this.killGroup(child, "SIGKILL"), KILL_GRACE_MS);
    hard.unref();
    cur.onDead?.(null);
  }

  dispose(): void {
    this.dropSession();
  }

  private spawnSession(key: string, binPath: string, args: string[], cwd: string): WarmClaudeSession {
    const child = spawn(binPath, args, {
      cwd: path.resolve(cwd),
      env: plannerEnv(),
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
      onLine: null,
      onDead: null,
      onProcessExit,
    };
    let lineBuf = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      if (lineBuf.length < MAX_LINE_BYTES) lineBuf += chunk.slice(0, MAX_LINE_BYTES - lineBuf.length);
      let nl = lineBuf.indexOf("\n");
      while (nl >= 0) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) entry.onLine?.(line);
        nl = lineBuf.indexOf("\n");
      }
    });
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      entry.stderr = (entry.stderr + chunk).slice(-8000);
    });
    child.stdin?.on("error", () => undefined);
    const finish = (code: number | null) => {
      if (entry.dead) return;
      entry.dead = true;
      process.removeListener("exit", entry.onProcessExit);
      if (this.session === entry) this.session = null;
      if (lineBuf.trim()) entry.onLine?.(lineBuf.trim());
      lineBuf = "";
      entry.onDead?.(code);
    };
    child.on("error", (err) => {
      entry.stderr += err.message;
      finish(127);
    });
    child.on("close", (code) => finish(code));
    this.session = entry;
    this.touchIdle();
    return entry;
  }

  /**
   * Execute one turn on a warm session if compatible, or start one; returns `null` if args cannot
   * use streaming persistent mode.
   */
  runTurn(req: ClaudeStreamTurnRequest): Promise<WarmBrainRun | null> {
    const args = claudeStreamArgs(req.row, req.opts);
    if (!args) return Promise.resolve(null);
    const model = cleanModel(req.opts.model);
    const effort = normalizedClaudeEffort(req.row, req.opts.effort);
    const resolvedCwd = path.resolve(req.cwd);
    const rulesDigest = createHash("sha256").update(req.opts.rules).digest("hex").slice(0, 12);
    const sessionKey = `${req.binPath}\0${resolvedCwd}\0${req.opts.sessionId}\0${model}\0${effort}\0${rulesDigest}`;

    // If a turn is already active on the slot, drop and let caller fall back or start clean.
    if (this.session && (this.session.key !== sessionKey || this.session.dead || this.session.busy || this.session.child.exitCode !== null)) {
      this.dropSession();
    }
    const reused = Boolean(this.session);
    const entry = this.session ?? this.spawnSession(sessionKey, req.binPath, args, resolvedCwd);
    entry.stderr = "";
    entry.busy = true;
    this.touchIdle();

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
        this.touchIdle();
        resolve({
          code,
          stdout: resultLine || rawBuffer,
          stderr: entry.stderr,
          timedOut,
          reused,
        });
      };

      const onAbort = () => {
        this.dropSession();
        finish(null);
      };

      const timer = setTimeout(() => {
        timedOut = true;
        this.dropSession();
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
        this.dropSession();
        finish(1);
      }
    });
  }
}
