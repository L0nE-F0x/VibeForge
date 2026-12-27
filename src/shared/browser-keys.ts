import type { BrowserCommand } from "./browser.js";

// The Browser's keys, in one place: the page (main process) and the window around it both ask here,
// so a key does the same wherever the focus is.

export interface KeyPress {
  key: string;
  control?: boolean;
  shift?: boolean;
  alt?: boolean;
  meta?: boolean;
}

export type BrowserKey =
  | { do: "command"; command: BrowserCommand }
  /** Something in the window around the page. */
  | { do: "ui"; action: "focus-url" | "find" | "find-next" | "find-prev" | "history" | "downloads" | "tab-search" }
  | { do: "bookmark" }
  | { do: "cycle"; by: 1 | -1 }
  /** The tab at this place; 9 is the last one, as in other browsers. */
  | { do: "tab"; place: number }
  /** VibeForge's own keys, which work over a page too. */
  | { do: "app"; action: "switcher" | "orchestrator" | "settings" | { view: number } };

const command = (name: BrowserCommand): BrowserKey => ({ do: "command", command: name });
const ui = (action: Extract<BrowserKey, { do: "ui" }>["action"]): BrowserKey => ({ do: "ui", action });

const PLAIN: Record<string, BrowserKey> = {
  f5: command("reload"),
  f12: command("devtools"),
  f3: ui("find-next"),
  f6: ui("focus-url"),
};

const CTRL: Record<string, BrowserKey> = {
  t: command("new-tab"),
  w: command("close-tab"),
  r: command("reload"),
  p: command("print"),
  l: ui("focus-url"),
  f: ui("find"),
  g: ui("find-next"),
  h: ui("history"),
  j: ui("downloads"),
  d: { do: "bookmark" },
  tab: { do: "cycle", by: 1 },
  pagedown: { do: "cycle", by: 1 },
  pageup: { do: "cycle", by: -1 },
  "=": command("zoom-in"),
  "+": command("zoom-in"),
  "-": command("zoom-out"),
  "0": command("zoom-reset"),
  f5: command("hard-reload"),
  k: { do: "app", action: "switcher" },
  ",": { do: "app", action: "settings" },
};

const CTRL_SHIFT: Record<string, BrowserKey> = {
  a: ui("tab-search"),
  t: command("reopen-tab"),
  r: command("hard-reload"),
  i: command("devtools"),
  g: ui("find-prev"),
  tab: { do: "cycle", by: -1 },
  pagedown: command("move-right"),
  pageup: command("move-left"),
  "+": command("zoom-in"),
  "=": command("zoom-in"),
  o: { do: "app", action: "orchestrator" },
};

const CTRL_ALT: Record<string, BrowserKey> = {
  b: command("toggle-bookmarks-bar"),
};

const ALT: Record<string, BrowserKey> = {
  arrowleft: command("back"),
  arrowright: command("forward"),
  left: command("back"),
  right: command("forward"),
  d: ui("focus-url"),
};

export function browserKey(press: KeyPress): BrowserKey | null {
  const key = press.key.toLowerCase();
  const ctrl = Boolean(press.control || press.meta);
  if (ctrl && press.alt) return press.shift ? null : (CTRL_ALT[key] ?? null);
  if (ctrl) {
    if (press.shift) return CTRL_SHIFT[key] ?? null;
    return /^[1-9]$/.test(key) ? { do: "app", action: { view: Number(key) } } : (CTRL[key] ?? null);
  }
  if (press.alt) {
    if (press.shift) return null;
    return /^[1-9]$/.test(key) ? { do: "tab", place: Number(key) } : (ALT[key] ?? null);
  }
  if (press.shift) return key === "f3" ? ui("find-prev") : null;
  return PLAIN[key] ?? null;
}
