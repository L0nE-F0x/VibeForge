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

interface CommandWord {
  text: string;
  /** Some of it was inside quotes, so it may be a command of its own. */
  quoted: boolean;
}

/**
 * Split a shell command or freeform input into its commands (at `;`, `|`, `&`, brackets and line
 * ends), each a list of words with quotes and escapes taken off.
 */
function splitCommands(command: string): CommandWord[][] {
  const commands: CommandWord[][] = [];
  let words: CommandWord[] = [];
  let cur = "";
  let quoted = false;
  let started = false;
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (started) words.push({ text: cur, quoted });
    cur = "";
    quoted = false;
    started = false;
  };
  const end = () => {
    push();
    if (words.length) commands.push(words);
    words = [];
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
      quoted = true;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += command[i + 1];
      started = true;
      i += 1;
      continue;
    }
    if (/[;|&()`\n\r]/.test(ch)) {
      end();
      continue;
    }
    if (/[\s<>]/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
    started = true;
  }
  end();
  return commands.map((list) => list.filter((word) => word.text));
}

/** A word whose next word is itself a command: `bash -c "..."`, `python -c "..."`, `eval "..."`, `find -exec`. */
const RUNS_NEXT_WORD = /^(?:-[A-Za-z]{0,3}c|--command|--eval|eval|-exec|-execdir)$/;
/** The same for `-e` and `-r`, which only run code after one of these (`echo -e "..."` prints it). */
const RUNS_NEXT_WORD_OF_SCRIPT = /^-[A-Za-z]{0,3}[er]$/;
const SCRIPT_RUNNERS = new Set(["node", "nodejs", "deno", "bun", "perl", "ruby", "php", "lua", "Rscript", "osascript"]);

/** The commands of a line, with those inside quoted strings (three deep at most) after the one that holds them. */
function commandsOf(command: string, depth = 0): CommandWord[][] {
  const out: CommandWord[][] = [];
  for (const words of splitCommands(command)) {
    out.push(words);
    if (depth >= 3) continue;
    const script = words.some((word) => SCRIPT_RUNNERS.has(path.basename(word.text)));
    words.forEach((word, index) => {
      const before = words[index - 1]?.text ?? "";
      if (word.quoted && (RUNS_NEXT_WORD.test(before) || (script && RUNS_NEXT_WORD_OF_SCRIPT.test(before)) || /\$\(|`/.test(word.text))) out.push(...commandsOf(word.text, depth + 1));
    });
  }
  return out;
}

/** `$HOME`, `${HOME:-x}`, `$USER`, `$PWD`, the XDG folders and variables set earlier on the line, written out. */
function expandVariables(text: string, known: Map<string, string>, homeDir: string, cwd: string | undefined): string {
  const home = toPosix(path.resolve(homeDir));
  const builtin = (name: string): string | undefined => {
    if (name === "HOME") return home;
    if (name === "USER" || name === "LOGNAME") return path.basename(home);
    if (name === "PWD") return cwd ? toPosix(path.resolve(cwd)) : undefined;
    if (name === "XDG_CONFIG_HOME") return `${home}/.config`;
    if (name === "XDG_DATA_HOME") return `${home}/.local/share`;
    return undefined;
  };
  const user = path.basename(home);
  const out = text.replace(/\$\{([A-Za-z_]\w*)(?::?[-=+?][^}]*)?\}|\$([A-Za-z_]\w*)/g, (whole, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare ?? "";
    return known.get(name) ?? builtin(name) ?? whole;
  });
  // `~name` is that user's home; only our own is known.
  return out === `~${user}` || out.startsWith(`~${user}/`) ? `~${out.slice(user.length + 1)}` : out;
}

/** `a.{b,c}` written out as `a.b` and `a.c`, sixteen at most. */
function expandBraces(text: string): string[] {
  let out = [text];
  for (let round = 0; round < 4; round += 1) {
    const next: string[] = [];
    let changed = false;
    for (const item of out) {
      const group = /\{([^{}]*,[^{}]*)\}/.exec(item);
      if (!group || next.length >= 16) {
        next.push(item);
        continue;
      }
      changed = true;
      for (const choice of group[1].split(",")) next.push(item.slice(0, group.index) + choice + item.slice(group.index + group[0].length));
    }
    out = next.slice(0, 16);
    if (!changed) break;
  }
  return out;
}

/** Whether some name fits both globs (`*`, `?`, letters). */
function globsMeet(a: string, b: string): boolean {
  const seen = new Map<number, boolean>();
  const meet = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    const known = seen.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === a.length && j === b.length) result = true;
    else if (a[i] === "*") result = meet(i + 1, j) || (j < b.length && meet(i, j + 1));
    else if (b[j] === "*") result = meet(i, j + 1) || (i < a.length && meet(i + 1, j));
    else if (i === a.length || j === b.length) result = false;
    else result = (a[i] === "?" || b[j] === "?" || a[i] === b[j]) && meet(i + 1, j + 1);
    seen.set(key, result);
    return result;
  };
  return meet(0, 0);
}

function sharesLetters(a: string, b: string, least: number): boolean {
  for (const run of a.split(/[*?]+/)) {
    for (let i = 0; i + least <= run.length; i += 1) if (b.includes(run.slice(i, i + least))) return true;
  }
  return false;
}

/**
 * Whether a glob one path segment long is aimed at a protected segment: it can expand to it, and
 * was written with some of its letters. A bare `*` is everyday (`ls src/*`) and never is, and as in
 * a shell a leading `*` or `?` doesn't reach a dot file.
 */
function globAimsAt(glob: string, target: string, loose = false): boolean {
  const g = glob.replace(/\[[^\]/]*\]/g, "?").replace(/\*{2,}/g, "*");
  const t = target.replace(/\*{2,}/g, "*");
  if (!hasGlobMeta(g)) return hasGlobMeta(t) ? new RegExp(`^${globToRegexSource(t)}$`).test(g) : g === t;
  if (t.startsWith(".") && /^[*?]/.test(g)) return false;
  if (!globsMeet(g, t)) return false;
  if (loose) return true;
  const letters = g.replace(/[*?]/g, "");
  if (!letters) return false;
  // A protected name written out in full is reached by any glob that fits it (`g?` and `gh`).
  if (!hasGlobMeta(t)) return true;
  return sharesLetters(g, t.replace(/[*?]/g, "\n"), 2) || (letters === "." && t.startsWith("."));
}

function segmentsOf(posixPath: string): string[] {
  return posixPath.split("/").filter((part) => part && part !== ".");
}

/** A word as an absolute path where that can be told: from `~`, from `/`, or from the folder the command runs in. */
function absoluteOf(word: string, homeDir: string, base: string | undefined): string | null {
  const expanded = expandTilde(word, homeDir);
  if (path.isAbsolute(expanded)) return toPosix(path.resolve(expanded));
  return base ? toPosix(path.resolve(base, expanded)) : null;
}

function isAnchored(pattern: string): boolean {
  return pattern === "~" || pattern.startsWith("~/") || pattern.startsWith("/");
}

/** The first pattern a word holding glob characters is aimed at. */
function globTouchesProtected(rawWord: string, patterns: readonly string[], homeDir: string, bases: readonly (string | undefined)[]): string | null {
  // `[h]` is one character, like `?`.
  const word = rawWord.replace(/\[[^\]/]*\]/g, "?");
  for (const rawPattern of patterns) {
    const pattern = toPosix(rawPattern).trim().replace(/\/+$/, "");
    if (!pattern) continue;
    if (isAnchored(pattern)) {
      const want = segmentsOf(toPosix(path.resolve(expandTilde(pattern, homeDir))));
      for (const base of bases) {
        // path.resolve keeps `*` and `?` as they are: only `.` and `..` are worked out.
        const abs = absoluteOf(word, homeDir, base);
        if (!abs) continue;
        const have = segmentsOf(abs);
        if (have.length >= want.length && want.every((part, index) => globAimsAt(have[index], part))) return rawPattern;
      }
      continue;
    }
    const have = segmentsOf(toPosix(word).replace(/^~\//, ""));
    const want = segmentsOf(pattern.replace(/^\.\/+/, ""));
    for (let from = 0; from + want.length <= have.length; from += 1) {
      const window = have.slice(from, from + want.length);
      // The whole window must be aimed, and some glob in it must be what does the aiming.
      if (window.some(hasGlobMeta) && want.every((part, index) => globAimsAt(window[index], part))) {
        const base = window.at(-1) ?? "";
        if (!(SAFE_ENV_SAMPLES.test(base) && !/(?:example|sample|template)/i.test(pattern))) return rawPattern;
      }
    }
  }
  return null;
}

/** Commands that read or carry off everything under the folders they are given. */
const SWEEPERS = new Set(["tar", "bsdtar", "zip", "7z", "7za", "rsync", "find", "fd", "fdfind", "rg", "ag", "ack", "tree", "mv", "restic", "borg", "rclone"]);
/** The same, only with their recursive option. */
const RECURSIVE_SWEEPERS = new Set(["cp", "scp", "grep", "egrep", "fgrep", "rm", "chmod", "chown", "chgrp", "ls"]);
/** Their last path is where things go, not what is read. */
const LAST_IS_TARGET = new Set(["cp", "scp", "rsync", "mv"]);

/**
 * A protected folder inside a folder that the command sweeps whole: `tar czf x.tgz ~`, `cp -r ~ /tmp/x`,
 * `grep -r KEY $HOME`. Only patterns anchored at `~` or `/` count: a workspace is swept all day
 * (`grep -r foo .`), and whether it holds a `.env` is the file's own rule to catch.
 */
function sweepTouchesProtected(words: readonly string[], patterns: readonly string[], homeDir: string, dir: string | undefined): string | null {
  const at = words.findIndex((word) => SWEEPERS.has(path.basename(word)) || RECURSIVE_SWEEPERS.has(path.basename(word)));
  if (at < 0) return null;
  const name = path.basename(words[at]);
  const args = words.slice(at + 1);
  const flags = args.filter((arg) => arg.startsWith("-"));
  if (RECURSIVE_SWEEPERS.has(name)) {
    // `ls -ltr` sorts in reverse and `chmod -r` takes a permission away: there only -R is recursive.
    const letters = name === "cp" ? /[rRa]/ : name === "ls" || name === "chmod" || name === "chown" || name === "chgrp" ? /R/ : /[rR]/;
    const recursive = flags.some((flag) => flag === "--recursive" || flag === "--dereference-recursive" || (name === "cp" && flag === "--archive") || (/^-[A-Za-z]+$/.test(flag) && letters.test(flag)));
    if (!recursive) return null;
  }
  let from = 0;
  if (name === "tar" || name === "bsdtar") {
    // Unpacking and listing read the archive, not the folders named.
    const mode = `${args[0]?.startsWith("-") ? "" : (args[0] ?? "")}${flags.filter((flag) => /^-[A-Za-z]+$/.test(flag)).join("")}`;
    if (flags.some((flag) => flag === "--extract" || flag === "--get" || flag === "--list") || (/[xt]/.test(mode) && !/c/.test(mode))) return null;
    if (args[0] && !args[0].startsWith("-")) from = 1;
  }
  const anchored = patterns
    .map((raw) => ({ raw, pattern: toPosix(raw).trim().replace(/\/+$/, "") }))
    .filter(({ pattern }) => isAnchored(pattern))
    .map(({ raw, pattern }) => ({ raw, want: segmentsOf(toPosix(path.resolve(expandTilde(pattern, homeDir)))) }));
  if (!anchored.length) return null;
  const paths: string[] = [];
  let base = dir;
  const based: (string | undefined)[] = [];
  for (let i = from; i < args.length; i += 1) {
    const arg = args[i];
    if ((arg === "-C" || arg === "--directory" || arg === "--cd") && args[i + 1]) {
      base = absoluteOf(args[i + 1], homeDir, base) ?? base;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    paths.push(arg);
    based.push(base);
  }
  // The archive a zip writes comes first; where cp, mv and rsync put things comes last.
  let first = name === "zip" || name === "7z" || name === "7za" ? 1 : 0;
  let last = paths.length;
  if (LAST_IS_TARGET.has(name) && !flags.some((flag) => flag === "-t" || flag.startsWith("--target-directory"))) last -= 1;
  for (; first < last; first += 1) {
    // `host:path` is on another machine.
    if (/^[^/~.][^/]*:/.test(paths[first])) continue;
    const abs = absoluteOf(paths[first], homeDir, based[first]);
    if (!abs) continue;
    const have = segmentsOf(abs);
    for (const { raw, want } of anchored) {
      if (have.length < want.length && have.every((part, index) => globAimsAt(part, want[index], true))) return raw;
    }
  }
  return null;
}

/** Commands that print a credential kept in a store, whatever path they are given: refused when the store is protected. */
const CREDENTIAL_COMMANDS: readonly { words: readonly string[]; flag?: RegExp; store: string }[] = [
  { words: ["gh", "auth", "token"], store: "~/.config/gh/hosts.yml" },
  { words: ["gh", "auth", "status"], flag: /^(?:-t|--show-token)$/, store: "~/.config/gh/hosts.yml" },
  { words: ["aws", "configure", "export-credentials"], store: "~/.aws/credentials" },
  { words: ["gpg"], flag: /^--export-secret-(?:sub)?keys$/, store: "~/.gnupg/private-keys-v1.d" },
  { words: ["gpg2"], flag: /^--export-secret-(?:sub)?keys$/, store: "~/.gnupg/private-keys-v1.d" },
  { words: ["kubectl", "config", "view"], flag: /^--(?:raw|flatten)$/, store: "~/.kube/config" },
];

function credentialCommandTouchesProtected(words: readonly string[], patterns: readonly string[], homeDir: string): string | null {
  for (const entry of CREDENTIAL_COMMANDS) {
    const at = words.findIndex((word) => path.basename(word) === entry.words[0]);
    if (at < 0) continue;
    const rest = words.slice(at + 1);
    const plain = rest.filter((word) => !word.startsWith("-"));
    if (!entry.words.slice(1).every((word, index) => plain[index] === word)) continue;
    if (entry.flag && !rest.some((word) => entry.flag?.test(word))) continue;
    const hit = matchProtectedPath(entry.store, patterns, { homeDir, resolveSymlinks: false });
    if (hit) return hit;
  }
  return null;
}

/**
 * Inspect a shell/verify/setup command for any argument or redirection referencing a protected path.
 * Returns the first matched pattern, or `null`.
 *
 * Beyond a path written out plainly it follows the usual ways of writing one: other spellings of
 * home (`$HOME`, `${HOME}`, `/home/$USER`, `~name`), a variable set earlier on the line, globs that
 * are aimed at a protected name (`~/.s*h`, `.e*`), a `cd` or `-C` before a relative path, a command
 * inside a quoted string (`bash -c "..."`), a sweep of a folder a protected one is in (`tar czf x ~`),
 * and commands that print a stored credential (`gh auth token`). It reads the command as text and
 * runs nothing, so a path put together when the command runs still gets through: this is a policy
 * for honest commands, not a sandbox.
 */
export function commandTouchesProtectedPath(
  command: string,
  patterns: readonly string[],
  opts: ProtectedPathOptions = {},
): string | null {
  if (!command.trim() || !patterns.length) return null;
  const homeDir = opts.homeDir ?? os.homedir();
  const known = new Map<string, string>();
  // The folder a `cd` earlier on the line moved to, for the relative paths after it.
  let moved: string | undefined;
  for (const command_ of commandsOf(command)) {
    const words = command_.map((word) => expandVariables(word.text, known, homeDir, moved ?? opts.cwd));
    const bases = moved ? [opts.cwd, moved] : [opts.cwd];
    for (const [index, rawToken] of words.entries()) {
      // `git -C ~ ...`, `tar -C ~ ...`, `make --directory=~`: the paths after it start there.
      const elsewhere = /^(?:-C|--directory|--cd|--cwd)$/.test(words[index - 1] ?? "") ? rawToken : /^--(?:directory|cd|cwd)=(.+)$/.exec(rawToken)?.[1];
      const there = elsewhere ? absoluteOf(elsewhere, homeDir, moved ?? opts.cwd) : null;
      if (there) bases.push(there);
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
      for (const rawPiece of pieces.flatMap(expandBraces)) {
        const cleaned = rawPiece.replace(/^[,(\[{]+|[,)\]}]+$/g, "");
        if (!cleaned || cleaned === "-" || cleaned === "--") continue;
        // Skip plain CLI flags unless they carry a path separator or tilde
        if (cleaned.startsWith("-") && !cleaned.includes("/") && !cleaned.includes("~")) continue;
        for (const base of bases) {
          const hit = matchProtectedPath(cleaned, patterns, { ...opts, homeDir, cwd: base });
          if (hit) return hit;
        }
        // As written too: the cleaning above takes a closing `]` off `~/.ss[h]`.
        for (const glob of cleaned === rawPiece ? [cleaned] : [cleaned, rawPiece]) {
          const hit = /[*?[]/.test(glob) ? globTouchesProtected(glob, patterns, homeDir, bases) : null;
          if (hit) return hit;
        }
      }
      const assigned = /^([A-Za-z_]\w*)=(.*)$/s.exec(rawToken);
      if (assigned) known.set(assigned[1], assigned[2]);
    }
    const hit = sweepTouchesProtected(words, patterns, homeDir, moved ?? opts.cwd) ?? credentialCommandTouchesProtected(words, patterns, homeDir);
    if (hit) return hit;
    const head = path.basename(words[0] ?? "");
    if (head === "cd" || head === "pushd") {
      const target = words.slice(1).find((word) => !word.startsWith("-") || word === "-");
      if (target !== "-") moved = absoluteOf(target ?? "~", homeDir, moved ?? opts.cwd) ?? moved;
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
    // A glob written around a protected name (`.e*`, `*.p?m`) is aimed at it all the same.
    if (/[*?[]/.test(clean)) {
      const hit = expandBraces(clean)
        .map((item) => globTouchesProtected(item, filteredProtected, opts.homeDir ?? os.homedir(), [opts.cwd]))
        .find((found) => found !== null);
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
