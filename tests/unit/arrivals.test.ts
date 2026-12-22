import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arrived } from "../../electron/replies.js";
import { arrivalIn, showsArrival } from "../../src/core/arrivals.js";
import { agyDir, asksFor, claudeProjectDir, codexDayDir, grokSessionsDir, lastReplyIn, logRows, marksTurn, turnFor, type LogRow, type ReplyLog } from "../../src/core/replies.js";

// Which turn took a message, what that turn answered, and whether a message got to its CLI. The
// logs in fixtures/cli-logs are made from real ones (Claude Code 2.1.354, Codex 0.178.0,
// Antigravity CLI 1.5.32): the rows are as those CLIs write them, the words, folders and ids are
// made up. In claude.jsonl, codex.jsonl and agy.jsonl messages come in while a long turn works, one
// waits for the next turn, a turn is stopped, the conversation is compacted, and at the end the
// person asks about something else.

const read = (name: string): LogRow[] => logRows(fs.readFileSync(path.join(import.meta.dirname, "fixtures", "cli-logs", name), "utf8"));
const CLAUDE = read("claude.jsonl");
const CODEX = read("codex.jsonl");
const AGY = read("agy.jsonl");
/** Antigravity with messages that went into the running turn one by one. */
const AGY_NEXT = read("agy-next-step.jsonl");

const at = (seconds: number) => Date.parse("2026-12-01T10:00:00Z") + seconds * 1000;
const iso = (ms: number) => new Date(ms).toISOString();
const jsonl = (rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");
const answerIn = (kind: ReplyLog, log: LogRow[], words: string, since = at(0)) => turnFor(kind, log, "", since, words);
const got = (reply: string | null) => ({ prompted: true, matched: true, reply });

const has = (text: string) => (row: LogRow) => JSON.stringify(row).includes(text);
/** The rows up to the one that has `text` in it, that one left out. */
const upTo = (log: LogRow[], text: string) => log.slice(0, log.findIndex(has(text)));

const OPENER = "run the four checks one after another";
const KIWI = "The third code word is KIWI, please add that one too.";
const DONE = "DONE PINEAPPLE MANGO KIWI";

/** What each CLI writes when a person stops a turn. */
const STOP = {
  claude: [{ type: "user", timestamp: iso(at(54)), message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } }],
  codex: [{ type: "event_msg", timestamp: iso(at(38)), payload: { type: "turn_aborted", turn_id: "t", reason: "interrupted" } }],
  agy: AGY.slice(19, 21),
};
/** The last turn of each session, about something else: "Never mind. What is two and two?" and "FOUR". */
const LATER = { claude: CLAUDE.slice(-3), codex: CODEX.slice(-6), agy: AGY.slice(-2) };

/** A message that Claude Code's running turn took: it has no prompt row. */
const taken = (seconds: number, prompt: string): LogRow => ({ type: "attachment", timestamp: iso(at(seconds)), attachment: { type: "queued_command", prompt, commandMode: "prompt" } });
/** Where Claude Code answers m1d8e22, the message that had to wait. */
const STARTED = CLAUDE.findIndex(has('"STARTED"'));
const codexEvent = (seconds: number, type: string, more: object = {}): LogRow => ({ timestamp: iso(at(seconds)), type: "event_msg", payload: { type, ...more } });
/** A Codex session from before its log said when a turn starts: one answered, one stopped, one about something else. */
const OLDEST = [
  codexEvent(1, "user_message", { message: "Fix the login page" }),
  codexEvent(2, "agent_message", { message: "It is fixed." }),
  codexEvent(3, "task_complete", { last_agent_message: null }),
  codexEvent(4, "user_message", { message: "[Question m4f2a91 from Claude Code, sent through VibeForge]\nWhich file was it?" }),
  codexEvent(5, "turn_aborted"),
  codexEvent(6, "user_message", { message: "Never mind. What is two and two?" }),
  codexEvent(7, "agent_message", { message: "FOUR" }),
  codexEvent(8, "task_complete", { last_agent_message: "FOUR" }),
];

describe("the turn that took a message", () => {
  it.each([
    ["claude", CLAUDE, [OPENER, "m4f2a91", "m7b3c05", KIWI]],
    ["codex", CODEX, [OPENER, "m4f2a91", "m7b3c05", KIWI]],
    ["agy", AGY, [OPENER, "m4f2a91", KIWI]],
    ["agy", AGY_NEXT, [OPENER, "m4f2a91", "m7b3c05", KIWI]],
  ] as const)("%s: answers the message that opened it and each one it took on its way with its last message", (kind, log, sent) => {
    const working = upTo(log, DONE);
    for (const words of sent) {
      expect(answerIn(kind, working, words)).toEqual(got(null));
      expect(answerIn(kind, log, words)).toEqual(got(DONE));
    }
  });

  it("keeps a message that waited for the next turn apart from the turn it waited for", () => {
    expect(answerIn("claude", CLAUDE, "m1d8e22")).toEqual(got("STARTED"));
    expect(answerIn("codex", CODEX, "m1d8e22")).toEqual(got("STARTED"));
    const released = AGY.findIndex((row) => String(row.content).includes("m1d8e22"));
    expect(answerIn("agy", [...AGY.slice(0, released + 1), { ...AGY.at(-1), step_index: released + 1, content: "STARTED" }], "m1d8e22")).toEqual(got("STARTED"));
  });

  it("gives Claude Code's messages that waited together the one answer, but not one that was left when it was killed", () => {
    const first = CLAUDE.findIndex((row) => row.type === "user" && has("[Message m1d8e22")(row));
    const second = (ms: number) => ({ ...CLAUDE[first], timestamp: iso(Date.parse(String(CLAUDE[first].timestamp)) + ms), message: { role: "user", content: "[Message m0c4e77 from Codex, sent through VibeForge]\nThen look at the footer." } });
    const log = (ms: number) => [...CLAUDE.slice(0, first + 1), second(ms), ...CLAUDE.slice(first + 1)];
    for (const words of ["m1d8e22", "m0c4e77"]) expect(answerIn("claude", log(2), words)).toEqual(got("STARTED"));
    expect(answerIn("claude", log(60_000), "m1d8e22")).toEqual(got(null));
    expect(answerIn("claude", log(60_000), "m0c4e77")).toEqual(got("STARTED"));
  });

  it.each([
    ["claude", CLAUDE],
    ["codex", CODEX],
    ["agy", AGY],
  ] as const)("%s: a turn that was stopped or cut off has no answer, whatever is asked and answered after it", (kind, log) => {
    // Nothing says so when the CLI was killed, nor in Antigravity's when its model was thinking.
    for (const stop of [STOP[kind], []]) {
      const cut = [...upTo(log, DONE), ...stop, ...LATER[kind]];
      for (const words of [OPENER, "m4f2a91", KIWI]) expect(answerIn(kind, cut, words)).toEqual(got(null));
      expect(answerIn(kind, cut, "Never mind. What is two and two?")).toEqual(got("FOUR"));
    }
    // Stopped at an approval prompt, as the session itself goes.
    expect(answerIn(kind, log, kind === "agy" ? "m1d8e22" : "m9c1d20")).toEqual(got(null));
  });

  it.each([
    ["claude", CLAUDE],
    ["codex", CODEX],
    ["agy", AGY],
  ] as const)("%s: a compaction's summary is no message, and what is sent after it is found", (kind, log) => {
    const compacted = log.slice(log.findIndex((row) => row.type === "compacted" || row.type === "CHECKPOINT" || row.isCompactSummary === true));
    expect(JSON.stringify(compacted[0])).toContain("m4f2a91");
    expect(answerIn(kind, compacted, "m4f2a91").matched).toBe(false);
    expect(compacted.some((row) => asksFor(kind, row, "m4f2a91"))).toBe(false);
    expect(answerIn(kind, compacted, "two and two")).toEqual(got("FOUR"));
  });

  it("doesn't take what a CLI does by itself for an answer to the message before", () => {
    // Its background command ended, so Claude Code began a turn: "OVER". The turn before it had no
    // answer, and either of two rows says it was over: its own last one, or the news that begins the next.
    const unanswered = CLAUDE.filter((row) => !has('"STARTED"')(row));
    for (const gone of ["turn_duration", "<task-notification>"]) {
      const log = unanswered.filter((row) => !has(gone)(row));
      expect(JSON.stringify(log)).toContain("OVER");
      expect(answerIn("claude", log, "m1d8e22")).toEqual(got(null));
    }
    // Antigravity does the same once its turn is over, and after one that was stopped.
    const notice = AGY.find((row) => row.type === "SYSTEM_MESSAGE") as LogRow;
    const over = { ...AGY.at(-1), step_index: 101, content: "OVER" };
    expect(answerIn("agy", [...AGY_NEXT, { ...notice, step_index: 100 }, over], KIWI)).toEqual(got(DONE));
    expect(answerIn("agy", [...AGY.slice(0, 21), { ...notice, step_index: 100 }, over], "m1d8e22")).toEqual(got(null));
  });

  it("keeps Claude Code's answer when a hook sends it back to work, and a message it takes then gets the next one", () => {
    const answered = CLAUDE.slice(0, STARTED + 1);
    const hook = { type: "user", isMeta: true, timestamp: iso(at(58)), message: { role: "user", content: "Stop hook feedback: run the tests first." } };
    const tested = { ...answered.at(-1), message: { id: "msg_more", role: "assistant", content: [{ type: "text", text: "TESTED" }], stop_reason: "end_turn" } };
    expect(answerIn("claude", [...answered, hook, tested], "m1d8e22")).toEqual(got("STARTED"));
    expect(lastReplyIn("claude", [...answered, hook, tested])).toBe("TESTED");
    const asked = [...answered, hook, taken(59, "[Question m0c4e77 from Codex, sent through VibeForge]\nDid the tests pass?")];
    expect(answerIn("claude", asked, "m0c4e77")).toEqual(got(null));
    expect(answerIn("claude", [...asked, tested], "m0c4e77")).toEqual(got("TESTED"));
  });

  it("finds the newest answer past turns that have none", () => {
    expect([CLAUDE, CODEX, AGY].map((log, index) => lastReplyIn((["claude", "codex", "agy"] as const)[index], log))).toEqual(["FOUR", "FOUR", "FOUR"]);
    expect(lastReplyIn("claude", upTo(CLAUDE, "Never mind."))).toBe("OVER");
    expect(lastReplyIn("codex", upTo(CODEX, "Never mind."))).toBe("STARTED");
    // A stopped turn and "/compact" have none; further back than asked it doesn't look.
    expect(lastReplyIn("agy", upTo(AGY, "Never mind."))).toBeNull();
    expect(lastReplyIn("agy", upTo(AGY, "Never mind."), "", "", 3)).toBe(DONE);
    expect(lastReplyIn("codex", CODEX, "", "the third code word is KIWI")).toBe(DONE);
  });

  it("finds the answer of the turn that was under way at a moment, whatever came after it", () => {
    const answers = (seconds: number) => [CLAUDE, CODEX, AGY].map((log, index) => lastReplyIn((["claude", "codex", "agy"] as const)[index], log, "", "", 2, at(seconds)));
    expect(answers(30)).toEqual([DONE, DONE, DONE]);
    // By then Antigravity was stopped, and later Codex too: another turn's answer isn't taken instead. Claude Code had begun a turn by itself.
    expect(answers(100)).toEqual(["STARTED", "STARTED", null]);
    expect(answers(200)).toEqual(["OVER", null, null]);
    expect(lastReplyIn("codex", CODEX, "", "", 2, at(-60))).toBeNull();
    // Logs that say less than where a turn begins and ends.
    const old = (seconds: number) => lastReplyIn("codex", OLDEST, "", "", 2, at(seconds));
    expect([0, 3, 5, 9].map(old)).toEqual([null, "It is fixed.", null, "FOUR"]);
  });

  it("still reads Codex sessions begun before 0.178, also when they are resumed in the new version", () => {
    const over = codexEvent(5, "task_complete", { last_agent_message: null });
    const old = [
      codexEvent(0, "task_started"),
      codexEvent(1, "user_message", { message: "Fix the login page" }),
      codexEvent(2, "agent_message", { message: "Looking at it.", phase: "commentary" }),
      codexEvent(3, "user_message", { message: "[Question m4f2a91 from Claude Code, sent through VibeForge]\nWhich file is it?" }),
      codexEvent(4, "agent_message", { message: "It was login.ts, and it is fixed.", phase: "final_answer" }),
    ];
    for (const words of ["fix the login page", "m4f2a91"]) {
      expect(answerIn("codex", old, words)).toEqual(got(null));
      expect(answerIn("codex", [...old, over], words)).toEqual(got("It was login.ts, and it is fixed."));
    }
    // A remark on the way is no answer.
    expect(answerIn("codex", [...old.slice(0, 3), over], "fix the login page")).toEqual(got(""));
    expect(lastReplyIn("codex", [...old, over])).toBe("It was login.ts, and it is fixed.");
    expect(lastReplyIn("codex", [...old, over, ...LATER.codex])).toBe("FOUR");
    expect(answerIn("codex", OLDEST, "fix the login page")).toEqual(got("It is fixed."));
    expect(answerIn("codex", OLDEST, "m4f2a91")).toEqual(got(null));
    expect(answerIn("codex", OLDEST, "never mind")).toEqual(got("FOUR"));
  });
});

describe("Antigravity's steps", () => {
  const input = (step: number, seconds: number, text: string): LogRow => ({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: iso(at(seconds)), content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` });
  const model = (step: number, seconds: number, content: string, more: object = {}): LogRow => ({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(at(seconds)), content, ...more });
  const calls = (step: number, seconds: number) => model(step, seconds, "", { tool_calls: [{ name: "run_command", args: {} }] });
  const tool = (step: number, from: number, to: number, more: object = {}): LogRow => ({
    step_index: step,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: iso(at(from)),
    content: `Created At: ${iso(at(from))}\nCompleted At: ${iso(at(to))}\nCommand exited with code 0.`,
    ...more,
  });

  it("goes by their numbers, and by the last to end of commands that ran at once", () => {
    const log = [input(0, 0, "Check both"), calls(1, 1), tool(3, 2, 4), input(4, 7, "And the footer"), tool(2, 2, 9), model(5, 10, "Both are fine.")];
    for (const words of ["check both", "and the footer"]) expect(answerIn("agy", log, words)).toEqual(got("Both are fine."));
  });

  it("takes messages that waited for a turn's end into the next one together, also across a second", () => {
    const log = [input(0, 0, "Check both"), model(1, 5, "Both are fine."), input(2, 6, "And the footer"), input(3, 7, "And the links"), model(4, 9, "Those too.")];
    for (const words of ["and the footer", "and the links"]) expect(answerIn("agy", log, words)).toEqual(got("Those too."));
  });

  it("can't tell when a command left in the background was done, so the turn takes what comes next, unless it was compacted", () => {
    const start = [input(0, 0, "Check both"), calls(1, 1)];
    const left = tool(2, 2, 2, { status: "RUNNING", content: `Created At: ${iso(at(2))}\nTool is running as a background task with task id: demo/task-2` });
    const rest = [input(4, 30, "And the footer"), model(5, 40, "All fine.")];
    // The same right behind a call whose result isn't there.
    for (const log of [[...start, left, ...rest], [...start, ...rest]]) expect(answerIn("agy", log, "check both")).toEqual(got("All fine."));
    const compacted = [...start, left, { step_index: 3, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: iso(at(20)), content: "# Resuming from a compaction" }, ...rest];
    expect(answerIn("agy", compacted, "check both")).toEqual(got(null));
    expect(answerIn("agy", compacted, "and the footer")).toEqual(got("All fine."));
  });

  it("lets go of what the person took back, whose numbers are used again", () => {
    const log = [input(0, 0, "Paint it blue"), model(1, 1, "It is blue."), input(2, 5, "Paint it red"), model(3, 6, "It is red."), input(2, 60, "Paint it green"), model(3, 61, "It is green.")];
    expect(answerIn("agy", log, "paint it green")).toEqual(got("It is green."));
    expect(answerIn("agy", log, "paint it red").matched).toBe(false);
    expect(lastReplyIn("agy", log)).toBe("It is green.");
  });

  it("goes on after a command that was called off, a failed call and a compaction, as the CLI does", () => {
    const log = [
      input(0, 0, "Tidy the shelves"),
      calls(1, 1),
      tool(2, 2, 3, { status: "CANCELED" }),
      calls(3, 4),
      tool(4, 5, 8, { status: "ERROR" }),
      input(5, 6, "And the floor"),
      model(6, 9, "The request failed.", { status: "ERROR" }),
      { step_index: 7, source: "SYSTEM", type: "CHECKPOINT", status: "DONE", created_at: iso(at(10)), content: "# Resuming from a compaction" },
      model(8, 11, "Shelves and floor are tidy."),
    ];
    for (const words of ["tidy the shelves", "and the floor"]) expect(answerIn("agy", log, words)).toEqual(got("Shelves and floor are tidy."));
  });
});

describe("whether a message arrived, by the CLI's log", () => {
  /** What the log says of a message as it grows row by row, each change once. */
  const grows = (kind: ReplyLog, log: LogRow[], find: string) =>
    log.map((_, index) => arrivalIn(kind, log.slice(0, index + 1), find, at(0))).filter((now, index, all) => now !== all[index - 1]);

  it("Claude Code holds a message, then a turn takes it: the running one or the next", () => {
    for (const find of ["m4f2a91", "m7b3c05", KIWI, "m1d8e22"]) expect(grows("claude", CLAUDE, find)).toEqual([null, "queued", "taken"]);
    // During a compaction it only notes down that something waits.
    expect(grows("claude", CLAUDE, "m9c1d20")).toEqual([null, "taken"]);
    const enqueued = CLAUDE.findIndex((row) => row.operation === "enqueue" && String(row.content).includes("m1d8e22"));
    const dequeued = CLAUDE.findIndex((row, index) => index > enqueued && row.operation === "dequeue");
    expect(arrivalIn("claude", CLAUDE.slice(0, dequeued + 1), "m1d8e22", at(0))).toBe("queued");
  });

  it("Codex and Antigravity write it down once a turn takes it", () => {
    for (const find of ["m4f2a91", "m7b3c05", KIWI, "m1d8e22", "m9c1d20"]) expect(grows("codex", CODEX, find)).toEqual([null, "taken"]);
    for (const find of ["m4f2a91", KIWI, "m1d8e22"]) expect(grows("agy", AGY, find)).toEqual([null, "taken"]);
    for (const find of ["m4f2a91", "m7b3c05", KIWI]) expect(grows("agy", AGY_NEXT, find)).toEqual([null, "taken"]);
  });

  it("doesn't count one the person took back out of Claude Code's queue, unless a turn has it already", () => {
    const held = CLAUDE.slice(0, CLAUDE.findIndex((row) => row.operation === "remove"));
    const back = { ...held.at(-1), operation: "popAll", timestamp: iso(at(20)) };
    expect(arrivalIn("claude", held, "m4f2a91", at(0))).toBe("queued");
    expect(arrivalIn("claude", [...held, back], "m4f2a91", at(0))).toBeNull();
    // Sent once more and then taken back: the first one stays.
    expect(arrivalIn("claude", [...CLAUDE.slice(0, STARTED), held.at(-1) as LogRow, back], "m4f2a91", at(0))).toBe("taken");
  });

  it("counts only the person's side: the sender's own log has the id too, in what its command said", () => {
    for (const [kind, log] of [["claude", CLAUDE], ["codex", CODEX], ["agy", AGY], ["agy", AGY_NEXT]] as const) {
      const sender = log.filter((row) => !JSON.stringify(row).includes("[Question m4f2a91"));
      if (log !== AGY_NEXT) expect(JSON.stringify(sender)).toContain("m4f2a91");
      expect(arrivalIn(kind, sender, "m4f2a91", at(0))).toBeNull();
      // Nor does the summary a compaction leaves behind.
      expect(arrivalIn(kind, log, "m4f2a91", at(100))).toBeNull();
    }
    // Nor what a CLI adds: news of a background command that a turn takes on its way, and the time.
    expect(arrivalIn("claude", [taken(1, "<task-notification>\n<summary>Told Codex about m4f2a91</summary>\n</task-notification>")], "m4f2a91", at(0))).toBeNull();
    expect(JSON.stringify(AGY)).toContain("The current local time is");
    expect(arrivalIn("agy", AGY, "The current local time is", at(0))).toBeNull();
  });

  it("goes by when it was sent, with some room, as Claude Code dates one message three ways", () => {
    const attached = CLAUDE.filter((row) => row.type === "attachment");
    const { timestamp } = CLAUDE.find((row) => row.operation === "enqueue") as { timestamp: string };
    expect(arrivalIn("claude", attached, "m4f2a91", Date.parse(timestamp))).toBe("taken");
    expect(arrivalIn("claude", attached, "m4f2a91", Date.parse(timestamp) + 5000)).toBeNull();
  });

  it("finds a person's words by their first line, cut anywhere, and also when they are only signs", () => {
    const typed = "Look at the footer: does it still say 2025, and who owns that file now?\nThen fix it.\nAnd the header.\nAnd the links.";
    const row = (content: string) => [{ type: "user", timestamp: iso(at(1)), message: { role: "user", content } }];
    expect(arrivalIn("claude", row(`<pasted_content id="1">\n${typed}\n</pasted_content id="1">`), typed.slice(0, 60), at(0))).toBe("taken");
    expect(arrivalIn("claude", row("??"), "??", at(0))).toBe("taken");
    expect(arrivalIn("claude", row("Go on."), "??", at(0))).toBeNull();
    expect(arrivalIn("claude", row("Go on."), "", at(0))).toBeNull();
  });

  it("knows a prompt in the other CLIs' logs", () => {
    const sent = "Read the notes";
    const logs: Array<[ReplyLog, LogRow]> = [
      ["kimi", { type: "turn.prompt", time: at(1), input: [{ type: "text", text: sent }] }],
      ["copilot", { type: "user.message", timestamp: iso(at(1)), data: { content: sent } }],
      ["opencode", { type: "user", time: at(1), text: sent }],
      ["grok", { type: "user", content: [{ type: "text", text: sent }] }],
    ];
    for (const [kind, row] of logs) {
      expect(arrivalIn(kind, [row], sent, at(0))).toBe("taken");
      expect(arrivalIn(kind, [{ ...row, type: "assistant" }], sent, at(0))).toBeNull();
      // Grok Build's messages have no time.
      expect(arrivalIn(kind, [row], sent, at(60))).toBe(kind === "grok" ? "taken" : null);
    }
  });

  it("needs few of a log's rows, for the turn and for the arrival", () => {
    const sessions = [["claude", CLAUDE], ["codex", CODEX], ["agy", AGY], ["agy", AGY_NEXT]] as const;
    // Claude Code stopped in its work on m1d8e22, which then begins a turn by itself.
    const stopped = [...CLAUDE.slice(0, STARTED), ...STOP.claude, ...CLAUDE.slice(STARTED + 1).filter((row) => row.subtype !== "turn_duration")];
    // An answer in two parts, which Claude Code writes one row each, and only the last says it is the end. That one can be empty.
    const part = (content: object[], stop: string | null) => ({ ...CLAUDE[STARTED], message: { ...(CLAUDE[STARTED].message as object), content, stop_reason: stop } });
    const runs = part([{ type: "text", text: "It runs." }], null);
    const parts = [...CLAUDE.slice(0, STARTED), runs, ...CLAUDE.slice(STARTED)];
    const empty = [...CLAUDE.slice(0, STARTED), runs, part([], "end_turn"), ...CLAUDE.slice(STARTED + 1)];
    // Codex killed in the middle of a turn, and its session picked up again.
    const killed = [...upTo(CODEX, DONE), ...LATER.codex];
    const kept = (kind: ReplyLog, log: LogRow[]) => log.filter((row, index) => marksTurn(kind, row, log[index + 1]));
    for (const [kind, log] of [...sessions, ["claude", stopped], ["claude", parts], ["claude", empty], ["codex", killed], ["codex", OLDEST]] as const) {
      // A watcher lets the rest of a long log go, and reads the same in what is left.
      for (const words of [OPENER, "m4f2a91", "m7b3c05", KIWI, "m1d8e22", "m9c1d20", "two and two"]) {
        expect(answerIn(kind, kept(kind, log), words)).toEqual(answerIn(kind, log, words));
        expect(arrivalIn(kind, log.filter((row) => showsArrival(kind, row)), words, at(0))).toBe(arrivalIn(kind, log, words, at(0)));
      }
    }
    expect(answerIn("claude", stopped, "m1d8e22")).toEqual(got(null));
    expect(answerIn("claude", parts, "m1d8e22")).toEqual(got("It runs.\n\nSTARTED"));
    expect(answerIn("claude", empty, "m1d8e22")).toEqual(got("It runs."));
    for (const [kind, log] of sessions) {
      expect(kept(kind, log).length).toBeLessThan(log.length * 0.6);
      expect(log.filter((row) => showsArrival(kind, row)).length).toBeLessThan(log.length * 0.4);
    }
  });
});

describe("arrived", () => {
  const cwd = "/home/me/demo";
  const DAY = 24 * 60 * 60 * 1000;
  let home: string;

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-arrived-"));
    // Nothing here may lead to the logs of the CLIs on this computer.
    for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "COPILOT_HOME", "KIMI_SHARE_DIR", "KIMI_CODE_HOME", "XDG_DATA_HOME"]) vi.stubEnv(name, "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  const write = (file: string, rows: unknown[]) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, jsonl(rows));
    return file;
  };
  const claudeLog = (name: string) => path.join(claudeProjectDir(home, cwd), `${name}.jsonl`);
  const agyLog = (id: string) => path.join(agyDir(home), "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  const message = "[Question m4f2a91 from Codex, sent through VibeForge]\nIs the login page done?";
  const queue = (ms: number, operation: string, more: object = {}) => ({ type: "queue-operation", operation, timestamp: iso(ms), content: message, ...more });
  const prompt = (ms: number, content: unknown) => ({ type: "user", timestamp: iso(ms), cwd, message: { role: "user", content } });

  it("follows a message through Claude Code's log, and leaves the sender's own beside it alone", async () => {
    const now = Date.now();
    const ask = () => arrived({ kind: "claude", home, cwd, since: now - 2000, find: "m4f2a91" });
    write(claudeLog("sender"), [prompt(now - 60_000, "Ask Codex about the login page"), prompt(now, [{ type: "tool_result", tool_use_id: "t1", content: "Sent as m4f2a91." }])]);
    const target = write(claudeLog("target"), [prompt(now - 50_000, "Build the login page")]);
    expect(await ask()).toBeNull();
    fs.appendFileSync(target, jsonl([queue(now, "enqueue")]));
    expect(await ask()).toBe("queued");
    fs.appendFileSync(target, jsonl([queue(now + 900, "remove", { reason: "absorbed_mid_turn" })]));
    expect(await ask()).toBe("taken");
  });

  it("reads a long log from its end, only as far back as the message", async () => {
    const now = Date.now();
    const output = (ms: number, size: number) => prompt(ms, [{ type: "tool_result", tool_use_id: "t1", content: "x".repeat(size) }]);
    const older = Array.from({ length: 40 }, (_, index) => output(now - 100_000 + index, 500_000));
    // One huge output since: the end of the log has no whole row in it.
    const log = write(claudeLog("long"), [...older, queue(now, "enqueue"), output(now + 100, 700_000)]);
    // Another session in the folder, which wrote nothing since.
    fs.utimesSync(write(claudeLog("quiet"), [prompt(now - 60_000, "Something else")]), (now - 60_000) / 1000, (now - 60_000) / 1000);
    let bytes = 0;
    const opened = new Set<string>();
    const open = fs.promises.open;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
      opened.add(String(args[0]));
      const handle = await open(...args);
      const readAt = handle.read.bind(handle) as (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }>;
      return Object.assign(handle, {
        read: (buffer: Buffer, offset: number, length: number, position: number) => {
          bytes += length;
          return readAt(buffer, offset, length, position);
        },
      });
    });
    expect(await arrived({ kind: "claude", home, cwd, since: now - 2000, find: "m4f2a91" })).toBe("queued");
    expect(bytes).toBeLessThan(fs.statSync(log).size / 3);
    bytes = 0;
    fs.appendFileSync(log, jsonl([queue(now + 200, "remove", { reason: "absorbed_mid_turn" }), output(now + 300, 1000)]));
    expect(await arrived({ kind: "claude", home, cwd, since: now - 2000, find: "m4f2a91" })).toBe("taken");
    expect(bytes).toBeLessThan(fs.statSync(log).size / 3);
    expect([...opened]).toEqual([log]);
  });

  it("finds a Codex session that was begun days ago, in this folder only", async () => {
    const now = Date.now();
    const day = codexDayDir(home, new Date(now - 4 * DAY));
    const meta = (folder: string) => ({ timestamp: iso(now - 4 * DAY), type: "session_meta", payload: { id: "s", cwd: folder } });
    const user = (ms: number, text: string) => ({ timestamp: iso(ms), type: "event_msg", payload: { type: "item_completed", turn_id: "t", item: { type: "UserMessage", content: [{ type: "text", text }] } } });
    write(path.join(day, "rollout-other.jsonl"), [meta("/home/me/other"), user(now, message)]);
    const own = write(path.join(day, "rollout-own.jsonl"), [meta(cwd), user(now - 4 * DAY, "Build the login page")]);
    expect(await arrived({ kind: "codex", home, cwd, since: now - 2000, find: "m4f2a91" })).toBeNull();
    fs.appendFileSync(own, jsonl([user(now, message)]));
    expect(await arrived({ kind: "codex", home, cwd, since: now - 2000, find: "m4f2a91" })).toBe("taken");
  });

  it("finds an Antigravity message in any conversation, except one that is known to be another folder's", async () => {
    const now = Date.now();
    const row = { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: iso(now), content: `<USER_REQUEST>\n${message}\n</USER_REQUEST>` };
    const ask = () => arrived({ kind: "agy", home, cwd, since: now - 2000, find: "m4f2a91" });
    expect(await ask()).toBeNull();
    write(agyLog("c-1"), [row]);
    expect(await ask()).toBe("taken");
    const known = path.join(agyDir(home), "cache", "last_conversations.json");
    fs.mkdirSync(path.dirname(known), { recursive: true });
    fs.writeFileSync(known, JSON.stringify({ [cwd]: "c-2", "/home/me/other": "c-1" }, null, 2));
    expect(await ask()).toBeNull();
  });

  it("looks in the prompts of the others' logs", async () => {
    const now = Date.now();
    const session = path.join(grokSessionsDir(home, cwd), "s1");
    write(path.join(session, "events.jsonl"), [{ type: "turn_started", ts: iso(now) }]);
    write(path.join(session, "chat_history.jsonl"), [{ type: "user", content: message }]);
    expect(await arrived({ kind: "grok", home, cwd, since: now - 2000, find: "m4f2a91" })).toBe("taken");
    expect(await arrived({ kind: "opencode", home, cwd, since: now - 2000, find: "m4f2a91" })).toBeNull();
  });
});
