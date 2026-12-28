import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyStepPostcondition, type PostconditionDeps } from "../../src/core/service/orchestrator-objective.js";
import { matchSessionLogs, type TrackedRun } from "../../src/core/session-ids.js";
import type { TerminalLook } from "../../src/shared/terminal-look.js";
import type { LayoutNode } from "../../src/shared/api.js";
import { parseArgsLaunchConfig } from "../../src/shared/launch-options.js";
import * as intelMod from "../../src/shared/orchestrator-intel.js";
import type { OrchestratorStep } from "../../src/shared/orchestrator.js";
import { columnPanes, panesOf, placeSession } from "../../src/ui/pane-layout.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { open, SECOND } from "./fixtures/message-clis.js";
import { setup, until } from "./fixtures/service-harness.js";

const CODEX_LOCKED_FIXTURE = path.join(import.meta.dirname, "fixtures", "cli-screens", "codex-locked.json");
const codexLockedLook = JSON.parse(fs.readFileSync(CODEX_LOCKED_FIXTURE, "utf8")) as TerminalLook;

type DetectLockFn = (screen: string) => string | null;
const getDetectConversationLock = (): DetectLockFn | undefined =>
  (intelMod as unknown as { detectConversationLock?: DetectLockFn }).detectConversationLock;

const S_GD_CLAUDE = "11111111-1111-4111-8111-111111111111";
const S_GD_CODEX = "22222222-2222-4222-8222-222222222222";
const S_ART_CODEX = "33333333-3333-4333-8333-333333333333";
const S_SOUND_CODEX = "44444444-4444-4444-8444-444444444444";

describe("Failure 3: Multi-agent same-folder session restoration, conversation-lock guard, and 5-pane reattachment", () => {
  describe("Codex conversation-lock TUI detection (cap-1798435233673-r56w.jpg)", () => {
    it("detects 'This conversation is open in another app' / 'press R to continue here' and ignores normal Codex screens", () => {
      const detectConversationLock = getDetectConversationLock();
      expect(typeof detectConversationLock).toBe("function");

      const lockedText = codexLockedLook.rows.join("\n");
      const reason = detectConversationLock!(lockedText);
      expect(reason).toBeTruthy();
      expect(reason).toMatch(/open in another app|locked|another/i);

      expect(detectConversationLock!("› Write tests for @filename\n  gpt-6.3-astra ultra · 98% left")).toBeNull();
      expect(detectConversationLock!("Would you like to run the following command?\n› 1. Yes, proceed (y)")).toBeNull();
    });
  });

  describe("Concurrent same-folder Codex session log matching without cross-agent hijacking", () => {
    it("attributes 3 concurrent Codex sessions in Base Reality to 3 distinct rollout UUIDs without stealing a sibling's log", () => {
      const cwd = "/projects/base-reality";
      const key = `codex\u0000${cwd}`;
      const run = (runId: string, extra: Partial<TrackedRun> = {}): TrackedRun => ({
        runId,
        kind: "codex",
        cwd,
        startedMs: 1_000,
        active: false,
        file: null,
        ...extra,
      });

      const fGame = `/home/.codex/sessions/2026/12/28/rollout-2026-12-28T05-00-01-${S_GD_CODEX}.jsonl`;
      const fArt = `/home/.codex/sessions/2026/12/28/rollout-2026-12-28T05-00-02-${S_ART_CODEX}.jsonl`;
      const fSound = `/home/.codex/sessions/2026/12/28/rollout-2026-12-28T05-00-03-${S_SOUND_CODEX}.jsonl`;

      // Turn 1: Game Director works first.
      const m1 = matchSessionLogs(
        [run("r-game", { active: true }), run("r-art"), run("r-sound")],
        new Map([[key, [{ file: fGame, mtimeMs: 2_000 }]]]),
        new Map(),
      );
      expect(m1.get("r-game")).toBe(fGame);
      expect(m1.has("r-art")).toBe(false);
      expect(m1.has("r-sound")).toBe(false);

      // Turn 2: Art Director works while Game Director rests.
      const m2 = matchSessionLogs(
        [run("r-game", { file: fGame }), run("r-art", { active: true }), run("r-sound")],
        new Map([
          [
            key,
            [
              { file: fGame, mtimeMs: 2_000 },
              { file: fArt, mtimeMs: 3_000 },
            ],
          ],
        ]),
        new Map([[fGame, 2_000]]),
        new Map([[key, 2_500]]),
      );
      expect(m2.get("r-game")).toBe(fGame);
      expect(m2.get("r-art")).toBe(fArt);

      // Turn 3: Sound Director works; all 3 Codex directors now hold distinct rollout files!
      const m3 = matchSessionLogs(
        [run("r-game", { file: fGame }), run("r-art", { file: fArt }), run("r-sound", { active: true })],
        new Map([
          [
            key,
            [
              { file: fGame, mtimeMs: 2_000 },
              { file: fArt, mtimeMs: 3_000 },
              { file: fSound, mtimeMs: 4_000 },
            ],
          ],
        ]),
        new Map([
          [fGame, 2_000],
          [fArt, 3_000],
        ]),
        new Map([[key, 3_500]]),
      );
      expect(m3.get("r-game")).toBe(fGame);
      expect(m3.get("r-art")).toBe(fArt);
      expect(m3.get("r-sound")).toBe(fSound);
    });

    it("never spawns 'codex resume --last' or '--continue' when a sibling Codex session is in the same folder and resumeArgs is missing, while preserving model & effort", async () => {
      const ctx = setup();
      ctx.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "pasty", args: [], continueArgs: ["--continue"] },
        { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
      ]);
      const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];

      const gdAgent = ctx.svc.saveAgent({
        name: "Game Director",
        brief: "Lead technical game architecture.",
        engine: "codex",
        places: [ws.path],
      });
      const soundAgent = ctx.svc.saveAgent({
        name: "Sound Director",
        brief: "Compose adaptive audio cues.",
        engine: "codex",
        places: [ws.path],
      });

      // Start Game Director (Codex Ultra) and Sound Director (Codex XHigh) in the SAME Base Reality folder.
      const gd = await ctx.svc.startEngine({
        workspaceId: ws.id,
        engineId: "codex",
        agentId: gdAgent.id,
        model: "gpt-6.3-astra",
        effort: "ultra",
        paneId: "pane-gd-codex",
        prompt: "Architect the simulation loop.",
      });
      const sound = await ctx.svc.startEngine({
        workspaceId: ws.id,
        engineId: "codex",
        agentId: soundAgent.id,
        model: "gpt-6.3-astra",
        effort: "xhigh",
        paneId: "pane-sound",
        prompt: "Design adaptive foley cues.",
      });

      // Verify parseArgsLaunchConfig reconstructs model & effort from recorded argv.
      const codexRow = ctx.svc.listEngines().find((e) => e.id === "codex")!;
      expect(parseArgsLaunchConfig(codexRow, ctx.spawns.at(-1)!.argv)).toMatchObject({
        model: "gpt-6.3-astra",
        effort: "xhigh",
      });

      // Sound Director exits/crashes BEFORE an exact resumeArgs UUID was captured, while Game Director remains live!
      ctx.svc.prepareShutdown("crash");
      await ctx.exit(sound.ptyId);
      await until(() => ctx.svc.getRun(sound.runId).run.status !== "running");
      expect(ctx.svc.getRun(sound.runId).run.resumeArgs).toBeUndefined();
      expect(ctx.svc.isLive(gd.ptyId)).toBe(true);

      // Resuming Sound Director MUST NOT pass `resume --last` or `--continue` (which would collide with live Game Director!),
      // and MUST preserve Sound Director's `gpt-6.3-astra` + `xhigh` launch flags!
      const spawnsBefore = ctx.spawns.length;
      await ctx.svc.continueRun(sound.runId);
      expect(ctx.spawns.length).toBe(spawnsBefore + 1);
      const resumedArgv = ctx.spawns.at(-1)!.argv;
      expect(resumedArgv).not.toContain("--last");
      expect(resumedArgv).not.toContain("--continue");
      expect(resumedArgv).toContain("gpt-6.3-astra");
      expect(resumedArgv.join(" ")).toContain("xhigh");
    });
  });

  describe("Live Codex conversation-lock collision simulation & postcondition refusal", () => {
    it("flags a locked Codex TUI as blocked in verifyStepPostcondition and never kills the owning sibling session", async () => {
      const w = fakeClis({ enforceSessionLocks: true });
      const { svc } = w.ctx;

      // Game Director opens Codex session S_GD_CODEX first.
      const gd = await open(w, "codex", { session: S_GD_CODEX, open: { paneId: "pane-gd" } });
      expect(gd.cli.state.prompt).toBeNull();

      // Simulate a poisoned/colliding second Codex launch attempting to attach to S_GD_CODEX while Game Director holds it.
      const poisoned = await w.start("codex", { session: S_GD_CODEX, open: { paneId: "pane-sound" } });
      await w.pass(3 * SECOND);
      expect(poisoned.cli.state.prompt).toBe("locked");

      const look = await w.ctx.host.look!(poisoned.pty);
      const detectConversationLock = getDetectConversationLock();
      expect(typeof detectConversationLock).toBe("function");
      expect(detectConversationLock!(look!.rows.join("\n"))).toBeTruthy();

      // Game Director's owning session MUST remain healthy and unlocked!
      expect(svc.isLive(gd.pty)).toBe(true);
      expect(gd.cli.state.prompt).toBeNull();

      // verifyStepPostcondition MUST NOT report a locked terminal as verified or started!
      const orch = svc.orchestrator as unknown as {
        core: PostconditionDeps["core"];
        crew: PostconditionDeps["crew"];
        watch: PostconditionDeps["watch"];
        messages: PostconditionDeps["messages"];
      };
      const step: OrchestratorStep = {
        id: "s-locked",
        kind: "start",
        engineId: "codex",
        workspaceId: w.workspace.id,
        branch: "",
        prompt: "Continue Sound Director",
        target: "",
        asked: "",
        state: "done",
        error: null,
        ptyId: poisoned.pty,
        openedWorkspaceId: w.workspace.id,
      };
      const post = verifyStepPostcondition(
        { core: orch.core, crew: orch.crew, watch: orch.watch, messages: orch.messages },
        step,
      );
      expect(post.state).toBe("blocked");
    });
  });

  describe("Deterministic 5-pane layout reattachment without orphan placeholder panes (img-my6tu8zl-a78b0940.png)", () => {
    it("reattaches all 5 resumed Base Reality directors (including twin Game Directors on Claude Max & Codex Ultra) 1-to-1 into their 5 saved panes with 0 duplicate panes", () => {
      const savedPanes: LayoutNode[] = [
        { kind: "pane", id: "pane-1-gd-claude", launch: { type: "engine", engineId: "claude", agentId: "ag-gd-claude", runId: "run-1" } },
        { kind: "pane", id: "pane-2-gd-codex", launch: { type: "engine", engineId: "codex", agentId: "ag-gd-codex", runId: "run-2" } },
        { kind: "pane", id: "pane-3-art", launch: { type: "engine", engineId: "codex", agentId: "ag-art", runId: "run-3" } },
        { kind: "pane", id: "pane-4-sound", launch: { type: "engine", engineId: "codex", agentId: "ag-sound", runId: "run-4" } },
        { kind: "pane", id: "pane-5-narrative", launch: { type: "engine", engineId: "agy", agentId: "ag-narrative", runId: "run-5" } },
      ];
      let layout: LayoutNode = savedPanes[0];
      for (const nextPane of savedPanes.slice(1)) {
        layout = { kind: "split", dir: "row", ratio: 0.5, a: layout, b: nextPane };
      }
      layout = columnPanes(layout);
      expect(panesOf(layout)).toHaveLength(5);

      // All 5 panes are idle after crash recovery; reattach 5 resumed launches (including twin Game Directors!).
      const livePanes = new Set<string>();
      const resumedSessions = [
        { newId: "new-1", launch: { type: "engine" as const, engineId: "claude", agentId: "ag-gd-claude", runId: "run-1-cont" }, preferredPaneId: "pane-1-gd-claude" },
        { newId: "new-2", launch: { type: "engine" as const, engineId: "codex", agentId: "ag-gd-codex", runId: "run-2-cont" }, preferredPaneId: "pane-2-gd-codex" },
        { newId: "new-3", launch: { type: "engine" as const, engineId: "codex", agentId: "ag-art", runId: "run-3-cont" }, preferredPaneId: "pane-3-art" },
        { newId: "new-4", launch: { type: "engine" as const, engineId: "codex", agentId: "ag-sound", runId: "run-4-cont" }, preferredPaneId: "pane-4-sound" },
        { newId: "new-5", launch: { type: "engine" as const, engineId: "agy", agentId: "ag-narrative", runId: "run-5-cont" }, preferredPaneId: "pane-5-narrative" },
      ];

      let focus = "pane-1-gd-claude";
      const assignedPanes: string[] = [];
      for (const item of resumedSessions) {
        const placed = placeSession(layout, item.launch, {
          newId: item.newId,
          focus: item.preferredPaneId || focus,
          idle: (paneId) => !livePanes.has(paneId),
        });
        layout = placed.layout;
        focus = placed.paneId;
        livePanes.add(placed.paneId);
        assignedPanes.push(placed.paneId);
      }

      // Strictly 5 panes total — zero extra split panes and zero unattached idle placeholder panes!
      expect(panesOf(layout).map((p) => p.id)).toEqual([
        "pane-1-gd-claude",
        "pane-2-gd-codex",
        "pane-3-art",
        "pane-4-sound",
        "pane-5-narrative",
      ]);
      expect(new Set(assignedPanes).size).toBe(5);
    });

    it("preserves exact paneIds across crash recovery of 5 multi-engine Base Reality runs in TeamService", async () => {
      const ctx = setup();
      ctx.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "pasty", args: [], continueArgs: ["--continue"] },
        { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
        { id: "agy", label: "Antigravity CLI", bin: "argy", args: [], continueArgs: ["--continue"] },
      ]);
      const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];

      const specs = [
        { paneId: "p-1", engineId: "claude", resume: `claude --resume ${S_GD_CLAUDE}` },
        { paneId: "p-2", engineId: "codex", resume: `codex resume ${S_GD_CODEX}` },
        { paneId: "p-3", engineId: "codex", resume: `codex resume ${S_ART_CODEX}` },
        { paneId: "p-4", engineId: "codex", resume: `codex resume ${S_SOUND_CODEX}` },
        { paneId: "p-5", engineId: "agy", resume: "argy --resume sess-agy-55555555" },
      ];
      const launched: Array<{ ptyId: string; runId: string; paneId: string }> = [];
      for (const spec of specs) {
        const res = await ctx.svc.startEngine({ workspaceId: ws.id, engineId: spec.engineId, paneId: spec.paneId });
        fs.writeFileSync(path.join(ctx.svc.getRun(res.runId).run.dir, "transcript.txt"), `${spec.resume}\n`);
        launched.push({ ...res, paneId: spec.paneId });
      }

      ctx.svc.prepareShutdown("crash");
      for (const item of launched) await ctx.exit(item.ptyId);
      await ctx.svc.whenIdle();
      ctx.svc.close();

      const next = setup({ configRoot: ctx.configRoot, dataRoot: ctx.dataRoot });
      next.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "pasty", args: [], continueArgs: ["--continue"] },
        { id: "codex", label: "Codex", bin: "argy", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
        { id: "agy", label: "Antigravity CLI", bin: "argy", args: [], continueArgs: ["--continue"] },
      ]);
      await next.svc.whenSettled();
      const cutoff = await next.svc.cutOffRuns();
      expect(cutoff?.runs).toHaveLength(5);

      for (const item of launched) {
        const cont = await next.svc.continueRun(item.runId);
        const live = next.svc.liveForView().find((s) => s.ptyId === cont.ptyId);
        expect(live?.paneId).toBe(item.paneId);
      }
      next.svc.close();
    });
  });
});
