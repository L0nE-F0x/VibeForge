import {
  Box,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Expand,
  ExternalLink,
  Eye,
  FileImage,
  FileText,
  Film,
  FolderOpen,
  FolderTree,
  Minimize2,
  MoreHorizontal,
  Music,
  PanelBottomClose,
  PanelBottomOpen,
  Radio,
  RefreshCw,
  ShieldAlert,
  Shrink,
  Upload,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  FilePreviewData,
  TerminalFileKind,
  ViewerArtifact,
  ViewerContextData,
  ViewerMode,
} from "../../../shared/api.js";
import { formatBytes } from "../../../shared/browser.js";
import { viewerKindBadge } from "../../../shared/viewer.js";
import { call, errorText, on } from "../../api.js";
import { PATH_MIME } from "../../components/Terminal.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Menu, Notice, Popover, Skeleton, type MenuEntry } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useShownPath } from "../../privacy.js";
import { useToast } from "../../state.js";
import { DocumentViewer } from "./viewer/DocumentViewer.js";
import { ImageViewer, type ImageViewerHandle } from "./viewer/ImageViewer.js";
import { MediaViewer } from "./viewer/MediaViewer.js";
import { Model3DViewer, type Model3DViewerHandle } from "./viewer/Model3DViewer.js";

function isInsideRoot(root: string, targetPath: string): boolean {
  const normRoot = root.endsWith("/") ? root : `${root}/`;
  return targetPath === root || targetPath.startsWith(normRoot);
}

function kindIcon(kind: TerminalFileKind) {
  if (kind === "image") return FileImage;
  if (kind === "video") return Film;
  if (kind === "audio") return Music;
  if (kind === "model3d") return Box;
  if (kind === "text" || kind === "html") return Code2;
  return FileText;
}

/** Lazy thumbnail for image cards/filmstrip items using pre-registered or on-demand `vf-viewer://` URLs. */
function ViewerThumb({ filePath, alt, mediaUrl }: { filePath: string; alt: string; mediaUrl?: string }) {
  const [url, setUrl] = useState<string | null>(mediaUrl ?? null);
  useEffect(() => {
    if (mediaUrl) {
      setUrl(mediaUrl);
      return;
    }
    let alive = true;
    void call("files.viewerMediaUrl", filePath)
      .then((next) => {
        if (alive && next) setUrl(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [filePath, mediaUrl]);
  if (!url) {
    return (
      <span className="viewer-thumb-fallback">
        <FileImage size={14} className="faint" />
      </span>
    );
  }
  return <img src={url} alt={alt} className="viewer-thumb-img" loading="lazy" decoding="async" draggable={false} />;
}

export interface ViewerPanelProps {
  workspaceId: string;
  workspaceRoot: string;
  filePath: string | null;
  line?: number;
  title?: string;
  batchPaths?: string[];
  mode: ViewerMode;
  navSignal?: { direction: "next" | "prev"; nonce: number } | null;
  onSelectFile: (targetPath: string, opts?: { preserveBatch?: boolean }) => void;
  onModeChange: (mode: ViewerMode) => void;
  onClose: () => void;
  onReveal: (targetPath: string) => void;
  onLink: (url: string) => void;
}

type StripScope = "related" | "folder" | "recent";

/**
 * VibeForge's integrated File Viewer: streams images, video, audio, PDFs, 3D models, Markdown,
 * isolated HTML, CSV/TSV, JSON, and syntax-highlighted code with zoom/pan, related-file filmstrip,
 * Recent Outputs discovery, drag-and-drop, full-interior expansion, and fullscreen.
 */
export function PreviewPanel({
  workspaceId,
  workspaceRoot,
  filePath,
  line,
  title,
  batchPaths,
  mode,
  navSignal,
  onSelectFile,
  onModeChange,
  onClose,
  onReveal,
  onLink,
}: ViewerPanelProps) {
  const t = useT();
  const { push, fail } = useToast();
  const shownPath = useShownPath();
  const rootRef = useRef<HTMLDivElement>(null);
  const imageRef = useRef<ImageViewerHandle>(null);
  const modelRef = useRef<Model3DViewerHandle>(null);

  const [data, setData] = useState<FilePreviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const [liveReload, setLiveReload] = useState(true);
  const [liveChange, setLiveChange] = useState({ path: "", revision: 0 });
  const revision = liveChange.path === filePath ? liveChange.revision : 0;
  const [context, setContext] = useState<ViewerContextData | null>(null);
  const [recentEmpty, setRecentEmpty] = useState<ViewerArtifact[]>([]);
  const [stripScope, setStripScope] = useState<StripScope>("related");
  const [stripOpen, setStripOpen] = useState(true);
  const [dragOver, setDragOver] = useState(false);
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);

  // Keep the current view in place during a Live refresh. Only manual loads show the spinner.
  useEffect(() => {
    setLoading(Boolean(filePath));
    setError(null);
  }, [filePath, refreshKey]);

  // One reader for manual and live changes. A slower, older result must never win.
  useEffect(() => {
    if (!filePath) {
      setData(null);
      return;
    }
    let cancelled = false;
    void call("files.readPreview", filePath).then(
      (next) => {
        if (cancelled) return;
        // The media token is stable for the same path. Make Chromium load new bytes even
        // when the generator preserves the file size and modification time.
        setData(next.mediaUrl && (revision || refreshKey)
          ? { ...next, mediaUrl: next.mediaUrl + "?revision=" + revision + "-" + refreshKey }
          : next);
        setError(null);
        setLoading(false);
      },
      (err: unknown) => {
        if (cancelled) return;
        setData(null);
        setError(errorText(err));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [filePath, refreshKey, revision]);

  // Switching siblings changes the listener's target, not the recursive workspace watch.
  const normRoot = workspaceRoot.replace(/\/+$/, "");
  const relTarget = filePath?.startsWith(`${normRoot}/`) ? filePath.slice(normRoot.length + 1) : null;
  const watchRoot = liveReload && relTarget ? workspaceRoot : null;
  useEffect(() => {
    if (!watchRoot) return;
    void call("files.watch", watchRoot).catch(() => undefined);
    return () => {
      void call("files.watch", null).catch(() => undefined);
    };
  }, [watchRoot]);

  useEffect(() => {
    if (!watchRoot || !filePath || !relTarget) return;
    let timer = 0;
    const off = on("files-changed", (event) => {
      if (event.root.replace(/\/+$/, "") !== normRoot) return;
      if (event.paths.length && !event.paths.some((p) => !p || p === relTarget || relTarget.startsWith(p + "/"))) {
        return;
      }
      if (timer) return;
      timer = window.setTimeout(() => {
        timer = 0;
        setLiveChange((previous) => ({ path: filePath, revision: previous.revision + 1 }));
      }, 200);
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, [watchRoot, normRoot, filePath, relTarget]);

  // Load sibling files + recent workspace outputs when viewing a file, or populate the empty state.
  useEffect(() => {
    let cancelled = false;
    if (filePath) {
      void call("files.viewerContext", filePath, workspaceId)
        .then((next) => {
          if (!cancelled) setContext(next);
        })
        .catch(() => {
          if (!cancelled) setContext(null);
        });
    } else {
      setContext(null);
      void call("files.viewerRecent", workspaceId)
        .then((list) => {
          if (!cancelled) setRecentEmpty(list);
        })
        .catch(() => {
          if (!cancelled) setRecentEmpty([]);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [filePath, workspaceId, refreshKey]);

  // Fallback Blob URL when `bytes` is returned without `mediaUrl` (e.g. non-streaming test harness).
  const blobUrl = useMemo(() => {
    if (data?.mediaUrl || !data?.bytes || !data.mime) return null;
    return URL.createObjectURL(new Blob([data.bytes as Uint8Array<ArrayBuffer>], { type: data.mime }));
  }, [data]);
  useEffect(() => {
    if (!blobUrl) return;
    return () => URL.revokeObjectURL(blobUrl);
  }, [blobUrl]);

  const mediaSrc = data?.mediaUrl ?? blobUrl ?? null;

  // Build navigable gallery items depending on active scope (explicit batch / same-kind siblings / folder / recent).
  const galleryItems = useMemo<Array<{ path: string; name: string; kind: TerminalFileKind; mediaUrl?: string }>>(() => {
    if (!filePath) return [];
    const currentKind: TerminalFileKind = data?.kind ?? "other";
    const siblings = context?.siblings ?? [];
    const recent = context?.recent ?? [];

    if (stripScope === "recent") {
      return recent.map((item) => ({ path: item.path, name: item.name, kind: item.kind, mediaUrl: item.mediaUrl }));
    }
    if (stripScope === "folder") {
      return siblings.map((item) => ({ path: item.path, name: item.name, kind: item.kind, mediaUrl: item.mediaUrl }));
    }
    // "related": prefer explicit multi-file batch when present, otherwise same-kind siblings in the same folder.
    if (batchPaths && batchPaths.length > 1) {
      const lookup = new Map([...siblings, ...recent].map((item) => [item.path, item]));
      return batchPaths.map((p) => {
        const hit = lookup.get(p);
        return {
          path: p,
          name: hit?.name ?? p.split("/").pop() ?? p,
          kind: hit?.kind ?? (p === filePath ? currentKind : "other"),
          mediaUrl: hit?.mediaUrl,
        };
      });
    }
    const sameKind = siblings.filter((item) => item.kind === currentKind);
    if (sameKind.length > 1) {
      return sameKind.map((item) => ({ path: item.path, name: item.name, kind: item.kind, mediaUrl: item.mediaUrl }));
    }
    if (siblings.length > 1) {
      return siblings.map((item) => ({ path: item.path, name: item.name, kind: item.kind, mediaUrl: item.mediaUrl }));
    }
    return recent.length > 1 ? recent.map((item) => ({ path: item.path, name: item.name, kind: item.kind, mediaUrl: item.mediaUrl })) : [];
  }, [filePath, data?.kind, context, stripScope, batchPaths]);

  const currentIndex = useMemo(
    () => (filePath ? galleryItems.findIndex((item) => item.path === filePath) : -1),
    [galleryItems, filePath],
  );

  const stepGallery = useCallback(
    (delta: -1 | 1) => {
      if (galleryItems.length < 2) return;
      const base = currentIndex >= 0 ? currentIndex : 0;
      const next = galleryItems[(base + delta + galleryItems.length) % galleryItems.length];
      if (next) onSelectFile(next.path, { preserveBatch: stripScope === "related" && Boolean(batchPaths?.length) });
    },
    [galleryItems, currentIndex, onSelectFile, stripScope, batchPaths],
  );

  // Respond to Viby `viewer-nav` (`next` / `prev`) events.
  const lastNavNonce = useRef(0);
  useEffect(() => {
    if (!navSignal || navSignal.nonce === lastNavNonce.current) return;
    lastNavNonce.current = navSignal.nonce;
    stepGallery(navSignal.direction === "next" ? 1 : -1);
  }, [navSignal, stepGallery]);

  // Report live Viewer state to main process so Viby always knows what's open and in which mode.
  useEffect(() => {
    void call("viewer.reportState", {
      open: true,
      mode,
      workspaceId,
      path: data?.path ?? filePath ?? null,
      name: data?.name ?? (filePath ? filePath.split("/").pop() ?? filePath : null),
      kind: data?.kind ?? null,
      title: title ?? null,
      line: line ?? null,
      galleryPaths: galleryItems.map((item) => item.path),
      galleryIndex: currentIndex,
    }).catch(() => undefined);
  }, [mode, workspaceId, data?.path, data?.name, data?.kind, filePath, title, line, galleryItems, currentIndex]);

  // Keep keyboard focus handy when expanding/fullscreening so Escape, arrows, and zoom keys work immediately.
  useEffect(() => {
    if (mode !== "docked") {
      rootRef.current?.focus({ preventScroll: true });
    }
  }, [mode]);

  // Global Escape/arrow/zoom handler ONLY while expanded or fullscreen; docked shortcuts stay scoped to rootRef `onKeyDown`.
  const handleViewerKey = useCallback(
    (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (event.ctrlKey || event.altKey || event.metaKey) return;

      const key = event.key;
      if (key === "Escape") {
        if (mode === "fullscreen") {
          event.preventDefault();
          event.stopPropagation();
          onModeChange("expanded");
          return;
        }
        if (mode === "expanded") {
          event.preventDefault();
          event.stopPropagation();
          onModeChange("docked");
          return;
        }
        return;
      }
      if (key === "ArrowLeft" || key === "[") {
        if (galleryItems.length > 1) {
          event.preventDefault();
          stepGallery(-1);
        }
        return;
      }
      if (key === "ArrowRight" || key === "]") {
        if (galleryItems.length > 1) {
          event.preventDefault();
          stepGallery(1);
        }
        return;
      }
      if (key === "f" || key === "F") {
        event.preventDefault();
        if (event.shiftKey) onModeChange(mode === "fullscreen" ? "expanded" : "fullscreen");
        else onModeChange(mode === "docked" ? "expanded" : "docked");
        return;
      }
      if (data?.kind === "image") {
        if (key === "+" || key === "=") {
          event.preventDefault();
          imageRef.current?.zoomIn();
        } else if (key === "-") {
          event.preventDefault();
          imageRef.current?.zoomOut();
        } else if (key === "0") {
          event.preventDefault();
          imageRef.current?.fit();
        } else if (key === "1") {
          event.preventDefault();
          imageRef.current?.actualSize();
        } else if (key === "r" || key === "R") {
          event.preventDefault();
          imageRef.current?.rotate();
        } else if (key === "g" || key === "G") {
          event.preventDefault();
          imageRef.current?.cycleBackdrop();
        }
      } else if (data?.kind === "model3d" && (key === "r" || key === "R" || key === "0")) {
        event.preventDefault();
        modelRef.current?.resetView();
      }
    },
    [mode, onModeChange, galleryItems.length, stepGallery, data?.kind],
  );

  useEffect(() => {
    if (mode === "docked") return;
    window.addEventListener("keydown", handleViewerKey, true);
    return () => window.removeEventListener("keydown", handleViewerKey, true);
  }, [mode, handleViewerKey]);

  const openDefault = (target: string) => {
    void call("app.openPath", target).catch((err) => fail(err, t("preview.openFailed")));
  };
  const showFolder = (target: string) => {
    void call("app.showInFolder", target).catch((err) => fail(err, t("preview.openFailed")));
  };
  const copyPath = (target: string) => {
    void call("app.copyText", target)
      .then(() => push("success", t("voice.copied")))
      .catch((err) => fail(err));
  };
  const pickFile = () => {
    void call("files.viewerPick", workspaceRoot)
      .then((picked) => {
        if (picked) onSelectFile(picked);
      })
      .catch((err) => fail(err, t("preview.openFailed")));
  };

  // Drag-and-drop any file from Files panel or desktop directly onto Viewer.
  const onDragOver = (event: React.DragEvent) => {
    const types = event.dataTransfer.types;
    if (types.includes(PATH_MIME) || types.includes("Files")) {
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      if (!dragOver) setDragOver(true);
    }
  };
  const onDragLeave = (event: React.DragEvent) => {
    if (event.currentTarget.contains(event.relatedTarget as Node)) return;
    setDragOver(false);
  };
  const onDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setDragOver(false);
    const internal = event.dataTransfer.getData(PATH_MIME);
    if (internal) {
      onSelectFile(internal);
      return;
    }
    const dropped = event.dataTransfer.files[0];
    if (dropped && window.vibeforge?.pathForFile) {
      const realPath = window.vibeforge.pathForFile(dropped);
      if (realPath) onSelectFile(realPath);
    }
  };

  // ---------------------------------------------------------------- Empty / Recent Outputs state
  if (!filePath) {
    return (
      <div
        ref={rootRef}
        tabIndex={-1}
        className={`viewer-root${dragOver ? " is-drag-over" : ""}`}
        data-testid="viewer-panel"
        data-mode={mode}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onKeyDown={(event) => {
          if (mode === "docked") handleViewerKey(event.nativeEvent);
        }}
      >
        <div className="dock-bar viewer-bar">
          <span className="truncate grow" style={{ fontSize: "var(--fs-xs)", color: "var(--fg-2)", fontWeight: 600 }}>
            {t("viewer.recentTitle")}
          </span>
          <Button size="sm" variant="ghost" icon={Upload} onClick={pickFile}>
            {t("viewer.openFile")}
          </Button>
          <Button
          size="sm"
          variant="ghost"
          icon={Radio}
          pressed={liveReload}
          tip={t("viewer.liveTip")}
          data-testid="viewer-live-toggle"
          onClick={() => setLiveReload((v) => !v)}
        >
          {t("viewer.live")}
        </Button>
        <Button size="sm" variant="ghost" icon={RefreshCw} tip={t("common.refresh")} onClick={() => setRefreshKey((k) => k + 1)} />
          {mode !== "docked" && (
            <>
              <span className="toolbar-sep" />
              <Button size="sm" variant="ghost" icon={Minimize2} tip={t("viewer.restore")} onClick={() => onModeChange("docked")}>
                {t("viewer.restoreShort")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                icon={mode === "fullscreen" ? Shrink : Expand}
                pressed={mode === "fullscreen"}
                tip={mode === "fullscreen" ? t("viewer.exitFullscreen") : t("viewer.fullscreen")}
                onClick={() => onModeChange(mode === "fullscreen" ? "expanded" : "fullscreen")}
              />
              <Button size="sm" variant="ghost" icon={X} tip={t("code.hideSide")} onClick={onClose} />
            </>
          )}
        </div>

        <div className="viewer-empty-body">
          {recentEmpty.length > 0 ? (
            <div className="viewer-recent-grid" data-testid="viewer-recent-grid">
              {recentEmpty.map((item) => {
                const Icon = kindIcon(item.kind);
                return (
                  <button
                    key={item.path}
                    type="button"
                    className="viewer-recent-card"
                    onClick={() => onSelectFile(item.path)}
                    {...tipProps(shownPath(item.path), { side: "top" })}
                  >
                    <div className="viewer-recent-thumb">
                      {item.kind === "image" ? (
                        <ViewerThumb filePath={item.path} alt={item.name} />
                      ) : (
                        <Icon size={20} className="accent-text" />
                      )}
                      <span className="viewer-badge mono">{viewerKindBadge(item.kind, item.path)}</span>
                    </div>
                    <div className="viewer-recent-meta">
                      <span className="truncate">{item.title || item.name}</span>
                      <span className="faint mono truncate" style={{ fontSize: "10px" }}>
                        {item.relPath || formatBytes(item.size)}
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="dock-message" style={{ position: "static", flex: 1 }}>
              <Eye size={26} className="accent-text" />
              <strong style={{ color: "var(--fg)" }}>{t("preview.empty.title")}</strong>
              <span>{t("preview.empty.body")}</span>
              <div className="hstack wrap" style={{ gap: 8, justifyContent: "center", marginTop: 6 }}>
                <Button size="sm" variant="primary" icon={Upload} onClick={pickFile}>
                  {t("viewer.openFile")}
                </Button>
              </div>
              <span className="faint mono" style={{ fontSize: "var(--fs-xs)", marginTop: 6 }}>
                {t("viewer.cliTip")}
              </span>
            </div>
          )}
        </div>
      </div>
    );
  }

  // ---------------------------------------------------------------- Active File View
  const activePath = data?.path || filePath;
  const displayName = title || data?.name || filePath.split("/").pop() || filePath;
  const canReveal = isInsideRoot(workspaceRoot, activePath);
  const badge = data ? viewerKindBadge(data.kind, activePath) : "";
  const isMissing = Boolean(!loading && error && /not be found|ENOENT|not found/i.test(error));

  const moreMenuItems: MenuEntry[] = [
    { label: t("viewer.openFile"), icon: Upload, onSelect: pickFile },
    { label: t("terminal.link.copyPath"), icon: Copy, onSelect: () => copyPath(activePath) },
    ...(canReveal ? [{ label: t("terminal.link.revealInFiles"), icon: FolderTree, onSelect: () => onReveal(activePath) }] : []),
    { label: t("terminal.link.showInFolder"), icon: FolderOpen, onSelect: () => showFolder(activePath) },
    ...(!data?.blocked && !isMissing
      ? [{ label: t("terminal.link.openDefaultApp"), icon: ExternalLink, onSelect: () => openDefault(activePath) }]
      : []),
  ];

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      className={`viewer-root${dragOver ? " is-drag-over" : ""}`}
      data-testid="viewer-panel"
      data-mode={mode}
      data-path={activePath}
      data-kind={data?.kind ?? ""}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
      onKeyDown={(event) => {
        if (mode === "docked") handleViewerKey(event.nativeEvent);
      }}
    >
      {/* Primary Viewer header bar */}
      <div className="dock-bar viewer-bar" role="toolbar" aria-label={t("code.preview")}>
        {badge && <span className="viewer-kind-tag mono">{badge}</span>}
        <span
          className="truncate grow mono viewer-title"
          {...tipProps(shownPath(activePath))}
        >
          {displayName}
          {line ? `:${line}` : ""}
        </span>

        {galleryItems.length > 1 && (
          <div className="viewer-pager" role="group" aria-label={t("viewer.galleryNav")}>
            <Button size="sm" variant="ghost" icon={ChevronLeft} tip={t("viewer.prevFile")} onClick={() => stepGallery(-1)} />
            <span className="mono viewer-pager-count" data-testid="viewer-pager-count">
              {currentIndex >= 0 ? `${currentIndex + 1}/${galleryItems.length}` : `${galleryItems.length}`}
            </span>
            <Button size="sm" variant="ghost" icon={ChevronRight} tip={t("viewer.nextFile")} onClick={() => stepGallery(1)} />
          </div>
        )}

        <Button
          size="sm"
          variant="ghost"
          icon={Radio}
          pressed={liveReload}
          tip={t("viewer.liveTip")}
          data-testid="viewer-live-toggle"
          onClick={() => setLiveReload((v) => !v)}
        >
          {t("viewer.live")}
        </Button>
        <Button size="sm" variant="ghost" icon={RefreshCw} tip={t("common.refresh")} onClick={() => setRefreshKey((k) => k + 1)} />

        {mode === "docked" ? (
          <>
            {!data?.blocked && !isMissing && (
              <Button size="sm" variant="ghost" icon={ExternalLink} tip={t("terminal.link.openDefaultApp")} onClick={() => openDefault(activePath)} />
            )}
            <Button
              size="sm"
              variant="ghost"
              icon={MoreHorizontal}
              tip={t("orch.moreTools")}
              aria-label={t("orch.moreTools")}
              onClick={(event) => setMoreAnchor(event.currentTarget)}
            />
          </>
        ) : (
          <>
            <Button size="sm" variant="ghost" icon={Copy} tip={t("terminal.link.copyPath")} onClick={() => copyPath(activePath)} />
            {canReveal && (
              <Button size="sm" variant="ghost" icon={FolderTree} tip={t("terminal.link.revealInFiles")} onClick={() => onReveal(activePath)} />
            )}
            <Button size="sm" variant="ghost" icon={FolderOpen} tip={t("terminal.link.showInFolder")} onClick={() => showFolder(activePath)} />
            {!data?.blocked && !isMissing && (
              <Button size="sm" variant="ghost" icon={ExternalLink} tip={t("terminal.link.openDefaultApp")} onClick={() => openDefault(activePath)} />
            )}
            <Button size="sm" variant="ghost" icon={Upload} tip={t("viewer.openFile")} onClick={pickFile} />
            <span className="toolbar-sep" />
            <Button
              size="sm"
              variant="ghost"
              icon={Minimize2}
              tip={t("viewer.restore")}
              aria-label={t("viewer.restore")}
              onClick={() => onModeChange("docked")}
            >
              {t("viewer.restoreShort")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={mode === "fullscreen" ? Shrink : Expand}
              pressed={mode === "fullscreen"}
              tip={mode === "fullscreen" ? t("viewer.exitFullscreen") : t("viewer.fullscreen")}
              aria-label={mode === "fullscreen" ? t("viewer.exitFullscreen") : t("viewer.fullscreen")}
              onClick={() => onModeChange(mode === "fullscreen" ? "expanded" : "fullscreen")}
            />
            <Button size="sm" variant="ghost" icon={X} tip={t("code.hideSide")} aria-label={t("code.hideSide")} onClick={onClose} />
          </>
        )}
      </div>
      {moreAnchor && (
        <Popover anchor={moreAnchor} onClose={() => setMoreAnchor(null)}>
          <Menu onClose={() => setMoreAnchor(null)} items={moreMenuItems} />
        </Popover>
      )}

      {/* Main Viewer canvas */}
      <div className="preview-body viewer-body">
        {loading && (
          <div style={{ padding: 16 }}>
            <Skeleton rows={6} />
          </div>
        )}

        {!loading && error && (
          <div className="dock-message" style={{ position: "static", flex: 1 }} data-testid="viewer-error-state">
            <FileText size={26} className="accent-text" />
            <strong style={{ color: "var(--fg)" }}>{isMissing ? t("viewer.missingTitle") : displayName}</strong>
            <div style={{ maxWidth: 420 }}>
              <Notice tone="bad">{error}</Notice>
            </div>
            <div className="hstack wrap" style={{ gap: 8, justifyContent: "center", marginTop: 8 }}>
              <Button size="sm" icon={RefreshCw} onClick={() => setRefreshKey((k) => k + 1)}>
                {t("common.tryAgain")}
              </Button>
              <Button size="sm" icon={FolderOpen} onClick={() => showFolder(activePath)}>
                {t("terminal.link.showInFolder")}
              </Button>
              <Button size="sm" icon={Upload} onClick={pickFile}>
                {t("viewer.openFile")}
              </Button>
            </div>
          </div>
        )}

        {!loading && !error && data?.blocked && (
          <div className="dock-message" style={{ position: "static", flex: 1 }} data-testid="viewer-blocked-state">
            <ShieldAlert size={26} className="accent-text" />
            <strong style={{ color: "var(--fg)" }}>{t("terminal.link.protectedBlocked")}</strong>
            <span>{t("viewer.protectedBody")}</span>
          </div>
        )}

        {!loading && !error && data && !data.blocked && (
          <>
            {data.kind === "image" && !data.tooLarge && mediaSrc && (
              <ImageViewer data={data} mediaSrc={mediaSrc} viewerRef={imageRef} />
            )}

            {(data.kind === "video" || data.kind === "audio") && !data.tooLarge && mediaSrc && (
              <MediaViewer data={data} mediaSrc={mediaSrc} onOpenDefault={() => openDefault(data.path)} />
            )}

            {(data.kind === "pdf" || data.kind === "html" || data.kind === "markdown" || data.kind === "text") && !data.tooLarge && (
              <DocumentViewer
                data={data}
                mediaSrc={mediaSrc}
                line={line}
                onLink={onLink}
                onOpenFile={(targetPath) => onSelectFile(targetPath)}
                onOpenDefault={() => openDefault(data.path)}
              />
            )}

            {data.kind === "model3d" && !data.tooLarge && (
              <Model3DViewer
                data={data}
                mediaSrc={mediaSrc}
                onOpenDefault={() => openDefault(data.path)}
                viewerRef={modelRef}
              />
            )}

            {(data.tooLarge || data.kind === "other" || data.kind === "executable" || data.kind === "dir") && (
              <div className="dock-message" style={{ position: "static", flex: 1 }} data-testid="viewer-unsupported-state">
                <FileText size={28} className="accent-text" />
                <strong style={{ color: "var(--fg)" }}>{data.name}</strong>
                <span>
                  {data.tooLarge
                    ? t("preview.tooLarge", { size: formatBytes(data.size) })
                    : data.kind === "executable"
                      ? t("viewer.executableNote")
                      : data.size > 0
                        ? `${formatBytes(data.size)} · ${t("preview.noInline")}`
                        : t("preview.noInline")}
                </span>
                <div className="hstack wrap" style={{ gap: 8, justifyContent: "center", marginTop: 8 }}>
                  {data.kind !== "executable" && (
                    <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openDefault(data.path)}>
                      {t("terminal.link.openDefaultApp")}
                    </Button>
                  )}
                  <Button size="sm" icon={FolderOpen} onClick={() => showFolder(data.path)}>
                    {t("terminal.link.showInFolder")}
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Bottom related-outputs / filmstrip bar */}
      {galleryItems.length > 1 && (
        <div className={`viewer-strip${stripOpen ? "" : " is-collapsed"}`} data-testid="viewer-strip">
          <div className="viewer-strip-head">
            <div className="hstack" style={{ gap: 2 }}>
              <button
                type="button"
                className={`viewer-scope-btn${stripScope === "related" ? " is-active" : ""}`}
                onClick={() => setStripScope("related")}
              >
                {t("viewer.scopeRelated")}
              </button>
              <button
                type="button"
                className={`viewer-scope-btn${stripScope === "folder" ? " is-active" : ""}`}
                onClick={() => setStripScope("folder")}
              >
                {t("viewer.scopeFolder")}
              </button>
              <button
                type="button"
                className={`viewer-scope-btn${stripScope === "recent" ? " is-active" : ""}`}
                onClick={() => setStripScope("recent")}
              >
                {t("viewer.scopeRecent")}
              </button>
            </div>
            <span className="grow" />
            <Button
              size="sm"
              variant="ghost"
              icon={stripOpen ? PanelBottomClose : PanelBottomOpen}
              tip={stripOpen ? t("viewer.hideStrip") : t("viewer.showStrip")}
              onClick={() => setStripOpen((v) => !v)}
            />
          </div>
          {stripOpen && (
            <div className="viewer-strip-list" role="listbox" aria-label={t("viewer.galleryNav")}>
              {galleryItems.map((item) => {
                const active = item.path === activePath;
                const Icon = kindIcon(item.kind);
                return (
                  <button
                    key={item.path}
                    type="button"
                    role="option"
                    aria-selected={active}
                    className={`viewer-strip-item${active ? " is-active" : ""}${item.kind === "image" ? " is-image" : ""}`}
                    onClick={() => onSelectFile(item.path, { preserveBatch: stripScope === "related" && Boolean(batchPaths?.length) })}
                    {...tipProps(item.name, { side: "top" })}
                  >
                    {item.kind === "image" ? (
                      <ViewerThumb filePath={item.path} alt={item.name} mediaUrl={item.mediaUrl} />
                    ) : (
                      <span className="viewer-strip-file">
                        <Icon size={13} className={active ? "accent-text" : "faint"} />
                        <span className="truncate">{item.name}</span>
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
