import { describe, expect, it, vi } from "vitest";
import { watchFoot } from "../../src/core/side-rules.js";
import type { PlanProvider } from "../../src/core/plans.js";
import { WATCH_EXTRAS, type WatchEntry } from "../../src/shared/watch.js";
import { fakeClis, fakeClock, type World } from "./fixtures/fake-clis.js";
import { busy, finish, got, HOUR, MINUTE, open, reopen, SECOND, tell, texts, unseen, type Opened } from "./fixtures/message-clis.js";
import { tempDir } from "./fixtures/service-harness.js";
import { hours, onWatch, planner, report, watch, type Wake } from "./fixtures/watch-clis.js";

// When a watch wakes Viby, and when it doesn't, on the service itself: a cap that holds whatever
// happens, a planner that fails, CLIs on which nothing changes, and what else can happen to them in
// a night. The CLIs are models of the real ones and the clock is moved by hand.

const night = () => fakeClis({ clock: fakeClock("2026-10-01T22:00:00Z") });
const desk = (w: World) => w.ctx.svc.orchestrator.watch;
const nowMs = (w: World) => w.clock.now().getTime();
const woke = ({ told }: Wake) => told.whatWokeYou.map(({ what }) => what.split(";")[0]);
/** The most wakes there were in any hour. */
const busiest = (wakes: readonly Wake[]) => Math.max(...wakes.map(({ at }) => wakes.filter((other) => other.at >= at && other.at < at + HOUR).length));
const waits = (w: World) => (onWatch(w)?.needs ?? []).map(({ ask, detail }) => [ask, detail].filter(Boolean).join(": "));
const logOf = (w: World, what: string) => onWatch(w)!.log.filter((line) => line.what === what);
/** What the person is told at once, as it is told. */
function notices(w: World): WatchEntry[] {
  const told: WatchEntry[] = [];
  w.ctx.host.watchNeeds = (entry) => void told.push(entry);
  return told;
}
const perHour = (w: World, count: number) => w.ctx.svc.saveSettings({ orchestrator: { ...w.ctx.svc.getSettings().orchestrator, watch: { engine: "", model: "", effort: "", perHour: count } } });

/** The person gives it something small to do, and its turn is over a moment later. */
async function turn(w: World, one: Opened, prompt = "Next one.\r"): Promise<void> {
  w.type(one.pty, prompt);
  await w.pass(4 * SECOND);
  await finish(w, one);
}

describe("how often Viby is woken", () => {
  it("never more than Settings allows in any hour, whatever goes on, also over a restart; and it hears of all of it", async () => {
    let w = night();
    let one = await open(w, "claude", { steps: 1 });
    const wakes: Wake[] = [];
    const keep = (wake: Wake) => {
      wakes.push(wake);
      return {};
    };
    planner(w, keep);
    perHour(w, 4);
    watch(w, [one], { until: nowMs(w) + 7 * HOUR });
    let turns = 0;
    let last = 0;
    const everyMinute = async (minutes: number) => {
      for (let n = 0; n < minutes; n += 1) {
        const began = nowMs(w);
        await turn(w, one);
        turns += 1;
        last = nowMs(w);
        await hours(w, began + MINUTE - nowMs(w));
      }
    };
    await everyMinute(100);
    w = await w.restart(MINUTE);
    planner(w, keep);
    one = await reopen(w, one, "claude", { steps: 1 });
    await everyMinute(100);
    expect(busiest(wakes)).toBe(4);
    expect(wakes.length).toBeGreaterThan(4 * 3);
    // It is woken for what is so now, and every turn that has ended since is in the log.
    await hours(w, HOUR);
    expect(wakes.at(-1)!.at).toBeGreaterThan(last);
    expect(wakes.flatMap(woke).filter((what) => what === "VibeForge started again")).toHaveLength(1);
    expect(desk(w).current()!.log.filter(({ what }) => what === "finished")).toHaveLength(turns);
    expect(onWatch(w)!.woken).toBe(wakes.length);
  }, 60_000);

  it("waits for an hour that has room, also for something that holds a CLI up", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: 1 });
    const wakes = planner(w);
    perHour(w, 1);
    watch(w, [one]);
    await turn(w, one);
    await hours(w, MINUTE);
    expect(wakes).toHaveLength(1);
    await w.ctx.svc.orchestrator.crew.receive(one.pty, "ask", "Which port is free?", undefined, new AbortController().signal, { hold: false });
    await hours(w, 58 * MINUTE);
    expect(wakes).toHaveLength(1);
    await hours(w, 2 * MINUTE);
    expect(wakes).toHaveLength(2);
    expect(woke(wakes[1])).toEqual(["asked you"]);
  });
});

describe("a planner that fails", () => {
  it("is asked later each time; the person hears of it after three, and of what waits meanwhile; and nothing is forgotten once it answers", async () => {
    const w = night();
    const [one, two] = [await open(w, "claude", { say: "The search page is there." }), await open(w, "codex")];
    let up = false;
    const wakes = planner(w, ({ told }) => {
      if (!up) throw new Error("The model is overloaded.");
      return { steps: told.messages.map(({ id }) => ({ kind: "talk", action: "answer", target: id, prompt: "Take 4100." })) };
    });
    const told = notices(w);
    watch(w, [one, two]);
    await turn(w, one);
    await hours(w, MINUTE);
    await w.ctx.svc.orchestrator.crew.receive(two.pty, "ask", "Which port is free?", undefined, new AbortController().signal, { hold: false });
    await hours(w, 9 * MINUTE);
    expect(wakes).toHaveLength(2);
    // Two failures may be nothing. It isn't said yet that nobody thinks about them.
    expect(told).toEqual([]);
    await hours(w, 5 * HOUR);
    const after = wakes.slice(1).map(({ at }, n) => Math.round((at - wakes[n].at) / MINUTE));
    expect(after).toEqual([5, 10, 20, 40, 60, 60, 60]);
    expect(told.map(({ ask, detail, why }) => [ask, detail, why])).toEqual([
      ["asleep", undefined, "The model is overloaded."],
      ["question", "Which port is free?", undefined],
    ]);
    expect(waits(w)).toEqual(["asleep", "question: Which port is free?"]);

    up = true;
    const tried = wakes.length;
    await hours(w, HOUR);
    expect(woke(wakes[tried])).toEqual(["finished its turn", "asked you"]);
    expect(got(two, "Take 4100.")).toHaveLength(1);
    expect(waits(w)).toEqual([]);
    await finish(w, two);
    await hours(w, 5 * MINUTE);
    // From here on it is woken as ever, and one failure counts as the first again.
    up = false;
    await turn(w, one);
    const from = wakes.length;
    await hours(w, 12 * MINUTE);
    expect(wakes.slice(from).map(({ at }, n, all) => (n ? Math.round((at - all[n - 1].at) / MINUTE) : 0))).toEqual([0, 5]);
    expect(told).toHaveLength(2);
    desk(w).stop();
    expect(report(w)[0]).toContain("- I couldn't see to it. The model is overloaded.");
  });
});

describe("nothing new", () => {
  /** Hours in which nothing happens: no call, and nothing is typed. */
  async function nothing(w: World, wakes: readonly Wake[], one: Opened, ms = 6 * HOUR): Promise<void> {
    const before = [wakes.length, texts(one).length];
    await hours(w, ms);
    expect([wakes.length, texts(one).length]).toEqual(before);
  }

  it.each([[[] as const], [["prompts"] as const]])("a prompt with a clock running beside it is one prompt (allowed: %j)", async (allowed) => {
    const w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    const wakes = planner(w);
    const told = notices(w);
    const asked = vi.fn();
    w.ctx.host.asked = asked;
    watch(w, [one], { allowed });
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    const look = w.ctx.host.look!;
    w.ctx.host.look = async (pty) => {
      const seen = await look(pty);
      const left = `${Math.round((nowMs(w) - Date.parse("2026-10-01T22:00:00Z")) / SECOND)}s`;
      return seen && { ...seen, rows: seen.rows.map((row) => (row.includes("Do you want to proceed?") ? ` Waiting for you (${left})\n${row}` : row)).flatMap((row) => row.split("\n")) };
    };
    await hours(w, 5 * MINUTE);
    expect(wakes).toHaveLength(allowed.length);
    expect(waits(w)).toEqual([expect.stringMatching(/^prompt: .*npm test/)]);
    await nothing(w, wakes, one);
    expect(waits(w)).toHaveLength(1);
    expect(logOf(w, "prompt")).toHaveLength(1);
    // The window says it, as for every CLI.
    expect(told).toEqual([]);
  });

  it("a long turn that goes on wakes nobody, and neither does its spinner", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: 400 });
    const wakes = planner(w);
    watch(w, [one]);
    w.type(one.pty, "Build it all.\r");
    for (let n = 0; n < 40; n += 1) {
      await hours(w, 5 * MINUTE);
      one.cli.step("ok");
    }
    expect(one.cli.state.working).toBe(true);
    expect(wakes).toEqual([]);
    expect(onWatch(w)!.log).toEqual([]);
  });

  it("a turn in which nothing moves but the clock is stuck, and that is said once", async () => {
    const w = night();
    const one = await open(w, "codex");
    const wakes = planner(w);
    watch(w, [one]);
    await busy(w, one);
    await hours(w, 30 * MINUTE);
    expect(wakes.map(woke)).toEqual([["seems stuck"]]);
    await nothing(w, wakes, one);
  });

  it("a server that is left running is no turn that goes on: it counts as finished after ten minutes, once", async () => {
    const w = night();
    const one = await open(w, "claude", { say: "The server runs at port 4100." });
    const wakes = planner(w);
    watch(w, [one]);
    w.type(one.pty, "Start the server.\r");
    await w.pass(5 * SECOND);
    one.cli.background(1);
    await finish(w, one);
    await hours(w, 8 * MINUTE);
    expect(wakes).toEqual([]);
    await hours(w, 5 * MINUTE);
    expect(wakes.map(woke)).toEqual([["finished its turn"]]);
    await nothing(w, wakes, one);
  });

  it("a CLI that the person has stopped is left alone until they write to it", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w, ({ told }) => ({ steps: [{ kind: "tell", target: told.clis[0].id, prompt: "Go on." }] }));
    watch(w, [one]);
    w.ctx.svc.stopTalk(one.pty);
    await w.pass(SECOND);
    await nothing(w, wakes, one);
    await turn(w, one);
    await hours(w, 5 * MINUTE);
    expect(wakes.map(woke)).toEqual([["finished its turn"]]);
    expect(got(one, "Go on.")).toHaveLength(1);
  });

  it("a turn that the person cut short is over, once", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w);
    watch(w, [one]);
    await busy(w, one);
    w.type(one.pty, "\x1b");
    one.cli.interrupt();
    await hours(w, 5 * MINUTE);
    expect(wakes.map(woke)).toEqual([["finished its turn"]]);
    await nothing(w, wakes, one);
  });
});

describe("what else happens in a night", () => {
  const plans = (w: World, ...providers: Array<Partial<PlanProvider> & Pick<PlanProvider, "id">>) => {
    w.ctx.host.plans = async () => ({ checkedAt: w.clock.now().toISOString(), providers: providers.map((one) => ({ percent: null, limiter: null, resetsAt: null, windows: [], credits: null, readAt: w.clock.now().toISOString(), problem: null, history: [], fullAt: null, ...one })) });
  };

  it("a plan limit gets close: Viby hears of it once, for the plans its CLIs work on, and again when it is close after it has started over", async () => {
    const w = night();
    const [one, two] = [await open(w, "claude"), await open(w, "agy")];
    const wakes = planner(w);
    const resetsAt = new Date(nowMs(w) + 3 * HOUR).toISOString();
    const window = (percent: number, more = {}) => ({ name: "5-hour", percent, resetsAt, ...more });
    watch(w, [one, two]);
    plans(w, { id: "claude", windows: [window(79)] }, { id: "codex", windows: [window(99)] }, { id: "agy", problem: "offline", windows: [window(97)] });
    await hours(w, HOUR);
    expect(wakes).toEqual([]);
    plans(w, { id: "claude", windows: [window(91.6)] }, { id: "codex", windows: [window(99)] }, { id: "agy", windows: [window(96, { name: "Weekly" })] });
    await hours(w, HOUR);
    expect(wakes.map((wake) => wake.told.whatWokeYou.map(({ cli, detail }) => `${cli}: ${detail}`))).toEqual([["Claude · 5-hour: 91%", "Gemini · Weekly: 96%"]]);
    expect(wakes[0].told.planLimits).toHaveLength(2);
    // It has started over: nothing is close any more, and later it is again.
    plans(w, { id: "claude", windows: [window(12, { resetsAt: new Date(nowMs(w) + 6 * HOUR).toISOString() })] });
    await hours(w, 90 * MINUTE);
    plans(w, { id: "claude", windows: [window(85, { resetsAt: new Date(nowMs(w) + 4 * HOUR).toISOString() })] });
    await hours(w, 30 * MINUTE);
    expect(wakes.at(-1)!.told.whatWokeYou.map(({ cli, detail }) => `${cli}: ${detail}`)).toEqual(["Claude · 5-hour: 85%"]);
    desk(w).stop();
    expect(report(w)[0]).toContain("- Claude · 5-hour: 85% of the plan limit used. · 2×");
  });

  it("a plan limit that was close has started over, also while its plan can't be read", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w);
    watch(w, [one]);
    const window = { name: "5-hour", percent: 91, resetsAt: new Date(nowMs(w) + HOUR).toISOString() };
    plans(w, { id: "claude", windows: [window] });
    await hours(w, 5 * MINUTE);
    plans(w, { id: "claude", problem: "offline", windows: [window] });
    await turn(w, one);
    await hours(w, 5 * MINUTE);
    await hours(w, HOUR);
    await turn(w, one);
    await hours(w, 5 * MINUTE);
    expect(wakes.filter((wake) => woke(wake).includes("finished its turn")).map((wake) => wake.told.planLimits?.length ?? 0)).toEqual([1, 0]);
  });

  it("a message waits long to go in, or for its answer", async () => {
    const w = night();
    const [one, two] = [await open(w, "claude", { steps: 400 }), await open(w, "codex", { steps: 400 })];
    const wakes = planner(w);
    watch(w, [one, two]);
    await busy(w, two);
    // A plain update to a CLI at work waits until that is free.
    await tell(w, one, two, "The list goes left.", { kind: "update" });
    for (let n = 0; n < 7; n += 1) {
      await hours(w, 2 * MINUTE);
      two.cli.step("ok");
    }
    expect(wakes).toEqual([]);
    for (let n = 0; n < 5; n += 1) {
      await hours(w, 2 * MINUTE);
      two.cli.step("ok");
    }
    expect(wakes.map((wake) => wake.told.whatWokeYou.map(({ what, cli, detail }) => [what.split(";")[0], cli!.split(" · ")[0], detail!.replace(/ · [^:]+/, "")]))).toEqual([[["has waited long for this", "Codex", "Claude Code: The list goes left."]]]);
  });

  it("two wait for each other: Viby hears of the circle, and leaves both to the person", async () => {
    const w = night();
    // The first words between two workspaces wait for the person, so neither gets the other's question.
    const elsewhere = w.ctx.svc.addWorkspace(tempDir()).workspaces.at(-1)!.id;
    const [one, two] = [await open(w, "claude"), await open(w, "codex", { open: { workspaceId: elsewhere } })];
    const wakes = planner(w, ({ told }) => ({ steps: told.waitingInACircle ? [{ kind: "talk", action: "answer", target: told.messages[0].id, prompt: "The list goes left." }] : [] }));
    watch(w, [one, two]);
    await tell(w, one, two, "Where does the list go?", { kind: "question" });
    await tell(w, two, one, "Where does the map go?", { kind: "question" });
    await hours(w, 1000);
    const first = waits(w);
    await hours(w, 2 * MINUTE);
    expect(wakes.map(woke)).toEqual([["waits in a circle with others"]]);
    expect(wakes[0].told.waitingInACircle).toEqual([expect.stringMatching(/^Claude Code · .+ waits for Codex · .+/)]);
    // That the two may write to each other is the person's to say, and they have heard of it.
    expect(first.sort()).toEqual([expect.stringMatching(/^introduce: Claude Code/), expect.stringMatching(/^introduce: Codex/)]);
    // Until then what they wrote isn't for Viby's planner either.
    expect(JSON.stringify(wakes[0].told)).not.toMatch(/Where does the (?:list|map) go/);
    // It hasn't read the question, so it answers none, and lets nothing through by answering.
    await hours(w, 5 * MINUTE);
    expect([...got(one, "The list goes left."), ...got(two, "The list goes left.")]).toEqual([]);
  });

  it("nothing shows that Viby's message arrived: it hears so, and it isn't typed twice", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w, (wake) => ({ steps: woke(wake).includes("finished its turn") ? [{ kind: "tell", target: one.pty, prompt: "Write the tests next." }] : [] }));
    const sent = vi.spyOn(w.ctx.host, "send");
    watch(w, [one]);
    await turn(w, one);
    unseen(w, one);
    await hours(w, 20 * MINUTE);
    expect(wakes.map(woke).flat()).toContain("nothing shows that your message to it arrived. Look at its screen before you write again");
    expect(sent.mock.calls.filter(([, text]) => text.includes("Write the tests next."))).toHaveLength(1);
    expect(logOf(w, "lost")).toHaveLength(1);
  });

  it("a CLI ends in its shell, and the person starts another one there at once: that isn't on the watch", async () => {
    const w = night();
    const [one, other] = [await open(w, "claude", { shell: true }), await open(w, "codex")];
    planner(w);
    watch(w, [one, other]);
    await turn(w, one);
    await hours(w, MINUTE);
    await w.quit(one.pty);
    w.ctx.svc.onPtyProgram(one.pty, ["codex"], w.ctx.place);
    await hours(w, MINUTE);
    expect(onWatch(w)!.watched).toMatchObject([{ label: expect.stringMatching(/^Claude Code/), ptyId: null, closed: true }, { ptyId: other.pty }]);
    expect(logOf(w, "closed")).toHaveLength(1);
  });

  it("in a workspace the person has muted, what waits is in the list and the report, and isn't said", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w, () => ({ steps: [{ kind: "talk", action: "person", target: one.pty, prompt: "Left or right?" }, { kind: "tell", target: one.pty, prompt: "Then push it." }] }));
    const told = notices(w);
    w.ctx.svc.updateWorkspace(w.workspace.id, { muted: true });
    watch(w, [one]);
    await turn(w, one);
    await hours(w, 5 * MINUTE);
    expect(waits(w)).toEqual(["person: Left or right?", "tell: Then push it."]);
    expect(told).toEqual([]);
  });
});

describe("a watch that the person changes", () => {
  it("goes by the new goal, end and leave from then on, and by its new CLIs", async () => {
    const w = night();
    const [one, two, three] = [await open(w, "claude", { steps: ["npm test"] }), await open(w, "codex"), await open(w, "agy")];
    const wakes = planner(w, ({ told }) => ({ steps: told.clis.filter((cli) => cli.prompt).map(({ id }) => ({ kind: "key", target: id, prompt: "yes" })) }));
    watch(w, [one, two]);
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await hours(w, 5 * MINUTE);
    expect(waits(w)).toEqual([expect.stringMatching(/^prompt: .*npm test/)]);
    expect(wakes).toEqual([]);
    const until = nowMs(w) + 2 * HOUR;
    w.ctx.svc.orchestrator.changeWatch({ goal: "Only the tests.", until, ptyIds: [one.pty, three.pty], allowed: ["prompts"] });
    await hours(w, MINUTE);
    // Allowed now, the prompt it knew already is Viby's to answer.
    expect(wakes[0].told).toMatchObject({ goal: "Only the tests." });
    expect(wakes[0].told.clis.map(({ id }) => id)).toEqual([one.pty, three.pty]);
    expect(wakes[0].rules).toContain("prompt");
    expect(one.cli.state.prompt).toBeNull();
    expect(waits(w)).toEqual([]);
    // The one that isn't on it any more wakes nobody.
    const before = wakes.length;
    await turn(w, two);
    await hours(w, 10 * MINUTE);
    expect(wakes.slice(before).flatMap(({ told }) => told.whatWokeYou.map(({ cli }) => cli))).not.toContainEqual(expect.stringMatching(/^Codex/));
    await turn(w, three);
    await hours(w, 5 * MINUTE);
    expect(wakes.at(-1)!.told.whatWokeYou.map(({ cli }) => cli)).toContainEqual(expect.stringMatching(/^Antigravity/));
    await hours(w, until - nowMs(w));
    expect(onWatch(w)).toBeUndefined();
    expect(report(w)[0]).toContain("- You changed the watch.");
  });

  it("can take the leave back: the next prompt waits for the person again", async () => {
    const w = night();
    const one = await open(w, "claude", { steps: ["npm test"] });
    const wakes = planner(w, () => ({ steps: [{ kind: "key", target: one.pty, prompt: "yes" }] }));
    watch(w, [one], { allowed: ["prompts"] });
    w.ctx.svc.orchestrator.changeWatch({ allowed: [] });
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await hours(w, 5 * MINUTE);
    expect(one.cli.state.prompt).toBe("approval");
    expect(wakes).toEqual([]);
    expect(waits(w)).toHaveLength(1);
  });

  it("has a CLI once that was continued a moment ago and is picked again", async () => {
    const w = night();
    const [one, two] = [await open(w, "claude"), await open(w, "codex")];
    planner(w);
    watch(w, [one, two]);
    await turn(w, one);
    await hours(w, MINUTE);
    await w.quit(one.pty);
    await hours(w, MINUTE);
    expect(onWatch(w)!.watched).toMatchObject([{ closed: true }, { ptyId: two.pty }]);
    const again = await reopen(w, one, "claude");
    w.ctx.svc.orchestrator.changeWatch({ ptyIds: [again.pty, two.pty] });
    await hours(w, 5 * MINUTE);
    expect(onWatch(w)!.watched.map(({ ptyId }) => ptyId).sort()).toEqual([again.pty, two.pty].sort());
  });

  it("keeps the CLIs on its list that have closed, and those that aren't open again yet", async () => {
    let w = night();
    const [one, two, three] = [await open(w, "claude"), await open(w, "codex"), await open(w, "agy")];
    planner(w);
    watch(w, [one, two, three]);
    for (const cli of [one, two, three]) await turn(w, cli);
    await w.quit(three.pty);
    await hours(w, MINUTE);
    w = await w.restart(MINUTE);
    planner(w);
    const back = await reopen(w, one, "claude");
    await hours(w, MINUTE);
    w.ctx.svc.orchestrator.changeWatch({ ptyIds: [back.pty] });
    const state = () => Object.fromEntries(onWatch(w)!.watched.map(({ label, ptyId, closed }) => [label.split(" · ")[0], closed ? "closed" : ptyId]));
    expect(state()).toEqual({ "Claude Code": back.pty, Codex: null, "Antigravity CLI": "closed" });
    const late = await reopen(w, two, "codex");
    await hours(w, MINUTE);
    expect(state()).toMatchObject({ Codex: late.pty });
  });

  it("is told at the foot of every message what its leave doesn't cover, as it is then", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w, () => ({ steps: [{ kind: "tell", target: one.pty, prompt: "Go on." }] }));
    watch(w, [one], { allowed: [...WATCH_EXTRAS] });
    w.ctx.svc.orchestrator.changeWatch({ allowed: ["merge"] });
    await turn(w, one);
    await hours(w, 2 * MINUTE);
    expect(got(one, "Go on.")[0].text).toContain(watchFoot(["merge"]));
  });
});

describe("a time Viby asks to be woken at", () => {
  it("comes when nothing else does, once, also over a restart; one after the end, or that is none, doesn't", async () => {
    let w = night();
    const one = await open(w, "claude");
    const from = nowMs(w);
    const at = (ms: number) => new Date(from + ms).toISOString();
    let steps = [
      { kind: "reminder", schedule: at(3 * HOUR), prompt: "See whether the plan limit has started over." },
      { kind: "reminder", schedule: at(9 * HOUR), prompt: "After the end." },
      { kind: "reminder", schedule: "tomorrow morning", prompt: "Whenever that is." },
    ];
    let wakes = planner(w, () => ({ steps }));
    watch(w, [one], { until: from + 8 * HOUR });
    await turn(w, one);
    await hours(w, 5 * MINUTE);
    expect(wakes).toHaveLength(1);
    expect(logOf(w, "later")).toHaveLength(1);
    w = await w.restart(MINUTE);
    steps = [];
    wakes = planner(w);
    await reopen(w, one, "claude");
    await hours(w, 5 * MINUTE);
    const before = wakes.length;
    await hours(w, from + 3 * HOUR + MINUTE - nowMs(w));
    expect(wakes.slice(before).map((wake) => wake.told.whatWokeYou.map(({ what, detail }) => [what.split(";")[0], detail]))).toEqual([[["the time you asked to be woken at", "See whether the plan limit has started over."]]]);
    await hours(w, 3 * HOUR);
    expect(wakes).toHaveLength(before + 1);
  });

  it.each([
    ["in 40 minutes", 40 * MINUTE],
    ["the time of day, as 03:05", 3 * HOUR + 5 * MINUTE],
  ])("can be said the way its rules say: %s", async (words, after) => {
    const w = night();
    const one = await open(w, "claude");
    // The computer's clock says something else than UTC, wherever the test runs.
    const clock = new Date(nowMs(w) + after);
    const schedule = words.startsWith("in ") ? words : `${String(clock.getHours()).padStart(2, "0")}:${String(clock.getMinutes()).padStart(2, "0")}`;
    const wakes = planner(w, ({ told }) => ({ steps: told.whatWokeYou.some(({ what }) => what.startsWith("finished")) ? [{ kind: "reminder", schedule, prompt: "See how far it is." }] : [] }));
    watch(w, [one]);
    await turn(w, one);
    await hours(w, 4 * HOUR);
    expect(wakes.map(woke)).toEqual([["finished its turn"], ["the time you asked to be woken at"]]);
    expect(Math.abs(wakes[1].at - (words.startsWith("in ") ? wakes[0].at + after : clock.getTime()))).toBeLessThan(2 * MINUTE);
  });
});
