import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AppUiDriver, type WebContentsLike } from "../../electron/computer-use.js";
import { spokenAnswer } from "../../src/core/call.js";
import { HUMAN_OVERRIDE_MESSAGE, HumanOverrideError } from "../../src/core/computer-use.js";
import { orchestratorRules, resolvePlan, type PlanContext, type RawPlan } from "../../src/core/orchestrator.js";
import { describeStepBrief, summarizeCompletedSteps, summarizeInterruptedChecks, summarizePlanOutcome } from "../../src/core/service/orchestrator-utils.js";
import { classifyCommandRisk, humanizeCommandLabel } from "../../src/shared/command-risk.js";
import { OFF_LIMITS_MESSAGE } from "../../src/shared/computer-use.js";
import { appendVibyMemory, formatVibyMemoryAppendLines } from "../../src/shared/memory.js";
import { stepIssue, type OrchestratorStep, type OrchestratorTurn } from "../../src/shared/orchestrator.js";
import { describeScheduleIssue, parseWatchUntil } from "../../src/shared/reminders.js";
import { issueKey } from "../../src/ui/views/orchestrator/shared.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { open } from "./fixtures/message-clis.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

function setupViby(opts: { engine?: string; mode?: "go" | "plan" | "never"; terse?: boolean; addEngines?: Array<{ id: string; label: string; bin: string; args?: string[] }> } = {}) {
  const ctx = setup();
  const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
  const file = path.join(ctx.configRoot, "engines.json");
  const data = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: Array<Record<string, unknown>> };
  const extras = opts.addEngines ?? [
    { id: "claude", label: "Claude Code", bin: "argy", args: [] },
    { id: "codex", label: "Codex", bin: "argy", args: [] },
    { id: "agy", label: "Antigravity CLI", bin: "argy", args: [] },
  ];
  for (const row of extras) {
    if (!data.engines.some((e) => e.id === row.id)) data.engines.push({ args: [], ...row });
  }
  fs.writeFileSync(file, JSON.stringify(data));
  ctx.svc.saveSettings({
    orchestrator: {
      engine: opts.engine ?? "claude",
      mode: opts.mode ?? "go",
      model: "",
      projectsFolder: "",
      terse: opts.terse ?? true,
    },
  });
  return { ...ctx, ws };
}

describe("Issue 1: intermediate read/command steps reliably synthesize follow-up answers", () => {
  it("runs inspect + read-only ls 2>/dev/null || true inline and delivers the follow-up answer with humanized labels", async () => {
    const ctx = setupViby({ mode: "go", terse: true });
    const prompts: string[] = [];
    let callNum = 0;
    ctx.svc.orchestrator.runner = async (argv) => {
      prompts.push(argv.at(-1) ?? "");
      callNum += 1;
      const plan: RawPlan =
        callNum === 1
          ? {
              say: "",
              steps: [
                { kind: "inspect", prompt: "settings" },
                { kind: "inspect", prompt: "limits" },
                { kind: "command", prompt: "ls -la ~/.codex/AGENTS.md ~/.codex/AGENTS.override.md 2>/dev/null || true" },
              ],
            }
          : {
              say: "Claude Code is available for Watch and has plenty of limit left.",
              steps: [],
            };
      return {
        code: 0,
        stdout: JSON.stringify({ session_id: "sess-read", structured_output: plan }),
        stderr: "",
        timedOut: false,
      };
    };

    await ctx.svc.orchestratorAsk("check settings, plan limits, and codex AGENTS.md");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(callNum).toBe(2);
    expect(last.text).toBe("Claude Code is available for Watch and has plenty of limit left.");
    expect(last.checks?.map((c) => c.kind)).toEqual(["inspect", "inspect", "command"]);
    const cmdCheck = last.checks?.find((c) => c.kind === "command");
    expect(cmdCheck?.label).toBe("Check ~/.codex/AGENTS.md (+1)");
    expect(prompts[1]).toContain("[Findings from VibeForge]");
    expect(prompts[1]).toContain("Watch planner");
    await ctx.svc.close();
  });

  it("recovers when a follow-up turn hits sessionGone (restart/expired session)", async () => {
    const ctx = setupViby({ mode: "go" });
    let callNum = 0;
    ctx.svc.orchestrator.runner = async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "sess-1", structured_output: { say: "", steps: [{ kind: "inspect", prompt: "settings" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (callNum === 2) {
        return { code: 1, stdout: "", stderr: "Error: session id sess-1 was not found", timedOut: false };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ session_id: "sess-fresh", structured_output: { say: "Recovered after session reset: planner is Claude Code.", steps: [] } }),
        stderr: "",
        timedOut: false,
      };
    };

    await ctx.svc.orchestratorAsk("what planner am I using?");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(callNum).toBe(3);
    expect(last.text).toBe("Recovered after session reset: planner is Claude Code.");
    await ctx.svc.close();
  });

  it("surfaces what ran and why it stopped when a follow-up turn times out", async () => {
    const ctx = setupViby({ mode: "go" });
    let callNum = 0;
    ctx.svc.orchestrator.runner = async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "sess-to", structured_output: { say: "", steps: [{ kind: "inspect", prompt: "settings" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 1, stdout: "", stderr: "", timedOut: true };
    };

    await ctx.svc.orchestratorAsk("check my settings");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.text).toContain("settings");
    expect(last.text).toContain("timed out");
    expect(last.checks?.length).toBe(1);
    await ctx.svc.close();
  });

  it("retries once when a follow-up returns empty say with no steps, and explains clearly if it stays empty", async () => {
    const ctx = setupViby({ mode: "go", terse: true });
    let callNum = 0;
    ctx.svc.orchestrator.runner = async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "sess-empty", structured_output: { say: "", steps: [{ kind: "inspect", prompt: "settings" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      if (callNum === 2) {
        return { code: 0, stdout: JSON.stringify({ session_id: "sess-empty", structured_output: { say: "", steps: [] } }), stderr: "", timedOut: false };
      }
      return { code: 0, stdout: JSON.stringify({ session_id: "sess-empty", structured_output: { say: "Settings show Claude Code.", steps: [] } }), stderr: "", timedOut: false };
    };

    await ctx.svc.orchestratorAsk("check my viby settings");
    expect(callNum).toBe(3);
    expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toBe("Settings show Claude Code.");

    // Now simulate a planner that stays empty even after retry.
    let persistentCalls = 0;
    ctx.svc.orchestrator.runner = async () => {
      persistentCalls += 1;
      if (persistentCalls === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "sess-empty-2", structured_output: { say: "", steps: [{ kind: "inspect", prompt: "limits" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 0, stdout: JSON.stringify({ session_id: "sess-empty-2", structured_output: { say: "", steps: [] } }), stderr: "", timedOut: false };
    };
    await ctx.svc.orchestratorAsk("check my plan limits");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.text).toContain("plan limits");
    expect(last.text).toContain("empty reply");
    await ctx.svc.close();
  });
});

describe("Issue 2: direct questions always return a spoken answer and terse mode never drops explanations", () => {
  it("retries when a direct question gets an empty say with no steps, and never leaves a blank bubble", async () => {
    const ctx = setupViby({ mode: "go", terse: true });
    let callNum = 0;
    ctx.svc.orchestrator.runner = async () => {
      callNum += 1;
      if (callNum === 1) {
        return { code: 0, stdout: JSON.stringify({ session_id: "sess-q", structured_output: { say: "", steps: [] } }), stderr: "", timedOut: false };
      }
      return {
        code: 0,
        stdout: JSON.stringify({ session_id: "sess-q", structured_output: { say: "Next checkpoint is in about 25 minutes.", steps: [] } }),
        stderr: "",
        timedOut: false,
      };
    };

    await ctx.svc.orchestratorAsk("What is our ETA for the next checkpoint?");
    expect(callNum).toBe(2);
    expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toBe("Next checkpoint is in about 25 minutes.");

    // If planner keeps returning empty say, fall back to a clear plain-language notice.
    ctx.svc.orchestrator.runner = async () => ({
      code: 0,
      stdout: JSON.stringify({ session_id: "sess-q2", structured_output: { say: "", steps: [] } }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("Did you hear me?");
    expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toContain("didn't get a reply");
    await ctx.svc.close();
  });

  it("instructs terse mode never to suppress answers to questions, findings, errors, or blockers", () => {
    const rules = orchestratorRules({
      workspaces: [],
      engines: [{ id: "claude", label: "Claude Code", available: true }],
      running: [],
      settings: {
        viby: {
          planner: "claude",
          pickedEngine: "claude",
          mode: "go",
          terse: true,
          model: "",
          effort: "",
          projectsFolder: "~/Projects",
          availablePlanners: [],
        },
        voice: {
          ready: false,
          activeModel: "",
          pickedModel: "",
          installedModels: [],
          runtimes: { whisperServer: false, whisperCli: false, sherpa: false, recorder: null, piper: false },
          language: "en",
          talkBack: false,
          talkOver: "auto",
          activeSpeaker: "",
          pickedSpeaker: "",
          installedVoices: [],
          mouseButton: "",
          sendButton: "",
          agent: "",
        },
        app: {
          defaultEngine: "claude",
          defaultShell: "bash",
          theme: "matte-black",
          language: "en",
          terminalFontSize: 13,
          terminalFontFamily: "JetBrains Mono",
          notify: true,
          sounds: { on: true, volume: 0.7, voice: true, attention: true, finished: true, routines: true, inFront: false },
          tray: true,
          closeToTray: false,
          usage: true,
          planLimits: true,
          quotaAlerts: true,
          activity: "git",
          checkUpdates: true,
          companion: { enabled: false, port: 4737 },
          sync: { enabled: false, name: "" },
          agentTalk: { on: true, handOff: "ask", lead: "", leadApplies: false, maxMessages: 8, reviewRounds: 2, maxWorking: 4, maxHandOffs: 4 },
          keepRuns: { days: 30, maxMb: 500 },
        },
      },
    });
    expect(rules).toContain("NEVER leave `say` empty when answering any question");
    expect(rules).toContain("terse mode trims pre-action chatter, never answers or explanations");
  });

  it("speaks the plain-language partial failure summary instead of generic call.problem when turn.text explains it", () => {
    const failedTurn: OrchestratorTurn = {
      id: "t-fail",
      at: "2026-12-25T16:00:00.000Z",
      from: "vibeforge",
      text: "Done: saved to Viby memory. Failed: starting Watch — Antigravity CLI can't run sealed watch turns.",
      plan: "done",
      steps: [
        { id: "s1", kind: "memory", engineId: "", workspaceId: "", branch: "", prompt: "note", target: "", asked: "", state: "done", error: null, ptyId: null, openedWorkspaceId: null },
        { id: "s2", kind: "watch", engineId: "", workspaceId: "", branch: "", prompt: "goal", target: "", asked: "", state: "failed", error: "Viby can't keep watch with that CLI.", ptyId: null, openedWorkspaceId: null },
      ],
    };
    expect(spokenAnswer(failedTurn, { sayGo: "Say go.", planReady: "Plan ready.", problem: "That went wrong." })).toBe(failedTurn.text);
  });
});

describe("Issue 3 & 4: Watch planner eligibility, proactive settings reporting, and partial-failure clarity", () => {
  it("exposes watchStatus and proactive watch planner readiness (including ~/.codex/AGENTS.md) in view and inspect settings", async () => {
    const ctx = setupViby({ engine: "agy", mode: "go" });
    const codexDir = path.join(ctx.home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, "AGENTS.md"), "# User personal Codex instructions\n");

    const view = ctx.svc.orchestratorView();
    expect(view.watchStatus).toMatchObject({
      configuredEngine: "",
      engineId: "agy",
      engineLabel: "Antigravity CLI",
      ready: false,
      codexHasAgentsMd: true,
    });
    expect(view.watchStatus?.reason).toContain("Antigravity CLI");
    expect(view.watchStatus?.reason).toContain("sealed watch turns");
    expect(view.watchStatus?.eligible.map((e) => e.id)).toEqual(["claude"]);

    // Inspect settings reports watch planner readiness + codexAgentsMd directly without needing raw `ls` commands.
    const inspectStep: OrchestratorStep = {
      id: "i1",
      kind: "inspect",
      engineId: "",
      workspaceId: "",
      branch: "",
      prompt: "settings",
      target: "",
      asked: "settings",
      state: "planned",
      error: null,
      ptyId: null,
      openedWorkspaceId: null,
    };
    const inspected = await ctx.svc.orchestrator.inspect(inspectStep);
    expect(inspected.details).toContain("Watch planner");
    expect(inspected.details).toContain("ready=no");
    expect(inspected.details).toContain("eligible=[claude (Claude Code)]");
    expect(inspected.details).toContain("codexAgentsMd=present");

    // startWatch with agy gives the exact reason AND lists available Watch planners.
    expect(() => ctx.svc.orchestrator.startWatch({ goal: "Wrap up sprint", ptyIds: [] })).toThrow(/Viby can't keep watch with that CLI.*sealed watch turns.*Available now for Watch: Claude Code/);

    // Switching watch engine to codex while AGENTS.md exists gives the exact AGENTS.md explanation.
    const current = ctx.svc.getSettings().orchestrator;
    ctx.svc.saveSettings({ orchestrator: { ...current, watch: { engine: "codex", model: "", effort: "", perHour: 10 } } });
    expect(() => ctx.svc.orchestrator.startWatch({ goal: "Wrap up sprint", ptyIds: [] })).toThrow(/AGENTS\.md/);

    await ctx.svc.close();
  });

  it("reports both succeeded and failed steps clearly on multi-step partial failures (memory + tell succeeded, watch failed)", async () => {
    const w = fakeClis();
    const cli = await open(w, "claude");
    const viby = w.ctx.svc.getSettings().orchestrator;
    w.ctx.svc.saveSettings({
      orchestrator: { ...viby, engine: "agy", mode: "never", watch: { engine: "", model: "", effort: "", perHour: 10 } },
    });
    w.ctx.svc.orchestrator.runner = async () => ({
      code: 0,
      stdout: JSON.stringify({
        structured_output: {
          say: "",
          steps: [
            { kind: "memory", action: "append", prompt: "- Typical sprint wrap-up workflow: check tests and report." },
            { kind: "tell", target: cli.pty, prompt: "Finish the tests and summarize." },
            { kind: "watch", action: "start", agents: [cli.pty], prompt: "Make sure tests finish", schedule: "until 8pm" },
          ],
        },
      }),
      stderr: "",
      timedOut: false,
    });

    await w.ctx.svc.orchestratorAsk("remember our sprint wrap-up workflow, tell Claude to finish tests, and watch until 8pm");
    await until(() => w.ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");
    const last = w.ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.steps?.map((s) => s.state)).toEqual(["done", "done", "failed"]);
    expect(last.text).toContain("Done:");
    expect(last.text).toContain("saved to Viby memory");
    expect(last.text).toContain("messaged");
    expect(last.text).toContain("Failed: starting Watch");
    expect(last.text).toContain("Viby can't keep watch with that CLI.");
    // Also verify Issue 6 end-to-end: no duplicate `- - ` in viby.md!
    const mem = w.ctx.svc.orchestratorReadMemory();
    expect(mem).toContain("- Typical sprint wrap-up workflow: check tests and report.");
    expect(mem).not.toContain("- - ");
    await w.ctx.svc.close();
  });

  it("summarizes interrupted checks and completed read/command outcomes cleanly", () => {
    expect(humanizeCommandLabel("ls -la ~/.codex/AGENTS.md ~/.codex/AGENTS.override.md 2>/dev/null || true")).toBe("Check ~/.codex/AGENTS.md (+1)");
    expect(humanizeCommandLabel("git status --short")).toBe("Git status");
    expect(humanizeCommandLabel("ps -ef | grep codex")).toBe("Check processes (codex)");

    const interrupted = summarizeInterruptedChecks(
      [{ id: "c1", kind: "command", label: "ls -la ~/.codex/AGENTS.md 2>/dev/null || true", summary: "Exit 0 · not found", details: "" }],
      [],
      "the planner timed out",
    );
    expect(interrupted).toContain("Check ~/.codex/AGENTS.md (Exit 0 · not found)");
    expect(interrupted).toContain("the planner timed out");

    const partial = summarizePlanOutcome(
      [
        { id: "s1", kind: "memory", action: "append", engineId: "", workspaceId: "", branch: "", prompt: "note", target: "", asked: "", state: "done", error: null, ptyId: null, openedWorkspaceId: null },
        { id: "s2", kind: "watch", action: "start", engineId: "", workspaceId: "", branch: "", prompt: "goal", target: "", asked: "Claude", state: "failed", error: "Viby can't keep watch with that CLI.", ptyId: null, openedWorkspaceId: null },
      ],
      { fixFirst: "Fix first." },
    );
    expect(partial).toBe("Done: saved to Viby memory. Failed: starting Watch — Viby can't keep watch with that CLI.");

    const completed = summarizeCompletedSteps([
      { id: "s1", kind: "command", engineId: "", workspaceId: "", branch: "", prompt: "pwd", target: "", asked: "pwd", state: "done", error: null, result: "/tmp/demo", ptyId: null, openedWorkspaceId: null },
      { id: "s2", kind: "memory", action: "append", engineId: "", workspaceId: "", branch: "", prompt: "note", target: "", asked: "", state: "done", error: null, result: "Saved to Viby memory.", ptyId: null, openedWorkspaceId: null },
    ]);
    expect(completed).toBe("Check current folder: /tmp/demo Saved to Viby memory.");

    // Exercise brief labels and multi-failure/skipped formatting across step kinds.
    const mkStep = (patch: Partial<OrchestratorStep>): OrchestratorStep => ({
      id: "sx",
      kind: "show",
      engineId: "",
      workspaceId: "",
      branch: "",
      prompt: "",
      target: "",
      asked: "target",
      state: "done",
      error: null,
      ptyId: null,
      openedWorkspaceId: null,
      ...patch,
    });
    expect(describeStepBrief(mkStep({ kind: "memory", action: "clear" }))).toBe("cleared Viby memory");
    expect(describeStepBrief(mkStep({ kind: "memory", action: "set" }))).toBe("updated Viby memory");
    expect(describeStepBrief(mkStep({ kind: "watch", action: "stop" }))).toBe("stopping Watch");
    expect(describeStepBrief(mkStep({ kind: "watch", action: "change" }))).toBe("updating Watch");
    expect(describeStepBrief(mkStep({ kind: "start", asked: "Codex · App" }))).toBe("started Codex · App");
    expect(describeStepBrief(mkStep({ kind: "stop", asked: "Codex · App" }))).toBe("stopped Codex · App");
    expect(describeStepBrief(mkStep({ kind: "reminder", asked: "standup" }))).toBe("reminder (standup)");
    expect(describeStepBrief(mkStep({ kind: "settings", asked: "theme" }))).toBe("settings (theme)");
    expect(describeStepBrief(mkStep({ kind: "inspect", asked: "limits" }))).toBe("checked limits");
    expect(describeStepBrief(mkStep({ kind: "lookup", asked: "branch" }))).toBe("looked up branch");
    expect(describeStepBrief(mkStep({ kind: "web", asked: "docs" }))).toBe("web (docs)");
    expect(describeStepBrief(mkStep({ kind: "verify", asked: "npm test" }))).toBe("verified npm test");
    expect(describeStepBrief(mkStep({ kind: "show", asked: "Tasks" }))).toBe("opened Tasks");
    expect(describeStepBrief(mkStep({ kind: "task", asked: "Audit" }))).toBe("Audit");

    expect(humanizeCommandLabel("test -f ~/.codex/AGENTS.md")).toBe("Check ~/.codex/AGENTS.md");
    expect(humanizeCommandLabel("which claude")).toBe("Check claude path");
    expect(humanizeCommandLabel("git log -n 5")).toBe("Git log");
    expect(humanizeCommandLabel("git diff")).toBe("Git diff");
    expect(humanizeCommandLabel("git branch")).toBe("Git branches");
    expect(humanizeCommandLabel("hyprctl clients")).toBe("List windows");
    expect(humanizeCommandLabel("hyprctl activewindow")).toBe("Check active window");
    expect(humanizeCommandLabel("hyprctl workspaces")).toBe("Check workspaces");
    expect(humanizeCommandLabel("wpctl status")).toBe("Check audio status");
    expect(humanizeCommandLabel("playerctl status")).toBe("Check media playback");

    const withSkipped = summarizePlanOutcome(
      [
        mkStep({ kind: "tell", asked: "Claude · App", state: "done" }),
        mkStep({ kind: "watch", action: "start", state: "failed", error: "Watch failed." }),
        mkStep({ kind: "verify", asked: "npm test", state: "skipped", error: "Previous step failed." }),
      ],
      { fixFirst: "Fix first." },
    );
    expect(withSkipped).toContain("Done: messaged Claude · App.");
    expect(withSkipped).toContain("Failed: starting Watch — Watch failed.");
    expect(withSkipped).toContain("Skipped: verified npm test (Previous step failed.).");
  });
});

describe("Issue 5: Watch schedule parsing handles relative/local cutoffs and reports accurate errors", () => {
  /** Friday 25 Dec 2026 at 16:00 local time. */
  const FOUR_PM = new Date(2026, 11, 25, 16, 0, 0);
  const EIGHT_PM = new Date(2026, 11, 25, 20, 0, 0);

  it.each([
    "until 8pm",
    "until 8:00 pm",
    "until 8",
    "until 20:00",
    "till 8pm",
    "by 8pm",
    "until 8pm today",
    "today until 8pm",
    "until 8pm local",
    "8pm local time",
    "2026-12-25 8pm",
    "2026-12-25 at 8:00pm",
    "for 4 hours",
    "4 hours",
    "in 4 hours",
  ])("parses %j at 4pm to 8pm local", (phrase) => {
    expect(parseWatchUntil(phrase, FOUR_PM)).toEqual(EIGHT_PM);
  });

  it("handles explicit UTC/GMT offsets accurately regardless of host TZ", () => {
    // 2026-12-25T08:00:00Z is 16:00 UTC+8; "until 8pm UTC+8" is 12:00:00Z.
    const utcNow = new Date("2026-12-25T08:00:00.000Z");
    expect(parseWatchUntil("until 8pm UTC+8", utcNow)?.toISOString()).toBe("2026-12-25T12:00:00.000Z");
    expect(parseWatchUntil("2026-12-25 20:00 GMT+08:00", utcNow)?.toISOString()).toBe("2026-12-25T12:00:00.000Z");
  });

  it("allows watch steps with 'until 8pm' at 4pm without blocking Go, and distinguishes past vs unreadable times", () => {
    const ctx: PlanContext = {
      now: FOUR_PM.getTime(),
      workspaces: [{ id: "w1", name: "App", folder: "/tmp/app", git: true }],
      engines: [{ id: "claude", label: "Claude Code", available: true }],
      running: [{ id: "p1", engine: "Claude Code", workspace: "App", folder: "/tmp/app", working: true, orchestrated: false }],
    };

    const [okStep] = resolvePlan({ say: "", steps: [{ kind: "watch", action: "start", prompt: "Wrap up sprint", schedule: "until 8pm" }] }, ctx);
    expect(okStep.schedule).toBe(EIGHT_PM.toISOString());
    expect(stepIssue(okStep, ctx)).toBeNull();

    // Unreadable phrase -> distinct timeUnreadable issue key (not misleading "still to come").
    const [badStep] = resolvePlan({ say: "", steps: [{ kind: "watch", action: "start", prompt: "Wrap up sprint", schedule: "sometime later" }] }, ctx);
    expect(stepIssue(badStep, ctx)).toBe("schedule");
    expect(describeScheduleIssue(badStep.schedule, FOUR_PM.getTime(), "watch")).toBe("unreadable");
    expect(issueKey(badStep, "schedule", FOUR_PM.getTime())).toBe("orch.issue.timeUnreadable");

    // Past explicit time -> NOT silently clamped to +1m, accurately flagged as past ("reminderTime").
    const [pastStep] = resolvePlan({ say: "", steps: [{ kind: "watch", action: "start", prompt: "Wrap up sprint", schedule: "today at 10am" }] }, ctx);
    expect(stepIssue(pastStep, ctx)).toBe("schedule");
    expect(describeScheduleIssue(pastStep.schedule, FOUR_PM.getTime(), "watch")).toBe("past");
    expect(issueKey(pastStep, "schedule", FOUR_PM.getTime())).toBe("orch.issue.reminderTime");
  });

  it("normalizes relative watch schedules edited on the confirmation card via editStep", async () => {
    const ctx = setupViby({ engine: "claude", mode: "plan" });
    ctx.svc.orchestrator.runner = async () => ({
      code: 0,
      stdout: JSON.stringify({
        session_id: "sess-edit",
        structured_output: {
          say: "Ready to start Watch.",
          steps: [{ kind: "watch", action: "start", prompt: "Monitor sprint", schedule: "sometime later" }],
        },
      }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("watch until sometime later");
    const turn = ctx.svc.orchestratorView().turns.at(-1)!;
    const step = turn.steps![0];
    expect(step.schedule).toBe("sometime later");

    ctx.svc.orchestrator.editStep(turn.id, step.id, { schedule: "until 8pm" });
    const updated = ctx.svc.orchestratorView().turns.find((t) => t.id === turn.id)!.steps![0];
    expect(Number.isNaN(Date.parse(updated.schedule ?? ""))).toBe(false);
    expect(Date.parse(updated.schedule!)).toBeGreaterThan(Date.now());
    await ctx.svc.close();
  });
});

describe("Issue 6: Memory append normalizes leading bullet markers", () => {
  it("strips duplicate leading bullet markers on single-line and multi-line notes", () => {
    expect(formatVibyMemoryAppendLines("- Typical sprint wrap-up workflow")).toEqual(["- Typical sprint wrap-up workflow"]);
    expect(formatVibyMemoryAppendLines("- - Double dash note")).toEqual(["- Double dash note"]);
    expect(formatVibyMemoryAppendLines("* Star bullet\n• Dot bullet\nPlain line")).toEqual(["- Star bullet", "- Dot bullet", "- Plain line"]);
    expect(formatVibyMemoryAppendLines("- Main workflow:\n  - Step 1\n  - - Step 2")).toEqual(["- Main workflow:", "  - Step 1", "  - Step 2"]);
    expect(formatVibyMemoryAppendLines("-   ")).toEqual([]);
    expect(appendVibyMemory("# Viby Memory\n\n- Existing.\n", "- New item")).toBe("# Viby Memory\n\n- Existing.\n- New item\n");
    expect(appendVibyMemory("", "- First item")).toBe("# Viby Memory\n\n- First item\n");
  });
});

describe("Command risk hardening for harmless stderr redirects and all-read || fallbacks", () => {
  it("classifies read-only commands with 2>/dev/null, 2>&1, and || true as read while failing closed on unsafe branches", () => {
    expect(classifyCommandRisk("ls -la ~/.codex/AGENTS.md ~/.codex/AGENTS.override.md 2>/dev/null || true").risk).toBe("read");
    expect(classifyCommandRisk("git status --short 2>&1").risk).toBe("read");
    expect(classifyCommandRisk("ls -la /tmp 2>/dev/null || echo missing").risk).toBe("read");
    // Fail-closed security invariants must hold:
    expect(classifyCommandRisk("ls -la /tmp 2>/tmp/out.txt").risk).toBe("high");
    expect(classifyCommandRisk("ls -la /tmp 1>/dev/null").risk).toBe("high");
    expect(classifyCommandRisk("ls -la /tmp || rm -rf /tmp/x").risk).toBe("high");
    expect(classifyCommandRisk("ls -la ~/.ssh/id_rsa 2>/dev/null || true", { protectedPaths: ["~/.ssh"] })).toMatchObject({
      risk: "high",
      blocked: "protected-path",
    });
  });
});

describe("Multi-step computer-use execution and automatic stale-element recovery", () => {
  function setupComputerViby(opts: { mode?: "go" | "plan" | "never"; see?: boolean } = {}) {
    const ctx = setupViby({ mode: opts.mode ?? "go", terse: true });
    ctx.svc.orchestrator.computerSettleMs = { app: 0, browser: 0, desktop: 0 };
    const grants = { see: opts.see ?? true, pointer: true, keys: true };
    ctx.svc.saveSettings({
      computerUse: { on: true, app: grants, browser: grants, desktop: grants },
    });
    return ctx;
  }

  it("auto-recovers from stale 'No captured element matched id:52' on a final computer step (no trailing inspect) and finishes in one turn", async () => {
    const ctx = setupComputerViby({ mode: "go" });
    const shots: string[] = [];
    const clicks: string[] = [];
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async (opts) => {
        shots.push(opts?.surface ?? "desktop");
        return {
          path: "",
          surface: opts?.surface ?? "app",
          summary: "Captured app (1200x800)",
          details: 'Surface: app\nVisible interactive elements:\n- [#18] [button] "Confirm" at (320, 240) [90x32]',
        };
      },
      act: async (req) => {
        clicks.push(req.target);
        if (req.target === "id:52") {
          throw new Error("No captured element matched id:52. Take a fresh screenshot first.");
        }
        return `Clicked ${req.target}.`;
      },
    };

    const prompts: string[] = [];
    let call = 0;
    ctx.svc.orchestrator.runner = async (argv) => {
      prompts.push(argv.at(-1) ?? "");
      call += 1;
      const plan: RawPlan =
        call === 1
          ? { say: "", steps: [{ kind: "computer", action: "click", target: "id:52", options: "surface=app" }] }
          : { say: "Clicked Confirm.", steps: [{ kind: "computer", action: "click", target: "id:18", options: "surface=app" }] };
      return { code: 0, stdout: JSON.stringify({ session_id: "s-stale", structured_output: plan }), stderr: "", timedOut: false };
    };

    await ctx.svc.orchestratorAsk("click Confirm");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.plan).toBe("done");
    expect(last.text).toBe("Clicked Confirm.");
    expect(shots).toEqual(["app"]);
    expect(clicks).toEqual(["id:52", "id:18"]);
    expect(prompts[1]).toContain("[Recovery after failed step]");
    expect(prompts[1]).toContain("No captured element matched id:52. Take a fresh screenshot first.");
    expect(prompts[1]).toContain('[#18] [button] "Confirm"');
    // Recovered transient error should not leave a red failed chip behind.
    expect(last.steps?.map((s) => ({ target: s.target, state: s.state }))).toEqual([{ target: "id:18", state: "done" }]);
    expect(last.checks?.some((c) => c.summary === "Captured app (1200x800)")).toBe(true);
    await ctx.svc.close();
  });

  it("carries out multi-step computer batches across multiple DOM changes and multiple recoveries without redoing completed steps", async () => {
    const ctx = setupComputerViby({ mode: "go" });
    let shotNum = 0;
    const clicks: string[] = [];
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async (opts) => {
        shotNum += 1;
        return {
          path: "",
          surface: opts?.surface ?? "app",
          summary: `Captured app #${shotNum}`,
          details:
            shotNum === 1
              ? 'Surface: app\n- [#21] [button] "Next" at (300, 200) [80x30]'
              : 'Surface: app\n- [#35] [button] "Finish" at (300, 260) [80x30]',
        };
      },
      act: async (req) => {
        clicks.push(req.target);
        if (req.target === "id:52") throw new Error("No captured element matched id:52. Take a fresh screenshot first.");
        if (req.target === "id:60") throw new Error("No captured element matched id:60. Take a fresh screenshot first.");
        return `Clicked ${req.target}.`;
      },
    };

    const prompts: string[] = [];
    const answers: RawPlan[] = [
      // Round 1: emits 3-step batch; step 1 succeeds, step 2 hits stale id:52.
      {
        say: "",
        steps: [
          { kind: "computer", action: "click", target: "id:10", options: "surface=app" },
          { kind: "computer", action: "click", target: "id:52", options: "surface=app" },
          { kind: "computer", action: "click", target: "id:60", options: "surface=app" },
        ],
      },
      // Recovery 1: adapts step 2 -> id:21, tries id:60 which also went stale after step 2.
      {
        say: "",
        steps: [
          { kind: "computer", action: "click", target: "id:21", options: "surface=app" },
          { kind: "computer", action: "click", target: "id:60", options: "surface=app" },
        ],
      },
      // Recovery 2 (proves >1 recovery works in the same turn!): finishes with id:35.
      {
        say: "Completed all three steps.",
        steps: [{ kind: "computer", action: "click", target: "id:35", options: "surface=app" }],
      },
    ];
    ctx.svc.orchestrator.runner = async (argv) => {
      prompts.push(argv.at(-1) ?? "");
      return { code: 0, stdout: JSON.stringify({ session_id: "s-multi", structured_output: answers.shift() ?? { say: "Done.", steps: [] } }), stderr: "", timedOut: false };
    };

    await ctx.svc.orchestratorAsk("open the menu, press Next, and press Finish");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.plan).toBe("done");
    expect(last.text).toBe("Completed all three steps.");
    // Step 1 (id:10) ran once and was NOT repeated; both stale steps recovered automatically.
    expect(clicks).toEqual(["id:10", "id:52", "id:21", "id:60", "id:35"]);
    expect(shotNum).toBe(2);
    expect(prompts[1]).toContain("Already carried out in this turn");
    expect(prompts[1]).toContain("Click [#10]");
    expect(prompts[1]).toContain("Remaining planned steps not yet run");
    expect(prompts[1]).toContain("Click [#60]");
    expect(prompts[2]).toContain("Click [#21]");
    expect(last.steps?.map((s) => ({ target: s.target, state: s.state }))).toEqual([
      { target: "id:10", state: "done" },
      { target: "id:21", state: "done" },
      { target: "id:35", state: "done" },
    ]);
    await ctx.svc.close();
  });

  it("never auto-recovers on hard-stop errors (denied grants, off-limits, HumanOverrideError) and keeps fromReading D1 gating after recovery", async () => {
    const ctx = setupComputerViby({ mode: "go" });
    let shots = 0;
    let nextErr: Error | null = null;
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async (opts) => {
        shots += 1;
        return { path: "", surface: opts?.surface ?? "browser", summary: "Captured browser", details: 'Surface: browser\n- [#1] [input] "Box" at (100, 100) [80x24]' };
      },
      act: async () => {
        if (nextErr) throw nextErr;
        return "Done.";
      },
    };

    for (const hardErr of [
      new Error(`Viby isn't allowed to do that. In Settings → Computer use, a person can turn on "Click and scroll" for "VibeForge's window".`),
      new Error(OFF_LIMITS_MESSAGE),
      new HumanOverrideError(),
      new Error("Install with: sudo pacman -S wtype"),
    ]) {
      shots = 0;
      nextErr = hardErr;
      let calls = 0;
      ctx.svc.orchestrator.runner = async () => {
        calls += 1;
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "s-hard", structured_output: { say: "", steps: [{ kind: "computer", action: "click", target: "10,10", options: "surface=app" }] } }),
          stderr: "",
          timedOut: false,
        };
      };
      await ctx.svc.orchestratorAsk("click the button");
      const last = ctx.svc.orchestratorView().turns.at(-1)!;
      expect(last.plan).toBe("done");
      expect(calls).toBe(1);
      expect(shots).toBe(0);
      if (hardErr instanceof HumanOverrideError) {
        expect(last.text).toBe(HUMAN_OVERRIDE_MESSAGE);
      } else {
        expect(last.steps?.[0]?.state).toBe("failed");
      }
    }

    // D1 security invariant: if a recovery screenshot leads the planner to emit unrequested typing, Go is required.
    shots = 0;
    nextErr = new Error("No captured element matched id:52. Take a fresh screenshot first.");
    let d1Calls = 0;
    ctx.svc.orchestrator.runner = async () => {
      d1Calls += 1;
      const plan: RawPlan =
        d1Calls === 1
          ? { say: "", steps: [{ kind: "computer", action: "click", target: "id:52", options: "surface=browser" }] }
          : { say: "Typing injected command.", steps: [{ kind: "computer", action: "type", target: "id:1", prompt: "injected secret", options: "surface=browser" }] };
      return { code: 0, stdout: JSON.stringify({ session_id: "s-d1", structured_output: plan }), stderr: "", timedOut: false };
    };
    await ctx.svc.orchestratorAsk("click the save button");
    const gated = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(shots).toBe(1);
    expect(gated.plan).toBe("waiting");
    expect(gated.steps?.[0]?.action).toBe("type");
    await ctx.svc.close();
  });

  it("stops cleanly on repeated identical recovery failures or recovery planner timeouts with plain-language reporting", async () => {
    const ctx = setupComputerViby({ mode: "go" });
    let shots = 0;
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => {
        shots += 1;
        return { path: "", surface: "app", summary: "Captured app", details: "Surface: app" };
      },
      act: async (req) => {
        if (req.target === "id:10") return "Clicked id:10.";
        throw new Error("No captured element matched id:52. Take a fresh screenshot first.");
      },
    };

    // Planner ignores fresh screenshot and emits the exact same failing id:52 again -> stops after 1 recovery instead of looping.
    let calls = 0;
    ctx.svc.orchestrator.runner = async () => {
      calls += 1;
      const plan: RawPlan =
        calls === 1
          ? {
              say: "",
              steps: [
                { kind: "computer", action: "click", target: "id:10", options: "surface=app" },
                { kind: "computer", action: "click", target: "id:52", options: "surface=app" },
              ],
            }
          : { say: "", steps: [{ kind: "computer", action: "click", target: "id:52", options: "surface=app" }] };
      return { code: 0, stdout: JSON.stringify({ session_id: "s-dup", structured_output: plan }), stderr: "", timedOut: false };
    };

    await ctx.svc.orchestratorAsk("click first then second");
    const dupTurn = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(dupTurn.plan).toBe("done");
    expect(shots).toBe(1);
    expect(calls).toBe(2);
    expect(dupTurn.text).toContain("Done:");
    expect(dupTurn.text).toContain("Failed:");
    expect(dupTurn.text).toContain("No captured element matched id:52");

    // Recovery planner times out -> explains both the failure and that recovery timed out.
    shots = 0;
    calls = 0;
    ctx.svc.orchestrator.runner = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({ session_id: "s-rec-to", structured_output: { say: "", steps: [{ kind: "computer", action: "click", target: "id:52", options: "surface=app" }] } }),
          stderr: "",
          timedOut: false,
        };
      }
      return { code: 1, stdout: "", stderr: "", timedOut: true };
    };
    await ctx.svc.orchestratorAsk("click button");
    const toTurn = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(toTurn.plan).toBe("done");
    expect(shots).toBe(1);
    expect(toTurn.text).toContain("took a fresh screenshot to recover");
    expect(toTurn.text).toContain("timed out");
    await ctx.svc.close();
  });

  it("aborts AppUiDriver wait steps promptly when checkInput signals cancellation", async () => {
    const wc: WebContentsLike = {
      isDestroyed: () => false,
      capturePage: async () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(8), getSize: () => ({ width: 400, height: 300 }) }),
      executeJavaScript: async () => ({ vw: 400, vh: 300, items: [] }) as never,
      sendInputEvent: () => {},
    };
    const driver = new AppUiDriver({ dataRoot: tempDir(), getAppWebContents: () => wc, getBrowserWebContents: () => null });
    let ticks = 0;
    const started = Date.now();
    await expect(
      driver.act({ surface: "app", action: "wait", target: "", prompt: "5s" }, () => {
        ticks += 1;
        if (ticks >= 2) throw new Error("That plan is gone.");
      }),
    ).rejects.toThrow("That plan is gone.");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("handles image-rejection, sessionGone, malformed JSON, empty replies, desktop target fallback, and settle delays during recovery", async () => {
    const ctx = setupComputerViby({ mode: "go" });
    ctx.svc.orchestrator.computerSettleMs = { app: 1, browser: 1, desktop: 1 };
    const shotPath = path.join(tempDir(), "rec.jpg");
    fs.writeFileSync(shotPath, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
    let shotCalls = 0;
    const clicks: string[] = [];
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [{ address: "0x77", class: "notes", title: "Notes", workspace: "1", at: [0, 0], size: [800, 600], focused: true }],
      screenshot: async (opts) => {
        shotCalls += 1;
        // Desktop targeted capture fails once -> falls back to untargeted desktop capture.
        if (opts?.surface === "desktop" && opts?.target) throw new Error("window gone");
        return { path: shotPath, mediaType: "image/jpeg", surface: opts?.surface ?? "desktop", summary: "Captured", details: 'Surface: desktop\n- [#9] "Save" at (100, 100)' };
      },
      act: async (req) => {
        clicks.push(req.target);
        if (req.target === "id:52") throw new Error("No captured element matched id:52. Take a fresh screenshot first.");
        return `Clicked ${req.target}.`;
      },
    };

    let call = 0;
    ctx.svc.orchestrator.runner = async () => {
      call += 1;
      if (call === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            session_id: "s-edge",
            structured_output: {
              say: "",
              steps: [
                { kind: "computer", action: "focus-window", target: "Notes", options: "surface=desktop" },
                { kind: "computer", action: "click", target: "id:52", options: "surface=desktop" },
              ],
            },
          }),
          stderr: "",
          timedOut: false,
        };
      }
      // Call 2: reject image -> triggers textOnlyScreen retry (call 3).
      if (call === 2) return { code: 1, stdout: "", stderr: "Images are not supported by this model", timedOut: false };
      // Call 3: session gone -> triggers fresh session retry (call 4).
      if (call === 3) return { code: 1, stdout: "", stderr: "Session not found", timedOut: false };
      // Call 4: malformed non-JSON -> triggers JSON repair (call 5).
      if (call === 4) return { code: 0, stdout: "not valid json", stderr: "", timedOut: false };
      // Call 5: empty plan -> triggers empty-recovery retry (call 6).
      if (call === 5) return { code: 0, stdout: JSON.stringify({ session_id: "s-edge-2", structured_output: { say: "", steps: [] } }), stderr: "", timedOut: false };
      // Call 6: final adapted click.
      return {
        code: 0,
        stdout: JSON.stringify({ session_id: "s-edge-2", structured_output: { say: "Saved after recovery.", steps: [{ kind: "computer", action: "click", target: "id:9", options: "surface=desktop" }] } }),
        stderr: "",
        timedOut: false,
      };
    };

    await ctx.svc.orchestratorAsk("click Save in Notes");
    const last = ctx.svc.orchestratorView().turns.at(-1)!;
    expect(last.plan).toBe("done");
    expect(last.text).toBe("Saved after recovery.");
    expect(shotCalls).toBeGreaterThanOrEqual(2);
    expect(clicks).toEqual(["address:0x77", "id:52", "id:9"]);

    // Watch status edge branches: Local AI unconfigured, Local AI blocked by Strict Offline, Strict Offline with cloud CLI, missing binary, and no planner.
    const watchCfg = (engine: string) => ({ model: "", effort: "", perHour: 10, engine });
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, watch: watchCfg("local") }, local: { ...ctx.svc.getSettings().local, enabled: false } });
    expect(ctx.svc.orchestratorView().watchStatus?.reason).toContain("Local AI is not enabled");

    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, watch: watchCfg("local") },
      local: { ...ctx.svc.getSettings().local, enabled: true, url: "http://100.64.0.9:8080", model: "qwen" },
      security: { ...ctx.svc.getSettings().security, strictOffline: true },
    });
    expect(ctx.svc.orchestratorView().watchStatus?.reason).toContain("Strict Offline Mode blocks a Local AI server");

    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, watch: watchCfg("claude") },
      security: { ...ctx.svc.getSettings().security, strictOffline: true },
    });
    expect(ctx.svc.orchestratorView().watchStatus?.reason).toContain("Strict Offline Mode blocks cloud CLIs");

    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, watch: watchCfg("claude") },
      security: { ...ctx.svc.getSettings().security, strictOffline: false },
    });
    ctx.host.resolveBin = () => null;
    expect(ctx.svc.orchestratorView().watchStatus?.reason).toContain("isn't available on PATH");

    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "", watch: watchCfg("") },
      local: { ...ctx.svc.getSettings().local, enabled: false },
    });
    expect(ctx.svc.orchestratorView().watchStatus?.reason).toContain("No watch-capable CLI");

    await ctx.svc.close();
  });
});
