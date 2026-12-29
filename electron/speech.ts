import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { describeError, type LogFile } from "../src/core/log.js";
import { splitForSpeech } from "../src/core/replies.js";
import { findPiper, planPlayer, voiceRate, type Player } from "../src/core/voice.js";

export interface SpeechProgress {
  text: string;
  startedAt: number;
  durationMs: number;
}

export interface SpeakerMetrics {
  ttsFirstAudioMs: number | null;
}

interface Utterance {
  text: string;
  voice: string;
  requestedAt: number;
  resolve: () => void;
}

interface StandbyPiper {
  piper: ChildProcess;
  voice: string;
  stderr: string;
  dead: boolean;
}

interface BufferedSynth {
  text: string;
  voice: string;
  rate: number;
  synth: ChildProcess;
  getStderr: () => string;
  chunks: Buffer[];
  bytes: number;
  done: boolean;
  onData: (() => void) | null;
  onEnd: (() => void) | null;
  item?: Utterance;
}

interface PersistentPlayer {
  child: ChildProcess;
  rate: number;
  label: string;
  draining: boolean;
  ended: boolean;
  chars: number;
  resolvers: Array<() => void>;
  safety: NodeJS.Timeout | null;
}

const WARM_IDLE_MS = 2 * 60 * 1000;
const MAX_CONCURRENT_PIPERS = 2;

const isAlive = (child: ChildProcess | null | undefined): boolean =>
  Boolean(child && child.exitCode === null && child.signalCode === null);

/**
 * Speaks with Piper: text in on stdin, raw audio out into pw-play (or paplay, or aplay). One thing
 * at a time, in order; `stop` silences the current one and drops the rest. Nothing is written to disk.
 *
 * Consecutive chunks share one persistent audio player process (for PipeWire/Pulse/ALSA) to avoid
 * inter-sentence setup gaps, and concurrent Piper processes are capped at 2 so CPU stays focused on
 * time-to-first-audio. `prepare()` lets a caller pre-synthesize an early `"say"` string in memory
 * while the rest of a plan finishes, playing ONLY once `speak()` is explicitly called.
 */
export class Speaker {
  private queue: Utterance[] = [];
  private current: { piper: ChildProcess; player: ChildProcess; item: Utterance; firstAudio: boolean; abort: () => void } | null = null;
  private persistentPlayer: PersistentPlayer | null = null;
  private standby: StandbyPiper | null = null;
  private pendingStandbyVoice: string | null = null;
  private prefetched: BufferedSynth | null = null;
  private prepared: BufferedSynth | null = null;
  private readonly rates = new Map<string, number>();
  private keepWarm = false;
  private warmTimer: NodeJS.Timeout | null = null;
  private progressListener: ((info: SpeechProgress | null) => void) | null = null;
  private turnStartedAt = 0;
  private turnBytes = 0;
  private turnText = "";
  private lastFirstAudioMs: number | null = null;

  constructor(
    private readonly opts: {
      log: LogFile;
      resolveBin: (bin: string) => string | null;
      /** Speaking started (with what) or stopped (null). */
      speaking: (text: string | null) => void;
    },
  ) {}

  /** Subscribe to audio playback timing (first audio arrival + cumulative synthesized duration). */
  progress(listener: ((info: SpeechProgress | null) => void) | null): void {
    this.progressListener = listener;
  }

  /** Privacy-safe numeric timing metadata from the most recent spoken turn. */
  getMetrics(): SpeakerMetrics {
    return { ttsFirstAudioMs: this.lastFirstAudioMs };
  }

  piper(): string | null {
    return findPiper(this.opts.resolveBin, process.env.VIBEFORGE_PIPER);
  }

  player(): Player | null {
    return planPlayer(this.opts.resolveBin, process.env.VIBEFORGE_VOICE_PLAYER);
  }

  get busy(): boolean {
    return this.current !== null || this.persistentPlayer !== null || this.queue.length > 0;
  }

  private activePiperCount(): number {
    let count = 0;
    if (isAlive(this.current?.piper)) count += 1;
    if (isAlive(this.prefetched?.synth)) count += 1;
    if (isAlive(this.prepared?.synth)) count += 1;
    if (this.standby && !this.standby.dead && isAlive(this.standby.piper)) count += 1;
    return count;
  }

  /**
   * Pre-synthesizes the first sentence of an early `"say"` string into memory without playing any
   * audio. Audio is played ONLY if `speak()` is later explicitly called with matching text.
   */
  prepare(text: string, voice: string): void {
    if (this.busy || !voice) return;
    const chunks = splitForSpeech(text);
    const first = chunks[0];
    if (!first) return;
    if (this.prepared && this.prepared.text === first && this.prepared.voice === voice) return;
    const piper = this.piper();
    if (!piper) return;
    this.cancelPrepared();
    // Respect max 2 concurrent Piper spawns (taking standby consumes it rather than adding one).
    const hasMatchingStandby = Boolean(this.standby && this.standby.voice === voice && !this.standby.dead && isAlive(this.standby.piper));
    if (!hasMatchingStandby && this.activePiperCount() >= MAX_CONCURRENT_PIPERS) return;
    const rate = this.readVoiceRate(voice);
    const { child: synth, getStderr } = this.takeStandby(piper, voice);
    const entry = this.attachBufferedSynth({ text: first, voice, rate, synth, getStderr });
    this.prepared = entry;
    synth.stdin?.end(`${first}\n`);
  }

  /** Drops any pre-synthesized early-say audio buffer without playing it. */
  cancelPrepared(): void {
    const entry = this.prepared;
    this.prepared = null;
    if (!entry) return;
    entry.onData = null;
    entry.onEnd = null;
    if (isAlive(entry.synth)) entry.synth.kill("SIGTERM");
  }

  /** Resolves once all sentence chunks have been spoken, or dropped by `stop`. */
  speak(text: string, voice: string): Promise<void> {
    const clean = text.replace(/\s+/g, " ").trim();
    if (!clean) return Promise.resolve();
    const requestedAt = Date.now();
    let chunks: string[];
    let matchedPrepared: BufferedSynth | null = null;
    if (this.prepared && this.prepared.voice === voice) {
      const prep = this.prepared;
      if (clean === prep.text) {
        chunks = [prep.text];
        matchedPrepared = prep;
        this.prepared = null;
      } else if (clean.startsWith(prep.text) && /^\s/.test(clean.slice(prep.text.length))) {
        const rest = splitForSpeech(clean.slice(prep.text.length));
        chunks = [prep.text, ...rest];
        matchedPrepared = prep;
        this.prepared = null;
      } else {
        chunks = splitForSpeech(clean);
        if (chunks[0] === prep.text) {
          matchedPrepared = prep;
          this.prepared = null;
        } else {
          this.cancelPrepared();
        }
      }
    } else {
      this.cancelPrepared();
      chunks = splitForSpeech(clean);
    }
    if (!chunks.length) return Promise.resolve();
    if (!this.turnText) this.turnText = clean;
    else this.turnText = `${this.turnText} ${clean}`;

    const items: Utterance[] = [];
    const promises = chunks.map(
      (chunk) =>
        new Promise<void>((resolve) => {
          const utterance: Utterance = { text: chunk, voice, requestedAt, resolve };
          items.push(utterance);
          this.queue.push(utterance);
        }),
    );
    if (matchedPrepared && items[0]) {
      this.dropPrefetched();
      matchedPrepared.item = items[0];
      this.prefetched = matchedPrepared;
    }
    if (!this.current && (!this.persistentPlayer || !this.persistentPlayer.draining)) this.next();
    return Promise.all(promises).then(() => undefined);
  }

  stop(): void {
    const dropped = this.queue.splice(0);
    for (const item of dropped) item.resolve();
    this.dropPrefetched();
    this.cancelPrepared();
    const current = this.current;
    const persistent = this.persistentPlayer;
    if (current) {
      current.abort();
      if (isAlive(current.piper)) current.piper.kill("SIGTERM");
      if (isAlive(current.player)) current.player.kill("SIGTERM");
    }
    if (persistent && isAlive(persistent.child)) {
      persistent.child.kill("SIGTERM");
    }
    if (!current && !persistent) {
      this.resetTurnProgress();
    }
  }

  /** Pre-load `voice` in a standby Piper process so the next utterance starts speaking immediately. */
  warm(voice: string): void {
    const piper = this.piper();
    if (!piper || !voice) return;
    this.keepWarm = true;
    this.pendingStandbyVoice = voice;
    this.touchWarm();
    if (this.standby && this.standby.voice === voice && !this.standby.dead && isAlive(this.standby.piper)) return;
    this.dropStandby();
    if (this.activePiperCount() < MAX_CONCURRENT_PIPERS) this.spawnStandby(piper, voice);
  }

  /** Let the standby Piper process go (when a call ends, or after going unused). */
  unwarm(): void {
    this.keepWarm = false;
    this.pendingStandbyVoice = null;
    if (this.warmTimer) {
      clearTimeout(this.warmTimer);
      this.warmTimer = null;
    }
    this.dropStandby();
  }

  private touchWarm(): void {
    if (this.warmTimer) clearTimeout(this.warmTimer);
    this.warmTimer = setTimeout(() => {
      if (this.busy) this.touchWarm();
      else this.unwarm();
    }, WARM_IDLE_MS);
    this.warmTimer.unref();
  }

  private maybeReplenishStandby(piper?: string | null): void {
    if (!this.keepWarm || !this.pendingStandbyVoice) return;
    if (this.standby && !this.standby.dead && isAlive(this.standby.piper)) return;
    // Defer spawning replacement standby while chunk 0 has not emitted its first audio byte yet.
    if (this.current && !this.current.firstAudio) return;
    if (this.activePiperCount() >= MAX_CONCURRENT_PIPERS) return;
    const bin = piper ?? this.piper();
    if (!bin) return;
    this.touchWarm();
    this.spawnStandby(bin, this.pendingStandbyVoice);
  }

  private spawnStandby(piper: string, voice: string): void {
    const child = spawn(piper, ["-m", voice, "--output-raw", "--sentence-silence", "0.25"], { stdio: ["pipe", "pipe", "pipe"] });
    const entry: StandbyPiper = { piper: child, voice, stderr: "", dead: false };
    child.stderr?.on("data", (data: Buffer) => (entry.stderr = (entry.stderr + data.toString()).slice(-2000)));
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
    if (entry && !entry.dead && isAlive(entry.piper)) entry.piper.kill("SIGTERM");
  }

  private dropPrefetched(): void {
    const entry = this.prefetched;
    this.prefetched = null;
    if (!entry) return;
    entry.onData = null;
    entry.onEnd = null;
    if (isAlive(entry.synth)) entry.synth.kill("SIGTERM");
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

  private attachBufferedSynth(init: { text: string; voice: string; rate: number; synth: ChildProcess; getStderr: () => string }): BufferedSynth {
    const entry: BufferedSynth = {
      text: init.text,
      voice: init.voice,
      rate: init.rate,
      synth: init.synth,
      getStderr: init.getStderr,
      chunks: [],
      bytes: 0,
      done: false,
      onData: null,
      onEnd: null,
    };
    init.synth.stdout?.on("data", (chunk: Buffer) => {
      if (this.prefetched !== entry && this.prepared !== entry && !entry.onData) return;
      entry.chunks.push(chunk);
      entry.bytes += chunk.length;
      entry.onData?.();
    });
    init.synth.stdout?.on("end", () => {
      entry.done = true;
      entry.onEnd?.();
    });
    init.synth.on("error", (error) => this.opts.log.warn(`Voice: Piper failed to start: ${describeError(error)}`));
    init.synth.on("close", (code, signal) => {
      entry.done = true;
      if (code && !signal) this.opts.log.warn(`Voice: Piper exited with code ${code}: ${init.getStderr().trim().split("\n").pop() ?? ""}`);
      entry.onEnd?.();
      this.maybeReplenishStandby();
    });
    return entry;
  }

  private startPrefetch(piper: string, upcoming: Utterance): void {
    if (this.prefetched?.item === upcoming) return;
    this.dropPrefetched();
    // Respect max 2 concurrent Piper spawns: a matching standby is reused (net +0); otherwise require capacity < 2.
    const hasMatchingStandby = Boolean(this.standby && this.standby.voice === upcoming.voice && !this.standby.dead && isAlive(this.standby.piper));
    if (!hasMatchingStandby && this.activePiperCount() >= MAX_CONCURRENT_PIPERS) return;
    const rate = this.readVoiceRate(upcoming.voice);
    const { child: synth, getStderr } = this.takeStandby(piper, upcoming.voice);
    const entry = this.attachBufferedSynth({ text: upcoming.text, voice: upcoming.voice, rate, synth, getStderr });
    entry.item = upcoming;
    this.prefetched = entry;
    synth.stdin?.end(`${upcoming.text}\n`);
  }

  private takeStandby(piper: string, voice: string): { child: ChildProcess; getStderr: () => string } {
    const ready = this.standby;
    if (ready && ready.voice === voice && !ready.dead && isAlive(ready.piper)) {
      this.standby = null;
      if (this.keepWarm) {
        this.pendingStandbyVoice = voice;
        this.touchWarm();
      }
      return { child: ready.piper, getStderr: () => ready.stderr };
    }
    this.dropStandby();
    const synth = spawn(piper, ["-m", voice, "--output-raw", "--sentence-silence", "0.25"], { stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    synth.stderr?.on("data", (data: Buffer) => (stderr = (stderr + data.toString()).slice(-2000)));
    synth.stdin?.on("error", () => undefined);
    if (this.keepWarm) {
      this.pendingStandbyVoice = voice;
      this.touchWarm();
    }
    return { child: synth, getStderr: () => stderr };
  }

  private resetTurnProgress(): void {
    this.turnStartedAt = 0;
    this.turnBytes = 0;
    this.turnText = "";
    this.progressListener?.(null);
  }

  private recordFirstAudio(item: Utterance): void {
    if (!this.turnStartedAt) {
      this.turnStartedAt = Date.now();
      this.turnBytes = 0;
      this.lastFirstAudioMs = Math.max(0, this.turnStartedAt - item.requestedAt);
      this.progressListener?.({ text: this.turnText || item.text, startedAt: this.turnStartedAt, durationMs: 0 });
    }
  }

  private recordChunkDuration(item: Utterance, chunkBytes: number, rate: number): void {
    if (!this.turnStartedAt || chunkBytes <= 0) return;
    this.turnBytes += chunkBytes;
    const durationMs = Math.max(180, Math.round((this.turnBytes / (rate * 2)) * 1000));
    this.progressListener?.({ text: this.turnText || item.text, startedAt: this.turnStartedAt, durationMs });
  }

  private refreshPersistentSafety(persistent: PersistentPlayer): void {
    if (persistent.safety) clearTimeout(persistent.safety);
    const maxPlayMs = Math.max(20_000, persistent.chars * 300);
    persistent.safety = setTimeout(() => {
      this.opts.log.warn(`Voice: ${persistent.label} playback timed out after ${Math.round(maxPlayMs / 1000)} s`);
      if (isAlive(persistent.child)) persistent.child.kill("SIGTERM");
    }, maxPlayMs);
    persistent.safety.unref?.();
  }

  private acquirePersistentPlayer(player: Player, rate: number): PersistentPlayer {
    const existing = this.persistentPlayer;
    if (existing && !existing.draining && !existing.ended && existing.rate === rate && isAlive(existing.child)) {
      return existing;
    }
    const argv = player.argv(rate);
    const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "ignore", "pipe"] });
    child.stdin?.on("error", () => undefined);
    child.on("error", (error) => this.opts.log.warn(`Voice: ${player.label} failed to start: ${describeError(error)}`));
    const persistent: PersistentPlayer = {
      child,
      rate,
      label: player.label,
      draining: false,
      ended: false,
      chars: 0,
      resolvers: [],
      safety: null,
    };
    const finishPersistent = () => {
      if (persistent.ended) return;
      persistent.ended = true;
      if (persistent.safety) {
        clearTimeout(persistent.safety);
        persistent.safety = null;
      }
      if (this.persistentPlayer === persistent) this.persistentPlayer = null;
      if (this.current?.player === child) {
        this.current.abort();
      }
      const resolvers = persistent.resolvers.splice(0);
      for (const resolve of resolvers) resolve();
      this.resetTurnProgress();
      this.maybeReplenishStandby();
      if (this.queue.length > 0 && !this.current) this.next();
      else if (!this.current && this.queue.length === 0) this.opts.speaking(null);
    };
    child.on("close", finishPersistent);
    child.on("error", finishPersistent);
    this.persistentPlayer = persistent;
    return persistent;
  }

  private next(): void {
    const item = this.queue.shift();
    if (!item) {
      this.dropPrefetched();
      if (this.persistentPlayer && !this.persistentPlayer.draining) {
        this.persistentPlayer.draining = true;
        this.persistentPlayer.child.stdin?.end();
      } else if (!this.persistentPlayer) {
        this.resetTurnProgress();
        this.maybeReplenishStandby();
        this.opts.speaking(null);
      }
      return;
    }
    const piper = this.piper();
    const player = this.player();
    if (!piper || !player) {
      this.opts.log.warn(`Voice: cannot speak, ${piper ? "no audio player" : "Piper is not installed"}`);
      item.resolve();
      this.next();
      return;
    }
    const prefetched = this.prefetched?.item === item ? this.prefetched : null;
    if (prefetched) this.prefetched = null;
    else this.dropPrefetched();

    const rate = prefetched ? prefetched.rate : this.readVoiceRate(item.voice);
    // Reuse a persistent audio player across consecutive chunks for PipeWire/Pulse/ALSA.
    // Custom shell commands (used in tests/overrides) spawn once per chunk.
    const canPersist = player.label !== "custom";
    if (canPersist && this.persistentPlayer && (this.persistentPlayer.rate !== rate || this.persistentPlayer.draining)) {
      // Drain the active player at the previous rate first; finishPersistent will resume this item.
      this.queue.unshift(item);
      if (prefetched) this.prefetched = prefetched;
      if (!this.persistentPlayer.draining) {
        this.persistentPlayer.draining = true;
        this.persistentPlayer.child.stdin?.end();
      }
      return;
    }

    const persistent = canPersist ? this.acquirePersistentPlayer(player, rate) : null;
    const play = persistent
      ? persistent.child
      : (() => {
          const argv = player.argv(rate);
          const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "ignore", "pipe"] });
          child.stdin?.on("error", () => undefined);
          child.on("error", (error) => this.opts.log.warn(`Voice: ${player.label} failed to start: ${describeError(error)}`));
          return child;
        })();

    if (persistent) {
      persistent.chars += item.text.length;
      this.refreshPersistentSafety(persistent);
    }

    let synth: ChildProcess;
    let ended = false;
    let synthDone = false;

    const onFirstAudio = () => {
      if (ended || !this.current || this.current.item !== item) return;
      if (!this.current.firstAudio) {
        this.current.firstAudio = true;
        this.recordFirstAudio(item);
        // Chunk 0 emitted its first audio byte: safe to prefetch chunk N+1 or replenish standby within the 2-Piper cap.
        if (this.queue.length > 0 && !this.prefetched) this.startPrefetch(piper, this.queue[0]);
        this.maybeReplenishStandby(piper);
      }
    };

    const finishChunk = (aborted: boolean) => {
      if (ended) return;
      ended = true;
      if (safety) clearTimeout(safety);
      if (isAlive(synth)) synth.kill("SIGTERM");
      if (this.current?.item === item) this.current = null;
      if (persistent) {
        if (aborted || persistent.ended) {
          item.resolve();
          return;
        }
        persistent.resolvers.push(item.resolve);
        const nextItem = this.queue[0];
        if (nextItem && this.readVoiceRate(nextItem.voice) === persistent.rate) {
          this.next();
        } else {
          persistent.draining = true;
          persistent.child.stdin?.end();
        }
        return;
      }
      if (aborted || this.queue.length === 0) this.resetTurnProgress();
      item.resolve();
      this.maybeReplenishStandby(piper);
      this.next();
    };

    let safety: NodeJS.Timeout | null = null;
    if (!persistent) {
      const maxPlayMs = Math.max(20_000, item.text.length * 300);
      safety = setTimeout(() => {
        this.opts.log.warn(`Voice: ${player.label} playback timed out after ${Math.round(maxPlayMs / 1000)} s`);
        if (isAlive(play)) play.kill("SIGTERM");
        finishChunk(true);
      }, maxPlayMs);
      safety.unref?.();
      play.on("close", () => finishChunk(false));
      play.on("error", () => finishChunk(true));
    }

    if (prefetched) {
      synth = prefetched.synth;
      this.current = { piper: synth, player: play, item, firstAudio: false, abort: () => finishChunk(true) };
      this.opts.speaking(item.text);
      let flushed = 0;
      let waitingDrain = false;
      const flush = () => {
        if (ended || waitingDrain) return;
        while (flushed < prefetched.chunks.length) {
          const chunk = prefetched.chunks[flushed++];
          onFirstAudio();
          if (play.stdin && !play.stdin.write(chunk)) {
            waitingDrain = true;
            synth.stdout?.pause();
            play.stdin.once("drain", () => {
              waitingDrain = false;
              if (!ended) {
                synth.stdout?.resume();
                flush();
              }
            });
            return;
          }
        }
        if (prefetched.done && !synthDone) {
          synthDone = true;
          this.recordChunkDuration(item, prefetched.bytes, rate);
          if (persistent) {
            finishChunk(false);
          } else {
            play.stdin?.end();
          }
        }
      };
      prefetched.onData = flush;
      prefetched.onEnd = flush;
      flush();
    } else {
      const taken = this.takeStandby(piper, item.voice);
      synth = taken.child;
      const getStderr = taken.getStderr;
      this.current = { piper: synth, player: play, item, firstAudio: false, abort: () => finishChunk(true) };
      this.opts.speaking(item.text);
      let bytes = 0;
      synth.stdout?.on("data", (chunk: Buffer) => {
        if (ended) return;
        bytes += chunk.length;
        onFirstAudio();
        if (play.stdin && !play.stdin.write(chunk)) {
          synth.stdout?.pause();
          play.stdin.once("drain", () => {
            if (!ended) synth.stdout?.resume();
          });
        }
      });
      const onSynthDone = () => {
        if (ended || synthDone) return;
        synthDone = true;
        this.recordChunkDuration(item, bytes, rate);
        if (persistent) {
          finishChunk(false);
        } else {
          play.stdin?.end();
        }
      };
      synth.stdout?.on("end", onSynthDone);
      synth.on("error", (error) => {
        this.opts.log.warn(`Voice: Piper failed to start: ${describeError(error)}`);
        onSynthDone();
      });
      synth.on("close", (code, signal) => {
        if (code && !signal) this.opts.log.warn(`Voice: Piper exited with code ${code}: ${getStderr().trim().split("\n").pop() ?? ""}`);
        onSynthDone();
        this.maybeReplenishStandby(piper);
      });
      synth.stdin?.end(`${item.text}\n`);
    }

    // Look ahead: synthesize sentence chunk N+1 in parallel while chunk N plays (capped at 2 Pipers total).
    if (!ended && this.queue.length > 0 && !this.prefetched) this.startPrefetch(piper, this.queue[0]);
  }

  dispose(): void {
    this.unwarm();
    this.stop();
  }
}
