import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findRunningMatches, orchestratorRules, resolvePlan, stepIssue, type PlanContext, type RawStep } from "../../src/core/orchestrator.js";
import { normalizeTalkAction } from "../../src/shared/orchestrator-actions.js";
import { classifyStepRisk, shouldAutoRunPlan } from "../../src/shared/orchestrator-risk.js";
import type { OrchestratorTurn } from "../../src/shared/orchestrator.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { open, SECOND } from "./fixtures/message-clis.js";
import { setup, until } from "./fixtures/service-harness.js";
import { onWatch, watch } from "./fixtures/watch-clis.js";

const planOut = (say: string, steps: Array<Record<string, unknown>> = []) => ({
  code: 0,
  stdout: JSON.stringify({ structured_output: { say, steps } }),
  stderr: "",
  timedOut: false,
});

function setVibyPlans(w: World, mode: "go" | "plan" | "never", ...plans: Array<{ say: string; steps: Array<Record<string, unknown>> }>) {
  w.ctx.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode, projectsFolder: "" } });
  const runner = vi.fn(async () => {
    const next = plans.shift() ?? { say: "The mobile layout.", steps: [] };
    return planOut(next.say, next.steps);
  });
  w.ctx.svc.orchestrator.runner = runner;
  return {
    runner,
    ask: async (words: string): Promise<OrchestratorTurn> => {
      await w.ctx.svc.orchestrator.ask(words);
      await vi.waitFor(() => {
        const turn = w.ctx.svc.orchestratorView().turns.at(-1);
        expect(turn?.plan).not.toBe("running");
      }, 5000);
      await w.pass(SECOND);
      return w.ctx.svc.orchestratorView().turns.at(-1)!;
    },
  };
}

describe("Viby per-session & bulk Auto-reply", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("enables per-session auto-reply BEFORE any status or question card exists and auto-answers the first question", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const silent = await open(w, "codex");
    const silentViaPlan = await open(w, "claude");
    const { ask, runner } = setVibyPlans(
      w,
      "go",
      { say: "Enabling auto-reply.", steps: [{ kind: "talk", action: "auto-reply", target: silentViaPlan.pty }] },
      { say: "Use the dark palette.", steps: [] },
      { say: "Use Vitest.", steps: [] },
    );

    // Neither CLI has sent any status or question card yet, and neither is linked.
    expect(svc.orchestrator.crew.statusOf(silent.pty)).toMatchObject({ linked: false, auto: false, openQuestions: 0 });
    expect(svc.orchestrator.crew.statusOf(silentViaPlan.pty)).toMatchObject({ linked: false, auto: false, openQuestions: 0 });
    expect(svc.orchestratorView().turns).toHaveLength(0);

    // 1. Direct CrewChannel.setAutoReply on silent CLI before any card exists.
    const enabled = svc.orchestrator.crew.setAutoReply(silent.pty, true);
    expect(enabled).toEqual({ ok: true, ptyId: silent.pty, auto: true, planner: "claude", answeredOpen: 0 });
    expect(svc.orchestrator.crew.statusOf(silent.pty)).toMatchObject({ linked: true, auto: true, planner: "claude", openQuestions: 0 });

    // 2. Native Viby talk(auto-reply) step on another silent CLI.
    const turn = await ask("Turn on auto-reply for Claude Code");
    expect(turn.steps?.[0]).toMatchObject({ kind: "talk", action: "auto-reply", state: "done", verified: true });
    expect(svc.orchestrator.crew.statusOf(silentViaPlan.pty)).toMatchObject({ linked: true, auto: true, planner: "claude" });

    // 3. Direct respond(ptyId, "pause" | "auto") works on a live ptyId without a card.
    expect(await svc.orchestrator.crew.respond(silent.pty, "pause")).toBe(true);
    expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(false);
    expect(await svc.orchestrator.crew.respond(silent.pty, "auto")).toBe(true);
    expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(true);

    // 4. First question from each silent CLI is answered automatically without clicking any UI card.
    const first = await svc.orchestrator.crew.receive(silent.pty, "ask", "Which palette should I use?", 5000, new AbortController().signal);
    expect(first).toMatchObject({ ok: true, by: "viby", reply: "Use the dark palette." });
    const second = await svc.orchestrator.crew.receive(silentViaPlan.pty, "ask", "Which test runner?", 5000, new AbortController().signal);
    expect(second).toMatchObject({ ok: true, by: "viby", reply: "Use Vitest." });
    expect(runner).toHaveBeenCalledTimes(3);

    // 5. Enabling auto-reply when an open non-watched question already exists answers it immediately.
    const third = await open(w, "codex");
    svc.orchestrator.crew.connect(third.pty, "Check styles");
    const waiting = svc.orchestrator.crew.receive(third.pty, "ask", "Keep border radius?", 5000, new AbortController().signal);
    await until(() => svc.orchestrator.crew.statusOf(third.pty).openQuestions === 1);
    const res = svc.orchestrator.crew.setAutoReply(third.pty, true);
    expect(res).toMatchObject({ ok: true, ptyId: third.pty, auto: true, answeredOpen: 1 });
    expect(await waiting).toMatchObject({ ok: true, by: "viby" });
  });

  it("supports bulk enable/disable auto-reply by workspace, explicit session list (agents), and all running sessions without cross-workspace bleed", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const baseDir = path.join(w.ctx.home, "Base Reality");
    const hpDir = path.join(w.ctx.home, "Harry Potter");
    fs.mkdirSync(baseDir, { recursive: true });
    fs.mkdirSync(hpDir, { recursive: true });
    const wsBase = svc.addWorkspace(baseDir).workspaces.find((ws) => ws.path === baseDir)!;
    const wsHp = svc.addWorkspace(hpDir).workspaces.find((ws) => ws.path === hpDir)!;

    const b1 = await open(w, "codex", { open: { workspaceId: wsBase.id } });
    const b2 = await open(w, "claude", { open: { workspaceId: wsBase.id } });
    const h1 = await open(w, "codex", { open: { workspaceId: wsHp.id } });
    const h2 = await open(w, "claude", { open: { workspaceId: wsHp.id } });

    const { ask } = setVibyPlans(
      w,
      "go",
      // 1. Workspace-scoped enable (Base Reality only, even with target: "all")
      { say: "Enabling Base Reality.", steps: [{ kind: "talk", action: "auto-reply", workspace: "Base Reality", target: "all" }] },
      // 2. Workspace-scoped disable via falsy options alias
      { say: "Disabling Base Reality.", steps: [{ kind: "talk", action: "auto-reply", workspace: "Base Reality", options: "autoReply=off" }] },
      // 3. Explicit session list across workspaces
      { say: "Enabling selected pair.", steps: [{ kind: "talk", action: "auto-reply", agents: [b1.pty, h1.pty] }] },
      // 4. Enable across ALL running sessions
      { say: "Enabling all.", steps: [{ kind: "talk", action: "auto-reply", target: "all" }] },
      // 5. Disable across ALL running sessions
      { say: "Disabling all.", steps: [{ kind: "talk", action: "stop-auto-reply", target: "all" }] },
    );

    const status = (pty: string) => svc.orchestrator.crew.statusOf(pty).auto;

    await ask("Enable auto-reply for all sessions in Base Reality");
    expect([status(b1.pty), status(b2.pty), status(h1.pty), status(h2.pty)]).toEqual([true, true, false, false]);

    await ask("Turn auto-reply off for Base Reality");
    expect([status(b1.pty), status(b2.pty), status(h1.pty), status(h2.pty)]).toEqual([false, false, false, false]);

    await ask("Turn on auto-reply for those two sessions");
    expect([status(b1.pty), status(b2.pty), status(h1.pty), status(h2.pty)]).toEqual([true, false, true, false]);

    await ask("Enable auto-reply across all running sessions");
    expect([status(b1.pty), status(b2.pty), status(h1.pty), status(h2.pty)]).toEqual([true, true, true, true]);

    await ask("Disable auto-reply across all running sessions");
    expect([status(b1.pty), status(b2.pty), status(h1.pty), status(h2.pty)]).toEqual([false, false, false, false]);

    // Check normalizeTalkAction aliases
    expect(normalizeTalkAction("autoReply")).toBe("auto-reply");
    expect(normalizeTalkAction("auto", "off")).toBe("stop-auto-reply");
    expect(normalizeTalkAction("enable-auto-reply", "", "enabled=false")).toBe("stop-auto-reply");
    expect(normalizeTalkAction("pause-auto-reply")).toBe("stop-auto-reply");
    expect(normalizeTalkAction("draft-reply")).toBe("draft");
    expect(normalizeTalkAction("dismiss-question")).toBe("dismiss");
  });

  it("enables auto-reply directly on start via autoReply: true and options: 'autoReply=on'", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const { ask } = setVibyPlans(
      w,
      "never",
      {
        say: "Launching both sessions with auto-reply.",
        steps: [
          { kind: "start", engine: "codex", workspace: w.workspace.name, prompt: "Build inventory", inPlace: true, autoReply: true },
          { kind: "start", engine: "claude", workspace: w.workspace.name, prompt: "Review audio", inPlace: true, options: "autoReply=on" },
        ],
      },
      { say: "Use a grid layout.", steps: [] },
    );

    const turn = await ask("Start Codex and Claude in place with auto-reply on");
    const launched = (turn.steps ?? []).map((s) => s.ptyId).filter((id): id is string => Boolean(id));
    expect(launched).toHaveLength(2);
    for (const ptyId of launched) {
      expect(svc.orchestrator.crew.statusOf(ptyId)).toMatchObject({ linked: true, auto: true, planner: "claude" });
    }
    const answered = await svc.orchestrator.crew.receive(launched[0], "ask", "Grid or list?", 5000, new AbortController().signal);
    expect(answered).toMatchObject({ ok: true, by: "viby", reply: "Use a grid layout." });
  });

  it("preserves link.auto across follow-up tell messages (connect) AND across >40 trimmed status report cards (forgetCard)", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const cli = await open(w, "codex");
    const { ask } = setVibyPlans(
      w,
      "go",
      { say: "Sending follow-up.", steps: [{ kind: "tell", target: cli.pty, prompt: "Also add keyboard navigation." }] },
      { say: "Bind Tab and arrows.", steps: [] },
    );

    expect(svc.orchestrator.crew.setAutoReply(cli.pty, true)).toMatchObject({ ok: true, auto: true });

    // 1. Follow-up direct connect() preserves auto-reply.
    svc.orchestrator.crew.connect(cli.pty, "Updated assignment directly");
    expect(svc.orchestrator.crew.statusOf(cli.pty).auto).toBe(true);

    // 2. Follow-up Viby tell step preserves auto-reply.
    await ask("Tell Codex to also add keyboard navigation");
    await w.pass(3 * SECOND);
    expect(svc.orchestrator.crew.statusOf(cli.pty).auto).toBe(true);

    // 3. Flood >40 status reports (and increase maxMessages so cards are appended & trimmed via forgetCard).
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxMessages: 0 } });
    for (let i = 1; i <= 45; i += 1) {
      const res = await svc.orchestrator.crew.receive(cli.pty, "status", `Progress update #${i}`, undefined, new AbortController().signal);
      expect(res).toEqual({ ok: true });
    }
    const statusCards = svc.orchestratorView().turns.filter((t) => t.note?.kind === "status");
    expect(statusCards.length).toBeLessThanOrEqual(40);
    // Auto-reply MUST survive forgetCard() trimming!
    expect(svc.orchestrator.crew.statusOf(cli.pty).auto).toBe(true);

    const reply = await svc.orchestrator.crew.receive(cli.pty, "ask", "Which keys?", 5000, new AbortController().signal);
    expect(reply).toMatchObject({ ok: true, by: "viby", reply: "Bind Tab and arrows." });
  });

  it("keeps Watch permissions and membership strictly independent of per-session auto-reply", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    setVibyPlans(w, "go");
    const a = await open(w, "codex");
    const b = await open(w, "claude");

    expect(svc.orchestrator.crew.setAutoReply(a.pty, true)).toMatchObject({ ok: true, auto: true });
    expect(svc.orchestrator.crew.statusOf(b.pty).auto).toBe(false);

    // Start Watch over both with zero extra permissions.
    watch(w, [a, b], { goal: "Ship the release", allowed: [] });
    expect(onWatch(w)?.watched.map((x) => x.ptyId).sort()).toEqual([a.pty, b.pty].sort());
    expect(svc.orchestrator.crew.statusOf(a.pty).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(b.pty).auto).toBe(false);

    // Changing watch permissions or removing session `a` leaves per-session auto-reply untouched.
    svc.orchestrator.changeWatch({ allowed: ["prompts"], ptyIds: [b.pty] });
    expect(onWatch(w)?.allowed).toEqual(["prompts"]);
    expect(svc.orchestrator.crew.statusOf(a.pty).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(b.pty).auto).toBe(false);

    // Toggling auto-reply on `b` on and off leaves Watch membership & permissions untouched.
    expect(svc.orchestrator.crew.setAutoReply(b.pty, true)).toMatchObject({ ok: true, auto: true });
    expect(onWatch(w)).toMatchObject({ allowed: ["prompts"], watched: [expect.objectContaining({ ptyId: b.pty })] });
    expect(svc.orchestrator.crew.setAutoReply(b.pty, false)).toMatchObject({ ok: true, auto: false });
    expect(onWatch(w)).toMatchObject({ allowed: ["prompts"], watched: [expect.objectContaining({ ptyId: b.pty })] });

    // Stopping Watch completely leaves `a`'s per-session auto-reply active!
    svc.orchestrator.watch.stop();
    expect(onWatch(w)).toBeUndefined();
    expect(svc.orchestrator.crew.statusOf(a.pty).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(b.pty).auto).toBe(false);
  });

  it("enforces all blocked/error cases: stopped session, exited CLI, agentTalk off, controlSocketPolicy, ineligible codex AGENTS.md, and App Lock", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    setVibyPlans(w, "go");
    const a = await open(w, "codex");
    const b = await open(w, "claude");

    // 1. Stopped session (talk.stop)
    svc.stopTalk(a.pty);
    expect(svc.orchestrator.crew.setAutoReply(a.pty, true)).toMatchObject({ ok: false, ptyId: a.pty, error: expect.stringMatching(/stopped/i) });

    // 2. Exited CLI
    await w.quit(a.pty);
    expect(svc.orchestrator.crew.setAutoReply(a.pty, true)).toMatchObject({ ok: false, ptyId: a.pty, error: expect.stringMatching(/isn't running|not running/i) });

    // 3. agentTalk.on = false
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: false } });
    expect(svc.orchestrator.crew.setAutoReply(b.pty, true)).toMatchObject({ ok: false, ptyId: b.pty, error: expect.stringMatching(/Agent Talk|turned off/i) });
    svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: true } });

    // 4. controlSocketPolicy !== "full"
    svc.saveSettings({ security: { controlSocketPolicy: "voice-only" } });
    expect(svc.orchestrator.crew.setAutoReply(b.pty, true)).toMatchObject({ ok: false, ptyId: b.pty, error: expect.stringMatching(/Control Socket Policy|Full/i) });
    svc.saveSettings({ security: { controlSocketPolicy: "full" } });

    // 5. Codex planner with $CODEX_HOME/AGENTS.md present (ineligible planner)
    vi.stubEnv("CODEX_HOME", w.ctx.home);
    fs.writeFileSync(path.join(w.ctx.home, "AGENTS.md"), "Private global instructions");
    svc.saveSettings({ orchestrator: { engine: "codex", model: "", mode: "go", projectsFolder: "" } });
    expect(svc.orchestrator.crew.setAutoReply(b.pty, true)).toMatchObject({ ok: false, ptyId: b.pty });
    fs.rmSync(path.join(w.ctx.home, "AGENTS.md"), { force: true });
    svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "go", projectsFolder: "" } });

    // 6. App Lock clears existing auto-reply AND blocks enabling while locked
    expect(svc.orchestrator.crew.setAutoReply(b.pty, true)).toMatchObject({ ok: true, auto: true });
    svc.orchestrator.crew.setLocked(true);
    expect(svc.orchestrator.crew.statusOf(b.pty).auto).toBe(false);
    expect(svc.orchestrator.crew.setAutoReply(b.pty, true)).toMatchObject({ ok: false, error: expect.stringMatching(/locked/i) });
    svc.orchestrator.crew.setLocked(false);

    // 7. Saved conversation.json never leaks crew state or tokens
    const saved = fs.readFileSync(path.join(w.ctx.dataRoot, "orchestrator", "conversation.json"), "utf8");
    expect(saved).not.toMatch(/"crew"|token-/);
  });

  it("unambiguously targets duplicate identical agent instances in the same workspace via ptyId, handle, ordinal #1/#2, and bulk targeting while keeping single-target stop strict", async () => {
    const w = fakeClis();
    const { svc } = w.ctx;
    const baseDir = path.join(w.ctx.home, "Base Reality");
    fs.mkdirSync(baseDir, { recursive: true });
    const ws = svc.addWorkspace(baseDir).workspaces.find((item) => item.path === baseDir)!;
    const director = svc.saveAgent({
      name: "Base Reality Game Director",
      brief: "Direct gameplay architecture.",
      engine: "codex",
      places: [ws.path],
    });
    const narrative = svc.saveAgent({
      name: "Base Reality Narrative Director",
      brief: "Direct story and dialogue.",
      engine: "codex",
      places: [ws.path],
    });

    const d1 = await svc.startEngine({ workspaceId: ws.id, engineId: "codex", agentId: director.id });
    await w.pass(2 * SECOND);
    const d2 = await svc.startEngine({ workspaceId: ws.id, engineId: "codex", agentId: director.id });
    await w.pass(2 * SECOND);
    const nar = await svc.startEngine({ workspaceId: ws.id, engineId: "codex", agentId: narrative.id });
    await w.pass(4 * SECOND);

    const ctx = await svc.orchestrator.context(true);
    const directors = ctx.running.filter((r) => r.agentId === director.id);
    expect(directors).toHaveLength(2);
    expect(directors.map((d) => d.instance).sort()).toEqual([1, 2]);
    expect(directors[0].handle).toBeTruthy();
    expect(directors[1].handle).toBeTruthy();
    expect(directors[0].handle).not.toBe(directors[1].handle);

    const rules = orchestratorRules(ctx);
    expect(rules).toContain("#1");
    expect(rules).toContain("#2");
    expect(rules).toContain("autoReply: off");

    // Verify findRunningMatches precision
    const byId = findRunningMatches(d1.ptyId, ctx.running);
    expect(byId.map((r) => r.id)).toEqual([d1.ptyId]);

    const byHandle = findRunningMatches(directors[1].handle!, ctx.running);
    expect(byHandle.map((r) => r.id)).toEqual([directors[1].id]);

    const firstByOrdinal = findRunningMatches("Base Reality Game Director #1", ctx.running);
    const secondByOrdinal = findRunningMatches("Base Reality Game Director #2", ctx.running);
    expect(firstByOrdinal).toHaveLength(1);
    expect(secondByOrdinal).toHaveLength(1);
    expect(firstByOrdinal[0].id).not.toBe(secondByOrdinal[0].id);

    // Ambiguous single-target stop MUST stay unresolved so Viby never kills the wrong terminal!
    const [ambiguousStop] = resolvePlan({ say: "", steps: [{ kind: "stop", target: "Base Reality Game Director" }] }, ctx);
    expect(stepIssue(ambiguousStop, ctx)).toBe("target");

    // Ordinal stop resolves unambiguously to instance #2.
    const [ordinalStop] = resolvePlan({ say: "", steps: [{ kind: "stop", target: "Base Reality Game Director #2" }] }, ctx);
    expect(stepIssue(ordinalStop, ctx)).toBeNull();
    expect(ordinalStop.target).toBe(secondByOrdinal[0].id);

    // Bulk talk(auto-reply) by duplicate agent name expands to BOTH Game Director instances (and not Narrative Director).
    const [bulkByAgent] = resolvePlan({ say: "", steps: [{ kind: "talk", action: "auto-reply", agents: ["Base Reality Game Director"] }] }, ctx);
    expect(stepIssue(bulkByAgent, ctx)).toBeNull();
    expect(bulkByAgent.agents?.sort()).toEqual([d1.ptyId, d2.ptyId].sort());

    // Bulk talk(auto-reply) by workspace expands to ALL 3 Base Reality sessions!
    const [bulkByWorkspace] = resolvePlan({ say: "", steps: [{ kind: "talk", action: "auto-reply", workspace: "Base Reality" }] }, ctx);
    expect(stepIssue(bulkByWorkspace, ctx)).toBeNull();
    expect(bulkByWorkspace.agents?.sort()).toEqual([d1.ptyId, d2.ptyId, nar.ptyId].sort());

    // Execute targeting via #1, handle (#2), and workspace bulk!
    const { ask } = setVibyPlans(
      w,
      "go",
      { say: "Enabling #1.", steps: [{ kind: "talk", action: "auto-reply", target: "Base Reality Game Director #1" }] },
      { say: "Enabling #2 by handle.", steps: [{ kind: "talk", action: "auto-reply", target: directors[1].handle! }] },
      { say: "Enabling all Base Reality.", steps: [{ kind: "talk", action: "auto-reply", workspace: "Base Reality" }] },
    );
    await ask("Turn on auto-reply for Base Reality Game Director #1");
    expect(svc.orchestrator.crew.statusOf(firstByOrdinal[0].id).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(secondByOrdinal[0].id).auto).toBe(false);

    await ask("Turn on auto-reply for the second Game Director");
    expect(svc.orchestrator.crew.statusOf(directors[1].id).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(nar.ptyId).auto).toBe(false);

    await ask("Enable auto-reply across Base Reality");
    expect(svc.orchestrator.crew.statusOf(d1.ptyId).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(d2.ptyId).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(nar.ptyId).auto).toBe(true);
  });

  it("classifies risk and approval gates accurately for all new headless actions and enforces user-only agent keep-proposal", async () => {
    const ctx: PlanContext = {
      workspaces: [{ id: "ws-1", name: "Harry Potter", folder: "/tmp/hp", git: true }],
      categories: [{ id: "cat-1", name: "Games" }],
      engines: [{ id: "codex", label: "Codex", available: true }],
      running: [{ id: "pty-1", engine: "Codex", workspace: "Harry Potter", folder: "/tmp/hp", working: false, orchestrated: true }],
      agents: [{ id: "ag-1", name: "Art Director", engine: "codex", places: ["/tmp/hp"] }],
      routines: [{ id: "rt-1", name: "Nightly", agent: "Art Director", enabled: true, schedule: "0 2 * * *" }],
      tasks: [{ id: "tk-1", title: "Build HUD", status: "running", workspace: "Harry Potter" }],
      runs: [{ id: "run-1", title: "Previous run", status: "exited", engine: "codex", origin: "code", opened: true }],
      messages: [{ id: "m1", kind: "question", from: "pty-1", to: "viby", age: 0, waits: "open", text: "Which shader?" }],
    };

    const resolveOne = (raw: RawStep) => resolvePlan({ say: "", steps: [raw] }, ctx)[0];

    // 1. talk: auto-reply, stop-auto-reply, draft, dismiss -> low (safe-action), Go-gated in plan mode & fromReading
    for (const raw of [
      { kind: "talk", action: "auto-reply", target: "pty-1" },
      { kind: "talk", action: "stop-auto-reply", target: "pty-1" },
      { kind: "talk", action: "draft", target: "m1" },
      { kind: "talk", action: "dismiss", target: "m1" },
    ] satisfies RawStep[]) {
      const step = resolveOne(raw);
      expect(classifyStepRisk(step, ctx)).toMatchObject({ risk: "low", category: "safe-action" });
      expect(shouldAutoRunPlan([step], ctx, { mode: "go" })).toBe(true);
      expect(shouldAutoRunPlan([step], ctx, { mode: "plan" })).toBe(false);
      expect(shouldAutoRunPlan([step], ctx, { mode: "go", fromReading: true })).toBe(false);
    }

    // 2. workspace: low actions vs high actions (remove, category-delete)
    for (const raw of [
      { kind: "workspace", action: "mute", target: "Harry Potter" },
      { kind: "workspace", action: "unmute", target: "Harry Potter" },
      { kind: "workspace", action: "select", target: "Harry Potter" },
      { kind: "workspace", action: "open-branch", target: "Harry Potter", branch: "feat/audio" },
      { kind: "workspace", action: "category-create", name: "Worlds" },
      { kind: "workspace", action: "category-rename", target: "Games", name: "Interactive" },
      { kind: "workspace", action: "category-move", target: "Games", status: "top" },
      { kind: "workspace", action: "category-assign", workspace: "Harry Potter", target: "Games" },
      { kind: "workspace", action: "category-unassign", workspace: "Harry Potter", target: "Games" },
    ] satisfies RawStep[]) {
      expect(classifyStepRisk(resolveOne(raw), ctx)).toMatchObject({ risk: "low" });
    }
    expect(classifyStepRisk(resolveOne({ kind: "workspace", action: "category-delete", target: "Games" }), ctx)).toMatchObject({ risk: "high", category: "delete" });
    expect(classifyStepRisk(resolveOne({ kind: "workspace", action: "remove", target: "Harry Potter", options: "deleteFiles=true" }), ctx)).toMatchObject({ risk: "high", category: "delete" });

    // 3. agent: drop-proposal (low) vs keep-proposal (high, NEVER auto-run even in never mode, refused at runtime)
    expect(classifyStepRisk(resolveOne({ kind: "agent", action: "drop-proposal", target: "Art Director", places: ["p1"] }), ctx)).toMatchObject({ risk: "low" });
    const keepProp = resolveOne({ kind: "agent", action: "keep-proposal", target: "Art Director", places: ["p1"] });
    expect(classifyStepRisk(keepProp, ctx)).toMatchObject({ risk: "high", category: "outward-or-privilege" });
    expect(shouldAutoRunPlan([keepProp], ctx, { mode: "never" })).toBe(false);

    // 4. routine apply/discard, run restore -> high
    expect(classifyStepRisk(resolveOne({ kind: "routine", action: "apply", target: "Nightly" }), ctx)).toMatchObject({ risk: "high", category: "copy-mutation" });
    expect(classifyStepRisk(resolveOne({ kind: "routine", action: "discard", target: "Nightly" }), ctx)).toMatchObject({ risk: "high", category: "copy-mutation" });
    expect(classifyStepRisk(resolveOne({ kind: "run", action: "restore", target: "run-1" }), ctx)).toMatchObject({ risk: "high", category: "in-place-edit" });

    // 5. task say: plain is low, slash/bang escape is high
    expect(classifyStepRisk(resolveOne({ kind: "task", action: "say", target: "Build HUD", prompt: "Add a health bar" }), ctx)).toMatchObject({ risk: "low", category: "cli-tell" });
    expect(classifyStepRisk(resolveOne({ kind: "task", action: "say", target: "Build HUD", prompt: "!rm -rf dist" }), ctx)).toMatchObject({ risk: "high", category: "outward-or-privilege" });
    expect(classifyStepRisk(resolveOne({ kind: "task", action: "say", target: "Build HUD", prompt: "/clear" }), ctx)).toMatchObject({ risk: "high", category: "outward-or-privilege" });

    // 6. workbench: pane-layout, continue-cutoff, ramble-send, ramble-delete -> low; ramble-clear -> high
    for (const raw of [
      { kind: "workbench", action: "tile-panes", workspace: "Harry Potter" },
      { kind: "workbench", action: "one-row", workspace: "Harry Potter" },
      { kind: "workbench", action: "single-pane", workspace: "Harry Potter" },
      { kind: "workbench", action: "continue-cutoff" },
      { kind: "workbench", action: "ramble-send", target: "r1" },
      { kind: "workbench", action: "ramble-delete", target: "r1" },
    ] satisfies RawStep[]) {
      expect(classifyStepRisk(resolveOne(raw), ctx)).toMatchObject({ risk: "low" });
    }
    expect(classifyStepRisk(resolveOne({ kind: "workbench", action: "ramble-clear" }), ctx)).toMatchObject({ risk: "high", category: "delete" });

    // 7. Runtime check: executing agent(keep-proposal) refuses cleanly honoring docs/principles.md
    const h = setup();
    const file = path.join(h.configRoot, "engines.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    rows.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
    fs.writeFileSync(file, JSON.stringify(rows));
    h.svc.saveSettings({ orchestrator: { engine: "claude", model: "", mode: "never", projectsFolder: "" } });
    h.svc.addWorkspace(h.place);
    const ag = h.svc.saveAgent({ name: "Art Director", brief: "Art direction.", engine: "argy", places: [h.place] });
    h.svc.orchestrator.runner = async () => planOut("Trying to keep proposal.", [{ kind: "agent", action: "keep-proposal", target: ag.name, places: ["p1"] }]);
    await h.svc.orchestratorAsk("Approve Art Director's memory proposal");
    const waiting = h.svc.orchestratorView().turns.at(-1)!;
    expect(waiting.plan).toBe("waiting");
    await h.svc.orchestratorRun(waiting.id);
    const after = h.svc.orchestratorView().turns.find((t) => t.id === waiting.id)!;
    expect(after.steps?.[0]).toMatchObject({ state: "failed", error: expect.stringMatching(/only you|user-only|Memory tab/i) });
  });
});
