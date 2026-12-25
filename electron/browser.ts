import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, session, shell, WebContentsView, type BrowserWindow, type DownloadItem, type Session, type WebContents, type WebContentsViewConstructorOptions } from "electron";
import type { BrowserStore } from "../src/core/browser-store.js";
import { matchProtectedPath } from "../src/core/protected-paths.js";
import { scrubSecrets } from "../src/core/secret-scrub.js";
import type { DockBounds } from "../src/shared/api.js";
import {
  clampZoom,
  filterHistory,
  isBrowserUrl,
  isLocalBrowserUrl,
  nextZoom,
  normalizeBrowserInput,
  recordHistory,
  safeDownloadName,
  toggleBookmark,
  type BrowserBookmark,
  type BrowserCommand,
  type BrowserDownloadItem,
  type BrowserFindState,
  type BrowserHistoryEntry,
  type BrowserSearchEngine,
  type BrowserState,
  type BrowserTab,
} from "../src/shared/browser.js";
import { SECURITY_ERRORS } from "../src/shared/security.js";
import { guardSession, guardSessionRequests, guardWebContents, isLocalDockSubresource, type GuardableSession } from "./guards.js";

export type BrowserBlockedReason = "localhost" | "offline" | "protected-download" | "scheme";
export type BrowserUiAction = "focus-url" | "find" | "close-find" | "bookmarks" | "history" | "downloads" | "view-1" | "view-2" | "view-3" | "view-4" | "view-5" | "view-6" | "view-7" | "view-8" | "view-9";

export interface AppBrowserPolicy {
  localhostOnly?: () => boolean;
  strictOffline?: () => boolean;
  ephemeral?: () => boolean;
  scrubSecrets?: () => boolean;
  protectedPaths?: () => readonly string[];
  searchEngine?: () => BrowserSearchEngine;
  downloadsDir?: () => string;
  /** Optional synchronous save-path hook for tests; omitted in production to show the native save dialog. */
  saveDownloadPath?: (suggestedName: string, url: string) => string | null;
  onBlocked?: (url: string, reason: BrowserBlockedReason) => void;
  onUiAction?: (action: BrowserUiAction) => void;
  onAppShortcut?: (action: "switcher" | "orchestrator" | "settings" | { viewIndex: number }) => void;
  clearSessionData?: () => Promise<void>;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (filePath: string) => Promise<string>;
  showItemInFolder?: (filePath: string) => void;
}

const SAVE_MS = 300;
const DOWNLOADS_LIMIT = 80;
const EMPTY_FIND: BrowserFindState = { active: false, query: "", activeMatch: 0, matches: 0 };

/** Dispatch `will-download` once per session to whichever AppBrowser instance last registered on it. */
const downloadOwners = new WeakMap<object, AppBrowser>();
const downloadGuarded = new WeakSet<object>();

interface TabRecord {
  id: string;
  url: string;
  title: string;
  /** The page's icon as a data URL: the app's window loads no picture from the web itself. */
  favicon: string | null;
  /** Where that icon is, or is being read from. */
  faviconUrl: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
  zoom: number;
  muted: boolean;
  pinned: boolean;
  devToolsOpen: boolean;
  view: WebContentsView | null;
  epoch: number;
  loadingEpoch: number;
  committed: boolean;
  dead: boolean;
}

/**
 * Electron 45 leaves `view.webContents` undefined once destroyed, so every access goes through here.
 */
function contentsOf(tab: TabRecord): WebContents | null {
  const contents = tab.view?.webContents as WebContents | undefined;
  if (!contents) return null;
  try {
    return contents.isDestroyed() ? null : contents;
  } catch {
    return null;
  }
}

function httpUrl(contents: WebContents): string {
  try {
    const url = contents.getURL();
    return isBrowserUrl(url) ? url : "";
  } catch {
    return "";
  }
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** An icon is a few KB; a page that names something bigger or slower gets the globe instead. */
const FAVICON_MAX_BYTES = 256 * 1024;
const FAVICON_TIMEOUT_MS = 10_000;

/**
 * A page's icon as a data URL, or null. Read through the browser's own session, so the same request
 * rules hold for it as for the page, and without the page's cookies.
 */
export async function readFavicon(from: Pick<Session, "fetch"> | null | undefined, url: string): Promise<string | null> {
  if (typeof from?.fetch !== "function") return null;
  try {
    const response = await from.fetch(url, { credentials: "omit", signal: AbortSignal.timeout(FAVICON_TIMEOUT_MS) });
    const type = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
    if (!response.ok || !/^image\/[\w.+-]+$/.test(type) || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > FAVICON_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      parts.push(part.value);
    }
    return size ? `data:${type};base64,${Buffer.concat(parts).toString("base64")}` : null;
  } catch {
    return null;
  }
}

function defaultDownloadsDir(): string {
  try {
    if (app && typeof app.getPath === "function") return app.getPath("downloads");
  } catch {
    /* headless or mock */
  }
  return "";
}

function newTabId(): string {
  return `tab-${randomUUID().slice(0, 8)}`;
}

function toPublicTab(tab: TabRecord): BrowserTab {
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    favicon: tab.favicon,
    loading: tab.loading,
    canGoBack: tab.canGoBack,
    canGoForward: tab.canGoForward,
    error: tab.error,
    zoom: tab.zoom,
    muted: tab.muted,
    pinned: tab.pinned,
    devToolsOpen: tab.devToolsOpen,
  };
}

/**
 * Dedicated multi-tab Browser view manager (isolated `persist:browser` partition, separate from
 * Code's per-workspace Browser Dock). Background tabs stay lazy until activated.
 */
export class AppBrowser {
  private readonly tabs: TabRecord[] = [];
  private activeTabId: string | null = null;
  private bookmarks: BrowserBookmark[] = [];
  private history: BrowserHistoryEntry[] = [];
  private downloads: BrowserDownloadItem[] = [];
  private readonly activeDownloadItems = new Map<string, DownloadItem>();
  private findState: BrowserFindState = { ...EMPTY_FIND };
  private bounds: DockBounds | null = null;
  private shown = false;
  private fullscreenTabId: string | null = null;
  private enteredWindowFullscreen = false;
  private sawWindowFullscreen = false;
  private windowFsCleanup: (() => void) | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private findRequestId = 0;

  constructor(
    private readonly window: () => BrowserWindow | null,
    private readonly emit: (state: BrowserState) => void,
    private readonly store: BrowserStore,
    private readonly makeView: (options: WebContentsViewConstructorOptions) => WebContentsView = (options) => new WebContentsView(options),
    private readonly policy: AppBrowserPolicy = {},
  ) {
    const loaded = this.store.load();
    this.bookmarks = loaded.bookmarks;
    this.history = loaded.history;
    for (const item of loaded.tabs) {
      this.tabs.push({
        id: item.id || newTabId(),
        url: isBrowserUrl(item.url) ? item.url : "",
        title: item.title || "",
        favicon: null,
        faviconUrl: null,
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: null,
        zoom: clampZoom(item.zoom ?? 1),
        muted: false,
        pinned: Boolean(item.pinned),
        devToolsOpen: false,
        view: null,
        epoch: 0,
        loadingEpoch: 0,
        committed: false,
        dead: false,
      });
    }
    if (!this.tabs.length) {
      this.tabs.push(this.makeEmptyTab());
    }
    this.activeTabId = loaded.activeTabId && this.tabs.some((t) => t.id === loaded.activeTabId) ? loaded.activeTabId : this.tabs[0].id;
  }

  private makeEmptyTab(overrides: Partial<Pick<TabRecord, "url" | "title" | "pinned" | "zoom">> = {}): TabRecord {
    return {
      id: newTabId(),
      url: overrides.url && isBrowserUrl(overrides.url) ? overrides.url : "",
      title: overrides.title ?? "",
      favicon: null,
      faviconUrl: null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: null,
      zoom: clampZoom(overrides.zoom ?? 1),
      muted: false,
      pinned: Boolean(overrides.pinned),
      devToolsOpen: false,
      view: null,
      epoch: 0,
      loadingEpoch: 0,
      committed: false,
      dead: false,
    };
  }

  private activeTab(): TabRecord | null {
    return this.tabs.find((t) => t.id === this.activeTabId) ?? this.tabs[0] ?? null;
  }

  private findTab(tabId?: string): TabRecord | null {
    if (tabId) return this.tabs.find((t) => t.id === tabId) ?? null;
    return this.activeTab();
  }

  private checkUrl(url: string): { ok: true } | { ok: false; error: string; reason: BrowserBlockedReason } {
    if (!isBrowserUrl(url)) return { ok: false, error: "Only http:// and https:// pages are supported.", reason: "scheme" };
    if (this.policy.strictOffline?.() && !isLocalBrowserUrl(url)) {
      return { ok: false, error: SECURITY_ERRORS.offlineBlocked, reason: "offline" };
    }
    if (this.policy.localhostOnly?.() && !isLocalBrowserUrl(url)) {
      return { ok: false, error: SECURITY_ERRORS.dockLocalOnly, reason: "localhost" };
    }
    return { ok: true };
  }

  private subresourceBlocked(url: string): boolean {
    if (!this.policy.strictOffline?.() && !this.policy.localhostOnly?.()) return false;
    return !isLocalDockSubresource(url);
  }

  private snapshot(): BrowserState {
    return {
      tabs: this.tabs.map(toPublicTab),
      activeTabId: this.activeTabId,
      bookmarks: [...this.bookmarks],
      history: [...this.history],
      downloads: [...this.downloads],
      find: { ...this.findState },
      fullscreen: Boolean(this.fullscreenTabId && this.fullscreenTabId === this.activeTabId),
      ephemeral: Boolean(this.policy.ephemeral?.()),
      localhostOnly: Boolean(this.policy.localhostOnly?.()),
      strictOffline: Boolean(this.policy.strictOffline?.()),
    };
  }

  state(): BrowserState {
    return this.snapshot();
  }

  private publish(): void {
    this.emit(this.snapshot());
  }

  private scheduleSave(): void {
    if (this.policy.ephemeral?.()) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSave();
    }, SAVE_MS);
  }

  private flushSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.policy.ephemeral?.()) return;
    try {
      this.store.save({
        tabs: this.tabs.map((t) => ({
          id: t.id,
          url: t.url,
          title: t.title,
          ...(t.pinned ? { pinned: true } : {}),
          ...(t.zoom !== 1 ? { zoom: t.zoom } : {}),
        })),
        activeTabId: this.activeTabId,
        bookmarks: this.bookmarks,
        history: this.history,
      });
    } catch {
      /* disk errors must never break browsing */
    }
  }

  private ensureView(tab: TabRecord): WebContents | null {
    const existing = contentsOf(tab);
    if (existing && !tab.dead) return existing;
    if (tab.view) {
      this.detachView(tab);
      tab.view = null;
    }
    const win = this.window();
    if (!win || win.isDestroyed()) return null;
    const view = this.makeView({
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        partition: "persist:browser",
      },
    });
    view.setBackgroundColor("#00000000");
    tab.view = view;
    tab.dead = false;
    const contents = view.webContents;
    const browserSession = (contents as { session?: GuardableSession }).session;
    if (browserSession) {
      guardSession(browserSession, () => false);
      guardSessionRequests(browserSession, (url) => this.subresourceBlocked(url));
      downloadOwners.set(browserSession, this);
      if (typeof browserSession.on === "function" && !downloadGuarded.has(browserSession)) {
        downloadGuarded.add(browserSession);
        browserSession.on("will-download", (_event: { preventDefault(): void }, ...rest: unknown[]) => {
          const item = rest[0] as DownloadItem | undefined;
          const owner = downloadOwners.get(browserSession);
          if (item && owner) owner.handleDownload(item);
        });
      }
    }
    guardWebContents(contents);
    contents.setAudioMuted?.(tab.muted);
    contents.setZoomFactor?.(tab.zoom);

    contents.setWindowOpenHandler(({ url }) => {
      if (isBrowserUrl(url)) {
        const verdict = this.checkUrl(url);
        if (verdict.ok) {
          this.newTab(url, true);
        } else {
          tab.error = verdict.error;
          this.policy.onBlocked?.(url, verdict.reason);
          this.publish();
          this.syncVisibility();
        }
      }
      return { action: "deny" };
    });

    const guardNav = (event: { preventDefault(): void }, url: string) => {
      if (url === "about:blank") return;
      const verdict = this.checkUrl(url);
      if (!verdict.ok) {
        event.preventDefault();
        tab.error = verdict.error;
        this.policy.onBlocked?.(url, verdict.reason);
        this.publish();
        this.syncVisibility();
      }
    };
    contents.on("will-navigate", guardNav);
    contents.on("will-redirect", guardNav);

    contents.on("did-start-loading", () => {
      if (tab.dead) return;
      tab.loadingEpoch = tab.epoch;
      tab.loading = true;
      tab.error = null;
      this.publish();
    });

    contents.on("did-stop-loading", () => {
      if (tab.dead) return;
      tab.loading = false;
      this.syncTabFromContents(tab, true);
      this.publish();
    });

    contents.on("did-navigate", () => {
      if (tab.dead) return;
      // Another site: its own icon, if it has one, is announced after this. Never the last site's.
      if (originOf(httpUrl(contents)) !== originOf(tab.url)) {
        tab.favicon = null;
        tab.faviconUrl = null;
      }
      this.syncTabFromContents(tab, true);
      this.publish();
    });

    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (tab.dead || !isMainFrame) return;
      this.syncTabFromContents(tab, true);
      this.publish();
    });

    contents.on("page-title-updated", (_event, title) => {
      if (tab.dead) return;
      tab.title = title || tab.title;
      if (tab.url && !this.policy.ephemeral?.()) {
        this.history = recordHistory(this.history, {
          url: tab.url,
          title: tab.title,
          id: `hist-${randomUUID().slice(0, 8)}`,
          now: new Date().toISOString(),
          scrub: this.policy.scrubSecrets?.() ? scrubSecrets : undefined,
        });
      }
      this.scheduleSave();
      this.publish();
    });

    contents.on("page-favicon-updated", (_event, favicons) => {
      if (tab.dead) return;
      const next = Array.isArray(favicons) ? favicons.find((u) => typeof u === "string" && /^https?:\/\//i.test(u)) ?? null : null;
      if (next && this.subresourceBlocked(next)) return;
      if (next === tab.faviconUrl) return;
      tab.faviconUrl = next;
      if (tab.favicon) {
        tab.favicon = null;
        this.publish();
      }
      if (!next) return;
      void readFavicon(contents.session, next).then((icon) => {
        // The tab may have closed, or moved to a page with another icon, while this one was read.
        if (!icon || tab.dead || tab.faviconUrl !== next) return;
        tab.favicon = icon;
        this.publish();
      });
    });

    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (tab.dead || !isMainFrame || code === -3) return;
      if (tab.epoch === 0 || tab.loadingEpoch !== tab.epoch) return;
      tab.loading = false;
      tab.error = `${description || "Could not load"} (${url})`;
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
      this.syncVisibility();
      this.publish();
    });

    contents.on("found-in-page", (_event, result) => {
      if (tab.dead || tab.id !== this.activeTabId) return;
      if (this.findRequestId && result.requestId !== this.findRequestId) return;
      this.findState = {
        ...this.findState,
        activeMatch: result.activeMatchOrdinal,
        matches: result.matches,
      };
      this.publish();
    });

    contents.on("render-process-gone", () => {
      if (tab.dead) return;
      tab.loading = false;
      tab.error = "The page crashed. Reload to try again.";
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
      this.syncVisibility();
      this.publish();
    });

    contents.on("devtools-opened", () => {
      if (tab.dead) return;
      tab.devToolsOpen = true;
      this.publish();
    });

    contents.on("devtools-closed", () => {
      if (tab.dead) return;
      tab.devToolsOpen = false;
      this.publish();
    });

    contents.on("enter-html-full-screen", () => {
      if (tab.dead) return;
      this.enterFullscreen(tab);
    });

    contents.on("leave-html-full-screen", () => {
      if (this.fullscreenTabId !== tab.id) return;
      this.leaveFullscreen(tab);
    });

    contents.on("before-input-event", (event, input) => {
      if (tab.dead || input.type !== "keyDown") return;
      this.handleKeyInput(event, input);
    });

    contents.once("destroyed", () => {
      if (tab.dead) return;
      tab.dead = true;
      tab.view = null;
      tab.loading = false;
      tab.canGoBack = false;
      tab.canGoForward = false;
      tab.devToolsOpen = false;
      tab.error = "The page closed. Reload to open it again.";
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
      this.publish();
    });

    win.contentView.addChildView(view);
    view.setVisible(false);
    return contents;
  }

  private handleKeyInput(
    event: { preventDefault(): void },
    input: { key: string; control?: boolean; shift?: boolean; alt?: boolean; meta?: boolean },
  ): void {
    const ctrl = Boolean(input.control || input.meta);
    const shift = Boolean(input.shift);
    const alt = Boolean(input.alt);
    const key = input.key.toLowerCase();

    if (key === "escape" && !ctrl && !alt && !shift && this.fullscreenTabId && this.fullscreenTabId === this.activeTabId) {
      event.preventDefault();
      this.exitFullscreen();
      return;
    }

    if (ctrl && !alt) {
      if (!shift && key === "t") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.newTab("", true);
        return;
      }
      if (!shift && key === "w") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.closeTab(this.activeTabId ?? undefined);
        return;
      }
      if (!shift && key === "l") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onUiAction?.("focus-url");
        return;
      }
      if (!shift && key === "f") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onUiAction?.("find");
        return;
      }
      if (key === "r") {
        event.preventDefault();
        this.command("reload");
        return;
      }
      if (key === "tab") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.cycleTab(shift ? -1 : 1);
        return;
      }
      if (key === "=" || key === "+") {
        event.preventDefault();
        this.command("zoom-in");
        return;
      }
      if (!shift && key === "-") {
        event.preventDefault();
        this.command("zoom-out");
        return;
      }
      if (!shift && key === "0") {
        event.preventDefault();
        this.command("zoom-reset");
        return;
      }
      if (!shift && key === "d") {
        event.preventDefault();
        this.toggleBookmark();
        return;
      }
      if (!shift && key === "h") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onUiAction?.("history");
        return;
      }
      if (!shift && key === "j") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onUiAction?.("downloads");
        return;
      }
      if (!shift && key === "k") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onAppShortcut?.("switcher");
        return;
      }
      if (shift && key === "o") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onAppShortcut?.("orchestrator");
        return;
      }
      if (!shift && key === ",") {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onAppShortcut?.("settings");
        return;
      }
      if (!shift && /^[1-9]$/.test(key)) {
        event.preventDefault();
        if (this.fullscreenTabId) this.exitFullscreen(true);
        this.policy.onUiAction?.(`view-${key}` as BrowserUiAction);
        return;
      }
    }
    if (key === "f5" && !ctrl && !alt) {
      event.preventDefault();
      this.command("reload");
      return;
    }
    if (key === "escape" && this.findState.active) {
      event.preventDefault();
      this.findStop();
      this.policy.onUiAction?.("close-find");
    }
  }

  private cycleTab(delta: 1 | -1): void {
    if (this.tabs.length <= 1) return;
    const idx = this.tabs.findIndex((t) => t.id === this.activeTabId);
    const next = (idx + delta + this.tabs.length) % this.tabs.length;
    this.activateTab(this.tabs[next].id);
  }

  private handleDownload(item: DownloadItem): void {
    const url = typeof item.getURL === "function" ? item.getURL() : "";
    const verdict = this.checkUrl(url);
    if (!verdict.ok && verdict.reason !== "scheme") {
      item.cancel?.();
      this.policy.onBlocked?.(url, verdict.reason);
      return;
    }
    const name = safeDownloadName(typeof item.getFilename === "function" ? item.getFilename() : "download");
    const dir = this.policy.downloadsDir?.() ?? defaultDownloadsDir();
    const defaultPath = dir ? path.join(dir, name) : name;
    const protectedPatterns = this.policy.protectedPaths?.() ?? [];

    let savePath = "";
    if (this.policy.saveDownloadPath) {
      const chosen = this.policy.saveDownloadPath(name, url);
      if (!chosen) {
        item.cancel?.();
        return;
      }
      if (matchProtectedPath(chosen, protectedPatterns)) {
        item.cancel?.();
        this.recordDownload({
          id: `dl-${randomUUID().slice(0, 8)}`,
          filename: name,
          url,
          savePath: chosen,
          receivedBytes: 0,
          totalBytes: typeof item.getTotalBytes === "function" ? item.getTotalBytes() : 0,
          state: "interrupted",
          startedAt: new Date().toISOString(),
          error: SECURITY_ERRORS.protectedPath,
        });
        this.policy.onBlocked?.(chosen, "protected-download");
        this.publish();
        return;
      }
      savePath = chosen;
      item.setSavePath?.(chosen);
    } else if (typeof item.setSaveDialogOptions === "function") {
      item.setSaveDialogOptions({ defaultPath });
    }

    const id = `dl-${randomUUID().slice(0, 8)}`;
    const record: BrowserDownloadItem = {
      id,
      filename: name,
      url,
      savePath,
      receivedBytes: typeof item.getReceivedBytes === "function" ? item.getReceivedBytes() : 0,
      totalBytes: typeof item.getTotalBytes === "function" ? item.getTotalBytes() : 0,
      state: "progressing",
      startedAt: new Date().toISOString(),
    };
    this.activeDownloadItems.set(id, item);
    this.recordDownload(record);
    this.publish();

    const checkProtectedSelected = () => {
      const chosen = typeof item.getSavePath === "function" ? item.getSavePath() : "";
      if (!chosen) return false;
      record.savePath = chosen;
      if (matchProtectedPath(chosen, protectedPatterns)) {
        item.cancel?.();
        record.state = "interrupted";
        record.error = SECURITY_ERRORS.protectedPath;
        this.activeDownloadItems.delete(id);
        try {
          if (fs.existsSync(chosen)) fs.unlinkSync(chosen);
        } catch {
          /* ignore */
        }
        this.policy.onBlocked?.(chosen, "protected-download");
        this.publish();
        return true;
      }
      return false;
    };

    item.on?.("updated", (_event, state) => {
      if (checkProtectedSelected()) return;
      record.receivedBytes = typeof item.getReceivedBytes === "function" ? item.getReceivedBytes() : record.receivedBytes;
      record.totalBytes = typeof item.getTotalBytes === "function" ? item.getTotalBytes() : record.totalBytes;
      if (state === "interrupted") record.state = "interrupted";
      this.publish();
    });

    item.once?.("done", (_event, state) => {
      this.activeDownloadItems.delete(id);
      if (checkProtectedSelected()) return;
      record.receivedBytes = typeof item.getReceivedBytes === "function" ? item.getReceivedBytes() : record.receivedBytes;
      record.totalBytes = typeof item.getTotalBytes === "function" ? item.getTotalBytes() : record.totalBytes;
      record.state = state === "completed" ? "completed" : state === "cancelled" ? "cancelled" : "interrupted";
      this.publish();
    });
  }

  private recordDownload(item: BrowserDownloadItem): void {
    this.downloads = [item, ...this.downloads.filter((d) => d.id !== item.id)].slice(0, DOWNLOADS_LIMIT);
  }

  private syncTabFromContents(tab: TabRecord, addHistory: boolean): void {
    const contents = contentsOf(tab);
    if (!contents) return;
    const url = httpUrl(contents);
    try {
      tab.canGoBack = contents.navigationHistory.canGoBack();
      tab.canGoForward = contents.navigationHistory.canGoForward();
      const title = contents.getTitle();
      if (title) tab.title = title;
    } catch {
      return;
    }
    if (url && tab.epoch > 0 && tab.loadingEpoch === tab.epoch) {
      const changed = tab.url !== url;
      tab.url = url;
      tab.committed = true;
      if (addHistory && !this.policy.ephemeral?.() && (changed || !this.history.length || this.history[0].url !== url)) {
        this.history = recordHistory(this.history, {
          url,
          title: tab.title,
          id: `hist-${randomUUID().slice(0, 8)}`,
          now: new Date().toISOString(),
          scrub: this.policy.scrubSecrets?.() ? scrubSecrets : undefined,
        });
      }
      this.scheduleSave();
    }
  }

  private detachView(tab: TabRecord): void {
    if (!tab.view) return;
    const win = this.window();
    if (!win || win.isDestroyed()) return;
    try {
      win.contentView.removeChildView(tab.view);
    } catch {
      /* window already tearing down */
    }
  }

  private windowContentBounds(win: BrowserWindow): DockBounds | null {
    if (typeof win.getContentSize === "function") {
      const [width, height] = win.getContentSize();
      if (Number.isFinite(width) && Number.isFinite(height) && width >= 8 && height >= 8) {
        return { x: 0, y: 0, width, height };
      }
    }
    return this.bounds;
  }

  private detachWindowFullscreenListeners(): void {
    this.windowFsCleanup?.();
    this.windowFsCleanup = null;
  }

  private attachWindowFullscreenListeners(win: BrowserWindow): void {
    this.detachWindowFullscreenListeners();
    if (typeof win.on !== "function") return;
    const onResize = () => this.syncVisibility();
    const onEnter = () => {
      this.sawWindowFullscreen = true;
      this.syncVisibility();
    };
    const onLeave = () => {
      if (this.enteredWindowFullscreen && this.sawWindowFullscreen) {
        this.enteredWindowFullscreen = false;
        this.sawWindowFullscreen = false;
        this.exitFullscreen();
        return;
      }
      this.syncVisibility();
    };
    win.on("resize", onResize);
    win.on("enter-full-screen", onEnter);
    win.on("leave-full-screen", onLeave);
    this.windowFsCleanup = () => {
      const off = typeof win.removeListener === "function" ? win.removeListener.bind(win) : typeof win.off === "function" ? win.off.bind(win) : null;
      if (!off) return;
      off("resize", onResize);
      off("enter-full-screen", onEnter);
      off("leave-full-screen", onLeave);
    };
  }

  private exitPageFullscreen(tab: TabRecord, onSettled?: () => void): void {
    const contents = contentsOf(tab);
    if (!contents || typeof contents.executeJavaScript !== "function") {
      onSettled?.();
      return;
    }
    void contents
      .executeJavaScript("document.fullscreenElement ? document.exitFullscreen().then(() => true, () => false) : false")
      .then(() => onSettled?.())
      .catch(() => onSettled?.());
  }

  private enterFullscreen(tab: TabRecord): void {
    if (!this.shown || this.activeTabId !== tab.id || tab.dead || tab.error) {
      this.exitPageFullscreen(tab);
      return;
    }
    if (this.fullscreenTabId && this.fullscreenTabId !== tab.id) {
      this.leaveFullscreen();
    }
    this.fullscreenTabId = tab.id;
    if (this.findState.active) {
      this.stopFindOnTabs();
      this.findRequestId = 0;
      this.findState = { ...EMPTY_FIND };
      this.policy.onUiAction?.("close-find");
    }
    const win = this.window();
    if (win && !win.isDestroyed()) {
      this.attachWindowFullscreenListeners(win);
      const wasFull = typeof win.isFullScreen === "function" ? win.isFullScreen() : false;
      if (!wasFull && typeof win.setFullScreen === "function") {
        this.enteredWindowFullscreen = true;
        this.sawWindowFullscreen = false;
        win.setFullScreen(true);
      }
    }
    this.syncVisibility();
    this.publish();
  }

  private leaveFullscreen(tab?: TabRecord): void {
    if (tab && this.fullscreenTabId !== tab.id) return;
    if (!this.fullscreenTabId) return;
    this.fullscreenTabId = null;
    this.detachWindowFullscreenListeners();
    const restoreWindow = this.enteredWindowFullscreen;
    this.enteredWindowFullscreen = false;
    this.sawWindowFullscreen = false;
    if (restoreWindow) {
      const win = this.window();
      if (win && !win.isDestroyed() && typeof win.setFullScreen === "function") {
        win.setFullScreen(false);
      }
    }
    this.syncVisibility();
    this.publish();
  }

  private exitFullscreen(immediate = false): void {
    const tab = this.fullscreenTabId ? this.tabs.find((t) => t.id === this.fullscreenTabId) ?? null : null;
    if (!tab) return;
    if (immediate) {
      this.leaveFullscreen(tab);
      this.exitPageFullscreen(tab);
      return;
    }
    this.exitPageFullscreen(tab, () => {
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
    });
  }

  private syncVisibility(): void {
    const active = this.activeTab();
    const win = this.window();
    const fullscreenActive = Boolean(
      this.shown &&
        this.fullscreenTabId &&
        active &&
        active.id === this.fullscreenTabId &&
        !active.dead &&
        !active.error &&
        win &&
        !win.isDestroyed(),
    );
    const bounds = fullscreenActive && win ? this.windowContentBounds(win) : this.bounds;
    const bigEnough = Boolean(bounds && bounds.width >= 8 && bounds.height >= 8);
    for (const tab of this.tabs) {
      const contents = contentsOf(tab);
      if (!contents || !tab.view) continue;
      const shouldShow = this.shown && bigEnough && active?.id === tab.id && Boolean(tab.url) && !tab.error;
      if (shouldShow && bounds) {
        tab.view.setBounds({
          x: Math.round(bounds.x),
          y: Math.round(bounds.y),
          width: Math.round(bounds.width),
          height: Math.round(bounds.height),
        });
        tab.view.setVisible(true);
      } else {
        tab.view.setVisible(false);
      }
    }
  }

  private loadIntoTab(tab: TabRecord, url: string): void {
    const verdict = this.checkUrl(url);
    if (!verdict.ok) {
      tab.error = verdict.error;
      tab.loading = false;
      this.policy.onBlocked?.(url, verdict.reason);
      this.syncVisibility();
      this.publish();
      return;
    }
    const contents = this.ensureView(tab);
    if (!contents) {
      tab.url = url;
      tab.title = tab.title || url;
      this.scheduleSave();
      this.publish();
      return;
    }
    if (this.fullscreenTabId === tab.id) this.exitFullscreen(true);
    tab.epoch += 1;
    const epoch = tab.epoch;
    tab.url = url;
    tab.error = null;
    tab.committed = false;
    tab.loading = true;
    tab.favicon = null;
    tab.faviconUrl = null;
    this.scheduleSave();
    this.syncVisibility();
    this.publish();
    contents.loadURL(url).catch((error: unknown) => {
      if (tab.dead || tab.epoch !== epoch) return;
      const message = error instanceof Error ? error.message : String(error);
      if (/ERR_ABORTED/.test(message)) return;
      tab.loading = false;
      tab.error = message.replace(/^Error invoking remote method[^:]*: /, "");
      this.syncVisibility();
      this.publish();
    });
  }

  show(bounds: DockBounds): BrowserState {
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return this.snapshot();
    this.bounds = bounds;
    this.shown = true;
    const active = this.activeTab();
    if (active && active.url && !active.error && !contentsOf(active)) {
      this.loadIntoTab(active, active.url);
    } else {
      this.syncVisibility();
      this.publish();
    }
    return this.snapshot();
  }

  hide(): void {
    if (this.fullscreenTabId) this.exitFullscreen(true);
    this.shown = false;
    this.flushSave();
    this.syncVisibility();
  }

  /** Re-evaluate the active tab and state snapshot after security settings change. */
  syncPolicy(): void {
    const active = this.activeTab();
    if (active && active.url && !active.error) {
      const verdict = this.checkUrl(active.url);
      if (!verdict.ok) {
        active.error = verdict.error;
        active.loading = false;
        if (this.fullscreenTabId === active.id) this.exitFullscreen(true);
        contentsOf(active)?.stop?.();
        this.policy.onBlocked?.(active.url, verdict.reason);
      }
    }
    this.syncVisibility();
    this.publish();
  }

  activeWebContents(): WebContents | null {
    if (!this.shown) return null;
    const tab = this.activeTab();
    if (!tab || tab.dead || !tab.url || tab.error) return null;
    const contents = contentsOf(tab);
    if (!contents || !tab.view?.getVisible()) return null;
    return contents;
  }

  latestWebContents(): WebContents | null {
    const tab = this.activeTab();
    return tab && !tab.dead ? contentsOf(tab) : null;
  }

  async capture(): Promise<string | null> {
    const contents = this.activeWebContents();
    if (!contents) return null;
    try {
      const image = await contents.capturePage();
      return image.isEmpty() ? null : `data:image/jpeg;base64,${image.toJPEG(90).toString("base64")}`;
    } catch {
      return null;
    }
  }

  newTab(rawUrl = "", activate = true): BrowserState {
    const url = rawUrl.trim() ? normalizeBrowserInput(rawUrl, this.policy.searchEngine?.() ?? "duckduckgo") : "";
    const tab = this.makeEmptyTab();
    this.tabs.push(tab);
    if (activate || !this.activeTabId) this.activeTabId = tab.id;
    if (url) {
      this.loadIntoTab(tab, url);
    } else if (rawUrl.trim()) {
      tab.error = "Only http:// and https:// pages are supported.";
      this.policy.onBlocked?.(rawUrl.trim(), "scheme");
      this.syncVisibility();
      this.publish();
    } else {
      this.scheduleSave();
      this.syncVisibility();
      this.publish();
    }
    return this.snapshot();
  }

  openUrl(rawUrl: string, opts: { newTab?: boolean; activate?: boolean } = {}): BrowserState {
    const url = normalizeBrowserInput(rawUrl, this.policy.searchEngine?.() ?? "duckduckgo");
    if (!url) return this.snapshot();
    const activate = opts.activate !== false;
    if (opts.newTab) return this.newTab(url, activate);
    const active = this.activeTab();
    if (!active) return this.newTab(url, activate);
    if (active.url === url && !active.error && contentsOf(active)) {
      this.syncVisibility();
      this.publish();
      return this.snapshot();
    }
    this.loadIntoTab(active, url);
    return this.snapshot();
  }

  activateTab(tabId: string): BrowserState {
    const target = this.tabs.find((t) => t.id === tabId);
    if (!target) return this.snapshot();
    if (this.fullscreenTabId && this.fullscreenTabId !== target.id) this.exitFullscreen(true);
    this.activeTabId = target.id;
    if (this.findState.active) {
      this.stopFindOnTabs();
      this.findState = { ...EMPTY_FIND };
    }
    if (this.shown && target.url && !target.error && !contentsOf(target)) {
      this.loadIntoTab(target, target.url);
    } else {
      this.syncVisibility();
      this.scheduleSave();
      this.publish();
    }
    return this.snapshot();
  }

  closeTab(tabId?: string): BrowserState {
    const id = tabId ?? this.activeTabId;
    const idx = this.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return this.snapshot();
    const [removed] = this.tabs.splice(idx, 1);
    this.destroyTab(removed);
    if (!this.tabs.length) {
      const fresh = this.makeEmptyTab();
      this.tabs.push(fresh);
      this.activeTabId = fresh.id;
    } else if (this.activeTabId === removed.id) {
      const next = this.tabs[Math.min(idx, this.tabs.length - 1)];
      this.activeTabId = next.id;
      if (this.shown && next.url && !next.error && !contentsOf(next)) {
        this.loadIntoTab(next, next.url);
        return this.snapshot();
      }
    }
    this.scheduleSave();
    this.syncVisibility();
    this.publish();
    return this.snapshot();
  }

  navigate(rawInput: string, tabId?: string): BrowserState {
    const tab = this.findTab(tabId);
    if (!tab) return this.snapshot();
    const trimmed = rawInput.trim();
    if (!trimmed) {
      if (this.fullscreenTabId === tab.id) this.exitFullscreen(true);
      tab.url = "";
      tab.title = "";
      tab.favicon = null;
      tab.faviconUrl = null;
      tab.error = null;
      tab.loading = false;
      tab.epoch += 1;
      contentsOf(tab)?.loadURL("about:blank").catch(() => undefined);
      this.syncVisibility();
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    const target = normalizeBrowserInput(trimmed, this.policy.searchEngine?.() ?? "duckduckgo");
    if (!target) {
      tab.error = "Only http:// and https:// pages are supported.";
      this.policy.onBlocked?.(trimmed, "scheme");
      this.syncVisibility();
      this.publish();
      return this.snapshot();
    }
    this.loadIntoTab(tab, target);
    return this.snapshot();
  }

  command(command: BrowserCommand, tabId?: string): BrowserState {
    if (command === "exit-fullscreen") {
      this.exitFullscreen();
      return this.snapshot();
    }
    if (command === "new-tab") return this.newTab("", true);
    if (command === "close-tab") return this.closeTab(tabId);
    const tab = this.findTab(tabId);
    if (!tab) return this.snapshot();
    if (command === "duplicate-tab") {
      const copy = this.makeEmptyTab({ url: tab.url, title: tab.title, zoom: tab.zoom });
      const idx = this.tabs.indexOf(tab);
      this.tabs.splice(idx + 1, 0, copy);
      this.activeTabId = copy.id;
      if (copy.url) this.loadIntoTab(copy, copy.url);
      else {
        this.scheduleSave();
        this.syncVisibility();
        this.publish();
      }
      return this.snapshot();
    }
    if (command === "toggle-pin") {
      tab.pinned = !tab.pinned;
      this.tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    if (command === "toggle-mute") {
      tab.muted = !tab.muted;
      contentsOf(tab)?.setAudioMuted?.(tab.muted);
      this.publish();
      return this.snapshot();
    }
    if (command === "zoom-in" || command === "zoom-out" || command === "zoom-reset") {
      const action = command === "zoom-in" ? "in" : command === "zoom-out" ? "out" : "reset";
      tab.zoom = nextZoom(tab.zoom, action);
      contentsOf(tab)?.setZoomFactor?.(tab.zoom);
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    const contents = contentsOf(tab);
    if (command === "reload") {
      if (tab.url) {
        if (!contents || tab.dead || tab.error) this.loadIntoTab(tab, tab.url);
        else {
          tab.error = null;
          contents.reload();
        }
      }
      return this.snapshot();
    }
    if (!contents) return this.snapshot();
    if (command === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (command === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (command === "stop") contents.stop();
    else if (command === "devtools") {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      else contents.openDevTools({ mode: "detach" });
    }
    return this.snapshot();
  }

  find(query: string, opts: { forward?: boolean; findNext?: boolean } = {}): BrowserState {
    const clean = query;
    const tab = this.activeTab();
    const contents = tab ? contentsOf(tab) : null;
    if (!clean) {
      this.findStop();
      return this.snapshot();
    }
    this.findState = {
      active: true,
      query: clean,
      activeMatch: this.findState.query === clean ? this.findState.activeMatch : 0,
      matches: this.findState.query === clean ? this.findState.matches : 0,
    };
    if (contents && tab?.url && !tab.error) {
      this.findRequestId = contents.findInPage(clean, {
        forward: opts.forward ?? true,
        findNext: opts.findNext ?? false,
      });
    }
    this.publish();
    return this.snapshot();
  }

  private stopFindOnTabs(): void {
    for (const tab of this.tabs) {
      try {
        contentsOf(tab)?.stopFindInPage?.("clearSelection");
      } catch {
        /* ignore */
      }
    }
  }

  findStop(): BrowserState {
    this.stopFindOnTabs();
    this.findRequestId = 0;
    this.findState = { ...EMPTY_FIND };
    this.publish();
    return this.snapshot();
  }

  listBookmarks(): BrowserBookmark[] {
    return [...this.bookmarks];
  }

  toggleBookmark(target?: string): BrowserState {
    const tab = target && !isBrowserUrl(target) ? this.findTab(target) : this.activeTab();
    const url = target && isBrowserUrl(target) ? target : (tab?.url ?? "");
    if (!isBrowserUrl(url)) return this.snapshot();
    const result = toggleBookmark(this.bookmarks, {
      url,
      title: tab?.url === url ? tab.title : "",
      id: `bm-${randomUUID().slice(0, 8)}`,
      now: new Date().toISOString(),
    });
    this.bookmarks = result.bookmarks;
    this.flushSave();
    this.publish();
    return this.snapshot();
  }

  removeBookmark(id: string): BrowserState {
    this.bookmarks = this.bookmarks.filter((item) => item.id !== id);
    this.flushSave();
    this.publish();
    return this.snapshot();
  }

  listHistory(query = ""): BrowserHistoryEntry[] {
    return filterHistory(this.history, query, 120);
  }

  removeHistory(id: string): BrowserState {
    this.history = this.history.filter((item) => item.id !== id);
    this.flushSave();
    this.publish();
    return this.snapshot();
  }

  clearHistory(): BrowserState {
    this.history = [];
    this.flushSave();
    this.publish();
    return this.snapshot();
  }

  cancelDownload(id: string): BrowserState {
    const item = this.activeDownloadItems.get(id);
    if (item) {
      item.cancel?.();
      this.activeDownloadItems.delete(id);
    }
    const row = this.downloads.find((d) => d.id === id);
    if (row && row.state === "progressing") row.state = "cancelled";
    this.publish();
    return this.snapshot();
  }

  async openDownload(id: string): Promise<void> {
    const row = this.downloads.find((d) => d.id === id);
    if (!row?.savePath || row.state !== "completed") return;
    if (this.policy.openPath) {
      const err = await this.policy.openPath(row.savePath);
      if (err) throw new Error(err);
      return;
    }
    const err = await shell.openPath(row.savePath);
    if (err) throw new Error(err);
  }

  showDownloadInFolder(id: string): void {
    const row = this.downloads.find((d) => d.id === id);
    if (!row?.savePath) return;
    if (this.policy.showItemInFolder) this.policy.showItemInFolder(row.savePath);
    else shell.showItemInFolder(row.savePath);
  }

  clearDownloads(): BrowserState {
    this.downloads = this.downloads.filter((d) => d.state === "progressing");
    this.publish();
    return this.snapshot();
  }

  async openExternal(tabId?: string): Promise<void> {
    const tab = this.findTab(tabId);
    if (!tab?.url || !isBrowserUrl(tab.url)) return;
    if (this.policy.openExternal) await this.policy.openExternal(tab.url);
    else await shell.openExternal(tab.url);
  }

  async clearData(): Promise<BrowserState> {
    if (this.fullscreenTabId) this.leaveFullscreen();
    for (const item of this.activeDownloadItems.values()) item.cancel?.();
    this.activeDownloadItems.clear();
    for (const tab of this.tabs) this.destroyTab(tab);
    this.tabs.length = 0;
    const fresh = this.makeEmptyTab();
    this.tabs.push(fresh);
    this.activeTabId = fresh.id;
    this.history = [];
    this.downloads = [];
    this.findState = { ...EMPTY_FIND };
    this.store.clearSession(this.bookmarks);
    if (this.policy.clearSessionData) {
      await this.policy.clearSessionData();
    } else if (session && typeof session.fromPartition === "function") {
      const browserSession = session.fromPartition("persist:browser");
      await Promise.allSettled([
        browserSession.clearStorageData(),
        browserSession.clearCache(),
        browserSession.clearAuthCache(),
      ]);
    }
    this.publish();
    return this.snapshot();
  }

  private destroyTab(tab: TabRecord): void {
    if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
    tab.dead = true;
    this.detachView(tab);
    const contents = contentsOf(tab);
    tab.view = null;
    if (!contents) return;
    try {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      contents.close({ waitForBeforeUnload: false });
    } catch {
      /* already closing */
    }
  }

  dispose(): void {
    if (this.fullscreenTabId) this.leaveFullscreen();
    this.flushSave();
    for (const item of this.activeDownloadItems.values()) item.cancel?.();
    this.activeDownloadItems.clear();
    for (const tab of this.tabs) {
      try {
        this.destroyTab(tab);
      } catch {
        tab.view = null;
      }
    }
    this.shown = false;
  }
}
