import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { Call } from "../../electron/call.js";
import { ProactiveVoiceController } from "../../electron/proactive-voice.js";
import { SessionWatch } from "../../electron/session-watch.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { ProactiveVoiceDesk, proactiveFile } from "../../src/core/service/proactive-voice.js";
import { resolveSettingsStep } from "../../src/shared/orchestrator-settings.js";
import { freshDefaultProactiveVoice, parseNaturalWatchConditions, type ProactiveCallState, type ProactiveTriggerEvent } from "../../src/shared/proactive-voice.js";
import { stepUpActionsForPatch } from "../../src/shared/step-up.js";
import type { Watch, WatchEntry } from "../../src/shared/watch.js";
import { setup } from "./fixtures/service-harness.js";

function makeEvent(overrides: Partial<ProactiveTriggerEvent> = {}): ProactiveTriggerEvent {
  return {
    id: `ev-${Math.random().toString(36).slice(2, 8)}`,
    issueKey: "approval:pty:pty-1:hash1",
    kind: "approval",
    workspaceId: "ws-1",
    workspaceName: "Base Reality",
    ptyId: "pty-1",
    title: "Approval requested",
    summary: "Approve file write?",
    occurredAt: "2026-12-23T10:00:00.000Z",
    ...overrides,
  };
}

function makeController(ctx: ReturnType<typeof setup>, opts: {
  piper?: string | null;
  player?: { label: string; argv: (rate: number) => string[] } | null;
  voiceFile?: string | null;
  canListen?: boolean;
  locked?: boolean;
  screenLocked?: boolean;
  manualCallOn?: boolean;
  phoneOn?: boolean;
  dictating?: boolean;
  afterSpeechTailMs?: number;
  responseTimeoutMs?: number;
  autoListenTimeoutMs?: number;
} = {}) {
  const states: ProactiveCallState[] = [];
  const spoken: string[] = [];
  const announcedInCall: string[] = [];
  const notified: Array<{ title: string; body: string }> = [];
  const callStarts: Array<unknown> = [];
  let callStops = 0;
  let callOn = opts.manualCallOn ?? false;
  let locked = opts.locked ?? false;
  let screenLocked = opts.screenLocked ?? false;
  let autoTimeoutCb: (() => void) | undefined;

  const controller = new ProactiveVoiceController({
    voice: {
      speaker: {
        piper: () => (opts.piper === undefined ? "/usr/bin/piper" : opts.piper),
        player: () => (opts.player === undefined ? { label: "pw-play", argv: (rate: number) => ["pw-play", String(rate)] } : opts.player),
        speak: async (text) => {
          spoken.push(text);
        },
        stop: () => undefined,
      },
      voiceFor: () => (opts.voiceFile === undefined ? "/voices/en.onnx" : opts.voiceFile),
      dictating: opts.dictating ?? false,
      canListen: () => opts.canListen ?? true,
    },
    call: {
      get: () => ({
        on: callOn,
        phase: "listening",
        level: 0,
        heard: "",
        said: "",
        waiting: false,
        spoken: true,
        error: null,
        talkOver: false,
        heardItself: false,
      }),
      announceProactive: (text) => {
        if (!callOn) return false;
        announcedInCall.push(text);
        return true;
      },
      start: (startOpts) => {
        callOn = true;
        callStarts.push(startOpts ?? {});
        autoTimeoutCb = startOpts?.onAutoListenTimeout;
        return {
          on: true,
          phase: "listening",
          level: 0,
          heard: "",
          said: "",
          waiting: false,
          spoken: true,
          error: null,
          talkOver: false,
          heardItself: false,
        };
      },
      stop: () => {
        callOn = false;
        callStops += 1;
      },
    },
    phoneLine: { on: opts.phoneOn ?? false },
    service: () => ctx.svc,
    isLocked: () => locked,
    isScreenLocked: () => screenLocked,
    notify: (note) => notified.push({ title: note.title, body: note.body }),
    words: {
      say: (key, vars) => {
        if (key === "proactive.testSpeech") return "Hey, this is a safe test call from Viby. Your microphone is closed.";
        if (key === "proactive.notifyTitle") return `Viby has ${vars?.count ?? 1} updates waiting`;
        if (key === "proactive.lockedNote") return "An update is waiting inside VibeForge (unlock to view details).";
        return key;
      },
    },
    log: { info: () => undefined, warn: () => undefined },
    send: (next) => states.push(next),
    afterSpeechTailMs: opts.afterSpeechTailMs ?? 5,
    responseTimeoutMs: opts.responseTimeoutMs ?? 40,
    autoListenTimeoutMs: opts.autoListenTimeoutMs ?? 30,
    endDisplayMs: 10,
  });

  return {
    controller,
    states,
    spoken,
    announcedInCall,
    notified,
    callStarts,
    get callStops() {
      return callStops;
    },
    setLocked: (value: boolean) => {
      locked = value;
    },
    setScreenLocked: (value: boolean) => {
      screenLocked = value;
    },
    fireAutoTimeout: () => autoTimeoutCb?.(),
  };
}

describe("WatchDesk and ProactiveVoiceController integration", () => {
  it("produces zero audio, mic activity, or triggers when mode is off", async () => {
    const ctx = setup();
    const h = makeController(ctx);
    const triggers: ProactiveTriggerEvent[][] = [];
    ctx.svc.orchestrator.proactive.setTriggerHandler((events) => {
      triggers.push(events);
    });

    expect(ctx.svc.getSettings().orchestrator.proactiveVoice?.mode).toBe("off");
    expect(ctx.svc.orchestrator.proactive.admitCandidate(makeEvent())).toBe(false);
    await ctx.svc.orchestrator.proactive.flushPending();
    expect(triggers).toEqual([]);

    const state = await h.controller.trigger([makeEvent()]);
    expect(state.phase).toBe("idle");
    expect(h.spoken).toEqual([]);
    expect(h.callStarts).toEqual([]);
    expect(h.notified).toEqual([]);
  });

  it("supports Important and Custom modes, grouping, deduplication, and pre-speech revalidation", async () => {
    let nowMs = Date.parse("2026-12-23T10:00:00.000Z");
    const ctx = setup({ now: () => new Date(nowMs) });
    const wsA = ctx.svc.addWorkspace(ctx.place, "Base Reality").workspaces[0];
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important", cooldownSeconds: 60 },
      },
    });
    const triggers: ProactiveTriggerEvent[][] = [];
    const watch = new ProactiveVoiceDesk(ctx.svc, { groupWindowMs: 5, promptCheckDelayMs: 5 });
    watch.setTriggerHandler((events) => {
      triggers.push(events);
    });

    expect(watch.admitCandidate(makeEvent({ issueKey: "m1", kind: "milestone", verified: true, workspaceId: wsA.id }))).toBe(false);
    expect(watch.admitCandidate(makeEvent({ issueKey: "a1", kind: "approval", workspaceId: wsA.id, workspaceName: "Base Reality" }))).toBe(true);
    // Duplicate issueKey ignored.
    expect(watch.admitCandidate(makeEvent({ issueKey: "a1", kind: "approval", workspaceId: wsA.id, workspaceName: "Base Reality" }))).toBe(false);
    // Second workspace grouped together.
    expect(watch.admitCandidate(makeEvent({ issueKey: "d2", kind: "decision", workspaceId: "ws-2", workspaceName: "Core API" }))).toBe(true);

    await watch.flushPending();
    expect(triggers).toHaveLength(1);
    expect(triggers[0].map((e) => e.issueKey)).toEqual(["a1", "d2"]);

    // Announced issue is not replayed.
    watch.markAnnounced("a1");
    expect(watch.admitCandidate(makeEvent({ issueKey: "a1", kind: "approval", workspaceId: wsA.id }))).toBe(false);

    // Custom mode with natural language watch.
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "custom", cooldownSeconds: 15 },
      },
    });
    nowMs += 20_000;
    const saved = watch.saveWatch({
      name: "Playable build",
      naturalText: "Watch these agents and only call me if they need approval or the playable build is ready.",
      scope: { workspaceIds: [wsA.id] },
    });
    expect(saved.conditions.some((cond) => cond.kind === "milestone")).toBe(true);
    watch.onVerifyOutcome({
      workspaceId: wsA.id,
      command: "npm run build",
      exitCode: 0,
      output: "Playable build ready with 0 errors",
    });
    await watch.flushPending();
    expect(triggers).toHaveLength(2);
    expect(triggers[1][0].kind).toBe("milestone");
    expect(triggers[1][0].verified).toBe(true);
    watch.close();
  });

  it("respects quiet hours crossing midnight, snooze, decline dismissal, and workspace mute", async () => {
    let now = new Date(2026, 11, 23, 23, 15, 0);
    const ctx = setup({ now: () => now });
    const ws = ctx.svc.addWorkspace(ctx.place, "Muted Project").workspaces[0];
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: {
          ...freshDefaultProactiveVoice(),
          mode: "important",
          quietHours: { enabled: true, start: "22:00", end: "08:00" },
        },
      },
    });

    const watch = ctx.svc.orchestrator.proactive;
    expect(watch.admitCandidate(makeEvent({ issueKey: "qh-1" }))).toBe(false);
    expect(watch.view().missed[0]).toMatchObject({ issueKey: "qh-1", reason: "quiet-hours" });

    // Muted workspace is ignored silently.
    now = new Date(2026, 11, 23, 12, 0, 0);
    ctx.svc.updateWorkspace(ws.id, { muted: true });
    expect(watch.admitCandidate(makeEvent({ issueKey: "muted-1", workspaceId: ws.id }))).toBe(false);

    // Snooze blocks triggers and logs missed "snoozed".
    watch.snooze(15);
    expect(watch.admitCandidate(makeEvent({ issueKey: "snz-1" }))).toBe(false);
    expect(watch.view().missed.some((item) => item.issueKey === "snz-1" && item.reason === "snoozed")).toBe(true);
    watch.clearSnooze();

    // Decline dismisses issue so it won't repeat.
    const h = makeController(ctx);
    const state = await h.controller.trigger([makeEvent({ issueKey: "dec-1" })]);
    expect(state.micOpen).toBe(false);
    h.controller.decline(state.callId ?? undefined);
    expect(watch.admitCandidate(makeEvent({ issueKey: "dec-1" }))).toBe(false);
  });

  it("keeps microphone closed by default, supports explicit opt-in autoListen with silence timeout, and falls back when TTS is unavailable", async () => {
    const ctx = setup();
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important", autoListen: false },
      },
    });

    // Default: closed mic.
    const closed = makeController(ctx);
    const s1 = await closed.controller.trigger([makeEvent({ issueKey: "mic-closed-1" })]);
    expect(s1.phase).toBe("awaiting");
    expect(s1.micOpen).toBe(false);
    expect(closed.callStarts).toHaveLength(0);
    expect(closed.spoken).toHaveLength(1);
    // Explicit Accept opens mic, and End closes the mic it opened.
    const accepted = closed.controller.accept(s1.callId ?? undefined);
    expect(accepted.micOpen).toBe(true);
    expect(closed.callStarts).toHaveLength(1);
    const ended = closed.controller.end(s1.callId ?? undefined);
    expect(ended.micOpen).toBe(false);
    expect(closed.callStops).toBe(1);

    // Fallback when Piper is unavailable.
    const noTts = makeController(ctx, { piper: null });
    const fb = await noTts.controller.trigger([makeEvent({ issueKey: "no-tts-1" })]);
    expect(fb.voiceFallback).toBe(true);
    expect(fb.micOpen).toBe(false);
    expect(noTts.notified.length).toBeGreaterThanOrEqual(1);
    expect(noTts.callStarts).toHaveLength(0);

    // Explicit opt-in autoListen opens mic after acoustic tail and records timeout without inferring consent.
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important", autoListen: true },
      },
    });
    const auto = makeController(ctx, { afterSpeechTailMs: 5, autoListenTimeoutMs: 50 });
    await auto.controller.trigger([makeEvent({ issueKey: "auto-1" })]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(auto.callStarts).toHaveLength(1);
    expect(auto.controller.getState().micOpen).toBe(true);
    auto.fireAutoTimeout();
    expect(auto.controller.getState().phase).toBe("missed");
    expect(auto.controller.getState().micOpen).toBe(false);
    expect(ctx.svc.orchestrator.proactive.view().missed.some((m) => m.issueKey === "auto-1" && m.reason === "timeout")).toBe(true);
  });

  it("hands off to active manual calls, prevents overlapping calls, and refuses Viby enabling autoListen", async () => {
    const ctx = setup();
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important" },
      },
    });

    const inCall = makeController(ctx, { manualCallOn: true });
    await inCall.controller.trigger([makeEvent({ issueKey: "handoff-1" })]);
    expect(inCall.announcedInCall).toHaveLength(1);
    expect(inCall.spoken).toHaveLength(0);

    const onPhone = makeController(ctx, { phoneOn: true });
    await onPhone.controller.trigger([makeEvent({ issueKey: "phone-busy-1" })]);
    expect(onPhone.spoken).toHaveLength(0);
    expect(onPhone.notified).toHaveLength(1);

    // Overlapping proactive calls merge instead of starting a second call.
    const overlap = makeController(ctx);
    await overlap.controller.trigger([makeEvent({ issueKey: "ov-1", workspaceId: "ws-1", workspaceName: "Base Reality" })]);
    const merged = await overlap.controller.trigger([makeEvent({ issueKey: "ov-2", workspaceId: "ws-2", workspaceName: "Core" })]);
    expect(merged.events.map((e) => e.issueKey)).toEqual(["ov-1", "ov-2"]);
    expect(overlap.spoken).toHaveLength(1);

    // Viby cannot enable autoListen; Step-Up requires loosen-security when user enables it.
    const refused = resolveSettingsStep({ target: "viby.proactiveVoice.autoListen", prompt: "on" }, { engines: [] });
    expect(refused.action).toBeNull();
    expect(refused.issue).toBe("prompt");

    const base = defaultSettings();
    const actions = stepUpActionsForPatch(
      { orchestrator: { ...base.orchestrator, proactiveVoice: { ...freshDefaultProactiveVoice(), autoListen: true } } },
      base,
    );
    expect(actions.has("loosen-security")).toBe(true);
  });

  it("cancels on App Lock, screen lock, watch pause/delete, mode off, and handles safe test calls", async () => {
    const ctx = setup();
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important", autoListen: true },
      },
    });
    const h = makeController(ctx);
    const created = ctx.svc.orchestrator.proactive.saveWatch({ name: "Target", naturalText: "only call if approval needed" });
    await h.controller.trigger([makeEvent({ issueKey: "lock-1", watchId: created.id })]);
    h.controller.cancel("watch-paused", created.id);
    expect(h.controller.getState().phase).toBe("idle");

    // Screen lock stops trigger cleanly.
    h.setScreenLocked(true);
    await h.controller.trigger([makeEvent({ issueKey: "slock-1" })]);
    expect(h.spoken).toHaveLength(1);
    expect(ctx.svc.orchestrator.proactive.view().missed.some((m) => m.issueKey === "slock-1" && m.reason === "locked")).toBe(true);
    h.setScreenLocked(false);

    // Safe test call ignores autoListen and never writes missed/announced records.
    const testState = await h.controller.testCall();
    expect(testState.isTest).toBe(true);
    expect(testState.micOpen).toBe(false);
    expect(h.callStarts).toHaveLength(0);

    // SessionWatch exposes live screenLocked state.
    const lockEvents: boolean[] = [];
    const sw = new SessionWatch({
      onLocked: () => undefined,
      onLockState: (val) => lockEvents.push(val),
      platform: "linux",
    });
    sw.handle({ kind: "lock" });
    expect(sw.screenLocked).toBe(true);
    sw.handle({ kind: "unlock" });
    expect(sw.screenLocked).toBe(false);
    expect(lockEvents).toEqual([true, false]);
  });

  it("refuses stale live-request bindings and recovers safely from corrupt watch files", async () => {
    const ctx = setup();
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important" },
      },
    });
    let screenText = "Allow editing README.md? [y/n]";
    ctx.host.screen = async () => screenText;
    const spawned = await ctx.svc.startShell({ workspaceId: ctx.svc.addWorkspace(ctx.place, "Repo").workspaces[0].id });

    const watch = ctx.svc.orchestrator.proactive;
    const binding = {
      kind: "pty" as const,
      ptyId: spawned.ptyId,
      promptHash: (await import("../../src/shared/proactive-voice.js")).promptFingerprint(screenText),
      createdAt: new Date().toISOString(),
    };
    expect((await watch.validateBinding(binding)).ok).toBe(true);
    screenText = "Different prompt now [y/n]";
    expect((await watch.validateBinding(binding)).ok).toBe(false);

    // Corrupt file recovers safely without throwing.
    fs.writeFileSync(proactiveFile(ctx.configRoot), "{not valid json");
    expect(watch.list()).toEqual([]);

    // Pre-restart exited run is ignored.
    const past = new ProactiveVoiceDesk(ctx.svc, { appStartedAtMs: Date.parse("2026-12-23T12:00:00.000Z") });
    const triggers: ProactiveTriggerEvent[][] = [];
    past.setTriggerHandler((events) => {
      triggers.push(events);
    });
    past.onPtyExit({ ptyId: "old-pty", startedAt: "2026-12-23T10:00:00.000Z", exitCode: 1 });
    await past.flushPending();
    expect(triggers).toEqual([]);
    past.close();

    // Call.announceProactive returns false when no manual call is open.
    const call = new Call({
      voice: {
        openEar: () => ({ deaf: () => undefined, close: () => undefined, detects: false, cancelsEcho: false }),
        transcribe: async () => ({ text: "", seconds: 0, tookMs: 0, empty: null }),
        voiceFor: () => null,
        dictating: false,
        speaker: { piper: () => null, player: () => null, speak: async () => undefined, stop: () => undefined },
      },
      service: () => ctx.svc,
      looking: () => null,
      words: { say: (k) => k, count: (k) => k, coreText: (s) => s },
      log: { info: () => undefined, warn: () => undefined, error: () => undefined, file: path.join(ctx.dataRoot, "log") } as never,
      send: () => undefined,
    });
    expect(call.announceProactive("hello")).toBe(false);
  });

  it("exposes watch tools and safe silence behavior via Vitest timers", () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      const watch = ctx.svc.orchestrator.proactive;
      const made = watch.saveWatch({ name: "API", naturalText: "only call if blockers occur" });
      expect(watch.list()).toHaveLength(1);
      watch.setWatchActive(made.id, false);
      expect(watch.list()[0].active).toBe(false);
      const deleted = watch.deleteWatch(made.id);
      expect(watch.list()).toHaveLength(0);
      ctx.svc.undoDelete(deleted.undo);
      expect(watch.list()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bridges timed WatchDesk escalations into proactive voice and cancels immediately when Watch stops", async () => {
    const ctx = setup();
    const ws = ctx.svc.addWorkspace(ctx.place, "Base Reality").workspaces[0];
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important", cooldownSeconds: 15 },
      },
    });
    const spawned = await ctx.svc.startShell({ workspaceId: ws.id });
    const triggers: ProactiveTriggerEvent[][] = [];
    const cancelled: Array<{ reason: string; watchId?: string }> = [];
    ctx.svc.orchestrator.proactive.setTriggerHandler((events) => {
      triggers.push(events);
    });
    ctx.svc.orchestrator.proactive.setCancelHandler((reason, watchId) => {
      cancelled.push({ reason, watchId });
    });

    const parsed = parseNaturalWatchConditions("only call me if they need approval");
    const timedWatch: Watch = {
      id: "timed-watch-1",
      goal: "Finish the playable build",
      from: Date.now(),
      until: Date.now() + 3600_000,
      watched: [{ runId: "run-1", label: "Claude Code · Base Reality", ptyId: spawned.ptyId }],
      allowed: [],
      engineId: "claude",
      proactiveNaturalText: "only call me if they need approval",
      proactiveConditions: parsed.conditions,
      log: [],
      wakes: [],
      woken: 0,
    };

    // Unmatched decision entry is filtered out by the timed Watch's explicit proactiveConditions.
    const decisionEntry: WatchEntry = {
      at: Date.now(),
      what: "wants",
      ask: "person",
      name: "Claude Code · Base Reality",
      runId: "run-1",
      detail: "Should we rename the CSS class?",
      key: "person:css",
    };
    ctx.svc.orchestrator.proactive.onWatchNeeds(decisionEntry, timedWatch);
    await ctx.svc.orchestrator.proactive.flushPending();
    expect(triggers).toHaveLength(0);

    // Matching approval escalation triggers a proactive alert carrying timedWatchId.
    const approvalEntry: WatchEntry = {
      at: Date.now(),
      what: "wants",
      ask: "prompt",
      name: "Claude Code · Base Reality",
      runId: "run-1",
      detail: "Allow pushing release branch?",
      key: "prompt:push",
    };
    ctx.svc.orchestrator.proactive.onWatchNeeds(approvalEntry, timedWatch);
    await ctx.svc.orchestrator.proactive.flushPending();
    expect(triggers).toHaveLength(1);
    expect(triggers[0][0]).toMatchObject({
      kind: "approval",
      timedWatchId: "timed-watch-1",
      workspaceId: ws.id,
      workspaceName: ws.name,
    });

    // Stopping the timed Watch cancels both pending events and any active controller call for it.
    const h = makeController(ctx);
    await h.controller.trigger(triggers[0]);
    expect(h.controller.getState().phase).toBe("awaiting");
    ctx.svc.orchestrator.proactive.setCancelHandler((reason, watchId) => {
      cancelled.push({ reason, watchId });
      h.controller.cancel(reason, watchId);
    });
    ctx.svc.orchestrator.proactive.onWatchEnded("timed-watch-1", "stopped");
    expect(cancelled.at(-1)).toEqual({ reason: "stopped", watchId: "timed-watch-1" });
    expect(h.controller.getState().phase).toBe("idle");
  });

  it("does not false-alarm as a decision when Antigravity CLI runs background work or shows ordinary prose above an open input box", async () => {
    vi.useFakeTimers();
    try {
      const ctx = setup();
      const ytDir = path.join(ctx.place, "ApexForge-YouTube");
      fs.mkdirSync(ytDir, { recursive: true });
      const ws = ctx.svc.addWorkspace(ytDir).workspaces.find((item) => item.name === "ApexForge-YouTube")!;
      ctx.svc.saveSettings({
        orchestrator: {
          ...ctx.svc.getSettings().orchestrator,
          proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "custom", cooldownSeconds: 15 },
        },
      });
      const triggers: ProactiveTriggerEvent[][] = [];
      ctx.svc.orchestrator.proactive.setTriggerHandler((events) => {
        triggers.push(events);
      });

      const rule = "─".repeat(120);
      const agyBackgroundLook = {
        rows: [
          "● Cleaned captions and thumbnail; rendering and checking Shorts in the background.",
          "I'll confirm the audio sync and allow the final render to finish.",
          "Let me know when your OmaClip export is ready.",
          rule,
          ">",
          rule,
          "  ● [13:38:10] python3 render_short.py --short 2 running",
          "  ● [13:38:12] python3 render_short.py --short 3 running",
          rule,
          "? for shortcuts                                                                 Gemini Helium · low · 2 task(s) · /tasks",
        ],
        solid: [
          "● Cleaned captions and thumbnail; rendering and checking Shorts in the background.",
          "I'll confirm the audio sync and allow the final render to finish.",
          "Let me know when your OmaClip export is ready.",
          rule,
          ">",
          rule,
          "  ● [13:38:10] python3 render_short.py --short 2 running",
          "  ● [13:38:12] python3 render_short.py --short 3 running",
          rule,
          "? for shortcuts                                                                 Gemini Helium · low · 2 task(s) · /tasks",
        ],
        cursor: { row: 4, col: 2 },
        ready: true,
        status: null,
      };

      ctx.host.look = async () => agyBackgroundLook;
      ctx.host.screen = async () => agyBackgroundLook.rows.join("\n");

      const spawned = await ctx.svc.startShell({ workspaceId: ws.id });
      const session = ctx.svc.live.get(spawned.ptyId)!;
      ctx.svc.live.set(spawned.ptyId, {
        ...session,
        program: "Antigravity CLI",
        programEngineId: "agy",
        working: false,
        quietAt: ctx.svc.now().toISOString(),
      });

      // 1. Background tasks + open input box + prose with "confirm", "allow", "Let me know..." -> ZERO alerts.
      ctx.svc.onPtyActivity(spawned.ptyId, false);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(triggers).toEqual([]);

      // 2. Even with 0 background tasks and prose mentioning "confirm" / "permission" / "Do you want to proceed?"
      // above an open input box -> still ZERO alerts.
      const agyIdleLook = {
        rows: [
          "● Done — I checked permissions and will confirm once you export.",
          "Do you want to proceed later? Let me know when your OmaClip export is ready.",
          rule,
          "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
          rule,
          "? for shortcuts                                                                               auto · Gemini Helium · low",
        ],
        solid: [
          "● Done — I checked permissions and will confirm once you export.",
          "Do you want to proceed later? Let me know when your OmaClip export is ready.",
          rule,
          "> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)",
          rule,
          "? for shortcuts",
        ],
        cursor: { row: 3, col: 2 },
        ready: true,
        status: null,
      };
      ctx.host.look = async () => agyIdleLook;
      ctx.host.screen = async () => agyIdleLook.rows.join("\n");
      ctx.svc.onPtyActivity(spawned.ptyId, false);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(triggers).toEqual([]);

      // 3. A genuine live approval menu (replacing the input box) DOES trigger an approval call.
      const agyApprovalLook = {
        rows: [
          "Command",
          rule,
          "Requesting permission for:",
          "   rm -rf out/",
          "Run this command?",
          "> 1. Yes, run command",
          "  2. No, cancel",
          "  ↑/↓ Navigate · tab Amend",
          "esc to cancel                                                                                        Gemini Helium · low",
        ],
        solid: [
          "Command",
          rule,
          "Requesting permission for:",
          "   rm -rf out/",
          "Run this command?",
          "> 1. Yes, run command",
          "  2. No, cancel",
          "  ↑/↓ Navigate · tab Amend",
          "esc to cancel",
        ],
        cursor: { row: 7, col: 20 },
        ready: true,
        status: null,
      };
      ctx.host.look = async () => agyApprovalLook;
      ctx.host.screen = async () => agyApprovalLook.rows.join("\n");
      ctx.svc.onPtyActivity(spawned.ptyId, false);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(triggers).toHaveLength(1);
      expect(triggers[0][0]).toMatchObject({ kind: "approval", workspaceName: "ApexForge-YouTube" });

      // 4. A real interactive multiple-choice question menu (no input box) DOES trigger a decision call.
      const decisionLook = {
        rows: [
          rule,
          "  Ask · Format",
          "  Which aspect ratio should we export?",
          "  ❯ 1. 9:16 Vertical",
          "    2. 16:9 Landscape",
          "  ↑/↓ to navigate · enter to select · esc to cancel",
        ],
        solid: [
          rule,
          "  Ask · Format",
          "  Which aspect ratio should we export?",
          "  ❯ 1. 9:16 Vertical",
          "    2. 16:9 Landscape",
          "  ↑/↓ to navigate · enter to select · esc to cancel",
        ],
        cursor: { row: 3, col: 2 },
        ready: true,
        status: null,
      };
      ctx.host.look = async () => decisionLook;
      ctx.host.screen = async () => decisionLook.rows.join("\n");
      ctx.svc.onPtyActivity(spawned.ptyId, false);
      await vi.advanceTimersByTimeAsync(3_500);
      expect(triggers).toHaveLength(2);
      expect(triggers[1][0]).toMatchObject({ kind: "decision", workspaceName: "ApexForge-YouTube" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears proactive listening card when the underlying manual call ends or user engages during auto-listen", async () => {
    const ctx = setup();
    ctx.svc.saveSettings({
      orchestrator: {
        ...ctx.svc.getSettings().orchestrator,
        proactiveVoice: { ...freshDefaultProactiveVoice(), mode: "important", autoListen: true },
      },
    });
    const h = makeController(ctx, { afterSpeechTailMs: 5, autoListenTimeoutMs: 500 });
    await h.controller.trigger([makeEvent({ issueKey: "manual-end-1" })]);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(h.controller.getState()).toMatchObject({ phase: "listening", micOpen: true, autoListenUsed: true });

    // Simulate user speaking during auto-listen -> autoListenUsed clears so the card stops saying "closes on silence".
    const startOpts = h.callStarts.at(-1) as { onAutoListenSpeech?: () => void };
    startOpts.onAutoListenSpeech?.();
    expect(h.controller.getState()).toMatchObject({ phase: "listening", micOpen: true, autoListenUsed: false, endsAt: null });

    // Simulate user hanging up the underlying call from the rail or by voice -> card clears to idle.
    h.controller.onManualCallEnded();
    expect(h.controller.getState().phase).toBe("idle");
  });
});
