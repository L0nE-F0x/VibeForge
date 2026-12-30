import { cutText } from "./text.js";

// What a CLI asks when a menu has taken the place of its input box: the words above the answers, the
// answers, and which one is highlighted. The phone shows the answers as buttons. Viby picks one
// while it keeps watch, where the person allowed that: a yes is for this once, never the answer
// that says yes for good.

export interface PromptMenu {
  /** What it asks, line by line, as it stands above the answers: the command, the reason, the question. */
  asks: string[];
  options: PromptOption[];
  /** Which answer is highlighted. */
  at: number;
  /** The rows of the screen from the first word of the question to the last answer, and where on the screen that one begins. */
  rows: string[];
  end: number;
  /** All of the question is there. False when more of it may stand above what was read, or the CLI shows only some of it. */
  whole: boolean;
}

export interface PromptOption {
  /** Its number, in a menu that has them. */
  number: number | null;
  label: string;
  /** What stands under it: the rest of a long answer, or a word about it. */
  more?: string;
}

/** The highlighted answer: Claude Code's ❯, Codex's ›, others' >, and Gemini's ●, which without a number begins something the CLI says. */
const MARK = /^([\s│┃|]*(?:[❯›>→▶]\s+|[●◉*•]\s+(?=\d)))(?:(\d{1,2})[.)]\s+)?\S/;
/** An input box with nothing in it: no menu is open above one. */
const EMPTY_BOX = /^[\s│┃|]*[❯›>][\s│┃|]*$/;
/** A line across the screen, or the top of a box: what is asked begins below it. From the first column on: a command's own lines are set in. */
const RULE = /^[╭┌├]?[─━═]{8,}/;
/** How a question begins in Codex (or when a CLI's outer rule scrolled off above the header). */
const BEGINS = /^(?:would|do) you (?:like|want) to\b|^allow\b.*\?$|^requesting permission for:?$|^bash command$|^(?:edit|create|write|read) file\b/i;
/** What stands there for the rest of a long command. */
const CUT = /…$|(?:^|\s)\.{3}$|\+\s?\d+ (?:more )?lines?\b|\b\d+ more lines?\b/i;
const DASHED = /^[\s╌╍┄┅┈┉-]*$/;
const blank = (row: string | undefined) => !row || /^[\s│┃|]*$/.test(row);
const words = (row: string) => row.replace(/^[\s│┃|]+|[\s│┃|]+$/g, "");

/** How much of a question is read: a long command fills the screen. */
const ASKS_MOST = 40;
/** Lines between two numbered answers that are still one menu (up to WRAP_BETWEEN_MOST when indented wrapped lines). */
const BETWEEN_MOST = 4;
const WRAP_BETWEEN_MOST = 10;

/** The menu at the end of a screen, or null when none is open there. */
export function readPromptMenu(screen: readonly string[]): PromptMenu | null {
  const rows = screen.map((row) => row.trimEnd());
  // A list can have a mark in it further up; the menu that takes the keys is the last one.
  for (let marked = rows.length - 1; marked >= 0 && !EMPTY_BOX.test(rows[marked]); marked -= 1) {
    const mark = MARK.exec(rows[marked]);
    if (!mark) continue;
    return menuAt(rows, marked, mark[1].length, mark[2] ? Number(mark[2]) : null);
  }
  return null;
}

function menuAt(rows: readonly string[], marked: number, column: number, number: number | null): PromptMenu | null {
  /** The answer that begins in this row, if one does: its text starts right where the highlighted one's does. */
  const option = (at: number): PromptOption | null => {
    const row = rows[at] ?? "";
    if (blank(row) || !/^[\s│┃|❯›>→▶●◉○◯*•]*$/.test(row.slice(0, column)) || !/\S/.test(row.charAt(column))) return null;
    const label = words(row.slice(column));
    if (number === null) return { number, label };
    const numbered = /^(\d{1,2})[.)]\s+(.+)$/.exec(label);
    return numbered && { number: Number(numbered[1]), label: numbered[2] };
  };
  const firstOption = option(marked);
  if (!firstOption) return null;
  const found = new Map<number, PromptOption>([[marked, firstOption]]);
  // Those with numbers can be told from the lines that go on with them. Without, the first other row is the end.
  const walk = (step: 1 | -1) => {
    let next = (number ?? 0) + step;
    let last = marked;
    let unindentedBetween = 0;
    for (let at = marked + step; at >= 0 && at < rows.length && Math.abs(at - last) <= (number === null ? 1 : WRAP_BETWEEN_MOST + 1); at += step) {
      const one = option(at);
      if (one && (number === null || one.number === next)) {
        found.set(at, one);
        next += step;
        last = at;
        unindentedBetween = 0;
        continue;
      }
      if (number !== null) {
        const row = rows[at] ?? "";
        const indent = row.search(/[^\s│┃|]/);
        if (blank(row) || indent <= column) {
          unindentedBetween += 1;
          if (unindentedBetween > BETWEEN_MOST) break;
        }
      }
    }
  };
  walk(-1);
  walk(1);
  const places = [...found.keys()].sort((a, b) => a - b);
  const options = places.map((at) => found.get(at)!);
  if (options.length < 2 || (number !== null && options[0].number !== 1)) return null;
  let last = places.at(-1)!;
  // What goes on with the last answer starts further right than the answers do.
  while (number !== null && !blank(rows[last + 1]) && rows[last + 1].search(/[^\s│┃|]/) > column) last += 1;
  const { asks, first, whole } = question(rows, places[0]);
  // "Yes, allow reading from here" can go on with "during this session" in the next line.
  if (number !== null) {
    options.forEach((one, index) => {
      const below = rows.slice(places[index] + 1, places[index + 1] ?? last + 1).map(words).filter(Boolean).join(" ");
      if (below) one.more = below;
    });
  }
  return { asks, options, at: places.indexOf(marked), rows: rows.slice(first, last + 1), end: places.at(-1)!, whole };
}

/** What stands above the first answer, up to a line across the screen, or a gap once something was read. */
function question(rows: readonly string[], options: number): { asks: string[]; first: number; whole: boolean } {
  const asks: string[] = [];
  let first = options;
  let gap = 0;
  // Up to the top of the screen, or for so many lines, it may go on.
  let whole = false;
  for (let at = options - 1; at >= 0 && options - at <= ASKS_MOST; at -= 1) {
    if (RULE.test(rows[at])) {
      whole = true;
      break;
    }
    if (blank(rows[at])) {
      gap += 1;
      if (asks.length && gap > 1) {
        // A command can have a gap like that in it.
        whole = BEGINS.test(asks[0]);
        break;
      }
      continue;
    }
    gap = 0;
    first = at;
    if (!DASHED.test(rows[at])) asks.unshift(words(rows[at]));
  }
  if (!whole && asks.length && options <= ASKS_MOST && BEGINS.test(asks[0])) whole = true;
  return { asks, first, whole: whole && !asks.some((row) => CUT.test(row)) };
}

/** All a menu says, with its answers in full: what it asks is cut when that is too long. */
export function promptText({ asks, options }: PromptMenu, most: number): string {
  const answers = options.map(({ number, label, more }, at) => `${number ?? at + 1}. ${label}${more ? ` ${more}` : ""}`).join("\n");
  const asked = asks.join("\n");
  const room = Math.max(0, most - answers.length - 1);
  return [asked.length > room ? `${cutText(asked, Math.max(0, room - 1)).trimEnd()}…` : asked, answers].filter(Boolean).join("\n");
}

/** What a menu asks in one line, for a person: the start of it, and the question at the end when both don't fit. */
export function promptWords({ asks, options, at }: PromptMenu, most: number): string {
  const parts = asks.length ? asks : options[at] ? [options[at].label] : [];
  const all = parts.join(" · ");
  if (all.length <= most) return all;
  if (parts.length <= 1) return most <= 0 ? "" : `${cutText(all, most - 1).trimEnd()}…`;
  const last = cutText(parts[parts.length - 1], Math.floor(most / 2));
  return `${cutText(parts.slice(0, -1).join(" · "), most - last.length - 4).trimEnd()}… · ${last}`;
}

const YES = /^(?:yes|allow|approve|accept|proceed|continue|trust|run|confirm)\b/i;
const NO = /^(?:no|exit|deny|reject|decline|cancel|don['’]t|do not|abort)\b/i;
const TRUST = /\btrust\b.*\b(?:folder|director(?:y|ies)|workspace|project|repo(?:sitory)?|files|authors?|hooks?)\b|\b(?:folder|directory|workspace|project|hooks?)\b.*\btrust\b/i;
/** An answer that holds for more than this once, or that hands the approvals to somebody else. */
const FOR_GOOD = /\b(?:always|don['’]t ask|do not ask|never ask|auto(?:matic(?:ally)?)?[ -]?(?:mode|accept|approve|run)|remember|persist|from now on|in (?:the )?future|all (?:edits|commands|files|tools|future)|every ?time|(?:this|the|entire|whole) (?:session|conversation|project|chat)|bypass|yolo|full access|approve for me)\b/i;

/** The answer that says this: "yes" for this once, "no", its number, or its echoed one-time label. -1 when none does, or it would hold for good. */
export function promptAnswer({ options }: PromptMenu, said: string): number {
  const word = said.trim().toLowerCase().replace(/[.!]+$/, "").trim();
  if (!word || FOR_GOOD.test(word)) return -1;
  const once = ({ label, more = "" }: PromptOption) => !FOR_GOOD.test(`${label} ${more}`);
  const byNumber = (num: number): number => {
    const at = options.findIndex((option, index) => (option.number ?? index + 1) === num);
    return at >= 0 && once(options[at]) ? at : -1;
  };
  const plainNum = /^(?:option\s+|#)?(\d{1,2})$/.exec(word);
  if (plainNum) return byNumber(Number(plainNum[1]));
  const numberedEcho = /^(\d{1,2})[.)]\s*(.*)$/.exec(word);
  if (numberedEcho) {
    const at = byNumber(Number(numberedEcho[1]));
    if (at < 0) return -1;
    const rest = numberedEcho[2].trim();
    if (!rest) return at;
    const label = options[at].label.toLowerCase().replace(/[.!]+$/, "").trim();
    if (label.startsWith(rest) || (YES.test(rest) && YES.test(options[at].label)) || (NO.test(rest) && NO.test(options[at].label))) {
      return at;
    }
    return -1;
  }
  const exact = options.findIndex((option) => {
    const label = option.label.toLowerCase().replace(/[.!]+$/, "").trim();
    return label === word || label.replace(/\s*\([a-z]+\)$/, "") === word;
  });
  if (exact >= 0) return once(options[exact]) ? exact : -1;
  if (
    /^(?:y|yes|ok|okay|approve|allow|confirm|trust|proceed|accept|run)$/.test(word) ||
    /^(?:yes,\s*(?:run|proceed|allow|approve|continue|accept|confirm)\b|run (?:this |the following )?command$|allow (?:this )?once$)/.test(word)
  ) {
    return options.findIndex((option) => YES.test(option.label) && once(option));
  }
  if (/^(?:n|no|deny|reject|decline|cancel)$/.test(word) || /^no,\s*(?:cancel|exit|deny|reject|decline|and\b)/.test(word)) {
    return options.findIndex((option) => NO.test(option.label));
  }
  return -1;
}

const RUN_QUESTION = /^(?:would you like to |do you want to )?run (?:this |the following )?command[?.!]?$/i;

function joinCommandLines(lines: ReadonlyArray<{ text: string; rawLen: number }>, maxRowLen: number): string | null {
  const cleaned = lines.map(({ text, rawLen }) => ({ text: text.trim(), rawLen })).filter((item) => item.text.length > 0);
  if (!cleaned.length) return null;
  let out = cleaned[0].text;
  for (let i = 1; i < cleaned.length; i += 1) {
    const prev = cleaned[i - 1];
    const cur = cleaned[i].text;
    if (out.endsWith("\\")) {
      out = `${out.slice(0, -1).trimEnd()} ${cur}`;
    } else if (
      /(?:&&|\|\||\|)$/.test(out) ||
      cur.startsWith("-") ||
      /(?:^|\s)--?[A-Za-z0-9][\w-]*$/.test(out) ||
      (!prev.text.includes("<<") && maxRowLen > 0 && prev.rawLen >= maxRowLen - 10)
    ) {
      out = `${out} ${cur}`;
    } else {
      out = `${out}\n${cur}`;
    }
  }
  return out.trim() || null;
}

/**
 * Extracts the exact shell command from a complete one-time CLI command-approval menu
 * (Antigravity / Gemini CLI, Codex CLI, or Claude Code Bash command), or null when the menu
 * is partial, asks about folder/hook trust, edits, or free-form questions.
 */
export function extractPromptCommand(menu: PromptMenu): string | null {
  if (!menu.whole || asksTrust(menu) || promptAnswer(menu, "yes") < 0) return null;
  const { asks, rows } = menu;
  if (!asks.length) return null;
  const maxRowLen = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const rawLenOf = (line: string) => {
    const hit = rows.find((row) => words(row) === line);
    return hit ? hit.length : line.length;
  };
  const withRaw = (items: readonly string[]) => items.map((text) => ({ text, rawLen: rawLenOf(text) }));
  const last = asks.at(-1) ?? "";
  // Antigravity / Gemini CLI inline: "Requesting permission for: <cmd>" (with "Run this command." above or below)
  const inlineReqAt = asks.findIndex((line) => /^requesting permission for:\s+\S/i.test(line));
  if (inlineReqAt >= 0) {
    const first = asks[inlineReqAt].replace(/^requesting permission for:\s+/i, "");
    const tail = asks.slice(inlineReqAt + 1).filter((line) => !RUN_QUESTION.test(line));
    return joinCommandLines([{ text: first, rawLen: rawLenOf(asks[inlineReqAt]) }, ...withRaw(tail)], maxRowLen);
  }
  // Antigravity / Gemini CLI multi-line: "Requesting permission for:" -> command -> "Run this command?" / "Run this command."
  if (RUN_QUESTION.test(last)) {
    const reqAt = asks.findIndex((line) => /^requesting permission for:?$/i.test(line));
    if (reqAt >= 0 && asks.length - 1 > reqAt) return joinCommandLines(withRaw(asks.slice(reqAt + 1, -1)), maxRowLen);
    if (/^command$/i.test(asks[0]) && asks.length > 2) return joinCommandLines(withRaw(asks.slice(1, -1)), maxRowLen);
  }
  // Codex CLI: "Would you like to run the following command?" -> "$ <cmd>"
  if (/^would you like to run the following command\??$/i.test(asks[0])) {
    const cmdAt = asks.findIndex((line, index) => index > 0 && /^\$\s+\S/.test(line));
    if (cmdAt > 0) {
      return joinCommandLines(
        [{ text: asks[cmdAt].replace(/^\$\s+/, ""), rawLen: rawLenOf(asks[cmdAt]) }, ...withRaw(asks.slice(cmdAt + 1))],
        maxRowLen,
      );
    }
  }
  // Claude Code: "Bash command" with command lines framed by dashed dividers above "Do you want to proceed?"
  if (/^bash command$/i.test(asks[0]) && /^do you want to proceed\??$/i.test(last)) {
    const dashes = rows.flatMap((row, index) => (row.trim().length >= 4 && DASHED.test(row) ? [index] : []));
    if (dashes.length >= 2) {
      return joinCommandLines(
        rows.slice(dashes[0] + 1, dashes[1]).map((row) => ({ text: words(row), rawLen: row.length })),
        maxRowLen,
      );
    }
    if (asks.length === 3) return joinCommandLines(withRaw([asks[1]]), maxRowLen);
  }
  return null;
}

const EDIT_LAST = /^do you want to (?:make this edit|create|overwrite|insert|delete this cell)\b/i;
const EDIT_FIRST = /^would you like to make the following edits\b/i;

/**
 * What a yes to it would do, for telling what leave it needs: all it asks and offers. Of an edit
 * only the question, without the file's name: the code in it is the CLI's own work, whatever words
 * are in there. The question stands where the CLI writes it, so a command can't pass for an edit.
 */
export function promptDoes(menu: PromptMenu): string {
  const { asks } = menu;
  const last = asks.at(-1) ?? "";
  const edit = menu.whole && (EDIT_FIRST.test(asks[0] ?? "") ? asks[0] : EDIT_LAST.test(last) ? last.replace(/^(do you want to \w+(?: this \w+)?).*$/i, "$1").replace(/overwrite/i, "write") : null);
  return promptText(edit ? { ...menu, asks: [edit] } : menu, Number.POSITIVE_INFINITY);
}

/** Whether it asks to trust a folder, whose own settings and files may then run, or hooks. */
export function asksTrust({ asks, options }: PromptMenu): boolean {
  return [...asks, ...options.map(({ label, more = "" }) => `${label} ${more}`)].some((line) => TRUST.test(line));
}

/** Whether that answer says no. */
export function saysNo(menu: PromptMenu, said: string): boolean {
  const at = promptAnswer(menu, said);
  return at >= 0 && NO.test(menu.options[at].label);
}
