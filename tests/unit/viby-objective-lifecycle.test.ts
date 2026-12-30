import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  computeObjectiveStatus,
  isStatusUpdateQuestion,
  ObjectiveTracker,
  sanitizeSavedObjective,
  verifyStepPostcondition,
} from "../../src/core/service/orchestrator-objective.js";
import { buildAcknowledgmentText, buildVerifiedExecutionReport, sanitizeForSpeech } from "../../src/core/service/orchestrator-report.js";
import { countObjectiveItems, isObjectiveActive, type VibyObjective } from "../../src/shared/orchestrator-objective.js";
import type { OrchestratorStep } from "../../src/shared/orchestrator.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { open, SECOND } from "./fixtures/message-clis.js";
import { setup, until } from "./fixtures/service-harness.js";

const planOut = (say: string, steps: Array<Record<string, unknown>> = []) => ({
  code: 0,
  stdout: JSON.stringify({ structured_output: { say, steps } }),
  stderr: "",
  timedOut: false,
});

function makeStep(patch: Partial<OrchestratorStep>): OrchestratorStep {
  return {
    id: "s1",
    kind: "workspace",
    engineId: "",
    workspaceId: "",
    branch: "",
    prompt: "",
    target: "",
    asked: "",
    state: "planned",
    error: null,
    ptyId: null,
    openedWorkspaceId: null,
    ...patch,
  };
}

function deskWithPlanner(plans: Array<{ say: string; steps: Array<Record<string, unknown>> } | "timeout">, mode: "go" | "plan" | "never" = "never") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8"));
  rows.engines.push(
    { id: "claude", label: "Claude Code", bin: "pasty", args: [] },
    { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] },
  );
  fs.writeFileSync(file, JSON.stringify(rows));
  ctx.svc.saveSettings({
    defaultEngine: "codex",
    orchestrator: { engine: "claude", model: "", mode, terse: true, commands: true, projectsFolder: ctx.place },
  });
  const mainDir = path.join(ctx.place, "Existing");
  fs.mkdirSync(mainDir, { recursive: true });
  const ws = ctx.svc.addWorkspace(mainDir).workspaces[0];
  const calls: string[][] = [];
  ctx.svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
    calls.push(argv);
    const next = plans.shift();
    if (next === "timeout") {
      return { code: null, stdout: "", stderr: "", timedOut: true };
    }
    const chosen = next ?? { say: "All verified.", steps: [] };
    return planOut(chosen.say, chosen.steps);
  });
  return { ...ctx, ws, calls };
}

describe("Durable VibyObjective lifecycle, continuation, and verified reporting", () => {
  it("tracks durable VibyObjective state transitions and persists them in conversation.json", async () => {
    const w = fakeClis();
    const { svc, dataRoot, home } = w.ctx;
    svc.saveSettings({
      defaultEngine: "codex",
      orchestrator: { engine: "claude", model: "", mode: "never", terse: true, projectsFolder: home },
    });
    const newFolder = path.join(home, "Starlight");
    svc.orchestrator.runner = async () =>
      planOut("Setting up Starlight and starting Codex.", [
        { kind: "workspace", action: "create", name: "Starlight", folder: newFolder, git: true },
        { kind: "skill", action: "create", name: "starlight-audio", description: "Audio style guide", prompt: "Warm orchestral synth." },
        { kind: "start", engine: "codex", workspace: "Starlight", prompt: "Draft the design spec", inPlace: true, autoReply: true },
      ]);

    await svc.orchestratorAsk("Create Starlight workspace, audio skill, and start Codex with auto-reply");
    await until(() => !svc.orchestratorView().thinking && svc.orchestratorView().turns.at(-1)?.plan === "done");
    await w.pass(SECOND);

    const view = svc.orchestratorView();
    const obj = view.objective;
    expect(obj).toBeTruthy();
    expect(obj?.status).toBe("completed");
    expect(isObjectiveActive(obj)).toBe(false);

    // Synchronous mutations are "verified"; async CLI launch is "started" (NOT finished!).
    const wsItem = obj!.items.find((i) => i.kind === "workspace");
    const skillItem = obj!.items.find((i) => i.kind === "skill");
    const startItem = obj!.items.find((i) => i.kind === "start");
    expect(wsItem).toMatchObject({ state: "verified", resourceId: expect.any(String) });
    expect(skillItem).toMatchObject({ state: "verified", resourceId: expect.any(String) });
    expect(startItem).toMatchObject({ state: "started", resourceId: expect.any(String), verification: expect.stringMatching(/started and working/i) });

    const counts = countObjectiveItems(obj!);
    expect(counts).toMatchObject({ total: 3, verified: 2, started: 1, pending: 0, failed: 0, blocked: 0, skipped: 0 });

    // Persisted cleanly in conversation.json
    const saved = JSON.parse(fs.readFileSync(path.join(dataRoot, "orchestrator", "conversation.json"), "utf8"));
    expect(saved.objective).toMatchObject({ id: obj!.id, status: "completed" });
    expect(saved.objective.items).toHaveLength(3);

    // Final report explicitly distinguishes verified synchronous completions from started & working CLIs!
    const finalTurn = view.turns.at(-1)!;
    expect(finalTurn.text).toMatch(/Done:/);
    expect(finalTurn.text).toMatch(/Started and working:/i);
    expect(finalTurn.text).not.toMatch(/finished its assignment|completed the design spec/i);

    // Recovery of in-flight running items across restart turns them into blocked (never stuck "running").
    const recovered = sanitizeSavedObjective({
      ...saved.objective,
      status: "running",
      items: [{ id: "oi-x", kind: "start", label: "Start Codex", state: "running" }],
    });
    expect(recovered?.status).toBe("blocked");
    expect(recovered?.items[0]).toMatchObject({ state: "blocked", reason: expect.stringMatching(/restarted/i) });
  });

  it("reproduces Turn #122: mixed mutating + trailing inspect steps continue across rounds without dropping remaining work", async () => {
    const desk = deskWithPlanner([], "never");
    const { svc, place, calls } = desk;
    const queue = [
      // Round 1 (Turn #122 shape): command + workspace(create) + command(ls) + inspect + inspect
      {
        say: "Setting up the workspace and checking its structure.",
        steps: [
          { kind: "command", prompt: "pwd" },
          { kind: "workspace", action: "create", name: "Harry Potter", folder: path.join(place, "Harry Potter"), git: true },
          { kind: "command", prompt: "ls" },
          { kind: "inspect", action: "sessions" },
          { kind: "inspect", action: "watch" },
        ],
      },
      // Round 2 continuation: creates agent & launches CLI!
      {
        say: "Creating the agent and launching Codex now.",
        steps: [
          {
            kind: "agent",
            action: "create",
            name: "HP Art Director",
            engine: "codex",
            workspace: "Harry Potter",
            prompt: "Lead Harry Potter art direction.",
          },
          {
            kind: "start",
            engine: "HP Art Director",
            workspace: "Harry Potter",
            prompt: "Draft the visual bible",
            inPlace: true,
          },
        ],
      },
    ];
    svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      const next = queue.shift() ?? { say: "All verified.", steps: [] };
      return planOut(next.say, next.steps);
    });

    await svc.orchestratorAsk("Create Harry Potter workspace, inspect sessions, create HP Art Director agent, and launch it");
    await vi.waitFor(
      () => {
        expect(svc.orchestratorView().thinking).toBe(false);
        expect(svc.orchestratorView().objective?.status).toBe("completed");
      },
      { timeout: 5000 },
    );

    // Continuation MUST have run (not dropped after round 1!), and the job ends in Viby's own words.
    expect(calls).toHaveLength(3);
    expect(svc.orchestratorView().turns.at(-1)?.text).toBe("All verified.");
    expect(svc.listWorkspaces().workspaces.some((w) => w.name === "Harry Potter")).toBe(true);
    expect(svc.listAgents().some((a) => a.name === "HP Art Director")).toBe(true);
    expect(svc.liveForView().some((s) => s.agentId === svc.listAgents().find((a) => a.name === "HP Art Director")!.id)).toBe(true);

    const obj = svc.orchestratorView().objective;
    expect(obj?.status).toBe("completed");
    expect(obj?.items.some((i) => i.kind === "workspace" && i.state === "verified")).toBe(true);
    expect(obj?.items.some((i) => i.kind === "agent" && i.state === "verified")).toBe(true);
    expect(obj?.items.some((i) => i.kind === "start" && i.state === "started")).toBe(true);
  });

  it("reproduces Turn #142: interleaved computer + inspect(app-ui) continues cleanly and NEVER emits 'Checked app-ui: Captured app...'", async () => {
    const { svc, host, dataRoot, calls } = deskWithPlanner(
      [
        // Round 1 (Turn #142 shape): [computer, inspect(app-ui), computer, inspect(app-ui)]
        {
          say: "Checking the panel.",
          steps: [
            { kind: "computer", action: "click", target: "120,240", options: "surface=app" },
            { kind: "inspect", action: "app-ui" },
            { kind: "computer", action: "scroll", target: "120,240", prompt: "down", options: "surface=app" },
            { kind: "inspect", action: "app-ui" },
          ],
        },
        // Round 2 synthesis
        {
          say: "All sessions are visible and running cleanly.",
          steps: [],
        },
      ],
      "never",
    );
    svc.saveSettings({
      computerUse: {
        on: true,
        app: { see: true, pointer: true, keys: true },
        browser: { see: false, pointer: false, keys: false },
        desktop: { see: false, pointer: false, keys: false },
      },
    });
    const pngPath = path.join(dataRoot, "app-ui.png");
    fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    const acts: string[] = [];
    host.computer = {
      capabilities: async () => ({
        platform: "linux",
        sessionType: "wayland",
        compositor: "hyprland",
        canScreenshot: true,
        canListWindows: true,
        canPointer: true,
        canKeyboard: true,
        canAppUi: true,
      }),
      listWindows: async () => [],
      screenshot: async () => ({ path: pngPath, width: 1568, height: 855, surface: "app", summary: "Captured app (1568x855)", details: "Captured app (1568x855)" }),
      act: async (req) => {
        acts.push(req.action);
        return `Performed ${req.action}`;
      },
    };

    await svc.orchestratorAsk("Scroll through the panel and tell me what sessions are visible");
    await until(() => !svc.orchestratorView().thinking);

    expect(calls).toHaveLength(2);
    expect(acts).toEqual(["click", "scroll"]);
    const allTexts = svc.orchestratorView().turns.map((t) => t.text).join("\n");
    expect(allTexts).not.toContain("Checked app-ui");
    expect(allTexts).not.toContain("Captured app (1568x855)");
    expect(svc.orchestratorView().turns.at(-1)?.text).toContain("All sessions are visible and running cleanly.");
  });

  it("reproduces Turn #138: post-Go continuation runs automatically when a Go-approved plan has trailing inspect/follow-up steps", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const cli = await open(w, "codex");
    const calls: string[][] = [];
    const plans: Array<{ say: string; steps: Array<Record<string, unknown>> }> = [
      // Round 1: Go-gated watch (allow=push) + trailing inspect(watch) & inspect(sessions)
      {
        say: "Press Go to start the watch with push permission.",
        steps: [
          { kind: "watch", action: "start", prompt: "Finish the milestone", schedule: "in 2 hours", options: "allow=push" },
          { kind: "inspect", action: "watch" },
          { kind: "inspect", action: "sessions" },
        ],
      },
      // Post-Go continuation: enables auto-reply after inspecting live state and delivers final report
      {
        say: "Watch is active with push permission; enabling auto-reply now.",
        steps: [{ kind: "talk", action: "auto-reply", target: cli.pty }],
      },
    ];
    svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "never", terse: true, projectsFolder: w.ctx.home } });
    svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      const next = plans.shift() ?? { say: "The watch is on and Codex gets its answers from me.", steps: [] };
      return planOut(next.say, next.steps);
    });

    await svc.orchestratorAsk("Start watch allowing push, check watch and sessions, and enable auto-reply");
    await until(() => svc.orchestratorView().turns.at(-1)?.plan === "waiting");
    const waitingTurn = svc.orchestratorView().turns.at(-1)!;
    expect(svc.orchestratorView().objective?.status).toBe("waiting_approval");
    expect(calls).toHaveLength(1);

    // User presses Go!
    await svc.orchestratorRun(waitingTurn.id);
    await until(() => !svc.orchestratorView().thinking && svc.orchestratorView().turns.at(-1)?.text === "The watch is on and Codex gets its answers from me.");

    expect(calls).toHaveLength(3);
    expect(svc.orchestrator.watch.current()?.allowed).toEqual(["push"]);
    expect(svc.orchestrator.crew.statusOf(cli.pty).auto).toBe(true);
    expect(svc.orchestratorView().objective?.status).toBe("completed");
    const finalTurn = svc.orchestratorView().turns.at(-1)!;
    expect(finalTurn.text).not.toMatch(/Checked app-ui|Captured app/i);
  });

  it("preserves an active objective when the user asks a mid-objective status update question", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    await open(w, "codex");
    const prompts: string[] = [];
    let callNum = 0;
    svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "plan", terse: true, projectsFolder: w.ctx.home } });
    svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
      callNum += 1;
      prompts.push(argv.join(" "));
      if (callNum === 1) {
        return planOut("Ready to create the workspace and start Watch once you press Go.", [
          { kind: "workspace", action: "create", name: "Hogwarts", folder: path.join(w.ctx.home, "Hogwarts"), git: true },
          { kind: "watch", action: "start", prompt: "Monitor everything", schedule: "in 2 hours" },
        ]);
      }
      return planOut("The workspace creation and watch setup are still waiting for your Go.", []);
    });

    expect(isStatusUpdateQuestion("Give me an update on what you did and what's left")).toBe(true);
    expect(isStatusUpdateQuestion("Create workspace Hogwarts and start Codex")).toBe(false);

    await svc.orchestratorAsk("Create Hogwarts workspace and keep watch");
    await until(() => svc.orchestratorView().turns.at(-1)?.plan === "waiting");
    const originalObjective = svc.orchestratorView().objective!;
    expect(originalObjective.status).toBe("waiting_approval");
    expect(originalObjective.items).toHaveLength(2);

    // Mid-objective status update question!
    await svc.orchestratorAsk("Give me an update on what you did and what's left");
    await until(() => !svc.orchestratorView().thinking);

    // Planner received active objective details in context AND objective was NOT abandoned/replaced!
    expect(prompts[1]).toContain("Active objective");
    expect(prompts[1]).toContain("Hogwarts");
    expect(svc.orchestratorView().objective?.id).toBe(originalObjective.id);
    expect(svc.orchestratorView().objective?.status).toBe("waiting_approval");
    expect(svc.orchestratorView().turns.at(-1)?.text).toContain("waiting for your Go");
  });

  it("produces clean, truthful, speakable reports on partial failures, round-limit exhaustion, planner timeout, and terse mode without duplicating Done/Skipped", async () => {
    // 1. Unit tests on buildVerifiedExecutionReport: Turn #126 duplicate Done/Skipped & raw capture noise & terse mode & spoken sanitization
    const report126 = buildVerifiedExecutionReport({
      steps: [
        makeStep({ id: "s1", kind: "watch", action: "change", state: "done", asked: "Base Reality (3 CLIs)", result: "Updated Watch until 16:00." }),
        makeStep({ id: "s2", kind: "watch", action: "change", state: "skipped", asked: "Harry Potter (3 CLIs)", error: "Upstream launch failed" }),
        makeStep({ id: "s3", kind: "start", engineId: "codex", state: "done", ptyId: "pty-99", asked: "Codex · Harry Potter", verification: "Started and working (pty-99)." }),
        makeStep({ id: "s4", kind: "inspect", action: "app-ui", state: "done", result: "Captured app (1568x855)" }),
      ],
      terse: true,
    });
    // Never emits raw capture receipt
    expect(report126.text).not.toContain("Captured app");
    expect(report126.text).not.toContain("Checked app-ui");
    // Distinguishes started & working separately from verified/done
    expect(report126.text).toMatch(/Started and working:/i);
    // Never contradicts itself with identical "updating Watch" in both Done and Skipped
    expect(report126.text).toContain("Upstream launch failed");
    expect(report126.text).not.toMatch(/Done: updating Watch\. Skipped: updating Watch\./i);
    // Spoken output strips raw pty ids and markdown
    expect(report126.spoken).not.toContain("pty-99");
    expect(sanitizeForSpeech("**Done** on `pty-123` (`00000000-0000-4000-8000-000000000001`) at [file](file:///tmp/a.ts) Checked app-ui: Captured app (1568x855)")).toBe(
      "Done on at file",
    );

    // Pre-execution acknowledgment for multi-step request
    const ack = buildAcknowledgmentText([
      makeStep({ id: "w1", kind: "workspace", action: "create", name: "Harry Potter" }),
      makeStep({ id: "sk1", kind: "skill", action: "create", name: "wizarding-world" }),
      makeStep({ id: "st1", kind: "start", engineId: "codex", asked: "Spec Writer" }),
      makeStep({ id: "ar1", kind: "talk", action: "auto-reply", target: "all" }),
      makeStep({ id: "wa1", kind: "watch", action: "change" }),
    ]);
    expect(ack).toMatch(/Harry Potter/i);
    expect(ack).toMatch(/auto-reply/i);
    expect(ack).toMatch(/updating Watch/i);

    // 2. Round-limit exhaustion: planner keeps returning inspect(app-ui) past MAX_INSPECT_ROUNDS
    const endless = Array.from({ length: 20 }, () => ({
      say: "",
      steps: [{ kind: "inspect", action: "app-ui" }],
    }));
    const d1 = deskWithPlanner(endless, "never");
    const pngPath = path.join(d1.dataRoot, "ui.png");
    fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    d1.svc.saveSettings({
      computerUse: { on: true, app: { see: true, pointer: false, keys: false }, browser: { see: false, pointer: false, keys: false }, desktop: { see: false, pointer: false, keys: false } },
    });
    d1.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: false, canKeyboard: false, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => ({ path: pngPath, width: 1200, height: 800, surface: "app", summary: "Captured app (1200x800)", details: "Captured app (1200x800)" }),
      act: async () => "",
    };
    await d1.svc.orchestratorAsk("Look at the app UI repeatedly");
    await until(() => !d1.svc.orchestratorView().thinking);
    const exhaustedTurn = d1.svc.orchestratorView().turns.at(-1)!;
    expect(exhaustedTurn.text).not.toContain("Captured app (1200x800)");
    expect(exhaustedTurn.text).not.toContain("Checked app-ui");
    expect(exhaustedTurn.text.length).toBeGreaterThan(10);

    // 3. Planner timeout on continuation after mutating step already ran: truthful partial summary, never pretending unrun work succeeded
    const d2 = deskWithPlanner(
      [
        {
          say: "Creating the skill and checking state.",
          steps: [
            { kind: "skill", action: "create", name: "lighting-guide", description: "Lighting", prompt: "Warm candlelight." },
            { kind: "inspect", action: "sessions" },
          ],
        },
        "timeout",
      ],
      "never",
    );
    await d2.svc.orchestratorAsk("Create lighting-guide skill and check sessions");
    await until(() => !d2.svc.orchestratorView().thinking);
    expect(d2.svc.listSkills().some((s) => s.name === "lighting-guide")).toBe(true);
    const timeoutTurn = d2.svc.orchestratorView().turns.at(-1)!;
    expect(timeoutTurn.text).toMatch(/lighting-guide|skill/i);
    expect(timeoutTurn.text).toMatch(/timed out|timeout|didn't finish|stopped/i);
    expect(timeoutTurn.text).not.toContain("Checked app-ui");

    // 4. ObjectiveTracker status transitions & helper coverage
    const obj: VibyObjective = ObjectiveTracker.create({
      threadId: "th-1",
      requestText: "Do three things",
      origin: "phone",
      now: "2026-12-26T04:20:00.000Z",
      steps: [
        makeStep({ id: "a", kind: "workspace", action: "create", name: "A" }),
        makeStep({ id: "b", kind: "start", engineId: "codex", workspaceId: "new:a" }),
      ],
    });
    expect(obj.items.find((i) => i.stepId === "b")?.dependsOn).toEqual(["a"]);
    ObjectiveTracker.markRunning(obj, makeStep({ id: "a", kind: "workspace" }), "2026-12-26T04:20:01.000Z");
    expect(computeObjectiveStatus(obj.items)).toBe("running");
    ObjectiveTracker.markPostcondition(obj, makeStep({ id: "a", kind: "workspace" }), { state: "verified", resourceId: "ws-a", verification: "Workspace A verified." }, "2026-12-26T04:20:02.000Z");
    ObjectiveTracker.markFailed(obj, makeStep({ id: "b", kind: "start" }), "Engine not installed", "2026-12-26T04:20:03.000Z", { needsHuman: "Install codex." });
    ObjectiveTracker.finalize(obj, "2026-12-26T04:20:04.000Z");
    expect(obj.status).toBe("partial");
    expect(ObjectiveTracker.summarizeStatus(obj)).toContain("Verified:");
    expect(ObjectiveTracker.formatForPrompt(obj)).toContain("needs human: Install codex.");

    // Direct verifyStepPostcondition failure checks
    const w = fakeClis();
    expect(
      verifyStepPostcondition(
        { core: w.ctx.svc, crew: w.ctx.svc.orchestrator.crew, watch: w.ctx.svc.orchestrator.watch, messages: w.ctx.svc["messages"] },
        makeStep({ id: "dead", kind: "start", ptyId: "pty-missing", error: "Spawn failed" }),
      ),
    ).toMatchObject({ state: "failed", reason: "Spawn failed" });
  });
});
