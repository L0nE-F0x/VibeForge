import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { BrowserStore } from "../../src/core/browser-store.js";

const dirs: string[] = [];
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-browser-store-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("BrowserStore", () => {
  it("persists tabs, bookmarks, and history atomically with mode 0o600 and normalizes invalid entries", () => {
    const dir = tempDir();
    const store = new BrowserStore(dir);
    expect(store.load()).toEqual({ tabs: [], activeTabId: null, bookmarks: [], history: [] });

    store.save({
      tabs: [
        { id: "t1", url: "https://example.com", title: "Example", pinned: true, zoom: 1.5 },
        { id: "t2", url: "javascript:alert(1)", title: "Bad" },
        { id: "t3", url: "", title: "" },
      ],
      activeTabId: "t1",
      bookmarks: [{ id: "b1", url: "https://example.com", title: "Example", addedAt: "2026-12-21T00:00:00Z" }],
      history: [{ id: "h1", url: "https://example.com", title: "Example", visitedAt: "2026-12-21T00:00:00Z" }],
    });

    const stat = fs.statSync(store.file);
    expect(stat.mode & 0o777).toBe(0o600);
    const loaded = store.load();
    expect(loaded.tabs).toEqual([
      { id: "t1", url: "https://example.com", title: "Example", pinned: true, zoom: 1.5 },
      { id: "t2", url: "", title: "Bad" },
      { id: "t3", url: "", title: "" },
    ]);
    expect(loaded.activeTabId).toBe("t1");
    expect(loaded.bookmarks).toHaveLength(1);
    expect(loaded.history).toHaveLength(1);

    // Corrupt JSON returns empty state gracefully.
    fs.writeFileSync(store.file, "{not-json");
    expect(store.load()).toEqual({ tabs: [], activeTabId: null, bookmarks: [], history: [] });

    // Non-object JSON and invalid records normalize safely.
    fs.writeFileSync(
      store.file,
      JSON.stringify({
        tabs: [null, { id: "", url: "https://a.com" }, { id: "ok", url: "https://a.com", title: "A" }],
        activeTabId: "missing",
        bookmarks: [null, { id: "bad", url: "file:///etc/passwd" }, { id: "b1", url: "https://a.com", title: "" }],
        history: [null, { id: "bad", url: "data:text/plain,x" }, { id: "h1", url: "https://a.com", title: "" }],
      }),
    );
    const norm = store.load();
    expect(norm.activeTabId).toBe("ok");
    expect(norm.bookmarks[0].title).toBe("https://a.com");
    expect(norm.history[0].title).toBe("https://a.com");
  });

  it("keeps tabs and history out of disk in ephemeral mode while retaining bookmarks", () => {
    const dir = tempDir();
    let ephemeral = false;
    const store = new BrowserStore(dir, { ephemeral: () => ephemeral });
    store.save({
      tabs: [{ id: "t1", url: "https://example.com", title: "Example" }],
      activeTabId: "t1",
      bookmarks: [{ id: "b1", url: "https://example.com", title: "Bookmark", addedAt: "2026-12-21T00:00:00Z" }],
      history: [{ id: "h1", url: "https://example.com", title: "History", visitedAt: "2026-12-21T00:00:00Z" }],
    });

    ephemeral = true;
    const loaded = store.load();
    expect(loaded.tabs).toEqual([]);
    expect(loaded.history).toEqual([]);
    expect(loaded.bookmarks).toHaveLength(1);

    store.save({
      tabs: [{ id: "t2", url: "https://secret.example", title: "Private" }],
      activeTabId: "t2",
      bookmarks: loaded.bookmarks,
      history: [{ id: "h2", url: "https://secret.example", title: "Private", visitedAt: "2026-12-21T00:01:00Z" }],
    });
    const raw = JSON.parse(fs.readFileSync(store.file, "utf8")) as { tabs: unknown[]; history: unknown[]; bookmarks: unknown[] };
    expect(raw.tabs).toEqual([]);
    expect(raw.history).toEqual([]);
    expect(raw.bookmarks).toHaveLength(1);

    ephemeral = false;
    store.clearSession(loaded.bookmarks);
    expect(store.load()).toEqual({ tabs: [], activeTabId: null, bookmarks: loaded.bookmarks, history: [] });
  });

  it("scrubs secrets when scrubSecrets is enabled", () => {
    const dir = tempDir();
    const token = `ghp_${"A1b2C3d4E5f6".repeat(3)}`;
    const store = new BrowserStore(dir, { scrubSecrets: () => true });
    store.save({
      tabs: [{ id: "t1", url: `https://example.com/?t=${token}`, title: `Key ${token}` }],
      activeTabId: "t1",
      bookmarks: [{ id: "b1", url: "https://example.com", title: `Key ${token}`, addedAt: "2026-12-21T00:00:00Z" }],
      history: [{ id: "h1", url: `https://example.com/?t=${token}`, title: `Key ${token}`, visitedAt: "2026-12-21T00:00:00Z" }],
    });
    const disk = fs.readFileSync(store.file, "utf8");
    expect(disk).not.toContain(token);
  });

  it("keeps back and forward, zoom, choices and icons, and drops what isn't theirs", () => {
    const store = new BrowserStore(tempDir());
    const nav = { entries: [{ url: "https://a.example/1", title: "One" }, { url: "https://a.example/2", title: "Two" }], index: 1 };
    store.save({
      tabs: [{ id: "t1", url: "https://a.example/2", title: "Two", muted: true, nav }],
      activeTabId: "t1",
      bookmarks: [],
      history: [],
      zooms: { "a.example": 1.25 },
      prefs: { search: "startpage", sleepTabs: false, keepSignedIn: true },
    });
    expect(store.load()).toMatchObject({ tabs: [{ muted: true, nav }], zooms: { "a.example": 1.25 }, prefs: { search: "startpage", sleepTabs: false } });
    store.saveIcons({ "https://a.example": "data:image/png;base64,AAAA" });
    expect(store.loadIcons()).toEqual({ "https://a.example": "data:image/png;base64,AAAA" });
    store.clearSession([], { search: "google", sleepTabs: true, keepSignedIn: true });
    expect(store.loadIcons()).toEqual({});
    expect(store.load()).toMatchObject({ tabs: [], prefs: { search: "google", sleepMinutes: 30, bookmarksBar: false } });
  });

  it("persists sleepMinutes and bookmarksBar and coalesces async writes without overwriting newer sync flushes", async () => {
    const dir = tempDir();
    const store = new BrowserStore(dir);
    void store.saveAsync({
      tabs: [{ id: "t1", url: "https://first.example/", title: "First" }],
      activeTabId: "t1",
      bookmarks: [],
      history: [],
      prefs: { search: "duckduckgo", sleepTabs: true, sleepMinutes: 15, keepSignedIn: true, bookmarksBar: true },
    });
    await store.saveAsync({
      tabs: [{ id: "t2", url: "https://second.example/", title: "Second" }],
      activeTabId: "t2",
      bookmarks: [],
      history: [],
      prefs: { search: "google", sleepTabs: true, sleepMinutes: 60, keepSignedIn: true, bookmarksBar: true },
    });
    await store.whenIdle();
    expect(store.load()).toMatchObject({
      activeTabId: "t2",
      tabs: [{ id: "t2", url: "https://second.example/" }],
      prefs: { search: "google", sleepMinutes: 60, bookmarksBar: true },
    });

    // A synchronous flush supersedes any in-flight async write.
    const inFlight = store.saveAsync({
      tabs: [{ id: "stale", url: "https://stale.example/", title: "Stale" }],
      activeTabId: "stale",
      bookmarks: [],
      history: [],
    });
    store.save({
      tabs: [{ id: "final", url: "https://final.example/", title: "Final" }],
      activeTabId: "final",
      bookmarks: [],
      history: [],
    });
    await inFlight;
    await store.whenIdle();
    expect(store.load().activeTabId).toBe("final");

    await store.saveIconsAsync({ "https://final.example": "data:image/png;base64,BBBB" });
    await store.whenIdle();
    expect(store.loadIcons()).toEqual({ "https://final.example": "data:image/png;base64,BBBB" });
  });
});
