import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostRuntime, PtySupervisor } from "../electron/supervisor.js";
import { wrapForCopy } from "../src/core/copy-setup.js";
import type { ProgramStatus, TerminalLook } from "../src/shared/terminal-look.js";

// Drives the shipped PTY host (electron/pty-host.cjs) over its JSON-lines protocol with
// plain bash. No model CLI is started.

type Message = Record<string, unknown>;
type Numbered = { last: number; partial: string; after: string | null };

class Host {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly waiting = new Map<string, (msg: Message) => void>();
  private readonly lines: readline.Interface;
  private seq = 0;
  readonly events: Message[] = [];
  /** What each terminal printed, counted rather than kept: a flood would fill the test's memory. */
  readonly printed = new Map<string, number>();
  /** Terminals whose output is kept whole, with each batch's last number: see keep(). */
  readonly kept = new Map<string, Array<{ seq: number; data: string }>>();
  /** Each terminal's output read as the lines 1, 2, 3…, checked as it arrives: see counted(). */
  private readonly numbered = new Map<string, Numbered>();
  readonly ready: Promise<Message>;

  /** On the Node running the tests, unless told what to run the host on (see hostRuntime). */
  constructor(runtime?: { command: string; env: NodeJS.ProcessEnv; nodeArgs?: string[] }) {
    const env = { ...process.env, PS1: "$ ", HISTFILE: "/dev/null" };
    const { command, env: hostEnv } = runtime ?? { command: process.execPath, env };
    this.child = spawn(command, [...(runtime?.nodeArgs ?? []), path.join(__dirname, "..", "electron", "pty-host.cjs")], { env: { ...env, ...hostEnv } });
    const lines = readline.createInterface({ input: this.child.stdout });
    this.lines = lines;
    this.ready = new Promise((resolve) => {
      lines.on("line", (line) => {
        const msg = JSON.parse(line) as Message;
        if (msg.event === "ready") resolve(msg);
        if (typeof msg.reqId === "string") this.waiting.get(msg.reqId)?.(msg);
        else if (msg.event === "data") {
          this.printed.set(String(msg.ptyId), (this.printed.get(String(msg.ptyId)) ?? 0) + String(msg.data).length);
          this.kept.get(String(msg.ptyId))?.push({ seq: Number(msg.seq), data: String(msg.data) });
          this.number(String(msg.ptyId), String(msg.data));
        }
        else this.events.push(msg);
      });
    });
  }

  request(body: Message): Promise<Message> {
    this.seq += 1;
    const reqId = `t${this.seq}`;
    return new Promise((resolve) => {
      this.waiting.set(reqId, resolve);
      this.child.stdin.write(`${JSON.stringify({ ...body, reqId })}\n`);
    });
  }

  /**
   * Every terminal's output is read as numbered lines (what `seq` prints) as it arrives, so a flood
   * is checked for order without being kept. The first line that isn't the next number, or isn't a
   * number at all, ends the count there.
   */
  private number(ptyId: string, data: string): void {
    let state = this.numbered.get(ptyId);
    if (!state) {
      state = { last: 0, partial: "", after: null };
      this.numbered.set(ptyId, state);
    }
    if (state.after !== null) return;
    const lines = `${state.partial}${data}`.split("\r\n");
    state.partial = lines.pop() ?? "";
    for (const line of lines) {
      if (line !== String(state.last + 1)) {
        state.after = line;
        return;
      }
      state.last += 1;
    }
    // A pause in reading can split a line's "\r\n" between two pieces.
    if (!/^\d*\r?$/.test(state.partial)) state.after = state.partial;
  }

  /** The last number of an unbroken 1, 2, 3… this terminal printed, and the line that came next. */
  counted(ptyId: string): { last: number; after: string | null } {
    const state = this.numbered.get(ptyId);
    return { last: state?.last ?? 0, after: state ? (state.after ?? state.partial) : null };
  }

  /** Keep everything this terminal prints from now on. */
  keep(ptyId: string): void {
    this.kept.set(ptyId, []);
  }

  async screen(ptyId: string): Promise<string> {
    const snap = await this.request({ op: "snapshot", ptyId });
    return String(snap.ansi).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
  }

  async until(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
    const start = Date.now();
    while (!(await check())) {
      if (Date.now() - start > timeoutMs) throw new Error("timed out");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Stop reading the host for a while, the way a busy Electron main process does. */
  async hold(ms: number): Promise<void> {
    this.lines.pause();
    this.child.stdout.pause();
    await new Promise((resolve) => setTimeout(resolve, ms));
    this.lines.resume();
    this.child.stdout.resume();
  }

  /** The host's peak memory so far, in MB (Linux). */
  peakMb(): number {
    const status = fs.readFileSync(`/proc/${this.child.pid}/status`, "utf8");
    return Number(status.match(/VmHWM:\s+(\d+)/)?.[1] ?? 0) / 1024;
  }

  exitOf(ptyId: string): Message | undefined {
    return this.events.find((event) => event.event === "exit" && event.ptyId === ptyId);
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return resolve();
      this.child.once("exit", () => resolve());
      this.child.stdin.end();
    });
  }

  /** Sends the host a signal; how it ended. */
  signal(name: NodeJS.Signals): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    return new Promise((resolve) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
      this.child.kill(name);
    });
  }
}

const hosts: Host[] = [];
async function startHost(runtime?: { command: string; env: NodeJS.ProcessEnv; nodeArgs?: string[] }): Promise<Host> {
  const host = new Host(runtime);
  hosts.push(host);
  await host.ready;
  return host;
}

/** Processes a test let go of on purpose (a host whose parent it killed): gone after it, whatever happened. */
const strays: number[] = [];

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.close()));
  for (const pid of strays.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* gone, as it should be */
    }
  }
});

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-pty-"));
}

const BASH = ["/bin/bash", "--norc", "--noprofile", "-i"];

/** Whether a process is still there, zombies included as gone. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^State:\s+Z/m.test(fs.readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

/**
 * Electron's own binary, which VibeForge runs the host on; absent where Electron isn't installed.
 * Read from its path.txt rather than require("electron"), which fetches a missing binary on the
 * spot: part-way through a run, tests/unit/install.test.ts could read its folder half unpacked. CI
 * fetches it before the tests start.
 */
function electronBinary(): string | null {
  const electron = path.resolve(import.meta.dirname, "..", "node_modules", "electron");
  try {
    const found = path.join(electron, "dist", fs.readFileSync(path.join(electron, "path.txt"), "utf8").trim());
    return fs.existsSync(found) ? found : null;
  } catch {
    return null;
  }
}

describe("pty host", () => {
  it.skipIf(!electronBinary())("runs on Electron's own Node, and its terminals don't inherit the switch that made it Node", async () => {
    const runtime = hostRuntime({ ...process.env }, { execPath: electronBinary()!, electron: "45" });
    expect(runtime.env.ELECTRON_RUN_AS_NODE).toBe("1");
    const host = new Host(runtime);
    hosts.push(host);
    const ready = await host.ready;
    // Electron 45's Node 24, whose libuv (1.52) keeps a program's last output that 1.51 loses.
    expect(Number(String(ready.node).split(".")[0])).toBeGreaterThanOrEqual(24);
    const [major, minor] = String(ready.uv).split(".").map(Number);
    expect(major * 100 + minor).toBeGreaterThanOrEqual(152);
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", 'seq 1 3000; echo "switch=[$ELECTRON_RUN_AS_NODE]"'] })).ptyId);
    await host.until(() => host.exitOf(pty) !== undefined);
    // Every line, in order, then the switch, empty: VS Code started in this terminal starts as VS Code.
    expect(host.counted(pty)).toEqual({ last: 3000, after: "switch=[]" });
  });

  it("starts terminals that aren't the tmux pane, or the size, of the terminal VibeForge came from", async () => {
    const from = { TMUX: "/tmp/tmux-1000/default,4242,0", TMUX_PANE: "%7", STY: "4242.pts-0.box", WINDOWID: "4242", COLUMNS: "80", LINES: "24" };
    const host = await startHost({ command: process.execPath, env: from });
    const script = `env | grep -E '^(${Object.keys(from).join("|")})=' | sed 's/^/LEAKED /'; echo ENV-DONE; sleep 30`;
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/sh", "-c", script], cols: 100, rows: 30 })).ptyId);
    await host.until(async () => (await host.screen(pty)).includes("ENV-DONE"));
    expect(await host.screen(pty)).not.toContain("LEAKED");
    await host.request({ op: "kill", ptyId: pty });
  });

  it("keeps two terminals in their own folders and their input apart", async () => {
    const host = await startHost();
    const [a, b] = [tempDir(), tempDir()];
    const one = String((await host.request({ op: "spawn", cwd: a, argv: BASH })).ptyId);
    const two = String((await host.request({ op: "spawn", cwd: b, argv: BASH })).ptyId);
    await host.request({ op: "write", ptyId: one, data: "pwd; echo ONE-$((20+1))\r" });
    await host.request({ op: "write", ptyId: two, data: "pwd; echo TWO-$((20+2))\r" });
    await host.until(async () => (await host.screen(one)).includes("ONE-21") && (await host.screen(two)).includes("TWO-22"));
    const first = await host.screen(one);
    const second = await host.screen(two);
    expect(first).toContain(fs.realpathSync(a));
    expect(first).not.toContain("TWO-22");
    expect(second).toContain(fs.realpathSync(b));
    expect(second).not.toContain("ONE-21");
  });

  it("pastes a multi-line prompt once the program is quiet, then sends follow-ups", async () => {
    const host = await startHost();
    const dir = tempDir();
    const started = Date.now();
    const pty = String((await host.request({ op: "spawn", cwd: dir, argv: BASH, pasteInput: "echo FIRST-$((1+1))\necho SECOND-$((2+2))" })).ptyId);
    await host.until(async () => (await host.screen(pty)).includes("SECOND-4"));
    expect(Date.now() - started).toBeGreaterThan(500);
    const screen = await host.screen(pty);
    expect(screen).toContain("FIRST-2");
    await host.request({ op: "send", ptyId: pty, text: "echo FOLLOW-$((3+3))" });
    await host.until(async () => (await host.screen(pty)).includes("FOLLOW-6"));
  });

  it("holds a copy's first prompt until the CLI itself has started, however long the setup command is quiet", async () => {
    const host = await startHost();
    // A CLI that takes a while to start, then reads its prompt: what the terminal echoes before
    // CLI-READY was pasted too early.
    const cli = ["/bin/bash", "--norc", "--noprofile", "-c", "sleep 1.2; echo CLI-READY; read -r line; echo GOT-$line"];
    const argv = wrapForCopy(cli, { setupCommand: "echo installing; sleep 1.5; echo installed", words: { failed: "setup failed ({code})" }, userShell: "/bin/bash" });
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv, pasteInput: "PASTED-PROMPT" })).ptyId);
    await host.until(async () => (await host.screen(pty)).includes("GOT-PASTED-PROMPT"), 15000);
    const screen = await host.screen(pty);
    expect(screen.indexOf("installed")).toBeLessThan(screen.indexOf("CLI-READY"));
    expect(screen.indexOf("CLI-READY")).toBeLessThan(screen.indexOf("PASTED-PROMPT"));
  }, 20000);

  it("says plainly when a copy's setup command fails, and never starts the CLI", async () => {
    const host = await startHost();
    const cli = ["/bin/bash", "--norc", "--noprofile", "-c", "echo CLI-RAN"];
    const argv = wrapForCopy(cli, { setupCommand: "echo trying; exit 3", notes: ["Left out .env: not ignored"], words: { failed: "Setup failed (exit {code}), 100% sure" }, userShell: "/bin/bash" });
    const runDir = tempDir();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv, runDir, pasteInput: "PASTED-PROMPT" })).ptyId);
    await host.until(() => host.exitOf(pty) !== undefined);
    expect(host.exitOf(pty)).toMatchObject({ exitCode: 3 });
    const screen = fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8");
    expect(screen).toContain("Left out .env: not ignored");
    expect(screen).toContain("$ echo trying; exit 3");
    expect(screen).toContain("Setup failed (exit 3), 100% sure");
    expect(screen).not.toContain("CLI-RAN");
    expect(screen).not.toContain("PASTED-PROMPT");
  });

  it("reads the foreground program at once, including the moment it leaves", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH })).ptyId);
    const idle = await host.request({ op: "foreground", ptyId: pty });
    expect(idle).toMatchObject({ ok: true, known: true, argv: null });
    await host.request({ op: "write", ptyId: pty, data: "sleep 30\r" });
    await host.until(async () => {
      const now = await host.request({ op: "foreground", ptyId: pty });
      return Array.isArray(now.argv) && now.argv.some((arg) => String(arg).includes("sleep"));
    });
    await host.request({ op: "write", ptyId: pty, data: "\x03" });
    await host.until(async () => {
      const now = await host.request({ op: "foreground", ptyId: pty });
      return now.known === true && now.argv === null;
    });
  });

  it("hangs up the whole process group and leaves the run's terminal files behind", async () => {
    const host = await startHost();
    const dir = tempDir();
    const runDir = tempDir();
    const pty = String((await host.request({ op: "spawn", cwd: dir, argv: BASH, runDir })).ptyId);
    await host.request({ op: "write", ptyId: pty, data: "echo KEEP-ME; sleep 300 & echo SLEEPER=$!\r" });
    await host.until(async () => /SLEEPER=\d+/.test(await host.screen(pty)));
    const sleeper = Number((await host.screen(pty)).match(/SLEEPER=(\d+)/)![1]);
    const started = Date.now();
    await host.request({ op: "kill", ptyId: pty });
    await host.until(() => Boolean(host.exitOf(pty)));
    expect(Date.now() - started).toBeLessThan(4500);
    await host.until(() => {
      try {
        process.kill(sleeper, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(fs.readFileSync(path.join(runDir, "scrollback.txt"), "utf8")).toContain("KEEP-ME");
    expect(fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8")).toContain("KEEP-ME");
    expect(fs.readFileSync(path.join(runDir, "terminal.ansi"), "utf8")).toContain("KEEP-ME");
    expect((await host.request({ op: "snapshot", ptyId: pty })).alive).toBe(false);
    await expect(host.request({ op: "write", ptyId: pty, data: "x" })).resolves.toMatchObject({ ok: false, error: "That session has ended." });
  });

  it("stops what ignores the hang-up too, once the shell has gone", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH, runDir: null })).ptyId);
    // A background job in a group of its own that ignores SIGHUP, as a nohup'd server does.
    await host.request({ op: "write", ptyId: pty, data: "(trap '' HUP; exec sleep 300) & echo STUBBORN=$!\r" });
    await host.until(async () => /STUBBORN=\d+/.test(await host.screen(pty)));
    const stubborn = Number((await host.screen(pty)).match(/STUBBORN=(\d+)/)![1]);
    await host.request({ op: "kill", ptyId: pty });
    await host.until(() => Boolean(host.exitOf(pty)));
    await host.until(() => !alive(stubborn), 6000);
  }, 15000);

  it("stops what a terminal left behind before the host quits", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH, runDir: null })).ptyId);
    await host.request({ op: "write", ptyId: pty, data: "(trap '' HUP; exec sleep 300) & echo STUBBORN=$!\r" });
    await host.until(async () => /STUBBORN=\d+/.test(await host.screen(pty)));
    const stubborn = Number((await host.screen(pty)).match(/STUBBORN=(\d+)/)![1]);
    await host.request({ op: "shutdown" });
    expect(alive(stubborn)).toBe(false);
  }, 15000);

  it("records part of a shell into a run folder, and writes a recording still open when it exits", async () => {
    const host = await startHost();
    const runDir = tempDir();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH })).ptyId);
    await host.request({ op: "write", ptyId: pty, data: "echo BEFORE-$((1+1))\r" });
    await host.until(async () => (await host.screen(pty)).includes("BEFORE-2"));
    await host.request({ op: "record", ptyId: pty, runDir });
    await host.request({ op: "write", ptyId: pty, data: "echo DURING-$((2+2))\r" });
    await host.until(async () => (await host.screen(pty)).includes("DURING-4"));
    await host.request({ op: "record", ptyId: pty, runDir: null });
    await host.request({ op: "write", ptyId: pty, data: "echo AFTER-$((3+3))\r" });
    await host.until(async () => (await host.screen(pty)).includes("AFTER-6"));
    const scrollback = fs.readFileSync(path.join(runDir, "scrollback.txt"), "utf8");
    expect(scrollback).toContain("DURING-4");
    expect(scrollback).not.toContain("BEFORE-2");
    expect(scrollback).not.toContain("AFTER-6");
    // The transcript starts from what the screen showed when recording began.
    const transcript = fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8");
    expect(transcript).toContain("BEFORE-2");
    expect(transcript).toContain("DURING-4");
    expect(transcript).not.toContain("AFTER-6");

    const second = tempDir();
    await host.request({ op: "record", ptyId: pty, runDir: second });
    await host.request({ op: "write", ptyId: pty, data: "echo LAST-$((4+4)); exit\r" });
    await host.until(() => Boolean(host.exitOf(pty)));
    expect(fs.readFileSync(path.join(second, "transcript.txt"), "utf8")).toContain("LAST-8");
    expect(fs.existsSync(path.join(second, "terminal.ansi"))).toBe(true);
  });

  it("records all that follows the screen it starts from, even output that arrives as it starts", async () => {
    const host = await startHost();
    const runDir = tempDir();
    // Numbered lines, a few every millisecond, so output is on its way at the moment recording begins.
    const program = "let i = 0; setInterval(() => { for (let k = 0; k < 4; k++) console.log('L' + ++i); }, 1)";
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: [process.execPath, "-e", program], cols: 40, rows: 10 })).ptyId);
    await host.until(() => (host.printed.get(pty) ?? 0) > 2000);
    await host.request({ op: "record", ptyId: pty, runDir });
    await new Promise((resolve) => setTimeout(resolve, 250));
    await host.request({ op: "record", ptyId: pty, runDir: null });
    await host.request({ op: "kill", ptyId: pty });
    // The last line can be cut where recording stopped.
    const numbers = [...fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8").matchAll(/^L(\d+)$/gm)].map((match) => Number(match[1])).slice(0, -1);
    expect(numbers.length).toBeGreaterThan(100);
    // One line after another: none missing where the screen it started from ends.
    expect(numbers.filter((number, index) => index > 0 && number !== numbers[index - 1] + 1)).toEqual([]);
  });

  it("reports a terminal working while its screen changes and quiet once it holds still", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH })).ptyId);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    // The same screen drawn again and again is not work.
    await host.request({ op: "write", ptyId: pty, data: "for i in 1 2 3 4; do printf '\\r.'; sleep 0.4; done; for i in $(seq 8); do echo LINE-$i; sleep 0.3; done\r" });
    const activity = () => host.events.filter((event) => event.event === "activity" && event.ptyId === pty).map((event) => event.working);
    await host.until(() => activity().includes(true), 8000);
    await host.until(() => activity().at(-1) === false, 10000);
    // Working, then quiet. A busy machine can stretch a 0.3 s gap past the quiet time and split the
    // work in two, so the exact count of changes isn't held to.
    expect(activity()[0]).toBe(true);
    expect(activity().at(-1)).toBe(false);
  }, 20000);

  it("keeps the screen when a full-screen program clears it on the way out", async () => {
    const host = await startHost();
    const runDir = tempDir();
    const script = "printf '\\033[?1049h\\033[HKEEP-SCREEN\\r\\n'; printf '\\033[?1049l\\033[2J'";
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", script], runDir })).ptyId);
    await host.until(() => Boolean(host.exitOf(pty)));
    expect(fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8")).toContain("KEEP-SCREEN");
    expect(fs.readFileSync(path.join(runDir, "terminal.ansi"), "utf8")).toContain("KEEP-SCREEN");
  });

  it("keeps that frame for a program recorded inside a shell, after the shell prompt returns", async () => {
    const host = await startHost();
    const runDir = tempDir();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH })).ptyId);
    await host.until(async () => (await host.screen(pty)).includes("$"));
    await host.request({ op: "record", ptyId: pty, runDir });
    await host.request({
      op: "write",
      ptyId: pty,
      data: "printf '\\033[?1049h\\033[HKEEP-SCREEN\\r\\n'; printf '\\033[?1049l\\033[2J'; echo BACK-OK\r",
    });
    await host.until(async () => (await host.screen(pty)).includes("BACK-OK"));
    await host.request({ op: "record", ptyId: pty, runDir: null });
    const transcript = fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8");
    expect(transcript).toContain("KEEP-SCREEN");
    expect(fs.readFileSync(path.join(runDir, "terminal.ansi"), "utf8")).toContain("KEEP-SCREEN");
  });

  it("holds back a terminal that floods output, and still reports its exit at once", async () => {
    const host = await startHost();
    const runDir = tempDir();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", "yes FLOOD-0123456789"], runDir })).ptyId);
    await host.until(() => (host.printed.get(pty) ?? 0) > 0);
    const before = host.peakMb();
    // The app stops reading for a while, the pane printing as fast as it can, and the pane is
    // closed while it is held back. Before the host paused a pane it grew ~600 MB here, and the
    // exit waited minutes for the mirror to catch up.
    let killed = 0;
    const kill = new Promise<void>((resolve) =>
      setTimeout(() => {
        killed = Date.now();
        void host.request({ op: "kill", ptyId: pty });
        resolve();
      }, 1500),
    );
    await host.hold(2500);
    await kill;
    await host.until(() => Boolean(host.exitOf(pty)), 30000);
    const exitMs = Date.now() - killed;
    const grown = host.peakMb() - before;
    expect(grown).toBeLessThan(150);
    expect(exitMs).toBeLessThan(4500);
    expect(host.printed.get(pty)).toBeGreaterThan(1_000_000);
    expect(fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8")).toContain("FLOOD-0123456789");
  }, 60000);

  it("lets all of a held-back pane's output through to the end", async () => {
    const host = await startHost();
    const runDir = tempDir();
    // About 44 MB of numbered lines, so a lost or reordered piece shows as well as a short count.
    const lines = 5_000_000;
    const script = `seq 1 ${lines}; echo FLOOD-END`;
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", script], runDir })).ptyId);
    await host.hold(1500);
    await host.until(() => Boolean(host.exitOf(pty)), 30000);
    expect(host.counted(pty)).toEqual({ last: lines, after: "FLOOD-END" });
    expect(fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8")).toMatch(/\b5000000\r?\nFLOOD-END/);
  }, 60000);

  it("lets all of a pane's output through, in order, when it ends while its screen is being read", async () => {
    const host = await startHost();
    const runDir = tempDir();
    const lines = 400_000;
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", `seq 1 ${lines}; echo SNAP-END`], runDir })).ptyId);
    // Snapshots back to back, as panes mounting do: each holds the output while the mirror catches
    // up, so the program ends during one of them, with its last output not read yet.
    let snapshots = 0;
    while (!host.exitOf(pty)) {
      await host.request({ op: "snapshot", ptyId: pty });
      snapshots += 1;
    }
    expect(snapshots).toBeGreaterThan(1);
    expect(host.counted(pty)).toEqual({ last: lines, after: "SNAP-END" });
    expect(fs.readFileSync(path.join(runDir, "transcript.txt"), "utf8")).toMatch(/\b400000\r?\nSNAP-END/);
  }, 60000);

  it("keeps the mouse report format a program asked for in the snapshot", async () => {
    // A pane painted from a snapshot that turned mouse tracking on without the format reported
    // the mouse in the old one, and Antigravity CLI read each move as typed characters.
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH })).ptyId);
    await host.request({ op: "write", ptyId: pty, data: "printf '\\033[?1003h\\033[?1006h'; echo MOUSE-ON\r" });
    await host.until(async () => /MOUSE-ON\r?\n/.test(await host.screen(pty)));
    const on = String((await host.request({ op: "snapshot", ptyId: pty })).ansi);
    expect(on).toContain("\x1b[?1003h");
    expect(on.indexOf("\x1b[?1006h")).toBeGreaterThan(on.indexOf("\x1b[?1003h"));
    await host.request({ op: "write", ptyId: pty, data: "printf '\\033[?1006l\\033[?1003l'; echo MOUSE-OFF\r" });
    await host.until(async () => /MOUSE-OFF\r?\n/.test(await host.screen(pty)));
    const off = String((await host.request({ op: "snapshot", ptyId: pty })).ansi);
    expect(off).not.toContain("\x1b[?1006h");
    expect(off).not.toContain("\x1b[?1003h");
  });

  it("sends a snapshot whose screen holds exactly the output up to the number it reports", async () => {
    const host = await startHost();
    // Numbered lines as fast as bash prints them, so output keeps arriving while snapshots are taken.
    const argv = ["/bin/bash", "--norc", "--noprofile", "-c", "for i in $(seq 1 400000); do echo L$i; done; sleep 30"];
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv, cols: 40, rows: 10 })).ptyId);
    host.keep(pty);
    await host.until(() => (host.printed.get(pty) ?? 0) > 2000);
    let checked = 0;
    for (let round = 0; round < 25; round += 1) {
      const snap = await host.request({ op: "snapshot", ptyId: pty });
      if (snap.alive !== true) break;
      // What the pane would have before replaying anything newer than the snapshot's number.
      const upTo = (host.kept.get(pty) ?? []).filter((batch) => batch.seq <= Number(snap.seq)).map((batch) => batch.data).join("");
      // A pause in reading (flow control, or the snapshot's own hold) can split a line's "\r\n"
      // between two chunks; the screen never shows the "\r" left at the end of the first.
      const lastSent = upTo.replace(/\r?\n$/, "").split(/\r?\n/).at(-1)?.replace(/\r$/, "") ?? "";
      const lastShown = String(snap.plain).trimEnd().split("\n").at(-1) ?? "";
      expect(lastShown).toBe(lastSent);
      checked += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(checked).toBeGreaterThan(10);
    // The output is let go again after each snapshot: all of it arrives.
    await host.until(() => (host.kept.get(pty) ?? []).some((batch) => batch.data.includes("L400000")), 30_000);
    await host.request({ op: "kill", ptyId: pty });
  });

  it("reads the last lines as text without the whole scrollback, and pastes no control bytes", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/cat"] })).ptyId);
    // A paste end-marker nested inside another, then a Ctrl+C: neither may arrive as keys.
    await host.request({ op: "send", ptyId: pty, text: "safe\x1b[20\x1b[201~1~\x03 still text\x7f", enter: true });
    await host.until(async () => String((await host.request({ op: "screen", ptyId: pty })).plain).includes("still text"));
    const screen = await host.request({ op: "screen", ptyId: pty });
    expect(screen.alive).toBe(true);
    expect(String(screen.plain)).toContain("safe[20[201~1~ still text");
    expect(screen).not.toHaveProperty("ansi");
    // cat is still there: the Ctrl+C was pasted as nothing, not typed.
    expect((await host.request({ op: "foreground", ptyId: pty })).known).toBe(true);
    expect(host.exitOf(pty)).toBeUndefined();
    await host.request({ op: "kill", ptyId: pty });
    expect((await host.request({ op: "screen", ptyId: "nope" })).alive).toBe(false);
  });

  it("collapses multi-line send prompts to a single line when bracketed paste mode is off", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH })).ptyId);
    await host.request({ op: "write", ptyId: pty, data: "bind 'set enable-bracketed-paste off'; echo READY\r" });
    await host.until(async () => (await host.screen(pty)).includes("READY"));
    await host.request({ op: "write", ptyId: pty, data: "read -r line; printf 'GOT:%s\\n' \"$line\"\r" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    await host.request({ op: "send", ptyId: pty, text: "alpha\necho INJECTED_CMD", enter: true });
    await host.until(async () => (await host.screen(pty)).includes("GOT:alpha echo INJECTED_CMD"));
    const screen = await host.screen(pty);
    expect(screen).toContain("GOT:alpha echo INJECTED_CMD");
  });

  it("ends its terminals properly on SIGHUP, as when the terminal VibeForge started from closes", async () => {
    const host = await startHost();
    const dir = tempDir();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: BASH, runDir: dir })).ptyId);
    await host.request({ op: "write", ptyId: pty, data: "echo HUP-$((40+2))\r" });
    await host.until(async () => (await host.screen(pty)).includes("HUP-42"));
    expect(await host.signal("SIGHUP")).toEqual({ code: 0, signal: null });
    expect(host.exitOf(pty)).toBeDefined();
    expect(fs.readFileSync(path.join(dir, "transcript.txt"), "utf8")).toContain("HUP-42");
  });

  it("keeps the end of a long line the cursor waits after when the pane shrinks (M-13)", async () => {
    const host = await startHost();
    const text =
      "Review notes on the changes in /tmp/a-rather-long-scratch-folder/data/worktrees/update-three-files-8b2557 (paths are from the top of its git repository): - src/app.ts:1 (`export const count = 2;`) Check count value.";
    // A CLI waiting with its cursor right after a long wrapped line, as one does below its answer.
    const argv = ["/bin/bash", "--norc", "--noprofile", "-c", `printf 'Standing by.\\r\\n%s' '${text}'; sleep 30`];
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv, cols: 100, rows: 30 })).ptyId);
    await host.until(async () => String((await host.request({ op: "snapshot", ptyId: pty })).plain).includes("Check count value."));
    for (const cols of [91, 60]) {
      await host.request({ op: "resize", ptyId: pty, cols, rows: 30 });
      const snap = await host.request({ op: "snapshot", ptyId: pty });
      expect(snap.cols).toBe(cols);
      // Every character is still there, the wrapped rows read back as the one line.
      expect(String(snap.plain)).toContain(text);
    }
    await host.request({ op: "kill", ptyId: pty });
  });

  it("keeps sizes a terminal can sensibly be", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/sh", "-c", "sleep 30"], cols: 100_000, rows: 1e9 })).ptyId);
    expect(await host.request({ op: "snapshot", ptyId: pty })).toMatchObject({ cols: 1000, rows: 500 });
    await host.request({ op: "resize", ptyId: pty, cols: 1e12, rows: -4 });
    expect(await host.request({ op: "snapshot", ptyId: pty })).toMatchObject({ cols: 1000, rows: 2 });
    await host.request({ op: "kill", ptyId: pty });
  });

  it("releases the terminal mirror while the last screen is still available", async () => {
    // Observe the real mirror from a separate Node process. Only keep a weak reference and
    // collect in a fresh turn after the host has finished closing the session.
    const probe = `
      const { Terminal } = require("@xterm/headless");
      const dispose = Terminal.prototype.dispose;
      function check(ref, remaining) {
        global.gc();
        const released = !ref.deref();
        if (!released && remaining) return setImmediate(check, ref, remaining - 1);
        console.log(JSON.stringify({ event: "mirror", released }));
      }
      Terminal.prototype.dispose = function () {
        dispose.call(this);
        setImmediate(check, new WeakRef(this), 5);
      };
      require(process.argv[1]);
    `;
    const host = await startHost({ command: process.execPath, env: {}, nodeArgs: ["--expose-gc", "-e", probe] });
    const ptyId = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/sh", "-c", "seq 1 12000"] })).ptyId);
    await host.until(() => host.events.some((event) => event.event === "mirror"));
    expect(host.events.find((event) => event.event === "mirror")?.released).toBe(true);
    expect(await host.screen(ptyId)).toContain("12000");
  });

  it("shows a pane that opens just after its terminal ended what it printed (L-51)", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", "echo err-$((40+2)); exit 3"] })).ptyId);
    await host.until(() => Boolean(host.exitOf(pty)));
    const snap = await host.request({ op: "snapshot", ptyId: pty });
    expect(snap).toMatchObject({ ok: true, alive: false });
    expect(String(snap.ansi)).toContain("err-42");
    expect(String(snap.plain)).toContain("err-42");
    // The number of its last output, so the pane plays nothing it held on top of that screen.
    expect(Number(snap.seq)).toBeGreaterThan(0);
  });

  it("gives a CLI its first prompt as one paste once it reads pasted text, however long it takes to start (L-49)", async () => {
    const host = await startHost();
    const dir = tempDir();
    const cli = path.join(dir, "slow-cli.cjs");
    // Silent for four seconds, then reads raw keys with bracketed paste on, as a coding CLI does,
    // and shows everything it was given.
    fs.writeFileSync(
      cli,
      `setTimeout(() => {
  process.stdin.setRawMode(true);
  if (process.argv[2] === "paste") process.stdout.write("\\x1b[?2004h");
  process.stdout.write("READY> ");
  let got = "";
  process.stdin.on("data", (chunk) => {
    got += chunk;
    if (got.includes("\\r")) setTimeout(() => process.stdout.write("\\r\\nGOT=" + JSON.stringify(got) + "\\r\\n"), 400);
  });
}, 4000);
`,
    );
    const pty = String((await host.request({ op: "spawn", cwd: dir, argv: [process.execPath, cli, "paste"], pasteInput: "first line\nsecond line" })).ptyId);
    await host.until(async () => /GOT=/.test(await host.screen(pty)), 15_000);
    const got = JSON.parse((await host.screen(pty)).match(/GOT=(".*")/)![1]);
    expect(got).toBe("\x1b[200~first line\nsecond line\x1b[201~\r");
    await host.request({ op: "kill", ptyId: pty });
  }, 25_000);

  it("gives a CLI that never turns bracketed paste on its prompt as one line, once it has started and held still (L-49)", async () => {
    const host = await startHost();
    const dir = tempDir();
    const cli = path.join(dir, "plain-cli.cjs");
    fs.writeFileSync(
      cli,
      `setTimeout(() => {
  process.stdin.setRawMode(true);
  process.stdout.write("READY> ");
  let got = "";
  process.stdin.on("data", (chunk) => {
    got += chunk;
    if (got.includes("\\r")) setTimeout(() => process.stdout.write("\\r\\nGOT=" + JSON.stringify(got) + "\\r\\n"), 400);
  });
}, 4000);
`,
    );
    const started = Date.now();
    const pty = String((await host.request({ op: "spawn", cwd: dir, argv: [process.execPath, cli], pasteInput: "first line\n  second line" })).ptyId);
    await host.until(async () => /GOT=/.test(await host.screen(pty)), 15_000);
    // One Enter for the whole prompt, not one per line, each a message of its own; and nothing
    // typed while it was still silent.
    expect(JSON.parse((await host.screen(pty)).match(/GOT=(".*")/)![1])).toBe("first line second line\r");
    expect(Date.now() - started).toBeGreaterThan(6000);
    await host.request({ op: "kill", ptyId: pty });
  }, 25_000);

  it("ends, and writes its terminals' files, when the window's process dies while a terminal prints (M-23)", async () => {
    const dir = tempDir();
    const runDir = tempDir();
    // The window's process, standing in: it starts the host and a terminal that prints every
    // 50 ms, says which processes those are, and is then killed outright.
    const parent = path.join(dir, "parent.cjs");
    fs.writeFileSync(
      parent,
      `const { spawn } = require("node:child_process");
// A hard limit, so a host that failed to notice its parent go never outlives the test.
const host = spawn("timeout", ["-s", "KILL", "25", process.execPath, ${JSON.stringify(path.join(__dirname, "..", "electron", "pty-host.cjs"))}], { stdio: ["pipe", "pipe", "pipe"] });
host.stderr.resume();
require("node:readline").createInterface({ input: host.stdout }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.event === "ready") host.stdin.write(JSON.stringify({ op: "spawn", reqId: "1", cwd: ${JSON.stringify(dir)}, runDir: ${JSON.stringify(runDir)}, argv: ["/bin/bash", "--norc", "--noprofile", "-c", "while :; do echo TICK-$RANDOM; sleep 0.05; done"] }) + "\\n");
  if (msg.event === "ready") process.stdout.write(JSON.stringify({ timeout: host.pid, host: msg.pid }) + "\\n");
  if (msg.reqId === "1") process.stdout.write(JSON.stringify({ pty: msg.pid }) + "\\n");
});
`,
    );
    const middle = spawn(process.execPath, [parent], { stdio: ["ignore", "pipe", "ignore"] });
    strays.push(middle.pid!);
    const said = await new Promise<{ timeout: number; host: number; pty: number }>((resolve, reject) => {
      const heard: Record<string, number> = {};
      readline.createInterface({ input: middle.stdout }).on("line", (line) => {
        Object.assign(heard, JSON.parse(line));
        for (const pid of Object.values(heard)) if (!strays.includes(pid)) strays.push(pid, -pid);
        if (heard.pty) resolve(heard as { timeout: number; host: number; pty: number });
      });
      middle.once("exit", () => reject(new Error("the stand-in parent ended early")));
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 600));
      middle.kill("SIGKILL");
      const start = Date.now();
      while (alive(said.host) && Date.now() - start < 10_000) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(alive(said.host)).toBe(false);
      expect(alive(said.pty)).toBe(false);
      expect(fs.readFileSync(path.join(runDir, "terminal.ansi"), "utf8")).toContain("TICK-");
    } finally {
      for (const pid of [said.host, said.timeout, -said.pty, said.pty]) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* gone, as it should be */
        }
      }
    }
  }, 20_000);

  it("reports a program's own exit code and rejects unknown requests", async () => {
    const host = await startHost();
    const pty = String((await host.request({ op: "spawn", cwd: tempDir(), argv: ["/bin/sh", "-c", "exit 3"] })).ptyId);
    await host.until(() => Boolean(host.exitOf(pty)));
    expect(host.exitOf(pty)).toMatchObject({ exitCode: 3 });
    await expect(host.request({ op: "teleport" })).resolves.toMatchObject({ ok: false, error: "Unknown op teleport" });
  });

  it("forwards allowlisted spawn env keys (including empty strings) while dropping unlisted vars and preserving host identity", async () => {
    const host = await startHost();
    const dir = tempDir();
    const pty = String(
      (
        await host.request({
          op: "spawn",
          cwd: tempDir(),
          runDir: dir,
          argv: [
            "/bin/sh",
            "-c",
            [
              "printenv ANTHROPIC_API_KEY >/dev/null 2>&1 && printf 'KEY=set:%s\\n' \"$ANTHROPIC_API_KEY\" || printf 'KEY=unset\\n'",
              "printf 'TOK=%s\\n' \"$ANTHROPIC_AUTH_TOKEN\"",
              "printf 'OC=%s\\n' \"$OPENCODE_CONFIG_CONTENT\"",
              "printenv UNLISTED_SECRET >/dev/null 2>&1 && printf 'SEC=set\\n' || printf 'SEC=unset\\n'",
              "printf 'PATH=%s\\n' \"$PATH\"",
              "printf 'TERM=%s\\n' \"$TERM\"",
              "printf 'COLORTERM=%s\\n' \"$COLORTERM\"",
              "printf 'TERM_PROGRAM=%s\\n' \"$TERM_PROGRAM\"",
              "printf 'VP=%s\\n' \"$VIBEFORGE_PTY\"",
              "printf 'VPT=%s\\n' \"$VIBEFORGE_PTY_TOKEN\"",
              "printf 'VRD=%s\\n' \"$VIBEFORGE_RUN_DIR\"",
            ].join("; "),
          ],
          env: {
            ANTHROPIC_API_KEY: "",
            ANTHROPIC_AUTH_TOKEN: "local",
            OPENCODE_CONFIG_CONTENT: "ok",
            UNLISTED_SECRET: "nope",
            PATH: "/bogus",
            TERM: "dumb",
            COLORTERM: "none",
            TERM_PROGRAM: "other",
            VIBEFORGE_PTY: "fake",
            VIBEFORGE_PTY_TOKEN: "fake",
            VIBEFORGE_RUN_DIR: "/fake",
          },
        })
      ).ptyId,
    );
    await host.until(() => Boolean(host.exitOf(pty)));
    const output = fs.readFileSync(path.join(dir, "transcript.txt"), "utf8");
    expect(output).toContain("KEY=set:");
    expect(output).toContain("TOK=local");
    expect(output).toContain("OC=ok");
    expect(output).toContain("SEC=unset");
    expect(output).not.toContain("PATH=/bogus");
    expect(output).not.toContain("TERM=dumb");
    expect(output).not.toContain("COLORTERM=none");
    expect(output).not.toContain("TERM_PROGRAM=other");
    expect(output).not.toContain("VP=fake");
    expect(output).not.toContain("VPT=fake");
    expect(output).not.toContain("VRD=/fake");
  });
});

/** How a program asks whether the terminal knows status reports, and all the terminal answers. */
const STATUS_QUERY = "\x1b]7501;?\x1b\\";
/** A status report. Its rules are in tests/unit/program-status.test.ts. */
const says = (pairs: string) => `\x1b]7501;${pairs}\x07`;

/** A CLI that prints what the test gives it, keeps what is typed into it, and ends on Ctrl+C. */
class StandInCli {
  private static readonly SOURCE = `const fs = require("node:fs");
if (fs.existsSync("hello")) process.stdout.write(fs.readFileSync("hello"));
fs.rmSync("print", { force: true });
process.stdin.setRawMode(true);
process.stdin.on("data", (typed) => {
  fs.appendFileSync("typed", typed);
  if (process.argv[2] === "echo") process.stdout.write(typed);
  if (typed.includes(3)) process.exit();
});
require("node:net").createServer((socket) => socket.pipe(process.stdout, { end: false })).listen("print");
`;

  private constructor(
    private readonly host: Host,
    private readonly dir: string,
    readonly pty: string,
  ) {}

  /** `echo` prints back all it reads. `shell` starts a shell instead, which `run` starts the CLI in. */
  static async start(host: Host, mode?: "echo" | "shell"): Promise<StandInCli> {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "cli.cjs"), StandInCli.SOURCE);
    const argv = mode === "shell" ? BASH : [process.execPath, "cli.cjs", mode ?? ""];
    return new StandInCli(host, dir, String((await host.request({ op: "spawn", cwd: dir, argv, cols: 60, rows: 8 })).ptyId));
  }

  /** Start the CLI in its shell, saying `hello` first of all. */
  async run(hello: string): Promise<void> {
    fs.writeFileSync(path.join(this.dir, "hello"), hello);
    await this.type(`"${process.execPath}" cli.cjs\r`);
  }

  async type(data: string): Promise<void> {
    await this.host.request({ op: "write", ptyId: this.pty, data });
  }

  /** All that has been typed into it, from the test and from the host. */
  typed(): string {
    const file = path.join(this.dir, "typed");
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
  }

  /** Print these bytes; it has once this resolves. */
  async print(text: string): Promise<void> {
    await this.host.until(
      () =>
        new Promise((resolve) => {
          const socket = net.connect(path.join(this.dir, "print"));
          // Not listening yet: tried again.
          socket.on("error", () => undefined);
          socket.on("close", (failed) => resolve(!failed));
          socket.resume();
          socket.end(text);
        }),
    );
  }

  async look(): Promise<TerminalLook & { alive: boolean }> {
    return (await this.host.request({ op: "look", ptyId: this.pty })) as unknown as TerminalLook & { alive: boolean };
  }

  /** Wait until the screen shows this. */
  async shows(text: string): Promise<void> {
    await this.host.until(async () => (await this.look()).rows.some((row) => row.includes(text)));
  }

  async press(key: string, rows: string[]): Promise<unknown> {
    return (await this.host.request({ op: "press", ptyId: this.pty, key, rows })).pressed;
  }

  /** What the host said on its own about this terminal. */
  events(name: string): Message[] {
    return this.host.events.filter((event) => event.event === name && event.ptyId === this.pty);
  }

  statuses(): Array<ProgramStatus | null> {
    return this.events("status").map((event) => event.status as ProgramStatus | null);
  }

  /** Wait until the host says the program is in this state, or (null) says nothing any more. */
  async turns(state: ProgramStatus["state"] | null): Promise<void> {
    await this.host.until(() => this.statuses().length > 0 && (this.statuses().at(-1)?.state ?? null) === state);
  }
}

describe("what the program in a terminal says about itself", () => {
  it("is told to a program that asks, once and with nothing added, even while the terminal is recorded", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    await host.request({ op: "record", ptyId: cli.pty, runDir: tempDir() });
    await cli.print(STATUS_QUERY);
    await host.until(() => cli.typed() !== "");
    // The recording's own screen has read all of it by the time it stops, so a second answer would
    // have come before the dot.
    await host.request({ op: "record", ptyId: cli.pty, runDir: null });
    await cli.type(".");
    await host.until(() => cli.typed().endsWith("."));
    expect(cli.typed()).toBe("\x1b]7501;?\x1b\\.");
  });

  it("doesn't keep answering a program that prints back what it reads", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host, "echo");
    const answers = () => cli.typed().split(STATUS_QUERY).length - 1;
    await cli.print(STATUS_QUERY);
    // The answer is the question, so each one printed back asks again. It comes to rest all the same.
    let before = 0;
    await host.until(() => {
      const now = answers();
      const rests = now > 0 && now === before;
      before = now;
      return rests;
    });
    expect(before).toBeLessThanOrEqual(20);
    // A program that asks later is answered again.
    await host.until(async () => {
      await cli.print(STATUS_QUERY);
      return answers() > before;
    });
  });

  it("is told when it changes, and with a look", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    expect((await cli.look()).status).toBeNull();
    const working = "state=working:app=claude-code:msg=MSBzaGVsbCBzdGlsbCBydW5uaW5n";
    await cli.print(says(working));
    await cli.turns("working");
    expect((await cli.look()).status).toEqual({ state: "working", app: "claude-code", msg: "1 shell still running" });
    // No news: the same again, a part of it that says less, and a report that is dropped (a tab in its words).
    await cli.print(says(working) + says("state=idle:id=shell") + says("state=error:msg=CQ=="));
    await cli.print(`${says("state=blocked:kind=permission:id=shell")}ASKING`);
    await cli.shows("ASKING");
    expect((await cli.look()).status).toEqual({ state: "blocked", kind: "permission", app: "claude-code" });
    await cli.print(says("state=clear"));
    await cli.turns(null);
    expect(cli.statuses().map((status) => status?.state ?? null)).toEqual(["working", "blocked", null]);
    // None of it is on the screen.
    expect((await cli.look()).rows.join("")).toBe("ASKING");
  });

  it("stands from a CLI's first moment in a shell until it ends, and its result until another program runs", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host, "shell");
    // The host notices up to a second later that the CLI has started, which is no end of anything.
    await cli.run(says("state=working"));
    await host.until(() => Array.isArray(cli.events("program").at(-1)?.argv));
    expect(cli.statuses()).toEqual([{ state: "working" }]);
    await cli.type("\x03");
    await cli.turns(null);
    // It is still there when the shell has the terminal again.
    await cli.run(says("state=done:app=make"));
    await cli.turns("done");
    await host.until(() => Array.isArray(cli.events("program").at(-1)?.argv));
    await cli.type("\x03");
    await host.until(() => cli.events("program").at(-1)?.argv === null);
    expect((await cli.look()).status).toEqual({ state: "done", app: "make" });
    await cli.type("sleep 30\r");
    await cli.turns(null);
    expect(cli.statuses().map((status) => status?.state ?? null)).toEqual(["working", null, "done", null]);
  }, 20_000);

  it("is over at a shell's next prompt, but for a result, and all of it at a full reset", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    // Neither the start of a command (OSC 133 C) nor a soft reset ends anything.
    await cli.print(`${says("state=done:id=build")}${says("state=blocked:id=test")}\x1b]133;C\x07\x1b[!pBEFORE`);
    await cli.shows("BEFORE");
    expect((await cli.look()).status).toEqual({ state: "blocked" });
    await cli.print("\x1b]133;A\x07");
    await cli.turns("done");
    await cli.print("\x1bc");
    await cli.turns(null);
    // The reset still clears the screen, as it did.
    expect((await cli.look()).rows.join("")).toBe("");
  });
});

describe("a look at a terminal, and a key pressed in it", () => {
  it("shows the rows on screen, the same rows without their faint words, the cursor, and whether pasted text is taken", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    // More lines than fit, then a screen with an empty box, its placeholder and all sorts of characters.
    await cli.print(`${"OLD\r\n".repeat(20)}\x1b[2J\x1b[H`);
    await cli.print("❯\u00a0\x1b[2mTry \"fix the tests\"\x1b[22m\r\n日本\x1b[2m語\x1b[22me\u0301 \x1b[2m🙂 faint\x1b[22m end\r\n\x1b[2mall faint\x1b[22m\r\nplain   \x1b[2;7H");
    await cli.shows("plain");
    const { rows, solid, ...rest } = await cli.look();
    expect(rows).toEqual(['❯\u00a0Try "fix the tests"', "日本語e\u0301 🙂 faint end", "all faint", "plain", "", "", "", ""]);
    // Each faint character is as many spaces, so a place in one is the same place in the other.
    expect(solid).toEqual(["❯\u00a0", "日本 e\u0301          end", "", "plain", "", "", "", ""]);
    expect(solid[1].indexOf("end")).toBe(rows[1].indexOf("end"));
    expect(rest).toMatchObject({ alive: true, ready: false, status: null, cursor: { row: 1, col: 6 } });
    await cli.print("\x1b[?2004h");
    await host.until(async () => (await cli.look()).ready);
  });

  it("presses Enter or Alt+M where the rows it is meant for are, and nothing anywhere else", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    const line = "─".repeat(20);
    const box = [line, "❯ hello there", line];
    await cli.print(`${box.join("\r\n")}\x1b[2;14H`);
    await cli.shows("hello");
    expect(await cli.press("\r", ["❯ hello there"])).toBe(true);
    // Blanks at the end of a row don't count.
    expect(await cli.press("\x1bm", box.map((row) => `${row}  `))).toBe(true);
    for (const key of ["", "\n", "\r\r", "\x1b", "\x03", "y", "hello\r"]) expect(await cli.press(key, box), JSON.stringify(key)).toBe(false);
    const elsewhere = [["❯ hello"], ["hello there"], ["❯ hello there", "more"], [line, line], [line, "❯ hello there", "", line], [], [""], ["", " "]];
    for (const rows of elsewhere) expect(await cli.press("\r", rows), JSON.stringify(rows)).toBe(false);
    // Scrolled away: no longer where a key goes.
    await cli.print(`${"\r\n".repeat(10)}NOW`);
    await cli.shows("NOW");
    expect(await cli.press("\r", box)).toBe(false);
    await cli.type(".");
    await host.until(() => cli.typed().endsWith("."));
    expect(cli.typed()).toBe("\r\x1bm.");
  });

  it("doesn't take a message that was sent for the box, which has the same mark in Codex", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    // The message stands in the transcript, and a prompt has taken the place of the box.
    await cli.print("› hello there\r\n\r\nRun this command?\r\n› 1. Yes\r\n  2. No\x1b[4;1H");
    await cli.shows("2. No");
    expect(await cli.press("\r", ["› hello there"])).toBe(false);
    // Its box again, with the same words typed once more.
    await cli.print("\x1b[3;1H\x1b[J› hello there");
    await host.until(async () => (await cli.look()).rows[3] === "");
    expect(await cli.press("\r", ["› hello there"])).toBe(true);
    await host.until(() => cli.typed() !== "");
    expect(cli.typed()).toBe("\r");
  });

  it("presses nothing while the program says it is blocked", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    await cli.print(`❯ hello${says("state=blocked:kind=permission:id=tool")}`);
    await cli.shows("hello");
    expect(await cli.press("\r", ["❯ hello"])).toBe(false);
    await cli.print(says("state=clear"));
    await cli.turns(null);
    expect(await cli.press("\r", ["❯ hello"])).toBe(true);
    await host.until(() => cli.typed() !== "");
    expect(cli.typed()).toBe("\r");
  });

  it("waits for the end of a frame, so a prompt that is being drawn doesn't get the key", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    const shown = async () => String((await host.request({ op: "screen", ptyId: cli.pty })).plain);
    await cli.print("❯ hello");
    await cli.shows("hello");
    // Half a frame: the box is still there, under the first words of the prompt that replaces it.
    await cli.print("\x1b[?2026h\r\nRun this\x1b[1;8H");
    await host.until(async () => (await shown()).includes("Run this"));
    const pressed = cli.press("\r", ["❯ hello"]);
    const looked = cli.look();
    // An answer that didn't wait would be here before this one.
    await shown();
    await cli.print("\x1b[2;9H command?\x1b[1;1H\x1b[2K> 1. Yes\x1b[?2026l");
    expect(await pressed).toBe(false);
    expect((await looked).rows.slice(0, 2)).toEqual(["> 1. Yes", "Run this command?"]);
    // One that never ends gets no key, but can be looked at.
    await cli.print("\x1b[?2026h\x1b[2J\x1b[HSTUCK");
    await cli.shows("STUCK");
    expect((await cli.look()).rows[0]).toBe("STUCK");
    expect(await cli.press("\r", ["STUCK"])).toBe(false);
    await cli.print("\x1b[?2026l");
    expect(await cli.press("\r", ["STUCK"])).toBe(true);
    await host.until(() => cli.typed() !== "");
    expect(cli.typed()).toBe("\r");
  });

  it("finds nothing in a terminal that has ended, or never was", async () => {
    const host = await startHost();
    const cli = await StandInCli.start(host);
    await cli.print(`❯ hello${says("state=working")}`);
    await cli.shows("hello");
    await cli.type("\x03");
    await host.until(() => Boolean(host.exitOf(cli.pty)));
    for (const ptyId of [cli.pty, "nope"]) {
      expect(await host.request({ op: "look", ptyId })).toEqual({ reqId: expect.any(String), ok: true, alive: false, rows: [], solid: [], cursor: { row: 0, col: 0 }, ready: false, status: null });
      expect(await host.request({ op: "press", ptyId, key: "\r", rows: ["❯ hello"] })).toMatchObject({ ok: true, pressed: false });
    }
    // Its exit is the last that is heard of it.
    expect(host.events.filter((event) => event.ptyId === cli.pty).at(-1)).toMatchObject({ event: "exit" });
  });

  it("goes through the window's side of the host", async () => {
    const supervisor = new PtySupervisor();
    await supervisor.start(path.join(__dirname, ".."), { ...process.env });
    try {
      const statuses: unknown[] = [];
      supervisor.onStatus.add((event) => statuses.push(event));
      const script = "printf '\\033]7501;state=working:app=codex\\007\\033[2mSay\\033[22m hi'; read -r; printf '\\033]7501;state=clear\\007DONE'; read -r";
      const { ptyId } = await supervisor.spawn({ cwd: tempDir(), argv: ["/bin/bash", "--norc", "--noprofile", "-c", script], runDir: null, pasteInput: null, cols: 40, rows: 3 });
      const status = { state: "working", app: "codex" };
      await vi.waitFor(async () => expect(await supervisor.look(ptyId)).toEqual({ rows: ["Say hi", "", ""], solid: ["    hi", "", ""], cursor: { row: 0, col: 6 }, ready: false, status }));
      expect(await supervisor.press(ptyId, "\r", ["Say no"])).toBe(false);
      expect(await supervisor.press(ptyId, "\r", ["Say hi"])).toBe(true);
      await vi.waitFor(async () => expect((await supervisor.look(ptyId))?.rows).toEqual(["Say hi", "DONE", ""]));
      expect(statuses).toEqual([{ ptyId, status }, { ptyId, status: null }]);
      expect(await supervisor.press(ptyId, "\r", ["Say hi", "DONE"])).toBe(true);
      await vi.waitFor(async () => expect(await supervisor.look(ptyId)).toBeNull());
      expect(await supervisor.press(ptyId, "\r", ["DONE"])).toBe(false);
    } finally {
      await supervisor.shutdown();
    }
  });
});
