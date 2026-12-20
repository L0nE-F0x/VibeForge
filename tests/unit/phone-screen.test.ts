import { type ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { lockCommand, PhoneScreen, shutdownCommand, wayvncArgs, type CommandResult, type PhoneScreenOptions } from "../../electron/phone-screen.js";
import type { LogFile } from "../../src/core/log.js";

// The phone's Remote Screen on the computer's side: the wayvnc it starts and stops, and the desktop
// commands behind the workspace switcher, Focus VibeForge, Lock PC and Shut down PC. Nothing real is
// run: wayvnc is a stand-in script, and every other command is handed in.

const scratch: string[] = [];
const screens: PhoneScreen[] = [];
/** Every program a screen started through a test's spawn: the stand-in wayvncs, lockers and the like. */
const started: ChildProcess[] = [];

/** Keep a program a screen started, to end it with its test. */
function track(child: ChildProcess): ChildProcess {
  started.push(child);
  return child;
}

/**
 * End a program the screen started, and whatever it started in turn: its process group when it
 * leads one (a detached start), else the program itself. A stubborn stand-in ignores the screen's
 * SIGTERM, and the SIGKILL the screen sends after it doesn't keep this test file running, so
 * without this one outlived every full run (audit L-34, L-56).
 */
async function end(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((resolve) => child.once("exit", resolve));
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {
      return;
    }
  }
  await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 5000))]);
  if (child.exitCode === null && child.signalCode === null) throw new Error(`A program the screen started (pid ${child.pid}) outlived its test, even after SIGKILL.`);
}

afterEach(async () => {
  for (const screen of screens.splice(0)) screen.dispose();
  await Promise.all(started.splice(0).map(end));
  // A stand-in wayvnc asked to leave writes its last line as it goes, into the folder being removed:
  // each try looks at the folder afresh, until the stand-in is gone and nothing new turns up in it.
  for (const dir of scratch.splice(0)) {
    for (let tries = 0; ; tries++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (error) {
        if (tries >= 100) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  }
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-phone-screen-"));
  scratch.push(dir);
  return dir;
}

function quietLog(lines: string[] = []): LogFile {
  const keep = (line: string) => void lines.push(line);
  return { info: keep, warn: keep, error: keep } as unknown as LogFile;
}

/**
 * A wayvnc stand-in: listens on the stream socket and the control socket it is given, and writes
 * down when it starts and stops. With STANDIN_STUBBORN set it ignores the polite request to leave.
 */
function standInWayvnc(dir: string): string {
  const file = path.join(dir, "wayvnc");
  fs.writeFileSync(
    file,
    `#!${process.execPath}
const fs = require("node:fs");
const net = require("node:net");
const args = process.argv.slice(2);
const value = (flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : "");
const output = value("--output");
const log = (line) => fs.appendFileSync(process.env.STANDIN_LOG, line + "\\n");
net.createServer(() => undefined).listen(value("--socket"));
net.createServer(() => undefined).listen(args.at(-1), () => log("start " + output + " " + JSON.stringify(args)));
process.on("SIGTERM", () => {
  if (process.env.STANDIN_STUBBORN) return;
  log("stop " + output);
  process.exit(0);
});
`,
    { mode: 0o755 },
  );
  return file;
}

function makeScreen(extra: Partial<PhoneScreenOptions> & { stubborn?: boolean } = {}) {
  const dir = tempDir();
  const runtimeDir = path.join(dir, "run");
  fs.mkdirSync(runtimeDir);
  const log = path.join(dir, "wayvnc.log");
  fs.writeFileSync(log, "");
  const wayvnc = standInWayvnc(dir);
  const { stubborn, ...opts } = extra;
  const screen = new PhoneScreen({
    log: quietLog(),
    runtimeDir,
    env: { WAYLAND_DISPLAY: "wayland-1" },
    which: (bin) => (bin === "wayvnc" ? wayvnc : null),
    spawn: ((cmd: string, args: string[], options: object) =>
      track(spawn(cmd, args, { ...options, env: { ...process.env, STANDIN_LOG: log, ...(stubborn ? { STANDIN_STUBBORN: "1" } : {}) } }))) as unknown as typeof spawn,
    ...opts,
  });
  screens.push(screen);
  return { screen, runtimeDir, lines: () => fs.readFileSync(log, "utf8").split("\n").filter(Boolean) };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("the phone's Remote Screen: wayvnc", () => {
  it("gives wayvnc a control socket of its own beside its stream socket, in a folder only this user can open", async () => {
    expect(wayvncArgs({ confPath: "/r/d/wayvnc.conf", ctlPath: "/r/d/wayvncctl-1.sock", sockPath: "/r/d/wayvnc-1.sock", output: "DP-1" })).toEqual([
      "--config",
      "/r/d/wayvnc.conf",
      // Without this wayvnc takes the one default control socket, and refuses to start beside a
      // wayvnc the person already runs, or one left over from a crash.
      "--socket",
      "/r/d/wayvncctl-1.sock",
      "--unix-socket",
      "--render-cursor",
      "--max-fps=30",
      "--output",
      "DP-1",
      "/r/d/wayvnc-1.sock",
    ]);

    const { screen, runtimeDir, lines } = makeScreen();
    const opened = await screen.open("DP-1");
    const target = opened.target as { path: string };
    const folder = path.dirname(target.path);
    expect(path.dirname(folder)).toBe(runtimeDir);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    const started = JSON.parse(lines()[0].replace(/^start DP-1 /, "")) as string[];
    expect(path.dirname(started[started.indexOf("--socket") + 1])).toBe(folder);
    expect(started.at(-1)).toBe(target.path);
    opened.release();
  });

  it("waits for the old wayvnc to go before starting another on a monitor switch, and tells the viewers it leaves behind", async () => {
    const { screen, lines } = makeScreen();
    const told: string[] = [];
    const first = await screen.open("DP-1", (output) => told.push(output));
    // Another phone asks for the other monitor: the one stream moves there.
    const second = await screen.open("HDMI-1");
    expect(told).toEqual(["HDMI-1"]);
    expect(lines().map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual(["start DP-1", "stop DP-1", "start HDMI-1"]);
    expect(fs.existsSync((first.target as { path: string }).path)).toBe(false);
    // Whoever joins without naming a monitor gets the one being shown, and nothing restarts.
    const third = await screen.open();
    expect(third.status.activeMonitor).toBe("HDMI-1");
    expect(lines()).toHaveLength(3);
    first.release();
    second.release();
    third.release();
  });

  it("kills a wayvnc that won't leave when asked, and only then starts the next", async () => {
    const { screen, lines, runtimeDir } = makeScreen({ stubborn: true });
    const first = await screen.open("DP-1");
    const folder = path.dirname((first.target as { path: string }).path);
    const pid = Number(fs.readFileSync(path.join(folder, "wayvnc.pid"), "utf8"));
    expect(alive(pid)).toBe(true);
    const second = await screen.open("HDMI-1");
    expect(alive(pid)).toBe(false);
    expect(lines().map((line) => line.split(" ").slice(0, 2).join(" "))).toEqual(["start DP-1", "start HDMI-1"]);
    first.release();
    second.release();
    screen.dispose();
    expect(fs.readdirSync(runtimeDir)).toEqual([]);
  }, 15_000);

  it("lets a quit wait until a wayvnc that won't leave has been killed (L-28)", async () => {
    const { screen } = makeScreen({ stubborn: true });
    const opened = await screen.open("DP-1");
    const folder = path.dirname((opened.target as { path: string }).path);
    const pid = Number(fs.readFileSync(path.join(folder, "wayvnc.pid"), "utf8"));
    opened.release();
    const began = Date.now();
    await screen.dispose();
    // Asked, ignored, killed after the grace: gone by the time the quit goes on.
    expect(alive(pid)).toBe(false);
    expect(Date.now() - began).toBeLessThan(5000);
  }, 15_000);

  it("clears out what a VibeForge that crashed left behind: its folder, and the wayvnc still running from it", async () => {
    const dir = tempDir();
    const runtimeDir = path.join(dir, "run");
    // A process number nothing has: a child that has already ended.
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => gone.once("exit", resolve));
    const stale = path.join(runtimeDir, `vibeforge-screen-${gone.pid}`);
    fs.mkdirSync(stale, { recursive: true });
    // The orphan: a process whose command line names that folder, as wayvnc's does.
    const orphan = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)", path.join(stale, "wayvnc-1.sock")], { stdio: "ignore" });
    fs.writeFileSync(path.join(stale, "wayvnc.pid"), String(orphan.pid));
    // A folder whose VibeForge is still running (this very process stands in for it) is not ours to touch,
    // nor is a process the record points at whose command line says it is something else.
    const live = path.join(runtimeDir, `vibeforge-screen-${process.ppid}`);
    fs.mkdirSync(live);
    const other = path.join(runtimeDir, `vibeforge-screen-${gone.pid! + 100000}`);
    fs.mkdirSync(other);
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => undefined, 1000)"], { stdio: "ignore" });
    fs.writeFileSync(path.join(other, "wayvnc.pid"), String(bystander.pid));
    try {
      const exited = new Promise((resolve) => orphan.once("exit", resolve));
      screens.push(new PhoneScreen({ log: quietLog(), runtimeDir, env: {}, which: () => null }));
      await exited;
      expect(fs.existsSync(stale)).toBe(false);
      expect(fs.existsSync(other)).toBe(false);
      expect(fs.existsSync(live)).toBe(true);
      expect(alive(bystander.pid!)).toBe(true);
    } finally {
      orphan.kill("SIGKILL");
      bystander.kill("SIGKILL");
    }
  });

  it("kills a left-over wayvnc that ignores the request to leave (L-28)", async () => {
    const dir = tempDir();
    const runtimeDir = path.join(dir, "run");
    const gone = spawn(process.execPath, ["-e", ""]);
    await new Promise((resolve) => gone.once("exit", resolve));
    const stale = path.join(runtimeDir, `vibeforge-screen-${gone.pid}`);
    fs.mkdirSync(stale, { recursive: true });
    const orphan = spawn(process.execPath, ["-e", "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000)", path.join(stale, "wayvnc-1.sock")], { stdio: "ignore" });
    try {
      // Up and ignoring SIGTERM before the sweep, so the request really is ignored.
      await new Promise((resolve) => setTimeout(resolve, 300));
      fs.writeFileSync(path.join(stale, "wayvnc.pid"), String(orphan.pid));
      const exited = new Promise((resolve) => orphan.once("exit", (_code, signal) => resolve(signal)));
      screens.push(new PhoneScreen({ log: quietLog(), runtimeDir, env: {}, which: () => null }));
      expect(await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve("still running"), 6000))])).toBe("SIGKILL");
    } finally {
      orphan.kill("SIGKILL");
    }
  }, 15_000);
});

describe("the phone's Remote Screen: the desktop's own commands", () => {
  function hyprScreen(answer: (args: string[]) => CommandResult) {
    const calls: string[][] = [];
    const screen = new PhoneScreen({
      log: quietLog(),
      runtimeDir: tempDir(),
      env: { WAYLAND_DISPLAY: "wayland-1", HYPRLAND_INSTANCE_SIGNATURE: "x", XDG_CURRENT_DESKTOP: "Hyprland" },
      which: (bin) => (bin === "hyprctl" || bin === "wayvnc" ? `/usr/bin/${bin}` : null),
      run: async (_bin, args) => {
        calls.push(args);
        return answer(args);
      },
    });
    screens.push(screen);
    return { screen, dispatches: () => calls.filter((args) => args[0] === "dispatch") };
  }
  const ok = (stdout = "ok"): CommandResult => ({ ok: true, stdout, stderr: "" });
  const queries = (args: string[]): CommandResult | null => (args.includes("-j") ? ok("[]") : null);

  it("switches workspace and focuses VibeForge in the form a Lua-config Hyprland takes (Omarchy 4)", async () => {
    const { screen, dispatches } = hyprScreen((args) => queries(args) ?? (args[0] === "status" ? ok("configProvider: lua\nbackend: drm") : ok()));
    await screen.switchWorkspace(3);
    await screen.focusApp();
    expect(dispatches()).toEqual([
      ["dispatch", 'hl.dsp.focus({ workspace = "3" })'],
      ["dispatch", `hl.dsp.focus({ window = "pid:${process.pid}" })`],
    ]);
    expect((await screen.status()).compositor).toBe("Hyprland");
  });

  it("uses the plain form with a hyprlang config, and falls back to Lua when Hyprland answers that it wants Lua", async () => {
    const plain = hyprScreen((args) => queries(args) ?? (args[0] === "status" ? ok("configProvider: hyprlang") : ok()));
    await plain.screen.switchWorkspace(2);
    expect(plain.dispatches()).toEqual([["dispatch", "workspace", "2"]]);

    // What this Hyprland 0.56 prints for `hyprctl dispatch workspace 1`, exit code 7.
    const luaError = `error: [string "return hl.dispatch(workspace 1)"]:1: ')' expected near '1'`;
    const mixed = hyprScreen((args) => queries(args) ?? (args[0] === "status" ? ok("") : args[1] === "workspace" ? { ok: false, stdout: luaError, stderr: "" } : ok()));
    await mixed.screen.switchWorkspace(1);
    expect(mixed.dispatches()).toEqual([
      ["dispatch", "workspace", "1"],
      ["dispatch", 'hl.dsp.focus({ workspace = "1" })'],
    ]);
  });

  it("says so when the desktop refuses, instead of nothing happening", async () => {
    const { screen } = hyprScreen((args) => queries(args) ?? (args[0] === "status" ? ok("configProvider: lua") : { ok: false, stdout: "error: no such workspace", stderr: "" }));
    await expect(screen.switchWorkspace(9)).rejects.toThrow("Hyprland refused: error: no such workspace");
  });

  it("picks Omarchy's own lock first, then the compositor's locker, then logind", () => {
    const having = (...bins: string[]) => (bin: string) => (bins.includes(bin) ? `/usr/bin/${bin}` : null);
    // Omarchy 4: `omarchy system lock` (its program is omarchy-system-lock). Before it: omarchy-lock-screen.
    expect(lockCommand(having("omarchy", "omarchy-system-lock", "hyprlock", "loginctl"))).toEqual(["omarchy", ["system", "lock"]]);
    expect(lockCommand(having("omarchy-system-lock", "loginctl"))).toEqual(["omarchy-system-lock", []]);
    expect(lockCommand(having("omarchy", "omarchy-lock-screen", "hyprlock"))).toEqual(["omarchy-lock-screen", []]);
    // An `omarchy` with no lock command of its own is not asked to lock.
    expect(lockCommand(having("omarchy", "hyprlock", "swaylock", "loginctl"))).toEqual(["hyprlock", []]);
    expect(lockCommand(having("swaylock", "loginctl"))).toEqual(["swaylock", ["-f"]]);
    expect(lockCommand(having("loginctl"))).toEqual(["loginctl", ["lock-session"]]);
    expect(lockCommand(having())).toBeNull();
    expect(shutdownCommand(having("omarchy", "systemctl"))).toEqual(["omarchy", ["system", "shutdown"]]);
    expect(shutdownCommand(having("systemctl"))).toEqual(["systemctl", ["poweroff"]]);
    expect(shutdownCommand(having())).toBeNull();
  });

  it("reports a lock or shutdown command that fails or can't start, and takes one still running as started", async () => {
    const ran: string[][] = [];
    const powered = (script: string | null, logged: string[] = []) => {
      const screen = new PhoneScreen({
        log: quietLog(logged),
        runtimeDir: tempDir(),
        env: {},
        which: (bin) => (bin === "loginctl" || bin === "systemctl" ? `/usr/bin/${bin}` : null),
        spawn: ((cmd: string, args: string[], options: object) => {
          ran.push([cmd, ...args]);
          return track(script === null ? spawn(path.join(os.tmpdir(), "vf-no-such-command"), [], options) : spawn(process.execPath, ["-e", script], options));
        }) as unknown as typeof spawn,
      });
      screens.push(screen);
      return screen;
    };
    await expect(powered("process.exit(3)").power("lock")).rejects.toThrow("This computer could not be locked: loginctl lock-session ended with exit code 3");
    await expect(powered(null).power("lock")).rejects.toThrow(/^This computer could not be locked: loginctl lock-session could not start \(/);
    await expect(powered("process.exit(1)").power("shutdown")).rejects.toThrow("This computer could not be shut down: systemctl poweroff ended with exit code 1");
    const logged: string[] = [];
    await expect(powered("process.exit(0)", logged).power("shutdown")).resolves.toBeUndefined();
    expect(logged).toEqual(["Phone screen: shutting down via systemctl poweroff"]);
    // A locker stays in front until the person unlocks: no failure in its first moment is a start.
    await expect(powered("setTimeout(() => undefined, 2500)").power("lock")).resolves.toBeUndefined();
    expect(ran[0]).toEqual(["loginctl", "lock-session"]);
    // Nothing to lock with at all is said plainly.
    const bare = new PhoneScreen({ log: quietLog(), runtimeDir: tempDir(), env: {}, which: () => null });
    screens.push(bare);
    await expect(bare.power("lock")).rejects.toThrow("No lock command available on this computer.");
    expect((await bare.status()).canPower).toBe(false);
  }, 15_000);

  it("knows where Remote Screen can work at all, for the phone's Screen button", () => {
    const on = (env: NodeJS.ProcessEnv) => {
      const screen = new PhoneScreen({ log: quietLog(), runtimeDir: tempDir(), env, which: () => null });
      screens.push(screen);
      return screen.supported();
    };
    expect(on({ WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "Hyprland" })).toBe(true);
    expect(on({ WAYLAND_DISPLAY: "wayland-1", XDG_CURRENT_DESKTOP: "sway" })).toBe(true);
    expect(on({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe(false);
    expect(on({ WAYLAND_DISPLAY: "wayland-0", XDG_CURRENT_DESKTOP: "KDE" })).toBe(false);
    expect(on({ DISPLAY: ":0" })).toBe(false);
  });
});
