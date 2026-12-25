import { describe, expect, it, vi } from "vitest";
import { pageMenu, type PageMenuDeps, type PageSpot } from "../../electron/page-menu.js";

const flags = { canUndo: true, canRedo: false, canCut: true, canCopy: true, canPaste: true, canDelete: true, canSelectAll: true, canEditRichly: true };
const spot = (over: Partial<PageSpot> = {}): PageSpot => ({ x: 4, y: 5, linkURL: "", srcURL: "", mediaType: "none", selectionText: "", isEditable: false, editFlags: flags, ...over });

function menu(over: Partial<PageSpot>, deps: Partial<PageMenuDeps> = {}) {
  const contents = { getURL: () => "https://a.example/", navigationHistory: { canGoBack: () => true, canGoForward: () => false }, copyImageAt: vi.fn(), inspectElement: vi.fn(), paste: vi.fn() };
  const made: PageMenuDeps = { say: (key, vars) => [key, ...Object.values(vars ?? {})].join(" "), engine: "duckduckgo", copyText: vi.fn(), openTab: vi.fn(), openExternal: vi.fn(), ...deps };
  const items = pageMenu(spot(over), contents as never, made);
  const labels = items.flatMap((item) => item.label ?? []);
  const click = (label: string) => items.find((item) => item.label === label)?.click?.(undefined as never, undefined, undefined as never);
  return { labels, click, deps: made, contents };
}

describe("the right-click menu on a page", () => {
  it("opens a link in a new tab, first of all, and leaves this one in front", () => {
    const h = menu({ linkURL: "https://b.example/", selectionText: "" });
    expect(h.labels[0]).toBe("browser.menu.linkNewTab");
    h.click("browser.menu.linkNewTab");
    expect(h.deps.openTab).toHaveBeenLastCalledWith("https://b.example/", true);
    h.click("browser.menu.linkSwitch");
    expect(h.deps.openTab).toHaveBeenLastCalledWith("https://b.example/", false);
  });

  it("offers a link that is no web page nothing but its text", () => {
    expect(menu({ linkURL: "file:///etc/passwd" }).labels.join()).not.toMatch(/link/);
    const mail = menu({ linkURL: "mailto:me%40a.example?subject=x" });
    mail.click("browser.menu.copyEmail");
    expect(mail.deps.copyText).toHaveBeenCalledWith("me@a.example");
  });

  it("searches for what is selected, and edits in a box", () => {
    const h = menu({ selectionText: " black & white " });
    expect(h.labels).toContain("browser.menu.search DuckDuckGo black && white");
    h.click("browser.menu.search DuckDuckGo black && white");
    expect(h.deps.openTab).toHaveBeenCalledWith("https://duckduckgo.com/?q=black%20%26%20white", false);
    expect(menu({ isEditable: true }).labels).toContain("browser.menu.pastePlain");
  });

  it("says in Code's side browser that a link opens in the Browser, and has no downloads there", () => {
    const h = menu({ linkURL: "https://b.example/" }, { side: true });
    expect(h.labels[0]).toBe("browser.menu.linkInBrowser");
    expect(h.labels).not.toContain("browser.menu.saveLink");
  });

  it("is about the page itself where nothing is under the pointer", () => {
    expect(menu({}).labels).toEqual(["common.back", "dock.forward", "dock.reload", "browser.menu.copyPage", "dock.openBrowser", "browser.menu.inspect"]);
  });
});
