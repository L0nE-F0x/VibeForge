import { ChevronDown, ChevronRight, Copy, ExternalLink, Eye, File, Folder, FolderOpen, Link2, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { FileNode } from "../../../shared/api.js";
import { call, errorText } from "../../api.js";
import { useShownPath } from "../../privacy.js";
import { LoadFailed } from "../../components/LoadState.js";
import { PATH_MIME } from "../../components/Terminal.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Menu, Popover, Skeleton, type MenuEntry } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import type { RevealTarget } from "./CodeSide.js";

/**
 * How long a click on a file waits before it inserts the path: a second click within it is a
 * double-click, which opens the file instead of inserting the path twice.
 */
const DOUBLE_CLICK_MS = 250;

function ancestorSet(root: string, targetPath: string): Set<string> {
  const out = new Set<string>();
  const normRoot = root.replace(/\/+$/, "");
  const normTarget = targetPath.replace(/\/+$/, "");
  if (!normRoot || !normTarget.startsWith(`${normRoot}/`)) return out;
  const rel = normTarget.slice(normRoot.length + 1);
  const parts = rel.split("/").filter(Boolean);
  let cursor = normRoot;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cursor = `${cursor}/${parts[i]}`;
    out.add(cursor);
  }
  return out;
}

/**
 * Keys in the tree: ↑/↓ move between rows, → opens a folder and ← closes it (or goes up to its
 * folder), Enter inserts a file's path and Shift+Enter (or Ctrl+Enter) opens it with its app.
 */
function treeKeys(event: KeyboardEvent<HTMLDivElement>) {
  const row = (event.target as HTMLElement).closest<HTMLButtonElement>(".tree-row");
  if (!row || event.altKey || event.metaKey) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".tree-row")];
  const at = rows.indexOf(row);
  const folder = row.getAttribute("aria-expanded");
  let next: HTMLButtonElement | undefined;
  if (event.key === "ArrowDown") next = rows[at + 1];
  else if (event.key === "ArrowUp") next = rows[at - 1];
  else if (event.key === "Home") next = rows[0];
  else if (event.key === "End") next = rows[rows.length - 1];
  else if (event.key === "ArrowRight" && folder === "false") {
    row.click();
  } else if (event.key === "ArrowLeft") {
    if (folder === "true") row.click();
    else {
      // Up to the folder this row is in.
      const depth = Number(row.dataset.depth ?? 0);
      next = rows.slice(0, at).reverse().find((item) => Number(item.dataset.depth ?? 0) < depth);
    }
  } else if (event.key === "Enter" && (event.shiftKey || event.ctrlKey) && row.dataset.path && folder === null) {
    void call("app.openPath", row.dataset.path);
  } else return;
  event.preventDefault();
  next?.focus();
  next?.scrollIntoView({ block: "nearest" });
}

function TreeLevel({
  dir,
  depth,
  onInsert,
  onPreview,
  onContext,
  refreshKey,
  revealAncestors,
  revealTarget,
  revealNonce,
}: {
  dir: string;
  depth: number;
  onInsert: (path: string) => void;
  onPreview?: (path: string) => void;
  onContext?: (node: FileNode, anchor: HTMLElement) => void;
  refreshKey: number;
  revealAncestors: ReadonlySet<string>;
  revealTarget: string | null;
  revealNonce: number;
}) {
  const t = useT();
  const [nodes, setNodes] = useState<FileNode[] | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const revealedRowRef = useRef<HTMLButtonElement | null>(null);
  // A single click's insert, held until a double-click could still come.
  const pending = useRef(0);
  useEffect(() => () => window.clearTimeout(pending.current), []);
  const clickFile = (path: string, clicks: number) => {
    window.clearTimeout(pending.current);
    // Enter (no clicks) inserts at once; a second click of a double-click inserts nothing.
    if (clicks === 0) onInsert(path);
    else if (clicks === 1) pending.current = window.setTimeout(() => onInsert(path), DOUBLE_CLICK_MS);
  };
  // A folder that couldn't be read says so, with Try again, instead of passing for an empty one.
  const [failed, setFailed] = useState<string | null>(null);
  const reading = useRef(0);
  const read = useCallback(() => {
    reading.current += 1;
    const mine = reading.current;
    return call("files.list", dir).then(
      (list) => {
        if (mine !== reading.current) return;
        setNodes(list);
        setFailed(null);
      },
      (error: unknown) => {
        if (mine === reading.current) setFailed(errorText(error));
      },
    );
  }, [dir]);
  useEffect(() => {
    void read();
    // A read still on its way when the folder changes or the level goes is ignored.
    return () => {
      reading.current += 1;
    };
  }, [read, refreshKey]);

  // Auto-expand ancestor folders when revealing a path from a terminal link or preview.
  useEffect(() => {
    if (!nodes || !revealNonce) return;
    const toOpen = nodes.filter((node) => node.kind === "dir" && revealAncestors.has(node.path));
    if (toOpen.length) {
      setOpen((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const node of toOpen) {
          if (!next[node.path]) {
            next[node.path] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
    if (revealTarget && nodes.some((node) => node.path === revealTarget)) {
      requestAnimationFrame(() => revealedRowRef.current?.scrollIntoView({ block: "center" }));
    }
  }, [nodes, revealAncestors, revealTarget, revealNonce]);

  const failure = failed === null ? null : <LoadFailed query={{ error: failed, data: nodes ?? undefined, reload: read, key: null, what: "load.files" }} />;
  if (!nodes) return failure ?? (depth === 0 ? <Skeleton rows={5} /> : null);
  if (nodes.length === 0 && depth === 0) return failure ?? <div className="faint" style={{ padding: 10 }}>{t("files.empty")}</div>;
  return (
    <>
      {failure}
      {nodes.map((node) => {
        const isDir = node.kind === "dir";
        const expanded = Boolean(open[node.path]);
        const isRevealed = Boolean(revealTarget && node.path === revealTarget);
        return (
          <div key={node.path}>
            <button
              ref={isRevealed ? revealedRowRef : undefined}
              type="button"
              className={`tree-row${node.quiet ? " quiet" : ""}${isRevealed ? " is-revealed" : ""}`}
              style={{ paddingLeft: 6 + depth * 14 }}
              aria-expanded={isDir ? expanded : undefined}
              data-depth={depth}
              data-path={node.path}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData(PATH_MIME, node.path);
                event.dataTransfer.setData("text/plain", node.path);
                event.dataTransfer.effectAllowed = "copy";
              }}
              onClick={(event) => (isDir ? setOpen((prev) => ({ ...prev, [node.path]: !expanded })) : clickFile(node.path, event.detail))}
              onDoubleClick={() => {
                if (isDir) return;
                window.clearTimeout(pending.current);
                void call("app.openPath", node.path);
              }}
              onContextMenu={(event) => {
                if (!onContext) return;
                event.preventDefault();
                onContext(node, event.currentTarget);
              }}
              {...tipProps(isDir ? node.name : t("files.insertOpen", { name: node.name }), { side: "left" })}
            >
              {isDir ? (
                expanded ? <ChevronDown size={12} className="faint" /> : <ChevronRight size={12} className="faint" />
              ) : (
                <span style={{ width: 12 }} />
              )}
              {isDir ? (
                expanded ? <FolderOpen size={13} className="accent-text" /> : <Folder size={13} className="accent-text" style={{ opacity: node.quiet ? 0.5 : 1 }} />
              ) : node.kind === "link" ? (
                <Link2 size={13} className="faint" />
              ) : (
                <File size={13} className="faint" />
              )}
              <span className="truncate">{node.name}</span>
              <span className="tree-actions">
                {!isDir && onPreview && (
                  <span
                    role="button"
                    tabIndex={-1}
                    aria-label={t("terminal.link.quickPreview")}
                    className="btn ghost sm icon"
                    {...tipProps(t("terminal.link.quickPreview"), { side: "top" })}
                    onClick={(event) => {
                      event.stopPropagation();
                      onPreview(node.path);
                    }}
                  >
                    <Eye size={11} />
                  </span>
                )}
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={t("files.insert")}
                  className="btn ghost sm icon"
                  {...tipProps(t("files.insert"), { side: "top" })}
                  onClick={(event) => {
                    event.stopPropagation();
                    onInsert(node.path);
                  }}
                >
                  <Copy size={11} />
                </span>
                <span
                  role="button"
                  tabIndex={-1}
                  aria-label={t("files.open")}
                  className="btn ghost sm icon"
                  {...tipProps(t("files.open"), { side: "top" })}
                  onClick={(event) => {
                    event.stopPropagation();
                    void call("app.openPath", node.path);
                  }}
                >
                  <ExternalLink size={11} />
                </span>
              </span>
            </button>
            {isDir && expanded && (
              <TreeLevel
                dir={node.path}
                depth={depth + 1}
                onInsert={onInsert}
                onPreview={onPreview}
                onContext={onContext}
                refreshKey={refreshKey}
                revealAncestors={revealAncestors}
                revealTarget={revealTarget}
                revealNonce={revealNonce}
              />
            )}
          </div>
        );
      })}
    </>
  );
}

export function FilesPanel({
  root,
  onInsert,
  onPreview,
  reveal,
}: {
  root: string;
  onInsert: (path: string) => void;
  onPreview?: (path: string) => void;
  reveal?: RevealTarget | null;
}) {
  const t = useT();
  const shownPath = useShownPath();
  const [refreshKey, setRefreshKey] = useState(0);
  const [contextMenu, setContextMenu] = useState<{ node: FileNode; anchor: HTMLElement } | null>(null);
  const revealAncestors = useMemo(() => (reveal?.path ? ancestorSet(root, reveal.path) : new Set<string>()), [root, reveal?.path]);
  const menuItems: MenuEntry[] = contextMenu
    ? [
        { heading: contextMenu.node.name },
        ...(contextMenu.node.kind !== "dir" && onPreview
          ? [{ label: t("terminal.link.quickPreview"), icon: Eye, onSelect: () => onPreview(contextMenu.node.path) }]
          : []),
        { label: t("files.insert"), icon: Copy, onSelect: () => onInsert(contextMenu.node.path) },
        { label: t("terminal.link.openDefaultApp"), icon: ExternalLink, onSelect: () => void call("app.openPath", contextMenu.node.path) },
        { label: t("terminal.link.showInFolder"), icon: FolderOpen, onSelect: () => void call("app.showInFolder", contextMenu.node.path) },
        "sep",
        { label: t("terminal.link.copyPath"), icon: Copy, onSelect: () => void call("app.copyText", contextMenu.node.path) },
      ]
    : [];
  return (
    <>
      <div className="dock-bar">
        <span className="faint truncate grow mono" style={{ fontSize: "var(--fs-xs)" }} {...tipProps(shownPath(root))}>
          {shownPath(root)}
        </span>
        <Button size="sm" variant="ghost" icon={RefreshCw} title={t("common.refresh")} onClick={() => setRefreshKey((key) => key + 1)} />
        <Button size="sm" variant="ghost" icon={FolderOpen} title={t("common.openFileManager")} onClick={() => void call("app.openPath", root)} />
      </div>
      <div className="tree" onKeyDown={treeKeys}>
        <TreeLevel
          key={root}
          dir={root}
          depth={0}
          onInsert={onInsert}
          onPreview={onPreview}
          onContext={(node, anchor) => setContextMenu({ node, anchor })}
          refreshKey={refreshKey}
          revealAncestors={revealAncestors}
          revealTarget={reveal?.path ?? null}
          revealNonce={reveal?.nonce ?? 0}
        />
      </div>
      {contextMenu && (
        <Popover anchor={contextMenu.anchor} onClose={() => setContextMenu(null)}>
          <Menu onClose={() => setContextMenu(null)} items={menuItems} />
        </Popover>
      )}
    </>
  );
}
