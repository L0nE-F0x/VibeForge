// ProactiveVoiceController coordinates Viby's proactive spoken announcements for Watch.
// It reuses existing Speaker/Call/Voice infrastructure, keeps the microphone closed by default,
// never steals keyboard focus or switches workspaces, never infers consent from silence, and
// falls back to ordinary notifications when voice is unavailable.

import { randomUUID } from "node:crypto";
import type { LogFile } from "../src/core/log.js";
import type { MainText } from "../src/core/main-text.js";
import { speakable } from "../src/core/replies.js";
import type { Settings } from "../src/core/types.js";
import {
  formatProactiveSpeech,
  freshDefaultProactiveVoice,
  IDLE_PROACTIVE_CALL,
  type MissedProactiveReason,
  type ProactiveCallState,
  type ProactiveTriggerEvent,
  type ProactiveVoiceSettings,
} from "../src/shared/proactive-voice.js";
import type { CallState } from "../src/shared/api.js";
import type { CallSpeaker } from "./call.js";

const DEFAULT_AFTER_SPEECH_TAIL_MS = 250;
const DEFAULT_RESPONSE_TIMEOUT_MS = 15_000;
const DEFAULT_AUTO_LISTEN_TIMEOUT_MS = 10_000;
const DEFAULT_END_DISPLAY_MS = 2_000;
const MAX_GROUPED_EVENTS = 10;

export interface ProactiveWatchPort {
  revalidateBatch(events: readonly ProactiveTriggerEvent[]): Promise<ProactiveTriggerEvent[]>;
  markAnnounced(issueKey: string): void;
  dismissIssue(issueKey: string): void;
  snooze(minutes?: number, watchId?: string): unknown;
  recordMissed(event: ProactiveTriggerEvent, reason: MissedProactiveReason): unknown;
}

export interface ProactiveServicePort {
  getSettings(): Settings;
  orchestrator: {
    proactive: ProactiveWatchPort;
    recordProactiveCall(events: readonly ProactiveTriggerEvent[], spokenText: string): string | null;
  };
}

export interface ProactiveVoiceOptions {
  voice: {
    readonly speaker: CallSpeaker;
    voiceFor(): string | null;
    readonly dictating: boolean;
    /** Optional check for whether STT is available before auto-listening. */
    canListen?: () => boolean;
  };
  call: {
    get(): CallState;
    announceProactive(text: string): boolean;
    start(opts?: { autoListenTimeoutMs?: number; onAutoListenTimeout?: () => void; onAutoListenSpeech?: () => void }): CallState;
    stop(): void;
  };
  phoneLine?: { readonly on: boolean };
  service: () => ProactiveServicePort | null;
  isLocked: () => boolean;
  isScreenLocked: () => boolean;
  notify: (note: {
    title: string;
    body: string;
    runId?: string;
    taskId?: string;
    workspaceId?: string;
    ptyId?: string;
    always?: boolean;
    onCard?: boolean;
  }) => void;
  words: Pick<MainText, "say">;
  log: Pick<LogFile, "info" | "warn">;
  send: (state: ProactiveCallState) => void;
  /** Test timing overrides. */
  afterSpeechTailMs?: number;
  responseTimeoutMs?: number;
  autoListenTimeoutMs?: number;
  endDisplayMs?: number;
}

export class ProactiveVoiceController {
  private state: ProactiveCallState = { ...IDLE_PROACTIVE_CALL };
  private epoch = 0;
  private responseTimer: NodeJS.Timeout | null = null;
  private tailTimer: NodeJS.Timeout | null = null;
  private endTimer: NodeJS.Timeout | null = null;
  /** True when the active manual `Call` session was opened automatically by this controller. */
  private openedCallByProactive = false;
  /** Guards against re-entrant `onManualCallEnded` while this controller stops the call itself. */
  private stoppingCall = false;
  private activeCallId: string | null = null;
  /** Events arriving while an announcement is mid-speech wait here instead of clobbering bindings. */
  private readonly queuedEvents: ProactiveTriggerEvent[] = [];

  constructor(private readonly opts: ProactiveVoiceOptions) {}

  getState(): ProactiveCallState {
    return { ...this.state, events: [...this.state.events] };
  }

  private proactiveSettings(service: ProactiveServicePort): ProactiveVoiceSettings {
    return service.getSettings().orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
  }

  private locked(): boolean {
    return Boolean(this.opts.isLocked() || this.opts.isScreenLocked());
  }

  private voiceFile(service: ProactiveServicePort): { file: string | null; reason?: string } {
    const settings = service.getSettings();
    if (settings.voice.talkBack === false) return { file: null, reason: "talk-back-off" };
    if (!this.opts.voice.speaker.piper() || !this.opts.voice.speaker.player()) {
      return { file: null, reason: "tts-unavailable" };
    }
    const file = this.opts.voice.voiceFor();
    return file ? { file } : { file: null, reason: "no-voice" };
  }

  private emit(next: ProactiveCallState): void {
    this.state = next;
    this.opts.send(this.getState());
  }

  private clearTimers(): void {
    if (this.responseTimer) {
      clearTimeout(this.responseTimer);
      this.responseTimer = null;
    }
    if (this.tailTimer) {
      clearTimeout(this.tailTimer);
      this.tailTimer = null;
    }
    if (this.endTimer) {
      clearTimeout(this.endTimer);
      this.endTimer = null;
    }
  }

  private notifyFallback(events: readonly ProactiveTriggerEvent[], text: string, always = false): void {
    const first = events[0];
    this.opts.notify({
      title: events.length === 1 ? first.title : this.opts.words.say("proactive.notifyTitle", { count: events.length }),
      body: text,
      ...(first?.runId ? { runId: first.runId } : {}),
      ...(first?.taskId ? { taskId: first.taskId } : {}),
      ...(first?.workspaceId ? { workspaceId: first.workspaceId } : {}),
      ...(first?.ptyId ? { ptyId: first.ptyId } : {}),
      ...(always ? { always: true } : { onCard: true }),
    });
  }

  private matchesCall(callId?: string): boolean {
    if (!this.activeCallId || this.state.phase === "idle" || this.state.phase === "ended" || this.state.phase === "missed") return false;
    return !callId || this.activeCallId === callId;
  }

  private scheduleResetToIdle(): void {
    if (this.endTimer) clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      this.endTimer = null;
      this.activeCallId = null;
      this.openedCallByProactive = false;
      this.emit({ ...IDLE_PROACTIVE_CALL });
    }, this.opts.endDisplayMs ?? DEFAULT_END_DISPLAY_MS);
    this.endTimer.unref?.();
  }

  /** Trigger a proactive spoken announcement for one or more validated Watch events. */
  async trigger(rawEvents: readonly ProactiveTriggerEvent[], triggerOpts: { isTest?: boolean } = {}): Promise<ProactiveCallState> {
    if (!rawEvents.length) return this.getState();
    const service = this.opts.service();
    if (!service) return this.getState();
    const isTest = triggerOpts.isTest === true;
    const settings = this.proactiveSettings(service);

    if (!isTest && settings.mode === "off") return this.getState();

    // Never speak or open a microphone while locked or screen-locked.
    if (this.locked()) {
      if (!isTest) {
        for (const event of rawEvents) service.orchestrator.proactive.recordMissed(event, "locked");
        this.notifyFallback(rawEvents, this.opts.words.say("proactive.lockedNote"));
      }
      return this.getState();
    }

    // Revalidate against live state immediately before announcing.
    const events = isTest ? [...rawEvents] : await service.orchestrator.proactive.revalidateBatch(rawEvents);
    if (!events.length) return this.getState();

    // Re-check lock & mode after async revalidation.
    if (this.locked() || (!isTest && this.proactiveSettings(service).mode === "off")) {
      if (!isTest && this.locked()) {
        for (const event of events) service.orchestrator.proactive.recordMissed(event, "locked");
      }
      return this.getState();
    }

    const privacyMode = Boolean(service.getSettings().security.privacyMode);
    const speech = isTest
      ? rawEvents[0].summary
      : speakable(formatProactiveSpeech(events, { privacyMode }), "full") || formatProactiveSpeech(events, { privacyMode });

    // If a proactive call is already active, merge unique events without clobbering bindings.
    if (this.activeCallId && (this.state.phase === "announcing" || this.state.phase === "awaiting" || this.state.phase === "listening")) {
      const seen = new Set([
        ...this.state.events.map((item) => item.issueKey),
        ...this.queuedEvents.map((item) => item.issueKey),
      ]);
      const added = events.filter((item) => !seen.has(item.issueKey));
      if (!added.length) return this.getState();
      if (this.state.phase === "announcing") {
        // Hold concurrent arrivals until the current announcement finishes so bindings stay intact.
        this.queuedEvents.push(...added);
        return this.getState();
      }
      const merged = [...this.state.events, ...added].slice(0, MAX_GROUPED_EVENTS);
      if (!isTest) {
        for (const event of added) service.orchestrator.proactive.markAnnounced(event.issueKey);
        service.orchestrator.recordProactiveCall(added, speech);
      }
      this.emit({ ...this.state, events: merged });
      return this.getState();
    }

    // Never collide with an active phone call or active dictation.
    if (this.opts.phoneLine?.on || this.opts.voice.dictating) {
      if (!isTest) {
        for (const event of events) service.orchestrator.proactive.recordMissed(event, "busy");
        this.notifyFallback(events, speech);
      }
      return this.getState();
    }

    // If a manual call is already open, hand the announcement off cleanly without opening a second call.
    if (this.opts.call.get().on) {
      if (!isTest) {
        for (const event of events) service.orchestrator.proactive.markAnnounced(event.issueKey);
        service.orchestrator.recordProactiveCall(events, speech);
      }
      this.opts.call.announceProactive(speech);
      return this.getState();
    }

    this.clearTimers();
    const epoch = ++this.epoch;
    const callId = randomUUID();
    this.activeCallId = callId;
    this.openedCallByProactive = false;
    const startedAt = new Date().toISOString();

    if (!isTest) {
      for (const event of events) service.orchestrator.proactive.markAnnounced(event.issueKey);
      service.orchestrator.recordProactiveCall(events, speech);
    }

    const { file: voiceFile, reason: voiceError } = this.voiceFile(service);
    if (!voiceFile) {
      // Voice is unavailable or talk-back is off: preserve an ordinary notification with mic closed.
      this.opts.log.info(`Proactive voice fallback (${voiceError ?? "unavailable"})`);
      if (!isTest) {
        for (const event of events) service.orchestrator.proactive.recordMissed(event, "voice-unavailable");
      }
      this.notifyFallback(events, speech, isTest);
      this.emit({
        phase: "awaiting",
        callId,
        events: [...events],
        text: speech,
        micOpen: false,
        autoListenUsed: false,
        startedAt,
        endsAt: null,
        voiceFallback: true,
        voiceError: voiceError ?? "tts-unavailable",
        ...(isTest ? { isTest: true } : {}),
      });
      this.armResponseTimeout(epoch, callId, events, isTest);
      return this.getState();
    }

    // Mic is strictly CLOSED during the announcement.
    this.emit({
      phase: "announcing",
      callId,
      events: [...events],
      text: speech,
      micOpen: false,
      autoListenUsed: false,
      startedAt,
      endsAt: null,
      ...(isTest ? { isTest: true } : {}),
    });

    // Also deliver an ordinary desktop notification when the window is in the background.
    if (!isTest) this.notifyFallback(events, speech, false);

    try {
      await this.opts.voice.speaker.speak(speech, voiceFile);
    } catch (error) {
      if (epoch !== this.epoch) return this.getState();
      this.opts.log.warn(`Proactive voice speak failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!isTest) {
        for (const event of events) service.orchestrator.proactive.recordMissed(event, "voice-unavailable");
      }
      this.emit({
        ...this.state,
        phase: "awaiting",
        micOpen: false,
        voiceFallback: true,
        voiceError: "speak-failed",
      });
      this.armResponseTimeout(epoch, callId, events, isTest);
      return this.getState();
    }

    if (epoch !== this.epoch) return this.getState();

    // Flush any concurrent events that arrived while this announcement was playing.
    if (this.queuedEvents.length) {
      const queued = this.queuedEvents.splice(0);
      const seen = new Set(this.state.events.map((item) => item.issueKey));
      const uniqueQueued = queued.filter((item) => !seen.has(item.issueKey));
      if (uniqueQueued.length) {
        const mergedEvents = [...this.state.events, ...uniqueQueued].slice(0, MAX_GROUPED_EVENTS);
        const latestSvc = this.opts.service();
        if (!isTest && latestSvc) {
          for (const event of uniqueQueued) latestSvc.orchestrator.proactive.markAnnounced(event.issueKey);
          const extraSpeech = formatProactiveSpeech(uniqueQueued, { privacyMode: Boolean(latestSvc.getSettings().security.privacyMode) });
          latestSvc.orchestrator.recordProactiveCall(uniqueQueued, extraSpeech);
        }
        this.emit({ ...this.state, events: mergedEvents });
      }
    }

    // Check whether separate explicit opt-in automatic listening is allowed.
    const latestService = this.opts.service();
    const latestSettings = latestService ? this.proactiveSettings(latestService) : settings;
    const canAutoListen =
      !isTest &&
      latestSettings.autoListen === true &&
      latestSettings.mode !== "off" &&
      !this.locked() &&
      !this.opts.voice.dictating &&
      !this.opts.call.get().on &&
      !this.opts.phoneLine?.on &&
      (this.opts.voice.canListen ? this.opts.voice.canListen() : true);

    if (canAutoListen) {
      // Wait for the acoustic tail so Viby never hears its own spoken announcement.
      const tailMs = this.opts.afterSpeechTailMs ?? DEFAULT_AFTER_SPEECH_TAIL_MS;
      this.emit({
        ...this.state,
        phase: "awaiting",
        micOpen: false,
      });
      this.tailTimer = setTimeout(() => {
        this.tailTimer = null;
        if (epoch !== this.epoch) return;
        const fresh = this.opts.service();
        if (
          !fresh ||
          this.locked() ||
          this.proactiveSettings(fresh).mode === "off" ||
          this.proactiveSettings(fresh).autoListen !== true ||
          this.opts.voice.dictating ||
          this.opts.call.get().on ||
          this.opts.phoneLine?.on
        ) {
          this.armResponseTimeout(epoch, callId, events, isTest);
          return;
        }
        const listenMs = this.opts.autoListenTimeoutMs ?? DEFAULT_AUTO_LISTEN_TIMEOUT_MS;
        this.openedCallByProactive = true;
        try {
          this.opts.call.start({
            autoListenTimeoutMs: listenMs,
            onAutoListenSpeech: () => {
              if (epoch !== this.epoch || this.state.phase !== "listening") return;
              if (!this.state.autoListenUsed && this.state.endsAt === null) return;
              this.emit({
                ...this.state,
                autoListenUsed: false,
                endsAt: null,
              });
            },
            onAutoListenTimeout: () => {
              if (epoch !== this.epoch) return;
              this.openedCallByProactive = false;
              // Never infer consent from silence. Record missed and close cleanly.
              for (const event of events) {
                this.opts.service()?.orchestrator.proactive.recordMissed(event, "timeout");
              }
              this.emit({
                ...this.state,
                phase: "missed",
                micOpen: false,
                endsAt: new Date().toISOString(),
                reason: "timeout",
              });
              this.scheduleResetToIdle();
            },
          });
          this.emit({
            ...this.state,
            phase: "listening",
            micOpen: true,
            autoListenUsed: true,
            endsAt: new Date(Date.now() + listenMs).toISOString(),
          });
        } catch (error) {
          this.openedCallByProactive = false;
          this.opts.log.warn(`Proactive auto-listen could not open mic: ${error instanceof Error ? error.message : String(error)}`);
          this.armResponseTimeout(epoch, callId, events, isTest);
        }
      }, tailMs);
      this.tailTimer.unref?.();
      return this.getState();
    }

    // Default safe state: announcement finished, mic remains closed until explicitly accepted.
    this.emit({
      ...this.state,
      phase: "awaiting",
      micOpen: false,
    });
    this.armResponseTimeout(epoch, callId, events, isTest);
    return this.getState();
  }

  private armResponseTimeout(epoch: number, callId: string, events: readonly ProactiveTriggerEvent[], isTest: boolean): void {
    if (this.responseTimer) clearTimeout(this.responseTimer);
    const timeoutMs = this.opts.responseTimeoutMs ?? DEFAULT_RESPONSE_TIMEOUT_MS;
    this.responseTimer = setTimeout(() => {
      this.responseTimer = null;
      if (epoch !== this.epoch || this.activeCallId !== callId) return;
      if (!isTest) {
        const service = this.opts.service();
        if (service) {
          for (const event of events) service.orchestrator.proactive.recordMissed(event, "timeout");
        }
      }
      this.emit({
        ...this.state,
        phase: "missed",
        micOpen: false,
        endsAt: new Date().toISOString(),
        reason: "timeout",
      });
      this.scheduleResetToIdle();
    }, timeoutMs);
    this.responseTimer.unref?.();
  }

  /** Explicitly accept the proactive call and open the microphone (never steals focus). */
  accept(callId?: string): ProactiveCallState {
    if (!this.matchesCall(callId)) return this.getState();
    if (this.locked()) return this.cancel("locked");
    this.clearTimers();
    this.epoch += 1;
    this.opts.voice.speaker.stop();

    const startedHere = !this.opts.call.get().on;
    if (startedHere) {
      if (this.opts.phoneLine?.on) return this.getState();
      this.opts.call.start();
    }
    this.openedCallByProactive = startedHere;
    this.emit({
      ...this.state,
      phase: "listening",
      micOpen: true,
      endsAt: null,
    });
    return this.getState();
  }

  private stopOpenedCall(): void {
    if (!this.openedCallByProactive) return;
    this.openedCallByProactive = false;
    this.stoppingCall = true;
    try {
      this.opts.call.stop();
    } finally {
      this.stoppingCall = false;
    }
  }

  /** Decline the proactive call and suppress repeat calls for the unresolved issue(s). */
  decline(callId?: string): ProactiveCallState {
    if (!this.matchesCall(callId)) return this.getState();
    const events = this.state.events;
    const isTest = this.state.isTest === true;
    this.clearTimers();
    this.epoch += 1;
    this.opts.voice.speaker.stop();
    this.stopOpenedCall();
    if (!isTest) {
      const service = this.opts.service();
      if (service) {
        for (const event of events) {
          service.orchestrator.proactive.dismissIssue(event.issueKey);
          service.orchestrator.proactive.recordMissed(event, "declined");
        }
      }
    }
    this.activeCallId = null;
    this.emit({
      ...this.state,
      phase: "ended",
      micOpen: false,
      endsAt: new Date().toISOString(),
      reason: "declined",
    });
    this.scheduleResetToIdle();
    return this.getState();
  }

  /** Snooze proactive calls and end the current announcement. */
  snooze(minutes?: number, callId?: string): ProactiveCallState {
    if (!this.matchesCall(callId)) return this.getState();
    const events = this.state.events;
    const isTest = this.state.isTest === true;
    this.clearTimers();
    this.epoch += 1;
    this.opts.voice.speaker.stop();
    this.stopOpenedCall();
    if (!isTest) {
      const service = this.opts.service();
      if (service) {
        service.orchestrator.proactive.snooze(minutes);
        for (const event of events) service.orchestrator.proactive.recordMissed(event, "snoozed");
      }
    }
    this.activeCallId = null;
    this.emit({
      ...this.state,
      phase: "ended",
      micOpen: false,
      endsAt: new Date().toISOString(),
      reason: "snoozed",
    });
    this.scheduleResetToIdle();
    return this.getState();
  }

  /** End the current proactive call immediately (closing auto-opened mic if applicable). */
  end(callId?: string): ProactiveCallState {
    if (!this.matchesCall(callId)) return this.getState();
    this.clearTimers();
    this.epoch += 1;
    this.opts.voice.speaker.stop();
    this.stopOpenedCall();
    this.activeCallId = null;
    this.emit({ ...IDLE_PROACTIVE_CALL });
    return this.getState();
  }

  /** Clear the proactive listening card when the user ends the underlying manual call from the rail or by voice. */
  onManualCallEnded(): void {
    if (this.stoppingCall || this.state.phase !== "listening") return;
    this.clearTimers();
    this.epoch += 1;
    this.openedCallByProactive = false;
    this.activeCallId = null;
    this.emit({ ...IDLE_PROACTIVE_CALL });
  }

  /** Cancel an active proactive call because Watch ended, mode turned Off, or the app locked. */
  cancel(reason: string, watchId?: string): ProactiveCallState {
    if (this.state.phase === "idle") return this.getState();
    if (
      watchId &&
      this.state.events.length &&
      !this.state.events.every((event) => event.watchId === watchId || event.timedWatchId === watchId)
    ) {
      return this.getState();
    }
    this.clearTimers();
    this.epoch += 1;
    this.opts.voice.speaker.stop();
    this.stopOpenedCall();
    this.activeCallId = null;
    this.emit({ ...IDLE_PROACTIVE_CALL, reason });
    return this.getState();
  }

  /** Safe test announcement: never enables auto-listen, never mutates watches or missed calls. */
  testCall(): Promise<ProactiveCallState> {
    const sample: ProactiveTriggerEvent = {
      id: `test-${randomUUID()}`,
      issueKey: `test:${Date.now()}`,
      kind: "approval",
      workspaceName: "Test",
      title: "Test proactive call",
      summary: this.opts.words.say("proactive.testSpeech"),
      occurredAt: new Date().toISOString(),
    };
    return this.trigger([sample], { isTest: true });
  }
}
