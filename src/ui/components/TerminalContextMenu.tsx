import { ClipboardPaste, Copy, Eraser, ExternalLink, Eye, FolderOpen, FolderTree, Globe, PanelRight, Search, TerminalSquare } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ResolvedTerminalFile } from "../../shared/api.js";
import { isLocalWebUrl, isPreviewableFileKind } from "../../shared/terminal-links.js";
import type { Box } from "../floating.js";
import { useT } from "../i18n/index.js";
import { usePrivacy, useShownPath } from "../privacy.js";
import { shortcutKeys } from "../shortcuts.js";
import { useLayer } from "../state.js";
import { Menu, type MenuEntry, useOverlayStack } from "./ui.js";

export type TerminalMenuTarget =
  | { kind: "url"; url: string; local: boolean }
  | { kind: "file"; file: ResolvedTerminalFile };

export interface TerminalContextMenuState {
  x: number;
  y: number;
  target: TerminalMenuTarget | null;
  selection: string;
}

export interface TerminalContextMenuProps {
  menu: TerminalContextMenuState;
  workspaceRoot?: string;
  onOpenDock?: (url: string) => void;
  onOpenBrowser: (url: string, background?: boolean) => void;
  onOpenExternal: (url: string) => void;
  onPreviewFile?: (file: ResolvedTerminalFile) => void;
  onOpenFile: (path: string) => void;
  onShowInFolder: (path: string) => void;
  onRevealFile?: (path: string) => void;
  onCopy: (text: string) => void;
  onPaste?: () => void;
  onFind?: () => void;
  onCopyLastOutput?: () => void;
  onClear?: () => void;
  onClose: () => void;
}

function shortHeading(text: string, max = 44): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function isInsideRoot(root: string | undefined, targetPath: string): boolean {
  if (!root) return false;
  const normRoot = root.endsWith("/") ? root : `${root}/`;
  return targetPath === root || targetPath.startsWith(normRoot);
}

/**
 * Pointer-anchored context menu for terminal links, files, and selections.
 * Registers with `useLayer` so native Browser / Dock WebContentsViews step aside cleanly.
 */
export function TerminalContextMenu({
  menu,
  workspaceRoot,
  onOpenDock,
  onOpenBrowser,
  onOpenExternal,
  onPreviewFile,
  onOpenFile,
  onShowInFolder,
  onRevealFile,
  onCopy,
  onPaste,
  onFind,
  onCopyLastOutput,
  onClear,
  onClose,
}: TerminalContextMenuProps) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const shownPath = useShownPath();
  const ref = useRef<HTMLDivElement>(null);
  useOverlayStack(ref, onClose, { trap: false });
  const [pos, setPos] = useState<Box | null>(null);
  useLayer(pos);

  const place = useCallback(() => {
    const node = ref.current;
    const width = node?.offsetWidth ?? 230;
    const height = node?.offsetHeight ?? 180;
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

  const items: MenuEntry[] = [];
  if (menu.target?.kind === "url") {
    const { url } = menu.target;
    const displayUrl = privacyOn && !isLocalWebUrl(url) ? "https://•••" : shortHeading(url.replace(/^https?:\/\//i, ""));
    items.push({ heading: displayUrl });
    if (onOpenDock) {
      items.push({
        label: t("terminal.link.openSideBrowser"),
        icon: PanelRight,
        onSelect: () => onOpenDock(url),
      });
    }
    items.push({
      label: t("terminal.link.openVibeBrowser"),
      icon: Globe,
      onSelect: () => onOpenBrowser(url, false),
    });
    items.push({
      label: t("terminal.link.openBrowserBg"),
      icon: Globe,
      onSelect: () => onOpenBrowser(url, true),
    });
    items.push({
      label: t("terminal.link.openSystemBrowser"),
      icon: ExternalLink,
      onSelect: () => onOpenExternal(url),
    });
    items.push("sep");
    items.push({
      label: t("terminal.link.copyLink"),
      icon: Copy,
      onSelect: () => onCopy(url),
    });
  } else if (menu.target?.kind === "file") {
    const { file } = menu.target;
    const base = file.path.split("/").pop() || file.path;
    const heading = privacyOn
      ? shortHeading(shownPath(file.path))
      : shortHeading(file.line ? `${base}:${file.line}` : base);
    items.push({ heading });
    if (file.blocked) {
      items.push({
        label: t("terminal.link.protectedBlocked"),
        disabled: true,
        onSelect: () => undefined,
      });
    } else {
      if (onPreviewFile && isPreviewableFileKind(file.kind)) {
        items.push({
          label: t("terminal.link.quickPreview"),
          icon: Eye,
          onSelect: () => onPreviewFile(file),
        });
      }
      items.push({
        label: file.kind === "executable" ? t("terminal.link.openExecutable") : t("terminal.link.openDefaultApp"),
        icon: ExternalLink,
        onSelect: () => onOpenFile(file.path),
      });
      items.push({
        label: t("terminal.link.showInFolder"),
        icon: FolderOpen,
        onSelect: () => onShowInFolder(file.path),
      });
      if (onRevealFile && isInsideRoot(workspaceRoot, file.path)) {
        items.push({
          label: t("terminal.link.revealInFiles"),
          icon: FolderTree,
          onSelect: () => onRevealFile(file.path),
        });
      }
    }
    items.push("sep");
    items.push({
      label: t("terminal.link.copyPath"),
      icon: Copy,
      onSelect: () => onCopy(file.path),
    });
  } else {
    if (menu.selection) {
      items.push({
        label: t("common.copy"),
        icon: Copy,
        hint: shortcutKeys("terminal.copy"),
        onSelect: () => onCopy(menu.selection),
      });
    }
    if (onPaste) {
      items.push({
        label: t("terminal.paste"),
        icon: ClipboardPaste,
        hint: shortcutKeys("terminal.paste"),
        onSelect: onPaste,
      });
    }
    if (onFind) {
      if (items.length) items.push("sep");
      items.push({
        label: t("terminal.find"),
        icon: Search,
        hint: shortcutKeys("terminal.find"),
        onSelect: onFind,
      });
    }
    if (onCopyLastOutput || onClear) {
      if (items.length) items.push("sep");
      if (onCopyLastOutput) {
        items.push({
          label: t("terminal.copyLastOutput"),
          icon: TerminalSquare,
          onSelect: onCopyLastOutput,
        });
      }
      if (onClear) {
        items.push({
          label: t("terminal.clear"),
          icon: Eraser,
          onSelect: onClear,
        });
      }
    }
  }

  if (menu.target && menu.selection) {
    items.push({
      label: t("common.copy"),
      icon: Copy,
      hint: shortcutKeys("terminal.copy"),
      onSelect: () => onCopy(menu.selection),
    });
  }

  if (!items.length) return null;

  return createPortal(
    <div
      ref={ref}
      className="popover term-context-menu"
      style={pos ? { top: pos.top, left: pos.left } : { visibility: "hidden", top: 0, left: 0 }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Menu onClose={onClose} items={items} />
    </div>,
    document.body,
  );
}
