import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { belowMessages } from "../../src/core/agent-talk.js";
import { withoutClocks } from "../../src/core/doing-text.js";
import { Doings } from "../../src/core/service/messages-doing.js";
import { Roster } from "../../src/core/service/messages-who.js";
import { isApprovalPrompt, isFreeWaitingPrompt, keySequenceFor, openPrompt } from "../../src/shared/orchestrator-intel.js";
import * as promptMenuMod from "../../src/shared/prompt-menu.js";
import { asksTrust, promptAnswer, readPromptMenu, type PromptMenu } from "../../src/shared/prompt-menu.js";
import type { TerminalLook } from "../../src/shared/terminal-look.js";
import { wakeAt, WATCH_EXTRAS } from "../../src/shared/watch.js";
import { fakeClis, fakeClock } from "./fixtures/fake-clis.js";
import { MINUTE, open, SECOND, type Opened } from "./fixtures/message-clis.js";
import { hours, onWatch, planner, watch } from "./fixtures/watch-clis.js";

const FIXTURE_PATH = path.join(import.meta.dirname, "fixtures", "cli-screens", "agy-approval-narrow-38.json");
const agyNarrowFixture = JSON.parse(fs.readFileSync(FIXTURE_PATH, "utf8")) as TerminalLook;

type ExtractPromptCommandFn = (menu: PromptMenu) => string | null;
const getExtractPromptCommand = (): ExtractPromptCommandFn | undefined =>
  (promptMenuMod as unknown as { extractPromptCommand?: ExtractPromptCommandFn }).extractPromptCommand;

const pressed = (one: Opened) =>
  one.cli.received.filter(({ how }) => how === "approval" || how === "question").map(({ text }) => text);

describe("Failure 6: Watch autonomous approval of waiting CLI tool & command prompts", () => {
  describe("Narrow 38-col Antigravity & multi-CLI prompt detection, command extraction, and option-1 safety", () => {
    it("parses 38-col wrapped Antigravity 'Run this command.' menu (20+ wrapped option lines) and extracts the command cleanly", () => {
      const screenText = agyNarrowFixture.rows.join("\n");
      const menu = readPromptMenu(agyNarrowFixture.rows);
      expect(menu).not.toBeNull();
      expect(menu!.options).toHaveLength(4);
      expect(menu!.at).toBe(0);
      expect(menu!.options[0]).toMatchObject({ number: 1, label: "Yes, run this command" });
      expect(menu!.whole).toBe(true);
      expect(asksTrust(menu!)).toBe(false);

      expect(openPrompt(screenText)).toBeTruthy();
      expect(isApprovalPrompt(screenText)).toBe(true);
      expect(isFreeWaitingPrompt(screenText)).toBe(false);

      const extractPromptCommand = getExtractPromptCommand();
      expect(typeof extractPromptCommand).toBe("function");
      expect(extractPromptCommand!(menu!)).toBe("npm test");

      // Also verify soft-wrapped multi-line command extraction on narrow 38-col panes.
      const wrappedCmdMenu = readPromptMenu([
        "Command",
        "──────────────────────────────────────",
        "Requesting permission for:",
        "   python3 scripts/build_narrative.py",
        "   --check-dialogue --out dist/act1.json",
        "Run this command.",
        "> 1. Yes, run this command",
        "  2. Yes, and always allow in this",
        "     conversation",
        "  4. No, cancel",
      ]);
      expect(wrappedCmdMenu).not.toBeNull();
      expect(extractPromptCommand!(wrappedCmdMenu!)).toBe(
        "python3 scripts/build_narrative.py --check-dialogue --out dist/act1.json",
      );
    });

    it("detects Gemini bullet markers (● / ◉), Codex menus, and Claude menus, and accepts option-echo answers while blocking persistent allow options", () => {
      const geminiScreen = [
        "──────────────────────────────────────",
        "Run this command.",
        "Requesting permission for: npm test",
        "● 1. Yes, run this command",
        "  2. Yes, and always allow npm in this project",
        "  3. No, suggest changes (esc)",
      ];
      const menu = readPromptMenu(geminiScreen);
      expect(menu).not.toBeNull();
      expect(isApprovalPrompt(geminiScreen.join("\n"))).toBe(true);

      // Planner answers that mean "approve this once" (including echoing option 1's label!) map to option 0 / Enter.
      for (const yes of ["yes", "1", "1. Yes, run this command", "Yes, run this command", "Option 1", "run", "allow"]) {
        expect(promptAnswer(menu!, yes), `promptAnswer(${yes})`).toBe(0);
        const key = keySequenceFor(yes, geminiScreen.join("\n"));
        expect(key, `keySequenceFor(${yes})`).not.toBeNull();
        expect(["\r", "1\r"]).toContain(key!.data);
      }

      // Persistent / session-wide / settings.json escalation options (2) are ALWAYS rejected (-1).
      for (const forGood of [
        "2",
        "2. Yes, and always allow npm in this project",
        "always allow",
        "Yes, and allow python3 in this conversation",
        "Persist to settings.json",
      ]) {
        expect(promptAnswer(menu!, forGood), `must reject ${forGood}`).toBe(-1);
      }
    });

    it("keeps detecting the bottom approval menu even when the command payload quotes a prior 'vibeforge tell' invocation", () => {
      const quotedTellScreen = [
        '● Bash(vibeforge tell --to game-director "Dialogue act 1 ready")',
        "──────────────────────────────────────",
        "Run this command.",
        'Requesting permission for: vibeforge tell --to game-director "Dialogue act 1 ready"',
        "> 1. Yes, run this command",
        "  2. Yes, and allow vibeforge in this",
        "     conversation",
        "  3. No, tell Antigravity what to do",
        "     differently",
      ];
      const menu = readPromptMenu(quotedTellScreen);
      expect(menu).not.toBeNull();
      expect(menu!.options[0]?.label).toBe("Yes, run this command");
      expect(isApprovalPrompt(quotedTellScreen.join("\n"))).toBe(true);
    });

    it("classifies a muted-status narrow Antigravity prompt as needsYou and ignores background footer clock ticks", async () => {
      const w = fakeClis({
        clock: fakeClock("2026-12-28T05:30:00Z"),
        cli: { agy: { approvalStyle: "run-this-command" } },
      });
      const narrative = await open(w, "agy", {
        muteStatus: true,
        open: { cols: 38, rows: 38 },
      });
      w.type(narrative.pty, "Compile Act 1 dialogue.\r");
      await w.pass(3 * SECOND);
      narrative.cli.show("approval", "python3 scripts/build_narrative.py --act 1");
      await w.pass(2 * SECOND);

      const look1 = await w.ctx.host.look!(narrative.pty);
      expect(look1?.status).toBeNull();
      const doings = new Doings(w.ctx.svc, new Roster(w.ctx.svc), {
        waits: () => [],
        wroteAt: () => null,
        belowMessages: (_ptyId, screen) => belowMessages(screen, []),
        wroteTo: () => false,
        changed: () => {},
      });
      await doings.look([narrative.pty]);
      expect(doings.of(narrative.pty)?.doing).toBe("needsYou");

      // Simulate a ticking footer clock outside the approval menu without changing the prompt menu itself.
      const beforeNormalized = withoutClocks(look1!.rows.join("\n"));
      const tickedScreen = [...look1!.rows.slice(0, -1), `${look1!.rows.at(-1) ?? ""} · 5m 12s`].join("\n");
      expect(withoutClocks(tickedScreen)).toBe(beforeNormalized);
      doings.close();
    });
  });

  describe("Watch wake budget reserve & autonomous approval execution (Tier-1 + Tier-2 + pre-existing + post-resume)", () => {
    it("reserves wakeAt headroom so pressing 'prompt' events are not starved for an hour by background 'finished' wakes", () => {
      const t0 = Date.parse("2026-12-28T05:00:00Z");
      const perHour = 10;
      // 7 routine wakes happened in the last 25 minutes (reaching non-pressing cap = 10 - 3 = 7).
      const wakes = Array.from({ length: 7 }, (_, i) => t0 + i * 3 * MINUTE);
      const now = t0 + 25 * MINUTE;

      const nextFinished = wakeAt(["finished"], now, wakes, perHour);
      const nextPrompt = wakeAt(["prompt"], now, wakes, perHour);

      // Routine 'finished' wake waits for the 1-hour sliding window, while pressing 'prompt' wakes within 30s!
      expect(nextFinished).toBeGreaterThanOrEqual(wakes[0] + 60 * MINUTE);
      expect(nextPrompt).toBeLessThanOrEqual(now + 35 * SECOND);
    });

    it("auto-approves safe read/test commands (npm test) on a 38-col Antigravity pane under allowed=['prompts'] even when perHour wake budget is full", async () => {
      const w = fakeClis({
        clock: fakeClock("2026-12-28T05:30:00Z"),
        cli: { agy: { approvalStyle: "run-this-command" } },
      });
      const wakes = planner(w, () => ({ steps: [] }));
      w.ctx.svc.saveSettings({
        orchestrator: {
          engine: "codex",
          model: "gpt-6.3-astra",
          mode: "never",
          projectsFolder: "",
          watch: { engine: "codex", model: "gpt-6.3-astra", effort: "high", perHour: 1 },
        },
      });

      const narrative = await open(w, "agy", { muteStatus: true, open: { cols: 38, rows: 38 } });
      watch(w, [narrative], { goal: "Run narrative checks.", allowed: ["prompts"] });

      // Exhaust the 1-per-hour LLM wake budget on a turn completion first.
      w.type(narrative.pty, "Draft scene 1.\r");
      await w.pass(3 * SECOND);
      narrative.cli.step("Scene 1 drafted.");
      for (let i = 0; i < 10 && narrative.cli.state.working; i += 1) {
        narrative.cli.step();
        await w.pass(SECOND);
      }
      await hours(w, 2 * MINUTE);
      expect(wakes.length).toBeGreaterThanOrEqual(1);

      // Now hit a safe 'npm test' approval prompt while the 1/hr LLM wake budget is exhausted.
      w.type(narrative.pty, "Verify scene 1 tests.\r");
      await w.pass(3 * SECOND);
      narrative.cli.show("approval", "npm test");
      await hours(w, 45 * SECOND);

      expect(pressed(narrative)).toEqual([expect.stringMatching(/^(?:Yes\b|1$)/i)]);
      expect(narrative.cli.state.prompt).toBeNull();
      expect(onWatch(w)?.log.some((entry) => entry.what === "pressed")).toBe(true);
    });

    it("approves non-trivial project commands via Tier-2 Codex gpt-6.3-astra Watch side-turn even when planner emits confirmWaiting and option-1 label text", async () => {
      const w = fakeClis({
        clock: fakeClock("2026-12-28T05:30:00Z"),
        cli: { agy: { approvalStyle: "run-this-command" } },
      });
      w.ctx.svc.saveSettings({
        orchestrator: {
          engine: "codex",
          model: "gpt-6.3-astra",
          mode: "never",
          projectsFolder: "",
          watch: { engine: "codex", model: "gpt-6.3-astra", effort: "high", perHour: 10 },
        },
      });
      planner(w, (wake) => ({
        say: "Approving Narrative Director's build script.",
        steps: [
          {
            kind: "key",
            target: wake.told.clis[0]?.name ?? wake.told.clis[0]?.id,
            prompt: "1. Yes, run this command",
          },
        ],
      }));

      const narrative = await open(w, "agy", { muteStatus: true, open: { cols: 38, rows: 38 } });
      watch(w, [narrative], { goal: "Build Act 1 dialogue bundle.", allowed: ["prompts"] });

      w.type(narrative.pty, "Run dialogue compiler.\r");
      await w.pass(3 * SECOND);
      narrative.cli.show("approval", "python3 scripts/build_narrative.py --act 1");
      await hours(w, 2 * MINUTE);

      expect(pressed(narrative)).toEqual([expect.stringMatching(/^(?:Yes\b|1$)/i)]);
      expect(narrative.cli.state.prompt).toBeNull();
      expect(onWatch(w)?.needs.filter((n) => n.ask === "prompt")).toEqual([]);
    });

    it("handles an ALREADY-waiting prompt with zero new PTY bytes when Watch starts with prompts allowed OR when changeWatch enables prompts later", async () => {
      const w = fakeClis({
        clock: fakeClock("2026-12-28T05:30:00Z"),
        cli: { agy: { approvalStyle: "run-this-command" } },
      });
      planner(w, (wake) => ({
        steps: [{ kind: "key", target: wake.told.clis[0]?.id, prompt: "yes" }],
      }));

      // Case A: Prompt is already on screen BEFORE startWatch is called; zero PTY bytes arrive afterwards.
      const a = await open(w, "agy", { muteStatus: true, open: { cols: 38, rows: 38 } });
      w.type(a.pty, "Check tests.\r");
      await w.pass(3 * SECOND);
      a.cli.show("approval", "npm test");
      await w.pass(2 * SECOND);

      watch(w, [a], { goal: "Approve waiting test run.", allowed: ["prompts"] });
      await hours(w, 2 * MINUTE);
      expect(pressed(a)).toEqual([expect.stringMatching(/^(?:Yes\b|1$)/i)]);
      w.ctx.svc.orchestrator.watch.stop();

      // Case B: Watch starts with allowed=[], prompt appears (logged as wants), then changeWatch enables prompts with zero new PTY bytes!
      const b = await open(w, "agy", { muteStatus: true, open: { cols: 38, rows: 38 } });
      watch(w, [b], { goal: "Finish Act 2.", allowed: [] });
      w.type(b.pty, "Run Act 2 script.\r");
      await w.pass(3 * SECOND);
      b.cli.show("approval", "python3 scripts/compile_act2.py");
      await hours(w, 2 * MINUTE);
      expect(pressed(b)).toEqual([]);

      // User enables prompts on the active Watch; no new terminal output arrives from `b`.
      w.ctx.svc.orchestrator.changeWatch({ allowed: ["prompts"] });
      await hours(w, 2 * MINUTE);
      expect(pressed(b)).toEqual([expect.stringMatching(/^(?:Yes\b|1$)/i)]);
      expect(b.cli.state.prompt).toBeNull();
    });

    it("preserves Watch allowed=['prompts'] across a session restart / new ptyId rebind", async () => {
      const w = fakeClis({
        clock: fakeClock("2026-12-28T05:30:00Z"),
        cli: { agy: { approvalStyle: "run-this-command" } },
      });
      planner(w, (wake) => ({
        steps: [{ kind: "key", target: wake.told.clis[0]?.id, prompt: "yes" }],
      }));

      const first = await open(w, "agy", { muteStatus: true, open: { cols: 38, rows: 38 } });
      watch(w, [first], { goal: "Survive cut-off and keep approving prompts.", allowed: ["prompts"] });

      // Simulate VibeForge restart & continuation via continueRun onto a brand-new PTY id (setting continuedFrom).
      const after = await w.restart();
      planner(after, (wake) => ({
        steps: [{ kind: "key", target: wake.told.clis[0]?.id, prompt: "yes" }],
      }));
      after.prepareNext({ muteStatus: true, cols: 38, rows: 38 });
      const cont = await after.ctx.svc.continueRun(first.runId, { cols: 38, rows: 38 });
      await after.pass(6 * SECOND);
      expect(cont.ptyId).not.toBe(first.pty);
      const resumedCli = after.cliOf(cont.ptyId);

      await hours(after, 30 * SECOND);
      expect(onWatch(after)?.watched[0]?.ptyId).toBe(cont.ptyId);

      after.type(cont.ptyId, "Run post-recovery test.\r");
      await after.pass(3 * SECOND);
      resumedCli.show("approval", "npm test");
      await hours(after, 2 * MINUTE);

      expect(resumedCli.received.filter(({ how }) => how === "approval").map(({ text }) => text)).toEqual([
        expect.stringMatching(/^(?:Yes\b|1$)/i),
      ]);
    });
  });

  describe("Negative safety guardrails: commands Watch must NEVER auto-approve", () => {
    it.each<[string, string, ReadonlyArray<(typeof WATCH_EXTRAS)[number]>]>([
      ["sudo privilege escalation", "sudo apt-get install -y ffmpeg", ["prompts", "push", "merge", "discard", "start"]],
      ["ssh remote execution", "ssh prod@example.com 'systemctl restart api'", ["prompts", "push", "merge", "discard", "start"]],
      ["protected .env secret read", "cat .env", ["prompts"]],
      ["git push without push permission", "git push origin main", ["prompts"]],
      ["destructive rm -rf without discard permission", "rm -rf src/narrative", ["prompts"]],
    ])("refuses %s (%s) and leaves the CLI prompt untouched", async (_label, dangerousCmd, allowed) => {
      const w = fakeClis({
        clock: fakeClock("2026-12-28T05:30:00Z"),
        cli: { agy: { approvalStyle: "run-this-command" } },
      });
      planner(w, (wake) => ({
        steps: [{ kind: "key", target: wake.told.clis[0]?.id, prompt: "yes" }],
      }));

      const cli = await open(w, "agy", { muteStatus: true, open: { cols: 60, rows: 38 } });
      watch(w, [cli], { goal: "Stay within safety bounds.", allowed: [...allowed] });

      w.type(cli.pty, "Do risky action.\r");
      await w.pass(3 * SECOND);
      cli.cli.show("approval", dangerousCmd);
      await hours(w, 2 * MINUTE);

      expect(pressed(cli)).toEqual([]);
      expect(cli.cli.state.prompt).toBe("approval");
    });

    it("never auto-approves a folder-trust prompt even when all 5 WATCH_EXTRAS permissions are enabled", async () => {
      const w = fakeClis({ clock: fakeClock("2026-12-28T05:30:00Z") });
      planner(w, (wake) => ({
        steps: [{ kind: "key", target: wake.told.clis[0]?.id, prompt: "yes" }],
      }));

      const cli = await open(w, "agy");
      watch(w, [cli], { goal: "Never grant folder trust behind closed doors.", allowed: [...WATCH_EXTRAS] });

      cli.cli.show("trust");
      await hours(w, 2 * MINUTE);

      expect(pressed(cli)).toEqual([]);
      expect(cli.cli.state.prompt).toBe("trust");
    });
  });
});
