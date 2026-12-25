import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyTerminalUri,
  splitPathLocation,
  type FilePreviewData,
  type ResolvedTerminalFile,
  type TerminalFileKind,
} from "../shared/terminal-links.js";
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
const MAX_MEDIA_PREVIEW_BYTES = 40 * 1024 * 1024;

const MARKDOWN_EXTS = new Set([".md", ".mdx", ".markdown"]);
const IMAGE_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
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
  ".html",
  ".htm",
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

function classifyFileKind(filePath: string, stat: fs.Stats): { kind: TerminalFileKind; mime?: string } {
  if (stat.isDirectory()) return { kind: "dir" };
  const ext = path.extname(filePath).toLowerCase();
  if (MARKDOWN_EXTS.has(ext)) return { kind: "markdown", mime: "text/markdown" };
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
  if (kind === "markdown" || kind === "text") {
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
      return { kind, path: resolved, name, size: stat.size, mime, tooLarge: true };
    }
    const raw = fs.readFileSync(resolved);
    return {
      kind,
      path: resolved,
      name,
      size: stat.size,
      mime,
      bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      tooLarge: false,
    };
  }
  return { kind, path: resolved, name, size: stat.size, mime };
}

/** Non-blocking file preview reader for Electron IPC so 40 MB media previews never freeze the main thread. */
export async function readFilePreviewAsync(
  target: string,
  protectedPaths: readonly string[] = [],
  home = os.homedir(),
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
    return { kind, path: resolved, name, size: 0 };
  }
  if (kind === "markdown" || kind === "text") {
    const truncated = stat.size > MAX_TEXT_PREVIEW_BYTES;
    const toRead = Math.min(stat.size, MAX_TEXT_PREVIEW_BYTES);
    const buf = Buffer.alloc(toRead);
    const handle = await fs.promises.open(resolved, "r");
    try {
      const { bytesRead } = await handle.read(buf, 0, toRead, 0);
      return {
        kind,
        path: resolved,
        name,
        size: stat.size,
        text: buf.subarray(0, bytesRead).toString("utf8"),
        truncated,
        mime,
      };
    } finally {
      await handle.close();
    }
  }
  if (kind === "image" || kind === "audio" || kind === "video") {
    if (stat.size > MAX_MEDIA_PREVIEW_BYTES) {
      return { kind, path: resolved, name, size: stat.size, mime, tooLarge: true };
    }
    const raw = await fs.promises.readFile(resolved);
    return {
      kind,
      path: resolved,
      name,
      size: stat.size,
      mime,
      bytes: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength),
      tooLarge: false,
    };
  }
  return { kind, path: resolved, name, size: stat.size, mime };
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
