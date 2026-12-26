import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { heldNote } from "../../src/core/inbox-text.js";
import { allowsMore, atLimit, messageLimit, UNLIMITED, type MessageLimit } from "../../src/shared/message-limit.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { blocked, busy, finish, got, MINUTE, open, reopen, saved, savedOf, SECOND, talkOf, tell, texts, type Opened } from "./fixtures/message-clis.js";
import { setup, tempDir } from "./fixtures/service-harness.js";
import { ask, card, crew, linked } from "./fixtures/viby-clis.js";

// Settings → Agents together → Messages before you step in: a number, or Unlimited. The CLIs are
// models of the real ones, and the clock is moved by hand (fixtures/fake-clis.ts).

const allow = (w: World, maxMessages: MessageLimit) => w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.getSettings().agentTalk, maxMessages } });
const holds = (w: World, one: Opened) => talkOf(w, one)?.waiting.map((message) => message.hold) ?? [];
const settingsFile = (configRoot: string) => path.join(configRoot, "settings.json");
const onDisk = (configRoot: string) => JSON.parse(fs.readFileSync(settingsFile(configRoot), "utf8")).agentTalk.maxMessages;

/** The two write to each other in turn, `from` to `to`, each message once the last one was read. */
async function trade(w: World, a: Opened, b: Opened, from: number, to: number): Promise<void> {
  for (let n = from; n <= to; n += 1) {
    const [by, at] = n % 2 ? [a, b] : [b, a];
    await tell(w, by, at, `Note number ${n}.`);
    await finish(w, at);
  }
}

/** How often each of the notes `from` to `to` reached a CLI. */
const reached = (ends: readonly Opened[], from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => ends.reduce((sum, one) => sum + got(one, `Note number ${from + index}.`).length, 0));

describe("the limit itself", () => {
  it("is a number from 1 to 50 or the word unlimited, and survives JSON as either", () => {
    const read: Array<[unknown, MessageLimit | null]> = [
      [1, 1], [8, 8], [50, 50], [12.4, 12], [0, 1], [51, 50], [1e9, 50],
      ["unlimited", UNLIMITED], [" Unlimited ", UNLIMITED],
      [-1, null], [Number.NaN, null], [Number.POSITIVE_INFINITY, null], [null, null], [undefined, null], [true, null], ["", null], ["8", null], ["none", null], [["unlimited"], null], [{}, null],
    ];
    for (const [value, limit] of read) expect(messageLimit(value), JSON.stringify(value)).toBe(limit);
    for (const limit of [1, 8, 50, UNLIMITED] as const) expect(messageLimit(JSON.parse(JSON.stringify(limit)))).toBe(limit);
  });

  it("is reached at its number, and never when there is none", () => {
    expect([atLimit(7, 8), atLimit(8, 8), atLimit(9, 8)]).toEqual([false, true, true]);
    expect(atLimit(Number.MAX_SAFE_INTEGER, UNLIMITED)).toBe(false);
    expect([allowsMore(9, 8), allowsMore(8, 8), allowsMore(UNLIMITED, 50), allowsMore(UNLIMITED, UNLIMITED), allowsMore(50, UNLIMITED)]).toEqual([true, false, true, false, false]);
  });

  it("is read from settings.json as it was saved, and stays 8 for whoever never chose", () => {
    const { svc, configRoot } = setup();
    expect(svc.getSettings().agentTalk.maxMessages).toBe(8);
    const file = settingsFile(configRoot);
    /** What a VibeForge that starts now makes of it. */
    const started = (value: unknown) => {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      raw.agentTalk.maxMessages = value;
      fs.writeFileSync(file, JSON.stringify(raw));
      return setup({ configRoot }).svc.getSettings().agentTalk.maxMessages;
    };
    for (const kept of [4, 8, 12, 20, 33, 50, UNLIMITED] as const) expect(started(kept)).toBe(kept);
    for (const wrong of ["lots", null, -4, true]) expect(started(wrong), String(wrong)).toBe(8);
    expect(started(500)).toBe(50);
  });

  it("is written as the word, and another save leaves it there", () => {
    const { svc, configRoot } = setup();
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxMessages: UNLIMITED } });
    svc.saveSettings({ notify: false });
    expect(onDisk(configRoot)).toBe("unlimited");
  });

  it("doesn't say that a message waits for a limit there isn't any more", () => {
    const about = { id: "m1", name: "Codex", urgent: false, onlyNews: false, midTurn: true };
    expect(heldNote("limit", { ...about, max: 8 })).toContain("8 messages without a person stepping in");
    expect(heldNote("limit", { ...about, max: UNLIMITED })).toBe("It goes in in a moment.");
  });
});

describe("two CLIs without a limit", () => {
  it("go on well past 50 messages, each of them delivered once", async () => {
    const w = fakeClis();
    allow(w, UNLIMITED);
    const [a, b] = [await open(w, "claude"), await open(w, "codex")];
    await trade(w, a, b, 1, 120);
    expect(reached([a, b], 1, 120)).toEqual(Array(120).fill(1));
    expect(talkOf(w, b)).toMatchObject({ messages: 120, max: UNLIMITED, waiting: [], held: false });
    expect(saved(w).filter((message) => message.limited)).toEqual([]);
  });

  it("go in together after a long turn, however many waited", async () => {
    const w = fakeClis();
    allow(w, UNLIMITED);
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 200 })];
    await busy(w, b);
    for (let n = 1; n <= 60; n += 1) await tell(w, a, b, `Note number ${n}.`);
    expect(new Set(holds(w, b))).toEqual(new Set(["busy"]));
    while (b.cli.state.working) b.cli.step();
    await w.pass(10 * SECOND);
    expect(reached([b], 1, 60)).toEqual(Array(60).fill(1));
  });

  it("still wait for whatever else holds a message: an introduction, an approval prompt, a Stop", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    allow(w, UNLIMITED);
    const other = svc.addWorkspace(tempDir()).workspaces.at(-1)!;
    const [a, b, c] = [await open(w, "claude"), await open(w, "codex", { open: { workspaceId: other.id } }), await open(w, "agy", { steps: 9 })];
    const first = await tell(w, a, b, "Which port do you use?");
    expect(first).toMatchObject({ delivered: "queued", note: expect.stringContaining("so it waits until a person sends it") });
    await w.pass(MINUTE);
    expect([texts(b), holds(w, b)]).toEqual([[], ["introduce"]]);

    await busy(w, c);
    await blocked(w, c);
    await tell(w, a, c, "Is the schema final?");
    await w.pass(MINUTE);
    expect([got(c, "Is the schema final?"), holds(w, c)]).toEqual([[], ["prompt"]]);

    svc.stopTalk(c.pty);
    await w.pass(MINUTE);
    expect(await tell(w, a, c, "And now?")).toMatchObject({ ok: false, error: expect.stringContaining("A person stopped the conversation") });
    expect(got(c, "Is the schema final?")).toEqual([]);
  });

  it("leaves the limits on tasks and review rounds as they were", () => {
    const w = fakeClis();
    const before = w.ctx.svc.getSettings().agentTalk;
    allow(w, UNLIMITED);
    expect(w.ctx.svc.getSettings().agentTalk).toEqual({ ...before, maxMessages: UNLIMITED });
  });
});

describe("a limit in numbers", () => {
  it.each([1, 4, 8, 50])("of %i still holds the next one", async (most) => {
    const w = fakeClis();
    allow(w, most);
    const [a, b] = [await open(w, "claude"), await open(w, "codex")];
    await trade(w, a, b, 1, most);
    expect(reached([a, b], 1, most)).toEqual(Array(most).fill(1));
    const over = await tell(w, a, b, "One more.");
    expect(over).toMatchObject({ delivered: "queued", note: expect.stringContaining("so this one waits until a person lets you go on") });
    await w.pass(10 * MINUTE);
    expect([got(b, "One more."), holds(w, b)]).toEqual([[], ["limit"]]);
  });
});

describe("another choice while CLIs run", () => {
  it("of Unlimited sends what only the old limit held, in order and once", async () => {
    const w = fakeClis();
    allow(w, 2);
    const [a, b] = [await open(w, "claude"), await open(w, "codex")];
    await trade(w, a, b, 1, 2);
    const held = [];
    for (let n = 3; n <= 5; n += 1) held.push(await tell(w, a, b, `Note number ${n}.`));
    await w.pass(10 * MINUTE);
    expect([reached([a, b], 1, 5), holds(w, b)]).toEqual([[1, 1, 0, 0, 0], ["limit", "limit", "limit"]]);

    allow(w, UNLIMITED);
    // Nothing says "limit" any more, also before the next pass has looked at them.
    expect([holds(w, b), talkOf(w, b)?.held]).toEqual([["soon", "soon", "soon"], false]);
    await w.pass(SECOND);
    expect(reached([a, b], 1, 5)).toEqual([1, 1, 1, 1, 1]);
    expect(texts(b).at(-1)!.match(/Note number \d/g)).toEqual(["Note number 3", "Note number 4", "Note number 5"]);
    await finish(w, b);
    await w.pass(10 * MINUTE);
    expect(reached([a, b], 1, 5)).toEqual([1, 1, 1, 1, 1]);
    expect(held.map(({ id }) => savedOf(w, id)?.state)).toEqual(["sent", "sent", "sent"]);
  });

  it("of Unlimited sends nothing that waits for something else as well", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    allow(w, 1);
    const other = svc.addWorkspace(tempDir()).workspaces.at(-1)!;
    const [a, b, c] = [await open(w, "claude"), await open(w, "codex", { steps: 20 }), await open(w, "agy", { open: { workspaceId: other.id } })];
    await tell(w, a, b, "Note number 1.");
    await finish(w, b);
    await tell(w, a, b, "Note number 2.");
    await tell(w, a, c, "Hello over there.");
    await busy(w, b);
    // Typing there let the two go on: they reach their limit again.
    await tell(w, a, b, "Is note 2 clear?");
    await tell(w, a, b, "Is note 3 clear?");
    await blocked(w, b);
    expect(holds(w, b)).toEqual(["limit", "limit"]);
    allow(w, UNLIMITED);
    await w.pass(MINUTE);
    expect([reached([b], 2, 2), got(b, "Is note 3 clear?"), holds(w, b)]).toEqual([[0], [], ["prompt", "prompt"]]);
    b.cli.show(null);
    await finish(w, b);
    expect([reached([b], 1, 2), got(b, "Is note 3 clear?").length]).toEqual([[1, 1], 1]);
    expect([texts(c), holds(w, c)]).toEqual([[], ["introduce"]]);
  });

  it("of a number holds the next message at once, and Unlimited lets it go again", async () => {
    const w = fakeClis();
    allow(w, UNLIMITED);
    const [a, b] = [await open(w, "claude"), await open(w, "codex")];
    await trade(w, a, b, 1, 60);
    allow(w, 20);
    expect(await tell(w, a, b, "Note number 61.")).toMatchObject({ delivered: "queued" });
    await w.pass(10 * MINUTE);
    expect([holds(w, b), talkOf(w, b)?.max]).toEqual([["limit"], 20]);
    allow(w, UNLIMITED);
    await w.pass(3 * SECOND);
    expect([reached([a, b], 1, 61), talkOf(w, b)?.messages]).toEqual([Array(61).fill(1), 61]);
    // A person in one of the terminals starts the count again, as ever.
    allow(w, 20);
    w.type(b.pty, "Carry on.\r");
    await finish(w, b);
    expect(await tell(w, a, b, "Note number 62.")).toMatchObject({ delivered: "sent" });
  });
});

describe("over a restart", () => {
  it("Unlimited stays, and so does a number", async () => {
    for (const limit of [UNLIMITED, 12] as const) {
      const w = fakeClis();
      allow(w, limit);
      expect(onDisk(w.ctx.configRoot)).toBe(limit);
      const [a, b] = [await open(w, "claude"), await open(w, "codex")];
      await trade(w, a, b, 1, 10);
      const again = await w.restart();
      expect(again.ctx.svc.getSettings().agentTalk.maxMessages).toBe(limit);
      const [a2, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
      await trade(again, a2, b2, 11, 24);
      expect(reached([a2, b2], 11, 24).filter((times) => times !== 1)).toHaveLength(limit === UNLIMITED ? 0 : 2);
    }
  });

  it("what the old limit held goes in once, whether Unlimited was chosen before or after", async () => {
    for (const when of ["before", "after"] as const) {
      const w = fakeClis();
      allow(w, 1);
      const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 40 })];
      await tell(w, a, b, "Note number 1.");
      await busy(w, b);
      await finish(w, b);
      await tell(w, a, b, "Note number 2.");
      await finish(w, b);
      const held = await tell(w, a, b, "Note number 3.");
      await w.pass(MINUTE);
      expect(savedOf(w, held.id), when).toMatchObject({ state: "waiting", limited: 1 });
      // Its terminal has a prompt open, so choosing Unlimited alone doesn't send it before the restart.
      await blocked(w, b);
      if (when === "before") allow(w, UNLIMITED);
      await w.pass(5 * SECOND);
      const again = await w.restart();
      await reopen(again, a, "claude");
      const b2 = await reopen(again, b, "codex");
      await again.pass(MINUTE);
      if (when === "after") {
        expect([texts(b2), holds(again, b2)]).toEqual([[], ["limit"]]);
        allow(again, UNLIMITED);
      }
      await again.pass(20 * SECOND);
      await finish(again, b2);
      await again.pass(10 * MINUTE);
      expect(got(b2, "Note number 3."), when).toHaveLength(1);
      expect(savedOf(again, held.id)?.state, when).toBe("sent");
    }
  });
});

describe("a CLI that writes to Viby", () => {
  /** Viby answers "Yes." each time, or what `plan` says. */
  function viby(w: World, plan: Record<string, unknown> = { say: "Yes.", steps: [] }, mode: "go" | "plan" = "go") {
    w.ctx.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode, projectsFolder: "" } });
    const runner = vi.fn(async () => ({ code: 0, stdout: JSON.stringify({ structured_output: plan }), stderr: "", timedOut: false }));
    w.ctx.svc.orchestrator.runner = runner;
    return runner;
  }
  const answered = (w: World, id: string) => vi.waitFor(() => expect(card(w, id)?.answer).toMatchObject({ by: "viby" }));

  it("may ask and is answered past 50 without a limit, and still no more than three at a time", async () => {
    const w = fakeClis();
    const runner = viby(w);
    allow(w, UNLIMITED);
    const one = await linked(w, "claude");
    const first = await ask(w, one, "Is part 1 right?");
    await crew(w).respond(first, "auto");
    await answered(w, first);
    for (let n = 2; n <= 60; n += 1) await answered(w, await ask(w, one, `Is part ${n} right?`));
    expect(runner).toHaveBeenCalledTimes(60);
    await crew(w).respond(await ask(w, one, "One more?"), "pause");
    await vi.waitFor(() => expect(w.ctx.svc.live.has(one.pty)).toBe(true));
    for (const text of ["Left 1?", "Left 2?", "Left 3?"]) await ask(w, one, text).catch(() => undefined);
    await expect(ask(w, one, "Left 4?")).rejects.toThrow(/questions open with Viby/);
  }, 60_000);

  it("keeps every report without a limit, and only the newest past one", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const reports = () => w.ctx.svc.orchestratorView().turns.flatMap((turn) => (turn.note?.kind === "status" ? [turn.note.reply] : []));
    const report = async (text: string) => expect(await w.ctx.svc.tell({ fromPty: one.pty, to: "viby", text, kind: "update" })).toMatchObject({ ok: true });
    allow(w, 2);
    for (const text of ["One", "Two", "Three"]) await report(text);
    expect(reports()).toEqual(["One", "Three"]);
    allow(w, UNLIMITED);
    for (const text of ["Four", "Five"]) await report(text);
    expect(reports()).toEqual(["One", "Three", "Four", "Five"]);
  });

  it("has a question that only the limit kept from Viby answered once Unlimited is chosen, and only once", async () => {
    const w = fakeClis();
    const runner = viby(w);
    allow(w, 1);
    const one = await linked(w, "claude");
    const first = await ask(w, one, "One?");
    await crew(w).respond(first, "auto");
    await answered(w, first);
    const held = [await ask(w, one, "Two?"), await ask(w, one, "Three?")];
    for (const id of held) expect(card(w, id)?.crew).toMatchObject({ pending: true, auto: true, limited: 1 });
    // Another number that allows no more changes nothing.
    allow(w, 1);
    expect(runner).toHaveBeenCalledTimes(1);
    allow(w, UNLIMITED);
    for (const id of held) await answered(w, id);
    allow(w, 50);
    allow(w, UNLIMITED);
    expect(runner).toHaveBeenCalledTimes(3);
  });

  it("isn't answered by Viby just because of Unlimited where a person has the say", async () => {
    // Auto-reply off again, Ask for everything, or a question that Viby has left to the person.
    for (const why of ["paused", "ask for everything", "left to the person"] as const) {
      const w = fakeClis();
      const runner = viby(w);
      allow(w, 1);
      const one = await linked(w, "claude");
      const first = await ask(w, one, "One?");
      await crew(w).respond(first, "auto");
      await answered(w, first);
      const held = await ask(w, one, "Two?");
      if (why === "paused") await crew(w).respond(held, "pause");
      if (why === "ask for everything") viby(w, undefined, "plan");
      if (why === "left to the person") crew(w).leave(held, { passed: "Whether it may be merged." });
      allow(w, UNLIMITED);
      await vi.waitFor(() => expect(card(w, held)?.crew?.drafting).toBe(false));
      expect(card(w, held), why).toMatchObject({ crew: { pending: true } });
      expect(card(w, held)?.answer, why).toBeUndefined();
      if (why !== "ask for everything") expect(runner, why).toHaveBeenCalledTimes(1);
    }
  });
});
