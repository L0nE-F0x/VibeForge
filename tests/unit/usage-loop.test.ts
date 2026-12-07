import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogFile } from "../../src/core/log.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { SyncDesk, type SyncDeskHost } from "../../src/core/sync/desk.js";
import { linkFolderId, shortId } from "../../src/core/sync/protocol.js";
import type { EngineDevice, EngineFolder, EngineFolderStatus, SyncEngine } from "../../src/core/sync/types.js";
import { usageFileFor } from "../../src/core/sync/usage-sync.js";
import type { LiveSession, Settings, Topic, Workspace } from "../../src/core/types.js";

// The loop the 2026-12-07 audit measured on a running copy: with Sync on, every token scan that
// found growth started another one half a second later, the ledger was rewritten each time, and
// with pooling on the published copy went to the paired machine each time too. This drives the real
// scanner, the real desk and the window's own subscription the way electron/main.ts wires them.

const A = "TIKSU4F-FTL4JMP-6WX2WN7-HAXB57C-6IVGIQ7-U7ZUQKP-KCA2BBD-D7RSEAV";
const B = "MTOM47S-JJWJ5ZV-ILPEULO-TWZVT4L-NH4YGIY-4FU5CNV-NOGQ3O6-VEV56AH";

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-usage-loop-"));
  made.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

class FakeEngine implements SyncEngine {
  devicesNow: EngineDevice[] = [];
  foldersNow: EngineFolder[] = [];
  constructor(readonly id: string) {
    this.devicesNow.push({ id, name: "", addresses: ["dynamic"] });
  }
  async setName() {}
  async devices() {
    return structuredClone(this.devicesNow);
  }
  async putDevice(device: EngineDevice) {
    this.devicesNow = [...this.devicesNow.filter((item) => item.id !== device.id), device];
  }
  async removeDevice(id: string) {
    this.devicesNow = this.devicesNow.filter((item) => item.id !== id);
  }
  async pendingDevices() {
    return [];
  }
  async dismissPendingDevice() {}
  async folders() {
    return structuredClone(this.foldersNow);
  }
  async putFolder(folder: EngineFolder) {
    this.foldersNow = [...this.foldersNow.filter((item) => item.id !== folder.id), folder];
  }
  async removeFolder(id: string) {
    this.foldersNow = this.foldersNow.filter((item) => item.id !== id);
  }
  async connections() {
    return {};
  }
  async folderStatus(): Promise<EngineFolderStatus> {
    return { state: "idle", need: 0, errors: 0, localChanges: 0 };
  }
  async scan() {}
  async revert() {}
}

/** Counts how often a file is written, its first time included (an atomic write gives it a new inode). */
function countWrites(file: string): { stop: () => number } {
  let last = "";
  let writes = 0;
  const look = () => {
    try {
      const stat = fs.statSync(file);
      const stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
      if (stamp !== last) writes += 1;
      last = stamp;
    } catch {
      /* not there yet */
    }
  };
  look();
  const timer = setInterval(look, 10);
  return {
    stop: () => {
      clearInterval(timer);
      look();
      return writes;
    },
  };
}

describe("token usage while a CLI is working and Sync is on", () => {
  it("scans, saves and publishes on their own clocks, not once per change", async () => {
    const { Stats } = await import("../../electron/stats.js");
    const { USAGE_TOPICS } = await import("../../src/ui/api.js");
    const home = temp();
    vi.spyOn(os, "homedir").mockReturnValue(home);
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "CODEX_HOME", "GEMINI_CLI_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "COPILOT_HOME"]) vi.stubEnv(name, "");
    const dataRoot = path.join(home, "data");
    const session = path.join(home, ".claude", "projects", "-p", "s.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    let calls = 0;
    const line = () => {
      calls += 1;
      return `${JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), requestId: `r${calls}`, message: { id: `m${calls}`, model: "claude-opus-5-5", usage: { input_tokens: 200, output_tokens: 50 } } })}\n`;
    };
    fs.writeFileSync(session, line());

    const settings: Settings = { ...defaultSettings(), usage: true, poolUsage: true, sync: { ...defaultSettings().sync, enabled: true } };
    const ctx = {
      roots: { configRoot: path.join(home, "config"), dataRoot },
      log: new LogFile(path.join(dataRoot, "log.txt")),
      svc: () => ({ getSettings: () => settings, antigravityQuota: () => null }),
      service: { listWorkspaces: () => ({ workspaces: [] }) },
      words: { alerts: () => ({}) },
    };
    const stats = new Stats(ctx as never, () => undefined, "3.25.0");

    // What the window does (src/ui/api.ts useUsage) and what electron/main.ts does on a topic.
    let desk: SyncDesk | null = null;
    const emit = (...topics: Topic[]) => {
      if (topics.some((topic) => USAGE_TOPICS.includes(topic))) void stats.usageSummary();
      if (topics.includes("runs")) desk?.usageChanged();
    };
    const host: SyncDeskHost = {
      home,
      machineName: () => "Desk",
      addresses: () => ["10.0.0.9:22737"],
      workspaces: () => [] as Workspace[],
      addWorkspace: () => undefined,
      live: () => [] as LiveSession[],
      notify: () => undefined,
      changed: () => emit("sync"),
      // As electron/sync.ts does it.
      usageChanged: () => {
        stats.peerUsageArrived();
        emit("usage");
      },
      log: () => undefined,
      usage: { enabled: () => settings.usage && settings.poolUsage, snapshot: () => stats.usage.snapshot() },
    };
    desk = new SyncDesk(dataRoot, host);
    stats.setSyncUsage({ peerUsage: () => desk!.peerUsage(), onLocalChanged: () => desk!.usageChanged() });

    let scans = 0;
    const scanner = stats.usage as unknown as { scanNow: () => Promise<unknown> };
    const scanNow = scanner.scanNow.bind(scanner);
    scanner.scanNow = () => {
      scans += 1;
      return scanNow();
    };
    const ledgerFile = path.join(dataRoot, "usage-days.json");
    const publishedFile = usageFileFor(path.join(dataRoot, "sync", "link", shortId(B)), A);
    const ledger = countWrites(ledgerFile);
    const published = countWrites(publishedFile);

    // Sync comes up with a paired machine and the window opens the Tokens panel; then a CLI works
    // for six seconds, a call every 200 ms, while runs change once a second.
    await desk.attach(new FakeEngine(A));
    await desk.addMachine(`${B}@10.0.0.7:22737`);
    await stats.usageSummary();
    for (let tick = 0; tick < 30; tick += 1) {
      fs.appendFileSync(session, line());
      if (tick % 5 === 4) emit("runs");
      await sleep(200);
    }
    await sleep(800);
    await desk.settled();
    const seen = { scans, ledgerWrites: ledger.stop(), publishes: published.stop() };
    if (process.env.VF_LOOP_NUMBERS) fs.writeFileSync(process.env.VF_LOOP_NUMBERS, `${JSON.stringify(seen)}\n`);

    // 3.24.0: 24 passes, 13 ledger writes and 9 publishes in these seven seconds.
    expect(seen.scans).toBeLessThanOrEqual(2);
    expect(seen.ledgerWrites).toBeLessThanOrEqual(1);
    expect(seen.publishes).toBeLessThanOrEqual(1);

    // Nothing is lost by waiting: the next look past the shared pass's age counts every call, and
    // what was held back reaches the ledger and the paired machine's folder when asked for (at
    // quit), without another pass over the logs.
    const all = (calls: number) => calls * 250;
    const realNow = Date.now;
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 11_000);
    const later = await stats.usageSummary();
    expect(later?.sources.find((source) => source.id === "claude")?.periods.all.tokens.total).toBe(all(calls));
    const passes = scans;
    const savedTotal = () => Object.values((JSON.parse(fs.readFileSync(ledgerFile, "utf8")) as { days: { claude: Record<string, Record<string, { total: number }>> } }).days.claude).flatMap((day) => Object.values(day)).reduce((sum, tokens) => sum + tokens.total, 0);
    const sentTotal = () => Object.values((JSON.parse(fs.readFileSync(publishedFile, "utf8")) as { days: { claude: Record<string, Record<string, { total: number }>> } }).days.claude).flatMap((day) => Object.values(day)).reduce((sum, tokens) => sum + tokens.total, 0);
    expect(savedTotal()).toBeLessThan(all(calls));
    expect(sentTotal()).toBeLessThan(all(calls));
    stats.usage.flush();
    await desk.usageFlush();
    expect(savedTotal()).toBe(all(calls));
    expect(sentTotal()).toBe(all(calls));
    expect(scans).toBe(passes);

    // The paired machine's counts arrive, long after this machine last read its own logs: the
    // window is told through its own topic, shows them, and no log is read for it.
    vi.spyOn(Date, "now").mockImplementation(() => realNow() + 300_000);
    const theirs = usageFileFor(path.join(dataRoot, "sync", "link", shortId(B)), B);
    fs.mkdirSync(path.dirname(theirs), { recursive: true });
    fs.writeFileSync(theirs, JSON.stringify({ v: 1, id: B, name: "Lap", days: { codex: { "2026-12-01": { "gpt-5-codex": { total: 900, cached: 0, output: 9 } } } } }));
    const asked: Array<Promise<unknown>> = [];
    const summary = vi.spyOn(stats, "usageSummary");
    desk.onEvent({ type: "item-finished", folder: linkFolderId(A, B), item: `usage/${B}.json`, action: "update", error: null });
    await vi.waitFor(() => expect(summary).toHaveBeenCalled(), { timeout: 5000 });
    asked.push(...summary.mock.results.map((result) => result.value as Promise<unknown>));
    const shown = (await asked[0]) as Awaited<ReturnType<typeof stats.usageSummary>>;
    expect(shown?.pooledMachines).toEqual(["Lap"]);
    expect(shown?.sources.map((source) => source.id)).toEqual(["claude", "codex"]);
    expect(scans).toBe(passes);
    desk.detach();
  }, 30_000);
});
