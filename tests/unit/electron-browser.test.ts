import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow, DownloadItem, WebContentsView, WebContentsViewConstructorOptions } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserStore } from "../../src/core/browser-store.js";
import { readFavicon } from "../../electron/browser-icons.js";
import { AppBrowser, type BrowserBlockedReason, type BrowserUiAction } from "../../electron/browser.js";

class FakeWebContents extends EventEmitter {
  url = "about:blank";
  title = "";
  destroyed = false;
  devTools = false;
  zoom = 1;
  muted = false;
  history = {
    back: false,
    forward: false,
    canGoBack: () => this.history.back,
    canGoForward: () => this.history.forward,
    entries: [] as Array<{ url: string; title: string }>,
    getAllEntries: () => this.history.entries,
    getActiveIndex: () => this.history.entries.length - 1,
    restore: vi.fn(async ({ entries, index }: { entries: Array<{ url: string; title: string }>; index: number }) => {
      this.history.entries = entries;
      this.url = entries[index].url;
      this.emit("did-start-loading");
      this.emit("did-navigate");
      this.emit("did-stop-loading");
    }),
    goBack: vi.fn(),
    goForward: vi.fn(),
  };
  navigationHistory = this.history;
  windowOpenHandler: ((details: { url: string; disposition?: string }) => { action: string; createWindow?: (options: object) => unknown }) | null = null;
  focus = vi.fn();
  reloadIgnoringCache = vi.fn();
  private static made = 0;
  id = ++FakeWebContents.made;
  session: FakeSession;

  constructor(session: FakeSession) {
    super();
    this.session = session;
  }

  isDestroyed() {
    return this.destroyed;
  }
  getURL() {
    return this.url;
  }
  getTitle() {
    return this.title;
  }
  async loadURL(target: string) {
    this.url = target;
    this.history.entries = [...this.history.entries, { url: target, title: "" }];
    this.emit("did-start-loading");
    this.emit("did-navigate");
    this.emit("did-stop-loading");
  }
  reload() {
    this.emit("did-start-loading");
    this.emit("did-stop-loading");
  }
  stop = vi.fn();
  setAudioMuted(muted: boolean) {
    this.muted = muted;
  }
  setZoomFactor(zoom: number) {
    this.zoom = zoom;
  }
  setWindowOpenHandler(handler: NonNullable<FakeWebContents["windowOpenHandler"]>) {
    this.windowOpenHandler = handler;
  }
  isDevToolsOpened() {
    return this.devTools;
  }
  openDevTools() {
    this.devTools = true;
    this.emit("devtools-opened");
  }
  closeDevTools() {
    this.devTools = false;
    this.emit("devtools-closed");
  }
  findInPage = vi.fn((_query: string) => 7);
  stopFindInPage = vi.fn();
  executeJavaScript = vi.fn(async (_code: string) => false);
  capturePage = vi.fn(async () => ({
    isEmpty: () => false,
    toJPEG: () => Buffer.from("jpegdata"),
  }));
  close = vi.fn(() => {
    this.destroyed = true;
    this.emit("destroyed");
  });
}

class FakeSession extends EventEmitter {
  setPermissionRequestHandler = vi.fn();
  setPermissionCheckHandler = vi.fn();
  setDevicePermissionHandler = vi.fn();
  setDisplayMediaRequestHandler = vi.fn();
  webRequest = { onBeforeRequest: vi.fn() };
  fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response("icon", { headers: { "Content-Type": "image/png" } }));
}

class FakeView {
  visible = false;
  bounds = { x: 0, y: 0, width: 0, height: 0 };
  webContents: FakeWebContents | undefined;
  options: WebContentsViewConstructorOptions;
  constructor(session: FakeSession, options: WebContentsViewConstructorOptions) {
    this.options = options;
    this.webContents = new FakeWebContents(session);
  }
  setBackgroundColor = vi.fn();
  setBounds(bounds: { x: number; y: number; width: number; height: number }) {
    this.bounds = bounds;
  }
  setVisible(visible: boolean) {
    this.visible = visible;
  }
  getVisible() {
    return this.visible;
  }
}

class FakeDownload extends EventEmitter {
  constructor(
    private readonly url: string,
    private readonly filename: string,
    private readonly total = 100,
  ) {
    super();
  }
  savePath = "";
  received = 0;
  cancelled = false;
  getURL = () => this.url;
  getFilename = () => this.filename;
  getTotalBytes = () => this.total;
  getReceivedBytes = () => this.received;
  getSavePath = () => this.savePath;
  setSavePath = (p: string) => {
    this.savePath = p;
  };
  setSaveDialogOptions = vi.fn();
  cancel = () => {
    this.cancelled = true;
  };
}

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-ebrowser-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function harness(policyOverrides: Partial<ConstructorParameters<typeof AppBrowser>[4]> = {}) {
  const dir = tempDir();
  const store = new BrowserStore(dir, { ephemeral: policyOverrides.ephemeral });
  const fakeSession = new FakeSession();
  const views: FakeView[] = [];
  const childViews: FakeView[] = [];
  const winEmitter = new EventEmitter();
  let contentSize: [number, number] = [1400, 900];
  let windowFullScreen = false;
  const setFullScreen = vi.fn((flag: boolean) => {
    windowFullScreen = flag;
  });
  const win = {
    isDestroyed: () => false,
    getContentSize: () => contentSize,
    isFullScreen: () => windowFullScreen,
    setFullScreen,
    on: (event: string, listener: (...args: unknown[]) => void) => winEmitter.on(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) => winEmitter.off(event, listener),
    removeListener: (event: string, listener: (...args: unknown[]) => void) => winEmitter.removeListener(event, listener),
    contentView: {
      addChildView: (view: FakeView) => childViews.push(view),
      removeChildView: (view: FakeView) => {
        const at = childViews.indexOf(view);
        if (at >= 0) childViews.splice(at, 1);
      },
    },
  } as unknown as BrowserWindow;
  const states: ReturnType<AppBrowser["state"]>[] = [];
  const blocked: Array<[string, BrowserBlockedReason]> = [];
  const uiActions: BrowserUiAction[] = [];
  const appShortcuts: unknown[] = [];
  const clearSessionData = vi.fn(async () => undefined);
  const openExternal = vi.fn(async () => undefined);
  const openPath = vi.fn(async () => "");
  const showItemInFolder = vi.fn();

  const browser = new AppBrowser(
    () => win,
    (state) => states.push(state),
    store,
    (options) => {
      const view = new FakeView(fakeSession, options);
      views.push(view);
      return view as unknown as WebContentsView;
    },
    {
      onBlocked: (url, reason) => blocked.push([url, reason]),
      onUiAction: (action) => uiActions.push(action),
      onAppShortcut: (action) => appShortcuts.push(action),
      clearSessionData,
      openExternal,
      openPath,
      showItemInFolder,
      ...policyOverrides,
    },
  );
  return {
    browser,
    store,
    fakeSession,
    views,
    childViews,
    states,
    blocked,
    uiActions,
    appShortcuts,
    clearSessionData,
    openExternal,
    openPath,
    showItemInFolder,
    dir,
    winEmitter,
    setContentSize: (w: number, h: number) => {
      contentSize = [w, h];
    },
    setWindowFullScreen: (flag: boolean) => {
      windowFullScreen = flag;
    },
    setFullScreen,
  };
}

describe("AppBrowser (main-process dedicated Browser view)", () => {
  it("isolates persist:browser with sandboxed webPreferences and handles tabs, navigation, bookmarks, history, zoom, and find", async () => {
    const h = harness();
    h.browser.show({ x: 10, y: 20, width: 800, height: 600 });
    h.browser.navigate("https://example.com/one");
    await Promise.resolve();
    expect(h.views[0].options.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      partition: "persist:browser",
    });

    const wc = h.views[0].webContents!;
    wc.emit("page-title-updated", {}, "Example One");
    wc.emit("page-favicon-updated", {}, ["https://example.com/favicon.ico"]);
    expect(h.browser.activeWebContents()).toBe(wc);
    expect(await h.browser.capture()).toBe(`data:image/jpeg;base64,${Buffer.from("jpegdata").toString("base64")}`);

    // Bookmark toggle & remove
    h.browser.toggleBookmark();
    expect(h.browser.listBookmarks()).toHaveLength(1);
    const bmId = h.browser.listBookmarks()[0].id;
    h.browser.removeBookmark(bmId);
    expect(h.browser.listBookmarks()).toHaveLength(0);

    // Zoom, pin, mute, duplicate, devtools
    h.browser.command("zoom-in");
    expect(h.browser.state().tabs[0].zoom).toBe(1.1);
    h.browser.command("zoom-out");
    h.browser.command("zoom-reset");
    expect(h.browser.state().tabs[0].zoom).toBe(1);
    h.browser.command("toggle-mute");
    expect(wc.muted).toBe(true);
    h.browser.command("toggle-pin");
    expect(h.browser.state().tabs[0].pinned).toBe(true);
    h.browser.command("devtools");
    expect(wc.devTools).toBe(true);
    h.browser.command("devtools");
    expect(wc.devTools).toBe(false);
    h.browser.command("duplicate-tab");
    expect(h.browser.state().tabs).toHaveLength(2);

    // Back/forward/reload/stop
    wc.history.back = true;
    wc.history.forward = true;
    h.browser.activateTab(h.browser.state().tabs[0].id);
    h.browser.command("back");
    h.browser.command("forward");
    h.browser.command("stop");
    expect(wc.history.goBack).toHaveBeenCalled();
    expect(wc.history.goForward).toHaveBeenCalled();
    expect(wc.stop).toHaveBeenCalled();

    // Find in page
    h.browser.find("needle");
    wc.emit("found-in-page", {}, { requestId: 7, activeMatchOrdinal: 2, matches: 5 });
    expect(h.browser.state().find).toEqual({ active: true, query: "needle", activeMatch: 2, matches: 5 });
    h.browser.findStop();
    expect(h.browser.state().find.active).toBe(false);

    // External open
    await h.browser.openExternal();
    expect(h.openExternal).toHaveBeenCalledWith("https://example.com/one");

    // Closing last tab keeps one clean New Tab
    for (const tab of [...h.browser.state().tabs]) h.browser.closeTab(tab.id);
    expect(h.browser.state().tabs).toHaveLength(1);
    expect(h.browser.state().tabs[0].url).toBe("");

    // History filter & clear
    expect(h.browser.listHistory("example").length).toBeGreaterThanOrEqual(1);
    const histId = h.browser.listHistory()[0].id;
    h.browser.removeHistory(histId);
    h.browser.clearHistory();
    expect(h.browser.listHistory()).toEqual([]);

    h.browser.dispose();
  });

  it("enforces localhostOnly, strictOffline, scheme rejection, and syncPolicy()", async () => {
    let localhostOnly = true;
    let strictOffline = false;
    const h = harness({
      localhostOnly: () => localhostOnly,
      strictOffline: () => strictOffline,
    });
    h.browser.show({ x: 0, y: 0, width: 800, height: 600 });

    // Blocked external navigation under localhostOnly
    h.browser.navigate("https://example.com");
    expect(h.browser.state().tabs[0].error).toContain("localhost");
    expect(h.blocked.at(-1)).toEqual(["https://example.com", "localhost"]);

    // Bad scheme rejected
    h.browser.navigate("javascript:alert(1)");
    expect(h.blocked.at(-1)?.[1]).toBe("scheme");

    // Allowed loopback works
    h.browser.navigate("http://127.0.0.1:4173/");
    await Promise.resolve();
    expect(h.browser.state().tabs[0].error).toBeNull();

    // will-navigate blocks non-local redirect when localhostOnly is on
    const prevented = vi.fn();
    h.views[0].webContents!.emit("will-navigate", { preventDefault: prevented }, "https://evil.example");
    expect(prevented).toHaveBeenCalled();

    // Switching policy off and turning strictOffline on triggers syncPolicy()
    localhostOnly = false;
    h.browser.navigate("https://example.com/public");
    await Promise.resolve();
    strictOffline = true;
    h.browser.syncPolicy();
    expect(h.browser.state().tabs[0].error).toContain("Strict Offline");
    expect(h.browser.activeWebContents()).toBeNull();

    h.browser.dispose();
  });

  it("handles downloads with progress, completion, cancel, open, showInFolder, and Protected Paths blocking", async () => {
    const dir = tempDir();
    const safeFile = path.join(dir, "guide.pdf");
    const secretFile = path.join(os.homedir(), ".ssh", "id_rsa");
    let saveChoice: string | null = safeFile;
    const h = harness({
      protectedPaths: () => ["~/.ssh"],
      saveDownloadPath: () => saveChoice,
    });
    h.browser.show({ x: 0, y: 0, width: 800, height: 600 });
    h.browser.navigate("http://127.0.0.1:3000/");
    await Promise.resolve();

    // Allowed download completes
    const dl1 = new FakeDownload("http://127.0.0.1:3000/guide.pdf", "guide.pdf", 200);
    h.fakeSession.emit("will-download", { preventDefault: vi.fn() }, dl1 as unknown as DownloadItem);
    dl1.received = 100;
    dl1.emit("updated", {}, "progressing");
    dl1.received = 200;
    dl1.emit("done", {}, "completed");
    const id1 = h.browser.state().downloads[0].id;
    expect(h.browser.state().downloads[0].state).toBe("completed");
    await h.browser.openDownload(id1);
    h.browser.showDownloadInFolder(id1);
    expect(h.openPath).toHaveBeenCalledWith(safeFile);
    expect(h.showItemInFolder).toHaveBeenCalledWith(safeFile);

    // Protected path download is cancelled & audited
    saveChoice = secretFile;
    const dl2 = new FakeDownload("http://127.0.0.1:3000/key", "id_rsa", 100);
    h.fakeSession.emit("will-download", { preventDefault: vi.fn() }, dl2 as unknown as DownloadItem);
    expect(dl2.cancelled).toBe(true);
    expect(h.browser.state().downloads[0].state).toBe("interrupted");
    expect(h.blocked.at(-1)).toEqual([secretFile, "protected-download"]);

    // Progressing download can be cancelled
    saveChoice = path.join(dir, "big.bin");
    const dl3 = new FakeDownload("http://127.0.0.1:3000/big.bin", "big.bin", 1000);
    h.fakeSession.emit("will-download", { preventDefault: vi.fn() }, dl3 as unknown as DownloadItem);
    const id3 = h.browser.state().downloads[0].id;
    h.browser.cancelDownload(id3);
    expect(dl3.cancelled).toBe(true);
    expect(h.browser.state().downloads[0].state).toBe("cancelled");

    h.browser.clearDownloads();
    expect(h.browser.state().downloads).toEqual([]);
    await h.browser.clearData();
    expect(h.clearSessionData).toHaveBeenCalled();
    h.browser.dispose();
  });

  it("forwards browser/app shortcuts and recovers from render-process-gone", async () => {
    const h = harness();
    h.browser.show({ x: 0, y: 0, width: 800, height: 600 });
    h.browser.navigate("http://127.0.0.1:3000/");
    await Promise.resolve();
    const wc = h.views[0].webContents!;
    const prevent = vi.fn();

    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "l", control: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "f", control: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "h", control: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "j", control: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "k", control: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "o", control: true, shift: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: ",", control: true });
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "2", control: true });
    expect(h.uiActions).toContain("focus-url");
    expect(h.uiActions).toContain("find");
    expect(h.uiActions).toContain("history");
    expect(h.uiActions).toContain("downloads");
    expect(h.uiActions).toContain("view-2");
    expect(h.appShortcuts).toEqual(["switcher", "orchestrator", "settings"]);

    // Crash marks error and hides native view
    wc.emit("render-process-gone");
    expect(h.browser.state().tabs[0].error).toContain("crashed");
    expect(h.browser.activeWebContents()).toBeNull();
    h.browser.dispose();
  });

  it("handles HTML fullscreen enter/leave, Escape, resize, and window fullscreen restoration", async () => {
    const h = harness();
    h.setContentSize(1280, 720);
    h.browser.show({ x: 64, y: 88, width: 1200, height: 620 });
    h.browser.navigate("https://example.com/watch");
    await Promise.resolve();
    const wc = h.views[0].webContents!;

    // Start find bar to verify fullscreen closes find and Escape exits fullscreen first
    h.browser.find("video");
    expect(h.browser.state().find.active).toBe(true);

    // Entering HTML fullscreen expands over rail/toolbar and enters window fullscreen
    wc.emit("enter-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(true);
    expect(h.browser.state().find.active).toBe(false);
    expect(h.uiActions).toContain("close-find");
    expect(h.views[0].bounds).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
    expect(h.setFullScreen).toHaveBeenCalledWith(true);

    // Normal show() updates saved bounds without shrinking the fullscreen view
    h.browser.show({ x: 70, y: 92, width: 1180, height: 600 });
    expect(h.views[0].bounds).toEqual({ x: 0, y: 0, width: 1280, height: 720 });

    // Window resize while fullscreen tracks the new window content size
    h.setContentSize(1920, 1080);
    h.winEmitter.emit("resize");
    expect(h.views[0].bounds).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });

    // Leaving HTML fullscreen restores updated normal bounds, exits window fullscreen, and removes listeners
    wc.emit("leave-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(false);
    expect(h.views[0].bounds).toEqual({ x: 70, y: 92, width: 1180, height: 600 });
    expect(h.setFullScreen).toHaveBeenLastCalledWith(false);
    expect(h.winEmitter.listenerCount("resize")).toBe(0);

    // If the window was already fullscreen, leaving HTML fullscreen must NOT exit window fullscreen
    h.setFullScreen.mockClear();
    h.setWindowFullScreen(true);
    wc.emit("enter-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(true);
    expect(h.setFullScreen).not.toHaveBeenCalled();
    wc.emit("leave-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(false);
    expect(h.setFullScreen).not.toHaveBeenCalled();

    // Escape exits fullscreen via document.exitFullscreen() and falls back cleanly if page doesn't emit leave event
    h.setWindowFullScreen(false);
    h.setFullScreen.mockClear();
    wc.emit("enter-html-full-screen");
    const prevent = vi.fn();
    wc.emit("before-input-event", { preventDefault: prevent }, { type: "keyDown", key: "Escape" });
    expect(prevent).toHaveBeenCalledTimes(1);
    expect(wc.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining("document.exitFullscreen()"));
    await Promise.resolve();
    await Promise.resolve();
    expect(h.browser.state().fullscreen).toBe(false);

    // exit-fullscreen command also leaves fullscreen cleanly
    wc.emit("enter-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(true);
    h.browser.command("exit-fullscreen");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.browser.state().fullscreen).toBe(false);

    // Window leaving OS fullscreen while we entered it exits HTML fullscreen
    wc.emit("enter-html-full-screen");
    h.winEmitter.emit("enter-full-screen");
    h.winEmitter.emit("leave-full-screen");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.browser.state().fullscreen).toBe(false);

    // hide(), tab switch, closeTab(), and render-process-gone all exit fullscreen cleanly
    wc.emit("enter-html-full-screen");
    h.browser.hide();
    expect(h.browser.state().fullscreen).toBe(false);

    h.browser.show({ x: 70, y: 92, width: 1180, height: 600 });
    wc.emit("enter-html-full-screen");
    h.browser.newTab("https://example.com/other", true);
    await Promise.resolve();
    expect(h.browser.state().fullscreen).toBe(false);

    // Background tab entering fullscreen is immediately asked to exit and does not hijack fullscreen
    wc.executeJavaScript.mockClear();
    wc.emit("enter-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(false);
    expect(wc.executeJavaScript).toHaveBeenCalledWith(expect.stringContaining("document.exitFullscreen()"));

    // Active tab crash exits fullscreen
    const wc2 = h.views[1].webContents!;
    wc2.emit("enter-html-full-screen");
    expect(h.browser.state().fullscreen).toBe(true);
    wc2.emit("render-process-gone");
    expect(h.browser.state().fullscreen).toBe(false);

    h.browser.dispose();
  });
});

describe("a tab's icon", () => {
  const PNG = `data:image/png;base64,${Buffer.from("icon").toString("base64")}`;

  async function opened() {
    const h = harness();
    h.browser.show({ x: 0, y: 0, width: 800, height: 600 });
    h.browser.navigate("https://example.com/one");
    await Promise.resolve();
    return { ...h, wc: h.views[0].webContents!, icon: () => h.browser.state().tabs[0].favicon };
  }

  it("is read once through the browser's session, with the site's cookies on its own site, and handed over as a picture the window may show", async () => {
    const h = await opened();
    h.wc.emit("page-favicon-updated", {}, ["https://example.com/favicon.ico"]);
    expect(h.icon()).toBeNull();
    await vi.waitFor(() => expect(h.icon()).toBe(PNG));
    const reads = h.fakeSession.fetch.mock.calls.length;
    h.wc.emit("page-favicon-updated", {}, ["https://example.com/favicon.ico"]);
    expect(h.icon()).toBe(PNG);
    expect(h.fakeSession.fetch).toHaveBeenCalledTimes(reads);
    expect(h.fakeSession.fetch.mock.calls[0][1]).toMatchObject({ credentials: "include" });
    // Another site's server gets no cookies with it.
    h.fakeSession.fetch.mockClear();
    h.wc.emit("page-favicon-updated", {}, ["https://cdn.example.net/icon.png"]);
    await vi.waitFor(() => expect(h.fakeSession.fetch).toHaveBeenCalled());
    expect(h.fakeSession.fetch.mock.calls[0]).toMatchObject(["https://cdn.example.net/icon.png", { credentials: "omit" }]);
  });

  it("stays while you move about a site, and goes when a link leads to another", async () => {
    const h = await opened();
    h.wc.emit("page-favicon-updated", {}, ["https://example.com/favicon.ico"]);
    await vi.waitFor(() => expect(h.icon()).toBe(PNG));
    h.wc.url = "https://example.com/two";
    h.wc.emit("did-navigate");
    expect(h.icon()).toBe(PNG);
    h.wc.url = "https://example.org/";
    h.wc.emit("did-navigate");
    expect(h.icon()).toBeNull();
  });

  it("never comes late onto another page", async () => {
    const h = await opened();
    await vi.waitFor(() => expect(h.icon()).toBe(PNG));
    let finish: (response: Response) => void = () => undefined;
    h.fakeSession.fetch.mockImplementation(async () => new Response("gone", { status: 404 }));
    h.fakeSession.fetch.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    h.wc.emit("page-favicon-updated", {}, ["https://example.com/slow.png"]);
    h.browser.navigate("https://example.org/");
    finish(new Response("icon", { headers: { "Content-Type": "image/png" } }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.icon()).toBeNull();
  });

  it("is left out when it isn't a picture, is too big, or can't be had", async () => {
    const from = (response: () => Promise<Response>) => readFavicon({ fetch: response } as never, "https://example.com/icon");
    const image = { "Content-Type": "image/png" };
    expect(await from(async () => new Response("<p>no</p>", { headers: { "Content-Type": "text/html" } }))).toBeNull();
    expect(await from(async () => new Response("gone", { status: 404, headers: image }))).toBeNull();
    expect(await from(async () => new Response(new Uint8Array(2 * 1024 * 1024), { headers: image }))).toBeNull();
    expect(await from(async () => new Response(null, { headers: image }))).toBeNull();
    expect(await from(async () => Promise.reject(new Error("offline")))).toBeNull();
    expect(await readFavicon(null, "https://example.com/icon")).toBeNull();
  });
});

describe("tabs", () => {
  /** A few tabs, each with its page open, the first in front. */
  async function withTabs(...urls: string[]) {
    const h = harness();
    h.browser.show({ x: 0, y: 0, width: 800, height: 600 });
    h.browser.navigate(urls[0]);
    for (const url of urls.slice(1)) h.browser.newTab(url, false);
    await vi.waitFor(() => expect(h.browser.state().tabs.every((tab) => !tab.loading)).toBe(true));
    const page = (url: string) => h.views.find((view) => view.webContents?.url === url)?.webContents as FakeWebContents;
    const urlsNow = () => h.browser.state().tabs.map((tab) => tab.url);
    const id = (url: string) => h.browser.state().tabs.find((tab) => tab.url === url)?.id ?? "";
    return { ...h, page, urlsNow, id };
  }
  const [A, B, C] = ["https://a.example/", "https://b.example/", "https://c.example/"];

  it("open a page's own windows beside it, tied to it, and only after a click", async () => {
    const h = await withTabs(A, B);
    const opener = h.page(A);
    expect(opener.windowOpenHandler!({ url: C, disposition: "foreground-tab" })).toEqual({ action: "deny" });
    expect(h.browser.state().tabs[0].notice).toEqual({ kind: "popup", url: C });

    opener.emit("input-event", {}, { type: "mouseDown" });
    const behind = opener.windowOpenHandler!({ url: C, disposition: "background-tab" });
    expect(behind.action).toBe("allow");
    const made = behind.createWindow!({ webPreferences: {} });
    expect(made).toBe(h.views.at(-1)?.webContents);
    expect(h.urlsNow()).toEqual([A, C, B]);
    expect(h.browser.state().activeTabId).toBe(h.id(A));

    // A sign-in window that starts empty, then closes itself: back to the page that asked.
    const popup = opener.windowOpenHandler!({ url: "about:blank", disposition: "new-window" });
    popup.createWindow!({ webPreferences: {} });
    expect(h.browser.state().tabs).toHaveLength(4);
    h.views.at(-1)?.webContents?.close();
    expect(h.browser.state().tabs).toHaveLength(3);
    expect(h.browser.state().activeTabId).toBe(h.id(A));
    h.browser.dispose();
  });

  it("ask before opening another app, and before leaving a page with something unsaved", async () => {
    const h = await withTabs(A);
    const prevent = vi.fn();
    h.page(A).emit("will-navigate", { preventDefault: prevent }, "mailto:someone@example.com");
    expect(prevent).toHaveBeenCalled();
    expect(h.browser.state().tabs[0]).toMatchObject({ error: null, notice: { kind: "external", url: "mailto:someone@example.com" } });
    expect(h.openExternal).not.toHaveBeenCalled();
    h.browser.command("notice-allow");
    expect(h.openExternal).toHaveBeenCalledWith("mailto:someone@example.com");
    expect(h.browser.state().tabs[0].notice).toBeNull();
    // A file or a script isn't an app's: the link just does nothing.
    h.page(A).emit("will-navigate", { preventDefault: prevent }, "file:///etc/passwd");
    expect(h.browser.state().tabs[0]).toMatchObject({ error: null, notice: null });

    const stay = vi.fn();
    h.page(A).emit("will-prevent-unload", { preventDefault: stay });
    expect(stay).not.toHaveBeenCalled();
    expect(h.browser.state().tabs[0].notice?.kind).toBe("unsaved");
    h.browser.command("notice-allow");
    h.page(A).emit("will-prevent-unload", { preventDefault: stay });
    expect(stay).toHaveBeenCalled();
    h.browser.dispose();
  });

  it("hand a site's sign-in to the server that asked, and refuse it when the tab goes", async () => {
    const h = await withTabs(A);
    const answer = vi.fn();
    const login = { url: A };
    h.page(A).emit("login", { preventDefault: vi.fn() }, login, { realm: "Staff", host: "a.example" }, answer);
    expect(h.browser.state().tabs[0].notice).toMatchObject({ kind: "sign-in", realm: "Staff", again: false });
    h.browser.signIn(h.id(A), "me", "secret");
    expect(answer).toHaveBeenCalledWith("me", "secret");
    expect(JSON.stringify(h.states)).not.toContain("secret");
    const second = vi.fn();
    h.page(A).emit("login", { preventDefault: vi.fn() }, login, { realm: "", host: "a.example" }, second);
    h.browser.closeTab();
    expect(second).toHaveBeenCalledWith();
    h.browser.dispose();
  });

  it("move, close in groups, and come back where they were with their back and forward", async () => {
    const h = await withTabs(A, B, C);
    h.browser.moveTab(h.id(C), 0);
    expect(h.urlsNow()).toEqual([C, A, B]);
    h.browser.command("toggle-pin", h.id(B));
    expect(h.urlsNow()).toEqual([B, C, A]);
    // A pinned tab stays at the front, however it is dragged.
    h.browser.moveTab(h.id(A), 0);
    expect(h.urlsNow()).toEqual([B, A, C]);
    h.page(C).history.entries = [{ url: "https://c.example/start", title: "Start" }, { url: C, title: "C" }];
    h.browser.command("close-others", h.id(A));
    expect(h.urlsNow()).toEqual([B, A]);
    expect(h.browser.state().closedTabs).toBe(1);
    h.browser.command("reopen-tab");
    expect(h.urlsNow()).toEqual([B, A, C]);
    const back = h.views.at(-1)?.webContents as FakeWebContents;
    expect(back.history.restore).toHaveBeenCalledWith({ entries: [expect.objectContaining({ title: "Start" }), expect.objectContaining({ url: C })], index: 1 });
    h.browser.dispose();
  });

  it("go to sleep when left alone, but never with something going on", async () => {
    const h = await withTabs(A, B, C);
    const later = Date.now() + 3 * 60 * 60_000;
    h.page(B).emit("media-started-playing");
    await h.browser.sleepIdle(later);
    const asleep = () => Object.fromEntries(h.browser.state().tabs.map((tab) => [tab.url, tab.asleep]));
    expect(asleep()).toEqual({ [A]: false, [B]: false, [C]: true });
    // One with something typed in it stays awake too.
    h.page(B).emit("media-paused");
    h.page(B).executeJavaScript.mockResolvedValueOnce(true);
    await h.browser.sleepIdle(later);
    expect(asleep()[B]).toBe(false);
    h.browser.savePrefs({ sleepTabs: false });
    await h.browser.sleepIdle(later);
    expect(asleep()[B]).toBe(false);
    h.browser.activateTab(h.id(C));
    expect(asleep()[C]).toBe(false);
    h.browser.dispose();
  });

  it("play and pause the one in front when clicked, and the one you hear when told to Viby", async () => {
    const h = await withTabs(A, B);
    h.browser.activateTab(h.id(A));
    h.page(B).emit("audio-state-changed", { audible: true });
    h.browser.command("toggle-mute");
    expect([h.page(A).muted, h.page(B).muted]).toEqual([true, false]);
    h.browser.commandFromViby("toggle-mute");
    expect([h.page(A).muted, h.page(B).muted]).toEqual([true, true]);
    h.browser.commandFromViby("zoom-in");
    expect(h.browser.state().tabs.map((tab) => tab.zoom)).toEqual([1.1, 1]);
    h.browser.dispose();
  });

  it("share a site's zoom, and find it again after a restart", async () => {
    const h = await withTabs(A, "https://a.example/two", B);
    h.browser.command("zoom-in");
    expect(h.browser.state().tabs.map((tab) => tab.zoom)).toEqual([1.1, 1.1, 1]);
    h.browser.dispose();
    const again = new AppBrowser(() => null, () => undefined, new BrowserStore(h.dir), () => { throw new Error("no window"); });
    expect(again.state().tabs.map((tab) => tab.zoom)).toEqual([1.1, 1.1, 1]);
    again.dispose();
  });

  it("keep sign-ins that would end with the browser, for a while, in its own jar", async () => {
    const set = vi.fn(async () => undefined);
    const jar = {
      get: async () => [
        { name: "sid", value: "1", session: true, domain: "a.example", hostOnly: true, path: "/", secure: true, httpOnly: true, sameSite: "strict" },
        { name: "wide", value: "2", session: true, domain: ".a.example", hostOnly: false, path: "/x", secure: false, httpOnly: false, sameSite: "lax" },
        { name: "lasting", value: "3", session: false, domain: "a.example", expirationDate: 9e9 },
      ],
      set,
      flushStore: vi.fn(async () => undefined),
    };
    let ephemeral = true;
    const h = harness({ cookies: () => jar as never, ephemeral: () => ephemeral });
    await h.browser.keepSignIns();
    expect(set).not.toHaveBeenCalled();
    ephemeral = false;
    await h.browser.keepSignIns(0);
    const expirationDate = 14 * 24 * 60 * 60;
    expect(set.mock.calls).toEqual([
      [{ url: "https://a.example/", name: "sid", value: "1", path: "/", secure: true, httpOnly: true, sameSite: "strict", expirationDate }],
      [{ url: "http://a.example/x", name: "wide", value: "2", domain: ".a.example", path: "/x", secure: false, httpOnly: false, sameSite: "lax", expirationDate }],
    ]);
    set.mockClear();
    h.browser.savePrefs({ keepSignedIn: false });
    await h.browser.keepSignIns();
    expect(set).not.toHaveBeenCalled();
    h.browser.dispose();
  });

  it("enforces configurable sleep timeout, automatic awake-tab cap, sleep-idle-tabs, memory summary, lean broadcasts, sound events, recentClosed, and bookmark edit/move", async () => {
    const sounds: Array<unknown> = [];
    const h = harness({
      maxAwakeTabs: () => 2,
      onSound: (sound) => sounds.push(sound),
      memoryMetrics: () => [
        { pid: 101, memory: { workingSetSize: 120 * 1024 } },
        { pid: 102, memory: { workingSetSize: 80 * 1024 } },
      ],
    });
    h.browser.show({ x: 0, y: 0, width: 800, height: 600 });
    h.browser.navigate(A);
    h.browser.newTab(B, false);
    h.browser.newTab(C, false);
    const D = "https://d.example/";
    h.browser.newTab(D, false);
    await vi.waitFor(() => expect(h.browser.state().tabs.some((t) => t.asleep)).toBe(true));

    // Active tab A stays awake; cap of 2 background awake tabs sleeps oldest eligible tab (B).
    const byUrl = () => Object.fromEntries(h.browser.state().tabs.map((tab) => [tab.url, tab.asleep]));
    expect(byUrl()[A]).toBe(false);
    expect(byUrl()[B]).toBe(true);

    // Assign OS PIDs (with a shared PID to test deduplication) and verify memorySummary().
    const liveViews = h.views.filter((v) => v.webContents && !v.webContents.isDestroyed());
    liveViews.forEach((v, i) => {
      (v.webContents as unknown as { getOSProcessId: () => number }).getOSProcessId = () => (i === 0 ? 101 : 102);
    });
    const mem = h.browser.memorySummary();
    expect(mem.awakeTabs).toBe(liveViews.length);
    expect(mem.sleepingTabs).toBe(1);
    expect(mem.approxMb).toBe(200);

    // Broadcasts omit inline base64 favicons while state() keeps them and IconBook holds them.
    const wcA = liveViews[0].webContents!;
    wcA.emit("page-favicon-updated", {}, ["https://a.example/favicon.ico"]);
    await vi.waitFor(() => expect(h.browser.state().tabs[0].favicon).toMatch(/^data:image\/png/));
    expect(h.states.at(-1)?.tabs[0].favicon).toBeNull();
    expect(h.browser.listIcons()[A]).toMatch(/^data:image\/png/);

    // Lightweight onSound event fires only when audible unmuted tab changes.
    wcA.emit("audio-state-changed", { audible: true });
    expect(sounds.at(-1)).toMatchObject({ id: h.browser.state().tabs[0].id, muted: false });
    const countBefore = sounds.length;
    wcA.emit("did-stop-loading");
    expect(sounds.length).toBe(countBefore);
    h.browser.command("toggle-mute");
    expect(sounds.at(-1)).toBeNull();

    // sleep-idle-tabs immediately sleeps all eligible background tabs (even via Viby).
    h.browser.commandFromViby("sleep-idle-tabs");
    await vi.waitFor(() => expect(h.browser.state().tabs.filter((t) => t.asleep)).toHaveLength(3));

    // Configurable sleepMinutes (15 min) sleeps an idle tab after 16 minutes.
    h.browser.savePrefs({ sleepTabs: true, sleepMinutes: 15 });
    h.browser.activateTab(h.browser.state().tabs[1].id);
    h.browser.activateTab(h.browser.state().tabs[0].id);
    await h.browser.sleepIdle(Date.now() + 16 * 60_000);
    expect(h.browser.state().tabs[1].asleep).toBe(true);

    // Bookmarks bar toggle, update, and reorder.
    h.browser.commandFromViby("toggle-bookmarks-bar");
    expect(h.browser.state().prefs.bookmarksBar).toBe(true);
    h.browser.toggleBookmark(A);
    h.browser.toggleBookmark(B);
    const [bmB, bmA] = h.browser.listBookmarks();
    h.browser.updateBookmark(bmB.id, { title: "Site B Renamed" });
    expect(h.browser.listBookmarks()[0].title).toBe("Site B Renamed");
    h.browser.moveBookmark(bmA.id, 0);
    expect(h.browser.listBookmarks().map((b) => b.id)).toEqual([bmA.id, bmB.id]);

    // Recently closed list allows reopening a specific closed tab by index.
    const tabBId = h.browser.state().tabs.find((t) => t.url === B)!.id;
    const tabCId = h.browser.state().tabs.find((t) => t.url === C)!.id;
    h.browser.closeTab(tabBId);
    h.browser.closeTab(tabCId);
    expect(h.browser.state().recentClosed.map((item) => item.url)).toEqual([C, B]);
    h.browser.reopenClosed(1);
    expect(h.browser.state().tabs.some((t) => t.url === B)).toBe(true);
    expect(h.browser.state().recentClosed.map((item) => item.url)).toEqual([C]);

    h.browser.dispose();
  });
});
