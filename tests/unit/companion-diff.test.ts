import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startCompanionHttp, type CompanionActions, type CompanionHttp } from "../../src/core/companion-http.js";
import { scrubSecrets } from "../../src/shared/secret-scrub.js";

const servers: CompanionHttp[] = [];
const tmpDirs: string[] = [];

afterEach(async () => {
  for (const srv of servers.splice(0)) await srv.close();
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-comp-diff-"));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html><html><body>ok</body></html>");
  return dir;
}

function baseActions(overrides: Partial<CompanionActions> = {}): CompanionActions {
  return {
    desk: () => ({ workspaces: [], agents: [], engines: [], nudges: [] }),
    session: async () => ({
      ptyId: "pty-1",
      runId: "run-1",
      title: "Claude",
      detail: "",
      state: "waiting",
      changes: "1 file",
      screen: "ready",
      canSend: true,
      stop: null,
    }),
    send: async () => ({ working: false, ptyId: "pty-1", runId: "run-1" }),
    stop: async () => undefined,
    key: async () => undefined,
    launch: async () => ({ ptyId: "pty-2", runId: "run-2" }),
    plans: async () => null,
    orchestrator: {
      view: () => ({
        engineId: "claude",
        engineReady: true,
        mode: "go",
        thinking: false,
        earlier: 0,
        turns: [],
        planners: [],
        engines: [],
        workspaces: [],
        running: [],
        hear: false,
        threads: [],
        activeThreadId: "",
      }),
      ask: () => undefined,
      stopThinking: () => undefined,
      clear: () => undefined,
      run: async () => undefined,
      cancel: () => undefined,
      editStep: () => undefined,
      removeStep: () => undefined,
      settings: () => undefined,
    },
    hear: async () => ({ text: "", empty: "nothing" }),
    ...overrides,
  };
}

describe("companion diff inspection, launch options parity, security gates and static ETag caching", () => {
  it("serves static files with ETag/304, forwards launch options, and serves scrubbed diffs", async () => {
    const root = makeRoot();
    const launchSpy = vi.fn(async () => ({ ptyId: "pty-9", runId: "run-9" }));
    const srv = await startCompanionHttp({
      port: 0,
      token: "test-token-1234",
      root,
      icon: null,
      actions: baseActions({
        launch: launchSpy,
        diff: async ({ kind, id }) => ({
          kind,
          id,
          title: "Fix auth",
          patch: scrubSecrets("+const key = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';"),
          files: [{ path: "src/auth.ts", status: "M" }],
          canApply: kind !== "run",
        }),
        applyCopy: async () => ({ applied: 1 }),
        discardCopy: async () => ({ ok: true }),
      }),
    });
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = { Authorization: "Bearer test-token-1234" };

    // Static asset ETag + 304
    const first = await fetch(`${base}/index.html`);
    expect(first.status).toBe(200);
    const etag = first.headers.get("etag");
    expect(etag).toBeTruthy();
    const second = await fetch(`${base}/index.html`, { headers: { "If-None-Match": etag! } });
    expect(second.status).toBe(304);

    // Launch options parity
    const launchRes = await fetch(`${base}/api/launch`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        workspaceId: "ws-1",
        engineId: "claude",
        prompt: "Audit routes",
        model: "claude-sonnet-4-6",
        effort: "high",
        copy: true,
        autoReply: true,
        swarm: true,
      }),
    });
    expect(launchRes.status).toBe(200);
    expect(launchSpy).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      agentId: "",
      engineId: "claude",
      prompt: "Audit routes",
      model: "claude-sonnet-4-6",
      effort: "high",
      copy: true,
      autoReply: true,
      swarm: true,
    });

    // Scrubbed diff inspection
    const diffRes = await fetch(`${base}/api/diff?kind=task&id=t-1`, { headers: auth });
    expect(diffRes.status).toBe(200);
    const diffJson = (await diffRes.json()) as { patch: string; canApply: boolean };
    expect(diffJson.canApply).toBe(true);
    expect(diffJson.patch).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");

    // Apply & discard succeed when writable
    const applyRes = await fetch(`${base}/api/copy/apply`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "task", id: "t-1", skip: ["README.md"] }),
    });
    expect(applyRes.status).toBe(200);
    expect(await applyRes.json()).toEqual({ applied: 1 });

    const discardRes = await fetch(`${base}/api/copy/discard`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ kind: "task", id: "t-1" }),
    });
    expect(discardRes.status).toBe(200);
  });

  it("enforces Read-Only 403 and App Lock 423 on diff and copy mutations", async () => {
    const root = makeRoot();
    let readOnly = true;
    let paused = false;
    const srv = await startCompanionHttp({
      port: 0,
      token: "test-token-1234",
      root,
      icon: null,
      readOnly: () => readOnly,
      paused: () => paused,
      actions: baseActions({
        diff: async ({ kind, id }) => ({ kind, id, title: "Test", patch: "+ok", files: [], canApply: true }),
        applyCopy: async () => ({ applied: 1 }),
        discardCopy: async () => ({ ok: true }),
      }),
    });
    servers.push(srv);
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = { Authorization: "Bearer test-token-1234", "Content-Type": "application/json" };

    // Read-only allows GET /api/diff, blocks POST /api/copy/apply and /api/copy/discard with 403
    expect((await fetch(`${base}/api/diff?kind=task&id=t-1`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${base}/api/copy/apply`, { method: "POST", headers: auth, body: JSON.stringify({ kind: "task", id: "t-1" }) })).status).toBe(403);
    expect((await fetch(`${base}/api/copy/discard`, { method: "POST", headers: auth, body: JSON.stringify({ kind: "task", id: "t-1" }) })).status).toBe(403);

    // App Lock blocks both GET /api/diff and POST /api/copy/apply with 423
    readOnly = false;
    paused = true;
    expect((await fetch(`${base}/api/diff?kind=task&id=t-1`, { headers: auth })).status).toBe(423);
    expect((await fetch(`${base}/api/copy/apply`, { method: "POST", headers: auth, body: JSON.stringify({ kind: "task", id: "t-1" }) })).status).toBe(423);
  });
});
