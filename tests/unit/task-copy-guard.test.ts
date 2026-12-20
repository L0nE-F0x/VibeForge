import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { setup as setupService, started } from "./fixtures/service-harness.js";

// A task's copy is applied or discarded one thing at a time, a task deleted meanwhile isn't
// written back, and an Undo that can't put an old copy back keeps its files and says where.

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" }).toString();
}

/** A task that ran once in its own copy and changed a.txt there. */
async function taskWithCopy() {
  const ctx = setupService();
  git(ctx.place, "init", "-q");
  fs.writeFileSync(path.join(ctx.place, "a.txt"), "one\n");
  git(ctx.place, "add", "-A");
  git(ctx.place, "commit", "-qm", "init");
  const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
  const agent = ctx.svc.saveAgent({ name: "Builder", brief: "Build", engine: "argy", places: [ctx.place] });
  const task = ctx.svc.saveTask({ title: "Fix it", body: "Edit a.txt", agentId: agent.id, workspaceId: ws.id, isolated: true });
  const run = started(await ctx.svc.executeTask(task.id));
  await ctx.exit(run.ptyId);
  const copy = ctx.svc.listTasks().find((item) => item.id === task.id)?.copy;
  if (!copy) throw new Error("no copy");
  fs.writeFileSync(path.join(copy.path, "a.txt"), "two\n");
  return { ctx, task, copy };
}

const BUSY = "Wait for this task's Apply or Discard to finish.";

describe("one Apply or Discard of a task's copy at a time", () => {
  it("turns away Discard, a second Apply, Execute, Continue and delete while Apply runs", async () => {
    const { ctx, task, copy } = await taskWithCopy();
    const applying = ctx.svc.applyTaskCopy(task.id);
    await expect(ctx.svc.discardTaskCopy(task.id)).rejects.toThrow(BUSY);
    await expect(ctx.svc.applyTaskCopy(task.id)).rejects.toThrow(BUSY);
    await expect(ctx.svc.continueTask(task.id)).rejects.toThrow(BUSY);
    await expect(ctx.svc.executeTask(task.id)).rejects.toThrow(BUSY);
    await expect(ctx.svc.deleteTask(task.id)).rejects.toThrow(BUSY);
    const result = await applying;
    expect(result.files).toEqual(["a.txt"]);
    expect(fs.readFileSync(path.join(ctx.place, "a.txt"), "utf8")).toBe("two\n");
    expect(fs.existsSync(copy.path)).toBe(false);
    expect(ctx.spawns).toHaveLength(1);
    // Once it is done, the task is free again.
    expect(ctx.svc.listTasks().find((item) => item.id === task.id)?.status).toBe("done");
  });

  it("turns away Apply while Discard runs, and lets it go once Discard is done", async () => {
    const { ctx, task } = await taskWithCopy();
    const discarding = ctx.svc.discardTaskCopy(task.id);
    await expect(ctx.svc.applyTaskCopy(task.id)).rejects.toThrow(BUSY);
    await discarding;
    await expect(ctx.svc.applyTaskCopy(task.id)).rejects.toThrow("This task has no separate copy.");
  });

  it("doesn't write back a task whose file went while Apply ran", async () => {
    const { ctx, task } = await taskWithCopy();
    const file = path.join(ctx.configRoot, "tasks", `${task.id}.yaml`);
    expect(fs.existsSync(file)).toBe(true);
    const applying = ctx.svc.applyTaskCopy(task.id);
    // Deleted on another computer and synced here, say.
    fs.rmSync(file);
    await applying;
    expect(fs.existsSync(file)).toBe(false);
    expect(ctx.svc.listTasks().some((item) => item.id === task.id)).toBe(false);
  });
});

describe("Undo of Discard after the task ran again", () => {
  it("keeps the old copy's files beside the new copy and says where they are", async () => {
    const { ctx, task, copy } = await taskWithCopy();
    fs.writeFileSync(path.join(copy.path, "notes.md"), "the old copy's notes\n");
    const deleted = await ctx.svc.discardTaskCopy(task.id);
    const run = started(await ctx.svc.executeTask(task.id));
    await ctx.exit(run.ptyId);
    const fresh = ctx.svc.listTasks().find((item) => item.id === task.id)?.copy;
    expect(fresh?.path).toBe(copy.path);
    expect(fs.existsSync(path.join(copy.path, "notes.md"))).toBe(false);

    ctx.svc.undoDelete(deleted.undo);
    const asides = fs.readdirSync(path.dirname(copy.path)).filter((name) => name.startsWith(`${path.basename(copy.path)}.kept-`));
    expect(asides).toHaveLength(1);
    const at = path.join(path.dirname(copy.path), asides[0]);
    expect(fs.readFileSync(path.join(at, "notes.md"), "utf8")).toBe("the old copy's notes\n");
    expect(fs.readFileSync(path.join(at, "a.txt"), "utf8")).toBe("two\n");
    expect(ctx.notes.at(-1)).toMatchObject({ title: "Fix it", body: `The copy couldn't go back to its folder, as a new copy is there now. Its files are in ${at}.` });
    // The new copy is still the task's.
    expect(ctx.svc.listTasks().find((item) => item.id === task.id)?.copy?.path).toBe(copy.path);
    fs.rmSync(at, { recursive: true, force: true });
  });
});
