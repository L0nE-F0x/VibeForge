import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, clipboard, dialog, Menu, nativeImage, powerMonitor, protocol, safeStorage, session, shell, type WebContents } from "electron";
import { HIDDEN_ARG } from "../src/core/autostart.js";
import { BrowserStore } from "../src/core/browser-store.js";
import { voiceArg } from "../src/core/control.js";
import { defaultRoots, ensureLayout } from "../src/core/layout.js";
import { holdFolders } from "../src/core/folder-lock.js";
import { describeError, LogFile } from "../src/core/log.js";
import { MainText } from "../src/core/main-text.js";
import { TeamService } from "../src/core/team-service.js";
import { iconColors, iconPng, refreshLauncherIcons } from "../src/core/brand-icon.js";
import { resolvePalette, watchOmarchyTheme } from "../src/core/theme.js";
import { INSTALLER_MARK, installKind, RELEASES_URL, relaunchOptions, updateCommand } from "../src/core/updates.js";
import { savedDockUrl } from "../src/shared/dock-url.js";
import { tildify } from "../src/shared/text.js";
import { recheckCompanionScreens, stopCompanion, syncCompanion } from "./companion.js";
import { createComputerUseDriver, guardComputerUseDriver } from "./computer-use.js";
import { watchConfig } from "./config-watch.js";
import { listenControl } from "./control.js";
import { debugSwitch, guardSession, guardSessionRequests, guardWebContents, isOfflineAllowedRequest, secondStartArgs, type GuardableWebContents } from "./guards.js";
import { AppBrowser } from "./browser.js";
import { DEFAULT_DICTATE_KEYS } from "../src/shared/dictation.js";
import { PageDictation } from "./page-dictation.js";
import { pageMenu, type PageSpot } from "./page-menu.js";
import { Dock } from "./dock.js";
import { clearOldDownloadCopies } from "./download.js";
import { deskHost, HostLifecycle } from "./host-lifecycle.js";
import { answerTalk, registerIpc } from "./ipc.js";
import { Keyring } from "./keyring.js";
import { choosePasswordStore, hasSealedSecrets } from "./keyring-select.js";
import { MainContext } from "./main-context.js";
import { desktopNotifier } from "./notify.js";
import { OverPage } from "./over-page.js";
import { Quit } from "./quit.js";
import { RemoteController } from "./remote.js";
import { isPersonInput, SecurityController } from "./security.js";
import { SessionWatch } from "./session-watch.js";
import { Stats } from "./stats.js";
import { PtySupervisor } from "./supervisor.js";
import { Sync } from "./sync.js";
import { SystemAuth } from "./system-auth.js";
import { adoptShellPath, osDescription, settleWorkingDir } from "./system.js";
import { Call } from "./call.js";
import { ProactiveVoiceController } from "./proactive-voice.js";
import { Disposables, startSchedules } from "./timers.js";
import { TrayController } from "./tray-controller.js";
import { UnexpectedErrors } from "./unexpected.js";
import { Updater } from "./updater.js";
import { PhoneLine } from "./phone-call.js";
import { PhoneScreen } from "./phone-screen.js";
import { FileWatcher } from "./file-watch.js";
import { companionWire, makeVoice } from "./voice-phone.js";
import { handleViewerProtocolRequest, VIEWER_SCHEME, ViewerMediaRegistry } from "./viewer-protocol.js";
import { MainWindow } from "./window.js";

// Register VibeForge's token-gated local Viewer streaming scheme before Electron is ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: VIEWER_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

// The main process's entry: it makes the shared context and each part beside it (window.ts, ipc.ts,
// host-lifecycle.ts, tray-controller.ts, notify.ts, quit.ts, timers.ts and the rest) in a fixed
// order, then starts them once Electron is ready. The order is part of the behaviour: keep it.

const APP_ID = "dev.vibeforge.app";
const roots = defaultRoots();
ensureLayout(roots.configRoot, roots.dataRoot);
const log = new LogFile(path.join(roots.dataRoot, "logs", "vibeforge.log"));
settleWorkingDir(log);

// Logged, counted and told (unexpected.ts): VibeForge carries on, but something may be half done.
const unexpected = new UnexpectedErrors();
process.on("uncaughtException", (error) => {
  console.error(error);
  log.error(`Uncaught error in the main process: ${describeError(error)}`);
  unexpected.add();
});
process.on("unhandledRejection", (reason) => {
  log.error(`Unhandled rejection in the main process: ${describeError(reason)}`);
  unexpected.add();
});

app.setName("VibeForge");
app.setAppUserModelId(APP_ID);
let ownWebContents: () => GuardableWebContents | null = () => null;
// Lock down every session (default, persist:dock, or any future partition) and disable Chromium's
// spellchecker before any page loads so it never fetches a dictionary from Google.
app.on("session-created", (made) => {
  try {
    made.setSpellCheckerEnabled(false);
    made.setSpellCheckerLanguages([]);
  } catch (error) {
    log.warn(`Could not turn the spellchecker off: ${describeError(error)}`);
  }
  guardSession(made, (contents) => Boolean(contents && contents === ownWebContents()));
});
/** Told of each thing the person does in one of VibeForge's pages; set once App Lock exists. */
let personDidSomething: () => void = () => undefined;
app.on("web-contents-created", (_event, contents) => {
  guardWebContents(contents);
  // Keys, clicks and the wheel, in the window or the browser pane, for App Lock's idle timer.
  contents.on("focus", () => overPage.sawFocus(contents));
  contents.on("input-event", (_inputEvent, input) => {
    if (isPersonInput(input.type)) personDidSomething();
  });
});
const appRoot = app.getAppPath();
const copyInstall = installKind(appRoot, {
  installerHome: process.env.VIBEFORGE_HOME || path.join(os.homedir(), ".local", "share", "vibeforge-app"),
  marked: fs.existsSync(path.join(appRoot, INSTALLER_MARK)),
  checkout: fs.existsSync(path.join(appRoot, ".git")),
});
if (process.platform === "linux") app.commandLine.appendSwitch("class", "vibeforge");
// A real keyring for safeStorage where Chromium would settle for none (Hyprland, Sway and other
// desktops it doesn't know), decided here because it can't change once Electron is ready. Every
// way VibeForge starts comes through this line: the launcher, Start at login, and a restart.
const keyringChoice = choosePasswordStore({
  platform: process.platform,
  env: process.env,
  argv: process.argv,
  hasSealedSecrets: hasSealedSecrets(roots.configRoot),
});
if (keyringChoice.store) app.commandLine.appendSwitch("password-store", keyringChoice.store);
const dbg = debugSwitch(process.env, copyInstall);
if (dbg && "refused" in dbg) log.warn(dbg.refused);
else if (dbg) {
  if (dbg.value !== undefined) app.commandLine.appendSwitch(dbg.name, dbg.value);
  else app.commandLine.appendSwitch(dbg.name);
}

// ------------------------------------------------------------------ the parts

const supervisor = new PtySupervisor();
const ctx = new MainContext({
  roots,
  log,
  supervisor,
  words: new MainText(),
  appRoot,
  install: copyInstall,
  palette: resolvePalette("omarchy"),
  unexpected,
});
const { send, focusWindow, install } = ctx;
ownWebContents = () => ctx.win?.webContents ?? null;
/** Notifications drawn above whichever web page is on screen. */
const overPage = new OverPage({ window: () => ctx.win, pages: () => [browser.activeWebContents(), dock.activeWebContents()] });
/** Opaque capability tokens for streaming local files inside VibeForge's Viewer. */
const viewerMedia = new ViewerMediaRegistry();
/** Active workspace file watcher for Files panel live refresh and Viewer hot-reload. */
const fileWatcher = new FileWatcher((event) => {
  if (!security.isLocked()) send("files-changed", event);
});

/** Declared here so sessionWatch and security lock hooks can cancel proactive calls immediately. */
let proactive: ProactiveVoiceController | null = null;
/** The desktop session's own lock and idle signals, listened to only while App Lock or proactive voice needs them. */
const sessionWatch = new SessionWatch({
  onLocked: () => void security.onSystemLock("system-lock"),
  onLockState: (locked) => {
    if (locked) proactive?.cancel("screen-locked");
  },
  log,
});

const security = new SecurityController({
  configRoot: roots.configRoot,
  dataRoot: roots.dataRoot,
  getSettings: () => ctx.service?.getSettings() ?? null,
  saveSettings: (patch) => ctx.svc().saveSettings(patch),
  writeSettingsRaw: (next) => ctx.service?.store.writeSettings(next),
  liveCount: () => ctx.service?.liveCount() ?? 0,
  listLive: () => ctx.service?.listLive() ?? [],
  killPty: (ptyId) => ctx.svc().killPty(ptyId),
  pairedMachinesCount: async () => (await sync.view()).machines.length,
  emitTopics: (...topics) => ctx.service?.emit(...topics),
  pushLockState: (state) => send("security-lock", state),
  closeRemoteScreens: (reason) => remote.closeAllScreens(reason),
  onLockChanged: (locked) => {
    ctx.service?.orchestrator.crew.setLocked(locked);
    if (locked) {
      // Clear local Viewer capability tokens and file watchers so nothing replays across lock boundaries.
      viewerMedia.clear();
      fileWatcher.clear();
      // Hide native WebContentsView and clear captured console/HTTP logs immediately on lock.
      dock.clearLogs();
      dock.hide();
      overPage.clear();
      // Its floating video goes too: that one is a window of its own, over any lock.
      browser.coverUp();
      // Close any live outbound remote desktop screen streams immediately on lock.
      remote.closeAllScreens("VibeForge locked");
      // Close open microphones / active dictation on lock, and stop turning one into text.
      proactive?.cancel("locked");
      viby.stop();
      void voice.forget();
      if (security.isCompanionPaused()) {
        phoneLine.stop();
        // An open remote screen ends with the lock, not a moment after it.
        recheckCompanionScreens();
      }
      if (ctx.win && !ctx.win.isDestroyed() && ctx.win.webContents.isDevToolsOpened()) {
        ctx.win.webContents.closeDevTools();
      }
    }
    tray.sync();
  },
  lockdownStops: () => [
    ["proactive-voice", () => proactive?.cancel("lockdown")],
    ["call", () => viby.stop()],
    ["phone-call", () => phoneLine.stop()],
    ["voice", () => voice.forget()],
    // A plan Viby is carrying out runs no further step.
    ["viby-plan-run", () => ctx.service?.orchestrator.halt()],
    ["viby-watch", () => ctx.service?.orchestrator.watch.stop("lockdown")],
    ["viby-commands", () => ctx.service?.orchestrator.stopAllCommands()],
    ["phone-page", () => stopCompanion()],
    ["remote-screens", () => remote.closeAllScreens("Emergency Lockdown")],
  ],
  pauseRoutines: () => {
    const service = ctx.service;
    if (!service) return 0;
    let paused = 0;
    for (const routine of service.listRoutines()) {
      if (!routine.enabled) continue;
      service.setRoutineEnabled(routine.id, false);
      paused += 1;
    }
    return paused;
  },
  clearDockData: async () => {
    await Promise.allSettled([dock.clearData(), browser.clearData()]);
  },
  getSystemIdleTime: () => (app.isReady() ? powerMonitor.getSystemIdleTime() : 0),
  getSessionIdleTime: () => sessionWatch.idleSeconds(),
  keyring: new Keyring({ configRoot: roots.configRoot, log, found: keyringChoice.found }),
  systemAuth: new SystemAuth(),
});
ctx.setLockCheck(() => security.isLocked());
personDidSomething = () => {
  if (!security.isLocked()) security.recordActivity();
};
/** Listens to the session while App Lock or proactive voice wants it, and stops when neither does. */
function syncSessionWatch(): void {
  const proactiveOn = (ctx.service?.getSettings().orchestrator.proactiveVoice?.mode ?? "off") !== "off";
  if (security.wantsSessionWatch() || proactiveOn) sessionWatch.start();
  else sessionWatch.stop();
}

const notify = desktopNotifier(ctx, security);

const desktopComputer = guardComputerUseDriver(
  createComputerUseDriver({
    dataRoot: roots.dataRoot,
    language: () => {
      const choice = ctx.service?.getSettings().language ?? "system";
      return choice === "system" ? app.getLocale() : choice;
    },
    getAppWebContents: () => (ctx.win && !ctx.win.isDestroyed() ? ctx.win.webContents : null),
    getBrowserWebContents: () => browser.activeWebContents() ?? dock.activeWebContents(),
    focusAppWindow: () => focusWindow(),
    allowOwnControls: () => Boolean(ctx.service?.getSettings().orchestrator.fullControl),
    pauseOnMouseMove: () => ctx.service?.getSettings().computerUse.pauseOnMouseMove !== false,
    highlightActions: () => ctx.service?.getSettings().computerUse.highlightActions !== false,
    actionPace: () => ctx.service?.getSettings().computerUse.pace ?? "balanced",
  }),
  {
    isPaused: () => security.isRemotePaused(),
    onAudit: (event) => void security.audit(event),
  },
);

const host = deskHost(ctx, notify, {
  dock: () => dock,
  browser: () => browser,
  stats: () => stats,
  voice: () => voice,
  tray: () => tray,
  sync: () => sync,
  updater: () => updater,
  security: () => security,
  openFolder: async (folderPath) => {
    const err = await shell.openPath(folderPath);
    if (err) throw new Error(err);
  },
  writeClipboard: (text) => clipboard.writeText(text),
  computer: desktopComputer,
});
/** The right-click menu on a web page: in the Browser, or (`side`) in Code's side browser. */
function showPageMenu(contents: WebContents, spot: PageSpot, at: { x: number; y: number }, side: boolean): void {
  const win = ctx.win;
  if (!win || win.isDestroyed() || security.isLocked()) return;
  const url = contents.getURL();
  const items = pageMenu(spot, contents, {
    say: (key, vars) => ctx.words.say(key, vars),
    engine: browser.state().prefs.search,
    copyText: (text) => clipboard.writeText(text),
    openTab: (target, background) => {
      if (!side) return browser.openFrom(contents, target, background);
      browser.openUrl(target, { newTab: true });
      send("open-view", { view: "browser" });
    },
    openExternal: (target) => void shell.openExternal(target).catch(() => undefined),
    ...(side
      ? { side }
      : {
          download: (target: string) => contents.downloadURL(target),
          bookmark: { on: browser.listBookmarks().some((item) => item.url === url), toggle: () => void browser.toggleBookmark() },
          media: (action: "play-pause" | "picture-in-picture") => void browser.command(action),
          print: () => void browser.command("print"),
        }),
  });
  Menu.buildFromTemplate(items).popup({ window: win, ...at });
}
/** Dictation's keys and button, used over a web page in the Browser or Code's side browser. */
const pageDictation = new PageDictation({
  keys: () => ctx.service?.getSettings().voice.keys ?? DEFAULT_DICTATE_KEYS,
  middle: () => ctx.service?.getSettings().voice.mouseButton === "middle",
  recording: () => voice.dictating,
  takeKeys: () => ctx.win?.webContents.focus(),
  send: (event) => send("page-dictate", event),
});
const attachDictation = (contents: WebContents, hovered: () => string) => pageDictation.attach(contents, hovered);
const browserStore = new BrowserStore(roots.dataRoot, {
  ephemeral: () => security.isDockEphemeral(),
  scrubSecrets: () => Boolean(ctx.service?.getSettings().security.secretScrubbing ?? true),
});
const browser = new AppBrowser(
  () => ctx.win,
  (state) => send("browser", state),
  browserStore,
  undefined,
  {
    localhostOnly: () => security.isDockLocalhostOnly(),
    strictOffline: () => security.isStrictOffline(),
    ephemeral: () => security.isDockEphemeral(),
    scrubSecrets: () => Boolean(ctx.service?.getSettings().security.secretScrubbing ?? true),
    protectedPaths: () => ctx.service?.getSettings().security.protectedPaths ?? [],
    onBlocked: (url, reason) => {
      security.audit({
        category: "policy",
        action: reason === "protected-download" ? "browser-download-blocked" : "browser-blocked",
        outcome: "denied",
        summary:
          reason === "protected-download"
            ? `Blocked Browser download into Protected Path (${url}).`
            : reason === "offline"
              ? `Blocked Browser URL under Strict Offline Mode (${url}).`
              : reason === "localhost"
                ? `Blocked non-localhost Browser URL (${url}).`
                : `Blocked unsupported Browser URL (${url}).`,
      });
    },
    onContextMenu: (contents, spot, at) => showPageMenu(contents, spot, at, false),
    attachDictation,
    onUiAction: (action) => {
      // The page has the keys: they go to the window first, or what is typed next lands on the page.
      if (action !== "close-find") ctx.win?.webContents.focus();
      send("browser-action", { action });
    },
    onSound: (sound) => send("browser-sound", sound),
    onAppShortcut: (action) => {
      ctx.win?.webContents.focus();
      if (action === "switcher") send("open-switcher", true);
      else if (action === "orchestrator") send("open-route", { route: { view: "orchestrator" } });
      else if (action === "settings") send("open-view", { view: "settings" });
    },
  },
);
const dock = new Dock(
  () => ctx.win,
  (state) => send("dock", state),
  (workspaceId, url) => {
    // The view names its workspace, so a page that moves while another workspace is on screen
    // is stored on the one that owns it.
    const row = ctx.service?.listWorkspaces().workspaces.find((item) => item.id === workspaceId);
    if (!ctx.service || !row) return;
    const next = savedDockUrl(workspaceId, workspaceId, url, row.dockUrl);
    if (!next) return;
    try {
      ctx.service.updateWorkspace(workspaceId, { dockUrl: next });
    } catch (error) {
      log.warn(`Could not remember the browser address: ${describeError(error)}`);
    }
  },
  undefined,
  {
    localhostOnly: () => security.isDockLocalhostOnly(),
    onBlocked: (url) => {
      security.audit({
        category: "policy",
        action: "dock-blocked",
        outcome: "denied",
        summary: `Blocked non-localhost Browser Dock URL (${url}).`,
      });
    },
    onContextMenu: (contents, spot, at) => showPageMenu(contents, spot, at, true),
    attachDictation,
  },
);

const stats = new Stats(ctx, notify, app.getVersion());
const updater = new Updater({
  current: app.getVersion(),
  install,
  // Built again from each release read, so Update runs that release's own installer, checked against GitHub's digest.
  command: (latest) => updateCommand(install, ctx.appRoot, process.env.VIBEFORGE_UPDATE_COMMAND, latest),
  url: process.env.VIBEFORGE_UPDATE_URL || RELEASES_URL,
  log,
  enabled: () => ctx.service?.getSettings().checkUpdates ?? false,
  offline: () => security.isStrictOffline(),
  changed: () => send("changed", ["updates"]),
});

const voice = makeVoice(ctx, security);
const viby = new Call({
  voice,
  service: () => ctx.service,
  looking: () => ctx.looking,
  words: ctx.words,
  log,
  send: (state) => {
    send("call", state);
    // The tray says so too: the microphone is open whether or not the window is.
    tray.call(state.on);
    if (!state.on) proactive?.onManualCallEnded();
  },
});

/** A call with Viby made from the phone: the same call, heard and spoken through the phone. */
const phoneLine = new PhoneLine({
  voice,
  service: () => ctx.service,
  words: ctx.words,
  log,
  busyAtDesk: () => viby.get().on,
});

/** Proactive spoken Watch announcements: closed mic by default, no focus stealing. */
proactive = new ProactiveVoiceController({
  voice: {
    speaker: voice.speaker,
    voiceFor: () => voice.voiceFor(),
    get dictating() {
      return voice.dictating;
    },
    canListen: () => Boolean(voice.status().ready),
  },
  call: viby,
  phoneLine,
  service: () => ctx.service,
  isLocked: () => security.isLocked(),
  isScreenLocked: () => sessionWatch.screenLocked,
  notify,
  words: ctx.words,
  log,
  send: (state) => send("proactive-call", state),
});

/** Live remote desktop stream for the phone companion (on-demand local wayvnc). */
const phoneScreen = new PhoneScreen({ log, focusWindow });

/** Outbound desktop-to-desktop remote machines, sessions, Viby, and live screen stream controller. */
const remote = new RemoteController({
  configRoot: roots.configRoot,
  version: () => app.getVersion(),
  machineName: () => ctx.service?.getSettings().sync.name.trim() || os.hostname(),
  language: () => ctx.service?.getSettings().language ?? "system",
  keyring: security.keyring,
  isStrictOffline: () => security.isStrictOffline(),
  onAudit: (event) => void security.audit(event),
  onChange: () => ctx.service?.emit("remote"),
  onScreenEvent: (event) => send("remote-screen", event),
});

/** Last resolved palette JSON: unchanged palettes skip redundant IPC broadcasts and recoloring on every focus. */
let lastPaletteKey = "";

/** Repaints in the theme Settings name (or Omarchy's own): the page, the window and the tray icon. */
function refreshPalette(): void {
  if (!ctx.service) return;
  const next = resolvePalette(ctx.service.getSettings().theme);
  const key = JSON.stringify(next);
  if (key === lastPaletteKey) return;
  lastPaletteKey = key;
  ctx.palette = next;
  send("palette", ctx.palette);
  if (ctx.win && !ctx.win.isDestroyed()) ctx.win.setBackgroundColor(ctx.palette.background);
  drawBrandIcon();
  tray.icon.recolor(ctx.palette.accent2, ctx.palette.darkerBackground, ctx.brandIcon, ctx.palette.accent);
}

/** The colours the icon was last drawn in: a focus or a Settings change that keeps them costs nothing. */
let brandDrawnIn = "";

/**
 * VibeForge's icon in the theme's colours, for notifications and the tray, and the launcher entry's
 * icons redrawn to match, so the desktop shows one logo that changes with the theme.
 */
function drawBrandIcon(): void {
  const colors = iconColors(ctx.palette);
  const key = JSON.stringify(colors);
  if (key === brandDrawnIn) return;
  brandDrawnIn = key;
  const paletteName = ctx.palette.name;
  try {
    const image = nativeImage.createFromBuffer(iconPng(colors, 256));
    ctx.brandIcon = image.isEmpty() ? null : image;
  } catch (error) {
    ctx.brandIcon = null;
    log.warn(`The icon could not be drawn in the theme's colours: ${describeError(error)}`);
  }
  setImmediate(() => {
    try {
      if (refreshLauncherIcons(colors).length) log.info(`The launcher's icon now shows ${paletteName}'s colours`);
    } catch (error) {
      log.warn(`The launcher's icon could not be redrawn: ${describeError(error)}`);
    }
  });
}

const startHidden = process.argv.includes(HIDDEN_ARG);
const sync = new Sync(ctx, notify, {
  enabled: () => Boolean(ctx.service?.getSettings().usage && ctx.service?.getSettings().poolUsage),
  snapshot: () => stats.usage.snapshot(),
  flush: () => stats.usage.flush(),
  arrived: () => stats.peerUsageArrived(),
});
stats.setSyncUsage({
  peerUsage: () => sync.peerUsage(),
  onLocalChanged: () => sync.usageChanged(),
});
const quit = new Quit(ctx, {
  voice,
  sync,
  dock,
  browser,
  isDockEphemeral: () => security.isDockEphemeral(),
  disposeSecurity: () => security.dispose(),
  disposeScreen: () => phoneScreen.dispose(),
  disposeRemote: () => remote.dispose(),
});
const tray = new TrayController(
  ctx,
  () => void quit.fromTray(),
  () => {
    viby.stop();
    phoneLine.stop();
  },
  {
    isLocked: () => security.isLocked(),
    lock: () => void security.lock("manual"),
    lockdown: () => void lockdownFromTray(),
  },
);

/** Emergency Lockdown from the tray's menu while locked: asked once, then done. */
async function lockdownFromTray(): Promise<void> {
  const options = {
    type: "warning" as const,
    buttons: [ctx.words.say("security.lockdown.confirm"), ctx.words.say("common.cancel")],
    defaultId: 1,
    cancelId: 1,
    title: "VibeForge",
    message: ctx.words.say("security.lockdown.confirmTitle"),
    detail: `${ctx.words.say("security.lockdown.confirmBody")} ${ctx.words.say("lock.lockdownNote")}`,
  };
  const win = ctx.win && !ctx.win.isDestroyed() && ctx.win.isVisible() ? ctx.win : null;
  const { response } = await (win ? dialog.showMessageBox(win, options) : dialog.showMessageBox(options));
  if (response === 0) await security.lockdown();
}
const mainWindow = new MainWindow(ctx, {
  // Started by the login autostart entry: stay in the tray until opened.
  startHidden,
  tray,
  quit,
  notify,
  dock,
  overPage,
  browser,
  security,
  pageGone: () => {
    fileWatcher.clear();
    viewerMedia.clear();
    dock.hide();
    void voice.forget();
  },
});

const hostLife = new HostLifecycle(ctx, { voice });
hostLife.wire();

// ------------------------------------------------------------------ lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // `vibeforge --voice start` from a keybinding reaches the window here when the control socket can't.
  app.on("second-instance", (_event, argv) => {
    // Started again while this copy is on its way out (a CLI taking its seconds to end): the new
    // start lost the lock to this one, so come back once this one has gone.
    if (ctx.quitting) {
      // Through the install's current launcher, so an update installed meanwhile is the one that starts.
      if (!voiceArg(argv)) {
        const args = secondStartArgs(process.argv, argv);
        app.relaunch(relaunchOptions(appRoot, process.execPath, args, fs.existsSync));
      }
      return;
    }
    const action = voiceArg(argv);
    if (action) {
      if (security.isLocked()) {
        security.audit({
          category: "control-socket",
          action: `voice:${action}`,
          outcome: "denied",
          summary: "Ignored CLI --voice trigger while VibeForge is locked.",
        });
      } else if (security.controlSocketPolicy() === "off") {
        security.audit({
          category: "control-socket",
          action: `voice:${action}`,
          outcome: "denied",
          summary: "Blocked CLI --voice trigger (control socket is off).",
        });
      } else {
        send("voice-command", { action });
      }
    }
    // A second autostart at login shouldn't pull the window up.
    else if (!argv.includes(HIDDEN_ARG)) focusWindow();
  });

  app.whenReady().then(async () => {
    // Overlap login-shell PATH discovery with folder lock acquisition so startup pays max(a, b) instead of a + b.
    const shellPathReady = adoptShellPath(log);
    // One VibeForge per folder: a copy with another profile on the same folders stops here, before
    // it could settle the other copy's runs as ended or start a second Syncthing on the same data.
    const hold = await holdFolders([roots.dataRoot, roots.configRoot]).catch((error: unknown) => {
      log.warn(`Could not hold the config and data folders for this copy: ${describeError(error)}`);
      return null;
    });
    if (hold && !hold.ok) return quit.folderInUse(tildify(hold.folder, os.homedir()));
    if (hold) app.once("quit", hold.release);
    log.info(`VibeForge ${app.getVersion()} starting · Electron ${process.versions.electron} · ${osDescription()} · ${install} copy at ${ctx.appRoot}`);
    Menu.setApplicationMenu(null);
    await shellPathReady;
    ctx.service = new TeamService({
      configRoot: roots.configRoot,
      dataRoot: roots.dataRoot,
      appStartedAt: new Date(),
      now: () => new Date(),
      host,
    });
    ctx.service.orchestrator.proactive.setTriggerHandler(async (events) => {
      await proactive!.trigger(events);
    });
    ctx.service.orchestrator.proactive.setCancelHandler((reason, watchId) => {
      proactive!.cancel(reason, watchId);
    });
    ctx.service.onChange((topics) => {
      send("changed", topics);
      const hasSettings = topics.includes("settings");
      if (hasSettings || topics.includes("live") || topics.includes("security")) tray.sync();
      if (hasSettings) {
        const settings = ctx.service?.getSettings();
        refreshPalette();
        syncCompanion(companionWire(ctx, stats, voice, phoneLine, security, phoneScreen, notify));
        tray.syncWords();
        viby.syncSettings();
        syncSessionWatch();
        browser.syncPolicy();
        dock.syncPolicy();
        void supervisor.setScrubSecrets(settings?.security.secretScrubbing ?? true).catch(() => undefined);
        if (security.isStrictOffline()) remote.closeAllScreens("Strict Offline Mode");
        // Sync starts and stops with its switch (and Strict Offline), and tells paired machines what runs here.
        void sync.apply();
      }
      if (topics.includes("live") || topics.includes("working") || topics.includes("workspaces")) sync.liveChanged();
      if (topics.includes("runs")) sync.usageChanged();
      // A synced agent or skill changed here (or what its folders and CLI are found by): the other machines hear.
      if (topics.includes("agents") || topics.includes("skills") || topics.includes("engines") || topics.includes("workspaces")) sync.libraryChanged();
    });
    ctx.palette = resolvePalette(ctx.service.getSettings().theme);
    // Initialize OS Keyring (safeStorage requires app ready), probe Linux system auth, and engage startup/tray-wake lock.
    await security.initialize({ safeStorage, startHidden, deferSystemAuthProbe: true });
    remote.migrateKeysToKeyring();
    syncSessionWatch();
    // Belt-and-braces Strict Offline request guard on the default Chromium session.
    guardSessionRequests(session.defaultSession, (url) => security.isStrictOffline() && !isOfflineAllowedRequest(url, ctx.page.devUrl));
    // Token-gated streaming protocol registered ONLY on defaultSession (never persist:browser or persist:dock).
    session.defaultSession.protocol.handle(VIEWER_SCHEME, (request) =>
      handleViewerProtocolRequest(request, viewerMedia, {
        isLocked: () => security.isLocked(),
        protectedPaths: () => ctx.service?.getSettings().security.protectedPaths ?? [],
      }),
    );
    syncCompanion(companionWire(ctx, stats, voice, phoneLine, security, phoneScreen, notify));
    mainWindow.guardPermissions();
    registerIpc(ctx, { host: hostLife, stats, tray, updater, voice, call: viby, proactive: proactive ?? undefined, phoneLine, phoneScreen, dock, overPage, browser, pageDictation, sync, notify, refreshPalette, security, remote, viewerMedia, fileWatcher });
    drawBrandIcon();
    tray.icon.recolor(ctx.palette.accent2, ctx.palette.darkerBackground, ctx.brandIcon, ctx.palette.accent);
    // Watching before the icon is made, so a bar that restarts right after (as Omarchy's does at
    // login) gets the icon again instead of leaving VibeForge running with nothing to open it from.
    const stopTrayWatch = tray.watchHost();
    tray.sync();
    tray.syncWords();
    const hostReady = hostLife.start();
    await mainWindow.create();
    await hostReady;
    // Earlier versions left a copy of every model and voice download in the HTTP cache; cleared once.
    void clearOldDownloadCopies({ profile: app.getPath("userData"), clearCache: () => session.defaultSession.clearCache(), log });
    const stopThemeWatch = watchOmarchyTheme(refreshPalette);
    const stopConfigWatch = watchConfig(roots.configRoot, (topics) => {
      // A reminder written into the file by hand is waited for too.
      if (topics.includes("orchestrator")) ctx.service?.orchestrator.reminders.look();
      // Emitting "settings" already runs refreshPalette() via onChange above.
      ctx.service?.emit(...topics);
    });
    const stopControl = listenControl(
      voice.controlSocket,
      log,
      (action) => send("voice-command", { action }),
      (request, gone) => answerTalk(ctx, request, gone, undefined, security),
      {
        policy: () => security.controlSocketPolicy(),
        isLocked: () => security.isLocked(),
        isRemotePaused: () => security.isRemotePaused(),
        onAudit: (event) => void security.audit(event),
      },
    );
    ctx.win?.on("focus", refreshPalette);
    // Checked again whenever the window comes forward, so it's current before a close.
    tray.refreshHost();
    ctx.win?.on("focus", () => tray.refreshHost());
    const timers = new Disposables();
    startSchedules(ctx, timers, {
      canTick: () => !security.isRemotePaused(),
      onUsageSync: () => sync.usageChanged(),
    });
    timers.interval(() => void security.checkIdle(), 15_000);
    const onResume = () => {
      ctx.service?.orchestrator.reminders.look();
      if (!security.isRemotePaused()) void ctx.service?.tick().catch(() => undefined);
    };
    // macOS and Windows only: on Linux the session watch above hears the screen lock.
    const onLockScreen = () => {
      proactive?.cancel("screen-locked");
      void security.onSystemLock("system-lock");
    };
    const onSuspend = () => {
      proactive?.cancel("screen-locked");
      void security.onSystemLock("suspend");
    };
    powerMonitor.on("resume", onResume);
    powerMonitor.on("lock-screen", onLockScreen);
    powerMonitor.on("suspend", onSuspend);
    updater.start();
    // Only when Settings have it on; until then nothing is started and nothing listens.
    void sync.apply();
    // Stopped in this order at quit.
    timers.add(
      () => powerMonitor.removeListener("resume", onResume),
      () => powerMonitor.removeListener("lock-screen", onLockScreen),
      () => powerMonitor.removeListener("suspend", onSuspend),
      () => sessionWatch.stop(),
      () => proactive?.cancel("quit"),
      () => updater.stop(),
      stopThemeWatch,
      stopConfigWatch,
      stopControl,
      stopTrayWatch,
      () => fileWatcher.clear(),
    );
    app.once("will-quit", () => timers.dispose());
  }).catch((error: unknown) => quit.startFailed(error));

  quit.handleEvents();
}
