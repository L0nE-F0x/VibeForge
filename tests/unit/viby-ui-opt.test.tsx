import fs from "node:fs";
import path from "node:path";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  CallState,
  Engine,
  LiveSession,
  MaestroCopy,
  OrchestratorStep,
  OrchestratorTurn,
  OrchestratorView as View,
  Settings,
  Workspace,
} from "../../src/shared/api.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { workingLineText } from "../../src/ui/call.js";
import { isValidSearxngUrl, VibyWebCard } from "../../src/ui/components/VibyWebCard.js";
import { translate, translateCount, type Key, type Translator } from "../../src/ui/i18n/index.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";
import {
  computeSpokenProgress,
  OrchestratorView,
  runningPlanProgress,
  THREAD_WINDOW_SIZE,
} from "../../src/ui/views/Orchestrator.js";
import { CopyList } from "../../src/ui/views/OrchestratorCopies.js";
import {
  NoteTurnView,
  OrchestratorLookupsContext,
  TurnChips,
  type OrchestratorLookups,
} from "../../src/ui/views/orchestrator/OrchestratorChips.js";
import {
  EditableStepRow,
  isCautionStep,
  PendingStepSummary,
  StepPreviewLines,
  WaitingConfirm,
} from "../../src/ui/views/orchestrator/OrchestratorConfirm.js";
import {
  buildMentionEntry,
  hasComposerTrigger,
  rankMentionSuggestions,
  resolveRemoteOpenCommand,
} from "../../src/ui/views/orchestrator/VibyComposer.js";
import { useVoiceLevel, useVoiceState } from "../../src/ui/voice.js";

const mockState: {
  view?: View;
  settings?: Settings;
  engines: Engine[];
  workspaces: Workspace[];
  live: LiveSession[];
  voiceStatus?: { ready: boolean };
} = {
  view: undefined,
  settings: defaultSettings(),
  engines: [{ id: "claude", label: "Claude Code", bin: "claude", args: [], available: true, path: "/usr/bin/claude" }],
  workspaces: [{ id: "ws1", name: "VibeForge", path: "/tmp/vf", dockUrl: "" }],
  live: [],
  voiceStatus: { ready: true },
};

function makeLiveSession(overrides: Partial<LiveSession> = {}): LiveSession {
  return {
    ptyId: "pty-1",
    runId: "r-1",
    kind: "run",
    title: "Claude Code · VibeForge",
    cwd: "/tmp/vf",
    pid: 1234,
    startedAt: "2026-12-15T00:00:00.000Z",
    origin: null,
    agentId: null,
    chatId: null,
    taskId: null,
    workspaceId: "ws1",
    program: "Claude Code",
    programEngineId: "claude",
    working: true,
    orchestrated: true,
    ...overrides,
  };
}

vi.mock("../../src/ui/api.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/ui/api.js")>();
  return {
    ...orig,
    useOrchestrator: () => ({ data: mockState.view, loaded: true, loading: false, error: null, reload: async () => undefined }),
    useSettings: () => ({ data: mockState.settings, loaded: true, loading: false, error: null, reload: async () => undefined }),
    useEngines: () => ({ data: mockState.engines, loaded: true, loading: false, error: null, reload: async () => undefined }),
    useWorkspaces: () => ({ data: { workspaces: mockState.workspaces, activeId: null }, loaded: true, loading: false, error: null, reload: async () => undefined }),
    useLive: () => ({ data: mockState.live, loaded: true, loading: false, error: null, reload: async () => undefined }),
    useAgents: () => ({ data: [], loaded: true, loading: false, error: null, reload: async () => undefined }),
    useSkills: () => ({ data: [], loaded: true, loading: false, error: null, reload: async () => undefined }),
    useRoutines: () => ({ data: [], loaded: true, loading: false, error: null, reload: async () => undefined }),
    useTasks: () => ({ data: [], loaded: true, loading: false, error: null, reload: async () => undefined }),
    useChats: () => ({ data: [], loaded: true, loading: false, error: null, reload: async () => undefined }),
    useRemoteMachines: () => ({ data: [], loaded: true, loading: false, error: null, reload: async () => undefined }),
    useAppInfo: () => ({ data: { home: "/home/test", version: "3.31.1" }, loaded: true, loading: false, error: null, reload: async () => undefined }),
  };
});

function wrap(node: ReactNode) {
  return (
    <NavProvider>
      <ToastProvider>
        <ConfirmProvider>{node}</ConfirmProvider>
      </ToastProvider>
    </NavProvider>
  );
}

const enT: Translator = Object.assign(
  (key: Key, values?: Record<string, string | number>) => translate("en", key, values),
  {
    language: "en" as const,
    count: (base: Parameters<typeof translateCount>[1], n: number, values?: Record<string, string | number>) => translateCount("en", base, n, values),
  },
);

function makeStep(overrides: Partial<OrchestratorStep>): OrchestratorStep {
  return {
    id: "step-1",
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
    ...overrides,
  };
}

function makeTurn(overrides: Partial<OrchestratorTurn>): OrchestratorTurn {
  return {
    id: "turn-1",
    at: "2026-12-15T00:00:00.000Z",
    from: "vibeforge",
    text: "Done.",
    ...overrides,
  };
}

describe("P0-5: Viby thread memoization, O(1) chip lookups, windowing & smooth SpokenText", () => {
  it("preserves strictly monotonic SpokenText progress across multi-chunk speechStartedAt updates", () => {
    const textLength = 200; // estimatedTotalMs = 11000
    // Chunk 0 begins at t=1000 with short chunk duration 1800ms
    const p1 = computeSpokenProgress({
      now: 2500,
      arrivedAt: 900,
      turnStartedAt: 0,
      speechStartedAt: 1000,
      speechDurationMs: 1800,
      textLength,
      prevRatio: 0.06,
    });
    expect(p1.nextTurnStartedAt).toBe(1000);
    // Does not race to 100% during chunk 0 of a 200-char reply
    expect(p1.ratio).toBeGreaterThan(0.1);
    expect(p1.ratio).toBeLessThan(0.3);

    // Chunk 1 updates speechStartedAt forward to 2800 (simulated mid-turn jump)
    const p2 = computeSpokenProgress({
      now: 3200,
      arrivedAt: 900,
      turnStartedAt: p1.nextTurnStartedAt,
      speechStartedAt: 2800,
      speechDurationMs: 3600,
      textLength,
      prevRatio: p1.ratio,
    });
    expect(p2.nextTurnStartedAt).toBe(1000);
    expect(p2.ratio).toBeGreaterThanOrEqual(p1.ratio);
    expect(p2.ratio).toBeLessThan(0.5);

    // Even if a slower Piper duration arrives later, ratio never drops backward
    const p3 = computeSpokenProgress({
      now: 3300,
      arrivedAt: 900,
      turnStartedAt: p2.nextTurnStartedAt,
      speechStartedAt: 1000,
      speechDurationMs: 25_000,
      textLength,
      prevRatio: p2.ratio,
    });
    expect(p3.ratio).toBeGreaterThanOrEqual(p2.ratio);
  });

  it("renders TurnChips and NoteTurnView from pre-indexed O(1) lookup maps and wraps them in React.memo", () => {
    expect((TurnChips as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
    expect((NoteTurnView as unknown as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for("react.memo"));

    const copy: MaestroCopy = {
      id: "cp-1",
      turnId: "t-1",
      stepId: "s-1",
      engineId: "claude",
      prompt: "fix tests",
      name: "fix-tests",
      workspaceId: "ws1",
      openedWorkspaceId: "ws-copy-1",
      at: "2026-12-15T00:00:00.000Z",
      path: "/tmp/wt",
      branch: "vibeforge/fix-tests",
      base: "HEAD",
      repo: "/tmp/vf",
    };
    const lookups: OrchestratorLookups = {
      enginesById: new Map([["claude", { id: "claude", label: "Claude Code", bin: "claude", args: [], available: true, path: "/usr/bin/claude" }]]),
      workspacesById: new Map([["ws1", { id: "ws1", name: "VibeForge", path: "/tmp/vf", dockUrl: "" }]]),
      liveByPtyId: new Map([["pty-1", makeLiveSession()]]),
      copiesById: new Map([["cp-1", copy]]),
      copiesByStepId: new Map([["s-1", copy]]),
    };

    const turn = makeTurn({
      plan: "done",
      steps: [makeStep({ id: "s-1", kind: "start", engineId: "claude", workspaceId: "ws1", branch: "vibeforge/fix-tests", state: "done", ptyId: "pty-1", openedWorkspaceId: "ws-copy-1", copyId: "cp-1" })],
    });
    const chipsHtml = renderToStaticMarkup(
      wrap(
        <OrchestratorLookupsContext.Provider value={lookups}>
          <TurnChips turn={turn} />
        </OrchestratorLookupsContext.Provider>,
      ),
    );
    expect(chipsHtml).toContain("Claude Code · fix-tests");
    expect(chipsHtml).toContain("Review changes");

    const noteHtml = renderToStaticMarkup(
      wrap(
        <OrchestratorLookupsContext.Provider value={lookups}>
          <NoteTurnView
            note={{
              kind: "finished",
              ptyId: "pty-1",
              runId: "r-1",
              engine: "Claude Code",
              workspace: "VibeForge",
              workspaceId: "ws1",
              copyId: "cp-1",
              changes: "2 files changed",
              background: 2,
            }}
          />
        </OrchestratorLookupsContext.Provider>,
      ),
    );
    expect(noteHtml).toContain("Open in Code");
    expect(noteHtml.split(/<[^>]+>/).join("")).toContain("Claude Code in VibeForge finished its turn. · 2 commands still run · 2 files changed");
    expect(noteHtml).toContain("Review changes");
  });

  it("windows long threads to latest 40 turns with a compact Show earlier control", () => {
    const turns: OrchestratorTurn[] = Array.from({ length: THREAD_WINDOW_SIZE + 12 }, (_, idx) =>
      makeTurn({ id: `turn-${idx}`, from: idx % 2 === 0 ? "you" : "vibeforge", text: `message-marker-${idx}` }),
    );
    mockState.view = {
      engineId: "claude",
      engineReady: true,
      mode: "go",
      thinking: false,
      turns,
      copies: [],
    };
    const html = renderToStaticMarkup(wrap(<OrchestratorView />));
    expect(html).toContain("Show earlier (12)");
    expect(html).not.toContain("message-marker-0");
    expect(html).not.toContain("message-marker-11");
    expect(html).toContain("message-marker-12");
    expect(html).toContain(`message-marker-${THREAD_WINDOW_SIZE + 11}`);
  });
});

describe("P0-6: Confirm card safety & clarity for Computer Use and risky steps", () => {
  it("renders full desktop text without 35-char truncation, surface badges, and structured previews for computer/shell/key/tell/web", () => {
    const longText = "This exact 85-character desktop input string must never be truncated before clicking Go!";
    const typeStep = makeStep({
      kind: "computer",
      action: "type",
      target: "id:14",
      prompt: longText,
      options: "surface=browser; submit=true",
    });
    const typeHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={typeStep} />));
    expect(typeHtml).toContain("Browser");
    expect(typeHtml).toContain("[#14]");
    expect(typeHtml).toContain(longText);
    expect(typeHtml).toContain("submit=true");
    expect(typeHtml).toContain("chip warn");

    const keyStep = makeStep({
      kind: "computer",
      action: "key",
      prompt: "Ctrl+Shift+V",
      options: "surface=desktop",
    });
    const keyHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={keyStep} />));
    expect(keyHtml).toContain("Desktop");
    expect(keyHtml).toContain("Ctrl+Shift+V");

    const shellStep = makeStep({
      kind: "shell",
      asked: "VibeForge",
      prompt: "rm -rf dist && npm run build",
    });
    const shellHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={shellStep} />));
    expect(shellHtml).toContain("rm -rf dist &amp;&amp; npm run build");
    expect(shellHtml).toContain("chip warn");

    const cliKeyStep = makeStep({ kind: "key", asked: "Claude Code", prompt: "ctrl+c" });
    const cliKeyHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={cliKeyStep} />));
    expect(cliKeyHtml).toContain("ctrl+c");
    expect(cliKeyHtml).toContain("chip warn");

    const cliYesStep = makeStep({ kind: "key", asked: "Claude Code", prompt: "y" });
    const cliYesHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={cliYesStep} />));
    expect(cliYesHtml).toContain("y (Yes)");

    const tellStep = makeStep({ kind: "tell", asked: "Claude Code", prompt: "Please refactor the authentication middleware carefully." });
    const tellHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={tellStep} />));
    expect(tellHtml).toContain("Please refactor the authentication middleware carefully.");

    const webStep = makeStep({ kind: "web", action: "fetch", target: "https://example.com/security/guide", prompt: "" });
    const webHtml = renderToStaticMarkup(wrap(<PendingStepSummary step={webStep} />));
    expect(webHtml).toContain("https://example.com/security/guide");
    expect(webHtml).toContain("chip warn");

    const coordsStep = makeStep({ kind: "computer", action: "click", target: "640, 420", options: "surface=app" });
    const coordsHtml = renderToStaticMarkup(wrap(<StepPreviewLines step={coordsStep} />));
    expect(coordsHtml).toContain("(640, 420)");
  });

  it("supports editing computer type/key/focus-window steps in EditableStepRow with PromptBox", () => {
    const longText = "Inspectable and editable full desktop payload before approval";
    const typeRow = renderToStaticMarkup(
      wrap(
        <EditableStepRow
          turnId="t1"
          step={makeStep({
            kind: "computer",
            action: "type",
            target: "label:Search#2",
            prompt: longText,
            options: "surface=desktop; clear=true; submit=true",
          })}
          plan={[]}
          issue={null}
        />,
      ),
    );
    expect(typeRow).toContain("Computer");
    expect(typeRow).toContain("Desktop");
    expect(typeRow).toContain("orch-prompt");
    expect(typeRow).toContain(longText);
    expect(typeRow).toContain("“Search” (#2)");
    expect(typeRow).toContain("clear=true, submit=true");
    expect(typeRow).not.toContain("<strong>computer</strong>");

    const keyRow = renderToStaticMarkup(
      wrap(<EditableStepRow turnId="t1" step={makeStep({ kind: "computer", action: "key", prompt: "Alt+Tab" })} plan={[]} issue={null} />),
    );
    expect(keyRow).toContain("orch-prompt");
    expect(keyRow).toContain("Alt+Tab");

    const focusRow = renderToStaticMarkup(
      wrap(<EditableStepRow turnId="t1" step={makeStep({ kind: "computer", action: "focus-window", target: "Firefox" })} plan={[]} issue={null} />),
    );
    expect(focusRow).toContain("orch-prompt");
    expect(focusRow).toContain("Firefox");
  });

  it("marks destructive/external/fromReading plans with caution styling and visual indicator", () => {
    expect(isCautionStep(makeStep({ kind: "discard", target: "cp-1" }))).toBe(true);
    expect(isCautionStep(makeStep({ kind: "stop", target: "pty-1" }))).toBe(true);
    expect(isCautionStep(makeStep({ kind: "computer", action: "screenshot" }))).toBe(false);
    expect(isCautionStep(makeStep({ kind: "computer", action: "type", prompt: "hi" }))).toBe(true);

    const fromReadingTurn = makeTurn({
      plan: "waiting",
      fromReading: true,
      steps: [makeStep({ kind: "computer", action: "click", target: "id:2" })],
    });
    const html = renderToStaticMarkup(wrap(<WaitingConfirm turn={fromReadingTurn} callOn={false} />));
    expect(html).toContain("orch-warn");
    expect(html).toContain("what I read on a screen or in a file");
  });
});

describe("P1-13: VibyComposer mentions, /open remote fix & trigger gating", () => {
  it("recognizes /open remote and routes immediate suggestions through the same remote-open handler", () => {
    expect(resolveRemoteOpenCommand("/open remote")).toBe(true);
    expect(resolveRemoteOpenCommand("/show remote view")).toBe(true);
    expect(resolveRemoteOpenCommand("/open tasks")).toBe(false);

    const src = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/views/orchestrator/VibyComposer.tsx"), "utf8");
    expect(src).toContain("void dispatchSend(item.insert)");
    expect(src).not.toContain("void onSend(item.insert)");
  });

  it("includes skills/routines/copies in @ mentions and ranks exact > prefix > word > substring > subsequence before slicing", () => {
    const entries = [
      ...Array.from({ length: 10 }, (_, i) => buildMentionEntry(`ws:${i}`, `project-alpha-cli-${i}`, "Workspace")),
      buildMentionEntry("eng:claude", "Claude Code", "CLI"),
      buildMentionEntry("sk:1", "Code Review", "Skill"),
      buildMentionEntry("rt:1", "Nightly Cleanup", "Routine"),
      buildMentionEntry("cp:1", "fix-login", "Copy"),
      buildMentionEntry("ws:vf", "VibeForge", "Workspace"),
    ];

    // Exact prefix beats 10 earlier workspaces with substring match
    const claudeHits = rankMentionSuggestions(entries, "cl", 0, 7);
    expect(claudeHits[0]?.label).toBe("@Claude Code");
    expect(claudeHits.some((item) => item.detail === "Routine" && item.label === "@Nightly Cleanup")).toBe(true);

    // Multi-word space query matches @Claude Code
    const multiWord = rankMentionSuggestions(entries, "Claude Co", 0, 7);
    expect(multiWord).toHaveLength(1);
    expect(multiWord[0]?.label).toBe("@Claude Code");

    // Unrelated multi-word prose closes the menu
    expect(rankMentionSuggestions(entries, "Claude fix", 0, 7)).toEqual([]);

    // Skills and copies are discoverable
    expect(rankMentionSuggestions(entries, "review", 0, 7)[0]).toMatchObject({ label: "@Code Review", detail: "Skill" });
    expect(rankMentionSuggestions(entries, "fix-l", 0, 7)[0]).toMatchObject({ label: "@fix-login", detail: "Copy" });

    // Subsequence still matches initials like @vbf -> @VibeForge
    expect(rankMentionSuggestions(entries, "vbf", 0, 7)[0]?.label).toBe("@VibeForge");
  });

  it("gates composer trigger updates so plain typing skips unnecessary VibyComposer state updates", () => {
    expect(hasComposerTrigger("hello world", 11)).toBe(false);
    expect(hasComposerTrigger("@Claude Code fix the login bug", 30)).toBe(false);
    expect(hasComposerTrigger("/open rem", 9)).toBe(true);
    expect(hasComposerTrigger("/go", 3)).toBe(true);
    expect(hasComposerTrigger("ask @cl", 7)).toBe(true);
    expect(hasComposerTrigger("ask @Claude Co", 14)).toBe(true);
  });
});

describe("P1-14 & P1-15: Live progress, CallBar activity, isolated voice levels & zero layout polling", () => {
  it("computes k/n progress for running multi-step plans and formats live activity text", () => {
    expect(runningPlanProgress(undefined)).toBeNull();
    expect(runningPlanProgress([makeStep({ state: "running" })])).toBeNull();
    expect(
      runningPlanProgress([
        makeStep({ id: "1", state: "done" }),
        makeStep({ id: "2", state: "running" }),
        makeStep({ id: "3", state: "planned" }),
      ]),
    ).toEqual({ current: 2, total: 3 });

    expect(workingLineText({ kind: "verify", label: "npm test" }, enT)).toContain("npm test");
    expect(workingLineText({ kind: "computer", label: "desktop" }, enT)).toContain("desktop");
    expect(workingLineText(null, enT)).toBe("Thinking…");
  });

  it("isolates useVoiceLevel from useVoiceState and removes unguarded useLayoutEffect / setInterval polling", () => {
    expect(typeof useVoiceLevel).toBe("function");
    expect(typeof useVoiceState).toBe("function");

    const voiceSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/voice.tsx"), "utf8");
    expect(voiceSrc).toContain("export function useVoiceLevel()");
    expect(voiceSrc).toContain("new ResizeObserver(measure)");
    expect(voiceSrc).toMatch(/useBarLayer\(ref, Boolean\(ready && place\), place \? /);
    expect(voiceSrc).not.toContain("setInterval(measure, 500)");
    expect(voiceSrc).not.toMatch(/useLayoutEffect\([\s\S]*?\n\s*\}\);/);
  });
});

describe("P2-17 & P2-18: Copy review ergonomics & VibyWebCard safety", () => {
  it("shows a live running dot on CopyRow when its openedWorkspaceId has an active CLI", () => {
    const copy: MaestroCopy = {
      id: "cp-live",
      turnId: "t-1",
      stepId: "s-1",
      engineId: "claude",
      prompt: "build feature",
      name: "feat-x",
      workspaceId: "ws1",
      openedWorkspaceId: "ws-copy-live",
      at: "2026-12-15T00:00:00.000Z",
      path: "/tmp/wt-live",
      branch: "vibeforge/feat-x",
      base: "HEAD",
      repo: "/tmp/vf",
    };
    mockState.live = [
      makeLiveSession({
        ptyId: "pty-copy",
        title: "Claude Code · feat-x",
        workspaceId: "ws-copy-live",
        cwd: "/tmp/wt-live",
        runId: "run-1",
      }),
    ];
    const html = renderToStaticMarkup(wrap(<CopyList copies={[copy]} workspaces={mockState.workspaces} />));
    expect(html).toContain("viby-dot working");
    expect(html).toContain("feat-x");
    mockState.live = [];
  });

  it("includes Open in Code button and loading indicator in CopySheet and review-pill in OrchestratorBar", () => {
    const copiesSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/views/OrchestratorCopies.tsx"), "utf8");
    expect(copiesSrc).toContain("copy.openedWorkspaceId &&");
    expect(copiesSrc).toContain("loading && review === null");
    expect(copiesSrc).toContain("<Spinner />");

    const orchSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/views/Orchestrator.tsx"), "utf8");
    const barSection = orchSrc.slice(orchSrc.indexOf("export function OrchestratorBar"));
    expect(barSection).toContain("viby-chip review-pill");
    expect(orchSrc).not.toContain('call("voice.status")');
  });

  it("validates SearXNG URL schemes and offers quick provider switch buttons when planner cannot search", () => {
    expect(isValidSearxngUrl("")).toBe(true);
    expect(isValidSearxngUrl("http://localhost:8888")).toBe(true);
    expect(isValidSearxngUrl("https://search.local.lan/searx")).toBe(true);
    expect(isValidSearxngUrl("ftp://localhost:8888")).toBe(false);
    expect(isValidSearxngUrl("javascript:alert(1)")).toBe(false);
    expect(isValidSearxngUrl("localhost:8888")).toBe(false);

    const settings = defaultSettings();
    settings.orchestrator.engine = "agy";
    settings.orchestrator.web = { on: true, search: "planner", url: "", key: "", keys: { brave: "", tavily: "" } };
    mockState.settings = settings;
    mockState.engines = [{ id: "agy", label: "Antigravity CLI", bin: "agy", args: [], available: true, path: "/usr/bin/agy" }];

    const html = renderToStaticMarkup(wrap(<VibyWebCard />));
    expect(html).toContain("Brave Search API");
    expect(html).toContain("SearXNG (your own)");

    // Also verify VibyWebCard awaits save before clearing key and has an explicit Save button
    const webSrc = fs.readFileSync(path.resolve(import.meta.dirname, "../../src/ui/components/VibyWebCard.tsx"), "utf8");
    expect(webSrc).toContain("const saved = await setServiceKey(typed);");
    expect(webSrc).toContain("if (saved) setKey(\"\");");
    expect(webSrc).toContain("key.trim().length > 0 &&");

    // Ensure CallState type import stays verified against speech timing fields
    const sampleCall: CallState = {
      on: true,
      phase: "speaking",
      level: 0,
      heard: "",
      said: "Hello",
      waiting: false,
      spoken: true,
      error: null,
      talkOver: false,
      heardItself: false,
      muted: false,
      speechStartedAt: 1000,
      speechDurationMs: 2000,
    };
    expect(sampleCall.speechDurationMs).toBe(2000);
  });

  it("renders quick-switch Watch planner chips on failed watch steps and an editable cutoff field on Watch plan cards", () => {
    mockState.view = {
      engineId: "agy",
      engineReady: true,
      mode: "go",
      thinking: false,
      turns: [],
      watchStatus: {
        configuredEngine: "",
        engineId: "agy",
        engineLabel: "Antigravity CLI",
        ready: false,
        reason: "Antigravity CLI can't run sealed watch turns because it lacks switches to disable tools, hooks, and user config.",
        codexHasAgentsMd: false,
        eligible: [{ id: "claude", label: "Claude Code" }],
      },
    };
    const failedWatchTurn: OrchestratorTurn = {
      id: "turn-wfail",
      at: "2026-12-25T16:00:00.000Z",
      from: "vibeforge",
      text: "Done: saved to Viby memory. Failed: starting Watch — Viby can't keep watch with that CLI.",
      plan: "done",
      steps: [
        {
          id: "sw1",
          kind: "watch",
          action: "start",
          engineId: "",
          workspaceId: "",
          branch: "",
          prompt: "Wrap up sprint",
          target: "",
          asked: "Claude Code · VibeForge",
          state: "failed",
          error: "Viby can't keep watch with that CLI. Antigravity CLI can't run sealed watch turns.",
          ptyId: null,
          openedWorkspaceId: null,
        },
      ],
    };
    const chipHtml = renderToStaticMarkup(wrap(<TurnChips turn={failedWatchTurn} />));
    expect(chipHtml).toContain("Use Claude Code for Watch");
    expect(chipHtml).toContain("Settings");

    const watchStep: OrchestratorStep = {
      id: "sw-edit",
      kind: "watch",
      action: "start",
      engineId: "",
      workspaceId: "",
      branch: "",
      prompt: "Wrap up sprint",
      schedule: "sometime later",
      target: "",
      asked: "Claude Code · VibeForge",
      agents: ["pty-1"],
      state: "planned",
      error: null,
      ptyId: null,
      openedWorkspaceId: null,
    };
    const rowHtml = renderToStaticMarkup(
      wrap(
        <EditableStepRow
          turnId="turn-edit"
          step={watchStep}
          plan={[watchStep]}
          context={{
            now: new Date(2026, 11, 25, 16, 0).getTime(),
            workspaces: [{ id: "ws1", name: "VibeForge", folder: "/tmp/vf", git: true }],
            engines: [{ id: "claude", label: "Claude Code", available: true }],
            running: [{ id: "pty-1", engine: "Claude Code", workspace: "VibeForge", folder: "/tmp/vf", working: true, orchestrated: true }],
          }}
          issue="schedule"
        />,
      ),
    );
    expect(rowHtml).toContain('value="sometime later"');
    expect(rowHtml).toContain("Couldn’t read that time.");
  });
});
