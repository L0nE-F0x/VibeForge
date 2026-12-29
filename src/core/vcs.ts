import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HISTORY_REVS, runGit, type GitResult } from "./git.js";
import { diffHeaderTarget } from "../shared/review.js";
import { redirectedGitAbove, redirectedText } from "./sync/git-guard.js";

/**
 * Every git call here is read-only. `--no-optional-locks` keeps status from touching the index
 * while an agent works; `color.ui=never` keeps escape codes out even when someone's git config
 * says `color.ui = always`. A repository whose `.git` names another folder for its settings
 * (`.git/commondir`, which an ordinary repository never has and Sync could once bring) is left
 * alone, as no repository: git there would take that folder's settings and hooks.
 */
async function execGit(args: readonly string[], cwd: string, timeoutMs: number, maxBuffer = 8 * 1024 * 1024): Promise<GitResult> {
  const redirected = cwd ? await redirectedGitAbove(cwd) : null;
  if (redirected) return { code: 128, stdout: "", stderr: `fatal: not a git repository: ${redirectedText(redirected)}`, timedOut: false, missing: false, truncated: false };
  return runGit(
    ["--no-optional-locks", "-c", "color.ui=never", "-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false", "-c", "core.quotePath=false", ...args],
    { cwd, timeoutMs: Math.max(1, timeoutMs), maxBuffer },
  );
}

export const NOT_A_REPO = "not a git repo";

/**
 * Your commits in a repository since a date, one entry per commit: its hash and its author date
 * (YYYY-MM-DD, local). "Yours" means the repository's user.email; without one, every commit counts.
 */
export async function commitDays(cwd: string, since: string, timeoutMs = 8000, knownEmail?: string): Promise<Array<{ hash: string; day: string }>> {
  const email = knownEmail !== undefined ? knownEmail : (await execGit(["config", "user.email"], cwd, timeoutMs)).stdout.trim();
  const args = ["log", ...HISTORY_REVS, "--no-merges", `--since=${since}`, "--date=short-local", "--format=%H %ad"];
  if (email) args.push(`--author=${email}`);
  const log = await execGit(args, cwd, timeoutMs, 32 * 1024 * 1024);
  if (log.code !== 0) return [];
  return log.stdout
    .split("\n")
    .map((line) => line.trim().split(" "))
    .filter((parts) => parts.length === 2 && /^\d{4}-\d{2}-\d{2}$/.test(parts[1]))
    .map(([hash, day]) => ({ hash, day }));
}

export async function gitHead(cwd: string, timeoutMs = 3000): Promise<string | null> {
  if (!cwd) return null;
  const result = await execGit(["rev-parse", "--verify", "-q", "HEAD"], cwd, timeoutMs);
  const sha = result.stdout.trim();
  return result.code === 0 && /^[0-9a-f]{7,64}$/.test(sha) ? sha : null;
}

/**
 * The work tree's top folder, or null outside one. Git names files from there in a patch and in
 * `status --porcelain`, while `ls-files` names them from the folder it runs in, so everything that
 * names files works from the top: a CLI started in `packages/web` still has one set of names.
 */
async function topLevel(cwd: string, timeoutMs: number): Promise<string | null> {
  const result = await execGit(["rev-parse", "--show-toplevel"], cwd, timeoutMs);
  const top = result.stdout.trim();
  return result.code === 0 && top ? path.resolve(top) : null;
}

/** One inventory pass only. Sibling workspaces share their ancestor checks, including in-flight reads. */
export type GitDiscoveryBatch = Map<string, Promise<boolean>>;

async function hasGitMarker(dir: string): Promise<boolean> {
  // .git can also be a file (worktree or submodule). HEAD covers bare layouts.
  // Anything other than definitive absence, including permission errors, goes to Git.
  const exists = (name: string) => fs.promises.lstat(path.join(dir, name)).then(
    () => true,
    (err: NodeJS.ErrnoException) => err.code !== "ENOENT",
  );
  const [dotGit, head] = await Promise.all([exists(".git"), exists("HEAD")]);
  return dotGit || head;
}

async function needsGitProbe(cwd: string, batch: GitDiscoveryBatch): Promise<boolean> {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE || process.env.GIT_COMMON_DIR) return true;
  // Git walks the physical parents of its working directory, including across symlinks.
  let dir = await fs.promises.realpath(cwd);
  for (;;) {
    let probe = batch.get(dir);
    if (!probe) {
      probe = hasGitMarker(dir);
      batch.set(dir, probe);
    }
    if (await probe) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

/** False means no repository markers. True includes filesystem errors that require
 * checking with Git. Null means discovery used the whole time budget. */
export async function gitMetadataHint(cwd: string, timeoutMs: number, batch: GitDiscoveryBatch = new Map()): Promise<boolean | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
  try {
    return await Promise.race([needsGitProbe(cwd, batch).catch(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function isGitRepo(cwd: string, timeoutMs = 3000, batch?: GitDiscoveryBatch): Promise<boolean> {
  if (!cwd) return false;
  if (batch) {
    const started = Date.now();
    if (!(await gitMetadataHint(cwd, timeoutMs, batch))) return false;
    timeoutMs -= Date.now() - started;
    if (timeoutMs <= 0) return false;
  }
  const result = await execGit(["rev-parse", "--is-inside-work-tree"], cwd, timeoutMs);
  return result.code === 0 && result.stdout.trim() === "true";
}

export interface GitRepoIdentity {
  commonDir: string;
  email: string;
}

/**
 * Resolve a git folder's canonical shared `.git` directory (`--git-common-dir`) and configured
 * `user.email`, used to deduplicate monorepo subdirectories and sibling worktrees before scanning
 * history. Uses `execGit`, so redirected `.git/commondir` repositories are still refused.
 */
export async function gitRepoIdentity(cwd: string, timeoutMs = 3000, batch?: GitDiscoveryBatch): Promise<GitRepoIdentity | null> {
  if (!cwd) return null;
  let budget = timeoutMs;
  if (batch) {
    const started = Date.now();
    if (!(await gitMetadataHint(cwd, budget, batch))) return null;
    budget -= Date.now() - started;
    if (budget <= 0) return null;
  }
  const [commonRes, emailRes] = await Promise.all([
    execGit(["rev-parse", "--git-common-dir"], cwd, budget),
    execGit(["config", "user.email"], cwd, budget),
  ]);
  const raw = commonRes.stdout.trim();
  if (commonRes.code !== 0 || commonRes.timedOut || !raw) return null;
  const resolved = path.resolve(cwd, raw);
  const commonDir = await fs.promises.realpath(resolved).catch(() => resolved);
  return { commonDir, email: emailRes.code === 0 ? emailRes.stdout.trim() : "" };
}

export interface FolderGitSummary {
  git: boolean;
  /** Current branch name, or null when detached or outside a repository. */
  branch: string | null;
  /** Changed, staged, conflicted or untracked files in the working tree. */
  dirty: number;
  ahead: number;
  behind: number;
  /** ISO 8601 committer date of HEAD, when there is at least one commit. */
  lastCommitAt: string | null;
}

const NO_GIT_SUMMARY: FolderGitSummary = { git: false, branch: null, dirty: 0, ahead: 0, behind: 0, lastCommitAt: null };
const COMMIT_TIME_CACHE_MAX = 2048;
const commitTimeCache = new Map<string, string>();

function readCachedCommitTime(oid: string): string | undefined {
  const cached = commitTimeCache.get(oid);
  if (cached === undefined) return undefined;
  commitTimeCache.delete(oid);
  commitTimeCache.set(oid, cached);
  return cached;
}

function writeCachedCommitTime(oid: string, iso: string): void {
  if (commitTimeCache.has(oid)) commitTimeCache.delete(oid);
  else if (commitTimeCache.size >= COMMIT_TIME_CACHE_MAX) {
    const oldest = commitTimeCache.keys().next().value;
    if (oldest !== undefined) commitTimeCache.delete(oldest);
  }
  commitTimeCache.set(oid, iso);
}

/**
 * Lightweight read-only git summary for a workspace folder: its branch, uncommitted file count,
 * upstream ahead/behind counts, and latest commit timestamp. Uses `--no-optional-locks` via execGit.
 */
export async function summarizeFolderGit(cwd: string, timeoutMs = 2500, batch?: GitDiscoveryBatch): Promise<FolderGitSummary> {
  if (!cwd) return NO_GIT_SUMMARY;
  const started = Date.now();
  if (batch) {
    if (!(await gitMetadataHint(cwd, timeoutMs, batch))) return NO_GIT_SUMMARY;
    if (Date.now() - started >= timeoutMs) return NO_GIT_SUMMARY;
  }
  // `-- .`: the workspace folder, not the whole repository it may sit inside (a monorepo package, or a home folder under git).
  const status = await execGit(["status", "--porcelain=v2", "--branch", "--untracked-files=normal", "-z", "--", "."], cwd, Math.max(1, timeoutMs - (Date.now() - started)));
  if (status.code !== 0 || status.timedOut || status.missing) return NO_GIT_SUMMARY;
  let oid = "";
  let branch: string | null = null;
  let ahead = 0;
  let behind = 0;
  let dirty = 0;
  const entries = status.stdout.split("\0");
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.startsWith("# branch.oid ")) oid = entry.slice("# branch.oid ".length).trim();
    else if (entry.startsWith("# branch.head ")) {
      const head = entry.slice("# branch.head ".length).trim();
      branch = head && head !== "(detached)" ? head : null;
    } else if (entry.startsWith("# branch.ab ")) {
      const ab = /^\+(\d+) -(\d+)$/.exec(entry.slice("# branch.ab ".length).trim());
      if (ab) {
        ahead = Number(ab[1]);
        behind = Number(ab[2]);
      }
    } else if (entry.startsWith("2 ")) {
      // Rename/copy entries carry the previous path in the next NUL-terminated slot.
      dirty += 1;
      index += 1;
    } else if (/^[1u?] /.test(entry)) {
      dirty += 1;
    }
  }
  let lastCommitAt: string | null = null;
  if (/^[0-9a-f]{7,64}$/.test(oid)) {
    const fullOid = /^[0-9a-f]{40,64}$/.test(oid);
    const cached = fullOid ? readCachedCommitTime(oid) : undefined;
    if (cached !== undefined) {
      lastCommitAt = cached;
    } else {
      const log = await execGit(["log", "-1", "--format=%cI"], cwd, Math.max(250, timeoutMs - (Date.now() - started)));
      if (log.code === 0 && !log.timedOut && log.stdout.trim()) {
        lastCommitAt = log.stdout.trim();
        if (fullOid) writeCachedCommitTime(oid, lastCommitAt);
      }
    }
  }
  return { git: true, branch, dirty, ahead, behind, lastCommitAt };
}

/**
 * The review summary written to git.txt when a run ends: status, diff stat, and any
 * commits made since the run started. The full patch is `diffSince`, saved beside it.
 */
export async function snapshotGit(cwd: string, timeoutMs = 5000, startHead: string | null = null): Promise<string> {
  if (!cwd) return `${NOT_A_REPO}\n`;
  const baseHead = startHead && /^[0-9a-f]{7,64}$/.test(startHead) ? startHead : null;
  const started = Date.now();
  const budget = () => Math.max(1, timeoutMs - (Date.now() - started));
  const status = await execGit(["status", "--short"], cwd, budget());
  if (status.timedOut) return "git timed out\n";
  if (status.missing || /not a git repository/i.test(status.stderr) || /no such file or directory/i.test(status.stderr)) {
    return `${NOT_A_REPO}\n`;
  }
  if (status.code !== 0) return `git status --short\n${status.stderr.trim() || "git status failed"}\n`;
  const sections = [`git status --short\n${status.stdout.trimEnd()}`];
  let diff = await execGit(["diff", "--stat"], cwd, budget());
  if (!diff.timedOut && !diff.stdout.trim() && baseHead) {
    const sinceStart = await execGit(["diff", "--stat", baseHead], cwd, budget());
    if (sinceStart.timedOut) return `${sections.join("\n\n")}\n\ngit timed out\n`;
    if (sinceStart.code === 0) diff = sinceStart;
  }
  if (diff.timedOut) return `${sections.join("\n\n")}\n\ngit timed out\n`;
  sections.push(`git diff --stat\n${diff.stdout.trimEnd()}`);
  if (baseHead) {
    const log = await execGit(["log", "--oneline", "--no-decorate", `${baseHead}..HEAD`], cwd, budget());
    if (!log.timedOut && log.code === 0 && log.stdout.trim()) {
      sections.push(`commits since the run started\n${log.stdout.trimEnd()}`);
    }
  }
  return `${sections.join("\n\n")}\n`;
}

/** A new file larger than this is named in the patch and left on disk. */
export const NEW_FILE_LIMIT = 256 * 1024;
const MAX_PATCH = 2 * 1024 * 1024;
const MAX_NEW_FILES = 200;

/**
 * Full patch for a run: tracked changes since the starting commit, then the text of new files.
 * Read-only. Saved to diff.patch when the run ends, so later edits in the folder don't replace it.
 * `git diff` omits untracked files, so their contents are read and formatted here.
 */
export async function diffSince(cwd: string, startHead: string | null, timeoutMs = 8000): Promise<string> {
  if (!cwd || !(await isGitRepo(cwd, Math.min(3000, Math.max(1, timeoutMs))))) return "";
  const baseHead = startHead && /^[0-9a-f]{7,64}$/.test(startHead) ? startHead : null;
  const started = Date.now();
  const budget = () => Math.max(1, timeoutMs - (Date.now() - started));
  const root = (await topLevel(cwd, budget())) ?? cwd;
  const tracked = await trackedDiff(root, baseHead, budget);
  if (tracked.includes("# saved diff truncated") || tracked.length >= MAX_PATCH) return capPatch(tracked);
  const created = await newFileDiffs(root, budget, MAX_PATCH - tracked.length);
  return capPatch(joinBlocks(tracked, created));
}

/** Tracked changes since the run's start commit. A missing start commit falls back to HEAD, then the index. */
async function trackedDiff(cwd: string, startHead: string | null, budget: () => number): Promise<string> {
  const attempts: string[][] = startHead
    ? [["diff", "--no-color", startHead], ["diff", "--no-color", "HEAD"], ["diff", "--no-color"]]
    : [["diff", "--no-color", "HEAD"], ["diff", "--no-color"]];
  for (const args of attempts) {
    const diff = await execGit(args, cwd, budget(), MAX_PATCH);
    if (diff.timedOut) return "# git diff timed out\n";
    if (diff.truncated) return `${diff.stdout}\n# saved diff truncated\n`;
    if (diff.code === 0 || diff.stdout.trim()) return diff.stdout;
  }
  return "";
}

/** New files as normal "new file" diffs. Binary and oversized ones are named, not copied in. */
async function newFileDiffs(cwd: string, budget: () => number, room: number): Promise<string> {
  if (room <= 0) return "# New files left in the working tree\n# the saved diff is full\n";
  const listed = await execGit(["ls-files", "--others", "--exclude-standard", "-z"], cwd, budget());
  if (listed.timedOut) return "# listing new files timed out\n";
  if (listed.code !== 0) return "";
  const names = listed.stdout.split("\0").filter(Boolean);
  const blocks: string[] = [];
  const skipped: string[] = [];
  let used = 0;
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index];
    if (index >= MAX_NEW_FILES) {
      skipped.push(`${names.length - index} more new files, left in the working tree`);
      break;
    }
    if (budget() <= 1) {
      skipped.push(`${names.length - index} more new files: timed out`);
      break;
    }
    const block = readNewFile(cwd, name);
    if (typeof block !== "string") {
      skipped.push(block.skip);
      continue;
    }
    if (used + block.length > room) {
      skipped.push(`${names.length - index} more new files: the saved diff is full`);
      break;
    }
    blocks.push(block);
    used += block.length;
  }
  let text = blocks.join("");
  if (skipped.length) {
    text += "# New files left in the working tree\n";
    for (const line of skipped) text += `# ${line}\n`;
  }
  return text;
}

/** A unified diff for one new file, or a skip reason when it should stay on disk only. */
function readNewFile(cwd: string, name: string): string | { skip: string } {
  const full = fileInWorkTree(cwd, name);
  if (!full) return { skip: `${name}: skipped` };
  let st: fs.Stats;
  try {
    st = fs.lstatSync(full);
  } catch {
    return { skip: `${name}: could not be read` };
  }
  if (st.isSymbolicLink()) {
    try {
      return unifiedNewFile(name, "120000", fs.readlinkSync(full));
    } catch {
      return { skip: `${name}: could not be read` };
    }
  }
  if (!st.isFile()) return { skip: `${name}: not a regular file` };
  if (st.size > NEW_FILE_LIMIT) return { skip: `${name}: ${st.size} bytes, left in the working tree` };
  if (looksBinary(full)) return { skip: `${name}: binary, left in the working tree` };
  try {
    const mode = st.mode & 0o111 ? "100755" : "100644";
    return unifiedNewFile(name, mode, fs.readFileSync(full, "utf8"));
  } catch {
    return { skip: `${name}: could not be read` };
  }
}

function unifiedNewFile(rel: string, mode: string, raw: string): string {
  const header = `diff --git a/${rel} b/${rel}\nnew file mode ${mode}\n--- /dev/null\n+++ b/${rel}\n`;
  if (raw.length === 0) return header;
  const missingNewline = !raw.endsWith("\n");
  const lines = raw.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const body = lines.map((line) => `+${line}`).join("\n");
  const tail = missingNewline ? "\n\\ No newline at end of file\n" : "\n";
  return `${header}@@ -0,0 +1,${lines.length} @@\n${body}${tail}`;
}

function looksBinary(file: string): boolean {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(8000);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0);
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** A git path relative to the work tree, or null when it could leave that folder. */
function fileInWorkTree(cwd: string, rel: string): string | null {
  if (!rel || /[\0\n\r"]/.test(rel) || path.isAbsolute(rel)) return null;
  const parts = rel.split(/[/\\]/);
  if (parts.some((part) => part === ".." || part === "")) return null;
  const root = path.resolve(cwd);
  const full = path.resolve(root, rel);
  if (full !== root && !full.startsWith(`${root}${path.sep}`)) return null;
  return full;
}

function joinBlocks(left: string, right: string): string {
  if (!left) return right;
  if (!right) return left;
  return left.endsWith("\n") ? `${left}${right}` : `${left}\n${right}`;
}

/**
 * A patch to save for a CLI to read: binary contents (a `--binary` diff's "GIT binary patch"
 * blocks) named rather than copied in, which a CLI can't read anyway, and the whole cut at the size
 * a run's saved diff is. A copy with a few images in it made patches of many megabytes.
 */
export function slimPatch(patch: string, max = MAX_PATCH): string {
  const blocks = patch.split(/^(?=diff --git )/m).map((block) => {
    const at = block.indexOf("\nGIT binary patch\n");
    if (at < 0) return block;
    const endOfHeader = block.indexOf("\n");
    const name = diffHeaderTarget(endOfHeader < 0 ? block : block.slice(0, endOfHeader));
    return `${block.slice(0, at + 1)}Binary files ${name ? `a/${name} and b/${name}` : "a and b"} differ\n`;
  });
  return capPatch(blocks.join(""), max);
}

function capPatch(text: string, max = MAX_PATCH): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return `${cut.endsWith("\n") ? cut : `${cut}\n`}# saved diff truncated\n`;
}

/**
 * Files already changed in a work tree, each with a stamp of what it holds: what a CLI found when
 * it started. Names are from the work tree's top folder, `root`.
 */
export type DirtyFiles = Map<string, string> & { root?: string };

const DIRTY_MAX = 1000;
const STAMP_HASH_MAX = 8 * 1024 * 1024;

/**
 * The files that differ from the last commit right now (new ones included), each stamped by its
 * content, so a later patch can leave out the ones nobody has touched since. Read-only. Null when
 * git can't say, or there are too many to stamp.
 */
export async function dirtyFiles(cwd: string, timeoutMs = 5000): Promise<DirtyFiles | null> {
  if (!cwd) return null;
  const started = Date.now();
  const root = await topLevel(cwd, timeoutMs);
  // Porcelain paths are root-relative. Without a known root there is no safe way to
  // stamp them, and non-repository launches would pay for a failing status process.
  if (!root) return null;
  const status = await execGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], root, Math.max(1, timeoutMs - (Date.now() - started)));
  if (status.code !== 0 || status.timedOut || status.truncated) return null;
  const fields = status.stdout.split("\0");
  const names: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index];
    if (entry.length < 4) continue;
    names.push(entry.slice(3));
    // A rename or copy is followed by the name it had before.
    if (/[RC]/.test(entry.slice(0, 2))) {
      index += 1;
      if (fields[index]) names.push(fields[index]);
    }
  }
  if (names.length > DIRTY_MAX) return null;
  const files: DirtyFiles = Object.assign(new Map<string, string>(), { root });
  for (const name of names) {
    const full = fileInWorkTree(root, name);
    if (full) files.set(name, fileStamp(full));
  }
  return files;
}

/** What a file holds now, as a short string: a hash of its bytes, its link, or that it's gone. */
export function fileStamp(full: string): string {
  try {
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) return `link:${fs.readlinkSync(full)}`;
    if (!st.isFile()) return "other";
    if (st.size > STAMP_HASH_MAX) return `size:${st.size}:${st.mtimeMs}`;
    return `sha1:${createHash("sha1").update(fs.readFileSync(full)).digest("hex")}`;
  } catch {
    return "gone";
  }
}

/**
 * `patch` without the files that were already changed when the CLI started (`before`) and still
 * hold exactly that: those changes are someone else's. Notes about the patch (lines starting
 * with "# ") are kept.
 */
export function leaveOutUntouched(patch: string, cwd: string, before: DirtyFiles | null | undefined): string {
  if (!before?.size || !patch) return patch;
  // The names in both are from the top of the work tree, which is where the stamps were taken.
  const root = before.root ?? cwd;
  return patch
    .split(/^(?=diff --git )/m)
    .map((block) => {
      const endOfHeader = block.indexOf("\n");
      const name = diffHeaderTarget(endOfHeader < 0 ? block : block.slice(0, endOfHeader));
      if (!name || !block.startsWith("diff --git ") || !before.has(name)) return block;
      const full = fileInWorkTree(root, name);
      if (!full || fileStamp(full) !== before.get(name)) return block;
      return block
        .split("\n")
        .filter((line) => line.startsWith("# "))
        .map((line) => `${line}\n`)
        .join("");
    })
    .join("");
}

/** "3 files changed, 20 insertions(+)" from a git.txt snapshot, or null. */
export function summarizeSnapshot(text: string): string | null {
  if (!text || text.startsWith(NOT_A_REPO)) return null;
  const stat = text.match(/\d+ files? changed[^\n]*/);
  const commits = text.split("commits since the run started\n")[1]?.trim().split("\n").filter(Boolean).length ?? 0;
  const statusBlock = text.split("git status --short\n")[1]?.split("\n\n")[0] ?? "";
  const statusLines = statusBlock.split("\n").filter((line) => line.trim());
  const untracked = statusLines.filter((line) => line.startsWith("??")).length;
  const touched = statusLines.length - untracked;
  const parts: string[] = [];
  if (commits) parts.push(`${commits} commit${commits === 1 ? "" : "s"}`);
  if (stat) parts.push(stat[0].trim());
  else if (touched) parts.push(`${touched} file${touched === 1 ? "" : "s"} touched`);
  if (untracked) parts.push(`${untracked} new file${untracked === 1 ? "" : "s"}`);
  return parts.length ? parts.join(" · ") : "No changes";
}
