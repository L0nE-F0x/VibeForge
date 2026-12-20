import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { fromSystem, NOT_FROM_SYSTEM, SESSION_TRIPWIRES, systemBin } from "../../e2e/driver/system-path.js";
import { seedEngines, whichBin } from "../../src/core/engines.js";
import { DESKTOP_ENV, TRIPWIRES } from "../global-setup.js";

// The tests never reach the desktop, the CLIs or the runtime folder of whoever runs them: what
// tests/global-setup.ts takes away for the unit tests, and what the end-to-end driver's PATH leaves
// out of the machine's programs (e2e/driver/system-path.ts).

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-isolation-"));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const program = (dir: string, name: string, body = "exit 0") => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
};

describe("the unit tests' environment", () => {
  it("has no display, Hyprland or Sway socket or session bus of the person's", () => {
    for (const name of DESKTOP_ENV) expect(process.env[name], name).toBeUndefined();
  });

  it("has a runtime folder of its own, which only this user can open", () => {
    const runtime = process.env.XDG_RUNTIME_DIR ?? "";
    expect(runtime.startsWith(`${process.env.TMPDIR}${path.sep}`)).toBe(true);
    expect(fs.statSync(runtime).mode & 0o777).toBe(0o700);
  });

  it("finds a failing stand-in, not the desktop's own, for each tool that presses keys or works windows", () => {
    const log = path.join(scratch, "tripped.log");
    for (const name of TRIPWIRES) {
      const found = whichBin(name);
      expect(found, name).toBe(path.join(path.dirname(process.env.VIBEFORGE_TRIPWIRE_LOG ?? ""), "tripwires", name));
      const run = spawnSync(found as string, ["dispatch", "exec", "x"], { encoding: "utf8", env: { ...process.env, VIBEFORGE_TRIPWIRE_LOG: log } });
      expect(run.status, name).toBe(1);
      expect(run.stderr).toContain("hand it a stand-in");
    }
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(TRIPWIRES.map((name) => `${name} dispatch exec x`));
  });
});

describe("the end-to-end app's PATH", () => {
  it("leaves out every coding CLI VibeForge knows, and keeps the system's own tools", () => {
    for (const row of seedEngines()) expect(fromSystem(row.bin), row.bin).toBe(false);
    for (const name of ["hyprctl", "wtype", "ydotool", "xdotool", "grim", "pw-record", "whisper-cli", "whisper-server", "sherpa-onnx-offline", "llama-server", "ollama", "tailscale", "wayvnc", "xdg-open"]) {
      expect(fromSystem(name), name).toBe(false);
    }
    for (const name of ["git", "bash", "sh", "seq", "head", "sleep", "python3", "tesseract"]) expect(fromSystem(name), name).toBe(true);
    expect(NOT_FROM_SYSTEM.has("gemini")).toBe(true);
  });

  it("never runs a CLI from the machine, takes each program from the first folder that has it, and uses the tests' Node", () => {
    const local = path.join(scratch, "usr-local-bin");
    const usr = path.join(scratch, "usr-bin");
    const marker = path.join(scratch, "copilot-ran");
    program(usr, "copilot", `touch '${marker}'`);
    program(usr, "codex", `touch '${marker}'`);
    program(usr, "hyprctl", `touch '${marker}'`);
    program(usr, "git", "echo system git");
    program(local, "git", "echo local git");
    program(usr, "bash");
    // /bin as a link to /usr/bin, as on Arch: read once.
    fs.symlinkSync(usr, path.join(scratch, "bin"));
    const farm = systemBin(path.join(scratch, "farm"), { dirs: [local, usr, path.join(scratch, "bin"), path.join(scratch, "missing")], node: process.execPath });
    expect(fs.readdirSync(farm).sort()).toEqual(["bash", "git", "node"]);
    expect(fs.readlinkSync(path.join(farm, "git"))).toBe(path.join(local, "git"));
    expect(fs.realpathSync(path.join(farm, "node"))).toBe(fs.realpathSync(process.execPath));
    for (const name of ["copilot", "codex", "hyprctl"]) expect(whichBin(name, farm), name).toBeNull();
    expect(spawnSync("sh", ["-c", "copilot --version"], { env: { PATH: farm } }).status).not.toBe(0);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it("is quick enough to make for every scenario from the machine's real folders", () => {
    const started = performance.now();
    const farm = systemBin(path.join(scratch, "real-farm"));
    const took = performance.now() - started;
    for (const row of seedEngines()) expect(fs.existsSync(path.join(farm, row.bin)), row.bin).toBe(false);
    for (const name of ["sh", "git"]) if (whichBin(name, "/usr/bin:/bin")) expect(whichBin(name, farm), name).not.toBeNull();
    expect(took).toBeLessThan(5000);
  });

  it("gives a scenario that plays a desktop session failing stand-ins for every way out, python3 included", () => {
    expect(SESSION_TRIPWIRES).toEqual(expect.arrayContaining(["python3", "hyprctl", "wtype", "ydotool", "dotool", "xdotool", "wlrctl", "grim"]));
  });
});
