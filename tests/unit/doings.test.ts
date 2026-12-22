import { describe, expect, it, vi } from "vitest";
import { belowMessages } from "../../src/core/agent-talk.js";
import { withoutClocks } from "../../src/core/doing-text.js";
import { Doings, type CliState } from "../../src/core/service/messages-doing.js";
import { Roster } from "../../src/core/service/messages-who.js";
import { STUCK_AFTER_MS, type Doing, type Wait } from "../../src/shared/waits.js";
import { fakeClis, type CliKind, type StartOptions } from "./fixtures/fake-clis.js";

// What VibeForge takes a CLI to be doing, read off modelled CLIs (e2e/standins/cli-model.cjs) as
// their screens, their logs and their own reports go through a turn.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

async function world(kind: CliKind = "claude", options: StartOptions = {}) {
  const w = fakeClis();
  const { svc } = w.ctx;
  const waits: Wait[] = [];
  const wrote = new Map<string, number>();
  const heard: Array<[Doing, Doing]> = [];
  const typed: string[] = [];
  const doings = new Doings(svc, new Roster(svc), {
    waits: () => waits,
    wroteAt: (runId) => wrote.get(runId) ?? null,
    belowMessages: (_ptyId, screen) => belowMessages(screen, typed),
    wroteTo: () => typed.length > 0,
    changed: (_ptyId, now, before) => heard.push([before, now.doing]),
  });
  const { pty, cli } = await w.start(kind, options);
  // Before it has drawn anything.
  await doings.look();
  /** Time passes, and it is looked at as it is in the app: once a minute while it works, and when its activity changes. */
  const pass = async (ms: number) => {
    for (let left = ms; left > 0; left -= MINUTE) {
      await w.pass(Math.min(left, MINUTE));
      await doings.look();
    }
  };
  await pass(6 * SECOND);
  const now = (): CliState => doings.of(pty)!;
  const begin = async (text = "Build it.") => {
    w.type(pty, `${text}\r`);
    doings.given(pty);
    await pass(3 * SECOND);
  };
  return { ...w, svc, pty, cli, waits, wrote, typed, heard, doings, now, pass, begin };
}

const asks = (from: string, to: string, since: number, held = false): Wait => ({ id: "m1a2b3c", from, to, kind: "question", since, began: "Which port?", onItsWay: false, held, stalled: false });

describe.each(["claude", "codex", "agy"] as const)("what %s is doing", (kind) => {
  it("goes from ready to working to finished", async () => {
    const { cli, now, pass, begin, heard, clock } = await world(kind, { steps: 2 });
    expect(now()).toMatchObject({ doing: "ready", prompt: null, background: 0 });
    await begin();
    expect(now().doing).toBe("working");
    const began = now().since;
    await pass(5 * MINUTE);
    expect(now()).toMatchObject({ doing: "working", since: began });
    while (cli.state.working) cli.step();
    await pass(10 * SECOND);
    expect(now().doing).toBe("finished");
    expect(clock.now().getTime() - now().since).toBeLessThan(11 * SECOND);
    expect(heard).toEqual([["ready", "working"], ["working", "finished"]]);
  });

  it("is ready, not finished, when all it did was to draw its first screen", async () => {
    const { svc, pty, now, pass } = await world(kind);
    svc.onPtyActivity(pty, true);
    await pass(4 * SECOND);
    expect(now().doing).toBe("working");
    svc.onPtyActivity(pty, false);
    await pass(SECOND);
    expect(now().doing).toBe("ready");
  });

  it("needs the person while an approval prompt is open, and says which", async () => {
    const { cli, now, pass, begin } = await world(kind, { steps: 4 });
    await begin();
    cli.show("approval");
    await pass(10 * SECOND);
    expect(now().doing).toBe("needsYou");
    expect(now().prompt).toBeTruthy();
    cli.show(null);
    await pass(5 * SECOND);
    expect(now()).toMatchObject({ doing: "working", prompt: null });
  });

  it("has finished when its answer only reads like a prompt: its input box is open under it", async () => {
    const { cli, now, pass, begin } = await world(kind, { steps: 1, say: "The tests pass.\nDo you want to proceed? (y/n)" });
    await begin();
    while (cli.state.working) cli.step();
    await pass(10 * SECOND);
    expect(cli.screen().rows.join("\n")).toContain("Do you want to proceed? (y/n)");
    expect(now()).toMatchObject({ doing: "finished", prompt: null });
  });

  it("has work in the background when its turn is over and its commands still run", async () => {
    const { cli, now, pass, begin } = await world(kind, { steps: 2 });
    await begin();
    cli.background(2);
    while (cli.state.working) cli.step();
    await pass(10 * SECOND);
    expect(now()).toMatchObject({ doing: "background", background: 2 });
    // Once they end, Claude Code and Antigravity CLI go on by themselves; Codex doesn't.
    cli.background(0);
    await pass(10 * SECOND);
    expect(now().doing).toBe(kind === "codex" ? "finished" : "working");
    while (cli.state.working) cli.step();
    await pass(MINUTE);
    expect(now()).toMatchObject({ doing: "finished", background: 0 });
  });

  it("is stuck when its turn shows nothing new for a long time, whatever its clock says", async () => {
    const { cli, now, pass, begin, clock } = await world(kind, { steps: 9 });
    await begin();
    await pass(STUCK_AFTER_MS + 2 * MINUTE);
    expect(now().doing).toBe("stuck");
    // Since anything last came of it.
    expect(clock.now().getTime() - now().since).toBeGreaterThanOrEqual(STUCK_AFTER_MS);
    cli.step();
    await pass(MINUTE);
    expect(now().doing).toBe("working");
  });
});

describe("what a CLI is doing whose input box VibeForge can't read", () => {
  /** A quiet CLI with this on its screen, which says nothing about itself. */
  async function shows(screen: string, message = "") {
    const w = await world("claude", { steps: 1 });
    await w.begin();
    while (w.cli.state.working) w.cli.step();
    await w.pass(10 * SECOND);
    w.ctx.host.look = undefined;
    w.ctx.host.screen = async () => screen;
    w.svc.live.get(w.pty)!.status = null;
    if (message) w.typed.push(message);
    await w.doings.look();
    return w.now();
  }

  it("needs the person for a question with its choices, for a menu, and for a sign-in", async () => {
    await expect(shows("Run rm -r build?\nDo you want to proceed? (y/n)")).resolves.toMatchObject({ doing: "needsYou", prompt: "Do you want to proceed?" });
    await expect(shows("A new version is out.\n  1. Skip\n› 2. Update now")).resolves.toMatchObject({ doing: "needsYou", prompt: "2. Update now" });
    await expect(shows("Please run /login")).resolves.toMatchObject({ doing: "needsYou", prompt: "Please run /login" });
  });

  it("doesn't take the words of a message for its own question", async () => {
    const message = "[Question m4f2a91 from Codex, sent through VibeForge]\nIs the build folder safe to clear? Do you want to proceed? (y/n)";
    await expect(shows(`> ${message}\n\nYes, it only has build output.`, message)).resolves.toMatchObject({ doing: "finished", prompt: null });
    await expect(shows(`> ${message}\n\nRun rm -r build?\nAllow this command? (y/n)`, message)).resolves.toMatchObject({ doing: "needsYou" });
  });
});

describe("what a CLI is doing", () => {
  it("isn't stuck while its log grows, also when its screen stands still", async () => {
    const { svc, pty, now, pass, begin, wrote, clock } = await world("claude", { steps: 9 });
    await begin();
    for (let n = 0; n < 5; n += 1) {
      wrote.set(svc.live.get(pty)!.runId!, clock.now().getTime());
      await pass(10 * MINUTE);
      expect(now().doing).toBe("working");
    }
  });

  it("isn't stuck right after the computer slept in the middle of its turn", async () => {
    const { pty, type, now, pass, clock } = await world("claude", { steps: 9 });
    type(pty, "Build it.\r");
    await pass(3 * SECOND);
    clock.pass(3 * HOUR);
    expect(now().doing).toBe("working");
    await pass(MINUTE);
    expect(now().doing).toBe("working");
    // From then on it is as with any other.
    await pass(STUCK_AFTER_MS);
    expect(now().doing).toBe("stuck");
  });

  it("waits once its turn is over with a question open, or while it holds its turn open for one", async () => {
    const { pty, cli, now, pass, begin, waits, clock } = await world("claude", { steps: 3 });
    await begin();
    const since = clock.now().getTime();
    waits.push(asks(pty, "pty-other", since));
    expect(now().doing).toBe("working");
    waits[0].held = true;
    expect(now()).toMatchObject({ doing: "waiting", since });
    waits[0].held = false;
    while (cli.state.working) cli.step();
    await pass(10 * SECOND);
    expect(now()).toMatchObject({ doing: "waiting", since });
    waits.pop();
    expect(now().doing).toBe("finished");
  });

  it("has at least one command left when it is quiet and says it works, though its screen counts none", async () => {
    const { svc, pty, cli, now, pass, begin } = await world("agy", { steps: 1 });
    await begin();
    while (cli.state.working) cli.step();
    svc.live.get(pty)!.status = { state: "working" };
    await pass(10 * SECOND);
    expect(now()).toMatchObject({ doing: "background", background: 1 });
  });

  it("has left no command running when it says it works a moment before its screen moves: a turn begins", async () => {
    const { svc, pty, cli, now, pass, begin, heard } = await world("claude", { steps: 1 });
    await begin();
    while (cli.state.working) cli.step();
    await pass(10 * SECOND);
    heard.length = 0;
    svc.live.set(pty, { ...svc.live.get(pty)!, status: { state: "working" } });
    expect(now()).toMatchObject({ doing: "finished", background: 0 });
    await pass(SECOND);
    expect(now()).toMatchObject({ doing: "finished", background: 0 });
    svc.live.set(pty, { ...svc.live.get(pty)!, working: true });
    expect(now().doing).toBe("working");
    expect(heard).toEqual([["finished", "working"]]);
  });

  it("is looked at again every minute while it can change without a sign, and not after that", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const { ctx, svc, pty, cli, doings, begin, now } = await world("claude", { steps: 1 });
      await begin();
      cli.show("approval");
      svc.live.set(pty, { ...svc.live.get(pty)!, working: false });
      await doings.look([pty]);
      expect(now().doing).toBe("needsYou");
      // The prompt goes away, and nothing of that reaches VibeForge.
      cli.show(null);
      svc.live.get(pty)!.status = { state: "idle" };
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(() => expect(now().doing).toBe("finished"));
      const looks = vi.spyOn(ctx.host, "look");
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(looks).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("is another one's when that is started in the same terminal", async () => {
    const { ctx, svc, pty, cli, now, pass, begin } = await world("claude", { shell: true, steps: 1 });
    await begin();
    while (cli.state.working) cli.step();
    await pass(10 * SECOND);
    expect(now().doing).toBe("finished");
    svc.live.set(pty, { ...svc.live.get(pty)!, programEngineId: "codex", cliSince: ctx.host.look ? new Date(Date.now()).toISOString() : null, quietAt: null, working: false, status: null });
    expect(now().doing).toBe("ready");
  });

  describe("that a person types into a shell", () => {
    /** Its command line takes the shell's foreground, and it is busy for a while: before that is known, or from then on. */
    async function typed(argv: string[], busy: "before" | "after") {
      const { ctx, workspace, pass } = fakeClis();
      const { svc } = ctx;
      const { ptyId } = await svc.startShell({ workspaceId: workspace.id });
      svc.onHumanInput(ptyId, `${argv.join(" ")}\r`);
      if (busy === "before") svc.onPtyActivity(ptyId, true);
      svc.onPtyProgram(ptyId, argv, ctx.place);
      if (busy === "after") svc.onPtyActivity(ptyId, true);
      await pass(10 * SECOND);
      svc.onPtyActivity(ptyId, false);
      await pass(SECOND);
      return svc["messages"].doing(ptyId)?.doing;
    }

    it.each(["before", "after"] as const)("is ready when it only started (busy %s it is known)", async (busy) => {
      await expect(typed(["claude"], busy)).resolves.toBe("ready");
      await expect(typed(["claude", "--continue"], busy)).resolves.toBe("ready");
    });

    it.each(["before", "after"] as const)("has finished when it was started with something to do (busy %s it is known)", async (busy) => {
      await expect(typed(["claude", "Fix the search"], busy)).resolves.toBe("finished");
      await expect(typed(["node", "/usr/bin/codex", "Fix the search"], busy)).resolves.toBe("finished");
    });
  });

  it("is nothing for a shell, or a terminal that has ended", async () => {
    const { ctx, svc, pty, doings } = await world();
    const { ptyId } = await svc.startShell({ workspaceId: null } as never).catch(() => ({ ptyId: "none" }));
    expect(doings.of(ptyId)).toBeNull();
    await ctx.exit(pty);
    expect(doings.of(pty)).toBeNull();
    await doings.look();
    doings.close();
    await doings.look();
  });
});

describe("a screen without its clocks", () => {
  it("stays the same while only time passes, and changes when something comes of it", () => {
    const screen = (time: string, spinner: string, tokens: string, line = "") => `● Bash(npm test)\n  ⎿  Running… (${time})\n${line}\n${spinner} Drizzling… (${time} · ↓ ${tokens} tokens)\n  Tip: Use /btw to ask`;
    const before = withoutClocks(screen("12s", "·", "2640"));
    expect(withoutClocks(screen("3m 4s", "✶", "2640").replace("/btw", "/rewind"))).toBe(before);
    expect(withoutClocks(screen("1h 2m", "✽", "2640"))).toBe(before);
    expect(withoutClocks(screen("3m 4s", "✶", "2911"))).not.toBe(before);
    expect(withoutClocks(screen("3m 4s", "✶", "2640", "PASS tests/a.test.ts"))).not.toBe(before);
    expect(withoutClocks("⣾  Running command... 7s")).toBe(withoutClocks("⣽  Running command... 12m 30s"));
    expect(withoutClocks("• Working (12m 34s • esc to interrupt)")).toBe(withoutClocks("◦ Working (4s • esc to interrupt)"));
  });
});
