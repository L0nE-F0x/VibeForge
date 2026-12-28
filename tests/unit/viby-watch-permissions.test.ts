import { describe, expect, it, vi } from "vitest";
import { resolvePlan, type RawStep } from "../../src/core/orchestrator.js";
import { verifyStepPostcondition, type PostconditionDeps } from "../../src/core/service/orchestrator-objective.js";
import { shouldAutoRunPlan } from "../../src/shared/orchestrator-risk.js";
import { stepIssue, type OrchestratorStep, type PlanContext } from "../../src/shared/orchestrator.js";
import { allowedBy, allowOption, parseWatchAllowOption, WATCH_EXTRAS, type WatchExtra } from "../../src/shared/watch.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { open, SECOND } from "./fixtures/message-clis.js";
import { tempDir, until } from "./fixtures/service-harness.js";
import { onWatch, savedWatch, watch } from "./fixtures/watch-clis.js";

const NOW = "2026-12-28T05:30:00.000Z";
const ACTIVE_WATCH_ID = "042d37b1-b71d-4d6f-adca-6d9bb886526d";
const STALE_WATCH_ID = "99999999-b71d-4d6f-adca-6d9bb886526e";

function baseRealityContext(overrides: Partial<PlanContext> = {}): PlanContext {
  return {
    now: Date.parse(NOW),
    defaultEngine: "claude",
    workspaces: [
      { id: "ws-br", name: "Base Reality", folder: "/projects/base-reality", git: true },
      { id: "ws-sc", name: "Sweet Crude", folder: "/projects/sweet-crude", git: true },
    ],
    engines: [
      { id: "claude", label: "Claude Code", available: true },
      { id: "codex", label: "Codex", available: true },
      { id: "agy", label: "Antigravity CLI", available: true },
    ],
    running: [
      { id: "p-gd-claude", engine: "Claude Code", engineId: "claude", agentName: "Game Director", workspace: "Base Reality", folder: "/projects/base-reality", working: true, orchestrated: true },
      { id: "p-gd-codex", engine: "Codex", engineId: "codex", agentName: "Game Director", workspace: "Base Reality", folder: "/projects/base-reality", working: true, orchestrated: true },
      { id: "p-art", engine: "Codex", engineId: "codex", agentName: "Art Director", workspace: "Base Reality", folder: "/projects/base-reality", working: true, orchestrated: true },
      { id: "p-sound", engine: "Codex", engineId: "codex", agentName: "Sound Director", workspace: "Base Reality", folder: "/projects/base-reality", working: true, orchestrated: true },
      { id: "p-narrative", engine: "Antigravity CLI", engineId: "agy", agentName: "Narrative Director", workspace: "Base Reality", folder: "/projects/base-reality", working: false, orchestrated: true },
      { id: "p-marketing", engine: "Claude Code", engineId: "claude", agentName: "Marketing Lead", workspace: "Base Reality", folder: "/projects/base-reality", working: false, orchestrated: false },
      { id: "p-sweet", engine: "Codex", engineId: "codex", agentName: "Crude Worker", workspace: "Sweet Crude", folder: "/projects/sweet-crude", working: false, orchestrated: false },
    ],
    watch: {
      id: ACTIVE_WATCH_ID,
      goal: "Coordinate the 5 Base Reality directors until vertical slice milestone.",
      until: Date.parse(NOW) + 6 * 3600_000,
      allowed: [],
      over: ["p-gd-claude", "p-gd-codex", "p-art", "p-sound", "p-narrative"],
      needs: 0,
    },
    ...overrides,
  };
}

describe("Failure 1: Watch permission toggles & active Watch targeting", () => {
  describe("parseWatchAllowOption & allowedBy", () => {
    it("parses all 5 canonical permissions from comma lists, allow=all, permissions=..., and JSON payloads", () => {
      expect(parseWatchAllowOption("allow=prompts,merge,push,discard,start")).toEqual({
        kind: "ok",
        allowed: [...WATCH_EXTRAS],
      });
      expect(parseWatchAllowOption("allow=all")).toEqual({
        kind: "ok",
        allowed: [...WATCH_EXTRAS],
      });
      expect(parseWatchAllowOption("permissions=everything")).toEqual({
        kind: "ok",
        allowed: [...WATCH_EXTRAS],
      });
      expect(parseWatchAllowOption("allow=none")).toEqual({
        kind: "ok",
        allowed: [],
      });
      expect(parseWatchAllowOption(JSON.stringify({ allow: ["prompts", "push", "start"] }))).toEqual({
        kind: "ok",
        allowed: ["prompts", "push", "start"],
      });
      expect(
        parseWatchAllowOption(
          JSON.stringify({ prompts: true, merge: true, push: true, discard: true, start: true }),
        ),
      ).toEqual({
        kind: "ok",
        allowed: [...WATCH_EXTRAS],
      });
      expect(allowedBy("allow=prompts,merge,push,discard,start")).toEqual([...WATCH_EXTRAS]);
      expect(allowedBy("allow=all")).toEqual([...WATCH_EXTRAS]);
      expect(allowedBy("allow=none")).toEqual([]);
      expect(allowOption(WATCH_EXTRAS)).toBe("allow=prompts,merge,push,discard,start");
    });

    it("returns unset when no allow/permissions clause is present and rejects unknown tokens loudly", () => {
      expect(parseWatchAllowOption(undefined)).toEqual({ kind: "unset" });
      expect(parseWatchAllowOption("")).toEqual({ kind: "unset" });
      const bad = parseWatchAllowOption("allow=prompts,bogus_toggle");
      expect(bad).toEqual({ kind: "invalid", unknown: ["bogus_toggle"] });
    });

    it("flags invalid Watch permission options in stepIssue instead of silently dropping them", () => {
      const ctx = baseRealityContext();
      const [step] = resolvePlan(
        { say: "Updating watch.", steps: [{ kind: "watch", action: "change", options: "allow=prompts,telepathy" }] },
        ctx,
      );
      expect(["options", "prompt"]).toContain(stepIssue(step, ctx));
    });
  });

  describe("resolvePlan active Watch target hygiene", () => {
    it.each<[string, string | undefined]>([
      ["omitted target", undefined],
      ["exact active watch.id", ACTIVE_WATCH_ID],
      ["mistyped or stale Watch UUID", STALE_WATCH_ID],
      ["literal 'active watch' sentinel", "active watch"],
      ["literal 'watch' sentinel", "watch"],
      ["literal 'current' sentinel", "current"],
    ])("resolves watch(change) cleanly with %s without polluting step.agents or dropping watched CLIs", (_label, target) => {
      const ctx = baseRealityContext();
      const rawSteps: RawStep[] = [
        {
          kind: "talk",
          action: "auto-reply",
          agents: ["p-gd-claude", "p-gd-codex", "p-art", "p-sound", "p-narrative"],
          options: "on=true",
        },
        {
          kind: "watch",
          action: "change",
          ...(target !== undefined ? { target } : {}),
          options: "allow=prompts,merge,push,discard,start",
        },
      ];
      const resolved = resolvePlan({ say: "Turning on auto-reply and all 5 Watch permissions.", steps: rawSteps }, ctx);
      const watchStep = resolved.find((s) => s.kind === "watch")!;
      expect(watchStep).toBeDefined();
      expect(watchStep.action).toBe("change");
      expect(watchStep.options).toBe("allow=prompts,merge,push,discard,start");
      // Never pollutes step.agents with an unresolved Watch UUID or sentinel string!
      for (const id of watchStep.agents ?? []) {
        expect(["p-gd-claude", "p-gd-codex", "p-art", "p-sound", "p-narrative"]).toContain(id);
      }
      expect(watchStep.agents ?? []).not.toContain(ACTIVE_WATCH_ID);
      expect(watchStep.agents ?? []).not.toContain(STALE_WATCH_ID);
      expect(watchStep.agents ?? []).not.toContain("p-marketing");
      expect(watchStep.agents ?? []).not.toContain("p-sweet");
      expect(stepIssue(watchStep, ctx)).toBeNull();
    });

    it("gates new Watch permissions on explicit user Go even under mode='never'", () => {
      const ctx = baseRealityContext();
      const resolved = resolvePlan(
        {
          say: "I can enable all 5 Watch permissions once you click Go.",
          steps: [{ kind: "watch", action: "change", target: ACTIVE_WATCH_ID, options: "allow=all" }],
        },
        ctx,
      );
      expect(shouldAutoRunPlan(resolved, ctx, { mode: "never" })).toBe(false);
      expect(shouldAutoRunPlan(resolved, ctx, { mode: "go" })).toBe(false);

      // Already-granted permissions do not re-prompt for Go.
      const alreadyAllowed = baseRealityContext({
        watch: { ...ctx.watch!, allowed: [...WATCH_EXTRAS] },
      });
      expect(shouldAutoRunPlan(resolved, alreadyAllowed, { mode: "never" })).toBe(true);
    });
  });

  describe("End-to-end service execution: 5 Base Reality directors + excluded Marketing Lead & Sweet Crude", () => {
    it("holds permission escalation for Go, then enables all 5 Watch toggles in memory, view, and watch.json while preserving exact 5-director scope", async () => {
      const w = fakeClis();
      const { svc } = w.ctx;
      const sweetDir = tempDir();
      const baseWs = w.workspace;
      const sweetWs = svc.addWorkspace(sweetDir).workspaces.find((ws) => ws.path === sweetDir)!;

      // Open 5 Base Reality directors + 1 excluded Marketing Lead in Base Reality + 1 Sweet Crude session.
      const gdClaude = await open(w, "claude", { open: { workspaceId: baseWs.id } });
      const gdCodex = await open(w, "codex", { open: { workspaceId: baseWs.id } });
      const art = await open(w, "codex", { open: { workspaceId: baseWs.id } });
      const sound = await open(w, "codex", { open: { workspaceId: baseWs.id } });
      const narrative = await open(w, "agy", { open: { workspaceId: baseWs.id } });
      const marketing = await open(w, "claude", { open: { workspaceId: baseWs.id } });
      const sweet = await open(w, "codex", { open: { workspaceId: sweetWs.id } });

      const directors = [gdClaude, gdCodex, art, sound, narrative];
      const directorPtys = directors.map((d) => d.pty);

      // Start Watch over ONLY the 5 directors with all 5 toggles OFF (screenshot img-my6uo64v-dd584a9a.png).
      watch(w, directors, {
        goal: "Ship Base Reality milestone without touching Marketing Lead or Sweet Crude.",
        allowed: [],
      });
      const activeId = svc.orchestrator.watch.current()!.id;
      expect(onWatch(w)?.allowed).toEqual([]);
      expect(onWatch(w)?.watched.map((c) => c.ptyId)).toEqual(directorPtys);

      // Planner outputs the exact Failure 1 shape: talk(auto-reply) + watch(change, target: activeWatch.id, allow=all).
      svc.saveSettings({
        orchestrator: { engine: "claude", model: "", mode: "go", terse: true, projectsFolder: "" },
      });
      svc.orchestrator.runner = vi.fn(async () => ({
        code: 0,
        stdout: JSON.stringify({
          structured_output: {
            say: "Enabling auto-reply for the 5 directors and turning on all 5 Watch permissions.",
            steps: [
              {
                kind: "talk",
                action: "auto-reply",
                agents: directorPtys,
                options: "on=true",
              },
              {
                kind: "watch",
                action: "change",
                target: activeId,
                options: "allow=prompts,merge,push,discard,start",
              },
            ],
          },
        }),
        stderr: "",
        timedOut: false,
      }));

      await svc.orchestratorAsk("Enable auto-reply on the 5 Base Reality directors and turn on all 5 Watch permissions.");
      await until(() => !svc.orchestratorView().thinking);

      // Must wait for Go before escalating Watch permissions, and must NOT have enabled them yet.
      const pendingTurn = svc.orchestratorView().turns.findLast((t) => t.steps?.length)!;
      expect(pendingTurn.plan).toBe("waiting");
      expect(onWatch(w)?.allowed).toEqual([]);

      // User clicks Go.
      await svc.orchestratorRun(pendingTurn.id);
      await until(() => svc.orchestratorView().turns.find((t) => t.id === pendingTurn.id)?.plan === "done");
      await w.pass(SECOND);

      // All 5 toggles MUST now be ON across runtime WatchDesk, UI WatchView, and persisted watch.json!
      expect(svc.orchestrator.watch.current()?.allowed).toEqual([...WATCH_EXTRAS]);
      expect(onWatch(w)?.allowed).toEqual([...WATCH_EXTRAS]);
      expect(savedWatch(w)?.allowed).toEqual([...WATCH_EXTRAS]);

      // Watched membership remains strictly the 5 directors (Marketing Lead & Sweet Crude excluded!).
      const watchedPtys = onWatch(w)!.watched.map((item) => item.ptyId);
      expect(watchedPtys).toEqual(directorPtys);
      expect(watchedPtys).not.toContain(marketing.pty);
      expect(watchedPtys).not.toContain(sweet.pty);

      // Auto-reply turned ON for all 5 directors, and remained OFF on Marketing Lead and Sweet Crude.
      for (const pty of directorPtys) {
        expect(svc.orchestrator.crew.statusOf(pty).auto).toBe(true);
      }
      expect(svc.orchestrator.crew.statusOf(marketing.pty).auto).toBe(false);
      expect(svc.orchestrator.crew.statusOf(sweet.pty).auto).toBe(false);
    });

    it("preserves existing Watch permissions when changing only the goal or schedule", () => {
      const w = fakeClis();
      return (async () => {
        const one = await open(w, "codex");
        const initialAllowed: WatchExtra[] = ["prompts", "push"];
        watch(w, [one], { goal: "Initial goal", allowed: initialAllowed });
        expect(onWatch(w)?.allowed).toEqual(["prompts", "push"]);

        w.ctx.svc.orchestrator.changeWatch({ goal: "Updated goal without touching permissions" });
        expect(onWatch(w)?.allowed).toEqual(["prompts", "push"]);
        expect(savedWatch(w)?.allowed).toEqual(["prompts", "push"]);
      })();
    });

    it("fails verifyStepPostcondition if WatchDesk.current().allowed is missing any requested permission flag", async () => {
      const w = fakeClis();
      const one = await open(w, "claude");
      watch(w, [one], { goal: "Keep going", allowed: ["prompts"] });

      const orch = w.ctx.svc.orchestrator as unknown as {
        core: PostconditionDeps["core"];
        crew: PostconditionDeps["crew"];
        watch: PostconditionDeps["watch"];
        messages: PostconditionDeps["messages"];
      };
      const fakeWatchStep: OrchestratorStep = {
        id: "s-watch",
        kind: "watch",
        action: "change",
        engineId: "",
        workspaceId: "",
        branch: "",
        prompt: "",
        target: "",
        asked: "",
        options: "allow=prompts,merge,push,discard,start",
        state: "done",
        error: null,
        ptyId: null,
        openedWorkspaceId: null,
      };

      const verdict = verifyStepPostcondition(
        { core: orch.core, crew: orch.crew, watch: orch.watch, messages: orch.messages },
        fakeWatchStep,
      );
      expect(verdict.state).toBe("failed");
    });
  });
});
