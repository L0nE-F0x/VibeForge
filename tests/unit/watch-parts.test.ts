import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyCopyFiles, copyBranch, copyPatch, createCopy, type ApplyOptions } from "../../src/core/worktrees.js";
import { normalizeWatchSettings, WATCH_PER_HOUR } from "../../src/shared/watch.js";
import { fakeClis, fakeClock, type World } from "./fixtures/fake-clis.js";
import { finish, MINUTE, open, reopen, SECOND, type Opened } from "./fixtures/message-clis.js";
import { hours, planner, watch } from "./fixtures/watch-clis.js";
import { setup, tempDir } from "./fixtures/service-harness.js";

// What a watch leans on elsewhere: bringing a copy in only when nothing is left to sort out, a run
// found again under the one that goes on with it, the CLIs that are opened again without asking,
// and its settings.

const night = () => fakeClis({ clock: fakeClock("2026-10-01T22:00:00Z") });

/** A turn, so that there is a session to go on with. */
async function works(w: World, one: Opened): Promise<void> {
  w.type(one.pty, "Build the search page.\r");
  await w.pass(5 * SECOND);
  await finish(w, one);
}

describe("bringing a copy in with nobody there to sort anything out", () => {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
  const write = (root: string, texts: Record<string, string>) => {
    for (const [name, text] of Object.entries(texts)) fs.writeFileSync(path.join(root, name), text);
  };
  const files = (root: string) => Object.fromEntries(fs.readdirSync(root).filter((name) => name !== ".git").sort().map((name) => [name, fs.readFileSync(path.join(root, name), "utf8")]));

  /** A repository with these files, a copy of it, and what was changed in each since. */
  async function changed(before: Record<string, string>, inCopy: Record<string, string>, inWorkspace: Record<string, string> = {}) {
    const [repo, dataRoot] = [tempDir(), tempDir()];
    git(repo, "init", "-q");
    write(repo, before);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "start");
    const copy = await createCopy(repo, path.join(dataRoot, "worktrees", "search"), copyBranch("search"));
    write(copy.path, inCopy);
    write(repo, inWorkspace);
    const patch = await copyPatch(copy, { dataRoot, taskId: "search" });
    return { repo, copy, apply: (options: ApplyOptions = {}) => applyCopyFiles(copy, patch, options) };
  }

  const lines = (...changes: Array<[number, string]>) => Array.from({ length: 12 }, (_, n) => changes.find(([at]) => at === n)?.[1] ?? `line ${n}`).join("\n");

  it("goes in with what the person has changed there meanwhile, as without it", async () => {
    const { repo, apply } = await changed({ "a.txt": lines() }, { "a.txt": lines([1, "search"]), "new.txt": "new\n" }, { "a.txt": lines([10, "mine"]) });
    expect((await apply({ clean: true })).result).toMatchObject({ files: ["a.txt", "new.txt"], conflicts: [], kept: [] });
    expect(files(repo)).toEqual({ "a.txt": lines([1, "search"], [10, "mine"]), "new.txt": "new\n" });
  });

  it.each([true, false])("writes nothing at all when one file clashes, not even the ones that don't (dry run: %s)", async (dryRun) => {
    const { repo, copy, apply } = await changed({ "a.txt": lines(), "b.txt": "b\n" }, { "a.txt": lines([1, "search"]), "b.txt": "b2\n", "new.txt": "new\n" }, { "a.txt": lines([1, "mine"]) });
    const before = { files: files(repo), index: git(repo, "status", "--porcelain") };
    await expect(apply({ clean: true, dryRun })).rejects.toThrow("This copy conflicts with its workspace in a.txt. Nothing was applied.");
    expect({ files: files(repo), index: git(repo, "status", "--porcelain") }).toEqual(before);
    expect(copy.applied).toBeUndefined();
  });

  it("names three of the files that clash, and says that there are more", async () => {
    const names = ["a.txt", "b.txt", "c.txt", "d.txt"];
    const each = (text: string) => Object.fromEntries(names.map((name) => [name, text]));
    const { apply } = await changed(each("one\n"), each("two\n"), each("three\n"));
    await expect(apply({ clean: true })).rejects.toThrow("in a.txt, b.txt, c.txt…. Nothing was applied.");
  });

  it("doesn't go in beside the conflicts that an earlier Apply has left there", async () => {
    const { repo, apply } = await changed({ "a.txt": lines(), "b.txt": "b\n" }, { "a.txt": lines([1, "search"]), "b.txt": "b2\n" }, { "a.txt": lines([1, "mine"]) });
    expect((await apply({ skip: ["b.txt"] })).result.conflicts).toEqual(["a.txt"]);
    const marked = files(repo);
    expect(marked["a.txt"]).toContain("<<<<<<< workspace");
    await expect(apply({ clean: true })).rejects.toThrow("in a.txt. Nothing was applied.");
    expect(files(repo)).toEqual(marked);
  });

  it("nor beside those of another copy, though its own lines would fit", async () => {
    const marks = "<<<<<<< workspace\nmine\n=======\nlist\n>>>>>>> list";
    const { repo, apply } = await changed({ "a.txt": lines() }, { "a.txt": lines([10, "search"]) }, { "a.txt": lines([1, marks]) });
    await expect(apply({ clean: true })).rejects.toThrow("in a.txt. Nothing was applied.");
    expect(files(repo)).toEqual({ "a.txt": lines([1, marks]) });
  });
});

describe("a run that another one goes on with", () => {
  it("is found in the terminal of the last of them, and in none once that is closed", async () => {
    let w = night();
    let one = await open(w, "claude");
    const runs = [one.runId];
    for (let n = 0; n < 2; n += 1) {
      await works(w, one);
      w = await w.restart(MINUTE);
      one = await reopen(w, one, "claude");
      runs.push(one.runId);
    }
    expect(new Set(runs).size).toBe(3);
    const { svc } = w.ctx;
    expect(runs.map((runId) => svc.continuing(runId)?.ptyId)).toEqual([one.pty, one.pty, one.pty]);
    expect(svc.continuing("nobody")).toBeNull();
    w.quit(one.pty);
    await w.pass(SECOND);
    expect(runs.map((runId) => svc.continuing(runId))).toEqual([null, null, null]);
  });

  it("isn't looked for forever in a damaged record that goes on with itself", async () => {
    const w = night();
    const one = await open(w, "claude");
    await works(w, one);
    const { store } = w.ctx.svc;
    store.saveRun({ ...store.getRun(one.runId)!, continuedFrom: one.runId });
    expect(w.ctx.svc.continuing("nobody")).toBeNull();
    expect(w.ctx.svc.continuing(one.runId)?.ptyId).toBe(one.pty);
  });
});

describe("the CLIs a close has cut off", () => {
  it("say which are on the watch: those are opened again without asking, the others are offered", async () => {
    let w = night();
    const [one, other] = [await open(w, "claude"), await open(w, "codex")];
    planner(w);
    watch(w, [one]);
    await works(w, one);
    await works(w, other);
    await hours(w, MINUTE);
    w = await w.restart(MINUTE);
    const watched = async () => Object.fromEntries((await w.ctx.svc.cutOffRuns())?.runs.map((run) => [run.runId, run.watched]) ?? []);
    expect(await watched()).toEqual({ [one.runId]: true, [other.runId]: undefined });
    // Once the watch is over, both are only offered.
    w.ctx.svc.orchestrator.watch.stop();
    expect(await watched()).toEqual({ [one.runId]: undefined, [other.runId]: undefined });
  });
});

describe("the settings of a watch", () => {
  const own = { engine: "", model: "", effort: "", perHour: WATCH_PER_HOUR };

  it.each<[unknown, object]>([
    [null, own],
    ["often", own],
    [[], own],
    [{ engine: 7, model: {}, effort: ["high"], perHour: "20" }, own],
    [{ engine: " codex ", model: " gpt-6 ", effort: " High ", perHour: 4 }, { engine: "codex", model: "gpt-6", effort: "high", perHour: 4 }],
    // A model and an effort are a CLI's own.
    [{ engine: "", model: "gpt-6", effort: "high" }, own],
    [{ engine: "codex", effort: "as high as it goes" }, { engine: "codex" }],
    [{ perHour: 0 }, { perHour: 1 }],
    [{ perHour: -5 }, { perHour: 1 }],
    [{ perHour: 2.6 }, { perHour: 3 }],
    [{ perHour: 1000 }, { perHour: 30 }],
    [{ perHour: Number.NaN }, own],
  ])("make sense whatever the file says (%j)", (raw, settings) => {
    expect(normalizeWatchSettings(raw)).toEqual({ ...own, ...settings });
  });

  it("stay as they were when somebody saves Viby's other settings without them, and over a restart", () => {
    const ctx = setup();
    const mine = { engine: "codex", model: "gpt-6", effort: "high", perHour: 4 };
    const { watch: _unset, ...others } = ctx.svc.getSettings().orchestrator;
    ctx.svc.saveSettings({ orchestrator: { ...others, watch: mine } });
    expect(ctx.svc.getSettings().orchestrator.watch).toEqual(mine);
    ctx.svc.saveSettings({ orchestrator: { ...others, terse: false } });
    ctx.svc.saveSettings({ quotaAlerts: false });
    expect(ctx.svc.getSettings().orchestrator).toMatchObject({ terse: false, watch: mine });
    ctx.svc.close();
    const next = setup({ configRoot: ctx.configRoot, dataRoot: ctx.dataRoot });
    expect(next.svc.getSettings().orchestrator).toMatchObject({ terse: false, watch: mine });
    next.svc.close();
  });
});
