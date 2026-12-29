import { useEffect, useRef } from "react";
import type { Workspace } from "../../../shared/api.js";
import { overlayOpen } from "../../overlays.js";
import { panesOf } from "../../pane-layout.js";
import { runShortcut, type ShortcutAction, type ShortcutIdIn } from "../../shortcuts.js";
import type { CodeSidePanel } from "./CodeSide.js";
import type { WorkspacePanes } from "./useWorkspacePanes.js";

/**
 * Ctrl+Shift+D / E open a terminal right / below, W closes the focused one, M maximizes it,
 * Ctrl+Shift+[ / ] cycle focus between panes, Ctrl+Shift+Arrows move focus spatially in 2D,
 * Ctrl+P (or Ctrl+Alt+P inside a terminal) opens Quick File Finder, and Ctrl+Alt+V toggles Viewer.
 */
export function useCodeShortcuts(
  active: boolean,
  current: Workspace | null,
  visibleWorkspaces: readonly Workspace[],
  panes: WorkspacePanes,
  onFocusWorkspace: (workspace: Workspace) => void,
  side?: CodeSidePanel,
  onQuickFile?: () => void,
): void {
  const shortcuts = useRef<(event: KeyboardEvent) => void>(() => undefined);
  shortcuts.current = (event: KeyboardEvent) => {
    if (!current) return;
    const allEntries = () =>
      visibleWorkspaces.flatMap((ws) => {
        const layout = panes.layouts[ws.id];
        return layout ? panesOf(layout).map((pane) => ({ workspace: ws, pane })) : [];
      });
    const focusEntry = (entry: { workspace: Workspace; pane: { id: string } }) => {
      if (entry.workspace.id !== current.id) onFocusWorkspace(entry.workspace);
      panes.focusPane(entry.workspace.id, entry.pane.id);
      panes.terminals.current.get(entry.pane.id)?.focus();
    };
    const cyclePane = (delta: -1 | 1): boolean => {
      const entries = allEntries();
      if (entries.length < 2) return false;
      const focusedId = panes.focusedPane(current.id).paneId;
      const at = entries.findIndex((item) => item.workspace.id === current.id && item.pane.id === focusedId);
      const next = entries[((at >= 0 ? at : 0) + delta + entries.length) % entries.length];
      focusEntry(next);
      return true;
    };
    const focusSpatial = (key: string): boolean => {
      const entries = allEntries();
      if (entries.length < 2) return false;
      const focusedId = panes.focusedPane(current.id).paneId;
      const originEl = focusedId ? document.querySelector<HTMLElement>(`[data-pane="${CSS.escape(focusedId)}"]`) : null;
      if (!originEl) return cyclePane(key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1);
      const o = originEl.getBoundingClientRect();
      const ox = o.left + o.width / 2;
      const oy = o.top + o.height / 2;
      let best: { entry: (typeof entries)[number]; score: number } | null = null;
      for (const entry of entries) {
        if (entry.workspace.id === current.id && entry.pane.id === focusedId) continue;
        const el = document.querySelector<HTMLElement>(`[data-pane="${CSS.escape(entry.pane.id)}"]`);
        if (!el) continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const dx = cx - ox;
        const dy = cy - oy;
        let primary = 0;
        let cross = 0;
        if (key === "ArrowRight" && dx > 8) {
          primary = dx;
          cross = Math.abs(dy);
        } else if (key === "ArrowLeft" && dx < -8) {
          primary = -dx;
          cross = Math.abs(dy);
        } else if (key === "ArrowDown" && dy > 8) {
          primary = dy;
          cross = Math.abs(dx);
        } else if (key === "ArrowUp" && dy < -8) {
          primary = -dy;
          cross = Math.abs(dx);
        } else {
          continue;
        }
        const score = primary + cross * 2.5;
        if (!best || score < best.score) best = { entry, score };
      }
      if (!best) return false;
      focusEntry(best.entry);
      return true;
    };
    const actions = {
      "code.splitRight": () => panes.newTerminal(current, "row"),
      "code.splitDown": () => panes.newTerminal(current, "col"),
      "code.close": () => {
        const { pane } = panes.focusedPane(current.id);
        if (pane) void panes.closePane(current, pane);
      },
      "code.maximize": () => {
        const { paneId } = panes.focusedPane(current.id);
        if (paneId) panes.toggleZoom(current.id, paneId);
      },
      "code.prevPane": () => cyclePane(-1),
      "code.nextPane": () => cyclePane(1),
      "code.focusPane": (keyEvent) => focusSpatial(keyEvent.key),
      "code.quickFile": () => {
        if (!onQuickFile) return false;
        onQuickFile();
        return true;
      },
      "code.viewer": () => {
        if (!side) return false;
        if (side.open && side.side.tab === "preview") {
          side.setOpen(false, current.id);
        } else {
          side.setTab("preview", current.id);
          side.setOpen(true, current.id);
        }
        return true;
      },
    } satisfies Record<ShortcutIdIn<"code">, ShortcutAction>;
    runShortcut(event, actions, overlayOpen);
  };

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => shortcuts.current(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active]);
}
