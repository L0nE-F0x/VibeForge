import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { personAnswers, saved, unseen } from "./fixtures/message-clis.js";
import { got, hang, HOUR, idIn, idOf, KINDS, MINUTE, SECOND, settled, world, type MessageWorld, type Terminal } from "./fixtures/message-world.js";
import { started, tempDir } from "./fixtures/service-harness.js";

// What can come in between when CLIs write to each other: a person at the keyboard, a CLI that
// hangs, one that closes, two that ask each other. A message is never sent twice, never sent with
// somebody else's words, and whoever asked hears what became of the question.

/** Its last message to one that asked, without the lines around it. */
const last = ({ cli }: Terminal) => cli.received.at(-1)?.text ?? "";

describe("a CLI that hangs", () => {
  it.each(KINDS)("is given a message once, however long it takes %s to read", async (kind) => {
    for (const draws of [false, true]) {
      for (const seconds of [3, 7, 10, 30]) {
        const { pass, cli, busy, tell, afterPaste } = await world(kind, { steps: 12 });
        await busy();
        const pastes = afterPaste(() => undefined);
        const goOn = hang(cli, { draws });
        const sent = settled(tell("Which port do we use?"));
        await pass(seconds * SECOND);
        // One that stands still hasn't read the first paste: a second one would stand behind it.
        if (!draws) expect(pastes(), `pasted within ${seconds} s`).toBe(1);
        goOn();
        await pass(25 * SECOND);
        if (cli.cli.state.working) cli.cli.step();
        await pass(2 * SECOND);
        const times = cli.cli.received.map((item) => item.text).join("\n").split("Which port do we use?").length - 1;
        const how = `${draws ? "drawing" : "still"} for ${seconds} s`;
        expect(times, how).toBeLessThanOrEqual(1);
        // The box shows the paste once it goes on, and the key follows. After 20 s its sender has been told that nothing is known.
        if (!draws && seconds < 20) expect(times, how).toBe(1);
        expect(sent()).toBeDefined();
      }
    }
  });

  it.each(KINDS)("and has a person's half sentence: %s isn't sent that with the message", async (kind) => {
    const { pass, svc, cli, busy, tell } = await world(kind, { steps: 12 });
    await busy();
    const goOn = hang(cli);
    svc.onHumanInput(cli.pty, "please dont touch the");
    cli.cli.key("please dont touch the");
    await pass(3 * SECOND);
    void tell("Which port do we use?");
    await pass(SECOND);
    goOn();
    await pass(10 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    expect(got(cli, "please dont touch the")).toEqual([]);
  });
});

describe("a CLI whose screen says less than it should", () => {
  it.each(KINDS)("because %s is slow to show what a person types: nothing goes in while they are at it", async (kind) => {
    const { pass, svc, cli, busy, tell, afterPaste } = await world(kind, { steps: 12 });
    await busy();
    const pastes = afterPaste(() => undefined);
    const goOn = hang(cli, { draws: true });
    let sent: (() => unknown) | null = null;
    for (const letter of "please wait") {
      svc.onHumanInput(cli.pty, letter);
      cli.cli.key(letter);
      sent ??= settled(tell("Which port do we use?"));
      await pass(SECOND);
    }
    expect(pastes()).toBe(0);
    expect(sent!()).toMatchObject({ delivered: "queued", note: expect.stringContaining("There is unsent text in") });
    goOn();
    await pass(10 * SECOND);
    expect(pastes()).toBe(0);
  });

  it.each(KINDS)("because it stands still while %s works, by its own word: news waits, and a question goes into the turn", async (kind) => {
    const { pass, svc, cli, busy, tell, afterPaste } = await world(kind, { steps: 12 });
    await busy();
    const goOn = hang(cli);
    await pass(10 * SECOND);
    expect(svc.live.get(cli.pty)!.working).toBe(false);
    const pastes = afterPaste(goOn);
    const news = settled(tell("The build takes 4 minutes.", { kind: "update" }));
    await pass(10 * SECOND);
    expect(pastes()).toBe(0);
    expect(news()).toMatchObject({ delivered: "queued", note: expect.stringContaining("is working") });
    void tell("Which port do we use?");
    await pass(3 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    expect(got(cli, "Which port")).toEqual(["mid-turn"]);
  });

  it.each(["claude", "agy"] as const)("because a command still runs in the background, when %s goes on after an approval: news waits for the end of that turn", async (kind) => {
    const { pass, svc, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    cli.cli.background(1);
    await busy();
    cli.cli.show("approval");
    await pass(5 * SECOND);
    void tell("The build takes 4 minutes.", { kind: "update" });
    await pass(5 * SECOND);
    cli.cli.show(null);
    // At this very moment nothing on its screen has moved yet.
    await svc.pumpMessages();
    await pass(5 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    expect(got(cli, "The build")).toEqual([]);
    await finish();
    expect(got(cli, "The build")).toEqual(["idle"]);
  });
});

describe("a person's key at the very moment a message goes in", () => {
  it.each(KINDS)("sends their words from the phone: %s has the message once", async (kind) => {
    const { ctx, clock, pass, svc, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    await busy();
    const look = ctx.host.look!.bind(ctx.host);
    let first = true;
    ctx.host.look = async (pty) => {
      const seen = await look(pty);
      if (pty !== cli.pty || !first) return seen;
      first = false;
      // As companion.ts sends it: the key is told first, then the text goes in, and its Enter a moment later.
      svc.onHumanInput(pty, "\r");
      clock.pass(5);
      cli.cli.key("Use tabs please.");
      setTimeout(() => cli.cli.key("\r"), 150);
      return seen;
    };
    void tell("Which port do we use?");
    await pass(2 * SECOND);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await pass(30 * SECOND);
    await finish();
    expect(got(cli, "Use tabs please.")).toHaveLength(1);
    expect(got(cli, "Which port")).toHaveLength(1);
    expect(cli.cli.received.some(({ text }) => text.includes("tabs") && text.includes("Which port"))).toBe(false);
  });

  it("brings back what they had just taken back: that isn't sent", async () => {
    const { ctx, clock, pass, svc, type, cli, busy, tell } = await world("agy", { steps: 12 });
    await busy();
    // Antigravity holds it for the end of the turn. Escape puts it back into the box.
    type(cli.pty, "Delete the old shop folder.\r");
    await pass(4 * SECOND);
    const look = ctx.host.look!.bind(ctx.host);
    let first = true;
    ctx.host.look = async (pty) => {
      const seen = await look(pty);
      if (pty === cli.pty && first) {
        first = false;
        svc.paneInput(pty, "\x1b", "person");
        cli.cli.key("\x1b");
        clock.pass(5);
      }
      return seen;
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(20 * SECOND);
    expect(sent()).toMatchObject({ delivered: "draft" });
    expect(got(cli, "Delete the old shop folder.")).toEqual([]);
  });

  it.each(KINDS)("words that %s was slow to show, in front of the message, aren't sent with it", async (kind) => {
    const { ctx, pass, cli, busy, tell } = await world(kind, { steps: 12 });
    await busy();
    // They left the keyboard a while ago, and what they brought back shows only now.
    const send = ctx.host.send.bind(ctx.host);
    ctx.host.send = async (pty, ...rest) => {
      if (pty === cli.pty) cli.cli.key("Delete the old shop folder. ");
      await send(pty, ...rest);
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(20 * SECOND);
    expect(sent()).toMatchObject({ delivered: "draft" });
    expect(cli.cli.received).toHaveLength(1);
  });

  it.each(KINDS)("a letter before %s shows the paste: it is theirs to send, and the sender hears so", async (kind) => {
    const { ctx, pass, svc, cli, busy, tell } = await world(kind, { steps: 12 });
    await busy();
    ctx.host.send = async (pty, text) => {
      svc.onHumanInput(pty, "p");
      setTimeout(() => cli.cli.key(`\x1b[200~${text}\x1b[201~p`), 100);
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(30 * SECOND);
    expect(sent()).toMatchObject({ delivered: "draft" });
    expect(cli.cli.received).toHaveLength(1);
  });

  it.each(KINDS)("Enter on the pasted message itself: %s has it once", async (kind) => {
    const { pass, type, cli, busy, finish, tell, afterPaste } = await world(kind, { steps: 12 });
    await busy();
    const pastes = afterPaste(() => type(cli.pty, "\r"));
    void tell("Which port do we use?");
    await pass(MINUTE);
    await finish();
    expect(pastes()).toBe(1);
    expect(got(cli, "Which port")).toHaveLength(1);
  });

  it.each(KINDS)("Send to… puts words beside it: %s gets neither until the person sends them", async (kind) => {
    const { pass, svc, cli, busy, tell, afterPaste } = await world(kind, { steps: 12 });
    await busy();
    afterPaste(() => void svc.sendDraft({ fromPty: null, toPty: cli.pty, what: "notes", selection: "Line 4: this leaks the password." }));
    const sent = settled(tell("Which port do we use?"));
    await pass(20 * SECOND);
    expect(sent()).toMatchObject({ delivered: "draft" });
    expect(got(cli, "Line 4")).toEqual([]);
  });
});

describe("a person's own words through Viby", () => {
  it.each(KINDS)("said before in the same words: %s gets them again when the first paste was swallowed", async (kind) => {
    const { ctx, pass, svc, cli, finish } = await world(kind, { steps: 1 });
    const say = () => svc.tell({ fromPty: null, fromPerson: true, to: cli.handle, text: "Go on." });
    void say();
    await pass(4 * SECOND);
    await finish();
    expect(got(cli, "Go on.")).toEqual(["idle"]);
    // A prompt opens and takes the paste. The first "Go on." is still on the screen.
    const send = ctx.host.send.bind(ctx.host);
    let first = true;
    ctx.host.send = async (...args) => {
      if (first) cli.cli.show("approval");
      await send(...args);
      if (first) setTimeout(() => cli.cli.show(null), 200);
      first = false;
    };
    const sent = settled(say());
    await pass(2 * SECOND);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await pass(30 * SECOND);
    await finish();
    expect(sent()).toMatchObject({ ok: true });
    expect(got(cli, "Go on.")).toEqual(["idle", "approval", "idle"]);
  });
});

describe("the terminal host doesn't get word back", () => {
  it.each(KINDS)("about the key, which %s reads late: it isn't pressed again", async (kind) => {
    const { ctx, pass, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    await busy();
    const press = ctx.host.press!.bind(ctx.host);
    const keys: Array<() => Promise<boolean>> = [];
    ctx.host.press = async (...args) => {
      if (args[0] !== cli.pty) return press(...args);
      keys.push(() => press(...args));
      throw new Error("no answer");
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(3 * SECOND);
    expect(keys).toHaveLength(1);
    await keys[0]();
    await pass(20 * SECOND);
    await finish();
    expect(keys).toHaveLength(1);
    expect(sent()).toMatchObject({ delivered: "sent" });
    expect(got(cli, "Which port")).toEqual(["mid-turn"]);
  });

  it.each(KINDS)("about the paste: %s has the message all the same", async (kind) => {
    const { ctx, pass, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    await busy();
    const send = ctx.host.send.bind(ctx.host);
    ctx.host.send = async (...args) => {
      await send(...args);
      throw new Error("no answer");
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(20 * SECOND);
    await finish();
    expect(sent()).toMatchObject({ delivered: "sent" });
    expect(got(cli, "Which port")).toEqual(["mid-turn"]);
  });
});

describe.each(KINDS)("%s: a prompt over a pasted message", (kind) => {
  it("answered by Viby with the number and Enter: the Enter doesn't send the message a second time", async () => {
    const { ctx, pass, cli, busy, finish, tell, afterPaste } = await world(kind, { steps: 12 });
    await busy();
    const pastes = afterPaste(() => cli.cli.show("approval"));
    void tell("Which port do we use?");
    await pass(20 * SECOND);
    // The number answers it, and Enter finds the box that is back.
    cli.cli.show(null);
    await ctx.host.write!(cli.pty, "\r");
    await pass(30 * SECOND);
    await finish();
    expect(pastes()).toBe(1);
    expect(got(cli, "Which port")).toHaveLength(1);
  });

  it("and Stop on its sender: the key isn't pressed any more", async () => {
    const { pass, svc, asker, cli, busy, finish, tell, afterPaste } = await world(kind, { steps: 12 });
    await busy();
    afterPaste(() => cli.cli.show("approval"));
    void tell("Which port do we use?");
    await pass(3 * SECOND);
    svc.stopTalk(asker.pty);
    cli.cli.show(null);
    await pass(20 * SECOND);
    await finish();
    expect(got(cli, "Which port")).toEqual([]);
  });

  it("a compaction instead: no key until that is over", async () => {
    const { pass, cli, tell, afterPaste } = await world(kind);
    afterPaste(() => cli.cli.compact(true));
    void tell("Which port do we use?");
    await pass(20 * SECOND);
    expect(cli.cli.received).toEqual([]);
    cli.cli.compact(false);
    await pass(10 * SECOND);
    expect(got(cli, "Which port")).toEqual(["idle"]);
  });

  it("once a person has approved it, what goes in is meant for a CLI at work", async () => {
    const { ctx, clock, pass, type, svc, asker, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    await busy();
    cli.cli.show("approval");
    await pass(6 * SECOND);
    const look = ctx.host.look!.bind(ctx.host);
    const news = settled(tell("The tests pass now."));
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(20 * SECOND);
    expect(news()).toMatchObject({ delivered: "queued" });
    // Its screen begins to move only after a look or two. By its own word it works already.
    ctx.host.look = async (pty) => {
      clock.pass(10);
      return look(pty);
    };
    type(cli.pty, "\r");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await pass(2 * SECOND);
    cli.cli.step();
    await pass(SECOND);
    // The news comes along with the question.
    expect(got(cli, "The tests pass now.")).toEqual(["mid-turn"]);
    const { text } = cli.cli.received.find((item) => item.text.includes("Which port"))!;
    const id = text.match(/Question (m\w{6})/)![1];
    expect(text).toContain(`Answer it with its own id now, then carry on with what you were doing:\nvibeforge tell ${asker.handle} --re ${id} "your answer"`);
    await svc.tell({ fromPty: cli.pty, to: asker.handle, text: "4737.", re: id });
    await pass(SECOND);
    expect(asked()).toMatchObject({ reply: "4737." });
    await finish();
    expect(got(cli, "The tests pass now.")).toHaveLength(1);
  });
});

describe("a CLI that nobody wrote to since VibeForge started", () => {
  it("with its transcript open: nothing is typed until that is closed", async () => {
    const { pass, cli, tell } = await world("claude");
    cli.cli.show("transcript");
    await pass(5 * SECOND);
    const sent = settled(tell("Which port do we use?"));
    await pass(20 * SECOND);
    expect(sent()).toMatchObject({ delivered: "queued" });
    expect(cli.cli.received).toEqual([]);
    cli.cli.show(null);
    await pass(10 * SECOND);
    expect(got(cli, "Which port")).toEqual(["idle"]);
  });

  it("with a question that a narrow terminal cuts off: Enter isn't pressed for it", async () => {
    const { pass, cli, tell } = await world("agy", { cols: 40, rows: 12 });
    cli.cli.show("trust");
    await pass(5 * SECOND);
    const sent = settled(tell("Which port do we use?"));
    await pass(20 * SECOND);
    expect(cli.cli.state.prompt).toBe("trust");
    expect(sent()).toMatchObject({ delivered: "queued", note: expect.stringContaining("waiting for a person to answer something") });
    // The person trusts the folder, and the message goes in after that.
    cli.cli.show(null);
    await pass(30 * SECOND);
    expect(got(cli, "Which port").filter((how) => how !== "lost")).toEqual(["idle"]);
  });

  it.each(KINDS)("in a version whose box VibeForge can't read: %s gets it, and Enter only once the words are there", async (kind) => {
    const { ctx, pass, cli, tell } = await world(kind);
    // Another line around the box, as after an update.
    const look = ctx.host.look!.bind(ctx.host);
    ctx.host.look = async (pty) => {
      const seen = await look(pty);
      return seen && pty === cli.pty ? { ...seen, rows: seen.rows.map((row) => row.replace(/─/g, "═")), solid: seen.solid.map((row) => row.replace(/^[❯›>]/, "→")) } : seen;
    };
    const press = ctx.host.press!.bind(ctx.host);
    ctx.host.press = async (pty, key) => press(pty, key, [cli.cli.screen().rows[cli.cli.screen().cursor.row]]);
    const sent = settled(tell("Which port do we use?"));
    await pass(10 * SECOND);
    expect(sent()).toMatchObject({ delivered: "sent" });
    expect(got(cli, "Which port")).toEqual(["idle"]);
    expect(ctx.sent.filter((item) => item.ptyId === cli.pty).every((item) => (item as { enter?: boolean }).enter === false)).toBe(true);
  });
});

describe("one that VibeForge wrote to before", () => {
  it("isn't typed into while something VibeForge doesn't know is where its box was", async () => {
    // So narrow that its question about the folder is cut off, and says neither what it asks nor which keys it takes.
    const { pass, cli, finish, tell, afterPaste } = await world("agy", { cols: 24 });
    void tell("Which port do we use?");
    await pass(5 * SECOND);
    await finish();
    cli.cli.show("trust");
    await pass(5 * SECOND);
    const pastes = afterPaste(() => undefined);
    const sent = settled(tell("And which host?"));
    await pass(20 * SECOND);
    expect(sent()).toMatchObject({ delivered: "queued", note: expect.stringContaining("is waiting for a person to answer something") });
    expect(pastes()).toBe(0);
    cli.cli.show(null);
    await pass(5 * SECOND);
    expect(got(cli, "And which host")).toHaveLength(1);
  });

  it("isn't typed into while its transcript is open", async () => {
    const { pass, cli, finish, tell } = await world("claude");
    void tell("Which port do we use?");
    await pass(5 * SECOND);
    await finish();
    cli.cli.show("transcript");
    await pass(5 * SECOND);
    const sent = settled(tell("And which host?"));
    await pass(20 * SECOND);
    expect(sent()).toMatchObject({ delivered: "queued" });
    expect(got(cli, "And which host")).toEqual([]);
  });

  it.each(KINDS)("is seen to have a message by its log alone, as when its screen has scrolled on: %s", async (kind) => {
    const { ctx, pass, cli, busy, tell } = await world(kind, { steps: 12 });
    await busy();
    const press = ctx.host.press!.bind(ctx.host);
    ctx.host.press = async (...args) => {
      const pressed = await press(...args);
      ctx.host.look = async () => null;
      return pressed;
    };
    const sent = settled(tell("Which port do we use?"));
    await pass(2 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    expect(sent()).toMatchObject({ delivered: "sent" });
  });

  it("isn't sent the next message while nobody knows whether it has the last one", async () => {
    const { ctx, pass, cli, tell, afterPaste } = await world("claude");
    ctx.host.arrived = async () => null;
    const [look, press] = [ctx.host.look!.bind(ctx.host), ctx.host.press!.bind(ctx.host)];
    // From the key on its screen says what it said before: a box ready for more, and no message.
    const before = await look(cli.pty);
    ctx.host.press = async (...args) => {
      const pressed = await press(...args);
      ctx.host.look = async (pty) => (pty === cli.pty ? before : look(pty));
      return pressed;
    };
    const pastes = afterPaste(() => undefined);
    const first = settled(tell("Which port do we use?"));
    await pass(6 * SECOND);
    const second = settled(tell("And which host?"));
    await pass(9 * SECOND);
    expect([first(), second()]).toMatchObject([undefined, { delivered: "queued" }]);
    expect(pastes()).toBe(1);
    await pass(10 * SECOND);
    expect(first()).toMatchObject({ delivered: "unconfirmed" });
    ctx.host.look = look;
    await pass(4 * SECOND);
    cli.cli.step();
    expect(got(cli, "And which host")).toHaveLength(1);
  });
});

describe("the message limit", () => {
  it.each(KINDS.flatMap((kind) => [[kind, "idle"], [kind, "busy"]] as const))("holds for %s while it is %s", async (kind, how) => {
    const { pass, svc, cli, busy, finish, tell } = await world(kind, { steps: 12 });
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: true, maxMessages: 1 } });
    if (how === "busy") await busy();
    void tell("Is this the first question?");
    await pass(20 * SECOND);
    if (how === "busy") cli.cli.step();
    void tell("Is this the second question?");
    await pass(20 * SECOND);
    await finish();
    await pass(20 * SECOND);
    expect(got(cli, "the first question")).toHaveLength(1);
    expect(got(cli, "the second question")).toEqual([]);
  });

  it("isn't passed by naming any message with --re", async () => {
    const { pass, svc, asker, cli, between } = await world("codex", { steps: 1 });
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: true, maxMessages: 3 } });
    const ends = async () => {
      for (const one of [asker, cli]) while (one.cli.state.working) one.cli.step();
      await pass(8 * SECOND);
    };
    const results: Array<string | undefined> = [];
    let re = "m4f2a91";
    for (let n = 0; n < 5; n += 1) {
      const [from, to] = n % 2 ? [cli, asker] : [asker, cli];
      const sent = settled(between(from, to, `News number ${n}.`, { re }));
      await pass(8 * SECOND);
      const result = sent();
      results.push(result?.ok ? result.delivered : undefined);
      re = idOf(result);
      await ends();
    }
    expect(results.slice(0, 4)).toEqual(["sent", "sent", "sent", "queued"]);
  });
});

describe("whoever holds its turn open for an answer", () => {
  it("goes on waiting while a person's draft keeps the message for it out", async () => {
    const { pass, type, asker, cli: lead, add, busy, finish, between, tell } = await world("claude", { steps: 30 });
    const codex = await add("codex", { steps: 2, say: "Port 4737." });
    await busy();
    type(lead.pty, "and then also");
    await pass(3 * SECOND);
    const other = settled(tell("Shall I take the docs?"));
    await pass(3 * SECOND);
    const asked = settled(between(lead, codex, "Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(10 * SECOND);
    expect(other()).toMatchObject({ delivered: "queued", note: expect.stringContaining("unsent text") });
    expect(asked()).toBeUndefined();
    await finish(codex);
    expect(asked()).toMatchObject({ ok: true, reply: "Port 4737." });
    expect(asker.cli.received).toEqual([]);
  });

  it("is let go for a person's words, also while its question is still in line", async () => {
    const { pass, type, svc, asker, cli, busy, tell } = await world("codex", { steps: 12 });
    await busy();
    cli.cli.show("approval");
    type(asker.pty, "Build the shop.\r");
    await pass(4 * SECOND);
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: 9 * MINUTE }));
    await pass(4 * SECOND);
    void svc.tell({ fromPty: null, fromPerson: true, to: asker.handle, text: "Don't wait for Codex, use 4737." });
    await pass(6 * SECOND);
    expect(asked()).toMatchObject({ timedOut: true, note: expect.stringMatching(/^A person wrote to you, so this stopped waiting\./) });
    asker.cli.step();
    await pass(SECOND);
    expect(got(asker, "use 4737")).toEqual(["mid-turn"]);
  });

  it.each(KINDS)("isn't in the way when %s asks back and its own question can't go in yet", async (kind) => {
    const { pass, type, asker, cli, busy, between, tell } = await world(kind, { steps: 12 });
    await busy();
    type(asker.pty, "Build the API.\r");
    type(cli.pty, "half a wor");
    await pass(4 * SECOND);
    const mine = settled(tell("Which port do we use?", { wait: true, timeoutMs: 9 * MINUTE }));
    await pass(6 * SECOND);
    const theirs = settled(between(cli, asker, "Is the API ready?", { wait: true, timeoutMs: 9 * MINUTE }));
    await pass(10 * SECOND);
    // The asker's command ends, so that it comes to the question. The other one's goes on: it has nothing to read.
    expect(mine()).toMatchObject({ timedOut: true, note: expect.stringContaining("wrote to you, so this stopped waiting") });
    expect(theirs()).toBeUndefined();
    asker.cli.step();
    await pass(2 * SECOND);
    expect(got(asker, "Is the API ready?")).toHaveLength(1);
    await between(asker, cli, "It is.", { re: idIn(last(asker)) });
    await pass(SECOND);
    expect(theirs()).toMatchObject({ reply: "It is." });
  });
});

describe("a question", () => {
  it.each(KINDS)("that %s hasn't read yet isn't answered by news that was on its way", async (kind) => {
    const { pass, asker, cli, busy, finish, between, tell } = await world(kind, { steps: 6, say: "The port is 4737." });
    await busy();
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(2 * SECOND);
    const news = settled(between(cli, asker, "The tests pass now."));
    await pass(8 * SECOND);
    expect(news()).toMatchObject({ delivered: "sent", note: expect.stringMatching(/still has a question open with you \(m\w{6}\)/) });
    expect(asked()).toBeUndefined();
    await finish();
    expect(asked()).toMatchObject({ ok: true, reply: "The port is 4737.", endOfTurn: true });
  });

  it.each(KINDS)("whose turn a person stops in %s isn't answered with what came after", async (kind) => {
    const { pass, type, asker, cli, busy, finish, between, tell } = await world(kind, {
      steps: 12,
      reply: (text) => (text.includes("salary") ? { steps: 2, say: "I moved the salary list to private/." } : undefined),
    });
    await busy();
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(3 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    type(cli.pty, "\x1b");
    await pass(2 * SECOND);
    type(cli.pty, "Move the salary list out of the repo.\r");
    await pass(4 * SECOND);
    await finish();
    await pass(MINUTE);
    expect(asked()).toMatchObject({ timedOut: true, reply: null, note: expect.stringContaining("went quiet without answering this. Your question stays open") });
    expect(asker.cli.received).toEqual([]);
    // It can still be answered, and then the answer comes.
    const { text } = cli.cli.received.find((item) => item.text.includes("Which port"))!;
    void between(cli, asker, "4737.", { re: idIn(text) });
    await pass(5 * SECOND);
    expect(last(asker)).toContain('You asked: "Which port do we use?"\n4737.');
  });

  it.each(KINDS)("read by %s with others in one turn is answered with them, in one message", async (kind) => {
    const { pass, svc, asker, cli, busy, finish, tell } = await world(kind, { steps: 12, say: "The shop is built. All 212 tests pass." });
    await busy();
    const ids: string[] = [];
    for (const text of ["Which port do we use?", "Which database?", "Who writes the docs?"]) {
      const sent = settled(tell(text));
      await pass(4 * SECOND);
      ids.push(idOf(sent()));
      cli.cli.step();
      await pass(SECOND);
    }
    await finish();
    await pass(10 * SECOND);
    expect(asker.cli.received).toHaveLength(1);
    const { text } = asker.cli.received[0];
    for (const id of ids) expect(text).toContain(id);
    expect(text).toContain("is over. Its last message:\nThe shop is built. All 212 tests pass.");
    expect(svc.liveForView().find((item) => item.ptyId === asker.pty)?.talk?.messages).toBe(4);
  });

  it.each(KINDS)("that a command waits for, read by %s with an earlier one: the answer names that too", async (kind) => {
    const { pass, asker, cli, busy, finish, tell } = await world(kind, { steps: 12, say: "The shop is built." });
    await busy();
    const earlier = settled(tell("Which database?"));
    await pass(4 * SECOND);
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(4 * SECOND);
    cli.cli.step();
    await finish();
    expect(asked()).toMatchObject({ reply: "The shop is built.", endOfTurn: true, note: `That turn read your ${idOf(earlier())} too: no other answer to that comes.` });
    await pass(MINUTE);
    expect(asker.cli.received).toEqual([]);
  });

  it.each(KINDS)("isn't given up on while %s stands still for minutes and says that it works", async (kind) => {
    const { pass, busy, finish, tell, cli } = await world(kind, { steps: 12, say: "The port is 4737." });
    await busy();
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(3 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    const goOn = hang(cli);
    await pass(10 * MINUTE);
    expect(asked()).toBeUndefined();
    goOn();
    await finish();
    expect(asked()).toMatchObject({ reply: "The port is 4737." });
  });

  it.each(KINDS)("isn't answered by the choices %s has open for a person, nor given up on, when the screen is all there is to go by", async (kind) => {
    const { pass, svc, busy, tell, cli } = await world(kind, { steps: 12 });
    // An older version, which says nothing about itself.
    svc.onPtyStatus(cli.pty, null);
    Object.assign(svc, { onPtyStatus: () => undefined });
    await busy();
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(3 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    cli.cli.show("approval");
    await pass(30 * MINUTE);
    expect(asked()).toBeUndefined();
  });

  it("whose turn isn't found in any log: its asker hears that nothing was answered, not what the screen says last", async () => {
    const { ctx, pass, busy, finish, tell } = await world("claude", { steps: 3, say: "The shop is built." });
    Object.assign(ctx.host, { turnOf: async () => null, watchReply: () => new Promise(() => undefined) });
    await busy();
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(3 * SECOND);
    await finish();
    await pass(MINUTE);
    expect(asked()).toMatchObject({ timedOut: true, reply: null, note: expect.stringContaining("went quiet without answering this") });
  });

  it("put to a CLI in a shell that has gone on in another folder gets the end of its turn, from the log where it began", async () => {
    const { ctx, pass, cli, busy, finish, tell } = await world("claude", { shell: true, steps: 3, say: "The port is 4737." });
    await busy();
    const foreground = ctx.host.foreground!.bind(ctx.host);
    const elsewhere = tempDir();
    ctx.host.foreground = async (pty) => ({ ...(await foreground(pty)), ...(pty === cli.pty ? { cwd: elsewhere } : {}) });
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(3 * SECOND);
    await finish();
    expect(asked()).toMatchObject({ reply: "The port is 4737.", endOfTurn: true });
  });

  it.each(["claude", "agy"] as const)("that got a turn of its own in %s has a plain answer", async (kind) => {
    const { pass, asker, busy, finish, tell } = await world(kind, { steps: 1, reply: (text) => (text.includes("Which port") ? { steps: 1, say: "The port is 4737." } : undefined) });
    await busy();
    void tell("Which port do we use?");
    await pass(3 * SECOND);
    await finish();
    await finish();
    expect(last(asker)).toMatch(/You asked: "Which port do we use\?"\nThe port is 4737\.$/);
  });

  it("answered right before its CLI closes: the answer gets back", async () => {
    const { ctx, pass, quit, asker, cli, busy, tell } = await world("claude", { steps: 3, say: "The port is 4737." });
    // As after ten minutes: its log is looked at only every few seconds.
    ctx.host.watchReply = () => new Promise(() => undefined);
    await busy();
    void tell("Which port do we use?");
    await pass(3 * SECOND);
    while (cli.cli.state.working) cli.cli.step();
    await quit(cli.pty);
    await pass(6 * SECOND);
    expect(asker.cli.received).toHaveLength(1);
    expect(last(asker)).toContain("The port is 4737.");
  });

  it.each(["waits", "doesn't wait"])("that the person answers while it lies under an approval has that answer only (its command %s)", async (command) => {
    const w = await world("codex", { steps: 12, say: "The API uses 3000." });
    const { pass, asker, cli, busy, finish, tell, afterPaste } = w;
    await busy();
    afterPaste(() => cli.cli.show("approval"));
    const wait = command === "waits";
    const asked = settled(tell("Which port does the API use?", { wait, timeoutMs: HOUR }));
    await pass(5 * SECOND);
    await personAnswers(w, saved(w)[0].id, "4000.");
    await pass(5 * SECOND);
    cli.cli.show(null);
    await finish();
    await finish(asker);
    if (wait) expect(asked()).toMatchObject({ ok: true, reply: "4000.", by: "person" });
    expect(asker.cli.received.map((item) => item.text)).toEqual(wait ? [] : [expect.stringMatching(/ from the person to your message [\s\S]*\n4000\.$/)]);
  });

  it("that the person answers a moment after it was sent, before it goes in: the command that sent it ends", async () => {
    const w = await world("claude");
    const { svc, pass, asker, cli, finish, tell } = w;
    void tell("The build is green.");
    await pass(SECOND);
    // Something has only just gone in there, so this one waits a moment and nobody is told yet.
    const asked = settled(tell("Which port does the API use?"));
    await svc.pumpMessages();
    const { id } = saved(w).at(-1)!;
    expect(asked()).toBeUndefined();
    await personAnswers(w, id, "4000.");
    expect(asked()).toMatchObject({ ok: true, id, delivered: "queued", note: "It is answered already, and the answer comes to you as a message." });
    await finish();
    expect(got(cli, "Which port")).toEqual([]);
    expect(last(asker)).toContain('You asked: "Which port does the API use?"\n4000.');
  });

  it("that the person answers after its paste got lost isn't typed again", async () => {
    const w = await world("codex", { steps: 12 });
    const { ctx, pass, asker, cli, busy, finish, tell } = w;
    await busy();
    const send = ctx.host.send.bind(ctx.host);
    let pastes = 0;
    ctx.host.send = async (pty, text, enter) => {
      if (pty === cli.pty && ++pastes === 1) return;
      await send(pty, text, enter);
    };
    void tell("Which port does the API use?");
    await pass(SECOND);
    await personAnswers(w, saved(w)[0].id, "4000.");
    await pass(10 * SECOND);
    await finish();
    expect(pastes).toBe(1);
    expect(last(asker)).toContain('You asked: "Which port does the API use?"\n4000.');
  });

  it.each(["someone types there", "its CLI closes"])("that the person has answered stays that way, whatever becomes of it in the prompt: its asker hears no more when %s", async (then) => {
    const w = await world("codex", { steps: 12 });
    const { pass, quit, asker, cli, busy, finish, tell, afterPaste } = w;
    await busy();
    afterPaste(() => cli.cli.show("approval"));
    void tell("Which port does the API use?");
    await pass(5 * SECOND);
    await personAnswers(w, saved(w)[0].id, "4000.");
    await pass(5 * SECOND);
    if (then === "its CLI closes") await quit(cli.pty);
    else {
      cli.cli.show(null);
      w.type(cli.pty, "x");
    }
    await pass(MINUTE);
    await finish(asker);
    expect(asker.cli.received.map((item) => item.text)).toEqual([expect.stringContaining("4000.")]);
  });

  it("that the person answers proves nothing about another one in the same paste: whoever asked that hears that nothing shows it arrived", async () => {
    const w = await world("codex", { steps: 12 });
    const { pass, asker, cli, busy, between } = w;
    const other = await w.add("claude");
    await busy();
    cli.cli.show("approval");
    await pass(2 * SECOND);
    void between(asker, cli, "Which port does the shop use?");
    void between(other, cli, "Which database does the shop use?");
    await pass(3 * SECOND);
    unseen(w, cli);
    cli.cli.show(null);
    await pass(3 * SECOND);
    await personAnswers(w, saved(w)[0].id, "4000.");
    await pass(30 * SECOND);
    expect(last(other)).toContain("It was typed into Codex, but nothing shows that it arrived.");
  });

  it("whose asker has closed isn't put to anybody", async () => {
    const { pass, quit, asker, cli, busy, tell } = await world("claude", { steps: 12 });
    await busy();
    cli.cli.show("approval");
    void tell("Which port do we use?");
    await pass(3 * SECOND);
    await quit(asker.pty);
    await pass(MINUTE);
    cli.cli.show(null);
    await pass(10 * SECOND);
    cli.cli.step();
    await pass(2 * SECOND);
    expect(got(cli, "Which port")).toEqual([]);
  });

  it("isn't looked for any more once the one who asked has closed", async () => {
    const { ctx, pass, quit, asker, busy, tell } = await world("claude", { steps: 12 });
    const signals: AbortSignal[] = [];
    const watch = ctx.host.watchReply!.bind(ctx.host);
    ctx.host.watchReply = (of) => {
      signals.push(of.signal);
      return watch(of);
    };
    await busy();
    void tell("Which port do we use?");
    await pass(4 * SECOND);
    expect(signals.map((signal) => signal.aborted)).toEqual([false]);
    await quit(asker.pty);
    await pass(4 * SECOND);
    expect(signals.map((signal) => signal.aborted)).toEqual([true]);
  });

  it("nobody could confirm: a later answer reaches the one who waited", async () => {
    const { ctx, pass, asker, cli, busy, between, tell } = await world("codex", { steps: 40 });
    await busy();
    ctx.host.arrived = async () => null;
    const [look, press] = [ctx.host.look!.bind(ctx.host), ctx.host.press!.bind(ctx.host)];
    let hidden = false;
    ctx.host.look = async (pty) => (hidden && pty === cli.pty ? null : look(pty));
    ctx.host.press = async (...args) => (hidden = await press(...args));
    const asked = settled(tell("Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await pass(MINUTE);
    expect(asked()).toMatchObject({ delivered: "unconfirmed" });
    hidden = false;
    void between(cli, asker, "4737.", { re: idOf(asked()) });
    await pass(6 * SECOND);
    expect(last(asker)).toContain('You asked: "Which port do we use?"\n4737.');
  });
});

describe("a question that a person has to send", () => {
  /** The person presses Send, and it is answered in the terminal, not with a command. */
  const send = async (w: Awaited<ReturnType<typeof world>>, id: string) => {
    w.svc.sendMessageNow(id);
    await w.pass(4 * SECOND);
    await w.finish();
    await w.pass(6 * SECOND);
  };

  it.each(KINDS)("past the limit: its answer gets back from %s", async (kind) => {
    const w = await world(kind, { steps: 2, say: "The port is 4737." });
    w.svc.saveSettings({ agentTalk: { ...w.svc.getSettings().agentTalk, on: true, maxMessages: 1 } });
    void w.tell("The tests pass now.");
    await w.pass(4 * SECOND);
    await w.finish();
    const asked = settled(w.tell("Which port do we use?"));
    await w.pass(6 * SECOND);
    expect(asked()).toMatchObject({ delivered: "queued", note: expect.stringContaining("this one waits until a person lets you go on. Its answer comes to you as a message.") });
    expect(got(w.cli, "Which port")).toEqual([]);
    await send(w, idOf(asked()));
    expect(last(w.asker)).toMatch(/You asked: "Which port do we use\?"\n[\s\S]*The port is 4737\./);
  });

  it("to another workspace: its answer gets back, though its command stopped waiting", async () => {
    const w = await world("claude");
    const { workspaces } = w.svc.addWorkspace(tempDir());
    const far = await w.add("codex", { steps: 2, say: "The port is 4737.", open: { workspaceId: workspaces.at(-1)!.id } });
    w.svc.saveSettings({ agentTalk: { ...w.svc.getSettings().agentTalk, on: true, handOff: "ask" } });
    const asked = settled(w.between(w.asker, far, "Which port do we use?", { wait: true, timeoutMs: HOUR }));
    await w.pass(6 * SECOND);
    expect(asked()).toMatchObject({ delivered: "queued", timedOut: true, reply: null });
    await send({ ...w, cli: far, finish: () => w.finish(far) }, idOf(asked()));
    // No command waited any more by the time they sent it, so it isn't told that one does.
    expect(far.cli.received).toHaveLength(1);
    expect(far.cli.received[0].text).not.toContain("is waiting for your answer");
    expect(last(w.asker)).toMatch(/You asked: "Which port do we use\?"\n[\s\S]*The port is 4737\./);
  });

  it("after all, because someone typed: its asker hears that it isn't sent yet", async () => {
    const { pass, type, asker, cli, busy, tell, afterPaste } = await world("codex", { steps: 12 });
    await busy();
    cli.cli.show("approval");
    const asked = settled(tell("Which port do we use?"));
    await pass(3 * SECOND);
    expect(asked()).toMatchObject({ delivered: "queued" });
    afterPaste(() => type(cli.pty, " "));
    cli.cli.show(null);
    await pass(20 * SECOND);
    expect(last(asker)).toMatch(/^\[Notice m\w{6} from VibeForge about your message m\w{6}\]\nIt began: "Which port do we use\?"\n[\s\S]*waits there for them to send/);
  });
});

/** Time goes by until something is so, with some of the computer's own for git to run in. */
async function until({ pass }: Pick<MessageWorld, "pass">, check: () => boolean): Promise<void> {
  for (let n = 0; n < 300 && !check(); n += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    await pass(SECOND);
  }
  expect(check()).toBe(true);
}

/** A repository with one commit in it. */
function gitRepo(): string {
  const repo = tempDir();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "pipe" });
  git("init", "-q");
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-qm", "init");
  return repo;
}

describe("a review request that someone typed over", () => {
  /** Claude Code's changes go to Codex for a review, and a person's key makes that a draft. */
  const drafted = async () => {
    const repo = gitRepo();
    const w = await world("codex", { steps: 2, say: "The page is fine now." }, { place: repo });
    w.type(w.asker.pty, "Change a.txt.\r");
    await w.pass(4 * SECOND);
    fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
    await w.finish(w.asker);
    const pastes = w.afterPaste(() => w.type(w.cli.pty, " "));
    await w.svc.startReview(w.asker.pty, w.cli.pty);
    await until(w, () => pastes() > 0);
    await w.pass(6 * SECOND);
    expect(w.cli.cli.received).toEqual([]);
    const review = () => w.svc.liveForView().find((item) => item.ptyId === w.asker.pty)?.talk?.review ?? null;
    expect(review()).toMatchObject({ role: "author", phase: "reviewer" });
    return { ...w, review };
  };

  it("goes on once the person sends it", async () => {
    const { pass, type, asker, cli, finish, review } = await drafted();
    type(cli.pty, "\r");
    await pass(4 * SECOND);
    await finish();
    await pass(10 * SECOND);
    expect(last(asker)).toMatch(/^\[Review of your changes from Codex[\s\S]*The page is fine now\./);
    expect(review()).toMatchObject({ phase: "fixing" });
  });

  it("ends when they delete it, and what they do in that terminal instead isn't taken for a review", async () => {
    const { pass, type, asker, cli, finish, review } = await drafted();
    type(cli.pty, "\x7f".repeat(3000));
    await pass(3 * SECOND);
    type(cli.pty, "Look at the login page.\r");
    await pass(4 * SECOND);
    await finish();
    await pass(31 * MINUTE);
    expect(asker.cli.received).toHaveLength(1);
    expect(review()).toBeNull();
  });
});

describe("a CLI that asks something and ends its turn, because the answer comes to it", () => {
  /** The terminal of a CLI that VibeForge started by itself, once its first turn is under way. */
  const opened = async (w: MessageWorld, of: { runId?: string; taskId?: string }) => {
    const session = () => w.svc.listLive().find((item) => (of.taskId ? item.taskId === of.taskId : item.runId === of.runId));
    for (let n = 0; n < 200 && !session(); n += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    await w.pass(8 * SECOND);
    const pty = session()!.ptyId;
    return { pty, cli: w.cliOf(pty), handle: w.svc.whoIsHere(pty).you! };
  };

  it("is a routine: its run goes on, and ends with the turn that the answer began", async () => {
    const w = await world("codex", { steps: 12 });
    const { svc, clock, pass, cli: server, busy, finish, between } = w;
    await busy();
    const agent = await svc.saveAgent({ name: "Reporter", brief: "b", engine: "claude", places: [w.ctx.place], allowRoutines: true });
    const routine = svc.saveRoutine({ name: "Report", agentId: agent.id, schedule: { kind: "every", minutes: 600 }, prompt: "Write the report", timeoutMinutes: null });
    const run = started(await svc.runRoutineNow(routine.id, {}, true));
    const state = () => svc.getRun(run.runId).run;
    const reporter = await opened(w, run);
    const later = async (minutes: number) => {
      for (let n = 0; n < minutes; n += 1) {
        await pass(MINUTE);
        await svc.tick(clock.now());
      }
    };
    const asked = settled(between(reporter, server, "Which port does the server use?"));
    await pass(4 * SECOND);
    expect(asked()).toMatchObject({ delivered: "sent", note: expect.stringContaining("Its answer comes to you as a message.") });
    await finish(reporter);
    await later(20);
    expect(state().status).toBe("running");
    void between(server, reporter, "4737.", { re: idOf(asked()) });
    await pass(6 * SECOND);
    expect(last(reporter)).toContain("4737.");
    expect(state().status).toBe("running");
    await finish(reporter);
    await later(2);
    expect(state()).toMatchObject({ status: "exited", result: "finished" });
  });

  it.each(KINDS)("isn't taken for one when it was only written to: a routine on %s ends with its turn", async (kind) => {
    const w = await world(kind, { steps: 2 });
    const { svc, clock, pass, cli: other, finish, between } = w;
    const agent = await svc.saveAgent({ name: "Reporter", brief: "b", engine: kind, places: [w.ctx.place], allowRoutines: true });
    const routine = svc.saveRoutine({ name: "Report", agentId: agent.id, schedule: { kind: "every", minutes: 600 }, prompt: "Write the report", timeoutMinutes: 120 });
    const run = started(await svc.runRoutineNow(routine.id, {}, true));
    const reporter = await opened(w, run);
    // Another CLI of its kind in the folder asks it something, and gets its answer.
    const asked = settled(between(other, reporter, "Which port do we use?"));
    await pass(4 * SECOND);
    reporter.cli.step();
    await pass(2 * SECOND);
    void between(reporter, other, "4737.", { re: idOf(asked()) });
    await pass(4 * SECOND);
    await finish(reporter);
    for (let n = 0; n < 4; n += 1) {
      await pass(MINUTE);
      await svc.tick(clock.now());
    }
    expect(svc.getRun(run.runId).run).toMatchObject({ status: "exited", result: "finished" });
  });

  it("has a task: whoever handed that out hears that it isn't done yet", async () => {
    const repo = gitRepo();
    const w = await world("claude", { steps: 12 }, { place: repo });
    const { svc, pass, asker: lead, cli: server, busy, finish, between } = w;
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: true, handOff: "go" } });
    await busy();
    await svc.saveAgent({ name: "Writer", brief: "b", engine: "codex", places: [repo] });
    const handed = await svc.handTask({ fromPty: lead.pty, agent: "writer", text: "Write the docs" });
    const writer = await opened(w, { taskId: handed.ok ? handed.taskId : "" });
    const asked = settled(between(writer, server, "Which port does the server use?"));
    await pass(4 * SECOND);
    await finish(writer);
    await until(w, () => lead.cli.received.length === 1);
    expect(last(lead)).toMatch(/ended its turn on the task you handed it, "Write the docs", to wait for an answer from Claude Code\. It goes on once that comes, and you get another report then\./);
    while (lead.cli.state.working) lead.cli.step();
    void between(server, writer, "4737.", { re: idOf(asked()) });
    await pass(6 * SECOND);
    await finish(writer);
    await until(w, () => lead.cli.received.length === 2);
    expect(last(lead)).toContain('finished its turn on the task you handed it: "Write the docs"');
  });
});

describe("the CLI of a task that was handed out", () => {
  async function handedOut(more: { wait?: boolean } = {}) {
    const repo = gitRepo();
    const w = await world("claude", { steps: 12 }, { place: repo });
    const { svc, pass, asker: lead, cli: server } = w;
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: true, handOff: "go" } });
    await svc.saveAgent({ name: "Writer", brief: "b", engine: "codex", places: [repo] });
    const handed = settled(svc.handTask({ fromPty: lead.pty, agent: "writer", text: "Write the docs", ...(more.wait ? { wait: true, timeoutMs: HOUR } : {}) }));
    const session = () => svc.listLive().find((item) => item.taskId);
    await until(w, () => Boolean(session()));
    await pass(8 * SECOND);
    const pty = session()!.ptyId;
    return { ...w, lead, server, writer: { pty, cli: w.cliOf(pty), handle: svc.whoIsHere(pty).you! }, handed };
  }

  /** It asks `server` something, which is busy. The question's id. */
  async function asksServer(w: Awaited<ReturnType<typeof handedOut>>): Promise<string> {
    await w.busy();
    const asked = settled(w.between(w.writer, w.server, "Which port does the server use?"));
    await w.pass(4 * SECOND);
    expect(asked()).toMatchObject({ delivered: "sent" });
    return idOf(asked());
  }

  it("is expected to report until its report is there, also while git lists what it changed", async () => {
    const w = await handedOut();
    while (w.writer.cli.state.working) w.writer.cli.step();
    const expected = new Set<boolean>();
    for (let n = 0; n < 2000 && !w.lead.cli.received.length; n += 1) {
      expected.add(w.svc.expectsReply(w.lead.pty));
      await new Promise((resolve) => setTimeout(resolve, 2));
      if (n % 10 === 0) await w.pass(SECOND);
    }
    expect([...expected]).toEqual([true]);
    await w.pass(SECOND);
    expect(w.svc.expectsReply(w.lead.pty)).toBe(false);
  });

  it("asks another one and ends its turn: the command that waits for the task ends, and the report still comes", async () => {
    const w = await handedOut({ wait: true });
    const id = await asksServer(w);
    await w.finish(w.writer);
    await until(w, () => Boolean(w.handed()));
    expect(w.handed()).toMatchObject({ ok: true, started: true, note: expect.stringContaining("ended its turn to wait for an answer from Claude Code, and goes on once that comes.") });
    expect(w.lead.cli.received).toEqual([]);
    void w.between(w.server, w.writer, "4737.", { re: id });
    await w.pass(6 * SECOND);
    await w.finish(w.writer);
    await until(w, () => w.lead.cli.received.length === 1);
    expect(last(w.lead)).toContain('finished its turn on the task you handed it: "Write the docs"');
  });

  it("isn't said to wait for an answer from one that went quiet without giving any", async () => {
    const w = await handedOut();
    await asksServer(w);
    // A person stops the turn that has the question.
    w.server.cli.step();
    await w.pass(2 * SECOND);
    w.type(w.server.pty, "\x1b");
    await until(w, () => w.writer.cli.received.some(({ text }) => text.includes("went quiet without answering")));
    await w.finish(w.writer);
    await until(w, () => w.lead.cli.received.length > 0);
    expect(last(w.lead)).toContain('finished its turn on the task you handed it: "Write the docs"');
  });
});

describe("Antigravity CLI set to send queued messages at once, in a narrow terminal", () => {
  it("isn't promised to read a message at its next step when its screen is too narrow to say so", async () => {
    const { pass, busy, tell } = await world("agy", { steps: 20, sendNow: true, cols: 60 });
    await busy();
    const sent = settled(tell("Which port do we use?"));
    await pass(4 * SECOND);
    expect(sent()).toMatchObject({ delivered: "sent", note: "Its answer comes to you as a message." });
  });

  it.each([120, 80, 76])("is found out at %i columns", async (cols) => {
    const { pass, cli, busy, tell } = await world("agy", { steps: 20, sendNow: true, cols });
    await busy();
    for (const text of ["Which port do we use?", "And which host?"]) {
      void tell(text);
      await pass(4 * SECOND);
      cli.cli.step();
      await pass(SECOND);
    }
    expect(got(cli, "And which host?")).toEqual(["mid-turn"]);
  });
});
