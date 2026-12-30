// Pure shared types and helpers for VibeForge's integrated file Viewer.
// Node- and Electron-free so main, core service, renderer, and unit tests share one contract.

import type { TerminalFileKind } from "./terminal-links.js";

/** Display mode of the Viewer inside Code. */
export type ViewerMode = "docked" | "expanded" | "fullscreen";

/** Where an artifact entry in the Viewer's recent list came from. */
export type ViewerArtifactSource = "cli" | "viby" | "user" | "scan";

/** A viewable file entry tracked in Recent Outputs or discovered as a sibling/candidate. */
export interface ViewerArtifact {
  path: string;
  name: string;
  relPath?: string;
  kind: TerminalFileKind;
  mime?: string;
  /** Optional pre-registered `vf-viewer://media/...` streaming URL for immediate thumbnail rendering. */
  mediaUrl?: string;
  size: number;
  mtimeMs: number;
  workspaceId?: string;
  workspaceName?: string;
  ptyId?: string;
  agentLabel?: string;
  title?: string;
  source: ViewerArtifactSource;
  addedAt: number;
}

/** Related files and gallery context returned alongside an open file in Viewer. */
export interface ViewerContextData {
  path: string;
  /** Viewable sibling files in the same parent folder (Protected Paths excluded). */
  siblings: ViewerArtifact[];
  /** Recent outputs tracked by ViewerDesk for this workspace (plus global fallback). */
  recent: ViewerArtifact[];
}

/** Snapshot of what the Viewer is currently displaying (reported to main/Viby). */
export interface ViewerStateSnapshot {
  open: boolean;
  mode: ViewerMode;
  workspaceId: string | null;
  path: string | null;
  name: string | null;
  kind: TerminalFileKind | null;
  title?: string | null;
  line?: number | null;
  galleryPaths: string[];
  galleryIndex: number;
}

/** Payload sent over `code-workbench` when opening a file in Viewer. */
export interface ViewerOpenRequest {
  workspaceId?: string;
  path: string;
  /** Optional ordered batch of paths (e.g. `vibeforge show a.png b.png` or multi-variant outputs). */
  paths?: string[];
  line?: number;
  mode?: ViewerMode;
  title?: string;
  /** True when initiated by a background CLI so typing focus in terminals is preserved. */
  preserveFocus?: boolean;
}

/** Result of resolving a conversational or explicit Viewer target. */
export type ViewerResolution =
  | {
      status: "resolved";
      artifact: ViewerArtifact;
      related: ViewerArtifact[];
      reason: string;
    }
  | {
      status: "ambiguous";
      candidates: ViewerArtifact[];
      reason: string;
    }
  | {
      status: "not_found";
      reason: string;
    };

/** Known viewer kind filter aliases parsed from conversational requests or Viby options. */
export function normalizeViewerKindFilter(raw: string | undefined): TerminalFileKind | "media" | null {
  const token = (raw ?? "").trim().toLowerCase();
  if (!token) return null;
  if (/^(?:image|img|photo|picture|pic|screenshot|render|diagram|logo|mockup|icon|svg|png|jpg|jpeg|webp|gif)$/.test(token)) return "image";
  if (/^(?:video|clip|movie|recording|mp4|webm|mov)$/.test(token)) return "video";
  if (/^(?:audio|sound|song|track|voice|wav|mp3|ogg|flac)$/.test(token)) return "audio";
  if (/^(?:pdf|document|doc)$/.test(token)) return "pdf";
  if (/^(?:markdown|md|readme|note|notes)$/.test(token)) return "markdown";
  if (/^(?:html|webpage|page)$/.test(token)) return "html";
  if (/^(?:3d|model|model3d|mesh|stl|obj|glb|gltf)$/.test(token)) return "model3d";
  if (/^(?:text|code|source|json|csv|tsv|yaml|yml|log)$/.test(token)) return "text";
  if (token === "media") return "media";
  return null;
}

/** True when a file matches a requested viewer kind filter. */
export function matchesViewerKind(kind: TerminalFileKind, filter: TerminalFileKind | "media" | null): boolean {
  if (!filter) return true;
  if (filter === "media") return kind === "image" || kind === "video" || kind === "audio";
  return kind === filter;
}

/** Whether a file extension is JSON/JSONC for structured formatting toggle. */
export function isJsonFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".json") || lower.endsWith(".jsonc");
}

/** Formatting a compact array under deep nesting can turn a small file into gigabytes
 * of indentation. Stop before that expansion and leave the original source readable. */
export function formatPreviewJson(text: string): string | null {
  try {
    const depths = new WeakMap<object, number>();
    let padding = 0;
    return JSON.stringify(JSON.parse(text), function (this: object, _key, value: unknown) {
      const depth = depths.get(this) ?? 0;
      const nested = value !== null && typeof value === "object";
      padding += (depth * 2 + 1) * (nested ? 2 : 1);
      if (padding > 2 * 1024 * 1024) throw new RangeError("JSON preview indentation limit");
      if (nested) depths.set(value, depth + 1);
      return value;
    }, 2);
  } catch {
    return null;
  }
}

/** Whether a file extension is CSV or TSV for tabular display toggle. */
export function isTabularFile(filePath: string): "csv" | "tsv" | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".csv")) return "csv";
  if (lower.endsWith(".tsv")) return "tsv";
  return null;
}

/** Whether a file is an SVG image (renders safely in `<img>` and can also toggle raw source). */
export function isSvgFile(filePath: string): boolean {
  return filePath.toLowerCase().endsWith(".svg");
}

/**
 * Parses CSV or TSV text into bounded rows and columns, respecting RFC 4180 quotes and embedded commas.
 */
export function parseDelimitedTable(
  text: string,
  delimiter: "," | "\t",
  maxRows = 500,
  maxCols = 60,
): { headers: string[]; rows: string[][]; truncated: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let truncated = false;

  const pushField = () => {
    if (row.length < maxCols) row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    if (row.length > 1 || row[0] !== "") rows.push(row);
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === "") {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      pushField();
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      pushRow();
      if (rows.length > maxRows) {
        truncated = true;
        break;
      }
      continue;
    }
    field += ch;
  }
  if (!truncated && (field !== "" || row.length > 0)) {
    pushRow();
  }
  if (rows.length > maxRows + 1) {
    rows.length = maxRows + 1;
    truncated = true;
  }
  if (!rows.length) return { headers: [], rows: [], truncated: false };
  const [headers, ...body] = rows;
  return { headers, rows: body, truncated };
}

function isTagNameBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === ">" || ch === "/" || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Removes `<script>` elements linearly to a fixpoint without regex tag filters, handling
 * whitespace inside closing tags (`</script >`), nested obfuscation (`<scr<script>ipt>`),
 * and unclosed `<script` tags.
 */
function stripHtmlScriptElements(rawHtml: string): string {
  let current = rawHtml;
  for (let pass = 0; pass < 8; pass += 1) {
    const lower = current.toLowerCase();
    let out = "";
    let pos = 0;
    let changed = false;
    while (pos < current.length) {
      const openIdx = lower.indexOf("<script", pos);
      if (openIdx < 0) {
        out += current.slice(pos);
        break;
      }
      if (!isTagNameBoundary(lower[openIdx + 7])) {
        out += current.slice(pos, openIdx + 7);
        pos = openIdx + 7;
        continue;
      }
      out += current.slice(pos, openIdx);
      changed = true;
      const openEnd = lower.indexOf(">", openIdx + 7);
      if (openEnd < 0) break;
      let searchFrom = openEnd + 1;
      let closeEnd = -1;
      while (searchFrom < lower.length) {
        const closeStart = lower.indexOf("</script", searchFrom);
        if (closeStart < 0) break;
        if (isTagNameBoundary(lower[closeStart + 8])) {
          const gt = lower.indexOf(">", closeStart + 8);
          closeEnd = gt >= 0 ? gt + 1 : lower.length;
          break;
        }
        searchFrom = closeStart + 8;
      }
      pos = closeEnd >= 0 ? closeEnd : openEnd + 1;
    }
    current = out;
    if (!changed) break;
  }
  return current;
}

/**
 * Wraps untrusted local HTML with a strict Content-Security-Policy meta tag so sandboxed iframe
 * preview renders static layout/styles while completely blocking scripts, forms, and network fetches.
 */
export function buildIsolatedHtmlSrcDoc(rawHtml: string): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src 'none'; script-src 'none'; form-action 'none';">`;
  // Strip any script elements defensively even though `<iframe sandbox="">` already disables scripts.
  const withoutScripts = stripHtmlScriptElements(rawHtml);
  const headMatch = /<head(?:\s[^>]*)?>/i.exec(withoutScripts);
  if (headMatch) {
    const at = headMatch.index + headMatch[0].length;
    return `${withoutScripts.slice(0, at)}${cspMeta}${withoutScripts.slice(at)}`;
  }
  return `<!doctype html><html><head><meta charset="utf-8">${cspMeta}</head><body>${withoutScripts}</body></html>`;
}

export type CodeTokenKind = "plain" | "comment" | "string" | "keyword" | "number" | "property" | "tag";

export interface CodeToken {
  kind: CodeTokenKind;
  text: string;
}

const CODE_KEYWORDS = new Set([
  "async", "await", "break", "case", "catch", "class", "const", "continue", "def", "default", "delete",
  "do", "elif", "else", "enum", "export", "extends", "false", "finally", "fn", "for", "from", "func",
  "function", "if", "impl", "import", "in", "interface", "let", "loop", "match", "mod", "mut", "new",
  "nil", "none", "null", "package", "private", "protected", "pub", "public", "raise", "readonly",
  "return", "select", "self", "static", "struct", "super", "switch", "this", "throw", "trait", "true",
  "try", "type", "typeof", "undefined", "use", "var", "void", "where", "while", "with", "yield",
]);

/**
 * Fast, single-line syntax tokenizer for code/config files using VibeForge theme CSS tokens.
 * Bounded so long minified lines stay instantaneous without regex backtracking.
 */
export function tokenizeCodeLine(line: string, ext: string): CodeToken[] {
  if (!line || line.length > 2000) return [{ kind: "plain", text: line || " " }];
  const lowerExt = ext.toLowerCase();
  const hashComments = new Set([".py", ".sh", ".bash", ".zsh", ".yaml", ".yml", ".toml", ".rb", ".ini", ".cfg", ".conf", ".env", ".gitignore", ".dockerfile", ".makefile", ""]);
  const slashComments = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".jsonc", ".css", ".scss", ".less", ".rs", ".go", ".c", ".cpp", ".cc", ".h", ".hpp", ".java", ".kt", ".kts", ".php", ".swift"]);
  const isMarkup = lowerExt === ".html" || lowerExt === ".htm" || lowerExt === ".xml" || lowerExt === ".svg";
  const isJson = lowerExt === ".json" || lowerExt === ".jsonc";

  const tokens: CodeToken[] = [];
  let i = 0;
  let plainStart = 0;
  const flushPlain = (end: number) => {
    if (end > plainStart) tokens.push({ kind: "plain", text: line.slice(plainStart, end) });
  };

  while (i < line.length) {
    const ch = line[i];
    // Line comments (`//`, `#`, `--` in SQL)
    if ((slashComments.has(lowerExt) && ch === "/" && line[i + 1] === "/") || (lowerExt === ".sql" && ch === "-" && line[i + 1] === "-")) {
      flushPlain(i);
      tokens.push({ kind: "comment", text: line.slice(i) });
      return tokens;
    }
    if (hashComments.has(lowerExt) && ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
      flushPlain(i);
      tokens.push({ kind: "comment", text: line.slice(i) });
      return tokens;
    }
    // Markup tags
    if (isMarkup && ch === "<" && (line[i + 1] === "/" || /[A-Za-z!?]/.test(line[i + 1] ?? ""))) {
      const close = line.indexOf(">", i + 1);
      if (close > i) {
        flushPlain(i);
        tokens.push({ kind: "tag", text: line.slice(i, close + 1) });
        i = close + 1;
        plainStart = i;
        continue;
      }
    }
    // Strings
    if (ch === '"' || ch === "'" || ch === "`") {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === "\\") {
          j += 2;
          continue;
        }
        if (line[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      flushPlain(i);
      const after = line.slice(j).trimStart();
      const kind: CodeTokenKind = isJson && ch === '"' && after.startsWith(":") ? "property" : "string";
      tokens.push({ kind, text: line.slice(i, j) });
      i = j;
      plainStart = i;
      continue;
    }
    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxXoObB._]/.test(line[j])) j += 1;
      flushPlain(i);
      tokens.push({ kind: "number", text: line.slice(i, j) });
      i = j;
      plainStart = i;
      continue;
    }
    // Identifiers / keywords / YAML-like keys
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$-]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      if ((lowerExt === ".yaml" || lowerExt === ".yml" || lowerExt === ".toml") && line[j] === ":") {
        flushPlain(i);
        tokens.push({ kind: "property", text: word });
        i = j;
        plainStart = i;
        continue;
      }
      if (CODE_KEYWORDS.has(word.toLowerCase()) && !word.includes("-")) {
        flushPlain(i);
        tokens.push({ kind: "keyword", text: word });
        i = j;
        plainStart = i;
        continue;
      }
      i = j;
      continue;
    }
    i += 1;
  }
  flushPlain(line.length);
  return tokens.length ? tokens : [{ kind: "plain", text: " " }];
}

/**
 * Formats a compact human-readable file kind label key suffix.
 */
export function viewerKindBadge(kind: TerminalFileKind, filePath: string): string {
  const dot = filePath.lastIndexOf(".");
  const ext = dot > filePath.lastIndexOf("/") ? filePath.slice(dot + 1).toUpperCase() : "";
  if (ext && ext.length <= 6) return ext;
  if (kind === "model3d") return "3D";
  return kind.toUpperCase();
}
