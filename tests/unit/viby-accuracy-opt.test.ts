import { describe, expect, it } from "vitest";
import { namedInWords, stillFromReading } from "../../src/core/service/orchestrator-reading.js";
import { isDestructiveStepAction } from "../../src/shared/orchestrator-actions.js";
import {
  canonicalizeName,
  cleanQuery,
  fuzzyMatchName,
  phoneticKey,
  splitWords,
} from "../../src/shared/orchestrator-fuzzy.js";
import { isSafeShellCommand } from "../../src/shared/orchestrator-intel.js";
import { discussionOnly, requestedWorker } from "../../src/shared/orchestrator-intent.js";
import { mayTryLocal, resolveLocalReflex } from "../../src/shared/orchestrator-reflex.js";
import {
  createEarlySayState,
  extractEarlySay,
  extractEarlySayDelta,
  normalizePlanCandidate,
  repairJsonObjects,
  repairJsonText,
  stripCodeFences,
  stripThinkingTags,
} from "../../src/shared/orchestrator-repair.js";
import {
  broadProtectedPath,
  classifyStepRisk,
  isPersonLedComputerStep,
  isReadOnlyStep,
  reachesFurther,
  shouldAutoRunPlan,
} from "../../src/shared/orchestrator-risk.js";
import {
  formatSettingsRules,
  normalizeSettingsSection,
  resolveSettingsStep,
  type PlanSettingsContext,
} from "../../src/shared/orchestrator-settings.js";
import {
  orchestratorVoiceWords,
  STEP_KINDS,
  stepIssue,
  type OrchestratorStep,
  type OrchestratorTurn,
  type PlanContext,
} from "../../src/shared/orchestrator.js";
import { DEFAULT_PROTECTED_PATHS, textReferencesProtectedPath } from "../../src/shared/security.js";

const makeStep = (partial: Partial<OrchestratorStep>): OrchestratorStep => ({
  id: "s1",
  kind: "show",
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
});

function makeSettings(over: Partial<PlanSettingsContext> = {}): PlanSettingsContext {
  return {
    viby: {
      planner: "claude",
      pickedEngine: "claude",
      mode: "go",
      terse: true,
      model: "",
      effort: "",
      projectsFolder: "~/Projects",
      availablePlanners: [
        { id: "claude", label: "Claude Code", available: true, models: ["sonnet", "opus"], efforts: ["low", "medium", "high"] },
        { id: "agy", label: "Antigravity CLI", available: true, models: ["gemini-2.5-pro"], efforts: ["low", "medium", "high"] },
      ],
    },
    voice: {
      ready: true,
      activeModel: "ggml-small.en.bin",
      pickedModel: "auto",
      installedModels: [{ name: "ggml-small.en.bin", path: "/models/ggml-small.en.bin", backend: "whisper", englishOnly: true }],
      runtimes: { whisperServer: true, whisperCli: true, sherpa: false, recorder: "pw-record", piper: true },
      language: "en",
      talkBack: true,
      talkOver: "auto",
      activeSpeaker: "en_US-lessac-medium",
      pickedSpeaker: "auto",
      installedVoices: [{ name: "en_US-lessac-medium", path: "/voices/en_US-lessac-medium.onnx" }],
      mouseButton: "off",
      sendButton: "pointer",
      agent: "",
    },
    app: {
      defaultEngine: "claude",
      defaultShell: "/bin/bash",
      theme: "omarchy",
      availableThemes: ["catppuccin-mocha", "tokyo-night", "gruvbox-dark"],
      language: "en",
      terminalFontSize: 13,
      terminalFontFamily: "JetBrainsMono Nerd Font",
      notify: true,
      sounds: { on: true, volume: 0.6, voice: true, attention: true, finished: true, routines: false, inFront: false },
      tray: true,
      closeToTray: true,
      autostart: false,
      usage: true,
      planLimits: false,
      quotaAlerts: false,
      activity: "git",
      checkUpdates: true,
      companion: { enabled: false, port: 4318 },
      sync: { enabled: false, name: "Workstation" },
      agentTalk: { on: false, lead: "", handOff: "ask", reviewRounds: 1, maxMessages: 6, maxWorking: 3, maxHandOffs: 4, leadApplies: false },
      keepRuns: { days: 30, maxMb: 1000 },
    },
    security: {
      lockEnabled: false,
      lockOnLaunch: true,
      lockOnCloseToTray: true,
      idleLockMinutes: 15,
      lockOnSystemLock: true,
      systemAuthEnabled: false,
      pauseRemoteWhenLocked: false,
      redactNotificationsWhenLocked: true,
      stepUpAuth: false,
      privacyMode: false,
      secretScrubbing: true,
      controlSocketPolicy: "full",
      companionReadOnly: false,
      companionPauseWhenLocked: false,
      companionCodeExpires: false,
      dockEphemeral: false,
      dockLocalhostOnly: false,
      strictOffline: false,
      protectedPaths: [...DEFAULT_PROTECTED_PATHS, "secrets/", "*.key"],
    },
    ...over,
  };
}

describe("1. JSON extraction, repair, alias normalization, and depth-safe early say", () => {
  it("normalizes object options, surface merging, scalar coercions, step aliases, and double-encoded envelopes", () => {
    const wrapped = {
      result: JSON.stringify({
        structured_output: {
          say: "On it.",
          steps: [
            { kind: "SETTINGS", setting: "terminalFontSize", value: 16 },
            { kind: "SETTINGS", target: "notify", prompt: true },
            { kind: "SHELL", cmd: "npm test", project: "api" },
            { kind: "show", view: "tasks" },
            { kind: "web", url: "https://omarchy.org/manual", query: "manual" },
            { kind: "task", action: "create", title: "Audit", status: 1 },
            { kind: "computer", action: "click", target: "label:Save", surface: "app", options: { nth: 2 } },
            { kind: "computer", action: "type", text: "hello", surface: "browser" },
          ],
        },
      }),
    };
    const norm = normalizePlanCandidate(wrapped, STEP_KINDS) as { say: string; steps: Array<Record<string, unknown>> };
    expect(norm.say).toBe("On it.");
    expect(norm.steps[0]).toMatchObject({ kind: "settings", target: "terminalFontSize", prompt: "16" });
    expect(norm.steps[1]).toMatchObject({ kind: "settings", target: "notify", prompt: "true" });
    expect(norm.steps[2]).toMatchObject({ kind: "shell", prompt: "npm test", workspace: "api" });
    expect(norm.steps[3]).toMatchObject({ kind: "show", target: "tasks" });
    expect(norm.steps[4]).toMatchObject({ kind: "web", target: "https://omarchy.org/manual", prompt: "manual" });
    expect(norm.steps[5]).toMatchObject({ kind: "task", action: "create", name: "Audit", status: "1" });
    expect(norm.steps[6]).toMatchObject({ kind: "computer", options: JSON.stringify({ nth: 2, surface: "app" }) });
    expect(norm.steps[7]).toMatchObject({ kind: "computer", prompt: "hello", options: "surface=browser" });

    // `view` is ONLY mapped to `target` on `show` steps
    const nonShow = normalizePlanCandidate({ say: "", steps: [{ kind: "tell", view: "tasks", message: "hi" }] }, STEP_KINDS) as {
      steps: Array<Record<string, unknown>>;
    };
    expect(nonShow.steps[0].target).toBeUndefined();
    expect(nonShow.steps[0].prompt).toBe("hi");
  });

  it("preserves nested triple-backticks in fenced JSON and strips thinking blocks", () => {
    const nestedFence = [
      "<think>Maybe {\"say\":\"wrong\",\"steps\":[]}</think>",
      "```json",
      '{"say":"Use this:","steps":[{"kind":"skill","action":"create","name":"Bash","prompt":"Example:\\n```bash\\nls -la\\n```"}]}',
      "```",
    ].join("\n");
    expect(stripThinkingTags("<thought>{bad}</thought>{\"say\":\"ok\"}")).toBe('{"say":"ok"}');
    const stripped = stripCodeFences(nestedFence);
    expect(stripped).toContain("```bash");
    const parsed = repairJsonObjects(nestedFence);
    expect(parsed).toHaveLength(1);
    expect((parsed[0] as { say: string; steps: Array<{ prompt: string }> }).say).toBe("Use this:");
    expect((parsed[0] as { steps: Array<{ prompt: string }> }).steps[0].prompt).toContain("```bash\nls -la\n```");
  });

  it("repairs invalid backslash escapes, raw control chars, and JSONC comments while preserving URLs", () => {
    const raw = [
      "{",
      '  // line comment',
      '  "say": "It\\\'s regex \\d+\\.\\s+\\w+ and https://example.com/a", /* block comment */',
      `  "steps": [{"kind":"shell","prompt":"echo \x1b[31mhi\x1b[0m",},], // trailing`,
      "}",
    ].join("\n");
    const repaired = repairJsonText(raw);
    const parsed = JSON.parse(repaired) as { say: string; steps: Array<{ prompt: string }> };
    expect(parsed.say).toBe("It's regex \\d+\\.\\s+\\w+ and https://example.com/a");
    expect(parsed.steps[0].prompt).toBe("echo \x1b[31mhi\x1b[0m");
  });

  it("never auto-closes an open non-empty steps array, only safe top-level truncation", () => {
    expect(repairJsonObjects('{"say":"Ok","steps":[{"kind":"start","workspace":"api","engine":"claude"}')).toEqual([]);
    expect(repairJsonObjects('{"say":"Ok","steps":[{"kind":"start","workspace":"api"')).toEqual([]);
    expect(repairJsonObjects('{"say":"Ok","steps":[]')).toEqual([{ say: "Ok", steps: [] }]);
    expect(repairJsonObjects('{"say":"Ok","steps":[')).toEqual([{ say: "Ok", steps: [] }]);
    expect(repairJsonObjects('{"say":"Ok","steps":[{"kind":"show","target":"home"}]')).toEqual([
      { say: "Ok", steps: [{ kind: "show", target: "home" }] },
    ]);
  });

  it("extracts early say ONLY at top-level brace depth 1 and supports O(chunk) incremental deltas", () => {
    // Must NOT match nested `"say"` inside step prompts or objects
    const nestedOnly = '{"steps":[{"kind":"tell","prompt":"emit \\"say\\":\\"fake\\"","say":"also fake"}';
    expect(extractEarlySay(nestedOnly)).toBeNull();
    // Matches real top-level `"say"` that appears after `steps`
    const stepsFirst = '{"steps":[{"kind":"tell","prompt":"\\"say\\":\\"fake\\""}],"say":"Real message."}';
    expect(extractEarlySay(stepsFirst)).toBe("Real message.");
    // Never leaks unclosed thinking blocks
    expect(extractEarlySay('<think>{"say":"internal thought"}</think>{"say":"Spoken."}')).toBe("Spoken.");
    expect(extractEarlySay('<think>{"say":"still thinking"}')).toBeNull();

    // Incremental delta streaming across chunks
    const state = createEarlySayState();
    expect(extractEarlySayDelta(state, '{"type":"stream_event","event":{"delta":{"partial_json":"{\\"steps\\":[{\\"say\\":\\"nested\\"}],\\"say\\":\\"Hel"}}}\n')).toBeNull();
    expect(extractEarlySayDelta(state, '{"type":"stream_event","event":{"delta":{"partial_json":"lo world!\\"}"}}}\n')).toBe("Hello world!");
    expect(extractEarlySayDelta(state, "more trailing data")).toBe("Hello world!");
  });
});

describe("2. Protected-Path risk classification and [...] glob bypass", () => {
  it("blocks [ and ] in isSafeShellCommand and catches glob/bracket/custom protected paths in security.ts", () => {
    expect(isSafeShellCommand("cat .en[v]")).toBe(false);
    expect(isSafeShellCommand("cat foo.[p]em")).toBe(false);
    expect(isSafeShellCommand("cat package.json")).toBe(true);

    expect(textReferencesProtectedPath("cat .en[v]")).toBe(".env*");
    expect(textReferencesProtectedPath("cat foo.[p]em")).toBe("*.pem");
    expect(textReferencesProtectedPath("cat .e*")).toBe(".env*");
    expect(textReferencesProtectedPath("cat ~/.s*h/id_rsa")).toBe("~/.ssh");
    expect(textReferencesProtectedPath("gh auth token")).toBe("~/.config/gh");
    expect(textReferencesProtectedPath("cat secrets/token.txt", [...DEFAULT_PROTECTED_PATHS, "secrets/"])).toBe("secrets/");
    expect(textReferencesProtectedPath("cat .env.example")).toBeNull();
  });

  it("uses user custom protectedPaths across all classifyStepRisk sites and glob-aware broadProtectedPath", () => {
    const context: PlanContext = {
      workspaces: [{ id: "ws1", name: "App", folder: "~/Projects/App", git: true }],
      engines: [{ id: "claude", label: "Claude Code", available: true, bin: "claude" }],
      running: [],
      projectsFolder: "~/Projects",
      settings: makeSettings(),
    };
    expect(classifyStepRisk(makeStep({ kind: "shell", prompt: "cat secrets/api.txt" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "verify", prompt: "cat prod.key" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "type", prompt: "cat .e*" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "type", prompt: "cat secrets/db" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "workspace", action: "copy-setup", target: "ws1", options: "files=.e*" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "workspace", action: "copy-setup", target: "ws1", options: "files=*.key" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "workbench", prompt: "mkdir", folder: "~/.ssh/evil" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "workbench", prompt: "mkdir", folder: "secrets/sub" }), context).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "workbench", prompt: "mkdir", folder: "src/components" }), context).risk).toBe("low");

    expect(broadProtectedPath("*.json", context)).toBe(true);
    expect(broadProtectedPath("src*", context)).toBe(true);
    expect(broadProtectedPath("~/Proj*", context)).toBe(true);
    expect(broadProtectedPath("~/.vault", context)).toBe(false);
  });
});

describe("3. Decision D1 approval gates, plannerVendor(agy), and hardened isPersonLedComputerStep", () => {
  it("catches legacy omitted actions, routine/skill/agent/task edits, close-window, and agy cross-vendor switches", () => {
    // Legacy omitted-action task (create-run) & routine (enable)
    expect(reachesFurther(makeStep({ kind: "task", action: "", target: "", workspaceId: "ws1", agentId: "ag1", prompt: "Fix it" }))).toBe(true);
    expect(classifyStepRisk(makeStep({ kind: "task", action: "", target: "", workspaceId: "ws1", agentId: "ag1", prompt: "Fix it" })).risk).toBe("high");
    expect(reachesFurther(makeStep({ kind: "routine", action: "", target: "r1", prompt: "enable" }))).toBe(true);
    expect(classifyStepRisk(makeStep({ kind: "routine", action: "", target: "r1", prompt: "enable" })).risk).toBe("high");

    // routine:edit (even with empty prompt), skill:edit with agents, agent:edit with allowRoutines=true, task:edit risky fields
    expect(reachesFurther(makeStep({ kind: "routine", action: "edit", target: "r1", schedule: "daily at 9am", prompt: "" }))).toBe(true);
    expect(reachesFurther(makeStep({ kind: "skill", action: "edit", target: "sk1", agents: ["ag1"], prompt: "" }))).toBe(true);
    expect(reachesFurther(makeStep({ kind: "agent", action: "edit", target: "ag1", options: "allowRoutines=true", prompt: "" }))).toBe(true);
    expect(reachesFurther(makeStep({ kind: "task", action: "edit", target: "t1", prompt: "new instructions" }))).toBe(true);
    expect(reachesFurther(makeStep({ kind: "task", action: "edit", target: "t1", options: "isolated=false", prompt: "" }))).toBe(true);
    expect(reachesFurther(makeStep({ kind: "task", action: "edit", target: "t1", options: "shareCheckout=true", prompt: "" }))).toBe(true);
    expect(reachesFurther(makeStep({ kind: "task", action: "edit", target: "t1", name: "Renamed", prompt: "" }))).toBe(false);

    // computer close-window (+ closeapp/killwindow aliases) is high-risk & destructive; move-window-workspace / toggle-fullscreen (+ aliases) are low-risk
    expect(isDestructiveStepAction("computer", "close-window")).toBe(true);
    expect(isDestructiveStepAction("computer", "closeapp")).toBe(true);
    expect(isDestructiveStepAction("computer", "killwindow")).toBe(true);
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "close-window", target: "Chrome" }))).toMatchObject({ risk: "high", category: "stop" });
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "closeapp", target: "Chrome" }))).toMatchObject({ risk: "high", category: "stop" });
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "killwindow", target: "Chrome" }))).toMatchObject({ risk: "high", category: "stop" });
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "move-window-workspace", target: "Chrome", prompt: "3" })).risk).toBe("low");
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "sendtoworkspace", target: "Chrome", prompt: "3" })).risk).toBe("low");
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "toggle-fullscreen", target: "Chrome" })).risk).toBe("low");
    expect(classifyStepRisk(makeStep({ kind: "computer", action: "maximizewindow", target: "Chrome" })).risk).toBe("low");

    // Aliased destructive actions normalized via shared helpers
    expect(isDestructiveStepAction("agent", "trash")).toBe(true);
    expect(isDestructiveStepAction("task", "applycopy")).toBe(true);
    expect(isDestructiveStepAction("memory", "wipe")).toBe(true);

    // plannerVendor recognizes agy/antigravity -> google
    const agyCtx: PlanContext = {
      workspaces: [],
      engines: [{ id: "agy", label: "Antigravity CLI", available: true, bin: "agy" }],
      running: [],
      settings: makeSettings({ viby: { ...makeSettings().viby, planner: "agy", pickedEngine: "agy" } }),
    };
    expect(classifyStepRisk(makeStep({ kind: "settings", target: "viby.model", prompt: "opus" }), agyCtx).risk).toBe("high");
    expect(classifyStepRisk(makeStep({ kind: "settings", target: "viby.model", prompt: "gemini-2.5-pro" }), agyCtx).risk).toBe("low");
  });

  it("blocks prompt-injected newline/shell punctuation in type and unrequested keys/chords in isPersonLedComputerStep", () => {
    // Newline injection, submit=true, and clear=true in type
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello\n" }), "type hello")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello\n" }), "type hello and press enter")).toBe(true);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello", options: "surface=browser, submit=true" }), "type hello into search")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello", options: "surface=browser, submit=true" }), "type hello and press enter")).toBe(true);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello", options: "surface=browser, submit=true" }), "type hello and submit")).toBe(true);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello", options: "surface=browser, clear=true" }), "type hello into search")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello", options: "surface=browser, clear=true" }), "clear the box and type hello")).toBe(true);
    // Shell/control punctuation not in said
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello; whoami" }), "type hello whoami")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "type", prompt: "hello; whoami" }), "type hello; whoami")).toBe(true);

    // Bare keys NEVER vacuously pass
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Return" }), "click play")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "r" }), "click play")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Delete" }), "click play")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Escape" }), "press esc")).toBe(true);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "F5" }), "press f5")).toBe(true);

    // Scattered prose modifier false positives are blocked; explicit contiguous chord phrases pass
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Ctrl+C" }), "check c in the control panel")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Super+L" }), "windows terminal l")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Ctrl+C" }), "press ctrl+c")).toBe(true);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Ctrl+Shift+T" }), "press ctrl and shift and t")).toBe(true);

    // Sensitive chords (Ctrl+V, Ctrl+Shift+V, Ctrl+Q, Alt+F4) ALWAYS wait for Go after reading
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Ctrl+Q" }), "press ctrl q")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Ctrl+V" }), "press ctrl v")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Ctrl+Shift+V" }), "press ctrl shift v")).toBe(false);
    expect(isPersonLedComputerStep(makeStep({ kind: "computer", action: "key", prompt: "Alt+F4" }), "press alt f4")).toBe(false);
    expect(shouldAutoRunPlan([makeStep({ kind: "computer", action: "key", prompt: "Return" })], null, { mode: "go", fromReading: true, said: "click submit" })).toBe(false);
  });
});

describe("4. 0ms local reflexes, polite imperatives, multilingual guards, and Computer Use reflexes", () => {
  const ctx: PlanContext = {
    workspaces: [
      { id: "vf", name: "VibeForge", folder: "~/Projects/VibeForge", git: true },
      { id: "jp", name: "東京アプリ", folder: "~/Projects/tokyo", git: true },
    ],
    engines: [
      { id: "claude", label: "Claude Code", available: true, bin: "claude" },
      { id: "codex", label: "Codex", available: true, bin: "codex" },
    ],
    running: [
      { id: "pty-1", engine: "Claude Code", workspace: "VibeForge", folder: "~/Projects/VibeForge", working: true, orchestrated: true },
    ],
    routines: [{ id: "rt-1", name: "Daily Audit", schedule: "daily at 9am", enabled: false }],
    copies: [{ id: "cp-1", name: "fix-auth", branch: "vibeforge/fix-auth", workspace: "VibeForge" }],
    chats: [{ id: "ch-1", title: "Design Review", engine: "claude", live: false }],
    settings: makeSettings(),
  };

  it("fixes waiting-plan Ok/Okay, remember/note tightening, Unicode names, polite imperatives, and temporal guards", () => {
    expect(resolveLocalReflex("Ok.", ctx, null, true)).toEqual({ kind: "plan-go" });
    expect(resolveLocalReflex("Okay.", ctx, null, true)).toEqual({ kind: "plan-go" });
    expect(resolveLocalReflex("Viby, okay.", ctx, null, true)).toEqual({ kind: "plan-go" });

    // Tightened remember / note
    expect(resolveLocalReflex("remember when we fixed auth", ctx)).toBeNull();
    expect(resolveLocalReflex("remember what Claude said", ctx)).toBeNull();
    expect(resolveLocalReflex("remember we use pnpm and start Claude in api", ctx)).toBeNull();
    expect(resolveLocalReflex("note that tests are failing, fix them", ctx)).toBeNull();
    expect(resolveLocalReflex("note this error", ctx)).toBeNull();
    expect(resolveLocalReflex("note that we use pnpm", ctx)).toMatchObject({ tag: "remember", rawSteps: [{ kind: "memory", action: "append", prompt: "we use pnpm" }] });
    expect(resolveLocalReflex("note: prefer vitest", ctx)).toMatchObject({ tag: "remember", rawSteps: [{ kind: "memory", action: "append", prompt: "prefer vitest" }] });

    // Non-Latin Unicode workspace matching
    expect(resolveLocalReflex("open 東京アプリ", ctx)).toMatchObject({ tag: "show", rawSteps: [{ kind: "show", workspace: "jp" }] });

    // Polite imperatives allow `?`, bare questions do not
    expect(resolveLocalReflex("can you open Tasks?", ctx)).toMatchObject({ tag: "show", rawSteps: [{ kind: "show", target: "tasks" }] });
    expect(resolveLocalReflex("could you switch to VibeForge?", ctx)).toMatchObject({ tag: "show", rawSteps: [{ kind: "show", workspace: "vf" }] });
    expect(resolveLocalReflex("would you please pause routine Daily Audit?", ctx)).toMatchObject({ tag: "routine-pause", rawSteps: [{ kind: "routine", action: "disable", target: "rt-1" }] });
    expect(resolveLocalReflex("open tasks?", ctx)).toBeNull();
    expect(mayTryLocal("can you open Tasks?")).toBe(true);
    expect(mayTryLocal("what is this error?")).toBe(false);
    expect(mayTryLocal("start Claude in VibeForge to refactor auth")).toBe(false);

    // Temporal/conditional guard
    expect(resolveLocalReflex("focus window Chrome when it opens", ctx)).toBeNull();
  });

  it("handles expanded workbench, settings toggle, routine, read/stop, diagnostics, inventory, computer use, and multilingual reflexes", () => {
    // Workbench
    expect(resolveLocalReflex("open files", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "open-files" }] });
    expect(resolveLocalReflex("open browser", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "open-browser" }] });
    expect(resolveLocalReflex("close side panel", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "close-side" }] });
    expect(resolveLocalReflex("reload browser", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "reload-browser" }] });
    expect(resolveLocalReflex("split right", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "split-right" }] });
    expect(resolveLocalReflex("split down", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "split-down" }] });
    expect(resolveLocalReflex("zoom pane", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "zoom" }] });
    expect(resolveLocalReflex("next pane", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "next-pane" }] });
    expect(resolveLocalReflex("prev pane", ctx)).toMatchObject({ tag: "workbench", rawSteps: [{ kind: "workbench", prompt: "prev-pane" }] });
    expect(resolveLocalReflex("open folder", ctx, { view: "code", workspaceId: "vf" })).toMatchObject({
      tag: "workbench",
      rawSteps: [{ kind: "workbench", prompt: "open-folder", workspace: "vf" }],
    });

    // Settings toggles
    expect(resolveLocalReflex("turn on streamer mode", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "streamerMode", prompt: "on" }] });
    expect(resolveLocalReflex("zerg mode off", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "zergMode", prompt: "off" }] });
    expect(resolveLocalReflex("disable sounds", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "sounds", prompt: "off" }] });
    expect(resolveLocalReflex("notifications on", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "notifications", prompt: "on" }] });
    expect(resolveLocalReflex("strict offline on", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "strictOffline", prompt: "on" }] });
    expect(resolveLocalReflex("switch to cloud mode", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "local", prompt: "off" }] });
    expect(resolveLocalReflex("turn on local mode", ctx)).toMatchObject({ tag: "settings", rawSteps: [{ kind: "settings", target: "local", prompt: "on" }] });

    // Routine enable / run, unambiguous read / stop
    expect(resolveLocalReflex("enable routine Daily Audit", ctx)).toMatchObject({ tag: "routine", rawSteps: [{ kind: "routine", action: "enable", target: "rt-1" }] });
    expect(resolveLocalReflex("run routine Daily Audit", ctx)).toMatchObject({ tag: "routine", rawSteps: [{ kind: "routine", action: "run", target: "rt-1" }] });
    expect(resolveLocalReflex("read Claude", ctx)).toMatchObject({ tag: "read", rawSteps: [{ kind: "read", target: "pty-1" }] });
    expect(resolveLocalReflex("stop Claude", ctx)).toMatchObject({ tag: "stop", rawSteps: [{ kind: "stop", target: "pty-1" }] });

    // Diagnostics / limits / storage & inventory
    expect(resolveLocalReflex("check plan limits", ctx)).toMatchObject({ tag: "diagnostics", rawSteps: [{ kind: "inspect", prompt: "plan limits" }] });
    expect(resolveLocalReflex("how much storage?", ctx)).toMatchObject({ tag: "diagnostics", rawSteps: [{ kind: "inspect", action: "storage", prompt: "storage" }] });
    expect(resolveLocalReflex("any problems?", ctx)).toMatchObject({ tag: "diagnostics", rawSteps: [{ kind: "inspect", action: "problems", prompt: "problems" }] });
    expect(resolveLocalReflex("list copies", ctx)).toEqual({ kind: "answer", text: "Copies (1): fix-auth (VibeForge)." });
    expect(resolveLocalReflex("list chats", ctx)).toEqual({ kind: "answer", text: "Chats (1): Design Review (claude)." });
    expect(resolveLocalReflex("who is working?", ctx)).toEqual({ kind: "answer", text: "Working CLIs (1): Claude Code in VibeForge." });

    // Computer Use reflexes
    expect(resolveLocalReflex("type npm test in Chrome window", ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [
        { kind: "computer", action: "focus-window", target: "Chrome", options: "surface=desktop" },
        { kind: "computer", action: "type", prompt: "npm test", options: "surface=desktop" },
      ],
    });
    expect(resolveLocalReflex("click Save & Exit in Notes window", ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [
        { kind: "computer", action: "focus-window", target: "Notes", options: "surface=desktop" },
        { kind: "computer", action: "click", target: "label:Save & Exit", options: "surface=desktop" },
      ],
    });
    expect(resolveLocalReflex("switch to omarki workspace 3", ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [{ kind: "computer", action: "key", prompt: "Super+3", options: "surface=desktop,hyprWorkspace=true" }],
    });
    expect(resolveLocalReflex('type "hello world" into Search in Browser Dock and press enter', ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [{ kind: "computer", action: "type", target: "label:Search", prompt: "hello world", options: "surface=browser,submit=true" }],
    });
    expect(resolveLocalReflex('click the second "Delete" in VibeForge', ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [{ kind: "computer", action: "click", target: "label:Delete", options: "surface=app,nth=2" }],
    });
    expect(resolveLocalReflex("move Chrome window to workspace 4", ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [{ kind: "computer", action: "move-window-workspace", target: "Chrome", prompt: "4", options: "surface=desktop" }],
    });
    expect(resolveLocalReflex("maximize Notes window", ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [{ kind: "computer", action: "toggle-fullscreen", target: "Notes", options: "surface=desktop" }],
    });
    expect(resolveLocalReflex("close Slack window", ctx)).toMatchObject({
      tag: "computer",
      rawSteps: [{ kind: "computer", action: "close-window", target: "Slack", options: "surface=desktop" }],
    });

    // Multilingual discussionOnly & core reflexes across all 7 UI languages
    for (const phrase of ["mach nichts", "nicht ausführen", "no hagas nada", "ne fais rien", "não faça nada", "何もしないで", "不要执行"]) {
      expect(discussionOnly(phrase), phrase).toBe(true);
    }
    expect(resolveLocalReflex("öffne Tasks", ctx)).toMatchObject({ tag: "show", rawSteps: [{ kind: "show", target: "tasks" }] });
    expect(resolveLocalReflex("打开 Tasks", ctx)).toMatchObject({ tag: "show", rawSteps: [{ kind: "show", target: "tasks" }] });
    expect(resolveLocalReflex("rückgängig", ctx)).toMatchObject({ tag: "undo" });
    expect(resolveLocalReflex("撤销", ctx)).toMatchObject({ tag: "undo" });
    expect(resolveLocalReflex("was läuft?", ctx)).toEqual({ kind: "answer", text: "Open CLIs (1): Claude Code in VibeForge (working)." });
  });
});

describe("5. Fuzzy matching math, scoped cloud alias, bigrams, phonetics, and short tokens", () => {
  it("resolves exact canonical/phonetic over longer siblings, scopes cloud alias, and handles bigrams/acronyms/@tokens", () => {
    const siblings = [{ name: "Star Ledger" }, { name: "Star Ledger Docs" }];
    expect(fuzzyMatchName("Star Leger", siblings, (i) => [i.name], true)?.name).toBe("Star Ledger");

    const vfSiblings = [{ name: "VibeForge" }, { name: "VibeForge Mobile" }];
    expect(fuzzyMatchName("Vibe Forje", vfSiblings, (i) => [i.name], true)?.name).toBe("VibeForge");
    expect(phoneticKey("Vibe Forje")).toBe(phoneticKey("Vibe Forge"));

    // "cloud" must NOT hijack Cloud workspaces or "use cloud" worker requests
    const cloudCtx: PlanContext = {
      workspaces: [{ id: "cs", name: "Cloud Sync", folder: "~/CloudSync", git: true }],
      engines: [{ id: "claude", label: "Claude Code", available: true, bin: "claude" }],
      running: [],
    };
    expect(requestedWorker("use cloud", cloudCtx)).toBeUndefined();
    expect(fuzzyMatchName("Claude", cloudCtx.workspaces, (w) => [w.name], true)).toBeNull();
    // But engineAliases: true maps "cloud" -> "claude", and "cloud code" stays global
    expect(canonicalizeName("cloud")).toBe("cloud");
    expect(canonicalizeName("cloud", { engineAliases: true })).toBe("claude");
    expect(canonicalizeName("cloud code")).toBe("claudecode");

    // Bigram canonicalization & expanded STT aliases
    expect(canonicalizeName("vibe forje app")).toBe("vibeforgeapp");
    expect(canonicalizeName("oh marchy workspace")).toBe("omarchyworkspace");
    expect(canonicalizeName("codeex")).toBe("codex");
    expect(canonicalizeName("kimmy")).toBe("kimi");
    expect(canonicalizeName("copilet")).toBe("copilot");
    expect(canonicalizeName("curser")).toBe("cursor");
    expect(canonicalizeName("antigrav")).toBe("antigravity");
    expect(canonicalizeName("aggie")).toBe("agy");
    expect(canonicalizeName("vibie")).toBe("viby");

    // Short 2-3 char discriminators & 2-char acronym & per-token `@`
    expect(fuzzyMatchName("API Servr", [{ name: "API Server" }, { name: "Web Server" }], (i) => [i.name], true)?.name).toBe("API Server");
    expect(fuzzyMatchName("vf", [{ name: "VibeForge" }, { name: "Star Ledger" }], (i) => [i.name])?.name).toBe("VibeForge");
    expect(cleanQuery("@Claude @VibeForge")).toBe("Claude VibeForge");
    expect(splitWords("@Claude @VibeForge")).toEqual(["claude", "vibe", "forge"]);

    // matchEngine rejects ambiguous prefix ties
    const dupEngines = [
      { id: "claude-a", label: "Claude Alpha", available: true, bin: "claude" },
      { id: "claude-b", label: "Claude Beta", available: true, bin: "claude" },
    ];
    expect(resolveSettingsStep({ target: "defaultEngine", prompt: "claude" }, { engines: dupEngines }).issue).toBe("engine");
  });
});

describe("6. Settings parity, slim prompt budget, stepIssue(inspect:search), and namedInWords", () => {
  it("fixes viby.web + search, keepRuns units, fuzzy theme/voice.agent, singular sound*, bare talk counts, and local effort rejection", () => {
    const engines = [
      { id: "claude", label: "Claude Code", available: true, bin: "claude" },
      { id: "local", label: "Local AI", available: true, bin: "local" },
    ];
    const settings = makeSettings();
    const agents = [{ id: "ag-1", name: "Atlas" }];

    expect(resolveSettingsStep({ target: "viby.web", prompt: "on", options: "search=brave" }, { engines })).toMatchObject({
      issue: null,
      action: { op: "viby", web: true, webSearch: "brave" },
    });
    expect(resolveSettingsStep({ target: "keepRuns.days", prompt: "30 days" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { keepRuns: { days: 30 } } },
    });
    expect(resolveSettingsStep({ target: "keepRuns.days", prompt: "14d" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { keepRuns: { days: 14 } } },
    });
    expect(resolveSettingsStep({ target: "keepRuns.maxMb", prompt: "500 MB" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { keepRuns: { maxMb: 500 } } },
    });
    expect(resolveSettingsStep({ target: "keepRuns.maxMb", prompt: "2 GB" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { keepRuns: { maxMb: 2048 } } },
    });
    expect(resolveSettingsStep({ target: "theme", prompt: "catpucin mocha" }, { engines, settings })).toMatchObject({
      action: { op: "app-patch", patch: { theme: "catppuccin-mocha" } },
    });
    expect(resolveSettingsStep({ target: "voice.agent", prompt: "Atlass" }, { engines, agents, settings })).toMatchObject({
      action: { op: "voice-patch", patch: { agent: "ag-1" } },
    });
    expect(resolveSettingsStep({ target: "soundVoice", prompt: "off" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { sounds: { voice: false } } },
    });
    expect(resolveSettingsStep({ target: "maxMessages", prompt: "10" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { agentTalk: { maxMessages: 10 } } },
    });
    expect(resolveSettingsStep({ target: "reviewRounds", prompt: "3" }, { engines })).toMatchObject({
      action: { op: "app-patch", patch: { agentTalk: { reviewRounds: 3 } } },
    });
    expect(resolveSettingsStep({ target: "viby.effort", prompt: "high" }, { engines, settings: makeSettings({ viby: { ...settings.viby, planner: "local" } }) }).issue).toBe("effort");

    // Shared settings section alias normalization
    expect(normalizeSettingsSection("viby")).toBe("orchestrator");
    expect(normalizeSettingsSection("privacy")).toBe("security");
    expect(normalizeSettingsSection("local ai")).toBe("local");
    expect(normalizeSettingsSection("computeruse")).toBe("computer-use");
    expect(normalizeSettingsSection("unknown-section")).toBeNull();

    // Slim formatSettingsRules omits downloadable catalogs & verbose font/tray/lock details while full keeps them
    const slimText = formatSettingsRules(settings, { slim: true }).join("\n");
    const fullText = formatSettingsRules(settings).join("\n");
    expect(slimText).not.toContain("downloadable STT catalog");
    expect(slimText).not.toContain("downloadable voices");
    expect(slimText).not.toContain("lockOnCloseToTray");
    expect(slimText).not.toContain("JetBrainsMono");
    expect(fullText).toContain("downloadable STT catalog");
    expect(fullText).toContain("downloadable voices");
    expect(fullText).toContain("lockOnCloseToTray");
    expect(fullText).toContain("JetBrainsMono");
  });

  it("enforces inspect:search non-empty prompt, unifies orchestratorVoiceWords, and expands namedInWords", () => {
    const ctx: PlanContext = {
      workspaces: [{ id: "ws1", name: "VibeForge", folder: "~/Projects/VibeForge", git: true }],
      engines: [{ id: "claude", label: "Claude Code", available: true }],
      running: [],
    };
    expect(stepIssue(makeStep({ kind: "inspect", action: "search", workspaceId: "ws1", prompt: "" }), ctx)).toBe("prompt");
    expect(stepIssue(makeStep({ kind: "inspect", action: "search", workspaceId: "ws1", prompt: "needle" }), ctx)).toBeNull();

    const vocab = orchestratorVoiceWords(["star-ledger"], { copies: ["fix-auth"], tasks: ["Audit docs"], agents: ["Atlas"] });
    expect(vocab).toContain("Omarchy");
    expect(vocab).toContain("fix-auth");
    expect(vocab).toContain("Audit docs");

    // namedInWords recognizes engineId, name, view, and safe verb synonyms without leaking freeform prompt
    const startClaude = makeStep({ kind: "start", engineId: "claude", workspaceId: "ws1", target: "", prompt: "refactor auth" });
    expect(namedInWords(startClaude, "open Claude in VibeForge")).toBe(true);
    expect(namedInWords(startClaude, "thanks")).toBe(false);
    // A tell carries its message: naming the CLI isn't enough, the message must be the person's (M-18).
    expect(namedInWords(makeStep({ kind: "tell", target: "pty-1", prompt: "secret" }), "ask Claude to check")).toBe(false);
    expect(namedInWords(makeStep({ kind: "tell", target: "pty-1", prompt: "Please check the failing tests." }), "ask Claude to check the failing tests")).toBe(true);
    expect(namedInWords(makeStep({ kind: "task", action: "create", name: "ReleasePrep", target: "" }), "create ReleasePrep")).toBe(true);
    expect(namedInWords(makeStep({ kind: "show", view: "routines", target: "" }), "open routines")).toBe(true);

    const turns: OrchestratorTurn[] = [
      { id: "t1", at: "", from: "you", text: "inspect screen" },
      {
        id: "t2",
        at: "",
        from: "vibeforge",
        text: "Held plan",
        plan: "replaced",
        checks: [{ id: "c1", kind: "inspect", label: "screen", summary: "", details: "" }],
        steps: [makeStep({ kind: "settings", target: "localmode", prompt: "off" })],
      },
      { id: "t3", at: "", from: "you", text: "open Claude in VibeForge" },
    ];
    expect(stillFromReading([startClaude], "open Claude in VibeForge", turns, isReadOnlyStep)).toBe(false);
  });
});
