import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type CallLog = { name: string; argv: string[]; mode?: string; env?: Record<string, string> };

function readCalls(app: App, cli: string): CallLog[] {
  const file = path.join(app.paths.standins, `${cli}.calls.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as CallLog)
    .filter((entry) => entry.mode === "turn" && !entry.argv.includes("--version"));
}

test("multi-account setup, honest Antigravity note, and one-click switching in Code", async () => {
  const app = await launchApp({
    standins: {
      claude: { turns: [{ say: ["Claude ready"], stay: true }] },
      codex: { turns: [{ say: ["Codex ready"], stay: true }] },
      agy: { turns: [{ say: ["Agy ready"], stay: true }] },
    },
  });

  const wsDir = path.join(app.paths.home, "Projects", "acct-demo");
  fs.mkdirSync(wsDir, { recursive: true });
  await app.call("workspaces.add", wsDir);

  // Single-account baseline: Code toolbar shows no account switcher.
  await app.go("Code");
  const switcherCountBefore = await app.eval<number>(`document.querySelectorAll('[data-testid="account-switcher-bar"]').length`);
  expect(switcherCountBefore).toBe(0);

  // Open Settings → Accounts, confirm Claude, OpenAI, and Google · Antigravity limitation.
  await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
  await app.waitFor(`document.querySelector('[data-testid="accounts-card"]') !== null`, { what: "Settings → Accounts card" });
  const agyText = await app.text('[data-account-provider="agy"]');
  expect(agyText).toContain("Single sign-in only");
  expect(agyText).toContain("Switch login in terminal");

  // Add second Claude account ("Work") and second OpenAI/Codex account ("Team").
  await app.click({ name: "Add account", role: "button", within: '[data-account-provider="claude"]' });
  await app.click({ name: "Name", role: "textbox", within: '[data-account-provider="claude"]' });
  await app.type("Work");
  await app.click({ name: "Add account", role: "button", within: '[data-account-provider="claude"] .account-add-form' });
  await app.waitFor(`document.querySelector('[data-account-provider="claude"]')?.textContent?.includes("Work")`, { what: "Work Claude account added" });

  await app.click({ name: "Add account", role: "button", within: '[data-account-provider="codex"]' });
  await app.click({ name: "Name", role: "textbox", within: '[data-account-provider="codex"]' });
  await app.type("Team");
  await app.click({ name: "Add account", role: "button", within: '[data-account-provider="codex"] .account-add-form' });
  await app.waitFor(`document.querySelector('[data-account-provider="codex"]')?.textContent?.includes("Team")`, { what: "Team Codex account added" });

  // Go to Code and start Claude Code (on Main).
  await app.go("Code");
  await app.waitFor(`document.querySelector('[data-testid="account-switcher-bar"]') !== null`, { what: "one-click switcher bar in Code toolbar" });
  await app.click({ name: "Claude Code", role: "button", within: ".stage" });
  await app.waitFor(() => readCalls(app, "claude").length >= 1, { what: "Claude Code launched on Main" });
  expect(readCalls(app, "claude")[0].env?.CLAUDE_CONFIG_DIR).toBeUndefined();

  // Wait for the live pane to appear and settle idle.
  const firstPty = await app.waitFor(async () => {
    const list = await app.call<Array<{ ptyId: string; kind: string; working?: boolean }>>("live.list");
    const claude = list.find((s) => s.kind === "run");
    return claude && !claude.working ? claude.ptyId : null;
  }, { what: "idle Claude pane" });
  await app.terminal(firstPty).waitForText("Claude ready");

  // ONE CLICK in Code's toolbar switches Claude from Main → Work and resumes seamlessly in place!
  await app.click({ name: "Work", role: "button", within: '[data-provider-switcher="claude"]' });
  await app.waitFor(() => readCalls(app, "claude").length >= 2, { what: "Claude pane restarted on Work account" });
  const workCall = readCalls(app, "claude")[1];
  expect(workCall.env?.CLAUDE_CONFIG_DIR).toBe(path.join(app.paths.data, "accounts", "claude", "work"));
  await app.waitFor(`document.querySelector('[data-provider-switcher="claude"] button[aria-pressed="true"]')?.textContent?.includes("Work")`, { what: "Work pill marked active" });

  // Wait for the Work pane to settle idle, then ONE CLICK switches right back to Main!
  const workPty = await app.waitFor(async () => {
    const list = await app.call<Array<{ ptyId: string; kind: string; accountId?: string | null; working?: boolean }>>("live.list");
    const claude = list.find((s) => s.kind === "run" && s.accountId === "work");
    return claude && !claude.working ? claude.ptyId : null;
  }, { what: "idle Work pane" });
  await app.terminal(workPty).waitForText("Claude ready");

  await app.click({ name: "Main", role: "button", within: '[data-provider-switcher="claude"]' });
  await app.waitFor(() => readCalls(app, "claude").length >= 3, { what: "Claude pane switched back to Main" });
  expect(readCalls(app, "claude")[2].env?.CLAUDE_CONFIG_DIR).toBeUndefined();

  // Wait for the Main pane to settle idle before switching back to Work.
  const mainBackPty = await app.waitFor(async () => {
    const list = await app.call<Array<{ ptyId: string; kind: string; accountId?: string | null; working?: boolean }>>("live.list");
    const claude = list.find((s) => s.kind === "run" && s.ptyId !== workPty && (s.accountId === "main" || !s.accountId));
    return claude && !claude.working ? claude.ptyId : null;
  }, { what: "idle Main pane after switching back" });
  await app.terminal(mainBackPty).waitForText("Claude ready");

  // Switch Codex to Team in one click as well.
  await app.click({ name: "Team", role: "button", within: '[data-provider-switcher="codex"]' });
  await app.waitFor(`document.querySelector('[data-provider-switcher="codex"] button[aria-pressed="true"]')?.textContent?.includes("Team")`, { what: "Team Codex pill marked active" });

  // Switch Claude back to Work, restart VibeForge, verify both persist as active!
  await app.click({ name: "Work", role: "button", within: '[data-provider-switcher="claude"]' });
  await app.waitFor(() => readCalls(app, "claude").length >= 4, { what: "Claude switched back to Work before restart" });
  await app.restart();
  await app.go("Code");
  await app.waitFor(`document.querySelector('[data-provider-switcher="claude"] button[aria-pressed="true"]')?.textContent?.includes("Work")`, { what: "Work account persisted across restart" });
  await app.waitFor(`document.querySelector('[data-provider-switcher="codex"] button[aria-pressed="true"]')?.textContent?.includes("Team")`, { what: "Team Codex account persisted across restart" });

  expect(app.pageErrors).toEqual([]);
});
