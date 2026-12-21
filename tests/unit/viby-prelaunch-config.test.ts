import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { orchestratorRules, resolvePlan, stepIssue, stepValidationError, type PlanContext } from "../../src/core/orchestrator.js";
import { parseWorkbenchAction } from "../../src/shared/orchestrator-intel.js";
import { resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import { formatSettingsRules } from "../../src/shared/orchestrator-settings.js";
import { stripArgsModel, validateLaunchConfig } from "../../src/shared/launch-options.js";
import { setup } from "./fixtures/service-harness.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-prelaunch-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("Viby pre-launch CLI configuration & saved-agent engine overrides", () => {
  it("strips saved --model flags cleanly without touching other args", () => {
    expect(stripArgsModel(["--model", "gemini-4-carbon-high", "--dangerously-skip-permissions"])).toEqual(["--dangerously-skip-permissions"]);
    expect(stripArgsModel(["--model=gemini-4-neon-xhigh", "--foo"])).toEqual(["--foo"]);
  });

  it("validates orchestrator, model, effort, and cliMode combos loudly with zero silent fallback", () => {
    const agy = { id: "agy", label: "Antigravity CLI", bin: "agy", args: [] };
    const claude = { id: "claude", label: "Claude Code", bin: "claude", args: [] };
    const ok = validateLaunchConfig(agy, {
      orchestratorMode: true,
      agyOrchestrator: { enabled: true, planner: { model: "gemini-4-neon", effort: "xhigh" }, executor: { model: "gemini-helium", effort: "xhigh" } },
    });
    expect(ok).toEqual({ ok: true });

    // Generic effort alone on agy-orchestrator applies to both planner and executor; invalid effort or single model is rejected loudly.
    expect(validateLaunchConfig(agy, { orchestratorMode: true, effort: "xhigh" }).ok).toBe(true);
    expect(validateLaunchConfig(agy, { orchestratorMode: true, effort: "bogus" }).ok).toBe(false);
    expect(validateLaunchConfig(agy, { orchestratorMode: true, model: "gemini-4-neon" }).ok).toBe(false);

    // Unknown mode on claude / agy is rejected.
    expect(validateLaunchConfig(claude, { cliMode: "bogus" }).ok).toBe(false);
    expect(validateLaunchConfig(claude, { cliMode: "acceptEdits" }).ok).toBe(true);
    expect(validateLaunchConfig(agy, { cliMode: "accept-edits" }).ok).toBe(true);

    // Invalid planner/executor model slug rejected.
    expect(
      validateLaunchConfig(agy, {
        agyOrchestrator: { enabled: true, planner: { model: "nonexistent-model", effort: "xhigh" } },
        rawRoles: { planner: "nonexistent-model", plannerEffort: "xhigh" },
      }).ok,
    ).toBe(false);
  });

  it("launches a saved agent on an explicitly overridden agy-orchestrator engine keeping brief, skills, and memory", async () => {
    const wsDir = tempDir();
    const h = setup();
    h.svc.saveEngines([
      { id: "agy", label: "Antigravity CLI", bin: "argy", args: [] },
      { id: "agy-orchestrator", label: "Antigravity Orchestrator", bin: "argy", args: ["--model", "gemini-pro-orchestrator"] },
      { id: "claude", label: "Claude Code", bin: "pasty", args: [] },
    ]);
    const added = h.svc.addWorkspace(wsDir);
    const ws = added.workspaces.find((item) => item.id === added.lastWorkspaceId)!;
    const skill = h.svc.saveSkill({ name: "release-craft", description: "Ship carefully", body: "Always verify coverage." });
    const agent = h.svc.saveAgent({
      name: "vibeforge-core-engineer",
      engine: "agy",
      brief: "Own architecture and tests.",
      places: [ws.path],
      skills: [skill.id],
    });
    h.svc.writeMemory(agent.id, "Prefers sharp radii.");

    const ctx = await (h.svc.orchestrator as unknown as { buildContext(): Promise<PlanContext> }).buildContext();
    const rules = orchestratorRules(ctx);
    expect(rules).toContain("agy-orchestrator");
    expect(rules).toContain("plannerModel");
    expect(formatSettingsRules(ctx.settings!).join("\n")).toContain("Coding CLI launch options:");

    // Resolve Viby start with saved agent + explicit agy-orchestrator + Neon/Helium roles
    const steps = resolvePlan(
      {
        say: "Launching.",
        steps: [
          {
            kind: "start",
            agent: "vibeforge-core-engineer",
            engine: "agy-orchestrator",
            workspace: path.basename(wsDir),
            prompt: "Build feature X",
            plannerModel: "gemini-4-neon",
            plannerEffort: "xhigh",
            executorModel: "gemini-helium",
            executorEffort: "xhigh",
          },
        ],
      },
      ctx,
    );
    expect(steps[0]).toMatchObject({
      kind: "start",
      agentId: agent.id,
      engineId: "agy-orchestrator",
      agyOrchestrator: {
        enabled: true,
        planner: { model: "gemini-4-neon", effort: "xhigh" },
        executor: { model: "gemini-helium", effort: "xhigh" },
      },
    });
    expect(stepIssue(steps[0], ctx)).toBeNull();

    // Launch directly via startEngine with override and check argv + preamble
    await h.svc.startEngine({
      workspaceId: ws.id,
      engineId: "agy-orchestrator",
      prompt: "Build feature X",
      agentId: agent.id,
      agyOrchestrator: {
        enabled: true,
        planner: { model: "gemini-4-neon", effort: "xhigh" },
        executor: { model: "gemini-helium", effort: "xhigh" },
      },
    });
    const spawned = h.spawns.at(-1)!;
    expect(spawned.argv).toContain("--model");
    expect(spawned.argv.filter((a) => a === "--model")).toHaveLength(1);
    expect(spawned.argv).toContain("gemini-pro-orchestrator-neon");
    expect(spawned.argv).not.toContain("--effort");
    expect(spawned.argv).toContain("--settings");
    expect(spawned.argv.join(" ")).toContain('"planner":"Gemini Neon (XHigh)"');
    expect(spawned.argv.join(" ")).toContain('"executor":"Gemini Helium (XHigh)"');
    expect(spawned.pasteInput).toContain("Own architecture and tests.");
    expect(spawned.pasteInput).toContain("Always verify coverage.");
    expect(spawned.pasteInput).toContain("Prefers sharp radii.");

    // Reject orchestrator=on on non-agy engine
    const badSteps = resolvePlan(
      {
        say: "Bad.",
        steps: [{ kind: "start", engine: "claude", workspace: path.basename(wsDir), prompt: "Hi", options: "orchestrator=on" }],
      },
      ctx,
    );
    expect(badSteps[0].issueDetail).toContain("Antigravity");
    expect(stepIssue(badSteps[0], ctx)).toBe("prompt");
    expect(stepValidationError(badSteps[0], ctx)).toContain("Antigravity");

    // Generic effort alone on agy-orchestrator resolves both planner and executor to that effort.
    const genericEffortSteps = resolvePlan(
      {
        say: "Both xhigh.",
        steps: [{ kind: "start", engine: "agy-orchestrator", workspace: path.basename(wsDir), prompt: "Plan it", effort: "xhigh" }],
      },
      ctx,
    );
    expect(genericEffortSteps[0].agyOrchestrator).toEqual({
      enabled: true,
      planner: { model: "gemini-4-neon", effort: "xhigh" },
      executor: { model: "gemini-helium", effort: "xhigh" },
    });
    expect(genericEffortSteps[0].effort).toBe("");
    expect(stepValidationError(genericEffortSteps[0], ctx)).toBeNull();

    // Default orchestrator row without explicit planner/executor/model/effort picks AGY_ORCHESTRATOR_DEFAULTS
    const defaultOrchSteps = resolvePlan(
      {
        say: "Default orch.",
        steps: [{ kind: "start", engine: "agy-orchestrator", workspace: path.basename(wsDir), prompt: "Plan it" }],
      },
      ctx,
    );
    expect(defaultOrchSteps[0].agyOrchestrator?.enabled).toBe(true);
    expect(stepValidationError(defaultOrchSteps[0], ctx)).toBeNull();

    // stepValidationError also validates launch steps lacking issueDetail and resolves agentId engine fallback
    const invalidWithoutDetail = { ...defaultOrchSteps[0], issueDetail: undefined, agyOrchestrator: undefined, effort: "bogus" };
    expect(stepValidationError(invalidWithoutDetail, ctx)).toBeTruthy();
    const agentFallbackStep = {
      ...defaultOrchSteps[0],
      engineId: "",
      agentId: agent.id,
      agyOrchestrator: undefined,
      model: "",
      effort: "bogus",
      issueDetail: undefined,
    };
    expect(stepValidationError(agentFallbackStep, ctx)).toBeTruthy();
    expect(stepValidationError({ ...defaultOrchSteps[0], kind: "show", issueDetail: undefined }, ctx)).toBeNull();

    // Explicit inspect search action resolves workspace and query prompt
    const inspectSteps = resolvePlan(
      {
        say: "Search.",
        steps: [{ kind: "inspect", action: "search", workspace: path.basename(wsDir), prompt: "stepValidationError" }],
      },
      ctx,
    );
    expect(inspectSteps[0]).toMatchObject({ kind: "inspect", action: "search", prompt: "stepValidationError" });
  });

  it("routes default browser workbench actions and reflexes to Browser view while preserving dock/preview", async () => {
    expect(parseWorkbenchAction({ prompt: "browser https://example.com" })).toEqual({
      op: "browser-open",
      url: "https://example.com",
      target: "browser",
    });
    expect(parseWorkbenchAction({ prompt: "preview http://127.0.0.1:5173" })).toEqual({
      op: "browser-open",
      url: "http://127.0.0.1:5173",
      target: "dock",
    });
    expect(parseWorkbenchAction({ prompt: "new-tab" })).toEqual({
      op: "browser-cmd",
      command: "new-tab",
      target: "browser",
    });
    expect(parseWorkbenchAction({ prompt: "reload-preview" })).toEqual({
      op: "browser-cmd",
      command: "reload",
      target: "dock",
    });

    const ctx = await (setup().svc.orchestrator as unknown as { buildContext(): Promise<PlanContext> }).buildContext();
    expect(resolveLocalReflex("open browser", ctx)).toMatchObject({ kind: "steps", tag: "show", rawSteps: [{ kind: "show", target: "browser" }] });
    expect(resolveLocalReflex("open browser dock", ctx)).toMatchObject({ kind: "steps", tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "open-preview" }] });
    expect(resolveLocalReflex("reload browser", ctx)).toMatchObject({ kind: "steps", tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "reload-browser" }] });
    expect(resolveLocalReflex("reload preview", ctx)).toMatchObject({ kind: "steps", tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "reload-preview" }] });
  });
});
