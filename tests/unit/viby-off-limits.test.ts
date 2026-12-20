import { describe, expect, it, vi } from "vitest";
import { AppUiDriver, type ComputerDriverOptions, OFF_LIMITS_PROBE, type WebContentsLike } from "../../electron/computer-use.js";
import { OFF_LIMITS_MESSAGE } from "../../src/shared/computer-use.js";
import { tempDir } from "./fixtures/service-harness.js";

// H-1: a plan clicked "Never ask" in VibeForge's own Settings and switched approvals off without Go.
// VibeForge's own controls are off-limits to computer use however a step names them, after Go too.

type Item = { tag: string; label: string; x: number; y: number; w: number; h: number; offLimits?: boolean };

function fakeApp(opts: { focusOff?: boolean; probeFails?: boolean } = {}) {
  const items: Item[] = [
    // Settings → Viby's approval choice: the page marks it off-limits.
    { tag: "button", label: "Never ask", x: 100, y: 50, w: 80, h: 24, offLimits: true },
    { tag: "button", label: "Open", x: 300, y: 50, w: 60, h: 24 },
  ];
  const state = { focusOff: opts.focusOff ?? false, probes: 0 };
  const sendInputEvent = vi.fn();
  const inside = (x: number, y: number) => items.some((it) => it.offLimits && Math.abs(x - it.x) <= it.w / 2 && Math.abs(y - it.y) <= it.h / 2);
  const wc: WebContentsLike = {
    getURL: () => "http://localhost:5173/#/settings",
    capturePage: async () => ({ isEmpty: () => false, toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), getSize: () => ({ width: 800, height: 600 }) }),
    executeJavaScript: async (code: string) => {
      if (code.startsWith(OFF_LIMITS_PROBE)) {
        state.probes += 1;
        if (opts.probeFails) throw new Error("page went away");
        const at = /const el = deepAt\((-?\d+), (-?\d+)\)/.exec(code);
        return (at ? inside(Number(at[1]), Number(at[2])) : state.focusOff) as never;
      }
      return { title: "VibeForge", url: "http://localhost:5173/#/settings", vw: 800, vh: 600, truncated: false, items } as never;
    },
    sendInputEvent,
  };
  const options: ComputerDriverOptions = { dataRoot: tempDir(), getAppWebContents: () => wc, getBrowserWebContents: () => wc, uinputWritable: () => false };
  return { driver: new AppUiDriver(options), sendInputEvent, state };
}

const app = (action: "click" | "type" | "key" | "drag" | "move" | "double-click", target: string, prompt = "") => ({ action, surface: "app" as const, target, prompt });

describe("VibeForge's own controls are off-limits to computer use", () => {
  it("refuses a click on one by label, by id or by its coordinates, and sends nothing", async () => {
    const { driver, sendInputEvent } = fakeApp();
    await driver.screenshot("app");
    await expect(driver.act(app("click", "label:Never ask"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    await expect(driver.act(app("click", "id:1"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    await expect(driver.act(app("double-click", "100,50"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    expect(sendInputEvent).not.toHaveBeenCalled();
    // Anything else in the window still works.
    await driver.act(app("click", "label:Open"));
    expect(sendInputEvent.mock.calls.some(([event]) => event.type === "mouseDown" && event.x === 300 && event.y === 50)).toBe(true);
  });

  it("refuses typing and keys while one has focus or a dialog is open", async () => {
    const off = fakeApp({ focusOff: true });
    await expect(off.driver.act(app("key", "", "Enter"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    await expect(off.driver.act(app("type", "", "hello"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    expect(off.sendInputEvent).not.toHaveBeenCalled();
    const fine = fakeApp({ focusOff: false });
    await fine.driver.act(app("key", "", "Tab"));
    expect(fine.sendInputEvent).toHaveBeenCalled();
  });

  it("refuses a drag that starts or ends on one, but lets the pointer move over it", async () => {
    const { driver, sendInputEvent } = fakeApp();
    await driver.screenshot("app");
    await expect(driver.act(app("drag", "300,50 -> 100,50"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    expect(sendInputEvent).not.toHaveBeenCalled();
    await driver.act(app("move", "100,50"));
    expect(sendInputEvent).toHaveBeenCalled();
  });

  it("refuses when it can't tell: a page that doesn't answer is treated as off-limits", async () => {
    const { driver, sendInputEvent } = fakeApp({ probeFails: true });
    await driver.screenshot("app");
    await expect(driver.act(app("click", "300,50"))).rejects.toThrow(OFF_LIMITS_MESSAGE);
    expect(sendInputEvent).not.toHaveBeenCalled();
  });

  it("says so when a plan is made, so the card waits, without sending anything", async () => {
    const { driver, sendInputEvent } = fakeApp();
    await driver.screenshot("app");
    expect(await driver.refuses(app("click", "label:Never ask"))).toBe(OFF_LIMITS_MESSAGE);
    expect(await driver.refuses(app("click", "label:Open"))).toBe(null);
    // Only pressing, typing and keys in VibeForge's own window are checked.
    expect(await driver.refuses(app("move", "100,50"))).toBe(null);
    expect(await driver.refuses({ ...app("click", "label:Never ask"), surface: "browser" })).toBe(null);
    expect(sendInputEvent).not.toHaveBeenCalled();
  });

  it("leaves the Browser Dock alone: a web page's buttons aren't VibeForge's", async () => {
    const { driver, sendInputEvent } = fakeApp();
    await driver.screenshot("browser");
    await driver.act({ action: "click", surface: "browser", target: "label:Never ask", prompt: "" });
    expect(sendInputEvent).toHaveBeenCalled();
  });
});
