// Dedicated Browser view types and pure helpers shared by main, core, and renderer.
// No Node imports here so the renderer bundles cleanly.

import { isDockUrl, isLocalDockUrl } from "./dock-url.js";

export type BrowserSearchEngine = "duckduckgo" | "google" | "startpage";
export type BrowserSleepMinutes = 15 | 30 | 60 | 120;
export const BROWSER_SLEEP_OPTIONS: readonly BrowserSleepMinutes[] = [15, 30, 60, 120];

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
  /** Sound is coming out of it right now. */
  audible: boolean;
  /** A video or song on it is playing, muted or not. */
  playing: boolean;
  /** Put to sleep to give its memory back; opening it brings the page back where it was. */
  asleep: boolean;
  /** One thing the page wants an answer to, shown above it. The page stays as it is meanwhile. */
  notice: BrowserNotice | null;
}

export type BrowserNotice =
  /** It opened another page without a click. */
  | { kind: "popup"; url: string }
  /** A link that belongs to another app (mailto:, zoommtg:…). */
  | { kind: "external"; url: string }
  /** It says leaving would lose something that isn't saved. */
  | { kind: "unsaved"; url: string }
  /** The server asks for a name and password (HTTP sign-in). */
  | { kind: "sign-in"; url: string; realm: string; again: boolean };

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
  paused?: boolean;
}

export interface BrowserFindState {
  active: boolean;
  query: string;
  activeMatch: number;
  matches: number;
}

export interface BrowserClosedTab {
  /** Position from the most recently closed tab (0 = closed last). */
  index: number;
  url: string;
  title: string;
  closedAt: string;
}

/** Audible browser tab summary pushed on the lightweight `browser-sound` channel. */
export interface BrowserSoundState {
  id: string;
  title: string;
  muted: boolean;
  playing: boolean;
}

/** On-demand Browser tab & approximate Chromium renderer memory summary. */
export interface BrowserMemorySummary {
  awakeTabs: number;
  sleepingTabs: number;
  approxMb: number | null;
}

export interface BrowserState {
  tabs: BrowserTab[];
  activeTabId: string | null;
  bookmarks: BrowserBookmark[];
  /** The latest pages only; `browser.history.list` searches them all. */
  history: BrowserHistoryEntry[];
  /** The sites visited most, best first. */
  topSites: BrowserSite[];
  downloads: BrowserDownloadItem[];
  find: BrowserFindState;
  prefs: BrowserPrefs;
  /** How many closed tabs can be opened again. */
  closedTabs: number;
  /** Recently closed tabs, most recent first, for one-click reopen. */
  recentClosed: BrowserClosedTab[];
  /** Goes up when a site's icon changes; `browser.icons` has them. */
  iconsRev: number;
  fullscreen: boolean;
  ephemeral: boolean;
  localhostOnly: boolean;
  strictOffline: boolean;
}

export interface BrowserSite {
  url: string;
  title: string;
}

/** What the person chose for the Browser, saved with its tabs. */
export interface BrowserPrefs {
  search: BrowserSearchEngine;
  /** Give back the memory of tabs left alone for a long time. */
  sleepTabs: boolean;
  /** Minutes of inactivity before an eligible background tab sleeps (15, 30, 60 or 120). */
  sleepMinutes?: BrowserSleepMinutes;
  /** Keep sign-ins that a site would end with the browser, as tabs are kept too. */
  keepSignedIn: boolean;
  /** Show the horizontal bookmarks bar below the address bar. */
  bookmarksBar?: boolean;
}

export const DEFAULT_BROWSER_PREFS: BrowserPrefs = {
  search: "duckduckgo",
  sleepTabs: true,
  sleepMinutes: 30,
  keepSignedIn: true,
  bookmarksBar: false,
};

/** A tab's back and forward list. Addresses and titles only: what was typed on a page is never written down. */
export interface BrowserNav {
  entries: BrowserSite[];
  index: number;
}

export interface BrowserPersistedData {
  tabs: Array<{ id: string; url: string; title: string; pinned?: boolean; zoom?: number; muted?: boolean; nav?: BrowserNav }>;
  activeTabId: string | null;
  bookmarks: BrowserBookmark[];
  history: BrowserHistoryEntry[];
  /** Zoom by site (host), for the sites that aren't at 100%. */
  zooms?: Record<string, number>;
  prefs?: BrowserPrefs;
}

export interface BrowserSuggestion {
  kind: "go" | "search" | "tab" | "bookmark" | "history";
  url: string;
  title: string;
  tabId?: string;
}

export interface BrowserSuggestions {
  items: BrowserSuggestion[];
  /** The address the typed letters begin, to finish them in the bar ("you" → "youtube.com"). */
  complete: string | null;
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
  | "exit-fullscreen"
  | "hard-reload"
  | "reopen-tab"
  | "close-others"
  | "close-right"
  | "sleep-tab"
  | "sleep-idle-tabs"
  | "toggle-bookmarks-bar"
  | "move-left"
  | "move-right"
  | "play-pause"
  | "picture-in-picture"
  | "print"
  | "notice-allow"
  | "notice-dismiss";

export const BROWSER_ZOOM_MIN = 0.5;
export const BROWSER_ZOOM_MAX = 2.5;
export const BROWSER_ZOOM_STEP = 0.1;
export const BROWSER_HISTORY_LIMIT = 3000;
/** How many of the latest pages go out with every state; the rest is asked for. */
export const BROWSER_RECENT = 12;
export const BROWSER_NAV_LIMIT = 20;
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

const NOT_WEB = /^(?:javascript|vbscript|data|file|blob|filesystem|about|chrome|chrome-extension|devtools|view-source|mailto|tel|sms|ftp):\S/i;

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
  // Words with a colon in them ("site:github.com xterm", "error: not found") are a search like any other.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(next) || NOT_WEB.test(next)) return "";
  if (/^(localhost|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(next)) {
    return `http://${next}`;
  }
  // A machine on the home network, by its number.
  if (/^(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?(?:[/?#]|$)/.test(next)) return `http://${next}`;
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

/** Rename a bookmark in place; an empty title falls back to the bookmark's host. */
export function updateBookmark(
  bookmarks: readonly BrowserBookmark[],
  id: string,
  patch: { title?: string },
): BrowserBookmark[] {
  const idx = bookmarks.findIndex((item) => item.id === id);
  if (idx < 0 || typeof patch.title !== "string") return [...bookmarks];
  const current = bookmarks[idx];
  const title = patch.title.trim() || urlHost(current.url);
  if (title === current.title) return [...bookmarks];
  return bookmarks.map((item, at) => (at === idx ? { ...item, title } : item));
}

/** Move a bookmark to a new index in the list. */
export function moveBookmark(bookmarks: readonly BrowserBookmark[], id: string, toIndex: number): BrowserBookmark[] {
  const from = bookmarks.findIndex((item) => item.id === id);
  if (from < 0 || !Number.isInteger(toIndex)) return [...bookmarks];
  const next = [...bookmarks];
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(toIndex, next.length)), 0, item);
  return next;
}

/** Case-insensitive multi-word filter for bookmarks by title or URL. */
export function filterBookmarks(bookmarks: readonly BrowserBookmark[], query: string): BrowserBookmark[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...bookmarks];
  return bookmarks.filter((item) => {
    const text = `${shortUrl(item.url)} ${item.title}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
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

/**
 * A page's new title on its own latest entry. Titles change all the time in tabs that sit in the
 * background ("(1) Inbox"), which is no new visit.
 */
export function retitleHistory(history: readonly BrowserHistoryEntry[], url: string, title: string): BrowserHistoryEntry[] {
  const at = history.findIndex((entry) => entry.url === url);
  if (at < 0 || !title || history[at].title === title) return history as BrowserHistoryEntry[];
  return history.map((entry, i) => (i === at ? { ...entry, title } : entry));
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

/** The site a page belongs to (`https://example.com`), or "" for none. */
export function siteOf(url: string): string {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? "" : origin;
  } catch {
    return "";
  }
}

/** An address as people say it: no scheme, no `www.`, no slash at the end. */
export function shortUrl(url: string): string {
  return url.replace(/^https?:\/\//i, "").replace(/^www\./i, "").replace(/\/$/, "");
}

const DAY = 86_400_000;

/** Each page once, with how often and how lately it was opened as one score. */
function scored(history: readonly BrowserHistoryEntry[], now: number): Array<BrowserHistoryEntry & { score: number }> {
  const pages = new Map<string, BrowserHistoryEntry & { score: number }>();
  for (const entry of history) {
    const age = Math.max(0, now - (Date.parse(entry.visitedAt) || 0)) / DAY;
    const weight = age < 1 ? 10 : age < 7 ? 6 : age < 31 ? 3 : 1;
    const seen = pages.get(entry.url);
    if (seen) seen.score += weight;
    else pages.set(entry.url, { ...entry, score: weight });
  }
  return [...pages.values()];
}

/** The sites opened most, one address each: the page of the site opened most often. */
export function topSites(history: readonly BrowserHistoryEntry[], limit = 8, now = Date.now()): BrowserSite[] {
  const sites = new Map<string, { page: BrowserHistoryEntry; best: number; score: number }>();
  for (const page of scored(history, now)) {
    const site = siteOf(page.url);
    const seen = sites.get(site);
    if (!seen) sites.set(site, { page, best: page.score, score: page.score });
    else {
      seen.score += page.score;
      if (page.score > seen.best) Object.assign(seen, { page, best: page.score });
    }
  }
  return [...sites.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ page }) => ({ url: page.url, title: page.title }));
}

/** What the address bar offers for `typed`: what Enter does first, then open tabs, bookmarks and pages visited before. */
export function suggest(
  typed: string,
  from: { tabs: readonly { id: string; url: string; title: string }[]; activeTabId: string | null; bookmarks: readonly BrowserBookmark[]; history: readonly BrowserHistoryEntry[]; engine: BrowserSearchEngine },
  limit = 8,
  now = Date.now(),
): BrowserSuggestions {
  const query = typed.trim();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (url: string, title: string) => {
    const text = `${shortUrl(url)} ${title}`.toLowerCase();
    return words.every((word) => text.includes(word));
  };
  const starts = (url: string) => words.length === 1 && shortUrl(url).toLowerCase().startsWith(words[0]);
  const items: BrowserSuggestion[] = [];
  const seen = new Set<string>();
  const add = (item: BrowserSuggestion) => {
    if (seen.has(item.url) || items.length >= limit) return;
    seen.add(item.url);
    items.push(item);
  };
  const target = query ? normalizeBrowserInput(query, from.engine) : "";
  if (target) {
    const search = target === SEARCH_ENGINE_URLS[from.engine](query);
    items.push({ kind: search ? "search" : "go", url: target, title: query });
    if (!search) seen.add(target);
  }
  const visited = scored(from.history, now)
    .filter((entry) => matches(entry.url, entry.title))
    .map((entry) => ({ ...entry, score: entry.score * (starts(entry.url) ? 4 : 1) }))
    .sort((a, b) => b.score - a.score);
  if (words.length) {
    for (const tab of from.tabs) if (tab.url && tab.id !== from.activeTabId && matches(tab.url, tab.title)) add({ kind: "tab", url: tab.url, title: tab.title, tabId: tab.id });
  }
  const saved = from.bookmarks.filter((item) => matches(item.url, item.title));
  for (const item of saved.slice(0, 3)) add({ kind: "bookmark", url: item.url, title: item.title });
  for (const item of visited) add({ kind: "history", url: item.url, title: item.title });
  // Finish what was typed only with a site already known, and only as far as its host.
  const known = words.length === 1 && query.length > 1 ? [...saved, ...visited].find((item) => starts(item.url)) : undefined;
  const host = known ? shortUrl(known.url).split(/[/?#]/)[0].toLowerCase() : "";
  return { items, complete: host.startsWith(query.toLowerCase()) && host !== query.toLowerCase() ? host : null };
}

interface IndexedHistoryEntry {
  entry: BrowserHistoryEntry;
  visitedMs: number;
  site: string;
  lowerShort: string;
  host: string;
  lowerUrl: string;
  lowerTitle: string;
  lowerText: string;
}

function indexEntry(entry: BrowserHistoryEntry): IndexedHistoryEntry {
  const lowerShort = shortUrl(entry.url).toLowerCase();
  const lowerTitle = entry.title.toLowerCase();
  return {
    entry,
    visitedMs: Date.parse(entry.visitedAt) || 0,
    site: siteOf(entry.url),
    lowerShort,
    host: lowerShort.split(/[/?#]/)[0] ?? "",
    lowerUrl: entry.url.toLowerCase(),
    lowerTitle,
    lowerText: `${lowerShort} ${lowerTitle}`,
  };
}

/**
 * Pre-parsed, incrementally updated index over Browser history so omnibox suggestions, history
 * filtering, and top-sites calculation avoid repeating `Date.parse`, `new URL`, and regex scans
 * across up to 3,000 entries on every keystroke or navigation.
 */
export class BrowserHistoryIndex {
  private source: readonly BrowserHistoryEntry[] | null = null;
  private rows: IndexedHistoryEntry[] = [];

  sync(history: readonly BrowserHistoryEntry[]): void {
    if (this.source === history) return;
    const prev = this.source;
    if (prev && history.length === prev.length && history.length > 0 && history[0] !== prev[0] && history[1] === prev[1]) {
      this.rows[0] = indexEntry(history[0]);
      this.source = history;
      return;
    }
    if (prev && history.length === prev.length + 1 && history.length > 1 && history[1] === prev[0]) {
      this.rows.unshift(indexEntry(history[0]));
      this.source = history;
      return;
    }
    if (prev && history.length === prev.length && history.length === BROWSER_HISTORY_LIMIT && history[1] === prev[0]) {
      this.rows.unshift(indexEntry(history[0]));
      this.rows.pop();
      this.source = history;
      return;
    }
    if (prev && history.length === prev.length) {
      let changed = -1;
      for (let i = 0; i < history.length; i += 1) {
        if (history[i] === prev[i]) continue;
        if (changed >= 0) {
          changed = -2;
          break;
        }
        changed = i;
      }
      if (changed >= 0) {
        this.rows[changed] = indexEntry(history[changed]);
        this.source = history;
        return;
      }
    }
    this.rows = history.map(indexEntry);
    this.source = history;
  }

  private scored(now: number): Array<IndexedHistoryEntry & { score: number }> {
    const pages = new Map<string, IndexedHistoryEntry & { score: number }>();
    for (const row of this.rows) {
      const age = Math.max(0, now - row.visitedMs) / DAY;
      const weight = age < 1 ? 10 : age < 7 ? 6 : age < 31 ? 3 : 1;
      const seen = pages.get(row.entry.url);
      if (seen) seen.score += weight;
      else pages.set(row.entry.url, { ...row, score: weight });
    }
    return [...pages.values()];
  }

  topSites(history: readonly BrowserHistoryEntry[], limit = 8, now = Date.now()): BrowserSite[] {
    this.sync(history);
    const sites = new Map<string, { page: BrowserHistoryEntry; best: number; score: number }>();
    for (const row of this.scored(now)) {
      const seen = sites.get(row.site);
      if (!seen) sites.set(row.site, { page: row.entry, best: row.score, score: row.score });
      else {
        seen.score += row.score;
        if (row.score > seen.best) Object.assign(seen, { page: row.entry, best: row.score });
      }
    }
    return [...sites.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(({ page }) => ({ url: page.url, title: page.title }));
  }

  filter(history: readonly BrowserHistoryEntry[], query: string, limit = 80): BrowserHistoryEntry[] {
    this.sync(history);
    const q = query.trim().toLowerCase();
    if (!q) return history.slice(0, limit);
    const out: BrowserHistoryEntry[] = [];
    for (const row of this.rows) {
      if (row.lowerUrl.includes(q) || row.lowerTitle.includes(q)) {
        out.push(row.entry);
        if (out.length >= limit) break;
      }
    }
    return out;
  }

  suggest(
    typed: string,
    from: {
      tabs: readonly { id: string; url: string; title: string }[];
      activeTabId: string | null;
      bookmarks: readonly BrowserBookmark[];
      history: readonly BrowserHistoryEntry[];
      engine: BrowserSearchEngine;
    },
    limit = 8,
    now = Date.now(),
  ): BrowserSuggestions {
    this.sync(from.history);
    const query = typed.trim();
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    const matchesText = (text: string) => words.every((word) => text.includes(word));
    const matchesRaw = (url: string, title: string) => matchesText(`${shortUrl(url)} ${title}`.toLowerCase());
    const singleWord = words.length === 1 ? words[0] : "";
    const items: BrowserSuggestion[] = [];
    const seen = new Set<string>();
    const add = (item: BrowserSuggestion) => {
      if (seen.has(item.url) || items.length >= limit) return;
      seen.add(item.url);
      items.push(item);
    };
    const target = query ? normalizeBrowserInput(query, from.engine) : "";
    if (target) {
      const search = target === SEARCH_ENGINE_URLS[from.engine](query);
      items.push({ kind: search ? "search" : "go", url: target, title: query });
      if (!search) seen.add(target);
    }
    const visited = this.scored(now)
      .filter((row) => matchesText(row.lowerText))
      .map((row) => ({ ...row, score: row.score * (singleWord && row.lowerShort.startsWith(singleWord) ? 4 : 1) }))
      .sort((a, b) => b.score - a.score);
    if (words.length) {
      for (const tab of from.tabs) {
        if (tab.url && tab.id !== from.activeTabId && matchesRaw(tab.url, tab.title)) {
          add({ kind: "tab", url: tab.url, title: tab.title, tabId: tab.id });
        }
      }
    }
    const saved = from.bookmarks.filter((item) => matchesRaw(item.url, item.title));
    for (const item of saved.slice(0, 3)) add({ kind: "bookmark", url: item.url, title: item.title });
    for (const row of visited) add({ kind: "history", url: row.entry.url, title: row.entry.title });
    let host = "";
    if (singleWord && query.length > 1) {
      const savedHit = saved.find((item) => shortUrl(item.url).toLowerCase().startsWith(singleWord));
      if (savedHit) host = shortUrl(savedHit.url).split(/[/?#]/)[0].toLowerCase();
      else host = visited.find((row) => row.lowerShort.startsWith(singleWord))?.host ?? "";
    }
    return { items, complete: host.startsWith(query.toLowerCase()) && host !== query.toLowerCase() ? host : null };
  }
}

/**
 * The user agent without VibeForge's and Electron's own names, as Chromium itself says it. Sites
 * that sign you in refuse a browser they don't know, and the names would single you out anywhere.
 */
export function plainUserAgent(agent: string): string {
  return agent.replace(/\(KHTML, like Gecko\) .*?Chrome\/(\d+)[\d.]*/, "(KHTML, like Gecko) Chrome/$1.0.0.0").replace(/ Electron\/[\w.-]+/, "");
}

/** Whether a link that isn't a web page may be handed to another app, once the person says so. */
export function isAppLink(url: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(url) && !/^(?:https?|javascript|vbscript|data|file|blob|filesystem|about|chrome[\w-]*|devtools|view-source|ftp|ws|wss):/i.test(url);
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
