// Dedicated Browser rail view end-to-end: multi-tab loopback browsing, navigation, bookmarks,
// history, find in page, zoom, ephemeral clearing, Code DockPanel independence, and Viby default routing.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const servers: http.Server[] = [];
afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    const closed = new Promise<void>((resolve) => s.close(() => resolve()));
    s.closeAllConnections();
    await closed;
  }
});

async function startSite() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    if (req.url === "/player") {
      res.end(`<!doctype html><title>Player</title><body style="margin:0"><div id="stage" style="width:400px;height:225px;background:#111"><button id="fs" style="width:120px;height:40px">Fullscreen</button></div><script>
        const stage = document.getElementById("stage");
        const enter = () => { if (!document.fullscreenElement) stage.requestFullscreen().catch((e) => { document.title = "ERR:" + e.message; }); };
        document.getElementById("fs").addEventListener("click", enter);
        document.addEventListener("keydown", (e) => { if (e.key.toLowerCase() === "f") enter(); });
        document.addEventListener("fullscreenchange", () => { document.title = document.fullscreenElement ? "FS:ON" : "FS:OFF"; });
      </script></body>`);
      return;
    }
    if (req.url === "/two") {
      res.end("<!doctype html><title>Page Two</title><body><h1>Second Page</h1><p>nebula nebula nebula</p><button id='hit'>Ping</button><script>document.getElementById('hit').onclick=()=>{document.title='Clicked Two'}</script></body>");
      return;
    }
    res.end("<!doctype html><title>Page One</title><body><h1>First Page</h1><p>constellation constellation</p><a href='/two'>Go Two</a></body>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

test("drives multi-tab Browser view, bookmarks, history, find, zoom, DockPanel independence, and Viby default browser routing", { timeout: 120_000 }, async () => {
  const base = await startSite();
  const wsDir = fs.mkdtempSync("/tmp/vf-e2e-browser-");
  fs.writeFileSync(path.join(wsDir, "README.md"), "browser e2e\n");

  const app = await launchApp({
    mainProcess: true,
    engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [] }],
    settings: {
      orchestrator: { engine: "claude", mode: "never" },
      computerUse: {
        on: true,
        app: { see: true, pointer: false, keys: false },
        browser: { see: true, pointer: true, keys: true },
        desktop: { see: false, pointer: false, keys: false },
      },
    },
    standins: {
      claude: {
        plans: [
          {
            match: "open page two",
            structured: {
              say: "Opening page two in Browser.",
              steps: [{ kind: "workbench", prompt: `browser ${base}/two` }],
            },
          },
          {
            match: "click ping",
            structured: {
              say: "Clicking Ping in Browser.",
              steps: [{ kind: "computer", action: "click", target: "label:Ping", options: "surface=browser" }],
            },
          },
        ],
      },
    },
  });

  await app.call("workspaces.add", wsDir);
  await app.go("Browser");
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-view\\"]"))', { what: "Browser view" });

  // Open Page One via omnibox
  await app.eval(`(() => {
    const input = document.querySelector('[data-testid="browser-omnibox"]');
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, ${JSON.stringify(`${base}/one`)});
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  })()`);
  await app.waitFor(async () => (await app.call<{ tabs: Array<{ title: string }> }>("browser.state")).tabs[0]?.title === "Page One", { what: "Page One loaded" });

  // Bookmark & open Bookmarks drawer
  await app.eval('document.querySelector("[data-testid=\\"browser-bookmark-toggle\\"]")?.click()');
  await app.waitFor(async () => (await app.call<Array<{ url: string }>>("browser.bookmarks.list")).some((b) => b.url === `${base}/one`), { what: "bookmark saved" });
  await app.eval('document.querySelector("[data-testid=\\"browser-bookmarks-btn\\"]")?.click()');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-drawer-bookmarks\\"]"))', { what: "Bookmarks drawer" });
  await app.eval('document.querySelector("[data-testid=\\"browser-bookmarks-btn\\"]")?.click()');

  // History drawer shows visited page
  await app.eval('document.querySelector("[data-testid=\\"browser-history-btn\\"]")?.click()');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-drawer-history\\"]"))', { what: "History drawer" });
  expect(await app.text('[data-testid="browser-drawer-history"]')).toContain("Page One");
  await app.eval('document.querySelector("[data-testid=\\"browser-history-btn\\"]")?.click()');

  // Find in page counts matches
  await app.eval('document.querySelector("[data-testid=\\"browser-find-toggle\\"]")?.click()');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-findbar\\"]"))', { what: "Find bar" });
  await app.eval(`(() => {
    const input = document.querySelector(".browser-find-input");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, "constellation");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  })()`);
  await app.waitFor(async () => (await app.call<{ find: { matches: number } }>("browser.state")).find.matches >= 2, { what: "find matches" });

  // Zoom in & reset pill
  await app.call("browser.command", "zoom-in");
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-zoom-pill\\"]"))', { what: "zoom pill" });
  await app.eval('document.querySelector("[data-testid=\\"browser-zoom-pill\\"]")?.click()');
  await app.waitFor('!document.querySelector("[data-testid=\\"browser-zoom-pill\\"]")', { what: "zoom reset" });

  // New tab opens cleanly and keeps both tabs
  await app.eval('document.querySelector("[data-testid=\\"browser-new-tab\\"]")?.click()');
  await app.waitFor(async () => (await app.call<{ tabs: unknown[] }>("browser.state")).tabs.length === 2, { what: "two tabs" });

  // Viby default browser-open routes straight to dedicated Browser view (NOT Code Dock)
  await app.call("orchestrator.ask", "open page two");
  await app.waitFor(
    async () => (await app.call<{ tabs: Array<{ url: string; title: string }> }>("browser.state")).tabs.some((t) => t.url === `${base}/two` && t.title === "Page Two"),
    { what: "Viby opened page two in Browser view" },
  );

  // Code's per-workspace DockPanel remains independent and intact
  await app.go("Code");
  await app.waitFor('Boolean(document.querySelector(".code-view"))', { what: "Code view" });
  expect((await app.call<{ workspaces: Array<{ dockUrl?: string }> }>("workspaces.list")).workspaces[0]?.dockUrl || "").toBe("");

  // Switch back to Browser and verify Viby computer-use labeled click acts on the dedicated Browser view
  await app.go("Browser");
  await app.waitFor(async () => Boolean(await app.call("browser.capture")), { what: "Browser WebContentsView visible and capturable" });
  await app.call("orchestrator.ask", "click ping");
  await app.waitFor(
    async () => (await app.call<{ tabs: Array<{ title: string }> }>("browser.state")).tabs.some((t) => t.title === "Clicked Two"),
    { what: "Viby clicked Ping button inside Browser view" },
  );

  // Clear browsing data wipes history cleanly
  await app.call("browser.clearData");
  await app.waitFor(async () => (await app.call<unknown[]>("browser.history.list")).length === 0, { what: "history cleared" });
});

test("supports HTML fullscreen in Browser view via real click, Viby key 'f', and Viby click, exiting on Escape", { timeout: 120_000 }, async () => {
  const base = await startSite();
  const app = await launchApp({
    mainProcess: true,
    engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [] }],
    settings: {
      orchestrator: { engine: "claude", mode: "never" },
      computerUse: {
        on: true,
        app: { see: true, pointer: false, keys: false },
        browser: { see: true, pointer: true, keys: true },
        desktop: { see: false, pointer: false, keys: false },
      },
    },
    standins: {
      claude: {
        plans: [
          {
            match: "press f fullscreen",
            structured: {
              say: "Pressing f for fullscreen.",
              steps: [{ kind: "computer", action: "key", prompt: "f", options: "surface=browser" }],
            },
          },
          {
            match: "click fullscreen",
            structured: {
              say: "Clicking Fullscreen.",
              steps: [{ kind: "computer", action: "click", target: "label:Fullscreen", options: "surface=browser" }],
            },
          },
        ],
      },
    },
  });

  // Headless Ozone starts the native window at minWidth/minHeight while CDP overrides the page metrics.
  // Align the native window content size so WebContentsView fullscreen bounds match the real window.
  await app.main(`(() => {
    const { BrowserWindow } = require("electron");
    BrowserWindow.getAllWindows()[0].setContentSize(1400, 900);
    return true;
  })()`);

  await app.go("Browser");
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-view\\"]"))', { what: "Browser view" });
  await app.call("browser.navigate", `${base}/player`);
  await app.waitFor(
    async () => (await app.call<{ tabs: Array<{ title: string }> }>("browser.state")).tabs[0]?.title === "Player",
    { what: "Player page loaded" },
  );
  await app.waitFor(async () => Boolean(await app.call("browser.capture")), { what: "Browser WebContentsView visible" });

  const viewGeometry = () =>
    app.main<{ bounds: { x: number; y: number; width: number; height: number }; content: [number, number]; hasFs: boolean; url: string }>(`(() => {
      const { BrowserWindow } = require("electron");
      const win = BrowserWindow.getAllWindows()[0];
      const view = win.contentView.children.find((child) => child.webContents && child.webContents.getURL().includes("/player"));
      return view
        ? { bounds: view.getBounds(), content: win.getContentSize(), hasFs: false, url: view.webContents.getURL() }
        : null;
    })()`);

  const pageHasFs = () =>
    app.main<boolean>(`(async () => {
      const { BrowserWindow } = require("electron");
      const view = BrowserWindow.getAllWindows()[0].contentView.children.find((child) => child.webContents && child.webContents.getURL().includes("/player"));
      return view ? Boolean(await view.webContents.executeJavaScript("Boolean(document.fullscreenElement)")) : false;
    })()`);

  const pressPageEscape = () =>
    app.main<boolean>(`(() => {
      const { BrowserWindow } = require("electron");
      const view = BrowserWindow.getAllWindows()[0].contentView.children.find((child) => child.webContents && child.webContents.getURL().includes("/player"));
      if (!view) return false;
      view.webContents.sendInputEvent({ type: "keyDown", keyCode: "Escape" });
      view.webContents.sendInputEvent({ type: "keyUp", keyCode: "Escape" });
      return true;
    })()`);

  const normal = await viewGeometry();
  expect(normal.bounds.x).toBeGreaterThan(0);
  expect(normal.bounds.y).toBeGreaterThan(0);
  expect(normal.bounds.width).toBeLessThan(normal.content[0]);
  expect(normal.bounds.height).toBeLessThan(normal.content[1]);

  const expectEnteredAndExit = async (label: string) => {
    await app.waitFor(async () => (await app.call<{ fullscreen: boolean }>("browser.state")).fullscreen === true, {
      what: `${label} entered browser fullscreen state`,
    });
    await app.waitFor(pageHasFs, { what: `${label} entered DOM fullscreen` });
    await app.waitFor(
      async () => {
        const g = await viewGeometry();
        return g.bounds.x === 0 && g.bounds.y === 0 && g.bounds.width === g.content[0] && g.bounds.height === g.content[1];
      },
      { what: `${label} expanded WebContentsView to fill window` },
    );
    await pressPageEscape();
    await app.waitFor(async () => (await app.call<{ fullscreen: boolean }>("browser.state")).fullscreen === false, {
      what: `${label} exited browser fullscreen state on Escape`,
    });
    await app.waitFor(async () => !(await pageHasFs()), { what: `${label} exited DOM fullscreen on Escape` });
    await app.waitFor(
      async () => {
        const g = await viewGeometry();
        return g.bounds.x > 0 && g.bounds.y > 0 && g.bounds.width < g.content[0] && g.bounds.height < g.content[1];
      },
      { what: `${label} restored WebContentsView bounds after Escape` },
    );
  };

  // 1. Real mouse click on the Fullscreen button inside the WebContentsView
  await app.main(`(() => {
    const { BrowserWindow } = require("electron");
    const view = BrowserWindow.getAllWindows()[0].contentView.children.find((child) => child.webContents && child.webContents.getURL().includes("/player"));
    view.webContents.focus();
    view.webContents.sendInputEvent({ type: "mouseMove", x: 60, y: 20 });
    view.webContents.sendInputEvent({ type: "mouseDown", x: 60, y: 20, button: "left", clickCount: 1 });
    view.webContents.sendInputEvent({ type: "mouseUp", x: 60, y: 20, button: "left", clickCount: 1 });
    return true;
  })()`);
  await expectEnteredAndExit("real click");

  // 2. Viby key 'f' on surface=browser
  await app.call("orchestrator.ask", "press f fullscreen");
  await expectEnteredAndExit("Viby key f");

  // 3. Viby labeled click on surface=browser
  await app.call("orchestrator.ask", "click fullscreen");
  await expectEnteredAndExit("Viby click Fullscreen");
});
