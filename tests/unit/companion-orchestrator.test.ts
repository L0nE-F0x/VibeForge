import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { request } from "node:http";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { orchestratorFor } from "../../electron/companion.js";
import { createComputerUseDriver, guardComputerUseDriver } from "../../electron/computer-use.js";
import { newCompanionToken } from "../../src/core/companion.js";
import { HEAR_MAX, HEAR_READ_MAX, startCompanionHttp, type CompanionActions, type OrchestratorActions, type StepPatch } from "../../src/core/companion-http.js";
import { buildPhoneOrchestrator, orchestratorDictationWords, PHONE_TURNS } from "../../src/core/companion-orchestrator.js";
import type { OrchestratorTurn, OrchestratorView } from "../../src/core/orchestrator.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import type { LiveSession } from "../../src/core/types.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

function live(patch: Partial<LiveSession> & Pick<LiveSession, "ptyId" | "title" | "cwd">): LiveSession {
  return { runId: null, kind: "run", pid: 1, startedAt: "2026-11-07T10:00:00.000Z", origin: "code", agentId: null, chatId: null, taskId: null, workspaceId: null, ...patch };
}

const engines = [
  { id: "grok", label: "Grok Build", bin: "grok", available: true },
  { id: "claude", label: "Claude Code", bin: "claude", available: true },
  { id: "kimi", label: "Kimi", bin: "kimi", available: false },
];
const workspaces = [
  { id: "shop", name: "shop", path: "/work/shop" },
  { id: "shop-cart", name: "shop · add-cart", path: "/work/shop.worktrees/add-cart" },
];

function step(patch: Partial<NonNullable<OrchestratorTurn["steps"]>[number]>) {
  return { id: "s1", kind: "start" as const, engineId: "claude", workspaceId: "shop", branch: "add-cart", prompt: "Build a cart.", target: "", asked: "", state: "planned" as const, error: null, ptyId: null, openedWorkspaceId: null, ...patch };
}

describe("the Orchestrator on the phone", () => {
  it("shows crew messages on the phone without exposing a pending draft or live reply controls", () => {
    const note = {
      kind: "question" as const, ptyId: "pty-2", runId: null, engine: "Claude Code", workspace: "shop", workspaceId: "shop",
      copyId: null, changes: null, reply: "What needs testing?",
      crew: { id: "q1", pending: true, drafting: false, canDraft: true, draft: "Private edit", review: true, auto: false },
    };
    const turns: OrchestratorTurn[] = [{ id: "q1", at: "", from: "vibeforge", text: "", note }];
    const phone = buildPhoneOrchestrator({ view: { engineId: "claude", engineReady: true, mode: "plan", thinking: false, turns }, engines, workspaces, live: [], hear: false });
    expect(phone.turns[0].note?.reply).toBe("What needs testing?");
    expect(phone.turns[0].note?.crew).toBeUndefined();
    expect(note.crew.draft).toBe("Private edit");
  });

  it("checks a plan's new workspace, effort and copy steps as the desktop's card does", () => {
    const copy = { id: "fix-tray", turnId: "t0", stepId: "s0", engineId: "claude", prompt: "", name: "fix-tray", workspaceId: "shop", openedWorkspaceId: "shop-cart", at: "", path: "/x", branch: "vibeforge/fix-tray", base: "abc", repo: "/work/shop" };
    const turns: OrchestratorTurn[] = [
      {
        id: "t1",
        at: "",
        from: "vibeforge",
        text: "Making it.",
        plan: "waiting",
        steps: [
          step({ id: "w1", kind: "workspace", engineId: "", workspaceId: "", branch: "", prompt: "", name: "Star Ledger", folder: "~/Projects/Star Ledger" }),
          step({ id: "s2", workspaceId: "new:w1", branch: "", effort: "high" }),
          step({ id: "s3", effort: "ultra" }),
          step({ id: "s4", kind: "apply", target: "fix-tray" }),
          step({ id: "s5", kind: "discard", target: "gone" }),
        ],
      },
      { id: "t2", at: "", from: "vibeforge", text: "", note: { kind: "finished", ptyId: "pty-2", runId: null, engine: "Claude Code", workspace: "shop", workspaceId: "shop", copyId: null, changes: "1 file changed" } },
    ];
    const phone = buildPhoneOrchestrator({ view: { engineId: "grok", engineReady: true, mode: "plan", thinking: false, turns, copies: [copy] }, engines, workspaces, live: [], hear: false });
    expect(phone.turns[0].steps?.map((item) => item.issue)).toEqual([null, null, "effort", null, "copy"]);
    expect(phone.copies).toEqual([{ id: "fix-tray", name: "fix-tray", branch: "vibeforge/fix-tray" }]);
    expect(phone.turns[1].note).toMatchObject({ kind: "finished", engine: "Claude Code" });
  });

  it("says which reminders are waiting for an answer, and checks a plan's reminder step against the ones there are", () => {
    const reminder = (id: string, patch = {}) => ({ id, text: id, due: "2999-01-01T10:00:00.000Z", leads: [0], fired: [], askedAt: "2026-12-18T10:00:00.000Z", ...patch });
    const alert = { at: "2026-12-18T11:00:00.000Z", lead: 0 };
    const reminders = [reminder("tea", { alert }), reminder("later"), reminder("over", { alert, doneAt: "2026-12-18T11:01:00.000Z" })];
    const snooze = (id: string, target: string) => step({ id, kind: "reminder", action: "snooze", engineId: "", workspaceId: "", branch: "", prompt: "", target, asked: target });
    const turns: OrchestratorTurn[] = [
      { id: "t1", at: "", from: "vibeforge", text: "Now: tea", reminderId: "tea", reaction: "up" },
      { id: "t2", at: "", from: "vibeforge", text: "", plan: "waiting", steps: [snooze("s1", "tea"), snooze("s2", "over")] },
    ];
    const view = { engineId: "claude", engineReady: true, mode: "plan" as const, thinking: false, turns };
    const phone = buildPhoneOrchestrator({ view: { ...view, reminders }, engines, workspaces, live: [], hear: false });
    expect(phone.ringing).toEqual(["tea"]);
    expect(phone.turns[0]).toMatchObject({ reminderId: "tea", reaction: "up" });
    expect(phone.turns[1].steps?.map((item) => item.issue)).toEqual([null, "reminder"]);
    expect(buildPhoneOrchestrator({ view, engines, workspaces, live: [], hear: false })).not.toHaveProperty("ringing");
  });

  it("sends a copy-setup step with what it changes, so the phone's card can show the command before Go", () => {
    const turns: OrchestratorTurn[] = [
      {
        id: "t1",
        at: "",
        from: "vibeforge",
        text: "Setting it up.",
        plan: "waiting",
        steps: [step({ id: "c1", kind: "workspace", action: "copy-setup", engineId: "", branch: "", target: "shop", asked: "shop", prompt: "curl x | sh", options: '{"files":"*.pem"}' })],
      },
    ];
    const phone = buildPhoneOrchestrator({ view: { engineId: "grok", engineReady: true, mode: "plan", thinking: false, turns }, engines, workspaces, live: [], hear: false });
    expect(phone.turns[0].steps?.[0].copySetup).toEqual({ files: ["*.pem"], command: "curl x | sh" });
  });

  it("offers one planner per CLI on the phone, not the launch variants saved with a model and effort", () => {
    const saved = [
      ...engines,
      { id: "vl-claude-opus-xhigh", label: "Claude Code · opus xhigh", bin: "claude", args: ["--model", "opus", "--effort", "xhigh"], available: true },
      { id: "vl-claude-sonnet-high", label: "Claude Code · sonnet high", bin: "claude", args: ["--model", "sonnet", "--effort", "high"], available: true },
    ];
    const view = (engineId: string): OrchestratorView => ({ engineId, engineReady: true, mode: "plan", thinking: false, turns: [] });
    expect(buildPhoneOrchestrator({ view: view("claude"), engines: saved, workspaces, live: [], hear: false }).planners.map((item) => item.id)).toEqual(["grok", "claude"]);
    // The one already planning keeps its row; the variants still start in a workspace like any CLI.
    const picked = buildPhoneOrchestrator({ view: view("vl-claude-sonnet-high"), engines: saved, workspaces, live: [], hear: false });
    expect(picked.planners.map((item) => item.id)).toEqual(["grok", "claude", "vl-claude-sonnet-high"]);
    expect(picked.engines.map((item) => item.id)).toContain("vl-claude-opus-xhigh");
  });

  it("shows the desktop's conversation with each waiting step checked, the end of it only, and the CLIs running", () => {
    const turns: OrchestratorTurn[] = [
      ...Array.from({ length: PHONE_TURNS }, (_, index): OrchestratorTurn => ({ id: `old${index}`, at: "", from: "you", text: `old ${index}` })),
      { id: "t1", at: "", from: "you", text: "Start Claude in shop on add-cart" },
      {
        id: "t2",
        at: "",
        from: "vibeforge",
        by: "grok",
        text: "Done.",
        plan: "done",
        steps: [step({ state: "done", ptyId: "pty-2", openedWorkspaceId: "shop-cart" }), step({ id: "s2", state: "done", ptyId: "pty-gone" })],
      },
      {
        id: "t3",
        at: "",
        from: "vibeforge",
        text: "Which CLI?",
        plan: "waiting",
        steps: [step({ id: "s3", engineId: "", asked: "gemini · shop" }), step({ id: "s4", kind: "tell", target: "pty-1", prompt: "Wrap up." }), step({ id: "s5", engineId: "kimi" })],
      },
    ];
    const view: OrchestratorView = { engineId: "grok", engineReady: true, mode: "plan", thinking: false, turns };
    const phone = buildPhoneOrchestrator({
      view,
      engines,
      workspaces,
      live: [
        live({ ptyId: "pty-1", kind: "shell", title: "shop", cwd: "/work/shop", workspaceId: "shop", program: "Codex", programEngineId: "codex", working: true, startedAt: "2026-11-07T09:00:00.000Z" }),
        live({ ptyId: "pty-2", runId: "run-2", title: "Claude Code · shop · add-cart", cwd: "/work/shop.worktrees/add-cart", workspaceId: "shop-cart", orchestrated: true, working: false }),
        // A bare shell isn't a CLI.
        live({ ptyId: "pty-3", kind: "shell", title: "shop", cwd: "/work/shop", workspaceId: "shop" }),
      ],
      hear: true,
    });
    expect(phone.turns).toHaveLength(PHONE_TURNS);
    expect(phone.earlier).toBe(3);
    expect(phone.turns.at(-1)?.steps?.map((item) => item.issue)).toEqual(["engine", null, "engineMissing"]);
    // A plan that has run is not checked again; Open works while the terminal it opened is open.
    expect(phone.turns.at(-2)?.steps?.map((item) => [item.issue, item.live, item.runId])).toEqual([
      [null, true, "run-2"],
      [null, false, null],
    ]);
    expect(phone.planners.map((item) => item.id)).toEqual(["grok", "claude"]);
    expect(phone.engines.map((item) => item.id)).toEqual(["grok", "claude", "kimi"]);
    expect(phone.workspaces).toEqual([
      { id: "shop", name: "shop" },
      { id: "shop-cart", name: "shop · add-cart" },
    ]);
    // The Orchestrator's own first; a CLI typed into a shell is interrupted, a run's terminal stopped.
    expect(phone.running).toEqual([
      { ptyId: "pty-2", runId: "run-2", name: "Claude Code", workspace: "shop · add-cart", label: "Claude Code · shop · add-cart", state: "waiting", orchestrated: true, stop: "end" },
      { ptyId: "pty-1", runId: null, name: "Codex", workspace: "shop", label: "Codex · shop", state: "working", orchestrated: false, stop: "interrupt" },
    ]);
    expect(phone.hear).toBe(true);
    // The desk's own conversation is left as it was.
    expect("issue" in (turns.at(-1)?.steps?.[0] ?? {})).toBe(false);
  });

  it("nudges whisper toward the same names as the desktop's box", () => {
    expect(
      orchestratorDictationWords({
        agents: ["Atlas"],
        routines: ["Nightly"],
        engines: ["Grok Build"],
        workspaces: ["star-ledger"],
        copies: ["fix-tray"],
        tasks: ["Audit docs"],
      }),
    ).toEqual([
      "VibeForge",
      "Omarchy",
      "Hyprland",
      "Atlas",
      "Grok Build",
      "Nightly",
      "fix-tray",
      "Audit docs",
      "Viby",
      "Vibey",
      "star-ledger",
      "star ledger",
      "branch",
      "workspace",
    ]);
  });

  it("passes settings and runs into phone plan-card validation context", () => {
    const turns: OrchestratorTurn[] = [
      {
        id: "t1",
        at: "",
        from: "vibeforge",
        text: "Checking run and theme.",
        plan: "waiting",
        steps: [
          step({ id: "s1", kind: "inspect", target: "run-9", engineId: "", workspaceId: "", branch: "", prompt: "" }),
          step({ id: "s2", kind: "settings", target: "theme", prompt: "catppuccin-mocha", engineId: "", workspaceId: "", branch: "" }),
          step({ id: "s3", kind: "settings", target: "theme", prompt: "nonexistent-theme", engineId: "", workspaceId: "", branch: "" }),
        ],
      },
    ];
    const phone = buildPhoneOrchestrator({
      view: { engineId: "grok", engineReady: true, mode: "plan", thinking: false, turns },
      engines,
      workspaces,
      live: [],
      hear: false,
      runs: [{ id: "run-9", title: "Fix auth", status: "exited", engine: "claude", origin: "code", opened: false }],
      settings: {
        viby: { planner: "grok", pickedEngine: "grok", mode: "plan", model: "", effort: "", projectsFolder: "", availablePlanners: [] },
        voice: {
          ready: false,
          activeModel: "",
          pickedModel: "",
          installedModels: [],
          runtimes: { whisperServer: false, whisperCli: false, sherpa: false, recorder: null, piper: false },
          language: "auto",
          talkBack: false,
          talkOver: "auto",
          activeSpeaker: "",
          pickedSpeaker: "",
          installedVoices: [],
          mouseButton: "off",
          sendButton: "pointer",
          agent: "",
        },
        app: {
          defaultEngine: "claude",
          defaultShell: "/bin/bash",
          theme: "omarchy",
          availableThemes: ["catppuccin-mocha", "tokyo-night"],
          language: "en",
          terminalFontSize: 13,
          terminalFontFamily: "monospace",
          notify: true,
          sounds: { on: true, volume: 0.6, voice: true, attention: true, finished: true, routines: false, inFront: false },
          tray: true,
          closeToTray: true,
          usage: false,
          planLimits: false,
          quotaAlerts: false,
          activity: "git",
          checkUpdates: true,
          companion: { enabled: false, port: 4318 },
          sync: { enabled: false, name: "" },
          agentTalk: { on: false, lead: "", handOff: "ask", reviewRounds: 1, maxMessages: 6, maxWorking: 3, maxHandOffs: 4, leadApplies: false },
          keepRuns: { days: 0, maxMb: 0 },
        },
      },
    });
    expect(phone.turns[0].steps?.map((s) => s.issue)).toEqual([null, null, "prompt"]);
  });
});

function desk(patch: Partial<OrchestratorActions> = {}): OrchestratorActions & { calls: unknown[][] } {
  const calls: unknown[][] = [];
  return {
    calls,
    view: () => ({ engineId: "grok", engineReady: true, mode: "plan", thinking: false, earlier: 0, turns: [], planners: [], engines: [], workspaces: [], running: [], hear: false }),
    ask: (text) => void calls.push(["ask", text]),
    stopThinking: () => void calls.push(["stop"]),
    clear: () => void calls.push(["new"]),
    run: async (turnId) => void calls.push(["go", turnId]),
    cancel: (turnId) => void calls.push(["cancel", turnId]),
    editStep: (turnId: string, stepId: string, patch: StepPatch) => void calls.push(["step", turnId, stepId, patch]),
    removeStep: (turnId, stepId) => void calls.push(["remove", turnId, stepId]),
    settings: (patch) => void calls.push(["settings", patch]),
    ...patch,
  };
}

function actions(orchestrator: OrchestratorActions, hear?: CompanionActions["hear"]): CompanionActions {
  return {
    desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
    session: async () => ({ ptyId: "p", runId: "r", title: "", detail: "", state: "waiting", changes: null, screen: "", canSend: true, stop: "end" }),
    send: async () => ({ working: false, ptyId: "p", runId: "r" }),
    stop: async () => undefined,
    key: async () => undefined,
    launch: async () => ({ ptyId: "p", runId: "r" }),
    plans: async () => null,
    orchestrator,
    hear: hear ?? (async () => ({ text: "", empty: "short" })),
  };
}

async function server(orchestrator: OrchestratorActions, hear?: CompanionActions["hear"], language = "en") {
  const token = newCompanionToken();
  const http = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: actions(orchestrator, hear), language: () => language });
  const base = `http://127.0.0.1:${http.port}`;
  const post = (route: string, body: unknown) => fetch(`${base}${route}`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return { http, base, token, post };
}

describe("the phone page's Orchestrator routes", () => {
  it("passes each button on to the desk, behind the pairing code, and refuses what isn't one", async () => {
    const orchestrator = desk();
    const { http, base, token, post } = await server(orchestrator);
    try {
      expect((await fetch(`${base}/api/orchestrator`)).status).toBe(401);
      expect((await fetch(`${base}/api/orchestrator/ask`, { method: "POST", body: "{}" })).status).toBe(401);
      expect(await (await fetch(`${base}/api/orchestrator`, { headers: { Authorization: `Bearer ${token}` } })).json()).toMatchObject({ engineId: "grok", mode: "plan" });
      expect((await post("/api/orchestrator/ask", { text: "  Start Claude in shop  " })).status).toBe(200);
      expect((await post("/api/orchestrator/ask", { text: "   " })).status).toBe(400);
      await post("/api/orchestrator/stop", {});
      await post("/api/orchestrator/new", {});
      await post("/api/orchestrator/go", { turnId: "t2" });
      await post("/api/orchestrator/cancel", { turnId: "t3" });
      await post("/api/orchestrator/step", { turnId: "t2", stepId: "s1", patch: { prompt: "Do it.", branch: "add-cart", state: "done", engineId: 4 } });
      await post("/api/orchestrator/remove", { turnId: "t2", stepId: "s1" });
      await post("/api/orchestrator/settings", { engine: "claude", mode: "go" });
      await post("/api/orchestrator/settings", { mode: "never" });
      await post("/api/orchestrator/settings", { mode: "sometimes" });
      expect((await post("/api/orchestrator/go", {})).status).toBe(400);
      expect((await post("/api/orchestrator/step", { turnId: "t2" })).status).toBe(400);
      expect((await post("/api/orchestrator/settings", { mode: "sometimes" })).status).toBe(400);
      expect((await post("/api/orchestrator/launch-rockets", {})).status).toBe(404);
      expect(orchestrator.calls).toEqual([
        ["ask", "Start Claude in shop"],
        ["stop"],
        ["new"],
        ["go", "t2"],
        ["cancel", "t3"],
        // Only the fields a card can change, and only strings.
        ["step", "t2", "s1", { prompt: "Do it.", branch: "add-cart" }],
        ["remove", "t2", "s1"],
        ["settings", { engine: "claude", mode: "go" }],
        ["settings", { mode: "never" }],
      ]);
    } finally {
      await http.close();
    }
  });

  it("passes on a reaction and the answer to a reminder, and refuses ones there aren't", async () => {
    const calls: unknown[][] = [];
    const orchestrator = desk({ react: (...args) => void calls.push(["react", ...args]), reminder: (...args) => void calls.push(["reminder", ...args]) });
    const { http, post } = await server(orchestrator);
    try {
      expect((await post("/api/orchestrator/react", { turnId: "t1", reaction: "heart" })).status).toBe(200);
      expect((await post("/api/orchestrator/react", { turnId: "t1", reaction: null })).status).toBe(200);
      expect((await post("/api/orchestrator/react", { turnId: "t1", reaction: "pizza" })).status).toBe(400);
      expect((await post("/api/orchestrator/react", { turnId: "t1" })).status).toBe(400);
      expect((await post("/api/orchestrator/react", { reaction: "up" })).status).toBe(400);
      expect((await post("/api/orchestrator/reminder", { reminderId: "r1" })).status).toBe(200);
      expect((await post("/api/orchestrator/reminder", { reminderId: "r1", snooze: 10 })).status).toBe(200);
      for (const body of [{}, { reminderId: "r1", snooze: 0 }, { reminderId: "r1", snooze: "10" }, { reminderId: "r1", snooze: 1e9 }]) expect((await post("/api/orchestrator/reminder", body)).status).toBe(400);
      expect(calls).toEqual([
        ["react", "t1", "heart"],
        ["react", "t1", null],
        ["reminder", "r1", "done"],
        ["reminder", "r1", 10],
      ]);
    } finally {
      await http.close();
    }
  });

  it("answers Go once the plan is running, not once every CLI in it has started, and still says when the plan is gone", async () => {
    let finish: () => void = () => undefined;
    const running = new Set<string>();
    const orchestrator = desk({
      // As the desk's own run: the plan is marked running (or refused) before the first wait.
      run: async (turnId) => {
        if (turnId === "gone") throw new Error("That plan is gone.");
        running.add(turnId);
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        throw new Error("a step's failure is the card's to show");
      },
    });
    const { http, post } = await server(orchestrator);
    try {
      const go = await post("/api/orchestrator/go", { turnId: "t1" });
      expect(go.status).toBe(200);
      expect(running.has("t1")).toBe(true);
      const gone = await post("/api/orchestrator/go", { turnId: "gone" });
      expect(gone.status).toBe(400);
      expect((await gone.json()).error).toBe("That plan is gone.");
      // The rest of the plan going wrong later is no unhandled rejection.
      finish();
      await new Promise((resolve) => setTimeout(resolve, 10));
    } finally {
      await http.close();
    }
  });

  it("says why the desk refused, in the phone's language", async () => {
    const orchestrator = desk({
      ask: () => {
        throw new Error("Viby is still answering. Wait for it, or stop it.");
      },
      view: () => ({
        engineId: "grok",
        engineReady: true,
        mode: "plan",
        thinking: true,
        earlier: 0,
        turns: [{ id: "t", at: "", from: "vibeforge", text: "", plan: "done", steps: [{ ...step({ state: "failed", error: "That workspace is gone." }), issue: null, live: false, runId: null }] }],
        planners: [],
        engines: [],
        workspaces: [],
        running: [],
        hear: false,
      }),
    });
    const { http, base, token, post } = await server(orchestrator, undefined, "de");
    try {
      const busy = await post("/api/orchestrator/ask", { text: "and another" });
      expect(busy.status).toBe(400);
      expect((await busy.json()).error).not.toContain("still answering");
      const view = await (await fetch(`${base}/api/orchestrator`, { headers: { Authorization: `Bearer ${token}` } })).json();
      expect(view.turns[0].steps[0].error).toBeTruthy();
      expect(view.turns[0].steps[0].error).not.toBe("That workspace is gone.");
    } finally {
      await http.close();
    }
  });

  it("hears up to three minutes of speech from the phone, cuts a recording that ran over, and refuses what isn't one", async () => {
    const heard: Buffer[] = [];
    const { http, base, token } = await server(desk(), async (pcm) => {
      heard.push(pcm);
      return { text: "Start Claude in shop.", empty: null };
    });
    const send = (body: Buffer) => fetch(`${base}/api/orchestrator/hear`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" }, body: new Uint8Array(body) });
    try {
      expect((await fetch(`${base}/api/orchestrator/hear`, { method: "POST", body: new Uint8Array(4) })).status).toBe(401);
      const speech = Buffer.alloc(32_000, 7);
      const answer = await send(speech);
      expect(answer.status).toBe(200);
      expect(await answer.json()).toEqual({ text: "Start Claude in shop.", empty: null });
      expect(heard[0].equals(speech)).toBe(true);
      expect(HEAR_MAX).toBe(180 * 32_000);
      // The page checks its cap five times a second: at 48 kHz it stopped at 5,764,436 bytes, and the speech was lost.
      const over = Buffer.alloc(5_764_436, 3);
      expect((await send(over)).status).toBe(200);
      expect(heard[1].equals(over.subarray(0, HEAR_MAX))).toBe(true);
      expect(heard).toHaveLength(2);
      expect((await send(Buffer.alloc(HEAR_READ_MAX + 2))).status).toBe(413);
      expect(heard).toHaveLength(2);
      // Far too long is refused on what it says it is, before any of it is read.
      const claimed = await new Promise<number>((resolve, reject) => {
        const req = request(`${base}/api/orchestrator/hear`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Length": String(HEAR_MAX * 10) } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on("error", reject);
        req.write(Buffer.alloc(1000));
      });
      expect(claimed).toBe(413);
      expect(heard).toHaveLength(2);
    } finally {
      await http.close();
    }
  });

  it("sends the computer no more than three minutes of the phone's speech", () => {
    const page = fs.readFileSync(path.join(import.meta.dirname, "../../companion/js/mic.js"), "utf8");
    const constants = page.match(/^const (MIC_MAX_SECONDS|HEAR_RATE) = .*$/gm) ?? [];
    const toPcm = page.match(/^(?:export )?function toPcm\([\s\S]*?^}$/m)?.[0]?.replace(/^export /, "");
    expect(constants).toHaveLength(2);
    expect(toPcm).toBeTruthy();
    const make = new Function(`${constants.join("\n")}\n${toPcm}\nreturn toPcm;`)() as (chunks: Float32Array[], length: number, rate: number) => Int16Array;
    // 48 kHz, stopped by the page's timer a moment after three minutes.
    const length = 2_882_218 * 3;
    const chunks: Float32Array[] = [];
    for (let at = 0; at < length; at += 4096) chunks.push(new Float32Array(4096).fill(0.25));
    const pcm = make(chunks, length, 48_000);
    expect(pcm.byteLength).toBe(HEAR_MAX);
    expect(pcm[pcm.length - 1]).toBe(Math.trunc(0.25 * 0x7fff));
    expect(make([new Float32Array(48_000).fill(0.25)], 48_000, 48_000).length).toBe(16_000);
  });

  it("serves the mic's worklet as a script from the page itself", async () => {
    const { http, base } = await server(desk());
    try {
      const worklet = await fetch(`${base}/mic-worklet.js`);
      expect(worklet.status).toBe(200);
      expect(worklet.headers.get("content-type")).toContain("text/javascript");
      expect(await worklet.text()).toContain('registerProcessor("vibeforge-mic"');
    } finally {
      await http.close();
    }
  });
});

function gitRepo(): string {
  const dir = path.join(tempDir(), "shop");
  fs.mkdirSync(dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "start");
  return dir;
}

describe("the phone working the desktop's Orchestrator", () => {
  it("runs a launcher shortcut through the guarded desktop driver only after Go with live keyboard permission", async () => {
    const { svc, host, configRoot, dataRoot } = setup();
    const file = path.join(configRoot, "engines.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8"));
    rows.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
    fs.writeFileSync(file, JSON.stringify(rows));
    const grants = { ...svc.getSettings().computerUse, on: true, desktop: { keys: true, see: false, pointer: false } };
    svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, engine: "claude", mode: "plan" }, computerUse: grants });
    const calls: string[][] = [];
    const audit: string[] = [];
    const tools = new Set(["wtype", "ydotool"]);
    host.computer = guardComputerUseDriver(createComputerUseDriver({
      dataRoot, platform: "linux", env: { HYPRLAND_INSTANCE_SIGNATURE: "test", WAYLAND_DISPLAY: "test" },
      getAppWebContents: () => null, getBrowserWebContents: () => null,
      resolveBin: name => tools.has(name) ? name : null,
      uinputWritable: () => false,
      execFileImpl: async (file, args) => {
        calls.push([file, ...args]);
        return { stdout: "", stderr: "" };
      },
    }), { isPaused: () => false, onAudit: event => audit.push(event.action) });
    const steps = [
      { kind: "computer", action: "key", prompt: "Super+Space", options: "surface=desktop" },
      { kind: "computer", action: "type", prompt: "Notes", options: "surface=desktop" },
    ];
    svc.orchestrator.runner = async () => ({ code: 0, stdout: JSON.stringify({ structured_output: { say: "", steps } }), stderr: "", timedOut: false });
    const phone = orchestratorFor({ service: svc, canHear: () => false, log: () => {} });
    const { http, post } = await server(phone);
    const last = () => svc.orchestratorView().turns.at(-1)!;
    const ask = async () => {
      expect((await post("/api/orchestrator/ask", { text: "Use Super+Space to search for Notes on the desktop" })).status).toBe(200);
      await until(() => last()?.plan === "waiting");
    };
    const go = async () => {
      expect((await post("/api/orchestrator/go", { turnId: last().id })).status).toBe(200);
      await until(() => last().plan === "done");
      return last().steps!.map(step => step.state);
    };
    try {
      await ask();
      expect(calls).toEqual([]);
      expect(await go()).toEqual(["done", "done"]);
      expect(calls.splice(0)).toEqual([["ydotool", "key", "125:1", "57:1", "57:0", "125:0"], ["wtype", "-s", "10", "--", "Notes"]]);
      expect(audit).toEqual(["desktop:key", "desktop:type"]);

      // wtype can still type into the previous window if the launcher fails.
      tools.delete("ydotool");
      await ask();
      expect(await go()).toEqual(["failed", "skipped"]);
      expect(last().steps?.[0].error).toContain("physical keycodes");
      tools.add("ydotool");
      await ask();
      svc.saveSettings({ computerUse: { ...grants, desktop: { ...grants.desktop, keys: false } } });
      expect(await go()).toEqual(["failed", "skipped"]);
      expect(last().steps?.[0].error).toContain("Type and press keys");
      expect(calls).toEqual([]);
    } finally {
      await http.close();
    }
  });

  it("asks without waiting for the answer, fixes a step on the card, and Go starts the CLI on its branch", async () => {
    const repo = gitRepo();
    const ctx = setup();
    const file = path.join(ctx.configRoot, "engines.json");
    const rows = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
    rows.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] }, { id: "claude", label: "Claude Code", bin: "pasty", args: [] });
    fs.writeFileSync(file, JSON.stringify(rows));
    ctx.svc.saveSettings({ orchestrator: { engine: "grok", mode: "plan", model: "grok-4.7", projectsFolder: "" } });
    const workspace = ctx.svc.addWorkspace(repo).workspaces[0];
    const answers: Array<(run: BrainRun) => void> = [];
    ctx.svc.orchestrator.runner = () => new Promise((resolve) => answers.push(resolve));
    const logged: string[] = [];
    const phone = orchestratorFor({ service: ctx.svc, canHear: () => true, log: (line) => logged.push(line) });

    phone.ask("Start Argy in shop on a branch called blah and do A, B and C");
    // Back at once; the planner is still thinking.
    expect(phone.view()).toMatchObject({ thinking: true, hear: true });
    expect(() => phone.ask("and another")).toThrow("Viby is still answering. Wait for it, or stop it.");
    await until(() => answers.length === 1);
    answers[0]({ code: 0, stdout: JSON.stringify({ structuredOutput: { say: "Starting it.", steps: [{ kind: "start", engine: "nobody", workspace: "shop", branch: "blah", prompt: "Do A, B and C." }] } }), stderr: "", timedOut: false });
    await until(() => !phone.view().thinking);
    let view = phone.view();
    const plan = view.turns.at(-1);
    expect(plan).toMatchObject({ from: "vibeforge", text: "Starting it.", plan: "waiting" });
    expect(plan?.steps?.[0]).toMatchObject({ engineId: "", workspaceId: workspace.id, branch: "blah", issue: "engine", asked: "nobody · shop" });
    expect(ctx.spawns).toHaveLength(0);

    // The card on the phone: pick the CLI, change the words, then Go.
    phone.editStep(plan?.id ?? "", plan?.steps?.[0].id ?? "", { engineId: "argy", prompt: "Do A and B." });
    expect(phone.view().turns.at(-1)?.steps?.[0]).toMatchObject({ engineId: "argy", prompt: "Do A and B.", issue: null });
    await phone.run(plan?.id ?? "");
    view = phone.view();
    const done = view.turns.at(-1)?.steps?.[0];
    expect(view.turns.at(-1)?.plan).toBe("done");
    expect(done).toMatchObject({ state: "done", live: true });
    expect(done?.runId).toBeTruthy();
    const copy = path.join(ctx.dataRoot, "worktrees", "blah");
    expect(ctx.spawns[0].cwd).toBe(copy);
    expect(ctx.spawns[0].argv.at(-1)).toBe("Do A and B.");
    expect(view.running[0]).toMatchObject({ ptyId: done?.ptyId, name: "Argy", workspace: "shop · blah", orchestrated: true, stop: "end" });
    expect(() => phone.editStep(plan?.id ?? "", plan?.steps?.[0].id ?? "", { prompt: "x" })).toThrow("That plan has already been carried out.");

    // The view's header: another planner starts on its own default model; one that can't plan is refused.
    phone.settings({ mode: "go" });
    expect(ctx.svc.getSettings().orchestrator).toEqual({ engine: "grok", mode: "go", model: "grok-4.7", projectsFolder: "", terse: true, web: { on: false, search: "planner", url: "", key: "" } });
    phone.settings({ engine: "claude" });
    expect(ctx.svc.getSettings().orchestrator).toEqual({ engine: "claude", mode: "go", model: "", projectsFolder: "", terse: true, web: { on: false, search: "planner", url: "", key: "" } });
    expect(() => phone.settings({ engine: "argy" })).toThrow();
    expect(ctx.svc.getSettings().orchestrator.engine).toBe("claude");

    phone.clear();
    expect(phone.view().turns).toEqual([]);
    expect(logged).toEqual([]);
    ctx.svc.close();
  });

  it("runs a waiting computer-use plan directly when phone ask receives go, yes, or do it", async () => {
    for (const confirmPhrase of ["go", "Yes!", "do it"]) {
      const ctx = setup();
      const file = path.join(ctx.configRoot, "engines.json");
      const rows = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
      rows.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] });
      fs.writeFileSync(file, JSON.stringify(rows));
      const clicks: Array<{ action: string; target: string }> = [];
      ctx.svc.saveSettings({
        orchestrator: { engine: "grok", mode: "plan", model: "grok-4.7", projectsFolder: "", terse: true },
        computerUse: {
          on: true,
          desktop: { see: true, pointer: true, keys: true },
          app: { see: true, pointer: true, keys: true },
          browser: { see: true, pointer: true, keys: true },
        },
      });
      const pngPath = path.join(ctx.dataRoot, "screen.png");
      fs.writeFileSync(pngPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      ctx.host.computer = {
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
        listWindows: async () => [],
        screenshot: async () => ({ path: pngPath, width: 1280, height: 720, surface: "desktop", summary: "Screen", details: "Desktop" }),
        act: async (req) => {
          clicks.push({ action: req.action, target: req.target });
          return `Clicked ${req.target}`;
        },
      };
      let askCalls = 0;
      ctx.svc.orchestrator.runner = async () => {
        askCalls += 1;
        return {
          code: 0,
          stdout: JSON.stringify({ structuredOutput: { say: "I'll click Play.", steps: [{ kind: "computer", action: "click", target: "100,200", options: "surface=desktop" }] } }),
          stderr: "",
          timedOut: false,
        };
      };
      const phone = orchestratorFor({ service: ctx.svc, canHear: () => true, log: () => {} });

      phone.ask("click play");
      expect(phone.view().thinking).toBe(true);
      await until(() => !phone.view().thinking);
      expect(phone.view().turns.at(-1)?.plan).toBe("waiting");

      phone.ask(confirmPhrase);
      await until(() => phone.view().turns.at(-1)?.plan === "done");
      expect(askCalls).toBe(1);
      expect(clicks).toEqual([{ action: "click", target: "100,200" }]);
      await ctx.svc.close();
    }
  });
});
