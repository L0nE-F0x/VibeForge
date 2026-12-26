import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { OVER_PAGE } from "../../src/shared/over-page.js";

vi.mock("electron", () => ({ WebContentsView: class {} }));

const { OverPage } = await import("../../electron/over-page.js");

class FakeContents extends EventEmitter {
  destroyed = false;
  opens: (() => { action: string }) | null = null;
  constructor(private readonly keys: { with: FakeContents | null; saw: (contents: FakeContents) => void }) {
    super();
  }
  isDestroyed = () => this.destroyed;
  setWindowOpenHandler = (handler: () => { action: string }) => {
    this.opens = handler;
  };
  focus = () => {
    this.keys.with = this;
    this.keys.saw(this);
  };
  close = () => {
    this.destroyed = true;
    this.emit("destroyed");
  };
}

class FakeView {
  bounds: unknown = null;
  visible = true;
  constructor(readonly webContents: FakeContents) {}
  setBounds = (bounds: unknown) => {
    this.bounds = bounds;
  };
  setVisible = (visible: boolean) => {
    this.visible = visible;
  };
  setBackgroundColor = () => undefined;
}

function setup() {
  const keys = { with: null as FakeContents | null, saw: (_contents: FakeContents) => undefined as void };
  const window = new FakeContents(keys);
  const site = new FakeContents(keys);
  const children: FakeView[] = [new FakeView(site)];
  const shown = { site: true };
  const views: FakeView[] = [];
  const over = new OverPage({
    window: () =>
      ({
        isDestroyed: () => false,
        webContents: window,
        contentView: { addChildView: (view: FakeView) => children.push(view), removeChildView: (view: FakeView) => children.splice(children.indexOf(view), 1) },
      }) as never,
    pages: () => [shown.site ? site : null] as never,
    makeView: () => {
      const view = new FakeView(new FakeContents(keys));
      views.push(view);
      return view as never;
    },
  });
  keys.saw = (contents) => over.sawFocus(contents as never);
  const open = (name: string) => {
    const answer = over.open(name, "about:blank");
    if (answer?.action !== "allow") throw new Error("refused");
    answer.createWindow?.({});
    return views.at(-1)!;
  };
  return { over, open, children, keys, window, site, shown };
}

const NAME = `${OVER_PAGE}toasts:1`;

describe("notifications over a web page", () => {
  it("opens only its own empty windows, which open nothing and go nowhere themselves", () => {
    const { over, open } = setup();
    expect(over.open("popup", "about:blank")).toBeNull();
    expect(over.open(NAME, "https://example.com/")).toBeNull();
    const { webContents } = open(NAME);
    expect(webContents.opens?.()).toEqual({ action: "deny" });
    const event = { preventDefault: vi.fn() };
    webContents.emit("will-navigate", event);
    expect(event.preventDefault).toHaveBeenCalled();
  });

  it("goes above the page, and stays unseen until it has a place", () => {
    const { over, open, children } = setup();
    const view = open(NAME);
    expect(children.at(-1)).toBe(view);
    expect(view.visible).toBe(false);
    over.place(NAME, { x: 10.4, y: 20, width: Number.NaN, height: 60 });
    expect(view.visible).toBe(false);
    over.place(NAME, { x: 10.4, y: 20, width: 380, height: 60 });
    expect(view.bounds).toEqual({ x: 10, y: 20, width: 380, height: 60 });
    expect(view.visible).toBe(true);
  });

  it("gives the keys back to the site it was clicked over", () => {
    const { over, open, children, keys, site } = setup();
    site.focus();
    const view = open(NAME);
    expect(keys.with).toBe(site);
    view.webContents.focus();
    over.giveBack();
    expect(keys.with).toBe(site);
    view.webContents.focus();
    over.close(NAME);
    expect(keys.with).toBe(site);
    expect(children).not.toContain(view);
    expect(view.webContents.destroyed).toBe(true);
  });

  it("gives them to the window when that site is no longer on screen", () => {
    const { over, open, keys, window, site, shown } = setup();
    site.focus();
    open(NAME).webContents.focus();
    shown.site = false;
    over.giveBack();
    expect(keys.with).toBe(window);
  });

  it("leaves the keys alone when no notification has them", () => {
    const { over, open, keys, window, site } = setup();
    site.focus();
    open(NAME);
    window.focus();
    over.close(NAME);
    expect(keys.with).toBe(window);
  });

  it("clears every stack for a lock or a reload", () => {
    const { over, open, children } = setup();
    open(NAME);
    open(`${OVER_PAGE}reminders:2`);
    expect(children).toHaveLength(3);
    over.clear();
    expect(children).toHaveLength(1);
  });
});
