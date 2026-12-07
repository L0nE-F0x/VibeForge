import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DbusMonitorParser, hyprlandSessionLocked, loginSessionPath, parseGdbusSessionLine, SessionWatch, sessionPathFromDisplay, type SessionSignal } from "../../electron/session-watch.js";

// Recorded from `gdbus monitor` and `dbus-monitor` (glib 2.86, dbus 1.16) against a stand-in
// org.freedesktop.login1 on a private bus that sent logind's own signals for session "1".
const GDBUS = [
  "Monitoring signals on object /org/freedesktop/login1/session/_31 owned by org.freedesktop.login1",
  "The name org.freedesktop.login1 is owned by :1.0",
  "/org/freedesktop/login1/session/_31: org.freedesktop.login1.Session.Lock ()",
  "/org/freedesktop/login1/session/_31: org.freedesktop.login1.Session.Unlock ()",
  "/org/freedesktop/login1/session/_31: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.login1.Session', {'LockedHint': <true>}, @as [])",
  "/org/freedesktop/login1/session/_31: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.login1.Session', {'LockedHint': <false>}, @as [])",
  "/org/freedesktop/login1/session/_31: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.login1.Session', {'IdleHint': <true>, 'IdleSinceHint': <uint64 1796608749846000>, 'IdleSinceHintMonotonic': <uint64 123456789>}, @as [])",
  "/org/freedesktop/login1/session/_31: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.login1.Session', {'IdleHint': <false>, 'IdleSinceHint': <uint64 1796608760000000>, 'IdleSinceHintMonotonic': <uint64 223456789>}, @as [])",
  "/org/freedesktop/login1/session/_31: org.freedesktop.DBus.Properties.PropertiesChanged ('org.freedesktop.login1.Session', {'Active': <false>}, @as [])",
  "The name org.freedesktop.login1 does not have an owner",
];

const DBUS_MONITOR = `signal time=1796611778.949950 sender=org.freedesktop.DBus -> destination=:1.2 serial=2 path=/org/freedesktop/DBus; interface=org.freedesktop.DBus; member=NameAcquired
   string ":1.2"
signal time=1796611779.353316 sender=:1.0 -> destination=(null destination) serial=3 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.login1.Session; member=Lock
signal time=1796611779.353327 sender=:1.0 -> destination=(null destination) serial=4 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.login1.Session; member=Unlock
signal time=1796611779.353550 sender=:1.0 -> destination=(null destination) serial=5 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.DBus.Properties; member=PropertiesChanged
   string "org.freedesktop.login1.Session"
   array [
      dict entry(
         string "LockedHint"
         variant             boolean true
      )
   ]
   array [
   ]
signal time=1796611779.353564 sender=:1.0 -> destination=(null destination) serial=6 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.DBus.Properties; member=PropertiesChanged
   string "org.freedesktop.login1.Session"
   array [
      dict entry(
         string "LockedHint"
         variant             boolean false
      )
   ]
   array [
   ]
signal time=1796611779.353666 sender=:1.0 -> destination=(null destination) serial=7 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.DBus.Properties; member=PropertiesChanged
   string "org.freedesktop.login1.Session"
   array [
      dict entry(
         string "IdleHint"
         variant             boolean true
      )
      dict entry(
         string "IdleSinceHint"
         variant             uint64 1796608749846000
      )
      dict entry(
         string "IdleSinceHintMonotonic"
         variant             uint64 123456789
      )
   ]
   array [
   ]
signal time=1796611779.353808 sender=:1.0 -> destination=(null destination) serial=9 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.DBus.Properties; member=PropertiesChanged
   string "org.freedesktop.login1.Session"
   array [
      dict entry(
         string "Active"
         variant             boolean false
      )
   ]
   array [
   ]
signal time=1796611779.400000 sender=:1.0 -> destination=(null destination) serial=10 path=/org/freedesktop/login1/session/_31; interface=org.freedesktop.DBus.Properties; member=PropertiesChanged
   string "org.example.Other"
   array [
      dict entry(
         string "LockedHint"
         variant             boolean true
      )
   ]
   array [
   ]`;

const EXPECTED: SessionSignal[] = [
  { kind: "lock" },
  { kind: "unlock" },
  { kind: "locked-hint", locked: true },
  { kind: "locked-hint", locked: false },
  { kind: "idle", idle: true, sinceMs: 1796608749846 },
];

function fakeChild(): { child: ChildProcess; stdout: PassThrough; killed: string[] } {
  const stdout = new PassThrough();
  const killed: string[] = [];
  const child = Object.assign(new EventEmitter(), {
    stdout,
    kill: (signal: string) => {
      killed.push(signal);
      return true;
    },
  }) as unknown as ChildProcess;
  return { child, stdout, killed };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("the desktop session's lock and idle signals", () => {
  it("names a session's logind object the way sd-bus escapes it", () => {
    expect(loginSessionPath("1")).toBe("/org/freedesktop/login1/session/_31");
    expect(loginSessionPath("42")).toBe("/org/freedesktop/login1/session/_342");
    expect(loginSessionPath("c2")).toBe("/org/freedesktop/login1/session/c2");
    expect(loginSessionPath("a-b")).toBe("/org/freedesktop/login1/session/a_2db");
    expect(loginSessionPath("")).toBe("/org/freedesktop/login1/session/_");
    expect(sessionPathFromDisplay("(<('1', objectpath '/org/freedesktop/login1/session/_31')>,)")).toBe("/org/freedesktop/login1/session/_31");
    expect(sessionPathFromDisplay("(<('', objectpath '/')>,)")).toBeNull();
  });

  it("reads Lock, Unlock, LockedHint and IdleHint off gdbus monitor's lines, and nothing else", () => {
    expect(GDBUS.flatMap(parseGdbusSessionLine)).toEqual([...EXPECTED, { kind: "idle", idle: false, sinceMs: null }]);
    // Another interface's property of the same name is not the session's.
    expect(parseGdbusSessionLine("/x: org.freedesktop.DBus.Properties.PropertiesChanged ('org.example.Other', {'LockedHint': <true>}, @as [])")).toEqual([]);
  });

  it("reads the same off dbus-monitor's several lines a signal", () => {
    const parser = new DbusMonitorParser();
    const seen = DBUS_MONITOR.split("\n").flatMap((line) => parser.push(line));
    expect([...seen, ...parser.flush()]).toEqual(EXPECTED);
  });

  it("tells a locked Hyprland session from an unlocked or unreadable one", () => {
    const monitor = (blockers: unknown) => JSON.stringify([{ name: "eDP-1", solitaryBlockedBy: blockers }]);
    expect(hyprlandSessionLocked(monitor(["WINDOWED", "CANDIDATE"]))).toBe(false);
    expect(hyprlandSessionLocked(monitor(["LOCK", "WINDOWED"]))).toBe(true);
    expect(hyprlandSessionLocked(JSON.stringify([{ name: "eDP-1", solitaryBlockedBy: null }, { name: "DP-1", solitaryBlockedBy: ["LOCK"] }]))).toBe(true);
    // An older Hyprland has no such field: not known, so never taken for "unlocked then locked".
    expect(hyprlandSessionLocked(JSON.stringify([{ name: "eDP-1" }]))).toBeNull();
    expect(hyprlandSessionLocked("not json")).toBeNull();
    expect(hyprlandSessionLocked("{}")).toBeNull();
  });

  it("locks on logind's Lock signal and on LockedHint turning true, and reports the session's idle time", async () => {
    let now = 1_796_608_800_000;
    let locks = 0;
    const made: Array<{ file: string; args: readonly string[] }> = [];
    const { child, stdout, killed } = fakeChild();
    const watch = new SessionWatch({
      onLocked: () => {
        locks += 1;
      },
      platform: "linux",
      env: { XDG_SESSION_ID: "1" },
      resolveBin: (name) => (name === "gdbus" ? "/usr/bin/gdbus" : null),
      spawnMonitor: (file, args) => {
        made.push({ file, args });
        return child;
      },
      now: () => now,
    });
    watch.start();
    watch.start();
    await settle();
    expect(made).toEqual([{ file: "/usr/bin/gdbus", args: ["monitor", "--system", "--dest", "org.freedesktop.login1", "--object-path", "/org/freedesktop/login1/session/_31"] }]);

    // Lines can arrive cut anywhere.
    const text = `${GDBUS.slice(0, 5).join("\n")}\n`;
    stdout.write(text.slice(0, 150));
    stdout.write(text.slice(150));
    await settle();
    expect(locks).toBe(2);

    stdout.write(`${GDBUS[5]}\n${GDBUS[6]}\n`);
    await settle();
    expect(locks).toBe(2);
    expect(watch.idleSeconds()).toBe(50);
    now += 10_000;
    expect(watch.idleSeconds()).toBe(60);
    stdout.write(`${GDBUS[7]}\n`);
    await settle();
    expect(watch.idleSeconds()).toBe(0);

    watch.stop();
    expect(killed).toEqual(["SIGTERM"]);
    expect(watch.active).toBe(false);
  });

  it("finds the session through the user's display when the environment names none, and falls back to dbus-monitor", async () => {
    const made: Array<{ file: string; args: readonly string[] }> = [];
    const calls: string[] = [];
    const withGdbus = new SessionWatch({
      onLocked: () => undefined,
      platform: "linux",
      env: {},
      resolveBin: (name) => (name === "gdbus" ? "/usr/bin/gdbus" : null),
      exec: async (file, args) => {
        calls.push(`${file} ${args.join(" ")}`);
        return { stdout: "(<('3', objectpath '/org/freedesktop/login1/session/_33')>,)\n", code: 0 };
      },
      spawnMonitor: (file, args) => {
        made.push({ file, args });
        return fakeChild().child;
      },
    });
    withGdbus.start();
    await settle();
    withGdbus.stop();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("/org/freedesktop/login1/user/self");
    expect(made[0].args.at(-1)).toBe("/org/freedesktop/login1/session/_33");

    let locks = 0;
    const { child, stdout } = fakeChild();
    const withDbusMonitor = new SessionWatch({
      onLocked: () => {
        locks += 1;
      },
      platform: "linux",
      env: { XDG_SESSION_ID: "1" },
      resolveBin: (name) => (name === "dbus-monitor" ? "/usr/bin/dbus-monitor" : null),
      spawnMonitor: (file, args) => {
        made.push({ file, args });
        return child;
      },
    });
    withDbusMonitor.start();
    await settle();
    expect(made[1]).toEqual({ file: "/usr/bin/dbus-monitor", args: ["--system", "type='signal',sender='org.freedesktop.login1',path='/org/freedesktop/login1/session/_31'"] });
    stdout.write(`${DBUS_MONITOR}\n`);
    await settle();
    withDbusMonitor.stop();
    expect(locks).toBe(2);
  });

  it("asks Hyprland whether its session is locked, and counts each lock once", async () => {
    let locks = 0;
    let blockers: unknown = ["WINDOWED"];
    const asked: string[] = [];
    const watch = new SessionWatch({
      onLocked: () => {
        locks += 1;
      },
      platform: "linux",
      env: { XDG_SESSION_ID: "1", HYPRLAND_INSTANCE_SIGNATURE: "abc" },
      resolveBin: (name) => (name === "hyprctl" ? "/usr/bin/hyprctl" : null),
      exec: async (file, args) => {
        asked.push(`${file} ${args.join(" ")}`);
        return blockers === "fail" ? { stdout: "", code: 1 } : { stdout: JSON.stringify([{ solitaryBlockedBy: blockers }]), code: 0 };
      },
      spawnMonitor: () => fakeChild().child,
      hyprlandEveryMs: 60_000,
    });
    watch.start();
    await watch.askHyprland();
    expect(asked).toEqual(["/usr/bin/hyprctl -j monitors"]);
    expect(locks).toBe(0);
    blockers = ["LOCK"];
    await watch.askHyprland();
    await watch.askHyprland();
    expect(locks).toBe(1);
    // A failed question says nothing either way.
    blockers = "fail";
    await watch.askHyprland();
    blockers = ["LOCK"];
    await watch.askHyprland();
    expect(locks).toBe(1);
    blockers = [];
    await watch.askHyprland();
    blockers = ["LOCK", "WINDOWED"];
    await watch.askHyprland();
    expect(locks).toBe(2);
    watch.stop();
    await watch.askHyprland();
    expect(asked).toHaveLength(7);
  });

  it("does nothing off Linux or with no tool to listen with", async () => {
    const made: string[] = [];
    const mac = new SessionWatch({ onLocked: () => undefined, platform: "darwin", spawnMonitor: (file) => (made.push(file), fakeChild().child) });
    mac.start();
    expect(mac.active).toBe(false);
    const bare = new SessionWatch({ onLocked: () => undefined, platform: "linux", env: { XDG_SESSION_ID: "1" }, resolveBin: () => null, spawnMonitor: (file) => (made.push(file), fakeChild().child) });
    bare.start();
    await settle();
    bare.stop();
    expect(made).toEqual([]);
    expect(bare.idleSeconds()).toBe(0);
  });
});
