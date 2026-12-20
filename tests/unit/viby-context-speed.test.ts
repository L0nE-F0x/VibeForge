import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import * as git from "../../src/core/git.js";
import * as utils from "../../src/core/service/orchestrator-utils.js";
import * as vcs from "../../src/core/vcs.js";
import * as worktrees from "../../src/core/worktrees.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("builds a cold inventory without Git subprocesses for plain folders and sees a newly initialized repo", async () => {
  const { svc, place } = setup();
  const run = vi.spyOn(git, "runGit");
  const dirs = Array.from({ length: 24 }, (_, i) => path.join(place, `workspace-${i}`));
  for (const dir of dirs) {
    fs.mkdirSync(dir);
    svc.addWorkspace(dir);
  }
  await svc.whenSettled();
  const cold = await svc.orchestrator.context();
  expect(cold.workspaces).toHaveLength(24);
  expect(cold.workspaces.every((w) => !w.git)).toBe(true);
  expect(cold.settings?.viby.projectsFolder).toBe(cold.projectsFolder);
  expect(await svc.orchestrator.context()).toBe(cold);
  expect(run).not.toHaveBeenCalled();

  // Only a repository with a commit counts: a copy can't be made from one just made with `git init` (M-21).
  execFileSync("git", ["init", "-q", dirs[2]]);
  execFileSync("git", ["-C", dirs[2], "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "first"]);
  execFileSync("git", ["init", "-q", dirs[3]]);
  const updated = await svc.orchestrator.context(true);
  expect(updated.workspaces.filter((w) => w.git).map((w) => w.name)).toEqual(["workspace-2"]);
  expect(new Set(run.mock.calls.map((call) => call[1]?.cwd))).toEqual(new Set([dirs[2], dirs[3]]));
});

it("checks physical parents, gitfiles, bare layouts and explicit Git directories with Git itself", async () => {
  const root = tempDir();
  const checkout = path.join(root, "checkout");
  const metadata = path.join(root, "metadata");
  const bare = path.join(root, "bare");
  const link = path.join(root, "alias");
  execFileSync("git", ["init", "-q", "--separate-git-dir", metadata, checkout]);
  execFileSync("git", ["init", "-q", "--bare", bare]);
  fs.mkdirSync(path.join(checkout, "child"));
  fs.symlinkSync(path.join(checkout, "child"), link, "dir");

  const run = vi.spyOn(git, "runGit");
  const batch: vcs.GitDiscoveryBatch = new Map();
  const probe = (dir: string) => vcs.isGitRepo(dir, undefined, batch);
  expect(await probe(link)).toBe(true);
  expect(await probe(bare)).toBe(false);
  expect(await probe(path.join(root, "missing"))).toBe(false);
  expect(run).toHaveBeenCalledTimes(3);
  vi.stubEnv("GIT_DIR", metadata);
  vi.stubEnv("GIT_WORK_TREE", root);
  expect(await probe(root)).toBe(true);
  expect(run).toHaveBeenCalledTimes(4);
});

it("bounds a stalled marker lookup by the same timeout as Git", async () => {
  const dir = fs.realpathSync(tempDir());
  const stalled = new Promise<boolean>(() => {});
  const run = vi.spyOn(git, "runGit");
  expect(await vcs.isGitRepo(dir, 10, new Map([[dir, stalled]]))).toBe(false);
  expect(run).not.toHaveBeenCalled();
});

it("overlaps terminal and repository reads, shares a pending probe and ignores late results after invalidation", async () => {
  const { svc, host, place } = setup();
  const ws = svc.addWorkspace(place).workspaces[0];
  const shell = await svc.startShell({ workspaceId: ws.id });
  svc.live.get(shell.ptyId)!.programEngineId = "argy";
  const screen = vi.fn(async () => ">");
  host.screen = screen;
  let finish!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { finish = resolve; });
  const probe = vi.spyOn(vcs, "isGitRepo").mockResolvedValue(false).mockReturnValueOnce(pending);
  vi.spyOn(utils, "hasCommit").mockResolvedValue(true);
  const first = svc.orchestrator.context();
  expect(screen).toHaveBeenCalledTimes(1);
  expect(svc.orchestrator.context()).toBe(first);
  svc.emit("live");
  await Promise.resolve();
  const second = svc.orchestrator.context();
  expect(screen).toHaveBeenCalledTimes(2);
  expect(probe).toHaveBeenCalledTimes(1);

  svc.emit("workspaces");
  await Promise.resolve();
  const latest = await svc.orchestrator.context();
  expect(latest.workspaces[0].git).toBe(false);
  finish(true);
  for (const ctx of await Promise.all([first, second])) expect(ctx.workspaces[0].git).toBe(true);
  expect(await svc.orchestrator.context()).toBe(latest);
  expect((await svc.orchestrator.context(true)).workspaces[0].git).toBe(false);
  expect(probe).toHaveBeenCalledTimes(2);
});

it("prefetches roots for nested writers, skipping unrelated workspaces", async () => {
  const { svc, place } = setup();
  const sub = path.join(place, "sub");
  fs.mkdirSync(sub);
  execFileSync("git", ["init", "-q", place]);
  const roots = vi.spyOn(worktrees, "repoRoot");
  const parent = svc.addWorkspace(place).workspaces[0];
  const child = svc.addWorkspace(sub).workspaces.find((w) => w.path === sub)!;
  svc.addWorkspace(tempDir());
  const outer = await svc.startShell({ workspaceId: parent.id });
  const inner = await svc.startShell({ workspaceId: child.id });
  expect(roots).not.toHaveBeenCalled();
  svc.live.get(inner.ptyId)!.programEngineId = "argy";
  svc.emit("live");
  await until(() => svc.liveForView().find((s) => s.ptyId === outer.ptyId)?.alsoHere?.[0]?.ptyId === inner.ptyId);
  expect(roots.mock.calls.map(([dir]) => dir).sort()).toEqual([place, sub]);
});

it("skips git status when a launch has no worktree root", async () => {
  const run = vi.spyOn(git, "runGit");
  expect(await vcs.dirtyFiles(tempDir())).toBeNull();
  expect(run).toHaveBeenCalledTimes(1);
  expect(run.mock.calls[0][0]).toContain("--show-toplevel");
});

it("reads engine definitions once per Viby refresh and notices availability changes", () => {
  const { svc, host } = setup();
  svc.saveEngines([{ id: "codex", label: "Codex", bin: "argy", args: [] }, { id: "other", label: "Other", bin: "gone", args: [] }]);
  const reads = vi.spyOn(svc.store, "readEngineRows");
  const resolve = vi.spyOn(host, "resolveBin");
  expect(svc.orchestratorView().engineReady).toBe(true);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(resolve.mock.calls).toEqual([["argy"]]);
  host.resolveBin = () => null;
  expect(svc.orchestratorView().engineReady).toBe(false);
  expect(reads).toHaveBeenCalledTimes(2);
});

it("skips redundant Git commands on plain launches but preserves undo for a newly nested checkout", async () => {
  const { svc, place } = setup();
  const child = path.join(place, "src");
  fs.mkdirSync(child);
  const workspaceId = svc.addWorkspace(child).workspaces[0].id;
  await svc.whenSettled();
  const run = vi.spyOn(git, "runGit");
  const launch = () => svc.startEngine({ workspaceId, engineId: "argy" });
  const plain = await launch();
  expect(await svc.dirtyAtStart.get(plain.runId)).toBeNull();
  expect(run).not.toHaveBeenCalled();

  execFileSync("git", ["init", "-q", place]);
  fs.writeFileSync(path.join(child, "notes"), "before launch");
  const fresh = await launch();
  const files = await svc.dirtyAtStart.get(fresh.runId);
  expect(files?.root).toBe(place);
  expect(files?.has("src/notes")).toBe(true);
  expect(run.mock.calls.some(([args]) => args.includes("write-tree"))).toBe(true);

  vi.spyOn(vcs, "gitMetadataHint").mockResolvedValue(null);
  run.mockClear();
  const uncertain = await launch();
  expect((await svc.dirtyAtStart.get(uncertain.runId))?.root).toBe(place);
  expect(run.mock.calls.some(([args]) => args.includes("write-tree"))).toBe(true);
});
