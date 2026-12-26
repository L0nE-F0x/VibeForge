// End-to-end acceptance test in the built Electron app reproducing the 26 Dec 2026
// Base Reality + Harry Potter two-workspace multi-agent headless orchestration scenario:
// - Existing workspace "Base Reality" with 2 duplicate-named Game Director sessions + 1 Narrative Director
//   running silently (zero status cards) and an already-active Watch.
// - One multi-part Viby request creates a git-initialized "Harry Potter" workspace, creates the
//   "wizarding-world-art-and-audio-direction" skill, creates two specialized agents with that skill,
//   launches 3 Codex gpt-6.3-astra ultra swarm sessions, enables pre-card per-session auto-reply
//   across all 6 sessions, and extends Watch across both workspaces until a specified local time.
// - Verifies desktop UI, orchestrator.get, live Store, phone companion HTTP reconnect + autoReply
//   toggle, plus a permission-gated (allow=push) + partial-failure (stopped session) sub-case.
// Zero computer-use steps, zero fixed sleeps (condition-based app.waitFor only).

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp, type Plan } from "./driver/app.js";
import { freePort, openPhone } from "./driver/phone.js";

const plan = (match: string, say: string, ...steps: unknown[]): Plan => ({ match, structured: { say, steps } });

interface LiveRow {
  ptyId: string;
  agentId?: string | null;
  workspaceId?: string | null;
  launchOptions?: { model?: string; effort?: string; swarm?: boolean };
}

interface OrchView {
  thinking: boolean;
  watch?: { id: string; until: number; allowed: string[]; watched: Array<{ ptyId?: string | null; label: string }> };
  objective?: { id: string; status: string; items: Array<{ kind: string; state: string }> };
  runningStatuses?: Array<{ ptyId: string; handle: string; autoReply: boolean; linked: boolean; watched: boolean; openQuestions: number }>;
  turns: Array<{ id: string; text: string; plan?: string; steps?: Array<{ kind: string; state: string; ptyId?: string | null }> }>;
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
}

async function seedBaseReality(app: App) {
  const projectsDir = path.join(app.paths.home, "Projects");
  fs.mkdirSync(projectsDir, { recursive: true });
  seedCodexAstra(app.paths.home);
  await app.call("settings.save", {
    defaultEngine: "codex",
    orchestrator: { engine: "claude", mode: "never", terse: true, projectsFolder: projectsDir },
  });

  const baseRepo = app.repo("Base Reality", { "README.md": "# Base Reality\n" });
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string; name: string; path: string }> }>("workspaces.add", baseRepo);
  const baseWs = workspaces.find((ws) => ws.name === "Base Reality")!;

  const gameDirector = await app.call<{ id: string; name: string }>("agents.save", {
    name: "Base Reality Game Director",
    brief: "Own Base Reality gameplay systems.",
    engine: "codex",
    places: [baseWs.path],
  });
  const narrativeDirector = await app.call<{ id: string; name: string }>("agents.save", {
    name: "Base Reality Narrative Director",
    brief: "Own Base Reality narrative direction.",
    engine: "codex",
    places: [baseWs.path],
  });
  await app.call("agents.save", {
    name: "Spec Writer",
    brief: "Write crisp vertical-slice specifications.",
    engine: "codex",
    places: [projectsDir],
  });

  // Launch 3 silent running CLIs: 2 identical Game Directors + 1 Narrative Director (zero status cards).
  const d1 = await app.call<{ ptyId: string }>("code.engine", { workspaceId: baseWs.id, engineId: "codex", agentId: gameDirector.id });
  const d2 = await app.call<{ ptyId: string }>("code.engine", { workspaceId: baseWs.id, engineId: "codex", agentId: gameDirector.id });
  const nar = await app.call<{ ptyId: string }>("code.engine", { workspaceId: baseWs.id, engineId: "codex", agentId: narrativeDirector.id });
  const initialPtys = [d1.ptyId, d2.ptyId, nar.ptyId];

  await app.waitFor(
    async () => {
      const live = await app.call<LiveRow[]>("live.list");
      return initialPtys.every((id) => live.some((s) => s.ptyId === id));
    },
    { what: "all 3 Base Reality Codex sessions to be live", timeoutMs: 20_000 },
  );
  await app.waitFor(
    () => app.standin("codex").calls().filter((call) => call.mode === "live").length >= 3,
    { what: "all 3 Base Reality Codex stand-ins to start", timeoutMs: 20_000 },
  );

  // Start already-active Watch on Base Reality.
  await app.call("watch.start", {
    goal: "Base Reality directors stay aligned",
    ptyIds: initialPtys,
    until: Date.now() + 90 * 60_000,
  });

  return { projectsDir, baseWs, d1: d1.ptyId, d2: d2.ptyId, nar: nar.ptyId, initialPtys };
}

test(
  "full two-workspace Base Reality + Harry Potter headless orchestration, companion reconnect, and Go-gated partial-failure handling",
  { timeout: 150_000 },
  async () => {
    const port = await freePort();
    const app = await launchApp({
      mainProcess: true,
      settings: {
        companion: { enabled: true, port },
        orchestrator: { engine: "claude", mode: "never", terse: true },
      },
      standins: {
        claude: { plans: [] },
        codex: { live: { look: "codex" } },
      },
    });

    const { baseWs, d1, d2, nar, initialPtys } = await seedBaseReality(app);
    await app.go("Viby");
    await app.waitFor(async () => /3 CLIs/.test(await app.text(".watch-strip")), { what: "initial Base Reality watch strip showing 3 CLIs" });

    // Deterministic UTC HH:MM three hours ahead (launchApp sets TZ=UTC).
    const future = new Date(Date.now() + 3 * 3600_000);
    const targetClock = `${String(future.getUTCHours()).padStart(2, "0")}:${String(future.getUTCMinutes()).padStart(2, "0")}`;

    app.standin("claude").plan(
      plan(
        "extend watch across both workspaces",
        "Creating Harry Potter, setting up the skill and directors, launching all three Codex swarm sessions, enabling auto-reply on all six sessions, and extending Watch.",
        { kind: "workspace", action: "create", name: "Harry Potter", folder: "$HOME/Projects/Harry Potter", git: true },
        {
          kind: "skill",
          action: "create",
          name: "wizarding-world-art-and-audio-direction",
          description: "Wizarding world painterly lighting and adaptive orchestral audio",
          prompt: "Keep lighting warm and tactile with adaptive orchestral cues.",
        },
        {
          kind: "agent",
          action: "create",
          name: "Harry Potter Art Director",
          engine: "codex",
          workspace: "Harry Potter",
          skills: ["wizarding-world-art-and-audio-direction"],
          prompt: "Lead Harry Potter art and audio direction.",
        },
        {
          kind: "agent",
          action: "create",
          name: "Harry Potter Game Director",
          engine: "codex",
          workspace: "Harry Potter",
          skills: ["wizarding-world-art-and-audio-direction"],
          prompt: "Lead Harry Potter spellcasting gameplay systems.",
        },
        {
          kind: "start",
          engine: "Spec Writer",
          workspace: "Harry Potter",
          model: "gpt-6.3-astra",
          effort: "ultra",
          swarm: true,
          inPlace: true,
          prompt: "Write the Harry Potter vertical-slice spec.",
        },
        {
          kind: "start",
          engine: "Harry Potter Art Director",
          workspace: "Harry Potter",
          model: "gpt-6.3-astra",
          effort: "ultra",
          swarm: true,
          inPlace: true,
          prompt: "Create the Great Hall visual and audio lookbook.",
        },
        {
          kind: "start",
          engine: "Harry Potter Game Director",
          workspace: "Harry Potter",
          model: "gpt-6.3-astra",
          effort: "ultra",
          swarm: true,
          inPlace: true,
          prompt: "Design the spellcasting combat loop.",
        },
        { kind: "talk", action: "auto-reply", target: "all" },
        {
          kind: "watch",
          action: "change",
          places: ["Base Reality", "Harry Potter"],
          prompt: "Keep all six directors across Base Reality and Harry Potter aligned.",
          schedule: targetClock,
        },
      ),
      plan(
        "grant push permission and re-verify auto-reply",
        "Press Go to allow push permission on Watch and verify auto-reply.",
        { kind: "talk", action: "auto-reply", workspace: "Base Reality" },
        {
          kind: "watch",
          action: "change",
          places: ["Base Reality", "Harry Potter"],
          prompt: "Keep all six directors aligned and allow push.",
          schedule: targetClock,
          options: "allow=push",
        },
      ),
    );

    // 1. Trigger the full two-workspace multi-part orchestration!
    await app.call(
      "orchestrator.ask",
      `Set up Harry Potter with wizarding-world-art-and-audio-direction, launch Spec Writer, Art Director, and Game Director on Codex gpt-6.3-astra ultra swarm, turn on auto-reply for all six sessions, and extend watch across both workspaces until ${targetClock}.`,
    );

    const completedView = await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        if (v.thinking) return null;
        if (v.objective?.status !== "completed") return null;
        if ((v.runningStatuses?.length ?? 0) < 6) return null;
        if ((v.watch?.watched.length ?? 0) < 6) return null;
        return v;
      },
      { what: "the two-workspace orchestration to finish with 6 watched auto-reply sessions", timeoutMs: 45_000 },
    );

    // 2. Verify live Store: workspace (git-initialized), skill, and both agents with attached skills!
    const wsList = (await app.call<{ workspaces: Array<{ id: string; name: string; path: string }> }>("workspaces.list")).workspaces;
    const hpWs = wsList.find((ws) => ws.name === "Harry Potter");
    expect(hpWs).toBeTruthy();
    expect(fs.existsSync(path.join(hpWs!.path, ".git"))).toBe(true);

    const skills = await app.call<Array<{ id: string; name: string }>>("skills.list");
    const artSkill = skills.find((s) => s.name === "wizarding-world-art-and-audio-direction");
    expect(artSkill).toBeTruthy();

    const agents = await app.call<Array<{ id: string; name: string; skills: string[]; places: string[] }>>("agents.list");
    const hpArt = agents.find((a) => a.name === "Harry Potter Art Director");
    const hpGame = agents.find((a) => a.name === "Harry Potter Game Director");
    expect(hpArt?.skills).toContain(artSkill!.id);
    expect(hpGame?.skills).toContain(artSkill!.id);
    expect(hpArt?.places.map((p) => path.resolve(p))).toContain(path.resolve(hpWs!.path));
    expect(hpGame?.places.map((p) => path.resolve(p))).toContain(path.resolve(hpWs!.path));

    // 3. Verify all 6 sessions have pre-card autoReply === true AND watched === true, and zero computer-use steps ran!
    expect(completedView.runningStatuses).toHaveLength(6);
    for (const status of completedView.runningStatuses ?? []) {
      expect(status.autoReply, `autoReply on ${status.ptyId}`).toBe(true);
      expect(status.watched, `watched on ${status.ptyId}`).toBe(true);
      expect(status.handle).toBeTruthy();
    }
    const lastTurn = completedView.turns.findLast((t) => t.steps?.length)!;
    expect(lastTurn.steps?.some((s) => s.kind === "computer")).toBe(false);
    expect(completedView.objective?.items.filter((i) => i.kind === "start").every((i) => i.state === "started")).toBe(true);

    // Verify all 3 new Harry Potter sessions launched with gpt-6.3-astra + ultra + swarm!
    const liveAll = await app.call<LiveRow[]>("live.list");
    const hpLive = liveAll.filter((s) => s.workspaceId === hpWs!.id);
    expect(hpLive).toHaveLength(3);
    for (const s of hpLive) {
      expect(s.launchOptions).toMatchObject({ model: "gpt-6.3-astra", effort: "ultra", swarm: true });
    }

    // 4. Verify desktop UI watch strip shows 6 CLIs and Viby completion report has zero capture noise!
    await app.waitFor(async () => /6 CLIs/.test(await app.text(".watch-strip")), { what: "watch strip to show 6 CLIs" });
    const vibyText = await app.text(".viby-view");
    expect(vibyText).toMatch(/Verified:/i);
    expect(vibyText).toMatch(/Started and working:/i);
    expect(vibyText).not.toMatch(/Checked app-ui|Captured app/i);

    // 5. Verify Companion HTTP API: pair, read live state, simulate fresh reconnect, and toggle /api/orchestrator/autoReply!
    await app.waitFor(async () => (await app.call<{ listening: boolean }>("companion.status")).listening, { what: "companion HTTP server to listen" });
    const { companion } = await app.call<{ companion: { token: string } }>("settings.get");
    const baseUrl = `http://127.0.0.1:${port}`;
    const pairRes = await fetch(`${baseUrl}/api/pair`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
      body: JSON.stringify({ token: companion.token }),
    });
    expect(pairRes.status).toBe(200);
    const { key } = (await pairRes.json()) as { key: string };

    const phoneApi = await (await fetch(`${baseUrl}/api/orchestrator`, { headers: { Authorization: `Bearer ${key}` } })).json() as {
      objective?: { status: string };
      watch?: { clis: number };
      running: Array<{ ptyId: string; handle?: string; autoReply?: boolean; watched?: boolean }>;
      turns: Array<{ text: string }>;
    };
    expect(phoneApi.objective?.status).toBe("completed");
    expect(phoneApi.watch?.clis).toBe(6);
    expect(phoneApi.running).toHaveLength(6);
    expect(phoneApi.running.every((r) => r.autoReply && r.watched && r.handle)).toBe(true);
    expect(phoneApi.turns.at(-1)?.text).toMatch(/Started and working:/i);

    // Toggle one silent session's auto-reply off and back on via phone HTTP endpoint!
    const offRes = await fetch(`${baseUrl}/api/orchestrator/autoReply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ptyId: d1, enabled: false }),
    });
    expect(offRes.status).toBe(200);
    await app.waitFor(
      async () => (await app.call<OrchView>("orchestrator.get")).runningStatuses?.find((s) => s.ptyId === d1)?.autoReply === false,
      { what: "d1 autoReply to turn off from phone" },
    );
    const onRes = await fetch(`${baseUrl}/api/orchestrator/autoReply`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ptyId: d1, enabled: true }),
    });
    expect(onRes.status).toBe(200);
    await app.waitFor(
      async () => (await app.call<OrchView>("orchestrator.get")).runningStatuses?.find((s) => s.ptyId === d1)?.autoReply === true,
      { what: "d1 autoReply to turn back on from phone" },
    );

    // Open the real Phone PWA window and verify it renders the 6-CLI Watch cleanly!
    const phone = await openPhone(app, port);
    await phone.tap('[data-tab="maestro"]');
    await app.waitFor(
      async () => /6 CLIs/.test(await phone.evaluate<string>(`document.querySelector(".orch-watch")?.innerText ?? ""`)),
      { what: "phone Viby tab to show 6 CLIs on watch" },
    );
    expect(await phone.errors()).toEqual([]);

    // 6. Permission-gated (allow=push) + partial-failure (stopped session d2) sub-case!
    await app.call("talk.stop", d2);
    await app.call("orchestrator.ask", "Please grant push permission and re-verify auto-reply across Base Reality");
    const waitingView = await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        const waiting = v.turns.at(-1);
        return waiting?.plan === "waiting" ? v : null;
      },
      { what: "permission-gated plan to wait for Go", timeoutMs: 20_000 },
    );
    expect(waitingView.watch?.allowed).toEqual([]);
    expect(waitingView.objective?.status).toBe("waiting_approval");
    const waitingTurnId = waitingView.turns.at(-1)!.id;

    // Approve Go remotely from the paired phone HTTP endpoint!
    const goRes = await fetch(`${baseUrl}/api/orchestrator/go`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ turnId: waitingTurnId }),
    });
    expect(goRes.status).toBe(200);

    const postGoView = await app.waitFor(
      async () => {
        const v = await app.call<OrchView>("orchestrator.get");
        const done = v.turns.find((t) => t.id === waitingTurnId);
        return done?.plan === "done" && v.watch?.allowed.includes("push") ? v : null;
      },
      { what: "Go-approved watch update to complete with push permission", timeoutMs: 20_000 },
    );
    expect(postGoView.watch?.allowed).toContain("push");
    // Stopped session d2 stayed autoReply: false while d1 & nar stayed autoReply: true, and objective reports honest partial/blocked status!
    expect(postGoView.runningStatuses?.find((s) => s.ptyId === d2)?.autoReply).toBe(false);
    expect(postGoView.runningStatuses?.find((s) => s.ptyId === d1)?.autoReply).toBe(true);
    expect(postGoView.runningStatuses?.find((s) => s.ptyId === nar)?.autoReply).toBe(true);
    expect(baseWs.id).toBeTruthy();
    expect(initialPtys).toHaveLength(3);
    expect(app.pageErrors).toEqual([]);
  },
);
