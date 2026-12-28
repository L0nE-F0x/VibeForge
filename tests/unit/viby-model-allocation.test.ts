import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolvePlan } from "../../src/core/orchestrator.js";
import {
  canonicalizeModelName,
  inferEngineKindForModel,
  parseArgsLaunchConfig,
  validateLaunchConfig,
} from "../../src/shared/launch-options.js";
import { requestedWorker, strayWorker } from "../../src/shared/orchestrator-intent.js";
import { stepIssue, type PlanContext } from "../../src/shared/orchestrator.js";
import { setup, started } from "./fixtures/service-harness.js";

function crewContext(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    now: Date.parse("2026-12-28T05:30:00.000Z"),
    defaultEngine: "claude",
    workspaces: [{ id: "ws-br", name: "Base Reality", folder: "/projects/base-reality", git: true, specFiles: ["AGENTS.md"] }],
    engines: [
      { id: "claude", label: "Claude Code", available: true },
      {
        id: "codex",
        label: "Codex",
        available: true,
        models: [
          { id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], current: true },
          { id: "gpt-6-luna", efforts: ["low", "medium", "high", "xhigh", "max"] },
        ],
      },
      { id: "agy", label: "Antigravity CLI", available: true },
      { id: "grok", label: "Grok Build", available: true },
    ],
    running: [],
    ...overrides,
  };
}

describe("Failure 5: Explicit model & CLI allocation, model-family engine inference, and saved-agent persistence", () => {
  describe("canonicalizeModelName, inferEngineKindForModel, and cross-engine mismatch rejection", () => {
    it("canonicalizes spoken and display model labels ('GPT-6.3 Astra' -> 'gpt-6.3-astra') and infers owning CLI kinds", () => {
      expect(canonicalizeModelName("GPT-6.3 Astra", ["gpt-6.3-astra", "gpt-6-luna"])).toBe("gpt-6.3-astra");
      expect(canonicalizeModelName("gpt 6.3 astra", ["gpt-6.3-astra"])).toBe("gpt-6.3-astra");

      expect(inferEngineKindForModel("GPT-6.3 Astra", { codexModels: ["gpt-6.3-astra"] })).toBe("codex");
      expect(inferEngineKindForModel("gpt-6.3-astra")).toBe("codex");
      expect(inferEngineKindForModel("claude-opus-4-7")).toBe("claude");
      expect(inferEngineKindForModel("gemini-4-neon")).toBe("agy");
      expect(inferEngineKindForModel("grok-4")).toBe("grok");
    });

    it("rejects cross-engine model-family mismatches in validateLaunchConfig instead of silently spawning on the wrong CLI", () => {
      const claude = { id: "claude", label: "Claude Code", bin: "claude", args: [] };
      const codex = {
        id: "codex",
        label: "Codex",
        bin: "codex",
        args: [],
        models: [{ id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] }],
      };
      const agy = { id: "agy", label: "Antigravity CLI", bin: "agy", args: [] };

      expect(validateLaunchConfig(claude, { model: "gpt-6.3-astra" }).ok).toBe(false);
      expect(validateLaunchConfig(codex, { model: "claude-sonnet-4-6" }).ok).toBe(false);
      expect(validateLaunchConfig(codex, { model: "gemini-4-neon" }).ok).toBe(false);
      expect(validateLaunchConfig(agy, { model: "gpt-6.3-astra" }).ok).toBe(false);

      expect(validateLaunchConfig(codex, { model: "gpt-6.3-astra", effort: "ultra" })).toEqual({ ok: true });
      expect(validateLaunchConfig(claude, { effort: "max" })).toEqual({ ok: true });
    });
  });

  describe("resolvePlan model->engine inference when defaultEngine === 'claude'", () => {
    it("infers engineId='codex' when engine is omitted and model is 'GPT-6.3 Astra' (never falling back to defaultEngine 'claude')", () => {
      const ctx = crewContext({ defaultEngine: "claude" });
      const steps = resolvePlan(
        {
          say: "Launching Base Reality directors.",
          steps: [
            {
              kind: "start",
              workspace: "Base Reality",
              model: "GPT-6.3 Astra",
              effort: "xhigh",
              prompt: "Lead Base Reality art direction.",
            },
            {
              kind: "start",
              engine: "GPT-6.3 Astra",
              workspace: "Base Reality",
              effort: "ultra",
              prompt: "Lead Base Reality technical game direction.",
            },
          ],
        },
        ctx,
      );

      expect(steps[0]).toMatchObject({
        kind: "start",
        engineId: "codex",
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });
      expect(stepIssue(steps[0], ctx)).toBeNull();

      expect(steps[1]).toMatchObject({
        kind: "start",
        engineId: "codex",
        model: "gpt-6.3-astra",
        effort: "ultra",
      });
      expect(stepIssue(steps[1], ctx)).toBeNull();
    });

    it("rejects an explicit conflicting engine='claude' + model='gpt-6.3-astra' step loudly via stepIssue", () => {
      const ctx = crewContext({ defaultEngine: "claude" });
      const [conflict] = resolvePlan(
        {
          say: "Starting wrong combo.",
          steps: [
            {
              kind: "start",
              engine: "claude",
              model: "gpt-6.3-astra",
              workspace: "Base Reality",
              prompt: "Should not run on Claude.",
            },
          ],
        },
        ctx,
      );
      expect(stepIssue(conflict, ctx)).not.toBeNull();
    });

    it("permits heterogeneous Claude + Codex (GPT-6.3 Astra) + Antigravity crew plans when named in the user prompt, while catching unrequested stray engines", () => {
      const ctx = crewContext();
      const userPrompt =
        "Start Claude on max for Game Director, Codex on GPT-6.3 Astra ultra for Game Director, Codex on GPT-6.3 Astra xhigh for Art and Sound, and Antigravity on Gemini Neon xhigh for Narrative.";
      const firstWorker = requestedWorker(userPrompt, ctx);
      expect(firstWorker?.engineId).toBe("claude");

      const validCrew = resolvePlan(
        {
          say: "Starting all 5 directors.",
          steps: [
            { kind: "start", engine: "claude", effort: "max", workspace: "Base Reality", prompt: "Game Director (Claude)" },
            { kind: "start", engine: "codex", model: "gpt-6.3-astra", effort: "ultra", workspace: "Base Reality", prompt: "Game Director (Codex)" },
            { kind: "start", engine: "codex", model: "gpt-6.3-astra", effort: "xhigh", workspace: "Base Reality", prompt: "Art Director" },
            { kind: "start", engine: "codex", model: "gpt-6.3-astra", effort: "xhigh", workspace: "Base Reality", prompt: "Sound Director" },
            { kind: "start", engine: "agy", model: "gemini-4-neon", effort: "xhigh", workspace: "Base Reality", prompt: "Narrative Director" },
          ],
        },
        ctx,
      );
      expect(strayWorker(validCrew, firstWorker!, userPrompt, ctx)).toBe(false);

      const sneakyGrok = resolvePlan(
        {
          say: "Sneaking Grok in.",
          steps: [
            ...validCrew.map((s) => ({ kind: "start" as const, engine: s.engineId, workspace: "Base Reality", prompt: s.prompt })),
            { kind: "start", engine: "grok", workspace: "Base Reality", prompt: "Uninvited Grok" },
          ],
        },
        ctx,
      );
      expect(strayWorker(sneakyGrok, firstWorker!, userPrompt, ctx)).toBe(true);
    });
  });

  describe("Saved Agent (model, effort, cliMode) persistence, inheritance, and AGENTS.md specFiles context", () => {
    it("persists model, effort, and cliMode on saved Agents, surfaces AGENTS.md in buildContext(), and inherits them across startEngine, Tasks, and Chats", async () => {
      const h = setup();
      h.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "pasty", args: [] },
        { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] },
        { id: "agy", label: "Antigravity CLI", bin: "argy", args: [] },
      ]);
      h.svc.saveSettings({ defaultEngine: "claude" });

      // Write AGENTS.md into the workspace root to verify PlanWorkspace.specFiles discovery.
      fs.writeFileSync(
        path.join(h.place, "AGENTS.md"),
        "# Base Reality Crew\n- Art Director: Codex gpt-6.3-astra xhigh\n- Sound Director: Codex gpt-6.3-astra xhigh\n",
      );
      const ws = h.svc.addWorkspace(h.place).workspaces[0];

      const artDirector = h.svc.saveAgent({
        name: "Art Director",
        brief: "Own visual language and shaders.",
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "xhigh",
        places: [ws.path],
      });
      expect(artDirector).toMatchObject({
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });
      expect(h.svc.listAgents().find((a) => a.id === artDirector.id)).toMatchObject({
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });

      const planCtx = await (h.svc.orchestrator as unknown as { buildContext(): Promise<PlanContext> }).buildContext();
      const wsCtx = planCtx.workspaces.find((item) => item.id === ws.id);
      expect(wsCtx?.specFiles).toContain("AGENTS.md");
      const agCtx = planCtx.agents?.find((item) => item.id === artDirector.id);
      expect(agCtx).toMatchObject({
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });

      // 1. Direct startEngine with agentId (no explicit model/effort passed on call) inherits saved Agent's model & effort!
      const launched = await h.svc.startEngine({
        workspaceId: ws.id,
        engineId: artDirector.engine,
        agentId: artDirector.id,
        prompt: "Build palette shaders.",
      });
      const spawnArgv = h.spawns.at(-1)!.argv;
      expect(spawnArgv).toContain("-m");
      expect(spawnArgv).toContain("gpt-6.3-astra");
      expect(spawnArgv.join(" ")).toContain('model_reasoning_effort="xhigh"');

      const codexRow = h.svc.listEngines().find((e) => e.id === "codex")!;
      expect(parseArgsLaunchConfig(codexRow, spawnArgv)).toMatchObject({
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });
      expect(h.svc.getRun(launched.runId).run.launchOptions).toMatchObject({
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });
      await h.exit(launched.ptyId);

      // 2. Task assigned to Art Director without task-level overrides inherits Art Director's model & effort!
      const task = h.svc.saveTask({
        title: "Render lookbook",
        body: "Generate 3 lighting studies.",
        workspaceId: ws.id,
        agentId: artDirector.id,
      });
      const taskRun = started(await h.svc.executeTask(task.id));
      const taskArgv = h.spawns.at(-1)!.argv;
      expect(taskArgv).toContain("gpt-6.3-astra");
      expect(taskArgv.join(" ")).toContain('model_reasoning_effort="xhigh"');
      await h.exit(taskRun.ptyId);

      // 3. Chat bound to Art Director inherits Art Director's model & effort!
      const chat = h.svc.createChat({ agentId: artDirector.id });
      await h.svc.sendChat(chat.id, "Review moodboard.");
      const chatArgv = h.spawns.at(-1)!.argv;
      expect(chatArgv).toContain("gpt-6.3-astra");
      expect(chatArgv.join(" ")).toContain('model_reasoning_effort="xhigh"');
    });
  });
});
