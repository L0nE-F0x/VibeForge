import { ExternalLink, Eye, FileText, FolderOpen, FolderTree, Music, RefreshCw, ShieldAlert } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FilePreviewData } from "../../../shared/api.js";
import { formatBytes } from "../../../shared/browser.js";
import { call, errorText } from "../../api.js";
import { Prose } from "../../components/Prose.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Notice, Skeleton } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useShownPath } from "../../privacy.js";
import { useToast } from "../../state.js";

function isInsideRoot(root: string, targetPath: string): boolean {
  const normRoot = root.endsWith("/") ? root : `${root}/`;
  return targetPath === root || targetPath.startsWith(normRoot);
}

/**
 * Quick file & media preview inside Code's side panel: Markdown via `Prose`, images/audio/video
 * via revocable `Blob` URLs, and bounded text with optional line highlight.
 */
export function PreviewPanel({
  workspaceRoot,
  filePath,
  line,
  onReveal,
  onLink,
}: {
  workspaceRoot: string;
  filePath: string | null;
  line?: number;
  onReveal: (targetPath: string) => void;
  onLink: (url: string) => void;
}) {
  const t = useT();
  const { fail } = useToast();
  const shownPath = useShownPath();
  const [data, setData] = useState<FilePreviewData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const lineRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    if (!filePath) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void call("files.readPreview", filePath).then(
      (next) => {
        if (cancelled) return;
        setData(next);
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
  }, [filePath, refreshKey]);

  useEffect(() => load(), [load]);

  const blobUrl = useMemo(() => {
    if (!data?.bytes || !data.mime) return null;
    const copy = new Uint8Array(data.bytes.byteLength);
    copy.set(data.bytes);
    return URL.createObjectURL(new Blob([copy], { type: data.mime }));
  }, [data]);

  useEffect(() => {
    if (!blobUrl) return;
    return () => URL.revokeObjectURL(blobUrl);
  }, [blobUrl]);

  useEffect(() => {
    if (line && lineRef.current) {
      lineRef.current.scrollIntoView({ block: "center" });
    }
  }, [line, data]);

  const openDefault = (target: string) => {
    void call("app.openPath", target).catch((err) => fail(err, t("preview.openFailed")));
  };
  const showFolder = (target: string) => {
    void call("app.showInFolder", target).catch((err) => fail(err, t("preview.openFailed")));
  };

  if (!filePath) {
    return (
      <div className="dock-view">
        <div className="dock-message">
          <Eye size={26} className="accent-text" />
          <strong style={{ color: "var(--fg)" }}>{t("preview.empty.title")}</strong>
          <span>{t("preview.empty.body")}</span>
        </div>
      </div>
    );
  }

  const displayName = data?.name || filePath.split("/").pop() || filePath;
  const canReveal = isInsideRoot(workspaceRoot, data?.path || filePath);
  const textLines = data?.kind === "text" && data.text !== undefined ? data.text.split("\n") : null;

  return (
    <>
      <div className="dock-bar">
        <span className="truncate grow mono" style={{ fontSize: "var(--fs-xs)", color: "var(--fg-2)" }} {...tipProps(shownPath(data?.path || filePath))}>
          {displayName}
          {line ? `:${line}` : ""}
        </span>
        <Button size="sm" variant="ghost" icon={RefreshCw} title={t("common.refresh")} onClick={() => setRefreshKey((k) => k + 1)} />
        {canReveal && (
          <Button size="sm" variant="ghost" icon={FolderTree} title={t("terminal.link.revealInFiles")} onClick={() => onReveal(data?.path || filePath)} />
        )}
        <Button size="sm" variant="ghost" icon={FolderOpen} title={t("terminal.link.showInFolder")} onClick={() => showFolder(data?.path || filePath)} />
        {!data?.blocked && (
          <Button size="sm" variant="ghost" icon={ExternalLink} title={t("terminal.link.openDefaultApp")} onClick={() => openDefault(data?.path || filePath)} />
        )}
      </div>
      <div className="preview-body">
        {loading && <div style={{ padding: 14 }}><Skeleton rows={6} /></div>}
        {!loading && error && (
          <div style={{ padding: 14 }}>
            <Notice tone="bad">{error}</Notice>
          </div>
        )}
        {!loading && !error && data?.blocked && (
          <div className="dock-message">
            <ShieldAlert size={24} className="accent-text" />
            <strong style={{ color: "var(--fg)" }}>{t("terminal.link.protectedBlocked")}</strong>
          </div>
        )}
        {!loading && !error && data && !data.blocked && (
          <>
            {data.truncated && (
              <div style={{ padding: "10px 14px 0" }}>
                <Notice>{t("preview.truncated")}</Notice>
              </div>
            )}
            {data.kind === "markdown" && data.text !== undefined && (
              <div className="preview-prose">
                <Prose text={data.text} onLink={onLink} />
              </div>
            )}
            {data.kind === "image" && blobUrl && (
              <div className="preview-media">
                <img src={blobUrl} alt={data.name} className="preview-image" />
                <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>{formatBytes(data.size)}</span>
              </div>
            )}
            {data.kind === "audio" && blobUrl && (
              <div className="preview-media">
                <Music size={28} className="accent-text" />
                <strong style={{ color: "var(--fg)" }}>{data.name}</strong>
                <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>{formatBytes(data.size)}</span>
                <audio controls preload="metadata" src={blobUrl} className="preview-audio" />
              </div>
            )}
            {data.kind === "video" && blobUrl && (
              <div className="preview-media">
                <video controls preload="metadata" src={blobUrl} className="preview-video" />
                <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>{formatBytes(data.size)}</span>
              </div>
            )}
            {data.kind === "text" && textLines && (
              <div className="preview-text mono selectable">
                {textLines.map((content, idx) => {
                  const num = idx + 1;
                  const activeLine = Boolean(line && num === line);
                  return (
                    <div
                      key={num}
                      ref={activeLine ? lineRef : undefined}
                      className={`preview-line${activeLine ? " is-target" : ""}`}
                    >
                      <span className="preview-ln">{num}</span>
                      <span className="preview-code">{content || " "}</span>
                    </div>
                  );
                })}
              </div>
            )}
            {(data.tooLarge || data.kind === "other" || data.kind === "executable" || data.kind === "dir") && (
              <div className="dock-message">
                <FileText size={26} className="accent-text" />
                <strong style={{ color: "var(--fg)" }}>{data.name}</strong>
                <span>
                  {data.tooLarge
                    ? t("preview.tooLarge", { size: formatBytes(data.size) })
                    : data.size > 0
                      ? formatBytes(data.size)
                      : t("preview.noInline")}
                </span>
                <div className="hstack wrap" style={{ gap: 8, justifyContent: "center", marginTop: 6 }}>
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
    </>
  );
}
