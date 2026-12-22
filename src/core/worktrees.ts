import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MADE_COPY_FOLDERS, seedCopy } from "./copy-setup.js";
import { isDirectory, readPlainFile } from "./fsx.js";
import { runGit, runGitBytes } from "./git.js";
import { replaceFile, sameEntry } from "./replace-file.js";
import { isPathInside } from "./places.js";
import { isSafeId } from "./slug.js";
export { diffHeaderTarget, patchFiles } from "../shared/review.js";
import type { WorkspaceCopySetup } from "./types.js";

/**
 * A task's own copy of its repository: a git worktree on a `vibeforge/<task>` branch, so an agent
 * can change files without touching the folder you, or another agent, are working in. When the
 * work is reviewed its changes are applied to the workspace as ordinary uncommitted edits, and the
 * copy goes. Unlike vcs.ts, these calls write: to the copy, to the workspace on Apply, and to
 * the repository's list of worktrees and branches.
 */

export interface WorkingCopy {
  /** The worktree's top folder. */
  path: string;
  branch: string;
  /** The commit the copy started from; its changes are measured against it. */
  base: string;
  /** The workspace repository's top folder. */
  repo: string;
  /** Repo-relative POSIX paths brought in by setup (`dir/` for cloned folders), omitted from leftInCopy. */
  seeded?: string[];
  /** Files an earlier Apply of only some files brought in, so the next review starts them unticked. */
  applied?: AppliedFile[];
}

export interface ApplyResult {
  /** Files the changes touched. */
  files: string[];
  /** Files left to sort out, because the workspace had changed them too. */
  conflicts: string[];
  /**
   * The conflicts that can't carry conflict markers, where the workspace's own version was left as
   * it was: a binary both sides changed, a file one side deleted and the other changed, a file or
   * folder in the way, a workspace file git would have moved aside (a file the copy turned into a
   * folder, one added in a folder the copy renamed), or a name git can't spell back (not UTF-8).
   * Every name here holds what the workspace had there before Apply; the copy's version is still
   * in the copy.
   */
  kept?: string[];
  /**
   * Files that changed in the workspace while Apply ran (an editor saving, a CLI working there):
   * left as they are now, and among `conflicts`, so the copy stays and a second Apply brings the
   * copy's version in.
   */
  changed?: string[];
  /**
   * Files git ignores that the agent left in its copy (see leftInCopy): not brought in, so the copy
   * stays with them until it is discarded.
   */
  left?: { folder: string; files: string[] };
  /**
   * Set when the copy's commits were already merged on the workspace's branch or its upstream
   * (e.g. a PR merged on GitHub): the workspace was fast-forwarded instead of writing duplicate
   * uncommitted edits, or was already up to date.
   */
  pulled?: { branch: string; upstream: string; alreadyUpToDate?: boolean };
  /** Files left in the copy because they weren't ticked for Apply. */
  stayed?: number;
  /** Files left out because an earlier Apply already brought them in, unchanged since. */
  already?: number;
  /**
   * Files that still hold conflict markers from an earlier Apply (this copy's or another's):
   * nothing more was written into them, and they are among `conflicts` until they are sorted out.
   */
  unresolved?: string[];
}

interface GitRun {
  code: number;
  stdout: string;
  stderr: string;
}

interface GitOptions {
  input?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

const TIMEOUT_MS = 60_000;
const FETCH_TIMEOUT_MS = 5_000;

function gitBytes(args: readonly string[], cwd: string, options: GitOptions = {}): Promise<{ code: number; stdout: Buffer; stderr: string }> {
  // Plain a/ b/ prefixes whatever the person's git config says, as vcs.ts does, so patches read the same.
  const pinned = ["-c", "color.ui=never", "-c", "core.quotePath=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false"];
  return runGitBytes([...pinned, ...args], { cwd, input: options.input, env: options.env, timeoutMs: options.timeoutMs ?? TIMEOUT_MS });
}

function git(args: readonly string[], cwd: string, options: GitOptions = {}): Promise<GitRun> {
  const pinned = ["-c", "color.ui=never", "-c", "core.quotePath=false", "-c", "diff.mnemonicPrefix=false", "-c", "diff.noprefix=false"];
  return runGit([...pinned, ...args], { cwd, input: options.input, env: options.env, timeoutMs: options.timeoutMs ?? TIMEOUT_MS });
}

const chains = new Map<string, Promise<unknown>>();

/**
 * This process's git work on one repository, one job at a time, so two copies being made,
 * applied or removed together don't trip over git's index lock. A failed job doesn't hold up
 * the next one. Git run by anything else (your shell, the agent) can still take the lock.
 */
export function withRepoLock<T>(repo: string, job: () => Promise<T>): Promise<T> {
  const key = path.resolve(repo);
  const run = (chains.get(key) ?? Promise.resolve()).then(job, job);
  const settled = run.then(
    () => undefined,
    () => undefined,
  );
  chains.set(key, settled);
  void settled.then(() => {
    if (chains.get(key) === settled) chains.delete(key);
  });
  return run;
}

function failure(what: string, run: GitRun): Error {
  const detail = run.stderr.trim().split("\n").filter(Boolean).slice(-3).join(" ");
  return new Error(detail ? `${what}: ${detail}` : what);
}

/** Which task a copy belongs to, so only that task's own worktree is ever staged or removed. */
export interface CopyOwner {
  dataRoot: string;
  taskId: string;
}

/** The only folder a task's copy may be: `<dataRoot>/worktrees/<taskId>`. */
export function expectedCopyPath(dataRoot: string, taskId: string): string | null {
  if (!isSafeId(taskId)) return null;
  const root = path.join(path.resolve(dataRoot), "worktrees");
  const expected = path.join(root, taskId);
  return path.dirname(expected) === root && isPathInside(root, expected) ? expected : null;
}

/**
 * Whether `copyPath` is this task's own worktree. Task files are YAML anyone can edit, so the path
 * in one is never trusted on its own: it has to be the expected folder by name, and once symlinks
 * are followed it still has to be. `real` is the folder on disk, or null when it is already gone
 * (enough to tidy the branch, never to delete anything).
 */
export function ownedCopyPath(owner: CopyOwner, copyPath: string): { real: string | null } | null {
  const expected = expectedCopyPath(owner.dataRoot, owner.taskId);
  if (!expected || path.resolve(copyPath) !== expected) return null;
  const realExpected = realTail(expected);
  if (!realExpected) return null;
  try {
    fs.lstatSync(expected);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { real: null } : null;
  }
  try {
    const real = fs.realpathSync(expected);
    return real === realExpected ? { real } : null;
  } catch {
    return null;
  }
}

/** `target` with its deepest existing folder resolved through symlinks and the rest joined back on. */
function realTail(target: string): string | null {
  let existing = path.dirname(target);
  const tail = [path.basename(target)];
  for (;;) {
    try {
      return path.join(fs.realpathSync(existing), ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
      const parent = path.dirname(existing);
      if (parent === existing) return null;
      tail.unshift(path.basename(existing));
      existing = parent;
    }
  }
}

/** The branch a task's copy lives on. */
export function copyBranch(taskId: string): string {
  return `vibeforge/${taskId}`;
}

/** Quick check for a worktree on or above a folder, including linked worktrees and submodules.
 * An empty .git directory alone is not a checkout. Git still resolves the root before use. */
export function gitMarkerRoot(folder: string): string | null {
  if (!folder) return null;
  let dir = path.resolve(folder);
  for (;;) {
    const marker = path.join(dir, ".git");
    if (fs.existsSync(marker)) {
      const pointer = isDirectory(marker) ? null : readPlainFile(marker, 8192)?.trimEnd();
      const gitDir = pointer?.startsWith("gitdir: ") ? path.resolve(dir, pointer.slice(8)) : marker;
      const common = readPlainFile(path.join(gitDir, "commondir"), 8192)?.trimEnd();
      const shared = common ? path.resolve(gitDir, common) : gitDir;
      if (fs.existsSync(path.join(gitDir, "HEAD")) && isDirectory(path.join(shared, "objects")) && isDirectory(path.join(shared, "refs"))) return dir;
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function insideGitRepo(folder: string): boolean {
  return gitMarkerRoot(folder) !== null;
}

/** The repository's top folder, or null when `folder` isn't inside one. */
export async function repoRoot(folder: string): Promise<string | null> {
  const run = await git(["rev-parse", "--show-toplevel"], folder);
  return run.code === 0 && run.stdout.trim() ? path.resolve(run.stdout.trim()) : null;
}

/**
 * Make a new copy of the repository `folder` belongs to, at `target`, on a fresh branch from its
 * current commit. Committed work only: edits not yet committed in the workspace stay there.
 * `previous` is the task's last copy, when its folder has gone: its branch, commits and all, is
 * picked back up rather than started again.
 */
export async function createCopy(folder: string, target: string, branch: string, previous: WorkingCopy | null = null): Promise<WorkingCopy> {
  const repo = await repoRoot(folder);
  if (!repo) throw new Error("A separate copy needs the workspace to be a git repository.");
  return withRepoLock(repo, () => makeCopy(repo, target, branch, previous));
}

/**
 * Make a new copy of the workspace repository and apply the workspace's copy setup
 * (git-ignored files matching workspace patterns + `.worktreeinclude`, and cloned folders).
 * Shared across tasks, Viby starts, and routines. `record` is called with the copy as soon as
 * git has made it, before anything is brought in, and again once it holds what was brought in:
 * a copy is always kept somewhere it can be discarded from. Bringing things in is best effort;
 * what couldn't be is in `warnings`.
 */
export async function prepareCopy(opts: {
  folder: string;
  target: string;
  branch: string;
  previous?: WorkingCopy | null;
  copySetup?: WorkspaceCopySetup | null;
  protectedPaths?: readonly string[];
  record?: (copy: WorkingCopy) => void;
}): Promise<{ copy: WorkingCopy; setupCommand: string | null; warnings: string[] }> {
  const made = await createCopy(opts.folder, opts.target, opts.branch, opts.previous ?? null);
  opts.record?.(made);
  const { seeded, warnings } = await seedCopy({
    repo: made.repo,
    folder: opts.folder,
    copyPath: made.path,
    copySetup: opts.copySetup,
    protectedPaths: opts.protectedPaths,
  });
  const copy: WorkingCopy = seeded.length ? { ...made, seeded } : made;
  if (seeded.length) opts.record?.(copy);
  const setupCommand = opts.copySetup?.setupCommand?.trim() || null;
  return { copy, setupCommand, warnings };
}

async function makeCopy(repo: string, target: string, branch: string, previous: WorkingCopy | null): Promise<WorkingCopy> {
  const head = await git(["rev-parse", "--verify", "-q", "HEAD"], repo);
  const base = head.stdout.trim();
  if (head.code !== 0 || !base) throw new Error("A separate copy needs at least one commit in the workspace.");
  // Trash locks nothing can undo any more: their app has gone, or this copy is taking their folder.
  await unlockOurs(repo, (entry) => samePlace(entry.path, target) || !lockerAlive(entry.locked ?? ""));
  // A copy deleted by hand leaves its entry behind, and git refuses to reuse its name. Only
  // VibeForge's own copies are forgotten, never the person's worktrees elsewhere.
  await forgetMissing(repo, (folder) => isInsideReal(path.dirname(target), folder));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tip = (await git(["rev-parse", "--verify", "-q", `refs/heads/${branch}^{commit}`], repo)).stdout.trim();
  const inUse = (await registered(repo)).some((entry) => entry.branch === `refs/heads/${branch}`);
  if (tip && !inUse) {
    const resume = previous && previous.branch === branch && path.resolve(previous.repo) === repo && isCommitId(previous.base) && (await isAncestor(repo, previous.base, tip));
    if (resume) {
      // Deliberately keep core.hooksPath=/dev/null from runGit: creating a copy must not run post-checkout in untrusted repos.
      const added = await git(["worktree", "add", "-q", target, branch], repo);
      if (added.code !== 0) throw failure("Could not make the copy", added);
      return { path: path.resolve(target), branch, base: previous.base, repo };
    }
    // `-B` would reset the branch; commits on it that HEAD doesn't have stay reachable under another name.
    if (!(await isAncestor(repo, tip, base))) {
      const renamed = await git(["branch", "-m", branch, await savedName(repo, branch)], repo);
      if (renamed.code !== 0) throw failure("Could not make the copy", renamed);
    }
  }
  // Deliberately keep core.hooksPath=/dev/null from runGit: creating a copy must not run post-checkout in untrusted repos.
  const added = await git(["worktree", "add", "-q", "-B", branch, target, base], repo);
  if (added.code !== 0) throw failure("Could not make the copy", added);
  return { path: path.resolve(target), branch, base, repo };
}

async function isAncestor(repo: string, older: string, newer: string): Promise<boolean> {
  return (await git(["merge-base", "--is-ancestor", older, newer], repo)).code === 0;
}

/** A free `<branch>-saved-<date>` name for an old copy branch that is being set aside. */
async function savedName(repo: string, branch: string): Promise<string> {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-");
  for (let count = 1; ; count += 1) {
    const name = `${branch}-saved-${stamp}${count > 1 ? `-${count}` : ""}`;
    if ((await git(["rev-parse", "--verify", "-q", `refs/heads/${name}`], repo)).code !== 0) return name;
  }
}

interface Registered {
  path: string;
  /** `refs/heads/…`, or null when detached. */
  branch: string | null;
  /** The lock's reason, "" for a lock without one, null when not locked. */
  locked: string | null;
  /** Its folder is gone: `git worktree prune` would forget it. */
  prunable: boolean;
}

/** The repository's worktrees, as git has them registered. */
async function registered(repo: string): Promise<Registered[]> {
  const run = await git(["worktree", "list", "--porcelain", "-z"], repo);
  if (run.code !== 0) return [];
  const found: Registered[] = [];
  for (const line of run.stdout.split("\0")) {
    if (line.startsWith("worktree ")) found.push({ path: line.slice("worktree ".length), branch: null, locked: null, prunable: false });
    const entry = found[found.length - 1];
    if (!entry) continue;
    if (line.startsWith("branch ")) entry.branch = line.slice("branch ".length);
    else if (line === "locked" || line.startsWith("locked ")) entry.locked = line.slice("locked ".length);
    else if (line === "prunable" || line.startsWith("prunable ")) entry.prunable = true;
  }
  return found;
}

/**
 * Forget the worktrees git still lists whose folders are gone, but only those `which` picks and
 * nobody locked. `git worktree prune` forgets every one, the person's own worktree on a drive that
 * isn't mounted right now included, with its index, HEAD and reflog, and that can't be undone.
 */
export async function forgetMissing(repo: string, which: (folder: string) => boolean): Promise<void> {
  for (const entry of await registered(repo)) {
    if (!entry.prunable || entry.locked !== null || !which(entry.path)) continue;
    await git(["worktree", "remove", "--force", entry.path], repo);
  }
}

/** Whether `folder` is `root` or inside it, as given or once symlinks are followed. */
export function isInsideReal(root: string, folder: string): boolean {
  if (isPathInside(root, folder)) return true;
  const [realRoot, real] = [realTail(path.resolve(root)), realTail(path.resolve(folder))];
  return realRoot !== null && real !== null && isPathInside(realRoot, real);
}

function samePlace(a: string, b: string): boolean {
  if (path.resolve(a) === path.resolve(b)) return true;
  const real = realTail(path.resolve(a));
  return real !== null && real === realTail(path.resolve(b));
}

/**
 * What builds, installs and the CLIs' own settings make in a folder: never the agent's work, so
 * never a reason to keep a copy around.
 */
const MADE_FOLDERS = MADE_COPY_FOLDERS;
const MADE_FILES = /(?:\.log|\.pyc|\.tsbuildinfo|(?:^|\/)\.DS_Store)$/;

function isMadeEntry(entry: string): boolean {
  return entry.replace(/\/$/, "").split("/").some((part) => MADE_FOLDERS.has(part)) || MADE_FILES.test(entry);
}

/**
 * Files the agent left in its copy that git ignores (notes, a `config.local`), leaving out what
 * builds, installs and the CLIs make. What copy setup brought in (`copy.seeded`, a `.env`) counts
 * only once it differs from the workspace's own: an edit made there is named, so the copy stays
 * with it instead of going unnoticed.
 */
export async function leftInCopy(copy: WorkingCopy): Promise<string[]> {
  const found = await leftIgnored(copy);
  const edited = await editedSeeds(copy);
  return unique([...found, ...edited]).slice(0, 200);
}

async function leftIgnored(copy: WorkingCopy): Promise<string[]> {
  const run = await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory", "--no-empty-directory"], copy.path);
  if (run.code !== 0) return [];
  const seededFiles = new Set<string>();
  const seededDirs: string[] = [];
  for (const item of copy.seeded ?? []) {
    const clean = item.split(path.sep).join("/").replace(/^\/+/, "");
    if (!clean) continue;
    if (clean.endsWith("/")) seededDirs.push(clean);
    else seededFiles.add(clean);
  }
  const inSeededDir = (entry: string) => seededDirs.some((dir) => entry === dir || entry.startsWith(dir));
  const out: string[] = [];
  for (const rawEntry of run.stdout.split("\0")) {
    if (!rawEntry) continue;
    const entry = rawEntry.split(path.sep).join("/");
    if (isMadeEntry(entry) || inSeededDir(entry)) continue;
    if (!entry.endsWith("/")) {
      if (!seededFiles.has(entry)) out.push(entry);
      continue;
    }
    const hasSeededChild = [...seededFiles].some((file) => file.startsWith(entry));
    if (!hasSeededChild) {
      out.push(entry);
      continue;
    }
    const expanded = await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", entry.slice(0, -1)], copy.path);
    if (expanded.code !== 0) {
      out.push(entry);
      continue;
    }
    for (const rawChild of expanded.stdout.split("\0")) {
      if (!rawChild) continue;
      const child = rawChild.split(path.sep).join("/");
      if (isMadeEntry(child) || inSeededDir(child) || seededFiles.has(child)) continue;
      out.push(child);
      if (out.length >= 200) break;
    }
    if (out.length >= 200) break;
  }
  return out.slice(0, 200);
}

/** Past this many entries a cloned folder isn't compared file by file: it is named whole, so the copy stays. */
const SEED_WALK_MAX = 20_000;

/**
 * What copy setup brought in that the agent changed: a seeded file whose bytes differ from the
 * workspace's, or the changed and new files in a cloned folder (`dir/`) other than build and
 * package folders, which are never the agent's work. One the agent deleted holds nothing to keep.
 */
async function editedSeeds(copy: WorkingCopy): Promise<string[]> {
  const edited: string[] = [];
  for (const item of copy.seeded ?? []) {
    const clean = item.split(path.sep).join("/").replace(/^\/+/, "");
    const rel = clean.replace(/\/+$/, "");
    if (!rel || !validName(rel)) continue;
    const inCopy = path.join(copy.path, ...rel.split("/"));
    const inWorkspace = path.join(copy.repo, ...rel.split("/"));
    if (!isPathInside(copy.path, inCopy) || !isPathInside(copy.repo, inWorkspace)) continue;
    if (!clean.endsWith("/")) {
      if (!(await sameSeed(inCopy, inWorkspace))) edited.push(rel);
      continue;
    }
    if (isMadeEntry(clean)) continue;
    edited.push(...(await editedInFolder(inCopy, inWorkspace, rel)));
    if (edited.length >= 200) break;
  }
  return edited;
}

/** The changed and new files under a cloned folder, or the folder itself when it is too big to look through. */
async function editedInFolder(copyDir: string, workspaceDir: string, rel: string): Promise<string[]> {
  const edited: string[] = [];
  let seen = 0;
  const walk = async (sub: string): Promise<boolean> => {
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(path.join(copyDir, sub), { withFileTypes: true });
    } catch {
      return true;
    }
    for (const entry of names) {
      seen += 1;
      if (seen > SEED_WALK_MAX) return false;
      const child = sub ? `${sub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (MADE_FOLDERS.has(entry.name)) continue;
        if (!(await walk(child))) return false;
      } else if (!(await sameSeed(path.join(copyDir, child), path.join(workspaceDir, child)))) {
        edited.push(`${rel}/${child}`);
        if (edited.length >= 200) return true;
      }
    }
    return true;
  };
  return (await walk("")) ? edited : [`${rel}/`];
}

/**
 * Whether a seeded file in the copy still holds what the workspace has (gone from the copy counts
 * as the same: nothing there to keep). Links are compared by where they point and never followed.
 */
async function sameSeed(inCopy: string, inWorkspace: string): Promise<boolean> {
  const mine = lstat(inCopy);
  if (!mine) return true;
  const theirs = lstat(inWorkspace);
  if (!theirs) return false;
  try {
    if (mine.isSymbolicLink() || theirs.isSymbolicLink()) {
      return mine.isSymbolicLink() && theirs.isSymbolicLink() && fs.readlinkSync(inCopy) === fs.readlinkSync(inWorkspace);
    }
    if (mine.isFile() !== theirs.isFile()) return false;
    // Neither a file nor a link (a socket, say): nothing the agent wrote.
    if (!mine.isFile()) return true;
    if (mine.size !== theirs.size) return false;
    // `cp -a` keeps times: the same size and time is the same file.
    if (mine.mtimeMs === theirs.mtimeMs) return true;
    return await sameBytes(inCopy, inWorkspace);
  } catch {
    return false;
  }
}

async function sameBytes(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([fs.promises.open(a, "r"), fs.promises.open(b, "r")]);
  try {
    const one = Buffer.alloc(64 * 1024);
    const two = Buffer.alloc(64 * 1024);
    for (;;) {
      const [x, y] = await Promise.all([left.read(one, 0, one.length, null), right.read(two, 0, two.length, null)]);
      if (x.bytesRead !== y.bytesRead || !one.subarray(0, x.bytesRead).equals(two.subarray(0, y.bytesRead))) return false;
      if (!x.bytesRead) return true;
    }
  } finally {
    await Promise.all([left.close(), right.close()]);
  }
}

/** A commit id, never something git could read as an option. */
export function isCommitId(value: string): boolean {
  return /^[0-9a-f]{7,64}$/.test(value);
}

/** How a copy waiting in the trash is locked, with the process that can still undo it. */
const TRASH_LOCK = "VibeForge: in the trash until its Undo has passed";

function lockerAlive(reason: string): boolean {
  const pid = Number(/\(process (\d+)\)$/.exec(reason)?.[1] ?? Number.NaN);
  if (!Number.isInteger(pid) || pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Lift VibeForge's own trash locks on the worktrees `which` picks. Anyone else's lock stays. */
async function unlockOurs(repo: string, which: (entry: Registered) => boolean): Promise<void> {
  for (const entry of await registered(repo)) {
    if (entry.locked?.startsWith(TRASH_LOCK) && which(entry)) await git(["worktree", "unlock", entry.path], repo);
  }
}

/**
 * Lock a task's copy before its folder moves to the trash, so a `git worktree prune` while Undo is
 * on screen (another task's Execute runs one) doesn't forget it. True when it was locked.
 */
export async function lockCopy(copy: WorkingCopy, owner: CopyOwner): Promise<boolean> {
  const real = ownedCopyPath(owner, copy.path)?.real;
  if (!real) return false;
  return withRepoLock(copy.repo, async () => (await git(["worktree", "lock", "--reason", `${TRASH_LOCK} (process ${process.pid})`, real], copy.repo)).code === 0);
}

/** Lift the trash lock once Undo has put the copy's folder back. */
export async function unlockCopy(copy: WorkingCopy, owner: CopyOwner): Promise<void> {
  const expected = expectedCopyPath(owner.dataRoot, owner.taskId);
  if (!expected) return;
  await withRepoLock(copy.repo, () => unlockOurs(copy.repo, (entry) => samePlace(entry.path, expected)));
}

/** Where `folder` (inside the repository) sits inside the copy. */
export function folderInCopy(copy: WorkingCopy, folder: string): string {
  const inside = path.relative(copy.repo, path.resolve(folder));
  if (!inside || inside.startsWith("..") || path.isAbsolute(inside)) return copy.path;
  return path.join(copy.path, inside);
}

/**
 * Everything the copy changed since it was made, commits and uncommitted edits alike, new and
 * binary files included, as one patch against the base commit.
 */
export async function copyPatch(copy: WorkingCopy, owner: CopyOwner): Promise<string> {
  return (await stageCopy(copy, owner)).patch;
}

/** One file in a copy's review: the same list, renames paired the same way, that Apply works from. */
export interface ReviewFile {
  path: string;
  /** The name it had before, for a rename. */
  oldPath: string | null;
  /** Brought into the workspace by an earlier Apply, and not changed in the copy since. */
  applied: boolean;
}

export interface CopyReview {
  patch: string;
  files: ReviewFile[];
}

/**
 * The copy's patch with its list of files, each marked when an earlier Apply already brought it in
 * and the workspace still has it: one cleaned away since (a checkout, a stash) starts ticked again.
 */
export async function copyReview(copy: WorkingCopy, owner: CopyOwner): Promise<CopyReview> {
  const { patch, tree } = await stageCopy(copy, owner);
  const what = "Could not read the copy's changes";
  const entries = await copyEntries(copy.repo, copy.base, tree, what);
  const prior = appliedMap(copy.applied);
  const stands = entries.some((entry) => isApplied(entry, prior)) ? await withRepoLock(copy.repo, () => withScratch((scratch) => standings(copy, tree, entries, prior, scratch, what))) : null;
  return { patch, files: entries.map((entry) => ({ path: entry.name, oldPath: entry.from, applied: Boolean(stands?.of.has(entry)) && stands?.of.get(entry) !== "missing" })) };
}

async function withScratch<T>(job: (scratch: string) => Promise<T>): Promise<T> {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-apply-"));
  try {
    return await job(scratch);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Stage the copy into a throwaway index: the tree Apply merges, and the patch read from it. */
function stageCopy(copy: WorkingCopy, owner: CopyOwner): Promise<{ patch: string; tree: string }> {
  // `git add -A` in a folder that isn't the task's copy would stage someone's real work.
  if (!ownedCopyPath(owner, copy.path)?.real) return Promise.reject(new Error("This task's copy is not in VibeForge's worktrees folder, so it was left alone."));
  // The record is a file anyone can edit: a base git could take for an option (`--output=<file>`) never reaches it.
  if (!isCommitId(copy.base)) return Promise.reject(new Error("Could not read the copy's changes: the commit it started from is not a commit id."));
  return withRepoLock(copy.repo, async () => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-patch-"));
    const tempIndex = path.join(scratch, "index");
    try {
      // Stage into a throwaway index copied from the worktree's index so we never touch the live
      // copy's staging area or contend on index.lock while its CLI is running.
      try {
        const realIndex = path.resolve(copy.path, (await git(["rev-parse", "--git-path", "index"], copy.path)).stdout.trim());
        fs.copyFileSync(realIndex, tempIndex);
        const { atime, mtime } = fs.statSync(realIndex);
        fs.utimesSync(tempIndex, atime, mtime);
      } catch {
        const readTree = await git(["read-tree", "HEAD"], copy.path, { env: { GIT_INDEX_FILE: tempIndex } });
        if (readTree.code !== 0) throw failure("Could not read the copy's changes", readTree);
      }
      const env = { GIT_INDEX_FILE: tempIndex };
      const staged = await git(["add", "-A"], copy.path, { env });
      if (staged.code !== 0) throw stagingFailure(staged);
      // What copy setup brought in (a .env) is never part of the copy's changes, even if the agent
      // changed .gitignore there so git no longer ignores it.
      const seeded = (copy.seeded ?? []).map((item) => item.replace(/\/+$/, "")).filter(Boolean);
      if (seeded.length) {
        const unstaged = await git(["rm", "-r", "--cached", "--ignore-unmatch", "--quiet", "--", ...seeded], copy.path, { env });
        if (unstaged.code !== 0) throw stagingFailure(unstaged);
      }
      // The staged tree is what Apply merges: the patch below is text, and text in some other
      // encoding (Latin-1, Shift-JIS) wouldn't survive being read as UTF-8 and written back.
      const tree = await git(["write-tree"], copy.path, { env });
      if (tree.code !== 0) throw failure("Could not read the copy's changes", tree);
      const treeId = tree.stdout.trim();
      // diff-tree, as Apply's own list is: plumbing pairs renames with -M whatever diff.renames
      // says in the person's git config, so the review shows the same files Apply picks from.
      const diff = await git(["diff-tree", "-r", "-p", "--binary", "-M", "--no-color", "--no-ext-diff", "--no-textconv", "--end-of-options", copy.base, treeId], copy.path);
      if (diff.code !== 0) throw failure("Could not read the copy's changes", diff);
      stagedTrees.set(path.resolve(copy.path), { patch: diff.stdout, tree: treeId });
      return { patch: diff.stdout, tree: treeId };
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
}

/** A change between the copy's base and its tree: one file, or a rename's two sides. */
interface CopyEntry {
  /** The file's name now (a rename's new name). */
  name: string;
  /** A rename's old name. */
  from: string | null;
  /** Every name the change writes or removes in the workspace. */
  paths: string[];
  /** The file's content id in the copy, or "-" when the copy deleted it. */
  id: string;
}

/** What the copy changed, with renames paired by git's own detection (-M), as Apply and the review both use. */
async function copyEntries(repo: string, base: string, tree: string, what: string): Promise<CopyEntry[]> {
  const run = await git(["diff-tree", "-r", "-z", "-M", "--end-of-options", base, tree], repo);
  if (run.code !== 0) throw failure(what, run);
  const parts = run.stdout.split("\0");
  const entries: CopyEntry[] = [];
  for (let at = 0; at + 1 < parts.length; ) {
    const head = /^:\d{6} \d{6} [0-9a-f]+ ([0-9a-f]+) ([A-Z])/.exec(parts[at]);
    if (!head) break;
    const id = ZERO_OID.test(head[1]) ? GONE : head[1];
    if ((head[2] === "R" || head[2] === "C") && at + 2 < parts.length) {
      const [from, to] = [parts[at + 1], parts[at + 2]];
      entries.push(head[2] === "R" ? { name: to, from, paths: [from, to], id } : { name: to, from: null, paths: [to], id });
      at += 3;
    } else {
      entries.push({ name: parts[at + 1], from: null, paths: [parts[at + 1]], id });
      at += 2;
    }
  }
  return entries;
}

/** How a copy remembers a path it no longer has, in its record of what was applied. */
const GONE = "-";

/** A file an earlier Apply brought in, with its content id in the copy at the time ("-" for gone). */
export interface AppliedFile {
  path: string;
  id: string;
  /**
   * What that Apply left at this name in the workspace, and what the workspace's last commit had
   * there then ("-" for nothing). A file back at its committed version, with nothing committed to
   * it since, was cleaned away (a checkout, a stash) and isn't in the workspace any more. Records
   * written before 3.25 have neither.
   */
  wrote?: string;
  committed?: string;
}

const CONTENT_ID = /^(?:[0-9a-f]{7,64}|-)$/;

/** A saved record of applied files, read from a file anyone can edit: anything else is dropped. */
export function appliedFiles(value: unknown): AppliedFile[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const file = item as Partial<AppliedFile> | null;
    if (!file || typeof file.path !== "string" || !file.path || typeof file.id !== "string" || !CONTENT_ID.test(file.id)) return [];
    const then = typeof file.wrote === "string" && CONTENT_ID.test(file.wrote) && typeof file.committed === "string" && CONTENT_ID.test(file.committed);
    return [{ path: file.path, id: file.id, ...(then ? { wrote: file.wrote, committed: file.committed } : {}) }];
  });
}

function appliedMap(applied: readonly AppliedFile[] | undefined): Map<string, AppliedFile> {
  return new Map((applied ?? []).map((file) => [file.path, file]));
}

/** What each of a change's names holds in the copy now: a rename's old name is gone. */
function entryIds(entry: CopyEntry): AppliedFile[] {
  return entry.paths.map((name) => ({ path: name, id: name === entry.from ? GONE : entry.id }));
}

/** Applied before, and the copy hasn't changed it since. Whether the workspace still has it is `standings`. */
function isApplied(entry: CopyEntry, prior: Map<string, AppliedFile>): boolean {
  return entryIds(entry).every((file) => prior.get(file.path)?.id === file.id);
}

/**
 * The tree each copy's last patch was read from, by the copy's folder. Apply takes the copy's
 * side from it, byte for byte, when it is handed that same patch.
 */
const stagedTrees = new Map<string, { patch: string; tree: string }>();

export function hasStagedTree(copyPath: string): boolean {
  return stagedTrees.has(path.resolve(copyPath));
}

/**
 * Why `git add -A` in a copy failed, in words. A git repository inside the copy that has no
 * commit yet (`git init` with nothing committed) is the usual cause, and git's own words
 * ("does not have a commit checked out") don't say what to do.
 */
function stagingFailure(run: GitRun): Error {
  const nested = /'([^']+)' does not have a commit checked out/.exec(run.stderr)?.[1];
  if (nested) {
    const folder = nested.replace(/\/$/, "");
    return new Error(`Could not read the copy's changes: ${folder} in the copy is a git repository of its own with nothing committed yet. Commit in it, or remove its .git folder, and try again.`);
  }
  return failure("Could not read the copy's changes", run);
}

/**
 * Apply a copy's changes to the workspace as uncommitted edits. Each file is merged three ways, as
 * `git merge` would: the copy's version, the workspace's as it is on disk now (edits not yet
 * committed included), and the commit the copy started from. Changes to different lines both go
 * in; the same lines changed on both sides are left with conflict markers to resolve. Git's own
 * index is never touched, and nothing is committed. Throws when the changes can't go in at all.
 */
export async function applyToWorkspace(copy: WorkingCopy, patch: string, options: ApplyOptions = {}): Promise<ApplyResult> {
  return (await applyCopyFiles(copy, patch, options)).result;
}

export interface ApplyOptions {
  /**
   * Files left unticked in the review, never touched: a rename goes in only with both its names
   * ticked, and Apply refuses when just one is. Without it, files an earlier Apply brought in
   * (unchanged since) are left out and everything else goes in.
   */
  skip?: readonly string[];
  /** Only work out what would go in and what would stay; nothing is written. */
  dryRun?: boolean;
  /** Throws, with nothing written, when something would be left to sort out: nobody is there to do it. */
  clean?: boolean;
  /** Strict Offline: the remote isn't asked whether the copy's commits were merged there. */
  offline?: boolean;
}

/**
 * applyToWorkspace, and the copy's record of what is now in the workspace (see WorkingCopy.applied),
 * for a copy that stays after this Apply.
 */
export function applyCopyFiles(copy: WorkingCopy, patch: string, options: ApplyOptions = {}): Promise<{ result: ApplyResult; applied: AppliedFile[] }> {
  return withRepoLock(copy.repo, async () => {
    const key = path.resolve(copy.path);
    const staged = stagedTrees.get(key);
    try {
      return await applyPatch(copy, patch, staged?.patch === patch ? staged.tree : null, options);
    } finally {
      if (!options.dryRun && stagedTrees.get(key) === staged) stagedTrees.delete(key);
    }
  });
}

/** The changes Apply leaves out: the unticked ones, else those already in the workspace. A half-ticked rename is refused. */
function leftOut(entries: CopyEntry[], skip: readonly string[] | undefined, isIn: (entry: CopyEntry) => boolean): Set<CopyEntry> {
  if (!skip) return new Set(entries.filter(isIn));
  const names = new Set(skip);
  const out = new Set<CopyEntry>();
  for (const entry of entries) {
    const unticked = entry.paths.filter((name) => names.has(name)).length;
    if (!unticked) continue;
    if (unticked < entry.paths.length) throw new Error(`${entry.from} was renamed to ${entry.name} in the copy. Tick or untick both together, then Apply again.`);
    out.add(entry);
  }
  return out;
}

const ZERO_OID = /^0+$/;

/** The merge is done on throwaway indexes and commits; this names who made those commits. */
const MERGE_AUTHOR = {
  GIT_AUTHOR_NAME: "VibeForge",
  GIT_AUTHOR_EMAIL: "vibeforge@localhost",
  GIT_COMMITTER_NAME: "VibeForge",
  GIT_COMMITTER_EMAIL: "vibeforge@localhost",
};

/** The content id each of `names` has in a tree or commit ("-" where it has nothing by that name, or isn't there to read). */
async function idsIn(repo: string, tree: string, names: readonly string[]): Promise<Map<string, string>> {
  const ids = new Map(names.map((name) => [name, GONE]));
  for (let at = 0; at < names.length; at += 400) {
    const run = await git(["--literal-pathspecs", "ls-tree", "-r", "-z", tree, "--", ...names.slice(at, at + 400)], repo);
    if (run.code !== 0) break;
    for (const line of run.stdout.split("\0")) {
      const entry = /^\d{6} \w+ ([0-9a-f]+)\t(.+)$/s.exec(line);
      if (entry && ids.has(entry[2])) ids.set(entry[2], entry[1]);
    }
  }
  return ids;
}

/** The line Apply opens a conflict with (see `relabel`). */
const MARKER_START = /^<{7,} workspace\r?$/gm;
/** Past this a file isn't searched for markers: Apply merges text line by line, and text isn't this big. */
const MARKER_SCAN_MAX = 16 * 1024 * 1024;

function markerCount(data: Buffer): number {
  return data.length > MARKER_SCAN_MAX ? 0 : (data.toString("latin1").match(MARKER_START)?.length ?? 0);
}

/**
 * Whether a workspace file still holds conflict markers an Apply wrote: more "<<<<<<< workspace"
 * lines than its committed version has, so a file that has such lines for a reason (a fixture, a
 * page about conflicts) isn't taken for one.
 */
async function hasOpenMarkers(repo: string, name: string, committed: string): Promise<boolean> {
  const at = placeIn(repo, name);
  if (!at || !lstat(at)?.isFile()) return false;
  let count = 0;
  try {
    count = markerCount(fs.readFileSync(at));
  } catch {
    return false;
  }
  if (!count) return false;
  if (committed === GONE) return true;
  const before = await gitBytes(["cat-file", "blob", committed], repo);
  return before.code !== 0 || count > markerCount(before.stdout);
}

/**
 * Where the workspace stands on a change an earlier Apply brought in: still `in` (as written,
 * edited since, or committed), `missing` (cleaned away since, so it is to apply again), or
 * `unresolved` (the conflict markers that Apply wrote are still in the file).
 */
type Standing = "in" | "missing" | "unresolved";

interface Standings {
  /** The workspace as it is on disk, as a tree. */
  ours: string;
  /** The throwaway index `ours` was written from, still up to date with the disk as it was then. */
  index: string;
  /** Each name's content id on disk now, and in the workspace's last commit. */
  now: Map<string, string>;
  committed: Map<string, string>;
  /** The names that still hold an Apply's conflict markers. */
  open: Set<string>;
  /** For each change the copy's record has as applied. */
  of: Map<CopyEntry, Standing>;
  /** The merge of the copy's tree into the workspace's, made once when first asked for. */
  merge: () => Promise<Merge>;
}

interface Merge {
  result: string;
  /** Per conflicted path, the workspace's (stage 2) and the copy's (stage 3) version. */
  stages: Map<string, { ours?: string; theirs?: string }>;
  changes: TreeChange[];
  labels: Labels;
  theirsCommit: string;
}

/** Look at the workspace as it is now: what each of the copy's files holds there, and whether what an earlier Apply brought in is still in. */
async function standings(copy: WorkingCopy, theirs: string, entries: CopyEntry[], prior: Map<string, AppliedFile>, scratch: string, what: string): Promise<Standings> {
  const repo = copy.repo;
  const step = async (args: string[], index?: string) => {
    const run = await git(args, repo, { env: { ...MERGE_AUTHOR, ...(index ? { GIT_INDEX_FILE: index } : {}) } });
    if (run.code !== 0) throw failure(what, run);
    return run.stdout;
  };
  const names = unique(entries.flatMap((entry) => entry.paths));
  // The workspace's side: git's index copied, then brought up to what is on disk now.
  const oursIndex = path.join(scratch, "ours");
  try {
    const index = path.resolve(repo, (await step(["rev-parse", "--git-path", "index"])).trim());
    fs.copyFileSync(index, oursIndex);
    // Its time too: git re-reads a file edited in the second the index was written only when the
    // index's own time says so, and a fresh copy's time would hide that edit.
    const { atime, mtime } = fs.statSync(index);
    fs.utimesSync(oursIndex, atime, mtime);
  } catch {
    await step(["read-tree", "HEAD"], oursIndex);
  }
  await step(["add", "-u"], oursIndex);
  // Untracked files where the copy has changes are part of it too, ignored ones included.
  const touched = (await step(["diff-tree", "-r", "-z", "--no-renames", "--name-only", copy.base, theirs])).split("\0").filter(Boolean);
  const untracked = unique([...touched, ...names]).filter((name) => {
    const at = placeIn(repo, name);
    const stat = at ? lstat(at) : null;
    return Boolean(stat && (stat.isFile() || stat.isSymbolicLink()));
  });
  if (untracked.length) {
    await git(["--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], repo, { input: `${untracked.join("\0")}\0`, env: { GIT_INDEX_FILE: oursIndex } });
  }
  const ours = (await step(["write-tree"], oursIndex)).trim();
  const [now, committed] = await Promise.all([idsIn(repo, ours, names), idsIn(repo, "HEAD", names)]);
  // Only a file with uncommitted content can hold markers its committed version doesn't.
  const open = new Set<string>();
  for (const name of names) {
    if (now.get(name) !== committed.get(name) && (await hasOpenMarkers(repo, name, committed.get(name) ?? GONE))) open.add(name);
  }

  let merged: Promise<Merge> | null = null;
  const merge = () => {
    merged ??= mergeTrees(copy, ours, theirs, what);
    return merged;
  };

  const of = new Map<CopyEntry, Standing>();
  for (const entry of entries) {
    if (!isApplied(entry, prior)) continue;
    let standing: Standing = entry.paths.some((name) => open.has(name)) ? "unresolved" : "in";
    for (const name of standing === "in" ? entry.paths : []) {
      // Uncommitted content there is what Apply brought in, edited since or not.
      if (now.get(name) !== committed.get(name)) continue;
      const then = prior.get(name);
      if (then?.wrote !== undefined && then.committed !== undefined) {
        // Back at its committed version, and nothing was committed to it since Apply changed it.
        if (then.wrote !== then.committed && committed.get(name) === then.committed) standing = "missing";
        continue;
      }
      // A record from before 3.25 doesn't say: the change is in the last commit only if merging it again would change nothing.
      const { stages, changes, labels } = await merge();
      if (changes.some((change) => plainName(change.path, labels) === name) || [...stages.keys()].some((key) => plainName(key, labels) === name)) standing = "missing";
    }
    of.set(entry, standing);
  }
  return { ours, index: oursIndex, now, committed, open, of, merge };
}

/** A commit of `tree` on the copy's base, only so merge-tree can take it (older git wants commits, not trees); nothing points at it. */
async function commitOf(copy: WorkingCopy, tree: string, message: string, what: string): Promise<string> {
  const run = await git(["commit-tree", "--no-gpg-sign", "-p", copy.base, "-m", message, tree], copy.repo, { env: MERGE_AUTHOR });
  if (run.code !== 0) throw failure(what, run);
  return run.stdout.trim();
}

/** Merge the copy's side `theirs` into the workspace's `ours`, both measured from the copy's base, as `git merge` would. */
async function mergeTrees(copy: WorkingCopy, ours: string, theirs: string, what: string): Promise<Merge> {
  const repo = copy.repo;
  const theirsCommit = await commitOf(copy, theirs, copy.branch, what);
  const oursCommit = await commitOf(copy, ours, "workspace", what);
  const run = await git(["merge-tree", "--write-tree", "-z", oursCommit, theirsCommit], repo);
  if (run.code !== 0 && run.code !== 1) throw failure(what, run);
  const [result, ...info] = run.stdout.split("\0");
  const stages = new Map<string, { ours?: string; theirs?: string }>();
  for (const line of info) {
    const entry = /^\d{6} ([0-9a-f]+) ([123])\t(.+)$/s.exec(line);
    if (!entry) break;
    const sides = stages.get(entry[3]) ?? {};
    if (entry[2] === "2") sides.ours = entry[1];
    if (entry[2] === "3") sides.theirs = entry[1];
    stages.set(entry[3], sides);
  }
  const labels = { ours: oursCommit, theirs: theirsCommit, base: copy.base, branch: copy.branch };
  return { result, stages, changes: await treeChanges(repo, ours, result, what), labels, theirsCommit };
}

async function applyPatch(copy: WorkingCopy, patch: string, stagedTree: string | null, options: ApplyOptions): Promise<{ result: ApplyResult; applied: AppliedFile[] }> {
  const prior = appliedMap(copy.applied);
  if (!patch.trim()) return { result: { files: [], conflicts: [], kept: [] }, applied: [] };
  if (!isCommitId(copy.base)) throw new Error("The changes don't apply to the workspace");
  const repo = copy.repo;
  const what = "The changes don't apply to the workspace";
  return withScratch(async (scratch) => {
    const step = async (args: string[], index?: string, input?: string) => {
      const run = await git(args, repo, { input, env: { ...MERGE_AUTHOR, ...(index ? { GIT_INDEX_FILE: index } : {}) } });
      if (run.code !== 0) throw failure(what, run);
      return run.stdout;
    };
    // The copy's side: the tree its patch was read from (a worktree keeps its objects in the
    // repository's own store), else the patch on top of its base, in an index of its own.
    let theirs = stagedTree && isCommitId(stagedTree) && (await git(["cat-file", "-e", `${stagedTree}^{tree}`], repo)).code === 0 ? stagedTree : "";
    if (!theirs) {
      const theirsIndex = path.join(scratch, "theirs");
      await step(["read-tree", copy.base], theirsIndex);
      await step(["apply", "--cached", "--whitespace=nowarn", "-"], theirsIndex, patch);
      theirs = (await step(["write-tree"], theirsIndex)).trim();
    }
    const entries = await copyEntries(repo, copy.base, theirs, what);
    // The look at the upstream branch (and the fetch it may need, up to FETCH_TIMEOUT_MS) comes
    // before the workspace is read: a file saved during a slow fetch is then part of what is merged,
    // not overwritten with what was read before it.
    const upstream = options.dryRun ? null : await upstreamCheck(copy, theirs, options.offline === true || !mayFetch(entries, options.skip, prior), what);
    const stands = await standings(copy, theirs, entries, prior, scratch, what);
    const skipped = leftOut(entries, options.skip, (entry) => stands.of.get(entry) === "in");
    // A file that still holds an earlier Apply's conflict markers is never merged into again, and
    // one this copy left them in isn't finished with, ticked or not, until they are sorted out.
    const blocked = new Set(entries.filter((entry) => entry.paths.some((name) => stands.open.has(name)) && (!skipped.has(entry) || stands.of.get(entry) === "unresolved")));
    const chosen = entries.filter((entry) => !skipped.has(entry) && !blocked.has(entry));
    const already = [...skipped].filter((entry) => stands.of.get(entry) === "in").length;
    const stayed = [...skipped].filter((entry) => !blocked.has(entry)).length - already;
    const unresolved = [...blocked].map((entry) => entry.name);
    const files = chosen.map((entry) => entry.name);
    const counts = { ...(stayed ? { stayed } : {}), ...(already ? { already } : {}), ...(unresolved.length ? { unresolved } : {}) };
    // What the copy's record holds once `brought` are in the workspace, each with what was left at
    // its names (see AppliedFile). What was cleaned out of the workspace since is no longer in it.
    const record = (brought: CopyEntry[], wrote: (name: string, id: string) => { wrote: string; committed: string }): AppliedFile[] => {
      const next = new Map(prior);
      for (const [entry, standing] of stands.of) if (standing === "missing") for (const name of entry.paths) next.delete(name);
      for (const entry of brought) for (const file of entryIds(entry)) next.set(file.path, { ...file, ...wrote(file.path, file.id) });
      return [...next.values()];
    };
    if (options.clean) {
      const clash = unresolved.length ? unresolved : [...(await stands.merge()).stages.keys()];
      if (clash.length) throw new Error(`This copy conflicts with its workspace in ${clash.slice(0, 3).join(", ")}${clash.length > 3 ? "…" : ""}. Nothing was applied.`);
    }
    if (options.dryRun) return { result: { files, conflicts: unresolved, kept: [], ...counts }, applied: [] };
    if (!chosen.length) return { result: { files: [], conflicts: unresolved, kept: [], ...counts }, applied: record([], () => ({ wrote: GONE, committed: GONE })) };
    const partial = skipped.size > 0 || blocked.size > 0;
    // If the copy's commits are already merged on the workspace's branch or its upstream (a PR
    // merged on GitHub), fast-forward instead of pasting the same edits back as uncommitted files.
    // Never when something is left out: that would pull the unticked files in too.
    const pulled = !partial && upstream ? await fastForward(repo, upstream) : null;
    // Fast-forwarded, each file is what the branch's last commit has: nothing uncommitted to clean away.
    if (pulled) return { result: { files, conflicts: [], kept: [], pulled }, applied: record(chosen, (_name, id) => ({ wrote: id, committed: id })) };
    // Only the ticked changes are merged: the copy's side is its base with just those on top, merged
    // whole, so a change git carries to another name (a file the person renamed since) still goes in.
    const merge = partial ? await mergeTrees(copy, stands.ours, await chosenTree(copy, theirs, chosen, scratch, what), what) : await stands.merge();
    const done = await carryOut(copy, stands, merge, chosen, what);
    const keptSet = new Set(done.kept);
    const changedSet = new Set(done.changed);
    const left = (name: string) => ({ wrote: done.written.get(name) ?? stands.now.get(name) ?? GONE, committed: stands.committed.get(name) ?? GONE });
    return {
      result: {
        files,
        conflicts: unique([...done.marked, ...done.kept, ...done.changed, ...unresolved]),
        kept: done.kept,
        ...(done.changed.length ? { changed: done.changed } : {}),
        ...counts,
      },
      // A file kept as the workspace had it, or left because it changed meanwhile, didn't come in: it isn't recorded as applied.
      applied: record(
        done.recordable.filter((entry) => !entry.paths.some((name) => keptSet.has(name) || changedSet.has(name))),
        left,
      ),
    };
  });
}

/**
 * Whether Apply may ask the remote about the upstream branch: only when everything would go in, as
 * only then can it fast-forward. Files unticked, or some an earlier Apply brought in, mean it won't.
 */
function mayFetch(entries: CopyEntry[], skip: readonly string[] | undefined, prior: Map<string, AppliedFile>): boolean {
  const names = new Set(entries.flatMap((entry) => entry.paths));
  return !skip?.some((name) => names.has(name)) && !entries.some((entry) => isApplied(entry, prior));
}

/** The copy's base with only `chosen` of its changes on top: the copy's side of a partial Apply. */
async function chosenTree(copy: WorkingCopy, theirs: string, chosen: CopyEntry[], scratch: string, what: string): Promise<string> {
  const repo = copy.repo;
  const index = path.join(scratch, "chosen");
  const step = async (args: string[], input?: string) => {
    const run = await git(args, repo, { input, env: { GIT_INDEX_FILE: index } });
    if (run.code !== 0) throw failure(what, run);
    return run.stdout;
  };
  await step(["read-tree", copy.base]);
  const names = unique(chosen.flatMap((entry) => entry.paths));
  const kept = await treeEntries(repo, theirs, names);
  const put = names.filter((name) => kept.has(name));
  const gone = names.filter((name) => !kept.has(name));
  if (put.length) await step(["update-index", "-z", "--index-info"], put.map((name) => `${kept.get(name)!.mode} ${kept.get(name)!.oid}\t${name}\0`).join(""));
  if (gone.length) await step(["update-index", "-z", "--force-remove", "--stdin"], gone.map((name) => `${name}\0`).join(""));
  return (await step(["write-tree"])).trim();
}

/** The mode and content id each of `names` has in a tree; a name it hasn't got is left out. */
async function treeEntries(repo: string, tree: string, names: readonly string[]): Promise<Map<string, { mode: string; oid: string }>> {
  const found = new Map<string, { mode: string; oid: string }>();
  const wanted = new Set(names);
  for (let at = 0; at < names.length; at += 400) {
    const run = await git(["--literal-pathspecs", "ls-tree", "-r", "-z", tree, "--", ...names.slice(at, at + 400)], repo);
    if (run.code !== 0) break;
    for (const line of run.stdout.split("\0")) {
      const entry = /^(\d{6}) \w+ ([0-9a-f]+)\t(.+)$/s.exec(line);
      if (entry && wanted.has(entry[3])) found.set(entry[3], { mode: entry[1], oid: entry[2] });
    }
  }
  return found;
}

/** What Apply found upstream before it read the workspace: enough to fast-forward once it knows everything goes in. */
interface UpstreamPlan {
  branch: string;
  /** The workspace's commit when it looked: a fast-forward only goes ahead from there. */
  head: string;
  upstreamRef: string;
  upstream: string;
  /** The branch's own last commit already has the copy's changes. */
  alreadyUpToDate: boolean;
}

/**
 * Whether `target` (a commit on the workspace's branch or its upstream) already holds every change
 * the copy made: either `copyHead` is in its history (regular merge), or merging the copy onto it
 * from `base` changes nothing (squash or rebase merge on GitHub).
 */
async function commitContainsCopy(repo: string, base: string, target: string, copyHead: string, theirsCommit: string): Promise<boolean> {
  if (!isCommitId(target) || target === base) return false;
  if (await isAncestor(repo, copyHead, target)) return true;
  if (!(await isAncestor(repo, base, target))) return false;
  const targetTree = (await git(["rev-parse", "--verify", "-q", `${target}^{tree}`], repo)).stdout.trim();
  if (!isCommitId(targetTree)) return false;
  // `theirsCommit`'s parent is `base`, which is an ancestor of `target`, so `base` is their merge-base.
  const merged = await git(["merge-tree", "--write-tree", "-z", target, theirsCommit], repo);
  return merged.code === 0 && merged.stdout.split("\0")[0].trim() === targetTree;
}

/**
 * Whether the copy's commits were already merged on the workspace's branch or its upstream, so
 * Apply can fast-forward instead of writing duplicate uncommitted edits. Null whenever the copy has
 * uncommitted edits of its own, isn't merged yet, or the branch can't fast-forward to it, so Apply
 * falls back to its normal three-way merge. Reads refs only (and fetches the upstream once unless
 * `localOnly`): nothing in the workspace changes here.
 */
async function upstreamCheck(copy: WorkingCopy, theirs: string, localOnly: boolean, what: string): Promise<UpstreamPlan | null> {
  const repo = copy.repo;
  // Only a copy with clean commits ahead of its base can already have been pushed and merged.
  const inCopy = fs.existsSync(copy.path);
  const copyHead = (await git(["rev-parse", "--verify", "-q", inCopy ? "HEAD" : `refs/heads/${copy.branch}^{commit}`], inCopy ? copy.path : repo)).stdout.trim();
  if (!isCommitId(copyHead) || copyHead === copy.base) return null;
  const [baseTree, copyHeadTree] = await Promise.all([
    git(["rev-parse", "--verify", "-q", `${copy.base}^{tree}`], repo),
    git(["rev-parse", "--verify", "-q", `${copyHead}^{tree}`], repo),
  ]);
  if (!isCommitId(baseTree.stdout.trim()) || theirs === baseTree.stdout.trim()) return null;
  if (copyHeadTree.stdout.trim() !== theirs) return null;

  const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], repo)).stdout.trim();
  if (!branch) return null;
  const head = (await git(["rev-parse", "--verify", "-q", "HEAD"], repo)).stdout.trim();
  if (!isCommitId(head)) return null;
  const upstreamRef = (await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], repo)).stdout.trim();
  const theirsCommit = await commitOf(copy, theirs, copy.branch, what);

  // Already committed on this branch (e.g. merged locally or pulled before clicking Apply).
  if (await commitContainsCopy(repo, copy.base, head, copyHead, theirsCommit)) {
    return { branch, head, upstreamRef: upstreamRef || branch, upstream: head, alreadyUpToDate: true };
  }
  if (!upstreamRef) return null;

  let upstream = (await git(["rev-parse", "--verify", "-q", "@{u}"], repo)).stdout.trim();
  let merged = await commitContainsCopy(repo, copy.base, upstream, copyHead, theirsCommit);
  // Under Strict Offline the remote isn't asked: only what was fetched before counts.
  if (!merged && !localOnly) {
    // Refresh this branch's upstream ref once (best-effort; offline or auth errors just fall back).
    const remote = (await git(["config", "--get", `branch.${branch}.remote`], repo)).stdout.trim();
    const mergeRef = (await git(["config", "--get", `branch.${branch}.merge`], repo)).stdout.trim();
    if (remote && remote !== "." && !remote.startsWith("-") && mergeRef.startsWith("refs/heads/")) {
      await git(["fetch", "--no-tags", "--quiet", "--", remote, mergeRef], repo, {
        timeoutMs: FETCH_TIMEOUT_MS,
        env: { SSH_ASKPASS_REQUIRE: "never" },
      });
      upstream = (await git(["rev-parse", "--verify", "-q", "@{u}"], repo)).stdout.trim();
      merged = await commitContainsCopy(repo, copy.base, upstream, copyHead, theirsCommit);
    }
  }
  if (!merged || !(await isAncestor(repo, head, upstream))) return null;
  return { branch, head, upstreamRef, upstream, alreadyUpToDate: false };
}

/** Fast-forward to what upstreamCheck found, if the branch hasn't moved since; null to fall back to the three-way merge. */
async function fastForward(repo: string, plan: UpstreamPlan): Promise<ApplyResult["pulled"] | null> {
  const branch = (await git(["symbolic-ref", "--quiet", "--short", "HEAD"], repo)).stdout.trim();
  const head = (await git(["rev-parse", "--verify", "-q", "HEAD"], repo)).stdout.trim();
  if (branch !== plan.branch || head !== plan.head) return null;
  if (plan.alreadyUpToDate) return { branch, upstream: plan.upstreamRef, alreadyUpToDate: true };
  // Fast-forward only: never a merge commit, and git refuses cleanly if local edits collide. Nor
  // over a file git ignores: an upstream that started tracking the person's own `config.local`
  // falls back to the three-way merge, which keeps their file.
  const ff = await git(["merge", "--ff-only", "--no-overwrite-ignore", "--quiet", plan.upstream], repo);
  if (ff.code !== 0) return null;
  return { branch, upstream: plan.upstreamRef };
}

interface TreeChange {
  path: string;
  mode: string;
  oid: string;
  /** What the workspace's side had at this path ("-" for nothing). */
  was: string;
  /** New on this side: anything already at its path wasn't part of the merge. */
  added: boolean;
  deleted: boolean;
}

/** What turns tree `from` into tree `to`, file by file. */
async function treeChanges(repo: string, from: string, to: string, what: string): Promise<TreeChange[]> {
  const run = await git(["diff-tree", "-r", "-z", "--no-renames", from, to], repo);
  if (run.code !== 0) throw failure(what, run);
  const parts = run.stdout.split("\0");
  const changes: TreeChange[] = [];
  for (let at = 0; at + 1 < parts.length; at += 2) {
    const head = /^:\d{6} (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/.exec(parts[at]);
    if (!head) break;
    const added = ZERO_OID.test(head[2]);
    changes.push({ path: parts[at + 1], mode: head[1], oid: head[3], was: added ? GONE : head[2], added, deleted: ZERO_OID.test(head[3]) });
  }
  return changes;
}

/** A conflicted file whose merged version carries conflict markers: it differs from both sides. */
function withMarkers(change: TreeChange, stages: Map<string, { ours?: string; theirs?: string }>): boolean {
  const sides = stages.get(change.path);
  return Boolean(sides && !change.deleted && change.mode.startsWith("100") && change.oid !== sides.ours && change.oid !== sides.theirs);
}

interface Labels {
  ours: string;
  theirs: string;
  base: string;
  branch: string;
}

/**
 * A name git printed that isn't valid UTF-8 (a Latin-1 `café.txt`), so it came back with U+FFFD in
 * it: written by that name it would land beside the real file as a mangled twin. Such files are
 * left alone and named, and the copy stays with them.
 */
function unreadableName(name: string): boolean {
  return name.includes("\uFFFD");
}

/** What carryOut did. */
interface CarriedOut {
  /** Files written with conflict markers. */
  marked: string[];
  /** Files left as the workspace has them, the copy's version still in the copy (see ApplyResult.kept). */
  kept: string[];
  /** Files that changed in the workspace while Apply ran, so they were left as they are now. */
  changed: string[];
  /** What each path written or removed now holds ("-" for removed). */
  written: Map<string, string>;
  /** The chosen changes that can be recorded as applied, as far as what was left out allows. */
  recordable: CopyEntry[];
}

/**
 * Write the merge into the workspace, planned first and checked as it goes, so the person's bytes
 * never disappear and the result says what really happened:
 *
 * - A file whose content is going away (deleted, or renamed by the copy) goes only when that loses
 *   nothing: the workspace's version is the one the copy started from, or the copy renamed it and
 *   its new name, holding the merged text, was written first. Where git would move the workspace's
 *   own file aside (a file the copy turned into a folder, a file added in a folder the copy renamed),
 *   it stays where it is, named.
 * - Each file is checked against what Apply read just before it is written or removed. One changed
 *   since (an editor saving, a CLI working in the workspace) is left as it now is, and named.
 * - New content goes into a temporary file that then takes the name (see replaceFile), so a failed
 *   write leaves the old file whole.
 */
async function carryOut(copy: WorkingCopy, stands: Standings, merge: Merge, chosen: CopyEntry[], what: string): Promise<CarriedOut> {
  const repo = copy.repo;
  const { stages, changes, labels } = merge;
  const kept = new Set<string>();
  const changed = new Set<string>();
  const marked = new Set<string>();
  const written = new Map<string, string>();
  /** Workspace files git would have moved aside, left where they are instead: none of the copy's changes. */
  const ownLeft = new Set<string>();

  const byPath = new Map(changes.map((change) => [change.path, change]));
  const baseIds = await idsIn(repo, copy.base, changes.filter((change) => change.deleted).map((change) => change.path));
  // A rename in the copy: its new name holds the old one's content, merged.
  const renamedTo = new Map(chosen.filter((entry) => entry.from).map((entry) => [entry.from!, entry.name]));

  // Where git relocated a side's version under a name of its own (`docs~<commit>`, a file moved into
  // the folder the other side renamed): leave the workspace's at its old name, and say which change it was.
  const relocatedSources = new Set<string>();
  for (const [name, sides] of stages) {
    const change = byPath.get(name);
    if (change && withMarkers(change, stages)) continue;
    const relocated = change?.added === true;
    if (relocated && sides.ours && !sides.theirs) {
      const source = changes.find((other) => other.deleted && other.was === sides.ours && !stages.has(other.path));
      if (source) {
        relocatedSources.add(source.path);
        kept.add(source.path);
        if (!chosen.some((entry) => entry.paths.includes(source.path))) ownLeft.add(source.path);
        continue;
      }
    }
    if (relocated && sides.theirs && !sides.ours) {
      const entry = chosen.find((item) => item.id === sides.theirs && item.name !== name);
      if (entry) {
        kept.add(entry.name);
        continue;
      }
    }
    kept.add(plainName(name, labels));
  }

  // The plan: what is removed for sure, what is written, and what is removed once its new name is written.
  const removals: TreeChange[] = [];
  const writes: TreeChange[] = [];
  const afterWrite: Array<{ change: TreeChange; target: string }> = [];
  for (const change of changes) {
    if (stages.has(change.path) && !withMarkers(change, stages)) continue;
    if (relocatedSources.has(change.path)) continue;
    // A git repository inside the copy (a clone, a submodule) is a commit, not files to write:
    // left in the copy and named, so the copy isn't removed with it still in there. A name git
    // can't spell back is left alone too.
    if (change.mode === "160000" || unreadableName(change.path) || !validName(change.path)) {
      kept.add(change.path);
      continue;
    }
    if (!change.deleted) {
      writes.push(change);
    } else if (change.was === baseIds.get(change.path)) {
      // The workspace's version is the one the copy started from: in the last commits, so nothing is lost.
      removals.push(change);
    } else if (renamedTo.has(change.path) && byPath.has(renamedTo.get(change.path)!)) {
      afterWrite.push({ change, target: renamedTo.get(change.path)! });
    } else {
      // Its content would go nowhere: kept as it is.
      kept.add(change.path);
    }
  }

  // A change whose name git can't spell back can't have gone in, whatever the merge made of it.
  for (const entry of chosen) for (const name of entry.paths) if (unreadableName(name)) kept.add(name);

  // What stands at each name now, and whether it is still what Apply read.
  const acting = [...removals, ...writes, ...afterWrite.map((item) => item.change)];
  const before = new Map(acting.map((change) => [change.path, lstat(placeIn(repo, change.path) ?? "")]));
  const onDisk = await idsOnDisk(repo, stands.index, acting.filter((change) => change.was !== GONE).map((change) => change.path));
  const stillAsRead = (change: TreeChange): boolean => {
    if (change.was === GONE) return before.get(change.path) === null || before.get(change.path)?.isDirectory() === true;
    return onDisk?.get(change.path) === change.was;
  };
  const unchanged = (change: TreeChange) => sameEntry(before.get(change.path) ?? null, lstat(placeIn(repo, change.path) ?? ""));

  const remove = (change: TreeChange): boolean => {
    const target = placeIn(repo, change.path);
    if (!stillAsRead(change) || !unchanged(change)) {
      changed.add(change.path);
      return false;
    }
    if (!target || !removeFile(repo, target)) {
      kept.add(change.path);
      return false;
    }
    written.set(change.path, GONE);
    return true;
  };

  for (const change of removals) remove(change);
  for (const change of writes) {
    const target = placeIn(repo, change.path);
    const now = before.get(change.path) ?? null;
    if (!target || now?.isDirectory()) {
      kept.add(change.path);
      continue;
    }
    if (!stillAsRead(change)) {
      changed.add(change.path);
      continue;
    }
    const link = change.mode === "120000";
    // Checkout's filters (line endings, LFS) turn the stored file back into the one on disk.
    const read = await gitBytes(link ? ["cat-file", "blob", change.oid] : ["cat-file", "--filters", `--path=${change.path}`, change.oid], repo);
    if (read.code !== 0) {
      kept.add(change.path);
      continue;
    }
    const markers = withMarkers(change, stages);
    const outcome = replaceFile(target, change.mode, markers ? relabel(read.stdout, labels) : read.stdout, now);
    if (outcome === "changed") changed.add(change.path);
    else if (outcome === "failed") kept.add(change.path);
    else {
      written.set(change.path, change.oid);
      if (markers) marked.add(change.path);
    }
  }
  for (const { change, target } of afterWrite) {
    // The old name goes only once its content is safe under the new one.
    if (!written.has(target)) {
      (changed.has(target) ? changed : kept).add(change.path);
      continue;
    }
    remove(change);
  }

  // Which chosen changes went in. A file left out that belongs to none of them (git renamed it to a
  // name of the person's, say) leaves Apply unable to tell which: then none is recorded, and the next
  // Apply looks at them all again rather than drop one.
  const left = [...kept, ...changed].filter((name) => !ownLeft.has(name));
  let recordable = chosen;
  if (left.length) {
    const footprint = await footprints(copy, stands.ours, chosen, what);
    const attributed = left.every((name) => chosen.some((entry) => footprint.get(entry)!.has(name)));
    recordable = attributed ? chosen.filter((entry) => !left.some((name) => footprint.get(entry)!.has(name))) : [];
  }
  const sorted = (names: Set<string>) => [...names].filter((name) => !marked.has(name)).sort();
  return { marked: [...marked].sort(), kept: sorted(kept), changed: sorted(changed).filter((name) => !kept.has(name)), written, recordable };
}

/**
 * Every name each chosen change can land at in the workspace: its own, and the new name of any of
 * them the person renamed since the copy started (git carries the change there).
 */
async function footprints(copy: WorkingCopy, ours: string, chosen: CopyEntry[], what: string): Promise<Map<CopyEntry, Set<string>>> {
  const renamed = new Map<string, string[]>();
  for (const entry of await copyEntries(copy.repo, copy.base, ours, what)) {
    if (entry.from) renamed.set(entry.from, [...(renamed.get(entry.from) ?? []), entry.name]);
  }
  return new Map(chosen.map((entry) => [entry, new Set(entry.paths.flatMap((name) => [name, ...(renamed.get(name) ?? [])]))]));
}

/**
 * What `names` hold on disk right now, as content ids read the way the workspace's side was (its
 * throwaway index, filters and all), so a file saved since Apply read it shows up as different.
 * Null when git couldn't say.
 */
async function idsOnDisk(repo: string, index: string, names: readonly string[]): Promise<Map<string, string> | null> {
  if (!names.length) return new Map();
  const env = { GIT_INDEX_FILE: index };
  const present = names.filter((name) => {
    const at = placeIn(repo, name);
    const stat = at ? lstat(at) : null;
    return Boolean(stat && (stat.isFile() || stat.isSymbolicLink()));
  });
  const gone = names.filter((name) => !present.includes(name));
  if (present.length) {
    const added = await git(["--literal-pathspecs", "add", "-f", "--pathspec-from-file=-", "--pathspec-file-nul"], repo, { input: `${present.join("\0")}\0`, env });
    if (added.code !== 0) return null;
  }
  if (gone.length) {
    const removed = await git(["update-index", "-z", "--force-remove", "--stdin"], repo, { input: `${gone.join("\0")}\0`, env });
    if (removed.code !== 0) return null;
  }
  const ids = new Map<string, string>();
  for (let at = 0; at < names.length; at += 400) {
    const run = await git(["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...names.slice(at, at + 400)], repo, { env });
    if (run.code !== 0) return null;
    for (const line of run.stdout.split("\0")) {
      const entry = /^\d{6} ([0-9a-f]+) 0\t(.+)$/s.exec(line);
      if (entry) ids.set(entry[2], entry[1]);
    }
  }
  return ids;
}

/** Name the sides of each conflict "workspace", "base" and the copy's branch, not by commit id. */
function relabel(data: Buffer, labels: Labels): Buffer {
  const text = data
    .toString("latin1")
    .replace(new RegExp(`^(<{7,}) ${labels.ours}`, "gm"), (_all, marker: string) => `${marker} workspace`)
    .replace(new RegExp(`^(>{7,}) ${labels.theirs}`, "gm"), (_all, marker: string) => `${marker} ${labels.branch}`)
    .replace(/^(\|{7,}) ([0-9a-f]{4,64})(?=[:\r\n]|$)/gm, (all, marker: string, oid: string) => (labels.base.startsWith(oid) ? `${marker} base` : all));
  return Buffer.from(text, "latin1");
}

/** A path git renamed aside in a file/folder clash (`name~<commit>`), back to the name the person knows. */
function plainName(name: string, labels: Labels): string {
  return name.replace(new RegExp(`~(${labels.ours}|${labels.theirs})$`), "");
}

function unique(names: string[]): string[] {
  return [...new Set(names)];
}

/** A repository path that can only land inside the workspace: no empty, `.` or `..` part, and nothing in `.git`. */
function validName(name: string): boolean {
  return !name.split("/").some((part) => !part || part === "." || part === ".." || part.toLowerCase() === ".git");
}

/**
 * Where `name` is in the workspace, or null when writing there could land outside it: an odd path,
 * or a symlink or file where a folder on the way should be.
 */
function placeIn(repo: string, name: string): string | null {
  if (!validName(name)) return null;
  const parts = name.split("/");
  let at = repo;
  for (const part of parts.slice(0, -1)) {
    at = path.join(at, part);
    const stat = lstat(at);
    if (!stat) break;
    if (!stat.isDirectory()) return null;
  }
  return path.join(repo, ...parts);
}

function lstat(target: string): fs.Stats | null {
  if (!target) return null;
  try {
    return fs.lstatSync(target);
  } catch {
    return null;
  }
}

/** Remove one file, and the folders that leaves empty, as checkout would. */
function removeFile(repo: string, target: string): boolean {
  try {
    if (lstat(target)?.isDirectory()) return false;
    fs.rmSync(target, { force: true });
    for (let dir = path.dirname(target); dir !== repo && isPathInside(repo, dir); dir = path.dirname(dir)) {
      if (fs.readdirSync(dir).length) break;
      fs.rmdirSync(dir);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the copy and its branch. Safe to call when either is already gone. Throws, touching
 * nothing, when the copy isn't this task's own worktree. With `repoTrusted` false (the task file
 * names some other repository) only the copy's own folder goes; git is never run in that one.
 */
export async function removeCopy(copy: WorkingCopy, owner: CopyOwner, repoTrusted = true): Promise<void> {
  const owned = ownedCopyPath(owner, copy.path);
  if (!owned) throw new Error("This task's copy is not in VibeForge's worktrees folder, so it was left alone.");
  stagedTrees.delete(path.resolve(copy.path));
  if (owned.real) stagedTrees.delete(path.resolve(owned.real));
  if (!repoTrusted) {
    if (owned.real) fs.rmSync(owned.real, { recursive: true, force: true });
    return;
  }
  await withRepoLock(copy.repo, async () => {
    // Out of the trash for good: its lock goes, so git can let go of it.
    const expected = expectedCopyPath(owner.dataRoot, owner.taskId)!;
    await unlockOurs(copy.repo, (entry) => samePlace(entry.path, expected));
    if (owned.real) {
      const removed = await git(["worktree", "remove", "--force", owned.real], copy.repo);
      if (removed.code !== 0) fs.rmSync(owned.real, { recursive: true, force: true });
    }
    await retireBranch(copy, owner.taskId);
  });
}

/** Drop the copy's branch, only when it is this task's branch in the repository the copy names. */
async function retireBranch(copy: WorkingCopy, taskId: string): Promise<void> {
  if (copy.branch !== copyBranch(taskId)) return;
  if ((await repoRoot(copy.repo)) !== path.resolve(copy.repo)) return;
  // Its own entry only, should its folder have gone without git: anyone else's stays listed.
  await forgetMissing(copy.repo, (folder) => samePlace(folder, copy.path));
  await git(["branch", "-D", copy.branch], copy.repo);
}
