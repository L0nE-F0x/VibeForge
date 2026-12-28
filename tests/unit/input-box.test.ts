import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { backgroundWork, boxHolds, heldOnScreen, isCompacting, MID_TURN, pastedRows, readInputBox, timesShown, viewOpen, waitsForTurnEnd, wordsBefore, type InputBox } from "../../src/shared/input-box.js";
import type { LaunchKind } from "../../src/shared/launch-options.js";
import type { TerminalLook } from "../../src/shared/terminal-look.js";

// What VibeForge makes of a CLI's screen before it types there. The screens in fixtures/cli-screens
// are real ones of the versions in MID_TURN, from 22 December 2026, with made-up folders and
// messages. Each says in `from` what was done to get it. A number at the end of a name is how many
// columns the terminal had, 120 without one. Rows above and below what matters are left out.

const FOLDER = path.join(import.meta.dirname, "fixtures", "cli-screens");
const screen = (name: string): TerminalLook => JSON.parse(fs.readFileSync(path.join(FOLDER, `${name}.json`), "utf8"));
const cliOf = (name: string) => name.split("-")[0] as LaunchKind;

// The messages that were pasted into the CLIs.
const message = (id: string, body: string) => `[Message ${id} from Tester, sent through VibeForge]\n${body}\n\n(To answer, run: vibeforge tell Tester "...")`;
const words = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, at) => `word${from + at}`).join(" ");
const notes = Array.from({ length: 34 }, (_, at) => `Note ${String(at + 1).padStart(2, "0")}: nothing to do here, this line only makes the message long.`);
const SHORT = message("m4f2a91", "The code word is PINEAPPLE. Keep going with what you are doing.");
const LONG = message("m7c03de", ["The code word is MANGO. Keep going with what you are doing.", ...notes, "End of the notes. The code word was MANGO."].join("\n"));
/** Four lines, one of them very long. */
const WIDE = message("m0b91aa", Array.from({ length: 60 }, (_, at) => `Sentence number ${at + 1} of one long paragraph.`).join(" "));
/** Taller than the box can show in a terminal of 14 rows. */
const TALL = `[Answer m9a7b3c from Tester, sent through VibeForge]\n${words(1, 95)}`;
const TALLER = message("m9a7b3c", words(1, 110));

interface Reading {
  /** Nothing typed, a draft, why Enter would do something else, or no box at all. */
  box: "empty" | "draft" | "shell" | "menu" | "vim" | "none";
  /** The box's first row on the screen, and the row after its last. */
  rows?: [first: number, end: number];
  /** What is typed, without the line breaks that the box and the message put in it. */
  text?: string;
  compacting?: true;
  background?: number;
  /** The messages the screen shows outside the box. */
  held?: string[];
  /** Those of them that the CLI keeps until its turn is over. */
  kept?: string[];
}

const flat = (text: string) => text.replace(/\s+/g, " ").trim();
const IDS = ["m4f2a91", "m7c03de", "m0b91aa", "m9a7b3c"];

const SCREENS: Record<string, Reading> = {
  "claude-idle": { box: "empty", rows: [1, 2] },
  "claude-idle-named": { box: "empty", rows: [1, 2] },
  "claude-help": { box: "empty", rows: [1, 2] },
  "claude-draft": { box: "draft", rows: [1, 2], text: "abc" },
  "claude-paste": { box: "draft", rows: [1, 2], text: "[Pasted text #1 +3 lines]" },
  "claude-paste-in-full": { box: "draft", rows: [1, 4], text: "One line and two and three" },
  "claude-paste-one-line": { box: "draft", rows: [1, 2], text: "[Pasted text #3]" },
  "claude-paste-long": { box: "draft", rows: [1, 2], text: "[Pasted text #4 +38 lines]" },
  "claude-paste-to-draft": { box: "draft", rows: [1, 2], text: "half a thought [Pasted text #5 +3 lines]" },
  "claude-wraps-60": { box: "draft", rows: [1, 4], text: "One line that is long enough to be wrapped by a box that is narrow and two" },
  "claude-tall-60": { box: "draft", rows: [0, 10], text: words(18, 95) },
  "claude-full-tall-60": { box: "draft", rows: [9, 12], text: words(74, 95) },
  "claude-paste-ends-in-at": { box: "menu", rows: [1, 3] },
  "claude-commands": { box: "menu", rows: [1, 2] },
  "claude-files": { box: "menu", rows: [1, 2] },
  "claude-history": { box: "menu", rows: [1, 2] },
  "claude-full-commands-60": { box: "menu", rows: [11, 12] },
  "claude-full-files": { box: "menu", rows: [9, 10] },
  "claude-shell": { box: "shell", rows: [1, 2] },
  "claude-visual": { box: "vim", rows: [1, 2] },
  "claude-approval": { box: "none" },
  "claude-question": { box: "none" },
  "claude-transcript": { box: "none" },
  "claude-turn": { box: "empty", rows: [5, 6] },
  "claude-turn-draft": { box: "draft", rows: [5, 6], text: "abc" },
  "claude-turn-paste": { box: "draft", rows: [5, 6], text: "[Pasted text #1 +3 lines]" },
  "claude-turn-queued": { box: "empty", rows: [11, 12], held: ["m4f2a91"] },
  "claude-turn-queued-draft": { box: "draft", rows: [17, 18], text: "zzz", held: ["m4f2a91", "m7c03de"] },
  "claude-compacting": { box: "draft", rows: [7, 8], text: "xyz", compacting: true },
  "claude-compacting-queued": { box: "empty", rows: [13, 14], compacting: true, held: ["m4f2a91"] },
  "claude-compacted": { box: "empty", rows: [22, 23], held: ["m4f2a91"] },
  "claude-background": { box: "empty", rows: [10, 11], background: 1 },
  "claude-background-40": { box: "empty", rows: [11, 12], background: 1 },
  // It looks like an empty box, but Enter would open the list of commands: the cursor isn't in the box.
  "claude-background-selected": { box: "none", background: 1 },

  "codex-idle": { box: "empty", rows: [31, 32] },
  "codex-idle-ruled": { box: "empty", rows: [31, 32] },
  "codex-ultra": { box: "empty", rows: [3, 4] },
  "codex-stars": { box: "empty", rows: [3, 4] },
  "codex-draft": { box: "draft", rows: [3, 4], text: "abc" },
  "codex-help": { box: "draft", rows: [2, 6], text: SHORT },
  "codex-paste": { box: "draft", rows: [2, 6], text: SHORT },
  "codex-paste-60": { box: "draft", rows: [2, 7], text: SHORT },
  "codex-paste-long": { box: "draft", rows: [3, 4], text: "[Pasted Content 2515 chars]" },
  "codex-paste-to-draft": { box: "draft", rows: [3, 4], text: "half a thought [Pasted Content 2515 chars]" },
  "codex-tall-60": { box: "draft", rows: [3, 10], text: `${words(74, 110)} (To answer, run: vibeforge tell Tester "...")` },
  "codex-tall-60-ruled": { box: "draft", rows: [3, 10], text: `${words(74, 110)} (To answer, run: vibeforge tell Tester "...")` },
  "codex-commands": { box: "menu", rows: [6, 7] },
  "codex-commands-ruled": { box: "menu", rows: [6, 7] },
  "codex-files": { box: "menu", rows: [6, 7] },
  "codex-history": { box: "menu", rows: [3, 4] },
  "codex-shell": { box: "shell", rows: [3, 4] },
  "codex-normal": { box: "vim", rows: [3, 4] },
  "codex-approval": { box: "none" },
  "codex-permissions": { box: "none" },
  "codex-browsing": { box: "none" },
  "codex-locked": { box: "none" },
  "codex-turn": { box: "empty", rows: [31, 32] },
  "codex-turn-draft": { box: "draft", rows: [31, 32], text: "abc" },
  "codex-turn-paste-ruled": { box: "draft", rows: [28, 32], text: SHORT },
  "codex-turn-steered": { box: "empty", rows: [31, 32], held: ["m4f2a91"] },
  "codex-turn-queued-ruled": { box: "empty", rows: [31, 32], held: ["m4f2a91", "m7c03de"] },
  // "• Working (4s • esc to interrupt) · 1 background terminal running" is the turn's own command.
  "codex-turn-command": { box: "empty", rows: [31, 32], background: 0 },
  "codex-compacting": { box: "draft", rows: [28, 29], text: "xyz", compacting: true },
  "codex-compacting-queued-ruled": { box: "empty", rows: [28, 29], compacting: true, held: ["m4f2a91"] },
  "codex-background": { box: "empty", rows: [31, 32], background: 1 },
  "codex-background-40": { box: "empty", rows: [16, 17], background: 1, held: ["m4f2a91"] },

  "agy-idle": { box: "empty", rows: [1, 2] },
  "agy-idle-again": { box: "empty", rows: [1, 2] },
  "agy-draft": { box: "draft", rows: [1, 2], text: "abc" },
  "agy-paste": { box: "draft", rows: [1, 5], text: SHORT },
  "agy-paste-60": { box: "draft", rows: [1, 6], text: SHORT },
  "agy-paste-long": { box: "draft", rows: [1, 2], text: "[Pasted text #1 +39 lines]" },
  "agy-paste-wide": { box: "draft", rows: [1, 2], text: "[Pasted text #2 2611 chars]" },
  "agy-paste-to-draft": { box: "draft", rows: [1, 2], text: "half a thought [Pasted text #3 +39 lines]" },
  "agy-tall-60": { box: "draft", rows: [1, 9], text: words(42, 95) },
  "agy-tall-home-60": { box: "draft", rows: [1, 10], text: words(1, 57) },
  "agy-commands": { box: "menu", rows: [1, 2] },
  "agy-files": { box: "menu", rows: [1, 2] },
  "agy-shell": { box: "shell", rows: [1, 2] },
  "agy-insert": { box: "vim", rows: [1, 2] },
  "agy-approval": { box: "none" },
  "agy-approval-narrow-38": { box: "none" },
  "agy-trust": { box: "none" },
  "agy-working": { box: "empty", rows: [13, 14] },
  "agy-turn": { box: "empty", rows: [15, 16], background: 1 },
  "agy-turn-draft": { box: "draft", rows: [5, 6], text: "abc", background: 1 },
  "agy-turn-queued": { box: "empty", rows: [15, 16], background: 1, held: ["m4f2a91"], kept: ["m4f2a91"] },
  "agy-turn-sent": { box: "empty", rows: [15, 16], background: 1, held: ["m4f2a91"] },
  "agy-turn-paste": {
    box: "draft",
    rows: [7, 12],
    text: `[Question m4f2a91 from Tester, sent through VibeForge] Which word does the echo in your first command print? Answer with that one word. (Tester is waiting for your answer. Send it now with: vibeforge tell tester --re m4f2a91 "your answer". Then carry on with what you were doing.)`,
  },
  "agy-turn-sending": { box: "empty", rows: [9, 10], held: ["m4f2a91"] },
  "agy-compacting": { box: "draft", rows: [6, 7], text: "xyz", compacting: true },
  "agy-compacting-empty": { box: "empty", rows: [7, 8], compacting: true },
  "agy-compacted": { box: "draft", rows: [9, 10], text: "xyz" },
  "agy-background": { box: "empty", rows: [4, 5], background: 1 },
};
const NAMES = Object.keys(SCREENS);

const read = (name: string) => readInputBox(cliOf(name), screen(name));
/** What a box is in one word, as in the list above. */
const kind = (box: InputBox) => (box.state === "other" ? box.why : box.state);
/** Every place the cursor can be in, near enough. */
const cursors = (rows: string[]) => rows.flatMap((text, row) => [0, 1, 2, 3, text.length, 119].map((col) => ({ row, col })));
/** A screen made up here, with nothing faint on it. */
const look = (rows: string[], cursor: TerminalLook["cursor"], more: Partial<TerminalLook> = {}): TerminalLook => ({ rows, solid: rows, cursor, ready: true, status: null, ...more });
const RULE = "─".repeat(60);

describe("what a CLI's screen says", () => {
  it.each(Object.entries(SCREENS))("%s", (name, { box: what, rows, text, compacting = false, background = 0, held = [], kept = [] }) => {
    const seen = screen(name);
    const cli = cliOf(name);
    const box = readInputBox(cli, seen);
    expect(kind(box)).toBe(what);
    if (rows) expect(box).toMatchObject({ rows: seen.rows.slice(...rows) });
    if (box.state === "draft") expect(flat(box.text)).toBe(flat(text!));
    expect(isCompacting(cli, seen)).toBe(compacting);
    expect(backgroundWork(cli, seen)).toBe(background);
    expect(IDS.filter((id) => timesShown(cli, seen, id))).toEqual(held);
    expect(IDS.filter((id) => waitsForTurnEnd(cli, seen, id))).toEqual(kept);
  });

  it("is known for every screen that was saved", () => {
    expect(fs.readdirSync(FOLDER).map((file) => file.replace(/\.json$/, "")).sort()).toEqual([...NAMES].sort());
  });
});

describe("where a message can be typed", () => {
  // What the terminal says can be left over from a moment ago: a prompt counts wherever the cursor stands.
  it.each(NAMES.filter((name) => SCREENS[name].box === "none" && name !== "claude-background-selected"))("%s is no box, wherever the cursor is", (name) => {
    const seen = screen(name);
    const found = cursors(seen.rows).map((cursor) => readInputBox(cliOf(name), { ...seen, cursor }).state);
    expect(new Set(found)).toEqual(new Set(["none"]));
  });

  it.each(NAMES.filter((name) => ["empty", "draft"].includes(SCREENS[name].box)))("%s is no box while the cursor is elsewhere, the CLI starts or it waits for a person", (name) => {
    const seen = screen(name);
    const cli = cliOf(name);
    expect(readInputBox(cli, { ...seen, cursor: { row: seen.rows.length - 1, col: 0 } })).toEqual({ state: "none" });
    expect(readInputBox(cli, { ...seen, ready: false })).toEqual({ state: "none" });
    expect(readInputBox(cli, { ...seen, status: { state: "blocked", kind: "permission" } })).toEqual({ state: "none" });
    expect(readInputBox(cli, { ...seen, status: { state: "working" } })).toEqual(read(name));
  });

  it.each<[LaunchKind, string]>([["claude", "❯\u00a01. Yes"], ["codex", "› 1. Yes, proceed (y)"], ["agy", "> 1. Yes, run command"]])("a choice between two rules isn't the box of %s", (cli, first) => {
    const rows = ["● I'll make the file.", "", RULE, first, "  2. No", RULE, "  esc to cancel", ""];
    const behind = { row: 4, col: rows[4].length };
    const found = cursors(rows).filter(({ row, col }) => row !== behind.row || col < behind.col).map((cursor) => kind(readInputBox(cli, look(rows, cursor))));
    expect(new Set(found)).toEqual(new Set(["none"]));
    // The same rows with the cursor behind the last word are what a person answered to two questions.
    const answer = `${first.slice(2)}\n2. No`;
    expect(boxHolds(cli, readInputBox(cli, look(rows, behind)), answer)).toBe(true);
  });

  it("tells a dialog of Codex from its box without rules, also where its keys are wrapped, set another way or cut off", () => {
    const { rows } = screen("codex-approval");
    const keys = rows.findIndex((row) => row.includes("Press enter"));
    const dialogs = [
      [...rows.slice(0, keys), "  Press enter to confirm or esc to", "  cancel"],
      [...rows.slice(0, keys), "  Press f3 to confirm or f2 to go back"],
      rows.slice(0, keys),
      ["  PreToolUse hooks", "", "› [!]  1  Unnamed hook · new", "", "  Command   ~/bin/check.sh", "", "  t trust · esc back"],
      ["  Pick one", "", "  First", "› Second", "  Third", "", "  type to filter"],
    ];
    for (const shown of dialogs) {
      expect(shown.some((row) => row.startsWith("› "))).toBe(true);
      expect(new Set(cursors(shown).map((cursor) => readInputBox("codex", look(shown, cursor)).state))).toEqual(new Set(["none"]));
    }
  });

  it("doesn't take Codex's box for one while its keys go elsewhere: all of it is faint then", () => {
    const seen = screen("codex-browsing");
    const cut = (rows: string[]) => rows.map((row) => row.replace(/ · ↵ rewind.*$/, ""));
    const narrow = { ...seen, rows: cut(seen.rows), solid: cut(seen.solid) };
    expect(narrow.rows.at(-1)).toMatch(/details$/);
    expect(new Set(cursors(narrow.rows).map((cursor) => readInputBox("codex", { ...narrow, cursor }).state))).toEqual(new Set(["none"]));
  });

  it("doesn't take a message in the transcript for the box", () => {
    const transcripts: [LaunchKind, string[]][] = [
      // Claude Code's has an ordinary space behind the mark.
      ["claude", [RULE, "❯ hello", RULE, "  Showing detailed transcript"]],
      // Antigravity's stands under a shorter rule, here above a dialog that took the box's place.
      ["agy", [RULE, "> hello", "", RULE.repeat(2), "Switch Model", "", "> Gemini Helium", "", "  ↑/↓ Navigate · enter Select"]],
      // In a narrow terminal that rule is as long as the others, but what follows isn't indented.
      ["agy", [RULE, "> Please touch a file.", "", "● I'll make the file.", "", "Command", RULE, "Requesting permission for:", "   touch lab.txt", "", "> 1. Yes, run command", "  2. No, cancel"]],
    ];
    for (const [cli, rows] of transcripts) expect(new Set(cursors(rows).map((cursor) => readInputBox(cli, look(rows, cursor)).state))).toEqual(new Set(["none"]));
  });

  it("tells one typed letter from the placeholder under Claude Code's cursor", () => {
    const seen = screen("claude-turn-queued");
    const typed = seen.solid.map((row) => row.trimEnd());
    expect(readInputBox("claude", seen).state).toBe("empty");
    expect(readInputBox("claude", { ...seen, rows: typed })).toMatchObject({ state: "draft", text: "P" });
  });

  it("keeps the lines of what was typed, and is silent about other CLIs", () => {
    expect(read("claude-paste-in-full")).toMatchObject({ state: "draft", text: "One line\nand two\nand three" });
    for (const cli of ["grok", "copilot", "muse", "pi", "kimi", "cursor"] as const) {
      const seen = screen("claude-background");
      expect(readInputBox(cli, seen)).toEqual({ state: "none" });
      expect([isCompacting(cli, seen), backgroundWork(cli, seen), timesShown(cli, seen, "Leave")]).toEqual([false, 0, 0]);
    }
  });

  it("says which CLIs take a message in the middle of a turn, and with which key", () => {
    expect(MID_TURN).toEqual({
      claude: { version: "2.1.354", tried: "2026-12-22", key: "\r" },
      codex: { version: "0.178.0", tried: "2026-12-22", key: "\r" },
      agy: { version: "1.5.32", tried: "2026-12-22", key: "\x1bm" },
    });
  });
});

describe("whether the box holds a message", () => {
  const holds = (name: string, text: string) => boxHolds(cliOf(name), read(name), text);
  const draft = (text: string): InputBox => ({ state: "draft", text, rows: [] });

  const PASTED: [name: string, text: string][] = [
    ["claude-paste", SHORT],
    ["claude-turn-paste", SHORT],
    ["claude-paste-in-full", "One line\nand two\nand three"],
    ["claude-paste-one-line", "x".repeat(900)],
    ["claude-paste-long", LONG],
    ["claude-wraps-60", "One line that is long enough to be wrapped by a box that is narrow\nand two"],
    ["claude-tall-60", TALL],
    ["claude-full-tall-60", TALL],
    ["codex-paste", SHORT],
    ["codex-paste-60", SHORT],
    ["codex-help", SHORT],
    ["codex-turn-paste-ruled", SHORT],
    ["codex-paste-long", LONG],
    ["codex-tall-60", TALLER],
    ["codex-tall-60-ruled", TALLER],
    ["agy-paste", SHORT],
    ["agy-paste-60", SHORT],
    ["agy-paste-long", LONG],
    ["agy-paste-wide", WIDE],
    ["agy-tall-60", TALL],
  ];
  it.each(PASTED)("%s: that message, and no other", (name, text) => {
    expect(holds(name, text)).toBe(true);
    // One line longer: the count in "[Pasted text #1 +3 lines]" is another one then, and so is the end of a text.
    expect(holds(name, `${text}\nand more`)).toBe(false);
    // Somebody's words before or behind it.
    const box = read(name);
    if (box.state !== "draft") throw new Error("no draft");
    expect(boxHolds(cliOf(name), { ...box, text: `half a thought ${box.text}` }, text)).toBe(false);
    expect(boxHolds(cliOf(name), { ...box, text: `${box.text} and more` }, text)).toBe(false);
  });

  it.each([["claude-paste-to-draft", SHORT], ["codex-paste-to-draft", LONG], ["agy-paste-to-draft", LONG]])("%s: not with somebody's words before it", (name, text) => {
    expect(holds(name, text)).toBe(false);
  });

  it("counts as each CLI does", () => {
    // Four lines: Claude Code counts the breaks between them, Antigravity the lines.
    expect([3, 4].map((count) => boxHolds("claude", draft(`[Pasted text #1 +${count} lines]`), SHORT))).toEqual([true, false]);
    expect([3, 4].map((count) => boxHolds("agy", draft(`[Pasted text #1 +${count} lines]`), SHORT))).toEqual([false, true]);
    // No count is one line, and the size of another text isn't this one's.
    expect(boxHolds("claude", draft("[Pasted text #1]"), SHORT)).toBe(false);
    expect([LONG.length, LONG.length + 1].map((count) => boxHolds("codex", draft(`[Pasted Content ${count} chars]`), LONG))).toEqual([true, false]);
  });

  it("takes a part only when it is the end and long enough to know it by", () => {
    expect(boxHolds("claude", draft("word94\nword95"), TALL)).toBe(true);
    expect(boxHolds("claude", draft("word95"), TALL)).toBe(false);
    // The start alone may be a paste that is still coming in, and words may stand below the middle.
    expect(boxHolds("claude", draft(TALL.slice(0, 200)), TALL)).toBe(false);
    expect(boxHolds("claude", draft(words(30, 40)), TALL)).toBe(false);
  });

  it("doesn't mind accents written another way and characters nobody sees", () => {
    expect(boxHolds("claude", draft("Cafe\u0301 ist auf"), "Caf\u00e9 ist\u200b auf")).toBe(true);
    expect(boxHolds("claude", draft("Tee ist auf"), "Caf\u00e9 ist auf")).toBe(false);
  });

  it("is never so without a draft", () => {
    for (const name of NAMES.filter((each) => SCREENS[each].box !== "draft")) expect([name, holds(name, ""), holds(name, "ls"), holds(name, "/comp")]).toEqual([name, false, false, false]);
    expect(boxHolds("claude", draft(""), "")).toBe(false);
  });
});

describe("somebody's words in front of what was pasted", () => {
  const draft = (text: string): InputBox => ({ state: "draft", text, rows: [] });
  it("are seen, also in front of what stands for a long paste", () => {
    expect(wordsBefore(draft(`Please dont touch the${SHORT}`), SHORT)).toBe(true);
    expect(wordsBefore(draft(`${SHORT}${SHORT}`), SHORT)).toBe(true);
    expect(wordsBefore(draft("Look: [Pasted text #1 +38 lines]"), TALL)).toBe(true);
  });

  it("aren't in its own words, in others, or behind it", () => {
    for (const text of [SHORT, `${SHORT} ok`, "[Pasted text #1 +38 lines]", "something else", TALL.slice(-200)]) expect(wordsBefore(draft(text), text === SHORT ? SHORT : TALL)).toBe(false);
    expect(wordsBefore({ state: "empty", rows: [] }, SHORT)).toBe(false);
  });
});

describe("what else the screen says", () => {
  const box = ["", RULE, "❯\u00a0", RULE, "  ⏸ manual mode on"];
  const claude = (...above: string[]) => look([...above, ...box], { row: above.length + 2, col: 2 });

  it("takes only the live row for a compaction, not the words in a conversation", () => {
    expect(isCompacting("claude", claude("❯ /compact", "", "✢ Compacting conversation… (6s)", "  ⎿  Tip: Run /clear to start afresh"))).toBe(true);
    expect(isCompacting("claude", claude("✢ Compacting conversation… (6s)", "", "● Done."))).toBe(false);
    expect(isCompacting("claude", claude("● The row says:", "  Compacting conversation… (6s)"))).toBe(false);
    const codex = (...above: string[]) => look([...above, "", RULE, "› abc", RULE, "  GPT-6-Luna default"], { row: above.length + 2, col: 5 });
    expect(isCompacting("codex", codex("• Compacting context (3s • esc to interrupt)", "  └ Making room to continue."))).toBe(true);
    expect(isCompacting("codex", codex("• Then it shows Compacting context (3s) for a while."))).toBe(false);
    const agy = (...above: string[]) => look([...above, RULE, "> abc", RULE, "esc to cancel"], { row: above.length + 1, col: 5 });
    expect(isCompacting("agy", agy("⣻  Compacting conversation… (0s · esc to cancel)", "▸ [Message m4f2a91 from Tester]..."))).toBe(true);
    expect(isCompacting("agy", agy("● It says Compacting conversation… (0s · esc to cancel)."))).toBe(false);
  });

  it("counts what still runs, by what the CLI tells the terminal or shows", () => {
    // "paste again to expand" stands where the count was.
    const pasted = screen("claude-paste");
    expect(backgroundWork("claude", pasted)).toBe(0);
    expect(backgroundWork("claude", { ...pasted, status: { state: "working", msg: "1 shell still running" } })).toBe(1);
    expect(backgroundWork("claude", { ...pasted, status: { state: "working", msg: "2 shells, 1 background agent still running" } })).toBe(3);
    const told = claude("● Two ran before.");
    expect(backgroundWork("claude", { ...told, rows: told.rows.with(-1, "  ⏸ manual mode on · 2 shells · 1 monitor · ← 1 agent") })).toBe(3);
    // The last thing said is another one: Codex's words stood further up in the conversation.
    const codex = screen("codex-background");
    const row = codex.rows.findIndex((each) => each.includes("background terminal"));
    expect(backgroundWork("codex", { ...codex, rows: codex.rows.with(row + 1, "• Done.") })).toBe(0);
    // Without room for "1 task(s)" in the footer, the rows of its list are counted.
    const agy = screen("agy-background");
    expect(backgroundWork("agy", { ...agy, rows: agy.rows.map((row) => row.replace(/ · \d task.*$/, "")) })).toBe(1);
  });

  it("finds a message only where the CLI shows one", () => {
    expect(timesShown("claude", claude("❯ [Message m4f2a91 from Tester]", "  Hello."), "m4f2a91")).toBe(1);
    expect(timesShown("claude", claude("● Bash(vibeforge tell m4f2a91 ok)", "  ⎿  Sent to m4f2a91."), "m4f2a91")).toBe(0);
    expect(timesShown("claude", claude("❯ Hello.", "", "● It was m4f2a91."), "m4f2a91")).toBe(0);
    expect(timesShown("claude", claude("❯ Hello."), "")).toBe(0);
    // Said twice in the same words: the second one counts for itself.
    expect(timesShown("claude", claude("❯ Go on.", "", "● Done.", "", "❯ Go on."), "Go on.")).toBe(2);
    // A person's own words have no id and are looked for by their first line, which a narrow terminal wraps.
    const narrow = screen("codex-background-40");
    expect(narrow.rows.some((row) => row.includes("sent through VibeForge]"))).toBe(false);
    expect(timesShown("codex", narrow, "[Message m4f2a91 from Tester, sent through VibeForge]")).toBe(1);
  });

  it("tells a message that Antigravity keeps for later from one next to it that went in", () => {
    const rows = ["● Working on it.", "", "▸ [Message m4f2a91 from Tester, sent through VibeForge]...", "  ⎿  Sending to agent...", "▸ [Message m7c03de from Tester, sent through VibeForge]... (alt+m to send", "  immediately)", RULE, "> ", RULE, "esc to cancel"];
    const seen = look(rows, { row: 7, col: 2 });
    expect(["m4f2a91", "m7c03de", ""].map((id) => [timesShown("agy", seen, id), waitsForTurnEnd("agy", seen, id)])).toEqual([[1, false], [1, true], [0, false]]);
    // Neither has been read yet. One that has been stands like any other prompt.
    const later = look(["> [Message m4f2a91 from Tester, sent through VibeForge]", "● Working on it.", "", ...rows.slice(4)], { row: 7, col: 2 });
    expect(["m4f2a91", "m7c03de", ""].map((id) => [heldOnScreen("agy", seen, id), heldOnScreen("agy", later, id)])).toEqual([[true, false], [true, true], [false, false]]);
    // In a narrow terminal the end of the row is cut off, and with it what tells the two apart.
    const narrow = look(["● Working on it.", "", "▸ [Message m7c03de from Tester, sent th", RULE.slice(0, 40), "> ", RULE.slice(0, 40), "esc to cancel"], { row: 4, col: 2 });
    expect([timesShown("agy", narrow, "m7c03de"), waitsForTurnEnd("agy", narrow, "m7c03de")]).toEqual([1, null]);
  });
});

describe("a screen without a box that VibeForge knows", () => {
  it("shows a view of the CLI's own by the keys at its end", () => {
    expect(["claude-transcript", "claude-background-selected", "codex-browsing"].map((name) => viewOpen(screen(name)))).toEqual([true, true, true]);
    for (const keys of ["Enter to resume · Esc to start new", "↑/↓ · esc to go back", "Press enter to confirm"]) expect(viewOpen(look(["", "● Done.", "", keys], { row: 0, col: 0 }))).toBe(true);
    expect(["claude-idle", "codex-idle", "agy-idle"].filter((name) => viewOpen(screen(name)))).toEqual([]);
  });

  it("has a pasted text on it from its first words down to the cursor", () => {
    const text = "[Message m4f2a91 from Tester]\nWhich port do we use?";
    const rows = ["● Done.", "", "│ > [Message m4f2a91 from Tester] │", "│   Which port do we use?         │", "╰─────────────────────────────────╯"];
    expect(pastedRows(look(rows, { row: 3, col: 25 }), text)).toEqual(rows.slice(2, 4));
    // Not when some of it is missing, or the cursor is somewhere else.
    expect(pastedRows(look(rows.with(3, "│   Which port                    │"), { row: 3, col: 14 }), text)).toBeNull();
    expect(pastedRows(look(rows, { row: 0, col: 0 }), text)).toBeNull();
    expect(pastedRows(look(["> [Pasted text #1 +38 lines]"], { row: 0, col: 28 }), text)).toEqual(["> [Pasted text #1 +38 lines]"]);
  });
});
