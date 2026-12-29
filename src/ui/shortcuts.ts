import { dictateKeysLabel, type DictateKeys } from "../shared/dictation.js";
import type { Key } from "./i18n/index.js";

// Every keyboard shortcut, and the few mouse gestures the shortcut sheet lists, in one place. The
// window's handlers (App, Code), the overlay stack's Escape, what a terminal lets through to the
// window, the other key handlers and the shortcut sheet all read it, so a shortcut added here is
// on the sheet and reaches through terminals without a second list to keep in step.

/** A key and the modifiers it needs. A modifier left out may be up or down. */
export interface Chord {
  /** `event.key`, any case; a pattern for a range of keys or when case matters. */
  readonly key?: string | RegExp;
  /** `event.code`, the key's place on the keyboard: for keys whose character moves with the layout. */
  readonly code?: string | RegExp;
  readonly ctrl?: boolean;
  readonly shift?: boolean;
  readonly alt?: boolean;
  readonly meta?: boolean;
}

/** Whose listener acts on it. */
export type ShortcutScope =
  /** The window, in any view, with menus and dialogs open too (App.tsx). */
  | "app"
  /** Code, while it is on screen (views/code/useCodeShortcuts.ts). */
  | "code"
  /** The overlay stack: menus, sheets, dialogs, the switcher (overlays.ts). */
  | "overlay"
  /** A terminal itself (components/Terminal.tsx, terminal-keys.ts). */
  | "terminal"
  /** Dictation, ahead of everything else (voice.tsx). */
  | "voice"
  /** The Runs view. */
  | "runs"
  /** An open editor: an agent, skill, task or routine. */
  | "form"
  /** A message with an Undo button (state.tsx). */
  | "toast"
  /** A list panel with a row focused (components/SidePanel.tsx). */
  | "list"
  /** The welcome tour, while it is up (components/Tour.tsx). */
  | "tour"
  /** Go to anything, while it is open (components/Switcher.tsx). */
  | "switcher"
  /** Code's workspace list, with a workspace focused (views/code/WorkspaceList.tsx). */
  | "workspaceList"
  /** The dedicated Browser view (views/Browser.tsx). */
  | "browser";

export interface Shortcut {
  /** How the handlers and the tests name it. */
  readonly id: string;
  /** Its keycaps for the sheet and tooltips, joined with "+". */
  readonly keys?: string;
  /** A mouse gesture instead of keys, said in words. */
  readonly gesture?: Key;
  /** What it does, on the sheet. */
  readonly label: Key;
  /** Its heading on the sheet. Headings come in the order they first appear here. */
  readonly group: Key;
  readonly scope: ShortcutScope;
  /**
   * When it waits: never (navigation works over menus and dialogs), while a menu or dialog is open,
   * or while you type in a box or a terminal (its handler looks at what has focus).
   */
  readonly paused: "never" | "overlay" | "typing";
  /** Holding the keys is one press, not one per repeat. */
  readonly once?: boolean;
  /** The key events it is. Left out on a gesture, and on a row that tells what the same keys do elsewhere. */
  readonly chord?: Chord;
  /**
   * In a terminal: "window" when the terminal lets it through to the window instead of giving it
   * to the program, "first" when a listener takes it before the terminal sees it, "own" when the
   * terminal acts on it itself. Left out, the program in the terminal gets it.
   */
  readonly terminal?: "window" | "first" | "own";
  /** What else a "window" shortcut needs inside a terminal, where the program keeps the rest: plain Ctrl+K is its kill-line. */
  readonly inTerminal?: Chord;
  /** Left off the sheet: keys that work only inside one guide, which shows them itself. */
  readonly offSheet?: true;
}

const ctrlShift = (key: string): Chord => ({ ctrl: true, shift: true, alt: false, key });

const LIST = [
  // ---------------------------------------------------------------- anywhere
  { id: "app.switcher", keys: "Ctrl+K", label: "shortcuts.switcher", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { ctrl: true, alt: false, key: "k" }, terminal: "window", inTerminal: { shift: true } },
  { id: "app.orchestrator", keys: "Ctrl+Shift+O", label: "shortcuts.orchestrator", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: ctrlShift("o"), terminal: "window" },
  { id: "app.views", keys: "Ctrl+1…9", label: "shortcuts.switchViews", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { ctrl: true, alt: false, shift: false, key: /^[1-9]$/ }, terminal: "window" },
  // By the key's place, so Alt+1 is Alt+1 on a layout where that key types something else.
  { id: "app.workspaces", keys: "Alt+1…9", label: "shortcuts.workspaces", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { alt: true, ctrl: false, shift: false, code: /^Digit[1-9]$/ }, terminal: "window" },
  { id: "app.settings", keys: "Ctrl+,", label: "shortcuts.settings", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { ctrl: true, alt: false, key: "," }, terminal: "window" },
  // In a terminal Alt+←/→ move by words, so they stay the program's.
  { id: "app.back", keys: "Alt+←", label: "shortcuts.back", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { alt: true, key: "ArrowLeft" } },
  { id: "app.forward", keys: "Alt+→", label: "shortcuts.forward", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { alt: true, key: "ArrowRight" } },
  { id: "app.sideButtons", gesture: "shortcuts.sideButtons", label: "shortcuts.backForward", group: "shortcuts.anywhere", scope: "app", paused: "never" },
  { id: "list.move", keys: "↑/↓", label: "shortcuts.listMove", group: "shortcuts.anywhere", scope: "list", paused: "never", chord: { ctrl: false, shift: false, alt: false, meta: false, key: /^(ArrowUp|ArrowDown|Home|End)$/ } },
  // Inside Go to anything, as well as ↑/↓: the keys a terminal or Emacs user reaches for.
  { id: "switcher.next", keys: "Ctrl+N", label: "shortcuts.switcherNext", group: "shortcuts.anywhere", scope: "switcher", paused: "never", chord: { ctrl: true, shift: false, alt: false, key: "n" } },
  { id: "switcher.prev", keys: "Ctrl+P", label: "shortcuts.switcherPrev", group: "shortcuts.anywhere", scope: "switcher", paused: "never", chord: { ctrl: true, shift: false, alt: false, key: "p" } },
  { id: "app.panel", keys: "Ctrl+Shift+B", label: "shortcuts.panel", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { ctrl: true, shift: true, key: "b" }, terminal: "window", inTerminal: { alt: false } },
  { id: "app.lock", keys: "Ctrl+Alt+L", label: "shortcuts.lockNow", group: "shortcuts.anywhere", scope: "app", paused: "never", once: true, chord: { ctrl: true, alt: true, shift: false, meta: false, key: "l" }, terminal: "window" },
  { id: "app.privacy", keys: "Ctrl+Shift+P", label: "shortcuts.privacyMode", group: "shortcuts.anywhere", scope: "app", paused: "never", once: true, chord: { ctrl: true, shift: true, alt: false, meta: false, key: "p" }, terminal: "window" },
  { id: "app.lockdown", keys: "Ctrl+Shift+X", label: "shortcuts.lockdown", group: "shortcuts.anywhere", scope: "app", paused: "never", once: true, chord: { ctrl: true, shift: true, alt: false, meta: false, key: "x" }, terminal: "window" },
  { id: "app.shortcuts", keys: "Ctrl+Shift+/", label: "shortcuts.list", group: "shortcuts.anywhere", scope: "app", paused: "never", chord: { ctrl: true, shift: true, code: "Slash" }, terminal: "window", inTerminal: { alt: false } },
  { id: "overlay.close", keys: "Esc", label: "shortcuts.closeDialog", group: "shortcuts.anywhere", scope: "overlay", paused: "never", chord: { key: "Escape" } },
  // A terminal sends the same byte for Shift+Esc as for Esc, so no CLI waits for it.
  { id: "overlay.closeFromTerminal", keys: "Shift+Esc", label: "shortcuts.closeFromTerminal", group: "shortcuts.anywhere", scope: "overlay", paused: "never", chord: { key: "Escape", shift: true }, terminal: "first" },

  // ---------------------------------------------------------------- Code
  { id: "code.splitRight", keys: "Ctrl+Shift+D", label: "shortcuts.splitRight", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: ctrlShift("d"), terminal: "window" },
  { id: "code.splitDown", keys: "Ctrl+Shift+E", label: "shortcuts.splitDown", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: ctrlShift("e"), terminal: "window" },
  { id: "code.close", keys: "Ctrl+Shift+W", label: "shortcuts.closePane", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: ctrlShift("w"), terminal: "window" },
  { id: "code.maximize", keys: "Ctrl+Shift+M", label: "shortcuts.maximize", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: ctrlShift("m"), terminal: "window" },
  { id: "code.prevPane", keys: "Ctrl+Shift+[", label: "shortcuts.prevPane", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: { ctrl: true, shift: true, alt: false, meta: false, code: "BracketLeft" }, terminal: "window" },
  { id: "code.nextPane", keys: "Ctrl+Shift+]", label: "shortcuts.nextPane", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: { ctrl: true, shift: true, alt: false, meta: false, code: "BracketRight" }, terminal: "window" },
  { id: "code.focusPane", keys: "Ctrl+Shift+←/→/↑/↓", label: "shortcuts.focusPane", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: { ctrl: true, shift: true, alt: false, meta: false, key: /^Arrow(Left|Right|Up|Down)$/ }, terminal: "window" },
  { id: "code.quickFile", keys: "Ctrl+P", label: "shortcuts.quickFile", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: { ctrl: true, shift: false, meta: false, key: "p" }, terminal: "window", inTerminal: { alt: true } },
  { id: "code.viewer", keys: "Ctrl+Alt+V", label: "shortcuts.viewer", group: "shortcuts.code", scope: "code", paused: "overlay", once: true, chord: { ctrl: true, alt: true, shift: false, meta: false, key: "v" }, terminal: "window" },
  { id: "code.maximizeTitle", gesture: "shortcuts.doubleClick", label: "shortcuts.maximizeTitle", group: "shortcuts.code", scope: "code", paused: "never" },
  { id: "code.movePane", gesture: "shortcuts.drag", label: "shortcuts.movePane", group: "shortcuts.code", scope: "code", paused: "never" },
  { id: "code.moveWorkspace", gesture: "shortcuts.drag", label: "shortcuts.moveWorkspace", group: "shortcuts.code", scope: "code", paused: "never" },
  { id: "code.sideBySide", gesture: "shortcuts.ctrlClick", label: "shortcuts.sideBySide", group: "shortcuts.code", scope: "workspaceList", paused: "never" },
  { id: "code.renameWorkspace", gesture: "shortcuts.doubleClick", label: "shortcuts.renameWorkspace", group: "shortcuts.code", scope: "code", paused: "never" },
  { id: "workspace.rename", keys: "F2", label: "shortcuts.renameFocusedWorkspace", group: "shortcuts.code", scope: "workspaceList", paused: "never", chord: { ctrl: false, alt: false, shift: false, key: "F2" } },

  // ---------------------------------------------------------------- terminals
  { id: "terminal.copy", keys: "Ctrl+C", label: "shortcuts.copy", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, shift: false, alt: false, meta: false, key: "c" }, terminal: "own" },
  { id: "terminal.paste", keys: "Ctrl+V", label: "shortcuts.paste", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, shift: false, alt: false, meta: false, key: "v" }, terminal: "own" },
  // What Ctrl+C does with nothing selected: the copy above lets it go to the program.
  { id: "terminal.interrupt", keys: "Ctrl+C", label: "shortcuts.interrupt", group: "shortcuts.terminals", scope: "terminal", paused: "never" },
  { id: "terminal.drop", gesture: "shortcuts.dropFile", label: "shortcuts.drop", group: "shortcuts.terminals", scope: "terminal", paused: "never" },
  { id: "terminal.write", keys: "Ctrl+Shift+Enter", label: "shortcuts.write", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, shift: true, alt: false, key: "Enter" }, terminal: "own" },
  { id: "terminal.find", keys: "Ctrl+Shift+F", label: "shortcuts.findTerminal", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: ctrlShift("f"), terminal: "own" },
  { id: "terminal.prevPrompt", keys: "Ctrl+Alt+↑", label: "shortcuts.prevPrompt", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, alt: true, shift: false, meta: false, key: "ArrowUp" }, terminal: "own" },
  { id: "terminal.nextPrompt", keys: "Ctrl+Alt+↓", label: "shortcuts.nextPrompt", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, alt: true, shift: false, meta: false, key: "ArrowDown" }, terminal: "own" },
  { id: "terminal.zoomIn", keys: "Ctrl+=", label: "shortcuts.terminalZoomIn", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, alt: false, meta: false, code: "Equal" }, terminal: "own" },
  { id: "terminal.zoomOut", keys: "Ctrl+-", label: "shortcuts.terminalZoomOut", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, alt: false, meta: false, code: "Minus" }, terminal: "own" },
  { id: "terminal.zoomReset", keys: "Ctrl+0", label: "shortcuts.terminalZoomReset", group: "shortcuts.terminals", scope: "terminal", paused: "never", chord: { ctrl: true, shift: false, alt: false, meta: false, code: "Digit0" }, terminal: "own" },

  // ---------------------------------------------------------------- voice
  { id: "voice.dictate", keys: "Ctrl+Shift+Space", label: "shortcuts.dictate", group: "shortcuts.voice", scope: "voice", paused: "never", chord: { ctrl: true, shift: true, alt: false, meta: false, code: "Space" }, terminal: "first" },
  // With Shift, so a terminal's own Ctrl+L (clear the screen) stays the program's.
  { id: "app.call", keys: "Ctrl+Shift+L", label: "shortcuts.call", group: "shortcuts.voice", scope: "app", paused: "never", once: true, chord: ctrlShift("l"), terminal: "window" },
  { id: "voice.cancel", keys: "Esc", label: "shortcuts.dictateCancel", group: "shortcuts.voice", scope: "voice", paused: "never", chord: { key: "Escape" }, terminal: "first" },

  // ---------------------------------------------------------------- editing
  { id: "form.save", keys: "Ctrl+S", label: "shortcuts.save", group: "shortcuts.editing", scope: "form", paused: "never", chord: { ctrl: true, key: "s" } },
  { id: "toast.undo", keys: "Ctrl+Z", label: "shortcuts.undo", group: "shortcuts.editing", scope: "toast", paused: "typing", chord: { ctrl: true, shift: false, alt: false, meta: false, key: "z" } },
  { id: "app.devtools", keys: "Ctrl+Shift+I", label: "shortcuts.devtools", group: "shortcuts.editing", scope: "app", paused: "never", chord: { ctrl: true, shift: true, key: "i" }, terminal: "window", inTerminal: { alt: false } },

  // ---------------------------------------------------------------- runs
  { id: "runs.next", keys: "J", label: "shortcuts.nextRun", group: "shortcuts.runs", scope: "runs", paused: "typing", chord: { ctrl: false, shift: false, alt: false, meta: false, key: /^j$/ } },
  { id: "runs.prev", keys: "K", label: "shortcuts.prevRun", group: "shortcuts.runs", scope: "runs", paused: "typing", chord: { ctrl: false, shift: false, alt: false, meta: false, key: /^k$/ } },

  // ---------------------------------------------------------------- browser
  // Handled directly inside BrowserView and AppBrowser's before-input-event so they never capture terminal keys.
  { id: "browser.newTab", keys: "Ctrl+T", label: "shortcuts.browserNewTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.closeTab", keys: "Ctrl+W", label: "shortcuts.browserCloseTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.focusUrl", keys: "Ctrl+L", label: "shortcuts.browserFocusUrl", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.find", keys: "Ctrl+F", label: "shortcuts.browserFind", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.reload", keys: "Ctrl+R", label: "shortcuts.browserReload", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.nextTab", keys: "Ctrl+Tab", label: "shortcuts.browserNextTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.prevTab", keys: "Ctrl+Shift+Tab", label: "shortcuts.browserPrevTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.zoomIn", keys: "Ctrl+=", label: "shortcuts.browserZoomIn", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.zoomOut", keys: "Ctrl+-", label: "shortcuts.browserZoomOut", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.zoomReset", keys: "Ctrl+0", label: "shortcuts.browserZoomReset", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.bookmark", keys: "Ctrl+D", label: "shortcuts.browserBookmark", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.history", keys: "Ctrl+H", label: "shortcuts.browserHistory", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.downloads", keys: "Ctrl+J", label: "shortcuts.browserDownloads", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.back", keys: "Alt+←", label: "shortcuts.browserBack", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.forward", keys: "Alt+→", label: "shortcuts.browserForward", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.hardReload", keys: "Ctrl+Shift+R", label: "browser.hardReload", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.reopenTab", keys: "Ctrl+Shift+T", label: "browser.reopenTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.tabSearch", keys: "Ctrl+Shift+A", label: "browser.tabSearch", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.bookmarksBar", keys: "Ctrl+Alt+B", label: "browser.showBookmarksBar", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.tabPlace", keys: "Alt+1…9", label: "shortcuts.browserTabPlace", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.moveTab", keys: "Ctrl+Shift+PgUp/PgDn", label: "shortcuts.browserMoveTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.openInTab", keys: "Alt+Enter", label: "shortcuts.browserOpenInTab", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.findNext", keys: "F3", label: "browser.findNext", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.print", keys: "Ctrl+P", label: "browser.print", group: "shortcuts.browser", scope: "browser", paused: "overlay" },
  { id: "browser.devtools", keys: "F12", label: "dock.devtools", group: "shortcuts.browser", scope: "browser", paused: "overlay" },

  // ---------------------------------------------------------------- the tour's own, while it is up
  { id: "tour.back", keys: "←", label: "common.back", group: "shortcuts.anywhere", scope: "tour", paused: "never", chord: { key: "ArrowLeft" }, offSheet: true },
  { id: "tour.next", keys: "→", label: "common.next", group: "shortcuts.anywhere", scope: "tour", paused: "never", chord: { key: /^(ArrowRight|Enter)$/ }, offSheet: true },
] as const satisfies readonly Shortcut[];

type Entry = (typeof LIST)[number];
export type ShortcutId = Entry["id"];
/** The keyed shortcuts a scope's handler acts on. */
export type ShortcutIdIn<S extends ShortcutScope> = Extract<Entry, { scope: S; chord: object }>["id"];

export const SHORTCUTS: readonly Shortcut[] = LIST;
const BY_ID = new Map<string, Shortcut>(SHORTCUTS.map((shortcut) => [shortcut.id, shortcut]));

/** Shortcuts whose keys Settings changed: only dictation's, for now (Settings → Voice). */
const CHANGED = new Map<string, Shortcut>();

/** The registry as it stands, with the keys Settings changed. */
function current(): readonly Shortcut[] {
  return CHANGED.size ? SHORTCUTS.map((item) => CHANGED.get(item.id) ?? item) : SHORTCUTS;
}

/** Dictation's keys from Settings → Voice. Held, they dictate; the sheet and the tooltips show them. */
export function setDictateKeys(keys: DictateKeys): void {
  const base = BY_ID.get("voice.dictate") as Shortcut;
  CHANGED.set("voice.dictate", { ...base, keys: dictateKeysLabel(keys), chord: { ctrl: keys.ctrl, shift: keys.shift, alt: keys.alt, meta: keys.meta, code: keys.code } });
}

/** The other keyed shortcuts this key event already is, which dictating on it would take from them. */
export function dictateClashes(event: KeyLike): ShortcutId[] {
  return shortcutsFor(event).filter((id) => id !== "voice.dictate" && id !== "voice.cancel");
}

/** What a shortcut does, for saying what a key is already for. */
export function shortcutLabel(id: ShortcutId): Key {
  return entry(id).label;
}

/** A key event as the matchers read it; the overlay stack's tests hand in only some of it. */
export interface KeyLike {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
}

function same(want: string | RegExp, got: string | undefined): boolean {
  return typeof want === "string" ? (got ?? "").toLowerCase() === want.toLowerCase() : want.test(got ?? "");
}

function pressed(chord: Chord, event: KeyLike): boolean {
  if (chord.ctrl !== undefined && Boolean(event.ctrlKey) !== chord.ctrl) return false;
  if (chord.shift !== undefined && Boolean(event.shiftKey) !== chord.shift) return false;
  if (chord.alt !== undefined && Boolean(event.altKey) !== chord.alt) return false;
  if (chord.meta !== undefined && Boolean(event.metaKey) !== chord.meta) return false;
  if (chord.key !== undefined && !same(chord.key, event.key)) return false;
  if (chord.code !== undefined && !same(chord.code, event.code)) return false;
  return true;
}

function entry(id: ShortcutId): Shortcut {
  return CHANGED.get(id) ?? (BY_ID.get(id) as Shortcut);
}

/** Whether a key event is this shortcut's keys. */
export function isShortcut(id: ShortcutId, event: KeyLike): boolean {
  const chord = entry(id).chord;
  return Boolean(chord && pressed(chord, event));
}

/** Its keycaps, for a tooltip or a hint: "Ctrl+Shift+D". */
export function shortcutKeys(id: ShortcutId): string {
  return entry(id).keys ?? "";
}

/** One of a numbered shortcut's keys: the third view is "Ctrl+3". */
export function numberedKeys(id: "app.views" | "app.workspaces", number: number): string {
  return shortcutKeys(id).replace("1…9", String(number));
}

/** Every keyed shortcut a key event is, in the registry's order. */
export function shortcutsFor(event: KeyLike): ShortcutId[] {
  return current().filter((item) => item.chord && pressed(item.chord, event)).map((item) => item.id as ShortcutId);
}

/** Whether a terminal hands this key to the window instead of the program in it. */
export function reachesWindow(event: KeyLike): boolean {
  return current().some((item) => item.terminal === "window" && item.chord && pressed({ ...item.chord, ...item.inTerminal }, event));
}

/** What a shortcut does. Returning false says it doesn't apply just now: the key then goes on as if it weren't one. */
export type ShortcutAction = (event: KeyboardEvent) => unknown;

/**
 * Runs the first of `actions` whose keys these are, tried in the order they are listed, and takes
 * the key (preventDefault). One that waits under a menu or dialog does nothing while
 * `overlayOpen()` says one is open, and leaves the key alone; one held down runs once.
 */
export function runShortcut(
  event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "shiftKey" | "altKey" | "metaKey" | "repeat" | "preventDefault">,
  actions: Partial<Record<ShortcutId, ShortcutAction>>,
  overlayOpen: () => boolean,
): boolean {
  for (const [id, action] of Object.entries(actions) as Array<[ShortcutId, ShortcutAction | undefined]>) {
    const item = entry(id);
    if (!action || !item.chord || !pressed(item.chord, event)) continue;
    if (item.paused === "overlay" && overlayOpen()) return false;
    if (!(item.once && event.repeat) && action(event as KeyboardEvent) === false) return false;
    event.preventDefault();
    return true;
  }
  return false;
}

/** The shortcut sheet's sections: each heading with its rows, keys or a gesture, in the registry's order. */
export function shortcutSheet(): Array<{ group: Key; rows: Array<{ id: ShortcutId; keys?: string; gesture?: Key; text: Key }> }> {
  const sections = new Map<Key, Array<{ id: ShortcutId; keys?: string; gesture?: Key; text: Key }>>();
  for (const item of current()) {
    if (item.offSheet) continue;
    const rows = sections.get(item.group) ?? [];
    rows.push({ id: item.id as ShortcutId, keys: item.keys, gesture: item.gesture, text: item.label });
    sections.set(item.group, rows);
  }
  return [...sections].map(([group, rows]) => ({ group, rows }));
}
