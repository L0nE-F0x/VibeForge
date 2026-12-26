// The Browser as an everyday browser: icons behind a sign-in, right-click to a new tab, sign-in
// windows, reopened tabs, the address bar from the keyboard, and dictating into a page (and into
// the bar above it) while the page stays in view. The web is a small server on this computer.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import type { BrowserState } from "../src/shared/api.js";
import { launchApp, type App } from "./driver/app.js";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // A browser keeps connections open for later, and close() alone waits for them.
    server.closeAllConnections();
    await closed;
  }
});

const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><path fill="#e33" d="M0 0h8v8H0z"/></svg>';

async function startSite() {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    const signedIn = /(?:^|; )pass=yes/.test(req.headers.cookie ?? "");
    const html = (title: string, body: string) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><title>${title}</title><link rel="icon" href="/signal.svg"><body style="margin:0;background:#fff">${body}</body>`);
    };
    seen.push(`${req.url} ${signedIn}`);
    if (req.url === "/enter") {
      res.writeHead(302, { Location: "/", "Set-Cookie": "pass=yes; HttpOnly; SameSite=Strict; Path=/" });
      res.end();
    } else if (req.url === "/open") html("Open page", "no sign-in here");
    else if (!signedIn) {
      // As a site behind a sign-in answers for everything, its icon included.
      res.writeHead(401, { "Content-Type": "text/html" });
      res.end("<!doctype html><title>Sign in first</title>");
    } else if (req.url === "/signal.svg") {
      res.writeHead(200, { "Content-Type": "image/svg+xml" });
      res.end(ICON);
    } else if (req.url === "/two") html("Page Two", "<h1>Two</h1>");
    else if (req.url === "/popup") html("Pop-up", "<script>opener.postMessage('signed in', '*'); setTimeout(() => close(), 50)</script>");
    else {
      html(
        "Home",
        `<a id="two" href="/two" style="position:absolute;left:20px;top:20px;width:160px;height:30px">Two</a>
         <button id="sign" style="position:absolute;left:20px;top:70px;width:160px;height:30px" onclick="window.open('/popup','signin','width=400,height=300')">Sign in with…</button>
         <input id="search" style="position:absolute;left:20px;top:120px;width:260px;height:30px">
         <p id="ticks" style="position:absolute;left:20px;top:170px"></p>
         <script>addEventListener("message", (e) => { document.title = "Home: " + e.data; }); let n = 0; setInterval(() => { ticks.textContent = ++n; }, 50);</script>`,
      );
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

const state = (app: App) => app.call<BrowserState>("browser.state");
const front = async (app: App) => {
  const now = await state(app);
  return now.tabs.find((tab) => tab.id === now.activeTabId);
};

/** Runs `code` in the main process with `page` as the web page whose address holds `part` (the one on screen, of several), and `view` its view. */
const withPage = <T>(app: App, part: string, code: string) =>
  app.main<T>(`(async () => {
    const { BrowserWindow } = require("electron");
    const found = BrowserWindow.getAllWindows()[0].contentView.children.filter((child) => child.webContents?.getURL().includes(${JSON.stringify(part)}));
    const view = found.find((child) => child.getVisible()) ?? found[0];
    const page = view?.webContents;
    if (!page) return null;
    ${code}
  })()`);
const press = (button: string, x: number, y: number, type = "both") =>
  `page.sendInputEvent({ type: "mouseMove", x: ${x}, y: ${y} });
   await new Promise((r) => setTimeout(r, 80));
   ${type !== "up" ? `page.sendInputEvent({ type: "mouseDown", x: ${x}, y: ${y}, button: "${button}", clickCount: 1 });` : ""}
   ${type !== "down" ? `page.sendInputEvent({ type: "mouseUp", x: ${x}, y: ${y}, button: "${button}", clickCount: 1 });` : ""}
   return true;`;

/** An app that can dictate: the microphone and whisper are stand-ins, the middle button dictates. */
async function dictationApp() {
  const app = await launchApp({
    mainProcess: true,
    settings: { voice: { model: "", language: "en", talkBack: false, mouseButton: "middle" } },
    programs: { "whisper-cli": `echo " Lofi beats to code to."` },
    env: { VIBEFORGE_VOICE_RECORDER: "head -c 96000 /dev/urandom; exec sleep 60", VIBEFORGE_WHISPER_SERVER: "no-whisper-server" },
  });
  fs.mkdirSync(path.join(app.paths.data, "models"), { recursive: true });
  fs.writeFileSync(path.join(app.paths.data, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));
  await app.restart();
  await app.waitFor(async () => (await app.call<{ ready: boolean }>("voice.status")).ready, { what: "dictation to be ready" });
  return app;
}

async function openBrowser(app: App, url: string) {
  // Headless, the window starts at its smallest while the page is told another size.
  await app.main(`require("electron").BrowserWindow.getAllWindows()[0].setContentSize(1400, 900)`);
  await app.go("Browser");
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-view"]'))`, { what: "the Browser" });
  await app.call("browser.navigate", url);
  await app.waitFor(async () => (await front(app))?.title === "Home", { what: "the page" });
  await app.waitFor(async () => (await withPage<boolean>(app, url.split("/")[2], "return view.getVisible()")) === true, { what: "the page on screen" });
}

test("a site behind a sign-in shows its icon, keeps it through a reload, and a link's menu opens a new tab", { timeout: 90_000 }, async () => {
  const { base, seen } = await startSite();
  const app = await launchApp({ mainProcess: true });
  await openBrowser(app, `${base}/enter`);
  await app.waitFor(`Boolean(document.querySelector('.browser-tab.active img[src^="data:image/svg+xml"]'))`, { what: "the site's icon in its tab" });
  expect(seen).toContain("/signal.svg true");
  await app.call("browser.command", "reload");
  await app.waitFor(async () => !(await front(app))?.loading, { what: "the reload" });
  expect((await front(app))?.favicon).toMatch(/^data:image\/svg/);

  // The desktop draws the menu, so it is caught as it opens and its item picked from there.
  await app.main(`(() => {
    const { Menu } = require("electron");
    Menu.prototype.popup = function () { globalThis.shownMenu = this; };
  })()`);
  await withPage(app, base, press("right", 60, 35));
  await app.waitFor(() => app.main<boolean>("Boolean(globalThis.shownMenu)"), { what: "the link's menu" });
  expect(await app.main("globalThis.shownMenu.items[0].label")).toBe("Open link in new tab");
  await app.main("globalThis.shownMenu.items[0].click()");
  await app.waitFor(async () => (await state(app)).tabs.some((tab) => tab.title === "Page Two"), { what: "the link in a new tab" });
  expect((await front(app))?.title).toBe("Home");

  // Ctrl+Shift+T brings a closed tab back.
  const two = (await state(app)).tabs.find((tab) => tab.title === "Page Two");
  await app.call("browser.closeTab", two?.id);
  await app.key("Ctrl+Shift+T");
  await app.waitFor(async () => (await front(app))?.url === `${base}/two`, { what: "the closed tab back" });

  // A sign-in window talks to the page that opened it, and closes itself.
  await app.call("browser.activateTab", (await state(app)).tabs[0].id);
  await withPage(app, `${base.slice(7)}/`, press("left", 60, 85));
  await app.waitFor(async () => (await state(app)).tabs[0].title === "Home: signed in", { what: "the sign-in window's word to the page" });
  await app.waitFor(async () => (await state(app)).tabs.length === 2, { what: "the sign-in window gone" });
  expect((await front(app))?.title).toBe("Home: signed in");
  expect(app.pageErrors).toEqual([]);
});

test("the address bar finds visited pages and open tabs from the keyboard", { timeout: 90_000 }, async () => {
  const { base } = await startSite();
  const app = await launchApp({ mainProcess: true });
  await openBrowser(app, `${base}/enter`);
  await app.call("browser.openUrl", `${base}/two`, { newTab: true });
  await app.waitFor(async () => (await front(app))?.title === "Page Two", { what: "the second tab" });
  await app.eval(`document.querySelector('[data-testid="browser-omnibox"]').focus()`);
  // Nothing typed yet: no list over the page.
  expect(await app.eval(`document.querySelector(".browser-suggestions")`)).toBeNull();
  await app.key("Ctrl+A");
  await app.type("home");
  await app.waitFor(`document.querySelectorAll('[role="option"]').length > 1`, { what: "the suggestions" });
  expect(await app.text(".browser-suggestions")).toContain("Go to tab");
  await app.key("ArrowDown");
  expect(await app.eval(`document.querySelectorAll('[role="option"]')[1].getAttribute("aria-selected")`)).toBe("true");
  await app.key("Enter");
  await app.waitFor(async () => (await front(app))?.title === "Home", { what: "the open tab picked from the list" });
  expect((await state(app)).tabs).toHaveLength(2);
  expect(app.pageErrors).toEqual([]);
});

test("the middle button dictates into a page's search box and the address bar, with the page in view all along", { timeout: 120_000 }, async () => {
  const { base } = await startSite();
  const app = await dictationApp();
  await openBrowser(app, `${base}/enter`);
  const host = `${base.slice(7)}/`;

  const listeningOverALivePage = async () => {
    await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the listening bar" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    const page = await withPage<{ visible: boolean; box: { x: number; y: number; width: number; height: number }; before: number; after: number }>(
      app,
      host,
      `const count = () => page.executeJavaScript("Number(ticks.textContent)");
       const before = await count();
       await new Promise((r) => setTimeout(r, 400));
       return { visible: view.getVisible(), box: view.getBounds(), before, after: await count() };`,
    );
    expect(page.visible).toBe(true);
    expect(page.after).toBeGreaterThan(page.before);
    expect(page.box.width).toBeGreaterThan(900);
    expect(page.box.height).toBeGreaterThan(500);
    expect(await app.eval(`document.querySelector(".browser-still")`)).toBeNull();
    // The bar is beside or above the page, not under it.
    const bar = await app.eval<{ left: number; top: number; right: number; bottom: number }>(`(() => { const r = document.querySelector(".listening").getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom }; })()`);
    const { box } = page;
    expect(bar.right <= box.x || bar.left >= box.x + box.width || bar.bottom <= box.y || bar.top >= box.y + box.height).toBe(true);
  };

  // A click over the search box starts it, another ends it.
  await withPage(app, host, press("middle", 100, 135));
  await listeningOverALivePage();
  await withPage(app, host, press("middle", 100, 135));
  await app.waitFor(async () => (await withPage<string>(app, host, `return page.executeJavaScript("search.value")`)) === "Lofi beats to code to", { what: "the words in the page's search box" });

  // The keys, held while the page has the keyboard.
  await withPage(app, host, `page.focus(); await page.executeJavaScript("search.value = ''; search.focus()"); page.sendInputEvent({ type: "keyDown", keyCode: "Space", modifiers: ["control", "shift"] }); return true;`);
  await listeningOverALivePage();
  // The window has the keyboard while they are held, so that is where they come up.
  expect(await app.eval("document.hasFocus()")).toBe(true);
  await app.key("Ctrl+Shift+Space");
  await app.waitFor(async () => (await withPage<string>(app, host, `return page.executeJavaScript("search.value")`)) === "Lofi beats to code to", { what: "the words dictated with the keys" });
  expect(await withPage<boolean>(app, host, "return page.isFocused()")).toBe(true);

  // Over the address bar the words are for it, in place of the page's address.
  const middle = `(() => { const box = document.querySelector('[data-testid="browser-omnibox"]'); for (const type of ["mousedown", "mouseup"]) box.dispatchEvent(new MouseEvent(type, { button: 1, bubbles: true, cancelable: true })); })()`;
  await app.eval(middle);
  await listeningOverALivePage();
  await app.eval(middle);
  await app.waitFor(`document.querySelector('[data-testid="browser-omnibox"]').value === "Lofi beats to code to"`, { what: "the words in the address bar" });
  expect(app.pageErrors).toEqual([]);
});

test("Code's side browser and a page under Viby's panel stay live while you talk", { timeout: 120_000 }, async () => {
  const { base } = await startSite();
  const app = await dictationApp();
  const host = `${base.slice(7)}/`;
  const live = async (what: string) => {
    await new Promise((resolve) => setTimeout(resolve, 600));
    const page = await withPage<{ visible: boolean; width: number; moved: boolean }>(
      app,
      host,
      `const count = () => page.executeJavaScript("Number(ticks.textContent)");
       const before = await count();
       await new Promise((r) => setTimeout(r, 400));
       return { visible: view.getVisible(), width: view.getBounds().width, moved: (await count()) > before };`,
    );
    expect(page, what).toMatchObject({ visible: true, moved: true });
    expect(page.width, what).toBeGreaterThan(300);
  };

  await openBrowser(app, `${base}/enter`);
  await app.key("Ctrl+Shift+O");
  await app.waitFor(`Boolean(document.querySelector(".switcher-scrim.beside"))`, { what: "Viby's panel beside the page" });
  await live("under Viby's panel");
  await app.key("Escape");
  await app.call("browser.closeTab");

  const folder = app.repo("dock", { "README.md": "dock\n" });
  await app.call("workspaces.add", folder);
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string }> }>("workspaces.list");
  await app.go("Code");
  await app.waitFor(`Boolean(document.querySelector(".code-view"))`, { what: "Code" });
  await app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:code-workbench", ${JSON.stringify({ kind: "browser-open", workspaceId: workspaces[0].id, url: `${base}/enter` })})`);
  await app.waitFor(async () => (await withPage<boolean>(app, host, "return view.getVisible()")) === true, { what: "the page in Code's side browser" });
  // The page has the pointer and no field in use there is meant: the search box takes the words.
  await withPage(app, host, press("middle", 100, 135));
  await app.waitFor(`Boolean(document.querySelector(".listening"))`, { what: "the listening bar" });
  await live("in Code's side browser");
  await withPage(app, host, press("middle", 100, 135));
  await app.waitFor(async () => (await withPage<string>(app, host, `return page.executeJavaScript("search.value")`)) === "Lofi beats to code to", { what: "the words in the side browser's page" });
  expect(app.pageErrors).toEqual([]);
});
