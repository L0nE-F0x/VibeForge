// End-to-end verification of smart terminal links: OSC 8 http(s) & file:// links, plain file paths,
// right-click 3-browser + file picker (without accidentally activating the link), side Quick Preview
// for Markdown/media, Reveal in Files panel, and Dock -> VibeForge Browser promotion.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { launchApp, type App } from "./driver/app.js";

const servers: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function startShowcaseServer(): Promise<string> {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>Morning Showcase</title><body><h1>Morning Showcase</h1><p>East Quay ready.</p></body>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  servers.push(server);
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}/reading.html`;
}

/** Coordinates for 0-based visual row and col inside the focused Code terminal's `.xterm-screen`. */
async function cellPoint(app: App, row: number, col: number): Promise<{ x: number; y: number }> {
  const point = await app.waitFor<{ x: number; y: number } | null>(
    `(() => {
      const host = document.querySelector(".stage .pane.focused .term-host");
      const screen = host?.querySelector(".xterm-screen");
      if (!host || !screen) return null;
      const rect = screen.getBoundingClientRect();
      const cols = Number(host.dataset.cols || 0);
      const rows = Number(host.dataset.rows || 0);
      if (rect.width <= 0 || rect.height <= 0 || cols <= 0 || rows <= 0) return null;
      const cellW = rect.width / cols;
      const cellH = rect.height / rows;
      return {
        x: Math.round(rect.left + cellW * (${col} + 0.5)),
        y: Math.round(rect.top + cellH * (${row} + 0.5)),
      };
    })()`,
    { what: `terminal cell (${row}, ${col}) coordinates` },
  );
  if (!point) throw new Error(`Could not measure terminal cell (${row}, ${col})`);
  return point;
}

async function hoverCell(app: App, row: number, col: number): Promise<{ x: number; y: number }> {
  // Move across a different cell inside `.xterm-screen` first so xterm 6's Linkifier always
  // sees a cell transition (its mouseleave listener clears `_currentLink` without clearing `_lastBufferCell`).
  const approach = await cellPoint(app, row + 4, col + 10);
  const point = await cellPoint(app, row, col);
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: approach.x, y: approach.y });
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: point.x, y: point.y });
  return point;
}

async function mouseClick(app: App, x: number, y: number, button: "left" | "right"): Promise<void> {
  const buttons = button === "right" ? 2 : 1;
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount: 1 });
}

test("routes terminal URLs via right-click 3-browser picker, opens OSC 8 file:// in Quick Preview, and reveals files in Files panel", { timeout: 120_000 }, async () => {
  const showcaseUrl = await startShowcaseServer();
  const wsDir = fs.mkdtempSync("/tmp/vf-e2e-links-");
  tempDirs.push(wsDir);
  const docsDir = path.join(wsDir, "docs");
  fs.mkdirSync(docsDir, { recursive: true });
  const planFile = path.join(docsDir, "joint-plan.md");
  fs.writeFileSync(planFile, "# Joint Completion Plan\n\nFive phases documented with Opus.\n");

  const app = await launchApp({
    engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [] }],
  });

  await app.call("workspaces.add", wsDir);
  await app.go("Code");
  await app.click({ name: "New terminal", role: "button", within: ".code-view" });
  await app.waitFor('Boolean(document.querySelector(".stage .pane.focused"))', { what: "focused Code pane" });

  // Find the live shell PTY in this workspace.
  const ptyId = await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string; kind: string }>>("live.list");
      return live.find((s) => s.kind === "shell")?.ptyId ?? null;
    },
    { what: "Code shell PTY", timeoutMs: 15_000 },
  );
  await app.terminal(ptyId).waitForText("$", 15_000);

  // Print deterministic OSC 8 HTTP link, OSC 8 file:// link with custom title, and plain file path at top rows.
  const cmd = [
    `printf '\\033[2J\\033[H'`,
    `printf '\\033]8;;${showcaseUrl}\\007Open the morning showcase\\033]8;;\\007\\r\\n'`,
    `printf '\\033]8;;file://${planFile}\\007the joint completion plan\\033]8;;\\007\\r\\n'`,
    `printf 'docs/joint-plan.md\\r\\n'`,
    `printf 'LINKS_READY\\r\\n'`,
  ].join("; ");
  await app.call("pty.write", ptyId, `${cmd}\r`);
  await app.terminal(ptyId).waitForText("LINKS_READY", 15_000);

  // 1. Right-click the OSC 8 HTTP link on row 0: must open 3-browser context menu without navigating away.
  const httpPoint = await hoverCell(app, 0, 5);
  await app.waitFor('Boolean(document.querySelector(".tooltip"))', { what: "URL hover pointer tooltip" });
  await mouseClick(app, httpPoint.x, httpPoint.y, "right");
  await app.waitFor('Boolean(document.querySelector(".term-context-menu [role=menuitem]"))', {
    what: "terminal URL right-click context menu",
  });

  const urlMenuText = await app.text(".term-context-menu");
  expect(urlMenuText).toContain("Open in side browser");
  expect(urlMenuText).toContain("Open in VibeForge Browser");
  expect(urlMenuText).toContain("Open in background Browser tab");
  expect(urlMenuText).toContain("Open in system browser");
  expect(urlMenuText).toContain("Copy link");
  // Still on Code view before choosing an option.
  expect(await app.eval<boolean>('Boolean(document.querySelector(".code-view"))')).toBe(true);

  // Pick "Open in VibeForge Browser" from the right-click menu.
  await app.click({ name: "Open in VibeForge Browser", role: "menuitem", within: ".term-context-menu" });
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-view\\"]"))', {
    what: "switched to dedicated Browser view",
  });
  await app.waitFor(
    async () => (await app.call<{ tabs: Array<{ title: string; url: string }> }>("browser.state")).tabs.some((t) => t.title === "Morning Showcase"),
    { what: "Morning Showcase loaded in Browser view", timeoutMs: 15_000 },
  );

  // 2. Return to Code, left-click the local HTTP link -> opens Code Side Browser (Dock), then promote to Browser tab.
  await app.go("Code");
  await app.waitFor('Boolean(document.querySelector(".stage .pane.focused .xterm-screen"))', { what: "Code view active again" });
  const httpPoint2 = await hoverCell(app, 0, 5);
  await app.waitFor('Boolean(document.querySelector(".tooltip"))', { what: "URL hover pointer tooltip after returning to Code" });
  await mouseClick(app, httpPoint2.x, httpPoint2.y, "left");
  await app.waitFor(
    async () => {
      const ws = await app.call<{ workspaces: Array<{ dockUrl: string }> }>("workspaces.list");
      return ws.workspaces.some((w) => w.dockUrl === showcaseUrl);
    },
    { what: "local URL opened in Code side browser dock", timeoutMs: 10_000 },
  );
  await app.waitFor('Boolean(document.querySelector(".side-panel .dock-bar"))', { what: "Code side browser dock toolbar" });
  await app.click({ name: "Open in VibeForge Browser", role: "button", within: ".side-panel .dock-bar" });
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"browser-view\\"]"))', {
    what: "promoted side browser URL to dedicated Browser view",
  });
  await app.go("Code");
  await app.waitFor('Boolean(document.querySelector(".stage .pane.focused .xterm-screen"))', { what: "Code view active for file link test" });

  // 3. Left-click the OSC 8 file:// link ("the joint completion plan") on row 1 -> opens Side Quick Preview.
  const oscFilePoint = await hoverCell(app, 1, 6);
  await app.waitFor(
    'Boolean(document.querySelector(".tooltip")?.textContent?.includes("joint-plan.md"))',
    { what: "OSC 8 file link hover tooltip resolving joint-plan.md" },
  );
  await mouseClick(app, oscFilePoint.x, oscFilePoint.y, "left");
  await app.waitFor(
    'Boolean(document.querySelector(".preview-prose")?.textContent?.includes("Joint Completion Plan"))',
    { what: "Markdown Quick Preview in Code side panel" },
  );
  expect(await app.text(".preview-prose")).toContain("Five phases documented with Opus.");

  // 4. Right-click the plain relative file path on row 2 -> context menu -> Reveal in Files panel.
  const plainPathPoint = await hoverCell(app, 2, 6);
  await app.waitFor(
    'Boolean(document.querySelector(".tooltip")?.textContent?.includes("joint-plan.md"))',
    { what: "plain file path hover tooltip" },
  );
  await mouseClick(app, plainPathPoint.x, plainPathPoint.y, "right");
  await app.waitFor('Boolean(document.querySelector(".term-context-menu [role=menuitem]"))', {
    what: "file link right-click context menu",
  });
  const fileMenuText = await app.text(".term-context-menu");
  expect(fileMenuText).toContain("Open in Viewer");
  expect(fileMenuText).toContain("Open in default app");
  expect(fileMenuText).toContain("Show in file manager");
  expect(fileMenuText).toContain("Reveal in Files panel");
  expect(fileMenuText).toContain("Copy path");

  await app.click({ name: "Reveal in Files panel", role: "menuitem", within: ".term-context-menu" });
  await app.waitFor(
    `Boolean(document.querySelector('.tree-row.is-revealed[data-path="${planFile}"]'))`,
    { what: "joint-plan.md auto-expanded and highlighted in Files panel", timeoutMs: 10_000 },
  );
});
