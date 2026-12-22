import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  EyeOff,
  FolderOpen,
  Globe,
  History,
  Lock,
  Minus,
  MoreHorizontal,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Shield,
  ShieldAlert,
  Square,
  Star,
  Trash2,
  Volume2,
  VolumeX,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowserState, BrowserTab } from "../../shared/api.js";
import { formatBytes, isBookmarked, isBrowserUrl, isLocalBrowserUrl, urlHost } from "../../shared/browser.js";
import { call, errorText, on, useSettings } from "../api.js";
import { Button, Input, Menu, Popover, cx } from "../components/ui.js";
import { tipProps } from "../components/Tooltip.js";
import { boxOf, clipBox } from "../floating.js";
import { useT } from "../i18n/index.js";
import { usePrivacy } from "../privacy.js";
import { railViews } from "../rail.js";
import { shortcutKeys } from "../shortcuts.js";
import { dockCovered, setDockArea, useDockCovered, useNav, useOverlay, useToast, useWindowOverlayCovered, windowOverlayCovered } from "../state.js";

type DrawerTab = "bookmarks" | "history" | "downloads";

const EMPTY_STATE: BrowserState = {
  tabs: [],
  activeTabId: null,
  bookmarks: [],
  history: [],
  downloads: [],
  find: { active: false, query: "", activeMatch: 0, matches: 0 },
  fullscreen: false,
  ephemeral: false,
  localhostOnly: false,
  strictOffline: false,
};

function nextPaint(): Promise<void> {
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, 80);
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        window.clearTimeout(timer);
        resolve();
      }),
    );
  });
}

function maskUrlDisplay(url: string, privacyOn: boolean): string {
  if (!privacyOn || !url) return url;
  if (isLocalBrowserUrl(url)) return url;
  return "https://•••";
}

function maskTitleDisplay(title: string, url: string, privacyOn: boolean): string {
  if (!privacyOn || !url || isLocalBrowserUrl(url)) return title;
  return "•••";
}

export function BrowserView({ active }: { active: boolean }) {
  const t = useT();
  const { go, open } = useNav();
  const { fail, push } = useToast();
  const { active: privacyOn } = usePrivacy();
  const rail = useSettings().data?.rail;
  const railRef = useRef(rail);
  railRef.current = rail;

  const [state, setState] = useState<BrowserState>(EMPTY_STATE);
  const [draft, setDraft] = useState("");
  const [omniboxFocused, setOmniboxFocused] = useState(false);
  const [newTabDraft, setNewTabDraft] = useState("");
  const [drawer, setDrawer] = useState<DrawerTab | null>(null);
  const [historyQuery, setHistoryQuery] = useState("");
  const [shelfDismissed, setShelfDismissed] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findDraft, setFindDraft] = useState("");
  const [tabMenu, setTabMenu] = useState<{ tab: BrowserTab; anchor: HTMLElement } | null>(null);
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const [still, setStill] = useState<string | null>(null);

  const viewRef = useRef<HTMLDivElement>(null);
  const omniboxRef = useRef<HTMLInputElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const editingRef = useRef(false);
  const shownKeyRef = useRef<string | null>(null);
  const dockHit = useDockCovered();
  const windowCovered = useWindowOverlayCovered();
  // Fullscreen video yields only to full-window overlays (modals, switcher, Viby bar, App Lock),
  // not to non-modal floating boxes such as the voice call bar or a toast.
  const covered = state.fullscreen ? windowCovered : dockHit;

  // Omnibox suggestions overlay counts as covering the native WebContentsView so it always paints cleanly above the page.
  const activeTab = useMemo(
    () => state.tabs.find((item) => item.id === state.activeTabId) ?? state.tabs[0] ?? null,
    [state.tabs, state.activeTabId],
  );
  const live = active && Boolean(activeTab?.url) && !activeTab?.error;

  const suggestions = useMemo(() => {
    const q = draft.trim().toLowerCase();
    if (!omniboxFocused || !activeTab?.url) return [];
    const seen = new Set<string>();
    const out: Array<{ key: string; kind: "bookmark" | "history"; url: string; title: string }> = [];
    for (const b of state.bookmarks) {
      if (q && !b.url.toLowerCase().includes(q) && !b.title.toLowerCase().includes(q)) continue;
      if (seen.has(b.url)) continue;
      seen.add(b.url);
      out.push({ key: `b-${b.id}`, kind: "bookmark", url: b.url, title: b.title });
      if (out.length >= 6) return out;
    }
    for (const h of state.history) {
      if (q && !h.url.toLowerCase().includes(q) && !h.title.toLowerCase().includes(q)) continue;
      if (seen.has(h.url)) continue;
      seen.add(h.url);
      out.push({ key: `h-${h.id}`, kind: "history", url: h.url, title: h.title });
      if (out.length >= 8) return out;
    }
    return out;
  }, [omniboxFocused, draft, state.bookmarks, state.history, activeTab?.url]);

  useOverlay(active && omniboxFocused && suggestions.length > 0);

  const applyState = useCallback((next: BrowserState) => {
    setState(next);
    if (next.downloads.some((d) => d.state === "progressing")) {
      setShelfDismissed(false);
    }
    const tab = next.tabs.find((item) => item.id === next.activeTabId) ?? next.tabs[0] ?? null;
    if (!editingRef.current) {
      setDraft(tab?.url ?? "");
    }
    if (next.find.active) {
      setFindOpen(true);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    void call("browser.state")
      .then((initial) => {
        if (alive) applyState(initial);
      })
      .catch(() => undefined);
    const offState = on("browser", applyState);
    const offAction = on("browser-action", ({ action }) => {
      if (action === "focus-url") {
        omniboxRef.current?.focus();
        omniboxRef.current?.select();
      } else if (action === "find") {
        setFindOpen(true);
        window.setTimeout(() => {
          findRef.current?.focus();
          findRef.current?.select();
        }, 0);
      } else if (action === "close-find") {
        setFindOpen(false);
      } else if (action === "bookmarks") {
        setDrawer((prev) => (prev === "bookmarks" ? null : "bookmarks"));
      } else if (action === "history") {
        setDrawer((prev) => (prev === "history" ? null : "history"));
      } else if (action === "downloads") {
        setDrawer((prev) => (prev === "downloads" ? null : "downloads"));
      } else if (action.startsWith("view-")) {
        const index = Number(action.slice(5)) - 1;
        const item = railViews(railRef.current).visible[index];
        if (item) open(item.view);
      }
    });
    return () => {
      alive = false;
      offState();
      offAction();
    };
  }, [applyState, open]);

  // Sync omnibox text when switching tabs while not actively editing.
  useEffect(() => {
    if (!editingRef.current) {
      setDraft(activeTab?.url ?? "");
    }
  }, [activeTab?.id, activeTab?.url]);

  const place = useCallback(() => {
    const node = viewRef.current;
    if (!node || !active || !activeTab?.url || activeTab.error) {
      setDockArea(null, "browser");
      shownKeyRef.current = null;
      void call("browser.hide").catch(() => undefined);
      return;
    }
    const rect = node.getBoundingClientRect();
    const stage = node.closest(".stage");
    const frame = stage instanceof HTMLElement ? stage.getBoundingClientRect() : null;
    const visibleBox = frame ? clipBox(boxOf(rect), boxOf(frame)) : boxOf(rect);
    setDockArea(visibleBox, "browser");
    const width = visibleBox ? visibleBox.right - visibleBox.left : 0;
    const height = visibleBox ? visibleBox.bottom - visibleBox.top : 0;
    if (!visibleBox || width < 8 || height < 8) {
      shownKeyRef.current = null;
      void call("browser.hide").catch(() => undefined);
      return;
    }
    if (!(state.fullscreen ? windowOverlayCovered() : dockCovered())) {
      const key = `${Math.round(visibleBox.left)} ${Math.round(visibleBox.top)} ${Math.round(width)} ${Math.round(height)} ${activeTab.id} ${activeTab.url}`;
      if (shownKeyRef.current === key) return;
      shownKeyRef.current = key;
      void call("browser.show", { x: visibleBox.left, y: visibleBox.top, width, height }).catch(() => undefined);
    }
  }, [active, activeTab?.id, activeTab?.url, activeTab?.error, covered, state.fullscreen]);

  useEffect(() => {
    place();
    const node = viewRef.current;
    if (!node) return;
    const observer = new ResizeObserver(() => place());
    observer.observe(node);
    window.addEventListener("resize", place);
    let frame = 0;
    const onScroll = (event: Event) => {
      if (!(event.target instanceof Node) || !event.target.contains(node)) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    window.addEventListener("scroll", onScroll, true);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [place]);

  // Capture a still frame whenever a floating layer covers the live native view.
  useEffect(() => {
    if (!live || !covered) return;
    let cancelled = false;
    void (async () => {
      const src = await call("browser.capture").catch(() => null);
      if (cancelled) return;
      if (src) {
        const loaded = await new Promise<boolean>((resolve) => {
          const image = new Image();
          image.onload = () => resolve(true);
          image.onerror = () => resolve(false);
          image.src = src;
        });
        if (cancelled) return;
        if (loaded) {
          setStill(src);
          await nextPaint();
          if (cancelled) return;
        }
      }
      shownKeyRef.current = null;
      void call("browser.hide").catch(() => undefined);
    })();
    return () => {
      cancelled = true;
    };
  }, [live, covered]);

  useEffect(() => {
    if (!still || (live && covered)) return;
    const timer = window.setTimeout(() => setStill(null), 250);
    return () => window.clearTimeout(timer);
  }, [still, live, covered]);

  useEffect(
    () => () => {
      setDockArea(null, "browser");
      void call("browser.hide").catch(() => undefined);
    },
    [],
  );

  // Chrome-level shortcuts when focus sits in the Browser UI (not the native WebContentsView).
  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      const ctrl = event.ctrlKey || event.metaKey;
      const shift = event.shiftKey;
      const key = event.key.toLowerCase();
      if (key === "escape" && state.fullscreen) {
        event.preventDefault();
        void call("browser.command", "exit-fullscreen").catch(() => undefined);
        return;
      }
      if (key === "escape" && findOpen) {
        event.preventDefault();
        setFindOpen(false);
        void call("browser.findStop").catch(() => undefined);
        return;
      }
      if (!ctrl || event.altKey) return;
      if (!shift && key === "t") {
        event.preventDefault();
        void call("browser.newTab", "", true).catch((err: unknown) => fail(err));
      } else if (!shift && key === "w") {
        event.preventDefault();
        void call("browser.closeTab").catch((err: unknown) => fail(err));
      } else if (!shift && key === "l") {
        event.preventDefault();
        omniboxRef.current?.focus();
        omniboxRef.current?.select();
      } else if (!shift && key === "f") {
        event.preventDefault();
        setFindOpen(true);
        window.setTimeout(() => {
          findRef.current?.focus();
          findRef.current?.select();
        }, 0);
      } else if (key === "r") {
        event.preventDefault();
        void call("browser.command", "reload").catch((err: unknown) => fail(err));
      } else if (!shift && key === "d") {
        event.preventDefault();
        void call("browser.bookmarks.toggle").catch((err: unknown) => fail(err));
      } else if (!shift && key === "h") {
        event.preventDefault();
        setDrawer((prev) => (prev === "history" ? null : "history"));
      } else if (!shift && key === "j") {
        event.preventDefault();
        setDrawer((prev) => (prev === "downloads" ? null : "downloads"));
      } else if (key === "=" || key === "+") {
        event.preventDefault();
        void call("browser.command", "zoom-in").catch((err: unknown) => fail(err));
      } else if (!shift && key === "-") {
        event.preventDefault();
        void call("browser.command", "zoom-out").catch((err: unknown) => fail(err));
      } else if (!shift && key === "0") {
        event.preventDefault();
        void call("browser.command", "zoom-reset").catch((err: unknown) => fail(err));
      } else if (key === "tab" && state.tabs.length > 1) {
        event.preventDefault();
        const idx = state.tabs.findIndex((item) => item.id === state.activeTabId);
        const delta = shift ? -1 : 1;
        const next = state.tabs[(idx + delta + state.tabs.length) % state.tabs.length];
        if (next) void call("browser.activateTab", next.id).catch((err: unknown) => fail(err));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, findOpen, state.fullscreen, state.tabs, state.activeTabId, fail]);

  const navigateTo = useCallback(
    (raw: string) => {
      editingRef.current = false;
      setOmniboxFocused(false);
      void call("browser.navigate", raw).then(applyState).catch((err: unknown) => fail(err));
    },
    [applyState, fail],
  );

  const toggleFind = useCallback(() => {
    setFindOpen((prev) => {
      const next = !prev;
      if (!next) {
        void call("browser.findStop").then(applyState).catch(() => undefined);
      } else {
        window.setTimeout(() => {
          findRef.current?.focus();
          findRef.current?.select();
        }, 0);
      }
      return next;
    });
  }, [applyState]);

  const runFind = useCallback(
    (query: string, forward = true, findNext = false) => {
      setFindDraft(query);
      if (!query.trim()) {
        void call("browser.findStop").then(applyState).catch(() => undefined);
        return;
      }
      void call("browser.find", query, { forward, findNext }).then(applyState).catch(() => undefined);
    },
    [applyState],
  );

  const bookmarked = Boolean(activeTab?.url && isBookmarked(state.bookmarks, activeTab.url));
  const zoomPct = Math.round((activeTab?.zoom ?? 1) * 100);
  const filteredHistory = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    if (!q) return state.history.slice(0, 80);
    return state.history.filter((entry) => entry.url.toLowerCase().includes(q) || entry.title.toLowerCase().includes(q)).slice(0, 80);
  }, [state.history, historyQuery]);
  const shelfDownloads = shelfDismissed ? [] : state.downloads.slice(0, 3);
  const isSecure = Boolean(activeTab?.url.startsWith("https://"));
  const isLocal = Boolean(activeTab?.url && isLocalBrowserUrl(activeTab.url));

  if (!active) return null;

  return (
    <section className="view browser-view" aria-label={t("rail.browser")} data-testid="browser-view">
      {/* ------------------------------------------------------------ Tab strip */}
      <header className="browser-tabstrip" role="tablist" aria-label={t("browser.tabs")}>
        <div className="browser-tabs-scroll">
          {state.tabs.map((tab) => {
            const current = tab.id === activeTab?.id;
            const rawLabel = tab.title || (tab.url ? urlHost(tab.url) : t("browser.newTab"));
            const label = maskTitleDisplay(rawLabel, tab.url, privacyOn);
            return (
              <div
                key={tab.id}
                role="tab"
                tabIndex={current ? 0 : -1}
                aria-selected={current}
                className={cx("browser-tab", current && "active", tab.pinned && "pinned")}
                data-testid={`browser-tab-${tab.id}`}
                onClick={() => void call("browser.activateTab", tab.id).then(applyState).catch((err: unknown) => fail(err))}
                onAuxClick={(event) => {
                  if (event.button === 1 && !tab.pinned) {
                    event.preventDefault();
                    void call("browser.closeTab", tab.id).then(applyState).catch((err: unknown) => fail(err));
                  }
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setTabMenu({ tab, anchor: event.currentTarget });
                }}
                {...tipProps(privacyOn && tab.url && !isLocalBrowserUrl(tab.url) ? t("browser.privateSite") : tab.title || tab.url || t("browser.newTab"), { side: "bottom" })}
              >
                <span className="browser-tab-icon" aria-hidden>
                  {tab.loading ? (
                    <RefreshCw size={12} className="spin" />
                  ) : tab.favicon && !privacyOn ? (
                    <img src={tab.favicon} alt="" width={14} height={14} />
                  ) : (
                    <Globe size={13} />
                  )}
                </span>
                {!tab.pinned && <span className="browser-tab-title truncate">{label}</span>}
                {tab.muted && <VolumeX size={12} className="browser-tab-muted" aria-label={t("browser.muted")} />}
                {!tab.pinned && (
                  <button
                    type="button"
                    className="browser-tab-close"
                    aria-label={t("browser.closeTab")}
                    onClick={(event) => {
                      event.stopPropagation();
                      void call("browser.closeTab", tab.id).then(applyState).catch((err: unknown) => fail(err));
                    }}
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <button
          type="button"
          className="browser-tab-add"
          aria-label={t("browser.newTab")}
          data-testid="browser-new-tab"
          {...tipProps(t("browser.newTab"), { kbd: shortcutKeys("browser.newTab"), side: "bottom" })}
          onClick={() => {
            void call("browser.newTab", "", true).then(applyState).catch((err: unknown) => fail(err));
            window.setTimeout(() => {
              omniboxRef.current?.focus();
              omniboxRef.current?.select();
            }, 0);
          }}
        >
          <Plus size={15} />
        </button>
      </header>

      {/* ------------------------------------------------------------ Toolbar */}
      <div className="browser-toolbar">
        <div className="browser-nav-btns">
          <Button
            size="sm"
            variant="ghost"
            icon={ArrowLeft}
            disabled={!activeTab?.canGoBack}
            aria-label={t("common.back")}
            {...tipProps(t("common.back"), { side: "bottom" })}
            onClick={() => void call("browser.command", "back").then(applyState).catch((err: unknown) => fail(err))}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={ArrowRight}
            disabled={!activeTab?.canGoForward}
            aria-label={t("dock.forward")}
            {...tipProps(t("dock.forward"), { side: "bottom" })}
            onClick={() => void call("browser.command", "forward").then(applyState).catch((err: unknown) => fail(err))}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={activeTab?.loading ? Square : RefreshCw}
            disabled={!activeTab?.url}
            aria-label={activeTab?.loading ? t("dock.stop") : t("dock.reload")}
            {...tipProps(activeTab?.loading ? t("dock.stop") : t("dock.reload"), { kbd: shortcutKeys("browser.reload"), side: "bottom" })}
            onClick={() => void call("browser.command", activeTab?.loading ? "stop" : "reload").then(applyState).catch((err: unknown) => fail(err))}
          />
        </div>

        <div className={cx("browser-omnibox", omniboxFocused && "is-focused")}>
          <span className="browser-omnibox-lead" aria-hidden>
            {activeTab?.error ? (
              <ShieldAlert size={13} className="browser-warn-icon" />
            ) : isSecure ? (
              <Lock size={13} className="accent-text" />
            ) : isLocal ? (
              <Shield size={13} />
            ) : (
              <Search size={13} />
            )}
          </span>
          <input
            ref={omniboxRef}
            type="text"
            className="browser-omnibox-input mono"
            data-testid="browser-omnibox"
            aria-label={t("browser.address")}
            placeholder={t("browser.addressPlaceholder")}
            value={editingRef.current ? draft : maskUrlDisplay(draft, privacyOn)}
            onFocus={() => {
              editingRef.current = true;
              setOmniboxFocused(true);
              setDraft(activeTab?.url ?? "");
              window.setTimeout(() => omniboxRef.current?.select(), 0);
            }}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
              // Allow clicks on suggestion items before closing.
              window.setTimeout(() => {
                editingRef.current = false;
                setOmniboxFocused(false);
                setDraft(activeTab?.url ?? "");
              }, 140);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === "Enter") {
                navigateTo(draft);
                omniboxRef.current?.blur();
              } else if (event.key === "Escape") {
                editingRef.current = false;
                setOmniboxFocused(false);
                setDraft(activeTab?.url ?? "");
                omniboxRef.current?.blur();
              }
            }}
          />
          {activeTab?.url && (
            <button
              type="button"
              className={cx("browser-star", bookmarked && "is-on")}
              aria-label={bookmarked ? t("browser.removeBookmark") : t("browser.addBookmark")}
              aria-pressed={bookmarked}
              data-testid="browser-bookmark-toggle"
              {...tipProps(bookmarked ? t("browser.removeBookmark") : t("browser.addBookmark"), { kbd: shortcutKeys("browser.bookmark"), side: "bottom" })}
              onClick={() => void call("browser.bookmarks.toggle").then(applyState).catch((err: unknown) => fail(err))}
            >
              <Star size={14} fill={bookmarked ? "currentColor" : "none"} />
            </button>
          )}
          {omniboxFocused && suggestions.length > 0 && (
            <div className="browser-suggestions" role="listbox" aria-label={t("browser.suggestions")}>
              {suggestions.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="option"
                  aria-selected="false"
                  className="browser-suggestion"
                  onMouseDown={(event) => {
                    event.preventDefault();
                    navigateTo(item.url);
                  }}
                >
                  {item.kind === "bookmark" ? <Star size={12} className="accent-text" /> : <History size={12} />}
                  <span className="browser-suggestion-title truncate">{maskTitleDisplay(item.title, item.url, privacyOn)}</span>
                  <span className="browser-suggestion-url mono truncate">{maskUrlDisplay(item.url, privacyOn)}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="browser-actions">
          {(state.ephemeral || state.localhostOnly || state.strictOffline) && (
            <div className="browser-policy-badges">
              {state.ephemeral && (
                <span className="browser-policy-pill" {...tipProps(t("browser.badge.ephemeralTip"), { side: "bottom" })}>
                  <EyeOff size={11} /> {t("browser.badge.ephemeral")}
                </span>
              )}
              {state.strictOffline ? (
                <span className="browser-policy-pill warn" {...tipProps(t("browser.badge.offlineTip"), { side: "bottom" })}>
                  <WifiOff size={11} /> {t("browser.badge.offline")}
                </span>
              ) : (
                state.localhostOnly && (
                  <span className="browser-policy-pill" {...tipProps(t("browser.badge.localhostTip"), { side: "bottom" })}>
                    <Shield size={11} /> {t("browser.badge.localhost")}
                  </span>
                )
              )}
            </div>
          )}

          {zoomPct !== 100 && (
            <button
              type="button"
              className="browser-zoom-pill mono"
              data-testid="browser-zoom-pill"
              {...tipProps(t("browser.zoomReset"), { kbd: shortcutKeys("browser.zoomReset"), side: "bottom" })}
              onClick={() => void call("browser.command", "zoom-reset").then(applyState).catch((err: unknown) => fail(err))}
            >
              {zoomPct}%
            </button>
          )}

          <Button
            size="sm"
            variant="ghost"
            icon={Search}
            aria-label={t("browser.find")}
            aria-pressed={findOpen}
            data-testid="browser-find-toggle"
            {...tipProps(t("browser.find"), { kbd: shortcutKeys("browser.find"), side: "bottom" })}
            onClick={toggleFind}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={Bookmark}
            aria-label={t("browser.bookmarks")}
            aria-pressed={drawer === "bookmarks"}
            data-testid="browser-bookmarks-btn"
            {...tipProps(t("browser.bookmarks"), { side: "bottom" })}
            onClick={() => setDrawer((prev) => (prev === "bookmarks" ? null : "bookmarks"))}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={History}
            aria-label={t("browser.history")}
            aria-pressed={drawer === "history"}
            data-testid="browser-history-btn"
            {...tipProps(t("browser.history"), { kbd: shortcutKeys("browser.history"), side: "bottom" })}
            onClick={() => setDrawer((prev) => (prev === "history" ? null : "history"))}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={Download}
            aria-label={t("browser.downloads")}
            aria-pressed={drawer === "downloads"}
            data-testid="browser-downloads-btn"
            {...tipProps(t("browser.downloads"), { kbd: shortcutKeys("browser.downloads"), side: "bottom" })}
            onClick={() => setDrawer((prev) => (prev === "downloads" ? null : "downloads"))}
          />
          <Button
            size="sm"
            variant="ghost"
            icon={MoreHorizontal}
            aria-label={t("browser.more")}
            data-testid="browser-more-btn"
            {...tipProps(t("browser.more"), { side: "bottom" })}
            onClick={(event) => setMoreAnchor(moreAnchor ? null : event.currentTarget)}
          />
        </div>
      </div>

      {/* ------------------------------------------------------------ Find bar (flex sibling) */}
      {findOpen && (
        <div className="browser-findbar" data-testid="browser-findbar">
          <Search size={13} aria-hidden />
          <input
            ref={findRef}
            type="text"
            className="browser-find-input"
            aria-label={t("browser.find")}
            placeholder={t("browser.findPlaceholder")}
            value={findDraft}
            onChange={(event) => runFind(event.target.value, true, false)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                runFind(findDraft, !event.shiftKey, true);
              } else if (event.key === "Escape") {
                event.preventDefault();
                setFindOpen(false);
                void call("browser.findStop").then(applyState).catch(() => undefined);
              }
            }}
          />
          <span className="browser-find-count mono" data-testid="browser-find-count">
            {findDraft ? `${state.find.matches ? state.find.activeMatch : 0} / ${state.find.matches}` : ""}
          </span>
          <Button size="sm" variant="ghost" icon={ChevronUp} aria-label={t("browser.findPrev")} disabled={!findDraft} onClick={() => runFind(findDraft, false, true)} />
          <Button size="sm" variant="ghost" icon={ChevronDown} aria-label={t("browser.findNext")} disabled={!findDraft} onClick={() => runFind(findDraft, true, true)} />
          <Button
            size="sm"
            variant="ghost"
            icon={X}
            aria-label={t("common.close")}
            onClick={() => {
              setFindOpen(false);
              void call("browser.findStop").then(applyState).catch(() => undefined);
            }}
          />
        </div>
      )}

      {/* ------------------------------------------------------------ Main body */}
      <div className="browser-body">
        <div ref={viewRef} className="browser-viewport" data-testid="browser-viewport">
          {still && live && <img className="browser-still" src={still} alt="" decoding="sync" draggable={false} />}

          {!activeTab?.url && (
            <div className="browser-start" data-testid="browser-newtab-page">
              <div className="browser-start-head">
                <Globe size={28} className="accent-text" />
                <h1>{t("browser.startTitle")}</h1>
                <p>{t("browser.startBody")}</p>
              </div>
              <form
                className="browser-start-search"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (newTabDraft.trim()) {
                    navigateTo(newTabDraft);
                    setNewTabDraft("");
                  }
                }}
              >
                <Search size={15} aria-hidden />
                <input
                  type="text"
                  value={newTabDraft}
                  onChange={(event) => setNewTabDraft(event.target.value)}
                  placeholder={t("browser.addressPlaceholder")}
                  aria-label={t("browser.address")}
                  data-testid="browser-start-input"
                />
                <Button size="sm" type="submit">
                  {t("browser.go")}
                </Button>
              </form>

              {state.bookmarks.length > 0 && (
                <div className="browser-start-section">
                  <h2>{t("browser.bookmarks")}</h2>
                  <div className="browser-start-grid">
                    {state.bookmarks.slice(0, 8).map((bm) => (
                      <button key={bm.id} type="button" className="browser-tile" onClick={() => navigateTo(bm.url)}>
                        <Star size={14} className="accent-text" />
                        <span className="browser-tile-title truncate">{maskTitleDisplay(bm.title, bm.url, privacyOn)}</span>
                        <span className="browser-tile-host mono truncate">{privacyOn && !isLocalBrowserUrl(bm.url) ? "•••" : urlHost(bm.url)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {state.history.length > 0 && (
                <div className="browser-start-section">
                  <h2>{t("browser.recentHistory")}</h2>
                  <div className="browser-start-list">
                    {state.history.slice(0, 6).map((entry) => (
                      <button key={entry.id} type="button" className="browser-history-link" onClick={() => navigateTo(entry.url)}>
                        <History size={13} />
                        <span className="truncate">{maskTitleDisplay(entry.title, entry.url, privacyOn)}</span>
                        <span className="mono faint truncate">{maskUrlDisplay(entry.url, privacyOn)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {activeTab?.error && (
            <div className="browser-error" data-testid="browser-error-page">
              <ShieldAlert size={28} className="browser-warn-icon" />
              <h2>{t("dock.error.title")}</h2>
              <p className="mono selectable">{errorText(activeTab.error)}</p>
              <div className="browser-error-actions">
                <Button size="sm" icon={RefreshCw} onClick={() => void call("browser.command", "reload").then(applyState).catch((err: unknown) => fail(err))}>
                  {t("common.tryAgain")}
                </Button>
                {activeTab.url && isBrowserUrl(activeTab.url) && (
                  <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void call("browser.openExternal").catch((err: unknown) => fail(err))}>
                    {t("dock.openBrowser")}
                  </Button>
                )}
                {(state.localhostOnly || state.strictOffline) && (
                  <Button size="sm" variant="ghost" icon={Shield} onClick={() => go({ view: "settings", section: "security" })}>
                    {t("browser.openSecuritySettings")}
                  </Button>
                )}
              </div>
            </div>
          )}
        </div>

        {/* ------------------------------------------------------------ Right drawer (flex sibling) */}
        {drawer && (
          <aside className="browser-drawer" aria-label={t(`browser.${drawer}`)} data-testid={`browser-drawer-${drawer}`}>
            <div className="browser-drawer-head">
              <div className="browser-drawer-tabs">
                <button type="button" className={cx(drawer === "bookmarks" && "active")} onClick={() => setDrawer("bookmarks")}>
                  {t("browser.bookmarks")}
                </button>
                <button type="button" className={cx(drawer === "history" && "active")} onClick={() => setDrawer("history")}>
                  {t("browser.history")}
                </button>
                <button type="button" className={cx(drawer === "downloads" && "active")} onClick={() => setDrawer("downloads")}>
                  {t("browser.downloads")}
                </button>
              </div>
              <Button size="sm" variant="ghost" icon={X} aria-label={t("common.close")} onClick={() => setDrawer(null)} />
            </div>

            {drawer === "bookmarks" && (
              <div className="browser-drawer-body">
                {state.bookmarks.length === 0 ? (
                  <p className="browser-drawer-empty">{t("browser.noBookmarks")}</p>
                ) : (
                  state.bookmarks.map((bm) => (
                    <div key={bm.id} className="browser-drawer-row">
                      <button type="button" className="browser-drawer-link" onClick={() => navigateTo(bm.url)}>
                        <Star size={13} className="accent-text" />
                        <span className="browser-drawer-meta">
                          <strong className="truncate">{maskTitleDisplay(bm.title, bm.url, privacyOn)}</strong>
                          <span className="mono faint truncate">{maskUrlDisplay(bm.url, privacyOn)}</span>
                        </span>
                      </button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Trash2}
                        aria-label={t("common.delete")}
                        onClick={() => void call("browser.bookmarks.remove", bm.id).then(applyState).catch((err: unknown) => fail(err))}
                      />
                    </div>
                  ))
                )}
              </div>
            )}

            {drawer === "history" && (
              <div className="browser-drawer-body">
                <div className="browser-drawer-tools">
                  <Input
                    value={historyQuery}
                    onChange={(event) => setHistoryQuery(event.target.value)}
                    placeholder={t("browser.searchHistory")}
                    aria-label={t("browser.searchHistory")}
                  />
                  {state.history.length > 0 && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void call("browser.history.clear").then(applyState).catch((err: unknown) => fail(err))}
                    >
                      {t("browser.clear")}
                    </Button>
                  )}
                </div>
                {filteredHistory.length === 0 ? (
                  <p className="browser-drawer-empty">{state.ephemeral ? t("browser.ephemeralHistory") : t("browser.noHistory")}</p>
                ) : (
                  filteredHistory.map((entry) => (
                    <div key={entry.id} className="browser-drawer-row">
                      <button type="button" className="browser-drawer-link" onClick={() => navigateTo(entry.url)}>
                        <History size={13} />
                        <span className="browser-drawer-meta">
                          <strong className="truncate">{maskTitleDisplay(entry.title, entry.url, privacyOn)}</strong>
                          <span className="mono faint truncate">{maskUrlDisplay(entry.url, privacyOn)}</span>
                        </span>
                      </button>
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={X}
                        aria-label={t("common.delete")}
                        onClick={() => void call("browser.history.remove", entry.id).then(applyState).catch((err: unknown) => fail(err))}
                      />
                    </div>
                  ))
                )}
              </div>
            )}

            {drawer === "downloads" && (
              <div className="browser-drawer-body">
                {state.downloads.length > 0 && (
                  <div className="browser-drawer-tools">
                    <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>
                      {t.count("browser.downloadCount", state.downloads.length, { count: state.downloads.length })}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void call("browser.downloads.clear").then(applyState).catch((err: unknown) => fail(err))}
                    >
                      {t("browser.clear")}
                    </Button>
                  </div>
                )}
                {state.downloads.length === 0 ? (
                  <p className="browser-drawer-empty">{t("browser.noDownloads")}</p>
                ) : (
                  state.downloads.map((dl) => {
                    const pct = dl.totalBytes > 0 ? Math.min(100, Math.round((dl.receivedBytes / dl.totalBytes) * 100)) : 0;
                    return (
                      <div key={dl.id} className="browser-dl-row">
                        <div className="browser-dl-top">
                          <strong className="truncate">{dl.filename}</strong>
                          <span className="mono faint">{dl.state === "progressing" && dl.totalBytes > 0 ? `${pct}%` : dl.state}</span>
                        </div>
                        {dl.state === "progressing" && (
                          <div className="browser-dl-bar">
                            <span style={{ width: `${pct}%` }} />
                          </div>
                        )}
                        <div className="browser-dl-meta mono faint">
                          {dl.error ? errorText(dl.error) : dl.totalBytes > 0 ? `${formatBytes(dl.receivedBytes)} / ${formatBytes(dl.totalBytes)}` : formatBytes(dl.receivedBytes)}
                        </div>
                        <div className="browser-dl-actions">
                          {dl.state === "progressing" && (
                            <Button size="sm" variant="ghost" onClick={() => void call("browser.downloads.cancel", dl.id).then(applyState).catch(() => undefined)}>
                              {t("common.cancel")}
                            </Button>
                          )}
                          {dl.state === "completed" && (
                            <>
                              <Button size="sm" variant="ghost" onClick={() => void call("browser.downloads.open", dl.id).catch((err: unknown) => fail(err))}>
                                {t("common.open")}
                              </Button>
                              <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => void call("browser.downloads.showInFolder", dl.id).catch(() => undefined)}>
                                {t("browser.showInFolder")}
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </aside>
        )}
      </div>

      {/* ------------------------------------------------------------ Downloads shelf (flex sibling) */}
      {shelfDownloads.length > 0 && drawer !== "downloads" && (
        <div className="browser-shelf" data-testid="browser-downloads-shelf">
          <div className="browser-shelf-items">
            {shelfDownloads.map((dl) => (
              <button
                key={dl.id}
                type="button"
                className="browser-shelf-item"
                onClick={() => (dl.state === "completed" ? void call("browser.downloads.open", dl.id).catch((err: unknown) => fail(err)) : setDrawer("downloads"))}
              >
                <Download size={12} />
                <span className="truncate">{dl.filename}</span>
                <span className="mono faint">{dl.state === "progressing" ? `${formatBytes(dl.receivedBytes)}` : dl.state}</span>
              </button>
            ))}
          </div>
          <Button size="sm" variant="ghost" icon={X} aria-label={t("common.close")} onClick={() => setShelfDismissed(true)} />
        </div>
      )}

      {/* ------------------------------------------------------------ Tab context menu */}
      {tabMenu && (
        <Popover anchor={tabMenu.anchor} onClose={() => setTabMenu(null)}>
          <Menu
            onClose={() => setTabMenu(null)}
            items={[
              {
                label: tabMenu.tab.pinned ? t("browser.unpinTab") : t("browser.pinTab"),
                icon: tabMenu.tab.pinned ? PinOff : Pin,
                onSelect: () => void call("browser.command", "toggle-pin", tabMenu.tab.id).then(applyState).catch((err: unknown) => fail(err)),
              },
              {
                label: tabMenu.tab.muted ? t("browser.unmuteTab") : t("browser.muteTab"),
                icon: tabMenu.tab.muted ? Volume2 : VolumeX,
                onSelect: () => void call("browser.command", "toggle-mute", tabMenu.tab.id).then(applyState).catch((err: unknown) => fail(err)),
              },
              {
                label: t("browser.duplicateTab"),
                icon: Copy,
                onSelect: () => void call("browser.command", "duplicate-tab", tabMenu.tab.id).then(applyState).catch((err: unknown) => fail(err)),
              },
              ...(tabMenu.tab.url
                ? [
                    {
                      label: t("dock.reload"),
                      icon: RefreshCw,
                      onSelect: () => void call("browser.command", "reload", tabMenu.tab.id).then(applyState).catch((err: unknown) => fail(err)),
                    },
                  ]
                : []),
              {
                label: t("browser.closeTab"),
                icon: X,
                onSelect: () => void call("browser.closeTab", tabMenu.tab.id).then(applyState).catch((err: unknown) => fail(err)),
              },
            ]}
          />
        </Popover>
      )}

      {/* ------------------------------------------------------------ Overflow menu */}
      {moreAnchor && (
        <Popover anchor={moreAnchor} onClose={() => setMoreAnchor(null)}>
          <Menu
            onClose={() => setMoreAnchor(null)}
            items={[
              {
                label: `${t("browser.zoomIn")} (${zoomPct}%)`,
                icon: Plus,
                onSelect: () => void call("browser.command", "zoom-in").then(applyState).catch((err: unknown) => fail(err)),
              },
              {
                label: t("browser.zoomOut"),
                icon: Minus,
                onSelect: () => void call("browser.command", "zoom-out").then(applyState).catch((err: unknown) => fail(err)),
              },
              {
                label: t("browser.zoomReset"),
                icon: Search,
                onSelect: () => void call("browser.command", "zoom-reset").then(applyState).catch((err: unknown) => fail(err)),
              },
              ...(activeTab?.url
                ? [
                    {
                      label: t("dock.devtools"),
                      icon: Wrench,
                      onSelect: () => void call("browser.command", "devtools").then(applyState).catch((err: unknown) => fail(err)),
                    },
                    {
                      label: t("dock.openBrowser"),
                      icon: ExternalLink,
                      onSelect: () => void call("browser.openExternal").catch((err: unknown) => fail(err)),
                    },
                  ]
                : []),
              {
                label: t("browser.clearData"),
                icon: Trash2,
                danger: true,
                onSelect: () =>
                  void call("browser.clearData")
                    .then((next) => {
                      applyState(next);
                      push("info", t("browser.dataCleared"));
                    })
                    .catch((err: unknown) => fail(err)),
              },
            ]}
          />
        </Popover>
      )}
    </section>
  );
}
