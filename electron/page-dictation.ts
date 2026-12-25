import type { WebContents } from "electron";
import type { DictateKeys } from "../src/shared/dictation.js";
import type { PageDictate } from "../src/shared/api.js";

// Dictating into a web page, in the Browser or Code's side browser. A page is its own process with
// its own keys and mouse, so the press that starts dictation is caught here and handed to the
// window, which runs dictation; the words come back to the field they were meant for.

export interface PageDictationPolicy {
  keys: () => DictateKeys;
  /** Whether the middle mouse button dictates. The side buttons go back and forward on a page. */
  middle: () => boolean;
  /** Whether something is being recorded, so Esc on the page drops it. */
  recording: () => boolean;
  /** Gives the window the keyboard: Chromium tells nobody of a key's release after its press was taken from a page, so the hold is watched there. */
  takeKeys: () => void;
  send: (event: PageDictate) => void;
}

/**
 * Looks for the field in use: the one under the pointer (which then gets the focus, as a click would
 * do), else the one that has it. Passwords are left alone. Null when there is none; else whether it
 * is a one-line box and whether a space belongs before more words.
 */
const fieldScript = (point: { x: number; y: number } | null) => `(() => {
  const typed = (el) => !!el && (el.isContentEditable || (!el.disabled && !el.readOnly && (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && /^(?:text|search|url|email|tel|number)$/.test(el.type)))));
  const point = ${JSON.stringify(point)};
  if (point) {
    let el = document.elementFromPoint(point.x, point.y);
    for (let inner = el; inner?.shadowRoot; ) {
      inner = inner.shadowRoot.elementFromPoint(point.x, point.y);
      if (!inner || inner === el) break;
      el = inner;
    }
    const field = el?.isContentEditable ? el.closest("[contenteditable]:not([contenteditable='false'])") : el?.closest("input, textarea, label")?.control ?? el?.closest("input, textarea");
    if (typed(field)) field.focus();
  }
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (!typed(el)) return null;
  let before = "";
  try {
    before = el.isContentEditable ? (getSelection()?.focusNode?.textContent ?? "").slice(0, getSelection()?.focusOffset ?? 0) : el.value.slice(0, el.selectionStart ?? el.value.length);
  } catch {}
  return { line: el.tagName === "INPUT", space: /\\S$/.test(before) };
})()`;

const LOOK_MS = 400;

async function lookForField(contents: WebContents, point: { x: number; y: number } | null): Promise<{ line: boolean; space: boolean } | null> {
  const run = (async () => {
    const found = await contents.executeJavaScript(fieldScript(point), true);
    if (found) return found as { line: boolean; space: boolean };
    // A box inside an embedded page has its focus there.
    const frame = contents.focusedFrame;
    return frame && frame !== contents.mainFrame ? ((await frame.executeJavaScript(fieldScript(null), true)) as { line: boolean; space: boolean } | null) : null;
  })().catch(() => null);
  // A page too busy to answer isn't waited for: the words then go where they usually would.
  return Promise.race([run, new Promise<null>((resolve) => setTimeout(() => resolve(null), LOOK_MS))]);
}

export class PageDictation {
  /** The page whose field was in use when dictation began. */
  private aimed: WebContents | null = null;
  /** Presses are told in order, though finding the field takes a moment. */
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly policy: PageDictationPolicy) {}

  /** Listens on one page. `hovered` is the link under the pointer, "" for none. */
  attach(contents: WebContents, hovered: () => string): void {
    let holdingButton = false;
    contents.on("before-mouse-event", (event, mouse) => {
      if (mouse.button !== "middle" || (mouse.type !== "mouseDown" && mouse.type !== "mouseUp")) return;
      if (mouse.type === "mouseDown") {
        // On a link the middle button opens it in a new tab, as in any browser.
        if (!this.policy.middle() || hovered()) return;
        event.preventDefault();
        holdingButton = true;
        const zoom = contents.getZoomFactor?.() || 1;
        this.press(contents, "mouse", { x: mouse.x / zoom, y: mouse.y / zoom });
      } else if (holdingButton) {
        event.preventDefault();
        holdingButton = false;
        this.tell("mouse", "up");
      }
    });
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown") return;
      if (input.key === "Escape" && this.policy.recording()) {
        event.preventDefault();
        this.tell("keys", "cancel");
        return;
      }
      const keys = this.policy.keys();
      if (input.code !== keys.code || input.control !== keys.ctrl || input.shift !== keys.shift || input.alt !== keys.alt || input.meta !== keys.meta) return;
      event.preventDefault();
      if (input.isAutoRepeat) return;
      this.press(contents, "keys", null);
      this.policy.takeKeys();
    });
  }

  private press(contents: WebContents, via: PageDictate["via"], point: { x: number; y: number } | null): void {
    const at = Date.now();
    // The press that ends a recording doesn't look for a new place for it.
    if (this.policy.recording()) {
      this.tell(via, "down");
      return;
    }
    this.queue = this.queue.then(async () => {
      const field = await lookForField(contents, point);
      this.aimed = field ? contents : null;
      let site = "";
      try {
        site = new URL(contents.getURL()).hostname.replace(/^www\./, "");
      } catch {
        /* a page without an address */
      }
      this.policy.send({ via, type: "down", field: field ? site || "…" : null, at });
    });
  }

  private tell(via: PageDictate["via"], type: PageDictate["type"]): void {
    const at = Date.now();
    this.queue = this.queue.then(() => this.policy.send({ via, type, field: null, at }));
  }

  /**
   * Types the words where the cursor is on the page they were meant for. False when no field there
   * takes them any more. With no words (nothing was heard), the page only gets the keyboard back.
   */
  async insert(text: string): Promise<boolean> {
    const contents = this.aimed;
    if (!contents || contents.isDestroyed()) return false;
    if (!text.trim()) {
      contents.focus();
      return true;
    }
    const field = await lookForField(contents, null);
    if (!field) return false;
    contents.focus();
    // Speech ends in a full stop; a search box or an address doesn't want one.
    const words = field.line ? text.replace(/\s+/g, " ").replace(/[.。]\s*$/, "") : text;
    await contents.insertText(field.space ? ` ${words}` : words);
    return true;
  }
}
