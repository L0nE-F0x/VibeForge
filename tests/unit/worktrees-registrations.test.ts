import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openBranchCheckout } from "../../src/core/branches.js";
import { Trash } from "../../src/core/trash.js";
import { copyBranch, createCopy, removeCopy, type CopyOwner } from "../../src/core/worktrees.js";

// VibeForge forgets only its own missing worktrees: one of the person's on a drive that isn't
// mounted keeps its registration (its index, HEAD and reflog live there).

const made: string[] = [];

function temp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-reg-"));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
}

/** A repository with a worktree of the person's own, on `mine`, whose folder is away for now. */
function repoWithAwayWorktree() {
  const root = temp();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  const theirs = path.join(root, "usb", "mine");
  git(repo, "worktree", "add", "-q", "-b", "mine", theirs);
  fs.writeFileSync(path.join(theirs, "a.txt"), "work on the stick\n");
  git(theirs, "add", "a.txt");
  // Unplugged: the folder is away, its registration stays.
  const away = path.join(root, "away");
  fs.renameSync(path.join(root, "usb"), away);
  return { root, repo, theirs, away };
}

const listed = (repo: string) => git(repo, "worktree", "list", "--porcelain");

describe("a copy's worktree housekeeping", () => {
  it("leaves the person's away worktree registered when a copy is made and removed", async () => {
    const { repo, theirs, away, root } = repoWithAwayWorktree();
    const dataRoot = path.join(root, "data");
    const owner: CopyOwner = { dataRoot, taskId: "task-1" };
    const copy = await createCopy(repo, path.join(dataRoot, "worktrees", "task-1"), copyBranch("task-1"));
    await removeCopy(copy, owner);
    expect(listed(repo)).toContain(`worktree ${theirs}\n`);
    // Plugged back in, it is as it was, staged change and all.
    fs.renameSync(away, path.join(root, "usb"));
    expect(git(theirs, "diff", "--cached", "--name-only")).toBe("a.txt\n");
  });

  it("still forgets its own copy whose folder was deleted by hand, so the copy can be made again", async () => {
    const { repo, theirs, root } = repoWithAwayWorktree();
    const dataRoot = path.join(root, "data");
    const target = path.join(dataRoot, "worktrees", "task-1");
    await createCopy(repo, target, copyBranch("task-1"));
    fs.rmSync(target, { recursive: true, force: true });
    const again = await createCopy(repo, target, copyBranch("task-1"));
    expect(fs.existsSync(path.join(again.path, "a.txt"))).toBe(true);
    expect(listed(repo)).toContain(`worktree ${theirs}\n`);
  });
});

describe("opening a branch checked out in a folder that isn't there", () => {
  it("doesn't forget a worktree outside VibeForge's checkouts folder, and says what to do", async () => {
    const { repo, theirs } = repoWithAwayWorktree();
    await expect(openBranchCheckout(repo, "mine")).rejects.toThrow(`mine is checked out in ${theirs}, which isn't there any more. If that folder is gone for good, run git worktree prune in the repository, then open the branch again.`);
    expect(listed(repo)).toContain(`worktree ${theirs}\n`);
  });

  it("opens again a checkout of its own that was deleted by hand, leaving the person's alone", async () => {
    const { repo, theirs } = repoWithAwayWorktree();
    git(repo, "branch", "feature");
    const first = await openBranchCheckout(repo, "feature");
    made.push(`${repo}.worktrees`);
    fs.rmSync(first.path, { recursive: true, force: true });
    const again = await openBranchCheckout(repo, "feature");
    expect(fs.existsSync(path.join(again.path, "a.txt"))).toBe(true);
    expect(listed(repo)).toContain(`worktree ${theirs}\n`);
  });
});

describe("Undo of a discarded copy whose folder was taken again", () => {
  it("keeps the old copy's files beside the new one, and says where", () => {
    const root = temp();
    const trash = new Trash(path.join(root, "data"));
    const copy = path.join(root, "worktrees", "task-1");
    fs.mkdirSync(copy, { recursive: true });
    fs.writeFileSync(path.join(copy, "work.txt"), "the old copy's work\n");
    const bin = trash.stash([copy], undefined, { keepIfTaken: [copy] });
    expect(fs.existsSync(copy)).toBe(false);
    // Execute again made a new copy in the same folder before Undo.
    fs.mkdirSync(copy);
    fs.writeFileSync(path.join(copy, "work.txt"), "the new copy\n");

    expect(trash.restore(bin)).toEqual([]);
    expect(fs.readFileSync(path.join(copy, "work.txt"), "utf8")).toBe("the new copy\n");
    expect(bin.keptAside).toHaveLength(1);
    const at = bin.keptAside?.[0].at ?? "";
    expect(path.dirname(at)).toBe(path.dirname(copy));
    expect(path.basename(at)).toMatch(/^task-1\.kept-\d{8}-\d{6}$/);
    expect(fs.readFileSync(path.join(at, "work.txt"), "utf8")).toBe("the old copy's work\n");
  });

  it("still lets go of what wasn't marked to keep", () => {
    const root = temp();
    const trash = new Trash(path.join(root, "data"));
    const file = path.join(root, "task.json");
    fs.writeFileSync(file, "{}");
    const bin = trash.stash([file]);
    fs.writeFileSync(file, '{"new":true}');
    expect(trash.restore(bin)).toEqual([]);
    expect(bin.keptAside).toBeUndefined();
    expect(fs.readdirSync(root).filter((name) => name.startsWith("task.json"))).toEqual(["task.json"]);
  });
});
