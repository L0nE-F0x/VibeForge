import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  deviceFor,
  deviceKeyHash,
  deviceName,
  newCompanionToken,
  newDeviceKey,
} from "../../src/core/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import {
  OP_COPY,
  OP_FILL,
  OP_JPEG,
  OP_RESIZE,
  OP_RGBA,
  WS_CLOSE_LOCKED,
  WS_CLOSE_SCREEN_OFF,
  WS_CLOSE_UNPAIRED,
  type ScreenStatus,
} from "../../src/core/companion-screen.js";
import { RemoteClient, RemoteHttpError } from "../../src/core/remote-client.js";
import { defaultRemoteMachineName, RemoteMachinesStore } from "../../src/core/remote-machines.js";
import { RFB_SEC_NONE } from "../../src/core/rfb-client.js";
import type { CompanionDevice } from "../../src/core/types.js";
import { KEY } from "../../src/shared/keysyms.js";
import {
  cleanTailnetUrl,
  normalizeRemoteUrl,
  packScreenOps,
  parseRemotePairInput,
  SCREEN_BTN_LEFT,
  unpackScreenOps,
  type RemoteScreenEvent,
} from "../../src/shared/remote.js";
import { KEYRING_TOKEN_SENTINEL, SECURITY_ERRORS } from "../../src/shared/security.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-remote-test-"));
}

/** Minimal local RFB 3.8 mock server so Companion's real `ScreenBridge` + `RfbClient` stream end-to-end. */
function startMockRfbServer(width = 640, height = 360) {
  const pointers: Array<{ buttons: number; x: number; y: number }> = [];
  const keys: Array<{ down: boolean; keysym: number }> = [];
  const clipboards: string[] = [];
  let updateRequests = 0;
  let activeSocket: net.Socket | null = null;

  const sendRawRect = (sock: net.Socket, x: number, y: number, w: number, h: number, rgba: Buffer) => {
    // Server -> Client FramebufferUpdate (type 0, pad 0, count 1) + Raw encoding (0)
    const header = Buffer.alloc(16);
    header[0] = 0;
    header[1] = 0;
    header.writeUInt16BE(1, 2);
    header.writeUInt16BE(x, 4);
    header.writeUInt16BE(y, 6);
    header.writeUInt16BE(w, 8);
    header.writeUInt16BE(h, 10);
    header.writeInt32BE(0, 12); // RFB_ENC_RAW
    sock.write(Buffer.concat([header, rgba]));
  };

  const sendServerClipboard = (text: string) => {
    if (!activeSocket || activeSocket.destroyed) return;
    const bytes = Buffer.from(text, "latin1");
    const head = Buffer.alloc(8);
    head[0] = 3; // ServerCutText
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
          // ServerInit: w(2) + h(2) + pixelFormat(16) + nameLen(4) + name("mock")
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

        // Ready stage: parse RFB client messages
        const msgType = buf[0];
        if (msgType === 0) {
          // SetPixelFormat (20 bytes)
          if (buf.length < 20) return;
          buf = buf.subarray(20);
        } else if (msgType === 2) {
          // SetEncodings (4 + 4*n)
          if (buf.length < 4) return;
          const n = buf.readUInt16BE(2);
          if (buf.length < 4 + n * 4) return;
          buf = buf.subarray(4 + n * 4);
        } else if (msgType === 3) {
          // FramebufferUpdateRequest (10 bytes)
          if (buf.length < 10) return;
          const incremental = buf[1] !== 0;
          buf = buf.subarray(10);
          updateRequests += 1;
          if (!incremental || updateRequests === 1) {
            // Send a 2x2 RGBA raw rectangle -> RfbClient emits onRgba + onCommit!
            const pixels = Buffer.alloc(2 * 2 * 4, 0xaa);
            sendRawRect(sock, 0, 0, 2, 2, pixels);
          }
        } else if (msgType === 4) {
          // KeyEvent (8 bytes)
          if (buf.length < 8) return;
          const down = buf[1] !== 0;
          const keysym = buf.readUInt32BE(4);
          buf = buf.subarray(8);
          keys.push({ down, keysym });
        } else if (msgType === 5) {
          // PointerEvent (6 bytes)
          if (buf.length < 6) return;
          const buttons = buf[1];
          const x = buf.readUInt16BE(2);
          const y = buf.readUInt16BE(4);
          buf = buf.subarray(6);
          pointers.push({ buttons, x, y });
        } else if (msgType === 6) {
          // ClientCutText (8 + len)
          if (buf.length < 8) return;
          const len = buf.readUInt32BE(4);
          if (buf.length < 8 + len) return;
          clipboards.push(buf.subarray(8, 8 + len).toString("utf8"));
          buf = buf.subarray(8 + len);
        } else {
          return;
        }
      }
    });
  });

  return new Promise<{
    port: number;
    pointers: typeof pointers;
    keys: typeof keys;
    clipboards: typeof clipboards;
    getUpdateRequests: () => number;
    sendServerClipboard: (text: string) => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        port,
        pointers,
        keys,
        clipboards,
        getUpdateRequests: () => updateRequests,
        sendServerClipboard,
        close: () =>
          new Promise((done) => {
            for (const s of sockets) s.destroy();
            server.close(() => done());
          }),
      });
    });
  });
}

describe("Shared remote helpers & Companion User-Agent (src/shared/remote.ts, src/core/companion.ts)", () => {
  it("packs and unpacks batched binary screen opcodes cleanly, including subarrays and truncated tails", () => {
    expect(unpackScreenOps(packScreenOps([]))).toEqual([]);

    const ops = [
      new Uint8Array([OP_RESIZE, 0x07, 0x80, 0x04, 0x38]),
      new Uint8Array([OP_FILL, 0, 0, 0, 0, 0, 10, 0, 10, 255, 128, 0]),
      new Uint8Array([OP_COPY, 0, 10, 0, 10, 0, 20, 0, 20, 0, 0, 0, 0]),
      new Uint8Array([OP_JPEG, 0, 0, 0, 0, 0, 4, 0, 4, 0xff, 0xd8, 0xff, 0xd9]),
      new Uint8Array([OP_RGBA, 0, 0, 0, 0, 0, 1, 0, 1, 1, 2, 3, 255]),
    ];
    const packed = packScreenOps(ops);
    // Wrap inside an offset subarray to simulate Electron IPC buffer slicing
    const padded = new Uint8Array(packed.byteLength + 8);
    padded.set(packed, 4);
    const sliced = padded.subarray(4, 4 + packed.byteLength);

    const unpacked = unpackScreenOps(sliced);
    expect(unpacked).toHaveLength(5);
    unpacked.forEach((op, i) => {
      expect(Array.from(op)).toEqual(Array.from(ops[i]));
    });

    // Truncated trailing record is safely ignored without throwing
    const truncated = packed.subarray(0, packed.byteLength - 2);
    expect(unpackScreenOps(truncated)).toHaveLength(4);
  });

  it("validates Tailscale Serve URLs, loopback URLs, and pairing inputs strictly", () => {
    expect(cleanTailnetUrl("https://Desktop.Tail1234.TS.NET/")).toBe("https://desktop.tail1234.ts.net");
    expect(cleanTailnetUrl("https://work-pc.yak-bebop.ts.net:8443")).toBe("https://work-pc.yak-bebop.ts.net:8443");
    expect(cleanTailnetUrl("https://work-pc.yak-bebop.ts.net:443/")).toBe("https://work-pc.yak-bebop.ts.net");

    expect(cleanTailnetUrl(null)).toBeNull();
    expect(cleanTailnetUrl("")).toBeNull();
    expect(cleanTailnetUrl("http://desktop.tail1234.ts.net")).toBeNull();
    expect(cleanTailnetUrl("desktop.tail1234.ts.net")).toBeNull();
    expect(cleanTailnetUrl("https://singlelabel.ts.net")).toBeNull();
    expect(cleanTailnetUrl("https://user:pass@desktop.tail1234.ts.net")).toBeNull();
    expect(cleanTailnetUrl("https://@desktop.tail1234.ts.net")).toBeNull();
    expect(cleanTailnetUrl("https://desktop.tail1234.ts.net/api/desk")).toBeNull();
    expect(cleanTailnetUrl("https://desktop.tail1234.ts.net/?pair=vf_1")).toBeNull();
    expect(cleanTailnetUrl("https://desktop.tail1234.ts.net/#pair=vf_1")).toBeNull();
    expect(cleanTailnetUrl("https://desktop.tail1234.ts.net:0")).toBeNull();
    expect(cleanTailnetUrl("https://desktop.tail1234.ts.net:65536")).toBeNull();
    expect(cleanTailnetUrl("https://example.com")).toBeNull();

    // normalizeRemoteUrl
    expect(normalizeRemoteUrl("desktop.tail1234.ts.net")).toBe("https://desktop.tail1234.ts.net");
    expect(normalizeRemoteUrl("desktop.tail1234.ts.net:8443/")).toBe("https://desktop.tail1234.ts.net:8443");
    expect(normalizeRemoteUrl("http://127.0.0.1:4737/")).toBe("http://127.0.0.1:4737");
    expect(normalizeRemoteUrl("http://LOCALHOST:80")).toBe("http://localhost:80");
    expect(normalizeRemoteUrl(normalizeRemoteUrl("http://localhost:80"))).toBe("http://localhost:80");
    expect(normalizeRemoteUrl("http://[::1]:4737")).toBe("http://[::1]:4737");

    expect(normalizeRemoteUrl("http://127.0.0.1")).toBeNull();
    expect(normalizeRemoteUrl("https://127.0.0.1:4737")).toBeNull();
    expect(normalizeRemoteUrl("http://192.168.1.50:4737")).toBeNull();
    expect(normalizeRemoteUrl("//desktop.tail1234.ts.net")).toBeNull();
    expect(normalizeRemoteUrl(42)).toBeNull();

    // parseRemotePairInput
    const token = "vf_0123456789abcdef0123456789abcdef";
    expect(parseRemotePairInput(`https://desktop.tail1234.ts.net/#pair=${token}`)).toEqual({
      url: "https://desktop.tail1234.ts.net",
      code: token,
    });
    expect(parseRemotePairInput(`https://desktop.tail1234.ts.net?pair=${token}`)).toEqual({
      url: "https://desktop.tail1234.ts.net",
      code: token,
    });
    expect(parseRemotePairInput(`desktop.tail1234.ts.net/#pair=${token}`)).toEqual({
      url: "https://desktop.tail1234.ts.net",
      code: token,
    });
    expect(parseRemotePairInput(`https://desktop.tail1234.ts.net/#pair=vf_old`, "  vf_override  ")).toEqual({
      url: "https://desktop.tail1234.ts.net",
      code: "vf_override",
    });
    expect(parseRemotePairInput(`https://desktop.tail1234.ts.net/#pair=${token}`, "   ")).toEqual({
      url: "https://desktop.tail1234.ts.net",
      code: token,
    });
    expect(parseRemotePairInput("http://127.0.0.1:4737", token)).toEqual({
      url: "http://127.0.0.1:4737",
      code: token,
    });

    expect(parseRemotePairInput("https://desktop.tail1234.ts.net")).toBeNull();
    expect(parseRemotePairInput("https://desktop.tail1234.ts.net/#other=1", token)).toBeNull();
    expect(parseRemotePairInput(`https://desktop.tail1234.ts.net/?pair=${token}&extra=1`)).toBeNull();
    expect(parseRemotePairInput("https://desktop.tail1234.ts.net", "a".repeat(121))).toBeNull();
    expect(parseRemotePairInput("https://desktop.tail1234.ts.net", "bad code")).toBeNull();
  });

  it("recognizes VibeForgeDesktop User-Agent in Companion deviceName()", () => {
    expect(deviceName("VibeForgeDesktop/3.25.0 (thinkpad)")).toBe("VibeForge (thinkpad)");
    expect(deviceName("VibeForgeDesktop/3.25.0 (  workstation-with-a-very-long-hostname-12345  )")).toBe(
      "VibeForge (workstation-with-a-very-long-h)",
    );
    expect(deviceName("VibeForgeDesktop/3.25.0 (   )")).toBe("VibeForge desktop");
    expect(deviceName("VibeForgeDesktop/3.25.0 ()")).toBe("VibeForge desktop");
    expect(deviceName("VibeForgeDesktop/3.25.0")).toBe("VibeForge desktop");
    // Preserves existing widget & phone names
    expect(deviceName("VibeForgeWidget/2.1.0 (Android 15; Pixel 9)")).toBe("VibeForge widget (Pixel 9)");
    expect(deviceName("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)")).toBe("iPhone");
  });
});

describe("RemoteMachinesStore (src/core/remote-machines.ts)", () => {
  it("writes 0o600 remote.json atomically, seals keys via callbacks or sentinel fallback, and supports 35s undo + purge", () => {
    const dir = tempDir();
    const keyring = new Map<string, string>();
    let keyringAvailable = true;

    const store = new RemoteMachinesStore({
      configRoot: dir,
      readKey: (id) => (keyringAvailable ? (keyring.get(id) ?? null) : null),
      writeKey: (id, key) => {
        if (!keyringAvailable) return false;
        keyring.set(id, key);
        return true;
      },
      deleteKey: (id) => {
        keyring.delete(id);
      },
      now: () => new Date("2026-12-07T06:00:00.000Z"),
    });

    expect(defaultRemoteMachineName("https://studio.tail99.ts.net")).toBe("studio");
    expect(defaultRemoteMachineName("http://127.0.0.1:4737")).toBe("127.0.0.1:4737");
    expect(store.list()).toEqual([]);

    const m1 = store.upsert({
      url: "studio.tail99.ts.net",
      key: "vfd_111111111111111111111111111111111111111111111111",
      syncDeviceId: "SYNC-DEV-1",
    });
    expect(m1.name).toBe("studio");
    expect(m1.url).toBe("https://studio.tail99.ts.net");
    expect(m1.key).toBe(KEYRING_TOKEN_SENTINEL);
    expect(store.getKey(m1.id)).toBe("vfd_111111111111111111111111111111111111111111111111");
    expect(store.findByUrl("https://STUDIO.tail99.ts.net/")?.id).toBe(m1.id);

    const mode = fs.statSync(store.file).mode & 0o777;
    expect(mode).toBe(0o600);
    const onDisk = JSON.parse(fs.readFileSync(store.file, "utf8")) as { version: number; machines: Array<{ key: string }> };
    expect(onDisk.version).toBe(1);
    expect(onDisk.machines[0].key).toBe(KEYRING_TOKEN_SENTINEL);

    // Fallback when keyring is unavailable -> stores raw key in 0o600 remote.json, and never leaks sentinel on failed unseal
    keyringAvailable = false;
    expect(store.getKey(m1.id)).toBe("");
    const m2 = store.upsert({
      url: "http://127.0.0.1:4737",
      name: "Local Test",
      key: "vfd_222222222222222222222222222222222222222222222222",
    });
    expect(m2.key).toBe("vfd_222222222222222222222222222222222222222222222222");
    expect(store.getKey(m2.id)).toBe("vfd_222222222222222222222222222222222222222222222222");

    // Re-enable keyring, rename, touchSeen, remove + undo restore, then remove + purge
    keyringAvailable = true;
    expect(store.rename(m1.id, "  Studio Box  ").name).toBe("Studio Box");
    expect(store.touchSeen(m1.id, { lastSeenAt: "2026-12-07T06:05:00.000Z" })?.lastSeenAt).toBe("2026-12-07T06:05:00.000Z");

    const removed1 = store.remove(m1.id);
    expect(store.list().map((m) => m.id)).toEqual([m2.id]);
    expect(keyring.has(m1.id)).toBe(true); // Kept until undo window expires

    // Simulate undo within 35s -> restores both record at index 0 and key!
    const restored1 = removed1.restore();
    expect(restored1?.id).toBe(m1.id);
    expect(store.list().map((m) => m.id)).toEqual([m1.id, m2.id]);
    expect(store.getKey(m1.id)).toBe("vfd_111111111111111111111111111111111111111111111111");
    // Purge after restore does NOT delete the active machine's key
    removed1.purge();
    expect(keyring.has(m1.id)).toBe(true);

    // Second remove -> undo expires -> purge deletes key from keyring
    const removedAgain = store.remove(m1.id);
    removedAgain.purge();
    expect(keyring.has(m1.id)).toBe(false);

    // Corrupt JSON is moved aside to remote.json.broken on next save
    fs.writeFileSync(store.file, "{half-edited", { mode: 0o600 });
    expect(store.list()).toEqual([]);
    store.upsert({ url: "box.tail99.ts.net", key: "vf_code" });
    expect(fs.existsSync(`${store.file}.broken`)).toBe(true);

    expect(() => store.rename("missing-id", "x")).toThrow(/no longer exists/);
    expect(() => store.rename(m2.id, "   ")).toThrow(/empty/);
    expect(() => store.remove("missing-id")).toThrow(/no longer exists/);

    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("RemoteClient end-to-end integration against Companion HTTP + ScreenBridge + RFB", () => {
  it("pairs, probes states, drives desk/session/launch/orchestrator, and streams interactive remote screen", async () => {
    const dir = tempDir();
    const rfb = await startMockRfbServer(800, 500);
    const token = newCompanionToken();
    const devices: CompanionDevice[] = [];

    let locked = false;
    let readOnly = false;
    let screenEnabled = true;
    let sessionBusy = true;

    const sentPrompts: Array<{ ptyId: string; runId: string; text: string; force: boolean }> = [];
    const stoppedPtys: string[] = [];
    const pressedKeys: Array<{ ptyId: string; key: string }> = [];
    const launched: Array<{ workspaceId: string; agentId: string; engineId: string; prompt: string }> = [];
    const orchCalls: Array<{ op: string; arg?: unknown }> = [];
    const powerActions: string[] = [];
    let activeWorkspace = 1;
    let onStreamMovedHook: ((output: string) => void) | undefined;

    const screenStatus = (): ScreenStatus => ({
      available: true,
      compositor: "Hyprland",
      monitors: [
        { name: "DP-1", width: 800, height: 500, focused: true },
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
    });

    const actions: CompanionActions = {
      desk: () => ({
        nudges: ["Keep going.", "Summarize.".repeat(120)], // >1 KiB to exercise gzip + ETag 304!
        agents: [{ id: "atlas", name: "Atlas", engine: "Claude", workspaceIds: ["ws1"] }],
        engines: [{ id: "claude", label: "Claude Code" }],
        needs: [{ at: 1, name: "Atlas" }],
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
                title: "Atlas",
                detail: "Claude Code",
                state: sessionBusy ? "working" : "waiting",
                startedAt: "2026-12-07T05:00:00.000Z",
                endedAt: null,
                changes: "2 files changed",
                alsoHere: [],
              },
            ],
          },
        ],
      }),
      session: async ({ ptyId, runId }) => ({
        ptyId,
        runId,
        title: "Atlas",
        detail: "Claude Code",
        state: sessionBusy ? "working" : "waiting",
        changes: "2 files changed",
        screen: "1. Yes\n2. No",
        canSend: true,
        stop: "end",
        keys: true,
      }),
      send: async (input) => {
        sentPrompts.push(input);
        if (sessionBusy && !input.force) return { working: true };
        return { working: false, ptyId: input.ptyId || "pty-1", runId: input.runId || "run-1" };
      },
      stop: async (ptyId) => {
        stoppedPtys.push(ptyId);
      },
      key: async (input) => {
        pressedKeys.push(input);
      },
      launch: async (input) => {
        launched.push(input);
        return { ptyId: "pty-new", runId: "run-new" };
      },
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
          planners: [{ id: "claude", label: "Claude Code", available: true }],
          engines: [{ id: "claude", label: "Claude Code", available: true }],
          workspaces: [{ id: "ws1", name: "VibeForge" }],
          running: [],
          hear: false,
          screen: true,
        }),
        ask: (text, images) => orchCalls.push({ op: "ask", arg: { text, images } }),
        stopThinking: () => orchCalls.push({ op: "stop" }),
        clear: () => orchCalls.push({ op: "clear" }),
        watch: () => ({ id: "w1", until: 1, clis: 1, needs: ["Atlas asks: Which port?"] }),
        run: async (turnId) => {
          orchCalls.push({ op: "run", arg: turnId });
        },
        cancel: (turnId) => orchCalls.push({ op: "cancel", arg: turnId }),
        editStep: () => undefined,
        removeStep: () => undefined,
        settings: () => undefined,
      },
      screen: {
        status: async () => screenStatus(),
        open: async (_output, onSwitch) => {
          onStreamMovedHook = onSwitch;
          return {
            target: { host: "127.0.0.1", port: rfb.port },
            status: screenStatus(),
            release: () => undefined,
          };
        },
        switchWorkspace: async (id) => {
          if (id === 99) throw new Error("Workspace refused.");
          activeWorkspace = id;
          return screenStatus();
        },
        focusApp: async () => {
          orchCalls.push({ op: "focus-app" });
          return screenStatus();
        },
        power: async (action) => {
          powerActions.push(action);
        },
      },
    };

    const companion = await startCompanionHttp({
      port: 0,
      token,
      root: path.resolve("companion"),
      icon: null,
      actions,
      version: "3.25.0",
      computer: () => "Home Desktop",
      screenOn: () => screenEnabled,
      readOnly: () => readOnly,
      paused: () => locked,
      devices: {
        find: (key) => deviceFor(devices, key),
        count: () => devices.length,
        add: (name) => {
          const key = newDeviceKey();
          devices.push({ id: `dev${devices.length + 1}`, hash: deviceKeyHash(key), name, addedAt: new Date().toISOString() });
          return key;
        },
        has: (id) => devices.some((d) => d.id === id),
      },
    });

    const keyring = new Map<string, string>();
    const store = new RemoteMachinesStore({
      configRoot: dir,
      readKey: (id) => keyring.get(id) ?? null,
      writeKey: (id, key) => {
        keyring.set(id, key);
        return true;
      },
      deleteKey: (id) => keyring.delete(id),
    });

    let strictOffline = false;
    let changeEvents = 0;
    const screenEvents: RemoteScreenEvent[] = [];

    const client = new RemoteClient({
      store,
      version: "3.25.0",
      localMachineName: "thinkpad",
      language: () => "en",
      isStrictOffline: () => strictOffline,
      onChange: () => {
        changeEvents += 1;
      },
      onScreenEvent: (ev) => {
        screenEvents.push(ev);
      },
    });

    try {
      expect(client.userAgent()).toBe("VibeForgeDesktop/3.25.0 (thinkpad)");

      // 1. Pair using full #pair= link -> Companion records "VibeForge (thinkpad)" and seals per-device key!
      const paired = await client.pair({
        address: `http://127.0.0.1:${companion.port}/#pair=${token}`,
        syncDeviceId: "SYNC-1",
      });
      expect(devices).toHaveLength(1);
      expect(devices[0].name).toBe("VibeForge (thinkpad)");
      expect(paired.name).toBe("Home Desktop");
      expect(paired.state).toBe("working");
      expect(paired.workingCount).toBe(1);
      expect(paired.waitingCount).toBe(0);
      expect(paired.screenAvailable).toBe(true);
      expect(paired.version).toBe("3.25.0");
      expect(changeEvents).toBeGreaterThan(0);

      // 2. Second desk poll exercises ETag 304 cache, then session transitions working -> waiting
      const desk1 = await client.desk(paired.id);
      expect(desk1.computer).toBe("Home Desktop");
      sessionBusy = true;
      const deskCached = await client.desk(paired.id);
      expect(deskCached.workspaces[0].name).toBe("VibeForge");

      // Session send returns { working: true } on 409 without force, then succeeds with force: true
      expect(await client.sessionSend(paired.id, { ptyId: "pty-1", runId: "run-1", text: "Keep going" })).toEqual({
        working: true,
      });
      expect(
        await client.sessionSend(paired.id, { ptyId: "pty-1", runId: "run-1", text: "Keep going", force: true }),
      ).toEqual({
        working: false,
        ptyId: "pty-1",
        runId: "run-1",
      });

      sessionBusy = false;
      const probedWaiting = await client.probe(paired.id);
      expect(probedWaiting[0].state).toBe("waiting");
      expect(probedWaiting[0].waitingCount).toBe(1);

      const sess = await client.session(paired.id, { ptyId: "pty-1", runId: "run-1" });
      expect(sess.screen).toContain("1. Yes");
      await client.sessionKey(paired.id, { ptyId: "pty-1", key: "1" });
      await client.sessionStop(paired.id, "pty-1");
      expect(pressedKeys).toEqual([{ ptyId: "pty-1", key: "1" }]);
      expect(stoppedPtys).toEqual(["pty-1"]);

      expect(
        await client.launch(paired.id, { workspaceId: "ws1", agentId: "atlas", engineId: "", prompt: "Ship it" }),
      ).toEqual({ ptyId: "pty-new", runId: "run-new" });
      expect(launched).toHaveLength(1);

      // 3. Remote Orchestrator (Viby) endpoints (/api/orchestrator, /ask, /go, /cancel, /stop, /new)
      const orch = await client.orchestratorGet(paired.id);
      expect(orch).toMatchObject({ engineId: "claude", turns: [], watch: { clis: 1 } });
      const tinyPng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
      await client.orchestratorAsk(paired.id, "Inspect logs", [tinyPng]);
      await client.orchestratorRun(paired.id, "turn-1");
      await client.orchestratorCancel(paired.id, "turn-1");
      await client.orchestratorStop(paired.id);
      await client.orchestratorClear(paired.id);
      expect(orchCalls).toEqual([
        { op: "ask", arg: { text: "Inspect logs", images: [tinyPng] } },
        { op: "run", arg: "turn-1" },
        { op: "cancel", arg: "turn-1" },
        { op: "stop" },
        { op: "clear" },
      ]);

      // 4. Live Remote Screen over WebSocket -> ScreenBridge -> mock RFB!
      const { sessionId } = await client.screenOpen(paired.id, { output: "DP-1", quality: 6 });

      const waitEvent = <K extends RemoteScreenEvent["kind"]>(
        kind: K,
        pred?: (ev: Extract<RemoteScreenEvent, { kind: K }>) => boolean,
      ): Promise<Extract<RemoteScreenEvent, { kind: K }>> =>
        new Promise((resolve, reject) => {
          const deadline = Date.now() + 3000;
          const tick = () => {
            const found = screenEvents.find(
              (e): e is Extract<RemoteScreenEvent, { kind: K }> =>
                e.sessionId === sessionId && e.kind === kind && (!pred || pred(e as Extract<RemoteScreenEvent, { kind: K }>)),
            );
            if (found) {
              resolve(found);
              return;
            }
            if (Date.now() > deadline) {
              reject(new Error(`Timed out waiting for screen event "${kind}"`));
              return;
            }
            setTimeout(tick, 10);
          };
          tick();
        });

      const infoEv = await waitEvent("info");
      expect(infoEv.info.compositor).toBe("Hyprland");
      expect(infoEv.info.monitors).toHaveLength(2);

      const frameEv = await waitEvent("frame");
      const decodedOps = unpackScreenOps(frameEv.data);
      expect(decodedOps.length).toBeGreaterThanOrEqual(2);
      expect(decodedOps[0][0]).toBe(OP_RESIZE);
      expect(decodedOps[1][0]).toBe(OP_RGBA);

      // Pointer & Key binary frames
      client.screenPointer(sessionId, SCREEN_BTN_LEFT, 120, 240);
      client.screenKey(sessionId, true, KEY.SUPER_L);
      client.screenKey(sessionId, false, KEY.SUPER_L);

      // JSON controls: quality, refresh, workspace, focus-vibeforge, clipboard, power 2-step confirm!
      client.screenControl(sessionId, { type: "quality", quality: 9 });
      client.screenControl(sessionId, { type: "refresh" });
      client.screenControl(sessionId, { type: "workspace", id: 2 });
      client.screenControl(sessionId, { type: "workspace", id: 99 }); // triggers error notice
      client.screenControl(sessionId, { type: "focus-vibeforge" });
      client.screenControl(sessionId, { type: "clipboard", text: "copied from laptop" });
      client.screenControl(sessionId, { type: "power", action: "lock" });

      const confirmEv = await waitEvent("power-confirm");
      expect(confirmEv.action).toBe("lock");
      expect(confirmEv.expiresInMs).toBe(30_000);
      client.screenControl(sessionId, { type: "power", action: "lock", confirm: confirmEv.token });

      const powerRes = await waitEvent("power-result");
      expect(powerRes).toMatchObject({ action: "lock", ok: true });
      expect(powerActions).toEqual(["lock"]);

      // Unconfirmed power token -> ok: false, error: "unconfirmed"
      client.screenControl(sessionId, { type: "power", action: "shutdown", confirm: "wrong-token" });
      const badPower = await waitEvent("power-result", (e) => e.action === "shutdown" && !e.ok);
      expect(badPower.error).toBe("unconfirmed");

      // Server -> Client clipboard & stream-moved notice
      rfb.sendServerClipboard("remote clip");
      const clipEv = await waitEvent("clipboard");
      expect(clipEv.text).toBe("remote clip");

      onStreamMovedHook?.("HDMI-A-1");
      const movedNotice = await waitEvent("notice", (e) => e.code === "monitor");
      expect(movedNotice.monitor).toBe("HDMI-A-1");

      const errorNotice = await waitEvent("notice", (e) => e.code === "error");
      expect(errorNotice.message).toContain("Workspace refused");

      expect(rfb.pointers).toContainEqual({ buttons: SCREEN_BTN_LEFT, x: 120, y: 240 });
      expect(rfb.keys).toEqual([
        { down: true, keysym: KEY.SUPER_L },
        { down: false, keysym: KEY.SUPER_L },
      ]);
      expect(rfb.clipboards).toEqual(["copied from laptop"]);

      // Monitor control switch
      client.screenControl(sessionId, { type: "monitor", output: "DP-1" });

      // 5. App Lock on remote machine -> checkScreens closes WS with 4023 (locked) & HTTP returns 423!
      locked = true;
      companion.checkScreens();
      const closedEv = await waitEvent("closed");
      expect(closedEv.code).toBe(WS_CLOSE_LOCKED);
      expect(closedEv.errorCode).toBe("locked");
      expect(client.list()[0].state).toBe("locked");

      const probedLocked = await client.probe(paired.id);
      expect(probedLocked[0].state).toBe("locked");

      // Unlock, test read-only refusal (403) and screen-off refusal
      locked = false;
      readOnly = true;
      await expect(client.sessionStop(paired.id, "pty-1")).rejects.toBeInstanceOf(RemoteHttpError);
      readOnly = false;

      screenEnabled = false;
      await expect(client.screenOpen(paired.id)).rejects.toThrow(/turned off/);
      screenEnabled = true;

      // 6. Strict Offline Mode blocks outbound traffic and marks machines offline
      strictOffline = true;
      expect((await client.probe())[0].state).toBe("offline");
      expect(client.list()[0].error).toBe(SECURITY_ERRORS.offlineBlocked);
      await expect(client.desk(paired.id)).rejects.toThrow(SECURITY_ERRORS.offlineBlocked);
      strictOffline = false;

      // 7. Unpairing device on remote server -> probe transitions to "unpaired" (401)
      const s2 = await client.screenOpen(paired.id);
      devices.length = 0;
      // Add another device so empty-list fallback does not accept anything, revoking `paired`'s key
      devices.push({ id: "other", hash: deviceKeyHash(newDeviceKey()), name: "Phone", addedAt: new Date().toISOString() });
      companion.checkScreens();
      await new Promise((r) => setTimeout(r, 30));
      expect(screenEvents.some((e) => e.sessionId === s2.sessionId && e.kind === "closed" && e.code === WS_CLOSE_UNPAIRED)).toBe(true);
      expect((await client.probe(paired.id))[0].state).toBe("unpaired");

      // Re-pair same URL updates existing machine cleanly; rename + remove + restore + dispose
      const repaired = await client.pair({ address: `http://127.0.0.1:${companion.port}`, code: token, name: "Lab Box" });
      expect(repaired.id).toBe(paired.id);
      expect(repaired.name).toBe("Lab Box");
      expect(client.rename(paired.id, "Main Box").name).toBe("Main Box");

      // Screen close initiated by local viewer + screen off close code check
      const s3 = await client.screenOpen(paired.id);
      screenEnabled = false;
      companion.checkScreens();
      await new Promise((r) => setTimeout(r, 30));
      expect(screenEvents.some((e) => e.sessionId === s3.sessionId && e.kind === "closed" && e.code === WS_CLOSE_SCREEN_OFF)).toBe(true);

      screenEnabled = true;
      const s4 = await client.screenOpen(paired.id);
      client.screenClose(s4.sessionId);

      const rem = client.remove(paired.id);
      expect(client.list()).toEqual([]);
      rem.restore();
      expect(client.list()).toHaveLength(1);

      // After companion server is closed, probing reports "offline"
      await companion.close();
      const offlineProbe = await client.probe();
      expect(offlineProbe[0].state).toBe("offline");
    } finally {
      client.dispose();
      await companion.close().catch(() => undefined);
      await rfb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
