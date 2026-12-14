// The model and reasoning effort a coding CLI starts with, for the CLIs that take them on their
// command line. Shared, so the window and the phone offer only levels a CLI accepts. No Node here.

import type { EngineRow } from "../core/types.js";

/** Every level Codex has, lowest first. One model takes only some of them. */
export const CODEX_EFFORTS: readonly string[] = ["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

/** The CLIs whose model and effort options VibeForge knows. */
export type LaunchKind = "claude" | "grok" | "codex" | "agy" | "copilot" | "muse" | "pi" | "kimi" | "cursor";

interface LaunchFlags {
  model: (model: string) => string[];
  /** Absent: the CLI has no effort option of its own. */
  effort?: (effort: string) => string[];
  efforts: readonly string[];
}

/**
 * Each CLI's options, from its own `--help` (checked 2026-11-12): Claude Code 2.1, Grok Build 1.0.77,
 * Codex 0.167, Antigravity CLI, Copilot CLI, Muse, Pi, Kimi Code and Cursor Agent. Cursor Agent puts
 * effort inside the model name ("…[effort=high]"), so it gets a model only.
 */
const FLAGS: Record<LaunchKind, LaunchFlags> = {
  claude: { model: (model) => ["--model", model], effort: (effort) => ["--effort", effort], efforts: ["low", "medium", "high", "xhigh", "max"] },
  grok: { model: (model) => ["-m", model], effort: (effort) => ["--reasoning-effort", effort], efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  // -c takes TOML, and a JSON string is a TOML basic string. Which levels there are depends on the
  // model (0.177: GPT-6.3-Astra goes up to ultra and persistent, GPT-6-Luna stops at max), and Codex
  // quietly starts on another level when its model hasn't the one asked for: see startEfforts.
  codex: { model: (model) => ["-m", model], effort: (effort) => ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`], efforts: CODEX_EFFORTS },
  agy: { model: (model) => ["--model", model], effort: (effort) => ["--effort", effort], efforts: ["low", "medium", "high", "xhigh", "max"] },
  copilot: { model: (model) => ["--model", model], effort: (effort) => ["--reasoning-effort", effort], efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
  muse: { model: (model) => ["--model", model], effort: (effort) => ["--reasoning-effort", effort], efforts: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"] },
  pi: { model: (model) => ["--model", model], effort: (effort) => ["--thinking", effort], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  kimi: { model: (model) => ["-m", model], efforts: [] },
  cursor: { model: (model) => ["--model", model], efforts: [] },
};

/** Which CLI a row is, by its id and its binary's name, the way instructionArgs tells them apart. */
export function launchKind(row: Pick<EngineRow, "id" | "bin">): LaunchKind | null {
  const name = `${row.id} ${row.bin.split("/").pop() ?? row.bin}`.toLowerCase();
  // Before the others: "cursor-agent" also holds "agent".
  if (/\bcursor\b/.test(name)) return "cursor";
  if (/\bclaude\b/.test(name)) return "claude";
  if (/\bgrok\b/.test(name)) return "grok";
  if (/\bcodex\b/.test(name)) return "codex";
  if (/\bagy\b|antigravity/.test(name)) return "agy";
  if (/\bcopilot\b/.test(name)) return "copilot";
  if (/\bmuse\b/.test(name)) return "muse";
  if (/\bpi\b/.test(name)) return "pi";
  if (/\bkimi\b/.test(name)) return "kimi";
  return null;
}

/** The effort levels a CLI takes, lowest first; empty when it has no effort option. */
export function effortLevels(row: Pick<EngineRow, "id" | "bin">): readonly string[] {
  const kind = launchKind(row);
  return kind ? FLAGS[kind].efforts : [];
}

/** Whether VibeForge can start this CLI on a model of the person's choosing. */
export function takesModel(row: Pick<EngineRow, "id" | "bin">): boolean {
  return launchKind(row) !== null;
}

/** A model name as typed: one word, no quotes or spaces that would turn into another option. */
export function cleanModel(value: string | undefined): string {
  const model = (value ?? "").trim();
  return /^[\w.:/@[\]=,+-]{1,120}$/.test(model) && !model.startsWith("-") ? model : "";
}

/** An effort level at the end of an Antigravity model id: "gemini-4-neon-high" is Neon at high. */
const AGY_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

/**
 * Antigravity's models without levels. Given `--effort` beside one, agy 1.5 starts on another model
 * altogether (checked 2026-12-14), so the level is left out to keep the model asked for.
 */
const AGY_NO_EFFORT = /-orchestrator$/;

/**
 * The model and effort Antigravity CLI is given. Its model ids carry their own effort
 * ("gemini-4-neon-xhigh"), and it refuses `--effort` beside one that says another level
 * ("--model gemini-4-neon-high conflicts with --effort=xhigh"), or beside a model with no levels
 * ("--effort is not supported for model gemini-pro-orchestrator"). So with a model named:
 * - an effort the person chose that differs from the id's own goes on the model's base name
 *   ("gemini-4-neon" with `--effort xhigh`), which agy checks against that model's levels;
 * - a fallback effort (`explicit` false, such as the planner's quick "low") is left to the model.
 * `effort` comes back empty when `--effort` should be left out.
 */
export function agyModelEffort(model: string, effort: string, explicit = true): { model: string; effort: string } {
  if (!model) return { model, effort };
  if (AGY_NO_EFFORT.test(model)) return { model, effort: "" };
  const own = AGY_EFFORT_SUFFIX.exec(model)?.[1];
  if (!explicit || !effort || effort === own) return { model, effort: "" };
  return { model: own ? model.slice(0, -own.length - 1) : model, effort };
}

/** The effort a model names itself, which only Antigravity's ids do ("gemini-4-neon-high"); else "". */
export function modelOwnEffort(row: Pick<EngineRow, "id" | "bin">, model: string | undefined): string {
  if (launchKind(row) !== "agy") return "";
  const own = AGY_EFFORT_SUFFIX.exec(cleanModel(model))?.[1] ?? "";
  return effortLevels(row).includes(own) ? own : "";
}

export interface PlannerModel {
  id: string;
  efforts?: string[];
  /** The model the CLI starts on when none is named, from its own config (Codex's config.toml). */
  current?: true;
}

/** For an unnamed Codex model, offer its config's model's levels, or those common to the visible models. */
export function plannerEfforts(row: Pick<EngineRow, "id" | "bin">, model: string, models: PlannerModel[]): readonly string[] {
  if (launchKind(row) !== "codex") return effortLevels(row);
  model ||= models.find((item) => item.current)?.id ?? "";
  // A model the list doesn't have (typed by hand, or no list yet): the levels every Codex model has had.
  if (model) return models.find((item) => item.id === model)?.efforts ?? CODEX_COMMON;
  const common = CODEX_EFFORTS.filter((level) => models.every((item) => item.efforts?.includes(level)));
  return models.length && common.length ? common : CODEX_COMMON;
}
const CODEX_COMMON: readonly string[] = ["minimal", "low", "medium", "high", "xhigh"];

/** A CLI a step can start, with its saved arguments and, for Codex, its own list of models. */
export interface StartableCli extends Pick<EngineRow, "id" | "bin"> {
  args?: readonly string[];
  models?: readonly PlannerModel[];
}

/** The model a CLI's own saved arguments name ("--model x", "-m x", Codex's `-c model="x"`); else "". */
export function argsModel(args: readonly string[] | undefined): string {
  let model = "";
  for (const [at, arg] of (args ?? []).entries()) {
    const next = args?.[at + 1] ?? "";
    if (arg === "--model" || arg === "-m") model = next || model;
    else if (arg.startsWith("--model=")) model = arg.slice("--model=".length);
    else if (arg === "-c" || arg === "--config") model = /^model\s*=\s*"?([^"]+)"?$/.exec(next)?.[1] ?? model;
  }
  return cleanModel(model);
}

/** The model a CLI starts on: the one asked for, the one its arguments name, or the one its config does. */
export function startModel(cli: StartableCli, model: string | undefined): string {
  return cleanModel(model) || argsModel(cli.args) || (cli.models?.find((item) => item.current)?.id ?? "");
}

/**
 * The effort levels `cli` takes when it starts on `model` (empty: its own). Codex's are the model's
 * own, from its list; without one, all of them, as Codex itself knows best.
 */
export function startEfforts(cli: StartableCli, model: string | undefined): readonly string[] {
  const kind = launchKind(cli);
  const on = startModel(cli, model);
  if (kind === "agy" && AGY_NO_EFFORT.test(on)) return [];
  if (kind !== "codex" || !cli.models?.length) return effortLevels(cli);
  if (on) return cli.models.find((item) => item.id === on)?.efforts ?? effortLevels(cli);
  return plannerEfforts(cli, "", [...cli.models]);
}

// ------------------------------------------------------------------ swarm: many agents on one job

/**
 * How a CLI is started on a job with a swarm of sub-agents (checked 2026-12-14):
 * - "command": its own `/swarm`, typed in front of the prompt (Antigravity CLI 1.5, Kimi Code 2.10);
 * - "ultracode": Claude Code's setting for the session (2.1);
 * - "effort": Codex's "ultra", which hands parts out by itself (0.177), where the model has it;
 * - "words": no switch of its own, so the prompt asks for sub-agents.
 * All but "command" get the words too.
 */
export type SwarmWay = "command" | "ultracode" | "effort" | "words";

export const SWARM_COMMAND = "/swarm";
export const SWARM_EFFORT = "ultra";
const SWARM_ULTRACODE = { ultracode: true };

export function swarmWay(cli: StartableCli, model?: string): SwarmWay {
  const kind = launchKind(cli);
  if (kind === "agy" || kind === "kimi") return "command";
  if (kind === "claude") return "ultracode";
  if (kind === "codex" && startEfforts(cli, model).includes(SWARM_EFFORT)) return "effort";
  return "words";
}

/** The effort a step starts its CLI with: the one asked for, or on a swarm the level that is Codex's own swarm. */
export function startEffort(cli: StartableCli, step: { model?: string; effort?: string; swarm?: boolean }): string {
  return step.effort?.trim().toLowerCase() || (step.swarm && swarmWay(cli, step.model) === "effort" ? SWARM_EFFORT : "");
}

/** A prompt that asks for a swarm itself, "/swarm build the…": the job without the command. */
export function withoutSwarmCommand(prompt: string): { swarm: boolean; prompt: string } {
  const found = /^\s*\/swarm(?=\s|$)\s*/i.exec(prompt);
  return found ? { swarm: true, prompt: prompt.slice(found[0].length) } : { swarm: false, prompt };
}

/** What asks a CLI without a command of its own for a swarm, above the job. */
export const SWARM_WORDS =
  "Work on this as a swarm: split it into parts that can go side by side, start a sub-agent for each with your own sub-agent tools, run them at the same time, then check and join up what they bring back.";

/** The job with those words above it, or below it when it starts with a command, which has to stay first. */
export function withSwarmWords(prompt: string): string {
  return openingCommand(prompt) ? `${prompt}\n\n${SWARM_WORDS}` : `${SWARM_WORDS}\n\n${prompt}`;
}

/** Whether these options already hand Claude Code settings, as `--settings x` or `--settings=x`. */
export function hasSettings(args: readonly string[]): boolean {
  return args.some((arg) => arg === "--settings" || arg.startsWith("--settings="));
}

/** Claude Code's options with ultracode on, inside the `--settings` already there if one is (Local mode passes its own). */
export function withUltracode(saved: readonly string[]): string[] {
  const args = saved.flatMap((arg) => (arg.startsWith("--settings=") ? ["--settings", arg.slice("--settings=".length)] : [arg]));
  const at = args.indexOf("--settings");
  if (at < 0 || at + 1 >= args.length) return [...args, "--settings", JSON.stringify(SWARM_ULTRACODE)];
  try {
    const own = JSON.parse(args[at + 1]) as unknown;
    if (!own || typeof own !== "object" || Array.isArray(own)) return [...args];
    return [...args.slice(0, at + 1), JSON.stringify({ ...own, ...SWARM_ULTRACODE }), ...args.slice(at + 2)];
  } catch {
    // A settings file of the person's own: it stays, and the words ask for the swarm.
    return [...args];
  }
}

// ------------------------------------------------------------------ a command as the first words

/**
 * A first prompt that starts with a command of the CLI's own ("/swarm build…", "/plan", "/review the
 * diff"), split where the command ends; null when it doesn't. A path ("/home/me/x") isn't one.
 */
export function openingCommand(prompt: string): { command: string; rest: string } | null {
  const found = /^\s*(\/[a-z][\w:-]{0,60})(?=\s|$)/i.exec(prompt);
  return found ? { command: found[1], rest: prompt.slice(found[0].length).trim() } : null;
}

/**
 * The CLIs that take a first prompt's command for plain words when it comes on their command line,
 * or before they have loaded: there it is typed once they are ready (service/typed-start.ts).
 * Claude Code runs one from its command line.
 */
export function typesCommands(row: Pick<EngineRow, "id" | "bin">): boolean {
  const kind = launchKind(row);
  return kind === "agy" || kind === "codex" || kind === "kimi";
}

/**
 * The effort to keep once the model is `model`: the level an Antigravity id names, so the model
 * picked is the one that runs; otherwise `effort` when the CLI takes it, else "" (the default).
 */
export function effortForModel(row: Pick<EngineRow, "id" | "bin">, model: string | undefined, effort: string | undefined, models?: PlannerModel[]): string {
  const own = modelOwnEffort(row, model);
  if (own) return own;
  const asked = (effort ?? "").trim().toLowerCase();
  const levels = models ? plannerEfforts(row, model ?? "", models) : effortLevels(row);
  return levels.includes(asked) ? asked : "";
}

/**
 * The options that start a CLI on `model` with `effort`. A model or an effort the CLI doesn't take
 * is left out, so a step that names one can never start it with an option it refuses. `args` are the
 * CLI's own saved ones, which these come after.
 */
export function launchOptionArgs(row: Pick<EngineRow, "id" | "bin"> & { args?: readonly string[] }, opts: { model?: string; effort?: string }): string[] {
  const kind = launchKind(row);
  if (!kind) return [];
  const flags = FLAGS[kind];
  const cleaned = cleanModel(opts.model);
  const asked = (opts.effort ?? "").trim().toLowerCase();
  const taken = flags.effort && flags.efforts.includes(asked) ? asked : "";
  if (kind === "agy") {
    // An effort alone goes with the model the saved arguments name, which may have none or carry its own.
    const saved = cleaned ? "" : argsModel(row.args);
    const { model, effort } = agyModelEffort(cleaned || saved, taken);
    return [...(model && model !== saved ? flags.model(model) : []), ...(flags.effort && effort ? flags.effort(effort) : [])];
  }
  return [...(cleaned ? flags.model(cleaned) : []), ...(flags.effort && taken ? flags.effort(taken) : [])];
}
