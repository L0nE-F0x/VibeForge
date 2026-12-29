import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildUsageSyncFile, readUsageSyncFile } from "../../src/core/sync/usage-sync.js";
import { aggregateWorkspaceUsage, UsageScanner } from "../../src/core/usage.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-usage-ws-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace token attribution and usage sync timezone", () => {
  it("attributes Claude and Codex token logs to configured workspaces via longest-prefix match", async () => {
    const home = makeTempDir();
    const now = new Date("2026-12-20T15:00:00Z");
    const iso = now.toISOString();
    const repoRoot = path.join(home, "Projects", "app");
    const subPkg = path.join(repoRoot, "packages", "web");
    const otherRepo = path.join(home, "Projects", "api");

    const claudeDir = path.join(home, ".claude", "projects", "proj");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, "s1.jsonl"),
      `${JSON.stringify({
        timestamp: iso,
        requestId: "req-1",
        cwd: subPkg,
        message: { id: "m1", model: "claude-sonnet-4-6", usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 200 } },
      })}\n`,
    );

    const codexDir = path.join(home, ".codex", "sessions", "2026", "12", "20");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, "rollout.jsonl"),
      [
        JSON.stringify({ timestamp: iso, type: "session_meta", payload: { cwd: otherRepo } }),
        JSON.stringify({ timestamp: iso, type: "turn_context", payload: { model: "gpt-5.4" } }),
        JSON.stringify({ timestamp: iso, type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 3000, cached_input_tokens: 400, output_tokens: 600 } } } }),
      ].join("\n") + "\n",
    );

    const scanner = new UsageScanner(home, {
      now: () => now,
      env: {},
      workspaces: () => [
        { id: "ws-root", name: "App Monorepo", path: repoRoot },
        { id: "ws-web", name: "Web Package", path: subPkg },
        { id: "ws-api", name: "API Service", path: otherRepo },
      ],
    });

    const summary = await scanner.scan();
    expect(summary.byWorkspace?.map((w) => [w.workspaceId, w.periods.today.total])).toEqual([
      ["ws-api", 3000],
      ["ws-web", 1700],
    ]);
  });

  it("preserves timezone metadata on UsageSyncFile and keeps waitingMachines alongside pooledMachines", async () => {
    const dir = makeTempDir();
    const home = makeTempDir();
    const scanner = new UsageScanner(home, { now: () => new Date("2026-12-20T15:00:00Z"), env: {} });
    const snapshot = await scanner.snapshot();
    const syncFile = buildUsageSyncFile({ id: "AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH", name: "desktop" }, { ...snapshot, zone: "America/New_York" });
    expect(syncFile.zone).toBe("America/New_York");

    const filePath = path.join(dir, "usage.json");
    fs.writeFileSync(filePath, JSON.stringify(syncFile));
    const parsed = readUsageSyncFile(filePath, "AAAAAAA-BBBBBBB-CCCCCCC-DDDDDDD-EEEEEEE-FFFFFFF-GGGGGGG-HHHHHHH", new Date("2026-12-20T15:00:00Z"));
    expect(parsed?.zone).toBe("America/New_York");

    const pooled = await scanner.scanPooled({
      peers: [{ name: "laptop", days: { claude: { "2026-12-20": { "claude-sonnet": { total: 500, cached: 0, output: 100 } } } } }],
      waitingNames: ["workstation"],
    });
    expect(pooled.pooledMachines).toEqual(["laptop"]);
    expect(pooled.waitingMachines).toEqual(["workstation"]);
  });

  it("handles unmatched folders cleanly in aggregateWorkspaceUsage", () => {
    const res = aggregateWorkspaceUsage(
      { "2026-12-20": { "/tmp/scratch-lab": { total: 900, cached: 0, output: 200 } } },
      [],
      new Date("2026-12-20T12:00:00Z"),
    );
    expect(res).toHaveLength(1);
    expect(res[0]).toMatchObject({ workspaceId: null, name: "scratch-lab", path: "/tmp/scratch-lab" });
    expect(res[0].periods.today.total).toBe(900);
  });
});
