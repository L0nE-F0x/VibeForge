import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import type { TerminalLook } from "../src/shared/terminal-look.js";
import type { PtyActivity, PtyAnswers, PtyAsk, PtyData, PtyExit, PtyLine, PtyOp, PtyProgram, PtySnapshot, PtyStatus } from "./pty-protocol.js";

// The messages themselves are in pty-protocol.ts, which the host's JSDoc reads too.
export type { PtyActivity, PtyData, PtyExit, PtyProgram, PtySnapshot, PtyStatus } from "./pty-protocol.js";

type Waiter = { resolve: (answer: PtyAnswers[PtyOp]) => void; reject: (error: Error) => void; timer: NodeJS.Timeout | undefined };

/** How many of the host's last stderr lines are kept to say why it stopped. */
const STDERR_LINES = 20;

/**
 * How long a request waits for the host's answer. A screen read waits for the mirror to catch up
 * with the output, and stopping a recording for its files, so those get longer.
 */
export const REQUEST_TIMEOUT_MS: Record<PtyOp, number> = {
  spawn: 5000,
  write: 5000,
  send: 5000,
  resize: 5000,
  kill: 5000,
  foreground: 5000,
  list: 5000,
  snapshot: 30_000,
  screen: 30_000,
  look: 30_000,
  press: 30_000,
  record: 30_000,
  scrub: 5000,
  // A quit gives the host its own time (shutdown below).
  shutdown: 0,
};

/** How often the host is asked whether it is still answering, and how long it may take. */
export const PING_MS = 10_000;

/**
 * What the terminal host runs on. In VibeForge that is Electron's own binary started as plain Node
 * (ELECTRON_RUN_AS_NODE), so no system Node is needed, and its libuv (1.52 with Electron 45's
 * Node 24) is not 1.51, which loses a program's last output when it ends while the host is behind.
 * node-pty's addon is Node-API, so it loads on any Node, this one included. VIBEFORGE_NODE names
 * another Node instead, to try the host on it; outside Electron (the tests) it is the Node running.
 */
export function hostRuntime(
  env: NodeJS.ProcessEnv,
  self: { execPath: string; electron?: string; override?: string } = { execPath: process.execPath, electron: process.versions.electron, override: process.env.VIBEFORGE_NODE },
): { command: string; env: NodeJS.ProcessEnv } {
  if (self.override) return { command: self.override, env };
  if (self.electron) return { command: self.execPath, env: { ...env, ELECTRON_RUN_AS_NODE: "1" } };
  return { command: self.execPath, env };
}

/**
 * Client for electron/pty-host.cjs, which owns every terminal. It runs on what hostRuntime says.
 */
export class PtySupervisor {
  private child: ChildProcessWithoutNullStreams | null = null;
  private readonly waiting = new Map<string, Waiter>();
  private seq = 0;
  private stopping = false;
  readonly onData = new Set<(event: PtyData) => void>();
  readonly onExit = new Set<(event: PtyExit) => void>();
  readonly onProgram = new Set<(event: PtyProgram) => void>();
  readonly onActivity = new Set<(event: PtyActivity) => void>();
  readonly onStatus = new Set<(event: PtyStatus) => void>();
  readonly onCrash = new Set<(message: string) => void>();
  /** The host stopped answering (true), or answers again (false). */
  readonly onStall = new Set<(stalled: boolean) => void>();
  private pinger: NodeJS.Timeout | null = null;
  /** When the ask still unanswered went out. */
  private pingSent: number | null = null;
  private stalled = false;
  private readonly timeouts: Record<PtyOp, number>;
  private readonly pingMs: number;

  /** Shorter waits than the defaults, for tests. */
  constructor(options: { timeouts?: Partial<Record<PtyOp, number>>; pingMs?: number } = {}) {
    this.timeouts = { ...REQUEST_TIMEOUT_MS, ...options.timeouts };
    this.pingMs = options.pingMs ?? PING_MS;
  }
  /** Each line the host writes to stderr: why node-pty failed to load, a full disk, an uncaught error. */
  readonly onStderr = new Set<(line: string) => void>();
  /** The host's last stderr lines, for the reason a start failed. */
  private stderrTail: string[] = [];

  /** The Node and libuv the running host said it is on, for the log and Copy diagnostics. */
  runtime: { node: string; uv: string } | null = null;

  async start(appRoot: string, env: NodeJS.ProcessEnv): Promise<void> {
    const runtime = hostRuntime(env);
    const script = path.join(appRoot, "electron", "pty-host.cjs");
    this.stopping = false;
    this.runtime = null;
    const child = spawn(runtime.command, [script], { cwd: appRoot, env: runtime.env, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.on("error", () => undefined);
    this.child = child;
    this.stderrTail = [];
    let partial = "";
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      process.stderr.write(`[pty-host] ${chunk}`);
      const lines = `${partial}${chunk}`.split("\n");
      partial = lines.pop() ?? "";
      if (partial.length > 4000) partial = partial.slice(-4000);
      for (const line of lines) {
        if (!line.trim()) continue;
        this.stderrTail = [...this.stderrTail, line.slice(0, 1000)].slice(-STDERR_LINES);
        for (const handler of this.onStderr) handler(line);
      }
    });
    /** A start error with the host's last words, which say why (node-pty that didn't load, for one). */
    const why = (message: string) => {
      const said = [...this.stderrTail, partial.trim()].filter(Boolean).slice(-6).join("\n");
      return new Error(said ? `${message}\n${said}` : message);
    };
    // A host that dies before it is ready failed to start (the rejection below says so); only
    // one that stops later has crashed.
    let started = false;
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.child === child) this.child = null;
        reject(new Error("The terminal host did not start within 10 seconds."));
        child.kill("SIGKILL");
      }, 10_000);
      lines.on("line", (line) => {
        if (line.startsWith('{"event":"ready"')) {
          clearTimeout(timer);
          try {
            const said = JSON.parse(line) as { node?: unknown; uv?: unknown };
            if (typeof said.node === "string" && typeof said.uv === "string") this.runtime = { node: said.node, uv: said.uv };
          } catch {
            /* a ready line is all start needs */
          }
          resolve();
          return;
        }
        this.onLine(line);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        // stderr can still hold the reason when the exit is seen; give it a moment to arrive.
        setTimeout(() => reject(why(`The terminal host exited during start (code ${code}).`)), 50);
      });
      // A host that couldn't be started at all (no such file, no permission) never exits: say so
      // now instead of waiting out the ten seconds, and don't count it as running.
      child.on("error", (error) => {
        clearTimeout(timer);
        if (this.child === child) this.child = null;
        reject(why(`The terminal host could not start: ${error.message}`));
      });
    });
    child.on("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = null;
      this.stopPinging();
      for (const [id, waiter] of this.waiting) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("The terminal host stopped."));
        this.waiting.delete(id);
      }
      if (started && !this.stopping) for (const handler of this.onCrash) handler(`The terminal host stopped (${signal ?? code}).`);
    });
    await ready;
    started = true;
    this.startPinging(child);
  }

  /**
   * Every PING_MS the host is asked for its terminal list, the cheapest question it answers. One
   * not answered by the next ask is a stall: the host is alive but stuck, and every terminal with it.
   * A stuck host is left running: ending it would end every terminal, which is the person's call.
   */
  private startPinging(child: ChildProcessWithoutNullStreams): void {
    this.stopPinging();
    this.pinger = setInterval(() => {
      if (this.child !== child) return this.stopPinging();
      if (this.pingSent !== null) {
        // After this turn's reads: an answer that came in while the main process was busy counts.
        if (!this.stalled)
          setImmediate(() => {
            if (this.child !== child || this.pingSent === null || this.stalled) return;
            this.stalled = true;
            for (const handler of this.onStall) handler(true);
          });
        return;
      }
      this.pingSent = Date.now();
      this.request({ op: "list" }, 0).then(
        () => {
          this.pingSent = null;
          if (!this.stalled) return;
          this.stalled = false;
          for (const handler of this.onStall) handler(false);
        },
        () => {
          this.pingSent = null;
        },
      );
    }, this.pingMs);
    this.pinger.unref?.();
  }

  private stopPinging(): void {
    if (this.pinger) clearInterval(this.pinger);
    this.pinger = null;
    this.pingSent = null;
    this.stalled = false;
  }

  get running(): boolean {
    return this.child !== null;
  }

  private onLine(line: string): void {
    let msg: PtyLine;
    try {
      const parsed: unknown = JSON.parse(line);
      // JSON that isn't an object (a bare number some library printed) is no message.
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as PtyLine;
    } catch {
      return;
    }
    if ("reqId" in msg) {
      const waiter = this.waiting.get(msg.reqId);
      if (!waiter) return;
      this.waiting.delete(msg.reqId);
      clearTimeout(waiter.timer);
      if (msg.ok === false) waiter.reject(new Error(String(msg.error || "Terminal request failed.")));
      else waiter.resolve(msg);
      return;
    }
    if (msg.event === "data") {
      const event: PtyData = {
        ptyId: String(msg.ptyId),
        data: String(msg.data ?? ""),
        first: Number(msg.first ?? 0),
        seq: Number(msg.seq ?? 0),
      };
      for (const handler of this.onData) handler(event);
    } else if (msg.event === "exit") {
      const signal = typeof msg.signal === "number" && msg.signal > 0 ? msg.signal : null;
      const event: PtyExit = {
        ptyId: String(msg.ptyId),
        // node-pty reports a program killed by a signal (a crash, the out-of-memory killer) with
        // code 0 beside it; it gave no code, and 0 would read as success.
        exitCode: signal === null && typeof msg.exitCode === "number" ? msg.exitCode : null,
        signal,
      };
      for (const handler of this.onExit) handler(event);
    } else if (msg.event === "program") {
      const event: PtyProgram = {
        ptyId: String(msg.ptyId),
        argv: Array.isArray(msg.argv) ? msg.argv.map(String) : null,
        cwd: typeof msg.cwd === "string" ? msg.cwd : null,
      };
      for (const handler of this.onProgram) handler(event);
    } else if (msg.event === "activity") {
      const event: PtyActivity = { ptyId: String(msg.ptyId), working: msg.working === true };
      for (const handler of this.onActivity) handler(event);
    } else if (msg.event === "status") {
      const event: PtyStatus = { ptyId: String(msg.ptyId), status: msg.status ?? null };
      for (const handler of this.onStatus) handler(event);
    }
  }

  /** Asks the host; gives up after `timeoutMs` (0: waits as long as the host lives). */
  private request<A extends PtyAsk>(ask: A, timeoutMs = this.timeouts[ask.op]): Promise<PtyAnswers[A["op"]]> {
    const child = this.child;
    if (!child) return Promise.reject(new Error("The terminal host is not running. Restart VibeForge."));
    this.seq += 1;
    const reqId = `r${this.seq}`;
    return new Promise((resolve, reject) => {
      // An answer that comes after this is dropped: its waiter is gone.
      const timer = timeoutMs
        ? setTimeout(() => {
            if (this.waiting.delete(reqId)) reject(new Error("The terminal host did not answer in time."));
          }, timeoutMs)
        : undefined;
      timer?.unref?.();
      this.waiting.set(reqId, { resolve: resolve as Waiter["resolve"], reject, timer });
      child.stdin.write(`${JSON.stringify({ ...ask, reqId })}\n`);
    });
  }

  async spawn(opts: { cwd: string; argv: string[]; env?: Record<string, string | null>; runDir: string | null; pasteInput: string | null; cols?: number; rows?: number; scrubSecrets?: boolean }) {
    const result = await this.request({ op: "spawn", ...opts });
    return { ptyId: String(result.ptyId), pid: Number(result.pid), ...(typeof result.ptyToken === "string" ? { ptyToken: result.ptyToken } : {}) };
  }

  async write(ptyId: string, data: string): Promise<void> {
    await this.request({ op: "write", ptyId, data });
  }

  async send(ptyId: string, text: string, enter = true): Promise<void> {
    await this.request({ op: "send", ptyId, text, enter });
  }

  /** The foreground program right now. `known: false` means the read failed, not that the shell is back. */
  async foreground(ptyId: string): Promise<{ known: boolean; argv: string[] | null; cwd: string | null }> {
    const result = await this.request({ op: "foreground", ptyId });
    const argv = Array.isArray(result.argv) ? result.argv.filter((arg): arg is string => typeof arg === "string" && arg.length > 0) : null;
    return { known: result.known === true, argv: argv && argv.length > 0 ? argv : null, cwd: typeof result.cwd === "string" ? result.cwd : null };
  }

  async resize(ptyId: string, cols: number, rows: number): Promise<void> {
    await this.request({ op: "resize", ptyId, cols, rows });
  }

  async kill(ptyId: string): Promise<void> {
    await this.request({ op: "kill", ptyId });
  }

  /** Start recording a shell's terminal into a run folder, or (null) stop and write its files. */
  async record(ptyId: string, runDir: string | null, scrubSecrets?: boolean): Promise<void> {
    await this.request({ op: "record", ptyId, runDir, ...(scrubSecrets !== undefined ? { scrubSecrets } : {}) });
  }

  /** Toggle secret scrubbing for persisted scrollback and transcripts inside the terminal host. */
  async setScrubSecrets(enabled: boolean): Promise<void> {
    if (!this.child) return;
    await this.request({ op: "scrub", enabled });
  }

  async snapshot(ptyId: string): Promise<PtySnapshot> {
    const result = await this.request({ op: "snapshot", ptyId });
    return {
      ansi: String(result.ansi ?? ""),
      plain: String(result.plain ?? ""),
      seq: Number(result.seq ?? 0),
      cols: Number(result.cols ?? 0),
      rows: Number(result.rows ?? 0),
      alive: Boolean(result.alive),
    };
  }

  /** The last lines of a terminal as plain text: what a person would read there now. */
  async screen(ptyId: string): Promise<string> {
    const result = await this.request({ op: "screen", ptyId });
    return String(result.plain ?? "");
  }

  /** Whether the CLI in a terminal has started and takes pasted text. */
  async ready(ptyId: string): Promise<boolean> {
    return (await this.request({ op: "screen", ptyId })).ready === true;
  }

  /** What a terminal shows now, row by row, with its cursor and what its program says about itself; null once it has ended. */
  async look(ptyId: string): Promise<TerminalLook | null> {
    const { alive, rows, solid, cursor, ready, status } = await this.request({ op: "look", ptyId });
    return alive ? { rows, solid, cursor, ready, status } : null;
  }

  /**
   * Type Enter ("\r") or Alt+M ("\x1bm"), but only if these rows are still on the screen, one under
   * the other with the cursor in them, and the program hasn't said it is blocked. With `menu` the
   * rows are a prompt with its answers, and Up and Down go in as well. Whether it was typed.
   */
  async press(ptyId: string, key: string, rows: readonly string[], menu = false): Promise<boolean> {
    return (await this.request({ op: "press", ptyId, key, rows, ...(menu ? { menu } : {}) })).pressed === true;
  }

  /** Stop every session, let the host write their files, then end it. */
  async shutdown(timeoutMs = 7000): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.stopping = true;
    this.stopPinging();
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      await Promise.race([this.request({ op: "shutdown" }), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    } catch {
      /* the host may already be gone */
    }
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), 1500);
    await exited;
    clearTimeout(timer);
  }
}
