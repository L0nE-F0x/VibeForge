// Physical desktop keyboard DOM KeyboardEvent and Unicode codepoint -> X11 keysym mapper for VNC (RFB).
// Pure and Node-free so renderer and tests share one implementation.

export const DOM_KEY_LOCATION_STANDARD = 0;
export const DOM_KEY_LOCATION_LEFT = 1;
export const DOM_KEY_LOCATION_RIGHT = 2;
export const DOM_KEY_LOCATION_NUMPAD = 3;

export const KEY = {
  BACKSPACE: 0xff08,
  TAB: 0xff09,
  LINEFEED: 0xff0a,
  CLEAR: 0xff0b,
  RETURN: 0xff0d,
  PAUSE: 0xff13,
  SCROLL_LOCK: 0xff14,
  SYS_REQ: 0xff15,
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

  PRINT: 0xff61,
  INSERT: 0xff63,
  MENU: 0xff67,
  HELP: 0xff6a,
  BREAK: 0xff6b,
  NUM_LOCK: 0xff7f,

  KP_SPACE: 0xff80,
  KP_TAB: 0xff89,
  KP_ENTER: 0xff8d,
  KP_HOME: 0xff95,
  KP_LEFT: 0xff96,
  KP_UP: 0xff97,
  KP_RIGHT: 0xff98,
  KP_DOWN: 0xff99,
  KP_PAGE_UP: 0xff9a,
  KP_PAGE_DOWN: 0xff9b,
  KP_END: 0xff9c,
  KP_BEGIN: 0xff9d,
  KP_INSERT: 0xff9e,
  KP_DELETE: 0xff9f,
  KP_MULTIPLY: 0xffaa,
  KP_ADD: 0xffab,
  KP_SEPARATOR: 0xffac,
  KP_SUBTRACT: 0xffad,
  KP_DECIMAL: 0xffae,
  KP_DIVIDE: 0xffaf,
  KP_0: 0xffb0,
  KP_1: 0xffb1,
  KP_2: 0xffb2,
  KP_3: 0xffb3,
  KP_4: 0xffb4,
  KP_5: 0xffb5,
  KP_6: 0xffb6,
  KP_7: 0xffb7,
  KP_8: 0xffb8,
  KP_9: 0xffb9,
  KP_EQUAL: 0xffbd,

  F1: 0xffbe,
  F2: 0xffbf,
  F3: 0xffc0,
  F4: 0xffc1,
  F5: 0xffc2,
  F6: 0xffc3,
  F7: 0xffc4,
  F8: 0xffc5,
  F9: 0xffc6,
  F10: 0xffc7,
  F11: 0xffc8,
  F12: 0xffc9,
  F13: 0xffca,
  F14: 0xffcb,
  F15: 0xffcc,
  F16: 0xffcd,
  F17: 0xffce,
  F18: 0xffcf,
  F19: 0xffd0,
  F20: 0xffd1,
  F21: 0xffd2,
  F22: 0xffd3,
  F23: 0xffd4,
  F24: 0xffd5,

  SHIFT: 0xffe1,
  SHIFT_L: 0xffe1,
  SHIFT_R: 0xffe2,
  CTRL: 0xffe3,
  CTRL_L: 0xffe3,
  CTRL_R: 0xffe4,
  CAPS_LOCK: 0xffe5,
  META_L: 0xffe7,
  META_R: 0xffe8,
  ALT: 0xffe9,
  ALT_L: 0xffe9,
  ALT_R: 0xffea,
  SUPER: 0xffeb,
  SUPER_L: 0xffeb,
  SUPER_R: 0xffec,
  ALT_GRAPH: 0xfe03,
  ISO_LEVEL3_SHIFT: 0xfe03,
} as const;

export interface KeyEventLike {
  key: string;
  code?: string;
  location?: number;
}

/** Returns the X11 keysym for `F1..F24`, or `0` (`NoSymbol`) if out of range. */
export function fKey(n: number): number {
  if (!Number.isInteger(n) || n < 1 || n > 24) return 0;
  return KEY.F1 + (n - 1);
}

/**
 * Converts a Unicode code point into an X11 keysym (RFC 6143 / X11 Unicode convention):
 * - ASCII printable `0x20..0x7e` and Latin-1 `0x00a0..0x00ff` map directly to `cp`
 * - Unicode `cp >= 0x100` maps to `0x01000000 | cp`
 * - Control code points (`\b`, `\t`, `\n`, `\r`, Esc, Del) map to their X11 keysyms; others return `0`.
 */
export function keysymForCodePoint(cp: number): number {
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return 0;
  if (cp === 10 || cp === 13) return KEY.RETURN;
  if (cp === 9) return KEY.TAB;
  if (cp === 8) return KEY.BACKSPACE;
  if (cp === 27) return KEY.ESCAPE;
  if (cp === 127) return KEY.DELETE;
  if ((cp >= 0x20 && cp <= 0x7e) || (cp >= 0xa0 && cp <= 0xff)) return cp;
  if (cp >= 0x100) return 0x01000000 | cp;
  return 0;
}

const NAMED_KEYS: Readonly<Record<string, number>> = {
  Backspace: KEY.BACKSPACE,
  Tab: KEY.TAB,
  Enter: KEY.RETURN,
  Escape: KEY.ESCAPE,
  Esc: KEY.ESCAPE,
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
  ScrollLock: KEY.SCROLL_LOCK,
  Pause: KEY.PAUSE,
  CapsLock: KEY.CAPS_LOCK,
  NumLock: KEY.NUM_LOCK,
  ContextMenu: KEY.MENU,
  Clear: KEY.CLEAR,
  Help: KEY.HELP,
  Shift: KEY.SHIFT_L,
  Control: KEY.CTRL_L,
  Alt: KEY.ALT_L,
  AltGraph: KEY.ALT_GRAPH,
  Meta: KEY.SUPER_L,
  Super: KEY.SUPER_L,
  OS: KEY.SUPER_L,
  Spacebar: 0x20,
};

const NUMPAD_KEY_MAP: Readonly<Record<string, number>> = {
  "0": KEY.KP_0,
  "1": KEY.KP_1,
  "2": KEY.KP_2,
  "3": KEY.KP_3,
  "4": KEY.KP_4,
  "5": KEY.KP_5,
  "6": KEY.KP_6,
  "7": KEY.KP_7,
  "8": KEY.KP_8,
  "9": KEY.KP_9,
  Enter: KEY.KP_ENTER,
  "+": KEY.KP_ADD,
  "-": KEY.KP_SUBTRACT,
  "*": KEY.KP_MULTIPLY,
  "/": KEY.KP_DIVIDE,
  ".": KEY.KP_DECIMAL,
  ",": KEY.KP_SEPARATOR,
  "=": KEY.KP_EQUAL,
  Home: KEY.KP_HOME,
  ArrowLeft: KEY.KP_LEFT,
  ArrowUp: KEY.KP_UP,
  ArrowRight: KEY.KP_RIGHT,
  ArrowDown: KEY.KP_DOWN,
  PageUp: KEY.KP_PAGE_UP,
  PageDown: KEY.KP_PAGE_DOWN,
  End: KEY.KP_END,
  Clear: KEY.KP_BEGIN,
  Insert: KEY.KP_INSERT,
  Delete: KEY.KP_DELETE,
  Tab: KEY.KP_TAB,
  " ": KEY.KP_SPACE,
};

const NUMPAD_CODE_MAP: Readonly<Record<string, number>> = {
  Numpad0: KEY.KP_0,
  Numpad1: KEY.KP_1,
  Numpad2: KEY.KP_2,
  Numpad3: KEY.KP_3,
  Numpad4: KEY.KP_4,
  Numpad5: KEY.KP_5,
  Numpad6: KEY.KP_6,
  Numpad7: KEY.KP_7,
  Numpad8: KEY.KP_8,
  Numpad9: KEY.KP_9,
  NumpadEnter: KEY.KP_ENTER,
  NumpadAdd: KEY.KP_ADD,
  NumpadSubtract: KEY.KP_SUBTRACT,
  NumpadMultiply: KEY.KP_MULTIPLY,
  NumpadDivide: KEY.KP_DIVIDE,
  NumpadDecimal: KEY.KP_DECIMAL,
  NumpadComma: KEY.KP_SEPARATOR,
  NumpadSeparator: KEY.KP_SEPARATOR,
  NumpadEqual: KEY.KP_EQUAL,
};

const CODE_FALLBACK_MAP: Readonly<Record<string, number>> = {
  ShiftLeft: KEY.SHIFT_L,
  ShiftRight: KEY.SHIFT_R,
  ControlLeft: KEY.CTRL_L,
  ControlRight: KEY.CTRL_R,
  AltLeft: KEY.ALT_L,
  AltRight: KEY.ALT_R,
  MetaLeft: KEY.SUPER_L,
  MetaRight: KEY.SUPER_R,
  OSLeft: KEY.SUPER_L,
  OSRight: KEY.SUPER_R,
  Backspace: KEY.BACKSPACE,
  Tab: KEY.TAB,
  Enter: KEY.RETURN,
  Escape: KEY.ESCAPE,
  Delete: KEY.DELETE,
  Home: KEY.HOME,
  End: KEY.END,
  PageUp: KEY.PAGE_UP,
  PageDown: KEY.PAGE_DOWN,
  Insert: KEY.INSERT,
  ArrowLeft: KEY.LEFT,
  ArrowUp: KEY.UP,
  ArrowRight: KEY.RIGHT,
  ArrowDown: KEY.DOWN,
  CapsLock: KEY.CAPS_LOCK,
  NumLock: KEY.NUM_LOCK,
  ScrollLock: KEY.SCROLL_LOCK,
  Pause: KEY.PAUSE,
  PrintScreen: KEY.PRINT,
  ContextMenu: KEY.MENU,
  Space: 0x20,
};

/**
 * Maps a DOM `KeyboardEvent.key` value (named key, `F1..F24`, or single Unicode character)
 * to an X11 keysym, or `null` for unhandled / dead / unidentified keys.
 */
export function keysymForDomKey(key: string): number | null {
  if (typeof key !== "string" || key.length === 0) return null;
  if (Object.hasOwn(NAMED_KEYS, key)) return NAMED_KEYS[key];
  const fn = /^F([1-9]|1\d|2[0-4])$/.exec(key);
  if (fn) return fKey(Number(fn[1]));
  const chars = Array.from(key);
  if (chars.length === 1) {
    const cp = chars[0].codePointAt(0);
    if (cp !== undefined) {
      const sym = keysymForCodePoint(cp);
      return sym !== 0 ? sym : null;
    }
  }
  return null;
}

/**
 * Maps a physical desktop `KeyboardEvent`-like object (`{ key, code, location }`) to an X11 keysym,
 * distinguishing Left/Right modifiers (`Shift`, `Control`, `Alt`, `Meta`/`Super`), `AltGraph`,
 * and Numpad keys (`location === 3` or `code` starting with `"Numpad"`).
 */
export function keysymForKeyEvent(event: KeyEventLike): number | null {
  if (!event || typeof event.key !== "string") return null;
  const { key, code = "", location = 0 } = event;
  const isRight = location === DOM_KEY_LOCATION_RIGHT || code.endsWith("Right");

  if (key === "Shift") return isRight ? KEY.SHIFT_R : KEY.SHIFT_L;
  if (key === "Control") return isRight ? KEY.CTRL_R : KEY.CTRL_L;
  if (key === "AltGraph") return KEY.ALT_GRAPH;
  if (key === "Alt") return isRight ? KEY.ALT_R : KEY.ALT_L;
  if (key === "Meta" || key === "Super" || key === "OS") return isRight ? KEY.SUPER_R : KEY.SUPER_L;

  const isNumpad = location === DOM_KEY_LOCATION_NUMPAD || code.startsWith("Numpad");
  if (isNumpad) {
    if (Object.hasOwn(NUMPAD_KEY_MAP, key)) return NUMPAD_KEY_MAP[key];
    if (code && Object.hasOwn(NUMPAD_CODE_MAP, code)) return NUMPAD_CODE_MAP[code];
  }

  const byKey = keysymForDomKey(key);
  if (byKey !== null) return byKey;

  if (code) {
    if (Object.hasOwn(CODE_FALLBACK_MAP, code)) return CODE_FALLBACK_MAP[code];
    if (Object.hasOwn(NUMPAD_CODE_MAP, code)) return NUMPAD_CODE_MAP[code];
    const fn = /^F([1-9]|1\d|2[0-4])$/.exec(code);
    if (fn) return fKey(Number(fn[1]));
    if (/^Key[A-Z]$/.test(code)) return code.toLowerCase().charCodeAt(3);
    if (/^Digit[0-9]$/.test(code)) return code.charCodeAt(5);
  }

  return null;
}
