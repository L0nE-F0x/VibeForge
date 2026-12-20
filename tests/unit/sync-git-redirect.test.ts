import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { redirectedGitAbove, redirectedGitDir } from "../../src/core/sync/git-guard.js";
import { hideSyncFiles, inHistory, mergeSaved, prepareRepo, rescueRepo } from "../../src/core/sync/git-rescue.js";
import { gitHead, isGitRepo, NOT_A_REPO, snapshotGit, summarizeFolderGit } from "../../src/core/vcs.js";

// A synced workspace's `.git` comes from the other machine. Its settings and hooks never sync, but
// `.git/commondir` sends git to another folder for both, and `objects/info/alternates` to other
// folders for history. Sync leaves those out now, and VibeForge runs none of its own git in a
// repository that has one (it could have arrived before). The other folder here holds only a
// harmless setting, to see which settings git would take. Found by the 2026-12-20 audit (H-5),
// with the symlink cases L-8 and L-9.

const made: string[] = [];
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-git-redirect-"));
  made.push(dir);
  return dir;
};
// Git as the tests drive it directly: none of the developer's own settings.
const ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe", env: ENV }).toString().trim();

const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM };
beforeAll(() => {
  // VibeForge's own git calls inherit this process's environment.
  process.env.GIT_CONFIG_GLOBAL = "/dev/null";
  process.env.GIT_CONFIG_NOSYSTEM = "1";
});
afterAll(() => {
  if (saved.global === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = saved.global;
  if (saved.system === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = saved.system;
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A repository with one commit and a setting of its own ("own"). */
function repo(): string {
  const root = path.join(temp(), "site");
  fs.mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "config", "vibeforge.sentinel", "own");
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  git(root, "add", ".");
  git(root, "commit", "-qm", "a");
  return root;
}

/** `root`'s `.git/commondir` pointed at another repository's folder, whose setting says "peer". */
function redirect(root: string): { elsewhere: string; config: string } {
  const elsewhere = path.join(temp(), "elsewhere.git");
  git(path.dirname(elsewhere), "init", "-q", "--bare", elsewhere);
  git(elsewhere, "config", "vibeforge.sentinel", "peer");
  fs.writeFileSync(path.join(root, ".git", "commondir"), `${elsewhere}\n`);
  return { elsewhere, config: fs.readFileSync(path.join(elsewhere, "config"), "utf8") };
}

describe("which repositories send git elsewhere", () => {
  it("only a main repository with commondir, or alternates when asked", () => {
    const root = repo();
    expect(redirectedGitDir(root)).toBeNull();
    // A checkout beside its repository: its `.git` is a file, and commondir is where it belongs.
    const beside = path.join(temp(), "beside");
    git(root, "worktree", "add", "-q", beside);
    expect(redirectedGitDir(beside)).toBeNull();
    expect(redirectedGitDir(temp())).toBeNull();
    const alternates = path.join(root, ".git", "objects", "info", "alternates");
    fs.writeFileSync(alternates, "/nowhere\n");
    expect(redirectedGitDir(root)).toBeNull();
    expect(redirectedGitDir(root, { alternates: true })).toBe(alternates);
    fs.rmSync(alternates);
    redirect(root);
    expect(redirectedGitDir(root)).toBe(path.join(root, ".git", "commondir"));
  });

  it("is found from a folder deep inside the repository, as git finds it", async () => {
    const root = repo();
    fs.mkdirSync(path.join(root, "src", "deep"), { recursive: true });
    expect(await redirectedGitAbove(path.join(root, "src", "deep"))).toBeNull();
    redirect(root);
    expect(await redirectedGitAbove(path.join(root, "src", "deep"))).toBe(path.join(root, ".git", "commondir"));
  });
});

describe("a repository whose commondir points elsewhere", () => {
  it("is one git would take the other folder's settings in (what the guard is for)", () => {
    const root = repo();
    const { elsewhere } = redirect(root);
    expect(git(root, "rev-parse", "--git-common-dir")).toBe(elsewhere);
    expect(git(root, "config", "--get", "vibeforge.sentinel")).toBe("peer");
  });

  it("gets no git from Sync: nothing is written to either folder's settings, and nothing is sorted out", async () => {
    const root = repo();
    const { elsewhere, config } = redirect(root);
    const own = fs.readFileSync(path.join(root, ".git", "config"), "utf8");
    await expect(prepareRepo(root)).rejects.toThrow(/commondir points git at another folder, so VibeForge runs no git there/);
    // A conflict copy of the reflog, as Syncthing leaves one: rescue would run git on it.
    const copy = path.join(root, ".git", "logs", "HEAD.sync-conflict-20261117-204452-MTOM47S");
    fs.copyFileSync(path.join(root, ".git", "logs", "HEAD"), copy);
    await expect(rescueRepo(root, "desk")).rejects.toThrow(/runs no git there/);
    expect(fs.existsSync(copy)).toBe(true);
    await expect(inHistory(root, path.join(root, "a.txt"), "a.txt")).rejects.toThrow(/runs no git there/);
    await expect(mergeSaved(root, "main")).rejects.toThrow(/runs no git there/);
    expect(fs.readFileSync(path.join(elsewhere, "config"), "utf8")).toBe(config);
    expect(fs.readFileSync(path.join(root, ".git", "config"), "utf8")).toBe(own);
  });

  it("reads as no repository in the Code view and a run's record", async () => {
    const root = repo();
    expect((await summarizeFolderGit(root)).git).toBe(true);
    redirect(root);
    fs.mkdirSync(path.join(root, "src"));
    for (const folder of [root, path.join(root, "src")]) {
      expect(await isGitRepo(folder)).toBe(false);
      expect(await gitHead(folder)).toBeNull();
      expect((await summarizeFolderGit(folder)).git).toBe(false);
      expect(await snapshotGit(folder)).toBe(`${NOT_A_REPO}\n`);
    }
  });

  it("a repository borrowing objects is refused by Sync, not by the Code view", async () => {
    const root = repo();
    fs.writeFileSync(path.join(root, ".git", "objects", "info", "alternates"), "/nowhere\n");
    await expect(prepareRepo(root)).rejects.toThrow(/alternates points git at another folder/);
    expect(await isGitRepo(root)).toBe(true);
  });
});

describe("links a paired machine could leave in a synced repository", () => {
  it("rescue never removes a file outside the workspace through a linked folder", async () => {
    const top = temp();
    const ws = path.join(top, "ws");
    const outside = path.join(top, "outside");
    fs.mkdirSync(ws);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "a.txt"), "known content\n");
    git(ws, "init", "-q", "-b", "main");
    // A commit (held by a branch) with docs/a.txt holding exactly what the outside file holds.
    fs.mkdirSync(path.join(ws, "docs"));
    fs.writeFileSync(path.join(ws, "docs", "a.txt"), "known content\n");
    git(ws, "add", ".");
    git(ws, "commit", "-qm", "docs as folder");
    const held = git(ws, "rev-parse", "HEAD");
    git(ws, "branch", "other");
    // HEAD: docs is a link to a folder outside the workspace.
    git(ws, "rm", "-rq", "docs");
    fs.symlinkSync(outside, path.join(ws, "docs"));
    git(ws, "add", "docs");
    git(ws, "commit", "-qm", "docs as link");
    // The reflog's last line names the held commit (its file came from the other machine), and a conflict copy sits in .git.
    fs.appendFileSync(path.join(ws, ".git", "logs", "HEAD"), `${git(ws, "rev-parse", "HEAD")} ${held} a <a@b> 1797000000 +0000\tcheckout\n`);
    fs.writeFileSync(path.join(ws, ".git", "logs", "HEAD.sync-conflict-20261117-204452-MTOM47S"), fs.readFileSync(path.join(ws, ".git", "logs", "HEAD"), "utf8"));
    const result = await rescueRepo(ws, "laptop");
    expect(result?.settled).not.toContain("docs/a.txt");
    expect(fs.readFileSync(path.join(outside, "a.txt"), "utf8")).toBe("known content\n");
  });

  it("Syncthing's lines go into git's exclude file without writing through a link there", async () => {
    const top = temp();
    const ws = path.join(top, "ws");
    fs.mkdirSync(ws);
    git(ws, "init", "-q");
    const outside = path.join(top, "outside-bashrc");
    fs.writeFileSync(outside, "export PS1='> '\n");
    const exclude = path.join(ws, ".git", "info", "exclude");
    fs.rmSync(exclude, { force: true });
    fs.symlinkSync(outside, exclude);
    await prepareRepo(ws);
    expect(fs.readFileSync(outside, "utf8")).toBe("export PS1='> '\n");
    expect(fs.lstatSync(exclude).isSymbolicLink()).toBe(true);

    // A linked `info` folder is left alone too.
    fs.rmSync(path.join(ws, ".git", "info"), { recursive: true, force: true });
    const elsewhere = path.join(top, "elsewhere");
    fs.mkdirSync(elsewhere);
    fs.symlinkSync(elsewhere, path.join(ws, ".git", "info"));
    await hideSyncFiles(ws);
    expect(fs.readdirSync(elsewhere)).toEqual([]);

    // An ordinary one gets its lines, once, keeping what was there.
    fs.rmSync(path.join(ws, ".git", "info"));
    fs.mkdirSync(path.join(ws, ".git", "info"));
    fs.writeFileSync(exclude, "*.log");
    await hideSyncFiles(ws);
    await hideSyncFiles(ws);
    expect(fs.readFileSync(exclude, "utf8")).toBe("*.log\n.stfolder/\n.stignore\n");
  });
});
