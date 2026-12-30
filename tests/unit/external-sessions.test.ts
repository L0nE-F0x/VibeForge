import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  discoverExternalSessions,
  matchExternalSession,
  quitExternalSession,
  recoverUnclaimedSessionArgs,
  resolveExternalSessionId,
  resumeArgsForEngine,
  sessionIdFromArgv,
  sessionIdFromOpenFds,
  systemProcFs,
  type ProcEntry,
  type ProcFs,
} from "../../src/core/external-sessions.js";
import { tempDir } from "./fixtures/service-harness.js";

function fakeProcFs(entries: ProcEntry[], extra?: { files?: Record<string, string>; sqlite?: ProcFs["querySqlite"]; mtimes?: Record<string, number>; lists?: Record<string, string[]> }): ProcFs {
  const byPid = new Map(entries.map((e) => [e.pid, e]));
  return {
    listPids: () => entries.map((e) => e.pid),
    readEntry: (pid) => byPid.get(pid) ?? null,
    readDir: (dir) => extra?.lists?.[dir] ?? [],
    readFile: (file) => extra?.files?.[file] ?? null,
    statMtimeMs: (file) => extra?.mtimes?.[file] ?? null,
    ...(extra?.sqlite ? { querySqlite: extra.sqlite } : {}),
  };
}

describe("external-sessions", () => {
  it("does not treat a Codex sandbox option as a session ID", () => {
    expect(sessionIdFromArgv(["codex", "-s", "workspace-write"])).toBeNull();
  });

  it("does not mark a folder's last rollout as the identity of a running terminal", () => {
    const entries = [
      { pid: 200, ppid: 1, argv: ["ghostty"], cwd: "/work", startedMs: 10, openFds: [] },
      { pid: 201, ppid: 200, argv: ["codex"], cwd: "/work", startedMs: 11, openFds: [] },
    ];
    const db = path.join(process.env.CODEX_HOME || "/home/u/.codex", "state_5.sqlite");
    const [session] = discoverExternalSessions({
      windows: [], engineRows: [{ id: "codex", label: "Codex", bin: "codex", args: [] }],
      selfPid: 100, home: "/home/u",
      procFs: fakeProcFs(entries, { mtimes: { [db]: 1200 }, sqlite: () => [{ id: "unrelated-session" }] }),
    });
    expect(session).toMatchObject({ exactResume: false, resumeArgs: null });
  });

  it("reads only the requested header even for a large rollout", () => {
    const file = path.join(tempDir(), "rollout.jsonl");
    fs.writeFileSync(file, "metadata\n");
    fs.truncateSync(file, 8 * 1024 * 1024);
    expect(systemProcFs().readFile(file, 8)?.length).toBe(8);
  });

  it("rejects another agent's JSONL preamble during crash recovery, even with a shared prompt", () => {
    const root = path.join(process.env.CODEX_HOME || "/home/u/.codex", "sessions");
    const filename = "rollout-session.jsonl";
    const full = path.join(root, filename);
    const meta = JSON.stringify({ payload: { id: "agent-session", cwd: "/work" } });
    const message = JSON.stringify({ text: "# VibeForge run\nAgent: Adam\n\nReview these changes" });
    const opts = {
      engineId: "codex", cwd: "/work", startedMs: 1000, home: "/home/u", claimedSessionIds: new Set<string>(),
      prompt: "Review these changes",
      procFs: fakeProcFs([], {
        lists: { [root]: [filename] }, mtimes: { [full]: 1000 }, files: { [full]: meta + "\n" + message },
      }),
    };
    expect(recoverUnclaimedSessionArgs({ ...opts, agentName: "Ada" })).toBeNull();
    expect(recoverUnclaimedSessionArgs(opts)).toBeNull();
    expect(recoverUnclaimedSessionArgs({ ...opts, agentName: "Adam" })).toEqual(["resume", "agent-session"]);
  });

  it("builds resume args across supported CLIs", () => {
    expect(resumeArgsForEngine("codex", "abc-12345")).toEqual({ resumeArgs: ["resume", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("codex", null)).toEqual({ resumeArgs: ["resume", "--last"], exact: false });
    expect(resumeArgsForEngine("claude", "abc-12345")).toEqual({ resumeArgs: ["--resume", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("claude", null)).toEqual({ resumeArgs: ["--continue"], exact: false });
    expect(resumeArgsForEngine("agy", "abc-12345")).toEqual({ resumeArgs: ["--conversation", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("opencode", "abc-12345")).toEqual({ resumeArgs: ["--session", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("copilot", "abc-12345")).toEqual({ resumeArgs: ["--resume=abc-12345"], exact: true });
    expect(resumeArgsForEngine("muse", "abc-12345")).toEqual({ resumeArgs: ["resume", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("kimi", "abc-12345")).toEqual({ resumeArgs: ["--session", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("crush", "abc-12345")).toEqual({ resumeArgs: ["--session", "abc-12345"], exact: true });
    expect(resumeArgsForEngine("grok", "abc-12345")).toEqual({ resumeArgs: ["--resume", "abc-12345"], exact: true });
  });

  it("extracts session ids from argv and open fds", () => {
    expect(sessionIdFromArgv(["codex", "resume", "11111111-2222-3333-4444-555555555555"])).toBe("11111111-2222-3333-4444-555555555555");
    expect(sessionIdFromArgv(["claude", "--resume=abcdef12-3456-7890-abcd-ef1234567890"])).toBe("abcdef12-3456-7890-abcd-ef1234567890");
    expect(sessionIdFromArgv(["copilot", "--resume", "ses_998877"])).toBe("ses_998877");
    expect(sessionIdFromOpenFds("codex", ["/home/u/.codex/sessions/2026/12/22/rollout-2026-12-22T23-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl"])).toBe(
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
    );
    expect(sessionIdFromOpenFds("claude", ["/home/u/.claude/projects/-home-u-proj/12345678-1234-1234-1234-1234567890ab.jsonl"])).toBe(
      "12345678-1234-1234-1234-1234567890ab",
    );
  });

  it("resolves codex session id from state_5.sqlite when not in argv or open fds", () => {
    const proc = fakeProcFs([], {
      mtimes: { "/home/u/.codex/state_5.sqlite": 1000 },
      sqlite: (_db, _sql, params) => {
        expect(params[0]).toBe("/home/u/base");
        return [{ id: "99999999-8888-7777-6666-555555555555", cwd: "/home/u/base", created_at: 1000, updated_at: 2000 }];
      },
    });
    const res = resolveExternalSessionId(
      "codex",
      { pid: 1, ppid: 0, argv: ["codex"], cwd: "/home/u/base", startedMs: 1_500_000, openFds: [] },
      "/home/u",
      proc,
    );
    expect(res).toBe("99999999-8888-7777-6666-555555555555");
    expect(resumeArgsForEngine("codex", res)).toEqual({
      resumeArgs: ["resume", "99999999-8888-7777-6666-555555555555"],
      exact: true,
    });
  });

  it("discovers external sessions, excludes VibeForge tree & excludePids, and collapses wrapper+binary", () => {
    const entries: ProcEntry[] = [
      { pid: 100, ppid: 1, argv: ["vibeforge"], cwd: "/home/u", startedMs: 1, openFds: [] },
      { pid: 101, ppid: 100, argv: ["codex"], cwd: "/home/u/inside", startedMs: 2, openFds: [] },
      { pid: 200, ppid: 1, argv: ["ghostty"], cwd: "/home/u", startedMs: 10, openFds: [] },
      { pid: 201, ppid: 200, argv: ["bash", "/usr/bin/codex"], cwd: "/home/u/base", startedMs: 11, openFds: [] },
      {
        pid: 202,
        ppid: 201,
        argv: ["/usr/lib/openai-codex/bin/codex", "-c", "check_for_update_on_startup=false"],
        cwd: "/home/u/base",
        startedMs: 12,
        openFds: ["/home/u/.codex/sessions/2026/12/22/rollout-2026-12-22T23-00-00-12345678-aaaa-bbbb-cccc-ddddeeeeffff.jsonl"],
      },
      { pid: 300, ppid: 1, argv: ["claude"], cwd: "/home/u/other", startedMs: 20, openFds: [] },
    ];
    const sessions = discoverExternalSessions({
      windows: [{ address: "0x42", class: "com.mitchellh.ghostty", title: "codex — base", workspace: "4", at: [0, 0], size: [800, 600], focused: false, pid: 200 }],
      engineRows: [
        { id: "codex", label: "Codex", bin: "codex", args: [] },
        { id: "claude", label: "Claude Code", bin: "claude", args: [] },
      ],
      home: "/home/u",
      selfPid: 100,
      excludePids: [300],
      procFs: fakeProcFs(entries),
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0].engineId).toBe("codex");
    expect(sessions[0].pid).toBe(202);
    expect(sessions[0].pidsToWatch).toContain(201);
    expect(sessions[0].pidsToWatch).toContain(202);
    expect(sessions[0].window?.workspace).toBe("4");
    expect(sessions[0].sessionId).toBe("12345678-aaaa-bbbb-cccc-ddddeeeeffff");

    const found = matchExternalSession(sessions, { target: "ghostty workspace 4" });
    expect(found.match?.pid).toBe(202);
    expect(found.ambiguous).toHaveLength(0);
  });

  it("reports ambiguity when multiple external sessions match", () => {
    const entries: ProcEntry[] = [
      { pid: 200, ppid: 1, argv: ["ghostty"], cwd: "/home/u", startedMs: 1, openFds: [] },
      { pid: 201, ppid: 200, argv: ["codex"], cwd: "/home/u/a", startedMs: 2, openFds: [] },
      { pid: 202, ppid: 200, argv: ["codex"], cwd: "/home/u/b", startedMs: 3, openFds: [] },
    ];
    const sessions = discoverExternalSessions({
      windows: [],
      engineRows: [{ id: "codex", label: "Codex", bin: "codex", args: [] }],
      home: "/home/u",
      selfPid: 10,
      procFs: fakeProcFs(entries),
    });
    const res = matchExternalSession(sessions, { engineId: "codex" });
    expect(res.match).toBeNull();
    expect(res.ambiguous).toHaveLength(2);
  });

  it("quits cleanly via SIGTERM, escalates to SIGHUP, and throws if still alive", async () => {
    const alive = new Set([500]);
    const killFn = vi.fn((pid: number, sig: NodeJS.Signals) => {
      if (sig === "SIGTERM") alive.delete(pid);
    });
    const res = await quitExternalSession(
      { pid: 500, pidsToWatch: [500], engineLabel: "Codex" },
      { killFn, isAliveFn: (p) => alive.has(p), sigtermTimeoutMs: 50, sighupTimeoutMs: 50, pollMs: 5 },
    );
    expect(res).toEqual({ exited: true, signal: "SIGTERM" });
    expect(killFn).toHaveBeenCalledWith(500, "SIGTERM");

    const alive2 = new Set([501]);
    const killFn2 = vi.fn((pid: number, sig: NodeJS.Signals) => {
      if (sig === "SIGHUP") alive2.delete(pid);
    });
    const res2 = await quitExternalSession(
      { pid: 501, pidsToWatch: [501], engineLabel: "Codex" },
      { killFn: killFn2, isAliveFn: (p) => alive2.has(p), sigtermTimeoutMs: 20, sighupTimeoutMs: 50, pollMs: 5 },
    );
    expect(res2).toEqual({ exited: true, signal: "SIGHUP" });

    await expect(
      quitExternalSession(
        { pid: 502, pidsToWatch: [502], engineLabel: "Codex" },
        { killFn: () => {}, isAliveFn: () => true, sigtermTimeoutMs: 15, sighupTimeoutMs: 15, pollMs: 5 },
      ),
    ).rejects.toThrow(/did not exit cleanly/i);
  });
});
