import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentIn, INTERVAL, setup, started, tempDir, until } from "./fixtures/service-harness.js";

// The service calls the window and the phone page make that service.test.ts doesn't reach.

const clock = () => {
  let at = Date.parse("2026-10-01T09:00:00Z");
  return { now: () => new Date(at), pass: (ms: number) => (at += ms) };
};

describe("workspaces", () => {
  it("persists mute on just one workspace and uses its current setting when runs finish", async () => {
    const ctx = setup();
    ctx.svc.addWorkspace(ctx.place);
    const [first, other] = ctx.svc.addWorkspace(tempDir()).workspaces;
    const agent = await agentIn(ctx);
    const task = ctx.svc.saveTask({ title: "Tidy", agentId: agent.id, workspaceId: first.id });
    const run = started(await ctx.svc.executeTask(task.id));
    const parallel = await ctx.svc.startEngine({ workspaceId: other.id, engineId: "argy" });
    ctx.svc.updateWorkspace(first.id, { muted: true });
    ctx.svc.updateWorkspace(first.id, { name: "Quiet" });
    const saved = () => JSON.parse(fs.readFileSync(path.join(ctx.configRoot, "workspaces.json"), "utf8")).workspaces;
    expect(saved()).toEqual([{ ...first, name: "Quiet", muted: true }, other]);
    expect(ctx.svc.getSettings().notify).toBe(true);

    const proposals: string[] = [];
    ctx.host.memoryProposed = (item) => proposals.push(item.note);
    expect(ctx.svc.rememberFromPty({ fromPty: run.ptyId, text: "Run tests with npm test." })).toMatchObject({ ok: true, waiting: 1 });
    expect(proposals).toEqual([]);
    await ctx.exit(run.ptyId, 1);
    expect(ctx.svc.listTasks()[0].status).toBe("review");
    expect(ctx.notes).toEqual([]);
    await ctx.exit(parallel.ptyId);
    expect(ctx.ended).toEqual([{ runId: parallel.runId, origin: "code", outcome: "ok" }]);

    const again = started(await ctx.svc.executeTask(task.id));
    ctx.svc.updateWorkspace(first.id, { muted: false });
    expect(saved()).toEqual([{ ...first, name: "Quiet" }, other]);
    await ctx.exit(again.ptyId);
    expect(ctx.notes).toEqual([expect.objectContaining({ runId: again.runId })]);
    expect(ctx.ended.at(-1)).toEqual({ runId: again.runId, origin: "task", outcome: "ok" });
    ctx.svc.close();
  });

  it("reorders, renames and selects workspaces", () => {
    const ctx = setup();
    const second = tempDir();
    ctx.svc.addWorkspace(ctx.place);
    const [first, other] = ctx.svc.addWorkspace(second).workspaces;
    expect(ctx.svc.moveWorkspace(other.id, 0).workspaces.map((item) => item.id)).toEqual([other.id, first.id]);
    const renamed = ctx.svc.updateWorkspace(first.id, { name: "  Notes  ", dockUrl: "http://localhost:5173" }).workspaces.find((item) => item.id === first.id);
    expect(renamed).toMatchObject({ name: "Notes", dockUrl: "http://localhost:5173" });
    ctx.svc.selectWorkspace(first.id);
    expect(ctx.svc.listWorkspaces().lastWorkspaceId).toBe(first.id);
    ctx.svc.close();
  });

  it("says when another workspace is the last one opened, so Home's Resume names it, and not when it is the same", async () => {
    const ctx = setup();
    ctx.svc.addWorkspace(ctx.place);
    const [first] = ctx.svc.addWorkspace(tempDir()).workspaces;
    await new Promise((resolve) => setImmediate(resolve));
    const heard: string[] = [];
    ctx.svc.onChange((topics) => heard.push(...topics));
    ctx.svc.selectWorkspace(first.id);
    await until(() => heard.includes("workspaces"));
    heard.length = 0;
    ctx.svc.selectWorkspace(first.id);
    await new Promise((resolve) => setImmediate(resolve));
    expect(heard).toEqual([]);
    ctx.svc.close();
  });

  it("stops its Code terminals and forgets its layout when a workspace is removed", async () => {
    const ctx = setup();
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const code = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    ctx.svc.saveLayout(workspace.id, { kind: "pane", id: "a", launch: { type: "shell" } });
    expect(ctx.svc.getLayout(workspace.id)).not.toBeNull();
    const removed = await ctx.svc.removeWorkspace(workspace.id);
    expect(removed.undo).toEqual(expect.any(String));
    expect(ctx.svc.listWorkspaces().workspaces).toEqual([]);
    expect(ctx.killed).toContain(code.ptyId);
    expect(ctx.svc.getLayout(workspace.id)).toBeNull();
    await until(() => ctx.ended.length === 1);
    await expect(ctx.svc.removeWorkspace(workspace.id)).rejects.toThrow("That workspace is gone.");
    ctx.svc.close();
  });

  it("puts a removed workspace back as it was on Undo: its place, name, browser, layout and selection", async () => {
    const ctx = setup();
    const [second, third] = [tempDir(), tempDir()];
    ctx.svc.addWorkspace(ctx.place);
    ctx.svc.addWorkspace(second);
    const [first, middle, last] = ctx.svc.addWorkspace(third).workspaces;
    ctx.svc.updateWorkspace(middle.id, { name: "Middle one", dockUrl: "http://localhost:5173" });
    ctx.svc.selectWorkspace(middle.id);
    const layout = { kind: "split", dir: "row", ratio: 0.4, a: { kind: "pane", id: "a", launch: { type: "shell" } }, b: { kind: "pane", id: "b", launch: { type: "engine", engineId: "argy" } } } as const;
    ctx.svc.saveLayout(middle.id, layout);
    const before = ctx.svc.listWorkspaces();
    const removed = await ctx.svc.removeWorkspace(middle.id);
    expect(ctx.svc.listWorkspaces().workspaces.map((item) => item.id)).toEqual([first.id, last.id]);
    expect(ctx.svc.listWorkspaces().lastWorkspaceId).not.toBe(middle.id);
    ctx.svc.undoDelete(removed.undo);
    expect(ctx.svc.listWorkspaces()).toEqual(before);
    expect(ctx.svc.getLayout(middle.id)).toEqual(layout);
    expect(() => ctx.svc.undoDelete(removed.undo)).toThrow("It is too late to undo that.");
    ctx.svc.close();
  });

  it("leaves a task's run in the workspace going when it is removed, and the task finds it again on Undo", async () => {
    const ctx = setup();
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const agent = await agentIn(ctx);
    const task = ctx.svc.saveTask({ title: "Tidy", body: "Tidy up.", agentId: agent.id, workspaceId: workspace.id });
    const run = started(await ctx.svc.executeTask(task.id));
    const removed = await ctx.svc.removeWorkspace(workspace.id);
    expect(ctx.killed).not.toContain(run.ptyId);
    expect(ctx.svc.listTasks()[0].blocker).toBe("missing-workspace");
    ctx.svc.undoDelete(removed.undo);
    expect(ctx.svc.listTasks()[0].blocker).toBeNull();
    expect(ctx.svc.listLive().some((session) => session.ptyId === run.ptyId)).toBe(true);
    ctx.svc.close();
  });

  it("doesn't bring a workspace back over one that took its id, and doesn't add its folder twice", async () => {
    const ctx = setup();
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const first = await ctx.svc.removeWorkspace(workspace.id);
    // The same folder added again by hand: Undo has nothing left to do.
    ctx.svc.addWorkspace(ctx.place);
    ctx.svc.undoDelete(first.undo);
    expect(ctx.svc.listWorkspaces().workspaces).toHaveLength(1);
    // Another folder of the same name took the id meanwhile: Undo says it can't.
    const second = await ctx.svc.removeWorkspace(workspace.id);
    const twin = path.join(tempDir(), path.basename(ctx.place));
    fs.mkdirSync(twin);
    expect(ctx.svc.addWorkspace(twin).workspaces[0].id).toBe(workspace.id);
    expect(() => ctx.svc.undoDelete(second.undo)).toThrow("Another workspace took this one's place meanwhile, so it can't come back.");
    expect(ctx.svc.listWorkspaces().workspaces.map((item) => item.path)).toEqual([twin]);
    ctx.svc.close();
  });
});

describe("chats", () => {
  it("renames a chat, keeps the title for a blank name, and changes a plain chat's engine", async () => {
    const ctx = setup();
    const chat = ctx.svc.createChat({ engine: "argy" });
    expect(ctx.svc.renameChat(chat.id, "  Release notes ").title).toBe("Release notes");
    expect(ctx.svc.renameChat(chat.id, "   ").title).toBe("Release notes");
    expect(ctx.svc.setChatEngine(chat.id, "pasty").engine).toBe("pasty");
    expect(() => ctx.svc.setChatEngine(chat.id, "gone")).toThrow(/not on PATH/);
    const agent = await agentIn(ctx);
    const agentChat = ctx.svc.createChat({ agentId: agent.id });
    expect(() => ctx.svc.setChatEngine(agentChat.id, "pasty")).toThrow(/agent's CLI/);
    ctx.svc.close();
  });

  it("stops a chat's live run", async () => {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const chat = ctx.svc.createChat({ agentId: agent.id });
    const first = await ctx.svc.sendChat(chat.id, "hello");
    await ctx.svc.stopChat(chat.id);
    expect(ctx.killed).toContain(first.ptyId);
    await until(() => ctx.ended.length === 1);
    ctx.svc.close();
  });

  it("starts an agent in a workspace it may use, once, and nowhere else", async () => {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const outside = ctx.svc.addWorkspace(tempDir()).workspaces[1];
    const launched = await ctx.svc.launchAgent(workspace.id, agent.id, "Tidy the notes");
    expect(launched.started).toBe(true);
    expect(ctx.spawns[0].cwd).toBe(ctx.place);
    expect(ctx.spawns[0].argv.join(" ")).toContain("Tidy the notes");
    await expect(ctx.svc.launchAgent(workspace.id, agent.id, null)).rejects.toThrow(/already running/);
    await expect(ctx.svc.launchAgent(outside.id, agent.id, null)).rejects.toThrow(/not allowed/);
    expect(ctx.spawns).toHaveLength(1);
    ctx.svc.close();
  });
});

describe("continuing", () => {
  it("continues a Code run with the CLI's own continue, and the next instruction after it", async () => {
    const ctx = setup();
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const first = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    await ctx.exit(first.ptyId);
    const next = await ctx.svc.continueRun(first.runId, {}, "Now the tests");
    expect(next.runId).not.toBe(first.runId);
    expect(ctx.spawns[1].argv).toContain("--continue");
    expect(ctx.spawns[1].cwd).toBe(ctx.place);
    expect(JSON.stringify(ctx.spawns[1])).toContain("Now the tests");
    expect(ctx.svc.getRun(next.runId).run.continuedFrom).toBe(first.runId);
    // A live run is the one to type into, so there is nothing new to start.
    expect((await ctx.svc.continueRun(next.runId)).ptyId).toBe(next.ptyId);
    expect(ctx.spawns).toHaveLength(2);
    ctx.svc.close();
  });

  it("continues a CLI without a continue flag from its transcript", async () => {
    const ctx = setup();
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const first = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "pasty" });
    await ctx.exit(first.ptyId);
    await ctx.svc.continueRun(first.runId, {}, "Pick it up");
    expect(ctx.spawns[1].argv).not.toContain("--continue");
    expect(JSON.stringify(ctx.spawns[1])).toContain("Pick it up");
    ctx.svc.close();
  });

  it("continues a task as its agent with the next instruction, through the run or the task", async () => {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const task = ctx.svc.saveTask({ title: "Write notes", agentId: agent.id, workspaceId: workspace.id });
    const run = started(await ctx.svc.executeTask(task.id));
    await ctx.exit(run.ptyId);
    const again = await ctx.svc.continueRun(run.runId, {}, "Add a summary");
    expect(again.taskId).toBe(task.id);
    expect(ctx.spawns[1].argv).toContain("--continue");
    expect(JSON.stringify(ctx.spawns[1])).toContain("Add a summary");
    await ctx.exit(again.ptyId);
    await ctx.svc.continueTask(task.id, {}, "And a title");
    expect(JSON.stringify(ctx.spawns[2])).toContain("And a title");
    expect(ctx.svc.listTasks()[0].status).toBe("running");
    ctx.svc.close();
  });
});

describe("tasks", () => {
  it("moves a task between columns, but never into or out of a live run", async () => {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const task = ctx.svc.saveTask({ title: "Write notes", agentId: agent.id, workspaceId: workspace.id });
    expect(ctx.svc.setTaskStatus(task.id, "done").status).toBe("done");
    expect(() => ctx.svc.setTaskStatus(task.id, "running")).toThrow(/Execute/);
    const run = started(await ctx.svc.executeTask(task.id));
    expect(() => ctx.svc.setTaskStatus(task.id, "todo")).toThrow(/Stop the task/);
    await ctx.exit(run.ptyId);
    expect(ctx.svc.setTaskStatus(task.id, "todo").status).toBe("todo");
    expect(() => ctx.svc.setTaskStatus("nope", "done")).toThrow(/no longer exists/);
    ctx.svc.close();
  });
});

describe("routines", () => {
  it("doesn't replay the slots that passed while a routine was paused", async () => {
    const time = clock();
    const ctx = setup({ now: time.now, appStartedAt: new Date(time.now().getTime() - INTERVAL) });
    const agent = await agentIn(ctx);
    const routine = ctx.svc.saveRoutine({ name: "Notes", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "p" });
    ctx.svc.setRoutineEnabled(routine.id, false);
    time.pass(3 * INTERVAL);
    await ctx.svc.tick(time.now());
    expect(ctx.spawns).toHaveLength(0);
    expect(ctx.svc.setRoutineEnabled(routine.id, true).lastFiredAt).toBe(time.now().toISOString());
    await ctx.svc.tick(time.now());
    expect(ctx.spawns).toHaveLength(0);
    time.pass(INTERVAL);
    await ctx.svc.tick(time.now());
    expect(ctx.spawns).toHaveLength(1);
    ctx.svc.close();
  });

  it("lets a waiting routine's slot go when its wait is cancelled", async () => {
    const time = clock();
    const ctx = setup({ now: time.now, appStartedAt: new Date(time.now().getTime() - INTERVAL) });
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const busy = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    ctx.svc.onPtyActivity(busy.ptyId, true);
    const routine = ctx.svc.saveRoutine({ name: "Notes", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "p" });
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(routine.id)!, lastFiredAt: new Date(time.now().getTime() - 2 * INTERVAL).toISOString() });
    await ctx.svc.tick(time.now());
    expect(ctx.svc.listRoutines()[0].waiting).not.toBeNull();

    ctx.svc.cancelRoutineWait(routine.id);
    expect(ctx.svc.listRoutines()[0].waiting).toBeNull();
    await ctx.exit(busy.ptyId);
    await ctx.svc.checkWaiting();
    await ctx.svc.tick(time.now());
    expect(ctx.spawns).toHaveLength(1);
    ctx.svc.close();
  });

  it("previews the next times of a schedule, and says when one isn't valid", () => {
    const ctx = setup();
    const preview = ctx.svc.previewSchedule({ kind: "cron", expr: "0 9 * * 1-5" });
    expect(preview.valid).toBe(true);
    expect(preview.next).toHaveLength(3);
    expect(ctx.svc.previewSchedule({ kind: "cron", expr: "not cron" }).valid).toBe(false);
    ctx.svc.close();
  });

  it("handles delayed routine failures after waiting for a folder", async () => {
    const time = clock();
    const ctx = setup({ now: time.now, appStartedAt: new Date(time.now().getTime() - INTERVAL) });
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const busy = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    ctx.svc.onPtyActivity(busy.ptyId, true);

    const manual = ctx.svc.saveRoutine({ name: "Manual", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "m" });
    const scheduled = ctx.svc.saveRoutine({ name: "Scheduled", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "s" });
    const slotAt = new Date(Math.floor(time.now().getTime() / INTERVAL) * INTERVAL).toISOString();
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(scheduled.id)!, lastFiredAt: new Date(time.now().getTime() - 2 * INTERVAL).toISOString() });

    await ctx.svc.runRoutineNow(manual.id);
    await ctx.svc.tick(time.now());
    expect(ctx.svc.listRoutines().every((r) => r.waiting !== null)).toBe(true);

    // Make the agent's CLI disappear from PATH while both queued routines are waiting.
    const origResolveBin = ctx.host.resolveBin;
    ctx.host.resolveBin = () => null;
    await ctx.exit(busy.ptyId);
    await ctx.svc.checkWaiting();

    expect(ctx.svc.store.getRoutine(scheduled.id)!.lastFiredAt).toBe(slotAt);
    expect(ctx.notes.some((n) => n.title === "Manual")).toBe(true);
    expect(ctx.svc.store.queryRuns({ routineId: scheduled.id })).toHaveLength(1);

    // Also test a scheduled wait whose spawn fails after creating the run record.
    ctx.host.resolveBin = origResolveBin;
    const busy2 = await ctx.svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    ctx.svc.onPtyActivity(busy2.ptyId, true);
    time.pass(INTERVAL);
    await ctx.svc.tick(time.now());
    ctx.host.spawn = async () => {
      throw new Error("spawn failed");
    };
    await ctx.exit(busy2.ptyId);
    await ctx.svc.checkWaiting();
    expect(ctx.svc.store.getRoutine(scheduled.id)!.lastFiredAt).toBe(new Date(Math.floor(time.now().getTime() / INTERVAL) * INTERVAL).toISOString());
    ctx.svc.close();
  });
});
