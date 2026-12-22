import { describe, expect, it } from "vitest";
import { SETTLE_MS } from "../../src/core/agent-talk.js";
import { setup } from "./fixtures/service-harness.js";

// A question one CLI asks another stays open until it is answered: with `vibeforge tell --re`, or
// by the end of the turn that read it. The CLIs here keep no log VibeForge reads and their screens
// can't be checked, so what is typed goes in the plain way.

const AT = Date.parse("2026-10-20T09:00:00Z");
const MINUTE = 60_000;

/** A clock the test moves by hand, and CLIs called argy and pasty (and pasty-2) in one workspace. */
async function clis(count: 2 | 3 = 2) {
  let at = AT;
  const ctx = setup({ now: () => new Date(at) });
  const workspace = ctx.svc.addWorkspace(ctx.place).workspaces[0];
  const start = (engineId: string) => ctx.svc.startEngine({ workspaceId: workspace.id, engineId });
  const a = await start("argy");
  const b = await start("pasty");
  const c = count === 3 ? await start("pasty") : null;
  const screens = new Map<string, string>();
  ctx.host.screen = async (ptyId) => screens.get(ptyId) ?? "";
  const pass = async (ms: number) => {
    at += ms;
    await ctx.svc.pumpMessages();
  };
  await pass(5000);
  /** It works for a while, shows `screen` and goes quiet for long enough to be read. */
  const turn = async (ptyId: string, screen: string) => {
    ctx.svc.onPtyActivity(ptyId, true);
    await pass(2000);
    screens.set(ptyId, screen);
    ctx.svc.onPtyActivity(ptyId, false);
    await pass(SETTLE_MS + 100);
    await pass(4000);
  };
  const tell = (from: { ptyId: string }, to: string, text: string, more: Partial<Parameters<typeof ctx.svc.tell>[0]> = {}) => ctx.svc.tell({ fromPty: from.ptyId, to, text, ...more });
  const to = (ptyId: string) => ctx.sent.filter((item) => item.ptyId === ptyId).map((item) => item.text);
  return { ctx, pass, turn, tell, to, screens, a, b, c: c! };
}

const idIn = (text: string) => /m[0-9a-f]{6}/.exec(text)![0];

describe("an open question", () => {
  it("is answered straight into the command that waits for it, and nothing is typed anywhere", async () => {
    const { ctx, tell, to, a, b } = await clis();
    const asked = tell(a, "pasty", "Which port?", { wait: true });
    await ctx.svc.pumpMessages();
    const id = idIn(to(b.ptyId)[0]);
    // Its reader is in the middle of something else, and answers from there.
    ctx.svc.onPtyActivity(b.ptyId, true);
    expect(await tell(b, "argy", "4737.", { re: id })).toMatchObject({ ok: true, to: "argy", delivered: "sent" });
    expect(await asked).toEqual({ ok: true, to: "pasty", id, delivered: "sent", reply: "4737." });
    await ctx.svc.pumpMessages();
    expect(to(a.ptyId)).toEqual([]);
    ctx.svc.close();
  });

  it("isn't answered by a plain tell, which may have been on its way before it was read", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    const asked = await tell(a, "pasty", "Which port?");
    const id = asked.ok ? asked.id : "";
    // Its sender hears what is still open, and how to answer that.
    expect(await tell(b, "argy", "The tests pass now.")).toMatchObject({ delivered: "sent", note: `Argy still has a question open with you (${id}). To answer it, add --re ${id}.` });
    expect(to(a.ptyId).at(-1)).toMatch(/^\[Message m\w{6} from Pasty, sent through VibeForge\]\nThe tests pass now\.\n/);
    await pass(4000);
    // The end of the turn that read it does, if nothing else has.
    await turn(b.ptyId, "The port is 4737.\n\npasty> ");
    expect(to(a.ptyId).at(-1)).toContain(`to your message ${id}, sent through VibeForge]\nYou asked: "Which port?"\n`);
    ctx.svc.close();
  });

  it("asked by a command that waits, isn't answered by how far its reader is, and the command goes on waiting", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    const asked = tell(a, "pasty", "Which port?", { wait: true });
    await ctx.svc.pumpMessages();
    expect(to(b.ptyId)[0]).toContain("just reply here when you're done");
    ctx.svc.onPtyActivity(a.ptyId, true);
    ctx.svc.onPtyActivity(b.ptyId, true);
    expect(await tell(b, "argy", "I'm on it, this takes five minutes.")).toMatchObject({
      delivered: "queued",
      note: expect.stringMatching(/^Argy is working, and your message goes in once its turn ends\. Argy still has a question open with you/),
    });
    // The end of its turn is what it was told to answer with.
    await turn(b.ptyId, "The port is 4737.\n\npasty> ");
    expect(await asked).toMatchObject({ ok: true, reply: expect.stringContaining("The port is 4737.") });
    ctx.svc.onPtyActivity(a.ptyId, false);
    await pass(4000);
    expect(to(a.ptyId)).toEqual([expect.stringContaining("I'm on it, this takes five minutes.")]);
    ctx.svc.close();
  });

  it("without a command that waits, is answered by a message that says what was asked", async () => {
    const { ctx, pass, tell, to, a, b } = await clis();
    const asked = await tell(a, "pasty", "Which port do we use?");
    expect(asked).toMatchObject({ ok: true, delivered: "sent", note: "Its answer comes to you as a message." });
    expect(to(b.ptyId)[0]).toMatch(/^\[Question m\w{6} from Argy, sent through VibeForge\]\nWhich port do we use\?\n\n\(To answer, run: vibeforge tell argy --re m\w{6} "your answer"\)$/);
    const id = asked.ok ? asked.id : "";
    await tell(b, "argy", "4737", { re: `#${id.toUpperCase()}` });
    await pass(4000);
    expect(to(a.ptyId)).toEqual([expect.stringMatching(new RegExp(`^\\[Answer m\\w{6} from Pasty to your message ${id}, sent through VibeForge\\]\\nYou asked: "Which port do we use\\?"\\n4737$`))]);
    // Settled: the end of its turn isn't sent on top of that.
    await pass(10 * MINUTE);
    expect(to(a.ptyId)).toHaveLength(1);
    ctx.svc.close();
  });

  it("gets the end of the turn that read it when nobody answers it, hours later too", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    const asked = tell(a, "pasty", "Which port do we use?", { wait: true, timeoutMs: 2 * MINUTE });
    await ctx.svc.pumpMessages();
    ctx.svc.onPtyActivity(b.ptyId, true);
    await pass(3 * MINUTE);
    expect(await asked).toMatchObject({ ok: true, timedOut: true, reply: null, note: expect.stringContaining("Your question stays open") });
    // Longer than an answer to anything but a question is waited for.
    await pass(7 * 60 * MINUTE);
    expect(ctx.svc.liveForView().find((item) => item.ptyId === b.ptyId)?.talk).toMatchObject({ with: ["Argy"] });
    await turn(b.ptyId, "The port is 4737.\n\npasty> ");
    expect(to(a.ptyId)).toEqual([expect.stringMatching(/^\[Answer m\w{6} from Pasty to your message m\w{6}, sent through VibeForge\]\nYou asked: "Which port do we use\?"\n[\s\S]*The port is 4737\./)]);
    ctx.svc.close();
  });

  it("isn't answered by a prompt that waits for a person", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    await tell(a, "pasty", "Which port do we use?");
    await turn(b.ptyId, "Do you want to proceed?\n❯ 1. Yes\n  2. No");
    await pass(MINUTE);
    expect(to(a.ptyId)).toEqual([]);
    // The person says yes; the turn goes on, and its end is the answer.
    await turn(b.ptyId, "The port is 4737.\n\npasty> ");
    expect(to(a.ptyId)).toEqual([expect.stringContaining("The port is 4737.")]);
    ctx.svc.close();
  });

  it("stays open when the one asked asks back: the command that waits ends, so that it can read that", async () => {
    const { ctx, pass, tell, to, a, b } = await clis();
    const asked = tell(a, "pasty", "Is the port free?", { wait: true });
    await ctx.svc.pumpMessages();
    // Argy's own turn is held open by its command.
    ctx.svc.onPtyActivity(a.ptyId, true);
    expect(await tell(b, "argy", "Which port do you mean?")).toMatchObject({ delivered: "queued" });
    expect(await asked).toMatchObject({ ok: true, timedOut: true, reply: null, note: "Pasty wrote to you, so this stopped waiting. Your question stays open, and its answer comes to you as a message." });
    ctx.svc.onPtyActivity(a.ptyId, false);
    await pass(4000);
    const back = idIn(to(a.ptyId)[0]);
    expect(to(a.ptyId)[0]).toMatch(/^\[Question /);
    await tell(a, "pasty", "4737", { re: back });
    await pass(4000);
    expect(to(b.ptyId).at(-1)).toContain('You asked: "Which port do you mean?"\n4737');
    await tell(b, "argy", "It is.", { re: idIn(to(b.ptyId)[0]) });
    await pass(4000);
    expect(to(a.ptyId).at(-1)).toContain('You asked: "Is the port free?"\nIt is.');
    ctx.svc.close();
  });

  it("is named to whoever hasn't answered it, with any others, and refused to one that didn't ask it", async () => {
    const { ctx, pass, tell, to, a, b, c } = await clis(3);
    const first = await tell(a, "pasty", "Which port?");
    await pass(4000);
    const second = await tell(a, "pasty", "Which host?");
    const ids = [first, second].map((answer) => (answer.ok ? answer.id : ""));
    expect(await tell(b, "argy", "4737")).toMatchObject({
      delivered: "sent",
      note: `Argy still has 2 questions open with you (${ids.join(", ")}). To answer one, add --re and its id, or --re ${ids.join(",")} for all of them.`,
    });
    await pass(4000);
    expect(await tell(b, "argy", "4737", { re: ids[0] })).toMatchObject({ note: `Argy still has a question open with you (${ids[1]}). To answer it, add --re ${ids[1]}.` });
    await pass(4000);
    expect(to(a.ptyId).at(-1)).toContain(`to your message ${ids[0]}, sent`);

    // pasty-2 asks pasty; pasty answers the wrong one of the two.
    const other = await tell(c, "pasty", "Who starts?");
    const id = other.ok ? other.id : "";
    expect(await tell(b, "argy", "You do", { re: id })).toEqual({ ok: false, error: `${id} is from Pasty. To answer it, run: vibeforge tell pasty-2 --re ${id} "your answer"` });
    ctx.svc.close();
  });

  it("tells the one who asked when no answer will come", async () => {
    const { ctx, pass, tell, to, a, b } = await clis();
    await tell(a, "pasty", "Which port do we use?");
    ctx.exit(b.ptyId);
    await pass(1000);
    await pass(4000);
    expect(to(a.ptyId)).toEqual([expect.stringMatching(/^\[Notice m\w{6} from VibeForge about your message m\w{6}\]\nIt began: "Which port do we use\?"\nPasty closed before it answered\.$/)]);
    ctx.svc.close();
  });

  it("tells the one who asked when the other closed before the question went in", async () => {
    const { ctx, pass, tell, to, a, b } = await clis();
    ctx.svc.onPtyActivity(b.ptyId, true);
    expect(await tell(a, "pasty", "Which port do we use?")).toMatchObject({ delivered: "queued", note: "Pasty is working, and your message goes in once its turn ends. Its answer comes to you as a message." });
    ctx.exit(b.ptyId);
    await pass(1000);
    await pass(4000);
    expect(to(b.ptyId)).toEqual([]);
    expect(to(a.ptyId)).toEqual([expect.stringContaining("Pasty closed before the message went in.")]);
    ctx.svc.close();
  });

  it("isn't answered into another CLI that runs in the asker's terminal by then", async () => {
    const { ctx, pass, turn, tell, to, b } = await clis();
    const workspace = ctx.svc.listWorkspaces().workspaces[0];
    const shell = await ctx.svc.startShell({ workspaceId: workspace.id });
    ctx.svc.onPtyProgram(shell.ptyId, ["argy"], ctx.place);
    await pass(6000);
    await tell(shell, "pasty", "Which port do we use?");
    ctx.svc.onPtyProgram(shell.ptyId, ["bash"], ctx.place);
    await pass(1000);
    ctx.svc.onPtyProgram(shell.ptyId, ["argy"], ctx.place);
    await pass(6000);
    await turn(b.ptyId, "The port is 4737.\n\npasty> ");
    expect(to(shell.ptyId)).toEqual([]);
    ctx.svc.close();
  });

  it("is answered past the message limit, where someone is held up by it", async () => {
    const { ctx, pass, tell, a, b } = await clis();
    ctx.svc.saveSettings({ agentTalk: { ...ctx.svc.getSettings().agentTalk, on: true, maxMessages: 1 } });
    const asked = await tell(a, "pasty", "Which port do we use?");
    await pass(4000);
    expect(await tell(b, "argy", "4737", { re: asked.ok ? asked.id : "" })).toMatchObject({ delivered: "sent" });
    expect(ctx.sent.at(-1)).toEqual({ ptyId: a.ptyId, text: expect.stringContaining("4737") });
    // Anything else past it still waits for a person.
    await pass(4000);
    expect(await tell(a, "pasty", "Thanks.")).toMatchObject({ delivered: "queued", note: expect.stringContaining("until a person lets you go on") });
    // Nor does naming that question once more get another one past it.
    expect(await tell(b, "argy", "One more thing.", { re: asked.ok ? asked.id : "" })).toMatchObject({ delivered: "queued", note: expect.stringContaining("until a person lets you go on") });
    ctx.svc.close();
  });

  it("ends with Stop, and nothing comes back", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    await tell(a, "pasty", "Which port do we use?");
    ctx.svc.stopTalk(b.ptyId);
    await turn(b.ptyId, "The port is 4737.\n\npasty> ");
    ctx.svc.onHumanInput(b.ptyId, "x\r");
    await pass(MINUTE);
    expect(to(a.ptyId)).toEqual([]);
    ctx.svc.close();
  });
});

describe("typing into a terminal", () => {
  it("doesn't take a pasted line break, or one typed with Shift, for Enter", async () => {
    const { ctx, pass, tell, a, b } = await clis();
    ctx.host.screen = async () => "pasty> first\n  second";
    // What was pasted is still there after both of these, so nothing is pasted onto it.
    for (const typed of ["\x1b[200~first\rsecond\x1b[201~", "\x1b\r"]) {
      ctx.svc.onHumanInput(b.ptyId, typed);
      await pass(MINUTE);
      expect(await tell(a, "pasty", "three")).toMatchObject({ delivered: "queued", note: "There is unsent text in Pasty's prompt. Your message goes in once that is sent or deleted." });
    }
    ctx.svc.onHumanInput(b.ptyId, "\r");
    await pass(4000);
    expect(ctx.sent).toEqual([{ ptyId: b.ptyId, text: expect.stringMatching(/\nthree\n[\s\S]*\nthree\n?$/) }]);
    ctx.svc.close();
  });
});

describe("words on a screen that only read like a prompt", () => {
  /** What its terminal shows after a message was pasted there and answered. */
  const answered = (message: string, answer: string) => `> ${message.split("\n").join("\n  ")}\n\n${answer}\n\npasty> `;

  it.each([
    ["Is this regex safe? (yes/no)", "Yes, it is."],
    ["Should the form allow empty names?", "No. The API refuses them."],
    ["What does the login page say?", "It has one line: Sign in with Google."],
  ])("the question itself, %s, doesn't keep its answer back, nor the next message", async (question, answer) => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    await tell(a, "pasty", question);
    await turn(b.ptyId, answered(to(b.ptyId)[0], answer));
    await pass(MINUTE);
    expect(to(a.ptyId)).toEqual([expect.stringContaining(answer)]);
    expect(await tell(a, "pasty", "Thanks, that is all.")).toMatchObject({ delivered: "sent" });
    ctx.svc.close();
  });

  it("nor does the command that asked it, on the screen of the one who asked", async () => {
    const { ctx, pass, tell, to, screens, a, b } = await clis();
    const asked = await tell(a, "pasty", "Is this regex safe? (yes/no)");
    const id = asked.ok ? asked.id : "";
    screens.set(a.ptyId, `$ vibeforge tell pasty "Is this regex safe? (yes/no)"\nSent to pasty (${id}).\n\nargy> `);
    await pass(4000);
    expect(await tell(b, "argy", "It is.", { re: id })).toMatchObject({ delivered: "sent" });
    expect(to(a.ptyId).at(-1)).toContain("It is.");
    ctx.svc.close();
  });

  it("an answer that ends in a question is handed over once it has stood there for a while", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    await tell(a, "pasty", "Which port do we use?");
    await turn(b.ptyId, answered(to(b.ptyId)[0], "4737. Do you want to run the tests now?"));
    expect(to(a.ptyId)).toEqual([]);
    for (let n = 0; n < 12; n += 1) await pass(10_000);
    expect(to(a.ptyId)).toEqual([expect.stringContaining("4737. Do you want to run the tests now?")]);
    ctx.svc.close();
  });

  it("a person's own answer to that is put into the prompt, for them to send", async () => {
    const { ctx, turn, b } = await clis();
    await turn(b.ptyId, "All tests pass. Do you want to run it now?\n\npasty> ");
    const said = await ctx.svc.tell({ fromPty: null, fromPerson: true, to: "pasty", text: "Yes, run it." });
    expect(said).toMatchObject({ delivered: "draft" });
    expect(ctx.sent.at(-1)).toEqual({ ptyId: b.ptyId, text: "Yes, run it.", enter: false });
    ctx.svc.close();
  });

  it("choices to pick from are one: nothing goes in there, with or without Enter", async () => {
    const { ctx, turn, tell, to, a, b } = await clis();
    await turn(b.ptyId, "Overwrite the file?\n❯ 1. Yes\n  2. No");
    expect(await tell(a, "pasty", "Which port?")).toMatchObject({ delivered: "queued", note: expect.stringContaining("waiting for a person to answer something") });
    expect(to(b.ptyId)).toEqual([]);
    ctx.svc.close();
  });
});

describe("what a person put into a prompt with Send to…", () => {
  it("isn't sent along with the next message: that waits until they sent it", async () => {
    const { ctx, pass, tell, to, a, b } = await clis();
    await ctx.svc.sendDraft({ fromPty: a.ptyId, toPty: b.ptyId, what: "selection", selection: "Delete the old migrations, I think?" });
    await pass(MINUTE);
    expect(await tell(a, "pasty", "The tests pass now.")).toMatchObject({ delivered: "queued", note: expect.stringContaining("unsent text") });
    await pass(MINUTE);
    expect(to(b.ptyId)).toHaveLength(1);
    ctx.svc.onHumanInput(b.ptyId, "\r");
    await pass(4000);
    expect(to(b.ptyId).at(-1)).toContain("The tests pass now.");
    ctx.svc.close();
  });

  it("also when it was put there in the middle of a turn, which ends without it", async () => {
    const { ctx, pass, turn, tell, to, a, b } = await clis();
    ctx.svc.onPtyActivity(b.ptyId, true);
    await ctx.svc.sendDraft({ fromPty: a.ptyId, toPty: b.ptyId, what: "selection", selection: "Delete the old migrations, I think?" });
    await turn(b.ptyId, "");
    expect(await tell(a, "pasty", "The tests pass now.")).toMatchObject({ delivered: "queued", note: expect.stringContaining("unsent text") });
    // The next turn is the one that has it.
    await pass(4000);
    await turn(b.ptyId, "");
    await pass(4000);
    expect(to(b.ptyId).at(-1)).toContain("The tests pass now.");
    ctx.svc.close();
  });
});
