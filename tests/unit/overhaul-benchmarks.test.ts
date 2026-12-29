import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveProcessSessionId, snapshotProcesses, type ProcEntry, type ProcFs } from "../../src/core/external-sessions.js";
import { Store } from "../../src/core/store.js";
import { writeRunMeta } from "../../src/core/runs.js";
import type { RunMeta } from "../../src/core/types.js";
import { parseFileDiff, splitPatch } from "../../src/shared/review.js";
import { scrubSecrets } from "../../src/shared/secret-scrub.js";

function syntheticAnsiLines(count: number): string {
  const lines: string[] = [];
  for (let i = 0; i < count; i += 1) {
    lines.push(`\x1b[38;5;214m[build ${i}]\x1b[0m \x1b[32m✓\x1b[0m compiled src/module-${i % 40}/handler.ts in ${12 + (i % 80)}ms`);
  }
  return lines.join("\n");
}

function syntheticPatch(fileCount: number, linesPerFile: number): string {
  const parts: string[] = [];
  for (let f = 0; f < fileCount; f += 1) {
    parts.push(`diff --git a/src/file-${f}.ts b/src/file-${f}.ts`);
    parts.push(`--- a/src/file-${f}.ts`);
    parts.push(`+++ b/src/file-${f}.ts`);
    parts.push(`@@ -1,${linesPerFile} +1,${linesPerFile} @@`);
    for (let l = 0; l < linesPerFile; l += 1) {
      if (l % 5 === 0) {
        parts.push(`-const value${l} = computeOld(${l}, "alpha");`);
        parts.push(`+const value${l} = computeNew(${l}, "beta");`);
      } else {
        parts.push(` export function helper${l}(x: number) { return x + ${l}; }`);
      }
    }
  }
  return parts.join("\n");
}

describe("overhaul performance baselines", () => {
  it("measures ANSI TUI secret scrubbing throughput and split-ANSI redaction correctness", () => {
    const cleanText = syntheticAnsiLines(5000);
    const start = performance.now();
    const out = scrubSecrets(cleanText);
    const ms = performance.now() - start;
    expect(out).toBe(cleanText);

    const splitSecret = "token=\x1b[31msk-ant-api03-\x1b[0m1234567890abcdef1234567890abcdef";
    const scrubbed = scrubSecrets(splitSecret);
    expect(scrubbed).toContain("[REDACTED]");
    expect(scrubbed).not.toContain("1234567890abcdef");
    console.log(`[bench] scrubSecrets(5000 ANSI TUI lines): ${ms.toFixed(2)} ms`);
  });

  it("measures /proc scan calls across multiple unresolved sessions", () => {
    const pids = Array.from({ length: 500 }, (_, i) => 1000 + i);
    let readCount = 0;
    const map = new Map<number, ProcEntry>();
    for (const pid of pids) {
      map.set(pid, {
        pid,
        ppid: pid === 1000 ? 1 : pid < 1010 ? 1000 : 1,
        argv: pid >= 1001 && pid <= 1004 ? ["claude", "--resume", `sess-${pid}`] : ["node", "worker.js"],
        cwd: "/tmp/work",
        startedMs: 1000,
        openFds: pid >= 1001 && pid <= 1004 ? [`/home/user/.claude/projects/-tmp-work/11111111-2222-3333-4444-00000000${pid}.jsonl`] : [],
      });
    }
    const procFs: ProcFs = {
      listPids: () => pids,
      readEntry: (pid) => {
        readCount += 1;
        return map.get(pid) ?? null;
      },
      readDir: () => [],
      readFile: () => null,
      statMtimeMs: () => null,
    };

    const startNaive = performance.now();
    const naiveIds = [1001, 1002, 1003, 1004].map((pid) => resolveProcessSessionId({ pid, engineId: "claude", procFs }));
    const naiveMs = performance.now() - startNaive;
    const naiveReads = readCount;

    readCount = 0;
    const startShared = performance.now();
    const snapshot = snapshotProcesses(procFs);
    const sharedIds = [1001, 1002, 1003, 1004].map((pid) => resolveProcessSessionId({ pid, engineId: "claude", procFs, snapshot }));
    const sharedMs = performance.now() - startShared;
    const sharedReads = readCount;

    const expected = [
      "11111111-2222-3333-4444-000000001001",
      "11111111-2222-3333-4444-000000001002",
      "11111111-2222-3333-4444-000000001003",
      "11111111-2222-3333-4444-000000001004",
    ];
    expect(naiveIds).toEqual(expected);
    expect(sharedIds).toEqual(expected);
    expect(sharedReads).toBe(500);
    expect(naiveReads).toBe(2000);
    console.log(
      `[bench] resolveProcessSessionId(4 sessions x 500 pids): naive=${naiveMs.toFixed(2)} ms (${naiveReads} reads), shared=${sharedMs.toFixed(2)} ms (${sharedReads} reads)`,
    );
  });

  it("measures SQLite run index bulk updates on 40 runs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "vf-bench-runs-"));
    try {
      const store = new Store(path.join(root, "config"), path.join(root, "data"));
      const metas: RunMeta[] = [];
      for (let i = 0; i < 40; i += 1) {
        const id = `20261229-100000-bench-${i}`;
        const dir = path.join(root, "data", "runs", id);
        fs.mkdirSync(dir, { recursive: true });
        const meta: RunMeta = {
          id,
          origin: "code",
          title: `Bench ${i}`,
          agentId: null,
          routineId: null,
          taskId: null,
          chatId: null,
          workspaceId: "w1",
          engine: "claude",
          argv: ["claude"],
          cwd: root,
          prompt: `prompt ${i}`,
          startedAt: new Date(Date.now() - i * 1000).toISOString(),
          endedAt: new Date().toISOString(),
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
        };
        writeRunMeta(meta);
        store.saveRun(meta);
        metas.push(meta);
      }
      const start = performance.now();
      const now = new Date().toISOString();
      for (const meta of metas) {
        meta.openedAt = now;
        store.saveRun(meta);
      }
      const individualMs = performance.now() - start;

      const startTx = performance.now();
      const later = new Date(Date.now() + 1000).toISOString();
      store.withRunTransaction(() => {
        for (const meta of metas) {
          meta.openedAt = later;
          store.saveRun(meta);
        }
      });
      const batchedMs = performance.now() - startTx;
      expect(store.queryRuns({ limit: 50 }).every((r) => r.openedAt === later)).toBe(true);
      store.close();
      console.log(`[bench] 40 store.saveRun updates: individual=${individualMs.toFixed(2)} ms, batched=${batchedMs.toFixed(2)} ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("measures unified patch split and line parse across 35 files", () => {
    const patch = syntheticPatch(35, 80);
    const start = performance.now();
    const parsed = splitPatch(patch);
    let rows = 0;
    for (const file of parsed.files) rows += parseFileDiff(file.raw).length;
    const ms = performance.now() - start;
    expect(parsed.files.length).toBe(35);
    expect(rows).toBeGreaterThan(2500);
    console.log(`[bench] splitPatch+parseFileDiff(35 files, ${rows} rows): ${ms.toFixed(2)} ms`);
  });
});
