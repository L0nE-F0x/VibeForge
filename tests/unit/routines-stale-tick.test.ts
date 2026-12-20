import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { agentIn, INTERVAL, setup, tempDir } from "./fixtures/service-harness.js";

// The scheduler decides each routine in turn, and one routine's start can wait on its folder (or on
// its launch) for a while. What the person does meanwhile must stand: the scheduler only writes its
// own record (routine-state.json), only for routines still there, and decides each from a fresh read.
// Found by the 2026-12-20 audit (M-1, L-6, L-4).

type Ctx = ReturnType<typeof setup>;

/** The folder lock a routine waits on while another CLI starts there: held until released. */
function holdFolder(ctx: Ctx) {
  const turns = (ctx.svc as unknown as { turns: { withFolderLock: (folder: string, job: () => Promise<unknown>) => Promise<unknown> } }).turns;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const held = turns.withFolderLock(ctx.place, () => gate);
  return { held, release };
}

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

/** "A first" is due now; "B second" (daily) has a slot more than two minutes old: a miss. A waits for the folder. */
async function twoRoutines() {
  const at = Date.parse("2026-10-01T09:00:30Z");
  const now = () => new Date(at);
  const ctx = setup({ now, appStartedAt: new Date(at - 10 * INTERVAL) });
  const agent = await agentIn(ctx);
  const a = ctx.svc.saveRoutine({ name: "A first", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "p" });
  ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(a.id)!, lastFiredAt: new Date(at - 2 * INTERVAL).toISOString() });
  const b = ctx.svc.saveRoutine({ name: "B second", agentId: agent.id, schedule: { kind: "every", minutes: 1440 }, prompt: "p" });
  ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(b.id)!, lastFiredAt: new Date(at - 3 * 86_400_000).toISOString() });
  return { ctx, agent, a, b, now };
}

describe("a routine changed while a tick waits on another routine's folder", () => {
  it("stays paused, and keeps its new prompt", async () => {
    const { ctx, agent, b, now } = await twoRoutines();
    const lock = holdFolder(ctx);
    await settle();
    const tick = ctx.svc.tick(now());
    await settle();
    ctx.svc.setRoutineEnabled(b.id, false);
    ctx.svc.saveRoutine({ id: b.id, name: "B second", agentId: agent.id, schedule: { kind: "every", minutes: 1440 }, prompt: "new prompt", enabled: false });
    const yaml = fs.readFileSync(ctx.svc.store.pathOf("routine", b.id)!, "utf8");
    lock.release();
    await tick;
    await lock.held;
    const after = ctx.svc.store.getRoutine(b.id)!;
    expect(after.enabled).toBe(false);
    expect(after.prompt).toBe("new prompt");
    // The scheduler never wrote the routine's own file.
    expect(fs.readFileSync(ctx.svc.store.pathOf("routine", b.id)!, "utf8")).toBe(yaml);
    ctx.svc.close();
  });

  it("stays deleted", async () => {
    const { ctx, b, now } = await twoRoutines();
    const lock = holdFolder(ctx);
    await settle();
    const tick = ctx.svc.tick(now());
    await settle();
    await ctx.svc.deleteRoutine(b.id);
    expect(ctx.svc.listRoutines().map((routine) => routine.id)).not.toContain(b.id);
    lock.release();
    await tick;
    await lock.held;
    expect(ctx.svc.store.getRoutine(b.id)).toBeNull();
    expect(ctx.svc.listRoutines().map((routine) => routine.id)).not.toContain(b.id);
    ctx.svc.close();
  });

  it("is not started when it was paused while it waited for its own folder", async () => {
    const at = Date.parse("2026-10-01T09:00:30Z");
    const ctx = setup({ now: () => new Date(at), appStartedAt: new Date(at - 10 * INTERVAL) });
    const agent = await agentIn(ctx);
    const r = ctx.svc.saveRoutine({ name: "Due", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "p" });
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(r.id)!, lastFiredAt: new Date(at - 2 * INTERVAL).toISOString() });
    const lock = holdFolder(ctx);
    await settle();
    const tick = ctx.svc.tick(new Date(at));
    await settle();
    ctx.svc.setRoutineEnabled(r.id, false);
    lock.release();
    await tick;
    await lock.held;
    expect(ctx.spawns).toHaveLength(0);
    expect(ctx.svc.store.getRoutine(r.id)!.enabled).toBe(false);
    ctx.svc.close();
  });
});

describe("one start of a routine at a time", () => {
  it("two overlapping ticks (the clock's and a resume's) start an isolated routine once, with no notice", async () => {
    const at = Date.parse("2026-10-01T09:00:30Z");
    const now = () => new Date(at);
    const ctx = setup({ now, appStartedAt: new Date(at - 10 * INTERVAL) });
    const agent = await agentIn(ctx);
    const repo = tempDir();
    const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q", "-b", "main");
    fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
    git("add", ".");
    git("-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "a");
    const second = ctx.svc.saveAgent({ name: "Isolated", brief: "b", engine: "argy", places: [repo] });
    const q = ctx.svc.saveRoutine({ name: "A first", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "p" });
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(q.id)!, lastFiredAt: new Date(at - 2 * INTERVAL).toISOString() });
    const r = ctx.svc.saveRoutine({ name: "B isolated", agentId: second.id, schedule: { kind: "every", minutes: 5 }, prompt: "p", isolated: true });
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(r.id)!, lastFiredAt: new Date(at - 2 * INTERVAL).toISOString() });
    const lock = holdFolder(ctx);
    await settle();
    const first = ctx.svc.tick(now());
    const second2 = ctx.svc.tick(now());
    await settle(20);
    lock.release();
    const [one, two] = await Promise.all([first, second2]);
    await lock.held;
    expect(two).toBe(one);
    expect(ctx.spawns.filter((spawn) => spawn.cwd !== ctx.place)).toHaveLength(1);
    expect(one.find((result) => result.routineId === r.id)?.error).toBeUndefined();
    // No failed start, so no "finished" notice for a run the other tick made.
    expect(ctx.svc.store.queryRuns({ routineId: r.id, limit: 10 }).filter((run) => run.status === "failed")).toHaveLength(0);
    expect(ctx.notes).toHaveLength(0);
    ctx.svc.close();
  });

  it("Run now pressed twice starts the routine once", async () => {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const r = ctx.svc.saveRoutine({ name: "Twice", agentId: agent.id, schedule: { kind: "every", minutes: 60 }, prompt: "p" });
    const results = await Promise.allSettled([ctx.svc.runRoutineNow(r.id), ctx.svc.runRoutineNow(r.id)]);
    expect(ctx.spawns).toHaveLength(1);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(String(refused.reason)).toContain("The previous run of this routine is still going.");
    ctx.svc.close();
  });

  it("a due slot that fails to spawn is put down to its own run", async () => {
    const at = Date.parse("2026-10-01T09:00:30Z");
    const ctx = setup({ now: () => new Date(at), appStartedAt: new Date(at - 10 * INTERVAL) });
    const agent = await agentIn(ctx);
    const r = ctx.svc.saveRoutine({ name: "Fails", agentId: agent.id, schedule: { kind: "every", minutes: 5 }, prompt: "p" });
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(r.id)!, lastFiredAt: new Date(at - 2 * INTERVAL).toISOString() });
    ctx.host.spawn = async () => {
      throw new Error("no pty");
    };
    const results = await ctx.svc.tick(new Date(at));
    expect(results[0].error).toContain("no pty");
    const runs = ctx.svc.store.queryRuns({ routineId: r.id, limit: 10 });
    // One run: the one the spawn saved, not a second "could not start" record beside it.
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe("failed");
    ctx.svc.close();
  });
});

describe("Undo of a routine copy's Discard after the routine ran again", () => {
  it("keeps the old copy's files beside the new copy and says where they are", async () => {
    const ctx = setup();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: ctx.place, stdio: "pipe", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q");
    fs.writeFileSync(path.join(ctx.place, "a.txt"), "one\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const agent = await agentIn(ctx);
    const r = ctx.svc.saveRoutine({ name: "Nightly", agentId: agent.id, schedule: { kind: "every", minutes: 60 }, prompt: "p", isolated: true });
    const first = await ctx.svc.runRoutineNow(r.id);
    if ("queued" in first) throw new Error("queued");
    await ctx.exit(first.ptyId);
    const copy = ctx.svc.store.getRoutine(r.id)?.copy;
    if (!copy) throw new Error("no copy");
    fs.writeFileSync(path.join(copy.path, "notes.md"), "the old copy's notes\n");
    const deleted = await ctx.svc.discardRoutineCopy(r.id);
    const again = await ctx.svc.runRoutineNow(r.id);
    if ("queued" in again) throw new Error("queued");
    await ctx.exit(again.ptyId);
    expect(ctx.svc.store.getRoutine(r.id)?.copy?.path).toBe(copy.path);

    ctx.svc.undoDelete(deleted.undo);
    const asides = fs.readdirSync(path.dirname(copy.path)).filter((name) => name.startsWith(`${path.basename(copy.path)}.kept-`));
    expect(asides).toHaveLength(1);
    const at = path.join(path.dirname(copy.path), asides[0]);
    expect(fs.readFileSync(path.join(at, "notes.md"), "utf8")).toBe("the old copy's notes\n");
    expect(ctx.notes.at(-1)).toMatchObject({ title: "Nightly", body: `The copy couldn't go back to its folder, as a new copy is there now. Its files are in ${at}.` });
    // The new copy is still the routine's.
    expect(ctx.svc.store.getRoutine(r.id)?.copy?.path).toBe(copy.path);
    fs.rmSync(at, { recursive: true, force: true });
    ctx.svc.close();
  });
});
