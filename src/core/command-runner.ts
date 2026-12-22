import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import { scrubSecrets } from "../shared/secret-scrub.js";

const ESC = String.fromCharCode(27);
const OSC_RE = new RegExp(`${ESC}\\][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)`, "g");
const CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const ESC2_RE = new RegExp(`${ESC}[@-Z\\\\-_]`, "g");

function stripTerminalCodes(raw: string): string {
  return raw.replace(OSC_RE, "").replace(CSI_RE, "").replace(ESC2_RE, "");
}

// Headless machine command runner for Viby: runs non-interactive commands from any folder (home by
// default) with process-group timeouts, stop support, background jobs, secret scrubbing, and clean
// detection of commands waiting for input or a password instead of hanging.

const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 300_000;
const MAX_BACKGROUND_MS = 600_000;
const MAX_CAPTURED_BYTES = 256 * 1024;
const KILL_GRACE_MS = 2_000;

const PASSWORD_OR_TTY_RE = /(?:sudo:\s*(?:a terminal is required|no password|a password is required)|\[sudo\]\s*password|enter passphrase|password:\s*$|permission denied \(publickey|could not read username|terminal prompts disabled|interactive authentication required)/im;

export interface CommandResult {
  id: string;
  command: string;
  cwd: string;
  status: "done" | "failed" | "timeout" | "stopped";
  code: number | null;
  signal: string | null;
  output: string;
  error: string | null;
  needsTerminal?: boolean;
  durationMs: number;
  startedAt: string;
  endedAt: string;
}

export interface BackgroundCommandHandle {
  id: string;
  command: string;
  cwd: string;
  startedAt: string;
  promise: Promise<CommandResult>;
}

/** Strips ANSI escapes, optionally scrubs secrets, and trims long output keeping head + tail. */
export function trimCommandOutput(raw: string, maxChars = 6000, scrub = true): string {
  const plain = stripTerminalCodes(raw).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const clean = scrub ? scrubSecrets(plain) : plain;
  const trimmed = clean.trim();
  if (trimmed.length <= maxChars) return trimmed;
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head;
  const omitted = trimmed.length - head - tail;
  return `${trimmed.slice(0, head).trimEnd()}\n… (${omitted} characters omitted) …\n${trimmed.slice(trimmed.length - tail).trimStart()}`;
}

export function clampCommandTimeout(seconds: number | undefined, background = false): number {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) {
    return background ? MAX_BACKGROUND_MS : DEFAULT_TIMEOUT_MS;
  }
  const ms = Math.round(seconds * 1000);
  return Math.max(MIN_TIMEOUT_MS, Math.min(background ? MAX_BACKGROUND_MS : MAX_TIMEOUT_MS, ms));
}

function nonInteractiveEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...extra,
    GIT_TERMINAL_PROMPT: "0",
    SUDO_ASKPASS: "/bin/false",
    DEBIAN_FRONTEND: "noninteractive",
    PAGER: "cat",
    GIT_PAGER: "cat",
    NO_COLOR: "1",
  };
}

function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already exited */
    }
  }
}

interface ActiveJob {
  id: string;
  command: string;
  cwd: string;
  startedAt: string;
  child: ChildProcess;
  stop: () => void;
  finished?: CommandResult;
}

export class CommandRunner {
  private readonly jobs = new Map<string, ActiveJob>();
  private seq = 0;

  private nextId(): string {
    this.seq += 1;
    return `cmd-${this.seq}`;
  }

  /** Runs a command headlessly and resolves with its trimmed output, exit code, and timing. */
  run(opts: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    scrub?: boolean;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
    onDone?: (result: CommandResult) => void;
  }): BackgroundCommandHandle {
    const id = this.nextId();
    const cwd = opts.cwd || os.homedir();
    const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const scrub = opts.scrub !== false;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const shell = process.platform === "win32" ? "cmd.exe" : "/bin/bash";
    const shellArgs = process.platform === "win32" ? ["/d", "/s", "/c", opts.command] : ["-c", opts.command];
    const child = spawn(shell, shellArgs, {
      cwd,
      env: nonInteractiveEnv(opts.env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let stopped = false;
    let killTimer: NodeJS.Timeout | undefined;

    const terminate = (reason: "timeout" | "stopped") => {
      if (settled || stopped || timedOut) return;
      if (reason === "timeout") timedOut = true;
      else stopped = true;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => {
        if (!settled) killGroup(child, "SIGKILL");
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    };

    const job: ActiveJob = {
      id,
      command: opts.command,
      cwd,
      startedAt,
      child,
      stop: () => terminate("stopped"),
    };
    this.jobs.set(id, job);

    const timer = setTimeout(() => terminate("timeout"), timeoutMs);
    timer.unref?.();

    const onAbort = () => terminate("stopped");
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const append = (which: "out" | "err", chunk: Buffer) => {
      const current = which === "out" ? stdout : stderr;
      if (current.length >= MAX_CAPTURED_BYTES) return;
      const next = current + chunk.toString("utf8");
      const bounded = next.length > MAX_CAPTURED_BYTES ? next.slice(0, MAX_CAPTURED_BYTES) : next;
      if (which === "out") stdout = bounded;
      else stderr = bounded;
    };

    child.stdout?.on("data", (chunk: Buffer) => append("out", chunk));
    child.stderr?.on("data", (chunk: Buffer) => append("err", chunk));

    const promise = new Promise<CommandResult>((resolve) => {
      const finish = (code: number | null, signal: string | null, spawnErr?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        opts.signal?.removeEventListener("abort", onAbort);
        const combinedRaw = [stdout, stderr].filter((part) => part.trim()).join(stdout.trim() && stderr.trim() ? "\n" : "");
        const needsTerminal = !stopped && !timedOut && code !== 0 && PASSWORD_OR_TTY_RE.test(combinedRaw);
        const output = trimCommandOutput(combinedRaw, 8000, scrub);
        let status: CommandResult["status"] = "done";
        let error: string | null = null;
        if (spawnErr) {
          status = "failed";
          error = spawnErr.message;
        } else if (timedOut) {
          status = "timeout";
          error = `Command timed out after ${Math.round(timeoutMs / 1000)}s.`;
        } else if (stopped) {
          status = "stopped";
          error = "Command stopped.";
        } else if (needsTerminal) {
          status = "failed";
          error = "Command asked for a password or interactive terminal. Re-run with options: \"terminal=true\" if you want to enter it yourself.";
        } else if (code !== 0) {
          status = "failed";
          error = `Exit ${code ?? signal ?? "?"}`;
        }
        const result: CommandResult = {
          id,
          command: opts.command,
          cwd,
          status,
          code,
          signal,
          output,
          error,
          ...(needsTerminal ? { needsTerminal: true } : {}),
          durationMs: Math.max(0, Date.now() - startedAtMs),
          startedAt,
          endedAt: new Date().toISOString(),
        };
        job.finished = result;
        if (this.jobs.size > 30) {
          for (const [oldId, oldJob] of this.jobs) {
            if (oldJob.finished) {
              this.jobs.delete(oldId);
              if (this.jobs.size <= 30) break;
            }
          }
        }
        opts.onDone?.(result);
        resolve(result);
      };
      child.once("error", (err) => finish(null, null, err));
      child.once("close", (code, sig) => finish(code, sig));
    });

    return { id, command: opts.command, cwd, startedAt, promise };
  }

  /** Stops a running command by id. Returns false when no active command matched. */
  stop(id: string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.finished) return false;
    job.stop();
    return true;
  }

  /** Stops every running command (used by Lockdown, Halt, and service close). */
  stopAll(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (!job.finished) {
        job.stop();
        count += 1;
      }
    }
    return count;
  }

  /** Status of a single command job, or null if unknown. */
  get(id: string): { id: string; command: string; cwd: string; running: boolean; startedAt: string; result?: CommandResult } | null {
    const job = this.jobs.get(id);
    if (!job) return null;
    return {
      id: job.id,
      command: job.command,
      cwd: job.cwd,
      running: !job.finished,
      startedAt: job.startedAt,
      ...(job.finished ? { result: job.finished } : {}),
    };
  }

  /** Lists active (and recent completed) commands. */
  list(): Array<{ id: string; command: string; cwd: string; running: boolean; startedAt: string; result?: CommandResult }> {
    return [...this.jobs.values()].map((job) => ({
      id: job.id,
      command: job.command,
      cwd: job.cwd,
      running: !job.finished,
      startedAt: job.startedAt,
      ...(job.finished ? { result: job.finished } : {}),
    }));
  }
}
