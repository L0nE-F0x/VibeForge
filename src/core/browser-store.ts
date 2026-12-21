import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_BOOKMARKS_LIMIT,
  BROWSER_HISTORY_LIMIT,
  clampZoom,
  isBrowserUrl,
  type BrowserBookmark,
  type BrowserHistoryEntry,
  type BrowserPersistedData,
} from "../shared/browser.js";
import { writeFileAtomic } from "./fsx.js";
import { scrubSecrets } from "./secret-scrub.js";

const EMPTY_DATA: BrowserPersistedData = {
  tabs: [],
  activeTabId: null,
  bookmarks: [],
  history: [],
};

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function normalizePersisted(raw: unknown): BrowserPersistedData {
  if (!raw || typeof raw !== "object") return { ...EMPTY_DATA };
  const rec = raw as Record<string, unknown>;
  const tabs: BrowserPersistedData["tabs"] = [];
  if (Array.isArray(rec.tabs)) {
    for (const item of rec.tabs) {
      if (!item || typeof item !== "object") continue;
      const t = item as Record<string, unknown>;
      const id = asString(t.id).trim();
      const url = asString(t.url).trim();
      if (!id || (url && !isBrowserUrl(url))) continue;
      tabs.push({
        id,
        url,
        title: asString(t.title).trim(),
        ...(t.pinned === true ? { pinned: true } : {}),
        ...(typeof t.zoom === "number" ? { zoom: clampZoom(t.zoom) } : {}),
      });
    }
  }
  const bookmarks: BrowserBookmark[] = [];
  if (Array.isArray(rec.bookmarks)) {
    for (const item of rec.bookmarks) {
      if (!item || typeof item !== "object") continue;
      const b = item as Record<string, unknown>;
      const id = asString(b.id).trim();
      const url = asString(b.url).trim();
      if (!id || !isBrowserUrl(url)) continue;
      bookmarks.push({ id, url, title: asString(b.title).trim() || url, addedAt: asString(b.addedAt) });
      if (bookmarks.length >= BROWSER_BOOKMARKS_LIMIT) break;
    }
  }
  const history: BrowserHistoryEntry[] = [];
  if (Array.isArray(rec.history)) {
    for (const item of rec.history) {
      if (!item || typeof item !== "object") continue;
      const h = item as Record<string, unknown>;
      const id = asString(h.id).trim();
      const url = asString(h.url).trim();
      if (!id || !isBrowserUrl(url)) continue;
      history.push({ id, url, title: asString(h.title).trim() || url, visitedAt: asString(h.visitedAt) });
      if (history.length >= BROWSER_HISTORY_LIMIT) break;
    }
  }
  const active = asString(rec.activeTabId).trim();
  const activeTabId = active && tabs.some((t) => t.id === active) ? active : (tabs[0]?.id ?? null);
  return { tabs, activeTabId, bookmarks, history };
}

/**
 * Persists dedicated Browser view tabs, bookmarks, and history in `<dataRoot>/browser.json` (0o600).
 * In ephemeral mode (`ephemeral() === true`), tabs and history stay strictly in memory and are never
 * written to disk; bookmarks remain saved.
 */
export class BrowserStore {
  readonly file: string;

  constructor(
    dataRoot: string,
    private readonly opts: {
      ephemeral?: () => boolean;
      scrubSecrets?: () => boolean;
    } = {},
  ) {
    this.file = path.join(dataRoot, "browser.json");
  }

  load(): BrowserPersistedData {
    let raw: unknown = null;
    try {
      const text = fs.readFileSync(this.file, "utf8");
      raw = JSON.parse(text) as unknown;
    } catch {
      return { ...EMPTY_DATA };
    }
    const data = normalizePersisted(raw);
    if (this.opts.ephemeral?.()) {
      return { tabs: [], activeTabId: null, bookmarks: data.bookmarks, history: [] };
    }
    return data;
  }

  save(data: BrowserPersistedData): void {
    const ephemeral = Boolean(this.opts.ephemeral?.());
    const scrub = this.opts.scrubSecrets?.() ? scrubSecrets : (text: string) => text;
    const payload: BrowserPersistedData = {
      tabs: ephemeral
        ? []
        : data.tabs.map((t) => ({
            id: t.id,
            url: isBrowserUrl(t.url) ? scrub(t.url) : "",
            title: scrub(t.title),
            ...(t.pinned ? { pinned: true } : {}),
            ...(t.zoom && t.zoom !== 1 ? { zoom: clampZoom(t.zoom) } : {}),
          })),
      activeTabId: ephemeral ? null : data.activeTabId,
      bookmarks: data.bookmarks.slice(0, BROWSER_BOOKMARKS_LIMIT).map((b) => ({
        id: b.id,
        url: b.url,
        title: scrub(b.title),
        addedAt: b.addedAt,
      })),
      history: ephemeral
        ? []
        : data.history.slice(0, BROWSER_HISTORY_LIMIT).map((h) => ({
            id: h.id,
            url: scrub(h.url),
            title: scrub(h.title),
            visitedAt: h.visitedAt,
          })),
    };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }

  /** Clear saved tabs and history on disk while keeping bookmarks intact. */
  clearSession(bookmarks: readonly BrowserBookmark[]): void {
    this.save({ tabs: [], activeTabId: null, bookmarks: [...bookmarks], history: [] });
  }
}
