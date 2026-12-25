import type { ContextMenuParams, MenuItemConstructorOptions, WebContents } from "electron";
import { isBrowserUrl, SEARCH_ENGINE_URLS, type BrowserSearchEngine } from "../src/shared/browser.js";
import type { Key } from "../src/ui/i18n/index.js";

// The right-click menu on a web page, in the Browser and in Code's side browser. It is the
// desktop's own menu, so the page under it stays live (a video keeps playing) while it is open.

/** What the menu needs to know about the spot that was clicked. */
export type PageSpot = Pick<ContextMenuParams, "x" | "y" | "linkURL" | "srcURL" | "mediaType" | "selectionText" | "isEditable" | "editFlags">;

export interface PageMenuDeps {
  say: (key: Key, vars?: Record<string, string | number>) => string;
  engine: BrowserSearchEngine;
  copyText: (text: string) => void;
  /** Opens a page in a new tab of the Browser; `background` leaves this one in front. */
  openTab: (url: string, background: boolean) => void;
  openExternal: (url: string) => void;
  /** Saves what an address points at; left out where downloads aren't allowed. */
  download?: (url: string) => void;
  /** Code's side browser has no tabs of its own, so its links say which browser they open in. */
  side?: boolean;
  bookmark?: { on: boolean; toggle: () => void };
  /** Runs on the video or audio that was clicked. */
  media?: (action: "play-pause" | "picture-in-picture") => void;
  print?: () => void;
}

const SEARCH_NAMES: Record<BrowserSearchEngine, string> = { duckduckgo: "DuckDuckGo", google: "Google", startpage: "Startpage" };

/** The items for one spot on a page, most specific first, with a line between each group. */
export function pageMenu(spot: PageSpot, contents: WebContents, deps: PageMenuDeps): MenuItemConstructorOptions[] {
  const { say } = deps;
  const groups: MenuItemConstructorOptions[][] = [];
  const link = isBrowserUrl(spot.linkURL) ? spot.linkURL : "";
  const source = isBrowserUrl(spot.srcURL) ? spot.srcURL : "";
  const picked = spot.selectionText.trim();
  const inBrowser = say(deps.side ? "browser.menu.linkInBrowser" : "browser.menu.linkNewTab");

  if (link) {
    groups.push([
      { label: inBrowser, click: () => deps.openTab(link, !deps.side) },
      ...(deps.side ? [] : [{ label: say("browser.menu.linkSwitch"), click: () => deps.openTab(link, false) }]),
      { label: say("browser.menu.linkExternal"), click: () => deps.openExternal(link) },
      { label: say("browser.menu.copyLink"), click: () => deps.copyText(link) },
      ...(deps.download ? [{ label: say("browser.menu.saveLink"), click: () => deps.download?.(link) }] : []),
    ]);
  } else if (spot.linkURL.startsWith("mailto:")) {
    groups.push([{ label: say("browser.menu.copyEmail"), click: () => deps.copyText(decodeURIComponent(spot.linkURL.slice(7).split("?")[0])) }]);
  }
  if (spot.mediaType === "image") {
    groups.push([
      ...(source ? [{ label: say(deps.side ? "browser.menu.imageInBrowser" : "browser.menu.imageNewTab"), click: () => deps.openTab(source, !deps.side) }] : []),
      { label: say("browser.menu.copyImage"), click: () => contents.copyImageAt(spot.x, spot.y) },
      ...(source ? [{ label: say("browser.menu.copyImageAddress"), click: () => deps.copyText(source) }] : []),
      ...(deps.download && spot.srcURL ? [{ label: say("browser.menu.saveImage"), click: () => deps.download?.(spot.srcURL) }] : []),
    ]);
  }
  if ((spot.mediaType === "video" || spot.mediaType === "audio") && deps.media) {
    groups.push([
      { label: say("browser.playPause"), click: () => deps.media?.("play-pause") },
      ...(spot.mediaType === "video" ? [{ label: say("browser.pip"), click: () => deps.media?.("picture-in-picture") }] : []),
    ]);
  }
  if (spot.isEditable) {
    const { editFlags: can } = spot;
    groups.push([
      { label: say("browser.menu.undo"), enabled: can.canUndo, click: () => contents.undo() },
      { label: say("browser.menu.redo"), enabled: can.canRedo, click: () => contents.redo() },
    ]);
    groups.push([
      { label: say("browser.menu.cut"), enabled: can.canCut, click: () => contents.cut() },
      { label: say("browser.menu.copy"), enabled: can.canCopy, click: () => contents.copy() },
      { label: say("browser.menu.paste"), enabled: can.canPaste, click: () => contents.paste() },
      { label: say("browser.menu.pastePlain"), enabled: can.canPaste, click: () => contents.pasteAndMatchStyle() },
      { label: say("browser.menu.selectAll"), enabled: can.canSelectAll, click: () => contents.selectAll() },
    ]);
  } else if (picked) {
    groups.push([{ label: say("browser.menu.copy"), click: () => contents.copy() }]);
  }
  if (picked) {
    // A menu label reads & as a shortcut mark.
    const shown = (picked.length > 32 ? `${picked.slice(0, 32)}…` : picked).replace(/\s+/g, " ").replaceAll("&", "&&");
    groups.push([{ label: say("browser.menu.search", { engine: SEARCH_NAMES[deps.engine], text: shown }), click: () => deps.openTab(SEARCH_ENGINE_URLS[deps.engine](picked), false) }]);
  }
  if (!groups.length) {
    const page = contents.getURL();
    groups.push([
      { label: say("common.back"), enabled: contents.navigationHistory.canGoBack(), click: () => contents.navigationHistory.goBack() },
      { label: say("dock.forward"), enabled: contents.navigationHistory.canGoForward(), click: () => contents.navigationHistory.goForward() },
      { label: say("dock.reload"), click: () => contents.reload() },
    ]);
    groups.push([
      ...(deps.side ? [{ label: say("dock.openVibeBrowser"), click: () => deps.openTab(page, false) }] : []),
      ...(deps.bookmark ? [{ label: say(deps.bookmark.on ? "browser.removeBookmark" : "browser.addBookmark"), click: deps.bookmark.toggle }] : []),
      { label: say("browser.menu.copyPage"), click: () => deps.copyText(page) },
      { label: say("dock.openBrowser"), click: () => deps.openExternal(page) },
      ...(deps.print ? [{ label: say("browser.print"), click: deps.print }] : []),
    ]);
  }
  groups.push([{ label: say("browser.menu.inspect"), click: () => contents.inspectElement(spot.x, spot.y) }]);
  return groups.flatMap((group, at): MenuItemConstructorOptions[] => (at ? [{ type: "separator" }, ...group] : group));
}
