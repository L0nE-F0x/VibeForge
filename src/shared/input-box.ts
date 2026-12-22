// Where a CLI's input box is on the screen and what is in it, so that a message from another CLI is
// pasted and sent there and nowhere else: not into an approval prompt, a list, shell mode or
// somebody's half-written words. Read off real screens of the versions in MID_TURN, kept in
// tests/unit/fixtures/cli-screens. When a screen leaves room for doubt there is no box: a message
// that waits costs little, one typed into an approval prompt costs a lot.

import type { LaunchKind } from "./launch-options.js";
import type { TerminalLook } from "./terminal-look.js";

export interface MidTurn {
  version: string;
  tried: string;
  key: "\r" | "\x1bm";
}

/** The CLIs seen to take a message in the middle of a turn without stopping it, the version that was tried, and the key that sends it there. */
export const MID_TURN: Partial<Record<LaunchKind, MidTurn>> = {
  claude: { version: "2.1.354", tried: "2026-12-22", key: "\r" },
  codex: { version: "0.178.0", tried: "2026-12-22", key: "\r" },
  // Enter keeps a message in its own line until the turn is over. Alt+M sends it into the turn.
  agy: { version: "1.5.32", tried: "2026-12-22", key: "\x1bm" },
};

/** `rows` are the box's own rows as they are on screen, from the one with the mark to the last one above the closing rule. */
export type InputBox =
  /** Nothing typed: a message can be pasted here. */
  | { state: "empty"; rows: string[] }
  /** Something is typed. `text` is what shows of it, without the mark. */
  | { state: "draft"; text: string; rows: string[] }
  /** The box is there, but Enter would do something else. */
  | { state: "other"; why: "shell" | "menu" | "vim"; rows: string[] }
  /** No input box: a prompt, a menu, a dialog, or a screen that can't be read. */
  | { state: "none" };

/** How one CLI draws its box and what stands around it. */
interface Drawing {
  /** The start of the box's first row. "!" is shell mode in all of them. */
  mark: RegExp;
  /** A row of a list or a search that Enter picks from, below the box or right above it. */
  listBelow: RegExp;
  listAbove?: RegExp;
  /** The label below the box for a vim mode in which Enter doesn't send. */
  vim: RegExp;
  /** The first row of a message outside the box: sent, or waiting in the CLI. */
  message: RegExp;
  /** The status row while it compacts, and what may stand between that and the box. */
  compacting: RegExp;
  between: RegExp;
}

const DRAWINGS: Partial<Record<LaunchKind, Drawing>> = {
  claude: {
    // With a no-break space. A message in the transcript has the same mark and an ordinary space.
    mark: /^[❯!]\u00a0/,
    // Commands, then files and agents. Full screen it draws them above the box, else below.
    listAbove: /^ {2}❯ \/|^ {4}[+*◇] /,
    listBelow: /^ {2}❯ \/|^ {4}[+*◇] |^ {2}(?:search prompts|no matching prompt):/,
    vim: /^ {2}-- (?!INSERT)/,
    message: /^❯ /,
    compacting: /^[·✢*✶✻✽] Compacting conversation/,
    between: /^❯ /,
  },
  codex: {
    // » at Ultra effort. The stars are its welcome in the box of a new chat.
    mark: /^[›»!](?:[ \u2800-\u28ff]|$)/,
    listAbove: /^› |^ {2}enter\S* insert\b|^ {2}(?:loading\.\.\.|no matches)\s*$/,
    listBelow: /^ {2}reverse-i-search:/,
    vim: / {2}(?:NORMAL|REPLACE)\b/,
    message: /^(?:›| {2}↳) /,
    compacting: /^[•◦] Compacting context \(\d/,
    between: /^• (?:Messages to be submitted|Queued follow-up)/,
  },
  agy: {
    mark: /^[>!](?: |$)/,
    listBelow: /^> |↑\/↓ Navigate/,
    // Enter adds a line in its insert mode. Its normal mode has no label, and takes a paste as text.
    vim: /^-- /,
    message: /^[>▸] /,
    compacting: /^[\u2800-\u28ff]\s+Compacting conversation/,
    between: /^[▸└] /,
  },
};

/** A rule across the terminal, also with a label in it ("── ctx 0% ──"). */
const RULE = /^─+(?: .+ ─+)?\s*$/;
/** Every further row of a box: indented under the mark, or empty. */
const INDENTED = /^(?: {2}|\s*$)/;
/** Nothing in it, or only Codex's stars. */
const BLANK = /^[\s\u2800-\u28ff]*$/;
/** "> 1. Yes": a choice, or a list that somebody typed. */
const NUMBERED = /^\S\s\d+[.)]\s/;
/** What a dialog says at its end: "Press enter to confirm or esc to cancel", "t trust · esc back". Codex's help says "? / esc close" and takes a message. */
const DIALOG_KEYS = /\benter\b.*\besc\b|\bto confirm\b|(?<!\? \/ )\besc (?:to )?(?:go )?(?:back|cancel|clear|close|skip)\b/i;

/** The last rows of a view that opened in place of the box, or took the keys from it: a dialog, the transcript, or a list of background work. */
const VIEW_KEYS = new RegExp(`${DIALOG_KEYS.source}|\\bctrl\\+o to toggle\\b|\\benter to view\\b`, "i");

/** Whether a view of the CLI's own is open, by the keys it names at the bottom. For a screen without a box that VibeForge knows. */
export function viewOpen({ rows }: TerminalLook): boolean {
  return VIEW_KEYS.test(rows.filter((row) => row.trim()).slice(-3).join("\n"));
}

/** The rows of a box, from the one with the mark up to the closing rule, which isn't part of it. */
interface Span {
  first: number;
  end: number;
}

const holds = ({ first, end }: Span, row: number) => row >= first && row < end;

/** The lowest box on the screen, by its drawing alone. */
function findBox(cli: LaunchKind, look: TerminalLook): Span | null {
  const drawing = DRAWINGS[cli];
  if (!drawing) return null;
  const { rows, solid, cursor } = look;
  const rules = [-1, ...rows.flatMap((row, at) => (RULE.test(row) ? [at] : []))];
  // Not simply the last two: Antigravity lists its background commands between two more, below the box.
  for (let at = rules.length - 1; at > 0; at -= 1) {
    const box = { first: rules[at - 1] + 1, end: rules[at] };
    if (box.first === box.end || !rows.slice(box.first + 1, box.end).every((row) => INDENTED.test(row))) continue;
    const top: string | undefined = rows[box.first - 1];
    const marked = drawing.mark.test(solid[box.first]);
    // Antigravity also draws a rule over every message in its transcript, but a shorter one.
    if (marked && top !== undefined && (cli !== "agy" || top.length === rows[box.end].length)) return box;
    // Claude Code hides the start of a draft that is too tall, mark and all. Full screen the rule says
    // so ("── ↑ 10 more ──"), else the draft has pushed the rule off the top of the terminal.
    const cut = cli === "claude" && (top === undefined || / ↑ \d+ more /.test(top));
    if (cut && (marked || INDENTED.test(rows[box.first])) && holds(box, cursor.row)) return box;
  }
  return cli === "codex" ? findBlock(drawing, look) : null;
}

/**
 * Codex's box without rules. It draws those only in a terminal that didn't tell it its colours when it
 * started. In one that did, the box is a tinted block with an empty row above and below the text.
 */
function findBlock({ mark, listBelow }: Drawing, { rows, solid, cursor }: TerminalLook): Span | null {
  const last = rows.findLastIndex((row) => row.trim());
  let end = rows.findLastIndex((row, at) => at < last && BLANK.test(row));
  const footer = rows.slice(end + 1, last + 1);
  const searching = footer.some((row) => listBelow.test(row));
  if (!searching && DIALOG_KEYS.test(footer.join(" "))) return null;
  // A draft as tall as the terminal leaves no room for a footer: the block's empty edge is the last row.
  const tall = !searching && cursor.row > end && BLANK.test(rows[rows.length - 1]);
  if (tall) end = last + 1;
  const first = rows.findLastIndex((row, at) => at < end && !INDENTED.test(row));
  if (first < 0 || !mark.test(solid[first]) || (first > 0 && !BLANK.test(rows[first - 1]))) return null;
  // Choices whose keys don't fit on the screen look the same.
  return tall && NUMBERED.test(rows[first]) ? null : { first, end };
}

/** What somebody typed into the box, or null when the words in it are the CLI's own. */
function typedIn(cli: LaunchKind, { rows, solid, cursor }: TerminalLook, { first, end }: Span): string | null {
  const lines = solid.slice(first, end).map((row) => row.slice(2).trimEnd());
  // Antigravity says in the box itself how much of a tall draft is out of sight.
  if (cli === "agy") {
    if (/^↑ \d+ more lines?$/.test(lines[0])) lines.shift();
    if (/^↓ \d+ more lines?$/.test(lines.at(-1) ?? "")) lines.pop();
  }
  const text = lines.join("\n").trimEnd();
  if (cursor.row !== first || cursor.col !== 2) return text;
  if (BLANK.test(text)) return null;
  // Claude Code draws its cursor itself, over the first letter of the faint words: that one isn't faint.
  if (cli === "claude" && [...text].length === 1 && rows[first].length > 2 + text.length) return null;
  // Antigravity's words are grey, not faint: "Auto mode: edits & safe commands auto-approved (shift+tab
  // to cycle)". Below the box it offers its shortcuts only while nothing is typed.
  const own = cli === "agy" && (/^[A-Z][\w-]* mode: /.test(text) || rows.slice(end).some((row) => row.startsWith("? for shortcuts")));
  return own ? null : text;
}

/** Whether the cursor stands behind the last word in the box, as it does after typing or pasting. */
function behindText({ solid, cursor }: TerminalLook, { first, end }: Span): boolean {
  const last = first + solid.slice(first, end).findLastIndex((row) => row.trim());
  return cursor.row < end && (cursor.row > last || (cursor.row === last && cursor.col >= solid[last].trimEnd().length));
}

/** The input box of a CLI, by what its terminal shows. */
export function readInputBox(cli: LaunchKind, look: TerminalLook): InputBox {
  const drawing = DRAWINGS[cli];
  // Whatever is on its screen: a program that waits for a person, or isn't up yet, gets nothing typed.
  const box = look.ready && look.status?.state !== "blocked" ? findBox(cli, look) : null;
  if (!drawing || !box) return { state: "none" };
  const rows = look.rows.slice(box.first, box.end);
  if (NUMBERED.test(rows[0]) && !behindText(look, box)) return { state: "none" };
  if (rows[0].startsWith("!")) return { state: "other", why: "shell", rows };
  const below = look.rows.slice(box.end);
  if (below.some((row) => drawing.vim.test(row))) return { state: "other", why: "vim", rows };
  // A list above the box touches its upper edge. The transcript doesn't.
  const edge = Math.max(0, box.first - 1);
  const above = look.rows.slice(look.rows.findLastIndex((row, at) => at < edge && !row.trim()) + 1, edge);
  if (below.some((row) => drawing.listBelow.test(row)) || above.some((row) => drawing.listAbove?.test(row))) return { state: "other", why: "menu", rows };
  // What is typed goes where the cursor is.
  if (!holds(box, look.cursor.row)) return { state: "none" };
  const text = typedIn(cli, look, box);
  return text === null ? { state: "empty", rows } : { state: "draft", text, rows };
}

/** Text to compare: a box wraps its lines, and a terminal may join or drop accents and invisible characters. */
function squeeze(text: string): string {
  return text.normalize("NFD").replace(/[\s\p{C}\p{M}]/gu, "");
}

/** What stands in the box for a long paste: "[Pasted text #1 +38 lines]", "[Pasted text #2 2611 chars]", "[Pasted Content 2515 chars]". */
const STAND_IN = /^\[Pasted (?:text #\d+|Content)(?: \+(\d+) lines?| (\d+) chars)?\]$/;
/** This many characters of a text that is too tall for the box are enough to know it by. */
const ENOUGH = 12;

/** Whether what the box holds is this pasted text and nothing else. */
export function boxHolds(cli: LaunchKind, box: InputBox, text: string): boolean {
  if (box.state !== "draft") return false;
  const standIn = STAND_IN.exec(box.text.replace(/\s+/g, " ").trim());
  if (standIn) {
    const [, lines, chars] = standIn;
    const pasted = text.replace(/\r\n?/g, "\n");
    const breaks = pasted.split("\n").length - 1;
    // Claude Code counts the line breaks, and gives no number when there are none. Antigravity counts the lines.
    if (lines) return Number(lines) === (cli === "agy" ? breaks + 1 : breaks);
    if (chars) return [[...pasted].length, pasted.length].includes(Number(chars));
    return breaks === 0;
  }
  const shown = squeeze(box.text);
  const ours = squeeze(text);
  if (!shown) return false;
  // Of a tall text the end shows, where the cursor is. Its start alone could be a paste that is
  // still coming in, and below its middle somebody else's words could stand.
  return shown === ours || (shown.length >= ENOUGH && ours.endsWith(shown));
}

/** Whether the box has something in front of this pasted text: somebody's words, which the CLI was slow to show or brought back, and which Enter would send along. */
export function wordsBefore(box: InputBox, text: string): boolean {
  if (box.state !== "draft") return false;
  const shown = squeeze(box.text);
  const ours = squeeze(text);
  return (shown.length > ours.length && shown.endsWith(ours)) || /.\[Pasted(?:text#\d+|Content)[^\]]*\]$/.test(shown);
}

/**
 * Where a pasted text stands on a screen whose box can't be read, as in a version of a CLI that
 * VibeForge doesn't know: the rows from its first words down to the cursor. Null when it isn't all
 * there, or the cursor isn't behind it.
 */
export function pastedRows({ rows, cursor }: TerminalLook, text: string): string[] | null {
  const ours = squeeze(text);
  for (let first = cursor.row; first >= 0; first -= 1) {
    const shown = rows.slice(first, cursor.row + 1);
    const words = squeeze(shown.join("").replace(/[│┃]/g, ""));
    if (words.endsWith(ours) || (first === cursor.row && /\[Pasted (?:text|Content)[^\]]*\]$/i.test(shown[0].replace(/[│┃]/g, "").trimEnd()))) return shown;
  }
  return null;
}

/** Whether the CLI is compacting its conversation now, by the status row above its box. */
export function isCompacting(cli: LaunchKind, look: TerminalLook): boolean {
  const drawing = DRAWINGS[cli];
  const box = findBox(cli, look);
  if (!drawing || !box) return false;
  // Tips and messages that wait may come between. Anything else at the left edge is the transcript.
  const status = look.rows.slice(0, Math.max(0, box.first - 1)).findLast((row) => /^\S/.test(row) && !drawing.between.test(row));
  return drawing.compacting.test(status ?? "");
}

/** "1 shell · 2 background agents": how Claude Code says it, to the terminal and below its box. */
const CLAUDE_WORK = /\b(\d+) (?:shell|monitor|background|cloud|MCP task|Artifact comment monitor)/g;
/** The row above Codex's box. In a turn the same words end the row "• Working (3s • esc to interrupt)", for an ordinary command. */
const CODEX_WORK = /^ {2}(\d+) background terminals? running\b/;

/** How many commands or helpers the CLI says are still running after its turn; 0 when it says none. */
export function backgroundWork(cli: LaunchKind, look: TerminalLook): number {
  const box = findBox(cli, look);
  const below = box ? look.rows.slice(box.end + 1) : [];
  if (cli === "claude") {
    const [told, shown] = [look.status?.msg ?? "", below.join(" ")].map((words) => [...words.matchAll(CLAUDE_WORK)].reduce((sum, [, count]) => sum + Number(count), 0));
    return told || shown;
  }
  if (cli === "codex") {
    const row = look.rows.slice(0, Math.max(0, (box?.first ?? 0) - 1)).findLast((each) => /^\S/.test(each) || CODEX_WORK.test(each));
    return Number(CODEX_WORK.exec(row ?? "")?.[1] ?? 0);
  }
  const count = /(\d+) task\(s\)/.exec(below.join(" "));
  return count ? Number(count[1]) : below.filter((row) => /^ {2}● \[[\d:]+\] /.test(row)).length;
}

/** The messages the screen shows outside the input box, sent or waiting in the CLI, each squeezed into one word. */
function shownMessages(cli: LaunchKind, look: TerminalLook): string[] {
  const drawing = DRAWINGS[cli];
  if (!drawing) return [];
  const box = findBox(cli, look);
  const shown: string[] = [];
  // Whether the row belongs to a message. An id may also stand in a command or its output.
  let within = false;
  for (const [at, row] of look.rows.entries()) {
    if (box && holds(box, at)) within = false;
    // Codex has the same mark in its box, where it isn't faint.
    else if (drawing.message.test(row) && !(cli === "codex" && drawing.mark.test(look.solid[at]))) {
      within = true;
      shown.push("");
    } else if (/^\S/.test(row)) within = false;
    if (within) shown[shown.length - 1] += squeeze(row);
  }
  return shown;
}

/**
 * How many messages containing `find` the screen shows outside the input box: sent, queued or
 * steered. `find` is on the message's first line, like its id: Antigravity shows no more than that
 * line of a message that waits.
 */
export function timesShown(cli: LaunchKind, look: TerminalLook, find: string): number {
  const wanted = squeeze(find);
  return wanted ? shownMessages(cli, look).filter((message) => message.includes(wanted)).length : 0;
}

/** What Antigravity writes behind a message that it keeps until the turn is over, whole or cut off at the edge of a narrow terminal. */
const KEPT = /\((?:a|al|alt|alt\+|alt\+m.*)$/;

/** Where, among the messages Antigravity shows, the last one with `find` in it is that it still holds; -1 when there is none. */
function lastHeld(shown: readonly string[], find: string): number {
  const wanted = squeeze(find);
  return wanted ? shown.findLastIndex((message) => message.startsWith("▸") && message.includes(wanted)) : -1;
}

/** Whether the CLI shows that it still holds this message. Only Antigravity's screen says so, and its log doesn't. */
export const heldOnScreen = (cli: LaunchKind, look: TerminalLook, find: string): boolean => cli === "agy" && lastHeld(shownMessages(cli, look), find) >= 0;

/** Whether the CLI keeps the message containing `find` in its own line until its turn is over. Null when a narrow terminal cuts off what says so. */
export function waitsForTurnEnd(cli: LaunchKind, look: TerminalLook, find: string): boolean | null {
  const shown = cli === "agy" ? shownMessages(cli, look) : [];
  const at = lastHeld(shown, find);
  if (at < 0) return false;
  if (KEPT.test(shown[at])) return true;
  // One row for all that it is about to read.
  return shown.slice(at).some((message) => message.endsWith("⎿Sendingtoagent...")) ? false : null;
}
