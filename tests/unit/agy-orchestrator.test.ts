import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAgyOrchestratorFromOptions, readBrainOutput, resolvePlan } from "../../src/core/orchestrator.js";
import { agyModelEntries, agyModels, type BrainRun } from "../../src/core/service/orchestrator.js";
import {
  AGY_ORCHESTRATOR_DEFAULTS,
  agyEffortLabel,
  agyOrchestratorEntryModel,
  agyOrchestratorSettingsPatch,
  agyRoleDisplayLabel,
  agyRoleModelId,
  describeCliCapabilities,
  formatAgyOrchestratorSummary,
  isAgyOrchestratorRow,
  launchOptionArgs,
  normalizeAgyOrchestrator,
  normalizeEffort,
  parseAgyLaunchScreen,
  parseAgyModelCatalog,
  parseAgySettingsOrchestrator,
  resolveAgyOrchestratorLaunch,
  resolveAgySingleModel,
  sameAgyOrchestrator,
  stripArgsEffort,
  validateLaunchConfig,
  verifyAgyLaunchConfig,
  withAgySettings,
} from "../../src/shared/launch-options.js";
import { resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

function withAgy() {
  const ctx = setup();
  const enginesFile = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
  engines.engines.push(
    { id: "agy", label: "Antigravity CLI", bin: "argy", args: [] },
    { id: "claude", label: "Claude Code", bin: "argy", args: [] },
  );
  fs.writeFileSync(enginesFile, JSON.stringify(engines));
  return ctx;
}

const DEFAULT_CFG = { enabled: true as const, ...AGY_ORCHESTRATOR_DEFAULTS };

describe("Antigravity Orchestrator helpers and CLI args", () => {
  it("normalizes roles, preserves exact Helium slug without -4-, and rejects disabled/invalid values", () => {
    expect(normalizeAgyOrchestrator(null)).toBeUndefined();
    expect(normalizeAgyOrchestrator({ enabled: false })).toBeUndefined();
    const cfg = normalizeAgyOrchestrator({
      enabled: true,
      planner: "neon:xhigh",
      executor: { model: "gemini-4-helium", effort: "xhigh" },
    });
    expect(cfg).toEqual({
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "xhigh" },
      executor: { model: "gemini-helium", effort: "xhigh" },
    });
    expect(agyRoleModelId(cfg!.planner)).toBe("gemini-4-neon-xhigh");
    expect(agyRoleModelId(cfg!.executor)).toBe("gemini-helium-xhigh");
    expect(agyRoleModelId(undefined)).toBe("");
    expect(agyRoleModelId({ model: "bad model" })).toBe("");
    expect(agyRoleModelId({ model: "gemini-4-neon-high", effort: "low" })).toBe("gemini-4-neon-high");

    expect(agyOrchestratorEntryModel(cfg!)).toBe("gemini-pro-orchestrator-neon");
    expect(agyOrchestratorEntryModel({ enabled: true, planner: { model: "gemini-4-carbon", effort: "high" } })).toBe("gemini-pro-orchestrator");
    expect(agyOrchestratorEntryModel({ enabled: true, planner: { model: "gemini-4-neon" } }, ["gemini-pro-orchestrator", "gemini-pro-orchestrator-neon"])).toBe("gemini-pro-orchestrator-neon");
    expect(agyOrchestratorEntryModel({ enabled: true, planner: { model: "gemini-4-argon" } }, ["custom-orch"])).toBe("custom-orch");
    expect(agyOrchestratorEntryModel({ enabled: true, planner: { model: "gemini-4-argon" } })).toBe("gemini-pro-orchestrator-argon");

    expect(agyOrchestratorSettingsPatch(null)).toBeNull();
    expect(agyOrchestratorSettingsPatch({ enabled: true })).toBeNull();
    // agy 1.5.32 --settings matches column-2 display labels, never raw CLI slugs.
    expect(agyOrchestratorSettingsPatch(cfg)).toEqual({
      orchestrator: {
        planner: "Gemini Neon (XHigh)",
        executor: "Gemini Helium (XHigh)",
      },
    });
    expect(
      agyOrchestratorSettingsPatch(cfg, [
        { id: "gemini-4-neon-xhigh", label: "Gemini Neon (XHigh)" },
        { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)" },
      ]),
    ).toEqual({
      orchestrator: {
        planner: "Gemini Neon (XHigh)",
        executor: "Gemini Helium (XHigh)",
      },
    });
    expect(agyRoleDisplayLabel({ model: "gemini-4-carbon", effort: "low" })).toBe("Gemini Carbon (Low)");
    expect(agyRoleDisplayLabel({ model: "claude-opus-5-5", effort: "high" })).toBe("Claude Opus 5.5 (High)");
    expect(agyRoleDisplayLabel(undefined)).toBe("");
    expect(agyEffortLabel("xhigh")).toBe("XHigh");
    expect(agyEffortLabel("")).toBe("");
    expect(normalizeEffort("Extra High")).toBe("xhigh");
    expect(normalizeEffort("x-high")).toBe("xhigh");
    expect(normalizeEffort("med")).toBe("medium");
    expect(normalizeEffort("min")).toBe("minimal");
    expect(resolveAgySingleModel("neon")).toBe("gemini-4-neon");
    expect(resolveAgySingleModel("Gemini Neon (XHigh)")).toBe("gemini-4-neon-xhigh");
    expect(resolveAgySingleModel("Orchestrator (Neon)")).toBe("gemini-pro-orchestrator-neon");
    expect(resolveAgySingleModel("Orchestrator (Carbon)")).toBe("gemini-pro-orchestrator");
    expect(resolveAgySingleModel("neon-xhigh")).toBe("gemini-4-neon-xhigh");
    expect(resolveAgySingleModel("gemini-custom-low")).toBe("gemini-custom-low");
    expect(resolveAgySingleModel("")).toBe("");
    expect(
      normalizeAgyOrchestrator({
        enabled: true,
        planner: "Gemini Neon (XHigh)",
        executor: "Gemini Helium extra high",
      }),
    ).toEqual({
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "xhigh" },
      executor: { model: "gemini-helium", effort: "xhigh" },
    });
    expect(
      normalizeAgyOrchestrator({
        enabled: true,
        planner: { model: "Gemini Carbon (Low)" },
        executor: { model: "Claude Sonnet 5.5", effort: "extra-high" },
      }),
    ).toEqual({
      enabled: true,
      planner: { model: "gemini-4-carbon", effort: "low" },
      executor: { model: "claude-sonnet-5-5", effort: "xhigh" },
    });

    expect(formatAgyOrchestratorSummary(undefined)).toBe("");
    expect(formatAgyOrchestratorSummary(cfg)).toBe("Orchestrator · Neon xhigh → Helium xhigh");
    expect(sameAgyOrchestrator(cfg, { enabled: true, planner: { model: "neon", effort: "xhigh" }, executor: { model: "helium", effort: "xhigh" } })).toBe(true);
    expect(sameAgyOrchestrator(cfg, DEFAULT_CFG)).toBe(true);
    expect(sameAgyOrchestrator(cfg, { enabled: true, planner: { model: "carbon", effort: "high" } })).toBe(false);
  });

  it("merges flat --settings safely and emits --model <entry> with no --effort flag", () => {
    const patch = agyOrchestratorSettingsPatch(DEFAULT_CFG)!;
    expect(withAgySettings([], patch)).toEqual(["--settings", JSON.stringify(patch)]);
    expect(withAgySettings(['--settings={"theme":"dark","orchestrator":{"old":true}}'], patch)).toEqual([
      "--settings",
      JSON.stringify({ theme: "dark", orchestrator: { old: true, planner: "Gemini Neon (XHigh)", executor: "Gemini Helium (XHigh)" } }),
    ]);
    // Malformed or non-object JSON leaves existing args intact.
    expect(withAgySettings(["--settings", "{broken"], patch)).toEqual(["--settings", "{broken"]);
    expect(withAgySettings(["--settings", "[1,2]"], patch)).toEqual(["--settings", "[1,2]"]);

    const row = { id: "agy", bin: "agy" };
    expect(launchOptionArgs(row, { agyOrchestrator: DEFAULT_CFG, effort: "low" })).toEqual([
      "--model",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(launchOptionArgs(row, { model: "gemini-pro-orchestrator-neon", effort: "xhigh" })).toEqual([
      "--model",
      "gemini-pro-orchestrator-neon",
    ]);
  });

  it("parses agy models output with spinner CR frames, tabs, and multi-space gaps", () => {
    const raw = "\rLoading...\rFetching models...\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\ngemini-helium-high   Gemini Helium (High)\ngemini-pro-orchestrator-neon  Orchestrator (Neon)\n";
    expect(agyModels(raw)).toEqual(["gemini-4-neon-xhigh", "gemini-helium-high", "gemini-pro-orchestrator-neon"]);
    expect(agyModelEntries(raw)).toEqual([
      { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
      { id: "gemini-helium-high", label: "Gemini Helium (High)" },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    ]);
    const catalog = parseAgyModelCatalog(["gemini-4-neon-max", "gemini-custom-low", "gemini-pro-orchestrator-neon"]);
    expect(catalog.orchestratorModels).toContain("gemini-pro-orchestrator-neon");
    expect(catalog.families.find((f) => f.id === "gemini-4-neon")?.efforts).toContain("max");
    expect(catalog.families.find((f) => f.id === "gemini-custom")?.efforts).toEqual(["low"]);
  });

  it("handles generic effort on orchestrator rows, partial overrides, Via Lattea variants, and effort stripping", () => {
    const vlOrch = {
      id: "vl-agy-orchestrator",
      bin: "agy",
      label: "Via Lattea Orchestrator",
      args: [
        "--model",
        "gemini-pro-orchestrator-neon",
        "--effort",
        "high",
        "--settings",
        JSON.stringify({ orchestrator: { planner: "Gemini Neon (High)", executor: "Gemini Helium (High)" } }),
      ],
    };
    expect(isAgyOrchestratorRow(vlOrch)).toBe(true);
    expect(isAgyOrchestratorRow({ id: "vl-agy", bin: "agy", args: ['--settings={"orchestrator":{"planner":"Gemini Neon (Low)"}}'] })).toBe(true);
    expect(parseAgySettingsOrchestrator(vlOrch.args)).toEqual({
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "high" },
      executor: { model: "gemini-helium", effort: "high" },
    });
    expect(parseAgySettingsOrchestrator(["--settings", "{broken"])).toBeUndefined();
    expect(parseAgySettingsOrchestrator(["--settings", "[1]"])).toBeUndefined();
    expect(parseAgySettingsOrchestrator(["--settings", '{"theme":"dark"}'])).toBeUndefined();
    expect(stripArgsEffort(["--effort", "high", "--effort=low", "--foo"])).toEqual(["--foo"]);

    // Generic effort alone applies to BOTH planner and executor on orchestrator rows.
    const bothXhigh = resolveAgyOrchestratorLaunch(vlOrch, { effort: "extra high" });
    expect(bothXhigh).toEqual({
      agyOrchestrator: {
        enabled: true,
        planner: { model: "gemini-4-neon", effort: "xhigh" },
        executor: { model: "gemini-helium", effort: "xhigh" },
      },
      effort: "",
    });
    expect(validateLaunchConfig(vlOrch, { effort: "xhigh" })).toEqual({ ok: true });
    expect(validateLaunchConfig(vlOrch, { effort: "bogus" }).ok).toBe(false);
    expect(describeCliCapabilities(vlOrch)).toContain("generic effort applies to both");

    // Executor-only override preserves saved Neon entry model and saved planner role.
    expect(agyOrchestratorEntryModel({ enabled: true, executor: { model: "gemini-helium", effort: "low" } }, undefined, vlOrch.args)).toBe("gemini-pro-orchestrator-neon");
    expect(agyOrchestratorEntryModel({ enabled: true, executor: { model: "gemini-helium", effort: "low" } }, ["gemini-pro-orchestrator-neon"], vlOrch.args)).toBe("gemini-pro-orchestrator-neon");
    const execOnly = resolveAgyOrchestratorLaunch(vlOrch, {
      explicit: { enabled: true, executor: { model: "gemini-helium", effort: "low" } },
    });
    expect(execOnly.agyOrchestrator).toEqual({
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "high" },
      executor: { model: "gemini-helium", effort: "low" },
    });

    // Single-model agy row with saved --model alias / label + invalid effort check.
    expect(launchOptionArgs({ id: "agy", bin: "agy" }, { model: "Gemini Neon", effort: "extra high" })).toEqual([
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ]);
    expect(validateLaunchConfig({ id: "agy", bin: "agy" }, { model: "gemini-4-carbon", effort: "xhigh" }).ok).toBe(false);
    expect(validateLaunchConfig({ id: "agy", bin: "agy" }, { model: "gemini-4-carbon", effort: "bogus" }).ok).toBe(false);
    expect(resolveAgyOrchestratorLaunch({ id: "claude", bin: "claude" }, { effort: "Extra High" })).toEqual({
      agyOrchestrator: undefined,
      effort: "xhigh",
    });
  });

  it("parses real agy 1.5.32 screens and flags mismatches loudly", () => {
    const okScreen = "\x1b[32mOrchestrator · Gemini Neon · xhigh\x1b[0m\nPlanner: Gemini Neon (XHigh)\nExecutor: Gemini Helium (XHigh)\n";
    const obsOk = parseAgyLaunchScreen(okScreen);
    expect(obsOk).toEqual({
      mode: "orchestrator",
      statusModel: "gemini-4-neon",
      statusEffort: "xhigh",
      planner: { model: "gemini-4-neon", effort: "xhigh" },
      executor: { model: "gemini-helium", effort: "xhigh" },
    });
    expect(verifyAgyLaunchConfig({ agyOrchestrator: DEFAULT_CFG }, obsOk)).toMatchObject({ status: "matched" });

    // Exact user bug: models landed, both efforts stayed at high.
    const bugScreen = "Planner: Gemini Neon (high)\nExecutor: Gemini Helium (high)\nOrchestrator · Gemini Neon · high\n";
    const obsBug = parseAgyLaunchScreen(bugScreen);
    const bad = verifyAgyLaunchConfig({ agyOrchestrator: DEFAULT_CFG }, obsBug);
    expect(bad.status).toBe("mismatch");
    if (bad.status === "mismatch") {
      expect(bad.mismatches).toEqual([
        "Planner effort requested xhigh, got high.",
        "Executor effort requested xhigh, got high.",
      ]);
    }

    // Two-line /model layout, single-model status, and CLI error banner.
    const twoLine = parseAgyLaunchScreen("Planner: Gemini Carbon\nEffort: low\nExecutor: Gemini Hydrogen\nEffort: medium\n");
    expect(twoLine.planner).toEqual({ model: "gemini-4-carbon", effort: "low" });
    expect(twoLine.executor).toEqual({ model: "gemini-4-hydrogen", effort: "medium" });
    expect(verifyAgyLaunchConfig({ model: "gemini-4-neon", effort: "xhigh" }, parseAgyLaunchScreen("Gemini Neon · xhigh")).status).toBe("matched");
    expect(verifyAgyLaunchConfig({ model: "gemini-4-neon", effort: "xhigh" }, parseAgyLaunchScreen("Gemini Neon · high")).status).toBe("mismatch");
    expect(verifyAgyLaunchConfig({ agyOrchestrator: DEFAULT_CFG }, parseAgyLaunchScreen("Gemini Neon · high")).status).toBe("mismatch");
    expect(verifyAgyLaunchConfig({ agyOrchestrator: DEFAULT_CFG }, parseAgyLaunchScreen('Error: "gemini-pro-orchestrator-neon" is no longer available')).status).toBe("mismatch");
    expect(verifyAgyLaunchConfig({ agyOrchestrator: DEFAULT_CFG }, parseAgyLaunchScreen("loading...")).status).toBe("pending");
    expect(verifyAgyLaunchConfig({ model: "gemini-4-neon", effort: "xhigh" }, parseAgyLaunchScreen("starting...")).status).toBe("pending");
  });
});

describe("Antigravity Orchestrator persistence across Agents, Chats, Launches, and Viby", () => {
  it("persists, updates, and clears agyOrchestrator on saved agents and chats", async () => {
    const ctx = withAgy();
    const dir = tempDir();
    const cfg = { enabled: true, planner: { model: "gemini-4-neon", effort: "xhigh" }, executor: { model: "gemini-helium", effort: "xhigh" } };

    const agent = ctx.svc.saveAgent({ name: "Architect", engine: "agy", places: [dir], brief: "Plan cleanly.", agyOrchestrator: cfg });
    expect(agent.agyOrchestrator).toEqual(cfg);

    // Explicit null clears it.
    const cleared = ctx.svc.saveAgent({ id: agent.id, name: "Architect", engine: "agy", places: [dir], brief: "Plan cleanly.", agyOrchestrator: null });
    expect(cleared.agyOrchestrator).toBeUndefined();

    // Switching away from Antigravity drops it.
    const restored = ctx.svc.saveAgent({ id: agent.id, name: "Architect", engine: "agy", places: [dir], brief: "Plan cleanly.", agyOrchestrator: cfg });
    expect(restored.agyOrchestrator).toEqual(cfg);
    const switched = ctx.svc.saveAgent({ id: agent.id, name: "Architect", engine: "claude", places: [dir], brief: "Plan cleanly." });
    expect(switched.agyOrchestrator).toBeUndefined();

    // Chat create, setLaunchOptions, engine switch clear, and launch args.
    const chat = ctx.svc.createChat({ engine: "agy", agyOrchestrator: cfg });
    expect(chat.agyOrchestrator).toEqual(cfg);
    const updatedChat = ctx.svc.setChatLaunchOptions(chat.id, { enabled: true, planner: { model: "gemini-4-carbon", effort: "high" }, executor: { model: "gemini-4-hydrogen", effort: "medium" } });
    expect(updatedChat.agyOrchestrator?.planner?.model).toBe("gemini-4-carbon");
    const clearedChat = ctx.svc.setChatLaunchOptions(chat.id, null);
    expect(clearedChat.agyOrchestrator).toBeUndefined();
    ctx.svc.setChatLaunchOptions(chat.id, cfg);
    const chatClaude = ctx.svc.setChatEngine(chat.id, "claude");
    expect(chatClaude.agyOrchestrator).toBeUndefined();

    // Launch via ServiceCore forwards flat --settings and persists RunMeta.agyOrchestrator.
    const ws = ctx.svc.addWorkspace(dir).workspaces[0];
    const launched = await ctx.svc.startEngine({ workspaceId: ws.id, engineId: "agy", prompt: "Ship it", agyOrchestrator: cfg });
    expect(launched.ptyId).toBeTruthy();
    const spawn = ctx.spawns.at(-1)!;
    expect(spawn.argv).toContain("gemini-pro-orchestrator-neon");
    expect(spawn.argv).not.toContain("--effort");
    expect(spawn.argv).toContain("--settings");
    const settingsIdx = spawn.argv.indexOf("--settings");
    expect(JSON.parse(spawn.argv[settingsIdx + 1])).toEqual({
      orchestrator: { planner: "Gemini Neon (XHigh)", executor: "Gemini Helium (XHigh)" },
    });
    const run = ctx.svc.listRuns().find((r) => r.id === launched.runId);
    expect(run?.agyOrchestrator).toEqual(cfg);

    await ctx.svc.close();
  });

  it("parses options in Viby plans, edits steps pre-launch, carries out agent/start steps, and bypasses start reflex", async () => {
    const ctx = withAgy();
    const dir = tempDir();
    const ws = ctx.svc.addWorkspace(dir).workspaces[0];

    expect(parseAgyOrchestratorFromOptions("orchestrator=on, planner=neon:xhigh, executor=helium:xhigh", "agy")).toEqual({
      set: true,
      value: DEFAULT_CFG,
    });
    expect(parseAgyOrchestratorFromOptions("orchestrator=off", "agy")).toEqual({ set: true, value: undefined });
    expect(parseAgyOrchestratorFromOptions("orchestrator=on", "claude")).toEqual({ set: false });
    expect(parseAgyOrchestratorFromOptions("plannerModel=gemini-4-carbon, plannerEffort=high, executorEffort=medium", "agy")).toEqual({
      set: true,
      value: { enabled: true, planner: { model: "gemini-4-carbon", effort: "high" }, executor: { model: "gemini-helium", effort: "medium" } },
    });

    const planCtx = await ctx.svc.orchestrator.context(true);
    // Direct start reflex skips orchestrator/planner/executor requests so the planner configures them.
    expect(resolveLocalReflex(`start agy in ${ws.name} with orchestrator planner neon executor helium`, planCtx)).toBeNull();

    const planned = resolvePlan(
      {
        say: "Starting.",
        steps: [
          { kind: "agent", action: "create", name: "OrchDev", engine: "agy", workspace: ws.name, prompt: "Build.", options: "orchestrator=on, planner=neon:xhigh, executor=helium:xhigh" },
          { kind: "start", engine: "agy", workspace: ws.name, prompt: "Fix bug", options: "orchestrator=on, planner=carbon:high, executor=hydrogen:xhigh" },
        ],
      },
      planCtx,
    );
    expect(planned[0].agyOrchestrator).toEqual(DEFAULT_CFG);
    expect(planned[1].agyOrchestrator).toEqual({
      enabled: true,
      planner: { model: "gemini-4-carbon", effort: "high" },
      executor: { model: "gemini-4-hydrogen", effort: "xhigh" },
    });

    // Run through OrchestratorService in plan mode so we can editStep before Go.
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode: "plan" } });
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({
        say: "I'll start Antigravity.",
        steps: [
          { kind: "agent", action: "create", name: "OrchAgent", engine: "agy", workspace: ws.name, prompt: "Help.", options: "orchestrator=on" },
          { kind: "start", engine: "agy", workspace: ws.name, prompt: "Build it", options: "orchestrator=on, planner=neon:xhigh, executor=helium:xhigh" },
        ],
      }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("start agy orchestrator");
    const waiting = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(waiting.plan).toBe("waiting");
    ctx.svc.orchestratorEditStep(waiting.id, waiting.steps![1].id, {
      agyOrchestrator: { enabled: true, planner: { model: "gemini-4-carbon", effort: "medium" }, executor: { model: "gemini-helium", effort: "high" } },
    });
    const edited = ctx.svc.orchestratorView().turns.find((t) => t.id === waiting.id)!;
    expect(edited.steps![1].agyOrchestrator?.planner).toEqual({ model: "gemini-4-carbon", effort: "medium" });

    // Clear with null, then set back and execute.
    ctx.svc.orchestratorEditStep(waiting.id, waiting.steps![1].id, { agyOrchestrator: null });
    const cleared = ctx.svc.orchestratorView().turns.find((t) => t.id === waiting.id)!;
    expect(cleared.steps![1].agyOrchestrator).toBeUndefined();
    ctx.svc.orchestratorEditStep(waiting.id, waiting.steps![1].id, { agyOrchestrator: DEFAULT_CFG });

    await ctx.svc.orchestratorRun(waiting.id);
    await until(() => ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");
    expect(ctx.svc.listAgents().find((a) => a.name === "OrchAgent")?.agyOrchestrator).toEqual(DEFAULT_CFG);
    const agySpawn = ctx.spawns.at(-1)!;
    expect(agySpawn.argv).toContain("gemini-pro-orchestrator-neon");
    expect(agySpawn.argv).not.toContain("--effort");

    await ctx.svc.close();
  });

  it("preserves cliMode and planner/executor model & effort through readBrainOutput (camelCase and snake_case)", () => {
    const camel = readBrainOutput(
      JSON.stringify({
        say: "Starting orchestrator.",
        steps: [
          {
            kind: "start",
            engine: "agy-orchestrator",
            workspace: "app",
            cliMode: "plan",
            plannerModel: "gemini-4-neon",
            plannerEffort: "xhigh",
            executorModel: "gemini-helium",
            executorEffort: "high",
          },
        ],
      }),
    );
    expect(camel.plan?.steps[0]).toMatchObject({
      kind: "start",
      cliMode: "plan",
      plannerModel: "gemini-4-neon",
      plannerEffort: "xhigh",
      executorModel: "gemini-helium",
      executorEffort: "high",
    });

    const snake = readBrainOutput(
      JSON.stringify({
        say: "Starting orchestrator.",
        steps: [
          {
            kind: "start",
            engine: "agy-orchestrator",
            workspace: "app",
            cli_mode: "acceptEdits",
            planner_model: "gemini-4-neon",
            planner_effort: "xhigh",
            executor_model: "gemini-helium",
            executor_effort: "xhigh",
          },
        ],
      }),
    );
    expect(snake.plan?.steps[0]).toMatchObject({
      kind: "start",
      cliMode: "acceptEdits",
      plannerModel: "gemini-4-neon",
      plannerEffort: "xhigh",
      executorModel: "gemini-helium",
      executorEffort: "xhigh",
    });
  });

  it("retries once on post-launch mismatch and warns Viby + person when mismatch persists", async () => {
    const ctx = withAgy();
    const dir = tempDir();
    const ws = ctx.svc.addWorkspace(dir).workspaces[0];
    ctx.svc.orchestrator.agyVerifyPollMs = 10;
    ctx.svc.orchestrator.agyVerifyTimeoutMs = 120;
    const warnings: string[] = [];
    ctx.svc.options.host.logWarn = (msg) => warnings.push(msg);

    let spawnCount = 0;
    // First spawn (pty-1) falls back to high; retry (pty-2) succeeds with xhigh.
    ctx.svc.options.host.screen = async (ptyId) =>
      ptyId === "pty-1"
        ? "Orchestrator · Gemini Neon · high\nPlanner: Gemini Neon (high)\nExecutor: Gemini Helium (high)\n"
        : "Orchestrator · Gemini Neon · xhigh\nPlanner: Gemini Neon (XHigh)\nExecutor: Gemini Helium (XHigh)\n";
    ctx.svc.orchestrator.runner = async (argv): Promise<BrainRun> => {
      if (argv[1] === "models") {
        return {
          code: 0,
          stdout: "gemini-4-neon-xhigh\tGemini Neon (XHigh)\ngemini-helium-xhigh\tGemini Helium (XHigh)\n",
          stderr: "",
          timedOut: false,
        };
      }
      spawnCount += 1;
      return {
        code: 0,
        stdout: JSON.stringify({
          say: "Starting.",
          steps: [
            {
              kind: "start",
              engine: "agy",
              workspace: ws.name,
              prompt: "Build",
              plannerModel: "gemini-4-neon",
              plannerEffort: "xhigh",
              executorModel: "gemini-helium",
              executorEffort: "xhigh",
            },
          ],
        }),
        stderr: "",
        timedOut: false,
      };
    };
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode: "never" } });
    await ctx.svc.orchestratorAsk("start agy xhigh");
    await until(() => ctx.spawns.length >= 2);
    expect(spawnCount).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(warnings).toEqual([]);

    // Persistent mismatch: retries once (spawns 2 -> 4 total), records step.result, logs warn, posts Viby warning turn.
    ctx.svc.options.host.screen = async () => "Orchestrator · Gemini Neon · high\nPlanner: Gemini Neon (high)\nExecutor: Gemini Helium (high)\n";
    await ctx.svc.orchestratorAsk("start agy xhigh again");
    await until(() => warnings.length > 0);
    expect(ctx.spawns.length).toBeGreaterThanOrEqual(4);
    expect(warnings[0]).toContain("requested xhigh, got high");
    const turns = ctx.svc.orchestratorView().turns;
    expect(turns.some((t) => (t.text ?? "").includes("Antigravity started with a different configuration than requested"))).toBe(true);
    const stepWithResult = turns.flatMap((t) => t.steps ?? []).find((s) => s.result?.includes("requested xhigh, got high"));
    expect(stepWithResult).toBeTruthy();

    await ctx.svc.close();
  });

  it("strips saved --model and --effort on Via Lattea agy rows when launching", async () => {
    const ctx = setup();
    const enginesFile = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
    engines.engines.push({
      id: "vl-agy",
      label: "Via Lattea AGY",
      bin: "argy",
      args: ["--model", "gemini-4-neon-high", "--effort", "high"],
    });
    fs.writeFileSync(enginesFile, JSON.stringify(engines));
    const dir = tempDir();
    const ws = ctx.svc.addWorkspace(dir).workspaces[0];

    const vlEngine = ctx.svc.resolveEngine("vl-agy")!;
    await ctx.svc.launch({
      origin: "code",
      title: "VL single",
      engine: vlEngine,
      cwd: ws.path,
      workspaceId: ws.id,
      prompt: "",
      promptText: null,
      model: "gemini-4-neon",
      effort: "extra high",
    });
    const singleSpawn = ctx.spawns.at(-1)!;
    expect(singleSpawn.argv.filter((a) => a === "--model")).toHaveLength(1);
    expect(singleSpawn.argv.filter((a) => a === "--effort")).toHaveLength(1);
    expect(singleSpawn.argv).toContain("xhigh");

    await ctx.svc.startEngine({ workspaceId: ws.id, engineId: "vl-agy", agyOrchestrator: DEFAULT_CFG });
    const orchSpawn = ctx.spawns.at(-1)!;
    expect(orchSpawn.argv.filter((a) => a === "--model")).toHaveLength(1);
    expect(orchSpawn.argv).not.toContain("--effort");
    expect(orchSpawn.argv.join(" ")).toContain('"planner":"Gemini Neon (XHigh)"');
    expect(orchSpawn.argv.join(" ")).toContain('"executor":"Gemini Helium (XHigh)"');

    await ctx.svc.close();
  });
});
