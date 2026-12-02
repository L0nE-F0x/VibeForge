import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ScreenActions, ScreenMonitor, ScreenSessionTarget, ScreenStatus, ScreenWorkspace } from "../src/core/companion-screen.js";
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
const OUTPUT_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

interface RunningWayvnc {
  child: ChildProcess;
  output: string;
  sockPath: string;
  stderr: string;
  exited: boolean;
  exitCode: number | null;
}

function runCommand(bin: string, args: string[], timeout = CMD_TIMEOUT_MS): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(bin, args, { timeout, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) resolve(null);
      else resolve(stdout);
    });
  });
}

function detectInstallHint(): string {
  if (whichBin("pacman")) return "sudo pacman -S wayvnc";
  if (whichBin("apt-get")) return "sudo apt-get install -y wayvnc";
  if (whichBin("dnf")) return "sudo dnf install -y wayvnc";
  if (whichBin("zypper")) return "sudo zypper install -y wayvnc";
  return "Install wayvnc with your package manager";
}

function unsupportedDesktop(desktop: string): string | null {
  if (/(?:GNOME|KDE|Cinnamon|Budgie|Unity)/i.test(desktop)) return desktop;
  return null;
}

export class PhoneScreen implements ScreenActions {
  private dir: string | null = null;
  private running: RunningWayvnc | null = null;
  private viewers = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly opts: {
      log: LogFile;
      focusWindow?: () => void;
    },
  ) {}

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private isHyprland(): boolean {
    return Boolean(process.env.HYPRLAND_INSTANCE_SIGNATURE && whichBin("hyprctl"));
  }

  private isSway(): boolean {
    return Boolean(process.env.SWAYSOCK && whichBin("swaymsg"));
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
        runCommand("hyprctl", ["monitors", "-j"]),
        runCommand("hyprctl", ["workspaces", "-j"]),
        runCommand("hyprctl", ["activeworkspace", "-j"]),
      ]);
      const monitors: ScreenMonitor[] = [];
      let activeMonitor = "";
      try {
        const list = JSON.parse(monRaw || "[]") as Array<{ name?: string; width?: number; height?: number; focused?: boolean }>;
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
        const active = JSON.parse(activeRaw || "{}") as { id?: number };
        if (typeof active?.id === "number" && active.id > 0) activeWorkspace = active.id;
      } catch {
        /* ignore */
      }

      const workspaces: ScreenWorkspace[] = [];
      try {
        const list = JSON.parse(wsRaw || "[]") as Array<{ id?: number; name?: string; monitor?: string; windows?: number }>;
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
      const [outRaw, wsRaw] = await Promise.all([runCommand("swaymsg", ["-t", "get_outputs"]), runCommand("swaymsg", ["-t", "get_workspaces"])]);
      const monitors: ScreenMonitor[] = [];
      let activeMonitor = "";
      try {
        const list = JSON.parse(outRaw || "[]") as Array<{ name?: string; active?: boolean; focused?: boolean; current_mode?: { width?: number; height?: number } }>;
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
        const list = JSON.parse(wsRaw || "[]") as Array<{ num?: number; name?: string; output?: string; focused?: boolean }>;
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
    const canPower = Boolean(whichBin("omarchy") || whichBin("omarchy-lock-screen") || whichBin("hyprlock") || whichBin("loginctl") || whichBin("systemctl"));
    if (!process.env.WAYLAND_DISPLAY) {
      return {
        available: false,
        reason: "no-wayland",
        monitors: [],
        activeMonitor: "",
        workspaces: [],
        activeWorkspace: null,
        canSwitchWorkspace: false,
        canFocusApp: Boolean(this.opts.focusWindow),
        canPower,
      };
    }
    const desktop = process.env.XDG_CURRENT_DESKTOP ?? "";
    const bad = unsupportedDesktop(desktop);
    if (bad) {
      return {
        available: false,
        reason: "unsupported-compositor",
        compositor: bad,
        monitors: [],
        activeMonitor: "",
        workspaces: [],
        activeWorkspace: null,
        canSwitchWorkspace: false,
        canFocusApp: Boolean(this.opts.focusWindow),
        canPower,
      };
    }
    if (!whichBin("wayvnc")) {
      return {
        available: false,
        reason: "no-wayvnc",
        installHint: detectInstallHint(),
        monitors: [],
        activeMonitor: "",
        workspaces: [],
        activeWorkspace: null,
        canSwitchWorkspace: false,
        canFocusApp: Boolean(this.opts.focusWindow),
        canPower,
      };
    }
    const desktopState = await this.queryDesktop();
    return {
      available: true,
      monitors: desktopState.monitors,
      activeMonitor: this.running?.output || desktopState.activeMonitor,
      workspaces: desktopState.workspaces,
      activeWorkspace: desktopState.activeWorkspace,
      canSwitchWorkspace: desktopState.canSwitchWorkspace,
      canFocusApp: Boolean(this.opts.focusWindow) || this.isHyprland(),
      canPower,
    };
  }

  open(output?: string): Promise<ScreenSessionTarget> {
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
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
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

  async switchWorkspace(id: number): Promise<ScreenStatus> {
    if (this.isHyprland()) {
      await runCommand("hyprctl", ["dispatch", "workspace", String(id)]);
    } else if (this.isSway()) {
      await runCommand("swaymsg", ["workspace", "number", String(id)]);
    }
    return this.status();
  }

  async focusApp(): Promise<ScreenStatus> {
    this.opts.focusWindow?.();
    if (this.isHyprland()) {
      await runCommand("hyprctl", ["dispatch", "focuswindow", `pid:${process.pid}`]);
    }
    return this.status();
  }

  async power(action: "lock" | "shutdown"): Promise<void> {
    if (action === "lock") {
      const cmd: [string, string[]] | null = whichBin("omarchy-lock-screen")
        ? ["omarchy-lock-screen", []]
        : whichBin("hyprlock")
          ? ["hyprlock", []]
          : whichBin("loginctl")
            ? ["loginctl", ["lock-session"]]
            : null;
      if (!cmd) throw new Error("No lock command available on this computer.");
      this.opts.log.info(`Phone screen: locking session via ${cmd[0]}`);
      spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" }).unref();
      return;
    }
    const cmd: [string, string[]] | null = whichBin("omarchy")
      ? ["omarchy", ["system", "shutdown"]]
      : whichBin("systemctl")
        ? ["systemctl", ["poweroff"]]
        : null;
    if (!cmd) throw new Error("No shutdown command available on this computer.");
    this.opts.log.info(`Phone screen: shutting down via ${cmd[0]} ${cmd[1].join(" ")}`);
    spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" }).unref();
  }

  dispose(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.stopWayvnc();
    if (this.dir) {
      try {
        fs.rmSync(this.dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      this.dir = null;
    }
  }

  private ensureDir(): { dir: string; confPath: string } {
    if (!this.dir || !fs.existsSync(this.dir)) {
      const base = process.env.XDG_RUNTIME_DIR && fs.existsSync(process.env.XDG_RUNTIME_DIR) ? process.env.XDG_RUNTIME_DIR : os.tmpdir();
      this.dir = path.join(base, `vibeforge-screen-${process.pid}`);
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
    this.stopWayvnc();

    const wayvncBin = whichBin("wayvnc");
    if (!wayvncBin) throw new Error(`wayvnc is not installed (${detectInstallHint()}).`);
    const { dir, confPath } = this.ensureDir();
    const sockPath = path.join(dir, `wayvnc-${++this.seq}.sock`);
    try {
      fs.unlinkSync(sockPath);
    } catch {
      /* not present */
    }

    const args = ["--config", confPath, "--unix-socket", "--render-cursor", "--max-fps=30"];
    if (output) args.push("--output", output);
    args.push(sockPath);

    this.opts.log.info(`Phone screen: starting wayvnc${output ? ` (${output})` : ""}`);
    const child = spawn(wayvncBin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const proc: RunningWayvnc = { child, output, sockPath, stderr: "", exited: false, exitCode: null };
    this.running = proc;

    const collect = (chunk: Buffer) => {
      proc.stderr = (proc.stderr + chunk.toString("utf8")).slice(-2000);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    child.once("exit", (code) => {
      proc.exited = true;
      proc.exitCode = code;
      if (this.running === proc) this.running = null;
      try {
        fs.unlinkSync(proc.sockPath);
      } catch {
        /* already gone */
      }
    });
    child.once("error", (err) => {
      proc.stderr = describeError(err);
      proc.exited = true;
    });

    const deadline = Date.now() + WAYVNC_START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (proc.exited) {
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
    this.stopWayvnc();
    throw new Error("wayvnc timed out starting up.");
  }

  private scheduleIdleStop(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.viewers === 0) {
        this.opts.log.info("Phone screen: stopping idle wayvnc");
        this.stopWayvnc();
      }
    }, IDLE_STOP_MS);
    this.idleTimer.unref();
  }

  private stopWayvnc(): void {
    const proc = this.running;
    this.running = null;
    if (!proc) return;
    if (!proc.exited) {
      try {
        proc.child.kill("SIGTERM");
      } catch {
        /* ignore */
      }
      const killTimer = setTimeout(() => {
        if (!proc.exited) {
          try {
            proc.child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }, 1500);
      killTimer.unref();
    }
    try {
      fs.unlinkSync(proc.sockPath);
    } catch {
      /* ignore */
    }
  }
}
