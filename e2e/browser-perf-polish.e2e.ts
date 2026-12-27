// Multi-tab Browser performance & everyday polish: Quick Tab Search (Ctrl+Shift+A), Bookmarks Bar
// (Ctrl+Alt+B), searchable & renameable bookmarks, Recently Closed picker, and sleep/memory controls.

import http from "node:http";
import { afterEach, expect, test } from "vitest";
import type { BrowserMemorySummary, BrowserState } from "../src/shared/api.js";
import { launchApp, type App } from "./driver/app.js";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
});

const LOCAL_PAGES: Record<string, string> = {
  "/alpha": "<!doctype html><title>Page ALPHA</title><body><h1>Page ALPHA</h1></body>",
  "/beta": "<!doctype html><title>Page BETA</title><body><h1>Page BETA</h1></body>",
  "/gamma": "<!doctype html><title>Page GAMMA</title><body><h1>Page GAMMA</h1></body>",
};

async function startLocalSite() {
  const server = http.createServer((req, res) => {
    const html = LOCAL_PAGES[req.url ?? ""] ?? "<!doctype html><title>Atlas Home</title><body><h1>Atlas Home</h1></body>";
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const state = (app: App) => app.call<BrowserState>("browser.state");

test("Quick Tab Search, Bookmarks Bar, bookmark search/rename, Recently Closed, and Sleep idle tabs now", { timeout: 90_000 }, async () => {
  const base = await startLocalSite();
  const app = await launchApp({ mainProcess: true });
  await app.main(`require("electron").BrowserWindow.getAllWindows()[0].setContentSize(1400, 900)`);
  await app.go("Browser");
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-view"]'))`, { what: "the Browser view" });

  // Open three tabs
  await app.call("browser.navigate", `${base}/alpha`);
  await app.waitFor(async () => (await state(app)).tabs[0]?.title === "Page ALPHA", { what: "tab alpha" });
  await app.call("browser.openUrl", `${base}/beta`, { newTab: true, activate: true });
  await app.waitFor(async () => (await state(app)).tabs.some((t) => t.title === "Page BETA"), { what: "tab beta" });
  await app.call("browser.openUrl", `${base}/gamma`, { newTab: true, activate: true });
  await app.waitFor(async () => (await state(app)).tabs.some((t) => t.title === "Page GAMMA"), { what: "tab gamma" });

  // Bookmark alpha & gamma, toggle Bookmarks Bar with Ctrl+Alt+B
  await app.call("browser.bookmarks.toggle", `${base}/alpha`);
  await app.call("browser.bookmarks.toggle", `${base}/gamma`);
  await app.key("Ctrl+Alt+B");
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-bookmarks-bar"]'))`, { what: "bookmarks bar visible" });
  expect(await app.eval(`document.querySelectorAll('.browser-bookmark-pill').length`)).toBe(2);

  // Search and rename a bookmark in the Bookmarks drawer
  await app.click({ name: "Bookmarks", role: "button", within: ".browser-toolbar" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-bookmarks-search"]'))`, { what: "bookmarks search input" });
  await app.eval(`(() => {
    const input = document.querySelector('[data-testid="browser-bookmarks-search"]');
    input.focus();
  })()`);
  await app.type("alpha");
  await app.waitFor(`document.querySelectorAll('.browser-drawer-row').length === 1`, { what: "filtered to alpha bookmark" });
  await app.click({ name: "Rename bookmark", role: "button", within: ".browser-drawer" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-bookmark-rename-input"]'))`, { what: "inline rename input" });
  await app.key("Ctrl+A");
  await app.type("Alpha Docs");
  await app.key("Enter");
  await app.waitFor(async () => (await state(app)).bookmarks.some((b) => b.title === "Alpha Docs"), { what: "renamed bookmark persisted" });
  await app.waitFor(async () => (await app.text('[data-testid="browser-bookmarks-bar"]')).includes("Alpha Docs"), { what: "renamed bookmark shown in bookmarks bar" });

  // Sleep idle tabs now via More menu and verify awake/sleeping counts + wake on activate
  const beforeMem = await app.call<BrowserMemorySummary>("browser.memory");
  expect(beforeMem.awakeTabs).toBeGreaterThanOrEqual(2);
  await app.click({ name: "More browser actions", role: "button", within: ".browser-toolbar" });
  await app.click({ name: "Sleep idle tabs now", role: "menuitem" });
  await app.waitFor(async () => (await state(app)).tabs.filter((t) => t.asleep).length === 2, { what: "two background tabs asleep" });
  await app.key("Escape");

  // Close Beta, then open Quick Tab Search (Ctrl+Shift+A) to see both open and recently closed tabs
  const betaTab = (await state(app)).tabs.find((t) => t.url.endsWith("/beta"));
  await app.call("browser.closeTab", betaTab?.id);
  await app.click({ name: "Search tabs", role: "button", within: ".browser-tabstrip" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-tab-search"]'))`, { what: "Quick Tab Search modal" });
  expect(await app.text('[data-testid="browser-tab-search"]')).toContain("Asleep");
  expect(await app.text('[data-testid="browser-tab-search"]')).toMatch(/recently closed/i);

  // Filter and reopen Beta from Quick Tab Search
  await app.type("beta");
  await app.waitFor(`document.querySelectorAll('.browser-tab-search-row').length === 1`, { what: "single closed Beta match" });
  await app.key("Enter");
  await app.waitFor(async () => (await state(app)).tabs.some((t) => t.url.endsWith("/beta")), { what: "Beta reopened from Quick Tab Search" });
  await app.waitFor(`!document.querySelector('[data-testid="browser-tab-search"]')`, { what: "Quick Tab Search closed" });

  // Open History drawer and verify Recently Closed section works
  const alphaTab = (await state(app)).tabs.find((t) => t.url.endsWith("/alpha"));
  await app.call("browser.closeTab", alphaTab?.id);
  await app.click({ name: "History", role: "button", within: ".browser-toolbar" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-recent-closed"]'))`, { what: "Recently closed in History drawer" });
  expect(await app.text('[data-testid="browser-recent-closed"]')).toContain("Page ALPHA");

  expect(app.pageErrors).toEqual([]);
});
