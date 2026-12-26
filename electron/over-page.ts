import { WebContentsView, type BrowserWindow, type WebContents, type WebContentsViewConstructorOptions, type WindowOpenHandlerResponse } from "electron";
import type { DockBounds } from "../src/shared/api.js";
import { OVER_PAGE } from "../src/shared/over-page.js";

// Notifications over a live web page. A page is a native view, drawn above everything VibeForge's
// own page draws, so a notification under it can't be seen, and making room for one resizes the
// site while it is being used. VibeForge's page opens a small window of its own for each stack of
// notifications instead (OverPage.tsx draws in it), and that window becomes a view above the site.

/** A view's page; undefined once it is destroyed, though Electron's types say otherwise. */
const contentsOf = (view: WebContentsView): WebContents | null => {
  const contents = view.webContents as WebContents | undefined;
  return contents && !contents.isDestroyed() ? contents : null;
};

export class OverPage {
  private readonly views = new Map<string, WebContentsView>();
  /** What had the keys before a notification was clicked, which gets them back after. */
  private before: WebContents | null = null;
  /** The notification view that has the keys, if one does. */
  private holding: WebContents | null = null;

  constructor(
    private readonly parts: {
      window: () => BrowserWindow | null;
      /** The web pages on screen now. */
      pages: () => Array<WebContents | null>;
      makeView?: (options: WebContentsViewConstructorOptions) => WebContentsView;
    },
  ) {}

  /** The answer to VibeForge's own page opening one of these windows; null for any other window. */
  open(name: string, url: string): WindowOpenHandlerResponse | null {
    if (!name.startsWith(OVER_PAGE) || url !== "about:blank") return null;
    return {
      action: "allow",
      createWindow: (options) => {
        const given = options as WebContentsViewConstructorOptions;
        const view = this.parts.makeView ? this.parts.makeView(given) : new WebContentsView({ webPreferences: given.webPreferences, webContents: given.webContents });
        return this.adopt(name, view);
      },
    };
  }

  private adopt(name: string, view: WebContentsView): WebContents {
    const contents = view.webContents;
    this.drop(name);
    // VibeForge's page fills it in; it goes nowhere and opens nothing itself.
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.once("destroyed", () => {
      if (this.holding === contents) this.holding = null;
      if (this.views.get(name) !== view) return;
      this.views.delete(name);
      this.detach(view);
    });
    view.setBackgroundColor("#00000000");
    view.setVisible(false);
    this.parts.window()?.contentView.addChildView(view);
    this.views.set(name, view);
    return contents;
  }

  /** Where a stack is, in the window. It shows once it has a place. */
  place(name: string, bounds: DockBounds): void {
    const view = this.views.get(name);
    if (!view || !contentsOf(view)) return;
    if (![bounds?.x, bounds?.y, bounds?.width, bounds?.height].every(Number.isFinite)) return;
    view.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) });
    view.setVisible(bounds.width >= 1 && bounds.height >= 1);
  }

  /** The keys go to a stack: Tab reached it in the window around the page. */
  focus(name: string): void {
    const view = this.views.get(name);
    if (view) contentsOf(view)?.focus();
  }

  /** Told of every page that gets the keys, so a click on a notification can hand them back. */
  sawFocus(contents: WebContents): void {
    const own = [...this.views.values()].some((view) => contentsOf(view) === contents);
    this.holding = own ? contents : null;
    if (!own) this.before = contents;
  }

  /** The keys go back to the site being used, if it is still on screen, and to the window otherwise. */
  giveBack(): void {
    const win = this.parts.window();
    if (!win || win.isDestroyed()) return;
    const page = this.parts.pages().find((item) => item && item === this.before && !item.isDestroyed());
    if (!page) win.webContents.focus();
    else if (this.holding) page.focus();
  }

  /** The last of a stack is gone. The keys go back first: a view that has them hands them to the window as it closes. */
  close(name: string): void {
    const view = this.views.get(name);
    if (!view) return;
    if (this.holding && contentsOf(view) === this.holding) this.giveBack();
    this.drop(name);
  }

  /** Takes every stack away: VibeForge's page reloads, or App Lock covers it. */
  clear(): void {
    for (const name of [...this.views.keys()]) this.drop(name);
  }

  private drop(name: string): void {
    const view = this.views.get(name);
    if (!view) return;
    this.views.delete(name);
    this.detach(view);
    contentsOf(view)?.close();
  }

  private detach(view: WebContentsView): void {
    const win = this.parts.window();
    if (!win || win.isDestroyed()) return;
    try {
      win.contentView.removeChildView(view);
    } catch {
      // The window is already tearing the view down.
    }
  }
}
