import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { follow, lastReply, newTail, rowsIn, sessionLogs, watchReply } from "../../electron/replies.js";
import { agyDir, claudeProjectDir, codexDayDir, grokSessionsDir } from "../../src/core/replies.js";

// Temp folders stand in for the CLIs' own log folders; nothing reads the real ones.

const tempHome = () => fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-replies-"));
const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const iso = (ms: number) => new Date(ms).toISOString();
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** Back-date a file or folder by an hour: older than any watch looks for, and settled. */
function age(target: string): void {
  const then = Date.now() / 1000 - 3600;
  fs.utimesSync(target, then, then);
}

const claudePrompt = (at: number, text: string, cwd: string) => ({ type: "user", timestamp: iso(at), cwd, message: { role: "user", content: text } });
const claudeAnswer = (at: number, text: string) => ({ type: "assistant", timestamp: iso(at), message: { id: "m1", role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn" } });

/** Every read through fs.promises, per file: where it started and how much it asked for. */
function countReads() {
  const reads = new Map<string, Array<{ position: number; length: number }>>();
  const open = fs.promises.open;
  vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    const file = String(args[0]);
    const read = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
    Object.assign(handle, {
      read: (buffer: Buffer, offset: number, length: number, position: number) => {
        reads.set(file, [...(reads.get(file) ?? []), { position, length }]);
        return read(buffer, offset, length, position);
      },
    });
    return handle;
  });
  return reads;
}

/**
 * A wait for an answer, by a clock of the test's own: the looks read real files, and the time
 * between them passes at once.
 */
function clocked(start: (signal: AbortSignal) => Promise<string | null>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const controller = new AbortController();
  const gaps: number[] = [];
  let answer: string | null | undefined;
  void start(controller.signal).then((reply) => (answer = reply));
  /** A look is over once the next one has its time, or the wait has ended. */
  const looked = async () => {
    while (answer === undefined && !vi.getTimerCount()) await new Promise((resolve) => setImmediate(resolve));
  };
  return {
    /** How long it was from each look to the next. */
    gaps,
    stop: () => controller.abort(),
    /** What the wait came to within `ms`; undefined while it goes on. */
    after: async (ms: number) => {
      const end = Date.now() + ms;
      await looked();
      while (answer === undefined && Date.now() < end) {
        const from = Date.now();
        vi.advanceTimersToNextTimer();
        gaps.push(Date.now() - from);
        await looked();
      }
      return answer;
    },
  };
}

const MINUTE = 60_000;

beforeEach(() => {
  // Nothing here may lead to the logs of the CLIs on this computer.
  for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME"]) vi.stubEnv(name, "");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("reply watchers", () => {
  it("retains prompt markers across a single burst longer than the read and history windows", async () => {
    const log = path.join(tempHome(), "burst.jsonl");
    const tail = newTail();
    write(log, "");
    await follow(log, tail, 256 * 1024);
    const large = JSON.stringify({ tool: "x".repeat(200_000) }) + "\n";
    fs.appendFileSync(log, jsonl([{ kind: "prompt" }]) + large.repeat(30) + jsonl([{ kind: "answer" }]));
    await follow(log, tail, 256 * 1024, (row) => row.kind === "prompt");
    expect(tail.bytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(tail.rows[0].kind).toBe("prompt");
    expect(tail.rows.at(-1)?.kind).toBe("answer");
  });

  it("bounds reads between polls and resumes after a huge unfinished tool record", async () => {
    const log = path.join(tempHome(), "events.jsonl");
    const tail = newTail();
    const reads = countReads();
    const keep = (row: Record<string, unknown>) => row.kind === "prompt";
    write(log, jsonl([{ kind: "prompt", text: "Review this" }]));
    await follow(log, tail, 256 * 1024, keep);
    // A generator writes one enormous tool payload over multiple polls.
    fs.appendFileSync(log, '{"tool":"');
    fs.truncateSync(log, 18 * 1024 * 1024);
    expect(await follow(log, tail, 256 * 1024, keep)).toBe(true);
    expect(Math.max(...(reads.get(log) ?? []).map((r) => r.length))).toBeLessThanOrEqual(256 * 1024);
    expect(tail.rest).toHaveLength(0);
    const before = fs.statSync(log).size;
    fs.appendFileSync(log, 'tail"}\n{"kind":"answer","text":"Finished"}');
    await follow(log, tail, 256 * 1024, keep);
    expect(reads.get(log)?.at(-1)?.position).toBeGreaterThanOrEqual(before);
    expect(rowsIn(tail).map((r) => r.text)).toEqual(["Review this", "Finished"]);
  });

  it("keeps UTF-8 intact at slice boundaries and through interrupted appends", async () => {
    const log = path.join(tempHome(), "events.jsonl");
    const tail = newTail();
    const text = "x".repeat(256 * 1024 - 10) + "🦊";
    const bytes = Buffer.from(jsonl([{ text }, { text: "π" }]));
    fs.writeFileSync(log, bytes.subarray(0, 256 * 1024));
    await follow(log, tail, bytes.length);
    expect(rowsIn(tail)).toHaveLength(0);
    fs.appendFileSync(log, bytes.subarray(256 * 1024));
    await follow(log, tail, bytes.length);
    expect(rowsIn(tail).map((r) => r.text)).toEqual([text, "π"]);
  });

  it("follows a Claude Code log from where each poll stopped", async () => {
    const home = tempHome();
    const cwd = "/work/proj";
    const log = path.join(claudeProjectDir(home, cwd), "s1.jsonl");
    const since = Date.now() - 1000;
    write(log, jsonl([{ type: "permission-mode", timestamp: iso(since - 60_000), filler: "x".repeat(50_000) }, claudePrompt(since + 10, "Fix the build", cwd)]));
    const reads = countReads();
    const controller = new AbortController();
    const reply = watchReply({ kind: "claude", home, cwd, since, words: "fix the build", signal: controller.signal });
    await wait(1600);
    const before = fs.statSync(log).size;
    fs.appendFileSync(log, jsonl([claudeAnswer(since + 20, "Fixed: a missing import.")]));
    expect(await reply).toBe("Fixed: a missing import.");
    const positions = (reads.get(log) ?? []).map((read) => read.position);
    // The first look reads the log; later polls read only what it gained.
    expect(positions[0]).toBe(0);
    expect(positions.slice(1).every((position) => position >= before)).toBe(true);
    expect((reads.get(log) ?? []).reduce((sum, read) => sum + read.length, 0)).toBe(fs.statSync(log).size);
  });

  it("still finds the answer when a turn writes more than the window after its prompt", async () => {
    const home = tempHome();
    const cwd = "/work/long";
    const log = path.join(claudeProjectDir(home, cwd), "s1.jsonl");
    const since = Date.now() - 1000;
    write(log, jsonl([claudePrompt(since + 10, "Refactor the parser", cwd)]));
    const controller = new AbortController();
    const reply = watchReply({ kind: "claude", home, cwd, since, words: "refactor the parser", signal: controller.signal });
    await wait(300);
    // Tool results, 6 MB of them, between the prompt and the answer.
    const result = (n: number) => ({ type: "user", timestamp: iso(since + 20 + n), message: { role: "user", content: [{ type: "tool_result", content: "y".repeat(200_000) }] } });
    for (let chunk = 0; chunk < 3; chunk += 1) {
      fs.appendFileSync(log, jsonl(Array.from({ length: 10 }, (_, n) => result(chunk * 10 + n))));
      await wait(800);
    }
    fs.appendFileSync(log, jsonl([claudeAnswer(since + 100, "Done: the parser is split in two.")]));
    const timer = setTimeout(() => controller.abort(), 5000);
    expect(await reply).toBe("Done: the parser is split in two.");
    clearTimeout(timer);
  }, 15_000);

  it("reads Grok Build's history and events once, then only what they gain", async () => {
    const home = tempHome();
    const cwd = "/work/grok";
    const session = path.join(grokSessionsDir(home, cwd), "s1");
    const since = Date.now() - 1000;
    const history = path.join(session, "chat_history.jsonl");
    const events = path.join(session, "events.jsonl");
    // A long history from earlier turns, which a poll used to read whole every 700 ms.
    const earlier = Array.from({ length: 200 }, (_, index) => ({ type: "assistant", content: `older answer ${index} ${"y".repeat(2000)}` }));
    write(history, jsonl([...earlier, { type: "user", content: [{ type: "text", text: "Review the parser" }] }]));
    write(events, jsonl([{ ts: iso(since + 10), type: "turn_started" }]));
    const reads = countReads();
    const controller = new AbortController();
    const reply = watchReply({ kind: "grok", home, cwd, since, words: "review the parser", signal: controller.signal });
    await wait(1600);
    fs.appendFileSync(history, jsonl([{ type: "assistant", content: "The parser drops the last line." }]));
    fs.appendFileSync(events, jsonl([{ ts: iso(since + 30), type: "turn_ended" }]));
    expect(await reply).toBe("The parser drops the last line.");
    const total = (file: string) => (reads.get(file) ?? []).reduce((sum, read) => sum + read.length, 0);
    expect(total(history)).toBe(fs.statSync(history).size);
    expect(total(events)).toBe(fs.statSync(events).size);
    expect(await lastReply({ kind: "grok", home, cwd, since })).toBe("The parser drops the last line.");
  });

  it("finds a new worktree's Claude Code log by the cwd inside it, listing each unchanged folder once", async () => {
    const home = tempHome();
    const cwd = "/work/new-tree";
    const projects = path.join(home, ".claude", "projects");
    // Other projects' old logs, all of them settled.
    for (let index = 0; index < 20; index += 1) {
      const folder = path.join(projects, `-work-other-${index}`);
      write(path.join(folder, "old.jsonl"), jsonl([claudePrompt(Date.now() - 7_200_000, "old", `/work/other-${index}`)]));
      age(path.join(folder, "old.jsonl"));
      age(folder);
    }
    age(projects);
    const listed = new Map<string, number>();
    const readdir = fs.promises.readdir;
    vi.spyOn(fs.promises, "readdir").mockImplementation(((dir: string, options: never) => {
      listed.set(String(dir), (listed.get(String(dir)) ?? 0) + 1);
      return readdir(dir, options);
    }) as typeof readdir);
    const since = Date.now() - 1000;
    const controller = new AbortController();
    const reply = watchReply({ kind: "claude", home, cwd, since, words: "", signal: controller.signal });
    await wait(1600);
    // Claude Code spells this folder its own way, and writes the session there.
    const spelled = path.join(projects, "-work-new-tree-x");
    write(path.join(spelled, "s.jsonl"), jsonl([claudePrompt(since + 10, "Set it up", cwd), claudeAnswer(since + 20, "Set up.")]));
    expect(await reply).toBe("Set up.");
    for (let index = 0; index < 20; index += 1) expect(listed.get(path.join(projects, `-work-other-${index}`))).toBe(1);
    expect(listed.get(spelled)).toBeGreaterThanOrEqual(1);
    expect(await lastReply({ kind: "claude", home, cwd, since })).toBe("Set up.");
  });

  it("stops looking once the wait is called off", async () => {
    const home = tempHome();
    const cwd = "/work/quiet";
    write(path.join(claudeProjectDir(home, cwd), "s.jsonl"), jsonl([claudePrompt(Date.now(), "Anything", cwd)]));
    const opened = vi.spyOn(fs.promises, "open");
    const controller = new AbortController();
    const reply = watchReply({ kind: "claude", home, cwd, since: Date.now() - 1000, words: "", signal: controller.signal });
    await wait(800);
    controller.abort();
    expect(await reply).toBeNull();
    const calls = opened.mock.calls.length;
    await wait(1600);
    expect(opened.mock.calls.length).toBe(calls);
  });
});

describe("the answer to one message", () => {
  const cwd = "/home/me/demo";
  const question = "[Question m4f2a91 from Codex, sent through VibeForge]\nIs the login page done?";
  /** A message that Claude Code's running turn took: it has no prompt row. */
  const taken = (at: number, prompt: string) => ({ type: "attachment", timestamp: iso(at), attachment: { type: "queued_command", prompt, commandMode: "prompt" } });

  it("is waited for as long as it takes, in a Codex session begun days ago, and another turn's is never taken for it", async () => {
    const home = tempHome();
    const now = Date.now();
    const log = path.join(codexDayDir(home, new Date(now - 4 * 24 * 60 * MINUTE)), "rollout-s.jsonl");
    const row = (type: string, payload: object) => ({ timestamp: iso(Date.now()), type, payload });
    const event = (type: string, more: object = {}) => row("event_msg", { type, ...more });
    const turn = (prompt: string, ...rest: object[]) => [event("task_started"), event("item_completed", { item: { type: "UserMessage", content: [{ type: "text", text: prompt }] } }), ...rest];
    const over = (reply: string | null) => event("task_complete", { last_agent_message: reply });
    const add = (rows: object[]) => fs.appendFileSync(log, jsonl(rows));
    // The same words were answered once before.
    const before = turn(question, over("Not yet.")).map((entry) => ({ ...entry, timestamp: iso(now - 24 * 60 * MINUTE) }));
    write(log, jsonl([row("session_meta", { cwd }), ...before, ...turn("Run every check", over("Every check passes."))]));
    const waiting = clocked((signal) => watchReply({ kind: "codex", home, cwd, since: now - 1000, words: "m4f2a91", exact: true, signal }));
    // For words that were dictated, the only answer there is does after 8 seconds, and half an hour ends the wait.
    expect(await waiting.after(40 * MINUTE)).toBeUndefined();
    // Neither a turn that was stopped nor one that ended without words has answered it.
    add(turn(question, event("turn_aborted")));
    expect(await waiting.after(MINUTE)).toBeUndefined();
    add(turn(question, over(null)));
    expect(await waiting.after(MINUTE)).toBeUndefined();
    add(turn("What is two and two?", over("FOUR")));
    expect(await waiting.after(MINUTE)).toBeUndefined();
    add(turn(question, over("It is done.")));
    expect(await waiting.after(MINUTE)).toBe("It is done.");
  });

  it("is looked for often at first, and seldom after ten minutes", async () => {
    const waiting = clocked((signal) => watchReply({ kind: "claude", home: tempHome(), cwd, since: Date.now(), words: "m4f2a91", exact: true, signal }));
    await waiting.after(12 * MINUTE);
    expect(waiting.gaps[0]).toBe(700);
    expect(waiting.gaps.at(-1)).toBe(5000);
    expect(waiting.gaps).toEqual([...waiting.gaps].sort((a, b) => a - b));
    waiting.stop();
    expect(await waiting.after(MINUTE)).toBeNull();
  });

  it("is read in the log that took the message, not in the sender's, which has its id in the answer it got", async () => {
    const home = tempHome();
    const now = Date.now();
    const log = (name: string) => path.join(claudeProjectDir(home, cwd), `${name}.jsonl`);
    // One on each side of it, as a folder is listed in any order.
    write(log("a-sender"), jsonl([claudePrompt(now - MINUTE, "Ask about the login page", cwd)]));
    write(log("m-target"), jsonl([claudePrompt(now - MINUTE, "Build the login page", cwd), taken(now, question)]));
    write(log("z-sender"), jsonl([claudePrompt(now - MINUTE, "Ask about it too", cwd)]));
    const waiting = clocked((signal) => watchReply({ kind: "claude", home, cwd, since: now - 1000, words: "m4f2a91", exact: true, signal }));
    expect(await waiting.after(1000)).toBeUndefined();
    const heard = "[Answer m9c1d20 from Claude Code to your message m4f2a91, sent through VibeForge]\nNot yet.";
    for (const name of ["a-sender", "z-sender"]) fs.appendFileSync(log(name), jsonl([claudePrompt(Date.now(), heard, cwd), claudeAnswer(Date.now(), "Then I wait.")]));
    expect(await waiting.after(MINUTE)).toBeUndefined();
    fs.appendFileSync(log("m-target"), jsonl([claudeAnswer(Date.now(), "It is done.")]));
    expect(await waiting.after(MINUTE)).toBe("It is done.");
  });

  it.each(["before the wait began", "during the wait"])("is found however much the turn wrote after the message, which came %s", async (when) => {
    const home = tempHome();
    const sent = Date.now() - 180 * MINUTE;
    const log = path.join(claudeProjectDir(home, cwd), "s1.jsonl");
    const output = Array.from({ length: 10 }, (_, n) => ({ type: "user", timestamp: iso(sent + 1000 + n), message: { role: "user", content: [{ type: "tool_result", content: "y".repeat(100_000) }] } }));
    const asked = [taken(sent, question), ...output];
    write(log, jsonl([claudePrompt(sent - MINUTE, "Build the login page", cwd), ...output, ...(when === "during the wait" ? [] : asked)]));
    const waiting = clocked((signal) => watchReply({ kind: "claude", home, cwd, since: sent - 2000, words: "m4f2a91", exact: true, signal }));
    expect(await waiting.after(1000)).toBeUndefined();
    fs.appendFileSync(log, jsonl(when === "during the wait" ? asked : output));
    expect(await waiting.after(1000)).toBeUndefined();
    fs.appendFileSync(log, jsonl([...output, claudeAnswer(Date.now(), "It is done.")]));
    expect(await waiting.after(1000)).toBe("It is done.");
  });

  it("is told apart in Grok Build's sessions too, where the end of a turn is in a second file", async () => {
    const home = tempHome();
    const add = (session: string, ...history: object[]) => {
      const dir = path.join(grokSessionsDir(home, cwd), session);
      fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(path.join(dir, "chat_history.jsonl"), jsonl(history));
      fs.appendFileSync(path.join(dir, "events.jsonl"), jsonl(["turn_started", "turn_ended"].map((type) => ({ type, ts: iso(Date.now()) }))));
    };
    add("m-target", { type: "user", content: question });
    const waiting = clocked((signal) => watchReply({ kind: "grok", home, cwd, since: Date.now() - 1000, words: "m4f2a91", exact: true, signal }));
    // That turn ended without words, and two others then hear about the message.
    expect(await waiting.after(MINUTE)).toBeUndefined();
    for (const name of ["a-sender", "z-sender"]) add(name, { type: "user", content: "[Answer m9c1d20 to your message m4f2a91]\nNot yet." }, { type: "assistant", content: "Then I wait." });
    expect(await waiting.after(MINUTE)).toBeUndefined();
    add("m-target", { type: "user", content: question }, { type: "assistant", content: "It is done." });
    expect(await waiting.after(MINUTE)).toBe("It is done.");
  });
});

describe("Antigravity's transcripts, which don't say what folder they are from", () => {
  const cwd = "/home/me/demo";
  const transcript = (home: string, id: string) => path.join(agyDir(home), "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  /** Antigravity's own note of the newest conversation in each folder. */
  const newest = (home: string, of: Record<string, string>) => write(path.join(agyDir(home), "cache", "last_conversations.json"), JSON.stringify(of, null, 2));
  const step = (index: number, at: number, type: string, more: object) => ({ step_index: index, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL", type, status: "DONE", created_at: iso(at), ...more });
  const sent = (index: number, at: number, text: string) => step(index, at, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const said = (index: number, at: number, content: string) => step(index, at, "PLANNER_RESPONSE", { content });

  it("give the answer of this folder's own conversation, or of the one that was sent the words, and never of another", async () => {
    const home = tempHome();
    const now = Date.now();
    const ask = (more: object = {}) => lastReply({ kind: "agy", home, cwd, since: now - 5000, ...more });
    // Not written to since: it has no part in this.
    write(transcript(home, "c-0"), jsonl([sent(0, now, "Paint the door"), said(1, now, "The door is red.")]));
    age(transcript(home, "c-0"));
    write(transcript(home, "c-1"), jsonl([sent(0, now, "Fix the header"), said(1, now, "The header is fixed.")]));
    // Nothing ties it to this folder yet but what it was sent.
    for (const more of [{}, { words: "paint the door" }, { of: {} }, { of: { words: "Paint the door" } }]) expect(await ask(more)).toBeNull();
    for (const more of [{ words: "fix the header" }, { of: { words: "Fix the header" } }, { of: { session: "c-1" } }]) expect(await ask(more)).toBe("The header is fixed.");
    newest(home, { [cwd]: "c-1" });
    for (const more of [{}, { of: {} }]) expect(await ask(more)).toBe("The header is fixed.");
    // Another one at work, maybe an older one of this folder: the last answer can be either's.
    write(transcript(home, "c-2"), jsonl([sent(0, now, "Fix the footer"), said(1, now, "The footer is fixed.")]));
    for (const more of [{}, { words: "paint the door" }]) expect(await ask(more)).toBeNull();
    for (const more of [{ words: "fix the footer" }, { of: { words: "Fix the footer" } }]) expect(await ask(more)).toBe("The footer is fixed.");
    // One that was sent the words and is still at work: what it said last, not what another did.
    write(transcript(home, "c-3"), jsonl([sent(0, now, "Check the links"), said(1, now, "Two are broken."), sent(2, now + 3000, "Fix the links")]));
    expect(await ask({ words: "fix the links" })).toBe("Two are broken.");
    // Known to be other folders', they are left out, also when they were given the same task.
    newest(home, { [cwd]: "c-1", "/home/me/other": "c-2", "/home/me/third": "c-3" });
    for (const more of [{}, { words: "fix the header" }]) expect(await ask(more)).toBe("The header is fixed.");
    expect(await ask({ of: { words: "Fix the footer" } })).toBeNull();
    // Without a folder in them, they can't say which session a terminal is in.
    expect(await sessionLogs({ kind: "agy", home, cwd, since: now - 5000 })).toEqual([]);
  });

  it("are watched for the words, and without them only this folder's own counts", async () => {
    const home = tempHome();
    const now = Date.now();
    const own = transcript(home, "c-1");
    write(own, jsonl([sent(0, now - MINUTE, "Check the pages"), step(1, now - MINUTE, "PLANNER_RESPONSE", { tool_calls: [{ name: "run_command", args: {} }] })]));
    write(transcript(home, "c-2"), jsonl([sent(0, now, "Something else"), said(1, now, "Something else is done.")]));
    newest(home, { [cwd]: "c-1" });
    const watch = (words: string) => clocked((signal) => watchReply({ kind: "agy", home, cwd, since: now - 5000, words, signal }));
    const waiting = watch("and the footer too");
    // For the other CLIs the only turn there is would do after 8 seconds. This one can be another folder's.
    expect(await waiting.after(MINUTE)).toBeUndefined();
    const ran = `Created At: ${iso(now)}\nCompleted At: ${iso(now + 9000)}\nCommand exited with code 0.`;
    fs.appendFileSync(own, jsonl([step(2, now, "GENERIC", { content: ran }), sent(3, now + 4000, "And the footer too, please"), said(4, now + 12_000, "Pages and footer are fine.")]));
    expect(await waiting.after(MINUTE)).toBe("Pages and footer are fine.");
    // The other one is in use too, and may be an older one of this folder. It isn't taken for its own.
    vi.useRealTimers();
    expect(await watch("").after(MINUTE)).toBe("Pages and footer are fine.");
  });
});

describe("a folder that is reached through a link", () => {
  it("has its CLIs' logs under its real path", async () => {
    const home = tempHome();
    const now = Date.now();
    const real = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-real-")));
    const cwd = path.join(home, "shop");
    fs.symlinkSync(real, cwd);
    write(path.join(claudeProjectDir(home, real), "s1.jsonl"), jsonl([claudePrompt(now, "Fix the header", real), claudeAnswer(now + 1, "The header is fixed.")]));
    const meta = { timestamp: iso(now), type: "session_meta", payload: { id: "s2", cwd: real } };
    const user = { timestamp: iso(now), type: "event_msg", payload: { type: "user_message", message: "Fix the footer" } };
    const done = { timestamp: iso(now + 1), type: "event_msg", payload: { type: "task_complete", last_agent_message: "The footer is fixed." } };
    write(path.join(codexDayDir(home, new Date(now)), "rollout-s2.jsonl"), jsonl([meta, user, done]));
    for (const [kind, words, answer] of [["claude", "Fix the header", "The header is fixed."], ["codex", "Fix the footer", "The footer is fixed."]] as const) {
      const of = { kind, home, cwd, since: now - 5000 };
      expect(await lastReply(of), kind).toBe(answer);
      expect(await sessionLogs(of), kind).toHaveLength(1);
      expect(await clocked((signal) => watchReply({ ...of, words, signal })).after(MINUTE), kind).toBe(answer);
      vi.useRealTimers();
    }
    fs.rmSync(real, { recursive: true });
  });
});
