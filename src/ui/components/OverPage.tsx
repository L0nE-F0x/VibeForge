import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { OVER_PAGE } from "../../shared/over-page.js";
import { call } from "../api.js";
import { overlaps, type Box } from "../floating.js";
import { useDockArea, useLayer } from "../state.js";

// Notifications over a live web page (the Browser, or Code's Browser Dock). The page is a native
// view drawn above everything here, so while a stack lands on it, its cards are drawn in a small
// window of their own that Electron puts above the site (electron/over-page.ts). The site keeps its
// size and goes on undisturbed. The cards stay part of this page: same state, same buttons.

let opened = 0;

/** The window for a stack, looking as this page does: its styles, theme and language. */
function dress(win: Window, className: string): { host: HTMLElement; ready: Promise<unknown>; undress: () => void } {
  const { document: doc } = win;
  const root = document.documentElement;
  const match = () => {
    for (const { name, value } of root.attributes) doc.documentElement.setAttribute(name, value);
  };
  match();
  const watch = new MutationObserver(match);
  watch.observe(root, { attributes: true });
  const loads: Array<Promise<unknown>> = [];
  for (const node of document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style')) {
    const copy = doc.importNode(node, true);
    if (node instanceof HTMLLinkElement) {
      (copy as HTMLLinkElement).href = node.href;
      loads.push(
        new Promise((resolve) => {
          copy.addEventListener("load", resolve);
          copy.addEventListener("error", resolve);
        }),
      );
    }
    doc.head.append(copy);
  }
  doc.body.className = "over-page";
  const host = doc.createElement("div");
  host.className = className;
  doc.body.append(host);
  return { host, ready: Promise.all(loads), undress: () => watch.disconnect() };
}

/**
 * The cards of one stack of notifications, inside the element that places them. `box` is where that
 * element is in the window; it keeps its place and size while its cards are drawn over a page.
 */
export function OverPage({ name, className, box, onMove, children }: { name: string; className: string; box: Box | null; /** The cards moved to a page, or back. */ onMove?: () => void; children: ReactNode }) {
  const page = useDockArea();
  const over = Boolean(box && page && overlaps(box, page));
  const [failed, setFailed] = useState(false);
  // Without a window of its own, a stack is only seen if the page makes room, as it does for a bar.
  useLayer(over && failed ? box : null, true);
  if (!over || !box || failed) return children;
  return (
    <Above name={name} className={className} box={box} onMove={onMove} onFail={() => setFailed(true)}>
      {children}
    </Above>
  );
}

function Above({ name, className, box, onMove, onFail, children }: { name: string; className: string; box: Box; onMove?: () => void; onFail: () => void; children: ReactNode }) {
  const [stack, setStack] = useState<{ id: string; host: HTMLElement } | null>(null);
  const [height, setHeight] = useState(box.bottom - box.top);
  const told = useRef({ onMove, onFail });
  told.current = { onMove, onFail };

  useLayoutEffect(() => {
    const id = `${OVER_PAGE}${name}:${++opened}`;
    const win = window.open("about:blank", id);
    if (!win) {
      told.current.onFail();
      return;
    }
    const { host, ready, undress } = dress(win, className);
    const measure = new ResizeObserver(() => setHeight(Math.ceil(host.getBoundingClientRect().height)));
    let gone = false;
    told.current.onMove?.();
    void ready.then(() => {
      if (gone) return;
      setStack({ id, host });
      measure.observe(host);
    });
    const release = () => void call("overPage.release").catch(() => undefined);
    // A click leaves the keys with the site it was made over, unless it picked words to copy.
    const onClick = () => {
      if (win.getSelection()?.isCollapsed !== false) window.setTimeout(release, 0);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") release();
    };
    win.addEventListener("click", onClick);
    win.addEventListener("keydown", onKey);
    return () => {
      gone = true;
      measure.disconnect();
      undress();
      void call("overPage.close", id).catch(() => undefined);
      told.current.onMove?.();
    };
  }, [name, className]);

  const id = stack?.id;
  const { left, top, right, bottom } = box;
  useLayoutEffect(() => {
    if (id) void call("overPage.place", id, { x: left, y: top, width: right - left, height: bottom - top }).catch(() => undefined);
  }, [id, left, top, right, bottom]);

  return (
    <>
      {/* Holds the stack's place, and takes Tab on to its buttons. */}
      <div
        style={{ height, flex: "none" }}
        tabIndex={0}
        onFocus={(event) => {
          if (!stack) return;
          event.currentTarget.blur();
          void call("overPage.focus", stack.id).catch(() => undefined);
          stack.host.querySelector<HTMLElement>("button")?.focus();
        }}
      />
      {stack && createPortal(children, stack.host)}
    </>
  );
}
