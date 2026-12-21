import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { orchestratorRules, readBrainOutput, resolvePlan } from "../../src/core/orchestrator.js";
import { stepIssue, type OrchestratorStep, type PlanContext } from "../../src/shared/orchestrator.js";
import { classifyStepRisk } from "../../src/shared/orchestrator-risk.js";
import { SWARM_WORDS } from "../../src/shared/launch-options.js";
import { setup, until } from "./fixtures/service-harness.js";

// Viby starts a CLI with everything the person asked for already on: its effort, its swarm mode, its
// own commands. Every CLI here is the harness's "argy" binary under its real id.

const MODELS = [
  { id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], current: true as const },
  { id: "gpt-6-luna", efforts: ["low", "medium", "high", "xhigh", "max"] },
];

const context: PlanContext = {
  workspaces: [{ id: "shop", name: "Shop", folder: "~/shop", git: true }],
  engines: [
    { id: "claude", label: "Claude Code", available: true, bin: "claude" },
    { id: "codex", label: "Codex", available: true, bin: "codex", models: MODELS },
    { id: "agy", label: "Antigravity CLI", available: true, bin: "agy" },
    { id: "agy-orchestrator", label: "Antigravity Orchestrator", available: true, bin: "agy", args: ["--model", "gemini-pro-orchestrator"] },
  ],
  running: [],
};

const start = (step: Record<string, unknown>) => resolvePlan({ say: "", steps: [{ kind: "start", workspace: "Shop", ...step }] }, context)[0];

describe("what Viby plans", () => {
  it("is told every level Codex has, and which of its models go that far", () => {
    const rules = orchestratorRules(context);
    expect(rules).toContain("- codex: Codex (effort: minimal, low, medium, high, xhigh, max, ultra, persistent; by model: gpt-6.3-astra (its own default) up to persistent, gpt-6-luna up to max)");
    // Antigravity Orchestrator advertises generic effort (both roles) and separate planner/executor models and modes.
    expect(rules).toContain("- agy-orchestrator: Antigravity Orchestrator (orchestrator mode (generic effort applies to both planner and executor; plannerEffort/executorEffort set them separately); orchestrator planner/executor models:");
    expect(rules).toContain("swarm (true whenever the person asks for swarm mode");
  });

  it("takes Codex on Ultra, and stops only where its model hasn't got it", () => {
    expect(stepIssue(start({ engine: "codex", effort: "ultra", prompt: "Build it" }), context)).toBeNull();
    expect(stepIssue(start({ engine: "codex", model: "gpt-6-luna", effort: "max", prompt: "Build it" }), context)).toBeNull();
    expect(stepIssue(start({ engine: "codex", model: "gpt-6-luna", effort: "ultra", prompt: "Build it" }), context)).toBe("effort");
    // Antigravity's orchestrator applies generic effort to both planner and executor (never standalone --effort), and rejects unsupported levels.
    const agyOrchHigh = start({ engine: "agy-orchestrator", effort: "high", prompt: "Build it" });
    expect(stepIssue(agyOrchHigh, context)).toBeNull();
    expect(agyOrchHigh.effort).toBe("");
    expect(agyOrchHigh.agyOrchestrator).toMatchObject({
      enabled: true,
      planner: { effort: "high" },
      executor: { effort: "high" },
    });
    expect(stepIssue(start({ engine: "agy-orchestrator", effort: "ultra", prompt: "Build it" }), context)).toBe("effort");
  });

  it("preserves the swarm switch when repairing a planner response with quoted booleans", () => {
    for (const swarm of ["true", "false"]) {
      const { plan } = readBrainOutput(JSON.stringify({ say: "", steps: [{ kind: "start", workspace: "Shop", engine: "agy", swarm }] }));
      expect(Boolean(plan?.steps[0].swarm)).toBe(swarm === "true");
    }
  });

  it("keeps swarm as a switch of its own, however it was asked for", () => {
    expect(start({ engine: "agy", swarm: true, prompt: "Build the menu" })).toMatchObject({ swarm: true, prompt: "Build the menu" });
    const typed = start({ engine: "agy", prompt: "/swarm Build the menu" });
    expect(typed).toMatchObject({ swarm: true, prompt: "Build the menu" });
    expect(typed.branch).toBe(start({ engine: "agy", prompt: "Build the menu" }).branch);
    expect(start({ engine: "agy", prompt: "Build the menu" })).not.toHaveProperty("swarm");
  });

  it("holds a start with another of the CLI's own commands for Go, as it does when told to a running one", () => {
    expect(classifyStepRisk(start({ engine: "codex", prompt: "/permissions full" }), context).risk).toBe("high");
    expect(classifyStepRisk(start({ engine: "agy", swarm: true, prompt: "Build the menu" }), context).risk).toBe("low");
  });
});

/** A desk with the real CLIs' ids, whose terminals show Antigravity's input with its command menu. */
function desk() {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const rows = [
    { id: "claude", label: "Claude Code", bin: "argy", args: [], promptArgs: ["{prompt}"] },
    { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] },
    { id: "agy", label: "Antigravity CLI", bin: "argy", args: [], promptArgs: ["-i", "{prompt}"] },
    { id: "grok", label: "Grok Build", bin: "argy", args: [], promptArgs: ["{prompt}"] },
    { id: "kimi", label: "Kimi Code", bin: "argy", args: [] },
  ];
  fs.writeFileSync(file, JSON.stringify({ engines: rows }));
  fs.mkdirSync(path.join(ctx.home, ".codex"), { recursive: true });
  fs.writeFileSync(path.join(ctx.home, ".codex", "models_cache.json"), JSON.stringify({ models: MODELS.map((item) => ({ slug: item.id, visibility: "list", supported_reasoning_levels: item.efforts.map((effort) => ({ effort })) })) }));
  fs.writeFileSync(path.join(ctx.home, ".codex", "config.toml"), 'model = "gpt-6.3-astra"\n');
  const term = { knows: true, trust: false, input: "", sent: [] as string[] };
  ctx.host.screen = async () => (term.trust ? "Do you trust the contents of this project?\n\n> Yes, I trust this folder\n  No, exit" : `> ${term.input}\n${term.knows && term.input.startsWith("/") ? `> ${term.input}  What it does` : ""}`);
  ctx.host.ready = async () => true;
  ctx.host.write = async (_ptyId, data) => {
    for (const char of data) {
      if (char === "\x7f") term.input = term.input.slice(0, -1);
      else term.input += char;
    }
  };
  ctx.host.send = async (_ptyId, text, enter) => {
    term.input += text;
    if (enter === false) return;
    term.sent.push(term.input);
    term.input = "";
  };
  ctx.svc.typedStart = { lookMs: 2, menuMs: 6, againMs: 2, tries: 3, restMs: 2 };
  const folder = path.join(ctx.place, "shop");
  fs.mkdirSync(folder, { recursive: true });
  const workspace = ctx.svc.addWorkspace(folder);
  const workspaceId = ctx.svc.listWorkspaces().workspaces[0].id;
  return { ctx, term, workspaceId, workspace };
}

/** Viby's own way in: the window's start has no swarm or effort to give. */
const startIn = (ctx: ReturnType<typeof setup>, opts: Record<string, unknown>) => ctx.svc.startEngine(opts as unknown as Parameters<typeof ctx.svc.startEngine>[0]);

describe("how each CLI is started on a swarm", () => {
  it("types Antigravity's and Kimi Code's own command once they are ready, not on the command line", async () => {
    for (const engineId of ["agy", "kimi"]) {
      const { ctx, term, workspaceId } = desk();
      await startIn(ctx, { workspaceId, engineId, prompt: "Build the menu.\n\nThen the shop.", swarm: true });
      expect(ctx.spawns[0].argv).toEqual(["/usr/bin/argy"]);
      expect(ctx.spawns[0].pasteInput).toBeNull();
      await until(() => term.sent.length > 0);
      expect(term.sent).toEqual(["/swarm Build the menu.\n\nThen the shop."]);
    }
  });

  it("leaves Antigravity's command ready for the job when only opening it", async () => {
    const { ctx, term, workspaceId } = desk();
    await startIn(ctx, { workspaceId, engineId: "agy", swarm: true });
    await until(() => term.input === "/swarm ");
    expect(term.sent).toEqual([]);
  });

  it("turns Claude Code's ultracode on, and asks the others in words", async () => {
    const { ctx, workspaceId } = desk();
    await startIn(ctx, { workspaceId, engineId: "claude", prompt: "Build the menu", swarm: true, effort: "high" });
    const claude = ctx.spawns[0].argv;
    expect(claude[claude.indexOf("--settings") + 1]).toBe('{"ultracode":true}');
    expect(claude[claude.indexOf("--effort") + 1]).toBe("high");
    expect(claude.at(-1)).toBe(`${SWARM_WORDS}\n\nBuild the menu`);
    await startIn(ctx, { workspaceId, engineId: "grok", prompt: "Build the menu", swarm: true });
    expect(ctx.spawns[1].argv.at(-1)).toBe(`${SWARM_WORDS}\n\nBuild the menu`);
    // The record keeps what was asked for, not the words around it.
    const runs = ctx.svc.listRuns({ limit: 5 });
    expect(new Set(runs.map((run) => run.prompt))).toEqual(new Set(["Build the menu"]));
  });

  it("keeps a command first when the swarm is asked for in words", async () => {
    const { ctx, workspaceId } = desk();
    await startIn(ctx, { workspaceId, engineId: "claude", prompt: "/review the diff", swarm: true });
    expect(ctx.spawns[0].argv.at(-1)).toBe(`/review the diff\n\n${SWARM_WORDS}`);
  });

  it("sends nothing else into that CLI until its first words are in", async () => {
    const { ctx, term, workspaceId } = desk();
    term.trust = true;
    const launched = await startIn(ctx, { workspaceId, engineId: "agy", prompt: "Build the menu", swarm: true });
    expect(() => ctx.svc.refuseWhileOpening(launched.ptyId!)).toThrow("hasn't had its first message yet");
    term.trust = false;
    await until(() => !ctx.svc.isOpening(launched.ptyId!));
    expect(() => ctx.svc.refuseWhileOpening(launched.ptyId!)).not.toThrow();
  });

  it("starts everything else as before", async () => {
    const { ctx, term, workspaceId } = desk();
    await startIn(ctx, { workspaceId, engineId: "agy", prompt: "Build the menu" });
    expect(ctx.spawns[0].argv).toEqual(["/usr/bin/argy", "-i", "Build the menu"]);
    await startIn(ctx, { workspaceId, engineId: "claude", prompt: "/plan the menu" });
    expect(ctx.spawns[1].argv.at(-1)).toBe("/plan the menu");
    await startIn(ctx, { workspaceId, engineId: "codex", prompt: "/home/me/notes.md is out of date" });
    expect(ctx.spawns[2].argv.at(-1)).toBe("/home/me/notes.md is out of date");
    expect(term.sent).toEqual([]);
  });

  it("types another command a Codex prompt starts with, which Codex reads as words on its command line", async () => {
    const { ctx, term, workspaceId } = desk();
    await startIn(ctx, { workspaceId, engineId: "codex", prompt: "/plan the menu" });
    expect(ctx.spawns[0].argv.join(" ")).not.toContain("the menu");
    await until(() => term.sent.length > 0);
    expect(term.sent).toEqual(["/plan the menu"]);
  });
});

describe("Viby starting one", () => {
  const plan = (steps: unknown[]) => JSON.stringify({ session_id: "s-swarm", structured_output: { say: "On it.", steps } });

  async function ask(step: Record<string, unknown>, change?: (term: ReturnType<typeof desk>["term"]) => void) {
    const { ctx, term } = desk();
    change?.(term);
    ctx.svc.saveSettings({ orchestrator: { engine: "claude", mode: "plan", model: "", projectsFolder: "" } });
    ctx.svc.orchestrator.runner = async () => ({ code: 0, stdout: plan([{ kind: "start", workspace: "shop", inPlace: true, ...step }]), stderr: "", timedOut: false });
    await ctx.svc.orchestratorAsk("start it");
    const turn = ctx.svc.orchestratorView().turns.at(-1)!;
    return { ctx, term, turn, go: () => ctx.svc.orchestratorRun(turn.id) };
  }
  const steps = (view: { steps?: OrchestratorStep[] }) => view.steps ?? [];

  it("starts Codex on the effort asked for, Ultra included", async () => {
    const { ctx, go, turn } = await ask({ engine: "codex", effort: "ultra", prompt: "Build the menu" });
    expect(steps(turn)[0].effort).toBe("ultra");
    await go();
    expect(ctx.spawns[0].argv).toContain('model_reasoning_effort="ultra"');
  });

  it("starts a Codex swarm on Ultra by itself", async () => {
    const { ctx, go } = await ask({ engine: "codex", swarm: true, prompt: "Build the menu" });
    await go();
    expect(ctx.spawns[0].argv).toContain('model_reasoning_effort="ultra"');
    expect(ctx.spawns[0].argv.at(-1)).toContain("Work on this as a swarm");
  });

  it("starts Antigravity's swarm only after a person has answered whether it trusts the folder", async () => {
    const { ctx, term, go } = await ask({ engine: "agy", prompt: "/swarm Build the menu" }, (screen) => {
      screen.trust = true;
    });
    await go();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(term.input).toBe("");
    expect(term.sent).toEqual([]);
    expect(ctx.svc.isOpening("pty-1")).toBe(true);
    term.trust = false;
    await until(() => term.sent.length > 0);
    expect(term.sent).toEqual(["/swarm Build the menu"]);
    await until(() => !ctx.svc.isOpening("pty-1"));
  });

  it("says so when the CLI never offered the command", async () => {
    const { ctx, term, go } = await ask({ engine: "agy", swarm: true, prompt: "Build the menu" }, (screen) => {
      screen.knows = false;
    });
    await go();
    await until(() => term.sent.length > 0);
    await until(() => ctx.svc.orchestratorView().turns.some((turn) => turn.text.includes("didn't offer /swarm")));
  });

  it("says so when the terminal couldn't be typed into", async () => {
    const { ctx, go } = await ask({ engine: "agy", swarm: true, prompt: "Build the menu" });
    ctx.host.write = async () => {
      throw new Error("Terminal host is not running");
    };
    await go();
    await until(() => ctx.svc.orchestratorView().turns.some((turn) => turn.text.includes("doesn't have its job yet")));
    await until(() => !ctx.svc.isOpening("pty-1"));
  });

  it("doesn't carry on with the next step when the CLI never got its job", async () => {
    const { ctx } = desk();
    ctx.svc.saveSettings({ orchestrator: { engine: "claude", mode: "plan", model: "", projectsFolder: "" } });
    ctx.svc.orchestrator.chainIdleMs = 30;
    ctx.svc.orchestrator.runner = async () => ({ code: 0, stdout: plan([{ kind: "start", engine: "agy", workspace: "shop", inPlace: true, swarm: true, prompt: "Build the menu" }, { kind: "start", engine: "claude", workspace: "shop", inPlace: true, after: true, prompt: "Review it" }]), stderr: "", timedOut: false });
    await ctx.svc.orchestratorAsk("start it");
    ctx.host.write = async () => {
      throw new Error("Terminal host is not running");
    };
    const turn = ctx.svc.orchestratorView().turns.at(-1)!;
    await ctx.svc.orchestratorRun(turn.id);
    await until(() => ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)?.plan === "done");
    expect(ctx.spawns).toHaveLength(1);
  });

  it("switches swarm on the plan card, where /swarm typed into the words is the same switch", async () => {
    const { ctx, turn } = await ask({ engine: "agy", prompt: "Build the menu" });
    const id = steps(turn)[0].id;
    const now = () => steps(ctx.svc.orchestratorView().turns.find((item) => item.id === turn.id)!)[0];
    ctx.svc.orchestratorEditStep(turn.id, id, { swarm: true });
    expect(now().swarm).toBe(true);
    ctx.svc.orchestratorEditStep(turn.id, id, { swarm: false });
    expect(now().swarm).toBe(false);
    ctx.svc.orchestratorEditStep(turn.id, id, { prompt: "/swarm Build the shop" });
    expect(now()).toMatchObject({ swarm: true, prompt: "Build the shop" });
  });
});
