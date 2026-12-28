// Collapsed Workspaces sidebar in Code: active filters, sorting, grouping, search and category tabs
// survive collapse/expand and narrow-stage transitions, and every applicable workspace context-menu
// action works via right-click and keyboard (Shift+F10 / ContextMenu / F2), positioned cleanly beside
// the strip without clipping or leaking keys into live terminals.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Live = { ptyId: string; kind: string; workspaceId?: string | null };
type WorkspaceListResult = { workspaces: Array<{ id: string; name: string; path: string; muted?: boolean; categories?: string[] }> };
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };

const resize = (app: App, width: number, height: number) =>
  app.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });

const shellsIn = async (app: App, workspaceId: string) =>
  (await app.call<Live[]>("live.list")).filter((session) => session.kind === "shell" && session.workspaceId === workspaceId);

const expandedTitles = (app: App) =>
  app.eval<string[]>(`[...document.querySelectorAll(".list-scroll .workspace-row .row-title")].map((el) => el.textContent?.trim() ?? "")`);

const stripWorkspaceIds = (app: App) =>
  app.eval<string[]>(`[...document.querySelectorAll(".list-strip .strip-item[data-workspace-id]")].map((el) => el.getAttribute("data-workspace-id") ?? "")`);

const visibleColumns = (app: App) =>
  app.eval<string[]>(`(() => {
    const cols = [...document.querySelectorAll(".workspace-col[data-workspace-col]")].filter((el) => el.getClientRects().length > 0);
    cols.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
    return cols.map((el) => el.getAttribute("data-workspace-col") ?? "");
  })()`);

async function rightClickStripItem(app: App, workspaceId: string): Promise<Rect> {
  const rect = await app.waitFor<Rect | null>(
    `(() => {
      const el = document.querySelector('.list-strip .strip-item[data-workspace-id="${workspaceId}"]');
      if (!el) return null;
      el.scrollIntoView({ block: "center" });
      const b = el.getBoundingClientRect();
      return b.width > 0 && b.height > 0 ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height } : null;
    })()`,
    { what: `collapsed strip item ${workspaceId}` },
  );
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "right", buttons: 2, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "right", buttons: 0, clickCount: 1 });
  return rect;
}

async function waitForMenuBox(app: App): Promise<Rect> {
  return await app.waitFor<Rect | null>(
    `(() => {
      const popover = document.querySelector(".popover");
      const menu = popover?.querySelector('[role="menu"]');
      if (!popover || !menu) return null;
      if (getComputedStyle(popover).visibility === "hidden") return null;
      if (popover.getAnimations().some((anim) => anim.playState === "running")) return null;
      const b = popover.getBoundingClientRect();
      return b.width > 0 && b.height > 0 ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom, width: b.width, height: b.height } : null;
    })()`,
    { what: "visible context menu popover" },
  );
}

function assertMenuInViewport(menu: Rect, viewport: { width: number; height: number }): void {
  expect(menu.left).toBeGreaterThanOrEqual(8 - 0.5);
  expect(menu.top).toBeGreaterThanOrEqual(8 - 0.5);
  expect(menu.right).toBeLessThanOrEqual(viewport.width - 8 + 0.5);
  expect(menu.bottom).toBeLessThanOrEqual(viewport.height - 8 + 0.5);
}

async function dispatchSpecialKey(
  app: App,
  spec: { key: string; code: string; vk: number; modifiers?: number },
): Promise<void> {
  const modifiers = spec.modifiers ?? 0;
  await app.send("Input.dispatchKeyEvent", {
    type: "rawKeyDown",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    modifiers,
  });
  await app.send("Input.dispatchKeyEvent", {
    type: "keyUp",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.vk,
    modifiers,
  });
}

async function focusColumnTerminal(app: App, workspaceId: string): Promise<void> {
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
  await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x: point.x, y: point.y, button: "left", buttons: 1, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: point.x, y: point.y, button: "left", buttons: 0, clickCount: 1 });
  await app.waitFor(
    `document.activeElement?.closest('.workspace-col[data-workspace-col="${workspaceId}"]') !== null && document.activeElement?.classList.contains("xterm-helper-textarea")`,
    { what: `terminal in ${workspaceId} to focus` },
  );
}

test("collapsed Workspaces sidebar preserves filters/sorting/grouping and supports full context menus", { timeout: 120_000 }, async () => {
  const app = await launchApp({
    size: { width: 1400, height: 900 },
    standins: { claude: { turns: [{ say: ["Done."] }] } },
  });

  // Seed four git workspaces across two parent folders (~/Projects/Apps vs ~/Projects/Work),
  // with controlled clean/dirty states and branches so parent grouping visibly reorders alpha-two before alpha-one.
  const workParent = path.join(app.paths.home, "Projects", "Work");
  const appsParent = path.join(app.paths.home, "Projects", "Apps");
  fs.mkdirSync(workParent, { recursive: true });
  fs.mkdirSync(appsParent, { recursive: true });
  const zetaDir = app.repo(path.join("Work", "zeta-core"), { "README.md": "zeta\n" });
  app.git(zetaDir, "branch", "feature-z");
  const alphaOneDir = app.repo(path.join("Work", "alpha-one"), { "README.md": "alpha one\n" });
  fs.writeFileSync(path.join(alphaOneDir, "README.md"), "alpha one dirty\n");

  const alphaTwoDir = app.repo(path.join("Apps", "alpha-two"), { "README.md": "alpha two\n" });
  fs.writeFileSync(path.join(alphaTwoDir, "UNTRACKED.txt"), "dirty\n");
  const betaDir = app.repo(path.join("Apps", "beta-docs"), { "README.md": "beta\n" });

  await app.call("workspaces.add", zetaDir);
  await app.call("workspaces.add", alphaOneDir);
  await app.call("workspaces.add", alphaTwoDir);
  const listed = await app.call<WorkspaceListResult>("workspaces.add", betaDir);
  const idOf = (dir: string) => listed.workspaces.find((w) => w.path === dir)!.id;
  const zetaId = idOf(zetaDir);
  const alphaOneId = idOf(alphaOneDir);
  const alphaTwoId = idOf(alphaTwoDir);
  const betaId = idOf(betaDir);

  const { category: workCat } = await app.call<{ category: { id: string } }>("workspaces.addCategory", "Work");
  const { category: gamesCat } = await app.call<{ category: { id: string } }>("workspaces.addCategory", "Games");
  await app.call("workspaces.setCategory", [zetaId, alphaOneId], workCat.id, true);
  await app.call("workspaces.setCategory", [alphaTwoId], gamesCat.id, true);

  await app.call("agents.save", { name: "Ada", brief: "Helper agent.", engine: "claude", places: [alphaOneDir] });

  await app.go("Code");
  await app.waitFor(`document.querySelectorAll(".list-scroll .workspace-row").length === 4`, { what: "all 4 workspaces listed" });

  // Open alpha-one and start a real terminal so we verify live terminal survival and zero Escape/Arrow leakage.
  await app.click({ name: /alpha-one/, within: ".list-scroll" });
  await app.waitFor(async () => (await visibleColumns(app)).join() === alphaOneId, { what: "alpha-one open" });
  await app.click({ name: "New terminal", role: "button", within: `.workspace-col[data-workspace-col="${alphaOneId}"]` });
  const [alphaShell] = await app.waitFor(async () => {
    const shells = await shellsIn(app, alphaOneId);
    return shells.length === 1 ? shells : null;
  }, { what: "alpha-one shell" });
  await app.terminal(alphaShell.ptyId).waitForText("$");
  await focusColumnTerminal(app, alphaOneId);
  await app.type("echo STRIP_READY | tr a-z A-Z\n");
  await app.terminal(alphaShell.ptyId).waitForText("STRIP_READY");

  // ------------------------------------------------------------------ Issue 1: Filters, sorting, grouping, search & category parity
  // Wait for git dirty indicators to load before applying the dirty filter.
  await app.waitFor(`document.querySelectorAll(".list-scroll .git-dirty-mark").length === 2`, { what: "git dirty marks on alpha-one and alpha-two" });

  // Apply filter: Uncommitted changes + Sort by name.
  await app.click({ name: /Filter and sort/, within: ".list-tools" });
  await app.click({ name: /Uncommitted changes/, role: "menuitem", within: ".popover" });
  await app.click({ name: "Sort by name", role: "menuitem", within: ".popover" });
  await app.key("Escape");
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-one,alpha-two", { what: "expanded list filtered to dirty & sorted by name" });

  // 1) Manual collapse -> expand -> Ctrl+Shift+B collapse -> Ctrl+Shift+B expand.
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).join(",") === `${alphaOneId},${alphaTwoId}`, { what: "collapsed strip matches dirty + name sort" });

  // Optional screenshot capture of filtered/sorted collapsed strip with open context menu.
  if (process.env.E2E_CAPTURE_SCREENSHOT) {
    const shotStrip = await rightClickStripItem(app, alphaTwoId);
    const shotMenu = await waitForMenuBox(app);
    assertMenuInViewport(shotMenu, { width: 1400, height: 900 });
    expect(shotMenu.left).toBeGreaterThanOrEqual(shotStrip.right);
    const { data } = await app.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
    fs.mkdirSync(path.dirname(process.env.E2E_CAPTURE_SCREENSHOT), { recursive: true });
    fs.writeFileSync(process.env.E2E_CAPTURE_SCREENSHOT, Buffer.from(data, "base64"));
    await app.key("Escape");
    await app.waitFor(`!document.querySelector(".popover")`, { what: "screenshot menu closed" });
  }

  await app.click({ name: "Show the panel", within: ".strip-head" });
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-one,alpha-two", { what: "expanded list preserved after manual expand" });
  expect(await app.text(".list-tools")).toContain("Uncommitted changes");
  expect(await app.text(".list-tools")).toContain("Name");

  await app.key("Ctrl+Shift+B");
  await app.waitFor(async () => (await stripWorkspaceIds(app)).join(",") === `${alphaOneId},${alphaTwoId}`, { what: "collapsed strip preserved via Ctrl+Shift+B" });
  await app.key("Ctrl+Shift+B");
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-one,alpha-two", { what: "expanded list preserved via Ctrl+Shift+B" });

  // 2) Search query parity + 0-match empty collapsed strip state.
  await app.click({ name: "Search workspaces", role: "textbox", within: ".list-tools" });
  await app.type("two");
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-two", { what: "expanded search narrows to alpha-two" });
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).join(",") === alphaTwoId, { what: "collapsed strip respects search query" });
  await app.click({ name: "Show the panel", within: ".strip-head" });

  await app.click({ name: "Search workspaces", role: "textbox", within: ".list-tools" });
  await app.type("zzzzz");
  await app.waitFor(`document.querySelectorAll(".list-scroll .workspace-row").length === 0`, { what: "expanded 0-match state" });
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  await app.waitFor(
    `document.querySelectorAll(".list-strip .strip-item[data-workspace-id]").length === 0 && Boolean(document.querySelector('.list-strip .strip-item[aria-label="Add a workspace"]'))`,
    { what: "collapsed 0-match strip keeps Add button cleanly" },
  );
  await app.click({ name: "Show the panel", within: ".strip-head" });
  await app.click({ name: "Clear search", within: ".list-tools" });
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-one,alpha-two", { what: "clearing search restores dirty matches" });

  // 3) Category tab + dirty filter parity when collapsed.
  await app.click({ name: /Work/, role: "tab", within: ".ws-tabs" });
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-one", { what: "Work tab + dirty narrows to alpha-one" });
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).join(",") === alphaOneId, { what: "collapsed strip respects Work tab + dirty filter" });
  await app.click({ name: "Show the panel", within: ".strip-head" });
  await app.click({ name: /All/, role: "tab", within: ".ws-tabs" });

  // 4) Group by parent folder + narrow-stage auto-collapse / floating panel transition.
  await app.click({ name: /Filter and sort/, within: ".list-tools" });
  await app.click({ name: "Group by parent folder", role: "menuitem", within: ".popover" });
  await app.key("Escape");
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-two,alpha-one", { what: "parent grouping orders ~/Projects/Apps before ~/Projects" });

  await resize(app, 800, 700);
  await app.waitFor(
    async () =>
      (await app.eval<boolean>(`Boolean(document.querySelector(".list-panel.is-collapsed"))`)) &&
      (await stripWorkspaceIds(app)).join(",") === `${alphaTwoId},${alphaOneId}`,
    { what: "narrow stage auto-collapses while preserving group/filter/sort order" },
  );
  await app.click({ name: "Show the panel", within: ".strip-head" });
  await app.waitFor(`Boolean(document.querySelector(".list-panel.is-floating"))`, { what: "floating panel opens on narrow stage" });
  expect(await expandedTitles(app)).toEqual(["alpha-two", "alpha-one"]);
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".list-panel.is-floating")`, { what: "floating panel closes on Escape" });
  await resize(app, 1400, 900);
  await app.waitFor(`!document.querySelector(".list-panel.is-collapsed")`, { what: "wide stage restores expanded panel" });
  expect(await expandedTitles(app)).toEqual(["alpha-two", "alpha-one"]);
  expect(await app.terminal(alphaShell.ptyId).read()).toContain("STRIP_READY");

  // ------------------------------------------------------------------ Issue 2: Collapsed context menus, positioning, keyboard & actions
  // Reset filters/grouping so all 4 workspaces appear (sorted by name: alpha-one, alpha-two, beta-docs, zeta-core).
  await app.click({ name: /Filter and sort/, within: ".list-tools" });
  await app.click({ name: "Reset view", role: "menuitem", within: ".popover" });
  await app.click({ name: /Filter and sort/, within: ".list-tools" });
  await app.click({ name: "Sort by name", role: "menuitem", within: ".popover" });
  await app.key("Escape");
  await app.waitFor(async () => (await expandedTitles(app)).join(",") === "alpha-one,alpha-two,beta-docs,zeta-core", { what: "all 4 workspaces sorted by name" });

  // Enable Select mode and pick alpha-one BEFORE collapsing, to confirm collapsed strip ignores hidden selecting mode.
  await app.click({ name: "Select several to view side by side, categorize or remove", within: ".list-tools" });
  await app.click({ name: /alpha-one/, within: ".list-scroll" });
  await app.waitFor(`document.querySelector(".list-tools")?.innerText.includes("1 selected")`, { what: "1 workspace selected in Select mode" });

  // Collapse the panel.
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).join(",") === `${alphaOneId},${alphaTwoId},${betaId},${zetaId}`, { what: "4 workspaces in collapsed strip" });

  // Focus the live xterm terminal in alpha-one, then right-click alpha-two in the collapsed strip.
  await focusColumnTerminal(app, alphaOneId);
  const stripRect = await rightClickStripItem(app, alphaTwoId);
  const menuBox = await waitForMenuBox(app);
  assertMenuInViewport(menuBox, { width: 1400, height: 900 });
  expect(menuBox.left).toBeGreaterThanOrEqual(stripRect.right);
  // Single-workspace menu (has Rename), NOT selectionMenu!
  expect(await app.eval<boolean>(`Boolean(document.querySelector('.list-strip .strip-item[data-workspace-id="${alphaTwoId}"][aria-expanded="true"]'))`)).toBe(true);
  expect(await app.text(".popover")).toContain("Rename");
  expect(await app.text(".popover")).not.toContain("Remove selected");

  // Focus moved out of xterm into the first menuitem so Arrow keys & Escape never leak to the live terminal.
  await app.waitFor(`document.activeElement?.closest(".popover [role=menu]") !== null`, { what: "focus inside context menu" });
  await app.key("ArrowDown");
  await app.key("ArrowUp");
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover")`, { what: "Escape closes context menu" });
  await app.waitFor(`document.activeElement?.getAttribute("data-workspace-id") === ${JSON.stringify(alphaTwoId)}`, { what: "focus returns to strip item after Escape" });

  // Verify terminal is still responsive and received no stray escape/arrow garbage.
  await focusColumnTerminal(app, alphaOneId);
  await app.type("echo STILL_CLEAN\n");
  await app.terminal(alphaShell.ptyId).waitForText("STILL_CLEAN");

  // Positioning check on short viewport (bottom strip item) and narrow viewport and top-rail layout.
  await resize(app, 900, 360);
  const shortStrip = await rightClickStripItem(app, zetaId);
  const shortMenu = await waitForMenuBox(app);
  assertMenuInViewport(shortMenu, { width: 900, height: 360 });
  expect(shortMenu.left).toBeGreaterThanOrEqual(shortStrip.right);
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover")`, { what: "short viewport menu closed" });

  await resize(app, 520, 700);
  const narrowStrip = await rightClickStripItem(app, alphaTwoId);
  const narrowMenu = await waitForMenuBox(app);
  assertMenuInViewport(narrowMenu, { width: 520, height: 700 });
  expect(narrowMenu.left).toBeGreaterThanOrEqual(narrowStrip.right);
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover")`, { what: "narrow viewport menu closed" });

  // Top-rail positioning check.
  await resize(app, 1400, 900);
  await app.call("settings.save", { rail: { position: "top" } });
  await app.waitFor(`document.documentElement.dataset.rail === "top"`, { what: "top rail applied" });
  const topRailStrip = await rightClickStripItem(app, alphaTwoId);
  const topRailMenu = await waitForMenuBox(app);
  assertMenuInViewport(topRailMenu, { width: 1400, height: 900 });
  expect(topRailMenu.left).toBeGreaterThanOrEqual(topRailStrip.right);
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover")`, { what: "top-rail menu closed" });
  await app.call("settings.save", { rail: { position: "left" } });
  await app.waitFor(`document.documentElement.dataset.rail === "left"`, { what: "left rail restored" });

  // Keyboard navigation in .list-strip (ArrowDown/ArrowUp/End/Home move focus only without switching workspace or opening dialogs).
  await app.eval(`document.querySelector('.list-strip .strip-item[data-workspace-id="${alphaOneId}"]')?.focus(), true`);
  await app.key("ArrowDown");
  await app.waitFor(`document.activeElement?.getAttribute("data-workspace-id") === ${JSON.stringify(alphaTwoId)}`, { what: "ArrowDown moves strip focus to alpha-two" });
  expect(await visibleColumns(app)).toEqual([alphaOneId]);
  await app.key("End");
  await app.waitFor(`document.activeElement?.getAttribute("data-workspace-id") === ${JSON.stringify(zetaId)}`, { what: "End moves strip focus to last item" });
  await app.key("Home");
  await app.waitFor(`document.activeElement?.getAttribute("aria-label") === "Add a workspace"`, { what: "Home moves strip focus to first item without clicking Add" });
  expect(await app.eval<boolean>(`!document.querySelector(".modal")`)).toBe(true);

  // Shift+F10, ContextMenu key, and F2 on focused collapsed strip item.
  await app.eval(`document.querySelector('.list-strip .strip-item[data-workspace-id="${alphaTwoId}"]')?.focus(), true`);
  await dispatchSpecialKey(app, { key: "F10", code: "F10", vk: 121, modifiers: 8 });
  await waitForMenuBox(app);
  await app.waitFor(`document.activeElement?.closest(".popover [role=menu]") !== null`, { what: "Shift+F10 focuses menu item" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover") && document.activeElement?.getAttribute("data-workspace-id") === ${JSON.stringify(alphaTwoId)}`, { what: "Shift+F10 Escape restores focus" });

  await dispatchSpecialKey(app, { key: "ContextMenu", code: "ContextMenu", vk: 93 });
  await waitForMenuBox(app);
  await app.waitFor(`document.activeElement?.closest(".popover [role=menu]") !== null`, { what: "ContextMenu key focuses menu item" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover") && document.activeElement?.getAttribute("data-workspace-id") === ${JSON.stringify(alphaTwoId)}`, { what: "ContextMenu Escape restores focus" });

  await dispatchSpecialKey(app, { key: "F2", code: "F2", vk: 113 });
  await app.waitFor(`document.querySelector(".modal h2")?.textContent?.trim() === "Rename"`, { what: "F2 opens Rename modal from collapsed strip" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".modal") && document.activeElement?.getAttribute("data-workspace-id") === ${JSON.stringify(alphaTwoId)}`, { what: "F2 modal Escape restores focus" });

  // Action 1: Rename via context menu modal.
  await rightClickStripItem(app, alphaTwoId);
  await waitForMenuBox(app);
  await app.click({ name: "Rename", role: "menuitem", within: ".popover" });
  await app.waitFor(`document.querySelector(".modal h2")?.textContent?.trim() === "Rename"`, { what: "Rename modal opened" });
  await app.waitFor(`document.activeElement?.closest(".modal") !== null && document.activeElement?.tagName === "INPUT"`, { what: "Rename input focused" });
  await app.key("Backspace");
  await app.insertText("Alpha Renamed");
  await app.key("Enter");
  await app.waitFor(
    async () => (await app.call<WorkspaceListResult>("workspaces.list")).workspaces.some((w) => w.id === alphaTwoId && w.name === "Alpha Renamed"),
    { what: "renamed workspace persisted" },
  );
  await app.waitFor(
    `document.querySelector('.list-strip .strip-item[data-workspace-id="${alphaTwoId}"]')?.getAttribute("aria-label")?.startsWith("Alpha Renamed")`,
    { what: "strip item label reflects new name" },
  );

  // Action 2: Mute & Unmute notifications.
  await rightClickStripItem(app, alphaTwoId);
  await waitForMenuBox(app);
  await app.click({ name: "Mute notifications", role: "menuitem", within: ".popover" });
  await app.waitFor(
    `document.querySelector('.list-strip .strip-item[data-workspace-id="${alphaTwoId}"]')?.getAttribute("aria-label")?.includes("Notifications muted")`,
    { what: "muted state reflected on strip item" },
  );
  await rightClickStripItem(app, alphaTwoId);
  await waitForMenuBox(app);
  await app.click({ name: "Unmute notifications", role: "menuitem", within: ".popover" });
  await app.waitFor(
    `!document.querySelector('.list-strip .strip-item[data-workspace-id="${alphaTwoId}"]')?.getAttribute("aria-label")?.includes("Notifications muted")`,
    { what: "unmuted state reflected on strip item" },
  );

  // Action 3: Side-by-side (Open side by side -> Remove from side by side).
  await rightClickStripItem(app, alphaTwoId);
  await waitForMenuBox(app);
  await app.click({ name: /Open side by side/, role: "menuitem", within: ".popover" });
  await app.waitFor(async () => (await visibleColumns(app)).join(",") === `${alphaOneId},${alphaTwoId}`, { what: "opened alphaTwo side by side" });
  expect(await app.eval<number>(`document.querySelectorAll(".list-strip .ws-split-badge").length`)).toBe(2);

  await rightClickStripItem(app, alphaTwoId);
  await waitForMenuBox(app);
  await app.click({ name: /Remove from side by side/, role: "menuitem", within: ".popover" });
  await app.waitFor(async () => (await visibleColumns(app)).join(",") === alphaOneId, { what: "removed alphaTwo from side by side" });

  // Action 4: Start with agent dialog opens cleanly from collapsed strip.
  await rightClickStripItem(app, alphaOneId);
  await waitForMenuBox(app);
  await app.click({ name: "Start with agent…", role: "menuitem", within: ".popover" });
  await app.waitFor(`Boolean(document.querySelector(".modal"))`, { what: "Start with agent modal opened" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".modal")`, { what: "Start with agent modal closed" });

  // Action 5: Open another branch dialog opens cleanly from collapsed strip.
  await rightClickStripItem(app, zetaId);
  await waitForMenuBox(app);
  await app.click({ name: "Open another branch", role: "menuitem", within: ".popover" });
  await app.waitFor(`document.querySelector(".modal")?.innerText.includes("feature-z")`, { what: "Open branch modal lists feature-z" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".modal")`, { what: "Open branch modal closed" });

  // Action 6: When a copy is made… dialog opens cleanly from collapsed strip.
  await rightClickStripItem(app, alphaOneId);
  await waitForMenuBox(app);
  await app.click({ name: "When a copy is made…", role: "menuitem", within: ".popover" });
  await app.waitFor(`document.querySelector(".modal h2")?.textContent?.trim() === "When a copy is made"`, { what: "Copy setup modal opened" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".modal")`, { what: "Copy setup modal closed" });

  // Action 7: New category… modal + live keepOpen category checkboxes + detached anchor safety.
  await rightClickStripItem(app, betaId);
  await waitForMenuBox(app);
  await app.click({ name: "New category…", role: "menuitem", within: ".popover" });
  await app.waitFor(`document.querySelector(".modal h2")?.textContent?.trim() === "New category tab"`, { what: "New category modal opened" });
  await app.insertText("Collapsed Cat");
  await app.click({ name: "Add", role: "button", within: ".modal" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).join(",") === betaId, { what: "strip switched to Collapsed Cat with only beta-docs" });

  // Right-click beta-docs, record menu position, then UNCHECK Collapsed Cat (detaching beta's strip item while menu stays open).
  await rightClickStripItem(app, betaId);
  const beforeDetach = await waitForMenuBox(app);
  await app.click({ name: "Collapsed Cat", role: "menuitem", within: ".popover" });
  await app.waitFor(`document.querySelectorAll(".list-strip .strip-item[data-workspace-id]").length === 0`, { what: "beta-docs detached from Collapsed Cat strip" });
  // Menu stays open, checkbox flips live to aria-checked="false", and menu stays steady (never jumps to 0,0 or 8,6)!
  await app.waitFor(
    `[...document.querySelectorAll('.popover [role="menuitemcheckbox"]')].find((el) => el.textContent?.trim() === "Collapsed Cat")?.getAttribute("aria-checked") === "false"`,
    { what: "Collapsed Cat checkbox flipped to unchecked live" },
  );
  const afterDetach = await waitForMenuBox(app);
  expect(Math.abs(afterDetach.left - beforeDetach.left)).toBeLessThanOrEqual(2);
  expect(Math.abs(afterDetach.top - beforeDetach.top)).toBeLessThanOrEqual(2);

  // Check Work inside the still-open menu and confirm live update before closing.
  await app.click({ name: "Work", role: "menuitem", within: ".popover" });
  await app.waitFor(
    `[...document.querySelectorAll('.popover [role="menuitemcheckbox"]')].find((el) => el.textContent?.trim() === "Work")?.getAttribute("aria-checked") === "true"`,
    { what: "Work checkbox flipped to checked live" },
  );
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover")`, { what: "detached-anchor menu closed on Escape" });

  // Switch back to All tab (expand -> All -> collapse) so beta-docs is visible for Sync & Remove checks.
  await app.click({ name: "Show the panel", within: ".strip-head" });
  await app.click({ name: /All/, role: "tab", within: ".ws-tabs" });
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).length === 4, { what: "all 4 workspaces back in collapsed strip" });

  // Action 8: Sync menu item opens Settings -> Sync.
  await rightClickStripItem(app, betaId);
  await waitForMenuBox(app);
  await app.click({ name: "Sync to another machine…", role: "menuitem", within: ".popover" });
  await app.waitFor(`document.querySelector('nav.rail [data-tour="settings"]')?.getAttribute("aria-current") === "page"`, { what: "navigated to Settings Sync" });
  await app.go("Code");
  await app.waitFor(`Boolean(document.querySelector(".list-panel.is-collapsed"))`, { what: "returned to collapsed Code sidebar" });

  // Action 9: Remove workspace from collapsed strip menu.
  await rightClickStripItem(app, betaId);
  await waitForMenuBox(app);
  await app.click({ name: "Remove from VibeForge", role: "menuitem", within: ".popover" });
  await app.waitFor(async () => (await stripWorkspaceIds(app)).length === 3, { what: "beta-docs removed from collapsed strip" });

  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
