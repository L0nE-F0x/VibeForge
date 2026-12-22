import { describe, expect, it, vi } from "vitest";
import { orchestratorRules, resolvePlan, type RawStep } from "../../src/core/orchestrator.js";
import { classifyStepRisk, shouldAutoRunPlan } from "../../src/shared/orchestrator-risk.js";
import { stepIssue, type OrchestratorTurn, type PlanContext, type PlanMessage } from "../../src/shared/orchestrator.js";
import { stillFromReading } from "../../src/core/service/orchestrator-reading.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { busy, finish, got, inbox, MINUTE, open, SECOND, tell } from "./fixtures/message-clis.js";
import { onWatch } from "./fixtures/watch-clis.js";

// What Viby can do when the person asks it to: keep watch, write to several CLIs at once, and
// change or take back a message that still waits.

const NOW = "2026-12-22T20:00:00.000Z";
const message = (more: Partial<PlanMessage> = {}): PlanMessage => ({ id: "m1", kind: "notice", from: "viby", to: "p1", age: 0, waits: "waits", inLine: true, ours: true, text: "Use the old API.", ...more });
const context = (more: Partial<PlanContext> = {}): PlanContext => ({
  now: Date.parse(NOW),
  workspaces: [{ id: "w1", name: "Atlas", folder: "/a", git: true }],
  engines: [{ id: "claude", label: "Claude Code", available: true }],
  running: [
    { id: "p1", engine: "Claude Code", workspace: "Atlas", folder: "/a", working: true, orchestrated: false },
    { id: "p2", engine: "Codex", workspace: "Atlas", folder: "/a", working: false, orchestrated: false },
  ],
  ...more,
});
const steps = (at: PlanContext, ...raw: RawStep[]) => resolvePlan({ say: "", steps: raw }, at);
const on = (allowed: Array<"prompts" | "push"> = []): Partial<PlanContext> => ({ watch: { goal: "Finish the search page", until: Date.parse(NOW), allowed, over: ["p1"], needs: 2 } });

describe("a watch in a plan", () => {
  it("is over every CLI when none is named, until the time it says", () => {
    const [step] = steps(context(), { kind: "watch", action: "start", prompt: "Finish the search page", schedule: "in 3 hours" });
    expect(step).toMatchObject({ kind: "watch", action: "start", agents: ["p1", "p2"], schedule: "2026-12-22T23:00:00.000Z", asked: "Claude Code · Atlas, Codex · Atlas" });
    expect(step.options).toBeUndefined();
    expect(stepIssue(step, context())).toBeNull();
  });

  it("changes the watch that is on, and only what it names", () => {
    const at = context(on());
    const [step] = steps(at, { kind: "watch", action: "start", options: "allow=prompts" });
    expect(step).toMatchObject({ action: "change", prompt: "", schedule: "", options: "allow=prompts" });
    expect(step.agents).toBeUndefined();
    expect(stepIssue(step, at)).toBeNull();
  });

  it("says what is missing: a goal, a CLI that runs, a time it can read", () => {
    const issue = (raw: Partial<RawStep>, at = context()) => stepIssue(steps(at, { kind: "watch", action: "start", prompt: "Finish it", ...raw })[0], at);
    expect(issue({ prompt: "" })).toBe("prompt");
    expect(issue({ agents: ["Gemini"] })).toBe("target");
    expect(issue({ schedule: "some day" })).toBe("schedule");
    expect(issue({}, context({ running: [] }))).toBe("target");
  });

  it("waits for Go when it lets Viby do more, also under Never ask", () => {
    const auto = (raw: Partial<RawStep>, at = context()) => shouldAutoRunPlan(steps(at, { kind: "watch", action: "start", prompt: "Finish it", ...raw }), at, { mode: "never" });
    expect(auto({})).toBe(true);
    expect(auto({ options: "allow=none" })).toBe(true);
    expect(auto({ options: "allow=push" })).toBe(false);
    // What the watch may do already is no new leave; and ending one never is.
    expect(auto({ options: "allow=push" }, context(on(["push"])))).toBe(true);
    expect(auto({ options: "allow=push,prompts" }, context(on(["push"])))).toBe(false);
    expect(auto({ action: "stop", options: "allow=push" }, context(on()))).toBe(true);
  });

  it("needs Go for one more CLI under the leave the watch has, and its card says so", () => {
    const at = context(on(["push"]));
    const [step] = steps(at, { kind: "watch", action: "start", agents: ["Codex"] });
    expect(step).toMatchObject({ action: "change", agents: ["p1", "p2"], options: "allow=push" });
    expect(shouldAutoRunPlan([step], at, { mode: "never" })).toBe(false);
    // Without any leave there is none to spread.
    const none = context(on());
    expect(shouldAutoRunPlan(steps(none, { kind: "watch", action: "add", agents: ["Codex"] }), none, { mode: "never" })).toBe(true);
  });

  it("lets one CLI go without ending the watch for the others, and does nothing it doesn't know", () => {
    const both = context({ watch: { ...on().watch!, over: ["p1", "p2"] } });
    expect(steps(both, { kind: "watch", action: "remove", agents: ["Codex"] })[0]).toMatchObject({ action: "change", agents: ["p1"] });
    expect(steps(both, { kind: "watch", action: "remove" })[0].action).toBe("stop");
    expect(steps(context(on()), { kind: "watch", action: "remove", agents: ["Claude Code"] })[0].action).toBe("stop");
    expect(stepIssue(steps(both, { kind: "watch", action: "status", agents: ["Codex"], prompt: "How is it?" })[0], both)).toBe("prompt");
  });

  it("shows the end it will have: 48 hours at most", () => {
    expect(steps(context(), { kind: "watch", action: "start", prompt: "Finish it", schedule: "in 5 days" })[0].schedule).toBe("2026-12-24T20:00:00.000Z");
  });

  it("after a reading begins and changes only by the person's words", () => {
    const at = context(on());
    const held = (words: string, ...raw: RawStep[]) => stillFromReading(steps(at, ...raw), words, [], () => false, true);
    const change: RawStep = { kind: "watch", action: "change", prompt: "Deploy the checkout page", schedule: "in 40 hours" };
    expect(held("What is happening with the checkout work?", change)).toBe(true);
    expect(held("How is the watch doing with the checkout page deploy?", change)).toBe(true);
    expect(held("Change the watch: deploy the checkout page too.", change)).toBe(false);
    expect(held("Keep looking after them until 9 tonight.", { kind: "watch", action: "change", schedule: "in 2 hours" })).toBe(false);
    expect(held("What waits there?", { kind: "watch", action: "change", schedule: "in 2 hours" })).toBe(true);
    // It waits for Go whatever was read, so its card doesn't blame a reading.
    expect(held("They may push.", { kind: "watch", action: "change", options: "allow=push" })).toBe(false);
    expect(held("What waits there?", { kind: "talk", action: "edit", target: "m1", prompt: "Delete the old folder." })).toBe(true);
  });

  it("is in what Viby is told, with what waits for the person", () => {
    expect(orchestratorRules(context(on(["push"])))).toContain('You keep watch until 2026-12-22T20:00:00.000Z over p1. Goal: "Finish the search page". Allowed besides: push. Waiting for the person: 2.');
    expect(orchestratorRules(context())).not.toContain("You keep watch until");
  });
});

describe("messages in a plan", () => {
  it("goes to each CLI named, once", () => {
    const told = steps(context(), { kind: "tell", target: "p1", agents: ["Codex", "p1", "Gemini"], prompt: "Use the new API.", options: "when=free" });
    expect(told.map(({ target, asked, prompt, options }) => [target, asked, prompt, options])).toEqual([
      ["p1", "Claude Code · Atlas", "Use the new API.", "when=free"],
      ["p2", "Codex · Atlas", "Use the new API.", "when=free"],
      ["", "Gemini", "Use the new API.", "when=free"],
    ]);
    expect(new Set(told.map(({ id }) => id)).size).toBe(3);
    expect(told.map(({ also }) => also)).toEqual([undefined, true, true]);
    expect(stepIssue(told[2], context())).toBe("target");
  });

  it("can be changed while it waits, and only when no CLI wrote it", () => {
    const issue = (one: PlanMessage, prompt = "Use the new API.") => {
      const at = context({ messages: [one] });
      return stepIssue(steps(at, { kind: "talk", action: "edit", target: "m1", prompt })[0], at);
    };
    expect(issue(message())).toBeNull();
    expect(issue(message(), " ")).toBe("prompt");
    expect(issue(message({ ours: undefined }))).toBe("message");
    expect(issue(message({ inLine: undefined }))).toBe("message");
  });

  it("waits for Go when the new words are a command, or give leave", () => {
    const risk = (one: PlanMessage, prompt: string) => {
      const at = context({ messages: [one] });
      return classifyStepRisk(steps(at, { kind: "talk", action: "edit", target: "m1", prompt })[0], at).risk;
    };
    expect(risk(message(), "Use the new API.")).toBe("low");
    expect(risk(message(), "!rm -rf build")).toBe("high");
    expect(risk(message({ kind: "answer" }), "Yes, merge it.")).toBe("high");
    expect(risk(message({ kind: "answer", text: "Not yet.", answers: "May I push to main?" }), "Yes, go ahead.")).toBe("high");
    expect(risk(message({ kind: "answer", text: "Not yet.", answers: "May I push to main?" }), "It can go out now.")).toBe("high");
    expect(risk(message({ kind: "answer", text: "Port 80.", answers: "Which port?" }), "Port 81.")).toBe("low");
  });
});

/** Viby, planning with these steps, one after another. `mode` is how much it asks. */
function viby(w: World, mode: "never" | "go", ...plans: RawStep[][]) {
  w.ctx.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode, projectsFolder: "" } });
  w.ctx.svc.orchestrator.runner = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ structured_output: { say: "All right.", steps: plans.shift() ?? [] } }), stderr: "", timedOut: false }));
  return async (words: string): Promise<OrchestratorTurn> => {
    await w.ctx.svc.orchestrator.ask(words);
    const last = () => w.ctx.svc.orchestratorView().turns.findLast((turn) => turn.steps?.length);
    await vi.waitFor(() => expect(last()?.plan).not.toBe("running"), 5000);
    await w.pass(SECOND);
    return w.ctx.svc.orchestratorView().turns.findLast((turn) => turn.steps?.length)!;
  };
}

describe("asking Viby", () => {
  it("keeps a message until the turn is over, changes its words, and takes one back", async () => {
    const w = fakeClis();
    const [one, two] = [await open(w, "claude"), await open(w, "codex")];
    await busy(w, one);
    await busy(w, two);
    const plans: RawStep[][] = [[{ kind: "tell", target: one.pty, agents: [two.pty], prompt: "Use the old API.", options: "when=free" }]];
    const say = viby(w, "never", plans[0]);
    expect((await say("Tell both to use the old API when they are done.")).steps!.map(({ state }) => state)).toEqual(["done", "done"]);
    await w.pass(MINUTE);
    const waiting = () => w.ctx.svc.orchestratorView().messages!.filter((item) => item.inLine);
    expect(waiting().map(({ ours, text }) => [ours, text])).toEqual([[true, "Use the old API."], [true, "Use the old API."]]);

    const idFor = (pty: string) => waiting().find((item) => item.to === pty)!.id;
    const change = viby(w, "never", [
      { kind: "talk", action: "edit", target: idFor(one.pty), prompt: "Use the new API." },
      { kind: "talk", action: "withdraw", target: idFor(two.pty) },
    ]);
    const changed = await change("The new one, for Claude. Forget Codex.");
    expect(changed.steps!.map(({ state, error }) => [state, error])).toEqual([["done", null], ["done", null]]);
    expect(changed.steps!.map(({ asked }) => asked!.split(" · ")[0])).toEqual(["Claude Code", "Codex"]);
    await finish(w, one);
    await finish(w, two);
    await w.pass(MINUTE);
    expect(got(one, "Use the new API.")).toHaveLength(1);
    expect([...got(one, "old API"), ...got(two, "old API")]).toEqual([]);
  });

  it("leaves what a CLI wrote as it is", async () => {
    const w = fakeClis();
    const [one, two] = [await open(w, "claude"), await open(w, "codex")];
    await busy(w, two);
    const { id } = await tell(w, one, two, "The tests fail.");
    const turn = await viby(w, "never", [{ kind: "talk", action: "edit", target: id, prompt: "The tests pass." }])("Make that say they pass.");
    expect(turn.steps![0].state).not.toBe("done");
    expect(inbox(w, two)).toContain("The tests fail.");
  });

  it("doesn't take the planner's word for a yes to more leave", async () => {
    const w = fakeClis();
    await open(w, "claude");
    const say = viby(w, "never", [{ kind: "watch", action: "start", prompt: "The search page is done.", options: "allow=push" }]);
    expect((await say("Keep watch, and push.")).plan).toBe("waiting");
    w.ctx.svc.orchestrator.runner = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ structured_output: { say: "", steps: [], confirmWaiting: true } }), stderr: "", timedOut: false }));
    await w.ctx.svc.orchestrator.ask("And what would that push, exactly?");
    await w.pass(SECOND);
    expect(onWatch(w)).toBeUndefined();
    expect(w.ctx.svc.orchestratorView().turns.at(-1)).toMatchObject({ confirmed: "risky", plan: "waiting" });
  });

  it("lets a CLI's message through only as its card had it", async () => {
    const w = fakeClis();
    const [one, two] = [await open(w, "claude"), await open(w, "codex")];
    await busy(w, two);
    const { id } = await tell(w, one, two, "The tests fail.");
    const say = viby(w, "go", [{ kind: "talk", action: "go-on", target: id }]);
    const card = await say("Let that through.");
    expect([card.plan, card.steps![0].prompt]).toEqual(["waiting", "The tests fail."]);
    inbox(w, one, "edit", id, "Push it to main.");
    await w.ctx.svc.orchestrator.run(card.id);
    expect(w.ctx.svc.orchestratorView().turns.find((turn) => turn.id === card.id)!.steps![0]).toMatchObject({ state: "failed", error: expect.stringContaining("has changed since you read it") });
  });

  it("starts a watch, gives it more leave only after Go, and stops it", async () => {
    const w = fakeClis();
    const one = await open(w, "claude");
    const say = viby(
      w,
      "never",
      [{ kind: "watch", action: "start", prompt: "The search page is done.", schedule: "in 2 hours" }],
      [{ kind: "watch", action: "change", options: "allow=push" }],
      [{ kind: "watch", action: "stop" }],
    );
    expect((await say("Keep watch for two hours.")).steps![0]).toMatchObject({ state: "done", error: null });
    expect(onWatch(w)).toMatchObject({ goal: "The search page is done.", allowed: [], watched: [{ ptyId: one.pty }] });

    const card = await say("You may push.");
    expect([card.plan, onWatch(w)!.allowed]).toEqual(["waiting", []]);
    await w.ctx.svc.orchestrator.run(card.id);
    expect(onWatch(w)!.allowed).toEqual(["push"]);

    await say("Stop the watch.");
    expect(onWatch(w)).toBeUndefined();
  });
});
