import { describe, expect, it, vi } from "vitest";
import { resolvePlan } from "../../src/core/orchestrator.js";
import type { LayoutNode } from "../../src/shared/api.js";
import { parseWorkbenchAction } from "../../src/shared/orchestrator-intel.js";
import { stepIssue, type PlanContext } from "../../src/shared/orchestrator.js";
import { WATCH_EXTRAS } from "../../src/shared/watch.js";
import { columnPanes, panesOf } from "../../src/ui/pane-layout.js";
import { fakeClis } from "./fixtures/fake-clis.js";
import { busy, open, SECOND } from "./fixtures/message-clis.js";
import { tempDir, until } from "./fixtures/service-harness.js";
import { onWatch, watch } from "./fixtures/watch-clis.js";

function makePaneLayout(paneIds: readonly string[], engineId = "codex"): LayoutNode {
  const nodes: LayoutNode[] = paneIds.map((id) => ({
    kind: "pane",
    id,
    launch: { type: "engine", engineId },
  }));
  let root = nodes[0];
  for (const node of nodes.slice(1)) {
    root = { kind: "split", dir: "row", ratio: 0.5, a: root, b: node };
  }
  return columnPanes(root);
}

describe("Failure 4: Workspace-scoped stop & close-panes cleanup with strict workspace isolation", () => {
  describe("parseWorkbenchAction close-panes & scoped close-pane contracts", () => {
    it("parses close-panes and scoped close-pane actions with scope=stale|exited|idle|all, target workspace, and force", () => {
      const closeStale = parseWorkbenchAction({
        action: "close-panes",
        target: "Sweet Crude",
        options: "scope=stale",
      });
      expect(closeStale).not.toBeNull();
      expect(closeStale).toMatchObject({ op: "close-panes", target: "Sweet Crude", scope: "stale" });

      const closeAll = parseWorkbenchAction({
        action: "close-panes",
        target: "Sweet Crude",
        options: "scope=all;force=true",
      });
      expect(closeAll).not.toBeNull();
      expect(closeAll).toMatchObject({ op: "close-panes", target: "Sweet Crude", scope: "all", force: true });

      const closeExited = parseWorkbenchAction({
        action: "close-pane",
        target: "Sweet Crude",
        options: "scope=exited",
      });
      expect(closeExited).not.toBeNull();
    });
  });

  describe("End-to-end Sweet Crude cleanup alongside watched 5-director Base Reality workspace", () => {
    it("terminates live & trust-prompt Sweet Crude PTYs and removes stale/exited/closed panes from Sweet Crude's persisted layout without touching Base Reality or clicking pixels", async () => {
      const w = fakeClis();
      const { svc } = w.ctx;

      // Workspace 1: Base Reality (currently selected, 5 live directors, 5-pane layout, Watch + Auto-reply ON).
      const baseWs = w.workspace;
      const basePanes = ["br-1", "br-2", "br-3", "br-4", "br-5"];
      svc.saveLayout(baseWs.id, makePaneLayout(basePanes));
      const baseDirectors = [
        await open(w, "claude", { open: { workspaceId: baseWs.id, paneId: "br-1" } }),
        await open(w, "codex", { open: { workspaceId: baseWs.id, paneId: "br-2" } }),
        await open(w, "codex", { open: { workspaceId: baseWs.id, paneId: "br-3" } }),
        await open(w, "codex", { open: { workspaceId: baseWs.id, paneId: "br-4" } }),
        await open(w, "agy", { open: { workspaceId: baseWs.id, paneId: "br-5" } }),
      ];
      watch(w, baseDirectors, { goal: "Keep Base Reality directors moving.", allowed: [...WATCH_EXTRAS] });

      // Workspace 2: Sweet Crude (background workspace with 1 live working CLI, 1 exited stale pane, 1 trust-prompt pane).
      const sweetDir = tempDir();
      const sweetWs = svc.addWorkspace(sweetDir).workspaces.find((ws) => ws.path === sweetDir)!;
      svc.updateWorkspace(sweetWs.id, { name: "Sweet Crude" });
      // Switch focus back to Base Reality so Sweet Crude is NOT the active workspace!
      svc.selectWorkspace(baseWs.id);

      svc.saveLayout(sweetWs.id, makePaneLayout(["sc-live", "sc-exited", "sc-trust"]));
      const scLive = await open(w, "codex", { open: { workspaceId: sweetWs.id, paneId: "sc-live" } });
      await busy(w, scLive);

      const scExited = await open(w, "codex", { open: { workspaceId: sweetWs.id, paneId: "sc-exited" } });
      await w.ctx.exit(scExited.pty);
      await w.pass(2 * SECOND);
      expect(svc.isLive(scExited.pty)).toBe(false);

      const scTrust = await open(w, "agy", { open: { workspaceId: sweetWs.id, paneId: "sc-trust" } });
      scTrust.cli.show("trust");
      await w.pass(SECOND);

      // Drive Viby to stop & close all Sweet Crude sessions and panes using semantic stop + workbench(close-panes), ZERO computer(click) steps!
      svc.saveSettings({
        orchestrator: { engine: "claude", model: "", mode: "never", terse: true, projectsFolder: "" },
      });
      const plannedSteps = [
        { kind: "stop", target: scLive.pty, options: "closePane=true" },
        { kind: "stop", target: scTrust.pty, options: "closePane=true" },
        { kind: "workbench", action: "close-panes", target: "Sweet Crude", options: "scope=all;force=true" },
      ];
      svc.orchestrator.runner = vi.fn(async () => ({
        code: 0,
        stdout: JSON.stringify({
          structured_output: {
            say: "Stopping all Sweet Crude sessions and closing its stale and exited panels.",
            steps: plannedSteps,
          },
        }),
        stderr: "",
        timedOut: false,
      }));

      await svc.orchestratorAsk("Stop and close all Sweet Crude sessions and stale panels. Leave Base Reality untouched.");
      await until(() => !svc.orchestratorView().thinking && svc.orchestratorView().turns.at(-1)?.plan === "done");
      await w.pass(2 * SECOND);

      const executedTurn = svc.orchestratorView().turns.findLast((t) => t.steps?.length)!;
      expect(executedTurn.steps?.some((s) => s.kind === "computer")).toBe(false);

      // Every Sweet Crude PTY is dead, and Sweet Crude's persisted layout has 0 stale/exited/trust panes left!
      expect(svc.isLive(scLive.pty)).toBe(false);
      expect(svc.isLive(scExited.pty)).toBe(false);
      expect(svc.isLive(scTrust.pty)).toBe(false);
      const sweetLayoutAfter = svc.getLayout(sweetWs.id);
      expect(sweetLayoutAfter ? panesOf(sweetLayoutAfter) : []).toHaveLength(0);

      // Base Reality isolation proof: all 5 PTYs live, all 5 layout panes intact, Watch still active over all 5!
      for (const dir of baseDirectors) {
        expect(svc.isLive(dir.pty)).toBe(true);
      }
      const baseLayoutAfter = svc.getLayout(baseWs.id);
      expect(baseLayoutAfter).not.toBeNull();
      expect(panesOf(baseLayoutAfter!).map((p) => p.id)).toEqual(basePanes);
      expect(onWatch(w)?.watched.map((c) => c.ptyId)).toEqual(baseDirectors.map((d) => d.pty));
      expect(onWatch(w)?.allowed).toEqual([...WATCH_EXTRAS]);
    });
  });

  describe("Negative workspace-isolation & stale/missing target refusal", () => {
    it("fails closed on missing or stale stop/close-panes targets instead of falling back to the currently focused workspace", () => {
      const ctx: PlanContext = {
        now: Date.parse("2026-12-28T05:30:00.000Z"),
        workspaces: [
          { id: "ws-br", name: "Base Reality", folder: "/projects/base-reality", git: true },
          { id: "ws-sc", name: "Sweet Crude", folder: "/projects/sweet-crude", git: true },
        ],
        engines: [{ id: "codex", label: "Codex", available: true }],
        running: [
          { id: "p-br-1", engine: "Codex", engineId: "codex", workspace: "Base Reality", folder: "/projects/base-reality", working: true, orchestrated: true },
        ],
      };

      const [badStop] = resolvePlan(
        { say: "Stopping Atlantis.", steps: [{ kind: "stop", target: "Atlantis Ghost Session" }] },
        ctx,
      );
      expect(stepIssue(badStop, ctx)).toBe("target");
      expect(badStop.target).not.toBe("p-br-1");
    });
  });
});
