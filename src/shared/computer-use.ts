// Pure shared types, validation, and human descriptions for Viby's safe Computer Use capability.
// Node-free so the desktop UI, service layer, and phone companion validate computer steps identically.

import { parseOptions } from "./orchestrator-actions.js";
import type { StepIssue } from "./orchestrator.js";

export const COMPUTER_ACTIONS = [
  "screenshot",
  "zoom",
  "windows",
  "focus-window",
  "switch-workspace",
  "move-window-workspace",
  "toggle-fullscreen",
  "close-window",
  "click",
  "double-click",
  "right-click",
  "move",
  "drag",
  "scroll",
  "type",
  "key",
  "wait",
  "wait-for",
] as const;

export type ComputerActionKind = (typeof COMPUTER_ACTIONS)[number];

export type ComputerSurface = "desktop" | "app" | "browser";

const ACTION_ALIASES: Record<string, ComputerActionKind> = {
  screenshot: "screenshot",
  screen: "screenshot",
  capture: "screenshot",
  snapshot: "screenshot",
  grab: "screenshot",
  zoom: "zoom",
  zoomin: "zoom",
  crop: "zoom",
  windows: "windows",
  listwindows: "windows",
  openwindows: "windows",
  focuswindow: "focus-window",
  focus: "focus-window",
  focusapp: "focus-window",
  switchwindow: "focus-window",
  activatewindow: "focus-window",
  switchworkspace: "switch-workspace",
  workspace: "switch-workspace",
  gotoworkspace: "switch-workspace",
  movewindowworkspace: "move-window-workspace",
  movewindow: "move-window-workspace",
  movetoworkspace: "move-window-workspace",
  sendtoworkspace: "move-window-workspace",
  togglefullscreen: "toggle-fullscreen",
  fullscreen: "toggle-fullscreen",
  maximize: "toggle-fullscreen",
  maximizewindow: "toggle-fullscreen",
  closewindow: "close-window",
  closeapp: "close-window",
  killwindow: "close-window",
  click: "click",
  leftclick: "click",
  tap: "click",
  doubleclick: "double-click",
  dblclick: "double-click",
  rightclick: "right-click",
  contextclick: "right-click",
  secondaryclick: "right-click",
  move: "move",
  movecursor: "move",
  mousemove: "move",
  hover: "move",
  drag: "drag",
  mousedrag: "drag",
  scroll: "scroll",
  wheel: "scroll",
  scrollwheel: "scroll",
  type: "type",
  write: "type",
  input: "type",
  entertext: "type",
  key: "key",
  keypress: "key",
  shortcut: "key",
  hotkey: "key",
  sendkey: "key",
  wait: "wait",
  sleep: "wait",
  pause: "wait",
  waitfor: "wait-for",
};

const MODIFIER_ALIASES: Record<string, "ctrl" | "alt" | "shift" | "super"> = {
  ctrl: "ctrl",
  control: "ctrl",
  alt: "alt",
  shift: "shift",
  super: "super",
  meta: "super",
  win: "super",
  cmd: "super",
};

const NAMED_KEYS: Record<string, string> = {
  return: "Return",
  enter: "Return",
  escape: "Escape",
  esc: "Escape",
  tab: "Tab",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  space: "space",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Prior",
  page_up: "Prior",
  pagedown: "Next",
  page_down: "Next",
  insert: "Insert",
  plus: "+",
  equal: "=",
  equals: "=",
  minus: "-",
  bracketleft: "[",
  bracketright: "]",
  backslash: "\\",
  semicolon: ";",
  apostrophe: "'",
  quote: "'",
  grave: "`",
  backtick: "`",
  print: "Print",
  printscreen: "Print",
  prtsc: "Print",
  sysrq: "Print",
  capslock: "CapsLock",
  caps_lock: "CapsLock",
  xf86audiolowervolume: "XF86AudioLowerVolume",
  audiolowervolume: "XF86AudioLowerVolume",
  volumedown: "XF86AudioLowerVolume",
  volume_down: "XF86AudioLowerVolume",
  xf86audioraisevolume: "XF86AudioRaiseVolume",
  audioraisevolume: "XF86AudioRaiseVolume",
  volumeup: "XF86AudioRaiseVolume",
  volume_up: "XF86AudioRaiseVolume",
  xf86audiomute: "XF86AudioMute",
  audiomute: "XF86AudioMute",
  mute: "XF86AudioMute",
  volumemute: "XF86AudioMute",
  volume_mute: "XF86AudioMute",
  xf86audioplay: "XF86AudioPlay",
  audioplay: "XF86AudioPlay",
  playpause: "XF86AudioPlay",
  play_pause: "XF86AudioPlay",
  mediaplaypause: "XF86AudioPlay",
  xf86audionext: "XF86AudioNext",
  audionext: "XF86AudioNext",
  medianext: "XF86AudioNext",
  nexttrack: "XF86AudioNext",
  xf86audioprev: "XF86AudioPrev",
  audioprev: "XF86AudioPrev",
  mediaprev: "XF86AudioPrev",
  prevtrack: "XF86AudioPrev",
  previoustrack: "XF86AudioPrev",
  xf86audiostop: "XF86AudioStop",
  audiostop: "XF86AudioStop",
  mediastop: "XF86AudioStop",
  // The numeric keypad: apps and OBS hotkeys tell these apart from the number row.
  ...Object.fromEntries(
    Array.from({ length: 10 }, (_, digit) => [`kp_${digit}`, `numpad${digit}`, `numpad_${digit}`, `keypad${digit}`].map((name) => [name, `KP_${digit}`])).flat(),
  ),
  kp_enter: "KP_Enter",
  numpadenter: "KP_Enter",
  kp_add: "KP_Add",
  numpadadd: "KP_Add",
  numpadplus: "KP_Add",
  kp_subtract: "KP_Subtract",
  numpadsubtract: "KP_Subtract",
  numpadminus: "KP_Subtract",
  kp_multiply: "KP_Multiply",
  numpadmultiply: "KP_Multiply",
  kp_divide: "KP_Divide",
  numpaddivide: "KP_Divide",
  kp_decimal: "KP_Decimal",
  numpaddecimal: "KP_Decimal",
};

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

export function normalizeComputerAction(raw: string | undefined): ComputerActionKind | null {
  const key = squash(raw ?? "");
  return Object.hasOwn(ACTION_ALIASES, key) ? ACTION_ALIASES[key] : null;
}

export function isReadOnlyComputerAction(action: ComputerActionKind | null): boolean {
  return action === "screenshot" || action === "zoom" || action === "windows" || action === "wait-for";
}

const DESKTOP_ONLY_ACTIONS = new Set<ComputerActionKind>([
  "windows",
  "focus-window",
  "switch-workspace",
  "move-window-workspace",
  "toggle-fullscreen",
  "close-window",
]);

function surfaceName(value: string): ComputerSurface | undefined {
  const key = squash(value);
  if (key === "app" || key === "vibeforge") return "app";
  if (key === "browser" || key === "browserdock" || key === "dock") return "browser";
  if (key === "desktop") return "desktop";
  return undefined;
}

export function parseComputerSurface(
  options: string | undefined,
  target?: string,
  action?: ComputerActionKind | string | null,
): ComputerSurface {
  const opt = parseOptions(options).str("surface");
  const explicit = surfaceName(opt ?? "");
  if (explicit) return explicit;
  const kind = typeof action === "string" ? normalizeComputerAction(action) : null;
  if (kind && DESKTOP_ONLY_ACTIONS.has(kind)) return "desktop";
  return surfaceName(target ?? "") ?? "desktop";
}

export type StepCondition = "unchanged" | "failed";

/** Parses optional in-plan conditional guard (`if=unchanged` or `if=failed`) from `step.options`. */
export function stepCondition(options: string | undefined): StepCondition | null {
  const value = parseOptions(options).str("if")?.trim().toLowerCase();
  if (value === "unchanged" || value === "nochange" || value === "no-change") return "unchanged";
  if (value === "failed" || value === "error") return "failed";
  return null;
}

export interface ParsedComputerLabel {
  label: string;
  nth?: number | "last";
  near?: string;
  pos?: "top" | "bottom" | "left" | "right";
}

/** Explicit syntax keeps a mistyped coordinate from being interpreted as a label. */
export function computerLabel(target: string | undefined): string | null {
  const text = /^label:\s*([^\r\n\x00-\x1f]{1,100})$/i.exec(target?.trim() ?? "")?.[1].trim();
  return text || null;
}

/**
 * Parses `label:<text>` (including optional `#2` / `#last` suffix) combined with
 * optional `options` disambiguators (`nth=2`, `near=<anchor>`, `pos=top|bottom|left|right`).
 */
export function parseComputerLabel(target: string | undefined, options?: string): ParsedComputerLabel | null {
  const raw = computerLabel(target);
  if (!raw) return null;
  let label = raw;
  let nth: number | "last" | undefined;
  const hash = /^(.+?)(?<!\s)#([1-9]\d{0,2}|last)$/i.exec(raw);
  if (hash && hash[1].trim()) {
    label = hash[1].trim();
    nth = hash[2].toLowerCase() === "last" ? "last" : Number(hash[2]);
  }
  const opts = parseOptions(options);
  const nthOpt = opts.str("nth")?.trim().toLowerCase();
  if (nthOpt === "last") nth = "last";
  else if (nthOpt && /^[1-9]\d{0,2}$/.test(nthOpt)) nth = Number(nthOpt);
  const near = opts.str("near")?.trim() || undefined;
  const posRaw = opts.str("pos")?.trim().toLowerCase();
  const pos = posRaw === "top" || posRaw === "bottom" || posRaw === "left" || posRaw === "right" ? posRaw : undefined;
  return {
    label,
    ...(nth !== undefined ? { nth } : {}),
    ...(near ? { near } : {}),
    ...(pos ? { pos } : {}),
  };
}

/** Indexed element target (`id:12` or `ref:12`) referencing `[#N]` from the live session's last screenshot. */
export function computerTargetId(target: string | undefined): number | null {
  const m = /^(?:id|ref):\s*#?([1-9]\d{0,3})$/i.exec(target?.trim() ?? "");
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isInteger(id) && id >= 1 && id <= 9999 ? id : null;
}

export function parseComputerCoordinates(raw: string | undefined): { x: number; y: number } | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const m = /^\(?\s*(?:x\s*[:=]\s*)?(\d{1,5})\s*(?:[,;\s×]|x(?=\s*\d))\s*(?:y\s*[:=]\s*)?(\d{1,5})\s*\)?$/i.exec(text);
  if (!m) return null;
  const x = Number(m[1]);
  const y = Number(m[2]);
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 16384 || y < 0 || y > 16384) return null;
  return { x, y };
}

export function parseComputerDrag(raw: string | undefined): { fromX: number; fromY: number; toX: number; toY: number } | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const parts = text.split(/\s*(?:->|=>|to|;)\s*/i);
  if (parts.length !== 2) return null;
  const from = parseComputerCoordinates(parts[0]);
  const to = parseComputerCoordinates(parts[1]);
  if (!from || !to) return null;
  return { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y };
}

export function parseComputerScroll(raw: string | undefined): { direction: "up" | "down" | "left" | "right"; amount: number } | null {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text) return null;
  const m = /^(up|down|left|right)(?:\s+(-?\d{1,3}))?$/.exec(text);
  if (!m) return null;
  const direction = m[1] as "up" | "down" | "left" | "right";
  const rawAmt = m[2] ? Math.abs(Number(m[2])) : 3;
  const amount = Math.max(1, Math.min(20, rawAmt || 3));
  return { direction, amount };
}

export function validateKeyCombo(raw: string | undefined): { modifiers: Array<"ctrl" | "alt" | "shift" | "super">; key: string } | null {
  const text = (raw ?? "").trim();
  if (!text || text.length > 64) return null;
  let tailPlus = false;
  let body = text;
  if (body === "+") {
    tailPlus = true;
    body = "";
  } else if (/(?:\+|\s)\+$/.test(body)) {
    tailPlus = true;
    body = body.slice(0, -1).replace(/[+\s]+$/, "");
  }
  const parts = body ? body.split(/[+\s]+/).filter(Boolean) : [];
  if (tailPlus) parts.push("+");
  if (!parts.length || parts.length > 5) return null;
  const modifiers: Array<"ctrl" | "alt" | "shift" | "super"> = [];
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i].toLowerCase();
    if (!Object.hasOwn(MODIFIER_ALIASES, part)) return null;
    const mod = MODIFIER_ALIASES[part];
    if (!modifiers.includes(mod)) modifiers.push(mod);
  }
  const tail = parts[parts.length - 1];
  const lower = tail.toLowerCase();
  if (Object.hasOwn(NAMED_KEYS, lower)) return { modifiers, key: NAMED_KEYS[lower] };
  if (/^f([1-9]|1\d|2[0-4])$/i.test(tail)) return { modifiers, key: tail.toUpperCase() };
  if (/^[a-z0-9.,/_=+\[\]\\;'`-]$/.test(lower)) return { modifiers, key: lower };
  return null;
}

export function parseComputerWaitMs(raw: string | undefined): number | null {
  const text = (raw ?? "").trim().toLowerCase();
  if (!text) return 500;
  const msMatch = /^(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds?)?$/.exec(text);
  if (!msMatch) return null;
  const num = Number(msMatch[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const ms = msMatch[2] && msMatch[2].startsWith("s") ? Math.round(num * 1000) : Math.round(num);
  return ms <= 10_000 ? ms : null;
}

/** Validates a Hyprland workspace target (`1`..`N` or `special[:name]`), rejecting dispatch injection. */
export function parseComputerWorkspaceSpec(raw: string | undefined): string | null {
  const ws = (raw ?? "").trim();
  return /^(?:[1-9]\d*|special(?::[a-z0-9._-]+)?)$/i.test(ws) ? ws : null;
}

export function hasComputerPoint(target: string | undefined): boolean {
  return Boolean(computerLabel(target) || parseComputerCoordinates(target)) || computerTargetId(target) !== null;
}

export function computerStepIssue(step: { action?: string; target?: string; prompt?: string; options?: string }): StepIssue | null {
  const action = normalizeComputerAction(step.action || step.prompt);
  if (!action) return "prompt";
  const opts = step.options ? parseOptions(step.options) : undefined;
  const surface = opts?.str("surface");
  if (surface !== undefined && !surfaceName(surface)) return "target";
  if (action === "screenshot" || action === "windows" || action === "toggle-fullscreen") return null;
  if (action === "zoom") {
    const spec = (opts?.str("region") || step.prompt || (step.target && !surfaceName(step.target) ? step.target : "") || "center").trim().toLowerCase();
    const named = /^(?:top[-_ ]?left|top[-_ ]?right|bottom[-_ ]?left|bottom[-_ ]?right|center|middle|top|bottom|left|right)$/.test(spec);
    const rect = /^\d+\s*,\s*\d+\s*(?:,| )\s*\d+\s*(?:,|x)\s*\d+$/.test(spec);
    const range = /^\d+\s*,\s*\d+\s*(?:\.\.|->|-|to)\s*\d+\s*,\s*\d+$/.test(spec);
    return named || rect || range ? null : "prompt";
  }
  if (action === "wait-for") {
    const cond = (step.prompt || opts?.str("condition") || opts?.str("for") || step.target || "").trim();
    if (/^change$/i.test(cond) || /^(?:label|window):\s*\S+/i.test(cond)) return null;
    return "prompt";
  }
  if (action === "switch-workspace") {
    if (parseComputerSurface(step.options, step.target, action) !== "desktop") return "target";
    return parseComputerWorkspaceSpec(step.target || step.prompt || opts?.str("workspace")) ? null : "prompt";
  }
  if (action === "focus-window" || action === "close-window") return (step.target || step.prompt || "").trim() ? null : "target";
  if (action === "move-window-workspace") {
    if (!(step.target ?? "").trim()) return "target";
    const ws = parseComputerWorkspaceSpec(step.prompt || parseOptions(step.options).str("workspace"));
    return ws ? null : "prompt";
  }
  // Don't let an invalid explicit target degrade to typing into the current focus
  // or scrolling under the pointer. Bare surface aliases still select a surface.
  if ((action === "type" || (action === "scroll" && step.prompt)) && step.target?.trim() &&
    !surfaceName(step.target) && !hasComputerPoint(step.target)) return "target";
  if (opts && computerLabel(step.target)) {
    if (opts.has("nth") && !/^(?:[1-9]\d{0,2}|last)$/i.test(opts.str("nth")!)) return "target";
    if (opts.has("pos") && !/^(?:top|bottom|left|right)$/i.test(opts.str("pos")!)) return "target";
    if (opts.has("near") && !opts.str("near")) return "target";
  }
  if (action === "click" || action === "double-click" || action === "right-click" || action === "move") {
    return parseComputerCoordinates(step.target || step.prompt) || computerLabel(step.target) || computerTargetId(step.target) !== null ? null : "target";
  }
  if (action === "drag") return parseComputerDrag(step.target || step.prompt) ? null : "target";
  if (action === "scroll") return parseComputerScroll(step.prompt || step.target) ? null : "prompt";
  if (action === "type") {
    const text = step.prompt ?? "";
    return text.length > 0 && text.length <= 2000 && !text.includes("\0") ? null : "prompt";
  }
  if (action === "key") return validateKeyCombo(step.prompt || step.target) ? null : "prompt";
  if (action === "wait") return parseComputerWaitMs(step.prompt || step.target) !== null ? null : "prompt";
  return null;
}

/**
 * VibeForge's own controls that Viby's computer use never presses, types into or sends keys to, in
 * any approval mode and after Go too (H-1): Settings (the approval level among them), Viby's own
 * panel and box (its Go and Cancel), review copies (Apply, Discard), every dialog (a Delete or Trust
 * confirmation), menus (Delete, Discard copy), notices (Undo), terminal panes, and the messages that
 * wait between CLIs (Send, Withdraw, Stop). Viby has steps of its own for these, which show the
 * person what they do and wait for Go where the risk asks for it; only for letting a waiting message
 * through it has none, as that is the person's. A container is marked with `data-viby-off-limits`;
 * terminals, dialogs, menus and notices are known by their own markup.
 */
export const APP_OFF_LIMITS_SELECTOR = '[data-viby-off-limits], .term, .xterm, [aria-modal="true"], [role="menu"], .toasts';

/** Said when a computer step aims at one of those controls. It has a `core.*` key, so the window shows it translated. */
export const OFF_LIMITS_MESSAGE =
  "Viby doesn't press VibeForge's own controls with computer use (Settings, approvals, Apply, Discard or Undo, confirmations, terminals or its own box). Do it yourself, or ask Viby for it as a step of its own.";

/** Whether a computer action presses, types or sends keys: the ones an off-limits control refuses. Pointing and scrolling don't. */
// Windows a command can be typed into: terminal emulators, editors with a terminal panel, and
// VibeForge itself (its terminals). Matched as a word of the window's class.
const TERMINAL_HOSTS =
  /(?:^|[^a-z0-9])(?:alacritty|kitty|foot(?:client)?|ghostty|wezterm|konsole|terminal|terminator|tilix|xterm|u?rxvt|st(?:-256color)?|terminology|sakura|termite|contour|rio|warp|tabby|hyper|console|kgx|blackbox|ptyxis|cool-retro-term|vibeforge|code(?:-oss)?|codium|vscodium|cursor|zed|windsurf|jetbrains-[a-z]+|neovide|emacs|gvim)(?:$|[^a-z0-9])/i;

/** Whether a window may hold a terminal a typed command would run in. Not knowing the window is a yes. */
export function mayHoldTerminal(windowClass: string | undefined): boolean {
  const cls = windowClass?.trim() ?? "";
  return !cls || TERMINAL_HOSTS.test(cls);
}

/** Whether a desktop window is VibeForge's own, whose controls computer use doesn't press (H-1). */
export function isOwnWindow(windowClass: string | undefined): boolean {
  return /^vibeforge$/i.test(windowClass?.trim() ?? "");
}

export function computerActionPresses(action: ComputerActionKind | null): boolean {
  return action === "click" || action === "double-click" || action === "right-click" || action === "drag" || action === "type" || action === "key";
}

/**
 * The window a desktop key step is pressed in, when it names one: `prompt` holds the keys and
 * `target` the window ("F8" in "mistrunner-jam"). A key alone in `target` is the older form.
 */
export function keyStepWindow(step: { action?: string; target?: string; prompt?: string }): string {
  const target = (step.target ?? "").trim();
  if (!target || !validateKeyCombo(step.prompt) || validateKeyCombo(target)) return "";
  return hasComputerPoint(target) ? "" : target;
}

/** A window as the card names it: its title and class when the plan pinned one, else the words the plan used. */
function windowName(asked: string, window?: { title: string; class: string }): string {
  if (!window) return asked;
  const title = window.title.replace(/\s+/g, " ").trim();
  const short = title.length > 60 ? `${title.slice(0, 59)}…` : title;
  return short ? `“${short}” [${window.class}]` : `[${window.class}]`;
}

export function describeComputerStep(step: { action?: string; target?: string; prompt?: string; options?: string; window?: { title: string; class: string } }): string {
  const action = normalizeComputerAction(step.action || step.prompt);
  const surface = parseComputerSurface(step.options, step.target, action);
  if (!action) return step.action || step.prompt || "computer";
  const surfSuffix = surface === "desktop" ? "" : ` · ${surface}`;
  if (action === "screenshot") return `Screenshot${surfSuffix}`;
  if (action === "zoom") {
    const region = (parseOptions(step.options).str("region") || step.prompt || "center").trim();
    return `Zoom ${region}${surfSuffix}`;
  }
  if (action === "windows") return "Desktop windows";
  if (action === "switch-workspace") {
    const ws = (step.target || step.prompt || parseOptions(step.options).str("workspace") || "").trim();
    return `Switch to workspace ${ws}`;
  }
  if (action === "wait-for") {
    const cond = (step.prompt || parseOptions(step.options).str("condition") || step.target || "change").trim();
    return `Wait for ${cond}${surfSuffix}`;
  }
  if (action === "focus-window") return `Focus window ${windowName((step.target || step.prompt || "").trim(), step.window)}`;
  if (action === "move-window-workspace") {
    const ws = (step.prompt || parseOptions(step.options).str("workspace") || "").trim();
    return `Move window ${windowName((step.target ?? "").trim(), step.window)} to workspace ${ws}`;
  }
  if (action === "toggle-fullscreen") {
    const win = windowName((step.target || step.prompt || "").trim(), step.window);
    return win ? `Toggle fullscreen ${win}` : "Toggle fullscreen";
  }
  if (action === "close-window") return `Close window ${windowName((step.target || step.prompt || "").trim(), step.window)}`;
  if (action === "click" || action === "double-click" || action === "right-click" || action === "move") {
    const coords = parseComputerCoordinates(step.target || step.prompt);
    const label = action === "move" ? "Move cursor" : action === "double-click" ? "Double-click" : action === "right-click" ? "Right-click" : "Click";
    const id = computerTargetId(step.target);
    if (id !== null) return `${label} [#${id}]${surfSuffix}`;
    const text = computerLabel(step.target);
    if (text) return `${label} “${text}”${surfSuffix}`;
    return `${label}${coords ? ` (${coords.x}, ${coords.y})` : ""}${surfSuffix}`;
  }
  if (action === "drag") {
    const drag = parseComputerDrag(step.target || step.prompt);
    return `Drag${drag ? ` (${drag.fromX},${drag.fromY} → ${drag.toX},${drag.toY})` : ""}${surfSuffix}`;
  }
  if (action === "scroll") return `Scroll ${(step.prompt || step.target || "").trim()}${surfSuffix}`;
  if (action === "type") {
    const text = (step.prompt ?? "").replace(/\s+/g, " ").trim();
    const preview = text.length > 36 ? `${text.slice(0, 35)}…` : text;
    const id = computerTargetId(step.target);
    const lbl = computerLabel(step.target);
    const into = id !== null ? ` in [#${id}]` : lbl ? ` in “${lbl}”` : "";
    return `Type "${preview}"${into}${surfSuffix}`;
  }
  if (action === "key") {
    const window = keyStepWindow(step);
    return `Key ${(step.prompt || step.target || "").trim()}${window ? ` in ${windowName(window, step.window)}` : ""}${surfSuffix}`;
  }
  return `Wait ${(step.prompt || step.target || "500ms").trim()}`;
}

/** Which of a place's grants an action needs: seeing it, the pointer, or the keyboard. `null` for waiting. */
export type ComputerGrantKind = "see" | "pointer" | "keys";

export function computerGrantFor(action: ComputerActionKind): ComputerGrantKind | null {
  if (action === "screenshot" || action === "zoom" || action === "windows" || action === "wait-for") return "see";
  if (action === "type" || action === "key") return "keys";
  if (action === "wait") return null;
  return "pointer";
}

/**
 * All grants required at runtime for a computer step: e.g. `type` targeting a labeled control
 * requires `keys` (typing), `pointer` (click-to-focus), and `see` (live label lookup).
 */
export function computerGrantsFor(
  action: ComputerActionKind,
  target?: string,
  surface: ComputerSurface = "desktop",
  prompt?: string,
  options?: string,
): ComputerGrantKind[] {
  const grants: ComputerGrantKind[] = [];
  const add = (grant: ComputerGrantKind | null) => {
    if (grant && !grants.includes(grant)) grants.push(grant);
  };
  add(computerGrantFor(action));
  const hasLabel = Boolean(computerLabel(target));
  if (action === "type" && hasComputerPoint(target)) add("pointer");
  // A key in a named window: where it can't be sent there, that window is focused first.
  if (action === "key" && surface === "desktop" && keyStepWindow({ target, prompt })) add("pointer");
  // Electron rechecks the live DOM before using an indexed control from a prior screenshot.
  if (hasLabel || (surface !== "desktop" && computerTargetId(target) !== null)) add("see");
  if (action === "scroll" && /^label:\s*.+$/i.test(parseOptions(options).str("until") ?? "")) add("see");
  return grants;
}

export type ComputerUsePace = "fastest" | "balanced" | "careful";

/** The person's computer-use settings, as Settings → Computer use keeps them. */
export interface ComputerUseGrants {
  on: boolean;
  app: Record<ComputerGrantKind, boolean>;
  browser: Record<ComputerGrantKind, boolean>;
  desktop: Record<ComputerGrantKind, boolean>;
  pace?: ComputerUsePace;
  pauseOnMouseMove?: boolean;
  highlightActions?: boolean;
}

// The grid's own labels in Settings → Computer use, so the message names the switch to turn on.
// Each has a `core.*` key, and the window shows the message in the person's language.
const SURFACE_LABELS: Record<ComputerSurface, string> = { app: "VibeForge's window", browser: "Browser", desktop: "Whole desktop" };
const GRANT_LABELS: Record<ComputerGrantKind, string> = { see: "See", pointer: "Click and scroll", keys: "Type and press keys" };

/**
 * Why Viby may not do this, or null when it may. Only a person turns these on, in Settings →
 * Computer use (unless the person opted into full Viby self-control in Settings → Viby).
 */
export function computerUseBlocked(grants: ComputerUseGrants | undefined, surface: ComputerSurface, grant: ComputerGrantKind | null): string | null {
  if (!grants?.on) return "Computer use is off. A person can turn it on in Settings → Computer use.";
  if (grant && !grants[surface][grant]) {
    return `Viby isn't allowed to do that. In Settings → Computer use, a person can turn on "${GRANT_LABELS[grant]}" for "${SURFACE_LABELS[surface]}".`;
  }
  return null;
}

/** One line for the planner: what it may do on the screen right now. */
export function describeComputerGrants(grants: ComputerUseGrants | undefined, fullControl = false): string {
  const place = (surface: ComputerSurface) => {
    const g = grants![surface];
    const allowed = [g.see ? "see" : "", g.pointer ? "click/scroll" : "", g.keys ? "type/keys" : ""].filter(Boolean);
    return `${surface}: ${allowed.length ? allowed.join(", ") : "nothing"}`;
  };
  if (fullControl) {
    const cuSummary = grants?.on ? `${place("app")}; ${place("browser")}; ${place("desktop")}` : "OFF";
    const prefs = grants ? ` (pace=${grants.pace ?? "balanced"}, pauseOnMouseMove=${grants.pauseOnMouseMove === false ? "off" : "on"}, highlightActions=${grants.highlightActions === false ? "off" : "on"})` : "";
    return `Full Viby self-control: ON (explicitly enabled by the person). You may change your own settings (including approval mode, planner, Antigravity), Computer use switches and preferences, Security & privacy settings (except passcodes/tokens/keyring/audit deletion), and Remote Screen. Computer use right now: ${cuSummary}${prefs}. You may also click, scroll, type, and press keys anywhere in VibeForge's own window.`;
  }
  if (!grants?.on) {
    return "Computer use: OFF. Don't plan `computer` steps or screen/windows/app-ui/browser-ui inspects; if the person asks for one, say a person can turn it on in Settings → Computer use. You can't change this setting yourself.";
  }
  const own = grants.app.pointer || grants.app.keys ? " In VibeForge's own window, Settings, your own panel and box, Apply/Discard, dialogs, menus, notices and terminals are off-limits: use a step of yours for those." : "";
  return `Computer use allowed by the person (only they change it, in Settings → Computer use; you can't): ${place("app")}; ${place("browser")}; ${place("desktop")}. Plan only what is allowed; if they ask for more, say where they can allow it.${own}`;
}
