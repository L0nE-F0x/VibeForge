import { type ChildProcess, spawn } from "node:child_process";

/**
 * Git flags applied to every command VibeForge runs: disable repository-controlled hooks
 * (including `post-checkout` when opening a branch or task copy so untrusted repos cannot run
 * arbitrary scripts automatically), disable filesystem monitor daemons, and refuse automatic
 * `file://` fetches in submodules or remotes.
 */
export const HARDENED_GIT_ARGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.file.allow=user",
] as const;

/**
 * VibeForge's own refs. Run snapshots live under `refs/vibeforge/` and hold uncommitted and
 * untracked work, so they are never "history": nothing may treat a file or commit as safely kept
 * because one of these refs reaches it.
 */
export const VIBEFORGE_REFS = "refs/vibeforge/*";

/** What `--all` means wherever VibeForge asks for "every ref that is history": all refs but its own. */
export const HISTORY_REVS: readonly string[] = [`--exclude=${VIBEFORGE_REFS}`, "--all"];

/** The refs that keep a commit for `for-each-ref --contains`: branches and tags, never VibeForge's own. */
export const HOLDING_REFS: readonly string[] = ["refs/heads", "refs/tags"];

/** Leading global git options that take a separate value argument before the subcommand. */
const VALUE_GLOBAL_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--exec-path", "--config-env"]);

/**
 * Subcommands that can run a repository's own programs while only reading: an external diff
 * (`diff.external`) and textconv filters (`diff.<driver>.textconv`, picked by `.gitattributes`).
 * `log` runs textconv for -S, -G and -L as well as for patches, and `blame` and `grep` take it too,
 * so each always gets the flags that turn them off.
 */
const NO_EXT_DIFF: ReadonlyMap<string, readonly string[]> = new Map([
  ["diff", ["--no-ext-diff", "--no-textconv"]],
  ["show", ["--no-ext-diff", "--no-textconv"]],
  ["log", ["--no-ext-diff", "--no-textconv"]],
  ["blame", ["--no-textconv"]],
  ["annotate", ["--no-textconv"]],
  ["grep", ["--no-textconv"]],
]);

/** Prepend hardened global flags and disable external diff / textconv on diff, show, log, blame and grep. */
export function hardenGitArgs(args: readonly string[]): string[] {
  const head: string[] = ["--no-pager", ...HARDENED_GIT_ARGS];
  let subIndex = -1;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--") break;
    if (VALUE_GLOBAL_OPTS.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    subIndex = i;
    break;
  }
  if (subIndex < 0) return [...head, ...args];

  const sub = args[subIndex];
  const rest = args.slice(subIndex + 1);
  const endOpts = rest.indexOf("--");
  const subOpts = endOpts >= 0 ? rest.slice(0, endOpts) : rest;
  const extra = (NO_EXT_DIFF.get(sub) ?? []).filter((flag) => !subOpts.includes(flag));
  if (!extra.length) return [...head, ...args];
  return [...head, ...args.slice(0, subIndex + 1), ...extra, ...rest];
}

export interface GitRunOptions {
  cwd?: string;
  input?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxBuffer?: number;
}

export interface GitBytesResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  timedOut: boolean;
  missing: boolean;
  truncated: boolean;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  missing: boolean;
  truncated: boolean;
}

/** How long git has to tidy up after SIGTERM (its own `*.lock` files) before it is killed. */
export const GIT_STOP_GRACE_MS = 2_000;

/**
 * Stop a git that ran too long or said too much: SIGTERM first, so it removes the `index.lock` or
 * `HEAD.lock` it holds as it would on Ctrl+C, and SIGKILL only if it is still there after a grace
 * period. A SIGKILL straight away leaves the lock behind, and the next git in that repository fails.
 */
function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const late = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, GIT_STOP_GRACE_MS);
  late.unref?.();
  child.once("exit", () => clearTimeout(late));
}

/** Spawn `git` with hardened flags, no interactive prompts, optional stdin/timeout/maxBuffer. */
export function runGitBytes(args: readonly string[], options: GitRunOptions = {}): Promise<GitBytesResult> {
  return new Promise((resolve) => {
    const child = spawn("git", hardenGitArgs(args), {
      cwd: options.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", GCM_INTERACTIVE: "never", ...options.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let stderr = "";
    let timedOut = false;
    let missing = false;
    let truncated = false;
    let settled = false;

    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr, timedOut, missing, truncated });
    };

    const timeoutMs = options.timeoutMs;
    const timer =
      timeoutMs && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            stop(child);
          }, timeoutMs)
        : null;

    child.stdout.on("data", (chunk: Buffer) => {
      // Already cut off and being stopped: the rest isn't kept.
      if (truncated) return;
      const cap = options.maxBuffer;
      if (cap !== undefined && totalBytes + chunk.length > cap) {
        const room = Math.max(0, cap - totalBytes);
        if (room > 0) chunks.push(chunk.subarray(0, room));
        totalBytes = cap;
        truncated = true;
        stop(child);
        return;
      }
      chunks.push(chunk);
      totalBytes += chunk.length;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      missing = (error as NodeJS.ErrnoException).code === "ENOENT";
      if (!stderr) stderr = error.message;
      finish(127);
    });
    child.on("close", (code) => finish(code ?? 1));
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.input ?? "");
  });
}

/** Same as `runGitBytes`, decoding stdout as UTF-8. */
export async function runGit(args: readonly string[], options: GitRunOptions = {}): Promise<GitResult> {
  const run = await runGitBytes(args, options);
  return { ...run, stdout: run.stdout.toString("utf8") };
}
