import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { echoMatch, echoes, Segmenter, speechBegan, unfinishedSpeech } from "../../src/core/call.js";
import type { LogFile } from "../../src/core/log.js";
import { SHERPA_WORKER_SCRIPT, sherpaCliArgs, sherpaHotwordsContent, type SherpaModelSpec } from "../../src/core/sherpa.js";
import type { VoiceSettings } from "../../src/core/types.js";
import type { SpeechDetector } from "../../src/core/vad.js";
import { BYTES_PER_SECOND, echoCancelConf, planPlayer, planRecorder, trimSilence } from "../../src/core/voice.js";
import type { CallState, OrchestratorTurn } from "../../src/shared/api.js";
import { DEFAULT_DICTATE_KEYS, extractVocabularyTerms, vocabularyPrompt } from "../../src/shared/dictation.js";

vi.mock("electron", () => ({ net: {} }));

const { Voice } = await import("../../electron/voice.js");
const { Speaker } = await import("../../electron/speech.js");
const { Call } = await import("../../electron/call.js");
const { PhoneLine } = await import("../../electron/phone-call.js");

const log = { info: () => undefined, warn: () => undefined } as unknown as LogFile;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await sleep(10);
  expect(done()).toBe(true);
};

function tempDir(prefix = "vibeforge-opt-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const silence = (seconds: number) => Buffer.alloc(Math.round(seconds * BYTES_PER_SECOND));
function tone(seconds: number, amplitude = 0.5): Buffer {
  const pcm = Buffer.alloc(Math.round(seconds * BYTES_PER_SECOND));
  for (let i = 0; i < pcm.length / 2; i += 1) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * amplitude * 32_767), i * 2);
  return pcm;
}

const defaultSettings = (): VoiceSettings => ({
  model: "",
  language: "auto",
  talkBack: true,
  speaker: "",
  agent: "",
  keys: { ...DEFAULT_DICTATE_KEYS },
  mouseButton: "off",
  sendButton: "pointer",
  talkOver: "auto",
});

afterEach(() => {
  vi.useRealTimers();
});

describe("P0-1: warm sherpa live partials, raw PCM, abort stale partials, and adaptive peek cadence", () => {
  it("supports raw 16kHz s16le PCM and WAV fallback in SHERPA_WORKER_SCRIPT with safe hotwords fallback", () => {
    expect(SHERPA_WORKER_SCRIPT).toContain('array.array("h")');
    expect(SHERPA_WORKER_SCRIPT).toContain('payload[:4] == b"RIFF"');
    expect(SHERPA_WORKER_SCRIPT).toContain("modified_beam_search");
    expect(SHERPA_WORKER_SCRIPT).toContain("greedy_search");
  });

  it("streams live partials via warm idle sherpa-onnx worker using raw PCM and skips when busy", async () => {
    const dataRoot = tempDir();
    const bin = tempDir();
    const seenFormats = path.join(bin, "formats.log");
    const fakePython = path.join(bin, "python3");
    fs.writeFileSync(
      fakePython,
      `#!${process.execPath}
const fs = require("node:fs");
process.stdout.write(JSON.stringify({ ready: true }) + "\\n");
let buf = Buffer.alloc(0);
let count = 0;
process.stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (buf.length >= 4) {
    const len = buf.readUInt32LE(0);
    if (buf.length < 4 + len) break;
    const payload = buf.subarray(4, 4 + len);
    buf = buf.subarray(4 + len);
    count += 1;
    const isWav = payload.length >= 12 && payload.toString("ascii", 0, 4) === "RIFF" && payload.toString("ascii", 8, 12) === "WAVE";
    fs.appendFileSync(${JSON.stringify(seenFormats)}, (isWav ? "wav" : "pcm") + "\\n");
    process.stdout.write(JSON.stringify({ ok: true, text: count === 1 ? "warm ready" : "open tasks" }) + "\\n");
  }
});
`,
      { mode: 0o755 },
    );
    const runtimeDir = path.join(dataRoot, "sherpa-onnx");
    fs.mkdirSync(path.join(runtimeDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(runtimeDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(runtimeDir, "bin", "sherpa-onnx-offline"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(path.join(runtimeDir, "lib", "libsherpa-onnx-c-api.so"), "so");

    const parakeetDir = path.join(dataRoot, "models", "parakeet-tdt-0.6b-v3-int8");
    fs.mkdirSync(parakeetDir, { recursive: true });
    fs.writeFileSync(path.join(parakeetDir, "encoder.int8.onnx"), Buffer.alloc(150_000));
    fs.writeFileSync(path.join(parakeetDir, "decoder.int8.onnx"), "d");
    fs.writeFileSync(path.join(parakeetDir, "joiner.int8.onnx"), "j");
    fs.writeFileSync(path.join(parakeetDir, "tokens.txt"), "t");

    const voice = new Voice({
      log,
      home: tempDir(),
      dataRoot,
      settings: defaultSettings,
      resolveBin: (name) => (name === "python3" ? fakePython : null),
      state: () => undefined,
      changed: () => undefined,
      speaking: () => undefined,
      language: () => "en",
      controlSocket: path.join(dataRoot, "control.sock"),
      launcher: () => "vibeforge",
    });
    try {
      expect((await voice.transcribe(tone(1.0), "Names that may come up: VibeForge.", "call")).text).toBe("warm ready");
      expect(voice.lastSttMetrics()?.sttVia).toBe("sherpa-onnx");
      const live = await voice.transcribeLive(Buffer.concat([silence(0.5), tone(0.6)]), "Names that may come up: VibeForge.");
      expect(live).toBe("open tasks");
      expect(await voice.prepareTranscript(tone(1), "")).toMatchObject({ text: "open tasks", seconds: 1, sttVia: "sherpa-onnx" });
      expect(await voice.prepareTranscript(silence(1), "")).toBeNull();
      expect(fs.readFileSync(seenFormats, "utf8").trim().split("\n")).toEqual(["pcm", "pcm", "pcm"]);
    } finally {
      voice.dispose();
    }
  });

  it("aborts in-flight whisper-server live partial requests as soon as a final utterance arrives", async () => {
    const dataRoot = tempDir();
    const bin = tempDir();
    const abortedFile = path.join(bin, "aborted");
    const server = path.join(bin, "whisper-server");
    fs.writeFileSync(
      server,
      `#!${process.execPath}
const http = require("node:http");
const fs = require("node:fs");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
let reqNum = 0;
http.createServer((req, res) => {
  if (req.url === "/health") return res.end("ok");
  reqNum += 1;
  const mine = reqNum;
  req.resume();
  res.on("close", () => {
    if (!res.writableEnded) fs.appendFileSync(${JSON.stringify(abortedFile)}, "aborted-" + mine + "\\n");
  });
  req.on("end", () => {
    const delay = mine === 2 ? 1500 : 10;
    setTimeout(() => {
      if (!res.writableEnded) res.end(JSON.stringify({ text: "reply-" + mine }));
    }, delay);
  });
}).listen(port, "127.0.0.1");
`,
      { mode: 0o755 },
    );
    fs.mkdirSync(path.join(dataRoot, "models"), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));

    const voice = new Voice({
      log,
      home: tempDir(),
      dataRoot,
      settings: defaultSettings,
      resolveBin: (name) => (name === "whisper-server" ? server : null),
      state: () => undefined,
      changed: () => undefined,
      speaking: () => undefined,
      language: () => "en",
      controlSocket: path.join(dataRoot, "control.sock"),
      launcher: () => "vibeforge",
    });
    try {
      expect((await voice.transcribe(tone(0.8), "", "call")).text).toBe("reply-1");
      const livePromise = voice.transcribeLive(tone(0.8));
      await sleep(30);
      const finalPromise = voice.transcribe(tone(0.8), "", "call");
      const [liveText, finalRes] = await Promise.all([livePromise, finalPromise]);
      expect(liveText).toBe("");
      expect(finalRes.text).toBe("reply-3");
      await until(() => fs.existsSync(abortedFile));
      expect(fs.readFileSync(abortedFile, "utf8").trim().split("\n")).toContain("aborted-2");
    } finally {
      voice.dispose();
    }
  });

  it("caps live peeks above 12s in Call", async () => {
    let earEvents: { level: (l: number, h: boolean, ms: number) => void } | null = null;
    const liveCalls: number[] = [];
    let peekBuf = tone(13);
    const call = new Call({
      voice: {
        openEar: (ev) => {
          earEvents = ev;
          return { deaf: () => undefined, close: () => undefined, peek: () => peekBuf, detects: true, cancelsEcho: false };
        },
        transcribeLive: async (pcm) => {
          liveCalls.push(pcm.length);
          return "partial";
        },
        transcribe: async () => ({ text: "", seconds: 1, tookMs: 1, empty: "nothing" }),
        voiceFor: () => null,
        dictating: false,
        speaker: { piper: () => null, player: () => null, speak: async () => undefined, stop: () => undefined },
      },
      service: () =>
        ({
          orchestratorView: () => ({ turns: [] }),
          orchestratorCall: () => undefined,
          orchestratorAsk: async () => undefined,
          orchestratorRun: async () => undefined,
          orchestratorCancel: () => undefined,
          getSettings: () => ({ voice: defaultSettings() }),
          listAgents: () => [],
          listEngines: () => [],
          listWorkspaces: () => ({ workspaces: [] }),
        }) as never,
      looking: () => null,
      words: { say: (k: string) => k, coreText: (s: string) => s } as never,
      log,
      send: () => undefined,
      afterSpeechMs: 0,
    });
    call.start();
    earEvents!.level(0.5, true, 500);
    await sleep(30);
    expect(liveCalls).toEqual([]);
    peekBuf = tone(1.0);
    earEvents!.level(0.5, true, 600);
    await until(() => liveCalls.length === 1);
    call.stop();
  });
});

describe("P0-2: low-latency PipeWire, persistent pw-play, 2-Piper cap, early-say prepare, and phone warm chunked TTS", () => {
  it("adds --latency 32ms to pw-record and pw-play and node.latency to echoCancelConf", () => {
    const has = (...bins: string[]) => (bin: string) => (bins.includes(bin) ? `/usr/bin/${bin}` : null);
    expect(planRecorder(has("pw-record"))?.argv).toEqual(expect.arrayContaining(["--latency", "32ms"]));
    expect(planPlayer(has("pw-play"))?.argv(22_050)).toEqual(expect.arrayContaining(["--latency", "32ms", "--rate", "22050"]));
    expect(echoCancelConf()).toContain('node.latency = "512/16000"');
  });

  it("reuses one persistent pw-play process across multi-sentence chunks, caps concurrent Pipers at 2, and tracks cumulative timing", async () => {
    const dir = tempDir();
    const voiceFile = path.join(dir, "amy.onnx");
    const playerLog = path.join(dir, "player-spawns.log");
    const piperActiveFile = path.join(dir, "piper-active.log");
    const piperMaxFile = path.join(dir, "piper-max.log");
    fs.writeFileSync(voiceFile, "onnx");
    fs.writeFileSync(`${voiceFile}.json`, JSON.stringify({ audio: { sample_rate: 16_000 } }));

    const fakePiper = path.join(dir, "piper");
    fs.writeFileSync(
      fakePiper,
      `#!${process.execPath}
const fs = require("node:fs");
const activeFile = ${JSON.stringify(piperActiveFile)};
const maxFile = ${JSON.stringify(piperMaxFile)};
const bump = (delta) => {
  const cur = (fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 0) + delta;
  fs.writeFileSync(activeFile, String(Math.max(0, cur)));
  const max = fs.existsSync(maxFile) ? Number(fs.readFileSync(maxFile, "utf8")) : 0;
  if (cur > max) fs.writeFileSync(maxFile, String(cur));
};
bump(1);
let cleaned = false;
const leave = () => { if (!cleaned) { cleaned = true; bump(-1); } };
process.on("SIGTERM", () => { leave(); process.exit(0); });
let text = "";
process.stdin.on("data", (d) => { text += d.toString(); });
process.stdin.on("end", () => {
  setTimeout(() => {
    process.stdout.write(Buffer.alloc(3200));
    leave();
  }, 20);
});
`,
      { mode: 0o755 },
    );

    const fakePwPlay = path.join(dir, "pw-play");
    fs.writeFileSync(
      fakePwPlay,
      `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(playerLog)}, String(process.pid) + "\\n");
let bytes = 0;
process.stdin.on("data", (d) => { bytes += d.length; });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(playerLog)}, "bytes=" + bytes + "\\n");
});
`,
      { mode: 0o755 },
    );

    const progressEvents: Array<{ startedAt: number; durationMs: number } | null> = [];
    const speaker = new Speaker({
      log,
      resolveBin: (bin) => (bin === "piper" ? fakePiper : bin === "pw-play" ? fakePwPlay : null),
      speaking: () => undefined,
    });
    speaker.progress((info) => progressEvents.push(info ? { startedAt: info.startedAt, durationMs: info.durationMs } : null));

    const s1 = "First detailed status sentence with plenty of words so splitForSpeech breaks this reply into separate sentence chunks cleanly right now.";
    const s2 = "Second detailed status sentence with plenty of words so splitForSpeech streams chunk two directly into the same persistent player without any gap.";
    const s3 = "Third detailed status sentence confirming everything stays within the two Piper process limit and tracks cumulative playback timing cleanly.";
    try {
      speaker.warm(voiceFile);
      await sleep(30);
      await speaker.speak(`${s1} ${s2} ${s3}`, voiceFile);
      const lines = fs.readFileSync(playerLog, "utf8").trim().split("\n");
      // One single pw-play spawn received all 3 chunks (3 * 3200 = 9600 bytes)!
      expect(lines).toHaveLength(2);
      expect(lines[1]).toBe("bytes=9600");
      expect(Number(fs.readFileSync(piperMaxFile, "utf8"))).toBeLessThanOrEqual(2);
      const nonNull = progressEvents.filter((e): e is { startedAt: number; durationMs: number } => e !== null);
      expect(nonNull.length).toBeGreaterThanOrEqual(3);
      // Cumulative timing: startedAt never resets/snaps back across chunks, and durationMs monotonically increases.
      const firstStarted = nonNull[0].startedAt;
      expect(nonNull.every((e) => e.startedAt === firstStarted)).toBe(true);
      const durations = nonNull.map((e) => e.durationMs).filter((d) => d > 0);
      expect(durations.at(-1)!).toBeGreaterThan(durations[0]!);
      expect(speaker.getMetrics().ttsFirstAudioMs).not.toBeNull();
    } finally {
      speaker.dispose();
    }
  });

  it("pre-synthesizes early say silently via prepare() and plays only when speak() is explicitly called", async () => {
    const dir = tempDir();
    const voiceFile = path.join(dir, "amy.onnx");
    const piperLog = path.join(dir, "piper.log");
    const playLog = path.join(dir, "play.log");
    fs.writeFileSync(voiceFile, "onnx");
    fs.writeFileSync(`${voiceFile}.json`, JSON.stringify({ audio: { sample_rate: 16_000 } }));
    const fakePiper = path.join(dir, "piper");
    fs.writeFileSync(
      fakePiper,
      `#!${process.execPath}
const fs = require("node:fs");
let text = "";
process.stdin.on("data", (d) => { text += d.toString(); });
process.stdin.on("end", () => {
  fs.appendFileSync(${JSON.stringify(piperLog)}, text.trim() + "\\n");
  process.stdout.write(Buffer.alloc(1600));
});
`,
      { mode: 0o755 },
    );
    const fakePwPlay = path.join(dir, "pw-play");
    fs.writeFileSync(
      fakePwPlay,
      `#!${process.execPath}
const fs = require("node:fs");
process.stdin.resume();
process.stdin.on("end", () => fs.appendFileSync(${JSON.stringify(playLog)}, "played\\n"));
`,
      { mode: 0o755 },
    );

    const speaker = new Speaker({
      log,
      resolveBin: (bin) => (bin === "piper" ? fakePiper : bin === "pw-play" ? fakePwPlay : null),
      speaking: () => undefined,
    });
    try {
      speaker.prepare("I'll start Claude in api.", voiceFile);
      await until(() => fs.existsSync(piperLog));
      // Nothing played while only prepared!
      expect(fs.existsSync(playLog)).toBe(false);
      // Explicit speak() with matching prefix ("Say go, or cancel." appended) reuses prepared chunk 0 without re-synthesizing it!
      await speaker.speak("I'll start Claude in api. Say go, or cancel.", voiceFile);
      expect(fs.readFileSync(playLog, "utf8").trim()).toBe("played");
      const synthLines = fs.readFileSync(piperLog, "utf8").trim().split("\n");
      expect(synthLines).toEqual(["I'll start Claude in api.", "Say go, or cancel."]);

      // Mismatched final text discards prepared audio cleanly.
      speaker.prepare("Early guess.", voiceFile);
      await sleep(30);
      await speaker.speak("That went wrong.", voiceFile);
      expect(fs.readFileSync(piperLog, "utf8").trim().split("\n").at(-1)).toBe("That went wrong.");
    } finally {
      speaker.dispose();
    }
  });

  it("delivers chunked WAVs and live activity in PhoneLine", async () => {
    const chunksSynthed: string[] = [];
    const turns: OrchestratorTurn[] = [];
    const longReply =
      "First detailed update sentence with plenty of helpful context about the build and passing test suite across all modules right now. " +
      "Second detailed update sentence confirming the branch is clean and ready for your review in the workspace.";
    const service = {
      orchestratorView: () => ({ turns, activity: { kind: "verify", label: "Verifying npm test" } }),
      orchestratorCall: () => undefined,
      orchestratorAsk: async (text: string) => {
        turns.push({ id: "u1", at: "now", from: "you", text });
        turns.push({ id: "v1", at: "now", from: "vibeforge", text: longReply });
      },
      orchestratorRun: async () => undefined,
      orchestratorCancel: () => undefined,
      getSettings: () => ({ voice: defaultSettings() }),
      listAgents: () => [],
      listEngines: () => [],
      listWorkspaces: () => ({ workspaces: [] }),
    };
    const line = new PhoneLine({
      voice: {
        transcribe: async (pcm: Buffer) => ({ text: "status", empty: null, seconds: pcm.length / BYTES_PER_SECOND, tookMs: 10 }),
        voiceFor: () => "/voices/amy.onnx",
        speaker: { piper: () => "/usr/bin/piper" },
      } as never,
      service: () => service as never,
      words: { say: (k: string) => k, coreText: (s: string) => s } as never,
      log,
      busyAtDesk: () => false,
      synth: async (_p, _v, text) => {
        chunksSynthed.push(text);
        return { pcm: Buffer.alloc(4410), rate: 22_050 };
      },
      afterSpeechMs: 0,
    });
    try {
      expect(line.start().activity).toBe("Verifying npm test");
      line.heard(tone(1));
      await until(() => line.view().audio !== null);
      const firstId = line.view().audio!;
      expect(chunksSynthed.length).toBeGreaterThanOrEqual(1);
      line.played(firstId);
      await until(() => line.view().audio !== null && line.view().audio !== firstId);
      const secondId = line.view().audio!;
      line.played(secondId);
      await until(() => line.view().phase === "listening");
      expect(chunksSynthed).toHaveLength(2);
    } finally {
      line.stop();
    }
  });
});

describe("P0-3: barge-in echo false positive fix, speechBegan clamp, and replacement queue", () => {
  it("eliminates stopword false positives in echoes() while still catching genuine echoes and 1-word self-approvals", () => {
    const longReply = "I can check the status in the workspace and do it for you right now. Say go, or cancel.";
    // Previously matched via scattered stopwords ("i can do it in the")!
    expect(echoes("no, I can do it in the app", longReply).echo).toBe(false);
    expect(echoes("yes I can run tests in the repo", longReply).echo).toBe(false);
    // Genuine content-word echo still caught.
    const real = echoMatch("check the status in the workspace", longReply);
    expect(real.echo).toBe(true);
    expect(real.contentWords).toBeGreaterThanOrEqual(3);
    // Single-word self-approval guard preserved.
    expect(echoes("Go.", longReply)).toEqual({ echo: true, words: 1 });
  });

  it("clamps speechBegan so short clips never shift forward past the trailing silence onset", () => {
    // 0.5s clip with 450ms silence: speech ended at 9550, must not report onset at 9800!
    expect(speechBegan(10_000, 0.5, 450)).toBeLessThanOrEqual(10_000 - 450);
    // Standard 2s clip unchanged.
    expect(speechBegan(10_000, 2, 700)).toBe(10_000 - 700 - 1250);
  });

  it("does not latch heardItself on a single low-content echo, latches on 2 consecutive echo hits, and queues multiple barge-in replacements", async () => {
    const hears = ["first", "Go.", "second", "Go.", "third"];
    let events: { heard: (pcm: Buffer) => void; level: (l: number, h: boolean, ms: number) => void; closed: (e: string) => void } | null = null;
    let releaseSpeak: (() => void) | null = null;
    const asked: string[] = [];
    const turns: OrchestratorTurn[] = [];
    const service = {
      orchestratorCallState: () => ({ turns, activeThreadId: "t1", copies: [] }),
      orchestratorView: () => ({ turns }),
      orchestratorCall: () => undefined,
      orchestratorAsk: async (text: string) => {
        asked.push(text);
        turns.push({ id: `u-${asked.length}`, at: "now", from: "you", text });
        turns.push({ id: `v-${asked.length}`, at: "now", from: "vibeforge", text: "I'll start Claude in api. Say go, or cancel." });
      },
      orchestratorRun: async () => undefined,
      orchestratorCancel: () => undefined,
      getSettings: () => ({ voice: defaultSettings() }),
      listAgents: () => [],
      listEngines: () => [],
      listWorkspaces: () => ({ workspaces: [] }),
    };
    const instance = new Call({
      voice: {
        openEar: (ev: { heard: (pcm: Buffer) => void; level: (l: number, h: boolean, ms: number) => void; closed: (e: string) => void }) => {
          events = ev;
          return { deaf: () => undefined, close: () => undefined, detects: true, cancelsEcho: true };
        },
        transcribe: async () => ({ text: hears.shift() ?? "", seconds: 1.5, tookMs: 25, empty: null }),
        voiceFor: () => "/voices/amy.onnx",
        dictating: false,
        speaker: {
          piper: () => "/usr/bin/piper",
          player: () => ({ label: "pw-play", argv: () => [] }),
          speak: () => new Promise<void>((resolve) => (releaseSpeak = resolve)),
          stop: () => {
            releaseSpeak?.();
            releaseSpeak = null;
          },
        },
      } as never,
      service: () => service as never,
      looking: () => null,
      words: { say: (k: string) => k, coreText: (s: string) => s } as never,
      log,
      send: () => undefined,
      afterSpeechMs: 0,
    });
    instance.start();
    events!.heard(tone(1));
    await until(() => releaseSpeak !== null);
    // Interrupt and hear a 1-word echo ("Go.") -> dropped, but heardItself NOT latched yet (only 1 hit, < 3 content words)!
    events!.level(0.5, true, 320);
    await until(() => instance.get().phase === "listening");
    events!.heard(tone(1));
    await until(() => instance.get().phase === "listening" && hears.length === 3);
    expect(instance.get().heardItself).toBe(false);

    // Non-echo "second" resets echoHits, then 2 consecutive 1-word echoes DO latch heardItself!
    events!.heard(tone(1));
    await until(() => releaseSpeak !== null);
    events!.level(0.5, true, 320);
    await until(() => instance.get().phase === "listening");
    // Hit 1 after reset: dropped, not latched yet.
    events!.heard(tone(1));
    await until(() => instance.get().phase === "listening" && hears.length === 1);
    expect(instance.get().heardItself).toBe(false);
    // Hit 2 consecutively (still overlapping Viby's recent open speech): latches heardItself!
    hears.unshift("Go.");
    events!.heard(tone(1));
    await until(() => instance.get().heardItself);
    expect(instance.get().heardItself).toBe(true);
    instance.stop();
  });

  it("queues multiple barge-in utterances instead of dropping the second on ??=", async () => {
    const hears = ["initial", "first barge", "second barge"];
    const asked: string[] = [];
    let releaseAsk: (() => void) | null = null;
    let events: { heard: (pcm: Buffer) => void; level: (l: number, h: boolean, ms: number) => void; closed: (e: string) => void } | null = null;
    const service = {
      orchestratorCallState: () => ({ turns: [], activeThreadId: "t1", copies: [] }),
      orchestratorView: () => ({ turns: [] }),
      orchestratorCall: () => undefined,
      orchestratorAsk: async (text: string) => {
        asked.push(text);
        if (text === "initial") await new Promise<void>((r) => (releaseAsk = r));
      },
      orchestratorRun: async () => undefined,
      orchestratorCancel: () => undefined,
      getSettings: () => ({ voice: defaultSettings() }),
      listAgents: () => [],
      listEngines: () => [],
      listWorkspaces: () => ({ workspaces: [] }),
    };
    const instance = new Call({
      voice: {
        openEar: (ev: { heard: (pcm: Buffer) => void; level: (l: number, h: boolean, ms: number) => void; closed: (e: string) => void }) => {
          events = ev;
          return { deaf: () => undefined, close: () => undefined, detects: true, cancelsEcho: true };
        },
        transcribe: async () => ({ text: hears.shift() ?? "", seconds: 1, tookMs: 10, empty: null }),
        voiceFor: () => null,
        dictating: false,
        speaker: { piper: () => null, player: () => null, speak: async () => undefined, stop: () => undefined },
      } as never,
      service: () => service as never,
      looking: () => null,
      words: { say: (k: string) => k, coreText: (s: string) => s } as never,
      log,
      send: () => undefined,
      afterSpeechMs: 0,
    });
    instance.start();
    events!.heard(tone(1));
    await until(() => releaseAsk !== null);
    events!.level(0.6, true, 320);
    // Two barge-in utterances arrive while the interrupted CLI is still shutting down.
    events!.heard(tone(1));
    events!.heard(tone(1));
    releaseAsk!();
    await until(() => asked.length === 3);
    expect(asked).toEqual(["initial", "first barge", "second barge"]);
    instance.stop();
  });
});

describe("P0-4: vocabulary priority, redundant dedup, and sherpa hotwords", () => {
  it("deduplicates redundant forms in vocabularyPrompt and extracts clean hotwords", () => {
    expect(vocabularyPrompt(["api-server", "api server", "API_SERVER", "VibeForge"])).toBe("Names that may come up: api-server, VibeForge.");
    // Long item doesn't abort shorter items that still fit the remaining budget.
    expect(vocabularyPrompt(["a".repeat(30), "b".repeat(25), "ok"], 40)).toBe(`Names that may come up: ${"a".repeat(30)}, ok.`);
    expect(extractVocabularyTerms("Names that may come up: VibeForge, api-server, a, VibeForge, Claude Code.")).toEqual([
      "VibeForge",
      "api-server",
      "Claude Code",
    ]);
    expect(sherpaHotwordsContent(["VibeForge\nInject", "vibeForge inject", "x", "api-server"])).toBe("VibeForge Inject\napi-server\n");
    const spec: SherpaModelSpec = {
      kind: "nemo_transducer",
      dir: "/m",
      encoder: "/m/encoder.onnx",
      decoder: "/m/decoder.onnx",
      joiner: "/m/joiner.onnx",
      tokens: "/m/tokens.txt",
    };
    expect(sherpaCliArgs(spec, { wavFile: "/tmp/a.wav", language: "en", threads: 4, hotwordsFile: "/tmp/hw.txt" })).toEqual(
      expect.arrayContaining(["--decoding-method=modified_beam_search", "--hotwords-file=/tmp/hw.txt", "--hotwords-score=1.5"]),
    );
  });

  it("prioritizes active workspace, running CLIs, and open desktop windows (only when computer use is on)", async () => {
    const wsDir = tempDir();
    fs.writeFileSync(path.join(wsDir, "router.ts"), "");
    let seenPrompt = "";
    let events: { heard: (pcm: Buffer) => void } | null = null;
    let computerUseOn = true;
    const service = {
      orchestratorCallState: () => ({
        turns: [],
        activeThreadId: "t1",
        copies: [
          { id: "c1", name: "other-copy", workspaceId: "w2", openedWorkspaceId: null },
          { id: "c2", name: "active-fix-branch", workspaceId: "w1", openedWorkspaceId: null },
        ],
      }),
      orchestratorView: () => ({ turns: [] }),
      orchestratorCall: () => undefined,
      orchestratorAsk: async () => undefined,
      orchestratorRun: async () => undefined,
      orchestratorCancel: () => undefined,
      getSettings: () => ({ voice: defaultSettings(), computerUse: { on: computerUseOn } }),
      listAgents: () => [{ name: "Architect" }],
      listEngines: () => [{ label: "Claude Code" }],
      listWorkspaces: () => ({
        workspaces: [
          { id: "w2", name: "legacy-monorepo", path: "/tmp/nope" },
          { id: "w1", name: "focused-app", path: wsDir },
        ],
      }),
      liveForView: () => [{ workspaceId: "w1", title: "LiveCoder", program: "codex" }],
      listRoutines: () => [{ name: "NightlyLint" }],
      listSkills: () => [{ name: "ReleaseHelper" }],
      listTasks: () => [{ title: "Very long low priority backlog task title" }],
    };
    const instance = new Call({
      voice: {
        openEar: (ev: { heard: (pcm: Buffer) => void }) => {
          events = ev;
          return { deaf: () => undefined, close: () => undefined, detects: false, cancelsEcho: false };
        },
        transcribe: async (_pcm: Buffer, prompt?: string) => {
          seenPrompt = prompt ?? "";
          return { text: "", seconds: 1, tookMs: 5, empty: "nothing" };
        },
        voiceFor: () => null,
        dictating: false,
        speaker: { piper: () => null, player: () => null, speak: async () => undefined, stop: () => undefined },
      } as never,
      service: () => service as never,
      looking: () => ({ view: "code", workspaceId: "w1" }),
      openWindows: () => ["Firefox", "Obsidian"],
      words: { say: (k: string) => k, coreText: (s: string) => s } as never,
      log,
      send: () => undefined,
      afterSpeechMs: 0,
    });
    instance.start();
    events!.heard(tone(1));
    await until(() => seenPrompt.length > 0);
    // Active workspace, its copy, live CLI, file, and open windows come BEFORE agents/remaining workspaces/tasks!
    expect(seenPrompt.indexOf("focused-app")).toBeGreaterThan(-1);
    expect(seenPrompt.indexOf("focused-app")).toBeLessThan(seenPrompt.indexOf("Firefox"));
    expect(seenPrompt.indexOf("Firefox")).toBeLessThan(seenPrompt.indexOf("Architect"));
    expect(seenPrompt.indexOf("Architect")).toBeLessThan(seenPrompt.indexOf("legacy-monorepo"));
    expect(seenPrompt.indexOf("router.ts")).toBeLessThan(seenPrompt.indexOf("NightlyLint"));

    // Turning computer use off excludes open desktop windows from vocabulary.
    computerUseOn = false;
    seenPrompt = "";
    events!.heard(tone(1));
    await until(() => seenPrompt.length > 0);
    expect(seenPrompt).not.toContain("Firefox");
    instance.stop();
  });
});

describe("P1-7, P1-8, P1-9, P1-10, P1-11, P1-12: caching, VAD/endpointing, echo upgrade, stitching, fallback, reconnect, metrics, phone", () => {
  it("caches Voice scans across status() and resolveActiveModel(), invalidating on invalidateCache() and refresh", () => {
    const dataRoot = tempDir();
    fs.mkdirSync(path.join(dataRoot, "models"), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));
    let binLookups = 0;
    const voice = new Voice({
      log,
      home: tempDir(),
      dataRoot,
      settings: defaultSettings,
      resolveBin: (name) => {
        binLookups += 1;
        return name === "whisper-cli" || name === "pw-record" ? `/usr/bin/${name}` : null;
      },
      state: () => undefined,
      changed: () => undefined,
      speaking: () => undefined,
      language: () => "en",
      controlSocket: path.join(dataRoot, "control.sock"),
      launcher: () => "vibeforge",
    });
    voice.status();
    const afterFirst = binLookups;
    voice.status();
    voice.resolveActiveModel();
    voice.voiceFor();
    expect(binLookups).toBe(afterFirst);
    voice.invalidateCache();
    voice.status();
    expect(binLookups).toBeGreaterThan(afterFirst);
    voice.dispose();
  });

  it("endpoints 1-word commands faster (160ms voiced / 450ms quiet, 420ms when waiting) and breaks out of mid-band hysteresis stalls", () => {
    let prob = 0;
    const detector = { probability: () => prob, reset: () => undefined } as unknown as SpeechDetector;

    // 1-word command (6 frames = 192 ms voiced) + 450 ms deep silence -> finishes before 580 ms!
    const seg = new Segmenter({ detector });
    prob = 0.9;
    seg.push(tone(0.192));
    prob = 0.02;
    expect(seg.push(silence(0.48)).utterances).toHaveLength(1);

    // Waiting plan: finishes at >= 420 ms even for a 600 ms command!
    seg.setWaiting(true);
    prob = 0.9;
    seg.push(tone(0.6));
    prob = 0.02;
    expect(seg.push(silence(0.45)).utterances).toHaveLength(1);

    // Hysteresis mid-band (0.42 in [0.35, 0.50)) must NOT stall endpointing forever.
    seg.setWaiting(false);
    prob = 0.9;
    seg.push(tone(0.5));
    prob = 0.42;
    expect(seg.push(silence(1.0)).utterances).toHaveLength(1);

    // Tighter trimSilence with 0.45s min length and 100ms padding.
    const shortClip = Buffer.concat([silence(0.25), tone(0.2), silence(0.25)]);
    const trimmed = trimSilence(shortClip, 100, 0.45);
    expect(trimmed.length).toBeLessThan(shortClip.length);
  });

  it("exempts phrasal verbs and holds show me / click in unfinishedSpeech, surfaces liveHeard, and cancels held fragments cleanly", async () => {
    for (const complete of ["sign in", "log in", "zoom in", "check in", "go on", "hold on", "keep on", "move on", "plug in", "drop in", "carry on"]) {
      expect(unfinishedSpeech(complete)).toBe(false);
    }
    expect(unfinishedSpeech("show me")).toBe(true);
    expect(unfinishedSpeech("show")).toBe(true);
    expect(unfinishedSpeech("click")).toBe(true);
    expect(unfinishedSpeech("click the")).toBe(true);

    // Held fragment shows in liveHeard, and saying "scratch that" cancels it with acknowledgement.
    const hears = ["Tell Codex to", "scratch that"];
    const spoken: string[] = [];
    const asked: string[] = [];
    let events: { heard: (pcm: Buffer) => void } | null = null;
    const service = {
      orchestratorCallState: () => ({ turns: [], activeThreadId: "t1", copies: [] }),
      orchestratorView: () => ({ turns: [] }),
      orchestratorCall: () => undefined,
      orchestratorAsk: async (t: string) => void asked.push(t),
      orchestratorRun: async () => undefined,
      orchestratorCancel: () => undefined,
      getSettings: () => ({ voice: defaultSettings() }),
      listAgents: () => [],
      listEngines: () => [],
      listWorkspaces: () => ({ workspaces: [] }),
    };
    const instance = new Call({
      voice: {
        openEar: (ev: { heard: (pcm: Buffer) => void; level: (l: number, h: boolean, ms: number) => void; closed: (e: string) => void }) => {
          events = ev;
          return { deaf: () => undefined, close: () => undefined, detects: true, cancelsEcho: true };
        },
        transcribe: async () => ({ text: hears.shift() ?? "", seconds: 1, tookMs: 42, empty: null }),
        lastSttMetrics: () => ({ sttMs: 42, sttVia: "sherpa-onnx" }),
        voiceFor: () => "/voices/amy.onnx",
        dictating: false,
        speaker: {
          piper: () => "/usr/bin/piper",
          player: () => ({ label: "pw-play", argv: () => [] }),
          speak: async (t: string) => void spoken.push(t),
          stop: () => undefined,
          getMetrics: () => ({ ttsFirstAudioMs: 55 }),
        },
      } as never,
      service: () => service as never,
      looking: () => null,
      words: { say: (k: string) => (k === "call.cancelled" ? "Cancelled." : k), coreText: (s: string) => s } as never,
      log,
      send: () => undefined,
      afterSpeechMs: 0,
    });
    instance.start();
    events!.heard(tone(1));
    await until(() => instance.get().liveHeard === "Tell Codex to" && instance.get().phase === "listening");
    events!.heard(tone(1));
    await until(() => spoken.includes("Cancelled.") && instance.get().phase === "listening");
    expect(instance.get().liveHeard).toBeUndefined();
    expect(asked).toEqual([]);
    // Privacy-safe numeric voice metrics snapshot (no transcript fields).
    expect(instance.getVoiceMetrics()).toEqual({
      sttMs: 42,
      sttVia: "sherpa-onnx",
      ttsFirstAudioMs: 55,
      vadActive: true,
      echoCancelActive: true,
    });
    instance.stop();
  });

  it("defers initial listening emit until ear.ready fires and upgrades ear on mid-call talkOver switch to auto", () => {
    const states: CallState[] = [];
    const echoCalls: boolean[] = [];
    let readyCb: (() => void) | undefined;
    let talkOver: "never" | "auto" = "never";
    let closedCount = 0;
    const instance = new Call({
      voice: {
        openEar: (ev: { ready?: () => void }, cancelEcho?: boolean) => {
          const wantsEcho = Boolean(cancelEcho);
          echoCalls.push(wantsEcho);
          readyCb = ev.ready;
          let isReady = !wantsEcho;
          return {
            deaf: () => undefined,
            close: () => {
              closedCount += 1;
            },
            get ready() {
              return isReady;
            },
            detects: true,
            cancelsEcho: wantsEcho,
            markReady: () => {
              isReady = true;
              readyCb?.();
            },
          } as never;
        },
        transcribe: async () => ({ text: "", seconds: 1, tookMs: 1, empty: "nothing" }),
        voiceFor: () => null,
        dictating: false,
        speaker: { piper: () => null, player: () => null, speak: async () => undefined, stop: () => undefined },
      },
      service: () =>
        ({
          orchestratorView: () => ({ turns: [] }),
          orchestratorCall: () => undefined,
          orchestratorAsk: async () => undefined,
          orchestratorRun: async () => undefined,
          orchestratorCancel: () => undefined,
          getSettings: () => ({ voice: { ...defaultSettings(), talkOver } }),
          listAgents: () => [],
          listEngines: () => [],
          listWorkspaces: () => ({ workspaces: [] }),
        }) as never,
      looking: () => null,
      words: { say: (k: string) => k, coreText: (s: string) => s } as never,
      log,
      send: (s) => void states.push(s),
      afterSpeechMs: 0,
    });
    instance.start();
    expect(echoCalls).toEqual([false]);
    expect(states).toHaveLength(1);
    // Mid-call switch from "never" -> "auto" upgrades ear with echo cancellation!
    talkOver = "auto";
    instance.syncSettings();
    expect(echoCalls).toEqual([false, true]);
    expect(closedCount).toBe(1);
    const beforeReady = states.length;
    readyCb?.();
    expect(states.length).toBeGreaterThan(beforeReady);
    instance.stop();
  });

  it("falls back 1-shot from broken whisper-server to whisper-cli and reconnects pw-record once after unexpected exit", async () => {
    const dataRoot = tempDir();
    const bin = tempDir();
    const badServer = path.join(bin, "whisper-server");
    fs.writeFileSync(
      badServer,
      `#!${process.execPath}
const http = require("node:http");
const port = Number(process.argv[process.argv.indexOf("--port") + 1]);
http.createServer((req, res) => {
  if (req.url === "/health") return res.end("ok");
  req.resume();
  req.on("end", () => { res.statusCode = 500; res.end("boom"); });
}).listen(port, "127.0.0.1");
`,
      { mode: 0o755 },
    );
    const cli = path.join(bin, "whisper-cli");
    fs.writeFileSync(cli, "#!/bin/sh\necho 'Recovered via CLI.'\n", { mode: 0o755 });

    const recCountFile = path.join(bin, "rec-count");
    const pwRecord = path.join(bin, "pw-record");
    fs.writeFileSync(
      pwRecord,
      `#!${process.execPath}
const fs = require("node:fs");
const n = (fs.existsSync(${JSON.stringify(recCountFile)}) ? Number(fs.readFileSync(${JSON.stringify(recCountFile)}, "utf8")) : 0) + 1;
fs.writeFileSync(${JSON.stringify(recCountFile)}, String(n));
if (n === 1) process.exit(2);
setInterval(() => undefined, 1000);
`,
      { mode: 0o755 },
    );

    fs.mkdirSync(path.join(dataRoot, "models"), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));

    const voice = new Voice({
      log,
      home: tempDir(),
      dataRoot,
      settings: defaultSettings,
      resolveBin: (name) => (name === "whisper-server" ? badServer : name === "whisper-cli" ? cli : name === "pw-record" ? pwRecord : null),
      state: () => undefined,
      changed: () => undefined,
      speaking: () => undefined,
      language: () => "en",
      controlSocket: path.join(dataRoot, "control.sock"),
      launcher: () => "vibeforge",
    });
    try {
      const heard = await voice.transcribe(tone(0.9), "", "call");
      expect(heard.text).toBe("Recovered via CLI.");
      expect(voice.lastSttMetrics()?.sttVia).toBe("whisper-cli");

      const closed: string[] = [];
      const ear = voice.openEar({ heard: () => undefined, level: () => undefined, closed: (e) => void closed.push(e) });
      await until(() => fs.existsSync(recCountFile) && Number(fs.readFileSync(recCountFile, "utf8")) === 2);
      expect(closed).toEqual([]);
      ear.close();
    } finally {
      voice.dispose();
    }
  });

  it("uses BATCH = 1024 in mic-worklet.js and crisp 550ms endpointing + activity status in companion/js/call.js", () => {
    const worklet = fs.readFileSync(path.join(import.meta.dirname, "../../companion/mic-worklet.js"), "utf8");
    expect(worklet).toContain("const BATCH = 1024;");

    const page = fs
      .readFileSync(path.join(import.meta.dirname, "../../companion/js/call.js"), "utf8")
      .replace(/^import .*;$/gm, "")
      .replace(/^export /gm, "");
    const sent: string[] = [];
    const ctx = vm.runInNewContext(
      `${page}
      paint = paintLevel = () => {};
      line = { ctx: { sampleRate: 16000 }, view: { on: true, phase: "listening", deaf: false, muted: false }, floor: 0.1, pre: [], preLength: 0, runMs: 0 };
      ({
        feed: (chunk) => listen(line, chunk),
        statusOf: (m) => statusOf(m),
        pollDelay: (m) => pollDelay(m),
      });
    `,
      {
        call: async (route: string) => {
          sent.push(route);
          return { on: true, phase: "transcribing", deaf: true, muted: false };
        },
        t: (k: string) => k,
        loudness: (chunk: Float32Array) => chunk[0],
        toPcm: (_chunks: Float32Array[], length: number) => new Int16Array(length),
      },
    ) as {
      feed: (chunk: Float32Array) => void;
      statusOf: (m: unknown) => string;
      pollDelay: (m: unknown) => number;
    };

    // 500 ms speech + 600 ms quiet (< 800 ms END_MS, >= 550 ms CRISP_END_MS) triggers immediate upload!
    ctx.feed(new Float32Array(8000).fill(0.8));
    ctx.feed(new Float32Array(9600));
    expect(sent).toContain("/api/call/hear");
    // Displays live activity while thinking, and polls at 150ms when active vs 400ms when idle.
    expect(ctx.statusOf({ view: { on: true, phase: "thinking", activity: "Inspecting workspace" } })).toBe("Inspecting workspace");
    expect(ctx.pollDelay({ view: { phase: "thinking" } })).toBe(150);
    expect(ctx.pollDelay({ view: { phase: "listening" } })).toBe(400);
  });
});
