import { describe, expect, it } from "vitest";
import {
  BROWSER_ZOOM_MAX,
  BROWSER_ZOOM_MIN,
  clampZoom,
  filterHistory,
  formatBytes,
  isBookmarked,
  isBrowserUrl,
  isLocalBrowserUrl,
  nextZoom,
  normalizeBrowserInput,
  recordHistory,
  safeDownloadName,
  toggleBookmark,
  urlHost,
} from "../../src/shared/browser.js";

describe("shared browser helpers", () => {
  it("normalizes omnibox URLs, loopback hosts, search queries, and rejects dangerous schemes", () => {
    expect(normalizeBrowserInput("")).toBe("");
    expect(normalizeBrowserInput("   ")).toBe("");
    expect(normalizeBrowserInput("https://example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeBrowserInput("http://127.0.0.1:5173/app")).toBe("http://127.0.0.1:5173/app");
    expect(normalizeBrowserInput("localhost:3000/test")).toBe("http://localhost:3000/test");
    expect(normalizeBrowserInput("127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(normalizeBrowserInput("example.com/docs")).toBe("https://example.com/docs");
    expect(normalizeBrowserInput("myhost:4000")).toBe("https://myhost:4000");
    expect(normalizeBrowserInput("react useEffect cleanup")).toBe("https://duckduckgo.com/?q=react%20useEffect%20cleanup");
    expect(normalizeBrowserInput("vitest coverage", "google")).toBe("https://www.google.com/search?q=vitest%20coverage");
    expect(normalizeBrowserInput("omarchy wayland", "startpage")).toBe("https://www.startpage.com/sp/search?query=omarchy%20wayland");
    expect(normalizeBrowserInput("javascript:alert(1)")).toBe("");
    expect(normalizeBrowserInput("file:///etc/passwd")).toBe("");
    expect(normalizeBrowserInput("data:text/html,hi")).toBe("");
  });

  it("validates http(s) and loopback URLs identically to Browser Dock", () => {
    expect(isBrowserUrl("https://example.com")).toBe(true);
    expect(isBrowserUrl("ftp://example.com")).toBe(false);
    expect(isLocalBrowserUrl("http://localhost:5173")).toBe(true);
    expect(isLocalBrowserUrl("http://127.0.0.1:8000")).toBe(true);
    expect(isLocalBrowserUrl("https://example.com")).toBe(false);
  });

  it("clamps and steps zoom levels cleanly", () => {
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(0.1)).toBe(BROWSER_ZOOM_MIN);
    expect(clampZoom(5)).toBe(BROWSER_ZOOM_MAX);
    expect(clampZoom(1.234)).toBe(1.23);
    expect(nextZoom(1, "in")).toBe(1.1);
    expect(nextZoom(1.1, "out")).toBe(1);
    expect(nextZoom(1.6, "reset")).toBe(1);
  });

  it("toggles bookmarks and skips non-http URLs", () => {
    const noop = toggleBookmark([], { url: "javascript:void(0)", id: "b0", now: "2026-12-21T00:00:00Z" });
    expect(noop).toEqual({ bookmarks: [], added: false });

    const added = toggleBookmark([], { url: "https://example.com", title: "", id: "b1", now: "2026-12-21T00:00:00Z" });
    expect(added.added).toBe(true);
    expect(added.bookmarks[0].title).toBe("example.com");
    expect(isBookmarked(added.bookmarks, "https://example.com")).toBe(true);
    expect(isBookmarked(added.bookmarks, "")).toBe(false);

    const removed = toggleBookmark(added.bookmarks, { url: "https://example.com", id: "b2", now: "2026-12-21T00:01:00Z" });
    expect(removed.added).toBe(false);
    expect(removed.bookmarks).toEqual([]);
  });

  it("records, scrubs, deduplicates top entry, and filters history", () => {
    expect(recordHistory([], { url: "about:blank", id: "h0", now: "t0" })).toEqual([]);
    const first = recordHistory([], {
      url: "https://example.com/a",
      title: "",
      id: "h1",
      now: "2026-12-21T00:00:00Z",
    });
    expect(first[0].title).toBe("example.com");

    const updated = recordHistory(first, {
      url: "https://example.com/a",
      title: "Page A",
      id: "h2",
      now: "2026-12-21T00:01:00Z",
    });
    expect(updated).toHaveLength(1);
    expect(updated[0]).toMatchObject({ id: "h1", title: "Page A" });

    const scrubbed = recordHistory(updated, {
      url: "https://api.example.com?token=secret",
      title: "My secret",
      id: "h3",
      now: "2026-12-21T00:02:00Z",
      scrub: (text) => text.replace(/secret/g, "[REDACTED]"),
    });
    expect(scrubbed[0].url).toContain("[REDACTED]");
    expect(scrubbed[0].title).toBe("My [REDACTED]");

    expect(filterHistory(scrubbed, "")).toHaveLength(2);
    expect(filterHistory(scrubbed, "page a")).toHaveLength(1);
    expect(filterHistory(scrubbed, "api.example")).toHaveLength(1);
  });

  it("formats hosts, byte sizes, and safe download filenames", () => {
    expect(urlHost("https://docs.example.com:8443/guide")).toBe("docs.example.com");
    expect(urlHost("not a url")).toBe("not a url");
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-5)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(150 * 1024 * 1024)).toBe("150 MB");
    expect(safeDownloadName("../../etc/passwd")).toBe("passwd");
    expect(safeDownloadName("C:\\temp\\report\x00.pdf")).toBe("report.pdf");
    expect(safeDownloadName("..")).toBe("download");
    expect(safeDownloadName("   ")).toBe("download");
  });
});
