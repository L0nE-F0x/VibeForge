// Viby pre-launch configuration end-to-end: faithful `agy 1.5.32` stand-in that ONLY honors
// display labels in `--settings` (falling back to `high` on raw slugs!) and rejects conflicting
// `--effort` flags. Proves exact repro (Neon XHigh + Helium XHigh + brief + skills), generic
// `effort` alone applying to both roles, Via Lattea `--effort high` stripping, forced mismatch
// reporting to Viby & the person, and loud rejection of invalid combos.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("Viby starts saved agent on explicit agy-orchestrator with Neon XHigh planner, Helium XHigh executor, brief+skills, reports mismatches, and rejects invalid combos loudly", { timeout: 120_000 }, async () => {
  const root = fs.mkdtempSync("/tmp/vf-e2e-prelaunch-");
  const wsDir = path.join(root, "repo");
  fs.mkdirSync(wsDir, { recursive: true });
  const argsLog = path.join(root, "agy-args.log");
  const agyImpl = path.join(root, "agy-impl.cjs");
  const mismatchFlag = path.join(root, "force-mismatch");

  fs.writeFileSync(
    agyImpl,
    `const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
if (args[0] === "models") {
  process.stdout.write(
    [
      "gemini-4-neon-xhigh\\tGemini Neon (XHigh)",
      "gemini-4-neon-high\\tGemini Neon (High)",
      "gemini-4-carbon-high\\tGemini Carbon (High)",
      "gemini-4-carbon-low\\tGemini Carbon (Low)",
      "gemini-helium-xhigh\\tGemini Helium (XHigh)",
      "gemini-helium-high\\tGemini Helium (High)",
      "gemini-4-hydrogen-medium\\tGemini Hydrogen (Medium)",
      "gemini-pro-orchestrator-neon\\tOrchestrator (Neon)",
      "gemini-pro-orchestrator\\tOrchestrator (Carbon)",
      "",
    ].join("\\n"),
  );
  process.exit(0);
}
const valOf = (flag) => {
  const i = args.indexOf(flag);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(flag + "="));
  return eq ? eq.slice(flag.length + 1) : "";
};
const model = valOf("--model");
const effort = valOf("--effort");
const rawSettings = valOf("--settings");
const allText = args.join(" ");
if (model.includes("-orchestrator") && effort) {
  process.stderr.write(\`Error: --effort is not supported for model \${model}\\n\`);
  process.exit(1);
}
if (/-(low|medium|high|xhigh|max)$/.test(model) && effort) {
  process.stderr.write(\`Error: --model \${model} conflicts with --effort=\${effort}\\n\`);
  process.exit(1);
}
const VALID_LABELS = new Map([
  ["Gemini Neon (XHigh)", { label: "Gemini Neon", effort: "xhigh" }],
  ["Gemini Neon (High)", { label: "Gemini Neon", effort: "high" }],
  ["Gemini Neon (Medium)", { label: "Gemini Neon", effort: "medium" }],
  ["Gemini Neon (Low)", { label: "Gemini Neon", effort: "low" }],
  ["Gemini Helium (XHigh)", { label: "Gemini Helium", effort: "xhigh" }],
  ["Gemini Helium (High)", { label: "Gemini Helium", effort: "high" }],
  ["Gemini Carbon (High)", { label: "Gemini Carbon", effort: "high" }],
  ["Gemini Carbon (Low)", { label: "Gemini Carbon", effort: "low" }],
  ["Gemini Hydrogen (Medium)", { label: "Gemini Hydrogen", effort: "medium" }],
]);
if (model.includes("-orchestrator")) {
  let planner = { label: model.includes("neon") ? "Gemini Neon" : "Gemini Carbon", effort: "high" };
  let executor = { label: "Gemini Helium", effort: "high" };
  if (rawSettings) {
    try {
      const parsed = JSON.parse(rawSettings);
      const o = parsed && parsed.orchestrator;
      // Faithfully mimic agy 1.5.32: ONLY exact display labels resolve; raw slugs silently stay at high!
      if (o && typeof o.planner === "string" && VALID_LABELS.has(o.planner)) planner = VALID_LABELS.get(o.planner);
      if (o && typeof o.executor === "string" && VALID_LABELS.has(o.executor)) executor = VALID_LABELS.get(o.executor);
    } catch {}
  }
  const forceMismatch = fs.existsSync(${JSON.stringify(mismatchFlag)});
  if (forceMismatch) {
    planner = { label: planner.label, effort: "high" };
    executor = { label: executor.label, effort: "high" };
  }
  process.stdout.write(\`Planner: \${planner.label} (\${planner.effort})\\n\`);
  process.stdout.write(\`Executor: \${executor.label} (\${executor.effort})\\n\`);
  process.stdout.write(\`Orchestrator · \${planner.label} · \${planner.effort}\\n\`);
} else {
  const mLabel = model.includes("neon") ? "Gemini Neon" : model.includes("carbon") ? "Gemini Carbon" : model;
  const eff = effort || (model.match(/-(low|medium|high|xhigh|max)$/)?.[1] ?? "high");
  process.stdout.write(\`\${mLabel} · \${eff}\\n\`);
}
process.stdin.resume();
setTimeout(() => process.exit(0), 30000);
`,
    "utf8",
  );
  const faithfulAgy = `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(agyImpl)} "$@"\n`;

  const app = await launchApp({
    mainProcess: true,
    engines: [
      { id: "agy", label: "Antigravity CLI", bin: "agy", args: [] },
      { id: "agy-orchestrator", label: "Antigravity Orchestrator", bin: "agy", args: ["--model", "gemini-pro-orchestrator"] },
      { id: "vl-agy-orchestrator", label: "Via Lattea Orchestrator", bin: "agy", args: ["--model", "gemini-pro-orchestrator-neon", "--effort", "high"] },
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
    ],
    programs: { agy: faithfulAgy },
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
            match: "launch generic xhigh",
            structured: {
              say: "Launching orchestrator with generic xhigh effort.",
              steps: [
                {
                  kind: "start",
                  engine: "agy-orchestrator",
                  workspace: "repo",
                  prompt: "Generic effort test",
                  effort: "xhigh",
                },
              ],
            },
          },
          {
            match: "launch via lattea",
            structured: {
              say: "Launching Via Lattea orchestrator.",
              steps: [
                {
                  kind: "start",
                  engine: "vl-agy-orchestrator",
                  workspace: "repo",
                  prompt: "Via Lattea test",
                  effort: "xhigh",
                },
              ],
            },
          },
          {
            match: "launch forced mismatch",
            structured: {
              say: "Launching with forced mismatch.",
              steps: [
                {
                  kind: "start",
                  engine: "agy-orchestrator",
                  workspace: "repo",
                  prompt: "FORCE_MISMATCH check",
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

  const readSpawns = () =>
    fs.existsSync(argsLog)
      ? fs
          .readFileSync(argsLog, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
          .filter((argv) => argv[0] !== "models")
      : [];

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

  // 1. Exact repro: saved agent + explicit agy-orchestrator + Neon XHigh / Helium XHigh
  await app.call("orchestrator.ask", "launch core engineer");
  await app.waitFor(() => readSpawns().length >= 1, { what: "first agy orchestrator launch" });
  const argv1 = readSpawns().at(-1)!;
  expect(argv1.filter((a) => a === "--model")).toHaveLength(1);
  expect(argv1).toContain("gemini-pro-orchestrator-neon");
  expect(argv1).not.toContain("--effort");
  const settings1 = JSON.parse(argv1[argv1.indexOf("--settings") + 1]) as { orchestrator: { planner: string; executor: string } };
  expect(settings1.orchestrator).toEqual({ planner: "Gemini Neon (XHigh)", executor: "Gemini Helium (XHigh)" });

  await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string }>>("live.list");
      const snap = live.length ? await app.call<{ plain?: string }>("pty.snapshot", live.at(-1)!.ptyId) : { plain: "" };
      const text = snap.plain ?? "";
      return (
        text.includes("Orchestrator · Gemini Neon · xhigh") &&
        text.includes("Planner: Gemini Neon (xhigh)") &&
        text.includes("Executor: Gemini Helium (xhigh)") &&
        text.includes("BRIEF_MARKER_PRINCIPAL") &&
        text.includes("SKILL_MARKER_BOUNDARIES")
      );
    },
    { what: "status bar, picker, brief, and skill with both efforts at xhigh" },
  );

  // 2. Generic effort alone on agy-orchestrator applies to BOTH planner and executor
  await app.call("orchestrator.ask", "launch generic xhigh");
  await app.waitFor(() => readSpawns().length >= 2, { what: "generic xhigh orchestrator launch" });
  await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string }>>("live.list");
      const snaps = await Promise.all(live.map((s) => app.call<{ plain?: string }>("pty.snapshot", s.ptyId)));
      return snaps.some((s) => {
        const t = s.plain ?? "";
        return t.includes("Generic effort test") && t.includes("Orchestrator · Gemini Neon · xhigh") && t.includes("Executor: Gemini Helium (xhigh)");
      });
    },
    { what: "generic effort applied to both planner and executor" },
  );

  // 3. Via Lattea variant with saved `--effort high` launches cleanly at xhigh without conflict
  await app.call("orchestrator.ask", "launch via lattea");
  await app.waitFor(() => readSpawns().length >= 3, { what: "Via Lattea orchestrator launch" });
  const argv3 = readSpawns().at(-1)!;
  expect(argv3).not.toContain("--effort");
  await app.waitFor(
    async () => {
      const live = await app.call<Array<{ ptyId: string }>>("live.list");
      const snaps = await Promise.all(live.map((s) => app.call<{ plain?: string }>("pty.snapshot", s.ptyId)));
      return snaps.some((s) => {
        const t = s.plain ?? "";
        return t.includes("Via Lattea test") && t.includes("Orchestrator · Gemini Neon · xhigh") && t.includes("Executor: Gemini Helium (xhigh)");
      });
    },
    { what: "Via Lattea variant stripped saved --effort and launched at xhigh" },
  );

  // 4. Forced mismatch is surfaced explicitly to Viby and the person instead of silently ignored
  fs.writeFileSync(mismatchFlag, "1");
  await app.call("orchestrator.ask", "launch forced mismatch");
  await app.waitFor(
    async () => {
      const view = await app.call<{ turns: Array<{ text?: string; steps?: Array<{ result?: string }> }> }>("orchestrator.get");
      return (
        view.turns.some((t) => (t.text ?? "").includes("requested xhigh, got high")) &&
        view.turns.some((t) => (t.steps ?? []).some((s) => s.result?.includes("requested xhigh, got high")))
      );
    },
    { what: "explicit mismatch warning surfaced to Viby and step result" },
  );

  // 5. Invalid combo (single-model + effort on agy-orchestrator) rejected loudly with zero spawn
  const spawnsBefore = readSpawns().length;
  await app.call("orchestrator.ask", "launch invalid");
  await app.waitFor(
    async () => {
      const turns = (await app.call<{ turns: Array<{ steps?: Array<{ issueDetail?: string }> }> }>("orchestrator.get")).turns;
      return Boolean(turns.at(-1)?.steps?.[0]?.issueDetail);
    },
    { what: "invalid launch combo rejected with explicit issueDetail" },
  );
  expect(readSpawns().length).toBe(spawnsBefore);
});
