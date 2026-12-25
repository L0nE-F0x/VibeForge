import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageDictation } from "../../electron/page-dictation.js";
import type { PageDictate } from "../../src/shared/api.js";
import { DEFAULT_DICTATE_KEYS } from "../../src/shared/dictation.js";

class Page extends EventEmitter {
  field: { line: boolean; space: boolean } | null = { line: true, space: false };
  gone = false;
  mainFrame = {};
  focusedFrame = this.mainFrame;
  focus = vi.fn();
  insertText = vi.fn(async (_text: string) => undefined);
  executeJavaScript = vi.fn(async () => this.field);
  isDestroyed = () => this.gone;
  getURL = () => "https://www.youtube.com/watch";
  key(type: string, over: object = {}) {
    const event = { preventDefault: vi.fn() };
    this.emit("before-input-event", event, { type, key: " ", code: "Space", control: true, shift: true, alt: false, meta: false, isAutoRepeat: false, ...over });
    return event.preventDefault.mock.calls.length > 0;
  }
  mouse(type: string, button = "middle") {
    const event = { preventDefault: vi.fn() };
    this.emit("before-mouse-event", event, { type, button, x: 10, y: 20 });
    return event.preventDefault.mock.calls.length > 0;
  }
}

function setup(over: { middle?: boolean } = {}) {
  const sent: PageDictate[] = [];
  let recording = false;
  let hovered = "";
  const takeKeys = vi.fn();
  const dictation = new PageDictation({ takeKeys, keys: () => DEFAULT_DICTATE_KEYS, middle: () => over.middle ?? true, recording: () => recording, send: (event) => sent.push(event) });
  const page = new Page();
  dictation.attach(page as never, () => hovered);
  return { dictation, page, takeKeys, sent, told: () => sent.map(({ via, type, field }) => [via, type, field]), record: (on: boolean) => (recording = on), hover: (url: string) => (hovered = url) };
}

afterEach(() => vi.useRealTimers());

describe("dictating into a web page", () => {
  it("starts with the middle button over a field, and types the words there without their full stop", async () => {
    const h = setup();
    expect(h.page.mouse("mouseDown")).toBe(true);
    expect(h.page.mouse("mouseUp")).toBe(true);
    await vi.waitFor(() => expect(h.told()).toEqual([["mouse", "down", "youtube.com"], ["mouse", "up", null]]));
    expect(await h.dictation.insert("lofi beats.")).toBe(true);
    expect(h.page.insertText).toHaveBeenCalledWith("lofi beats");
    // In a longer box, after words already there.
    h.page.field = { line: false, space: true };
    await h.dictation.insert("And more.");
    expect(h.page.insertText).toHaveBeenLastCalledWith(" And more.");
  });

  it("leaves the middle button alone on a link, for the other buttons, and when Settings gave it no job", () => {
    const h = setup();
    h.hover("https://a.example/");
    expect(h.page.mouse("mouseDown")).toBe(false);
    h.hover("");
    expect(h.page.mouse("mouseDown", "left")).toBe(false);
    expect(setup({ middle: false }).page.mouse("mouseDown")).toBe(false);
  });

  it("says when no field is in use, and gives the words back when it is gone by then", async () => {
    const h = setup();
    h.page.field = null;
    h.page.mouse("mouseDown");
    await vi.waitFor(() => expect(h.told()).toEqual([["mouse", "down", null]]));
    expect(await h.dictation.insert("words")).toBe(false);
    h.page.field = { line: true, space: false };
    h.page.mouse("mouseDown");
    await vi.waitFor(() => expect(h.sent).toHaveLength(2));
    h.page.gone = true;
    expect(await h.dictation.insert("words")).toBe(false);
  });

  it("hands the keys to the window as they go down, once, and drops it on Esc", async () => {
    const h = setup();
    expect(h.page.key("keyDown")).toBe(true);
    expect(h.page.key("keyDown", { isAutoRepeat: true })).toBe(true);
    expect(h.takeKeys).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(h.told()).toEqual([["keys", "down", "youtube.com"]]));
    expect(h.page.key("keyDown", { shift: false })).toBe(false);

    const esc = { key: "Escape", code: "Escape", control: false, shift: false };
    expect(h.page.key("keyDown", esc)).toBe(false);
    h.record(true);
    expect(h.page.key("keyDown", esc)).toBe(true);
    await vi.waitFor(() => expect(h.told().at(-1)).toEqual(["keys", "cancel", null]));
    // Nothing said: the page has the keyboard again, and nothing is typed.
    expect(await h.dictation.insert("")).toBe(true);
    expect(h.page.focus).toHaveBeenCalled();
    expect(h.page.insertText).not.toHaveBeenCalled();
  });

  it("doesn't wait for a page too busy to answer", async () => {
    vi.useFakeTimers();
    const h = setup();
    h.page.executeJavaScript.mockImplementation(() => new Promise(() => undefined));
    h.page.mouse("mouseDown");
    await vi.advanceTimersByTimeAsync(500);
    expect(h.told()).toEqual([["mouse", "down", null]]);
  });
});
