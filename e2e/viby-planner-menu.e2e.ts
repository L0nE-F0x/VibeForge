// Scenario: the founder's report of 2026-12-18. Viby's "Planned by" menu listed engines saved to
// start Claude Code with a model and effort already set ("Claude Code · Via Lattea opus xhigh") as
// if each were a planner of its own. The menu lists each CLI once; the model and effort menus beside
// it pick the rest, and the saved engines still start in workspaces as before.

import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

const engine = (id: string, label: string, bin: string, args: string[] = []) => ({ id, label, bin, args, promptArgs: ["{prompt}"], continueArgs: ["--continue"] });
const POPOVER = ".viby-model-popover";
/** The rows under "Planned by", as they read: the planner rows come before the "Model" heading. */
const plannerRows = (app: App) =>
  app.eval<Array<{ text: string; checked: boolean }>>(`(() => {
    const rows = [];
    for (const node of document.querySelector(${JSON.stringify(POPOVER)})?.children ?? []) {
      if (node.classList.contains("list-label") && rows.length) break;
      if (node.getAttribute("role") === "menuitemradio") rows.push({ text: node.textContent.trim(), checked: node.getAttribute("aria-checked") === "true" });
    }
    return rows;
  })()`);
/** The Claude Code rows only: Antigravity CLI is listed too where it is installed. */
const claudeRows = async (app: App) => (await plannerRows(app)).filter((row) => row.text.startsWith("Claude Code"));
const openMenu = async (app: App, name: RegExp) => {
  await app.click({ name, within: ".viby-view" });
  await app.waitFor(`Boolean(document.querySelector(${JSON.stringify(POPOVER)}))`, { what: "the Planned by menu to open" });
};

test("Viby's Planned by menu lists each CLI once, not the engines saved with a model and effort", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "plan" } },
    engines: [
      engine("claude", "Claude Code", "claude"),
      engine("codex", "Codex", "codex"),
      engine("kimi", "Kimi", "kimi"),
      engine("vl-claude-opus-xhigh", "Claude Code · Via Lattea opus xhigh", "claude", ["--model", "opus", "--effort", "xhigh"]),
      engine("vl-claude-sonnet-high", "Claude Code · Via Lattea sonnet high", "claude", ["--model", "sonnet", "--effort", "high"]),
    ],
    standins: { claude: {}, codex: {} },
  });

  await app.go("Viby");
  await openMenu(app, /^Claude Code/);
  expect(await claudeRows(app)).toEqual([{ text: "Claude Code", checked: true }]);
  expect((await plannerRows(app)).map((row) => row.text)).toContain("Codex");
  expect((await plannerRows(app)).map((row) => row.text)).not.toContain("Kimi");
  await app.click({ role: "textbox", name: /Message Viby/ });
  await app.waitFor(`!document.querySelector(${JSON.stringify(POPOVER)})`, { what: "the menu to close" });

  // Viby is told the same planners when it's asked to switch.
  await app.type("which planners can you use?");
  await app.key("Enter");
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Stand-in answer."), { what: "the stand-in planner's answer" });
  const rules = app.standin("claude").calls().find((call) => call.mode === "plan")?.argv.join("\n") ?? "";
  const planners = rules.split("\n").find((line) => line.includes("available planners:")) ?? "";
  expect(planners).toMatch(/available planners: claude \(Claude Code/);
  expect(planners).toContain("codex (Codex");
  expect(planners).not.toContain("Via Lattea");

  // A variant picked before this fix keeps its row, so the menu still shows what plans.
  const current = await app.call<{ orchestrator: Record<string, unknown> }>("settings.get");
  await app.call("settings.save", { orchestrator: { ...current.orchestrator, engine: "vl-claude-sonnet-high" } });
  await openMenu(app, /Via Lattea sonnet high/);
  expect(await claudeRows(app)).toEqual([
    { text: "Claude Code", checked: false },
    { text: "Claude Code · Via Lattea sonnet high", checked: true },
  ]);
  await app.click({ role: "menuitem", name: "Claude Code", within: POPOVER });
  await app.waitFor(async () => (await app.call<{ orchestrator: { engine: string } }>("settings.get")).orchestrator.engine === "claude", { what: "Claude Code to plan again" });
  await app.waitFor(async () => JSON.stringify(await claudeRows(app)) === JSON.stringify([{ text: "Claude Code", checked: true }]), {
    what: "the variant to leave the menu once Claude Code plans",
  });

  // Settings → Viby's Planned by field lists the same planners.
  await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
  const fieldOptions = await app.waitFor(
    () =>
      app.eval<string[] | null>(`(() => {
        const label = [...document.querySelectorAll("label.field-label")].find((item) => item.textContent.trim() === "Planned by");
        const select = label && document.getElementById(label.htmlFor);
        return select ? [...select.options].map((option) => option.textContent.trim()) : null;
      })()`),
    { what: "the Planned by field in Settings → Viby" },
  );
  expect(fieldOptions.filter((text) => text.startsWith("Claude Code"))).toEqual(["Claude Code"]);
  expect(fieldOptions).toContain("Codex");

  // The saved engines are still there to start in a workspace.
  const engines = await app.call<Array<{ id: string }>>("engines.list");
  expect(engines.map((item) => item.id)).toEqual(expect.arrayContaining(["vl-claude-opus-xhigh", "vl-claude-sonnet-high"]));
  expect(app.pageErrors).toEqual([]);
});
