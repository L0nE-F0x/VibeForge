import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { freshDefaultProactiveVoice } from "../../src/shared/proactive-voice.js";
import { codexHasInstructions, instructionArgs, normalizeEngineRows, planLaunch, programOf, resumeArgsFromTranscript, seedEngines, whichBin, withAvailability } from "../../src/core/engines.js";
import { listDir } from "../../src/core/files.js";
import { cwdAllowed, isPathInside } from "../../src/core/places.js";
import { buildPreamble, MEMORY_NOTE, memoryForPrompt, taskPrompt } from "../../src/core/preamble.js";
import {
  classifyRoutineTurn,
  decideRoutineTick,
  decideRunNow,
  DEFAULT_ROUTINE_TIMEOUT_MINUTES,
  describeSchedule,
  failStreak,
  isCutOffRun,
  isQuestionForPerson,
  normalizeRoutineTimeout,
  screenAsks,
  isRoutineTimeoutValid,
  isScheduleValid,
  mostRecentSlot,
  nextFireTimes,
} from "../../src/core/routines.js";
import { allocateRunDir, normalizeRun, runFolderStamp, writeRunMeta } from "../../src/core/runs.js";
import { parseSkill, skillDocument, Store } from "../../src/core/store.js";
import { createTask, requestExecute, syncTaskWithRun } from "../../src/core/tasks.js";
import { BUILTIN_PALETTE, companionColor, contrast, listThemes, paletteFromFiles, parseFlatToml, readableMuted, readTheme, resolvePalette, toHex } from "../../src/core/theme.js";
import { BUNDLED_THEMES } from "../../src/core/themes-bundled.js";
import type { RunMeta } from "../../src/core/types.js";
import { diffSince, dirtyFiles, gitHead, leaveOutUntouched, NEW_FILE_LIMIT, snapshotGit, summarizeSnapshot } from "../../src/core/vcs.js";
import { addWorkspaceRecord, removeWorkspaceRecord, selectWorkspaceRecord, updateWorkspaceRecord } from "../../src/core/workspaces.js";
import { handoffTitle } from "../../src/core/handoff.js";
import { taskTitle } from "../../src/core/service/messages.js";
import { oneLine } from "../../src/core/service/orchestrator-utils.js";
import { titleFromPrompt } from "../../src/core/service/types.js";
import { cutText, dayHeading, dayKey, fireTime, joinArgs, shellQuote, splitArgs, timeAgo } from "../../src/shared/text.js";

function tempDir(prefix = "vibeforge-core-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("places", () => {
  it("treats a folder as inside itself and rejects a shared prefix", () => {
    expect(isPathInside("/tmp/proj", "/tmp/proj")).toBe(true);
    expect(isPathInside("/tmp/proj", "/tmp/proj/src/deep")).toBe(true);
    expect(isPathInside("/tmp/proj", "/tmp/proj-other")).toBe(false);
    expect(isPathInside("/tmp/proj", "/tmp")).toBe(false);
    expect(isPathInside("/tmp/proj", "/tmp/proj/..hidden")).toBe(true);
    expect(cwdAllowed("/tmp/proj/src", ["/elsewhere", "/tmp/proj"])).toBe(true);
    expect(cwdAllowed("", ["/tmp/proj"])).toBe(false);
  });
});

describe("preamble", () => {
  it("carries the brief, memory, skills and prompt, and drops the memory starter note", () => {
    const text = buildPreamble({
      agentName: "Release notes",
      places: ["/tmp/a", "/tmp/b"],
      brief: "Draft release notes.",
      memory: "<!-- note to the human -->\n- 2026-09-01 prefer short bullets\n",
      skills: [
        { name: "release-notes", body: "## When\nMerged work." },
        { name: "empty", body: "   " },
      ],
      prompt: "Look at yesterday.",
    });
    expect(text.startsWith("# VibeForge run\nAgent: Release notes\n")).toBe(true);
    expect(text).toContain("- /tmp/a\n- /tmp/b");
    expect(text).toContain("## Brief\nDraft release notes.");
    expect(text).toContain(`## Memory\n- 2026-09-01 prefer short bullets\n${MEMORY_NOTE}`);
    expect(text).not.toContain("note to the human");
    expect(text).toContain("## Skill: release-notes\n## When\nMerged work.");
    expect(text).not.toContain("## Skill: empty");
    expect(text.trimEnd().endsWith("# This run\nLook at yesterday.")).toBe(true);
    expect(text).not.toContain("Previous attempt");
  });

  it("points at a previous transcript only when asked, and always tells agents how to remember", () => {
    const text = buildPreamble({ agentName: "A", places: ["/x"], brief: "B", memory: "<!-- only a note -->\n", skills: [], prompt: "P", priorTranscript: "/runs/1/transcript.txt" });
    expect(text).toContain(`## Memory\n${MEMORY_NOTE}`);
    expect(text).toContain('vibeforge remember "<one line>"');
    expect(text).toContain("## Previous attempt");
    expect(text).toContain("/runs/1/transcript.txt");
    expect(memoryForPrompt("<!-- only a note -->\n")).toBe("");
    expect(taskPrompt("Fix lamp", "Warm it")).toBe("Task: Fix lamp\n\nWarm it");
  });
});

describe("engines", () => {
  it("resolves binaries on PATH without spawning which", () => {
    const dir = tempDir();
    const bin = path.join(dir, "fake-cli");
    fs.writeFileSync(bin, "#!/bin/sh\n");
    fs.chmodSync(bin, 0o755);
    fs.writeFileSync(path.join(dir, "not-exec"), "");
    expect(whichBin("fake-cli", `/nope:${dir}`)).toBe(bin);
    expect(whichBin("not-exec", dir)).toBeNull();
    expect(whichBin(bin, "")).toBe(bin);
    expect(whichBin("", dir)).toBeNull();
    // A mise install-on-first-use wrapper loses to the program behind it, but still runs alone.
    const wrappers = tempDir();
    const wrapper = path.join(wrappers, "fake-cli");
    fs.writeFileSync(wrapper, '#!/bin/bash\nmise use -g --quiet "fake-cli" || exit 1\nexec mise x "fake-cli" -- "fake-cli" "$@"\n');
    fs.chmodSync(wrapper, 0o755);
    expect(whichBin("fake-cli", `${wrappers}:${dir}`)).toBe(bin);
    expect(whichBin("fake-cli", wrappers)).toBe(wrapper);
    // Relative PATH entries (., ./bin) must never win over or masquerade as installed tools.
    const relParent = tempDir();
    const relBin = path.join(relParent, "relbin", "fake-cli");
    fs.mkdirSync(path.dirname(relBin), { recursive: true });
    fs.writeFileSync(relBin, "#!/bin/sh\n");
    fs.chmodSync(relBin, 0o755);
    const prevCwd = process.cwd();
    try {
      process.chdir(relParent);
      expect(whichBin("fake-cli", "relbin:.:./relbin")).toBeNull();
      expect(whichBin("fake-cli", `./relbin:${dir}`)).toBe(bin);
    } finally {
      process.chdir(prevCwd);
    }
    const rows = withAvailability([{ id: "a", label: "A", bin: "fake-cli", args: [] }, { id: "b", label: "B", bin: "missing", args: [] }], (name) => whichBin(name, dir));
    expect(rows.map((row) => [row.id, row.available, row.path])).toEqual([
      ["a", true, bin],
      ["b", false, null],
    ]);
  });

  it("passes the prompt as an argument, pastes it, or points at a file when it is too long", () => {
    const claude = seedEngines().find((row) => row.id === "claude")!;
    expect(planLaunch(claude, "/bin/claude", { prompt: "line one\nline two" })).toEqual({
      argv: ["/bin/claude", "line one\nline two"],
      recordArgv: ["/bin/claude", "{prompt}"],
      pasteInput: null,
    });
    expect(planLaunch(claude, "/bin/claude", { prompt: "" })).toEqual({ argv: ["/bin/claude"], recordArgv: ["/bin/claude"], pasteInput: null });
    expect(planLaunch(claude, "/bin/claude", { continueSession: true }).argv).toEqual(["/bin/claude", "--continue"]);
    const agy = seedEngines().find((row) => row.id === "agy")!;
    expect(planLaunch(agy, "/bin/agy", { prompt: "hi" }).argv).toEqual(["/bin/agy", "-i", "hi"]);
    const pasted = planLaunch({ id: "x", label: "X", bin: "x", args: ["--flag"] }, "/bin/x", { prompt: "hello" });
    expect(pasted).toEqual({ argv: ["/bin/x", "--flag"], recordArgv: ["/bin/x", "--flag"], pasteInput: "hello" });
    const huge = "x".repeat(150_000);
    const long = planLaunch(claude, "/bin/claude", { prompt: huge, promptFile: "/runs/1/preamble.md" });
    expect(long.argv[1]).toContain("/runs/1/preamble.md");
    expect(long.pasteInput).toBeNull();
    // Dollar signs are the prompt's own text, not replacement patterns.
    const dollars = "Print $$ and $HOME, solve $$x^2$$, split on $'\\n', keep $& and $` and $1";
    expect(planLaunch(claude, "/bin/claude", { prompt: dollars }).argv).toEqual(["/bin/claude", dollars]);
  });

  it("looks for Codex's own instructions in the home folder it is given, not the person's (audit 2026-12-20, L-33)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "vf-codex-home-"));
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "vf-codex-env-"));
    fs.writeFileSync(path.join(elsewhere, "config.toml"), 'developer_instructions = "theirs"\n');
    const row = { id: "codex", label: "Codex", bin: "codex", args: [] };
    // Given a home, CODEX_HOME doesn't lead it anywhere else.
    expect(codexHasInstructions(home, { CODEX_HOME: elsewhere })).toBe(false);
    expect(codexHasInstructions(undefined, { CODEX_HOME: elsewhere })).toBe(true);
    expect(instructionArgs(row, "x", { home })).toEqual(["-c", 'developer_instructions="x"']);
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), "developer_instructions = 'mine'\n");
    expect(codexHasInstructions(home, { CODEX_HOME: elsewhere })).toBe(true);
    expect(instructionArgs(row, "x", { home })).toEqual([]);
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(elsewhere, { recursive: true, force: true });
  });

  it("adds instructions where a CLI takes them, before the words that resume a session", () => {
    const row = (id: string, bin = id) => ({ id, label: id, bin, args: [] });
    expect(instructionArgs(row("claude"), "Be kind.")).toEqual(["--append-system-prompt", "Be kind."]);
    expect(instructionArgs(row("my-claude", "/opt/claude"), "x")[0]).toBe("--append-system-prompt");
    expect(instructionArgs(row("grok"), "Be kind.")).toEqual(["--rules", "Be kind."]);
    expect(instructionArgs(row("codex"), 'Say "hi"\nthen go.', { codexOwn: () => false })).toEqual(["-c", 'developer_instructions="Say \\"hi\\"\\nthen go."']);
    // Codex's own developer_instructions would be replaced, so they win.
    expect(instructionArgs(row("codex"), "x", { codexOwn: () => true })).toEqual([]);
    // A lead's Claude Code may run the vibeforge commands a lead works with, and no others: the
    // launcher also takes --uninstall, --purge-app and --rollback, and starts Electron with the rest.
    const allowed = instructionArgs(row("claude"), "x", { allowVibeforge: true });
    expect(allowed).toEqual([
      "--allowedTools",
      "Bash(vibeforge tell:*)",
      "Bash(vibeforge who:*)",
      "Bash(vibeforge inbox:*)",
      "Bash(vibeforge task:*)",
      "Bash(vibeforge apply:*)",
      "Bash(vibeforge remember:*)",
      "Bash(vibeforge show:*)",
      "Bash(vibeforge view:*)",
      "Bash(vibeforge viby status:*)",
      "Bash(vibeforge viby ask:*)",
      "Bash(vibeforge help:*)",
      "--append-system-prompt",
      "x",
    ]);
    expect(allowed).not.toContain("Bash(vibeforge:*)");
    expect(allowed.some((item) => /--|uninstall|purge|rollback/.test(item) && item.startsWith("Bash("))).toBe(false);
    expect(instructionArgs(row("grok"), "x", { allowVibeforge: true })).toEqual(["--rules", "x"]);
    expect(instructionArgs(row("agy"), "x")).toEqual([]);
    const codex = seedEngines().find((item) => item.id === "codex")!;
    const plan = planLaunch(codex, "/bin/codex", { continueSession: true, instructions: { argv: ["-c", "developer_instructions=\"x\""], record: ["-c", "developer_instructions=\"{note}\""] } });
    expect(plan.argv).toEqual(["/bin/codex", "-c", 'developer_instructions="x"', "resume", "--last"]);
    expect(plan.recordArgv).toEqual(["/bin/codex", "-c", 'developer_instructions="{note}"', "resume", "--last"]);
  });

  it("ends the options before a prompt that looks like a flag, only where it is positional", () => {
    const [claude, agy, pi] = ["claude", "agy", "pi"].map((id) => seedEngines().find((row) => row.id === id)!);
    expect(planLaunch(claude, "/bin/claude", { prompt: "--help" })).toMatchObject({ argv: ["/bin/claude", "--", "--help"], recordArgv: ["/bin/claude", "--", "{prompt}"] });
    expect(planLaunch(pi, "/bin/pi", { prompt: "- Summarize these points", continueSession: true }).argv).toEqual(["/bin/pi", "--continue", "--", "- Summarize these points"]);
    expect(planLaunch(claude, "/bin/claude", { prompt: "fix -v" }).argv).toEqual(["/bin/claude", "fix -v"]);
    // After "-i" the prompt is the flag's value: "--" there would make it a stray positional.
    expect(planLaunch(agy, "/bin/agy", { prompt: "-x" }).argv).toEqual(["/bin/agy", "-i", "-x"]);
    const valued = { id: "v", label: "V", bin: "v", args: [], promptArgs: ["--model", "big", "{prompt}"] };
    expect(planLaunch(valued, "/bin/v", { prompt: "-x" }).argv).toEqual(["/bin/v", "--model", "big", "--", "-x"]);
    const trailing = { id: "t", label: "T", bin: "t", args: [], promptArgs: ["{prompt}", "--yes"] };
    expect(planLaunch(trailing, "/bin/t", { prompt: "-x" }).argv).toEqual(["/bin/t", "-x", "--yes"]);
  });

  it("names the program in a shell's foreground, seeing through interpreters", () => {
    const rows = seedEngines();
    expect(programOf(["claude"], rows)).toEqual({ label: "Claude Code", engineId: "claude" });
    expect(programOf(["node", "--no-warnings", "/home/me/.npm/bin/codex.js", "resume"], rows)).toEqual({ label: "Codex", engineId: "codex" });
    // Kimi Code renames its process once it runs.
    expect(programOf(["kimi-code"], rows)).toMatchObject({ engineId: "kimi" });
    expect(programOf(["/usr/bin/grok", "--continue"], rows)).toEqual({ label: "Grok Build", engineId: "grok" });
    expect(programOf(["/home/me/.local/share/claude/versions/2.1.283", "--resume"], rows)).toEqual({ label: "Claude Code", engineId: "claude" });
    expect(programOf(["/home/me/.local/bin/agy", "--continue"], rows)).toEqual({ label: "Antigravity CLI", engineId: "agy" });
    expect(programOf(["/home/me/.local/bin/muse"], rows)).toEqual({ label: "Muse", engineId: "muse" });
    expect(programOf(["bash", "/home/me/.local/bin/muse"], rows)).toEqual({ label: "Muse", engineId: "muse" });
    expect(programOf(["/home/me/.local/bin/muse-bin-1.4.2-R4684.1"], rows)).toEqual({ label: "Muse", engineId: "muse" });
    expect(programOf(["/usr/bin/museum"], rows)).toEqual({ label: "museum", engineId: null });
    expect(programOf(["npm exec vitest tests/unit/core.test.ts"], rows)).toEqual({ label: "vitest", engineId: null });
    expect(programOf(["npx", "--yes", "@openai/codex"], rows)).toEqual({ label: "Codex", engineId: "codex" });
    expect(programOf(["npm run dev"], rows)).toEqual({ label: "npm run dev", engineId: null });
    expect(programOf(["nvim", "pi"], rows)).toEqual({ label: "nvim", engineId: null });
    expect(programOf(["python3", "manage.py", "runserver"], rows)).toEqual({ label: "manage.py", engineId: null });
  });

  it("finds the exact session a CLI said to resume, for that CLI only", () => {
    const [claude, codex, grok] = ["claude", "codex", "grok"].map((id) => seedEngines().find((row) => row.id === id)!);
    const claudeText = "● done\nResume this session with:\nclaude --resume e6ea7991-1d65-4897-a691-d1edeedb9275\n";
    expect(resumeArgsFromTranscript(claude, claudeText)).toEqual(["--resume", "e6ea7991-1d65-4897-a691-d1edeedb9275"]);
    expect(resumeArgsFromTranscript(grok, claudeText)).toBeNull();
    expect(resumeArgsFromTranscript(grok, "Resume this session with:\n  grok --resume 01a0d5e8-2cf3-7c53-a4cd-7222d18f1757")).toEqual(["--resume", "01a0d5e8-2cf3-7c53-a4cd-7222d18f1757"]);
    expect(resumeArgsFromTranscript(codex, "To continue this session, run codex resume 0199a1b2-c3d4-7e5f")).toEqual(["resume", "0199a1b2-c3d4-7e5f"]);
    expect(resumeArgsFromTranscript(claude, "nothing to see")).toBeNull();
    const [copilot, crush] = ["copilot", "crush"].map((id) => seedEngines().find((row) => row.id === id)!);
    expect(resumeArgsFromTranscript(copilot, "Resume with copilot --resume=3f2a9c1e-77aa")).toEqual(["--resume=3f2a9c1e-77aa"]);
    expect(resumeArgsFromTranscript(crush, "crush --session 01HZX8K2M4 to pick up")).toEqual(["--session", "01HZX8K2M4"]);
    const agy = seedEngines().find((row) => row.id === "agy")!;
    expect(resumeArgsFromTranscript(agy, "Resume this session with:\nagy --conversation 055a398f-db14-4c5f-abbb-1bf03f8120a7\n")).toEqual([
      "--conversation",
      "055a398f-db14-4c5f-abbb-1bf03f8120a7",
    ]);
    const plan = planLaunch(claude, "/bin/claude", { continueSession: true, resumeArgs: ["--resume", "abc12345"] });
    expect(plan.argv).toEqual(["/bin/claude", "--resume", "abc12345"]);
    // Ignore mid-sentence prose, markdown bullets, and output buried older than the last ~15 lines.
    expect(resumeArgsFromTranscript(claude, "Wait, do not run claude --resume e6ea7991-1d65-4897-a691-d1edeedb9275 yet")).toBeNull();
    expect(resumeArgsFromTranscript(claude, "- `claude --resume e6ea7991-1d65-4897-a691-d1edeedb9275`")).toBeNull();
    const buried = `claude --resume e6ea7991-1d65-4897-a691-d1edeedb9275\n${Array.from({ length: 20 }, (_, i) => `tail ${i}`).join("\n")}`;
    expect(resumeArgsFromTranscript(claude, buried)).toBeNull();
    const nearEnd = `claude --resume e6ea7991-1d65-4897-a691-d1edeedb9275\n${Array.from({ length: 10 }, (_, i) => `tail ${i}`).join("\n")}`;
    expect(resumeArgsFromTranscript(claude, nearEnd)).toEqual(["--resume", "e6ea7991-1d65-4897-a691-d1edeedb9275"]);
  });

  it("normalises hand-edited engines.json rows", () => {
    const rows = normalizeEngineRows({
      engines: [
        { id: "a", bin: "a", args: ["--x", 3], promptArgs: [], continueArgs: ["-c"] },
        { id: "a", label: "duplicate" },
        { label: "no id" },
        { id: "b" },
      ],
    });
    expect(rows).toEqual([
      { id: "a", label: "a", bin: "a", args: ["--x"], continueArgs: ["-c"] },
      { id: "b", label: "b", bin: "b", args: [] },
    ]);
  });
});

describe("routines", () => {
  const base = {
    now: new Date("2026-09-25T09:00:30"),
    appStartedAt: new Date("2026-09-25T08:00:00"),
    enabled: true,
    allowRoutines: true,
    engineAvailable: true,
    schedule: { kind: "cron" as const, expr: "0 9 * * 1-5" },
    lastFiredAt: null,
    previousStillRunning: false,
  };

  it("validates five-field cron and whole intervals of five minutes or more", () => {
    expect(isScheduleValid({ kind: "cron", expr: "0 9 * * 1-5" })).toBe(true);
    expect(isScheduleValid({ kind: "cron", expr: "0 0 9 * * 1-5" })).toBe(false);
    expect(isScheduleValid({ kind: "cron", expr: "nonsense" })).toBe(false);
    expect(isScheduleValid({ kind: "every", minutes: 5 })).toBe(true);
    expect(isScheduleValid({ kind: "every", minutes: 4 })).toBe(false);
    expect(isScheduleValid({ kind: "every", minutes: 7.5 })).toBe(false);
  });

  it("finds a slot that lands exactly on now", () => {
    expect(mostRecentSlot(base.schedule, new Date("2026-09-25T09:00:00"))?.getTime()).toBe(new Date("2026-09-25T09:00:00").getTime());
  });

  it("fires a due slot, skips one that came while running (saying which), records one that passed while closed", () => {
    expect(decideRoutineTick(base)).toEqual({ action: "fire", scheduledAt: new Date("2026-09-25T09:00:00").toISOString() });
    expect(decideRoutineTick({ ...base, appStartedAt: new Date("2026-09-25T09:00:10") }).action).toBe("miss");
    expect(decideRoutineTick({ ...base, lastFiredAt: new Date("2026-09-25T09:00:00").toISOString() })).toEqual({ action: "skip", reason: "not-due" });
    const slot = new Date("2026-09-25T09:00:00").toISOString();
    expect(decideRoutineTick({ ...base, previousStillRunning: true })).toEqual({ action: "skip", reason: "still-running", scheduledAt: slot });
    // Still running past MAX_SLOT_LATENESS_MS keeps reporting still-running instead of miss.
    expect(decideRoutineTick({ ...base, previousStillRunning: true, now: new Date("2026-09-25T09:10:00") })).toEqual({ action: "skip", reason: "still-running", scheduledAt: slot });
    // Once a long run finishes past the slot, that overlapped slot is skipped (and so recorded) instead of marked "missed while closed".
    expect(
      decideRoutineTick({
        ...base,
        now: new Date("2026-09-25T09:10:00"),
        previousEndedAt: new Date("2026-09-25T09:08:00").toISOString(),
      }),
    ).toEqual({ action: "skip", reason: "still-running", scheduledAt: slot });
    // With no run covering the slot, a >2m-late slot still counts as missed.
    expect(decideRoutineTick({ ...base, now: new Date("2026-09-25T09:10:00") })).toEqual({
      action: "miss",
      scheduledAt: new Date("2026-09-25T09:00:00").toISOString(),
    });
    expect(decideRoutineTick({ ...base, enabled: false })).toEqual({ action: "skip", reason: "disabled" });
    expect(decideRoutineTick({ ...base, allowRoutines: false })).toEqual({ action: "skip", reason: "disallowed" });
    expect(decideRoutineTick({ ...base, engineAvailable: false })).toEqual({ action: "skip", reason: "engine-missing" });
  });

  it("lets run now through while paused but not while disallowed, missing or overlapping", () => {
    expect(decideRunNow({ allowRoutines: true, engineAvailable: true, previousStillRunning: false })).toEqual({ ok: true });
    expect(decideRunNow({ allowRoutines: false, engineAvailable: true, previousStillRunning: false })).toEqual({ ok: false, reason: "disallowed" });
    expect(decideRunNow({ allowRoutines: true, engineAvailable: false, previousStillRunning: false })).toEqual({ ok: false, reason: "engine-missing" });
    expect(decideRunNow({ allowRoutines: true, engineAvailable: true, previousStillRunning: true })).toEqual({ ok: false, reason: "still-running" });
  });

  it("previews weekday fires and lines intervals up with local midnight", () => {
    const fires = nextFireTimes(base.schedule, new Date("2026-09-25T10:00:00"), 3);
    expect(fires.map((date) => [date.getDay(), date.getHours(), date.getMinutes()])).toEqual([
      [1, 9, 0],
      [2, 9, 0],
      [3, 9, 0],
    ]);
    const hourly = nextFireTimes({ kind: "every", minutes: 60 }, new Date("2026-09-25T10:17:00"), 2);
    expect(hourly.map((date) => [date.getHours(), date.getMinutes()])).toEqual([
      [11, 0],
      [12, 0],
    ]);
    expect(describeSchedule({ kind: "every", minutes: 90 })).toBe("Every 90 minutes");
    expect(describeSchedule({ kind: "every", minutes: 120 })).toBe("Every 2 hours");
    expect(describeSchedule(base.schedule)).toMatch(/09:00/);
  });
});

describe("tasks", () => {
  it("stays in todo until execute, which needs the workspace inside the agent's folders", () => {
    const task = createTask({ title: "Dim lamp", body: "Warm it", now: new Date("2026-09-25T00:00:00Z") });
    expect(task.status).toBe("todo");
    expect(task.runIds).toEqual([]);
    expect(task.id).toMatch(/^dim-lamp-[0-9a-f]{6}$/);
    expect(requestExecute(task, { hasAgent: false, workspacePath: "/w", agentPlaces: ["/w"] })).toEqual({ ok: false, reason: "missing-agent" });
    expect(requestExecute(task, { hasAgent: true, workspacePath: "", agentPlaces: ["/w"] })).toEqual({ ok: false, reason: "missing-workspace" });
    expect(requestExecute(task, { hasAgent: true, workspacePath: "/other", agentPlaces: ["/w"] })).toEqual({ ok: false, reason: "outside-places" });
    const ok = requestExecute(task, { hasAgent: true, workspacePath: "/w/app", agentPlaces: ["/w"] });
    expect(ok.ok && ok.task.status).toBe("running");
    expect(syncTaskWithRun({ ...task, status: "running" }, "exited")).toBe("review");
    expect(syncTaskWithRun({ ...task, status: "running" }, "failed")).toBe("review");
    expect(syncTaskWithRun({ ...task, status: "running" }, "running")).toBe("running");
    expect(syncTaskWithRun(task, "exited")).toBe("todo");
  });
});

describe("workspaces", () => {
  it("adds once per folder, removes without touching disk, and updates fields", () => {
    const dir = tempDir();
    let file = addWorkspaceRecord({ workspaces: [], lastWorkspaceId: null }, dir);
    file = addWorkspaceRecord(file, dir);
    expect(file.workspaces).toHaveLength(1);
    const id = file.workspaces[0].id;
    file = updateWorkspaceRecord(file, id, { dockUrl: "http://127.0.0.1:5173", name: "App" });
    expect(file.workspaces[0]).toMatchObject({ dockUrl: "http://127.0.0.1:5173", name: "App" });
    expect(selectWorkspaceRecord(file, "missing")).toBe(file);
    file = removeWorkspaceRecord(file, id);
    expect(file).toEqual({ workspaces: [], lastWorkspaceId: null });
    expect(fs.existsSync(dir)).toBe(true);
  });
});

describe("theme", () => {
  const colors = fs.readFileSync(path.join(__dirname, "fixtures", "colors.toml"), "utf8");

  it("reads an Omarchy colors.toml and a ghostty palette", () => {
    const palette = paletteFromFiles({ name: "Apex Forge", colors, ghostty: "palette = 7=#a1a1aa\ncursor-color = #FF6B35\nselection-background = #4a2110\n" })!;
    expect(palette.accent).toBe("#ff6b35");
    expect(palette.accent2).toBe("#fca311");
    expect(palette.mode).toBe("dark");
    expect(palette.terminal.ansi[7]).toBe("#a1a1aa");
    expect(palette.terminal.selectionBackground).toBe("#4a2110");
    expect(palette.terminal.ansi).toHaveLength(16);
  });

  it("pairs an accent with its nearest palette hue and keeps faint text readable", () => {
    const omarchy = (colors: Record<string, string>) =>
      paletteFromFiles({ name: "t", colors: Object.entries(colors).map(([key, value]) => `${key} = "${value}"`).join("\n") })!;
    const tokyo = omarchy({ background: "#1a1b26", foreground: "#a9b1d6", accent: "#7aa2f7", muted: "#414868", red: "#f7768e", yellow: "#e0af68", green: "#9ece6a", cyan: "#449dab", blue: "#7aa2f7", magenta: "#ad8ee6" });
    expect(tokyo.accent2).toBe("#449dab");
    expect(contrast(tokyo.muted, tokyo.background)).toBeGreaterThanOrEqual(3.4);
    const nord = omarchy({ background: "#2e3440", foreground: "#d8dee9", accent: "#81a1c1", red: "#bf616a", yellow: "#ebcb8b", green: "#a3be8c", cyan: "#88c0d0", blue: "#81a1c1", magenta: "#b48ead" });
    expect(nord.accent2).toBe("#88c0d0");
    expect(companionColor("#808080", ["#808080"], "#fca311")).toBe("#fca311");
    expect(readableMuted("#71717a", "#ffffff", "#09090b")).toBe("#71717a");
  });

  it("detects light themes and survives odd colour formats", () => {
    const light = paletteFromFiles({ name: "Paper", colors: 'background = "#fafafa"\nforeground = "#111111"\naccent = "#0055ff"\n' })!;
    expect(light.mode).toBe("light");
    expect(light.accent2).toBe(BUILTIN_PALETTE.blue);
    expect(paletteFromFiles({ name: "Broken", colors: 'accent = "#fff"' })).toBeNull();
    expect(toHex("rgba(ff6b35ee)")).toBe("#ff6b35");
    expect(toHex("rgb(255, 107, 53)")).toBe("#ff6b35");
    expect(toHex("#ABC")).toBe("#aabbcc");
    expect(toHex("nope")).toBeNull();
    expect(parseFlatToml('# comment\nkey = "#ffffff" # trailing\nother = \'x\'\n')).toEqual({ key: "#ffffff", other: "x" });
  });

  it("lists installed themes over the stock ones it ships, and pins one by name", () => {
    const home = tempDir();
    const mine = path.join(home, ".config", "omarchy", "themes");
    const stock = path.join(tempDir(), "themes");
    const theme = (root: string, id: string, accent: string) => {
      fs.mkdirSync(path.join(root, id), { recursive: true });
      fs.writeFileSync(path.join(root, id, "colors.toml"), `background = "#101010"\nforeground = "#eeeeee"\naccent = "${accent}"\n`);
    };
    theme(mine, "tokyo-night", "#ff0000");
    theme(mine, "my-own", "#00ff00");
    theme(stock, "tokyo-night", "#0000ff");
    fs.mkdirSync(path.join(stock, "half-made"));
    const roots = [mine, stock];

    const list = listThemes(home, roots);
    expect(list.system).toBeNull();
    expect(list.themes[0].id).toBe("apex-forge");
    expect(list.themes.find((item) => item.id === "tokyo-night")?.accent).toBe("#ff0000");
    expect(list.themes.find((item) => item.id === "my-own")?.name).toBe("My Own");
    expect(list.themes.some((item) => item.id === "half-made")).toBe(false);
    // Every stock theme is there even with none installed, once each.
    expect(new Set(list.themes.map((item) => item.id)).size).toBe(list.themes.length);
    for (const bundled of BUNDLED_THEMES) expect(list.themes.some((item) => item.id === bundled.id)).toBe(true);
    expect(list.themes.find((item) => item.id === "catppuccin-latte")?.mode).toBe("light");

    expect(resolvePalette("my-own", home, roots).accent).toBe("#00ff00");
    expect(resolvePalette("nord", home, roots)).toMatchObject({ id: "nord", name: "Nord", source: "builtin" });
    expect(resolvePalette("apex-forge", home, [])).toBe(BUILTIN_PALETTE);
    expect(readTheme("../tokyo-night", roots)).toBeNull();

    // Following, and a pinned theme that's gone, both wear the desktop's theme.
    const current = path.join(home, ".local", "state", "omarchy", "current");
    fs.mkdirSync(path.join(current, "theme"), { recursive: true });
    fs.writeFileSync(path.join(current, "theme", "colors.toml"), 'background = "#202020"\nforeground = "#ffffff"\naccent = "#123456"\n');
    fs.writeFileSync(path.join(current, "theme.name"), "my-own\n");
    expect(resolvePalette("omarchy", home, roots)).toMatchObject({ id: "my-own", name: "My Own", accent: "#123456" });
    expect(resolvePalette("deleted-theme", home, roots).accent).toBe("#123456");
    expect(listThemes(home, roots).system).toMatchObject({ id: "my-own", accent: "#123456" });
  });
});

describe("git snapshot", () => {
  it("summarises status, diff, new files and commits since the run started", async () => {
    const dir = tempDir();
    expect((await snapshotGit(dir)).trim()).toBe("not a git repo");
    expect(await gitHead(dir)).toBeNull();
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    // Plenty of dotfiles force colour even into pipes; the snapshot must stay plain text.
    git("config", "color.ui", "always");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "init");
    const start = await gitHead(dir);
    expect(start).toMatch(/^[0-9a-f]{40}$/);
    fs.writeFileSync(path.join(dir, "b.txt"), "two\n");
    git("add", "b.txt");
    git("commit", "-qm", "second");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\nmore\n");
    fs.writeFileSync(path.join(dir, "new.txt"), "fresh\n");
    const text = await snapshotGit(dir, 5000, start);
    expect(text).toContain("git status --short");
    expect(text).toContain(" M a.txt");
    expect(text).toContain("?? new.txt");
    expect(text).toContain("commits since the run started");
    expect(summarizeSnapshot(text)).toBe("1 commit · 1 file changed, 1 insertion(+) · 1 new file");
    expect(summarizeSnapshot("not a git repo\n")).toBeNull();
  });

  it("builds a patch of tracked edits and new file contents", async () => {
    const dir = tempDir();
    expect(await diffSince(dir, null)).toBe("");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    git("config", "color.ui", "always");
    git("config", "diff.mnemonicPrefix", "true");
    fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
    git("add", "a.txt");
    git("commit", "-qm", "init");
    const start = await gitHead(dir);
    fs.writeFileSync(path.join(dir, "a.txt"), "one\nmore\n");
    fs.mkdirSync(path.join(dir, "sub"));
    fs.writeFileSync(path.join(dir, "sub", "n.txt"), "deep\n");
    fs.writeFileSync(path.join(dir, "my notes.txt"), "hello notes\n");
    fs.writeFileSync(path.join(dir, "bare.txt"), "x");
    fs.writeFileSync(path.join(dir, "blob.bin"), Buffer.from("BINARY_SENTINEL_XYZ\0more"));
    fs.writeFileSync(path.join(dir, "huge.txt"), Buffer.alloc(NEW_FILE_LIMIT + 1, "A"));

    const text = await diffSince(dir, start);
    expect(text).toContain("diff --git a/a.txt b/a.txt");
    expect(text).toContain("+more");
    expect(text).not.toContain("diff --git c/a.txt");
    expect(text).toContain("diff --git a/sub/n.txt b/sub/n.txt");
    expect(text).toContain("+deep");
    expect(text).toContain("diff --git a/my notes.txt b/my notes.txt");
    expect(text).toContain("+hello notes");
    expect(text).toContain("diff --git a/bare.txt b/bare.txt");
    expect(text).toContain("\\ No newline at end of file");
    expect(text).toContain("blob.bin: binary, left in the working tree");
    expect(text).not.toContain("BINARY_SENTINEL_XYZ");
    expect(text).toContain(`huge.txt: ${NEW_FILE_LIMIT + 1} bytes, left in the working tree`);
    expect(text).not.toContain("A".repeat(80));
    // The recorded start commit can be gone. The work tree is still diffed.
    const fallback = await diffSince(dir, "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
    expect(fallback).toContain("+more");
    expect(fallback).toContain("+deep");
  });

  it("names files from the top of the repository when the CLI works in a subfolder", async () => {
    const dir = tempDir();
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "pipe" });
    git("init", "-q");
    fs.mkdirSync(path.join(dir, "packages", "web"), { recursive: true });
    fs.writeFileSync(path.join(dir, "root.txt"), "one\n");
    fs.writeFileSync(path.join(dir, "packages", "web", "app.ts"), "a\n");
    git("add", "-A");
    git("commit", "-qm", "init");
    const sub = path.join(dir, "packages", "web");
    // Already changed when the CLI started in packages/web: one it then edits, one it leaves.
    fs.writeFileSync(path.join(dir, "root.txt"), "one\nmine\n");
    fs.writeFileSync(path.join(sub, "app.ts"), "a\nmine\n");
    const start = await gitHead(sub);
    const before = await dirtyFiles(sub);
    expect([...(before?.keys() ?? [])].sort()).toEqual(["packages/web/app.ts", "root.txt"]);
    fs.writeFileSync(path.join(sub, "app.ts"), "a\nmine\ncli\n");
    fs.writeFileSync(path.join(sub, "new.ts"), "fresh\n");
    const own = leaveOutUntouched(await diffSince(sub, start), sub, before);
    expect(own).toContain("diff --git a/packages/web/app.ts b/packages/web/app.ts");
    expect(own).toContain("+cli");
    expect(own).toContain("diff --git a/packages/web/new.ts b/packages/web/new.ts");
    expect(own).not.toContain("root.txt");
    expect(normalizeRun({ id: "r-bad", gitStart: "--output=/tmp/pwn" })?.gitStart).toBeNull();
    expect(normalizeRun({ id: "r-ref", gitStart: "HEAD~1" })?.gitStart).toBeNull();
    expect(normalizeRun({ id: "r-ok", gitStart: start })?.gitStart).toBe(start);
    expect(await diffSince(sub, "--output=/tmp/pwn")).toContain("app.ts");
    expect(await snapshotGit(sub, 5000, "--output=/tmp/pwn")).toContain("git status");
  });
});

describe("store", () => {
  it("round-trips a SKILL.md and reindexes run folders it did not write", () => {
    const skill = parseSkill("notes", skillDocument({ id: "notes", name: "Notes", description: "Use for notes.", body: "## When\nAlways." }));
    expect(skill).toEqual({ id: "notes", name: "Notes", description: "Use for notes.", body: "## When\nAlways." });
    expect(parseSkill("raw", "no front matter")).toEqual({ id: "raw", name: "raw", description: "", body: "no front matter" });

    const configRoot = tempDir();
    const dataRoot = tempDir();
    const store = new Store(configRoot, dataRoot);
    const { id, dir } = allocateRunDir(dataRoot, new Date("2026-09-25T09:00:01Z"), "Weekday Notes!");
    expect(id).toBe("2026-09-25T090001Z_weekday-notes");
    const meta = normalizeRun({ id, dir, origin: "routine", status: "exited", startedAt: "2026-09-25T09:00:01.000Z", title: "Notes", routineId: "weekday" }) as RunMeta;
    writeRunMeta(meta);
    expect(store.reindex()).toBe(1);
    expect(store.queryRuns({ routineId: "weekday" }).map((run) => run.id)).toEqual([id]);
    expect(store.queryRuns({ status: "running" })).toEqual([]);
    expect(store.queryRuns({ opened: true })).toEqual([]);
    store.saveRun({ ...meta, openedAt: "2026-09-25T10:00:00.000Z" });
    expect(store.queryRuns({ unopened: true })).toEqual([]);
    expect(store.queryRuns({ opened: true }).map((run) => run.id)).toEqual([id]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8")).openedAt).toBe("2026-09-25T10:00:00.000Z");
    expect(runFolderStamp(new Date("2026-01-02T03:04:05.678Z"))).toBe("2026-01-02T030405Z");
    store.close();
  });

  it("keeps the front matter it doesn't use when it saves a SKILL.md", () => {
    const store = new Store(tempDir(), tempDir());
    const file = path.join(store.configRoot, "skills", "release-notes", "SKILL.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // The Agent Skills format other CLIs read has more fields than a name and a description.
    fs.writeFileSync(file, "---\nname: Release notes\ndescription: Old.\nallowed-tools: Bash(git log:*), Read\nlicense: MIT\nmetadata:\n  author: Ada\n---\n\nWrite them.\n");
    const skill = store.getSkill("release-notes")!;
    store.writeSkill({ ...skill, description: "Turn merged commits into notes.", body: "Write them well." });
    expect(fs.readFileSync(file, "utf8")).toBe(
      "---\nname: Release notes\ndescription: Turn merged commits into notes.\nallowed-tools: Bash(git log:*), Read\nlicense: MIT\nmetadata:\n  author: Ada\n---\n\nWrite them well.\n",
    );
    expect(store.getSkill("release-notes")).toEqual({ id: "release-notes", name: "Release notes", description: "Turn merged commits into notes.", body: "Write them well." });
    // Front matter that doesn't parse has nothing to keep: the skill is written as it is now.
    fs.writeFileSync(file, "---\nname: [unclosed\n---\n\nBody.\n");
    store.writeSkill({ id: "release-notes", name: "Notes", description: "", body: "Body." });
    expect(fs.readFileSync(file, "utf8")).toBe("---\nname: Notes\ndescription: \"\"\n---\n\nBody.\n");
    store.close();
  });

  it("reads a folder written from home (~/…) in agent.yaml or workspaces.json from this machine's home", () => {
    const store = new Store(tempDir(), tempDir());
    const saved = process.env.HOME;
    const home = tempDir();
    process.env.HOME = home;
    try {
      const project = path.join(home, "Projects", "shop");
      fs.mkdirSync(project, { recursive: true });
      // The window shows these folders as ~/Projects/shop, so that is how one gets written by hand.
      fs.mkdirSync(path.join(store.configRoot, "agents", "atlas"), { recursive: true });
      fs.writeFileSync(path.join(store.configRoot, "agents", "atlas", "agent.yaml"), "name: Atlas\nengine: claude\nbrief: Help.\nplaces:\n  - ~/Projects/shop\n  - /srv/other\n");
      fs.writeFileSync(path.join(store.configRoot, "workspaces.json"), JSON.stringify({ workspaces: [{ id: "shop", name: "Shop", path: "~/Projects/shop" }] }));
      const agent = store.getAgent("atlas");
      expect(agent?.places).toEqual([project, "/srv/other"]);
      expect(cwdAllowed(path.join(project, "src"), agent?.places ?? [])).toBe(true);
      expect(store.readWorkspaces().workspaces[0]?.path).toBe(project);
      // Only a leading ~ means home: anything else stays as written.
      fs.writeFileSync(path.join(store.configRoot, "agents", "atlas", "agent.yaml"), "name: Atlas\nplaces:\n  - ~other/x\n  - /srv/~/x\n");
      expect(store.getAgent("atlas")?.places).toEqual(["~other/x", "/srv/~/x"]);
    } finally {
      process.env.HOME = saved;
      store.close();
    }
  });

  it("seeds engines.json and settings.json on first read", () => {
    const store = new Store(tempDir(), tempDir());
    expect(store.readEngineRows().map((row) => row.id)).toContain("claude");
    expect(store.readEngineRows().map((row) => row.id)).toContain("muse");
    expect(fs.existsSync(path.join(store.configRoot, "engines.json"))).toBe(true);
    expect(store.readSettings().theme).toBe("omarchy");
    expect(store.readSettings().tourDone).toBe(false);
    store.close();
  });

  it("adds Muse to an engines file from before Muse, and leaves it gone once removed", () => {
    const store = new Store(tempDir(), tempDir());
    const file = path.join(store.configRoot, "engines.json");
    const older = seedEngines().filter((row) => row.id !== "muse");
    fs.writeFileSync(file, JSON.stringify({ engines: older }));
    expect(store.readEngineRows().map((row) => row.id)).toContain("muse");
    expect(store.readEngineRows().filter((row) => row.id === "muse")).toHaveLength(1);
    store.writeEngineRows(store.readEngineRows().filter((row) => row.id !== "muse"));
    expect(store.readEngineRows().map((row) => row.id)).not.toContain("muse");
    store.close();
  });

  it("swaps the original Gemini CLI row for Antigravity, and leaves a hand-edited one", () => {
    const stock = {
      id: "gemini",
      label: "Gemini CLI",
      bin: "gemini",
      args: [],
      promptArgs: ["-i", "{prompt}"],
      continueArgs: ["--resume", "latest"],
    };
    const store = new Store(tempDir(), tempDir());
    const file = path.join(store.configRoot, "engines.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        engines: [
          { id: "cursor-agent", label: "Cursor Agent", bin: "cursor-agent", args: [] },
          stock,
          { id: "opencode", label: "OpenCode", bin: "opencode", args: [] },
        ],
        seedRevision: 2,
      }),
    );
    expect(store.readEngineRows().map((row) => row.id)).toEqual(["cursor-agent", "agy", "opencode"]);
    expect(store.readEngineRows().find((row) => row.id === "agy")).toMatchObject({
      label: "Antigravity CLI",
      bin: "agy",
      promptArgs: ["-i", "{prompt}"],
      continueArgs: ["--continue"],
    });
    store.writeEngineRows(store.readEngineRows().filter((row) => row.id !== "agy"));
    expect(store.readEngineRows().map((row) => row.id)).not.toContain("agy");
    store.close();

    const custom = new Store(tempDir(), tempDir());
    fs.writeFileSync(
      path.join(custom.configRoot, "engines.json"),
      JSON.stringify({ engines: [{ ...stock, continueArgs: ["--resume", "mine"] }], seedRevision: 2 }),
    );
    const ids = custom.readEngineRows().map((row) => row.id);
    expect(ids[0]).toBe("gemini");
    expect(ids).toContain("agy");
    custom.close();
  });

  it("keeps Viby's planner, model and effort across a restart, and drops an effort that is not a level", () => {
    const configRoot = tempDir();
    const dataRoot = tempDir();
    const store = new Store(configRoot, dataRoot);
    expect(store.readSettings().orchestrator).toEqual({ engine: "", mode: "go", model: "", projectsFolder: "", terse: true, commands: true, fullControl: false, web: { on: false, search: "planner", url: "", key: "" }, watch: { engine: "", model: "", effort: "", perHour: 10 }, proactiveVoice: freshDefaultProactiveVoice() });
    store.writeSettings({ ...store.readSettings(), orchestrator: { engine: "codex", mode: "plan", model: "gpt-5.5", effort: "xhigh", projectsFolder: "" } });
    store.close();
    const reopened = new Store(configRoot, dataRoot);
    expect(reopened.readSettings().orchestrator).toEqual({ engine: "codex", mode: "plan", model: "gpt-5.5", effort: "xhigh", projectsFolder: "", terse: true, commands: true, fullControl: false, web: { on: false, search: "planner", url: "", key: "" }, watch: { engine: "", model: "", effort: "", perHour: 10 }, proactiveVoice: freshDefaultProactiveVoice() });
    const file = path.join(configRoot, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ orchestrator: { engine: "claude", model: "opus", effort: " MAX " } }));
    expect(reopened.readSettings().orchestrator.effort).toBe("max");
    fs.writeFileSync(file, JSON.stringify({ orchestrator: { engine: "claude", model: "opus", effort: "--yolo" } }));
    expect(reopened.readSettings().orchestrator).not.toHaveProperty("effort");
    reopened.close();
  });

  it("keeps the tour finished once it is, and reads older settings files as not toured", () => {
    const store = new Store(tempDir(), tempDir());
    const file = path.join(store.configRoot, "settings.json");
    fs.writeFileSync(file, JSON.stringify({ defaultEngine: "codex", theme: "builtin" }));
    expect(store.readSettings()).toMatchObject({ defaultEngine: "codex", theme: "apex-forge", tourDone: false });
    fs.writeFileSync(file, JSON.stringify({ theme: "tokyo-night" }));
    expect(store.readSettings().theme).toBe("tokyo-night");
    fs.writeFileSync(file, JSON.stringify({ theme: "../../etc" }));
    expect(store.readSettings().theme).toBe("omarchy");
    store.writeSettings({ ...store.readSettings(), tourDone: true });
    expect(store.readSettings().tourDone).toBe(true);
    fs.writeFileSync(file, JSON.stringify({ tourDone: "yes" }));
    expect(store.readSettings().tourDone).toBe(false);
    store.close();
  });

  it("leaves a settings.json that doesn't parse alone, and reads defaults meanwhile", () => {
    const store = new Store(tempDir(), tempDir());
    const file = path.join(store.configRoot, "settings.json");
    const halfEdited = '{ "defaultEngine": "codex", "theme": "builtin",\n';
    fs.writeFileSync(file, halfEdited);
    expect(store.readSettings()).toMatchObject({ defaultEngine: "claude", theme: "omarchy" });
    expect(fs.readFileSync(file, "utf8")).toBe(halfEdited);
    store.close();
  });

  it("leaves an engines.json that doesn't parse alone, reads the seeded engines meanwhile, and sets it aside only when asked", () => {
    const store = new Store(tempDir(), tempDir());
    const file = path.join(store.configRoot, "engines.json");
    const halfEdited = '{ "engines": [ { "id": "claude", "label": "Mine",\n';
    fs.writeFileSync(file, halfEdited);
    const seeded = seedEngines().map((row) => row.id);
    expect(store.readEngineRows().map((row) => row.id)).toEqual(seeded);
    expect(fs.readFileSync(file, "utf8")).toBe(halfEdited);
    expect(fs.existsSync(`${file}.broken`)).toBe(false);
    // A save doesn't set it aside on its own any more: it is refused, and the window offers Move it aside.
    expect(() => store.writeEngineRows(store.readEngineRows())).toThrow(/can't be read/);
    expect(fs.existsSync(`${file}.broken`)).toBe(false);
    expect(store.restoreSavedCopy(file)).toBe(true);
    expect(fs.readFileSync(`${file}.broken`, "utf8")).toBe(halfEdited);
    expect(store.readEngineRows().map((row) => row.id)).toEqual(seeded);
    store.close();
  });
});

describe("files", () => {
  it("lists one level, folders first, dependencies dimmed and .git hidden", () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, ".git"));
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.mkdirSync(path.join(dir, "src"));
    fs.writeFileSync(path.join(dir, "b.txt"), "");
    fs.writeFileSync(path.join(dir, "a.txt"), "");
    expect(listDir(dir).map((node) => [node.name, node.kind, Boolean(node.quiet)])).toEqual([
      ["src", "dir", false],
      ["node_modules", "dir", true],
      ["a.txt", "file", false],
      ["b.txt", "file", false],
    ]);
  });
});

describe("text helpers", () => {
  it("quotes paths for a shell and splits argument strings back", () => {
    expect(shellQuote("/tmp/plain-path.txt")).toBe("/tmp/plain-path.txt");
    expect(shellQuote("/tmp/it's here")).toBe(`'/tmp/it'\\''s here'`);
    for (const args of [["-i", "{prompt}"], ["--model", "two words", 'say "hi"', "back\\slash", ""]]) {
      expect(splitArgs(joinArgs(args))).toEqual(args);
    }
    const now = Date.parse("2026-09-25T12:00:00Z");
    expect(timeAgo("2026-09-25T11:59:50Z", now)).toBe("just now");
    expect(timeAgo("2026-09-25T11:30:00Z", now)).toBe("30 min ago");
    expect(timeAgo("2026-09-25T15:00:00Z", now)).toBe("in 3 hr");
    expect(timeAgo("2026-09-25T12:00:15Z", now)).toBe("just now");
    expect(timeAgo("2026-09-25T11:30:00Z", now, "de")).toBe("vor 30 Min.");
    expect(timeAgo("2026-09-24T11:30:00Z", now, "fr")).toBe("hier");
  });

  it("says a time that rounds up to the next unit in that unit, not as 60 minutes or 24 hours", () => {
    const now = Date.parse("2026-09-25T12:00:00Z");
    // 59 min 40 s and 23 h 40 min ago, and as far ahead.
    expect(timeAgo("2026-09-25T11:00:20Z", now)).toBe("1 hr ago");
    expect(timeAgo("2026-09-24T12:20:00Z", now)).toBe("yesterday");
    expect(timeAgo("2026-09-25T12:59:40Z", now)).toBe("in 1 hr");
    expect(timeAgo("2026-09-26T11:40:00Z", now)).toBe("tomorrow");
    expect(timeAgo("2026-09-25T11:00:20Z", now, "de")).toBe("vor 1 Std.");
    expect(timeAgo("2026-09-24T12:20:00Z", now, "fr")).toBe("hier");
    // Just short of rounding up, they stay in their own unit.
    expect(timeAgo("2026-09-25T11:01:00Z", now)).toBe("59 min ago");
    expect(timeAgo("2026-09-24T13:00:00Z", now)).toBe("23 hr ago");
    expect(timeAgo("2026-09-25T11:01:00Z", now, "de")).toBe("vor 59 Min.");
  });

  it("cuts titles between characters, never between the two halves of an emoji", () => {
    // A lone half of a pair, which shows as � and is saved as one.
    const broken = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
    expect(cutText("ab🚀cd", 3)).toBe("ab");
    expect(cutText("ab🚀cd", 4)).toBe("ab🚀");
    expect(cutText("abc", 9)).toBe("abc");
    const said = (at: number) => `${"x".repeat(at)}${"🚀".repeat(60)} and then some more words`;
    for (let at = 0; at < 4; at += 1) {
      for (const title of [titleFromPrompt(said(at)), oneLine(said(at), 56), taskTitle(said(at)), handoffTitle(said(at))]) {
        expect(title, JSON.stringify(title)).not.toMatch(broken);
        expect(title.endsWith("…")).toBe(true);
      }
    }
  });
});

describe("day headings", () => {
  const now = new Date(2026, 8, 29, 15, 0).getTime();
  const at = (month: number, day: number, hour = 10, year = 2026) => new Date(year, month, day, hour).toISOString();

  it("groups by the local calendar day", () => {
    expect(dayKey(at(8, 29, 0))).toBe("2026-09-29");
    expect(dayKey(at(8, 29, 23))).toBe("2026-09-29");
    expect(dayKey(at(8, 28, 23))).toBe("2026-09-28");
  });

  it("says today, yesterday, a weekday, then a date", () => {
    expect(dayHeading(at(8, 29, 1), "en", now)).toBe("Today");
    expect(dayHeading(at(8, 28, 23), "en", now)).toBe("Yesterday");
    expect(dayHeading(at(8, 25), "en", now)).toBe("Friday");
    expect(dayHeading(at(8, 20), "en", now)).toBe("Sep 20");
    expect(dayHeading(at(11, 31, 10, 2025), "en", now)).toBe("Dec 31, 2025");
    expect(dayHeading(at(8, 28), "de", now)).toBe("Gestern");
  });
});

describe("when a routine is due", () => {
  const now = new Date(2026, 8, 29, 5, 0).getTime();
  const at = (day: number, hour: number) => new Date(2026, 8, day, hour).toISOString();

  it("gives the day before the time once it isn't today, in the language's own clock", () => {
    expect(fireTime(at(29, 8), "en-US", now)).toBe("08:00 AM");
    expect(fireTime(at(30, 3), "en-US", now)).toBe("tomorrow 03:00 AM");
    expect(fireTime(at(30, 3), "de", now)).toBe("morgen 03:00");
    expect(fireTime(at(30, 15), "en-GB", now)).toBe("tomorrow 15:00");
    expect(fireTime(at(31, 9), "en-GB", now)).toMatch(/^Thu 09:00$/);
    expect(fireTime(new Date(2026, 9, 20, 9).toISOString(), "en-GB", now)).toBe("20 Oct 09:00");
  });
});

describe("a routine's failures in a row", () => {
  it("counts failed starts, error exits, timeouts and cut-off runs, not questions or runs from before results", () => {
    const run = (status: RunMeta["status"], result: RunMeta["result"] = null, more: Partial<RunMeta> = {}) => ({ status, result, ...more });
    expect(failStreak([])).toBe(0);
    expect(failStreak([run("running"), run("exited", "failed"), run("failed", "failed"), run("exited", "finished"), run("exited", "failed")])).toBe(2);
    expect(failStreak([run("stopped"), run("exited", "failed")])).toBe(0);
    // Timeouts and cut-off runs add to the streak; a question, or one ended stuck on a question, ends it.
    expect(failStreak([run("stopped", "timeout"), run("stopped", "cutoff"), run("exited", "failed")])).toBe(3);
    expect(failStreak([run("running", "question"), run("stopped", "timeout")])).toBe(0);
    expect(failStreak([run("stopped", "question"), run("failed", "failed")])).toBe(0);
    expect(failStreak([run("stopped", "stuck"), run("stopped", "timeout")])).toBe(0);
    // Runs from before results were recorded never count, whatever their exit or error said.
    expect(failStreak([run("exited", null, { exitCode: 1 }), run("failed")])).toBe(0);
    expect(failStreak([run("stopped", null, { error: "VibeForge closed while this run was going." }), run("exited", "failed")])).toBe(0);
    expect(failStreak([run("stopped", null, { error: "Stopped when VibeForge quit." })])).toBe(0);
  });

  it("calls a run cut off from what it recorded, never from its error text", () => {
    expect(isCutOffRun({ status: "stopped", result: "cutoff" })).toBe(true);
    expect(isCutOffRun({ status: "stopped", origin: "routine", cutOff: "quit" })).toBe(true);
    expect(isCutOffRun({ status: "running", result: "cutoff" })).toBe(false);
    // A task's or chat's run cut off by a quit keeps its own status; old error text means nothing.
    expect(isCutOffRun({ status: "stopped", origin: "task", cutOff: "quit" })).toBe(false);
    expect(isCutOffRun({ status: "exited", origin: "chat", error: "The terminal host stopped, so this terminal was cut off." } as never)).toBe(false);
    expect(isCutOffRun({ status: "stopped", origin: "routine", error: "Stopped when VibeForge quit." } as never)).toBe(false);
  });

  it("validates routine time limits and keeps old routines without one", () => {
    expect(DEFAULT_ROUTINE_TIMEOUT_MINUTES).toBe(120);
    expect(isRoutineTimeoutValid(5)).toBe(true);
    expect(isRoutineTimeoutValid(120)).toBe(true);
    expect(isRoutineTimeoutValid(10_080)).toBe(true);
    expect(isRoutineTimeoutValid(4)).toBe(false);
    expect(isRoutineTimeoutValid(10_081)).toBe(false);
    expect(isRoutineTimeoutValid(15.5)).toBe(false);
    // Saved before time limits existed: none, until the person sets one.
    expect(normalizeRoutineTimeout(undefined)).toBeNull();
    expect(normalizeRoutineTimeout(null)).toBeNull();
    expect(normalizeRoutineTimeout(30)).toBe(30);
    expect(normalizeRoutineTimeout(2)).toBe(120);
  });

  it("treats any question as one: a known prompt, a reply or bottom line ending in \"?\", or a wait for a key", () => {
    expect(isQuestionForPerson("All checks look good.\nShould I update the major versions too?")).toBe(true);
    expect(isQuestionForPerson("Which branch should I target?\n1. main\n2. staging")).toBe(true);
    expect(isQuestionForPerson("Would you like me to apply these edits?")).toBe(true);
    expect(isQuestionForPerson("Proceed?")).toBe(true);
    expect(isQuestionForPerson("Done! Anything else you need help with?")).toBe(true);
    expect(isQuestionForPerson("Is it OK to delete them?")).toBe(true);
    expect(isQuestionForPerson("Ready to push these 3 commits?")).toBe(true);
    expect(isQuestionForPerson("Okay to proceed?")).toBe(true);
    expect(isQuestionForPerson("**Want me to open a PR?**")).toBe(true);
    expect(isQuestionForPerson("Press Enter to continue")).toBe(true);
    expect(isQuestionForPerson("Waiting for your approval...")).toBe(true);
    expect(isQuestionForPerson(null, "Quick safety check:\nDo you trust the files in this folder?\n❯ 1. Yes, proceed")).toBe(true);

    // Summaries, code blocks, URLs and a question mid-reply aren't questions.
    expect(isQuestionForPerson("Updated README.md and all tests pass.")).toBe(false);
    expect(isQuestionForPerson("### Should I keep this?\nYes, tests pass.")).toBe(false);
    expect(isQuestionForPerson("```ts\nconst ok = x ? 1 : 2;\n```\nChecked https://example.com?a=1\nDone.")).toBe(false);

    // A quiet screen: a question near the bottom counts even with choices or the CLI's frame below it.
    expect(screenAsks("Do you trust the authors of the files in this folder?\n  Yes, continue\n  No, exit\n\nEnter to confirm · Esc to exit")).toBe(true);
    expect(screenAsks("Trust folder and continue?\n╭────────╮\n│ >      │\n╰────────╯")).toBe(true);
    expect(screenAsks("Waiting for authentication…")).toBe(true);
    expect(screenAsks("Press Enter to continue")).toBe(true);
    expect(screenAsks("Running: cargo build --release")).toBe(false);
    expect(screenAsks("⎿ Running…\n╭────╮\n│ >  │\n╰────╯\n  ? for shortcuts")).toBe(false);
  });

  it("ends a turn only on the CLI's log; a quiet screen can only be a question or still working", () => {
    expect(classifyRoutineTurn({ reply: "Summary complete.", screen: "", fromScreen: false, hasLogReader: true })).toBe("finished");
    expect(classifyRoutineTurn({ reply: "Could you confirm the target branch?", screen: "", fromScreen: false, hasLogReader: true })).toBe("question");
    // A closing offer after the work is done ends the turn; a question about the work waits.
    for (const offer of ["Done: 3 files updated.\n\nWant me to also open a PR?", "All tests pass. Anything else?", "Let me know if you'd like changes.", "Would you like me to also update the changelog?"]) {
      expect(classifyRoutineTurn({ reply: offer, screen: "", fromScreen: false, hasLogReader: true })).toBe("finished");
    }
    for (const asked of [
      "Should I delete the 3 old branches?",
      "Is it OK to push to main?",
      "Want me to proceed? (y/n)",
      "Shall I also drop the old tables?",
      "Which branch should I push to?\n\nLet me know if you have questions.",
      "Which branch should I push to? Let me know if you have questions.",
    ]) {
      expect(classifyRoutineTurn({ reply: asked, screen: "", fromScreen: false, hasLogReader: true })).toBe("question");
    }
    // On a screen-only CLI an offer is never taken as the end.
    expect(classifyRoutineTurn({ reply: "Anything else?", screen: "Anything else?", fromScreen: true, hasLogReader: false })).toBe("question");
    // A screen-only CLI, quiet mid-work: never finished.
    expect(classifyRoutineTurn({ reply: "Running: cargo build --release", screen: "Running: cargo build --release", fromScreen: true, hasLogReader: false })).toBe("working");
    expect(classifyRoutineTurn({ reply: "Done updating dependencies.", screen: "Done updating dependencies.", fromScreen: true, hasLogReader: false })).toBe("working");
    // A log-reader CLI quiet on its screen with no log reply: still working, never finished.
    expect(classifyRoutineTurn({ reply: "⎿ Running…", screen: "⎿ Running…", fromScreen: true, hasLogReader: true })).toBe("working");
    // A question nobody knew the wording of is still a question.
    expect(classifyRoutineTurn({ reply: "Okay to proceed?", screen: "Okay to proceed?", fromScreen: true, hasLogReader: false })).toBe("question");
    expect(classifyRoutineTurn({ reply: "", screen: "Waiting for your approval...", fromScreen: true, hasLogReader: true })).toBe("question");
  });
});
