import { ChevronDown, ChevronUp, Code2, Copy, Eye, ExternalLink, Search, Send, ShieldCheck, Table2, WrapText, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FilePreviewData } from "../../../../shared/api.js";
import { formatBytes } from "../../../../shared/browser.js";
import {
  buildIsolatedHtmlSrcDoc,
  formatPreviewJson,
  isJsonFile,
  isTabularFile,
  parseDelimitedTable,
  tokenizeCodeLine,
} from "../../../../shared/viewer.js";
import { call, useLive } from "../../../api.js";
import { Prose } from "../../../components/Prose.js";
import { Button, Input, Menu, Notice, Popover, type MenuEntry } from "../../../components/ui.js";
import { useT } from "../../../i18n/index.js";
import { useAction, useToast } from "../../../state.js";
import { isCodingCli } from "../useWorkspacePanes.js";

// A small JSON array or generated log can have hundreds of thousands of very short lines.
// Keep the whole text searchable, but only build the current page's buttons and token spans.
const PAGE_LINES = 1000;
const pageOf = (line: number) => Math.max(0, Math.floor((line - 1) / PAGE_LINES));

function extOf(filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  return dot > filePath.lastIndexOf("/") ? filePath.slice(dot).toLowerCase() : "";
}

/**
 * Renders PDFs (via Chromium's native viewer over `vf-viewer://`), isolated sandboxed HTML,
 * Markdown (rendered + raw source), formatted JSON, CSV/TSV tables, and syntax-highlighted
 * text/code with line numbers, `:line` jump, word-wrap, and in-file search.
 */
function resolveRelativeMarkdownPath(docPath: string, href: string): string | null {
  const clean = href.trim();
  if (!clean || clean.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith("//")) return null;
  const withoutHash = clean.split("#")[0]?.split("?")[0] ?? "";
  if (!withoutHash) return null;
  if (withoutHash.startsWith("/")) return withoutHash;
  const slash = docPath.lastIndexOf("/");
  const baseDir = slash >= 0 ? docPath.slice(0, slash) : "";
  const parts = `${baseDir}/${withoutHash}`.split("/");
  const out: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (out.length) out.pop();
    } else {
      out.push(part);
    }
  }
  return `/${out.join("/")}`;
}

export function DocumentViewer({
  data,
  mediaSrc,
  line,
  onLink,
  onOpenFile,
  onOpenDefault,
}: {
  data: FilePreviewData;
  mediaSrc: string | null;
  line?: number;
  onLink: (url: string) => void;
  onOpenFile?: (targetPath: string) => void;
  onOpenDefault: () => void;
}) {
  const t = useT();
  const { push, fail } = useToast();
  const liveSessions = useLive().data ?? [];
  const ext = extOf(data.path);
  const isJson = data.kind === "text" && isJsonFile(data.path);
  const tabular = data.kind === "text" ? isTabularFile(data.path) : null;

  // A line supplied by a terminal or CLI is always a source line.
  const [rawMode, setRawMode] = useState(Boolean(line));
  const [page, setPage] = useState(pageOf(line ?? 1));
  const [wrap, setWrap] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);
  const [rangeStart, setRangeStart] = useState<number | null>(null);
  const [rangeEnd, setRangeEnd] = useState<number | null>(null);
  const [quoteAnchor, setQuoteAnchor] = useState<HTMLElement | null>(null);
  const lineRef = useRef<HTMLDivElement>(null);
  const activeMatchRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setRawMode(Boolean(line));
    setPage(pageOf(line ?? 1));
    setFindOpen(false);
    setFindQuery("");
    setActiveMatchIdx(0);
    setRangeStart(null);
    setRangeEnd(null);
  }, [data.path, data.kind, line]);

  useEffect(() => {
    if (findOpen) findInputRef.current?.focus();
  }, [findOpen]);

  const rawText = data.text ?? "";

  // ---------------------------------------------------------------- HTML (strictly sandboxed)
  const isolatedHtml = useMemo(
    () => (data.kind === "html" && !rawMode ? buildIsolatedHtmlSrcDoc(rawText) : ""),
    [data.kind, rawMode, rawText],
  );

  // ---------------------------------------------------------------- Formatted JSON
  const formattedJson = useMemo(() => isJson ? formatPreviewJson(rawText) : null, [isJson, rawText]);

  // ---------------------------------------------------------------- CSV / TSV table
  const tableData = useMemo(() => {
    if (!tabular || rawMode) return null;
    return parseDelimitedTable(rawText, tabular === "tsv" ? "\t" : ",", 500, 60);
  }, [tabular, rawMode, rawText]);

  const displayedText = rawMode ? rawText : formattedJson ?? rawText;
  useEffect(() => {
    // The old range may now refer to different lines.
    setRangeStart(null);
    setRangeEnd(null);
    setQuoteAnchor(null);
  }, [displayedText]);
  const lines = useMemo(() => displayedText.split("\n"), [displayedText]);
  const queryLower = findQuery.trim().toLowerCase();
  const matchedLines = useMemo(() => {
    if (!queryLower) return [] as number[];
    const nums: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i].toLowerCase().includes(queryLower)) nums.push(i + 1);
    }
    return nums;
  }, [lines, queryLower]);
  const activeMatchLine = matchedLines.length ? matchedLines[activeMatchIdx % matchedLines.length] : null;
  const moveMatch = (step: number) => {
    if (!matchedLines.length) return;
    const next = (activeMatchIdx + step + matchedLines.length) % matchedLines.length;
    setPage(pageOf(matchedLines[next]));
    setActiveMatchIdx(next);
  };
  const lastPage = pageOf(lines.length);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * PAGE_LINES;
  const visibleLines = useMemo(() => {
    const part = lines.slice(start, start + PAGE_LINES);
    // Dense generated source can have more syntax spans than an entire ordinary file.
    const highlight = part.reduce((size, text) => size + text.length, 0) <= 64 * 1024;
    return part.map((text) => ({ text, tokens: highlight ? tokenizeCodeLine(text, ext) : null }));
  }, [lines, start, ext]);

  useEffect(() => {
    setActiveMatchIdx(0);
  }, [queryLower]);

  useEffect(() => {
    if (activeMatchLine) setPage(pageOf(activeMatchLine));
  }, [activeMatchLine, activeMatchIdx, queryLower]);

  useEffect(() => {
    const target = activeMatchLine ? activeMatchRef.current : lineRef.current;
    target?.scrollIntoView({ block: "center" });
  }, [activeMatchLine, activeMatchIdx, currentPage, line, data, rawMode]);

  const selMin = rangeStart !== null ? Math.min(rangeStart, rangeEnd ?? rangeStart) : null;
  const selMax = rangeStart !== null ? Math.max(rangeStart, rangeEnd ?? rangeStart) : null;
  const rangeLabel = selMin !== null && selMax !== null ? (selMin === selMax ? `L${selMin}` : `L${selMin}-${selMax}`) : "";
  const buildRangeQuote = () => {
    if (selMin === null || selMax === null) return "";
    const excerpt = lines.slice(selMin - 1, selMax).join("\n");
    const lang = ext.replace(/^\./, "");
    return `From \`${data.path}:${rangeLabel}\`:\n\`\`\`${lang}\n${excerpt}\n\`\`\``;
  };
  const cliTargets = useMemo(() => liveSessions.filter((item) => isCodingCli(item)), [liveSessions]);
  const [quoteToCli] = useAction(async (targetPtyId: string) => {
    const snippet = buildRangeQuote();
    if (!snippet) return;
    const res = await call("talk.sendDraft", null, targetPtyId, "selection", snippet);
    if (res.sent) push("success", t("viewer.quotedToCli"));
  }, t("services.sendFailed"));
  const quoteMenuItems: MenuEntry[] = quoteAnchor
    ? [
        { heading: t("viewer.quoteToCli") },
        ...(cliTargets.length
          ? cliTargets.map((target) => ({
              label: target.program || target.title.split(" · ")[0] || target.title,
              onSelect: () => void quoteToCli(target.ptyId),
            }))
          : [{ label: t("services.noCliRunning"), disabled: true, onSelect: () => undefined }]),
      ]
    : [];

  // ---------------------------------------------------------------- PDF
  if (data.kind === "pdf") {
    return (
      <div className="viewer-doc-wrap">
        <div className="viewer-subbar">
          <span className="viewer-meta-pill mono">PDF</span>
          <span className="viewer-meta-pill mono">{formatBytes(data.size)}</span>
          <span className="grow" />
          <Button size="sm" variant="ghost" icon={ExternalLink} onClick={onOpenDefault}>
            {t("terminal.link.openDefaultApp")}
          </Button>
        </div>
        {mediaSrc ? (
          <iframe
            className="viewer-pdf-frame"
            src={mediaSrc}
            title={data.name}
            data-testid="viewer-pdf-frame"
          />
        ) : (
          <div className="dock-message">
            <strong style={{ color: "var(--fg)" }}>{data.name}</strong>
            <Button size="sm" variant="primary" icon={ExternalLink} onClick={onOpenDefault}>
              {t("terminal.link.openDefaultApp")}
            </Button>
          </div>
        )}
      </div>
    );
  }

  const copyText = () => {
    void call("app.copyText", displayedText)
      .then(() => push("success", t("voice.copied")))
      .catch((err) => fail(err));
  };

  const canToggleMode = data.kind === "markdown" || data.kind === "html" || (isJson && formattedJson !== null) || Boolean(tabular);
  const showingTextLines =
    (data.kind === "text" && (!tabular || rawMode)) ||
    (data.kind === "markdown" && rawMode) ||
    (data.kind === "html" && rawMode);

  return (
    <div
      className="viewer-doc-wrap"
      onKeyDown={(event) => {
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f" && showingTextLines) {
          event.preventDefault();
          event.stopPropagation();
          setFindOpen(true);
        }
      }}
    >
      <div className="viewer-subbar">
        {canToggleMode && (
          <Button
            size="sm"
            variant="ghost"
            icon={rawMode ? (tabular ? Table2 : Eye) : Code2}
            pressed={rawMode}
            onClick={() => {
              setPage(rawMode ? 0 : pageOf(line ?? 1));
              setFindQuery("");
              setFindOpen(false);
              setRawMode((v) => !v);
            }}
          >
            {rawMode
              ? tabular
                ? t("viewer.table")
                : isJson
                  ? t("viewer.formatted")
                  : t("viewer.rendered")
              : t("viewer.source")}
          </Button>
        )}
        {data.kind === "html" && !rawMode && (
          <span className="viewer-isolated-badge" title={t("viewer.htmlIsolatedTip")}>
            <ShieldCheck size={12} />
            <span>{t("viewer.htmlIsolated")}</span>
          </span>
        )}
        {showingTextLines && (
          <>
            <Button size="sm" variant="ghost" icon={WrapText} pressed={wrap} tip={t("viewer.wordWrap")} onClick={() => setWrap((v) => !v)} />
            <Button size="sm" variant="ghost" icon={Search} pressed={findOpen} tip={t("terminal.find")} onClick={() => setFindOpen((v) => !v)} />
          </>
        )}
        <span className="grow" />
        {tableData && !rawMode && (
          <span className="viewer-meta-pill mono">
            {tableData.rows.length}×{tableData.headers.length}
          </span>
        )}
        {showingTextLines && (
          <span className="viewer-meta-pill mono">{t.count("viewer.lines", lines.length)}</span>
        )}
        <span className="viewer-meta-pill mono">{formatBytes(data.size)}</span>
        <Button size="sm" variant="ghost" icon={Copy} tip={t("common.copy")} onClick={copyText} />
      </div>

      {showingTextLines && lastPage > 0 && (
        <div className="viewer-subbar">
          <Button size="sm" variant="ghost" icon={ChevronUp} title={t("viewer.previousLines")} disabled={!currentPage} onClick={() => setPage(currentPage - 1)} />
          <span className="viewer-meta-pill mono">{start + 1}–{Math.min(start + PAGE_LINES, lines.length)} / {lines.length}</span>
          <Button size="sm" variant="ghost" icon={ChevronDown} title={t("viewer.nextLines")} disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)} />
        </div>
      )}

      {findOpen && showingTextLines && (
        <div className="viewer-find-bar">
          <Input
            ref={findInputRef}
            value={findQuery}
            placeholder={t("viewer.findPlaceholder")}
            onChange={(event) => setFindQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                setFindOpen(false);
                setFindQuery("");
              } else if (event.key === "Enter" && matchedLines.length) {
                event.preventDefault();
                moveMatch(event.shiftKey ? -1 : 1);
              }
            }}
          />
          {queryLower && (
            <span className="faint mono" style={{ fontSize: "var(--fs-xs)", whiteSpace: "nowrap" }}>
              {matchedLines.length ? `${(activeMatchIdx % matchedLines.length) + 1}/${matchedLines.length}` : "0"}
            </span>
          )}
          <Button
            size="sm"
            variant="ghost"
            icon={ChevronUp}
            disabled={!matchedLines.length}
            title={t("terminal.findPrev")}
            onClick={() => moveMatch(-1)}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={ChevronDown}
            disabled={!matchedLines.length}
            title={t("terminal.findNext")}
            onClick={() => moveMatch(1)}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={X}
            title={t("common.close")}
            onClick={() => {
              setFindOpen(false);
              setFindQuery("");
            }}
          />
        </div>
      )}

      {selMin !== null && selMax !== null && showingTextLines && (
        <div className="viewer-find-bar" data-testid="viewer-quote-bar">
          <span className="chip accent mono">{rangeLabel}</span>
          <Button size="sm" variant="primary" icon={Send} onClick={(event) => setQuoteAnchor(event.currentTarget)}>
            {t("viewer.quoteToCli")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            icon={Copy}
            onClick={() =>
              void call("app.copyText", buildRangeQuote())
                .then(() => push("success", t("voice.copied")))
                .catch((err) => fail(err))
            }
          >
            {t("common.copy")}
          </Button>
          <span className="grow" />
          <Button
            size="sm"
            variant="ghost"
            icon={X}
            title={t("common.clear")}
            onClick={() => {
              setRangeStart(null);
              setRangeEnd(null);
            }}
          />
        </div>
      )}

      {data.truncated && (
        <div style={{ padding: "8px 12px 0" }}>
          <Notice>{t("preview.truncated")}</Notice>
        </div>
      )}

      {data.kind === "html" && !rawMode ? (
        <iframe
          className="viewer-html-frame"
          sandbox=""
          srcDoc={isolatedHtml}
          title={data.name}
          data-testid="viewer-html-frame"
        />
      ) : data.kind === "markdown" && !rawMode ? (
        <div className="viewer-scroll">
          <div className="preview-prose">
            <Prose
              text={rawText}
              onLink={(href) => {
                const rel = onOpenFile ? resolveRelativeMarkdownPath(data.path, href) : null;
                if (rel && onOpenFile) onOpenFile(rel);
                else onLink(href);
              }}
            />
          </div>
        </div>
      ) : tableData && !rawMode ? (
        <div className="viewer-scroll">
          {tableData.truncated && (
            <div style={{ padding: "8px 12px 0" }}>
              <Notice>{t("viewer.tableTruncated")}</Notice>
            </div>
          )}
          <div className="viewer-table-wrap selectable" data-testid="viewer-csv-table">
            <table className="viewer-table mono">
              <thead>
                <tr>
                  <th className="viewer-table-rn">#</th>
                  {tableData.headers.map((col, ci) => (
                    <th key={ci}>{col}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tableData.rows.map((row, ri) => (
                  <tr key={ri}>
                    <td className="viewer-table-rn">{ri + 1}</td>
                    {tableData.headers.map((_, ci) => (
                      <td key={ci}>{row[ci] ?? ""}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="viewer-scroll" key={currentPage}>
          <div className={`preview-text mono selectable${wrap ? "" : " is-nowrap"}`} data-testid="viewer-code-text">
            {visibleLines.map(({ text, tokens }, idx) => {
              const num = start + idx + 1;
              const activeLine = Boolean(line && num === line);
              const matched = Boolean(queryLower && text.toLowerCase().includes(queryLower));
              const isCurrentMatch = activeMatchLine === num;
              const inRange = selMin !== null && selMax !== null && num >= selMin && num <= selMax;
              return (
                <div
                  key={num}
                  ref={isCurrentMatch ? activeMatchRef : activeLine ? lineRef : undefined}
                  className={`preview-line${activeLine ? " is-target" : ""}${matched ? " is-match" : ""}${isCurrentMatch ? " is-current-match" : ""}${inRange ? " is-selected-line" : ""}`}
                >
                  <button
                    type="button"
                    className="preview-ln preview-ln-btn"
                    title={t("viewer.selectLineHint")}
                    onClick={(event) => {
                      if (event.shiftKey && rangeStart !== null) setRangeEnd(num);
                      else {
                        setRangeStart(num);
                        setRangeEnd(num);
                      }
                    }}
                  >
                    {num}
                  </button>
                  <span className="preview-code">
                    {tokens ? tokens.map((tok, ti) => (
                      <span key={ti} className={tok.kind === "plain" ? undefined : `tok-${tok.kind}`}>
                        {tok.text}
                      </span>
                    )) : text || " "}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
      {quoteAnchor && (
        <Popover anchor={quoteAnchor} onClose={() => setQuoteAnchor(null)}>
          <Menu onClose={() => setQuoteAnchor(null)} items={quoteMenuItems} />
        </Popover>
      )}
    </div>
  );
}
