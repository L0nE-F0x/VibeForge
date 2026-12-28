import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { matchProtectedPath } from "../src/core/protected-paths.js";

// Secure streaming protocol (`vf-viewer://media/<token>/<basename>`) for VibeForge's Viewer.
//
// Security properties:
// 1. Opaque random capability tokens: URLs never accept arbitrary filesystem paths.
// 2. Session isolation: registered ONLY on `session.defaultSession` (never `persist:browser` or `persist:dock`).
// 3. Live enforcement on every request: checks App Lock, re-resolves `realpath` (defeating symlink swaps),
//    and re-checks Protected Paths.
// 4. Streaming & Range (`206 Partial Content`): large videos, audio, PDFs, and high-res images stream
//    directly from disk in small chunks without buffering multi-megabyte files in RAM or over IPC.
// 5. Active-content isolation: SVGs carry a restrictive sandbox CSP and `nosniff`.

export const VIEWER_SCHEME = "vf-viewer";
export const VIEWER_HOST = "media";

const MAX_TOKENS = 256;

export interface ViewerMediaEntry {
  token: string;
  path: string;
  mime: string;
}

export interface ViewerProtocolOptions {
  isLocked: () => boolean;
  protectedPaths: () => readonly string[];
  homeDir?: string;
}

/**
 * In-memory bounded LRU registry mapping opaque session tokens to canonicalized local file paths.
 * Cleared automatically on App Lock so stale URLs cannot be replayed across lock boundaries.
 */
export class ViewerMediaRegistry {
  private readonly byToken = new Map<string, ViewerMediaEntry>();
  private readonly tokenByPath = new Map<string, string>();
  private readonly maxEntries: number;

  constructor(maxEntries = MAX_TOKENS) {
    this.maxEntries = Math.max(16, maxEntries);
  }

  /** Issues (or refreshes) an opaque `vf-viewer://media/<token>/<basename>` URL for a canonical file path. */
  register(canonicalPath: string, mime: string): string {
    const existingToken = this.tokenByPath.get(canonicalPath);
    if (existingToken) {
      const existing = this.byToken.get(existingToken);
      if (existing) {
        // Refresh LRU order and update mime if changed.
        this.byToken.delete(existingToken);
        this.byToken.set(existingToken, { token: existingToken, path: canonicalPath, mime });
        return formatViewerMediaUrl(existingToken, canonicalPath);
      }
    }
    const token = crypto.randomBytes(18).toString("base64url");
    this.byToken.set(token, { token, path: canonicalPath, mime });
    this.tokenByPath.set(canonicalPath, token);
    while (this.byToken.size > this.maxEntries) {
      const oldest = this.byToken.keys().next().value;
      if (!oldest) break;
      const removed = this.byToken.get(oldest);
      this.byToken.delete(oldest);
      if (removed && this.tokenByPath.get(removed.path) === oldest) {
        this.tokenByPath.delete(removed.path);
      }
    }
    return formatViewerMediaUrl(token, canonicalPath);
  }

  lookup(token: string): ViewerMediaEntry | null {
    const entry = this.byToken.get(token);
    if (!entry) return null;
    this.byToken.delete(token);
    this.byToken.set(token, entry);
    return entry;
  }

  clear(): void {
    this.byToken.clear();
    this.tokenByPath.clear();
  }

  get size(): number {
    return this.byToken.size;
  }
}

export function formatViewerMediaUrl(token: string, filePath: string): string {
  const base = encodeURIComponent(path.basename(filePath) || "file");
  return `${VIEWER_SCHEME}://${VIEWER_HOST}/${token}/${base}`;
}

/** Extracts the opaque token from a `vf-viewer://media/<token>/...` URL, or `null` if invalid. */
export function parseViewerMediaToken(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== `${VIEWER_SCHEME}:` || parsed.hostname !== VIEWER_HOST) return null;
  const segments = parsed.pathname.split("/").filter(Boolean);
  const token = segments[0];
  if (!token || !/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
  return token;
}

/** Parses a single HTTP `bytes=` range header against `size`, returning null if invalid/unsatisfiable. */
export function parseByteRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (size <= 0) return null;
  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= size) return null;
    end = Math.min(end, size - 1);
    if (end < start) return null;
  }
  return { start, end };
}

function baseHeaders(mime: string, size: number, filePath: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": mime,
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Access-Control-Allow-Origin": "*",
  };
  if (mime === "image/svg+xml") {
    headers["Content-Security-Policy"] = "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox";
  } else if (mime === "application/pdf") {
    const safeName = path.basename(filePath).replace(/["\r\n\\]/g, "_");
    headers["Content-Disposition"] = `inline; filename="${safeName}"`;
  }
  if (size >= 0) headers["Content-Length"] = String(size);
  return headers;
}

/**
 * Handles a `vf-viewer://media/<token>/<name>` request for Electron's `session.defaultSession.protocol.handle`.
 * Streams directly from disk with HTTP `Range` (`206`) support and enforces App Lock & Protected Paths live.
 */
export async function handleViewerProtocolRequest(
  request: Request,
  registry: ViewerMediaRegistry,
  options: ViewerProtocolOptions,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", { status: 405 });
  }
  if (options.isLocked()) {
    return new Response("VibeForge is locked.", { status: 403 });
  }
  const token = parseViewerMediaToken(request.url);
  if (!token) return new Response("Not Found", { status: 404 });
  const entry = registry.lookup(token);
  if (!entry) return new Response("Not Found", { status: 404 });

  let resolved: string;
  let stat: fs.Stats;
  try {
    resolved = await fs.promises.realpath(entry.path);
    stat = await fs.promises.stat(resolved);
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  if (!stat.isFile()) return new Response("Not Found", { status: 404 });

  const home = options.homeDir ?? os.homedir();
  if (matchProtectedPath(resolved, options.protectedPaths(), { homeDir: home }) !== null) {
    return new Response("Blocked by Protected Paths.", { status: 403 });
  }

  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    const range = parseByteRange(rangeHeader, stat.size);
    if (!range) {
      return new Response("Range Not Satisfiable", {
        status: 416,
        headers: { "Content-Range": `bytes */${stat.size}` },
      });
    }
    const chunkLen = range.end - range.start + 1;
    const headers = baseHeaders(entry.mime, chunkLen, resolved);
    headers["Content-Range"] = `bytes ${range.start}-${range.end}/${stat.size}`;
    if (request.method === "HEAD") {
      return new Response(null, { status: 206, headers });
    }
    const stream = fs.createReadStream(resolved, { start: range.start, end: range.end });
    return new Response(Readable.toWeb(stream) as ReadableStream, { status: 206, headers });
  }

  const headers = baseHeaders(entry.mime, stat.size, resolved);
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }
  const stream = fs.createReadStream(resolved);
  return new Response(Readable.toWeb(stream) as ReadableStream, { status: 200, headers });
}
