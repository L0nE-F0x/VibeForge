import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isPathInside } from "./places.js";
import { DEFAULT_PROTECTED_PATHS, normalizeProtectedPathList } from "../shared/security.js";

export { DEFAULT_PROTECTED_PATHS, normalizeProtectedPathList };

const SAFE_ENV_SAMPLES = /^\.env\.(?:example|sample|template)$/i;

export interface ProtectedPathOptions {
  homeDir?: string;
  cwd?: string;
  /** Resolve existing symlinks via `realpathSync` so links into protected zones are caught too. */
  resolveSymlinks?: boolean;
}

function escapeRegex(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Translate a glob (`*`, `**`, `?`) into a POSIX-path regex body. */
function globToRegexSource(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    if (glob[i] === "*" && glob[i + 1] === "*") {
      const prevSlash = i === 0 || glob[i - 1] === "/";
      const nextSlash = glob[i + 2] === "/";
      if (prevSlash && nextSlash) {
        out += "(?:.+/)?";
        i += 3;
        continue;
      }
      out += ".*";
      i += 2;
      continue;
    }
    if (glob[i] === "*") {
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (glob[i] === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeRegex(glob[i]);
    i += 1;
  }
  return out;
}

function hasGlobMeta(pattern: string): boolean {
  return /[*?]/.test(pattern);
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

function isSafeEnvSample(targetBase: string, rawPattern: string): boolean {
  if (!SAFE_ENV_SAMPLES.test(targetBase)) return false;
  // Exempt safe sample files unless the pattern explicitly mentions example/sample/template.
  return !/(?:example|sample|template)/i.test(rawPattern);
}

function matchSinglePattern(candidate: string, rawPattern: string, homeDir: string, cwd?: string): boolean {
  const pattern = toPosix(rawPattern).trim().replace(/\/+$/, "");
  if (!pattern) return false;

  const expandedCandidate = expandTilde(candidate, homeDir);
  const absCandidate =
    path.isAbsolute(expandedCandidate)
      ? path.resolve(expandedCandidate)
      : cwd
        ? path.resolve(cwd, expandedCandidate)
        : null;
  const posixCandidate = toPosix(absCandidate ?? expandedCandidate).replace(/\/+$/, "");
  const relPosix =
    cwd && absCandidate && isPathInside(cwd, absCandidate)
      ? toPosix(path.relative(path.resolve(cwd), absCandidate))
      : toPosix(expandedCandidate).replace(/^\.\/+/, "").replace(/^\/+/, "");
  const segments = posixCandidate.split("/").filter(Boolean);
  const base = segments.at(-1) ?? "";

  if (base && isSafeEnvSample(base, pattern)) return false;

  // 1. Home-anchored (`~/...`) or absolute (`/etc/...`) pattern
  if (pattern === "~" || pattern.startsWith("~/") || pattern.startsWith("/")) {
    const expandedPat = toPosix(path.resolve(expandTilde(pattern, homeDir))).replace(/\/+$/, "");
    if (!absCandidate) {
      // Relative target can still match if it literally equals the unexpanded pattern or suffix under home.
      return false;
    }
    const absPosix = toPosix(absCandidate).replace(/\/+$/, "");
    if (!hasGlobMeta(expandedPat)) {
      return absPosix === expandedPat || absPosix.startsWith(`${expandedPat}/`);
    }
    const regex = new RegExp(`^${globToRegexSource(expandedPat)}(?:$|/)`);
    return regex.test(absPosix);
  }

  // 2. Pattern with `/` (path glob, e.g. `.config/gh`, `secrets/*.key`, `**/*.pem`)
  if (pattern.includes("/")) {
    const cleanedPat = pattern.replace(/^\.\/+/, "");
    const source = globToRegexSource(cleanedPat);
    const anchored = new RegExp(`^${source}(?:$|/)`);
    const anywhere = new RegExp(`(?:^|/)${source}(?:$|/)`);
    return anchored.test(relPosix) || anywhere.test(relPosix) || anywhere.test(posixCandidate);
  }

  // 3. Single-segment name or filename glob (e.g. `.env*`, `*.pem`, `.ssh`)
  const segRegex = new RegExp(`^${globToRegexSource(pattern)}$`);
  return segments.some((segment) => segRegex.test(segment));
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
      if (matchSinglePattern(candidate, pattern, homeDir, opts.cwd)) return pattern;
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

/** Split a shell command or freeform input into path-like tokens, stripping shell operators & quotes. */
function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (cur) {
      tokens.push(cur);
      cur = "";
    }
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += command[i + 1];
      i += 1;
      continue;
    }
    if (/[\s;|&<>()`]/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
  }
  push();
  return tokens;
}

function expandEnvHomeToken(token: string, homeDir: string): string {
  const posixHome = toPosix(path.resolve(homeDir));
  return token
    .replace(/^\$\{HOME\}(?=\/|$)/, posixHome)
    .replace(/^\$HOME(?=\/|$)/, posixHome);
}

/**
 * Inspect a shell/verify/setup command for any argument or redirection referencing a protected path.
 * Returns the first matched pattern, or `null`.
 */
export function commandTouchesProtectedPath(
  command: string,
  patterns: readonly string[],
  opts: ProtectedPathOptions = {},
): string | null {
  if (!command.trim() || !patterns.length) return null;
  const homeDir = opts.homeDir ?? os.homedir();
  const tokens = tokenizeCommand(command);
  for (const rawToken of tokens) {
    const pieces = [rawToken];
    // Handle `--file=/path/.env`, `-i~/.ssh/id_rsa`, `KEY=~/.aws/credentials`
    const eqIdx = rawToken.indexOf("=");
    if (eqIdx >= 0 && eqIdx < rawToken.length - 1) {
      pieces.push(rawToken.slice(eqIdx + 1));
    }
    // Handle colon-separated paths like `HEAD:.env` or `scp ~/.ssh/id_rsa host:`
    if (rawToken.includes(":") && !/^[a-z]+:\/\//i.test(rawToken)) {
      for (const part of rawToken.split(":")) if (part) pieces.push(part);
    }
    for (const rawPiece of pieces) {
      const cleaned = expandEnvHomeToken(rawPiece.replace(/^[,(\[{]+|[,)\]}]+$/g, ""), homeDir);
      if (!cleaned || cleaned === "-" || cleaned === "--") continue;
      // Skip plain CLI flags unless they carry a path separator or tilde
      if (cleaned.startsWith("-") && !cleaned.includes("/") && !cleaned.includes("~")) continue;
      const hit = matchProtectedPath(cleaned, patterns, { ...opts, homeDir });
      if (hit) return hit;
    }
  }
  return null;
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
  if (!copyPatterns.length || !protectedPaths.length) return null;
  const filteredProtected = opts.allowDefaultEnv
    ? protectedPaths.filter((p) => p.trim() !== ".env*")
    : protectedPaths;
  if (!filteredProtected.length) return null;
  for (const pat of copyPatterns) {
    const clean = pat.trim().replace(/^!/, "");
    if (!clean) continue;
    // Check both literal match and representative sample paths (replacing globs with sample tokens)
    const samples = [clean, clean.replace(/\*/g, "secret").replace(/\?/g, "x")];
    for (const sample of samples) {
      const hit = matchProtectedPath(sample, filteredProtected, { ...opts, resolveSymlinks: false });
      if (hit) return hit;
    }
    // Also check reverse: a broad wildcard like `**` or `*` encompasses any relative protected pattern
    if (clean === "*" || clean === "**" || clean === "**/*") {
      const relProtected = filteredProtected.find((p) => !p.startsWith("~") && !p.startsWith("/"));
      if (relProtected) return relProtected;
    }
  }
  return null;
}
