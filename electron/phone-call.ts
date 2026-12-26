import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { PHONE_SAY_MAX, playMs, wavOf, type PhoneCallState } from "../src/core/companion-call.js";
import { describeError, type LogFile } from "../src/core/log.js";
import type { MainText } from "../src/core/main-text.js";
import { splitForSpeech } from "../src/core/replies.js";
import { sanitizeForSpeech } from "../src/core/service/orchestrator-report.js";
import { voiceRate, type Player } from "../src/core/voice.js";
import { countObjectiveItems, type VibyObjective } from "../src/shared/orchestrator-objective.js";
import { Call, type CallVoice } from "./call.js";
import type { EarEvents, Voice } from "./voice.js";

/** A phone that stops asking for this long has gone (locked, closed, out of reach): its call ends. */
export const PHONE_GONE_MS = 20_000;
/** A line the phone never says it has played is let go of this long after it would have ended. */
const PLAY_SPARE_MS = 15_000;
const SYNTH_TIMEOUT_MS = 30_000;
const WATCH_MS = 5_000;

/** The phone plays what it is handed: nothing is played on the computer. */
const PHONE_PLAYER: Player = { label: "phone", argv: () => [] };

export interface Spoken {
  pcm: Buffer;
  rate: number;
}

type Synth = (piper: string, voice: string, text: string) => Promise<Spoken>;

interface StandbyPhonePiper {
  child: ChildProcess;
  voice: string;
  stderr: string;
  dead: boolean;
}

const isAlive = (child: ChildProcess | null | undefined): boolean =>
  Boolean(child && child.exitCode === null && child.signalCode === null);

/**
 * A call with Viby from the phone. It is the desktop's own call (call.ts: go and cancel said aloud,
 * "hang up", Viby speaking up when a CLI finishes), with the phone as its microphone and speaker:
 * the phone listens, finds where each thing said ends and sends it here to be heard; Viby's answers
 * are spoken by Piper here (using a warm standby Piper + chunked sentence delivery) and handed to
 * the phone to play. One side talks at a time.
 */
export class PhoneLine {
  private readonly call: Call;
  private events: EarEvents | null = null;
  private deaf = false;
  private playing: { id: string; wav: Buffer; done: () => void; timer: NodeJS.Timeout } | null = null;
  private seenAt = 0;
  private watch: NodeJS.Timeout | null = null;
  private standby: StandbyPhonePiper | null = null;
  private readonly rates = new Map<string, number>();
  private speakGen = 0;

  constructor(
    private readonly opts: {
      voice: Pick<Voice, "transcribe" | "voiceFor" | "speaker">;
      service: ConstructorParameters<typeof Call>[0]["service"];
      words: Pick<MainText, "say" | "count" | "coreText">;
      log: LogFile;
      /** A call is on at the computer itself: the phone can't start one too. */
      busyAtDesk: () => boolean;
      synth?: Synth;
      afterSpeechMs?: number;
    },
  ) {
    const voice: CallVoice = {
      openEar: (events) => {
        this.events = events;
        this.deaf = false;
        return {
          deaf: (on) => {
            this.deaf = on;
          },
          close: () => {
            this.events = null;
          },
          // The phone finds where speech ends by loudness; talking over Viby isn't offered on it.
          detects: false,
          cancelsEcho: false,
        };
      },
      transcribe: (pcm, prompt, source) => opts.voice.transcribe(pcm, prompt, source),
      voiceFor: () => opts.voice.voiceFor(),
      dictating: false,
      speaker: {
        piper: () => opts.voice.speaker.piper(),
        player: () => PHONE_PLAYER,
        speak: (text, file) => this.speak(text, file),
        stop: () => this.hush(),
        warm: (file) => this.warmStandby(file),
        unwarm: () => this.dropStandby(),
      },
    };
    this.call = new Call({ voice, service: opts.service, looking: () => null, words: opts.words, log: opts.log, send: () => undefined, afterSpeechMs: opts.afterSpeechMs });
  }

  /** Viby's answers can be spoken for the phone: Piper and a voice are here, and talk-back isn't off. */
  canTalk(): boolean {
    if (this.opts.service()?.getSettings().voice.talkBack === false) return false;
    return Boolean(this.opts.voice.speaker.piper() && this.opts.voice.voiceFor());
  }

  get on(): boolean {
    return this.call.get().on;
  }

  start(): PhoneCallState {
    if (!this.on && this.opts.busyAtDesk()) throw new Error("A call with Viby is already on at the computer.");
    this.seenAt = Date.now();
    this.call.start();
    if (!this.watch) {
      this.watch = setInterval(() => {
        if (this.on && Date.now() - this.seenAt > PHONE_GONE_MS) {
          this.opts.log.info("Call: the phone stopped asking, call ended");
          this.stop();
        }
      }, WATCH_MS);
      this.watch.unref();
    }
    return this.view();
  }

  /** The call as the phone sees it. Asking counts as the phone still being there. */
  view(): PhoneCallState {
    this.seenAt = Date.now();
    const state = this.call.get();
    const orch = this.opts.service()?.orchestratorView();
    const activity = orch?.activity?.label || objectiveActivityLabel(orch?.objective);
    return {
      on: state.on,
      phase: state.phase,
      heard: state.heard,
      said: state.said,
      waiting: state.waiting,
      muted: Boolean(state.muted),
      deaf: state.on && (this.deaf || Boolean(state.muted)),
      audio: this.playing?.id ?? null,
      ...(activity ? { activity } : {}),
      error: state.error,
    };
  }

  /** One thing said on the phone (16 kHz mono s16le). Dropped while Viby has the turn. */
  heard(pcm: Buffer): void {
    this.seenAt = Date.now();
    if (!this.events || this.deaf) return;
    this.events.heard(pcm);
  }

  /** The person started or stopped speaking: Viby doesn't speak up by itself over them. */
  hearing(on: boolean): void {
    this.seenAt = Date.now();
    this.events?.level(on ? 0.6 : 0, on, 0);
  }

  mute(on: boolean): PhoneCallState {
    this.call.mute(on);
    return this.view();
  }

  stop(): void {
    this.call.stop();
    this.hush();
    this.dropStandby();
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
  }

  /** What the phone is to play, while it is the line on turn. */
  audio(id: string): Buffer | null {
    this.seenAt = Date.now();
    return this.playing?.id === id ? this.playing.wav : null;
  }

  /** The phone has played it (or the person cut it short): the call goes on. */
  played(id: string): void {
    this.seenAt = Date.now();
    if (this.playing?.id === id) this.playing.done();
  }

  private hush(): void {
    this.speakGen += 1;
    this.playing?.done();
  }

  private readVoiceRate(voice: string): number {
    const cached = this.rates.get(voice);
    if (cached !== undefined) return cached;
    let rate = 22_050;
    try {
      rate = voiceRate(JSON.parse(fs.readFileSync(`${voice}.json`, "utf8")));
    } catch {
      /* Piper's usual rate */
    }
    this.rates.set(voice, rate);
    return rate;
  }

  private warmStandby(voice: string): void {
    if (this.opts.synth || !voice) return;
    const piper = this.opts.voice.speaker.piper();
    if (!piper) return;
    if (this.standby && this.standby.voice === voice && !this.standby.dead && isAlive(this.standby.child)) return;
    this.dropStandby();
    const child = spawn(piper, ["-m", voice, "--output-raw", "--sentence-silence", "0.25"], { stdio: ["pipe", "pipe", "pipe"] });
    const entry: StandbyPhonePiper = { child, voice, stderr: "", dead: false };
    child.stderr?.on("data", (data: Buffer) => {
      entry.stderr = (entry.stderr + data.toString()).slice(-2000);
    });
    child.stdin?.on("error", () => undefined);
    child.on("error", () => {
      entry.dead = true;
    });
    child.on("close", () => {
      entry.dead = true;
      if (this.standby === entry) this.standby = null;
    });
    this.standby = entry;
  }

  private dropStandby(): void {
    const entry = this.standby;
    this.standby = null;
    if (entry && !entry.dead && isAlive(entry.child)) entry.child.kill("SIGTERM");
  }

  private synthesizeWithStandby(piper: string, voice: string, text: string): Promise<Spoken> {
    if (this.opts.synth) return this.opts.synth(piper, voice, text);
    const rate = this.readVoiceRate(voice);
    const ready = this.standby;
    let child: ChildProcess;
    let getStderr: () => string;
    if (ready && ready.voice === voice && !ready.dead && isAlive(ready.child)) {
      this.standby = null;
      child = ready.child;
      getStderr = () => ready.stderr;
    } else {
      this.dropStandby();
      child = spawn(piper, ["-m", voice, "--output-raw", "--sentence-silence", "0.25"], { stdio: ["pipe", "pipe", "pipe"] });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-2000);
      });
      child.stdin?.on("error", () => undefined);
      getStderr = () => stderr;
    }
    return new Promise<Spoken>((resolve, reject) => {
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => child.kill("SIGKILL"), SYNTH_TIMEOUT_MS);
      child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) resolve({ pcm: Buffer.concat(chunks), rate });
        else reject(new Error(`piper exited with ${code}: ${getStderr().trim().split("\n").at(-1) ?? ""}`));
      });
      child.stdin?.end(`${text.replace(/\s*\n\s*/g, " ").trim()}\n`);
    });
  }

  private async speak(text: string, file: string): Promise<void> {
    this.hush();
    const gen = this.speakGen;
    const piper = this.opts.voice.speaker.piper();
    if (!piper || !this.events) return;
    const clean = boundPhoneSpeech(sanitizeForSpeech(text), PHONE_SAY_MAX);
    const chunks = splitForSpeech(clean);
    if (!chunks.length) return;

    let nextSynth: Promise<Spoken | null> = this.synthesizeWithStandby(piper, file, chunks[0]).catch((error) => {
      this.opts.log.warn(`Call: Piper could not speak for the phone: ${describeError(error)}`);
      return null;
    });

    for (let i = 0; i < chunks.length; i += 1) {
      const spoken = await nextSynth;
      if (gen !== this.speakGen || !this.events) return;
      if (!spoken || !spoken.pcm.length) {
        if (i + 1 < chunks.length) {
          nextSynth = this.synthesizeWithStandby(piper, file, chunks[i + 1]).catch((error) => {
            this.opts.log.warn(`Call: Piper could not speak for the phone: ${describeError(error)}`);
            return null;
          });
          continue;
        }
        return;
      }
      // Look ahead: synthesize sentence chunk i+1 in parallel while the phone plays chunk i.
      if (i + 1 < chunks.length) {
        nextSynth = this.synthesizeWithStandby(piper, file, chunks[i + 1]).catch((error) => {
          this.opts.log.warn(`Call: Piper could not speak for the phone: ${describeError(error)}`);
          return null;
        });
      }
      const id = randomUUID();
      await new Promise<void>((resolve) => {
        const done = () => {
          if (this.playing?.id === id) {
            clearTimeout(this.playing.timer);
            this.playing = null;
          }
          resolve();
        };
        const timer = setTimeout(done, playMs(spoken.pcm.length, spoken.rate) + PLAY_SPARE_MS);
        timer.unref();
        this.playing = { id, wav: wavOf(spoken.pcm, spoken.rate), done, timer };
      });
      if (gen !== this.speakGen || !this.events) return;
    }
    if (this.events) this.warmStandby(file);
  }

  dispose(): void {
    this.stop();
  }
}

/** Piper speaks `text` into memory, as raw 16-bit audio at the voice's own rate. Nothing is written to disk. */
export function synthesize(piper: string, voice: string, text: string): Promise<Spoken> {
  let rate = 22_050;
  try {
    rate = voiceRate(JSON.parse(fs.readFileSync(`${voice}.json`, "utf8")));
  } catch {
    /* Piper's usual rate */
  }
  return new Promise((resolve, reject) => {
    const child = spawn(piper, ["-m", voice, "--output-raw", "--sentence-silence", "0.25"], { stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), SYNTH_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ pcm: Buffer.concat(chunks), rate });
      else reject(new Error(`piper exited with ${code}: ${stderr.trim().split("\n").at(-1) ?? ""}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(`${text.replace(/\s*\n\s*/g, " ").trim()}\n`);
  });
}

function objectiveActivityLabel(objective: VibyObjective | null | undefined): string | undefined {
  if (!objective || (objective.status !== "running" && objective.status !== "waiting_approval")) return undefined;
  const active = objective.items.find((item) => item.state === "running");
  if (active?.label) return sanitizeForSpeech(active.label) || undefined;
  const counts = countObjectiveItems(objective);
  if (counts.total === 0) return undefined;
  const parts: string[] = [];
  if (counts.verified > 0) parts.push(`${counts.verified} verified`);
  if (counts.started > 0) parts.push(`${counts.started} running`);
  const left = counts.pending + counts.running;
  if (left > 0) parts.push(`${left} left`);
  return parts.length ? parts.join(" · ") : undefined;
}

function boundPhoneSpeech(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const cut = trimmed.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1).trim();
  const space = cut.lastIndexOf(" ");
  return space > max * 0.5 ? cut.slice(0, space).trim() : cut.trim();
}
