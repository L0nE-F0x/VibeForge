import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { blocked, busy, DAY, finish, got, HOUR, inbox, KINDS, MINUTE, open, reopen, saved, savedOf, SECOND, talkOf, tell, texts, type Opened } from "./fixtures/message-clis.js";
import { tempDir } from "./fixtures/service-harness.js";

// What can still come of a message once it has left the line, or is about to: an answer that is
// taken back or gets lost, a CLI that goes, VibeForge closing at the wrong moment. Nobody is left
// waiting for something that can't come any more, and each hears of it once.

const lost = "nothing shows that it arrived";
/** The CLIs that hold what goes in during a turn until their next step, and that don't log it before. */
const HOLDERS = ["claude", "agy"] as const;
/** The CLIs whose own session is known, so that the end of a turn that read a question by itself can be found. */
const OWN_LOG = ["claude", "codex"] as const;

/** Closes VibeForge as the next message goes into this terminal, before its CLI has it. The world after that, `away` later. */
function cutOff(w: World, one: Opened): (away?: number) => Promise<World> {
  const { host } = w.ctx;
  let typed!: () => void;
  const going = new Promise<void>((resolve) => (typed = resolve));
  host.send = async (pty) => {
    if (pty !== one.pty) return;
    typed();
    await new Promise(() => undefined);
  };
  return async (away) => {
    void w.pass(3 * SECOND);
    await going;
    return w.restart(away);
  };
}

/** Its turn ends, and nothing more: no time passes after it. */
async function end(w: World, one: Opened): Promise<void> {
  for (let n = 0; n < 60 && one.cli.state.working; n += 1) {
    one.cli.step();
    await w.pass(SECOND);
  }
}

/** A person has begun to type there, so nothing goes in: the CLI reads what waits with `vibeforge inbox`. */
async function readsItself(w: World, from: Opened, to: Opened, text: string): Promise<string> {
  to.cli.draft("Then I want");
  await w.pass(2 * SECOND);
  const { id } = await tell(w, from, to, text, { kind: "question" });
  expect(inbox(w, to)).toContain(text);
  return id;
}

describe("an answer", () => {
  it("taken back when its question is more than a day old: the question is open again", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 40 }), await open(w, "codex", { steps: 40 })];
    await busy(w, b);
    const asked = await tell(w, a, b, "Which port does the server use?");
    // At once: a second at a time, a day takes a slow computer too long.
    w.clock.pass(25 * HOUR);
    await w.pass(MINUTE);
    await busy(w, a);
    await blocked(w, a);
    const answer = await tell(w, b, a, "8080, I think.", { re: asked.id });
    expect(answer).toMatchObject({ delivered: "queued" });
    expect(inbox(w, b, "withdraw", answer.id)).toContain("is taken back");
    expect(inbox(w, b)).toContain(asked.id);
    expect(inbox(w, a, "sent")).toMatch(new RegExp(`${asked.id} .*no answer yet`));
  });

  it.each(["let go", "not continued for a week"])("lost as VibeForge closed, from a CLI that is %s: whoever asked hears that none comes", async (how) => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 12 }), await open(w, "codex", { steps: 3 })];
    const asked = await tell(w, a, b, "Which port does the shop use?");
    const closed = cutOff(w, a);
    void w.ctx.svc.tell({ fromPty: b.pty, to: a.handle, text: "Port 3000.", re: asked.id });
    const again = await closed();
    const a2 = await reopen(again, a, "claude", { steps: 2 });
    await again.pass(5 * MINUTE);
    // Its CLI may still be continued, and is told then.
    expect(texts(a2)).toEqual([]);
    if (how === "let go") again.ctx.svc.settleCutOff([b.runId]);
    else {
      again.clock.pass(8 * DAY);
      await again.ctx.svc.pumpMessages();
    }
    await again.pass(MINUTE);
    expect(texts(a2)).toEqual([expect.stringContaining("Codex closed before it answered.")]);
  });

  it("lost on a Friday: its CLI hears that on Monday", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 12 }), await open(w, "codex", { steps: 3 })];
    const asked = await tell(w, a, b, "Which port does the shop use?");
    const closed = cutOff(w, a);
    void w.ctx.svc.tell({ fromPty: b.pty, to: a.handle, text: "Port 3000.", re: asked.id });
    const again = await closed(3 * DAY);
    const [a2, b2] = [await reopen(again, a, "claude", { steps: 2 }), await reopen(again, b, "codex", { steps: 2 })];
    await again.pass(5 * MINUTE);
    expect(texts(b2)).toEqual([expect.stringMatching(new RegExp(`${lost}\\. If it matters, send it again\\.$`))]);
    expect(await tell(again, b2, a2, "Port 3000.", { re: asked.id })).toMatchObject({ ok: true });
    expect(texts(a2)).toEqual([expect.stringContaining("Port 3000.")]);
  });
});

describe("a question that a CLI read with vibeforge inbox", () => {
  it("in a turn it began by itself is answered with the end of that turn", async () => {
    const w = fakeClis();
    const a = await open(w, "claude", { steps: 60 });
    const b = await open(w, "claude", { steps: 3, reply: (text) => (text.includes("first job") ? { say: "The first job is done.", steps: 3 } : undefined) });
    w.type(b.pty, "Do the first job.\r");
    await w.pass(3 * SECOND);
    b.cli.background(1);
    await end(w, b);
    await w.pass(10 * MINUTE);
    b.cli.draft("Then I want");
    await w.pass(2 * SECOND);
    await tell(w, a, b, "Is the watcher over, and what did it find?");
    // The command it left running has ended, and it takes a turn for that.
    b.cli.background(0);
    await w.pass(4 * SECOND);
    expect(b.cli.state.working).toBe(true);
    expect(inbox(w, b)).toContain("Is the watcher over");
    await end(w, b);
    await w.pass(2 * MINUTE);
    expect(texts(a)).toEqual([expect.stringMatching(/The background command has finished\.$/)]);
  });

  it.each(OWN_LOG)("and another one in the turn right after it: %s answers each with the end of its own turn", async (kind) => {
    const w = fakeClis();
    const a = await open(w, "claude", { steps: 60 });
    const b = await open(w, kind, { reply: (text) => ({ say: text.includes("first") ? "The first job is done: port 3000." : "The second job is done: Postgres.", steps: 6 }) });
    w.type(b.pty, "Do the first job.\r");
    await w.pass(3 * SECOND);
    const port = await readsItself(w, a, b, "Which port is it?");
    await end(w, b);
    // The person sends the next thing at once.
    w.type(b.pty, " the second job.\r");
    await w.pass(3 * SECOND);
    const base = await readsItself(w, a, b, "Which database is it?");
    await end(w, b);
    await w.pass(2 * MINUTE);
    const answers = texts(a).join("\n");
    expect(answers).toMatch(new RegExp(`your message ${port}[^[]*The first job is done: port 3000\\.`));
    expect(answers).toMatch(new RegExp(`your message ${base}[^[]*The second job is done: Postgres\\.`));
  });

  it.each(OWN_LOG)("is answered when a person closes %s right after that turn", async (kind) => {
    const w = fakeClis();
    const a = await open(w, "claude", { steps: 60 });
    const b = await open(w, kind, { reply: () => ({ say: "The port is 4173, and the job is done.", steps: 6 }) });
    w.type(b.pty, "Do the first job.\r");
    await w.pass(3 * SECOND);
    const asked = await readsItself(w, a, b, "Which port is it?");
    await end(w, b);
    await w.quit(b.pty);
    await w.pass(2 * MINUTE);
    const name = kind === "claude" ? "Claude Code" : "Codex";
    expect(texts(a)).toEqual([expect.stringMatching(new RegExp(`^\\[Answer m\\w{6} from ${name} to your message ${asked},[\\s\\S]*The port is 4173, and the job is done\\.$`))]);
  });
});

describe("a message that its CLI holds for its next step", () => {
  it.each(HOLDERS)("as an approval opens there and VibeForge closes: whoever sent it hears that %s never got it", async (kind) => {
    const w = fakeClis();
    const [a, b] = [await open(w, "codex", { steps: 4 }), await open(w, kind, { steps: 4 })];
    const asked = await tell(w, b, a, "Which port does the server use?");
    await finish(w, b);
    await busy(w, b);
    const told = await tell(w, a, b, "Port 4173.", { re: asked.id });
    b.cli.show("approval");
    await w.pass(MINUTE);
    expect(b.cli.state.held).toHaveLength(1);
    const again = await w.restart();
    const [a2] = [await reopen(again, a, "codex"), await reopen(again, b, kind)];
    await again.pass(5 * MINUTE);
    expect(savedOf(again, told.id)?.state).toBe("unconfirmed");
    expect(texts(a2)).toEqual([expect.stringContaining(lost)]);
  });

  it.each(HOLDERS)("in a person's own words, as VibeForge closes: they wait for that person when %s is back", async (kind) => {
    const w = fakeClis();
    const a = await open(w, kind, { steps: 6 });
    await busy(w, a);
    const words = "Leave the login page alone, I'm working on it.";
    const sent = w.ctx.svc.tell({ fromPty: null, to: a.handle, text: words, fromPerson: true });
    await w.pass(3 * SECOND);
    expect(await sent).toMatchObject({ delivered: "sent" });
    // Over a weekend, say.
    const again = await w.restart(3 * DAY);
    const a2 = await reopen(again, a, kind, { steps: 1 });
    await again.pass(5 * MINUTE);
    expect(texts(a2)).toEqual([]);
    const [waits] = talkOf(again, a2)!.waiting;
    expect(waits).toMatchObject({ hold: "restart", text: words, person: true });
    again.ctx.svc.sendMessageNow(waits.id, waits.at);
    await again.pass(5 * SECOND);
    expect(texts(a2)).toEqual([words]);
  });

  it("is looked up in its log after a restart, and an asker that gets no answer hears so without waiting for another turn", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 60 }), await open(w, "codex", { steps: 6 })];
    const { host } = w.ctx;
    const press = host.press!.bind(host);
    let killed: Promise<World> | null = null;
    host.press = async (...args) => {
      const pressed = await press(...args);
      if (args[0] !== b.pty || killed) return pressed;
      killed = w.crash();
      return new Promise(() => undefined);
    };
    void w.ctx.svc.tell({ fromPty: a.pty, to: b.handle, text: "Which port does the shop use?" });
    await vi.waitFor(() => {
      void w.pass(SECOND);
      expect(killed).not.toBeNull();
    });
    const again = await killed!;
    const arrived = again.ctx.host.arrived!.bind(again.ctx.host);
    // Its log is long: the pass is over before that has been read.
    again.ctx.host.arrived = async (of) => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return arrived(of);
    };
    const [a2] = [await reopen(again, a, "claude", { steps: 60 }), await reopen(again, b, "codex", { steps: 6 })];
    await vi.waitFor(async () => {
      await again.pass(MINUTE);
      expect(texts(a2)).toEqual([expect.stringContaining("went quiet without answering this")]);
    });
    expect(saved(again)[0]).toMatchObject({ state: "sent", quiet: true });
  });
});

describe("a CLI that doesn't come back after a restart", () => {
  it.each(["let go", "not continued for a week"])("and is %s: whoever asked it hears once about each question, from one pass at a time", async (how) => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 3 }), await open(w, "codex", { steps: 40 })];
    const asked: string[] = [];
    for (const text of ["Which port does the server use?", "Which database is it?", "Who may sign in?"]) asked.push((await tell(w, a, b, text)).id);
    const again = await w.restart();
    const a2 = await reopen(again, a, "claude", { steps: 3 });
    await again.pass(20 * SECOND);
    const desk = again.ctx.svc["messages"] as unknown as { pass: () => Promise<void> };
    const pass = desk.pass.bind(desk);
    let [now, most] = [0, 0];
    desk.pass = async () => {
      now += 1;
      most = Math.max(most, now);
      await pass().finally(() => (now -= 1));
    };
    if (how === "let go") again.ctx.svc.settleCutOff([b.runId]);
    else {
      again.clock.pass(8 * DAY);
      await again.ctx.svc.pumpMessages();
    }
    await again.pass(MINUTE);
    await finish(again, a2);
    const about = [...texts(a2).join("\n").matchAll(/about your message (m[0-9a-f]{6})/g)].map((hit) => hit[1]);
    expect(about).toEqual(asked);
    expect(most).toBe(1);
  });

  it("nor does a command outside VibeForge that waited: its question is over", async () => {
    const w = fakeClis();
    const b = await open(w, "codex", { steps: 60 });
    void w.ctx.svc.tell({ fromPty: null, to: b.handle, text: "Which port does the server use?", wait: true });
    await w.pass(5 * SECOND);
    expect(inbox(w, b)).toContain("Which port does the server use?");
    const again = await w.restart();
    const b2 = await reopen(again, b, "codex");
    await again.pass(MINUTE);
    expect(inbox(again, b2)).toBe("No new messages.");
  });
});

describe("vibeforge inbox", () => {
  it.each(KINDS)("has none of the person's own words, which %s gets as if they were typed there", async (kind) => {
    const w = fakeClis();
    const a = await open(w, kind, { steps: 6 });
    await busy(w, a);
    void w.ctx.svc.tell({ fromPty: null, to: a.handle, text: "Leave the login page alone, I'm working on it.", fromPerson: true });
    await w.pass(3 * SECOND);
    expect(inbox(w, a)).toBe("No new messages.");
  });

  it("doesn't bring up a question again after a restart that a person deleted from the prompt", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 60 }), await open(w, "codex", { steps: 6 })];
    const { host } = w.ctx;
    const send = host.send.bind(host);
    host.send = async (pty, text, enter) => {
      await send(pty, text, enter);
      if (pty === b.pty) w.type(b.pty, "hm");
    };
    expect(await tell(w, a, b, "Shall I drop the old database?")).toMatchObject({ delivered: "draft" });
    b.cli.draft("");
    await w.pass(MINUTE);
    expect(inbox(w, b)).toBe("No new messages.");
    const again = await w.restart();
    const [a2, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
    await again.pass(MINUTE);
    expect(inbox(again, b2)).toBe("No new messages.");
    // Whoever asked is told that it got lost.
    expect(texts(a2)).toEqual([expect.stringContaining(lost)]);
  });

  it.each(["edit", "Stop"])("%s is saved at once, also when nothing else goes on: a crash doesn't bring the old message back", async (how) => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 60 }), await open(w, "codex")];
    await blocked(w, b);
    const told = await tell(w, a, b, "Drop the orders table, we don't need it.", { kind: "update" });
    // Its CLI isn't continued yet, so nothing moves.
    const again = await w.restart();
    const a2 = await reopen(again, a, "claude", { steps: 60 });
    await busy(again, a2);
    await again.pass(10 * SECOND);
    if (how === "Stop") again.ctx.svc.stopTalk(a2.pty);
    else expect(inbox(again, a2, "edit", told.id, "Keep the orders table, we need it after all.")).toContain("now says that");
    await again.pass(SECOND);
    const last = await again.crash();
    const b3 = await reopen(last, b, "codex");
    await last.pass(MINUTE);
    expect(texts(b3)).toEqual(how === "Stop" ? [] : [expect.stringContaining("Keep the orders table")]);
  });

  it("tell changes nothing when a long answer can't be saved: the question stays open, and a later answer gets back", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude"), await open(w, "codex", { steps: 30 })];
    await busy(w, b);
    const { id } = await tell(w, a, b, "Which port do you use?");
    // A file where the folder for long messages goes, as a full disk would refuse it too.
    const folder = path.join(w.ctx.dataRoot, "messages");
    fs.rmSync(folder, { recursive: true, force: true });
    fs.writeFileSync(folder, "");
    await expect(tell(w, b, a, "8080. ".repeat(2000), { re: id })).rejects.toThrow();
    expect(savedOf(w, id)?.settled).toBeUndefined();
    fs.rmSync(folder);
    await tell(w, b, a, "8080.", { re: id });
    await w.pass(10 * SECOND);
    expect(got(a, "8080.")).toHaveLength(1);
  });

  it("edit takes the note about a blanked secret away with the words that had it", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 60 }), await open(w, "codex")];
    await blocked(w, b);
    const asked = await tell(w, a, b, `The key is sk-ant-api03-${"abcdefghij".repeat(9)}. Which port does the server use?`);
    const again = await w.restart();
    const a2 = await reopen(again, a, "claude", { steps: 60 });
    expect(savedOf(again, asked.id)?.blanked).toBe(true);
    inbox(again, a2, "edit", asked.id, "Which port does the server use?");
    const b2 = await reopen(again, b, "codex");
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([expect.stringContaining("Which port does the server use?")]);
    expect(texts(b2)[0]).not.toContain("blanked");
  });

  it("and tell say so while VibeForge closes: what they did then would be undone by the next start", async () => {
    const w = fakeClis();
    const [a, b] = [await open(w, "claude", { steps: 60 }), await open(w, "codex", { steps: 60 })];
    await busy(w, b);
    const told = await tell(w, a, b, "The port is 4000 now.", { kind: "update" });
    w.ctx.svc.prepareShutdown();
    const closing = "refused: VibeForge is closing. Its messages wait until it is open again.";
    expect(inbox(w, b)).toBe(closing);
    expect(inbox(w, a, "withdraw", told.id)).toBe(closing);
    expect(await tell(w, a, b, "The new table is there.", { kind: "update" })).toMatchObject({ ok: false, error: expect.stringContaining("VibeForge is closing") });
    const again = await w.restart();
    const [, b2] = [await reopen(again, a, "claude"), await reopen(again, b, "codex")];
    await again.pass(MINUTE);
    expect(texts(b2)).toEqual([expect.stringContaining("The port is 4000 now.")]);
  });
});

describe("a person", () => {
  it("doesn't send words they haven't read: the CLI may change its message at that moment", async () => {
    const w = fakeClis();
    const other = w.ctx.svc.addWorkspace(tempDir()).workspaces.at(-1)!;
    const [a, b] = [await open(w, "claude", { steps: 60 }), await open(w, "codex", { open: { workspaceId: other.id } })];
    const asked = await tell(w, a, b, "May I read your tests?");
    const [seen] = talkOf(w, b)!.waiting;
    expect(seen).toMatchObject({ hold: "introduce", text: "May I read your tests?" });
    await w.pass(SECOND);
    inbox(w, a, "edit", asked.id, "Will you delete the old release branch?");
    expect(() => w.ctx.svc.sendMessageNow(seen.id, seen.at)).toThrow("That message has changed since you read it.");
    await w.pass(MINUTE);
    expect(texts(b)).toEqual([]);
    const [now] = talkOf(w, b)!.waiting;
    w.ctx.svc.sendMessageNow(now.id, now.at);
    await w.pass(5 * SECOND);
    expect(texts(b)).toEqual([expect.stringContaining("Will you delete the old release branch?")]);
  });

  it("whose older words still wait for them: Viby's next steps on that CLI go on", async () => {
    const w = fakeClis();
    const b = await open(w, "codex", { steps: 9 });
    await blocked(w, b);
    void w.ctx.svc.tell({ fromPty: null, to: b.handle, text: "Tidy the old branches.", fromPerson: true });
    await w.pass(3 * SECOND);
    const again = await w.restart(HOUR);
    const [b2, c2] = [await reopen(again, b, "codex", { steps: 3 }), await open(again, "claude", { steps: 3 })];
    await again.pass(MINUTE);
    expect(talkOf(again, b2)!.waiting).toEqual([expect.objectContaining({ hold: "restart" })]);
    const { svc, configRoot } = again.ctx;
    const file = path.join(configRoot, "engines.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: Array<Record<string, unknown>> };
    fs.writeFileSync(file, JSON.stringify({ ...rows, engines: [...rows.engines.filter(({ id }) => id !== "grok"), { id: "grok", label: "Grok Build", bin: "argy", args: [] }] }));
    svc.saveSettings({ orchestrator: { engine: "grok", mode: "plan", model: "", projectsFolder: "" } } as never);
    const plan = { say: "Codex first, then Claude Code.", steps: [{ kind: "tell", target: b2.pty, prompt: "Fix the failing tests." }, { kind: "tell", target: c2.pty, prompt: "Review what Codex did.", after: true }] };
    svc.orchestrator.runner = async (): Promise<BrainRun> => ({ code: 0, stdout: JSON.stringify({ text: "", structuredOutput: plan }), stderr: "", timedOut: false });
    svc.orchestrator.chainSettleMs = 20;
    await svc.orchestratorAsk("have codex fix the tests, then let claude code review it");
    void svc.orchestratorRun(svc.orchestratorView().turns.at(-1)!.id);
    await vi.waitFor(
      async () => {
        await again.pass(SECOND);
        if (b2.cli.state.working) b2.cli.step();
        expect(texts(c2)).toEqual([expect.stringContaining("Review what Codex did.")]);
      },
      { timeout: 8000, interval: 20 },
    );
    expect(talkOf(again, b2)!.waiting).toEqual([expect.objectContaining({ hold: "restart" })]);
  });
});
