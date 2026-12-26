import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gitActivity } from "../../src/core/activity.js";
import { AuditLog } from "../../src/core/audit-log.js";
import { BrowserStore } from "../../src/core/browser-store.js";
import { listDirAsync, readFilePreviewAsync, resolveTerminalFileLinkAsync, resolveTerminalFileLinksAsync } from "../../src/core/files.js";
import { applyUndoRestore, previewRunRestore, restoreRunFiles, takeEndSnapshot, takeStartSnapshot } from "../../src/core/snapshots.js";
import { listThreadSummaries, readVibyMemory, saveThreadSnapshot, writeVibyMemory, type ThreadSummaryCache } from "../../src/core/service/orchestrator-threads.js";
import { readRecords, writeRecords } from "../../src/core/service/records.js";
import { Library } from "../../src/core/store/library.js";
import { ReadCache } from "../../src/core/store/read-cache.js";
import { RunIndex } from "../../src/core/store/run-index.js";
import { TeamService } from "../../src/core/team-service.js";
import type { RunMeta } from "../../src/core/types.js";
import { UsageScanner } from "../../src/core/usage.js";
import { summarizeFolderGit, type GitDiscoveryBatch } from "../../src/core/vcs.js";
import { scrubSecrets } from "../../src/shared/secret-scrub.js";
import { configTopics } from "../../electron/config-watch.js";
import { lastReply } from "../../electron/replies.js";
import { SecurityController } from "../../electron/security.js";
import { SystemAuth } from "../../electron/system-auth.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { onResetQueryCache, resetQueryCache } from "../../src/ui/api.js";
import { maskedTranscriptEnd, transcriptEnd } from "../../src/ui/components/RunDetail.js";
import { maskSecrets } from "../../src/ui/privacy.js";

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

describe("maskedTranscriptEnd boundary-leak regression coverage", () => {
  it("matches full-buffer transcriptEnd with >6KB trailing whitespace (mask on and off)", () => {
    const body = Array.from({ length: 40 }, (_, i) => `step ${i}: completed cleanly`).join("\n");
    const transcript = `${"prefix line\n".repeat(1200)}${body}\n${" \t\n".repeat(3000)}`;
    expect(maskedTranscriptEnd(transcript, false)).toBe(transcriptEnd(transcript));
    expect(maskedTranscriptEnd(transcript, true)).toBe(transcriptEnd(maskSecrets(transcript)));
  });

  it("never leaks multi-line closed or unclosed PEM private keys straddling slice boundaries", () => {
    const keyBodyLines = Array.from({ length: 240 }, (_, i) => `MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQ${String(i).padStart(14, "0")}`).join("\n");
    const closedPem = `-----BEGIN RSA PRIVATE KEY-----\n${keyBodyLines}\n-----END RSA PRIVATE KEY-----\nafter pem line`;
    const transcriptClosed = `${"noise log line\n".repeat(1000)}${closedPem}`;
    const maskedClosed = maskedTranscriptEnd(transcriptClosed, true);
    expect(maskedClosed).toBe(transcriptEnd(maskSecrets(transcriptClosed)));
    expect(maskedClosed).not.toContain("MIIEvgIBADANBgkqhkiG9w0");
    expect(maskedClosed).toContain("after pem line");

    const unclosedPem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${Array.from({ length: 180 }, (_, i) => `b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAA${String(i).padStart(14, "0")}`).join("\n")}`;
    const transcriptUnclosed = `${"noise log line\n".repeat(1000)}${unclosedPem}`;
    const maskedUnclosed = maskedTranscriptEnd(transcriptUnclosed, true);
    expect(maskedUnclosed).toBe(transcriptEnd(maskSecrets(transcriptUnclosed)));
    expect(maskedUnclosed).not.toContain("b3BlbnNzaC1rZXktdjE");
  });

  it("never splits long single-line tokens, paths, IPs, or Tailscale hosts across the slice boundary", () => {
    const padding = "x".repeat(6000);
    const secretLine = `Authorization: Bearer ${"AbCdEf0123456789".repeat(30)} sk-ant-api03-${"ZxYwVu9876543210".repeat(4)} /home/alice/secret-repo 192.168.1.42 devbox.my-tailnet.ts.net ${padding}`;
    const transcript = `${"ordinary line\n".repeat(3000)}${secretLine}\nfinal ok line`;
    const actual = maskedTranscriptEnd(transcript, true);
    const expected = transcriptEnd(maskSecrets(transcript));
    expect(actual).toBe(expected);
    expect(actual).not.toContain("AbCdEf0123456789");
    expect(actual).not.toContain("sk-ant-api03-");
    expect(actual).not.toContain("/home/alice/");
    expect(actual).not.toContain("192.168.1.42");
    expect(actual).not.toContain("devbox.my-tailnet.ts.net");
  });

  it("expands the slice window when collapsed secrets shrink masked output below 4000 chars", () => {
    const earlier = Array.from({ length: 12 }, (_, i) => `earlier visible line ${i}`).join("\n");
    const bigPem = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(64).concat("\n").repeat(60)}-----END PRIVATE KEY-----`;
    const tenPems = Array.from({ length: 10 }, () => bigPem).join("\n");
    const transcript = `${"very old line\n".repeat(500)}${earlier}\n${tenPems}\ndone`;
    const actual = maskedTranscriptEnd(transcript, true);
    const expected = transcriptEnd(maskSecrets(transcript));
    expect(actual).toBe(expected);
    expect(actual).toContain("earlier visible line 11");
  });
});

describe("Library per-file unreadable cache invalidation", () => {
  it("detects in-place subfolder edits, corruption, recovery, and permission changes immediately", () => {
    const root = tmpDir("vf-lib-cache-");
    const lib = new Library(root, new ReadCache(), root);
    const settled = Date.now() / 1000 - 30;

    lib.writeAgent({
      id: "ada",
      name: "Ada",
      engine: "claude",
      brief: "ship fast",
      memoryFile: "memory.md",
      places: [],
      skills: [],
      allowRoutines: true,
      goodAt: "",
      tier: "",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    lib.writeTask({
      id: "t1",
      title: "Task One",
      body: "do it",
      status: "todo",
      agentId: "ada",
      workspaceId: null,
      runIds: [],
      isolated: false,
      copy: null,
      shareCheckout: false,
      sourceRunId: null,
      askedBy: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });

    const agentFile = path.join(root, "agents", "ada", "agent.yaml");
    const taskFile = path.join(root, "tasks", "t1.yaml");
    const agentsDir = path.join(root, "agents");
    const tasksDir = path.join(root, "tasks");
    fs.utimesSync(agentFile, settled, settled);
    fs.utimesSync(taskFile, settled, settled);
    fs.utimesSync(agentsDir, settled, settled);
    fs.utimesSync(tasksDir, settled, settled);

    expect(lib.unreadableItems()).toEqual([]);

    // Corrupt agents/ada/agent.yaml in-place without changing agents/ dir mtime.
    const validAgentYaml = fs.readFileSync(agentFile, "utf8");
    fs.writeFileSync(agentFile, "name: [unterminated\n", "utf8");
    fs.utimesSync(agentFile, settled + 1, settled + 1);
    fs.utimesSync(agentsDir, settled, settled);
    expect(lib.unreadableItems().map((item) => item.id)).toEqual(["ada"]);
    // Calling again hits the settled per-file unreadable cache.
    expect(lib.unreadableItems().map((item) => item.id)).toEqual(["ada"]);

    // Recover in-place without changing agents/ dir mtime.
    fs.writeFileSync(agentFile, validAgentYaml, "utf8");
    fs.utimesSync(agentFile, settled + 2, settled + 2);
    fs.utimesSync(agentsDir, settled, settled);
    expect(lib.unreadableItems()).toEqual([]);

    // In-place corruption & chmod on tasks/t1.yaml without touching tasks/ dir mtime.
    const validTaskYaml = fs.readFileSync(taskFile, "utf8");
    fs.writeFileSync(taskFile, "title: [bad\n", "utf8");
    fs.utimesSync(taskFile, settled + 3, settled + 3);
    fs.utimesSync(tasksDir, settled, settled);
    expect(lib.unreadableItems().map((item) => item.id)).toEqual(["t1"]);

    fs.writeFileSync(taskFile, validTaskYaml, "utf8");
    fs.utimesSync(taskFile, settled + 4, settled + 4);
    fs.utimesSync(tasksDir, settled, settled);
    expect(lib.unreadableItems()).toEqual([]);

    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      fs.chmodSync(taskFile, 0o000);
      try {
        expect(lib.unreadableItems().map((item) => item.id)).toEqual(["t1"]);
      } finally {
        fs.chmodSync(taskFile, 0o600);
      }
      expect(lib.unreadableItems()).toEqual([]);
    }
  });
});

describe("UsageScanner SQLite streaming updates & deletions without file shrink", () => {
  it("counts streaming OpenCode token growth on an existing message ID and resets on SQLite row deletion", async () => {
    const home = tmpDir("vf-usage-stream-");
    const ocDir = path.join(home, ".local/share/opencode");
    fs.mkdirSync(ocDir, { recursive: true });
    const now = Date.now();
    const ocFile = path.join(ocDir, "opencode.db");
    const ocDbConn = new DatabaseSync(ocFile);
    ocDbConn.exec(`
      CREATE TABLE session_v2 (id TEXT PRIMARY KEY, time_created INTEGER, fork_session_id TEXT);
      CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, time_created INTEGER, data TEXT);
    `);
    ocDbConn.prepare("INSERT INTO session_v2 VALUES ('s1', ?, NULL)").run(now - 5000);
    // Streaming message initially written with prompt tokens only (output: 0).
    ocDbConn
      .prepare("INSERT INTO session_message VALUES (?, 's1', 'assistant', ?, ?)")
      .run("m-stream", now - 2000, JSON.stringify({ model: { id: "claude-sonnet" }, tokens: { input: 500, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));

    const scanner = new UsageScanner(home, { env: { XDG_DATA_HOME: path.join(home, ".local/share") } });
    const first = await scanner.scan();
    expect(first.sources.find((s) => s.id === "opencode")?.periods.today.tokens).toEqual({ total: 500, cached: 0, output: 0 });

    // Same message ID finishes streaming with +300 output tokens and +100 cache read.
    ocDbConn
      .prepare("UPDATE session_message SET data = ? WHERE id = 'm-stream'")
      .run(JSON.stringify({ model: { id: "claude-sonnet" }, tokens: { input: 500, output: 300, reasoning: 0, cache: { read: 100, write: 0 } } }));
    const future = Date.now() / 1000 + 10;
    fs.utimesSync(ocFile, future, future);

    const second = await scanner.scan();
    expect(second.sources.find((s) => s.id === "opencode")?.periods.today.tokens).toEqual({ total: 900, cached: 100, output: 300 });

    // Insert 20 rows, scan, then delete them and insert one fresh row without VACUUM (SQLite keeps file size >= previous).
    for (let i = 0; i < 20; i += 1) {
      ocDbConn
        .prepare("INSERT INTO session_message VALUES (?, 's1', 'assistant', ?, ?)")
        .run(`m-pad-${i}`, now - 1500 + i, JSON.stringify({ model: { id: "claude-sonnet" }, tokens: { input: 10, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }));
    }
    fs.utimesSync(ocFile, future + 5, future + 5);
    const third = await scanner.scan();
    expect(third.sources.find((s) => s.id === "opencode")?.periods.today.tokens.total).toBe(1100);

    const sizeBeforeDelete = fs.statSync(ocFile).size;
    ocDbConn.exec("DELETE FROM session_message");
    ocDbConn
      .prepare("INSERT INTO session_message VALUES (?, 's1', 'assistant', ?, ?)")
      .run("m-after-del", now - 100, JSON.stringify({ model: { id: "claude-sonnet" }, tokens: { input: 1500, output: 200, reasoning: 0, cache: { read: 0, write: 0 } } }));
    expect(fs.statSync(ocFile).size).toBeGreaterThanOrEqual(sizeBeforeDelete);
    fs.utimesSync(ocFile, future + 15, future + 15);

    const fourth = await scanner.scan();
    expect(fourth.sources.find((s) => s.id === "opencode")?.periods.today.tokens.total).toBe(1700);
    ocDbConn.close();
  });
});

describe("Freshness topics & stat-cached records/memory/reset hooks", () => {
  it("maps viby-proactive.json to proactive + orchestrator topics and fires onResetQueryCache hooks", () => {
    expect(configTopics("viby-proactive.json")).toEqual(["proactive", "orchestrator"]);
    let clears = 0;
    const unsub = onResetQueryCache(() => {
      clears += 1;
    });
    resetQueryCache();
    expect(clears).toBe(1);
    unsub();
    resetQueryCache();
    expect(clears).toBe(1);
  });

  it("caches settled readRecords and readVibyMemory without leaking mutations or stale writes", () => {
    const root = tmpDir("vf-records-cache-");
    const file = path.join(root, "items.json");
    const isItem = (v: unknown): v is { id: string; label: string } =>
      Boolean(v && typeof v === "object" && typeof (v as { id?: unknown }).id === "string" && typeof (v as { label?: unknown }).label === "string");
    writeRecords(file, [{ id: "1", label: "first" }], isItem);
    const settled = Date.now() / 1000 - 30;
    fs.utimesSync(file, settled, settled);

    const a = readRecords(file, isItem);
    expect(a).toEqual([{ id: "1", label: "first" }]);
    a[0].label = "mutated";
    // Cache hit returns a fresh clone.
    expect(readRecords(file, isItem)).toEqual([{ id: "1", label: "first" }]);

    // writeRecords invalidates immediately.
    writeRecords(file, [{ id: "1", label: "updated" }], isItem);
    expect(readRecords(file, isItem)).toEqual([{ id: "1", label: "updated" }]);

    // viby.md settled cache invalidates on writeVibyMemory and external edits.
    writeVibyMemory(root, "remember alpha");
    const memFile = path.join(root, "viby.md");
    fs.utimesSync(memFile, settled, settled);
    expect(readVibyMemory(root)).toBe("remember alpha");
    expect(readVibyMemory(root)).toBe("remember alpha");
    writeVibyMemory(root, "remember beta");
    expect(readVibyMemory(root)).toBe("remember beta");

    // Thread summaries cache refreshes when thread JSON changes.
    const threadsDir = path.join(root, "threads");
    const conv = {
      id: "th-1",
      title: "Initial",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      sessionId: "s-1",
      engineId: "claude",
      begun: true,
      turns: [{ id: "t1", at: "2026-01-01T00:00:00.000Z", from: "you" as const, text: "hello" }],
    };
    saveThreadSnapshot(threadsDir, conv);
    const cache: ThreadSummaryCache = new Map();
    const emptyActive = { ...conv, id: "other", turns: [] };
    expect(listThreadSummaries(threadsDir, emptyActive, cache)[0]?.title).toBe("Initial");
    saveThreadSnapshot(threadsDir, { ...conv, title: "Renamed" });
    expect(listThreadSummaries(threadsDir, emptyActive, cache)[0]?.title).toBe("Renamed");
  });
});

describe("Pass 3 optimizations: batched snapshots, overlappingRuns & ChatDesk batching", () => {
  it("restores and undoes 40+ modified/added/deleted/executable/symlink files via parallel diskState and git cat-file --batch", async () => {
    const root = tmpDir("vf-snap-batch-");
    const repo = path.join(root, "repo");
    const dataRoot = path.join(root, "data");
    const runDir = path.join(dataRoot, "runs", "run-batch-1");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });

    const git = (args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
        env: { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" },
      });
    git(["init"]);
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(repo, `file-${String(i).padStart(2, "0")}.txt`), `original content ${i}\n`);
    }
    fs.writeFileSync(path.join(repo, "tool.sh"), "#!/bin/sh\necho orig\n", { mode: 0o755 });
    fs.writeFileSync(path.join(repo, "removed.txt"), "will be removed\n");
    fs.symlinkSync("file-00.txt", path.join(repo, "link.txt"));
    git(["add", "-A"]);
    git(["commit", "-m", "init"]);

    const startSnap = await takeStartSnapshot({ runId: "run-batch-1", runDir, cwd: repo, dataRoot });
    expect(startSnap).not.toBeNull();

    // Mutate all 40 files + executable + symlink, remove removed.txt, add added.txt.
    for (let i = 0; i < 40; i += 1) {
      fs.writeFileSync(path.join(repo, `file-${String(i).padStart(2, "0")}.txt`), `modified content ${i}\n`);
    }
    fs.writeFileSync(path.join(repo, "tool.sh"), "#!/bin/sh\necho mod\n", { mode: 0o755 });
    fs.rmSync(path.join(repo, "removed.txt"));
    fs.rmSync(path.join(repo, "link.txt"));
    fs.symlinkSync("file-01.txt", path.join(repo, "link.txt"));
    fs.writeFileSync(path.join(repo, "added.txt"), "new file\n");

    const endSnap = await takeEndSnapshot({ runId: "run-batch-1", runDir, cwd: repo, dataRoot });
    expect(endSnap?.endTree).toBeTruthy();

    const run: RunMeta = {
      id: "run-batch-1",
      origin: "code",
      title: "Batch test",
      agentId: null,
      routineId: null,
      taskId: null,
      chatId: null,
      workspaceId: null,
      engine: "claude",
      argv: ["claude"],
      cwd: repo,
      prompt: "",
      startedAt: "2026-12-26T08:00:00.000Z",
      endedAt: "2026-12-26T08:01:00.000Z",
      status: "exited",
      exitCode: 0,
      signal: null,
      stopRequested: false,
      openedAt: null,
      notifiedAt: null,
      dir: runDir,
      error: null,
      changes: null,
      gitStart: null,
      continuedFrom: null,
    };

    const preview = await previewRunRestore(run, dataRoot, []);
    expect(preview.restorable).toHaveLength(44);
    expect(preview.leftAlone).toEqual([]);

    const { result, undoData } = await restoreRunFiles(
      run,
      dataRoot,
      preview.restorable.map(({ path: p, expect: ex }) => ({ path: p, expect: ex })),
      [],
    );
    expect(result.restored).toHaveLength(44);
    expect(result.deleted).toEqual(["added.txt"]);
    expect(fs.existsSync(path.join(repo, "added.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(repo, "file-39.txt"), "utf8")).toBe("original content 39\n");
    expect(fs.readFileSync(path.join(repo, "removed.txt"), "utf8")).toBe("will be removed\n");
    expect(fs.statSync(path.join(repo, "tool.sh")).mode & 0o100).toBe(0o100);
    expect(fs.readlinkSync(path.join(repo, "link.txt"))).toBe("file-00.txt");

    expect(undoData).not.toBeNull();
    const undone = await applyUndoRestore(undoData!);
    expect(undone.reverted).toHaveLength(44);
    expect(undone.leftAlone).toEqual([]);
    expect(fs.readFileSync(path.join(repo, "file-39.txt"), "utf8")).toBe("modified content 39\n");
    expect(fs.readFileSync(path.join(repo, "added.txt"), "utf8")).toBe("new file\n");
    expect(fs.existsSync(path.join(repo, "removed.txt"))).toBe(false);
    expect(fs.readlinkSync(path.join(repo, "link.txt"))).toBe("file-01.txt");
  });

  it("queries overlappingRuns accurately and batches ChatDesk.listChats lookups", async () => {
    const root = tmpDir("vf-overlap-chats-");
    const cfg = path.join(root, "cfg");
    const dat = path.join(root, "dat");
    const fakeHost = {
      spawn: async () => ({ ptyId: "p-1", pid: 1 }),
      send: async () => {},
      kill: async () => {},
      record: async () => {},
      resolveBin: (bin: string) => (bin ? "/bin/sh" : null),
      notify: () => {},
      snapshotGit: async () => "not a git repo\n",
      gitHead: async () => null,
    };
    const svc = new TeamService({ configRoot: cfg, dataRoot: dat, appStartedAt: new Date(), now: () => new Date(), host: fakeHost });
    await svc.whenSettled();

    // Seed overlapping, non-overlapping, and running runs in RunIndex.
    const index = new RunIndex(dat);
    const seedRun = (id: string, startedAt: string, endedAt: string | null, status: RunMeta["status"]): RunMeta => {
      const dir = path.join(dat, "runs", id);
      fs.mkdirSync(dir, { recursive: true });
      const meta: RunMeta = {
        id,
        origin: "chat",
        title: id,
        agentId: null,
        routineId: null,
        taskId: null,
        chatId: null,
        workspaceId: null,
        engine: "claude",
        argv: ["claude"],
        cwd: root,
        prompt: "",
        startedAt,
        endedAt,
        status,
        exitCode: status === "running" ? null : 0,
        signal: null,
        stopRequested: false,
        openedAt: null,
        notifiedAt: null,
        dir,
        error: null,
        changes: null,
        gitStart: null,
        continuedFrom: null,
      };
      index.saveRun(meta);
      return meta;
    };
    seedRun("r-before", "2026-12-26T06:00:00.000Z", "2026-12-26T06:30:00.000Z", "exited");
    seedRun("r-overlap", "2026-12-26T07:15:00.000Z", "2026-12-26T07:45:00.000Z", "exited");
    seedRun("r-after", "2026-12-26T08:30:00.000Z", "2026-12-26T08:45:00.000Z", "exited");
    seedRun("r-running", "2026-12-26T09:00:00.000Z", null, "running");

    const overlapping = index.overlappingRuns("2026-12-26T07:00:00.000Z", "2026-12-26T08:00:00.000Z");
    expect(overlapping.map((r) => r.id).sort()).toEqual(["r-overlap", "r-running"]);

    // Verify ChatDesk.listChats resolves batched runs and agentId filters.
    const c1 = svc.createChat({ engine: "claude", prompt: "first chat" });
    const c2 = svc.createChat({ engine: "claude", prompt: "second chat" });
    expect(svc.listChats().map((c) => c.id)).toEqual(expect.arrayContaining([c1.id, c2.id]));
    expect(svc.listChats({ agentId: "missing-agent" })).toEqual([]);
    await svc.deleteChat(c1.id);
    expect(svc.listChats().map((c) => c.id)).toEqual([c2.id]);
    await svc.close();
  });
});

describe("Pass 4 optimizations: webhook parity, commit-time caching & deduplicated gitActivity", () => {
  it("redacts Slack and Discord webhook URLs identically in ts and cjs without altering plain words", () => {
    const slackUrl = ["https://hooks.slack.com", "services", "T00000000", "B00000000", "X".repeat(24)].join("/");
    const discordUrl = ["https://discord.com", "api", "webhooks", "123456789", "a".repeat(36)].join("/");
    const input = `notify slack and discord: ${slackUrl} ${discordUrl}`;
    const tsOut = scrubSecrets(input);
    const cjsOut = cjsScrub.scrubSecrets(input);
    expect(tsOut).toBe(cjsOut);
    expect(tsOut).toBe("notify slack and discord: https://hooks.slack.com/services/[REDACTED] https://discord.com/api/webhooks/123456789/[REDACTED]");
    expect(scrubSecrets("ordinary slack message in discord channel")).toBe("ordinary slack message in discord channel");
  });

  it("caches summarizeFolderGit commit timestamps per OID, refreshes on new commits, and skips non-git dirs via batch", async () => {
    const root = tmpDir("vf-vcs-cache-");
    const repo = path.join(root, "repo");
    const nonGit = path.join(root, "plain");
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(nonGit, { recursive: true });
    const runGit = (args: string[], isoDate: string) =>
      execFileSync("git", args, {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          GIT_AUTHOR_DATE: isoDate,
          GIT_COMMITTER_DATE: isoDate,
        },
      });
    runGit(["init", "-q"], "2026-12-20T10:00:00Z");
    fs.writeFileSync(path.join(repo, "a.txt"), "v1\n");
    runGit(["add", "a.txt"], "2026-12-20T10:00:00Z");
    runGit(["commit", "-q", "-m", "first"], "2026-12-20T10:00:00Z");

    const batch: GitDiscoveryBatch = new Map();
    const first = await summarizeFolderGit(repo, 2500, batch);
    const second = await summarizeFolderGit(repo, 2500, batch);
    expect(first.git).toBe(true);
    expect(first.lastCommitAt).toContain("2026-12-20");
    expect(second.lastCommitAt).toBe(first.lastCommitAt);

    // Non-git folder short-circuits via shared batch.
    const plain = await summarizeFolderGit(nonGit, 2500, batch);
    expect(plain).toEqual({ git: false, branch: null, dirty: 0, ahead: 0, behind: 0, lastCommitAt: null });

    // A new commit advances HEAD OID and refreshes lastCommitAt immediately.
    fs.writeFileSync(path.join(repo, "a.txt"), "v2\n");
    runGit(["add", "a.txt"], "2026-12-25T15:30:00Z");
    runGit(["commit", "-q", "-m", "second"], "2026-12-25T15:30:00Z");
    const updated = await summarizeFolderGit(repo, 2500, new Map());
    expect(updated.lastCommitAt).toContain("2026-12-25");
    expect(updated.lastCommitAt).not.toBe(first.lastCommitAt);
  });

  it("deduplicates monorepo subdirs and sibling worktrees in gitActivity while ignoring non-git paths", async () => {
    const root = tmpDir("vf-act-dedup-");
    const repo = path.join(root, "repo");
    const sub = path.join(repo, "packages", "web");
    const wt = path.join(root, "repo-wt");
    const nonGit = path.join(root, "scratch");
    fs.mkdirSync(sub, { recursive: true });
    fs.mkdirSync(nonGit, { recursive: true });
    const runGit = (cwd: string, args: string[], isoDate: string) =>
      execFileSync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Me",
          GIT_AUTHOR_EMAIL: "me@example.com",
          GIT_COMMITTER_NAME: "Me",
          GIT_COMMITTER_EMAIL: "me@example.com",
          GIT_AUTHOR_DATE: isoDate,
          GIT_COMMITTER_DATE: isoDate,
        },
      });
    runGit(repo, ["init", "-q"], "2026-09-20T10:00:00Z");
    runGit(repo, ["config", "user.email", "me@example.com"], "2026-09-20T10:00:00Z");
    runGit(repo, ["config", "user.name", "Me"], "2026-09-20T10:00:00Z");
    fs.writeFileSync(path.join(sub, "index.ts"), "export const a = 1;\n");
    runGit(repo, ["add", "-A"], "2026-09-20T10:00:00Z");
    runGit(repo, ["commit", "-q", "-m", "c1"], "2026-09-20T10:00:00Z");
    runGit(repo, ["worktree", "add", "-q", "-b", "feat/wt", wt], "2026-09-21T10:00:00Z");
    fs.writeFileSync(path.join(wt, "wt.txt"), "branch\n");
    runGit(wt, ["add", "wt.txt"], "2026-09-21T10:00:00Z");
    runGit(wt, ["commit", "-q", "-m", "c2"], "2026-09-21T10:00:00Z");

    const now = new Date(2026, 8, 26, 21, 0, 0);
    const act = await gitActivity([repo, sub, wt, nonGit, path.join(root, "missing")], now);
    expect(act.total).toBe(2);
    expect(act.days.find((d) => d.day === "2026-09-20")?.count).toBe(1);
    expect(act.days.find((d) => d.day === "2026-09-21")?.count).toBe(1);
  });
});
