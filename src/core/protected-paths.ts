import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  commandTouchesProtectedPathPure,
  copyPatternTouchesProtectedPure,
  DEFAULT_PROTECTED_PATHS,
  matchSingleProtectedPattern,
  normalizeProtectedPathList,
} from "../shared/security.js";

export { DEFAULT_PROTECTED_PATHS, normalizeProtectedPathList };

export interface ProtectedPathOptions {
  homeDir?: string;
  cwd?: string;
  /** Resolve existing symlinks via `realpathSync` so links into protected zones are caught too. */
  resolveSymlinks?: boolean;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function expandTilde(raw: string, homeDir: string): string {
  const clean = toPosix(raw).trim();
  if (clean === "~") return toPosix(path.resolve(homeDir));
  if (clean.startsWith("~/")) return toPosix(path.resolve(homeDir, clean.slice(2)));
  return clean;
}

function candidatePathsFor(targetPath: string, opts: ProtectedPathOptions): string[] {
  const homeDir = opts.homeDir ?? os.homedir();
  const raw = targetPath.trim();
  if (!raw) return [];
  const expanded = expandTilde(raw, homeDir);
  const out = new Set<string>([raw, expanded]);
  const abs = path.isAbsolute(expanded) ? path.resolve(expanded) : opts.cwd ? path.resolve(opts.cwd, expanded) : null;
  if (abs) {
    out.add(abs);
    if (opts.resolveSymlinks !== false) {
      try {
        out.add(fs.realpathSync(abs));
      } catch {
        /* target may not exist yet; also try resolving its parent directory */
        try {
          const parentReal = fs.realpathSync(path.dirname(abs));
          out.add(path.join(parentReal, path.basename(abs)));
        } catch {
          /* ignore */
        }
      }
    }
  }
  return [...out];
}

/**
 * Returns the first Protected Path pattern matching `targetPath`, or `null` when allowed.
 * Preserves safe sample files (`.env.example`, `.env.sample`, `.env.template`) unless explicitly listed.
 */
export function matchProtectedPath(
  targetPath: string,
  patterns: readonly string[],
  opts: ProtectedPathOptions = {},
): string | null {
  if (!targetPath || !patterns.length) return null;
  const homeDir = opts.homeDir ?? os.homedir();
  const candidates = candidatePathsFor(targetPath, opts);
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    for (const candidate of candidates) {
      if (matchSingleProtectedPattern(candidate, pattern, homeDir, opts.cwd)) return pattern;
    }
  }
  return null;
}

export function isProtectedPath(
  targetPath: string,
  patterns: readonly string[],
  opts: ProtectedPathOptions = {},
): boolean {
  return matchProtectedPath(targetPath, patterns, opts) !== null;
}

/**
 * Inspect a shell/verify/setup command for any argument or redirection referencing a protected path.
 * Returns the first matched pattern, or `null`.
 *
 * Delegates pure lexical, glob, bracket, brace, variable, `cd`/`-C`, nested-command, sweep, and
 * credential-command matching to `src/shared/security.ts`, adding `os.homedir()` and `fs.realpathSync`
 * symlink resolution.
 */
export function commandTouchesProtectedPath(
  command: string,
  patterns: readonly string[],
  opts: ProtectedPathOptions = {},
): string | null {
  if (!command.trim() || !patterns.length) return null;
  const homeDir = opts.homeDir ?? os.homedir();
  return commandTouchesProtectedPathPure(command, patterns, {
    homeDir,
    cwd: opts.cwd,
    matchPath: (cleaned, pats, base) => matchProtectedPath(cleaned, pats, { ...opts, homeDir, cwd: base }),
  });
}

/**
 * Check whether freeform text (such as a Viby computer-use target or typed prompt) references
 * any protected path.
 */
export function textTouchesProtectedPath(
  text: string,
  patterns: readonly string[],
  opts: ProtectedPathOptions = {},
): string | null {
  if (!text.trim() || !patterns.length) return null;
  return commandTouchesProtectedPath(text, patterns, opts);
}

/**
 * Check whether a workspace copy-setup file pattern list explicitly targets any protected pattern
 * (optionally exempting unchanged default `.env*` when `allowDefaultEnv` is true).
 */
export function copyPatternTouchesProtected(
  copyPatterns: readonly string[],
  protectedPaths: readonly string[],
  opts: ProtectedPathOptions & { allowDefaultEnv?: boolean } = {},
): string | null {
  return copyPatternTouchesProtectedPure(copyPatterns, protectedPaths, {
    homeDir: opts.homeDir ?? os.homedir(),
    cwd: opts.cwd,
    allowDefaultEnv: opts.allowDefaultEnv,
  });
}
