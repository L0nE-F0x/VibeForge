import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { playMs, wavOf } from "../../src/core/companion-call.js";
import type { LogFile } from "../../src/core/log.js";
import type { OrchestratorTurn } from "../../src/shared/api.js";
import type { VibyWord } from "../../src/shared/orchestrator.js";
import { newCompanionToken } from "../../src/core/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";

vi.mock("electron", () => ({ net: {} }));
const { PhoneLine, PHONE_GONE_MS, synthesize } = await import("../../electron/phone-call.js");

// A call with Viby from the phone: the desktop's call, heard and spoken through the phone.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean, ms = 5000) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await sleep(5);
  expect(done()).toBe(true);
};
const log = { info: () => undefined, warn: () => undefined } as unknown as LogFile;
const turn = (part: Partial<OrchestratorTurn>): OrchestratorTurn => ({ id: `t${Math.random()}`, at: "2026-12-01T10:00:00.000Z", from: "vibeforge", text: "", ...part });
const words = { say: (key: string) => ({ "call.bye": "Talk soon.", "call.going": "Going." })[key] ?? key, coreText: (text: string) => text };

function phone(opts: { heard?: string[]; atDesk?: boolean; piper?: string | null } = {}) {
  const heard = [...(opts.heard ?? ["what is running?"])];
  const turns: OrchestratorTurn[] = [];
  const asked: string[] = [];
  const spoken: string[] = [];
  let listener: ((word: VibyWord) => void) | null = null;
  const service = {
    orchestratorView: () => ({ turns }),
    orchestratorCall: (next: ((word: VibyWord) => void) | null) => {
      listener = next;
    },
    orchestratorAsk: async (text: string) => {
      asked.push(text);
      turns.push(turn({ from: "you", text }));
      turns.push(turn({ text: "Two are running." }));
    },
    orchestratorRun: async () => undefined,
    orchestratorCancel: () => undefined,
    getSettings: () => ({ voice: { talkBack: true, talkOver: "auto" } }),
    listAgents: () => [],
    listEngines: () => [],
    listWorkspaces: () => ({ workspaces: [] }),
  };
  const line = new PhoneLine({
    voice: {
      transcribe: async (pcm: Buffer) => ({ text: heard.shift() ?? "", empty: null, seconds: pcm.length / 32_000 }),
      voiceFor: () => "/voices/amy.onnx",
      speaker: { piper: () => (opts.piper === undefined ? "/usr/bin/piper" : opts.piper) },
    } as never,
    service: () => service as never,
    words: words as never,
    log,
    busyAtDesk: () => Boolean(opts.atDesk),
    synth: async (_piper, _voice, text) => {
      spoken.push(text);
      return { pcm: Buffer.alloc(2205 * 2), rate: 22_050 };
    },
    afterSpeechMs: 0,
  });
  return { line, asked, spoken, turns, word: (word: VibyWord) => listener?.(word) };
}

const speech = Buffer.alloc(32_000);

/** Run the phone page's speech segmentation against PhoneLine with a delayed audio upload. */
function phoneMic(line: InstanceType<typeof PhoneLine>, failUpload = false) {
  const page = fs.readFileSync(path.join(import.meta.dirname, "../../companion/js/call.js"), "utf8")
    .replace(/^import .*;$/gm, "").replace(/^export /gm, "");
  const call = async (route: string, { body }: { body: string | Int16Array }) => {
    if (route === "/api/call/hearing") return line.hearing(JSON.parse(String(body)).on);
    if (route !== "/api/call/hear" || typeof body === "string") throw new Error(route);
    await sleep(100);
    if (failUpload) throw new Error("Upload failed");
    line.heard(Buffer.from(body.buffer));
    return line.view();
  };
  return vm.runInNewContext(`${page}
    paint = paintLevel = () => {};
    line = { ctx: { sampleRate: 16000 }, view, floor: 0.1, pre: [], preLength: 0, runMs: 0 };
    (chunk) => listen(line, chunk);
  `, {
    view: line.view(), call,
    loudness: (chunk: Float32Array) => chunk[0],
    toPcm: (_chunks: Float32Array[], length: number) => new Int16Array(length),
  }) as (chunk: Float32Array) => void;
}

let open: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const item of open) item.stop();
  open = [];
  vi.useRealTimers();
});

describe("a call with Viby from the phone", () => {
  it("hears what the phone sends, asks Viby, and hands the phone Viby's answer to play", async () => {
    const { line, asked, spoken } = phone();
    open.push(line);
    expect(line.start()).toMatchObject({ on: true, phase: "listening", deaf: false, audio: null });
    line.heard(speech);
    await until(() => line.view().audio !== null);
    expect(asked).toEqual(["what is running?"]);
    expect(spoken).toEqual(["Two are running."]);
    const view = line.view();
    expect(view).toMatchObject({ heard: "what is running?", said: "Two are running.", phase: "speaking", deaf: true });
    // What the phone plays: a WAV at the voice's own rate, only under the id it was given.
    const wav = line.audio(view.audio ?? "");
    expect(wav?.subarray(0, 4).toString("ascii")).toBe("RIFF");
    expect(wav?.readUInt32LE(24)).toBe(22_050);
    expect(line.audio("someone-else")).toBeNull();
    // Heard while Viby speaks: not passed on.
    line.heard(speech);
    line.played(view.audio ?? "");
    await until(() => line.view().phase === "listening" && !line.view().deaf);
    expect(line.view().audio).toBeNull();
    expect(asked).toHaveLength(1);
  });

  it("ends when the person says hang up, as the desktop's call does", async () => {
    const { line, asked } = phone({ heard: ["hang up"] });
    open.push(line);
    line.start();
    line.heard(speech);
    await until(() => !line.on);
    expect(asked).toEqual([]);
    expect(line.view().on).toBe(false);
  });

  it("says Viby's own news (a CLI finished) once nobody is talking", async () => {
    const { line, spoken, word } = phone();
    open.push(line);
    line.start();
    line.hearing(true);
    word({ kind: "note", note: { kind: "finished", ptyId: "p1", runId: null, engine: "Claude Code", workspace: "api", workspaceId: null, copyId: null, changes: null } } as unknown as VibyWord);
    await sleep(30);
    expect(spoken).toEqual([]);
    line.hearing(false);
    await until(() => spoken.length === 1);
    await until(() => line.view().audio !== null);
    line.played(line.view().audio ?? "");
  });

  it.each([false, true])("holds queued speech until the phone submits a continuation (upload failed = %s)", async (fail) => {
    vi.useFakeTimers();
    const { line, word, asked, spoken } = phone({ heard: ["Tell Codex to", "check the tests."] });
    open.push(line);
    line.start();
    line.heard(speech);
    await vi.advanceTimersByTimeAsync(0);
    word({ kind: "problem" });
    await vi.advanceTimersByTimeAsync(4000);
    const feed = phoneMic(line, fail);
    feed(new Float32Array(19_200).fill(0.8));
    await vi.advanceTimersByTimeAsync(2000);
    feed(new Float32Array(12_800));
    await vi.advanceTimersByTimeAsync(99);
    expect(line.view()).toMatchObject({ phase: "hearing", deaf: false });
    expect(spoken).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    if (!fail) {
      expect(asked).toEqual(["Tell Codex to check the tests."]);
      expect(spoken).toEqual(["Two are running."]);
      line.played(line.view().audio!);
      await vi.advanceTimersByTimeAsync(5);
    } else {
      expect(asked).toEqual([]);
    }
    expect(spoken.at(-1)).toBe("call.problem");
  });

  it("releases a queued note on unmute when muting discarded an unfinished sentence", async () => {
    vi.useFakeTimers();
    const { line, word, spoken } = phone({ heard: ["Tell Codex to"] });
    open.push(line);
    line.start();
    line.heard(speech);
    await vi.advanceTimersByTimeAsync(0);
    word({ kind: "problem" });
    line.mute(true);
    await vi.advanceTimersByTimeAsync(6000);
    expect(spoken).toEqual([]);
    line.mute(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(spoken).toEqual(["call.problem"]);
  });

  it("is muted and unmuted from the phone, and drops what it hears while muted", async () => {
    const { line, asked } = phone();
    open.push(line);
    line.start();
    expect(line.mute(true)).toMatchObject({ muted: true, deaf: true });
    line.heard(speech);
    await sleep(30);
    expect(asked).toEqual([]);
    expect(line.mute(false)).toMatchObject({ muted: false, deaf: false });
  });

  it("can't start while a call is on at the computer, and can't talk without Piper", () => {
    expect(() => phone({ atDesk: true }).line.start()).toThrow("already on at the computer");
    expect(phone().line.canTalk()).toBe(true);
    expect(phone({ piper: null }).line.canTalk()).toBe(false);
  });

  it("ends by itself once the phone stops asking (locked, closed, out of reach)", async () => {
    vi.useFakeTimers();
    const { line } = phone();
    open.push(line);
    line.start();
    await vi.advanceTimersByTimeAsync(PHONE_GONE_MS - 6000);
    line.view();
    await vi.advanceTimersByTimeAsync(PHONE_GONE_MS - 6000);
    expect(line.on).toBe(true);
    await vi.advanceTimersByTimeAsync(PHONE_GONE_MS + 6000);
    expect(line.on).toBe(false);
  });

  it("lets go of a line the phone never says it played, once it would long have ended", async () => {
    const { line } = phone();
    open.push(line);
    line.start();
    line.heard(speech);
    await until(() => line.view().audio !== null);
    line.stop();
    expect(line.view()).toMatchObject({ on: false, audio: null });
  });
});

describe("Viby's voice as a file for the phone", () => {
  it("wraps raw audio in a WAV header at the voice's rate", () => {
    const wav = wavOf(new Uint8Array(100), 16_000);
    expect(wav.length).toBe(144);
    expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(28)).toBe(32_000);
    expect(wav.readUInt32LE(40)).toBe(100);
    expect(playMs(44_100, 22_050)).toBe(1000);
  });

  it("asks Piper for raw audio, at the rate its voice file names", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-piper-"));
    const piper = path.join(dir, "piper");
    // A stand-in Piper: echoes what it was told to say, as its "audio".
    fs.writeFileSync(piper, "#!/bin/sh\ncat\n", { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "amy.onnx.json"), JSON.stringify({ audio: { sample_rate: 16_000 } }));
    const spoken = await synthesize(piper, path.join(dir, "amy.onnx"), "Two are\nrunning.");
    expect(spoken.rate).toBe(16_000);
    expect(spoken.pcm.toString()).toBe("Two are running.\n");
    const broken = path.join(dir, "broken");
    fs.writeFileSync(broken, "#!/bin/sh\necho 'no model' >&2\nexit 3\n", { mode: 0o755 });
    await expect(synthesize(broken, path.join(dir, "missing.onnx"), "hi")).rejects.toThrow("no model");
  });
});

describe("the phone's call requests", () => {
  it("are answered only for a paired phone, and say so where a computer can't take a call", async () => {
    const token = newCompanionToken();
    const calls: string[] = [];
    const view = { on: true, phase: "listening", heard: "", said: "", waiting: false, muted: false, deaf: false, audio: "a1", error: null } as const;
    const call: NonNullable<CompanionActions["call"]> = {
      start: () => (calls.push("start"), view),
      view: () => view,
      heard: (pcm) => void calls.push(`heard ${pcm.length}`),
      hearing: (on) => void calls.push(`hearing ${on}`),
      mute: (on) => (calls.push(`mute ${on}`), view),
      stop: () => void calls.push("stop"),
      audio: (id) => (id === "a1" ? wavOf(new Uint8Array(4), 22_050) : null),
      played: (id) => void calls.push(`played ${id}`),
    };
    const base: CompanionActions = {
      desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
      session: async () => ({ ptyId: "p", runId: "r", title: "", detail: "", state: "waiting", changes: null, screen: "", canSend: true, stop: "end" }),
      send: async () => ({ working: false, ptyId: "p", runId: "r" }),
      stop: async () => undefined,
      key: async () => undefined,
      launch: async () => ({ ptyId: "p", runId: "r" }),
      plans: async () => null,
      orchestrator: {} as CompanionActions["orchestrator"],
      hear: async () => ({ text: "", empty: "short" }),
    };
    const server = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: { ...base, call } });
    const without = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: base });
    const at = (port: number, route: string, init: RequestInit = {}, key = token) =>
      fetch(`http://127.0.0.1:${port}${route}`, { ...init, headers: { Authorization: `Bearer ${key}`, ...(init.headers ?? {}) } });
    const json = (body: unknown) => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect(await (await at(server.port, "/api/call/start", json({}))).json()).toMatchObject({ on: true });
      expect((await at(server.port, "/api/call")).status).toBe(200);
      expect((await at(server.port, "/api/call/hear", { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(3200) })).status).toBe(200);
      await at(server.port, "/api/call/hearing", json({ on: true }));
      await at(server.port, "/api/call/mute", json({ on: true }));
      const audio = await at(server.port, "/api/call/audio?id=a1");
      expect(audio.headers.get("content-type")).toBe("audio/wav");
      expect((await audio.arrayBuffer()).byteLength).toBe(48);
      expect((await at(server.port, "/api/call/audio?id=nope")).status).toBe(404);
      await at(server.port, "/api/call/played", json({ id: "a1" }));
      await at(server.port, "/api/call/stop", json({}));
      expect((await at(server.port, "/api/call/dance", json({}))).status).toBe(404);
      expect(calls).toEqual(["start", "heard 3200", "hearing true", "mute true", "played a1", "stop"]);
      // Not paired: nothing.
      expect((await at(server.port, "/api/call/start", json({}), "vf_wrong")).status).toBe(401);
      expect(calls.filter((item) => item === "start")).toHaveLength(1);
      // A computer that can't take a call says why.
      const refused = await at(without.port, "/api/call/start", json({}));
      expect(refused.status).toBe(404);
      expect(((await refused.json()) as { error: string }).error).toContain("Piper");
    } finally {
      await server.close();
      await without.close();
    }
  });
});
