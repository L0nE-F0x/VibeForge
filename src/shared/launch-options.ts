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

/** A CLI's pre-launch session configuration (shared across start, task, routine, and chat). */
export interface SessionLaunchConfig {
  engine?: string;
  model?: string;
  effort?: string;
  cliMode?: string;
  swarm?: boolean;
  agyOrchestrator?: AgyOrchestratorConfig;
}

/** Supported execution/permission mode values passed before the first prompt. */
export const CLI_MODES: Partial<Record<LaunchKind, readonly string[]>> = {
  agy: ["auto", "accept-edits", "plan"],
  claude: ["default", "acceptEdits", "plan", "dontAsk"],
};

/** Execution/permission modes accepted by `row`, or empty when VibeForge doesn't manage them. */
export function cliModes(row: Pick<EngineRow, "id" | "bin">): readonly string[] {
  const kind = launchKind(row);
  return (kind && CLI_MODES[kind]) ?? [];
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

/** Normalize user/LLM effort values and aliases (e.g. "extra high" -> "xhigh"). */
export function normalizeEffort(value: string | undefined): string {
  const cleaned = (value ?? "").trim().toLowerCase();
  if (!cleaned) return "";
  if (/^(?:extra[\s_-]?high|x[\s_-]?high|extra)$/.test(cleaned)) return "xhigh";
  if (cleaned === "med") return "medium";
  if (cleaned === "min") return "minimal";
  return cleaned;
}

/** An effort level at the end of an Antigravity model id: "gemini-4-neon-high" is Neon at high. */
const AGY_EFFORT_SUFFIX = /-(low|medium|high|xhigh|max)$/;

/**
 * Antigravity's models without levels. Given `--effort` beside one, agy 1.5 starts on another model
 * altogether (checked 2026-12-14 & 2026-12-20 on 1.5.32), so the level is left out. Matches both
 * `gemini-pro-orchestrator` and `gemini-pro-orchestrator-neon`.
 */
const AGY_NO_EFFORT = /-orchestrator(?:-[a-z0-9]+)?$/;

export interface AgyModelEntry {
  id: string;
  label: string;
}

export interface AgyOrchestratorRole {
  /** Family base id (e.g. `gemini-4-neon`, `gemini-helium`, `gemini-4-carbon`, `gemini-4-hydrogen`). */
  model: string;
  /** Reasoning effort level (`low`, `medium`, `high`, `xhigh`, `max`). */
  effort?: string;
}

/**
 * Antigravity CLI Orchestrator mode (plan-and-execute): pairs a Planner model + effort with a
 * faster Executor model + effort, passed via `--model <entry>` and `--settings '{"orchestrator":{"planner":"...","executor":"..."}}'`.
 * Note: `agy 1.5.32 --settings` matches models by display label (column 2 of `agy models`), not CLI slug.
 */
export interface AgyOrchestratorConfig {
  enabled: boolean;
  planner?: AgyOrchestratorRole;
  executor?: AgyOrchestratorRole;
}

export interface AgyModelFamily {
  id: string;
  label: string;
  efforts: readonly string[];
}

/** Exact verified model families from `agy 1.5.32 models` (2026-12-20). Note: Helium has no `-4-`, and labels have no `4`. */
export const AGY_ORCHESTRATOR_FAMILIES: readonly AgyModelFamily[] = [
  { id: "gemini-4-neon", label: "Gemini Neon", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-carbon", label: "Gemini Carbon", efforts: ["low", "medium", "high"] },
  { id: "gemini-helium", label: "Gemini Helium", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gemini-4-hydrogen", label: "Gemini Hydrogen", efforts: ["low", "medium", "high", "xhigh"] },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"] },
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"] },
];

/** Read any `--settings '{"orchestrator":...}'` saved on an Antigravity CLI row. */
export function parseAgySettingsOrchestrator(args: readonly string[] | undefined): AgyOrchestratorConfig | undefined {
  const list = args ?? [];
  let raw = "";
  for (let i = 0; i < list.length; i += 1) {
    const arg = list[i];
    if (arg === "--settings" && i + 1 < list.length) {
      raw = list[i + 1];
      i += 1;
    } else if (arg.startsWith("--settings=")) {
      raw = arg.slice("--settings=".length);
    }
  }
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const orch = (parsed as { orchestrator?: unknown }).orchestrator;
    if (!orch || typeof orch !== "object" || Array.isArray(orch)) return undefined;
    const rec = orch as { planner?: unknown; executor?: unknown };
    const planner = normalizeAgyRole(rec.planner);
    const executor = normalizeAgyRole(rec.executor);
    if (!planner && !executor) return undefined;
    return {
      enabled: true,
      ...(planner ? { planner } : {}),
      ...(executor ? { executor } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Whether a CLI row is an Antigravity Orchestrator row (by saved `--model`, saved `--settings`, or id). */
export function isAgyOrchestratorRow(row: Pick<EngineRow, "id" | "bin"> & { args?: readonly string[] }): boolean {
  if (launchKind(row) !== "agy") return false;
  return AGY_NO_EFFORT.test(argsModel(row.args)) || Boolean(parseAgySettingsOrchestrator(row.args)) || /(?:^|[-_])orchestrator(?:$|[-_])/i.test(row.id);
}

/** Remove saved `--model <x>`, `--model=<x>`, or `-m <x>` flags so an explicit launch override never emits duplicates. */
export function stripArgsModel(args: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (let i = 0; i < (args ?? []).length; i += 1) {
    const arg = args![i];
    if ((arg === "--model" || arg === "-m") && i + 1 < args!.length) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--model=")) continue;
    out.push(arg);
  }
  return out;
}

/** Remove saved `--effort <x>` or `--effort=<x>` flags so explicit overrides or Orchestrator launches never conflict. */
export function stripArgsEffort(args: readonly string[] | undefined): string[] {
  const out: string[] = [];
  for (let i = 0; i < (args ?? []).length; i += 1) {
    const arg = args![i];
    if (arg === "--effort" && i + 1 < args!.length) {
      i += 1;
      continue;
    }
    if (arg.startsWith("--effort=")) continue;
    out.push(arg);
  }
  return out;
}

export const AGY_ORCHESTRATOR_DEFAULTS: { planner: AgyOrchestratorRole; executor: AgyOrchestratorRole } = {
  planner: { model: "gemini-4-neon", effort: "xhigh" },
  executor: { model: "gemini-helium", effort: "xhigh" },
};

const AGY_FAMILY_ALIASES: Record<string, string> = {
  neon: "gemini-4-neon",
  "gemini-neon": "gemini-4-neon",
  "gemini-4-neon": "gemini-4-neon",
  "gemini4neon": "gemini-4-neon",
  carbon: "gemini-4-carbon",
  "gemini-carbon": "gemini-4-carbon",
  "gemini-4-carbon": "gemini-4-carbon",
  "gemini4carbon": "gemini-4-carbon",
  helium: "gemini-helium",
  "gemini-helium": "gemini-helium",
  "gemini-4-helium": "gemini-helium",
  "gemini4helium": "gemini-helium",
  hydrogen: "gemini-4-hydrogen",
  "gemini-hydrogen": "gemini-4-hydrogen",
  "gemini-4-hydrogen": "gemini-4-hydrogen",
  "gemini4hydrogen": "gemini-4-hydrogen",
  opus: "claude-opus-5-5",
  "claude-opus": "claude-opus-5-5",
  "claude-opus-5-5": "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  "claude-sonnet": "claude-sonnet-5-5",
  "claude-sonnet-5-5": "claude-sonnet-5-5",
};

const AGY_EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"] as const;

const AGY_EFFORT_LABELS: Record<string, string> = {
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
};

/** Resolve an alias, display label, or slug to a canonical Antigravity family id (or clean id if custom). */
function resolveAgyFamilyId(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  const hyphen = trimmed.replace(/[\s_]+/g, "-");
  const dotHyphen = hyphen.replace(/\./g, "-");
  const alias = AGY_FAMILY_ALIASES[hyphen] ?? AGY_FAMILY_ALIASES[dotHyphen];
  if (alias) return alias;
  return cleanModel(trimmed);
}

/** Resolve a single Antigravity model from slug, alias, or display label (e.g. "neon", "Gemini Neon (XHigh)"). */
export function resolveAgySingleModel(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return "";
  const paren = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
  if (paren) {
    const nameKey = paren[1].trim().toLowerCase().replace(/[\s_]+/g, "-");
    const effPart = normalizeEffort(paren[2]);
    if (nameKey === "orchestrator") {
      if (effPart === "neon") return "gemini-pro-orchestrator-neon";
      if (effPart === "argon") return "gemini-pro-orchestrator-argon";
      return "gemini-pro-orchestrator";
    }
    const family = resolveAgyFamilyId(paren[1]);
    if (!family) return "";
    if (AGY_NO_EFFORT.test(family)) return family;
    if (effPart && FLAGS.agy.efforts.includes(effPart)) return `${family}-${effPart}`;
    return family;
  }
  const hyphen = trimmed.toLowerCase().replace(/[\s_]+/g, "-");
  const dotHyphen = hyphen.replace(/\./g, "-");
  if (AGY_FAMILY_ALIASES[hyphen] || AGY_FAMILY_ALIASES[dotHyphen]) {
    return AGY_FAMILY_ALIASES[hyphen] ?? AGY_FAMILY_ALIASES[dotHyphen];
  }
  const clean = cleanModel(trimmed);
  if (!clean) return "";
  const suffix = AGY_EFFORT_SUFFIX.exec(clean);
  if (suffix) {
    const base = clean.slice(0, -suffix[0].length);
    const canonical = AGY_FAMILY_ALIASES[base.toLowerCase()];
    return canonical ? `${canonical}-${suffix[1]}` : clean;
  }
  return clean;
}

/** Display label casing for Antigravity efforts (`xhigh` -> `XHigh`). */
export function agyEffortLabel(effort: string): string {
  const norm = normalizeEffort(effort);
  if (!norm) return "";
  return AGY_EFFORT_LABELS[norm] ?? norm[0].toUpperCase() + norm.slice(1);
}

function agyFamilyLabel(id: string): string {
  const known = AGY_ORCHESTRATOR_FAMILIES.find((item) => item.id === id);
  if (known) return known.label;
  return id
    .split("-")
    .filter(Boolean)
    .map((part) => (part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
}

/**
 * Group raw `agy models` IDs into base families with available efforts plus orchestrator entry IDs,
 * merging over the verified baseline catalog so pickers stay complete even before live discovery runs.
 */
export function parseAgyModelCatalog(listed: readonly string[] = []): { families: AgyModelFamily[]; orchestratorModels: string[] } {
  const byId = new Map<string, Set<string>>();
  for (const base of AGY_ORCHESTRATOR_FAMILIES) {
    byId.set(base.id, new Set(base.efforts));
  }
  const orchestratorModels = new Set<string>();
  for (const raw of listed) {
    const id = cleanModel(raw);
    if (!id) continue;
    if (AGY_NO_EFFORT.test(id)) {
      orchestratorModels.add(id);
      continue;
    }
    const suffix = AGY_EFFORT_SUFFIX.exec(id);
    const family = suffix ? id.slice(0, -suffix[0].length) : id;
    const set = byId.get(family) ?? new Set<string>();
    if (suffix) set.add(suffix[1]);
    byId.set(family, set);
  }
  const families: AgyModelFamily[] = [...byId.entries()].map(([id, efforts]) => ({
    id,
    label: agyFamilyLabel(id),
    efforts: AGY_EFFORT_ORDER.filter((level) => efforts.has(level)),
  }));
  return { families, orchestratorModels: [...orchestratorModels] };
}

function normalizeAgyRole(raw: unknown): AgyOrchestratorRole | undefined {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const paren = /^(.+?)\s*\(([^)]+)\)$/.exec(trimmed);
    if (paren) {
      const model = resolveAgyFamilyId(paren[1]);
      if (!model) return undefined;
      const effNorm = normalizeEffort(paren[2]);
      return FLAGS.agy.efforts.includes(effNorm) ? { model, effort: effNorm } : { model };
    }
    let modelPart = trimmed;
    let effortPart = "";
    const colon = trimmed.indexOf(":");
    if (colon >= 0) {
      modelPart = trimmed.slice(0, colon).trim();
      effortPart = trimmed.slice(colon + 1).trim();
    } else if (/\s/.test(trimmed)) {
      const tokens = trimmed.split(/\s+/);
      if (tokens.length >= 3) {
        const lastTwo = normalizeEffort(`${tokens[tokens.length - 2]} ${tokens[tokens.length - 1]}`);
        if (FLAGS.agy.efforts.includes(lastTwo)) {
          modelPart = tokens.slice(0, -2).join(" ");
          effortPart = lastTwo;
        }
      }
      if (!effortPart && tokens.length >= 2) {
        const lastOne = normalizeEffort(tokens[tokens.length - 1]);
        if (FLAGS.agy.efforts.includes(lastOne)) {
          modelPart = tokens.slice(0, -1).join(" ");
          effortPart = lastOne;
        }
      }
    }
    const baseCandidate = modelPart.trim().toLowerCase().replace(/[\s_]+/g, "-");
    const suffix = AGY_EFFORT_SUFFIX.exec(baseCandidate);
    const rawBase = suffix ? baseCandidate.slice(0, -suffix[0].length) : baseCandidate;
    const model = resolveAgyFamilyId(rawBase);
    if (!model) return undefined;
    const effRaw = normalizeEffort(effortPart || suffix?.[1] || "");
    const effort = FLAGS.agy.efforts.includes(effRaw) ? effRaw : undefined;
    return effort ? { model, effort } : { model };
  }
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as { model?: unknown; effort?: unknown };
  const rawModel = typeof rec.model === "string" ? rec.model.trim() : "";
  if (!rawModel) return undefined;
  const paren = /^(.+?)\s*\(([^)]+)\)$/.exec(rawModel);
  const baseSource = paren ? paren[1] : rawModel;
  const baseCandidate = baseSource.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const suffix = AGY_EFFORT_SUFFIX.exec(baseCandidate);
  const rawBase = suffix ? baseCandidate.slice(0, -suffix[0].length) : baseCandidate;
  const model = resolveAgyFamilyId(rawBase);
  if (!model) return undefined;
  const effFromField = typeof rec.effort === "string" ? normalizeEffort(rec.effort) : "";
  const effFromLabel = paren ? normalizeEffort(paren[2]) : (suffix?.[1] ?? "");
  const effRaw = effFromField || effFromLabel;
  const effort = FLAGS.agy.efforts.includes(effRaw) ? effRaw : undefined;
  return effort ? { model, effort } : { model };
}

/** Validate and normalize an Antigravity Orchestrator configuration; returns `undefined` when off/unset. */
export function normalizeAgyOrchestrator(raw: unknown): AgyOrchestratorConfig | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as { enabled?: unknown; planner?: unknown; executor?: unknown };
  if (rec.enabled !== true) return undefined;
  const planner = normalizeAgyRole(rec.planner);
  const executor = normalizeAgyRole(rec.executor);
  return {
    enabled: true,
    ...(planner ? { planner } : {}),
    ...(executor ? { executor } : {}),
  };
}

/** Compose a role's family + effort into a flat model slug (e.g. `gemini-4-neon-xhigh`). */
export function agyRoleModelId(role: AgyOrchestratorRole | undefined): string {
  if (!role) return "";
  const base = resolveAgyFamilyId(role.model);
  if (!base) return "";
  const effort = normalizeEffort(role.effort);
  if (AGY_EFFORT_SUFFIX.test(base) || !effort || !FLAGS.agy.efforts.includes(effort)) return base;
  return `${base}-${effort}`;
}

/**
 * Resolve a role to the display label expected by `agy 1.5.32 --settings` (column 2 of `agy models`),
 * e.g. `"Gemini Neon (XHigh)"` or `"Gemini Helium (XHigh)"`.
 */
export function agyRoleDisplayLabel(role: AgyOrchestratorRole | undefined, catalog?: readonly AgyModelEntry[]): string {
  const id = agyRoleModelId(role);
  if (!id) return "";
  if (catalog?.length) {
    const match = catalog.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
    if (match?.label) return match.label;
  }
  const suffix = AGY_EFFORT_SUFFIX.exec(id);
  const base = suffix ? id.slice(0, -suffix[0].length) : id;
  const effort = suffix?.[1] ?? normalizeEffort(role?.effort);
  const label = agyFamilyLabel(base);
  return effort && FLAGS.agy.efforts.includes(effort) ? `${label} (${agyEffortLabel(effort)})` : label;
}

/** Pick the verified `--model` orchestrator entry matching the planner role (preserving saved entry on executor-only overrides). */
export function agyOrchestratorEntryModel(
  config: AgyOrchestratorConfig,
  availableOrchestrators?: readonly string[],
  savedArgs?: readonly string[],
): string {
  if (!config.planner?.model) {
    const saved = argsModel(savedArgs);
    if (saved && AGY_NO_EFFORT.test(saved) && (!availableOrchestrators?.length || availableOrchestrators.includes(saved))) {
      return saved;
    }
  }
  const plannerBase = resolveAgyFamilyId(config.planner?.model ?? "").replace(AGY_EFFORT_SUFFIX, "");
  const suffixMatch = plannerBase.includes("neon") ? "neon" : plannerBase.includes("argon") ? "argon" : "";
  if (availableOrchestrators?.length) {
    if (suffixMatch) {
      const exact = availableOrchestrators.find((id) => id.endsWith(`-orchestrator-${suffixMatch}`));
      if (exact) return exact;
    }
    const base = availableOrchestrators.find((id) => id.endsWith("-orchestrator"));
    if (base) return base;
    return availableOrchestrators[0];
  }
  if (suffixMatch === "neon") return "gemini-pro-orchestrator-neon";
  if (suffixMatch === "argon") return "gemini-pro-orchestrator-argon";
  return "gemini-pro-orchestrator";
}

/**
 * Build the `--settings` JSON object verified on `agy 1.5.32`, using display labels
 * (e.g. `{"orchestrator":{"planner":"Gemini Neon (XHigh)","executor":"Gemini Helium (XHigh)"}}`).
 */
export function agyOrchestratorSettingsPatch(
  config: AgyOrchestratorConfig | null | undefined,
  catalog?: readonly AgyModelEntry[],
): Record<string, unknown> | null {
  if (!config?.enabled) return null;
  const planner = agyRoleDisplayLabel(config.planner, catalog);
  const executor = agyRoleDisplayLabel(config.executor, catalog);
  if (!planner && !executor) return null;
  return {
    orchestrator: {
      ...(planner ? { planner } : {}),
      ...(executor ? { executor } : {}),
    },
  };
}

/**
 * Unified Antigravity Orchestrator launch resolver shared across Code, Viby, Chat, Tasks, Routines,
 * and `ServiceCore.launch`. Generic `effort` alone on an orchestrator session applies to BOTH planner
 * and executor; partial planner-only / executor-only overrides keep unspecified roles intact instead
 * of silently resetting them to defaults.
 */
export function resolveAgyOrchestratorLaunch(
  row: Pick<EngineRow, "id" | "bin"> & { args?: readonly string[] },
  opts: {
    explicit?: AgyOrchestratorConfig | null;
    agentOrch?: AgyOrchestratorConfig;
    model?: string;
    effort?: string;
    orchestratorMode?: boolean;
  },
): { agyOrchestrator: AgyOrchestratorConfig | null | undefined; effort: string } {
  const genericEffort = normalizeEffort(opts.effort);
  if (launchKind(row) !== "agy") return { agyOrchestrator: undefined, effort: genericEffort };
  if (opts.explicit === null) return { agyOrchestrator: null, effort: genericEffort };
  const rowOrch = parseAgySettingsOrchestrator(row.args);
  const explicitModel = resolveAgySingleModel(opts.model);
  const inOrch = Boolean(
    opts.explicit?.enabled ||
      opts.orchestratorMode ||
      isAgyOrchestratorRow(row) ||
      (explicitModel && AGY_NO_EFFORT.test(explicitModel)) ||
      (!explicitModel && opts.agentOrch?.enabled),
  );
  if (!inOrch) return { agyOrchestrator: undefined, effort: genericEffort };
  const baseOrch = opts.agentOrch?.enabled ? opts.agentOrch : rowOrch;
  const expP = opts.explicit?.planner;
  const expE = opts.explicit?.executor;
  const hasAnyExplicitRole = Boolean(expP || expE);
  const resolveRole = (
    explicitRole: AgyOrchestratorRole | undefined,
    baseRole: AgyOrchestratorRole | undefined,
    fallback: AgyOrchestratorRole,
  ): AgyOrchestratorRole | undefined => {
    if (explicitRole) {
      const model = resolveAgyFamilyId(explicitRole.model).replace(AGY_EFFORT_SUFFIX, "");
      const effort = normalizeEffort(explicitRole.effort) || genericEffort || normalizeEffort(baseRole?.effort);
      return effort ? { model, effort } : { model };
    }
    if (genericEffort) {
      return { model: baseRole?.model ?? fallback.model, effort: genericEffort };
    }
    if (baseRole) return { ...baseRole };
    if (!hasAnyExplicitRole) return { ...fallback };
    return undefined;
  };
  const planner = resolveRole(expP, baseOrch?.planner, AGY_ORCHESTRATOR_DEFAULTS.planner);
  const executor = resolveRole(expE, baseOrch?.executor, AGY_ORCHESTRATOR_DEFAULTS.executor);
  return {
    agyOrchestrator: {
      enabled: true,
      ...(planner ? { planner } : {}),
      ...(executor ? { executor } : {}),
    },
    effort: "",
  };
}

/** Merge a JSON object into `--settings`, preserving any existing inline JSON keys (parallels `withUltracode`). */
export function withAgySettings(saved: readonly string[], patch: Record<string, unknown>): string[] {
  const args = saved.flatMap((arg) => (arg.startsWith("--settings=") ? ["--settings", arg.slice("--settings=".length)] : [arg]));
  const at = args.indexOf("--settings");
  if (at < 0 || at + 1 >= args.length) return [...args, "--settings", JSON.stringify(patch)];
  try {
    const own = JSON.parse(args[at + 1]) as unknown;
    if (!own || typeof own !== "object" || Array.isArray(own)) return [...args];
    const merged: Record<string, unknown> = { ...(own as Record<string, unknown>) };
    for (const [key, value] of Object.entries(patch)) {
      const prev = merged[key];
      if (value && typeof value === "object" && !Array.isArray(value) && prev && typeof prev === "object" && !Array.isArray(prev)) {
        merged[key] = { ...(prev as Record<string, unknown>), ...(value as Record<string, unknown>) };
      } else {
        merged[key] = value;
      }
    }
    return [...args.slice(0, at + 1), JSON.stringify(merged), ...args.slice(at + 2)];
  } catch {
    return [...args];
  }
}

/** Compact human summary for chips, headers, and planner context (e.g. `Orchestrator · Neon xhigh → Helium xhigh`). */
export function formatAgyOrchestratorSummary(config: AgyOrchestratorConfig | undefined): string {
  if (!config?.enabled) return "";
  const short = (role: AgyOrchestratorRole | undefined) => {
    if (!role?.model) return "default";
    const name = agyFamilyLabel(role.model).replace(/^Gemini\s+/i, "");
    return role.effort ? `${name} ${role.effort}` : name;
  };
  return `Orchestrator · ${short(config.planner)} → ${short(config.executor)}`;
}

/** Deep structural comparison for normalized Antigravity Orchestrator configs. */
export function sameAgyOrchestrator(a: AgyOrchestratorConfig | undefined, b: AgyOrchestratorConfig | undefined): boolean {
  return JSON.stringify(normalizeAgyOrchestrator(a) ?? null) === JSON.stringify(normalizeAgyOrchestrator(b) ?? null);
}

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

/** A CLI a step can start, with its saved arguments and, for Codex/Antigravity, its model catalog. */
export interface StartableCli extends Pick<EngineRow, "id" | "bin"> {
  args?: readonly string[];
  models?: readonly PlannerModel[];
  /** Live or cached raw `agy models` IDs for Antigravity rows. */
  agyModels?: readonly string[];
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

const LAUNCH_KIND_LABEL: Record<LaunchKind, string> = {
  claude: "Claude Code",
  grok: "Grok Build",
  codex: "Codex",
  agy: "Antigravity",
  copilot: "GitHub Copilot",
  muse: "Muse",
  pi: "Pi",
  kimi: "Kimi Code",
  cursor: "Cursor Agent",
};

export interface ModelCatalogLookup {
  codexModels?: readonly string[];
  grokModels?: readonly string[];
  agyModels?: readonly string[];
}

const normModelSlug = (value: string) => value.trim().toLowerCase().replace(/[\s_]+/g, "-");
const squashModelSlug = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * Normalize a spoken, display-cased, or spec-authored model name (e.g. "GPT-6.3 Astra") to its
 * canonical CLI model slug ("gpt-6.3-astra"), matching discovered catalog entries first.
 */
export function canonicalizeModelName(rawModel: string | undefined, catalogModels?: readonly string[]): string | undefined {
  const trimmed = (rawModel ?? "").trim();
  if (!trimmed) return undefined;
  if (catalogModels?.length) {
    const exact = catalogModels.find((m) => m === trimmed);
    if (exact) return exact;
    const lower = trimmed.toLowerCase();
    const ci = catalogModels.find((m) => m.toLowerCase() === lower);
    if (ci) return ci;
    const norm = normModelSlug(trimmed);
    const byNorm = catalogModels.find((m) => normModelSlug(m) === norm);
    if (byNorm) return byNorm;
    const squashed = squashModelSlug(trimmed);
    if (squashed) {
      const bySquash = catalogModels.find((m) => squashModelSlug(m) === squashed);
      if (bySquash) return bySquash;
    }
  }
  const hyphen = normModelSlug(trimmed);
  const dotHyphen = hyphen.replace(/\./g, "-");
  if (
    !/^(?:claude[-_]|opus$|sonnet$)/i.test(hyphen) &&
    (AGY_FAMILY_ALIASES[hyphen] ||
      AGY_FAMILY_ALIASES[dotHyphen] ||
      (/^(?:gemini|neon|carbon|helium|hydrogen|orchestrator)\b/i.test(trimmed) && /\([^)]+\)$/.test(trimmed)))
  ) {
    const agy = resolveAgySingleModel(trimmed);
    if (agy) return agy;
  }
  const direct = cleanModel(trimmed);
  if (direct) {
    if (/^(?:gpt|chatgpt|codex|o[134](?:$|[-_.])|claude|opus|sonnet|haiku|fable|grok|gemini)\b/i.test(direct)) {
      return direct.toLowerCase();
    }
    return direct;
  }
  const slugged = cleanModel(hyphen);
  return slugged || undefined;
}

/**
 * Infer which native vendor CLI owns `model` when the model belongs unambiguously to one vendor's
 * family or discovered catalog; returns `null` for unknown or custom model names.
 */
export function inferEngineKindForModel(model: string | undefined, catalogs?: ModelCatalogLookup): LaunchKind | null {
  const raw = (model ?? "").trim();
  if (!raw) return null;
  const withoutParen = raw.replace(/\s*\([^)]*\)$/, "").trim();
  const squashed = squashModelSlug(raw);
  const norm = normModelSlug(withoutParen);
  if (squashed && catalogs?.codexModels?.some((m) => squashModelSlug(m) === squashed)) return "codex";
  if (squashed && catalogs?.grokModels?.some((m) => squashModelSlug(m) === squashed)) return "grok";
  // Prose phrases like "codex move the port" or "claude write the changelog" are not model names.
  const words = withoutParen.split(/\s+/).filter(Boolean);
  if (words.length > 3) return null;
  if (words.length > 1) {
    const looksLikeDisplayModel =
      /^(?:gpt[-\s]?\d|chatgpt[-\s]|o[134](?:\s|$|-)|claude[-\s]+(?:opus|sonnet|haiku|fable|\d)|(?:opus|sonnet|haiku|fable)\s+\d|grok[-\s]+\d|gemini[-\s]+(?:\d|pro|flash|neon|carbon|helium|hydrogen)|(?:neon|carbon|helium|hydrogen)\s+\(|orchestrator\s*\()/i.test(
        raw,
      ) ||
      Boolean(AGY_FAMILY_ALIASES[norm]) ||
      Boolean(AGY_FAMILY_ALIASES[norm.replace(/\./g, "-")]);
    if (!looksLikeDisplayModel) return null;
  }
  if (/^(?:gpt-\d|gpt\d|chatgpt-|codex(?:$|[-_.]\d|[-_.](?:mini|max|pro|spark|preview|latest))|o[134](?:$|[-_.]))/i.test(norm)) return "codex";
  if (/^grok(?:$|[-_.]\d|[-_.](?:code|fast|mini|heavy|beta|vision|pro|max|latest))/i.test(norm)) return "grok";
  if (
    /^(?:gemini(?:$|[-_.\d])|(?:neon|carbon|helium|hydrogen)(?:$|[-_])|gemini-pro-orchestrator|orchestrator(?:$|-(?:neon|argon)))/i.test(
      norm,
    )
  ) {
    return "agy";
  }
  if (squashed && !/^claude/i.test(norm) && catalogs?.agyModels?.some((m) => squashModelSlug(m) === squashed)) {
    return "agy";
  }
  if (/^(?:claude(?:$|[-_.]\d|[-_.](?:opus|sonnet|haiku|fable|instant))|(?:opus|sonnet|haiku|fable)(?:$|[-_.\d]))/i.test(norm)) return "claude";
  return null;
}

/**
 * Recover a saved run's `SessionLaunchConfig` (`model`, `effort`, `cliMode`, `agyOrchestrator`) from
 * its spawned `argv` when `RunMeta.launchOptions` was not stored directly.
 */
export function parseArgsLaunchConfig(
  engineRow: (Pick<EngineRow, "id" | "bin"> & { args?: readonly string[] }) | undefined,
  argv: readonly string[],
): SessionLaunchConfig {
  const stopAt = argv.indexOf("--");
  const head = stopAt >= 0 ? argv.slice(0, stopAt) : argv;
  const agyOrchestrator = parseAgySettingsOrchestrator(head);
  let rawModel = argsModel(head);
  if (agyOrchestrator?.enabled && AGY_NO_EFFORT.test(rawModel)) rawModel = "";
  let rawEffort = "";
  let rawMode = "";
  for (let i = 0; i < head.length; i += 1) {
    const arg = head[i];
    const next = head[i + 1] ?? "";
    if ((arg === "--effort" || arg === "--reasoning-effort" || arg === "--thinking") && i + 1 < head.length) {
      rawEffort = next || rawEffort;
      i += 1;
    } else if (arg.startsWith("--effort=")) {
      rawEffort = arg.slice("--effort=".length);
    } else if (arg.startsWith("--reasoning-effort=")) {
      rawEffort = arg.slice("--reasoning-effort=".length);
    } else if (arg.startsWith("--thinking=")) {
      rawEffort = arg.slice("--thinking=".length);
    } else if ((arg === "-c" || arg === "--config") && i + 1 < head.length) {
      const m = /^model_reasoning_effort\s*=\s*"?([^"\s]+)"?$/.exec(next);
      if (m) rawEffort = m[1];
      i += 1;
    } else if ((arg === "-p" || arg === "--profile") && i + 1 < head.length) {
      if (next.startsWith("vibeforge-effort-")) rawEffort = next.slice("vibeforge-effort-".length);
      i += 1;
    } else if (arg.startsWith("--profile=vibeforge-effort-")) {
      rawEffort = arg.slice("--profile=vibeforge-effort-".length);
    } else if ((arg === "--mode" || arg === "--permission-mode") && i + 1 < head.length) {
      rawMode = next || rawMode;
      i += 1;
    } else if (arg.startsWith("--mode=")) {
      rawMode = arg.slice("--mode=".length);
    } else if (arg.startsWith("--permission-mode=")) {
      rawMode = arg.slice("--permission-mode=".length);
    }
  }
  const effort = normalizeEffort(rawEffort) || (engineRow && rawModel ? modelOwnEffort(engineRow, rawModel) : "");
  const cliMode = rawMode && (!engineRow || cliModes(engineRow).includes(rawMode)) ? rawMode : "";
  return {
    ...(engineRow?.id ? { engine: engineRow.id } : {}),
    ...(rawModel ? { model: rawModel } : {}),
    ...(effort ? { effort } : {}),
    ...(cliMode ? { cliMode } : {}),
    ...(agyOrchestrator ? { agyOrchestrator } : {}),
  };
}

export type LaunchValidationResult =
  | { ok: true }
  | { ok: false; issue: "engine" | "effort" | "prompt"; reason: string };

/**
 * Strictly validate a session's pre-launch configuration so invalid engine/model/effort/mode/role
 * combinations fail loudly with a clear message instead of silently falling back.
 */
export function validateLaunchConfig(
  cli: StartableCli & { label?: string },
  opts: {
    model?: string;
    effort?: string;
    cliMode?: string;
    orchestratorMode?: boolean;
    agyOrchestrator?: AgyOrchestratorConfig | null;
    rawRoles?: { planner?: string; plannerEffort?: string; executor?: string; executorEffort?: string };
    agyCatalog?: readonly string[];
    codexCatalog?: readonly string[];
    grokCatalog?: readonly string[];
  },
): LaunchValidationResult {
  const name = cli.label || cli.id;
  const kind = launchKind(cli);
  const mode = (opts.cliMode ?? "").trim();
  if (mode) {
    const supported = cliModes(cli);
    if (!supported.length) {
      return { ok: false, issue: "prompt", reason: `${name} does not support a pre-launch mode option.` };
    }
    if (!supported.includes(mode)) {
      return { ok: false, issue: "prompt", reason: `${name} does not support mode "${mode}". Choose one of: ${supported.join(", ")}.` };
    }
  }

  const rawRoles = opts.rawRoles;
  const hasRawRoles = Boolean(rawRoles && (rawRoles.planner || rawRoles.plannerEffort || rawRoles.executor || rawRoles.executorEffort));
  const orch = opts.agyOrchestrator;
  if ((orch?.enabled || hasRawRoles) && kind !== "agy") {
    return { ok: false, issue: "engine", reason: `${name} does not support Antigravity Orchestrator planner/executor roles.` };
  }

  const model = kind === "agy" ? resolveAgySingleModel(opts.model) : (canonicalizeModelName(opts.model, cli.models?.map((m) => m.id)) ?? cleanModel(opts.model));
  const rawTrimmedModel = (opts.model ?? "").trim();
  if (rawTrimmedModel && (kind === "claude" || kind === "codex" || kind === "grok" || kind === "agy")) {
    const inferred = inferEngineKindForModel(rawTrimmedModel, {
      codexModels: opts.codexCatalog ?? cli.models?.map((m) => m.id),
      grokModels: opts.grokCatalog,
      agyModels: opts.agyCatalog ?? cli.agyModels,
    });
    if (inferred && inferred !== kind) {
      const agySupportsClaudeFamily =
        kind === "agy" &&
        inferred === "claude" &&
        parseAgyModelCatalog(opts.agyCatalog ?? cli.agyModels).families.some(
          (fam) => fam.id === resolveAgyFamilyId(model || rawTrimmedModel).replace(AGY_EFFORT_SUFFIX, ""),
        );
      if (!agySupportsClaudeFamily) {
        const owner = LAUNCH_KIND_LABEL[inferred];
        return {
          ok: false,
          issue: "engine",
          reason: `Model "${rawTrimmedModel}" belongs to ${owner}, not ${name}. Pick ${owner} or choose a ${name} model.`,
        };
      }
    }
  }
  const effort = normalizeEffort(opts.effort);
  const isOrch = isAgyOrchestratorRow(cli) || Boolean(opts.orchestratorMode);
  const modelIsOrch = kind === "agy" && Boolean(model) && AGY_NO_EFFORT.test(model);

  if (isOrch && model && !AGY_NO_EFFORT.test(model) && opts.agyOrchestrator !== null) {
    return {
      ok: false,
      issue: "prompt",
      reason: `${name} is an Orchestrator CLI and cannot use single model "${model}". Set plannerModel/executorModel instead, or pick plain agy.`,
    };
  }
  if (kind === "agy" && (isOrch || modelIsOrch) && effort && !FLAGS.agy.efforts.includes(effort)) {
    return {
      ok: false,
      issue: "effort",
      reason: `${name} Orchestrator mode does not support effort "${effort}". Supported: ${FLAGS.agy.efforts.join(", ")}.`,
    };
  }

  const effectiveOrch =
    kind === "agy" && (orch?.enabled || ((isOrch || modelIsOrch) && Boolean(effort) && opts.agyOrchestrator !== null))
      ? resolveAgyOrchestratorLaunch(cli, {
          explicit: orch?.enabled ? orch : undefined,
          model: opts.model,
          effort: opts.effort,
          orchestratorMode: isOrch || modelIsOrch,
        }).agyOrchestrator
      : undefined;

  if (effectiveOrch?.enabled && kind === "agy") {
    const catalog = parseAgyModelCatalog(opts.agyCatalog ?? cli.agyModels);
    const byId = new Map(catalog.families.map((fam) => [fam.id, fam]));
    const checkRole = (label: "planner" | "executor", role: AgyOrchestratorRole | undefined, rawEffort?: string): LaunchValidationResult | null => {
      const rawEffNorm = normalizeEffort(rawEffort);
      if (rawEffNorm && !FLAGS.agy.efforts.includes(rawEffNorm)) {
        return { ok: false, issue: "effort", reason: `Invalid ${label} effort "${rawEffort}" for ${name}.` };
      }
      if (!role?.model) return null;
      const base = resolveAgyFamilyId(role.model).replace(AGY_EFFORT_SUFFIX, "");
      const fam = byId.get(base);
      if (!fam) {
        return {
          ok: false,
          issue: "prompt",
          reason: `Unknown ${label} model "${role.model}" for Antigravity Orchestrator. Available: ${catalog.families.map((f) => f.id).join(", ")}.`,
        };
      }
      const roleEffort = normalizeEffort(role.effort);
      if (roleEffort && !fam.efforts.includes(roleEffort)) {
        return {
          ok: false,
          issue: "effort",
          reason: `${fam.label} (${fam.id}) does not support ${label} effort "${roleEffort}". Supported: ${fam.efforts.join(", ")}.`,
        };
      }
      return null;
    };
    const pErr = checkRole("planner", effectiveOrch.planner, rawRoles?.plannerEffort);
    if (pErr) return pErr;
    const eErr = checkRole("executor", effectiveOrch.executor, rawRoles?.executorEffort);
    if (eErr) return eErr;
    return { ok: true };
  }

  if (kind === "agy" && effort) {
    if (!FLAGS.agy.efforts.includes(effort)) {
      return {
        ok: false,
        issue: "effort",
        reason: `${name} does not support effort "${effort}"${model ? ` for ${model}` : ""}. Supported: ${FLAGS.agy.efforts.join(", ")}.`,
      };
    }
    const resolvedModel = model || argsModel(cli.args);
    if (resolvedModel && !AGY_NO_EFFORT.test(resolvedModel)) {
      const base = resolveAgyFamilyId(resolvedModel).replace(AGY_EFFORT_SUFFIX, "");
      const fam = parseAgyModelCatalog(opts.agyCatalog ?? cli.agyModels).families.find((item) => item.id === base);
      if (fam && !fam.efforts.includes(effort)) {
        return {
          ok: false,
          issue: "effort",
          reason: `${fam.label} (${fam.id}) does not support effort "${effort}". Supported: ${fam.efforts.join(", ")}.`,
        };
      }
    }
  }

  if (effort && !startEfforts(cli, model).includes(effort)) {
    const allowed = startEfforts(cli, model);
    return {
      ok: false,
      issue: "effort",
      reason: allowed.length
        ? `${name} does not support effort "${effort}"${model ? ` for ${model}` : ""}. Supported: ${allowed.join(", ")}.`
        : `${name} does not support a reasoning effort flag${model ? ` for ${model}` : ""}.`,
    };
  }
  return { ok: true };
}

/** Compact one-line summary of what pre-launch options a CLI accepts, for Viby's live list and `inspect settings`. */
export function describeCliCapabilities(cli: StartableCli & { label: string }): string {
  const kind = launchKind(cli);
  const parts: string[] = [];
  const modes = cliModes(cli);
  if (isAgyOrchestratorRow(cli)) {
    parts.push("orchestrator mode (generic effort applies to both planner and executor; plannerEffort/executorEffort set them separately)");
  }
  if (kind === "agy") {
    const catalog = parseAgyModelCatalog(cli.agyModels);
    const familyText = catalog.families.map((f) => `${f.id} (${f.efforts.join("/")})`).join(", ");
    if (!isAgyOrchestratorRow(cli)) parts.push(`effort: ${effortLevels(cli).join(", ")}`);
    parts.push(`orchestrator planner/executor models: ${familyText}`);
    const entries = catalog.orchestratorModels.length ? catalog.orchestratorModels : ["gemini-pro-orchestrator-neon", "gemini-pro-orchestrator"];
    parts.push(`entries: ${entries.join(", ")}`);
  } else {
    const efforts = cli.models?.length ? effortLevels(cli) : startEfforts(cli, "");
    if (efforts.length) {
      const listed = (cli.models ?? []).filter((item) => item.efforts?.length);
      const byModel = listed.length ? `; by model: ${listed.map((item) => `${item.id}${item.current ? " (its own default)" : ""} up to ${item.efforts?.at(-1)}`).join(", ")}` : "";
      parts.push(`effort: ${efforts.join(", ")}${byModel}`);
    }
  }
  if (modes.length) parts.push(`modes: ${modes.join(", ")}`);
  return parts.join("; ");
}

/**
 * The options that start a CLI on `model` with `effort` and optional `cliMode`. A model or an effort
 * the CLI doesn't take is left out, so a step that names one can never start it with an option it
 * refuses. `args` are the CLI's own saved ones, which these come after.
 */
export function launchOptionArgs(
  row: Pick<EngineRow, "id" | "bin"> & { args?: readonly string[] },
  opts: { model?: string; effort?: string; cliMode?: string; agyOrchestrator?: AgyOrchestratorConfig | null },
): string[] {
  const kind = launchKind(row);
  if (!kind) return [];
  const flags = FLAGS[kind];
  const mode = (opts.cliMode ?? "").trim();
  const modeArgs = mode && cliModes(row).includes(mode) ? (kind === "agy" ? ["--mode", mode] : kind === "claude" ? ["--permission-mode", mode] : []) : [];
  if (kind === "agy" && opts.agyOrchestrator?.enabled) {
    // Orchestrator mode sets effort per role inside `--settings`; never pass standalone `--effort`.
    return [...flags.model(agyOrchestratorEntryModel(opts.agyOrchestrator, undefined, row.args)), ...modeArgs];
  }
  const cleaned = kind === "agy" ? resolveAgySingleModel(opts.model) : cleanModel(opts.model);
  const asked = normalizeEffort(opts.effort);
  const taken = flags.effort && flags.efforts.includes(asked) ? asked : "";
  if (kind === "agy") {
    if (isAgyOrchestratorRow(row)) {
      return [...(cleaned && AGY_NO_EFFORT.test(cleaned) ? flags.model(cleaned) : []), ...modeArgs];
    }
    // An effort alone goes with the model the saved arguments name, which may have none or carry its own.
    const saved = cleaned ? "" : argsModel(row.args);
    const { model, effort } = agyModelEffort(cleaned || saved, taken);
    return [...(model && model !== saved ? flags.model(model) : []), ...(flags.effort && effort ? flags.effort(effort) : []), ...modeArgs];
  }
  return [...(cleaned ? flags.model(cleaned) : []), ...(flags.effort && taken ? flags.effort(taken) : []), ...modeArgs];
}

export interface ObservedAgyLaunch {
  mode?: "orchestrator" | "single";
  statusModel?: string;
  statusEffort?: string;
  planner?: AgyOrchestratorRole;
  executor?: AgyOrchestratorRole;
  error?: string;
}

export type AgyLaunchVerification =
  | { status: "pending" }
  | { status: "matched"; summary: string }
  | { status: "mismatch"; mismatches: string[]; summary: string };

const ANSI_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b[@-Z\\-_]/g;
const AGY_ERROR_RE = /(?:"[^"]+" is no longer available|--effort is not supported|conflicts with --effort|--settings:\s*unknown setting|unknown model|invalid effort)/i;
const AGY_EFFORT_WORD = "(?:minimal|low|medium|high|xhigh|max|extra[\\s_-]?high|x[\\s_-]?high)";

function parseObservedRoleText(text: string): AgyOrchestratorRole | undefined {
  const cleaned = text.trim();
  if (!cleaned) return undefined;
  const knownFamilies = AGY_ORCHESTRATOR_FAMILIES.map((f) => f.label).sort((a, b) => b.length - a.length);
  for (const label of knownFamilies) {
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(${escaped})(?:\\s*\\((${AGY_EFFORT_WORD})\\)|[\\s·•|:-]+(?:effort[\\s:=]*)?(${AGY_EFFORT_WORD}))?`, "i").exec(cleaned);
    if (m) {
      const model = resolveAgyFamilyId(m[1]);
      const effort = normalizeEffort(m[2] ?? m[3] ?? "");
      return effort && FLAGS.agy.efforts.includes(effort) ? { model, effort } : { model };
    }
  }
  const slug = /\b((?:gemini|claude)-[\w.-]+)\b(?:\s*\(([^)]+)\)|[\s·•|:-]+(?:effort[\s:=]*)?(minimal|low|medium|high|xhigh|max))?/i.exec(cleaned);
  if (slug) {
    const norm = normalizeAgyRole(slug[2] ? `${slug[1]} (${slug[2]})` : slug[3] ? `${slug[1]} ${slug[3]}` : slug[1]);
    return norm;
  }
  return undefined;
}

/** Parse real `agy 1.5.32` status lines, `/model` picker lines, and launch error banners from a terminal screen. */
export function parseAgyLaunchScreen(screen: string): ObservedAgyLaunch {
  const plain = screen.replace(ANSI_RE, "").replace(/\r\n?/g, "\n");
  const lines = plain.split("\n").map((line) => line.trim()).filter(Boolean);
  const out: ObservedAgyLaunch = {};
  for (const line of lines) {
    if (AGY_ERROR_RE.test(line) && !out.error) out.error = line.slice(0, 200);
  }
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const roleMatch = /^(Planner|Executor)\s*[:·•|-]\s*(.+)$/i.exec(line);
    if (roleMatch) {
      const key = roleMatch[1].toLowerCase() === "planner" ? "planner" : "executor";
      const parsed = parseObservedRoleText(roleMatch[2]);
      if (parsed) {
        if (!parsed.effort && i + 1 < lines.length) {
          const effLine = /^Effort\s*[:·•|-]?\s*(\S.*)$/i.exec(lines[i + 1]);
          const nextEff = effLine ? normalizeEffort(effLine[1].split(/\s+/)[0]) : "";
          if (nextEff && FLAGS.agy.efforts.includes(nextEff)) parsed.effort = nextEff;
        }
        out[key] = parsed;
        out.mode = "orchestrator";
      }
    }
  }
  // Scan bottom-up for the live status bar so the newest line wins.
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const orchStatus = new RegExp(`\\bOrchestrator\\s*[·•|]\\s*([^·•|]+?)\\s*[·•|]\\s*(${AGY_EFFORT_WORD})\\b`, "i").exec(line);
    if (orchStatus) {
      const model = resolveAgyFamilyId(orchStatus[1]);
      const effort = normalizeEffort(orchStatus[2]);
      out.mode = "orchestrator";
      out.statusModel = model;
      if (FLAGS.agy.efforts.includes(effort)) out.statusEffort = effort;
      break;
    }
    const singleStatus = new RegExp(`((?:Gemini\\s+(?:Neon|Carbon|Helium|Hydrogen)|Claude\\s+(?:Opus|Sonnet)\\s+5\\.5))\\s*[·•|]\\s*(${AGY_EFFORT_WORD})\\b`, "i").exec(line);
    if (singleStatus) {
      if (!out.mode) out.mode = "single";
      out.statusModel = resolveAgyFamilyId(singleStatus[1]);
      const effort = normalizeEffort(singleStatus[2]);
      if (FLAGS.agy.efforts.includes(effort)) out.statusEffort = effort;
      break;
    }
  }
  return out;
}

/** Compare observed Antigravity launch state against what was requested; never reports silent fallback as success. */
export function verifyAgyLaunchConfig(
  requested: { model?: string; effort?: string; agyOrchestrator?: AgyOrchestratorConfig | null },
  observed: ObservedAgyLaunch,
): AgyLaunchVerification {
  if (observed.error) {
    return { status: "mismatch", mismatches: [observed.error], summary: observed.error };
  }
  const sameFamily = (want: string, got: string) =>
    resolveAgyFamilyId(want).replace(AGY_EFFORT_SUFFIX, "") === resolveAgyFamilyId(got).replace(AGY_EFFORT_SUFFIX, "");

  if (requested.agyOrchestrator?.enabled) {
    const gotPlanner =
      observed.planner ??
      (observed.mode === "orchestrator" && (observed.statusModel || observed.statusEffort)
        ? { model: observed.statusModel ?? "", ...(observed.statusEffort ? { effort: observed.statusEffort } : {}) }
        : undefined);
    if (!observed.mode && !gotPlanner && !observed.executor) return { status: "pending" };
    if (observed.mode === "single") {
      const msg = "Requested Antigravity Orchestrator mode, but CLI started in single-model mode.";
      return { status: "mismatch", mismatches: [msg], summary: msg };
    }
    const mismatches: string[] = [];
    const check = (label: "Planner" | "Executor", want: AgyOrchestratorRole | undefined, got: AgyOrchestratorRole | undefined) => {
      if (!want || !got) return;
      if (want.model && got.model && !sameFamily(want.model, got.model)) {
        mismatches.push(`${label} model requested ${want.model}, got ${got.model}.`);
      }
      const wantEff = normalizeEffort(want.effort);
      const gotEff = normalizeEffort(got.effort);
      if (wantEff && gotEff && wantEff !== gotEff) {
        mismatches.push(`${label} effort requested ${wantEff}, got ${gotEff}.`);
      }
    };
    check("Planner", requested.agyOrchestrator.planner, gotPlanner);
    check("Executor", requested.agyOrchestrator.executor, observed.executor);
    if (mismatches.length) return { status: "mismatch", mismatches, summary: mismatches.join(" ") };
    const parts: string[] = [];
    if (requested.agyOrchestrator.planner && gotPlanner) {
      parts.push(`Planner ${agyRoleDisplayLabel(gotPlanner)}`);
    }
    if (requested.agyOrchestrator.executor && observed.executor) {
      parts.push(`Executor ${agyRoleDisplayLabel(observed.executor)}`);
    }
    return { status: "matched", summary: parts.length ? parts.join(", ") : "Orchestrator matched" };
  }

  if (!observed.statusModel && !observed.statusEffort) return { status: "pending" };
  const mismatches: string[] = [];
  const reqModel = resolveAgySingleModel(requested.model);
  const reqSuffix = AGY_EFFORT_SUFFIX.exec(reqModel)?.[1] ?? "";
  const reqEffort = normalizeEffort(requested.effort) || reqSuffix;
  if (reqModel && observed.statusModel && !sameFamily(reqModel, observed.statusModel)) {
    mismatches.push(`Model requested ${reqModel}, got ${observed.statusModel}.`);
  }
  if (reqEffort && observed.statusEffort && reqEffort !== normalizeEffort(observed.statusEffort)) {
    mismatches.push(`Effort requested ${reqEffort}, got ${normalizeEffort(observed.statusEffort)}.`);
  }
  if (mismatches.length) return { status: "mismatch", mismatches, summary: mismatches.join(" ") };
  return { status: "matched", summary: [observed.statusModel, observed.statusEffort].filter(Boolean).join(" · ") || "Matched" };
}
