import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FoldedLines, LogFile, syncthingKind } from "../../src/core/log.js";
import { diagnosticLog, shortenHome } from "../../src/shared/diagnostics.js";

// The 2026-12-07 audit found three quarters of a real log to be Syncthing's warnings about single
// files (2,278 "Failed to sync" lines), each written with six calls to the file system, and all of
// it going into Copy diagnostics with the files' names.

const made: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-log-noise-"));
  made.push(dir);
  return dir;
};

const failed = (file: string) => `WRN Failed to sync (path=${file} error="syncing: no connected device has the required version of this file" log.pkg=model)`;
const hello = (device: string, port: number) => `WRN Failed to exchange Hello messages (device=${device} address=127.0.0.1:${port} error="write tcp 127.0.0.1:22737->127.0.0.1:${port}: write: connection reset by peer" log.pkg=connections)`;

describe("Syncthing's warnings in VibeForge's log", () => {
  it("are of a kind by what went wrong, not by which file or machine", () => {
    expect(syncthingKind(failed("Saved/Logs/a.log"))).toEqual({ kind: "WRN Failed to sync|syncing: no connected device has the required version of this file", label: "WRN Failed to sync" });
    expect(syncthingKind(failed("Intermediate/Build/x.o")).kind).toBe(syncthingKind(failed("Saved/Logs/a.log")).kind);
    expect(syncthingKind(hello("MW4ERAO", 42297)).kind).toBe(syncthingKind(hello("O5ELERQ", 38825)).kind);
    expect(syncthingKind(hello("MW4ERAO", 42297)).label).toBe("WRN Failed to exchange Hello messages");
    // Another reason for the same message is another kind.
    expect(syncthingKind(failed("a").replace("no connected device has the required version of this file", "permission denied")).kind).not.toBe(syncthingKind(failed("a")).kind);
    expect(syncthingKind("WRN Unexpected folder ID in ClusterConfig (folder=abc device=X)").label).toBe("WRN Unexpected folder ID in ClusterConfig");
    expect(syncthingKind("WRN odd=line without brackets").label).toBe("WRN odd=line without brackets");
  });

  it("are written once per kind, then counted, and the count written when ten minutes are up", () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const folded = new FoldedLines((line) => lines.push(line), syncthingKind);
    for (let i = 0; i < 213; i += 1) folded.report(failed(`Intermediate/Build/file-${i}.o`));
    folded.report(hello("MW4ERAO", 42297));
    for (let i = 0; i < 7; i += 1) folded.report(hello("MW4ERAO", 42297));
    expect(lines).toEqual([failed("Intermediate/Build/file-0.o"), hello("MW4ERAO", 42297)]);

    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(lines.slice(2)).toEqual(["WRN Failed to sync: 212 more like it", "WRN Failed to exchange Hello messages: 7 more like it"]);
    // The next of a kind is written in full again; one that came alone leaves no count behind.
    folded.report(failed("Saved/later.log"));
    vi.advanceTimersByTime(10 * 60 * 1000);
    expect(lines.slice(4)).toEqual([failed("Saved/later.log")]);

    // Stopping writes what is held back at once.
    folded.report(failed("a"));
    folded.report(failed("b"));
    folded.flush();
    expect(lines.slice(5)).toEqual([failed("a"), "WRN Failed to sync: 1 more like it"]);
    folded.flush();
    expect(lines).toHaveLength(7);
  });

  it("stay bounded when every line is a kind of its own", () => {
    vi.useFakeTimers();
    const lines: string[] = [];
    const folded = new FoldedLines((line) => lines.push(line), (line) => ({ kind: line, label: line }));
    for (let i = 0; i < 500; i += 1) folded.report(`kind ${i}`);
    for (let i = 0; i < 500; i += 1) folded.report(`kind ${i}`);
    // 200 kinds are remembered (their repeats counted); past that, lines are written as they come.
    expect(lines).toHaveLength(500 + 300);
    folded.flush();
    expect(lines.filter((line) => line.endsWith("1 more like it"))).toHaveLength(200);
  });
});

describe("a line in the log", () => {
  it("costs one write, with the folder and the file looked at only now and then", () => {
    const dir = temp();
    const file = path.join(dir, "logs", "vibeforge.log");
    const log = new LogFile(file);
    log.info("first");
    const calls = { chmod: vi.spyOn(fs, "chmodSync"), mkdir: vi.spyOn(fs, "mkdirSync"), stat: vi.spyOn(fs, "statSync"), exists: vi.spyOn(fs, "existsSync"), append: vi.spyOn(fs, "appendFileSync") };
    for (let i = 0; i < 100; i += 1) log.info(`line ${i}`);
    expect(calls.append).toHaveBeenCalledTimes(100);
    expect(calls.chmod.mock.calls.length + calls.mkdir.mock.calls.length + calls.stat.mock.calls.length + calls.exists.mock.calls.length).toBe(0);
    vi.restoreAllMocks();
    expect(fs.readFileSync(file, "utf8").split("\n").filter(Boolean)).toHaveLength(101);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  });

  it("still rotates at its cap, and finds its way back when the folder is taken away", () => {
    const dir = temp();
    const file = path.join(dir, "logs", "vibeforge.log");
    const log = new LogFile(file, 2000);
    for (let i = 0; i < 100; i += 1) log.info(`line ${String(i).padStart(3, "0")} ${"x".repeat(40)}`);
    expect(fs.statSync(file).size).toBeLessThanOrEqual(2000);
    expect(fs.statSync(`${file}.1`).size).toBeLessThanOrEqual(2000);
    expect(fs.statSync(`${file}.1`).mode & 0o777).toBe(0o600);
    expect(log.tail(3).at(-1)).toMatch(/line 099/);

    // Something else writes to it too (another process): the real size is found at the next look.
    fs.appendFileSync(file, `${"y".repeat(5000)}\n`);
    const realNow = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => realNow + 6000);
    log.info("after the other writer");
    expect(fs.statSync(file).size).toBeLessThan(200);
    vi.restoreAllMocks();

    fs.rmSync(path.dirname(file), { recursive: true, force: true });
    log.info("lost");
    log.info("found again");
    expect(fs.readFileSync(file, "utf8")).toMatch(/found again/);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});

describe("what Copy diagnostics leaves out", () => {
  const home = "/home/lonefox";
  const log = [
    "2026-12-07T01:42:56.110Z INFO  Phone page listening on http://127.0.0.1:4737",
    `2026-12-07T01:43:07.387Z INFO  Terminal 359c63b2 started: claude in ${home}/Projects/Train Sim`,
    `2026-12-07T02:07:37.827Z INFO  Syncthing: ${failed("Intermediate/Build/Linux/x64/UnrealEditor/Development/MegaJamTest/PotatoGun.o")}`,
    `2026-12-07T02:07:38.000Z INFO  Syncthing: ${failed("Saved/Logs/MegaJamTest-backup-2026.12.07.log")}`,
    `2026-12-07T02:07:39.000Z INFO  Syncthing: ${hello("O5ELERQ", 38825)}`,
    "2026-12-07T02:17:38.000Z INFO  Syncthing: WRN Failed to sync: 212 more like it",
    `2026-12-07T02:20:00.000Z WARN  Could not save start snapshot for run x, so it has no undo (${home}/Projects/Train Sim)`,
  ];

  it("writes home as ~ and counts Syncthing's lines about single files instead of carrying them", () => {
    const out = diagnosticLog(log, home);
    expect(out).toEqual([
      log[0],
      "2026-12-07T01:43:07.387Z INFO  Terminal 359c63b2 started: claude in ~/Projects/Train Sim",
      "(2 lines from Syncthing about single files left out)",
      log[4],
      log[5],
      "2026-12-07T02:20:00.000Z WARN  Could not save start snapshot for run x, so it has no undo (~/Projects/Train Sim)",
    ]);
    expect(out.join("\n")).not.toMatch(/lonefox|PotatoGun|MegaJamTest/);
    expect(diagnosticLog([log[2]], home)).toEqual(["(1 line from Syncthing about single files left out)"]);
    expect(diagnosticLog([], home)).toEqual([]);
  });

  it("goes for the whole text Copy diagnostics makes, whatever the privacy switches say", async () => {
    vi.stubGlobal("window", {
      vibeforge: {
        call: vi.fn(async (method: string) => (method === "app.logTail" ? log : null)),
        on: vi.fn(() => () => undefined),
        pathForFile: vi.fn(() => ""),
      },
    });
    const { diagnosticsText } = await import("../../src/ui/components/Help.js");
    const { defaultSettings } = await import("../../src/core/store/config.js");
    const settings = defaultSettings();
    settings.security.secretScrubbing = false;
    settings.security.privacyMode = false;
    const info = { version: "3.25.0", home, appPath: `${home}/.local/share/vibeforge-app/versions/3.25.0`, logFile: `${home}/.local/share/vibeforge/logs/vibeforge.log`, install: "installer" } as never;
    const text = await diagnosticsText(info, [], settings);
    expect(text).toContain("copy at ~/.local/share/vibeforge-app/versions/3.25.0");
    expect(text).toContain("Last 7 log lines (~/.local/share/vibeforge/logs/vibeforge.log):");
    expect(text).toContain("(2 lines from Syncthing about single files left out)");
    expect(text).toContain("claude in ~/Projects/Train Sim");
    expect(text).not.toMatch(/lonefox|PotatoGun|MegaJamTest/);
    vi.unstubAllGlobals();
  });

  it("shortens a home folder it wasn't told about, and other accounts' too", () => {
    expect(shortenHome("copy at /home/ada/.local/share/vibeforge-app/versions/3.25.0", undefined)).toBe("copy at ~/.local/share/vibeforge-app/versions/3.25.0");
    expect(shortenHome("log (/var/home/ada/.local/state/x.log) and /Users/ada/Library", "")).toBe("log (~/.local/state/x.log) and ~/Library");
    expect(shortenHome("in /srv/people/ada/work and /home/bob/x", "/srv/people/ada/")).toBe("in ~/work and ~/x");
    expect(shortenHome("http://127.0.0.1:4737/home and /homework", "/home/ada")).toBe("http://127.0.0.1:4737/home and /homework");
    expect(shortenHome("root is / and that is all", "/")).toBe("root is / and that is all");
  });
});
