// @ts-check
// X11 keysym constants and browser KeyboardEvent/Unicode mapping for VNC (RFB) input.
// Keysym table & extra-keys mapping inspired by Mobile Remote by Max T Media
// (https://github.com/maxamillionthieme-a11y/mobile-remote, MIT License).

export const KEY = {
  BACKSPACE: 0xff08,
  TAB: 0xff09,
  RETURN: 0xff0d,
  ESCAPE: 0xff1b,
  DELETE: 0xffff,
  HOME: 0xff50,
  LEFT: 0xff51,
  UP: 0xff52,
  RIGHT: 0xff53,
  DOWN: 0xff54,
  PAGE_UP: 0xff55,
  PAGE_DOWN: 0xff56,
  END: 0xff57,
  INSERT: 0xff63,
  PRINT: 0xff61,
  SHIFT: 0xffe1,
  CTRL: 0xffe3,
  ALT: 0xffe9,
  SUPER: 0xffeb,
  F1: 0xffbe,
};

/** @param {number} n 1..12 */
export function fKey(n) {
  return KEY.F1 + (n - 1);
}

/**
 * Converts a Unicode code point into an X11 keysym (RFC 6143 / X11 Unicode convention).
 * @param {number} cp
 */
export function keysymForCodePoint(cp) {
  if (cp === 10 || cp === 13) return KEY.RETURN;
  if (cp === 9) return KEY.TAB;
  if (cp === 8) return KEY.BACKSPACE;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  return 0x01000000 | cp;
}

/** @type {Record<string, number>} */
const NAMED_KEYS = {
  Backspace: KEY.BACKSPACE,
  Tab: KEY.TAB,
  Enter: KEY.RETURN,
  Escape: KEY.ESCAPE,
  Delete: KEY.DELETE,
  Home: KEY.HOME,
  End: KEY.END,
  ArrowLeft: KEY.LEFT,
  ArrowUp: KEY.UP,
  ArrowRight: KEY.RIGHT,
  ArrowDown: KEY.DOWN,
  PageUp: KEY.PAGE_UP,
  PageDown: KEY.PAGE_DOWN,
  Insert: KEY.INSERT,
  PrintScreen: KEY.PRINT,
};

/**
 * Maps a DOM KeyboardEvent.key string to an X11 keysym, or null if not handled directly.
 * @param {string} key
 * @returns {number | null}
 */
export function keysymForDomKey(key) {
  if (key in NAMED_KEYS) return NAMED_KEYS[key];
  const fn = /^F([1-9]|1[0-2])$/.exec(key);
  if (fn) return fKey(Number(fn[1]));
  return null;
}
