// Notifications over a live web page, in the Browser and in Code's side browser: they show above the
// site, work there, and the site is never resized, moved or left without the keys. And the new tab
// button, which follows the last tab and stays in reach when the strip is full.

import http from "node:http";
import { afterEach, expect, test } from "vitest";
import type { BrowserState, Workspace } from "../src/shared/api.js";
import { launchApp, type App } from "./driver/app.js";

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    await closed;
  }
});

/** A page that keeps count of every time it was resized or hidden. */
async function startSite() {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>Film</title><body style="margin:0;height:100vh;background:#1b3a4b"><script>
      window.moved = [];
      addEventListener("resize", () => moved.push("resize " + innerWidth + "x" + innerHeight));
      document.addEventListener("visibilitychange", () => moved.push(document.visibilityState));
    </script></body>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

type Seen = { site: { bounds: Electron.Rectangle; visible: boolean; at: number; moved: string[]; keys: boolean } | null; notes: Array<{ bounds: Electron.Rectangle; visible: boolean; at: number; text: string }> };

/** The site on screen and the notifications drawn over it, as the window holds them. */
const look = (app: App, site: string) =>
  app.main<Seen>(`(async () => {
    const views = require("electron").BrowserWindow.getAllWindows()[0].contentView.children;
    const seen = { site: null, notes: [] };
    for (const [at, view] of views.entries()) {
      const page = view.webContents;
      if (!page || page.isDestroyed()) continue;
      const shape = { bounds: view.getBounds(), visible: view.getVisible(), at };
      if (page.getURL().startsWith(${JSON.stringify(site)}) && shape.visible) seen.site = { ...shape, keys: page.isFocused(), moved: await page.executeJavaScript("window.moved") };
      else if (page.getURL() === "about:blank") seen.notes.push({ ...shape, text: await page.executeJavaScript("document.body.innerText") });
    }
    return seen;
  })()`);

const notify = (app: App, title: string, target: object = {}) =>
  app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:notice", ${JSON.stringify({ id: "note", title, body: "Its run is ready.", target })})`);

/** Waits for a notification saying `text` over the site, with the site as it was. */
async function overSite(app: App, site: string, text: string, before: NonNullable<Seen["site"]>) {
  const seen = await app.waitFor(
    async () => {
      const now = await look(app, site);
      return now.notes.some((note) => note.visible && note.text.includes(text)) ? now : null;
    },
    { what: `“${text}” over the page` },
  );
  const note = seen.notes.find((item) => item.text.includes(text))!;
  expect(seen.site?.bounds).toEqual(before.bounds);
  expect(seen.site?.moved).toEqual([]);
  expect(note.at).toBeGreaterThan(seen.site!.at);
  expect(note.bounds.height).toBeGreaterThan(30);
  expect(note.bounds.x + note.bounds.width).toBeLessThanOrEqual(1400);
  expect(note.bounds.y + note.bounds.height).toBeLessThanOrEqual(900);
  return { ...seen, note };
}

/** Clicks `name` in the notification over the page, with the real mouse events a person's click makes. */
const clickNote = (app: App, name: string) =>
  app.main(`(async () => {
    const views = require("electron").BrowserWindow.getAllWindows()[0].contentView.children;
    for (const { webContents: page } of views) {
      if (page.getURL() !== "about:blank") continue;
      const spot = await page.executeJavaScript(${JSON.stringify(`(() => { const box = [...document.querySelectorAll("button")].find((b) => (b.getAttribute("aria-label") || b.textContent).includes(${JSON.stringify(name)}))?.getBoundingClientRect(); return box && { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }; })()`)});
      if (!spot) continue;
      page.focus();
      page.sendInputEvent({ type: "mouseMove", ...spot });
      page.sendInputEvent({ type: "mouseDown", ...spot, button: "left", clickCount: 1 });
      page.sendInputEvent({ type: "mouseUp", ...spot, button: "left", clickCount: 1 });
      return true;
    }
    return false;
  })()`);

const settled = (app: App, site: string, what: string) =>
  app.waitFor(
    async () => {
      const { site: now } = await look(app, site);
      if (!now || now.bounds.width < 200 || now.bounds.height < 200) return null;
      // From here on, any resize is one a notification made.
      await app.main(`Promise.all(require("electron").webContents.getAllWebContents().filter((page) => page.getURL().startsWith(${JSON.stringify(site)})).map((page) => page.executeJavaScript("window.moved = []; 1")))`);
      return now;
    },
    { what },
  );

test("notifications show over the Browser's page without resizing it or taking the keys", { timeout: 120_000 }, async () => {
  const site = await startSite();
  const app = await launchApp({ mainProcess: true });
  await app.main(`require("electron").BrowserWindow.getAllWindows()[0].setContentSize(1400, 900)`);
  await app.go("Browser");
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-view"]'))`, { what: "the Browser" });
  await app.call("browser.navigate", site);
  await app.waitFor(async () => (await app.call<BrowserState>("browser.state")).tabs[0]?.title === "Film", { what: "the page" });
  const before = await settled(app, site, "the page on screen");
  await app.call("browser.focusPage");
  await app.waitFor(async () => (await look(app, site)).site?.keys, { what: "the page to have the keys" });

  await notify(app, "Tidier has finished");
  const one = await overSite(app, site, "Tidier has finished", before);
  expect(one.site?.keys).toBe(true);

  // Another beneath the first: the stack grows, the page doesn't notice.
  await notify(app, "Builder has finished");
  const two = await overSite(app, site, "Builder has finished", before);
  await app.waitFor(async () => (await look(app, site)).notes.some((note) => note.bounds.height > one.note.bounds.height + 30), { what: "both notifications to fit" });
  expect(two.notes).toHaveLength(1);

  // Dismissed with a click, the last one takes its window with it and the page has the keys again.
  for (const left of [1, 0]) {
    await clickNote(app, "Dismiss");
    await app.waitFor(async () => (await look(app, site)).notes.reduce((sum, note) => sum + note.text.split("has finished").length - 1, 0) === left, { what: `${left} left` });
  }
  await app.waitFor(async () => (await look(app, site)).notes.length === 0, { what: "the notifications to go" });
  await app.waitFor(async () => (await look(app, site)).site?.keys, { what: "the page to have the keys back" });

  // A reminder's card, at the top, and it answers there too.
  await app.call("reminders.save", { text: "Stretch your legs", due: new Date(Date.now() + 500).toISOString(), leads: [0] });
  await app.waitFor(async () => (await look(app, site)).notes.some((note) => note.text.includes("tretch your legs")), { what: "the reminder", timeoutMs: 40_000 });
  await overSite(app, site, "tretch your legs", before);
  await clickNote(app, "Done");
  await app.waitFor(async () => (await look(app, site)).notes.length === 0, { what: "the reminder to go" });

  // Open goes where it says, and off the page a notification is an ordinary one.
  await notify(app, "Look in Runs", { route: { view: "runs" } });
  await overSite(app, site, "Look in Runs", before);
  await notify(app, "Still here");
  await overSite(app, site, "Still here", before);
  await clickNote(app, "Open");
  await app.waitFor(async () => (await app.text(".toasts")).includes("Still here"), { what: "the other one in the window itself" });
  await app.waitFor(async () => (await look(app, site)).notes.length === 0, { what: "nothing left over the page" });
  expect(app.pageErrors).toEqual([]);
});

test("notifications over Code's side browser leave its page alone", { timeout: 120_000 }, async () => {
  const site = await startSite();
  const app = await launchApp({ mainProcess: true, size: { width: 1250, height: 900 } });
  await app.main(`require("electron").BrowserWindow.getAllWindows()[0].setContentSize(1250, 900)`);
  const { workspaces } = await app.call<{ workspaces: Workspace[] }>("workspaces.add", app.repo("film", { "README.md": "film\n" }));
  await app.call("workspaces.update", workspaces[0].id, { dockUrl: site });
  // Wide enough that no notification fits beside it.
  await app.eval(`localStorage.setItem("vf.code.side", JSON.stringify({ width: 900 }))`);
  await app.reload();
  await app.go("Code");
  await app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:code-workbench", ${JSON.stringify({ kind: "browser-open", workspaceId: workspaces[0].id, url: site })})`);
  const before = await settled(app, site, "the side browser's page on screen");
  await notify(app, "Tidier has finished");
  await overSite(app, site, "Tidier has finished", before);
  await clickNote(app, "Dismiss");
  await app.waitFor(async () => (await look(app, site)).notes.length === 0, { what: "the notification to go" });
  const after = (await look(app, site)).site;
  expect(after?.moved).toEqual([]);
  expect(after?.bounds).toEqual(before.bounds);
});

test("the new tab button follows the last tab, and stays in reach when the strip is full", { timeout: 90_000 }, async () => {
  const app = await launchApp();
  await app.go("Browser");
  const strip = () =>
    app.eval<{ tabs: number; lastTab: number; add: { left: number; right: number }; strip: number; scrolls: boolean }>(`(() => {
      const tabs = [...document.querySelectorAll(".browser-tab")];
      const box = (el) => el.getBoundingClientRect();
      const add = box(document.querySelector('[data-testid="browser-new-tab"]'));
      const list = document.querySelector(".browser-tabs-scroll");
      return { tabs: tabs.length, lastTab: tabs.length ? box(tabs.at(-1)).right : box(list).left, add: { left: add.left, right: add.right }, strip: box(document.querySelector(".browser-tabstrip")).right, scrolls: list.scrollWidth > list.clientWidth + 1 };
    })()`);
  const tabs = async (count: number) => {
    await app.waitFor(async () => (await strip()).tabs === count, { what: `${count} tabs` });
    return strip();
  };
  await app.waitFor(`Boolean(document.querySelector('[data-testid="browser-new-tab"]'))`, { what: "the new tab button" });
  const start = (await strip()).tabs;
  let last = await strip();
  for (const more of [1, 2, 3]) {
    await app.click({ name: "New tab", role: "button", within: ".browser-tabstrip" });
    const now = await tabs(start + more);
    expect(Math.abs(now.add.left - now.lastTab)).toBeLessThanOrEqual(1);
    expect(now.add.left).toBeGreaterThan(last.add.left);
    last = now;
  }
  await app.call("browser.closeTab");
  const fewer = await tabs(start + 2);
  expect(fewer.add.left).toBeLessThan(last.add.left);
  expect(Math.abs(fewer.add.left - fewer.lastTab)).toBeLessThanOrEqual(1);

  for (let n = 0; n < 20; n += 1) await app.call("browser.newTab");
  const full = await tabs(start + 22);
  expect(full.scrolls).toBe(true);
  expect(full.add.right).toBeLessThanOrEqual(full.strip);
  await app.click({ name: "New tab", role: "button", within: ".browser-tabstrip" });
  await tabs(start + 23);
});
