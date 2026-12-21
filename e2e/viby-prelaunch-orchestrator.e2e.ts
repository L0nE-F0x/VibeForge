// Viby pre-launch configuration end-to-end: saved agent `vibeforge-core-engineer` (default plain `agy`)
// launched via Viby `start` with explicit `agy-orchestrator`, planner Gemini Neon (XHigh), executor
// Gemini Helium (XHigh), proving exact argv, brief+skills injected, and strict invalid-combo rejection.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("Viby starts saved agent on explicit agy-orchestrator with Neon XHigh planner, Helium XHigh executor, brief+skills, and rejects invalid combos loudly", { timeout: 120_000 }, async () => {
  const root = fs.mkdtempSync("/tmp/vf-e2e-prelaunch-");
  const wsDir = path.join(root, "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  const argsLog = path.join(root, "agy-args.log");

  const app = await launchApp({
    mainProcess: true,
    engines: [
      { id: "agy", label: "Antigravity CLI", bin: "agy", args: [] },
      { id: "agy-orchestrator", label: "Antigravity Orchestrator", bin: "agy", args: ["--model", "gemini-pro-orchestrator"] },
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
    ],
    programs: {
      agy: `#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}
if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\ngemini-helium-xhigh\\tGemini Helium (XHigh)\\ngemini-pro-orchestrator-neon\\tOrchestrator (Neon)\\ngemini-pro-orchestrator\\tOrchestrator\\n'
  exit 0
fi
printf 'Orchestrator: Gemini Neon (XHigh) plans, Gemini Helium (XHigh) executes\\n'
cat
sleep 30
`,
    },
    settings: { orchestrator: { engine: "claude", mode: "never" } },
    standins: {
      claude: {
        plans: [
          {
            match: "launch core engineer",
            structured: {
              say: "Launching Core Engineer with Neon planning and Helium executing.",
              steps: [
                {
                  kind: "start",
                  agent: "vibeforge-core-engineer",
                  engine: "agy-orchestrator",
                  workspace: "repo",
                  prompt: "Inspect architecture",
                  plannerModel: "gemini-4-neon",
                  plannerEffort: "xhigh",
                  executorModel: "gemini-helium",
                  executorEffort: "xhigh",
                },
              ],
            },
          },
          {
            match: "launch invalid",
            structured: {
              say: "Trying invalid combo.",
              steps: [
                {
                  kind: "start",
                  engine: "agy-orchestrator",
                  workspace: "repo",
                  prompt: "Oops",
                  model: "gemini-4-neon",
                  effort: "xhigh",
                },
              ],
            },
          },
        ],
      },
    },
  });

  const added = await app.call<{ workspaces: Array<{ id: string; path: string }>; lastWorkspaceId: string }>("workspaces.add", wsDir);
  const ws = added.workspaces.find((item) => item.id === added.lastWorkspaceId)!;
  const skill = await app.call<{ id: string }>("skills.save", {
    name: "architecture-guard",
    description: "Keep module boundaries clean",
    body: "SKILL_MARKER_BOUNDARIES",
  });
  await app.call("agents.save", {
    name: "vibeforge-core-engineer",
    engine: "agy",
    brief: "BRIEF_MARKER_PRINCIPAL",
    places: [ws.path],
    skills: [skill.id],
  });

  // 1. Valid Viby start overriding saved agent's engine to agy-orchestrator with Neon XHigh / Helium XHigh
  await app.call("orchestrator.ask", "launch core engineer");
  await app.waitFor(() => fs.existsSync(argsLog) && fs.readFileSync(argsLog, "utf8").includes("gemini-pro-orchestrator-neon"), {
    what: "agy launched with orchestrator entry model",
  });
  const argvLine = fs.readFileSync(argsLog, "utf8").trim().split("\n").at(-1)!;
  expect(argvLine).toContain("--model gemini-pro-orchestrator-neon");
  expect(argvLine).not.toContain("--effort");
  expect(argvLine).toContain('"planner":"gemini-4-neon-xhigh"');
  expect(argvLine).toContain('"executor":"gemini-helium-xhigh"');
  expect((argvLine.match(/--model/g) ?? []).length).toBe(1);

  await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string }>>("live.list");
      if (!live.length) return false;
      const snap = await app.call<{ plain?: string }>("pty.snapshot", live[0].ptyId);
      const text = snap.plain ?? "";
      return (
        text.includes("Orchestrator: Gemini Neon (XHigh) plans, Gemini Helium (XHigh) executes") &&
        text.includes("BRIEF_MARKER_PRINCIPAL") &&
        text.includes("SKILL_MARKER_BOUNDARIES")
      );
    },
    { what: "status line, brief, and skill in launched terminal" },
  );

  // 2. Invalid combo (single-model + effort on agy-orchestrator) rejected loudly with zero fallback
  const spawnsBefore = fs.readFileSync(argsLog, "utf8").trim().split("\n").length;
  await app.call("orchestrator.ask", "launch invalid");
  await app.waitFor(
    async () => {
      const turns = (await app.call<{ turns: Array<{ steps?: Array<{ issueDetail?: string }> }> }>("orchestrator.get")).turns;
      return Boolean(turns.at(-1)?.steps?.[0]?.issueDetail);
    },
    { what: "invalid launch combo rejected with explicit issueDetail" },
  );
  const spawnsAfter = fs.readFileSync(argsLog, "utf8").trim().split("\n").length;
  expect(spawnsAfter).toBe(spawnsBefore);
});
