import { readPromptMenu } from "../shared/prompt-menu.js";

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

const YES_NO = /\((?:y\/n|yes\/no)\)|\[(?:y\/n|y\/N|Y\/n)\]/i;

/** How far up from the bottom of the screen a menu may start, and how close to the bottom it must end. */
const LOOK_LINES = 40;
const MENU_NEAR_BOTTOM = 14;
const LABEL_MAX = 140;

/**
 * The numbered menu a CLI is waiting on, read from the bottom of its screen: options 1, 2, 3…
 * one after the other, with one of them highlighted. A numbered list in an answer has no
 * highlight, so it is never taken for a menu. Without a menu, a (y/n) question near the bottom
 * gives Yes and No. Null when the CLI isn't asking anything that keys answer.
 */
export function screenMenu(screen: string): ScreenMenu | null {
  const all = screen.replace(/\r\n/g, "\n").replace(/\r/g, "").split("\n");
  while (all.length && !all[all.length - 1].trim()) all.pop();
  const lines = all.slice(-LOOK_LINES);
  const menu = readPromptMenu(lines);
  const answers = menu?.options.filter((option) => option.number !== null && option.number <= 9) ?? [];
  if (menu && answers.length === menu.options.length && lines.length - menu.end <= MENU_NEAR_BOTTOM) {
    return {
      choices: answers.map(({ number, label }) => ({ key: String(number) as PhoneKeyName, label: label.slice(0, LABEL_MAX) })),
      selected: String(answers[menu.at].number) as PhoneKeyName,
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
