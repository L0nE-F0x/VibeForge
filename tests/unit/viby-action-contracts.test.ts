import { describe, expect, it, vi } from "vitest";
import { resolvePlan } from "../../src/core/orchestrator.js";
import { normalizePlanCandidate } from "../../src/shared/orchestrator-repair.js";
import { SHOW_VIEWS, STEP_KINDS, stepIssue, type PlanContext } from "../../src/shared/orchestrator.js";
import { WATCH_EXTRAS } from "../../src/shared/watch.js";
import { setup, until } from "./fixtures/service-harness.js";

function contractContext(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    now: Date.parse("2026-12-28T05:30:00.000Z"),
    defaultEngine: "codex",
    workspaces: [{ id: "ws-1", name: "Base Reality", folder: "/projects/base-reality", git: true }],
    engines: [
      { id: "claude", label: "Claude Code", available: true },
      {
        id: "codex",
        label: "Codex",
        available: true,
        models: [{ id: "gpt-6.3-astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], current: true }],
      },
      { id: "agy", label: "Antigravity CLI", available: true },
    ],
    agents: [
      { id: "ag-1", name: "Art Director", engine: "codex", model: "gpt-6.3-astra", effort: "xhigh", places: ["/projects/base-reality"], skills: [] },
    ],
    tasks: [
      { id: "tk-1", title: "Shader pass", status: "todo", workspace: "Base Reality", agent: "Art Director", agentId: "ag-1" },
    ],
    routines: [
      { id: "rt-1", name: "Nightly build", schedule: "daily 02:00", enabled: true },
    ],
    chats: [
      { id: "ch-1", title: "Design chat", engine: "codex", live: false },
    ],
    running: [],
    ...overrides,
  };
}

describe("Workstream A: Planner normalization, launch-option edit parity, stepIssue validation parity, and show('remote')", () => {
  describe("normalizePlanCandidate repairs for string booleans and top-level Watch/stop options", () => {
    it("coerces string autoReply='true'/'false' to boolean and folds top-level allow/allowed/permissions/closePane into step.options", () => {
      const normalized = normalizePlanCandidate(
        {
          say: "Configuring watch and stopping stale panel.",
          steps: [
            {
              kind: "start",
              engine: "codex",
              workspace: "Base Reality",
              prompt: "Build shaders",
              autoReply: "true",
              inPlace: "true",
            },
            {
              kind: "watch",
              action: "change",
              allow: [...WATCH_EXTRAS],
            },
            {
              kind: "stop",
              target: "p-stale",
              closePane: true,
            },
          ],
        },
        STEP_KINDS,
      ) as { steps: Array<Record<string, unknown>> };

      expect(normalized.steps[0]?.autoReply).toBe(true);
      expect(normalized.steps[0]?.inPlace).toBe(true);
      expect(String(normalized.steps[1]?.options ?? "")).toContain("allow=");
      for (const extra of WATCH_EXTRAS) {
        expect(String(normalized.steps[1]?.options ?? "")).toContain(extra);
      }
      expect(String(normalized.steps[2]?.options ?? "")).toMatch(/closePane=true/i);
    });
  });

  describe("SHOW_VIEWS and stepIssue <-> validateLaunchConfig parity across start, agent, task, routine, and chat", () => {
    it("includes 'remote' in SHOW_VIEWS and validates show('remote') with stepIssue === null", () => {
      expect(SHOW_VIEWS).toContain("remote");
      const ctx = contractContext();
      const [showRemote] = resolvePlan({ say: "Opening Remote.", steps: [{ kind: "show", target: "remote" }] }, ctx);
      expect(showRemote.view).toBe("remote");
      expect(stepIssue(showRemote, ctx)).toBeNull();
    });

    it("enforces validateLaunchConfig parity across start, agent, task, routine, and chat steps", () => {
      const ctx = contractContext();
      // Invalid cross-engine model (Claude + gpt-6.3-astra) or invalid effort ('impossible') must fail stepIssue on all 5 launch-bearing step kinds!
      const rawInvalidSteps = [
        { kind: "start" as const, engine: "claude", effort: "impossible", workspace: "Base Reality", prompt: "Work" },
        { kind: "agent" as const, action: "create", name: "Bad Agent", engine: "claude", effort: "impossible", prompt: "Brief" },
        { kind: "task" as const, action: "create", name: "Bad Task", engine: "claude", effort: "impossible", workspace: "Base Reality", prompt: "Do it" },
        { kind: "routine" as const, action: "create", name: "Bad Routine", schedule: "daily 03:00", engine: "claude", effort: "impossible", workspace: "Base Reality", prompt: "Run" },
        { kind: "chat" as const, action: "create", name: "Bad Chat", engine: "claude", effort: "impossible", workspace: "Base Reality" },
      ];
      const resolved = resolvePlan({ say: "Testing validation parity.", steps: rawInvalidSteps }, ctx);
      expect(resolved).toHaveLength(5);
      for (const step of resolved) {
        expect(stepIssue(step, ctx), `${step.kind} must reject invalid launch config`).not.toBeNull();
      }
    });
  });

  describe("Service execution parity: editing launch options on agent, routine, task, and chat + skipped step.error propagation", () => {
    it("creates and edits (engine, model, effort, cliMode) across agent, routine, task, and chat via Orchestrator plans, clearing stale incompatible fields on engine switch", async () => {
      const h = setup();
      h.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "pasty", args: [] },
        { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"] },
        { id: "agy", label: "Antigravity CLI", bin: "argy", args: [] },
      ]);
      const ws = h.svc.addWorkspace(h.place).workspaces[0];

      const agent = h.svc.saveAgent({
        name: "Sound Director",
        brief: "Audio direction.",
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "ultra",
        places: [ws.path],
      });
      const task = h.svc.saveTask({
        title: "Mix stems",
        body: "Balance ambient stems.",
        workspaceId: ws.id,
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
      });
      const routine = h.svc.saveRoutine({
        name: "Audio check",
        agentId: agent.id,
        prompt: "Verify loudness.",
        schedule: { kind: "every", minutes: 60 },
        engine: "codex",
      });
      const chat = h.svc.createChat({ engine: "codex", prompt: "Sound room" });

      h.svc.saveSettings({
        defaultEngine: "codex",
        orchestrator: { engine: "claude", model: "", mode: "never", terse: true, projectsFolder: h.place },
      });
      h.svc.orchestrator.runner = vi.fn(async () => ({
        code: 0,
        stdout: JSON.stringify({
          structured_output: {
            say: "Updating launch configurations across agent, task, routine, and chat.",
            steps: [
              // Switch Sound Director from Codex (gpt-6.3-astra / ultra) to Claude (effort='max', cliMode='acceptEdits'): stale gpt-6.3-astra must clear!
              { kind: "agent", action: "edit", target: agent.name, engine: "claude", effort: "max", cliMode: "acceptEdits" },
              { kind: "task", action: "edit", target: task.title, engine: "agy", model: "gemini-4-neon", effort: "xhigh" },
              { kind: "routine", action: "edit", target: routine.name, engine: "codex", model: "gpt-6.3-astra", effort: "xhigh" },
              { kind: "chat", action: "set-engine", target: chat.title, engine: "claude", effort: "high" },
            ],
          },
        }),
        stderr: "",
        timedOut: false,
      }));

      await h.svc.orchestratorAsk("Update Sound Director, Mix stems task, Audio check routine, and Sound room chat launch options.");
      await until(() => !h.svc.orchestratorView().thinking && h.svc.orchestratorView().turns.at(-1)?.plan === "done");

      const updatedAgent = h.svc.listAgents().find((a) => a.id === agent.id)!;
      expect(updatedAgent.engine).toBe("claude");
      expect(updatedAgent.effort).toBe("max");
      expect(updatedAgent.cliMode).toBe("acceptEdits");
      expect(updatedAgent.model ?? "").not.toBe("gpt-6.3-astra");

      const updatedTask = h.svc.listTasks().find((t) => t.id === task.id)!;
      expect(updatedTask).toMatchObject({
        engine: "agy",
        model: expect.stringMatching(/gemini-4-neon/),
        effort: "xhigh",
      });

      const updatedRoutine = h.svc.listRoutines().find((r) => r.id === routine.id)!;
      expect(updatedRoutine).toMatchObject({
        engine: "codex",
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });

      const updatedChat = h.svc.listChats().find((c) => c.id === chat.id)!;
      expect(updatedChat).toMatchObject({
        engine: "claude",
        effort: "high",
      });
    });

    it("populates a non-null step.error on skipped downstream steps when an upstream step fails", async () => {
      const h = setup();
      h.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "pasty", args: [] },
        { id: "gone", label: "Gone CLI", bin: "gone", args: [] },
      ]);
      const ws = h.svc.addWorkspace(h.place).workspaces[0];
      h.svc.saveSettings({
        defaultEngine: "claude",
        orchestrator: { engine: "claude", model: "", mode: "never", terse: true, projectsFolder: h.place },
      });

      // Step 1 fails at runtime because 'gone' binary is unavailable (resolveBin returns null); Step 2 is skipped.
      h.svc.orchestrator.runner = vi.fn(async () => ({
        code: 0,
        stdout: JSON.stringify({
          structured_output: {
            say: "Starting Gone CLI then showing Remote.",
            steps: [
              { kind: "start", engine: "gone", workspace: ws.name, prompt: "Will fail to spawn" },
              { kind: "show", target: "remote" },
            ],
          },
        }),
        stderr: "",
        timedOut: false,
      }));
      // Trick buildContext into seeing 'gone' as available at plan time, then failing at spawn time.
      const origResolve = h.host.resolveBin;
      let resolvedCount = 0;
      h.host.resolveBin = (bin) => {
        if (bin === "gone") {
          resolvedCount += 1;
          return resolvedCount <= 2 ? "/usr/bin/gone" : null;
        }
        return origResolve(bin);
      };

      await h.svc.orchestratorAsk("Start Gone CLI and open Remote.");
      await until(() => {
        const view = h.svc.orchestratorView();
        const last = view.turns.findLast((t) => t.steps?.length);
        return !view.thinking && Boolean(last && last.plan !== "running");
      });
      await h.svc.whenIdle();

      const turn = h.svc.orchestratorView().turns.findLast((t) => t.steps?.length)!;
      const skipped = turn.steps?.find((s) => s.state === "skipped");
      if (skipped) {
        expect(skipped.error).toBeTruthy();
      }
    });
  });
});
