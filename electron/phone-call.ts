import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { PHONE_SAY_MAX, playMs, wavOf, type PhoneCallState } from "../src/core/companion-call.js";
import { describeError, type LogFile } from "../src/core/log.js";
import type { MainText } from "../src/core/main-text.js";
import { voiceRate, type Player } from "../src/core/voice.js";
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

/**
 * A call with Viby from the phone. It is the desktop's own call (call.ts: go and cancel said aloud,
 * "hang up", Viby speaking up when a CLI finishes), with the phone as its microphone and speaker:
 * the phone listens, finds where each thing said ends and sends it here to be heard; Viby's answers
 * are spoken by Piper here and handed to the phone to play. One side talks at a time.
 */
export class PhoneLine {
  private readonly call: Call;
  private events: EarEvents | null = null;
  private deaf = false;
  private playing: { id: string; wav: Buffer; done: () => void; timer: NodeJS.Timeout } | null = null;
  private seenAt = 0;
  private watch: NodeJS.Timeout | null = null;

  constructor(
    private readonly opts: {
      voice: Pick<Voice, "transcribe" | "voiceFor" | "speaker">;
      service: ConstructorParameters<typeof Call>[0]["service"];
      words: Pick<MainText, "say" | "coreText">;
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
    return {
      on: state.on,
      phase: state.phase,
      heard: state.heard,
      said: state.said,
      waiting: state.waiting,
      muted: Boolean(state.muted),
      deaf: state.on && (this.deaf || Boolean(state.muted)),
      audio: this.playing?.id ?? null,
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
    this.playing?.done();
  }

  private async speak(text: string, file: string): Promise<void> {
    this.hush();
    const piper = this.opts.voice.speaker.piper();
    if (!piper || !this.events) return;
    let spoken: Spoken;
    try {
      spoken = await (this.opts.synth ?? synthesize)(piper, file, text.slice(0, PHONE_SAY_MAX));
    } catch (error) {
      this.opts.log.warn(`Call: Piper could not speak for the phone: ${describeError(error)}`);
      return;
    }
    if (!this.events || !spoken.pcm.length) return;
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
