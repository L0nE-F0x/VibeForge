import { isLocalDockUrl } from "./dock-url.js";

export type TerminalUrlTarget = "dock" | "browser" | "system";
export type TerminalFileTarget = "preview" | "system" | "folder";
export type TerminalFileKind =
  | "dir"
  | "markdown"
  | "image"
  | "audio"
  | "video"
  | "pdf"
  | "html"
  | "model3d"
  | "text"
  | "executable"
  | "other";

export interface ResolvedTerminalFile {
  raw: string;
  path: string;
  exists: boolean;
  blocked?: boolean;
  kind: TerminalFileKind;
  size: number;
  line?: number;
  col?: number;
}

export interface FilePreviewData {
  kind: TerminalFileKind;
  path: string;
  name: string;
  size: number;
  mtimeMs?: number;
  text?: string;
  truncated?: boolean;
  mime?: string;
  bytes?: Uint8Array;
  /** Opaque `vf-viewer://media/<token>/<name>` URL served directly from disk with Range streaming. */
  mediaUrl?: string;
  streamed?: boolean;
  tooLarge?: boolean;
  blocked?: boolean;
  missing?: boolean;
}

export type ClassifiedTerminalLink =
  | { kind: "url"; url: string; local: boolean }
  | { kind: "file"; rawPath: string; line?: number; col?: number }
  | null;

export interface TerminalFileCandidate {
  text: string;
  rawPath: string;
  line?: number;
  col?: number;
  /** 1-based start column in xterm buffer coordinates (inclusive). */
  startCol: number;
  /** 1-based end column in xterm buffer coordinates (inclusive). */
  endCol: number;
}

export function normalizeTerminalUrlTarget(value: unknown, fallback: TerminalUrlTarget): TerminalUrlTarget {
  return value === "dock" || value === "browser" || value === "system" ? value : fallback;
}

export function normalizeTerminalFileTarget(value: unknown, fallback: TerminalFileTarget): TerminalFileTarget {
  return value === "preview" || value === "system" || value === "folder" ? value : fallback;
}

/** True for loopback and `.local` / `.localhost` http(s) URLs that naturally fit a local dev preview. */
export function isLocalWebUrl(url: string): boolean {
  if (!url) return false;
  if (isLocalDockUrl(url)) return true;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return host.endsWith(".localhost") || host.endsWith(".local");
  } catch {
    return false;
  }
}

/** Extract unique loopback (`localhost` / `127.0.0.1` / `[::1]`) http(s) URLs from a CLI message. */
export function extractLoopbackUrls(text: string): string[] {
  if (!text) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"{}|\\^`]+/gi)) {
    const cleaned = match[0].replace(/[),.;:!?]+$/g, "");
    if (!cleaned || seen.has(cleaned) || !isLocalDockUrl(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * Splits a trailing `:line`, `:line:col`, or `#L12` / `#L12-L20` suffix from a file path.
 * Preserves drive letters or bare colons that are not positive integer line numbers.
 */
export function splitPathLocation(raw: string): { path: string; line?: number; col?: number } {
  const hashMatch = /^(.*?)#L(\d+)(?:C(\d+)|-L?\d+)?$/i.exec(raw);
  if (hashMatch && hashMatch[1]) {
    const line = Number(hashMatch[2]);
    const col = hashMatch[3] ? Number(hashMatch[3]) : undefined;
    return { path: hashMatch[1], ...(line > 0 ? { line } : {}), ...(col && col > 0 ? { col } : {}) };
  }
  const colonMatch = /^(.*?):(\d+)(?::(\d+))?$/.exec(raw);
  if (colonMatch && colonMatch[1]) {
    const line = Number(colonMatch[2]);
    const col = colonMatch[3] ? Number(colonMatch[3]) : undefined;
    return { path: colonMatch[1], ...(line > 0 ? { line } : {}), ...(col && col > 0 ? { col } : {}) };
  }
  return { path: raw };
}

/**
 * Classifies an OSC 8 or clicked terminal URI. Accepts only `http:`, `https:`, and `file:` URIs
 * (plus bare absolute or tilde paths in OSC 8 links); rejects `javascript:`, `data:`, etc.
 */
export function classifyTerminalUri(raw: string): ClassifiedTerminalLink {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
    const { path: cleanPath, line, col } = splitPathLocation(trimmed);
    return { kind: "file", rawPath: cleanPath, ...(line ? { line } : {}), ...(col ? { col } : {}) };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    return { kind: "url", url: trimmed, local: isLocalWebUrl(trimmed) };
  }
  if (parsed.protocol === "file:") {
    // Allow local file URIs (`file:///...` or `file://localhost/...`), rejecting arbitrary remote hosts.
    const host = parsed.hostname.toLowerCase();
    if (host && host !== "localhost" && host !== "127.0.0.1") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    if (!decoded) return null;
    const hash = parsed.hash;
    const withHash = hash ? `${decoded}${hash}` : decoded;
    const { path: cleanPath, line, col } = splitPathLocation(withHash);
    return { kind: "file", rawPath: cleanPath, ...(line ? { line } : {}), ...(col ? { col } : {}) };
  }
  return null;
}

const STANDALONE_FILE_EXTS = new Set([
  "md",
  "mdx",
  "markdown",
  "txt",
  "json",
  "yaml",
  "yml",
  "toml",
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "css",
  "scss",
  "html",
  "htm",
  "svg",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "bmp",
  "ico",
  "tif",
  "tiff",
  "mp3",
  "wav",
  "ogg",
  "flac",
  "m4a",
  "aac",
  "opus",
  "mp4",
  "webm",
  "mov",
  "ogv",
  "m4v",
  "mkv",
  "pdf",
  "stl",
  "obj",
  "glb",
  "gltf",
  "csv",
  "tsv",
  "xml",
  "jsonc",
  "ini",
  "cfg",
  "conf",
  "log",
  "py",
  "rs",
  "go",
  "c",
  "cpp",
  "h",
  "hpp",
  "java",
  "kt",
  "rb",
  "php",
  "swift",
  "lua",
  "zig",
  "sql",
  "sh",
  "env",
]);

const LEADING_TRIM = /^[\s"'`([{<]+/;
const TRAILING_TRIM = /[\s"'`)\]}>,;!?]+$/;

function trimCandidateToken(token: string, tokenStart: number): { cleaned: string; startOffset: number } | null {
  let start = 0;
  let end = token.length;
  const lead = LEADING_TRIM.exec(token);
  if (lead) start = lead[0].length;
  const body = token.slice(start);
  const trail = TRAILING_TRIM.exec(body);
  if (trail) end -= trail[0].length;
  // Strip sentence-ending periods or colons without stripping `../` or `:line`.
  while (end > start) {
    const ch = token[end - 1];
    if (ch === "." && token.slice(start, end) !== "." && !token.slice(start, end).endsWith("..")) {
      end -= 1;
      continue;
    }
    if (ch === ":") {
      end -= 1;
      continue;
    }
    break;
  }
  const cleaned = token.slice(start, end);
  if (!cleaned) return null;
  return { cleaned, startOffset: tokenStart + start };
}

function looksLikeFilePath(candidate: string): boolean {
  if (!candidate || candidate.length < 2 || candidate.length > 512) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) return false;
  if (candidate.startsWith("--") || candidate.startsWith("mailto:")) return false;
  const { path: cleanPath } = splitPathLocation(candidate);
  if (!cleanPath) return false;
  // Ignore common non-path slash tokens: dates, fractions, `y/n`, `on/off`, `true/false`, `http/https`.
  if (/^\d+\/\d+(?:\/\d+)?$/.test(cleanPath)) return false;
  if (/^(?:y\/n|yes\/no|on\/off|true\/false|http\/https|read\/write|in\/out|up\/down|left\/right)$/i.test(cleanPath)) return false;
  if (cleanPath.startsWith("/") || cleanPath.startsWith("~/") || cleanPath.startsWith("./") || cleanPath.startsWith("../")) {
    return cleanPath.length > 2 && /[A-Za-z0-9._-]/.test(cleanPath.slice(1));
  }
  if (cleanPath.includes("/")) {
    const parts = cleanPath.split("/").filter(Boolean);
    if (parts.length < 2) return false;
    // Require at least one segment with a dot, hyphen, underscore, or >=2 chars so `a/b` isn't noisy.
    return parts.some((part) => part.includes(".") || part.length >= 2) && !cleanPath.startsWith("//");
  }
  // Standalone filename with a known doc/media/code extension (e.g. `README.md`, `demo.mp4`, `app.ts:42`).
  const dot = cleanPath.lastIndexOf(".");
  if (dot <= 0 || dot >= cleanPath.length - 1) return false;
  // Reject version strings like `v4.6.1` or `4.6.1`.
  if (/^v?\d+(?:\.\d+)+$/i.test(cleanPath)) return false;
  const ext = cleanPath.slice(dot + 1).toLowerCase();
  return STANDALONE_FILE_EXTS.has(ext);
}

/**
 * Extracts plausible file/folder path candidates from a single terminal buffer line.
 * Callers verify existence on disk against the terminal's cwd before making them clickable.
 */
export function extractTerminalFileCandidates(lineText: string): TerminalFileCandidate[] {
  if (!lineText || !lineText.trim()) return [];
  const results: TerminalFileCandidate[] = [];
  const seen = new Set<string>();
  const tokenRe = /\S+/g;
  for (const match of lineText.matchAll(tokenRe)) {
    const rawToken = match[0];
    const index = match.index ?? 0;
    const trimmed = trimCandidateToken(rawToken, index);
    if (!trimmed) continue;
    const { cleaned, startOffset } = trimmed;
    if (!looksLikeFilePath(cleaned)) continue;
    const { path: rawPath, line, col } = splitPathLocation(cleaned);
    const startCol = startOffset + 1;
    const endCol = startOffset + cleaned.length;
    const key = `${startCol}:${endCol}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({
      text: cleaned,
      rawPath,
      ...(line ? { line } : {}),
      ...(col ? { col } : {}),
      startCol,
      endCol,
    });
  }
  return results;
}

export function isPreviewableFileKind(kind: TerminalFileKind): boolean {
  return (
    kind === "markdown" ||
    kind === "image" ||
    kind === "audio" ||
    kind === "video" ||
    kind === "pdf" ||
    kind === "html" ||
    kind === "model3d" ||
    kind === "text"
  );
}

export function resolveDefaultUrlAction(
  local: boolean,
  hasDock: boolean,
  settings?: { terminalLocalLinkTarget?: TerminalUrlTarget; terminalWebLinkTarget?: TerminalUrlTarget },
): TerminalUrlTarget {
  const chosen: TerminalUrlTarget = local
    ? (settings?.terminalLocalLinkTarget ?? "dock")
    : (settings?.terminalWebLinkTarget ?? "system");
  if (chosen === "dock" && !hasDock) return "browser";
  return chosen;
}

export function resolveDefaultFileAction(
  file: Pick<ResolvedTerminalFile, "kind" | "blocked">,
  inCode: boolean,
  settings?: { terminalFileLinkTarget?: TerminalFileTarget },
): "preview" | "system" | "folder" | "blocked" {
  if (file.blocked) return "blocked";
  // Never blindly `xdg-open` executable scripts/binaries from terminal output: reveal in file manager instead.
  if (file.kind === "executable") return "folder";
  const pref = settings?.terminalFileLinkTarget ?? "preview";
  if (file.kind === "dir") return pref === "folder" ? "folder" : "system";
  if (pref === "preview" && inCode && isPreviewableFileKind(file.kind)) return "preview";
  if (pref === "folder") return "folder";
  return "system";
}
