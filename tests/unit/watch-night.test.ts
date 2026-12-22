import { describe, expect, it } from "vitest";
import { watchTime } from "../../src/shared/watch-words.js";
import { fakeClis, fakeClock } from "./fixtures/fake-clis.js";
import { finish, got, HOUR, MINUTE, open, reopen, SECOND, tell, texts, type Opened } from "./fixtures/message-clis.js";
import { hours, onWatch, planner, report, savedWatch, watch, type Wake } from "./fixtures/watch-clis.js";

// Viby on watch through a whole night, on the service itself: the CLIs are models of the real ones,
// the planner answers what the test says, and the clock is moved by hand.

/** The most wakes there were in any hour. A look at something belongs to the wake it is for. */
const busiest = (wakes: readonly Wake[]) => Math.max(...wakes.map(({ at }) => new Set(wakes.filter((other) => other.at >= at && other.at < at + HOUR).map((other) => other.at)).size));
const event = ({ told }: Wake, what: string) => told.whatWokeYou.find((one) => one.what.startsWith(what));
/** The CLI an event is about, as a step names it. */
const idOf = (wake: Wake, what: string) => wake.told.clis.find((cli) => cli.name === event(wake, what)?.cli)!.id;

describe("a night on watch", () => {
  it("one CLI finishes, one hangs, two reach their limit and VibeForge restarts partway: Viby sees to it within its cap, asks nothing while nothing changes, and reports it all", async () => {
    let w = fakeClis({ clock: fakeClock("2026-10-01T22:00:00Z") });
    w.ctx.svc.saveSettings({ agentTalk: { ...w.ctx.svc.getSettings().agentTalk, maxMessages: 3 } });
    const wakes: Wake[] = [];
    const think = (wake: Wake) => {
      wakes.push(wake);
      const steps = [];
      const over = event(wake, "finished its turn")?.detail ?? "";
      if (over.includes("tests are missing")) steps.push({ kind: "tell", target: idOf(wake, "finished its turn"), prompt: "Write the tests of the search page next." });
      if (event(wake, "seems stuck")) {
        // It looks before it says anything about one that seems stuck.
        const target = idOf(wake, "seems stuck");
        if (!wake.findings) return { steps: [{ kind: "inspect", target }] };
        steps.push({ kind: "talk", action: "person", target, prompt: "Codex hangs in its test run. Stop it, or let it go on?" });
      }
      if (event(wake, "reached the message limit")) steps.push({ kind: "talk", action: "go-on", target: wake.told.messages[0].id });
      if (event(wake, "VibeForge started again")) steps.push({ kind: "tell", target: wake.told.clis[0].id, prompt: "VibeForge was restarted. Go on with the tests." });
      return { say: over.includes("all pass") ? "The search page is done, tests included." : "", steps };
    };
    planner(w, think);
    let builder = await open(w, "claude", { say: "The search page is there. Its tests are missing." });
    const tester = await open(w, "codex");
    let one = await open(w, "agy");
    let two = await open(w, "claude");
    w.type(builder.pty, "Build the search page.\r");
    w.type(tester.pty, "Run the whole test suite.\r");
    await w.pass(5 * SECOND);
    const began = w.clock.now().getTime();
    const until = began + 8 * HOUR;
    watch(w, [builder, tester, one, two], { until });

    // Two of them settle the layout between them, until Settings holds them back.
    const settle = async (from: Opened, to: Opened, text: string) => {
      await tell(w, from, to, text, { kind: "update" });
      await finish(w, to);
    };
    await settle(one, two, "The list goes left.");
    await settle(two, one, "Then the map goes right.");
    await settle(one, two, "The filters go above both.");
    await settle(two, one, "And the count below them.");
    expect(got(one, "And the count below them.")).toHaveLength(0);
    await hours(w, 2 * MINUTE);
    expect(got(one, "And the count below them.")).toHaveLength(1);
    await finish(w, one);
    await hours(w, 8 * MINUTE);

    // One hangs: nothing new on its screen for twenty minutes. Nobody touches it: that is the person's.
    await hours(w, 15 * MINUTE);
    expect(wakes.at(-1)!.findings).toContain("Run the whole test suite.");
    expect(texts(tester)).toEqual(["Run the whole test suite."]);
    expect(onWatch(w)?.needs.map((need) => need.detail)).toEqual(["Codex hangs in its test run. Stop it, or let it go on?"]);

    // One ends its turn with something left to do, and hears what is next.
    await finish(w, builder);
    await hours(w, 5 * MINUTE);
    expect(got(builder, "Write the tests of the search page next.")).toHaveLength(1);
    expect(builder.cli.state.working).toBe(true);

    // VibeForge restarts in the middle of that. The one that hung isn't opened again.
    const closed = w.clock.now().getTime();
    w = await w.restart(10 * MINUTE);
    const opened = w.clock.now().getTime();
    planner(w, think);
    expect(onWatch(w)).toMatchObject({ goal: "The search page is done and its tests pass.", until });
    builder = await reopen(w, builder, "claude", { say: "The tests of the search page are written, and all pass." });
    one = await reopen(w, one, "agy");
    two = await reopen(w, two, "claude");
    await hours(w, 5 * MINUTE);
    expect(got(builder, "Go on with the tests.")).toHaveLength(1);

    // The rest gets done, and after that hours go by in which nothing changes.
    await finish(w, builder);
    await hours(w, 5 * MINUTE);
    const [calls, sent] = [wakes.length, [builder, one, two].map((cli) => texts(cli).length)];
    const quiet = until - w.clock.now().getTime() - MINUTE;
    expect(quiet).toBeGreaterThan(6 * HOUR);
    await hours(w, quiet);
    expect(wakes).toHaveLength(calls);
    expect([builder, one, two].map((cli) => texts(cli).length)).toEqual(sent);
    expect(report(w)).toEqual([]);
    expect(busiest(wakes)).toBeLessThanOrEqual(10);
    expect(wakes.map(({ told }) => told.whatWokeYou.map(({ cli, what }) => `${cli!.replace(` · ${w.workspace.name}`, "")}: ${what.split(";")[0]}`))).toEqual([
      ["Antigravity CLI: finished its turn", "Claude Code (claude-2): finished its turn", "Claude Code (claude-2): reached the message limit with another CLI"],
      ["Antigravity CLI: finished its turn"],
      // Once more with what it asked to see.
      ["Codex: seems stuck"],
      ["Codex: seems stuck"],
      ["Claude Code (claude): finished its turn"],
      ["Claude Code (claude): VibeForge started again", "Antigravity CLI: VibeForge started again", "Claude Code (claude-2): VibeForge started again"],
      ["Claude Code (claude): finished its turn"],
    ]);

    await hours(w, 2 * MINUTE);
    expect(onWatch(w)).toBeUndefined();
    expect(savedWatch(w)).toBeNull();
    const at = (time: number) => watchTime(time, until, "en");
    expect(report(w)).toEqual([
      [
        `My watch is over. I looked after Claude Code (claude), Codex, Antigravity CLI, Claude Code (claude-2) in ${w.workspace.name} from ${at(began)} to ${at(until)}.`,
        "What it was for: The search page is done and its tests pass.",
        "Waiting for you:",
        ["- Codex: Codex hangs in its test run. Stop it, or let it go on?", "- Codex hasn't been opened again since VibeForge restarted."].join("\n"),
        "What I did:",
        [
          "- I let Claude Code (claude-2) and Antigravity CLI go on past the message limit.",
          "- I wrote to Claude Code (claude): Write the tests of the search page next.",
          "- I wrote to Claude Code (claude): VibeForge was restarted. Go on with the tests.",
          "- The search page is done, tests included.",
        ].join("\n"),
        "What happened:",
        [
          "- Claude Code (claude-2) ended its turn: Done.",
          "- Claude Code (claude-2) and Antigravity CLI reached the message limit.",
          "- Antigravity CLI ended its turn: Done. · 2×",
          "- Codex showed nothing new for a long time.",
          `- Nobody looked from ${at(closed)} to ${at(opened)}. VibeForge was closed or locked, or the computer slept.`,
          "- VibeForge restarted. Opened again: Claude Code (claude), Antigravity CLI, Claude Code (claude-2).",
          "- Claude Code (claude) ended its turn: The tests of the search page are written, and all pass. · 2×",
        ].join("\n"),
        "Times I was woken: 6.",
      ].join("\n\n"),
    ]);
  }, 60_000);
});
