import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  deviceFor,
  deviceKeyHash,
  newCompanionToken,
  newDeviceKey,
} from "../../src/core/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import { OP_RGBA, type ScreenStatus } from "../../src/core/companion-screen.js";
import { LogFile } from "../../src/core/log.js";
import { RFB_SEC_NONE } from "../../src/core/rfb-client.js";
import { TeamService } from "../../src/core/team-service.js";
import type { CompanionDevice, Topic } from "../../src/core/types.js";
import type { Deleted, Method } from "../../src/shared/api.js";
import { KEY } from "../../src/shared/keysyms.js";
import {
  SCREEN_BTN_LEFT,
  unpackScreenOps,
  type RemoteMachine,
  type RemoteScreenEvent,
} from "../../src/shared/remote.js";
import { KEYRING_TOKEN_SENTINEL, SECURITY_ERRORS } from "../../src/shared/security.js";

const preloadExposed = new Map<string, unknown>();
const ipcRendererBus = new EventEmitter();
const willQuitListeners: Array<(event: { preventDefault(): void }) => void> = [];

vi.mock("electron", () => {
  const mkImage = () => {
    const img = {
      isEmpty: () => false,
      toBitmap: () => Buffer.alloc(32 * 32 * 4),
      resize: () => img,
    };
    return img;
  };
  return {
    app: {
      getVersion: () => "3.25.0",
      getLocale: () => "en-US",
      on: (event: string, fn: (...args: unknown[]) => void) => {
        if (event === "will-quit") willQuitListeners.push(fn as (event: { preventDefault(): void }) => void);
      },
      once: () => undefined,
      quit: () => undefined,
      whenReady: async () => undefined,
      commandLine: { getSwitchValue: () => "headless" },
    },
    contextBridge: {
      exposeInMainWorld: (key: string, api: unknown) => {
        preloadExposed.set(key, api);
      },
    },
    ipcRenderer: {
      invoke: vi.fn(async (_channel: string, method: string, ...args: unknown[]) => ({ method, args })),
      on: (channel: string, handler: (...args: unknown[]) => void) => {
        ipcRendererBus.on(channel, handler);
      },
      removeListener: (channel: string, handler: (...args: unknown[]) => void) => {
        ipcRendererBus.removeListener(channel, handler);
      },
    },
    webUtils: {
      getPathForFile: () => "/tmp/dropped.txt",
    },
    powerMonitor: {
      on: () => undefined,
    },
    clipboard: { writeText: () => undefined, readText: () => "", read: async () => [] },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
    ipcMain: { handle: () => undefined },
    shell: { openExternal: async () => undefined, openPath: async () => "" },
    session: { fromPartition: () => ({ clearStorageData: async () => undefined, clearCache: async () => undefined, clearAuthCache: async () => undefined }) },
    nativeImage: { createFromPath: () => mkImage(), createFromBitmap: () => mkImage() },
    Menu: { buildFromTemplate: (template: unknown) => template },
    Tray: class {
      on(): void {}
      destroy(): void {}
      setImage(): void {}
      setToolTip(): void {}
      setContextMenu(): void {}
    },
    Notification: class extends EventEmitter {
      static isSupported = () => true;
      show(): void {}
    },
    WebContentsView: class {},
  };
});

const { Keyring, KEYRING_FILE, REMOTE_MACHINE_KEY_PREFIX, remoteMachineKeyName } = await import("../../electron/keyring.js");
const { MainContext } = await import("../../electron/main-context.js");
const { SecurityController, isIpcAllowedWhileLocked } = await import("../../electron/security.js");
const { SystemAuth } = await import("../../electron/system-auth.js");
const { DELETE_GRACE_MS, REMOTE_UNDO_PREFIX, RemoteController } = await import("../../electron/remote.js");
const { createIpcDispatcher } = await import("../../electron/ipc.js");
const { Quit } = await import("../../electron/quit.js");

const ALL_REMOTE_METHODS: readonly Method[] = [
  "remote.list",
  "remote.probe",
  "remote.pair",
  "remote.rename",
  "remote.remove",
  "remote.desk",
  "remote.session",
  "remote.sessionSend",
  "remote.sessionStop",
  "remote.sessionKey",
  "remote.launch",
  "remote.orchestratorGet",
  "remote.orchestratorAsk",
  "remote.orchestratorRun",
  "remote.orchestratorCancel",
  "remote.orchestratorStop",
  "remote.orchestratorClear",
  "remote.screenOpen",
  "remote.screenClose",
  "remote.screenPointer",
  "remote.screenKey",
  "remote.screenControl",
];

/** Minimal local RFB 3.8 mock TCP server so Companion's real `ScreenBridge` + `RfbClient` stream end-to-end. */
function startMockRfbServer(width = 320, height = 200): Promise<{
  port: number;
  pointers: Array<{ buttons: number; x: number; y: number }>;
  keys: Array<{ down: boolean; keysym: number }>;
  clipboards: string[];
  sendServerClipboard: (text: string) => void;
  close: () => Promise<void>;
}> {
  const pointers: Array<{ buttons: number; x: number; y: number }> = [];
  const keyLog: Array<{ down: boolean; keysym: number }> = [];
  const clipboards: string[] = [];
  let activeSocket: net.Socket | null = null;

  const sendRawRect = (sock: net.Socket, x: number, y: number, w: number, h: number, rgba: Buffer) => {
    const header = Buffer.alloc(16);
    header[0] = 0;
    header[1] = 0;
    header.writeUInt16BE(1, 2);
    header.writeUInt16BE(x, 4);
    header.writeUInt16BE(y, 6);
    header.writeUInt16BE(w, 8);
    header.writeUInt16BE(h, 10);
    header.writeInt32BE(0, 12);
    sock.write(Buffer.concat([header, rgba]));
  };

  const sendServerClipboard = (text: string) => {
    if (!activeSocket || activeSocket.destroyed) return;
    const bytes = Buffer.from(text, "latin1");
    const head = Buffer.alloc(8);
    head[0] = 3;
    head.writeUInt32BE(bytes.length, 4);
    activeSocket.write(Buffer.concat([head, bytes]));
  };

  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => undefined);
    activeSocket = sock;
    let stage: "version" | "sec" | "init" | "ready" = "version";
    let buf: Buffer = Buffer.alloc(0);

    sock.write("RFB 003.008\n");

    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (stage === "version") {
          if (buf.length < 12) return;
          buf = buf.subarray(12);
          stage = "sec";
          sock.write(Buffer.from([1, RFB_SEC_NONE]));
          continue;
        }
        if (stage === "sec") {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          stage = "init";
          const ok = Buffer.alloc(4);
          ok.writeUInt32BE(0, 0);
          sock.write(ok);
          continue;
        }
        if (stage === "init") {
          if (buf.length < 1) return;
          buf = buf.subarray(1);
          stage = "ready";
          const init = Buffer.alloc(24 + 4);
          init.writeUInt16BE(width, 0);
          init.writeUInt16BE(height, 2);
          init[4] = 32;
          init[5] = 24;
          init.writeUInt32BE(4, 20);
          init.write("mock", 24, "ascii");
          sock.write(init);
          continue;
        }
        const msgType = buf[0];
        if (msgType === 0) {
          if (buf.length < 20) return;
          buf = buf.subarray(20);
          continue;
        }
        if (msgType === 2) {
          if (buf.length < 4) return;
          const n = buf.readUInt16BE(2);
          if (buf.length < 4 + n * 4) return;
          buf = buf.subarray(4 + n * 4);
          continue;
        }
        if (msgType === 3) {
          if (buf.length < 10) return;
          buf = buf.subarray(10);
          const pixel = Buffer.from([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 100, 110, 120, 255]);
          sendRawRect(sock, 0, 0, 2, 2, pixel);
          continue;
        }
        if (msgType === 4) {
          if (buf.length < 8) return;
          keyLog.push({ down: buf[1] !== 0, keysym: buf.readUInt32BE(4) });
          buf = buf.subarray(8);
          continue;
        }
        if (msgType === 5) {
          if (buf.length < 6) return;
          pointers.push({
            buttons: buf[1],
            x: buf.readUInt16BE(2),
            y: buf.readUInt16BE(4),
          });
          buf = buf.subarray(6);
          continue;
        }
        if (msgType === 6) {
          if (buf.length < 8) return;
          const len = buf.readUInt32BE(4);
          if (buf.length < 8 + len) return;
          clipboards.push(buf.subarray(8, 8 + len).toString("utf8"));
          buf = buf.subarray(8 + len);
          continue;
        }
        return;
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        pointers,
        keys: keyLog,
        clipboards,
        sendServerClipboard,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 4000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("Timed out waiting for condition.");
}

function minimalActions(extra: Partial<CompanionActions> = {}): CompanionActions {
  return {
    desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
    session: async ({ ptyId, runId }) => ({
      ptyId,
      runId,
      title: "",
      detail: "",
      state: "done",
      changes: "",
      screen: "",
      canSend: false,
      stop: null,
      keys: false,
    }),
    send: async () => ({ working: false, ptyId: "p", runId: "r" }),
    stop: async () => undefined,
    key: async () => undefined,
    launch: async () => ({ ptyId: "p", runId: "r" }),
    plans: async () => null,
    hear: async () => ({ text: "", empty: null }),
    orchestrator: {
      view: () => ({
        engineId: "claude",
        engineReady: true,
        mode: "go",
        thinking: false,
        earlier: 0,
        turns: [],
        planners: [],
        engines: [],
        workspaces: [],
        running: [],
        hear: false,
        screen: false,
      }),
      ask: () => undefined,
      stopThinking: () => undefined,
      clear: () => undefined,
      run: async () => undefined,
      cancel: () => undefined,
      editStep: () => undefined,
      removeStep: () => undefined,
      settings: () => undefined,
    },
    ...extra,
  };
}

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vf-elec-remote-"));
  ipcRendererBus.removeAllListeners();
  willQuitListeners.length = 0;
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function makeRemoteHarness(opts: { keyringAvailable?: boolean; deleteGraceMs?: number; includeRemoteInIpc?: boolean } = {}) {
  const configRoot = path.join(scratch, "config");
  const dataRoot = path.join(scratch, "data");
  fs.mkdirSync(configRoot, { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });
  const log = new LogFile(path.join(dataRoot, "logs", "vibeforge.log"));
  let now = 1_700_000_000_000;
  let idleSeconds = 0;

  const sentEvents: Array<{ channel: string; payload: unknown }> = [];
  const emittedTopics: Topic[][] = [];

  const service = new TeamService({
    configRoot,
    dataRoot,
    appStartedAt: new Date(now),
    now: () => new Date(now),
    host: {
      spawn: async () => ({ ptyId: "p-1", pid: 100 }),
      send: async () => undefined,
      write: async () => undefined,
      screen: async () => "",
      foreground: async () => ({ known: false, argv: null, cwd: null }),
      kill: async () => undefined,
      record: async () => undefined,
      resolveBin: () => null,
      logDiagnostics: () => undefined,
      logWarn: () => undefined,
      notify: () => undefined,
      finished: () => undefined,
      snapshotGit: async () => "",
      gitHead: async () => null,
    },
  });
  service.onChange((topics) => emittedTopics.push(topics));

  const keyring = new Keyring({ configRoot, platform: "linux" });
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString: (text: string) => Buffer.from(`sealed:${text}`, "utf8"),
    decryptString: (buf: Buffer) => buf.toString("utf8").replace(/^sealed:/, ""),
  };
  if (opts.keyringAvailable !== false) {
    keyring.initialize(safeStorage);
  } else {
    keyring.initialize(null);
  }

  const systemAuth = new SystemAuth({
    platform: "linux",
    env: {},
    resolveBin: () => null,
    now: () => now,
  });

  const ctx = new MainContext({
    roots: { configRoot, dataRoot },
    log,
    supervisor: {
      running: true,
      runtime: null,
      shutdown: async () => undefined,
      write: async () => undefined,
      send: async () => undefined,
      resize: async () => undefined,
      snapshot: async () => ({ ansi: "", plain: "", seq: 0, cols: 80, rows: 24, alive: true }),
    } as never,
    words: {
      language: "en",
      say: (key: string) => key,
      count: (_base: string, n: number) => String(n),
      coreText: (s: string) => s,
    } as never,
    appRoot: scratch,
    install: "checkout",
    palette: { name: "omarchy", background: "#000000" } as never,
  });
  ctx.service = service;
  ctx.win = {
    isDestroyed: () => false,
    webContents: {
      send: (channel: string, payload: unknown) => {
        sentEvents.push({ channel, payload });
      },
    },
  } as never;

  const remote = new RemoteController({
    configRoot,
    version: () => "3.25.0",
    machineName: () => service.getSettings().sync.name.trim() || "laptop-arch",
    language: () => service.getSettings().language,
    keyring,
    isStrictOffline: () => security.isStrictOffline(),
    onAudit: (event) => void security.audit(event),
    onChange: () => service.emit("remote"),
    onScreenEvent: (event) => ctx.send("remote-screen", event),
    deleteGraceMs: opts.deleteGraceMs ?? DELETE_GRACE_MS,
    now: () => new Date(now),
  });

  const security = new SecurityController({
    configRoot,
    dataRoot,
    getSettings: () => service.getSettings(),
    saveSettings: (patch) => service.saveSettings(patch),
    writeSettingsRaw: (next) => service.store.writeSettings(next),
    emitTopics: (...topics) => service.emit(...topics),
    pushLockState: (state) => ctx.send("security-lock", state),
    closeRemoteScreens: (reason) => remote.closeAllScreens(reason),
    getSystemIdleTime: () => idleSeconds,
    keyring,
    systemAuth,
    now: () => now,
  });
  ctx.setLockCheck(() => security.isLocked());

  const dispatch = createIpcDispatcher(ctx, {
    host: { error: null } as never,
    stats: {} as never,
    tray: { autostart: false, setAutostart: () => undefined, sync: () => undefined, attention: () => undefined, checkHost: async () => true } as never,
    updater: { get: () => ({ current: "3.25.0", latest: null, available: false, checking: false, checkedAt: null, error: null, install: "checkout", command: null, between: [], goBack: null }), check: async () => ({}) } as never,
    voice: { status: () => ({}), startDownload: () => undefined, dispose: () => undefined } as never,
    call: { get: () => ({}) } as never,
    dock: { show: () => undefined, hide: () => undefined, release: () => undefined, capture: async () => null, command: () => undefined } as never,
    sync: { view: async () => ({ available: true, enabled: false, running: false, error: null, engineVersion: "", firewall: null, me: null, machines: [], requests: [], shares: [], offers: [], conflicts: [] }) } as never,
    notify: () => undefined,
    refreshPalette: () => undefined,
    security,
    ...(opts.includeRemoteInIpc === false ? {} : { remote }),
  });

  return {
    configRoot,
    dataRoot,
    service,
    keyring,
    safeStorage,
    security,
    remote,
    ctx,
    dispatch,
    sentEvents,
    emittedTopics,
    setIdleSeconds: (sec: number) => {
      idleSeconds = sec;
    },
    advanceMs: (ms: number) => {
      now += ms;
    },
  };
}

describe("electron/keyring.ts remoteMachineKeyName & electron/preload.ts remote-screen event", () => {
  it("validates safe machine IDs in remoteMachineKeyName and rejects unsafe keys", () => {
    expect(REMOTE_MACHINE_KEY_PREFIX).toBe("remote.key.");
    expect(remoteMachineKeyName("a1b2c3d4e5f60718")).toBe("remote.key.a1b2c3d4e5f60718");
    expect(remoteMachineKeyName("  desk_box-01  ")).toBe("remote.key.desk_box-01");

    for (const bad of ["", "   ", "../etc/passwd", "desk.tail.ts.net", "a/b", "has space", "a".repeat(65)]) {
      expect(() => remoteMachineKeyName(bad), bad).toThrow(/Invalid remote machine id/);
    }
  });

  it("exposes remote-screen in preload EVENTS and forwards vf:remote-screen events", async () => {
    (globalThis as { window?: unknown }).window = { addEventListener: () => undefined };
    await import("../../electron/preload.js");

    const bridge = preloadExposed.get("vibeforge") as {
      on(event: string, listener: (payload: unknown) => void): () => void;
    };
    expect(bridge).toBeTruthy();

    const received: RemoteScreenEvent[] = [];
    const unsubscribe = bridge.on("remote-screen", (payload) => received.push(payload as RemoteScreenEvent));

    const sample: RemoteScreenEvent = {
      sessionId: "sess-1",
      machineId: "mach-1",
      kind: "clipboard",
      text: "hello from remote",
    };
    ipcRendererBus.emit("vf:remote-screen", {}, sample);
    expect(received).toEqual([sample]);

    unsubscribe();
    ipcRendererBus.emit("vf:remote-screen", {}, sample);
    expect(received).toHaveLength(1);

    expect(() => bridge.on("not-a-real-event", () => undefined)).toThrow(/Unknown event/);
  });
});

describe("RemoteController, Keyring sealing, 22 IPC methods, Undo/Purge, and Security Lifecycle", () => {
  it("seals remote keys in OS Keyring, drives all 22 remote.* IPC methods, streams screen frames, audits, and handles 35s undo + purge", async () => {
    const h = makeRemoteHarness({ keyringAvailable: true, deleteGraceMs: 60 });
    h.service.saveSettings({ sync: { enabled: false, name: "LoneFox Laptop" }, language: "en" });

    const rfb = await startMockRfbServer(640, 400);
    const token = newCompanionToken();
    const devices: CompanionDevice[] = [];

    let remoteLocked = false;
    let remoteReadOnly = false;
    let screenEnabled = true;
    let sessionBusy = true;
    let activeWorkspace = 1;

    const sentPrompts: Array<{ ptyId: string; runId: string; text: string; force: boolean }> = [];
    const stoppedPtys: string[] = [];
    const pressedKeys: Array<{ ptyId: string; key: string }> = [];
    const launched: Array<{ workspaceId: string; agentId: string; engineId: string; prompt: string }> = [];
    const orchCalls: Array<{ op: string; arg?: unknown }> = [];
    const powerActions: string[] = [];
    let focusedCount = 0;

    const screenStatus = (): ScreenStatus => {
      if (!screenEnabled) {
        return {
          available: false,
          reason: "off",
          monitors: [],
          activeMonitor: "",
          workspaces: [],
          activeWorkspace: null,
          canSwitchWorkspace: false,
          canFocusApp: false,
          canPower: false,
        };
      }
      return {
        available: true,
        compositor: "Hyprland",
        monitors: [
          { name: "DP-1", width: 640, height: 400, focused: true },
          { name: "HDMI-A-1", width: 1920, height: 1080, focused: false },
        ],
        activeMonitor: "DP-1",
        workspaces: [
          { id: 1, name: "1", monitor: "DP-1", windows: 2, active: activeWorkspace === 1 },
          { id: 2, name: "2", monitor: "DP-1", windows: 1, active: activeWorkspace === 2 },
        ],
        activeWorkspace,
        canSwitchWorkspace: true,
        canFocusApp: true,
        canPower: true,
      };
    };

    const actions: CompanionActions = minimalActions({
      desk: () => ({
        nudges: ["Keep going."],
        agents: [{ id: "atlas", name: "Atlas", engine: "Claude", workspaceIds: ["ws1"] }],
        engines: [{ id: "claude", label: "Claude Code" }],
        workspaces: [
          {
            id: "ws1",
            name: "VibeForge",
            path: "/home/dev/VibeForge",
            folder: "VibeForge",
            sessions: [
              {
                ptyId: "pty-1",
                runId: "run-1",
                title: "Implement Remote IPC",
                detail: "Claude Code",
                state: sessionBusy ? "working" : "waiting",
                startedAt: "2026-12-07T06:00:00.000Z",
                endedAt: null,
                changes: "3 files changed",
                alsoHere: [],
              },
            ],
          },
        ],
      }),
      session: async ({ ptyId, runId }) => ({
        ptyId: ptyId || "pty-1",
        runId: runId || "run-1",
        title: "Implement Remote IPC",
        detail: "Claude Code",
        state: sessionBusy ? "working" : "waiting",
        changes: "3 files changed",
        screen: "Proceed? (y/n)",
        canSend: true,
        stop: "end",
        keys: true,
      }),
      send: async (input) => {
        if (sessionBusy && !input.force) return { working: true };
        sentPrompts.push({ ptyId: input.ptyId, runId: input.runId, text: input.text, force: Boolean(input.force) });
        return { working: false, ptyId: input.ptyId || "pty-1", runId: input.runId || "run-1" };
      },
      key: async (input) => {
        pressedKeys.push(input);
      },
      stop: async (ptyId) => {
        stoppedPtys.push(ptyId);
      },
      launch: async (input) => {
        launched.push(input);
        return { ptyId: "pty-2", runId: "run-2" };
      },
      orchestrator: {
        view: () => ({
          engineId: "claude",
          engineReady: true,
          mode: "go",
          thinking: false,
          earlier: 0,
          turns: [],
          planners: [{ id: "claude", label: "Claude Code", available: true }],
          engines: [{ id: "claude", label: "Claude Code", available: true }],
          workspaces: [{ id: "ws1", name: "VibeForge" }],
          running: [],
          hear: false,
          screen: true,
        }),
        ask: (text, images) => {
          orchCalls.push({ op: "ask", arg: { text, images } });
        },
        run: async (turnId) => {
          orchCalls.push({ op: "run", arg: turnId });
        },
        cancel: (turnId) => {
          orchCalls.push({ op: "cancel", arg: turnId });
        },
        stopThinking: () => {
          orchCalls.push({ op: "stop" });
        },
        clear: () => {
          orchCalls.push({ op: "clear" });
        },
        editStep: () => undefined,
        removeStep: () => undefined,
        settings: () => undefined,
      },
      screen: {
        status: async () => screenStatus(),
        open: async () => ({
          target: { host: "127.0.0.1", port: rfb.port },
          status: screenStatus(),
          release: () => undefined,
        }),
        switchWorkspace: async (id) => {
          activeWorkspace = id;
          return screenStatus();
        },
        focusApp: async () => {
          focusedCount += 1;
          return screenStatus();
        },
        power: async (action) => {
          powerActions.push(action);
        },
      },
    });

    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.resolve("companion"),
      icon: null,
      computer: () => "Home Studio",
      version: "3.25.0",
      screenOn: () => screenEnabled,
      paused: () => remoteLocked,
      readOnly: () => remoteReadOnly,
      actions,
      devices: {
        find: (key) => deviceFor(devices, key),
        count: () => devices.length,
        add: (name) => {
          const key = newDeviceKey();
          devices.push({ id: `dev-${devices.length + 1}`, hash: deviceKeyHash(key), name, addedAt: new Date().toISOString() });
          return key;
        },
        has: (id) => devices.some((d) => d.id === id),
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      expect(await h.dispatch("remote.list")).toEqual([]);

      // Wrong pairing code fails & writes a failed remote-pair audit event
      await expect(h.dispatch("remote.pair", { address: baseUrl, code: "vf_wrong_code" })).rejects.toThrow();
      const failedPairAudit = h.security.auditList({ category: "phone" }).find((e) => e.action === "remote-pair");
      expect(failedPairAudit?.outcome).toBe("failed");

      // Valid pairing via full #pair= link
      const paired = (await h.dispatch("remote.pair", {
        address: `${baseUrl}/#pair=${token}`,
        syncDeviceId: "SYNC-STUDIO",
      })) as RemoteMachine;
      expect(paired.name).toBe("Home Studio");
      expect(paired.syncDeviceId).toBe("SYNC-STUDIO");
      expect(paired.state).toBe("working");
      expect(paired.workingCount).toBe(1);
      expect(paired.screenAvailable).toBe(true);
      expect(paired.version).toBe("3.25.0");

      // Remote host recognized our User-Agent `VibeForgeDesktop/3.25.0 (LoneFox Laptop)`
      expect(devices[0]?.name).toBe("VibeForge (LoneFox Laptop)");

      // Key is sealed in OS Keyring (`keyring.json`) under `remote.key.<id>` and NEVER stored plaintext in `remote.json`
      const remoteJson = fs.readFileSync(path.join(h.configRoot, "remote.json"), "utf8");
      expect(remoteJson).toContain(KEYRING_TOKEN_SENTINEL);
      expect(remoteJson).not.toContain("vfd_");
      expect(h.keyring.status().storedKeys).toContain(remoteMachineKeyName(paired.id));
      expect(h.keyring.getSecret(remoteMachineKeyName(paired.id))).toMatch(/^vfd_[0-9a-f]{48}$/);

      // Audit recorded successful remote-pair
      const okPairAudit = h.security.auditList({ category: "phone" }).find((e) => e.action === "remote-pair" && e.outcome === "ok");
      expect(okPairAudit?.summary).toContain("Home Studio");

      // Emitted "remote" topic
      expect(h.emittedTopics.some((t) => t.includes("remote"))).toBe(true);

      // Rename
      const renamed = (await h.dispatch("remote.rename", paired.id, "Studio Rig")) as RemoteMachine;
      expect(renamed.name).toBe("Studio Rig");

      // Probe single machine after session transitions to waiting
      sessionBusy = false;
      const probed = (await h.dispatch("remote.probe", paired.id)) as RemoteMachine[];
      expect(probed[0]?.state).toBe("waiting");
      expect(probed[0]?.waitingCount).toBe(1);

      // Desk, Session, Send (409 busy vs forced/normal), Key, Stop, Launch
      const desk = await h.dispatch("remote.desk", paired.id);
      expect(desk).toMatchObject({ version: "3.25.0" });
      const sess = await h.dispatch("remote.session", paired.id, { ptyId: "pty-1", runId: "run-1" });
      expect(sess).toMatchObject({ ptyId: "pty-1", screen: "Proceed? (y/n)" });

      sessionBusy = true;
      expect(await h.dispatch("remote.sessionSend", paired.id, { ptyId: "pty-1", runId: "run-1", text: "continue" })).toEqual({ working: true });
      expect(await h.dispatch("remote.sessionSend", paired.id, { ptyId: "pty-1", runId: "run-1", text: "continue", force: true })).toEqual({
        working: false,
        ptyId: "pty-1",
        runId: "run-1",
      });
      expect(sentPrompts).toHaveLength(1);

      await h.dispatch("remote.sessionKey", paired.id, { ptyId: "pty-1", key: "enter" });
      expect(pressedKeys).toEqual([{ ptyId: "pty-1", key: "enter" }]);

      await h.dispatch("remote.sessionStop", paired.id, "pty-1");
      expect(stoppedPtys).toEqual(["pty-1"]);

      expect(
        await h.dispatch("remote.launch", paired.id, { workspaceId: "ws1", agentId: "atlas", engineId: "claude", prompt: "Ship it" }),
      ).toEqual({ ptyId: "pty-2", runId: "run-2" });
      expect(launched).toHaveLength(1);

      // Remote Viby (Orchestrator)
      expect(await h.dispatch("remote.orchestratorGet", paired.id)).toMatchObject({ engineId: "claude" });
      await h.dispatch("remote.orchestratorAsk", paired.id, "Check status", ["data:image/png;base64,AAAA"]);
      await h.dispatch("remote.orchestratorRun", paired.id, "turn-1");
      await h.dispatch("remote.orchestratorCancel", paired.id, "turn-2");
      await h.dispatch("remote.orchestratorStop", paired.id);
      await h.dispatch("remote.orchestratorClear", paired.id);
      expect(orchCalls.map((c) => c.op)).toEqual(["ask", "run", "cancel", "stop", "clear"]);

      // 423 locked state update on REST calls
      remoteLocked = true;
      await expect(h.dispatch("remote.desk", paired.id)).rejects.toThrow();
      expect(((await h.dispatch("remote.list")) as RemoteMachine[])[0]?.state).toBe("locked");
      remoteLocked = false;
      await h.dispatch("remote.probe");
      expect(((await h.dispatch("remote.list")) as RemoteMachine[])[0]?.state).toBe("working");

      // Screen stream over WebSocket -> forwards vf:remote-screen events
      const { sessionId } = (await h.dispatch("remote.screenOpen", paired.id, { output: "DP-1", quality: 6 })) as { sessionId: string };
      expect(sessionId).toBeTruthy();
      expect(h.remote.openScreenCount).toBe(1);
      expect(h.security.auditList({ category: "phone" }).some((e) => e.action === "remote-screen-open" && e.outcome === "ok")).toBe(true);

      const screenEvents = () =>
        h.sentEvents.filter((e) => e.channel === "vf:remote-screen").map((e) => e.payload as RemoteScreenEvent);

      // Wait for initial info + committed binary frame
      await waitFor(() => screenEvents().some((e) => e.kind === "info"));
      const frameEv = await waitFor(() => screenEvents().find((e) => e.kind === "frame"));
      if (frameEv.kind === "frame") {
        const ops = unpackScreenOps(frameEv.data);
        expect(ops.length).toBeGreaterThanOrEqual(2);
        expect(ops.some((op) => op[0] === OP_RGBA)).toBe(true);
      }

      // Pointer, Key, and Controls (clipboard, workspace, focus-vibeforge, quality, refresh, 2-step power)
      await h.dispatch("remote.screenPointer", sessionId, SCREEN_BTN_LEFT, 120, 80);
      await h.dispatch("remote.screenKey", sessionId, true, KEY.SUPER_L);
      await h.dispatch("remote.screenKey", sessionId, false, KEY.SUPER_L);
      await waitFor(() => rfb.pointers.length > 0 && rfb.keys.length >= 2);
      expect(rfb.pointers[0]).toEqual({ buttons: SCREEN_BTN_LEFT, x: 120, y: 80 });
      expect(rfb.keys[0]).toEqual({ down: true, keysym: KEY.SUPER_L });

      await h.dispatch("remote.screenControl", sessionId, { type: "clipboard", text: "from-laptop" });
      await waitFor(() => rfb.clipboards.includes("from-laptop"));

      rfb.sendServerClipboard("from-studio");
      await waitFor(() => screenEvents().some((e) => e.kind === "clipboard" && e.text === "from-studio"));

      await h.dispatch("remote.screenControl", sessionId, { type: "workspace", id: 2 });
      await h.dispatch("remote.screenControl", sessionId, { type: "focus-vibeforge" });
      await h.dispatch("remote.screenControl", sessionId, { type: "quality", quality: 9 });
      await h.dispatch("remote.screenControl", sessionId, { type: "refresh" });
      await waitFor(() => activeWorkspace === 2 && focusedCount === 1);

      // 2-step power action + audit logging
      await h.dispatch("remote.screenControl", sessionId, { type: "power", action: "lock" });
      const confirmEv = await waitFor(() => screenEvents().find((e) => e.kind === "power-confirm"));
      expect(confirmEv.kind).toBe("power-confirm");
      if (confirmEv.kind === "power-confirm") {
        await h.dispatch("remote.screenControl", sessionId, { type: "power", action: "lock", confirm: confirmEv.token });
      }
      await waitFor(() => screenEvents().some((e) => e.kind === "power-result" && e.ok));
      expect(powerActions).toEqual(["lock"]);
      const powerAudits = h.security.auditList({ category: "phone" }).filter((e) => e.action === "remote-screen-power");
      expect(powerAudits.length).toBe(2);

      await h.dispatch("remote.screenClose", sessionId);
      expect(h.remote.openScreenCount).toBe(0);

      // Remove while a screen stream is open closes the stream, audits remote-unpair, and returns `remote_<hex>` undo token
      await h.dispatch("remote.screenOpen", paired.id);
      expect(h.remote.openScreenCount).toBe(1);
      const deleted = (await h.dispatch("remote.remove", paired.id)) as Deleted;
      expect(h.remote.openScreenCount).toBe(0);
      expect(deleted.undo.startsWith(REMOTE_UNDO_PREFIX)).toBe(true);
      expect(await h.dispatch("remote.list")).toEqual([]);
      expect(h.security.auditList({ category: "phone" }).some((e) => e.action === "remote-unpair")).toBe(true);
      // Key is still in keyring during the undo grace window
      expect(h.keyring.getSecret(remoteMachineKeyName(paired.id))).toBeTruthy();

      // Undo restores machine + key
      await h.dispatch("undo.delete", deleted.undo);
      expect(((await h.dispatch("remote.list")) as RemoteMachine[])[0]?.id).toBe(paired.id);
      expect(h.remote.store.getKey(paired.id)).toMatch(/^vfd_/);

      // Using the same undo token again throws canonical error, and non-remote tokens delegate to TeamService.undoDelete
      await expect(h.dispatch("undo.delete", deleted.undo)).rejects.toThrow("It is too late to undo that.");
      await expect(h.dispatch("undo.delete", "local-missing-token")).rejects.toThrow("It is too late to undo that.");

      // Remove again and let the grace timer expire -> purges key from OS Keyring
      const deleted2 = (await h.dispatch("remote.remove", paired.id)) as Deleted;
      await waitFor(() => h.keyring.getSecret(remoteMachineKeyName(paired.id)) === null);
      expect(fs.existsSync(path.join(h.configRoot, KEYRING_FILE))).toBe(false);
      await expect(h.dispatch("undo.delete", deleted2.undo)).rejects.toThrow("It is too late to undo that.");

      // Turning off screen on remote host makes screenOpen reject cleanly
      screenEnabled = false;
      const repaired = (await h.dispatch("remote.pair", { address: baseUrl, code: token })) as RemoteMachine;
      await expect(h.dispatch("remote.screenOpen", repaired.id)).rejects.toThrow();
    } finally {
      h.remote.dispose();
      await server.close();
      await rfb.close();
    }
  });

  it("falls back to 0o600 remote.json without an OS Keyring, migrates when Keyring becomes available, and tracks network/401 errors", async () => {
    const h = makeRemoteHarness({ keyringAvailable: false, deleteGraceMs: 30_000 });
    const token = newCompanionToken();
    const devices: CompanionDevice[] = [];

    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.resolve("companion"),
      icon: null,
      computer: () => "Fallback Box",
      version: "3.25.0",
      actions: minimalActions(),
      devices: {
        find: (key) => deviceFor(devices, key),
        count: () => devices.length,
        add: (name) => {
          const key = newDeviceKey();
          devices.push({ id: `d-${devices.length + 1}`, hash: deviceKeyHash(key), name, addedAt: new Date().toISOString() });
          return key;
        },
        has: (id) => devices.some((d) => d.id === id),
      },
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    const machine = (await h.dispatch("remote.pair", { address: baseUrl, code: token })) as RemoteMachine;
    expect(machine.state).toBe("idle");

    // Without OS Keyring, key is stored in 0o600 remote.json
    const remoteFile = path.join(h.configRoot, "remote.json");
    expect(fs.statSync(remoteFile).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(remoteFile, "utf8")).toContain("vfd_");

    // Now initialize OS Keyring and call migrateKeysToKeyring() -> upgrades plaintext key into keyring.json!
    h.keyring.initialize(h.safeStorage);
    h.remote.migrateKeysToKeyring();
    expect(fs.readFileSync(remoteFile, "utf8")).toContain(KEYRING_TOKEN_SENTINEL);
    expect(fs.readFileSync(remoteFile, "utf8")).not.toContain("vfd_");
    expect(h.keyring.getSecret(remoteMachineKeyName(machine.id))).toMatch(/^vfd_/);

    // Revoking device on remote server marks cached machine state as "unpaired" on 401
    devices.length = 0;
    await expect(h.dispatch("remote.orchestratorGet", machine.id)).rejects.toThrow();
    expect(((await h.dispatch("remote.list")) as RemoteMachine[])[0]?.state).toBe("unpaired");

    // Re-pair, then shut down server -> non-probe call marks cached machine state as "offline" on network error
    const repaired = (await h.dispatch("remote.pair", { address: baseUrl, code: token })) as RemoteMachine;
    expect(repaired.state).toBe("idle");
    const closedPort = server.port;
    await server.close();

    await expect(h.dispatch("remote.orchestratorGet", repaired.id)).rejects.toThrow();
    const afterDown = ((await h.dispatch("remote.list")) as RemoteMachine[])[0];
    expect(afterDown?.state).toBe("offline");
    expect(afterDown?.error).toBeTruthy();

    // Bring server back on the same port -> successful non-probe call clears offline override immediately
    const restarted = await startCompanionHttp({
      port: closedPort,
      token,
      root: path.resolve("companion"),
      icon: null,
      computer: () => "Fallback Box",
      version: "3.25.0",
      actions: minimalActions(),
      devices: {
        find: (key) => deviceFor(devices, key),
        count: () => devices.length,
        add: () => newDeviceKey(),
        has: (id) => devices.some((d) => d.id === id),
      },
    });
    try {
      await h.dispatch("remote.orchestratorGet", repaired.id);
      expect(((await h.dispatch("remote.list")) as RemoteMachine[])[0]?.state).toBe("idle");
    } finally {
      await restarted.close();
    }

    // Remove while 30s timer is still pending, then dispose() on quit -> immediately purges key from OS Keyring
    await h.dispatch("remote.remove", repaired.id);
    expect(h.keyring.getSecret(remoteMachineKeyName(repaired.id))).toBeTruthy();
    h.remote.dispose();
    expect(h.keyring.getSecret(remoteMachineKeyName(repaired.id))).toBeNull();
  });

  it("blocks all 22 remote.* IPC calls while locked, and tears down live remote screens on lock, strictOffline, lockdown, and quit", async () => {
    const h = makeRemoteHarness({ keyringAvailable: true });
    const rfb = await startMockRfbServer(320, 200);
    const token = newCompanionToken();

    const screenStatus = (): ScreenStatus => ({
      available: true,
      compositor: "Hyprland",
      monitors: [{ name: "DP-1", width: 320, height: 200, focused: true }],
      activeMonitor: "DP-1",
      workspaces: [],
      activeWorkspace: null,
      canSwitchWorkspace: false,
      canFocusApp: false,
      canPower: false,
    });

    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.resolve("companion"),
      icon: null,
      computer: () => "Sec Box",
      version: "3.25.0",
      screenOn: () => true,
      actions: minimalActions({
        screen: {
          status: async () => screenStatus(),
          open: async () => ({
            target: { host: "127.0.0.1", port: rfb.port },
            status: screenStatus(),
            release: () => undefined,
          }),
        },
      }),
    });
    const baseUrl = `http://127.0.0.1:${server.port}`;

    try {
      const machine = (await h.dispatch("remote.pair", { address: baseUrl, code: token })) as RemoteMachine;
      await h.dispatch("security.setPasscode", { kind: "pin", secret: "1357" });
      await h.dispatch("settings.save", { security: { lockEnabled: true, idleLockMinutes: 5 } });

      // 1. Engaging App Lock immediately closes open remote screen streams AND blocks all 22 remote.* IPC calls
      await h.dispatch("remote.screenOpen", machine.id);
      expect(h.remote.openScreenCount).toBe(1);

      await h.dispatch("security.lock", "manual");
      expect(h.remote.openScreenCount).toBe(0);

      expect(ALL_REMOTE_METHODS).toHaveLength(22);
      for (const method of ALL_REMOTE_METHODS) {
        expect(isIpcAllowedWhileLocked(method), method).toBe(false);
        await expect(h.dispatch(method), method).rejects.toThrow(SECURITY_ERRORS.locked);
      }

      await h.dispatch("security.unlock", "1357");

      // Idle auto-lock also closes open remote screen streams immediately
      await h.dispatch("remote.screenOpen", machine.id);
      expect(h.remote.openScreenCount).toBe(1);
      h.setIdleSeconds(5 * 60);
      expect(h.security.checkIdle()?.locked).toBe(true);
      expect(h.remote.openScreenCount).toBe(0);
      await h.dispatch("security.unlock", "1357");

      // 2. Enabling Strict Offline Mode in settings.save immediately tears down live screen streams
      await h.dispatch("remote.screenOpen", machine.id);
      expect(h.remote.openScreenCount).toBe(1);
      await h.dispatch("settings.save", { security: { strictOffline: true } });
      expect(h.remote.openScreenCount).toBe(0);
      const offlineView = ((await h.dispatch("remote.list")) as RemoteMachine[])[0];
      expect(offlineView?.state).toBe("offline");
      expect(offlineView?.error).toBe(SECURITY_ERRORS.offlineBlocked);
      await expect(h.dispatch("remote.screenOpen", machine.id)).rejects.toThrow(SECURITY_ERRORS.offlineBlocked);
      await h.dispatch("settings.save", { security: { strictOffline: false } });

      // 3. Emergency Lockdown immediately tears down live screen streams
      await h.dispatch("remote.screenOpen", machine.id);
      expect(h.remote.openScreenCount).toBe(1);
      await h.dispatch("security.lockdown");
      expect(h.remote.openScreenCount).toBe(0);

      // 4. App Quit tears down live screen streams via disposeRemote
      await h.dispatch("remote.screenOpen", machine.id);
      expect(h.remote.openScreenCount).toBe(1);
      const quit = new Quit(h.ctx, {
        voice: { dispose: () => undefined },
        disposeSecurity: () => h.security.dispose(),
        disposeRemote: () => h.remote.dispose(),
      });
      quit.handleEvents();
      const willQuit = willQuitListeners.at(-1);
      expect(willQuit).toBeTruthy();
      willQuit?.({ preventDefault: () => undefined });
      await waitFor(() => h.remote.openScreenCount === 0);

      // Missing remote controller in IpcParts fails cleanly, and default RemoteController options fall back to os.hostname()
      const noRemote = makeRemoteHarness({ includeRemoteInIpc: false });
      await expect(noRemote.dispatch("remote.list")).rejects.toThrow("Remote control is unavailable.");
      const bare = new RemoteController({ configRoot: path.join(scratch, "bare-cfg") });
      expect(bare.client.userAgent()).toMatch(/^VibeForgeDesktop\/0\.0\.0/);
      bare.dispose();
    } finally {
      h.remote.dispose();
      await server.close();
      await rfb.close();
    }
  });
});
