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
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

async function startSite() {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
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
