import { beforeEach, describe, expect, it } from "vitest";
import { buildDesk } from "../../src/core/companion.js";
import type { DoingView } from "../../src/shared/waits.js";
import { attentionMarks, resetAttention, trackLive, type Looking } from "../../src/ui/attention.js";
import { idOf, KINDS, MINUTE, SECOND, world, type Terminal } from "./fixtures/message-world.js";
import { tempDir } from "./fixtures/service-harness.js";

// A CLI that asked something and ended its turn, from the core's own list of sessions to the mark
// in the window and the state on the phone: quiet while the answer comes by itself, and heard once
// when only a person gets it going.

type Watched = Pick<Awaited<ReturnType<typeof world>>, "svc" | "clock" | "pass">;

/** The window and the phone, which look every second. */
function watched(w: Watched) {
  const heard: string[] = [];
  let looking: Looking | null = null;
  const nowMs = () => w.clock.now().getTime();
  const look = () => {
    for (const mark of trackLive(w.svc.liveForView(), looking, nowMs())) heard.push(`${mark.ptyId}:${mark.attention}`);
  };
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= SECOND) {
      await w.pass(SECOND);
      look();
    }
  };
  const finish = async ({ cli }: Terminal) => {
    for (let n = 0; n < 60 && cli.state.working; n += 1) {
      cli.step();
      await pass(SECOND);
    }
    await pass(8 * SECOND);
  };
  /** A person has the CLI in this terminal in front of them for a moment. */
  const visit = (one: Terminal) => {
    looking = { ptys: new Set([one.pty]), chatId: null, workspaceId: null, taskId: null };
    look();
    looking = null;
  };
  const doing = (one: Terminal): DoingView => w.svc.liveForView().find((session) => session.ptyId === one.pty)!.doing!;
  const onPhone = (one: Terminal) => {
    const desk = buildDesk({ live: w.svc.liveForView(), recent: [], nudges: [], workspaces: w.svc.listWorkspaces().workspaces, agents: [], engines: [], now: nowMs() });
    return desk.workspaces.flatMap((workspace) => workspace.sessions).find((session) => session.ptyId === one.pty)?.state;
  };
  const marked = (one: Terminal) => attentionMarks().get(one.pty)?.attention ?? null;
  /** How often it was heard that this one waits. */
  const times = (one: Terminal) => heard.filter((news) => news === `${one.pty}:waiting`).length;
  return { pass, finish, visit, doing, onPhone, marked, times };
}

/** One has asked the other, in a long turn, and has ended its own. */
async function asked(kind: (typeof KINDS)[number], steps = 9) {
  const w = await world(kind, { steps });
  const v = watched(w);
  await w.busy();
  w.type(w.asker.pty, "Ask about the port, then tell me.\r");
  await v.pass(3 * SECOND);
  const id = idOf(await w.tell("Which port does the API use?"));
  await v.pass(5 * SECOND);
  // The command that ran ends, and the question is read.
  w.cli.cli.step();
  await v.finish(w.asker);
  return { ...w, ...v, id };
}

beforeEach(resetAttention);

describe.each(KINDS)("a CLI that asked %s something and ended its turn", (kind) => {
  it("is quiet until its answer has come and it has gone on with that", async () => {
    const w = await asked(kind);
    await w.pass(20 * MINUTE);
    expect([w.marked(w.asker), w.onPhone(w.asker), w.times(w.asker)]).toEqual([null, "working", 0]);
    await w.between(w.cli, w.asker, "Port 4173.", { re: w.id });
    await w.pass(5 * SECOND);
    await w.finish(w.asker);
    await w.pass(MINUTE);
    expect([w.marked(w.asker), w.onPhone(w.asker), w.times(w.asker)]).toEqual(["waiting", "waiting", 1]);
  });

  it("is heard again once that one was stopped and gives no answer, and so is the end of a later job", async () => {
    const w = await asked(kind);
    w.cli.cli.interrupt();
    await w.pass(MINUTE);
    // It was told not to count on an answer, and has ended the turn it had with that.
    expect(w.asker.cli.received.some(({ text }) => text.includes(w.id) && /without answering/.test(text))).toBe(true);
    await w.finish(w.asker);
    await w.pass(MINUTE);
    expect(w.doing(w.asker)).toMatchObject({ doing: "waiting", waitsFor: [{ id: w.id, stalled: true }] });
    expect([w.marked(w.asker), w.onPhone(w.asker), w.times(w.asker)]).toEqual(["waiting", "waiting", 1]);
    w.visit(w.asker);
    expect(w.marked(w.asker)).toBeNull();
    w.type(w.asker.pty, "Then write the README.\r");
    await w.pass(3 * SECOND);
    expect(w.onPhone(w.asker)).toBe("working");
    await w.finish(w.asker);
    expect([w.marked(w.asker), w.onPhone(w.asker), w.times(w.asker)]).toEqual(["waiting", "waiting", 2]);
  });
});

describe("a CLI whose question waits for a person", () => {
  it("is marked when unsent words lie in the other one's prompt, not while they are being typed", async () => {
    const w = await world("codex");
    const v = watched(w);
    w.type(w.cli.pty, "also please");
    w.type(w.asker.pty, "Ask about the port, then tell me.\r");
    await v.pass(3 * SECOND);
    idOf(await w.tell("Which port does the API use?"));
    await v.finish(w.asker);
    expect(v.doing(w.asker)).toMatchObject({ doing: "waiting", waitsFor: [{ name: "Codex" }] });
    expect([v.marked(w.asker), v.onPhone(w.asker)]).toEqual([null, "working"]);
    // Nothing else goes on: the window has to be told that it has come to that.
    let told = 0;
    const off = w.svc.onChange(() => (told += 1));
    await v.pass(2 * MINUTE);
    off();
    expect(told).toBeGreaterThan(0);
    expect([v.marked(w.asker), v.onPhone(w.asker), v.times(w.asker)]).toEqual(["waiting", "waiting", 1]);
    w.type(w.cli.pty, " run the tests.\r");
    await v.pass(5 * SECOND);
    expect([v.marked(w.asker), v.onPhone(w.asker)]).toEqual([null, "working"]);
  });

  it("is marked when it is the first message to another workspace", async () => {
    const w = await world("claude");
    const v = watched(w);
    const other = await w.add("codex", { open: { workspaceId: w.svc.addWorkspace(tempDir()).workspaces.at(-1)!.id } });
    w.type(w.asker.pty, "Ask about the port, then tell me.\r");
    await v.pass(3 * SECOND);
    await w.between(w.asker, other, "Which port does the API use?");
    await v.finish(w.asker);
    expect([v.marked(w.asker), v.onPhone(w.asker), v.times(w.asker)]).toEqual(["waiting", "waiting", 1]);
    expect(v.doing(w.asker).waitsFor).toMatchObject([{ name: "Codex", stalled: true }]);
  });
});

it("keeps the name of a CLI that has just closed, until its question is closed too", async () => {
  const w = await asked("codex");
  const back = w.quit(w.cli.pty);
  expect(w.doing(w.asker).waitsFor).toMatchObject([{ name: "Codex", at: w.cli.pty }]);
  await back;
  await w.pass(5 * SECOND);
  expect(w.doing(w.asker).waitsFor).toEqual([]);
});
