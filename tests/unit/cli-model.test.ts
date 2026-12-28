import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { arrived, watchReply } from "../../electron/replies.js";
import { PtySupervisor } from "../../electron/supervisor.js";
import { arrivalIn } from "../../src/core/arrivals.js";
import { agyDir, answerTo, claudeProjectDir, codexDayDir, lastReplyIn, turnFor, type LogRow } from "../../src/core/replies.js";
import { answerPrompt, openMenu } from "../../src/core/service/prompt-answer.js";
import { backgroundWork, boxHolds, isCompacting, MID_TURN, readInputBox, timesShown } from "../../src/shared/input-box.js";
import type { TerminalLook } from "../../src/shared/terminal-look.js";
import { askedIn, createCli, fakeClis, promptIn, sessionLog, type Cli, type CliKind, type CliOptions, type StartOptions } from "./fixtures/fake-clis.js";
import { tempDir } from "./fixtures/service-harness.js";

// The stand-in for a CLI that takes typing in the middle of a turn (e2e/standins/cli-model.cjs)
// against the real ones: Claude Code 2.1.354, Codex 0.178.0 and Antigravity CLI 1.5.32, as they
// were on 2026-12-22 in a terminal of 120 by 40. Then its two fronts: in a real terminal
// (e2e/standins/live.cjs) and behind a service test (fixtures/fake-clis.ts).

const KINDS: CliKind[] = ["claude", "codex", "agy"];
const RULE = "─".repeat(120);
const ALT_M = "\x1bm";

/** Messages as VibeForge types them. */
const MESSAGE = "[Message from Tester, sent through VibeForge]\nThe code word is PINEAPPLE. Keep going with what you are doing.\n\n(To answer, run: echo ack-pineapple)";
const LONG = [
  "[Message from Tester, sent through VibeForge]",
  "The second code word is MANGO. Keep going with what you are doing. The lines below only make this message long.",
  ...Array.from({ length: 36 }, (_, i) => `Filler line ${i + 1} of 36, nothing to do here.`),
  "",
  "(To answer, run: echo ack-mango)",
].join("\n");
const QUESTION = '[Question m4f2a91 from Codex, sent through VibeForge]\nWhich port does the server use?\n\n(Codex is waiting for your answer. Send it now with: vibeforge tell codex --re m4f2a91 "your answer". Then carry on with what you were doing.)';

let at = 0;
beforeEach(() => {
  // In the morning, wherever the test runs: the CLIs write the time as their terminal has it.
  at = new Date(2026, 11, 22, 10, 18).getTime();
});
const wait = (ms: number) => {
  at += ms;
};

const cliOf = (look: CliKind, options: Partial<CliOptions> = {}) => createCli({ look, now: () => at, ...options });
/** One whose first command runs. */
function working(look: CliKind, options: Partial<CliOptions> = {}): Cli {
  const cli = cliOf(look, options);
  cli.key("Do the work\r");
  return cli;
}
const paste = (cli: Cli, text: string) => cli.key(`\x1b[200~${text}\x1b[201~`);
function send(cli: Cli, text: string, key = "\r"): void {
  paste(cli, text);
  cli.key(key);
}
const how = (cli: Cli) => cli.received.map((message) => message.how);

/** The last rows on the screen with something in them, and where the cursor is among them. Faint words stand between « and », and a spinner always shows the same frame. */
function bottom(cli: Cli, count: number): { rows: string[]; cursor: number[] } {
  const { rows, solid, cursor } = cli.screen();
  const from = rows.findLastIndex((row) => row.trim()) + 1 - count;
  const marked = (row: string, i: number) =>
    [...row].map((letter, col) => (letter !== " " && (solid[from + i][col] ?? " ") === " " ? `«${letter}»` : letter)).join("").replace(/»( *)«/g, "$1");
  return {
    rows: rows.slice(from, from + count).map((row, i) => marked(row, i).replace(/^[·✢*✶✻✽](?= [\w ]+…)/, "✢").replace(/^[⣾⢿⡿⣟⣯⣷⣽⣻]/, "⣾")),
    cursor: [cursor.row - from, cursor.col],
  };
}

/** What the app's own reader makes of a screen (src/shared/input-box.ts): the box, and more where there is more. */
interface Reading {
  /** "empty", "draft: ..." with its words, "shell", "menu", or "none" where there is no box. */
  box: string;
  compacting?: boolean;
  background?: number;
  /** Words of a message that stands outside the box. */
  held?: string;
}

/** The screen as the terminal host hands it over, from a CLI that says nothing about itself. */
const lookAt = (cli: Cli): TerminalLook => ({ ...cli.screen(), ready: true, status: null });

function read(look: CliKind, cli: Cli, held = "from Tester"): Reading {
  const screen = lookAt(cli);
  const box = readInputBox(look, screen);
  return {
    box: box.state === "draft" ? `draft: ${box.text}` : box.state === "other" ? box.why : box.state,
    ...(isCompacting(look, screen) && { compacting: true }),
    ...(backgroundWork(look, screen) && { background: backgroundWork(look, screen) }),
    ...(timesShown(look, screen, held) && { held }),
  };
}

/** A moment, how to get there, the last rows it shows, the cursor's place in them (null where nobody noted it), and how it reads. */
type Moment = [what: string, to: (cli: Cli) => void, rows: string[], cursor: number[] | null, reads: Reading];

const CLAUDE: Moment[] = [
  [
    "at its prompt",
    () => undefined,
    [RULE, '❯\u00a0T«ry "fix the failing test"»', RULE, "  ⏸ manual mode on · ? for shortcuts · ← 1 agent                                                       ○ low · /effort"],
    [1, 2],
    { box: "empty" },
  ],
  [
    "with a message it holds",
    (cli) => {
      cli.key("Do the work\r");
      wait(4000);
      send(cli, MESSAGE);
    },
    [
      "● Bash(./work.sh 1)",
      "  ⎿ \u00a0Running… (4s)",
      "     (ctrl+b to run in background)",
      "",
      "❯ [Message from Tester, sent through VibeForge]",
      "  The code word is PINEAPPLE. Keep going with what you are doing.",
      "",
      "  (To answer, run: echo ack-pineapple)",
      "  ⎿  Queued · ctrl+x ctrl+s to send now",
      "",
      "✢ Drizzling… (4s · ↓ 169 tokens)",
      "",
      RULE,
      "❯\u00a0P«ress up to edit queued messages»",
      RULE,
      "  ⏸ manual mode on · esc to interrupt · ← 1 agent                                                      ○ low · /effort",
    ],
    [13, 2],
    { box: "empty", held: "from Tester" },
  ],
  [
    "with a long message, one behind it and a draft",
    (cli) => {
      cli.key("Do the work\r");
      wait(28_000);
      send(cli, LONG);
      send(cli, "[Message from Tester, sent through VibeForge] The third code word is KIWI. Keep going with what you are doing. (To answer, run: echo ack-kiwi)");
      cli.draft("zzz ");
    },
    [
      "❯ [Message from Tester, sent through VibeForge]",
      "  The second code word is MANGO. Keep going with what you are doing. The lines below only make this message long.",
      "  Filler line 1 of 36, nothing to do here.",
      "  Filler line 2 of 36, nothing to do here.",
      "  Filler line 3 of 36, nothing to do here.",
      "  Filler line 4 of 36, nothing to do here.",
      "  Filler line 5 of 36, nothing to do here.",
      "  Filler line 6 of 36, nothing to do here.",
      "  … +32 lines",
      "",
      "❯ [Message from Tester, sent through VibeForge] The third code word is KIWI. Keep going with what you are doing. (To",
      "  answer, run: echo ack-kiwi)",
      "  ⎿  Queued · ctrl+x ctrl+s to send now",
      "",
      "✢ Drizzling… (28s · ↓ 169 tokens)",
      "",
      RULE,
      "❯\u00a0zzz",
      RULE,
      "  ⏸ manual mode on",
    ],
    [17, 6],
    { box: "draft: zzz", held: "from Tester" },
  ],
  [
    "done, with a command still running in the background",
    (cli) => {
      cli.key("Do the work\r");
      cli.background(1);
      wait(60_000);
      for (let i = 0; i < 3; i++) cli.step();
    },
    ["✻ Worked for 60s · done 10:19 AM · 1 shell still running", "", RULE, "❯\u00a0", RULE, "  ⏸ manual mode on · 1 shell · ← 1 agent · ↓ to manage"],
    [3, 2],
    { box: "empty", background: 1 },
  ],
  [
    "compacting, with a paste it folds",
    (cli) => {
      wait(20_000);
      cli.key("/compact\r");
      wait(1000);
      paste(cli, "one\ntwo\nthree\nfour\nfive\nsix");
    },
    ["❯ /compact", "", "✢ Compacting conversation… (1s · ↓ 120 tokens)", "", RULE, "❯\u00a0[Pasted text #1 +5 lines]", RULE, "  paste again to expand                                                                                ○ low · /effort"],
    [5, 27],
    { box: "draft: [Pasted text #1 +5 lines]", compacting: true },
  ],
  [
    "compacting, with a message it holds",
    (cli) => {
      wait(20_000);
      cli.key("/compact\r");
      send(cli, "[Message from Tester, sent through VibeForge]\nThen say OK.");
    },
    [
      "❯ /compact",
      "",
      "❯ [Message from Tester, sent through VibeForge]",
      "  Then say OK.",
      "  ⎿  Queued · ctrl+x ctrl+s to send now",
      "",
      "✢ Compacting conversation… (0s)",
      "",
      RULE,
      "❯\u00a0P«ress up to edit queued messages»",
      RULE,
      "  ⏸ manual mode on · esc to interrupt · ← 1 agent",
    ],
    [9, 2],
    { box: "empty", compacting: true, held: "from Tester" },
  ],
  [
    "asking to run a command",
    (cli) => cli.show("approval"),
    [
      RULE,
      " Bash command",
      " Run touch notes.txt",
      "",
      "╌".repeat(120),
      " touch notes.txt",
      "╌".repeat(120),
      "",
      " Do you want to proceed?",
      " ❯ 1. Yes",
      "   2. Yes, and always allow access to",
      "      ~/demo from this project",
      "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
      "   4. No",
      "",
      " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
    ],
    [9, 1],
    { box: "none" },
  ],
  [
    "asking a question",
    (cli) => cli.show("question"),
    [RULE, "  Ask · Colour", "", "  Which colour do you like, red or blue?", "  ❯ 1. Red", "       Red", "    2. Blue", "       Blue", "    3. Type something else", "", "  ↑/↓ to navigate · enter to select · esc to cancel"],
    [4, 2],
    { box: "none" },
  ],
  [
    "in shell mode",
    (cli) => cli.key("!"),
    [RULE, '!\u00a0T«ry "fix the failing test"»', RULE, "  ! for shell mode                                                                                     ○ low · /effort"],
    [1, 2],
    { box: "shell" },
  ],
  [
    "with the name of a command",
    (cli) => cli.key("/compact"),
    [RULE, "❯\u00a0/compact", RULE, "  ❯ /compact                               Free up context by summarizing the conversation so far"],
    [1, 10],
    { box: "menu" },
  ],
  [
    "showing its transcript",
    (cli) => cli.show("transcript"),
    [`«${RULE}»`, "  Showing detailed transcript · ctrl+o to toggle · ctrl+e to show all                                           verbose"],
    null,
    { box: "none" },
  ],
];

const CODEX_STATUS = "  GPT-6-Luna low · ~/demo";
const CODEX_TURN = [RULE, "› «Ask Codex to do anything»", RULE, `${CODEX_STATUS} · Do the work`, "  ← for agents · ? for shortcuts"];
const CODEX: Moment[] = [
  ["at its prompt", () => undefined, ["  Local  ^x b «cycle»", "", RULE, "› «Ask Codex to do anything»", RULE, CODEX_STATUS, "  ← for agents · ? for shortcuts"], [3, 2], { box: "empty" }],
  ["with a draft", (cli) => cli.draft("hel"), ["  Local  ^x b «cycle»", "", RULE, "› hel", RULE, CODEX_STATUS], [3, 5], { box: "draft: hel" }],
  ["with a paste it folds", (cli) => paste(cli, "x".repeat(2494)), [RULE, "› [Pasted Content 2494 chars]", RULE, CODEX_STATUS], [1, 29], { box: "draft: [Pasted Content 2494 chars]" }],
  [
    "working",
    (cli) => {
      cli.key("Do the work\r");
      wait(3000);
    },
    ["• «Working (3s •» esc «to interrupt) · 1 background terminal running · /ps to view · /stop to close»", "", ...CODEX_TURN],
    [3, 2],
    { box: "empty" },
  ],
  [
    "working, with a draft",
    (cli) => {
      cli.key("Do the work\r");
      cli.draft("dra");
    },
    [RULE, "› dra", RULE, `${CODEX_STATUS} · Do the work`, "  tab to queue message"],
    [1, 5],
    { box: "draft: dra" },
  ],
  [
    "working, just sent a message",
    (cli) => {
      cli.key("Do the work\r");
      send(cli, MESSAGE);
      wait(50);
    },
    [
      "«•» Messages to be submitted after next tool call «(press» esc «to interrupt and send immediately)»",
      "  «↳ [Message from Tester, sent through VibeForge]»",
      "    «The code word is PINEAPPLE. Keep going with what you are doing.»",
      "",
      "    «…»",
      "",
      ...CODEX_TURN,
    ],
    [7, 2],
    { box: "empty", held: "from Tester" },
  ],
  [
    "working, with a message for the next turn",
    (cli) => {
      cli.key("Do the work\r");
      send(
        cli,
        "Start `sleep 45` as a background command: one exec tool call with yield_time_ms 1000, so that it is still running when the call returns. Do not wait for it, do not poll it. Then finish your turn at once with the single word STARTED.",
        "\t",
      );
    },
    [
      "«•» Queued follow-up inputs",
      "  «↳ Start `sleep 45` as a background command: one exec tool call with yield_time_ms 1000, so that it is still running»",
      "    «when the call returns. Do not wait for it, do not poll it. Then finish your turn at once with the single word»",
      "    «STARTED.»",
      "    shift+← «edit last queued message»",
      "",
      ...CODEX_TURN,
    ],
    [7, 2],
    { box: "empty", held: "Start `sleep 45`" },
  ],
  [
    "done, with a command still running in the background",
    (cli) => {
      cli.key("Do the work\r");
      cli.background(1);
      for (let i = 0; i < 3; i++) cli.step();
    },
    ["  «1 background terminal running · /ps to view · /stop to close»", "", ...CODEX_TURN],
    [3, 2],
    { box: "empty", background: 1 },
  ],
  [
    "compacting, with a draft",
    (cli) => {
      cli.key("/compact\r");
      cli.draft("abc");
    },
    ["• «Compacting context (0s •» esc «to interrupt)»", "  «└ Making room to continue.»", "", RULE, "› abc", RULE, CODEX_STATUS, "  tab to queue message"],
    [4, 5],
    { box: "draft: abc", compacting: true },
  ],
  [
    "asking to run a command",
    (cli) => cli.show("approval"),
    [
      "  Would you like to run the following command?",
      "",
      "  Environment: local",
      "",
      "  Reason: May I run touch notes.txt in the current folder?",
      "",
      "  $ touch notes.txt",
      "",
      "",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for commands that start with `touch notes.txt` (p)",
      "  3. No, and tell Codex what to do differently (esc)",
      "",
      "  «Press» enter «to confirm or» esc «to cancel»",
    ],
    [13, 120],
    { box: "none" },
  ],
  [
    "in shell mode",
    (cli) => cli.key("!echo hi"),
    [RULE, "! echo hi", RULE, CODEX_STATUS, "                                                                                                             Shell mode"],
    [1, 9],
    { box: "shell" },
  ],
  [
    "with the name of a command",
    (cli) => cli.key("/comp"),
    ["› /compact  summarize conversation to prevent hitting the context limit", RULE, "› /comp", RULE, CODEX_STATUS],
    [2, 7],
    { box: "menu" },
  ],
];

const AGY_RIGHT = "«Gemini Helium · low»";
const AGY_TASK = `${AGY_RIGHT} · 1 task(s) · /tasks`;
const AGY: Moment[] = [
  ["at its prompt", () => undefined, [RULE, ">", RULE, `? for shortcuts                                                                                      ${AGY_RIGHT}`], null, { box: "empty" }],
  [
    "with a draft and a paste",
    (cli) => {
      cli.draft("half a thought");
      paste(cli, MESSAGE);
    },
    [
      RULE,
      "> half a thought[Message from Tester, sent through VibeForge]",
      "  The code word is PINEAPPLE. Keep going with what you are doing.",
      "",
      "  (To answer, run: echo ack-pineapple)",
      RULE,
      `                                                                                                     ${AGY_RIGHT}`,
    ],
    null,
    { box: `draft: half a thought${MESSAGE}` },
  ],
  ["with a paste it folds", (cli) => paste(cli, LONG), [RULE, "> [Pasted text #1 +40 lines]", RULE, `                                                                                                     ${AGY_RIGHT}`], null, { box: "draft: [Pasted text #1 +40 lines]" }],
  [
    "working, with a command in the background",
    (cli) => {
      cli.key("Do the work\r");
      cli.background(1);
    },
    ["⣾  Running command...", RULE, ">", RULE, "  ● [10:18:00] ./watch.sh 1 running", RULE, `esc to cancel                                                                   ${AGY_TASK}`],
    null,
    { box: "empty", background: 1 },
  ],
  [
    "working, with a message for the next turn",
    (cli) => {
      cli.key("Do the work\r");
      cli.background(1);
      wait(1000);
      send(cli, MESSAGE);
    },
    [
      "⣾  Running command... 1s",
      "▸ [Message from Tester, sent through VibeForge]... (alt+m to send immediately)",
      RULE,
      ">",
      RULE,
      "  ● [10:18:00] ./watch.sh 1 running",
      RULE,
      `  Press up to edit queued messages                                              ${AGY_TASK}`,
    ],
    null,
    { box: "empty", background: 1, held: "from Tester" },
  ],
  [
    "working, handed that message and another",
    (cli) => {
      cli.key("Do the work\r");
      send(cli, MESSAGE);
      send(cli, MESSAGE, ALT_M);
    },
    [
      "⣾  Running command...",
      "▸ [Message from Tester, sent through VibeForge]...",
      "▸ [Message from Tester, sent through VibeForge]...",
      "  ⎿  Sending to agent...",
      RULE,
      ">",
      RULE,
      `  Press up to edit queued messages                                                                   ${AGY_RIGHT}`,
    ],
    null,
    { box: "empty", held: "from Tester" },
  ],
  [
    "stopped with Esc, a message back in the box",
    (cli) => {
      // Long enough to fill the screen, as it was then.
      send(cli, LONG);
      send(cli, "[Message from Tester, sent through VibeForge]\nThe code word is LIME. Reply with LIME.", ALT_M);
      cli.key("\x1b");
    },
    [
      "  ⎿  Interrupted · What should Antigravity CLI do instead?",
      RULE,
      "> [Message from Tester, sent through VibeForge]",
      "  The code word is LIME. Reply with LIME.",
      RULE,
      `                                                                                                     ${AGY_RIGHT}`,
    ],
    null,
    { box: "draft: [Message from Tester, sent through VibeForge]\nThe code word is LIME. Reply with LIME." },
  ],
  [
    "compacting, with a draft",
    (cli) => {
      send(cli, LONG);
      for (let i = 0; i < 3; i++) cli.step();
      cli.key("/compact\r");
      cli.draft("xyz");
    },
    ["─".repeat(60), "> /compact", "⣾  Compacting conversation… (0s · esc to cancel)", RULE, "> xyz", RULE, `esc to cancel                                                                                        ${AGY_RIGHT}`],
    null,
    { box: "draft: xyz", compacting: true },
  ],
  [
    "asking to run a command",
    (cli) => cli.show("approval"),
    [
      "Command",
      RULE,
      "",
      "Requesting permission for:",
      "   touch notes.txt",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'touch'",
      "  3. Yes, and always allow for commands that start with 'touch' (Persist to settings.json)",
      "  4. No, cancel",
      "",
      "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
      `esc to cancel                                                                                        ${AGY_RIGHT}`,
    ],
    null,
    { box: "none" },
  ],
  [
    "asking whether to trust the folder",
    (cli) => cli.show("trust"),
    [
      "Accessing workspace:",
      "",
      "/home/me/demo",
      "",
      "Do you trust the contents of this project?",
      "",
      "Antigravity CLI requires permission to read, edit, and execute files here.",
      "",
      "> Yes, I trust this folder",
      "  No, exit",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      `                                                                                                     ${AGY_RIGHT}`,
    ],
    null,
    { box: "none" },
  ],
  [
    "in shell mode",
    (cli) => cli.key("!echo hi"),
    [RULE, "! echo hi", RULE, ` activated bash mode · esc to cancel                                                                 ${AGY_RIGHT}`],
    null,
    { box: "shell" },
  ],
  [
    "with the start of a command",
    (cli) => cli.key("/a"),
    [
      RULE,
      "> /a",
      RULE,
      "> /add-dir                              Add a directory to the workspace",
      "  /agents                               List available custom agents",
      "  /artifact                             View and review artifacts",
      "",
      "  ↑/↓ Navigate · enter Select · tab Complete",
      `esc to cancel                                                                                        ${AGY_RIGHT}`,
    ],
    null,
    { box: "menu" },
  ],
];

const MOMENTS: Record<CliKind, Moment[]> = { claude: CLAUDE, codex: CODEX, agy: AGY };

/** Goes to a moment, and compares what shows then and how it reads. */
function meets(look: CliKind, cli: Cli, [, to, rows, cursor, reads]: Moment): void {
  to(cli);
  const shown = bottom(cli, rows.length);
  expect(shown.rows).toEqual(rows);
  if (cursor) expect(shown.cursor).toEqual(cursor);
  expect(read(look, cli, reads.held)).toEqual(reads);
}

describe.each(KINDS)("what %s shows", (look) => {
  it.each(MOMENTS[look])("%s", (...moment) => {
    const cli = cliOf(look);
    meets(look, cli, moment);
    // Whatever it shows fits the terminal, also a narrow and low one.
    for (const [cols, height] of [[120, 40], [48, 14]]) {
      cli.resize(cols, height);
      const screen = cli.screen();
      expect([screen.rows.length, screen.solid.length]).toEqual([height, height]);
      expect(Math.max(...screen.rows.map((row) => row.length))).toBeLessThanOrEqual(cols);
    }
  });
});

it.each(KINDS)("nothing but its clock moves on in %s while a command runs", (look) => {
  const cli = working(look);
  const rows = () => cli.screen().rows.map((row) => row.replace(/\d+s\b/g, "Ns"));
  wait(60_000);
  const before = rows();
  // Every spinner has the same frame again after two minutes.
  wait(120_000);
  expect(rows()).toEqual(before);
  cli.step();
  expect(rows()).not.toEqual(before);
});

describe("what codex shows in a terminal that told it its colours, as VibeForge's window does", () => {
  // An empty tinted row stands for each rule, and the words beside the spinner aren't faint.
  const tinted = (row: string) => (row === RULE ? "" : row.replace(/^• «(Working|Compacting context) /, "• $1 «"));
  it.each(CODEX)("%s", (what, to, rows, cursor, reads) => meets("codex", cliOf("codex", { colours: true }), [what, to, rows.map(tinted), cursor, reads]));
});

describe.each(KINDS)("a message pasted into %s", (look) => {
  const oneLongLine = `[Message m4f2a91 from Codex, sent through VibeForge]\n${"The code word is PINEAPPLE. ".repeat(60)}`;
  it.each([["short", QUESTION], ["of many lines", LONG], ["of one long line", oneLongLine]])("is known in the box, %s", (_, text) => {
    for (const [cols, rows] of [[120, 40], [60, 24], [48, 14]]) {
      for (const colours of look === "codex" ? [false, true] : [false]) {
        const cli = working(look, { cols, rows, colours });
        const holds = () => boxHolds(look, readInputBox(look, lookAt(cli)), text);
        paste(cli, text);
        expect([cols, colours, holds()]).toEqual([cols, colours, true]);
        // Somebody typed on: it isn't VibeForge's to send any more.
        cli.draft(" and");
        expect([cols, colours, holds()]).toEqual([cols, colours, false]);
      }
    }
  });
});

describe("a message too tall for a terminal of 60 by 14", () => {
  const rule = "─".repeat(60);
  const shows = (look: CliKind, words: number, end: string, rows: string[]) => {
    const cli = cliOf(look, { cols: 60, rows: 14 });
    const text = `[Message m9a7b3c from Tester, sent through VibeForge]\n${Array.from({ length: words }, (_, i) => `word${i + 1}`).join(" ")}${end}`;
    paste(cli, text);
    expect(bottom(cli, rows.length).rows).toEqual(rows);
    expect(boxHolds(look, readInputBox(look, lookAt(cli)), text)).toBe(true);
  };

  it("shows its end in Codex, with an arrow where it is cut", () => {
    shows("codex", 110, '\n\n(To answer, run: vibeforge tell Tester "...")', [
      rule,
      "› word74 word75 word76 word77 word78 word79 word80 word81  «↑»",
      "  word82 word83 word84 word85 word86 word87 word88 word89",
      "  word90 word91 word92 word93 word94 word95 word96 word97",
      "  word98 word99 word100 word101 word102 word103 word104",
      "  word105 word106 word107 word108 word109 word110",
      "",
      '  (To answer, run: vibeforge tell Tester "...")',
      rule,
    ]);
  });

  it("shows its end in Antigravity, and how much is above", () => {
    shows("agy", 95, "", [
      rule,
      "> ↑ 6 more lines",
      "  word42 word43 word44 word45 word46 word47 word48 word49",
      "  word50 word51 word52 word53 word54 word55 word56 word57",
      "  word58 word59 word60 word61 word62 word63 word64 word65",
      "  word66 word67 word68 word69 word70 word71 word72 word73",
      "  word74 word75 word76 word77 word78 word79 word80 word81",
      "  word82 word83 word84 word85 word86 word87 word88 word89",
      "  word90 word91 word92 word93 word94 word95",
      rule,
      `                                         ${AGY_RIGHT}`,
    ]);
  });
});

describe("a message sent in the middle of a turn", () => {
  it("waits in Claude Code until the running command ends", () => {
    const cli = working("claude");
    send(cli, QUESTION);
    expect(cli.state).toMatchObject({ turns: 1, step: 1, held: [QUESTION] });
    expect(how(cli)).toEqual(["idle"]);
    cli.step();
    expect(how(cli)).toEqual(["idle", "mid-turn"]);
    expect(cli.state).toMatchObject({ turns: 1, step: 2, held: [] });
  });

  it("goes into Codex at once, or into its next turn with Tab", () => {
    const cli = working("codex");
    send(cli, QUESTION);
    expect(cli.state).toMatchObject({ turns: 1, step: 1, held: [] });
    send(cli, MESSAGE, "\t");
    for (let i = 0; i < 2; i++) cli.step();
    expect(how(cli)).toEqual(["idle", "mid-turn"]);
    cli.step();
    expect(cli.received.map((message) => [message.text, message.how])).toEqual([["Do the work", "idle"], [QUESTION, "mid-turn"], [MESSAGE, "after-turn"]]);
    expect(cli.state).toMatchObject({ working: true, turns: 2 });
  });

  it("waits in Antigravity for the end of the turn, or with Alt+M for the next step", () => {
    const cli = working("agy");
    send(cli, MESSAGE);
    cli.step();
    expect(how(cli)).toEqual(["idle"]);
    // What was waiting goes along with the one that is handed over.
    send(cli, QUESTION, ALT_M);
    expect(how(cli)).toEqual(["idle"]);
    cli.step();
    expect(cli.received.slice(1)).toMatchObject([{ text: MESSAGE, how: "mid-turn" }, { text: QUESTION, how: "mid-turn" }]);
    const later = working("agy");
    send(later, MESSAGE);
    for (let i = 0; i < 3; i++) later.step();
    expect(how(later)).toEqual(["idle", "after-turn"]);
    expect(later.state.turns).toBe(2);
  });

  it("goes the other way round in an Antigravity set to send at once", () => {
    const cli = working("agy", { sendNow: true });
    send(cli, QUESTION);
    cli.step();
    send(cli, MESSAGE, ALT_M);
    cli.step();
    expect(how(cli)).toEqual(["idle", "mid-turn"]);
    cli.step();
    expect(how(cli)).toEqual(["idle", "mid-turn", "after-turn"]);
  });

  it.each(["claude", "agy"] as const)("starts a turn of its own when %s was already writing its answer", (look) => {
    const cli = working(look, { steps: 1 });
    send(cli, QUESTION, look === "agy" ? ALT_M : "\r");
    cli.step();
    expect(how(cli)).toEqual(["idle", "after-turn"]);
    expect(cli.state).toMatchObject({ working: true, turns: 2, held: [] });
  });

  it.each(KINDS)("takes along what a person had half written in %s", (look) => {
    const cli = working(look, { steps: 2 });
    cli.draft("half a thought ");
    send(cli, QUESTION, look === "agy" ? ALT_M : "\r");
    cli.step();
    expect(cli.received.slice(1)).toMatchObject([{ text: `half a thought ${QUESTION}`, how: "mid-turn" }]);
  });

  it.each(KINDS)("runs what the test wants %s to answer with, as its next steps", (look) => {
    const cli = working(look, { reply: (text) => (askedIn(text).id ? { run: ["./answer.sh", "./tidy.sh"], say: "It is 4000." } : undefined) });
    send(cli, QUESTION, look === "agy" ? ALT_M : "\r");
    const commands: Array<string | null> = [];
    while (cli.state.working) {
      commands.push(cli.state.command);
      cli.step();
    }
    expect(commands).toEqual(["./work.sh 1", "./answer.sh", "./tidy.sh", "./work.sh 2", null]);
    expect(cli.screen().rows.join("\n")).toContain("It is 4000.");
  });
});

describe("what else happens to typing", () => {
  it.each(KINDS)("reaches %s the same in any pieces", (look) => {
    const bytes = `ab\x7f!\x1b[200~${QUESTION}\x1b[201~\x1b[A${look === "agy" ? ALT_M : "\r"}!ls\x7f\x7f\x7f\x7f`;
    const whole = working(look);
    whole.key(bytes);
    expect([...whole.state.held, ...whole.received.slice(1).map((message) => message.text)]).toEqual([`a!${QUESTION}`]);
    // From the second on: a lone first ESC would be the Esc key.
    for (let cut = 2; cut < bytes.length; cut++) {
      const cli = working(look);
      cli.key(bytes.slice(0, cut));
      cli.key(bytes.slice(cut));
      expect({ received: cli.received, state: cli.state, screen: cli.screen() }).toEqual({ received: whole.received, state: whole.state, screen: whole.screen() });
    }
  });

  it.each(KINDS)("is noted when it hits an approval in %s, where Enter says yes", (look) => {
    const cli = working(look);
    cli.draft("half");
    cli.show("approval");
    expect(() => cli.step()).toThrow(/stands still/);
    send(cli, QUESTION);
    expect(cli.received.slice(1)).toEqual([{ text: QUESTION, how: "approval", at }, { text: expect.stringMatching(/^Yes/), how: "approval", at }]);
    expect(cli.state).toMatchObject({ prompt: null, working: true });
    // The box is back with what was in it.
    expect(cli.screen().rows.join("\n")).toMatch(/^[❯›>][ \u00a0]half$/m);
  });

  it.each(KINDS)("moves the highlight of an approval in %s with the arrows, and a No ends the turn", (look) => {
    const cli = working(look);
    cli.show("approval");
    const marked = () => cli.screen().rows.filter((row) => /^ ?[❯›>] \d\. /.test(row)).map((row) => row.replace(/^\W+(\d).*$/, "$1"));
    const last = { claude: 4, codex: 3, agy: 4 }[look];
    expect(marked()).toEqual(["1"]);
    cli.key("\x1b[A");
    expect(marked()).toEqual(["1"]);
    cli.key("\x1b[B\x1b[B\x1b[A");
    expect(marked()).toEqual(["2"]);
    cli.key("\x1b[B".repeat(9));
    expect(marked()).toEqual([String(last)]);
    expect(cli.received).toHaveLength(1);
    cli.key("\r");
    expect(cli.received.at(-1)).toMatchObject({ text: expect.stringMatching(/^No/), how: "approval" });
    expect(cli.state).toMatchObject({ prompt: null, working: false });
    // The next one starts at its first answer again.
    cli.show("approval");
    expect(marked()).toEqual(["1"]);
  });

  it.each(KINDS)("opens a list of files in %s when it ends in a name with @, and Enter picks from that", (look) => {
    const cli = cliOf(look);
    paste(cli, "The port is set in @src/app.ts");
    expect(read(look, cli)).toEqual({ box: "menu" });
    cli.key("\r");
    expect(cli.received).toEqual([]);
    expect(read(look, cli)).toEqual({ box: "draft: The port is set in @demo.txt" });
    cli.key("\r");
    expect(cli.received).toHaveLength(1);
  });

  it("is noted when it hits a question, shell mode, a command or the transcript", () => {
    const cli = working("claude");
    cli.show("question");
    send(cli, QUESTION);
    cli.show("transcript");
    paste(cli, MESSAGE);
    cli.show(null);
    cli.interrupt();
    cli.key("!");
    send(cli, MESSAGE);
    cli.key("/btw\r");
    expect(cli.received.slice(1).map(({ text, how: where }) => [text, where])).toEqual([[QUESTION, "question"], ["Red", "question"], [MESSAGE, "lost"], [MESSAGE, "shell"], ["/btw", "lost"]]);
    expect(() => cliOf("codex").show("question")).toThrow("Nobody has seen the question screen of codex.");
  });

  it.each(KINDS)("waits in %s while it compacts, and then starts a turn", (look) => {
    const cli = cliOf(look);
    cli.key("/compact\r");
    expect(cli.state).toMatchObject({ working: true, compacting: true, turns: 0 });
    send(cli, QUESTION);
    expect(cli.state.held).toEqual([QUESTION]);
    cli.compact(false);
    expect(how(cli)).toEqual(["compacting"]);
    expect(cli.state).toMatchObject({ working: true, compacting: false, turns: 1, held: [] });
  });

  it("is sent on by Claude Code after Esc, and goes back into Antigravity's box", () => {
    const [claude, agy] = (["claude", "agy"] as const).map((look) => {
      const cli = working(look);
      send(cli, QUESTION);
      cli.key("\x1b");
      return cli;
    });
    expect(how(claude)).toEqual(["idle", "after-turn"]);
    expect(how(agy)).toEqual(["idle"]);
    agy.key("\r");
    expect(agy.received.at(-1)).toMatchObject({ text: QUESTION, how: "idle" });
  });
});

describe("work left in the background", () => {
  it("wakes Claude Code and Antigravity when it is done, and not Codex", () => {
    for (const look of KINDS) {
      const cli = working(look, { steps: 1 });
      cli.background(2);
      cli.step();
      expect(cli.state).toMatchObject({ working: false, turns: 1 });
      cli.background(0);
      expect(cli.state).toMatchObject(look === "codex" ? { working: false, turns: 1 } : { working: true, turns: 2 });
      expect(how(cli)).toEqual(["idle"]);
    }
  });

  it("shows in what Claude Code and Antigravity say about themselves, and not in Codex", () => {
    const said = (look: CliKind) => {
      const pairs: string[] = [];
      const cli = working(look, { steps: 2, onStatus: (report) => pairs.push(report.replace(/msg=([^:]+)/, (_, words: string) => `msg="${Buffer.from(words, "base64")}"`)) });
      cli.show("approval");
      cli.key("\r");
      cli.background(1);
      for (let i = 0; i < 2; i++) cli.step();
      cli.background(0);
      if (cli.state.working) cli.step();
      cli.key("x");
      return pairs;
    };
    expect(said("claude")).toEqual([
      "state=idle:app=claude-code",
      "state=working:app=claude-code",
      'state=blocked:app=claude-code:kind=permission:msg="approve Bash: ./work.sh 1"',
      "state=working:app=claude-code",
      'state=working:app=claude-code:msg="1 shell still running"',
      "state=working:app=claude-code",
      "state=done:app=claude-code",
      "state=idle:app=claude-code",
    ]);
    expect(said("codex")).toEqual(["idle", "working", "blocked", "working", "done", "idle"].map((state) => `state=${state}:app=codex${state === "blocked" ? ":kind=permission" : ""}`));
    // Nothing tells the end of its turn from a turn that goes on.
    expect(said("agy")).toEqual([
      "state=idle:app=antigravity",
      "state=working:app=antigravity",
      'state=blocked:kind=permission:app=antigravity:msg="Approve Bash: ./work.sh 1"',
      "state=working:app=antigravity",
      'state=done:app=antigravity:msg="Task complete"',
      "state=idle:app=antigravity",
    ]);
  });
});

describe("the session logs, read by the app's own readers", () => {
  /** A CLI, and its log as the file would have it. */
  function logged(look: CliKind, options: Partial<CliOptions> = {}) {
    const rows: LogRow[] = [];
    const cli = cliOf(look, { onLog: (row) => rows.push(row), reply: (text) => (text.includes("m4f2a91") ? { say: "It is 4000." } : undefined), ...options });
    return { cli, log: () => rows.map((row) => JSON.stringify(row)).join("\n") };
  }

  it.each(KINDS)("say when %s has a message, and what it answers", (look) => {
    const { cli, log } = logged(look);
    cli.key("Do the work\r");
    wait(60_000);
    const since = at;
    const arrival = () => arrivalIn(look, log(), "m4f2a91", since);
    expect(arrival()).toBeNull();
    send(cli, QUESTION, look === "agy" ? ALT_M : "\r");
    // Antigravity writes nothing until the turn takes it.
    expect(arrival()).toBe({ claude: "queued", codex: "taken", agy: null }[look]);
    cli.step();
    expect(arrival()).toBe("taken");
    expect(answerTo(look, log(), [], since, "m4f2a91")).toMatchObject({ matched: true, reply: null });
    while (cli.state.working) {
      wait(1000);
      cli.step();
    }
    expect(answerTo(look, log(), [], since, "m4f2a91")).toMatchObject({ matched: true, reply: "Done.\nIt is 4000." });
    expect(lastReplyIn(look, log())).toBe("Done.\nIt is 4000.");
  });

  it.each(KINDS)("say the same of one that begins a turn in %s, also after a compaction", (look) => {
    const { cli, log } = logged(look, { steps: 2 });
    cli.key("Hello\r");
    for (let i = 0; i < 2; i++) cli.step();
    wait(60_000);
    const since = at;
    cli.key("/compact\r");
    send(cli, QUESTION);
    cli.compact(false);
    expect(arrivalIn(look, log(), "m4f2a91", since)).toBe("taken");
    expect(turnFor(look, log(), [], since, "m4f2a91")).toMatchObject({ matched: true, reply: null });
    for (let i = 0; i < 2; i++) cli.step();
    expect(turnFor(look, log(), [], since, "m4f2a91")).toMatchObject({ matched: true, reply: "It is 4000." });
  });

  it.each(KINDS)("have no answer when %s was stopped", (look) => {
    const { cli, log } = logged(look);
    send(cli, QUESTION);
    cli.step();
    cli.interrupt();
    expect(answerTo(look, log(), [], at, "m4f2a91").reply).toBeFalsy();
  });

  it("are where the app looks for them", () => {
    const of = (look: CliKind) => path.dirname(sessionLog(look, { home: "/home/me", cwd: "/home/me/demo", session: "3f1d0c52", at }));
    expect(of("claude")).toBe(claudeProjectDir("/home/me", "/home/me/demo"));
    expect(of("codex")).toBe(codexDayDir("/home/me", new Date(at)));
    expect(path.relative(agyDir("/home/me"), of("agy"))).toBe("brain/3f1d0c52/.system_generated/logs");
  });
});

it("finds the message a CLI is started with among its options", () => {
  const instructions = ["--allowedTools", "Bash(vibeforge tell:*)", "Bash(vibeforge who:*)", "--append-system-prompt", "You are in a terminal"];
  expect(promptIn("claude", instructions)).toBeUndefined();
  expect(promptIn("claude", ["--model", "opus", ...instructions, "Fix it"])).toBe("Fix it");
  expect(promptIn("claude", [...instructions, "--continue", "--", "--help me"])).toBe("--help me");
  expect(promptIn("codex", ["-c", 'developer_instructions="You are in a terminal"', "resume", "--last"])).toBeUndefined();
  expect(promptIn("codex", ["-m", "gpt", "resume", "--last", "Go on"])).toBe("Go on");
  expect(promptIn("codex", ["resume", "019f-abc", "Go on"])).toBe("Go on");
  expect(promptIn("agy", ["--model", "gemini", "-i", "Fix it"])).toBe("Fix it");
  expect(promptIn("agy", ["--continue"])).toBeUndefined();
});

describe("behind a service test (fixtures/fake-clis.ts)", () => {
  /** Two CLIs whose first seconds are over: one that asks, and one in the middle of a turn. */
  async function two(kind: CliKind, options: StartOptions = {}) {
    const world = fakeClis();
    const asker = await world.start("claude");
    const other = await world.start(kind, options);
    await world.pass(7000);
    other.cli.key("Do the work\r");
    await world.pass(3000);
    const { svc } = world.ctx;
    const { handle } = svc.whoIsHere(asker.pty).clis.find(({ you }) => !you)!;
    return { ...world, svc, asker, other, ask: () => svc.tell({ fromPty: asker.pty, to: handle, text: "Which port?", kind: "question" }) };
  }

  it.each(KINDS.flatMap((kind) => [[kind, "pane"], [kind, "shell"]] as const))("a question reaches %s in a %s in the middle of its turn, once, and the answer comes back", async (kind, place) => {
    const { svc, pass, asker, other, ask } = await two(kind, { shell: place === "shell", colours: place === "pane" });
    const asked = ask();
    await pass(2000);
    expect(await asked).toMatchObject({ ok: true, delivered: "sent" });
    other.cli.step();
    expect(how(other.cli)).toEqual(["idle", "mid-turn"]);
    const { id, from } = askedIn(other.cli.received[1].text);
    const answered = svc.tell({ fromPty: other.pty, to: from, re: id, text: "It is 4000." });
    await pass(2000);
    expect(await answered).toMatchObject({ ok: true, delivered: "sent" });
    while (other.cli.state.working) {
      other.cli.step();
      await pass(1000);
    }
    await pass(20_000);
    expect(how(other.cli)).toEqual(["idle", "mid-turn"]);
    expect(asker.cli.received).toMatchObject([{ text: expect.stringContaining("It is 4000."), how: "idle" }]);
  });

  it.each(KINDS)("nothing is typed into %s while it asks whether it may run a command", async (kind) => {
    const { pass, type, other, ask } = await two(kind);
    other.cli.show("approval");
    void ask();
    await pass(10_000);
    expect(how(other.cli)).toEqual(["idle"]);
    type(other.pty, "\r");
    await pass(5000);
    other.cli.step();
    expect(how(other.cli)).toEqual(["idle", "approval", "mid-turn"]);
  });

  it("a key is pressed only where the cursor is, not on a message that was sent", async () => {
    const { ctx, start } = fakeClis();
    const { pty, cli } = await start("codex", { colours: true });
    const press = (row: string) => ctx.host.press!(pty, "\r", [row]);
    cli.key("Do the work\r");
    expect(await press("› Do the work")).toBe(false);
    cli.draft("Go on");
    expect(await press("› Go on")).toBe(true);
    expect(cli.received.map((message) => message.text)).toEqual(["Do the work", "Go on"]);
  });

  it.each(KINDS)("VibeForge hears that %s works, and that it is quiet three seconds after its screen stands still", async (kind) => {
    const { svc, pass, other } = await two(kind);
    const working = () => svc.live.get(other.pty)!.working;
    expect(working()).toBe(true);
    for (let i = 0; i < 3; i++) other.cli.step();
    await pass(3000);
    expect(working()).toBe(true);
    await pass(1000);
    expect(working()).toBe(false);
  });

  it.each(KINDS)("a world goes on after a restart, with each pane's own session in %s", async (kind) => {
    const before = fakeClis();
    // One after the other: while both work, nobody can say which log is whose.
    for (const paneId of ["left", "right"]) {
      const { cli } = await before.start(kind, { steps: 1, say: `${paneId} is done`, open: { paneId } });
      cli.key(`The ${paneId} job\r`);
      await before.pass(9000);
      cli.step();
      await before.pass(9000);
    }
    const after = await before.restart();
    expect(after.workspace).toEqual(before.workspace);
    expect(after.clock.now()).toEqual(new Date("2026-10-01T09:01:36Z"));
    const { cli } = await after.start(kind, { steps: 1, say: "left goes on", open: { paneId: "left", continueSession: true } });
    cli.key("Go on\r");
    cli.step();
    const answer = (words: string) => after.ctx.host.lastReply!({ kind, cwd: after.workspace.path, since: 0, of: { words } });
    // Claude and Codex resume the left pane's exact session; Antigravity refuses to hijack the right pane's session via --continue.
    expect([await answer("The left job"), await answer("The right job")]).toEqual(kind === "agy" ? ["left is done", "right is done"] : ["left goes on", "right is done"]);
  });
});

describe("live.cjs in a real terminal", () => {
  const patient = { timeout: 15_000, interval: 50 };
  const supervisor = new PtySupervisor();
  let home = "";
  beforeAll(async () => {
    home = tempDir();
    await supervisor.start(path.resolve("."), { ...process.env, HOME: home });
  });
  afterAll(() => supervisor.shutdown());

  it.each(["claude", "codex", "agy"] as const)("has %s answered at its prompt, one key at a time, and never presses one for another screen", async (look) => {
    const [folder, cwd] = [tempDir(), tempDir()];
    const live = { look, stepMs: 60_000, prompts: [{ turn: 1, step: 1, show: "approval" }, { turn: 2, step: 1, show: "approval" }] };
    fs.writeFileSync(path.join(folder, "cli.json"), JSON.stringify({ live }));
    const argv = [process.execPath, path.resolve("e2e/standins/live.cjs"), "cli", folder, "--verbose"];
    const { ptyId } = await supervisor.spawn({ cwd, argv, runDir: null, pasteInput: null, cols: 100, rows: 30 });
    const state = async () => (await supervisor.look(ptyId))?.status?.state;
    const answers = () => {
      const lines = fs.readFileSync(path.join(folder, "cli.calls.jsonl"), "utf8").trim().split("\n");
      return lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((call) => call.how === "approval").map((call) => String(call.text).replace(/\W.*$/, ""));
    };
    const asks = () => vi.waitFor(async () => expect(await openMenu(supervisor, ptyId)).not.toBeNull(), patient).then(() => openMenu(supervisor, ptyId));
    await vi.waitFor(async () => expect(await state()).toBe("idle"), patient);
    await supervisor.send(ptyId, "Do the work");
    const menu = (await asks())!;
    expect(await state()).toBe("blocked");
    // What sends a message isn't for a prompt, and the arrows are only for one.
    expect(await supervisor.press(ptyId, "\r", menu.rows)).toBe(false);
    expect(await supervisor.press(ptyId, "\x1b", menu.rows, true)).toBe(false);
    expect(await supervisor.press(ptyId, "\x1b[B", menu.rows.map((row) => row.replace("Yes", "Sure")), true)).toBe(false);
    expect(await supervisor.press(ptyId, "\x1b[B", ["", ""], true)).toBe(false);
    expect(await answerPrompt(supervisor, ptyId, menu, "no")).toMatch(/^No/);
    await vi.waitFor(() => expect(answers()).toEqual(["No"]), patient);
    expect(await supervisor.press(ptyId, "\r", menu.rows, true)).toBe(false);

    await supervisor.send(ptyId, "Do it after all");
    expect(await answerPrompt(supervisor, ptyId, (await asks())!, "yes")).toMatch(/^Yes/);
    await vi.waitFor(() => expect(answers()).toEqual(["No", "Yes"]), patient);
    await vi.waitFor(async () => expect(await state()).toBe("working"), patient);
    await supervisor.write(ptyId, "\x03\x03");
    await vi.waitFor(async () => expect(await supervisor.look(ptyId)).toBeNull(), patient);
  });

  it.each([
    ["claude", "a"],
    ["codex", "a"],
    ["codex", "a coloured"],
    ["agy", "a"],
  ] as const)("takes a message in the middle of a turn as %s does in %s terminal", async (look, terminal) => {
    const [folder, cwd] = [tempDir(), tempDir()];
    const live = {
      look,
      say: "Finished.",
      stepMs: 100,
      gates: ["first", "second", "answer", "spare"],
      background: { gate: "watch" },
      replies: [{ match: "which port", say: "It is 4000.", run: ["printf '%s' \"$HOME {from} {id}\" | tee answered"] }],
    };
    fs.writeFileSync(path.join(folder, "cli.json"), JSON.stringify({ live }));
    const since = Date.now();
    const argv = [process.execPath, path.resolve("e2e/standins/live.cjs"), "cli", folder, "--verbose"];
    const { ptyId } = await supervisor.spawn({ cwd, argv, runDir: null, pasteInput: null, cols: 120, rows: 40 });
    const colours = terminal === "a coloured";
    // What a terminal with a window answers to Codex's first question.
    if (colours) await supervisor.write(ptyId, "\x1b]10;rgb:c0c0/caca/f5f5\x1b\\\x1b]11;rgb:1a1a/1b1b/2626\x1b\\");
    const calls = (mode: string) => {
      const lines = fs.readFileSync(path.join(folder, "cli.calls.jsonl"), "utf8").trim().split("\n");
      return lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((call) => call.mode === mode);
    };
    const messages = () => calls("message").map((call) => [call.text, call.how]);
    const gate = (name: string) => path.join(folder, "gates", name);
    const reaches = (name: string) => vi.waitFor(() => expect(fs.existsSync(`${gate(name)}.waiting`)).toBe(true), patient);

    // What VibeForge sees of it is what the model says, faint words, cursor and status included, at any size.
    const model = createCli({ look, cwd, home, colours });
    for (const [cols, rows] of [[120, 40], [90, 30]]) {
      await supervisor.resize(ptyId, cols, rows);
      model.resize(cols, rows);
      await vi.waitFor(async () => {
        const { ready, status, ...screen } = (await supervisor.look(ptyId))!;
        expect({ ready, state: status?.state }).toEqual({ ready: true, state: "idle" });
        expect(screen).toEqual(model.screen());
      }, patient);
    }

    await supervisor.send(ptyId, "Do the work");
    await reaches("first");
    // As VibeForge does it: a paste, a look, and the key where the message is.
    await supervisor.send(ptyId, QUESTION, false);
    await vi.waitFor(async () => {
      const box = readInputBox(look, (await supervisor.look(ptyId))!);
      expect(boxHolds(look, box, QUESTION)).toBe(true);
      expect(await supervisor.press(ptyId, MID_TURN[look]!.key, "rows" in box ? box.rows : [])).toBe(true);
    }, patient);
    const taken = [["Do the work", "idle"], [QUESTION, "mid-turn"]];
    if (look === "codex") await vi.waitFor(() => expect(messages()).toEqual(taken), patient);
    else {
      await vi.waitFor(async () => expect((await supervisor.look(ptyId))!.rows.join("\n")).toMatch(/Queued · ctrl\+x|Sending to agent/), patient);
      expect(messages()).toEqual(taken.slice(0, 1));
    }
    for (const name of live.gates.slice(0, 3)) {
      await reaches(name);
      fs.writeFileSync(gate(name), "");
    }

    // The answer's command ran, in its folder and with its environment.
    expect(fs.readFileSync(path.join(cwd, "answered"), "utf8")).toBe(`${home} codex m4f2a91`);
    expect(calls("run")).toMatchObject([{ code: 0, output: `${home} codex m4f2a91` }]);
    // The app finds its log, and the answer in it.
    const log = { kind: look, home, cwd, since };
    expect(await arrived({ ...log, find: "m4f2a91" })).toBe("taken");
    expect(await watchReply({ ...log, words: "m4f2a91", exact: true, signal: AbortSignal.timeout(patient.timeout) })).toBe("Finished.\nIt is 4000.");

    // The end of the command it left running wakes Claude Code and Antigravity: a turn without gates.
    await vi.waitFor(async () => expect(backgroundWork(look, (await supervisor.look(ptyId))!)).toBe(1), patient);
    fs.writeFileSync(gate("watch"), "");
    await vi.waitFor(async () => {
      const screen = (await supervisor.look(ptyId))!;
      expect([backgroundWork(look, screen), screen.status?.state]).toEqual([0, "done"]);
    }, patient);
    expect(fs.existsSync(`${gate("spare")}.waiting`)).toBe(false);
    expect(messages()).toEqual(taken);

    await supervisor.write(ptyId, "\x03\x03");
    await vi.waitFor(async () => expect(await supervisor.look(ptyId)).toBeNull(), patient);
    expect(calls("done")).toHaveLength(1);
  });

  it("begins with the message it is started with, and leaves a planning call to standin.cjs", async () => {
    const folder = tempDir();
    fs.writeFileSync(path.join(folder, "cli.json"), JSON.stringify({ plans: [{ match: "tidy up", structured: { say: "On it.", steps: [] } }], live: { look: "codex", steps: 1, stepMs: 0 } }));
    const argv = [path.resolve("e2e/standins/live.cjs"), "cli", folder];
    const { ptyId } = await supervisor.spawn({ cwd: tempDir(), argv: [process.execPath, ...argv, "-m", "gpt", "Do the work"], runDir: null, pasteInput: null, cols: 120, rows: 40 });
    await vi.waitFor(async () => {
      const screen = (await supervisor.look(ptyId))!;
      expect([readInputBox("codex", screen).state, screen.status?.state]).toEqual(["empty", "done"]);
      expect(screen.rows.join("\n")).toMatch(/^› Do the work\s+▸ Worked for \d+s .*\s+• Done\.$/m);
    }, patient);
    const plan = (...asked: string[]) => execFileSync(process.execPath, [...argv, ...asked, "--", "Tidy up the notes"], { encoding: "utf8" });
    expect(JSON.parse(plan("--print"))).toMatchObject({ type: "result", structured_output: { say: "On it." } });
    const events = plan("exec", "--json").trim().split("\n").map((line) => JSON.parse(line) as { type: string; item?: { text: string } });
    expect(JSON.parse(events.find((event) => event.type === "item.completed")!.item!.text)).toEqual({ say: "On it.", steps: [] });
  });
});
