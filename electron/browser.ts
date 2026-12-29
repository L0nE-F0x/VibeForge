import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { app, nativeImage, session, shell, WebContentsView, type Cookie, type BrowserWindow, type DownloadItem, type Session, type WebContents, type WebContentsViewConstructorOptions } from "electron";
import { browserPrefs, type BrowserStore } from "../src/core/browser-store.js";
import { matchProtectedPath } from "../src/core/protected-paths.js";
import { scrubSecrets } from "../src/core/secret-scrub.js";
import type { DockBounds } from "../src/shared/api.js";
import {
  BrowserHistoryIndex,
  clampZoom,
  isBrowserUrl,
  BROWSER_NAV_LIMIT,
  BROWSER_RECENT,
  DEFAULT_BROWSER_PREFS,
  isAppLink,
  isLocalBrowserUrl,
  moveBookmark,
  nextZoom,
  normalizeBrowserInput,
  plainUserAgent,
  recordHistory,
  retitleHistory,
  safeDownloadName,
  siteOf,
  toggleBookmark,
  updateBookmark,
  urlHost,
  type BrowserBookmark,
  type BrowserClosedTab,
  type BrowserCommand,
  type BrowserDownloadItem,
  type BrowserFindState,
  type BrowserHistoryEntry,
  type BrowserMemorySummary,
  type BrowserNav,
  type BrowserNotice,
  type BrowserPrefs,
  type BrowserSearchEngine,
  type BrowserSite,
  type BrowserSoundState,
  type BrowserState,
  type BrowserSuggestions,
  type BrowserTab,
} from "../src/shared/browser.js";
import { browserKey } from "../src/shared/browser-keys.js";
import { SECURITY_ERRORS } from "../src/shared/security.js";
import { IconBook, rankIcons, readFavicon } from "./browser-icons.js";
import type { PageSpot } from "./page-menu.js";
import { guardSession, guardSessionRequests, guardWebContents, isLocalDockSubresource, type GuardableSession } from "./guards.js";

export type BrowserBlockedReason = "localhost" | "offline" | "protected-download" | "scheme";
export type BrowserUiAction = "focus-url" | "find" | "find-next" | "find-prev" | "close-find" | "bookmarks" | "history" | "downloads" | "tab-search" | "view-1" | "view-2" | "view-3" | "view-4" | "view-5" | "view-6" | "view-7" | "view-8" | "view-9";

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
  /** Lightweight audible-tab state push so the rail never needs full browser state updates. */
  onSound?: (sound: BrowserSoundState | null) => void;
  /** Override max awake background tabs before the oldest eligible one sleeps (defaults to 10). */
  maxAwakeTabs?: () => number;
  /** Process metrics hook for `memorySummary()` (defaults to `app.getAppMetrics()`). */
  memoryMetrics?: () => Array<{ pid: number; memory?: { workingSetSize?: number } }>;
  clearSessionData?: () => Promise<void>;
  openExternal?: (url: string) => Promise<void>;
  openPath?: (filePath: string) => Promise<string>;
  showItemInFolder?: (filePath: string) => void;
  /** Shows the right-click menu for a spot on a page. */
  onContextMenu?: (contents: WebContents, spot: PageSpot, at: { x: number; y: number }) => void;
  /** Lets dictation be started and heard on the page itself; `hovered` is the link under the pointer. */
  attachDictation?: (contents: WebContents, hovered: () => string) => void;
  /** The session cookies are kept in; the browser's own partition unless a test hands in another. */
  cookies?: () => Pick<Session["cookies"], "get" | "set" | "flushStore">;
}

const SAVE_MS = 600;
/** How often idle background tabs are checked for sleeping. */
const SLEEP_CHECK_MS = 60_000;
/** Default cap on awake background tabs when tab sleeping is enabled. */
const MAX_AWAKE_BACKGROUND_TABS = 10;
/** A page that sent this much lately is uploading: it stays awake. */
const UPLOAD_BYTES = 256 * 1024;
/** How long after a click or key a page may open another one, as in Chrome. */
const GESTURE_MS = 5000;
const CLOSED_KEPT = 25;
/** How long a sign-in that would end with the browser is kept past the last quit. */
const KEEP_SIGNED_IN_S = 14 * 24 * 60 * 60;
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
  audible: boolean;
  playing: boolean;
  asleep: boolean;
  notice: BrowserNotice | null;
  /** The tab whose page opened this one. */
  openerId: string | null;
  /** Its page came from a page that opened it, and may write to it before it has an address (a sign-in pop-up). */
  adopted: boolean;
  /** Back and forward, to bring back with the page: after a sleep, a restart, or reopening. */
  nav: { entries: SavedEntry[]; index: number } | null;
  /** The address last written to history for this tab, so a page counts once. */
  recorded: string | null;
  /** The icons its page last named; null until it did. */
  iconUrls: readonly string[] | null;
  iconRun: number;
  /** Which icons were read last, and whether that is still going on. */
  iconRead: { key: string; busy: boolean } | null;
  lastInput: number;
  lastActive: number;
  lastUpload: number;
  hoverUrl: string;
  /** Does again what the page's "unsaved changes" stopped. */
  leaving: (() => void) | null;
  leaveOk: boolean;
  signIn: ((username?: string, password?: string) => void) | null;
}

/** As Electron hands it out; `pageState` (scroll, form text) stays in memory only. */
interface SavedEntry extends BrowserSite {
  pageState?: string;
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

function defaultDownloadsDir(): string {
  try {
    if (app && typeof app.getPath === "function") return app.getPath("downloads");
  } catch {
    /* headless or mock */
  }
  return "";
}

/** What a tab is called until its page says. */
function shortTitle(url: string): string {
  return urlHost(url);
}

function newTabId(): string {
  return `tab-${randomUUID().slice(0, 8)}`;
}

function toPublicTab(tab: TabRecord, includeFavicon = true): BrowserTab {
  return {
    id: tab.id,
    url: tab.url,
    title: tab.title,
    favicon: includeFavicon ? tab.favicon : null,
    loading: tab.loading,
    canGoBack: tab.canGoBack,
    canGoForward: tab.canGoForward,
    error: tab.error,
    zoom: tab.zoom,
    muted: tab.muted,
    pinned: tab.pinned,
    devToolsOpen: tab.devToolsOpen,
    audible: tab.audible,
    playing: tab.playing,
    asleep: tab.asleep,
    notice: tab.notice,
  };
}

function shrinkIcon(bytes: Buffer): Buffer | null {
  try {
    const image = nativeImage.createFromBuffer(bytes);
    return image.isEmpty() ? null : image.resize({ width: 64, height: 64, quality: "best" }).toPNG();
  } catch {
    return null;
  }
}

/**
 * Finds the page's main video or song (the one playing, else the biggest) and acts on it. Runs in
 * the page as the person's own click; true once it did something.
 */
const mediaScript = (action: "play-pause" | "picture-in-picture") => `(async () => {
  const size = (m) => { const r = m.getBoundingClientRect(); return r.width * r.height; };
  const all = [...document.querySelectorAll(${action === "play-pause" ? '"video, audio"' : '"video"'})].filter((m) => m.readyState > 0);
  const media = all.sort((a, b) => Number(b.paused) * -1 - Number(a.paused) * -1 || size(b) - size(a))[0];
  if (!media) return false;
  ${
    action === "play-pause"
      ? "if (media.paused) await media.play(); else media.pause();"
      : "if (document.pictureInPictureElement) await document.exitPictureInPicture(); else { media.disablePictureInPicture = false; await media.requestPictureInPicture(); }"
  }
  return true;
})().catch(() => false)`;

/** True when a page holds something typed that would be lost with it. */
const TYPED_SCRIPT = `[...document.querySelectorAll("input, textarea, [contenteditable='true'], [contenteditable='']")].some((el) =>
  el.isContentEditable ? el.textContent.trim().length > 0 : !/^(?:hidden|submit|button|checkbox|radio|range|color)$/.test(el.type) && el.value !== el.defaultValue)`;

/** The mouse's back and forward buttons, which Chromium leaves to the page; a game that wants them keeps them. */
const MOUSE_BUTTONS_SCRIPT = `addEventListener("mouseup", (event) => {
  if (event.defaultPrevented || document.pointerLockElement) return;
  if (event.button === 3) history.back();
  else if (event.button === 4) history.forward();
});`;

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
  private prefs: BrowserPrefs = { ...DEFAULT_BROWSER_PREFS };
  /** Zoom by host, as Chromium itself applies it. */
  private zooms: Record<string, number> = {};
  private icons: IconBook | null = null;
  private closed: Array<{ tab: Pick<TabRecord, "url" | "title" | "pinned" | "muted" | "nav" | "favicon">; index: number; closedAt: string }> = [];
  private readonly historyIndex = new BrowserHistoryIndex();
  private top: { from: BrowserHistoryEntry[]; sites: BrowserSite[] } = { from: [], sites: [] };
  private iconsSaved = 0;
  private sleepTimer: ReturnType<typeof setInterval> | null = null;
  private downloadPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private enforcingCap = false;
  private lastSoundKey = "";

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
    this.prefs = browserPrefs(loaded.prefs);
    this.zooms = { ...loaded.zooms };
    for (const item of loaded.tabs) {
      // Zoom used to be saved on the tab.
      if (item.zoom && item.zoom !== 1 && item.url && !loaded.zooms) this.zooms[urlHost(item.url)] = clampZoom(item.zoom);
      const tab = this.makeEmptyTab({ url: item.url, title: item.title, pinned: item.pinned });
      tab.id = item.id || tab.id;
      tab.muted = Boolean(item.muted);
      tab.nav = item.nav ?? null;
      this.tabs.push(tab);
    }
    if (!this.tabs.length) {
      this.tabs.push(this.makeEmptyTab());
    }
    this.activeTabId = loaded.activeTabId && this.tabs.some((t) => t.id === loaded.activeTabId) ? loaded.activeTabId : this.tabs[0].id;
  }

  /** Loads `browser-icons.json` lazily so cold startup pays zero disk/JSON cost until the Browser is used. */
  private iconBook(): IconBook {
    if (!this.icons) {
      this.icons = new IconBook(this.store.loadIcons());
      for (const tab of this.tabs) {
        if (!tab.favicon && tab.url) tab.favicon = this.icons.get(tab.url);
      }
    }
    return this.icons;
  }

  private makeEmptyTab(overrides: Partial<Pick<TabRecord, "url" | "title" | "pinned">> = {}): TabRecord {
    const url = overrides.url && isBrowserUrl(overrides.url) ? overrides.url : "";
    return {
      id: newTabId(),
      url,
      title: overrides.title ?? "",
      favicon: url && this.icons ? this.icons.get(url) : null,
      loading: false,
      canGoBack: false,
      canGoForward: false,
      error: null,
      zoom: this.zoomFor(url),
      muted: false,
      pinned: Boolean(overrides.pinned),
      devToolsOpen: false,
      view: null,
      epoch: 0,
      loadingEpoch: 0,
      committed: false,
      dead: false,
      audible: false,
      playing: false,
      asleep: false,
      notice: null,
      openerId: null,
      adopted: false,
      nav: null,
      recorded: null,
      iconUrls: null,
      iconRun: 0,
      iconRead: null,
      lastInput: 0,
      lastActive: Date.now(),
      lastUpload: 0,
      hoverUrl: "",
      leaving: null,
      leaveOk: false,
      signIn: null,
    };
  }

  private zoomFor(url: string): number {
    return url ? (this.zooms[urlHost(url)] ?? 1) : 1;
  }

  private engine(): BrowserSearchEngine {
    return this.policy.searchEngine?.() ?? this.prefs.search;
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

  private sleepAfterMs(): number {
    return (this.prefs.sleepMinutes ?? DEFAULT_BROWSER_PREFS.sleepMinutes ?? 30) * 60_000;
  }

  private maxAwakeBackground(): number {
    const raw = this.policy.maxAwakeTabs?.() ?? MAX_AWAKE_BACKGROUND_TABS;
    return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : MAX_AWAKE_BACKGROUND_TABS;
  }

  private currentSound(): BrowserSoundState | null {
    const tab = this.tabs.find((item) => item.audible && !item.muted);
    return tab ? { id: tab.id, title: tab.title || urlHost(tab.url), muted: tab.muted, playing: tab.playing } : null;
  }

  private emitSoundIfChanged(): void {
    const sound = this.currentSound();
    const key = sound ? `${sound.id}\0${sound.title}\0${sound.playing ? 1 : 0}` : "";
    if (key === this.lastSoundKey) return;
    this.lastSoundKey = key;
    this.policy.onSound?.(sound);
  }

  private recentClosedList(): BrowserClosedTab[] {
    const out: BrowserClosedTab[] = [];
    for (let i = this.closed.length - 1; i >= 0; i -= 1) {
      const entry = this.closed[i];
      out.push({
        index: this.closed.length - 1 - i,
        url: entry.tab.url,
        title: entry.tab.title || urlHost(entry.tab.url),
        closedAt: entry.closedAt,
      });
    }
    return out;
  }

  private snapshot(includeFavicons = false): BrowserState {
    if (this.top.from !== this.history) this.top = { from: this.history, sites: this.historyIndex.topSites(this.history) };
    return {
      tabs: this.tabs.map((tab) => toPublicTab(tab, includeFavicons)),
      activeTabId: this.activeTabId,
      bookmarks: [...this.bookmarks],
      history: this.history.slice(0, BROWSER_RECENT),
      topSites: this.top.sites,
      prefs: { ...this.prefs },
      closedTabs: this.closed.length,
      recentClosed: this.recentClosedList(),
      iconsRev: this.icons?.rev ?? 0,
      downloads: [...this.downloads],
      find: { ...this.findState },
      fullscreen: Boolean(this.fullscreenTabId && this.fullscreenTabId === this.activeTabId),
      ephemeral: Boolean(this.policy.ephemeral?.()),
      localhostOnly: Boolean(this.policy.localhostOnly?.()),
      strictOffline: Boolean(this.policy.strictOffline?.()),
    };
  }

  state(): BrowserState {
    return this.snapshot(true);
  }

  private publish(): void {
    if (this.downloadPublishTimer) {
      clearTimeout(this.downloadPublishTimer);
      this.downloadPublishTimer = null;
    }
    this.emitSoundIfChanged();
    // Broadcasts omit inline base64 favicons; the renderer resolves them once per `iconsRev` via `browser.icons`.
    this.emit(this.snapshot(false));
  }

  private scheduleDownloadPublish(): void {
    if (this.downloadPublishTimer) return;
    this.downloadPublishTimer = setTimeout(() => {
      this.downloadPublishTimer = null;
      this.publish();
    }, 150);
  }

  private persistPayload() {
    return {
      tabs: this.tabs.map((t) => ({
        id: t.id,
        url: t.url,
        title: t.title,
        ...(t.pinned ? { pinned: true } : {}),
        ...(t.muted ? { muted: true } : {}),
        ...(this.savedNav(t) ?? {}),
      })),
      activeTabId: this.activeTabId,
      bookmarks: this.bookmarks,
      history: this.history,
      zooms: this.zooms,
      prefs: this.prefs,
    };
  }

  private scheduleSave(): void {
    if (this.policy.ephemeral?.()) return;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flushSaveAsync();
    }, SAVE_MS);
  }

  /** Routine background persistence off the main thread so navigations never stall on disk fsync. */
  private flushSaveAsync(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.policy.ephemeral?.()) return;
    try {
      void this.store.saveAsync(this.persistPayload());
      if (this.icons && this.icons.rev !== this.iconsSaved) {
        this.icons.keep([...this.tabs, ...this.bookmarks, ...this.history].map((item) => item.url));
        void this.store.saveIconsAsync(this.icons.saved());
        this.iconsSaved = this.icons.rev;
      }
    } catch {
      /* disk errors must never break browsing */
    }
  }

  private flushSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.policy.ephemeral?.()) return;
    try {
      this.store.save(this.persistPayload());
      if (this.icons && this.icons.rev !== this.iconsSaved) {
        this.icons.keep([...this.tabs, ...this.bookmarks, ...this.history].map((item) => item.url));
        this.store.saveIcons(this.icons.saved());
        this.iconsSaved = this.icons.rev;
      }
    } catch {
      /* disk errors must never break browsing */
    }
  }

  /** A tab's back and forward as Electron has it, or as it was when its page was let go. */
  private navOf(tab: TabRecord): { entries: SavedEntry[]; index: number } | null {
    const contents = contentsOf(tab);
    if (!contents) return tab.nav;
    try {
      const entries = contents.navigationHistory.getAllEntries() as SavedEntry[];
      return entries.length ? { entries, index: contents.navigationHistory.getActiveIndex() } : null;
    } catch {
      return null;
    }
  }

  /** The part of it worth writing down: a few web pages either side, without what was typed on them. */
  private savedNav(tab: TabRecord): { nav: BrowserNav } | null {
    const nav = this.navOf(tab);
    if (!nav?.entries[nav.index]) return null;
    const current = nav.entries[nav.index];
    const web = nav.entries.filter((entry) => isBrowserUrl(entry.url));
    const at = web.indexOf(current);
    if (at < 0 || web.length < 2) return null;
    const from = Math.max(0, Math.min(at - BROWSER_NAV_LIMIT / 2, web.length - BROWSER_NAV_LIMIT));
    return { nav: { entries: web.slice(from, from + BROWSER_NAV_LIMIT).map(({ url, title }) => ({ url, title })), index: at - from } };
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
    this.wire(tab, view, win);
    void this.enforceAwakeCap();
    return view.webContents;
  }

  /** Puts a page's view in the window and listens to it. */
  private wire(tab: TabRecord, view: WebContentsView, win: BrowserWindow): void {
    // White like any browser: many pages set no background and count on it.
    view.setBackgroundColor("#ffffff");
    tab.view = view;
    tab.dead = false;
    tab.asleep = false;
    const contents = view.webContents;
    /** An event from a page this tab no longer holds (closed, asleep, replaced). */
    const stale = () => tab.dead || tab.view !== view;
    const browserSession = (contents as { session?: GuardableSession }).session;
    if (browserSession) {
      guardSession(browserSession, () => false);
      guardSessionRequests(browserSession, (url, request) => {
        if (request?.webContentsId !== undefined && request.uploadBytes > UPLOAD_BYTES) {
          const sender = this.tabs.find((item) => contentsOf(item)?.id === request.webContentsId);
          if (sender) sender.lastUpload = Date.now();
        }
        return this.subresourceBlocked(url);
      });
      const agent = (browserSession as Partial<Session>).getUserAgent?.();
      if (agent) (browserSession as Partial<Session>).setUserAgent?.(plainUserAgent(agent));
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
    if (contents.getUserAgent) contents.setUserAgent?.(plainUserAgent(contents.getUserAgent()));

    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (isAppLink(url)) {
        this.ask(tab, { kind: "external", url });
        return { action: "deny" };
      }
      // A page that opens an empty window fills it in itself: sign-in pop-ups often start that way.
      const blank = !url || url === "about:blank";
      if (!blank && !isBrowserUrl(url)) return { action: "deny" };
      const verdict = blank ? { ok: true as const } : this.checkUrl(url);
      if (!verdict.ok) {
        this.policy.onBlocked?.(url, verdict.reason);
        this.fail(tab, verdict.error);
        return { action: "deny" };
      }
      if (Date.now() - tab.lastInput > GESTURE_MS) {
        if (!blank) this.ask(tab, { kind: "popup", url });
        return { action: "deny" };
      }
      return {
        action: "allow",
        // The new page keeps its tie to this one (window.opener), which "Sign in with…" pop-ups answer through.
        createWindow: (options) => {
          const given = options as WebContentsViewConstructorOptions;
          const child = this.makeView({ webPreferences: given.webPreferences, webContents: given.webContents });
          return this.adopt(tab, child, blank ? "" : url, disposition !== "background-tab");
        },
      };
    });

    const guardNav = (event: { preventDefault(): void }, url: string) => {
      if (url === "about:blank") return;
      const verdict = this.checkUrl(url);
      if (verdict.ok) {
        tab.leaving = () => void contents.loadURL(url).catch(() => undefined);
        return;
      }
      event.preventDefault();
      if (isAppLink(url)) {
        this.ask(tab, { kind: "external", url });
        return;
      }
      this.policy.onBlocked?.(url, verdict.reason);
      // A link to a file or a script does nothing, as in any browser; the page it is on stays.
      if (verdict.reason !== "scheme") this.fail(tab, verdict.error);
    };
    contents.on("will-navigate", guardNav);
    contents.on("will-redirect", guardNav);

    contents.on("will-prevent-unload", (event) => {
      if (stale()) return;
      if (tab.leaveOk) {
        // They said to leave.
        event.preventDefault();
        return;
      }
      tab.loading = false;
      tab.url = httpUrl(contents) || tab.url;
      this.ask(tab, { kind: "unsaved", url: tab.url });
    });

    contents.on("login", (event, details, auth, answer) => {
      if (stale()) return;
      event.preventDefault();
      tab.signIn?.();
      const again = tab.notice?.kind === "sign-in" || (details as { firstAuthAttempt?: boolean }).firstAuthAttempt === false;
      tab.signIn = answer;
      this.ask(tab, { kind: "sign-in", url: details.url, realm: auth.realm || auth.host, again });
    });

    contents.on("input-event", (_event, input) => {
      if (/down|tap/i.test(input.type)) tab.lastInput = Date.now();
    });
    contents.on("update-target-url", (_event, url) => {
      tab.hoverUrl = url;
    });
    this.policy.attachDictation?.(contents, () => tab.hoverUrl);
    contents.on("context-menu", (_event, spot) => {
      if (stale()) return;
      const at = view.getBounds?.() ?? { x: 0, y: 0 };
      this.policy.onContextMenu?.(contents, spot, { x: Math.round(at.x + spot.x), y: Math.round(at.y + spot.y) });
    });
    contents.on("dom-ready", () => {
      if (!stale()) void contents.executeJavaScriptInIsolatedWorld?.(1000, [{ code: MOUSE_BUTTONS_SCRIPT }]).catch(() => undefined);
    });

    contents.on("audio-state-changed", (event) => {
      if (stale() || tab.audible === event.audible) return;
      tab.audible = event.audible;
      this.publish();
    });
    const onPlaying = (playing: boolean) => () => {
      if (stale() || tab.playing === playing) return;
      tab.playing = playing;
      this.publish();
    };
    contents.on("media-started-playing", onPlaying(true));
    contents.on("media-paused", onPlaying(false));

    contents.on("did-start-loading", () => {
      if (stale()) return;
      tab.loadingEpoch = tab.epoch;
      tab.loading = true;
      tab.error = null;
      this.publish();
    });

    contents.on("did-stop-loading", () => {
      if (stale()) return;
      tab.loading = false;
      this.syncTabFromContents(tab);
      // Chromium names a page's icons once, not again on a reload: one that couldn't be had the
      // first time (a sign-in stood before it) is asked for again here.
      if (!tab.favicon && tab.url && !tab.error) this.readIcon(tab, contents, tab.iconUrls ?? []);
      this.publish();
    });

    contents.on("did-navigate", () => {
      if (stale()) return;
      const from = tab.url;
      const url = httpUrl(contents);
      tab.leaveOk = false;
      tab.leaving = null;
      tab.playing = false;
      tab.hoverUrl = "";
      if (tab.notice) this.dropNotice(tab);
      this.syncTabFromContents(tab);
      // The icon known for this page or its site, until the page names its own. Never the last site's.
      if (siteOf(from) !== siteOf(url)) tab.iconUrls = null;
      const known = this.iconBook().get(url);
      if (known || siteOf(this.iconSite.get(tab) ?? "") !== siteOf(url)) tab.favicon = known;
      this.iconSite.set(tab, url);
      this.applyZoom(tab);
      this.publish();
    });

    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (stale() || !isMainFrame) return;
      this.syncTabFromContents(tab);
      this.publish();
    });

    contents.on("page-title-updated", (_event, title) => {
      if (stale()) return;
      tab.title = title || tab.title;
      if (tab.url && !this.policy.ephemeral?.()) {
        const scrub = this.policy.scrubSecrets?.() ? scrubSecrets : (text: string) => text;
        this.history = retitleHistory(this.history, scrub(tab.url), scrub(tab.title));
      }
      this.scheduleSave();
      this.publish();
    });

    contents.on("page-favicon-updated", (_event, favicons) => {
      if (stale()) return;
      tab.iconUrls = Array.isArray(favicons) ? favicons : [];
      this.readIcon(tab, contents, tab.iconUrls);
    });

    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (stale() || !isMainFrame || code === -3) return;
      if (tab.epoch === 0 || tab.loadingEpoch !== tab.epoch) return;
      tab.loading = false;
      tab.error = `${description || "Could not load"} (${url})`;
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
      this.syncVisibility();
      this.publish();
    });

    contents.on("found-in-page", (_event, result) => {
      if (stale() || tab.id !== this.activeTabId) return;
      if (this.findRequestId && result.requestId !== this.findRequestId) return;
      this.findState = {
        ...this.findState,
        activeMatch: result.activeMatchOrdinal,
        matches: result.matches,
      };
      this.publish();
    });

    contents.on("render-process-gone", () => {
      if (stale()) return;
      tab.loading = false;
      tab.audible = false;
      tab.playing = false;
      tab.error = "The page crashed. Reload to try again.";
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
      this.syncVisibility();
      this.publish();
    });

    contents.on("devtools-opened", () => {
      if (stale()) return;
      tab.devToolsOpen = true;
      this.publish();
    });

    contents.on("devtools-closed", () => {
      if (stale()) return;
      tab.devToolsOpen = false;
      this.publish();
    });

    contents.on("enter-html-full-screen", () => {
      if (stale()) return;
      this.enterFullscreen(tab);
    });

    contents.on("leave-html-full-screen", () => {
      if (this.fullscreenTabId !== tab.id) return;
      this.leaveFullscreen(tab);
    });

    contents.on("before-input-event", (event, input) => {
      if (stale() || input.type !== "keyDown" || event.defaultPrevented) return;
      this.handleKeyInput(event, input);
    });

    contents.once("destroyed", () => {
      if (stale()) return;
      // A pop-up that closed itself (a sign-in that is done) goes, back to the page that opened it.
      if (tab.openerId && this.tabs.some((item) => item.id === tab.openerId)) {
        this.closeTab(tab.id);
        return;
      }
      tab.dead = true;
      tab.view = null;
      tab.loading = false;
      tab.canGoBack = false;
      tab.canGoForward = false;
      tab.devToolsOpen = false;
      tab.audible = false;
      tab.playing = false;
      tab.error = "The page closed. Reload to open it again.";
      if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
      this.publish();
    });

    // Beneath the notifications drawn over a page (over-page.ts).
    win.contentView.addChildView(view, 0);
    view.setVisible(false);
    this.watchForSleep();
  }

  /** A page opened by another page becomes the tab next to it. */
  private adopt(opener: TabRecord, view: WebContentsView, url: string, activate: boolean): WebContents {
    const tab = this.makeEmptyTab({ url });
    tab.openerId = opener.id;
    tab.adopted = true;
    // Its load is already under way, started by the page.
    tab.epoch = 1;
    tab.loadingEpoch = 1;
    tab.loading = true;
    this.insertBeside(opener, tab);
    const win = this.window();
    if (win) this.wire(tab, view, win);
    if (activate) this.bringForward(tab);
    this.scheduleSave();
    this.syncVisibility();
    this.publish();
    return view.webContents;
  }

  /** After the tab it came from and the ones opened from there before it. */
  private insertBeside(opener: TabRecord, tab: TabRecord): void {
    let at = this.tabs.indexOf(opener) + 1;
    while (this.tabs[at]?.openerId === opener.id) at += 1;
    this.tabs.splice(Math.max(at, this.tabs.filter((item) => item.pinned).length), 0, tab);
  }

  private bringForward(tab: TabRecord): void {
    if (this.fullscreenTabId && this.fullscreenTabId !== tab.id) this.exitFullscreen(true);
    if (this.findState.active) {
      this.stopFindOnTabs();
      this.findState = { ...EMPTY_FIND };
      this.policy.onUiAction?.("close-find");
    }
    const was = this.activeTab();
    if (was) was.lastActive = Date.now();
    this.activeTabId = tab.id;
    tab.lastActive = Date.now();
  }

  private fail(tab: TabRecord, error: string): void {
    tab.error = error;
    tab.loading = false;
    this.syncVisibility();
    this.publish();
  }

  // ---------------------------------------------------------------- what a page asks

  private ask(tab: TabRecord, notice: BrowserNotice): void {
    tab.notice = notice;
    this.publish();
  }

  private dropNotice(tab: TabRecord): void {
    tab.notice = null;
    // A sign-in left unanswered is refused, so the server's own "no" page comes up.
    tab.signIn?.();
    tab.signIn = null;
  }

  private answerNotice(tab: TabRecord, yes: boolean): void {
    const { notice, leaving } = tab;
    if (!notice) return;
    this.dropNotice(tab);
    if (yes && notice.kind === "popup") this.openBeside(tab, notice.url, true);
    else if (yes && notice.kind === "external") void (this.policy.openExternal ?? ((url: string) => shell.openExternal(url)))(notice.url).catch(() => undefined);
    else if (yes && notice.kind === "unsaved") {
      tab.leaveOk = true;
      leaving?.();
    }
    this.publish();
  }

  signIn(tabId: string, username: string, password: string): BrowserState {
    const tab = this.findTab(tabId);
    if (tab?.signIn && tab.notice?.kind === "sign-in") {
      const answer = tab.signIn;
      tab.signIn = null;
      tab.notice = null;
      answer(username, password);
      this.publish();
    }
    return this.snapshot();
  }

  // ---------------------------------------------------------------- icons and zoom

  /** Which page each tab's icon was read for. */
  private readonly iconSite = new WeakMap<TabRecord, string>();

  private readIcon(tab: TabRecord, contents: WebContents, named: readonly string[]): void {
    const page = httpUrl(contents) || tab.url;
    const key = `${siteOf(page)} ${named.join(" ")}`;
    // Pages name their icons again and again (a counter in the title does it).
    if (tab.iconRead?.key === key && (tab.iconRead.busy || tab.favicon)) return;
    const read = { key, busy: true };
    tab.iconRead = read;
    const run = ++tab.iconRun;
    const current = () => !tab.dead && tab.iconRun === run && contentsOf(tab) === contents;
    void (async () => {
      for (const url of rankIcons(named, page)) {
        if (!/^data:/i.test(url) && this.subresourceBlocked(url)) continue;
        const icon = await readFavicon(contents.session, url, page, shrinkIcon);
        // The tab may have closed, or moved on to another site, while this one was read.
        if (!current() || siteOf(httpUrl(contents)) !== siteOf(page)) return;
        if (!icon) continue;
        this.iconBook().set(page, icon);
        this.iconSite.set(tab, page);
        if (tab.favicon !== icon) {
          tab.favicon = icon;
          this.scheduleSave();
          this.publish();
        }
        return;
      }
    })().finally(() => {
      read.busy = false;
    });
  }

  listIcons(): Record<string, string> {
    return this.iconBook().all();
  }

  /** Chromium keeps zoom by site within a run; this keeps it past one, and the number shown right. */
  private applyZoom(tab: TabRecord): void {
    tab.zoom = this.zoomFor(tab.url);
    contentsOf(tab)?.setZoomFactor?.(tab.zoom);
  }

  // ---------------------------------------------------------------- sleep

  private watchForSleep(): void {
    if (this.sleepTimer) return;
    this.sleepTimer = setInterval(() => void this.sleepIdle(), SLEEP_CHECK_MS);
    this.sleepTimer.unref?.();
  }

  /** Puts tabs left alone past the chosen sleep timeout to sleep, and enforces the awake-tab budget. */
  async sleepIdle(now = Date.now()): Promise<void> {
    if (!this.prefs.sleepTabs) return;
    const afterMs = this.sleepAfterMs();
    for (const tab of [...this.tabs]) {
      if (now - tab.lastActive < afterMs || now - tab.lastUpload < afterMs / 4) continue;
      await this.sleep(tab);
    }
    await this.enforceAwakeCap(now);
  }

  /** Keeps awake background tabs within the configured cap by sleeping the oldest eligible ones first. */
  async enforceAwakeCap(now = Date.now()): Promise<void> {
    if (!this.prefs.sleepTabs || this.enforcingCap) return;
    const cap = this.maxAwakeBackground();
    const awakeBg = this.tabs
      .filter((tab) => tab.id !== this.activeTabId && !tab.dead && Boolean(contentsOf(tab)))
      .sort((a, b) => a.lastActive - b.lastActive);
    if (awakeBg.length <= cap) return;
    this.enforcingCap = true;
    try {
      let excess = awakeBg.length - cap;
      const uploadGuard = Math.min(this.sleepAfterMs() / 4, 10 * 60_000);
      for (const tab of awakeBg) {
        if (excess <= 0) break;
        if (now - tab.lastUpload < uploadGuard) continue;
        if (await this.sleep(tab)) excess -= 1;
      }
    } finally {
      this.enforcingCap = false;
    }
  }

  /** Immediately puts every eligible background tab to sleep (manual click or Viby command). */
  async sleepAllIdle(now = Date.now()): Promise<number> {
    let slept = 0;
    const uploadGuard = 5 * 60_000;
    for (const tab of [...this.tabs]) {
      if (now - tab.lastUpload < uploadGuard) continue;
      if (await this.sleep(tab)) slept += 1;
    }
    return slept;
  }

  /** Awake vs. sleeping tab counts and approximate Chromium renderer working set in MiB. */
  memorySummary(): BrowserMemorySummary {
    let awakeTabs = 0;
    let sleepingTabs = 0;
    const pids = new Set<number>();
    for (const tab of this.tabs) {
      if (tab.asleep) sleepingTabs += 1;
      const contents = contentsOf(tab);
      if (!contents || tab.dead) continue;
      awakeTabs += 1;
      try {
        const pid = (contents as { getOSProcessId?: () => number }).getOSProcessId?.();
        if (typeof pid === "number" && pid > 0) pids.add(pid);
      } catch {
        /* ignore mock or torn-down contents */
      }
    }
    let approxMb: number | null = null;
    if (pids.size > 0) {
      try {
        const metrics = this.policy.memoryMetrics?.() ?? (typeof app?.getAppMetrics === "function" ? app.getAppMetrics() : []);
        let totalKb = 0;
        let matched = false;
        for (const metric of metrics) {
          if (!pids.has(metric.pid)) continue;
          const kb = metric.memory?.workingSetSize;
          if (typeof kb === "number" && Number.isFinite(kb) && kb > 0) {
            totalKb += kb;
            matched = true;
          }
        }
        if (matched) approxMb = Math.max(1, Math.round(totalKb / 1024));
      } catch {
        approxMb = null;
      }
    }
    return { awakeTabs, sleepingTabs, approxMb };
  }

  private async sleep(tab: TabRecord): Promise<boolean> {
    const contents = contentsOf(tab);
    const busy = () =>
      tab.id === this.activeTabId || tab.pinned || tab.loading || tab.audible || tab.playing || tab.devToolsOpen || Boolean(tab.notice) || Boolean(tab.error) || this.tabs.some((item) => item.openerId === tab.id && item.adopted && contentsOf(item));
    if (!contents || !tab.url || busy()) return false;
    const typed = await contents.executeJavaScript(TYPED_SCRIPT).catch(() => true);
    if (typed || busy() || contentsOf(tab) !== contents || tab.dead) return false;
    tab.nav = this.navOf(tab);
    this.letGo(tab);
    tab.asleep = true;
    tab.canGoBack = Boolean(tab.nav && tab.nav.index > 0);
    tab.canGoForward = Boolean(tab.nav && tab.nav.index >= 0 && tab.nav.index < tab.nav.entries.length - 1);
    this.publish();
    return true;
  }


  private handleKeyInput(
    event: { preventDefault(): void },
    input: { key: string; control?: boolean; shift?: boolean; alt?: boolean; meta?: boolean },
  ): void {
    const bare = input.key.toLowerCase() === "escape" && !input.control && !input.meta && !input.alt && !input.shift;
    if (bare && this.fullscreenTabId && this.fullscreenTabId === this.activeTabId) {
      event.preventDefault();
      this.exitFullscreen();
      return;
    }
    if (bare && this.findState.active) {
      event.preventDefault();
      this.findStop();
      this.policy.onUiAction?.("close-find");
      return;
    }
    const press = browserKey(input);
    if (!press) return;
    event.preventDefault();
    const stays = press.do === "bookmark" || (press.do === "command" && /^(?:zoom|reload|hard-reload|back|forward|devtools)/.test(press.command));
    if (this.fullscreenTabId && !stays) this.exitFullscreen(true);
    if (press.do === "command") {
      this.command(press.command);
      if (press.command === "new-tab" || press.command === "close-tab" || press.command === "reopen-tab") this.focusActive();
    } else if (press.do === "ui") this.policy.onUiAction?.(press.action);
    else if (press.do === "bookmark") this.toggleBookmark();
    else if (press.do === "cycle") this.cycleTab(press.by);
    else if (press.do === "tab") {
      const tab = press.place === 9 ? this.tabs.at(-1) : this.tabs[press.place - 1];
      if (tab) this.activateTab(tab.id);
      this.focusActive();
    } else if (typeof press.action === "object") this.policy.onUiAction?.(`view-${press.action.view}` as BrowserUiAction);
    else this.policy.onAppShortcut?.(press.action);
  }

  /** The keys go to the page in front, or to the address bar of an empty tab. */
  private focusActive(): void {
    if (this.activeTab()?.url) this.focusPage();
    else this.policy.onUiAction?.("focus-url");
  }

  focusPage(): void {
    this.activeWebContents()?.focus?.();
  }

  private cycleTab(delta: 1 | -1): void {
    if (this.tabs.length <= 1) return;
    const idx = this.tabs.findIndex((t) => t.id === this.activeTabId);
    const next = (idx + delta + this.tabs.length) % this.tabs.length;
    this.activateTab(this.tabs[next].id);
    this.focusActive();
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
      record.state = state === "interrupted" ? "interrupted" : "progressing";
      record.paused = typeof item.isPaused === "function" && item.isPaused();
      this.scheduleDownloadPublish();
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

  private syncTabFromContents(tab: TabRecord): void {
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
      tab.url = url;
      tab.committed = true;
      if (tab.recorded !== url && !this.policy.ephemeral?.()) {
        tab.recorded = url;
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
      const shouldShow = this.shown && bigEnough && active?.id === tab.id && (Boolean(tab.url) || tab.adopted) && !tab.error;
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
    // The page and its back and forward as they were, when it is this page that comes back.
    const nav = tab.nav?.entries[tab.nav.index]?.url === url ? tab.nav : null;
    tab.nav = null;
    // Coming back is not another visit; going there again is.
    tab.recorded = nav ? url : null;
    if (tab.notice) this.dropNotice(tab);
    tab.epoch += 1;
    const epoch = tab.epoch;
    tab.url = url;
    tab.error = null;
    tab.committed = false;
    tab.loading = true;
    tab.leaving = () => this.loadIntoTab(tab, url);
    tab.favicon = this.iconBook().get(url) ?? (siteOf(this.iconSite.get(tab) ?? "") === siteOf(url) ? tab.favicon : null);
    this.iconSite.set(tab, url);
    this.scheduleSave();
    this.syncVisibility();
    this.publish();
    const restore = nav && typeof contents.navigationHistory.restore === "function" ? contents.navigationHistory.restore({ entries: nav.entries as Electron.NavigationEntry[], index: nav.index }) : contents.loadURL(url);
    restore.catch((error: unknown) => {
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
    this.iconBook();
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
    if (!tab || tab.dead || (!tab.url && !tab.adopted) || tab.error) return null;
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
    const url = rawUrl.trim() ? normalizeBrowserInput(rawUrl, this.engine()) : "";
    const tab = this.makeEmptyTab();
    this.tabs.push(tab);
    if (activate || !this.activeTabId) this.bringForward(tab);
    if (url && !activate && !this.shown) {
      // Opened behind another view: it loads when it is first looked at.
      tab.url = url;
      tab.title = shortTitle(url);
      tab.favicon = this.iconBook().get(url);
      this.scheduleSave();
      this.publish();
    } else if (url) {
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
    const url = normalizeBrowserInput(rawUrl, this.engine());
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
    if (target.id !== this.activeTabId) this.bringForward(target);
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
    if (removed.url) {
      const { url, title, pinned, muted, favicon } = removed;
      this.closed = [...this.closed, { tab: { url, title, pinned, muted, favicon, nav: this.navOf(removed) }, index: idx, closedAt: new Date().toISOString() }].slice(-CLOSED_KEPT);
    }
    this.destroyTab(removed);
    if (!this.tabs.length) {
      const fresh = this.makeEmptyTab();
      this.tabs.push(fresh);
      this.activeTabId = fresh.id;
    } else if (this.activeTabId === removed.id) {
      const next = this.tabs.find((t) => t.id === removed.openerId) ?? this.tabs[Math.min(idx, this.tabs.length - 1)];
      this.bringForward(next);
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

  /** The tab closed last (or at `indexFromLatest`, 0 = most recent) comes back where it was, with its back and forward. */
  reopenClosed(indexFromLatest = 0): BrowserState {
    if (!Number.isInteger(indexFromLatest) || indexFromLatest < 0 || indexFromLatest >= this.closed.length) return this.snapshot(false);
    const pos = this.closed.length - 1 - indexFromLatest;
    const [picked] = this.closed.splice(pos, 1);
    if (!picked) return this.snapshot(false);
    const tab = this.makeEmptyTab(picked.tab);
    tab.muted = picked.tab.muted;
    tab.nav = picked.tab.nav;
    tab.favicon ??= picked.tab.favicon;
    this.tabs.splice(Math.min(picked.index, this.tabs.length), 0, tab);
    this.sortPinned();
    return this.activateTab(tab.id);
  }

  private reopenTab(): void {
    this.reopenClosed(0);
  }

  /** Opens a page in the tab next to `opener`. */
  private openBeside(opener: TabRecord, url: string, activate: boolean): void {
    const tab = this.makeEmptyTab({ url, title: shortTitle(url) });
    tab.openerId = opener.id;
    this.insertBeside(opener, tab);
    if (activate) this.bringForward(tab);
    this.loadIntoTab(tab, url);
  }

  /** A link picked from a page's menu: next to that page. */
  openFrom(contents: WebContents, url: string, background: boolean): void {
    const opener = this.tabs.find((tab) => contentsOf(tab) === contents);
    if (!isBrowserUrl(url)) return;
    if (opener) this.openBeside(opener, url, !background);
    else this.newTab(url, !background);
  }

  private sortPinned(): void {
    this.tabs.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  }

  moveTab(tabId: string, index: number): BrowserState {
    const from = this.tabs.findIndex((tab) => tab.id === tabId);
    if (from < 0 || !Number.isInteger(index)) return this.snapshot();
    const [tab] = this.tabs.splice(from, 1);
    this.tabs.splice(Math.max(0, Math.min(index, this.tabs.length)), 0, tab);
    this.sortPinned();
    this.scheduleSave();
    this.publish();
    return this.snapshot();
  }

  savePrefs(patch: Partial<BrowserPrefs>): BrowserState {
    this.prefs = browserPrefs({ ...this.prefs, ...patch });
    this.scheduleSave();
    this.publish();
    if (this.prefs.sleepTabs) void this.enforceAwakeCap();
    return this.snapshot(false);
  }

  suggest(typed: string): BrowserSuggestions {
    return this.historyIndex.suggest(typed, { tabs: this.tabs, activeTabId: this.activeTabId, bookmarks: this.bookmarks, history: this.history, engine: this.engine() });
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
      tab.error = null;
      tab.loading = false;
      tab.nav = null;
      tab.epoch += 1;
      contentsOf(tab)?.loadURL("about:blank").catch(() => undefined);
      this.syncVisibility();
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    const target = normalizeBrowserInput(trimmed, this.engine());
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
    if (command === "reopen-tab") {
      this.reopenTab();
      return this.snapshot(false);
    }
    if (command === "sleep-idle-tabs") {
      void this.sleepAllIdle();
      return this.snapshot(false);
    }
    if (command === "toggle-bookmarks-bar") {
      return this.savePrefs({ bookmarksBar: !this.prefs.bookmarksBar });
    }
    const tab = this.findTab(tabId);
    if (!tab) return this.snapshot();
    if (command === "duplicate-tab") {
      const copy = this.makeEmptyTab({ url: tab.url, title: tab.title });
      copy.nav = this.navOf(tab);
      this.tabs.splice(this.tabs.indexOf(tab) + 1, 0, copy);
      this.sortPinned();
      this.bringForward(copy);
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
      this.sortPinned();
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    if (command === "move-left" || command === "move-right") {
      return this.moveTab(tab.id, this.tabs.indexOf(tab) + (command === "move-left" ? -1 : 1));
    }
    if (command === "close-others" || command === "close-right") {
      const from = this.tabs.indexOf(tab);
      if (this.activeTabId !== tab.id) this.activateTab(tab.id);
      for (const item of this.tabs.filter((other, at) => other !== tab && !other.pinned && (command === "close-others" || at > from))) this.closeTab(item.id);
      return this.snapshot();
    }
    if (command === "notice-allow" || command === "notice-dismiss") {
      this.answerNotice(tab, command === "notice-allow");
      return this.snapshot();
    }
    if (command === "play-pause" || command === "picture-in-picture") {
      void this.runMedia(tab, command);
      return this.snapshot();
    }
    if (command === "sleep-tab") {
      void this.sleep(tab);
      return this.snapshot();
    }
    if (command === "toggle-mute") {
      tab.muted = !tab.muted;
      contentsOf(tab)?.setAudioMuted?.(tab.muted);
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    if (command === "zoom-in" || command === "zoom-out" || command === "zoom-reset") {
      const action = command === "zoom-in" ? "in" : command === "zoom-out" ? "out" : "reset";
      const zoom = nextZoom(tab.zoom, action);
      const host = tab.url ? urlHost(tab.url) : "";
      if (host && zoom !== 1) this.zooms[host] = zoom;
      else delete this.zooms[host];
      for (const item of this.tabs) if (item === tab || (host && item.url && urlHost(item.url) === host)) this.applyZoom(item);
      if (!host) tab.zoom = zoom;
      this.scheduleSave();
      this.publish();
      return this.snapshot();
    }
    const contents = contentsOf(tab);
    if (command === "reload" || command === "hard-reload") {
      if (tab.url) {
        if (!contents || tab.dead || tab.error) this.loadIntoTab(tab, tab.url);
        else {
          tab.error = null;
          tab.leaving = () => this.command(command, tab.id);
          if (command === "hard-reload") {
            tab.iconRead = null;
            contents.reloadIgnoringCache();
          }
          else contents.reload();
        }
      }
      return this.snapshot();
    }
    if (!contents) return this.snapshot();
    if (command === "back" || command === "forward") tab.leaving = () => this.command(command, tab.id);
    if (command === "print") contents.print({}, () => undefined);
    else if (command === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (command === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (command === "stop") contents.stop();
    else if (command === "devtools") {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      else contents.openDevTools({ mode: "detach" });
    }
    return this.snapshot();
  }

  /** A command said to Viby: "pause the music" means the tab you hear, whichever is in front. */
  commandFromViby(command: BrowserCommand): BrowserState {
    const heard = /^(?:play-pause|picture-in-picture|toggle-mute)$/.test(command) ? this.tabs.find((tab) => tab.audible) : undefined;
    return this.command(command, heard?.id);
  }

  /** Acts on the page's main video or song, in whichever frame it is (players are often embedded). */
  private async runMedia(tab: TabRecord, action: "play-pause" | "picture-in-picture"): Promise<void> {
    const contents = contentsOf(tab);
    if (!contents) return;
    const code = mediaScript(action);
    for (const frame of contents.mainFrame?.framesInSubtree ?? [contents]) {
      if (await frame.executeJavaScript(code, true).catch(() => false)) return;
    }
  }

  /** VibeForge was locked: nothing of a page stays on screen, a floating video included. */
  coverUp(): void {
    this.hide();
    for (const tab of this.tabs) {
      for (const frame of contentsOf(tab)?.mainFrame?.framesInSubtree ?? []) {
        void frame.executeJavaScript("document.pictureInPictureElement && document.exitPictureInPicture()").catch(() => undefined);
      }
    }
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
    return this.snapshot(false);
  }

  updateBookmark(id: string, patch: { title?: string }): BrowserState {
    this.bookmarks = updateBookmark(this.bookmarks, id, patch);
    this.flushSave();
    this.publish();
    return this.snapshot(false);
  }

  moveBookmark(id: string, index: number): BrowserState {
    this.bookmarks = moveBookmark(this.bookmarks, id, index);
    this.flushSave();
    this.publish();
    return this.snapshot(false);
  }

  listHistory(query = ""): BrowserHistoryEntry[] {
    return this.historyIndex.filter(this.history, query, 120);
  }

  removeHistory(id: string): BrowserState {
    this.history = this.history.filter((item) => item.id !== id);
    this.forgetIcons();
    this.flushSave();
    this.publish();
    return this.snapshot();
  }

  /** What was removed from history doesn't stay behind as an icon. */
  private forgetIcons(): void {
    const book = this.iconBook();
    book.keep([...this.tabs, ...this.bookmarks, ...this.history].map((item) => item.url));
    book.rev += 1;
  }

  clearHistory(): BrowserState {
    this.history = [];
    this.closed = [];
    this.forgetIcons();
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

  /** Pauses a download, or goes on with a paused one. */
  pauseDownload(id: string): BrowserState {
    const item = this.activeDownloadItems.get(id);
    const row = this.downloads.find((d) => d.id === id);
    if (item && row) {
      if (item.isPaused()) item.resume();
      else item.pause();
      row.paused = item.isPaused();
      this.publish();
    }
    return this.snapshot();
  }

  /** Starts a download that was cancelled or cut off again, asking where to save it as at first. */
  retryDownload(id: string): BrowserState {
    const row = this.downloads.find((d) => d.id === id);
    if (row && row.state !== "progressing" && row.state !== "completed" && isBrowserUrl(row.url)) {
      this.downloads = this.downloads.filter((d) => d !== row);
      const contents = this.tabs.map(contentsOf).find(Boolean) ?? null;
      if (contents) contents.downloadURL(row.url);
      else session.fromPartition("persist:browser").downloadURL(row.url);
      this.publish();
    }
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
    this.closed = [];
    this.zooms = {};
    const nextRev = (this.icons?.rev ?? this.iconsSaved) + 1;
    this.icons = new IconBook({});
    this.icons.rev = nextRev;
    this.iconsSaved = nextRev;
    this.downloads = [];
    this.findState = { ...EMPTY_FIND };
    this.store.clearSession(this.bookmarks, this.prefs);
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

  /**
   * On the way out: a sign-in that lasts "until the browser closes" is given two more weeks, as tabs
   * come back after a restart too. The cookies stay in the browser's own jar; nothing is copied out.
   */
  async keepSignIns(now = Date.now()): Promise<void> {
    if (!this.prefs.keepSignedIn || this.policy.ephemeral?.()) return;
    const jar = this.policy.cookies?.() ?? session.fromPartition("persist:browser").cookies;
    const ending = (await jar.get({})).filter((cookie: Cookie) => cookie.session && cookie.domain);
    await Promise.allSettled(
      ending.map(({ name, value, domain = "", hostOnly, path: at = "/", secure, httpOnly, sameSite }) =>
        jar.set({
          url: `${secure ? "https" : "http"}://${domain.replace(/^\./, "")}${at}`,
          name,
          value,
          ...(hostOnly ? {} : { domain }),
          path: at,
          secure,
          httpOnly,
          sameSite,
          expirationDate: Math.floor(now / 1000) + KEEP_SIGNED_IN_S,
        }),
      ),
    );
    await jar.flushStore();
  }

  private destroyTab(tab: TabRecord): void {
    if (this.fullscreenTabId === tab.id) this.leaveFullscreen(tab);
    tab.dead = true;
    this.letGo(tab);
  }

  /** Closes a tab's page and gives its memory back; the tab itself can stay. */
  private letGo(tab: TabRecord): void {
    tab.signIn?.();
    tab.signIn = null;
    tab.audible = false;
    tab.playing = false;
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
    if (this.sleepTimer) clearInterval(this.sleepTimer);
    this.sleepTimer = null;
    if (this.downloadPublishTimer) clearTimeout(this.downloadPublishTimer);
    this.downloadPublishTimer = null;
    if (this.fullscreenTabId) this.leaveFullscreen();
    this.flushSave();
    for (const item of this.activeDownloadItems.values()) item.cancel?.();
    this.activeDownloadItems.clear();
    for (const tab of this.tabs) {
      try {
        // The window can come back from the tray: its tabs then load as they were.
        tab.nav = this.navOf(tab);
        this.destroyTab(tab);
      } catch {
        tab.view = null;
      }
    }
    this.shown = false;
  }
}
