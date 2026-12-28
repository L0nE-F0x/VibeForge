import { AlertTriangle, Check, CheckCircle2, FileText, Info, KeyRound, Loader2, RotateCcw, X, XCircle, type LucideIcon } from "lucide-react";
import {
  Children,
  cloneElement,
  forwardRef,
  isValidElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
  type SelectHTMLAttributes,
  type TextareaHTMLAttributes,
} from "react";
import { createPortal } from "react-dom";
import type { CutOff, RoutineRunResult, RunOrigin, RunStatus, UnreadableFile } from "../../shared/api.js";
import { isCutOffRun } from "../../shared/routine-result.js";
import { identicon, mark, shade } from "../../shared/pixel.js";
import { initials, shortAgo, timeAgo } from "../../shared/text.js";
import { call, retryFailedLoads, useLoadFailures, useNow, useUnreadableFiles } from "../api.js";
import { coreText } from "../core-text.js";
import { placePopover, sameBox, toastRight, type Box } from "../floating.js";
import { useT, type Key, type Translator } from "../i18n/index.js";
import { pushOverlay, returnFocus } from "../overlays.js";
import { useAction, useConfirmState, useDockArea, useLayer, useOverlay, useToast, useToastList } from "../state.js";
import { shortcutKeys } from "../shortcuts.js";
import { OverPage } from "./OverPage.js";
import { tipProps } from "./Tooltip.js";

function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export { cx };

// ------------------------------------------------------------------ buttons

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "default" | "primary" | "ghost" | "danger";
  size?: "sm" | "md" | "lg";
  icon?: LucideIcon;
  busy?: boolean;
  pressed?: boolean;
  /** Tooltip text; `title` is treated the same way so every button gets the app's tooltip. */
  tip?: string;
  /** Keyboard shortcut shown in the tooltip, e.g. "Ctrl+B". */
  kbd?: string;
  tipSide?: "top" | "bottom" | "left" | "right";
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "default", size = "md", icon: Icon, busy, pressed, className, children, disabled, tip, kbd, tipSide, title, ...rest },
  ref,
) {
  const iconOnly = !children;
  const iconSize = size === "sm" ? 13 : 15;
  const label = tip ?? title;
  return (
    <button
      ref={ref}
      type="button"
      className={cx("btn", variant !== "default" && variant, size !== "md" && size, iconOnly && "icon", className)}
      disabled={disabled || busy}
      aria-pressed={pressed}
      aria-label={iconOnly ? label : undefined}
      {...tipProps(label, { kbd, side: tipSide })}
      {...rest}
    >
      {busy ? <Loader2 size={iconSize} className="spin" /> : Icon ? <Icon size={iconSize} strokeWidth={2} /> : null}
      {children}
    </button>
  );
});

// ------------------------------------------------------------------ form controls

/**
 * A long hint keeps its first sentence on the form and the rest behind a small mark, so a form
 * reads as a form and not a manual. `more` puts its own text behind the mark.
 */
export function splitHint(text: string, longer = 110): { first: string; rest: string } | null {
  if (text.length <= longer) return null;
  for (let index = 0; index < text.length - 1; index += 1) {
    const char = text[index];
    const western = ".!?".includes(char) && text[index + 1] === " ";
    const cjk = "。！？".includes(char);
    if (!western && !cjk) continue;
    const first = text.slice(0, index + 1);
    const rest = text.slice(index + 1).trim();
    return first.length >= 24 && rest ? { first, rest } : null;
  }
  return null;
}

export function HintMore({ text }: { text: string }) {
  return (
    <span className="hint-more" tabIndex={0} aria-label={text} {...tipProps(text)}>
      <Info size={11} />
    </span>
  );
}

export function Field({
  label,
  hint,
  error,
  more,
  children,
  className,
}: {
  label?: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  /** More about the field, behind a small mark after the hint. */
  more?: string;
  children: ReactNode;
  className?: string;
}) {
  const autoId = useId();
  const split = typeof hint === "string" && !more ? splitHint(hint) : null;
  const shown = split ? split.first : hint;
  const extra = more ?? split?.rest;
  let control = children;
  let labelFor: string | undefined;
  let labelId: string | undefined;
  if (Children.count(children) === 1 && isValidElement<{ id?: string; "aria-label"?: string; "aria-labelledby"?: string }>(children)) {
    const type = children.type;
    const named = typeof type === "string" ? undefined : (type as FieldControl).fieldName;
    if (type === Input || type === TextArea || type === Select || type === "input" || type === "textarea" || type === "select" || named === "id") {
      labelFor = children.props.id || autoId;
      if (!children.props.id) control = cloneElement(children, { id: labelFor });
    } else if (named === "labelledby" && label && !children.props["aria-label"] && !children.props["aria-labelledby"]) {
      // A switch or a set of choices has no element a <label> can point at: the label names it instead.
      labelId = `${autoId}-label`;
      control = cloneElement(children, { "aria-labelledby": labelId });
    }
  }
  return (
    <div className={cx("field", className)}>
      {label &&
        (labelFor ? (
          <label className="field-label" htmlFor={labelFor}>
            {label}
          </label>
        ) : (
          <span className="field-label" id={labelId}>
            {label}
          </span>
        ))}
      {control}
      {error ? (
        <span className="error">{error}</span>
      ) : shown || extra ? (
        <span className="hint">
          {shown}
          {extra && <HintMore text={extra} />}
        </span>
      ) : null}
    </div>
  );
}

export const Input = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean }>(function Input(
  { className, invalid, ...rest },
  ref,
) {
  return <input ref={ref} className={cx("input", invalid && "invalid", className)} spellCheck={false} {...rest} />;
});

export const TextArea = forwardRef<HTMLTextAreaElement, TextareaHTMLAttributes<HTMLTextAreaElement> & { code?: boolean; invalid?: boolean }>(
  function TextArea({ className, code, invalid, ...rest }, ref) {
    return <textarea ref={ref} className={cx("textarea", code && "code", invalid && "invalid", className)} spellCheck={!code} {...rest} />;
  },
);

/**
 * A component a Field can name, besides Input, TextArea and Select: "id" when it hands an `id` on to
 * its own <select> or <input>, "labelledby" when it takes `aria-labelledby` (a Toggle, a Segmented).
 */
export type FieldControl = { fieldName?: "id" | "labelledby" };

export function Select({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select className={cx("select", className)} {...rest}>
      {children}
    </select>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled,
  "aria-label": ariaLabel,
  "aria-labelledby": labelledBy,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  /** Its name to a screen reader when it shows no label of its own (a row whose title says what it switches). */
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  return (
    <label className="toggle" style={disabled ? { opacity: 0.5, cursor: "default" } : undefined}>
      <input type="checkbox" checked={checked} disabled={disabled} aria-label={ariaLabel} aria-labelledby={labelledBy} onChange={(event) => onChange(event.target.checked)} />
      <span className="track" />
      {label && <span>{label}</span>}
    </label>
  );
}
(Toggle as FieldControl).fieldName = "labelledby";

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  disabled,
  "aria-label": ariaLabel,
  "aria-labelledby": labelledBy,
}: {
  value: T;
  options: Array<{ value: T; label: ReactNode; icon?: LucideIcon }>;
  onChange: (value: T) => void;
  disabled?: boolean;
  "aria-label"?: string;
  "aria-labelledby"?: string;
}) {
  return (
    <div className="segmented" role="group" aria-label={ariaLabel} aria-labelledby={labelledBy} onKeyDown={(event) => moveChoice(event, options, value, onChange)}>
      {options.map((option, index) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={value === option.value}
          disabled={disabled}
          tabIndex={value === option.value || (index === 0 && !options.some((item) => item.value === value)) ? 0 : -1}
          onClick={() => onChange(option.value)}
        >
          {option.icon && <option.icon size={13} />}
          {option.label}
        </button>
      ))}
    </div>
  );
}
(Segmented as FieldControl).fieldName = "labelledby";

/** ←/→ (and Home/End) move a tab row or a segmented choice, as the keyboard expects of both. */
function moveChoice<T>(event: React.KeyboardEvent<HTMLElement>, options: Array<{ value: T }>, value: T, onChange: (value: T) => void): void {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const at = options.findIndex((option) => option.value === value);
  const to =
    event.key === "ArrowRight" ? Math.min(options.length - 1, at + 1) : event.key === "ArrowLeft" ? Math.max(0, at - 1) : event.key === "Home" ? 0 : event.key === "End" ? options.length - 1 : -1;
  if (to < 0) return;
  event.preventDefault();
  if (to === at) return;
  onChange(options[to].value);
  const buttons = event.currentTarget.querySelectorAll<HTMLElement>(":scope > button");
  buttons[to]?.focus();
  buttons[to]?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

export function Tabs<T extends string>({
  value,
  tabs,
  onChange,
}: {
  value: T;
  tabs: Array<{ value: T; label: ReactNode; icon?: LucideIcon; badge?: ReactNode }>;
  onChange: (value: T) => void;
}) {
  // When the names don't fit, the tabs not open show only their icon, and their name as a tooltip.
  const list = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const full = useRef(0);
  const fit = useCallback(() => {
    const node = list.current;
    if (!node) return;
    setCompact((was) => {
      if (!was) {
        full.current = node.scrollWidth;
        return node.scrollWidth > node.clientWidth + 1;
      }
      return node.clientWidth < full.current;
    });
  }, []);
  // A different set of tabs, or a renamed one, is measured again with its names shown.
  const names = tabs.map((tab) => (typeof tab.label === "string" ? tab.label : tab.value)).join("\n");
  useLayoutEffect(() => {
    setCompact(false);
    full.current = 0;
  }, [names]);
  useLayoutEffect(fit, [fit, compact, names]);
  useEffect(() => {
    const node = list.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(fit);
    watch.observe(node);
    return () => watch.disconnect();
  }, [fit]);
  return (
    <div ref={list} className={cx("tabs", compact && "compact")} role="tablist" onKeyDown={(event) => moveChoice(event, tabs, value, onChange)}>
      {tabs.map((tab) => {
        // Only a tab with a written name can lose it to a tooltip and still be named for a screen reader.
        const name = typeof tab.label === "string" ? tab.label : undefined;
        const short = compact && value !== tab.value && Boolean(tab.icon) && Boolean(name);
        return (
          <button
            key={tab.value}
            type="button"
            role="tab"
            className="tab"
            aria-selected={value === tab.value}
            aria-label={short ? name : undefined}
            tabIndex={value === tab.value ? 0 : -1}
            onClick={() => onChange(tab.value)}
            {...tipProps(short ? name : undefined)}
          >
            {tab.icon && <tab.icon size={14} />}
            {!short && tab.label}
            {tab.badge}
          </button>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------------ small display pieces

export function Chip({ tone, children, title, icon: Icon }: { tone?: "accent" | "ok" | "warn" | "bad" | "info"; children: ReactNode; title?: string; icon?: LucideIcon }) {
  return (
    <span className={cx("chip", tone)} {...tipProps(title)}>
      {Icon && <Icon size={11} strokeWidth={2.4} />}
      {children}
    </span>
  );
}

export function StatusDot({ status, title }: { status: RunStatus | "idle" | null | undefined; title?: string }) {
  const t = useT();
  const label = title ?? (status && status !== "idle" ? t(STATUS_KEY[status]) : undefined);
  // A screen reader hears what the colour says; a dot that says nothing is left out.
  return <span className={cx("dot", status ?? "idle")} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true} {...tipProps(label)} />;
}

export const STATUS_KEY: Record<RunStatus, Key> = {
  running: "status.running",
  exited: "status.exited",
  stopped: "status.stopped",
  failed: "status.failed",
};

interface Outcome {
  status: RunStatus;
  exitCode?: number | null;
  /** Ended by a signal (a crash, the out-of-memory killer), whatever code came with it. */
  signal?: number | null;
  result?: RoutineRunResult | null;
  origin?: RunOrigin | null;
  cutOff?: CutOff | null;
}

/** The same outcome in a full chip, a list and a collapsed strip. An exit alone isn't success. */
export function runOutcome({ status, exitCode, signal, result, origin, cutOff }: Outcome, t: Translator): { tone: "accent" | "ok" | "warn" | "bad"; label: string } {
  if (status === "running" && result === "question") return { tone: "warn", label: t("status.question") };
  if (status === "running") return { tone: "accent", label: t("status.running") };
  if (result === "timeout") return { tone: "bad", label: t("status.timeout") };
  if (result === "stuck") return { tone: "warn", label: t("status.stuck") };
  if (result === "limit") return { tone: "ok", label: t("status.limit") };
  if (isCutOffRun({ status, result, origin, cutOff })) return { tone: "bad", label: t("status.cutoff") };
  if (status === "failed" || (result === "failed" && !exitCode)) return { tone: "bad", label: t("status.failed") };
  if (status === "stopped") return { tone: "warn", label: t("status.stopped") };
  if (signal) return { tone: "bad", label: t("status.failed") };
  if (exitCode) return { tone: "bad", label: t("status.exit", { code: String(exitCode) }) };
  return { tone: "ok", label: t("status.exited") };
}

export function StatusChip(props: Outcome) {
  const { tone, label } = runOutcome(props, useT());
  return <Chip tone={tone}>{label}</Chip>;
}

export function RunMark({ tone }: { tone: ReturnType<typeof runOutcome>["tone"] }) {
  if (tone === "bad" || tone === "warn") return <AlertTriangle aria-hidden size={14} style={{ color: tone === "bad" ? "var(--red)" : "var(--yellow)", flex: "none" }} />;
  return <span aria-hidden className={tone === "accent" ? "dot running" : "dot exited"} />;
}

export function Kbd({ children }: { children: ReactNode }) {
  return <span className="kbd">{children}</span>;
}

export function Spinner() {
  return <span className="spinner" />;
}

const SKELETON_WIDTHS = [[72, 46], [58, 38], [80, 52], [64, 30], [50, 42]];

/**
 * Stand-in rows while a list or page loads, shaped like what is coming so nothing jumps when it
 * lands. They stay invisible for the first moment, so a quick local read never flickers.
 */
export function Skeleton({ rows = 4, page }: { rows?: number; page?: boolean }) {
  return (
    <div className={cx("skeleton", page && "is-page")} aria-hidden>
      {page && <span className="skeleton-head" />}
      {Array.from({ length: rows }, (_, index) => {
        const [first, second] = SKELETON_WIDTHS[index % SKELETON_WIDTHS.length];
        return (
          <div key={index} className="skeleton-row">
            <span className="skeleton-pixel" />
            <span className="skeleton-lines">
              <span style={{ width: `${first}%` }} />
              <span style={{ width: `${second}%` }} />
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** A teammate's pixel face (shared/pixel.ts identicon), shaded in the theme's accents like the logo. */
export function Avatar({ name, size }: { name: string; size?: "lg" }) {
  const art = useMemo(() => identicon(name), [name]);
  return (
    <span className={cx("avatar", size)} role="img" aria-label={initials(name)}>
      <svg viewBox="0 0 5 5" shapeRendering="crispEdges" aria-hidden>
        {art.cells.map((cell) => (
          <rect key={`${cell.x}.${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} className={`px-s${shade(cell.y, art.height)}`} />
        ))}
      </svg>
    </span>
  );
}

export function Empty({ icon: Icon, title, titleId, children, actions }: { icon: LucideIcon; title: ReactNode; titleId?: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={24} strokeWidth={1.8} />
      </div>
      <h2 id={titleId}>{title}</h2>
      {children && <p>{children}</p>}
      {actions && <div className="actions">{actions}</div>}
    </div>
  );
}

export function Notice({ tone, icon: Icon = Info, children }: { tone?: "warn" | "bad" | "accent"; icon?: LucideIcon; children: ReactNode }) {
  return (
    <div className={cx("notice", tone)}>
      <Icon size={14} />
      <div>{children}</div>
    </div>
  );
}

export function TimeAgo({ iso, prefix }: { iso: string | null | undefined; prefix?: string }) {
  const t = useT();
  const now = useNow(20_000);
  if (!iso) return null;
  return (
    <span {...tipProps(new Date(iso).toLocaleString(t.language))}>
      {prefix}
      {timeAgo(iso, now, t.language)}
    </span>
  );
}

/** How long ago, as short as the language writes it ("16m"), for a narrow list. */
export function ShortAgo({ iso }: { iso: string | null | undefined }) {
  const t = useT();
  const now = useNow(20_000);
  if (!iso) return null;
  return <span {...tipProps(new Date(iso).toLocaleString(t.language))}>{shortAgo(iso, now, t.language)}</span>;
}

/** A page's subtitle: its first sentence, and the rest behind a mark when it runs long. */
export function PageSub({ text }: { text: string }) {
  const split = splitHint(text, 90);
  return (
    <span className="sub truncate">
      {split ? split.first : text}
      {split && <HintMore text={split.rest} />}
    </span>
  );
}

/** Said once per form, quietly: what goes in the box is handed to a CLI as plain text. */
export function SecretNote() {
  const t = useT();
  return (
    <span className="secret-note">
      <KeyRound size={12} />
      {t("common.secretNote")}
    </span>
  );
}

/** The VibeForge mark: the pixel V and spark (shared/pixel.ts), shaded in the theme's accents. */
export function Logo({ size = 22 }: { size?: number }) {
  const art = mark();
  return (
    <svg width={size} height={size} viewBox={`0 0 ${art.width} ${art.height}`} shapeRendering="crispEdges" aria-hidden>
      {art.cells.map((cell) => (
        <rect key={`${cell.x}.${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} className={`px-s${shade(cell.y, art.height)}`} />
      ))}
    </svg>
  );
}

// ------------------------------------------------------------------ overlays

/**
 * An overlay on the app's one stack (overlays.ts): Escape closes it only while it is on top, and
 * when it closes, focus goes back to what had it (the button that opened it, the terminal). A
 * dialog (`trap`) also takes focus when it opens and keeps Tab inside; a menu leaves focus be.
 */
export function useOverlayStack(ref: RefObject<HTMLElement | null>, onClose: () => void, { trap = true }: { trap?: boolean } = {}): void {
  const close = useRef(onClose);
  close.current = onClose;
  // Read while rendering, before a field inside marked autoFocus takes focus.
  const [opener] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  // That field, so a second mount (React's dev check) hands focus back to it.
  const autoFocused = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const node = ref.current;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const outside = (element: HTMLElement | null) => (element && element !== document.body && !node?.contains(element) ? element : null);
    // A menu item that opened this has gone with its menu; the menu put focus back on its button.
    const before = (opener?.isConnected ? outside(opener) : null) ?? outside(active);
    const pop = pushOverlay({ close: () => close.current(), node: () => ref.current, trap });
    if (trap && node) {
      if (active && node.contains(active)) autoFocused.current = active;
      else if (autoFocused.current?.isConnected && node.contains(autoFocused.current)) autoFocused.current.focus({ preventScroll: true });
      else node.focus({ preventScroll: true });
    }
    return () => {
      pop();
      returnFocus(before, node);
    };
  }, [ref, trap, opener]);
}

export function Modal({
  title,
  icon: Icon,
  onClose,
  children,
  footer,
  wide,
  terminal,
}: {
  title: ReactNode;
  icon?: LucideIcon;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
  /** It holds a terminal, where Escape is the program's and Shift+Esc closes the dialog. */
  terminal?: boolean;
}) {
  const t = useT();
  const titleId = useId();
  const ref = useRef<HTMLDivElement>(null);
  useOverlay(true);
  useOverlayStack(ref, onClose);
  return createPortal(
    <div className="scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div ref={ref} className={cx("modal", wide && "wide")} role="dialog" aria-modal aria-labelledby={titleId} tabIndex={-1}>
        <div className="modal-head">
          {Icon && <Icon size={18} className="accent-text" />}
          <h2 className="grow" id={titleId}>
            {title}
          </h2>
          <Button variant="ghost" size="sm" icon={X} onClick={onClose} title={t(terminal ? "common.closeEscTerminal" : "common.closeEsc")} />
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export function Sheet({ onClose, children, width, label }: { onClose: () => void; children: ReactNode; width?: number; label?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useOverlay(true);
  useOverlayStack(ref, onClose);
  return createPortal(
    <>
      <div className="sheet-scrim" onMouseDown={onClose} />
      <div
        ref={ref}
        className="sheet"
        role="dialog"
        aria-modal
        aria-label={label}
        tabIndex={-1}
        style={width ? { width: `min(${width}px, calc(100vw - 120px))` } : undefined}
      >
        {children}
      </div>
    </>,
    document.body,
  );
}

export interface MenuItem {
  label: ReactNode;
  icon?: LucideIcon;
  hint?: ReactNode;
  /** Secondary line under `label`, used e.g. to explain why a disabled item is unavailable. */
  note?: ReactNode;
  onSelect: () => void;
  danger?: boolean;
  /** Stands out in the accent colour, for the one thing worth noticing (an available update). */
  accent?: boolean;
  disabled?: boolean;
  /** A step inside the menu (picking where to go next), so choosing it doesn't close the menu. */
  keepOpen?: boolean;
  /** A tick before the item: true shows it, false keeps the room for one. */
  checked?: boolean;
  /** Overrides `menuitemradio` when `checked` represents an independent toggle (`menuitemcheckbox`). */
  role?: "menuitemradio" | "menuitemcheckbox";
}

export type MenuEntry = MenuItem | "sep" | { heading: ReactNode };

const MENU_FOCUSABLE = ':is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]):not(:disabled)';
const POPOVER_FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

/**
 * A small floating menu anchored to an element. It moves to stay inside the window when its
 * content grows or shrinks. `tall` lets it use the window's height instead of 60% of it; `wide`
 * lets what is inside set its width past a menu's 420px (a command's output, a CLI's reply).
 */
export function Popover({
  anchor,
  onClose,
  children,
  align = "start",
  side = "bottom",
  tall = false,
  wide = false,
}: {
  anchor: HTMLElement;
  onClose: () => void;
  children: ReactNode;
  align?: "start" | "end";
  side?: "bottom" | "right";
  tall?: boolean;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useOverlayStack(ref, onClose, { trap: false });
  const [pos, setPos] = useState<Box | null>(null);
  const lastRect = useRef<{ anchor: HTMLElement; rect: Box } | null>(null);
  useLayer(pos);
  const place = useCallback(() => {
    let rect: Box | null = null;
    if (anchor.isConnected) {
      const domRect = anchor.getBoundingClientRect();
      if (domRect.width > 0 || domRect.height > 0 || lastRect.current?.anchor !== anchor) {
        rect = { left: domRect.left, top: domRect.top, right: domRect.right, bottom: domRect.bottom };
        lastRect.current = { anchor, rect };
      } else {
        rect = lastRect.current.rect;
      }
    } else if (lastRect.current?.anchor === anchor) {
      rect = lastRect.current.rect;
    }
    if (!rect) return;
    const node = ref.current;
    const width = node?.offsetWidth ?? 260;
    const height = node?.offsetHeight ?? 200;
    const next = placePopover(
      rect,
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
      { align, side, railTop: document.documentElement.dataset.rail === "top" },
    );
    setPos((was) => (sameBox(was, next) ? was : next));
  }, [anchor, align, side]);
  useLayoutEffect(place, [place]);
  useEffect(() => {
    const node = ref.current;
    const observer = node && typeof ResizeObserver !== "undefined" ? new ResizeObserver(() => place()) : null;
    if (observer && node) observer.observe(node);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [place]);
  // Opened from the keyboard (or a click, which focuses its button), focus moves into it: the first
  // menu item, else the first control. Portaled to the end of the page, it would otherwise be
  // reached only after Tab had walked the whole page. Once it is placed, since a hidden element
  // can't take focus. A pane that the click brought forward has given its terminal the keys by then,
  // where Escape would go to the CLI.
  const enteredAnchor = useRef<HTMLElement | null>(null);
  const placed = pos !== null;
  useEffect(() => {
    const node = ref.current;
    if (!placed || enteredAnchor.current === anchor || !node) return;
    enteredAnchor.current = anchor;
    if (!(anchor.closest(".pane") ?? anchor).contains(document.activeElement)) return;
    const first = node.querySelector<HTMLElement>(MENU_FOCUSABLE) ?? node.querySelector<HTMLElement>(POPOVER_FOCUSABLE);
    first?.focus({ preventScroll: true });
  }, [placed, anchor]);
  // Tab past its last control (or Shift+Tab past its first) closes it, and focus goes back to its button.
  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key !== "Tab" || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
    const node = ref.current;
    if (!node) return;
    const items = [...node.querySelectorAll<HTMLElement>(POPOVER_FOCUSABLE)].filter((item) => item.getClientRects().length > 0);
    const active = document.activeElement as HTMLElement;
    const at = items.indexOf(active);
    // Focus is on what isn't a control itself (a list whose focused button went): Tab goes on to the next one.
    if (at < 0 && !event.shiftKey && items.some((item) => active.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    if (at < 0 || (event.shiftKey ? at === 0 : at === items.length - 1)) {
      event.preventDefault();
      onClose();
    }
  };
  useEffect(() => {
    const handler = (event: MouseEvent) => {
      if (ref.current?.contains(event.target as Node) || anchor.contains(event.target as Node)) return;
      onClose();
    };
    window.addEventListener("mousedown", handler);
    // A click in the browser dock or in another window never reaches this page; it blurs it.
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", handler);
      window.removeEventListener("blur", onClose);
    };
  }, [anchor, onClose]);
  return createPortal(
    <div ref={ref} className={`popover${tall ? " tall" : ""}${wide ? " wide" : ""}`} style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }} onKeyDown={onKeyDown}>
      {children}
    </div>,
    document.body,
  );
}

export function Menu({ items, onClose }: { items: MenuEntry[]; onClose: () => void }) {
  // ↑/↓ move between its items (round the ends), Home/End go to the first and last; the Popover
  // puts focus on the first as it opens.
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    const entries = [...event.currentTarget.querySelectorAll<HTMLElement>(MENU_FOCUSABLE)];
    if (!entries.length) return;
    event.preventDefault();
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? entries.length - 1 : at < 0 ? (step > 0 ? 0 : entries.length - 1) : (at + step + entries.length) % entries.length;
    entries[next].focus();
  };
  return (
    <div role="menu" onKeyDown={onKeyDown}>
      {items.map((item, index) =>
        item === "sep" ? (
          <div key={`sep-${index}`} className="menu-sep" />
        ) : "heading" in item ? (
          <div key={`head-${index}`} className="list-label menu-label" role="presentation">
            {item.heading}
          </div>
        ) : (
          <button
            key={index}
            type="button"
            role={item.checked === undefined ? "menuitem" : (item.role ?? "menuitemradio")}
            aria-checked={item.checked}
            className={cx("menu-item", item.accent && "accent")}
            disabled={item.disabled}
            style={item.danger ? { color: "var(--red)" } : undefined}
            onClick={() => {
              if (!item.keepOpen) onClose();
              item.onSelect();
            }}
          >
            {item.checked !== undefined && (item.checked ? <Check size={14} className="accent-text" /> : <span style={{ width: 14, flex: "none" }} />)}
            {item.icon && <item.icon size={14} />}
            {item.note !== undefined ? (
              <span className="grow vstack" style={{ gap: 2 }}>
                <span className="truncate">{item.label}</span>
                <span className="menu-note">{item.note}</span>
              </span>
            ) : (
              <span className="grow truncate">{item.label}</span>
            )}
            {item.hint !== undefined && <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>{item.hint}</span>}
          </button>
        ),
      )}
    </div>
  );
}

/** A button that opens a menu. */
export function MenuButton({ items, children, ...button }: Omit<ButtonProps, "onClick"> & { items: MenuEntry[] }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <Button {...button} pressed={anchor ? true : undefined} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}>
        {children}
      </Button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)}>
          <Menu items={items} onClose={() => setAnchor(null)} />
        </Popover>
      )}
    </>
  );
}

const TOAST_EDGE = 16;
const NO_FILES: ReadonlyArray<UnreadableFile> = [];

/** Try again, busy while it reads. A read that fails again keeps its error on screen, so nothing more is said. */
export function useRetry(reload: () => Promise<void>): [() => void, boolean] {
  const [busy, setBusy] = useState(false);
  const run = () => {
    if (busy) return;
    setBusy(true);
    void reload()
      .catch(() => undefined)
      .finally(() => setBusy(false));
  };
  return [run, busy];
}

/**
 * Every named read that failed and no view shows in place (LoadFailed), with one Try again for
 * them all: a list that couldn't load never passes for an empty one, whichever view is open.
 */
function LoadProblems() {
  const t = useT();
  const failures = useLoadFailures();
  const [retry, busy] = useRetry(retryFailedLoads);
  if (!failures.length) return null;
  const sentences = [...new Set(failures.map((failure) => failure.what))];
  const errors = [...new Set(failures.map((failure) => failure.error))];
  return (
    <div className="toast error" role="alert">
      <AlertTriangle size={16} className="toast-icon" />
      <div className="grow">
        {sentences.map((sentence) => (
          <div key={sentence} className="toast-title">
            {t(sentence)}
          </div>
        ))}
        {errors.map((error) => (
          <div key={error} className="toast-body selectable">
            {error}
          </div>
        ))}
        <div className="toast-body">{t(failures.every((failure) => failure.stale) ? "load.stale" : "load.notEmpty")}</div>
      </div>
      <Button size="sm" className="toast-action" icon={RotateCcw} busy={busy} onClick={retry}>
        {t("common.tryAgain")}
      </Button>
    </div>
  );
}

/**
 * settings.json, engines.json, workspaces.json or chats.json that can't be read: which, why, and
 * what VibeForge does meanwhile, with Open file and Use the saved copy (Move it aside when it has
 * none). Nothing is moved until the person chooses; it goes away once the file reads again.
 */
function UnreadableFiles({ files }: { files: ReadonlyArray<UnreadableFile> }) {
  const t = useT();
  const [restoreSaved, busy] = useAction((file: string) => call("files.restoreSaved", file), t("unreadable.failed"));
  return (
    <>
      {files.map((item) => (
        <div key={item.file} className="toast error" role="alert">
          <AlertTriangle size={16} className="toast-icon" />
          <div className="grow vstack" style={{ gap: 4 }}>
            <div className="toast-title">{t("unreadable.title", { name: item.name })}</div>
            <div className="toast-body selectable">{coreText(item.error)}</div>
            <div className="toast-body">{t(item.saved ? "unreadable.saved" : "unreadable.none")}</div>
            <div className="hstack" style={{ gap: 6, flexWrap: "wrap" }}>
              <Button size="sm" icon={FileText} onClick={() => void call("app.openPath", item.file)}>
                {t("unreadable.open")}
              </Button>
              <Button
                size="sm"
                icon={RotateCcw}
                busy={busy}
                tip={t(item.saved ? "unreadable.useSavedTip" : "unreadable.moveAsideTip", { name: item.name })}
                onClick={() => void restoreSaved(item.file)}
              >
                {t(item.saved ? "unreadable.restoreSaved" : "unreadable.moveAside")}
              </Button>
            </div>
          </div>
        </div>
      ))}
    </>
  );
}

export function Toasts() {
  const t = useT();
  const toasts = useToastList();
  const failures = useLoadFailures();
  const unreadable = useUnreadableFiles().data ?? NO_FILES;
  const { dismiss, hold } = useToast();
  const dock = useDockArea();
  const ref = useRef<HTMLDivElement>(null);
  const said = useToastAnnouncement(toasts);
  // Gone from the screen while the pointer or the keys were in the stack: nothing holds the timers any more.
  const empty = toasts.length === 0;
  useEffect(() => {
    if (!empty) return;
    hold("pointer", false);
    hold("focus", false);
  }, [empty, hold]);
  const [place, setPlace] = useState<{ right: number; box: Box | null }>({ right: TOAST_EDGE, box: null });
  const none = toasts.length === 0 && failures.length === 0 && unreadable.length === 0;
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node || none) {
      setPlace((prev) => (prev.box ? { right: TOAST_EDGE, box: null } : prev));
      return;
    }
    const measure = () => {
      const view = { width: window.innerWidth, height: window.innerHeight };
      const stack = { width: node.offsetWidth, height: node.offsetHeight };
      const right = toastRight(stack, view, dock, TOAST_EDGE);
      const box = { left: view.width - right - stack.width, top: view.height - TOAST_EDGE - stack.height, right: view.width - right, bottom: view.height - TOAST_EDGE };
      setPlace((prev) => (prev.right === right && sameBox(prev.box, box) ? prev : { right, box }));
    };
    measure();
    const watch = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    watch?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      watch?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [toasts, failures, unreadable, none, dock]);
  // Moved to or from a page, the pointer and the keys leave the stack without saying so.
  const letGo = useCallback(() => {
    hold("pointer", false);
    hold("focus", false);
  }, [hold]);
  return createPortal(
    <>
      {/* Read out once each, from regions that are always there: a toast is said when it comes, and
          not again by a live stack around it. A problem interrupts; the rest waits its turn. */}
      <div className="visually-hidden" aria-live="polite">
        {said && said.kind !== "error" && <span key={said.id}>{said.text}</span>}
      </div>
      <div className="visually-hidden" aria-live="assertive">
        {said?.kind === "error" && <span key={said.id}>{said.text}</span>}
      </div>
      <div
        ref={ref}
        className="toasts"
        style={place.right !== TOAST_EDGE ? { right: place.right } : undefined}
        onPointerEnter={() => hold("pointer", true)}
        onPointerLeave={() => hold("pointer", false)}
        onFocus={() => hold("focus", true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) hold("focus", false);
        }}
      >
      {!none && (
      <OverPage name="toasts" className="toasts" box={place.box} onMove={letGo}>
      <UnreadableFiles files={unreadable} />
      <LoadProblems />
      {toasts.map((toast) => {
        const Icon = toast.kind === "error" ? XCircle : toast.kind === "success" ? CheckCircle2 : Info;
        return (
          <div key={toast.id} className={cx("toast", toast.kind)}>
            <Icon size={16} className="toast-icon" />
            <div className="grow">
              <div className="toast-title">{toast.title}</div>
              {toast.body && <div className="toast-body selectable">{toast.body}</div>}
              {toast.note && <div className="toast-note">{toast.note}</div>}
              {toast.more?.length ? (
                <div className="toast-more">
                  {toast.more.map((item) => (
                    <Button key={item.label} size="sm" onClick={item.run}>
                      {item.label}
                    </Button>
                  ))}
                </div>
              ) : null}
            </div>
            {toast.action && (
              <Button
                size="sm"
                className="toast-action"
                onClick={() => {
                  dismiss(toast.id);
                  toast.action?.run();
                }}
                tip={toast.action.label}
                kbd={toast.action.notUndo ? undefined : shortcutKeys("toast.undo")}
              >
                {toast.action.label}
              </Button>
            )}
            <Button variant="ghost" size="sm" icon={X} onClick={() => dismiss(toast.id)} title={t("common.dismiss")} />
          </div>
        );
      })}
      </OverPage>
      )}
      </div>
    </>,
    document.body,
  );
}

/** The newest toast, to be read out: set as each one arrives, so one going away doesn't say an older one again. */
function useToastAnnouncement(toasts: readonly { id: number; kind: string; title: string; body?: string }[]): { id: number; kind: string; text: string } | null {
  const [said, setSaid] = useState<{ id: number; kind: string; text: string } | null>(null);
  const last = useRef(0);
  useEffect(() => {
    const newest = toasts.reduce<(typeof toasts)[number] | null>((found, toast) => (toast.id > (found?.id ?? last.current) ? toast : found), null);
    if (!newest) return;
    last.current = newest.id;
    setSaid({ id: newest.id, kind: newest.kind, text: newest.body ? `${newest.title}. ${newest.body}` : newest.title });
  }, [toasts]);
  return said;
}

export function ConfirmDialog() {
  const t = useT();
  const { request, settle } = useConfirmState();
  if (!request) return null;
  return (
    <Modal
      title={request.title}
      icon={request.danger ? AlertTriangle : undefined}
      onClose={() => settle(false)}
      footer={
        <>
          {/* What can't be undone isn't one Enter away: a danger question starts on Cancel. */}
          <Button variant="ghost" onClick={() => settle(false)} autoFocus={Boolean(request.danger)}>
            {t("common.cancel")}
          </Button>
          <Button variant={request.danger ? "danger" : "primary"} onClick={() => settle(true)} autoFocus={!request.danger}>
            {request.confirm ?? t("common.continue")}
          </Button>
        </>
      }
    >
      {request.body && <div className="muted" style={{ lineHeight: 1.55 }}>{request.body}</div>}
    </Modal>
  );
}
