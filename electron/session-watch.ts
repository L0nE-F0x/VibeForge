import { execFile, spawn, type ChildProcess } from "node:child_process";
import { systemBin } from "./system-auth.js";

// What the desktop session says about itself, for App Lock on Linux. Electron's `lock-screen`
// event is macOS and Windows only, and its idle time reads 0 on most Wayland compositors, so the
// session's own signals are read instead: logind's Lock signal and LockedHint (GNOME, KDE, and
// lockers started through `loginctl lock-session`), its IdleHint, and on Hyprland the compositor's
// own session lock, which lockers there hold without telling logind.

export type SessionSignal =
  | { kind: "lock" }
  | { kind: "unlock" }
  | { kind: "locked-hint"; locked: boolean }
  | { kind: "idle"; idle: boolean; sinceMs: number | null };

const LOGIN1 = "org.freedesktop.login1";
const SESSION_IFACE = "org.freedesktop.login1.Session";

/** logind's object path for a session id, escaped the way sd-bus does it ("1" → `_31`). */
export function loginSessionPath(sessionId: string): string {
  let label = "";
  for (let i = 0; i < sessionId.length; i += 1) {
    const ch = sessionId[i];
    label += /[A-Za-z]/.test(ch) || (i > 0 && /[0-9]/.test(ch)) ? ch : `_${ch.charCodeAt(0).toString(16).padStart(2, "0")}`;
  }
  return `/org/freedesktop/login1/session/${label || "_"}`;
}

/** The session path in `gdbus call … User Display`'s answer, or null. */
export function sessionPathFromDisplay(stdout: string): string | null {
  return /objectpath '(\/org\/freedesktop\/login1\/session\/[A-Za-z0-9_]+)'/.exec(stdout)?.[1] ?? null;
}

function idleSignal(idle: boolean, sinceMicros: string | undefined): SessionSignal {
  const since = sinceMicros ? Number(sinceMicros) / 1000 : Number.NaN;
  return { kind: "idle", idle, sinceMs: idle && Number.isFinite(since) && since > 0 ? since : null };
}

/** What one line of `gdbus monitor` on the session object says, if anything. */
export function parseGdbusSessionLine(line: string): SessionSignal[] {
  if (line.includes(`: ${SESSION_IFACE}.Lock (`)) return [{ kind: "lock" }];
  if (line.includes(`: ${SESSION_IFACE}.Unlock (`)) return [{ kind: "unlock" }];
  if (!line.includes(`.PropertiesChanged ('${SESSION_IFACE}'`)) return [];
  const out: SessionSignal[] = [];
  const locked = /'LockedHint': <(true|false)>/.exec(line);
  if (locked) out.push({ kind: "locked-hint", locked: locked[1] === "true" });
  const idle = /'IdleHint': <(true|false)>/.exec(line);
  if (idle) out.push(idleSignal(idle[1] === "true", /'IdleSinceHint': <uint64 (\d+)>/.exec(line)?.[1]));
  return out;
}

/** `dbus-monitor`'s output, which spreads one signal over several lines: fed line by line. */
export class DbusMonitorParser {
  private member = "";
  private ours = false;
  private key = "";
  private idle: boolean | null = null;

  push(line: string): SessionSignal[] {
    const out: SessionSignal[] = [];
    if (line.startsWith("signal ")) {
      out.push(...this.flush());
      this.member = /member=(\w+)/.exec(line)?.[1] ?? "";
      this.ours = false;
      this.key = "";
      if (line.includes(`interface=${SESSION_IFACE};`)) {
        if (this.member === "Lock") out.push({ kind: "lock" });
        if (this.member === "Unlock") out.push({ kind: "unlock" });
      }
      return out;
    }
    if (this.member !== "PropertiesChanged") return out;
    const text = /^\s*string "([^"]*)"/.exec(line)?.[1];
    if (text !== undefined) {
      if (text === SESSION_IFACE) this.ours = true;
      else this.key = text;
      return out;
    }
    if (!this.ours) return out;
    const flag = /^\s*variant\s+boolean (true|false)/.exec(line)?.[1];
    if (flag && this.key === "LockedHint") out.push({ kind: "locked-hint", locked: flag === "true" });
    if (flag && this.key === "IdleHint") this.idle = flag === "true";
    const since = /^\s*variant\s+uint64 (\d+)/.exec(line)?.[1];
    if (since && this.key === "IdleSinceHint" && this.idle !== null) {
      out.push(idleSignal(this.idle, since));
      this.idle = null;
    }
    return out;
  }

  /** An IdleHint that came with no IdleSinceHint after it. */
  flush(): SessionSignal[] {
    if (this.idle === null) return [];
    const idle = this.idle;
    this.idle = null;
    return [idleSignal(idle, undefined)];
  }
}

/**
 * Whether Hyprland holds a session lock, from `hyprctl -j monitors`: a locked session is one of
 * the reasons a monitor can't go solitary (`LOCK` in `solitaryBlockedBy`). Null when it can't be
 * told: an older Hyprland without the field, or output that isn't the list.
 */
export function hyprlandSessionLocked(stdout: string): boolean | null {
  let monitors: unknown;
  try {
    monitors = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(monitors)) return null;
  let told = false;
  for (const monitor of monitors) {
    const blockers = (monitor as { solitaryBlockedBy?: unknown } | null)?.solitaryBlockedBy;
    if (!Array.isArray(blockers)) continue;
    told = true;
    if (blockers.includes("LOCK")) return true;
  }
  return told ? false : null;
}

type Exec = (file: string, args: readonly string[], timeoutMs: number) => Promise<{ stdout: string; code: number }>;

function defaultExec(file: string, args: readonly string[], timeoutMs: number): Promise<{ stdout: string; code: number }> {
  return new Promise((resolve) => {
    execFile(file, [...args], { timeout: timeoutMs, encoding: "utf8", maxBuffer: 1024 * 1024 }, (error, stdout) => {
      resolve({ stdout: String(stdout ?? ""), code: error ? 1 : 0 });
    });
  });
}

export interface SessionWatchOptions {
  /** The screen was locked, as far as the session can tell. */
  onLocked: () => void;
  /** Fired whenever the known lock state transitions (true = locked, false = unlocked). */
  onLockState?: (locked: boolean) => void;
  log?: { info(line: string): void };
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  resolveBin?: (name: string) => string | null;
  exec?: Exec;
  spawnMonitor?: (file: string, args: readonly string[]) => ChildProcess;
  now?: () => number;
  /** How often Hyprland is asked whether its session is locked. */
  hyprlandEveryMs?: number;
}

const RESTART_FIRST_MS = 5_000;
const RESTART_MAX_MS = 5 * 60_000;
const HYPRLAND_EVERY_MS = 5_000;

/**
 * Listens to the session while App Lock wants to know about it, and not otherwise: `start()` when
 * a lock trigger that needs it is on, `stop()` when none is.
 */
export class SessionWatch {
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly resolveBin: (name: string) => string | null;
  private readonly exec: Exec;
  private readonly spawnMonitor: (file: string, args: readonly string[]) => ChildProcess;
  private readonly now: () => number;
  private running = false;
  private child: ChildProcess | null = null;
  private restart: NodeJS.Timeout | null = null;
  private restartMs = RESTART_FIRST_MS;
  private hyprland: NodeJS.Timeout | null = null;
  private hyprlandBusy = false;
  private hyprlandLocked = false;
  private sessionLocked = false;
  private idleSinceMs: number | null = null;
  private told = false;

  constructor(private readonly opts: SessionWatchOptions) {
    this.env = opts.env ?? process.env;
    this.platform = opts.platform ?? process.platform;
    this.resolveBin = opts.resolveBin ?? systemBin;
    this.exec = opts.exec ?? defaultExec;
    this.spawnMonitor = opts.spawnMonitor ?? ((file, args) => spawn(file, [...args], { stdio: ["ignore", "pipe", "ignore"] }));
    this.now = opts.now ?? Date.now;
  }

  get active(): boolean {
    return this.running;
  }

  /** True while the desktop session or compositor reports a screen lock. */
  get screenLocked(): boolean {
    return this.sessionLocked || this.hyprlandLocked;
  }

  /** How long logind has called the session idle, in seconds; 0 when it doesn't say so. */
  idleSeconds(): number {
    return this.idleSinceMs === null ? 0 : Math.max(0, Math.floor((this.now() - this.idleSinceMs) / 1000));
  }

  start(): void {
    if (this.running || this.platform !== "linux") return;
    this.running = true;
    void this.listen();
    if (this.env.HYPRLAND_INSTANCE_SIGNATURE && this.resolveBin("hyprctl")) {
      this.hyprland = setInterval(() => void this.askHyprland(), this.opts.hyprlandEveryMs ?? HYPRLAND_EVERY_MS);
      this.hyprland.unref();
    }
  }

  stop(): void {
    this.running = false;
    this.idleSinceMs = null;
    this.hyprlandLocked = false;
    this.sessionLocked = false;
    if (this.restart) clearTimeout(this.restart);
    this.restart = null;
    if (this.hyprland) clearInterval(this.hyprland);
    this.hyprland = null;
    const child = this.child;
    this.child = null;
    try {
      child?.kill("SIGTERM");
    } catch {
      /* already gone */
    }
  }

  /** One signal from the session, already parsed. */
  handle(signal: SessionSignal): void {
    if (signal.kind === "lock" || (signal.kind === "locked-hint" && signal.locked)) {
      const changed = !this.screenLocked;
      this.sessionLocked = true;
      if (changed) this.opts.onLockState?.(true);
      this.opts.onLocked();
    } else if (signal.kind === "unlock" || (signal.kind === "locked-hint" && !signal.locked)) {
      const wasLocked = this.screenLocked;
      this.sessionLocked = false;
      if (wasLocked && !this.screenLocked) this.opts.onLockState?.(false);
    } else if (signal.kind === "idle") {
      this.idleSinceMs = signal.idle ? (signal.sinceMs ?? this.now()) : null;
    }
  }

  /** Ask Hyprland once: a session that has just become locked counts as a lock. */
  async askHyprland(): Promise<void> {
    const hyprctl = this.resolveBin("hyprctl");
    if (!hyprctl || this.hyprlandBusy || !this.running) return;
    this.hyprlandBusy = true;
    try {
      const run = await this.exec(hyprctl, ["-j", "monitors"], 2_000);
      const locked = run.code === 0 ? hyprlandSessionLocked(run.stdout) : null;
      if (locked === null || !this.running) return;
      const wasLocked = this.screenLocked;
      this.hyprlandLocked = locked;
      if (locked && !wasLocked) {
        this.opts.onLockState?.(true);
        this.opts.onLocked();
      } else if (!locked && wasLocked && !this.screenLocked) {
        this.opts.onLockState?.(false);
      }
    } finally {
      this.hyprlandBusy = false;
    }
  }

  private async sessionPath(gdbus: string | null): Promise<string | null> {
    const id = (this.env.XDG_SESSION_ID ?? "").trim();
    if (id) return loginSessionPath(id);
    if (!gdbus) return null;
    // Started outside a session's own scope (a user service, say): the user's display session.
    const run = await this.exec(
      gdbus,
      ["call", "--system", "--dest", LOGIN1, "--object-path", "/org/freedesktop/login1/user/self", "--method", "org.freedesktop.DBus.Properties.Get", "org.freedesktop.login1.User", "Display"],
      3_000,
    );
    return run.code === 0 ? sessionPathFromDisplay(run.stdout) : null;
  }

  private async listen(): Promise<void> {
    const gdbus = this.resolveBin("gdbus");
    const dbusMonitor = gdbus ? null : this.resolveBin("dbus-monitor");
    if (!gdbus && !dbusMonitor) return;
    const session = await this.sessionPath(gdbus);
    if (!session || !this.running || this.child) return;
    let child: ChildProcess;
    try {
      child = gdbus
        ? this.spawnMonitor(gdbus, ["monitor", "--system", "--dest", LOGIN1, "--object-path", session])
        : this.spawnMonitor(dbusMonitor!, ["--system", `type='signal',sender='${LOGIN1}',path='${session}'`]);
    } catch {
      return;
    }
    this.child = child;
    if (!this.told) this.opts.log?.info(`App Lock: listening for the screen lock through ${gdbus ? "gdbus" : "dbus-monitor"}`);
    this.told = true;
    const startedAt = this.now();
    const lines = gdbus ? null : new DbusMonitorParser();
    let rest = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      const parts = (rest + chunk).split("\n");
      rest = (parts.pop() ?? "").slice(-4096);
      for (const line of parts) for (const signal of lines ? lines.push(line) : parseGdbusSessionLine(line)) this.handle(signal);
    });
    const ended = () => {
      if (this.child !== child) return;
      this.child = null;
      if (!this.running) return;
      // A monitor that ran a while starts again soon; one that keeps ending at once backs off.
      this.restartMs = this.now() - startedAt > 60_000 ? RESTART_FIRST_MS : Math.min(this.restartMs * 2, RESTART_MAX_MS);
      this.restart = setTimeout(() => {
        this.restart = null;
        if (this.running) void this.listen();
      }, this.restartMs);
      this.restart.unref();
    };
    child.once("error", ended);
    child.once("close", ended);
  }
}
