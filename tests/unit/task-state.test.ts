import { describe, expect, it } from "vitest";
import type { TaskView } from "../../src/shared/api.js";
import type { DoingView } from "../../src/shared/waits.js";
import { changeBlocks, changedFiles, firstTab, sessionOf, shownTitle, taskMood, taskStage } from "../../src/ui/views/tasks/task-state.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const run = (over: Record<string, unknown> = {}) => ({ id: "r1", status: "exited", exitCode: 0, live: false, ptyId: null, startedAt: iso(NOW - 60_000), endedAt: iso(NOW), ...over }) as unknown as NonNullable<TaskView["lastRun"]>;
const task = (over: Partial<TaskView> = {}) => ({ status: "todo", waiting: null, blocker: null, lastRun: null, runIds: [], ...over }) as TaskView;

describe("what a task is up to", () => {
  it("tells a CLI at work from one that has finished and sits at its prompt", () => {
    const running = task({ status: "running", lastRun: run({ status: "running", live: true, ptyId: "p1" }) });
    const session = { startedAt: iso(NOW - 60_000), working: true, quietAt: null, needsInput: false };
    expect(taskMood(running, session, NOW)).toBe("working");
    expect(taskMood(running, { ...session, working: false, quietAt: iso(NOW - 5000) }, NOW)).toBe("quiet");
    // A question it can't get past: said outright, or by a first screen that never moves.
    expect(taskMood(running, { ...session, needsInput: true }, NOW)).toBe("asking");
    expect(taskMood(running, { ...session, working: false }, NOW)).toBe("asking");
    expect(taskMood(running, { ...session, working: false, startedAt: iso(NOW - 2000) }, NOW)).toBe("working");
    // It asked another CLI, whose answer sets it going again.
    const doing = { doing: "waiting", since: 0, background: 0, waitsFor: [], waitedOnBy: [], ring: [] } satisfies DoingView;
    expect(taskMood(running, { ...session, working: false, quietAt: iso(NOW - 5000), doing }, NOW)).toBe("working");
    // The list of sessions comes a moment after the task does.
    expect(taskMood(running, null, NOW)).toBe("working");
  });

  it("says what stands in the way of one to do, and how one to review ended", () => {
    expect(taskMood(task(), null)).toBe("ready");
    expect(taskMood(task({ blocker: "missing-agent" }), null)).toBe("blocked");
    expect(taskMood(task({ waiting: { behind: [], since: iso(NOW) } as unknown as TaskView["waiting"] }), null)).toBe("queued");
    expect(taskMood(task({ status: "review", lastRun: run() }), null)).toBe("review");
    expect(taskMood(task({ status: "review", lastRun: run({ exitCode: 1 }) }), null)).toBe("wrong");
    // Stopped by a person is not an error, and neither is anything marked done.
    expect(taskMood(task({ status: "review", lastRun: run({ status: "stopped", exitCode: null }) }), null)).toBe("review");
    expect(taskMood(task({ status: "done", lastRun: run({ exitCode: 1 }) }), null)).toBe("done");
  });

  it("finds the session of its last run only while that runs", () => {
    const sessions = [{ ptyId: "p1" }, { ptyId: "p2" }];
    expect(sessionOf({ lastRun: run({ live: true, ptyId: "p2" }) }, sessions)).toBe(sessions[1]);
    expect(sessionOf({ lastRun: run({ live: false, ptyId: "p2" }) }, sessions)).toBeNull();
    expect(sessionOf({ lastRun: null }, sessions)).toBeNull();
  });

  it("opens on the terminal while there is something to watch or answer, and on the outcome after", () => {
    expect(firstTab(taskStage(task()), "ready")).toBe("overview");
    const live = taskStage(task({ status: "running", runIds: ["r1"], lastRun: run({ live: true }) }));
    expect(firstTab(live, "working")).toBe("session");
    expect(firstTab(live, "asking")).toBe("session");
    expect(firstTab(live, "quiet")).toBe("overview");
    expect(firstTab(taskStage(task({ status: "review", runIds: ["r1"], lastRun: run() })), "review")).toBe("overview");
  });
});

describe("a task's title and files as they are shown", () => {
  it("reads a title a CLI wrote as Markdown without its marks", () => {
    expect(shownTitle("# Task: Add save slots")).toBe("Add save slots");
    expect(shownTitle("## Fix `parse()` in **core**")).toBe("Fix parse() in core");
    // A person's own words stay as written.
    expect(shownTitle("Task: tidy up #3")).toBe("Task: tidy up #3");
    expect(shownTitle("#42 crashes")).toBe("#42 crashes");
    expect(shownTitle("# ")).toBe("# ");
  });

  it("lists a patch's files with what happened to each", () => {
    const patch = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,2 @@",
      " same",
      "-old",
      "+new",
      "diff --git a/b.txt b/b.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/b.txt",
      "@@ -0,0 +1,2 @@",
      "+one",
      "+two",
      "",
    ].join("\n");
    expect(changedFiles(patch)).toEqual([
      { path: "src/a.ts", status: "modified", added: 1, removed: 1, binary: false },
      { path: "b.txt", status: "added", added: 2, removed: 0, binary: false },
    ]);
    expect(changedFiles("")).toEqual([]);
  });

  it("draws line counts as blocks that never hide a side", () => {
    expect(changeBlocks(0, 0)).toEqual({ add: 0, del: 0 });
    expect(changeBlocks(1, 0)).toEqual({ add: 1, del: 0 });
    expect(changeBlocks(64, 0)).toEqual({ add: 5, del: 0 });
    expect(changeBlocks(500, 1)).toEqual({ add: 4, del: 1 });
    expect(changeBlocks(1, 500)).toEqual({ add: 1, del: 4 });
  });
});
