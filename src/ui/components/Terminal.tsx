import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Terminal as XTerm, type IDecoration, type IDisposable, type ILink, type ILinkHandler, type IMarker, type ITerminalOptions } from "@xterm/xterm";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent, type RefObject } from "react";
import type { ResolvedTerminalFile } from "../../shared/api.js";
import {
  classifyTerminalUri,
  extractTerminalFileCandidates,
  isLocalWebUrl,
  resolveDefaultFileAction,
  resolveDefaultUrlAction,
} from "../../shared/terminal-links.js";
import { shellQuote } from "../../shared/text.js";
import { call, on, onPtyData, onPtyExit, onResetQueryCache, pathForFile, useSettings } from "../api.js";
import { appShortcut, clipboardKey } from "../terminal-keys.js";
import { mayTakeFocus } from "../overlays.js";
import { usePrivacy, useShownPath } from "../privacy.js";
import { useNav, useToast } from "../state.js";
import { TerminalContextMenu, type TerminalContextMenuState, type TerminalMenuTarget } from "./TerminalContextMenu.js";
import { hidePointerTip, showPointerTip, tipProps } from "./Tooltip.js";
import { Button, Input } from "./ui.js";
import { isShortcut } from "../shortcuts.js";
import { notePtyInput } from "../voice.js";
import { usePalette, xtermTheme } from "../theme.js";
import { t as translate, useT } from "../i18n/index.js";
import { WebglPool, type GlUser } from "../webgl-pool.js";
import { PaneFeed } from "../terminal-feed.js";

export const PATH_MIME = "application/x-vibeforge-path";
/** Under Chromium's limit of WebGL contexts per page; the other terminals draw with the DOM. */
const webgl = new WebglPool(10);
/**
 * How long a terminal's size has to stay put before the program hears about it. Dragging a divider
 * or the window fits the terminal every frame; a CLI told each of those sizes redraws each time.
 */
const RESIZE_SETTLE_MS = 100;

const FILE_LINK_CACHE_MS = 15_000;
const FILE_LINK_NEGATIVE_CACHE_MS = 1_500;
const MAX_FILE_LINK_CACHE = 2048;
const LINK_HOVER_COALESCE_MS = 32;
const HOVER_GRACE_MS = 350;
const RESIZE_FIT_COALESCE_MS = 32;
const MAX_WRAPPED_LINK_ROWS = 8;

/** Shared LRU cache across all mounted terminals so hovering files doesn't re-stat across panes. */
const fileLinkCache = new Map<string, { at: number; value: ResolvedTerminalFile | null }>();
const inflightFileResolves = new Map<string, Promise<ResolvedTerminalFile | null>>();
let fileLinkInvalidationWired = false;

/** Clear all cached terminal file-link resolutions (e.g. on Protected Paths change or App Lock). */
export function clearTerminalFileLinkCache(): void {
  fileLinkCache.clear();
}

onResetQueryCache(clearTerminalFileLinkCache);

function wireFileLinkInvalidation(): void {
  if (fileLinkInvalidationWired || typeof window === "undefined" || !window.vibeforge) return;
  fileLinkInvalidationWired = true;
  on("changed", (topics) => {
    if (topics.includes("settings") || topics.includes("security")) {
      fileLinkCache.clear();
      return;
    }
    if (!topics.includes("workspaces") && !topics.includes("runs")) return;
    for (const [key, entry] of fileLinkCache) {
      if (entry.value === null) fileLinkCache.delete(key);
    }
  });
}

function getCachedFileLink(key: string, now: number): { hit: true; value: ResolvedTerminalFile | null } | { hit: false } {
  const cached = fileLinkCache.get(key);
  if (!cached) return { hit: false };
  const ttl = cached.value === null ? FILE_LINK_NEGATIVE_CACHE_MS : FILE_LINK_CACHE_MS;
  if (now - cached.at >= ttl) {
    fileLinkCache.delete(key);
    return { hit: false };
  }
  // Refresh LRU recency.
  fileLinkCache.delete(key);
  fileLinkCache.set(key, cached);
  return { hit: true, value: cached.value };
}

function setCachedFileLink(key: string, value: ResolvedTerminalFile | null, at: number): void {
  fileLinkCache.delete(key);
  fileLinkCache.set(key, { at, value });
  while (fileLinkCache.size > MAX_FILE_LINK_CACHE) {
    const oldest = fileLinkCache.keys().next().value;
    if (oldest === undefined) break;
    fileLinkCache.delete(oldest);
  }
}

async function resolveFileLinksBatch(raws: readonly string[], baseCwd: string): Promise<Map<string, ResolvedTerminalFile | null>> {
  wireFileLinkInvalidation();
  const out = new Map<string, ResolvedTerminalFile | null>();
  const pending: Array<{ raw: string; key: string; promise: Promise<ResolvedTerminalFile | null> }> = [];
  const toFetch: Array<{ raw: string; key: string }> = [];
  const now = Date.now();
  for (const raw of raws) {
    const key = `${baseCwd}\0${raw}`;
    const cached = getCachedFileLink(key, now);
    if (cached.hit) {
      out.set(raw, cached.value);
      continue;
    }
    const existing = inflightFileResolves.get(key);
    if (existing) {
      pending.push({ raw, key, promise: existing });
    } else {
      toFetch.push({ raw, key });
    }
  }
  if (toFetch.length) {
    const batch = call(
      "files.resolveLinks",
      toFetch.map((item) => item.raw),
      baseCwd,
    )
      .then((resolvedList) => {
        const byRaw = new Map(resolvedList.map((item) => [item.raw, item]));
        const stamped = Date.now();
        for (const item of toFetch) {
          setCachedFileLink(item.key, byRaw.get(item.raw) ?? null, stamped);
        }
        return byRaw;
      })
      .catch(() => new Map<string, ResolvedTerminalFile>());
    for (const item of toFetch) {
      const promise = batch
        .then((byRaw) => byRaw.get(item.raw) ?? null)
        .finally(() => {
          if (inflightFileResolves.get(item.key) === promise) inflightFileResolves.delete(item.key);
        });
      inflightFileResolves.set(item.key, promise);
      pending.push({ raw: item.raw, key: item.key, promise });
    }
  }
  if (pending.length) {
    const values = await Promise.all(pending.map((item) => item.promise));
    for (let i = 0; i < pending.length; i += 1) out.set(pending[i].raw, values[i]);
  }
  return out;
}

interface HoveredLinkState {
  target: TerminalMenuTarget | null;
  rawFileUri?: string;
  active: boolean;
  leftAt: number;
}

function bufferPosFromPointer(term: XTerm, host: HTMLElement, clientX: number, clientY: number): { line: number; col: number } | null {
  const screen = host.querySelector<HTMLElement>(".xterm-screen");
  const rect = (screen ?? host).getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0 || term.cols <= 0 || term.rows <= 0) return null;
  const relX = clientX - rect.left;
  const relY = clientY - rect.top;
  if (relX < 0 || relY < 0 || relX > rect.width || relY > rect.height) return null;
  const col = Math.min(term.cols, Math.max(1, Math.floor((relX / rect.width) * term.cols) + 1));
  const rowOffset = Math.min(term.rows - 1, Math.max(0, Math.floor((relY / rect.height) * term.rows)));
  return { line: term.buffer.active.viewportY + rowOffset + 1, col };
}

interface BufferCellCoord {
  /** 1-based start xterm column. */
  x: number;
  /** 1-based end xterm column (equals x+1 for wide 2-cell CJK/emoji characters). */
  endX: number;
  /** 1-based buffer row number. */
  y: number;
}

/**
 * Joins wrapped terminal rows containing `bufferLineNumber` (1-based) into a single logical string
 * alongside a per-UTF-16-code-unit cell map so wrapped paths and wide CJK/emoji lines highlight
 * and click at their exact visual columns.
 */
function readWrappedBufferLine(
  term: XTerm,
  bufferLineNumber: number,
): { text: string; coords: BufferCellCoord[] } | null {
  const buf = term.buffer.active;
  const rowIndex = bufferLineNumber - 1;
  if (rowIndex < 0 || rowIndex >= buf.length) return null;
  let startRow = rowIndex;
  while (startRow > 0 && rowIndex - startRow < MAX_WRAPPED_LINK_ROWS && buf.getLine(startRow)?.isWrapped) {
    startRow -= 1;
  }
  let endRow = rowIndex;
  while (endRow + 1 < buf.length && endRow - startRow + 1 < MAX_WRAPPED_LINK_ROWS && buf.getLine(endRow + 1)?.isWrapped) {
    endRow += 1;
  }
  let text = "";
  const coords: BufferCellCoord[] = [];
  for (let r = startRow; r <= endRow; r += 1) {
    const line = buf.getLine(r);
    if (!line) continue;
    const rawLength = line.length;
    let limit = rawLength;
    if (r === endRow) {
      while (limit > 0) {
        const cell = line.getCell(limit - 1);
        const chars = cell?.getChars() ?? "";
        if (cell && (cell.getWidth() === 0 || (chars !== "" && chars !== " "))) break;
        limit -= 1;
      }
    }
    for (let c = 0; c < limit; c += 1) {
      const cell = line.getCell(c);
      if (!cell) break;
      const width = cell.getWidth();
      if (width === 0) continue;
      const chars = cell.getChars() || " ";
      const coord: BufferCellCoord = { x: c + 1, endX: c + Math.max(1, width), y: r + 1 };
      text += chars;
      for (let i = 0; i < chars.length; i += 1) coords.push(coord);
    }
  }
  return text ? { text, coords } : null;
}

function findUrlAtBufferPos(
  lineText: string,
  coords: readonly BufferCellCoord[],
  pos: { line: number; col: number },
): string | null {
  const re = /https?:\/\/[^\s"'`<>()[\]{}]+/gi;
  for (const match of lineText.matchAll(re)) {
    const startIdx = match.index ?? 0;
    let url = match[0];
    while (url.length > 0 && /[.,;:!?)]$/.test(url)) url = url.slice(0, -1);
    const endIdx = startIdx + url.length - 1;
    if (endIdx < startIdx) continue;
    for (let i = startIdx; i <= endIdx && i < coords.length; i += 1) {
      const cell = coords[i];
      if (cell.y === pos.line && pos.col >= cell.x && pos.col <= cell.endX) return url;
    }
  }
  return null;
}

function useTerminalLinks({
  termRef,
  hostRef,
  cwd,
  workspaceRoot,
  onOpenDock,
  onPreviewFile,
  onRevealFile,
  onPaste,
  onFind,
  onCopyLastOutput,
  onClear,
}: {
  termRef: RefObject<XTerm | null>;
  hostRef: RefObject<HTMLDivElement | null>;
  cwd?: string;
  workspaceRoot?: string;
  onOpenDock?: (url: string) => void;
  onPreviewFile?: (file: ResolvedTerminalFile) => void;
  onRevealFile?: (filePath: string) => void;
  onPaste?: () => void;
  onFind?: () => void;
  onCopyLastOutput?: () => void;
  onClear?: () => void;
}) {
  const settings = useSettings().data;
  const { go } = useNav();
  const { fail } = useToast();
  const { active: privacyOn } = usePrivacy();
  const shownPath = useShownPath();
  const [menu, setMenu] = useState<TerminalContextMenuState | null>(null);
  const hoveredRef = useRef<HoveredLinkState>({ target: null, active: false, leftAt: 0 });
  const latestRef = useRef({
    cwd: cwd ?? "",
    workspaceRoot,
    settings,
    privacyOn,
    shownPath,
    go,
    fail,
    onOpenDock,
    onPreviewFile,
    onRevealFile,
  });
  latestRef.current = {
    cwd: cwd ?? "",
    workspaceRoot,
    settings,
    privacyOn,
    shownPath,
    go,
    fail,
    onOpenDock,
    onPreviewFile,
    onRevealFile,
  };

  const resolveFileCached = useCallback(async (raw: string): Promise<ResolvedTerminalFile | null> => {
    const baseCwd = latestRef.current.cwd;
    const resolved = await resolveFileLinksBatch([raw], baseCwd);
    return resolved.get(raw) ?? null;
  }, []);

  const openBrowser = useCallback((url: string, background = false) => {
    void call("browser.openUrl", url, { newTab: true, activate: !background })
      .then(() => {
        if (!background) latestRef.current.go({ view: "browser" });
      })
      .catch((err) => latestRef.current.fail(err, translate("code.urlFailed")));
  }, []);

  const openExternal = useCallback((url: string) => {
    void call("app.openExternal", url).catch((err) => latestRef.current.fail(err, translate("code.urlFailed")));
  }, []);

  const openFile = useCallback((filePath: string) => {
    void call("app.openPath", filePath).catch((err) => latestRef.current.fail(err, translate("preview.openFailed")));
  }, []);

  const showInFolder = useCallback((filePath: string) => {
    void call("app.showInFolder", filePath).catch((err) => latestRef.current.fail(err, translate("preview.openFailed")));
  }, []);

  const showTargetTip = useCallback((event: MouseEvent, target: TerminalMenuTarget) => {
    const { privacyOn: mask, shownPath: maskFile, settings: curSettings, onOpenDock: dock, onPreviewFile: preview } = latestRef.current;
    const clickHint = curSettings?.terminalCtrlClickLinks ? translate("terminal.link.ctrlClickHint") : translate("terminal.link.rightClickHint");
    if (target.kind === "url") {
      const display = mask && !target.local ? "https://•••" : target.url;
      const route = resolveDefaultUrlAction(target.local, Boolean(dock), curSettings);
      const routeLabel =
        route === "dock"
          ? translate("settings.linkTarget.dock")
          : route === "browser"
            ? translate("settings.linkTarget.browser")
            : translate("settings.linkTarget.system");
      showPointerTip(`${display} · ${routeLabel} · ${clickHint}`, event.clientX, event.clientY);
      return;
    }
    const display = mask ? maskFile(target.file.path) : target.file.path + (target.file.line ? `:${target.file.line}` : "");
    if (target.file.blocked) {
      showPointerTip(`${display} · ${translate("terminal.link.protectedBlocked")}`, event.clientX, event.clientY);
      return;
    }
    const action = resolveDefaultFileAction(target.file, Boolean(preview), curSettings);
    const actionLabel =
      action === "preview"
        ? translate("terminal.link.quickPreview")
        : action === "folder"
          ? translate("terminal.link.showInFolder")
          : translate("terminal.link.openDefaultApp");
    showPointerTip(`${display} · ${actionLabel} · ${clickHint}`, event.clientX, event.clientY);
  }, []);

  const handleActivate = useCallback(
    async (event: MouseEvent, rawUri: string, preResolved?: ResolvedTerminalFile) => {
      // Right-click opens our context menu instead of navigating.
      if (event.button === 2) return;
      const { settings: curSettings, onOpenDock: dock, onPreviewFile: preview, fail: showFail } = latestRef.current;
      if (event.button === 0 && curSettings?.terminalCtrlClickLinks && !(event.ctrlKey || event.metaKey)) return;

      if (preResolved) {
        if (preResolved.blocked) {
          showFail(new Error(translate("terminal.link.protectedBlocked")));
          return;
        }
        if (event.shiftKey || event.button === 1) {
          showInFolder(preResolved.path);
          return;
        }
        const action = resolveDefaultFileAction(preResolved, Boolean(preview), curSettings);
        if (action === "preview" && preview) preview(preResolved);
        else if (action === "folder") showInFolder(preResolved.path);
        else if (action === "system") openFile(preResolved.path);
        return;
      }

      const classified = classifyTerminalUri(rawUri);
      if (!classified) return;
      if (classified.kind === "url") {
        if (event.button === 1) {
          openBrowser(classified.url, true);
          return;
        }
        if (event.shiftKey) {
          openExternal(classified.url);
          return;
        }
        const route = resolveDefaultUrlAction(classified.local, Boolean(dock), curSettings);
        if (route === "dock" && dock) dock(classified.url);
        else if (route === "browser") openBrowser(classified.url, false);
        else openExternal(classified.url);
        return;
      }

      const resolved = await resolveFileCached(rawUri);
      if (!resolved) return;
      if (resolved.blocked) {
        showFail(new Error(translate("terminal.link.protectedBlocked")));
        return;
      }
      if (event.shiftKey || event.button === 1) {
        showInFolder(resolved.path);
        return;
      }
      const action = resolveDefaultFileAction(resolved, Boolean(preview), curSettings);
      if (action === "preview" && preview) preview(resolved);
      else if (action === "folder") showInFolder(resolved.path);
      else if (action === "system") openFile(resolved.path);
    },
    [openBrowser, openExternal, openFile, resolveFileCached, showInFolder],
  );

  const hoverUri = useCallback(
    (event: MouseEvent, uri: string) => {
      const classified = classifyTerminalUri(uri);
      if (!classified) return;
      if (classified.kind === "url") {
        const target: TerminalMenuTarget = { kind: "url", url: classified.url, local: classified.local };
        hoveredRef.current = { target, active: true, leftAt: 0 };
        showTargetTip(event, target);
        return;
      }
      hoveredRef.current = { target: null, rawFileUri: uri, active: true, leftAt: 0 };
      const { clientX, clientY } = event;
      void resolveFileCached(uri).then((resolved) => {
        if (!resolved || !hoveredRef.current.active || hoveredRef.current.rawFileUri !== uri) return;
        const target: TerminalMenuTarget = { kind: "file", file: resolved };
        hoveredRef.current = { target, rawFileUri: uri, active: true, leftAt: 0 };
        showTargetTip({ clientX, clientY } as MouseEvent, target);
      });
    },
    [resolveFileCached, showTargetTip],
  );

  const leaveHover = useCallback(() => {
    hidePointerTip();
    hoveredRef.current = {
      ...hoveredRef.current,
      active: false,
      leftAt: Date.now(),
    };
  }, []);

  const createLinkSupport = useCallback((): {
    linkHandler: ILinkHandler;
    webLinks: WebLinksAddon;
    registerFileLinks: (term: XTerm) => IDisposable;
  } => {
    const linkHandler: ILinkHandler = {
      allowNonHttpProtocols: true,
      activate: (event, uri) => void handleActivate(event, uri),
      hover: (event, uri) => hoverUri(event, uri),
      leave: () => leaveHover(),
    };
    const webLinks = new WebLinksAddon(
      (event, uri) => void handleActivate(event, uri),
      {
        hover: (event, uri) => hoverUri(event, uri),
        leave: () => leaveHover(),
      },
    );
    const registerFileLinks = (term: XTerm): IDisposable => {
      let pendingTimer: number | null = null;
      let pendingCallback: ((links: ILink[] | undefined) => void) | null = null;
      let requestSeq = 0;

      const cancelPending = () => {
        if (pendingTimer !== null) {
          window.clearTimeout(pendingTimer);
          pendingTimer = null;
        }
        if (pendingCallback) {
          const cb = pendingCallback;
          pendingCallback = null;
          cb(undefined);
        }
      };

      const disposable = term.registerLinkProvider({
        provideLinks(bufferLineNumber, callback) {
          const baseCwd = latestRef.current.cwd;
          const logical = baseCwd ? readWrappedBufferLine(term, bufferLineNumber) : null;
          if (!logical || !baseCwd) {
            callback(undefined);
            return;
          }
          const candidates = extractTerminalFileCandidates(logical.text).filter((candidate) => {
            const start = logical.coords[candidate.startCol - 1];
            const end = logical.coords[candidate.endCol - 1];
            return Boolean(start && end && start.y <= bufferLineNumber && end.y >= bufferLineNumber);
          });
          if (!candidates.length) {
            callback(undefined);
            return;
          }
          const now = Date.now();
          const missing: string[] = [];
          const resolvedMap = new Map<string, ResolvedTerminalFile | null>();
          for (const candidate of candidates) {
            const cached = getCachedFileLink(`${baseCwd}\0${candidate.text}`, now);
            if (cached.hit) resolvedMap.set(candidate.text, cached.value);
            else missing.push(candidate.text);
          }
          const buildLinks = (byRaw: Map<string, ResolvedTerminalFile | null>): ILink[] | undefined => {
            const out: ILink[] = [];
            for (const candidate of candidates) {
              const resolved = byRaw.get(candidate.text);
              if (!resolved || !resolved.exists) continue;
              const start = logical.coords[candidate.startCol - 1];
              const end = logical.coords[candidate.endCol - 1];
              if (!start || !end) continue;
              out.push({
                range: {
                  start: { x: start.x, y: start.y },
                  end: { x: end.endX, y: end.y },
                },
                text: candidate.text,
                activate: (event) => void handleActivate(event, candidate.text, resolved),
                hover: (event) => {
                  const target: TerminalMenuTarget = { kind: "file", file: resolved };
                  hoveredRef.current = { target, active: true, leftAt: 0 };
                  showTargetTip(event, target);
                },
                leave: () => leaveHover(),
              });
            }
            return out.length ? out : undefined;
          };
          if (!missing.length) {
            callback(buildLinks(resolvedMap));
            return;
          }
          // Coalesce rapid pointer sweeps across uncached rows so only the settled row hits IPC.
          cancelPending();
          const seq = ++requestSeq;
          pendingCallback = callback;
          pendingTimer = window.setTimeout(() => {
            pendingTimer = null;
            const cb = pendingCallback;
            pendingCallback = null;
            if (!cb) return;
            void resolveFileLinksBatch(missing, baseCwd)
              .then((fetched) => {
                if (seq !== requestSeq) {
                  cb(undefined);
                  return;
                }
                for (const [raw, val] of fetched) resolvedMap.set(raw, val);
                cb(buildLinks(resolvedMap));
              })
              .catch(() => cb(undefined));
          }, LINK_HOVER_COALESCE_MS);
        },
      });
      return {
        dispose() {
          requestSeq += 1;
          cancelPending();
          disposable.dispose();
        },
      };
    };
    return { linkHandler, webLinks, registerFileLinks };
  }, [handleActivate, hoverUri, leaveHover, showTargetTip]);

  const onContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      event.preventDefault();
      hidePointerTip();
      const { clientX, clientY } = event;
      const selection = termRef.current?.getSelection() ?? "";
      const snap = hoveredRef.current;
      const recentlyHovered = snap.active || Date.now() - snap.leftAt < HOVER_GRACE_MS;

      const openWith = (target: TerminalMenuTarget | null) => setMenu({ x: clientX, y: clientY, target, selection });

      if (recentlyHovered && snap.target) {
        openWith(snap.target);
        return;
      }
      if (recentlyHovered && snap.rawFileUri) {
        void resolveFileCached(snap.rawFileUri).then((resolved) => {
          openWith(resolved ? { kind: "file", file: resolved } : null);
        });
        return;
      }

      // Fallback when right-clicking directly on a URL or file path before xterm's hover settles.
      const term = termRef.current;
      const host = hostRef.current;
      if (term && host) {
        const pos = bufferPosFromPointer(term, host, clientX, clientY);
        const logical = pos ? readWrappedBufferLine(term, pos.line) : null;
        if (pos && logical) {
          const url = findUrlAtBufferPos(logical.text, logical.coords, pos);
          if (url) {
            openWith({ kind: "url", url, local: isLocalWebUrl(url) });
            return;
          }
          const candidate = extractTerminalFileCandidates(logical.text).find((c) => {
            for (let i = c.startCol - 1; i <= c.endCol - 1 && i < logical.coords.length; i += 1) {
              const cell = logical.coords[i];
              if (cell.y === pos.line && pos.col >= cell.x && pos.col <= cell.endX) return true;
            }
            return false;
          });
          if (candidate && latestRef.current.cwd) {
            void resolveFileCached(candidate.text).then((resolved) => {
              openWith(resolved ? { kind: "file", file: resolved } : null);
            });
            return;
          }
        }
      }
      openWith(null);
    },
    [hostRef, resolveFileCached, termRef],
  );

  const contextMenuElement = menu ? (
    <TerminalContextMenu
      menu={menu}
      workspaceRoot={workspaceRoot}
      onOpenDock={onOpenDock}
      onOpenBrowser={openBrowser}
      onOpenExternal={openExternal}
      onPreviewFile={onPreviewFile}
      onOpenFile={openFile}
      onShowInFolder={showInFolder}
      onRevealFile={onRevealFile}
      onCopy={(text) => void call("app.copyText", text).catch(() => undefined)}
      onPaste={onPaste}
      onFind={onFind}
      onCopyLastOutput={onCopyLastOutput}
      onClear={onClear}
      onClose={() => setMenu(null)}
    />
  ) : null;

  return { createLinkSupport, onContextMenu, contextMenuElement };
}

export interface TerminalHandle {
  focus(): void;
  /** Insert text the way a paste would (bracketed when the program asked for it). */
  paste(text: string): void;
  /** The text selected in the terminal, or "". */
  selection(): string;
}

/**
 * Roughly how many cells fit in an element, so a CLI starts at the right size instead of
 * drawing at 120x32 and being resized a moment later. The terminal fits exactly once mounted.
 */
export function estimateTermSize(element: HTMLElement | null, fontSize: number, reservedHeight = 0): { cols?: number; rows?: number } {
  if (!element) return {};
  const rect = element.getBoundingClientRect();
  const width = rect.width - 12;
  const height = rect.height - reservedHeight - 8;
  if (width < 100 || height < 60) return {};
  return {
    cols: Math.max(20, Math.floor(width / (fontSize * 0.6))),
    rows: Math.max(6, Math.floor(height / Math.ceil(fontSize * 1.32 * 1.18))),
  };
}

function baseOptions(fontFamily: string, fontSize: number): ITerminalOptions {
  return {
    fontFamily: `"${fontFamily}", "JetBrainsMono Nerd Font", "JetBrains Mono", monospace`,
    fontSize,
    lineHeight: 1.18,
    cursorBlink: true,
    cursorStyle: "bar",
    cursorInactiveStyle: "outline",
    scrollback: 10000,
    allowProposedApi: true,
    drawBoldTextInBrightColors: false,
    minimumContrastRatio: 1,
    rightClickSelectsWord: false,
    smoothScrollDuration: 0,
    customGlyphs: true,
    rescaleOverlappingGlyphs: true,
    // As the host's mirror does (pty-host.cjs newMirror): a pane that shrinks keeps the end of a
    // long line the cursor waits after, and a snapshot taken later shows the same screen.
    reflowCursorLine: true,
  };
}

/** The terminal's seat in the WebGL pool: it draws with WebGL while it holds a slot. */
function webglSeat(term: XTerm): GlUser {
  let addon: WebglAddon | null = null;
  const seat: GlUser = {
    attach() {
      try {
        const next = new WebglAddon();
        // The GPU dropped the context (a reset, or too many): back to the DOM renderer, and the
        // slot goes to another terminal.
        next.onContextLoss(() => {
          if (addon !== next) return;
          seat.detach();
          webgl.lost(seat);
        });
        term.loadAddon(next);
        addon = next;
        return true;
      } catch {
        return false;
      }
    },
    detach() {
      const current = addon;
      addon = null;
      try {
        current?.dispose();
      } catch {
        /* already gone */
      }
    },
  };
  return seat;
}

function useFileDrop(insert: (text: string) => void) {
  const [dragging, setDragging] = useState(false);
  return {
    dragging,
    handlers: {
      onDragOver(event: DragEvent) {
        const types = event.dataTransfer.types;
        if (!types.includes("Files") && !types.includes(PATH_MIME)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
        setDragging(true);
      },
      onDragLeave(event: DragEvent) {
        if (event.currentTarget.contains(event.relatedTarget as Node)) return;
        setDragging(false);
      },
      onDrop(event: DragEvent) {
        setDragging(false);
        const paths: string[] = [];
        const custom = event.dataTransfer.getData(PATH_MIME);
        if (custom) paths.push(custom);
        for (const file of Array.from(event.dataTransfer.files)) {
          const found = pathForFile(file);
          if (found) paths.push(found);
        }
        if (!paths.length) return;
        event.preventDefault();
        insert(`${paths.map(shellQuote).join(" ")} `);
      },
    },
  };
}

interface TermMatch {
  row: number;
  col: number;
  length: number;
}

interface SearchFlags {
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
}

const MAX_SEARCH_DECORATIONS = 200;
const MAX_PROMPT_ROWS = 200;
const MIN_TERM_FONT = 10;
const MAX_TERM_FONT = 24;
const DEFAULT_TERM_FONT = 13;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildSearchRegex(needle: string, flags: SearchFlags): { regex: RegExp | null; invalid: boolean } {
  if (!needle) return { regex: null, invalid: false };
  const rawPattern = flags.regex ? needle : escapeRegExp(needle);
  const pattern = flags.wholeWord ? `\\b(?:${rawPattern})\\b` : rawPattern;
  try {
    return { regex: new RegExp(pattern, flags.caseSensitive ? "g" : "gi"), invalid: false };
  } catch {
    return { regex: null, invalid: true };
  }
}

function findBufferMatches(term: XTerm, needle: string, flags: SearchFlags): { matches: TermMatch[]; invalid: boolean } {
  const { regex, invalid } = buildSearchRegex(needle, flags);
  if (invalid || !regex) return { matches: [], invalid };
  const buf = term.buffer.active;
  const matches: TermMatch[] = [];
  for (let row = 0; row < buf.length; row += 1) {
    const line = buf.getLine(row)?.translateToString(true);
    if (!line) continue;
    regex.lastIndex = 0;
    for (;;) {
      const m = regex.exec(line);
      if (m === null) break;
      if (m[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      matches.push({ row, col: m.index, length: m[0].length });
      if (matches.length >= 2000) return { matches, invalid: false };
    }
  }
  return { matches, invalid: false };
}

function useTerminalSearch(termRef: RefObject<XTerm | null>) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [regex, setRegex] = useState(false);
  const [invalidRegex, setInvalidRegex] = useState(false);
  const [matchCount, setMatchCount] = useState(0);
  const [matchIndex, setMatchIndex] = useState(-1);
  const matchesRef = useRef<TermMatch[]>([]);
  const decorationsRef = useRef<Array<{ marker: IMarker; deco: IDecoration }>>([]);
  const searchCreatedSelectionRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const clearDecorations = useCallback(() => {
    for (const entry of decorationsRef.current) {
      try {
        entry.deco.dispose();
        entry.marker.dispose();
      } catch {
        /* already disposed */
      }
    }
    decorationsRef.current = [];
  }, []);

  const applyDecorations = useCallback(
    (term: XTerm, list: readonly TermMatch[]) => {
      clearDecorations();
      if (!list.length) return;
      const buf = term.buffer.active;
      const cursorAbs = buf.baseY + buf.cursorY;
      const slice = list.length > MAX_SEARCH_DECORATIONS ? list.slice(-MAX_SEARCH_DECORATIONS) : list;
      const next: Array<{ marker: IMarker; deco: IDecoration }> = [];
      for (const hit of slice) {
        try {
          const marker = term.registerMarker(hit.row - cursorAbs);
          if (!marker) continue;
          const deco = term.registerDecoration({
            marker,
            x: hit.col,
            width: Math.max(1, hit.length),
            backgroundColor: "#eab308",
            foregroundColor: "#111111",
          });
          if (deco) next.push({ marker, deco });
          else marker.dispose();
        } catch {
          /* buffer may have trimmed */
        }
      }
      decorationsRef.current = next;
    },
    [clearDecorations],
  );

  const selectAt = useCallback(
    (index: number) => {
      const term = termRef.current;
      const list = matchesRef.current;
      if (!term || !list.length) return;
      const wrapped = ((index % list.length) + list.length) % list.length;
      const hit = list[wrapped];
      term.select(hit.col, hit.row, hit.length);
      searchCreatedSelectionRef.current = true;
      term.scrollToLine(Math.max(0, hit.row - Math.floor(term.rows / 2)));
      setMatchIndex(wrapped);
    },
    [termRef],
  );

  useEffect(() => {
    const term = termRef.current;
    if (!open || !term) {
      clearDecorations();
      matchesRef.current = [];
      setMatchCount(0);
      setMatchIndex(-1);
      setInvalidRegex(false);
      return;
    }
    const run = () => {
      const { matches: list, invalid } = findBufferMatches(term, query, { caseSensitive, wholeWord, regex });
      setInvalidRegex(invalid);
      matchesRef.current = list;
      setMatchCount(list.length);
      applyDecorations(term, list);
      if (list.length) selectAt(list.length - 1);
      else {
        if (searchCreatedSelectionRef.current) {
          term.clearSelection();
          searchCreatedSelectionRef.current = false;
        }
        setMatchIndex(-1);
      }
    };
    if (!query || term.buffer.active.length <= 1000) {
      run();
      return;
    }
    const timer = window.setTimeout(run, 60);
    return () => window.clearTimeout(timer);
  }, [open, query, caseSensitive, wholeWord, regex, termRef, selectAt, applyDecorations, clearDecorations]);

  useEffect(() => () => clearDecorations(), [clearDecorations]);

  const openFind = useCallback(() => {
    if (!open) {
      searchCreatedSelectionRef.current = false;
      const sel = termRef.current?.getSelection() ?? "";
      if (sel && !sel.includes("\n") && sel.length <= 120) setQuery(sel);
    }
    setOpen(true);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
  }, [open, termRef]);

  const closeFind = useCallback(() => {
    setOpen(false);
    clearDecorations();
    if (searchCreatedSelectionRef.current) {
      termRef.current?.clearSelection();
      searchCreatedSelectionRef.current = false;
    }
    termRef.current?.focus();
  }, [termRef, clearDecorations]);

  const step = useCallback(
    (delta: -1 | 1) => {
      if (!matchesRef.current.length) return;
      selectAt(matchIndex + delta);
    },
    [matchIndex, selectAt],
  );

  return {
    open,
    query,
    setQuery,
    caseSensitive,
    setCaseSensitive,
    wholeWord,
    setWholeWord,
    regex,
    setRegex,
    invalidRegex,
    matchCount,
    matchIndex,
    inputRef,
    openFind,
    closeFind,
    step,
  };
}

function TerminalSearchBar({ search }: { search: ReturnType<typeof useTerminalSearch> }) {
  const t = useT();
  if (!search.open) return null;
  const countText = search.invalidRegex
    ? t("terminal.findInvalidRegex")
    : search.query
      ? search.matchCount
        ? `${search.matchIndex + 1}/${search.matchCount}`
        : t("terminal.findNone")
      : "";
  return (
    <div className="term-find" data-testid="terminal-search-bar" onMouseDown={(event) => event.stopPropagation()}>
      <Input
        ref={search.inputRef}
        className={search.invalidRegex ? "term-find-invalid" : undefined}
        value={search.query}
        placeholder={t("terminal.findPlaceholder")}
        aria-label={t("terminal.findPlaceholder")}
        onChange={(event) => search.setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            search.closeFind();
          } else if (event.key === "Enter") {
            event.preventDefault();
            search.step(event.shiftKey ? -1 : 1);
          }
        }}
      />
      <button
        type="button"
        className={`term-find-opt mono${search.caseSensitive ? " is-on" : ""}`}
        aria-pressed={search.caseSensitive}
        aria-label={t("terminal.findCase")}
        {...tipProps(t("terminal.findCase"))}
        onClick={() => search.setCaseSensitive((v) => !v)}
      >
        Aa
      </button>
      <button
        type="button"
        className={`term-find-opt mono${search.wholeWord ? " is-on" : ""}`}
        aria-pressed={search.wholeWord}
        aria-label={t("terminal.findWord")}
        {...tipProps(t("terminal.findWord"))}
        onClick={() => search.setWholeWord((v) => !v)}
      >
        W
      </button>
      <button
        type="button"
        className={`term-find-opt mono${search.regex ? " is-on" : ""}`}
        aria-pressed={search.regex}
        aria-label={t("terminal.findRegex")}
        {...tipProps(t("terminal.findRegex"))}
        onClick={() => search.setRegex((v) => !v)}
      >
        .*
      </button>
      {countText && <span className={`term-find-count${search.invalidRegex ? " is-bad" : ""}`}>{countText}</span>}
      <Button size="sm" variant="ghost" icon={ChevronUp} disabled={!search.matchCount} tip={t("terminal.findPrev")} onClick={() => search.step(-1)} />
      <Button size="sm" variant="ghost" icon={ChevronDown} disabled={!search.matchCount} tip={t("terminal.findNext")} onClick={() => search.step(1)} />
      <Button size="sm" variant="ghost" icon={X} tip={t("common.close")} onClick={search.closeFind} />
    </div>
  );
}

interface LiveProps {
  ptyId: string;
  /** Working directory for resolving relative file links printed in this terminal. */
  cwd?: string;
  /** Workspace root folder (enables "Reveal in Files panel" for paths inside it). */
  workspaceRoot?: string;
  /** Hidden terminals skip fitting until they are shown again. */
  active?: boolean;
  autoFocus?: boolean;
  onExit?: (info: { exitCode: number | null; signal: number | null }) => void;
  onFocus?: () => void;
  /** Open a URL in Code's side browser dock (when present). */
  onLink?: (url: string) => void;
  /** Open a verified local file in Code's side Quick Preview panel (when present). */
  onPreviewFile?: (file: ResolvedTerminalFile) => void;
  /** Reveal a file inside Code's Files panel (when present). */
  onRevealFile?: (filePath: string) => void;
  /** Ctrl+Shift+Enter: open a box for a longer message. Without it the key reaches the program. */
  onCompose?: () => void;
  /** Everything sent to the program from the keyboard, as it goes. */
  onInput?: (data: string) => void;
}

/** A terminal attached to a live PTY in the host. */
export const LiveTerminal = forwardRef<TerminalHandle, LiveProps>(function LiveTerminal(
  { ptyId, cwd, workspaceRoot, active = true, autoFocus, onExit, onFocus, onLink, onPreviewFile, onRevealFile, onCompose, onInput },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const seatRef = useRef<GlUser | null>(null);
  const activeRef = useRef(active);
  const onExitRef = useRef(onExit);
  const onFocusRef = useRef(onFocus);
  const onComposeRef = useRef(onCompose);
  onComposeRef.current = onCompose;
  const onInputRef = useRef(onInput);
  onInputRef.current = onInput;
  onExitRef.current = onExit;
  onFocusRef.current = onFocus;
  activeRef.current = active;
  const settings = useSettings().data;
  const palette = usePalette();
  const fontFamily = settings?.terminalFontFamily ?? "JetBrainsMono Nerd Font";
  const fontSize = settings?.terminalFontSize ?? 13;
  const passthrough = settings?.terminalPassthrough ?? false;
  const optionsRef = useRef({ fontFamily, fontSize, palette, passthrough });
  optionsRef.current = { fontFamily, fontSize, palette, passthrough };
  const [ended, setEnded] = useState<string | null>(null);
  const search = useTerminalSearch(termRef);
  const openFindRef = useRef(search.openFind);
  openFindRef.current = search.openFind;
  /** Tracked command prompt rows (OSC 133 A/C + Enter fallback) for prompt navigation and copy-last-output. */
  const promptRowsRef = useRef<number[]>([]);
  /** Fit the terminal to its box and tell the program its size once it settles. */
  const refitRef = useRef<() => void>(() => undefined);
  /** Shared across mount and active-tab effects so identical dimensions never send duplicate pty.resize IPCs. */
  const lastSentSizeRef = useRef({ cols: 0, rows: 0 });

  const adjustFontSize = useCallback((mode: "in" | "out" | "reset") => {
    const cur = optionsRef.current.fontSize;
    const next =
      mode === "reset"
        ? DEFAULT_TERM_FONT
        : mode === "in"
          ? Math.min(MAX_TERM_FONT, cur + 1)
          : Math.max(MIN_TERM_FONT, cur - 1);
    if (next !== cur) void call("settings.save", { terminalFontSize: next }).catch(() => undefined);
  }, []);

  const jumpPrompt = useCallback((delta: -1 | 1) => {
    const term = termRef.current;
    if (!term) return;
    const rows = promptRowsRef.current.filter((r) => r >= 0 && r < term.buffer.active.length);
    if (!rows.length) return;
    const curTop = term.buffer.active.viewportY;
    if (delta < 0) {
      const prev = [...rows].reverse().find((r) => r < curTop);
      if (prev !== undefined) term.scrollToLine(Math.max(0, prev));
    } else {
      const next = rows.find((r) => r > curTop);
      if (next !== undefined) term.scrollToLine(Math.max(0, next));
      else term.scrollToBottom();
    }
  }, []);

  const copyLastOutput = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const buf = term.buffer.active;
    const rows = promptRowsRef.current.filter((r) => r >= 0 && r < buf.length);
    let start = Math.max(0, buf.length - 40);
    let end = buf.length - 1;
    if (rows.length >= 2) {
      start = rows[rows.length - 2];
      end = Math.max(start, rows[rows.length - 1] - 1);
    } else if (rows.length === 1) {
      start = rows[0];
    }
    const lines: string[] = [];
    for (let r = start; r <= end; r += 1) {
      const text = buf.getLine(r)?.translateToString(true) ?? "";
      lines.push(text);
    }
    while (lines.length && !lines[0].trim()) lines.shift();
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines.length) void call("app.copyText", lines.join("\n")).catch(() => undefined);
  }, []);

  const clearTerminal = useCallback(() => {
    promptRowsRef.current = [];
    termRef.current?.clear();
    termRef.current?.focus();
  }, []);

  const pasteClipboard = useCallback(() => {
    void call("app.clipboard")
      .then(({ text }) => {
        if (text) {
          termRef.current?.paste(text);
          termRef.current?.focus();
        }
      })
      .catch(() => undefined);
  }, []);

  const links = useTerminalLinks({
    termRef,
    hostRef,
    cwd,
    workspaceRoot,
    onOpenDock: onLink,
    onPreviewFile,
    onRevealFile,
    onPaste: pasteClipboard,
    onFind: search.openFind,
    onCopyLastOutput: copyLastOutput,
    onClear: clearTerminal,
  });
  const createLinkSupportRef = useRef(links.createLinkSupport);
  createLinkSupportRef.current = links.createLinkSupport;

  useImperativeHandle(ref, () => ({
    focus: () => termRef.current?.focus(),
    paste: (text: string) => {
      termRef.current?.paste(text);
      termRef.current?.focus();
    },
    selection: () => termRef.current?.getSelection() ?? "",
  }));

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const { fontFamily: family, fontSize: size, palette: initialPalette } = optionsRef.current;
    const { linkHandler, webLinks, registerFileLinks } = createLinkSupportRef.current();
    const term = new XTerm({ ...baseOptions(family, size), theme: xtermTheme(initialPalette), linkHandler });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(webLinks);
    const fileLinksDisposable = registerFileLinks(term);
    promptRowsRef.current = [];
    const recordPromptRow = (row: number) => {
      const list = promptRowsRef.current;
      if (list[list.length - 1] === row) return;
      list.push(row);
      if (list.length > MAX_PROMPT_ROWS) list.splice(0, list.length - MAX_PROMPT_ROWS);
    };
    const osc133Disposable = term.parser.registerOscHandler(133, (data) => {
      const code = data.split(";")[0]?.trim();
      if (code === "A" || code === "C") {
        recordPromptRow(term.buffer.active.baseY + term.buffer.active.cursorY);
      }
      return false;
    });
    term.open(host);
    if (activeRef.current && host.offsetWidth >= 20 && host.offsetHeight >= 20) {
      try {
        fit.fit();
      } catch {
        /* not laid out yet */
      }
    }
    host.dataset.cols = String(term.cols);
    host.dataset.rows = String(term.rows);
    const seat = webglSeat(term);
    seatRef.current = seat;
    webgl.add(seat, activeRef.current);
    termRef.current = term;
    fitRef.current = fit;

    lastSentSizeRef.current = { cols: 0, rows: 0 };
    let frame = 0;
    let resizeDebounce = 0;
    let settle = 0;
    // The terminal follows its box once resizes settle briefly; the program hears the size once it stops changing.
    const tellSize = () => {
      window.clearTimeout(settle);
      settle = window.setTimeout(() => {
        if (disposed || (term.cols === lastSentSizeRef.current.cols && term.rows === lastSentSizeRef.current.rows)) return;
        lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
        void call("pty.resize", ptyId, term.cols, term.rows).catch(() => undefined);
      }, RESIZE_SETTLE_MS);
    };
    const fitNow = () => {
      if (disposed || !activeRef.current || host.offsetWidth < 20 || host.offsetHeight < 20) return;
      try {
        const proposed = fit.proposeDimensions();
        if (proposed && proposed.cols === term.cols && proposed.rows === term.rows) {
          host.dataset.cols = String(term.cols);
          host.dataset.rows = String(term.rows);
          if (term.cols !== lastSentSizeRef.current.cols || term.rows !== lastSentSizeRef.current.rows) tellSize();
          return;
        }
        fit.fit();
        host.dataset.cols = String(term.cols);
        host.dataset.rows = String(term.rows);
      } catch {
        return;
      }
      tellSize();
    };
    const refit = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fitNow);
    };
    refitRef.current = refit;
    const observer = new ResizeObserver(() => {
      window.clearTimeout(resizeDebounce);
      resizeDebounce = window.setTimeout(refit, RESIZE_FIT_COALESCE_MS);
    });
    observer.observe(host);

    term.attachCustomKeyEventHandler((event) => {
      if (appShortcut(event, optionsRef.current.passthrough)) return false;
      if (isShortcut("terminal.find", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          openFindRef.current();
        }
        return false;
      }
      if (isShortcut("terminal.prevPrompt", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          jumpPrompt(-1);
        }
        return false;
      }
      if (isShortcut("terminal.nextPrompt", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          jumpPrompt(1);
        }
        return false;
      }
      if (isShortcut("terminal.zoomIn", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          adjustFontSize("in");
        }
        return false;
      }
      if (isShortcut("terminal.zoomOut", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          adjustFontSize("out");
        }
        return false;
      }
      if (isShortcut("terminal.zoomReset", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          adjustFontSize("reset");
        }
        return false;
      }
      if (onComposeRef.current && isShortcut("terminal.write", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          onComposeRef.current();
        }
        return false;
      }
      if (event.type !== "keydown") return true;
      const action = clipboardKey(event, term.hasSelection(), optionsRef.current.passthrough);
      if (!action) return true;
      event.preventDefault();
      if (action === "copy") {
        const selection = term.getSelection();
        if (selection) void call("app.copyText", selection).catch(() => undefined);
        // Cleared, so the next Ctrl+C interrupts again.
        term.clearSelection();
      } else {
        void call("app.clipboard")
          .then(({ text, image }) => {
            if (text) term.paste(text);
            // Only an image: Claude Code reads it itself when it sees Ctrl+V.
            else if (image && action === "paste-or-pass") void call("pty.write", ptyId, "\x16");
          })
          .catch(() => undefined);
      }
      return false;
    });
    const input = term.onData((data) => {
      if (data === "\r" || data === "\n") {
        recordPromptRow(term.buffer.active.baseY + term.buffer.active.cursorY);
      }
      notePtyInput(ptyId, data);
      onInputRef.current?.(data);
      void call("pty.write", ptyId, data).catch(() => undefined);
    });
    const binary = term.onBinary((data) => void call("pty.write", ptyId, data).catch(() => undefined));
    const focusSub = term.textarea ? (() => {
      const handler = () => {
        webgl.touch(seat);
        onFocusRef.current?.();
      };
      term.textarea!.addEventListener("focus", handler);
      return () => term.textarea?.removeEventListener("focus", handler);
    })() : () => undefined;

    // Live output waits until the snapshot is on screen, then only what came after it is played;
    // the exit line comes after all of it (terminal-feed.ts).
    const fontSpec = `${size}px "${family}"`;
    const fontAlreadyLoaded = typeof document !== "undefined" && Boolean(document.fonts?.check?.(fontSpec));
    const fontReady = fontAlreadyLoaded
      ? Promise.resolve()
      : document.fonts
          .load(fontSpec)
          .catch(() => undefined)
          .then(() => {
            if (!disposed) term.options.fontFamily = baseOptions(family, size).fontFamily;
          });
    const feed = new PaneFeed({
      write: (data, done) => term.write(data, done),
      reset: () => term.reset(),
      snapshot: () => fontReady.then(() => call("pty.snapshot", ptyId)),
      attached: () => {
        if (disposed) return;
        refit();
        if (autoFocus && mayTakeFocus(host)) term.focus();
      },
      ended: (info) => {
        if (disposed) return;
        if (!info) {
          setEnded("ended");
          return;
        }
        const how = info.signal ? translate("pane.exitSignal", { signal: info.signal }) : translate("pane.exitCode", { code: info.exitCode ?? "?" });
        term.write(`\r\n\x1b[2m[${how}]\x1b[0m\r\n`);
        setEnded(how);
        onExitRef.current?.(info);
      },
      later: (run, ms) => {
        const timer = window.setTimeout(run, ms);
        return () => window.clearTimeout(timer);
      },
    });
    const offData = onPtyData(ptyId, (event) => feed.data(event));
    const offExit = onPtyExit(ptyId, (info) => feed.exited(info));
    feed.start();

    return () => {
      disposed = true;
      feed.dispose();
      cancelAnimationFrame(frame);
      window.clearTimeout(resizeDebounce);
      window.clearTimeout(settle);
      refitRef.current = () => undefined;
      observer.disconnect();
      offData();
      offExit();
      fileLinksDisposable.dispose();
      osc133Disposable.dispose();
      input.dispose();
      binary.dispose();
      focusSub();
      webgl.remove(seat);
      seatRef.current = null;
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // The terminal belongs to one PTY; option changes are applied by the effects below.
  }, [ptyId]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.theme = xtermTheme(palette);
  }, [palette]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const next = baseOptions(fontFamily, fontSize);
    term.options.fontFamily = next.fontFamily;
    term.options.fontSize = fontSize;
    // A new font size changes how many cells fit: the program hears the new size too.
    refitRef.current();
  }, [fontFamily, fontSize]);

  // On screen it asks for a WebGL slot; hidden, it gives its slot up once one on screen needs it.
  useEffect(() => {
    if (seatRef.current) webgl.show(seatRef.current, active);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    const frame = requestAnimationFrame(() => {
      try {
        fit.fit();
        if (hostRef.current) {
          hostRef.current.dataset.cols = String(term.cols);
          hostRef.current.dataset.rows = String(term.rows);
        }
        if (term.cols !== lastSentSizeRef.current.cols || term.rows !== lastSentSizeRef.current.rows) {
          lastSentSizeRef.current = { cols: term.cols, rows: term.rows };
          void call("pty.resize", ptyId, term.cols, term.rows).catch(() => undefined);
        }
      } catch {
        /* not laid out yet */
      }
      if (autoFocus && mayTakeFocus(hostRef.current)) term.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, autoFocus, ptyId]);

  const drop = useFileDrop((text) => {
    termRef.current?.paste(text);
    termRef.current?.focus();
  });

  return (
    <div
      className={`term${drop.dragging ? " drop-target" : ""}`}
      {...drop.handlers}
      data-ended={ended ?? undefined}
      onContextMenu={links.onContextMenu}
      onKeyDown={(event) => {
        if (isShortcut("terminal.find", event)) {
          event.preventDefault();
          event.stopPropagation();
          search.openFind();
        }
      }}
    >
      <div ref={hostRef} className="term-host" />
      <TerminalSearchBar search={search} />
      {links.contextMenuElement}
    </div>
  );
});

/** A read-only terminal that replays a finished run's final screen. */
export function ReplayTerminal({ ansi, emptyText: given, cwd }: { ansi: string; emptyText?: string; cwd?: string }) {
  const t = useT();
  const emptyText = given ?? t("run.noScreen");
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const settings = useSettings().data;
  const palette = usePalette();
  const family = settings?.terminalFontFamily ?? "JetBrainsMono Nerd Font";
  const size = settings?.terminalFontSize ?? 13;
  const search = useTerminalSearch(termRef);
  const openFindRef = useRef(search.openFind);
  openFindRef.current = search.openFind;

  const links = useTerminalLinks({
    termRef,
    hostRef,
    cwd,
    onFind: search.openFind,
  });
  const createLinkSupportRef = useRef(links.createLinkSupport);
  createLinkSupportRef.current = links.createLinkSupport;
  const optionsRef = useRef({ family, size, palette });
  optionsRef.current = { family, size, palette };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;
    const { family: initFamily, size: initSize, palette: initPalette } = optionsRef.current;
    const { linkHandler, webLinks, registerFileLinks } = createLinkSupportRef.current();
    const term = new XTerm({ ...baseOptions(initFamily, initSize), cursorBlink: false, disableStdin: true, theme: xtermTheme(initPalette), linkHandler });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    term.loadAddon(webLinks);
    const fileLinksDisposable = registerFileLinks(term);
    term.open(host);
    termRef.current = term;
    // Nothing here goes to a program, so the copy keys copy and every other key goes on to the
    // window: J/K, Ctrl+K and the view keys work over a finished run's screen as anywhere else.
    // Even read-only, xterm would otherwise swallow any key that types a byte.
    term.attachCustomKeyEventHandler((event) => {
      if (isShortcut("terminal.find", event)) {
        if (event.type === "keydown") {
          event.preventDefault();
          openFindRef.current();
        }
        return false;
      }
      if (event.shiftKey && /^(PageUp|PageDown|Home|End)$/.test(event.key)) return true;
      if (event.type === "keydown" && clipboardKey(event, term.hasSelection()) === "copy") {
        event.preventDefault();
        const selection = term.getSelection();
        if (selection) void call("app.copyText", selection).catch(() => undefined);
      }
      return false;
    });
    const doFit = () => {
      if (disposed || host.offsetWidth < 20) return;
      try {
        fit.fit();
        host.dataset.cols = String(term.cols);
        host.dataset.rows = String(term.rows);
      } catch {
        /* hidden */
      }
    };
    doFit();
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(doFit);
    });
    observer.observe(host);
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      observer.disconnect();
      fileLinksDisposable.dispose();
      term.dispose();
      termRef.current = null;
    };
    // Mounted once per ReplayTerminal; content and theme/font updates reuse the XTerm instance below.
  }, []);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    let stale = false;
    term.reset();
    term.write(ansi || `\x1b[2m${emptyText}\x1b[0m`, () => {
      // A screen replaced mid-write (a run that just ended) is already disposed or replaced: xterm
      // then throws on scrollToBottom, found by e2e/task-copy.e2e.ts.
      if (stale || termRef.current !== term) return;
      term.write("\x1b[?25l");
      term.scrollToBottom();
    });
    return () => {
      stale = true;
    };
  }, [ansi, emptyText]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = xtermTheme(palette);
  }, [palette]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = size;
    term.options.fontFamily = baseOptions(family, size).fontFamily;
  }, [family, size]);

  return (
    <div
      className="term replay"
      onContextMenu={links.onContextMenu}
      onKeyDown={(event) => {
        if (isShortcut("terminal.find", event)) {
          event.preventDefault();
          event.stopPropagation();
          search.openFind();
        }
      }}
    >
      <div ref={hostRef} className="term-host" />
      <TerminalSearchBar search={search} />
      {links.contextMenuElement}
    </div>
  );
}
