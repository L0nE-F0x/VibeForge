import { session, WebContentsView, type BrowserWindow, type WebContents, type WebContentsViewConstructorOptions } from "electron";
import type { DockBounds, DockLogEntry, DockState, DockViewport } from "../src/shared/api.js";
import { plainUserAgent } from "../src/shared/browser.js";
import type { PageSpot } from "./page-menu.js";
import { isDockUrl, isLocalDockUrl } from "../src/shared/dock-url.js";
import { scrubSecrets } from "../src/shared/secret-scrub.js";
import { SECURITY_ERRORS } from "../src/shared/security.js";
import { guardSession, guardSessionRequests, guardWebContents, isLocalDockSubresource, type GuardableSession } from "./guards.js";

export interface DockPolicy {
  /** Restrict Browser Dock navigations and subresources to localhost/loopback only. */
  localhostOnly?: () => boolean;
  /** Called whenever a non-localhost URL is blocked by policy. */
  onBlocked?: (url: string) => void;
  /** Optional stand-in for clearing `persist:dock` storage/cache in tests. */
  clearSessionData?: () => Promise<void>;
  /** Shows the right-click menu for a spot on a page. */
  onContextMenu?: (contents: WebContents, spot: PageSpot, at: { x: number; y: number }) => void;
  /** Lets dictation be started and heard on the page itself; `hovered` is the link under the pointer. */
  attachDictation?: (contents: WebContents, hovered: () => string) => void;
}

/** Sessions already armed with a `will-download` blocker so one session never gets duplicate listeners. */
const downloadGuarded = new WeakSet<object>();
const httpLogWatchers = new WeakMap<object, Map<number, (entry: DockLogEntry) => void>>();

const MAX_DOCK_LOGS = 30;
const MIN_DOCK_ZOOM = 0.5;
const MAX_DOCK_ZOOM = 2.0;

/** Wait before writing an in-page move, so a run of them stores the last address. */
const SAVE_MS = 400;

interface Slot {
  view: WebContentsView;
  /** Last http(s) address the page reached, or the one just asked for. */
  current: string;
  /**
   * Last address the panel asked to show. A redirect does not change it, so a later show of that
   * same address (a resize, while the saved URL catches up) does not reload the pre-redirect page.
   */
  lastShow: string;
  error: string | null;
  /** Bumped on every load we start. Events from an older load are ignored. */
  epoch: number;
  /** The epoch whose `did-start-loading` has been seen. */
  loadingEpoch: number;
  /** False until the load we asked for commits. Until then getURL() can still be the previous page. */
  committed: boolean;
  dead: boolean;
  /** The address was cleared. Later moves in the hidden page must not write it back. */
  quiet: boolean;
  /** Scrubbed console warn/error and HTTP >= 400 ring buffer for dev-loop handoff to CLIs. */
  logs: DockLogEntry[];
  viewport: DockViewport;
  zoom: number;
  find: { active: number; total: number } | null;
  stopHttpLogs?: () => void;
  logTimer?: ReturnType<typeof setTimeout>;
}

/**
 * A slot's page, or null once it is gone. Electron 45 leaves `view.webContents` undefined after the
 * page is destroyed (a page that closes itself, a crash that took it), not a destroyed object, so
 * every use goes through here rather than calling `isDestroyed()` on what may not be there.
 */
function contentsOf(slot: Slot): WebContents | null {
  const contents = slot.view.webContents as WebContents | undefined;
  if (!contents) return null;
  try {
    return contents.isDestroyed() ? null : contents;
  } catch {
    return null;
  }
}

function httpUrl(contents: WebContents): string {
  if (contents.isDestroyed()) return "";
  try {
    const url = contents.getURL();
    return isDockUrl(url) ? url : "";
  } catch {
    return "";
  }
}

/** The browser dock: one sandboxed page per workspace, laid over a placeholder the renderer positions. */
export class Dock {
  private readonly slots = new Map<string, Slot>();
  private readonly saves = new Map<string, { url: string; timer: ReturnType<typeof setTimeout> }>();
  /** The workspace the panel is showing, even while its page is hidden behind a card or a menu. */
  private activeId: string | null = null;
  /** The last show, so Try again can bring back a page that closed itself. */
  private lastShow: { bounds: DockBounds; url: string; workspaceId: string } | null = null;

  constructor(
    private readonly window: () => BrowserWindow | null,
    private readonly emit: (state: DockState) => void,
    /** Stores the address for the workspace that owns the view. */
    private readonly onAddress: (workspaceId: string, url: string) => void,
    /** Makes a page's view; tests hand in their own. */
    private readonly makeView: (options: WebContentsViewConstructorOptions) => WebContentsView = (options) => new WebContentsView(options),
    /** Optional security policy hooks (localhost-only, ephemeral data clear, audit callback). */
    private readonly policy?: DockPolicy,
  ) {}

  private urlAllowed(url: string): boolean {
    if (!isDockUrl(url)) return false;
    if (this.policy?.localhostOnly?.()) return isLocalDockUrl(url);
    return true;
  }

  /** Re-checks every open dock slot against the current security policy (e.g. Strict Offline / Localhost-only toggle). */
  syncPolicy(): void {
    if (!this.policy?.localhostOnly?.()) return;
    for (const [workspaceId, slot] of this.slots) {
      if (slot.dead || slot.quiet) continue;
      const contents = contentsOf(slot);
      const current = (contents ? httpUrl(contents) : "") || slot.current;
      if (!current || isLocalDockUrl(current)) continue;
      slot.error = SECURITY_ERRORS.dockLocalOnly;
      this.policy?.onBlocked?.(current);
      try {
        contents?.stop();
        void contents?.loadURL("about:blank").catch(() => undefined);
      } catch {
        /* ignore */
      }
      this.publish(workspaceId);
    }
  }

  private ensure(workspaceId: string): Slot | null {
    const existing = this.slots.get(workspaceId);
    if (existing && !existing.dead && contentsOf(existing)) return existing;
    // A page gone without word (no "destroyed" seen): its view is no use, so start over.
    if (existing) {
      existing.dead = true;
      this.slots.delete(workspaceId);
      this.detach(existing);
    }
    const win = this.window();
    if (!win || win.isDestroyed()) return null;
    // Isolated persistent partition so previewed localhost/web pages never share cookies or storage with the main app.
    const view = this.makeView({
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, partition: "persist:dock" },
    });
    // White like any browser: many pages set no background and count on it.
    view.setBackgroundColor("#ffffff");
    const contents = view.webContents;
    const wcId = typeof (contents as { id?: unknown }).id === "number" ? (contents as { id: number }).id : -1;
    const slot: Slot = {
      view,
      current: "",
      lastShow: "",
      error: null,
      epoch: 0,
      loadingEpoch: 0,
      committed: false,
      dead: false,
      quiet: false,
      logs: [],
      viewport: "desktop",
      zoom: 1,
      find: null,
    };
    const pushLog = (entry: DockLogEntry) => {
      if (slot.dead || slot.quiet || this.activeId !== workspaceId) return;
      slot.logs = [...slot.logs.slice(-(MAX_DOCK_LOGS - 1)), entry];
      // A dev server can print hundreds of errors together. Send one snapshot per burst.
      slot.logTimer ??= setTimeout(() => {
        slot.logTimer = undefined;
        if (this.activeId === workspaceId && slot.logs.length) this.publish(workspaceId);
      }, 50);
    };
    const dockSession = (contents as {
      session?: GuardableSession & {
        on?: (event: string, listener: (e: { preventDefault(): void }) => void) => void;
        webRequest?: {
          onCompleted?: (
            filter: { urls: string[] },
            listener: (details: { webContentsId?: number; statusCode: number; method: string; url: string }) => void,
          ) => void;
        };
      };
    }).session;
    if (dockSession) {
      guardSession(dockSession, () => false);
      guardSessionRequests(dockSession, (url) => Boolean(this.policy?.localhostOnly?.() && !isLocalDockSubresource(url)));
      if (typeof dockSession.on === "function" && !downloadGuarded.has(dockSession)) {
        downloadGuarded.add(dockSession);
        dockSession.on("will-download", (event) => event.preventDefault());
      }
      if (wcId >= 0 && typeof dockSession.webRequest?.onCompleted === "function") {
        let listeners = httpLogWatchers.get(dockSession);
        if (!listeners) {
          listeners = new Map();
          httpLogWatchers.set(dockSession, listeners);
          const map = listeners;
          dockSession.webRequest.onCompleted({ urls: ["http://*/*", "https://*/*"] }, (details) => {
            if (details.statusCode < 400 || typeof details.webContentsId !== "number") return;
            const sink = map.get(details.webContentsId);
            if (!sink) return;
            const cleanUrl = scrubSecrets(details.url).slice(0, 240);
            sink({
              id: `http-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              kind: "http",
              level: details.statusCode >= 500 ? "error" : "warn",
              text: `${details.method || "GET"} ${details.statusCode} ${cleanUrl}`,
              url: cleanUrl,
              status: details.statusCode,
              at: new Date().toISOString(),
            });
          });
        }
        listeners.set(wcId, pushLog);
        // Electron may already have removed view.webContents by the time we detach.
        slot.stopHttpLogs = () => listeners.delete(wcId);
      }
    }
    guardWebContents(contents);
    if (contents.getUserAgent) contents.setUserAgent?.(plainUserAgent(contents.getUserAgent()));
    contents.on("console-message", (eventOrLevel: unknown, levelArg?: number, messageArg?: string, lineArg?: number, sourceArg?: string) => {
      if (slot.dead || slot.quiet || this.activeId !== workspaceId) return;
      // Electron 45 emits an Event object `{ level, message, lineNumber, sourceId }`, older versions positional args.
      let levelNum = typeof levelArg === "number" ? levelArg : 0;
      let message = typeof messageArg === "string" ? messageArg : "";
      let line = typeof lineArg === "number" ? lineArg : 0;
      let source = typeof sourceArg === "string" ? sourceArg : "";
      if (eventOrLevel && typeof eventOrLevel === "object" && "message" in eventOrLevel) {
        const ev = eventOrLevel as { level?: string | number; message?: string; lineNumber?: number; sourceId?: string };
        levelNum = ev.level === "error" ? 3 : ev.level === "warning" ? 2 : typeof ev.level === "number" ? ev.level : 0;
        message = typeof ev.message === "string" ? ev.message : "";
        line = typeof ev.lineNumber === "number" ? ev.lineNumber : 0;
        source = typeof ev.sourceId === "string" ? ev.sourceId : "";
      }
      if (levelNum < 2 || !message.trim()) return;
      const where = source ? ` (${scrubSecrets(source).slice(0, 120)}${line ? `:${line}` : ""})` : "";
      pushLog({
        id: `con-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "console",
        level: levelNum >= 3 ? "error" : "warn",
        text: `${scrubSecrets(message).slice(0, 400)}${where}`,
        at: new Date().toISOString(),
      });
    });
    contents.on("found-in-page", (_event, result) => {
      if (slot.dead || slot.quiet || this.activeId !== workspaceId) return;
      slot.find = result.matches > 0 ? { active: result.activeMatchOrdinal, total: result.matches } : { active: 0, total: 0 };
      this.publish(workspaceId);
    });
    contents.on("context-menu", (_event, spot) => {
      if (slot.dead || slot.quiet) return;
      const at = view.getBounds?.() ?? { x: 0, y: 0 };
      this.policy?.onContextMenu?.(contents, spot, { x: Math.round(at.x + spot.x), y: Math.round(at.y + spot.y) });
    });
    let hoverUrl = "";
    contents.on("update-target-url", (_event, url) => {
      hoverUrl = url;
    });
    this.policy?.attachDictation?.(contents, () => hoverUrl);
    contents.setWindowOpenHandler(({ url }) => {
      // A cleared page stays cleared. Otherwise a link that asks for a new window stays here.
      if (!slot.quiet && isDockUrl(url)) {
        if (this.urlAllowed(url)) this.navigate(slot, workspaceId, url, false);
        else {
          slot.error = SECURITY_ERRORS.dockLocalOnly;
          this.policy?.onBlocked?.(url);
          this.publish(workspaceId);
        }
      }
      return { action: "deny" };
    });
    contents.on("will-navigate", (event, url) => {
      // A cleared page should not wander off and write itself back. about:blank is the view's start.
      if (slot.quiet) {
        event.preventDefault();
        return;
      }
      if (url === "about:blank") return;
      if (!this.urlAllowed(url)) {
        event.preventDefault();
        if (isDockUrl(url) && this.policy?.localhostOnly?.()) {
          slot.error = SECURITY_ERRORS.dockLocalOnly;
          this.policy?.onBlocked?.(url);
          this.publish(workspaceId);
        }
      }
    });
    contents.on("did-start-loading", () => {
      if (slot.dead) return;
      slot.loadingEpoch = slot.epoch;
      slot.error = null;
      slot.logs = [];
      slot.find = null;
      this.publish(workspaceId);
    });
    contents.on("did-stop-loading", () => {
      if (slot.dead) return;
      this.onCommit(slot, workspaceId);
      if (!slot.quiet && slot.epoch > 0 && slot.loadingEpoch === slot.epoch) this.flush(workspaceId);
    });
    contents.on("did-navigate", () => this.onCommit(slot, workspaceId));
    contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (isMainFrame) this.onCommit(slot, workspaceId);
    });
    contents.on("page-title-updated", () => {
      if (!slot.dead) this.publish(workspaceId);
    });
    contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
      if (slot.dead || !isMainFrame || code === -3) return;
      if (slot.epoch === 0 || slot.loadingEpoch !== slot.epoch) return;
      slot.error = `${description || "Could not load"} (${url})`;
      this.publish(workspaceId);
    });
    contents.on("render-process-gone", () => {
      if (slot.dead) return;
      slot.error = "The page crashed. Reload to try again.";
      this.publish(workspaceId);
    });
    // A page can close itself (window.close() after a sign-in). Its view is no use after that: drop
    // it, so the next show makes a fresh one instead of every call failing until a restart.
    contents.once("destroyed", () => this.lost(workspaceId, slot));
    // Beneath the notifications drawn over a page (over-page.ts).
    win.contentView.addChildView(view, 0);
    view.setVisible(false);
    this.slots.set(workspaceId, slot);
    return slot;
  }

  /** A slot whose page went away on its own: forget it, take its view off the window, and say so. */
  private lost(workspaceId: string, slot: Slot): void {
    if (slot.dead) return;
    slot.dead = true;
    if (this.slots.get(workspaceId) === slot) this.slots.delete(workspaceId);
    this.detach(slot);
    this.emit({ workspaceId, url: slot.quiet ? "" : slot.current, title: "", loading: false, canGoBack: false, canGoForward: false, error: "The page closed. Reload to open it again." });
  }

  private detach(slot: Slot): void {
    slot.stopHttpLogs?.();
    slot.stopHttpLogs = undefined;
    clearTimeout(slot.logTimer);
    const win = this.window();
    if (!win || win.isDestroyed()) return;
    try {
      win.contentView.removeChildView(slot.view);
    } catch {
      // The window is already tearing the view down.
    }
  }

  /** A load we started has committed on the main frame. Older loads are ignored. */
  private onCommit(slot: Slot, workspaceId: string): void {
    if (slot.dead || slot.quiet || slot.epoch === 0 || slot.loadingEpoch !== slot.epoch) return;
    const contents = contentsOf(slot);
    if (!contents) return;
    const page = httpUrl(contents);
    if (page) {
      slot.current = page;
      slot.committed = true;
      this.remember(workspaceId, page);
    }
    this.publish(workspaceId);
  }

  private publish(workspaceId: string): void {
    const slot = this.slots.get(workspaceId);
    if (!slot || slot.dead) return;
    const contents = contentsOf(slot);
    if (!contents) return;
    const page = httpUrl(contents);
    let title = "";
    let loading = false;
    let canGoBack = false;
    let canGoForward = false;
    try {
      title = contents.getTitle();
      loading = contents.isLoading();
      canGoBack = contents.navigationHistory.canGoBack();
      canGoForward = contents.navigationHistory.canGoForward();
    } catch {
      return;
    }
    this.emit({
      workspaceId,
      // Before the load commits, getURL() can still be the previous page. Report what we asked for.
      // A cleared address reports nothing, so the bar does not fill itself back in.
      url: slot.quiet ? "" : (slot.committed && page ? page : slot.current),
      title,
      loading,
      canGoBack,
      canGoForward,
      error: slot.error,
      zoom: slot.zoom,
      viewport: slot.viewport,
      logs: slot.logs,
      find: slot.find,
    });
  }

  private navigate(slot: Slot, workspaceId: string, target: string, fromPanel: boolean): void {
    if (slot.dead || !isDockUrl(target)) return;
    if (!this.urlAllowed(target)) {
      slot.error = SECURITY_ERRORS.dockLocalOnly;
      this.policy?.onBlocked?.(target);
      this.publish(workspaceId);
      return;
    }
    const epoch = ++slot.epoch;
    slot.quiet = false;
    slot.committed = false;
    slot.current = target;
    slot.error = null;
    if (fromPanel) slot.lastShow = target;
    this.remember(workspaceId, target);
    // The address the panel asked for is stored now. A redirect that follows replaces it.
    if (fromPanel) this.flush(workspaceId);
    const contents = contentsOf(slot);
    if (!contents) return;
    contents.loadURL(target).catch((error: unknown) => {
      if (slot.dead || slot.epoch !== epoch) return;
      const message = error instanceof Error ? error.message : String(error);
      if (/ERR_ABORTED/.test(message)) return;
      slot.error = message.replace(/^Error invoking remote method[^:]*: /, "");
      this.publish(workspaceId);
    });
  }

  /** Drop a waiting save and ignore later moves. The address was cleared on purpose. */
  private quiet(workspaceId: string): void {
    const pending = this.saves.get(workspaceId);
    if (pending) {
      clearTimeout(pending.timer);
      this.saves.delete(workspaceId);
    }
    const slot = this.slots.get(workspaceId);
    if (!slot) return;
    slot.quiet = true;
    slot.current = "";
    slot.lastShow = "";
    slot.logs = [];
    slot.find = null;
    slot.epoch += 1;
    contentsOf(slot)?.loadURL("about:blank").catch(() => undefined);
  }

  /** Remember the latest address for a workspace, and write it once the moves settle. */
  private remember(workspaceId: string, url: string): void {
    if (!isDockUrl(url)) return;
    const pending = this.saves.get(workspaceId);
    if (pending?.url === url) return;
    if (pending) clearTimeout(pending.timer);
    const timer = setTimeout(() => {
      this.saves.delete(workspaceId);
      this.onAddress(workspaceId, url);
    }, SAVE_MS);
    this.saves.set(workspaceId, { url, timer });
  }

  /** Write any address still waiting. A workspace switch or a quit should not drop the last page. */
  private flush(workspaceId?: string): void {
    const ids = workspaceId ? [workspaceId] : [...this.saves.keys()];
    for (const id of ids) {
      const pending = this.saves.get(id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.saves.delete(id);
      this.onAddress(id, pending.url);
    }
  }

  show(bounds: DockBounds, url: string, workspaceId: string): void {
    if (!workspaceId) return;
    if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return;
    if (this.activeId && this.activeId !== workspaceId) {
      this.flush(this.activeId);
      this.clearLogs();
    }
    this.activeId = workspaceId;
    this.lastShow = { bounds, url, workspaceId };
    for (const [id, slot] of this.slots) {
      if (id !== workspaceId && contentsOf(slot)) slot.view.setVisible(false);
    }
    const target = url.trim();
    const tooSmall = bounds.width < 8 || bounds.height < 8;
    if (isDockUrl(target) && !this.urlAllowed(target)) {
      this.quiet(workspaceId);
      const slot = this.slots.get(workspaceId);
      if (slot && contentsOf(slot)) slot.view.setVisible(false);
      if (slot) slot.error = SECURITY_ERRORS.dockLocalOnly;
      this.policy?.onBlocked?.(target);
      this.emit({
        workspaceId,
        url: target,
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        error: SECURITY_ERRORS.dockLocalOnly,
      });
      return;
    }
    if (!isDockUrl(target)) this.quiet(workspaceId);
    if (!isDockUrl(target) || tooSmall) {
      const slot = this.slots.get(workspaceId);
      if (slot && contentsOf(slot)) slot.view.setVisible(false);
      if (slot) this.publish(workspaceId);
      return;
    }
    const slot = this.ensure(workspaceId);
    if (!slot) return;
    slot.quiet = false;
    slot.view.setBounds({
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    });
    slot.view.setVisible(true);
    if (target !== slot.current && target !== slot.lastShow) this.navigate(slot, workspaceId, target, true);
    else slot.lastShow = target;
    this.publish(workspaceId);
  }

  hide(workspaceId?: string): void {
    if (this.activeId) this.flush(this.activeId);
    for (const slot of this.slots.values()) {
      if (contentsOf(slot)) slot.view.setVisible(false);
    }
    // No id means the panel is gone (Files, or Code isn't showing). An id keeps reload pointed here.
    this.activeId = workspaceId ?? null;
    if (!workspaceId) this.clearLogs();
  }

  /** The currently visible dock page's WebContents, or null when hidden or closed. */
  activeWebContents(): WebContents | null {
    const slot = this.activeId ? this.slots.get(this.activeId) : undefined;
    const contents = slot && !slot.dead ? contentsOf(slot) : null;
    if (!slot || !contents || !slot.view.getVisible()) return null;
    return contents;
  }

  /**
   * A still of the page, which the renderer shows while a menu or dialog covers the view. A JPEG
   * data URL, because the app's Content-Security-Policy allows data: images but not blob: ones.
   */
  async capture(): Promise<string | null> {
    const slot = this.activeId ? this.slots.get(this.activeId) : undefined;
    const contents = slot && !slot.dead ? contentsOf(slot) : null;
    if (!slot || !contents || !slot.view.getVisible()) return null;
    try {
      const image = await contents.capturePage();
      return image.isEmpty() ? null : `data:image/jpeg;base64,${image.toJPEG(90).toString("base64")}`;
    } catch {
      return null;
    }
  }

  command(command: "back" | "forward" | "reload" | "hard-reload" | "stop" | "devtools" | "zoom-in" | "zoom-out" | "zoom-reset" | "clear-logs"): void {
    const slot = this.activeId ? this.slots.get(this.activeId) : undefined;
    const workspaceId = this.activeId;
    const contents = slot && !slot.dead ? contentsOf(slot) : null;
    if (!slot || !workspaceId || !contents) {
      // Its page closed itself: Try again shows it afresh where the panel last put it.
      const last = this.lastShow;
      if ((command === "reload" || command === "hard-reload") && workspaceId && last?.workspaceId === workspaceId) {
        this.show(last.bounds, last.url, workspaceId);
      }
      return;
    }
    if (command === "back" && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (command === "forward" && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (command === "reload" || command === "hard-reload") {
      slot.error = null;
      slot.logs = [];
      if (httpUrl(contents)) {
        if (command === "hard-reload" && typeof contents.reloadIgnoringCache === "function") contents.reloadIgnoringCache();
        else contents.reload();
      } else if (slot.current) this.navigate(slot, workspaceId, slot.current, false);
      this.publish(workspaceId);
    } else if (command === "stop") contents.stop();
    else if (command === "devtools") contents.openDevTools({ mode: "detach" });
    else if (command === "zoom-in" || command === "zoom-out" || command === "zoom-reset") {
      const nextZoom =
        command === "zoom-reset"
          ? 1
          : Math.round(Math.max(MIN_DOCK_ZOOM, Math.min(MAX_DOCK_ZOOM, slot.zoom + (command === "zoom-in" ? 0.1 : -0.1))) * 10) / 10;
      slot.zoom = nextZoom;
      try {
        contents.setZoomFactor?.(nextZoom);
      } catch {
        /* ignore */
      }
      this.publish(workspaceId);
    } else if (command === "clear-logs") {
      slot.logs = [];
      this.publish(workspaceId);
    }
  }

  /** Switch Browser Dock device viewport emulation (`desktop`, `tablet`, `mobile`). */
  setViewport(mode: DockViewport): void {
    const slot = this.activeId ? this.slots.get(this.activeId) : undefined;
    const workspaceId = this.activeId;
    const contents = slot && !slot.dead ? contentsOf(slot) : null;
    if (!slot || !workspaceId || !contents) return;
    slot.viewport = mode;
    try {
      if (mode === "desktop") {
        contents.disableDeviceEmulation?.();
      } else if (mode === "tablet") {
        contents.enableDeviceEmulation?.({
          screenPosition: "mobile",
          screenSize: { width: 768, height: 1024 },
          viewPosition: { x: 0, y: 0 },
          deviceScaleFactor: 0,
          viewSize: { width: 768, height: 1024 },
          scale: 1,
        });
      } else {
        contents.enableDeviceEmulation?.({
          screenPosition: "mobile",
          screenSize: { width: 390, height: 844 },
          viewPosition: { x: 0, y: 0 },
          deviceScaleFactor: 0,
          viewSize: { width: 390, height: 844 },
          scale: 1,
        });
      }
    } catch {
      /* ignore emulation errors */
    }
    this.publish(workspaceId);
  }

  find(query: string, opts?: { forward?: boolean; findNext?: boolean }): void {
    const slot = this.activeId ? this.slots.get(this.activeId) : undefined;
    const contents = slot && !slot.dead ? contentsOf(slot) : null;
    if (!slot || !contents) return;
    const clean = query.trim();
    if (!clean) {
      this.findStop();
      return;
    }
    try {
      contents.findInPage?.(clean, { forward: opts?.forward !== false, findNext: Boolean(opts?.findNext) });
    } catch {
      /* ignore */
    }
  }

  findStop(): void {
    const slot = this.activeId ? this.slots.get(this.activeId) : undefined;
    const workspaceId = this.activeId;
    const contents = slot && !slot.dead ? contentsOf(slot) : null;
    if (!slot || !workspaceId) return;
    slot.find = null;
    try {
      contents?.stopFindInPage?.("clearSelection");
    } catch {
      /* ignore */
    }
    this.publish(workspaceId);
  }

  /** Clear all captured console/HTTP error buffers across every workspace (e.g. on App Lock). */
  clearLogs(): void {
    for (const [id, slot] of this.slots) {
      if (slot.logs.length || slot.find) {
        slot.logs = [];
        slot.find = null;
        this.publish(id);
      }
    }
  }

  /** The workspace is gone. Drop its page so the next one cannot show it. */
  release(workspaceId: string): void {
    if (!workspaceId) return;
    const slot = this.slots.get(workspaceId);
    if (slot) slot.dead = true;
    this.flush(workspaceId);
    if (!slot) {
      if (this.activeId === workspaceId) this.activeId = null;
      return;
    }
    this.slots.delete(workspaceId);
    if (this.activeId === workspaceId) this.activeId = null;
    this.destroy(slot);
  }

  private destroy(slot: Slot): void {
    this.detach(slot);
    const contents = contentsOf(slot);
    if (!contents) return;
    try {
      if (contents.isDevToolsOpened()) contents.closeDevTools();
      contents.close({ waitForBeforeUnload: false });
    } catch {
      // Already closing.
    }
  }

  /** Clears all Browser Dock cookies, storage, cache, and resets open pages to `about:blank`. */
  async clearData(): Promise<void> {
    for (const [id, slot] of this.slots) {
      this.quiet(id);
      slot.error = null;
      if (contentsOf(slot)) slot.view.setVisible(false);
      this.publish(id);
    }
    this.lastShow = null;
    if (this.policy?.clearSessionData) {
      await this.policy.clearSessionData();
      return;
    }
    if (session && typeof session.fromPartition === "function") {
      const dockSession = session.fromPartition("persist:dock");
      await Promise.allSettled([
        dockSession.clearStorageData(),
        dockSession.clearCache(),
        dockSession.clearAuthCache(),
      ]);
    }
  }

  dispose(): void {
    for (const id of [...this.slots.keys()]) {
      // One view that can't be closed mustn't keep the rest open.
      try {
        this.release(id);
      } catch {
        this.slots.delete(id);
      }
    }
    this.flush();
    this.activeId = null;
    this.lastShow = null;
  }
}
