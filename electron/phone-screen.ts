import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScreenActions, ScreenMonitor, ScreenSessionTarget, ScreenStatus, ScreenWorkspace } from "../src/core/companion-screen.js";
import {
  buildHyprDispatchArgs,
  hyprDispatchFailureReason,
  isHyprLuaDispatchError,
  parseHyprConfigProvider,
  type HyprConfigProvider,
  type HyprDispatchCommand,
} from "../src/core/computer-use.js";
import { whichBin } from "../src/core/engines.js";
import { describeError, type LogFile } from "../src/core/log.js";

// On-demand local wayvnc + Hyprland/Sway controller for the Phone Remote Screen.
// Spawns wayvnc privately on a 0700 UNIX socket only while a paired phone is viewing the screen,
// with zero separate ports, passwords, or systemd services required beyond installing `wayvnc`.
// Concept & wayvnc flags inspired by Mobile Remote by Max T Media
// (https://github.com/maxamillionthieme-a11y/mobile-remote, MIT License).

const WAYVNC_START_TIMEOUT_MS = 4_500;
const IDLE_STOP_MS = 3_000;
const CMD_TIMEOUT_MS = 1_500;
/** How long wayvnc gets to leave after SIGTERM before SIGKILL, and how long that is waited for. */
const STOP_GRACE_MS = 1_500;
const STOP_GIVE_UP_MS = STOP_GRACE_MS + 1_500;
/** A lock or shutdown command still running after this long has started well: a locker stays until unlocked. */
const POWER_SETTLE_MS = 1_200;
const OUTPUT_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const DIR_PREFIX = "vibeforge-screen-";
const PID_FILE = "wayvnc.pid";

interface RunningWayvnc {
  child: ChildProcess;
  output: string;
  sockPath: string;
  ctlPath: string;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
}

export interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function runCommand(bin: string, args: string[], timeout = CMD_TIMEOUT_MS): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || (err ? describeError(err).split("\n")[0] : "") });
    });
  });
}

function unsupportedDesktop(desktop: string): string | null {
  if (/(?:GNOME|KDE|Cinnamon|Budgie|Unity)/i.test(desktop)) return desktop;
  return null;
}

/**
 * wayvnc's command line: its stream on a private unix socket, and its own control socket (`-S`)
 * beside it. Without `-S` it takes the default control socket, and a wayvnc the person already
 * runs (or one left over from a crash) makes it refuse to start.
 */
export function wayvncArgs(input: { confPath: string; ctlPath: string; sockPath: string; output: string }): string[] {
  const args = ["--config", input.confPath, "--socket", input.ctlPath, "--unix-socket", "--render-cursor", "--max-fps=30"];
  if (input.output) args.push("--output", input.output);
  args.push(input.sockPath);
  return args;
}

/**
 * The command that locks this computer's screen, best first: Omarchy's own (`omarchy system lock`,
 * known by its `omarchy-system-lock` program; `omarchy-lock-screen` before Omarchy 4), then the
 * compositor's locker, then logind, which only works where something listens for its Lock signal.
 */
export function lockCommand(which: (bin: string) => string | null): [string, string[]] | null {
  if (which("omarchy-system-lock")) return which("omarchy") ? ["omarchy", ["system", "lock"]] : ["omarchy-system-lock", []];
  if (which("omarchy-lock-screen")) return ["omarchy-lock-screen", []];
  if (which("hyprlock")) return ["hyprlock", []];
  if (which("swaylock")) return ["swaylock", ["-f"]];
  if (which("loginctl")) return ["loginctl", ["lock-session"]];
  return null;
}

export function shutdownCommand(which: (bin: string) => string | null): [string, string[]] | null {
  if (which("omarchy")) return ["omarchy", ["system", "shutdown"]];
  if (which("systemctl")) return ["systemctl", ["poweroff"]];
  return null;
}

export interface PhoneScreenOptions {
  log: LogFile;
  focusWindow?: () => void;
  /** The rest are the real ones unless a test hands in stand-ins. */
  which?: (bin: string) => string | null;
  run?: (bin: string, args: string[], timeout?: number) => Promise<CommandResult>;
  spawn?: typeof spawn;
  env?: NodeJS.ProcessEnv;
  /** Where the private socket folder is made: XDG_RUNTIME_DIR, else the temp folder. */
  runtimeDir?: string;
}

export class PhoneScreen implements ScreenActions {
  private dir: string | null = null;
  private running: RunningWayvnc | null = null;
  private viewers = 0;
  /** Every viewer that asked to hear when the one shared stream moves to another monitor. */
  private readonly switchListeners = new Set<(output: string) => void>();
  private idleTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private hyprMode: HyprConfigProvider | null = null;
  private readonly which: (bin: string) => string | null;
  private readonly run: (bin: string, args: string[], timeout?: number) => Promise<CommandResult>;
  private readonly spawnChild: typeof spawn;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: PhoneScreenOptions) {
    this.which = opts.which ?? whichBin;
    this.run = opts.run ?? runCommand;
    this.spawnChild = opts.spawn ?? spawn;
    this.env = opts.env ?? process.env;
    this.sweepStale();
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isHyprland(): boolean {
    return Boolean(this.env.HYPRLAND_INSTANCE_SIGNATURE && this.which("hyprctl"));
  }

  private isSway(): boolean {
    return Boolean(this.env.SWAYSOCK && this.which("swaymsg"));
  }

  /** Whether this desktop can show its screen at all (a wlroots Wayland session). Cheap: the phone's Screen button asks on every poll. */
  supported(): boolean {
    return Boolean(this.env.WAYLAND_DISPLAY) && !unsupportedDesktop(this.env.XDG_CURRENT_DESKTOP ?? "");
  }

  private installHint(): string {
    if (this.which("pacman")) return "sudo pacman -S wayvnc";
    if (this.which("apt-get")) return "sudo apt-get install -y wayvnc";
    if (this.which("dnf")) return "sudo dnf install -y wayvnc";
    if (this.which("zypper")) return "sudo zypper install -y wayvnc";
    return "Install wayvnc with your package manager";
  }

  private compositorName(): string {
    if (this.isHyprland()) return "Hyprland";
    if (this.isSway()) return "Sway";
    return (this.env.XDG_CURRENT_DESKTOP ?? "").split(":")[0] || "Wayland";
  }

  private async queryDesktop(): Promise<{
    monitors: ScreenMonitor[];
    activeMonitor: string;
    workspaces: ScreenWorkspace[];
    activeWorkspace: number | null;
    canSwitchWorkspace: boolean;
  }> {
    if (this.isHyprland()) {
      const [monRaw, wsRaw, activeRaw] = await Promise.all([
        this.run("hyprctl", ["monitors", "-j"]),
        this.run("hyprctl", ["workspaces", "-j"]),
        this.run("hyprctl", ["activeworkspace", "-j"]),
      ]);
      const monitors: ScreenMonitor[] = [];
      let activeMonitor = "";
      try {
        const list = JSON.parse(monRaw.stdout || "[]") as Array<{ name?: string; width?: number; height?: number; focused?: boolean }>;
        for (const m of list) {
          if (!m?.name) continue;
          const focused = Boolean(m.focused);
          if (focused && !activeMonitor) activeMonitor = m.name;
          monitors.push({ name: m.name, width: Number(m.width) || 0, height: Number(m.height) || 0, focused });
        }
      } catch {
        /* ignore */
      }
      if (!activeMonitor && monitors[0]) activeMonitor = monitors[0].name;

      let activeWorkspace: number | null = null;
      try {
        const active = JSON.parse(activeRaw.stdout || "{}") as { id?: number };
        if (typeof active?.id === "number" && active.id > 0) activeWorkspace = active.id;
      } catch {
        /* ignore */
      }

      const workspaces: ScreenWorkspace[] = [];
      try {
        const list = JSON.parse(wsRaw.stdout || "[]") as Array<{ id?: number; name?: string; monitor?: string; windows?: number }>;
        for (const ws of list) {
          if (typeof ws?.id !== "number" || ws.id <= 0) continue;
          workspaces.push({
            id: ws.id,
            name: String(ws.name || ws.id),
            monitor: String(ws.monitor || ""),
            windows: Number(ws.windows) || 0,
            active: ws.id === activeWorkspace,
          });
        }
        workspaces.sort((a, b) => a.id - b.id);
      } catch {
        /* ignore */
      }
      return { monitors, activeMonitor, workspaces, activeWorkspace, canSwitchWorkspace: true };
    }

    if (this.isSway()) {
      const [outRaw, wsRaw] = await Promise.all([this.run("swaymsg", ["-t", "get_outputs"]), this.run("swaymsg", ["-t", "get_workspaces"])]);
      const monitors: ScreenMonitor[] = [];
      let activeMonitor = "";
      try {
        const list = JSON.parse(outRaw.stdout || "[]") as Array<{ name?: string; active?: boolean; focused?: boolean; current_mode?: { width?: number; height?: number } }>;
        for (const o of list) {
          if (!o?.name || o.active === false) continue;
          const focused = Boolean(o.focused);
          if (focused && !activeMonitor) activeMonitor = o.name;
          monitors.push({
            name: o.name,
            width: Number(o.current_mode?.width) || 0,
            height: Number(o.current_mode?.height) || 0,
            focused,
          });
        }
      } catch {
        /* ignore */
      }
      if (!activeMonitor && monitors[0]) activeMonitor = monitors[0].name;

      const workspaces: ScreenWorkspace[] = [];
      let activeWorkspace: number | null = null;
      try {
        const list = JSON.parse(wsRaw.stdout || "[]") as Array<{ num?: number; name?: string; output?: string; focused?: boolean }>;
        for (const ws of list) {
          if (typeof ws?.num !== "number" || ws.num <= 0) continue;
          if (ws.focused) activeWorkspace = ws.num;
          workspaces.push({
            id: ws.num,
            name: String(ws.name || ws.num),
            monitor: String(ws.output || ""),
            windows: 0,
            active: Boolean(ws.focused),
          });
        }
        workspaces.sort((a, b) => a.id - b.id);
      } catch {
        /* ignore */
      }
      return { monitors, activeMonitor, workspaces, activeWorkspace, canSwitchWorkspace: true };
    }

    return { monitors: [], activeMonitor: "", workspaces: [], activeWorkspace: null, canSwitchWorkspace: false };
  }

  async status(): Promise<ScreenStatus> {
    const canPower = Boolean(lockCommand(this.which) || shutdownCommand(this.which));
    const none = {
      monitors: [],
      activeMonitor: "",
      workspaces: [],
      activeWorkspace: null,
      canSwitchWorkspace: false,
      canFocusApp: Boolean(this.opts.focusWindow),
      canPower,
    };
    if (!this.env.WAYLAND_DISPLAY) return { available: false, reason: "no-wayland", ...none };
    const bad = unsupportedDesktop(this.env.XDG_CURRENT_DESKTOP ?? "");
    if (bad) return { available: false, reason: "unsupported-compositor", compositor: bad, ...none };
    if (!this.which("wayvnc")) return { available: false, reason: "no-wayvnc", installHint: this.installHint(), compositor: this.compositorName(), ...none };
    const desktopState = await this.queryDesktop();
    return {
      available: true,
      compositor: this.compositorName(),
      monitors: desktopState.monitors,
      activeMonitor: this.running?.output || desktopState.activeMonitor,
      workspaces: desktopState.workspaces,
      activeWorkspace: desktopState.activeWorkspace,
      canSwitchWorkspace: desktopState.canSwitchWorkspace,
      canFocusApp: Boolean(this.opts.focusWindow) || this.isHyprland(),
      canPower,
    };
  }

  open(output?: string, onSwitch?: (output: string) => void): Promise<ScreenSessionTarget> {
    return this.enqueue(async () => {
      const current = await this.status();
      if (!current.available) {
        throw new Error(
          current.reason === "no-wayvnc"
            ? `wayvnc is not installed (${current.installHint ?? "install wayvnc"}).`
            : current.reason === "unsupported-compositor"
              ? `Remote screen requires a wlroots Wayland compositor like Hyprland or Sway, not ${current.compositor}.`
              : "Remote screen requires an active Wayland session.",
        );
      }
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      const requested = output && OUTPUT_NAME_RE.test(output) ? output : "";
      const chosen = requested || this.running?.output || current.activeMonitor || "";

      const proc = await this.ensureWayvnc(chosen);
      this.viewers += 1;
      if (onSwitch) this.switchListeners.add(onSwitch);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        if (onSwitch) this.switchListeners.delete(onSwitch);
        this.viewers = Math.max(0, this.viewers - 1);
        if (this.viewers === 0) this.scheduleIdleStop();
      };
      return {
        target: { path: proc.sockPath },
        status: { ...current, activeMonitor: proc.output || current.activeMonitor },
        release,
      };
    });
  }

  /**
   * One Hyprland dispatch, in the form this Hyprland takes: `workspace 3` with a hyprlang config,
   * `hl.dsp.focus({ … })` with a Lua one (0.56+, Omarchy 4). Throws with Hyprland's own words when
   * it refuses, so the phone is told instead of nothing happening.
   */
  private async hyprDispatch(cmd: HyprDispatchCommand): Promise<void> {
    const attempt = async (mode: HyprConfigProvider): Promise<string | null> => {
      const res = await this.run("hyprctl", buildHyprDispatchArgs(mode, cmd));
      if (!res.ok) return (res.stdout.trim() || res.stderr.trim() || "hyprctl failed").trim();
      return hyprDispatchFailureReason(res.stdout, res.stderr);
    };
    if (!this.hyprMode) this.hyprMode = parseHyprConfigProvider((await this.run("hyprctl", ["status"])).stdout);
    let failure = await attempt(this.hyprMode);
    if (failure && this.hyprMode === "hyprlang" && isHyprLuaDispatchError(failure)) {
      this.hyprMode = "lua";
      failure = await attempt("lua");
    }
    if (failure) throw new Error(`Hyprland refused: ${failure.split("\n")[0].slice(0, 200)}`);
  }

  async switchWorkspace(id: number): Promise<ScreenStatus> {
    if (this.isHyprland()) {
      await this.hyprDispatch({ kind: "workspace", workspace: String(id) });
    } else if (this.isSway()) {
      const res = await this.run("swaymsg", ["workspace", "number", String(id)]);
      if (!res.ok) throw new Error(`Sway refused: ${(res.stderr.trim() || res.stdout.trim() || "swaymsg failed").split("\n")[0].slice(0, 200)}`);
    } else {
      throw new Error("Switching workspaces needs Hyprland or Sway.");
    }
    return this.status();
  }

  async focusApp(): Promise<ScreenStatus> {
    this.opts.focusWindow?.();
    if (this.isHyprland()) {
      await this.hyprDispatch({ kind: "focuswindow", selector: `pid:${process.pid}` });
    }
    return this.status();
  }

  async power(action: "lock" | "shutdown"): Promise<void> {
    const cmd = action === "lock" ? lockCommand(this.which) : shutdownCommand(this.which);
    if (!cmd) throw new Error(action === "lock" ? "No lock command available on this computer." : "No shutdown command available on this computer.");
    const shown = [cmd[0], ...cmd[1]].join(" ");
    this.opts.log.info(action === "lock" ? `Phone screen: locking session via ${shown}` : `Phone screen: shutting down via ${shown}`);
    const failure = await this.startDetached(cmd);
    if (!failure) return;
    this.opts.log.warn(`Phone screen: ${failure}`);
    throw new Error(action === "lock" ? `This computer could not be locked: ${failure}` : `This computer could not be shut down: ${failure}`);
  }

  /**
   * Starts a command that outlives this request, and answers with what went wrong in its first
   * moment (null when nothing did): an error starting it or a failing exit is a failure; still
   * running, or a clean exit, is a start.
   */
  private startDetached(cmd: [string, string[]]): Promise<string | null> {
    return new Promise((resolve) => {
      const shown = [cmd[0], ...cmd[1]].join(" ");
      let child: ChildProcess;
      try {
        child = this.spawnChild(cmd[0], cmd[1], { detached: true, stdio: "ignore" });
      } catch (error) {
        resolve(`${shown} could not start (${describeError(error).split("\n")[0]})`);
        return;
      }
      let settled = false;
      const settle = (failure: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.unref();
        resolve(failure);
      };
      const timer = setTimeout(() => settle(null), POWER_SETTLE_MS);
      child.once("error", (error) => settle(`${shown} could not start (${describeError(error).split("\n")[0]})`));
      child.once("exit", (code, signal) => settle(code === 0 ? null : `${shown} ended with ${signal ? `signal ${signal}` : `exit code ${code}`}`));
    });
  }

  /** Stops sharing: resolves once wayvnc has gone (asked, then killed after STOP_GRACE_MS). */
  dispose(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.switchListeners.clear();
    const stopped = this.stopWayvnc();
    if (this.dir) {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      this.dir = null;
    }
    return stopped;
  }

  private baseDir(): string {
    if (this.opts.runtimeDir) return this.opts.runtimeDir;
    const runtime = this.env.XDG_RUNTIME_DIR;
    return runtime && fs.existsSync(runtime) ? runtime : os.tmpdir();
  }

  /**
   * What a VibeForge that crashed left behind: its private folder, and the wayvnc it had started
   * (which a crash does not take with it). Only a wayvnc whose own command line names that folder
   * is stopped, so a process number that has since gone to something else is never touched.
   */
  private sweepStale(): void {
    let names: string[];
    try {
      names = fs.readdirSync(this.baseDir());
    } catch {
      return;
    }
    for (const name of names) {
      const owner = new RegExp(`^${DIR_PREFIX}(\\d+)$`).exec(name)?.[1];
      if (!owner || Number(owner) === process.pid || processAlive(Number(owner))) continue;
      const dir = path.join(this.baseDir(), name);
      try {
        if (!fs.lstatSync(dir).isDirectory()) continue;
        const pid = Number(fs.readFileSync(path.join(dir, PID_FILE), "utf8").trim());
        if (Number.isInteger(pid) && pid > 1 && commandLineOf(pid).includes(dir)) {
          process.kill(pid, "SIGTERM");
          this.opts.log.info("Phone screen: stopped a wayvnc left over from an earlier VibeForge");
          // One that ignores the request would go on sharing the screen: it is killed after the
          // grace, if that process number still names the folder (it isn't someone else's by then).
          const kill = setTimeout(() => {
            try {
              if (commandLineOf(pid).includes(dir)) process.kill(pid, "SIGKILL");
            } catch {
              /* gone */
            }
          }, STOP_GRACE_MS);
          kill.unref();
        }
      } catch {
        /* no record of one, or it is already gone */
      }
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }

  private ensureDir(): { dir: string; confPath: string } {
    if (!this.dir || !fs.existsSync(this.dir)) {
      this.dir = path.join(this.baseDir(), `${DIR_PREFIX}${process.pid}`);
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(this.dir, 0o700);
    }
    const confPath = path.join(this.dir, "wayvnc.conf");
    if (!fs.existsSync(confPath)) {
      fs.writeFileSync(confPath, "enable_auth=false\n", { mode: 0o600 });
    }
    return { dir: this.dir, confPath };
  }

  private async ensureWayvnc(output: string): Promise<RunningWayvnc> {
    if (this.running && !this.running.exited && this.running.output === output && fs.existsSync(this.running.sockPath)) {
      return this.running;
    }
    if (this.running && !this.running.exited && this.running.output !== output) {
      // The viewers on the monitor being left are told before their stream ends, so they follow.
      for (const tell of [...this.switchListeners]) tell(output);
    }
    // Gone before the next one starts: two at once fight over the screen capture.
    await this.stopWayvnc();

    const wayvncBin = this.which("wayvnc");
    if (!wayvncBin) throw new Error(`wayvnc is not installed (${this.installHint()}).`);
    const { dir, confPath } = this.ensureDir();
    const seq = ++this.seq;
    const sockPath = path.join(dir, `wayvnc-${seq}.sock`);
    const ctlPath = path.join(dir, `wayvncctl-${seq}.sock`);
    for (const stale of [sockPath, ctlPath]) {
      try {
        fs.unlinkSync(stale);
      } catch {
        /* not present */
      }
    }

    this.opts.log.info(`Phone screen: starting wayvnc${output ? ` (${output})` : ""}`);
    const child = this.spawnChild(wayvncBin, wayvncArgs({ confPath, ctlPath, sockPath, output }), { stdio: ["ignore", "pipe", "pipe"] });
    const proc: RunningWayvnc = { child, output, sockPath, ctlPath, stderr: "", exited: false, exitCode: null };
    this.running = proc;
    const pidFile = path.join(dir, PID_FILE);
    if (child.pid) {
      try {
        fs.writeFileSync(pidFile, String(child.pid), { mode: 0o600 });
      } catch {
        /* only for tidying up after a crash */
      }
    }

    const collect = (chunk: Buffer) => {
      proc.stderr = (proc.stderr + chunk.toString("utf8")).slice(-2000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("exit", (code) => {
      proc.exited = true;
      proc.exitCode = code;
      if (this.running === proc) this.running = null;
      for (const left of [proc.sockPath, proc.ctlPath, ...(this.running ? [] : [pidFile])]) {
        try {
          fs.unlinkSync(left);
        } catch {
          /* already gone */
        }
      }
    });
    child.once("error", (err) => {
      proc.stderr = describeError(err);
      proc.exited = true;
    });

    const deadline = Date.now() + WAYVNC_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (proc.exited) {
        if (this.running === proc) this.running = null;
        const last = proc.stderr.trim().split("\n").filter(Boolean).at(-1) ?? `exited with code ${proc.exitCode}`;
        throw new Error(`wayvnc could not start: ${last}`);
      }
      if (fs.existsSync(sockPath)) {
        // Give wayvnc a brief moment after bind() to enter listen().
        await new Promise((done) => setTimeout(done, 80));
        if (!proc.exited) return proc;
      }
      await new Promise((done) => setTimeout(done, 60));
    }
    await this.stopWayvnc();
    throw new Error("wayvnc timed out starting up.");
  }

  private scheduleIdleStop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.viewers === 0) {
        this.opts.log.info("Phone screen: stopping idle wayvnc");
        void this.enqueue(async () => {
          if (this.viewers === 0) await this.stopWayvnc();
        });
      }
    }, IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  /** Stops the running wayvnc: asked first, killed if it stays. Resolves once it has gone (or can't be waited for any longer). */
  private stopWayvnc(): Promise<void> {
    const proc = this.running;
    this.running = null;
    if (!proc) return Promise.resolve();
    const tidy = () => {
      for (const left of [proc.sockPath, proc.ctlPath]) {
        try {
          fs.unlinkSync(left);
        } catch {
          /* ignore */
        }
      }
    };
    if (proc.exited) {
      tidy();
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      let killTimer: NodeJS.Timeout | undefined;
      let giveUp: NodeJS.Timeout | undefined;
      const gone = () => {
        clearTimeout(killTimer);
        clearTimeout(giveUp);
        tidy();
        resolve();
      };
      proc.child.once("exit", gone);
      try {
        proc.child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      killTimer = setTimeout(() => {
        if (proc.exited) return;
        try {
          proc.child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
      }, STOP_GRACE_MS);
      giveUp = setTimeout(gone, STOP_GIVE_UP_MS);
      // Not unref'd: a quit or a test that waits for nothing else still sends the SIGKILL.
    });
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Someone else's process is still a process.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function commandLineOf(pid: number): string {
  try {
    return fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
  } catch {
    return "";
  }
}
