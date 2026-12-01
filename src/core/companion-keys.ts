// Keys from the phone: a CLI that stops to ask ("Run this command? 1. Yes … 4. No") is answered by
// a key press, not a prompt. The phone may only press the few keys named here, never send raw bytes.

/** The keys the phone has buttons for, and what each one writes into the terminal. */
export const PHONE_KEYS = {
  enter: "\r",
  esc: "\x1b",
  up: "\x1b[A",
  down: "\x1b[B",
  tab: "\t",
  y: "y\r",
  n: "n\r",
  "1": "1",
  "2": "2",
  "3": "3",
  "4": "4",
  "5": "5",
  "6": "6",
  "7": "7",
  "8": "8",
  "9": "9",
} as const;

export type PhoneKeyName = keyof typeof PHONE_KEYS;

export function isPhoneKey(key: unknown): key is PhoneKeyName {
  return typeof key === "string" && Object.hasOwn(PHONE_KEYS, key);
}

/** One answer the CLI on screen offers: the key that picks it and its words ("" for y/n, which the phone names). */
export interface ScreenChoice {
  key: PhoneKeyName;
  label: string;
}

export interface ScreenMenu {
  choices: ScreenChoice[];
  /** The option the CLI has highlighted now, when it shows one. */
  selected: PhoneKeyName | null;
}

/** Markers a TUI puts before the highlighted option (Claude ❯, Codex ›, Gemini ●, others >). */
const SELECTED = "❯›>▶●◉→*•";
/** Markers before the options that are not highlighted. */
const UNSELECTED = "○◯";
const OPTION = new RegExp(`^(?:[│┃|]\\s*)?([${SELECTED}${UNSELECTED}]\\s*)?([1-9])[.)]\\s+(\\S.*?)\\s*(?:[│┃|])?$`);
const YES_NO = /\((?:y\/n|yes\/no)\)|\[(?:y\/n|y\/N|Y\/n)\]/i;

/** How far up from the bottom of the screen a menu may start, and how close to the bottom it must end. */
const LOOK_LINES = 40;
const MENU_NEAR_BOTTOM = 14;
/** Lines between two options that are still one menu (an option's words wrapped onto the next lines). */
const WRAP_LINES = 4;
const LABEL_MAX = 140;

interface Option {
  n: number;
  label: string;
  marked: boolean;
  line: number;
}

/**
 * The numbered menu a CLI is waiting on, read from the bottom of its screen: options 1, 2, 3…
 * one after the other, with one of them highlighted. A numbered list in an answer has no
 * highlight, so it is never taken for a menu. Without a menu, a (y/n) question near the bottom
 * gives Yes and No. Null when the CLI isn't asking anything that keys answer.
 */
export function screenMenu(screen: string): ScreenMenu | null {
  const all = screen.replace(/\r\n/g, "\n").replace(/\r/g, "").split("\n");
  while (all.length && !all[all.length - 1].trim()) all.pop();
  const lines = all.slice(-LOOK_LINES).map((line) => line.trim());
  let run: Option[] = [];
  let best: Option[] = [];
  lines.forEach((line, index) => {
    const match = OPTION.exec(line);
    if (!match) {
      if (run.length && index - run[run.length - 1].line > WRAP_LINES) run = [];
      return;
    }
    const n = Number(match[2]);
    const marker = match[1]?.trim() ?? "";
    const option: Option = { n, label: match[3].slice(0, LABEL_MAX), marked: Boolean(marker) && SELECTED.includes(marker), line: index };
    if (n === 1) run = [option];
    else if (run.length && n === run[run.length - 1].n + 1 && index - run[run.length - 1].line <= WRAP_LINES) run.push(option);
    else run = [];
    if (run.length >= 2) best = [...run];
  });
  const marked = best.filter((option) => option.marked);
  if (best.length >= 2 && marked.length === 1 && lines.length - best[best.length - 1].line <= MENU_NEAR_BOTTOM) {
    return {
      choices: best.map((option) => ({ key: String(option.n) as PhoneKeyName, label: option.label })),
      selected: String(marked[0].n) as PhoneKeyName,
    };
  }
  if (lines.slice(-6).some((line) => YES_NO.test(line))) {
    return {
      choices: [
        { key: "y", label: "" },
        { key: "n", label: "" },
      ],
      selected: null,
    };
  }
  return null;
}

/** Whether two reads of a screen show the same menu (the same options in the same order). */
export function sameMenu(a: ScreenMenu | null, b: ScreenMenu | null): boolean {
  if (!a || !b || a.choices.length !== b.choices.length) return false;
  return a.choices.every((choice, index) => choice.key === b.choices[index].key && choice.label === b.choices[index].label);
}
