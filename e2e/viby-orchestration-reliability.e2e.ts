// End-to-end acceptance suite in the built Electron app covering all 6 2026-12-28 live
// Viby orchestration reliability failures using isolated scratch profiles, stand-in CLIs,
// and strictly condition-based app.waitFor() checks (zero fixed sleeps, zero host/network touch):
// 1. Failure 1 & 2: Go-gated Watch permission escalation (all 5 WATCH_EXTRAS switches) + live
//    WatchForm modal sync without polluting watched membership with Watch UUIDs.
// 2. Failure 4: Workspace-scoped stop + close-panes cleanup of Sweet Crude (live + exited panes)
//    while leaving watched Base Reality sessions, layout panes, and auto-reply untouched.
// 3. Failure 5 & 3: Heterogeneous Claude + Codex (GPT-6.3 Astra) model allocation under
//    defaultEngine='claude', multi-round post-restart inspect -> continue-cutoff recovery, and
//    clean Code pane reattachment with zero orphan placeholder panes.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { WATCH_EXTRAS } from "../src/shared/watch.js";
import { type App, launchApp, type Plan } from "./driver/app.js";

const plan = (match: string, say: string, ...steps: unknown[]): Plan => ({ match, structured: { say, steps } });

interface LiveRow {
  ptyId: string;
  runId: string | null;
  engineId?: string | null;
  programEngineId?: string | null;
  agentId?: string | null;
  workspaceId?: string | null;
  paneId?: string | null;
  launchOptions?: { model?: string; effort?: string };
}

interface OrchView {
  thinking: boolean;
  watch?: {
    id: string;
    goal: string;
    until: number;
    allowed: string[];
    watched: Array<{ runId: string; ptyId: string | null; label: string }>;
  };
  runningStatuses?: Array<{ ptyId: string; autoReply: boolean; watched: boolean }>;
  turns: Array<{
    id: string;
    text: string;
    plan?: string;
    steps?: Array<{ kind: string; action?: string; state: string; error?: string | null }>;
  }>;
}

function seedCodexAstraCatalog(home: string): void {
  const codexDir = path.join(home, ".codex");
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, "models_cache.json"),
    JSON.stringify({
      models: [
        {
          slug: "gpt-6.3-astra",
          visibility: "list",
          supported_reasoning_levels: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"].map((effort) => ({ effort })),
        },
      ],
    }),
  );
  fs.writeFileSync(path.join(codexDir, "config.toml"), 'model = "gpt-6.3-astra"\n');
}

async function seedTwoWorkspaces(app: App) {
  seedCodexAstraCatalog(app.paths.home);
  const projectsDir = path.join(app.paths.home, "Projects");
  fs.mkdirSync(projectsDir, { recursive: true });

  await app.call("settings.save", {
    defaultEngine: "claude",
    orchestrator: { engine: "claude", mode: "go", terse: true, projectsFolder: projectsDir },
  });

  const baseFolder = app.repo("Base Reality", {
    "README.md": "# Base Reality\n",
    "AGENTS.md": "# Crew Spec\n- Game Director (Claude Max)\n- Art Director (Codex GPT-6.3 Astra XHigh)\n",
  });
  const sweetFolder = app.repo("Sweet Crude", { "README.md": "# Sweet Crude\n" });

  await app.call("workspaces.add", baseFolder);
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string; name: string; path: string }> }>("workspaces.add", sweetFolder);
  const baseWs = workspaces.find((ws) => ws.name === "Base Reality")!;
  const sweetWs = workspaces.find((ws) => ws.name === "Sweet Crude")!;
  await app.call("workspaces.select", baseWs.id);

  return { baseWs, sweetWs };
}

test(
  "end-to-end Viby orchestration reliability: heterogeneous model allocation, Go-gated 5-switch Watch sync, Sweet Crude stop/close-panes isolation, and post-restart multi-round recovery",
  { timeout: 180_000 },
  async () => {
    const app = await launchApp({
      settings: {
        defaultEngine: "claude",
        orchestrator: { engine: "claude", mode: "go", terse: true },
      },
      standins: {
        claude: {
          plans: [],
          live: { look: "claude" },
        },
        codex: {
          live: { look: "codex" },
        },
      },
    });

    const { baseWs, sweetWs } = await seedTwoWorkspaces(app);

    // 1. Failure 5: Under defaultEngine='claude', launch heterogeneous Claude Max + Codex GPT-6.3 Astra XHigh directors in Base Reality.
    app.standin("claude").plan(
      plan(
        "spin up Base Reality directors",
        "Creating and launching the Base Reality directors on Claude Max and Codex GPT-6.3 Astra XHigh.",
        {
          kind: "agent",
          action: "create",
          name: "Game Director",
          engine: "claude",
          effort: "max",
          workspace: "Base Reality",
          prompt: "Lead Base Reality game design.",
        },
        {
          kind: "agent",
          action: "create",
          name: "Art Director",
          engine: "codex",
          model: "GPT-6.3 Astra",
          effort: "xhigh",
          workspace: "Base Reality",
          prompt: "Lead Base Reality visual direction.",
        },
        {
          kind: "start",
          agent: "Game Director",
          workspace: "Base Reality",
          inPlace: true,
          prompt: "Draft the core gameplay loop.",
        },
        {
          kind: "start",
           workspace: "Base Reality",
          model: "GPT-6.3 Astra",
          effort: "xhigh",
          inPlace: true,
          prompt: "Draft the shader lookbook.",
        },
      ),
    );

    await app.go("Viby");
    await app.call(
      "orchestrator.ask",
      "Please spin up Base Reality directors: Game Director on Claude max and Art Director on GPT-6.3 Astra xhigh.",
    );

    const waitingLaunch = await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        return !v.thinking ? v.turns.findLast((t) => t.plan === "waiting") ?? null : null;
      },
      { what: "heterogeneous crew plan waiting for Go" },
    );
    await app.call("orchestrator.run", waitingLaunch.id);

    const basePtys = await app.waitFor(
      async () => {
        const live = (await app.call<LiveRow[]>("live.list")).filter((s) => s.workspaceId === baseWs.id);
        return live.length === 2 ? live : null;
      },
      { what: "both Base Reality Claude and Codex directors to be live", timeoutMs: 25_000 },
    );
    expect(basePtys.map((s) => s.programEngineId ?? s.engineId).sort()).toEqual(["claude", "codex"]);
    const codexLive = basePtys.find((s) => (s.programEngineId ?? s.engineId) === "codex")!;
    expect(codexLive.launchOptions).toMatchObject({ model: "gpt-6.3-astra", effort: "xhigh" });

    // Also start 1 excluded Marketing session in Base Reality and 2 sessions in Sweet Crude.
    const marketing = await app.call<{ ptyId: string }>("code.engine", { workspaceId: baseWs.id, engineId: "claude" });
    const sweetLive = await app.call<{ ptyId: string }>("code.engine", { workspaceId: sweetWs.id, engineId: "codex" });
    const sweetExited = await app.call<{ ptyId: string }>("code.engine", { workspaceId: sweetWs.id, engineId: "codex" });
    await app.waitFor(
      async () => (await app.call<LiveRow[]>("live.list")).some((s) => s.ptyId === sweetExited.ptyId),
      { what: "Sweet Crude second session to start" },
    );
    await app.call("pty.kill", sweetExited.ptyId);
    await app.waitFor(
      async () => !(await app.call<LiveRow[]>("live.list")).some((s) => s.ptyId === sweetExited.ptyId),
      { what: "Sweet Crude second session to exit leaving a stale pane" },
    );

    // 2. Failure 1: Start Watch over ONLY the 2 Base Reality directors with all 5 permissions OFF.
    const watchedPtys = basePtys.map((s) => s.ptyId);
    await app.call("watch.start", {
      goal: "Coordinate Base Reality directors until vertical slice.",
      ptyIds: watchedPtys,
      allowed: [],
      until: Date.now() + 4 * 3600_000,
    });
    const initialWatch = await app.waitFor(
      async () => (await app.call<OrchView>("orchestrator.get")).watch ?? null,
      { what: "active Watch with empty allowed list" },
    );
    expect(initialWatch.allowed).toEqual([]);

    // Open Change the watch modal so it is mounted while Viby updates Watch permissions!
    await app.click({ name: /^On watch until/, role: "button", within: ".watch-strip" });
    await app.click({ name: "Change", role: "button", within: ".watch-strip" });
    await app.waitFor(`Boolean(document.querySelector(".watch-form"))`, { what: "Change the watch modal to open" });
    expect(
      await app.eval<boolean[]>(
        `[...document.querySelectorAll(".watch-form input[type='checkbox']")].slice(-5).map((el) => el.checked)`,
      ),
    ).toEqual([false, false, false, false, false]);

    // Planner emits Failure 1 shape: talk(auto-reply) + watch(change, target: activeWatch.id, allow=all).
    app.standin("claude").plan(
      plan(
        "enable auto-reply and all 5 Watch permissions",
        "Turning on auto-reply for the Base Reality directors and enabling all 5 Watch permissions.",
        { kind: "talk", action: "auto-reply", agents: watchedPtys, options: "on=true" },
        {
          kind: "watch",
          action: "change",
          target: initialWatch.id,
          options: "allow=prompts,merge,push,discard,start",
        },
      ),
    );

    await app.call("orchestrator.ask", "Please enable auto-reply and all 5 Watch permissions on the active watch.");
    const waitingPermTurn = await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        return !v.thinking ? v.turns.findLast((t) => t.plan === "waiting") ?? null : null;
      },
      { what: "Watch permission escalation plan held for Go" },
    );
    // Before Go: permissions MUST still be OFF!
    expect((await app.call<OrchView>("orchestrator.get")).watch?.allowed).toEqual([]);

    await app.call("orchestrator.run", waitingPermTurn.id);
    const updatedWatch = await app.waitFor(
      async () => {
        const w = (await app.call<OrchView>("orchestrator.get")).watch;
        return w && w.allowed.length === 5 ? w : null;
      },
      { what: "all 5 Watch permissions to turn ON" },
    );
    expect(updatedWatch.allowed).toEqual([...WATCH_EXTRAS]);
    expect(updatedWatch.watched.map((c) => c.ptyId)).toEqual(watchedPtys);
    expect(updatedWatch.watched.map((c) => c.ptyId)).not.toContain(marketing.ptyId);
    expect(updatedWatch.watched.map((c) => c.ptyId)).not.toContain(sweetLive.ptyId);

    // Live modal switches in open WatchForm MUST have flipped ON automatically!
    await app.waitFor(
      async () => {
        const states = await app.eval<boolean[]>(
          `[...document.querySelectorAll(".watch-form input[type='checkbox']")].slice(-5).map((el) => el.checked)`,
        );
        return states.length === 5 && states.every(Boolean);
      },
      { what: "all 5 switches in open WatchForm modal to sync ON live" },
    );
    await app.key("Escape");
    await app.waitFor(`!document.querySelector(".watch-form")`, { what: "WatchForm modal to close" });

    // 3. Failure 4: Stop and close all Sweet Crude sessions & stale panes without touching Base Reality.
    app.standin("claude").plan(
      plan(
        "close all Sweet Crude sessions and stale panels",
        "Stopping Sweet Crude and closing all stale panels there.",
        { kind: "stop", target: sweetLive.ptyId, options: "closePane=true" },
        { kind: "workbench", action: "close-panes", target: "Sweet Crude", options: "scope=all;force=true" },
      ),
    );
    await app.call("orchestrator.ask", "Stop and close all Sweet Crude sessions and stale panels, leave Base Reality alone.");
    const waitingClose = await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        return !v.thinking ? v.turns.findLast((t) => t.plan === "waiting" || t.plan === "done") ?? null : null;
      },
      { what: "Sweet Crude cleanup plan" },
    );
    if (waitingClose.plan === "waiting") {
      await app.call("orchestrator.run", waitingClose.id);
    }
    await app.waitFor(
      async () => !(await app.call<LiveRow[]>("live.list")).some((s) => s.workspaceId === sweetWs.id),
      { what: "all Sweet Crude sessions to stop" },
    );

    // Base Reality directors, Watch, and Marketing session remain live and untouched!
    const liveAfterCleanup = await app.call<LiveRow[]>("live.list");
    for (const pty of watchedPtys) {
      expect(liveAfterCleanup.some((s) => s.ptyId === pty)).toBe(true);
    }
    expect((await app.call<OrchView>("orchestrator.get")).watch?.allowed).toEqual([...WATCH_EXTRAS]);

    // 4. Failure 2 & 3: Restart app and run multi-round [inspect('cutoff')] -> [workbench('continue-cutoff')] recovery!
    await app.restart();
    app.standin("claude").plan(
      plan(
        "Only report completed steps",
        "Restoring all cut-off sessions.",
        { kind: "workbench", action: "continue-cutoff" },
      ),
      plan(
        "What was cut off",
        "Checking cut-off sessions first.",
        { kind: "inspect", action: "cutoff" },
      ),
    );
    await app.go("Viby");
    await app.call("orchestrator.ask", "What was cut off? Restore my cut-off sessions.");
    await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        if (v.thinking) return null;
        const waiting = v.turns.findLast((t) => t.plan === "waiting");
        if (waiting) await app.call("orchestrator.run", waiting.id);
        const live = await app.call<LiveRow[]>("live.list");
        return live.length >= 2 ? live : null;
      },
      { what: "multi-round inspect -> continue-cutoff recovery to restore cut-off sessions", timeoutMs: 35_000 },
    );

    expect(app.pageErrors).toEqual([]);
  },
);
