import fs from "node:fs";
import path from "node:path";
import { resolveCodexHomeSync } from "./codex-effort.js";
import type { Engine, EngineRow } from "./types.js";

export { cleanModel, effortLevels, launchKind, launchOptionArgs, takesModel, type LaunchKind } from "../shared/launch-options.js";

/**
 * Seed rows for the CLIs VibeForge knows how to hand a prompt to. A missing
 * engines.json is filled with these. A file that already exists keeps the
 * person's own edits; a CLI added in a later version is appended once
 * ({@link mergeEngineRows}) and stays gone if they remove it after that.
 */
export function seedEngines(): EngineRow[] {
  return [
    { id: "claude", label: "Claude Code", bin: "claude", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
    { id: "codex", label: "Codex", bin: "codex", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
    { id: "grok", label: "Grok Build", bin: "grok", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
    { id: "cursor-agent", label: "Cursor Agent", bin: "cursor-agent", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
    { id: "agy", label: "Antigravity CLI", bin: "agy", args: [], promptArgs: ["-i", "{prompt}"], continueArgs: ["--continue"] },
    { id: "opencode", label: "OpenCode", bin: "opencode", args: [], promptArgs: ["--prompt", "{prompt}"], continueArgs: ["--continue"] },
    { id: "copilot", label: "Copilot", bin: "copilot", args: [], promptArgs: ["-i", "{prompt}"], continueArgs: ["--continue"] },
    { id: "kimi", label: "Kimi", bin: "kimi", args: [], continueArgs: ["--continue"] },
    { id: "muse", label: "Muse", bin: "muse", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
    { id: "crush", label: "Crush", bin: "crush", args: [], continueArgs: ["--continue"] },
    { id: "pi", label: "Pi", bin: "pi", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
    { id: "hermes", label: "Hermes", bin: "hermes", args: [], continueArgs: ["--continue"] },
  ];
}

/**
 * How far {@link mergeEngineRows} has caught an existing engines.json up.
 * Bump it when a new seed row should appear for people who already have a file,
 * and name that row's id in `SEED_ADDED`.
 */
export const ENGINE_SEED_REVISION = 3;

/** Seed ids introduced at each revision after 1, which is the original list. */
const SEED_ADDED: Record<number, readonly string[]> = {
  2: ["muse"],
  3: ["agy"],
};

/**
 * The Gemini CLI row shipped through 2.5.0. Revision 3 drops this exact row:
 * personal Google accounts stopped being served on 18 June 2026, and Antigravity
 * CLI is the replacement. A row someone edited (a different binary, prompt or
 * resume line) is left alone, so an API-key or Code Assist install can stay.
 */
const RETIRED_GEMINI: EngineRow = {
  id: "gemini",
  label: "Gemini CLI",
  bin: "gemini",
  args: [],
  promptArgs: ["-i", "{prompt}"],
  continueArgs: ["--resume", "latest"],
};

function sameList(left: readonly string[] | undefined, right: readonly string[] | undefined): boolean {
  const a = left ?? [];
  const b = right ?? [];
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function isRetiredGemini(row: EngineRow): boolean {
  return (
    row.id === RETIRED_GEMINI.id &&
    row.label === RETIRED_GEMINI.label &&
    row.bin === RETIRED_GEMINI.bin &&
    sameList(row.args, RETIRED_GEMINI.args) &&
    sameList(row.promptArgs, RETIRED_GEMINI.promptArgs) &&
    sameList(row.continueArgs, RETIRED_GEMINI.continueArgs)
  );
}

/**
 * Catch an engines file up to {@link ENGINE_SEED_REVISION}. New seed rows are
 * appended, and the original Gemini CLI row is swapped for Antigravity at
 * revision 3. Rows already in the file are otherwise left alone, and a row
 * removed after it was introduced stays gone.
 */
export function mergeEngineRows(saved: readonly EngineRow[], revision: number): { rows: EngineRow[]; revision: number; changed: boolean } {
  const seeds = seedEngines();
  const from = Number.isFinite(revision) && revision >= 1 ? revision : 1;
  let rows = [...saved];
  // A file from a newer VibeForge is already past every revision this one knows: nothing to catch
  // up, and its number stays its own.
  let changed = from < ENGINE_SEED_REVISION;
  for (let rev = from + 1; rev <= ENGINE_SEED_REVISION; rev += 1) {
    let insertAt: number | null = null;
    if (rev === 3) {
      const at = rows.findIndex(isRetiredGemini);
      if (at >= 0) {
        rows = rows.filter((row) => !isRetiredGemini(row));
        insertAt = at;
        changed = true;
      }
    }
    for (const id of SEED_ADDED[rev] ?? []) {
      if (rows.some((row) => row.id === id)) continue;
      const seed = seeds.find((row) => row.id === id);
      if (!seed) continue;
      rows = insertAt !== null && id === "agy" ? [...rows.slice(0, insertAt), seed, ...rows.slice(insertAt)] : [...rows, seed];
      changed = true;
    }
  }
  return { rows, revision: Math.max(from, ENGINE_SEED_REVISION), changed };
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === "string");
}

export function normalizeEngineRows(value: unknown): EngineRow[] {
  const list = Array.isArray(value)
    ? value
    : value && typeof value === "object" && Array.isArray((value as { engines?: unknown }).engines)
      ? (value as { engines: unknown[] }).engines
      : [];
  const rows: EngineRow[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const bin = typeof record.bin === "string" && record.bin.trim() ? record.bin.trim() : id;
    const row: EngineRow = {
      id,
      label: typeof record.label === "string" && record.label.trim() ? record.label.trim() : id,
      bin,
      args: stringList(record.args) ?? [],
    };
    const promptArgs = stringList(record.promptArgs);
    if (promptArgs && promptArgs.length > 0) row.promptArgs = promptArgs;
    const continueArgs = stringList(record.continueArgs);
    if (continueArgs && continueArgs.length > 0) row.continueArgs = continueArgs;
    rows.push(row);
  }
  return rows;
}

function executable(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * A small script that installs a CLI through mise on first use and then runs `mise x <tool> -- <tool>`.
 * When the tool's install folder is already on PATH behind the script, `mise x` leaves PATH as it
 * is, finds the script again and runs it again, forever.
 */
export function isMiseWrapper(file: string): boolean {
  try {
    if (fs.statSync(file).size > 4096) return false;
    const text = fs.readFileSync(file, "utf8");
    return text.startsWith("#!") && /\bmise\s+(x|exec)\b/.test(text);
  } catch {
    return false;
  }
}

/** `which` without spawning a process for every row on every refresh. */
export function whichBin(bin: string, envPath: string = process.env.PATH ?? ""): string | null {
  if (typeof bin !== "string" || bin.length === 0 || bin.includes("\0")) return null;
  if (bin.includes("/")) {
    const resolved = path.resolve(bin);
    return executable(resolved) ? resolved : null;
  }
  // Prefer the program itself to a mise wrapper in front of it; the wrapper alone still runs.
  let wrapper: string | null = null;
  for (const dir of envPath.split(path.delimiter)) {
    // Skip relative PATH entries (. or ./bin) so a workspace subfolder never shadows system binaries.
    if (!dir || !path.isAbsolute(dir)) continue;
    const candidate = path.join(dir, bin);
    if (!executable(candidate)) continue;
    if (!isMiseWrapper(candidate)) return candidate;
    wrapper ??= candidate;
  }
  return wrapper;
}

export function withAvailability(
  rows: readonly EngineRow[],
  resolveBin: (bin: string) => string | null,
): Engine[] {
  return rows.map((row) => {
    const resolved = resolveBin(row.bin);
    const found = typeof resolved === "string" && resolved.length > 0 ? resolved : null;
    return { ...row, available: found !== null, path: found };
  });
}

/** What a CLI renames its own process to while it runs, when that isn't the command typed. */
const TITLES: Readonly<Record<string, string>> = { "kimi-code": "kimi" };

const INTERPRETERS = /^(node|bun|deno|python[\d.]*|bash|sh|env)$/;

/**
 * Name the program in a terminal's foreground from its command line. A coding CLI is found by
 * its binary, including when it is a script run by an interpreter (`node …/claude`).
 */
export function programOf(argv: readonly string[], rows: readonly EngineRow[]): { label: string; engineId: string | null } {
  // Programs that set process.title (npm does) leave one space-separated string behind.
  if (argv.length === 1 && /\s/.test(argv[0]) && !argv[0].startsWith("/")) argv = argv[0].split(/\s+/);
  const runner = path.basename(argv[0] ?? "");
  const rest = argv.slice(1).filter((arg) => !arg.startsWith("-"));
  // `npx vitest`, `npm exec vitest`: name the package it runs. `npm run dev` reads best whole.
  if (/^(npx|bunx|pnpx)$/.test(runner) && rest[0]) return programOf(rest, rows);
  if (/^(npm|pnpm|yarn|bun)$/.test(runner) && /^(exec|x|dlx)$/.test(rest[0] ?? "") && rest[1]) return programOf(rest.slice(1), rows);
  if (/^(npm|pnpm|yarn|bun)$/.test(runner) && /^(run|run-script|start|test)$/.test(rest[0] ?? "")) return { label: [runner, ...rest.slice(0, 2)].join(" "), engineId: null };
  const name = (arg: string | undefined) => {
    const base = path.basename(arg ?? "").replace(/\.(c|m)?js$/, "").replace(/^-/, "");
    // Self-updating CLIs run a file named for its version: ~/.local/share/claude/versions/2.1.283.
    if (!/^v?\d+(\.\d+)+/.test(base)) return base;
    const parts = (arg ?? "").split("/");
    const at = parts.lastIndexOf("versions");
    return (at > 0 ? parts[at - 1] : parts.at(-2)) || base;
  };
  // Look past an interpreter to the script it runs; later arguments are only the CLI's own.
  const script = argv.slice(1).find((arg) => !arg.startsWith("-"));
  const names = INTERPRETERS.test(name(argv[0])) ? [name(argv[0]), name(script)] : [name(argv[0])];
  // Longer names first, so `cursor-agent` wins over a shorter bin that is its prefix.
  const ranked = [...rows].sort((a, b) => path.basename(b.bin).length - path.basename(a.bin).length);
  for (const base of names) {
    const row = ranked.find((item) => {
      const bin = path.basename(item.bin);
      // Launchers exec `muse-bin-1.4.2` while the command the person typed is `muse`.
      return base === bin || TITLES[base] === bin || base.startsWith(`${bin}-bin-`);
    });
    if (row) return { label: row.label, engineId: row.id };
  }
  return { label: names.at(-1) || names[0], engineId: null };
}

/**
 * CLIs print how to reopen a session when they exit: "claude --resume <id>", "grok --resume <id>",
 * "codex resume <id>". Resuming that exact session beats "--continue", which takes whichever
 * session in the folder happened to be last.
 */
export function resumeArgsFromTranscript(row: EngineRow, transcript: string): string[] | null {
  const name = path.basename(row.bin).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // "claude --resume <id>", "codex resume <id>", "copilot --resume=<id>",
  // "crush --session <id>", "agy --conversation <id>".
  // Match only near the end (exit banner), anchored at the start of a line so quoted prose isn't treated as a session id.
  const lines = transcript
    .slice(-20_000)
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .slice(-15);
  const pattern = new RegExp(`^\\s*(?:(?:[Tt]o continue(?: this session)?,?\\s+run|[Rr]esume(?: this session)?\\s+with:?)\\s+)?${name}\\s+(--resume|resume|--session|--conversation)(?:\\s+|=)([0-9A-Za-z][\\w-]{7,})(?:\\s|$)`);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = pattern.exec(lines[i]);
    if (!match) continue;
    return match[0].includes(`${match[1]}=`) ? [`${match[1]}=${match[2]}`] : [match[1], match[2]];
  }
  return null;
}

/**
 * Codex's own config.toml, if it sets `developer_instructions` (which `-c` would replace). A home
 * folder handed in (a test's) is the one looked in, whatever CODEX_HOME says; otherwise CODEX_HOME,
 * then the person's own.
 */
export function codexHasInstructions(home?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = resolveCodexHomeSync({ home, env });
  try {
    return /^\s*developer_instructions\s*=/m.test(fs.readFileSync(path.join(dir, "config.toml"), "utf8"));
  } catch {
    return false;
  }
}

/**
 * The `vibeforge` commands a lead CLI may run without being asked each time: talking to the other
 * CLIs, showing files in the Viewer, and handing work out, and nothing else. The launcher takes
 * more (`--uninstall`, `--purge-app`, `--rollback`, and anything else starts Electron), which is
 * why the whole of `vibeforge` is not allowed.
 */
export const LEAD_COMMANDS = ["tell", "who", "inbox", "task", "apply", "remember", "show", "view", "viby status", "viby ask", "help"] as const;

/**
 * Arguments that add `text` to a CLI's own instructions, for the CLIs that take some at start:
 * Claude Code appends it to its system prompt, Grok Build to its rules, and Codex takes it as
 * developer instructions unless its config.toml has its own. Empty for the rest. `allowVibeforge`
 * lets Claude Code run the `vibeforge` commands a lead works with (LEAD_COMMANDS) without asking;
 * VibeForge holds its tasks itself under Ask first. It goes first, because `--allowedTools` takes
 * every word up to the next option.
 */
export function instructionArgs(row: EngineRow, text: string, opts: { allowVibeforge?: boolean; codexOwn?: () => boolean; home?: string; env?: NodeJS.ProcessEnv } = {}): string[] {
  const name = `${row.id} ${path.basename(row.bin)}`.toLowerCase();
  const codexOwn = opts.codexOwn ?? (() => codexHasInstructions(opts.home, opts.env));
  if (/\bclaude\b/.test(name)) {
    const allow = opts.allowVibeforge ? ["--allowedTools", ...LEAD_COMMANDS.map((command) => `Bash(vibeforge ${command}:*)`)] : [];
    return text ? [...allow, "--append-system-prompt", text] : allow;
  }
  if (!text) return [];
  if (/\bgrok\b/.test(name)) return ["--rules", text];
  // -c takes TOML, and a JSON string is a TOML basic string.
  if (/\bcodex\b/.test(name) && !codexOwn()) return ["-c", `developer_instructions=${JSON.stringify(text)}`];
  return [];
}

/** Linux refuses a single argv string past 128 KiB. Stay well under it. */
export const MAX_PROMPT_ARG_BYTES = 100_000;

export interface LaunchPlan {
  argv: string[];
  /** The argv for the run record: the same, with each prompt slot left as "{prompt}". */
  recordArgv: string[];
  /** Text VibeForge pastes into the session once the CLI is ready, if it could not go on argv. */
  pasteInput: string | null;
}

export function planLaunch(
  row: EngineRow,
  binPath: string,
  opts: {
    prompt?: string | null;
    continueSession?: boolean;
    resumeArgs?: string[] | null;
    promptFile?: string | null;
    /** From {@link instructionArgs}: what the CLI gets, and the shorter stand-in the run record keeps. */
    instructions?: { argv: string[]; record: string[] } | null;
    /** From launchOptionArgs: its model and effort, kept in the record as they are. */
    options?: string[] | null;
  },
): LaunchPlan {
  // Options before the resume words, which can be a subcommand (`codex resume --last`).
  const resume = opts.resumeArgs?.length ? opts.resumeArgs : opts.continueSession && row.continueArgs?.length ? row.continueArgs : [];
  const options = opts.options ?? [];
  const argv = [binPath, ...row.args, ...options, ...(opts.instructions?.argv ?? []), ...resume];
  const record = [binPath, ...row.args, ...options, ...(opts.instructions?.record ?? []), ...resume];
  const prompt = opts.prompt?.trim() ? opts.prompt : null;
  if (!prompt) return { argv, recordArgv: record, pasteInput: null };
  if (!row.promptArgs?.length) return { argv, recordArgv: record, pasteInput: prompt };
  let text = prompt;
  if (Buffer.byteLength(text, "utf8") > MAX_PROMPT_ARG_BYTES) {
    if (!opts.promptFile) return { argv, recordArgv: record, pasteInput: prompt };
    text = `Your full instructions for this run are in ${opts.promptFile}. Read that file first and follow it.`;
  }
  const promptArgs = text.startsWith("-") && endsPositional(row.promptArgs) ? [...row.promptArgs.slice(0, -1), "--", "{prompt}"] : row.promptArgs;
  return {
    // A function, so `$$`, `$&` and `$'` in the prompt stay as written rather than read as replacement patterns.
    argv: [...argv, ...promptArgs.map((arg) => arg.replaceAll("{prompt}", () => text))],
    recordArgv: [...record, ...promptArgs],
    pasteInput: null,
  };
}

/**
 * Whether the prompt is the last argument and not a flag's value. Only then can "--" go before
 * a prompt such as "--help" so the CLI reads it as text: after "-i" the prompt is the flag's value,
 * and anything after "--" would no longer be read as an option.
 */
function endsPositional(promptArgs: string[]): boolean {
  const last = promptArgs.length - 1;
  return promptArgs[last] === "{prompt}" && (last === 0 || !promptArgs[last - 1].startsWith("-"));
}
