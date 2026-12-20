import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LogFile } from "../../src/core/log.js";
import type { VoiceSettings } from "../../src/core/types.js";
import { DEFAULT_DICTATE_KEYS } from "../../src/shared/dictation.js";

// Dictation from the window's side: a stand-in microphone (VIBEFORGE_VOICE_RECORDER) and a
// stand-in whisper-cli or sherpa-onnx worker. Nothing here reaches a real microphone or model.

vi.mock("electron", () => ({ net: {} }));

const { CANCELLED, GAP_MARK, sweepVoiceTemp, Voice } = await import("../../electron/voice.js");

const BYTES_PER_SECOND = 32_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-voice-dictation-"));
}

function tone(seconds: number): Buffer {
  const pcm = Buffer.alloc(Math.round(seconds * BYTES_PER_SECOND));
  for (let i = 0; i < pcm.length / 2; i += 1) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * 0.5 * 32_767), i * 2);
  return pcm;
}

/** About 40 s of speech with a pause in the middle: two pieces for whisper's 30 s window. */
function longSpeech(): Buffer {
  return Buffer.concat([tone(20), Buffer.alloc(BYTES_PER_SECOND * 2), tone(20)]);
}

async function until(check: () => boolean, what: string, ms = 15_000): Promise<void> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (check()) return;
  throw new Error(`Timed out waiting for ${what}`);
}

const started: number[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  // Nothing a test started outlives it.
  for (const pid of started.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

interface Setup {
  /** A shell script standing in for whisper-cli. */
  cli?: string;
  /** Stand-in sherpa worker (a python3 that is Node). */
  python?: string;
  full?: () => void;
  peekTimeoutMs?: number;
}

function dictation(opts: Setup) {
  const dataRoot = tempDir();
  const bin = tempDir();
  const states: string[] = [];
  let cli: string | null = null;
  if (opts.cli) {
    cli = path.join(bin, "whisper-cli");
    fs.writeFileSync(cli, `#!/bin/sh\n${opts.cli}\n`, { mode: 0o755 });
    fs.mkdirSync(path.join(dataRoot, "models"), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));
  }
  let python: string | null = null;
  if (opts.python) {
    python = path.join(bin, "python3");
    fs.writeFileSync(python, `#!/usr/bin/env node\n${opts.python}\n`, { mode: 0o755 });
    const runtime = path.join(dataRoot, "sherpa-onnx");
    fs.mkdirSync(path.join(runtime, "bin"), { recursive: true });
    fs.mkdirSync(path.join(runtime, "lib"), { recursive: true });
    fs.writeFileSync(path.join(runtime, "bin", "sherpa-onnx-offline"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(path.join(runtime, "lib", "libsherpa-onnx-c-api.so"), "so");
    const parakeet = path.join(dataRoot, "models", "parakeet-tdt-0.6b-v3-int8");
    fs.mkdirSync(parakeet, { recursive: true });
    fs.writeFileSync(path.join(parakeet, "encoder.int8.onnx"), Buffer.alloc(150_000));
    for (const name of ["decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]) fs.writeFileSync(path.join(parakeet, name), "x");
  }
  const settings: VoiceSettings = { model: "", language: "en", talkBack: false, speaker: "", agent: "", keys: { ...DEFAULT_DICTATE_KEYS }, mouseButton: "off", sendButton: "pointer", talkOver: "auto" };
  const log = { info: () => undefined, warn: () => undefined } as unknown as LogFile;
  const instance = new Voice({
    log,
    home: tempDir(),
    dataRoot,
    settings: () => settings,
    resolveBin: (name) => (name === "whisper-cli" ? cli : name === "python3" ? python : null),
    state: (state) => states.push(state.phase),
    changed: () => undefined,
    speaking: () => undefined,
    language: () => "en",
    controlSocket: path.join(dataRoot, "control.sock"),
    launcher: () => "vibeforge",
    full: opts.full,
    peekTimeoutMs: opts.peekTimeoutMs,
  });
  const recorded = () => (instance as unknown as { recording: { bytes: number } | null }).recording?.bytes ?? 0;
  return { instance, bin, dataRoot, states, recorded };
}

/** A microphone that plays `audio` and then holds still (or does `then`), writing its pid down. */
function microphone(bin: string, audio: Buffer, then = "exec sleep 30"): string {
  const file = path.join(bin, "speech.raw");
  fs.writeFileSync(file, audio);
  return `echo $$ >> ${JSON.stringify(path.join(bin, "mic-pids"))}; cat ${JSON.stringify(file)}; ${then}`;
}

function micPids(bin: string): number[] {
  try {
    return fs.readFileSync(path.join(bin, "mic-pids"), "utf8").trim().split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

describe("a long dictation that can't all be heard (M-4)", () => {
  it("keeps what was heard, marks the gap, and hears it all on Try again", async () => {
    // whisper-cli fails the second piece of the first try, and hears everything after.
    const { instance, bin, recorded } = dictation({
      cli: `n=$(( $(cat "${"$"}{0%/*}/calls" 2>/dev/null || echo 0) + 1 )); echo "$n" > "${"$"}{0%/*}/calls"
[ "$n" = 2 ] && { echo "whisper: out of memory" >&2; exit 1; }
echo " Piece $n."`,
    });
    const audio = longSpeech();
    vi.stubEnv("VIBEFORGE_VOICE_RECORDER", microphone(bin, audio));
    try {
      instance.start();
      await until(() => recorded() >= audio.length, "the microphone to deliver its audio");
      started.push(...micPids(bin));
      const first = await instance.stop();
      expect(first.failed).toBeUndefined();
      expect(first.text).toBe(`Piece 1. ${GAP_MARK}`);
      expect(first.gaps).toBe(1);
      expect(first.retryId).toEqual(expect.any(String));
      // Try again hears the whole recording once more, and lets go of it once it is all heard.
      const again = await instance.retry(first.retryId!);
      expect(again.text).toBe("Piece 3. Piece 4.");
      expect(again.gaps).toBeUndefined();
      await expect(instance.retry(first.retryId!)).rejects.toThrow(/no longer kept/);
    } finally {
      instance.dispose();
    }
  });

  it("keeps the recording for Try again when none of it could be heard, instead of losing it", async () => {
    const { instance, bin, recorded } = dictation({
      cli: `[ -f "${"$"}{0%/*}/fixed" ] && { echo " Heard at last."; exit 0; }
echo "whisper: cannot open model" >&2; exit 1`,
    });
    const audio = tone(3);
    vi.stubEnv("VIBEFORGE_VOICE_RECORDER", microphone(bin, audio));
    try {
      instance.start();
      await until(() => recorded() >= audio.length, "the microphone to deliver its audio");
      started.push(...micPids(bin));
      const first = await instance.stop();
      expect(first.failed).toMatch(/cannot open model|whisper-cli/);
      expect(first.text).toBe("");
      expect(first.retryId).toEqual(expect.any(String));
      fs.writeFileSync(path.join(bin, "fixed"), "");
      expect((await instance.retry(first.retryId!)).text).toBe("Heard at last.");
      // A lock or the page going lets go of every kept recording.
      const second = await (async () => {
        fs.rmSync(path.join(bin, "fixed"));
        instance.start();
        await until(() => recorded() >= audio.length, "the second recording");
        started.push(...micPids(bin));
        return instance.stop();
      })();
      expect(second.retryId).toEqual(expect.any(String));
      await instance.forget();
      await expect(instance.retry(second.retryId!)).rejects.toThrow(/no longer kept/);
    } finally {
      instance.dispose();
    }
  });
});

describe("the microphone stopping by itself (M-16)", () => {
  it("is reported at once, and what was recorded until then is still heard", async () => {
    let ended = 0;
    const { instance, bin } = dictation({ cli: `echo " Said before it went."`, full: () => (ended += 1) });
    vi.stubEnv("VIBEFORGE_VOICE_RECORDER", microphone(bin, tone(3), "echo 'pw-record: stream error: device unplugged' >&2; exit 1"));
    try {
      instance.start();
      // The window is told to finish, as it is at the limit: nobody has to let go of a key.
      await until(() => ended === 1, "the window to be told the microphone stopped");
      const heard = await instance.stop();
      expect(heard.text).toBe("Said before it went.");
      expect(heard.micStopped).toMatch(/device unplugged/);
      expect(heard.full).toBeUndefined();
    } finally {
      instance.dispose();
    }
  });
});

describe("a recording nothing finished (M-5)", () => {
  it("is dropped by the next start, which records afresh instead of doing nothing", async () => {
    const { instance, bin } = dictation({ cli: `echo " Fresh."` });
    vi.stubEnv("VIBEFORGE_VOICE_RECORDER", microphone(bin, tone(2)));
    try {
      instance.start();
      await until(() => micPids(bin).length === 1, "the first microphone");
      started.push(...micPids(bin));
      // The page that started it crashed and came back: its new start records with a new microphone.
      instance.start();
      await until(() => micPids(bin).length === 2, "the second microphone");
      started.push(...micPids(bin));
      const [old, fresh] = micPids(bin);
      await until(() => !alive(old), "the first microphone to close", 5000);
      expect(alive(fresh)).toBe(true);
      // And forget() (the page going, a lock) closes it without turning it into text.
      await instance.forget();
      await until(() => !alive(fresh), "the second microphone to close", 5000);
      await expect(instance.stop()).rejects.toThrow(/Nothing is being recorded/);
    } finally {
      instance.dispose();
    }
  });
});

describe("cancelling while a dictation is turned into text (L-24)", () => {
  it("stops at once, takes the audio out of /tmp, and the next dictation can start", async () => {
    const { instance, bin, recorded, states } = dictation({
      // Writes down where its audio is, then takes its time.
      cli: `while [ "$1" != "-f" ]; do shift; done
printf '%s' "$2" > "${"$"}{0%/*}/audio.part"; mv "${"$"}{0%/*}/audio.part" "${"$"}{0%/*}/audio"
exec sleep 30`,
    });
    const audio = tone(3);
    vi.stubEnv("VIBEFORGE_VOICE_RECORDER", microphone(bin, audio));
    try {
      instance.start();
      await until(() => recorded() >= audio.length, "the microphone to deliver its audio");
      started.push(...micPids(bin));
      const words = instance.stop().then(
        () => "heard",
        (error: Error) => error.message,
      );
      const saw = path.join(bin, "audio");
      await until(() => fs.existsSync(saw), "whisper-cli to start");
      const wav = fs.readFileSync(saw, "utf8");
      const cancelledAt = Date.now();
      await instance.cancel();
      expect(await words).toBe(CANCELLED);
      expect(Date.now() - cancelledAt).toBeLessThan(3000);
      await until(() => !fs.existsSync(path.dirname(wav)), "the audio to leave /tmp", 5000);
      expect(states.at(-1)).toBe("idle");
      // Not "Still turning the last recording into text."
      expect(() => instance.start()).not.toThrow();
      await until(() => micPids(bin).length === 2, "the next microphone");
      started.push(...micPids(bin));
    } finally {
      instance.dispose();
    }
  });
});

describe("temporary audio left by a crash (L-26)", () => {
  it("is removed when it is old, and nothing in use or not VibeForge's is touched", () => {
    const tmp = tempDir();
    const old = path.join(tmp, "vibeforge-voice-old");
    const oldWords = path.join(tmp, "vibeforge-hotwords-old");
    const fresh = path.join(tmp, "vibeforge-voice-fresh");
    const other = path.join(tmp, "someone-else");
    for (const dir of [old, oldWords, fresh, other]) {
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "speech.wav"), "voice");
    }
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    for (const dir of [old, oldWords, other]) fs.utimesSync(dir, twoHoursAgo, twoHoursAgo);
    expect(sweepVoiceTemp(tmp)).toBe(2);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(oldWords)).toBe(false);
    expect(fs.existsSync(fresh)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
    expect(sweepVoiceTemp(path.join(tmp, "missing"))).toBe(0);
  });
});

/** A sherpa worker stand-in: writes its pid and config down, and answers each frame in turn. */
function worker(bin: string, slowFirstMs = 0): string {
  return `const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(path.join(bin, "workers"))}, JSON.stringify({ pid: process.pid, config: JSON.parse(process.argv.at(-1)) }) + "\\n");
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
let buf = Buffer.alloc(0);
let n = 0;
// One frame at a time, in order, as the real worker hears them.
let turn = Promise.resolve();
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    buf = buf.subarray(4 + len);
    n += 1;
    const answer = JSON.stringify({ ok: true, text: "Answer " + n + "." }) + "\\n";
    const wait = n === 1 ? ${slowFirstMs} : 0;
    turn = turn.then(() => new Promise((done) => setTimeout(() => { process.stdout.write(answer); done(); }, wait)));
  }
});`;
}

function workers(bin: string): Array<{ pid: number; config: { hotwordsFile?: string } }> {
  try {
    return fs.readFileSync(path.join(bin, "workers"), "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

describe("Parakeet's warm worker (L-27)", () => {
  it("listens out for the names a dictation asks for, even when it was warmed up without them", async () => {
    const bin = tempDir();
    const { instance } = dictation({ python: worker(bin) });
    try {
      expect((await instance.transcribe(tone(2))).text).toBe("Answer 1.");
      const [plain] = workers(bin);
      started.push(plain.pid);
      expect(plain.config.hotwordsFile).toBeUndefined();
      // Names it wasn't started with: a worker that knows them hears this one.
      expect((await instance.transcribe(tone(2), "Names that may come up: Zorblat, Quillon.")).text).toBe("Answer 1.");
      const named = workers(bin)[1];
      started.push(named.pid);
      expect(named.config.hotwordsFile).toEqual(expect.any(String));
      await until(() => !alive(plain.pid), "the worker without the names to stop", 5000);
      // The same names, or none, keep the warm one.
      expect((await instance.transcribe(tone(2), "Names that may come up: Quillon.")).text).toBe("Answer 2.");
      expect((await instance.transcribe(tone(2))).text).toBe("Answer 3.");
      expect(workers(bin)).toHaveLength(2);
    } finally {
      instance.dispose();
    }
  });

  it("lets a live peek that takes too long go, and keeps the worker for the final words", async () => {
    const bin = tempDir();
    const { instance } = dictation({ python: worker(bin, 900), peekTimeoutMs: 200 });
    try {
      // Warm, with a first answer that will be slow.
      const warm = (instance as unknown as { ensureSherpaWorker: (model: string, language: string) => Promise<unknown> }).ensureSherpaWorker;
      const model = instance.status().model!;
      await warm.call(instance, model, "en");
      const [first] = workers(bin);
      started.push(first.pid);
      expect(await instance.transcribeLive(tone(2))).toBe("");
      // The final waits for the late peek's answer (dropped) and gets its own, from the same worker.
      expect((await instance.transcribe(tone(2))).text).toBe("Answer 2.");
      expect(alive(first.pid)).toBe(true);
      expect(workers(bin)).toHaveLength(1);
    } finally {
      instance.dispose();
    }
  });
});
