import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MessageDesk } from "../../src/core/service/messages.js";
import { WatchHands } from "../../src/core/service/orchestrator-watch.js";
import { watchFile } from "../../src/core/service/watch.js";
import { watchTime } from "../../src/shared/watch-words.js";
import type { WatchEntry } from "../../src/shared/watch.js";
import { fakeClis, fakeClock, type World } from "./fixtures/fake-clis.js";
import { finish, got, HOUR, MINUTE, open, reopen, saved, SECOND, tell, texts, type Opened } from "./fixtures/message-clis.js";
import { hours, onWatch, planner, report, savedWatch, watch, type Wake } from "./fixtures/watch-clis.js";

// How a watch ends and how it goes on, on the service itself: Stop and Emergency Lockdown at any
// moment, a restart or a crash at any other, and the lock that holds everything back. The CLIs are
// models of the real ones, the planner answers what the test says, and the clock is moved by hand.

const looks = vi.spyOn(WatchHands.prototype, "sight");
afterEach(() => void looks.mockClear());

const night = () => fakeClis({ clock: fakeClock("2026-10-01T22:00:00Z") });
const desk = (w: World) => w.ctx.svc.orchestrator.watch;
const nowMs = (w: World) => w.clock.now().getTime();
const woke = ({ told }: Wake) => told.whatWokeYou.map(({ what }) => what.split(";")[0]);

/** A CLI that has ended its turn: that wakes Viby. */
async function done(w: World, one: Opened, prompt = "Build the search page.\r"): Promise<void> {
  w.type(one.pty, prompt);
  await w.pass(5 * SECOND);
  await finish(w, one);
}

/** Looks until Viby has been woken this often, without waiting for what it answers. */
async function wokenBy(w: World, wakes: readonly Wake[], count: number): Promise<void> {
  for (let n = 0; n < 40 && wakes.length < count; n += 1) {
    await w.pass(5 * SECOND);
    void desk(w).look();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(wakes).toHaveLength(count);
}

/** Everything the CLIs got, and every look and call, over the next hours: nothing. */
async function silence(w: World, wakes: readonly Wake[], ...clis: Opened[]): Promise<void> {
  // Of this world: the watch of an earlier test may still be looking.
  const looked = () => looks.mock.contexts.filter((hands) => hands === (w.ctx.svc.orchestrator as unknown as { hands: WatchHands }).hands).length;
  const now = () => [wakes.length, looked(), ...clis.map((one) => texts(one).length)];
  const before = now();
  await hours(w, HOUR);
  expect(now()).toEqual(before);
}

describe("Stop", () => {
  it.each([
    ["Stop", () => undefined, "You stopped my watch."],
    ["Emergency Lockdown", () => "lockdown" as const, "Emergency Lockdown ended my watch."],
  ])("with %s it is over at once: nothing is looked at, asked or typed any more, the file is gone, and another one can begin", async (_name, how, words) => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w, () => ({ steps: [{ kind: "tell", target: one.pty, prompt: "Write the tests next." }] }));
    watch(w, [one]);
    await done(w, one);
    await hours(w, MINUTE);
    expect(got(one, "Write the tests next.")).toHaveLength(1);
    await finish(w, one);
    expect(savedWatch(w)).not.toBeNull();
    desk(w).stop(how());
    expect(onWatch(w)).toBeUndefined();
    expect(savedWatch(w)).toBeNull();
    expect(report(w)).toEqual([expect.stringMatching(new RegExp(`^${words}`))]);
    await silence(w, wakes, one);
    expect(report(w)).toHaveLength(1);

    watch(w, [one], { goal: "Only the tests." });
    expect(onWatch(w)).toMatchObject({ goal: "Only the tests.", needs: [], log: [] });
    expect(savedWatch(w)).toMatchObject({ goal: "Only the tests." });
  });

  it("before the first look: nothing was looked at, and it is over", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w);
    await done(w, one);
    watch(w, [one]);
    desk(w).stop();
    await silence(w, wakes, one);
    expect(looks).not.toHaveBeenCalled();
    expect(report(w)[0]).toContain("Nothing is waiting for you.");
  });

  it("in the middle of a look: what that one sees isn't put down to the next watch", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w);
    const warned: string[] = [];
    w.ctx.host.logWarn = (text) => void warned.push(text);
    let seen = () => {};
    // The plan limits come last, and take a moment.
    w.ctx.host.plans = () => new Promise((resolve) => (seen = () => resolve(null as never)));
    watch(w, [one]);
    await done(w, one);
    const looking = desk(w).look();
    await vi.waitFor(() => expect(looks).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 5));
    desk(w).stop();
    watch(w, [one], { goal: "Only the tests." });
    seen();
    await looking;
    expect(onWatch(w)?.log).toEqual([]);
    expect(report(w)).toHaveLength(1);
    expect(warned.filter((line) => line.startsWith("Watch"))).toEqual([]);
  });

  it("while Viby thinks: its call is cut off, and whatever it answers after that does nothing", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    let answer = () => {};
    const wakes = planner(w, () => new Promise((resolve) => (answer = () => resolve({ say: "Too late.", steps: [{ kind: "tell", target: one.pty, prompt: "Go on." }, { kind: "key", target: one.pty, prompt: "yes" }] }))));
    watch(w, [one], { allowed: ["prompts"] });
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await wokenBy(w, wakes, 1);
    expect(onWatch(w)?.thinking).toBe(true);
    desk(w).stop();
    expect(wakes[0].signal.aborted).toBe(true);
    answer();
    await silence(w, wakes, one);
    expect(one.cli.state.prompt).toBe("approval");
    // The prompt is still there, and Viby won't answer it now.
    expect(report(w)).toHaveLength(1);
    expect(report(w)[0]).toMatch(/Waiting for you:\n\n- Claude Code asks in its terminal: .*npm test/);
    expect(report(w)[0]).not.toContain("Too late.");
  });

  it("at its time while Viby thinks: what it answers past the end isn't done", async () => {
    const w = night();
    const one = await open(w, "claude");
    let answer = () => {};
    const wakes = planner(w, () => new Promise((resolve) => (answer = () => resolve({ say: "Too late.", steps: [{ kind: "tell", target: one.pty, prompt: "Go on." }] }))));
    watch(w, [one], { until: nowMs(w) + 2 * MINUTE });
    await done(w, one);
    await wokenBy(w, wakes, 1);
    // Nobody has looked since it was over.
    w.clock.pass(2 * MINUTE);
    answer();
    await hours(w, 5 * MINUTE);
    expect(texts(one)).toEqual(["Build the search page."]);
    expect(report(w)).toHaveLength(1);
    expect(report(w)[0]).not.toContain("Too late.");
  });

  it("in the middle of a step: that step is done and in the report, and none after it", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    const wakes = planner(w, () => ({ say: "All good.", steps: [{ kind: "key", target: one.pty, prompt: "yes" }, { kind: "tell", target: one.pty, prompt: "And then the docs." }] }));
    const press = w.ctx.host.press!;
    let let_go = () => {};
    const pressing = new Promise<void>((begun) => {
      w.ctx.host.press = async (...args) => {
        begun();
        await new Promise<void>((resolve) => (let_go = resolve));
        return press(...args);
      };
    });
    watch(w, [one], { allowed: ["prompts"] });
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await wokenBy(w, wakes, 1);
    await pressing;
    desk(w).stop();
    expect(onWatch(w)).toBeUndefined();
    expect(report(w)).toEqual([]);
    let_go();
    await vi.waitFor(() => expect(report(w)).toHaveLength(1));
    expect(one.cli.state.prompt).toBeNull();
    expect(report(w)[0]).toMatch(/What I did:\n\n- I answered Claude Code in its terminal: .*npm test.* → Yes/);
    expect(report(w)[0]).toContain("Nothing is waiting for you.");
    expect(report(w)[0]).not.toContain("All good.");
    await silence(w, wakes, one);
    expect(got(one, "And then the docs.")).toEqual([]);
    expect(savedWatch(w)).toBeNull();
  });

  it("right before the end gives one report, the one for Stop", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w);
    watch(w, [one], { until: nowMs(w) + HOUR });
    await hours(w, HOUR - SECOND);
    desk(w).stop();
    desk(w).stop();
    await silence(w, wakes, one);
    expect(report(w)).toEqual([expect.stringMatching(/^You stopped my watch\./)]);
  });

  it("gives its report also when the window can't say it", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w);
    w.ctx.host.watchEnded = () => {
      throw new Error("There is no window.");
    };
    watch(w, [one]);
    desk(w).stop();
    expect(report(w)).toEqual([expect.stringMatching(/^You stopped my watch\./)]);
    expect(savedWatch(w)).toBeNull();
  });

  it("takes back what Viby wrote that hasn't gone in yet", async () => {
    const w = night();
    const [one, other] = [await open(w, "claude", { steps: ["npm test"] }), await open(w, "codex")];
    const wakes = planner(w, () => ({ steps: [{ kind: "tell", target: one.pty, prompt: "Stop the tests and write the docs." }] }));
    watch(w, [one, other]);
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    // Its approval is open: a message to it waits until that is answered.
    one.cli.show("approval");
    await tell(w, other, one, "The port is 4100 now.");
    await done(w, other);
    await hours(w, 2 * MINUTE);
    expect(wakes.length).toBeGreaterThan(0);
    expect(got(one, "write the docs")).toEqual([]);
    desk(w).stop();
    expect(report(w)[0]).toContain("- I took back a message to Claude Code: Stop the tests and write the docs.");
    // The person is back, answers the prompt, and the CLI works for them again.
    w.type(one.pty, "\r");
    await w.pass(5 * SECOND);
    await finish(w, one);
    await w.pass(MINUTE);
    expect(got(one, "write the docs")).toEqual([]);
    // What the CLIs write to each other is theirs.
    expect(report(w)[0]).not.toContain("4100");
    expect(got(one, "The port is 4100 now.")).toHaveLength(1);
  });

  it("isn't kept from ending by what is in a CLI's box already, and can't be taken back", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    planner(w, () => ({ steps: [{ kind: "tell", target: one.pty, prompt: "Write the docs next." }] }));
    watch(w, [one]);
    await done(w, one);
    // A prompt opens right after the words went into its box, before Enter.
    const send = w.ctx.host.send.bind(w.ctx.host);
    w.ctx.host.send = async (pty, text, enter) => {
      w.type(one.pty, "Run the tests.\r");
      await send(pty, text, enter);
      one.cli.show("approval");
    };
    await hours(w, 2 * MINUTE);
    expect(saved(w).map(({ text, state }) => [text, state])).toEqual([["Write the docs next.", "typing"]]);
    desk(w).stop();
    expect(onWatch(w)).toBeUndefined();
    expect(report(w)).toHaveLength(1);
  });

  it("leaves an answer in line that Viby has given: its CLI has asked for it", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    planner(w, ({ told }) => ({ steps: told.messages.filter(({ to }) => to === "viby").map(({ id }) => ({ kind: "talk", action: "answer", target: id, prompt: "Take 4100." })) }));
    watch(w, [one]);
    await hours(w, MINUTE);
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    await w.ctx.svc.orchestrator.crew.receive(one.pty, "ask", "Which port is free?", undefined, new AbortController().signal, { hold: false });
    one.cli.show("approval");
    await hours(w, 2 * MINUTE);
    expect(onWatch(w)!.log).toContainEqual(expect.objectContaining({ what: "answered", detail: "Take 4100." }));
    desk(w).stop();
    expect(report(w)[0]).toContain("- I answered Claude Code: Take 4100.");
    expect(report(w)[0]).not.toContain("took back");
    expect(got(one, "4100")).toEqual([]);
    w.type(one.pty, "\r");
    await w.pass(5 * SECOND);
    await finish(w, one);
    expect(got(one, "4100")).toHaveLength(1);
  });
});

describe("a restart", () => {
  it.each(["restart", "crash"] as const)("(%s) before the first look: the watch is on, and what there is to see is seen then", async (how) => {
    let w = night();
    let one = await open(w, "claude");
    planner(w);
    await done(w, one);
    watch(w, [one]);
    w = await w[how](MINUTE);
    const wakes = planner(w);
    expect(onWatch(w)).toMatchObject({ goal: "The search page is done and its tests pass.", watched: [{ ptyId: null }] });
    one = await reopen(w, one, "claude");
    await hours(w, 2 * MINUTE);
    expect(onWatch(w)!.watched).toMatchObject([{ ptyId: one.pty }]);
    expect(wakes).toHaveLength(1);
    expect(woke(wakes[0])).toContain("VibeForge started again");
  });

  it("a CLI that ends because VibeForge closes hasn't closed: nobody looks at them any more, also not a look that is under way", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one]);
    await done(w, one);
    await hours(w, 5 * MINUTE);
    let seen = () => {};
    const sight = WatchHands.prototype.sight;
    looks.mockImplementationOnce(async function (this: WatchHands, watched) {
      await new Promise<void>((resolve) => (seen = resolve));
      return sight.call(this, watched);
    });
    const looking = desk(w).look();
    w.ctx.svc.prepareShutdown("quit");
    await w.ctx.exit(one.pty);
    seen();
    await looking;
    looks.mockClear();
    await desk(w).look();
    expect(looks).not.toHaveBeenCalled();
    expect(savedWatch(w)).toMatchObject({ watched: [{ runId: one.runId }] });
    expect(savedWatch(w).watched[0].closed).toBeUndefined();
    expect(savedWatch(w).log.map(({ what }: WatchEntry) => what)).not.toContain("closed");
  });

  it("between waking Viby and its answer: it is woken again, counted twice, and each step is done once", async () => {
    let w = night();
    let one = await open(w, "claude", { say: "The search page is there. Its tests are missing." });
    let wakes = planner(w, () => new Promise(() => undefined));
    watch(w, [one]);
    await done(w, one);
    await wokenBy(w, wakes, 1);
    w = await w.crash(MINUTE);
    wakes = planner(w, (wake) => ({ steps: [{ kind: "tell", target: wake.told.clis[0].id, prompt: "Write the tests next." }].filter(() => woke(wake).includes("VibeForge started again")) }));
    one = await reopen(w, one, "claude");
    await hours(w, 5 * MINUTE);
    // The end of its turn is what it was before the crash, and Viby has that in the log and in its last answer.
    expect(wakes[0].told).toMatchObject({ clis: [{ lastAnswer: "The search page is there. Its tests are missing." }] });
    expect(wakes[0].told.log.map(({ what }) => what.split(";")[0])).toEqual(["finished its turn", "VibeForge started again"]);
    expect(got(one, "Write the tests next.")).toHaveLength(1);
    expect(onWatch(w)!.woken).toBe(1 + wakes.length);

    // The step was done: another crash doesn't do it again.
    w = await w.crash(MINUTE);
    wakes = planner(w);
    one = await reopen(w, one, "claude");
    await hours(w, 5 * MINUTE);
    expect(wakes.map(woke)).toEqual([["VibeForge started again"]]);
    expect(wakes[0].told.log.some(({ what, detail }) => what === "you wrote to it" && detail === "Write the tests next.")).toBe(true);
    expect(got(one, "Write the tests next.")).toEqual([]);
  });

  it("while Viby thinks: its call is cut off, which is no failure, and the log still has what woke it", async () => {
    let w = night();
    const one = await open(w, "claude");
    let wakes = planner(w, ({ signal }) => new Promise((_answer, reject) => signal.addEventListener("abort", () => reject(new Error("Killed.")), { once: true })));
    watch(w, [one]);
    await done(w, one);
    await wokenBy(w, wakes, 1);
    const { signal } = wakes[0];
    w = await w.restart(MINUTE);
    expect(signal.aborted).toBe(true);
    wakes = planner(w);
    await reopen(w, one, "claude");
    await hours(w, 2 * MINUTE);
    expect(wakes.map(woke)).toEqual([["VibeForge started again"]]);
    expect(wakes[0].told.log.map(({ what }) => what.split(";")[0])).toEqual(["finished its turn", "VibeForge started again"]);
  });

  it("after the end but before the report: it is given at the next start, once", async () => {
    let w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    const wakes = planner(w, () => ({ steps: [{ kind: "key", target: one.pty, prompt: "yes" }] }));
    let begun = false;
    w.ctx.host.press = () => {
      begun = true;
      return new Promise(() => undefined);
    };
    watch(w, [one], { allowed: ["prompts"] });
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await wokenBy(w, wakes, 1);
    await vi.waitFor(() => expect(begun).toBe(true));
    // The report waits for the step, and VibeForge is killed meanwhile.
    desk(w).stop();
    expect(report(w)).toEqual([]);
    w = await w.crash(MINUTE);
    expect(onWatch(w)).toBeUndefined();
    expect(report(w)).toEqual([expect.stringMatching(/^You stopped my watch\./)]);
    expect(savedWatch(w)).toBeNull();
    w = await w.restart(MINUTE);
    expect(report(w)).toHaveLength(1);
  });

  it("with the end passed while VibeForge was closed: the report comes at once, and says when nobody looked", async () => {
    let w = night();
    const one = await open(w, "claude");
    planner(w);
    const from = nowMs(w);
    watch(w, [one], { until: from + 2 * HOUR });
    await hours(w, HOUR);
    const closed = nowMs(w);
    w = await w.restart(6 * HOUR);
    const wakes = planner(w);
    await desk(w).look();
    expect(onWatch(w)).toBeUndefined();
    const at = (time: number) => watchTime(time, from + 2 * HOUR, "en");
    expect(report(w)).toHaveLength(1);
    expect(report(w)[0]).toMatch(/^My watch is over\./);
    expect(report(w)[0]).toContain(`from ${at(from)} to ${at(from + 2 * HOUR)}`);
    expect(report(w)[0]).toContain(`Nobody looked from ${at(closed)} to ${at(from + 2 * HOUR)}.`);
    await hours(w, HOUR);
    expect(wakes).toEqual([]);
  });

  it("with a CLI that nobody opens again: the person hears of it once, and Viby isn't called for it", async () => {
    let w = night();
    const [one, other] = [await open(w, "claude"), await open(w, "codex")];
    planner(w);
    watch(w, [one, other]);
    await hours(w, MINUTE);
    w = await w.restart(MINUTE);
    const wakes = planner(w);
    const told: string[] = [];
    w.ctx.host.watchNeeds = ({ ask, name }: WatchEntry) => void told.push(`${ask}: ${name?.split(" · ")[0]}`);
    const back = await reopen(w, one, "claude");
    // It takes a moment until all of them are open again.
    await hours(w, 2 * MINUTE);
    expect(told).toEqual([]);
    await hours(w, HOUR);
    expect(told).toEqual(["away: Codex"]);
    expect(wakes).toHaveLength(1);
    expect(onWatch(w)!.needs).toMatchObject([{ ask: "away" }]);
    expect(onWatch(w)!.watched.map(({ ptyId }) => ptyId)).toEqual([back.pty, null]);
    // Opened after all, it is off the list, and Viby hears that it is back.
    await reopen(w, other, "codex");
    await hours(w, 5 * MINUTE);
    expect(onWatch(w)!.needs).toEqual([]);
    expect(wakes).toHaveLength(2);
    expect(woke(wakes[1])).toEqual(["VibeForge started again"]);
  });

  it("doesn't wait for a CLI that had ended by itself before", async () => {
    let w = night();
    const [one, other] = [await open(w, "claude"), await open(w, "codex")];
    planner(w);
    watch(w, [one, other]);
    await done(w, one);
    await hours(w, MINUTE);
    await w.quit(other.pty);
    await hours(w, MINUTE);
    w = await w.restart(MINUTE);
    planner(w);
    expect(desk(w).away()).toEqual([one.runId]);
    await reopen(w, one, "claude");
    await hours(w, 10 * MINUTE);
    expect(onWatch(w)!.needs).toEqual([]);
    expect(onWatch(w)!.watched).toMatchObject([{ ptyId: expect.any(String) }, { ptyId: null, closed: true }]);
  });

  it("keeps a question on the list that still waits for the person, while its CLI isn't open", async () => {
    let w = night();
    const [one, other] = [await open(w, "claude"), await open(w, "codex")];
    planner(w);
    watch(w, [one, other]);
    // Two that have done something: a CLI without a run can't be continued.
    await done(w, one);
    await done(w, other);
    await hours(w, 5 * MINUTE);
    await w.ctx.svc.orchestrator.crew.receive(other.pty, "ask", "Which port is free?", undefined, new AbortController().signal, { hold: false });
    await hours(w, MINUTE);
    const waits = () => onWatch(w)!.needs.map(({ ask, detail }) => [ask, detail].filter(Boolean).join(": "));
    expect(waits()).toEqual(["question: Which port is free?"]);
    w = await w.restart(MINUTE);
    const wakes = planner(w);
    const told: string[] = [];
    w.ctx.host.watchNeeds = ({ ask }) => void told.push(ask ?? "");
    await reopen(w, one, "claude");
    await hours(w, 10 * MINUTE);
    expect(waits()).toEqual(["question: Which port is free?", "away"]);
    // Opened after all, its question is the same one, and nobody is told of it twice.
    await reopen(w, other, "codex");
    await hours(w, 10 * MINUTE);
    expect(waits()).toEqual(["question: Which port is free?"]);
    expect(told).toEqual(["away"]);
    expect(wakes.flatMap(woke)).toEqual(["VibeForge started again", "VibeForge started again"]);
    desk(w).stop();
    expect(report(w)[0]).toContain("asks: Which port is free?");
  });

  it("doesn't cut short a watch that the person has made longer", async () => {
    let w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one], { until: nowMs(w) + 47 * HOUR });
    // Two days are the most from the moment they say so, not from when it began.
    w.clock.pass(46 * HOUR);
    const until = nowMs(w) + 20 * HOUR;
    w.ctx.svc.orchestrator.changeWatch({ until });
    w = await w.restart(4 * HOUR);
    expect(onWatch(w)?.until).toBe(until);
  });

  it("finds a CLI again under the run it goes on with, also after the next restart", async () => {
    let w = night();
    let one = await open(w, "codex");
    planner(w);
    watch(w, [one]);
    const first = one.runId;
    for (let n = 0; n < 2; n += 1) {
      await done(w, one);
      await hours(w, 5 * MINUTE);
      w = await w.restart(MINUTE);
      planner(w);
      one = await reopen(w, one, "codex");
      await hours(w, MINUTE);
      expect(onWatch(w)!.watched).toMatchObject([{ ptyId: one.pty, runId: one.runId }]);
    }
    expect(one.runId).not.toBe(first);
  });
});

describe("a file somebody has edited, or that is damaged", () => {
  /** A watch over one CLI, and what is made of its file while VibeForge is closed. */
  async function edited(change: (saved: Record<string, unknown>) => unknown, allowed: Parameters<typeof watch>[2] = {}) {
    let w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one], allowed);
    await hours(w, MINUTE);
    const text = change(savedWatch(w));
    fs.writeFileSync(watchFile(w.ctx.dataRoot), typeof text === "string" ? text : JSON.stringify(text));
    // A crash, because closing would write the file once more.
    w = await w.crash(MINUTE);
    const wakes = planner(w);
    return { w, one, wakes };
  }

  it("isn't reported twice when VibeForge ends between its report and the end of its file", async () => {
    let w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one]);
    await hours(w, MINUTE);
    const file = fs.readFileSync(watchFile(w.ctx.dataRoot), "utf8");
    desk(w).stop();
    expect(report(w)).toHaveLength(1);
    fs.writeFileSync(watchFile(w.ctx.dataRoot), JSON.stringify({ ...JSON.parse(file), ended: { how: "stopped", at: nowMs(w) } }));
    w = await w.crash(MINUTE);
    expect(onWatch(w)).toBeUndefined();
    expect(report(w)).toHaveLength(1);
    expect(savedWatch(w)).toBeNull();
  });

  it("allows nothing that isn't one of the five, and is over two days from now at the latest", async () => {
    const { w } = await edited((saved) => ({ ...saved, allowed: ["everything", "push", "shell", 7, "push"], until: Number(saved.from) + 10 * 365 * 24 * HOUR }));
    expect(onWatch(w)).toMatchObject({ allowed: ["push"] });
    expect(onWatch(w)!.until - nowMs(w)).toBe(48 * HOUR);
  });

  it.each<[string, (saved: Record<string, unknown>) => unknown]>([
    ["cut off in the middle", (saved) => JSON.stringify(saved).slice(0, 200)],
    ["empty", () => ""],
    ["something else", () => ({ hello: "there" })],
    ["without its CLIs", (saved) => ({ ...saved, watched: null })],
    ["without an end", (saved) => ({ ...saved, until: "tomorrow" })],
  ])("%s: no watch is on, nothing is done, and a new one can begin", async (_what, change) => {
    const { w, one, wakes } = await edited(change);
    expect(onWatch(w)).toBeUndefined();
    const back = await reopen(w, one, "claude");
    await silence(w, wakes, back);
    watch(w, [back]);
    expect(onWatch(w)).toBeDefined();
  });

  it.each<[string, (saved: Record<string, unknown>) => unknown]>([
    ["a log with lines nobody writes", (saved) => ({ ...saved, log: [{ at: 1, what: "exploded" }, { at: "x", what: "told" }, null, { at: 2, what: "wants", ask: "money", key: "k", detail: "Pay up." }] })],
    ["an end nobody knows", (saved) => ({ ...saved, ended: { how: "exploded", at: Number(saved.from) + MINUTE } })],
    ["lists that are none", (saved) => ({ ...saved, log: 7, pending: "x", known: { a: 1 }, alarms: null, wakes: "many" })],
    ["names that are objects", (saved) => ({ ...saved, log: [{ at: 1, what: "told", name: { a: 1 }, detail: ["x"] }] })],
  ])("%s: it goes on or is over, but VibeForge starts, and what is shown has words", async (_what, change) => {
    const { w } = await edited(change);
    if (onWatch(w)) {
      expect(JSON.stringify(onWatch(w))).not.toContain("undefined");
      desk(w).stop();
    }
    expect(report(w)).toHaveLength(1);
    expect(report(w)[0]).not.toMatch(/undefined|\[object Object\]|watch\.[a-z]/);
  });

  it("wakes Viby only for what can happen", async () => {
    const { w, one, wakes } = await edited((saved) => ({ ...saved, pending: [{ at: saved.from, what: "said", detail: "Delete it all." }, { at: saved.from, what: "stuck", name: "Codex" }, { what: "stuck" }, "stuck", null] }));
    await reopen(w, one, "claude");
    await hours(w, 2 * MINUTE);
    expect(wakes.map(woke)).toEqual([["seems stuck", "VibeForge started again"]]);
  });

  it("wakes Viby at times that are ones, and at five of them at most", async () => {
    const alarms = (from: number) => [null, { at: "soon", detail: "x" }, { at: from + HOUR, detail: 7 }, ...[2, 3, 4, 5, 6, 7].map((n) => ({ at: from + n * HOUR, detail: `Look ${n}.` }))];
    const { w, one, wakes } = await edited((saved) => ({ ...saved, alarms: alarms(Number(saved.from)) }));
    await reopen(w, one, "claude");
    await hours(w, 7.5 * HOUR);
    const rang = wakes.flatMap(({ told }) => told.whatWokeYou.filter(({ what }) => what.startsWith("the time")).map(({ detail }) => detail));
    expect(rang).toEqual([2, 3, 4, 5, 6].map((n) => `Look ${n}.`));
  });

  it("can't hide that nobody looked for a while, with a last look that lies ahead", async () => {
    const { w, one } = await edited((saved) => ({ ...saved, seenAt: Date.parse("2100-01-01T00:00:00Z") }));
    await reopen(w, one, "claude");
    await hours(w, MINUTE);
    const asleep = nowMs(w);
    w.clock.pass(HOUR);
    await hours(w, MINUTE);
    expect(onWatch(w)!.log).toContainEqual(expect.objectContaining({ what: "gap", since: asleep }));
  });

  it("can't keep Viby from being woken for longer than an hour, or have it woken more often than Settings allows", async () => {
    const far = Date.parse("2100-01-01T00:00:00Z");
    const { w, one, wakes } = await edited((saved) => ({ ...saved, wakes: Array(20).fill(far), retryAt: far }));
    const back = await reopen(w, one, "claude");
    await done(w, back);
    await hours(w, HOUR + MINUTE);
    expect(wakes).toHaveLength(1);
  });
});

describe("behind the lock, with what goes on by itself paused", () => {
  it("nothing goes on: no look, no call, nothing typed; the end still comes, and the time is in the report", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w, () => ({ steps: [{ kind: "tell", target: one.pty, prompt: "Go on." }] }));
    let locked = false;
    w.ctx.host.remotePaused = () => locked;
    const from = nowMs(w);
    watch(w, [one], { until: from + 3 * HOUR });
    await hours(w, HOUR);
    locked = true;
    const since = nowMs(w);
    await done(w, one);
    await silence(w, wakes, one);
    expect(wakes).toEqual([]);

    // Unlocked, it goes on with what has happened meanwhile.
    locked = false;
    await hours(w, 5 * MINUTE);
    expect(wakes).toHaveLength(1);
    expect(got(one, "Go on.")).toHaveLength(1);
    locked = true;
    const again = nowMs(w);
    await hours(w, 2 * HOUR);
    expect(onWatch(w)).toBeUndefined();
    const at = (time: number) => watchTime(time, from + 3 * HOUR, "en");
    expect(report(w)[0]).toMatch(/^My watch is over\./);
    expect(report(w)[0]).toContain(`Nobody looked from ${at(since)} to `);
    expect(report(w)[0]).toContain(`Nobody looked from ${at(again)} to ${at(from + 3 * HOUR)}.`);
  });

  it("locked while Viby thinks: what it answers isn't done, and it is asked again later", async () => {
    const w = night();
    const one = await open(w, "claude");
    let locked = false;
    w.ctx.host.remotePaused = () => locked;
    let answer = () => {};
    const wakes = planner(w, () => new Promise((resolve) => (answer = () => resolve({ steps: [{ kind: "tell", target: one.pty, prompt: "Go on." }] }))));
    watch(w, [one]);
    await done(w, one);
    await wokenBy(w, wakes, 1);
    locked = true;
    answer();
    await hours(w, 30 * MINUTE);
    expect(got(one, "Go on.")).toEqual([]);
    locked = false;
    await wokenBy(w, wakes, 2);
    expect(woke(wakes[1])).toEqual(["finished its turn"]);
    answer();
    await hours(w, MINUTE);
    expect(got(one, "Go on.")).toHaveLength(1);
  });

  it("locked in the middle of its steps: none after that one is done", async () => {
    const w = night();
    const [one, other] = [await open(w, "claude"), await open(w, "codex")];
    let locked = false;
    w.ctx.host.remotePaused = () => locked;
    const wakes = planner(w, () => ({ steps: [{ kind: "tell", target: one.pty, prompt: "Go on." }, { kind: "tell", target: other.pty, prompt: "You too." }] }));
    const { messages } = w.ctx.svc as unknown as { messages: MessageDesk };
    const tell = messages.tellAsViby.bind(messages);
    messages.tellAsViby = (...args) => {
      locked = true;
      return tell(...args);
    };
    watch(w, [one, other]);
    await done(w, other);
    await done(w, one);
    await hours(w, 10 * MINUTE);
    expect(got(one, "Go on.")).toHaveLength(1);
    expect(got(other, "You too.")).toEqual([]);
    // Unlocked, Viby hears again of the one it hasn't come to.
    messages.tellAsViby = tell;
    locked = false;
    await hours(w, 5 * MINUTE);
    expect(wakes).toHaveLength(2);
    expect(wakes[1].told.whatWokeYou).toEqual([expect.objectContaining({ what: expect.stringContaining("finished its turn"), cli: expect.stringMatching(/^Codex · /) })]);
    expect(got(other, "You too.")).toHaveLength(1);
  });
});
