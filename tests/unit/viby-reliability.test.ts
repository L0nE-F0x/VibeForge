import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { orchestratorRules, VIBY_RULES_VERSION, type PlanContext, type RawPlan } from "../../src/core/orchestrator.js";
import { formatLiveUpdate, liveSectionFingerprints } from "../../src/core/service/orchestrator-utils.js";
import { discussionOnly, informationOnly } from "../../src/shared/orchestrator-intent.js";
import { mayTryLocal, resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import { isDeliberateGo, planAnswer } from "../../src/shared/plan-answer.js";
import { extractLoopbackUrls } from "../../src/shared/terminal-links.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { open } from "./fixtures/message-clis.js";
import { setup, until } from "./fixtures/service-harness.js";

function makeContext(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    engines: [
      { id: "claude", label: "Claude Code", available: true },
      { id: "codex", label: "Codex", available: true },
    ],
    defaultEngine: "claude",
    workspaces: [{ id: "ws-1", name: "Garden", folder: "/tmp/garden", git: true }],
    running: [],
    agents: [],
    skills: [],
    routines: [],
    tasks: [],
    chats: [],
    runs: [],
    copies: [],
    ...overrides,
  };
}

function desk(answers: RawPlan[] = [], mode: "go" | "plan" | "never" = "go") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  rows.engines.push(
    { id: "claude", label: "Claude Code", bin: "pasty", args: [] },
    { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] },
  );
  fs.writeFileSync(file, JSON.stringify(rows));
  ctx.svc.saveSettings({
    defaultEngine: "claude",
    orchestrator: { engine: "claude", mode, model: "opus", projectsFolder: "" },
  });
  const dir = path.join(ctx.place, "Garden");
  fs.mkdirSync(dir);
  const workspace = ctx.svc.addWorkspace(dir).workspaces[0];
  const calls: string[][] = [];
  ctx.svc.orchestrator.runner = async (argv) => {
    calls.push(argv);
    return {
      code: 0,
      stdout: JSON.stringify({ structured_output: answers.shift() ?? { say: "Done.", steps: [] } }),
      stderr: "",
      timedOut: false,
    };
  };
  const last = () => ctx.svc.orchestratorView().turns.at(-1)!;
  return { ...ctx, last, workspace, calls };
}

describe("Viby intent, confirmation, reflex, rules and live deltas", () => {
  it("allows polite imperatives through discussionOnly while keeping true discussion blocked", () => {
    expect(discussionOnly("Can we open Chrome?")).toBe(false);
    expect(discussionOnly("Could we start Codex in Garden?")).toBe(false);
    expect(discussionOnly("Can we discuss opening Tasks?")).toBe(true);
    expect(discussionOnly("Could we brainstorm ideas for Garden?")).toBe(true);
  });

  it("recognizes explicit imperative clauses inside question-shaped asks in informationOnly", () => {
    expect(informationOnly("What is failing, and start Codex to fix it?")).toBe(false);
    expect(informationOnly("What is Claude doing?")).toBe(true);
  });

  it("accepts natural explicit confirmation phrases while preserving safety exclusions", () => {
    for (const phrase of ["yes, go ahead", "go ahead and run it", "yes, open it", "go ahead and start it", "run that plan"]) {
      expect(planAnswer(phrase)).toBe("go");
      expect(isDeliberateGo(phrase)).toBe(true);
    }
    expect(planAnswer("alright, do the thing you said")).toBeNull();
    expect(planAnswer("yes, that")).toBeNull();
    expect(planAnswer("And what would that push, exactly?")).toBeNull();
  });

  it("skips local regex reflexes for conversational or multi-sentence requests", () => {
    const ctx = makeContext();
    expect(mayTryLocal("open Tasks")).toBe(true);
    expect(resolveLocalReflex("open Tasks", ctx)).toMatchObject({ kind: "steps", tag: "show" });

    expect(mayTryLocal("open Tasks because I want to review the failed runs first")).toBe(false);
    expect(resolveLocalReflex("open Tasks because I want to review the failed runs first", ctx)).toBeNull();

    expect(mayTryLocal("Open Code. Then check the logs.")).toBe(false);
    expect(resolveLocalReflex("Open Code. Then check the logs.", ctx)).toBeNull();
  });

  it("supports slimSettings for local planners while keeping full settings by default", () => {
    const ctx = makeContext();
    const full = orchestratorRules(ctx);
    const slim = orchestratorRules(ctx, { slimSettings: true });
    expect(VIBY_RULES_VERSION).toMatch(/^4\.10\./);
    expect(full).toContain("Choosing the right step:");
    expect(full).toContain("terminalLocalLinkTarget");
    expect(slim).toContain("Choosing the right step:");
    expect(slim).toContain('inspect("settings")');
    expect(slim).not.toContain("terminalLocalLinkTarget");
  });

  it("emits live deltas when watch, proactive rules, active proactive call, or rambles change", () => {
    const base = makeContext();
    const prev = liveSectionFingerprints(base);
    expect(formatLiveUpdate(base, prev)).toBe("");

    const withAll = makeContext({
      watch: { until: Date.UTC(2026, 11, 25, 18, 0), over: ["Claude Code · Garden"], goal: "Finish tests", allowed: ["prompts"], needs: 1 },
      proactiveRules: [{ id: "pr-1", name: "Build ready", active: true, conditions: [] }],
      activeProactive: { callId: "call-1", workspace: "Garden", workspaceId: "ws-1", summary: "Build succeeded" },
      rambles: [{ title: "Fix menu spacing", targetKind: "existing", targetName: "Garden" }],
    });
    const delta = formatLiveUpdate(withAll, prev);
    expect(delta).toContain("- Watch: until 2026-12-25T18:00:00.000Z");
    expect(delta).toContain("- Proactive voice: rules pr-1: Build ready (active); latest call (Garden): Build succeeded");
    expect(delta).toContain('- RambleVibes inbox: "Fix menu spacing" [existing: Garden]');

    const cleared = formatLiveUpdate(base, liveSectionFingerprints(withAll));
    expect(cleared).toContain("- Watch: off");
    expect(cleared).toContain("- Proactive voice: rules none");
    expect(cleared).toContain("- RambleVibes inbox: none");
  });

  it("extracts unique loopback URLs cleanly and ignores external URLs", () => {
    const text = [
      "Preview at http://127.0.0.1:47110/City/Review/reading.html, or https://localhost:5173/app).",
      "Duplicate http://127.0.0.1:47110/City/Review/reading.html and external https://example.com/docs.",
      "IPv6 http://[::1]:8080/health!",
    ].join(" ");
    expect(extractLoopbackUrls(text)).toEqual([
      "http://127.0.0.1:47110/City/Review/reading.html",
      "https://localhost:5173/app",
      "http://[::1]:8080/health",
    ]);
  });
});

describe("Viby service reliability and crew localhost handling", () => {
  it("resets stale planner sessions when saved rulesVersion differs from VIBY_RULES_VERSION", async () => {
    const ctx = desk([{ say: "Fresh session.", steps: [] }]);
    const orchDir = path.join(ctx.dataRoot, "orchestrator");
    const threadsDir = path.join(orchDir, "threads");
    fs.mkdirSync(threadsDir, { recursive: true });
    fs.writeFileSync(
      path.join(threadsDir, "thread-old.json"),
      JSON.stringify({
        id: "thread-old",
        title: "Old thread",
        engineId: "claude",
        model: "opus",
        effort: "",
        sessionId: "stale-session-id",
        begun: true,
        rulesVersion: "4.6.1-old",
        turns: [{ id: "t1", at: new Date().toISOString(), from: "user", text: "Hi" }],
      }),
    );
    ctx.svc.orchestratorSelectThread("thread-old");
    await ctx.svc.orchestratorAsk("Summarize Garden");
    expect(ctx.calls).toHaveLength(1);
    expect(ctx.calls[0]).not.toContain("--resume");
    expect(ctx.calls[0]).toContain("--append-system-prompt");
    const saved = JSON.parse(fs.readFileSync(path.join(orchDir, "conversation.json"), "utf8"));
    expect(saved.rulesVersion).toBe(VIBY_RULES_VERSION);
  });

  it("keeps the user's chosen Claude model during voice calls instead of downgrading to haiku", async () => {
    const { svc, calls } = desk([{ say: "Still on Opus.", steps: [] }]);
    svc.orchestratorCall(() => undefined);
    try {
      await svc.orchestratorAsk("What workspaces exist?");
    } finally {
      svc.orchestratorCall(null);
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("opus");
    expect(calls[0]).not.toContain("haiku");
  });

  it("does not taint turns as untrackedRead from passive window lists or routine notes", async () => {
    const { svc, last } = desk([
      { say: "Switching to Tasks", steps: [{ kind: "show", target: "tasks" }] },
    ], "go");
    await svc.orchestratorAsk("open Tasks for me right now because I want to check it");
    await until(() => last().plan === "done");
    expect(last().fromReading).not.toBe(true);
    expect(last().plan).toBe("done");
  });

  it("honors fullControl on explicit non-destructive user requests without spurious lingering stalls", async () => {
    const { svc, last, spawns } = desk([
      { say: "Starting Codex", steps: [{ kind: "start", engine: "codex", workspace: "Garden", prompt: "Fix build" }] },
    ], "never");
    svc.saveSettings({ orchestrator: { engine: "claude", mode: "never", model: "opus", projectsFolder: "", fullControl: true } });
    await svc.orchestratorAsk("Please start Codex in Garden to fix build because the CI failed");
    await until(() => last().plan === "done");
    expect(last().plan).toBe("done");
    expect(spawns).toHaveLength(1);
  });

  it("auto-opens loopback URLs in VibeForge Browser when a linked CLI asks in go mode, and declines external URLs or plan mode", async () => {
    const w = fakeClis();
    const { svc, host } = w.ctx;
    svc.saveSettings({ orchestrator: { engine: "claude", mode: "go", model: "opus", projectsFolder: "" } });
    const opened: Array<{ url: string; opts?: { newTab?: boolean } }> = [];
    host.browserOpen = (url, opts) => {
      opened.push({ url, opts });
    };
    const cli = await open(w, "codex");
    svc.orchestrator.crew.connect(cli.pty, "Build the showcase");

    // 1. Loopback URL in "go" mode opens immediately and answers the CLI.
    const askOk = await svc.tell({
      fromPty: cli.pty,
      to: "viby",
      text: "Please open http://127.0.0.1:47110/City/Review/reading.html in the built-in browser.",
      kind: "question",
    });
    expect(askOk.ok).toBe(true);
    expect(opened).toEqual([{ url: "http://127.0.0.1:47110/City/Review/reading.html", opts: { newTab: true } }]);
    await until(() => svc.orchestratorView().turns.some((t) => t.note?.answer?.text === "Opened http://127.0.0.1:47110/City/Review/reading.html in VibeForge Browser."));

    // 2. External URL is never auto-opened.
    const askExt = await svc.tell({
      fromPty: cli.pty,
      to: "viby",
      text: "Please open https://example.com/report in the built-in browser.",
      kind: "question",
    });
    expect(askExt.ok).toBe(true);
    expect(opened).toHaveLength(1);

    // 3. Plan mode (Ask for everything) without auto/watch does not auto-open.
    svc.saveSettings({ orchestrator: { engine: "claude", mode: "plan", model: "opus", projectsFolder: "" } });
    const askPlan = await svc.tell({
      fromPty: cli.pty,
      to: "viby",
      text: "Please open http://localhost:5173/preview in the built-in browser.",
      kind: "question",
    });
    expect(askPlan.ok).toBe(true);
    expect(opened).toHaveLength(1);
  });
});
