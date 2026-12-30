import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RawStep } from "../../src/core/orchestrator.js";
import { fakeClock, fakeClis } from "./fixtures/fake-clis.js";
import { busy, finish, got, SECOND } from "./fixtures/message-clis.js";
import { until } from "./fixtures/service-harness.js";
import { onWatch } from "./fixtures/watch-clis.js";

const planOut = (say: string, steps: RawStep[] = []) => ({
  code: 0,
  stdout: JSON.stringify({ structured_output: { say, steps } }),
  stderr: "",
  timedOut: false,
});

function initGitDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Test", "add", "-A");
  git("-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "-q", "-m", "init");
  return dir;
}

function seedCodexAstra(home: string): void {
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
  vi.stubEnv("CODEX_HOME", codexDir);
}

/**
 * Seeds the exact 26 Dec 2026 Base Reality environment:
 * - Local clock at 12:20 on 2026-12-26
 * - Git-initialized "Base Reality" workspace with 3 silent running coding CLIs:
 *   * 2 identical "Base Reality Game Director" instances (duplicate agent name, zero status cards)
 *   * 1 "Base Reality Narrative Director" instance
 * - Already-active Watch on Base Reality until 14:30 local time
 * - Spec Writer agent available for Harry Potter launches
 * - Headless host (no desktop `show`, computer-use spy that fails if touched)
 */
async function seedBaseRealityWorld() {
  const startLocal = new Date(2026, 11, 26, 12, 20, 0, 0);
  const watch1430 = new Date(2026, 11, 26, 14, 30, 0, 0).getTime();
  const watch1600 = new Date(2026, 11, 26, 16, 0, 0, 0).getTime();
  const clock = fakeClock(startLocal.toISOString());
  const w = fakeClis({ clock });
  const { svc, host, home } = w.ctx;

  seedCodexAstra(home);

  // Strictly headless: no desktop window attached; computer-use spy records any call.
  host.show = undefined;
  const computerCalls: string[] = [];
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
    listWindows: async () => {
      computerCalls.push("listWindows");
      return [];
    },
    screenshot: async () => {
      computerCalls.push("screenshot");
      throw new Error("Computer use must NEVER be invoked during headless orchestration!");
    },
    act: async (req) => {
      computerCalls.push(`act:${req.action}`);
      throw new Error("Computer use must NEVER be invoked during headless orchestration!");
    },
  };

  const projectsRoot = path.join(home, "Projects");
  const baseRealityDir = initGitDir(path.join(projectsRoot, "Base Reality"));
  const wsBase = svc.addWorkspace(baseRealityDir).workspaces.find((ws) => ws.path === baseRealityDir)!;

  svc.saveSettings({
    defaultEngine: "codex",
    orchestrator: { engine: "claude", model: "", mode: "never", terse: true, projectsFolder: projectsRoot },
  });

  const gameDirector = svc.saveAgent({
    name: "Base Reality Game Director",
    brief: "Own gameplay systems and combat feel in Base Reality.",
    engine: "codex",
    places: [wsBase.path],
  });
  const narrativeDirector = svc.saveAgent({
    name: "Base Reality Narrative Director",
    brief: "Own narrative pacing and dialogue in Base Reality.",
    engine: "codex",
    places: [wsBase.path],
  });
  const specWriter = svc.saveAgent({
    name: "Spec Writer",
    brief: "Write crisp technical and design specifications.",
    engine: "codex",
    places: [projectsRoot],
  });

  // Launch the 3 existing Base Reality sessions (2 identical Game Directors + 1 Narrative Director).
  // All 3 remain completely silent (zero status/question cards emitted).
  const dirA = await svc.startEngine({ workspaceId: wsBase.id, engineId: "codex", agentId: gameDirector.id });
  await w.pass(3 * SECOND);
  const dirB = await svc.startEngine({ workspaceId: wsBase.id, engineId: "codex", agentId: gameDirector.id });
  await w.pass(3 * SECOND);
  const nar = await svc.startEngine({ workspaceId: wsBase.id, engineId: "codex", agentId: narrativeDirector.id });
  await w.pass(6 * SECOND);

  const opened = (pty: string) => ({
    pty,
    cli: w.cliOf(pty),
    handle: svc.whoIsHere(pty).you!,
    runId: svc.live.get(pty)!.runId!,
  });
  const directorA = opened(dirA.ptyId);
  const directorB = opened(dirB.ptyId);
  const narrative = opened(nar.ptyId);

  // Already-active Watch on Base Reality until 14:30 local time.
  svc.orchestrator.startWatch({
    goal: "Base Reality directors stay unblocked and deliver their milestone",
    ptyIds: [directorA.pty, directorB.pty, narrative.pty],
    until: watch1430,
  });

  // Queue a `when=free` message waiting on busy Director A.
  await busy(w, directorA);
  const queued = await svc.tell({
    fromPty: null,
    to: directorA.handle,
    text: "Keep the existing combat pacing notes aligned.",
    whenFree: true,
  });
  expect(queued.ok).toBe(true);

  return {
    w,
    svc,
    projectsRoot,
    wsBase,
    directorA,
    directorB,
    narrative,
    specWriter,
    watch1430,
    watch1600,
    computerCalls,
  };
}

describe("26 Dec 2026 Base Reality + Harry Potter full headless orchestration acceptance", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("executes the full two-workspace multi-agent swarm + pre-card auto-reply + extended watch request completely headlessly", async () => {
    const { w, svc, projectsRoot, directorA, directorB, narrative, watch1600, computerCalls } = await seedBaseRealityWorld();
    const hpFolder = path.join(projectsRoot, "Harry Potter");

    const fullPlan: RawStep[] = [
      { kind: "workspace", action: "create", name: "Harry Potter", folder: hpFolder, git: true },
      {
        kind: "skill",
        action: "create",
        name: "wizarding-world-art-and-audio-direction",
        description: "Wizarding world painterly lighting, atmospheric foley, and adaptive orchestral scoring",
        prompt: "Keep lighting candle-lit and tactile; layer ambient castle acoustics with responsive orchestral motifs.",
      },
      {
        kind: "agent",
        action: "create",
        name: "Harry Potter Art Director",
        engine: "codex",
        workspace: "Harry Potter",
        skills: ["wizarding-world-art-and-audio-direction"],
        prompt: "Lead visual and audio direction for the Harry Potter game.",
      },
      {
        kind: "agent",
        action: "create",
        name: "Harry Potter Game Director",
        engine: "codex",
        workspace: "Harry Potter",
        skills: ["wizarding-world-art-and-audio-direction"],
        prompt: "Lead core spellcasting gameplay and world simulation for Harry Potter.",
      },
      {
        kind: "start",
        engine: "Spec Writer",
        workspace: "Harry Potter",
        model: "gpt-6.3-astra",
        effort: "ultra",
        swarm: true,
        inPlace: true,
        prompt: "Write the unified Harry Potter vertical-slice spec.",
      },
      {
        kind: "start",
        engine: "Harry Potter Art Director",
        workspace: "Harry Potter",
        model: "gpt-6.3-astra",
        effort: "ultra",
        swarm: true,
        inPlace: true,
        prompt: "Define the Hogwarts Great Hall visual and audio lookbook.",
      },
      {
        kind: "start",
        engine: "Harry Potter Game Director",
        workspace: "Harry Potter",
        model: "gpt-6.3-astra",
        effort: "ultra",
        swarm: true,
        inPlace: true,
        prompt: "Design the spellcasting combat loop and coordinate with Spec Writer and Art Director.",
      },
      {
        kind: "tell",
        target: "Harry Potter Game Director",
        agents: ["Harry Potter Art Director"],
        prompt: "Coordinate closely with Spec Writer on the vertical slice milestones.",
        options: "when=free",
      },
      {
        kind: "talk",
        action: "auto-reply",
        target: "all",
      },
      {
        kind: "watch",
        action: "change",
        places: ["Base Reality", "Harry Potter"],
        prompt: "Keep all six directors across Base Reality and Harry Potter unblocked and aligned.",
        schedule: "16:00",
      },
    ];

    const plannerCalls: string[][] = [];
    svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
      plannerCalls.push(argv);
      if (plannerCalls.length === 1) {
        return planOut("On it — creating Harry Potter, the skill and directors, launching all three Codex swarm sessions, enabling auto-reply on all six sessions, and extending Watch until 16:00.", fullPlan);
      }
      if (argv.some((arg) => arg.includes("[Those steps have run."))) return planOut("Harry Potter is set up and all six directors are working.", []);
      // Auto-reply answer for a subsequent question from one of the sessions.
      return planOut("Keep the candle-lit color temperature warm.", []);
    });

    // Execute ONE multi-part request!
    await svc.orchestratorAsk(
      "Create a git-initialized Harry Potter workspace, create the wizarding-world-art-and-audio-direction skill, create Harry Potter Art Director and Harry Potter Game Director with that skill, launch Spec Writer, Art Director, and Game Director on Codex gpt-6.3-astra ultra swarm, coordinate them, enable auto-reply on all six sessions across Base Reality and Harry Potter, and extend my watch across all six sessions until 16:00.",
    );
    await until(() => !svc.orchestratorView().thinking && svc.orchestratorView().turns.some((t) => t.text.startsWith("Harry Potter is set up")));
    await w.pass(3 * SECOND);

    // 1. ZERO computer-use steps executed!
    expect(computerCalls).toEqual([]);
    const executedTurn = svc.orchestratorView().turns.findLast((t) => t.steps?.length)!;
    expect(executedTurn.steps?.some((s) => s.kind === "computer")).toBe(false);
    expect(executedTurn.steps?.every((s) => s.state === "done")).toBe(true);

    // 2. Workspace, skill, and both agents verified in live Store!
    const hpWorkspace = svc.listWorkspaces().workspaces.find((ws) => ws.name === "Harry Potter");
    expect(hpWorkspace).toBeTruthy();
    expect(fs.existsSync(path.join(hpWorkspace!.path, ".git"))).toBe(true);

    const skill = svc.listSkills().find((s) => s.name === "wizarding-world-art-and-audio-direction");
    expect(skill).toBeTruthy();

    const hpArt = svc.listAgents().find((a) => a.name === "Harry Potter Art Director");
    const hpGame = svc.listAgents().find((a) => a.name === "Harry Potter Game Director");
    expect(hpArt).toBeTruthy();
    expect(hpGame).toBeTruthy();
    expect(hpArt!.skills).toContain(skill!.id);
    expect(hpGame!.skills).toContain(skill!.id);
    expect(hpArt!.places.map((p) => path.resolve(p))).toContain(path.resolve(hpWorkspace!.path));
    expect(hpGame!.places.map((p) => path.resolve(p))).toContain(path.resolve(hpWorkspace!.path));

    // 3. All 3 new swarm CLIs resolved via runtime `new:<startStepId>` -> live `ptyId` with expected model/effort/swarm!
    const startSteps = (executedTurn.steps ?? []).filter((s) => s.kind === "start");
    expect(startSteps).toHaveLength(3);
    const newPtys = startSteps.map((s) => s.ptyId).filter((id): id is string => Boolean(id));
    expect(newPtys).toHaveLength(3);
    for (const ptyId of newPtys) {
      const live = svc.live.get(ptyId);
      expect(live).toBeTruthy();
      expect(live?.workspaceId).toBe(hpWorkspace!.id);
      expect(live?.launchOptions).toMatchObject({ model: "gpt-6.3-astra", effort: "ultra", swarm: true });
    }
    const hpSpawns = w.ctx.spawns.filter((sp) => path.resolve(sp.cwd) === path.resolve(hpWorkspace!.path));
    expect(hpSpawns).toHaveLength(3);
    for (const sp of hpSpawns) {
      expect(sp.argv).toContain("-m");
      expect(sp.argv).toContain("gpt-6.3-astra");
      const hasInlineEffort = sp.argv.includes('model_reasoning_effort="ultra"');
      const hasProfileEffort = sp.argv.includes("-p") && sp.argv.includes("vibeforge-effort-ultra");
      expect(hasInlineEffort || hasProfileEffort, `expected ultra effort flag in ${JSON.stringify(sp.argv)}`).toBe(true);
      expect(sp.argv.at(-1)).toContain("Work on this as a swarm");
    }

    // Check objective marks launches as "started" (NOT finished!) and synchronous mutations as "verified".
    const obj = svc.orchestratorView().objective;
    expect(obj?.status).toBe("completed");
    const startItems = obj!.items.filter((i) => i.kind === "start");
    expect(startItems).toHaveLength(3);
    expect(startItems.every((i) => i.state === "started")).toBe(true);
    expect(obj!.items.find((i) => i.kind === "workspace")?.state).toBe("verified");
    expect(obj!.items.find((i) => i.kind === "skill")?.state).toBe("verified");
    expect(obj!.items.find((i) => i.kind === "watch")?.state).toBe("verified");

    // 4. All SIX sessions (3 silent Base Reality + 3 new Harry Potter) have autoReply === true!
    const allSix = [directorA.pty, directorB.pty, narrative.pty, ...newPtys];
    expect(new Set(allSix).size).toBe(6);
    for (const ptyId of allSix) {
      expect(svc.orchestrator.crew.statusOf(ptyId).auto, `autoReply on ${ptyId}`).toBe(true);
    }
    const viewStatuses = svc.orchestratorView().runningStatuses ?? [];
    expect(viewStatuses).toHaveLength(6);
    expect(viewStatuses.every((st) => st.autoReply && st.watched)).toBe(true);

    // 5. Active Watch verified covering ALL SIX sessions across BOTH workspaces until 16:00 local time!
    const activeWatch = onWatch(w);
    expect(activeWatch).toBeTruthy();
    expect(activeWatch!.until).toBe(watch1600);
    expect(activeWatch!.watched.map((item) => item.ptyId).sort()).toEqual([...allSix].sort());

    // 6. Queued `when=free` message on busy Director A was preserved and delivers cleanly once Director A finishes!
    expect(got(directorA, "existing combat pacing notes")).toHaveLength(0);
    await finish(w, directorA);
    await w.pass(6 * SECOND);
    expect(got(directorA, "existing combat pacing notes")).toHaveLength(1);

    // 7. Follow-up `tell` preserves auto-reply, and stopping Watch leaves auto-reply ON for all 6 sessions!
    svc.orchestrator.crew.connect(directorB.pty, "Follow-up task");
    expect(svc.orchestrator.crew.statusOf(directorB.pty).auto).toBe(true);
    svc.orchestrator.watch.stop();
    expect(onWatch(w)).toBeUndefined();
    for (const ptyId of allSix) {
      expect(svc.orchestrator.crew.statusOf(ptyId).auto, `post-watch-stop autoReply on ${ptyId}`).toBe(true);
    }

    // Auto-reply actually answers a silent Base Reality Game Director without a prior card!
    const ans = await svc.orchestrator.crew.receive(directorB.pty, "ask", "Warm or cool candlelight?", 5000, new AbortController().signal);
    expect(ans).toMatchObject({ ok: true, by: "viby", reply: "Keep the candle-lit color temperature warm." });

    // 8. The job ends in Viby's own words, with zero receipts!
    const reportText = svc.orchestratorView().turns.find((t) => t.text.startsWith("Harry Potter is set up"))!.text;
    expect(reportText).toBe("Harry Potter is set up and all six directors are working.");
    expect(reportText).not.toMatch(/Checked app-ui|Captured app/i);
    expect(reportText).not.toMatch(/Done: updating Watch\. Skipped: updating Watch/i);
  });

  it("pauses cleanly for Go when extra watch permissions (allow=merge,push) are requested, identifies the missing permission, and completes after Go", async () => {
    const { w, svc, directorA, directorB, narrative, watch1600 } = await seedBaseRealityWorld();
    const calls: string[][] = [];
    svc.orchestrator.runner = vi.fn(async (argv: string[]) => {
      calls.push(argv);
      return planOut("Press Go to grant merge and push permissions on the extended watch.", [
        { kind: "talk", action: "auto-reply", target: "all" },
        {
          kind: "watch",
          action: "change",
          places: ["Base Reality"],
          prompt: "Keep Base Reality directors moving and allow merge and push",
          schedule: "16:00",
          options: "allow=merge,push",
        },
      ]);
    });

    await svc.orchestratorAsk("Enable auto-reply on Base Reality and extend watch until 16:00 with merge and push permissions");
    await until(() => svc.orchestratorView().turns.at(-1)?.plan === "waiting");

    const waitingTurn = svc.orchestratorView().turns.at(-1)!;
    expect(waitingTurn.plan).toBe("waiting");
    expect(waitingTurn.steps?.map((s) => s.kind)).toEqual(["talk", "watch"]);
    expect(svc.orchestratorView().objective?.status).toBe("waiting_approval");
    // Watch permissions have NOT changed yet before Go!
    expect(onWatch(w)?.allowed).toEqual([]);

    // User presses Go!
    await svc.orchestratorRun(waitingTurn.id);
    await until(() => svc.orchestratorView().turns.find((t) => t.id === waitingTurn.id)?.plan === "done");

    expect(onWatch(w)?.allowed.sort()).toEqual(["merge", "push"]);
    expect(onWatch(w)?.until).toBe(watch1600);
    for (const pty of [directorA.pty, directorB.pty, narrative.pty]) {
      expect(svc.orchestrator.crew.statusOf(pty).auto).toBe(true);
    }
    expect(svc.orchestratorView().objective?.status).toBe("completed");
  });

  it("reports partial failures honestly (stopped session + failing launch) and resumes idempotently without duplicating already-created resources", async () => {
    const { w, svc, projectsRoot, directorA, directorB, narrative } = await seedBaseRealityWorld();
    const hpFolder = path.join(projectsRoot, "Harry Potter");

    // Stop talk on Director B so auto-reply is explicitly blocked on that session!
    svc.stopTalk(directorB.pty);

    // Inject a runtime spawn failure on the second new launch in Harry Potter ("failing-launch-marker")
    const origSpawn = w.ctx.host.spawn.bind(w.ctx.host);
    w.ctx.host.spawn = async (req) => {
      if (req.argv.some((arg) => arg.includes("failing-launch-marker"))) {
        throw new Error("Codex launch failed: simulated transient PTY error");
      }
      return origSpawn(req);
    };

    let call = 0;
    svc.orchestrator.runner = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return planOut("Setting up Harry Potter and enabling auto-reply.", [
          { kind: "workspace", action: "create", name: "Harry Potter", folder: hpFolder, git: true },
          { kind: "skill", action: "create", name: "wizarding-world-art-and-audio-direction", description: "Style", prompt: "Warm lighting." },
          {
            kind: "agent",
            action: "create",
            name: "Harry Potter Art Director",
            engine: "codex",
            workspace: "Harry Potter",
            skills: ["wizarding-world-art-and-audio-direction"],
            prompt: "Art direction.",
          },
          // One healthy start + one runtime-failing start
          {
            kind: "start",
            engine: "Harry Potter Art Director",
            workspace: "Harry Potter",
            model: "gpt-6.3-astra",
            effort: "ultra",
            swarm: true,
            inPlace: true,
            prompt: "Start the art bible.",
          },
          {
            kind: "start",
            engine: "Spec Writer",
            workspace: "Harry Potter",
            model: "gpt-6.3-astra",
            effort: "ultra",
            swarm: true,
            inPlace: true,
            prompt: "failing-launch-marker: Write the spec.",
          },
          // Bulk auto-reply across all live sessions: succeeds on valid sessions and honestly reports stopped Director B!
          { kind: "talk", action: "auto-reply", target: "all" },
        ]);
      }
      // Asked whether that was everything, it claims so. The failure must reach the person all the same.
      if (call === 2) return planOut("Everything is set up.", []);
      // Resume attempt re-emits the same workspace/skill/agent creation + healthy retry for the failed launch
      return planOut("Resuming the remaining launch cleanly.", [
        { kind: "workspace", action: "create", name: "Harry Potter", folder: hpFolder, git: true },
        { kind: "skill", action: "create", name: "wizarding-world-art-and-audio-direction", description: "Style", prompt: "Warm lighting." },
        {
          kind: "agent",
          action: "create",
          name: "Harry Potter Art Director",
          engine: "codex",
          workspace: "Harry Potter",
          skills: ["wizarding-world-art-and-audio-direction"],
          prompt: "Art direction.",
        },
        {
          kind: "start",
          engine: "Spec Writer",
          workspace: "Harry Potter",
          model: "gpt-6.3-astra",
          effort: "ultra",
          swarm: true,
          inPlace: true,
          prompt: "Write the spec cleanly on retry.",
        },
      ]);
    });

    await svc.orchestratorAsk("Create Harry Potter, skill, Art Director, launch both sessions, and turn on auto-reply");
    await vi.waitFor(
      () => {
        expect(svc.orchestratorView().thinking).toBe(false);
        expect(call).toBe(2);
        expect(svc.orchestratorView().turns.at(-1)?.from).toBe("vibeforge");
      },
      { timeout: 5000 },
    );
    await w.pass(2 * SECOND);

    // Valid resources & healthy launch succeeded despite the failing launch and blocked session!
    const hpWorkspacesAfter1 = svc.listWorkspaces().workspaces.filter((ws) => ws.name === "Harry Potter");
    expect(hpWorkspacesAfter1).toHaveLength(1);
    expect(svc.listSkills().filter((s) => s.name === "wizarding-world-art-and-audio-direction")).toHaveLength(1);
    expect(svc.listAgents().filter((a) => a.name === "Harry Potter Art Director")).toHaveLength(1);

    // Auto-reply succeeded on Director A, Narrative, and the new Art Director, while Director B stayed blocked (false)!
    expect(svc.orchestrator.crew.statusOf(directorA.pty).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(narrative.pty).auto).toBe(true);
    expect(svc.orchestrator.crew.statusOf(directorB.pty).auto).toBe(false);

    // Objective is "partial" (NOT "completed"), and final report reports the failure/blocker honestly!
    const firstTurn = svc.orchestratorView().turns.at(-1)!;
    expect(svc.orchestratorView().objective?.status).toBe("partial");
    expect(firstTurn.text).toMatch(/Done:|Verified:/i);
    expect(firstTurn.text).toMatch(/Failed:|Skipped:|Blocked/i);

    // Idempotent resume: re-running create steps MUST NOT duplicate workspace, skill, or agent!
    await svc.orchestratorAsk("Retry the failed Spec Writer launch");
    await until(() => !svc.orchestratorView().thinking && svc.orchestratorView().turns.findLast((t) => t.steps?.length)?.plan === "done");
    await w.pass(2 * SECOND);

    expect(svc.listWorkspaces().workspaces.filter((ws) => ws.name === "Harry Potter")).toHaveLength(1);
    expect(svc.listSkills().filter((s) => s.name === "wizarding-world-art-and-audio-direction")).toHaveLength(1);
    expect(svc.listAgents().filter((a) => a.name === "Harry Potter Art Director")).toHaveLength(1);
    const liveInHp = svc.liveForView().filter((s) => s.workspaceId === hpWorkspacesAfter1[0].id);
    expect(liveInHp).toHaveLength(2);
  });
});
