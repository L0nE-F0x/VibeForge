import {
  Check,
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Columns2,
  Copy,
  Eye,
  FileText,
  MessageSquarePlus,
  Pencil,
  RotateCcw,
  Rows2,
  Send,
  Trash2,
  UnfoldVertical,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { LiveSession } from "../../shared/api.js";
import {
  formatReviewNotes,
  intralineMapForUnified,
  notesThatFit,
  pairSplitRows,
  parseFileDiff,
  parseHunkHeader,
  splitPatch,
  syntaxLang,
  tokenizeLine,
  type DiffRow,
  type FoldReason,
  type IntralineSegment,
  type LineNote,
  type PatchFile,
  type SplitDiffCell,
  type SyntaxLang,
} from "../../shared/review.js";
import { call, useAgents, useLive, useWorkspaces } from "../api.js";
import type { DiffSelection } from "../copy-pick.js";
import { useT, type Key, type Translator } from "../i18n/index.js";
import { usePlace } from "../remember.js";
import { useNav, useToast } from "../state.js";
import { isCodingCli } from "../views/code/useWorkspacePanes.js";
import { tipProps } from "./Tooltip.js";
import { Button, Chip, Input, Menu, Notice, Popover, Segmented, TextArea, cx, useOverlayStack, type MenuEntry, type MenuItem } from "./ui.js";

/** Initial lines rendered inside an unfolded file card before "Show all lines" reveals the rest. */
const INITIAL_FILE_ROWS = 1500;
/** How many lines each context-expand click pulls above a hunk. */
const EXPAND_STEP = 20;

export type DiffViewMode = "unified" | "split";

export interface DiffReviewProps {
  text: string;
  /** Remember viewed files and draft line notes under this key. */
  reviewKey?: string | null;
  /** Workspace id of the reviewed changes, so matching live CLIs sort first in Send to…. */
  workspaceId?: string | null;
  /** Live terminal id of the run being reviewed, sorted first in Send to…. */
  preferredPtyId?: string | null;
  /** The folder the changes are in, named at the top of the notes so a CLI elsewhere finds the files. */
  folder?: string | null;
  /** Optional partial-Apply selection checkboxes. */
  selection?: DiffSelection;
  /** Compact read-only mode (for conflict diffs in dialogs). */
  compact?: boolean;
  /** Unfold and scroll straight to this relative path when opened. */
  focusFile?: string | null;
  /** One-click loop: continue or reply to the run/task with the formatted review notes. */
  onContinueWithNotes?: ((formattedNotes: string) => unknown) | null;
}

interface ComposerTarget {
  path: string;
  line: number;
  endLine?: number;
  side: "new" | "old";
  code: string;
  noteId?: string;
  initial: string;
}

/** What a file's notes can do, the same object for every file so a click redraws only the file it is in. */
interface NoteActions {
  open: (target: ComposerTarget) => void;
  save: (target: ComposerTarget, body: string) => void;
  cancel: () => void;
  remove: (noteId: string) => void;
}

type CodeRow = Extract<DiffRow, { kind: "add" | "del" | "ctx" }>;

const EMPTY_PATHS: string[] = [];
const EMPTY_NOTES: LineNote[] = [];
const NO_SET: ReadonlySet<string> = new Set();
const noop = () => undefined;
const NOOP_ACTIONS: NoteActions = { open: noop, save: noop, cancel: noop, remove: noop };

function isViewMode(value: unknown): value is DiffViewMode {
  return value === "unified" || value === "split";
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isLineNoteArray(value: unknown): value is LineNote[] {
  return (
    Array.isArray(value) &&
    value.every(
      (item) =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as LineNote).id === "string" &&
        typeof (item as LineNote).path === "string" &&
        typeof (item as LineNote).line === "number" &&
        ((item as LineNote).endLine === undefined || typeof (item as LineNote).endLine === "number") &&
        ((item as LineNote).side === "new" || (item as LineNote).side === "old") &&
        typeof (item as LineNote).body === "string",
    )
  );
}

/** Join a base folder and git-relative path in the browser-safe renderer without Node `path`. */
function joinFolderPath(folder: string, rel: string): string {
  const cleanBase = folder.replace(/\/+$/, "");
  const cleanRel = rel.replace(/^\/+/, "");
  return cleanBase ? `${cleanBase}/${cleanRel}` : cleanRel;
}

/** A viewed tick is for this version of the file: a file changed again after Continue shows again. */
function viewedKey(file: PatchFile): string {
  return `${file.key}:${file.path}`;
}

/**
 * About how tall a file's card is, for the browser to hold its place while it is off screen (see
 * `content-visibility` in diff.css), so cards drawn as they scroll in don't push the others about.
 */
function cardHeight(file: PatchFile, folded: boolean): number {
  const head = 36;
  if (folded) return head + 36;
  return head + 8 + Math.min(Math.max(file.lineCount - 4, 1), INITIAL_FILE_ROWS) * 19;
}

function statusBadge(file: PatchFile, t: Translator): string | null {
  if (file.binary) return t("review.status.binary");
  if (file.status === "added") return t("review.status.added");
  if (file.status === "deleted") return t("review.status.deleted");
  if (file.status === "renamed") return t("review.status.renamed");
  return null;
}

function foldLabel(reason: FoldReason | null, lineCount: number, t: Translator): string {
  if (reason === "lock") return t("review.foldedLock");
  if (reason === "binary") return t("review.foldedBinary");
  if (reason === "large") return t("review.foldedLarge", { count: lineCount });
  return t("review.foldedMany", { count: lineCount });
}

function isCode(row: DiffRow | undefined): row is CodeRow {
  return row !== undefined && (row.kind === "add" || row.kind === "del" || row.kind === "ctx");
}

function rowLine(row: CodeRow): number {
  return row.kind === "del" ? row.oldNo : row.newNo;
}

function rowSide(row: CodeRow): "new" | "old" {
  return row.kind === "del" ? "old" : "new";
}

function anchorKey(line: number, side: "new" | "old"): string {
  return `${side}:${line}`;
}

function lineRangeLabel(path: string, line: number, endLine?: number): string {
  return endLine && endLine > line ? `${path}:${line}–${endLine}` : `${path}:${line}`;
}

function routeForSession(session: LiveSession) {
  if (session.origin === "agent-chat" && session.agentId && session.chatId) {
    return { view: "agents" as const, agentId: session.agentId, tab: "chats" as const, chatId: session.chatId };
  }
  if (session.origin === "chat" && session.chatId) return { view: "chat" as const, chatId: session.chatId };
  if (session.origin === "task" && session.taskId) return { view: "tasks" as const, taskId: session.taskId };
  if (session.workspaceId) return { view: "code" as const, workspaceId: session.workspaceId, ptyId: session.ptyId };
  return null;
}

/** Syntax-highlighted code spans, optionally overlaid with character-level intraline change highlights. */
function codeSpans(code: string, lang: SyntaxLang, intra?: IntralineSegment[] | null): ReactNode {
  if (!code) return " ";
  const tokens = tokenizeLine(code, lang);
  if (!intra || !intra.length) {
    if (tokens.length === 1 && !tokens[0].kind) return tokens[0].text;
    return tokens.map((token, index) =>
      token.kind ? (
        <span key={index} className={`tok-${token.kind}`}>
          {token.text}
        </span>
      ) : (
        token.text
      ),
    );
  }
  // Intersect syntax token spans with intraline changed/unchanged segments so keywords stay colored inside highlights.
  const out: ReactNode[] = [];
  let tokIdx = 0;
  let tokOff = 0;
  let key = 0;
  for (const seg of intra) {
    let rem = seg.text.length;
    const pieces: ReactNode[] = [];
    while (rem > 0 && tokIdx < tokens.length) {
      const tok = tokens[tokIdx];
      const avail = tok.text.length - tokOff;
      const take = Math.min(rem, avail);
      const chunk = tok.text.slice(tokOff, tokOff + take);
      pieces.push(
        tok.kind ? (
          <span key={key++} className={`tok-${tok.kind}`}>
            {chunk}
          </span>
        ) : (
          chunk
        ),
      );
      tokOff += take;
      rem -= take;
      if (tokOff >= tok.text.length) {
        tokIdx += 1;
        tokOff = 0;
      }
    }
    if (seg.changed) {
      out.push(
        <span key={key++} className="diff-intra">
          {pieces}
        </span>,
      );
    } else {
      out.push(...pieces);
    }
  }
  return out;
}

interface HunkGap {
  /** 1-based start of the hidden new-file gap above this hunk. */
  gapStart: number;
  /** 1-based inclusive end of the hidden new-file gap above this hunk. */
  gapEnd: number;
  /** Delta (oldNo - newNo) immediately before this hunk so expanded lines show both line numbers. */
  oldOffset: number;
}

/** Compute expandable context gaps above each hunk header row index. */
function computeHunkGaps(rows: readonly DiffRow[]): Map<number, HunkGap> {
  const gaps = new Map<number, HunkGap>();
  let prevNewEnd = 0;
  let prevOldEnd = 0;
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.kind === "hunk") {
      const header = parseHunkHeader(row.text);
      if (header && header.newStart > prevNewEnd + 1) {
        gaps.set(i, {
          gapStart: prevNewEnd + 1,
          gapEnd: header.newStart - 1,
          oldOffset: header.oldStart - header.newStart,
        });
      }
      if (header) {
        prevOldEnd = header.oldStart + Math.max(header.oldCount, 0) - 1;
        prevNewEnd = header.newStart + Math.max(header.newCount, 0) - 1;
      }
    } else if (row.kind === "ctx") {
      prevOldEnd = Math.max(prevOldEnd, row.oldNo);
      prevNewEnd = Math.max(prevNewEnd, row.newNo);
    } else if (row.kind === "add") {
      prevNewEnd = Math.max(prevNewEnd, row.newNo);
    } else if (row.kind === "del") {
      prevOldEnd = Math.max(prevOldEnd, row.oldNo);
    }
  }
  return gaps;
}

/**
 * One line of a unified diff. Plain elements only, built once per file: the note button is one per
 * file (see FileDiffBody), and clicks are handled by the table around them.
 */
function unifiedRowElement(
  row: DiffRow,
  index: number,
  lang: SyntaxLang,
  interactive: boolean,
  noted: boolean,
  intra?: IntralineSegment[] | null,
  expandButton?: ReactNode,
): ReactNode {
  if (row.kind === "hunk" || row.kind === "meta") {
    return (
      <div key={index} className={cx("diff-row", row.kind)} data-diff-hunk={row.kind === "hunk" ? "1" : undefined}>
        <span className="diff-ln" />
        <span className="diff-ln" />
        <span className="diff-sign" />
        <span className="diff-code diff-hunk-bar">
          <span className="truncate">{row.text || " "}</span>
          {expandButton}
        </span>
      </div>
    );
  }
  return (
    <div key={index} data-i={index} className={cx("diff-row", row.kind, interactive && "can-note", noted && "has-note")}>
      <span className="diff-ln">{row.oldNo ?? ""}</span>
      <span className="diff-ln">{row.newNo ?? ""}</span>
      <span className="diff-sign">{row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}</span>
      <span className="diff-code">{codeSpans(row.code, lang, intra)}</span>
    </div>
  );
}

function InlineNoteComposer({ target, onSave, onCancel }: { target: ComposerTarget; onSave: (target: ComposerTarget, body: string) => void; onCancel: () => void }) {
  const t = useT();
  const [body, setBody] = useState(target.initial);
  const boxRef = useRef<HTMLDivElement>(null);
  const areaRef = useRef<HTMLTextAreaElement>(null);
  useOverlayStack(boxRef, onCancel, { trap: false });
  useEffect(() => {
    areaRef.current?.focus();
  }, []);

  const submit = () => {
    if (!body.trim()) return;
    onSave(target, body.trim());
  };

  const rangeText = lineRangeLabel(target.path, target.line, target.endLine);

  return (
    <div ref={boxRef} className="diff-note-edit">
      <div className="diff-note-target mono">
        {rangeText}
        {!target.noteId && !target.endLine && <span className="faint" style={{ marginLeft: 8 }}>{t("review.shiftRangeHint")}</span>}
      </div>
      <TextArea
        ref={areaRef}
        rows={2}
        value={body}
        placeholder={t("review.notePlaceholder", { file: target.path, line: target.endLine && target.endLine > target.line ? `${target.line}-${target.endLine}` : target.line })}
        onChange={(event) => setBody(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <div className="hstack">
        <span className="grow" />
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {t("common.cancel")}
        </Button>
        <Button size="sm" variant="primary" disabled={!body.trim()} onClick={submit}>
          {t("review.saveNote")}
        </Button>
      </div>
    </div>
  );
}

function NoteBlock({ note, onEdit, onRemove }: { note: LineNote; onEdit: (note: LineNote) => void; onRemove: (noteId: string) => void }) {
  const t = useT();
  return (
    <div className="diff-note">
      <div className="diff-note-head">
        <span className="mono faint">{lineRangeLabel(note.path, note.line, note.endLine)}</span>
        <span className="grow" />
        <button type="button" className="diff-note-btn" title={t("review.editNote")} onClick={() => onEdit(note)}>
          <Pencil size={11} />
          <span>{t("review.editNote")}</span>
        </button>
        <button type="button" className="diff-note-btn danger" title={t("review.removeNote")} onClick={() => onRemove(note.id)}>
          <Trash2 size={11} />
          <span>{t("review.removeNote")}</span>
        </button>
      </div>
      <div className="diff-note-body">{note.body}</div>
    </div>
  );
}

interface ExpandedContext {
  topLine: number;
  lines: Array<{ oldNo: number | null; newNo: number; code: string }>;
}

const FileDiffBody = memo(function FileDiffBody({
  file,
  viewMode,
  folder,
  interactive,
  notes,
  composer,
  actions,
}: {
  file: PatchFile;
  viewMode: DiffViewMode;
  folder: string | null;
  interactive: boolean;
  notes: readonly LineNote[];
  composer: ComposerTarget | null;
  actions: NoteActions;
}) {
  const t = useT();
  const rows = useMemo(() => parseFileDiff(file.raw), [file.raw]);
  const lang = useMemo(() => syntaxLang(file.path), [file.path]);
  const [showAll, setShowAll] = useState(false);
  const [expanded, setExpanded] = useState<Record<number, ExpandedContext>>({});
  const [loadingHunk, setLoadingHunk] = useState<number | null>(null);
  const lastClickedRef = useRef<{ line: number; side: "new" | "old"; code: string } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const table = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setExpanded({});
    lastClickedRef.current = null;
  }, [file.key, file.path]);

  const truncated = !showAll && rows.length > INITIAL_FILE_ROWS;
  const visibleRows = useMemo(() => (truncated ? rows.slice(0, INITIAL_FILE_ROWS) : rows), [rows, truncated]);
  const intraUnified = useMemo(() => (viewMode === "unified" ? intralineMapForUnified(visibleRows) : new Map<number, IntralineSegment[]>()), [visibleRows, viewMode]);
  const splitRows = useMemo(() => (viewMode === "split" ? pairSplitRows(visibleRows) : []), [visibleRows, viewMode]);
  const hunkGaps = useMemo(() => (folder && !file.binary && file.status !== "deleted" ? computeHunkGaps(visibleRows) : new Map<number, HunkGap>()), [visibleRows, folder, file.binary, file.status]);

  const notesByLine = useMemo(() => {
    const map = new Map<string, LineNote[]>();
    for (const note of notes) {
      const key = anchorKey(note.line, note.side);
      map.set(key, [...(map.get(key) ?? []), note]);
    }
    return map;
  }, [notes]);

  const expandGap = useCallback(
    async (hunkIndex: number, gap: HunkGap) => {
      if (!folder) return;
      const current = expanded[hunkIndex];
      const fetchEnd = current ? current.topLine - 1 : gap.gapEnd;
      if (fetchEnd < gap.gapStart) return;
      const fetchStart = Math.max(gap.gapStart, fetchEnd - EXPAND_STEP + 1);
      setLoadingHunk(hunkIndex);
      try {
        const res = await call("files.readLines", joinFolderPath(folder, file.path), fetchStart, fetchEnd);
        if (res.blocked || !res.lines.length) return;
        const added = res.lines.map((entry) => ({
          oldNo: entry.line + gap.oldOffset > 0 ? entry.line + gap.oldOffset : null,
          newNo: entry.line,
          code: entry.text,
        }));
        setExpanded((prev) => {
          const existing = prev[hunkIndex];
          const merged = existing ? [...added, ...existing.lines] : added;
          return { ...prev, [hunkIndex]: { topLine: fetchStart, lines: merged } };
        });
      } catch {
        /* file may have moved or been deleted since patch capture */
      } finally {
        setLoadingHunk((prev) => (prev === hunkIndex ? null : prev));
      }
    },
    [folder, file.path, expanded],
  );

  const openForRow = (rowIndex: number, shiftKey: boolean, existing?: LineNote) => {
    const row = visibleRows[rowIndex];
    if (!interactive || !isCode(row)) return;
    const line = rowLine(row);
    const side = rowSide(row);
    const prev = lastClickedRef.current;
    if (!existing && shiftKey && prev && prev.side === side && prev.line !== line) {
      const startLine = Math.min(prev.line, line);
      const endLine = Math.max(prev.line, line);
      actions.open({
        path: file.path,
        line: startLine,
        endLine,
        side,
        code: startLine === prev.line ? prev.code : row.code,
        initial: "",
      });
      return;
    }
    lastClickedRef.current = { line, side, code: row.code };
    actions.open({
      path: file.path,
      line,
      ...(existing?.endLine ? { endLine: existing.endLine } : {}),
      side,
      code: row.code,
      noteId: existing?.id,
      initial: existing?.body ?? "",
    });
  };

  // The one note button follows the pointer (or the arrow keys) from line to line in unified view.
  const place = (rowEl: HTMLElement) => {
    const button = trigger.current;
    const index = Number(rowEl.dataset.i);
    const row = visibleRows[index];
    if (!button || !isCode(row)) return;
    button.dataset.at = String(index);
    button.style.top = `${rowEl.offsetTop}px`;
    button.style.height = `${rowEl.offsetHeight}px`;
    button.setAttribute("aria-label", `${t("review.addNote")} (${file.path}:${rowLine(row)})`);
  };
  const rowAt = (index: number) => table.current?.querySelector<HTMLElement>(`:scope > [data-i="${index}"]`) ?? null;
  const onHover = (event: MouseEvent<HTMLDivElement>) => {
    if (viewMode !== "unified") return;
    const rowEl = (event.target as Element).closest<HTMLElement>("[data-i]");
    if (rowEl && rowEl.parentElement === table.current) place(rowEl);
  };
  const onClickTable = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as Element;
    if (target.closest(".diff-note, .diff-note-edit, button")) return;
    if (window.getSelection()?.toString()) return;
    const rowEl = target.closest<HTMLElement>("[data-i]");
    if (!rowEl) return;
    const idx = Number(rowEl.dataset.i);
    if (!Number.isFinite(idx)) return;
    openForRow(idx, event.shiftKey);
  };
  const onTriggerKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const step = event.key === "ArrowDown" ? 1 : -1;
    for (let index = Number(event.currentTarget.dataset.at ?? -1) + step; index >= 0 && index < visibleRows.length; index += step) {
      const rowEl = isCode(visibleRows[index]) ? rowAt(index) : null;
      if (rowEl) {
        place(rowEl);
        rowEl.scrollIntoView({ block: "nearest" });
        return;
      }
    }
  };
  const onTriggerFocus = () => {
    if (trigger.current?.dataset.at) return;
    const first = visibleRows.findIndex(isCode);
    const rowEl = first >= 0 ? rowAt(first) : null;
    if (rowEl) place(rowEl);
  };
  const onEdit = (note: LineNote) =>
    actions.open({
      path: file.path,
      line: note.line,
      ...(note.endLine ? { endLine: note.endLine } : {}),
      side: note.side,
      code: note.code ?? "",
      noteId: note.id,
      initial: note.body,
    });

  const renderExpandButton = (hunkIndex: number): ReactNode => {
    const gap = hunkGaps.get(hunkIndex);
    if (!gap) return null;
    const exp = expanded[hunkIndex];
    const remaining = (exp ? exp.topLine - 1 : gap.gapEnd) - gap.gapStart + 1;
    if (remaining <= 0) return null;
    const step = Math.min(EXPAND_STEP, remaining);
    return (
      <button
        type="button"
        className="diff-expand-btn"
        disabled={loadingHunk === hunkIndex}
        onClick={(event) => {
          event.stopPropagation();
          void expandGap(hunkIndex, gap);
        }}
      >
        <UnfoldVertical size={11} />
        <span>{t("review.expandContext", { count: step })}</span>
      </button>
    );
  };

  if (viewMode === "split") {
    let hunkCursor = -1;
    const findNextHunkIndex = () => {
      for (let idx = hunkCursor + 1; idx < visibleRows.length; idx += 1) {
        if (visibleRows[idx].kind === "hunk") {
          hunkCursor = idx;
          return idx;
        }
      }
      return -1;
    };

    const renderCell = (cell: SplitDiffCell | null, segments: IntralineSegment[] | null, side: "left" | "right") => {
      if (!cell) {
        return (
          <div className={cx("diff-split-side", side, "is-empty")}>
            <span className="diff-ln" />
            <span className="diff-sign" />
            <span className="diff-code"> </span>
          </div>
        );
      }
      const noteSide = cell.kind === "del" ? "old" : "new";
      const hasNote = interactive && notesByLine.has(anchorKey(cell.lineNo, noteSide));
      return (
        <div
          data-i={cell.rowIndex}
          className={cx("diff-split-side", side, cell.kind, interactive && "can-note", hasNote && "has-note")}
        >
          <span className="diff-ln">{cell.lineNo}</span>
          <span className="diff-sign">{cell.kind === "add" ? "+" : cell.kind === "del" ? "−" : " "}</span>
          <span className="diff-code">{codeSpans(cell.code, lang, segments)}</span>
        </div>
      );
    };

    const splitChildren: ReactNode[] = [];
    for (let sIdx = 0; sIdx < splitRows.length; sIdx += 1) {
      const sRow = splitRows[sIdx];
      if (sRow.kind === "hunk") {
        const hunkIndex = findNextHunkIndex();
        const exp = hunkIndex >= 0 ? expanded[hunkIndex] : undefined;
        if (exp?.lines.length) {
          for (const extra of exp.lines) {
            splitChildren.push(
              <div key={`exp:${hunkIndex}:${extra.newNo}`} className="diff-split-row is-expanded">
                <div className="diff-split-side left ctx">
                  <span className="diff-ln">{extra.oldNo ?? ""}</span>
                  <span className="diff-sign"> </span>
                  <span className="diff-code">{codeSpans(extra.code, lang)}</span>
                </div>
                <div className="diff-split-side right ctx">
                  <span className="diff-ln">{extra.newNo}</span>
                  <span className="diff-sign"> </span>
                  <span className="diff-code">{codeSpans(extra.code, lang)}</span>
                </div>
              </div>,
            );
          }
        }
        splitChildren.push(
          <div key={`s:${sIdx}`} className="diff-row hunk" data-diff-hunk="1">
            <span className="diff-code diff-hunk-bar" style={{ paddingLeft: 10 }}>
              <span className="truncate">{sRow.text}</span>
              {hunkIndex >= 0 ? renderExpandButton(hunkIndex) : null}
            </span>
          </div>,
        );
        continue;
      }
      if (sRow.kind === "meta") {
        splitChildren.push(
          <div key={`s:${sIdx}`} className="diff-row meta">
            <span className="diff-code" style={{ paddingLeft: 10 }}>
              {sRow.text}
            </span>
          </div>,
        );
        continue;
      }
      splitChildren.push(
        <div key={`s:${sIdx}`} className="diff-split-row">
          {renderCell(sRow.left, sRow.leftSegments, "left")}
          {renderCell(sRow.right, sRow.rightSegments, "right")}
        </div>,
      );
      if (interactive) {
        const keys: string[] = [];
        if (sRow.left && sRow.left.kind === "del") keys.push(anchorKey(sRow.left.lineNo, "old"));
        if (sRow.right) keys.push(anchorKey(sRow.right.lineNo, "new"));
        for (const key of keys) {
          for (const note of notesByLine.get(key) ?? []) {
            splitChildren.push(<NoteBlock key={`note:${note.id}`} note={note} onEdit={onEdit} onRemove={actions.remove} />);
          }
          if (composer && anchorKey(composer.line, composer.side) === key) {
            splitChildren.push(
              <InlineNoteComposer key={`edit:${key}:${composer.noteId ?? "new"}`} target={composer} onSave={actions.save} onCancel={actions.cancel} />,
            );
          }
        }
      }
    }

    return (
      <div ref={table} className="diff-table is-split" onClick={interactive ? onClickTable : undefined}>
        {splitChildren}
        {truncated && (
          <div className="diff-more">
            <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
              {t("review.showAllLines", { count: rows.length })}
            </Button>
          </div>
        )}
      </div>
    );
  }

  // Unified mode
  const children: ReactNode[] = [];
  for (let index = 0; index < visibleRows.length; index += 1) {
    const row = visibleRows[index];
    if (row.kind === "hunk") {
      const exp = expanded[index];
      if (exp?.lines.length) {
        for (const extra of exp.lines) {
          children.push(
            <div key={`exp:${index}:${extra.newNo}`} className="diff-row ctx is-expanded">
              <span className="diff-ln">{extra.oldNo ?? ""}</span>
              <span className="diff-ln">{extra.newNo}</span>
              <span className="diff-sign"> </span>
              <span className="diff-code">{codeSpans(extra.code, lang)}</span>
            </div>,
          );
        }
      }
      children.push(unifiedRowElement(row, index, lang, interactive, false, null, renderExpandButton(index)));
      continue;
    }
    if (!interactive || !isCode(row)) {
      children.push(unifiedRowElement(row, index, lang, interactive, false, intraUnified.get(index)));
      continue;
    }
    const key = anchorKey(rowLine(row), rowSide(row));
    const here = notesByLine.get(key);
    const editing = composer !== null && anchorKey(composer.line, composer.side) === key;
    children.push(unifiedRowElement(row, index, lang, interactive, Boolean(here), intraUnified.get(index)));
    for (const note of here ?? []) children.push(<NoteBlock key={`note:${note.id}`} note={note} onEdit={onEdit} onRemove={actions.remove} />);
    if (editing && composer) {
      children.push(<InlineNoteComposer key={`edit:${key}:${composer.noteId ?? "new"}`} target={composer} onSave={actions.save} onCancel={actions.cancel} />);
    }
  }

  return (
    <div ref={table} className="diff-table" onMouseOver={interactive ? onHover : undefined} onClick={interactive ? onClickTable : undefined}>
      {interactive && (
        <button
          ref={trigger}
          type="button"
          className="diff-note-trigger"
          aria-label={t("review.addNote")}
          title={t("review.addNote")}
          onFocus={onTriggerFocus}
          onKeyDown={onTriggerKey}
          onClick={(event) => openForRow(Number(event.currentTarget.dataset.at ?? -1), event.shiftKey)}
        >
          <MessageSquarePlus size={12} />
        </button>
      )}
      {children}
      {truncated && (
        <div className="diff-more">
          <Button size="sm" variant="ghost" onClick={() => setShowAll(true)}>
            {t("review.showAllLines", { count: rows.length })}
          </Button>
        </div>
      )}
    </div>
  );
});

const FileDiffCard = memo(function FileDiffCard({
  file,
  cardIndex,
  viewMode,
  folder,
  workspaceId,
  forceNear,
  folded,
  viewed,
  checked,
  applied,
  hasCheckbox,
  notes,
  composer,
  onToggleFold,
  onToggleViewed,
  onToggleChecked,
  actions,
}: {
  file: PatchFile;
  cardIndex: number;
  viewMode: DiffViewMode;
  folder: string | null;
  workspaceId: string | null;
  forceNear: boolean;
  folded: boolean;
  viewed: boolean;
  checked: boolean;
  applied: boolean;
  hasCheckbox: boolean;
  notes: readonly LineNote[];
  composer: ComposerTarget | null;
  onToggleFold: (path: string) => void;
  onToggleViewed: (file: PatchFile) => void;
  onToggleChecked: (path: string) => void;
  actions: NoteActions;
}) {
  const t = useT();
  const { go } = useNav();
  const { push, fail } = useToast();
  const badge = statusBadge(file, t);
  const name = file.oldPath ? `${file.oldPath} → ${file.path}` : file.path;
  const card = useRef<HTMLElement>(null);
  // Only mount the first 4 unfolded cards up front; additional cards parse & render once near viewport.
  const [near, setNear] = useState((!file.startFolded && cardIndex < 4) || forceNear);
  useEffect(() => {
    if (forceNear && !near) setNear(true);
  }, [forceNear, near]);
  useEffect(() => {
    const node = card.current;
    if (near || folded || !node || typeof IntersectionObserver === "undefined") return;
    const watch = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && setNear(true), { rootMargin: "800px 0px" });
    watch.observe(node);
    return () => watch.disconnect();
  }, [near, folded]);

  const copyPath = () => {
    void call("app.copyText", file.path)
      .then(() => push("success", t("review.pathCopied")))
      .catch((error) => fail(error, t("common.failed")));
  };

  const openInViewer = () => {
    if (!folder) return;
    const absPath = joinFolderPath(folder, file.path);
    go({ view: "code", ...(workspaceId ? { workspaceId } : {}) });
    window.dispatchEvent(
      new CustomEvent("vibeforge:open-viewer", {
        detail: { workspaceId: workspaceId ?? undefined, path: absPath },
      }),
    );
  };

  return (
    <section
      ref={card}
      className={cx("diff-card", folded && "is-folded", viewed && "is-viewed")}
      style={{ containIntrinsicSize: `auto ${cardHeight(file, folded)}px` }}
      data-diff-file={file.path}
      data-line={file.headerLine}
    >
      <div className="diff-card-head">
        <button type="button" className="diff-card-toggle" aria-expanded={!folded} onClick={() => onToggleFold(file.path)}>
          {folded ? <ChevronRight size={14} className="faint" /> : <ChevronDown size={14} className="faint" />}
        </button>
        {hasCheckbox && (
          <input type="checkbox" className="diff-check" checked={checked} aria-label={file.path} title={t(applied ? "review.appliedTip" : "review.includeTip")} onChange={() => onToggleChecked(file.path)} />
        )}
        <button type="button" className="diff-card-path mono truncate grow" title={name} onClick={() => onToggleFold(file.path)}>
          {name}
        </button>
        {applied && (
          <Chip tone="ok" title={t("review.appliedTip")}>
            {t("review.applied")}
          </Chip>
        )}
        {badge && <Chip tone={file.status === "added" ? "ok" : file.status === "deleted" ? "bad" : "info"}>{badge}</Chip>}
        {notes.length > 0 && <Chip tone="accent">{t.count("review.notesCount", notes.length)}</Chip>}
        {file.added > 0 && <span className="diff-count add">+{file.added}</span>}
        {file.removed > 0 && <span className="diff-count del">−{file.removed}</span>}
        <button type="button" className="diff-head-action" aria-label={t("review.copyPath")} {...tipProps(t("review.copyPath"))} onClick={copyPath}>
          <Copy size={12} />
        </button>
        {folder && file.status !== "deleted" && (
          <button type="button" className="diff-head-action" aria-label={t("review.openInViewer")} {...tipProps(t("review.openInViewer"))} onClick={openInViewer}>
            <Eye size={12} />
          </button>
        )}
        <button type="button" className={cx("diff-viewed-btn", viewed && "is-on")} aria-pressed={viewed} {...tipProps(t("review.viewedTip"))} onClick={() => onToggleViewed(file)}>
          <Check size={12} />
          <span>{t("review.viewed")}</span>
        </button>
      </div>
      {folded ? (
        <button type="button" className="diff-folded" onClick={() => onToggleFold(file.path)}>
          <span className="faint">{foldLabel(file.foldReason, file.lineCount, t)}</span>
          <span className="accent-text">{t("review.showDiff")}</span>
        </button>
      ) : near ? (
        <FileDiffBody file={file} viewMode={viewMode} folder={folder} interactive notes={notes} composer={composer} actions={actions} />
      ) : (
        <div className="diff-pending" style={{ height: cardHeight(file, false) - 36 }} />
      )}
    </section>
  );
});

const FileListRow = memo(function FileListRow({
  file,
  active,
  viewed,
  checked,
  applied,
  hasCheckbox,
  noteCount,
  onToggleChecked,
  onJump,
}: {
  file: PatchFile;
  active: boolean;
  viewed: boolean;
  checked: boolean;
  applied: boolean;
  hasCheckbox: boolean;
  noteCount: number;
  onToggleChecked: (path: string) => void;
  onJump: (path: string) => void;
}) {
  const t = useT();
  return (
    <div className={cx("diff-file", viewed && "is-viewed", active && "is-active")}>
      {hasCheckbox && (
        <input type="checkbox" className="diff-check" checked={checked} aria-label={file.path} title={t(applied ? "review.appliedTip" : "review.includeTip")} onChange={() => onToggleChecked(file.path)} />
      )}
      <button type="button" className="diff-file-jump" onClick={() => onJump(file.path)}>
        <FileText size={13} className="faint" />
        <span className="mono truncate grow" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
          {file.path}
        </span>
        {applied && <span className="diff-applied">{t("review.applied")}</span>}
        {noteCount > 0 && <span className="diff-note-pill">{noteCount}</span>}
        {viewed && <Check size={12} className="accent-text" />}
        {file.added > 0 && <span className="diff-count add">+{file.added}</span>}
        {file.removed > 0 && <span className="diff-count del">−{file.removed}</span>}
      </button>
    </div>
  );
});

function LiveSendButton({ formatted, workspaceId, preferredPtyId, secondary }: { formatted: string; workspaceId?: string | null; preferredPtyId?: string | null; secondary?: boolean }) {
  const t = useT();
  const { go } = useNav();
  const { push, fail } = useToast();
  const live = useLive().data ?? [];
  const agents = useAgents().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  const targets = useMemo(() => {
    const place = (session: LiveSession): string | null => {
      const elsewhere = workspaceId && session.workspaceId === workspaceId ? null : (workspaces.find((w) => w.id === session.workspaceId)?.name ?? null);
      const views: Partial<Record<NonNullable<LiveSession["origin"]>, Key>> = {
        task: "rail.tasks",
        chat: "rail.chat",
        "agent-chat": "rail.agents",
        routine: "rail.routines",
      };
      const view = session.origin && views[session.origin] ? t(views[session.origin]!) : null;
      return [view, elsewhere].filter(Boolean).join(" · ") || null;
    };

    const score = (session: LiveSession): number => {
      if (preferredPtyId && session.ptyId === preferredPtyId) return 0;
      if (workspaceId && session.workspaceId === workspaceId) return 1;
      return 2;
    };

    return live
      .filter(isCodingCli)
      .map((session) => ({
        session,
        rank: score(session),
        label: agents.find((agent) => agent.id === session.agentId)?.name ?? (session.program || session.title.split(" · ")[0] || session.title),
        where: place(session),
      }))
      .sort((a, b) => a.rank - b.rank || a.label.localeCompare(b.label));
  }, [live, agents, workspaces, workspaceId, preferredPtyId, t]);

  const sendTo = async (session: LiveSession, label: string) => {
    try {
      const res = await call("talk.sendDraft", null, session.ptyId, "notes", formatted);
      if (!res.sent) return;
      push("info", t("talk.draftLeft", { name: label }), t("talk.draftLeftBody"));
      const route = routeForSession(session);
      if (route) go(route);
    } catch (error) {
      fail(error, t("talk.failed"));
    }
  };

  const items: MenuEntry[] = targets.length
    ? targets.map(
        (target): MenuItem => ({
          label: target.label,
          hint: target.where ?? undefined,
          onSelect: () => void sendTo(target.session, target.label),
        }),
      )
    : [{ label: t("review.noCliOpen"), disabled: true, onSelect: () => undefined }];

  return (
    <>
      <Button size="sm" variant={secondary ? "ghost" : "primary"} icon={Send} pressed={Boolean(anchor)} onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}>
        {t("talk.sendTo")}
      </Button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)} align="end">
          <div className="menu-head faint">{t("talk.sendTo")}</div>
          <Menu items={items} onClose={() => setAnchor(null)} />
        </Popover>
      )}
    </>
  );
}

function NotesBar({
  notes,
  fileOrder,
  folder,
  workspaceId,
  preferredPtyId,
  onContinueWithNotes,
  onClear,
}: {
  notes: readonly LineNote[];
  fileOrder: readonly string[];
  folder?: string | null;
  workspaceId?: string | null;
  preferredPtyId?: string | null;
  onContinueWithNotes?: ((formattedNotes: string) => unknown) | null;
  onClear: () => void;
}) {
  const t = useT();
  const { push, fail } = useToast();
  const [sending, setSending] = useState(false);
  const formatted = useMemo(() => formatReviewNotes(notes, fileOrder, folder), [notes, fileOrder, folder]);

  const copyNotes = async () => {
    try {
      await call("app.copyText", formatted);
      push("success", t("review.notesCopied"));
    } catch (error) {
      fail(error, t("common.failed"));
    }
  };

  const continueNow = async () => {
    if (!onContinueWithNotes || !formatted) return;
    setSending(true);
    try {
      const outcome = await onContinueWithNotes(formatted);
      if (outcome !== false) onClear();
    } catch (error) {
      fail(error, t("common.failed"));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="review-notes-bar">
      <Chip tone="accent">{t.count("review.notesCount", notes.length)}</Chip>
      <span className="grow" />
      {onContinueWithNotes && (
        <Button size="sm" variant="primary" icon={RotateCcw} busy={sending} onClick={() => void continueNow()}>
          {t("review.continueWithNotes")}
        </Button>
      )}
      <LiveSendButton formatted={formatted} workspaceId={workspaceId} preferredPtyId={preferredPtyId} secondary={Boolean(onContinueWithNotes)} />
      <Button size="sm" variant="ghost" icon={Copy} onClick={() => void copyNotes()}>
        {t("review.copyNotes")}
      </Button>
      <Button size="sm" variant="ghost" icon={Trash2} onClick={onClear}>
        {t("review.clearNotes")}
      </Button>
    </div>
  );
}

/**
 * Interactive diff review studio: Unified or Split side-by-side mode, intraline character change
 * highlights, +20 context expansion, multi-line Shift+Click line notes, one-click Continue with
 * notes, Open in Viewer, keyboard navigation (j/k/v/n/p), and partial-Apply file selection.
 */
export const DiffReview = memo(function DiffReview({
  text,
  reviewKey = null,
  workspaceId = null,
  preferredPtyId = null,
  folder = null,
  selection,
  compact = false,
  focusFile = null,
  onContinueWithNotes = null,
}: DiffReviewProps) {
  const t = useT();
  const parsed = useMemo(() => splitPatch(text), [text]);
  const [viewMode, setViewMode] = usePlace<DiffViewMode>("review.mode", compact ? null : "global", "unified", isViewMode);
  const [viewedKeys, setViewedKeys] = usePlace<string[]>("run.viewed", compact ? null : reviewKey, EMPTY_PATHS, isStringArray);
  const [savedNotes, setNotes] = usePlace<LineNote[]>("run.notes", compact ? null : reviewKey, EMPTY_NOTES, isLineNoteArray);
  const [manualFold, setManualFold] = useState<Map<string, boolean>>(() => new Map());
  const [filter, setFilter] = useState("");
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [activePath, setActivePath] = useState<string | null>(null);
  const diffBox = useRef<HTMLDivElement>(null);
  const hunkCursorRef = useRef(-1);

  useEffect(() => {
    setManualFold(new Map());
    setFilter("");
    setComposer(null);
    hunkCursorRef.current = -1;
  }, [reviewKey, text]);

  const viewedSet = useMemo(() => new Set(viewedKeys), [viewedKeys]);
  const isViewed = useCallback((file: PatchFile) => viewedSet.has(viewedKey(file)), [viewedSet]);
  // A note whose line changed or went since is dropped: it would point the CLI at the wrong line.
  const notes = useMemo(() => notesThatFit(savedNotes, parsed.files), [savedNotes, parsed.files]);
  const notesByFile = useMemo(() => {
    const map = new Map<string, LineNote[]>();
    for (const note of notes) map.set(note.path, [...(map.get(note.path) ?? []), note]);
    return map;
  }, [notes]);

  const latest = useRef({ files: parsed.files, viewedKeys, savedNotes, viewedSet });
  latest.current = { files: parsed.files, viewedKeys, savedNotes, viewedSet };

  const fileOrder = useMemo(() => parsed.files.map((file) => file.path), [parsed.files]);
  const query = filter.trim().toLowerCase();
  const shownFiles = useMemo(
    () => (query ? parsed.files.filter((file) => file.path.toLowerCase().includes(query) || file.oldPath?.toLowerCase().includes(query)) : parsed.files),
    [parsed.files, query],
  );

  const isFolded = (file: PatchFile) => manualFold.get(file.path) ?? (isViewed(file) || file.startFolded);

  const toggleFold = useCallback((filePath: string) => {
    setManualFold((prev) => {
      const { files, viewedSet: viewedNow } = latest.current;
      const file = files.find((item) => item.path === filePath);
      const current = prev.get(filePath) ?? Boolean(file && (viewedNow.has(viewedKey(file)) || file.startFolded));
      return new Map(prev).set(filePath, !current);
    });
  }, []);

  const toggleViewed = useCallback(
    (file: PatchFile) => {
      const key = viewedKey(file);
      const now = latest.current.viewedKeys;
      const nowViewed = !now.includes(key);
      setViewedKeys(nowViewed ? [...now, key] : now.filter((item) => item !== key));
      setManualFold((prev) => new Map(prev).set(file.path, nowViewed));
    },
    [setViewedKeys],
  );

  const actions = useMemo<NoteActions>(
    () => ({
      open: setComposer,
      cancel: () => setComposer(null),
      save: (target, body) => {
        const trimmed = body.trim();
        if (!trimmed) return;
        const now = latest.current.savedNotes;
        if (target.noteId) setNotes(now.map((item) => (item.id === target.noteId ? { ...item, body: trimmed } : item)));
        else {
          const id = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
          setNotes([
            ...now,
            {
              id,
              path: target.path,
              line: target.line,
              ...(target.endLine && target.endLine > target.line ? { endLine: target.endLine } : {}),
              side: target.side,
              code: target.code,
              body: trimmed,
            },
          ]);
        }
        setComposer(null);
      },
      remove: (noteId) => setNotes(latest.current.savedNotes.filter((item) => item.id !== noteId)),
    }),
    [setNotes],
  );

  const setFoldAll = (folded: boolean) =>
    setManualFold((prev) => {
      const next = new Map(prev);
      for (const file of shownFiles) next.set(file.path, folded);
      return next;
    });

  const openAndJump = useCallback((filePath: string) => {
    setActivePath(filePath);
    setManualFold((prev) => new Map(prev).set(filePath, false));
    requestAnimationFrame(() => {
      const target = [...(diffBox.current?.querySelectorAll<HTMLElement>("[data-diff-file]") ?? [])].find((node) => node.dataset.diffFile === filePath);
      target?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }, []);

  useEffect(() => {
    if (!focusFile) return;
    if (parsed.files.some((file) => file.path === focusFile)) openAndJump(focusFile);
  }, [focusFile, parsed.files, openAndJump]);

  const onReviewKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT" || target.isContentEditable)) return;
    if (!shownFiles.length) return;
    const key = event.key.toLowerCase();
    if (key === "j" || key === "k") {
      event.preventDefault();
      const idx = activePath ? shownFiles.findIndex((item) => item.path === activePath) : -1;
      const nextIdx = key === "j" ? Math.min(shownFiles.length - 1, idx + 1) : Math.max(0, idx <= 0 ? 0 : idx - 1);
      openAndJump(shownFiles[nextIdx].path);
    } else if (key === "v") {
      const targetFile = (activePath && shownFiles.find((item) => item.path === activePath)) || shownFiles[0];
      if (!targetFile) return;
      event.preventDefault();
      toggleViewed(targetFile);
    } else if (key === "n" || key === "p") {
      const hunks = [...(diffBox.current?.querySelectorAll<HTMLElement>("[data-diff-hunk]") ?? [])];
      if (!hunks.length) return;
      event.preventDefault();
      const next =
        key === "n"
          ? Math.min(hunks.length - 1, hunkCursorRef.current + 1)
          : Math.max(0, hunkCursorRef.current <= 0 ? 0 : hunkCursorRef.current - 1);
      hunkCursorRef.current = next;
      hunks[next].scrollIntoView({ block: "center", behavior: "smooth" });
    }
  };

  if (!text.trim()) return <Notice>{t("run.noDiff")}</Notice>;

  if (compact) {
    return (
      <div className="diff review-compact">
        {parsed.files.map((file) => (
          <div key={`${file.headerLine}:${file.path}`} className="diff-card">
            {parsed.files.length > 1 && (
              <div className="diff-card-head">
                <FileText size={13} className="faint" />
                <span className="diff-card-path mono truncate grow">{file.path}</span>
                {file.added > 0 && <span className="diff-count add">+{file.added}</span>}
                {file.removed > 0 && <span className="diff-count del">−{file.removed}</span>}
              </div>
            )}
            <FileDiffBody file={file} viewMode="unified" folder={null} interactive={false} notes={EMPTY_NOTES} composer={null} actions={NOOP_ACTIONS} />
          </div>
        ))}
        {parsed.files.length === 0 && <pre className="pre">{text.trim()}</pre>}
      </div>
    );
  }

  if (parsed.files.length === 0) {
    return <Notice>{parsed.notes.length ? parsed.notes.join(" · ") : text.trim()}</Notice>;
  }

  const totalAdded = parsed.files.reduce((sum, file) => sum + file.added, 0);
  const totalRemoved = parsed.files.reduce((sum, file) => sum + file.removed, 0);
  const viewedCount = parsed.files.filter(isViewed).length;
  const picked = selection?.picked ?? NO_SET;
  const applied = selection?.applied ?? NO_SET;
  const pickedCount = selection ? parsed.files.filter((file) => picked.has(file.path)).length : 0;
  const toggleChecked = selection?.onToggle ?? noop;

  return (
    <div className="review-wrap" tabIndex={-1} onKeyDown={onReviewKeyDown}>
      <div className="review-toolbar">
        <span className="mono">{t.count("review.files", parsed.files.length)}</span>
        {totalAdded > 0 && <span className="diff-count add">+{totalAdded}</span>}
        {totalRemoved > 0 && <span className="diff-count del">−{totalRemoved}</span>}
        <span className="faint">{t("review.viewedCount", { viewed: viewedCount, total: parsed.files.length })}</span>
        {selection && (
          <>
            <span className="faint">·</span>
            <span className="faint">{t("review.selectedCount", { picked: pickedCount, total: parsed.files.length })}</span>
            <Button size="sm" variant="ghost" disabled={parsed.files.every((file) => picked.has(file.path) || applied.has(file.path))} onClick={selection.onPickAll}>
              {t("review.selectAll")}
            </Button>
            <Button size="sm" variant="ghost" disabled={pickedCount === 0} onClick={selection.onPickNone}>
              {t("review.selectNone")}
            </Button>
          </>
        )}
        <span className="grow" />
        <Segmented<DiffViewMode>
          value={viewMode}
          onChange={setViewMode}
          options={[
            { value: "unified", label: t("review.unified"), icon: Rows2 },
            { value: "split", label: t("review.split"), icon: Columns2 },
          ]}
        />
        {parsed.files.length > 5 && <Input className="review-filter" value={filter} placeholder={t("review.filterFiles")} onChange={(event) => setFilter(event.target.value)} />}
        <Button size="sm" variant="ghost" icon={ChevronsUpDown} onClick={() => setFoldAll(false)}>
          {t("review.expandAll")}
        </Button>
        <Button size="sm" variant="ghost" icon={ChevronsDownUp} onClick={() => setFoldAll(true)}>
          {t("review.foldAll")}
        </Button>
      </div>
      {notes.length > 0 && (
        <NotesBar
          notes={notes}
          fileOrder={fileOrder}
          folder={folder}
          workspaceId={workspaceId}
          preferredPtyId={preferredPtyId}
          onContinueWithNotes={onContinueWithNotes}
          onClear={() => setNotes([])}
        />
      )}
      <div className="review-layout">
        <div className="diff-files review-files">
          {shownFiles.map((file) => (
            <FileListRow
              key={`${file.headerLine}:${file.path}`}
              file={file}
              active={activePath === file.path}
              viewed={isViewed(file)}
              checked={picked.has(file.path)}
              applied={applied.has(file.path)}
              hasCheckbox={Boolean(selection)}
              noteCount={notesByFile.get(file.path)?.length ?? 0}
              onToggleChecked={toggleChecked}
              onJump={openAndJump}
            />
          ))}
        </div>
        <div ref={diffBox} className="diff review-diffs">
          {shownFiles.map((file, index) => (
            <FileDiffCard
              key={`${file.headerLine}:${file.path}`}
              file={file}
              cardIndex={index}
              viewMode={viewMode}
              folder={folder}
              workspaceId={workspaceId}
              forceNear={focusFile === file.path || activePath === file.path}
              folded={isFolded(file)}
              viewed={isViewed(file)}
              checked={selection ? picked.has(file.path) : true}
              applied={applied.has(file.path)}
              hasCheckbox={Boolean(selection)}
              notes={notesByFile.get(file.path) ?? EMPTY_NOTES}
              composer={composer && composer.path === file.path ? composer : null}
              onToggleFold={toggleFold}
              onToggleViewed={toggleViewed}
              onToggleChecked={toggleChecked}
              actions={actions}
            />
          ))}
        </div>
      </div>
      {parsed.notes.length > 0 && <Notice>{parsed.notes.join(" · ")}</Notice>}
    </div>
  );
});
