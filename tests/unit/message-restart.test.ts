import { describe, expect, it, vi } from "vitest";
import type { World } from "./fixtures/fake-clis.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { blocked, busy, DAY, finish, got, HOUR, inbox, KINDS, MINUTE, open, reopen, saved, savedOf, SECOND, talkOf, tell, texts, type Opened } from "./fixtures/message-clis.js";
import { tempDir } from "./fixtures/service-harness.js";

// Messages between CLIs over a restart of VibeForge: what waited goes in once, when its CLI is
// continued, what was asked before gets its answer after, and whatever got lost on the way is
// said to whoever counts on it.

const lost = "VibeForge closed as it went into";

/** Closes VibeForge as the next message goes into this terminal, before its CLI has it. The world after that. */
function cutOff(w: World, one: Opened): () => Promise<World> {
  let killed: Promise<World> | null = null;
  const send = w.ctx.host.send.bind(w.ctx.host);
  w.ctx.host.send = async (ptyId, text, enter) => {
    if (ptyId !== one.pty) return send(ptyId, text, enter);
    killed ??= w.crash();
    await new Promise(() => undefined);
  };
  return async () => {
    for (let n = 0; n < 40 && !killed; n += 1) {
      void w.pass(SECOND);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return killed!;
  };
}

describe("a CLI typed into a shell, after a restart", () => {
  it("gets what waited for it, and its asker hears nothing of a CLI that closed", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { shell: true, steps: 9 })];
    await busy(w, b);
    await tell(w, a, b, "Which port do you use?");
    await tell(w, a, b, "I renamed the shop folder.");
    const again = await w.restart(HOUR);
    const a2 = await reopen(again, a, "claude");
    const b2 = await reopen(again, b, "codex", { shell: true });
    // The window lets go of what a pane has picked back up.
    again.ctx.svc.settleCutOff([b.runId]);
    await again.pass(MINUTE);
    expect(again.ctx.svc.store.getRun(b2.runId)?.continuedFrom).toBe(b.runId);
    expect(texts(b2)).toEqual([expect.stringContaining("I renamed the shop folder.")]);
    expect(texts(a2)).toEqual([]);
  });

  it("still asks what it had asked", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { shell: true }), await open(w, "codex", { steps: 9 })];
    await blocked(w, b);
    expect(await tell(w, a, b, "Which port do you use?")).toMatchObject({ delivered: "queued" });
    const again = await w.restart(HOUR);
    const a2 = await reopen(again, a, "claude", { shell: true });
    const b2 = await reopen(again, b, "codex", { steps: 2, say: "8080." });
    await again.pass(5 * SECOND);
    await finish(again, b2);
    await again.pass(MINUTE);
    expect(got(b2, "Which port do you use?")).toHaveLength(1);
    expect(texts(a2)).toEqual([expect.stringContaining("8080.")]);
  });

  it("that never comes up isn't waited for", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { shell: true, steps: 9 })];
    await busy(w, b);
    await tell(w, a, b, "Which port do you use?");
    const again = await w.restart(HOUR);
    const { svc } = again.ctx;
    const a2 = await reopen(again, a, "claude");
    const { ptyId } = await svc.startShell({ workspaceId: again.workspace.id, continueRun: b.runId });
    svc.settleCutOff([b.runId]);
    await again.pass(5 * SECOND);
    expect(texts(a2)).toEqual([]);
    await svc.onPtyExit(ptyId, 0, null);
    await again.pass(5 * SECOND);
    expect(texts(a2)).toEqual([expect.stringContaining("Codex closed before it answered.")]);
  });

  it("keeps what waits for it while its run takes long to record", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    await busy(w, b);
    await tell(w, a, b, "I renamed the shop folder.");
    const again = await w.restart(HOUR);
    const { svc, host } = again.ctx;
    const { ptyId } = await svc.startShell({ workspaceId: again.workspace.id });
    // The repository is so large that git takes longer than a CLI is given to come up.
    let ready: (head: null) => void = () => undefined;
    const slow = new Promise<null>((resolve) => (ready = resolve));
    host.gitHead = () => slow;
    const timers = vi.spyOn(globalThis, "setTimeout");
    await svc.reopenInShell(ptyId, b.runId);
    const giveUp = timers.mock.calls.find(([, ms]) => ms === 30_000)![0] as () => void;
    timers.mockRestore();
    const { cwd } = svc.live.get(ptyId)!;
    host.foreground = async () => ({ known: true, argv: ["codex"], cwd });
    svc.onPtyProgram(ptyId, ["codex"], cwd);
    await new Promise((resolve) => setTimeout(resolve, 50));
    giveUp();
    await again.pass(5 * SECOND);
    expect(savedOf(again, saved(again)[0].id)).toMatchObject({ state: "waiting", to: { runId: b.runId } });
    ready(null);
    await expect.poll(() => svc.live.get(ptyId)?.runId).toBeTruthy();
    await again.pass(SECOND);
    expect(saved(again)[0].to.ptyId).toBe(ptyId);
  });

  it("isn't waited for once another CLI has been started in the shell that was to continue it", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { shell: true, steps: 9 })];
    await busy(w, b);
    await tell(w, a, b, "Which port do you use?");
    const again = await w.restart(HOUR);
    const { svc } = again.ctx;
    const a2 = await reopen(again, a, "claude");
    const { ptyId } = await svc.startShell({ workspaceId: again.workspace.id, continueRun: b.runId });
    svc.settleCutOff([b.runId]);
    svc.onPtyProgram(ptyId, ["claude"], svc.live.get(ptyId)!.cwd);
    await expect.poll(() => svc.live.get(ptyId)?.runId).toBeTruthy();
    await again.pass(5 * SECOND);
    expect(texts(a2)).toEqual([expect.stringContaining("Codex closed before it answered.")]);
  });

  it("is found again when it was written to before it had a run", async () => {
    const w = fakeClis();
    const a = await open(w, "claude");
    const { pty, cli } = await w.start("codex", { shell: true, steps: 12 });
    const first = w.ctx.svc.tell({ fromPty: a.pty, to: w.ctx.svc.whoIsHere(pty).you!, text: "Use port 3000." });
    w.type(pty, "Build the whole shop.\r");
    await w.pass(6 * SECOND);
    expect(await first).toMatchObject({ delivered: "queued" });
    await expect.poll(() => w.ctx.svc.live.get(pty)?.runId).toBeTruthy();
    await w.pass(2 * SECOND);
    const written = { pty, cli, handle: "codex", runId: w.ctx.svc.live.get(pty)!.runId! };
    const again = await w.restart();
    const b = await reopen(again, written, "codex");
    await again.pass(MINUTE);
    expect(texts(b)).toEqual([expect.stringContaining("Use port 3000.")]);
  });
});

describe("a question from before a restart", () => {
  it("that goes in before its asker is back gets its answer all the same: from the end of the turn, or with --re", async () => {
    for (const re of [false, true]) {
      const w = fakeClis();
      const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 12 })];
      await blocked(w, b);
      const question = await tell(w, a, b, "Which port does the shop use?");
      const again = await w.restart();
      const b2 = await reopen(again, b, "codex", { steps: 12, say: "Port 3000." });
      await again.pass(5 * SECOND);
      expect(got(b2, "Which port")).toHaveLength(1);
      expect(savedOf(again, question.id)).not.toHaveProperty("settled");
      const a2 = await reopen(again, a, "claude");
      if (re) expect(await tell(again, b2, a2, "Port 3000.", { re: question.id })).toMatchObject({ ok: true });
      await finish(again, b2);
      await again.pass(MINUTE);
      expect(texts(a2)).toEqual([expect.stringContaining(`to your message ${question.id}`)]);
      expect(texts(a2)[0]).toContain("Port 3000.");
    }
  });

  it("whose turn was cut off by it is still open, and its asker hears that nothing came", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 12 })];
    const question = await tell(w, a, b, "Which port does the shop use?");
    const again = await w.restart();
    const a2 = await reopen(again, a, "claude");
    const b2 = await reopen(again, b, "codex", { steps: 2 });
    await again.pass(5 * MINUTE);
    expect(texts(a2)).toEqual([expect.stringContaining("Codex went quiet without answering this. Your question stays open")]);
    // What it does after that has nothing to do with it.
    await busy(again, b2);
    await finish(again, b2);
    await again.pass(5 * MINUTE);
    expect(texts(a2)).toHaveLength(1);
    expect(inbox(again, b2)).toContain(`${question.id} from Claude Code`);
    // Nor does the next restart tell it again. An answer still gets there.
    const third = await again.restart();
    const [a3, b3] = [await reopen(third, a2, "claude"), await reopen(third, b2, "codex")];
    await third.pass(5 * MINUTE);
    expect(texts(a3)).toEqual([]);
    await tell(third, b3, a3, "Port 3000.", { re: question.id });
    expect(texts(a3)).toEqual([expect.stringContaining("Port 3000.")]);
  });

  it("isn't called lost for want of a log: its CLI had it, and nothing says that it only held it", async () => {
    const w = fakeClis();
    w.ctx.host.arrived = async () => null;
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    const question = await tell(w, a, b, "Which port does the shop use?");
    expect(question).toMatchObject({ delivered: "sent" });
    const again = await w.restart();
    again.ctx.host.arrived = async () => null;
    const a2 = await reopen(again, a, "claude");
    await reopen(again, b, "codex");
    await again.pass(20 * SECOND);
    expect(savedOf(again, question.id)).toMatchObject({ state: "sent" });
    expect(texts(a2)).toEqual([]);
  });

  it("that was left in a prompt for a person is gone with that prompt, and its asker is told", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 6 })];
    const send = w.ctx.host.send.bind(w.ctx.host);
    w.ctx.host.send = async (pty, text, enter) => {
      await send(pty, text, enter);
      if (pty === b.pty) w.type(b.pty, "hm");
    };
    expect(await tell(w, a, b, "Which port does the shop use?")).toMatchObject({ delivered: "draft" });
    const again = await w.restart();
    const [a2, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([]);
    expect(texts(a2)).toEqual([expect.stringMatching(new RegExp(`${lost} Codex, .* ask again\\.$`))]);
  });
});

describe("what was sent before a restart", () => {
  it("is still listed after it, can be answered and replaced", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 2 })];
    const question = await tell(w, a, b, "Which port does the shop use?");
    await finish(w, b);
    const news = await tell(w, a, b, "The orders table has a new column, paid_at.");
    await finish(w, b);
    const again = await w.restart();
    const [a2, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
    await again.pass(MINUTE);
    expect(inbox(again, a2, "sent")).toMatch(new RegExp(`${news.id}  message to Codex, .*: sent\\.[\\s\\S]*${question.id}  question to Codex, .*: answered by the end of its turn\\.`));
    expect(await tell(again, b2, a2, "Port 3001, that is.", { re: question.id })).toMatchObject({ delivered: "sent" });
    const right = await tell(again, a2, b2, "The new column is called paid_on.", { replace: news.id });
    expect(right).toMatchObject({ ok: true, instead: news.id });
    await finish(again, b2);
    expect(got(b2, "paid_on")[0].text).toContain(`in place of ${news.id}`);
  });
});

describe.each(KINDS)("%s, written to as VibeForge was cut off", (kind) => {
  it("lost an answer: the CLI that wrote it is told, or whoever asked when VibeForge did", async () => {
    for (const byItself of [true, false]) {
      const w = fakeClis();
      const [a, b] = [await open(w, kind, { steps: 12 }), await open(w, "claude", { steps: 3 })];
      const question = await tell(w, a, b, "Which port does the shop use?");
      const after = cutOff(w, a);
      if (byItself) void w.ctx.svc.tell({ fromPty: b.pty, to: a.handle, text: "Port 3000.", re: question.id });
      else while (b.cli.state.working) b.cli.step();
      const again = await after();
      const [a2, b2] = [await reopen(again, a, kind, { steps: 2 }), await reopen(again, b, "claude")];
      await again.pass(5 * MINUTE);
      const heard = [texts(a2), texts(b2)];
      expect(byItself ? heard : heard.reverse()).toEqual([[], [expect.stringContaining("nothing shows that it arrived")]]);
      expect(byItself ? texts(b2)[0] : texts(a2)[0]).toMatch(byItself ? /If it matters, send it again\.$/ : /answer went in, and nothing shows that it arrived\. If you still need it, ask again\.$/);
    }
  });

  it("that still held a message for its next step: its log says whether it got it", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, kind, { steps: 12 }), await open(w, "claude", { steps: 12 })];
    const question = await tell(w, a, b, "Which port does the shop use?");
    await busy(w, a);
    const answer = await tell(w, b, a, "Port 3000.", { re: question.id });
    expect(answer).toMatchObject({ delivered: "sent" });
    const holds = a.cli.state.held.length > 0;
    const again = await w.restart();
    const [, b2] = [await reopen(again, a, kind), await reopen(again, b, "claude")];
    await again.pass(5 * MINUTE);
    expect(savedOf(again, answer.id)?.state).toBe(holds ? "unconfirmed" : "sent");
    expect(got(b2, lost)).toHaveLength(holds ? 1 : 0);
  });
});

describe("what a person has to let go, over a restart", () => {
  const limited = (most: number) => {
    const w = fakeClis();
    w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.getSettings().agentTalk, maxMessages: most } });
    return w;
  };
  /** Two CLIs with one message more than they may trade. */
  const held = async () => {
    const w = limited(1);
    const [a, b] = [await open(w, "claude"), await open(w, "codex")];
    await tell(w, a, b, "News number 1.");
    await finish(w, b);
    await tell(w, a, b, "News number 2.");
    await w.pass(MINUTE);
    expect(talkOf(w, b)?.waiting.map((message) => message.hold)).toEqual(["limit"]);
    const again = await w.restart();
    await reopen(again, a, "claude");
    const b2 = await reopen(again, b, "codex");
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([]);
    expect(talkOf(again, b2)).toMatchObject({ held: true, waiting: [{ hold: "limit", text: "News number 2." }] });
    return { w: again, b: b2, id: saved(again).at(-1)!.id };
  };

  it("stays held at the limit, until they send it, type there or allow more", async () => {
    for (const step of ["send", "type", "allow"] as const) {
      const { w, b, id } = await held();
      if (step === "send") w.ctx.svc.sendMessageNow(id);
      else if (step === "type") w.type(b.pty, "x\x7f");
      else w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.getSettings().agentTalk, maxMessages: 3 } });
      await w.pass(20 * SECOND);
      expect(got(b, "News number 2."), step).toHaveLength(1);
    }
  });

  it("isn't asked for again between two they have introduced", async () => {
    const w = fakeClis();
    const other = w.ctx.svc.addWorkspace(tempDir()).workspaces.at(-1)!;
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 30, open: { workspaceId: other.id } })];
    const question = await tell(w, a, b, "Which port does the API use?");
    w.ctx.svc.sendMessageNow(question.id);
    await w.pass(3 * SECOND);
    const again = await w.restart();
    const a2 = await reopen(again, a, "claude");
    const b2 = await reopen(again, b, "codex", { open: { workspaceId: other.id } });
    await tell(again, b2, a2, "Port 3000.", { re: question.id });
    expect(await tell(again, a2, b2, "Thanks, I use it now.")).toMatchObject({ delivered: "sent" });
    expect([got(a2, "Port 3000."), got(b2, "Thanks")].map((one) => one.length)).toEqual([1, 1]);
  });

  it("is, when they never sent one themselves: Settings let those two talk", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const other = svc.addWorkspace(tempDir()).workspaces.at(-1)!;
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { open: { workspaceId: other.id } })];
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, handOff: "go" } });
    expect(await tell(w, a, b, "The orders table has a new column.")).toMatchObject({ delivered: "sent" });
    await finish(w, b);
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, handOff: "ask" } });
    expect(await tell(w, a, b, "And the build script moved.")).toMatchObject({ delivered: "queued", note: expect.stringContaining("so it waits until a person sends it") });
  });

  it("are their own words: what they were about may be over, so they send them again", async () => {
    const w = fakeClis();
    const b = await open(w, "codex", { steps: 9 });
    await blocked(w, b);
    void w.ctx.svc.tell({ fromPty: null, to: b.handle, text: "Delete the old release branch and push.", fromPerson: true });
    await w.pass(3 * SECOND);
    const [{ id }] = saved(w);
    const again = await w.restart(6 * DAY);
    const b2 = await reopen(again, b, "codex");
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([]);
    expect(talkOf(again, b2)).toMatchObject({ held: true, waiting: [{ id, hold: "restart", text: "Delete the old release branch and push.", person: true }] });
    // Closed once more before it could go in: they say so again.
    await blocked(again, b2);
    again.ctx.svc.sendMessageNow(id);
    const third = await again.restart();
    const b3 = await reopen(third, b2, "codex");
    await third.pass(MINUTE);
    expect(texts(b3)).toEqual([]);
    expect(talkOf(third, b3)?.waiting).toMatchObject([{ id, hold: "restart" }]);
    third.ctx.svc.sendMessageNow(id);
    await third.pass(3 * SECOND);
    expect(texts(b3)).toEqual(["Delete the old release branch and push."]);
  });
});

describe("after a restart", () => {
  it("a message names nobody else to write back to, and says that a secret in it was blanked", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    await busy(w, b);
    await tell(w, a, b, "Set DB_PASSWORD=postgres in docker-compose.yml.");
    const again = await w.restart(HOUR);
    // Another one has the name by now.
    expect((await open(again, "claude")).handle).toBe(a.handle);
    const b2 = await reopen(again, b, "codex");
    await again.pass(MINUTE);
    expect(texts(b2)).toHaveLength(1);
    expect(texts(b2)[0]).toContain("Set DB_PASSWORD=[REDACTED] in docker-compose.yml.\n(It waited while VibeForge was closed, and a secret in it was blanked when it was saved. If you need that, ask Claude Code.)");
    expect(texts(b2)[0]).not.toContain("To write back");
  });

  it("one for a CLI that nobody continues is given up on after a week, and its asker hears so", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    await blocked(w, b);
    const asked = await tell(w, a, b, "Which port do you use?", { kind: "blocker" });
    const again = await w.restart();
    const a2 = await reopen(again, a, "claude");
    await again.pass(MINUTE);
    again.clock.pass(6 * DAY);
    await again.pass(MINUTE);
    expect(texts(a2)).toEqual([]);
    again.clock.pass(2 * DAY);
    expect(inbox(again, a2, "sent")).toContain(asked.id);
    await again.ctx.svc.pumpMessages();
    await again.pass(10 * SECOND);
    expect(texts(a2)).toEqual([expect.stringContaining("Codex closed before the message went in.")]);
  });

  it("one that has waited for more than a week goes in all the same, once its CLI is continued", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    await blocked(w, b);
    await tell(w, a, b, "Which port do you use?");
    w.clock.pass(8 * DAY);
    await w.pass(SECOND);
    const again = await w.restart();
    await again.ctx.svc.pumpMessages();
    const [a2, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([expect.stringContaining("Which port do you use?")]);
    expect(texts(a2)).not.toContainEqual(expect.stringContaining("Codex closed"));
  });

  it("the asker hears so too when it was away for that week itself", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 9 })];
    await blocked(w, b);
    const asked = await tell(w, a, b, "Which port do you use?");
    const again = await w.restart();
    again.clock.pass(8 * DAY);
    await again.ctx.svc.pumpMessages();
    const [a2, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([]);
    expect(texts(a2)).toEqual([expect.stringContaining("Codex closed before the message went in.")]);
    expect(inbox(again, a2, "sent")).toContain(`${asked.id}  question to Codex, 8 days ago: not sent`);
  });
});
