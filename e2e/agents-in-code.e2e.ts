// End-to-end: unified saved agents inside the Code panel (Option A).
// Verifies empty-state direct agent button, right-click CLI override menu, shared AgentLaunchDialog
// (in-place + review copy + disallowed-folder consent + already-running guard), pane identity
// surviving splits and Restart, and Agents defaulting to Brief with Open in Code + live Runs jump.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function scratchRepo(name: string): string {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), "vf-e2e-aic-"));
  tempDirs.push(parent);
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n`);
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "E2E Tester",
        GIT_AUTHOR_EMAIL: "e2e@example.invalid",
        GIT_COMMITTER_NAME: "E2E Tester",
        GIT_COMMITTER_EMAIL: "e2e@example.invalid",
      },
      stdio: "ignore",
    });
  git("init", "-b", "main");
  git("add", "README.md");
  git("commit", "-m", "init");
  return dir;
}

test("saved agents launch directly inside Code across all entry points and jump from Agents Runs", { timeout: 150_000 }, async () => {
  const mainRepo = scratchRepo("studio-game");
  const otherRepo = scratchRepo("other-app");

  const app = await launchApp({
    size: { width: 1360, height: 860 },
    settings: {
      agentTalk: { on: true },
    },
    engines: [
      { id: "claude", label: "Claude Code", bin: "claude", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
      { id: "codex", label: "Codex", bin: "codex", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
    ],
    standins: {
      claude: { turns: [{ say: ["Director ready."], stay: true }] },
      codex: { turns: [{ say: ["Codex ready."], stay: true }] },
    },
  });

  await app.call("workspaces.add", mainRepo);
  await app.call("workspaces.add", otherRepo);
  const wsList = (await app.call<{ workspaces: Array<{ id: string; name: string; path: string }> }>("workspaces.list")).workspaces;
  const mainWs = wsList.find((w) => w.path === mainRepo)!;
  const otherWs = wsList.find((w) => w.path === otherRepo)!;

  const director = await app.call<{ id: string; name: string }>("agents.save", {
    name: "Game Director",
    brief: "Own the game feel and milestone bar.",
    engine: "claude",
    places: [mainRepo],
  });
  await app.call("agents.save", {
    name: "Other Builder",
    brief: "Work strictly in other-app.",
    engine: "codex",
    places: [otherRepo],
  });

  // 1. Agents panel opens on Brief (no Chats tab for an agent with zero legacy chats) and offers Open in Code.
  await app.go("Agents");
  await app.click({ name: /Game Director/, within: ".list-scroll" });
  await app.waitFor(`document.querySelector(".main h1")?.innerText.includes("Game Director")`, { what: "Game Director detail" });
  expect(await app.eval(`Boolean(document.querySelector('[role="tab"]'))`)).toBe(true);
  expect(await app.eval(`[...document.querySelectorAll('[role="tab"]')].some((b) => b.innerText.includes("Chats"))`)).toBe(false);
  expect(await app.eval(`document.querySelector('[role="tab"][aria-selected="true"]')?.innerText.includes("Brief")`)).toBe(true);

  // 2. Code empty state shows BOTH the direct allowed-agent button AND "Start with agent…".
  await app.call("workspaces.select", mainWs.id);
  await app.go("Code");
  await app.waitFor(`Boolean(document.querySelector('[data-testid="code-empty-agents"]'))`, { what: "saved agents row on Code empty state" });
  const emptyAgentsText = await app.text('[data-testid="code-empty-agents"]');
  expect(emptyAgentsText).toContain("Game Director");
  expect(emptyAgentsText).toContain("Start with agent");
  expect(emptyAgentsText).not.toContain("Other Builder");

  // 3. Direct one-click launch of Game Director in Code.
  await app.click({ name: "Game Director", within: '[data-testid="code-empty-agents"]' });
  const firstLive = await app.waitFor(
    async () => (await app.call<Array<{ ptyId: string; agentId: string | null; workspaceId: string | null }>>("live.list")).find((s) => s.agentId === director.id),
    { what: "Game Director live Code session" },
  );
  await app.waitFor(`document.querySelector(".pane-head .pane-title")?.innerText.includes("Game Director")`, { what: "pane header showing agent name" });
  expect(await app.eval(`Boolean(document.querySelector(".pane-head .pane-avatar"))`)).toBe(true);
  await app.terminal(firstLive.ptyId).waitForText("Director ready.");
  // Agent Talk controls are present right on the saved agent's Code pane.
  expect(
    await app.eval(`Boolean(document.querySelector('.pane-actions button[data-tip*="Send"], .pane-actions button[aria-label*="Send"], .pane-actions button[title*="Send"]'))`),
  ).toBe(true);

  // Check brief reached the stand-in CLI.
  const claudeCalls = app.standin("claude").calls();
  expect(claudeCalls.some((c) => c.argv.join(" ").includes("Own the game feel"))).toBe(true);

  // 4. Split a new terminal beside Game Director and verify Game Director survives untouched.
  await app.click({ name: /Split the focused pane with a shell on the right/, within: ".code-toolbar" });
  await app.waitFor(`document.querySelectorAll(".pane").length === 2`, { what: "split beside Game Director" });
  expect(await app.text(".pane")).toContain("Game Director");
  expect((await app.call<Array<{ ptyId: string }>>("live.list")).some((s) => s.ptyId === firstLive.ptyId)).toBe(true);

  // 5. Agents panel now shows Jump to Code and lists the live Code session at the top of Runs.
  await app.go("Agents");
  await app.waitFor(`document.body.innerText.includes("Jump to Code")`, { what: "Jump to Code button when agent is live" });
  await app.click({ name: "Runs", role: "tab", within: ".main" });
  await app.waitFor(`document.querySelector('[data-testid="agent-live-code"]')?.innerText.includes("studio-game")`, { what: "live Code session listed at top of Runs" });
  await app.click({ name: /studio-game/, within: '[data-testid="agent-live-code"]' });
  await app.waitFor(`document.body.querySelector(".code-view") && !document.querySelector(".code-view").closest("[hidden]")`, { what: "jumping back to Code from Runs" });

  // 6. Launch dialog from toolbar shows already-running guard + allows launching in a new review copy.
  await app.click({ name: "Start with agent…", within: ".code-toolbar" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="agent-launch-agent"]'))`, { what: "AgentLaunchDialog open from toolbar" });
  await app.waitFor(`document.querySelector(".modal")?.innerText.includes("already running")`, { what: "already-running guard notice" });
  await app.click({ name: "New review copy", within: ".modal" });
  await app.click({ name: "Start in copy", within: ".modal" });
  const copyLive = await app.waitFor(
    async () =>
      (await app.call<Array<{ ptyId: string; agentId: string | null; workspaceId: string | null }>>("live.list")).find(
        (s) => s.agentId === director.id && s.ptyId !== firstLive.ptyId,
      ),
    { what: "Game Director running in a review copy" },
  );
  expect(copyLive.workspaceId).not.toBe(mainWs.id);

  // 7. Right-click a CLI button on other-app's empty state to launch a saved agent on that CLI override,
  //    and check disallowed-folder confirmation inside AgentLaunchDialog.
  await app.click({ name: /other-app/, within: ".code-view .list-scroll" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="code-empty-agents"]'))`, { what: "empty state on other-app" });
  await app.eval(`(() => {
    const btn = [...document.querySelectorAll(".empty button")].find((b) => b.textContent.trim() === "Codex");
    btn?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    return true;
  })()`);
  await app.waitFor(`document.querySelector(".popover")?.innerText.toLowerCase().includes("start saved agent on codex")`, { what: "right-click CLI menu" });
  await app.click({ name: "Choose agent & options…", within: ".popover" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="agent-launch-agent"]'))`, { what: "dialog opened from CLI right-click" });
  // Pick Game Director (not yet allowed in other-app) and confirm explicit permission toggle is required.
  await app.eval(`(() => {
    const sel = document.querySelector('[data-testid="agent-launch-agent"]');
    sel.value = ${JSON.stringify(director.id)};
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await app.waitFor(`document.querySelector(".modal")?.innerText.includes("isn't allowed in other-app yet")`, { what: "disallowed folder warning" });
  expect(await app.eval(`[...document.querySelectorAll(".modal button")].find((b) => b.textContent.includes("Start in Code"))?.disabled`)).toBe(true);
  await app.eval(`document.querySelector('.modal input[type="checkbox"]')?.click()`);
  await app.waitFor(`![...document.querySelectorAll(".modal button")].find((b) => b.textContent.includes("Start in Code"))?.disabled`, { what: "Start enabled after allowing folder" });
  await app.click({ name: "Start in Code", within: ".modal" });
  const overrideLive = await app.waitFor(
    async () =>
      (await app.call<Array<{ ptyId: string; agentId: string | null; workspaceId: string | null }>>("live.list")).find(
        (s) => s.agentId === director.id && s.workspaceId === otherWs.id,
      ),
    { what: "Game Director launched on Codex override in other-app" },
  );
  await app.waitFor(
    `document.querySelector('[data-workspace-col="${otherWs.id}"] .pane-head')?.innerText.includes("Game Director") && document.querySelector('[data-workspace-col="${otherWs.id}"] .pane-head')?.innerText.includes("Codex")`,
    { what: "pane header showing agent name and overridden CLI" },
  );
  expect(overrideLive.workspaceId).toBe(otherWs.id);

  // 8. Stop the first session and click Restart in its pane: identity & brief stay intact.
  await app.click({ name: /studio-game/, within: ".code-view .list-scroll" });
  await app.call("pty.kill", firstLive.ptyId);
  await app.waitFor(`Boolean(document.querySelector('[data-workspace-col="${mainWs.id}"] .pane-exit'))`, { what: "pane exit bar after stopping Game Director" });
  await app.click({ name: "Restart", within: `[data-workspace-col="${mainWs.id}"] .pane-exit` });
  const restarted = await app.waitFor(
    async () =>
      (await app.call<Array<{ ptyId: string; agentId: string | null; workspaceId: string | null }>>("live.list")).find(
        (s) => s.agentId === director.id && s.workspaceId === mainWs.id && s.ptyId !== firstLive.ptyId,
      ),
    { what: "Game Director restarted in place" },
  );
  await app.waitFor(`document.querySelector('[data-workspace-col="${mainWs.id}"] .pane-head .pane-title')?.innerText.includes("Game Director")`, { what: "restarted pane keeps agent name" });
  expect(restarted.agentId).toBe(director.id);

  // 9. Agents → Open in Code opens AgentLaunchDialog and launches directly into Code with exact engineId preserved.
  const thirdRepo = scratchRepo("third-app");
  await app.call("workspaces.add", thirdRepo);
  const thirdWs = (await app.call<{ workspaces: Array<{ id: string; name: string; path: string }> }>("workspaces.list")).workspaces.find((w) => w.path === thirdRepo)!;
  const artist = await app.call<{ id: string; name: string }>("agents.save", {
    name: "Tech Artist",
    brief: "Own shaders and VFX.",
    engine: "codex",
    places: [thirdRepo],
  });
  await app.go("Agents");
  await app.click({ name: /Tech Artist/, within: ".list-scroll" });
  await app.waitFor(`document.querySelector(".main h1")?.innerText.includes("Tech Artist")`, { what: "Tech Artist detail" });
  await app.click({ name: "Open in Code", within: ".main .page-head" });
  await app.waitFor(`Boolean(document.querySelector('[data-testid="agent-launch-agent"]'))`, { what: "AgentLaunchDialog from Agents header" });
  await app.click({ name: "Start in Code", within: ".modal" });
  const artistLive = await app.waitFor(
    async () => (await app.call<Array<{ ptyId: string; agentId: string | null; workspaceId: string | null; engineId?: string }>>("live.list")).find((s) => s.agentId === artist.id),
    { what: "Tech Artist live in Code" },
  );
  expect(artistLive.workspaceId).toBe(thirdWs.id);
  expect(artistLive.engineId).toBe("codex");
  await app.waitFor(
    `document.querySelector('[data-workspace-col="${thirdWs.id}"] .pane-head')?.innerText.includes("Tech Artist") && document.querySelector('[data-workspace-col="${thirdWs.id}"] .pane-head')?.innerText.includes("Codex")`,
    { what: "Tech Artist adopted into Code pane with exact Codex engine" },
  );

  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
