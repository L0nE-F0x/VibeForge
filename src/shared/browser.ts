// Dedicated Browser view types and pure helpers shared by main, core, and renderer.
// No Node imports here so the renderer bundles cleanly.

import { isDockUrl, isLocalDockUrl } from "./dock-url.js";

export type BrowserSearchEngine = "duckduckgo" | "google" | "startpage";

export interface BrowserTab {
  id: string;
  url: string;
  title: string;
  favicon: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  error: string | null;
  zoom: number;
  muted: boolean;
  pinned: boolean;
  devToolsOpen: boolean;
}

export interface BrowserBookmark {
  id: string;
  url: string;
  title: string;
  addedAt: string;
}

export interface BrowserHistoryEntry {
  id: string;
  url: string;
  title: string;
  visitedAt: string;
}

export interface BrowserDownloadItem {
  id: string;
  filename: string;
  url: string;
  savePath: string;
  receivedBytes: number;
  totalBytes: number;
  state: "progressing" | "completed" | "cancelled" | "interrupted";
  startedAt: string;
  error?: string;
}

export interface BrowserFindState {
  active: boolean;
  query: string;
  activeMatch: number;
  matches: number;
}

export interface BrowserState {
  tabs: BrowserTab[];
  activeTabId: string | null;
  bookmarks: BrowserBookmark[];
  history: BrowserHistoryEntry[];
  downloads: BrowserDownloadItem[];
  find: BrowserFindState;
  fullscreen: boolean;
  ephemeral: boolean;
  localhostOnly: boolean;
  strictOffline: boolean;
}

export interface BrowserPersistedData {
  tabs: Array<{ id: string; url: string; title: string; pinned?: boolean; zoom?: number }>;
  activeTabId: string | null;
  bookmarks: BrowserBookmark[];
  history: BrowserHistoryEntry[];
}

export type BrowserCommand =
  | "back"
  | "forward"
  | "reload"
  | "stop"
  | "devtools"
  | "new-tab"
  | "close-tab"
  | "zoom-in"
  | "zoom-out"
  | "zoom-reset"
  | "toggle-mute"
  | "toggle-pin"
  | "duplicate-tab"
  | "exit-fullscreen";

export const BROWSER_ZOOM_MIN = 0.5;
export const BROWSER_ZOOM_MAX = 2.5;
export const BROWSER_ZOOM_STEP = 0.1;
export const BROWSER_HISTORY_LIMIT = 500;
export const BROWSER_BOOKMARKS_LIMIT = 500;

export const SEARCH_ENGINE_URLS: Record<BrowserSearchEngine, (query: string) => string> = {
  duckduckgo: (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`,
  google: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`,
  startpage: (q) => `https://www.startpage.com/sp/search?query=${encodeURIComponent(q)}`,
};

/** Only http(s) URLs may load or be saved in the dedicated Browser view. */
export function isBrowserUrl(url: string): boolean {
  return isDockUrl(url);
}

/** Loopback-only check (shared with Browser Dock so both enforce identical policies). */
export function isLocalBrowserUrl(url: string): boolean {
  return isLocalDockUrl(url);
}

/**
 * Turns omnibox input into a navigable http(s) URL or a search URL.
 * Empty input stays "" (New Tab page). Loopback hosts default to http://;
 * hostnames with a dot or port become https://; everything else becomes a search query.
 */
export function normalizeBrowserInput(draft: string, engine: BrowserSearchEngine = "duckduckgo"): string {
  const next = draft.trim();
  if (!next) return "";
  if (isBrowserUrl(next)) return next;
  // Explicitly reject dangerous or non-web schemes (javascript:, file:, data:, etc.) rather than searching them.
  if (/^[a-z][a-z0-9+.-]*:/i.test(next) && !/^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|\[::1\]|[a-z0-9.-]+:\d+)/i.test(next)) {
    return "";
  }
  if (/^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(next)) {
    return `http://${next}`;
  }
  if (!/\s/.test(next) && (/^[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?(?:[/?#]|$)/i.test(next) || /^[a-z0-9-]+:\d+(?:[/?#]|$)/i.test(next))) {
    return `https://${next}`;
  }
  const builder = SEARCH_ENGINE_URLS[engine] ?? SEARCH_ENGINE_URLS.duckduckgo;
  return builder(next);
}

/** Clamp a zoom factor into [0.5, 2.5], rounded cleanly to 2 decimal places. */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.round(Math.min(BROWSER_ZOOM_MAX, Math.max(BROWSER_ZOOM_MIN, zoom)) * 100) / 100;
}

/** Step zoom up, down, or back to 100%. */
export function nextZoom(current: number, action: "in" | "out" | "reset"): number {
  if (action === "reset") return 1;
  return clampZoom(current + (action === "in" ? BROWSER_ZOOM_STEP : -BROWSER_ZOOM_STEP));
}

export function isBookmarked(bookmarks: readonly BrowserBookmark[], url: string): boolean {
  if (!url) return false;
  return bookmarks.some((item) => item.url === url);
}

export function toggleBookmark(
  bookmarks: readonly BrowserBookmark[],
  input: { url: string; title?: string; id: string; now: string },
): { bookmarks: BrowserBookmark[]; added: boolean } {
  if (!isBrowserUrl(input.url)) return { bookmarks: [...bookmarks], added: false };
  const existing = bookmarks.findIndex((item) => item.url === input.url);
  if (existing >= 0) {
    return { bookmarks: bookmarks.filter((_, i) => i !== existing), added: false };
  }
  const entry: BrowserBookmark = {
    id: input.id,
    url: input.url,
    title: (input.title || "").trim() || urlHost(input.url),
    addedAt: input.now,
  };
  return { bookmarks: [entry, ...bookmarks].slice(0, BROWSER_BOOKMARKS_LIMIT), added: true };
}

export function recordHistory(
  history: readonly BrowserHistoryEntry[],
  input: { url: string; title?: string; id: string; now: string; scrub?: (text: string) => string },
): BrowserHistoryEntry[] {
  if (!isBrowserUrl(input.url)) return [...history];
  const scrub = input.scrub ?? ((text: string) => text);
  const url = scrub(input.url);
  const title = scrub((input.title || "").trim() || urlHost(input.url));
  const head = history[0];
  // Update the top entry in place when the same page fires title-updated right after commit.
  if (head && head.url === url) {
    return [{ ...head, title, visitedAt: input.now }, ...history.slice(1)];
  }
  const entry: BrowserHistoryEntry = { id: input.id, url, title, visitedAt: input.now };
  return [entry, ...history].slice(0, BROWSER_HISTORY_LIMIT);
}

export function filterHistory(history: readonly BrowserHistoryEntry[], query: string, limit = 80): BrowserHistoryEntry[] {
  const q = query.trim().toLowerCase();
  const list = q ? history.filter((entry) => entry.url.toLowerCase().includes(q) || entry.title.toLowerCase().includes(q)) : history;
  return list.slice(0, limit);
}

export function urlHost(url: string): string {
  try {
    return new URL(url).hostname || url;
  } catch {
    return url;
  }
}

/** Human-readable file size for download progress rows. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return unit === 0 ? `${Math.round(value)} B` : `${value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
}

/** Strip directory segments and control characters from a suggested download filename. */
export function safeDownloadName(name: string): string {
  const cleaned = name
    .replaceAll("\\", "/")
    .split("/")
    .pop()
    ?.replace(/[\0-\x1f\x7f]/g, "")
    .trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return "download";
  return cleaned.slice(0, 180);
}
