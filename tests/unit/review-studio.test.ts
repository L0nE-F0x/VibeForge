import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readFileLinesAsync } from "../../src/core/files.js";
import { TeamService } from "../../src/core/team-service.js";
import {
  computeIntralineSegments,
  formatReviewNotes,
  intralineMapForUnified,
  pairSplitRows,
  parseFileDiff,
  parseHunkHeader,
} from "../../src/shared/review.js";

const tmpDirs: string[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Review Studio shared diff utilities", () => {
  it("computes prefix/suffix intraline segments and skips identical or unrelated lines", () => {
    const segs = computeIntralineSegments("const count = 10;", "const count = 25;");
    expect(segs).toEqual({
      oldSegments: [
        { text: "const count = ", changed: false },
        { text: "10", changed: true },
        { text: ";", changed: false },
      ],
      newSegments: [
        { text: "const count = ", changed: false },
        { text: "25", changed: true },
        { text: ";", changed: false },
      ],
    });
    expect(computeIntralineSegments("same", "same")).toBeNull();
    expect(computeIntralineSegments("abc", "xyz")).toBeNull();
    expect(computeIntralineSegments("a".repeat(900), "b".repeat(900))).toBeNull();
  });

  it("pairs unified diff rows into side-by-side split rows and computes unified intraline maps", () => {
    const raw = [
      "diff --git a/app.ts b/app.ts",
      "--- a/app.ts",
      "+++ b/app.ts",
      "@@ -1,4 +1,5 @@",
      " const a = 1;",
      "-const b = 12;",
      "+const b = 20;",
      "+const c = 3;",
      " export { a, b };",
    ].join("\n");
    const rows = parseFileDiff(raw);
    expect(parseHunkHeader("@@ -1,4 +1,5 @@")).toEqual({ oldStart: 1, oldCount: 4, newStart: 1, newCount: 5 });

    const intra = intralineMapForUnified(rows);
    expect(intra.get(2)?.some((s) => s.changed && s.text === "12")).toBe(true);
    expect(intra.get(3)?.some((s) => s.changed && s.text === "20")).toBe(true);

    const split = pairSplitRows(rows);
    expect(split[0]).toMatchObject({ kind: "hunk", oldStart: 1, newStart: 1 });
    expect(split[1]).toMatchObject({ kind: "pair", left: { kind: "ctx", lineNo: 1 }, right: { kind: "ctx", lineNo: 1 } });
    expect(split[2]).toMatchObject({ kind: "pair", left: { kind: "del", lineNo: 2 }, right: { kind: "add", lineNo: 2 } });
    expect(split[2].kind === "pair" && split[2].rightSegments?.some((s) => s.changed && s.text === "20")).toBe(true);
    expect(split[3]).toMatchObject({ kind: "pair", left: null, right: { kind: "add", lineNo: 3 } });
  });

  it("formats multi-line range review notes with start-end range", () => {
    const out = formatReviewNotes(
      [{ id: "n1", path: "src/app.ts", line: 12, endLine: 18, side: "new", code: "if (ready) {", body: "Guard against null" }],
      ["src/app.ts"],
      "/repo",
    );
    expect(out).toContain("- src/app.ts:12-18 (`if (ready) {`)");
    expect(out).toContain("  Guard against null");
  });
});

describe("readFileLinesAsync", () => {
  it("reads bounded slices, blocks protected paths and rejects binary files", async () => {
    const dir = mkTmp("vf-lines-");
    const textFile = path.join(dir, "sample.ts");
    fs.writeFileSync(textFile, Array.from({ length: 50 }, (_, i) => `line-${i + 1}`).join("\n"));

    const slice = await readFileLinesAsync(textFile, 10, 14, [], dir);
    expect(slice.totalLines).toBe(50);
    expect(slice.hasMore).toBe(true);
    expect(slice.lines).toEqual([
      { line: 10, text: "line-10" },
      { line: 11, text: "line-11" },
      { line: 12, text: "line-12" },
      { line: 13, text: "line-13" },
      { line: 14, text: "line-14" },
    ]);

    const secretFile = path.join(dir, ".env");
    fs.writeFileSync(secretFile, "SECRET=123\n");
    const blocked = await readFileLinesAsync(secretFile, 1, 5, [".env*"], dir);
    expect(blocked.blocked).toBe(true);
    expect(blocked.lines).toEqual([]);

    const binFile = path.join(dir, "data.bin");
    fs.writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const binRes = await readFileLinesAsync(binFile, 1, 5, [], dir);
    expect(binRes.lines).toEqual([]);
  });
});

describe("Routine copyDiff, partial apply, cwd targeting, and chat launch options", () => {
  function initRepo(dir: string) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    fs.writeFileSync(path.join(dir, "a.txt"), "hello\n");
    fs.writeFileSync(path.join(dir, "b.txt"), "world\n");
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  }

  function makeService(root: string) {
    const configRoot = path.join(root, "config");
    const dataRoot = path.join(root, "data");
    fs.mkdirSync(configRoot, { recursive: true });
    fs.mkdirSync(dataRoot, { recursive: true });
    let nextPty = 1;
    const spawned: Array<{ cwd: string; argv: string[] }> = [];
    const svc = new TeamService({
      configRoot,
      dataRoot,
      home: root,
      appStartedAt: new Date("2026-12-20T00:00:00Z"),
      now: () => new Date("2026-12-20T01:00:00Z"),
      host: {
        spawn: async (req) => {
          spawned.push({ cwd: req.cwd, argv: req.argv });
          return { ptyId: `pty-${nextPty++}`, pid: 12345 };
        },
        send: async () => undefined,
        kill: async () => undefined,
        record: async () => undefined,
        resolveBin: () => "/usr/bin/true",
        notify: () => undefined,
        snapshotGit: async () => "",
        gitHead: async () => null,
      },
    });
    return { svc, spawned };
  }

  it("keeps the routine copy exclusively available to Apply until it finishes", async () => {
    const root = mkTmp("vf-routine-review-");
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo);
    initRepo(repo);
    const { svc, spawned } = makeService(root);
    try {
      const agent = svc.saveAgent({ name: "Builder", engine: "claude", brief: "Test", places: [repo] });
      const { id } = svc.saveRoutine({
        name: "Nightly", agentId: agent.id, schedule: { kind: "every", minutes: 60 }, prompt: "Check", isolated: true,
      });
      const run = await svc.runRoutineNow(id);
      if (!("ptyId" in run)) throw new Error("Expected a run");
      await svc.onPtyExit(run.ptyId, 0, null);
      fs.writeFileSync(path.join(spawned[0].cwd, "a.txt"), "edited\n");

      // In the same turn, before the first Git operation can resolve.
      const [apply, second, discard, start, remove] = await Promise.allSettled([
        svc.applyRoutineCopy(id), svc.applyRoutineCopy(id), svc.discardRoutineCopy(id), svc.runRoutineNow(id), svc.deleteRoutine(id),
      ]);
      expect([second, discard, start, remove].map((result) => result.status)).toEqual(Array(4).fill("rejected"));
      expect(apply).toMatchObject({ status: "fulfilled", value: { files: ["a.txt"] } });
      expect(fs.readFileSync(path.join(repo, "a.txt"), "utf8")).toBe("edited\n");
      expect(svc.store.getRoutine(id)?.copy).toBeNull();
      expect(spawned).toHaveLength(1);
      expect(await svc.runRoutineNow(id)).toHaveProperty("ptyId");
    } finally {
      await svc.close();
    }
  });

  it("supports routine.cwd selection from agent.places, copyDiff, and partial applyCopy with skip", async () => {
    const root = mkTmp("vf-routine-studio-");
    const repo1 = path.join(root, "repo1");
    const repo2 = path.join(root, "repo2");
    fs.mkdirSync(repo1);
    fs.mkdirSync(repo2);
    initRepo(repo1);
    initRepo(repo2);

    const { svc, spawned } = makeService(root);
    try {
      const agent = svc.saveAgent({
        name: "Builder",
        engine: "claude",
        brief: "Ship cleanly",
        places: [repo1, repo2],
        model: "sonnet",
        effort: "high",
        cliMode: "plan",
      });
      expect(agent.model).toBe("sonnet");
      expect(agent.effort).toBe("high");
      expect(agent.cliMode).toBe("plan");

      const routine = svc.saveRoutine({
        name: "Nightly Repo2",
        agentId: agent.id,
        cwd: repo2,
        schedule: { kind: "every", minutes: 60 },
        prompt: "Check repo2",
        isolated: true,
      });
      expect(routine.cwd).toBe(repo2);

      const launched = await svc.runRoutineNow(routine.id);
      expect("ptyId" in launched).toBe(true);
      const ptyId = "ptyId" in launched ? launched.ptyId : "";
      expect(spawned[0].cwd).toContain("worktrees");
      await svc.onPtyExit(ptyId, 0, null);

      const savedRoutine = svc.listRoutines().find((r) => r.id === routine.id)!;
      expect(savedRoutine.copy?.repo).toBe(repo2);

      // Edit two files in the routine copy, inspect via copyDiff, apply only a.txt skipping b.txt.
      fs.writeFileSync(path.join(savedRoutine.copy!.path, "a.txt"), "hello updated\n");
      fs.writeFileSync(path.join(savedRoutine.copy!.path, "b.txt"), "world updated\n");

      const diff = await svc.routineCopyDiff(routine.id);
      expect(diff.files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
      expect(diff.patch).toContain("hello updated");

      const partial = await svc.applyRoutineCopy(routine.id, ["b.txt"]);
      expect(partial.files).toEqual(["a.txt"]);
      expect(partial.stayed).toBe(1);
      expect(fs.readFileSync(path.join(repo2, "a.txt"), "utf8")).toBe("hello updated\n");
      expect(fs.readFileSync(path.join(repo2, "b.txt"), "utf8")).toBe("world\n");
      // Copy stays because b.txt was skipped.
      expect(svc.listRoutines().find((r) => r.id === routine.id)?.copy).not.toBeNull();
    } finally {
      await svc.close();
    }
  });

  it("persists model, effort, and cliMode on plain chats via createChat and setChatLaunchOptions", async () => {
    const root = mkTmp("vf-chat-launch-");
    const { svc } = makeService(root);
    try {
      const chat = svc.createChat({ engine: "claude", model: "sonnet", effort: "medium", cliMode: "plan" });
      expect(chat.model).toBe("sonnet");
      expect(chat.effort).toBe("medium");
      expect(chat.cliMode).toBe("plan");

      const updated = svc.setChatLaunchOptions(chat.id, { model: "opus", effort: "high", cliMode: "acceptEdits" });
      expect(updated.model).toBe("opus");
      expect(updated.effort).toBe("high");
      expect(updated.cliMode).toBe("acceptEdits");
    } finally {
      await svc.close();
    }
  });
});
