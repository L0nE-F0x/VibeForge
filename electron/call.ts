import fs from "node:fs";
import { answerTo, CALL_SILENCE_MS, callWord, classifyMidTaskSpeech, echoMatch, phantom, joinSpeech, unfinishedSpeech, quickNav, speechBegan, spokenAnswer, spokenGo, spokenWord, TALK_OVER_MS, waitingPlan } from "../src/core/call.js";
import { describeError, type LogFile } from "../src/core/log.js";
import type { MainText } from "../src/core/main-text.js";
import { orchestratorVoiceWords } from "../src/core/orchestrator.js";
import { speakable } from "../src/core/replies.js";
import { buildAcknowledgmentText, buildVerifiedExecutionReport, sanitizeForSpeech } from "../src/core/service/orchestrator-report.js";
import type { TeamService } from "../src/core/team-service.js";
import type { TalkOver } from "../src/core/types.js";
import type { CallPhase, CallState } from "../src/shared/api.js";
import { CONFIRMED_KEY, isAside, type Looking, type VibyWord } from "../src/shared/orchestrator.js";
import { classifyPlanRisk } from "../src/shared/orchestrator-risk.js";
import { BYTES_PER_SECOND } from "../src/core/voice.js";
import { vocabularyPrompt } from "../src/shared/dictation.js";
import type { Speaker } from "./speech.js";
import type { Ear, Voice } from "./voice.js";

/** What a call speaks through: the computer's speakers, or a phone that plays what it is handed (phone-call.ts). */
export type CallSpeaker = Pick<Speaker, "piper" | "player" | "speak" | "stop"> &
  Partial<Pick<Speaker, "warm" | "unwarm" | "progress" | "prepare" | "cancelPrepared" | "getMetrics">>;

/** What a call hears and speaks with: the computer's microphone and voice, or a phone's. */
export type CallVoice = Pick<Voice, "openEar" | "transcribe" | "voiceFor" | "dictating"> &
  Partial<Pick<Voice, "transcribeLive" | "prepareTranscript" | "invalidateCache" | "lastSttMetrics">> & { readonly speaker: CallSpeaker };

/** Privacy-safe numeric/status metrics for diagnostics (never contains transcripts or audio). */
export interface VoiceMetrics {
  sttMs: number | null;
  sttVia: string | null;
  ttsFirstAudioMs: number | null;
  vadActive: boolean;
  echoCancelActive: boolean;
}

/** After Viby stops talking, the room rings on for a moment; the microphone opens after it. */
const AFTER_SPEECH_MS = 250;
/** Extra acoustic tail added to `spoke.until` to account for audio output buffer and room reverb. */
const ACOUSTIC_TAIL_MS = 150;
const LEVEL_EVERY_MS = 60;
const FRAGMENT_MS = 5000;
const LIVE_PEEK_MIN_MS = 650;
const LIVE_PEEK_MAX_MS = 2000;
const LIVE_PEEK_MAX_SECONDS = 12;
const LIVE_PEEK_MIN_BYTES = Math.round(0.55 * BYTES_PER_SECOND);
const BUSY_RACE_WINDOW_MS = 150;
const MAX_REPLACEMENTS = 4;

/** What Viby said lately is kept this long, to tell its echo from the person. */
const SPOKEN_KEEP_MS = 60_000;

type CallService = Pick<
  TeamService,
  "orchestratorView" | "orchestratorAsk" | "orchestratorRun" | "orchestratorCancel" | "orchestratorCall" | "listAgents" | "listEngines" | "listWorkspaces" | "getSettings"
> &
  Partial<
    Pick<
      TeamService,
      "orchestratorCallState" | "orchestratorStopThinking" | "orchestratorSteer" | "orchestratorDrainFollowUps" | "orchestratorQuickShow" | "orchestratorQuickAct" | "listTasks" | "listRoutines" | "listSkills" | "liveForView"
    >
  > & {
    orchestratorEarlySay?: (listener: ((say: string) => void) | null) => void;
  };

/**
 * A call with Viby. The microphone stays open; each thing said is turned into words here and
 * goes to Viby as if typed in its box, and Viby's answer is read aloud. Then it listens again,
 * until it is hung up. One side talks at a time: while Viby thinks or speaks the microphone is
 * not listened to, so Viby never hears itself. A plan still waits for Go as Settings says; said
 * on its own, "go" or "cancel" answers it here without a planning turn.
 *
 * Viby also speaks up by itself: when a CLI it started or told ends its turn, and when a read step
 * has fetched an answer. That waits for a moment when nobody is talking, and never cuts in.
 *
 * Where Viby can't hear itself (PipeWire is cancelling the echo, or Settings say headphones) and
 * the speech detector is listening, the microphone stays open while Viby speaks, and talking over
 * it stops it. What is heard then is checked against what Viby was saying: its own words coming
 * back are never taken for the person's, and one clear case of that ends talking over for the call.
 */
export class Call {
  private ear: Ear | null = null;
  private phase: CallPhase = "listening";
  private level = 0;
  private lastLevelAt = 0;
  private heard = "";
  private said = "";
  private error: string | null = null;
  private waiting = false;
  private spoken = false;
  /** Something said is being answered; what is said meanwhile is not heard. */
  private busy = false;
  private busyAt = 0;
  /** What Viby has to say by itself, until there is a quiet moment to say it in. */
  private pending: string[] = [];
  /** Settings' word on talking over Viby, as it was when the call began. */
  private mode: TalkOver = "never";
  /** Viby is speaking with the microphone open: talking now stops it. */
  /** When current Viby speech playback began (ms), for non-AEC talk-over grace gating. */
  private speakingAt = 0;
  private open = false;
  /** Viby is thinking with the microphone open: talking now stops its turn and listens to the new thought. */
  private thinkingOpen = false;
  /** The person muted the call's microphone while keeping the call open. */
  private muted = false;
  /** Current deaf state pushed to `ear`, so repeated transitions don't send redundant signals. */
  private earDeaf = false;
  /** Viby's latest answer asked to end the call once it has been spoken. */
  private hangingUp = false;
  /** The person talked over Viby in this turn; the rest of what it had to say waits. */
  private interrupted = false;
  /** Whether the most recent spoken utterance was cut off by talking over Viby. */
  private lastSpokeInterrupted = false;
  /** Viby heard itself in this call: no more talking over it. */
  private heardItself = false;
  /** Consecutive echo hits; two consecutive hits also latch `heardItself`. */
  private echoHits = 0;
  /** What Viby said lately and when, to know its own words when they come back through the microphone. */
  private spokenLately: Array<{ line: string; from: number; until: number; open: boolean }> = [];
  /** Partial words recognized while the person is still mid-sentence. */
  private liveHeard = "";
  private peeking = false;
  private lastPeekAt = 0;
  private speechStartedAt = 0;
  private speechDurationMs = 0;
  /** Goes up when a call ends, so an answer that arrives afterwards is not spoken into the next one. */
  private epoch = 0;
  /** Only the unfinished prefix of the current thought, in memory in this call. */
  private fragment: { text: string; at: number; thread?: string; wake?: ReturnType<typeof setTimeout> } | null = null;
  /** Speech can finish while an interrupted CLI is exiting or right at a busy transition. */
  private replacements: Array<{ pcm: Buffer; at: number; thread?: string }> = [];
  /** Pre-transcribed corrections or follow-ups captured while Viby was mid-task. */
  private queuedTexts: Array<{ text: string; at: number; thread?: string }> = [];
  /** Serializes parallel mid-task transcriptions so utterances keep their spoken order. */
  private midTaskChain: Promise<void> = Promise.resolve();
  /** True when the user explicitly spoke "stop"/"cancel" mid-task so we acknowledge instead of replanning. */
  private stoppedByVoice = false;
  private partialVocabulary: string | null = null;
  private prepared?: { pcm: Buffer; thread?: string; result: ReturnType<Voice["prepareTranscript"]> };
  private inputEpoch = 0;
  /** Cached voice file for this call; refreshed on start and syncSettings. */
  private cachedVoiceFile: string | null | undefined = undefined;
  /** Deferred echo-cancel ear upgrade if talkOver switched to "auto" mid-turn. */
  private pendingEchoUpgrade = false;
  private autoListenTimer: NodeJS.Timeout | null = null;
  private autoListenTimeoutCb: (() => void) | null = null;
  private autoListenSpeechCb: (() => void) | null = null;
  private lastSttMs: number | null = null;
  private lastSttVia: string | null = null;
  /** Spoken completion reports keyed by turnId + text so async/post-Go runs never double-speak. */
  private spokenReports = new Set<string>();
  /** Turn IDs whose completion report has already been queued or spoken. */
  private reportedTurnIds = new Set<string>();

  constructor(
    private readonly opts: {
      voice: CallVoice;
      service: () => CallService | null;
      /** Where the person is in the window, so "this one" means the terminal in front of them. */
      looking: () => Looking | null;
      /** Optional desktop window names for STT vocabulary when computer use is enabled. */
      openWindows?: () => string[];
      words: Pick<MainText, "say" | "count" | "coreText">;
      log: LogFile;
      send: (state: CallState) => void;
      /** For tests: the pause after Viby speaks. */
      afterSpeechMs?: number;
    },
  ) {}

  /** Privacy-safe numeric/status metrics snapshot for diagnostics (zero transcripts or audio). */
  getVoiceMetrics(): VoiceMetrics {
    const stt = this.opts.voice.lastSttMetrics?.() ?? null;
    const speaker = this.opts.voice.speaker.getMetrics?.() ?? null;
    return {
      sttMs: this.lastSttMs ?? stt?.sttMs ?? null,
      sttVia: this.lastSttVia ?? stt?.sttVia ?? null,
      ttsFirstAudioMs: speaker?.ttsFirstAudioMs ?? null,
      vadActive: Boolean(this.ear?.detects),
      echoCancelActive: Boolean(this.ear?.cancelsEcho),
    };
  }

  /**
   * Pre-synthesizes a streamed early `"say"` string in memory while the planner finishes its JSON.
   * Audio is never played until `say()` is explicitly called after all plan/guard checks pass.
   */
  prepareEarlySay(rawSay: string): void {
    if (!this.ear || this.phase !== "thinking" || this.interrupted || this.muted) return;
    const voice = this.voiceFile();
    if (!voice) return;
    const line = speakable(sanitizeForSpeech(rawSay), "full");
    if (!line) return;
    this.opts.voice.speaker.prepare?.(line, voice);
  }

  get(): CallState {
    return {
      on: this.ear !== null,
      phase: this.phase,
      level: this.level,
      heard: this.heard,
      said: this.said,
      waiting: this.waiting,
      spoken: this.spoken,
      error: this.error,
      talkOver: this.canTalkOver(),
      heardItself: this.heardItself,
      muted: this.muted,
      ...(this.liveHeard ? { liveHeard: this.liveHeard } : {}),
      ...(this.speechStartedAt ? { speechStartedAt: this.speechStartedAt } : {}),
      ...(this.speechDurationMs ? { speechDurationMs: this.speechDurationMs } : {}),
    };
  }

  private stateOf(service: CallService) {
    return service.orchestratorCallState?.() ?? service.orchestratorView();
  }

  private setDeaf(deaf: boolean): void {
    const wanted = deaf || this.muted;
    if (this.earDeaf === wanted) return;
    this.earDeaf = wanted;
    this.ear?.deaf(wanted);
  }

  /** Whether talking while Viby speaks stops it, right now. */
  private canTalkOver(): boolean {
    const ear = this.ear;
    if (!ear?.detects || this.heardItself) return false;
    return this.mode === "always" || (this.mode === "auto" && ear.cancelsEcho);
  }

  /** Tells the window, after looking again at what the meter's many updates don't need looked at. */
  private changed(): void {
    const service = this.ear ? this.opts.service() : null;
    this.waiting = Boolean(service && waitingPlan(this.stateOf(service).turns));
    this.ear?.setWaiting?.(this.waiting);
    this.spoken = this.voiceFile() !== null;
    this.opts.send(this.get());
  }

  private move(phase: CallPhase): void {
    this.phase = phase;
    this.level = 0;
    this.changed();
  }

  /** The voice Viby speaks in, cached per call (refreshed on start and syncSettings). */
  private voiceFile(refresh = false): string | null {
    if (!refresh && this.cachedVoiceFile !== undefined) return this.cachedVoiceFile;
    if (this.opts.service()?.getSettings().voice.talkBack === false) {
      this.cachedVoiceFile = null;
      return null;
    }
    const { voice } = this.opts;
    const resolved = voice.speaker.piper() && voice.speaker.player() ? voice.voiceFor() : null;
    this.cachedVoiceFile = resolved;
    return resolved;
  }

  private makeEarEvents(epoch: number, onReady?: () => void) {
    return {
      heard: (pcm: Buffer) => {
        if (epoch !== this.epoch || this.muted) return;
        const onSpeech = this.autoListenSpeechCb;
        this.clearAutoListenTimer();
        onSpeech?.();
        if (this.busy) {
          const thread = this.opts.service()?.orchestratorCallState?.().activeThreadId;
          if (this.thinkingOpen && !this.earDeaf && !this.interrupted && this.phase === "thinking") {
            this.queueMidTaskSpeech(pcm, Date.now(), epoch, thread);
            return;
          }
          const duringBargeIn = this.interrupted && !this.earDeaf;
          const raceAtTransition = !this.interrupted && this.phase !== "speaking" && Date.now() - this.busyAt < BUSY_RACE_WINDOW_MS;
          if ((duringBargeIn || raceAtTransition) && this.replacements.length < MAX_REPLACEMENTS) {
            this.replacements.push({ pcm, at: Date.now(), thread });
          }
          return;
        }
        void this.answer(pcm);
      },
      level: (level: number, hearing: boolean, speechMs: number) => {
        if (epoch !== this.epoch || this.muted) return;
        if (this.busy) {
          // Barge in immediately on raw audio only while Viby is speaking aloud. In "auto" mode
          // without hardware echo cancellation, require >= 650 ms sustained speech after a 300 ms
          // grace window so speaker bleed doesn't cut Viby off prematurely; "always" (headphones)
          // uses the snappy TALK_OVER_MS threshold directly.
          const autoNoEcho = this.mode === "auto" && !this.ear?.cancelsEcho;
          const minSpeechMs = autoNoEcho ? Math.max(TALK_OVER_MS, 650) : TALK_OVER_MS;
          const pastGrace = !autoNoEcho || Date.now() - this.speakingAt >= 300;
          if (this.open && !this.interrupted && hearing && pastGrace && speechMs >= minSpeechMs) this.interrupt();
          return;
        }
        const phase: CallPhase = hearing ? "hearing" : "listening";
        if (phase === "listening" && this.liveHeard && !this.fragment) this.liveHeard = "";
        const now = Date.now();
        if (phase === "hearing") {
          const pcm = this.ear?.pendingFinal?.();
          if (pcm) this.prepareWords(pcm);
          else {
            this.prepared = undefined;
            void this.peekWords(epoch);
          }
        } else this.prepared = undefined;
        if (phase === this.phase && now - this.lastLevelAt < LEVEL_EVERY_MS) return;
        this.lastLevelAt = now;
        this.phase = phase;
        this.level = level;
        this.opts.send(this.get());
        if (phase === "listening") void this.speakUp();
      },
      closed: (error: string) => {
        if (epoch !== this.epoch) return;
        this.ear = null;
        this.end(error);
      },
      ready: () => {
        if (epoch !== this.epoch) return;
        onReady?.();
      },
    };
  }

  /** Reopens the microphone with echo cancellation when talkOver switches to "auto" mid-call. */
  private upgradeEarToEchoCancel(): void {
    if (!this.ear || this.ear.cancelsEcho || this.mode !== "auto") return;
    this.pendingEchoUpgrade = false;
    const epoch = this.epoch;
    const prevEar = this.ear;
    const service = this.opts.service();
    this.prepared = undefined;
    prevEar.close();
    this.ear = null;
    this.earDeaf = false;
    const hotwords = service ? this.vocabulary(service) : "";
    let announced = false;
    const events = this.makeEarEvents(epoch, () => {
      if (!announced) {
        announced = true;
        this.changed();
      }
    });
    this.ear = this.opts.voice.openEar(events, true, { hotwords });
    if (this.muted) this.setDeaf(true);
    if (this.ear.ready !== false && !announced) {
      announced = true;
      this.changed();
    }
  }

  private clearAutoListenTimer(): void {
    if (this.autoListenTimer) {
      clearTimeout(this.autoListenTimer);
      this.autoListenTimer = null;
    }
    this.autoListenTimeoutCb = null;
    this.autoListenSpeechCb = null;
  }

  /** Queue a concise proactive announcement inside an active manual call without cutting in. */
  announceProactive(text: string): boolean {
    if (!this.ear) return false;
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return false;
    this.pending.push(clean);
    void this.speakUp();
    return true;
  }

  start(opts?: { autoListenTimeoutMs?: number; onAutoListenTimeout?: () => void; onAutoListenSpeech?: () => void }): CallState {
    if (this.ear) return this.get();
    const service = this.opts.service();
    if (!service) throw new Error("VibeForge is still starting.");
    this.heard = "";
    this.said = "";
    this.error = null;
    this.busy = false;
    this.busyAt = 0;
    this.pending = [];
    this.spokenReports.clear();
    this.reportedTurnIds.clear();
    this.open = false;
    this.thinkingOpen = false;
    this.muted = false;
    this.earDeaf = false;
    this.hangingUp = false;
    this.lastSpokeInterrupted = false;
    this.interrupted = false;
    this.stoppedByVoice = false;
    this.queuedTexts = [];
    this.heardItself = false;
    this.echoHits = 0;
    this.spokenLately = [];
    this.liveHeard = "";
    this.peeking = false;
    this.lastPeekAt = 0;
    this.speechStartedAt = 0;
    this.speechDurationMs = 0;
    this.cachedVoiceFile = undefined;
    this.pendingEchoUpgrade = false;
    this.phase = "listening";
    this.level = 0;
    const epoch = this.epoch;
    let announced = false;
    const events = this.makeEarEvents(epoch, () => {
      if (!announced) {
        announced = true;
        this.changed();
      }
    });
    // Echo cancellation is asked for only where it decides whether Viby can be talked over.
    this.mode = service.getSettings().voice.talkOver;
    const initialVocab = this.vocabulary(service);
    this.ear = this.opts.voice.openEar(events, this.mode === "auto", { hotwords: initialVocab });
    const voice = this.voiceFile(true);
    this.spoken = voice !== null;
    if (voice) this.opts.voice.speaker.warm?.(voice);
    this.opts.voice.speaker.progress?.((info) => {
      if (epoch !== this.epoch) return;
      if (!info) {
        this.speechStartedAt = 0;
        this.speechDurationMs = 0;
        return;
      }
      this.speechStartedAt = info.startedAt;
      this.speechDurationMs = info.durationMs;
      if (this.phase === "speaking" && info.durationMs > 0) this.opts.send(this.get());
    });
    // What Viby starts or tells during the call comes up on screen, as it would for someone watching,
    // and what it has to say by itself is said here.
    service.orchestratorCall((word) => this.hear(word));
    service.orchestratorEarlySay?.((say) => this.prepareEarlySay(say));
    this.opts.log.info("Call: started");
    // Only emit the initial "listening" state (and start chime) once the recorder has spawned so
    // first words aren't lost while PipeWire echo cancellation is starting up.
    if (this.ear.ready !== false && !announced) {
      announced = true;
      this.changed();
    }
    this.clearAutoListenTimer();
    if (opts?.autoListenTimeoutMs && opts.autoListenTimeoutMs > 0) {
      this.autoListenTimeoutCb = opts.onAutoListenTimeout ?? null;
      this.autoListenSpeechCb = opts.onAutoListenSpeech ?? null;
      this.autoListenTimer = setTimeout(() => {
        const cb = this.autoListenTimeoutCb;
        this.clearAutoListenTimer();
        if (this.epoch !== epoch || !this.ear) return;
        cb?.();
        this.stop();
      }, opts.autoListenTimeoutMs);
      this.autoListenTimer.unref?.();
    }
    return this.get();
  }

  /** Mutes or unmutes the microphone during a call; returns the updated state. */
  mute(on?: boolean): CallState {
    if (!this.ear) return this.get();
    const next = on ?? !this.muted;
    if (next === this.muted) return this.get();
    this.muted = next;
    if (this.muted) {
      this.clearInput();
      this.liveHeard = "";
      this.opts.voice.speaker.cancelPrepared?.();
      this.setDeaf(true);
      if (!this.busy) {
        this.phase = "listening";
        this.level = 0;
      }
    } else {
      const shouldListen = !this.busy || this.open || this.thinkingOpen;
      this.setDeaf(!shouldListen);
      // Muting cleared any fragment timer. The phone may send no more level events.
      void this.speakUp();
    }
    this.changed();
    return this.get();
  }

  /** Applies Voice settings changed mid-call: turning talk-back off silences Viby immediately. */
  syncSettings(): void {
    if (!this.ear) return;
    this.prepared = undefined;
    this.opts.voice.invalidateCache?.();
    const service = this.opts.service();
    const prevMode = this.mode;
    if (service) this.mode = service.getSettings().voice.talkOver;
    if (this.mode === "never") {
      this.open = false;
      this.thinkingOpen = false;
      this.pendingEchoUpgrade = false;
    } else if (prevMode !== "auto" && this.mode === "auto" && !this.ear.cancelsEcho) {
      if (this.busy) this.pendingEchoUpgrade = true;
      else this.upgradeEarToEchoCancel();
    }
    if (!this.muted) {
      const shouldListen = !this.busy || this.open || this.thinkingOpen;
      this.setDeaf(!shouldListen);
    }
    const voice = this.voiceFile(true);
    if (!voice) {
      this.opts.voice.speaker.cancelPrepared?.();
      this.opts.voice.speaker.unwarm?.();
      this.opts.voice.speaker.stop();
    } else {
      this.opts.voice.speaker.warm?.(voice);
    }
    this.changed();
  }

  stop(): void {
    if (!this.ear) return;
    this.ear.close();
    this.ear = null;
    this.end(null);
  }

  private clearInput(): void {
    this.inputEpoch++;
    this.prepared = undefined;
    this.clearFragment();
    this.queuedTexts = [];
    this.replacements = [];
    this.partialVocabulary = null;
  }

  private clearFragment(): void {
    clearTimeout(this.fragment?.wake);
    this.fragment = null;
  }

  private armFragmentTimer(fragment: { text: string; at: number; thread?: string; wake?: ReturnType<typeof setTimeout> }, delayMs: number): void {
    clearTimeout(fragment.wake);
    fragment.wake = setTimeout(() => {
      fragment.wake = undefined;
      if (this.fragment !== fragment) return;
      // Keep the fragment alive if the person already started speaking the continuation before expiry.
      if (this.phase === "hearing" || this.busy) return;
      this.clearFragment();
      if (this.liveHeard === fragment.text) {
        this.liveHeard = "";
        this.changed();
      }
      void this.speakUp();
    }, Math.max(0, delayMs));
    fragment.wake.unref?.();
  }

  /** The phone only reports speech transitions, so a queued note needs its own wake-up in a quiet room. */
  private waitingForContinuation(): boolean {
    const fragment = this.fragment;
    if (!fragment) return false;
    const remaining = fragment.at + FRAGMENT_MS - Date.now();
    if (remaining <= 0) {
      this.clearFragment();
      if (this.liveHeard === fragment.text) this.liveHeard = "";
      return false;
    }
    if (!fragment.wake) this.armFragmentTimer(fragment, remaining);
    return true;
  }

  private end(error: string | null): void {
    this.epoch += 1;
    this.clearAutoListenTimer();
    this.clearInput();
    this.busy = false;
    this.busyAt = 0;
    this.pending = [];
    this.spokenReports.clear();
    this.reportedTurnIds.clear();
    this.open = false;
    this.thinkingOpen = false;
    this.muted = false;
    this.earDeaf = false;
    this.hangingUp = false;
    this.lastSpokeInterrupted = false;
    this.echoHits = 0;
    this.liveHeard = "";
    this.peeking = false;
    this.speechStartedAt = 0;
    this.speechDurationMs = 0;
    this.cachedVoiceFile = undefined;
    this.pendingEchoUpgrade = false;
    this.opts.service()?.orchestratorCall(null);
    this.opts.service()?.orchestratorEarlySay?.(null);
    this.opts.voice.speaker.progress?.(null);
    this.opts.voice.speaker.cancelPrepared?.();
    this.error = error;
    this.phase = "listening";
    this.level = 0;
    // Hanging up cuts Viby off mid-sentence too, and lets the standby voice process go.
    this.opts.voice.speaker.unwarm?.();
    this.opts.voice.speaker.stop();
    this.opts.log.info(error ? `Call: ended, ${error}` : "Call: ended");
    this.changed();
  }

  /** Never display, plan or act on a tentative ending. Only answer() may use it. */
  private prepareWords(pcm: Buffer): void {
    const voice = this.opts.voice;
    if (this.peeking || !voice.prepareTranscript || this.prepared?.pcm === pcm) return;
    const service = this.opts.service();
    if (!service) return;
    this.partialVocabulary ??= this.vocabulary(service);
    this.prepared = {
      pcm,
      thread: service.orchestratorCallState?.().activeThreadId,
      result: voice.prepareTranscript(pcm, this.partialVocabulary).catch(() => null),
    };
  }

  /** Stream partial words while someone is mid-sentence when `whisper-server` or `sherpa-onnx` is warm. */
  private async peekWords(epoch: number): Promise<void> {
    if (this.peeking || this.busy || this.muted || !this.ear?.peek || !this.opts.voice.transcribeLive) return;
    const pcm = this.ear.peek();
    if (pcm.length < LIVE_PEEK_MIN_BYTES) return;
    const sec = pcm.length / BYTES_PER_SECOND;
    if (sec > LIVE_PEEK_MAX_SECONDS) return;
    const now = Date.now();
    const cadenceMs = Math.max(LIVE_PEEK_MIN_MS, Math.min(LIVE_PEEK_MAX_MS, Math.round(sec * 250)));
    if (now - this.lastPeekAt < cadenceMs) return;
    const service = this.opts.service();
    if (!service) return;
    const inputEpoch = this.inputEpoch;
    this.peeking = true;
    this.lastPeekAt = now;
    try {
      this.partialVocabulary ??= this.vocabulary(service);
      const text = await this.opts.voice.transcribeLive(pcm, this.partialVocabulary);
      if (epoch !== this.epoch || inputEpoch !== this.inputEpoch || this.busy || this.muted || this.phase !== "hearing") return;
      if (text && !phantom(text, sec) && text !== this.liveHeard) {
        this.liveHeard = text;
        this.opts.send(this.get());
      }
    } catch {
      // A partial transcript is optional. Final transcription still gets a chance.
    } finally {
      if (epoch === this.epoch) this.peeking = false;
    }
  }

  /**
   * Priority-ordered STT domain vocabulary:
   * 1) Active workspace + its files, copies, and running CLIs
   * 2) Open desktop window names (when computer use is enabled)
   * 3) Agents & engines
   * 4) Remaining workspaces & copies
   * 5) Routines & skills
   * 6) Recent tasks
   */
  private vocabulary(service: CallService): string {
    const workspaces = service.listWorkspaces().workspaces;
    const lookedId = this.opts.looking()?.workspaceId;
    const activeWorkspace = lookedId ? workspaces.find((item) => item.id === lookedId) : undefined;
    const remainingWorkspaces = activeWorkspace ? workspaces.filter((item) => item.id !== activeWorkspace.id) : workspaces;
    let files: string[] = [];
    if (activeWorkspace?.path) {
      try {
        files = fs.readdirSync(activeWorkspace.path).filter((name) => !name.startsWith(".")).slice(0, 25);
      } catch {
        /* folder unavailable */
      }
    }
    const copies = this.stateOf(service).copies ?? [];
    const activeCopies = activeWorkspace
      ? copies.filter((copy) => copy.workspaceId === activeWorkspace.id || copy.openedWorkspaceId === activeWorkspace.id)
      : [];
    const otherCopies = activeWorkspace
      ? copies.filter((copy) => copy.workspaceId !== activeWorkspace.id && copy.openedWorkspaceId !== activeWorkspace.id)
      : copies;
    const live = names(() => {
      const sessions = service.liveForView?.() ?? [];
      const active = activeWorkspace ? sessions.filter((s) => s.workspaceId === activeWorkspace.id) : sessions;
      const rest = activeWorkspace ? sessions.filter((s) => s.workspaceId !== activeWorkspace.id) : [];
      return [...active, ...rest].flatMap((s) => [s.title, ...(s.program ? [s.program] : [])]);
    });
    const computerUseOn = Boolean(service.getSettings().computerUse?.on);
    const windowNames = computerUseOn ? names(() => this.opts.openWindows?.() ?? []) : [];
    return vocabularyPrompt([
      "VibeForge",
      "Viby",
      ...(activeWorkspace ? [activeWorkspace.name] : []),
      ...activeCopies.map((copy) => copy.name),
      ...live,
      ...files,
      ...windowNames,
      ...names(() => service.listAgents().map((agent) => agent.name)),
      ...service.listEngines().map((engine) => engine.label),
      ...orchestratorVoiceWords(remainingWorkspaces.map((item) => item.name)),
      ...otherCopies.map((copy) => copy.name),
      ...names(() => service.listRoutines?.().map((routine) => routine.name) ?? []),
      ...names(() => service.listSkills?.().map((skill) => skill.name) ?? []),
      ...names(() => service.listTasks?.().slice(0, 15).map((task) => task.title) ?? []),
      "Omarchy",
      "Hyprland",
    ]);
  }

  /**
   * Viby's turn to do something: the microphone is not listened to until it is over (unless talking
   * over is on), and what Viby had to say by itself meanwhile is said at its end.
   */
  private async turn(work: (live: () => boolean) => Promise<void>): Promise<void> {
    const epoch = this.epoch;
    const live = () => epoch === this.epoch;
    this.busy = true;
    this.busyAt = Date.now();
    this.interrupted = false;
    this.stoppedByVoice = false;
    this.thinkingOpen = false;
    this.setDeaf(true);
    try {
      await work(live);
      // Talked over, the rest waits for the next quiet moment; asked to hang up, it isn't said.
      while (live() && this.pending.length && !this.interrupted && !this.hangingUp && !this.waitingForContinuation()) {
        await this.say(this.pending.shift() ?? "");
      }
      // A plan that asked to end the call while Viby was busy (saying "Going." after a spoken go, or
      // its own answer) ends it now that Viby has said its piece, unless someone talked over it.
      if (live() && this.hangingUp && !this.interrupted) {
        this.hangingUp = false;
        this.lastSpokeInterrupted = false;
        this.stop();
      }
    } catch (error) {
      const detail = describeError(error).split("\n")[0];
      this.opts.log.warn(`Call: ${detail}`);
      if (live() && !this.interrupted) {
        this.said = this.opts.words.coreText(detail);
        this.error = this.said;
        this.changed();
      }
    } finally {
      if (live()) {
        this.busy = false;
        this.thinkingOpen = false;
        if (this.pendingEchoUpgrade) this.upgradeEarToEchoCancel();
        const activeThread = this.opts.service()?.orchestratorCallState?.().activeThreadId;
        if (this.stoppedByVoice) {
          this.stoppedByVoice = false;
          this.queuedTexts = [];
          this.replacements = [];
          this.setDeaf(false);
          if (!this.muted) {
            void this.say(this.opts.words.say("call.cancelled")).finally(() => {
              if (live() && !this.busy) {
                this.setDeaf(false);
                this.move("listening");
              }
            });
          } else {
            this.move("listening");
          }
        } else {
          let nextText: { text: string; at: number; thread?: string } | null = null;
          while (this.queuedTexts.length > 0) {
            const candidate = this.queuedTexts.shift()!;
            if (!this.muted && candidate.thread === activeThread) {
              nextText = candidate;
              break;
            }
          }
          if (nextText) {
            void this.answerText(nextText.text, nextText.at, undefined);
          } else {
            let next: { pcm: Buffer; at: number; thread?: string } | null = null;
            while (this.replacements.length > 0) {
              const candidate = this.replacements.shift()!;
              if (!this.muted && candidate.thread === activeThread) {
                next = candidate;
                break;
              }
            }
            if (next) void this.answer(next.pcm, next.at);
            else {
              this.setDeaf(false);
              this.move("listening");
            }
          }
        }
      }
    }
  }

  private queueMidTaskSpeech(pcm: Buffer, heardAt: number, epoch: number, thread: string | undefined): void {
    this.midTaskChain = this.midTaskChain
      .then(() => this.handleMidTaskSpeech(pcm, heardAt, epoch, thread))
      .catch(() => undefined);
  }

  private async handleMidTaskSpeech(pcm: Buffer, heardAt: number, epoch: number, thread: string | undefined): Promise<void> {
    const service = this.opts.service();
    if (epoch !== this.epoch || !this.ear || !service || this.muted) return;
    if (thread !== service.orchestratorCallState?.().activeThreadId) return;
    if (!this.busy) {
      void this.answer(pcm, heardAt);
      return;
    }
    const vocabulary = this.partialVocabulary ?? this.vocabulary(service);
    const dictation = await this.opts.voice.transcribe(pcm, vocabulary, "call");
    const sttMeta = this.opts.voice.lastSttMetrics?.();
    this.lastSttMs = dictation.tookMs ?? sttMeta?.sttMs ?? this.lastSttMs;
    this.lastSttVia = sttMeta?.sttVia ?? this.lastSttVia;
    if (epoch !== this.epoch || !this.ear || this.muted) return;
    if (thread !== service.orchestratorCallState?.().activeThreadId) return;
    if (!dictation.text || phantom(dictation.text, dictation.seconds)) return;
    const recent = this.saidSince(speechBegan(heardAt, dictation.seconds, CALL_SILENCE_MS));
    if (recent.open && this.mode !== "always" && echoMatch(dictation.text, recent.open).echo) return;
    if (callWord(dictation.text) === "hangup") {
      this.interrupt();
      this.stop();
      return;
    }
    if (!this.busy) {
      void this.answerText(dictation.text, heardAt, dictation.seconds);
      return;
    }
    const intent = classifyMidTaskSpeech(dictation.text);
    this.opts.log.info(`Call: mid-task speech classified as ${intent}`);
    if (intent === "ignore") return;
    if (intent === "stop") {
      this.stoppedByVoice = true;
      this.interrupt();
      return;
    }
    if (intent === "correction") {
      this.queuedTexts = [{ text: dictation.text, at: heardAt, thread }];
      this.interrupt();
      return;
    }
    // Comment or follow-up: keep the active task running and steer it on the next round, or queue it right after.
    const steered = service.orchestratorSteer?.(dictation.text) ?? false;
    if (!steered && this.queuedTexts.length < MAX_REPLACEMENTS) {
      this.queuedTexts.push({ text: dictation.text, at: heardAt, thread });
    }
  }

  private async answerText(rawText: string, heardAt = Date.now(), seconds = 1): Promise<void> {
    const service = this.opts.service();
    if (this.busy || !this.ear || !service || this.muted) return;
    this.error = null;
    const inputEpoch = ++this.inputEpoch;
    const thread = service.orchestratorCallState?.().activeThreadId;
    const sameInput = () => inputEpoch === this.inputEpoch && thread === service.orchestratorCallState?.().activeThreadId;
    await this.turn(async (live) => {
      await this.processSpoken(service, { text: rawText, seconds }, heardAt, live, sameInput, true);
    });
  }

  private async answer(pcm: Buffer, heardAt = Date.now()): Promise<void> {
    const service = this.opts.service();
    if (this.busy || !this.ear || !service || this.muted) return;
    this.error = null;
    const inputEpoch = ++this.inputEpoch;
    const thread = service.orchestratorCallState?.().activeThreadId;
    const sameInput = () => inputEpoch === this.inputEpoch && thread === service.orchestratorCallState?.().activeThreadId;
    await this.turn(async (live) => {
      this.move("transcribing");
      const vocabulary = this.partialVocabulary ?? this.vocabulary(service);
      this.partialVocabulary = null;
      const pending = this.prepared;
      this.prepared = undefined;
      const ready = pending?.pcm === pcm && pending.thread === thread ? await pending.result : null;
      if (!live() || this.muted || !sameInput()) return;
      const dictation = ready ?? await this.opts.voice.transcribe(pcm, vocabulary, "call");
      const sttMeta = this.opts.voice.lastSttMetrics?.();
      this.lastSttMs = dictation.tookMs ?? sttMeta?.sttMs ?? this.lastSttMs;
      this.lastSttVia = ready?.sttVia ?? sttMeta?.sttVia ?? this.lastSttVia;
      if (!live() || this.muted || !sameInput()) return;
      await this.processSpoken(service, dictation, heardAt, live, sameInput, false);
    });
  }

  private async processSpoken(
    service: CallService,
    dictation: { text: string; seconds: number },
    heardAt: number,
    live: () => boolean,
    sameInput: () => boolean,
    skipEcho: boolean,
  ): Promise<void> {
      const thread = service.orchestratorCallState?.().activeThreadId;
      this.liveHeard = "";
      if (!dictation.text || phantom(dictation.text, dictation.seconds)) return;
      // Begun while Viby was still speaking: its own words coming back are not the person's.
      // Use the crisp short silence window when Viby was not barged in on so immediate replies aren't clipped into echo.
      const silenceMs = !this.lastSpokeInterrupted
        ? this.waiting && dictation.seconds <= 1.6
          ? 420
          : dictation.seconds <= 1.2
            ? 450
            : dictation.seconds <= 2.5
              ? 580
              : CALL_SILENCE_MS
        : CALL_SILENCE_MS;
      const recent = this.saidSince(speechBegan(heardAt, dictation.seconds, silenceMs));
      const over = skipEcho ? "" : recent.open;
      if (over && this.mode !== "always") {
        const match = echoMatch(dictation.text, over);
        if (match.echo) {
          this.echoHits += 1;
          this.opts.log.warn(`Call: heard Viby's own voice (${match.words} word${match.words === 1 ? "" : "s"}), not passed on`);
          if (match.contentWords >= 3 || (match.maxRun >= 3 && match.contentWords >= 2) || this.echoHits >= 2) {
            this.heardItself = true;
          }
          return;
        }
      } else if (!skipEcho && recent.reverb && this.mode !== "always") {
        // Lingering room reverb right after closed-mic speech: reject clear multi-word echoes without dropping 1-word replies ("Go.").
        const match = echoMatch(dictation.text, recent.reverb);
        if (match.echo && (match.contentWords >= 2 || match.maxRun >= 3)) {
          this.opts.log.warn(`Call: dropped lingering speaker echo (${match.words} words)`);
          return;
        }
      }
      this.echoHits = 0;
      const word = callWord(dictation.text);
      const state = this.stateOf(service);
      const fragment = this.fragment;
      this.clearFragment();
      const joining =
        fragment &&
        fragment.thread === state.activeThreadId &&
        speechBegan(heardAt, dictation.seconds) - fragment.at < FRAGMENT_MS;
      if (joining && (word === "cancel" || /^(?:scratch that|start over|never mind|forget that)[.!?…\s]*$/i.test(dictation.text.trim()))) {
        this.liveHeard = "";
        await this.say(this.opts.words.say("call.cancelled"));
        return;
      }
      const text = joining && !word ? joinSpeech(fragment.text, dictation.text) : dictation.text;
      this.heard = text;
      // Never let a fragment, a continuation, or a bare "go" mid-thought approve an older card.
      if (joining && word && word !== "hangup") return;
      if (!word && unfinishedSpeech(text) && (!waitingPlan(state.turns) || !/^use .+/i.test(text))) {
        if (text.length <= 2000) {
          const held = { text, at: heardAt, thread: state.activeThreadId };
          this.fragment = held;
          this.liveHeard = text;
          this.armFragmentTimer(held, FRAGMENT_MS);
        }
        this.said = this.opts.words.say("call.state.listening");
        return;
      }
      if (word === "hangup") {
        if (text.trim().split(/\s+/).length >= 4) {
          await this.say(this.opts.words.say("call.bye"));
          if (!live() || this.interrupted) return;
        }
        this.stop();
        return;
      }
      const plan = word ? waitingPlan(state.turns) : null;
      // Only asked Viby to stop talking, which talking over it did; or answered a plan that isn't there.
      if (word === "hush" || (over && word && !plan)) return;
      if (plan && word === "go") {
        const binding = spokenGo(plan, text, { over: Boolean(over), began: speechBegan(heardAt, dictation.seconds, silenceMs) });
        if (binding === "again") {
          // Begun before this card was up, or a "mhm" said over Viby: it wasn't a go to this plan (M-19).
          this.opts.log.info("Call: a go begun before the plan was shown, or a backchannel over Viby, not taken");
          await this.say(this.opts.words.say("call.goAgain"));
          return;
        }
        if (binding === "check") {
          // Only a "mhm" or an "okay": Viby decides as the box does, with what is here now. A plan
          // with a risky step keeps waiting for a go said on purpose.
          const held = this.opts.words.say(CONFIRMED_KEY.risky);
          if (service.orchestratorQuickAct) {
            const acted = await service.orchestratorQuickAct(text, this.opts.looking(), { going: this.opts.words.say("call.going"), held, cancelled: this.opts.words.say("call.cancelled") });
            if (!live() || !sameInput()) return;
            if (acted.handled) {
              if (acted.reply) await this.say(acted.reply);
              return;
            }
          }
          if (classifyPlanRisk(plan.steps ?? [], null) === "high") {
            await this.say(held);
            return;
          }
        }
        // The plan runs on its card as if Go were pressed; once it completes asynchronously,
        // speak its verified completion or partial-failure report without double-speaking.
        const beforeText = plan.text;
        const beforeCount = state.turns.length;
        const runEpoch = this.epoch;
        const runThread = thread;
        void Promise.resolve(service.orchestratorRun(plan.id))
          .then(() => this.onPlanRunFinished(service, plan.id, beforeText, beforeCount, runEpoch, runThread))
          .catch((error: unknown) => this.opts.log.warn(`Call: the plan did not run: ${describeError(error)}`));
        await this.say(this.opts.words.say("call.going"));
        return;
      }
      if (plan && word === "cancel") {
        service.orchestratorCancel(plan.id);
        await this.say(this.opts.words.say("call.cancelled"));
        return;
      }
      if (service.orchestratorQuickAct && !(word && !plan)) {
        const acted = await service.orchestratorQuickAct(text, this.opts.looking(), {
          going: this.opts.words.say("call.going"),
          cancelled: this.opts.words.say("call.cancelled"),
          opened: (name) => this.opts.words.say("call.opened", { name }),
        });
        if (!live() || !sameInput()) return;
        if (acted.handled) {
          if (acted.reply) await this.say(acted.reply);
          return;
        }
      }
      const navTarget = !service.orchestratorQuickAct && service.orchestratorQuickShow ? quickNav(text) : null;
      if (navTarget && service.orchestratorQuickShow) {
        const shown = await service.orchestratorQuickShow(navTarget, text, (name) => this.opts.words.say("call.opened", { name }));
        if (!live()) return;
        if (shown) {
          await this.say(shown);
          return;
        }
      }
      this.hangingUp = false;
      this.lastSpokeInterrupted = false;
      this.thinkingOpen = this.canTalkOver() && !this.muted;
      if (this.thinkingOpen) this.setDeaf(false);
      this.move("thinking");
      await service.orchestratorAsk(text, this.opts.looking());
      this.thinkingOpen = false;
      const unconsumed = service.orchestratorDrainFollowUps?.() ?? [];
      for (const note of unconsumed) {
        if (this.queuedTexts.length < MAX_REPLACEMENTS) {
          this.queuedTexts.push({ text: note, at: Date.now(), thread });
        }
      }
      if (!live() || this.interrupted || !sameInput()) {
        this.opts.voice.speaker.cancelPrepared?.();
        return;
      }
      // No answer: it was stopped from its card or the call's own bar.
      const turn = answerTo(this.stateOf(service).turns);
      const problemLine = this.opts.words.say("call.problem");
      if (turn?.plan === "done" && this.pending.includes(problemLine)) {
        if (turn.text.trim()) {
          // Prefer the specific plain-language partial-failure/error explanation over generic "That went wrong."
          this.pending = this.pending.filter((line) => line !== problemLine);
        } else {
          this.opts.voice.speaker.cancelPrepared?.();
          return;
        }
      }
      if (turn) {
        let line = spokenAnswer(turn, {
          going: this.opts.words.say("call.going"),
          sayGo: this.opts.words.say("call.sayGo"),
          planReady: this.opts.words.say("call.planReady"),
          problem: this.opts.words.say("call.problem"),
          confirmed: (why) => this.opts.words.say(CONFIRMED_KEY[why]),
        });
        // Substantial multi-step auto-running plans get a crisp natural acknowledgment while they run;
        // the verified completion report is delivered once execution finishes.
        if (turn.plan === "running" && (turn.steps?.length ?? 0) >= 2 && turn.steps?.some((s) => s.state !== "done")) {
          const ack = buildAcknowledgmentText(turn.steps ?? []);
          if (ack) line = ack;
        }
        const cleanLine = speakable(sanitizeForSpeech(line), "full");
        if (cleanLine) {
          this.pending = this.pending.filter((item) => item.toLowerCase() !== cleanLine.toLowerCase());
          if (turn.plan === "done" || !turn.plan) {
            this.rememberSpokenReport(cleanLine, turn.id);
          }
        }
        await this.say(line);
      } else this.opts.voice.speaker.cancelPrepared?.();
  }

  private rememberSpokenReport(cleanLine: string, turnId?: string): void {
    if (this.spokenReports.size >= 64) {
      const oldest = this.spokenReports.values().next().value;
      if (oldest) this.spokenReports.delete(oldest);
    }
    this.spokenReports.add(`${turnId ?? ""}\0${cleanLine.toLowerCase()}`);
    if (turnId) {
      if (this.reportedTurnIds.size >= 64) {
        const oldestId = this.reportedTurnIds.values().next().value;
        if (oldestId) this.reportedTurnIds.delete(oldestId);
      }
      this.reportedTurnIds.add(turnId);
    }
  }

  private queueReport(rawText: string, turnId?: string): void {
    const clean = speakable(sanitizeForSpeech(rawText), "full");
    if (!clean) return;
    if (turnId && this.reportedTurnIds.has(turnId)) return;
    if (this.spokenReports.has(`${turnId ?? ""}\0${clean.toLowerCase()}`)) return;
    if (this.pending.some((item) => item.toLowerCase() === clean.toLowerCase())) return;
    // A concrete completion or partial-failure report supersedes any generic "That went wrong." line.
    const problemLine = this.opts.words.say("call.problem");
    this.pending = this.pending.filter((line) => line !== problemLine);
    this.rememberSpokenReport(clean, turnId);
    this.pending.push(clean);
    void this.speakUp();
  }

  private onPlanRunFinished(
    service: CallService,
    planId: string,
    beforeText: string,
    beforeCount: number,
    runEpoch: number,
    runThread: string | undefined,
  ): void {
    if (runEpoch !== this.epoch || !this.ear || this.hangingUp) return;
    if (runThread !== service.orchestratorCallState?.().activeThreadId) return;
    const turns = this.stateOf(service).turns;
    const planIndex = turns.findIndex((item) => item.id === planId);
    const afterPlan = planIndex >= 0 ? turns.slice(planIndex + 1) : turns.slice(beforeCount);
    const continuation = [...afterPlan].reverse().find((item) => item.from === "vibeforge" && !isAside(item));
    if (continuation) {
      if (this.reportedTurnIds.has(continuation.id)) return;
      const line = spokenAnswer(continuation, {
        going: this.opts.words.say("call.going"),
        sayGo: this.opts.words.say("call.sayGo"),
        planReady: this.opts.words.say("call.planReady"),
        problem: this.opts.words.say("call.problem"),
        confirmed: (why) => this.opts.words.say(CONFIRMED_KEY[why]),
      });
      if (line) this.queueReport(line, continuation.id);
      return;
    }
    const completed = planIndex >= 0 ? turns[planIndex] : null;
    if (!completed || completed.plan !== "done" || this.reportedTurnIds.has(completed.id)) return;
    const steps = completed.steps ?? [];
    const hasIssues = steps.some((step) => step.state === "failed" || step.state === "skipped");
    const textChanged = completed.text.trim() !== "" && completed.text.trim() !== beforeText.trim();
    if (!steps.length && !textChanged) return;
    if (textChanged && !hasIssues) {
      this.queueReport(completed.text, completed.id);
      return;
    }
    const built = buildVerifiedExecutionReport({
      steps,
      checks: completed.checks,
      plannerSay: textChanged ? completed.text : "",
      fixFirst: this.opts.words.say("call.problem"),
    });
    const line = built.spoken || built.text || (hasIssues ? this.opts.words.say("call.problem") : "");
    if (line) this.queueReport(line, completed.id);
  }

  /** Viby has something to say that nobody asked for just now: a CLI ended its turn, a multi-step plan finished, an answer was fetched to read out, or a plan asked to end the call. */
  private hear(word: VibyWord): void {
    if (!this.ear) return;
    if (word.kind === "hangup") {
      if (this.busy) {
        this.hangingUp = true;
      } else {
        this.stop();
      }
      return;
    }
    if (word.kind === "report") {
      this.queueReport(word.text, word.turnId);
      return;
    }
    const { words } = this.opts;
    if (word.kind === "problem") {
      this.pending.push(words.say("call.problem"));
      void this.speakUp();
      return;
    }
    const line = spokenWord(
      word,
      {
        finished: (who) => words.say("orch.note.finished", who),
        ended: (who) => words.say("orch.note.ended", who),
        waiting: (who) => words.say("orch.note.waiting", who),
        question: (who) => words.say("orch.crew.question", who),
        status: (who) => words.say("orch.crew.status", who),
        says: (reply) => words.say("call.itSays", { reply }),
        changes: (summary) => words.coreText(summary),
        background: (count) => words.count("doing.background", count),
        more: words.say("call.readMore"),
        fromScreen: words.say("call.readScreen"),
      },
      this.voiceFile() === null,
    );
    if (!line) return;
    this.pending.push(line);
    void this.speakUp();
  }

  /** Says what is waiting to be said, once nobody is talking: not over the person, nor into their dictation. */
  private async speakUp(): Promise<void> {
    if (this.busy || !this.ear || !this.pending.length || this.phase !== "listening" || this.opts.voice.dictating) return;
    if (this.waitingForContinuation()) return;
    await this.turn(async () => undefined);
  }

  /** The person started talking while Viby was thinking or speaking: it stops and listens. */
  private interrupt(): void {
    this.interrupted = true;
    this.hangingUp = false;
    this.lastSpokeInterrupted = false;
    this.opts.log.info("Call: talked over, Viby stopped");
    if (this.phase === "thinking") this.opts.service()?.orchestratorStopThinking?.(true);
    this.opts.voice.speaker.cancelPrepared?.();
    this.opts.voice.speaker.stop();
  }

  /** What Viby was saying at or after `since` (a time in ms), split into open-mic speech vs closed-mic reverb. */
  private saidSince(since: number): { open: string; reverb: string } {
    const now = Date.now();
    this.spokenLately = this.spokenLately.filter((item) => now - item.until < SPOKEN_KEEP_MS);
    const open = this.spokenLately
      .filter((item) => item.open && item.until > since)
      .map((item) => item.line)
      .join(" ");
    const reverb = this.spokenLately
      .filter((item) => !item.open && item.until > since)
      .map((item) => item.line)
      .join(" ");
    return { open, reverb };
  }

  /** Viby says it: aloud when there is a voice to say it in, and on the call's bar either way. */
  private async say(text: string): Promise<void> {
    const line = speakable(sanitizeForSpeech(text), "full");
    this.said = line;
    const voice = this.voiceFile();
    if (!line || !voice) {
      this.opts.voice.speaker.cancelPrepared?.();
      this.changed();
      return;
    }
    // Two quiet minutes let the standby voice go; it is a call still, so it comes back (and stays warm).
    this.opts.voice.speaker.warm?.(voice);
    const epoch = this.epoch;
    // Where Viby can't hear itself, the microphone stays open and talking over it stops it.
    this.open = this.canTalkOver() && !this.muted;
    this.speakingAt = Date.now();
    this.setDeaf(!this.open);
    this.move("speaking");
    // Record both open-mic speech and closed-mic speech (briefly, for lingering room reverb) with acoustic tail.
    const spoke = { line, from: Date.now(), until: Number.POSITIVE_INFINITY, open: this.open };
    this.spokenLately.push(spoke);
    try {
      await this.opts.voice.speaker.speak(line, voice);
    } finally {
      spoke.until = Date.now() + ACOUSTIC_TAIL_MS;
      this.lastSpokeInterrupted = this.interrupted;
      this.speechStartedAt = 0;
      this.speechDurationMs = 0;
    }
    if (epoch !== this.epoch) return;
    const open = this.open;
    this.open = false;
    if (this.interrupted) return;
    // The microphone was closed: the room rings on for a moment before it opens. Open, it hears that anyway.
    if (!open) await new Promise((resolve) => setTimeout(resolve, this.opts.afterSpeechMs ?? AFTER_SPEECH_MS));
  }

  dispose(): void {
    this.stop();
  }
}

/** Words for whisper from a list that may not be readable just now (its view says so): none from it then. */
function names(read: () => string[]): string[] {
  try {
    return read();
  } catch {
    return [];
  }
}
