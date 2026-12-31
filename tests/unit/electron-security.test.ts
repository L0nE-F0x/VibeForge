import { EventEmitter } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogFile } from "../../src/core/log.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { TeamService } from "../../src/core/team-service.js";
import { KEYRING_TOKEN_SENTINEL, PAIRING_CODE_MS, SECURITY_ERRORS, type LockState } from "../../src/shared/security.js";

const mockNotifications: Array<{ title: string; body: string; emitClick(): void }> = [];
const mockTrays: Array<{ tip: string; menu: Array<{ label?: string; enabled?: boolean; type?: string; click?: () => void }> }> = [];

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
    app: { getVersion: () => "3.19.1", getLocale: () => "en-US" },
    clipboard: { writeText: () => undefined, readText: () => "", read: async () => [] },
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    ipcMain: { handle: () => undefined },
    shell: { openExternal: async () => undefined, openPath: async () => "" },
    net: { fetch: async () => { throw new Error("network should not be called"); } },
    session: { fromPartition: () => ({ clearStorageData: async () => undefined, clearCache: async () => undefined, clearAuthCache: async () => undefined }) },
    nativeImage: { createFromPath: () => mkImage(), createFromBitmap: () => mkImage() },
    Menu: { buildFromTemplate: (template: unknown) => template },
    Tray: class {
      private readonly seen = { tip: "", menu: [] as Array<{ label?: string; enabled?: boolean; type?: string; click?: () => void }> };
      constructor() {
        mockTrays.push(this.seen);
      }
      on(): void {}
      destroy(): void {}
      setImage(): void {}
      setToolTip(tip: string): void {
        this.seen.tip = tip;
      }
      setContextMenu(menu: Array<{ label?: string; enabled?: boolean; type?: string; click?: () => void }>): void {
        this.seen.menu = menu;
      }
    },
    Notification: class extends EventEmitter {
      static isSupported = () => true;
      readonly title: string;
      readonly body: string;
      constructor(opts: { title: string; body: string }) {
        super();
        this.title = opts.title;
        this.body = opts.body;
        mockNotifications.push({ title: opts.title, body: opts.body, emitClick: () => this.emit("click") });
      }
      show(): void {}
    },
    WebContentsView: class {},
  };
});

const { MainContext } = await import("../../electron/main-context.js");
const { Keyring, WEB_SEARCH_KEY } = await import("../../electron/keyring.js");
const { SystemAuth } = await import("../../electron/system-auth.js");
const { SecurityController, filterEventWhileLocked, isDevToolsInput, isIpcAllowedWhileLocked, isPersonInput } = await import("../../electron/security.js");
const { answerTalk, createIpcDispatcher } = await import("../../electron/ipc.js");
const { listenControl } = await import("../../electron/control.js");
const { companionStatus, orchestratorFor, stopCompanion, syncCompanion } = await import("../../electron/companion.js");
const { companionWire, pairedNote } = await import("../../electron/voice-phone.js");
const { guardComputerUseDriver } = await import("../../electron/computer-use.js");
const { Dock } = await import("../../electron/dock.js");
const { guardSessionRequests, isLocalDockSubresource, isOfflineAllowedRequest } = await import("../../electron/guards.js");
const { desktopNotifier, maskForStream } = await import("../../electron/notify.js");
const { TrayController } = await import("../../electron/tray-controller.js");
const { TrayIcon } = await import("../../electron/tray.js");
const { Updater } = await import("../../electron/updater.js");
const { Voice } = await import("../../electron/voice.js");
const { Sync } = await import("../../electron/sync.js");
const { Stats } = await import("../../electron/stats.js");

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vf-elec-sec-"));
  mockNotifications.length = 0;
  mockTrays.length = 0;
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function makeHarness(opts: { sysAuthAvailable?: boolean; sysAuthOk?: boolean; keyringAvailable?: boolean; lockdownStopFails?: boolean; routinePauseFails?: boolean } = {}) {
  const configRoot = path.join(scratch, "config");
  const dataRoot = path.join(scratch, "data");
  fs.mkdirSync(configRoot, { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });
  const log = new LogFile(path.join(dataRoot, "logs", "vibeforge.log"));
  let now = 1_700_000_000_000;
  let idleSeconds = 0;
  let sessionIdleSeconds = 0;
  const pushedLocks: LockState[] = [];
  const lockEvents: Array<{ locked: boolean; reason: string | null }> = [];
  const killed: string[] = [];
  let lockdownStops = 0;
  let dockCleared = 0;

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
      kill: async (id) => {
        killed.push(id);
      },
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

  const keyring = new Keyring({ configRoot, platform: "linux" });
  if (opts.keyringAvailable) {
    keyring.initialize({
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptString: (text) => Buffer.from(`sealed:${text}`, "utf8"),
      decryptString: (buf) => buf.toString("utf8").replace(/^sealed:/, ""),
    });
  } else {
    keyring.initialize(null);
  }

  const systemAuth = new SystemAuth({
    platform: "linux",
    env: opts.sysAuthAvailable ? { WAYLAND_DISPLAY: "wayland-1" } : {},
    resolveBin: opts.sysAuthAvailable ? (name) => (name === "pkexec" || name === "true" ? `/usr/bin/${name}` : null) : () => null,
    spawnImpl: async () => ({ stdout: "", stderr: "", code: opts.sysAuthOk === false ? 126 : 0 }),
    now: () => now,
  });

  const liveSessions = [{ ptyId: "live-1" }, { ptyId: "live-2" }];
  const security = new SecurityController({
    configRoot,
    dataRoot,
    getSettings: () => service.getSettings(),
    saveSettings: (patch) => service.saveSettings(patch),
    writeSettingsRaw: (next) => service.store.writeSettings(next),
    liveCount: () => liveSessions.length,
    listLive: () => liveSessions,
    killPty: async (id) => {
      killed.push(id);
    },
    pairedMachinesCount: () => 2,
    emitTopics: (...topics) => service.emit(...topics),
    pushLockState: (state) => pushedLocks.push(state),
    onLockChanged: (locked, reason) => lockEvents.push({ locked, reason }),
    lockdownStops: () => [
      ["first", () => {
        lockdownStops += 1;
      }],
      ["breaks", () => {
        if (opts.lockdownStopFails) throw new Error("could not stop");
      }],
      ["last", () => {
        lockdownStops += 1;
      }],
    ],
    pauseRoutines: () => {
      if (opts.routinePauseFails) throw new Error("routines unreadable");
      let paused = 0;
      for (const routine of service.listRoutines()) {
        if (!routine.enabled) continue;
        service.setRoutineEnabled(routine.id, false);
        paused += 1;
      }
      return paused;
    },
    clearDockData: async () => {
      dockCleared += 1;
    },
    getSystemIdleTime: () => idleSeconds,
    getSessionIdleTime: () => sessionIdleSeconds,
    keyring,
    systemAuth,
    now: () => now,
  });

  const ctx = new MainContext({
    roots: { configRoot, dataRoot },
    log,
    supervisor: { running: true, runtime: null, write: async () => undefined, send: async () => undefined, resize: async () => undefined, snapshot: async () => ({ ansi: "", plain: "", seq: 0, cols: 80, rows: 24, alive: true }) } as never,
    words: {
      language: "en",
      say: (key: string) => ({ "main.lockedNotifyTitle": "VibeForge", "main.lockedNotifyBody": "New activity — unlock VibeForge to view." })[key] ?? key,
      count: (_base: string, n: number) => String(n),
      coreText: (s: string) => s,
    } as never,
    appRoot: scratch,
    install: "checkout",
    palette: { name: "omarchy", background: "#000000" } as never,
  });
  ctx.service = service;
  ctx.setLockCheck(() => security.isLocked());

  const syncedMachines: string[] = [];
  const fakeSync = {
    view: async () => ({ available: true, enabled: false, running: false, error: null, engineVersion: "", firewall: null, me: null, machines: [], requests: [], shares: [], offers: [], conflicts: [] }),
    install: async () => undefined,
    addMachine: async (code: string) => {
      syncedMachines.push(code);
    },
    acceptRequest: async (id: string) => {
      syncedMachines.push(`accept:${id}`);
    },
    ignoreRequest: async () => undefined,
    removeMachine: async () => undefined,
  };

  const dispatch = createIpcDispatcher(ctx, {
    host: { error: null } as never,
    stats: {} as never,
    tray: { autostart: false, setAutostart: () => undefined, sync: () => undefined, attention: () => undefined, checkHost: async () => true } as never,
    updater: { get: () => ({ current: "3.19.1", latest: null, available: false, checking: false, checkedAt: null, error: null, install: "checkout", command: null, between: [], goBack: null }), check: async () => ({}) } as never,
    voice: { status: () => ({}), startDownload: () => undefined } as never,
    call: { get: () => ({}) } as never,
    dock: { show: () => undefined, hide: () => undefined, release: () => undefined, capture: async () => null, command: () => undefined } as never,
    sync: fakeSync as never,
    notify: () => undefined,
    refreshPalette: () => undefined,
    security,
  });

  return {
    configRoot,
    dataRoot,
    log,
    service,
    ctx,
    security,
    dispatch,
    pushedLocks,
    lockEvents,
    killed,
    syncedMachines,
    advanceMs: (ms: number) => {
      now += ms;
    },
    setIdleSeconds: (sec: number) => {
      idleSeconds = sec;
    },
    setSessionIdleSeconds: (sec: number) => {
      sessionIdleSeconds = sec;
    },
    getLockdownStops: () => lockdownStops,
    getDockCleared: () => dockCleared,
  };
}

describe("main-process App Lock, IPC gating, and push-event filtering", () => {
  it("gates all non-allowlisted IPCs while locked and allows only the lock-safe calls", async () => {
    const h = makeHarness();
    expect(isIpcAllowedWhileLocked("security.lockState")).toBe(true);
    expect(isIpcAllowedWhileLocked("security.unlock")).toBe(true);
    expect(isIpcAllowedWhileLocked("security.unlockSystem")).toBe(true);
    // Emergency Lockdown only tightens, so the lock screen may ask for it.
    expect(isIpcAllowedWhileLocked("security.lockdown")).toBe(true);
    expect(isIpcAllowedWhileLocked("app.palette")).toBe(true);
    expect(isIpcAllowedWhileLocked("settings.get")).toBe(false);
    expect(isIpcAllowedWhileLocked("app.info")).toBe(false);
    expect(isIpcAllowedWhileLocked("app.toggleDevTools")).toBe(false);

    // Cannot enable lock without a passcode or system auth (anti-lockout).
    await expect(h.dispatch("settings.save", { security: { lockEnabled: true } })).rejects.toThrow(SECURITY_ERRORS.noPasscode);

    // Set PIN and enable App Lock.
    expect(await h.dispatch("security.setPasscode", { kind: "pin", secret: "2468" })).toEqual({ ok: true });
    await h.dispatch("settings.save", { security: { lockEnabled: true } });

    const lockedState = (await h.dispatch("security.lock", "manual")) as LockState;
    expect(lockedState.locked).toBe(true);
    expect(lockedState.reason).toBe("manual");

    // Allowlisted calls succeed while locked.
    expect(await h.dispatch("app.palette")).toMatchObject({ name: "omarchy" });
    expect(((await h.dispatch("security.lockState")) as LockState).locked).toBe(true);

    // Sensitive calls are refused before handler execution.
    for (const blocked of ["settings.get", "settings.save", "app.info", "app.toggleDevTools", "app.clipboard", "app.logTail", "workspaces.list", "runs.list", "pty.write", "talk.sendNow", "talk.withdraw", "dock.show", "security.status", "security.auditList"]) {
      await expect(h.dispatch(blocked)).rejects.toThrow(SECURITY_ERRORS.locked);
    }

    // Wrong PIN fails and audits; right PIN unlocks.
    expect(await h.dispatch("security.unlock", "0000")).toMatchObject({ ok: false, reason: "invalid", failedAttempts: 1 });
    expect(await h.dispatch("security.unlock", "2468")).toEqual({ ok: true });
    expect(((await h.dispatch("security.lockState")) as LockState).locked).toBe(false);
    // Now normal IPCs succeed again.
    expect(await h.dispatch("settings.get")).toBeTruthy();
    for (const method of ["talk.sendNow", "talk.withdraw"]) await expect(h.dispatch(method, "gone")).rejects.toThrow("That message doesn't wait any more.");
  });

  it("filters MainContext push events and holds notices while locked", () => {
    const h = makeHarness();
    const sent: unknown[][] = [];
    h.ctx.win = {
      isDestroyed: () => false,
      webContents: { send: (...args: unknown[]) => sent.push(args) },
    } as never;
    h.ctx.takeNotices(); // mark page listening

    expect(filterEventWhileLocked("security-lock", h.security.lockState())).toMatchObject({ allow: true });
    expect(filterEventWhileLocked("palette", h.ctx.palette)).toMatchObject({ allow: true });
    expect(filterEventWhileLocked("changed", ["workspaces", "security"])).toEqual({ allow: true, payload: ["security"] });
    expect(filterEventWhileLocked("changed", ["workspaces", "live"])).toEqual({ allow: false });
    expect(filterEventWhileLocked("pty-data", { ptyId: "p1", data: "secret", first: 1, seq: 1 })).toEqual({ allow: false });

    h.ctx.setLockCheck(() => true);
    h.ctx.send("pty-data", { ptyId: "p1", data: "leak", first: 1, seq: 1 });
    h.ctx.send("changed", ["runs", "workspaces"]);
    h.ctx.send("changed", ["runs", "security"]);
    h.ctx.send("security-lock", h.security.lockState());
    h.ctx.notice({ id: "errors", count: 1 });

    expect(sent).toEqual([
      ["vf:changed", ["security"]],
      ["vf:security-lock", h.security.lockState()],
    ]);
    // Held notice is preserved for when the window unlocks and reloads Shell.
    h.ctx.setLockCheck(() => false);
    expect(h.ctx.takeNotices()).toEqual([{ id: "errors", count: 1 }]);
  });

  it("triggers lock on launch/tray-wake, close-to-tray, OS lock/suspend, and idle timeout (both OS & app activity)", async () => {
    const h = makeHarness();
    await h.security.setPasscode({ kind: "pin", secret: "1234" });
    h.service.saveSettings({
      security: { lockEnabled: true, lockOnLaunch: true, lockOnCloseToTray: true, lockOnSystemLock: true, idleLockMinutes: 5 },
    });

    // Startup hidden -> tray-wake lock
    const wake = await h.security.initialize({ startHidden: true });
    expect(wake.locked).toBe(true);
    expect(wake.reason).toBe("tray-wake");

    await h.security.unlock("1234");
    expect(h.security.onCloseToTray()?.reason).toBe("close-to-tray");

    await h.security.unlock("1234");
    expect(h.security.onSystemLock("system-lock")?.reason).toBe("system-lock");

    await h.security.unlock("1234");
    expect(h.security.onSystemLock("suspend")?.reason).toBe("suspend");

    // Idle auto-lock via app inactivity (works even when Wayland getSystemIdleTime returns 0)
    await h.security.unlock("1234");
    h.setIdleSeconds(0);
    h.advanceMs(4 * 60_000);
    expect(h.security.checkIdle()).toBeNull();
    h.security.recordActivity();
    h.advanceMs(4 * 60_000);
    expect(h.security.checkIdle()).toBeNull();
    h.advanceMs(60_001);
    expect(h.security.checkIdle()?.reason).toBe("idle");

    // Idle auto-lock via OS idle time
    await h.security.unlock("1234");
    h.setIdleSeconds(5 * 60);
    expect(h.security.checkIdle()?.reason).toBe("idle");
  });

  it("locks on idle although the window keeps calling by itself, and stays open while the person is at it", async () => {
    const h = makeHarness();
    await h.security.setPasscode({ kind: "pin", secret: "1234" });
    h.service.saveSettings({ security: { lockEnabled: true, idleLockMinutes: 5 } });

    // The window refreshes its lists every 30 s with nobody there: none of that is activity.
    for (let i = 1; i <= 10; i += 1) {
      h.advanceMs(30_000);
      await h.dispatch("workspaces.list");
      await h.dispatch("settings.get");
      if (i < 10) expect(h.security.checkIdle()).toBeNull();
    }
    expect(h.security.checkIdle()?.reason).toBe("idle");

    // A key, a click or the wheel in the window is: ten minutes of them and it stays open.
    await h.security.unlock("1234");
    for (let i = 1; i <= 20; i += 1) {
      h.advanceMs(30_000);
      await h.dispatch("security.activity");
      expect(h.security.checkIdle()).toBeNull();
    }

    // Where the compositor gives Chromium no idle time, logind's idle hint still counts.
    h.setIdleSeconds(0);
    h.setSessionIdleSeconds(5 * 60);
    expect(h.security.checkIdle()?.reason).toBe("idle");
  });

  it("listens to the desktop session only while a lock trigger needs it", async () => {
    const h = makeHarness();
    expect(h.security.wantsSessionWatch()).toBe(false);
    await h.security.setPasscode({ kind: "pin", secret: "1234" });
    h.service.saveSettings({ security: { lockEnabled: true, lockOnSystemLock: true, idleLockMinutes: 0 } });
    expect(h.security.wantsSessionWatch()).toBe(true);
    h.service.saveSettings({ security: { lockOnSystemLock: false, idleLockMinutes: 15 } });
    expect(h.security.wantsSessionWatch()).toBe(true);
    h.service.saveSettings({ security: { idleLockMinutes: 0 } });
    expect(h.security.wantsSessionWatch()).toBe(false);
  });

  it("counts keys, clicks and the wheel as the person, not the pointer passing over", () => {
    for (const type of ["mouseDown", "mouseWheel", "rawKeyDown", "keyDown", "char", "touchStart", "gestureTap"]) expect(isPersonInput(type)).toBe(true);
    for (const type of ["mouseMove", "mouseEnter", "mouseLeave", "mouseUp", "keyUp", "undefined", ""]) expect(isPersonInput(type)).toBe(false);
  });

  it("prevents unauthenticated passcode overwrite/clear and supports system auth unlock & recovery", async () => {
    const h = makeHarness({ sysAuthAvailable: true, sysAuthOk: true });
    await h.security.initialize();
    await h.security.setPasscode({ kind: "pin", secret: "1111" });
    h.service.saveSettings({ security: { lockEnabled: true, systemAuthEnabled: true } });

    // Cannot overwrite or clear without current secret or system auth
    expect(await h.security.setPasscode({ kind: "pin", secret: "9999" })).toMatchObject({ ok: false, reason: "invalid" });
    expect(await h.security.clearPasscode({ currentSecret: "0000" })).toMatchObject({ ok: false, reason: "invalid" });

    // System auth unlock clears lock and resets failed-attempt backoff
    h.security.lock("manual");
    expect(await h.security.unlockSystem()).toEqual({ ok: true });
    expect(h.security.isLocked()).toBe(false);
    expect(h.security.lockState().failedAttempts).toBe(0);

    // Clear passcode with valid secret while system auth is disabled forces lockEnabled = false (anti-lockout)
    h.service.saveSettings({ security: { systemAuthEnabled: false } });
    expect(await h.security.clearPasscode({ currentSecret: "1111" })).toEqual({ ok: true });
    expect(h.service.getSettings().security.lockEnabled).toBe(false);
  });

  it("detects DevTools accelerators to block while locked", () => {
    expect(isDevToolsInput({ key: "F12" })).toBe(true);
    expect(isDevToolsInput({ key: "I", control: true, shift: true })).toBe(true);
    expect(isDevToolsInput({ key: "j", control: true, shift: true })).toBe(true);
    expect(isDevToolsInput({ key: "l", control: true, alt: true })).toBe(false);
  });
});

describe("Step-Up Auth enforcement, Emergency Lockdown, and OS Keyring sealing", () => {
  it("enforces single-use, 60s TTL, atomic multi-action Step-Up grants and clears them on lock", async () => {
    const h = makeHarness();
    await h.dispatch("security.setPasscode", { kind: "pin", secret: "4321" });
    await h.dispatch("settings.save", { security: { lockEnabled: true, stepUpAuth: true } });

    // Sensitive mutations denied without Step-Up grant
    await expect(h.dispatch("settings.save", { security: { stepUpAuth: false } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(h.dispatch("settings.save", { security: { lockEnabled: false } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(h.dispatch("settings.save", { orchestrator: { ...defaultSettings().orchestrator, mode: "never" } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(h.dispatch("settings.save", { companion: { enabled: true } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(
      h.dispatch("settings.save", {
        computerUse: { on: true, app: { see: true, pointer: true, keys: true }, browser: { see: true, pointer: true, keys: true }, desktop: { see: true, pointer: false, keys: false } },
      }),
    ).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(h.dispatch("sync.addMachine", "ABC")).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(h.dispatch("engines.save", [])).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);

    // Multi-action atomicity: granting ONLY viby-never-ask must fail AND NOT consume the grant!
    const g1 = await h.dispatch("security.stepUp", "viby-never-ask", { kind: "passcode", secret: "4321" });
    expect(g1).toMatchObject({ ok: true });
    await expect(
      h.dispatch("settings.save", {
        orchestrator: { ...defaultSettings().orchestrator, mode: "never" },
        companion: { enabled: true },
      }),
    ).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);

    // Granting the second action now lets BOTH apply atomically (first grant was preserved)
    expect(await h.dispatch("security.stepUp", "enable-companion", { kind: "passcode", secret: "4321" })).toMatchObject({ ok: true });
    await h.dispatch("settings.save", {
      orchestrator: { ...defaultSettings().orchestrator, mode: "never" },
      companion: { enabled: true },
    });
    expect(h.service.getSettings().orchestrator.mode).toBe("never");
    expect(h.service.getSettings().companion.enabled).toBe(true);

    // Grants are single-use; second sync-pair after one grant fails
    expect(await h.dispatch("security.stepUp", "sync-pair", { kind: "passcode", secret: "4321" })).toMatchObject({ ok: true });
    await h.dispatch("sync.addMachine", "MACHINE-1");
    expect(h.syncedMachines).toEqual(["MACHINE-1"]);
    await expect(h.dispatch("sync.addMachine", "MACHINE-2")).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);

    // Grants expire after TTL (60s)
    expect(await h.dispatch("security.stepUp", "edit-engines", { kind: "passcode", secret: "4321" })).toMatchObject({ ok: true });
    h.advanceMs(61_000);
    await expect(h.dispatch("engines.save", [])).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);

    // Locking immediately clears any pending Step-Up grants
    expect(await h.dispatch("security.stepUp", "edit-engines", { kind: "passcode", secret: "4321" })).toMatchObject({ ok: true });
    h.security.lock("manual");
    await h.security.unlock("4321");
    await expect(h.dispatch("engines.save", [])).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);

    // Phone companion cannot bypass Step-Up by switching Viby to "never"
    h.service.saveSettings({ orchestrator: { ...h.service.getSettings().orchestrator, mode: "go" } });
    const phoneOrch = orchestratorFor({
      service: h.service,
      canHear: () => false,
      log: () => undefined,
      isStepUpActive: () => h.security.isStepUpActive(),
      onAudit: (ev) => void h.security.audit(ev),
    });
    expect(() => phoneOrch.settings({ mode: "never" })).toThrow(SECURITY_ERRORS.stepUpRequired);
  });

  it("asks the passcode before a lock trigger or protection goes off, a path is removed, the server command changes or the audit log is cleared", async () => {
    const h = makeHarness();
    await h.dispatch("security.setPasscode", { kind: "pin", secret: "4321" });
    await h.dispatch("settings.save", { security: { lockEnabled: true, stepUpAuth: true, companionReadOnly: true, strictOffline: true } });
    const confirm = async () => expect(await h.dispatch("security.stepUp", "loosen-security", { kind: "passcode", secret: "4321" })).toMatchObject({ ok: true });

    for (const patch of [
      { lockOnLaunch: false },
      { lockOnCloseToTray: false },
      { lockOnSystemLock: false },
      { idleLockMinutes: 0 },
      { idleLockMinutes: 30 },
      { companionReadOnly: false },
      { strictOffline: false },
      { secretScrubbing: false },
      { systemAuthEnabled: true },
      { protectedPaths: [] },
    ]) {
      await expect(h.dispatch("settings.save", { security: patch })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    }
    await expect(h.dispatch("security.auditClear")).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await expect(h.dispatch("settings.save", { local: { server: { command: "./serve.sh" } } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    // Another spelling of Never ask is still Never ask.
    await expect(h.dispatch("settings.save", { orchestrator: { ...defaultSettings().orchestrator, mode: "auto" } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    expect(h.service.getSettings().orchestrator.mode).not.toBe("never");
    expect(h.service.getSettings().security).toMatchObject({ lockOnLaunch: true, idleLockMinutes: 15, companionReadOnly: true, strictOffline: true, secretScrubbing: true });

    // Confirmed once, one such change goes through; the next asks again.
    await confirm();
    await h.dispatch("settings.save", { security: { lockOnLaunch: false } });
    expect(h.service.getSettings().security.lockOnLaunch).toBe(false);
    await expect(h.dispatch("settings.save", { security: { lockOnCloseToTray: false } })).rejects.toThrow(SECURITY_ERRORS.stepUpRequired);
    await confirm();
    await h.dispatch("security.auditClear");
    expect(await h.dispatch("security.stepUp", "edit-local-server", { kind: "passcode", secret: "4321" })).toMatchObject({ ok: true });
    await h.dispatch("settings.save", { local: { server: { command: "./serve.sh" } } });
    expect(h.service.getSettings().local.server.command).toBe("./serve.sh");

    // Tightening, and what was never gated, needs nothing.
    await h.dispatch("settings.save", { security: { lockOnLaunch: true, idleLockMinutes: 5, secretScrubbing: true } });
    await h.dispatch("settings.save", { notify: false });
  });

  it("executes Emergency Lockdown, stops live agents when requested, locks app, and records audit event", async () => {
    const h = makeHarness();
    await h.security.setPasscode({ kind: "pin", secret: "5678" });
    h.service.saveSettings({
      orchestrator: { ...defaultSettings().orchestrator, mode: "never" },
      computerUse: { on: true, app: { see: true, pointer: true, keys: true }, browser: { see: true, pointer: true, keys: true }, desktop: { see: true, pointer: true, keys: true } },
      companion: { enabled: true, screen: true },
      sync: { enabled: true, name: "desk" },
      security: { lockEnabled: true, controlSocketPolicy: "full" },
    });

    const result = await h.security.lockdown({ stopAgents: true, lockApp: true });
    expect(result.stoppedAgents).toBe(2);
    expect(h.killed).toEqual(["live-1", "live-2"]);
    expect(h.getLockdownStops()).toBe(2);
    expect(result.failed).toEqual([]);
    expect(h.security.isLocked()).toBe(true);

    const next = h.service.getSettings();
    expect(next.orchestrator.mode).toBe("plan");
    expect(next.computerUse.on).toBe(false);
    expect(next.computerUse.desktop).toEqual({ see: false, pointer: false, keys: false });
    expect(next.companion.enabled).toBe(false);
    // Remote Screen goes off with the phone page, and stays off when the page is turned back on.
    expect(next.companion.screen).toBe(false);
    expect(next.sync.enabled).toBe(false);
    expect(next.security.controlSocketPolicy).toBe("off");

    const events = h.security.auditList({ category: "lockdown" });
    expect(events[0]?.action).toBe("activate");
    expect(events[0]?.outcome).toBe("ok");
  });

  it("Lockdown also turns Viby's web access off, sets hand-offs to Ask first and pauses every routine", async () => {
    const h = makeHarness();
    const routine = (id: string, enabled: boolean) => ({
      id,
      name: id,
      agentId: "helper",
      enabled,
      schedule: { kind: "every" as const, minutes: 60 },
      prompt: "check",
      notify: false,
      timeoutMinutes: 120,
      isolated: false,
      copy: null,
      lastFiredAt: null,
      lastMissedAt: null,
      skippedSlots: null,
      shareCheckout: false,
    });
    const nightly = routine("nightly", true);
    const paused = routine("off-already", false);
    h.service.store.writeRoutine(nightly);
    h.service.store.writeRoutine(paused);
    const start = h.service.getSettings();
    h.service.saveSettings({
      orchestrator: { ...start.orchestrator, mode: "never", web: { ...start.orchestrator.web!, on: true } },
      agentTalk: { ...start.agentTalk, on: true, handOff: "go" },
    });

    const result = await h.security.lockdown();
    expect(result.pausedRoutines).toBe(1);
    expect(result.actions).toEqual(expect.arrayContaining(["viby-plan", "viby-web-off", "hand-off-ask", "routines-paused"]));
    const next = h.service.getSettings();
    expect(next.orchestrator.web?.on).toBe(false);
    expect(next.agentTalk.handOff).toBe("ask");
    // Still set up as before, only switched off, for the person to turn back on.
    expect(next.agentTalk.on).toBe(true);
    const routines = h.service.listRoutines();
    expect(routines.find((item) => item.id === nightly.id)?.enabled).toBe(false);
    expect(routines.find((item) => item.id === paused.id)?.enabled).toBe(false);
  });

  it("carries the rest of a Lockdown out when one stop fails, and says what failed", async () => {
    const h = makeHarness({ lockdownStopFails: true, routinePauseFails: true });
    h.service.saveSettings({ companion: { enabled: true }, sync: { enabled: true, name: "desk" }, security: { controlSocketPolicy: "full" } });

    const result = await h.security.lockdown();
    // The stop after the failing one still ran, and so did everything after the stops.
    expect(h.getLockdownStops()).toBe(2);
    expect(result.failed).toEqual(["breaks", "routines"]);
    const next = h.service.getSettings();
    expect(next.orchestrator.mode).toBe("plan");
    expect(next.companion.enabled).toBe(false);
    expect(next.sync.enabled).toBe(false);
    expect(next.security.controlSocketPolicy).toBe("off");
    const event = h.security.auditList({ category: "lockdown" })[0];
    expect(event?.outcome).toBe("failed");
    expect(event?.summary).toContain("could not switch off: breaks, routines");
    expect(event?.meta?.failed).toBe("breaks,routines");
  });

  it("runs Lockdown from the lock screen without the passcode, where it only switches things off", async () => {
    const h = makeHarness();
    await h.dispatch("security.setPasscode", { kind: "pin", secret: "2468" });
    await h.dispatch("settings.save", { security: { lockEnabled: true, controlSocketPolicy: "full" }, companion: { enabled: true } });
    await h.dispatch("security.lock", "manual");

    // Asked to stop agents too, as a passer-by could: it doesn't.
    const result = (await h.dispatch("security.lockdown", { stopAgents: true, lockApp: true })) as { stoppedAgents: number; actions: string[] };
    expect(result.stoppedAgents).toBe(0);
    expect(h.killed).toEqual([]);
    expect(result.actions).not.toContain("agents-stopped");
    expect(h.service.getSettings().companion.enabled).toBe(false);
    expect(h.service.getSettings().security.controlSocketPolicy).toBe("off");
    expect(h.security.auditList({ category: "lockdown" })[0]?.meta?.whileLocked).toBe(true);
    // Still locked, and everything else is still refused.
    expect(h.security.isLocked()).toBe(true);
    await expect(h.dispatch("settings.get")).rejects.toThrow(SECURITY_ERRORS.locked);
  });

  it("seals companion.token into OS Keyring on settings.save and hydrates it on settings.get", async () => {
    const h = makeHarness({ keyringAvailable: true });
    const saved = (await h.dispatch("settings.save", { companion: { enabled: true } })) as ReturnType<typeof defaultSettings>;
    expect(saved.companion.token).toMatch(/^vf_[0-9a-f]{32}$/);

    // On-disk settings.json stores ONLY the sentinel, never the plaintext token.
    const rawSettings = fs.readFileSync(path.join(h.configRoot, "settings.json"), "utf8");
    expect(rawSettings).toContain(KEYRING_TOKEN_SENTINEL);
    expect(rawSettings).not.toContain(saved.companion.token);

    // settings.get hydrates the real token back for the UI.
    const readBack = (await h.dispatch("settings.get")) as ReturnType<typeof defaultSettings>;
    expect(readBack.companion.token).toBe(saved.companion.token);

    // Explicit rotation (token: "") generates a new token and seals the new one.
    const rotated = (await h.dispatch("settings.save", { companion: { token: "" } })) as ReturnType<typeof defaultSettings>;
    expect(rotated.companion.token).toMatch(/^vf_[0-9a-f]{32}$/);
    expect(rotated.companion.token).not.toBe(saved.companion.token);
    expect(fs.readFileSync(path.join(h.configRoot, "settings.json"), "utf8")).toContain(KEYRING_TOKEN_SENTINEL);
  });

  it("moves a pairing code already saved in plain text into the keyring the first time one is usable", async () => {
    const h = makeHarness({ keyringAvailable: true });
    // As earlier versions left it on Hyprland, where no keyring was ever chosen: the code itself in settings.json.
    const plain = h.service.saveSettings({ companion: { enabled: true } }).companion.token;
    const file = path.join(h.configRoot, "settings.json");
    expect(plain).toMatch(/^vf_[0-9a-f]{32}$/);
    expect(fs.readFileSync(file, "utf8")).toContain(plain);

    await h.security.initialize();
    const raw = fs.readFileSync(file, "utf8");
    expect(raw).toContain(KEYRING_TOKEN_SENTINEL);
    expect(raw).not.toContain(plain);
    // The same code still pairs: phones already paired keep working.
    expect(h.security.resolveCompanionToken(h.service.getSettings().companion.token)).toBe(plain);
    expect(((await h.dispatch("settings.get")) as ReturnType<typeof defaultSettings>).companion.token).toBe(plain);
  });

  it("seals each search service's key in the keyring on its own, never shows it to the window again, and clears it", async () => {
    const h = makeHarness({ keyringAvailable: true });
    const current = h.service.getSettings().orchestrator;
    const key = "BSA-test-search-key-0123456789";
    const saved = (await h.dispatch("settings.save", { orchestrator: { ...current, web: { on: true, search: "brave", url: "", key: "", keys: { brave: key } } } })) as ReturnType<typeof defaultSettings>;
    // The window only ever sees the sentinel, from save and from get.
    expect(saved.orchestrator.web?.keys).toEqual({ brave: KEYRING_TOKEN_SENTINEL });
    expect(((await h.dispatch("settings.get")) as ReturnType<typeof defaultSettings>).orchestrator.web?.keys).toEqual({ brave: KEYRING_TOKEN_SENTINEL });
    expect(fs.readFileSync(path.join(h.configRoot, "settings.json"), "utf8")).not.toContain(key);
    const stored = () => h.service.getSettings().orchestrator.web?.keys ?? {};
    // A search gets the real key back, for that service only.
    expect(h.security.resolveWebSearchKey(stored().brave ?? "", "brave")).toBe(key);
    expect(h.security.resolveWebSearchKey(KEYRING_TOKEN_SENTINEL, "tavily")).toBe("");

    // Saving the sentinel back (another Viby setting changed in the window) keeps the key.
    await h.dispatch("settings.save", { orchestrator: { ...saved.orchestrator, mode: "plan" } });
    expect(h.security.resolveWebSearchKey(stored().brave ?? "", "brave")).toBe(key);

    // Picking the other service and giving it a key of its own leaves the first where it was.
    const tavily = "tvly-test-search-key-0123456789";
    const both = (await h.dispatch("settings.save", {
      orchestrator: { ...saved.orchestrator, web: { ...saved.orchestrator.web!, search: "tavily", keys: { ...saved.orchestrator.web!.keys, tavily } } },
    })) as ReturnType<typeof defaultSettings>;
    expect(both.orchestrator.web?.keys).toEqual({ brave: KEYRING_TOKEN_SENTINEL, tavily: KEYRING_TOKEN_SENTINEL });
    expect(h.security.resolveWebSearchKey(stored().tavily ?? "", "tavily")).toBe(tavily);
    expect(h.security.resolveWebSearchKey(stored().brave ?? "", "brave")).toBe(key);

    // Removing one clears it, in the keyring too, and only it.
    await h.dispatch("settings.save", { orchestrator: { ...both.orchestrator, web: { ...both.orchestrator.web!, keys: { ...both.orchestrator.web!.keys, brave: "" } } } });
    expect(stored()).toEqual({ tavily: KEYRING_TOKEN_SENTINEL });
    expect(h.security.resolveWebSearchKey(KEYRING_TOKEN_SENTINEL, "brave")).toBe("");
    expect(h.security.resolveWebSearchKey(stored().tavily ?? "", "tavily")).toBe(tavily);
  });

  it("moves 3.24.0's one sealed search key to the service it belongs to, and drops one it can't place", async () => {
    // A Tavily key saved while Tavily was picked, then Brave picked: 3.24.0 would have sent it to Brave.
    const h = makeHarness({ keyringAvailable: true });
    h.security.keyring.setSecret(WEB_SEARCH_KEY, "tvly-old-key-0123456789");
    h.service.saveSettings({ orchestrator: { ...h.service.getSettings().orchestrator, web: { on: true, search: "brave", url: "", key: KEYRING_TOKEN_SENTINEL } } });
    h.security.migrateWebSearchKey();
    const web = h.service.getSettings().orchestrator.web!;
    expect(web.key).toBe("");
    expect(web.keys).toEqual({ tavily: KEYRING_TOKEN_SENTINEL });
    expect(h.security.resolveWebSearchKey(web.keys?.tavily ?? "", "tavily")).toBe("tvly-old-key-0123456789");
    expect(h.security.resolveWebSearchKey(KEYRING_TOKEN_SENTINEL, "brave")).toBe("");
    expect(h.security.keyring.getSecret(WEB_SEARCH_KEY)).toBeNull();

    // A key of no known shape, with the planner picked now: nobody can say whose it was.
    const other = makeHarness({ keyringAvailable: true });
    other.security.keyring.setSecret(WEB_SEARCH_KEY, "some-key-0123456789");
    other.service.saveSettings({ orchestrator: { ...other.service.getSettings().orchestrator, web: { on: true, search: "planner", url: "", key: KEYRING_TOKEN_SENTINEL } } });
    other.security.migrateWebSearchKey();
    expect(other.service.getSettings().orchestrator.web).toMatchObject({ key: "" });
    expect(other.service.getSettings().orchestrator.web?.keys).toBeUndefined();
    expect(other.security.keyring.getSecret(WEB_SEARCH_KEY)).toBeNull();
  });
});

describe("surface guards: control socket, tray, notify, dock, offline, computer-use, scrollback", () => {
  it("enforces control socket policies (full / voice-only / off), lock voice denial, and remote pause", async () => {
    const h = makeHarness();
    const sock = path.join(scratch, "ctrl.sock");
    const voices: string[] = [];
    let policy: "full" | "voice-only" | "off" = "full";
    let locked = false;
    let remotePaused = false;

    const stop = listenControl(
      sock,
      h.log,
      (action) => voices.push(action),
      (req, gone) => answerTalk(h.ctx, req, gone),
      {
        policy: () => policy,
        isLocked: () => locked,
        isRemotePaused: () => remotePaused,
        onAudit: (ev) => void h.security.audit(ev),
      },
    );
    // Wait briefly for unix socket listen.
    for (let i = 0; i < 40 && !fs.existsSync(sock); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    const sendLine = (line: string) =>
      new Promise<string>((resolve, reject) => {
        const client = net.connect(sock, () => client.end(`${line}\n`));
        let out = "";
        client.setEncoding("utf8").on("data", (c) => (out += c));
        client.on("end", () => resolve(out.trim()));
        client.on("error", reject);
      });

    try {
      // Full policy allows both voice & talk
      await sendLine("voice start");
      expect(voices).toEqual(["start"]);
      expect(JSON.parse(await sendLine(JSON.stringify({ op: "who" })))).toMatchObject({ ok: true });

      // Voice-only blocks talk but allows voice
      policy = "voice-only";
      await sendLine("voice stop");
      expect(voices).toEqual(["start", "stop"]);
      expect(JSON.parse(await sendLine(JSON.stringify({ op: "who" })))).toEqual({ ok: false, error: SECURITY_ERRORS.controlVoiceOnly });

      // Locked ALWAYS blocks voice even when remotePaused is false
      locked = true;
      remotePaused = false;
      await sendLine("voice start");
      expect(voices).toEqual(["start", "stop"]);

      // Full policy + remotePaused blocks talk while locked
      policy = "full";
      remotePaused = true;
      expect(JSON.parse(await sendLine(JSON.stringify({ op: "who" })))).toEqual({ ok: false, error: SECURITY_ERRORS.remotePaused });

      // Off blocks both voice & talk
      locked = false;
      remotePaused = false;
      policy = "off";
      await sendLine("voice cancel");
      expect(voices).toEqual(["start", "stop"]);
      expect(JSON.parse(await sendLine(JSON.stringify({ op: "who" })))).toEqual({ ok: false, error: SECURITY_ERRORS.controlOff });
    } finally {
      stop();
    }
  });

  it("hides project/waiter names in the tray when locked and offers Lock VibeForge when unlocked", () => {
    const words = {
      say: (key: string) =>
        ({
          "tray.status.locked": "Locked",
          "tray.menu.lock": "Lock VibeForge",
          "tray.menu.unlock": "Unlock VibeForge",
          "tray.menu.open": "Open VibeForge",
          "tray.menu.quit": "Quit",
          "tray.menu.settings": "Settings",
          "tray.status.nothing": "Nothing running",
        })[key] ?? key,
      count: (_base: string, n: number) => `${n}`,
    };
    let lockedCalls = 0;
    const icon = new TrayIcon(
      "/icon.png",
      { mark: "#ffaa00", outline: "#000000", call: "#ff5500" },
      {
        open: () => undefined,
        hangUp: () => undefined,
        goAnywhere: () => undefined,
        openWaiter: () => undefined,
        settings: () => undefined,
        setSounds: () => undefined,
        setNotify: () => undefined,
        setAutostart: () => undefined,
        lock: () => {
          lockedCalls += 1;
        },
        unlock: () => undefined,
        quit: () => undefined,
      },
      words as never,
    );

    icon.show({ language: "en", live: 2, waiting: 1, waiters: ["SecretProject · Claude"], sounds: true, notify: true, autostart: false, call: false, locked: false, lockEnabled: true });
    const tray = mockTrays.at(-1)!;
    const lockItem = tray.menu.find((item) => item.label === "Lock VibeForge");
    expect(lockItem).toBeDefined();
    lockItem?.click?.();
    expect(lockedCalls).toBe(1);

    // Locked tray hides every waiter name and setting toggle
    icon.update({ language: "en", live: 2, waiting: 1, waiters: ["SecretProject · Claude"], sounds: true, notify: true, autostart: false, call: true, locked: true, lockEnabled: true });
    expect(tray.tip).toBe("VibeForge · Locked");
    expect(tray.menu.map((item) => item.label ?? item.type)).toEqual(["Locked", "Unlock VibeForge", "separator", "Quit"]);
    expect(JSON.stringify(tray.menu)).not.toContain("SecretProject");

    // With Emergency Lockdown wired in, the locked menu offers it too.
    let lockdowns = 0;
    const withLockdown = new TrayIcon(
      "/icon.png",
      { mark: "#ffaa00", outline: "#000000", call: "#ff5500" },
      {
        open: () => undefined,
        hangUp: () => undefined,
        goAnywhere: () => undefined,
        openWaiter: () => undefined,
        settings: () => undefined,
        setSounds: () => undefined,
        setNotify: () => undefined,
        setAutostart: () => undefined,
        lockdown: () => {
          lockdowns += 1;
        },
        quit: () => undefined,
      },
      { ...words, say: (key: string) => (key === "security.lockdown.button" ? "Emergency Lockdown" : words.say(key)) } as never,
    );
    withLockdown.show({ language: "en", live: 1, waiting: 0, waiters: [], sounds: true, notify: true, autostart: false, call: false, locked: true, lockEnabled: true });
    const lockedTray = mockTrays.at(-1)!;
    expect(lockedTray.menu.map((item) => item.label ?? item.type)).toEqual(["Locked", "Unlock VibeForge", "separator", "Emergency Lockdown", "Quit"]);
    lockedTray.menu.find((item) => item.label === "Emergency Lockdown")?.click?.();
    expect(lockdowns).toBe(1);
  });

  it("says each new pairing on the desktop (redacted while locked) and opens Settings → Phone & remote", () => {
    const h = makeHarness();
    const words = { say: (key: string, vars?: Record<string, string | number>) => `${key}${vars ? ` ${JSON.stringify(vars)}` : ""}` };
    expect(pairedNote(words as never, "iPhone", [])).toEqual({
      title: "main.phonePaired",
      body: 'main.phonePairedBody {"name":"iPhone"}',
      route: { view: "settings", section: "phone" },
    });
    expect(pairedNote(words as never, "Android (Pixel 9)", ["Phone 0"]).body).toBe('main.phonePairedDropped {"name":"Android (Pixel 9)","oldest":"Phone 0"}');
    // Wired through companionWire to the desktop notifier: away from the window it is a desktop
    // notification, and while locked it says only that there is new activity.
    let locked = false;
    const notify = desktopNotifier(h.ctx, { isLocked: () => locked, shouldRedactNotifications: () => true });
    const wire = companionWire(h.ctx, { planSummary: async () => null }, { transcribe: async () => ({ text: "", empty: "short" as const }), canTranscribe: () => false } as never, undefined, h.security, undefined, notify);
    wire.paired?.("iPhone", []);
    expect(mockNotifications.at(-1)).toMatchObject({ title: "main.phonePaired" });
    locked = true;
    wire.paired?.("iPhone", []);
    expect(mockNotifications.at(-1)).toMatchObject({ title: "VibeForge", body: "New activity — unlock VibeForge to view." });
  });

  it("masks what notifications and the tray say while Streamer Mode is on, as the window does (audit L-25)", () => {
    const token = ["sk-ant-api03-", "1234567890abcdefABCDEF"].join("");
    expect(maskForStream(`Claude finished in /home/alice/Projects/secret-repo on desk.tail1234.ts.net (192.168.1.20), key ${token}`)).toBe(
      "Claude finished in /••••/•••• on ••••••••.ts.net (•••.•••.•••.•••), key [REDACTED]",
    );
    expect(maskForStream("Saved ~/Projects/acme/notes.md")).toBe("Saved ~/••••/••••");
    // Words, loopback and web addresses stay as they are.
    expect(maskForStream("Claude finished · 3 files changed, see http://127.0.0.1:5173/ or https://example.com/docs")).toBe(
      "Claude finished · 3 files changed, see http://127.0.0.1:5173/ or https://example.com/docs",
    );

    const h = makeHarness();
    const notify = desktopNotifier(h.ctx, { isLocked: () => false, shouldRedactNotifications: () => true });
    const note = { title: "Finished on desk.tail1234.ts.net", body: "Edited /home/alice/Projects/secret-repo/.env" };
    notify(note);
    expect(mockNotifications.at(-1)).toMatchObject(note);
    h.service.saveSettings({ security: { privacyMode: true } });
    notify(note);
    expect(mockNotifications.at(-1)).toMatchObject({ title: "Finished on ••••••••.ts.net", body: "Edited /••••/••••" });
    // In the window's own notes too, when the window is in use.
    const notices: unknown[] = [];
    (h.ctx as unknown as { notice: (shown: unknown) => void }).notice = (shown) => notices.push(shown);
    h.ctx.win = { isDestroyed: () => false, isVisible: () => true, isFocused: () => true, isMinimized: () => false, webContents: { send: () => undefined } } as never;
    notify(note);
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices)).not.toMatch(/tail1234|alice|secret-repo/);

    // The tray's list of who is waiting.
    const ctx = Object.assign(Object.create(h.ctx), { palette: { accent: "#ff5500", accent2: "#ffaa00", darkerBackground: "#000000" } });
    const tray = new TrayController(ctx, () => undefined, () => undefined, { isLocked: () => false, lock: () => undefined });
    (tray as unknown as { autostartPath: string }).autostartPath = path.join(scratch, "autostart", "vibeforge.desktop");
    h.service.saveSettings({ tray: true });
    tray.attention({ count: 1, waiters: [{ label: "Claude · /home/alice/Projects/secret-repo", route: null }] });
    expect(JSON.stringify(mockTrays.at(-1)?.menu)).toContain("Claude · /••••/••••");
    expect(JSON.stringify(mockTrays.at(-1)?.menu)).not.toContain("alice");
    h.service.saveSettings({ security: { privacyMode: false } });
    tray.sync();
    expect(JSON.stringify(mockTrays.at(-1)?.menu)).toContain("Claude · /home/alice/Projects/secret-repo");
  });

  it("Pair another device gives the current code 5 more minutes, from the window only, and writes it down", async () => {
    const h = makeHarness();
    await h.dispatch("settings.save", { companion: { enabled: true } });
    const code = h.service.getSettings().companion.token;
    // Off, there is nothing to renew.
    await expect(h.dispatch("companion.renewCode")).rejects.toThrow(/don't expire/);
    await h.dispatch("settings.save", { security: { companionCodeExpires: true } });
    h.advanceMs(6 * 60_000);
    expect(h.service.pairingCodeExpired()).toBe(true);
    const until = await h.dispatch("companion.renewCode");
    expect(until).toBe(h.service.now().getTime() + PAIRING_CODE_MS);
    expect(h.service.pairingCodeExpired()).toBe(false);
    // The same code, and nobody signed out.
    expect(h.service.getSettings().companion.token).toBe(code);
    expect(h.security.auditList({ category: "phone" }).find((event) => event.action === "renew-code")).toMatchObject({ outcome: "ok", summary: "Gave the pairing code 5 more minutes (Pair another device)." });
    // Not while locked: only the person at the unlocked window.
    expect(isIpcAllowedWhileLocked("companion.renewCode")).toBe(false);
  });

  it("redacts desktop notifications and blocks openNote navigation while locked", () => {
    const h = makeHarness();
    const sent: unknown[][] = [];
    let focused = 0;
    h.ctx.win = {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      isMinimized: () => false,
      show: () => undefined,
      focus: () => {
        focused += 1;
      },
      webContents: { send: (...args: unknown[]) => sent.push(args) },
    } as never;

    const notify = desktopNotifier(h.ctx, { isLocked: () => true, shouldRedactNotifications: () => true });
    notify({ title: "Claude finished secret-repo", body: "Edited .env and deployed", workspaceId: "ws-secret" });

    expect(mockNotifications).toHaveLength(1);
    expect(mockNotifications[0]?.title).toBe("VibeForge");
    expect(mockNotifications[0]?.body).toBe("New activity — unlock VibeForge to view.");
    mockNotifications[0]?.emitClick();
    expect(focused).toBe(1);
    // Must not navigate to underlying workspace while locked.
    expect(sent).toEqual([]);
  });

  it("enforces Browser Dock localhost-only URLs, subresource webRequest guard, and ephemeral clearData", async () => {
    let localhostOnly = true;
    const blocked: string[] = [];
    let sessionCleared = 0;
    const states: Array<{ error: string | null; url: string }> = [];
    let reqHandler: ((details: { url: string }, cb: (res: { cancel?: boolean }) => void) => void) | null = null;

    const fakeSession = {
      webRequest: {
        onBeforeRequest: (fn: typeof reqHandler) => {
          reqHandler = fn;
        },
      },
      on: () => undefined,
    };
    const loads: string[] = [];
    class FakeView {
      visible = false;
      webContents = Object.assign(new EventEmitter(), {
        session: fakeSession,
        isDestroyed: () => false,
        getURL: () => loads.at(-1) ?? "about:blank",
        getTitle: () => "",
        isLoading: () => false,
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        setWindowOpenHandler: () => undefined,
        loadURL: async (u: string) => {
          loads.push(u);
        },
        isDevToolsOpened: () => false,
        close: () => undefined,
      });
      setBackgroundColor = () => undefined;
      setBounds = () => undefined;
      setVisible = (v: boolean) => {
        this.visible = v;
      };
      getVisible = () => this.visible;
    }

    const win = { isDestroyed: () => false, contentView: { addChildView: () => undefined, removeChildView: () => undefined } };
    const dock = new Dock(
      () => win as never,
      (s) => states.push({ error: s.error, url: s.url }),
      () => undefined,
      () => new FakeView() as never,
      {
        localhostOnly: () => localhostOnly,
        onBlocked: (url) => blocked.push(url),
        clearSessionData: async () => {
          sessionCleared += 1;
        },
      },
    );

    // External URL blocked before creating/loading
    dock.show({ x: 0, y: 0, width: 400, height: 300 }, "https://example.com/secret", "ws-1");
    expect(blocked).toEqual(["https://example.com/secret"]);
    expect(states.at(-1)?.error).toBe(SECURITY_ERRORS.dockLocalOnly);
    expect(loads).toEqual([]);

    // Lookalike localhost.evil.com also rejected
    dock.show({ x: 0, y: 0, width: 400, height: 300 }, "https://localhost.evil.com/", "ws-1");
    expect(blocked).toContain("https://localhost.evil.com/");

    // Real localhost allowed and installs subresource guard
    dock.show({ x: 0, y: 0, width: 400, height: 300 }, "http://127.0.0.1:5173/", "ws-1");
    expect(loads).toContain("http://127.0.0.1:5173/");
    expect(reqHandler).toBeTruthy();

    let cancelled = false;
    reqHandler!({ url: "https://tracker.example.com/pixel.js" }, (res) => {
      cancelled = Boolean(res.cancel);
    });
    expect(cancelled).toBe(true);

    reqHandler!({ url: "http://localhost:5173/app.js" }, (res) => {
      cancelled = Boolean(res.cancel);
    });
    expect(cancelled).toBe(false);

    // Ephemeral clearData resets slot to about:blank and wipes session
    await dock.clearData();
    expect(sessionCleared).toBe(1);
    expect(loads.at(-1)).toBe("about:blank");

    // Helper checks for offline defaultSession guard
    expect(isLocalDockSubresource("ws://127.0.0.1:8080/hmr")).toBe(true);
    expect(isLocalDockSubresource("https://cdn.example.com/a.js")).toBe(false);
    expect(isOfflineAllowedRequest("file:///app/index.html")).toBe(true);
    expect(isOfflineAllowedRequest("https://api.github.com/releases")).toBe(false);
    const s2 = { webRequest: { onBeforeRequest: vi.fn() } };
    guardSessionRequests(s2, () => true);
    expect(s2.webRequest.onBeforeRequest).toHaveBeenCalledTimes(1);
    localhostOnly = false;
  });

  it("blocks network actions under Strict Offline Mode (updater, voice, sync, local.probe, computer-use pause)", async () => {
    const h = makeHarness();
    h.service.saveSettings({ security: { strictOffline: true } });

    // Updater
    const fetchSpy = vi.fn();
    const updater = new Updater({
      current: "3.19.1",
      install: "checkout",
      command: () => null,
      url: "https://api.github.com/repos/test/releases/latest",
      log: h.log,
      enabled: () => true,
      offline: () => h.security.isStrictOffline(),
      changed: () => undefined,
      fetch: fetchSpy as never,
    });
    const updateRes = await updater.check();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(updateRes.error).toBe(SECURITY_ERRORS.offlineBlocked);

    // Voice download
    const voice = new Voice({
      log: h.log,
      home: scratch,
      dataRoot: h.dataRoot,
      settings: () => h.service.getSettings().voice,
      resolveBin: () => null,
      state: () => undefined,
      changed: () => undefined,
      speaking: () => undefined,
      language: () => "en",
      controlSocket: path.join(scratch, "v.sock"),
      launcher: () => "vibeforge",
      offline: () => h.security.isStrictOffline(),
    });
    expect(() => voice.startDownload("model", "tiny")).toThrow(SECURITY_ERRORS.offlineBlocked);

    // Sync install
    const sync = new Sync(h.ctx, () => undefined);
    await expect(sync.install()).rejects.toThrow(SECURITY_ERRORS.offlineBlocked);

    // GitHub activity & network plan limits blocked while offline
    const stats = new Stats(h.ctx, () => undefined, "3.19.1");
    expect(await stats.activityFor("github", true)).toEqual({
      source: "github",
      days: [],
      total: 0,
      login: null,
      error: SECURITY_ERRORS.offlineBlocked,
    });
    h.service.saveSettings({ usage: false, planLimits: true });
    expect(await stats.planSummary(true)).toBeNull();

    // IPC non-loopback local.probe & updates.run
    await expect(h.dispatch("local.probe", "https://remote.ts.net:11434")).rejects.toThrow(SECURITY_ERRORS.offlineBlocked);
    await expect(h.dispatch("updates.run", { cols: 80, rows: 24 })).rejects.toThrow(SECURITY_ERRORS.offlineBlocked);

    // Computer-use pause-while-locked wrapper
    let paused = true;
    const audited: string[] = [];
    const guarded = guardComputerUseDriver(
      {
        capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
        listWindows: async () => [],
        screenshot: async () => ({ path: "/tmp/a.png", surface: "desktop", summary: "ok", details: "" }),
        act: async () => "clicked",
      },
      { isPaused: () => paused, onAudit: (ev) => audited.push(`${ev.action}:${ev.outcome}`) },
    );
    await expect(guarded.screenshot({ surface: "desktop" })).rejects.toThrow(SECURITY_ERRORS.remotePaused);
    await expect(guarded.act({ surface: "desktop", action: "click", target: "10,10", prompt: "" })).rejects.toThrow(SECURITY_ERRORS.remotePaused);
    paused = false;
    expect(await guarded.act({ surface: "desktop", action: "click", target: "10,10", prompt: "" })).toBe("clicked");
    expect(audited).toEqual(["screenshot:desktop:denied", "desktop:click:denied", "desktop:click:ok"]);
  });

  it("keeps the phone page, its Remote screen and a phone's call closed while Strict Offline is on, and opens the page again after", async () => {
    const h = makeHarness();
    const port = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolve(address && typeof address === "object" ? address.port : 0));
      });
    });
    h.service.saveSettings({ companion: { enabled: true, port, screen: true } });
    const token = h.service.getSettings().companion.token;
    let callsEnded = 0;
    const line = {
      on: true,
      canTalk: () => false,
      stop: () => {
        callsEnded += 1;
      },
    };
    // The wiring main.ts makes, with the real SecurityController behind it.
    const wire = () =>
      companionWire(h.ctx, { planSummary: async () => null }, { transcribe: async () => ({ text: "", empty: "short" as const }), canTranscribe: () => false } as never, line as never, h.security);
    const desk = () => fetch(`http://127.0.0.1:${port}/api/desk`, { headers: { Authorization: `Bearer ${token}` } });
    /** A Remote screen upgrade, as a phone opens one: what the computer answers, or the socket error. */
    const upgrade = () =>
      new Promise<string>((resolve) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(`GET /api/screen/ws?ticket=x HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`);
        });
        socket.once("data", (data) => {
          resolve(String(data).split("\r\n")[0] ?? "");
          socket.destroy();
        });
        socket.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? error.message));
      });
    try {
      await syncCompanion(wire());
      expect(companionStatus()).toMatchObject({ listening: true, url: `http://127.0.0.1:${port}` });
      expect((await desk()).status).toBe(200);
      expect(await upgrade()).toMatch(/^HTTP\/1\.1 (?:401|404)/);

      h.service.saveSettings({ security: { strictOffline: true } });
      await syncCompanion(wire());
      expect(companionStatus()).toMatchObject({ listening: false, url: null, error: null });
      expect(callsEnded).toBe(1);
      // Nothing answers: no page, no API with a paired key, no screen upgrade.
      await expect(desk()).rejects.toThrow();
      expect(await upgrade()).toBe("ECONNREFUSED");
      // Settings changing again while offline keep it closed.
      await syncCompanion(wire());
      expect(companionStatus().listening).toBe(false);

      h.service.saveSettings({ security: { strictOffline: false } });
      await syncCompanion(wire());
      expect(companionStatus().listening).toBe(true);
      expect((await desk()).status).toBe(200);
    } finally {
      await stopCompanion();
    }
  });

  it("scrubs secrets in CJS scrollback-file persistence while keeping benign env output intact", () => {
    const require = createRequire(import.meta.url);
    const scrollback = require(path.resolve("electron/scrollback-file.cjs")) as {
      openScrollback(sink: Record<string, unknown>, say: (k: string, t: string) => void): void;
      appendScrollback(sink: Record<string, unknown>, data: string, say: (k: string, t: string) => void): void;
      writeWhole(file: string, text: string, scrub?: boolean): void;
    };
    const runDir = path.join(scratch, "run");
    fs.mkdirSync(runDir, { recursive: true });
    const sink = { runDir, scrollFd: null as number | null, scrollBytes: 0, scrollFile: null as string | null, scrubSecrets: true };
    scrollback.openScrollback(sink, () => undefined);
    scrollback.appendScrollback(
      sink,
      "PORT=3000\nNODE_ENV=test\nOPENAI_API_KEY=sk-proj-1234567890abcdef1234567890\nAuthorization: Bearer supersecrettoken123456\n",
      () => undefined,
    );
    if (sink.scrollFd != null) fs.closeSync(sink.scrollFd);

    const disk = fs.readFileSync(path.join(runDir, "scrollback.txt"), "utf8");
    expect(disk).toContain("PORT=3000");
    expect(disk).toContain("NODE_ENV=test");
    expect(disk).not.toContain("sk-proj-1234567890abcdef1234567890");
    expect(disk).not.toContain("supersecrettoken123456");
    expect(disk).toContain("[REDACTED]");

    const transcript = path.join(runDir, "transcript.txt");
    scrollback.writeWhole(transcript, "ghp_1234567890abcdefghij1234567890", true);
    expect(fs.readFileSync(transcript, "utf8")).toBe("[REDACTED]");
  });

  it("routes proactive.* IPC handlers, refuses missing proactive controller, and blocks them while locked", async () => {
    const h = makeHarness();
    // Without a proactive controller, proactive.* mutations throw the translated unavailable message.
    await expect(h.dispatch("proactive.accept")).rejects.toThrow("Proactive voice is unavailable.");
    await expect(h.dispatch("proactive.decline")).rejects.toThrow("Proactive voice is unavailable.");
    await expect(h.dispatch("proactive.callSnooze", 5)).rejects.toThrow("Proactive voice is unavailable.");
    await expect(h.dispatch("proactive.end")).rejects.toThrow("Proactive voice is unavailable.");
    await expect(h.dispatch("proactive.test")).rejects.toThrow("Proactive voice is unavailable.");
    expect(await h.dispatch("proactive.get")).toMatchObject({ phase: "idle" });

    // With a proactive controller wired, all proactive.* methods route cleanly.
    const idle = { phase: "idle", callId: null, events: [], text: "", micOpen: false, autoListenUsed: false, startedAt: null, endsAt: null };
    const seen: string[] = [];
    const dispatch = createIpcDispatcher(h.ctx, {
      host: { error: null } as never,
      stats: {} as never,
      tray: { autostart: false, setAutostart: () => undefined, sync: () => undefined, attention: () => undefined, checkHost: async () => true } as never,
      updater: { get: () => ({}), check: async () => ({}) } as never,
      voice: { status: () => ({}), startDownload: () => undefined } as never,
      call: { get: () => ({}) } as never,
      dock: { show: () => undefined, hide: () => undefined, release: () => undefined, capture: async () => null, command: () => undefined } as never,
      sync: {} as never,
      notify: () => undefined,
      refreshPalette: () => undefined,
      security: h.security,
      proactive: {
        getState: () => ({ ...idle }),
        accept: (callId?: string) => {
          seen.push(`accept:${callId ?? ""}`);
          return { ...idle, phase: "listening", micOpen: true };
        },
        decline: (callId?: string) => {
          seen.push(`decline:${callId ?? ""}`);
          return { ...idle, phase: "ended" };
        },
        snooze: (minutes?: number, callId?: string) => {
          seen.push(`snooze:${minutes ?? ""}:${callId ?? ""}`);
          return { ...idle, phase: "ended" };
        },
        end: (callId?: string) => {
          seen.push(`end:${callId ?? ""}`);
          return { ...idle };
        },
        testCall: async () => {
          seen.push("test");
          return { ...idle, phase: "awaiting", isTest: true };
        },
      } as never,
    });

    const interpreted = (await dispatch("proactive.interpret", "call me if approval is needed")) as { events: string[] };
    expect(interpreted.events).toContain("approval");
    const saved = (await dispatch("proactive.saveRule", { name: "IPC Watch", naturalText: "approval needed" })) as { id: string };
    expect(((await dispatch("proactive.view")) as { watches: unknown[] }).watches).toHaveLength(1);
    await dispatch("proactive.setRuleActive", saved.id, false);
    await dispatch("proactive.snooze", 10, saved.id);
    await dispatch("proactive.clearSnooze", saved.id);
    await dispatch("proactive.clearMissed");
    await dispatch("proactive.deleteRule", saved.id);
    expect(((await dispatch("proactive.view")) as { watches: unknown[] }).watches).toHaveLength(0);

    await dispatch("proactive.get");
    await dispatch("proactive.accept", "c-1");
    await dispatch("proactive.decline", "c-1");
    await dispatch("proactive.callSnooze", 15, "c-1");
    await dispatch("proactive.end", "c-1");
    await dispatch("proactive.test");
    expect(seen).toEqual(["accept:c-1", "decline:c-1", "snooze:15:c-1", "end:c-1", "test"]);

    expect(isIpcAllowedWhileLocked("proactive.view")).toBe(false);
    expect(isIpcAllowedWhileLocked("proactive.accept")).toBe(false);
    expect(isIpcAllowedWhileLocked("proactive.test")).toBe(false);
  });

  it("dispatches accounts.* IPCs, invalidates plan limits on switch, and gates them behind App Lock", async () => {
    const h = makeHarness();
    const invalidated: string[] = [];
    const dispatch = createIpcDispatcher(h.ctx, {
      host: { error: null } as never,
      stats: { invalidatePlans: (provider: string) => invalidated.push(provider) } as never,
      tray: { autostart: false, setAutostart: () => undefined, sync: () => undefined, attention: () => undefined, checkHost: async () => true } as never,
      updater: { get: () => ({}), check: async () => ({}) } as never,
      voice: { status: () => ({}), startDownload: () => undefined } as never,
      call: { get: () => ({}) } as never,
      dock: { show: () => undefined, hide: () => undefined, release: () => undefined, capture: async () => null, command: () => undefined } as never,
      sync: {} as never,
      notify: () => undefined,
      refreshPalette: () => undefined,
      security: h.security,
    });

    const added = (await dispatch("accounts.add", { provider: "claude", label: "Work", activate: true })) as { id: string; label: string; active: boolean };
    expect(added.label).toBe("Work");
    expect(added.active).toBe(true);
    expect(invalidated).toEqual(["claude"]);

    const listed = (await dispatch("accounts.list")) as Array<{ id: string; activeId: string }>;
    expect(listed.find((item) => item.id === "claude")?.activeId).toBe(added.id);

    const renamed = (await dispatch("accounts.rename", "claude", added.id, "Client")) as { label: string };
    expect(renamed.label).toBe("Client");

    const switched = (await dispatch("accounts.use", "claude", "main")) as { changed: boolean; activeId: string };
    expect(switched).toMatchObject({ changed: true, activeId: "main" });
    expect(invalidated).toEqual(["claude", "claude"]);

    await dispatch("accounts.remove", "claude", added.id);
    expect(invalidated).toEqual(["claude", "claude", "claude"]);

    expect(isIpcAllowedWhileLocked("accounts.list")).toBe(false);
    expect(isIpcAllowedWhileLocked("accounts.use")).toBe(false);
  });
});
