import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseAgyOrchestratorFromOptions, resolvePlan } from "../../src/core/orchestrator.js";
import { agyModels, type BrainRun } from "../../src/core/service/orchestrator.js";
import {
  AGY_ORCHESTRATOR_DEFAULTS,
  agyOrchestratorEntryModel,
  agyOrchestratorSettingsPatch,
  agyRoleModelId,
  formatAgyOrchestratorSummary,
  launchOptionArgs,
  normalizeAgyOrchestrator,
  parseAgyModelCatalog,
  sameAgyOrchestrator,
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
    expect(agyOrchestratorSettingsPatch(cfg)).toEqual({
      orchestrator: {
        planner: "gemini-4-neon-xhigh",
        executor: "gemini-helium-xhigh",
      },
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
      JSON.stringify({ theme: "dark", orchestrator: { old: true, planner: "gemini-4-neon-xhigh", executor: "gemini-helium-xhigh" } }),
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
    const catalog = parseAgyModelCatalog(["gemini-4-neon-max", "gemini-custom-low", "gemini-pro-orchestrator-neon"]);
    expect(catalog.orchestratorModels).toContain("gemini-pro-orchestrator-neon");
    expect(catalog.families.find((f) => f.id === "gemini-4-neon")?.efforts).toContain("max");
    expect(catalog.families.find((f) => f.id === "gemini-custom")?.efforts).toEqual(["low"]);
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
      orchestrator: { planner: "gemini-4-neon-xhigh", executor: "gemini-helium-xhigh" },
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
});
