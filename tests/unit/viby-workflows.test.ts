import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { orchestratorFor } from "../../electron/companion.js";
import { resolveLocalReflex, resolvePlan, type RawPlan, type PlanContext } from "../../src/core/orchestrator.js";
import { alsoNamedWorkers, discussionOnly, requestedWorker, strayWorker } from "../../src/shared/orchestrator-intent.js";
import { setup, until } from "./fixtures/service-harness.js";

function desk(answers: RawPlan[] = [], mode: "go" | "plan" | "never" = "plan") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  rows.engines.push({ id: "claude", label: "Claude Code", bin: "pasty", args: [] },
    { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] });
  fs.writeFileSync(file, JSON.stringify(rows));
  ctx.svc.saveSettings({ defaultEngine: "claude", orchestrator: { engine: "claude", mode, model: "opus", projectsFolder: "" } });
  const dir = path.join(ctx.place, "Garden");
  fs.mkdirSync(dir);
  const workspace = ctx.svc.addWorkspace(dir).workspaces[0];
  const calls: string[][] = [];
  ctx.svc.orchestrator.runner = async (argv) => {
    calls.push(argv);
    return { code: 0, stdout: JSON.stringify({ structured_output: answers.shift() ?? { say: "Hi.", steps: [] } }), stderr: "", timedOut: false };
  };
  const last = () => ctx.svc.orchestratorView().turns.at(-1)!;
  return { ...ctx, last, workspace, calls };
}

describe("Viby across conversation, planning and work", () => {
  it("keeps the chosen planner separate from the requested worker on a new and a resumed turn", async () => {
    const { svc, last, calls, spawns } = desk([
      { say: "Using Claude", steps: [{ kind: "start", engine: "claude", workspace: "Garden", prompt: "Keep API.md intact" }] },
      { say: "", steps: [{ kind: "start", workspace: "Garden", agent: "Codex" }] },
    ]);
    const settings = svc.getSettings();
    await svc.orchestratorAsk("Can you use Code X in Garden to keep API.md intact?");
    expect(calls[0]).toContain("opus");
    expect(last().steps?.[0]).toMatchObject({ engineId: "codex", prompt: "Keep API.md intact" });
    await svc.orchestratorRun(last().id);
    expect(spawns[0].argv[0]).toContain("argy");
    expect(spawns[0].argv.at(-1)).toBe("Keep API.md intact");
    await svc.orchestratorAsk("actually, Codex instead");
    expect(calls[1]).toContain("--resume");
    expect(last().steps?.[0].engineId).toBe("codex");
    expect(svc.getSettings()).toEqual(settings);
  });

  it("honors a CLI selection after inspection and includes execution outcomes in the next prompt", async () => {
    const { svc, last, calls } = desk([
      { say: "", steps: [{ kind: "inspect", action: "diagnostics" }, { kind: "inspect", action: "diagnostics" }] },
      { say: "Starting Claude", steps: [{ kind: "start", engine: "claude", workspace: "Garden" }] },
    ], "go");
    await svc.orchestratorAsk("use codex in Garden after checking diagnostics");
    expect(calls).toHaveLength(2);
    expect(last().checks).toHaveLength(1);
    expect(last().plan).toBe("waiting");
    expect(last().steps?.[0].engineId).toBe("codex");
    expect(svc.orchestrator.diagnostics.recent().at(-1)).toMatchObject({ plannerCalls: 2, outcome: "planned" });
    svc.orchestratorCancel(last().id);
    await svc.orchestratorAsk("What did you do?");
    expect(calls[2].at(-1)).toContain("cancelled");
    expect(calls[2].at(-1)).not.toContain("Recent turn focus");
  });

  it("refuses worker mismatches in an existing terminal, saved agent or planner setting", async () => {
    const { svc, last, workspace, sent, spawns } = desk([
      { say: "Sending", steps: [{ kind: "tell", target: "pty-1", prompt: "check this" }] },
      { say: "OK", steps: [{ kind: "start", workspace: "Garden", agent: "Ada" }] },
      { say: "Switching", steps: [{ kind: "settings", target: "viby.planner", prompt: "codex" }] },
      { say: "Running", steps: [{ kind: "start", workspace: "Garden", agent: "finch" }] },
    ], "never");
    await svc.saveAgent({ name: "Ada", brief: "Check docs", engine: "claude", places: [workspace.path] });
    await svc.saveAgent({ name: "Finch", brief: "Check docs", engine: "codex", places: [workspace.path] });
    await svc.orchestratorQuickAct("start Claude in Garden");
    for (const question of ["tell Codex to check this", "use Code X for the tests", "use codex to review this", "use Codex in Garden"]) {
      await svc.orchestratorAsk(question);
      expect(last().text).toContain("Codex");
      expect(last().steps).toBeUndefined();
    }
    expect(sent).toEqual([]);
    expect(spawns).toHaveLength(1);
    expect(svc.getSettings().orchestrator.engine).toBe("claude");
  });

  it("does not turn brainstorming or negation into a click, hanging up, or approval in any mode", async () => {
    for (const mode of ["plan", "go", "never"] as const) {
      const { svc, last, calls, spawns } = desk([
        { say: "Done", steps: [{ kind: "computer", action: "focus-window", target: "Notes" }, { kind: "inspect", action: "screen" }] },
        { say: "Yes", steps: [], confirmWaiting: true, hangup: true },
        { say: "Running", steps: [{ kind: "start", workspace: "Garden" }] },
      ], mode);
      const listener = vi.fn();
      svc.orchestratorCall(listener);
      for (const question of ["What if we focused the Notes window?", "Let's just talk about this plan", "Don't do anything yet"]) {
        await svc.orchestratorAsk(question);
        expect(last().steps).toBeUndefined();
        expect(last().text).toContain("discussion");
      }
      expect(listener).not.toHaveBeenCalled();
      expect(calls).toHaveLength(3);
      expect(spawns).toEqual([]);
    }
  });

  it("keeps a correction when the planner is stopped before it has a session", async () => {
    const { svc, last, calls } = desk([{ say: "Done", steps: [{ kind: "start", engine: "claude", workspace: "Garden" }] }]);
    const normal = svc.orchestrator.runner;
    let release!: () => void;
    svc.orchestrator.runner = async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { code: 0, stdout: '{"say":"stale","steps":[]}', timedOut: false, stderr: "" };
    };
    const old = svc.orchestratorAsk("Start Claude in Garden for the formatter");
    await until(() => Boolean(release));
    svc.orchestratorStopThinking(true);
    svc.orchestrator.runner = normal;
    const next = svc.orchestratorAsk("No, use Codex instead.");
    release();
    await Promise.all([old, next]);
    expect(calls[0].at(-1)).toContain("Start Claude in Garden for the formatter");
    expect(last().steps?.[0].engineId).toBe("codex");
    expect(svc.orchestratorView().turns.map(t => t.text)).not.toContain("stale");
  });

  it("corrects a single waiting start locally without losing the request or treating the edit as approval", async () => {
    const { svc, calls, last, spawns } = desk([{ say: "Starting", steps: [
      { kind: "start", engine: "claude", workspace: "Garden", prompt: "Keep API.md intact." },
    ] }]);
    await svc.orchestratorAsk("Review this in Garden");
    const previous = last();
    const answer = await svc.orchestratorQuickAct("Actually, use Code X instead.");
    expect(answer.reply).toContain("Codex");
    expect(previous.plan).toBe("replaced");
    expect(last()).toMatchObject({ by: "Viby", plan: "waiting", steps: [{ engineId: "codex", prompt: "Keep API.md intact." }] });
    expect(calls).toHaveLength(1);
    expect(spawns).toHaveLength(0);
    await svc.orchestratorRun(last().id);
    expect(spawns[0].argv.at(-1)).toBe("Keep API.md intact.");
    expect((await svc.orchestratorQuickAct("Viby, are you there?")).reply).toBe("I’m here.");
    expect(calls).toHaveLength(1);
  });

  it("launches in the workspace named in full even when the name contains a qualifier", async () => {
    const { svc, spawns, place, calls } = desk([], "go");
    for (const name of ["The Garden", "Garden Workspace"]) {
      const dir = path.join(place, name);
      fs.mkdirSync(dir);
      svc.addWorkspace(dir);
    }
    for (const name of ["The Garden", "Garden Workspace", "Garden"]) {
      expect((await svc.orchestratorQuickAct(`start Codex in ${name}`)).handled).toBe(true);
      expect(spawns.at(-1)?.cwd).toBe(path.join(place, name));
    }
    expect(calls).toEqual([]);
  });

  it("uses exact agent selection, then launches that agent on the CLI chosen on the card", async () => {
    const { svc, workspace, spawns, calls, last } = desk();
    const agent = await svc.saveAgent({ name: "Ada", brief: "Check docs", engine: "claude", places: [workspace.path] });
    expect((await svc.orchestratorQuickAct("start agent Ada here", { view: "code", workspaceId: workspace.id })).handled).toBe(true);
    const plan = last();
    expect(plan).toMatchObject({ plan: "waiting", steps: [{ agentId: agent.id, engineId: "claude" }] });
    svc.orchestratorEditStep(plan.id, plan.steps![0].id, { engineId: "codex" });
    await svc.orchestratorRun(plan.id);
    expect(last().steps?.[0].agentId).toBe(agent.id);
    expect(spawns[0].argv[0]).toContain("argy");
    expect(spawns[0].argv.join(" ") + (spawns[0].pasteInput ?? "")).toContain("Check docs");
    expect(calls).toEqual([]);
  });

  it("uses real task state, respects Go and keeps follow-up focus after a local action", async () => {
    const { svc, last, calls } = desk();
    await svc.orchestratorQuickAct("Create a task called Fix navigation");
    expect(last().plan).toBe("waiting");
    expect(svc.listTasks()).toHaveLength(0);
    await svc.orchestratorRun(last().id);
    const task = svc.listTasks()[0];
    expect(task.title).toBe("Fix navigation");
    await svc.orchestratorQuickAct("move task Fix navigation to review");
    await svc.orchestratorRun(last().id);
    expect(svc.listTasks()[0].status).toBe("review");
    expect((await svc.orchestratorQuickAct("list my tasks")).reply).toContain("Fix navigation (review)");
    expect(calls).toHaveLength(0);
    await svc.orchestratorAsk("Who should handle that one?");
    expect(calls[0].at(-1)).toContain(task.id);
  });

  it("tells resumed planners about deletions and CLI availability without passing raw CLI arguments", async () => {
    const { svc, calls, configRoot } = desk([], "go");
    await svc.orchestratorQuickAct("create a task called Test deletion");
    const task = svc.listTasks()[0];
    await svc.orchestratorAsk("What needs doing?");
    await svc.deleteTask(task.id);
    const file = path.join(configRoot, "engines.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    rows.engines.push({ id: "pilot", label: "Pilot", bin: "argy", args: ["private-arg"] });
    fs.writeFileSync(file, JSON.stringify(rows));
    await svc.orchestratorAsk("How about now?");
    const prompt = calls[1].at(-1);
    expect(calls[1]).toContain("--resume");
    expect(prompt).toContain("Tasks:\n- none");
    expect(prompt).toContain("pilot (Pilot)");
    expect(prompt).not.toContain("private-arg");
    await svc.orchestratorAsk("And now?");
    expect(calls[2].at(-1)).not.toContain("Updated library state");
  });

  it("answers inventory locally without looking at any session's content or listing a truncated task board", async () => {
    const { svc, calls, host } = desk([], "go");
    await svc.orchestratorQuickAct("start Codex in Garden");
    const screen = vi.fn(async () => "private");
    host.screen = screen;
    for (let i = 0; i < 23; ++i) svc.saveTask({ title: "Test " + i, body: "private" });
    const tasks = await svc.orchestratorQuickAct("Please list my tasks");
    expect(tasks.reply).toContain("Tasks (23)");
    expect(tasks.reply).not.toContain("private");
    expect((await svc.orchestratorQuickAct("What is running?")).reply).toContain("Garden");
    expect(screen).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("keeps an unrequested mutation behind Go on a factual question and does not end the call", async () => {
    const { svc, last, spawns } = desk([{ say: "Started", steps: [{ kind: "start", engine: "claude", workspace: "Garden" }], hangup: true }], "never");
    await svc.orchestratorAsk("What is Claude doing?");
    expect(last().plan).toBe("waiting");
    expect(last().hangup).toBeFalsy();
    expect(spawns).toHaveLength(0);
  });

  it("stops a repeated focus and inspection after a single observation", async () => {
    const chain = { say: "Checking", steps: [
      { kind: "computer", action: "focus-window", target: "Calendar" },
      { kind: "inspect", action: "screen", target: "Calendar" },
    ] };
    const { svc, calls, host, last } = desk([chain, chain], "go");
    const act = vi.fn(async () => "Focused");
    const screenshot = vi.fn(async () => ({ summary: "Captured", details: "Calendar" }));
    host.computer = { act, screenshot } as unknown as typeof host.computer;
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see: true, pointer: true, keys: false } } });
    await svc.orchestratorAsk("focus Calendar and take a look");
    expect(calls).toHaveLength(2);
    expect(last().checks).toHaveLength(1);
    expect(act).toHaveBeenCalledTimes(1);
    expect(screenshot).toHaveBeenCalledTimes(1);
  });

  it("keeps the phone on the same local path and does not attach incidental commands to the planner", async () => {
    const { svc, calls, last } = desk();
    const phone = orchestratorFor({ service: svc, canHear: () => false, log: () => {} });
    phone.ask("List my workspaces");
    await until(() => last()?.text.includes("Garden"));
    expect(calls).toHaveLength(0);
  });

  it("refuses to claim success on a failed quick action and checks permissions again at Go", async () => {
    const { svc, host, calls, last } = desk();
    const act = vi.fn(async () => "Focused Notes");
    host.computer = { act } as unknown as typeof host.computer;
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see: false, pointer: true, keys: false } } });
    await svc.orchestratorQuickAct("focus the Notes window");
    expect(last().plan).toBe("waiting");
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: false } });
    await svc.orchestratorRun(last().id);
    expect(last().steps?.[0].state).toBe("failed");
    expect(last().text).toContain("off");
    svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, mode: "never" } });
    const result = await svc.orchestratorQuickAct("scroll down 3 on the desktop");
    expect(result.reply).toContain("off");
    expect(act).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it("refuses to act on invented coordinates after a denied screenshot, even with pointer permission", async () => {
    const { svc, host, last } = desk([
      { say: "Looking", steps: [{ kind: "inspect", action: "screen" }] },
      { say: "Clicked", steps: [{ kind: "computer", action: "click", target: "20,30" }] },
    ], "never");
    const act = vi.fn();
    const screenshot = vi.fn();
    host.computer = { act, screenshot } as unknown as typeof host.computer;
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see: false, pointer: true, keys: false } } });
    await svc.orchestratorAsk("look at the screen and click the next button");
    expect(last().text).toContain("See");
    expect(act).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
  });

  it("stops desktop input after a failed focus and reports the real failure", async () => {
    const { svc, host, last } = desk([{ say: "Sent", steps: [
      { kind: "computer", action: "focus-window", target: "Contacts" },
      { kind: "computer", action: "type", prompt: "message" },
      { kind: "computer", action: "key", prompt: "enter" },
    ] }]);
    const act = vi.fn(async () => { throw new Error("Missing window"); });
    host.computer = { act } as unknown as typeof host.computer;
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see: true, pointer: true, keys: true } } });
    const listener = vi.fn();
    svc.orchestratorCall(listener);
    await svc.orchestratorAsk("send a message in Contacts");
    await svc.orchestratorRun(last().id);
    expect(last().steps?.map(s => s.state)).toEqual(["failed", "skipped", "skipped"]);
    expect(act).toHaveBeenCalledTimes(1);
    expect(last().text).toBe("Missing window");
    expect(listener).toHaveBeenCalledWith({ kind: "problem" });
  });

  it("skips an action that depends on skipped typing even after independent navigation succeeds", async () => {
    const { svc, host, last } = desk([{ say: "Done", steps: [
      { kind: "computer", action: "focus-window", target: "Notes" },
      { kind: "show", target: "tasks" },
      { kind: "computer", action: "type", prompt: "Draft" },
      { kind: "task", action: "create", name: "Draft saved", after: true },
      { kind: "task", action: "create", name: "Independent" },
    ] }]);
    host.show = vi.fn();
    const act = vi.fn(async () => { throw new Error("Missing window"); });
    host.computer = { act } as unknown as typeof host.computer;
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see: true, pointer: true, keys: true } } });
    await svc.orchestratorAsk("Focus Notes, show Tasks, type Draft and then create the tasks");
    await svc.orchestratorRun(last().id);
    expect(last().steps?.map(step => step.state)).toEqual(["failed", "done", "skipped", "skipped", "done"]);
    expect(svc.listTasks().map(task => task.title)).toEqual(["Independent"]);
    expect(act).toHaveBeenCalledTimes(1);
  });

  it("keeps the requested window scoped, deduplicates captures and stops on capture failure", async () => {
    const inspect = { kind: "inspect", action: "screen", target: "Calendar" };
    const { svc, calls, host, last } = desk([{ say: "Looking", steps: [inspect, inspect] }]);
    const screenshot = vi.fn(async () => { throw new Error("No such window"); });
    host.computer = { screenshot } as unknown as typeof host.computer;
    svc.saveSettings({ computerUse: { ...svc.getSettings().computerUse, on: true, desktop: { see: true, pointer: false, keys: false } } });
    await svc.orchestratorAsk("look at Calendar");
    expect(screenshot).toHaveBeenCalledExactlyOnceWith({ surface: "desktop", target: "Calendar" });
    expect(last().text).toContain("No such window");
    expect(calls).toHaveLength(1);
  });
});

describe("scope of local command recognition", () => {
  const context: PlanContext = {
    workspaces: [{ id: "main", name: "Garden", folder: "~/Garden", git: true }],
    engines: [{ id: "codex", label: "Codex", available: false }, { id: "claude", label: "Claude Code", available: true }],
    agents: [{ id: "c", name: "Codex Reviewer", engine: "claude" }],
    running: [],
  };
  it("allows conversational qualifiers only when they identify one workspace", () => {
    const launch = (names: string[]) => resolveLocalReflex("launch Claude in the Garden workspace", {
      ...context,
      workspaces: names.map((name, i) => ({ ...context.workspaces[0], id: String(i), name })),
    });
    expect(launch(["Garden"])).toMatchObject({ rawSteps: [{ workspace: "0" }] });
    expect(launch(["Garden", "The Garden"])).toMatchObject({ rawSteps: [{ workspace: "1" }] });
    expect(launch(["Garden", "The Garden", "Garden Workspace"])).toBeNull();
    expect(launch(["Garden", "The Garden Workspace", "The Garden Workspace"])).toBeNull();
    expect(launch(["Garden", "The Garden", "Garden Workspace", "The Garden Workspace"])).toMatchObject({ rawSteps: [{ workspace: "3" }] });
  });

  it("leaves an unknown agent or explicit verification workspace unresolved", () => {
    const steps = resolvePlan({ say: "", steps: [
      { kind: "start", workspace: "Garden", agent: "Unknown" },
      { kind: "verify", workspace: "Missing", prompt: "npm test" },
    ] }, { ...context, defaultEngine: "claude" });
    expect(steps[0].engineId).toBe("");
    expect(steps[1].workspaceId).toBe("");
  });

  it("lets a request name a second CLI without saying start again", () => {
    const two = { ...context, engines: [{ id: "codex", label: "Codex", available: true }, { id: "agy", label: "Antigravity CLI", available: true }, { id: "claude", label: "Claude Code", available: true }] };
    const words = "Start Codex on Ultra to write tests for the forecast route, and Antigravity on swarm mode to build the settings page.";
    expect(requestedWorker(words, two)?.engineId).toBe("codex");
    expect(alsoNamedWorkers(words, two).map((worker) => worker.engineId)).toEqual(["agy"]);
    const plan = (...engines: string[]) => resolvePlan({ say: "", steps: engines.map((engine) => ({ kind: "start" as const, engine, workspace: "Garden", prompt: "Go" })) }, two);
    const stray = (text: string, ...engines: string[]) => strayWorker(plan(...engines), requestedWorker(text, two)!, text, two);
    expect(stray(words, "codex", "agy")).toBe(false);
    expect(stray("Start Codex in Garden to write tests and Claude Code in Garden to review them", "codex", "claude")).toBe(false);
    // A CLI nobody asked for, and the second one in place of the first.
    expect(stray(words, "codex", "claude")).toBe(true);
    expect(stray(words, "agy")).toBe(true);
    // Named as the subject of the work, or in quoted instructions: not a second worker.
    expect(stray("Use Codex to compare Claude and Antigravity", "codex", "claude")).toBe(true);
    expect(stray('Start Codex in Garden with "fix it, and Claude in here is fine"', "codex", "claude")).toBe(true);
    expect(stray("Use Codex in Garden", "claude")).toBe(true);
  });

  it("retains explicit choices without guessing on ambiguous or compound requests", () => {
    expect(resolveLocalReflex("Start Code X in Garden", context)).toMatchObject({ kind: "answer", text: expect.stringContaining("unavailable") });
    expect(requestedWorker("I want you to use @Codex to check this", context)?.engineId).toBe("codex");
    expect(requestedWorker("Use Codex Reviewer in Garden", context)?.agentId).toBe("c");
    expect(requestedWorker("start Codex and Claude in Garden", context)).toBeUndefined();
    expect(requestedWorker("Use Claude actually use Codex in Garden", context)?.engineId).toBe("codex");
    expect(requestedWorker("Use Codex to work on docs and run tests", context)?.engineId).toBe("codex");
    expect(requestedWorker("compare Codex and Claude", context)).toBeUndefined();
    expect(requestedWorker("use Codex as my planner", context)).toBeUndefined();
    expect(discussionOnly("could you open Tasks?")).toBe(false);
    for (const phrase of ["start Codex in Gar", "start Codex in Garden then open tasks", "can we discuss opening Tasks?", "focus the Notes window and click send", "what if I used Codex?", "add a task called Check docs and run it"]) {
      expect(resolveLocalReflex(phrase, context)).toBeNull();
    }
  });
});
