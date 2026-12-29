import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  classifyTerminalUri,
  isPreviewableFileKind,
  splitPathLocation,
  type FilePreviewData,
  type ResolvedTerminalFile,
  type TerminalFileKind,
} from "../shared/terminal-links.js";
import { MAX_3D_BYTES } from "../shared/model3d.js";
import type { ViewerArtifact } from "../shared/viewer.js";
import { matchProtectedPath } from "./protected-paths.js";

export interface FileNode {
  name: string;
  path: string;
  kind: "file" | "dir" | "link";
  /** Folders that are usually noise (dependencies, build output) are listed but dimmed. */
  quiet?: boolean;
}

const HIDDEN = new Set([".git"]);
const QUIET = new Set(["node_modules", "dist", "dist-electron", "build", ".next", ".nuxt", "target", ".venv", "venv", "__pycache__", ".cache", ".turbo", ".vite", "coverage"]);
const LIMIT = 500;
const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;
const MAX_STREAM_TEXT_PREVIEW_BYTES = 512 * 1024;
const MAX_MEDIA_PREVIEW_BYTES = 40 * 1024 * 1024;
const MAX_STREAM_IMAGE_BYTES = 150 * 1024 * 1024;

const MARKDOWN_EXTS = new Set([".md", ".mdx", ".markdown"]);
const HTML_EXTS = new Set([".html", ".htm"]);
const PDF_EXTS = new Set([".pdf"]);
const MODEL3D_MIMES: Record<string, string> = {
  ".stl": "model/stl",
  ".obj": "model/obj",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};
const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
};
const AUDIO_MIMES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".opus": "audio/opus",
};
const VIDEO_MIMES: Record<string, string> = {
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".ogv": "video/ogg",
  ".mov": "video/quicktime",
  ".m4v": "video/mp4",
  ".mkv": "video/x-matroska",
};
const EXECUTABLE_EXTS = new Set([".sh", ".bash", ".zsh", ".fish", ".desktop", ".appimage", ".run", ".bin", ".exe", ".msi", ".bat", ".cmd"]);
const TEXT_EXTS = new Set([
  ".txt",
  ".json",
  ".jsonc",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".conf",
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".css",
  ".scss",
  ".less",
  ".xml",
  ".py",
  ".rs",
  ".go",
  ".c",
  ".cpp",
  ".cc",
  ".h",
  ".hpp",
  ".java",
  ".kt",
  ".kts",
  ".rb",
  ".php",
  ".swift",
  ".zig",
  ".lua",
  ".r",
  ".tex",
  ".svelte",
  ".vue",
  ".astro",
  ".graphql",
  ".gql",
  ".proto",
  ".prisma",
  ".tf",
  ".hcl",
  ".nix",
  ".sql",
  ".csv",
  ".tsv",
  ".log",
  ".env",
  ".gitignore",
  ".dockerfile",
]);

export { shellQuote } from "../shared/text.js";

function sortFileNodes(nodes: FileNode[]): FileNode[] {
  nodes.sort((a, b) => {
    const aDir = a.kind === "dir" ? 0 : 1;
    const bDir = b.kind === "dir" ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    if (Boolean(a.quiet) !== Boolean(b.quiet)) return a.quiet ? 1 : -1;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  });
  return nodes.slice(0, LIMIT);
}

/** One level of a folder, directories first. The tree loads lazily as folders open. */
export function listDir(dir: string): FileNode[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nodes: FileNode[] = [];
  for (const entry of entries) {
    if (HIDDEN.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    let kind: FileNode["kind"] = entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "link" : "file";
    if (kind === "link") {
      try {
        if (fs.statSync(full).isDirectory()) kind = "dir";
      } catch {
        /* dangling link stays a link */
      }
    }
    if (kind === "file" && !entry.isFile() && !entry.isSymbolicLink()) continue;
    nodes.push({ name: entry.name, path: full, kind, quiet: QUIET.has(entry.name) || undefined });
  }
  return sortFileNodes(nodes);
}

/** Non-blocking directory listing for IPC callers so slow disks never stall the Electron main thread. */
export async function listDirAsync(dir: string): Promise<FileNode[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const nodes: FileNode[] = [];
  await Promise.all(
    entries.map(async (entry) => {
      if (HIDDEN.has(entry.name)) return;
      const full = path.join(dir, entry.name);
      let kind: FileNode["kind"] = entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "link" : "file";
      if (kind === "link") {
        try {
          if ((await fs.promises.stat(full)).isDirectory()) kind = "dir";
        } catch {
          /* dangling link stays a link */
        }
      }
      if (kind === "file" && !entry.isFile() && !entry.isSymbolicLink()) return;
      nodes.push({ name: entry.name, path: full, kind, quiet: QUIET.has(entry.name) || undefined });
    }),
  );
  return sortFileNodes(nodes);
}

export function classifyFileKind(filePath: string, stat: fs.Stats): { kind: TerminalFileKind; mime?: string } {
  if (stat.isDirectory()) return { kind: "dir" };
  const ext = path.extname(filePath).toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) return { kind: "markdown", mime: "text/markdown" };
  if (HTML_EXTS.has(ext)) return { kind: "html", mime: "text/html" };
  if (PDF_EXTS.has(ext)) return { kind: "pdf", mime: "application/pdf" };
  if (ext in MODEL3D_MIMES) return { kind: "model3d", mime: MODEL3D_MIMES[ext] };
  if (ext in IMAGE_MIMES) return { kind: "image", mime: IMAGE_MIMES[ext] };
  if (ext in AUDIO_MIMES) return { kind: "audio", mime: AUDIO_MIMES[ext] };
  if (ext in VIDEO_MIMES) return { kind: "video", mime: VIDEO_MIMES[ext] };
  if (EXECUTABLE_EXTS.has(ext)) return { kind: "executable" };
  if (TEXT_EXTS.has(ext)) return { kind: "text", mime: "text/plain" };
  const base = path.basename(filePath).toLowerCase();
  if (base === "makefile" || base === "dockerfile" || base === "license" || base === "readme" || base === "pkgbuild") {
    return { kind: "text", mime: "text/plain" };
  }
  if ((stat.mode & 0o111) !== 0) return { kind: "executable" };
  return { kind: "other" };
}

function expandTerminalPath(rawPath: string, cwd: string, home: string): string | null {
  const clean = rawPath.trim();
  if (!clean || clean.includes("\0")) return null;
  if (clean === "~") return path.resolve(home);
  if (clean.startsWith("~/")) return path.resolve(home, clean.slice(2));
  if (path.isAbsolute(clean)) return path.resolve(clean);
  return cwd ? path.resolve(cwd, clean) : null;
}

function parseLinkCandidate(
  rawUriOrPath: string,
  cwd: string,
  home: string,
): { trimmed: string; abs: string; line?: number; col?: number } | null {
  const trimmed = rawUriOrPath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  let candidatePath = trimmed;
  let line: number | undefined;
  let col: number | undefined;
  if (/^file:/i.test(trimmed)) {
    const classified = classifyTerminalUri(trimmed);
    if (!classified || classified.kind !== "file") return null;
    candidatePath = classified.rawPath;
    line = classified.line;
    col = classified.col;
  } else {
    const split = splitPathLocation(trimmed);
    candidatePath = split.path;
    line = split.line;
    col = split.col;
  }
  const abs = expandTerminalPath(candidatePath, cwd, home);
  return abs ? { trimmed, abs, line, col } : null;
}

function formatResolvedFile(
  trimmed: string,
  resolved: string,
  stat: fs.Stats,
  cwd: string,
  protectedPaths: readonly string[],
  home: string,
  line?: number,
  col?: number,
): ResolvedTerminalFile {
  const blocked = matchProtectedPath(resolved, protectedPaths, { homeDir: home, cwd }) !== null;
  if (blocked) {
    return {
      raw: trimmed,
      path: resolved,
      exists: true,
      blocked: true,
      kind: "other",
      size: 0,
      ...(line ? { line } : {}),
      ...(col ? { col } : {}),
    };
  }
  const { kind } = classifyFileKind(resolved, stat);
  return {
    raw: trimmed,
    path: resolved,
    exists: true,
    kind,
    size: stat.isDirectory() ? 0 : stat.size,
    ...(line ? { line } : {}),
    ...(col ? { col } : {}),
  };
}

/**
 * Resolves a terminal file URI (`file://...`) or plain path against `cwd` and checks existence,
 * Protected Paths, and file kind. Returns `null` when the target does not exist on disk.
 */
export function resolveTerminalFileLink(
  rawUriOrPath: string,
  cwd: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): ResolvedTerminalFile | null {
  const parsed = parseLinkCandidate(rawUriOrPath, cwd, home);
  if (!parsed) return null;
  let resolved: string;
  let stat: fs.Stats;
  try {
    resolved = fs.realpathSync(parsed.abs);
    stat = fs.statSync(resolved);
  } catch {
    return null;
  }
  return formatResolvedFile(parsed.trimmed, resolved, stat, cwd, protectedPaths, home, parsed.line, parsed.col);
}

/** Async version of `resolveTerminalFileLink` for Electron IPC handlers. */
export async function resolveTerminalFileLinkAsync(
  rawUriOrPath: string,
  cwd: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): Promise<ResolvedTerminalFile | null> {
  const parsed = parseLinkCandidate(rawUriOrPath, cwd, home);
  if (!parsed) return null;
  let resolved: string;
  let stat: fs.Stats;
  try {
    resolved = await fs.promises.realpath(parsed.abs);
    stat = await fs.promises.stat(resolved);
  } catch {
    return null;
  }
  return formatResolvedFile(parsed.trimmed, resolved, stat, cwd, protectedPaths, home, parsed.line, parsed.col);
}

/** Batch-resolves candidate tokens from a terminal line against `cwd`, returning only existing matches. */
export function resolveTerminalFileLinks(
  candidates: readonly string[],
  cwd: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): ResolvedTerminalFile[] {
  const out: ResolvedTerminalFile[] = [];
  for (const candidate of candidates.slice(0, 64)) {
    const resolved = resolveTerminalFileLink(candidate, cwd, protectedPaths, home);
    if (resolved) out.push(resolved);
  }
  return out;
}

const LINK_RESOLVE_CONCURRENCY = 16;

/** Non-blocking batch terminal file-link resolver with bounded concurrency for Electron IPC. */
export async function resolveTerminalFileLinksAsync(
  candidates: readonly string[],
  cwd: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): Promise<ResolvedTerminalFile[]> {
  const list = candidates.slice(0, 64);
  if (!list.length) return [];
  const results = new Array<ResolvedTerminalFile | null>(list.length).fill(null);
  let next = 0;
  const worker = async () => {
    while (next < list.length) {
      const idx = next++;
      results[idx] = await resolveTerminalFileLinkAsync(list[idx], cwd, protectedPaths, home);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LINK_RESOLVE_CONCURRENCY, list.length) }, () => worker()));
  return results.filter((item): item is ResolvedTerminalFile => item !== null);
}

/** Reads a safe bounded preview for Code's Quick Preview panel, enforcing Protected Paths and size caps. */
export function readFilePreview(
  target: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): FilePreviewData {
  const clean = target.trim();
  if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) {
    throw new Error("Invalid file path.");
  }
  let resolved: string;
  let stat: fs.Stats;
  try {
    resolved = fs.realpathSync(clean);
    stat = fs.statSync(resolved);
  } catch {
    throw new Error("That file could not be found.");
  }
  const name = path.basename(resolved);
  if (matchProtectedPath(resolved, protectedPaths, { homeDir: home }) !== null) {
    return { kind: "other", path: resolved, name, size: 0, blocked: true };
  }
  const { kind, mime } = classifyFileKind(resolved, stat);
  if (kind === "dir") {
    return { kind, path: resolved, name, size: 0 };
  }
  if (kind === "markdown" || kind === "text" || kind === "html") {
    const truncated = stat.size > MAX_TEXT_PREVIEW_BYTES;
    const toRead = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES);
    const buf = Buffer.alloc(toRead);
    const fd = fs.openSync(resolved, "r");
    try {
      const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
      return {
        kind,
        path: resolved,
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        text: buf.subarray(0, bytesRead).toString("utf8"),
        truncated,
        mime,
      };
    } finally {
      fs.closeSync(fd);
    }
  }
  if (kind === "image" || kind === "audio" || kind === "video") {
    if (stat.size > MAX_MEDIA_PREVIEW_BYTES) {
      return { kind, path: resolved, name, size: stat.size, mtimeMs: stat.mtimeMs, mime, tooLarge: true };
    }
    const raw = fs.readFileSync(resolved);
    return {
      kind,
      path: resolved,
      name,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mime,
      bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      tooLarge: false,
    };
  }
  if (kind === "model3d") {
    return {
      kind,
      path: resolved,
      name,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mime,
      tooLarge: stat.size > MAX_3D_BYTES,
    };
  }
  return { kind, path: resolved, name, size: stat.size, mtimeMs: stat.mtimeMs, mime };
}

export interface ReadFilePreviewOptions {
  /** When true (Electron IPC with `vf-viewer://`), omit binary bytes so media/PDF/3D stream directly from disk. */
  streamMedia?: boolean;
  /** Maximum inline UTF-8 text bytes to read (defaults to 512 KB when streaming, 256 KB otherwise). */
  maxTextBytes?: number;
}

/** Non-blocking file preview reader for Electron IPC so large media previews never freeze or bloat the main thread. */
export async function readFilePreviewAsync(
  target: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
  options: ReadFilePreviewOptions = {},
): Promise<FilePreviewData> {
  const clean = target.trim();
  if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) {
    throw new Error("Invalid file path.");
  }
  let resolved: string;
  let stat: fs.Stats;
  try {
    resolved = await fs.promises.realpath(clean);
    stat = await fs.promises.stat(resolved);
  } catch {
    throw new Error("That file could not be found.");
  }
  const name = path.basename(resolved);
  if (matchProtectedPath(resolved, protectedPaths, { homeDir: home }) !== null) {
    return { kind: "other", path: resolved, name, size: 0, blocked: true };
  }
  const { kind, mime } = classifyFileKind(resolved, stat);
  if (kind === "dir") {
    return { kind, path: resolved, name, size: 0, mtimeMs: stat.mtimeMs };
  }
  const textLimit = options.maxTextBytes ?? (options.streamMedia ? MAX_STREAM_TEXT_PREVIEW_BYTES : MAX_TEXT_PREVIEW_BYTES);
  if (kind === "markdown" || kind === "text" || kind === "html") {
    const truncated = stat.size > textLimit;
    const toRead = Math.min(stat.size, textLimit);
    const buf = Buffer.alloc(toRead);
    const handle = await fs.promises.open(resolved, "r");
    try {
      const { bytesRead } = await handle.read(buf, 0, toRead, 0);
      return {
        kind,
        path: resolved,
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        text: buf.subarray(0, bytesRead).toString("utf8"),
        truncated,
        mime,
      };
    } finally {
      await handle.close();
    }
  }
  if (kind === "image" || kind === "audio" || kind === "video" || kind === "pdf" || kind === "model3d") {
    if (options.streamMedia) {
      const tooLarge =
        (kind === "image" && stat.size > MAX_STREAM_IMAGE_BYTES) ||
        (kind === "model3d" && stat.size > MAX_3D_BYTES);
      // Include bounded SVG markup alongside the streamed image URL so Viewer can offer a Source toggle.
      let svgText: string | undefined;
      let svgTruncated: boolean | undefined;
      if (kind === "image" && mime === "image/svg+xml" && !tooLarge) {
        const cap = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES);
        svgTruncated = stat.size > MAX_TEXT_PREVIEW_BYTES;
        const buf = Buffer.alloc(cap);
        const handle = await fs.promises.open(resolved, "r");
        try {
          const { bytesRead } = await handle.read(buf, 0, cap, 0);
          svgText = buf.subarray(0, bytesRead).toString("utf8");
        } finally {
          await handle.close();
        }
      }
      return {
        kind,
        path: resolved,
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mime,
        streamed: !tooLarge,
        tooLarge,
        ...(svgText !== undefined ? { text: svgText, truncated: svgTruncated } : {}),
      };
    }
    if (kind === "image" || kind === "audio" || kind === "video") {
      if (stat.size > MAX_MEDIA_PREVIEW_BYTES) {
        return { kind, path: resolved, name, size: stat.size, mtimeMs: stat.mtimeMs, mime, tooLarge: true };
      }
      const raw = await fs.promises.readFile(resolved);
      return {
        kind,
        path: resolved,
        name,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        mime,
        bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
        tooLarge: false,
      };
    }
    return {
      kind,
      path: resolved,
      name,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      mime,
      ...(kind === "model3d" ? { tooLarge: stat.size > MAX_3D_BYTES } : {}),
    };
  }
  return { kind, path: resolved, name, size: stat.size, mtimeMs: stat.mtimeMs, mime };
}

const SIBLING_LIMIT = 150;

/**
 * Lists viewable sibling files in the same parent folder as `targetPath` (excluding Protected Paths),
 * sorted naturally so images/documents/media can be stepped through smoothly in the Viewer.
 */
export async function listViewerSiblingsAsync(
  targetPath: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): Promise<ViewerArtifact[]> {
  let resolvedTarget: string;
  try {
    resolvedTarget = await fs.promises.realpath(targetPath);
  } catch {
    return [];
  }
  const dir = path.dirname(resolvedTarget);
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: ViewerArtifact[] = [];
  const bounded = entries.slice(0, 400);
  await Promise.all(
    bounded.map(async (entry) => {
      if (HIDDEN.has(entry.name) || entry.name.startsWith(".")) return;
      const full = path.join(dir, entry.name);
      let real: string;
      let stat: fs.Stats;
      try {
        real = await fs.promises.realpath(full);
        stat = await fs.promises.stat(real);
      } catch {
        return;
      }
      if (!stat.isFile()) return;
      if (matchProtectedPath(real, protectedPaths, { homeDir: home }) !== null) return;
      const { kind, mime } = classifyFileKind(real, stat);
      if (!isPreviewableFileKind(kind)) return;
      results.push({
        path: real,
        name: entry.name,
        kind,
        mime,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        source: "scan",
        addedAt: stat.mtimeMs,
      });
    }),
  );
  results.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  return results.slice(0, SIBLING_LIMIT);
}

const SCAN_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist-electron",
  ".next",
  ".nuxt",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
  ".turbo",
  ".vite",
  "coverage",
]);

/**
 * Bounded non-blocking scan of a workspace for recently modified viewable artifacts (images, PDFs,
 * video, audio, 3D models, HTML, Markdown), respecting Protected Paths and directory depth/count limits.
 */
export async function scanRecentWorkspaceArtifactsAsync(
  workspaceRoot: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
  opts: {
    workspaceId?: string;
    workspaceName?: string;
    maxDepth?: number;
    maxEntries?: number;
    limit?: number;
    preferVisual?: boolean;
  } = {},
): Promise<ViewerArtifact[]> {
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(workspaceRoot);
  } catch {
    return [];
  }
  const maxDepth = opts.maxDepth ?? 3;
  const maxEntries = opts.maxEntries ?? 400;
  const limit = opts.limit ?? 30;
  let seen = 0;
  const found: ViewerArtifact[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootReal, depth: 0 }];

  while (queue.length > 0 && seen < maxEntries) {
    const current = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (seen >= maxEntries) break;
      if (entry.name.startsWith(".") || SCAN_SKIP_DIRS.has(entry.name)) continue;
      seen += 1;
      const full = path.join(current.dir, entry.name);
      let real: string;
      let stat: fs.Stats;
      try {
        real = await fs.promises.realpath(full);
        stat = await fs.promises.stat(real);
      } catch {
        continue;
      }
      if (matchProtectedPath(real, protectedPaths, { homeDir: home, cwd: rootReal }) !== null) continue;
      if (stat.isDirectory()) {
        if (current.depth < maxDepth) queue.push({ dir: real, depth: current.depth + 1 });
        continue;
      }
      if (!stat.isFile()) continue;
      const { kind, mime } = classifyFileKind(real, stat);
      if (!isPreviewableFileKind(kind)) continue;
      if (opts.preferVisual && kind === "text") continue;
      const relPath = path.relative(rootReal, real).split(path.sep).join("/");
      found.push({
        path: real,
        name: entry.name,
        relPath,
        kind,
        mime,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ...(opts.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts.workspaceName ? { workspaceName: opts.workspaceName } : {}),
        source: "scan",
        addedAt: stat.mtimeMs,
      });
    }
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

/**
 * Ordered list of ancestor directories inside `root` that should expand in `FilesPanel`
 * to reveal `targetPath`. Returns `null` when `targetPath` is outside `root`.
 */
export function ancestorDirsForReveal(root: string, targetPath: string): string[] | null {
  const cleanRoot = path.resolve(root);
  const cleanTarget = path.resolve(targetPath);
  const rel = path.relative(cleanRoot, cleanTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  if (!rel) return [];
  const segments = rel.split(path.sep).filter(Boolean);
  const dirs: string[] = [];
  let cursor = cleanRoot;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    dirs.push(cursor);
  }
  return dirs;
}

const MAX_READ_LINES_FILE_BYTES = 4 * 1024 * 1024;
const MAX_READ_LINES_SPAN = 200;

export interface FileLinesResult {
  lines: Array<{ line: number; text: string }>;
  totalLines: number;
  hasMore: boolean;
  blocked?: boolean;
}

/**
 * Read a bounded 1-based inclusive line slice from a text file for diff context expansion.
 * Enforces Protected Paths, rejects binary or oversized files, and caps spans to 200 lines.
 */
export async function readFileLinesAsync(
  target: string,
  startLine: number,
  endLine: number,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
): Promise<FileLinesResult> {
  const clean = target.trim();
  if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) {
    throw new Error("Invalid file path.");
  }
  let resolved: string;
  let stat: fs.Stats;
  try {
    resolved = await fs.promises.realpath(clean);
    stat = await fs.promises.stat(resolved);
  } catch {
    return { lines: [], totalLines: 0, hasMore: false };
  }
  if (matchProtectedPath(resolved, protectedPaths, { homeDir: home }) !== null) {
    return { lines: [], totalLines: 0, hasMore: false, blocked: true };
  }
  if (!stat.isFile() || stat.size > MAX_READ_LINES_FILE_BYTES) {
    return { lines: [], totalLines: 0, hasMore: false };
  }
  const raw = await fs.promises.readFile(resolved);
  const probeLen = Math.min(raw.length, 4096);
  for (let i = 0; i < probeLen; i += 1) {
    if (raw[i] === 0) return { lines: [], totalLines: 0, hasMore: false };
  }
  const all = raw.toString("utf8").split(/\r?\n/);
  const totalLines = all.length;
  const start = Math.max(1, Math.floor(Number.isFinite(startLine) ? startLine : 1));
  const wantedEnd = Math.max(start, Math.floor(Number.isFinite(endLine) ? endLine : start));
  const end = Math.min(totalLines, start + MAX_READ_LINES_SPAN - 1, wantedEnd);
  const lines: Array<{ line: number; text: string }> = [];
  for (let lineNo = start; lineNo <= end; lineNo += 1) {
    lines.push({ line: lineNo, text: all[lineNo - 1] ?? "" });
  }
  return { lines, totalLines, hasMore: end < totalLines };
}

const execFileAsync = promisify(execFile);

export interface WorkspaceFileHit {
  path: string;
  relPath: string;
  name: string;
}

/**
 * Returns a map of absolute paths inside `dir` to a single-letter Git status badge
 * (`M`, `A`, `D`, `R`, `U`, `?`), plus `"dirty"` for ancestor folders containing changes.
 * Returns `{}` outside git repositories or on timeout.
 */
export async function gitStatusMapAsync(dir: string): Promise<Record<string, string>> {
  const clean = dir.trim();
  if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return {};
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(clean);
  } catch {
    return {};
  }
  let stdout = "";
  try {
    const res = await execFileAsync("git", ["status", "--porcelain=v1", "-z"], {
      cwd: rootReal,
      timeout: 3000,
      maxBuffer: 2 * 1024 * 1024,
    });
    stdout = res.stdout;
  } catch {
    return {};
  }
  const map: Record<string, string> = {};
  const tokens = stdout.split("\0");
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const relRaw = entry.slice(3);
    // For renames/copies (`R ` / `C `), porcelain -z emits the source path as the next NUL token.
    if (x === "R" || x === "C" || y === "R" || y === "C") i += 1;
    let code = "M";
    if (x === "?" && y === "?") code = "?";
    else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) code = "U";
    else if (x === "A" || y === "A") code = "A";
    else if (x === "D" || y === "D") code = "D";
    else if (x === "R" || y === "R") code = "R";
    const abs = path.resolve(rootReal, relRaw);
    map[abs] = code;
    let parent = path.dirname(abs);
    while (parent && parent.length >= rootReal.length && parent.startsWith(rootReal)) {
      if (parent === rootReal) break;
      if (!map[parent]) map[parent] = "dirty";
      const next = path.dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  return map;
}

function scoreFileMatch(relLower: string, nameLower: string, needle: string): number {
  if (!needle) return 1;
  if (nameLower === needle) return 1000;
  if (nameLower.startsWith(needle)) return 850 - Math.min(200, nameLower.length);
  const nameIdx = nameLower.indexOf(needle);
  if (nameIdx >= 0) return 700 - Math.min(200, nameIdx * 4 + relLower.length);
  const relIdx = relLower.indexOf(needle);
  if (relIdx >= 0) return 550 - Math.min(200, relIdx + relLower.length);
  // Ordered fuzzy subsequence match across the relative path.
  let qi = 0;
  let streak = 0;
  let bestStreak = 0;
  for (let i = 0; i < relLower.length && qi < needle.length; i += 1) {
    if (relLower[i] === needle[qi]) {
      qi += 1;
      streak += 1;
      if (streak > bestStreak) bestStreak = streak;
    } else {
      streak = 0;
    }
  }
  if (qi < needle.length) return 0;
  return 200 + bestStreak * 15 - Math.min(180, relLower.length);
}

const MAX_SEARCH_FILES = 6000;

async function listWorkspaceRelativeFiles(rootReal: string): Promise<string[]> {
  try {
    const res = await execFileAsync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
      cwd: rootReal,
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return res.stdout.split("\0").filter(Boolean).slice(0, MAX_SEARCH_FILES);
  } catch {
    // Non-git folder: bounded BFS skipping dependency/build noise directories.
    const found: string[] = [];
    const queue: Array<{ dir: string; prefix: string }> = [{ dir: rootReal, prefix: "" }];
    while (queue.length > 0 && found.length < MAX_SEARCH_FILES) {
      const current = queue.shift()!;
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(current.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (found.length >= MAX_SEARCH_FILES) break;
        if (HIDDEN.has(entry.name) || SCAN_SKIP_DIRS.has(entry.name)) continue;
        const rel = current.prefix ? `${current.prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          queue.push({ dir: path.join(current.dir, entry.name), prefix: rel });
        } else if (entry.isFile()) {
          found.push(rel);
        }
      }
    }
    return found;
  }
}

/**
 * Fast workspace file finder for `Ctrl+P` Quick File Finder and scoped `Ctrl+K` (`/`).
 * Uses `git ls-files` (with bounded non-git BFS fallback), respects Protected Paths,
 * and returns top fuzzy-ranked matches.
 */
export async function searchWorkspaceFilesAsync(
  dir: string,
  query: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
  limit = 60,
): Promise<WorkspaceFileHit[]> {
  const clean = dir.trim();
  if (!clean || clean.includes("\0") || !path.isAbsolute(clean)) return [];
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(clean);
  } catch {
    return [];
  }
  const needle = query.trim().toLowerCase();
  const cap = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 60)));
  const relFiles = await listWorkspaceRelativeFiles(rootReal);
  const scored: Array<{ score: number; hit: WorkspaceFileHit }> = [];
  for (const rawRel of relFiles) {
    const relPath = rawRel.replace(/\\/g, "/");
    const name = path.posix.basename(relPath);
    const score = scoreFileMatch(relPath.toLowerCase(), name.toLowerCase(), needle);
    if (score <= 0) continue;
    const abs = path.resolve(rootReal, rawRel);
    if (matchProtectedPath(abs, protectedPaths, { homeDir: home, cwd: rootReal }) !== null) continue;
    scored.push({ score, hit: { path: abs, relPath, name } });
  }
  scored.sort((a, b) => b.score - a.score || a.hit.relPath.length - b.hit.relPath.length || a.hit.relPath.localeCompare(b.hit.relPath));
  return scored.slice(0, cap).map((entry) => entry.hit);
}
