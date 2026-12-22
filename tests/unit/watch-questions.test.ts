import { describe, expect, it, vi } from "vitest";
import type { WatchEntry, WatchExtra } from "../../src/shared/watch.js";
import { fakeClis, fakeClock, type World } from "./fixtures/fake-clis.js";
import { busy, finish, got, MINUTE, open, SECOND, texts, type Opened } from "./fixtures/message-clis.js";
import { hours, onWatch, planner, report, savedWatch, watch, type Wake } from "./fixtures/watch-clis.js";

// A question to Viby from a CLI it keeps watch over, on the service itself: one mind sees to it,
// and the person hears of it once, when it is theirs. The CLIs are models of the real ones, the
// planner answers what the test says, and the clock is moved by hand.

const night = () => fakeClis({ clock: fakeClock("2026-10-01T22:00:00Z") });

/** What the person was told outside the window: about a watch, and about a question as without one. */
function notices(w: World) {
  const watched: string[] = [];
  const asked: string[] = [];
  w.ctx.host.watchNeeds = ({ ask, detail }: WatchEntry) => void watched.push([ask, detail].filter(Boolean).join(" | "));
  w.ctx.host.asked = ({ text, passed }) => void asked.push([text, passed].filter(Boolean).join(" | "));
  return { watched, asked };
}

/** `vibeforge viby ask`, without waiting for the answer. */
async function ask(w: World, one: Opened, text: string): Promise<string> {
  const result = await w.ctx.svc.orchestrator.crew.receive(one.pty, "ask", text, undefined, new AbortController().signal, { hold: false });
  expect(result).toMatchObject({ ok: true });
  return (result as { id: string }).id;
}

const card = (w: World, id: string) => w.ctx.svc.orchestratorView().turns.find((turn) => turn.note?.question === id)?.note;
const needs = (w: World) => (onWatch(w)?.needs ?? []).map(({ ask: what, detail }) => [what, detail].filter(Boolean).join(" | "));
const asking = ({ told }: Wake) => told.messages.filter((message) => message.to === "viby");
const answerAll = (prompt: string) => (wake: Wake) => ({ steps: asking(wake).map(({ id }) => ({ kind: "talk", action: "answer", target: id, prompt })) });

describe("a question from a CLI on the watch", () => {
  it.each(["claude", "codex", "agy"] as const)("is answered by Viby, and arrives as Viby's, which approves nothing (%s)", async (kind) => {
    const w = night();
    const told = notices(w);
    const one = await open(w, kind);
    const wakes = planner(w, answerAll("Use 4738: the other one has 4737."));
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    await busy(w, one);
    const id = await ask(w, one, "Which port is free?");
    // Somebody is on it already: the person's card says so, and nobody calls them.
    expect(card(w, id)?.crew).toMatchObject({ pending: true, alone: true });
    await hours(w, 30 * SECOND);
    expect(wakes).toHaveLength(1);
    expect(wakes[0].told.whatWokeYou).toEqual([expect.objectContaining({ what: "asked you", detail: "Which port is free?" })]);
    await finish(w, one);
    const [answer] = got(one, "Use 4738");
    expect(answer.text).toMatch(/^\[Answer m\w+ from Viby/);
    expect(answer.text).toMatch(/can't approve|approves nothing|not the person/i);
    expect(got(one, "Use 4738")).toHaveLength(1);
    expect(card(w, id)?.answer).toEqual({ by: "viby", text: "Use 4738: the other one has 4737." });
    expect(needs(w)).toEqual([]);
    expect(told).toEqual({ watched: [], asked: [] });
  });

  it("gets no answer with a secret or a protected path in it, whoever gives it", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const id = await ask(w, one, "Which key does it take?");
    for (const text of ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ-abcdefgh_ijklmnopqrstuvwxyzABCDEFGHI-AAAAAAAA", "Look in .env."])
      for (const by of ["viby", "person"] as const) await expect(w.ctx.svc.orchestrator.crew.answer(id, text, by)).rejects.toThrow("That answer can't be sent.");
    await w.pass(5 * SECOND);
    expect(card(w, id)?.answer).toBeUndefined();
    expect(texts(one)).toEqual([]);
  });

  it("is looked at right away, not at the next look", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const nudge = vi.spyOn(w.ctx.svc.orchestrator.watch, "nudge");
    await ask(w, one, "Which port is free?");
    expect(nudge).toHaveBeenCalledWith(one.pty);
  });

  it("is printed by the command that still waits for it", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w, answerAll("Use 4738."));
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const waits = w.ctx.svc.orchestrator.crew.receive(one.pty, "ask", "Which port is free?", 9 * MINUTE, new AbortController().signal);
    await vi.waitFor(() => expect(w.ctx.svc.orchestratorView().turns.some((turn) => turn.note?.kind === "question")).toBe(true));
    await hours(w, 30 * SECOND);
    expect(await waits).toMatchObject({ ok: true, by: "viby", reply: "Use 4738." });
    expect(got(one, "Use 4738.")).toEqual([]);
  });

  it.each(["the question", "its CLI"])("is left to the person when Viby says it is theirs, naming %s: its card has what they have to decide, and they hear of it once", async (named) => {
    const w = night();
    const told = notices(w);
    const one = await open(w, "claude");
    const wakes = planner(w, (wake) => ({
      steps: asking(wake).map(({ id }) => ({ kind: "talk", action: "person", target: named === "the question" ? id : one.pty, prompt: "Decide whether the old search stays." })),
    }));
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const id = await ask(w, one, "Shall the old search page stay?");
    await hours(w, 5 * MINUTE);
    expect(wakes).toHaveLength(1);
    expect(card(w, id)?.crew).toMatchObject({ pending: true, alone: false, passed: "Decide whether the old search stays." });
    expect(needs(w)).toEqual(["person | Decide whether the old search stays."]);
    expect(told).toEqual({ watched: ["person | Decide whether the old search stays."], asked: [] });

    // Answered by the person, it waits for nobody any more.
    expect(await w.ctx.svc.orchestrator.crew.respond(id, "send", "It goes.")).toBe(true);
    await hours(w, MINUTE);
    expect(needs(w)).toEqual([]);
    expect(got(one, "It goes.")).toHaveLength(1);
  });

  it("is the person's when Viby has nothing to say about it, once", async () => {
    const w = night();
    const told = notices(w);
    const one = await open(w, "claude");
    const wakes = planner(w);
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const id = await ask(w, one, "Which colour does the shop have?");
    await hours(w, 10 * MINUTE);
    expect(wakes).toHaveLength(1);
    expect(card(w, id)?.crew).toMatchObject({ pending: true, alone: false });
    expect(needs(w)).toEqual(["question | Which colour does the shop have?"]);
    expect(told).toEqual({ watched: ["question | Which colour does the shop have?"], asked: [] });
  });

  it("doesn't hide what else Viby has for the person about its CLI, nor does a prompt that waits there already", async () => {
    const w = night();
    const [one, other] = [await open(w, "claude", { steps: ["npm test"] }), await open(w, "codex")];
    const person = (prompt: string) => ({ kind: "talk", action: "person", target: one.pty, prompt });
    planner(w, ({ told }) => ({ steps: told.whatWokeYou[0].what === "asked you" ? [person("Left or right?"), person("Who pays for it?")] : [person("The page needs a name.")] }));
    watch(w, [one, other]);
    await hours(w, MINUTE);
    await ask(w, one, "Left or right?");
    await hours(w, MINUTE);
    expect(needs(w)).toEqual(["person | Left or right?", "person | Who pays for it?"]);
    w.type(one.pty, "Run the tests.\r");
    await w.pass(5 * SECOND);
    one.cli.show("approval");
    await hours(w, 5 * MINUTE);
    expect(needs(w)).toEqual(["person | Left or right?", "person | Who pays for it?", expect.stringMatching(/^prompt \| .*npm test/)]);
    await busy(w, other);
    await finish(w, other);
    await hours(w, 5 * MINUTE);
    expect(needs(w)).toContain("person | The page needs a name.");
  });

  it("has what Viby would answer and what it hands over besides, when it does both", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w, (wake) => ({ steps: asking(wake).flatMap(({ id }) => [{ kind: "talk", action: "answer", target: id, prompt: "Yes, push it." }, { kind: "talk", action: "person", target: one.pty, prompt: "Who pays for it?" }]) }));
    watch(w, [one]);
    await hours(w, MINUTE);
    await ask(w, one, "Is the page good enough for the others?");
    await hours(w, MINUTE);
    expect(needs(w)).toEqual(["answer | Yes, push it.", "person | Who pays for it?"]);
  });

  it("with what Viby would answer on its card, when that is the person's to say", async () => {
    for (const allowed of [[], ["push"]] as WatchExtra[][]) {
      const w = night();
      const told = notices(w);
      const one = await open(w, "claude");
      planner(w, answerAll("Yes, go ahead."));
      watch(w, [one], { allowed });
      await hours(w, 15 * SECOND);
      const id = await ask(w, one, "The tests pass. May I push to main?");
      await hours(w, MINUTE);
      expect(got(one, "Yes, go ahead.")).toHaveLength(allowed.length);
      if (allowed.length) continue;
      expect(card(w, id)?.crew).toMatchObject({ pending: true, alone: false, draft: "Yes, go ahead." });
      expect(needs(w)).toEqual(["answer | Yes, go ahead."]);
      expect(told).toEqual({ watched: ["answer | Yes, go ahead."], asked: [] });
    }
  });

  it("isn't asked of Viby any more once the person has answered it", async () => {
    const w = night();
    const one = await open(w, "claude");
    const wakes = planner(w);
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const id = await ask(w, one, "Which port is free?");
    expect(await w.ctx.svc.orchestrator.crew.respond(id, "send", "4738.")).toBe(true);
    await hours(w, 10 * MINUTE);
    expect(wakes.filter(({ told }) => told.whatWokeYou.some(({ what }) => what === "asked you"))).toEqual([]);
    expect(needs(w)).toEqual([]);
    expect(card(w, id)?.answer).toEqual({ by: "person", text: "4738." });
  });

  it("answered by the person while Viby thinks of it gets one answer, theirs, and nobody is called for it", async () => {
    const w = night();
    const told = notices(w);
    const one = await open(w, "claude");
    let id = "";
    planner(w, async (wake) => {
      expect(await w.ctx.svc.orchestrator.crew.respond(id, "send", "4739, please.")).toBe(true);
      return answerAll("Use 4738.")(wake);
    });
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    id = await ask(w, one, "Which port is free?");
    await hours(w, 2 * MINUTE);
    expect(got(one, "4739, please.")).toHaveLength(1);
    expect(got(one, "Use 4738.")).toEqual([]);
    expect(needs(w)).toEqual([]);
    expect(told).toEqual({ watched: [], asked: [] });
  });

  it("has one mind on it with Auto-reply on as well, before the watch and during it", async () => {
    const w = night();
    const told = notices(w);
    const one = await open(w, "claude");
    const wakes = planner(w, answerAll("Use 4738."));
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const first = await ask(w, one, "Which port is free?");
    const { crew } = w.ctx.svc.orchestrator;
    expect(await crew.respond(first, "auto")).toBe(true);
    await hours(w, MINUTE);
    const second = await ask(w, one, "And which host?");
    await hours(w, 5 * MINUTE);
    // Every call is one of the watch's.
    expect(wakes).toHaveLength(2);
    expect(wakes.every(({ rules }) => rules.includes("keep watch"))).toBe(true);
    expect([first, second].map((id) => card(w, id)?.answer?.by)).toEqual(["viby", "viby"]);
    expect(told).toEqual({ watched: [], asked: [] });
  });

  it("is seen to as without a watch when its CLI isn't on it", async () => {
    const w = night();
    const told = notices(w);
    const [one, other] = [await open(w, "claude"), await open(w, "codex")];
    const wakes = planner(w);
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    w.ctx.svc.orchestrator.crew.connect(other.pty, "Run the tests.");
    const id = await ask(w, other, "Which port is free?");
    expect(card(w, id)?.crew).toMatchObject({ pending: true, alone: false });
    await hours(w, 5 * MINUTE);
    expect(wakes).toEqual([]);
    expect(needs(w)).toEqual([]);
    expect(told).toEqual({ watched: [], asked: ["Which port is free?"] });
    // The watch goes on with its own, and has nothing to say about that one.
    await busy(w, one);
    await finish(w, one);
    await hours(w, 2 * MINUTE);
    expect(wakes).toHaveLength(1);
    w.ctx.svc.orchestrator.watch.stop();
    expect(report(w)[0]).not.toContain("Which port is free?");
  });
});

describe("a question that Viby hasn't come to when the watch ends", () => {
  it.each([
    ["just asked, before the next look", 0],
    ["seen, before Viby is woken", 1],
    ["while Viby thinks of it", 2],
  ])("is the person's: the report has it, and they can answer it (%s)", async (_when, looks) => {
    const w = night();
    notices(w);
    const one = await open(w, "claude");
    const wakes = planner(w, () => new Promise(() => undefined));
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const id = await ask(w, one, "Which port is free?");
    if (looks) {
      await w.pass(2 * SECOND);
      await w.ctx.svc.orchestrator.watch.look();
      expect(wakes).toEqual([]);
    }
    if (looks > 1) {
      await w.pass(10 * SECOND);
      void w.ctx.svc.orchestrator.watch.look();
      await vi.waitFor(() => expect(wakes).toHaveLength(1));
    }
    w.ctx.svc.orchestrator.watch.stop();
    await w.pass(SECOND);
    expect(savedWatch(w)).toBeNull();
    expect(report(w)).toEqual([expect.stringContaining("Which port is free?")]);
    expect(report(w)[0]).toContain("Waiting for you:");
    expect(card(w, id)?.crew).toMatchObject({ pending: true, alone: false });
    expect(await w.ctx.svc.orchestrator.crew.respond(id, "send", "4738.")).toBe(true);
    await w.pass(5 * SECOND);
    expect(got(one, "4738.")).toHaveLength(1);
  });

  it("isn't in the report when the person has answered it a moment before", async () => {
    const w = night();
    const one = await open(w, "claude");
    planner(w);
    watch(w, [one]);
    await hours(w, 15 * SECOND);
    const id = await ask(w, one, "Which port is free?");
    await w.ctx.svc.orchestrator.watch.look();
    expect(savedWatch(w).pending).toMatchObject([{ what: "question" }]);
    expect(await w.ctx.svc.orchestrator.crew.respond(id, "send", "4738.")).toBe(true);
    w.ctx.svc.orchestrator.watch.stop();
    expect(report(w)[0]).toContain("Nothing is waiting for you.");
  });
});
