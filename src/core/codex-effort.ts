import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { launchKind } from "../shared/launch-options.js";
import { whichBin } from "./engines.js";
import { writeFileAtomic } from "./fsx.js";
import type { EngineRow } from "./types.js";

const execFileAsync = promisify(execFile);
const EFFORT_CONFIG = /^model_reasoning_effort\s*=\s*"([a-z0-9][a-z0-9_-]*)"$/;
const WEB_SEARCH_CONFIG = /^web_search\s*=\s*"([a-z0-9][a-z0-9_-]*)"$/;
const PROFILE_PREFIX = "vibeforge-effort-";

export interface CodexHelpFlags {
  profileV2: boolean;
  execEffort: boolean;
  execWebSearch: boolean;
}

const helpCache = new Map<string, CodexHelpFlags>();
const OMARCHY_HOME_TTL_MS = 30_000;
let omarchyHomeCache: { at: number; value: string | null } | null = null;

function probeCodexHelp(subcommand?: "exec"): Promise<string> {
  const args = subcommand === "exec" ? ["exec", "--help"] : ["--help"];
  return execFileAsync("codex", args, { encoding: "utf8", timeout: 2_000, maxBuffer: 256 * 1024 })
    .then((res) => `${res.stdout ?? ""}\n${res.stderr ?? ""}`)
    .catch(() => "");
}

function probeOmarchyCodexHome(): Promise<string | null> {
  const now = Date.now();
  if (omarchyHomeCache && now - omarchyHomeCache.at < OMARCHY_HOME_TTL_MS) {
    return Promise.resolve(omarchyHomeCache.value);
  }
  if (!whichBin("omarchy-agent-account-home")) {
    omarchyHomeCache = { at: now, value: null };
    return Promise.resolve(null);
  }
  return execFileAsync("omarchy-agent-account-home", ["codex"], { encoding: "utf8", timeout: 1_000, maxBuffer: 16 * 1024 })
    .then((res) => {
      const value = res.stdout.trim() || null;
      omarchyHomeCache = { at: Date.now(), value };
      return value;
    })
    .catch(() => {
      omarchyHomeCache = { at: Date.now(), value: null };
      return null;
    });
}

function probeOmarchyCodexHomeSync(): string | null {
  const now = Date.now();
  if (omarchyHomeCache && now - omarchyHomeCache.at < OMARCHY_HOME_TTL_MS) {
    return omarchyHomeCache.value;
  }
  if (!whichBin("omarchy-agent-account-home")) {
    omarchyHomeCache = { at: now, value: null };
    return null;
  }
  try {
    const out = execFileSync("omarchy-agent-account-home", ["codex"], { encoding: "utf8", timeout: 1_000, maxBuffer: 16 * 1024 });
    const value = out.trim() || null;
    omarchyHomeCache = { at: Date.now(), value };
    return value;
  } catch {
    omarchyHomeCache = { at: Date.now(), value: null };
    return null;
  }
}

/**
 * Inspects the `codex` CLI on `PATH` via `--help` once per path+mtime so VibeForge uses modern
 * non-deprecated flags on Codex 0.180+ (`-p <name>` profile files for interactive effort, `--effort`
 * and `--web-search` for `codex exec`) while falling back to `-c` on older Codex installs, custom
 * binaries and test stand-ins.
 */
export async function codexHelpFlags(
  binPath: string,
  opts: { probe?: (subcommand?: "exec") => Promise<string>; resolveBin?: () => string | null } = {},
): Promise<CodexHelpFlags> {
  const resolved = (opts.resolveBin ?? (() => whichBin("codex")))();
  if (!resolved || path.resolve(binPath) !== path.resolve(resolved)) {
    return { profileV2: false, execEffort: false, execWebSearch: false };
  }
  let mtime = -1;
  try {
    mtime = fs.statSync(resolved).mtimeMs;
  } catch {
    return { profileV2: false, execEffort: false, execWebSearch: false };
  }
  const key = `${resolved}:${mtime}`;
  const hit = helpCache.get(key);
  if (hit) return hit;
  const probe = opts.probe ?? probeCodexHelp;
  const [rootHelp, execHelp] = await Promise.all([probe(), probe("exec")]);
  const flags: CodexHelpFlags = {
    profileV2: /\.config\.toml\b/.test(rootHelp),
    execEffort: /(?:^|\s)--effort\b/.test(execHelp),
    execWebSearch: /(?:^|\s)--web-search\b/.test(execHelp),
  };
  helpCache.set(key, flags);
  return flags;
}

/** Clear cached capability probes (for tests). */
export function clearCodexHelpCache(): void {
  helpCache.clear();
  omarchyHomeCache = null;
}

/** Synchronous cached CODEX_HOME resolver honoring explicit home, CODEX_HOME, and Omarchy's dispatcher. */
export function resolveCodexHomeSync(opts: { home?: string; env?: NodeJS.ProcessEnv } = {}): string {
  if (opts.home) return path.join(opts.home, ".codex");
  const env = opts.env ?? process.env;
  const fromEnv = env.CODEX_HOME?.trim();
  if (fromEnv) return fromEnv;
  const omarchy = probeOmarchyCodexHomeSync();
  if (omarchy) return omarchy;
  return path.join(os.homedir(), ".codex");
}

function hasProfileArg(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg === "--") break;
    if (arg === "-p" || arg === "--profile" || arg.startsWith("--profile=")) return true;
  }
  return false;
}

/** Resolve the CODEX_HOME Codex itself will read, including Omarchy's multi-account dispatcher. */
export async function resolveCodexHome(
  opts: { home?: string; env?: NodeJS.ProcessEnv; accountHome?: () => Promise<string | null> } = {},
): Promise<string> {
  if (opts.home) return path.join(opts.home, ".codex");
  const env = opts.env ?? process.env;
  const fromEnv = env.CODEX_HOME?.trim();
  if (fromEnv) return fromEnv;
  const omarchy = await (opts.accountHome ? opts.accountHome() : probeOmarchyCodexHome());
  if (omarchy) return omarchy;
  return path.join(os.homedir(), ".codex");
}

/**
 * Interactive Codex 0.180+ deprecates `-c model_reasoning_effort=...` with a startup warning and has
 * no top-level `--effort` flag, instead supporting `$CODEX_HOME/<name>.config.toml` via `-p <name>`.
 * Write a VibeForge-namespaced overlay file (leaving `config.toml` untouched) and pass `-p` when
 * supported; otherwise keep `-c` intact.
 */
export async function prepareCodexEffortArgs(
  row: Pick<EngineRow, "id" | "bin" | "args">,
  binPath: string,
  launchArgs: readonly string[],
  opts: {
    home?: string;
    env?: NodeJS.ProcessEnv;
    flags?: CodexHelpFlags;
    accountHome?: () => Promise<string | null>;
  } = {},
): Promise<string[]> {
  if (launchKind(row) !== "codex") return [...launchArgs];
  let idx = -1;
  let effort = "";
  for (let i = 0; i < launchArgs.length; i += 1) {
    const arg = launchArgs[i];
    if (arg === "--") break;
    if ((arg === "-c" || arg === "--config") && i + 1 < launchArgs.length) {
      const match = EFFORT_CONFIG.exec(launchArgs[i + 1]);
      if (match) {
        idx = i;
        effort = match[1];
        break;
      }
    }
  }
  if (idx < 0 || !effort || hasProfileArg(row.args) || hasProfileArg(launchArgs)) return [...launchArgs];
  const flags = opts.flags ?? (await codexHelpFlags(binPath));
  if (!flags.profileV2) return [...launchArgs];
  const codexHome = await resolveCodexHome({ home: opts.home, env: opts.env, accountHome: opts.accountHome });
  try {
    if (!fs.statSync(codexHome).isDirectory()) return [...launchArgs];
    const profile = `${PROFILE_PREFIX}${effort}`;
    const file = path.join(codexHome, `${profile}.config.toml`);
    const body = `# Managed by VibeForge for per-session reasoning effort (leaves config.toml untouched).\nmodel_reasoning_effort = ${JSON.stringify(effort)}\n`;
    const existing = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null;
    if (existing !== body) writeFileAtomic(file, body, { mode: 0o600 });
    const next = [...launchArgs];
    next.splice(idx, 2, "-p", profile);
    return next;
  } catch {
    return [...launchArgs];
  }
}

/**
 * Rewrite deprecated `-c model_reasoning_effort=...` and `-c web_search=...` on `codex exec` to the
 * dedicated `--effort` and `--web-search` flags when the installed Codex binary supports them.
 */
export async function upgradeCodexExecArgs(
  binPath: string,
  args: readonly string[],
  opts: { flags?: CodexHelpFlags } = {},
): Promise<string[]> {
  const stopAt = args.indexOf("--");
  const head = stopAt >= 0 ? args.slice(0, stopAt) : args;
  if (!head.includes("exec")) return [...args];
  const needsUpgrade = head.some(
    (arg, i) => (arg === "-c" || arg === "--config") && (EFFORT_CONFIG.test(head[i + 1] ?? "") || WEB_SEARCH_CONFIG.test(head[i + 1] ?? "")),
  );
  if (!needsUpgrade) return [...args];
  const flags = opts.flags ?? (await codexHelpFlags(binPath));
  if (!flags.execEffort && !flags.execWebSearch) return [...args];
  const next: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") {
      next.push(...args.slice(i));
      break;
    }
    if ((arg === "-c" || arg === "--config") && i + 1 < args.length) {
      const val = args[i + 1];
      const effort = flags.execEffort ? EFFORT_CONFIG.exec(val)?.[1] : undefined;
      if (effort) {
        next.push("--effort", effort);
        i += 1;
        continue;
      }
      const search = flags.execWebSearch ? WEB_SEARCH_CONFIG.exec(val)?.[1] : undefined;
      if (search) {
        next.push("--web-search", search);
        i += 1;
        continue;
      }
    }
    next.push(arg);
  }
  return next;
}
