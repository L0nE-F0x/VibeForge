import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { hasEnrolledFingerprints, SYSTEM_BIN_DIRS, systemBin, SystemAuth } from "../../electron/system-auth.js";

describe("electron/system-auth.ts", () => {
  it("finds system tools in the system's own folders only, /usr/local/bin last", () => {
    expect(SYSTEM_BIN_DIRS[0]).toBe("/usr/bin");
    expect(SYSTEM_BIN_DIRS.at(-1)).toBe("/usr/local/bin");
    const present = new Set(["/home/me/bin/pkexec", "/usr/local/bin/pkexec", "/bin/true", "/usr/local/bin/true"]);
    expect(systemBin("pkexec", (file) => present.has(file))).toBe("/usr/local/bin/pkexec");
    expect(systemBin("true", (file) => present.has(file))).toBe("/bin/true");
    expect(systemBin("fprintd-verify", (file) => present.has(file))).toBeNull();
    // A name is a name: nothing that could step out of those folders.
    for (const name of ["../home/me/bin/pkexec", "/home/me/bin/pkexec", "", "pk exec", "-x"]) expect(systemBin(name, () => true)).toBeNull();
  });

  it("never takes pkexec, true or fprintd-verify from PATH", async () => {
    const evil = fs.mkdtempSync(path.join(os.tmpdir(), "vf-evil-path-"));
    for (const name of ["pkexec", "true", "fprintd-verify", "fprintd-list"]) fs.writeFileSync(path.join(evil, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${evil}${path.delimiter}${before ?? ""}`;
    const ran: string[] = [];
    try {
      const auth = new SystemAuth({
        platform: "linux",
        env: { WAYLAND_DISPLAY: "wayland-1" },
        username: "nobody",
        execFileImpl: async (file) => {
          ran.push(file);
          return { stdout: "", stderr: "", code: 1 };
        },
        spawnImpl: async (file, args) => {
          ran.push(file, ...args);
          return { stdout: "", stderr: "", code: 0 };
        },
      });
      await auth.probe(true);
      await auth.authenticate();
    } finally {
      process.env.PATH = before;
      fs.rmSync(evil, { recursive: true, force: true });
    }
    for (const file of ran) expect(SYSTEM_BIN_DIRS.some((dir) => file.startsWith(`${dir}/`))).toBe(true);
  });

  it("parses fprintd-list output accurately", () => {
    expect(hasEnrolledFingerprints("Fingerprints for user lonefox:\n - right-index-finger\n")).toBe(true);
    expect(hasEnrolledFingerprints("User lonefox has no fingers enrolled for ELAN Fingerprint.\n")).toBe(false);
    expect(hasEnrolledFingerprints("")).toBe(false);
  });

  it("reports unavailable on non-Linux platforms", async () => {
    const auth = new SystemAuth({ platform: "darwin", env: { DISPLAY: ":0" } });
    const info = await auth.probe();
    expect(info.available).toBe(false);
    expect(info.backend).toBe("none");
    expect(await auth.authenticate()).toMatchObject({ ok: false, reason: "system-unavailable" });
  });

  it("detects polkit (pkexec) and enrolled fingerprints on graphical Linux", async () => {
    const bins: Record<string, string> = {
      pkexec: "/usr/bin/pkexec",
      true: "/usr/bin/true",
      "fprintd-verify": "/usr/bin/fprintd-verify",
      "fprintd-list": "/usr/bin/fprintd-list",
    };
    const auth = new SystemAuth({
      platform: "linux",
      env: { WAYLAND_DISPLAY: "wayland-1" },
      username: "lonefox",
      resolveBin: (name) => bins[name] ?? null,
      execFileImpl: async () => ({ stdout: "Fingerprints for user lonefox:\n - right-index-finger\n", stderr: "", code: 0 }),
      spawnImpl: async (file, args) => {
        expect(file).toBe("/usr/bin/pkexec");
        expect(args).toEqual(["/usr/bin/true"]);
        return { stdout: "", stderr: "", code: 0 };
      },
    });
    const info = await auth.probe();
    expect(info).toEqual({ available: true, fingerprint: true, backend: "polkit", reason: null });
    expect(await auth.authenticate()).toEqual({ ok: true });
  });

  it("handles polkit cancellation (exit 126), failure (exit 127), and abort cleanly", async () => {
    let nextCode = 126;
    const auth = new SystemAuth({
      platform: "linux",
      env: { DISPLAY: ":0" },
      resolveBin: (name) => (name === "pkexec" ? "/usr/bin/pkexec" : name === "true" ? "/usr/bin/true" : null),
      spawnImpl: async (_file, _args, opts) => {
        if (opts.signal?.aborted) return { stdout: "", stderr: "", code: 126, aborted: true };
        return { stdout: "", stderr: "", code: nextCode };
      },
    });

    expect(await auth.authenticate()).toEqual({ ok: false, reason: "system-cancelled" });
    nextCode = 127;
    expect(await auth.authenticate()).toEqual({ ok: false, reason: "system-failed" });

    const abort = new AbortController();
    abort.abort();
    expect(await auth.authenticate({ signal: abort.signal })).toEqual({ ok: false, reason: "system-cancelled" });
  });

  it("falls back to fprintd when pkexec is absent or headless and fingerprints are enrolled", async () => {
    let verifyOut = "Verify result: verify-match (done)\n";
    const auth = new SystemAuth({
      platform: "linux",
      env: {},
      username: "lonefox",
      resolveBin: (name) => (name === "fprintd-verify" || name === "fprintd-list" ? `/usr/bin/${name}` : null),
      execFileImpl: async () => ({ stdout: "Fingerprints for user lonefox:\n - left-index-finger\n", stderr: "", code: 0 }),
      spawnImpl: async (file) => {
        expect(file).toBe("/usr/bin/fprintd-verify");
        return { stdout: verifyOut, stderr: "", code: 0 };
      },
    });

    expect(await auth.probe()).toEqual({ available: true, fingerprint: true, backend: "fprintd", reason: null });
    expect(await auth.authenticate()).toEqual({ ok: true });

    verifyOut = "Verify result: verify-no-match (done)\n";
    expect(await auth.authenticate()).toEqual({ ok: false, reason: "system-failed" });
  });

  it("degrades gracefully when headless without enrolled fingerprints", async () => {
    const auth = new SystemAuth({
      platform: "linux",
      env: {},
      resolveBin: (name) => (name === "pkexec" ? "/usr/bin/pkexec" : name === "true" ? "/usr/bin/true" : null),
    });
    const info = await auth.probe();
    expect(info.available).toBe(false);
    expect(info.backend).toBe("none");
    expect(await auth.authenticate()).toMatchObject({ ok: false, reason: "system-unavailable" });
  });
});
