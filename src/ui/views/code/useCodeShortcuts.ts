import { useEffect, useRef } from "react";
import type { Workspace } from "../../../shared/api.js";
import { overlayOpen } from "../../overlays.js";
import { panesOf } from "../../pane-layout.js";
import { runShortcut, type ShortcutAction, type ShortcutIdIn } from "../../shortcuts.js";
import type { CodeSidePanel } from "./CodeSide.js";
import type { WorkspacePanes } from "./useWorkspacePanes.js";

/**
 * Ctrl+Shift+D / E open a terminal right / below, W closes the focused one, M maximizes it,
 * Ctrl+Shift+[ / ] cycle focus between panes (across side-by-side workspaces too), and
 * Ctrl+Alt+V opens or toggles the integrated Viewer while Code is on screen.
 */
export function useCodeShortcuts(
  active: boolean,
  current: Workspace | null,
  visibleWorkspaces: readonly Workspace[],
  panes: WorkspacePanes,
  onFocusWorkspace: (workspace: Workspace) => void,
  side?: CodeSidePanel,
): void {
  const shortcuts = useRef<(event: KeyboardEvent) => void>(() => undefined);
  shortcuts.current = (event: KeyboardEvent) => {
    if (!current) return;
    const cyclePane = (delta: -1 | 1): boolean => {
      const entries = visibleWorkspaces.flatMap((ws) => {
        const layout = panes.layouts[ws.id];
        return layout ? panesOf(layout).map((pane) => ({ workspace: ws, pane })) : [];
      });
      if (entries.length < 2) return false;
      const focusedId = panes.focusedPane(current.id).paneId;
      const at = entries.findIndex((item) => item.workspace.id === current.id && item.pane.id === focusedId);
      const next = entries[((at >= 0 ? at : 0) + delta + entries.length) % entries.length];
      if (next.workspace.id !== current.id) onFocusWorkspace(next.workspace);
      panes.focusPane(next.workspace.id, next.pane.id);
      panes.terminals.current.get(next.pane.id)?.focus();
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
