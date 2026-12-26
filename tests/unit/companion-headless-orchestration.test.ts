import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { orchestratorFor } from "../../electron/companion.js";
import { deviceFor, deviceKeyHash, newCompanionToken, newDeviceKey } from "../../src/core/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import { buildPhoneOrchestrator } from "../../src/core/companion-orchestrator.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import type { OrchestratorStep, OrchestratorTurn } from "../../src/shared/orchestrator.js";
import type { AuditEvent, CompanionDevice } from "../../src/core/types.js";
import { fakeClock, fakeClis } from "./fixtures/fake-clis.js";
import { open, SECOND } from "./fixtures/message-clis.js";
import { until } from "./fixtures/service-harness.js";

const planOut = (say: string, steps: Array<Record<string, unknown>> = []): BrainRun => ({
  code: 0,
  stdout: JSON.stringify({ structured_output: { say, steps } }),
  stderr: "",
  timedOut: false,
});

function initGit(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "README.md"), `# ${path.basename(dir)}\n`);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "init");
  return dir;
}

async function startPhoneDesk(opts: {
  hear?: CompanionActions["hear"];
  readOnly?: () => boolean;
  paused?: () => boolean;
  mode?: "go" | "plan" | "never";
} = {}) {
  const w = fakeClis({ clock: fakeClock(new Date().toISOString()) });
  const { svc, host, home } = w.ctx;
  // Strictly headless: no desktop window attached.
  host.show = undefined;
  const projectsDir = path.join(home, "Projects");
  const baseDir = initGit(path.join(projectsDir, "Base Reality"));
  const wsBase = svc.addWorkspace(baseDir).workspaces.find((ws) => ws.path === baseDir)!;
  svc.saveSettings({
    defaultEngine: "codex",
    orchestrator: { engine: "claude", model: "", mode: opts.mode ?? "never", terse: true, projectsFolder: projectsDir },
  });

  const token = newCompanionToken();
  const devices: CompanionDevice[] = [];
  const audit: Array<Omit<AuditEvent, "id" | "at">> = [];
  const phoneOrchestrator = orchestratorFor({
    service: svc,
    canHear: () => true,
    log: () => undefined,
    onAudit: (event) => audit.push(event),
  });

  const server = await startCompanionHttp({
    port: 0,
    token,
    root: path.join(import.meta.dirname, "../../companion"),
    icon: null,
    readOnly: opts.readOnly,
    paused: opts.paused,
    onAudit: (event) => audit.push(event),
    devices: {
      find: (key) => deviceFor(devices, key),
      count: () => devices.length,
      add: (name) => {
        const key = newDeviceKey();
        devices.push({ id: `dev-${devices.length + 1}`, hash: deviceKeyHash(key), name, addedAt: new Date().toISOString() });
        return key;
      },
    },
    actions: {
      desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
      session: async () => ({ ptyId: "p", runId: "r", title: "", detail: "", state: "waiting", changes: null, screen: "", canSend: true, stop: "end" }),
      send: async () => ({ working: false, ptyId: "p", runId: "r" }),
      stop: async () => undefined,
      key: async () => undefined,
      launch: async () => ({ ptyId: "p", runId: "r" }),
      plans: async () => null,
      orchestrator: phoneOrchestrator,
      hear: opts.hear ?? (async () => ({ text: "Create Harry Potter workspace and launch Codex with auto-reply and watch", empty: null })),
    },
  });

  const base = `http://127.0.0.1:${server.port}`;
  // Pair a phone using the pairing code to receive a per-device key.
  const pairRes = await fetch(`${base}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" },
    body: JSON.stringify({ token }),
  });
  expect(pairRes.status).toBe(200);
  const { key } = (await pairRes.json()) as { key: string };

  const get = (route: string, auth = key, extraHeaders: Record<string, string> = {}) =>
    fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${auth}`, ...extraHeaders } });
  const post = (route: string, body: unknown, auth = key, extraHeaders: Record<string, string> = {}) =>
    fetch(`${base}${route}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${auth}`, "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify(body),
    });

  return { w, svc, wsBase, projectsDir, server, base, token, key, audit, get, post };
}

describe("Phone companion remote headless orchestration, reconnect continuity, and autoReply security", () => {
  it("runs full voice & written headless orchestration from a paired phone without desktop UI and exposes live runningStatuses, watch, objective, and ETags", async () => {
    const desk = await startPhoneDesk({ mode: "never" });
    const { w, svc, wsBase, projectsDir, server, base, key, get, post } = desk;
    try {
      const existing = await open(w, "codex", { open: { workspaceId: wsBase.id } });
      const hpFolder = path.join(projectsDir, "Harry Potter");

      svc.orchestrator.runner = vi.fn(async () =>
        planOut("Creating Harry Potter, agent, launching Codex, enabling auto-reply, and starting watch.", [
          { kind: "workspace", action: "create", name: "Harry Potter", folder: hpFolder, git: true },
          { kind: "skill", action: "create", name: "wizarding-audio", description: "Audio", prompt: "Warm orchestral motifs." },
          { kind: "agent", action: "create", name: "HP Director", engine: "codex", workspace: "Harry Potter", skills: ["wizarding-audio"], prompt: "Direct the game." },
          { kind: "start", engine: "HP Director", workspace: "Harry Potter", inPlace: true, swarm: true, autoReply: true, prompt: "Build the vertical slice." },
          { kind: "talk", action: "auto-reply", target: "all" },
          { kind: "watch", action: "start", places: ["Base Reality", "Harry Potter"], prompt: "Monitor both workspaces", schedule: "in 2 hours" },
        ]),
      );

      // 1. Voice request via /api/orchestrator/hear -> transcript -> /api/orchestrator/ask
      const hearRes = await fetch(`${base}/api/orchestrator/hear`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/octet-stream" },
        body: new Uint8Array(Buffer.alloc(32_000, 5)),
      });
      expect(hearRes.status).toBe(200);
      const { text: heardText } = (await hearRes.json()) as { text: string; empty: string | null };
      expect(heardText).toContain("Harry Potter");

      const askRes = await post("/api/orchestrator/ask", { text: heardText });
      expect(askRes.status).toBe(200);
      await until(() => !svc.orchestratorView().thinking && Boolean(svc.orchestrator.watch.current()));
      await w.pass(2 * SECOND);

      // 2. Verify GET /api/orchestrator exposes running (autoReply, watched, handle), watch, objective, and verified completion report!
      const stateRes = await get("/api/orchestrator");
      expect(stateRes.status).toBe(200);
      const etag1 = stateRes.headers.get("etag") ?? "";
      expect(etag1).toBeTruthy();

      const payload = (await stateRes.json()) as {
        thinking: boolean;
        objective?: { status: string; origin?: string; items: Array<{ kind: string; state: string }> };
        watch?: { id: string; clis: number };
        running: Array<{ ptyId: string; handle?: string; autoReply?: boolean; watched?: boolean }>;
        turns: Array<{ text: string }>;
      };
      expect(payload.thinking).toBe(false);
      expect(payload.objective).toMatchObject({ status: "completed", origin: "phone" });
      expect(payload.objective?.items.some((i) => i.kind === "workspace" && i.state === "verified")).toBe(true);
      expect(payload.objective?.items.some((i) => i.kind === "start" && i.state === "started")).toBe(true);
      expect(payload.watch?.clis).toBe(2);
      expect(payload.running).toHaveLength(2);
      for (const r of payload.running) {
        expect(r.handle).toBeTruthy();
        expect(r.autoReply).toBe(true);
        expect(r.watched).toBe(true);
      }
      expect(payload.turns.at(-1)?.text).toMatch(/Verified:/i);
      expect(payload.turns.at(-1)?.text).toMatch(/Started and working:/i);

      // 3. ETag returns 304 when unchanged, and updates when autoReply changes!
      const unchanged = await get("/api/orchestrator", key, { "If-None-Match": etag1 });
      expect(unchanged.status).toBe(304);

      expect((await post("/api/orchestrator/autoReply", { ptyId: existing.pty, enabled: false })).status).toBe(200);
      const afterToggle = await get("/api/orchestrator", key, { "If-None-Match": etag1 });
      expect(afterToggle.status).toBe(200);
      expect(afterToggle.headers.get("etag")).not.toBe(etag1);
      const updated = (await afterToggle.json()) as { running: Array<{ ptyId: string; autoReply?: boolean }> };
      expect(updated.running.find((r) => r.ptyId === existing.pty)?.autoReply).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("supports written ask, stepPatch (swarm/autoReply/cliMode), Go execution, and phone disconnect + reconnect mid-execution", async () => {
    const desk = await startPhoneDesk({ mode: "plan" });
    const { w, svc, wsBase, server, key, get, post } = desk;
    try {
      await open(w, "codex", { open: { workspaceId: wsBase.id } });
      let resolvePlanner!: (run: BrainRun) => void;
      svc.orchestrator.runner = vi.fn(
        () =>
          new Promise<BrainRun>((resolve) => {
            resolvePlanner = resolve;
          }),
      );

      // 1. Phone starts a multi-step request; planner is still thinking.
      expect((await post("/api/orchestrator/ask", { text: "Start Claude in Base Reality and keep watch over the workspace because I am stepping out" })).status).toBe(200);
      await until(() => Boolean(resolvePlanner));

      // 2. Simulate phone disconnect mid-execution (drop a keep-alive HTTP connection while thinking).
      const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
      const midPoll = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: server.port, path: "/api/orchestrator", agent, headers: { Authorization: `Bearer ${key}` } },
          (res) => {
            let body = "";
            res.on("data", (c) => (body += c));
            res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(midPoll.status).toBe(200);
      expect(JSON.parse(midPoll.body).thinking).toBe(true);
      // Phone drops its socket completely!
      agent.destroy();

      // 3. Planner finishes while the phone is disconnected.
      resolvePlanner(
        planOut("Ready when you press Go.", [
          { kind: "start", engine: "claude", workspace: "Base Reality", inPlace: true, prompt: "Inspect combat system." },
          { kind: "watch", action: "start", places: ["Base Reality"], prompt: "Watch Base Reality", schedule: "in 1 hour" },
        ]),
      );
      await until(() => !svc.orchestratorView().thinking);

      // 4. Phone reconnects with a fresh connection and reads exact waiting plan + zero false target issues!
      const reconnected = (await (await get("/api/orchestrator")).json()) as {
        thinking: boolean;
        objective?: { status: string };
        turns: Array<{ id: string; plan?: string; steps?: Array<{ id: string; kind: string; issue: string | null }> }>;
      };
      expect(reconnected.thinking).toBe(false);
      expect(reconnected.objective?.status).toBe("waiting_approval");
      const waitingTurn = reconnected.turns.at(-1)!;
      expect(waitingTurn.plan).toBe("waiting");
      expect(waitingTurn.steps?.map((s) => s.issue)).toEqual([null, null]);

      // 5. Phone edits launch step with swarm + autoReply + valid Claude cliMode via /api/orchestrator/step, then presses Go!
      const startStep = waitingTurn.steps![0];
      expect(
        (
          await post("/api/orchestrator/step", {
            turnId: waitingTurn.id,
            stepId: startStep.id,
            patch: { swarm: true, autoReply: true, cliMode: "acceptEdits" },
          })
        ).status,
      ).toBe(200);

      expect((await post("/api/orchestrator/go", { turnId: waitingTurn.id })).status).toBe(200);
      await until(() => svc.orchestratorView().turns.find((t) => t.id === waitingTurn.id)?.plan === "done");
      await w.pass(2 * SECOND);

      // 6. Phone reconnects after Go completes and sees verified final report, started swarm CLI with autoReply, and active watch!
      const finalState = (await (await get("/api/orchestrator")).json()) as {
        objective?: { status: string };
        watch?: { clis: number };
        running: Array<{ ptyId: string; autoReply?: boolean; watched?: boolean }>;
        turns: Array<{ text: string }>;
      };
      expect(finalState.objective?.status).toBe("completed");
      expect(finalState.watch?.clis).toBe(2);
      const launchedStep = svc.orchestratorView().turns.find((t) => t.id === waitingTurn.id)?.steps?.[0];
      expect(launchedStep?.ptyId).toBeTruthy();
      expect(svc.orchestrator.crew.statusOf(launchedStep!.ptyId!).auto).toBe(true);
      expect(finalState.running.find((r) => r.ptyId === launchedStep!.ptyId)?.autoReply).toBe(true);
      expect(finalState.turns.at(-1)?.text).toMatch(/Started and working:/i);
    } finally {
      await server.close();
    }
  });

  it("enforces pairing auth (401), Read-Only Mode (403), App Lock (423), Tailscale Funnel (403), payload validation (400), and audit logging on POST /api/orchestrator/autoReply", async () => {
    let readOnly = false;
    let paused = false;
    const desk = await startPhoneDesk({
      readOnly: () => readOnly,
      paused: () => paused,
    });
    const { w, svc, wsBase, server, token, key, audit, post } = desk;
    try {
      const silent = await open(w, "codex", { open: { workspaceId: wsBase.id } });
      expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(false);

      // 1. Unpaired / wrong key / raw pairing code (now that a device key exists) -> 401
      expect((await post("/api/orchestrator/autoReply", { ptyId: silent.pty, enabled: true }, newDeviceKey())).status).toBe(401);
      expect((await post("/api/orchestrator/autoReply", { ptyId: silent.pty, enabled: true }, token)).status).toBe(401);

      // 2. Read-Only Mode -> 403 + denied audit entry
      readOnly = true;
      expect((await post("/api/orchestrator/autoReply", { ptyId: silent.pty, enabled: true })).status).toBe(403);
      expect(audit.some((e) => e.category === "phone" && e.outcome === "denied" && e.summary.includes("read-only"))).toBe(true);
      expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(false);
      readOnly = false;

      // 3. App Lock -> 423
      paused = true;
      expect((await post("/api/orchestrator/autoReply", { ptyId: silent.pty, enabled: true })).status).toBe(423);
      expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(false);
      paused = false;

      // 4. Tailscale Funnel -> 403 (using http.request so Host header is sent verbatim)
      const funnelStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: server.port,
            path: "/api/orchestrator/autoReply",
            method: "POST",
            headers: {
              Host: "studio.tail1234.ts.net",
              Authorization: `Bearer ${key}`,
              "Content-Type": "application/json",
              "Tailscale-Funnel-Request": "?1",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify({ ptyId: silent.pty, enabled: true }));
      });
      expect(funnelStatus).toBe(403);
      expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(false);

      // 5. Invalid payloads -> 400
      for (const bad of [{}, { ptyId: silent.pty }, { ptyId: silent.pty, enabled: "true" }, { enabled: true }]) {
        expect((await post("/api/orchestrator/autoReply", bad)).status).toBe(400);
      }

      // 6. Valid paired request on a silent CLI (no status card!) -> 200 + ok audit log entry!
      expect((await post("/api/orchestrator/autoReply", { ptyId: silent.pty, enabled: true })).status).toBe(200);
      expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(true);
      expect((await post("/api/orchestrator/autoReply", { ptyId: silent.pty, enabled: false })).status).toBe(200);
      expect(svc.orchestrator.crew.statusOf(silent.pty).auto).toBe(false);

      const okAutoAudits = audit.filter((e) => e.category === "phone" && e.action === "orchestrator.autoReply" && e.outcome === "ok");
      expect(okAutoAudits).toHaveLength(2);
      expect(okAutoAudits[0].summary).toContain("enabled");
      expect(okAutoAudits[1].summary).toContain("disabled");
    } finally {
      await server.close();
    }
  });

  it("formats phone step summaries and runningStatuses cleanly for watch, auto-reply, draft, dismiss, and start options", () => {
    const baseStep = (patch: Partial<OrchestratorStep>): OrchestratorStep => ({
      id: "s1",
      kind: "talk",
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
    });
    const turns: OrchestratorTurn[] = [
      {
        id: "t1",
        at: "",
        from: "vibeforge",
        text: "Review steps.",
        plan: "waiting",
        steps: [
          baseStep({ id: "st1", kind: "start", engineId: "codex", workspaceId: "ws-hp", model: "gpt-6.3-astra", effort: "ultra", swarm: true, autoReply: true }),
          baseStep({ id: "w1", kind: "watch", action: "start", agents: ["pty-1", "new:st1", "ws-hp", "unmapped-id"], asked: "", prompt: "Watch all", schedule: "2099-01-01T16:00:00.000Z" }),
          baseStep({ id: "ar1", kind: "talk", action: "auto-reply", target: "all" }),
          baseStep({ id: "ar2", kind: "talk", action: "stop-auto-reply", workspaceId: "ws-hp" }),
          baseStep({ id: "dr1", kind: "talk", action: "draft", target: "q-open" }),
          baseStep({ id: "dm1", kind: "talk", action: "dismiss", target: "q-gone", asked: "Codex · Harry Potter" }),
        ],
      },
    ];
    const phone = buildPhoneOrchestrator({
      view: {
        engineId: "claude",
        engineReady: true,
        mode: "plan",
        thinking: false,
        turns,
        messages: [{ id: "q-open", kind: "question", from: "pty-1", to: "viby", age: 0, waits: "open", text: "Which palette?" }],
        runningStatuses: [{ ptyId: "pty-1", handle: "codex-1", autoReply: true, autoReplyPlanner: "claude", linked: true, watched: true, openQuestions: 1 }],
        objective: {
          id: "obj-1",
          threadId: "th-1",
          requestText: "Set up Harry Potter",
          origin: "phone",
          createdAt: "2026-12-26T04:20:00.000Z",
          updatedAt: "2026-12-26T04:20:05.000Z",
          status: "waiting_approval",
          items: [{ id: "oi-st1", stepId: "st1", kind: "start", label: "Start Codex", state: "pending" }],
        },
      },
      engines: [
        { id: "claude", label: "Claude Code", bin: "claude", available: true },
        { id: "codex", label: "Codex", bin: "codex", available: true },
      ],
      workspaces: [{ id: "ws-hp", name: "Harry Potter", path: "/work/hp" }],
      live: [
        {
          ptyId: "pty-1",
          runId: "run-1",
          kind: "run",
          pid: 12,
          title: "Codex · Harry Potter",
          cwd: "/work/hp",
          startedAt: "2026-12-26T04:00:00.000Z",
          origin: "code",
          agentId: "ag-1",
          chatId: null,
          taskId: null,
          workspaceId: "ws-hp",
          working: false,
        },
      ],
      hear: true,
    });

    expect(phone.objective).toMatchObject({ id: "obj-1", status: "waiting_approval" });
    expect(phone.running[0]).toMatchObject({ ptyId: "pty-1", handle: "codex-1", agentId: "ag-1", autoReply: true, watched: true });
    const summaries = phone.turns[0].steps?.map((s) => s.summary);
    expect(summaries?.[0]).toBe("gpt-6.3-astra · ultra · swarm · auto-reply");
    expect(summaries?.[1]).toContain("Codex · Harry Potter");
    expect(summaries?.[1]).toContain("(new)");
    expect(summaries?.[1]).toContain("Harry Potter");
    expect(summaries?.[1]).toContain("unmapped-id");
    expect(summaries?.[2]).toBe("all sessions");
    expect(summaries?.[3]).toBe("Harry Potter");
    expect(summaries?.[4]).toBe("Codex · Harry Potter");
    expect(summaries?.[5]).toBe("Codex · Harry Potter");
  });
});
