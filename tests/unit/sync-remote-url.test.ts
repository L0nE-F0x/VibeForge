import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SyncDesk, type SyncDeskHost } from "../../src/core/sync/desk.js";
import { buildLink, cleanSyncRemoteUrl, readLink, writeLink, type LinkFile } from "../../src/core/sync/link.js";
import { linkFolderId, shortId } from "../../src/core/sync/protocol.js";
import { emptyState } from "../../src/core/sync/state.js";
import type { EngineDevice, EngineFolder, EngineFolderStatus, SyncEngine } from "../../src/core/sync/types.js";
import type { LiveSession, Workspace } from "../../src/core/types.js";

const A = "TIKSU4F-FTL4JMP-6WX2WN7-HAXB57C-6IVGIQ7-U7ZUQKP-KCA2BBD-D7RSEAV";
const B = "MTOM47S-JJWJ5ZV-ILPEULO-TWZVT4L-NH4YGIY-4FU5CNV-NOGQ3O6-VEV56AH";

const reachMock = vi.hoisted(() =>
  vi.fn(async (_port: number) => ({
    tailscale: "on" as const,
    name: "desk.tail1234.ts.net",
    url: "https://desk.tail1234.ts.net" as string | null,
    funnel: false,
  })),
);

const startedEngines = vi.hoisted(() => [] as Array<{ id: string; onExit?: (why: string) => void }>);

vi.mock("../../src/core/phone-reach.js", () => ({
  phoneReach: (port: number) => reachMock(port),
}));

vi.mock("../../electron/sync-engine.js", () => {
  class StandInSyncthing {
    readonly id = A;
    name = "";
    devicesNow: EngineDevice[] = [{ id: A, name: "", addresses: ["dynamic"] }];
    foldersNow: EngineFolder[] = [];
    onExit?: (why: string) => void;
    constructor(onExit?: (why: string) => void) {
      this.onExit = onExit;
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
      return { [B]: { connected: true, address: "10.0.0.7:22737", lastSeen: "2026-12-07T06:00:00.000Z" } };
    }
    async folderStatus() {
      return null;
    }
    async scan() {}
    async revert() {}
    async listenError() {
      return null;
    }
    async stop() {}
  }
  return {
    Syncthing: {
      start: async (opts: { onExit?: (why: string) => void }) => {
        const engine = new StandInSyncthing(opts.onExit);
        startedEngines.push(engine);
        return engine;
      },
    },
  };
});

const { Sync } = await import("../../electron/sync.js");

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-sync-remote-"));
  made.push(dir);
  return dir;
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  reachMock.mockReset();
  reachMock.mockImplementation(async () => ({
    tailscale: "on",
    name: "desk.tail1234.ts.net",
    url: "https://desk.tail1234.ts.net",
    funnel: false,
  }));
  startedEngines.length = 0;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

class FakeEngine implements SyncEngine {
  name = "";
  devicesNow: EngineDevice[] = [];
  foldersNow: EngineFolder[] = [];
  pending: Array<{ id: string; name: string; address: string }> = [];
  links: Record<string, { connected: boolean; address: string; lastSeen: string }> = {};
  status: Record<string, EngineFolderStatus> = {};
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
  async scan() {}
  async revert() {}
}

describe("cleanSyncRemoteUrl", () => {
  it("accepts valid Tailscale Serve .ts.net HTTPS origins with optional ports and normalizes them", () => {
    expect(cleanSyncRemoteUrl("https://desktop.tail1234.ts.net")).toBe("https://desktop.tail1234.ts.net");
    expect(cleanSyncRemoteUrl("https://desktop.tail1234.ts.net/")).toBe("https://desktop.tail1234.ts.net");
    expect(cleanSyncRemoteUrl("  HTTPS://My-Desk.Yak-Bebop.TS.NET/  ")).toBe("https://my-desk.yak-bebop.ts.net");
    expect(cleanSyncRemoteUrl("https://a.b.ts.net")).toBe("https://a.b.ts.net");
    expect(cleanSyncRemoteUrl("https://dev.box.tail99.ts.net:8443/")).toBe("https://dev.box.tail99.ts.net:8443");
    expect(cleanSyncRemoteUrl("https://desk.tail1234.ts.net:1")).toBe("https://desk.tail1234.ts.net:1");
    expect(cleanSyncRemoteUrl("https://desk.tail1234.ts.net:65535")).toBe("https://desk.tail1234.ts.net:65535");
    expect(cleanSyncRemoteUrl("https://desk.tail1234.ts.net:443/")).toBe("https://desk.tail1234.ts.net");

    // Exact 200-character valid URL passes.
    const filler = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(58)}`;
    const exact200 = `https://${filler}.ts.net:8443`;
    expect(exact200).toHaveLength(200);
    expect(cleanSyncRemoteUrl(exact200)).toBe(exact200);
  });

  it("rejects pairing fragments, queries, paths, credentials, HTTP, non-tailnet hosts, bad ports, and oversized strings", () => {
    // Non-strings & empty
    for (const bad of [null, undefined, 42, true, {}, ["https://desk.tail.ts.net"], "", "   "]) {
      expect(cleanSyncRemoteUrl(bad)).toBeNull();
    }

    // Pairing links / hashes (critical: pairing codes must NEVER cross Sync)
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net/#pair=vf_secret123")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net#pair=vf_secret123")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net/#")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net#")).toBeNull();

    // Queries & non-root paths
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net/?pair=vf_secret123")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net?foo=1")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net?")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net/api/desk")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net//")).toBeNull();

    // Credentials & backslashes / whitespace tricks
    expect(cleanSyncRemoteUrl("https://user:pass@desk.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://vf_token@desk.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net\\@evil.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk\n.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk .tail.ts.net")).toBeNull();

    // HTTP & non-HTTPS schemes
    expect(cleanSyncRemoteUrl("http://desk.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("http://127.0.0.1:4317")).toBeNull();
    expect(cleanSyncRemoteUrl("wss://desk.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("desk.tail.ts.net")).toBeNull();

    // Non-tailnet domains & malformed DNS labels
    expect(cleanSyncRemoteUrl("https://example.com")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net.evil.com")).toBeNull();
    expect(cleanSyncRemoteUrl("https://localhost:4317")).toBeNull();
    expect(cleanSyncRemoteUrl("https://100.64.0.2:443")).toBeNull();
    expect(cleanSyncRemoteUrl("https://ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://onlyone.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk..tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://-desk.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk-.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl(`https://${"a".repeat(64)}.tail.ts.net`)).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk%2f.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://dësk.tail.ts.net")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net.")).toBeNull();

    // Invalid ports
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:0")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:0443")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:65536")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:99999")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:abc")).toBeNull();
    expect(cleanSyncRemoteUrl("https://desk.tail.ts.net:443:443")).toBeNull();

    // Oversized (> 200 chars)
    const over200 = `https://${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(59)}.ts.net:8443`;
    expect(over200).toHaveLength(201);
    expect(cleanSyncRemoteUrl(over200)).toBeNull();
  });
});

describe("buildLink and readLink remoteUrl sanitization", () => {
  it("round-trips validated remoteUrl and remoteScreen while keeping v: 1 backward compatibility", () => {
    const dir = temp();
    const file = path.join(dir, `${A}.json`);
    const state = { ...emptyState(), machines: [{ id: B, name: "Lap", addresses: [] }] };

    // Valid remoteUrl + remoteScreen: true
    const withScreen = buildLink({ id: A, name: "Desk", remoteUrl: "HTTPS://Desk.Tail1234.TS.NET/", remoteScreen: true }, state, B, {}, "/home/me");
    expect(withScreen).toEqual({
      v: 1,
      id: A,
      name: "Desk",
      shares: {},
      stopped: [],
      live: {},
      remoteUrl: "https://desk.tail1234.ts.net",
      remoteScreen: true,
    });
    expect(writeLink(file, withScreen)).toBe(true);
    expect(readLink(file, A)).toEqual(withScreen);

    // Valid remoteUrl + remoteScreen: false -> buildLink omits remoteScreen, readLink sets boolean false
    const withoutScreen = buildLink({ id: A, name: "Desk", remoteUrl: "https://desk.tail1234.ts.net:8443", remoteScreen: false }, state, B, {}, "/home/me");
    expect(withoutScreen).toEqual({
      v: 1,
      id: A,
      name: "Desk",
      shares: {},
      stopped: [],
      live: {},
      remoteUrl: "https://desk.tail1234.ts.net:8443",
    });
    expect("remoteScreen" in withoutScreen).toBe(false);
    expect(writeLink(file, withoutScreen)).toBe(true);
    expect(readLink(file, A)).toEqual({
      ...withoutScreen,
      remoteScreen: false,
    });

    // Invalid remoteUrl in buildLink drops both remoteUrl and remoteScreen
    const rejected = buildLink({ id: A, name: "Desk", remoteUrl: "https://desk.tail1234.ts.net/#pair=vf_secret", remoteScreen: true }, state, B, {}, "/home/me");
    expect("remoteUrl" in rejected).toBe(false);
    expect("remoteScreen" in rejected).toBe(false);
  });

  it("sanitizes untrusted peer link files on disk", () => {
    const dir = temp();
    const file = path.join(dir, `${B}.json`);

    // Malicious #pair= in peer's raw JSON is stripped along with remoteScreen
    fs.writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        id: B,
        name: "Lap",
        shares: {},
        stopped: [],
        live: {},
        remoteUrl: "https://lap.tail1234.ts.net/#pair=vf_stolen",
        remoteScreen: true,
      }),
    );
    const stripped = readLink(file, B) as LinkFile;
    expect(stripped.remoteUrl).toBeUndefined();
    expect(stripped.remoteScreen).toBeUndefined();

    // Non-boolean remoteScreen with valid remoteUrl becomes false
    fs.writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        id: B,
        name: "Lap",
        shares: {},
        stopped: [],
        live: {},
        remoteUrl: "https://lap.tail1234.ts.net/",
        remoteScreen: "yes",
      }),
    );
    expect(readLink(file, B)).toMatchObject({
      remoteUrl: "https://lap.tail1234.ts.net",
      remoteScreen: false,
    });
  });
});

describe("SyncDesk remoteUrl advertisement and discovery", () => {
  function makeSide(id: string, name: string) {
    const dataRoot = temp();
    const home = temp();
    const state = {
      remote: null as { url: string | null; screen: boolean } | null,
      changes: 0,
    };
    const host: SyncDeskHost = {
      home,
      machineName: () => name,
      addresses: () => ["10.0.0.9:22737"],
      workspaces: () => [] as Workspace[],
      addWorkspace: () => undefined,
      live: () => [] as LiveSession[],
      notify: () => undefined,
      changed: () => {
        state.changes += 1;
      },
      log: () => undefined,
      remoteAccess: () => state.remote,
    };
    const desk = new SyncDesk(dataRoot, host);
    desk.unpairWaitMs = 0;
    const engine = new FakeEngine(id);
    return { id, dataRoot, desk, engine, state };
  }

  async function carry(a: ReturnType<typeof makeSide>, b: ReturnType<typeof makeSide>): Promise<void> {
    await Promise.all([a.desk.settled(), b.desk.settled()]);
    const from = (one: typeof a, other: typeof a) => path.join(one.dataRoot, "sync", "link", shortId(other.id));
    for (const [one, other] of [
      [a, b],
      [b, a],
    ]) {
      const file = path.join(from(one, other), `${one.id}.json`);
      if (!fs.existsSync(file)) continue;
      fs.mkdirSync(from(other, one), { recursive: true });
      fs.copyFileSync(file, path.join(from(other, one), `${one.id}.json`));
      other.desk.onEvent({ type: "item-finished", folder: linkFolderId(a.id, b.id), item: `${one.id}.json`, action: "update", error: null });
    }
    await sleep(280);
    await Promise.all([a.desk.settled(), b.desk.settled()]);
  }

  it("surfaces, updates, and clears remoteUrl and remoteScreen across paired desks", async () => {
    const a = makeSide(A, "Desk");
    const b = makeSide(B, "Lap");
    await a.desk.attach(a.engine);
    await b.desk.attach(b.engine);
    await b.desk.addMachine(a.desk.code(A));
    a.engine.pending.push({ id: B, name: "Lap", address: "10.0.0.7:22737" });
    await a.desk.acceptRequest(B);
    a.engine.links[B] = { connected: true, address: "", lastSeen: "2026-12-07T06:00:00.000Z" };
    b.engine.links[A] = { connected: true, address: "", lastSeen: "2026-12-07T06:00:00.000Z" };
    await carry(a, b);

    expect((await b.desk.view()).machines).toEqual([
      { id: A, name: "Desk", connected: true, lastSeen: "2026-12-07T06:00:00.000Z" },
    ]);

    // Desk turns on Phone & remote with Remote Screen initially off.
    a.state.remote = { url: "https://Desk.Tail1234.ts.net/", screen: false };
    await a.desk.remoteChanged();
    const beforeChanges = b.state.changes;
    await carry(a, b);
    expect(b.state.changes).toBeGreaterThan(beforeChanges);
    expect((await b.desk.view()).machines).toEqual([
      {
        id: A,
        name: "Desk",
        connected: true,
        lastSeen: "2026-12-07T06:00:00.000Z",
        remoteUrl: "https://desk.tail1234.ts.net",
        remoteScreen: false,
      },
    ]);

    // Desk turns on Step 5 (Remote Screen) via settings update (renamed()).
    a.state.remote = { url: "https://desk.tail1234.ts.net", screen: true };
    await a.desk.renamed();
    const beforeScreenChanges = b.state.changes;
    await carry(a, b);
    expect(b.state.changes).toBeGreaterThan(beforeScreenChanges);
    expect((await b.desk.view()).machines[0]).toMatchObject({
      id: A,
      remoteUrl: "https://desk.tail1234.ts.net",
      remoteScreen: true,
    });

    // Desk turns Phone & remote off -> remoteUrl is omitted from link file and cleared on Lap.
    a.state.remote = null;
    a.desk.setLive();
    const beforeClearChanges = b.state.changes;
    await carry(a, b);
    expect(b.state.changes).toBeGreaterThan(beforeClearChanges);
    expect((await b.desk.view()).machines).toEqual([
      { id: A, name: "Desk", connected: true, lastSeen: "2026-12-07T06:00:00.000Z" },
    ]);

    // Re-advertise, verify detach/attach reloads peer remote state from disk, and deleting peer link clears it.
    a.state.remote = { url: "https://desk.tail1234.ts.net", screen: true };
    await a.desk.remoteChanged();
    await carry(a, b);
    expect((await b.desk.view()).machines[0].remoteUrl).toBe("https://desk.tail1234.ts.net");

    b.desk.detach();
    expect((await b.desk.view()).machines[0].remoteUrl).toBeUndefined();
    await b.desk.attach(b.engine);
    expect((await b.desk.view()).machines[0]).toMatchObject({
      remoteUrl: "https://desk.tail1234.ts.net",
      remoteScreen: true,
    });

    const peerNote = path.join(b.dataRoot, "sync", "link", shortId(A), `${A}.json`);
    fs.rmSync(peerNote, { force: true });
    b.desk.onEvent({ type: "item-finished", folder: linkFolderId(A, B), item: `${A}.json`, action: "delete", error: null });
    await sleep(280);
    await b.desk.settled();
    expect((await b.desk.view()).machines[0].remoteUrl).toBeUndefined();

    await b.desk.removeMachine(A);
    expect((await b.desk.view()).machines).toEqual([]);
  });
});

describe("electron Sync Tailscale reach caching", () => {
  function setupSync(initial: {
    syncEnabled?: boolean;
    companionEnabled?: boolean;
    companionPort?: number;
    companionScreen?: boolean;
    strictOffline?: boolean;
  }) {
    const dataRoot = temp();
    fs.mkdirSync(path.join(dataRoot, "sync"), { recursive: true });
    fs.writeFileSync(
      path.join(dataRoot, "sync", "state.json"),
      JSON.stringify({ machines: [{ id: B, name: "Lap", addresses: [] }], shares: [], stopped: {}, ignored: [] }),
    );
    vi.stubEnv("VIBEFORGE_SYNCTHING", process.execPath);
    const settings = {
      sync: { enabled: initial.syncEnabled ?? true, name: "Desk" },
      companion: {
        enabled: initial.companionEnabled ?? false,
        port: initial.companionPort ?? 4317,
        screen: initial.companionScreen ?? false,
      },
      security: { strictOffline: initial.strictOffline ?? false },
      notify: false,
      defaultEngine: "claude",
    };
    const service = {
      getSettings: () => settings,
      emit: vi.fn(),
      listWorkspaces: () => ({ workspaces: [] }),
      listLive: () => [],
      listAgents: () => [],
      listSkills: () => [],
      listEngines: () => [],
    };
    const ctx = {
      service,
      roots: { dataRoot },
      appRoot: dataRoot,
      log: { info: vi.fn(), warn: vi.fn() },
      words: { coreText: (text: string) => text },
    } as never;
    const noteFile = path.join(dataRoot, "sync", "link", B.slice(0, 7), `${A}.json`);
    const readNote = () => JSON.parse(fs.readFileSync(noteFile, "utf8")) as LinkFile;
    return { sync: new Sync(ctx, vi.fn()), settings, readNote };
  }

  it("polls phoneReach calmly when Phone & remote is on, and clears without spawning tailscale when turned off or offline", async () => {
    vi.useFakeTimers();
    const { sync, settings, readNote } = setupSync({ syncEnabled: true, companionEnabled: false });

    // Companion off initially: never calls phoneReach.
    await sync.apply();
    expect(reachMock).not.toHaveBeenCalled();
    expect(readNote().remoteUrl).toBeUndefined();

    // Turn Phone & remote on: immediate probe + writes validated URL to link file.
    settings.companion.enabled = true;
    await sync.apply();
    await vi.advanceTimersByTimeAsync(10);
    expect(reachMock).toHaveBeenCalledTimes(1);
    expect(reachMock).toHaveBeenLastCalledWith(4317);
    expect(readNote()).toMatchObject({
      remoteUrl: "https://desk.tail1234.ts.net",
    });
    expect(readNote().remoteScreen).toBeUndefined();

    // Calling sync.view() reads cached state and does NOT spam tailscale.
    await sync.view();
    await sync.view();
    expect(reachMock).toHaveBeenCalledTimes(1);

    // Calm 30s refresh picks up a newly changed Tailscale Serve port.
    reachMock.mockResolvedValueOnce({
      tailscale: "on",
      name: "desk.tail1234.ts.net",
      url: "https://desk.tail1234.ts.net:8443",
      funnel: false,
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reachMock).toHaveBeenCalledTimes(2);
    expect(readNote().remoteUrl).toBe("https://desk.tail1234.ts.net:8443");

    // Toggle Remote Screen on: updates remoteScreen in link file.
    settings.companion.screen = true;
    await sync.apply();
    await vi.advanceTimersByTimeAsync(10);
    expect(readNote()).toMatchObject({
      remoteUrl: "https://desk.tail1234.ts.net",
      remoteScreen: true,
    });

    // Turn Phone & remote off: immediately clears advertised URL WITHOUT spawning tailscale, and stops timer.
    const callsBeforeOff = reachMock.mock.calls.length;
    settings.companion.enabled = false;
    await sync.apply();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reachMock).toHaveBeenCalledTimes(callsBeforeOff);
    expect(readNote().remoteUrl).toBeUndefined();
    expect(readNote().remoteScreen).toBeUndefined();

    // Turn Phone & remote back on, survive a transient phoneReach error, then engage Strict Offline.
    settings.companion.enabled = true;
    await sync.apply();
    await vi.advanceTimersByTimeAsync(10);
    expect(readNote().remoteUrl).toBe("https://desk.tail1234.ts.net");

    reachMock.mockRejectedValueOnce(new Error("tailscale daemon restarting"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(readNote().remoteUrl).toBeUndefined();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(readNote().remoteUrl).toBe("https://desk.tail1234.ts.net");

    const callsBeforeOffline = reachMock.mock.calls.length;
    settings.security.strictOffline = true;
    await sync.apply();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reachMock).toHaveBeenCalledTimes(callsBeforeOffline);
    expect(readNote().remoteUrl).toBeUndefined();

    await sync.stop();
  });

  it("probes on initial start when Phone & remote is already on, deduplicates in-flight probes, and drops stale results", async () => {
    vi.useFakeTimers();
    let resolveSlow: (value: { tailscale: "on"; name: string; url: string | null; funnel: boolean }) => void = () => undefined;
    reachMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlow = resolve;
        }),
    );

    const { sync, settings, readNote } = setupSync({ syncEnabled: true, companionEnabled: true, companionScreen: true });
    await sync.apply();
    expect(reachMock).toHaveBeenCalledTimes(1);

    // A second apply() while the same port's probe is still in flight does not spawn a duplicate tailscale call.
    await sync.apply();
    expect(reachMock).toHaveBeenCalledTimes(1);

    // Turning companion off before the slow probe finishes discards its late result.
    settings.companion.enabled = false;
    await sync.apply();
    resolveSlow({ tailscale: "on", name: "desk.tail1234.ts.net", url: "https://desk.tail1234.ts.net", funnel: false });
    await vi.advanceTimersByTimeAsync(10);
    expect(readNote().remoteUrl).toBeUndefined();

    // Turn companion back on, then simulate unexpected Syncthing exit: reach timer stops cleanly.
    settings.companion.enabled = true;
    await sync.apply();
    await vi.advanceTimersByTimeAsync(10);
    expect(readNote().remoteUrl).toBe("https://desk.tail1234.ts.net");
    const callsBeforeExit = reachMock.mock.calls.length;
    startedEngines[0]?.onExit?.("exited unexpectedly");
    await sync.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(reachMock).toHaveBeenCalledTimes(callsBeforeExit);
  });
});
