import { describe, expect, it, vi } from "vitest";
import type { MaestroNote } from "../../src/shared/orchestrator.js";
import { STUCK_AFTER_MS, VIBY, type DoingView } from "../../src/shared/waits.js";
import { idOf, MINUTE, SECOND, world, type MessageWorld, type Terminal } from "./fixtures/message-world.js";
import { tempDir } from "./fixtures/service-harness.js";

// Who waits for whom, and what each CLI is doing: the same in the window, in `vibeforge who`, in
// what Viby's planner is told, and in Viby's notes. The CLIs are models of the real ones.

const doing = (w: MessageWorld, one: Terminal): DoingView => w.svc.liveForView().find((session) => session.ptyId === one.pty)!.doing!;
const stateOf = (w: MessageWorld, one: Terminal) => w.svc.whoIsHere(null).clis.find((cli) => cli.handle === one.handle)!.state;

/** Two CLIs in different workspaces that have each asked the other something: the first words between those wait for a person, so neither goes on. */
async function circle() {
  const w = await world("claude");
  const other = await w.add("codex", { open: { workspaceId: w.svc.addWorkspace(tempDir()).workspaces.at(-1)!.id } });
  const first = idOf(await w.between(w.asker, other, "Which port does the server use?"));
  await w.pass(12 * MINUTE);
  const second = idOf(await w.between(other, w.asker, "Where does the server's port come from?"));
  await w.pass(MINUTE);
  return { ...w, other, first, second };
}

describe("who waits for whom", () => {
  it("is on both panes while a question is open, and gone once it is answered", async () => {
    const w = await world("codex", { steps: 9 });
    await w.busy();
    const id = idOf(await w.tell("Which port does the API use?"));
    await w.pass(12 * MINUTE);
    const asked = { id, since: expect.any(Number), began: "Which port does the API use?" };
    expect(doing(w, w.asker)).toMatchObject({ doing: "waiting", waitsFor: [{ ...asked, name: "Codex", at: w.cli.pty }], waitedOnBy: [], ring: [] });
    expect(doing(w, w.cli)).toMatchObject({ doing: "working", waitsFor: [], waitedOnBy: [{ ...asked, name: "Claude Code", at: w.asker.pty }] });
    // Since it asked, not since its screen went quiet.
    expect(w.clock.now().getTime() - doing(w, w.asker).since).toBeGreaterThanOrEqual(12 * MINUTE);

    await w.between(w.cli, w.asker, "4000.", { re: id });
    await w.pass(5 * SECOND);
    expect(doing(w, w.cli).waitedOnBy).toEqual([]);
    expect(doing(w, w.asker).waitsFor).toEqual([]);
  });

  it("is told by `vibeforge who`, with a question's words only for the two it is between", async () => {
    const w = await world("codex", { steps: 9 });
    const third = await w.add("agy");
    await w.busy();
    const id = idOf(await w.tell("Which port does the API use?"));
    await w.pass(12 * MINUTE);
    const line = `claude has waited 12 minutes for codex (${id})`;
    expect(w.svc.whoIsHere(w.cli.pty)).toMatchObject({
      you: "codex",
      clis: [
        { handle: "claude", state: "waits for an answer for 12 minutes", you: false },
        { handle: "codex", state: "working for 12 minutes", you: true },
        { handle: "agy", state: "ready, nothing asked of it yet" },
      ],
      waits: [`${line}: "Which port does the API use?"`],
    });
    expect(w.svc.whoIsHere(w.asker.pty).waits).toEqual([`${line}: "Which port does the API use?"`]);
    expect(w.svc.whoIsHere(third.pty).waits).toEqual([line]);
    expect(w.svc.whoIsHere(null).waits).toEqual([line]);
  });

  it("names two that wait on each other, since nobody but a person gets them going again", async () => {
    const w = await circle();
    expect(doing(w, w.asker)).toMatchObject({ doing: "waiting", ring: ["Codex"] });
    expect(doing(w, w.other)).toMatchObject({ doing: "waiting", ring: ["Claude Code"] });
    expect(w.svc.whoIsHere(null).waits.at(-1)).toBe("claude waits for codex, codex waits for claude");
    // The person lets both go in, and the circle is over.
    w.svc.sendMessageNow(w.first);
    w.svc.sendMessageNow(w.second);
    await w.pass(5 * SECOND);
    expect(doing(w, w.asker).ring).toEqual([]);
    expect(w.svc.whoIsHere(null).waits).toHaveLength(2);
  });

  it("counts a question to Viby as well", async () => {
    const w = await world("claude");
    w.svc.orchestrator.crew.connect(w.cli.pty, "Build the search page.");
    const gone = new AbortController();
    const asked = w.svc.orchestrator.crew.receive(w.cli.pty, "ask", "Should the list be sorted by date?", MINUTE, gone.signal);
    await vi.waitFor(() => expect(doing(w, w.cli).waitsFor).toMatchObject([{ name: "Viby", at: VIBY, began: "Should the list be sorted by date?" }]));
    gone.abort();
    await asked;
    await w.pass(3 * MINUTE);
    expect(doing(w, w.cli).doing).toBe("waiting");
    expect(w.svc.whoIsHere(null).waits).toEqual([expect.stringMatching(/^claude-2 has waited 3 minutes for Viby \(m\w{6}\)$/)]);
  });
});

describe("what a CLI is doing", () => {
  it("tells a finished turn from one that left commands running, and from one that is stuck", async () => {
    const w = await world("claude", { steps: 3 });
    await w.busy();
    // The clock alone doesn't tell: only a look at its screen each minute does.
    for (let at = 0; at < STUCK_AFTER_MS + 2 * MINUTE; at += MINUTE) {
      await w.pass(MINUTE);
      await w.svc["messages"].look();
    }
    expect(doing(w, w.cli).doing).toBe("stuck");
    expect(stateOf(w, w.cli)).toMatch(/^in a turn that has shown nothing new for 2\d minutes, maybe stuck$/);
    w.cli.cli.background(2);
    await w.finish();
    expect(doing(w, w.cli)).toMatchObject({ doing: "background", background: 2 });
    expect(stateOf(w, w.cli)).toBe("its turn is over, 2 commands it started still run");
    w.cli.cli.background(0);
    await w.finish();
    await w.pass(5 * MINUTE);
    expect(stateOf(w, w.cli)).toBe("finished its turn 5 minutes ago");
  });

  it("needs its screen to say so: until that is read, a turn isn't over", async () => {
    const w = await world("claude", { steps: 1 });
    await w.busy();
    const { look } = w.ctx.host;
    let read = () => {};
    const reading = new Promise<void>((resolve) => (read = resolve));
    w.ctx.host.look = async (pty) => {
      await reading;
      return look!(pty);
    };
    w.cli.cli.step();
    await w.pass(5 * SECOND);
    expect(w.svc.live.get(w.cli.pty)!.working).toBe(false);
    expect(doing(w, w.cli).doing).toBe("working");
    read();
    await vi.waitFor(() => expect(doing(w, w.cli).doing).toBe("finished"));
  });
});

describe("what Viby says about a CLI it started", () => {
  const notes = (w: MessageWorld): MaestroNote[] => w.svc.orchestratorView().turns.flatMap((turn) => (turn.note ? [turn.note] : []));
  /** One that Viby started, a minute into its turn. */
  async function started(steps = 3) {
    const w = await world("claude", { steps });
    w.svc.live.get(w.cli.pty)!.orchestrated = true;
    await w.busy();
    await w.pass(MINUTE);
    return w;
  }

  it("is that its turn is over, and how many of its commands still run", async () => {
    const w = await started();
    w.cli.cli.background(2);
    await w.finish();
    await vi.waitFor(() => expect(notes(w)).toMatchObject([{ kind: "finished", background: 2 }]));
  });

  it("isn't that it finished while an approval is open", async () => {
    const w = await started();
    w.cli.cli.show("approval");
    await w.pass(10 * SECOND);
    await vi.waitFor(() => expect(notes(w)).toMatchObject([{ kind: "waiting", reply: expect.stringContaining("Do you want to proceed?") }]));
  });

  it("is nothing while it waits for another CLI, and one word once its work is done", async () => {
    const w = await started(1);
    const other = await w.add("codex", { steps: 9 });
    w.type(other.pty, "Build the API.\r");
    await w.pass(3 * SECOND);
    const id = idOf(await w.between(w.cli, other, "Which port does the API use?"));
    await w.finish();
    await w.pass(2 * MINUTE);
    expect(doing(w, w.cli).doing).toBe("waiting");
    expect(notes(w)).toEqual([]);

    await w.between(other, w.cli, "4000.", { re: id });
    await w.pass(3 * SECOND);
    await w.finish();
    await vi.waitFor(() => expect(notes(w)).toMatchObject([{ kind: "finished" }]));
    expect(notes(w)[0].background).toBeUndefined();
  });

  it("is that it finished once nobody counts on the answer any more", async () => {
    const w = await started(1);
    const other = await w.add("codex", { steps: 9 });
    w.type(other.pty, "Build the API.\r");
    await w.pass(3 * SECOND);
    const id = idOf(await w.between(w.cli, other, "Which port does the API use?"));
    await w.finish();
    other.cli.step();
    await w.pass(3 * SECOND);
    other.cli.interrupt();
    await w.pass(2 * MINUTE);
    expect(w.cli.cli.state.working).toBe(true);
    await w.finish();
    expect(doing(w, w.cli)).toMatchObject({ doing: "waiting", waitsFor: [{ id }] });
    await vi.waitFor(() => expect(notes(w)).toMatchObject([{ kind: "finished" }]));
  });
});

describe("a step of Viby's plan that follows on from a CLI's work", () => {
  it("waits until that CLI has the answer it asked for, and is done with it", async () => {
    const w = await world("codex", { steps: 1 });
    const third = await w.add("agy", { steps: 9 });
    const { orchestrator } = w.svc;
    orchestrator.chainSettleMs = 5;
    w.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "go", projectsFolder: "" } });
    const plan = { say: "Codex first.", steps: [{ kind: "tell", target: w.cli.pty, prompt: "Move the API to another port." }, { kind: "tell", target: w.asker.pty, prompt: "Write the changelog.", after: true }] };
    orchestrator.runner = async () => ({ code: 0, stdout: JSON.stringify({ structured_output: plan }), stderr: "", timedOut: false });
    await w.svc.orchestratorAsk("Have codex move the port, and claude write the changelog after that.");
    const turn = () => w.svc.orchestratorView().turns.findLast((one) => one.steps?.length)!;
    void w.svc.orchestratorRun(turn().id);
    await vi.waitFor(() => expect(turn().steps![0].state).toBe("done"));
    await w.pass(3 * SECOND);
    expect(w.cli.cli.state.working).toBe(true);
    const id = idOf(await w.between(w.cli, third, "Which port is free?"));
    await w.finish();
    expect(doing(w, w.cli).doing).toBe("waiting");
    // Several looks later it still waits.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(turn().steps![1].state).toBe("planned");

    await w.between(third, w.cli, "4100.", { re: id });
    await w.pass(3 * SECOND);
    expect(w.cli.cli.state.working).toBe(true);
    await w.finish();
    await vi.waitFor(() => expect(turn().steps![1].state).toBe("done"));
  });

  it("gives the same message to several CLIs at once then, not to one after another", async () => {
    const w = await world("codex", { steps: 1 });
    const third = await w.add("agy", { steps: 9 });
    const { orchestrator } = w.svc;
    orchestrator.chainSettleMs = 5;
    w.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "go", projectsFolder: "" } });
    const plan = { say: "Codex first.", steps: [{ kind: "tell", target: w.cli.pty, prompt: "Move the API to another port." }, { kind: "tell", target: w.asker.pty, agents: [third.pty], prompt: "Use the other port.", after: true }] };
    orchestrator.runner = async () => ({ code: 0, stdout: JSON.stringify({ structured_output: plan }), stderr: "", timedOut: false });
    await w.svc.orchestratorAsk("Have codex move the API to another port, and tell the others to use the other port after that.");
    const turn = () => w.svc.orchestratorView().turns.findLast((one) => one.steps?.length)!;
    void w.svc.orchestratorRun(turn().id);
    await vi.waitFor(() => expect(turn().steps![0].state).toBe("done"));
    await w.pass(3 * SECOND);
    expect(turn().steps!.map(({ state }) => state)).toEqual(["done", "planned", "planned"]);
    await w.finish();
    await vi.waitFor(() => expect(turn().steps!.map(({ state }) => state)).toEqual(["done", "done", "done"]));
    // The first of them is still at work on it.
    await w.pass(3 * SECOND);
    expect(w.asker.cli.state.working).toBe(true);
  });
});

describe("what Viby's planner is told", () => {
  it("is what each CLI is doing, for how long, and who waits in a circle", async () => {
    const w = await circle();
    const third = await w.add("claude", { steps: 1 });
    w.type(third.pty, "Tidy up.\r");
    await w.pass(3 * SECOND);
    third.cli.background(1);
    await w.finish(third);
    w.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "go", projectsFolder: "" } });
    const told: string[] = [];
    w.svc.orchestrator.runner = async (argv) => {
      told.push(argv.join("\n"));
      return { code: 0, stdout: JSON.stringify({ structured_output: { say: "They wait for each other.", steps: [] } }), stderr: "", timedOut: false };
    };
    w.svc.orchestratorAsk("How is it going with the port?");
    await vi.waitFor(() => expect(told).toHaveLength(1));
    const at = (one: Terminal) => told[0].split("\n").find((line) => line.startsWith(`- ${one.pty}:`));
    expect(at(w.asker)).toContain("waits for an answer for 13 minutes");
    expect(at(third)).toContain("its turn is over, a command it started still runs");
    const problems = await w.svc.orchestrator.inspect({ id: "s1", kind: "inspect", action: "problems", engineId: "", workspaceId: "", branch: "", prompt: "problems", target: "", asked: "", state: "planned", error: null, ptyId: null, openedWorkspaceId: null });
    expect(problems.details).toMatch(/^Waiting for each other:\n- Claude Code .+ waits for Codex .+, Codex .+ waits for Claude Code /m);
    expect(told[0]).toMatch(/^- They wait in a circle: Claude Code in .+ waits for Codex in .+, Codex in .+ waits for Claude Code in /m);
  });
});
