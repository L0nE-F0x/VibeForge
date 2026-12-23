import { Copy } from "lucide-react";
import { type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Menu, useOverlayStack } from "../../components/ui.js";
import type { Box } from "../../floating.js";
import { useT } from "../../i18n/index.js";
import { topOverlay } from "../../overlays.js";
import { shortcutKeys } from "../../shortcuts.js";
import { useLayer } from "../../state.js";

export interface CopyKeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export interface TranscriptMenuState {
  x: number;
  y: number;
  text: string;
}

/** Standard copy chords for non-editable transcript selections (Ctrl+C, Cmd+C, Ctrl+Shift+C, Ctrl+Insert). */
export function isTranscriptCopyKey(event: CopyKeyLike): boolean {
  if (event.altKey) return false;
  const key = event.key.toLowerCase();
  if (event.metaKey && !event.ctrlKey && !event.shiftKey && key === "c") return true;
  if (event.ctrlKey && !event.metaKey && key === "c") return true;
  if (event.ctrlKey && !event.metaKey && !event.shiftKey && key === "insert") return true;
  return false;
}

/** True when a node or event target belongs to an editable field or a terminal. */
export function isEditableOrTerminal(node: EventTarget | Node | null | undefined): boolean {
  if (!node) return false;
  const element =
    typeof Element !== "undefined" && node instanceof Element
      ? node
      : typeof Node !== "undefined" && node instanceof Node
        ? node.parentElement
        : null;
  if (!element) return false;
  if (typeof HTMLElement !== "undefined" && element instanceof HTMLElement && element.isContentEditable) return true;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(element.tagName)) return true;
  return Boolean(element.closest(".xterm, [contenteditable=''], [contenteditable='true']"));
}

/** True when a non-link button was targeted directly, keeping button interactions untouched. */
export function isInteractiveButton(node: EventTarget | null | undefined): boolean {
  if (!node) return false;
  const element =
    typeof Element !== "undefined" && node instanceof Element
      ? node
      : typeof Node !== "undefined" && node instanceof Node
        ? node.parentElement
        : null;
  return Boolean(element?.closest("button:not(.prose-link)"));
}

/** True when `container` belongs to the active surface and is not covered by another overlay. */
export function isTopmostSurface(container: HTMLElement | null): boolean {
  if (!container) return false;
  const top = topOverlay();
  if (!top) return true;
  const node = top.node?.();
  return Boolean(node && node.contains(container));
}

export interface SelectionLike {
  isCollapsed: boolean;
  rangeCount: number;
  getRangeAt(index: number): { commonAncestorContainer: Node };
  toString(): string;
}

/**
 * Returns selected plain text when a non-empty DOM selection lies wholly inside `container`.
 * Returns "" when collapsed, empty, or extending outside the transcript container.
 */
export function getTranscriptSelection(
  container: Pick<HTMLElement, "contains"> | null,
  selection: SelectionLike | null = typeof window !== "undefined" ? window.getSelection() : null,
): string {
  if (!container || !selection || selection.isCollapsed || selection.rangeCount === 0) return "";
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    if (!container.contains(range.commonAncestorContainer)) return "";
  }
  return selection.toString();
}

/** Wires keyboard copy shortcuts and right-click context menu for a Viby transcript container. */
export function useTranscriptCopy(
  containerRef: RefObject<HTMLDivElement | null>,
  copyText: (text: string) => void,
) {
  const [contextMenu, setContextMenu] = useState<TranscriptMenuState | null>(null);
  const copyRef = useRef(copyText);
  copyRef.current = copyText;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isTranscriptCopyKey(event)) return;
      const container = containerRef.current;
      if (!isTopmostSurface(container)) return;
      if (isEditableOrTerminal(event.target) || isEditableOrTerminal(document.activeElement)) return;
      const text = getTranscriptSelection(container);
      if (!text) return;
      event.preventDefault();
      copyRef.current(text);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [containerRef]);

  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (isEditableOrTerminal(event.target) || isInteractiveButton(event.target)) return;
      const text = getTranscriptSelection(containerRef.current);
      if (!text) return;
      event.preventDefault();
      setContextMenu({ x: event.clientX, y: event.clientY, text });
    },
    [containerRef],
  );

  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  return { contextMenu, onContextMenu, closeContextMenu };
}

/** Compact in-app context menu anchored at the pointer for copying selected Viby transcript text. */
export function TranscriptContextMenu({
  menu,
  onCopy,
  onClose,
}: {
  menu: TranscriptMenuState;
  onCopy: (text: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useOverlayStack(ref, onClose, { trap: false });
  const [pos, setPos] = useState<Box | null>(null);
  useLayer(pos);

  const place = useCallback(() => {
    const node = ref.current;
    const width = node?.offsetWidth ?? 160;
    const height = node?.offsetHeight ?? 44;
    const left = Math.max(8, Math.min(menu.x, window.innerWidth - width - 8));
    const top = Math.max(8, Math.min(menu.y, window.innerHeight - height - 8));
    setPos((was) =>
      was && was.left === left && was.top === top && was.right === left + width && was.bottom === top + height
        ? was
        : { left, top, right: left + width, bottom: top + height },
    );
  }, [menu.x, menu.y]);

  useLayoutEffect(place, [place]);

  const placed = pos !== null;
  const focused = useRef(false);
  useEffect(() => {
    const node = ref.current;
    if (!placed || focused.current || !node) return;
    focused.current = true;
    node.querySelector<HTMLElement>('[role="menuitem"]:not(:disabled)')?.focus({ preventScroll: true });
  }, [placed]);

  useEffect(() => {
    const closeOutside = (event: MouseEvent) => {
      if (ref.current?.contains(event.target as Node)) return;
      onClose();
    };
    window.addEventListener("mousedown", closeOutside, true);
    window.addEventListener("blur", onClose);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.removeEventListener("mousedown", closeOutside, true);
      window.removeEventListener("blur", onClose);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (isTranscriptCopyKey(event)) {
      event.preventDefault();
      event.stopPropagation();
      onCopy(menu.text);
      onClose();
    }
  };

  return createPortal(
    <div
      ref={ref}
      className="popover viby-context-menu"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
      onMouseDown={(event) => event.preventDefault()}
      onKeyDown={handleKeyDown}
    >
      <Menu
        onClose={onClose}
        items={[
          {
            label: t("common.copy"),
            icon: Copy,
            hint: shortcutKeys("terminal.copy"),
            onSelect: () => onCopy(menu.text),
          },
        ]}
      />
    </div>,
    document.body,
  );
}
