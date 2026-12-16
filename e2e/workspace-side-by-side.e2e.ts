// Watching multiple workspaces side by side in Code: Ctrl+Click to toggle, right-click menu to
// open/remove, Select mode + right-click to open picked workspaces together, focusing/cycling panes
// across columns, and returning to single view without stopping running terminals.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Live = { ptyId: string; kind: string; workspaceId?: string | null };
const shellsIn = async (app: App, workspaceId: string) => (await app.call<Live[]>("live.list")).filter((s) => s.kind === "shell" && s.workspaceId === workspaceId);

/** Coordinates of a workspace row in the sidebar, by its visible title. */
async function rowPoint(app: App, title: string): Promise<{ x: number; y: number }> {
  return await app.waitFor(
    `(() => {
      const row = [...document.querySelectorAll(".workspace-row")].find((el) => el.querySelector(".row-title")?.textContent?.trim() === ${JSON.stringify(title)});
      if (!row) return null;
      const b = row.getBoundingClientRect();
      return b.width > 0 && b.height > 0 ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null;
    })()`,
    { what: `workspace row ${title}` },
  );
}

/** Real mouse click on a workspace row, optionally holding Ctrl or using the right mouse button. */
async function clickRow(app: App, title: string, opts: { ctrl?: boolean; right?: boolean } = {}) {
  const { x, y } = await rowPoint(app, title);
  const button = opts.right ? "right" : "left";
  const buttons = opts.right ? 2 : 1;
  // CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
  const modifiers = opts.ctrl ? 2 : 0;
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, modifiers, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, modifiers, clickCount: 1 });
}

/** Visible workspace ids in reading order, independent of sidebar order. */
const visibleColumns = (app: App) =>
  app.eval<string[]>(`(() => {
    const cols = [...document.querySelectorAll(".workspace-col[data-workspace-col]")].filter((el) => el.getClientRects().length > 0);
    cols.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    return cols.map((el) => el.getAttribute("data-workspace-col"));
  })()`);

/** Click into the first terminal inside a workspace column so typing reaches its shell. */
async function focusColumnTerminal(app: App, workspaceId: string) {
  const point = await app.waitFor<{ x: number; y: number } | null>(
    `(() => {
      const col = document.querySelector('.workspace-col[data-workspace-col="${workspaceId}"]');
      const term = col?.querySelector(".term");
      const screen = term?.querySelector(".xterm-screen");
      if (!term || !screen) return null;
      const b = term.getBoundingClientRect();
      return b.width > 40 && b.height > 40 ? { x: b.left + b.width / 2, y: b.top + b.height / 2 } : null;
    })()`,
    { what: `terminal in workspace ${workspaceId}` },
  );
  const { x, y } = point!;
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await app.waitFor(
    `document.activeElement?.closest('.workspace-col[data-workspace-col="${workspaceId}"]') !== null && document.activeElement?.classList.contains("xterm-helper-textarea")`,
    { what: `terminal in ${workspaceId} to take focus` },
  );
}

test("view two workspaces side by side via Ctrl+Click, right-click menu, and Select mode", async () => {
  const app = await launchApp({ size: { width: 1400, height: 860 } });
  const alphaDir = path.join(app.paths.home, "Projects", "alpha");
  const betaDir = path.join(app.paths.home, "Projects", "beta");
  const gammaDir = path.join(app.paths.home, "Projects", "gamma");
  for (const dir of [alphaDir, betaDir, gammaDir]) fs.mkdirSync(dir, { recursive: true });

  await app.call("workspaces.add", alphaDir);
  await app.call("workspaces.add", betaDir);
  const added = await app.call<{ workspaces: Array<{ id: string; name: string; path: string }> }>("workspaces.add", gammaDir);
  const idOf = (dir: string) => added.workspaces.find((w) => w.path === dir)!.id;
  const alphaId = idOf(alphaDir);
  const betaId = idOf(betaDir);
  const gammaId = idOf(gammaDir);

  await app.go("Code");

  // Start a live shell in alpha and in beta so both have running terminals.
  await clickRow(app, "alpha");
  await app.waitFor(async () => (await visibleColumns(app)).join() === alphaId, { what: "alpha to open" });
  await app.click({ name: "New terminal", role: "button", within: `.workspace-col[data-workspace-col="${alphaId}"]` });
  const [alphaShell] = await app.waitFor(async () => ((await shellsIn(app, alphaId)).length === 1 ? await shellsIn(app, alphaId) : null), { what: "alpha's shell" });
  await app.terminal(alphaShell.ptyId).waitForText("$");
  await focusColumnTerminal(app, alphaId);
  await app.type("echo from alpha | tr a-z A-Z\n");
  await app.terminal(alphaShell.ptyId).waitForText("FROM ALPHA");

  await clickRow(app, "beta");
  await app.waitFor(async () => (await visibleColumns(app)).join() === betaId, { what: "beta to open" });
  await app.click({ name: "New terminal", role: "button", within: `.workspace-col[data-workspace-col="${betaId}"]` });
  const [betaShell] = await app.waitFor(async () => ((await shellsIn(app, betaId)).length === 1 ? await shellsIn(app, betaId) : null), { what: "beta's shell" });
  await app.terminal(betaShell.ptyId).waitForText("$");
  await focusColumnTerminal(app, betaId);
  await app.type("echo from beta | tr a-z A-Z\n");
  await app.terminal(betaShell.ptyId).waitForText("FROM BETA");

  // 1. Ctrl+Click alpha while viewing beta -> both visible side by side (beta left, alpha right).
  await clickRow(app, "alpha", { ctrl: true });
  await app.waitFor(async () => (await visibleColumns(app)).join() === `${betaId},${alphaId}`, { what: "beta and alpha side by side" });
  expect(await app.eval<number>(`document.querySelectorAll(".ws-divider").length`)).toBe(1);
  // Both shells stayed alive with their output intact.
  expect(await app.terminal(alphaShell.ptyId).read()).toContain("FROM ALPHA");
  expect(await app.terminal(betaShell.ptyId).read()).toContain("FROM BETA");

  // 2. Focus alpha's terminal, type, then Ctrl+Shift+] cycles focus across into beta's terminal.
  await focusColumnTerminal(app, alphaId);
  await app.type("echo alpha split | tr a-z A-Z\n");
  await app.terminal(alphaShell.ptyId).waitForText("ALPHA SPLIT");
  await app.key("Ctrl+Shift+]");
  await app.waitFor(
    `document.querySelector('.workspace-col[data-workspace-col="${betaId}"].is-focused') !== null`,
    { what: "Ctrl+Shift+] to focus beta column" },
  );
  await app.type("echo beta split | tr a-z A-Z\n");
  await app.terminal(betaShell.ptyId).waitForText("BETA SPLIT");

  // 3. Remove beta from side by side -> returns to single view on alpha without killing beta's shell.
  await app.click({ name: "Remove from side by side", role: "button", within: `.workspace-col[data-workspace-col="${betaId}"] .workspace-col-head` });
  await app.waitFor(async () => (await visibleColumns(app)).join() === alphaId, { what: "single view on alpha" });
  expect((await shellsIn(app, betaId)).map((s) => s.ptyId)).toEqual([betaShell.ptyId]);

  // 4. Right-click beta -> "Open side by side" brings both back side by side (alpha left, beta right).
  await clickRow(app, "beta", { right: true });
  await app.click({ name: /Open side by side/, role: "menuitem" });
  await app.waitFor(async () => (await visibleColumns(app)).join() === `${alphaId},${betaId}`, { what: "alpha and beta side by side from menu" });

  // 5. Switch to gamma alone, then use Select mode + right-click to open alpha and beta together.
  await clickRow(app, "gamma");
  await app.waitFor(async () => (await visibleColumns(app)).join() === gammaId, { what: "single view on gamma" });
  await app.click({ name: /Select several/, role: "button" });
  await clickRow(app, "alpha");
  await clickRow(app, "beta");
  await clickRow(app, "beta", { right: true });
  await app.click({ name: /Open side by side/, role: "menuitem" });
  await app.waitFor(async () => (await visibleColumns(app)).join() === `${alphaId},${betaId}`, { what: "alpha and beta side by side from Select mode" });

  // Single view button in the toolbar exits side-by-side cleanly.
  await app.click({ name: "Single view", role: "button" });
  await app.waitFor(async () => (await visibleColumns(app)).length === 1, { what: "Single view to collapse split" });

  expect(app.pageErrors).toEqual([]);
});

test("four branches of one project fit in Code and a fifth leaves the four terminals alone", async () => {
  const app = await launchApp({ size: { width: 1280, height: 800 } });
  const project = app.repo("weather", { "README.md": "Forecast\n" });
  const names = ["weather", "wind", "rain", "snow", "fog"];
  const ids: string[] = [];
  for (const name of names) {
    const dir = path.join(path.dirname(project), name);
    if (dir !== project) app.git(project, "worktree", "add", "-q", "-b", name, dir);
    const { lastWorkspaceId: id } = await app.call<{ lastWorkspaceId: string }>("workspaces.add", dir);
    ids.push(id);
    await app.call("layouts.save", id, { kind: "pane", id: `pane-${name}`, launch: { type: "shell" } });
  }
  await app.call("workspaces.select", ids[0]);
  await app.go("Code");
  await app.waitFor(async () => (await visibleColumns(app)).join() === ids[0], { what: "weather alone" });
  for (const name of names.slice(1, 4)) await clickRow(app, name, { ctrl: true });
  await app.waitFor(`document.querySelectorAll(".workspace-col-head").length === 4`, { what: "four workspaces" });
  const terminals = await app.waitFor(async () => {
    const live = await app.call<Live[]>("live.list");
    return live.length === 4 ? live : null;
  }, { what: "four live shells" });
  for (const shell of terminals) await app.terminal(shell.ptyId).waitForText("$");
  await clickRow(app, "fog", { ctrl: true });
  await app.waitFor(`document.querySelector(".toasts")?.innerText.includes("Up to 4 workspaces")`, { what: "the four-workspace limit" });
  expect(await app.eval(`[...document.querySelectorAll(".workspace-row[data-split-slot]")].map(row => row.dataset.splitSlot).sort()`)).toEqual(["1", "2", "3", "4"]);
  const bounds = () => app.eval<DOMRect[]>(`[...document.querySelectorAll(".workspace-col-head")]
    .sort((a,b) => Number(a.firstChild.textContent) - Number(b.firstChild.textContent))
    .map(head => head.parentElement.getBoundingClientRect().toJSON())`);
  const [a, b, c, d] = await bounds();
  expect([a.top, c.top, a.left, b.left]).toEqual([b.top, d.top, c.left, d.left]);
  expect(b.left).toBeGreaterThanOrEqual(a.right);
  expect(c.top).toBeGreaterThanOrEqual(a.bottom);
  expect(d.right).toBeLessThanOrEqual(1280);
  expect(d.bottom).toBeLessThanOrEqual(800);
  expect(await visibleColumns(app)).toEqual(ids.slice(0, 4));
  expect(await app.text(".ws-count")).toBe("4/4");

  // Drag each divider away from the crossing, then restore that axis with a double-click.
  for (const horizontal of [true, false]) {
    const x = horizontal ? a.left + 40 : a.right + 0.5;
    const y = horizontal ? a.bottom + 0.5 : a.top + 80;
    const moved = { x: horizontal ? x : x + 36, y: horizontal ? y + 36 : y };
    const axis = horizontal ? "height" : "width";
    await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
    await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...moved, button: "left", buttons: 1 });
    await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...moved, button: "left", buttons: 0, clickCount: 1 });
    await app.waitFor(async () => (await bounds())[0][axis] > a[axis] + 30, { what: `increase ${axis}` });
    await app.send("Input.dispatchMouseEvent", { type: "mousePressed", ...moved, button: "left", buttons: 1, clickCount: 2 });
    await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...moved, button: "left", buttons: 0, clickCount: 2 });
    await app.waitFor(async () => (await bounds())[0][axis] === a[axis], { what: `restore ${axis}` });
  }
  await app.click({ name: "Show workspaces in one row", role: "button" });
  await app.waitFor(async () => (await bounds()).every((box) => box.top === a.top), { what: "four columns" });
  await app.click({ name: "Show workspaces in a grid", role: "button" });
  await app.waitFor(async () => (await bounds())[3].top === d.top, { what: "grid restored" });
  await focusColumnTerminal(app, ids[3]);
  await app.type("echo lower right | tr a-z A-Z\n");
  await app.terminal(terminals.find((s) => s.workspaceId === ids[3])!.ptyId).waitForText("LOWER RIGHT");
  await app.key("Ctrl+Shift+]");
  await app.waitFor(`document.querySelector('.workspace-col.is-focused')?.dataset.workspaceCol === "${ids[0]}"`, { what: "cycle from fourth to first" });

  // On a narrow desktop tile the strip still identifies all four, with no need to pan.
  await app.send("Emulation.setDeviceMetricsOverride", { width: 520, height: 690, mobile: false, deviceScaleFactor: 1 });
  await app.waitFor(`document.querySelectorAll(".strip-item .ws-split-badge").length === 4`, { what: "four numbered strip buttons" });
  expect((await bounds())[3].right).toBeLessThanOrEqual(520);
  await app.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, mobile: false, deviceScaleFactor: 1 });
  await clickRow(app, "wind", { ctrl: true });
  await app.waitFor(`document.querySelectorAll(".workspace-col-head").length === 3`, { what: "three workspaces" });
  const [left, right, bottom] = await bounds();
  expect(bottom.left).toBe(left.left);
  expect(bottom.right).toBe(right.right);
  expect(bottom.top).toBeGreaterThanOrEqual(left.bottom);
  await app.click({ name: "Single view", role: "button" });
  await app.waitFor(async () => (await visibleColumns(app)).join() === ids[0], { what: "back to weather" });
  expect((await app.call<Live[]>("live.list")).map((s) => s.ptyId).sort()).toEqual(terminals.map((s) => s.ptyId).sort());
  expect(app.pageErrors).toEqual([]);
});
