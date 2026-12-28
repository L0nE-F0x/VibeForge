import { PanelLeftClose, PanelLeftOpen, type LucideIcon } from "lucide-react";
import { forwardRef, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes, type ReactNode } from "react";
import { useT } from "../i18n/index.js";
import { markKeyboardNavigation, pushOverlay } from "../overlays.js";
import { isShortcut, shortcutKeys } from "../shortcuts.js";
import { tipProps } from "./Tooltip.js";
import { Button, cx } from "./ui.js";

// The list column most views have: resizable by its right edge, collapsible to a slim strip,
// and remembered per panel. Ctrl+Shift+B toggles the primary panel of whatever view is open.

interface PanelState {
  width: number;
  collapsed: boolean;
}

const STRIP = 56;
export const TOGGLE_PANEL_EVENT = "vibeforge:toggle-panel";

/**
 * Below this width the stage is a narrow tile (half a laptop screen on a tiling desktop). List
 * panels fold to their strip there without forgetting their width, and open over the work area
 * when asked, so nothing has to slide sideways.
 */
const NARROW_STAGE = 860;
let narrowNow = false;
let watching = false;
const narrowListeners = new Set<() => void>();

function checkStage(): void {
  const stage = document.querySelector<HTMLElement>(".stage");
  const next = Boolean(stage && stage.clientWidth > 0 && stage.clientWidth < NARROW_STAGE);
  if (next === narrowNow) return;
  narrowNow = next;
  for (const listener of narrowListeners) listener();
}

function watchStage(): void {
  if (watching) return;
  const stage = document.querySelector<HTMLElement>(".stage");
  if (!stage) return;
  watching = true;
  new ResizeObserver(checkStage).observe(stage);
  // A window that gets no frames (a hidden workspace) never reports a resize to the observer.
  window.addEventListener("resize", checkStage);
}

/** Whether the stage is a narrow tile right now. */
export function useNarrowStage(): boolean {
  return useSyncExternalStore(
    (notify) => {
      narrowListeners.add(notify);
      watchStage();
      checkStage();
      return () => narrowListeners.delete(notify);
    },
    () => narrowNow,
    () => narrowNow,
  );
}

function load(id: string, fallback: PanelState): PanelState {
  try {
    const raw = localStorage.getItem(`vf.panel.${id}`);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<PanelState>;
    return {
      width: typeof parsed.width === "number" ? parsed.width : fallback.width,
      collapsed: typeof parsed.collapsed === "boolean" ? parsed.collapsed : fallback.collapsed,
    };
  } catch {
    return fallback;
  }
}

const GLIDE_MS = 170;

/**
 * When the selected row of a list changes, its highlight slides from the old row to the new one.
 * A copy of the highlight does the moving, above the list and clipped to it; the rows keep their
 * own styles, and the new one's highlight shows again when the copy lands.
 */
function useSelectionGlide(ref: React.RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const root = ref.current;
    if (!root || !enabled || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    // A list's buttons mark the open one with aria-current; options and tabs with aria-selected.
    const find = () => root.querySelector<HTMLElement>('.list-scroll :is([aria-selected="true"], [aria-current="true"])');
    let last = find();
    const observer = new MutationObserver(() => {
      const next = find();
      const prev = last;
      last = next;
      if (next && prev && next !== prev && prev.isConnected) glide(prev, next);
    });
    observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ["aria-selected", "aria-current"] });
    return () => observer.disconnect();
  }, [ref, enabled]);
}

function glide(prev: HTMLElement, next: HTMLElement): void {
  const list = next.closest<HTMLElement>(".list-scroll");
  if (!list || prev.closest(".list-scroll") !== list) return;
  const box = list.getBoundingClientRect();
  const from = prev.getBoundingClientRect();
  const to = next.getBoundingClientRect();
  // A jump across a long list reads better as a switch than a streak.
  if (!from.height || !to.height || Math.abs(from.top - to.top) > box.height) return;
  const frame = document.createElement("div");
  frame.className = "sel-glide-frame";
  Object.assign(frame.style, { left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px` });
  const ghost = document.createElement("div");
  ghost.className = "sel-glide";
  ghost.style.left = `${to.left - box.left}px`;
  ghost.style.width = `${to.width}px`;
  frame.appendChild(ghost);
  document.body.appendChild(frame);
  next.dataset.gliding = "";
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    // The row's own highlight fades back in as the copy fades out, so the hand-over doesn't blink.
    delete next.dataset.gliding;
    ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 110, fill: "forwards" });
    setTimeout(() => frame.remove(), 130);
  };
  const animation = ghost.animate(
    [
      { top: `${from.top - box.top}px`, height: `${from.height}px` },
      { top: `${to.top - box.top}px`, height: `${to.height}px` },
    ],
    { duration: GLIDE_MS, easing: "cubic-bezier(0.2, 0.9, 0.3, 1)", fill: "forwards" },
  );
  animation.onfinish = finish;
  animation.oncancel = finish;
  // A window that gets no frames never finishes an animation; never leave a row without its highlight.
  setTimeout(finish, GLIDE_MS + 120);
}

/** How far each panel's list was scrolled, so switching views and back lands in the same place. */
const scrolled = new Map<string, number>();

function save(id: string, state: PanelState): void {
  try {
    localStorage.setItem(`vf.panel.${id}`, JSON.stringify(state));
  } catch {
    /* storage can be unavailable */
  }
}

/** The way back to a view's overview (components/Welcome.tsx) from something opened in it. */
export interface Overview {
  /** On screen now: nothing in the view is open. */
  shown: boolean;
  go: () => void;
  /** The collapsed strip's button for it. Left out where the strip has one of its own (Chat's New chat, the Tasks board). */
  icon?: LucideIcon;
}

/** A view's name in its header, which leads back to its overview. */
export function ViewTitle({ title, overview }: { title: ReactNode; overview: Overview }) {
  const t = useT();
  return (
    <button type="button" className="view-title truncate" aria-current={overview.shown || undefined} onClick={overview.go} {...tipProps(overview.shown ? undefined : t("panel.overview"))}>
      {title}
    </button>
  );
}

export function SidePanel({
  id,
  title,
  overview,
  actions,
  children,
  strip,
  defaultWidth = 272,
  min = 200,
  max = 520,
  primary = true,
  className,
  scrollKey = id,
  quietTitle,
  onCollapsedChange,
}: {
  id: string;
  title: ReactNode;
  overview?: Overview;
  /** The header's controls name the list well enough (Runs' Review/Live/All): the title is for screen readers only. */
  quietTitle?: boolean;
  actions?: ReactNode;
  children: ReactNode;
  /** What the collapsed strip shows under its expand button: avatars, initials, a New button. */
  strip?: ReactNode;
  defaultWidth?: number;
  min?: number;
  max?: number;
  /** The primary panel of a view answers Ctrl+Shift+B. */
  primary?: boolean;
  className?: string;
  /** Which remembered scroll position the list uses, when one panel shows different lists. */
  scrollKey?: string;
  /** Notified whenever the effective collapsed state changes (manual toggle, Ctrl+Shift+B, or narrow stage). */
  onCollapsedChange?: (collapsed: boolean) => void;
}) {
  const t = useT();
  const [state, setState] = useState<PanelState>(() => load(id, { width: defaultWidth, collapsed: false }));
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const narrow = useNarrowStage();
  // Opened by hand on a narrow tile: it floats over the work area until a row is picked.
  const [floating, setFloating] = useState(false);
  useEffect(() => {
    if (!narrow) setFloating(false);
  }, [narrow]);

  const update = useCallback(
    (patch: Partial<PanelState>) =>
      setState((prev) => {
        const next = { ...prev, ...patch };
        save(id, next);
        return next;
      }),
    [id],
  );

  useEffect(() => {
    if (!primary) return;
    const toggle = () => {
      // Only the panel on screen answers; Code mode stays mounted behind other views.
      if (!ref.current || ref.current.offsetParent === null) return;
      if (narrowNow) {
        setFloating((open) => !open);
        return;
      }
      setState((prev) => {
        const next = { ...prev, collapsed: !prev.collapsed };
        save(id, next);
        return next;
      });
    };
    window.addEventListener(TOGGLE_PANEL_EVENT, toggle);
    return () => window.removeEventListener(TOGGLE_PANEL_EVENT, toggle);
  }, [id, primary]);

  const collapsed = narrow ? !floating : state.collapsed;

  useEffect(() => {
    onCollapsedChange?.(collapsed);
  }, [collapsed, onCollapsedChange]);

  useLayoutEffect(() => {
    const list = ref.current?.querySelector<HTMLElement>(collapsed ? ".list-strip" : ".list-scroll");
    const top = scrolled.get(collapsed ? `${scrollKey}:strip` : scrollKey);
    if (list && top) list.scrollTop = top;
  }, [scrollKey, collapsed]);

  const rememberScroll = (event: React.UIEvent) => {
    const target = event.target as HTMLElement;
    if (target.classList.contains("list-scroll")) scrolled.set(scrollKey, target.scrollTop);
    else if (target.classList.contains("list-strip")) scrolled.set(`${scrollKey}:strip`, target.scrollTop);
  };

  // With a row focused (click one, or Tab in), ↑/↓ move through the list (and open rows in the expanded list); Home/End go to the ends.
  const moveInList = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || !isShortcut("list.move", event)) return;
    const target = event.target as HTMLElement;
    const stripItem = target.closest<HTMLElement>(".list-strip .strip-item");
    const stripList = stripItem?.closest(".list-strip");
    if (stripItem && stripList) {
      const items = [...stripList.querySelectorAll<HTMLElement>(".strip-item:not(:disabled)")];
      const at = items.indexOf(stripItem);
      if (at < 0) return;
      const next = event.key === "Home" ? items[0] : event.key === "End" ? items[items.length - 1] : items[at + (event.key === "ArrowDown" ? 1 : -1)];
      event.preventDefault();
      if (!next || next === stripItem) return;
      next.focus();
      next.scrollIntoView({ block: "nearest" });
      return;
    }
    const row = target.closest<HTMLElement>(".list-scroll :is(.row, .run-row)");
    const list = row?.closest(".list-scroll");
    if (!row || !list) return;
    const rows = [...list.querySelectorAll<HTMLElement>(".row, .run-row")];
    const at = rows.indexOf(row);
    const next = event.key === "Home" ? rows[0] : event.key === "End" ? rows[rows.length - 1] : rows[at + (event.key === "ArrowDown" ? 1 : -1)];
    event.preventDefault();
    if (!next || next === row) return;
    // What this opens leaves focus here for a moment (see markKeyboardNavigation).
    markKeyboardNavigation();
    next.focus();
    next.scrollIntoView({ block: "nearest" });
    next.click();
    // Opening it can focus a message box; stay in the list so the next key keeps moving.
    setTimeout(() => next.isConnected && next.focus({ preventScroll: true }), 0);
  };

  const startResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = state.width;
    setDragging(true);
    const move = (moveEvent: PointerEvent) => {
      const width = Math.min(max, Math.max(min, startWidth + moveEvent.clientX - startX));
      setState((prev) => ({ ...prev, width }));
    };
    const up = () => {
      setDragging(false);
      setState((prev) => {
        save(id, prev);
        return prev;
      });
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  useSelectionGlide(ref, !collapsed);

  // Esc puts a floating panel away, unless a menu or dialog above it is the one open.
  useEffect(() => (floating ? pushOverlay({ close: () => setFloating(false) }) : undefined), [floating]);

  // Picking a row in a floating panel puts it away again.
  const closeOnPick = (event: React.MouseEvent) => {
    if (floating && (event.target as HTMLElement).closest(".list-scroll :is(.row, .run-row)")) setTimeout(() => setFloating(false), 0);
  };

  const panel = (
    <aside
      ref={ref}
      className={cx("list-panel", collapsed && "is-collapsed", floating && "is-floating", dragging && "is-resizing", className)}
      style={{ width: collapsed ? STRIP : floating ? Math.min(state.width, 320) : state.width }}
      onScrollCapture={rememberScroll}
      onKeyDown={moveInList}
      onClick={closeOnPick}
    >
      {collapsed ? (
        <>
          <div className="list-head strip-head">
            <Button
              variant="ghost"
              size="sm"
              icon={PanelLeftOpen}
              tip={t("panel.show")}
              kbd={primary ? shortcutKeys("app.panel") : undefined}
              tipSide="right"
              onClick={() => (narrow ? setFloating(true) : update({ collapsed: false }))}
            />
          </div>
          <div className="list-strip">
            {overview?.icon && (
              <StripItem label={t("panel.overview")} selected={overview.shown} onClick={overview.go}>
                <overview.icon size={16} />
              </StripItem>
            )}
            {strip}
          </div>
        </>
      ) : (
        <>
          <div className="list-head">
            <h2 className={quietTitle ? "visually-hidden" : "grow truncate"}>{overview && !quietTitle ? <ViewTitle title={title} overview={overview} /> : title}</h2>
            {quietTitle && overview?.icon && <Button variant="ghost" size="sm" icon={overview.icon} tip={t("panel.overview")} aria-current={overview.shown || undefined} onClick={overview.go} />}
            {quietTitle ? <span className="grow hstack">{actions}</span> : actions}
            <Button
              variant="ghost"
              size="sm"
              icon={PanelLeftClose}
              tip={t("panel.collapse")}
              kbd={primary ? shortcutKeys("app.panel") : undefined}
              onClick={() => (floating ? setFloating(false) : update({ collapsed: true }))}
            />
          </div>
          {children}
          {!floating && (
            <div
              className="panel-resize"
              onPointerDown={startResize}
              onDoubleClick={() => update({ width: defaultWidth })}
              {...tipProps(t("panel.resize"), { side: "right" })}
            />
          )}
        </>
      )}
    </aside>
  );
  // The slot is invisible to layout until the panel floats; then it keeps the strip's place in the row.
  return (
    <div className={cx("list-panel-slot", floating && "is-floating")}>
      {panel}
      {floating && <div className="list-panel-shade" onMouseDown={() => setFloating(false)} />}
    </div>
  );
}

/** A compact button for a collapsed strip: an avatar, initials or icon with a tooltip. */
/** A folded list's item as letters from its name (see strip-marks.ts), with its state in a corner. */
export function StripMark({ mark, status }: { mark: string; status?: ReactNode }) {
  return (
    <>
      <span className="strip-initials" aria-hidden>
        {mark}
      </span>
      {status && <span className="strip-status">{status}</span>}
    </>
  );
}

export interface StripItemProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "onClick"> {
  label: string;
  selected?: boolean;
  className?: string;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  children: ReactNode;
  badge?: ReactNode;
}

export const StripItem = forwardRef<HTMLButtonElement, StripItemProps>(function StripItem(
  { label, selected, className, onClick, children, badge, type = "button", ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cx("strip-item", className)}
      aria-current={selected || undefined}
      aria-label={label}
      onClick={onClick}
      {...tipProps(label, { side: "right" })}
      {...rest}
    >
      {children}
      {badge}
    </button>
  );
});
