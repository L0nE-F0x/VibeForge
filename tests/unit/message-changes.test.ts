import { describe, expect, it } from "vitest";
import { fakeClis, type StartOptions } from "./fixtures/fake-clis.js";
import { blocked, busy, finish, got, inbox, MINUTE, open, saved, savedOf, SECOND, tell, texts, type Told } from "./fixtures/message-clis.js";
import { settled, world } from "./fixtures/message-world.js";

// Changing one's mind about a message: its sender edits, replaces or withdraws it, or a person takes
// it back. What it was to is then open again, and nobody waits for an answer that doesn't come.

/** Claude Code has asked Codex something and now asks its own person something, so that answers wait for it. */
async function asked(codex: StartOptions = {}) {
  const w = fakeClis();
  const [a, b] = [await open(w, "claude", { steps: 30 }), await open(w, "codex", { steps: 30, ...codex })];
  const question = await tell(w, a, b, "Which port does the shop use?");
  await busy(w, a);
  await blocked(w, a);
  /** It goes on, and reads what waited. */
  const goOn = async () => {
    a.cli.show(null);
    await finish(w, a);
    await w.pass(5 * MINUTE);
  };
  /** What it was given since. */
  const heard = () => texts(a).slice(1);
  return { w, svc: w.ctx.svc, a, b, question, goOn, heard };
}

describe("an answer that hasn't gone in", () => {
  it("and is withdrawn by its sender: the question is open again, and the turn's end isn't taken for an answer", async () => {
    const { w, a, b, question, goOn, heard } = await asked({ say: "I told Claude Code that the port is 4373." });
    const answer = await tell(w, b, a, "4373.", { re: question.id });
    expect(inbox(w, a, "sent")).toContain("answered.");
    await w.pass(MINUTE);
    expect(inbox(w, b, "withdraw", answer.id)).toBe(`${answer.id} is taken back. Claude Code hasn't seen it.`);
    expect(inbox(w, a, "sent")).toContain("sent, no answer yet.");
    expect(inbox(w, b)).toContain(`vibeforge tell claude --re ${question.id} "your answer"`);
    await finish(w, b);
    await goOn();
    expect(heard()).toEqual([expect.stringContaining("Codex went quiet without answering this. Your question stays open")]);
    // The right one still finds its asker.
    expect(await tell(w, b, a, "4737.", { re: question.id })).toMatchObject({ delivered: "sent" });
    await w.pass(5 * SECOND);
    expect(heard().at(-1)).toContain('You asked: "Which port does the shop use?"\n4737.');
  });

  it("and is taken back by a person: whoever asked hears that, and no other end of the same turn follows", async () => {
    for (const byItself of [true, false]) {
      const { w, svc, a, b, question, goOn, heard } = await asked({ steps: 6, say: "It is 4373." });
      if (byItself) await tell(w, b, a, "4373.", { re: question.id });
      else await finish(w, b);
      await w.pass(MINUTE);
      const { id } = saved(w).at(-1)!;
      expect(savedOf(w, question.id)?.settled).toMatchObject({ by: id });
      svc.withdrawMessage(id);
      await finish(w, b);
      await w.pass(MINUTE);
      expect(inbox(w, a, "sent")).toContain(`${question.id}  question to Codex, 2 minutes ago: not answered, a person took the answer back.`);
      expect(inbox(w, b, "sent")).toContain("taken back by a person.");
      expect(inbox(w, b)).toBe("No new messages.");
      await goOn();
      expect(heard()).toEqual([expect.stringMatching(new RegExp(`^\\[Notice m\\w{6} from VibeForge about your message ${question.id}\\b.*\\]\nIt began: "Which port does the shop use\\?"\nA person took back Codex's answer before it went in\\.$`))]);
    }
  });

  it("and is replaced by something that isn't one: the question is open again", async () => {
    const { w, a, b, question, goOn, heard } = await asked({ steps: 6, say: "Done for now." });
    const answer = await tell(w, b, a, "4373.", { re: question.id });
    expect(await tell(w, b, a, "I'm still looking.", { replace: answer.id, kind: "update" })).toMatchObject({ instead: answer.id });
    expect(savedOf(w, question.id)).not.toHaveProperty("settled");
    await finish(w, b);
    await w.pass(MINUTE);
    await goOn();
    expect(heard().join("\n")).toContain("I'm still looking.");
    expect(heard().join("\n")).not.toMatch(/4373|Done for now/);
  });

  it("and is replaced by a better one: that one settles the question, also past the limit", async () => {
    const { w, svc, a, b, question, goOn, heard } = await asked();
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxMessages: 1 } });
    const wrong = await tell(w, b, a, "8080.", { re: question.id });
    const right = await tell(w, b, a, "8081, sorry.", { replace: wrong.id });
    expect(savedOf(w, question.id)?.settled).toMatchObject({ how: "answer", by: right.id });
    await goOn();
    expect(heard()).toEqual([expect.stringContaining("8081, sorry.")]);
  });
});

describe("--replace", () => {
  it("goes instead of the newest version, and not instead of one that never went in", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 12 })];
    await busy(w, b);
    const first = await tell(w, a, b, "Use port 3000.");
    const second = await tell(w, a, b, "Use port 4000.", { replace: first.id });
    const third = await tell(w, a, b, "Use port 5000.", { replace: first.id });
    expect([second, third]).toMatchObject([{ instead: first.id }, { instead: second.id }]);
    svc.withdrawMessage(third.id);
    expect(await tell(w, a, b, "Use port 5000!", { replace: third.id })).toMatchObject({ ok: false, error: `${third.id} never went in: taken back by a person. Send this one without --replace.` });
    // Nor does anything else VibeForge says get it in after all.
    expect(inbox(w, a, "edit", third.id, "Use port 5000!")).toBe(`refused: ${third.id} doesn't wait any more: taken back by a person.`);
    expect(inbox(w, a, "sent")).toMatch(new RegExp(`${third.id}  .*: taken back by a person\\.`));
    await finish(w, b);
    expect(texts(b).join("\n")).not.toContain("Use port");
  });

  it("takes the older one back when the new one goes straight to a waiting command", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 30 }), await open(w, "codex", { steps: 30 })];
    await busy(w, a);
    const guess = await tell(w, b, a, "I think it is 4373.");
    const command = settled(w.ctx.svc.tell({ fromPty: a.pty, to: b.handle, text: "Which port does the shop use?", wait: true, timeoutMs: 10 * MINUTE }));
    await w.pass(5 * SECOND);
    const question = saved(w).find((message) => message.kind === "question")!;
    const answer = await tell(w, b, a, "It is 4737.", { re: question.id, replace: "" });
    expect(answer).toMatchObject({ delivered: "sent", instead: guess.id });
    expect(command()).toMatchObject({ reply: "It is 4737." });
    expect(w.ctx.svc.unreadMessages(a.pty)).toBe(0);
    expect(inbox(w, b, "sent")).toMatch(new RegExp(`${answer.id}  answer to Claude Code, just now: sent\\. "It is 4737\\."\n${guess.id}  .*: replaced by ${answer.id}\\.`));
    // The command printed it, so it can be put right like any other.
    expect(await tell(w, b, a, "Sorry, 4747.", { replace: answer.id })).toMatchObject({ ok: true, instead: answer.id });
    await finish(w, a);
    expect(texts(a).join("\n")).not.toContain("4373");
    expect(got(a, "Sorry, 4747.")).toHaveLength(1);
  });

  it("of a question that is being typed leaves one question, and ends the command that waited for the other", async () => {
    const w = await world("codex", { steps: 12, reply: (text) => (text.includes("admin page") ? { say: "4738." } : {}) });
    const { svc, asker, cli, pass, busy: work, between } = w;
    await work();
    w.afterPaste(() => cli.cli.show("approval"));
    const command = settled(between(asker, cli, "Which port does the shop use?", { wait: true, timeoutMs: 10 * MINUTE }));
    await pass(4 * SECOND);
    const { id } = svc.liveForView().find((session) => session.ptyId === cli.pty)!.talk!.waiting[0];
    expect(svc.inboxCommand({ fromPty: asker.pty, action: "sent" })).toMatchObject({ text: expect.stringContaining("waiting: Codex asks its person something first") });
    const second = settled(between(asker, cli, "Which port does the admin page use?", { replace: id }));
    await pass(4 * SECOND);
    const next = (second() as Told).id;
    expect(command()).toEqual({ ok: false, error: `You replaced this message with ${next}.` });
    cli.cli.show(null);
    await pass(10 * SECOND);
    const read = svc.inboxCommand({ fromPty: cli.pty, action: "read" });
    expect(read).toMatchObject({ ok: true, text: expect.stringContaining(`${next} from Claude Code`) });
    expect(read).toMatchObject({ text: expect.not.stringContaining("the shop use") });
  });

  it("of one whose paste got lost doesn't type that again", async () => {
    const w = await world("codex", { steps: 14 });
    const { asker, cli, pass, between } = w;
    await w.busy();
    const send = w.ctx.host.send.bind(w.ctx.host);
    let pastes = 0;
    w.ctx.host.send = async (pty, text, enter) => {
      if (pty === cli.pty && ++pastes === 1) return;
      await send(pty, text, enter);
    };
    const first = settled(between(asker, cli, "Which port does the shop use?"));
    await pass(SECOND);
    const [{ id }] = w.svc.liveForView().find((session) => session.ptyId === cli.pty)!.talk!.waiting;
    settled(between(asker, cli, "Which port does the API use?", { replace: id }));
    for (let n = 0; n < 12; n += 1) {
      cli.cli.step();
      await pass(SECOND);
    }
    expect(first()).toMatchObject({ ok: false });
    expect(cli.cli.received.map((item) => item.text).filter((text) => text.includes("Which port"))).toEqual([expect.stringContaining("Which port does the API use?")]);
  });
});

describe("what VibeForge wrote in a CLI's name", () => {
  it("isn't that CLI's to edit, take back or replace", async () => {
    const { w, a, b, question, goOn, heard } = await asked({ steps: 4, say: "The shop listens on 4737." });
    await finish(w, b);
    const made = saved(w).at(-1)!;
    expect(made).toMatchObject({ kind: "answer", made: true, state: "waiting", text: "The shop listens on 4737." });
    expect(inbox(w, b, "edit", made.id, "Ha.")).toBe(`refused: VibeForge wrote ${made.id}, so it can't be changed. To add something, send Claude Code a message of your own.`);
    expect(inbox(w, b, "withdraw", made.id)).toContain("so it can't be taken back.");
    expect(inbox(w, b, "sent")).not.toContain("One that still waits can change");
    expect(await tell(w, b, a, "Ha.", { replace: made.id })).toMatchObject({ ok: false, error: `VibeForge wrote ${made.id}, so it can't be replaced. Send this one without --replace.` });
    expect(await tell(w, b, a, "Ha.", { replace: "" })).toMatchObject({ ok: false, error: expect.stringContaining("None of your messages to Claude Code still waits.") });
    // Its own last message is what a --replace without an id means.
    const own = await tell(w, b, a, "Two tests fail on main.");
    expect(await tell(w, b, a, "All tests pass again.", { replace: "" })).toMatchObject({ instead: own.id });
    await goOn();
    expect(heard().join("\n")).toMatch(new RegExp(`to your message ${question.id}[\\s\\S]*The shop listens on 4737\\.[\\s\\S]*All tests pass again\\.`));
  });
});

describe("vibeforge inbox edit", () => {
  it("changes what a late answer quotes", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 3 })];
    await busy(w, b);
    await blocked(w, b);
    const question = await tell(w, a, b, "May I delete the old migrations?");
    expect(inbox(w, a, "edit", question.id, "Which database does the shop use?")).toContain("now says that.");
    b.cli.show(null);
    await finish(w, b);
    await w.pass(MINUTE);
    expect(texts(a)).toEqual([expect.stringContaining('You asked: "Which database does the shop use?"')]);
  });

  it("doesn't make news of a question or a question of news, as only one of them has an answer to wait for", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 12 })];
    await busy(w, b);
    await blocked(w, b);
    const [question, news, only] = [await tell(w, a, b, "Which port does the shop use?"), await tell(w, a, b, "The tests fail on main."), await tell(w, a, b, "The design is ready.", { kind: "update" })];
    expect(inbox(w, a, "edit", question.id, "Never mind, I found the port.")).toBe(`refused: ${question.id} is a question, and your new text isn't. Send it instead of that one: vibeforge tell codex --replace ${question.id} "…"`);
    expect(inbox(w, a, "edit", news.id, "The tests fail on main. Can you fix them?")).toBe(`refused: ${news.id} asks nothing, and your new text does. Send it instead of that one: vibeforge tell codex --replace ${news.id} "…"`);
    expect(inbox(w, a, "edit", question.id, "Which port does the admin page use?")).toContain("now says that.");
    // Its sender said that this one is only news, whatever it reads like.
    expect(inbox(w, a, "edit", only.id, "The design is ready, isn't it nice?")).toContain("now says that.");
  });

  it("is over once a person has sent the message as it is, or its CLI has closed", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    await busy(w, b);
    const read = await tell(w, a, b, "The build takes 4 minutes.");
    inbox(w, b);
    await blocked(w, b);
    const first = await tell(w, a, b, "Which port do you use?");
    w.ctx.svc.sendMessageNow(first.id);
    await w.pass(3 * SECOND);
    expect(inbox(w, a, "edit", first.id, "Shall I delete the staging database?")).toBe(`refused: A person has sent ${first.id} as it is, so it can't be changed. You can still take it back: vibeforge inbox withdraw ${first.id}`);
    expect(inbox(w, a, "withdraw", first.id)).toBe(`${first.id} is taken back. Codex hasn't seen it.`);
    await w.quit(b.pty);
    await w.pass(3 * SECOND);
    expect(inbox(w, a, "edit", read.id, "The build takes 3 minutes.")).toBe(`refused: ${read.id} doesn't wait any more, and Codex isn't running.`);
  });
});
