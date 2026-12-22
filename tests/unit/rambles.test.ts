import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stopCompanion, syncCompanion } from "../../electron/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import { buildPhoneOrchestrator } from "../../src/core/companion-orchestrator.js";
import { orchestratorRules, type OrchestratorView } from "../../src/core/orchestrator.js";
import { parseRambleDistillOutput, rambleDistillArgs, rambleDistillRules, rambleDistillUserText, resolveRambleItems } from "../../src/core/rambles.js";
import { TeamService, type DeskHost } from "../../src/core/team-service.js";
import type { EngineRow } from "../../src/core/types.js";
import { companyForEngine, formatRambleForViby, isRambleTargetKind, isSafeRambleId, RAMBLE_NEW_HINT } from "../../src/shared/rambles.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function mkTmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await stopCompanion();
  while (servers.length) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function row(id: string, bin: string, label = id, args: string[] = []): EngineRow {
  return { id, label, bin, args, promptArgs: ["{prompt}"], continueArgs: ["--continue"] };
}

function makeService(resolveBin: (bin: string) => string | null = (bin) => (bin === "claude" ? "/usr/bin/claude" : null)) {
  const configRoot = mkTmp("vf-ramble-cfg-");
  const dataRoot = mkTmp("vf-ramble-data-");
  const host: DeskHost = {
    spawn: async () => ({ ptyId: "pty", pid: 1 }),
    send: async () => undefined,
    kill: async () => undefined,
    record: async () => undefined,
    resolveBin,
    notify: () => undefined,
    snapshotGit: async () => "",
    gitHead: async () => null,
  };
  return {
    configRoot,
    dataRoot,
    service: new TeamService({ configRoot, dataRoot, appStartedAt: new Date("2026-12-21T00:00:00Z"), now: () => new Date("2026-12-21T01:00:00Z"), host }),
  };
}

function httpRequest(port: number, method: string, route: string, headers: Record<string, string> = {}, body?: string | Buffer) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

describe("shared RambleVibes contracts", () => {
  it("labels provider companies for known, local, and custom CLIs", () => {
    expect(companyForEngine({ id: "local", bin: "" })).toBe("Local AI");
    expect(companyForEngine({ id: "claude", bin: "claude" })).toBe("Anthropic");
    expect(companyForEngine({ id: "codex", bin: "codex" })).toBe("OpenAI");
    expect(companyForEngine({ id: "grok", bin: "grok" })).toBe("xAI");
    expect(companyForEngine({ id: "agy", bin: "agy" })).toBe("Google");
    expect(companyForEngine({ id: "custom-cli", bin: "mytool" })).toBe("CLI");
  });

  it("validates target kinds and safe ids", () => {
    expect(isRambleTargetKind("existing")).toBe(true);
    expect(isRambleTargetKind("new")).toBe(true);
    expect(isRambleTargetKind("general")).toBe(true);
    expect(isRambleTargetKind("other")).toBe(false);
    expect(isSafeRambleId("ramble_123456")).toBe(true);
    expect(isSafeRambleId("short")).toBe(false);
    expect(isSafeRambleId("../evil-id")).toBe(false);
  });

  it("formats existing, new-project, and general items for Viby", () => {
    expect(formatRambleForViby({ title: "Fix CSV", targetKind: "existing", targetName: "atlas-app", prompt: " Export rows. " })).toBe(
      'From RambleVibes for workspace "atlas-app" — Fix CSV\n\nExport rows.',
    );
    expect(formatRambleForViby({ title: "Start CRM", targetKind: "new", targetName: "road-notes", prompt: "Scaffold it." })).toBe(
      'From RambleVibes (create a new project workspace named "road-notes") — Start CRM\n\nScaffold it.',
    );
    expect(formatRambleForViby({ title: "Quick note", targetKind: "general", targetName: "", prompt: "Check logs." })).toBe(
      "From RambleVibes — Quick note\n\nCheck logs.",
    );
  });
});

describe("core RambleVibes prompt, CLI arg, parser, and resolver helpers", () => {
  it("builds tight distillation rules and places the scrubbed transcript last", () => {
    const rules = rambleDistillRules(
      [{ id: "w1", name: "atlas-app" }],
      [{ name: "Ada", engine: "claude" }],
    );
    expect(rules).toContain("- atlas-app");
    expect(rules).toContain("- Ada (claude)");
    expect(rambleDistillRules([])).toContain("- (none yet)");

    const userText = rambleDistillUserText({
      transcript: "Add token sk-1234567890abcdefghijklmnop1234567890 to invoice parser",
      workspaceHint: "atlas-app",
      note: "Road idea",
    });
    expect(userText).toContain('likely about workspace "atlas-app"');
    expect(userText).toContain("Short phone label: Road idea");
    expect(userText).not.toContain("sk-1234567890abcdefghijklmnop1234567890");
    expect(userText.indexOf("Raw ramble transcript:")).toBeGreaterThan(userText.indexOf("Short phone label:"));

    expect(rambleDistillUserText({ transcript: "New app", workspaceHint: RAMBLE_NEW_HINT })).toContain("NEW project/workspace idea");
  });

  it("builds read-only tools-off CLI arguments for Claude, Codex, Grok, and Antigravity", () => {
    const claude = rambleDistillArgs(row("claude", "claude", "Claude Code"), { text: "hello", rules: "be strict", model: "sonnet", effort: "high" });
    expect(claude).toEqual(expect.arrayContaining(["--no-session-persistence", "--tools", "", "--print", "--output-format", "json", "--effort", "high", "--model", "sonnet", "--", "hello"]));

    expect(rambleDistillArgs(row("codex", "codex", "Codex"), { text: "hello", rules: "be strict" })).toBeNull();
    const codex = rambleDistillArgs(row("codex", "codex", "Codex"), { text: "hello", rules: "be strict", model: "o3", effort: "medium", schemaFile: "/tmp/s.json" });
    expect(codex).toEqual(expect.arrayContaining(["exec", "--ephemeral", "--output-schema", "/tmp/s.json", 'sandbox_mode="read-only"', "-m", "o3", 'model_reasoning_effort="medium"']));

    const grok = rambleDistillArgs(row("grok", "grok", "Grok Build"), { text: "hello", rules: "be strict", model: "grok-4", effort: "high" });
    expect(grok).toEqual(expect.arrayContaining(["-p", "hello", "--rules", "be strict", "--max-turns", "1", "--no-subagents", "--disable-web-search", "-m", "grok-4"]));

    const agy = rambleDistillArgs(row("agy", "agy", "Antigravity"), { text: "hello", rules: "be strict", model: "gemini-2.5-pro", effort: "high" });
    expect(agy).toEqual(expect.arrayContaining(["-p", "be strict\n\nhello", "--output-format", "json", "--mode", "plan"]));

    expect(rambleDistillArgs(row("local", "", "Local AI"), { text: "hello", rules: "r" })).toBeNull();
    expect(rambleDistillArgs(row("kimi", "kimi", "Kimi"), { text: "hello", rules: "r" })).toBeNull();
  });

  it("parses structured JSON from Claude, Codex/Grok NDJSON, fenced markdown, and repaired text", () => {
    expect(parseRambleDistillOutput("")).toEqual({ items: null, error: "The CLI returned an empty response." });

    const claudeOut = JSON.stringify({
      type: "result",
      is_error: false,
      structured_output: { items: [{ title: "CSV", targetKind: "existing", workspace: "atlas", prompt: "Add CSV" }] },
    });
    expect(parseRambleDistillOutput(claudeOut).items).toEqual([{ title: "CSV", targetKind: "existing", workspace: "atlas", prompt: "Add CSV" }]);

    const errorOut = JSON.stringify({ type: "result", is_error: true, result: "Auth expired." });
    expect(parseRambleDistillOutput(errorOut)).toEqual({ items: null, error: "Auth expired." });

    const statusErr = JSON.stringify({ status: "ERROR", error: "Quota reached" });
    expect(parseRambleDistillOutput(statusErr)).toEqual({ items: null, error: "Quota reached" });

    const codexStream = [
      JSON.stringify({ type: "thread.started" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "agent_message",
          content: [{ type: "output_text", text: '```json\n{"items":[{"title":"","targetKind":"bogus","workspace":"atlas","prompt":"Fix bug\\nline 2"}]}\n```' }],
        },
      }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n");
    const parsedCodex = parseRambleDistillOutput(codexStream);
    expect(parsedCodex.items?.[0]).toMatchObject({ targetKind: "existing", workspace: "atlas", title: "Fix bug" });

    const codexText = JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: '{"items":[{"title":"A","targetKind":"general","workspace":"","prompt":"Do A"}]}' } });
    expect(parseRambleDistillOutput(codexText).items).toHaveLength(1);

    const streamFail = [
      JSON.stringify({ type: "turn.failed", error: { message: "Boom" } }),
    ].join("\n");
    expect(parseRambleDistillOutput(streamFail)).toEqual({ items: null, error: "Boom" });

    const streamErr = JSON.stringify({ type: "error", message: "Stream failed" });
    expect(parseRambleDistillOutput(streamErr)).toEqual({ items: null, error: "Stream failed" });

    const streamResult = JSON.stringify({ type: "result", is_error: false, structured_output: { items: [{ title: "T", targetKind: "new", workspace: "notes", prompt: "Build" }] } });
    expect(parseRambleDistillOutput(streamResult).items).toHaveLength(1);

    const rawNoisy = 'Sure! Here you go: {"items":[{"title":"Noisy","targetKind":"general","workspace":"","prompt":"Clean up."}]} done';
    expect(parseRambleDistillOutput(rawNoisy).items?.[0].title).toBe("Noisy");

    expect(parseRambleDistillOutput("not json at all")).toEqual({ items: null, error: "Could not read structured prompts from the CLI reply." });
  });

  it("resolves workspace matches, normalizes new/general targets, and scrubs secrets", () => {
    const workspaces = [{ id: "ws_1", name: "atlas-app" }];
    let n = 0;
    const items = resolveRambleItems({
      rawItems: [
        { title: "Exact match", targetKind: "existing", workspace: "atlas-app", prompt: "Add export sk-1234567890abcdefghijklmnop1234567890" },
        { title: "Missing ws becomes new", targetKind: "existing", workspace: "brand-new-api", prompt: "Scaffold it" },
        { title: "Existing becomes general", targetKind: "existing", workspace: "", prompt: "General idea" },
        { title: "New matching existing resolves existing", targetKind: "new", workspace: "atlas app", prompt: "Fuzzy hit" },
      ],
      sourceId: "src_123456",
      transcript: "raw sk-1234567890abcdefghijklmnop1234567890",
      workspaces,
      note: "car note",
      recordedAt: "2026-12-21T00:00:00Z",
      createdAt: "2026-12-21T01:00:00Z",
      durationSec: 42.6,
      distilledBy: { engineId: "claude", engineLabel: "Claude Code", model: "sonnet", effort: "high" },
      makeId: () => `rb_${++n}`,
    });

    expect(items[0]).toMatchObject({ id: "rb_1", targetKind: "existing", workspaceId: "ws_1", targetName: "atlas-app", durationSec: 43, note: "car note" });
    expect(items[0].prompt).not.toContain("sk-1234567890abcdefghijklmnop1234567890");
    expect(items[0].transcript).not.toContain("sk-1234567890abcdefghijklmnop1234567890");
    expect(items[1]).toMatchObject({ targetKind: "new", workspaceId: null, targetName: "brand-new-api" });
    expect(items[2]).toMatchObject({ targetKind: "general", workspaceId: null, targetName: "" });
    expect(items[3]).toMatchObject({ targetKind: "existing", workspaceId: "ws_1", targetName: "atlas-app" });

    // When the phone explicitly asked for a new project, keep targetKind: "new" even if a workspace name resembles it.
    const forcedNew = resolveRambleItems({
      rawItems: [
        { title: "Separate app", targetKind: "new", workspace: "atlas-app", prompt: "Build v2" },
        { title: "Unnamed new", targetKind: "new", workspace: "", prompt: "Build unnamed" },
      ],
      sourceId: "src_234567",
      transcript: "idea",
      workspaces,
      workspaceHint: RAMBLE_NEW_HINT,
      recordedAt: "2026-12-21T00:00:00Z",
      createdAt: "2026-12-21T01:00:00Z",
      distilledBy: { engineId: "claude", engineLabel: "Claude Code", model: "", effort: "" },
      makeId: () => `rb_${++n}`,
    });
    expect(forcedNew[0]).toMatchObject({ targetKind: "new", workspaceId: null, targetName: "atlas-app" });
    expect(forcedNew[1]).toMatchObject({ targetKind: "new", workspaceId: null, targetName: "New project" });

    // A general item with a workspace hint binds to that workspace.
    const hinted = resolveRambleItems({
      rawItems: [{ title: "Follow up", targetKind: "general", workspace: "", prompt: "Add test" }],
      sourceId: "src_345678",
      transcript: "idea",
      workspaces,
      workspaceHint: "atlas-app",
      recordedAt: "2026-12-21T00:00:00Z",
      createdAt: "2026-12-21T01:00:00Z",
      distilledBy: { engineId: "claude", engineLabel: "Claude Code", model: "", effort: "" },
      makeId: () => `rb_${++n}`,
    });
    expect(hinted[0]).toMatchObject({ targetKind: "existing", workspaceId: "ws_1", targetName: "atlas-app" });
  });
});

describe("orchestrator rules and companion payload integration", () => {
  it("mentions waiting RambleVibes items in Viby rules and exposes rambleCount to the phone", () => {
    const withRambles = orchestratorRules({
      workspaces: [],
      engines: [],
      running: [],
      rambles: [
        { title: "Invoice CSV", targetName: "atlas-app", targetKind: "existing" },
        { title: "Client CRM", targetName: "road-notes", targetKind: "new" },
        { title: "Check docs", targetName: "", targetKind: "general" },
      ],
    });
    expect(withRambles).toContain("RambleVibes inbox (3 waiting):");
    expect(withRambles).toContain('"Invoice CSV" [existing: atlas-app]');
    expect(withRambles).toContain('"Client CRM" [new: road-notes]');
    expect(withRambles).toContain('"Check docs" [general]');

    const withoutRambles = orchestratorRules({ workspaces: [], engines: [], running: [] });
    expect(withoutRambles).not.toContain("RambleVibes inbox");

    const view: OrchestratorView = {
      engineId: "claude",
      engineReady: true,
      mode: "plan",
      thinking: false,
      turns: [],
      rambleCount: 3,
    };
    const phone = buildPhoneOrchestrator({ view, engines: [], workspaces: [], live: [], hear: false });
    expect(phone.rambleCount).toBe(3);

    const phoneEmpty = buildPhoneOrchestrator({ view: { ...view, rambleCount: 0 }, engines: [], workspaces: [], live: [], hear: false });
    expect(phoneEmpty.rambleCount).toBeUndefined();
  });
});

describe("RambleDesk persistence, distillation, dedup, Local AI, Undo, and Viby handoff", () => {
  it("persists distilled items with 0600 mode, deduplicates sourceId, coalesces concurrent requests, and supports edit/undo/send", async () => {
    const { configRoot, service } = makeService();
    const wsDir = mkTmp("vf-ramble-ws-");
    const ws = service.addWorkspace(wsDir).workspaces[0];
    service.saveSettings({ orchestrator: { engine: "claude", mode: "plan", model: "", effort: "", projectsFolder: "" } });

    const calls: string[][] = [];
    service.rambles.runner = async (cmd) => {
      calls.push(cmd);
      await new Promise((resolve) => setTimeout(resolve, 25));
      return {
        stdout: JSON.stringify({
          type: "result",
          is_error: false,
          structured_output: {
            items: [
              { title: "Invoice CSV", targetKind: "existing", workspace: ws.name, prompt: "Add CSV export." },
              { title: "Road CRM", targetKind: "new", workspace: "road-notes", prompt: "Scaffold road-notes." },
            ],
          },
        }),
        stderr: "",
        code: 0,
        timedOut: false,
      };
    };

    const meta = await service.rambleMeta(true);
    expect(meta.canHear).toBe(true);
    expect(meta.workspaces).toEqual([{ id: ws.id, name: ws.name }]);
    expect(meta.engines.some((e) => e.id === "claude" && e.company === "Anthropic")).toBe(true);

    // Concurrent calls with the same sourceId coalesce into one CLI execution.
    const input = { sourceId: "src_coalesce_1", transcript: "Add invoice CSV and scaffold road-notes", engineId: "claude", model: "sonnet", effort: "high", durationSec: 95 };
    const [first, second] = await Promise.all([service.distillRamble(input), service.distillRamble(input)]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.arrayContaining(["--model", "sonnet", "--effort", "high"]));
    expect(first.items).toHaveLength(2);
    expect(second.items.map((item) => item.id)).toEqual(first.items.map((item) => item.id));

    // A later retry with the same sourceId returns duplicate: true without re-running the CLI.
    const dup = await service.distillRamble(input);
    expect(dup.duplicate).toBe(true);
    expect(calls).toHaveLength(1);

    // File permissions stay owner-only (0600).
    const inboxFile = path.join(configRoot, "rambles", "inbox.json");
    expect(fs.statSync(inboxFile).mode & 0o777).toBe(0o600);
    expect(service.orchestratorView().rambleCount).toBe(2);

    // Edit item fields, switch workspace, and switch targetKind to general.
    const [itemA, itemB] = service.listRambles();
    const updated = service.updateRamble(itemA.id, { title: "CSV Export v2", prompt: "Add CSV + filter.", workspaceId: ws.id });
    expect(updated).toMatchObject({ title: "CSV Export v2", prompt: "Add CSV + filter.", workspaceId: ws.id, targetKind: "existing", targetName: ws.name });
    expect(() => service.updateRamble(itemA.id, { workspaceId: "ws_missing" })).toThrow("That workspace is gone.");
    const renamed = service.updateRamble(itemB.id, { targetKind: "new", targetName: "road-notes-v2", workspaceId: null });
    expect(renamed).toMatchObject({ targetKind: "new", targetName: "road-notes-v2", workspaceId: null });
    const generalized = service.updateRamble(itemB.id, { targetKind: "general" });
    expect(generalized).toMatchObject({ targetKind: "general", targetName: "", workspaceId: null });
    expect(() => service.updateRamble("rb_missing", { title: "x" })).toThrow("That RambleVibes item is gone.");

    // Delete + Undo restore.
    const deleted = service.deleteRamble(itemB.id);
    expect(service.listRambles()).toHaveLength(1);
    service.undoDelete(deleted.undo);
    expect(service.listRambles()).toHaveLength(2);
    expect(() => service.deleteRamble("rb_missing")).toThrow("That RambleVibes item is gone.");

    // Clear all + Undo restore (plus empty clear no-op).
    const cleared = service.clearRambles();
    expect(service.listRambles()).toHaveLength(0);
    service.clearRambles();
    service.undoDelete(cleared.undo);
    expect(service.listRambles()).toHaveLength(2);

    // Send to Viby hands off formatted text and removes item with Undo.
    const askSpy = vi.spyOn(service.orchestrator, "ask").mockResolvedValue({ id: "t1", role: "viby", text: "ok", at: "" } as never);
    const sent = service.sendRambleToViby(itemA.id);
    expect(sent.text).toContain("From RambleVibes for workspace");
    expect(sent.text).toContain("CSV Export v2");
    expect(askSpy).toHaveBeenCalledWith(sent.text, null);
    expect(service.listRambles()).toHaveLength(1);
    service.undoDelete(sent.deleted.undo);
    expect(service.listRambles()).toHaveLength(2);
    expect(() => service.sendRambleToViby("rb_missing")).toThrow("That RambleVibes item is gone.");
  });

  it("supports Local AI, enforces Strict Offline, recovers from corrupt inbox.json, and reports clear errors", async () => {
    const { configRoot, service } = makeService();
    const inboxDir = path.join(configRoot, "rambles");
    fs.mkdirSync(inboxDir, { recursive: true });
    fs.writeFileSync(path.join(inboxDir, "inbox.json"), "{corrupt");
    expect(service.listRambles()).toEqual([]);

    // Invalid inputs
    await expect(service.distillRamble({ sourceId: "bad", transcript: "hi" })).rejects.toThrow("Invalid ramble identifier.");
    await expect(service.distillRamble({ sourceId: "src_empty_1", transcript: "   " })).rejects.toThrow("Nothing was recorded or typed");

    // Strict Offline blocks cloud CLI distillation
    service.saveSettings({ security: { strictOffline: true } });
    await expect(service.distillRamble({ sourceId: "src_offline_1", transcript: "test", engineId: "claude" })).rejects.toThrow("Strict Offline Mode is on");

    // Local AI works under Strict Offline when loopback
    service.saveSettings({
      local: { enabled: true, url: "http://127.0.0.1:11434/v1", model: "qwen2.5", vibyModel: "qwen2.5", active: false, overrideAgents: false, viby: "local", harness: "auto" },
    });
    service.rambles.localRunner = async () => ({
      stdout: JSON.stringify({ items: [{ title: "Local task", targetKind: "general", workspace: "", prompt: "Do it locally." }] }),
      stderr: "",
      code: 0,
      timedOut: false,
    });
    const meta = await service.rambleMeta(false);
    expect(meta.engines.some((e) => e.id === "local" && e.company === "Local AI")).toBe(true);
    const localRes = await service.distillRamble({ sourceId: "src_local_1", transcript: "local note", engineId: "local" });
    expect(localRes.items[0].distilledBy).toMatchObject({ engineId: "local", engineLabel: "Local AI", model: "qwen2.5" });

    // Local AI not configured / remote blocked under Strict Offline
    service.saveSettings({ local: { enabled: true, url: "http://192.168.1.50:11434/v1", model: "qwen2.5", vibyModel: "qwen2.5", active: false, overrideAgents: false, viby: "local", harness: "auto" } });
    await expect(service.distillRamble({ sourceId: "src_local_remote", transcript: "note", engineId: "local" })).rejects.toThrow("Strict Offline Mode blocked");

    // Timeout / non-zero exit / unparseable CLI reply
    service.saveSettings({ security: { strictOffline: false } });
    service.rambles.runner = async () => ({ stdout: "", stderr: "", code: null, timedOut: true });
    await expect(service.distillRamble({ sourceId: "src_timeout_1", transcript: "slow", engineId: "claude" })).rejects.toThrow("took too long");
    service.rambles.runner = async () => ({ stdout: "", stderr: "auth error\nmore", code: 2, timedOut: false });
    await expect(service.distillRamble({ sourceId: "src_fail_1", transcript: "fail", engineId: "claude" })).rejects.toThrow("auth error");
    service.rambles.runner = async () => ({ stdout: "garbage", stderr: "", code: 0, timedOut: false });
    await expect(service.distillRamble({ sourceId: "src_bad_json", transcript: "bad", engineId: "claude" })).rejects.toThrow("Could not read structured prompts");
    await expect(service.distillRamble({ sourceId: "src_missing_cli", transcript: "hi", engineId: "nonexistent" })).rejects.toThrow("not installed");
  });
});

describe("companion HTTP RambleVibes endpoints, security gates, and Electron wiring", () => {
  it("serves new assets with media-src blob: CSP and enforces auth, read-only, lock, and audit across RambleVibes routes", async () => {
    const audit: Array<{ action: string; outcome: string }> = [];
    let readOnly = false;
    let paused = false;
    const item = {
      id: "rb_http_1",
      sourceId: "src_http_1",
      title: "Export CSV",
      workspaceId: "w1",
      targetName: "atlas-app",
      targetKind: "existing" as const,
      prompt: "Add CSV export.",
      transcript: "export csv for atlas app",
      distilledBy: { engineId: "claude", engineLabel: "Claude Code", model: "sonnet", effort: "high" },
      recordedAt: "2026-12-21T00:00:00Z",
      createdAt: "2026-12-21T00:00:01Z",
    };
    const items = [item];
    const actions: CompanionActions = {
      desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
      session: async () => ({ ptyId: null, runId: null, title: "", detail: "", state: "done", changes: null, screen: "", canSend: false, stop: null }),
      send: async () => ({ working: false, ptyId: "p", runId: "r" }),
      stop: async () => undefined,
      key: async () => undefined,
      launch: async () => ({ ptyId: "p", runId: "r" }),
      plans: async () => null,
      orchestrator: {
        view: () => ({ engineId: "claude", engineReady: true, mode: "plan", thinking: false, earlier: 0, turns: [], planners: [], engines: [], workspaces: [], running: [], hear: true, rambleCount: items.length }),
        ask: () => undefined,
        stopThinking: () => undefined,
        clear: () => undefined,
        run: async () => undefined,
        cancel: () => undefined,
        editStep: () => undefined,
        removeStep: () => undefined,
        settings: () => undefined,
      },
      hear: async (pcm) => ({ text: `heard ${pcm.length} bytes`, empty: null }),
      rambles: {
        meta: async () => ({ canHear: true, engines: [], defaultEngineId: "claude", workspaces: [{ id: "w1", name: "atlas-app" }], inboxCount: items.length }),
        inbox: () => items,
        distill: async (input) => ({ items: [{ ...item, sourceId: input.sourceId }] }),
        update: (id, patch) => ({ ...item, id, ...patch }),
        remove: () => undefined,
        sendToViby: () => undefined,
      },
    };
    const root = path.resolve(import.meta.dirname, "..", "..", "companion");
    const server = await startCompanionHttp({
      port: 0,
      token: "vf_test_token_123456",
      root,
      icon: null,
      actions,
      readOnly: () => readOnly,
      paused: () => paused,
      onAudit: (ev) => audit.push({ action: ev.action, outcome: ev.outcome }),
    });
    try {
      const auth = { Authorization: "Bearer vf_test_token_123456" };
      const home = await httpRequest(server.port, "GET", "/");
      expect(home.status).toBe(200);
      expect(home.headers["content-security-policy"]).toContain("media-src 'self' blob:");

      for (const asset of ["/js/nav.js", "/js/rambles-db.js", "/js/rambles.js"]) {
        const res = await httpRequest(server.port, "GET", asset);
        expect(res.status).toBe(200);
      }

      // Unauthenticated requests are rejected.
      expect((await httpRequest(server.port, "GET", "/api/rambles/meta")).status).toBe(401);

      // Authenticated reads and mutations work.
      expect((await httpRequest(server.port, "GET", "/api/rambles/meta", auth)).status).toBe(200);
      expect(JSON.parse((await httpRequest(server.port, "GET", "/api/rambles/inbox", auth)).body).items).toHaveLength(1);

      const pcm = Buffer.alloc(3200);
      const transcribed = await httpRequest(server.port, "POST", "/api/rambles/transcribe", { ...auth, "Content-Type": "application/octet-stream" }, pcm);
      expect(transcribed.status).toBe(200);
      expect(JSON.parse(transcribed.body).text).toBe("heard 3200 bytes");

      expect((await httpRequest(server.port, "POST", "/api/rambles/distill", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ sourceId: "src_1", transcript: "  " }))).status).toBe(400);
      const distilled = await httpRequest(
        server.port,
        "POST",
        "/api/rambles/distill",
        { ...auth, "Content-Type": "application/json" },
        JSON.stringify({ sourceId: "src_ok_1", transcript: "add csv export", engineId: "claude", model: "sonnet", effort: "high", durationSec: 12 }),
      );
      expect(distilled.status).toBe(200);
      expect(JSON.parse(distilled.body).items).toHaveLength(1);

      expect((await httpRequest(server.port, "POST", "/api/rambles/inbox/edit", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id: "rb_http_1", patch: { title: "New", prompt: "P", targetKind: "new", workspaceId: null, targetName: "x" } }))).status).toBe(200);
      expect((await httpRequest(server.port, "POST", "/api/rambles/inbox/send", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id: "rb_http_1" }))).status).toBe(200);
      expect((await httpRequest(server.port, "POST", "/api/rambles/inbox/delete", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id: "rb_http_1" }))).status).toBe(200);
      expect((await httpRequest(server.port, "POST", "/api/rambles/inbox/send", { ...auth, "Content-Type": "application/json" }, JSON.stringify({}))).status).toBe(400);
      expect((await httpRequest(server.port, "POST", "/api/rambles/unknown", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id: "rb_http_1" }))).status).toBe(404);

      expect(audit.map((a) => a.action)).toEqual(expect.arrayContaining(["ramble.transcribe", "ramble.distill", "ramble.sendToViby", "ramble.delete"]));

      // Read-Only blocks all mutating RambleVibes POSTs while allowing reads.
      readOnly = true;
      expect((await httpRequest(server.port, "GET", "/api/rambles/meta", auth)).status).toBe(200);
      expect((await httpRequest(server.port, "GET", "/api/rambles/inbox", auth)).status).toBe(200);
      expect((await httpRequest(server.port, "POST", "/api/rambles/distill", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ sourceId: "s", transcript: "t" }))).status).toBe(403);
      expect((await httpRequest(server.port, "POST", "/api/rambles/transcribe", { ...auth, "Content-Type": "application/octet-stream" }, pcm)).status).toBe(403);
      expect((await httpRequest(server.port, "POST", "/api/rambles/inbox/send", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id: "rb_http_1" }))).status).toBe(403);
      readOnly = false;

      // App Lock returns 423.
      paused = true;
      expect((await httpRequest(server.port, "GET", "/api/rambles/meta", auth)).status).toBe(423);
      expect((await httpRequest(server.port, "POST", "/api/rambles/distill", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ sourceId: "s", transcript: "t" }))).status).toBe(423);
    } finally {
      await server.close();
    }
  });

  it("wires RambleVibes actions through electron/companion.ts syncCompanion", async () => {
    const { service } = makeService();
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", () => resolve()));
    const port = (probe.address() as { port: number }).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    service.saveSettings({ companion: { enabled: true, port } });
    const liveToken = service.getSettings().companion.token;
    service.rambles.runner = async () => ({
      stdout: JSON.stringify({ type: "result", is_error: false, structured_output: { items: [{ title: "Wired", targetKind: "general", workspace: "", prompt: "Do it." }] } }),
      stderr: "",
      code: 0,
      timedOut: false,
    });
    const root = path.resolve(import.meta.dirname, "..", "..", "companion");
    await syncCompanion({
      service,
      supervisor: { screen: async () => "", foreground: async () => ({ argv: null, cwd: null }), write: async () => undefined, send: async () => undefined } as never,
      root,
      icon: null,
      log: () => undefined,
      plans: async () => null,
      hear: async () => ({ text: "hi", empty: null, seconds: 1, tookMs: 5 }),
      canHear: () => true,
    });
    const auth = { Authorization: `Bearer ${liveToken}` };
    const meta = await httpRequest(port, "GET", "/api/rambles/meta", auth);
    expect(meta.status).toBe(200);
    expect(JSON.parse(meta.body).canHear).toBe(true);
    const distilled = await httpRequest(port, "POST", "/api/rambles/distill", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ sourceId: "src_wire_1", transcript: "test", engineId: "claude" }));
    expect(distilled.status).toBe(200);
    const id = JSON.parse(distilled.body).items[0].id as string;
    expect((await httpRequest(port, "POST", "/api/rambles/inbox/edit", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id, patch: { title: "Wired 2" } }))).status).toBe(200);
    expect((await httpRequest(port, "POST", "/api/rambles/inbox/delete", { ...auth, "Content-Type": "application/json" }, JSON.stringify({ id }))).status).toBe(200);
    expect(service.listRambles()).toHaveLength(0);
  });
});

describe("companion/js/rambles-db.js helpers and memory fallback", () => {
  it("encodes valid RIFF/WAVE PCM headers, formats durations/sizes, and handles memory CRUD when IndexedDB is absent", async () => {
    const dbPath = "../../companion/js/rambles-db.js";
    const db = (await import(dbPath)) as {
      formatDuration: (s: number) => string;
      formatBytes: (b: number) => string;
      pcmToWavBlob: (pcm: ArrayBuffer | Uint8Array, sampleRate?: number) => Blob;
      putRamble: (r: Record<string, unknown>) => Promise<Record<string, unknown>>;
      listRambles: () => Promise<Array<{ id: string }>>;
      patchRamble: (id: string, patch: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
      deleteRamble: (id: string) => Promise<void>;
    };
    expect(db.formatDuration(0)).toBe("0:00");
    expect(db.formatDuration(125)).toBe("2:05");
    expect(db.formatBytes(0)).toBe("");
    expect(db.formatBytes(512)).toBe("512 B");
    expect(db.formatBytes(2048)).toBe("2 KB");
    expect(db.formatBytes(2.5 * 1024 * 1024)).toBe("2.5 MB");

    const pcm = new Int16Array([0, 1000, -1000, 32767]).buffer;
    const blob = db.pcmToWavBlob(pcm, 16000);
    expect(blob.type).toBe("audio/wav");
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const tag = (off: number) => String.fromCharCode(...bytes.slice(off, off + 4));
    expect(tag(0)).toBe("RIFF");
    expect(tag(8)).toBe("WAVE");
    expect(tag(12)).toBe("fmt ");
    expect(view.getUint16(20, true)).toBe(1);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(16000);
    expect(view.getUint16(34, true)).toBe(16);
    expect(tag(36)).toBe("data");
    expect(view.getUint32(40, true)).toBe(8);
    expect(bytes.byteLength).toBe(52);

    await db.putRamble({
      id: "r1",
      kind: "voice",
      createdAt: "2026-12-21T01:00:00Z",
      durationSec: 10,
      note: "first",
      workspaceHint: "",
      pcm,
      byteLength: 8,
      transcript: "",
      status: "offline",
      error: "",
      items: [],
      sentAt: null,
    });
    expect((await db.listRambles()).map((r) => r.id)).toEqual(["r1"]);
    const patched = await db.patchRamble("r1", { note: "updated", status: "sent" });
    expect(patched).toMatchObject({ id: "r1", note: "updated", status: "sent" });
    expect(await db.patchRamble("missing", { note: "nope" })).toBeNull();
    await db.deleteRamble("r1");
    expect(await db.listRambles()).toEqual([]);
  });
});

describe("the phone's list of CLIs", () => {
  it("doesn't wait for one that hangs over its models, asks it once, and has them the next time", async () => {
    const { service } = makeService((bin) => (bin === "claude" || bin === "agy" ? `/usr/bin/${bin}` : null));
    service.saveEngines([row("claude", "claude", "Claude Code"), row("agy", "agy", "Antigravity CLI")]);
    let asked = 0;
    let answer: (text: string) => void = () => undefined;
    service.orchestrator.runner = () => {
      asked++;
      return new Promise((resolve) => {
        answer = (stdout) => resolve({ code: 0, stdout, stderr: "", timedOut: false } as never);
      });
    };
    vi.useFakeTimers();
    try {
      const both = Promise.all([service.rambleMeta(true), service.rambleMeta(true)]);
      await vi.advanceTimersByTimeAsync(4_100);
      const [meta] = await both;
      expect(meta.engines.find((item) => item.id === "claude")?.models.length).toBeGreaterThan(0);
      expect(meta.engines.find((item) => item.id === "agy")).toMatchObject({ available: true, models: [] });
      expect(asked).toBe(1);
      answer("gemini-4-neon-high\tGemini 4 Neon (High)\n");
      await vi.advanceTimersByTimeAsync(0);
      expect((await service.rambleMeta(true)).engines.find((item) => item.id === "agy")?.models).toHaveLength(1);
      expect(asked).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
