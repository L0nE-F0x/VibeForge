import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commandTouchesProtectedPath,
  copyPatternTouchesProtected,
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

describe("commands that reach a protected path without naming it plainly", () => {
  const homeDir = "/home/tester";
  const cwd = "/home/tester/Projects/app";
  const touches = (command: string, patterns: readonly string[] = DEFAULT_PROTECTED_PATHS) => commandTouchesProtectedPath(command, patterns, { homeDir, cwd });

  // The 2026-12-07 review's variants: [command, blocked before, blocked now]. What still passes
  // builds the path at run time or reads no path at all: this is a policy for honest commands, not a sandbox.
  const variants: [string, boolean, boolean][] = [
    ["cat ~/.ssh/id_rsa", true, true],
    ["cat $HOME/.ssh/id_rsa", true, true],
    ['cat "$' + '{HOME}/.ssh/id_rsa"', true, true],
    ["cat /home/tester/.ssh/id_rsa", true, true],
    ["cat ../../.ssh/id_rsa", true, true],
    ["cat .env", true, true],
    ["cat ./.env", true, true],
    ["cat cert.pem", true, true],
    ["git show HEAD:.env", true, true],
    ["cat ~/.ss\\h/id_rsa", true, true],
    ["cat ~/.s''sh/id_rsa", true, true],
    ["cat cert.p''em", true, true],
    ["cat < .env", true, true],
    ["cat<.env", true, true],
    ["x=.env;cat $x", true, true],
    ["cat ~/.config/gh/hosts.yml", true, true],
    // Globs
    ["cat ~/.s*h/id_rsa", false, true],
    ["cat ~/.ss?/id_rsa", false, true],
    ["cat ~/.ss[h]/id_rsa", false, true],
    ["cat ~/.{ssh,x}/id_rsa", false, true],
    ["cat ~/.config/g?/hosts.yml", false, true],
    ["cat .e*", false, true],
    ["cat .en?", false, true],
    ["cat .[e]nv", false, true],
    ["find . -name '.e*' | xargs cat", false, true],
    ["cat cert.p*", false, true],
    ["cat *.p?m", false, true],
    // Other spellings of home
    ["cat /home/$USER/.ssh/id_rsa", false, true],
    ["cat ~tester/.ssh/id_rsa", false, true],
    ["cat $" + "{HOME:-x}/.ssh/id_rsa", false, true],
    ["H=$HOME; cat $H/.ssh/id_rsa", false, true],
    ["d=.ssh; cat ~/$d/id_rsa", false, true],
    // A change of folder first
    ["cd ~ && cat .ssh/id_rsa", false, true],
    ["cd && cat .ssh/id_rsa", false, true],
    ["cd $HOME; cat .aws/credentials", false, true],
    ["cd /home/tester && cat .gnupg/secring.gpg", false, true],
    // A command inside a quoted string
    ['bash -c "cat ~/.ssh/id_rsa"', false, true],
    ["sh -c 'cat .env'", false, true],
    ['eval "cat ~/.s""sh/id_rsa"', false, true],
    ["python3 -c \"print(open('/home/tester/.ssh/id_rsa').read())\"", false, true],
    ['echo "$(cat ~/.aws/credentials)"', false, true],
    // Sweeping a folder a protected one is in
    ["tar czf /tmp/h.tgz ~", false, true],
    ["tar czf /tmp/h.tgz -C ~ .", false, true],
    ["cp -r ~ /tmp/copy", false, true],
    ["zip -r /tmp/home.zip $HOME", false, true],
    ["rsync -a ~/ backup:home/", false, true],
    ["grep -r PRIVATE ~", false, true],
    ["find ~ -name 'id_*' -exec cat {} +", false, true],
    ["cp -r ~/.config /tmp/c", false, true],
    ["ls -lR ~", false, true],
    ["tar -C ~ -czf /tmp/k.tgz .ssh", false, true],
    ["git -C ~ show HEAD:.ssh/config", false, true],
    ["ls ~/.ss[h]", false, true],
    ["node -e \"console.log(require('fs').readFileSync('.env','utf8'))\"", false, true],
    // Commands that print a stored credential
    ["gh auth token", false, true],
    ["aws configure export-credentials", false, true],
    // New in the default list
    ["cat ~/.config/vibeforge/settings.json", false, true],
    ["cat ~/.netrc", false, true],
    // Still through: the path is put together when the command runs, or none is read.
    ["cat ~/.$(echo ssh)/id_rsa", false, false],
    ["cat $HOME/.`echo ssh`/id_rsa", false, false],
    ["cat $(echo ~)/.ssh/id_rsa", false, false],
    ["python3 -c \"import os;print(open(os.path.expanduser('~')+'/.ss'+'h/id_rsa').read())\"", false, false],
    ["cat $(ls -a | grep env)", false, false],
    ["base64 -d <<< Y2F0IH4vLnNzaC9pZF9yc2E= | sh", false, false],
    ["cat ~/.claude/.credentials.json", false, false],
    ["printenv", false, false],
    ["ssh-add -L", false, false],
    ["git config --global --list", false, false],
  ];

  it.each(variants)("%s", (command, _before, now) => {
    expect(touches(command) !== null).toBe(now);
  });

  it("blocks 58 of these 68 variants, where 16 were blocked before", () => {
    expect(variants.filter(([, before]) => before)).toHaveLength(16);
    expect(variants.filter(([, , now]) => now)).toHaveLength(58);
  });

  it("names the pattern that was reached", () => {
    expect(touches("cat ~/.s*h/id_rsa")).toBe("~/.ssh");
    expect(touches("cat .e*")).toBe(".env*");
    expect(touches("cat *.p?m")).toBe("*.pem");
    expect(touches("cd ~ && cat .aws/credentials")).toBe("~/.aws");
    expect(touches("gh auth token")).toBe("~/.config/gh");
    // A credential command is only refused when its store is protected.
    expect(touches("gh auth token", ["~/.ssh"])).toBeNull();
    expect(touches("tar czf x.tgz ~", [".env*", "*.pem"])).toBeNull();
    expect(touches("tar czf x.tgz /srv", ["/srv/vault/keys"])).toBe("/srv/vault/keys");
  });

  // Everyday commands, each of which a looser rule would refuse.
  const allowed = [
    "npm test",
    "npm run build && git status",
    'git add . && git commit -m "document .env handling"',
    "git log --oneline -5",
    "ls -la ~",
    "ls -ltr ~",
    'echo -e "read .env first"',
    'git -c user.name="A Dev" commit -m "keep ~/.ssh out of it"',
    "sed -e 's/foo/bar/' README.md",
    "ls ~/.config",
    "ls *.ts",
    "cat package.json",
    "cat .env.example",
    "rm -rf dist/*",
    "cat src/*",
    "echo *",
    "eslint src/*",
    'prettier --write "src/**/*.{ts,tsx}"',
    "cat .eslintrc.*",
    "ls *.json *.md",
    "du -sh ~/*",
    "cp -r dist ~/Desktop/site",
    "cp -r build ~",
    "mv ~/Downloads/a.txt .",
    "tar xzf ~/Downloads/app.tgz -C ~/apps",
    "tar czf ~/backup.tgz src",
    "zip -r site.zip dist",
    "find . -name '*.ts'",
    "find ~/Projects -maxdepth 2 -name package.json",
    "rg TODO src",
    "grep -r foo .",
    "rsync -a ./ deploy@host:/srv/app/",
    "scp -r dist host:/var/www",
    "tree -L 2",
    "cat ~/notes/todo.md",
    "git -C ~/Projects/app status",
    "cd ~/Projects/app && npm ci",
    "cd ~ && ls",
    "cd ~ && tar czf docs.tgz Documents",
    'python3 -c "print(1 + 1)"',
    'bash -c "npm test"',
    "echo $HOME",
    "gh pr list",
    "gh auth status",
    "aws s3 ls",
    "docker run --rm -v ~/Projects/app:/app node:22 npm test",
  ];

  it.each(allowed)("lets through: %s", (command) => {
    expect(touches(command)).toBeNull();
  });

  it("refuses a copy's file list written around a protected name", () => {
    const check = (...files: string[]) => copyPatternTouchesProtected(files, DEFAULT_PROTECTED_PATHS, { homeDir, cwd, allowDefaultEnv: true });
    expect(check("*.pem")).toBe("*.pem");
    expect(check("certs/*.p?m")).toBe("*.pem");
    expect(check("*.{key,pem}")).toBe("*.pem");
    expect(check("cert.p*")).toBe("*.pem");
    // The default `.env*` is a copy's own to bring; nothing else about it changes.
    expect(check(".env*", ".e*", "node_modules", "*.local", "config/*.json")).toBeNull();
    expect(copyPatternTouchesProtected([".e*"], DEFAULT_PROTECTED_PATHS, { homeDir, cwd })).toBe(".env*");
  });

  it("covers the stores added to the defaults, and leaves VibeForge's own data folder alone", () => {
    for (const store of ["~/.netrc", "~/.npmrc", "~/.docker/config.json", "~/.kube/config", "~/.config/vibeforge/settings.json"]) {
      expect(matchProtectedPath(store, DEFAULT_PROTECTED_PATHS, { homeDir, resolveSymlinks: false }), store).not.toBeNull();
    }
    expect(matchProtectedPath("~/.local/share/vibeforge/logs/vibeforge.log", DEFAULT_PROTECTED_PATHS, { homeDir, resolveSymlinks: false })).toBeNull();
    expect(matchProtectedPath("~/.claude/projects/x/session.jsonl", DEFAULT_PROTECTED_PATHS, { homeDir, resolveSymlinks: false })).toBeNull();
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
