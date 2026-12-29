import { Expand, Eye, FolderTree, Globe, Maximize2, X } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import type { ResolvedTerminalFile, ViewerMode, Workspace } from "../../../shared/api.js";
import { isDockUrl } from "../../../shared/dock-url.js";
import { call, on } from "../../api.js";
import { useNarrowStage } from "../../components/SidePanel.js";
import { Button } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { forget, recall, remember } from "../../remember.js";
import { useAction, useLayer } from "../../state.js";

export const CODE_SIDE_LAZY_FILES = {
  dockPanel: () => import("./DockPanel.js"),
  filesPanel: () => import("./FilesPanel.js"),
  previewPanel: () => import("./PreviewPanel.js"),
};
const DockPanel = lazy(() => CODE_SIDE_LAZY_FILES.dockPanel().then((module) => ({ default: module.DockPanel })));
const FilesPanel = lazy(() => CODE_SIDE_LAZY_FILES.filesPanel().then((module) => ({ default: module.FilesPanel })));
const PreviewPanel = lazy(() => CODE_SIDE_LAZY_FILES.previewPanel().then((module) => ({ default: module.PreviewPanel })));

type SideTab = "files" | "browser" | "preview";

/** Whether a workspace's side panel is open, and on which tab. Each workspace keeps its own. */
interface SidePlace {
  open: boolean;
  tab: SideTab;
}

/** The panel's width, the same for every workspace. Before 3.0.3 this also held one open/tab for all of them. */
interface SideState {
  width: number;
  open?: boolean;
  tab?: SideTab;
}

export interface PreviewTarget {
  path: string;
  line?: number;
  title?: string;
  paths?: string[];
}

export interface RevealTarget {
  path: string;
  nonce: number;
}

const SIDE_SCOPE = "code.side";

function isSidePlace(value: unknown): value is SidePlace {
  const place = value as SidePlace | null;
  return Boolean(place && typeof place.open === "boolean" && (place.tab === "files" || place.tab === "browser" || place.tab === "preview"));
}

function readLocal<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function writeLocal(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage can be unavailable */
  }
}

export type CodeSidePanel = ReturnType<typeof useCodeSide>;

/**
 * Code's right-hand panel: open or not and which tab (each workspace its own), how wide (one for
 * all), the address each workspace's browser shows, and the integrated File Viewer state & modes
 * (`docked`, `expanded` across VibeForge's interior, or true `fullscreen`).
 */
export function useCodeSide(workspaces: Workspace[], currentId: string | null) {
  const t = useT();
  const [saved] = useState(() => readLocal<SideState>("vf.code.side", { width: 320 }));
  const [width, setWidth] = useState(() => (typeof saved.width === "number" ? saved.width : 320));
  // A workspace never seen since 3.0.3 starts as the one shared panel was left, so an update moves nothing.
  const fallback: SidePlace = { open: saved.open ?? true, tab: saved.tab === "browser" ? "browser" : "files" };
  const [, setVersion] = useState(0);
  const placeOf = (workspaceId: string | null): SidePlace => (workspaceId ? (recall(SIDE_SCOPE, workspaceId, isSidePlace) ?? fallback) : fallback);
  const setPlace = (workspaceId: string | null, patch: Partial<SidePlace>) => {
    if (!workspaceId) return;
    const prev = placeOf(workspaceId);
    remember(SIDE_SCOPE, workspaceId, { ...prev, ...patch });
    setVersion((version) => version + 1);
  };
  const place = placeOf(currentId);
  // The address a click or the bar just asked for, shown before the workspace file catches up.
  const [pendingDock, setPendingDock] = useState<{ id: string; url: string } | null>(null);
  const [previews, setPreviews] = useState<Record<string, PreviewTarget>>({});
  const [reveals, setReveals] = useState<Record<string, RevealTarget>>({});
  const [viewerMode, setViewerModeState] = useState<ViewerMode>("docked");
  const modeBeforeFullscreen = useRef<"docked" | "expanded">("docked");
  const [viewerNav, setViewerNav] = useState<{ direction: "next" | "prev"; nonce: number } | null>(null);
  const revealNonce = useRef(0);
  const navNonce = useRef(0);

  // Saved once a drag of its edge ends, not on every step of it.
  const resizing = useRef(false);
  const [dragsDone, setDragsDone] = useState(0);
  useEffect(() => {
    if (!resizing.current) writeLocal("vf.code.side", { ...saved, width });
  }, [saved, width, dragsDone]);

  // On a narrow tile the side panel steps aside without forgetting it was open; the button brings it back.
  const narrow = useNarrowStage();
  const [narrowSide, setNarrowSide] = useState(false);
  useEffect(() => {
    if (!narrow) setNarrowSide(false);
  }, [narrow]);
  // Another workspace on a narrow tile starts with its panel tucked away again.
  useEffect(() => setNarrowSide(false), [currentId]);
  const narrowRef = useRef(narrow);
  narrowRef.current = narrow;
  const open = narrow ? narrowSide : place.open;

  /** Update Viewer layout mode while keeping OS fullscreen synchronized and remembering prior mode. */
  const setViewerMode = useCallback((next: ViewerMode) => {
    setViewerModeState((prev) => {
      if (next === prev) return prev;
      if (next === "fullscreen") {
        if (prev === "docked" || prev === "expanded") modeBeforeFullscreen.current = prev;
        void call("app.setFullscreen", true).catch(() => undefined);
      } else if (prev === "fullscreen") {
        void call("app.setFullscreen", false).catch(() => undefined);
        // Exiting fullscreen via button/Esc returns to what was active before fullscreen if requested as "expanded" fallback
      }
      return next;
    });
  }, []);

  const exitFullscreenToPrior = useCallback(() => {
    setViewerMode(modeBeforeFullscreen.current);
  }, [setViewerMode]);

  // Synchronize Viewer fullscreen when the user exits OS fullscreen (F11 / window manager Escape).
  useEffect(() => {
    return on("window-fullscreen", (isFull) => {
      if (!isFull) {
        setViewerModeState((prev) => (prev === "fullscreen" ? modeBeforeFullscreen.current : prev));
      }
    });
  }, []);

  /** Open or close the panel, for the workspace shown or the one named. */
  const setOpen = (next: boolean, workspaceId: string | null = currentId) => {
    if (!next) {
      setViewerMode("docked");
      void call("viewer.reportState", { open: false, mode: "docked" }).catch(() => undefined);
    }
    if (narrow && workspaceId === currentId) setNarrowSide(next);
    else setPlace(workspaceId, { open: next });
  };

  /** Switch its tab, for the workspace shown or the one named. */
  const setTab = (tab: SideTab, workspaceId: string | null = currentId) => {
    if (tab !== "preview") {
      setViewerMode("docked");
      void call("viewer.reportState", { open: false, mode: "docked" }).catch(() => undefined);
    }
    setPlace(workspaceId, { tab });
  };

  useEffect(() => {
    if (!pendingDock) return;
    const savedUrl = workspaces.find((item) => item.id === pendingDock.id)?.dockUrl ?? "";
    if (savedUrl === pendingDock.url) setPendingDock(null);
  }, [workspaces, pendingDock]);

  const [setDockUrl] = useAction(async (workspaceId: string, url: string) => {
    await call("workspaces.update", workspaceId, { dockUrl: url });
  }, t("code.urlFailed"));

  /** The address bar committed. The id is the workspace the bar was editing. */
  function rememberDock(workspaceId: string, url: string) {
    setPendingDock({ id: workspaceId, url });
    // Stop a hidden page from writing its address back over a bar the person just cleared.
    if (!url) void call("dock.show", { x: 0, y: 0, width: 0, height: 0 }, "", workspaceId).catch(() => undefined);
    void setDockUrl(workspaceId, url);
  }

  /** A link in this workspace's terminal: open its own browser on that address. */
  function openInBrowser(workspaceId: string, url: string) {
    if (!isDockUrl(url)) {
      void call("app.openExternal", url);
      return;
    }
    setViewerMode("docked");
    setPendingDock({ id: workspaceId, url });
    setPlace(workspaceId, { open: true, tab: "browser" });
    if (narrowRef.current && workspaceId === currentId) setNarrowSide(true);
    void setDockUrl(workspaceId, url);
  }

  /** Open a local image, video, audio, PDF, 3D model, Markdown, HTML, or code file in Code's Viewer. */
  function openFilePreview(
    workspaceId: string,
    file: Pick<ResolvedTerminalFile, "path" | "line"> & { title?: string; paths?: string[]; mode?: ViewerMode; preserveBatch?: boolean },
  ) {
    setPreviews((prev) => {
      const existing = prev[workspaceId];
      const nextPaths = file.paths
        ? file.paths
        : file.preserveBatch && existing?.paths
          ? existing.paths
          : undefined;
      return {
        ...prev,
        [workspaceId]: {
          path: file.path,
          ...(file.line ? { line: file.line } : {}),
          ...(file.title ? { title: file.title } : {}),
          ...(nextPaths ? { paths: nextPaths } : {}),
        },
      };
    });
    setPlace(workspaceId, { open: true, tab: "preview" });
    if (narrowRef.current && workspaceId === currentId) setNarrowSide(true);
    if (file.mode) setViewerMode(file.mode);
  }

  const navigateViewer = useCallback((direction: "next" | "prev") => {
    navNonce.current += 1;
    setViewerNav({ direction, nonce: navNonce.current });
  }, []);

  const openInBrowserRef = useRef(openInBrowser);
  openInBrowserRef.current = openInBrowser;
  const openFilePreviewRef = useRef(openFilePreview);
  openFilePreviewRef.current = openFilePreview;

  useEffect(() => {
    const onOpenSideBrowser = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; url?: string }>).detail;
      if (detail?.workspaceId && detail?.url) openInBrowserRef.current(detail.workspaceId, detail.url);
    };
    const onOpenViewer = (event: Event) => {
      const detail = (event as CustomEvent<{ workspaceId?: string; path?: string; line?: number; mode?: ViewerMode; title?: string }>).detail;
      const targetWs = detail?.workspaceId || currentId;
      if (targetWs && detail?.path) {
        openFilePreviewRef.current(targetWs, {
          path: detail.path,
          line: detail.line,
          mode: detail.mode,
          title: detail.title,
        });
      }
    };
    window.addEventListener("vibeforge:open-side-browser", onOpenSideBrowser);
    window.addEventListener("vibeforge:open-viewer", onOpenViewer);
    return () => {
      window.removeEventListener("vibeforge:open-side-browser", onOpenSideBrowser);
      window.removeEventListener("vibeforge:open-viewer", onOpenViewer);
    };
  }, [currentId]);

  /** Switch to Files, expand ancestor directories, and highlight `targetPath`. */
  function revealInFiles(workspaceId: string, targetPath: string) {
    setViewerMode("docked");
    revealNonce.current += 1;
    setReveals((prev) => ({ ...prev, [workspaceId]: { path: targetPath, nonce: revealNonce.current } }));
    setPlace(workspaceId, { open: true, tab: "files" });
    if (narrowRef.current && workspaceId === currentId) setNarrowSide(true);
  }

  return {
    /** The shown workspace's tab, and the panel's width. */
    side: { tab: place.tab, width },
    setTab,
    setWidth,
    viewerMode,
    setViewerMode,
    exitFullscreenToPrior,
    viewerNav,
    navigateViewer,
    /** A drag of its edge ended: keep the width it ended on. */
    endResize: () => {
      resizing.current = false;
      setDragsDone((count) => count + 1);
    },
    /** True while its edge is being dragged: the width is saved once the drag ends. */
    resizing,
    narrow,
    open,
    setOpen,
    /** The address a workspace's browser shows. */
    dockUrl: (workspace: Workspace) => (pendingDock?.id === workspace.id ? pendingDock.url : workspace.dockUrl),
    previewFor: (workspaceId: string): PreviewTarget | null => previews[workspaceId] ?? null,
    revealFor: (workspaceId: string): RevealTarget | null => reveals[workspaceId] ?? null,
    rememberDock,
    openInBrowser,
    openFilePreview,
    revealInFiles,
    /** A removed workspace: drop its address, if one was on its way, and how its panel was left. */
    forgetDock: (workspaceId: string) => {
      setPendingDock((prev) => (prev?.id === workspaceId ? null : prev));
      setPreviews((prev) => {
        if (!(workspaceId in prev)) return prev;
        const next = { ...prev };
        delete next[workspaceId];
        return next;
      });
      setReveals((prev) => {
        if (!(workspaceId in prev)) return prev;
        const next = { ...prev };
        delete next[workspaceId];
        return next;
      });
      forget(SIDE_SCOPE, workspaceId);
    },
  };
}

/** The panel itself, beside the panes: the workspace's files, browser, or integrated Viewer. Drag its edge to resize. */
export function CodeSide({
  panel,
  workspace,
  active,
  onInsert,
}: {
  panel: CodeSidePanel;
  workspace: Workspace;
  active: boolean;
  onInsert: (path: string) => void;
}) {
  const t = useT();
  const { side, setTab, setWidth, narrow, viewerMode, setViewerMode, exitFullscreenToPrior } = panel;
  const preview = panel.previewFor(workspace.id);
  const reveal = panel.revealFor(workspace.id);

  const isViewerTab = side.tab === "preview";
  const effectiveMode: ViewerMode = isViewerTab && active ? viewerMode : "docked";
  const isExpanded = effectiveMode === "expanded";
  const isFullscreen = effectiveMode === "fullscreen";
  const dockedWidth = narrow ? Math.min(side.width, 300) : side.width;

  // Exit OS fullscreen cleanly if the user switches away from Code view via the top rail or shortcuts.
  useEffect(() => {
    if (!active && viewerMode === "fullscreen") {
      setViewerMode("expanded");
    }
  }, [active, viewerMode, setViewerMode]);

  // Register a screen-covering layer while expanded or fullscreen so native Browser/Dock views hide cleanly underneath.
  useLayer(
    isExpanded || isFullscreen
      ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight }
      : null,
  );

  const startResize = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = side.width;
    const target = event.currentTarget as HTMLElement;
    target.classList.add("dragging");
    panel.resizing.current = true;
    const maxWidth = Math.min(1200, Math.max(360, window.innerWidth - 220));
    const move = (moveEvent: PointerEvent) => {
      const width = Math.min(maxWidth, Math.max(240, startWidth - (moveEvent.clientX - startX)));
      setWidth(width);
    };
    const up = () => {
      target.classList.remove("dragging");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      panel.endResize();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  };

  return (
    <>
      {/* Preserve the exact flex slot width while expanded/fullscreen so terminals behind Viewer never reflow. */}
      {(isExpanded || isFullscreen) && (
        <div className="side-panel-spacer" style={{ width: dockedWidth }} aria-hidden />
      )}
      <aside
        className={`side-panel${isExpanded ? " is-viewer-expanded" : ""}${isFullscreen ? " is-viewer-fullscreen" : ""}${narrow && !isExpanded && !isFullscreen ? " is-narrow-overlay" : ""}`}
        style={isExpanded || isFullscreen ? undefined : { width: dockedWidth }}
        data-viewer-mode={effectiveMode}
      >
        {!isExpanded && !isFullscreen && !narrow && <div className="side-resize" onPointerDown={startResize} />}
        {!isExpanded && !isFullscreen && (
          <div className="side-tabs">
            <Button size="sm" variant="ghost" icon={FolderTree} pressed={side.tab === "files"} onClick={() => setTab("files")}>
              {t("code.files")}
            </Button>
            <Button size="sm" variant="ghost" icon={Globe} pressed={side.tab === "browser"} onClick={() => setTab("browser")}>
              {t("code.browser")}
            </Button>
            <Button size="sm" variant="ghost" icon={Eye} pressed={side.tab === "preview"} onClick={() => setTab("preview")}>
              {t("code.preview")}
            </Button>
            <span className="grow" />
            {isViewerTab && (
              <>
                <Button size="sm" variant="ghost" icon={Maximize2} tip={t("viewer.expand")} onClick={() => setViewerMode("expanded")} />
                <Button size="sm" variant="ghost" icon={Expand} tip={t("viewer.fullscreen")} onClick={() => setViewerMode("fullscreen")} />
              </>
            )}
            <Button size="sm" variant="ghost" icon={X} tip={t("code.hideSide")} onClick={() => panel.setOpen(false)} />
          </div>
        )}
        <Suspense fallback={null}>
          {side.tab === "files" ? (
            <FilesPanel
              root={workspace.path}
              onInsert={onInsert}
              onPreview={(filePath) => panel.openFilePreview(workspace.id, { path: filePath })}
              reveal={reveal}
            />
          ) : side.tab === "preview" ? (
            <PreviewPanel
              workspaceId={workspace.id}
              workspaceRoot={workspace.path}
              filePath={preview?.path ?? null}
              line={preview?.line}
              title={preview?.title}
              batchPaths={preview?.paths}
              mode={effectiveMode}
              navSignal={panel.viewerNav}
              onSelectFile={(targetPath, opts) =>
                panel.openFilePreview(workspace.id, { path: targetPath, preserveBatch: opts?.preserveBatch })
              }
              onModeChange={(next) => {
                if (effectiveMode === "fullscreen" && next === "expanded") exitFullscreenToPrior();
                else setViewerMode(next);
              }}
              onClose={() => panel.setOpen(false)}
              onReveal={(filePath) => panel.revealInFiles(workspace.id, filePath)}
              onLink={(url) => panel.openInBrowser(workspace.id, url)}
            />
          ) : (
            <DockPanel key={workspace.id} workspaceId={workspace.id} url={panel.dockUrl(workspace)} onUrl={panel.rememberDock} visible={active && panel.open && side.tab === "browser"} />
          )}
        </Suspense>
      </aside>
    </>
  );
}
