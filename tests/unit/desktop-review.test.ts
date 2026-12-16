import { describe, expect, it } from "vitest";
import { runPaths, transcriptEnd } from "../../src/ui/components/RunDetail.js";
import { runOutcome } from "../../src/ui/components/ui.js";
import { t } from "../../src/ui/i18n/index.js";
import { homeReviewRoute } from "../../src/ui/state.js";

describe("returning to work", () => {
  const task = { id: "latest", taskId: "docs", origin: "task", status: "exited" } as const;
  const review = new Map([["docs", task.id]]);

  it("opens only the latest finished result of a task still in Review in Tasks", () => {
    expect(homeReviewRoute(task, review)).toEqual({ view: "tasks", taskId: "docs" });
    expect(homeReviewRoute({ ...task, id: "older" }, review)).toEqual({ view: "runs", runId: "older" });
    for (const item of [{ ...task, taskId: null }, { ...task, origin: "routine" }, { ...task, status: "running" }] as const) {
      expect(homeReviewRoute(item, review)).toEqual({ view: "runs", runId: task.id });
    }
    expect(homeReviewRoute(task, new Map())).toEqual({ view: "runs", runId: task.id });
  });

  it("uses the result, including nonzero exits and questions, for both compact and full status", () => {
    expect(runOutcome({ status: "exited", exitCode: 1, result: "failed" }, t)).toEqual({ tone: "bad", label: "Exit 1" });
    expect(runOutcome({ status: "exited", exitCode: 0 }, t).tone).toBe("ok");
    expect(runOutcome({ status: "exited", result: "timeout" }, t)).toEqual({ tone: "bad", label: "Timed out" });
    expect(runOutcome({ status: "exited", result: "cutoff" }, t).tone).toBe("bad");
    expect(runOutcome({ status: "running", result: "question" }, t)).toEqual({ tone: "warn", label: "Needs answer" });
    expect(runOutcome({ status: "stopped" }, t).tone).toBe("warn");
    expect(runOutcome({ status: "running" }, t).tone).toBe("accent");
  });

  it("bounds both the number of lines and the length of a long final line", () => {
    expect(transcriptEnd("  ")).toBe("");
    expect(transcriptEnd("x".repeat(5000))).toHaveLength(4000);
    const lines = Array.from({ length: 42 }, (_, i) => String(i));
    expect(transcriptEnd(lines.join("\n") + "\n\n")).toBe(lines.slice(-16).join("\n"));
  });

  it("shows only the recorded short status, preserving spaces and renames", () => {
    expect(runPaths("git status --short\n M notes.md\n?? a folder/\nR  old -> new\n\ngit diff --stat\n 1 file changed")).toEqual([
      " M notes.md", "?? a folder/", "R  old -> new",
    ]);
    expect(runPaths("git status --short\nfatal: unable to read")).toEqual([]);
    expect(runPaths("not a git repo")).toEqual([]);
  });
});
