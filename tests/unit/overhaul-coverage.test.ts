import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LogFile } from "../../src/core/log.js";
import type { OrchestratorStep, OrchestratorTurn } from "../../src/core/orchestrator.js";
import { folderBytes, readRunHeadAndTail } from "../../src/core/run-storage.js";
import { carryOutTaskStep, carryOutWorkbenchStep, type EntityStepDeps } from "../../src/core/service/orchestrator-entities.js";
import { TeamService } from "../../src/core/team-service.js";
import { createEarlySayState, extractEarlySayDelta } from "../../src/shared/orchestrator-repair.js";
import { SECURITY_ERRORS } from "../../src/shared/security.js";

vi.mock("electron", () => ({
  app: { getVersion: () => "4.12.0", getLocale: () => "en-US", relaunch: vi.fn(), quit: vi.fn() },
  clipboard: { writeText: vi.fn(), readText: () => "clip", read: async () => [] },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  ipcMain: { handle: vi.fn() },
  shell: { openExternal: vi.fn(async () => undefined), openPath: vi.fn(async () => ""), showItemInFolder: vi.fn() },
  net: {
    fetch: vi.fn(async () => {
      throw new Error("offline");
    }),
  },
  session: { fromPartition: () => ({ clearStorageData: async () => undefined, clearCache: async () => undefined, clearAuthCache: async () => undefined }) },
  nativeImage: { createFromPath: () => ({ isEmpty: () => false }), createFromBitmap: () => ({ isEmpty: () => false }) },
  Menu: { buildFromTemplate: (t: unknown) => t },
  Tray: class {
    on() {}
    destroy() {}
    setImage() {}
    setToolTip() {}
    setContextMenu() {}
  },
  Notification: class {
    static isSupported = () => false;
    show() {}
  },
  WebContentsView: class {},
}));

const { MainContext } = await import("../../electron/main-context.js");
const { createIpcDispatcher } = await import("../../electron/ipc.js");

let tmpDir = "";

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-cov-overhaul-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeService(sub = "") {
  const base = sub ? path.join(tmpDir, sub) : tmpDir;
  const configRoot = path.join(base, "config");
  const dataRoot = path.join(base, "data");
  const home = path.join(base, "home");
  fs.mkdirSync(configRoot, { recursive: true });
  fs.mkdirSync(dataRoot, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  let nextPty = 1;
  const now = new Date("2026-12-29T12:00:00.000Z");
  const killed: string[] = [];
  const svc = new TeamService({
    configRoot,
    dataRoot,
    home,
    appStartedAt: now,
    now: () => now,
    host: {
      spawn: async () => ({ ptyId: `pty-${nextPty++}`, pid: 1000 + nextPty, ptyToken: `tok-${nextPty}` }),
      send: async () => undefined,
      write: async () => undefined,
      kill: async (id) => {
        killed.push(id);
      },
      record: async () => undefined,
      resolveBin: (bin) => (bin === "claude" || bin === "codex" || bin === "grok" ? `/usr/bin/${bin}` : null),
      notify: () => undefined,
      snapshotGit: async () => "",
      gitHead: async () => null,
    },
  });
  return { svc, configRoot, dataRoot, home, killed };
}

function makeStep(overrides: Partial<OrchestratorStep>): OrchestratorStep {
  return {
    id: "step-1",
    kind: "workspace",
    workspaceId: "",
    engineId: "",
    branch: "",
    target: "",
    prompt: "",
    state: "planned",
    ...overrides,
  } as OrchestratorStep;
}

function makeTurn(id: string): OrchestratorTurn {
  return {
    id,
    from: "vibeforge",
    text: "",
    at: new Date().toISOString(),
    steps: [],
  };
}

describe("overhaul coverage: run-storage, streaming early-say, playbooks, tasks, orchestrator and ipc", () => {
  it("covers readRunHeadAndTail (small, large, missing) and folderBytes", () => {
    const dir = path.join(tmpDir, "run-1");
    fs.mkdirSync(path.join(dir, "nested"), { recursive: true });
    fs.writeFileSync(path.join(dir, "small.txt"), "hello world");
    fs.writeFileSync(path.join(dir, "big.txt"), `${"A".repeat(400)}${"B".repeat(400)}${"C".repeat(400)}`);
    fs.writeFileSync(path.join(dir, "nested", "extra.bin"), "12345");

    expect(readRunHeadAndTail(dir, "small.txt", 100)).toBe("hello world");
    const big = readRunHeadAndTail(dir, "big.txt", 100);
    expect(big.startsWith("A".repeat(100))).toBe(true);
    expect(big.endsWith("C".repeat(100))).toBe(true);
    expect(big).toContain("…");
    expect(readRunHeadAndTail(dir, "missing.txt", 100)).toBe("");
    expect(folderBytes(dir)).toBeGreaterThan(1200);
    expect(folderBytes(path.join(tmpDir, "nope"))).toBe(0);
  });

  it("covers extractEarlySayDelta across Claude, Codex, Grok and generic NDJSON events", () => {
    // 1. Claude stream_event partial_json + content_block_delta text
    const s1 = createEarlySayState();
    expect(extractEarlySayDelta(s1, '{"type":"stream_event","event":{"delta":{"partial_json":"{\\"say\\":\\"Checking "}}}\n')).toBeNull();
    expect(extractEarlySayDelta(s1, '{"type":"content_block_delta","delta":{"partial_json":"now.\\",\\"steps\\":[]}"}}\n')).toBe("Checking now.");
    expect(extractEarlySayDelta(s1, '{"type":"stream_event","event":{"delta":{"text":"ignored"}}}\n')).toBe("Checking now.");

    // 2. Claude result.structured_output.say
    const s2 = createEarlySayState();
    expect(extractEarlySayDelta(s2, '{"type":"result","structured_output":{"say":"All done."}}\n')).toBe("All done.");

    // 3. Codex thread.started / item.updated / item.completed
    const s3 = createEarlySayState();
    expect(extractEarlySayDelta(s3, '{"type":"thread.started"}\n{"type":"item.started"}\n')).toBeNull();
    expect(extractEarlySayDelta(s3, '{"type":"item.updated","delta":"{\\"say\\":\\"Running "}\n')).toBeNull();
    expect(extractEarlySayDelta(s3, '{"type":"item.completed","item":{"text":"{\\"say\\":\\"Codex finished.\\",\\"steps\\":[]}"}}\n')).toBe("Codex finished.");

    // 4. Grok / Claude assistant message string and text block array
    const s4 = createEarlySayState();
    expect(extractEarlySayDelta(s4, '{"type":"system"}\n{"type":"assistant","content":"{\\"say\\":\\"Grok says hi.\\",\\"steps\\":[]}"}\n')).toBe("Grok says hi.");

    const s5 = createEarlySayState();
    expect(
      extractEarlySayDelta(
        s5,
        '{"type":"assistant","message":{"content":[{"type":"text","text":"{\\"say\\":\\"Array block.\\",\\"steps\\":[]}"}]}}\n',
      ),
    ).toBe("Array block.");

    // 5. Generic delta + malformed JSON line resilience
    const s6 = createEarlySayState();
    expect(extractEarlySayDelta(s6, '{"type":"system"}\nnot-json\n{"delta":"{\\"say\\":\\"Streamed.\\",\\"steps\\":[]}"}\n')).toBe("Streamed.");
  });

  it("covers WorkspaceDesk.playbook, runService guards, and orchestrator start-service / stop-service steps", async () => {
    const { svc, home } = makeService();
    const repo = path.join(home, "proj");
    fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "proj", scripts: { dev: "vite --port 5173" } }));
    const ws = svc.addWorkspace(repo).workspaces[0];

    const list = svc.workspacePlaybook(ws.id);
    expect(list.some((s) => /dev/i.test(s.name))).toBe(true);

    // Validation errors on runService
    await expect(svc.runWorkspaceService(ws.id, { name: "", command: "" })).rejects.toThrow(/required/i);
    await expect(svc.runWorkspaceService(ws.id, { name: "bad", command: "echo hi", cwd: "../../outside" })).rejects.toThrow(/stay inside/i);
    await expect(svc.runWorkspaceService(ws.id, { name: "missing", command: "echo hi", cwd: "no-such-dir" })).rejects.toThrow(/does not exist/i);
    await expect(svc.runWorkspaceService(ws.id, { name: "secret", command: "cat ~/.ssh/id_rsa" })).rejects.toThrow(/Protected Paths/i);

    svc.saveSettings({ security: { strictOffline: true } });
    await expect(svc.runWorkspaceService(ws.id, { name: "net", command: "curl https://example.com" })).rejects.toThrow(/Strict Offline/i);
    svc.saveSettings({ security: { strictOffline: false } });

    // Happy path with cwd and url
    const started = await svc.runWorkspaceService(ws.id, {
      id: "dev",
      name: "dev",
      command: "npm run dev",
      cwd: "sub",
      url: "http://127.0.0.1:5173",
    });
    expect(started.ptyId).toBeTruthy();

    // Orchestrator workbench start-service & stop-service steps + startCommand
    const emptySvc = makeService("empty").svc;
    const emptyEntityDeps = (emptySvc.orchestrator as unknown as { entityDeps: () => EntityStepDeps }).entityDeps();
    await expect(
      carryOutWorkbenchStep(emptyEntityDeps, makeStep({ kind: "workbench", action: "start-service", target: "dev" })),
    ).rejects.toThrow(/Choose a workspace/i);

    const entityDeps = (svc.orchestrator as unknown as { entityDeps: () => EntityStepDeps }).entityDeps();
    await expect(
      carryOutWorkbenchStep(entityDeps, makeStep({ kind: "workbench", action: "start-service", workspaceId: ws.id, target: "nonexistent" })),
    ).rejects.toThrow(/No workspace service matched/i);
    const startStep = makeStep({ kind: "workbench", action: "start-service", workspaceId: ws.id, target: "dev" });
    await carryOutWorkbenchStep(entityDeps, startStep);
    expect(startStep.result).toContain("dev");

    await expect(
      carryOutWorkbenchStep(entityDeps, makeStep({ kind: "workbench", action: "stop-service", workspaceId: ws.id, target: "nonexistent" })),
    ).rejects.toThrow(/No running service matched/i);
    const stopStep = makeStep({ kind: "workbench", action: "stop-service", workspaceId: ws.id, target: "dev" });
    await carryOutWorkbenchStep(entityDeps, stopStep);
    expect(stopStep.result).toContain("Stopped");

    await expect(svc.startCommand({ command: "echo ok", title: "Cmd", cwd: path.join(home, "no-such") })).rejects.toThrow(/does not exist/i);
    const cmdRun = await svc.startCommand({ command: "echo ok", title: "Updater", cwd: repo });
    expect(cmdRun.ptyId).toBeTruthy();
  });

  it("covers TaskDesk queueOnDeps, toggleChecklistItem, clearDoneTasks and orchestrator task queue steps", async () => {
    const { svc, home } = makeService();
    const repo = path.join(home, "tasks-repo");
    fs.mkdirSync(repo, { recursive: true });
    const ws = svc.addWorkspace(repo).workspaces[0];
    const ag = svc.saveAgent({ name: "Builder", brief: "Builds.", engine: "claude", places: [repo] });

    const up = svc.saveTask({ title: "Step 1", body: "First", workspaceId: ws.id, agentId: ag.id });
    const down = svc.saveTask({
      title: "Step 2",
      body: "Second",
      workspaceId: ws.id,
      agentId: ag.id,
      blockedBy: [up.id],
      checklist: [{ id: "c1", text: "Tests pass", done: false }],
    });
    const standalone = svc.saveTask({ title: "Solo", body: "No deps", workspaceId: ws.id, agentId: ag.id });

    await expect(svc.setTaskQueuedOnDeps("missing-id", true)).rejects.toThrow(/no longer exists/i);
    await expect(svc.setTaskQueuedOnDeps(standalone.id, true)).rejects.toThrow(/at least one dependency/i);
    expect(() => svc.toggleTaskChecklistItem("missing-id", "c1", true)).toThrow(/no longer exists/i);
    expect(() => svc.toggleTaskChecklistItem(down.id, "nope", true)).toThrow(/checklist item no longer exists/i);
    await expect(svc.clearDoneTasks()).rejects.toThrow(/no completed tasks/i);

    // Arm & disarm queueOnDeps via orchestrator task step
    const entityDeps = (svc.orchestrator as unknown as { entityDeps: () => EntityStepDeps }).entityDeps();
    const turn = makeTurn("t2");
    const fmt = (_res: unknown, label: string) => label;
    const qStep = makeStep({ kind: "task", action: "queue-on-deps", target: down.id });
    await carryOutTaskStep(entityDeps, turn, qStep, fmt);
    expect(qStep.result).toContain("Queued");

    const cqStep = makeStep({ kind: "task", action: "cancel-queue", target: down.id });
    await carryOutTaskStep(entityDeps, turn, cqStep, fmt);
    expect(cqStep.result).toContain("Cancelled");

    const toggled = svc.toggleTaskChecklistItem(down.id, "c1", true);
    expect(toggled.checklist?.[0].done).toBe(true);

    // Clear done + undo
    svc.setTaskStatus(up.id, "done");
    const cleared = await svc.clearDoneTasks();
    expect(cleared.undo).toBeTruthy();
    svc.undoDelete(cleared.undo);
    expect(svc.listTasks().some((item) => item.id === up.id)).toBe(true);
  });

  it("covers crewPlannerUnavailableReason branches across Local AI, Strict Offline, Codex and unsupported engines", () => {
    const { svc, configRoot, home } = makeService();
    const orch = svc.orchestrator as unknown as { crewPlannerUnavailableReason: (id?: string) => string };

    expect(orch.crewPlannerUnavailableReason("")).toContain("No Viby planner");
    expect(orch.crewPlannerUnavailableReason("local")).toContain("Local AI is not configured");

    svc.saveSettings({
      local: { enabled: true, active: true, url: "http://100.64.0.10:11434", model: "qwen", harness: "opencode", viby: "local" },
      security: { strictOffline: true },
    });
    expect(orch.crewPlannerUnavailableReason("local")).toContain("Strict Offline");
    expect(orch.crewPlannerUnavailableReason("claude")).toContain("Strict Offline");
    svc.saveSettings({ security: { strictOffline: false } });

    expect(orch.crewPlannerUnavailableReason("nonexistent-engine")).toContain("isn't available");
    expect(orch.crewPlannerUnavailableReason("grok")).toContain("sealed Auto-reply");

    const prevCodex = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    fs.writeFileSync(path.join(home, "AGENTS.md"), "Private");
    try {
      expect(orch.crewPlannerUnavailableReason("codex")).toContain("AGENTS.md");
    } finally {
      if (prevCodex === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodex;
    }

    // Exercise OrchestratorDesk's fallback ramblesDeps() (list, remove + undo, sendToViby, clear + undo)
    const orchRaw = svc.orchestrator as unknown as {
      ramblesAdapter: unknown;
      ramblesDeps: () => {
        list: () => Array<{ id: string }>;
        remove: (id: string) => { undo: string };
        clear: () => { undo: string };
        sendToViby: (id: string) => { text: string; deleted: { undo: string } };
      };
    };
    const savedAdapter = orchRaw.ramblesAdapter;
    orchRaw.ramblesAdapter = null;
    try {
      const inboxDir = path.join(configRoot, "rambles");
      fs.mkdirSync(inboxDir, { recursive: true });
      fs.writeFileSync(
        path.join(inboxDir, "inbox.json"),
        JSON.stringify({
          version: 1,
          items: [
            { id: "r1", title: "First", targetKind: "existing", targetName: "app", prompt: "Do A" },
            { id: "r2", title: "Second", targetKind: "general", targetName: "", prompt: "Do B" },
          ],
          processedSources: [],
        }),
      );
      const fallback = orchRaw.ramblesDeps();
      expect(fallback.list()).toHaveLength(2);
      expect(() => fallback.remove("missing")).toThrow(/gone/i);
      const del1 = fallback.remove("r1");
      expect(fallback.list()).toHaveLength(1);
      svc.undoDelete(del1.undo);
      expect(fallback.list()).toHaveLength(2);

      const sent = fallback.sendToViby("r1");
      expect(sent.text).toContain("Do A");
      expect(fallback.list()).toHaveLength(1);

      const clearedAll = fallback.clear();
      expect(fallback.list()).toHaveLength(0);
      svc.undoDelete(clearedAll.undo);
      expect(fallback.list()).toHaveLength(1);
    } finally {
      orchRaw.ramblesAdapter = savedAdapter;
    }
  });

  it("covers electron/ipc.ts dispatcher methods (app, workspaces playbook/service, tasks, skills, files, dock)", async () => {
    const { svc, configRoot, dataRoot, home } = makeService();
    const repo = path.join(home, "ipc-proj");
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "ipc-proj", scripts: { dev: "vite" } }));
    const ws = svc.addWorkspace(repo).workspaces[0];
    const log = new LogFile(path.join(dataRoot, "logs", "ipc.log"));
    log.info("ipc test boot");

    const ctx = new MainContext({
      roots: { configRoot, dataRoot },
      log,
      supervisor: { running: true, runtime: "electron-node", snapshot: async () => ({ ansi: "", plain: "" }) } as never,
      words: { language: "en", say: (k: string) => k, count: (_b: string, n: number) => String(n), coreText: (s: string) => s } as never,
      appRoot: tmpDir,
      install: "checkout",
      palette: { name: "forge", background: "#111111" } as never,
    });
    ctx.service = svc;

    const dockStub = {
      setViewport: vi.fn(),
      find: vi.fn(),
      findStop: vi.fn(),
      clearLogs: vi.fn(),
      command: vi.fn(),
      show: vi.fn(),
      hide: vi.fn(),
      release: vi.fn(),
      capture: vi.fn(async () => null),
    };

    const dispatch = createIpcDispatcher(ctx, {
      host: { error: null } as never,
      dock: dockStub as never,
      browser: {} as never,
      voice: { status: () => ({ ready: false }), startDownload: vi.fn() } as never,
      call: { get: () => ({}) } as never,
      tray: { autostart: false, setAutostart: vi.fn(), sync: vi.fn(), attention: vi.fn(), checkHost: async () => true } as never,
      sync: { engineInfo: () => ({ installed: false }) } as never,
      stats: { usageSummary: async () => ({ sources: [] }), planSummary: async () => null, activityFor: () => null } as never,
      updater: { get: () => ({ state: "idle" }), check: async () => ({ state: "idle" }) } as never,
      security: {
        isLocked: () => false,
        status: () => ({ locked: false }),
        noteActivity: vi.fn(),
        hasStepUp: () => true,
        requireStepUp: vi.fn(),
        addRemoteScreenCloser: vi.fn(),
        enforceStepUp: vi.fn(),
      } as never,
      remote: {} as never,
      fileWatch: { watch: vi.fn(() => true), unwatch: vi.fn(), unwatchAll: vi.fn() } as never,
      notify: vi.fn(),
      focusWindow: vi.fn(),
      syncCompanion: vi.fn(),
      syncControl: vi.fn(),
      refreshPalette: vi.fn(),
      stopCompanion: vi.fn(async () => undefined),
      companionStatus: vi.fn(async () => ({ on: false })),
    } as never);

    expect(((await dispatch("app.info")) as { version: string }).version).toBe("4.12.0");
    expect(await dispatch("app.notices")).toEqual([]);
    expect(await dispatch("app.palette")).toBeTruthy();
    expect(await dispatch("app.themes")).toBeTruthy();
    expect(await dispatch("app.pathExists", repo)).toBe(true);
    await dispatch("app.copyText", "hello");
    await dispatch("app.openExternal", "https://vibe-forge.net");
    await dispatch("app.showInFolder", repo);
    await dispatch("app.openPath", repo);
    await expect(dispatch("app.openPath", path.join(os.homedir(), ".ssh", "id_rsa"))).rejects.toThrow(SECURITY_ERRORS.protectedPath);
    expect(String(await dispatch("app.logTail", 50))).toContain("ipc test boot");
    expect(await dispatch("app.autostart")).toBe(false);
    expect(await dispatch("app.setAutostart", false)).toBe(false);
    await dispatch("app.attention", { waiting: 0, unread: 0 });
    expect(await dispatch("app.clipboard")).toEqual({ text: "clip", image: false });
    expect(await dispatch("app.clipboardImage")).toBeNull();

    const pb = (await dispatch("workspaces.playbook", ws.id)) as Array<{ name: string }>;
    expect(pb.some((item) => /dev/i.test(item.name))).toBe(true);
    const svcRun = (await dispatch("workspaces.runService", ws.id, { name: "dev", command: "npm run dev" })) as { ptyId: string };
    expect(svcRun.ptyId).toBeTruthy();

    expect(Array.isArray(await dispatch("skills.discoverExternal"))).toBe(true);
    expect(Array.isArray(await dispatch("files.search", repo, "package", 10))).toBe(true);
    await dispatch("files.watch", repo);
    await dispatch("files.watch", null);

    await dispatch("dock.viewport", "tablet");
    expect(dockStub.setViewport).toHaveBeenCalledWith("tablet");
    await dispatch("dock.find", "err", { forward: true });
    expect(dockStub.find).toHaveBeenCalledWith("err", { forward: true });
    await dispatch("dock.findStop");
    expect(dockStub.findStop).toHaveBeenCalled();
    await dispatch("dock.command", "clear-logs");
    expect(dockStub.command).toHaveBeenCalledWith("clear-logs");
  });
});
