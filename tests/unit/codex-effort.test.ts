import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { clearCodexHelpCache, codexHelpFlags, prepareCodexEffortArgs, resolveCodexHome, upgradeCodexExecArgs } from "../../src/core/codex-effort.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-codex-effort-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  clearCodexHelpCache();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("codex effort flag upgrade", () => {
  const codexRow = { id: "codex", bin: "codex", args: [] as string[] };
  const claudeRow = { id: "claude", bin: "claude", args: [] as string[] };

  it("caches Codex --help capability probes per binary path and mtime", async () => {
    expect(await codexHelpFlags("/nonexistent/codex-bin")).toEqual({ profileV2: false, execEffort: false, execWebSearch: false });

    const dir = tempDir();
    const bin = path.join(dir, "codex");
    fs.writeFileSync(bin, "#!/bin/sh\n", { mode: 0o755 });
    let calls = 0;
    const probe = async (_bin: string, args: string[]) => {
      calls += 1;
      if (args[0] === "--help") return "  -p, --profile <CONFIG_PROFILE_V2>\n    Layer $CODEX_HOME/<name>.config.toml on top of the base user config\n";
      return "  --effort <LEVEL>\n  --web-search <MODE>\n";
    };
    const first = await codexHelpFlags(bin, probe);
    const second = await codexHelpFlags(bin, probe);
    expect(first).toEqual({ profileV2: true, execEffort: true, execWebSearch: true });
    expect(second).toEqual(first);
    expect(calls).toBe(2);

    // Exercise the real default help probe against an executable shell script.
    const realBin = path.join(dir, "real-codex");
    fs.writeFileSync(realBin, '#!/bin/sh\necho "Layer $CODEX_HOME/<name>.config.toml --effort --web-search"\n', { mode: 0o755 });
    expect(await codexHelpFlags(realBin)).toEqual({ profileV2: true, execEffort: true, execWebSearch: true });
  });

  it("resolves CODEX_HOME from explicit home, env, Omarchy account home, or ~/.codex", async () => {
    expect(await resolveCodexHome({ home: "/tmp/h", env: { CODEX_HOME: "/tmp/env" } })).toBe("/tmp/h/.codex");
    expect(await resolveCodexHome({ env: { CODEX_HOME: " /tmp/env " } })).toBe("/tmp/env");
    expect(await resolveCodexHome({ env: {}, accountHome: async () => "/tmp/omarchy-codex" })).toBe("/tmp/omarchy-codex");
    expect(await resolveCodexHome({ env: {}, accountHome: async () => null })).toBe(path.join(os.homedir(), ".codex"));
  });

  it("replaces -c model_reasoning_effort with -p vibeforge-effort-<level> without touching config.toml", async () => {
    const home = tempDir();
    const codexHome = path.join(home, ".codex");
    fs.mkdirSync(codexHome, { recursive: true });
    const configPath = path.join(codexHome, "config.toml");
    fs.writeFileSync(configPath, 'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n');

    const flags = { profileV2: true, execEffort: true, execWebSearch: true };
    const args = ["-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="ultra"'];
    const upgraded = await prepareCodexEffortArgs(codexRow, "/bin/codex", args, { home, flags });
    expect(upgraded).toEqual(["-m", "gpt-6.3-astra", "-p", "vibeforge-effort-ultra"]);

    const profileFile = path.join(codexHome, "vibeforge-effort-ultra.config.toml");
    expect(fs.readFileSync(profileFile, "utf8")).toContain('model_reasoning_effort = "ultra"\n');
    expect(fs.statSync(profileFile).mode & 0o777).toBe(0o600);
    // User's config.toml stays untouched.
    expect(fs.readFileSync(configPath, "utf8")).toBe('model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n');

    // Second call reuses the existing profile file without error.
    expect(await prepareCodexEffortArgs(codexRow, "/bin/codex", args, { home, flags })).toEqual(upgraded);
  });

  it("falls back to -c when Codex lacks profile-v2, CODEX_HOME is missing, or a profile is already passed", async () => {
    const home = tempDir();
    const args = ["-m", "gpt-6.3-astra", "-c", 'model_reasoning_effort="ultra"'];

    // Missing ~/.codex directory: never creates it.
    expect(await prepareCodexEffortArgs(codexRow, "/bin/codex", args, { home, flags: { profileV2: true, execEffort: true, execWebSearch: true } })).toEqual(args);
    expect(fs.existsSync(path.join(home, ".codex"))).toBe(false);

    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    // Older Codex without profile-v2:
    expect(await prepareCodexEffortArgs(codexRow, "/bin/codex", args, { home, flags: { profileV2: false, execEffort: false, execWebSearch: false } })).toEqual(args);
    // User already configured a profile in engine args or launch args:
    expect(
      await prepareCodexEffortArgs({ ...codexRow, args: ["-p", "work"] }, "/bin/codex", args, { home, flags: { profileV2: true, execEffort: true, execWebSearch: true } }),
    ).toEqual(args);
    expect(
      await prepareCodexEffortArgs(codexRow, "/bin/codex", ["--profile=work", ...args], { home, flags: { profileV2: true, execEffort: true, execWebSearch: true } }),
    ).toEqual(["--profile=work", ...args]);
    // Non-Codex rows or args without effort stay untouched:
    expect(await prepareCodexEffortArgs(claudeRow, "/bin/claude", ["--effort", "high"], { home })).toEqual(["--effort", "high"]);
    expect(await prepareCodexEffortArgs(codexRow, "/bin/codex", ["-m", "gpt-6.3-astra"], { home })).toEqual(["-m", "gpt-6.3-astra"]);
  });

  it("upgrades codex exec -c model_reasoning_effort and -c web_search to dedicated flags and stops at --", async () => {
    const args = [
      "exec",
      "--json",
      "-c",
      'sandbox_mode="read-only"',
      "-c",
      'model_reasoning_effort="low"',
      "-c",
      'web_search="disabled"',
      "-c",
      'developer_instructions="rules"',
      "--",
      "-c",
      'model_reasoning_effort="literal-prompt"',
    ];
    const upgraded = await upgradeCodexExecArgs("/bin/codex", args, {
      flags: { profileV2: true, execEffort: true, execWebSearch: true },
    });
    expect(upgraded).toEqual([
      "exec",
      "--json",
      "-c",
      'sandbox_mode="read-only"',
      "--effort",
      "low",
      "--web-search",
      "disabled",
      "-c",
      'developer_instructions="rules"',
      "--",
      "-c",
      'model_reasoning_effort="literal-prompt"',
    ]);
    // When unsupported, keeps original args.
    expect(await upgradeCodexExecArgs("/bin/codex", args, { flags: { profileV2: false, execEffort: false, execWebSearch: false } })).toEqual(args);
    // Non-exec args untouched.
    expect(await upgradeCodexExecArgs("/bin/codex", ["-c", 'model_reasoning_effort="low"'], { flags: { profileV2: true, execEffort: true, execWebSearch: true } })).toEqual([
      "-c",
      'model_reasoning_effort="low"',
    ]);
  });
});
