import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { instructionArgs } from "../../src/core/engines.js";
import type { EngineRow, LayoutNode } from "../../src/core/types.js";
import { placeSession } from "../../src/ui/pane-layout.js";
import { setup, tempDir } from "./fixtures/service-harness.js";

function initRepo(dir: string): void {
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["add", "README.md"], { cwd: dir, env, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, env, stdio: "ignore" });
}

describe("saved agents inside the Code panel", () => {
  it("persists agentId and launch options in pane layouts and rejects invalid types", () => {
    const ctx = setup();
    try {
      const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
      const layout: LayoutNode = {
        kind: "pane",
        id: "p1",
        launch: {
          type: "engine",
          engineId: "argy",
          agentId: "director",
          model: "sonnet",
          effort: "high",
          cliMode: "acceptEdits",
          swarm: true,
        },
      };
      ctx.svc.saveLayout(ws.id, layout);
      expect(ctx.svc.getLayout(ws.id)).toEqual(layout);

      // Malformed optional fields fail validation rather than corrupting saved layouts.
      expect(() =>
        ctx.svc.saveLayout(ws.id, {
          kind: "pane",
          id: "p2",
          launch: { type: "engine", engineId: "argy", agentId: 123 as unknown as string },
        }),
      ).toThrow(/not valid/i);
    } finally {
      ctx.svc.close();
    }
  });

  it("matches idle engine panes by both engineId and agentId in placeSession", () => {
    const base: LayoutNode = { kind: "pane", id: "p-plain", launch: { type: "engine", engineId: "claude" } };
    const agentLaunch = { type: "engine" as const, engineId: "claude", agentId: "director" };
    // Must NOT reuse a plain idle pane for a saved agent.
    const placedAgent = placeSession(base, agentLaunch, { newId: "p-agent", idle: () => true });
    expect(placedAgent.paneId).toBe("p-agent");
    expect(placedAgent.layout.kind).toBe("split");

    // SHOULD reuse an idle pane that already belongs to the exact same saved agent.
    const agentIdle: LayoutNode = { kind: "pane", id: "p-dir", launch: agentLaunch };
    const reused = placeSession(agentIdle, agentLaunch, { newId: "p-other", idle: () => true });
    expect(reused.paneId).toBe("p-dir");
    expect(reused.layout).toBe(agentIdle);
  });

  it("emits Claude --allowedTools without empty --append-system-prompt when allowVibeforge is true", () => {
    const claude: EngineRow = { id: "claude", label: "Claude Code", bin: "claude", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] };
    const argv = instructionArgs(claude, "", { allowVibeforge: true });
    expect(argv).toContain("--allowedTools");
    expect(argv.some((arg) => arg.startsWith("Bash(vibeforge "))).toBe(true);
    expect(argv).not.toContain("--append-system-prompt");

    const withNote = instructionArgs(claude, "You are the lead.", { allowVibeforge: true });
    expect(withNote).toContain("--allowedTools");
    expect(withNote).toContain("--append-system-prompt");
    expect(withNote.at(-1)).toBe("You are the lead.");
  });

  it("enforces cwdAllowed, injects empty-prompt fallback, and passes allowVibeforge + lead instructions in startEngine", async () => {
    const ctx = setup();
    try {
      ctx.svc.saveEngines([
        { id: "claude", label: "Claude Code", bin: "argy", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
      ]);
      ctx.svc.saveSettings({ agentTalk: { ...ctx.svc.getSettings().agentTalk, on: true, lead: "claude" } });
      const agent = ctx.svc.saveAgent({ name: "Director", brief: "Lead the studio.", engine: "claude", places: [ctx.place] });
      const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
      const outside = ctx.svc.addWorkspace(tempDir()).workspaces[1];

      await expect(ctx.svc.startEngine({ workspaceId: outside.id, engineId: "claude", agentId: agent.id })).rejects.toThrow(/not allowed/i);
      await expect(ctx.svc.startEngine({ workspaceId: ws.id, engineId: "claude", agentId: "missing-agent" })).rejects.toThrow(/no longer exists/i);

      const started = await ctx.svc.startEngine({ workspaceId: ws.id, engineId: "claude", agentId: agent.id, effort: "high", swarm: true });
      const argv = ctx.spawns[0].argv;
      const joined = argv.join(" ");
      expect(joined).toContain("Lead the studio.");
      expect(joined).toContain("Read this, then wait for my first instruction.");
      expect(argv).toContain("--allowedTools");
      expect(argv).toContain("--append-system-prompt");
      expect(ctx.svc.listLive().find((s) => s.ptyId === started.ptyId)).toMatchObject({
        origin: "code",
        agentId: agent.id,
        workspaceId: ws.id,
        engineId: "claude",
        launchOptions: { effort: "high", swarm: true },
      });
    } finally {
      ctx.svc.close();
    }
  });

  it("routes launchAgent into Code with full workspace ownership while keeping error guards", async () => {
    const ctx = setup();
    try {
      const agent = ctx.svc.saveAgent({ name: "Scout", brief: "Explore carefully.", engine: "argy", places: [ctx.place] });
      const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
      const outside = ctx.svc.addWorkspace(tempDir()).workspaces[1];

      const launched = await ctx.svc.launchAgent(ws.id, agent.id, "Check routes.");
      expect(launched.started).toBe(true);
      expect(launched.chatId).toBe("");
      const live = ctx.svc.listLive().find((s) => s.ptyId === launched.ptyId);
      expect(live).toMatchObject({ origin: "code", workspaceId: ws.id, agentId: agent.id, orchestrated: true });
      await expect(ctx.svc.launchAgent(ws.id, agent.id, "Again")).rejects.toThrow(/already running/);
      await expect(ctx.svc.launchAgent(outside.id, agent.id, "No")).rejects.toThrow(/not allowed/);
    } finally {
      ctx.svc.close();
    }
  });

  it("launches a saved agent in a new git review copy via startInCopy and validates before creating a worktree", async () => {
    const ctx = setup();
    try {
      initRepo(ctx.place);
      const agent = ctx.svc.saveAgent({ name: "Builder", brief: "Ship cleanly.", engine: "argy", places: [ctx.place] });
      const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];

      // Invalid effort fails before creating any worktree copy.
      await expect(
        ctx.svc.startInCopy({ workspaceId: ws.id, agentId: agent.id, branch: "bad-opt", effort: "bogus-level" }),
      ).rejects.toThrow();
      expect(ctx.svc.orchestratorView().copies ?? []).toHaveLength(0);

      const res = await ctx.svc.startInCopy({
        workspaceId: ws.id,
        agentId: agent.id,
        branch: "feat-demo",
        prompt: "Build it.",
      });
      expect(res.branch).toContain("feat-demo");
      expect(res.workspaceId).not.toBe(ws.id);
      expect(ctx.svc.listLive().find((s) => s.ptyId === res.ptyId)).toMatchObject({
        origin: "code",
        agentId: agent.id,
        workspaceId: res.workspaceId,
      });
    } finally {
      ctx.svc.close();
    }
  });
});
