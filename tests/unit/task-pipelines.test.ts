import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamService } from "../../src/core/team-service.js";
import {
  checklistProgress,
  normalizeChecklist,
  taskBlockerState,
  topologicalTaskOrder,
  wouldCreateTaskCycle,
} from "../../src/shared/task-graph.js";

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

describe("task-graph shared DAG & checklist helpers", () => {
  it("detects direct and transitive dependency cycles and ignores deleted deps", () => {
    const tasks = [
      { id: "a", title: "A", status: "todo", blockedBy: [] },
      { id: "b", title: "B", status: "todo", blockedBy: ["a"] },
      { id: "c", title: "C", status: "todo", blockedBy: ["b"] },
    ];
    expect(wouldCreateTaskCycle("a", "a", tasks)).toBe(true);
    expect(wouldCreateTaskCycle("a", "b", tasks)).toBe(true);
    expect(wouldCreateTaskCycle("a", "c", tasks)).toBe(true);
    expect(wouldCreateTaskCycle("c", "a", tasks)).toBe(false);

    const ordered = topologicalTaskOrder([tasks[2], tasks[1], tasks[0]]);
    expect(ordered.map((t) => t.id)).toEqual(["a", "b", "c"]);

    const byId = new Map(tasks.map((t) => [t.id, t]));
    expect(taskBlockerState({ blockedBy: ["a", "deleted-id"] }, byId)).toEqual({
      blocked: true,
      pendingIds: ["a"],
      pendingTitles: ["A"],
    });
  });

  it("normalizes checklists and computes progress", () => {
    const items = normalizeChecklist([
      "  Write tests  ",
      { id: "c2", text: "Run lint", done: true },
      { id: "c3", text: "   ", done: false },
    ]);
    expect(items).toEqual([
      { id: "chk-1", text: "Write tests", done: false },
      { id: "c2", text: "Run lint", done: true },
    ]);
    expect(checklistProgress(items)).toEqual({ done: 1, total: 2 });
  });
});

describe("TaskDesk pipelines, checklists, upstream context handoff, and clearDone", () => {
  function makeService(root: string) {
    const configRoot = path.join(root, "config");
    const dataRoot = path.join(root, "data");
    const wsDir = path.join(root, "repo");
    fs.mkdirSync(configRoot, { recursive: true });
    fs.mkdirSync(dataRoot, { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    let nextPty = 1;
    const spawned: Array<{ cwd: string; pasteInput: string | null; argv: string[] }> = [];
    const svc = new TeamService({
      configRoot,
      dataRoot,
      home: root,
      appStartedAt: new Date("2026-12-20T00:00:00Z"),
      now: () => new Date("2026-12-20T01:00:00Z"),
      host: {
        spawn: async (req) => {
          spawned.push({ cwd: req.cwd, pasteInput: req.pasteInput, argv: req.argv });
          return { ptyId: `pty-${nextPty++}`, pid: 22222 };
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
    const ws = svc.addWorkspace(wsDir).workspaces[0];
    const agent = svc.saveAgent({ name: "Builder", engine: "claude", brief: "Ship cleanly", places: [wsDir] });
    return { svc, ws, agent, spawned };
  }

  it("never auto-starts un-armed downstream tasks, rejects cycles, auto-starts armed queuedOnDeps tasks and injects upstream + checklist context", async () => {
    const root = mkTmp("vf-task-pipe-");
    const { svc, ws, agent, spawned } = makeService(root);
    try {
      const upstream = svc.saveTask({
        title: "Build schema",
        body: "Create DB tables",
        agentId: agent.id,
        workspaceId: ws.id,
      });
      const downstream = svc.saveTask({
        title: "Build API",
        body: "Expose endpoints",
        agentId: agent.id,
        workspaceId: ws.id,
        blockedBy: [upstream.id],
        checklist: [
          { id: "c1", text: "Add unit tests", done: false },
          { id: "c2", text: "Pass typecheck", done: true },
        ],
      });

      expect(downstream.depBlocked?.pendingIds).toEqual([upstream.id]);
      expect(downstream.queuedOnDeps).toBeUndefined();

      // Reject cyclic dependency
      expect(() => svc.saveTask({ id: upstream.id, blockedBy: [downstream.id] })).toThrow(/cycle/i);

      // Toggle checklist item
      const toggled = svc.toggleTaskChecklistItem(downstream.id, "c1", true);
      expect(toggled.checklist?.find((item) => item.id === "c1")?.done).toBe(true);

      // Arm downstream task explicitly
      const armed = await svc.setTaskQueuedOnDeps(downstream.id, true);
      expect("queuedOnDeps" in armed && armed.queuedOnDeps).toBe(true);
      expect(spawned.length).toBe(0);

      // Completing upstream triggers downstream automatically and disarms queuedOnDeps
      svc.setTaskStatus(upstream.id, "done");
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(spawned.length).toBe(1);
      const afterDownstream = svc.listTasks().find((t) => t.id === downstream.id)!;
      expect(afterDownstream.status).toBe("running");
      expect(afterDownstream.queuedOnDeps).toBeUndefined();

      const promptBlob = spawned[0].argv.join(" ") + "\n" + (spawned[0].pasteInput ?? "");
      expect(promptBlob).toContain("## Acceptance checklist");
      expect(promptBlob).toContain("- [x] Add unit tests");
      expect(promptBlob).toContain("## Completed upstream tasks");
      expect(promptBlob).toContain("Build schema");

      // Clear Done removes upstream and supports Undo
      const cleared = await svc.clearDoneTasks();
      expect(svc.listTasks().some((t) => t.id === upstream.id)).toBe(false);
      svc.undoDelete(cleared.undo);
      expect(svc.listTasks().some((t) => t.id === upstream.id)).toBe(true);
    } finally {
      await svc.close();
    }
  });
});
