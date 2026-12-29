import { Code2, Copy, Eye, ExternalLink, Search, ShieldCheck, Table2, WrapText, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FilePreviewData } from "../../../../shared/api.js";
import { formatBytes } from "../../../../shared/browser.js";
import {
  buildIsolatedHtmlSrcDoc,
  isJsonFile,
  isTabularFile,
  parseDelimitedTable,
  tokenizeCodeLine,
} from "../../../../shared/viewer.js";
import { call } from "../../../api.js";
import { Prose } from "../../../components/Prose.js";
import { Button, Input, Notice } from "../../../components/ui.js";
import { useT } from "../../../i18n/index.js";
import { useToast } from "../../../state.js";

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
  const ext = extOf(data.path);
  const isJson = data.kind === "text" && isJsonFile(data.path);
  const tabular = data.kind === "text" ? isTabularFile(data.path) : null;

  // Markdown defaults to rendered unless an explicit `:line` was requested; HTML defaults to isolated preview; JSON/CSV default to structured.
  const [rawMode, setRawMode] = useState(Boolean(line && data.kind === "markdown"));
  const [wrap, setWrap] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const lineRef = useRef<HTMLDivElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setRawMode(Boolean(line && data.kind === "markdown"));
    setFindOpen(false);
    setFindQuery("");
  }, [data.path, data.kind, line]);

  useEffect(() => {
    if (line && lineRef.current) {
      lineRef.current.scrollIntoView({ block: "center" });
    }
  }, [line, data, rawMode]);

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
  const formattedJson = useMemo(() => {
    if (!isJson || rawMode) return null;
    try {
      return JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      return null;
    }
  }, [isJson, rawMode, rawText]);

  // ---------------------------------------------------------------- CSV / TSV table
  const tableData = useMemo(() => {
    if (!tabular || rawMode) return null;
    return parseDelimitedTable(rawText, tabular === "tsv" ? "\t" : ",", 500, 60);
  }, [tabular, rawMode, rawText]);

  const displayedText = formattedJson ?? rawText;
  const lines = useMemo(() => displayedText.split("\n"), [displayedText]);
  const queryLower = findQuery.trim().toLowerCase();
  const matchCount = useMemo(() => {
    if (!queryLower) return 0;
    let count = 0;
    for (const row of lines) {
      if (row.toLowerCase().includes(queryLower)) count += 1;
    }
    return count;
  }, [lines, queryLower]);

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
            onClick={() => setRawMode((v) => !v)}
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
              }
            }}
          />
          {queryLower && (
            <span className="faint mono" style={{ fontSize: "var(--fs-xs)", whiteSpace: "nowrap" }}>
              {matchCount}
            </span>
          )}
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
        <div className="viewer-scroll">
          <div className={`preview-text mono selectable${wrap ? "" : " is-nowrap"}`} data-testid="viewer-code-text">
            {lines.map((content, idx) => {
              const num = idx + 1;
              const activeLine = Boolean(line && num === line);
              const matched = Boolean(queryLower && content.toLowerCase().includes(queryLower));
              if (queryLower && !matched) return null;
              const tokens = tokenizeCodeLine(content, ext);
              return (
                <div
                  key={num}
                  ref={activeLine ? lineRef : undefined}
                  className={`preview-line${activeLine ? " is-target" : ""}${matched ? " is-match" : ""}`}
                >
                  <span className="preview-ln">{num}</span>
                  <span className="preview-code">
                    {tokens.map((tok, ti) => (
                      <span key={ti} className={tok.kind === "plain" ? undefined : `tok-${tok.kind}`}>
                        {tok.text}
                      </span>
                    ))}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
