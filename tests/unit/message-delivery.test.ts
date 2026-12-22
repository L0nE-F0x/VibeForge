import { describe, expect, it } from "vitest";
import type { CliKind } from "./fixtures/fake-clis.js";
import { got, HOUR, idIn, idOf, KINDS, MINUTE, SECOND, settled, world } from "./fixtures/message-world.js";

// Messages into CLIs that are at work: when they go in, and when they wait.

describe.each(KINDS)("%s, in the middle of a very long turn", (kind) => {
  it("reads a question at its next step, goes on with its turn, and the answer gets back", async () => {
    const { pass, svc, asker, cli, busy, finish, tell } = await world(kind, { steps: 40 });
    await busy();
    for (let n = 0; n < 12; n += 1) {
      cli.cli.step();
      await pass(5 * MINUTE);
    }
    const { step } = cli.cli.state;
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: 9 * MINUTE }));
    await pass(2 * SECOND);
    cli.cli.step();
    await pass(SECOND);
    expect(got(cli, "Which port do we use?")).toEqual(["mid-turn"]);
    expect(cli.cli.state).toMatchObject({ working: true, turns: 1, step: step + 1 });

    // It answers from inside its turn, as the message tells it to.
    const { text } = cli.cli.received.find((item) => item.text.includes("Which port"))!;
    const id = /\bm[0-9a-f]{6}\b/.exec(text)![0];
    expect(text).toContain(`vibeforge tell ${asker.handle} --re ${id} "your answer"`);
    expect(await svc.tell({ fromPty: cli.pty, to: asker.handle, text: "4737.", re: id })).toMatchObject({ ok: true, delivered: "sent" });
    await pass(SECOND);
    expect(asked()).toMatchObject({ ok: true, delivered: "sent", reply: "4737." });

    // The end of its turn isn't sent on top of that.
    await finish();
    expect(cli.cli.state).toMatchObject({ working: false, turns: 1 });
    expect(asker.cli.received).toEqual([]);
  });

  it("without a command that waits, the answer comes as a message", async () => {
    const { pass, svc, asker, cli, busy, tell } = await world(kind, { steps: 10 });
    await busy();
    const sent = await Promise.race([tell("Which port do we use?"), pass(3 * SECOND).then(() => null)]);
    expect(sent).toMatchObject({ ok: true, delivered: "sent", note: expect.stringContaining("reads it at its next step") });
    cli.cli.step();
    await pass(2 * HOUR);
    await svc.tell({ fromPty: cli.pty, to: asker.handle, text: "4737.", re: idOf(sent!) });
    await pass(5 * SECOND);
    expect(got(asker, "4737.")).toEqual(["idle"]);
    expect(asker.cli.received[0].text).toContain('You asked: "Which port do we use?"');
  });

  it("is sent news only once its turn is over", async () => {
    const { pass, cli, busy, finish, tell } = await world(kind);
    await busy();
    const sent = settled(tell("The tests pass now."));
    await pass(5 * MINUTE);
    expect(sent()).toMatchObject({ ok: true, delivered: "queued", note: expect.stringContaining("an update goes in once its turn ends") });
    expect(got(cli, "The tests pass now.")).toEqual([]);
    await finish();
    await pass(5 * SECOND);
    expect(got(cli, "The tests pass now.")).toEqual(["idle"]);
  });

  it("is sent a blocker, an answer and the person's own words at its next step too", async () => {
    const { pass, svc, asker, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    // It has asked something, and works on.
    await busy();
    const asked = await Promise.race([svc.tell({ fromPty: cli.pty, to: asker.handle, text: "Shall I use Postgres?" }), pass(3 * SECOND).then(() => null)]);
    await finish(asker);
    void tell("Yes, use Postgres.", { re: idOf(asked!) });
    void tell("The build is broken since your last commit.", { kind: "blocker" });
    void svc.tell({ fromPty: null, fromPerson: true, to: cli.handle, text: "Use version 17." });
    for (let n = 0; n < 6; n += 1) {
      await pass(4 * SECOND);
      cli.cli.step();
    }
    await pass(SECOND);
    for (const text of ["Yes, use Postgres.", "The build is broken", "Use version 17."]) expect(got(cli, text)).toEqual(["mid-turn"]);
    // A person's words are typed as they are, without a word about who sent them.
    expect(cli.cli.received.find((item) => item.text.includes("version 17"))?.text).toBe("Use version 17.");
    expect(cli.cli.state.turns).toBe(1);
  });

  it("is told so when a command waits for what someone can't go on without", async () => {
    const { pass, cli, busy, tell } = await world(kind);
    await busy();
    void tell("Which port do we use?", { kind: "blocker", wait: true, timeoutMs: HOUR });
    await pass(4 * SECOND);
    cli.cli.step();
    await pass(SECOND);
    const { text } = cli.cli.received.find((item) => item.text.includes("Which port"))!;
    expect(text).toMatch(/^\[Blocker m\w{6} from Claude Code/);
    expect(text).toContain("can't go on without this. Send it now with:");
  });

  it("isn't sent the person's command to the CLI itself until it is free", async () => {
    const { pass, svc, cli, busy, finish } = await world(kind);
    await busy();
    const sent = settled(svc.tell({ fromPty: null, fromPerson: true, to: cli.handle, text: "/compact" }));
    await pass(MINUTE);
    expect(sent()).toMatchObject({ delivered: "queued" });
    expect(cli.cli.state.compacting).toBe(false);
    await finish();
    await pass(5 * SECOND);
    expect(cli.cli.state.compacting).toBe(true);
  });

  it("takes a long message, and one that ends in a file's name, whole and once", async () => {
    const { pass, cli, busy, tell } = await world(kind, { steps: 12 });
    await busy();
    const long = `Which of these is right?\n${Array.from({ length: 60 }, (_, n) => `${n}. An option that takes some words to say.`).join("\n")}`;
    // An answer has no line below it, so the name is the last thing pasted. There it opens a list of files.
    const sent = [tell(long), tell("The one to change is @src/app.ts", { re: "m4f2a91" })].map(settled);
    for (let n = 0; n < 4; n += 1) {
      await pass(4 * SECOND);
      cli.cli.step();
    }
    await pass(SECOND);
    // Both at once: they were sent at the same moment.
    for (const result of sent) expect(result()).toMatchObject({ ok: true, delivered: "sent" });
    expect(cli.cli.received.at(-1)?.text).toMatch(/^\[2 messages sent through VibeForge, oldest first: m\w{6}, m\w{6}\]/);
    expect(got(cli, "59. An option")).toEqual(["mid-turn"]);
    expect(got(cli, "@src/app.ts")).toEqual(["mid-turn"]);
  });

  it("takes one in a small terminal", async () => {
    const { pass, cli, busy, tell } = await world(kind, { steps: 12, cols: 64, rows: 16 });
    await busy();
    const sent = settled(tell("Which port do we use for the test server, and which one for the preview?"));
    await pass(3 * SECOND);
    cli.cli.step();
    await pass(SECOND);
    expect(sent()).toMatchObject({ delivered: "sent" });
    expect(got(cli, "Which port do we use")).toEqual(["mid-turn"]);
  });
});

describe.each(KINDS)("%s: nothing is typed", (kind) => {
  /** A question is sent while `block` is so, waits, and goes in once `clear` has undone it. */
  async function waits(block: (w: Awaited<ReturnType<typeof world>>) => void | Promise<void>, clear: (w: Awaited<ReturnType<typeof world>>) => void | Promise<void>, note: string) {
    const w = await world(kind, { steps: 12 });
    await w.busy();
    await block(w);
    await w.pass(2 * SECOND);
    const before = JSON.stringify(w.cli.cli.screen().rows.slice(-6));
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(20 * SECOND);
    expect(sent()).toMatchObject({ ok: true, delivered: "queued", note: expect.stringContaining(note) });
    expect(got(w.cli, "Which port")).toEqual([]);
    expect(w.ctx.sent.filter((item) => item.ptyId === w.cli.pty)).toEqual([]);
    await clear(w);
    await w.pass(4 * SECOND);
    if (w.cli.cli.state.working) w.cli.cli.step();
    await w.pass(2 * SECOND);
    expect(got(w.cli, "Which port")).toHaveLength(1);
    return { ...w, before };
  }

  it("into an approval prompt", async () => {
    const w = await waits(({ cli }) => cli.cli.show("approval"), ({ cli }) => cli.cli.show(null), "waiting for a person to answer something");
    expect(got(w.cli, "Which port")).toEqual(["mid-turn"]);
    expect(w.cli.cli.received.map((item) => item.how)).not.toContain("approval");
  });

  it("into one that opened right after the last message, and its sender hears of it at once", async () => {
    const { pass, cli, tell } = await world(kind, { steps: 12 });
    await tell("Build the shop.");
    cli.cli.show("approval");
    const sent = settled(tell("Which port do we use?"));
    await pass(SECOND);
    expect(sent()).toMatchObject({ delivered: "queued", note: expect.stringContaining("waiting for a person to answer something") });
    expect(got(cli, "Which port")).toEqual([]);
  });

  it("into a person's half-written message", async () => {
    const w = await waits(
      (one) => one.type(one.cli.pty, "Also change the "),
      (one) => one.type(one.cli.pty, "colours.\r"),
      "unsent text",
    );
    expect(got(w.cli, "Also change the colours.")).toHaveLength(1);
    expect(w.cli.cli.received.some((item) => item.text.includes("colours") && item.text.includes("Which port"))).toBe(false);
  });

  it("into shell mode, where it would run as a command", async () => {
    const w = await waits(
      (one) => one.type(one.cli.pty, "!"),
      (one) => one.type(one.cli.pty, "\x7f"),
      "in a shell or vim mode",
    );
    expect(w.cli.cli.received.map((item) => item.how)).not.toContain("shell");
  });
});

describe("nothing is typed during a compaction", () => {
  it.each(KINDS)("of %s", async (kind) => {
    const { pass, cli, tell } = await world(kind);
    cli.cli.compact(true);
    await pass(3 * SECOND);
    const sent = settled(tell("Which port do we use?"));
    await pass(MINUTE);
    expect(sent()).toMatchObject({ delivered: "queued", note: expect.stringContaining("compacting") });
    expect(cli.cli.received).toEqual([]);
    cli.cli.compact(false);
    await pass(10 * SECOND);
    expect(got(cli, "Which port do we use?")).toEqual(["idle"]);
  });
});

describe("nothing is typed over a question, a dialog or a view", () => {
  it.each<[CliKind, "question" | "trust" | "transcript"]>([
    ["claude", "question"],
    ["claude", "transcript"],
    ["agy", "trust"],
  ])("of %s: %s", async (kind, view) => {
    const { pass, cli, busy, tell } = await world(kind, { steps: 12 });
    if (view !== "trust") await busy();
    cli.cli.show(view);
    await pass(2 * SECOND);
    const sent = settled(tell("Which port do we use?"));
    await pass(MINUTE);
    expect(sent()).toMatchObject({ delivered: "queued" });
    expect(got(cli, "Which port")).toEqual([]);
    cli.cli.show(null);
    await pass(5 * SECOND);
    if (cli.cli.state.working) cli.cli.step();
    await pass(2 * SECOND);
    expect(got(cli, "Which port")).toHaveLength(1);
  });
});

describe.each(KINDS)("%s: between the paste and the key", (kind) => {
  /** How a message arrives that a person sends with Enter while the CLI works. */
  const byHand = kind === "agy" ? "after-turn" : "mid-turn";

  /** Has `then` happen right after the first paste into the CLI. */
  async function during(then: (w: Awaited<ReturnType<typeof world>>) => void) {
    const w = await world(kind, { steps: 12 });
    await w.busy();
    const { host } = w.ctx;
    const send = host.send.bind(host);
    let pastes = 0;
    host.send = async (ptyId, text, enter) => {
      await send(ptyId, text, enter);
      if (ptyId !== w.cli.pty) return;
      pastes += 1;
      if (pastes === 1) then(w);
    };
    return { ...w, pastes: () => pastes };
  }

  it("an approval prompt opens: it is left alone, and the message goes once it is answered", async () => {
    const w = await during(({ cli }) => cli.cli.show("approval"));
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(20 * SECOND);
    expect(w.cli.cli.received.filter((item) => item.how === "approval")).toEqual([]);
    expect(sent()).toMatchObject({ delivered: "queued" });
    // Their Enter is for the prompt. The message under it isn't theirs to send for that.
    w.type(w.cli.pty, "\r");
    await w.pass(3 * SECOND);
    w.cli.cli.step();
    await w.pass(2 * SECOND);
    expect(got(w.cli, "Which port")).toEqual(["mid-turn"]);
    expect(w.pastes()).toBe(1);
  });

  it("an approval prompt opens, and a person answers it and sends the message too: it isn't typed again", async () => {
    const w = await during(({ cli }) => cli.cli.show("approval"));
    void w.tell("Which port do we use?");
    await w.pass(5 * SECOND);
    w.type(w.cli.pty, "\r");
    w.type(w.cli.pty, "\r");
    await w.pass(10 * SECOND);
    await w.finish();
    await w.pass(10 * SECOND);
    expect(got(w.cli, "Which port")).toEqual([byHand]);
    expect(w.pastes()).toBe(1);
  });

  it("a person begins to type: it is theirs to send, and nothing more is typed", async () => {
    const w = await during((one) => one.type(one.cli.pty, " and then"));
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(MINUTE);
    expect(sent()).toMatchObject({ delivered: "draft", note: expect.stringContaining("waits there for them to send") });
    expect(got(w.cli, "Which port")).toEqual([]);
    w.type(w.cli.pty, "\r");
    await w.pass(3 * SECOND);
    await w.finish();
    expect(got(w.cli, "Which port")).toEqual([byHand]);
    expect(w.pastes()).toBe(1);
  });

  it("a person's arrow or Escape brings older words back into the box: nothing is sent", async () => {
    const w = await during(({ cli, svc }) => {
      svc.onHumanInput(cli.pty, "\x1b[A");
      cli.cli.draft(" Older words.");
    });
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(MINUTE);
    expect(sent()).toMatchObject({ delivered: "draft", note: expect.stringContaining("waits there for them to send") });
    expect(got(w.cli, "Which port")).toEqual([]);
  });

  it("the box shows the message in a way VibeForge doesn't know: it goes in all the same", async () => {
    const w = await during(({ cli }) => cli.cli.draft(" (3 lines)"));
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(3 * SECOND);
    w.cli.cli.step();
    await w.pass(2 * SECOND);
    expect(sent()).toMatchObject({ delivered: "sent" });
    expect(got(w.cli, "Which port")).toEqual(["mid-turn"]);
    expect(w.pastes()).toBe(1);
  });

  it("a list opens under the message, where Enter would pick from it: it is left for a person to send", async () => {
    const w = await during(({ cli }) => cli.cli.key(" @src/app.ts"));
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(20 * SECOND);
    expect(w.cli.cli.screen().rows.join("\n")).toContain("app.ts");
    expect(sent()).toMatchObject({ delivered: "draft" });
    expect(w.cli.cli.received).toHaveLength(1);
  });

  it("the turn ends: the message begins the next one, and arrives once", async () => {
    const w = await during(({ cli }) => {
      while (cli.cli.state.working) cli.cli.step();
    });
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(10 * SECOND);
    expect(sent()).toMatchObject({ delivered: "sent" });
    expect(got(w.cli, "Which port")).toEqual(["idle"]);
    expect(w.pastes()).toBe(1);
  });

  it("the CLI closes: its sender hears that", async () => {
    const w = await during(({ cli, ctx }) => void ctx.exit(cli.pty));
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(5 * SECOND);
    expect(sent()).toEqual({ ok: false, error: "That CLI isn't running any more." });
  });

  it("a person presses Stop: the text stays in the prompt, unsent", async () => {
    // Held there by a prompt, or it would be sent before Stop could be pressed.
    const w = await during(({ cli }) => cli.cli.show("approval"));
    void w.tell("Which port do we use?");
    await w.pass(3 * SECOND);
    w.svc.stopTalk(w.cli.pty);
    w.cli.cli.show(null);
    await w.pass(MINUTE);
    expect(got(w.cli, "Which port")).toEqual([]);
    expect(w.pastes()).toBe(1);
    // It is the person's now, to send or to delete.
    w.type(w.cli.pty, "\r");
    await w.pass(3 * SECOND);
    await w.finish();
    expect(got(w.cli, "Which port")).toEqual([byHand]);
  });
});

describe("a paste that something swallowed", () => {
  /** Claude Code's transcript view is open whenever something is pasted, and closed again at once. */
  async function swallowing(times: number) {
    const w = await world("claude", { steps: 12 });
    await w.busy();
    const { host } = w.ctx;
    const send = host.send.bind(host);
    let pastes = 0;
    host.send = async (ptyId, text, enter) => {
      const swallow = ptyId === w.cli.pty && pastes < times;
      if (ptyId === w.cli.pty) pastes += 1;
      if (swallow) w.cli.cli.show("transcript");
      await send(ptyId, text, enter);
      if (swallow) w.cli.cli.show(null);
    };
    return { ...w, pastes: () => pastes };
  }

  it("is tried once more, because nothing was sent", async () => {
    const w = await swallowing(1);
    const sent = settled(w.tell("Which port do we use?"));
    await w.pass(20 * SECOND);
    w.cli.cli.step();
    await w.pass(2 * SECOND);
    expect(w.pastes()).toBe(2);
    expect(got(w.cli, "Which port").filter((how) => how !== "lost")).toEqual(["mid-turn"]);
    expect(sent()).toMatchObject({ delivered: expect.stringMatching(/^(?:sent|queued)$/) });
  });

  it("isn't sent by itself the second time where the box can't be read: it might be in there twice", async () => {
    const w = await swallowing(1);
    const { host } = w.ctx;
    const send = host.send.bind(host);
    host.send = async (ptyId, text, enter) => {
      await send(ptyId, text, enter);
      // The CLI shows its own way of saying how long it is.
      if (ptyId === w.cli.pty && w.pastes() === 2) w.cli.cli.draft(" (3 lines)");
    };
    const sent = settled(w.tell("Which port do we use?", { wait: true, timeoutMs: 5 * MINUTE }));
    await w.pass(MINUTE);
    expect(w.pastes()).toBe(2);
    expect(sent()).toMatchObject({ delivered: "draft" });
    expect(got(w.cli, "Which port").filter((how) => how !== "lost")).toEqual([]);
  });

  it("isn't tried a third time, and its sender hears that nothing shows it arrived", async () => {
    const w = await swallowing(9);
    const sent = settled(w.tell("Which port do we use?", { wait: true, timeoutMs: 5 * MINUTE }));
    await w.pass(2 * MINUTE);
    expect(w.pastes()).toBe(2);
    expect(sent()).toMatchObject({ ok: true, delivered: "unconfirmed" });
  });
});

describe("a key the CLI didn't take", () => {
  it("isn't pressed again: its sender hears that nothing shows the arrival, and the next message waits", async () => {
    const { ctx, pass, type, cli, busy, tell } = await world("claude", { steps: 12 });
    await busy();
    const press = ctx.host.press!.bind(ctx.host);
    let presses = 0;
    ctx.host.press = async (...args) => {
      presses += 1;
      return presses === 1 ? true : press(...args);
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(5 * SECOND);
    const next = settled(tell("And which host?"));
    await pass(25 * SECOND);
    expect(presses).toBe(1);
    expect(sent()).toMatchObject({ delivered: "unconfirmed" });
    expect(next()).toMatchObject({ delivered: "queued" });
    expect(got(cli, "Which port")).toEqual([]);
    // It stands in the prompt, where a person sees it and sends it.
    type(cli.pty, "\r");
    await pass(6 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    expect(got(cli, "Which port")).toEqual(["mid-turn"]);
    expect(got(cli, "And which host?")).toEqual(["mid-turn"]);
  });
});

describe("a message nothing shows the arrival of", () => {
  it("is reported so, once, and never typed again", async () => {
    const { ctx, pass, asker, cli, busy, tell } = await world("codex", { steps: 40 });
    await busy();
    // Its log can't be found, and from the key on its screen can't be read either.
    ctx.host.arrived = async () => null;
    const [look, press] = [ctx.host.look!.bind(ctx.host), ctx.host.press!.bind(ctx.host)];
    let hidden = false;
    ctx.host.look = async (ptyId) => (hidden && ptyId === cli.pty ? null : look(ptyId));
    ctx.host.press = async (...args) => (hidden = await press(...args));
    const sent = settled(tell("Which port do we use?"));
    await pass(MINUTE);
    expect(sent()).toMatchObject({ ok: true, delivered: "unconfirmed", note: "If it did arrive, its answer comes to you as a message." });
    cli.cli.step();
    hidden = false;
    await pass(10 * MINUTE);
    expect(got(cli, "Which port")).toEqual(["mid-turn"]);
    expect(ctx.sent.filter((item) => item.ptyId === cli.pty)).toHaveLength(1);
    // It had arrived: its answer gets back all the same.
    await ctx.svc.tell({ fromPty: cli.pty, to: asker.handle, text: "4737.", re: idOf(sent()) });
    await pass(5 * SECOND);
    expect(got(asker, "4737.")).toEqual(["idle"]);
  });
});

describe("Antigravity CLI set to send queued messages at once", () => {
  it("is found out with the first message, and the next one takes the right key", async () => {
    const { pass, cli, busy, tell } = await world("agy", { steps: 12, sendNow: true });
    await busy();
    const first = settled(tell("Which port do we use?"));
    await pass(4 * SECOND);
    // Alt+M put it in the line for the next turn there.
    expect(first()).toMatchObject({ delivered: "sent", note: expect.not.stringContaining("next step") });
    const second = settled(tell("And which host?"));
    await pass(4 * SECOND);
    cli.cli.step();
    await pass(SECOND);
    expect(second()).toMatchObject({ delivered: "sent", note: expect.stringContaining("next step") });
    expect(got(cli, "And which host?")).toEqual(["mid-turn"]);
  });
});

describe("a turn that is over, with a command it started still running", () => {
  it.each(KINDS)("of %s: what is sent begins the next turn, and its sender isn't told otherwise", async (kind) => {
    const { pass, cli, busy, finish, tell } = await world(kind);
    await busy();
    cli.cli.background(1);
    await finish();
    expect(cli.cli.state).toMatchObject({ working: false });
    const sent = settled(tell("The tests pass now."));
    await pass(5 * SECOND);
    expect(sent()).toMatchObject({ ok: true, delivered: "sent" });
    expect(sent()).not.toHaveProperty("note");
    expect(got(cli, "The tests pass now.")).toEqual(["idle"]);
  });
});

describe("CLIs nobody has seen take a message in the middle of a turn", () => {
  it("are written to when they're free, as before", async () => {
    const { ctx, workspace, pass, svc, asker } = await world("claude");
    const { ptyId } = await svc.startEngine({ workspaceId: workspace.id, engineId: "argy" });
    await pass(6 * SECOND);
    svc.onPtyActivity(ptyId, true);
    const sent = settled(svc.tell({ fromPty: asker.pty, to: "argy", text: "Which port do we use?" }));
    await pass(10 * MINUTE);
    expect(sent()).toMatchObject({ delivered: "queued", note: expect.stringContaining("goes in once its turn ends") });
    expect(ctx.sent.filter((item) => item.ptyId === ptyId)).toEqual([]);
    svc.onPtyActivity(ptyId, false);
    await pass(5 * SECOND);
    expect(ctx.sent.filter((item) => item.ptyId === ptyId)).toHaveLength(1);
  });
});

describe("a CLI that holds its own turn open for an answer", () => {
  it("is let go when someone needs it, so that two asking each other don't wait each other out", async () => {
    const { pass, svc, asker, cli, busy, tell } = await world("codex", { steps: 12 });
    await busy();
    const theirs = settled(svc.tell({ fromPty: cli.pty, to: asker.handle, text: "Is the API ready?", wait: true, timeoutMs: 9 * MINUTE }));
    await pass(3 * SECOND);
    const mine = settled(tell("Which port do we use?", { wait: true, timeoutMs: 9 * MINUTE }));
    await pass(3 * SECOND);
    // Its command ends and says why, so it comes to its next step, where the question is.
    expect(theirs()).toMatchObject({ ok: true, timedOut: true, note: expect.stringContaining("wrote to you, so this stopped waiting") });
    await svc.tell({ fromPty: cli.pty, to: asker.handle, text: "4737.", re: idIn(cli.cli.received.at(-1)!.text) });
    await pass(SECOND);
    expect(mine()).toMatchObject({ reply: "4737." });
    // And its own question is still open.
    await tell("The API is ready.", { re: idIn(asker.cli.received.at(-1)!.text) });
    await pass(3 * SECOND);
    expect(cli.cli.received.at(-1)?.text).toContain('You asked: "Is the API ready?"');
  });

  it("is let go too when the two questions go in at the same moment", async () => {
    const { pass, svc, asker, cli, tell } = await world("codex", { steps: 12 });
    // Both were just sent something, so both questions wait for the same pass.
    await svc.tell({ fromPty: null, to: asker.handle, text: "Build the shop." });
    await svc.tell({ fromPty: null, to: cli.handle, text: "Build the API." });
    const mine = settled(tell("Which port do we use?", { wait: true, timeoutMs: 9 * MINUTE }));
    const theirs = settled(svc.tell({ fromPty: cli.pty, to: asker.handle, text: "Is the API ready?", wait: true, timeoutMs: 9 * MINUTE }));
    await pass(6 * SECOND);
    expect(got(cli, "Which port")).toEqual(["mid-turn"]);
    for (const result of [mine(), theirs()]) expect(result).toMatchObject({ ok: true, timedOut: true, note: expect.stringContaining("wrote to you, so this stopped waiting") });
  });
});
