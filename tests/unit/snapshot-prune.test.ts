import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeRun } from "../../src/core/runs.js";
import { removeRunSnapshots, SNAPSHOT_PRUNE_AFTER_DAYS, sweepRunSnapshots, takeEndSnapshot, takeStartSnapshot } from "../../src/core/snapshots.js";
import type { RunMeta } from "../../src/core/types.js";

// What a run's snapshots leave in `.git` once their refs are gone: the objects only they held are
// removed two weeks later, and nothing anything else can still reach is touched.

const made: string[] = [];

function tempDir(prefix = "vf-prune-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=Test", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function write(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

function initRepo(): string {
  const repo = tempDir("vf-prune-repo-");
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "gc.auto", "0");
  write(repo, "a.txt", "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "init");
  return repo;
}

const DAY = 24 * 60 * 60 * 1000;
const oidOf = (repo: string, body: string) => execFileSync("git", ["hash-object", "--stdin"], { cwd: repo, input: body, encoding: "utf8" }).trim();
const loose = (repo: string, oid: string) => path.join(repo, ".git", "objects", oid.slice(0, 2), oid.slice(2));
const has = (repo: string, body: string) => fs.existsSync(loose(repo, oidOf(repo, body)));
const refs = (repo: string) => git(repo, "for-each-ref", "--format=%(refname)", "refs/vibeforge").split("\n").filter(Boolean);
const fsck = (repo: string) => git(repo, "fsck", "--full", "--no-dangling");

/** Make every loose object in the repository as old as `when`, as a snapshot's are by the time it is tidied. */
function ageObjects(repo: string, when: Date): void {
  const root = path.join(repo, ".git", "objects");
  for (const fan of fs.readdirSync(root)) {
    if (!/^[0-9a-f]{2}$/.test(fan)) continue;
    for (const name of fs.readdirSync(path.join(root, fan))) fs.utimesSync(path.join(root, fan, name), when, when);
  }
}

function runMeta(id: string, cwd: string, dir: string, startedAt: string): RunMeta {
  return normalizeRun({ id, cwd, dir, origin: "code", title: id, status: "exited", startedAt, endedAt: startedAt, engine: "claude" })!;
}

/** A finished run whose snapshots hold `files` (never committed): its start one has them, its end one has them gone. */
async function snapshotted(repo: string, dataRoot: string, id: string, files: Record<string, string>, startedAt = "2026-10-01T00:00:00Z") {
  const dir = path.join(dataRoot, "runs", id);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, body] of Object.entries(files)) write(repo, rel, body);
  expect(await takeStartSnapshot({ cwd: repo, runId: id, runDir: dir, dataRoot })).not.toBeNull();
  for (const rel of Object.keys(files)) fs.rmSync(path.join(repo, rel));
  expect(await takeEndSnapshot({ cwd: repo, runId: id, runDir: dir, dataRoot })).not.toBeNull();
  return runMeta(id, repo, dir, startedAt);
}

describe("the objects a run's snapshots leave in .git", () => {
  it("go two weeks after the snapshots do, and nothing else goes with them", async () => {
    const repo = initRepo();
    const dataRoot = tempDir("vf-prune-data-");
    const run = await snapshotted(repo, dataRoot, "2026-10-01T000000Z_old", {
      "only.bin": "only the snapshot has this\n",
      "staged.txt": "also staged in the index\n",
      "logged.txt": "also in a commit only the reflog has\n",
      "linked.txt": "also staged in a linked worktree\n",
      "fresh.txt": "used again a day ago\n",
    });
    // The same content elsewhere: staged, in a commit that only the reflog still has, and staged in a linked worktree.
    write(repo, "logged.txt", "also in a commit only the reflog has\n");
    git(repo, "add", "logged.txt");
    git(repo, "commit", "-qm", "soon reset away");
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    write(repo, "staged.txt", "also staged in the index\n");
    git(repo, "add", "staged.txt");
    const linked = path.join(tempDir("vf-prune-linked-"), "wt");
    git(repo, "worktree", "add", "-q", "--detach", linked);
    write(linked, "linked.txt", "also staged in a linked worktree\n");
    git(linked, "add", "linked.txt");

    ageObjects(repo, new Date("2026-10-01T00:00:00Z"));

    // Swept at 30 days: the refs go, the objects stay for now.
    const sweptAt = new Date("2026-11-05T00:00:00Z");
    expect(await sweepRunSnapshots({ dataRoot, getRun: () => run, now: sweptAt })).toBe(2);
    expect(refs(repo)).toEqual([]);
    expect(has(repo, "only the snapshot has this\n")).toBe(true);
    // A day short of two weeks later: still there.
    await sweepRunSnapshots({ dataRoot, getRun: () => run, now: new Date(sweptAt.getTime() + (SNAPSHOT_PRUNE_AFTER_DAYS - 1) * DAY) });
    expect(has(repo, "only the snapshot has this\n")).toBe(true);

    // Two weeks later. One of its files was written again in between (git touches an object it is handed again).
    const due = new Date(sweptAt.getTime() + SNAPSHOT_PRUNE_AFTER_DAYS * DAY + 60_000);
    const recently = new Date(due.getTime() - DAY);
    fs.utimesSync(loose(repo, oidOf(repo, "used again a day ago\n")), recently, recently);
    await sweepRunSnapshots({ dataRoot, getRun: () => run, now: due });
    expect(has(repo, "only the snapshot has this\n")).toBe(false);
    expect(has(repo, "also staged in the index\n")).toBe(true);
    expect(has(repo, "also in a commit only the reflog has\n")).toBe(true);
    expect(has(repo, "also staged in a linked worktree\n")).toBe(true);
    expect(has(repo, "used again a day ago\n")).toBe(true);
    // The repository is whole: every ref, reflog entry and index still has its objects.
    expect(fsck(repo)).toBe("");
    expect(fsck(linked)).toBe("");
    expect(git(repo, "show", "HEAD@{1}:logged.txt")).toBe("also in a commit only the reflog has");
    git(repo, "commit", "-qm", "the staged file");
    git(linked, "commit", "-qm", "the linked file");
    // Done with: the snapshot isn't looked at again.
    expect(JSON.parse(fs.readFileSync(path.join(dataRoot, "run-snapshots.json"), "utf8")).retired ?? []).toEqual([]);
  });

  it("go for a deleted run too, and leave another run's snapshots whole", async () => {
    const repo = initRepo();
    const dataRoot = tempDir("vf-prune-data-");
    const gone = await snapshotted(repo, dataRoot, "2026-11-20T000000Z_gone", { "gone.txt": "the deleted run's alone\n", "both.txt": "in both runs\n" }, "2026-11-20T00:00:00Z");
    const before = Date.now();
    const kept = await snapshotted(repo, dataRoot, "2026-11-21T000000Z_kept", { "kept.txt": "the kept run's\n", "both.txt": "in both runs\n" }, new Date(before).toISOString());
    await removeRunSnapshots(gone);
    expect(refs(repo)).toHaveLength(2);
    expect(has(repo, "the deleted run's alone\n")).toBe(true);

    await sweepRunSnapshots({ dataRoot, getRun: (id) => (id === kept.id ? kept : null), now: new Date(before + SNAPSHOT_PRUNE_AFTER_DAYS * DAY + 60_000) });
    expect(has(repo, "the deleted run's alone\n")).toBe(false);
    expect(has(repo, "in both runs\n")).toBe(true);
    expect(has(repo, "the kept run's\n")).toBe(true);
    expect(refs(repo)).toHaveLength(2);
    expect(fsck(repo)).toBe("");
  });
});

describe("Claude Code's own worktrees under .claude/worktrees", () => {
  it("are left out of a snapshot, and don't count towards its size", async () => {
    const repo = initRepo();
    const runDir = tempDir("vf-prune-run-");
    // As they arrive on a second machine by Sync: plain files, their git folder not there.
    write(repo, ".claude/worktrees/agent-1/.git", "gitdir: /nowhere/.git/worktrees/agent-1\n");
    write(repo, ".claude/worktrees/agent-1/big.bin", "x".repeat(3 * 1024 * 1024));
    write(repo, "sub/.claude/worktrees/agent-2/big.bin", "y".repeat(3 * 1024 * 1024));
    write(repo, ".claude/commands/review.md", "Review it.\n");
    write(repo, "new.txt", "new\n");
    const warnings: string[] = [];
    const record = await takeStartSnapshot({ cwd: repo, runId: "run-wt", runDir, maxNewBytes: 1024 * 1024, onWarn: (w) => warnings.push(w) });
    expect(warnings).toEqual([]);
    expect(record).not.toBeNull();
    const inTree = git(repo, "ls-tree", "-r", "--name-only", record!.startTree).split("\n");
    expect(inTree.sort()).toEqual([".claude/commands/review.md", "a.txt", "new.txt"]);
  });
});
