import { timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { app, clipboard, ClipboardItem, dialog, ipcMain, nativeImage, shell } from "electron";
import { TalkRateLimiter, type TalkAnswer, type TalkRequest } from "../src/core/control.js";
import { classifyFileKind, gitStatusMapAsync, listDirAsync, readFileLinesAsync, readFilePreviewAsync, resolveTerminalFileLinksAsync, searchWorkspaceFilesAsync } from "../src/core/files.js";
import { matchProtectedPath } from "../src/core/protected-paths.js";
import { whichBin } from "../src/core/engines.js";
import { describeError } from "../src/core/log.js";
import { speakable } from "../src/core/replies.js";
import { listThemes } from "../src/core/theme.js";
import { isNewer, previousVersion, relaunchOptions, rollbackCommand } from "../src/core/updates.js";
import type { Method, MethodArgs, MethodResult, UpdateInfo } from "../src/shared/api.js";
import { isLocalDockUrl } from "../src/shared/dock-url.js";
import type { Looking } from "../src/shared/orchestrator.js";
import { SECURITY_ERRORS } from "../src/shared/security.js";
import { companionStatus } from "./companion.js";
import { phoneReach, serveCommand } from "../src/core/phone-reach.js";
import type { AppBrowser } from "./browser.js";
import type { PageDictation } from "./page-dictation.js";
import type { Dock } from "./dock.js";
import { isAppPage, relaunchArgs } from "./guards.js";
import type { HostLifecycle } from "./host-lifecycle.js";
import type { MainContext } from "./main-context.js";
import type { Notify } from "./notify.js";
import type { OverPage } from "./over-page.js";
import type { Stats } from "./stats.js";
import type { Sync } from "./sync.js";
import { isSyncMode } from "../src/core/sync/protocol.js";
import { isReaction } from "../src/shared/reactions.js";
import { readWatchRequest } from "../src/shared/watch.js";
import { adoptShellPath, omarchyDoNotDisturb, openPath, osDescription } from "./system.js";
import type { Call } from "./call.js";
import type { ProactiveVoiceController } from "./proactive-voice.js";
import type { PhoneLine } from "./phone-call.js";
import type { PhoneScreen } from "./phone-screen.js";
import { Chimes } from "./chimes.js";
import { probeComputer } from "./computer.js";
import { REMOTE_UNDO_PREFIX, type RemoteController } from "./remote.js";
import { isIpcAllowedWhileLocked, type SecurityController } from "./security.js";
import type { TrayController } from "./tray-controller.js";
import type { Updater } from "./updater.js";
import type { FileWatcher } from "./file-watch.js";
import type { ViewerMediaRegistry } from "./viewer-protocol.js";
import type { Voice } from "./voice.js";

// What the window and the terminals may ask of the main process: the window's calls over IPC (the
// table below, behind one check that the call comes from VibeForge's own page), and requests from
// `vibeforge tell|who|task` over the control socket.

const REPO_URL = "https://github.com/L0nE-F0x/VibeForge";

/** The parts of the main process the calls reach. */
export interface IpcParts {
  host: HostLifecycle;
  stats: Stats;
  tray: TrayController;
  updater: Updater;
  voice: Voice;
  call: Call;
  /** Proactive spoken Watch announcements coordinated separately from manual calls. */
  proactive?: ProactiveVoiceController;
  /** A call made from the phone: it ends when one starts at the computer. */
  phoneLine?: Pick<PhoneLine, "stop">;
  /** Remote desktop screen stream readiness for Settings → Phone. */
  phoneScreen?: Pick<PhoneScreen, "status">;
  dock: Dock;
  /** Notifications over the dock's or the Browser's page. */
  overPage?: OverPage;
  browser?: AppBrowser;
  pageDictation?: PageDictation;
  sync: Sync;
  notify: Notify;
  /** Repaints the window, the page and the tray icon in the theme Settings name. */
  refreshPalette: () => void;
  /** Main-process security controller (App Lock, Step-Up Auth, Keyring, Audit Log, Lockdown). */
  security?: SecurityController;
  /** Desktop-to-desktop remote machines, sessions, Viby, and live screen stream controller. */
  remote?: RemoteController;
  /** Opaque capability token registry for streaming local files into the Viewer. */
  viewerMedia?: ViewerMediaRegistry;
  /** Active workspace file watcher for FilesPanel live refresh and Viewer hot-reload. */
  fileWatcher?: FileWatcher;
}

type Handlers = { [K in Method]: (...args: MethodArgs<K>) => MethodResult<K> | Promise<MethodResult<K>> };

function handlers(ctx: MainContext, parts: IpcParts): Handlers {
  const { roots, log, supervisor, words, install, focusWindow } = ctx;
  const { host, stats, tray, updater, voice, call, dock, overPage, browser, sync, notify, refreshPalette, security, remote, viewerMedia, fileWatcher } = parts;
  const requireBrowser = (): AppBrowser => {
    if (!browser) throw new Error("Browser view is unavailable.");
    return browser;
  };
  if (security && remote) {
    security.addRemoteScreenCloser((reason) => remote.closeAllScreens(reason));
  }
  const readVoiceMetrics = () => (typeof call.getVoiceMetrics === "function" ? call.getVoiceMetrics() : null);
  ctx.voiceMetrics = readVoiceMetrics;
  ctx.service?.orchestratorVoiceMetrics?.(readVoiceMetrics);
  const requireSecurity = (): SecurityController => {
    if (!security) throw new Error("Not allowed.");
    return security;
  };
  const requireRemote = (): RemoteController => {
    if (!remote) throw new Error("Not allowed.");
    return remote;
  };
  /** How a share syncs, from whatever the window sent. */
  const shareOptions = (value: unknown) => {
    const raw = value && typeof value === "object" ? (value as { mode?: unknown; filesOnly?: unknown }) : {};
    return { mode: isSyncMode(raw.mode) ? raw.mode : ("two" as const), filesOnly: raw.filesOnly === true };
  };
  const s = ctx.svc;
  /** Where the last folder picked sits, so the next folder dialog opens there. */
  let pickedBeside: string | null = null;
  /** The chimes' player, made with the first chime. */
  let chimes: Chimes | null = null;
  const chimePlayer = (): Chimes => {
    if (!chimes) {
      const made = new Chimes({ dir: path.join(roots.dataRoot, "chimes"), resolveBin: (bin) => whichBin(bin), log });
      app.once("will-quit", () => made.dispose());
      chimes = made;
    }
    return chimes;
  };
  /** The older version Go back returns to, read from the install folder each time (an update or Go back changes it). */
  const goBackTo = (): UpdateInfo["goBack"] => {
    const command = rollbackCommand(install, ctx.appRoot);
    const version = command ? previousVersion(ctx.appRoot, (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null)) : null;
    return command && version && isNewer(app.getVersion(), version) ? { version, command } : null;
  };
  const withGoBack = (info: UpdateInfo): UpdateInfo => ({ ...info, goBack: goBackTo() });
  return {
    "app.info": () => ({
      version: app.getVersion(),
      configRoot: roots.configRoot,
      dataRoot: roots.dataRoot,
      home: os.homedir(),
      hostRunning: supervisor.running,
      hostError: supervisor.running ? null : host.error,
      hostRuntime: supervisor.running ? supervisor.runtime : null,
      electron: process.versions.electron,
      chrome: process.versions.chrome,
      node: process.versions.node,
      os: osDescription(),
      repo: REPO_URL,
      appPath: ctx.appRoot,
      install,
      logFile: log.file,
      unexpectedErrors: ctx.unexpected.count,
    }),
    "app.notices": () => ctx.takeNotices(),
    "app.palette": () => ctx.palette,
    "app.themes": () => listThemes(),
    "app.openPath": (target) => {
      const clean = typeof target === "string" ? target.trim() : "";
      if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return;
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      if (matchProtectedPath(clean, protectedPaths)) throw new Error(SECURITY_ERRORS.protectedPath);
      openPath(clean);
    },
    "app.showInFolder": (target) => {
      const clean = typeof target === "string" ? target.trim() : "";
      if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return;
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      if (matchProtectedPath(clean, protectedPaths)) throw new Error(SECURITY_ERRORS.protectedPath);
      if (fs.existsSync(clean)) {
        shell.showItemInFolder(clean);
      } else {
        const parent = path.dirname(clean);
        if (fs.existsSync(parent)) openPath(parent);
      }
    },
    "app.openExternal": (url) => {
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    },
    "app.computer": async () => probeComputer({ engines: s().listEngines(), voice: voice.status(), trayHost: await tray.checkHost(), syncthing: sync.engineInfo() }),
    "app.pickFolder": async (title) => {
      // Electron opens dialogs in Downloads unless told where. Projects sit side by side, so start
      // beside the folder picked last, or beside the newest workspace.
      const newest = ctx.service?.listWorkspaces().workspaces.at(-1)?.path;
      const start = [pickedBeside, newest && path.dirname(newest)].find((dir): dir is string => Boolean(dir && fs.existsSync(dir)));
      const options = {
        title: title || words.say("main.chooseFolder"),
        defaultPath: start ?? os.homedir(),
        properties: ["openDirectory", "createDirectory"] as Array<"openDirectory" | "createDirectory">,
      };
      const result = ctx.win ? await dialog.showOpenDialog(ctx.win, options) : await dialog.showOpenDialog(options);
      const picked = result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
      if (picked) pickedBeside = path.dirname(picked);
      return picked;
    },
    "app.pathExists": (target) => fs.existsSync(target),
    "app.toggleDevTools": () => ctx.win?.webContents.toggleDevTools(),
    "app.restart": (opts) => {
      // The renderer has already asked about running terminals; quitting stops them like any quit.
      log.info(opts?.reason === "update" ? "Restarting to finish an update" : "Restarting");
      // After an update the CLIs it cut off reopen by themselves (core.prepareShutdown notes why).
      if (opts?.reason === "update") ctx.closeReason = "update";
      // A version in the installer's versions/ comes back through the current launcher, so the
      // version installed now starts (after an update or Go back), not this one again.
      app.relaunch(relaunchOptions(ctx.appRoot, process.execPath, relaunchArgs(process.argv), fs.existsSync));
      ctx.quitting = true;
      app.quit();
    },
    "app.copyText": (text) => clipboard.writeText(text),
    "app.focus": () => focusWindow(),
    "app.clipboard": async () => ({
      text: await clipboard.readText(),
      // An item's types list what's on offer without fetching the image itself.
      image: (await clipboard.read()).some((item) => item.types.some((type) => type.startsWith("image/"))),
    }),
    "app.clipboardImage": async () => {
      for (const item of await clipboard.read()) {
        const mime =
          item.types.find((type) => /^image\/(png|jpeg|jpg|webp|gif)$/i.test(type)) ??
          item.types.find((type) => type.startsWith("image/") && !/svg/i.test(type));
        if (!mime) continue;
        try {
          const blob = await item.getType(mime);
          if (!(blob instanceof Blob) || !blob.size) continue;
          const bytes = Buffer.from(await blob.arrayBuffer());
          const normMime = mime.toLowerCase() === "image/jpg" ? "image/jpeg" : mime.toLowerCase();
          return `data:${normMime};base64,${bytes.toString("base64")}`;
        } catch {
          /* continue to next clipboard item */
        }
      }
      return null;
    },
    "usage.summary": () => stats.usageSummary(),
    "plans.summary": (fresh) => stats.planSummary(Boolean(fresh)),
    "activity.get": (fresh) => stats.activityFor(s().getSettings().activity, Boolean(fresh)),
    "app.notify": (note) => {
      if (note.always === true || ctx.service?.getSettings().notify) {
        notify({ title: note.title, body: note.body, workspaceId: note.workspaceId, chatId: note.chatId, agentId: note.agentId, route: note.route, ...(note.silent === true ? { silent: true } : {}), ...(note.always === true ? { always: true } : {}) });
      }
    },
    "app.doNotDisturb": () => omarchyDoNotDisturb(),
    "app.chime": (name, volume) => chimePlayer().play(name, volume),
    "app.autostart": () => tray.autostart,
    "app.setAutostart": (on) => {
      tray.setAutostart(on);
      tray.sync();
      return tray.autostart;
    },
    "app.attention": (state) => tray.attention(state),
    "app.logTail": (lines) => {
      const safeLines = Number.isFinite(lines) ? Math.floor(lines) : 200;
      const count = Math.max(10, Math.min(2000, safeLines));
      return log.tail(count);
    },

    "updates.get": () => withGoBack(updater.get()),
    "updates.check": async () => withGoBack(await updater.check()),
    "updates.rollback": (size) => {
      const goBack = goBackTo();
      if (!goBack) throw new Error("This copy of VibeForge keeps no earlier version to go back to.");
      log.info(`Go back to ${goBack.version} started`);
      return s().startCommand({ command: goBack.command, title: "VibeForge: go back", cwd: os.homedir(), ...size });
    },
    "updates.run": async (size) => {
      if (security?.isStrictOffline()) throw new Error("Blocked while Strict Offline Mode is on.");
      if (install === "installer" && !updater.get().command && !process.env.VIBEFORGE_UPDATE_COMMAND) {
        await updater.check().catch(() => undefined);
      }
      const info = updater.get();
      if (!info.command) {
        if (install === "installer") {
          throw new Error(
            info.error
              ? `Could not verify this release's SHA-256 checksum (${info.error}), so VibeForge refused to run its installer.`
              : "This release has no verified SHA-256 checksum from GitHub, so VibeForge refused to run its installer.",
          );
        }
        throw new Error("This copy of VibeForge updates some other way, such as its package manager.");
      }
      // The kind of copy, never the command: a packager's VIBEFORGE_UPDATE_COMMAND can hold a secret.
      log.info(`Update started for the ${install} copy${process.env.VIBEFORGE_UPDATE_COMMAND ? " (VIBEFORGE_UPDATE_COMMAND)" : ""}`);
      return s().startCommand({ command: info.command, title: "VibeForge update", cwd: os.homedir(), ...size });
    },

    "settings.get": () => {
      const current = s().getSettings();
      return security ? security.hydrateSettings(current) : current;
    },
    "settings.save": (patch) => {
      const prev = s().getSettings();
      security?.validateSettingsPatch(patch);
      const prepared = security ? security.prepareSettingsPatchForKeyring(patch) : patch;
      const saved = s().saveSettings(prepared);
      const hydrated = security ? security.finalizeSavedSettings(saved) : saved;
      if (saved.security.strictOffline) {
        remote?.closeAllScreens(SECURITY_ERRORS.offlineBlocked);
      }
      if (prev.security.strictOffline !== saved.security.strictOffline) {
        s().emit("remote");
      }
      security?.auditSettingsChange(prev, saved);
      // saveSettings() emits "settings", which already triggers refreshPalette() in main.ts.
      if (patch.theme && !ctx.service) refreshPalette();
      return hydrated;
    },
    "files.unreadable": () => s().unreadableFiles(),
    "files.restoreSaved": (file) => s().restoreSavedCopy(file),
    "companion.status": () => companionStatus(),
    "companion.renewCode": () => {
      const until = s().pairingCodeRenew();
      security?.audit({ category: "phone", action: "renew-code", outcome: "ok", summary: "Gave the pairing code 5 more minutes (Pair another device)." });
      return until;
    },
    "companion.reach": async () => {
      const port = s().getSettings().companion.port;
      return { ...(await phoneReach(port)), command: serveCommand(port) };
    },
    "companion.screenStatus": async () => {
      if (!parts.phoneScreen) return { available: false, reason: "no-wayland" as const, monitors: 0 };
      const st = await parts.phoneScreen.status();
      return {
        available: st.available,
        ...(st.reason ? { reason: st.reason } : {}),
        ...(st.installHint ? { installHint: st.installHint } : {}),
        ...(st.compositor ? { compositor: st.compositor } : {}),
        monitors: st.monitors.length,
      };
    },
    "engines.list": () => s().listEngines(),
    "engines.recheck": async () => {
      await adoptShellPath(log);
      s().emit("engines", "agents", "routines", "tasks");
      return s().listEngines();
    },
    "accounts.list": () => s().listAccounts(),
    "accounts.add": (input) => {
      const added = s().addAccount(input);
      if (input.activate) stats.invalidatePlans(input.provider);
      security?.audit({
        category: "engines",
        action: "account-add",
        outcome: "ok",
        summary: `Added ${input.provider} account "${added.label}".`,
      });
      return added;
    },
    "accounts.use": async (provider, accountId) => {
      const result = await s().useAccount(provider, accountId);
      if (result.changed) stats.invalidatePlans(provider);
      security?.audit({
        category: "engines",
        action: "account-use",
        outcome: "ok",
        summary: `Switched ${provider} account to "${result.activeLabel}".`,
        meta: { switchedPanes: result.switchedPanes, keptRunning: result.keptRunning },
      });
      return result;
    },
    "accounts.rename": (provider, accountId, label) => s().renameAccount(provider, accountId, label),
    "accounts.remove": (provider, accountId) => {
      s().removeAccount(provider, accountId);
      stats.invalidatePlans(provider);
      security?.audit({
        category: "engines",
        action: "account-remove",
        outcome: "ok",
        summary: `Removed ${provider} account "${accountId}".`,
      });
    },
    "accounts.login": (provider, accountId, size) => s().loginAccount(provider, accountId, size),
    "accounts.handoffPane": (ptyId) => s().handoffAccountPane(ptyId),
    "engines.save": (rows) => {
      const next = s().saveEngines(rows);
      security?.audit({
        category: "engines",
        action: "save",
        outcome: "ok",
        summary: `Saved ${next.length} coding engine definitions.`,
        meta: { count: next.length },
      });
      return next;
    },
    "local.status": (url) => {
      const target = (typeof url === "string" && url.trim()) || s().getSettings().local.url.trim();
      if (security?.isStrictOffline() && target && !isLocalDockUrl(target)) {
        throw new Error("Blocked while Strict Offline Mode is on.");
      }
      return s().localStatus(url);
    },
    "local.probe": (url) => {
      const target = (typeof url === "string" && url.trim()) || s().getSettings().local.url.trim();
      if (security?.isStrictOffline() && target && !isLocalDockUrl(target)) {
        throw new Error("Blocked while Strict Offline Mode is on.");
      }
      return s().localProbe(url);
    },
    "local.server": () => s().localServerView(),
    "local.serverStart": () => s().localServerStart(),
    "local.serverStop": () => s().localServerStop(),

    "workspaces.list": () => s().listWorkspaces(),
    "workspaces.status": () => s().summarizeWorkspaces(),
    "workspaces.add": (folder, categoryId) => s().addWorkspace(folder, typeof categoryId === "string" ? categoryId : null),
    "workspaces.remove": (id) => s().removeWorkspace(id),
    "workspaces.select": (id) => s().selectWorkspace(id),
    "workspaces.move": (id, toIndex) => s().moveWorkspace(id, toIndex),
    "workspaces.update": (id, patch) => s().updateWorkspace(id, patch),
    "workspaces.addCategory": (name) => s().addCategory(String(name ?? "")),
    "workspaces.renameCategory": (id, name) => s().renameCategory(String(id ?? ""), String(name ?? "")),
    "workspaces.moveCategory": (id, toIndex) => s().moveCategory(String(id ?? ""), Number(toIndex) || 0),
    "workspaces.deleteCategory": (id) => s().deleteCategory(String(id ?? "")),
    "workspaces.setCategory": (workspaceIds, categoryId, on) =>
      s().setWorkspaceCategory(
        Array.isArray(workspaceIds) ? workspaceIds.filter((item): item is string => typeof item === "string") : [],
        String(categoryId ?? ""),
        on === true,
      ),
    "workspaces.branches": (id) => s().listBranches(id),
    "workspaces.openBranch": (id, branch) => s().openBranch(id, branch),
    "workspaces.closePanes": (input) =>
      s().closeWorkspacePanes({
        workspaceId: String(input?.workspaceId ?? ""),
        ...(Array.isArray(input?.paneIds) ? { paneIds: input.paneIds.filter((item): item is string => typeof item === "string") } : {}),
        ...(Array.isArray(input?.ptyIds) ? { ptyIds: input.ptyIds.filter((item): item is string => typeof item === "string") } : {}),
        ...(Array.isArray(input?.runIds) ? { runIds: input.runIds.filter((item): item is string => typeof item === "string") } : {}),
        ...(input?.scope === "exited" || input?.scope === "idle" || input?.scope === "stale" || input?.scope === "all" ? { scope: input.scope } : {}),
        ...(typeof input?.stopLive === "boolean" ? { stopLive: input.stopLive } : {}),
      }),
    "workspaces.playbook": (workspaceId) => s().workspacePlaybook(String(workspaceId ?? "")),
    "workspaces.runService": (workspaceId, opts) => s().runWorkspaceService(String(workspaceId ?? ""), opts),
    "layouts.get": (id) => s().getLayout(id),
    "layouts.save": (id, layout) => s().saveLayout(id, layout),
    "files.list": (dir) => listDirAsync(dir),
    "files.watch": (dir) => {
      if (!fileWatcher) return;
      if (!dir) {
        fileWatcher.clear();
        return;
      }
      const clean = String(dir).trim();
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      if (!clean || !path.isAbsolute(clean) || matchProtectedPath(clean, protectedPaths, { homeDir: os.homedir() }) !== null) {
        fileWatcher.clear();
        return;
      }
      fileWatcher.watch(clean);
    },
    "files.gitStatus": (dir) => {
      const clean = String(dir ?? "").trim();
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      if (!clean || !path.isAbsolute(clean) || matchProtectedPath(clean, protectedPaths, { homeDir: os.homedir() }) !== null) return {};
      return gitStatusMapAsync(clean);
    },
    "files.search": (dir, query, limit) => {
      const clean = String(dir ?? "").trim();
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      if (!clean || !path.isAbsolute(clean) || matchProtectedPath(clean, protectedPaths, { homeDir: os.homedir() }) !== null) return [];
      return searchWorkspaceFilesAsync(clean, String(query ?? ""), protectedPaths, os.homedir(), typeof limit === "number" ? limit : undefined);
    },
    "files.resolveLinks": (candidates, cwd) => {
      const list = Array.isArray(candidates) ? candidates.filter((item): item is string => typeof item === "string") : [];
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      return resolveTerminalFileLinksAsync(list, typeof cwd === "string" ? cwd : "", protectedPaths);
    },
    "files.readPreview": async (target) => {
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      const data = await readFilePreviewAsync(String(target ?? ""), protectedPaths, os.homedir(), {
        streamMedia: Boolean(viewerMedia),
      });
      if (viewerMedia && !data.blocked && !data.tooLarge && data.streamed && data.mime) {
        data.mediaUrl = viewerMedia.register(data.path, data.mime);
      }
      return data;
    },
    "files.readLines": (target, startLine, endLine) => {
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      return readFileLinesAsync(String(target ?? ""), Number(startLine) || 1, Number(endLine) || 1, protectedPaths, os.homedir());
    },
    "files.viewerContext": async (target, workspaceId) => {
      const ctxData = await s().viewerContext(String(target ?? ""), typeof workspaceId === "string" && workspaceId ? workspaceId : undefined);
      if (viewerMedia) {
        const attach = (list: typeof ctxData.siblings) =>
          list.map((item) =>
            item.kind === "image" && item.mime ? { ...item, mediaUrl: viewerMedia.register(item.path, item.mime) } : item,
          );
        return { ...ctxData, siblings: attach(ctxData.siblings), recent: attach(ctxData.recent) };
      }
      return ctxData;
    },
    "files.viewerRecent": async (workspaceId) => {
      const list = await s().viewerRecent(typeof workspaceId === "string" && workspaceId ? workspaceId : undefined);
      if (!viewerMedia) return list;
      return list.map((item) =>
        item.kind === "image" && item.mime ? { ...item, mediaUrl: viewerMedia.register(item.path, item.mime) } : item,
      );
    },
    "files.viewerMediaUrl": async (target) => {
      if (!viewerMedia) return null;
      const clean = String(target ?? "").trim();
      if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return null;
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      let resolved: string;
      let stat: fs.Stats;
      try {
        resolved = await fs.promises.realpath(clean);
        stat = await fs.promises.stat(resolved);
      } catch {
        return null;
      }
      if (!stat.isFile()) return null;
      if (matchProtectedPath(resolved, protectedPaths, { homeDir: os.homedir() }) !== null) return null;
      const { mime } = classifyFileKind(resolved, stat);
      if (!mime) return null;
      return viewerMedia.register(resolved, mime);
    },
    "files.viewerPick": async (defaultDir) => {
      const start =
        typeof defaultDir === "string" && defaultDir.trim() && fs.existsSync(defaultDir.trim())
          ? defaultDir.trim()
          : (ctx.service?.listWorkspaces().workspaces.at(-1)?.path ?? os.homedir());
      const options: Electron.OpenDialogOptions = {
        defaultPath: start,
        properties: ["openFile"],
      };
      const result = ctx.win ? await dialog.showOpenDialog(ctx.win, options) : await dialog.showOpenDialog(options);
      const picked = result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
      if (!picked) return null;
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      if (matchProtectedPath(picked, protectedPaths, { homeDir: os.homedir() }) !== null) {
        throw new Error(SECURITY_ERRORS.protectedPath);
      }
      return picked;
    },
    "files.copyImage": async (target) => {
      const clean = String(target ?? "").trim();
      if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return false;
      const protectedPaths = ctx.service?.getSettings().security.protectedPaths ?? [];
      let resolved: string;
      try {
        resolved = await fs.promises.realpath(clean);
      } catch {
        return false;
      }
      if (matchProtectedPath(resolved, protectedPaths, { homeDir: os.homedir() }) !== null) {
        throw new Error(SECURITY_ERRORS.protectedPath);
      }
      const img = nativeImage.createFromPath(resolved);
      if (img.isEmpty()) return false;
      const png = img.toPNG();
      await clipboard.write([new ClipboardItem({ "image/png": new Blob([new Uint8Array(png)], { type: "image/png" }) })]);
      return true;
    },
    "viewer.reportState": (state) => s().reportViewerState(state ?? {}),
    "app.setFullscreen": (on) => {
      const win = ctx.win;
      if (!win || win.isDestroyed()) return false;
      win.setFullScreen(Boolean(on));
      return win.isFullScreen();
    },

    "library.unreadable": () => s().unreadableItems(),
    "agents.list": () => s().listAgents(),
    "agents.save": (input) => s().saveAgent(input),
    "agents.delete": (id) => s().deleteAgent(id),
    "agents.readMemory": (id) => s().readMemory(id),
    "agents.writeMemory": (id, text) => s().writeMemory(id, text),
    "agents.proposals": (id) => s().listProposals(id),
    "agents.proposalCounts": () => s().proposalCounts(),
    "agents.keepProposals": (id, ids) => s().keepProposals(id, ids),
    "agents.dropProposals": (id, ids) => s().dropProposals(id, ids),

    "skills.list": () => s().listSkills(),
    "skills.save": (input) => s().saveSkill(input),
    "skills.delete": (id) => s().deleteSkill(id),
    "skills.setAgents": (skillId, agentIds) => s().setSkillAgents(skillId, agentIds),
    "skills.discoverExternal": () => s().discoverExternalSkills(),
    "skills.importExternal": (filePath) => s().importExternalSkill(String(filePath ?? "")),
    "skills.exportToFolder": (skillId, targetRootDir) => s().exportSkillToFolder(String(skillId ?? ""), String(targetRootDir ?? "")),

    "routines.list": () => s().listRoutines(),
    "routines.save": (input) => s().saveRoutine(input),
    "routines.delete": (id) => s().deleteRoutine(id),
    "routines.setEnabled": (id, enabled) => s().setRoutineEnabled(id, enabled),
    "routines.runNow": (id, size, now) => s().runRoutineNow(id, size, now),
    "routines.cancelWait": (id) => s().cancelRoutineWait(id),
    "routines.preview": (schedule) => s().previewSchedule(schedule),
    "routines.copyDiff": (id) => s().routineCopyDiff(String(id ?? "")),
    "routines.applyCopy": (id, skip) => s().applyRoutineCopy(String(id ?? ""), fileList(skip)),
    "routines.discardCopy": (id) => s().discardRoutineCopy(id),

    "tasks.list": () => s().listTasks(),
    "tasks.save": (input) => s().saveTask(input),
    "tasks.delete": (id) => s().deleteTask(id),
    "tasks.execute": (id, size, now) => s().executeTask(id, size, now),
    "tasks.continue": (id, size, followUp) => s().continueTask(id, size, typeof followUp === "string" && followUp.trim() ? followUp : null),
    "tasks.say": (id, text) => s().taskSay(String(id ?? ""), String(text ?? "")),
    "tasks.answer": (id) => s().taskAnswer(String(id ?? "")),
    "tasks.cancelWait": (id) => s().cancelTaskWait(id),
    "tasks.handOff": (runId, agentId) => s().handOff(runId, agentId),
    "tasks.stop": (id) => s().stopTask(id),
    "tasks.setStatus": (id, status) => s().setTaskStatus(id, status),
    "tasks.setQueuedOnDeps": (id, on, size) => s().setTaskQueuedOnDeps(String(id ?? ""), Boolean(on), size),
    "tasks.toggleChecklist": (id, itemId, done) => s().toggleTaskChecklistItem(String(id ?? ""), String(itemId ?? ""), Boolean(done)),
    "tasks.clearDone": () => s().clearDoneTasks(),
    "tasks.copyDiff": (id) => s().taskCopyDiff(String(id ?? "")),
    "tasks.applyCopy": (id, skip) => s().applyTaskCopy(String(id ?? ""), fileList(skip)),
    "tasks.discardCopy": (id) => s().discardTaskCopy(id),

    "chats.list": (filter) => s().listChats(filter ?? {}),
    "chats.create": (input) => s().createChat(input),
    "chats.rename": (id, title) => s().renameChat(id, title),
    "chats.setEngine": (id, engine) => s().setChatEngine(id, engine),
    "chats.setLaunchOptions": (id, options) => s().setChatLaunchOptions(String(id ?? ""), options ?? null),
    "chats.delete": (id) => s().deleteChat(id),
    "undo.delete": (token) => {
      const tok = String(token ?? "");
      if (tok.startsWith(REMOTE_UNDO_PREFIX) && remote) return remote.undoRemove(tok);
      return s().undoDelete(tok);
    },
    "chats.send": (id, text, size) => s().sendChat(id, text, size),
    "chats.continue": (id, size) => s().continueChat(id, size),
    "chats.stop": (id) => s().stopChat(id),

    "code.shell": (opts) => s().startShell(opts),
    "code.engine": (opts) => s().startEngine(opts),
    "code.startInCopy": (opts) => s().startInCopy(opts),
    "code.reopen": (ptyId, runId) => s().reopenInShell(String(ptyId), String(runId)),

    "runs.list": (query) => s().listRuns(query ?? {}),
    "runs.inbox": () => s().inbox(),
    "runs.get": (id) => s().loadRun(id),
    "runs.markOpened": (id, opened) => s().markRunOpened(id, opened ?? true),
    "runs.markAllOpened": () => s().markAllOpened(),
    "runs.stop": (id) => s().stopRun(id),
    "runs.continue": (id, size, followUp) => s().continueRun(id, size, typeof followUp === "string" && followUp.trim() ? followUp : null),
    "runs.assignPane": (ptyIdOrRunId, paneId) => s().assignPane(String(ptyIdOrRunId ?? ""), String(paneId ?? "")),
    "runs.cutOff": () => s().cutOffRuns(),
    "runs.cutOffSettle": (runIds) => s().settleCutOff(Array.isArray(runIds) ? runIds.filter((id) => typeof id === "string") : []),
    "runs.search": (text, limit) => s().searchRuns(String(text ?? "").slice(0, 200), typeof limit === "number" ? limit : undefined),
    "runs.diff": (id, source) => s().runDiff(id, source === "now" || source === "own" ? source : "saved"),
    "runs.markdown": (id) => s().runMarkdown(id),
    "runs.restorePreview": (id) => s().previewRunRestore(String(id ?? "")),
    "runs.restore": (id, picks) =>
      s().restoreRun(
        String(id ?? ""),
        (Array.isArray(picks) ? picks : [])
          .filter((pick): pick is { path: string; expect: string } => typeof pick?.path === "string" && typeof pick?.expect === "string")
          .map((pick) => ({ path: pick.path, expect: pick.expect })),
      ),
    "runs.undoRestore": (token) => s().undoRunRestore(String(token ?? "")),
    "storage.summary": () => s().storageSummary(),
    "storage.tidy": () => s().maintainRuns(),

    "live.list": () => s().liveForView(),
    "swarms.list": () => s().swarms(),
    "orchestrator.get": () => s().orchestratorView(),
    "orchestrator.ask": async (text, images) => {
      const wordsInput = String(text ?? "");
      const imgList = Array.isArray(images) ? images.filter((item): item is string => typeof item === "string") : undefined;
      const acted = !imgList?.length
        ? await s().orchestratorQuickAct(wordsInput, ctx.looking, {
            opened: (label) => words.say("call.opened", { name: label }),
          })
        : { handled: false };
      if (!acted.handled) await s().orchestratorAsk(wordsInput, ctx.looking, imgList);
    },
    "orchestrator.imageData": (name) => s().orchestratorImageData(String(name ?? "")),
    "app.looking": (looking) => {
      const text = (value: unknown) => (typeof value === "string" && value.length <= 200 ? value : undefined);
      const view = looking && typeof looking === "object" ? text((looking as Looking).view) : undefined;
      ctx.looking = view ? { view, workspaceId: text((looking as Looking).workspaceId), ptyId: text((looking as Looking).ptyId) } : null;
      ctx.service?.orchestratorLooking(ctx.looking);
    },
    "orchestrator.stopThinking": () => s().orchestratorStopThinking(),
    "orchestrator.stopCommand": (id) => s().orchestratorStopCommand(String(id ?? "")),
    "orchestrator.abortRun": () => s().orchestratorAbortRun(),
    "orchestrator.models": (engineId) => s().orchestrator.modelChoices(String(engineId ?? "")),
    "orchestrator.clear": () => s().orchestratorClear(),
    "orchestrator.selectThread": (threadId) => s().orchestratorSelectThread(String(threadId ?? "")),
    "orchestrator.renameThread": (threadId, title) => s().orchestratorRenameThread(String(threadId ?? ""), String(title ?? "")),
    "orchestrator.deleteThread": (threadId) => s().orchestratorDeleteThread(String(threadId ?? "")),
    "orchestrator.readMemory": () => s().orchestratorReadMemory(),
    "orchestrator.writeMemory": (text) => s().orchestratorWriteMemory(String(text ?? "")),
    "orchestrator.react": (turnId, reaction, note) => s().orchestrator.react(String(turnId ?? ""), isReaction(reaction) ? reaction : null, typeof note === "string" ? note : undefined),
    "orchestrator.reactions": () => s().orchestrator.listReactions(),
    "orchestrator.forgetReaction": (turnId) => s().orchestrator.forgetReaction(String(turnId ?? "")),
    "reminders.save": (input) => s().orchestrator.saveReminder(input),
    "reminders.snooze": (id, minutes) => void s().orchestrator.reminders.snooze(String(id ?? ""), new Date(Date.now() + Math.max(1, Math.min(7 * 24 * 60, Number(minutes) || 10)) * 60_000)),
    "reminders.dismiss": (id) => void s().orchestrator.reminders.dismiss(String(id ?? "")),
    "reminders.done": (id) => void s().orchestrator.reminders.done(String(id ?? "")),
    "reminders.delete": (id) => s().orchestrator.reminders.remove(String(id ?? "")),
    "watch.start": (request) => s().orchestrator.startWatch({ goal: "", ptyIds: [], ...readWatchRequest(request) }),
    "watch.change": (patch) => s().orchestrator.changeWatch(readWatchRequest(patch)),
    "watch.stop": () => s().orchestrator.watch.stop(),
    "orchestrator.crew": (id, action, text) => s().orchestrator.crew.respond(id, action, text),
    "orchestrator.run": (turnId) => s().orchestratorRun(String(turnId ?? "")),
    "orchestrator.cancel": (turnId) => s().orchestratorCancel(String(turnId ?? "")),
    "orchestrator.editStep": (turnId, stepId, patch) => s().orchestratorEditStep(String(turnId ?? ""), String(stepId ?? ""), patch && typeof patch === "object" ? patch : {}),
    "orchestrator.removeStep": (turnId, stepId) => s().orchestratorRemoveStep(String(turnId ?? ""), String(stepId ?? "")),
    "orchestrator.copyDiff": (copyId) => s().orchestratorCopyDiff(String(copyId ?? "")),
    "orchestrator.applyCopy": (copyId, skip) => s().orchestratorApplyCopy(String(copyId ?? ""), fileList(skip)),
    "orchestrator.discardCopy": (copyId) => s().orchestratorDiscardCopy(String(copyId ?? "")),

    "rambles.list": () => s().listRambles(),
    "rambles.update": (id, patch) => s().updateRamble(String(id ?? ""), patch && typeof patch === "object" ? patch : {}),
    "rambles.delete": (id) => s().deleteRamble(String(id ?? "")),
    "rambles.clear": () => s().clearRambles(),
    "rambles.sendToViby": (id) => s().sendRambleToViby(String(id ?? "")),

    "sync.view": () => sync.view(),
    "sync.install": () => sync.install(),
    "sync.addMachine": async (code) => {
      await sync.addMachine(String(code ?? "").slice(0, 2000));
      security?.audit({ category: "sync", action: "add-machine", outcome: "ok", summary: "Paired a Sync machine." });
    },
    "sync.acceptMachine": async (id) => {
      const cleanId = String(id ?? "");
      await sync.acceptRequest(cleanId);
      security?.audit({ category: "sync", action: "accept-machine", outcome: "ok", summary: "Accepted a Sync machine request.", meta: { id: cleanId.slice(0, 24) } });
    },
    "sync.ignoreMachine": (id) => sync.ignoreRequest(String(id ?? "")),
    "sync.removeMachine": async (id) => {
      const cleanId = String(id ?? "");
      await sync.removeMachine(cleanId);
      security?.audit({ category: "sync", action: "remove-machine", outcome: "ok", summary: "Unpaired a Sync machine.", meta: { id: cleanId.slice(0, 24) } });
    },
    "sync.share": (workspaceId, machineId, options) => sync.share(String(workspaceId ?? ""), String(machineId ?? ""), shareOptions(options)),
    "sync.updateShare": (folderId, options) => sync.updateShare(String(folderId ?? ""), shareOptions(options)),
    "sync.stopShare": (folderId) => sync.stopShare(String(folderId ?? "")),
    "sync.acceptOffer": (folderId, folder) => sync.acceptOffer(String(folderId ?? ""), String(folder ?? "")),
    "sync.declineOffer": (folderId) => sync.declineOffer(String(folderId ?? "")),
    "sync.conflictDiff": (id) => sync.conflictDiff(String(id ?? "")),
    "sync.resolveConflict": (id, keep) => sync.resolveConflict(String(id ?? ""), keep === "mine" ? "mine" : "theirs"),
    "sync.mergeConflict": (id) => sync.mergeConflict(String(id ?? "")),
    "sync.library": () => sync.library(),
    "sync.setAgent": (agentId, on) => sync.setLibrarySync("agent", String(agentId ?? ""), on === true),
    "sync.setSkill": (skillId, on) => sync.setLibrarySync("skill", String(skillId ?? ""), on === true),
    "sync.placeFolder": (agentId, key, folder) => sync.placeAgentFolder(String(agentId ?? ""), String(key ?? "").slice(0, 2000), String(folder ?? "")),

    "voice.status": () => voice.status(),
    "voice.start": () => voice.start(),
    "voice.stop": (prompt) => voice.stop(typeof prompt === "string" ? prompt.slice(0, 1000) : ""),
    "voice.cancel": () => voice.cancel(),
    "voice.retry": (id) => voice.retry(typeof id === "string" ? id : ""),
    "voice.download": (kind, id) => voice.startDownload(kind === "voice" ? "voice" : kind === "sherpa" ? "sherpa" : "model", String(id)),
    "voice.stopDownload": () => voice.stopDownload(),
    "voice.speak": (text) => {
      const line = speakable(String(text).slice(0, 2000), "full");
      const file = voice.voiceFor();
      if (line && file && voice.speaker.piper() && voice.speaker.player()) void voice.speaker.speak(line, file);
    },
    "voice.silence": () => voice.speaker.stop(),
    "voice.installBindings": () => voice.installBindings(),

    "call.get": () => call.get(),
    "call.start": () => {
      parts.phoneLine?.stop();
      return call.start();
    },
    "call.stop": () => call.stop(),
    "call.mute": (muted) => call.mute(typeof muted === "boolean" ? muted : undefined),

    "proactive.view": () => s().orchestrator.proactive.view(parts.proactive?.getState()),
    "proactive.interpret": (text) => s().orchestrator.proactive.interpret(String(text ?? "").slice(0, 400)),
    "proactive.saveRule": (input) => s().orchestrator.proactive.saveWatch(input),
    "proactive.deleteRule": (id) => s().orchestrator.proactive.deleteWatch(String(id ?? "")),
    "proactive.setRuleActive": (id, active) => s().orchestrator.proactive.setWatchActive(String(id ?? ""), active === true),
    "proactive.snooze": (minutes, watchId) =>
      s().orchestrator.proactive.snooze(typeof minutes === "number" ? minutes : undefined, typeof watchId === "string" ? watchId : undefined),
    "proactive.clearSnooze": (watchId) => s().orchestrator.proactive.clearSnooze(typeof watchId === "string" ? watchId : undefined),
    "proactive.clearMissed": (id) => s().orchestrator.proactive.clearMissed(typeof id === "string" ? id : undefined),

    "proactive.get": () => parts.proactive?.getState() ?? s().orchestrator.proactive.view().activeCall,
    "proactive.accept": (callId) => {
      if (!parts.proactive) throw new Error("Proactive voice is unavailable.");
      return parts.proactive.accept(typeof callId === "string" ? callId : undefined);
    },
    "proactive.decline": (callId) => {
      if (!parts.proactive) throw new Error("Proactive voice is unavailable.");
      return parts.proactive.decline(typeof callId === "string" ? callId : undefined);
    },
    "proactive.callSnooze": (minutes, callId) => {
      if (!parts.proactive) throw new Error("Proactive voice is unavailable.");
      return parts.proactive.snooze(typeof minutes === "number" ? minutes : undefined, typeof callId === "string" ? callId : undefined);
    },
    "proactive.end": (callId) => {
      if (!parts.proactive) throw new Error("Proactive voice is unavailable.");
      return parts.proactive.end(typeof callId === "string" ? callId : undefined);
    },
    "proactive.test": () => {
      if (!parts.proactive) throw new Error("Proactive voice is unavailable.");
      return parts.proactive.testCall();
    },

    // Anything the window writes is a person: typing, a paste, dictation, the Write box.
    "pty.write": (ptyId, data) => {
      ctx.service?.onHumanInput(ptyId, data);
      return supervisor.write(ptyId, data);
    },
    "pty.send": (ptyId, text) => {
      ctx.service?.onHumanInput(ptyId, "\r");
      return supervisor.send(ptyId, text);
    },
    "talk.sendDraft": (fromPty, toPty, what, selection) => s().sendDraft({ fromPty: typeof fromPty === "string" ? fromPty : null, toPty, what, selection }),
    "talk.review": (authorPty, reviewerPty) => s().startReview(authorPty, reviewerPty),
    "talk.stop": (ptyId) => s().stopTalk(ptyId),
    "talk.sendNow": (id, at) => s().sendMessageNow(String(id ?? ""), Number(at)),
    "talk.withdraw": (id) => s().withdrawMessage(String(id ?? "")),
    "talk.startTasks": (ptyId, taskIds) => s().startHeldTasks(ptyId, taskIds),
    "pty.resize": (ptyId, cols, rows) => supervisor.resize(ptyId, cols, rows),
    "pty.snapshot": (ptyId) => supervisor.snapshot(ptyId),
    "pty.kill": (ptyId) => s().killPty(ptyId),
    "pty.endUnused": (ptyId) => s().endUnusedShell(ptyId),

    "dock.show": (bounds, url, workspaceId) => dock.show(bounds, String(url ?? ""), String(workspaceId ?? "")),
    "dock.hide": (workspaceId) => dock.hide(typeof workspaceId === "string" ? workspaceId : undefined),
    "dock.release": (workspaceId) => dock.release(String(workspaceId ?? "")),
    "dock.capture": () => dock.capture(),
    "dock.command": (command) => dock.command(command),
    "dock.viewport": (mode) => dock.setViewport(mode === "tablet" || mode === "mobile" ? mode : "desktop"),
    "dock.find": (query, opts) => dock.find(String(query ?? ""), opts),
    "dock.findStop": () => dock.findStop(),

    "overPage.place": (name, bounds) => overPage?.place(String(name ?? ""), bounds),
    "overPage.focus": (name) => overPage?.focus(String(name ?? "")),
    "overPage.close": (name) => overPage?.close(String(name ?? "")),
    "overPage.release": () => overPage?.giveBack(),

    "browser.state": () => requireBrowser().state(),
    "browser.show": (bounds) => requireBrowser().show(bounds),
    "browser.hide": () => browser?.hide(),
    "browser.capture": () => (browser ? browser.capture() : null),
    "browser.newTab": (url, activate) => requireBrowser().newTab(typeof url === "string" ? url : "", activate !== false),
    "browser.openUrl": (url, opts) =>
      requireBrowser().openUrl(String(url ?? ""), {
        newTab: opts?.newTab !== false,
        activate: opts?.activate !== false,
      }),
    "browser.closeTab": (tabId) => requireBrowser().closeTab(typeof tabId === "string" ? tabId : undefined),
    "browser.activateTab": (tabId) => requireBrowser().activateTab(String(tabId ?? "")),
    "browser.navigate": (input, tabId) => requireBrowser().navigate(String(input ?? ""), typeof tabId === "string" ? tabId : undefined),
    "browser.command": (command, tabId) => requireBrowser().command(command, typeof tabId === "string" ? tabId : undefined),
    "browser.find": (query, opts) => requireBrowser().find(String(query ?? ""), opts),
    "browser.findStop": () => requireBrowser().findStop(),
    "browser.openExternal": (tabId) => requireBrowser().openExternal(typeof tabId === "string" ? tabId : undefined),
    "browser.moveTab": (tabId, index) => requireBrowser().moveTab(String(tabId ?? ""), Number(index)),
    "browser.focusPage": () => browser?.focusPage(),
    // From a page back to the window around it.
    "browser.focusWindow": () => ctx.win?.webContents.focus(),
    "browser.dictate": (text) => parts.pageDictation?.insert(String(text ?? "")) ?? false,
    "browser.suggest": (typed) => requireBrowser().suggest(String(typed ?? "").slice(0, 2000)),
    "browser.icons": () => requireBrowser().listIcons(),
    "browser.savePrefs": (patch) => requireBrowser().savePrefs(patch ?? {}),
    "browser.signIn": (tabId, username, password) => requireBrowser().signIn(String(tabId ?? ""), String(username ?? ""), String(password ?? "")),
    "browser.bookmarks.list": () => requireBrowser().listBookmarks(),
    "browser.bookmarks.toggle": (target) => requireBrowser().toggleBookmark(typeof target === "string" ? target : undefined),
    "browser.bookmarks.update": (id, patch) => requireBrowser().updateBookmark(String(id ?? ""), { title: typeof patch?.title === "string" ? patch.title : undefined }),
    "browser.bookmarks.move": (id, index) => requireBrowser().moveBookmark(String(id ?? ""), Number(index)),
    "browser.bookmarks.remove": (id) => requireBrowser().removeBookmark(String(id ?? "")),
    "browser.reopenClosed": (index) => requireBrowser().reopenClosed(Number(index)),
    "browser.memory": () => requireBrowser().memorySummary(),
    "browser.history.list": (query) => requireBrowser().listHistory(typeof query === "string" ? query : ""),
    "browser.history.remove": (id) => requireBrowser().removeHistory(String(id ?? "")),
    "browser.history.clear": () => requireBrowser().clearHistory(),
    "browser.downloads.cancel": (id) => requireBrowser().cancelDownload(String(id ?? "")),
    "browser.downloads.open": (id) => requireBrowser().openDownload(String(id ?? "")),
    "browser.downloads.showInFolder": (id) => requireBrowser().showDownloadInFolder(String(id ?? "")),
    "browser.downloads.pause": (id) => requireBrowser().pauseDownload(String(id ?? "")),
    "browser.downloads.retry": (id) => requireBrowser().retryDownload(String(id ?? "")),
    "browser.downloads.clear": () => requireBrowser().clearDownloads(),
    "browser.clearData": () => requireBrowser().clearData(),

    "security.lockState": () =>
      security
        ? security.lockState()
        : {
            locked: false,
            enabled: false,
            hasPasscode: false,
            passcodeKind: null,
            systemAuthAllowed: false,
            systemAuth: { available: false, fingerprint: false, backend: "none", reason: null },
            reason: null,
            lockedAt: null,
            cooldownMs: 0,
            failedAttempts: 0,
            language: ctx.service?.getSettings().language ?? "system",
            runningCount: 0,
            remotePaused: false,
          },
    "security.status": () => requireSecurity().status(),
    "security.lock": (reason) => requireSecurity().lock(reason),
    "security.unlock": (secret) => requireSecurity().unlock(String(secret ?? "")),
    "security.unlockSystem": () => requireSecurity().unlockSystem(),
    "security.activity": () => {
      security?.recordActivity();
    },
    "security.setPasscode": (input) => requireSecurity().setPasscode(input),
    "security.clearPasscode": (proof) => requireSecurity().clearPasscode(proof),
    "security.stepUp": (action, proof) => requireSecurity().stepUp(action, proof),
    "security.lockdown": (options) => requireSecurity().lockdown(options),
    "security.clearDockData": () => requireSecurity().clearDockData(),
    "security.auditList": (query) => requireSecurity().auditList(query),
    "security.auditClear": () => requireSecurity().auditClear(),
    "security.auditExport": (query) => requireSecurity().auditExport(query),

    "remote.list": () => requireRemote().list(),
    "remote.probe": (machineId) => requireRemote().probe(typeof machineId === "string" && machineId ? machineId : undefined),
    "remote.pair": (input) => requireRemote().pair(input),
    "remote.rename": (machineId, name) => requireRemote().rename(String(machineId ?? ""), String(name ?? "")),
    "remote.remove": (machineId) => requireRemote().remove(String(machineId ?? "")),
    "remote.desk": (machineId) => requireRemote().desk(String(machineId ?? "")),
    "remote.session": (machineId, query) =>
      requireRemote().session(String(machineId ?? ""), {
        ptyId: String(query?.ptyId ?? ""),
        runId: String(query?.runId ?? ""),
      }),
    "remote.sessionSend": (machineId, input) =>
      requireRemote().sessionSend(String(machineId ?? ""), {
        ptyId: String(input?.ptyId ?? ""),
        runId: String(input?.runId ?? ""),
        text: String(input?.text ?? ""),
        force: input?.force === true,
      }),
    "remote.sessionStop": (machineId, ptyId) => requireRemote().sessionStop(String(machineId ?? ""), String(ptyId ?? "")),
    "remote.sessionKey": (machineId, input) =>
      requireRemote().sessionKey(String(machineId ?? ""), {
        ptyId: String(input?.ptyId ?? ""),
        key: input?.key,
      }),
    "remote.launch": (machineId, input) =>
      requireRemote().launch(String(machineId ?? ""), {
        workspaceId: String(input?.workspaceId ?? ""),
        agentId: String(input?.agentId ?? ""),
        engineId: String(input?.engineId ?? ""),
        prompt: String(input?.prompt ?? ""),
        ...(typeof input?.model === "string" && input.model.trim() ? { model: input.model.trim() } : {}),
        ...(typeof input?.effort === "string" && input.effort.trim() ? { effort: input.effort.trim() } : {}),
        ...(typeof input?.cliMode === "string" && input.cliMode.trim() ? { cliMode: input.cliMode.trim() } : {}),
        ...(input?.copy === true ? { copy: true } : {}),
        ...(input?.autoReply === true ? { autoReply: true } : {}),
        ...(input?.swarm === true ? { swarm: true } : {}),
      }),
    "remote.diff": (machineId, query) => {
      const k = query?.kind === "task" || query?.kind === "copy" || query?.kind === "routine" ? query.kind : "run";
      return requireRemote().diff(String(machineId ?? ""), { kind: k, id: String(query?.id ?? "") });
    },
    "remote.applyCopy": (machineId, input) => {
      const k = input?.kind === "task" || input?.kind === "copy" || input?.kind === "routine" ? input.kind : "copy";
      return requireRemote().applyCopy(String(machineId ?? ""), {
        kind: k,
        id: String(input?.id ?? ""),
        ...(Array.isArray(input?.skip) ? { skip: input.skip.filter((item): item is string => typeof item === "string") } : {}),
      });
    },
    "remote.discardCopy": (machineId, input) => {
      const k = input?.kind === "task" || input?.kind === "copy" || input?.kind === "routine" ? input.kind : "copy";
      return requireRemote().discardCopy(String(machineId ?? ""), { kind: k, id: String(input?.id ?? "") });
    },
    "remote.orchestratorGet": (machineId) => requireRemote().orchestratorGet(String(machineId ?? "")),
    "remote.orchestratorAsk": (machineId, text, images) =>
      requireRemote().orchestratorAsk(
        String(machineId ?? ""),
        String(text ?? ""),
        Array.isArray(images) ? images.filter((item): item is string => typeof item === "string") : undefined,
      ),
    "remote.orchestratorRun": (machineId, turnId) => requireRemote().orchestratorRun(String(machineId ?? ""), String(turnId ?? "")),
    "remote.orchestratorCancel": (machineId, turnId) => requireRemote().orchestratorCancel(String(machineId ?? ""), String(turnId ?? "")),
    "remote.orchestratorStop": (machineId) => requireRemote().orchestratorStop(String(machineId ?? "")),
    "remote.orchestratorClear": (machineId) => requireRemote().orchestratorClear(String(machineId ?? "")),
    "remote.screenOpen": (machineId, options) =>
      requireRemote().screenOpen(String(machineId ?? ""), options && typeof options === "object" ? options : undefined),
    "remote.screenClose": (sessionId) => requireRemote().screenClose(String(sessionId ?? "")),
    "remote.screenPointer": (sessionId, buttons, x, y) =>
      requireRemote().screenPointer(String(sessionId ?? ""), Number(buttons) || 0, Number(x) || 0, Number(y) || 0),
    "remote.screenKey": (sessionId, down, keysym) =>
      requireRemote().screenKey(String(sessionId ?? ""), down === true, Number(keysym) || 0),
    "remote.screenControl": (sessionId, control) => requireRemote().screenControl(String(sessionId ?? ""), control),
  };
}

/** Dispatches a single IPC method call through main-process App Lock and Step-Up gates. */
export function createIpcDispatcher(ctx: MainContext, parts: IpcParts): (method: string, ...args: unknown[]) => Promise<unknown> {
  const { log } = ctx;
  const table = handlers(ctx, parts) as Record<string, (...args: unknown[]) => unknown>;
  return async (method: string, ...args: unknown[]) => {
    const security = parts.security;
    if (security?.isLocked() && !isIpcAllowedWhileLocked(method)) {
      throw new Error("VibeForge is locked.");
    }
    const handler = Object.hasOwn(table, method) ? table[method] : undefined;
    if (!handler) throw new Error(`Unknown call ${method}`);
    // A call is not activity: the window refreshes itself every 30 s, which would hold the idle
    // lock off for ever. What the person does reaches `security.activity` (and main's input events).
    try {
      security?.enforceStepUp(method, args);
      return await handler(...args);
    } catch (error) {
      // What the person saw as an error toast, kept for bug reports.
      log.warn(`${method} failed: ${describeError(error).split("\n")[0]}`);
      throw error;
    }
  };
}

/** The window's calls into the main process; each one must come from VibeForge's own page in the window. */
export function registerIpc(ctx: MainContext, parts: IpcParts): void {
  const dispatch = createIpcDispatcher(ctx, parts);
  ipcMain.handle("vf:call", async (event, method: string, ...args: unknown[]) => {
    // The window's own page only: should anything else ever load in it, it gets no bridge.
    if (!ctx.win || event.sender !== ctx.win.webContents || !isAppPage(event.senderFrame?.url ?? "", ctx.page)) throw new Error("Not allowed.");
    return dispatch(method, ...args);
  });
}

/** A list of file names from the renderer, or undefined when it sent none. */
function fileList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

const talkLimiters = new WeakMap<MainContext, TalkRateLimiter>();

function limiterFor(ctx: MainContext): TalkRateLimiter {
  let limiter = talkLimiters.get(ctx);
  if (!limiter) {
    limiter = new TalkRateLimiter();
    talkLimiters.set(ctx, limiter);
  }
  return limiter;
}

/** A request from `vibeforge tell|who|task` in one of the terminals. */
export async function answerTalk(
  ctx: MainContext,
  request: TalkRequest,
  gone: AbortSignal,
  limiter: TalkRateLimiter = limiterFor(ctx),
  security?: Pick<SecurityController, "controlSocketPolicy" | "isRemotePaused" | "audit">,
): Promise<TalkAnswer> {
  if (!ctx.service) return { ok: false, error: "VibeForge is still starting." };
  if (security) {
    const policy = security.controlSocketPolicy();
    if (policy === "off") {
      security.audit({ category: "control-socket", action: request.op, outcome: "denied", summary: `Blocked control socket "${request.op}" (policy off).` });
      return { ok: false, error: SECURITY_ERRORS.controlOff };
    }
    if (policy === "voice-only") {
      security.audit({ category: "control-socket", action: request.op, outcome: "denied", summary: `Blocked control socket "${request.op}" (voice-only policy).` });
      return { ok: false, error: SECURITY_ERRORS.controlVoiceOnly };
    }
    if (security.isRemotePaused()) {
      security.audit({ category: "control-socket", action: request.op, outcome: "denied", summary: `Blocked control socket "${request.op}" while locked.` });
      return { ok: false, error: SECURITY_ERRORS.remotePaused };
    }
  }
  const pty = request.pty;
  if (pty) {
    const expected = ctx.service.ptyTokens.get(pty);
    const given = request.ptyToken ?? "";
    if (!expected || Buffer.byteLength(given) !== Buffer.byteLength(expected) || !timingSafeEqual(Buffer.from(given), Buffer.from(expected))) {
      // Charge bad/unregistered tokens to the outside bucket so probing is rate-limited too.
      limiter.take(null);
      security?.audit({ category: "control-socket", action: request.op, outcome: "denied", summary: `Rejected control socket "${request.op}" with invalid terminal token.` });
      return {
        ok: false,
        error: expected ? "This terminal token isn't valid; run from a VibeForge terminal or restart the session." : "That terminal session is no longer active.",
      };
    }
  }
  if (!limiter.take(pty ?? null)) {
    security?.audit({ category: "control-socket", action: request.op, outcome: "denied", summary: `Rate-limited control socket "${request.op}".` });
    return { ok: false, error: "Too many control requests; slow down and try again in a moment." };
  }
  let answer: TalkAnswer;
  if (request.op === "who") answer = { ok: true, ...ctx.service.whoIsHere(pty) };
  else if (request.op === "viby") {
    if (!pty) return { ok: false, error: "A live terminal is required." };
    answer = await ctx.service.orchestrator.crew.receive(pty, request.kind, request.text, request.timeoutMs, gone);
  } else if (request.op === "tell") {
    answer = await ctx.service.tell({ fromPty: pty, to: request.to, text: request.text, kind: request.kind, re: request.re, replace: request.replace, wait: request.wait, timeoutMs: request.timeoutMs, gone });
  } else if (request.op === "inbox") answer = ctx.service.inboxCommand({ fromPty: pty, action: request.action, id: request.id, text: request.text });
  else if (request.op === "apply") answer = await ctx.service.applyHandedTask({ fromPty: pty, task: request.task });
  else if (request.op === "remember") answer = await ctx.service.rememberFromPty({ fromPty: pty, text: request.text });
  else if (request.op === "show") {
    answer = ctx.service.presentInViewer({
      paths: request.paths,
      cwd: request.cwd,
      ptyId: pty,
      mode: request.mode,
      title: request.title,
      line: request.line,
      source: "cli",
      focusView: request.focus === true,
    });
  } else answer = await ctx.service.handTask({ fromPty: pty, agent: request.agent, text: request.text, title: request.title, start: request.start, wait: request.wait, timeoutMs: request.timeoutMs, gone });
  const ok = !answer || typeof answer !== "object" || (answer as { ok?: unknown }).ok !== false;
  security?.audit({
    category: "control-socket",
    action: request.op,
    outcome: ok ? "ok" : "failed",
    summary: `Control socket "${request.op}" ${ok ? "succeeded" : "failed"}.`,
  });
  // What waits for the CLI that asked, which scripts/talk.mjs mentions under every command but the one that reads it.
  const unread = pty && !(request.op === "inbox" && request.action === "read") ? ctx.service.unreadMessages(pty) : 0;
  return unread > 0 ? { ...answer, unread } : answer;
}
