import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { request } from "node:http";
import net from "node:net";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { orchestratorFor, stopCompanion, syncCompanion, type CompanionWire } from "../../electron/companion.js";
import { createComputerUseDriver, guardComputerUseDriver } from "../../electron/computer-use.js";
import { newCompanionToken } from "../../src/core/companion.js";
import { HEAR_MAX, HEAR_READ_MAX, startCompanionHttp, type CompanionActions, type OrchestratorActions, type StepPatch } from "../../src/core/companion-http.js";
import { buildPhoneOrchestrator, orchestratorDictationWords, PHONE_TURNS } from "../../src/core/companion-orchestrator.js";
import type { OrchestratorTurn, OrchestratorView } from "../../src/core/orchestrator.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import type { LiveSession } from "../../src/core/types.js";
import { freshDefaultProactiveVoice } from "../../src/shared/proactive-voice.js";
import { VIBY, type DoingView } from "../../src/shared/waits.js";
import { de } from "../../src/ui/i18n/de.js";
import { en } from "../../src/ui/i18n/en.js";
import { fakeClis, type World } from "./fixtures/fake-clis.js";
import { blocked, MINUTE, open, type Opened } from "./fixtures/message-clis.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";
import { hours, onWatch, planner, watch } from "./fixtures/watch-clis.js";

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
  /** A CLI's question, with the desktop's controls on its card. */
  const asked = (question: string, crew: Partial<NonNullable<NonNullable<OrchestratorTurn["note"]>["crew"]>> = {}): OrchestratorTurn => ({
    id: `card-${question}`,
    at: "",
    from: "vibeforge",
    text: "",
    note: {
      kind: "question", ptyId: "pty-2", runId: null, engine: "Claude Code", workspace: "shop", workspaceId: "shop",
      copyId: null, changes: null, reply: "What needs testing?", question,
      crew: { id: question, pending: true, drafting: false, canDraft: true, draft: "Private edit", failed: true, review: true, auto: true, ...crew },
    },
  });

  it("sends with a CLI's question what a reply needs, and none of the desktop's drafts and controls", () => {
    const answered = asked("q3", { pending: false, passed: "Whether to ship it today.", away: true });
    answered.note!.answer = { by: "viby", text: "The search panel." };
    const turns = [asked("q1"), asked("q2", { passed: "Whether to ship it today.", away: true }), answered];
    const phone = buildPhoneOrchestrator({ view: { engineId: "claude", engineReady: true, mode: "plan", thinking: false, turns }, engines, workspaces, live: [], hear: false });
    const { crew: _crew, ...note } = turns[0].note!;
    expect(phone.turns.map((turn) => turn.note)).toStrictEqual([
      { ...note, open: true },
      { ...note, question: "q2", open: true, passed: "Whether to ship it today.", away: true },
      { ...note, question: "q3", answer: { by: "viby", text: "The search panel." } },
    ]);
    // The desk's own conversation is left as it was.
    expect(turns[0].note?.crew?.draft).toBe("Private edit");
  });

  it("still sends a question that is open from before the end of the conversation", () => {
    const later = Array.from({ length: PHONE_TURNS }, (_, index): OrchestratorTurn => ({ id: `t${index}`, at: "", from: "you", text: `${index}` }));
    const turns = [asked("q1", { pending: false }), asked("q2"), asked("q3", { pending: false }), ...later];
    const phone = buildPhoneOrchestrator({ view: { engineId: "claude", engineReady: true, mode: "plan", thinking: false, turns }, engines, workspaces, live: [], hear: false });
    expect(phone.turns.map((turn) => turn.id)).toEqual(["card-q2", ...later.map((turn) => turn.id)]);
    expect(phone.earlier).toBe(2);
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

  it("sends an answer to a CLI with the question it is for, so the phone's card can show both before Go", () => {
    const answer = (id: string, target: string) => step({ id, kind: "talk", action: "answer", engineId: "", workspaceId: "", branch: "", target, asked: "Claude Code · shop", prompt: "Postgres." });
    const turns: OrchestratorTurn[] = [{ id: "t1", at: "", from: "vibeforge", text: "I'll tell it.", plan: "waiting", steps: [answer("s1", "m1a2b3c"), answer("s2", "m4d5e6f")] }];
    const messages = [{ id: "m1a2b3c", kind: "question" as const, from: "pty-2", to: "viby", age: 0, waits: "sent, no answer yet", text: "Which database?" }];
    const phone = buildPhoneOrchestrator({ view: { engineId: "claude", engineReady: true, mode: "plan", thinking: false, turns, messages }, engines, workspaces, live: [], hear: false });
    const [open, closed] = phone.turns[0].steps!;
    expect(open).toMatchObject({ question: "Which database?", prompt: "Postgres.", issue: null });
    expect(closed).toMatchObject({ prompt: "Postgres.", issue: "message" });
    expect(closed).not.toHaveProperty("question");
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
    const waits: DoingView = { doing: "waiting", since: 0, background: 0, waitsFor: [{ id: "m1", name: "Viby", at: VIBY, since: 5000, began: "Which port?" }], waitedOnBy: [], ring: [] };
    const phone = buildPhoneOrchestrator({
      view,
      engines,
      workspaces,
      live: [
        live({ ptyId: "pty-1", kind: "shell", title: "shop", cwd: "/work/shop", workspaceId: "shop", program: "Codex", programEngineId: "codex", working: false, doing: waits, startedAt: "2026-11-07T09:00:00.000Z" }),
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
      { ptyId: "pty-1", runId: null, name: "Codex", workspace: "shop", label: "Codex · shop", state: "working", doing: { kind: "waitsFor", name: "Viby", since: 5000 }, orchestrated: false, stop: "interrupt" },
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

  it("passes on the reply to a CLI's question as one line, and closes one without a reply", async () => {
    const calls: unknown[][] = [];
    const orchestrator = desk({ answer: async (...args) => void calls.push(["answer", ...args]), dismiss: async (...args) => void calls.push(["dismiss", ...args]) });
    const { http, post } = await server(orchestrator);
    try {
      // The desk takes neither new lines nor the hidden character inside this emoji.
      expect((await post("/api/orchestrator/answer", { questionId: "q1", text: " The search panel.\n\nThen the filters \u{1f469}\u200d\u{1f4bb} " })).status).toBe(200);
      expect((await post("/api/orchestrator/answer", { questionId: "q1", text: "x".repeat(1200) })).status).toBe(200);
      expect((await post("/api/orchestrator/dismiss", { questionId: "q2" })).status).toBe(200);
      for (const body of [{ text: "Yes" }, { questionId: 1, text: "Yes" }, { questionId: "q1" }, { questionId: "q1", text: " \n\u200b" }]) expect((await post("/api/orchestrator/answer", body)).status).toBe(400);
      expect((await post("/api/orchestrator/answer", { questionId: "q1", text: "x".repeat(1201) })).status).toBe(413);
      expect((await post("/api/orchestrator/dismiss", {})).status).toBe(400);
      expect(calls).toEqual([
        ["answer", "q1", "The search panel. Then the filters \u{1f469}\u{1f4bb}"],
        ["answer", "q1", "x".repeat(1200)],
        ["dismiss", "q2"],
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
      expect(HEAR_MAX).toBe(15 * 60 * 32_000);
      // The page checks its cap five times a second, so a recording can run a moment over it; it is cut to the cap, not lost.
      const over = Buffer.alloc(HEAR_MAX + 4436, 3);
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

  /** The page's own uploadOnceMore, run here without a browser. */
  function phoneUpload() {
    const page = fs.readFileSync(path.join(import.meta.dirname, "../../companion/js/mic.js"), "utf8");
    const source = page.match(/^export async function uploadOnceMore\([\s\S]*?^}$/m)?.[0]?.replace(/^export /, "");
    expect(source).toBeTruthy();
    return new Function(`${source}\nreturn uploadOnceMore;`)() as (send: () => Promise<string>, signal: AbortSignal, wanted: () => boolean, pauseMs?: number) => Promise<string>;
  }

  it("sends a dictation from the phone once more when its upload dropped, but not after Cancel (M-4)", async () => {
    const uploadOnceMore = phoneUpload();
    let tries = 0;
    const flaky = async () => {
      tries += 1;
      if (tries === 1) throw new TypeError("Failed to fetch");
      return "heard";
    };
    expect(await uploadOnceMore(flaky, new AbortController().signal, () => true, 1)).toBe("heard");
    expect(tries).toBe(2);
    // Twice dropped: the second failure is the one reported.
    tries = 0;
    const down = async () => {
      tries += 1;
      throw new TypeError(`Failed to fetch ${tries}`);
    };
    await expect(uploadOnceMore(down, new AbortController().signal, () => true, 1)).rejects.toThrow("Failed to fetch 2");
    // Cancelled, timed out, or another dictation started: no second try.
    const cancelled = new AbortController();
    cancelled.abort();
    tries = 0;
    await expect(uploadOnceMore(down, cancelled.signal, () => true, 1)).rejects.toThrow("Failed to fetch 1");
    tries = 0;
    await expect(uploadOnceMore(down, new AbortController().signal, () => false, 1)).rejects.toThrow("Failed to fetch 1");
  });

  /** The page's own Downsampler and toPcm, with the constants they use, run here without a browser. */
  function phonePcm() {
    const page = fs.readFileSync(path.join(import.meta.dirname, "../../companion/js/mic.js"), "utf8");
    const constants = page.match(/^const (MIC_MAX_SECONDS|HEAR_RATE) = .*$/gm) ?? [];
    const downsampler = page.match(/^(?:export )?class Downsampler \{[\s\S]*?^}$/m)?.[0]?.replace(/^export /, "");
    const toPcm = page.match(/^(?:export )?function toPcm\([\s\S]*?^}$/m)?.[0]?.replace(/^export /, "");
    expect(constants).toHaveLength(2);
    expect(downsampler).toBeTruthy();
    expect(toPcm).toBeTruthy();
    type Downsampler = { push(samples: Float32Array): void; finish(): Int16Array };
    return new Function(`${constants.join("\n")}\n${downsampler}\n${toPcm}\nreturn { Downsampler, toPcm };`)() as {
      Downsampler: new (rate: number) => Downsampler;
      toPcm: (chunks: Float32Array[], length: number, rate: number) => Int16Array;
    };
  }

  /** What the page did before 3.43, in one go over the whole recording: the reference the streaming version must match. */
  function wholePcm(chunks: Float32Array[], length: number, rate: number, cap: number): Int16Array {
    const all = new Float32Array(length);
    let at = 0;
    for (const chunk of chunks) {
      all.set(chunk.subarray(0, Math.min(chunk.length, length - at)), at);
      at += chunk.length;
    }
    const ratio = rate / 16_000;
    const out = new Int16Array(Math.min(Math.floor(length / ratio), cap));
    for (let i = 0; i < out.length; i += 1) {
      const start = Math.floor(i * ratio);
      const end = Math.min(length, Math.max(start + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = start; j < end; j += 1) sum += all[j];
      const value = Math.max(-1, Math.min(1, sum / (end - start)));
      out[i] = value < 0 ? value * 0x8000 : value * 0x7fff;
    }
    return out;
  }

  it("sends the computer no more than fifteen minutes of the phone's speech", () => {
    const { toPcm } = phonePcm();
    // 48 kHz, stopped by the page's timer a moment after fifteen minutes.
    const length = (15 * 60 * 16_000 + 2218) * 3;
    const chunks: Float32Array[] = [];
    for (let at = 0; at < length; at += 4096) chunks.push(new Float32Array(Math.min(4096, length - at)).fill(0.25));
    const pcm = toPcm(chunks, length, 48_000);
    expect(pcm.byteLength).toBe(HEAR_MAX);
    expect(pcm[pcm.length - 1]).toBe(Math.trunc(0.25 * 0x7fff));
    expect(toPcm([new Float32Array(48_000).fill(0.25)], 48_000, 48_000).length).toBe(16_000);
  });

  it("turns the phone's samples into 16 kHz as they arrive, exactly as it did all at once", () => {
    const { Downsampler, toPcm } = phonePcm();
    // Speech-like samples at the rates phones run at, in the worklet's batches of 1024 and in odd ones.
    for (const rate of [48_000, 44_100, 24_000, 16_000, 8_000]) {
      for (const batch of [1024, 997]) {
        const length = Math.round(rate * 2.37);
        const chunks: Float32Array[] = [];
        for (let at = 0; at < length; at += batch) {
          const chunk = new Float32Array(Math.min(batch, length - at));
          for (let i = 0; i < chunk.length; i += 1) chunk[i] = Math.sin((at + i) / 7) * 0.6 + Math.sin((at + i) / 41) * 0.3;
          chunks.push(chunk);
        }
        const expected = wholePcm(chunks, length, rate, 16_000 * 15 * 60);
        const live = new Downsampler(rate);
        for (const chunk of chunks) live.push(chunk);
        expect(Array.from(live.finish()), `${rate} Hz in batches of ${batch}`).toEqual(Array.from(expected));
        expect(Array.from(toPcm(chunks, length, rate))).toEqual(Array.from(expected));
      }
    }
  });

  it("holds only the 16 kHz recording while the phone listens, not the browser's samples", () => {
    const { Downsampler } = phonePcm();
    const live = new Downsampler(48_000) as unknown as { push(samples: Float32Array): void; pending: Float32Array };
    // A minute at 48 kHz in the worklet's batches: what waits to be turned into 16 kHz stays tiny.
    for (let at = 0; at < 48_000 * 60; at += 1024) {
      live.push(new Float32Array(1024).fill(0.1));
      expect(live.pending.length).toBeLessThan(1024 + 3);
    }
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** `vibeforge viby ask` in a CLI that Viby gave its job, with Claude Code planning. */
async function askingCli({ svc, host, configRoot, place }: ReturnType<typeof setup>) {
  const file = path.join(configRoot, "engines.json");
  const rows = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
  rows.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
  fs.writeFileSync(file, JSON.stringify(rows));
  svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, engine: "claude", mode: "go" } });
  const spawn = host.spawn;
  host.spawn = async (req) => {
    const result = await spawn(req);
    return { ...result, ptyToken: `secret-${result.ptyId}` };
  };
  const { ptyId } = await svc.startEngine({ workspaceId: svc.addWorkspace(place).workspaces[0].id, engineId: "argy" });
  svc.orchestrator.crew.connect(ptyId, "Look after the search panel");
  return (text: string) => svc.orchestrator.crew.receive(ptyId, "ask", text, 5000, new AbortController().signal);
}

describe("the phone working the desktop's Orchestrator", () => {
  it("answers a CLI's question, says why when the computer doesn't take the reply, and closes one", async () => {
    const ctx = setup();
    const ask = await askingCli(ctx);
    const phone = orchestratorFor({ service: ctx.svc, canHear: () => false, log: () => {} });
    const open = () => phone.view().turns.filter((turn) => turn.note?.open).map((turn) => turn.note?.question ?? "");
    const english = await server(phone);
    const german = await server(phone, undefined, "de");
    const press = async (page: typeof english, action: "answer" | "dismiss", questionId: string, text?: string) => {
      const reply = await page.post(`/api/orchestrator/${action}`, { questionId, text });
      return reply.ok ? "taken" : (await reply.json()).error;
    };
    try {
      const first = ask("Which view needs a test?");
      await until(() => open().length === 1);
      const [id] = open();
      // The words are what is wrong: the question stays open for others.
      expect(await press(english, "answer", id, "See ~/.ssh/id_ed25519")).toBe(en["phone.error.answerRefused"]);
      expect(await press(german, "answer", id, "password=hidden")).toBe(de["phone.error.answerRefused"]);
      expect(open()).toEqual([id]);
      expect(await press(english, "answer", id, "The search\npanel.")).toBe("taken");
      expect(await first).toEqual({ ok: true, id, by: "person", reply: "The search panel." });
      expect(phone.view().turns.at(-1)?.note?.answer).toEqual({ by: "person", text: "The search panel." });
      expect(open()).toEqual([]);

      const second = ask("Which port is free?");
      await until(() => open().length === 1);
      const [other] = open();
      expect(await press(english, "dismiss", other)).toBe("taken");
      expect(await second).toMatchObject({ ok: false });
      expect(open()).toEqual([]);

      // Answered or closed meanwhile, on the computer or by another phone.
      expect(await press(english, "answer", id, "Another one")).toBe(en["core.questionClosed"]);
      expect(await press(english, "dismiss", other)).toBe(en["core.questionClosed"]);
      expect(await press(german, "answer", other, "8080")).toBe(de["core.questionClosed"]);
    } finally {
      await english.http.close();
      await german.http.close();
    }
  });

  it("tells every open page which questions wait for the person, but not one that Viby is answering by itself", async () => {
    const ctx = setup();
    const ask = await askingCli(ctx);
    const { svc } = ctx;
    const answers: Array<(run: BrainRun) => void> = [];
    svc.orchestrator.runner = () => new Promise((resolve) => answers.push(resolve));
    const token = newCompanionToken();
    const port = await freePort();
    svc.saveSettings({ companion: { ...svc.getSettings().companion, enabled: true, port, token } });
    await syncCompanion({ service: svc, supervisor: {}, root: tempDir(), icon: null, log: () => undefined, plans: async () => null, hear: async () => ({ text: "", empty: "short", seconds: 0 }), canHear: () => false } as unknown as CompanionWire);
    const waiting = async () => (await (await fetch(`http://127.0.0.1:${port}/api/desk`, { headers: { Authorization: `Bearer ${token}` } })).json()).questions;
    const card = () => svc.orchestratorView().turns.at(-1)?.note?.crew;
    try {
      expect(await waiting()).toEqual([]);
      void ask("Should this go out today?");
      await until(() => Boolean(card()?.pending));
      const id = card()!.id;
      expect(await waiting()).toEqual([{ id, engine: "Argy", workspace: path.basename(ctx.place) }]);

      await svc.orchestrator.crew.respond(id, "auto");
      await until(() => answers.length === 1);
      expect(card()).toMatchObject({ pending: true, auto: true, drafting: true });
      expect(await waiting()).toEqual([]);

      // Viby leaves it to the person after all, and says what they have to decide.
      answers[0]({ code: 0, stdout: JSON.stringify({ structured_output: { say: "", steps: [{ kind: "talk", action: "person", prompt: "Whether it goes out today." }] } }), stderr: "", timedOut: false });
      await until(() => !card()?.drafting);
      expect(await waiting()).toEqual([{ id, engine: "Argy", workspace: path.basename(ctx.place) }]);
      expect(orchestratorFor({ service: svc, canHear: () => false, log: () => {} }).view().turns.at(-1)?.note).toMatchObject({ open: true, passed: "Whether it goes out today." });

      // Viby only drafts for the person now, who still has to answer.
      await svc.orchestrator.crew.respond(id, "draft");
      await until(() => answers.length === 2);
      expect(card()).toMatchObject({ pending: true, auto: true, drafting: true });
      expect(await waiting()).toEqual([{ id, engine: "Argy", workspace: path.basename(ctx.place) }]);
    } finally {
      await stopCompanion();
    }
  });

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
      expect(calls.splice(0)).toEqual([["ydotool", "key", "125:1", "57:1", "57:0", "125:0"], ["wtype", "-s", "10", "-d", "12", "--", "Notes"]]);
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
    expect(ctx.svc.getSettings().orchestrator).toEqual({ engine: "grok", mode: "go", model: "grok-4.7", projectsFolder: "", terse: true, commands: true, fullControl: false, web: { on: false, search: "planner", url: "", key: "" }, watch: { engine: "", model: "", effort: "", perHour: 10 }, proactiveVoice: freshDefaultProactiveVoice() });
    phone.settings({ engine: "claude" });
    expect(ctx.svc.getSettings().orchestrator).toEqual({ engine: "claude", mode: "go", model: "", projectsFolder: "", terse: true, commands: true, fullControl: false, web: { on: false, search: "planner", url: "", key: "" }, watch: { engine: "", model: "", effort: "", perHour: 10 }, proactiveVoice: freshDefaultProactiveVoice() });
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

describe("Viby on watch, for the phone", () => {
  /** A watch on which a prompt, a question and a word of Viby's own wait for the person, and a CLI has closed. */
  async function waiting(): Promise<{ w: World; cli: Opened }> {
    const w = fakeClis();
    const [cli, asks, gone] = [await open(w, "claude"), await open(w, "codex"), await open(w, "agy")];
    planner(w, () => ({ steps: [{ kind: "talk", action: "person", target: "", prompt: "Which of the two layouts?" }] }));
    watch(w, [cli, asks, gone], { until: w.clock.now().getTime() + 60 * MINUTE });
    await hours(w, MINUTE);
    await blocked(w, cli);
    void w.ctx.svc.orchestrator.crew.receive(asks.pty, "ask", "Which port is free?", 5000, new AbortController().signal);
    await w.quit(gone.pty);
    await hours(w, MINUTE);
    return { w, cli };
  }

  it("is on Viby's page in the phone's language, with what waits, and ends from there with its report", async () => {
    const { w } = await waiting();
    const { http, base, token, post } = await server(orchestratorFor({ service: w.ctx.svc, canHear: () => false, log: () => {} }), undefined, "de");
    const page = async () => (await fetch(`${base}/api/orchestrator`, { headers: { Authorization: `Bearer ${token}` } })).json();
    const says = (key: "prompt" | "question", name: string, detail: string) => de[`watch.needs.${key}`].replace("{name}", `${name} · ${w.workspace.name}`).replace("{detail}", detail);
    try {
      const { id, until } = onWatch(w)!;
      expect((await page()).watch).toEqual({
        id,
        until,
        clis: 2,
        needs: [says("prompt", "Claude Code", "Bash command · Run touch notes.txt · touch notes.txt · Do you want to proceed?"), "Which of the two layouts?", says("question", "Codex", "Which port is free?")],
      });
      // Another watch than the one on show stays on.
      const refused = await post("/api/orchestrator/stopWatch", { watchId: "w0" });
      expect([refused.status, (await refused.json()).error]).toEqual([400, de["core.watchOff"]]);
      expect(onWatch(w)).toBeDefined();
      expect((await post("/api/orchestrator/stopWatch", { watchId: id })).status).toBe(200);
      expect(onWatch(w)).toBeUndefined();
      const over = await page();
      expect(over).not.toHaveProperty("watch");
      expect(over.turns.at(-1)).toMatchObject({ from: "vibeforge", watchId: id });
    } finally {
      await http.close();
    }
  });

  it("tells every open page what waits, once each: a prompt and a question are there already", async () => {
    const { w } = await waiting();
    const { svc } = w.ctx;
    const token = newCompanionToken();
    const port = await freePort();
    svc.saveSettings({ companion: { ...svc.getSettings().companion, enabled: true, port, token } });
    await syncCompanion({ service: svc, supervisor: {}, root: tempDir(), icon: null, log: () => undefined, plans: async () => null, hear: async () => ({ text: "", empty: "short", seconds: 0 }), canHear: () => false } as unknown as CompanionWire);
    const desk = async () => (await fetch(`http://127.0.0.1:${port}/api/desk`, { headers: { Authorization: `Bearer ${token}` } })).json();
    try {
      const { questions, needs } = await desk();
      expect(questions).toHaveLength(1);
      expect(needs).toEqual([{ at: onWatch(w)!.needs[1].at, name: "" }]);
      svc.orchestrator.watch.stop();
      expect(await desk()).toMatchObject({ questions: [{ engine: "Codex" }], needs: [] });
    } finally {
      await stopCompanion();
    }
  });

  it("ends only for a paired phone that may act, and writes down that it did", async () => {
    const token = newCompanionToken();
    let [paused, readOnly] = [false, false];
    const stopped: string[] = [];
    const audit: Array<{ action: string; outcome: string }> = [];
    const http = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions(desk({ stopWatch: (id) => void stopped.push(id) })), paused: () => paused, readOnly: () => readOnly, onAudit: (event) => audit.push(event) });
    const stop = async (body: object, key = token) =>
      (await fetch(`http://127.0.0.1:${http.port}/api/orchestrator/stopWatch`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) })).status;
    try {
      expect(await stop({ watchId: "w1" }, newCompanionToken())).toBe(401);
      paused = true;
      expect(await stop({ watchId: "w1" })).toBe(423);
      [paused, readOnly] = [false, true];
      expect(await stop({ watchId: "w1" })).toBe(403);
      readOnly = false;
      for (const body of [{}, { watchId: 1 }, { watchId: " " }]) expect(await stop(body)).toBe(400);
      expect(stopped).toEqual([]);
      expect(await stop({ watchId: "w1" })).toBe(200);
      expect(stopped).toEqual(["w1"]);
      expect(audit.filter((event) => event.outcome === "ok").map((event) => event.action)).toEqual(["orchestrator.stopWatch"]);
    } finally {
      await http.close();
    }
  });
});
