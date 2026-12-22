import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { lastReply } from "../../electron/replies.js";
import { claudeProjectDir, codexDayDir } from "../../src/core/replies.js";
import { agentIn, setup, started, until } from "./fixtures/service-harness.js";

// What a task's CLI said last: from its own log, and only from a session that was given the task.

const iso = (ms: number) => new Date(ms).toISOString();
const homes: string[] = [];
const tempHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-answer-"));
  homes.push(home);
  return home;
};
afterAll(() => {
  for (const home of homes) fs.rmSync(home, { recursive: true, force: true });
});

const prompt = (at: number, text: string, cwd: string) => ({ type: "user", timestamp: iso(at), cwd, message: { role: "user", content: text } });
const answer = (at: number, text: string) => ({ type: "assistant", timestamp: iso(at), message: { id: `m${at}`, role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });
function log(home: string, cwd: string, name: string, rows: unknown[], at: number) {
  const file = path.join(claudeProjectDir(home, cwd), `${name}.jsonl`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
  fs.utimesSync(file, at / 1000, at / 1000);
}

const words = () => "Task: Fix the parser\n\nIt drops the last line.";

describe("the answer of the session that was asked", () => {
  const cwd = "/work/proj";
  const words = "Task: Fix the parser\n\nIt drops the last line.";

  it("is its newest one, not that of another CLI busy in the same folder since", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    log(home, cwd, "task", [prompt(since + 100, `You are Moss.\n\n${words}`, cwd), answer(since + 200, "Found it."), prompt(since + 300, "Add a test", cwd), answer(since + 400, "Fixed, with a test.")], since + 400);
    log(home, cwd, "other", [prompt(since + 500, "Write the release notes", cwd), answer(since + 600, "Notes written.")], since + 600);
    expect(await lastReply({ kind: "claude", home, cwd, since })).toBe("Notes written.");
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBe("Fixed, with a test.");
  });

  it("is the one of the turn that was under way at a moment, when that is given", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    log(home, cwd, "task", [prompt(since + 100, words, cwd), answer(since + 200, "Found it."), prompt(since + 300, "Add a test", cwd), answer(since + 400, "Fixed, with a test.")], since + 400);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words, at: since + 150 } })).toBe("Found it.");
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words, at: since + 350 } })).toBe("Fixed, with a test.");
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words, at: since + 50 } })).toBeNull();
  });

  it("is nothing when no session was asked, or the one that was hasn't answered", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    log(home, cwd, "other", [prompt(since + 500, "Write the release notes", cwd), answer(since + 600, "Notes written.")], since + 600);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBeNull();
    log(home, cwd, "task", [prompt(since + 700, words, cwd)], since + 700);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBeNull();
  });

  it("is found when the session has grown past the end that is read", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    const filler = Array.from({ length: 90 }, (_, index) => ({ type: "progress", timestamp: iso(since + 200), filler: String(index).repeat(60_000).slice(0, 60_000) }));
    log(home, cwd, "task", [prompt(since + 100, words, cwd), answer(since + 150, "Found it."), ...filler, prompt(since + 300, "Add a test", cwd), answer(since + 400, "Fixed, with a test.")], since + 400);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBe("Fixed, with a test.");
  });

  it("is found after one long turn, whose prompt is far from the end that is read", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    const work = Array.from({ length: 90 }, (_, index) => ({ type: "progress", timestamp: iso(since + 200), filler: String(index).repeat(60_000).slice(0, 60_000) }));
    log(home, cwd, "task", [prompt(since + 100, words, cwd), ...work, answer(since + 400, "Fixed, after a long look.")], since + 400);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBe("Fixed, after a long look.");
    // Asked for more and still at it: the answer before that is the latest there is.
    log(home, cwd, "task", [prompt(since + 100, words, cwd), ...work, answer(since + 400, "Fixed, after a long look."), prompt(since + 500, "Add a test", cwd)], since + 500);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBe("Fixed, after a long look.");
  });

  it("is looked for past prompts that came after it and have no answer yet", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    log(home, cwd, "task", [prompt(since + 100, words, cwd), answer(since + 200, "Waiting on the tests."), ...[300, 310, 320].map((at) => prompt(since + at, "Background task finished", cwd))], since + 320);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBe("Waiting on the tests.");
  });

  it("is not lost when the start and the end that are read overlap", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    const early = Array.from({ length: 5 }, () => ({ type: "progress", timestamp: iso(since + 50), filler: "x".repeat(60_000) }));
    const work = Array.from({ length: 65 }, () => ({ type: "progress", timestamp: iso(since + 200), filler: "y".repeat(60_000) }));
    log(home, cwd, "task", [...early, prompt(since + 100, words, cwd), ...work, answer(since + 400, "Fixed.")], since + 400);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words } })).toBe("Fixed.");
  });
});

describe("one run's session among many in its folder", () => {
  const cwd = "/work/proj";

  it("isn't another task's that began with the same words", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    const auth = "Task: Review the code in this folder for bugs\n\nOnly src/auth";
    const billing = "Task: Review the code in this folder for bugs\n\nOnly src/billing";
    log(home, cwd, "auth", [prompt(since + 100, auth, cwd), answer(since + 200, "Auth is fine.")], since + 200);
    log(home, cwd, "billing", [prompt(since + 300, billing, cwd), answer(since + 400, "Billing rounds wrong.")], since + 400);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words: auth } })).toBe("Auth is fine.");
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words: billing } })).toBe("Billing rounds wrong.");
  });

  it("is told by its id, or by when it ended, when both were given the very same words", async () => {
    const home = tempHome();
    const since = Date.now() - 60_000;
    log(home, cwd, "11111111-aaaa", [prompt(since + 100, words(), cwd), answer(since + 200, "First time.")], since + 200);
    log(home, cwd, "22222222-bbbb", [prompt(since + 5000, words(), cwd), answer(since + 6000, "Second time.")], since + 6000);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { session: "11111111-aaaa", words: words() } })).toBe("First time.");
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words: words(), until: since + 300 } })).toBe("First time.");
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words: words() } })).toBe("Second time.");
  });

  it("is found behind any number of newer ones", async () => {
    const home = tempHome();
    const since = Date.now() - 600_000;
    log(home, cwd, "task", [prompt(since + 100, words(), cwd), answer(since + 200, "Fixed.")], since + 200);
    for (let index = 0; index < 12; index += 1) log(home, cwd, `later-${index}`, [prompt(since + 10_000 * (index + 1), "Something else", cwd), answer(since + 10_000 * (index + 1) + 50, "Else.")], since + 10_000 * (index + 1) + 50);
    expect(await lastReply({ kind: "claude", home, cwd, since, of: { words: words(), until: since + 300 } })).toBe("Fixed.");
  });

  it("is found in Codex's folder for the day it ran, a week later", async () => {
    const home = tempHome();
    const since = Date.now() - 7 * 86_400_000;
    const folder = codexDayDir(home, new Date(since + 100));
    fs.mkdirSync(folder, { recursive: true });
    const file = path.join(folder, "rollout-2026-01-01T00-00-00-33333333-3333-4333-8333-333333333333.jsonl");
    const event = (at: number, payload: Record<string, unknown>) => ({ timestamp: iso(at), type: "event_msg", payload });
    const rows = [
      { timestamp: iso(since + 100), type: "session_meta", payload: { id: "33333333-3333-4333-8333-333333333333", cwd } },
      event(since + 110, { type: "user_message", message: words() }),
      event(since + 120, { type: "agent_message", message: "Fixed last week." }),
      event(since + 130, { type: "task_complete", last_agent_message: "Fixed last week." }),
    ];
    fs.writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
    fs.utimesSync(file, (since + 130) / 1000, (since + 130) / 1000);
    expect(await lastReply({ kind: "codex", home, cwd, since, of: { words: words(), until: since + 1000 } })).toBe("Fixed last week.");
    expect(await lastReply({ kind: "codex", home, cwd, since, of: { session: "33333333-3333-4333-8333-333333333333" } })).toBe("Fixed last week.");
  });
});

describe("tasks.answer", () => {
  async function taskOn(engine: string) {
    const ctx = setup();
    const rows = JSON.parse(fs.readFileSync(path.join(ctx.configRoot, "engines.json"), "utf8"));
    rows.engines.push({ id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] }, { id: "agy", label: "Antigravity CLI", bin: "argy", args: [], promptArgs: ["-i", "{prompt}"] });
    fs.writeFileSync(path.join(ctx.configRoot, "engines.json"), JSON.stringify(rows));
    const agent = await agentIn(ctx, engine);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const task = ctx.svc.saveTask({ title: "Fix the parser", body: "It drops the last line.", agentId: agent.id, workspaceId: workspace.id });
    return { ctx, task };
  }

  it("asks the CLI's log for the session given this task, by the words it was given", async () => {
    const { ctx, task } = await taskOn("codex");
    const asked: Array<Record<string, unknown>> = [];
    ctx.host.lastReply = async (opts) => {
      asked.push(opts);
      return "Fixed.\x1b[0m\n";
    };
    // Nothing has run yet.
    expect(await ctx.svc.taskAnswer(task.id)).toBeNull();
    started(await ctx.svc.executeTask(task.id));
    // Renamed since: the session still knows it by what it was given.
    ctx.svc.saveTask({ id: task.id, title: "Parser, fixed" });
    expect(await ctx.svc.taskAnswer(task.id)).toEqual({ text: "Fixed.[0m", fromScreen: false });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "codex", cwd: ctx.place, of: { session: null, words: "Task: Fix the parser\n\nIt drops the last line.", until: undefined } });
  });

  it("says nothing rather than guess when the log has no answer", async () => {
    const { ctx, task } = await taskOn("codex");
    ctx.host.lastReply = async () => null;
    ctx.host.screen = async () => "codex> some screen";
    started(await ctx.svc.executeTask(task.id));
    expect(await ctx.svc.taskAnswer(task.id)).toBeNull();
  });

  it("gives the end of Antigravity's screen when none of its logs can be told to be this task's, and says so", async () => {
    const { ctx, task } = await taskOn("agy");
    ctx.host.lastReply = async () => null;
    ctx.host.screen = async () => "> fix it\n\n  All lines kept now.\n";
    started(await ctx.svc.executeTask(task.id));
    expect(await ctx.svc.taskAnswer(task.id)).toEqual({ text: "> fix it\n\n  All lines kept now.", fromScreen: true });
    ctx.host.lastReply = async () => "All lines kept.";
    expect(await ctx.svc.taskAnswer(task.id)).toEqual({ text: "All lines kept.", fromScreen: false });
  });

  it("gives the end of the screen for a CLI whose log it can't read, and says so", async () => {
    const { ctx, task } = await taskOn("argy");
    ctx.host.screen = async () => "argy> fix it\n\nAll lines kept now.\n\n\n";
    started(await ctx.svc.executeTask(task.id));
    expect(await ctx.svc.taskAnswer(task.id)).toEqual({ text: "argy> fix it\n\nAll lines kept now.", fromScreen: true });
    await expect(ctx.svc.taskAnswer("nope")).rejects.toThrow(/no longer exists/);
  });
});

describe("tasks.say", () => {
  const MENU = "Bash command\n\n  rm -rf build\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently\n";

  async function running() {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const task = ctx.svc.saveTask({ title: "Clean up", agentId: agent.id, workspaceId: workspace.id });
    const run = started(await ctx.svc.executeTask(task.id));
    ctx.sent.splice(0);
    const asks = () => Boolean(ctx.svc.listLive().find((session) => session.ptyId === run.ptyId)?.needsInput);
    return { ctx, task, run, asks };
  }

  it("types the words into the task's open CLI and enters them", async () => {
    const { ctx, task, run } = await running();
    ctx.host.screen = async () => "argy> done. What next?\n\nargy> ";
    expect(await ctx.svc.taskSay(task.id, "Add a test")).toEqual({ asking: null });
    expect(ctx.sent).toEqual([{ ptyId: run.ptyId, text: "Add a test" }]);
  });

  it("sends nothing to one that sits on a permission menu, and says what it asks", async () => {
    const { ctx, task, asks } = await running();
    ctx.host.screen = async () => MENU;
    const { asking } = await ctx.svc.taskSay(task.id, "Looks good");
    expect(asking).toMatch(/proceed/);
    expect(ctx.sent).toEqual([]);
    expect(asks()).toBe(true);
  });

  it("stops asking once it is answered in its terminal, even when it stays quiet after", async () => {
    const { ctx, task, run, asks } = await running();
    let screen = MENU;
    ctx.host.screen = async () => screen;
    // Keys in a terminal that isn't asking change nothing.
    ctx.svc.paneInput(run.ptyId, "x", "person");
    await ctx.svc.taskSay(task.id, "Looks good");
    expect(asks()).toBe(true);
    // The first key only moves the menu: it is still asking. The second answers it.
    ctx.svc.paneInput(run.ptyId, "\x1b[B", "person");
    ctx.svc.paneInput(run.ptyId, "\r", "person");
    screen = "argy> Left it alone.\n\nargy> ";
    // Its screen is read again a moment after the last key, not at once.
    await vi.waitFor(() => expect(asks()).toBe(false), { timeout: 10_000 });
    expect(await ctx.svc.taskSay(task.id, "Looks good")).toEqual({ asking: null });
    expect(ctx.sent).toEqual([{ ptyId: run.ptyId, text: "Looks good" }]);
  });

  it("refuses once the CLI has gone, so the words can be put back", async () => {
    const { ctx, task, run } = await running();
    await ctx.exit(run.ptyId);
    await expect(ctx.svc.taskSay(task.id, "Add a test")).rejects.toThrow(/isn't running/);
    expect(ctx.sent).toEqual([]);
  });

  it("marks a task's CLI that went quiet on a question, until it gets going again", async () => {
    const { ctx, run, asks } = await running();
    let screen = MENU;
    ctx.host.screen = async () => screen;
    ctx.svc.onPtyActivity(run.ptyId, true);
    ctx.svc.onPtyActivity(run.ptyId, false);
    await until(asks);
    ctx.svc.onPtyActivity(run.ptyId, true);
    await until(() => !asks());
    // Quiet because it is done: nothing is asked.
    screen = "argy> All clean.\n\nargy> ";
    ctx.svc.onPtyActivity(run.ptyId, false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(asks()).toBe(false);
  });
});

describe("saving a task", () => {
  it("changes only what it is given, and never brings a deleted task back as another", async () => {
    const ctx = setup();
    const agent = await agentIn(ctx);
    const task = ctx.svc.saveTask({ title: "Clean up", body: "All of it.", agentId: agent.id });
    expect(ctx.svc.saveTask({ id: task.id, body: "Half of it." })).toMatchObject({ title: "Clean up", body: "Half of it.", agentId: agent.id });
    await ctx.svc.deleteTask(task.id);
    expect(() => ctx.svc.saveTask({ id: task.id, body: "More." })).toThrow(/no longer exists/);
    expect(ctx.svc.listTasks()).toEqual([]);
  });
});
