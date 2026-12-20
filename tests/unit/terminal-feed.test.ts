import { describe, expect, it } from "vitest";
import { type FeedExit, type FeedPorts, type FeedSnapshot, PaneFeed, QUEUE_MAX, SNAPSHOT_TRIES } from "../../src/ui/terminal-feed.js";

// How a pane is fed from its terminal: the snapshot, then newer output, then the exit line.

interface Snapshots {
  /** Each snapshot asked for takes the next answer: a screen, or an error. */
  answers: Array<FeedSnapshot | Error>;
}

function pane({ answers }: Snapshots, opts: { dropOver?: number } = {}) {
  const screen: string[] = [];
  const log: string[] = [];
  const timers: Array<{ run: () => void; ms: number }> = [];
  let busy = false;
  let asks = 0;
  const ports: FeedPorts = {
    write: (data, done) => {
      // A screen that drops what is written while it is busy, as xterm does past its buffer.
      if (busy) throw new Error("write data discarded, use flow control to avoid losing data");
      if (opts.dropOver !== undefined && data.length > opts.dropOver) {
        busy = true;
        throw new Error("write data discarded, use flow control to avoid losing data");
      }
      if (data) screen.push(data);
      // Drawn: told a moment later, as xterm does.
      if (done) queueMicrotask(done);
    },
    reset: () => {
      screen.length = 0;
      log.push("reset");
    },
    snapshot: async () => {
      asks += 1;
      const next = answers.shift() ?? new Error("no snapshot");
      if (next instanceof Error) throw next;
      return next;
    },
    attached: () => log.push("attached"),
    ended: (exit: FeedExit | null) => log.push(exit ? `ended ${exit.exitCode ?? "-"}/${exit.signal ?? "-"}` : "ended"),
    later: (run, ms) => {
      const timer = { run, ms };
      timers.push(timer);
      return () => {
        const at = timers.indexOf(timer);
        if (at >= 0) timers.splice(at, 1);
      };
    },
  };
  const feed = new PaneFeed(ports);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    feed,
    screen,
    log,
    timers,
    asks: () => asks,
    tick,
    /** Runs the timers due, as the window's clock would. */
    async fire() {
      for (const timer of timers.splice(0)) timer.run();
      await tick();
    },
    caughtUp() {
      busy = false;
    },
  };
}

describe("a pane fed from its terminal", () => {
  it("paints the snapshot, then only the output newer than it", async () => {
    const p = pane({ answers: [{ ansi: "SCREEN", seq: 2, alive: true }] });
    p.feed.start();
    p.feed.data({ data: "old", seq: 2 });
    p.feed.data({ data: "new", seq: 3 });
    await p.tick();
    p.feed.data({ data: "later", seq: 4 });
    expect(p.screen).toEqual(["SCREEN", "new", "later"]);
    expect(p.log).toEqual(["attached"]);
  });

  it("shows a terminal that ended just before the pane opened, with its exit line after its output (L-51)", async () => {
    const p = pane({ answers: [{ ansi: "err-42\r\n", seq: 5, alive: false }] });
    p.feed.start();
    p.feed.exited({ exitCode: 3, signal: null });
    await p.tick();
    expect(p.screen).toEqual(["err-42\r\n"]);
    expect(p.log).toEqual(["ended 3/-"]);
    // Nothing later is painted over it.
    p.feed.data({ data: "late", seq: 6 });
    expect(p.screen).toEqual(["err-42\r\n"]);
  });

  it("shows the output that came while it opened when the host no longer had the ended screen", async () => {
    const p = pane({ answers: [{ ansi: "", seq: 0, alive: false }] });
    p.feed.start();
    p.feed.data({ data: "printed", seq: 1 });
    await p.tick();
    expect(p.screen).toEqual(["printed"]);
    expect(p.log).toEqual(["ended"]);
    // The exit heard afterwards still gets its line, once.
    p.feed.exited({ exitCode: null, signal: 9 });
    p.feed.exited({ exitCode: null, signal: 9 });
    expect(p.log).toEqual(["ended", "ended -/9"]);
  });

  it("asks again when a snapshot fails, then shows the output as it comes instead of holding it for ever (L-45)", async () => {
    const p = pane({ answers: Array.from({ length: SNAPSHOT_TRIES }, () => new Error("host busy")) });
    p.feed.start();
    p.feed.data({ data: "one", seq: 1 });
    await p.tick();
    for (let i = 1; i < SNAPSHOT_TRIES; i += 1) {
      expect(p.timers).toHaveLength(1);
      await p.fire();
    }
    expect(p.asks()).toBe(SNAPSHOT_TRIES);
    expect(p.screen).toEqual(["one"]);
    expect(p.log).toEqual(["attached"]);
    p.feed.data({ data: "two", seq: 2 });
    expect(p.screen).toEqual(["one", "two"]);
  });

  it("uses a snapshot that works on a later try", async () => {
    const p = pane({ answers: [new Error("host busy"), { ansi: "SCREEN", seq: 1, alive: true }] });
    p.feed.start();
    await p.tick();
    await p.fire();
    expect(p.screen).toEqual(["SCREEN"]);
    expect(p.log).toEqual(["attached"]);
  });

  it("holds a bounded amount while the snapshot is on its way", async () => {
    let answer: (snap: FeedSnapshot) => void = () => undefined;
    const p = pane({ answers: [] });
    const feed = new PaneFeed({
      write: (data) => p.screen.push(data),
      reset: () => undefined,
      snapshot: () => new Promise((resolve) => (answer = resolve)),
      attached: () => undefined,
      ended: () => undefined,
      later: () => () => undefined,
    });
    feed.start();
    const big = "x".repeat(QUEUE_MAX / 4);
    for (let seq = 1; seq <= 8; seq += 1) feed.data({ data: big, seq });
    answer({ ansi: "", seq: 0, alive: true });
    await p.tick();
    // The oldest went; the newest are on screen.
    expect(p.screen.length).toBe(4);
  });

  it("starts over from a fresh snapshot when the screen drops output, once it has caught up (L-50)", async () => {
    const p = pane({ answers: [{ ansi: "SCREEN", seq: 1, alive: true }, { ansi: "FRESH", seq: 9, alive: true }] }, { dropOver: 1000 });
    p.feed.start();
    await p.tick();
    p.feed.data({ data: "y".repeat(5000), seq: 2 });
    // Dropped: nothing more goes on screen until it has caught up.
    p.feed.data({ data: "lost", seq: 3 });
    expect(p.screen).toEqual(["SCREEN"]);
    // Still busy: it asks again a little later.
    await p.fire();
    expect(p.timers).toHaveLength(1);
    p.caughtUp();
    await p.fire();
    await p.tick();
    expect(p.log).toEqual(["attached", "reset", "attached"]);
    expect(p.screen[0]).toBe("FRESH");
    p.feed.data({ data: "after", seq: 10 });
    expect(p.screen.at(-1)).toBe("after");
  });

  it("does nothing once the pane is closed", async () => {
    const p = pane({ answers: [new Error("host busy")] });
    p.feed.start();
    await p.tick();
    p.feed.dispose();
    expect(p.timers).toHaveLength(0);
    p.feed.data({ data: "x", seq: 1 });
    p.feed.exited({ exitCode: 0, signal: null });
    expect(p.screen).toEqual([]);
    expect(p.log).toEqual([]);
  });
});
