import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { inboxFile } from "../../src/core/service/messages-inbox.js";
import type { TellInput } from "../../src/core/service/messages.js";
import type { InboxMessage } from "../../src/shared/inbox.js";
import type { OrchestratorTurn } from "../../src/shared/orchestrator.js";
import { fakeClis, type Cli, type CliKind, type StartOptions, type World } from "./fixtures/fake-clis.js";
import { blocked, finish, unseen } from "./fixtures/message-clis.js";
import { tempDir } from "./fixtures/service-harness.js";

// A question to Viby stays open until it has its answer: after the command that asked stops
// waiting, in a new conversation, and after VibeForge was closed. The CLIs are models of the real
// ones, and the clock is moved by hand (fixtures/fake-clis.ts).

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

interface Terminal {
  pty: string;
  cli: Cli;
  handle: string;
  runId: string;
}

const never = new AbortController().signal;

async function open(w: World, kind: CliKind, options: StartOptions = {}): Promise<Terminal> {
  const { pty, cli } = await w.start(kind, options);
  await w.pass(6 * SECOND);
  return { pty, cli, handle: w.ctx.svc.whoIsHere(pty).you!, runId: w.ctx.svc.live.get(pty)!.runId! };
}

/** Viby, planning with Claude Code, and answering with `answers` one after another. */
function viby(w: World, ...answers: Array<{ say?: string; steps?: Array<Record<string, unknown>> }>) {
  w.ctx.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "go", projectsFolder: "" } });
  const asked: string[] = [];
  const runner = vi.fn(async (argv: string[]) => {
    asked.push(argv.at(-1)!);
    const { say = "", steps = [] } = answers[Math.min(asked.length, answers.length) - 1] ?? {};
    return { code: 0, stdout: JSON.stringify({ structured_output: { say, steps } }), stderr: "", timedOut: false };
  });
  w.ctx.svc.orchestrator.runner = runner;
  const needed = vi.fn();
  w.ctx.host.asked = needed;
  return { asked, runner, needed };
}

/** `vibeforge viby ask`. Without `wait` its command goes away at once, as when its own wait runs out. */
async function ask(w: World, from: Terminal, text: string, wait = false) {
  const gone = new AbortController();
  const result = w.ctx.svc.orchestrator.crew.receive(from.pty, "ask", text, 5 * MINUTE, gone.signal);
  await vi.waitFor(() => expect(saved(w).some((message) => message.text === text)).toBe(true));
  if (wait) return { result, id: idOf(w, text) };
  gone.abort();
  await result;
  return { result, id: idOf(w, text) };
}

const saved = (w: World): InboxMessage[] => (fs.existsSync(inboxFile(w.ctx.dataRoot)) ? JSON.parse(fs.readFileSync(inboxFile(w.ctx.dataRoot), "utf8")) : []);
const idOf = (w: World, text: string) => saved(w).find((message) => message.text === text)!.id;
const turns = (w: World): OrchestratorTurn[] => w.ctx.svc.orchestratorView().turns;
const card = (w: World, id: string) => turns(w).find((turn) => turn.note?.question === id)?.note;
const crew = (w: World) => w.ctx.svc.orchestrator.crew;
/** What a CLI was given that has `text` in it, whole. */
const got = (one: Terminal, text: string) => one.cli.received.filter((item) => item.text.includes(text));

/** A CLI that Viby gave its job. */
async function linked(w: World, kind: CliKind, job = "Build the search page.", options: StartOptions = {}): Promise<Terminal> {
  const one = await open(w, kind, options);
  crew(w).connect(one.pty, job);
  return one;
}

/** Told each time the window is to read the conversation again. */
function conversationChanged(w: World) {
  const changed = vi.fn();
  w.ctx.svc.onChange((topics) => topics.includes("orchestrator") && changed());
  return changed;
}

/** So many messages may go by without a person. */
const limitOf = (w: World, maxMessages: number) => w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.getSettings().agentTalk, maxMessages } });

/** `vibeforge tell viby`. */
const tellViby = (w: World, from: Terminal, text: string, more: Partial<TellInput> = {}) => w.ctx.svc.tell({ fromPty: from.pty, to: "viby", text, ...more });

/** What `vibeforge inbox sent` prints. */
function sentBy(w: World, one: Terminal): string {
  const sent = w.ctx.svc.inboxCommand({ fromPty: one.pty, action: "sent" });
  return sent.ok ? sent.text : sent.error;
}

/** What was open there is answered, and what waited goes in. */
async function unblocked(w: World, one: Terminal): Promise<void> {
  one.cli.show(null);
  await w.pass(10 * SECOND);
}

/** Continued after a restart: the pane goes on with the run it had. */
const again = async (w: World, one: Terminal, kind: CliKind, shell = false): Promise<Terminal> => open(w, kind, { shell, open: { continueRun: one.runId } });

describe("a question to Viby", () => {
  it.each(["claude", "codex", "agy"] as const)("with nobody there still gets its answer later, in %s", async (kind) => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, kind);
    const { result, id } = await ask(w, one, "Should the list be sorted by date?");
    expect(await result).toEqual({ ok: true, id, timedOut: true, note: expect.stringContaining("stays open") });

    // It works on. Hours later the person is back, and the answer goes in at its next step.
    w.type(one.pty, "Go on with the rest.\r");
    await w.pass(7 * HOUR);
    expect(one.cli.state.working).toBe(true);
    expect(await crew(w).respond(id, "send", "By price, please.")).toBe(true);
    await w.pass(5 * SECOND);
    one.cli.step();
    await w.pass(5 * SECOND);
    const [answer] = got(one, "By price, please.");
    expect(answer.how).toBe("mid-turn");
    expect(answer.text).toMatch(/^\[Answer m\w+ from the person to your message /);
    expect(answer.text).toContain(`to your message ${id}`);
    expect(answer.text).toContain('You asked: "Should the list be sorted by date?"');
    expect(got(one, "By price, please.")).toHaveLength(1);
    expect(card(w, id)).toMatchObject({ answer: { by: "person", text: "By price, please." } });
    expect(card(w, id)?.crew?.pending).toBe(false);
  });

  it("is printed by the command that still waits, and isn't sent as well", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const { result, id } = await ask(w, one, "Which port?", true);
    expect(await crew(w).respond(id, "send", "4737")).toBe(true);
    expect(await result).toEqual({ ok: true, id, by: "person", reply: "4737" });
    await w.pass(10 * SECOND);
    expect(got(one, "4737")).toHaveLength(0);
  });

  it.each([false, true])("is still open after VibeForge was closed, and its answer goes to the CLI once that is back (typed into a shell: %s)", async (shell) => {
    let w = fakeClis();
    viby(w);
    const before = await linked(w, "claude", undefined, { shell });
    w.type(before.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    const { id } = await ask(w, before, "Which database?");

    w = await w.restart(8 * HOUR);
    viby(w);
    expect(card(w, id)).toMatchObject({ engine: "Claude Code", reply: "Which database?", crew: { id, pending: true, away: true, canDraft: false } });
    // Answered while its CLI is away: the answer waits for it.
    expect(await crew(w).respond(id, "send", "Postgres.")).toBe(true);
    expect(card(w, id)?.answer).toEqual({ by: "person", text: "Postgres." });
    const one = await again(w, before, "claude", shell);
    await w.pass(10 * SECOND);
    expect(got(one, "Postgres.")).toHaveLength(1);
    expect(got(one, "Postgres.")[0].text).toContain('You asked: "Which database?"');
  });

  it("isn't taken, answered or closed while VibeForge closes: the next start would know nothing of it", async () => {
    let w = fakeClis();
    const { runner } = viby(w, { steps: [] });
    const before = await linked(w, "claude");
    const { id } = await ask(w, before, "Which database?");
    w.ctx.svc.prepareShutdown();
    const calls = runner.mock.calls.length;
    expect(await crew(w).receive(before.pty, "ask", "Which port?", MINUTE, never)).toEqual({ ok: false, error: "VibeForge is closing. Its messages wait until it is open again." });
    expect(await crew(w).respond(id, "send", "Postgres.")).toBe(false);
    expect(await crew(w).respond(id, "dismiss")).toBe(false);
    expect(card(w, id)).toMatchObject({ crew: { pending: true } });
    expect(card(w, id)?.answer).toBeUndefined();
    expect(runner).toHaveBeenCalledTimes(calls);

    w = await w.restart(HOUR);
    viby(w);
    const one = await again(w, before, "claude");
    expect(card(w, id)).toMatchObject({ reply: "Which database?", crew: { pending: true, away: false } });
    expect(await crew(w).respond(id, "send", "Postgres.")).toBe(true);
    await w.pass(10 * SECOND);
    expect(got(one, "Postgres.")).toHaveLength(1);
  });

  it("can be answered in the continued CLI's place as before the restart, and it can ask again", async () => {
    let w = fakeClis();
    viby(w);
    const before = await linked(w, "codex");
    w.type(before.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    const { id } = await ask(w, before, "Which database?");
    w = await w.crash(HOUR);
    viby(w);
    const one = await again(w, before, "codex");
    expect(card(w, id)?.crew).toMatchObject({ pending: true, away: false });
    // The same words again wait on the same question.
    const second = await ask(w, one, "Which database?", true);
    expect(second.id).toBe(id);
    expect(turns(w).filter((turn) => turn.note?.kind === "question")).toHaveLength(1);
    await crew(w).respond(id, "send", "SQLite.");
    expect(await second.result).toMatchObject({ ok: true, reply: "SQLite." });
  });

  it("isn't the last one its CLI may ask: answered while that was away, it can write to Viby again", async () => {
    let w = fakeClis();
    viby(w);
    const [before, other] = [await linked(w, "claude"), await open(w, "codex")];
    for (const one of [before, other]) w.type(one.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    const { id } = await ask(w, before, "Which database?");
    w = await w.restart(8 * HOUR);
    viby(w);
    expect(await crew(w).respond(id, "send", "Postgres.")).toBe(true);
    const one = await again(w, before, "claude");
    const second = await ask(w, one, "And which version of it?");
    expect(await crew(w).respond(second.id, "send", "18.")).toBe(true);
    expect(await crew(w).receive(one.pty, "status", "The schema is done.", 0, never)).toMatchObject({ ok: true });
    // One that Viby had nothing to do with still can't.
    const stranger = await again(w, other, "codex");
    expect(await crew(w).receive(stranger.pty, "ask", "Which host?", MINUTE, never)).toMatchObject({ ok: false, error: expect.stringContaining("Viby takes messages only from CLIs it started") });
  });

  it("closes when nobody continues its CLI for a week", async () => {
    let w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which database?");
    w = await w.restart(6 * 24 * HOUR);
    await w.ctx.svc.pumpMessages();
    expect(card(w, id)).toMatchObject({ engine: "Claude Code", workspace: w.workspace.name, crew: { pending: true, away: true } });
    // The week begins when VibeForge is open again without it: a holiday doesn't count.
    w.clock.pass(6 * 24 * HOUR);
    await w.ctx.svc.pumpMessages();
    expect(card(w, id)?.crew).toMatchObject({ pending: true, away: true });
    w.clock.pass(2 * 24 * HOUR);
    await w.ctx.svc.pumpMessages();
    expect(saved(w).find((message) => message.id === id)?.settled).toMatchObject({ how: "closed" });
    expect(card(w, id)?.crew).toBeUndefined();
  });

  it("shows in the window at once when its CLI is back, and when that takes it back", async () => {
    let w = fakeClis();
    viby(w);
    const before = await linked(w, "claude");
    w.type(before.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    const { id } = await ask(w, before, "Which database?");
    w = await w.restart(8 * HOUR);
    viby(w, { say: "Postgres, as in the other shop." });
    const changed = conversationChanged(w);
    const one = await again(w, before, "claude");
    expect(changed).toHaveBeenCalled();
    // Before it writes anything: Viby may answer it again, and its card keeps the switch for that.
    expect(card(w, id)?.crew).toMatchObject({ pending: true, away: false, canDraft: true });
    expect(await crew(w).respond(id, "auto")).toBe(true);
    await vi.waitFor(() => expect(card(w, id)?.answer).toEqual({ by: "viby", text: "Postgres, as in the other shop." }));
    const { crew: after } = card(w, id)!;
    expect(after).toMatchObject({ pending: false, auto: true });
    expect(await crew(w).respond(after!.id, "pause")).toBe(true);

    const second = await ask(w, one, "Which port?");
    changed.mockClear();
    expect(w.ctx.svc.inboxCommand({ fromPty: one.pty, action: "withdraw", id: second.id })).toMatchObject({ ok: true });
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
  });

  it("closes when the person lets its CLI go after a restart", async () => {
    let w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which database?");
    w = await w.restart(HOUR);
    expect(card(w, id)?.crew).toMatchObject({ pending: true, away: true });
    const changed = conversationChanged(w);
    w.ctx.svc.settleCutOff([one.runId]);
    await vi.waitFor(() => expect(changed).toHaveBeenCalled());
    expect(card(w, id)?.crew).toBeUndefined();
  });

  it("moves along to a new conversation and back, and is in one of them only", async () => {
    const w = fakeClis();
    viby(w, { say: "Hello." });
    const one = await linked(w, "claude");
    await w.ctx.svc.orchestratorAsk("Hello Viby");
    const first = w.ctx.svc.orchestratorView().activeThreadId!;
    const { id } = await ask(w, one, "Which port?");
    const other = await ask(w, one, "Which host?");
    await crew(w).respond(other.id, "send", "localhost");
    expect(turns(w).filter((turn) => turn.note?.question)).toHaveLength(2);

    w.ctx.svc.orchestratorClear();
    expect(turns(w).map((turn) => turn.note?.question)).toEqual([id]);
    expect(card(w, id)?.crew).toMatchObject({ pending: true });
    const thread = (name: string) => JSON.parse(fs.readFileSync(path.join(w.ctx.dataRoot, "orchestrator", "threads", `${name}.json`), "utf8")) as { turns: OrchestratorTurn[] };
    // The answered one stays where it was asked.
    expect(thread(first).turns.flatMap((turn) => turn.note?.question ?? [])).toEqual([other.id]);
    // A conversation of nothing but an open question isn't one yet.
    const empty = w.ctx.svc.orchestratorView().activeThreadId!;
    w.ctx.svc.orchestratorSelectThread(first);
    expect(fs.existsSync(path.join(w.ctx.dataRoot, "orchestrator", "threads", `${empty}.json`))).toBe(false);
    expect(turns(w).flatMap((turn) => turn.note?.question ?? [])).toEqual([other.id, id]);
    expect(await crew(w).respond(id, "send", "4737")).toBe(true);
    expect(card(w, id)?.answer?.text).toBe("4737");
  });

  it("can be taken back by the CLI, and closed by the person, which it hears of", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port?");
    expect(w.ctx.svc.inboxCommand({ fromPty: one.pty, action: "withdraw", id })).toMatchObject({ ok: true, text: expect.stringContaining(id) });
    expect(card(w, id)?.crew?.pending).toBe(false);
    expect(await crew(w).respond(id, "send", "Too late")).toBe(false);

    const second = await ask(w, one, "Which host?");
    expect(await crew(w).respond(second.id, "dismiss")).toBe(true);
    await w.pass(10 * SECOND);
    expect(got(one, "The person closed it without an answer.")).toHaveLength(1);
  });

  it("lets go of the CLI's turn when somebody else needs that CLI", async () => {
    const w = fakeClis();
    viby(w);
    const [one, other] = [await linked(w, "codex"), await open(w, "claude")];
    w.type(one.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    const { result, id } = await ask(w, one, "Which database?", true);
    const sent = w.ctx.svc.tell({ fromPty: other.pty, to: one.handle, text: "Which port does your server use?" });
    await w.pass(3 * SECOND);
    expect(await result).toMatchObject({ ok: true, id, timedOut: true, note: expect.stringMatching(/^Claude Code wrote to you/) });
    one.cli.step();
    await w.pass(3 * SECOND);
    expect(await sent).toMatchObject({ ok: true, delivered: "sent" });
    expect(card(w, id)?.crew?.pending).toBe(true);
  });

  it("is limited to three of one CLI's at a time", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const ids = [];
    for (const text of ["One?", "Two?", "Three?"]) ids.push((await ask(w, one, text)).id);
    expect(await crew(w).receive(one.pty, "ask", "Four?", 5000, never)).toEqual({ ok: false, error: expect.stringContaining(`vibeforge inbox withdraw ${ids[0]}`) });
    await crew(w).respond(ids[1], "send", "Yes");
    expect((await ask(w, one, "Four?")).id).not.toBe(ids[1]);
  });

  it("can be asked after restarts by a CLI that Viby gave its job, though it hadn't asked anything yet", async () => {
    let w = fakeClis();
    let one = await linked(w, "claude");
    w.type(one.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    for (let restarts = 0; restarts < 2; restarts += 1) {
      w = await w.restart(8 * HOUR);
      one = await again(w, one, "claude");
    }
    const asked = await tellViby(w, one, "Which database?");
    expect(asked).toMatchObject({ ok: true, delivered: "sent" });
    expect(card(w, idOf(w, "Which database?"))?.crew).toMatchObject({ pending: true, away: false });
  });

  it("can't be asked after a restart by a CLI whose conversation the person stopped", async () => {
    let w = fakeClis();
    const before = await linked(w, "claude");
    w.type(before.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    w.ctx.svc.stopTalk(before.pty);
    w = await w.restart(8 * HOUR);
    const one = await again(w, before, "claude");
    expect(await tellViby(w, one, "Which database?")).toMatchObject({ ok: false, error: expect.stringContaining("Viby takes messages only from CLIs it started, wrote to") });
  });

  it("can be asked by a CLI that the person's words through Viby reach only after a restart", async () => {
    let w = fakeClis();
    const before = await open(w, "claude", { steps: 9 });
    w.type(before.pty, "Build the search page.\r");
    await blocked(w, before);
    void w.ctx.svc.tell({ fromPty: null, fromPerson: true, to: before.handle, text: "Use the new design." });
    await w.pass(3 * SECOND);
    const { id } = saved(w)[0];
    w = await w.restart(8 * HOUR);
    const one = await again(w, before, "claude");
    expect(await tellViby(w, one, "Which design is that?")).toMatchObject({ ok: false });
    w.ctx.svc.sendMessageNow(id);
    await w.pass(10 * SECOND);
    expect(got(one, "Use the new design.")).toHaveLength(1);
    expect(await tellViby(w, one, "Which design is that?")).toMatchObject({ ok: true });
  });

  it("can be asked also where VibeForge can't note, or read, which CLIs Viby has to do with", async () => {
    let w = fakeClis();
    const file = path.join(w.ctx.dataRoot, "orchestrator", "linked.json");
    fs.mkdirSync(file, { recursive: true });
    const one = await linked(w, "claude");
    expect(await tellViby(w, one, "Which port?")).toMatchObject({ ok: true });
    w = await w.restart(HOUR);
    const other = await linked(w, "codex");
    expect(await tellViby(w, other, "Which host?")).toMatchObject({ ok: true });
    expect(fs.statSync(file).isDirectory()).toBe(true);
  });

  it("is remembered for a day from its answer, however long it was open: its CLI hears when that is taken back", async () => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which database?");
    w.clock.pass(25 * HOUR);
    await blocked(w, one);
    expect(await crew(w).respond(id, "send", "Postgres.")).toBe(true);
    expect(sentBy(w, one)).toContain(`${id}  question to Viby, 25 hours ago: answered.`);
    w.ctx.svc.withdrawMessage(idOf(w, "Postgres."));
    await unblocked(w, one);
    expect(got(one, "A person took back their answer before it went in.")).toHaveLength(1);
    expect(got(one, "Postgres.")).toEqual([]);
  });

  it("stays open while its CLI, typed into a shell, goes on in another folder, and that can still ask", async () => {
    const w = fakeClis();
    const one = await linked(w, "claude", undefined, { shell: true });
    const { id } = await ask(w, one, "Which port?");
    const elsewhere = tempDir();
    w.ctx.host.foreground = async () => ({ known: true, argv: ["claude"], cwd: elsewhere });
    expect(await crew(w).respond(id, "send", "Use 4737.")).toBe(true);
    await w.pass(10 * SECOND);
    expect(got(one, "Use 4737.")).toHaveLength(1);
    expect(await tellViby(w, one, "And which host?")).toMatchObject({ ok: true });
  });

  it.each(["Agents together", "the control socket"])("closes when a person turns %s off, and every CLI that asked hears so once", async (what) => {
    const w = fakeClis();
    const [one, other] = [await linked(w, "claude"), await linked(w, "codex")];
    const { id } = await ask(w, one, "Which port?");
    const { result } = await ask(w, other, "Which host?", true);
    w.ctx.svc.saveSettings(what === "Agents together" ? { agentTalk: { ...w.ctx.svc.getSettings().agentTalk, on: false } } : { security: { controlSocketPolicy: "off" } });
    await w.pass(10 * SECOND);
    const why = "Messages to Viby were turned off, so nobody will answer this.";
    expect(got(one, `about your message ${id}`).map((item) => item.text)).toEqual([expect.stringContaining(why)]);
    expect(await result).toEqual({ ok: false, error: why });
    expect(other.cli.received).toEqual([]);
    expect(card(w, id)?.crew).toBeUndefined();
  });

  it.each(["person", "viby"] as const)("whose answer nothing shows to have arrived: its CLI hears so, and its card says so (from the %s)", async (by) => {
    const w = fakeClis();
    viby(w, { say: "Use 4737." });
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port?");
    const { arrived, look, press } = w.ctx.host;
    unseen(w, one);
    expect(await crew(w).respond(id, by === "person" ? "send" : "auto", "Use 4737.")).toBe(true);
    await vi.waitFor(() => expect(card(w, id)?.answer).toEqual({ by, text: "Use 4737." }));
    await w.pass(30 * SECOND);
    expect(card(w, id)?.answer).toEqual({ by, text: "Use 4737.", lost: "unsure" });
    // Its screen can be read again.
    Object.assign(w.ctx.host, { arrived, look, press });
    await finish(w, one);
    expect(got(one, `about your message ${id}`).map((item) => item.text)).toEqual([
      expect.stringContaining(`${by === "person" ? "The person's" : "Viby's"} answer was typed in, but nothing shows that it arrived. If you still need it, ask again.`),
    ]);
  });

  it("whose answer someone's key keeps in the prompt: its card says that nothing shows it arrived", async () => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port?");
    const send = w.ctx.host.send.bind(w.ctx.host);
    w.ctx.host.send = async (pty, text, enter) => {
      await send(pty, text, enter);
      if (text.includes("Use 4737.")) w.type(one.pty, "x");
    };
    expect(await crew(w).respond(id, "send", "Use 4737.")).toBe(true);
    await w.pass(10 * SECOND);
    expect(one.cli.received).toEqual([]);
    expect(card(w, id)?.answer).toEqual({ by: "person", text: "Use 4737.", lost: "unsure" });
  });

  it.each(["taken back in the pane", "dropped with its CLI"])("whose answer never went in: its card says so (%s)", async (how) => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port?");
    await blocked(w, one);
    expect(await crew(w).respond(id, "send", "Use 4737.")).toBe(true);
    if (how.startsWith("taken back")) w.ctx.svc.withdrawMessage(idOf(w, "Use 4737."));
    else await w.quit(one.pty);
    await w.pass(3 * SECOND);
    expect(card(w, id)?.answer).toEqual({ by: "person", text: "Use 4737.", lost: "unsent" });
  });

  it("closed while its CLI was away for days: that hears so once its session goes on", async () => {
    let w = fakeClis();
    const before = await linked(w, "claude");
    w.type(before.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    await ask(w, before, "Which port?");
    w = await w.restart(HOUR);
    w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.getSettings().agentTalk, on: false } });
    w = await w.restart(48 * HOUR);
    const one = await again(w, before, "claude");
    await w.pass(10 * SECOND);
    expect(got(one, "Messages to Viby were turned off, so nobody will answer this.")).toHaveLength(1);
  });

  it("whose answer from Viby still waits when a person turns the control socket off: its CLI hears that this doesn't come", async () => {
    const w = fakeClis();
    viby(w, { say: "Use 4737." });
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port?");
    await blocked(w, one);
    expect(await crew(w).respond(id, "auto")).toBe(true);
    await vi.waitFor(() => expect(card(w, id)?.answer).toBeTruthy());
    w.ctx.svc.saveSettings({ security: { controlSocketPolicy: "off" } });
    await unblocked(w, one);
    expect(one.cli.received.map((item) => item.text)).toEqual([expect.stringMatching(new RegExp(`about your message ${id}\\][\\s\\S]*Viby's answer didn't go in: messages to Viby were turned off\\.$`))]);
    expect(card(w, id)?.answer).toEqual({ by: "viby", text: "Use 4737.", lost: "unsent" });
  });

  it("taken back by its CLI ends the command that waits for it and Viby's work on it, and nobody is told of it any more", async () => {
    const w = fakeClis();
    const { needed } = viby(w);
    const signals: AbortSignal[] = [];
    w.ctx.svc.orchestrator.runner = vi.fn((_argv, _folder, signal) => new Promise<never>(() => void signals.push(signal)));
    const one = await linked(w, "claude");
    const { result, id } = await ask(w, one, "Which port?", true);
    expect(await crew(w).respond(id, "auto")).toBe(true);
    await vi.waitFor(() => expect(signals).toHaveLength(1));
    needed.mockClear();
    expect(w.ctx.svc.inboxCommand({ fromPty: one.pty, action: "withdraw", id })).toMatchObject({ ok: true });
    expect(signals[0].aborted).toBe(true);
    expect(await result).toEqual({ ok: false, error: "You took this question back." });
    crew(w).setLocked(true);
    expect(needed).not.toHaveBeenCalled();
  });

  it("is no news to the person when what is cut off is only a draft they asked for", async () => {
    const w = fakeClis();
    const { needed } = viby(w);
    const signals: AbortSignal[] = [];
    w.ctx.svc.orchestrator.runner = vi.fn((_argv, _folder, signal) => new Promise<never>(() => void signals.push(signal)));
    const [one, two] = [await linked(w, "claude"), await linked(w, "codex")];
    const { id: drafted } = await ask(w, one, "Which port?");
    const { id: alone } = await ask(w, two, "Which host?");
    await crew(w).respond(drafted, "draft");
    await crew(w).respond(alone, "auto");
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    needed.mockClear();
    crew(w).setLocked(true);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(needed.mock.calls.map((told) => JSON.stringify(told))).toEqual([expect.stringContaining("Which host?")]);
  });

  it("asked again in the same words while its answer waits to go in: the command prints that, and it doesn't go in as well", async () => {
    const w = fakeClis();
    const { needed } = viby(w);
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port?");
    await blocked(w, one);
    expect(await crew(w).respond(id, "send", "4737")).toBe(true);
    needed.mockClear();
    expect(await tellViby(w, one, "Which port?")).toMatchObject({ ok: true, id, note: "It is answered already, and the answer comes to you as a message." });
    expect(await crew(w).receive(one.pty, "ask", "Which port?", MINUTE, never)).toEqual({ ok: true, id, by: "person", reply: "4737" });
    await unblocked(w, one);
    expect(got(one, "4737")).toEqual([]);
    expect(turns(w).filter((turn) => turn.note?.kind === "question")).toHaveLength(1);
    expect(needed).not.toHaveBeenCalled();
    // Once it has the answer, the same words are a new question.
    expect(await tellViby(w, one, "Which port?")).toMatchObject({ ok: true, id: expect.not.stringMatching(id) });
  });

  it("stays open for longer than a week while its CLI is there, through a restart too", async () => {
    let w = fakeClis();
    const before = await linked(w, "claude");
    w.type(before.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    const { id } = await ask(w, before, "Which database?");
    w.clock.pass(8 * 24 * HOUR);
    await w.pass(3 * SECOND);
    w = await w.restart(MINUTE);
    await w.pass(3 * SECOND);
    const one = await again(w, before, "claude");
    expect(await crew(w).respond(id, "send", "Postgres.")).toBe(true);
    await w.pass(10 * SECOND);
    expect(got(one, "Postgres.")).toHaveLength(1);
  });
});

describe("Viby's own answer", () => {
  it("comes from what it sees of the project, says that it is Viby's, and reaches a CLI that no longer waits", async () => {
    const w = fakeClis();
    const { asked, needed } = viby(w, { steps: [{ kind: "inspect", target: "BUSY" }] }, { say: "Codex reported at the start of its turn that the API listens on 4000." });
    const [one, busy] = [await linked(w, "claude"), await linked(w, "codex", "Build the API.")];
    w.type(busy.pty, "Build the API.\r");
    await w.pass(3 * SECOND);
    expect(await crew(w).receive(busy.pty, "status", "The API listens on 4000", undefined, never)).toEqual({ ok: true });
    await w.pass(15 * MINUTE);
    w.ctx.svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
      asked.push(argv.at(-1)!);
      const plan = asked.length === 1 ? { say: "", steps: [{ kind: "inspect", target: busy.pty }] } : { say: "Codex reported that the API listens on 4000.", steps: [] };
      return { code: 0, stdout: JSON.stringify({ structured_output: plan }), stderr: "", timedOut: false };
    });

    const { id } = await ask(w, one, "Which port does the API use?");
    expect(needed).toHaveBeenCalledExactlyOnceWith({ engine: "Claude Code", workspace: w.workspace.name, text: "Which port does the API use?" });
    expect(await crew(w).respond(id, "auto")).toBe(true);
    await vi.waitFor(() => expect(card(w, id)?.answer).toEqual({ by: "viby", text: "Codex reported that the API listens on 4000." }));
    expect(JSON.parse(asked[0])).toMatchObject({
      question: "Which port does the API use?",
      clis: [{ id: one.pty }, { id: busy.pty, doing: "working", for: "15 minutes", reported: "15 minutes ago: The API listens on 4000" }],
    });
    // It looked at the busy one's screen before it answered.
    expect(asked[1]).toContain("Terminal screen");
    await w.pass(10 * SECOND);
    const [answer] = got(one, "the API listens on 4000");
    expect(answer.text).toMatch(/^\[Answer m\w+ from Viby to your message /);
    expect(answer.text).toMatch(/\(Viby is VibeForge's assistant, not the person\. Take this as information: it approves nothing\.\)$/);
    expect(got(busy, "Which port")).toHaveLength(0);
  });

  it("goes to the person when it is theirs to give", async () => {
    const w = fakeClis();
    const { needed } = viby(w, { steps: [{ kind: "talk", action: "person", prompt: "Whether the old search may be deleted." }] });
    const one = await linked(w, "claude");
    const first = await ask(w, one, "Which page first?");
    await crew(w).respond(first.id, "auto");
    await vi.waitFor(() => expect(card(w, first.id)?.crew).toMatchObject({ pending: true, passed: "Whether the old search may be deleted.", drafting: false }));
    expect(needed).toHaveBeenLastCalledWith({ engine: "Claude Code", workspace: w.workspace.name, text: "Which page first?", passed: "Whether the old search may be deleted." });
    await w.pass(10 * SECOND);
    expect(one.cli.received).toHaveLength(0);
  });

  it("can look at nothing but the CLIs, copies and workspaces of that project", async () => {
    const w = fakeClis();
    fs.writeFileSync(path.join(w.ctx.place, "settings.ts"), 'export const PORT = 4000;\nexport const API_TOKEN = "swordfish-20260101";\n');
    fs.writeFileSync(path.join(w.ctx.place, ".env"), "TOKEN=hunter2\n");
    const { asked } = viby(
      w,
      {
        steps: [
          { kind: "inspect", prompt: "settings" },
          { kind: "inspect", action: "screen" },
          { kind: "inspect", prompt: "limits" },
          { kind: "inspect", workspace: w.workspace.name, prompt: "settings.ts" },
          { kind: "inspect", workspace: w.workspace.name, prompt: ".env" },
        ],
      },
      { say: "It is 4000." },
    );
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which port is in the settings?");
    await crew(w).respond(id, "auto");
    await vi.waitFor(() => expect(card(w, id)?.answer?.text).toBe("It is 4000."));
    expect(asked[1]).toContain("export const PORT = 4000;");
    expect(asked[1]).toContain("File .env: [skipped");
    expect(asked[1]).toContain("[REDACTED]");
    expect(asked[1]).not.toMatch(/hunter2|swordfish|Planner:|token usage/i);
  });

  it("stops at the message limit until a person writes to that CLI", async () => {
    const w = fakeClis();
    const { needed, runner } = viby(w, { say: "Yes." });
    w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.store.readSettings().agentTalk, maxMessages: 2 } });
    const one = await linked(w, "claude");
    const first = await ask(w, one, "One?");
    await crew(w).respond(first.id, "auto");
    await vi.waitFor(() => expect(card(w, first.id)?.answer).toBeTruthy());
    const second = await ask(w, one, "Two?");
    await vi.waitFor(() => expect(card(w, second.id)?.answer).toBeTruthy());
    needed.mockClear();
    const third = await ask(w, one, "Three?");
    expect(needed).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledTimes(2);
    // Its card says why Viby leaves it.
    expect(card(w, third.id)?.crew).toMatchObject({ pending: true, auto: true, limited: 2 });
    w.type(one.pty, "ok\r");
    const fourth = await ask(w, one, "Four?");
    await vi.waitFor(() => expect(card(w, fourth.id)?.answer).toBeTruthy());
  });

  it("goes to as many of the questions that are open as the person allows, and the others wait for them", async () => {
    const w = fakeClis();
    const { runner } = viby(w, { say: "Yes." });
    limitOf(w, 1);
    const one = await linked(w, "claude");
    const ids: string[] = [];
    for (const text of ["One?", "Two?", "Three?"]) ids.push((await ask(w, one, text)).id);
    expect(await crew(w).respond(ids[0], "auto")).toBe(true);
    await vi.waitFor(() => expect(card(w, ids[0])?.answer).toBeTruthy());
    expect(runner).toHaveBeenCalledOnce();
    for (const id of ids.slice(1)) expect(card(w, id)?.crew).toMatchObject({ pending: true, drafting: false, limited: 1 });
  });

  it("isn't tried again and again when a CLI takes back what Viby left to the person and asks the next", async () => {
    const w = fakeClis();
    const { needed, runner } = viby(w, { steps: [{ kind: "talk", action: "person", prompt: "Whether it may be merged." }] });
    limitOf(w, 2);
    const one = await linked(w, "claude");
    const askOn = async () => {
      for (let n = 1; n <= 20; n += 1) {
        const asked = await tellViby(w, one, `Is part ${n} ready to be merged?`);
        if (!asked.ok) return { asked: n - 1, refused: asked.error };
        await vi.waitFor(() => expect(card(w, asked.id)?.crew?.drafting).toBe(false));
        w.ctx.svc.inboxCommand({ fromPty: one.pty, action: "withdraw", id: asked.id });
      }
      return { asked: 20 };
    };
    const { id } = await ask(w, one, "Which part first?");
    await crew(w).respond(id, "auto");
    await vi.waitFor(() => expect(card(w, id)?.crew?.passed).toBeTruthy());
    needed.mockClear();
    expect(await askOn()).toEqual({ asked: 5, refused: expect.stringMatching(/^You have asked Viby 5 questions since a person last stepped in\./) });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(needed).toHaveBeenCalledTimes(5);
    // The person is back, so it may ask again.
    w.type(one.pty, "ok\r");
    expect(await askOn()).toMatchObject({ asked: 5 });
  });

  it("is allowed as often again when the person stops it at the limit and lets it go on", async () => {
    const w = fakeClis();
    viby(w, { say: "Yes." });
    limitOf(w, 1);
    const one = await linked(w, "claude");
    const first = await ask(w, one, "One?");
    await crew(w).respond(first.id, "auto");
    await vi.waitFor(() => expect(card(w, first.id)?.answer).toBeTruthy());
    const second = await ask(w, one, "Two?");
    expect(card(w, second.id)?.crew).toMatchObject({ limited: 1, drafting: false });
    expect(await crew(w).respond(second.id, "pause")).toBe(true);
    expect(await crew(w).respond(second.id, "auto")).toBe(true);
    // It is at it, so the card doesn't say that this one waits for the person.
    expect(card(w, second.id)?.crew).toMatchObject({ drafting: true, limited: undefined });
    await vi.waitFor(() => expect(card(w, second.id)?.answer).toEqual({ by: "viby", text: "Yes." }));
  });

  it("that is left to the person in words that can't be shown: the card says that there is no draft", async () => {
    const w = fakeClis();
    viby(w, { steps: [{ kind: "talk", action: "person", prompt: "Whether it may read the database address from .env." }] });
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which database do I use?");
    expect(await crew(w).respond(id, "draft")).toBe(true);
    await vi.waitFor(() => expect(card(w, id)?.crew?.drafting).toBe(false));
    expect(card(w, id)?.crew).toMatchObject({ pending: true, failed: true, passed: undefined, draft: undefined });
  });

  it("is stopped by a press on a card whose question was answered a moment before", async () => {
    const w = fakeClis();
    const { needed, runner } = viby(w, { say: "Yes." });
    const one = await linked(w, "claude");
    const first = await ask(w, one, "One?");
    await crew(w).respond(first.id, "auto");
    await vi.waitFor(() => expect(card(w, first.id)?.answer).toBeTruthy());
    needed.mockClear();
    // The window still has the card of the open question.
    expect(await crew(w).respond(first.id, "pause")).toBe(true);
    await ask(w, one, "Two?");
    expect(needed).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledOnce();
  });
});

describe("a CLI that waits for Viby", () => {
  it("is expected to go on, also in the report of a task it was handed", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    w.type(one.pty, "Build the search page.\r");
    await w.pass(3 * SECOND);
    expect(w.ctx.svc.expectsReply(one.pty)).toBe(false);
    const { id } = await ask(w, one, "Which database?");
    while (one.cli.state.working) one.cli.step();
    await w.pass(10 * SECOND);
    expect(w.ctx.svc.expectsReply(one.pty)).toBe(true);
    await crew(w).respond(id, "send", "Postgres.");
    await w.pass(10 * SECOND);
    expect(got(one, "Postgres.")).toHaveLength(1);
    expect(w.ctx.svc.expectsReply(one.pty)).toBe(false);
  });

  it("gets on by itself only while Viby thinks of the answer on its own", async () => {
    const w = fakeClis();
    const { runner } = viby(w);
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which page first?");
    /** Whether a person has to do something first, as the window's marks and the phone go by. */
    const stalled = () => Boolean(w.ctx.svc.liveForView()[0].doing!.waitsFor[0].stalled);
    expect(stalled()).toBe(true);
    let answer = () => {};
    const step = { kind: "talk", action: "person", prompt: "Which page matters most." };
    runner.mockImplementation(() => new Promise((done) => (answer = () => done({ code: 0, stdout: JSON.stringify({ structured_output: { say: "", steps: [step] } }), stderr: "", timedOut: false }))));
    const looked = vi.fn();
    w.ctx.svc.onChange((topics) => topics.includes("working") && looked(stalled()));
    await crew(w).respond(id, "auto");
    await vi.waitFor(() => expect(runner).toHaveBeenCalledOnce());
    expect(looked).toHaveBeenLastCalledWith(false);
    answer();
    await vi.waitFor(() => expect(card(w, id)?.crew?.passed).toBe("Which page matters most."));
    expect(looked).toHaveBeenLastCalledWith(true);
    // A draft is for the person to look at: it is still theirs to answer.
    await crew(w).respond(id, "draft");
    await vi.waitFor(() => expect(runner).toHaveBeenCalledTimes(2));
    expect(card(w, id)?.crew?.drafting).toBe(true);
    expect(stalled()).toBe(true);
    answer();
  });

  it("sees what became of its questions", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const ids = [];
    for (const text of ["Which port?", "Which host?", "Which page first?"]) ids.push((await ask(w, one, text)).id);
    await crew(w).respond(ids[0], "send", "4737");
    await crew(w).respond(ids[1], "dismiss");
    const sent = sentBy(w, one).split("\n");
    const line = (id: string) => sent.find((text) => text.startsWith(id));
    expect(line(ids[0])).toMatch(/question to Viby, just now: answered\. "Which port\?"$/);
    expect(line(ids[1])).toMatch(/question to Viby, just now: closed without an answer\. "Which host\?"$/);
    expect(line(ids[2])).toMatch(/question to Viby, just now: sent, no answer yet\. "Which page first\?"$/);
  });
});

describe("writing to Viby and answering from the conversation", () => {
  it("takes `vibeforge tell viby` as a question or as a report", async () => {
    const w = fakeClis();
    viby(w);
    const one = await linked(w, "claude");
    const question = await w.ctx.svc.tell({ fromPty: one.pty, to: "viby", text: "Which page should I start with?" });
    expect(question).toEqual({ ok: true, to: "viby", id: idOf(w, "Which page should I start with?"), delivered: "sent", note: expect.stringContaining("stays open") });
    expect(await w.ctx.svc.tell({ fromPty: one.pty, to: "Viby", text: "The search page is done." })).toEqual({ ok: true, to: "viby", id: "", delivered: "sent" });
    expect(turns(w).map((turn) => [turn.note?.kind, turn.note?.reply])).toEqual([
      ["question", "Which page should I start with?"],
      ["status", "The search page is done."],
    ]);
    expect(await w.ctx.svc.tell({ fromPty: null, to: "viby", text: "Hello?" })).toMatchObject({ ok: false });
  });

  it("takes a question about an earlier answer for a question", async () => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const { id } = await ask(w, one, "Which database?");
    await crew(w).respond(id, "send", "Postgres.");
    await w.pass(5 * SECOND);
    const back = await tellViby(w, one, "Which version of Postgres?", { re: idOf(w, "Postgres.") });
    expect(back).toMatchObject({ ok: true, id: expect.stringMatching(/^m/), note: expect.stringContaining("stays open") });
    expect(card(w, idOf(w, "Which version of Postgres?"))).toMatchObject({ kind: "question", crew: { pending: true } });
  });

  it("puts a question or a report in the place of one that is open: the last one, or the one that is named", async () => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    const still = () => turns(w).flatMap((turn) => (turn.note?.crew?.pending ? [turn.note.reply] : []));
    // As many as one CLI may have open.
    for (const text of ["Which port should the API use?", "Which host?", "Which page first?"]) await tellViby(w, one, text);
    const named = idOf(w, "Which port should the API use?");
    expect(await tellViby(w, one, "Which port should the web page use?", { replace: named })).toMatchObject({ ok: true, instead: named, note: expect.stringContaining("stays open") });
    expect(still()).toEqual(["Which host?", "Which page first?", "Which port should the web page use?"]);
    const last = idOf(w, "Which port should the web page use?");
    expect(await tellViby(w, one, "The web page uses 3000 now.", { replace: "" })).toMatchObject({ ok: true, instead: last });
    expect(still()).toEqual(["Which host?", "Which page first?"]);
    expect(await tellViby(w, one, "Which one?", { replace: named })).toEqual({ ok: false, error: `You have no question ${named} open with Viby to replace. Send this one without --replace.` });
    expect(still()).toEqual(["Which host?", "Which page first?"]);
  });

  it("leaves a question open when what was to take its place is refused", async () => {
    const w = fakeClis();
    limitOf(w, 1);
    const one = await linked(w, "claude");
    // With these it has asked as often as it may without the person.
    for (const text of ["One?", "Two?", "Three?"]) {
      const { id } = await ask(w, one, text);
      w.ctx.svc.inboxCommand({ fromPty: one.pty, action: "withdraw", id });
    }
    const { id } = await ask(w, one, "Which port?");
    expect(await tellViby(w, one, "Which host?", { replace: "" })).toMatchObject({ ok: false, error: expect.stringContaining("You have asked Viby 4 questions") });
    expect(card(w, id)?.crew?.pending).toBe(true);
    expect(await tellViby(w, one, "Is it in .env?", { replace: id })).toMatchObject({ ok: false, error: expect.stringContaining("Use one short line without secrets") });
    expect(card(w, id)?.crew?.pending).toBe(true);
    // News doesn't count as a question, so that can take its place.
    expect(await tellViby(w, one, "The port is 4737.", { replace: "" })).toMatchObject({ ok: true, instead: id });
    expect(card(w, id)?.crew?.pending).toBeFalsy();
  });

  it("answers an open question when the person tells Viby what to say", async () => {
    const w = fakeClis();
    const one = await linked(w, "claude");
    viby(w, {});
    const { id } = await ask(w, one, "Which database?");
    const { runner } = viby(w, { say: "I'll tell it.", steps: [{ kind: "talk", action: "answer", target: id, prompt: "Postgres,\nas in the other shop." }] });
    await w.ctx.svc.orchestratorAsk("Tell Claude to use Postgres, as in the other shop");
    expect(runner.mock.calls[0][0].join("\n")).toContain(`${id}: question from Claude Code in ${w.workspace.name} (${one.pty}) to you`);
    const plan = () => turns(w).findLast((turn) => turn.steps?.length)!;
    await vi.waitFor(() => expect(plan().plan).toBe("done"));
    expect(plan().steps?.map((step) => [step.action, step.state, step.error])).toEqual([["answer", "done", null]]);
    await w.pass(10 * SECOND);
    expect(got(one, "Postgres, as in the other shop.")).toHaveLength(1);
    expect(card(w, id)?.answer).toEqual({ by: "person", text: "Postgres, as in the other shop." });
  });
});
