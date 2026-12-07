import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LocalServerPlan, LocalServerProblem, LocalServerState } from "../shared/local.js";

// The Local AI server VibeForge starts from Settings → Local AI (llama.cpp, Ollama, LM Studio or a
// command of your own): one at a time, in its own process group, ended when VibeForge quits.

/** How many of its last lines the card can show. */
const LOG_LINES = 200;
const LOG_LINE_CHARS = 400;
/** A model that loads as the server starts (a launch script) can take a while off a slow disk. */
const READY_WITHIN_MS = 180_000;
const POLL_MS = 750;
/** How long it has to end after SIGTERM before SIGKILL. */
const STOP_GRACE_MS = 4000;
/** The log file starts again past this size, the part before kept beside it as `.1`: a server left running prints for days. */
const LOG_MAX_BYTES = 4 * 1024 * 1024;
/** The card hears about new lines at most this often; a busy server prints many a second. */
const LOG_TELL_MS = 250;

const IDLE: LocalServerState = { status: "stopped", url: null, shown: null, pid: null, since: null, problem: null, detail: null, log: [] };

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

export interface LocalServerRunnerOptions {
  /** Where everything it prints is written too, fresh on each start. */
  logFile: string;
  /**
   * Where the server VibeForge started is noted while it runs, so that one left behind (VibeForge
   * crashed, or was killed) is found and ended the next time, instead of holding its port and the
   * GPU's memory. Without it nothing is noted.
   */
  pidFile?: string;
  logMaxBytes?: number;
  /** Whether a Local AI server answers at this address. */
  probe: (url: string) => Promise<boolean>;
  onChange: () => void;
  /** Once it answers, with the address it answers at. */
  onReady?: (url: string) => void;
  spawn?: typeof nodeSpawn;
  now?: () => Date;
  readyWithinMs?: number;
  pollMs?: number;
  stopGraceMs?: number;
}

export class LocalServerRunner {
  private state: LocalServerState = IDLE;
  private plan: LocalServerPlan | null = null;
  private child: ChildProcess | null = null;
  /** Resolves when the process VibeForge started has ended. */
  private ended: Promise<void> = Promise.resolve();
  /** Bumped by every start and stop, so what an older one was waiting for is let go. */
  private generation = 0;
  private stopping: Promise<LocalServerState> | null = null;
  private lines: string[] = [];
  private partial = "";
  private logStream: fs.WriteStream | null = null;
  private logBytes = 0;
  private logTell: NodeJS.Timeout | null = null;
  /** Ending a server left by an earlier VibeForge; a start waits for it. */
  private reaping: Promise<boolean> | null = null;

  constructor(private readonly options: LocalServerRunnerOptions) {}

  view(): LocalServerState {
    return { ...this.state, log: [...this.lines] };
  }

  /** It is starting or running. */
  isUp(): boolean {
    return this.state.status === "starting" || this.state.status === "running";
  }

  /** Settings that can't start a server: said on the card instead of the last start's outcome. */
  refuse(problem: LocalServerProblem): LocalServerState {
    if (this.isUp() || this.state.status === "stopping") return this.view();
    this.set({ ...IDLE, status: "failed", problem });
    return this.view();
  }

  /**
   * Ends a server an earlier VibeForge started and left running (it crashed, or was killed): the
   * process noted in `pidFile`, when it is still that very process. True when one was ended.
   * Its output went to a pipe nobody reads any more, so it can't be taken over; it is started again
   * when asked for.
   */
  reap(): Promise<boolean> {
    this.reaping ??= this.endLeftover().finally(() => {
      this.reaping = null;
    });
    return this.reaping;
  }

  private async endLeftover(): Promise<boolean> {
    const file = this.options.pidFile;
    if (!file || this.child) return false;
    const noted = readNote(file);
    if (!noted) return false;
    const alive = () => processStart(noted.pid) === noted.started && bootId() === noted.boot;
    if (!alive()) {
      fs.rmSync(file, { force: true });
      return false;
    }
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    signalGroup(noted.pid, "SIGTERM");
    const gone = async (within: number) => {
      const end = Date.now() + within;
      while (Date.now() < end) {
        if (!alive()) return true;
        await delay(50);
      }
      return !alive();
    };
    if (!(await gone(grace))) {
      signalGroup(noted.pid, "SIGKILL");
      await gone(1000);
    }
    fs.rmSync(file, { force: true });
    return true;
  }

  async start(plan: LocalServerPlan): Promise<LocalServerState> {
    if (this.stopping) await this.stopping;
    if (this.isUp()) return this.view();
    // One left by an earlier VibeForge would answer at the address and be taken for somebody else's.
    await this.reap();
    if (this.isUp()) return this.view();
    if (await this.options.probe(plan.url)) {
      // Something already answers there: one VibeForge didn't start, or one started outside it.
      this.set({ ...IDLE, status: "failed", url: plan.url, shown: plan.shown, problem: "busy", detail: plan.url });
      return this.view();
    }
    const generation = ++this.generation;
    this.plan = plan;
    this.lines = [];
    this.partial = "";
    this.openLog(`$ ${plan.shown}\n`);
    const now = (this.options.now ?? (() => new Date()))();
    let child: ChildProcess;
    try {
      child = (this.options.spawn ?? nodeSpawn)(plan.bin, plan.args, {
        cwd: os.homedir(),
        env: { ...process.env, ...plan.env },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      this.closeLog();
      this.set({ ...IDLE, status: "failed", url: plan.url, shown: plan.shown, problem: "spawn", detail: error instanceof Error ? error.message : String(error) });
      return this.view();
    }
    this.child = child;
    // A server that goes on by itself (`lms server start`) is stopped by its own command, not found by its process.
    if (!plan.oneShot) this.note(child);
    this.ended = new Promise((resolve) => child.once("close", () => resolve()));
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => this.take(chunk));
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => this.take(chunk));
    child.once("error", (error) => {
      if (this.child === child) this.child = null;
      this.unnote(child);
      if (generation !== this.generation) return;
      this.closeLog();
      this.set({ ...this.state, status: "failed", pid: null, problem: "spawn", detail: error.message });
    });
    child.once("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      this.unnote(child);
      if (generation !== this.generation) return;
      // `lms server start` ends once LM Studio's server runs on its own: that's not a failure.
      if (plan.oneShot && code === 0) {
        this.set({ ...this.state, pid: null });
        return;
      }
      this.flushPartial();
      this.closeLog();
      this.set({ ...this.state, status: "failed", pid: null, problem: "exited", detail: signal ?? String(code ?? "") });
    });
    this.set({ status: "starting", url: plan.url, shown: plan.shown, pid: child.pid ?? null, since: now.toISOString(), problem: null, detail: null, log: [] });
    void this.waitReady(generation, plan);
    return this.view();
  }

  /** Ends the server VibeForge started; a server it didn't start is left alone. */
  stop(): Promise<LocalServerState> {
    if (this.stopping) return this.stopping;
    if (!this.isUp() && !this.child) return Promise.resolve(this.view());
    this.generation += 1;
    this.set({ ...this.state, status: "stopping" });
    this.stopping = this.endIt().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }

  /**
   * VibeForge is going: end it without waiting. It is asked to end, and a small process that
   * outlives VibeForge ends it for good if it hasn't by the usual grace (a server busy loading a
   * model can ignore the first for a long while, holding the GPU's memory).
   */
  dispose(): void {
    this.generation += 1;
    const plan = this.plan;
    const child = this.child;
    if (child) {
      this.signal(child, "SIGTERM");
      this.killLater(child);
    }
    if (this.logTell) clearTimeout(this.logTell);
    this.logTell = null;
    if (plan?.stop && this.isUp()) {
      try {
        (this.options.spawn ?? nodeSpawn)(plan.stop.bin, plan.stop.args, { stdio: "ignore", detached: true }).unref();
      } catch {
        /* going anyway */
      }
    }
    this.closeLog();
  }

  private async endIt(): Promise<LocalServerState> {
    const plan = this.plan;
    const grace = this.options.stopGraceMs ?? STOP_GRACE_MS;
    if (plan?.stop) await this.runQuietly(plan.stop.bin, plan.stop.args, grace);
    const child = this.child;
    if (child && child.exitCode === null && child.signalCode === null) {
      this.signal(child, "SIGTERM");
      const ended = await Promise.race([this.ended.then(() => true), delay(grace).then(() => false)]);
      if (!ended) {
        this.signal(child, "SIGKILL");
        await Promise.race([this.ended, delay(1000)]);
      }
    }
    this.child = null;
    this.flushPartial();
    this.closeLog();
    this.set({ ...this.state, status: "stopped", pid: null, problem: null, detail: null });
    return this.view();
  }

  private async waitReady(generation: number, plan: LocalServerPlan): Promise<void> {
    const deadline = Date.now() + (this.options.readyWithinMs ?? READY_WITHIN_MS);
    const poll = this.options.pollMs ?? POLL_MS;
    while (generation === this.generation && this.state.status === "starting") {
      if (await this.options.probe(plan.url)) {
        if (generation !== this.generation || this.state.status !== "starting") return;
        this.set({ ...this.state, status: "running" });
        this.options.onReady?.(plan.url);
        return;
      }
      if (Date.now() >= deadline) {
        await this.stop();
        this.set({ ...this.state, status: "failed", problem: "timeout", detail: plan.url });
        return;
      }
      await delay(poll);
    }
  }

  private runQuietly(bin: string, args: string[], withinMs: number): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      try {
        const child = (this.options.spawn ?? nodeSpawn)(bin, args, { stdio: ["ignore", "pipe", "pipe"], env: process.env });
        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => this.take(chunk));
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => this.take(chunk));
        child.once("error", finish);
        child.once("close", finish);
      } catch {
        finish();
      }
      setTimeout(finish, withinMs).unref?.();
    });
  }

  private signal(child: ChildProcess, sig: NodeJS.Signals): void {
    if (child.pid === undefined) return;
    try {
      // Its whole group: a launch script's llama-server goes with it.
      process.kill(-child.pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* already gone */
      }
    }
  }

  /** SIGKILL for `child`'s group after the grace, from a process of its own: this one won't be there to send it. */
  private killLater(child: ChildProcess): void {
    const pid = child.pid;
    const started = pid === undefined ? null : processStart(pid);
    // Only ever that very process: its start time is checked again before the kill, in case the number is someone else's by then.
    // `kill -s KILL --` is the form every /bin/sh takes: dash (Debian, Ubuntu) reads the `--` after `-KILL` as a process number.
    if (pid === undefined || !started || !/^\d+$/.test(started)) return;
    const seconds = Math.max(1, Math.ceil((this.options.stopGraceMs ?? STOP_GRACE_MS) / 1000));
    const script = `sleep ${seconds}; [ "$(sed 's/.*) //' /proc/${pid}/stat 2>/dev/null | cut -d' ' -f20)" = "${started}" ] && kill -s KILL -- -${pid}`;
    try {
      (this.options.spawn ?? nodeSpawn)("/bin/sh", ["-c", script], { stdio: "ignore", detached: true }).unref();
    } catch {
      /* the next start finds it by its note and ends it then */
    }
  }

  private note(child: ChildProcess): void {
    const file = this.options.pidFile;
    const started = child.pid === undefined ? null : processStart(child.pid);
    const boot = bootId();
    if (!file || child.pid === undefined || !started || !boot) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ pid: child.pid, started, boot })}\n`, { mode: 0o600 });
    } catch {
      /* not noted: a leftover would show as "busy", as before */
    }
  }

  /** The note goes once the process it names has ended. */
  private unnote(child: ChildProcess): void {
    const file = this.options.pidFile;
    if (!file || readNote(file)?.pid !== child.pid) return;
    fs.rmSync(file, { force: true });
  }

  private take(chunk: string): void {
    this.writeLog(chunk);
    const text = this.partial + chunk.replace(ANSI, "").replace(/\r(?!\n)/g, "\n");
    const parts = text.split(/\r?\n/);
    this.partial = (parts.pop() ?? "").slice(0, LOG_LINE_CHARS);
    if (!parts.length) return;
    for (const line of parts) if (line.trim()) this.lines.push(line.slice(0, LOG_LINE_CHARS));
    if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
    // The card is told soon, not per chunk: each telling has the window ask for the whole view again.
    this.logTell ??= setTimeout(() => {
      this.logTell = null;
      this.options.onChange();
    }, LOG_TELL_MS);
    this.logTell.unref?.();
  }

  /** To the log file, which starts again once it is `logMaxBytes` long; what was in it stays as `<file>.1` until the next time. */
  private writeLog(chunk: string): void {
    if (!this.logStream) return;
    this.logBytes += Buffer.byteLength(chunk);
    if (this.logBytes > (this.options.logMaxBytes ?? LOG_MAX_BYTES) && this.plan) {
      const shown = this.plan.shown;
      this.closeLog();
      try {
        fs.renameSync(this.options.logFile, `${this.options.logFile}.1`);
      } catch {
        /* started again in place */
      }
      this.openLog(`$ ${shown}\n(the log before this is in ${path.basename(this.options.logFile)}.1)\n`);
      this.logBytes = Buffer.byteLength(chunk);
    }
    this.logStream?.write(chunk);
  }

  private flushPartial(): void {
    if (!this.partial.trim()) return;
    this.lines.push(this.partial);
    this.partial = "";
    if (this.lines.length > LOG_LINES) this.lines.splice(0, this.lines.length - LOG_LINES);
  }

  private openLog(head: string): void {
    this.closeLog();
    this.logBytes = 0;
    try {
      fs.mkdirSync(path.dirname(this.options.logFile), { recursive: true });
      const stream = fs.createWriteStream(this.options.logFile, { flags: "w" });
      stream.on("error", () => {
        if (this.logStream === stream) this.logStream = null;
      });
      stream.write(head);
      this.logStream = stream;
    } catch {
      this.logStream = null;
    }
  }

  private closeLog(): void {
    const stream = this.logStream;
    this.logStream = null;
    stream?.end();
  }

  private set(next: LocalServerState): void {
    this.state = { ...next, log: [] };
    if (this.logTell) clearTimeout(this.logTell);
    this.logTell = null;
    this.options.onChange();
  }
}

interface Note {
  pid: number;
  /** When the process started, as the kernel counts it: with `boot`, what tells it from a later one given the same number. */
  started: string;
  boot: string;
}

function readNote(file: string): Note | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Note> | null;
    if (!raw || typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 1 || typeof raw.started !== "string" || !/^\d+$/.test(raw.started) || typeof raw.boot !== "string" || !raw.boot) return null;
    return { pid: raw.pid, started: raw.started, boot: raw.boot };
  } catch {
    return null;
  }
}

/** A process's start time from /proc (the 22nd field of its stat line, after a name that may hold anything); null when it isn't there. */
function processStart(pid: number): string | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // Ended and only waiting to be collected: gone, for every purpose here.
    return fields[0] === "Z" ? null : (fields[19] ?? null);
  } catch {
    return null;
  }
}

function bootId(): string | null {
  try {
    return fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || null;
  } catch {
    return null;
  }
}

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* already gone */
    }
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref?.());
}
