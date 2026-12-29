import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { hyprlandBindings } from "../src/core/control.js";
import { phantom } from "../src/core/call.js";
import { describeError, type LogFile } from "../src/core/log.js";
import { Segmenter } from "../src/core/call.js";
import {
  findSherpa,
  parseSherpaOutput,
  resolveSherpaModel,
  SHERPA_PIN,
  SHERPA_WORKER_SCRIPT,
  sherpaCliArgs,
  sherpaHotwordsContent,
  sherpaMark,
  sherpaSourceNote,
  type SherpaRuntime,
} from "../src/core/sherpa.js";
import type { VoiceSettings } from "../src/core/types.js";
import { readVadModel, SpeechDetector, VAD_MODEL, type VadModel } from "../src/core/vad.js";
import {
  BYTES_PER_SECOND,
  cleanTranscript,
  pickVoice,
  scanPiperVoices,
  scanVoiceModels,
  VOICE_CATALOG,
  voiceName,
  voiceUrls,
  cliArgs,
  findWhisper,
  listenLanguage,
  MAX_SECONDS,
  meterLevel,
  MIN_SECONDS,
  MODEL_CATALOG,
  modelBackend,
  modelFiles,
  peakLoudness,
  pickModel,
  pieceSeconds,
  planRecorder,
  rms,
  serverArgs,
  SILENCE_RMS,
  splitAtPauses,
  trimSilence,
  wavFile,
  whisperThreads,
  type Recorder,
  type VoiceBackend,
} from "../src/core/voice.js";
import type { Dictation, DownloadKind, VoiceState, VoiceStatus } from "../src/shared/api.js";
import { extractVocabularyTerms } from "../src/shared/dictation.js";
import { type Download, downloadFiles } from "./download.js";
import { type EchoCancel, startEchoCancel } from "./echo.js";
import { Speaker } from "./speech.js";

const LEVEL_EVERY_MS = 60;
/**
 * Warm recognizers (whisper-server or the sherpa-onnx stdio worker) are stopped after this long
 * unused, to give their memory back. The next recording loads the model again while the person is still speaking.
 */
const SERVER_IDLE_MS = 2 * 60 * 1000;
const SERVER_READY_MS = 90_000;
const TRANSCRIBE_TIMEOUT_MS = 120_000;
const LIVE_PEEK_TIMEOUT_MS = 8_000;
const SCAN_CACHE_TTL_MS = 30_000;
const EAR_RECONNECT_MS = 400;
/**
 * A dictation that couldn't all be turned into text keeps its audio, in memory only, for Try
 * again: this long, and this many at most (15 minutes of speech is about 29 MB).
 */
const KEPT_MS = 60 * 60 * 1000;
const KEPT_MAX = 3;
/** Where a piece of a long dictation couldn't be heard. */
export const GAP_MARK = "[…]";
/** What stop() and retry() say when Cancel, a lock or the page going ended the transcription. */
export const CANCELLED = "Dictation cancelled.";
/** Temporary audio and hotword folders older than this were left by a VibeForge that crashed. */
const STALE_TEMP_MS = 60 * 60 * 1000;

/** Whether a child process is still running: one ended by a signal has no exit code, only a signal. */
function running(child: ChildProcess | null | undefined): child is ChildProcess {
  return Boolean(child) && child!.exitCode === null && child!.signalCode === null;
}

/**
 * Removes what a VibeForge that crashed left of its temporary audio (whisper-cli's WAVs) and
 * Parakeet hotword lists: folders of this user's, older than an hour, so none in use is touched.
 */
export function sweepVoiceTemp(dir = os.tmpdir(), now = Date.now()): number {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!/^vibeforge-(?:voice|hotwords)-/.test(name)) continue;
    const folder = path.join(dir, name);
    try {
      const stat = fs.lstatSync(folder);
      if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid()) || now - stat.mtimeMs < STALE_TEMP_MS) continue;
      fs.rmSync(folder, { recursive: true, force: true });
      removed += 1;
    } catch {
      /* gone already, or not ours to remove */
    }
  }
  return removed;
}

/**
 * Checks Linux /proc to verify that a loopback listening TCP port belongs to `pid` or one of its
 * descendants, preventing another local process from squatting an ephemeral localhost port.
 */
export function pidOwnsLoopbackPort(pid: number, port: number, procRoot = "/proc"): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0) return false;
  let tcp = "";
  try {
    tcp = fs.readFileSync(path.join(procRoot, "net", "tcp"), "utf8");
  } catch {
    return false;
  }
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  const targets = new Set([`0100007F:${hexPort}`, `7F000001:${hexPort}`]);
  const inodes = new Set<string>();
  for (const line of tcp.split("\n").slice(1)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 10) continue;
    if (targets.has(parts[1].toUpperCase()) && parts[3].toUpperCase() === "0A" && parts[9] !== "0") {
      inodes.add(parts[9]);
    }
  }
  if (inodes.size === 0) return false;
  const queue = [pid];
  const seen = new Set<number>(queue);
  while (queue.length > 0) {
    const current = queue.shift()!;
    try {
      const fds = fs.readdirSync(path.join(procRoot, String(current), "fd"));
      for (const fd of fds) {
        try {
          const target = fs.readlinkSync(path.join(procRoot, String(current), "fd", fd));
          const match = /^socket:\[(\d+)\]$/.exec(target);
          if (match && inodes.has(match[1])) return true;
        } catch {
          /* fd closed between readdir and readlink */
        }
      }
    } catch {
      /* process exited or fd dir unavailable */
    }
    try {
      for (const tid of fs.readdirSync(path.join(procRoot, String(current), "task"))) {
        const children = fs.readFileSync(path.join(procRoot, String(current), "task", tid, "children"), "utf8");
        for (const raw of children.trim().split(/\s+/)) {
          const childPid = Number(raw);
          if (Number.isInteger(childPid) && childPid > 0 && !seen.has(childPid)) {
            seen.add(childPid);
            queue.push(childPid);
          }
        }
      }
    } catch {
      /* task or children file unavailable */
    }
  }
  return false;
}

/** Python invocation for the sherpa worker: `-I` isolates Python from env/site-packages before ctypes loads. */
export function sherpaWorkerArgs(payload: string): string[] {
  return ["-I", "-u", "-c", SHERPA_WORKER_SCRIPT, payload];
}

interface Server {
  child: ChildProcess;
  port: number;
  model: string;
  language: string;
  ready: Promise<void>;
  /** It answers /health: until then it is loading, and the idle timer leaves it be. */
  readyDone: boolean;
  verifiedPid: number;
  verifiedPort: number;
}

interface SherpaWorker {
  child: ChildProcess;
  model: string;
  language: string;
  ready: Promise<void>;
  readyDone: boolean;
  hotwordsDir: string | null;
  /** The names it listens out for (Parakeet's hotwords), fixed when it starts. */
  hotwords: string[];
  /** Its model takes hotwords at all (a NeMo transducer: Parakeet). */
  usesHotwords: boolean;
  queue: Promise<void>;
  /** `abandon`: on a timeout its late answer is dropped instead of the worker being killed. */
  send: (pcm: Buffer, timeoutMs?: number, abandon?: boolean) => Promise<string>;
}

/** A dictation's audio kept for Try again (KEPT_MS). */
interface Kept {
  pcm: Buffer;
  prompt: string;
  timer: NodeJS.Timeout;
}

export async function unpackSherpaArchive(archiveFile: string, destDir: string, arch: string): Promise<void> {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-sherpa-"));
  const out = path.join(work, "out");
  fs.mkdirSync(out, { recursive: true });
  try {
    await new Promise<void>((resolve, reject) => {
      execFile("tar", ["-xjf", archiveFile, "-C", out, "--strip-components=1", "--no-same-owner"], { timeout: 60_000 }, (error, _stdout, stderr) => {
        if (error) reject(new Error(`Could not unpack sherpa-onnx: ${String(stderr || error.message).trim().split("\n")[0]}`));
        else resolve();
      });
    });
    const staged = `${destDir}.next`;
    fs.rmSync(staged, { recursive: true, force: true });
    fs.mkdirSync(path.join(staged, "bin"), { recursive: true });
    fs.copyFileSync(path.join(out, "bin", "sherpa-onnx-offline"), path.join(staged, "bin", "sherpa-onnx-offline"));
    fs.chmodSync(path.join(staged, "bin", "sherpa-onnx-offline"), 0o755);
    if (fs.existsSync(path.join(out, "lib"))) {
      fs.cpSync(path.join(out, "lib"), path.join(staged, "lib"), { recursive: true, verbatimSymlinks: true });
    }
    if (fs.existsSync(path.join(out, "LICENSE"))) {
      fs.copyFileSync(path.join(out, "LICENSE"), path.join(staged, "LICENSE"));
    }
    fs.writeFileSync(path.join(staged, "SOURCE.txt"), sherpaSourceNote());
    fs.writeFileSync(path.join(staged, "PIN"), sherpaMark(arch));
    fs.rmSync(destDir, { recursive: true, force: true });
    fs.renameSync(staged, destDir);
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
    fs.rmSync(archiveFile, { force: true });
  }
}

interface Recording {
  child: ChildProcess;
  chunks: Buffer[];
  bytes: number;
  startedAt: number;
  lastLevelAt: number;
  exited: Promise<void>;
  timer: NodeJS.Timeout;
  error: string | null;
  /** It ran to MAX_SECONDS and the microphone was closed. */
  full: boolean;
  /** The recorder stopped by itself (the microphone went), and what it said. */
  ended: string | null;
}

/** The microphone held open for a call. */
export interface Ear {
  /** Stop passing on what is heard (Viby is thinking or speaking), or start again. */
  deaf(on: boolean): void;
  close(): void;
  /** Audio of the current utterance while someone is still speaking; empty otherwise. */
  peek?: () => Buffer;
  pendingFinal?: () => Buffer | undefined;
  /** Tell the speech segmenter whether a plan is actively waiting for a short Go/Cancel reply. */
  setWaiting?: (waiting: boolean) => void;
  /** Whether the underlying recorder process has spawned and is capturing audio. */
  readonly ready?: boolean;
  /** It listens for speech itself (the Silero detector), not just for loudness. */
  readonly detects: boolean;
  /** PipeWire is taking the speakers' sound out of what it hears. */
  readonly cancelsEcho: boolean;
}

export interface EarEvents {
  /** One thing said, as 16 kHz mono s16le. */
  heard: (pcm: Buffer) => void;
  /**
   * The meter, and whether someone is speaking, many times a second. `speechMs` is how much speech
   * the detector has heard in what is being said (0 when it goes by loudness).
   */
  level: (level: number, hearing: boolean, speechMs: number) => void;
  /** The recorder stopped by itself; `error` is what it said. Not called after `close`. */
  closed: (error: string) => void;
  /** Fired once the recorder process has spawned (after echo-cancel setup if enabled). */
  ready?: () => void;
}

interface OpenEar {
  /** The recorder, once it has started: echo cancellation is set up first when it can be. */
  child: ChildProcess | null;
  echo: EchoCancel | null;
  segmenter: Segmenter;
  deaf: boolean;
  /** Heard nothing last time (deaf, or a dictation had the mic): what was half-heard before is stale. */
  skipped: boolean;
  lastLevelAt: number;
  reconnected: boolean;
  reconnectTimer: NodeJS.Timeout | null;
}

interface VoiceScanCache {
  at: number;
  envKey: string;
  recorder: Recorder | null;
  whisper: { server: string | null; cli: string | null };
  sherpa: SherpaRuntime;
  piper: string | null;
  player: string | null;
  echoCancel: boolean;
  models: string[];
  voices: string[];
  hyprland: VoiceStatus["hyprland"] | null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

/**
 * Dictation on this machine: records the microphone with PipeWire (or Pulse, or ALSA) and turns
 * speech into text with whisper.cpp. Audio stays in memory, apart from a temporary WAV for
 * whisper-cli that is deleted at once. The log records lengths and timings, never the words.
 */
export class Voice {
  private recording: Recording | null = null;
  private transcribing = false;
  private server: Server | null = null;
  private sherpaWorker: SherpaWorker | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  /** whisper-cli / sherpa-onnx-offline runs under way, with the folder holding each one's audio, for a quit to clear. */
  private readonly cliRuns = new Map<ChildProcess, string>();
  /** Requests a warm recognizer is answering now; it isn't stopped under them. */
  private serverUses = 0;
  /** A call's open microphone. */
  private ear: OpenEar | null = null;
  private download: { kind: DownloadKind; id: string; received: number; total: number; abort: AbortController } | null = null;
  private downloadError: string | null = null;
  private scanCache: VoiceScanCache | null = null;
  private liveAbort: AbortController | null = null;
  /** The dictation being turned into text: Cancel, a lock or the page going aborts it. */
  private transcription: AbortController | null = null;
  /** Dictations kept for Try again, by id. */
  private readonly kept = new Map<string, Kept>();
  /** The last dictation's names, for Parakeet's hotwords while the next one is warming up. */
  private lastPrompt = "";
  private lastStt: { sttMs: number; sttVia: string } | null = null;
  readonly speaker: Speaker;

  constructor(
    private readonly opts: {
      log: LogFile;
      home: string;
      dataRoot: string;
      settings: () => VoiceSettings;
      resolveBin: (bin: string) => string | null;
      /** The recording's phase and level, many times a second. */
      state: (state: VoiceState) => void;
      /** Something in the status changed (a download moved on, a model arrived). */
      changed: () => void;
      /** Speaking started (with what) or stopped (null). */
      speaking: (text: string | null) => void;
      /** The app's language code, for picking a voice. */
      language: () => string;
      controlSocket: string;
      /** The command that runs VibeForge, for keybindings. */
      launcher: () => string;
      /** Where VibeForge is installed: the speech detector's model is in its resources. Without it, a call listens by loudness. */
      appRoot?: string;
      /** For tests: how long whisper-server is kept unused. */
      serverIdleMs?: number;
      /** For tests: how long a live peek may take before it is let go (LIVE_PEEK_TIMEOUT_MS). */
      peekTimeoutMs?: number;
      /**
       * A recording ended by itself (it reached MAX_SECONDS, or the microphone stopped): the window
       * finishes it, as if the key had been let go, and what was recorded is turned into text.
       */
      full?: () => void;
      /** For tests: how long a recording may run, in seconds. */
      maxSeconds?: number;
      /** True when Strict Offline Mode is enabled (blocks model/runtime downloads). */
      offline?: () => boolean;
    },
  ) {
    this.speaker = new Speaker({ log: opts.log, resolveBin: opts.resolveBin, speaking: opts.speaking });
    // A crash mid-transcription leaves someone's voice in /tmp; the next start takes it away.
    sweepVoiceTemp();
  }

  // ---------------------------------------------------------------- what is here

  private envKey(): string {
    return `${process.env.VIBEFORGE_VOICE_RECORDER ?? ""}\0${process.env.VIBEFORGE_WHISPER_SERVER ?? ""}\0${process.env.VIBEFORGE_WHISPER_CLI ?? ""}\0${process.env.VIBEFORGE_SHERPA_CLI ?? ""}\0${process.env.VIBEFORGE_PIPER ?? ""}\0${process.env.VIBEFORGE_VOICE_PLAYER ?? ""}\0${process.env.VIBEFORGE_ECHO_CANCEL ?? ""}`;
  }

  /** Drops cached binary, model, and voice scans (call after settings changes or downloads). */
  invalidateCache(): void {
    this.scanCache = null;
  }

  private getScan(refresh = false): VoiceScanCache {
    const key = this.envKey();
    const now = Date.now();
    if (!refresh && this.scanCache && this.scanCache.envKey === key && now - this.scanCache.at < SCAN_CACHE_TTL_MS) {
      return this.scanCache;
    }
    const recorder = planRecorder(this.opts.resolveBin, process.env.VIBEFORGE_VOICE_RECORDER);
    const cache: VoiceScanCache = {
      at: now,
      envKey: key,
      recorder,
      whisper: findWhisper(this.opts.resolveBin, { server: process.env.VIBEFORGE_WHISPER_SERVER, cli: process.env.VIBEFORGE_WHISPER_CLI }),
      sherpa: findSherpa(this.opts.resolveBin, this.opts.dataRoot, { cli: process.env.VIBEFORGE_SHERPA_CLI }),
      piper: this.speaker.piper(),
      player: this.speaker.player()?.label ?? null,
      echoCancel: this.canCancelEcho(recorder),
      models: scanVoiceModels(this.opts.home, this.opts.dataRoot),
      voices: scanPiperVoices(this.opts.home, this.opts.dataRoot),
      hyprland: null,
    };
    this.scanCache = cache;
    return cache;
  }

  /** Privacy-safe numeric timing metadata from the most recent completed STT run. */
  lastSttMetrics(): { sttMs: number; sttVia: string } | null {
    return this.lastStt ? { ...this.lastStt } : null;
  }

  private recorder(): Recorder | null {
    return this.getScan().recorder;
  }

  private whisper() {
    return this.getScan().whisper;
  }

  private sherpa(): SherpaRuntime {
    return this.getScan().sherpa;
  }

  private backends(whisper: { server: string | null; cli: string | null }, sherpa: SherpaRuntime): Set<VoiceBackend> {
    const out = new Set<VoiceBackend>();
    if (whisper.server || whisper.cli) out.add("whisper");
    if (sherpa.cli) out.add("sherpa");
    return out;
  }

  private modelDir(): string {
    return path.join(this.opts.dataRoot, "models");
  }

  private voiceDir(): string {
    return path.join(this.opts.dataRoot, "voices");
  }

  /** Piper voices: .onnx files with their .onnx.json, up to three folders deep (the AUR nests them by language). */
  findVoices(): string[] {
    return this.getScan().voices;
  }

  /** Lightweight resolution for transcription hot paths without scanning Piper voices or Hyprland config. */
  resolveActiveModel(): {
    model: string | null;
    language: string;
    server: string | null;
    cli: string | null;
    sherpa: SherpaRuntime;
  } {
    const settings = this.opts.settings();
    const scan = this.getScan();
    const backends = this.backends(scan.whisper, scan.sherpa);
    const runnable = pickModel(scan.models, settings.model, settings.language, backends);
    const model = runnable ?? pickModel(scan.models, settings.model, settings.language);
    return {
      model,
      language: model ? listenLanguage(model, settings.language) : settings.language,
      server: scan.whisper.server,
      cli: scan.whisper.cli,
      sherpa: scan.sherpa,
    };
  }

  /** The keybinding lines for this Hyprland (Omarchy's Lua config, or hyprland.conf), and whether they are in. */
  private hyprland(): VoiceStatus["hyprland"] {
    const dir = path.join(this.opts.home, ".config", "hypr");
    const lua = fs.existsSync(path.join(dir, "bindings.lua")) || fs.existsSync(path.join(dir, "hyprland.lua"));
    const file = path.join(dir, lua ? "bindings.lua" : fs.existsSync(path.join(dir, "bindings.conf")) ? "bindings.conf" : "hyprland.conf");
    let installed = false;
    try {
      installed = /--voice\s+start/.test(fs.readFileSync(file, "utf8"));
    } catch {
      /* no file yet */
    }
    return { file, text: hyprlandBindings(this.opts.launcher(), lua), installed };
  }

  /** Adds the keybindings to Hyprland's config, keeping a copy of the file as it was. Hyprland reloads it by itself. */
  installBindings(): string {
    const { file, text, installed } = this.hyprland();
    if (installed) return file;
    const before = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    if (before) fs.copyFileSync(file, `${file}.bak.${Math.floor(Date.now() / 1000)}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, before ? `${before}${before.endsWith("\n") ? "" : "\n"}\n${text}\n` : `${text}\n`);
    this.opts.log.info(`Voice: added keybindings to ${file}`);
    this.invalidateCache();
    this.opts.changed();
    return file;
  }

  /** Viby's voice file: the one picked in Settings, else a sensible one in the app's language. */
  voiceFor(): string | null {
    return pickVoice(this.findVoices(), this.opts.settings().speaker, this.opts.language());
  }

  /** Where `vibeforge` reaches this app: fixed at start, so reading it scans nothing. */
  get controlSocket(): string {
    return this.opts.controlSocket;
  }

  status(opts?: { refresh?: boolean }): VoiceStatus {
    const settings = this.opts.settings();
    const scan = this.getScan(opts?.refresh === true);
    const { whisper, sherpa, models, recorder, voices } = scan;
    const backends = this.backends(whisper, sherpa);
    const runnableModel = pickModel(models, settings.model, settings.language, backends);
    const model = runnableModel ?? pickModel(models, settings.model, settings.language);
    scan.hyprland ??= this.hyprland();
    return {
      recorder: recorder?.label ?? null,
      server: whisper.server,
      cli: whisper.cli,
      sherpa: sherpa.cli,
      model,
      models,
      modelDir: this.modelDir(),
      language: model ? listenLanguage(model, settings.language) : settings.language,
      ready: Boolean(recorder && runnableModel),
      catalog: MODEL_CATALOG.map((choice) => ({ ...choice, path: models.find((file) => path.basename(file) === choice.file) ?? null })),
      download: this.download ? { kind: this.download.kind, id: this.download.id, received: this.download.received, total: this.download.total } : null,
      downloadError: this.downloadError,
      piper: scan.piper,
      player: scan.player,
      detector: this.vadModel() !== null,
      echoCancel: scan.echoCancel,
      voices,
      speaker: this.voiceFor(),
      voiceDir: this.voiceDir(),
      voiceCatalog: VOICE_CATALOG.map((choice) => ({ ...choice, path: voices.find((file) => voiceName(file) === choice.id) ?? null })),
      speaking: this.speaker.busy,
      controlSocket: this.opts.controlSocket,
      hyprland: scan.hyprland,
    };
  }

  private checkReady(
    status: { recorder?: string | null; model: string | null; server: string | null; cli: string | null; sherpa?: string | null },
    needRecorder: boolean,
    gone = false,
  ): void {
    if (needRecorder && !status.recorder) {
      throw new Error("No recorder found. VibeForge records with pw-record (PipeWire), parec or arecord.");
    }
    if (!status.model) {
      if (!status.server && !status.cli && !status.sherpa) {
        throw new Error("whisper.cpp is not installed. Settings → Voice shows how to add it.");
      }
      throw new Error(gone ? "The speech model is gone. Settings → Voice can download one." : "No speech model found. Settings → Voice can download one.");
    }
    if (modelBackend(status.model) === "sherpa") {
      if (!status.sherpa) throw new Error("sherpa-onnx is not installed. Settings → Voice can download it.");
    } else if (!status.server && !status.cli) {
      throw new Error("whisper.cpp is not installed. Settings → Voice shows how to add it.");
    }
  }

  private warmRecognizer(status: { model: string | null; language: string; server: string | null }, hotwords = ""): void {
    if (!status.model) return;
    if (modelBackend(status.model) === "sherpa") {
      void this.ensureSherpaWorker(status.model, status.language, hotwords).catch(() => undefined);
    } else if (status.server) {
      void this.ensureServer(status.server, status.model, status.language).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- recording

  start(): void {
    // A recording still open that nothing will finish (the window that started it is gone): it is
    // dropped and this one starts afresh, rather than this start doing nothing and that audio
    // going into whatever box is focused later.
    if (this.recording) this.dropRecording(this.recording);
    // Talking over an answer silences it.
    this.speaker.stop();
    if (this.transcribing) throw new Error("Still turning the last recording into text.");
    const status = this.status();
    const recorder = this.recorder();
    this.checkReady(status, true);
    if (!recorder) throw new Error("No recorder found. VibeForge records with pw-record (PipeWire), parec or arecord.");

    const child = spawn(recorder.argv[0], recorder.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const limit = this.opts.maxSeconds ?? MAX_SECONDS;
    const recording: Recording = {
      child,
      chunks: [],
      bytes: 0,
      startedAt: Date.now(),
      lastLevelAt: 0,
      exited: new Promise((resolve) => child.once("close", () => resolve())),
      // At the limit the microphone closes and the window is told to finish; what was said is still transcribed on stop.
      timer: setTimeout(() => {
        recording.full = true;
        child.kill("SIGTERM");
        this.opts.log.info(`Voice: recording stopped at its limit of ${limit} s`);
        this.opts.full?.();
      }, limit * 1000),
      error: null,
      full: false,
      ended: null,
    };
    this.recording = recording;
    let stderr = "";
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-2000);
    });
    child.on("error", (error) => {
      recording.error = describeError(error);
    });
    child.on("close", (code, signal) => {
      // Stopping and the limit end it on purpose. Anything else is the microphone going (unplugged,
      // PipeWire restarting): the window is told at once and finishes the recording, so what was
      // said up to then is still turned into text.
      if (this.recording !== recording || recording.full) return;
      const said = stderr.trim().split("\n").pop() || (signal ? `${recorder.label} was stopped (${signal})` : `${recorder.label} exited with code ${code}`);
      recording.ended = said;
      recording.error = recording.error ?? said;
      clearTimeout(recording.timer);
      this.opts.log.warn(`Voice: the recorder stopped by itself after ${(recording.bytes / BYTES_PER_SECOND).toFixed(1)} s: ${said}`);
      this.opts.full?.();
    });
    child.stdout?.on("data", (data: Buffer) => {
      recording.chunks.push(data);
      recording.bytes += data.length;
      const now = Date.now();
      if (now - recording.lastLevelAt < LEVEL_EVERY_MS) return;
      recording.lastLevelAt = now;
      this.opts.state({ phase: "recording", level: meterLevel(rms(data)), seconds: recording.bytes / BYTES_PER_SECOND, speech: null });
    });
    this.opts.state({ phase: "recording", level: 0, seconds: 0, speech: null });
    this.opts.log.info(`Voice: recording with ${recorder.label}`);
    // Loading a model takes a moment; do it while the person talks, with the names the last
    // dictation listened for (the same ones, usually).
    this.warmRecognizer(status, this.lastPrompt);
  }

  /** Ends a recording nothing will finish, without waiting for it or keeping its audio. */
  private dropRecording(recording: Recording): void {
    clearTimeout(recording.timer);
    if (this.recording === recording) this.recording = null;
    if (running(recording.child)) recording.child.kill("SIGTERM");
    this.opts.log.info(`Voice: dropped a recording left open after ${(recording.bytes / BYTES_PER_SECOND).toFixed(1)} s`);
  }

  private async endRecording(recording: Recording): Promise<Buffer> {
    clearTimeout(recording.timer);
    if (running(recording.child)) recording.child.kill("SIGTERM");
    await Promise.race([recording.exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
    // pw-record can end mid-sample; whisper wants whole ones.
    const pcm = Buffer.concat(recording.chunks);
    return pcm.subarray(0, pcm.length - (pcm.length % 2));
  }

  /** Drops the recording, and stops turning the last one into text (Cancel while it works, a lock). */
  async cancel(): Promise<void> {
    const transcription = this.transcription;
    if (transcription) {
      this.transcription = null;
      this.transcribing = false;
      transcription.abort();
      this.opts.log.info("Voice: transcription cancelled");
      this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
    }
    const recording = this.recording;
    if (!recording) return;
    this.recording = null;
    await this.endRecording(recording);
    this.opts.log.info(`Voice: recording cancelled after ${(recording.bytes / BYTES_PER_SECOND).toFixed(1)} s`);
    this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
  }

  /**
   * Cancel, and let go of every dictation kept for Try again: VibeForge locked, or the window's
   * page went (a crash or a reload), so nobody is there to finish or retry one.
   */
  async forget(): Promise<void> {
    for (const kept of this.kept.values()) clearTimeout(kept.timer);
    this.kept.clear();
    await this.cancel();
  }

  async stop(prompt = ""): Promise<Dictation> {
    const recording = this.recording;
    if (!recording) throw new Error("Nothing is being recorded.");
    this.recording = null;
    const stoppedAt = Date.now();
    const pcm = await this.endRecording(recording);
    const seconds = pcm.length / BYTES_PER_SECOND;
    const extra: Pick<Dictation, "full" | "micStopped"> = { ...(recording.full ? { full: true } : {}), ...(recording.ended ? { micStopped: recording.ended } : {}) };
    const result = (empty: Dictation["empty"], text = ""): Dictation => ({ text, seconds, tookMs: Date.now() - stoppedAt, empty, ...extra });

    if (recording.error && pcm.length === 0) {
      this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
      this.opts.log.warn(`Voice: the recorder failed: ${recording.error}`);
      throw new Error(`The microphone could not be read: ${recording.error}`);
    }
    if (seconds < MIN_SECONDS) {
      this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
      return result("short");
    }
    if (peakLoudness(pcm) < SILENCE_RMS) {
      this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
      this.opts.log.info(`Voice: ${seconds.toFixed(1)} s of silence, not transcribed`);
      return result("silent");
    }
    const vadModel = this.vadModel();
    if (vadModel) {
      const detector = new SpeechDetector(vadModel);
      const win = vadModel.window;
      const frame = new Float32Array(win);
      const strideBytes = win * 2;
      let heardSpeech = false;
      for (let offset = 0; offset + strideBytes <= pcm.length; offset += strideBytes) {
        for (let i = 0; i < win; i += 1) {
          frame[i] = pcm.readInt16LE(offset + i * 2) / 32768;
        }
        if (detector.probability(frame) >= 0.35) {
          heardSpeech = true;
          break;
        }
      }
      if (!heardSpeech) {
        this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
        this.opts.log.info(`Voice: ${seconds.toFixed(1)} s contained no detected speech (VAD), not transcribed`);
        return result("silent");
      }
    }

    this.lastPrompt = prompt;
    return this.hearDictation(pcm, prompt, stoppedAt, extra);
  }

  /** A dictation kept after part or all of it couldn't be heard, heard again. */
  async retry(id: string): Promise<Dictation> {
    const kept = this.kept.get(id);
    if (!kept) throw new Error("That recording is no longer kept. Dictate it again.");
    if (this.transcribing) throw new Error("Still turning the last recording into text.");
    return this.hearDictation(kept.pcm, kept.prompt, Date.now(), {}, id);
  }

  /**
   * A dictation's words. One piece that can't be heard (a timeout, whisper-server restarting) no
   * longer loses the rest: what was heard comes back with GAP_MARK where it wasn't, and the audio
   * is kept for Try again (retryId), as it is when none of it could be heard (`failed`).
   */
  private async hearDictation(pcm: Buffer, prompt: string, since: number, extra: Pick<Dictation, "full" | "micStopped">, retryId?: string): Promise<Dictation> {
    const seconds = pcm.length / BYTES_PER_SECOND;
    const abort = new AbortController();
    this.transcription = abort;
    this.transcribing = true;
    this.opts.state({ phase: "transcribing", level: 0, seconds, speech: null });
    try {
      const heard = await this.words(pcm, prompt, seconds, since, "", TRANSCRIBE_TIMEOUT_MS, abort.signal);
      if (abort.signal.aborted) throw new Error(CANCELLED);
      const cleanText = phantom(heard.text, seconds) ? "" : heard.text;
      const done: Dictation = { text: cleanText, seconds, tookMs: Date.now() - since, empty: cleanText ? null : "nothing", ...extra };
      if (!heard.gaps) {
        if (retryId) this.unkeep(retryId);
        return done;
      }
      return { ...done, gaps: heard.gaps, retryId: this.keep(pcm, prompt, retryId) };
    } catch (error) {
      if (abort.signal.aborted) throw new Error(CANCELLED);
      const why = describeError(error).split("\n")[0];
      this.opts.log.warn(`Voice: transcription failed: ${why}`);
      return { text: "", seconds, tookMs: Date.now() - since, empty: null, ...extra, failed: why, retryId: this.keep(pcm, prompt, retryId) };
    } finally {
      if (this.transcription === abort) {
        this.transcription = null;
        this.transcribing = false;
        this.opts.state({ phase: "idle", level: 0, seconds: 0, speech: null });
      }
    }
  }

  /** Keeps a dictation's audio for Try again, in memory: its id. */
  private keep(pcm: Buffer, prompt: string, id: string = randomUUID()): string {
    const before = this.kept.get(id);
    if (before) clearTimeout(before.timer);
    this.kept.delete(id);
    while (this.kept.size >= KEPT_MAX) this.unkeep(this.kept.keys().next().value!);
    const timer = setTimeout(() => this.kept.delete(id), KEPT_MS);
    timer.unref();
    this.kept.set(id, { pcm, prompt, timer });
    return id;
  }

  private unkeep(id: string): void {
    const kept = this.kept.get(id);
    if (kept) clearTimeout(kept.timer);
    this.kept.delete(id);
  }

  /**
   * Words for speech recorded somewhere else: the phone page's mic, or one thing said in a call,
   * as 16 kHz mono s16le. The same checks and the same whisper as a recording here; the window's
   * own recording isn't touched.
   */
  async transcribe(pcm: Buffer, prompt = "", source: "phone" | "call" = "phone"): Promise<Dictation> {
    const from = source === "call" ? " in a call" : " from the phone";
    const startedAt = Date.now();
    const audio = pcm.subarray(0, pcm.length - (pcm.length % 2));
    const seconds = audio.length / BYTES_PER_SECOND;
    const result = (empty: Dictation["empty"], text = ""): Dictation => ({ text, seconds, tookMs: Date.now() - startedAt, empty });
    if (seconds < MIN_SECONDS) return result("short");
    if (peakLoudness(audio) < SILENCE_RMS) {
      this.opts.log.info(`Voice: ${seconds.toFixed(1)} s of silence${from}, not transcribed`);
      return result("silent");
    }
    const timeoutMs = source === "call" ? Math.max(20_000, Math.min(120_000, Math.round(seconds * 5000))) : TRANSCRIBE_TIMEOUT_MS;
    try {
      const heard = await this.words(audio, prompt, seconds, startedAt, from, timeoutMs);
      return { ...result(heard.text ? null : "nothing", heard.text), ...(heard.gaps ? { gaps: heard.gaps } : {}) };
    } catch (error) {
      this.opts.log.warn(`Voice: transcription${from} failed: ${describeError(error).split("\n")[0]}`);
      throw error;
    }
  }

  /** Whether speech can be turned into words here: whisper.cpp or sherpa-onnx and a matching model. */
  canTranscribe(): boolean {
    const active = this.resolveActiveModel();
    if (!active.model) return false;
    return modelBackend(active.model) === "sherpa" ? Boolean(active.sherpa.cli) : Boolean(active.server || active.cli);
  }

  /** Use only an idle, already loaded recognizer. transcribeLive uses the same
   * trimming, inference and cleanup as words(), without a CLI or file fallback. */
  async prepareTranscript(pcm: Buffer, prompt: string): Promise<(Dictation & { sttVia: string }) | null> {
    if (this.serverUses || this.dictating || (!this.sherpaWorker && !this.server)) return null;
    const active = this.resolveActiveModel();
    const worker = this.sherpaWorker ?? this.server;
    if (!worker || worker.model !== active.model || worker.language !== active.language) return null;
    const seconds = pcm.length / BYTES_PER_SECOND;
    if (seconds < MIN_SECONDS || peakLoudness(pcm) < SILENCE_RMS) return null;
    const start = Date.now();
    const text = await this.transcribeLive(pcm, prompt);
    if (!text || (this.sherpaWorker ?? this.server) !== worker) return null;
    return { text, seconds, tookMs: Date.now() - start, empty: null, sttVia: this.sherpaWorker ? "sherpa-onnx" : "whisper-server" };
  }

  /**
   * Fast partial words while someone is still speaking in a call: asks whichever warm recognizer
   * (`sherpa-onnx` stdio worker or `whisper-server`) is already loaded and idle, without writing
   * files or logging partial phrases. In-flight partials abort immediately when a final arrives.
   */
  async transcribeLive(pcm: Buffer, prompt = ""): Promise<string> {
    if (this.serverUses > 0) return "";
    const audio = pcm.subarray(0, pcm.length - (pcm.length % 2));
    const trimmed = trimSilence(audio, 100, 0.45);
    if (trimmed.length / BYTES_PER_SECOND < MIN_SECONDS || peakLoudness(trimmed) < SILENCE_RMS) return "";

    const worker = this.sherpaWorker;
    if (worker && worker.readyDone && running(worker.child)) {
      this.serverUses += 1;
      try {
        // A peek that takes too long is let go, not the warm worker with it: the next final would
        // have to load the model again.
        const job = worker.queue.then(() => worker.send(trimmed, this.opts.peekTimeoutMs ?? LIVE_PEEK_TIMEOUT_MS, true));
        worker.queue = job.then(
          () => undefined,
          () => undefined,
        );
        return cleanTranscript(await job);
      } catch {
        return "";
      } finally {
        this.serverUses -= 1;
        this.touchServer();
      }
    }

    const server = this.server;
    if (!server || server.port <= 0 || !running(server.child)) return "";
    const bin = this.whisper().server;
    if (!bin) return "";
    const abort = new AbortController();
    this.liveAbort?.abort();
    this.liveAbort = abort;
    try {
      const raw = await this.viaServer(bin, server.model, server.language, trimmed, prompt, LIVE_PEEK_TIMEOUT_MS, abort.signal);
      return cleanTranscript(raw);
    } catch {
      return "";
    } finally {
      if (this.liveAbort === abort) this.liveAbort = null;
    }
  }

  /**
   * What whisper or sherpa-onnx heard in `pcm`, tidied. A recording longer than the model takes
   * well at once (pieceSeconds) is cut at its pauses and heard piece by piece; quiet pieces are skipped.
   * `timeoutMs` is for each piece.
   */
  private async words(pcm: Buffer, prompt: string, seconds: number, since: number, from: string, timeoutMs: number, signal?: AbortSignal): Promise<{ text: string; gaps: number }> {
    // Cancel any in-flight live partial immediately so the final utterance does not queue behind it.
    this.liveAbort?.abort();
    this.liveAbort = null;

    const active = this.resolveActiveModel();
    this.checkReady({ model: active.model, server: active.server, cli: active.cli, sherpa: active.sherpa.cli }, false, true);
    const model = active.model!;
    const trimmed = trimSilence(pcm, 100, 0.45);
    const pieces = splitAtPauses(trimmed, pieceSeconds(model));
    const said: string[] = [];
    let via = "";
    let tried = 0;
    let gaps = 0;
    let first: unknown = null;
    // After whisper-server fails once, the rest of the pieces go straight to whisper-cli.
    let server = active.server;
    for (const [index, whole] of pieces.entries()) {
      if (signal?.aborted) throw new Error(CANCELLED);
      const piece = pieces.length > 1 ? trimSilence(whole, 100, 0.45) : whole;
      if (pieces.length > 1 && peakLoudness(piece) < SILENCE_RMS) continue;
      tried += 1;
      try {
        const heard = await this.hear(model, active.language, piece, prompt, timeoutMs, server, active.cli, signal);
        via = heard.via;
        if (via === "whisper-cli") server = null;
        const text = cleanTranscript(heard.raw);
        if (text) said.push(text);
      } catch (error) {
        if (signal?.aborted) throw new Error(CANCELLED);
        // One piece lost is marked where it was; the others are still heard.
        gaps += 1;
        first ??= error;
        said.push(GAP_MARK);
        this.opts.log.warn(`Voice: piece ${index + 1} of ${pieces.length}${from} could not be heard: ${describeError(error).split("\n")[0]}`);
      }
    }
    if (tried > 0 && gaps === tried) throw first;
    const text = said.join(" ");
    const sttMs = Date.now() - since;
    this.lastStt = { sttMs, sttVia: via };
    const split = pieces.length > 1 ? ` in ${pieces.length} pieces${gaps ? `, ${gaps} not heard` : ""}` : "";
    this.opts.log.info(`Voice: ${seconds.toFixed(1)} s${from} transcribed in ${(sttMs / 1000).toFixed(1)} s by ${via || "nothing (all quiet)"} with ${path.basename(model)}${split}`);
    return { text, gaps };
  }

  /** One stretch of speech through the model's runtime: sherpa-onnx, or whisper-server with whisper-cli behind it. */
  private async hear(
    model: string,
    language: string,
    pcm: Buffer,
    prompt: string,
    timeoutMs: number,
    server: string | null,
    cli: string | null,
    signal?: AbortSignal,
  ): Promise<{ via: string; raw: string }> {
    if (modelBackend(model) === "sherpa") return this.viaSherpa(model, language, pcm, prompt, timeoutMs);
    const seconds = pcm.length / BYTES_PER_SECOND;
    if (server) {
      try {
        return { via: "whisper-server", raw: await this.viaServer(server, model, language, pcm, prompt, timeoutMs, signal) };
      } catch (error) {
        // Cancelled: nothing falls back.
        if (!cli || signal?.aborted) throw error;
        this.opts.log.warn(`Voice: whisper-server failed (${describeError(error).split("\n")[0]}), falling back to whisper-cli`);
        this.stopServer();
      }
    }
    return { via: "whisper-cli", raw: await this.viaCli(cli as string, model, language, pcm, prompt, seconds, timeoutMs, signal) };
  }

  // ---------------------------------------------------------------- a call's microphone

  /** Dictation has the microphone, or is turning what it recorded into words. */
  get dictating(): boolean {
    return this.recording !== null || this.transcribing;
  }

  private vad: VadModel | null | undefined;

  /**
   * A speech detector for one call, or null when its model can't be read (the call then listens
   * by loudness). VIBEFORGE_VAD_MODEL names another file, or "off".
   */
  private detector(): SpeechDetector | null {
    const model = this.vadModel();
    return model ? new SpeechDetector(model) : null;
  }

  /** Only PipeWire's own recorder can be pointed at the echo-cancelled microphone, and its client and `pw-cli` set that up. */
  private canCancelEcho(recorder: Recorder | null): boolean {
    return recorder?.label === "pw-record" && process.env.VIBEFORGE_ECHO_CANCEL !== "off" && Boolean(this.opts.resolveBin("pipewire") && this.opts.resolveBin("pw-cli"));
  }

  /** The detector's model, read once. */
  private vadModel(): VadModel | null {
    if (this.vad === undefined) {
      const named = process.env.VIBEFORGE_VAD_MODEL?.trim();
      const file = named && named !== "off" ? named : !named && this.opts.appRoot ? path.join(this.opts.appRoot, "resources", "vad", VAD_MODEL.file) : null;
      this.vad = null;
      if (file) {
        try {
          this.vad = readVadModel(fs.readFileSync(file));
        } catch (error) {
          this.opts.log.warn(`Voice: no speech detector, listening by loudness: ${describeError(error)}`);
        }
      }
    }
    return this.vad;
  }

  /**
   * Opens the microphone for a call and keeps it open: each thing said arrives by itself, cut out
   * where the speaker paused. Silence is dropped as it comes and nothing is written anywhere. While
   * a dictation is recording, the words are that dictation's and the call hears nothing.
   *
   * With `cancelEcho`, PipeWire is first asked to take the speakers' sound out of the microphone
   * (electron/echo.ts); the recorder starts once that is there, or without it when this machine can't.
   */
  openEar(on: EarEvents, cancelEcho = false, opts?: { hotwords?: string }): Ear {
    if (this.ear) throw new Error("A call is already listening.");
    const active = this.resolveActiveModel();
    const recorder = this.recorder();
    this.checkReady({ recorder: recorder?.label ?? null, model: active.model, server: active.server, cli: active.cli, sherpa: active.sherpa.cli }, true);
    if (!recorder) throw new Error("No recorder found. VibeForge records with pw-record (PipeWire), parec or arecord.");

    const ear: OpenEar = {
      child: null,
      echo: null,
      segmenter: new Segmenter({ detector: this.detector() }),
      deaf: false,
      skipped: false,
      lastLevelAt: 0,
      reconnected: false,
      reconnectTimer: null,
    };
    this.ear = ear;
    const wantsEcho = cancelEcho && this.canCancelEcho(recorder);
    if (wantsEcho) {
      void startEchoCancel({ resolveBin: this.opts.resolveBin, dir: path.join(this.opts.dataRoot, "voice"), log: this.opts.log })
        .catch(() => null)
        .then((echo) => {
          if (this.ear !== ear) {
            echo?.stop();
            return;
          }
          ear.echo = echo;
          this.record(ear, (echo && planRecorder(this.opts.resolveBin, undefined, echo.target)) || recorder, on);
        });
    } else {
      this.record(ear, recorder, on);
    }
    this.opts.log.info(`Voice: a call is listening with ${recorder.label}${ear.segmenter.detects ? " and the speech detector" : ", by loudness"}`);
    // The model loads while the first thing is being said, and stays loaded for the call.
    this.warmRecognizer(active, opts?.hotwords ?? "");
    return {
      deaf: (deaf) => {
        ear.deaf = deaf;
      },
      close: () => {
        if (this.ear !== ear) return;
        this.ear = null;
        this.closeEar(ear);
        this.opts.log.info("Voice: the call's microphone closed");
      },
      pendingFinal: () => ear.deaf || this.recording ? undefined : ear.segmenter.pendingFinal(),
      peek: () => (ear.deaf || this.recording ? Buffer.alloc(0) : ear.segmenter.peek()),
      setWaiting: (waiting) => ear.segmenter.setWaiting(waiting),
      get ready() {
        return ear.child !== null;
      },
      get detects() {
        return ear.segmenter.detects;
      },
      get cancelsEcho() {
        return Boolean(ear.echo?.running);
      },
    };
  }

  private closeEar(ear: OpenEar): void {
    if (ear.reconnectTimer) {
      clearTimeout(ear.reconnectTimer);
      ear.reconnectTimer = null;
    }
    if (ear.child && ear.child.exitCode === null && ear.child.signalCode === null) ear.child.kill("SIGTERM");
    ear.echo?.stop();
  }

  /** Starts a call's recorder and passes on what it hears. */
  private record(ear: OpenEar, recorder: Recorder, on: EarEvents): void {
    const child = spawn(recorder.argv[0], recorder.argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const firstReady = ear.child === null;
    ear.child = child;
    if (firstReady) on.ready?.();
    let stderr = "";
    let failed = "";
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-2000);
    });
    child.on("error", (error) => {
      failed = describeError(error);
    });
    child.on("close", (code) => {
      if (this.ear !== ear || ear.child !== child) return;
      const why = failed || stderr.trim().split("\n").pop() || `${recorder.label} exited with code ${code}`;
      if (!ear.reconnected && recorder.label === "pw-record") {
        ear.reconnected = true;
        ear.child = null;
        this.opts.log.warn(`Voice: ${recorder.label} exited unexpectedly (${why}); reconnecting in ${EAR_RECONNECT_MS} ms`);
        ear.reconnectTimer = setTimeout(() => {
          ear.reconnectTimer = null;
          if (this.ear !== ear) return;
          const fallback =
            (ear.echo?.running ? planRecorder(this.opts.resolveBin, undefined, ear.echo.target) : null) ??
            (() => {
              ear.echo?.stop();
              ear.echo = null;
              return planRecorder(this.opts.resolveBin, process.env.VIBEFORGE_VOICE_RECORDER);
            })();
          if (!fallback) {
            this.ear = null;
            on.closed(why);
            return;
          }
          ear.segmenter.reset();
          this.record(ear, fallback, on);
        }, EAR_RECONNECT_MS);
        ear.reconnectTimer.unref();
        return;
      }
      this.ear = null;
      ear.echo?.stop();
      this.opts.log.warn(`Voice: the call's microphone closed: ${why}`);
      on.closed(why);
    });
    child.stdout?.on("data", (data: Buffer) => {
      if (this.ear !== ear || ear.child !== child) return;
      if (ear.deaf || this.recording) {
        if (!ear.skipped) {
          ear.skipped = true;
          ear.segmenter.reset();
          on.level(0, false, 0);
        }
        return;
      }
      ear.skipped = false;
      const heard = ear.segmenter.push(data);
      const now = Date.now();
      // What was said first, then the level: whoever listens knows it has something to answer
      // before it hears that the room went quiet.
      for (const pcm of heard.utterances) on.heard(pcm);
      if (heard.utterances.length || now - ear.lastLevelAt >= LEVEL_EVERY_MS) {
        ear.lastLevelAt = now;
        on.level(heard.level, heard.hearing, heard.speechMs);
      }
    });
  }

  // ---------------------------------------------------------------- whisper & sherpa-onnx

  private ensureServer(bin: string, model: string, language: string): Promise<void> {
    this.touchServer();
    const current = this.server;
    if (current && current.model === model && current.language === language && (!current.child || running(current.child))) return current.ready;
    this.stopServer();
    const server: Server = {
      child: null as unknown as ChildProcess,
      port: 0,
      model,
      language,
      ready: Promise.resolve(),
      readyDone: false,
      verifiedPid: 0,
      verifiedPort: 0,
    };
    server.ready = (async () => {
      server.port = await freePort();
      if (this.server !== server) throw new Error("whisper-server start cancelled.");
      const child = spawn(bin, serverArgs({ model, language, port: server.port, threads: whisperThreads(os.cpus().length) }), { stdio: ["ignore", "ignore", "pipe"] });
      if (this.server !== server) {
        child.kill("SIGTERM");
        throw new Error("whisper-server start cancelled.");
      }
      server.child = child;
      let stderr = "";
      child.stderr?.on("data", (data: Buffer) => {
        stderr = (stderr + data.toString()).slice(-4000);
      });
      child.on("close", (code) => {
        if (this.server === server) this.server = null;
        if (code) this.opts.log.warn(`Voice: whisper-server exited with code ${code}: ${stderr.trim().split("\n").pop() ?? ""}`);
      });
      const started = Date.now();
      this.opts.log.info(`Voice: starting whisper-server with ${path.basename(model)}`);
      while (Date.now() - started < SERVER_READY_MS) {
        // Stopped while it loads (the idle timer, a quit, another model): a SIGTERM leaves no exit
        // code, only a signal, and a server replaced is no longer this one's to wait for.
        if (this.server !== server) throw new Error("whisper-server start cancelled.");
        if (!running(child)) throw new Error(`whisper-server stopped: ${stderr.trim().split("\n").pop() || `exit ${server.child?.exitCode ?? server.child?.signalCode}`}`);
        // Wait until the listening socket belongs to this child before trusting /health.
        if (process.platform === "linux" && (!child.pid || !pidOwnsLoopbackPort(child.pid, server.port))) {
          await new Promise((resolve) => setTimeout(resolve, 150));
          continue;
        }
        try {
          const response = await fetch(`http://127.0.0.1:${server.port}/health`, { signal: AbortSignal.timeout(1000) });
          if (response.ok) {
            if (process.platform === "linux" && (!child.pid || !pidOwnsLoopbackPort(child.pid, server.port))) {
              throw new Error("whisper-server port is held by another process.");
            }
            server.verifiedPid = child.pid ?? 0;
            server.verifiedPort = server.port;
            server.readyDone = true;
            this.opts.log.info(`Voice: whisper-server ready in ${((Date.now() - started) / 1000).toFixed(1)} s`);
            return;
          }
        } catch (error) {
          if (error instanceof Error && error.message === "whisper-server port is held by another process.") throw error;
          /* not listening yet */
        }
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      throw new Error("whisper-server did not start in time.");
    })();
    this.server = server;
    server.ready.catch(() => {
      if (this.server === server) this.stopServer();
    });
    return server.ready;
  }

  private ensureSherpaWorker(model: string, language: string, prompt = ""): Promise<SherpaWorker> {
    this.touchServer();
    const current = this.sherpaWorker;
    // The warm worker is used as long as it listens out for every name asked for: one started
    // without them (warming up before the names were known) would drop them unheard.
    const wanted = prompt ? extractVocabularyTerms(prompt, 30) : [];
    if (current && current.model === model && current.language === language && running(current.child) && (!current.usesHotwords || wanted.every((term) => current.hotwords.includes(term)))) {
      return current.ready.then(() => current);
    }
    if (process.env.VIBEFORGE_SHERPA_NO_SERVER === "1") return Promise.reject(new Error("sherpa-onnx worker disabled"));
    const sherpa = this.sherpa();
    const python = this.opts.resolveBin("python3");
    if (!sherpa.cApiLib || !python) return Promise.reject(new Error("sherpa-onnx worker unavailable"));
    let names: string[];
    try {
      names = fs.readdirSync(model);
    } catch (error) {
      return Promise.reject(error);
    }
    const spec = resolveSherpaModel(model, names);
    if (!spec) return Promise.reject(new Error(`sherpa-onnx model incomplete at ${model}`));

    this.stopServer();
    let hotwordsDir: string | null = null;
    let hotwordsFile: string | undefined;
    if (spec.kind === "nemo_transducer" && wanted.length) {
      const content = sherpaHotwordsContent(wanted);
      if (content) {
        try {
          hotwordsDir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-hotwords-"));
          hotwordsFile = path.join(hotwordsDir, "hotwords.txt");
          fs.writeFileSync(hotwordsFile, content, { mode: 0o600 });
        } catch {
          if (hotwordsDir) fs.rmSync(hotwordsDir, { recursive: true, force: true });
          hotwordsDir = null;
          hotwordsFile = undefined;
        }
      }
    }
    const cleanupHotwords = () => {
      if (!hotwordsDir) return;
      const dir = hotwordsDir;
      hotwordsDir = null;
      fs.rmSync(dir, { recursive: true, force: true });
    };
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(sherpa.libDir ? { LD_LIBRARY_PATH: [sherpa.libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {}),
    };
    const payload = JSON.stringify({
      ...spec,
      cApiLib: sherpa.cApiLib,
      language,
      threads: whisperThreads(os.cpus().length),
      ...(hotwordsFile ? { hotwordsFile, hotwordsScore: 1.5, maxActivePaths: 4 } : {}),
    });
    const child = spawn(python, sherpaWorkerArgs(payload), { env, stdio: ["pipe", "pipe", "pipe"] });
    let stderr = "";
    let stdoutBuf = "";
    let closedError: Error | null = null;
    const queuedLines: string[] = [];
    const waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
    const failAll = (err: Error) => {
      closedError = err;
      while (waiters.length) waiters.shift()!.reject(err);
    };
    child.stderr?.on("data", (data: Buffer) => {
      stderr = (stderr + data.toString()).slice(-4000);
    });
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf("\n");
      while (nl >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line) {
          const waiter = waiters.shift();
          if (waiter) waiter.resolve(line);
          else queuedLines.push(line);
        }
        nl = stdoutBuf.indexOf("\n");
      }
    });
    child.on("error", (err) => {
      cleanupHotwords();
      failAll(new Error(describeError(err)));
    });
    child.on("close", (code) => {
      cleanupHotwords();
      if (this.sherpaWorker === worker) this.sherpaWorker = null;
      failAll(new Error(`sherpa-onnx worker exited (${code ?? "?"}): ${stderr.trim().split("\n").pop() ?? ""}`));
    });
    const nextLine = (timeoutMs: number, abandon = false): Promise<string> => {
      if (queuedLines.length) return Promise.resolve(queuedLines.shift()!);
      if (closedError) return Promise.reject(closedError);
      return new Promise<string>((resolve, reject) => {
        const entry = {
          resolve: (line: string) => {
            clearTimeout(timer);
            resolve(line);
          },
          reject: (err: Error) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          if (abandon) {
            // A peek: its answer still comes, in its turn, and is dropped there. The warm worker
            // stays, so the next final doesn't load the model again.
            entry.resolve = () => undefined;
            entry.reject = () => undefined;
          } else {
            const idx = waiters.indexOf(entry);
            if (idx >= 0) waiters.splice(idx, 1);
            // Its answer would still come, and be taken as the next request's: the worker goes, and the
            // next request starts a fresh one.
            child.kill("SIGKILL");
          }
          reject(new Error("sherpa-onnx worker timed out."));
        }, timeoutMs);
        waiters.push(entry);
      });
    };

    const started = Date.now();
    this.opts.log.info(`Voice: starting sherpa-onnx worker with ${path.basename(model)}`);
    const worker: SherpaWorker = {
      child,
      model,
      language,
      ready: Promise.resolve(),
      readyDone: false,
      hotwordsDir,
      hotwords: spec.kind === "nemo_transducer" ? wanted : [],
      usesHotwords: spec.kind === "nemo_transducer",
      queue: Promise.resolve(),
      send: async (pcm: Buffer, timeoutMs = TRANSCRIBE_TIMEOUT_MS, abandon = false) => {
        const frame = Buffer.allocUnsafe(4 + pcm.length);
        frame.writeUInt32LE(pcm.length, 0);
        pcm.copy(frame, 4);
        await new Promise<void>((resolve, reject) => child.stdin!.write(frame, (err) => (err ? reject(err) : resolve())));
        const line = await nextLine(timeoutMs, abandon);
        const parsed = JSON.parse(line) as { ok?: boolean; text?: unknown; error?: unknown };
        if (!parsed.ok) throw new Error(`sherpa-onnx: ${String(parsed.error ?? "failed")}`);
        return typeof parsed.text === "string" ? parsed.text : "";
      },
    };
    worker.ready = (async () => {
      const first = await nextLine(SERVER_READY_MS);
      const parsed = JSON.parse(first) as { ready?: boolean };
      if (!parsed.ready) throw new Error("sherpa-onnx worker did not report ready");
      worker.readyDone = true;
      this.opts.log.info(`Voice: sherpa-onnx ready in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    })();
    this.sherpaWorker = worker;
    worker.ready.catch(() => {
      cleanupHotwords();
      if (this.sherpaWorker === worker) this.stopServer();
    });
    return worker.ready.then(() => worker);
  }

  private touchServer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      // A recording (up to 15 minutes), an answer on its way or a call still needs it, and one still
      // loading is about to be used: stopped then, whoever waits for it waited for nothing.
      if (this.recording || this.serverUses > 0 || this.ear || this.loading()) this.touchServer();
      else this.stopServer();
    }, this.opts.serverIdleMs ?? SERVER_IDLE_MS);
    this.idleTimer.unref();
  }

  /** A warm recognizer is starting and hasn't said it is ready yet. */
  private loading(): boolean {
    return Boolean((this.server && !this.server.readyDone) || (this.sherpaWorker && !this.sherpaWorker.readyDone));
  }

  private stopServer(): void {
    this.liveAbort?.abort();
    this.liveAbort = null;
    const server = this.server;
    this.server = null;
    if (running(server?.child)) server.child.kill("SIGTERM");
    const worker = this.sherpaWorker;
    this.sherpaWorker = null;
    if (running(worker?.child)) worker.child.kill("SIGTERM");
    if (worker?.hotwordsDir) {
      fs.rmSync(worker.hotwordsDir, { recursive: true, force: true });
      worker.hotwordsDir = null;
    }
  }

  private async viaServer(
    bin: string,
    model: string,
    language: string,
    pcm: Buffer,
    prompt: string,
    timeoutMs = TRANSCRIBE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<string> {
    await this.ensureServer(bin, model, language);
    const server = this.server;
    if (!server || server.port <= 0 || !running(server.child)) {
      throw new Error("whisper-server is not running.");
    }
    if (
      process.platform === "linux" &&
      (server.child.pid !== server.verifiedPid || server.port !== server.verifiedPort)
    ) {
      if (!server.child.pid || !pidOwnsLoopbackPort(server.child.pid, server.port)) {
        this.stopServer();
        throw new Error("whisper-server port is held by another process.");
      }
      server.verifiedPid = server.child.pid;
      server.verifiedPort = server.port;
    }
    const form = new FormData();
    form.append("file", new Blob([new Uint8Array(wavFile(pcm))], { type: "audio/wav" }), "speech.wav");
    form.append("response_format", "json");
    form.append("language", language);
    if (prompt) form.append("prompt", prompt);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const fetchSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    this.serverUses += 1;
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/inference`, { method: "POST", body: form, signal: fetchSignal });
      if (!response.ok) throw new Error(`whisper-server answered ${response.status}`);
      const json = (await response.json()) as { text?: unknown; error?: unknown };
      if (typeof json.error === "string") throw new Error(`whisper-server: ${json.error}`);
      return typeof json.text === "string" ? json.text : "";
    } finally {
      this.serverUses -= 1;
      this.touchServer();
    }
  }

  private async viaCli(
    bin: string,
    model: string,
    language: string,
    pcm: Buffer,
    prompt: string,
    seconds?: number,
    timeoutMs = TRANSCRIBE_TIMEOUT_MS,
    signal?: AbortSignal,
  ): Promise<string> {
    if (signal?.aborted) throw new Error(CANCELLED);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-voice-"));
    const file = path.join(dir, "speech.wav");
    try {
      fs.writeFileSync(file, wavFile(pcm), { mode: 0o600 });
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(bin, cliArgs({ model, file, language, prompt, threads: whisperThreads(os.cpus().length), seconds }), { stdio: ["ignore", "pipe", "pipe"] });
        this.cliRuns.set(child, dir);
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        // Cancelled: the audio's folder goes as soon as whisper-cli has.
        signal?.addEventListener("abort", () => child.kill("SIGKILL"), { once: true });
        child.stdout?.on("data", (data: Buffer) => (stdout += data.toString()));
        child.stderr?.on("data", (data: Buffer) => (stderr = (stderr + data.toString()).slice(-4000)));
        child.on("error", reject);
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          this.cliRuns.delete(child);
          if (code === 0) resolve(stdout);
          else reject(new Error(`whisper-cli ${signal ? `was stopped (${signal})` : `exited with code ${code}`}: ${stderr.trim().split("\n").pop() ?? ""}`));
        });
      });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  private async viaSherpa(model: string, language: string, pcm: Buffer, prompt = "", timeoutMs = TRANSCRIBE_TIMEOUT_MS): Promise<{ via: string; raw: string }> {
    const sherpa = this.sherpa();
    if (!sherpa.cli) throw new Error("sherpa-onnx is not installed. Settings → Voice can download it.");
    let worker: SherpaWorker | null = null;
    try {
      worker = await this.ensureSherpaWorker(model, language, prompt);
    } catch {
      worker = null;
    }
    if (worker) {
      this.serverUses += 1;
      try {
        const job = worker.queue.then(() => worker!.send(pcm, timeoutMs));
        worker.queue = job.then(
          () => undefined,
          () => undefined,
        );
        return { via: "sherpa-onnx", raw: await job };
      } catch (error) {
        this.opts.log.warn(`Voice: sherpa-onnx worker failed (${describeError(error).split("\n")[0]}), falling back to sherpa-onnx-offline`);
        this.stopServer();
      } finally {
        this.serverUses -= 1;
        this.touchServer();
      }
    }
    return { via: "sherpa-onnx-offline", raw: await this.viaSherpaCli(sherpa, model, language, wavFile(pcm), prompt, timeoutMs) };
  }

  private async viaSherpaCli(
    sherpa: SherpaRuntime,
    model: string,
    language: string,
    wav: Buffer,
    prompt = "",
    timeoutMs = TRANSCRIBE_TIMEOUT_MS,
  ): Promise<string> {
    const spec = resolveSherpaModel(model, fs.readdirSync(model));
    if (!spec) throw new Error(`The ONNX model at ${path.basename(model)} is incomplete.`);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-voice-"));
    const file = path.join(dir, "speech.wav");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...(sherpa.libDir ? { LD_LIBRARY_PATH: [sherpa.libDir, process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") } : {}),
    };
    const runCli = (hotwordsFile?: string) =>
      new Promise<string>((resolve, reject) => {
        const child = spawn(
          sherpa.cli!,
          sherpaCliArgs(spec, { wavFile: file, language, threads: whisperThreads(os.cpus().length), hotwordsFile }),
          { env, stdio: ["ignore", "pipe", "pipe"] },
        );
        this.cliRuns.set(child, dir);
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
        child.stdout?.on("data", (data: Buffer) => (stdout += data.toString()));
        child.stderr?.on("data", (data: Buffer) => (stderr = (stderr + data.toString()).slice(-8000)));
        child.on("error", reject);
        child.on("close", (code, signal) => {
          clearTimeout(timer);
          this.cliRuns.delete(child);
          if (code === 0) resolve(parseSherpaOutput(`${stdout}\n${stderr}`));
          else reject(new Error(`sherpa-onnx-offline ${signal ? `was stopped (${signal})` : `exited with code ${code}`}: ${stderr.trim().split("\n").pop() ?? ""}`));
        });
      });
    try {
      fs.writeFileSync(file, wav, { mode: 0o600 });
      let hotwordsFile: string | undefined;
      if (spec.kind === "nemo_transducer" && prompt) {
        const content = sherpaHotwordsContent(extractVocabularyTerms(prompt, 30));
        if (content) {
          hotwordsFile = path.join(dir, "hotwords.txt");
          fs.writeFileSync(hotwordsFile, content, { mode: 0o600 });
        }
      }
      if (hotwordsFile) {
        try {
          return await runCli(hotwordsFile);
        } catch {
          return await runCli(undefined);
        }
      }
      return await runCli(undefined);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------- models

  /** Downloads a speech-to-text model (and sherpa-onnx when an ONNX model needs it) or a Piper voice; progress arrives as status changes. */
  startDownload(kind: DownloadKind, id: string): void {
    if (this.opts.offline?.()) {
      throw new Error("Blocked while Strict Offline Mode is on.");
    }
    let sherpaArchive: string | null = null;
    const files: Download[] | null =
      kind === "model"
        ? (() => {
            const choice = MODEL_CATALOG.find((item) => item.id === id);
            if (!choice) return null;
            const list: Download[] = modelFiles(choice).map((part) => ({
              url: part.url,
              target: path.join(this.modelDir(), part.relPath),
              bytes: part.bytes,
              sha256: part.sha256,
            }));
            if (choice.backend === "sherpa" && !this.sherpa().cli) {
              const build = SHERPA_PIN.builds[process.arch];
              if (!build) throw new Error(`sherpa-onnx ${SHERPA_PIN.version} is not available for ${process.arch}.`);
              sherpaArchive = path.join(this.opts.dataRoot, build.file);
              list.push({ url: build.url, target: sherpaArchive, bytes: build.bytes, sha256: build.sha256 });
            }
            return list;
          })()
        : kind === "sherpa"
          ? (() => {
              const build = SHERPA_PIN.builds[process.arch];
              if (!build) return null;
              sherpaArchive = path.join(this.opts.dataRoot, build.file);
              return [{ url: build.url, target: sherpaArchive, bytes: build.bytes, sha256: build.sha256 }];
            })()
          : (() => {
              const choice = VOICE_CATALOG.find((item) => item.id === id);
              if (!choice) return null;
              const urls = voiceUrls(choice);
              const base = path.join(this.voiceDir(), `${choice.id}.onnx`);
              return [
                { url: urls.model, target: base, ...choice.model },
                { url: urls.config, target: `${base}.json`, ...choice.config },
              ];
            })();
    if (!files) throw new Error(`Unknown ${kind} ${id}`);
    if (this.download) throw new Error("Something is already downloading.");
    const abort = new AbortController();
    const download = { kind, id, received: 0, total: files.reduce((sum, file) => sum + file.bytes, 0), abort };
    this.download = download;
    this.downloadError = null;
    this.opts.changed();
    let lastChanged = 0;
    this.opts.log.info(`Voice: downloading ${kind} ${id}`);
    void downloadFiles(files, {
      signal: abort.signal,
      progress: (received, total) => {
        download.received = received;
        download.total = total;
        if (Date.now() - lastChanged > 400) {
          lastChanged = Date.now();
          this.opts.changed();
        }
      },
    })
      .then(async (bytes) => {
        // A runtime that won't unpack leaves the model it came with: those files were checked, and only
        // the archive (removed below either way) is at fault.
        if (sherpaArchive) await unpackSherpaArchive(sherpaArchive, path.join(this.opts.dataRoot, "sherpa-onnx"), process.arch);
        this.opts.log.info(`Voice: downloaded ${kind} ${id} (${Math.round(bytes / 1_000_000)} MB)`);
      })
      .catch((error: unknown) => {
        if (abort.signal.aborted) return;
        this.downloadError = describeError(error).split("\n")[0];
        this.opts.log.warn(`Voice: downloading ${kind} ${id} failed: ${this.downloadError}`);
      })
      .finally(() => {
        if (sherpaArchive) fs.rmSync(sherpaArchive, { force: true });
        this.download = null;
        this.invalidateCache();
        this.opts.changed();
      });
  }

  stopDownload(): void {
    this.download?.abort.abort();
  }

  dispose(): void {
    if (this.recording) {
      clearTimeout(this.recording.timer);
      this.recording.child.kill("SIGTERM");
      this.recording = null;
    }
    if (this.ear) {
      this.closeEar(this.ear);
      this.ear = null;
    }
    this.download?.abort.abort();
    this.transcription?.abort();
    this.transcription = null;
    for (const kept of this.kept.values()) clearTimeout(kept.timer);
    this.kept.clear();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.stopServer();
    this.speaker.dispose();
    // A quit mid-transcription: the recording is someone's voice, so it doesn't stay in /tmp.
    for (const [child, dir] of this.cliRuns) {
      child.kill("SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
    this.cliRuns.clear();
  }
}
