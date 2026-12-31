import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ACCOUNT_ENV_VARS, ACCOUNT_PROVIDERS, providerForEngine } from "../../src/shared/accounts.js";
import {
  applyEnvOverrides,
  prepareAccountHome,
  readAccountIdentity,
  SHIM_MARKER,
  syncActiveShellState,
} from "../../src/core/accounts.js";
import { PlanWatcher } from "../../src/core/plans.js";
import { plannerEnv } from "../../src/core/service/orchestrator.js";
import { TeamService, type DeskHost, type SpawnRequest } from "../../src/core/team-service.js";

const dirs: string[] = [];
const services: TeamService[] = [];

function tempDir(prefix = "vf-accounts-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeJwt(payload: object): string {
  const enc = (obj: object) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${enc({ alg: "none", typ: "JWT" })}.${enc(payload)}.sig`;
}

function createHarness(engines?: Array<{ id: string; label: string; bin: string; args?: string[]; promptArgs?: string[]; continueArgs?: string[] }>) {
  const configRoot = tempDir("vf-acc-cfg-");
  const dataRoot = tempDir("vf-acc-dat-");
  const home = tempDir("vf-acc-home-");
  const project = tempDir("vf-acc-proj-");
  const rows = engines ?? [
    { id: "claude", label: "Claude Code", bin: "claude", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
    { id: "codex", label: "Codex", bin: "codex", args: [], promptArgs: ["{prompt}"], continueArgs: ["resume", "--last"] },
    { id: "agy", label: "Antigravity CLI", bin: "agy", args: [], promptArgs: ["-i", "{prompt}"], continueArgs: ["--continue"] },
    { id: "gemini", label: "Gemini CLI", bin: "gemini", args: [], promptArgs: ["-i", "{prompt}"], continueArgs: ["--resume", "latest"] },
    { id: "grok", label: "Grok Build", bin: "grok", args: [], promptArgs: ["{prompt}"], continueArgs: ["--continue"] },
  ];
  fs.writeFileSync(path.join(configRoot, "engines.json"), JSON.stringify({ engines: rows, seedRevision: 3 }));
  const spawns: SpawnRequest[] = [];
  const killed: string[] = [];
  let seq = 0;
  let svc!: TeamService;
  const host: DeskHost = {
    async spawn(request) {
      seq += 1;
      spawns.push(request);
      return { ptyId: `pty-${seq}`, pid: 2000 + seq };
    },
    async send() {},
    async kill(ptyId) {
      killed.push(ptyId);
      setTimeout(() => void svc.onPtyExit(ptyId, 0, 1), 2);
    },
    async record() {},
    resolveBin: (bin) => (rows.some((row) => row.bin === bin) ? `/usr/bin/${bin}` : null),
    notify: () => {},
    snapshotGit: async () => "not a git repo\n",
    gitHead: async () => null,
  };
  svc = new TeamService({ configRoot, dataRoot, home, appStartedAt: new Date(), now: () => new Date(Date.parse("2026-12-31T12:00:00Z")), host });
  services.push(svc);
  const ws = svc.addWorkspace(project).lastWorkspaceId!;
  return { svc, host, spawns, killed, configRoot, dataRoot, home, project, workspaceId: ws };
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const svc of services.splice(0)) {
    try {
      svc.close();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("multi-account registry and core provisioning", () => {
  it("maps engines declaratively and lists expected env vars", () => {
    expect(providerForEngine({ id: "claude", bin: "claude" })?.id).toBe("claude");
    expect(providerForEngine({ id: "codex", bin: "/usr/bin/codex" })?.id).toBe("codex");
    expect(providerForEngine({ id: "agy", bin: "agy" })?.mode).toBe("single-login");
    expect(providerForEngine({ id: "gemini", bin: "gemini" })?.envVar).toBe("GEMINI_CLI_HOME");
    expect(providerForEngine({ id: "grok", bin: "grok" })?.envVar).toBe("GROK_HOME");
    expect(providerForEngine({ id: "kimi", bin: "kimi" })?.envVar).toBe("KIMI_CODE_HOME");
    expect(providerForEngine({ id: "copilot", bin: "copilot" })?.envVar).toBe("COPILOT_HOME");
    expect(providerForEngine({ id: "custom-tool", bin: "aider" })).toBeNull();
    expect(ACCOUNT_ENV_VARS).toContain("CLAUDE_CONFIG_DIR");
    expect(ACCOUNT_ENV_VARS).toContain("CODEX_HOME");
    expect(ACCOUNT_ENV_VARS).toContain("GEMINI_CLI_HOME");
    expect(ACCOUNT_ENV_VARS).toContain("OMARCHY_AGENT_CLAUDE_HOME");
  });

  it("keeps single-account providers completely untouched (no accounts.json, no env overrides, no shims)", async () => {
    const h = createHarness();
    await h.svc.startEngine({ workspaceId: h.workspaceId, engineId: "claude" });
    expect(h.spawns[0].env).toBeUndefined();
    expect(fs.existsSync(path.join(h.configRoot, "accounts.json"))).toBe(false);
    expect(fs.existsSync(path.join(h.dataRoot, "bin", "claude"))).toBe(false);
    expect(h.svc.activeAccountEnv()).toEqual({});
    expect(h.svc.activeAccountHomeProvider?.("claude")).toBeNull();
  });

  it("skips reading local CLI credential files until a provider has two or more accounts", () => {
    const h = createHarness();
    const now = Date.parse("2026-12-31T12:00:00Z");
    const claudeDir = path.join(h.home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "t".repeat(40), expiresAt: now + 60_000, rateLimitTier: "default_claude_max_5x", subscriptionType: "max" } }),
    );
    fs.writeFileSync(path.join(h.home, ".claude.json"), JSON.stringify({ oauthAccount: { emailAddress: "solo@example.com", organizationName: "Solo" } }));

    const single = h.svc.listAccounts().find((p) => p.id === "claude");
    expect(single?.accounts[0].identity).toEqual({ signedIn: false, unchecked: true });

    h.svc.addAccount({ provider: "claude", label: "Work" });
    const multi = h.svc.listAccounts().find((p) => p.id === "claude");
    expect(multi?.accounts[0].identity).toEqual({ signedIn: true, email: "solo@example.com", org: "Solo", plan: "Max 5x" });
  });

  it("provisions isolated 0700 dirs with shared symlinks and copies only non-secret Claude settings", () => {
    const home = tempDir("vf-home-");
    const target = tempDir("vf-target-");
    const claudePrimary = path.join(home, ".claude");
    fs.mkdirSync(path.join(claudePrimary, "projects"), { recursive: true });
    fs.writeFileSync(path.join(claudePrimary, "settings.json"), '{"theme":"dark"}\n');
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        oauthAccount: { emailAddress: "main@example.com", accountUuid: "secret-uuid" },
        mcpServers: { demo: { command: "echo" } },
        theme: "dark",
        hasCompletedOnboarding: true,
      }),
    );

    prepareAccountHome(ACCOUNT_PROVIDERS.claude, target, home);
    expect(fs.statSync(target).mode & 0o777).toBe(0o700);
    expect(fs.lstatSync(path.join(target, "projects")).isSymbolicLink()).toBe(true);
    expect(fs.realpathSync(path.join(target, "projects"))).toBe(fs.realpathSync(path.join(claudePrimary, "projects")));
    expect(fs.lstatSync(path.join(target, "settings.json")).isSymbolicLink()).toBe(true);

    const carried = JSON.parse(fs.readFileSync(path.join(target, ".claude.json"), "utf8"));
    expect(carried.mcpServers).toEqual({ demo: { command: "echo" } });
    expect(carried.theme).toBe("dark");
    expect(carried.hasCompletedOnboarding).toBe(true);
    // Must never copy oauthAccount into the secondary profile.
    expect(carried.oauthAccount).toBeUndefined();
  });

  it("reads display-safe identities for Claude, Codex, Gemini, Grok, Kimi, Copilot without returning tokens", () => {
    const now = Date.parse("2026-12-31T12:00:00Z");
    const home = tempDir("vf-id-home-");
    const secret = "super-secret-oauth-token-1234567890";

    // Claude
    const claudeDir = path.join(home, ".claude");
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(
      path.join(claudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: secret, expiresAt: now + 60_000, rateLimitTier: "default_claude_max_5x", subscriptionType: "max" } }),
    );
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({ oauthAccount: { emailAddress: "dev@claude.test", organizationName: "Acme" } }),
    );
    const claudeId = readAccountIdentity(ACCOUNT_PROVIDERS.claude, claudeDir, home, now);
    expect(claudeId).toEqual({ signedIn: true, email: "dev@claude.test", org: "Acme", plan: "Max 5x" });
    expect(JSON.stringify(claudeId)).not.toContain(secret);

    // Codex
    const codexDir = path.join(home, ".codex");
    fs.mkdirSync(codexDir, { recursive: true });
    const codexIdToken = makeJwt({ email: "dev@openai.test", "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } });
    const codexAccess = makeJwt({ exp: Math.floor((now + 60_000) / 1000) });
    fs.writeFileSync(path.join(codexDir, "auth.json"), JSON.stringify({ tokens: { access_token: codexAccess, id_token: codexIdToken } }));
    const codexId = readAccountIdentity(ACCOUNT_PROVIDERS.codex, codexDir, home, now);
    expect(codexId).toEqual({ signedIn: true, email: "dev@openai.test", plan: "Pro" });
    expect(JSON.stringify(codexId)).not.toContain(codexAccess);

    // Gemini CLI
    const geminiDir = path.join(home, ".gemini");
    fs.mkdirSync(geminiDir, { recursive: true });
    fs.writeFileSync(path.join(geminiDir, "google_accounts.json"), JSON.stringify({ active: "dev@google.test" }));
    fs.writeFileSync(path.join(geminiDir, "oauth_creds.json"), JSON.stringify({ access_token: secret, refresh_token: "rt" }));
    expect(readAccountIdentity(ACCOUNT_PROVIDERS.gemini, home, home, now)).toEqual({ signedIn: true, email: "dev@google.test" });

    // Grok
    const grokDir = path.join(home, ".grok");
    fs.mkdirSync(grokDir, { recursive: true });
    fs.writeFileSync(path.join(grokDir, "auth.json"), JSON.stringify({ "https://auth.x.ai::1": { key: secret, email: "dev@x.ai", expires_at: "2027-01-01T00:00:00Z" } }));
    fs.writeFileSync(path.join(grokDir, "settings_cache.json"), JSON.stringify({ payload: JSON.stringify({ settings: { subscription_tier_display: "SuperGrok" } }) }));
    expect(readAccountIdentity(ACCOUNT_PROVIDERS.grok, grokDir, home, now)).toEqual({ signedIn: true, email: "dev@x.ai", plan: "SuperGrok" });

    // Kimi
    const kimiDir = path.join(home, ".kimi-code");
    fs.mkdirSync(path.join(kimiDir, "credentials"), { recursive: true });
    fs.writeFileSync(path.join(kimiDir, "credentials", "kimi-code.json"), JSON.stringify({ access_token: makeJwt({ exp: Math.floor((now - 10_000) / 1000) }) }));
    expect(readAccountIdentity(ACCOUNT_PROVIDERS.kimi, kimiDir, home, now)).toEqual({ signedIn: true, expired: true });

    // Copilot
    const copilotDir = path.join(home, ".copilot");
    fs.mkdirSync(copilotDir, { recursive: true });
    fs.writeFileSync(path.join(copilotDir, "hosts.json"), JSON.stringify({ "github.com": { user: "octocat", oauth_token: secret } }));
    expect(readAccountIdentity(ACCOUNT_PROVIDERS.copilot, copilotDir, home, now)).toEqual({ signedIn: true, email: "octocat" });

    // Antigravity: never inspects OAuth tokens
    expect(readAccountIdentity(ACCOUNT_PROVIDERS.agy, path.join(home, ".gemini", "antigravity-cli"), home, now)).toEqual({ signedIn: false });
  });

  it("writes working POSIX shell shims that switch dynamically and clean up on single-account rollback", () => {
    const dataRoot = tempDir("vf-shim-data-");
    const userHome = tempDir("vf-shim-home-");
    const fakeBin = tempDir("vf-shim-bin-");
    const realCli = path.join(fakeBin, "claude");
    fs.writeFileSync(realCli, '#!/bin/sh\nprintf "DIR=%s|PIN=%s\\n" "$' + '{CLAUDE_CONFIG_DIR:-UNSET}" "$' + '{OMARCHY_AGENT_CLAUDE_HOME:-UNSET}"\n', { mode: 0o755 });

    const accounts = [
      { id: "main", label: "Main", primary: true },
      { id: "work", label: "Work", primary: false },
    ];
    syncActiveShellState(ACCOUNT_PROVIDERS.claude, accounts, "work", userHome, dataRoot);
    const shimPath = path.join(dataRoot, "bin", "claude");
    expect(fs.readFileSync(shimPath, "utf8")).toContain(SHIM_MARKER);
    const envPath = `${path.join(dataRoot, "bin")}:${fakeBin}:/usr/bin:/bin`;

    const workRun = spawnSync(shimPath, [], { encoding: "utf8", env: { PATH: envPath } });
    expect(workRun.status).toBe(0);
    expect(workRun.stdout.trim()).toBe(`DIR=${path.join(dataRoot, "accounts", "claude", "work")}|PIN=${path.join(dataRoot, "accounts", "claude", "work")}`);

    syncActiveShellState(ACCOUNT_PROVIDERS.claude, accounts, "main", userHome, dataRoot);
    const mainRun = spawnSync(shimPath, [], { encoding: "utf8", env: { PATH: envPath, CLAUDE_CONFIG_DIR: "/stale" } });
    expect(mainRun.status).toBe(0);
    expect(mainRun.stdout.trim()).toBe("DIR=UNSET|PIN=UNSET");

    // Reverting to 1 account cleans up pointer and shim.
    syncActiveShellState(ACCOUNT_PROVIDERS.claude, [accounts[0]], "main", userHome, dataRoot);
    expect(fs.existsSync(shimPath)).toBe(false);
    expect(fs.existsSync(path.join(dataRoot, "accounts", "active", "claude"))).toBe(false);
  });

  it("applies nullable env overrides in applyEnvOverrides and plannerEnv", () => {
    const merged = applyEnvOverrides({ CLAUDE_CONFIG_DIR: "/old", KEEP: "yes" }, { CLAUDE_CONFIG_DIR: null, CODEX_HOME: "/work" });
    expect(merged.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(merged.CODEX_HOME).toBe("/work");
    expect(merged.KEEP).toBe("yes");

    const cleaned = plannerEnv({ ...merged, ELECTRON_RUN_AS_NODE: "1", VIBEFORGE_DEBUG: "1" });
    expect(cleaned.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(cleaned.VIBEFORGE_DEBUG).toBeUndefined();
    expect(cleaned.CODEX_HOME).toBe("/work");
    expect(cleaned.NO_COLOR).toBe("1");
  });
});

describe("AccountsDesk switching, handoff, validation, and single-login honesty", () => {
  it("adds, renames, switches back and forth in one click, and removes safely without touching external dirs", async () => {
    const h = createHarness();
    const externalDir = tempDir("vf-ext-codex-");

    // Reject single-login Antigravity CLI honestly.
    expect(() => h.svc.addAccount({ provider: "agy", label: "Work" })).toThrow(/system keyring/i);
    await expect(h.svc.useAccount("agy", "work")).rejects.toThrow(/system keyring/i);

    const claudeWork = h.svc.addAccount({ provider: "claude", label: "Work" });
    expect(claudeWork.managed).toBe(true);
    expect(claudeWork.active).toBe(false);

    const codexExt = h.svc.addAccount({ provider: "codex", label: "Team", existingHome: externalDir });
    expect(codexExt.managed).toBe(false);
    expect(codexExt.home).toBe(path.resolve(externalDir));

    // Reject duplicate existing folder and primary folder.
    fs.mkdirSync(path.join(h.home, ".codex"), { recursive: true });
    expect(() => h.svc.addAccount({ provider: "codex", label: "Dup", existingHome: externalDir })).toThrow(/already used/i);
    expect(() => h.svc.addAccount({ provider: "codex", label: "Prim", existingHome: path.join(h.home, ".codex") })).toThrow(/primary/i);

    // Start Claude on Main inside Code pane p1.
    const firstLaunch = await h.svc.startEngine({ workspaceId: h.workspaceId, engineId: "claude", paneId: "p1" });
    expect(h.spawns[0].env?.CLAUDE_CONFIG_DIR).toBeNull();
    expect(h.svc.listLive().find((s) => s.ptyId === firstLaunch.ptyId)?.accountId).toBe("main");

    // One-click switch to Work: idle pane hands off seamlessly into Work on the same pane!
    const switched = await h.svc.useAccount("claude", claudeWork.id);
    expect(switched).toMatchObject({ provider: "claude", previousId: "main", activeId: claudeWork.id, changed: true, switchedPanes: 1, keptRunning: 0 });
    expect(h.killed).toContain(firstLaunch.ptyId);
    expect(h.spawns[1].env?.CLAUDE_CONFIG_DIR).toBe(claudeWork.home);
    const liveWork = h.svc.listLive().find((s) => s.ptyId === "pty-2");
    expect(liveWork?.accountId).toBe(claudeWork.id);
    expect(liveWork?.paneId).toBe("p1");

    // Rename live account updates live session label.
    const renamed = h.svc.renameAccount("claude", claudeWork.id, "Client A");
    expect(renamed.label).toBe("Client A");
    expect(h.svc.listLive().find((s) => s.ptyId === "pty-2")?.accountLabel).toBe("Client A");

    // Cannot remove primary or in-use account.
    expect(() => h.svc.removeAccount("claude", "main")).toThrow(/primary/i);
    expect(() => h.svc.removeAccount("claude", claudeWork.id)).toThrow(/running session/i);

    // Mark pane busy: switching back to Main keeps the busy session running untouched!
    h.svc.onPtyActivity("pty-2", true);
    const backBusy = await h.svc.useAccount("claude", "main");
    expect(backBusy).toMatchObject({ provider: "claude", previousId: claudeWork.id, activeId: "main", changed: true, switchedPanes: 0, keptRunning: 1 });
    expect(h.svc.isLive("pty-2")).toBe(true);

    // Once idle, explicit one-click handoff moves that pane to Main.
    h.svc.onPtyActivity("pty-2", false);
    const handoff = await h.svc.handoffAccountPane("pty-2");
    expect(handoff.switched).toBe(true);
    expect(h.spawns[2].env?.CLAUDE_CONFIG_DIR).toBeNull();

    // Remove managed Claude Work account and external Codex Team account.
    h.svc.removeAccount("claude", claudeWork.id);
    expect(fs.existsSync(claudeWork.home)).toBe(false);
    expect(fs.existsSync(path.join(h.dataRoot, "bin", "claude"))).toBe(false);

    h.svc.removeAccount("codex", codexExt.id);
    // External directory MUST stay intact!
    expect(fs.existsSync(externalDir)).toBe(true);
  });

  it("launches official login terminals for env-dir and single-login providers", async () => {
    const h = createHarness();
    const work = h.svc.addAccount({ provider: "claude", label: "Work" });
    const claudeLogin = await h.svc.loginAccount("claude", work.id);
    expect(claudeLogin.title).toContain("Work");
    expect(h.spawns.at(-1)?.argv).toEqual(["/usr/bin/claude", "auth", "login"]);
    expect(h.spawns.at(-1)?.env?.CLAUDE_CONFIG_DIR).toBe(work.home);

    const agySwitch = await h.svc.loginAccount("agy", "main");
    expect(agySwitch.title).toContain("Switch login");
    expect(h.spawns.at(-1)?.argv[0]).toBe("/bin/bash");
    expect(h.spawns.at(-1)?.argv[2]).toContain("logout");
    expect(h.spawns.at(-1)?.argv[2]).toContain("login");
  });

  it("switches PlanWatcher dynamically when the active account env changes", async () => {
    const home = tempDir("vf-plan-home-");
    const workDir = tempDir("vf-plan-work-");
    const now = Date.parse("2026-12-31T12:00:00Z");
    const mainToken = "m".repeat(40);
    const workToken = "w".repeat(40);

    fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: mainToken, expiresAt: now + 3600_000 } }));
    fs.writeFileSync(path.join(workDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: workToken, expiresAt: now + 3600_000 } }));

    let active: "main" | "work" = "main";
    const seenAuth: string[] = [];
    const watcher = new PlanWatcher({
      home,
      file: path.join(tempDir("vf-plan-state-"), "plans.json"),
      env: {},
      now: () => now,
      resolveAccountEnv: () => (active === "work" ? { CLAUDE_CONFIG_DIR: workDir } : { CLAUDE_CONFIG_DIR: null }),
      activeAccountKey: () => active,
      fetch: async (_url, init) => {
        seenAuth.push(init.headers.Authorization);
        const pct = init.headers.Authorization.includes(workToken) ? 12 : 88;
        return {
          status: 200,
          text: async () => JSON.stringify({ five_hour: { utilization: pct, resets_at: new Date(now + 3600_000).toISOString() } }),
        };
      },
    });

    const first = await watcher.summary({ network: true });
    expect(first.providers[0].percent).toBe(88);
    active = "work";
    watcher.invalidateProvider("claude");
    const second = await watcher.summary({ network: true });
    expect(second.providers[0].percent).toBe(12);
    expect(seenAuth).toEqual([`Bearer ${mainToken}`, `Bearer ${workToken}`]);
  });
});
