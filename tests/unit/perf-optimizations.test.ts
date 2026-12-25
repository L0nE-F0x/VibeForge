import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuditLog } from "../../src/core/audit-log.js";
import { BrowserStore } from "../../src/core/browser-store.js";
import { listDirAsync, readFilePreviewAsync, resolveTerminalFileLinkAsync, resolveTerminalFileLinksAsync } from "../../src/core/files.js";
import { RunIndex } from "../../src/core/store/run-index.js";
import type { RunMeta } from "../../src/core/types.js";
import { UsageScanner } from "../../src/core/usage.js";
import { scrubSecrets } from "../../src/shared/secret-scrub.js";
import { lastReply } from "../../electron/replies.js";
import { SecurityController } from "../../electron/security.js";
import { SystemAuth } from "../../electron/system-auth.js";
import { defaultSettings } from "../../src/core/store/config.js";

const require = createRequire(import.meta.url);
const cjsScrub = require("../../electron/scrollback-file.cjs") as {
  scrubSecrets: (text: string) => string;
};

const dirs: string[] = [];
function tmpDir(prefix = "vf-perf-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeRunMeta(id: string, dataRoot: string, patch: Partial<RunMeta> = {}): RunMeta {
  const dir = path.join(dataRoot, "runs", id);
  fs.mkdirSync(dir, { recursive: true });
  const meta: RunMeta = {
    id,
    origin: "code",
    title: `Run ${id}`,
    agentId: null,
    routineId: null,
    taskId: null,
    chatId: null,
    workspaceId: "ws-1",
    engine: "claude",
    argv: ["claude"],
    cwd: "/tmp",
    prompt: "hello",
    startedAt: "2026-12-26T00:00:00.000Z",
    endedAt: "2026-12-26T00:01:00.000Z",
    status: "exited",
    exitCode: 0,
    signal: null,
    stopRequested: false,
    openedAt: null,
    notifiedAt: null,
    dir,
    error: null,
    changes: null,
    gitStart: null,
    continuedFrom: null,
    result: null,
    cutOff: null,
    ...patch,
  };
  fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify(meta));
  return meta;
}

describe("secret scrubber fast paths & TS/CJS parity", () => {
  it("preserves clean ANSI text via the fast path with byte-for-byte parity", () => {
    const clean = "\x1b[32mPASS\x1b[0m src/core/usage.ts \x1b[2m(42 ms)\x1b[0m\n".repeat(40);
    expect(scrubSecrets(clean)).toBe(clean);
    expect(cjsScrub.scrubSecrets(clean)).toBe(clean);
  });

  it("scrubs ANSI-split secrets and multi-redaction spans separated by >64 chars identically in TS and CJS", () => {
    const secretA = `sk-ant-api03-${"A".repeat(40)}`;
    const secretB = `ghp_${"B".repeat(36)}`;
    const gap = "x".repeat(90);
    const ansiSplit = `\x1b[33mfirst=\x1b[0m${secretA.slice(0, 10)}\x1b[31m${secretA.slice(10)}\x1b[0m ${gap} \x1b[36m${secretB.slice(0, 8)}\x1b[0m${secretB.slice(8)} tail`;
    const tsOut = scrubSecrets(ansiSplit);
    const cjsOut = cjsScrub.scrubSecrets(ansiSplit);
    expect(tsOut).toBe(cjsOut);
    expect(tsOut).not.toContain("AAAA");
    expect(tsOut).not.toContain("BBBB");
    expect(tsOut).toContain("[REDACTED]");
    expect(tsOut).toContain(gap);
  });
});

describe("opencode SQLite reply query filtering", () => {
  it("fetches only parts belonging to matching sessions' messages without parsing unrelated session_part rows", async () => {
    const home = tmpDir("vf-oc-");
    vi.stubEnv("XDG_DATA_HOME", path.join(home, ".local", "share"));
    const dbFile = path.join(home, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const db = new DatabaseSync(dbFile);
    db.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER);");
    db.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);");
    db.exec("CREATE TABLE session_part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);");
    const now = Date.now();
    const targetCwd = "/tmp/my-project";
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("ses-other", "/tmp/unrelated", now);
    db.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("ses-target", targetCwd, now);
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("msg-other", "ses-other", "assistant", now, JSON.stringify({ role: "assistant" }));
    // Malformed JSON on unrelated historical rows: filtered out in SQL before ever reaching JS.
    const insPart = db.prepare("INSERT INTO session_part VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 50; i += 1) insPart.run(`p-other-${i}`, "msg-other", now - i, "{not valid json!!!");
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("msg-user", "ses-target", "user", now - 10, JSON.stringify({ role: "user" }));
    insPart.run("p-user", "msg-user", now - 10, JSON.stringify({ type: "text", text: "status check" }));
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run("msg-asst", "ses-target", "assistant", now, JSON.stringify({ role: "assistant", time: { completed: now + 1 } }));
    insPart.run("p-asst", "msg-asst", now, JSON.stringify({ type: "text", text: "All green!" }));
    db.close();

    const reply = await lastReply({ kind: "opencode", home, cwd: targetCwd, since: now - 5000, words: "status check" });
    expect(reply).toBe("All green!");
  });
});

describe("RunIndex batched lookups, countRuns, and cutOffRuns", () => {
  it("batches getRunsByIds (including empty and >400 id chunks), counts runs, and filters cutOff runs", () => {
    const dataRoot = tmpDir("vf-runidx-");
    const index = new RunIndex(dataRoot);
    expect(index.getRunsByIds([]).size).toBe(0);
    expect(index.countRuns()).toBe(0);
    expect(index.cutOffRuns()).toEqual([]);

    const r1 = makeRunMeta("run-1", dataRoot, { cutOff: "quit" });
    const r2 = makeRunMeta("run-2", dataRoot, { cutOff: null });
    const r3 = makeRunMeta("run-3", dataRoot, { cutOff: "crash" });
    index.saveRun(r1);
    index.saveRun(r2);
    index.saveRun(r3);

    expect(index.countRuns()).toBe(3);
    expect(index.cutOffRuns().map((r) => r.id).sort()).toEqual(["run-1", "run-3"]);
    const fetched = index.getRunsByIds(["run-1", "run-3", "run-1", "missing-id"]);
    expect([...fetched.keys()].sort()).toEqual(["run-1", "run-3"]);

    // Exercise chunking above 400 IDs.
    const manyIds = Array.from({ length: 420 }, (_, i) => `missing-${i}`);
    manyIds.push("run-2");
    expect([...index.getRunsByIds(manyIds).keys()]).toEqual(["run-2"]);
    index.close();
  });
});

describe("async file IPC helpers", () => {
  it("lists directories asynchronously with symlinks and skips hidden/noisy entries", async () => {
    const root = tmpDir("vf-files-");
    fs.mkdirSync(path.join(root, "src"));
    fs.mkdirSync(path.join(root, ".git"));
    fs.mkdirSync(path.join(root, "node_modules"));
    fs.writeFileSync(path.join(root, "README.md"), "# Hi\n");
    fs.symlinkSync(path.join(root, "src"), path.join(root, "src-link"));
    fs.symlinkSync(path.join(root, "does-not-exist"), path.join(root, "dangling"));

    const nodes = await listDirAsync(root);
    expect(nodes.map((n) => `${n.kind}:${n.name}`)).toEqual(["dir:src", "dir:src-link", "dir:node_modules", "link:dangling", "file:README.md"]);
    expect(nodes.find((n) => n.name === "node_modules")?.quiet).toBe(true);
    expect(await listDirAsync(path.join(root, "missing-dir"))).toEqual([]);
  });

  it("resolves links concurrently, enforces Protected Paths across symlinks, and previews text/image files", async () => {
    const root = tmpDir("vf-links-");
    const secretDir = path.join(root, "secrets");
    fs.mkdirSync(secretDir);
    const secretFile = path.join(secretDir, "token.txt");
    fs.writeFileSync(secretFile, "super-secret");
    fs.symlinkSync(secretFile, path.join(root, "innocent.txt"));
    fs.writeFileSync(path.join(root, "note.md"), "# Heading\n" + "a".repeat(270_000));
    fs.writeFileSync(path.join(root, "pixel.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    for (let i = 0; i < 20; i += 1) fs.writeFileSync(path.join(root, `f${i}.ts`), `export const n = ${i};\n`);

    const protectedPatterns = [path.join(root, "secrets", "**")];
    const singleBlocked = await resolveTerminalFileLinkAsync("innocent.txt", root, protectedPatterns, root);
    expect(singleBlocked).toMatchObject({ exists: true, blocked: true });
    expect(await resolveTerminalFileLinkAsync("", root)).toBeNull();

    const candidates = [...Array.from({ length: 20 }, (_, i) => `f${i}.ts`), "innocent.txt", "missing.ts"];
    const resolved = await resolveTerminalFileLinksAsync(candidates, root, protectedPatterns, root);
    expect(resolved).toHaveLength(21);
    expect(resolved.find((item) => item.raw === "innocent.txt")?.blocked).toBe(true);

    const mdPreview = await readFilePreviewAsync(path.join(root, "note.md"), protectedPatterns, root);
    expect(mdPreview.kind).toBe("markdown");
    expect(mdPreview.truncated).toBe(true);

    const imgPreview = await readFilePreviewAsync(path.join(root, "pixel.png"), protectedPatterns, root);
    expect(imgPreview.kind).toBe("image");
    expect(imgPreview.bytes).toBeInstanceOf(Uint8Array);

    const blockedPreview = await readFilePreviewAsync(path.join(root, "innocent.txt"), protectedPatterns, root);
    expect(blockedPreview).toMatchObject({ kind: "other", blocked: true, size: 0 });
    const dirPreview = await readFilePreviewAsync(root, protectedPatterns, root);
    expect(dirPreview).toMatchObject({ kind: "dir", size: 0 });
    await expect(readFilePreviewAsync("relative/path.txt")).rejects.toThrow(/Invalid file path/);
    await expect(readFilePreviewAsync(path.join(root, "nope.txt"))).rejects.toThrow(/could not be found/);
  });
});

describe("AuditLog count caching and rotation", () => {
  it("caches count() across unchanged stats, detects external writes, and rotates on maxLines and maxBytes", () => {
    const dir = tmpDir("vf-audit-");
    const file = path.join(dir, "audit.jsonl");
    const log = new AuditLog(file, { maxLines: 12, keepLines: 6, maxBytes: 4_096 });
    expect(log.count()).toBe(0);
    for (let i = 0; i < 8; i += 1) {
      log.append({ category: "policy", action: `a${i}`, outcome: "ok", summary: `entry ${i}` });
    }
    const statSpy = vi.spyOn(fs, "readFileSync");
    expect(log.count()).toBe(8);
    expect(log.count()).toBe(8);
    // Count served from cached stamp without reading file bytes.
    expect(statSpy).not.toHaveBeenCalled();
    statSpy.mockRestore();

    // External modification invalidates the cached count.
    fs.appendFileSync(file, `${JSON.stringify({ id: "ext", at: new Date().toISOString(), category: "policy", action: "ext", outcome: "ok", summary: "ext" })}\n`);
    expect(log.count()).toBe(9);

    // Exceed maxLines -> rotates down to keepLines (6).
    for (let i = 0; i < 5; i += 1) {
      log.append({ category: "policy", action: `r${i}`, outcome: "ok", summary: `rotate ${i}` });
    }
    expect(log.count()).toBeLessThanOrEqual(12);
    expect(log.count()).toBeGreaterThanOrEqual(6);

    // Exceed maxBytes -> rotates by byte budget.
    const bigLog = new AuditLog(path.join(dir, "big.jsonl"), { maxBytes: 4_096, maxLines: 500, keepLines: 5 });
    for (let i = 0; i < 25; i += 1) {
      bigLog.append({ category: "policy", action: "big", outcome: "ok", summary: "x".repeat(250) });
    }
    expect(fs.statSync(bigLog.file).size).toBeLessThanOrEqual(4_096);
  });
});

describe("BrowserStore WeakMap scrub memoization", () => {
  it("reuses scrubbed entries across saves and re-scrubs when an entry is mutated", () => {
    const dataRoot = tmpDir("vf-bstore-");
    const store = new BrowserStore(dataRoot, { scrubSecrets: () => true });
    const entry = {
      id: "h1",
      url: "https://example.com/?token=ghp_123456789012345678901234567890123456",
      title: "Page",
      visitedAt: "2026-12-26T00:00:00.000Z",
      visits: 1,
    };
    const bookmark = {
      id: "b1",
      url: "https://example.com/safe",
      title: "Safe",
      addedAt: "2026-12-26T00:00:00.000Z",
    };
    store.save({ tabs: [], activeTabId: null, bookmarks: [bookmark], history: [entry], zooms: {} });
    // Second save hits memo cache cleanly.
    store.save({ tabs: [], activeTabId: null, bookmarks: [bookmark], history: [entry], zooms: {} });
    let loaded = store.load();
    expect(loaded.history[0].url).toContain("[REDACTED]");
    expect(loaded.bookmarks[0].title).toBe("Safe");

    // Mutate title in place to contain a secret: memoization detects field mismatch and re-scrubs.
    bookmark.title = `Leak sk-ant-api03-${"Z".repeat(40)}`;
    store.save({ tabs: [], activeTabId: null, bookmarks: [bookmark], history: [entry], zooms: {} });
    loaded = store.load();
    expect(loaded.bookmarks[0].title).toContain("[REDACTED]");
    expect(loaded.bookmarks[0].title).not.toContain("ZZZZ");
  });
});

describe("UsageScanner incremental SQLite cursors & truncation reset", () => {
  it("incrementally scans new agy and opencode rows and resets on DB truncation", async () => {
    const varint = (value: number): number[] => {
      const out: number[] = [];
      let v = value;
      while (v >= 0x80) {
        out.push((v & 0x7f) | 0x80);
        v = Math.floor(v / 128);
      }
      out.push(v);
      return out;
    };
    const fieldVarint = (field: number, value: number) => [...varint(field * 8), ...varint(value)];
    const fieldBytes = (field: number, bytes: number[] | Buffer) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes];
    const fieldStr = (field: number, text: string) => fieldBytes(field, Buffer.from(text, "utf8"));

    const NOW = new Date(2026, 8, 26, 21, 0, 0);
    const iso = new Date(2026, 8, 26, 12, 0, 0).toISOString();
    const stepSec = Math.floor(Date.parse(iso) / 1000);
    const home = tmpDir("vf-usage-inc-");

    // 1) agyDb incremental insert + truncation reset
    const agyFile = path.join(home, ".gemini", "antigravity-cli", "conversations", "inc.db");
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    const makeGen = (msgId: string, input: number, stepIdx: number) => {
      const usageStats = [...fieldVarint(2, input), ...fieldVarint(3, 50), ...fieldStr(7, msgId)];
      const chatMeta = [...fieldBytes(4, usageStats), ...fieldStr(19, "gemini-4"), ...fieldBytes(20, [...fieldStr(1, "last_step_index"), ...fieldStr(2, String(stepIdx))])];
      return Buffer.from(fieldBytes(1, chatMeta));
    };
    const agyDbConn = new DatabaseSync(agyFile);
    agyDbConn.exec("CREATE TABLE steps (idx INTEGER PRIMARY KEY, type TEXT, data BLOB, metadata BLOB);");
    agyDbConn.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, step_indices TEXT, data BLOB);");
    const stepMeta = (msgId: string) => Buffer.from([...fieldBytes(1, fieldVarint(1, stepSec)), ...fieldBytes(9, fieldStr(7, msgId))]);
    agyDbConn.prepare("INSERT INTO steps (idx, type, metadata) VALUES (?, ?, ?)").run(1, "PLANNER_RESPONSE", stepMeta("m1"));
    agyDbConn.prepare("INSERT INTO gen_metadata (idx, step_indices, data) VALUES (?, ?, ?)").run(1, "[1]", makeGen("m1", 100, 1));

    // 2) opencodeDb incomplete streaming message followed by completion
    const ocFile = path.join(home, ".local", "share", "opencode", "opencode.db");
    fs.mkdirSync(path.dirname(ocFile), { recursive: true });
    const ocDbConn = new DatabaseSync(ocFile);
    ocDbConn.exec("CREATE TABLE session_v2 (id TEXT PRIMARY KEY, fork_session_id TEXT, time_created INTEGER NOT NULL);");
    ocDbConn.exec("CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, time_created INTEGER NOT NULL, data TEXT NOT NULL);");
    ocDbConn.prepare("INSERT INTO session_v2 VALUES (?, ?, ?)").run("s1", null, Date.parse(iso));
    ocDbConn.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)").run(
      "oc-1",
      "s1",
      "assistant",
      Date.parse(iso),
      JSON.stringify({ model: { id: "claude-sonnet-5" }, tokens: { input: 0, output: 0 } }),
    );

    const scanner = new UsageScanner(home, { now: () => NOW, env: {} });
    const first = await scanner.scan();
    expect(first.sources.find((s) => s.id === "agy")?.periods.today.tokens.total).toBe(150);
    expect(first.sources.find((s) => s.id === "opencode")).toBeUndefined();

    // Insert a second agy row and complete the streaming opencode message.
    agyDbConn.prepare("INSERT INTO steps (idx, type, metadata) VALUES (?, ?, ?)").run(2, "PLANNER_RESPONSE", stepMeta("m2"));
    agyDbConn.prepare("INSERT INTO gen_metadata (idx, step_indices, data) VALUES (?, ?, ?)").run(2, "[2]", makeGen("m2", 200, 2));
    ocDbConn.prepare("UPDATE session_message SET data = ? WHERE id = ?").run(
      JSON.stringify({ model: { id: "claude-sonnet-5" }, tokens: { input: 300, output: 40 } }),
      "oc-1",
    );
    const future = Date.now() / 1000 + 10;
    fs.utimesSync(agyFile, future, future);
    fs.utimesSync(ocFile, future, future);

    const second = await scanner.scan();
    expect(second.sources.find((s) => s.id === "agy")?.periods.today.tokens.total).toBe(400);
    expect(second.sources.find((s) => s.id === "opencode")?.periods.today.tokens.total).toBe(340);

    // Truncate agy rows (max idx drops below lastStepIdx) while keeping file size >= previous via padding.
    agyDbConn.exec("DELETE FROM steps; DELETE FROM gen_metadata;");
    agyDbConn.prepare("INSERT INTO steps (idx, type, metadata) VALUES (?, ?, ?)").run(0, "PLANNER_RESPONSE", stepMeta("m-reset"));
    agyDbConn.prepare("INSERT INTO gen_metadata (idx, step_indices, data) VALUES (?, ?, ?)").run(0, "[0]", makeGen("m-reset", 500, 0));
    fs.utimesSync(agyFile, future + 20, future + 20);
    const third = await scanner.scan();
    expect(third.sources.find((s) => s.id === "agy")?.periods.today.tokens.total).toBe(550);

    agyDbConn.close();
    ocDbConn.close();
  });
});

describe("SystemAuth probe coalescing & deferred startup probe", () => {
  it("coalesces concurrent SystemAuth.probe() calls into one subprocess execution", async () => {
    let calls = 0;
    const auth = new SystemAuth({
      platform: "linux",
      env: { DISPLAY: ":0" },
      username: "alice",
      resolveBin: (bin) => `/usr/bin/${bin}`,
      execFileImpl: async () => {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { stdout: "Fingerprints for user alice:\n - right-index-finger\n", stderr: "", code: 0 };
      },
    });
    const [a, b, c] = await Promise.all([auth.probe(), auth.probe(), auth.probe()]);
    expect(calls).toBe(1);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(a.fingerprint).toBe(true);
  });

  it("defers systemAuth.probe() during SecurityController.initialize when deferSystemAuthProbe is true and lock is off", async () => {
    const root = tmpDir("vf-sec-defer-");
    let releaseProbe!: () => void;
    const probeWait = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const systemAuth = new SystemAuth({
      platform: "linux",
      env: { DISPLAY: ":0" },
      username: "alice",
      resolveBin: (bin) => `/usr/bin/${bin}`,
      execFileImpl: async () => {
        await probeWait;
        return { stdout: "", stderr: "", code: 1 };
      },
    });
    const settings = defaultSettings();
    const sec = new SecurityController({
      configRoot: root,
      dataRoot: root,
      getSettings: () => settings,
      saveSettings: () => settings,
      systemAuth,
    });
    const state = await sec.initialize({ deferSystemAuthProbe: true });
    expect(state.locked).toBe(false);
    releaseProbe();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(systemAuth.snapshot().backend).toBe("polkit");
  });
});
