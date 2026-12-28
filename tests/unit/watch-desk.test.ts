import fs from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import type { OrchestratorStep } from "../../src/core/orchestrator.js";
import type { ServiceCore } from "../../src/core/service/core.js";
import type { SideTurnResult } from "../../src/core/service/side-turn.js";
import { WatchDesk, watchFile, type Carried, type WatchHooks, type WatchInput } from "../../src/core/service/watch.js";
import { promptKey, type SeenCli, type SeenMessage, type WatchSight } from "../../src/core/watch-news.js";
import { readPromptMenu } from "../../src/shared/prompt-menu.js";
import type { Watch, WatchAsk, WatchDeed, Watched, WatchEntry, WatchReport } from "../../src/shared/watch.js";
import { tempDir } from "./fixtures/service-harness.js";

// The desk that keeps watch: when it wakes Viby, what it lets Viby do, what it notes for the
// person, and that it goes on after a restart. The CLIs and Viby are pretend ones, and the clock is
// moved by hand.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-22T22:00:00Z");

const desks: WatchDesk[] = [];
afterEach(() => {
  for (const desk of desks.splice(0)) desk.close();
});

type Doing = SeenCli["facts"]["doing"];
type Answer = { say?: string; steps?: Array<Partial<OrchestratorStep> & { kind: OrchestratorStep["kind"] }> } | { why: "timeout" | "signIn" | "failed"; detail?: string };

function world(dataRoot = tempDir()) {
  let at = START;
  let runs = 0;
  let held = false;
  let perHour = 10;
  /** The CLIs that are open, by terminal. */
  const open = new Map<string, SeenCli & { from: string[] }>();
  const messages: SeenMessage[] = [];
  const sight: WatchSight = { clis: [], messages, rings: [], limits: [] };
  const asked: Array<{ at: number; facts: Record<string, never> & { whatWokeYou: Array<{ what: string; cli?: string; detail?: string }>; goal: string; clis: unknown[] }; signal: AbortSignal }> = [];
  const carried: OrchestratorStep[] = [];
  const wanted: WatchEntry[] = [];
  const reports: Array<{ watch: Watch; report: WatchReport }> = [];
  let looks = 0;
  let answer: (events: string[]) => Answer | Promise<Answer> = () => ({});
  /** What a step that goes ahead is in the log. */
  const deeds: Partial<Record<OrchestratorStep["kind"], WatchDeed>> = { tell: "told", talk: "answered", key: "pressed", apply: "merged", discard: "discarded", start: "started" };
  let carry: (step: OrchestratorStep) => Carried | Promise<Carried> = (step) => ({ what: deeds[step.kind]!, name: open.get(step.target)?.label, detail: step.prompt });

  /** What a step that waits for the person is there. */
  const asks: Partial<Record<OrchestratorStep["kind"], WatchAsk>> = { tell: "tell", talk: "answer", key: "press", apply: "merge", discard: "discard", start: "start" };

  const core = {
    now: () => new Date(at),
    options: { dataRoot, host: { logWarn: (text: string) => void warned.push(text) } },
    store: { readSettings: () => ({ security: { secretScrubbing: true } }) },
    emit: () => {},
  } as unknown as ServiceCore;
  const warned: string[] = [];
  const hooks: WatchHooks = {
    find: (runId) => {
      const found = [...open.values()].find((cli) => cli.from.includes(runId));
      return found ? { runId: found.runId, ptyId: found.facts.id } : null;
    },
    sight: async (watched) => {
      looks += 1;
      return { ...sight, clis: watched.flatMap((cli) => open.get(cli.ptyId!) ?? []), messages: [...messages] };
    },
    think: async ({ text, signal }) => {
      const facts = JSON.parse(text);
      asked.push({ at, facts, signal });
      const given = await answer(facts.whatWokeYou.map((event: { what: string }) => event.what));
      if ("why" in given) return { ok: false, detail: "", ...given, looked: [], calls: 1 } as SideTurnResult;
      const steps = (given.steps ?? []).map((step, index) => ({ id: `s${index}`, target: "", prompt: "", ...step }) as OrchestratorStep);
      return { ok: true, say: given.say ?? "", steps, looked: [], calls: 1 };
    },
    carry: async (step) => {
      carried.push(step);
      return carry(step);
    },
    copies: () => [],
    canStart: () => ({ clis: ["Codex"], agents: [], workspaces: ["shop"] }),
    question: (id) => messages.find((message) => message.facts.id === id)?.facts.text ?? "",
    open: () => messages.filter((message) => message.toViby).map(({ facts, from }) => ({ key: `question:${facts.id}`, what: "question" as const, name: from.name, detail: facts.text })),
    takeBack: () => [],
    asks: (step) => ({ ask: asks[step.kind] ?? "other", ...(open.get(step.target) ? { name: open.get(step.target)!.label } : {}), detail: [step.target, step.prompt].filter(Boolean).join(" ") }),
    wants: (entry) => void wanted.push(entry),
    ended: (watch, report) => void reports.push({ watch, report }),
    held: () => held,
    perHour: () => perHour,
  };
  const make = () => {
    const desk = new WatchDesk(core, hooks);
    desks.push(desk);
    desk.begin();
    return desk;
  };
  let desk = make();
  /** A CLI in a terminal, picking up an earlier run when it continues one. */
  const cli = (ptyId: string, name: string, doing: Doing = "working", continues?: string): Watched => {
    runs += 1;
    const runId = `r${runs}`;
    const before = continues ? [continues] : [];
    open.set(ptyId, { runId, label: name, since: at, head: "c0", facts: { id: ptyId, name, workspace: "shop", doing }, from: [runId, ...before] });
    return { runId, label: name, ptyId };
  };
  /** That CLI does something else from now on. */
  const now = (ptyId: string, doing: Doing, more: Partial<SeenCli["facts"]> = {}) => {
    const seen = open.get(ptyId)!;
    open.set(ptyId, { ...seen, since: at, facts: { ...seen.facts, prompt: undefined, ...more, doing } });
  };
  return {
    get desk() {
      return desk;
    },
    open,
    sight,
    messages,
    asked,
    carried,
    wanted,
    reports,
    warned,
    cli,
    now,
    looks: () => looks,
    time: () => at,
    answer: (next: typeof answer) => (answer = next),
    carry: (next: typeof carry) => (carry = next),
    hold: (on: boolean) => (held = on),
    perHour: (count: number) => (perHour = count),
    start: (watched: Watched[], more: Partial<WatchInput> = {}) => desk.start({ goal: "Finish the shop.", until: at + 8 * HOUR, watched, allowed: [], engineId: "claude", ...more }),
    /** Time goes by, a look every 15 seconds. */
    pass: async (ms: number) => {
      const end = at + ms;
      while (at < end) {
        at = Math.min(at + 15 * SECOND, end);
        await desk.look();
      }
    },
    /** Time goes by and nobody looks: the computer sleeps, or VibeForge is closed. */
    skip: (ms: number) => (at += ms),
    restart: (between: () => void = () => {}) => {
      desk.close();
      open.clear();
      between();
      desk = make();
    },
    file: watchFile(dataRoot),
    saved: () => JSON.parse(fs.readFileSync(watchFile(dataRoot), "utf8")),
    whats: () => desk.current()?.log.map((entry) => entry.what) ?? [],
  };
}

const codex = { ptyId: "p1", name: "Codex" };
const claude = { ptyId: "p2", name: "Claude Code" };
const question = (id: string, text: string): SeenMessage => ({ facts: { id, kind: "question", from: "Codex", to: "Viby", age: 0, waits: "for your answer", text }, from: codex, to: { ptyId: null, name: "Viby" }, toViby: true, waits: "answer" });
/** One the two have reached their limit with. */
const limited = (id: string): SeenMessage => ({ facts: { id, kind: "update", from: "Codex", to: "Claude Code", age: 0, waits: "limit", text: "x" }, from: codex, to: claude, toViby: false, waits: "limit" });

describe("starting a watch", () => {
  it("needs a goal and CLIs, and there is one at a time", () => {
    const w = world();
    expect(w.desk.current()).toBeNull();
    expect(() => w.start([])).toThrow("Pick the CLIs to keep an eye on.");
    const codex = w.cli("p1", "Codex");
    expect(() => w.start([codex], { goal: "  " })).toThrow("Say what the watch is for.");
    expect(() => w.start(Array.from({ length: 13 }, () => codex))).toThrow("too many CLIs");
    expect(w.start([codex])).toMatchObject({ goal: "Finish the shop.", from: START, until: START + 8 * HOUR });
    expect(() => w.start([codex])).toThrow("already keeping watch");
    expect([w.desk.covers("p1"), w.desk.covers("p2")]).toEqual([true, false]);
    expect(fs.statSync(w.file).mode & 0o777).toBe(0o600);
  });

  it("tells Viby of what has already finished", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex", "finished")]);
    await w.pass(MINUTE);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0].facts.whatWokeYou).toMatchObject([{ what: "finished its turn", cli: "Codex" }]);
  });

  it("changes when the person says so, and what is so then is looked at for the new goal", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex", "finished")]);
    await w.pass(MINUTE);
    w.desk.change({ goal: "Only the tests.", until: w.time() + HOUR, allowed: ["merge"] });
    expect(w.desk.current()).toMatchObject({ goal: "Only the tests.", until: w.time() + HOUR, allowed: ["merge"] });
    await w.pass(3 * MINUTE);
    expect(w.asked.map((one) => one.facts.goal)).toEqual(["Finish the shop.", "Only the tests."]);
    expect(w.whats()).toContain("changed");
    w.desk.stop();
    expect(() => w.desk.change({ goal: "x" })).toThrow("not keeping watch");
  });

  it("changed before Viby was woken for something: that is one thing all the same, and once in the log", async () => {
    const w = world();
    const codex = w.cli("p1", "Codex");
    w.start([codex]);
    await w.pass(3 * MINUTE);
    w.now("p1", "finished");
    await w.pass(15 * SECOND);
    expect(w.asked).toHaveLength(0);
    w.desk.change({ goal: "Only the search." });
    await w.pass(2 * MINUTE);
    expect(w.asked.map(({ facts }) => facts.whatWokeYou.map(({ what }) => what))).toEqual([["finished its turn"]]);
    expect(w.whats()).toEqual(["finished", "changed"]);
  });
});

describe("waking Viby", () => {
  it("doesn't happen while a CLI just works on, however long", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")]);
    await w.pass(7 * HOUR);
    expect(w.asked).toEqual([]);
    expect(w.looks()).toBeGreaterThan(1000);
  });

  it("happens once for things that come together", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex"), w.cli("p2", "Claude Code"), w.cli("p3", "Antigravity CLI")]);
    await w.pass(MINUTE);
    w.now("p1", "finished", { lastAnswer: "Done." });
    await w.pass(15 * SECOND);
    w.now("p2", "finished");
    await w.pass(HOUR / 4);
    expect(w.asked).toHaveLength(1);
    expect(w.asked[0].facts.whatWokeYou.map((event) => event.cli)).toEqual(["Codex", "Claude Code"]);
  });

  it("comes sooner for a question than for a finished turn", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")]);
    await w.pass(MINUTE);
    w.messages.push(question("m000001", "Which port?"));
    const at = w.time();
    await w.pass(MINUTE);
    expect(w.asked[0].at - at).toBeLessThanOrEqual(30 * SECOND);
  });

  it("stays within its hourly number, and nothing is lost by waiting", async () => {
    const w = world();
    w.perHour(3);
    w.start([w.cli("p1", "Codex")]);
    // It finishes a turn every four minutes, all day long.
    for (let turn = 0; turn < 60; turn += 1) {
      w.now("p1", "working");
      await w.pass(2 * MINUTE);
      w.now("p1", "finished", { lastAnswer: `Turn ${turn}` });
      await w.pass(2 * MINUTE);
    }
    for (const one of w.asked) expect(w.asked.filter((other) => other.at > one.at - HOUR && other.at <= one.at).length).toBeLessThanOrEqual(3);
    expect(w.asked.length).toBeGreaterThanOrEqual(9);
    expect(w.desk.current()!.woken).toBe(w.asked.length);
  });

  it("is for one thing at a time: what happens while it thinks is for the next call, and what is the person's is said at once", async () => {
    const w = world();
    let done: (answer: Answer) => void = () => {};
    w.answer(() => new Promise<Answer>((resolve) => (done = resolve)));
    w.start([w.cli("p1", "Codex", "finished"), w.cli("p2", "Claude Code"), w.cli("p3", "Antigravity CLI")]);
    const goesBy = async (ms: number) => {
      for (let left = ms; left > 0; left -= 15 * SECOND) {
        w.skip(15 * SECOND);
        void w.desk.look();
        await new Promise((resolve) => setImmediate(resolve));
      }
    };
    await goesBy(MINUTE);
    expect(w.asked).toHaveLength(1);
    w.now("p2", "finished");
    w.now("p3", "needsYou", { prompt: "Run npm install?" });
    await goesBy(10 * MINUTE);
    expect(w.asked).toHaveLength(1);
    expect(w.wanted).toMatchObject([{ ask: "prompt", name: "Antigravity CLI" }]);
    w.answer(() => ({}));
    done({});
    await goesBy(MINUTE);
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1].facts.whatWokeYou.map((event) => event.cli)).toEqual(["Claude Code"]);
    expect(w.wanted).toHaveLength(1);
  });

  it("isn't needed any more when the person has seen to it first", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")]);
    await w.pass(MINUTE);
    w.now("p1", "finished");
    await w.pass(15 * SECOND);
    // Two seconds later the person typed the next thing themselves.
    w.now("p1", "working");
    await w.pass(HOUR);
    expect(w.asked).toEqual([]);
    expect(w.whats()).toEqual(["finished"]);
  });

  it("comes with the slow look only when something has changed since, and not for what Viby did itself", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex", "finished")]);
    w.answer(() => {
      w.now("p1", "working");
      return { steps: [{ kind: "tell", target: "p1", prompt: "Go on with the cart." }] };
    });
    await w.pass(2 * HOUR);
    expect(w.asked).toHaveLength(1);
    // It commits, and works on.
    w.open.get("p1")!.head = "c1";
    await w.pass(MINUTE);
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1].facts.whatWokeYou.map((event) => event.what)).toEqual(["regular look: something has changed since the last one"]);
    // More commits: once in half an hour, not each time.
    for (let n = 2; n < 15; n += 1) {
      w.open.get("p1")!.head = `c${n}`;
      await w.pass(5 * MINUTE);
    }
    expect(w.asked).toHaveLength(4);
  });

  it("isn't for what comes of Viby's own words a moment later, however long that goes on", async () => {
    const w = world();
    w.answer(() => ({ steps: [{ kind: "tell", target: "p1", prompt: "Write the tests." }] }));
    w.start([w.cli("p1", "Codex", "finished")]);
    await w.pass(MINUTE);
    expect(w.asked).toHaveLength(1);
    // It takes a while to begin.
    w.now("p1", "working");
    await w.pass(5 * HOUR);
    expect(w.asked).toHaveLength(1);
  });

  it("is tried again later when it fails, with everything that has happened, and the person hears of it", async () => {
    const w = world();
    w.answer(() => ({ why: "timeout" }));
    w.start([w.cli("p1", "Codex", "finished"), w.cli("p2", "Claude Code")]);
    await w.pass(8 * MINUTE);
    w.now("p2", "finished");
    await w.pass(3 * HOUR - 8 * MINUTE);
    const tries = w.asked.map((one) => Math.round((one.at - w.asked[0].at) / MINUTE));
    expect(tries.slice(0, 5)).toEqual([0, 5, 15, 35, 75]);
    expect(w.wanted).toEqual([{ at: expect.any(Number), what: "wants", ask: "asleep", why: "Viby's CLI took too long to answer.", key: "asleep" }]);
    w.answer(() => ({ say: "Both are done." }));
    await w.pass(HOUR);
    expect(w.asked.at(-1)!.facts.whatWokeYou.map((event) => event.cli)).toEqual(["Codex", "Claude Code"]);
    // It works again, so nobody has to see to that any more.
    w.desk.stop();
    expect(w.reports[0].report.needs).toEqual([]);
    expect(w.reports[0].report.decided).toMatchObject([{ what: "said", detail: "Both are done." }]);
  });
});

describe("what Viby does on a watch", () => {
  const finished = async (steps: Array<Partial<OrchestratorStep> & { kind: OrchestratorStep["kind"] }>, allowed: Watch["allowed"] = []) => {
    const w = world();
    w.answer(() => ({ steps }));
    w.start([w.cli("p1", "Codex", "finished")], { allowed });
    await w.pass(MINUTE);
    return w;
  };

  it("messages and answers go out by themselves, and are in the log", async () => {
    const w = await finished([{ kind: "tell", target: "p1", prompt: "Go on with the cart." }]);
    expect(w.carried.map((step) => [step.kind, step.target])).toEqual([["tell", "p1"]]);
    expect(w.desk.current()!.log.at(-1)).toMatchObject({ what: "told", name: "Codex", detail: "Go on with the cart." });
    expect(w.wanted).toEqual([]);
  });

  it.each<[string, Partial<OrchestratorStep> & { kind: OrchestratorStep["kind"] }]>([
    ["merging", { kind: "apply", target: "copy-1" }],
    ["discarding", { kind: "discard", target: "copy-1" }],
    ["a command", { kind: "shell", prompt: "git push" }],
    ["starting a CLI", { kind: "start", prompt: "Do it" }],
    ["answering a prompt", { kind: "key", target: "p1", prompt: "yes" }],
    ["stopping a CLI", { kind: "stop", target: "p1" }],
    ["settings", { kind: "settings", target: "viby.confirm", prompt: "never" }],
    ["telling a CLI to merge", { kind: "tell", target: "p1", prompt: "Looks good. Merge it into main." }],
    ["a command of the CLI's own", { kind: "tell", target: "p1", prompt: "/clear" }],
    ["a CLI it doesn't look after", { kind: "tell", target: "p9", prompt: "Hello" }],
  ])("%s waits for the person, with a notification", async (_name, step) => {
    const w = await finished([step]);
    expect(w.carried).toEqual([]);
    expect(w.wanted).toHaveLength(1);
    w.desk.stop();
    expect(w.reports[0].report.needs).toHaveLength(1);
  });

  it("what the person allowed goes ahead, and nothing beside it", async () => {
    const w = await finished(
      [
        { kind: "apply", target: "copy-1" },
        { kind: "discard", target: "copy-2" },
        { kind: "key", target: "p1", prompt: "yes" },
        { kind: "key", target: "p1", prompt: "ctrl+c" },
        { kind: "key", target: "p1", prompt: "escape" },
      ],
      ["merge", "prompts"],
    );
    expect(w.carried.map((step) => `${step.kind} ${step.prompt}`)).toEqual(["apply ", "key yes"]);
    expect(w.wanted).toHaveLength(3);
  });

  it("the same thing is brought to the person once, not every time Viby wants it", async () => {
    const w = world();
    w.answer(() => ({ steps: [{ kind: "apply", target: "copy-1" }] }));
    w.start([w.cli("p1", "Codex", "finished")]);
    for (let turn = 0; turn < 4; turn += 1) {
      await w.pass(5 * MINUTE);
      w.now("p1", "working");
      await w.pass(MINUTE);
      w.now("p1", "finished");
    }
    expect(w.asked.length).toBeGreaterThan(2);
    expect(w.wanted).toHaveLength(1);
  });

  it("a CLI it may start is looked after from then on", async () => {
    const w = world();
    w.carry((step) => ({ what: "started", name: "Claude Code", detail: step.prompt, started: w.cli("p2", "Claude Code") }));
    w.answer((events) => (events.includes("finished its turn") && w.carried.length === 0 ? { steps: [{ kind: "start", prompt: "Review it" }] } : {}));
    w.start([w.cli("p1", "Codex", "finished")], { allowed: ["start"] });
    await w.pass(MINUTE);
    expect(w.desk.covers("p2")).toBe(true);
    w.now("p2", "finished");
    await w.pass(5 * MINUTE);
    expect(w.asked.at(-1)!.facts.whatWokeYou.map((event) => event.cli)).toEqual(["Claude Code"]);
  });

  it("a step that goes wrong is in the log, and the ones after it still go", async () => {
    const w = world();
    w.carry((step) => {
      if (step.prompt === "one") throw new Error("That CLI isn't running any more.");
      return { what: "told", name: "Codex", detail: step.prompt };
    });
    w.answer(() => ({ steps: [{ kind: "tell", target: "p1", prompt: "one" }, { kind: "tell", target: "p1", prompt: "two" }] }));
    w.start([w.cli("p1", "Codex", "finished")]);
    await w.pass(MINUTE);
    expect(w.desk.current()!.log.slice(-2)).toMatchObject([{ what: "problem", ask: "tell", name: "Codex", detail: "p1 one", why: "That CLI isn't running any more." }, { what: "told", detail: "two" }]);
  });

  it("a key that is no answer isn't pressed: it is for the person", async () => {
    const w = await finished([{ kind: "key", target: "p1", prompt: "whichever is better" }], ["prompts"]);
    expect(w.carried).toEqual([]);
    expect(w.wanted).toMatchObject([{ ask: "press", detail: "p1 whichever is better" }]);
  });

  it("a time to be woken at is one before the end that is still to come, and there are five of them at most", async () => {
    const at = (ms: number) => ({ kind: "reminder" as const, prompt: "Look at the tests.", schedule: new Date(START + ms).toISOString() });
    const none = await finished([at(-HOUR), at(0), at(8 * HOUR), { ...at(HOUR), schedule: "whenever" }, { ...at(HOUR), schedule: undefined }]);
    expect(none.saved().alarms).toEqual([]);
    expect(none.whats()).toEqual(["finished"]);
    const many = await finished([7, 6, 5, 4, 3, 2, 1].map((hour) => at(hour * HOUR)));
    expect(many.saved().alarms.map((alarm: { at: number }) => (alarm.at - START) / HOUR)).toEqual([1, 2, 3, 4, 5]);
  });

  it("does a few things at once at most", async () => {
    const w = await finished(Array.from({ length: 20 }, (_, n) => ({ kind: "tell" as const, target: "p1", prompt: `Do ${n}` })));
    expect(w.carried).toHaveLength(8);
  });
});

describe("what waits for the person", () => {
  it("an approval does, at once, and no model is asked about it", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")]);
    await w.pass(MINUTE);
    w.now("p1", "needsYou", { prompt: "Run npm install?" });
    await w.pass(15 * SECOND);
    expect(w.wanted).toMatchObject([{ what: "wants", name: "Codex", detail: "Run npm install?" }]);
    await w.pass(HOUR);
    expect(w.wanted).toHaveLength(1);
    // Half an hour on, the slow look sees that this has changed.
    expect(w.asked.map((one) => one.facts.whatWokeYou.map((event) => event.what))).toEqual([["regular look: something has changed since the last one"]]);
    w.now("p1", "working");
    await w.pass(MINUTE);
    w.desk.stop();
    // Answered, so the report has it only as something that happened.
    expect(w.reports[0].report.needs).toEqual([]);
    expect(w.reports[0].report.happened).toMatchObject([{ what: "prompt", name: "Codex" }]);
  });

  it("with approvals allowed, Viby is woken for it instead", async () => {
    const w = world();
    w.answer(() => {
      w.now("p1", "working");
      return { steps: [{ kind: "key", target: "p1", prompt: "yes" }] };
    });
    w.start([w.cli("p1", "Codex")], { allowed: ["prompts"] });
    await w.pass(MINUTE);
    w.now("p1", "needsYou", { prompt: "Run npm install?" });
    await w.pass(MINUTE);
    expect(w.carried).toHaveLength(1);
    expect(w.wanted).toEqual([]);
  });

  it("a question Viby hands on does, until it has its answer", async () => {
    const w = world();
    w.answer(() => ({ steps: [{ kind: "talk", action: "person", target: "m000001", prompt: "Codex asks which licence to use." }] }));
    w.start([w.cli("p1", "Codex")]);
    w.messages.push(question("m000001", "Which licence?"));
    await w.pass(MINUTE);
    expect(w.wanted).toMatchObject([{ detail: "Codex asks which licence to use.", key: "question:m000001" }]);
    w.messages.length = 0;
    await w.pass(MINUTE);
    w.desk.stop();
    expect(w.reports[0].report.needs).toEqual([]);
  });

  it.each(["a prompt", "a question", "a limit"])("%s that Viby hands on by naming its CLI is one thing, in Viby's words", async (what) => {
    const w = world();
    const target = what === "a limit" ? "p2" : "p1";
    w.answer(() => ({ steps: [{ kind: "talk", action: "person", target, prompt: "Decide whether the old search stays." }] }));
    w.start([w.cli("p1", "Codex"), w.cli("p2", "Claude Code")], { allowed: ["prompts"] });
    if (what === "a prompt") w.now("p1", "needsYou", { prompt: "Delete src/search?" });
    else w.messages.push(what === "a question" ? question("m000001", "Shall the old search stay?") : limited("m000001"));
    await w.pass(3 * MINUTE);
    expect(w.asked).toHaveLength(1);
    expect(w.wanted.map(({ ask, detail }) => [ask, detail])).toEqual([["person", "Decide whether the old search stays."]]);
    // Seen to by the person, it is off the list.
    if (what === "a prompt") w.now("p1", "working");
    w.messages.length = 0;
    await w.pass(15 * SECOND);
    w.desk.stop();
    expect(w.reports[0].report.needs).toEqual([]);
  });

  it("a question or a reached limit that Viby says nothing about does too", async () => {
    const w = world();
    w.answer(() => ({ say: "I don't know." }));
    w.start([w.cli("p1", "Codex"), w.cli("p2", "Claude Code")]);
    w.messages.push(question("m000001", "Which licence?"), limited("m000002"));
    await w.pass(MINUTE);
    expect(w.wanted.map((entry) => entry.key)).toEqual(["question:m000001", "limit:p1|p2"]);
  });

  it("an answered question and a lifted limit don't", async () => {
    const w = world();
    w.answer(() => ({ steps: [{ kind: "talk", action: "answer", target: "m000001", prompt: "MIT, see LICENSE." }, { kind: "talk", action: "go-on", target: "m000002" }] }));
    w.start([w.cli("p1", "Codex"), w.cli("p2", "Claude Code")]);
    w.messages.push(question("m000001", "Which licence?"), limited("m000002"));
    await w.pass(MINUTE);
    expect(w.carried).toHaveLength(2);
    expect(w.wanted).toEqual([]);
  });
});

describe("the end of a watch", () => {
  it("comes at its time, with a report from the log and no call", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")], { until: START + HOUR });
    await w.pass(HOUR + MINUTE);
    expect(w.asked).toEqual([]);
    expect(w.reports).toHaveLength(1);
    expect(w.reports[0].report).toMatchObject({ goal: "Finish the shop.", from: START, to: START + HOUR, how: "time", names: ["Codex"], happened: [], decided: [], needs: [], woken: 0 });
    expect(w.desk.current()).toBeNull();
    expect(fs.existsSync(w.file)).toBe(false);
    await w.pass(HOUR);
    expect(w.reports).toHaveLength(1);
  });

  it("comes with Stop, which cuts off a call that runs: nothing more comes of it", async () => {
    const w = world();
    let done: (answer: Answer) => void = () => {};
    w.answer(() => new Promise<Answer>((resolve) => (done = resolve)));
    w.start([w.cli("p1", "Codex", "finished")]);
    const passing = w.pass(MINUTE);
    while (!w.asked.length) await new Promise((resolve) => setImmediate(resolve));
    w.desk.stop();
    expect(w.asked[0].signal.aborted).toBe(true);
    done({ say: "Too late", steps: [{ kind: "tell", target: "p1", prompt: "Go on." }] });
    await passing;
    expect(w.carried).toEqual([]);
    expect(w.reports[0].report).toMatchObject({ how: "stopped", decided: [], woken: 1 });
    await w.pass(HOUR);
    expect(w.asked).toHaveLength(1);
  });

  it.each<[string, Answer]>([
    ["its steps", { say: "Too late", steps: [{ kind: "tell", target: "p1", prompt: "Go on." }] }],
    ["that it failed", { why: "failed", detail: "Killed." }],
  ])("comes with Stop also for a call whose answer (%s) comes once the next watch is on", async (_what, late) => {
    const w = world();
    let done: (answer: Answer) => void = () => {};
    w.answer(() => new Promise<Answer>((resolve) => (done = resolve)));
    const codex = w.cli("p1", "Codex", "finished");
    w.start([codex]);
    const passing = w.pass(MINUTE);
    while (!w.asked.length) await new Promise((resolve) => setImmediate(resolve));
    w.desk.stop();
    w.start([codex], { goal: "The next one." });
    done(late);
    await passing;
    expect(w.carried).toEqual([]);
    expect(w.whats()).not.toContain("problem");
    expect(w.whats()).not.toContain("said");
  });

  /** Viby answers two questions, and is in the middle of the first when this is over. `done` ends that. */
  async function halfway() {
    const w = world();
    let done = () => {};
    w.carry((step) => new Promise((resolve) => (done = () => resolve({ what: "answered", name: "Codex", detail: step.prompt }))));
    w.answer((woke) => ({ steps: woke.includes("asked you") ? ["m000001", "m000002"].map((target) => ({ kind: "talk", action: "answer", target, prompt: `The answer to ${target}.` })) : [] }));
    const codex = w.cli("p1", "Codex");
    w.start([codex]);
    w.messages.push(question("m000001", "Which licence?"), question("m000002", "Which database?"));
    const passing = w.pass(MINUTE);
    while (!w.carried.length) await new Promise((resolve) => setImmediate(resolve));
    return { w, codex, passing, done: () => done() };
  }

  it("in the middle of a step waits for that one: the report has it, and what Viby hadn't come to waits for the person", async () => {
    const { w, passing, done } = await halfway();
    w.desk.stop();
    expect(w.desk.current()).toBeNull();
    expect(w.reports).toEqual([]);
    done();
    await passing;
    expect(w.carried).toHaveLength(1);
    expect(w.reports.map(({ report }) => [report.decided.map(({ detail }) => detail), report.needs.map(({ detail }) => detail)])).toEqual([[["The answer to m000001."], ["Which database?"]]]);
  });

  it("isn't a close of VibeForge in the middle of a step: none after that one is done, and the rest is seen to at the next start", async () => {
    const { w, codex, passing, done } = await halfway();
    w.desk.close();
    done();
    await passing;
    expect(w.carried).toHaveLength(1);
    expect(w.reports).toEqual([]);
    w.restart();
    w.messages.shift();
    w.cli("p1", "Codex", "ready", codex.runId);
    w.answer(() => ({}));
    await w.pass(2 * MINUTE);
    expect(w.asked.at(-1)!.facts.whatWokeYou.map(({ what, detail }) => detail ?? what.split(";")[0])).toEqual(["Which database?", "VibeForge started again"]);
  });

  it("leaves the file of a watch the person starts right after it alone", async () => {
    const { w, passing, done } = await halfway();
    w.desk.stop();
    w.messages.length = 0;
    const next = w.start([w.cli("p2", "Claude Code")], { goal: "The next one." });
    done();
    await passing;
    expect(w.reports).toHaveLength(1);
    expect(w.saved()).toMatchObject({ id: next.id, goal: "The next one." });
  });

  it("comes when the last of its CLIs has closed, not before", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex"), w.cli("p2", "Claude Code")]);
    await w.pass(MINUTE);
    w.open.delete("p1");
    await w.pass(5 * MINUTE);
    expect(w.asked.map((one) => one.facts.whatWokeYou.map((event) => event.what))).toEqual([["closed"]]);
    expect(w.reports).toEqual([]);
    w.open.delete("p2");
    await w.pass(15 * SECOND);
    expect(w.reports[0].report).toMatchObject({ how: "gone", names: ["Codex", "Claude Code"], happened: [{ what: "closed", name: "Codex" }, { what: "closed", name: "Claude Code" }] });
  });

  it("comes when the copy that the last of them was in has been merged", async () => {
    const w = world();
    w.carry(() => {
      w.open.delete("p1");
      return { what: "merged", name: "search", ended: ["p1"] };
    });
    w.answer(() => ({ steps: [{ kind: "apply", target: "copy-1" }] }));
    w.start([w.cli("p1", "Codex", "finished")], { allowed: ["merge"] });
    await w.pass(2 * MINUTE);
    expect(w.asked).toHaveLength(1);
    expect(w.reports.map(({ report }) => [report.how, report.decided.map(({ what }) => what)])).toEqual([["gone", ["merged"]]]);
  });

  it("a CLI the person continues is looked after again", async () => {
    const w = world();
    const codex = w.cli("p1", "Codex");
    w.start([codex, w.cli("p2", "Claude Code")]);
    await w.pass(MINUTE);
    w.open.delete("p1");
    await w.pass(MINUTE);
    expect(w.desk.covers("p7")).toBe(false);
    w.cli("p7", "Codex", "working", codex.runId);
    await w.pass(MINUTE);
    expect(w.desk.covers("p7")).toBe(true);
    expect(w.whats()).toEqual(["closed"]);
  });
});

describe("a restart in the middle", () => {
  it("goes on: the CLIs are found again, Viby hears of it, and what it knew isn't news", async () => {
    const w = world();
    const codex = w.cli("p1", "Codex");
    const claude = w.cli("p2", "Claude Code", "finished");
    w.start([codex, claude]);
    await w.pass(HOUR);
    expect(w.asked).toHaveLength(1);
    w.restart(() => w.skip(20 * MINUTE));
    expect(w.desk.away()).toEqual([codex.runId, claude.runId]);
    await w.pass(10 * MINUTE);
    // Nobody is there yet, and that is no reason to wake Viby or to end the watch.
    expect(w.asked).toHaveLength(1);
    expect(w.desk.current()).not.toBeNull();
    w.cli("p1", "Codex", "ready", codex.runId);
    await w.pass(MINUTE);
    expect(w.desk.away()).toEqual([claude.runId]);
    expect(w.asked).toHaveLength(2);
    expect(w.asked[1].facts.whatWokeYou).toMatchObject([{ cli: "Codex", what: expect.stringContaining("VibeForge started again") }]);
    expect(w.desk.current()!.log).toContainEqual({ at: START + HOUR + 20 * MINUTE + 15 * SECOND, what: "gap", since: START + HOUR });
  });

  it("a call that was cut off is made again, and counted", async () => {
    const w = world();
    w.answer(() => new Promise<Answer>(() => {}));
    w.start([w.cli("p1", "Codex", "finished")]);
    void w.pass(MINUTE);
    while (!w.asked.length) await new Promise((resolve) => setImmediate(resolve));
    expect(w.saved()).toMatchObject({ woken: 1, pending: [{ what: "finished" }] });
  });

  it("a crash between two steps: what was done isn't done again, and what wasn't is seen to", async () => {
    const w = world();
    w.answer((woke) => ({ steps: woke.includes("asked you") ? [{ kind: "tell", target: "p1", prompt: "Go on." }, ...w.messages.map(({ facts }) => ({ kind: "talk" as const, action: "answer", target: facts.id, prompt: "Postgres." }))] : [] }));
    const codex = w.cli("p1", "Codex", "finished");
    w.start([codex]);
    w.messages.push(question("m000001", "Which database?"));
    const files: string[] = [];
    w.carry((step) => {
      files.push(fs.readFileSync(w.file, "utf8"));
      return { what: "told", name: "Codex", detail: step.prompt };
    });
    await w.pass(MINUTE);
    // Killed in the middle of the first step, it isn't known whether that was done: Viby isn't woken for the same once more.
    expect(JSON.parse(files[0]).pending).toMatchObject([{ what: "question" }]);
    // Killed once it was done and in the log.
    const file = files[1];
    expect(JSON.parse(file).log.at(-1)).toMatchObject({ what: "told", detail: "Go on." });
    w.restart(() => fs.writeFileSync(w.file, file));
    w.cli("p1", "Codex", "ready", codex.runId);
    await w.pass(3 * MINUTE);
    // The end of its turn has been dealt with. The question is still open, and nobody else would see to it.
    expect(w.asked[1].facts.whatWokeYou.map(({ what }) => what.split(";")[0])).toEqual(["asked you", "VibeForge started again"]);
  });

  it("while Viby can't be woken: it doesn't begin to count again", async () => {
    const w = world();
    w.answer(() => ({ why: "signIn" }));
    const codex = w.cli("p1", "Codex", "finished");
    w.start([codex]);
    await w.pass(7 * MINUTE);
    expect([w.asked.length, w.wanted.length]).toEqual([2, 0]);
    w.restart(() => w.skip(MINUTE));
    w.cli("p1", "Codex", "ready", codex.runId);
    // Ten minutes after the second try, not at once.
    await w.pass(5 * MINUTE);
    expect(w.asked).toHaveLength(2);
    await w.pass(5 * MINUTE);
    expect(w.asked).toHaveLength(3);
    expect(w.wanted).toMatchObject([{ ask: "asleep", why: "Viby's CLI isn't signed in." }]);
  });

  it("right after the person changed it: Viby still looks at everything afresh for the new goal", async () => {
    const w = world();
    const codex = w.cli("p1", "Codex");
    w.start([codex]);
    w.messages.push(question("m000001", "Which database?"));
    await w.pass(3 * MINUTE);
    expect(w.asked).toHaveLength(1);
    w.desk.change({ goal: "Anything goes, as long as it works." });
    w.restart();
    w.cli("p1", "Codex", "ready", codex.runId);
    await w.pass(MINUTE);
    expect(w.asked[1].facts).toMatchObject({ goal: "Anything goes, as long as it works.", whatWokeYou: [{ what: expect.stringContaining("VibeForge started again") }, { what: "asked you" }] });
  });

  it("over while VibeForge was closed: the report comes at the next start, and says so", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")], { until: START + HOUR });
    await w.pass(10 * MINUTE);
    w.restart(() => w.skip(3 * HOUR));
    await w.pass(15 * SECOND);
    expect(w.reports[0].report).toMatchObject({ how: "time", to: START + HOUR, happened: [{ what: "gap", since: START + 10 * MINUTE, at: START + HOUR }] });
  });

  it("a report that a crash cut off is given at the next start", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")]);
    fs.writeFileSync(w.file, JSON.stringify({ ...w.saved(), ended: { how: "stopped", at: w.time() } }));
    // As after a crash: the old desk writes nothing any more.
    const text = fs.readFileSync(w.file, "utf8");
    w.restart(() => fs.writeFileSync(w.file, text));
    expect(w.reports.map((one) => one.report.how)).toEqual(["stopped"]);
    expect(w.desk.current()).toBeNull();
    expect(fs.existsSync(w.file)).toBe(false);
  });

  it("a computer that slept is caught up with, and the time is in the log", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex")]);
    await w.pass(MINUTE);
    w.skip(2 * HOUR);
    await w.pass(MINUTE);
    expect(w.desk.current()!.log).toEqual([{ at: START + MINUTE + 2 * HOUR + 15 * SECOND, what: "gap", since: START + MINUTE }]);
    expect(w.asked).toEqual([]);
  });

  it("a file nobody can make sense of is no watch", () => {
    const w = world();
    for (const text of ["not json", "{}", "[]", JSON.stringify({ id: "x" })]) {
      w.restart(() => fs.writeFileSync(w.file, text));
      expect(w.desk.current()).toBeNull();
    }
  });
});

describe("held back by the lock", () => {
  it("looks at nothing and wakes nobody, and is over at its time all the same", async () => {
    const w = world();
    w.start([w.cli("p1", "Codex", "finished")], { until: START + 2 * HOUR });
    w.hold(true);
    await w.pass(HOUR);
    expect([w.looks(), w.asked.length]).toEqual([0, 0]);
    w.hold(false);
    await w.pass(MINUTE);
    expect(w.asked).toHaveLength(1);
    w.hold(true);
    await w.pass(2 * HOUR);
    expect(w.reports[0].report).toMatchObject({ how: "time" });
    expect(w.reports[0].report.happened.filter((line) => line.what === "gap")).toHaveLength(2);
  });
});

it("keeps secrets out of its file", async () => {
  const secret = `sk-ant-api03-${"a1B2".repeat(20)}`;
  const w = world();
  w.start([w.cli("p1", "Codex", "finished", undefined)]);
  w.now("p1", "finished", { lastAnswer: `I used ${secret}` });
  w.answer(() => ({ say: `It used ${secret}` }));
  await w.pass(15 * SECOND);
  expect(fs.readFileSync(w.file, "utf8")).not.toContain(secret);
  await w.pass(MINUTE);
  expect(w.asked).toHaveLength(1);
  expect(fs.readFileSync(w.file, "utf8")).not.toContain(secret);
  // Also what went wrong, and what Viby writes down for later.
  w.carry(() => {
    throw new Error(`Its shell says: ${secret} is wrong.`);
  });
  w.answer(() => ({ steps: [{ kind: "tell", target: "p1", prompt: "Go on." }, { kind: "reminder", prompt: `Try ${secret} again.`, schedule: new Date(START + HOUR).toISOString() }] }));
  w.now("p1", "working");
  w.now("p1", "finished");
  await w.pass(5 * MINUTE);
  expect(w.saved()).toMatchObject({ alarms: [{ detail: expect.stringMatching(/^Try .+ again\.$/) }], log: expect.arrayContaining([expect.objectContaining({ what: "problem", why: expect.stringContaining("Its shell says: ") })]) });
  expect(fs.readFileSync(w.file, "utf8")).not.toContain(secret);
});

it("writes its file when something has changed, not at every look", async () => {
  const w = world();
  w.start([w.cli("p1", "Codex")]);
  await w.pass(5 * MINUTE);
  const before = fs.statSync(w.file).ino;
  await w.pass(3 * MINUTE);
  expect(fs.statSync(w.file).ino).toBe(before);
  // So that a crash and a quick start aren't taken for a gap, the time of the last look is kept up.
  await w.pass(2 * MINUTE);
  expect(w.time() - w.saved().seenAt).toBeLessThan(5 * MINUTE);
  w.now("p1", "finished");
  await w.pass(15 * SECOND);
  expect(w.saved().log).toHaveLength(1);
});

it("looks soon after something happened in one of its CLIs, and a full disk doesn't stop it", async () => {
  const w = world();
  w.start([w.cli("p1", "Codex", "finished")]);
  w.desk.nudge("p9");
  w.desk.nudge("p1");
  fs.rmSync(w.file, { force: true });
  fs.mkdirSync(w.file);
  await w.pass(MINUTE);
  expect(w.asked).toHaveLength(1);
  expect(w.warned).toEqual([expect.stringContaining("The watch couldn't be saved")]);
});

describe("already-waiting 'Run this command.' prompts on changeWatch and periodic sweep", () => {
  const runCommandMenu = readPromptMenu([
    "Command",
    "──────────────────────────────────────",
    "",
    "Requesting permission for:",
    "   npm test",
    "",
    "Run this command.",
    "> 1. Yes, run this command",
    "  2. Yes, and always allow in this conversation",
    "  3. No, cancel",
  ])!;

  const showRunPrompt = (w: ReturnType<typeof world>, ptyId: string) => {
    const seen = w.open.get(ptyId)!;
    w.open.set(ptyId, {
      ...seen,
      since: w.time(),
      facts: { ...seen.facts, doing: "needsYou", prompt: "Requesting permission for: npm test · Run this command." },
      asks: { words: "Requesting permission for: · npm test · Run this command.", menu: runCommandMenu },
    });
  };

  it("clears stale prompt keys and needs immediately when changeWatch enables prompts with zero new PTY output, even mid-wake", async () => {
    const w = world();
    const narrative = w.cli("p1", "Antigravity CLI · Base Reality");
    const game = w.cli("p2", "Codex · Base Reality", "finished");
    let releaseFirstThink: () => void = () => {};
    w.answer((woke) => {
      if (!woke.some((item) => item.includes("prompt"))) {
        return new Promise<Answer>((resolve) => {
          releaseFirstThink = () => resolve({ steps: [] });
        });
      }
      return { steps: [{ kind: "key", target: "p1", prompt: "1. Yes, run this command" }] };
    });

    // Start Watch with allowed: [] (prompts OFF). Narrative Director hits 'Run this command.' and ticks into desk.known + needs.
    w.start([narrative, game], { allowed: [] });
    showRunPrompt(w, "p1");
    const passing = w.pass(MINUTE);
    while (!w.asked.length) await new Promise((resolve) => setImmediate(resolve));
    expect(w.asked[0].signal.aborted).toBe(false);
    expect(w.saved().known.some((key: string) => key.startsWith("prompt:"))).toBe(true);
    expect(w.desk.view()?.needs.map((need) => need.ask)).toEqual(["prompt"]);

    // Enable allowed: ["prompts"] via change() while the earlier non-prompt wake is still in flight and ZERO new PTY bytes arrive.
    w.desk.change({ allowed: ["prompts"] });
    expect(w.asked[0].signal.aborted).toBe(true);
    expect(w.desk.view()?.needs).toEqual([]);
    expect(w.saved().known.some((key: string) => key.startsWith("prompt:"))).toBe(false);
    releaseFirstThink();
    await passing;

    await w.pass(MINUTE);
    expect(w.carried).toMatchObject([{ kind: "key", target: "p1", prompt: "1. Yes, run this command" }]);
    expect(w.desk.view()?.needs).toEqual([]);
  });

  it("re-queues and answers an open un-acted prompt on periodic 15s sweep when orphaned in desk.known", async () => {
    const w = world();
    const narrative = w.cli("p1", "Antigravity CLI · Base Reality");
    w.answer(() => ({ steps: [{ kind: "key", target: "p1", prompt: "yes" }] }));
    w.start([narrative], { allowed: ["prompts"] });
    const promptAt = w.time();
    // Predict the exact `runId` (`r2`) and `since` (`promptAt`) of the reopened CLI after restart.
    const orphanKey = promptKey({
      runId: "r2",
      since: promptAt,
      facts: {
        id: "p1",
        name: "Antigravity CLI · Base Reality",
        workspace: "shop",
        doing: "needsYou",
        prompt: "Requesting permission for: npm test · Run this command.",
      },
    });
    w.restart(() => {
      const disk = JSON.parse(fs.readFileSync(w.file, "utf8"));
      fs.writeFileSync(
        w.file,
        JSON.stringify({
          ...disk,
          known: [orphanKey],
          pending: [],
          log: [],
        }),
      );
    });
    w.cli("p1", "Antigravity CLI · Base Reality", "needsYou", narrative.runId);
    showRunPrompt(w, "p1");
    expect(promptKey(w.open.get("p1")!)).toBe(orphanKey);
    expect(w.saved().known).toContain(orphanKey);

    // Periodic 15s sweep with zero new terminal output evicts the orphaned un-acted prompt key and answers it.
    await w.pass(45 * SECOND);
    expect(w.carried).toMatchObject([{ kind: "key", target: "p1", prompt: "yes" }]);
  });
});
