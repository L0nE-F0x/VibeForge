import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamService } from "../../src/core/team-service.js";
import type { CodeWorkbenchEvent, LayoutNode } from "../../src/core/types.js";

const dirs: string[] = [];
function makeTmp(prefix = "vf-panes-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function setup(screens: Record<string, string> = {}, useLook = false) {
  const base = makeTmp();
  const wsA = path.join(base, "ws-a");
  const wsB = path.join(base, "ws-b");
  fs.mkdirSync(wsA, { recursive: true });
  fs.mkdirSync(wsB, { recursive: true });
  let nextPid = 1000;
  let seq = 0;
  const killed: string[] = [];
  const events: CodeWorkbenchEvent[] = [];
  let svc!: TeamService;
  svc = new TeamService({
    configRoot: path.join(base, "config"),
    dataRoot: path.join(base, "data"),
    home: base,
    appStartedAt: new Date("2026-12-29T00:00:00Z"),
    now: () => new Date("2026-12-29T00:01:00Z"),
    host: {
      spawn: async () => ({ ptyId: `pty-${++seq}`, pid: ++nextPid }),
      send: async () => undefined,
      kill: async (ptyId) => {
        killed.push(ptyId);
        await svc.onPtyExit(ptyId, 0, null);
      },
      record: async () => undefined,
      resolveBin: (bin) => `/usr/bin/${bin}`,
      notify: () => undefined,
      snapshotGit: async () => "clean\n",
      gitHead: async () => null,
      codeWorkbench: (event) => events.push(event),
      ...(useLook
        ? {
            look: async (ptyId) =>
              screens[ptyId] !== undefined
                ? { ready: true, rows: screens[ptyId].split("\n"), solid: screens[ptyId].split("\n"), cursor: { row: 0, col: 0 }, status: null }
                : null,
          }
        : {
            screen: async (ptyId) => screens[ptyId] ?? "",
          }),
    },
  });
  const addedA = svc.addWorkspace(wsA).workspaces[0]!;
  const addedB = svc.addWorkspace(wsB).workspaces.find((w) => w.path === fs.realpathSync(wsB))!;
  return { svc, wsA: addedA, wsB: addedB, killed, events };
}

describe("core workspace pane management, pane assignment, bounded stop, and conversation locks", () => {
  it("assigns Code pane ownership across LiveSession and RunMeta and awaits bounded stop", async () => {
    const { svc, wsA, killed } = setup();
    const { ptyId, runId } = await svc.startEngine({
      workspaceId: wsA.id,
      engineId: "codex",
      prompt: "Check tests",
    });

    expect(svc.assignPane("", "pane-1")).toBe(false);
    expect(svc.assignPane(ptyId, "")).toBe(false);
    expect(svc.assignPane(ptyId, "pane-1")).toBe(true);
    expect(svc.assignPane(ptyId, "pane-1")).toBe(false);
    expect(svc.live.get(ptyId)?.paneId).toBe("pane-1");
    expect(svc.store.getRun(runId)?.paneId).toBe("pane-1");

    expect(await svc.stopSessionAndWait("")).toBe(true);
    expect(await svc.stopSessionAndWait(runId, 2000)).toBe(true);
    expect(killed).toContain(ptyId);
    expect(svc.isLive(ptyId)).toBe(false);
    expect(await svc.stopSessionAndWait(runId, 2000)).toBe(true);
  });

  it("detects and clears CLI conversation locks via host.screen and host.look", async () => {
    const screens: Record<string, string> = {};
    const { svc, wsA } = setup(screens, false);
    const { ptyId } = await svc.startEngine({
      workspaceId: wsA.id,
      engineId: "codex",
      prompt: "Continue",
    });
    expect(await svc.checkConversationLock("missing")).toBeNull();
    screens[ptyId] = "Error: This conversation is open in another app.\nClose it there and press r to continue here.";
    const locked = await svc.checkConversationLock(ptyId);
    expect(locked).toMatch(/conversation is open in another app/i);
    expect(svc.live.get(ptyId)?.conversationLock).toBe(locked);

    screens[ptyId] = "Ready to continue.";
    expect(await svc.checkConversationLock(ptyId)).toBeNull();
    expect(svc.live.get(ptyId)?.conversationLock).toBeNull();

    // Also works when host exposes only `look` (no `screen`)
    const lookScreens: Record<string, string> = {};
    const viaLook = setup(lookScreens, true);
    const second = await viaLook.svc.startEngine({
      workspaceId: viaLook.wsA.id,
      engineId: "codex",
      prompt: "Continue",
    });
    lookScreens[second.ptyId] = "🔒 This conversation is open in another app\nClose it there and press R to continue here.";
    expect(await viaLook.svc.checkConversationLock(second.ptyId)).toMatch(/conversation is open in another app/i);
  });

  it("closes targeted, exited, idle, stale, and all panes strictly inside the requested workspace", async () => {
    const screens: Record<string, string> = {};
    const { svc, wsA, wsB, events } = setup(screens, false);

    // Launch two sessions in wsA (one live Codex locked on trust prompt, one bare idle shell) and one in wsB
    const codexA = await svc.startEngine({
      workspaceId: wsA.id,
      engineId: "codex",
      prompt: "Work",
      paneId: "pane-codex",
    });
    const shellA = await svc.startShell({ workspaceId: wsA.id });
    svc.assignPane(shellA.ptyId, "pane-shell");
    const codexB = await svc.startEngine({
      workspaceId: wsB.id,
      engineId: "codex",
      prompt: "Untouched",
      paneId: "pane-b",
    });

    const layoutA: LayoutNode = {
      kind: "split",
      dir: "row",
      ratio: 0.5,
      a: {
        kind: "split",
        dir: "col",
        ratio: 0.5,
        a: { kind: "pane", id: "pane-codex", launch: { type: "engine", engineId: "codex" } },
        b: { kind: "pane", id: "pane-shell", launch: { type: "shell" } },
      },
      b: { kind: "pane", id: "pane-exited", launch: { type: "engine", engineId: "claude" } },
    };
    svc.store.writeLayout(wsA.id, layoutA);
    svc.store.writeLayout(wsB.id, { kind: "pane", id: "pane-b", launch: { type: "engine", engineId: "codex" } });

    await expect(svc.closeWorkspacePanes({ workspaceId: "nope" })).rejects.toThrow(/not found/i);

    // 1. scope="exited" closes only the dead placeholder pane-exited
    const rExited = await svc.closeWorkspacePanes({ workspaceId: wsA.id, scope: "exited" });
    expect(rExited.closedPaneIds).toEqual(["pane-exited"]);
    expect(rExited.remainingPaneIds.sort()).toEqual(["pane-codex", "pane-shell"]);
    expect(svc.isLive(codexB.ptyId)).toBe(true);

    // 2. scope="idle" closes only bare shellA
    const rIdle = await svc.closeWorkspacePanes({ workspaceId: wsA.id, scope: "idle" });
    expect(rIdle.closedPaneIds).toEqual(["pane-shell"]);
    expect(rIdle.stoppedPtyIds).toEqual([shellA.ptyId]);

    // 3. scope="stale" catches folder-trust screen on codexA
    screens[codexA.ptyId] = "Do you trust the files in this folder?\n1. Trust and continue";
    const rStale = await svc.closeWorkspacePanes({ workspaceId: wsA.id, scope: "stale" });
    expect(rStale.closedPaneIds).toEqual(["pane-codex"]);
    expect(rStale.stoppedPtyIds).toEqual([codexA.ptyId]);
    expect(rStale.remainingPaneIds).toEqual([]);
    expect(events.at(-1)).toMatchObject({ kind: "close-panes", workspaceId: wsA.id, scope: "stale", force: true });

    // Sibling workspace wsB is completely untouched!
    expect(svc.isLive(codexB.ptyId)).toBe(true);
    expect(svc.store.readLayout(wsB.id)).toEqual({ kind: "pane", id: "pane-b", launch: { type: "engine", engineId: "codex" } });

    // 4. Explicit runIds + paneIds on wsB
    const rExplicit = await svc.closeWorkspacePanes({ workspaceId: wsB.id, runIds: [codexB.runId] });
    expect(rExplicit.closedPaneIds).toEqual(["pane-b"]);
    expect(rExplicit.stoppedPtyIds).toEqual([codexB.ptyId]);
    expect(svc.isLive(codexB.ptyId)).toBe(false);

    // 5. scope="all" clears remaining panes and sessions
    const fresh = await svc.startEngine({ workspaceId: wsB.id, engineId: "codex", prompt: "All" });
    svc.store.writeLayout(wsB.id, { kind: "pane", id: "pane-fresh", launch: { type: "engine", engineId: "codex" } });
    const rAll = await svc.closeWorkspacePanes({ workspaceId: wsB.id, scope: "all" });
    expect(rAll.closedPaneIds).toEqual(["pane-fresh"]);
    expect(rAll.stoppedPtyIds).toEqual([fresh.ptyId]);
  });

  it("reattaches continued runs into matching saved Code panes preserving launch options", async () => {
    const { svc, wsA } = setup();
    svc.store.writeLayout(wsA.id, {
      kind: "split",
      dir: "row",
      ratio: 0.5,
      a: { kind: "pane", id: "pane-alpha", launch: { type: "engine", engineId: "codex", model: "gpt-5.4", effort: "high" } },
      b: { kind: "pane", id: "pane-beta", launch: { type: "engine", engineId: "claude" } },
    });
    const first = await svc.startEngine({
      workspaceId: wsA.id,
      engineId: "codex",
      model: "gpt-5.4",
      effort: "high",
      prompt: "First pass",
    });
    await svc.stopSessionAndWait(first.runId, 2000);
    const continued = await svc.continueRun(first.runId);
    expect(svc.live.get(continued.ptyId)?.paneId).toBe("pane-alpha");
    expect(svc.store.getRun(continued.runId)?.launchOptions).toMatchObject({ engine: "codex", model: "gpt-5.4", effort: "high" });
  });
});
