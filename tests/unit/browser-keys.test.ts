import { describe, expect, it } from "vitest";
import { browserKey } from "../../src/shared/browser-keys.js";

describe("the Browser's keys", () => {
  it.each([
    [{ key: "T", control: true, shift: true }, { do: "command", command: "reopen-tab" }],
    [{ key: "A", control: true, shift: true }, { do: "ui", action: "tab-search" }],
    [{ key: "b", control: true, alt: true }, { do: "command", command: "toggle-bookmarks-bar" }],
    [{ key: "ArrowLeft", alt: true }, { do: "command", command: "back" }],
    [{ key: "F3", shift: true }, { do: "ui", action: "find-prev" }],
    [{ key: "9", alt: true }, { do: "tab", place: 9 }],
    [{ key: "3", control: true }, { do: "app", action: { view: 3 } }],
    [{ key: "PageDown", control: true, shift: true }, { do: "command", command: "move-right" }],
  ])("%j", (press, does) => {
    expect(browserKey(press)).toEqual(does);
  });

  it("leaves typing, AltGr and the page's own keys alone", () => {
    for (const press of [{ key: "t" }, { key: "T", shift: true }, { key: "@", control: true, alt: true }, { key: "c", control: true }, { key: "a", alt: true }]) expect(browserKey(press)).toBeNull();
  });
});
