import { describe, expect, it } from "vitest";
import { cleanModel, effortLevels, launchKind, launchOptionArgs, planLaunch, takesModel } from "../../src/core/engines.js";
import {
  argsModel,
  effortForModel,
  modelOwnEffort,
  openingCommand,
  startEffort,
  startEfforts,
  swarmWay,
  typesCommands,
  withoutSwarmCommand,
  withUltracode,
} from "../../src/shared/launch-options.js";
import type { EngineRow } from "../../src/core/types.js";

const row = (id: string, bin = id): EngineRow => ({ id, label: id, bin, args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] });

describe("a CLI's model and effort", () => {
  it("knows each CLI by its id or its binary, the way its instructions are told apart", () => {
    expect(launchKind(row("claude"))).toBe("claude");
    expect(launchKind(row("mine", "/opt/grok/bin/grok"))).toBe("grok");
    expect(launchKind(row("cursor-agent"))).toBe("cursor");
    expect(launchKind(row("agy"))).toBe("agy");
    expect(launchKind(row("pi"))).toBe("pi");
    expect(launchKind(row("crush"))).toBeNull();
    expect(launchKind(row("opencode"))).toBeNull();
    expect(takesModel(row("kimi"))).toBe(true);
    expect(takesModel(row("hermes"))).toBe(false);
  });

  it("offers only the effort levels each CLI's --help lists", () => {
    expect(effortLevels(row("claude"))).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(effortLevels(row("grok"))).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(effortLevels(row("codex"))).toEqual(["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    expect(effortLevels(row("pi"))).toContain("off");
    expect(effortLevels(row("kimi"))).toEqual([]);
    expect(effortLevels(row("cursor-agent"))).toEqual([]);
    expect(effortLevels(row("crush"))).toEqual([]);
  });

  it("keeps a planner's effort through a model change only where the new model takes it", () => {
    // Viby's effort picker offers each planner's own levels.
    expect(effortLevels(row("agy"))).toEqual(["low", "medium", "high", "xhigh", "max"]);
    // A level the CLI takes stays; one it doesn't goes back to the default.
    expect(effortForModel(row("claude"), "opus", "xhigh")).toBe("xhigh");
    expect(effortForModel(row("claude"), "sonnet", "High")).toBe("high");
    // Which of Codex's levels a model has is in its list; a model the list lacks keeps the common ones.
    expect(effortForModel(row("codex"), "gpt-5.5", "max", [{ id: "gpt-6-luna", efforts: ["low", "max"] }])).toBe("");
    expect(effortForModel(row("codex"), "", "minimal")).toBe("minimal");
    expect(effortForModel(row("claude"), "opus", "minimal")).toBe("");
    expect(effortForModel(row("claude"), "opus", undefined)).toBe("");
    expect(effortForModel(row("kimi"), "k3", "high")).toBe("");
    // An Antigravity id that names its level takes that level, so the model picked is the one that runs.
    expect(modelOwnEffort(row("agy"), "gemini-4-neon-high")).toBe("high");
    expect(modelOwnEffort(row("agy"), "gemini-pro-orchestrator")).toBe("");
    expect(modelOwnEffort(row("claude"), "something-high")).toBe("");
    expect(effortForModel(row("agy"), "gemini-4-neon-high", "max")).toBe("high");
    expect(effortForModel(row("agy"), "gemini-3.8-pro", "max")).toBe("max");
    expect(effortForModel(row("claude"), "something-high", "max")).toBe("max");
  });

  it("turns a model and an effort into each CLI's own options, and leaves out what it doesn't take", () => {
    expect(launchOptionArgs(row("claude"), { model: "opus", effort: "high" })).toEqual(["--model", "opus", "--effort", "high"]);
    expect(launchOptionArgs(row("grok"), { model: "grok-4.7", effort: "low" })).toEqual(["-m", "grok-4.7", "--reasoning-effort", "low"]);
    expect(launchOptionArgs(row("codex"), { effort: "xhigh" })).toEqual(["-c", 'model_reasoning_effort="xhigh"']);
    expect(launchOptionArgs(row("agy"), { model: "gemini-3.8-pro", effort: "max" })).toEqual(["--model", "gemini-3.8-pro", "--effort", "max"]);
    // Antigravity's model ids carry their own effort, and it refuses an --effort beside one that says another.
    expect(launchOptionArgs(row("agy"), { model: "gemini-4-neon-high", effort: "xhigh" })).toEqual(["--model", "gemini-4-neon", "--effort", "xhigh"]);
    expect(launchOptionArgs(row("agy"), { model: "gemini-4-neon-xhigh", effort: "xhigh" })).toEqual(["--model", "gemini-4-neon-xhigh"]);
    expect(launchOptionArgs(row("agy"), { model: "gemini-4-neon-xhigh" })).toEqual(["--model", "gemini-4-neon-xhigh"]);
    expect(launchOptionArgs(row("agy"), { effort: "xhigh" })).toEqual(["--effort", "xhigh"]);
    expect(launchOptionArgs(row("copilot"), { effort: "none" })).toEqual(["--reasoning-effort", "none"]);
    expect(launchOptionArgs(row("pi"), { model: "openai/gpt-5", effort: "off" })).toEqual(["--model", "openai/gpt-5", "--thinking", "off"]);
    expect(launchOptionArgs(row("cursor-agent"), { model: "claude-opus-4-8[effort=high]", effort: "high" })).toEqual(["--model", "claude-opus-4-8[effort=high]"]);
    expect(launchOptionArgs(row("kimi"), { model: "k3", effort: "high" })).toEqual(["-m", "k3"]);
    // A level the CLI doesn't list, or no CLI VibeForge knows: nothing it could refuse.
    expect(launchOptionArgs(row("claude"), { effort: "ultra" })).toEqual([]);
    expect(launchOptionArgs(row("crush"), { model: "x", effort: "high" })).toEqual([]);
    expect(launchOptionArgs(row("claude"), {})).toEqual([]);
  });

  it("never lets a model name become another option", () => {
    expect(cleanModel(" sonnet ")).toBe("sonnet");
    expect(cleanModel("--dangerously-skip-permissions")).toBe("");
    expect(cleanModel("opus --print")).toBe("");
    expect(cleanModel("x".repeat(121))).toBe("");
  });

  it("puts them before the resume words and the prompt, and keeps them in the run's record", () => {
    const plan = planLaunch(row("codex"), "/bin/codex", { prompt: "Fix it", continueSession: true, options: ["-m", "gpt-x"] });
    expect(plan.argv).toEqual(["/bin/codex", "-m", "gpt-x", "--continue", "Fix it"]);
    expect(plan.recordArgv).toEqual(["/bin/codex", "-m", "gpt-x", "--continue", "{prompt}"]);
    const told = planLaunch(row("claude"), "/bin/claude", { prompt: "Go", options: ["--effort", "high"], instructions: { argv: ["--append-system-prompt", "NOTE"], record: ["--append-system-prompt", "{VibeForge note}"] } });
    expect(told.argv).toEqual(["/bin/claude", "--effort", "high", "--append-system-prompt", "NOTE", "Go"]);
  });
});

// Codex 0.177's own list, cut down: which levels there are depends on the model.
const MODELS = [
  { id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"], current: true as const },
  { id: "gpt-6-luna", efforts: ["low", "medium", "high", "xhigh", "max"] },
];

describe("starting Codex on Ultra", () => {
  const codex = { ...row("codex"), models: MODELS };

  it("takes the levels the model has, and its config's model when none is named", () => {
    expect(startEfforts(codex, "gpt-6.3-astra")).toContain("ultra");
    expect(startEfforts(codex, "")).toContain("persistent");
    // Codex quietly starts such a model on medium instead, so it isn't offered.
    expect(startEfforts(codex, "gpt-6-luna")).not.toContain("ultra");
    expect(startEfforts({ ...codex, args: ["-m", "gpt-6-luna"] }, "")).not.toContain("ultra");
    // Without its list there is nothing to check against: Codex knows best.
    expect(startEfforts(row("codex"), "")).toContain("ultra");
    expect(launchOptionArgs(row("codex"), { model: "gpt-6.3-astra", effort: "ultra" })).toEqual(["-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="ultra"']);
  });

  it("reads the model a CLI's saved arguments name", () => {
    expect(argsModel(["--yolo", "--model", "opus"])).toBe("opus");
    expect(argsModel(["--model=opus"])).toBe("opus");
    expect(argsModel(["-c", 'model="gpt-6-luna"', "-c", 'model_reasoning_effort="high"'])).toBe("gpt-6-luna");
    expect(argsModel(["--model"])).toBe("");
    expect(argsModel(undefined)).toBe("");
  });
});

describe("Antigravity's models without levels", () => {
  it("leaves the effort out, as agy starts another model when given one", () => {
    expect(launchOptionArgs(row("agy"), { model: "gemini-pro-orchestrator", effort: "high" })).toEqual(["--model", "gemini-pro-orchestrator"]);
    const saved = { ...row("agy"), args: ["--model", "gemini-pro-orchestrator"] };
    expect(launchOptionArgs(saved, { effort: "high" })).toEqual([]);
    expect(startEfforts(saved, "")).toEqual([]);
    expect(startEfforts(saved, "gemini-4-neon")).toContain("high");
  });

  it("moves a saved model that names its own level to the one asked for", () => {
    const saved = { ...row("agy"), args: ["--model", "gemini-4-neon-high"] };
    expect(launchOptionArgs(saved, { effort: "low" })).toEqual(["--model", "gemini-4-neon", "--effort", "low"]);
    expect(launchOptionArgs(saved, { effort: "high" })).toEqual([]);
    expect(launchOptionArgs(saved, {})).toEqual([]);
  });
});

describe("a swarm, each CLI its own way", () => {
  const codex = { ...row("codex"), models: MODELS };

  it("knows how each one does it", () => {
    expect(swarmWay(row("agy"))).toBe("command");
    expect(swarmWay(row("kimi"))).toBe("command");
    expect(swarmWay(row("claude"))).toBe("ultracode");
    expect(swarmWay(codex)).toBe("effort");
    expect(swarmWay(codex, "gpt-6-luna")).toBe("words");
    expect(swarmWay(row("grok"))).toBe("words");
  });

  it("starts Codex on Ultra for a swarm, unless an effort was asked for or the model has none", () => {
    expect(startEffort(codex, { swarm: true })).toBe("ultra");
    expect(startEffort(codex, { swarm: true, effort: "High" })).toBe("high");
    expect(startEffort(codex, { swarm: true, model: "gpt-6-luna" })).toBe("");
    expect(startEffort(codex, {})).toBe("");
    expect(startEffort(row("agy"), { swarm: true })).toBe("");
  });

  it("takes a /swarm at the front of a prompt as the switch", () => {
    expect(withoutSwarmCommand("/swarm  Build the menu\n\nand the shop")).toEqual({ swarm: true, prompt: "Build the menu\n\nand the shop" });
    expect(withoutSwarmCommand("/swarm")).toEqual({ swarm: true, prompt: "" });
    expect(withoutSwarmCommand("/swarming bees")).toEqual({ swarm: false, prompt: "/swarming bees" });
    expect(withoutSwarmCommand("Use /swarm for this")).toEqual({ swarm: false, prompt: "Use /swarm for this" });
  });

  it("turns Claude Code's ultracode on inside the settings it already gets", () => {
    expect(withUltracode(["--effort", "high"])).toEqual(["--effort", "high", "--settings", '{"ultracode":true}']);
    expect(withUltracode(["--settings", '{"env":{"A":"1"}}', "--x"])).toEqual(["--settings", '{"env":{"A":"1"},"ultracode":true}', "--x"]);
    // A settings file of the person's own stays as it is.
    expect(withUltracode(["--settings", "/home/me/claude.json"])).toEqual(["--settings", "/home/me/claude.json"]);
    expect(withUltracode(["--settings=/home/me/claude.json"])).toEqual(["--settings", "/home/me/claude.json"]);
    expect(withUltracode(['--settings={"env":{"A":"1"}}'])).toEqual(["--settings", '{"env":{"A":"1"},"ultracode":true}']);
  });
});

describe("a command as a prompt's first words", () => {
  it("is told apart from a path or an ordinary sentence", () => {
    expect(openingCommand("/plan the shop\nthen stop")).toEqual({ command: "/plan", rest: "the shop\nthen stop" });
    expect(openingCommand("/status")).toEqual({ command: "/status", rest: "" });
    expect(openingCommand("/home/me/notes.md is out of date")).toBeNull();
    expect(openingCommand("Fix /plan")).toBeNull();
    expect(openingCommand("")).toBeNull();
  });

  it("is typed into the CLIs that don't run one from their command line", () => {
    expect(["agy", "codex", "kimi"].every((id) => typesCommands(row(id)))).toBe(true);
    expect(typesCommands(row("claude"))).toBe(false);
  });
});
