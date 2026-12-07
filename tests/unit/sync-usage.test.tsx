import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LogFile } from "../../src/core/log.js";
import { formatSettingsRules, resolveSettingsStep, settingsFingerprint } from "../../src/core/orchestrator.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { SyncDesk, type SyncDeskHost } from "../../src/core/sync/desk.js";
import { linkFolderId, shortId } from "../../src/core/sync/protocol.js";
import type { EngineDevice, EngineFolder, EngineFolderStatus, SyncEngine } from "../../src/core/sync/types.js";
import {
  buildUsageSyncFile,
  publishUsageSync,
  readUsageSyncFile,
  unpublishUsageSync,
  UsagePeerCache,
  usageFileFor,
} from "../../src/core/sync/usage-sync.js";
import type { LiveSession, Settings, Workspace } from "../../src/core/types.js";
import type { UsageLocalSnapshot, UsageSummary } from "../../src/core/usage.js";
import { UsagePanel } from "../../src/ui/components/Usage.js";
import { StaticPrivacyProvider } from "../../src/ui/privacy.js";

const A = "TIKSU4F-FTL4JMP-6WX2WN7-HAXB57C-6IVGIQ7-U7ZUQKP-KCA2BBD-D7RSEAV";
const B = "MTOM47S-JJWJ5ZV-ILPEULO-TWZVT4L-NH4YGIY-4FU5CNV-NOGQ3O6-VEV56AH";

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-sync-usage-"));
  made.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

class FakeEngine implements SyncEngine {
  name = "";
  devicesNow: EngineDevice[] = [];
  foldersNow: EngineFolder[] = [];
  pending: Array<{ id: string; name: string; address: string }> = [];
  links: Record<string, { connected: boolean; address: string; lastSeen: string }> = {};
  status: Record<string, EngineFolderStatus> = {};
  scans: string[] = [];
  constructor(readonly id: string) {
    this.devicesNow.push({ id, name: "", addresses: ["dynamic"] });
  }
  async setName(name: string) {
    this.name = name;
  }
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
    return this.pending;
  }
  async dismissPendingDevice(id: string) {
    this.pending = this.pending.filter((item) => item.id !== id);
  }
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
    return this.links;
  }
  async folderStatus(id: string) {
    return this.status[id] ?? { state: "idle", need: 0, errors: 0, localChanges: 0 };
  }
  async scan(folder: string, sub?: string) {
    this.scans.push(`${folder}:${sub ?? ""}`);
  }
  async revert() {}
}

describe("usage-sync wire validation and caching", () => {
  it("builds deterministic files, skips unchanged writes, validates hostile inputs, and caches by stamp", () => {
    const dir = temp();
    const peerDir = path.join(dir, "link-b");
    const snapshot: UsageLocalSnapshot = {
      days: {
        codex: { "2026-11-10": { "gpt-5-codex": { total: 400, cached: 900, output: 500 } } },
        claude: {
          "2026-02-30": { "bad-date": { total: 999, cached: 0, output: 0 } },
          "2026-11-09": { "claude-opus-5-5": { total: 1000, cached: 800, output: 50 }, zero: { total: 0, cached: 0, output: 0 } },
        },
      },
      lastAt: { claude: "2026-11-09T12:00:00Z", bad: "not-a-date" },
    };

    const built = buildUsageSyncFile({ id: A, name: "Desk\nBox" }, snapshot);
    expect(built.name).toBe("Desk Box");
    expect(Object.keys(built.days)).toEqual(["claude", "codex"]);
    expect(built.days.claude["2026-02-30"]).toBeUndefined();
    // cached and output are clamped <= total.
    expect(built.days.codex["2026-11-10"]["gpt-5-codex"]).toEqual({ total: 400, cached: 400, output: 400 });
    expect(built.lastAt).toEqual({ claude: "2026-11-09T12:00:00.000Z" });

    const peers = [{ id: B, name: "Lap", dir: peerDir }];
    publishUsageSync({ id: A, name: "Desk" }, snapshot, peers);
    const target = usageFileFor(peerDir, A);
    expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    const firstMtime = fs.statSync(target).mtimeMs;

    // Publishing identical data writes nothing.
    const past = firstMtime - 10_000;
    fs.utimesSync(target, past / 1000, past / 1000);
    const untouched = fs.statSync(target);
    publishUsageSync({ id: A, name: "Desk" }, snapshot, peers);
    // Not written again: the same file (an atomic write would have made a new one), with the time it was given.
    expect(fs.statSync(target).ino).toBe(untouched.ino);
    expect(fs.statSync(target).mtimeMs).toBe(untouched.mtimeMs);
    expect(Math.abs(fs.statSync(target).mtimeMs - past)).toBeLessThan(10);

    // Wrong expected device ID is rejected.
    expect(readUsageSyncFile(target, B)).toBeNull();
    expect(readUsageSyncFile(target, A)?.days.claude["2026-11-09"]["claude-opus-5-5"].total).toBe(1000);

    // Symlink, missing file, bad JSON, wrong version are rejected.
    expect(readUsageSyncFile(path.join(dir, "missing.json"), A)).toBeNull();
    const sym = path.join(dir, "sym.json");
    fs.symlinkSync(target, sym);
    expect(readUsageSyncFile(sym, A)).toBeNull();
    const bad = path.join(dir, "bad.json");
    fs.writeFileSync(bad, "{broken");
    expect(readUsageSyncFile(bad, A)).toBeNull();
    fs.writeFileSync(bad, JSON.stringify({ v: 2, id: A, days: {} }));
    expect(readUsageSyncFile(bad, A)).toBeNull();

    // Hostile fields inside a valid device envelope are stripped while keeping clean entries.
    const mixed = usageFileFor(peerDir, B);
    fs.mkdirSync(path.dirname(mixed), { recursive: true });
    fs.writeFileSync(
      mixed,
      JSON.stringify({
        v: 1,
        id: B,
        name: "",
        days: {
          "../escape": { "2026-11-09": { m: { total: 50, cached: 0, output: 0 } } },
          claude: {
            "2026-13-01": { m: { total: 50, cached: 0, output: 0 } },
            "2026-11-09": {
              "claude-sonnet-4-5": { total: 250, cached: 500, output: -5 },
              empty: { total: -10, cached: 0, output: 0 },
            },
          },
        },
        lastAt: { claude: "2026-11-09T15:00:00.000Z", "../bad": "2026-11-09T15:00:00.000Z" },
      }),
    );
    const cache = new UsagePeerCache();
    const read1 = cache.readPeers(peers);
    expect(read1.waitingNames).toEqual([]);
    expect(read1.peers).toEqual([
      {
        name: "Lap",
        days: { claude: { "2026-11-09": { "claude-sonnet-4-5": { total: 250, cached: 250, output: 0 } } } },
        lastAt: { claude: "2026-11-09T15:00:00.000Z" },
      },
    ]);
    // Second read hits cache stamp cleanly.
    expect(cache.readPeers(peers).peers[0].days).toBe(read1.peers[0].days);

    // Unpublish removes file, and cache reports peer as waiting again.
    unpublishUsageSync(B, peers);
    expect(fs.existsSync(mixed)).toBe(false);
    expect(cache.readPeers(peers)).toEqual({ peers: [], waitingNames: ["Lap"] });
    expect(cache.readPeers([])).toEqual({ peers: [], waitingNames: [] });
  });
});

describe("what a paired machine's usage file can add", () => {
  const NOW = new Date("2026-12-07T10:00:00Z");
  const write = (dir: string, days: unknown, lastAt: unknown = {}) => {
    const file = usageFileFor(dir, B);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ v: 1, id: B, name: "Lap", days, lastAt }));
    return file;
  };
  const tokens = (total: number) => ({ total, cached: 0, output: 0 });

  it("only days from 2023 to tomorrow, and a last use that has happened", () => {
    const file = write(
      temp(),
      {
        claude: {
          "2001-01-01": { m: tokens(1) },
          "2022-12-31": { m: tokens(2) },
          "2023-01-01": { m: tokens(3) },
          "2026-12-07": { m: tokens(4) },
          "2026-12-08": { m: tokens(5) },
          "2026-12-09": { m: tokens(6) },
          "2026-12-10": { m: tokens(7) },
          "2199-01-01": { m: tokens(8) },
        },
      },
      { claude: "2099-01-01T00:00:00Z", codex: "2026-12-07T09:00:00Z", grok: "1999-01-01T00:00:00Z" },
    );
    const read = readUsageSyncFile(file, B, NOW)!;
    // The 9th is "tomorrow" somewhere while it is still the 7th in UTC.
    expect(Object.keys(read.days.claude)).toEqual(["2023-01-01", "2026-12-07", "2026-12-08", "2026-12-09"]);
    expect(read.lastAt).toEqual({ codex: "2026-12-07T09:00:00.000Z" });
  });

  it("a bounded set of CLIs and model names, with every token still counted", () => {
    const manyModels: Record<string, unknown> = {};
    for (let day = 1; day <= 5; day += 1) {
      const models: Record<string, unknown> = {};
      for (let model = 0; model < 20; model += 1) models[`made-up-${day}-${model}`] = tokens(10);
      manyModels[`2026-12-0${day}`] = models;
    }
    const days: Record<string, unknown> = { claude: manyModels };
    for (let cli = 0; cli < 40; cli += 1) days[`cli${cli}`] = { "2026-12-01": { m: tokens(1) } };
    const read = readUsageSyncFile(write(temp(), days), B, NOW)!;
    // 16 CLIs at most, the real one among them.
    expect(Object.keys(read.days)).toHaveLength(16);
    const names = new Set(Object.values(read.days.claude).flatMap((day) => Object.keys(day)));
    // 64 names, then "other" for the rest.
    expect(names.size).toBe(65);
    expect(names.has("other")).toBe(true);
    const total = Object.values(read.days.claude).flatMap((day) => Object.values(day)).reduce((sum, used) => sum + used.total, 0);
    expect(total).toBe(5 * 20 * 10);

    // More than 32 models on one day: the first 32 as they come.
    const crowded: Record<string, unknown> = {};
    for (let model = 0; model < 50; model += 1) crowded[`m${model}`] = tokens(1);
    expect(Object.keys(readUsageSyncFile(write(temp(), { claude: { "2026-12-01": crowded } }), B, NOW)!.days.claude["2026-12-01"])).toHaveLength(32);

    // Names every object inherits are names like any other here.
    const odd = readUsageSyncFile(write(temp(), JSON.parse('{"claude":{"2026-12-01":{"toString":{"total":5},"__proto__":{"total":7},"hasOwnProperty":{"total":9}}}}')), B, NOW)!;
    expect(Object.keys(odd.days.claude["2026-12-01"]).sort()).toEqual(["__proto__", "hasOwnProperty", "toString"]);
    expect(Object.getOwnPropertyDescriptor(odd.days.claude["2026-12-01"], "__proto__")?.value.total).toBe(7);
    expect(({} as { total?: number }).total).toBeUndefined();
  });
});

describe("SyncDesk and Stats token pooling lifecycle", () => {
  it("exchanges usage ledgers between paired desks only while opted in, and survives peer offline", async () => {
    const makeSide = (id: string, initialName: string, initialSnapshot: UsageLocalSnapshot) => {
      const dataRoot = temp();
      const home = temp();
      const state = {
        name: initialName,
        poolOn: false,
        snapshot: initialSnapshot,
        changes: 0,
      };
      const host: SyncDeskHost = {
        home,
        machineName: () => state.name,
        addresses: () => ["10.0.0.9:22737"],
        workspaces: () => [] as Workspace[],
        addWorkspace: () => undefined,
        live: () => [] as LiveSession[],
        notify: () => undefined,
        changed: () => {
          state.changes += 1;
        },
        log: () => undefined,
        usage: {
          enabled: () => state.poolOn,
          snapshot: async () => state.snapshot,
        },
      };
      const desk = new SyncDesk(dataRoot, host);
      desk.unpairWaitMs = 0;
      // Counts that grew go out half a second later here; in the app, no sooner than five minutes after they last did.
      desk.usagePublishEveryMs = 0;
      const engine = new FakeEngine(id);
      return { id, dataRoot, desk, engine, state };
    };

    const a = makeSide(A, "Desktop", {
      days: { claude: { "2026-12-03": { "claude-opus-5-5": { total: 1_200, cached: 900, output: 100 } } } },
      lastAt: { claude: "2026-12-03T08:00:00.000Z" },
    });
    const b = makeSide(B, "Laptop", {
      days: {
        claude: { "2026-10-15": { "claude-sonnet-4-5": { total: 80_000, cached: 60_000, output: 4_000 } } },
        codex: { "2026-12-02": { "gpt-5-codex": { total: 15_000, cached: 10_000, output: 800 } } },
      },
      lastAt: { codex: "2026-12-02T19:00:00.000Z" },
    });

    await a.desk.attach(a.engine);
    await b.desk.attach(b.engine);
    await b.desk.addMachine(a.desk.code(A));
    a.engine.pending.push({ id: B, name: "Laptop", address: "10.0.0.7:22737" });
    await a.desk.acceptRequest(B);

    const carryAll = async () => {
      await Promise.all([a.desk.settled(), b.desk.settled()]);
      const folder = linkFolderId(A, B);
      for (const [one, other] of [
        [a, b],
        [b, a],
      ] as const) {
        const srcDir = path.join(one.dataRoot, "sync", "link", shortId(other.id));
        const dstDir = path.join(other.dataRoot, "sync", "link", shortId(one.id));
        const linkNote = path.join(srcDir, `${one.id}.json`);
        if (fs.existsSync(linkNote)) {
          fs.mkdirSync(dstDir, { recursive: true });
          fs.copyFileSync(linkNote, path.join(dstDir, `${one.id}.json`));
          other.desk.onEvent({ type: "item-finished", folder, item: `${one.id}.json`, action: "update", error: null });
        }
        const srcUsage = usageFileFor(srcDir, one.id);
        const dstUsage = usageFileFor(dstDir, one.id);
        if (fs.existsSync(srcUsage)) {
          fs.mkdirSync(path.dirname(dstUsage), { recursive: true });
          fs.copyFileSync(srcUsage, dstUsage);
          other.desk.onEvent({ type: "item-finished", folder, item: `usage/${one.id}.json`, action: "update", error: null });
        } else if (fs.existsSync(dstUsage)) {
          fs.rmSync(dstUsage, { force: true });
          other.desk.onEvent({ type: "item-finished", folder, item: `usage/${one.id}.json`, action: "delete", error: null });
        }
      }
      await sleep(350);
      await Promise.all([a.desk.settled(), b.desk.settled()]);
    };

    await carryAll();

    // Neither opted in yet: no usage files exist, and Desktop sees Laptop as waiting.
    expect(a.desk.peerUsage()).toEqual({ peers: [], waitingNames: ["Laptop"] });

    // Desktop opts in first, Laptop still off: Desktop publishes, Laptop still publishes nothing.
    a.state.poolOn = true;
    await a.desk.renamed();
    await carryAll();
    expect(b.desk.peerUsage().peers.map((p) => p.name)).toEqual(["Desktop"]);
    expect(a.desk.peerUsage()).toEqual({ peers: [], waitingNames: ["Laptop"] });

    // Laptop opts in too, and later burns more tokens + renames itself.
    b.state.poolOn = true;
    await b.desk.renamed();
    await carryAll();
    expect(a.desk.peerUsage().peers.map((p) => p.name)).toEqual(["Laptop"]);
    expect(a.desk.peerUsage().waitingNames).toEqual([]);

    b.state.name = "Travel Laptop";
    b.state.snapshot = {
      days: {
        ...b.state.snapshot.days,
        codex: { "2026-12-02": { "gpt-5-codex": { total: 25_000, cached: 15_000, output: 1_200 } } },
      },
      lastAt: b.state.snapshot.lastAt,
    };
    b.desk.usageChanged();
    await sleep(550);
    await carryAll();
    expect(a.desk.peerUsage().peers[0]).toMatchObject({
      name: "Travel Laptop",
      days: { codex: { "2026-12-02": { "gpt-5-codex": { total: 25_000, cached: 15_000, output: 1_200 } } } },
    });

    // Even when Desktop detaches its Syncthing engine (offline / startup), synced peer usage on disk still reads cleanly.
    a.desk.detach();
    expect(a.desk.peerUsage().peers[0].name).toBe("Travel Laptop");
    await a.desk.attach(a.engine);

    // Laptop turns pooling off: its usage file is withdrawn from Desktop too.
    b.state.poolOn = false;
    await b.desk.renamed();
    await carryAll();
    expect(a.desk.peerUsage()).toEqual({ peers: [], waitingNames: ["Travel Laptop"] });
  });

  it("wires Stats.usageSummary to pool only while settings.poolUsage is enabled", async () => {
    const { Stats } = await import("../../electron/stats.js");
    const home = temp();
    vi.spyOn(os, "homedir").mockReturnValue(home);
    for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "CODEX_HOME", "GEMINI_CLI_HOME", "CLAUDE_CONFIG_DIR", "KIMI_CODE_HOME", "COPILOT_HOME"]) {
      vi.stubEnv(name, "");
    }
    const session = path.join(home, ".claude", "projects", "-p", "s.jsonl");
    fs.mkdirSync(path.dirname(session), { recursive: true });
    fs.writeFileSync(
      session,
      `${JSON.stringify({
        type: "assistant",
        timestamp: new Date().toISOString(),
        requestId: "r1",
        message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 200, output_tokens: 50 } },
      })}\n`,
    );
    const settings: Settings = { ...defaultSettings(), usage: true, poolUsage: false, sync: { ...defaultSettings().sync, enabled: true } };
    const ctx = {
      roots: { configRoot: path.join(home, "config"), dataRoot: path.join(home, "data") },
      log: new LogFile(path.join(home, "data", "log.txt")),
      svc: () => ({ getSettings: () => settings, antigravityQuota: () => null }),
      service: { listWorkspaces: () => ({ workspaces: [] }) },
      words: { alerts: () => ({}) },
    };
    let localChanged = 0;
    const stats = new Stats(ctx as never, () => undefined, "3.22.0");
    stats.setSyncUsage({
      peerUsage: () => ({
        peers: [{ name: "Laptop", days: { codex: { "2026-12-01": { "gpt-5-codex": { total: 9_000, cached: 4_000, output: 500 } } } } }],
        waitingNames: [],
      }),
      onLocalChanged: () => {
        localChanged += 1;
      },
    });

    const localOnly = await stats.usageSummary();
    expect(localChanged).toBe(1);
    expect(localOnly?.sources.map((s) => s.id)).toEqual(["claude"]);
    expect(localOnly?.pooledMachines).toBeUndefined();

    settings.poolUsage = true;
    const pooled = await stats.usageSummary();
    expect(pooled?.pooledMachines).toEqual(["Laptop"]);
    expect(pooled?.sources.map((s) => s.id)).toEqual(["claude", "codex"]);
    expect(pooled?.poolPaused).toBeUndefined();
    // Asked again within seconds (the window, plan limits and Viby all do), the logs are not read again.
    expect(localChanged).toBe(1);

    // With Sync off, or Strict Offline on (which stops it), nothing arrives and nothing goes out:
    // the last counts a paired machine left on disk are not shown as pooled.
    settings.sync = { ...settings.sync, enabled: false };
    const syncOff = await stats.usageSummary();
    expect(syncOff?.poolPaused).toBe(true);
    expect(syncOff?.pooledMachines).toBeUndefined();
    expect(syncOff?.sources.map((s) => s.id)).toEqual(["claude"]);
    settings.sync = { ...settings.sync, enabled: true };
    settings.security = { ...settings.security, strictOffline: true };
    const offline = await stats.usageSummary();
    expect(offline?.poolPaused).toBe(true);
    expect(offline?.sources.map((s) => s.id)).toEqual(["claude"]);
    settings.security = { ...settings.security, strictOffline: false };
    expect((await stats.usageSummary())?.pooledMachines).toEqual(["Laptop"]);

    settings.usage = false;
    expect(await stats.usageSummary()).toBeNull();
  });
});

describe("Viby settings & UsagePanel rendering for pooled token usage", () => {
  it("parses Viby settings steps for poolUsage with networkOn risk gating", () => {
    const onStep = resolveSettingsStep({ target: "poolUsage", prompt: "on" }, { engines: [] });
    expect(onStep.issue).toBeNull();
    expect(onStep.action).toMatchObject({ op: "app-patch", patch: { poolUsage: true }, networkOn: true });

    const offStep = resolveSettingsStep({ target: "syncTokens", prompt: "off" }, { engines: [] });
    expect(offStep.action).toMatchObject({ op: "app-patch", patch: { poolUsage: false }, networkOn: false });

    const badStep = resolveSettingsStep({ target: "poolUsage", prompt: "maybe" }, { engines: [] });
    expect(badStep.issue).toBe("prompt");

    const baseCtx = {
      viby: { planner: "claude", pickedEngine: "claude", mode: "go" as const, model: "", effort: "", projectsFolder: "", availablePlanners: [] },
      voice: {
        ready: false,
        activeModel: "",
        pickedModel: "",
        installedModels: [],
        runtimes: { whisperServer: false, whisperCli: false, sherpa: false, recorder: null, piper: false },
        language: "auto",
        talkBack: true,
        talkOver: "auto" as const,
        activeSpeaker: "",
        pickedSpeaker: "",
        installedVoices: [],
        mouseButton: "off",
        sendButton: "pointer",
        agent: "",
      },
      app: {
        defaultEngine: "claude",
        defaultShell: "/bin/bash",
        theme: "omarchy",
        language: "en",
        terminalFontSize: 13,
        terminalFontFamily: "monospace",
        notify: true,
        sounds: { on: true, volume: 0.6, voice: true, attention: true, finished: true, routines: false, inFront: false },
        tray: true,
        closeToTray: true,
        usage: true,
        poolUsage: true,
        planLimits: false,
        quotaAlerts: false,
        activity: "git" as const,
        checkUpdates: true,
        companion: { enabled: false, port: 4737 },
        sync: { enabled: true, name: "Desktop" },
        agentTalk: { on: true, lead: "", handOff: "ask" as const, reviewRounds: 1, maxMessages: 8, maxWorking: 3, maxHandOffs: 4, leadApplies: false },
        keepRuns: { days: 0, maxMb: 0 },
      },
    };
    expect(formatSettingsRules(baseCtx).join("\n")).toContain("poolUsage=on");
    expect(settingsFingerprint(baseCtx)).not.toBe(settingsFingerprint({ ...baseCtx, app: { ...baseCtx.app, poolUsage: false } }));
  });

  it("shows pooled or waiting notes in UsagePanel and masks machine names in Streamer Mode", () => {
    const span = { tokens: { total: 12_000, cached: 6_000, output: 1_000 }, models: [{ model: "claude-opus-5-5", total: 12_000 }], bars: [0, 0, 0, 0, 0, 2_000, 10_000] };
    const summary: UsageSummary = {
      scannedAt: "2026-12-03T12:00:00.000Z",
      pooledMachines: ["lonefox-laptop", "studio-box"],
      sources: [
        {
          id: "claude",
          since: "2026-09-01",
          limits: [],
          limitsAt: null,
          lastAt: "2026-12-03T11:59:00.000Z",
          periods: { today: span, week: span, month: span, all: { ...span, bars: [4_000, 8_000] } },
        },
      ],
    };

    const normalToday = renderToStaticMarkup(
      <StaticPrivacyProvider active={false}>
        <UsagePanel summary={summary} period="today" onPeriod={() => undefined} />
      </StaticPrivacyProvider>,
    );
    expect(normalToday).toContain("Pooled with lonefox-laptop and studio-box.");

    const normalAll = renderToStaticMarkup(
      <StaticPrivacyProvider active={false}>
        <UsagePanel summary={summary} period="all" onPeriod={() => undefined} />
      </StaticPrivacyProvider>,
    );
    expect(normalAll).toContain("pooled with lonefox-laptop and studio-box.");

    const maskedToday = renderToStaticMarkup(
      <StaticPrivacyProvider active={true}>
        <UsagePanel summary={summary} period="today" onPeriod={() => undefined} />
      </StaticPrivacyProvider>,
    );
    expect(maskedToday).toContain("Pooled with ••••••.");
    expect(maskedToday).not.toContain("lonefox-laptop");
    expect(maskedToday).not.toContain("studio-box");

    const waitingHtml = renderToStaticMarkup(
      <StaticPrivacyProvider active={false}>
        <UsagePanel summary={{ ...summary, pooledMachines: undefined, waitingMachines: ["lonefox-laptop"] }} period="today" onPeriod={() => undefined} />
      </StaticPrivacyProvider>,
    );
    expect(waitingHtml).toContain("Waiting for lonefox-laptop");
  });
});
