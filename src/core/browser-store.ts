import fs from "node:fs";
import path from "node:path";
import {
  BROWSER_BOOKMARKS_LIMIT,
  BROWSER_HISTORY_LIMIT,
  BROWSER_NAV_LIMIT,
  BROWSER_SLEEP_OPTIONS,
  clampZoom,
  DEFAULT_BROWSER_PREFS,
  isBrowserUrl,
  type BrowserBookmark,
  type BrowserHistoryEntry,
  type BrowserNav,
  type BrowserPersistedData,
  type BrowserPrefs,
  type BrowserSleepMinutes,
} from "../shared/browser.js";
import { writeFileAtomic, writeTarget } from "./fsx.js";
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

/** Preferences as saved, each unknown one at its default. */
export function browserPrefs(raw: unknown): BrowserPrefs {
  const rec = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const sleepMinutes = BROWSER_SLEEP_OPTIONS.includes(rec.sleepMinutes as BrowserSleepMinutes)
    ? (rec.sleepMinutes as BrowserSleepMinutes)
    : DEFAULT_BROWSER_PREFS.sleepMinutes;
  return {
    search: rec.search === "google" || rec.search === "startpage" || rec.search === "duckduckgo" ? rec.search : DEFAULT_BROWSER_PREFS.search,
    sleepTabs: typeof rec.sleepTabs === "boolean" ? rec.sleepTabs : DEFAULT_BROWSER_PREFS.sleepTabs,
    sleepMinutes,
    keepSignedIn: typeof rec.keepSignedIn === "boolean" ? rec.keepSignedIn : DEFAULT_BROWSER_PREFS.keepSignedIn,
    bookmarksBar: typeof rec.bookmarksBar === "boolean" ? rec.bookmarksBar : DEFAULT_BROWSER_PREFS.bookmarksBar,
  };
}

function readNav(raw: unknown): BrowserNav | null {
  if (!raw || typeof raw !== "object") return null;
  const { entries, index } = raw as { entries?: unknown; index?: unknown };
  if (!Array.isArray(entries) || typeof index !== "number") return null;
  const list = entries.map((item: unknown) => ({ url: asString((item as { url?: unknown } | null)?.url), title: asString((item as { title?: unknown } | null)?.title) }));
  if (list.length < 2 || list.length > BROWSER_NAV_LIMIT || !list.every((item) => isBrowserUrl(item.url)) || !list[index]) return null;
  return { entries: list, index };
}

function readZooms(raw: unknown): Record<string, number> {
  const zooms: Record<string, number> = {};
  if (raw && typeof raw === "object") {
    for (const [host, zoom] of Object.entries(raw)) if (typeof zoom === "number" && clampZoom(zoom) !== 1) zooms[host] = clampZoom(zoom);
  }
  return zooms;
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
      const nav = readNav(t.nav);
      tabs.push({
        id,
        url,
        title: asString(t.title).trim(),
        ...(t.pinned === true ? { pinned: true } : {}),
        ...(typeof t.zoom === "number" ? { zoom: clampZoom(t.zoom) } : {}),
        ...(t.muted === true ? { muted: true } : {}),
        ...(nav ? { nav } : {}),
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
  const zooms = readZooms(rec.zooms);
  return { tabs, activeTabId, bookmarks, history, ...(Object.keys(zooms).length ? { zooms } : {}), ...(rec.prefs ? { prefs: browserPrefs(rec.prefs) } : {}) };
}

/**
 * Persists dedicated Browser view tabs, bookmarks, and history in `<dataRoot>/browser.json` (0o600).
 * In ephemeral mode (`ephemeral() === true`), tabs and history stay strictly in memory and are never
 * written to disk; bookmarks remain saved.
 */
export class BrowserStore {
  readonly file: string;
  readonly iconsFile: string;
  private readonly scrubbedHistory = new WeakMap<BrowserHistoryEntry, { url: string; title: string; visitedAt: string; out: BrowserHistoryEntry }>();
  private readonly scrubbedBookmarks = new WeakMap<BrowserBookmark, { url: string; title: string; addedAt: string; out: BrowserBookmark }>();
  private saveGen = 0;
  private pendingData: { gen: number; text: string } | null = null;
  private savingData: Promise<void> | null = null;
  private iconsGen = 0;
  private pendingIcons: { gen: number; text: string } | null = null;
  private savingIcons: Promise<void> | null = null;

  constructor(
    dataRoot: string,
    private readonly opts: {
      ephemeral?: () => boolean;
      scrubSecrets?: () => boolean;
    } = {},
  ) {
    this.file = path.join(dataRoot, "browser.json");
    this.iconsFile = path.join(dataRoot, "browser-icons.json");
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
      return { tabs: [], activeTabId: null, bookmarks: data.bookmarks, history: [], ...(data.prefs ? { prefs: data.prefs } : {}) };
    }
    return data;
  }

  private scrubBookmark(b: BrowserBookmark): BrowserBookmark {
    const cached = this.scrubbedBookmarks.get(b);
    if (cached && cached.url === b.url && cached.title === b.title && cached.addedAt === b.addedAt) return cached.out;
    const out: BrowserBookmark = { id: b.id, url: b.url, title: scrubSecrets(b.title), addedAt: b.addedAt };
    this.scrubbedBookmarks.set(b, { url: b.url, title: b.title, addedAt: b.addedAt, out });
    return out;
  }

  private scrubHistoryEntry(h: BrowserHistoryEntry): BrowserHistoryEntry {
    const cached = this.scrubbedHistory.get(h);
    if (cached && cached.url === h.url && cached.title === h.title && cached.visitedAt === h.visitedAt) return cached.out;
    const out: BrowserHistoryEntry = { id: h.id, url: scrubSecrets(h.url), title: scrubSecrets(h.title), visitedAt: h.visitedAt };
    this.scrubbedHistory.set(h, { url: h.url, title: h.title, visitedAt: h.visitedAt, out });
    return out;
  }

  private serialize(data: BrowserPersistedData): string {
    const ephemeral = Boolean(this.opts.ephemeral?.());
    const scrubbing = Boolean(this.opts.scrubSecrets?.());
    const scrub = scrubbing ? scrubSecrets : (text: string) => text;
    const payload: BrowserPersistedData = {
      tabs: ephemeral
        ? []
        : data.tabs.map((t) => ({
            id: t.id,
            url: isBrowserUrl(t.url) ? scrub(t.url) : "",
            title: scrub(t.title),
            ...(t.pinned ? { pinned: true } : {}),
            ...(t.zoom && t.zoom !== 1 ? { zoom: clampZoom(t.zoom) } : {}),
            ...(t.muted ? { muted: true } : {}),
            ...(t.nav ? { nav: { index: t.nav.index, entries: t.nav.entries.map((entry) => ({ url: scrub(entry.url), title: scrub(entry.title) })) } } : {}),
          })),
      activeTabId: ephemeral ? null : data.activeTabId,
      bookmarks: data.bookmarks
        .slice(0, BROWSER_BOOKMARKS_LIMIT)
        .map((b) => (scrubbing ? this.scrubBookmark(b) : { id: b.id, url: b.url, title: b.title, addedAt: b.addedAt })),
      history: ephemeral
        ? []
        : data.history
            .slice(0, BROWSER_HISTORY_LIMIT)
            .map((h) => (scrubbing ? this.scrubHistoryEntry(h) : { id: h.id, url: h.url, title: h.title, visitedAt: h.visitedAt })),
      // Which sites were visited, so not in ephemeral mode.
      ...(!ephemeral && data.zooms && Object.keys(data.zooms).length ? { zooms: data.zooms } : {}),
      ...(data.prefs ? { prefs: data.prefs } : {}),
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  private async writeAtomicAsync(targetFile: string, text: string, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return;
    const file = writeTarget(targetFile);
    const folder = path.dirname(file);
    await fs.promises.mkdir(folder, { recursive: true });
    if (!isCurrent()) return;
    const temp = path.join(folder, `.${path.basename(file)}.${process.pid}.async.tmp`);
    try {
      const handle = await fs.promises.open(temp, "w", 0o600);
      try {
        await handle.writeFile(text, "utf8");
        await handle.chmod(0o600);
        await handle.datasync();
      } finally {
        await handle.close();
      }
      if (!isCurrent()) {
        await fs.promises.rm(temp, { force: true }).catch(() => undefined);
        return;
      }
      await fs.promises.rename(temp, file);
    } catch (error) {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  save(data: BrowserPersistedData): void {
    this.saveGen += 1;
    this.pendingData = null;
    const text = this.serialize(data);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    writeFileAtomic(this.file, text, { mode: 0o600 });
  }

  /**
   * Non-blocking atomic write for routine browsing saves so disk fsync never stalls Electron's
   * main thread. Coalesces rapid updates and yields to any newer synchronous `save()` flush.
   */
  saveAsync(data: BrowserPersistedData): Promise<void> {
    const gen = ++this.saveGen;
    this.pendingData = { gen, text: this.serialize(data) };
    if (!this.savingData) {
      this.savingData = (async () => {
        while (this.pendingData) {
          const next = this.pendingData;
          this.pendingData = null;
          try {
            await this.writeAtomicAsync(this.file, next.text, () => this.saveGen === next.gen);
          } catch {
            /* disk errors must never break browsing */
          }
        }
      })().finally(() => {
        this.savingData = null;
      });
    }
    return this.savingData;
  }

  /** Clear saved tabs, history and icons on disk while keeping bookmarks and preferences intact. */
  clearSession(bookmarks: readonly BrowserBookmark[], prefs?: BrowserPrefs): void {
    this.iconsGen += 1;
    this.pendingIcons = null;
    this.save({ tabs: [], activeTabId: null, bookmarks: [...bookmarks], history: [], ...(prefs ? { prefs } : {}) });
    fs.rmSync(this.iconsFile, { force: true });
  }

  /** Site icons by origin, so a tab that hasn't loaded yet shows its own instead of a globe. */
  loadIcons(): Record<string, string> {
    if (this.opts.ephemeral?.()) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.iconsFile, "utf8")) as unknown;
      return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].startsWith("data:image/")));
    } catch {
      return {};
    }
  }

  saveIcons(icons: Record<string, string>): void {
    if (this.opts.ephemeral?.()) return;
    this.iconsGen += 1;
    this.pendingIcons = null;
    fs.mkdirSync(path.dirname(this.iconsFile), { recursive: true });
    writeFileAtomic(this.iconsFile, `${JSON.stringify(icons)}\n`, { mode: 0o600 });
  }

  saveIconsAsync(icons: Record<string, string>): Promise<void> {
    if (this.opts.ephemeral?.()) return Promise.resolve();
    const gen = ++this.iconsGen;
    this.pendingIcons = { gen, text: `${JSON.stringify(icons)}\n` };
    if (!this.savingIcons) {
      this.savingIcons = (async () => {
        while (this.pendingIcons) {
          const next = this.pendingIcons;
          this.pendingIcons = null;
          try {
            await this.writeAtomicAsync(this.iconsFile, next.text, () => this.iconsGen === next.gen);
          } catch {
            /* disk errors must never break browsing */
          }
        }
      })().finally(() => {
        this.savingIcons = null;
      });
    }
    return this.savingIcons;
  }

  /** Resolves once any in-flight background writes finish (used by tests). */
  async whenIdle(): Promise<void> {
    await Promise.all([this.savingData, this.savingIcons]);
  }
}
