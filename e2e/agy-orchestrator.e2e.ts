// Antigravity Orchestrator mode (Planner + Executor) end-to-end across saved Agents, plain Chats,
// manual launches in Code, and Viby's pre-launch approval card (OrchestratorConfirm).

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

type AgyOrch = { enabled: boolean; planner?: { model: string; effort?: string }; executor?: { model: string; effort?: string } };

test("configures Antigravity Orchestrator mode across Agents, Chat, Code, and Viby", { timeout: 120_000 }, async () => {
  const wsDir = path.join(fs.mkdtempSync("/tmp/vf-agy-orch-"), "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  const agyLog = path.join(path.dirname(wsDir), "agy-args.log");

  const app = await launchApp({
    mainProcess: true,
    settings: { orchestrator: { engine: "claude", mode: "plan" } },
    engines: [
      { id: "agy", label: "Antigravity CLI", bin: "agy", args: [] },
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
    ],
    programs: {
      agy: `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(agyLog)}
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\ngemini-helium-xhigh\\tGemini Helium (XHigh)\\ngemini-pro-orchestrator-neon\\tOrchestrator (Neon)\\n'
  exit 0
fi
sleep 30
`,
    },
    standins: {
      claude: {
        plans: [
          {
            match: "launch architect",
            structured: {
              say: "I'll start Antigravity Orchestrator.",
              steps: [
                {
                  kind: "start",
                  engine: "agy",
                  workspace: "repo",
                  prompt: "Plan and build",
                  options: "orchestrator=on, planner=neon:xhigh, executor=helium:xhigh",
                },
              ],
            },
          },
        ],
      },
    },
  });

  await app.call("workspaces.add", wsDir);
  const follow = (event: string, payload: unknown) =>
    app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:${event}", ${JSON.stringify(payload)}), true`);

  // 1. Saved Agent: create Antigravity agent with Orchestrator mode ON and verify persistence.
  await app.main(`require("electron").dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(wsDir)}] }), true`);
  await app.go("Agents");
  await app.click({ name: "New agent" });
  await app.waitFor('Boolean(document.querySelector(".modal"))', { what: "New agent dialog" });
  await app.eval(`(() => {
    const input = document.querySelector('.modal input[type="text"], .modal input:not([type])');
    if (input) {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
      setter.call(input, "OrchLead");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const brief = document.querySelector('.modal textarea');
    if (brief) {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(brief, "Plan cleanly and delegate edits.");
      brief.dispatchEvent(new Event("input", { bubbles: true }));
    }
    const sel = [...document.querySelectorAll(".modal select")].find((el) => [...el.options].some((o) => o.value === "agy"));
    if (sel) {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
      setter.call(sel, "agy");
      sel.dispatchEvent(new Event("change", { bubbles: true }));
    }
  })()`);
  await app.click({ name: "Add folder" });
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"agent-new-agy-orch\\"]"))', { what: "agent Orchestrator picker" });
  await app.eval(`(() => {
    const box = document.querySelector('[data-testid="agent-new-agy-orch"] .toggle input');
    box?.focus();
    box?.click();
  })()`);
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"agent-new-agy-orch-planner-role\\"]"))', { what: "Planner role row" });
  await app.click({ name: "Create agent" });
  await app.waitFor(async () => (await app.call<Array<{ name: string; agyOrchestrator?: AgyOrch }>>("agents.list")).some((a) => a.name === "OrchLead"), { what: "saved OrchLead agent" });
  const savedAgent = (await app.call<Array<{ name: string; agyOrchestrator?: AgyOrch }>>("agents.list")).find((a) => a.name === "OrchLead")!;
  expect(savedAgent.agyOrchestrator).toEqual({
    enabled: true,
    planner: { model: "gemini-4-neon", effort: "xhigh" },
    executor: { model: "gemini-helium", effort: "xhigh" },
  });

  // 2. Plain Chat: select Antigravity CLI and configure Orchestrator mode via compact picker.
  await app.go("Chat");
  await app.waitFor('Boolean(document.querySelector(".composer-engine select"))', { what: "chat EngineSelect" });
  await app.eval(`(() => {
    const sel = document.querySelector(".composer-engine select");
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, "agy");
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"chat-agy-orch\\"]"))', { what: "chat Orchestrator trigger" });
  await app.eval('document.querySelector("[data-testid=\\"chat-agy-orch\\"]").click()');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"chat-agy-orch-popover\\"]"))', { what: "chat Orchestrator popover" });
  await app.eval('document.querySelector("[data-testid=\\"chat-agy-orch-popover\\"] .toggle input").click()');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"chat-agy-orch-planner-role\\"]"))', { what: "chat Planner row" });
  await app.key("Escape");
  await app.waitFor('!document.querySelector("[data-testid=\\"chat-agy-orch-popover\\"]")', { what: "chat Orchestrator popover closed" });

  // 3. Code: open the workspace, toggle compact picker beside Antigravity launch button, launch, and check argv.
  await app.go("Code");
  await app.waitFor('Boolean([...document.querySelectorAll(".ws-row, .list-row, button")].find((el) => el.textContent?.includes("repo")))', { what: "repo workspace in Code" });
  await app.eval('[...document.querySelectorAll(".ws-row, .list-row, button")].find((el) => el.textContent?.includes("repo"))?.click(), true');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"code-empty-agy-orch\\"]"))', { what: "Code empty Orchestrator trigger" });
  await app.eval('document.querySelector("[data-testid=\\"code-empty-agy-orch\\"]").click()');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"code-empty-agy-orch-popover\\"]"))', { what: "Code Orchestrator popover" });
  await app.eval('document.querySelector("[data-testid=\\"code-empty-agy-orch-popover\\"] .toggle input").click()');
  await app.key("Escape");
  await app.click({ name: "Antigravity CLI" });
  await app.waitFor(() => fs.existsSync(agyLog) && fs.readFileSync(agyLog, "utf8").includes("--settings"), { what: "stand-in agy argv with --settings" });
  const argvLine = fs.readFileSync(agyLog, "utf8").trim().split("\n").at(-1)!;
  expect(argvLine).toContain("--model gemini-pro-orchestrator-neon");
  expect(argvLine).not.toContain("--effort");
  expect(argvLine).toContain('"planner":"Gemini 4 Neon (XHigh)"');
  expect(argvLine).toContain('"executor":"Gemini Helium (XHigh)"');

  // 4. Viby plan card: summary chip & pre-launch edit on OrchestratorConfirm.
  await follow("open-route", { route: { view: "orchestrator" } });
  await app.call("orchestrator.ask", "launch architect");
  await app.waitFor('Boolean(document.querySelector(".viby-view .viby-confirm"))', { what: "Viby waiting plan card" });
  const turn = (await app.call<{ turns: Array<{ id: string; steps?: Array<{ id: string; agyOrchestrator?: AgyOrch }> }> }>("orchestrator.get")).turns.at(-1)!;
  const step = turn.steps![0];
  expect(step.agyOrchestrator).toMatchObject({ enabled: true, planner: { model: "gemini-4-neon", effort: "xhigh" } });
  expect(await app.text(".viby-confirm")).toContain("Orchestrator · Neon xhigh → Helium xhigh");
  await app.click({ name: "Edit", within: ".viby-confirm" });
  await app.waitFor(`Boolean(document.querySelector("[data-testid=\\"viby-step-agy-orch-${step.id}\\"]"))`, { what: "plan card Orchestrator trigger" });
  await app.eval(`document.querySelector("[data-testid=\\"viby-step-agy-orch-${step.id}\\"]")?.click()`);
  await app.waitFor(`Boolean(document.querySelector("[data-testid=\\"viby-step-agy-orch-${step.id}-popover\\"]"))`, { what: "plan card Orchestrator popover" });
  await app.eval(`(() => {
    const sel = document.querySelector('[data-testid="viby-step-agy-orch-${step.id}-planner-role"] select');
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set;
    setter.call(sel, "gemini-4-carbon");
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await app.waitFor(
    async () => {
      const updated = (await app.call<{ turns: Array<{ id: string; steps?: Array<{ id: string; agyOrchestrator?: AgyOrch }> }> }>("orchestrator.get")).turns.find((t) => t.id === turn.id)?.steps?.[0];
      return updated?.agyOrchestrator?.planner?.model === "gemini-4-carbon";
    },
    { what: "pre-launch Orchestrator planner edit to persist on waiting step" },
  );

  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
