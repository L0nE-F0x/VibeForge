import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { formatApplyResult } from "../../src/core/service/orchestrator-utils.js";
import { appliedFiles, applyCopyFiles, applyToWorkspace, copyBranch, copyPatch, copyReview, createCopy, type CopyOwner, type WorkingCopy } from "../../src/core/worktrees.js";

// Real git in throwaway repositories: what a second Apply does after a first one left conflict
// markers, after the workspace was cleaned, and onto another copy's markers.

const made: string[] = [];

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-ac-"));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
}

function write(root: string, name: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), body);
}

function read(root: string, name: string): string {
  return fs.readFileSync(path.join(root, name), "utf8");
}

const LINES = "one\ntwo\nthree\nfour\nfive\nsix\nseven\n";
const MINE = LINES.replace("four", "four from the workspace");
const THEIRS = LINES.replace("four", "four from the copy");

async function repoWith(files: Record<string, string>) {
  const repo = temp();
  git(repo, "init", "-q");
  for (const [name, body] of Object.entries(files)) write(repo, name, body);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const dataRoot = temp();
  return { repo, dataRoot };
}

async function copyOf(repo: string, dataRoot: string, taskId: string): Promise<{ copy: WorkingCopy; owner: CopyOwner }> {
  const owner: CopyOwner = { dataRoot, taskId };
  const copy = await createCopy(repo, path.join(dataRoot, "worktrees", taskId), copyBranch(taskId));
  return { copy, owner };
}

/** Apply as a task does, keeping the copy's record of what came in. */
async function apply(copy: WorkingCopy, owner: CopyOwner, skip?: string[]) {
  const { result, applied } = await applyCopyFiles(copy, await copyPatch(copy, owner), { skip });
  copy.applied = applied;
  return result;
}

const starts = (text: string) => text.match(/^<{7} /gm)?.length ?? 0;

/** a.txt conflicts (the workspace committed its own line four after the copy was made); b.txt goes in cleanly. */
async function conflicted() {
  const { repo, dataRoot } = await repoWith({ "a.txt": LINES, "b.txt": LINES });
  const { copy, owner } = await copyOf(repo, dataRoot, "task-1");
  write(copy.path, "a.txt", THEIRS);
  write(copy.path, "b.txt", LINES.replace("two", "TWO"));
  write(repo, "a.txt", MINE);
  git(repo, "commit", "-qam", "mine");
  const first = await apply(copy, owner);
  expect(first).toMatchObject({ files: ["a.txt", "b.txt"], conflicts: ["a.txt"], kept: [] });
  expect(starts(read(repo, "a.txt"))).toBe(1);
  return { repo, dataRoot, copy, owner };
}

describe("applying again after conflict markers were left", () => {
  it("doesn't finish, and writes nothing more, while the markers are still in the file", async () => {
    const { repo, copy, owner } = await conflicted();
    const marked = read(repo, "a.txt");

    // Viby's, a routine's and `vibeforge apply`'s Apply: no list of ticked files.
    const again = await apply(copy, owner);
    expect(again).toEqual({ files: [], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"], already: 1 });
    expect(read(repo, "a.txt")).toBe(marked);

    // The review still shows it as brought in, and Apply with it left unticked doesn't finish either.
    expect((await copyReview(copy, owner)).files).toEqual([
      { path: "a.txt", oldPath: null, applied: true },
      { path: "b.txt", oldPath: null, applied: true },
    ]);
    expect(await apply(copy, owner, ["a.txt", "b.txt"])).toEqual({ files: [], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"], already: 1 });
    // Ticked again, it is refused rather than merged into its own markers.
    expect(await apply(copy, owner, ["b.txt"])).toEqual({ files: [], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"], already: 1 });
    expect(read(repo, "a.txt")).toBe(marked);
    // A dry run says the same, and writes nothing.
    const dry = await applyCopyFiles(copy, await copyPatch(copy, owner), { dryRun: true });
    expect(dry.result).toEqual({ files: [], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"], already: 1 });
  });

  it("finishes once the markers are resolved, by hand or in a commit", async () => {
    const { repo, copy, owner } = await conflicted();
    write(repo, "a.txt", LINES.replace("four", "four from both"));
    expect(await apply(copy, owner)).toEqual({ files: [], conflicts: [], kept: [], already: 2 });
    // Committed, it still counts as in.
    git(repo, "commit", "-qam", "resolved");
    expect(await apply(copy, owner)).toEqual({ files: [], conflicts: [], kept: [], already: 2 });
    expect((await copyReview(copy, owner)).files.every((file) => file.applied)).toBe(true);
  });

  it("applies again, without nesting, when the workspace was cleaned in between", async () => {
    const { repo, copy, owner } = await conflicted();
    git(repo, "checkout", "--", ".");
    expect(read(repo, "a.txt")).toBe(MINE);
    expect(read(repo, "b.txt")).toBe(LINES);

    // Nothing is in the workspace any more: the review says so, and both start ticked again.
    expect((await copyReview(copy, owner)).files).toEqual([
      { path: "a.txt", oldPath: null, applied: false },
      { path: "b.txt", oldPath: null, applied: false },
    ]);
    const again = await apply(copy, owner);
    expect(again).toMatchObject({ files: ["a.txt", "b.txt"], conflicts: ["a.txt"], kept: [] });
    expect(again.already).toBeUndefined();
    expect(again.unresolved).toBeUndefined();
    expect(read(repo, "b.txt")).toBe(LINES.replace("two", "TWO"));
    expect(starts(read(repo, "a.txt"))).toBe(1);
  });

  it("applies again after a stash took the changes away, and after a file was deleted again", async () => {
    const { repo, dataRoot } = await repoWith({ "a.txt": LINES });
    const { copy, owner } = await copyOf(repo, dataRoot, "task-1");
    write(copy.path, "a.txt", THEIRS);
    write(copy.path, "new.txt", "fresh\n");
    expect(await apply(copy, owner, [])).toEqual({ files: ["a.txt", "new.txt"], conflicts: [], kept: [] });
    git(repo, "stash", "-u", "-q");
    expect(fs.existsSync(path.join(repo, "new.txt"))).toBe(false);
    expect(await apply(copy, owner)).toEqual({ files: ["a.txt", "new.txt"], conflicts: [], kept: [] });
    expect(read(repo, "a.txt")).toBe(THEIRS);
    expect(read(repo, "new.txt")).toBe("fresh\n");
  });

  it("keeps a file as brought in when the person went on editing it, or committed it", async () => {
    const { repo, dataRoot } = await repoWith({ "a.txt": LINES, "b.txt": LINES });
    const { copy, owner } = await copyOf(repo, dataRoot, "task-1");
    write(copy.path, "a.txt", THEIRS);
    write(copy.path, "b.txt", LINES.replace("two", "TWO"));
    expect(await apply(copy, owner, ["b.txt"])).toEqual({ files: ["a.txt"], conflicts: [], kept: [], stayed: 1 });
    // Edited on the very line the copy changed: merging it again would conflict, so it is left alone.
    write(repo, "a.txt", LINES.replace("four", "four, reworded"));
    expect(await apply(copy, owner)).toEqual({ files: ["b.txt"], conflicts: [], kept: [], already: 1 });
    expect(read(repo, "a.txt")).toBe(LINES.replace("four", "four, reworded"));
    git(repo, "commit", "-qam", "kept");
    expect(await apply(copy, owner)).toEqual({ files: [], conflicts: [], kept: [], already: 2 });
  });

  it("checks a record written before 3.25 against the workspace too", async () => {
    const { repo, dataRoot } = await repoWith({ "a.txt": LINES, "b.txt": LINES });
    const { copy, owner } = await copyOf(repo, dataRoot, "task-1");
    write(copy.path, "a.txt", THEIRS);
    write(copy.path, "b.txt", LINES.replace("two", "TWO"));
    await apply(copy, owner, []);
    // The older record: each file's name and its content in the copy, nothing about the workspace.
    const old = copy.applied!.map((file) => ({ path: file.path, id: file.id }));
    expect(appliedFiles(JSON.parse(JSON.stringify(copy.applied)))).toEqual(copy.applied);

    // a.txt committed, b.txt still there uncommitted: both in.
    git(repo, "add", "a.txt");
    git(repo, "commit", "-qm", "a");
    copy.applied = old;
    expect(await apply(copy, owner)).toEqual({ files: [], conflicts: [], kept: [], already: 2 });
    // b.txt cleaned away: it comes in again, and a.txt is left alone.
    git(repo, "checkout", "--", ".");
    copy.applied = old;
    expect(await apply(copy, owner)).toEqual({ files: ["b.txt"], conflicts: [], kept: [], already: 1 });
    expect(read(repo, "b.txt")).toBe(LINES.replace("two", "TWO"));
  });
});

describe("applying onto another copy's conflict markers", () => {
  it("refuses the file that still has them, and brings the rest in", async () => {
    const { repo, dataRoot, copy: one } = await conflicted();
    const marked = read(repo, "a.txt");
    const two = await copyOf(repo, dataRoot, "task-2");
    write(two.copy.path, "a.txt", read(two.copy.path, "a.txt").replace("six", "SIX"));
    write(two.copy.path, "c.txt", "from two\n");

    const result = await apply(two.copy, two.owner);
    expect(result).toEqual({ files: ["c.txt"], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"] });
    expect(read(repo, "a.txt")).toBe(marked);
    expect(read(repo, "c.txt")).toBe("from two\n");
    // Only what came in is remembered: a.txt is still to apply.
    expect(two.copy.applied!.map((file) => file.path)).toEqual(["c.txt"]);
    expect((await copyReview(two.copy, two.owner)).files).toEqual([
      { path: "a.txt", oldPath: null, applied: false },
      { path: "c.txt", oldPath: null, applied: true },
    ]);

    // Once the first conflict is sorted out, the second copy's change goes in on top.
    write(repo, "a.txt", LINES.replace("four", "four from both"));
    expect(await apply(two.copy, two.owner)).toEqual({ files: ["a.txt"], conflicts: [], kept: [], already: 1 });
    expect(read(repo, "a.txt")).toBe(LINES.replace("four", "four from both").replace("six", "SIX"));
    expect(one.branch).toBe("vibeforge/task-1");
  });

  it("isn't put off by marker lines that are committed in the file", async () => {
    const fixture = `intro\n<<<<<<< workspace\nours\n=======\ntheirs\n>>>>>>> vibeforge/example\noutro\n`;
    const { repo, dataRoot } = await repoWith({ "doc.md": fixture });
    const { copy, owner } = await copyOf(repo, dataRoot, "task-1");
    write(copy.path, "doc.md", fixture.replace("outro", "the end"));
    expect(await apply(copy, owner)).toEqual({ files: ["doc.md"], conflicts: [], kept: [] });
    expect(read(repo, "doc.md")).toBe(fixture.replace("outro", "the end"));
  });
});

describe("applying under Strict Offline", () => {
  it("doesn't fetch to see whether the copy was merged on the remote", async () => {
    const remote = temp();
    git(remote, "init", "--bare", "-q", "-b", "main");
    const repo = temp();
    git(repo, "clone", "-q", remote, ".");
    write(repo, "a.txt", LINES);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    git(repo, "push", "-q", "-u", "origin", "main");
    const github = temp();
    git(github, "clone", "-q", remote, ".");
    const dataRoot = temp();
    const { copy, owner } = await copyOf(repo, dataRoot, "task-1");
    write(copy.path, "a.txt", THEIRS);
    git(copy.path, "commit", "-qam", "agent");
    git(copy.path, "push", "-q", "origin", copy.branch);
    git(github, "fetch", "-q", "origin", copy.branch);
    git(github, "merge", "--squash", "-q", "FETCH_HEAD");
    git(github, "commit", "-qm", "squash");
    git(github, "push", "-q", "origin", "main");
    const before = git(repo, "rev-parse", "origin/main").trim();

    // Offline: the remote isn't asked, so the changes come in as uncommitted edits.
    const offline = await applyToWorkspace(copy, await copyPatch(copy, owner), { offline: true });
    expect(offline).toEqual({ files: ["a.txt"], conflicts: [], kept: [] });
    expect(git(repo, "rev-parse", "origin/main").trim()).toBe(before);
    expect(read(repo, "a.txt")).toBe(THEIRS);

    // Online, the same copy is seen as merged and the branch is fast-forwarded.
    git(repo, "checkout", "--", ".");
    const online = await applyToWorkspace(copy, await copyPatch(copy, owner));
    expect(online.pulled).toMatchObject({ branch: "main", upstream: "origin/main" });
    expect(git(repo, "rev-parse", "origin/main").trim()).not.toBe(before);
  });
});

describe("what Viby hears of an Apply", () => {
  it("says nothing was applied when only an earlier Apply's markers stand in the way", () => {
    expect(formatApplyResult({ files: [], conflicts: ["a.txt"], kept: [], unresolved: ["a.txt"], already: 1 }, "Applied.")).toBe(
      "Not applied: conflict markers from an earlier Apply are still in a.txt. They are resolved in the workspace first; the copy stays until then.",
    );
    expect(formatApplyResult({ files: ["b.txt"], conflicts: ["b.txt", "a.txt"], kept: [], unresolved: ["a.txt"] }, "Applied.")).toBe(
      "Applied with conflicts to sort out in b.txt, a.txt. The copy stays until they are.",
    );
    expect(formatApplyResult({ files: ["b.txt"], conflicts: [], kept: [] }, "Applied.")).toBe("Applied.");
  });
});
