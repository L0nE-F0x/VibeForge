import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commandTouchesProtectedPath,
  DEFAULT_PROTECTED_PATHS,
  isProtectedPath,
  matchProtectedPath,
  textTouchesProtectedPath,
} from "../../src/core/protected-paths.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { classifyStepRisk } from "../../src/shared/orchestrator-risk.js";
import { resolveSettingsStep } from "../../src/shared/orchestrator-settings.js";
import type { OrchestratorStep } from "../../src/shared/orchestrator.js";
import type { AuditEvent } from "../../src/shared/security.js";
import { setup as setupService } from "./fixtures/service-harness.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "vf-prot-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function write(root: string, rel: string, body: string): void {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, {
    cwd,
    stdio: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

describe("Protected Paths matcher (No-Touch Zones)", () => {
  it("matches home-anchored folders, absolute paths, and globs while preserving safe .env samples", () => {
    const homeDir = tempDir("vf-home-");
    const projDir = path.join(homeDir, "Projects", "app");
    fs.mkdirSync(projDir, { recursive: true });

    expect(matchProtectedPath("~/.ssh", DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.ssh");
    expect(matchProtectedPath(path.join(homeDir, ".ssh", "id_ed25519"), DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.ssh");
    expect(matchProtectedPath(path.join(homeDir, ".gnupg", "secring.gpg"), DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.gnupg");
    expect(matchProtectedPath(path.join(homeDir, ".aws", "credentials"), DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.aws");
    expect(matchProtectedPath(path.join(homeDir, ".config", "gh", "hosts.yml"), DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.config/gh");
    expect(matchProtectedPath(".env", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe(".env*");
    expect(matchProtectedPath("packages/web/.env.production", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe(".env*");
    expect(matchProtectedPath("certs/prod.pem", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe("*.pem");
    expect(matchProtectedPath("/etc/shadow", ["/etc/shadow"], { homeDir })).toBe("/etc/shadow");

    // Safe sample files are preserved unless explicitly listed
    expect(isProtectedPath(".env.example", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe(false);
    expect(isProtectedPath(".env.sample", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe(false);
    expect(isProtectedPath(".env.template", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe(false);
    expect(isProtectedPath(".env.example", [".env.example"], { homeDir, cwd: projDir })).toBe(true);
    expect(isProtectedPath("src/index.ts", DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe(false);

    // Symlink escaping into ~/.ssh is caught via realpathSync
    const sshDir = path.join(homeDir, ".ssh");
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(path.join(sshDir, "id_rsa"), "secret");
    const link = path.join(projDir, "harmless.txt");
    fs.symlinkSync(path.join(sshDir, "id_rsa"), link);
    expect(matchProtectedPath(link, DEFAULT_PROTECTED_PATHS, { homeDir, cwd: projDir })).toBe("~/.ssh");
  });

  it("detects shell commands and computer-use text referencing protected paths", () => {
    const homeDir = "/home/tester";
    expect(commandTouchesProtectedPath("cat .env", DEFAULT_PROTECTED_PATHS, { homeDir })).toBe(".env*");
    expect(commandTouchesProtectedPath("head -n 5 ~/.ssh/id_rsa", DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.ssh");
    expect(commandTouchesProtectedPath("cp $HOME/.aws/credentials /tmp/leak", DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.aws");
    expect(commandTouchesProtectedPath("openssl x509 -in=certs/server.pem", DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("*.pem");
    expect(textTouchesProtectedPath("open ~/.config/gh/hosts.yml", DEFAULT_PROTECTED_PATHS, { homeDir })).toBe("~/.config/gh");

    expect(commandTouchesProtectedPath("npm test && git status", DEFAULT_PROTECTED_PATHS, { homeDir })).toBeNull();
    expect(commandTouchesProtectedPath("cat .env.example", DEFAULT_PROTECTED_PATHS, { homeDir })).toBeNull();
  });
});

describe("Viby risk classification, settings lockdown, and runtime enforcement", () => {
  function stepOf(partial: Partial<OrchestratorStep>): OrchestratorStep {
    return {
      id: "s1",
      kind: "shell",
      engineId: "",
      workspaceId: "ws1",
      branch: "",
      prompt: "",
      target: "",
      asked: "",
      state: "planned",
      error: null,
      ptyId: null,
      openedWorkspaceId: null,
      ...partial,
    };
  }

  it("marks protected shell, verify, computer, copy-setup, and weakening security settings as high risk while keeping credentials and computer use user-only", () => {
    expect(classifyStepRisk(stepOf({ kind: "shell", prompt: "cat .env" }), null).risk).toBe("high");
    expect(classifyStepRisk(stepOf({ kind: "shell", prompt: "cat .env.example" }), null).risk).toBe("low");
    expect(classifyStepRisk(stepOf({ kind: "verify", prompt: "cat certs/key.pem" }), null).risk).toBe("high");
    expect(classifyStepRisk(stepOf({ kind: "computer", action: "type", prompt: "cat ~/.ssh/id_rsa" }), null).risk).toBe("high");
    expect(classifyStepRisk(stepOf({ kind: "workspace", action: "copy-setup", options: "files=*.pem" }), null).risk).toBe("high");
    expect(classifyStepRisk(stepOf({ kind: "workspace", action: "copy-setup", options: "files=.env*" }), null).risk).toBe("low");

    expect(classifyStepRisk(stepOf({ kind: "settings", target: "security.lockEnabled", prompt: "off" }), null)).toMatchObject({ risk: "high", category: "broad-settings" });
    expect(classifyStepRisk(stepOf({ kind: "settings", target: "strictOffline", prompt: "off" }), null)).toMatchObject({ risk: "high", category: "broad-settings" });
    expect(classifyStepRisk(stepOf({ kind: "settings", target: "protectedPaths", prompt: "clear" }), null)).toMatchObject({ risk: "high", category: "broad-settings" });
    expect(resolveSettingsStep({ target: "computerUse.on", prompt: "on" }, { engines: [] }).action).toBeNull();
    expect(resolveSettingsStep({ target: "security.passcode", prompt: "1234" }, { engines: [] }).action).toBeNull();
  });

  it("blocks Viby shell, inspect, copy-setup, and Step-Up/Offline violations and audits denials", async () => {
    const audited: Array<Omit<AuditEvent, "id" | "at">> = [];
    const ctx = setupService();
    ctx.svc.options.host.audit = (event) => audited.push(event);
    ctx.svc.options.host.isStepUpActive = () => true;
    ctx.svc.options.host.isStrictOffline = () => true;

    const enginesFile = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
    engines.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] });
    fs.writeFileSync(enginesFile, JSON.stringify(engines));
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "grok", mode: "plan" } });

    write(ctx.place, ".env", "API_KEY=secret\n");
    write(ctx.place, "custom.secret", "top-secret\n");
    ctx.svc.saveSettings({ security: { protectedPaths: [...DEFAULT_PROTECTED_PATHS, "*.secret"] } });
    const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];

    const answers: Array<Record<string, unknown>> = [];
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ text: "", structuredOutput: answers.shift() ?? { say: "", steps: [] } }),
      stderr: "",
      timedOut: false,
    });

    // 1. Viby shell referencing protected path is blocked
    answers.push({ say: "Reading secret.", steps: [{ kind: "shell", workspace: ws.name, prompt: "cat custom.secret" }] });
    await ctx.svc.orchestratorAsk("Read custom secret");
    const shellTurn = ctx.svc.orchestratorView().turns.at(-1)!;
    await ctx.svc.orchestratorRun(shellTurn.id);
    expect(shellTurn.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Blocked by Protected Paths in Settings → Security.",
    });

    // 2. Viby copy-setup adding *.pem is blocked
    answers.push({
      say: "Updating copy setup.",
      steps: [{ kind: "workspace", action: "copy-setup", target: ws.name, options: "files=*.pem" }],
    });
    await ctx.svc.orchestratorAsk("Copy pem files");
    const copyTurn = ctx.svc.orchestratorView().turns.at(-1)!;
    await ctx.svc.orchestratorRun(copyTurn.id);
    expect(copyTurn.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Blocked by Protected Paths in Settings → Security.",
    });

    // 3. Viby setting approval mode to "never" is blocked while Step-Up is active
    answers.push({
      say: "Switching to never ask.",
      steps: [{ kind: "settings", target: "viby.mode", prompt: "never" }],
    });
    await ctx.svc.orchestratorAsk("Never ask me");
    const stepUpTurn = ctx.svc.orchestratorView().turns.at(-1)!;
    await ctx.svc.orchestratorRun(stepUpTurn.id);
    expect(stepUpTurn.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Confirm your passcode to make this change.",
    });

    // 4. Viby check-updates is blocked while Strict Offline is active
    answers.push({
      say: "Checking updates.",
      steps: [{ kind: "workbench", prompt: "check-updates" }],
    });
    await ctx.svc.orchestratorAsk("Check for updates");
    const offlineTurn = ctx.svc.orchestratorView().turns.at(-1)!;
    await ctx.svc.orchestratorRun(offlineTurn.id);
    expect(offlineTurn.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Blocked while Strict Offline Mode is on.",
    });

    expect(audited.some((e) => e.action === "shell" && e.outcome === "denied")).toBe(true);
    expect(audited.some((e) => e.action === "copy-setup" && e.outcome === "denied")).toBe(true);
    expect(audited.some((e) => e.action === "settings.viby-never-ask" && e.outcome === "denied")).toBe(true);
  });

  it("blocks routines in protected folders and excludes protected files from isolated routine copies", async () => {
    const audited: Array<Omit<AuditEvent, "id" | "at">> = [];
    const ctx = setupService();
    ctx.svc.options.host.audit = (event) => audited.push(event);

    // 1. Routine targeting a protected directory is refused
    const secretFolder = tempDir("vf-secret-dir-");
    ctx.svc.saveSettings({ security: { protectedPaths: [...DEFAULT_PROTECTED_PATHS, secretFolder] } });
    const protectedAgent = ctx.svc.saveAgent({
      name: "VaultAgent",
      brief: "Audit",
      engine: "argy",
      places: [secretFolder],
      allowRoutines: true,
    });
    const blockedRoutine = ctx.svc.saveRoutine({
      name: "VaultCheck",
      agentId: protectedAgent.id,
      schedule: { kind: "every", minutes: 30 },
      prompt: "Check vault",
    });
    await expect(ctx.svc.runRoutineNow(blockedRoutine.id)).rejects.toThrow(
      "Blocked by Protected Paths in Settings → Security.",
    );
    expect(audited.some((e) => e.action === "protected-path" && e.outcome === "denied")).toBe(true);

    // 2. Isolated routine copy blocks .env and *.pem via full protectedPaths
    git(ctx.place, "init", "-q");
    write(ctx.place, ".gitignore", ".env*\n*.pem\nkeep.local\n");
    write(ctx.place, ".worktreeinclude", "keep.local\n*.pem\n");
    write(ctx.place, "index.ts", "export const x = 1;\n");
    git(ctx.place, "add", "-A");
    git(ctx.place, "commit", "-qm", "init");
    write(ctx.place, ".env", "SECRET=1\n");
    write(ctx.place, "tls.pem", "PEMDATA\n");
    write(ctx.place, "keep.local", "ok\n");

    const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    expect(ws.path).toBe(ctx.place);
    const agent = ctx.svc.saveAgent({
      name: "Nightly",
      brief: "Check",
      engine: "argy",
      places: [ctx.place],
      allowRoutines: true,
    });
    const routine = ctx.svc.saveRoutine({
      name: "NightlyCheck",
      agentId: agent.id,
      schedule: { kind: "every", minutes: 60 },
      prompt: "Run tests",
      isolated: true,
    });
    const launched = await ctx.svc.runRoutineNow(routine.id);
    expect("ptyId" in launched).toBe(true);
    const savedRoutine = ctx.svc.listRoutines().find((r) => r.id === routine.id)!;
    expect(savedRoutine.copy).not.toBeNull();
    expect(fs.existsSync(path.join(savedRoutine.copy!.path, "keep.local"))).toBe(true);
    expect(fs.existsSync(path.join(savedRoutine.copy!.path, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(savedRoutine.copy!.path, "tls.pem"))).toBe(false);
  });
});
