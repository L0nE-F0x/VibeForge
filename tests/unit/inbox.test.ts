import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CUT_OFF, HELD, Inbox, inboxFile } from "../../src/core/service/messages-inbox.js";
import { ServiceCore } from "../../src/core/service/core.js";
import { cliIn } from "../../src/core/checkout.js";
import { isSame, type InboxMessage, type Party } from "../../src/shared/inbox.js";
import type { LiveSession } from "../../src/core/types.js";
import { tempDir } from "./fixtures/service-harness.js";

// The messages between CLIs as they are kept: through a restart, with nothing typed twice, found
// again once their CLIs are continued, and let go of when they are over.

const HOUR = 60 * 60 * 1000;

/** What the store needs of the service, with a clock that is moved by hand. */
function world(dataRoot = tempDir()) {
  let at = Date.parse("2026-12-22T21:00:00.000Z");
  const live = new Map<string, LiveSession>();
  const runs = new Map<string, { continuedFrom: string | null }>();
  const warned: string[] = [];
  let scrub = true;
  const core = {
    live,
    now: () => new Date(at),
    options: { dataRoot, host: { logWarn: (text: string) => warned.push(text) } },
    store: { getRun: (id: string) => runs.get(id) ?? null, readSettings: () => ({ security: { secretScrubbing: scrub } }) },
    sessionRuns: ServiceCore.prototype.sessionRuns,
  } as unknown as ServiceCore;
  /** A CLI starts in a terminal, picking up the run it continues when there is one. */
  const start = (ptyId: string, runId: string | null, continuedFrom: string | null = null) => {
    if (runId) runs.set(runId, { continuedFrom });
    live.set(ptyId, { ptyId, runId, kind: "run", startedAt: new Date(at).toISOString(), programEngineId: null } as unknown as LiveSession);
  };
  /** One end of a message, as Roster.party gives it. */
  const party = (ptyId: string, label: string, handle: string): Party => ({ label, handle, ptyId, cli: cliIn(live.get(ptyId)!), runId: live.get(ptyId)!.runId });
  return {
    core,
    live,
    warned,
    start,
    party,
    open: () => new Inbox(core),
    pass: (ms: number) => (at += ms),
    now: () => at,
    scrubbing: (on: boolean) => (scrub = on),
    file: inboxFile(dataRoot),
    saved: () => JSON.parse(fs.readFileSync(inboxFile(dataRoot), "utf8")) as InboxMessage[],
  };
}

/** A message from claude to codex, both running, added to `inbox`. */
function message(world_: ReturnType<typeof world>, inbox: Inbox, id: string, more: Partial<InboxMessage> = {}): InboxMessage {
  return inbox.add({
    id,
    kind: "question",
    at: world_.now(),
    from: world_.party("p1", "Claude Code", "claude"),
    to: world_.party("p2", "Codex", "codex"),
    text: "Which port do we use?",
    counts: true,
    ...more,
  });
}

/** Two CLIs running, and an inbox. */
function two(dataRoot?: string) {
  const w = world(dataRoot);
  w.start("p1", "r1");
  w.start("p2", "r2");
  return { ...w, inbox: w.open() };
}

const party = (more: Partial<Party> = {}): Party => ({ label: "Codex", handle: "codex", ptyId: null, cli: null, runId: "r2", ...more });

describe("the messages between CLIs, kept", () => {
  it("are in a file only this person can read, as plain JSON", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.inbox.flush();
    expect(fs.statSync(w.file).mode & 0o777).toBe(0o600);
    expect(path.basename(w.file)).toBe("inbox.json");
    expect(w.saved()).toEqual([
      {
        id: "m000001",
        kind: "question",
        at: w.now(),
        from: { label: "Claude Code", handle: "claude", ptyId: "p1", cli: cliIn(w.live.get("p1")!), runId: "r1" },
        to: { label: "Codex", handle: "codex", ptyId: "p2", cli: cliIn(w.live.get("p2")!), runId: "r2" },
        text: "Which port do we use?",
        counts: true,
        state: "waiting",
        since: w.now(),
      },
    ]);
  });

  it("are written only when something changed", () => {
    const w = two();
    w.inbox.flush();
    expect(fs.existsSync(w.file)).toBe(false);
    message(w, w.inbox, "m000001");
    w.inbox.flush();
    fs.writeFileSync(w.file, "[]");
    w.inbox.flush();
    expect(w.saved()).toEqual([]);
  });

  it("have secrets blanked on disk while that is on, and go in as they were written", () => {
    const secret = `sk-ant-api03-${"a1B2".repeat(20)}`;
    const w = two();
    const sent = message(w, w.inbox, "m000001", { text: `Use ${secret}`, re: { id: "m000000", began: `Is it ${secret}?` } });
    w.inbox.flush();
    expect(fs.readFileSync(w.file, "utf8")).not.toContain(secret);
    expect(sent.text).toContain(secret);
    expect(sent.re?.began).toContain(secret);
    w.scrubbing(false);
    w.inbox.move(sent, "sent");
    w.inbox.flush();
    expect(fs.readFileSync(w.file, "utf8")).toContain(secret);
  });

  it("a review request isn't kept: the window that asked for it is gone after a restart", () => {
    const w = two();
    message(w, w.inbox, "m000001", { kind: "review" });
    message(w, w.inbox, "m000002");
    w.inbox.flush();
    expect(w.saved().map((item) => item.id)).toEqual(["m000002"]);
    expect(w.inbox.waitingFor("p2")).toHaveLength(2);
  });

  it("go on when they can't be saved, and the log says so once", () => {
    const w = two(path.join(tempDir(), "gone"));
    fs.writeFileSync(path.dirname(w.file), "a file where the folder belongs");
    message(w, w.inbox, "m000001");
    w.inbox.flush();
    w.inbox.flush();
    expect(w.warned).toHaveLength(1);
    expect(w.warned[0]).toContain("couldn't be saved");
    expect(w.inbox.waitingFor("p2")).toHaveLength(1);
  });

  it("an outdated file goes when it can't be brought up to date, so that nothing is typed twice after a restart", () => {
    const w = two();
    const sent = message(w, w.inbox, "m000001");
    expect(w.inbox.flush()).toBe(true);
    // No room for the new one, which is written beside it first.
    const write = vi.spyOn(fs, "writeFileSync").mockImplementation(() => {
      throw new Error("ENOSPC: no space left on device");
    });
    const open = vi.spyOn(fs, "openSync").mockImplementation(() => {
      throw new Error("ENOSPC: no space left on device");
    });
    try {
      w.inbox.move(sent, "typing");
      expect(w.inbox.flush()).toBe(true);
      expect(fs.existsSync(w.file)).toBe(false);
    } finally {
      write.mockRestore();
      open.mockRestore();
    }
    // Room again: they are all written.
    w.inbox.move(sent, "sent");
    expect(w.inbox.flush()).toBe(true);
    expect(w.saved().map((item) => item.state)).toEqual(["sent"]);
  });

  it.skipIf(process.getuid?.() === 0)("says so when the file can neither be written nor removed: a message mustn't be typed then", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.inbox.flush();
    const folder = path.dirname(w.file);
    fs.chmodSync(folder, 0o500);
    try {
      message(w, w.inbox, "m000002");
      expect(w.inbox.flush()).toBe(false);
    } finally {
      fs.chmodSync(folder, 0o700);
    }
    expect(w.inbox.flush()).toBe(true);
    expect(w.saved()).toHaveLength(2);
  });
});

describe("what a message is", () => {
  it("waits, then is with its CLI, and only a question stays open after that", () => {
    const w = two();
    const question = message(w, w.inbox, "m000001");
    const update = message(w, w.inbox, "m000002", { kind: "update" });
    expect(w.inbox.waitingFor("p2").map((item) => item.id)).toEqual(["m000001", "m000002"]);
    expect(w.inbox.askedOf("p2")).toEqual([]);
    w.pass(5000);
    w.inbox.move(question, "sent");
    w.inbox.move(update, "sent");
    expect(question).toMatchObject({ state: "sent", since: w.now() });
    expect(w.inbox.waitingFor("p2")).toEqual([]);
    expect(w.inbox.askedOf("p2").map((item) => item.id)).toEqual(["m000001"]);
    w.inbox.settle(question, "answer", "m000009");
    expect(question.settled).toEqual({ how: "answer", by: "m000009", at: w.now() });
    expect(w.inbox.askedOf("p2")).toEqual([]);
  });

  it("is settled once, and never when it isn't a question", () => {
    const w = two();
    const question = message(w, w.inbox, "m000001");
    const update = message(w, w.inbox, "m000002", { kind: "update" });
    w.inbox.settle(question, "turn", "m000003");
    w.inbox.settle(question, "closed");
    w.inbox.settle(update, "closed");
    expect(question.settled?.how).toBe("turn");
    expect(update.settled).toBeUndefined();
  });

  it("keeps its place in line when it is reworded, and counts as sent then", () => {
    const w = two();
    const first = message(w, w.inbox, "m000001", { savedAt: "/tmp/long.md" });
    message(w, w.inbox, "m000002");
    w.pass(60_000);
    w.inbox.reword(first, "Which port does the test server use?", null);
    expect(first).toMatchObject({ text: "Which port does the test server use?", at: w.now() });
    expect(first.savedAt).toBeUndefined();
    w.inbox.reword(first, "Long again", "/tmp/other.md");
    expect(first.savedAt).toBe("/tmp/other.md");
    expect(w.inbox.waitingFor("p2").map((item) => item.id)).toEqual(["m000001", "m000002"]);
  });

  it("is open again when its answer never went in, unless a person took that back", () => {
    const w = two();
    const [port, host] = [message(w, w.inbox, "m000001"), message(w, w.inbox, "m000002")];
    for (const question of [port, host]) {
      w.inbox.move(question, "sent");
      w.inbox.settle(question, "answer", "m00000a");
    }
    expect(w.inbox.answeredBy("m00000a")).toEqual([port, host]);
    // Another answer goes instead of that one, to the first of the two.
    expect(w.inbox.handOver("m00000a", "m00000b", [{ id: "m000001" }])).toBe(true);
    expect(w.inbox.handOver("m00000a", "m00000b", [{ id: "m000009" }])).toBe(false);
    expect([port, host].map((question) => question.settled?.by)).toEqual(["m00000b", "m00000a"]);
    w.pass(5000);
    expect(w.inbox.unsettle("m00000b")).toEqual([port]);
    expect(port).toMatchObject({ reopened: w.now() });
    expect(port).not.toHaveProperty("settled");
    expect(w.inbox.unsettle("m00000a", "withdrawn")).toEqual([host]);
    expect(host.settled).toEqual({ how: "withdrawn", at: w.now() });
    expect(host).not.toHaveProperty("reopened");
    expect(w.inbox.askedOf("p2")).toEqual([port]);
  });

  it("introduces its two CLIs once a person has sent it, in both directions", () => {
    const w = two();
    const sent = message(w, w.inbox, "m000001", { kind: "update" });
    const [claude, codex] = [sent.from, sent.to];
    w.inbox.move(sent, "sent");
    expect(w.inbox.haveMet(claude, codex)).toBe(false);
    w.inbox.sendNow(sent);
    expect([w.inbox.haveMet(claude, codex), w.inbox.haveMet(codex, claude), w.inbox.haveMet(claude, claude)]).toEqual([true, true, false]);
    // Not before it has gone in.
    const w2 = two();
    const waits = message(w2, w2.inbox, "m000001");
    w2.inbox.sendNow(waits);
    expect(w2.inbox.haveMet(waits.from, waits.to)).toBe(false);
  });

  it("says why it was dropped only while that is where it stands", () => {
    const w = two();
    const sent = message(w, w.inbox, "m000001");
    w.inbox.move(sent, "dropped", "That CLI isn't running any more.");
    expect(sent.why).toBe("That CLI isn't running any more.");
    w.inbox.move(sent, "withdrawn");
    expect(sent.why).toBeUndefined();
  });

  it("can be looked up by its id, and by who sent it", () => {
    const w = two();
    const sent = message(w, w.inbox, "m000001");
    const outside = message(w, w.inbox, "m000002", { from: null });
    expect(w.inbox.get("m000002")).toBe(outside);
    expect(w.inbox.get("m0000ff")).toBeNull();
    expect(w.inbox.get(null)).toBeNull();
    expect(w.inbox.sentBy("p1")).toEqual([sent]);
    expect(w.inbox.line()).toEqual([sent, outside]);
  });
});

describe("after a restart", () => {
  it("the ones that waited still wait, and the one that was going in is not typed again", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.inbox.move(message(w, w.inbox, "m000002"), "typing");
    w.inbox.move(message(w, w.inbox, "m000003"), "sent");
    w.inbox.freeze();
    w.live.clear();
    const again = w.open();
    expect(again.all().map((item) => [item.id, item.state])).toEqual([
      ["m000001", "waiting"],
      ["m000002", "unconfirmed"],
      ["m000003", "sent"],
    ]);
    // Terminals are numbered from the start again: p2 is another one now.
    w.start("p2", "r9");
    expect(again.waitingFor("p2")).toEqual([]);
    expect(again.link(() => null)).toBe(false);
    expect(again.line()).toEqual([]);
  });

  it("remember what a person let through and what the limit held, but not that they sent words of their own", () => {
    const w = two();
    const [held, sent, theirs, plain] = ["m000001", "m000002", "m000003", "m000004"].map((id) => message(w, w.inbox, id, id === "m000003" ? { from: null, person: true } : {}));
    w.inbox.limit(held, 8);
    w.inbox.limit(plain, 8);
    w.inbox.limit(plain, 0);
    for (const one of [sent, theirs]) w.inbox.sendNow(one);
    w.inbox.freeze();
    w.live.clear();
    expect(w.open().all().map(({ id, limited, now }) => ({ id, limited, now }))).toEqual([
      { id: "m000001", limited: 8, now: undefined },
      { id: "m000002", limited: undefined, now: true },
      { id: "m000003", limited: undefined, now: undefined },
      { id: "m000004", limited: undefined, now: undefined },
    ]);
  });

  it("one that its CLI only held is looked up in its log, unless a turn has ended since", () => {
    const w = two();
    const [read, waits] = [message(w, w.inbox, "m000001"), message(w, w.inbox, "m000002")];
    w.pass(1000);
    for (const one of [read, waits]) {
      w.inbox.move(one, "typing");
      w.inbox.move(one, "sent", HELD);
    }
    w.pass(1000);
    Object.assign(w.live.get("p2")!, { working: false, quietAt: new Date(w.now()).toISOString() });
    w.inbox.sweep();
    expect([read, waits].map((one) => one.why)).toEqual([undefined, undefined]);
    // Another goes in, and VibeForge closes before that turn is over.
    w.pass(1000);
    w.live.get("p2")!.working = true;
    w.inbox.move(waits, "typing");
    w.inbox.move(waits, "sent", HELD);
    w.inbox.freeze();
    w.live.clear();
    expect(w.open().all().map((one) => [one.state, one.why])).toEqual([["sent", undefined], ["sent", CUT_OFF]]);
  });

  it("one whose secrets were blanked says so", () => {
    const w = two();
    message(w, w.inbox, "m000001", { text: `Use sk-ant-api03-${"a1B2".repeat(20)}` });
    message(w, w.inbox, "m000002");
    w.inbox.freeze();
    expect(w.inbox.all().map((one) => one.blanked)).toEqual([undefined, undefined]);
    expect(w.open().all().map((one) => one.blanked)).toEqual([true, undefined]);
  });

  it("one to a CLI that closed right before VibeForge did isn't waited for", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.live.delete("p2");
    w.inbox.freeze();
    expect(w.saved()[0].to).toMatchObject({ ptyId: null, runId: null, was: "p2" });
    // Which terminal that was means nothing after the restart.
    expect(w.open().get("m000001")!.to).not.toHaveProperty("was");
  });

  it("a CLI typed into a shell is found by the run it got a moment after it was written to", () => {
    const w = two();
    w.start("p2", null);
    const sent = message(w, w.inbox, "m000001");
    expect(sent.to.runId).toBeNull();
    w.live.get("p2")!.runId = "r5";
    w.inbox.sweep();
    expect(sent.to.runId).toBe("r5");
  });

  it("what happens while VibeForge closes changes nothing", () => {
    const w = two();
    const sent = message(w, w.inbox, "m000001");
    const other = message(w, w.inbox, "m000002");
    w.inbox.freeze();
    w.inbox.move(sent, "dropped", "That CLI isn't running any more.");
    w.inbox.settle(other, "closed");
    w.live.delete("p2");
    w.inbox.sweep();
    w.inbox.reword(other, "Never mind", null);
    w.inbox.flush();
    expect(w.saved().map((item) => [item.state, item.settled, item.to.runId, item.text])).toEqual([
      ["waiting", undefined, "r2", "Which port do we use?"],
      ["waiting", undefined, "r2", "Which port do we use?"],
    ]);
    expect(w.inbox.isFrozen).toBe(true);
  });

  it("finds its CLIs again by the run that continues each, however often that was", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.inbox.freeze();
    w.live.clear();
    const again = w.open();
    // Codex was continued twice since, Claude Code not yet.
    w.start("p7", "r3", "r2");
    w.live.clear();
    w.start("p8", "r4", "r3");
    expect(again.link((ptyId) => ({ label: `Now in ${ptyId}`, handle: "codex-2" }))).toBe(true);
    const [found] = again.waitingFor("p8");
    expect(found.to).toEqual({ label: "Now in p8", handle: "codex-2", ptyId: "p8", cli: cliIn(w.live.get("p8")!), runId: "r4" });
    expect(found.from?.ptyId).toBeNull();
    // Nobody new: nothing to look for.
    expect(again.link(() => null)).toBe(false);
    w.start("p9", "r5", "r1");
    expect(again.link(() => null)).toBe(true);
    // Without a name for it now, it keeps the one it had.
    expect(found.from).toMatchObject({ label: "Claude Code", handle: "claude", ptyId: "p9", runId: "r5" });
  });

  it("isn't caught in a circle of runs", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.inbox.freeze();
    w.live.clear();
    const again = w.open();
    w.start("p3", "r6", "r7");
    w.start("p4", "r7", "r6");
    expect(again.link(() => null)).toBe(false);
  });

  it("a CLI that closed for good isn't looked for, nor taken for the next one in its terminal", () => {
    const w = two();
    const sent = message(w, w.inbox, "m000001");
    w.inbox.sweep();
    expect(sent.from).toMatchObject({ ptyId: "p1", runId: "r1" });
    w.live.delete("p1");
    w.pass(HOUR);
    w.start("p2", "r8");
    w.inbox.sweep();
    expect(sent.from).toMatchObject({ label: "Claude Code", ptyId: null, runId: null });
    expect(sent.to).toMatchObject({ label: "Codex", ptyId: null, runId: null });
    expect(w.inbox.waitingFor("p2")).toEqual([]);
    w.start("p3", "r3", "r1");
    expect(w.inbox.link(() => null)).toBe(false);
  });

  it("a question whose CLI nothing leads back to is over, and its asker is to hear so", () => {
    const w = two();
    // Codex has no run to continue, nor has another one: they were typed into a shell a moment ago.
    w.start("p2", null);
    w.start("p3", null);
    const shell = party({ ptyId: "p2", runId: null });
    w.inbox.move(message(w, w.inbox, "m000001", { to: shell }), "sent");
    w.inbox.move(message(w, w.inbox, "m000002", { to: shell, kind: "update" }), "sent");
    // The other way round: the one who asked is gone.
    w.inbox.move(message(w, w.inbox, "m000003", { from: party({ ptyId: "p3", runId: null }), to: party({ ptyId: "p1", runId: "r1" }) }), "read");
    w.inbox.move(message(w, w.inbox, "m000004", { to: party({ ptyId: "p1", runId: "r1" }) }), "sent");
    // One that hasn't gone in isn't a question its CLI has: it is dropped as any other.
    message(w, w.inbox, "m000005", { to: shell });
    expect(w.inbox.orphans()).toEqual([]);
    w.inbox.freeze();
    w.live.clear();
    const again = w.open();
    expect(again.orphans().map((item) => item.id)).toEqual(["m000001", "m000003"]);
    for (const question of again.orphans()) again.settle(question, "closed");
    expect(again.orphans()).toEqual([]);
  });

  it("a run that a person doesn't continue isn't waited for", () => {
    const w = two();
    w.inbox.move(message(w, w.inbox, "m000001"), "sent");
    w.inbox.freeze();
    w.live.clear();
    const again = w.open();
    // Claude Code is continued, Codex let go. A run that goes on isn't let go by its old name.
    w.start("p3", "r3", "r1");
    again.link(() => null);
    again.letGo(["r1", "r2"]);
    expect(again.get("m000001")).toMatchObject({ from: { ptyId: "p3", runId: "r3" }, to: { label: "Codex", ptyId: null, runId: null } });
    expect(again.orphans().map((item) => item.id)).toEqual(["m000001"]);
  });

  it("a file nobody can make sense of is started over, and what isn't a message is left where it is", () => {
    const w = two();
    fs.writeFileSync(w.file, "not json");
    expect(w.open().all()).toEqual([]);
    const good = { id: "m00000a", kind: "update", at: w.now(), since: w.now(), from: null, to: party(), text: "Done.", counts: true, state: "sent" };
    const odd = [
      { ...good, id: "../../x" },
      { ...good, kind: "order" },
      { ...good, state: "maybe" },
      { ...good, at: "yesterday" },
      { ...good, since: Number.NaN },
      { ...good, text: 5 },
      { ...good, counts: 1 },
      { ...good, to: null },
      { ...good, to: party({ label: 5 as unknown as string }) },
      { ...good, from: { label: "x" } },
      { ...good, re: null },
      { ...good, re: { id: 5 } },
      { ...good, re: { id: "m000001", began: 5 } },
      { ...good, also: [{ id: "m000001", began: {} }] },
      { ...good, also: "m000001" },
      { ...good, wentAt: "now" },
      { ...good, limited: "8" },
      { ...good, reopened: null },
      null,
      "text",
    ];
    fs.writeFileSync(w.file, JSON.stringify([...odd, good]));
    const inbox = w.open();
    expect(inbox.all().map((item) => item.id)).toEqual(["m00000a"]);
    message(w, inbox, "m00000b");
    inbox.flush();
    expect(w.saved()).toHaveLength(odd.length + 2);
  });

  it("a file that can't be read isn't written over", () => {
    const w = two();
    fs.mkdirSync(w.file);
    const inbox = w.open();
    const sent = message(w, inbox, "m000001");
    // They work as ever, in memory.
    inbox.move(sent, "typing");
    expect(inbox.flush()).toBe(true);
    inbox.move(sent, "sent");
    inbox.settle(sent, "answer");
    expect(sent).toMatchObject({ state: "sent", settled: { how: "answer" } });
    expect(fs.statSync(w.file).isDirectory()).toBe(true);
  });
});

describe("letting go", () => {
  it("a settled one goes after a day, an open question stays with its CLI", () => {
    const w = two();
    const update = message(w, w.inbox, "m000001", { kind: "update" });
    const question = message(w, w.inbox, "m000002");
    const waits = message(w, w.inbox, "m000003", { kind: "update" });
    w.inbox.move(update, "sent");
    w.inbox.move(question, "sent");
    w.pass(23 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toHaveLength(3);
    w.pass(2 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([question, waits]);
    // However long: its CLI is still there.
    w.pass(30 * 24 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([question, waits]);
  });

  it("nothing leads back to a CLI that nobody continues in a week, and what is open there isn't lost", () => {
    const w = two();
    message(w, w.inbox, "m000001");
    w.inbox.move(message(w, w.inbox, "m000002"), "sent");
    // Over and done with, so it goes by itself.
    w.inbox.move(message(w, w.inbox, "m000003", { kind: "update" }), "sent");
    // However long ago it was sent: the week is the one its CLI is away.
    w.pass(20 * 24 * HOUR);
    w.inbox.freeze();
    w.live.clear();
    w.start("p3", "r3", "r1");
    let again = w.open();
    again.link(() => null);
    w.pass(6 * 24 * HOUR);
    again.giveUp();
    expect(again.orphans()).toEqual([]);
    // Another start in between doesn't begin the week anew.
    again.flush();
    again = w.open();
    again.link(() => null);
    w.pass(2 * 24 * HOUR);
    again.giveUp();
    expect(again.get("m000001")).toMatchObject({ state: "waiting", from: { ptyId: "p3", runId: "r3" }, to: { label: "Codex", runId: null } });
    expect(again.orphans().map((item) => item.id)).toEqual(["m000002"]);
    again.prune();
    expect(again.all().map((item) => item.id)).toEqual(["m000001", "m000002"]);
  });

  it("a question stays for as long as its answer can still be taken back or get lost, and for a day after that", () => {
    const w = two();
    const question = message(w, w.inbox, "m000001");
    w.inbox.move(question, "sent");
    w.pass(3 * 24 * HOUR);
    const answer = message(w, w.inbox, "m000002", { kind: "answer", from: w.party("p2", "Codex", "codex"), to: w.party("p1", "Claude Code", "claude") });
    w.inbox.settle(question, "answer", answer.id);
    // Neither the time nor the newest 200 count while the answer is in line.
    for (let n = 0; n < 205; n += 1) w.inbox.move(message(w, w.inbox, `me${n.toString(16).padStart(5, "0")}`, { kind: "update" }), "sent");
    w.pass(2 * 24 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([question, answer]);
    expect(w.inbox.unsettle(answer.id)).toEqual([question]);
    w.inbox.settle(question, "answer", answer.id);
    w.inbox.move(answer, "sent");
    w.pass(23 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([question, answer]);
    w.pass(2 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([]);
  });

  it("one that was cut off stays until its CLI's log can say what became of it, or that CLI isn't coming back", () => {
    const w = two();
    w.inbox.move(message(w, w.inbox, "m000001", { kind: "update" }), "typing");
    w.inbox.freeze();
    w.live.clear();
    // Over a long weekend.
    w.pass(4 * 24 * HOUR);
    const again = w.open();
    expect(again.all()).toMatchObject([{ id: "m000001", state: "unconfirmed", why: CUT_OFF }]);
    w.pass(6 * 24 * HOUR);
    again.giveUp();
    again.prune();
    expect(again.all()).toHaveLength(1);
    w.pass(2 * 24 * HOUR);
    again.giveUp();
    again.prune();
    expect(again.all()).toEqual([]);
  });

  it("only the newest 200 settled ones stay", () => {
    const w = two();
    const waits = message(w, w.inbox, "mffffff");
    for (let n = 0; n < 205; n += 1) w.inbox.move(message(w, w.inbox, `m${n.toString(16).padStart(6, "0")}`, { kind: "update" }), "sent");
    w.inbox.prune();
    expect(w.inbox.all()).toHaveLength(201);
    expect(w.inbox.all()[0]).toBe(waits);
    expect(w.inbox.get("m000004")).toBeNull();
    expect(w.inbox.get("m000005")).not.toBeNull();
  });

  it("a question that was open for long is one of the newest once it has its answer", () => {
    const w = two();
    const question = message(w, w.inbox, "mffffff");
    w.inbox.move(question, "sent");
    for (let n = 0; n < 205; n += 1) w.inbox.move(message(w, w.inbox, `m${n.toString(16).padStart(6, "0")}`, { kind: "update" }), "sent");
    w.pass(HOUR);
    w.inbox.settle(question, "answer");
    w.inbox.prune();
    expect(w.inbox.all()).toHaveLength(200);
    expect(w.inbox.all()[0]).toBe(question);
  });

  it("a question stays for as long as its answer waits to go in: it is open again if that is taken back", () => {
    const w = two();
    const question = message(w, w.inbox, "m000001");
    w.inbox.move(question, "sent");
    const answer = message(w, w.inbox, "m000002", { kind: "answer", from: question.to, to: question.from!, re: { id: question.id } });
    w.inbox.settle(question, "answer", answer.id);
    w.pass(48 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([question, answer]);
    w.inbox.move(answer, "withdrawn");
    expect(w.inbox.unsettle(answer.id)).toEqual([question]);
    w.inbox.settle(question, "answer", answer.id);
    w.pass(25 * HOUR);
    w.inbox.prune();
    expect(w.inbox.all()).toEqual([]);
  });
});

describe("two ends of messages", () => {
  it("are the same CLI by their terminal, by the run to continue, or by the terminal both have closed in", () => {
    const [here, there] = [party({ ptyId: "p1", runId: "r1" }), party({ ptyId: "p2", runId: "r1" })];
    expect(isSame(here, { ...here, label: "Renamed", runId: "r9" })).toBe(true);
    expect(isSame(here, there)).toBe(false);
    expect(isSame(here, party({ runId: "r1" }))).toBe(false);
    expect(isSame(party({ runId: "r1" }), party({ runId: "r1", handle: "codex-2" }))).toBe(true);
    const closed = party({ runId: null, was: "p2" });
    expect(isSame(closed, { ...closed })).toBe(true);
    expect(isSame(closed, party({ runId: null, was: "p3" }))).toBe(false);
    // Nothing says that these are the same.
    expect(isSame(party({ runId: null }), party({ runId: null }))).toBe(false);
    expect([isSame(null, null), isSame(null, here), isSame(here, null)]).toEqual([true, false, false]);
  });
});
