import { describe, expect, it } from "vitest";
import {
  classifyWaitingNoise,
  DEFAULT_PROACTIVE_VOICE,
  evaluateMilestoneEvidence,
  formatProactiveSpeech,
  isInQuietHours,
  normalizeProactiveVoiceSettings,
  parseNaturalWatchConditions,
  promptFingerprint,
  sanitizeForSpeech,
  watchMatchesEvent,
  type ProactiveTriggerEvent,
  type VibyWatch,
} from "../../src/shared/proactive-voice.js";
import { isApprovalPrompt } from "../../src/shared/orchestrator-intel.js";

function sampleEvent(overrides: Partial<ProactiveTriggerEvent> = {}): ProactiveTriggerEvent {
  return {
    id: "ev-1",
    issueKey: "approval:pty:1:abc",
    kind: "approval",
    workspaceId: "ws-base",
    workspaceName: "Base Reality",
    agentId: "agent-1",
    agentName: "Builder",
    title: "Approval requested",
    summary: "Allow editing package.json?",
    occurredAt: "2026-12-23T10:00:00.000Z",
    ...overrides,
  };
}

describe("proactive voice shared contracts", () => {
  it("defaults to off with microphone closed and safe bounds", () => {
    expect(DEFAULT_PROACTIVE_VOICE.mode).toBe("off");
    expect(DEFAULT_PROACTIVE_VOICE.autoListen).toBe(false);
    expect(DEFAULT_PROACTIVE_VOICE.events).toEqual(["approval", "decision", "blocker"]);
    expect(DEFAULT_PROACTIVE_VOICE.quietHours).toEqual({ enabled: false, start: "22:00", end: "08:00" });

    const normalized = normalizeProactiveVoiceSettings({
      mode: "invalid",
      autoListen: "yes",
      events: ["approval", "approval", "bogus"],
      customConditions: ["  playable build ready  ", "playable build ready", ""],
      quietHours: { enabled: true, start: "99:99", end: "07:30" },
      cooldownSeconds: 2,
      snoozeMinutes: 999,
    });
    expect(normalized.mode).toBe("off");
    expect(normalized.autoListen).toBe(false);
    expect(normalized.events).toEqual(["approval"]);
    expect(normalized.customConditions).toEqual(["playable build ready"]);
    expect(normalized.quietHours).toEqual({ enabled: true, start: "22:00", end: "07:30" });
    expect(normalized.cooldownSeconds).toBe(15);
    expect(normalized.snoozeMinutes).toBe(240);
  });

  it("handles quiet hours including overnight windows crossing midnight", () => {
    const at = (hours: number, minutes: number) => new Date(2026, 11, 23, hours, minutes, 0);
    expect(isInQuietHours({ enabled: false, start: "22:00", end: "08:00" }, at(23, 0))).toBe(false);
    expect(isInQuietHours({ enabled: true, start: "22:00", end: "22:00" }, at(22, 0))).toBe(false);
    // Same-day window
    expect(isInQuietHours({ enabled: true, start: "09:00", end: "17:00" }, at(12, 0))).toBe(true);
    expect(isInQuietHours({ enabled: true, start: "09:00", end: "17:00" }, at(17, 0))).toBe(false);
    // Overnight window crossing midnight
    const night = { enabled: true, start: "22:00", end: "08:00" };
    expect(isInQuietHours(night, at(21, 59))).toBe(false);
    expect(isInQuietHours(night, at(22, 0))).toBe(true);
    expect(isInQuietHours(night, at(23, 30))).toBe(true);
    expect(isInQuietHours(night, at(0, 0))).toBe(true);
    expect(isInQuietHours(night, at(7, 59))).toBe(true);
    expect(isInQuietHours(night, at(8, 0))).toBe(false);
  });

  it("parses natural-language watch conditions cleanly", () => {
    const parsed = parseNaturalWatchConditions(
      "Watch these agents and only call me if they need approval or the playable build is ready.",
    );
    expect(parsed.events).toEqual(["approval", "milestone"]);
    expect(parsed.conditions).toHaveLength(2);
    expect(parsed.conditions[0]).toMatchObject({ kind: "approval", label: "Approval needed" });
    expect(parsed.conditions[1]).toMatchObject({ kind: "milestone", requireVerification: true });
    expect(parsed.conditions[1].keywords).toEqual(expect.arrayContaining(["playable", "build", "ready"]));
    expect(parsed.includeSwarms).toBe(false);

    const swarmParsed = parseNaturalWatchConditions("Watch the swarm workers for blockers or review ready");
    expect(swarmParsed.includeSwarms).toBe(true);
    expect(swarmParsed.events).toEqual(expect.arrayContaining(["blocker", "review", "swarm"]));

    expect(parseNaturalWatchConditions("").events).toEqual(["approval", "decision", "blocker"]);
  });

  it("distinguishes genuine signals from waiting noise, background commands, retries, and stale messages", () => {
    expect(classifyWaitingNoise({ isStale: true, isCrewQuestion: true })).toBe("stale");
    expect(classifyWaitingNoise({ stopRequested: true, exitFailed: true })).toBe("stale");
    expect(classifyWaitingNoise({ isBackgroundCommand: true })).toBe("background");
    expect(classifyWaitingNoise({ isRetry: true })).toBe("retry");
    expect(classifyWaitingNoise({ text: "Running in the background: dev server listening on 5173" })).toBe("background");
    expect(classifyWaitingNoise({ text: "Rate limited (429), retrying attempt 2/5..." })).toBe("retry");
    expect(classifyWaitingNoise({ text: "How can I help you next?", working: false })).toBe("ordinary-wait");
    expect(classifyWaitingNoise({ working: true })).toBe("ordinary-wait");
    expect(classifyWaitingNoise({ text: "Allow once? [y/n]", hasLivePrompt: true })).toBe("signal");
    expect(classifyWaitingNoise({ isCrewQuestion: true })).toBe("signal");
    expect(classifyWaitingNoise({ isRoutineQuestion: true })).toBe("signal");
    expect(classifyWaitingNoise({ hasHeldTalk: true })).toBe("signal");
    expect(classifyWaitingNoise({ hasPendingTaskApproval: true })).toBe("signal");
    expect(classifyWaitingNoise({ exitFailed: true })).toBe("signal");

    // Incidental prose words in scrollback (e.g. "confirm", "permission", "approve", "let me know")
    // or Antigravity background tasks must never be classed as a live decision/approval signal
    // when no interactive prompt was detected on screen.
    const agyBackgroundScreen = [
      "● Cleaned captions and finished the upload pack. I'll confirm sync once the Shorts finish.",
      "Let me know when your OmaClip export is ready.",
      "────────────────────────────────────────────────────────────────────────",
      ">",
      "────────────────────────────────────────────────────────────────────────",
      "  ● [13:38:10] ffmpeg -i short1.mp4 ... running",
      "────────────────────────────────────────────────────────────────────────",
      "? for shortcuts                            Gemini Helium · low · 2 task(s) · /tasks",
    ].join("\n");
    expect(classifyWaitingNoise({ text: agyBackgroundScreen, working: false, hasLivePrompt: false })).toBe("background");
    expect(
      classifyWaitingNoise({
        text: "Updated permission docs and will confirm once the render finishes. Let me know when your OmaClip export is ready.",
        working: false,
        hasLivePrompt: false,
      }),
    ).toBe("ordinary-wait");
    expect(
      classifyWaitingNoise({
        text: "Checking permissions to confirm output before continuing",
        working: true,
        hasLivePrompt: true,
      }),
    ).toBe("ordinary-wait");

    // Multi-line screens without a detected waiting prompt must not trip isApprovalPrompt on prose mentioning "allow ".
    expect(
      isApprovalPrompt("This will allow faster Shorts renders.\nLet me know when your OmaClip export is ready.\n> "),
    ).toBe(false);
  });

  it("verifies milestone completion before announcing", () => {
    const cond = { id: "m1", kind: "milestone" as const, label: "playable build is ready", keywords: ["playable", "build", "ready"], requireVerification: true };
    expect(evaluateMilestoneEvidence(cond, { text: "playable build ready", working: true }).verified).toBe(false);
    expect(evaluateMilestoneEvidence(cond, { text: "playable build ready", retrying: true }).verified).toBe(false);
    expect(evaluateMilestoneEvidence(cond, { text: "playable build ready", exitCode: 1 }).verified).toBe(false);
    expect(evaluateMilestoneEvidence(cond, { text: "playable build failed with error", exitCode: 0, completed: true }).verified).toBe(false);
    expect(evaluateMilestoneEvidence(cond, { text: "playable build ready" }).verified).toBe(false);
    expect(evaluateMilestoneEvidence(cond, { text: "Playable build complete with 0 errors", exitCode: 0, verifyPassed: true }).verified).toBe(true);
    expect(evaluateMilestoneEvidence(cond, { text: "Playable build succeeded, 0 failures", completed: true }).verified).toBe(true);
  });

  it("matches watches by active flag, scope, mode, and verified milestone condition", () => {
    const baseWatch: VibyWatch = {
      id: "w1",
      name: "Base Reality",
      active: true,
      mode: "custom",
      scope: { workspaceIds: ["ws-base"], agentIds: ["agent-1"], includeSwarms: false },
      events: ["approval", "milestone", "swarm"],
      conditions: [{ id: "m1", kind: "milestone", label: "playable build", keywords: ["playable", "build"], requireVerification: true }],
      createdAt: "2026-12-23T09:00:00.000Z",
      updatedAt: "2026-12-23T09:00:00.000Z",
    };

    expect(watchMatchesEvent(baseWatch, sampleEvent())).toBe(true);
    expect(watchMatchesEvent({ ...baseWatch, active: false }, sampleEvent())).toBe(false);
    expect(watchMatchesEvent(baseWatch, sampleEvent({ workspaceId: "ws-other" }))).toBe(false);
    expect(watchMatchesEvent(baseWatch, sampleEvent({ agentId: "agent-other" }))).toBe(false);
    expect(watchMatchesEvent(baseWatch, sampleEvent({ kind: "swarm" }))).toBe(false);
    expect(watchMatchesEvent(baseWatch, sampleEvent({ kind: "milestone", title: "playable build", verified: false }))).toBe(false);
    expect(watchMatchesEvent(baseWatch, sampleEvent({ kind: "milestone", title: "playable build", verified: true }))).toBe(true);
  });

  it("sanitizes secrets and masks sensitive details in speech, avoiding 'team team'", () => {
    const leaked = "Run failed with token sk-ant-api03-1234567890abcdef123456 at /home/alice/secret/app.ts on 100.64.0.12 alice@example.com box.tail.ts.net";
    const spoken = sanitizeForSpeech(leaked, true);
    expect(spoken).not.toContain("sk-ant-api03");
    expect(spoken).not.toContain("/home/alice");
    expect(spoken).not.toContain("100.64.0.12");
    expect(spoken).not.toContain("alice@example.com");
    expect(spoken).not.toContain("box.tail.ts.net");
    expect(spoken).toContain("a sensitive value");

    expect(formatProactiveSpeech([sampleEvent()])).toBe(
      "Hey, the Base Reality team needs your approval before it can continue. Would you like to hear the details?",
    );
    expect(formatProactiveSpeech([sampleEvent({ workspaceName: "Core Team" })])).toContain("the Core Team needs your approval");
    expect(formatProactiveSpeech([sampleEvent()], { privacyMode: true })).toContain("one of your workspaces needs your approval");
    expect(formatProactiveSpeech([sampleEvent()], { includeFollowUpOffer: false })).not.toContain("Would you like to hear the details?");

    const grouped = formatProactiveSpeech([
      sampleEvent({ id: "1", workspaceId: "ws-a", workspaceName: "Base Reality" }),
      sampleEvent({ id: "2", workspaceId: "ws-b", workspaceName: "Core API" }),
    ]);
    expect(grouped).toContain("2 workspaces have 2 updates waiting for you");
  });

  it("computes deterministic prompt fingerprints", () => {
    expect(promptFingerprint("Allow  editing\nfoo.ts?")).toBe(promptFingerprint("allow editing foo.ts?"));
    expect(promptFingerprint("Allow editing foo.ts?")).not.toBe(promptFingerprint("Allow deleting bar.ts?"));
  });
});
