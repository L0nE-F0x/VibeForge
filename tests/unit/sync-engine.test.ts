import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chooseGuiSocket, Syncthing } from "../../electron/sync-engine.js";
import { fallbackSocketDir } from "../../src/core/control.js";

describe("Syncthing GUI socket selection", () => {
  it("uses gui.sock inside Syncthing's home when the path fits unix socket limits", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-st-short-"));
    const home = path.join(tmp, "st");
    expect(chooseGuiSocket(home, {}, process.getuid?.() ?? 1000, tmp)).toEqual({
      socketPath: path.join(home, "gui.sock"),
      external: false,
    });
  });

  it("uses a short hashed socket in XDG_RUNTIME_DIR when home is too deep", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-st-long-"));
    const runtimeDir = path.join(tmp, "rt");
    fs.mkdirSync(runtimeDir, { mode: 0o700 });
    const home = path.join(tmp, "a".repeat(120), "sync");
    const chosen = chooseGuiSocket(home, { XDG_RUNTIME_DIR: runtimeDir }, process.getuid?.() ?? 1000, tmp);
    expect(chosen.external).toBe(true);
    expect(path.dirname(chosen.socketPath)).toBe(runtimeDir);
    expect(path.basename(chosen.socketPath)).toMatch(/^vf-st-[0-9a-f]{12}\.sock$/);
    expect(Buffer.byteLength(chosen.socketPath)).toBeLessThanOrEqual(107);
  });

  it("falls back to the private 0700 /tmp socket folder when XDG_RUNTIME_DIR is missing or too open", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vf-st-fb-"));
    const openRuntime = path.join(tmp, "open-rt");
    fs.mkdirSync(openRuntime, { mode: 0o755 });
    const uid = process.getuid?.() ?? 1000;
    const home = path.join(tmp, "b".repeat(120), "sync");
    const chosen = chooseGuiSocket(home, { XDG_RUNTIME_DIR: openRuntime }, uid, tmp);
    expect(chosen.external).toBe(true);
    expect(path.dirname(chosen.socketPath)).toBe(fallbackSocketDir(uid, tmp));
    expect(fs.statSync(path.dirname(chosen.socketPath)).mode & 0o777).toBe(0o700);
    expect(Buffer.byteLength(chosen.socketPath)).toBeLessThanOrEqual(107);
  });
});

describe("Syncthing's settings before a start", () => {
  // Audit 2026-12-20, L-11: written in place, a crash in the middle left half a config.xml.
  it("are locked down through a whole-file swap, never written in place", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-st-cfg-"));
    const home = path.join(dir, "st");
    fs.mkdirSync(home, { mode: 0o700 });
    const config = path.join(home, "config.xml");
    fs.writeFileSync(config, "<configuration><options><relaysEnabled>true</relaysEnabled></options></configuration>\n", { mode: 0o600 });
    // Not Syncthing: a stand-in that stops at once, so start() gets no further than the settings.
    const binary = path.join(dir, "syncthing");
    fs.writeFileSync(binary, "#!/bin/sh\nexit 3\n", { mode: 0o755 });
    const inode = fs.statSync(config).ino;
    // A second name for the old file sees the old text: it was replaced, not overwritten.
    const kept = path.join(dir, "old-config.xml");
    fs.linkSync(config, kept);
    await expect(Syncthing.start({ binary, home, listen: "tcp://127.0.0.1:1", discovery: false, log: () => undefined, onEvent: () => undefined, onExit: () => undefined })).rejects.toThrow(/Syncthing stopped/);
    expect(fs.statSync(config).ino).not.toBe(inode);
    expect(fs.readFileSync(config, "utf8")).toContain("<relaysEnabled>false</relaysEnabled>");
    expect(fs.readFileSync(kept, "utf8")).toContain("<relaysEnabled>true</relaysEnabled>");
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(home).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
