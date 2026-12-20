import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { shortTmp } from "../scripts/test-electron.mjs";

// The tests build their own repositories (init, commit, push to a bare one in the temp folder), so
// what a contributor has in their own git config must not decide whether they pass: a global
// core.hooksPath with a pre-push or pre-commit scanner refuses those pushes, and init.defaultBranch
// renames the branch the fixtures expect. Git reads no global or system file during the run; the
// tests pass the identity they need with -c.
const GIT_ENV: Record<string, string> = { GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };

/**
 * What would lead a test to the desktop of whoever runs it: Hyprland's socket, a Wayland or X
 * display, the session's D-Bus, Sway's socket. Removed for the run, as CI has none of them, so code
 * that looks for a desktop finds none unless a test hands it one of its own.
 */
export const DESKTOP_ENV = ["HYPRLAND_INSTANCE_SIGNATURE", "WAYLAND_DISPLAY", "DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "SWAYSOCK", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE"];

/**
 * The programs that press keys, move the pointer or work windows on a real desktop. A test hands
 * in its own stand-in (an exec stub, a `which`, a PATH of its own); one that doesn't reaches these
 * instead of the real ones: each writes down how it was called and fails.
 */
export const TRIPWIRES = ["hyprctl", "wtype", "ydotool", "dotool", "xdotool"];

// One temp folder per test run, removed once every test file is done (and its services and
// terminals with it), so a run leaves nothing behind in /tmp. The workers inherit TMPDIR, the git
// settings above, the desktop left out, a runtime folder of their own (where VibeForge's control
// socket and wayvnc's would go, beside nothing of the person's) and the tripwires first on PATH.
// It is short, even when the one it was started with isn't: Electron started from a long one crashes.
export default function setup(): () => void {
  const changed = ["TMPDIR", "PATH", "XDG_RUNTIME_DIR", "VIBEFORGE_TRIPWIRE_LOG", ...Object.keys(GIT_ENV), ...DESKTOP_ENV];
  const before = Object.fromEntries(changed.map((name) => [name, process.env[name]]));
  const folder = fs.mkdtempSync(path.join(shortTmp(os.tmpdir()), "vibeforge-tests-"));
  process.env.TMPDIR = folder;
  Object.assign(process.env, GIT_ENV);
  for (const name of DESKTOP_ENV) delete process.env[name];
  const runtime = path.join(folder, "run");
  fs.mkdirSync(runtime, { mode: 0o700 });
  process.env.XDG_RUNTIME_DIR = runtime;
  const tripwires = path.join(folder, "tripwires");
  const log = path.join(folder, "tripwires.log");
  fs.mkdirSync(tripwires);
  for (const name of TRIPWIRES) {
    fs.writeFileSync(
      path.join(tripwires, name),
      `#!/bin/sh\nprintf '%s\\n' "$(basename "$0") $*" >> "\${VIBEFORGE_TRIPWIRE_LOG:-/dev/null}"\necho "$(basename "$0"): a test reached the desktop's own $(basename "$0"); hand it a stand-in (tests/global-setup.ts)" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
  }
  process.env.VIBEFORGE_TRIPWIRE_LOG = log;
  process.env.PATH = [tripwires, process.env.PATH].filter(Boolean).join(path.delimiter);
  return () => {
    let tripped = "";
    try {
      tripped = fs.readFileSync(log, "utf8").trim();
    } catch {
      /* nothing reached them */
    }
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(folder, { recursive: true, force: true });
    if (tripped) {
      const message = `Tests ran desktop tools that no test handed in (tests/global-setup.ts), which on a desktop would have reached the real one:\n${tripped}`;
      // VIBEFORGE_TRIPWIRE=fail makes it fail the run instead of warning.
      if (process.env.VIBEFORGE_TRIPWIRE === "fail") throw new Error(message);
      console.warn(`\n⚠ ${message}\n`);
    }
  };
}
