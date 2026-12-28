import {
  ArrowLeft,
  ArrowRight,
  Bookmark,
  Check,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  EyeOff,
  History,
  Minus,
  Moon,
  MoreHorizontal,
  PictureInPicture2,
  Plus,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  ShieldAlert,
  Square,
  Trash2,
  WifiOff,
  Wrench,
  X,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { BrowserCommand, BrowserMemorySummary, BrowserSleepMinutes, BrowserState } from "../../shared/api.js";
import { browserKey } from "../../shared/browser-keys.js";
import { BROWSER_SLEEP_OPTIONS, DEFAULT_BROWSER_PREFS, formatBytes, isBrowserUrl, siteOf } from "../../shared/browser.js";
import { call, errorText, on, useSettings } from "../api.js";
import { Button, Menu, Popover, type MenuEntry } from "../components/ui.js";
import { tipProps } from "../components/Tooltip.js";
import { boxOf, clipBox } from "../floating.js";
import { useT } from "../i18n/index.js";
import { usePrivacy } from "../privacy.js";
import { railViews } from "../rail.js";
import { shortcutKeys } from "../shortcuts.js";
import { dockCovered, dockFit, setDockArea, useConfirm, useDockCovered, useDockFit, useNav, useToast, useWindowOverlayCovered, windowOverlayCovered } from "../state.js";
import { AddressBar, ENGINE_NAMES, type AddressBarHandle } from "./browser/AddressBar.js";
import { BookmarksBar } from "./browser/BookmarksBar.js";
import { Drawer, type DrawerTab } from "./browser/Drawer.js";
import { NoticeBar } from "./browser/NoticeBar.js";
import { StartPage } from "./browser/StartPage.js";
import { TabSearch } from "./browser/TabSearch.js";
import { TabStrip } from "./browser/TabStrip.js";
import { SiteIcons, useSpokenBox, type Act } from "./browser/shared.js";

const EMPTY_STATE: BrowserState = {
  tabs: [],
  activeTabId: null,
  bookmarks: [],
  history: [],
  topSites: [],
  downloads: [],
  find: { active: false, query: "", activeMatch: 0, matches: 0 },
  fullscreen: false,
  ephemeral: false,
  localhostOnly: false,
  strictOffline: false,
  prefs: DEFAULT_BROWSER_PREFS,
  closedTabs: 0,
  recentClosed: [],
  iconsRev: -1,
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

/** What went wrong, in words, for the failures people actually meet. */
const FAILURES = [
  [/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE/, "browser.error.offline"],
  [/ERR_NAME_NOT_RESOLVED/, "browser.error.name"],
  [/ERR_CONNECTION_REFUSED/, "browser.error.refused"],
  [/TIMED_OUT/, "browser.error.timeout"],
  [/ERR_CERT|ERR_SSL/, "browser.error.certificate"],
] as const;

export const BrowserView = memo(function BrowserView({ active }: { active: boolean }) {
  const t = useT();
  const { go, open } = useNav();
  const { fail, push } = useToast();
  const ask = useConfirm();
  const { active: privacyOn } = usePrivacy();
  const rail = useSettings().data?.rail;
  const railRef = useRef(rail);
  railRef.current = rail;

  const [state, setState] = useState<BrowserState>(EMPTY_STATE);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [drawer, setDrawer] = useState<DrawerTab | null>(null);
  const [shelfDismissed, setShelfDismissed] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findDraft, setFindDraft] = useState("");
  const [moreAnchor, setMoreAnchor] = useState<HTMLElement | null>(null);
  const [tabSearchOpen, setTabSearchOpen] = useState(false);
  const [memory, setMemory] = useState<BrowserMemorySummary | null>(null);
  const [still, setStill] = useState<string | null>(null);

  const viewRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<AddressBarHandle>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const shownKeyRef = useRef<string | null>(null);
  const running = useRef(new Set<string>());
  const activeRef = useRef(active);
  activeRef.current = active;
  const staleWhileHidden = useRef(false);
  const dockHit = useDockCovered();
  const fit = useDockFit();
  const windowCovered = useWindowOverlayCovered();
  // Fullscreen video yields only to full-window overlays (modals, switcher, Viby bar, App Lock),
  // not to non-modal floating boxes such as the voice call bar or a toast.
  const covered = state.fullscreen ? windowCovered : dockHit;
  const activeTab = useMemo(() => state.tabs.find((item) => item.id === state.activeTabId) ?? state.tabs[0] ?? null, [state.tabs, state.activeTabId]);
  const live = active && Boolean(activeTab?.url) && !activeTab?.error;

  const applyState = useCallback((next: BrowserState) => {
    setState(next);
    // A download that just began brings the shelf back; one already waved away stays away.
    const now = new Set(next.downloads.filter((item) => item.state === "progressing").map((item) => item.id));
    if ([...now].some((id) => !running.current.has(id))) setShelfDismissed(false);
    running.current = now;
    if (next.find.active) setFindOpen(true);
  }, []);
  const act = useCallback<Act>((made) => void made.then(applyState).catch((error: unknown) => fail(error)), [applyState, fail]);
  const command = useCallback((name: BrowserCommand) => act(call("browser.command", name)), [act]);

  const { iconsRev } = state;
  useEffect(() => {
    if (!active || iconsRev < 0) return;
    void call("browser.icons")
      .then(setIcons)
      .catch(() => undefined);
  }, [active, iconsRev]);

  // ------------------------------------------------------------ find in page
  const closeFind = useCallback(() => {
    setFindOpen(false);
    act(call("browser.findStop"));
  }, [act]);
  const openFind = useCallback(() => {
    setFindOpen(true);
    window.setTimeout(() => {
      findRef.current?.focus();
      findRef.current?.select();
    }, 0);
  }, []);
  const runFind = useCallback(
    (query: string, forward = true, findNext = false) => {
      setFindDraft(query);
      act(query.trim() ? call("browser.find", query, { forward, findNext }) : call("browser.findStop"));
    },
    [act],
  );
  const findDraftRef = useRef(findDraft);
  findDraftRef.current = findDraft;
  const spokenFind = useSpokenBox(findRef, t("browser.find"), () => false, (text) => runFind(text));

  // ------------------------------------------------------------ what keys do here
  const uiAction = useCallback(
    (action: string) => {
      const toggle = (tab: DrawerTab) => setDrawer((prev) => (prev === tab ? null : tab));
      if (action === "focus-url") addressRef.current?.focus();
      else if (action === "find") openFind();
      else if (action === "find-next" || action === "find-prev") {
        if (findDraftRef.current.trim()) {
          setFindOpen(true);
          runFind(findDraftRef.current, action === "find-next", true);
        } else openFind();
      } else if (action === "close-find") setFindOpen(false);
      else if (action === "tab-search") setTabSearchOpen((prev) => !prev);
      else if (action === "bookmarks" || action === "history" || action === "downloads") toggle(action);
    },
    [openFind, runFind],
  );

  useEffect(() => {
    let alive = true;
    void call("browser.state")
      .then((initial) => {
        if (alive) applyState(initial);
      })
      .catch(() => undefined);
    const offState = on("browser", (next) => {
      // Skip React reconciliations while the user is in Code or Viby; resync once when returning.
      if (!activeRef.current) {
        staleWhileHidden.current = true;
        return;
      }
      applyState(next);
    });
    const offAction = on("browser-action", ({ action }) => {
      if (action.startsWith("view-")) {
        const item = railViews(railRef.current).visible[Number(action.slice(5)) - 1];
        if (item) open(item.view);
      } else uiAction(action);
    });
    return () => {
      alive = false;
      offState();
      offAction();
    };
  }, [applyState, open, uiAction]);

  useEffect(() => {
    if (!active || !staleWhileHidden.current) return;
    staleWhileHidden.current = false;
    void call("browser.state")
      .then(applyState)
      .catch(() => undefined);
  }, [active, applyState]);

  useEffect(() => {
    if (!moreAnchor) return;
    let alive = true;
    void call("browser.memory")
      .then((summary) => alive && setMemory(summary))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [moreAnchor, state.tabs]);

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
    // In full screen the page has the whole window, so a notification anywhere is over it.
    setDockArea(state.fullscreen ? { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight } : visibleBox, "browser");
    const width = visibleBox ? visibleBox.right - visibleBox.left : 0;
    const height = visibleBox ? visibleBox.bottom - visibleBox.top : 0;
    if (!visibleBox || width < 8 || height < 8) {
      shownKeyRef.current = null;
      void call("browser.hide").catch(() => undefined);
      return;
    }
    if (!(state.fullscreen ? windowOverlayCovered() : dockCovered())) {
      // A bar over the page takes a strip of it; the page fills the rest and stays live.
      const box = state.fullscreen ? visibleBox : (dockFit() ?? visibleBox);
      const bounds = { x: box.left, y: box.top, width: box.right - box.left, height: box.bottom - box.top };
      const key = `${Math.round(bounds.x)} ${Math.round(bounds.y)} ${Math.round(bounds.width)} ${Math.round(bounds.height)} ${activeTab.id} ${activeTab.url}`;
      if (shownKeyRef.current === key) return;
      shownKeyRef.current = key;
      void call("browser.show", bounds).catch(() => undefined);
    }
  }, [active, activeTab?.id, activeTab?.url, activeTab?.error, covered, fit, state.fullscreen]);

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

  // The same keys as on a page (electron/browser.ts), while the focus is in the bars around it.
  useEffect(() => {
    if (!active) return;
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (state.fullscreen) {
        event.preventDefault();
        command("exit-fullscreen");
      } else if (findOpen) {
        event.preventDefault();
        closeFind();
      }
    };
    const onKey = (event: KeyboardEvent) => {
      const press = browserKey({ key: /^Digit\d$/.test(event.code) && event.altKey ? event.code.slice(5) : event.key, control: event.ctrlKey, shift: event.shiftKey, alt: event.altKey, meta: event.metaKey });
      // The app's own keys are the app's; a menu or dialog keeps its keys.
      if (!press || press.do === "app" || windowOverlayCovered()) return;
      // With nothing further back on the page, back and forward move through VibeForge's own views.
      if (press.do === "command" && ((press.command === "back" && !activeTab?.canGoBack) || (press.command === "forward" && !activeTab?.canGoForward))) return;
      event.preventDefault();
      event.stopPropagation();
      if (press.do === "command") {
        command(press.command);
        if (press.command === "new-tab") window.setTimeout(() => addressRef.current?.focus(), 0);
      } else if (press.do === "ui") uiAction(press.action);
      else if (press.do === "bookmark") act(call("browser.bookmarks.toggle"));
      else {
        const at = state.tabs.findIndex((item) => item.id === state.activeTabId);
        const count = state.tabs.length;
        const next = press.do === "cycle" ? state.tabs[(at + press.by + count) % count] : press.place === 9 ? state.tabs[count - 1] : state.tabs[press.place - 1];
        if (next) act(call("browser.activateTab", next.id));
      }
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("keydown", onEscape);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("keydown", onEscape);
    };
  }, [active, act, activeTab?.canGoBack, activeTab?.canGoForward, closeFind, command, findOpen, state.activeTabId, state.fullscreen, state.tabs, uiAction]);

  const onGo = useCallback(
    (target: string, newTab: boolean) => {
      act(newTab ? call("browser.openUrl", target, { newTab: true }) : call("browser.navigate", target));
      // On to the page: its keys work straight away.
      void call("browser.focusPage").catch(() => undefined);
    },
    [act],
  );
  const onNewTab = useCallback(() => {
    act(call("browser.newTab", "", true));
    window.setTimeout(() => addressRef.current?.focus(), 0);
  }, [act]);

  if (!active) return null;

  const zoom = Math.round((activeTab?.zoom ?? 1) * 100);
  const shelf = shelfDismissed ? [] : state.downloads.slice(0, 3);
  const failure = activeTab?.error ? FAILURES.find(([code]) => code.test(activeTab.error ?? ""))?.[1] : undefined;
  const drawerButton = (tab: DrawerTab, icon: typeof Bookmark, kbd?: string) => (
    <Button
      size="sm"
      variant="ghost"
      icon={icon}
      aria-label={t(`browser.${tab}`)}
      aria-pressed={drawer === tab}
      data-testid={`browser-${tab}-btn`}
      {...tipProps(t(`browser.${tab}`), { kbd, side: "bottom" })}
      onClick={() => setDrawer((prev) => (prev === tab ? null : tab))}
    />
  );
  const savePrefs = (patch: Partial<BrowserState["prefs"]>) => act(call("browser.savePrefs", patch));
  const sleepMinutes = state.prefs.sleepMinutes ?? DEFAULT_BROWSER_PREFS.sleepMinutes ?? 30;
  const sleepLabel = (minutes: BrowserSleepMinutes) =>
    minutes < 60 ? t("browser.sleepMin", { count: minutes }) : t.count("browser.sleepHour", minutes / 60, { count: minutes / 60 });
  const memoryHeading = memory
    ? memory.approxMb !== null
      ? t("browser.memorySummaryMb", { awake: memory.awakeTabs, asleep: memory.sleepingTabs, mb: memory.approxMb })
      : t("browser.memorySummary", { awake: memory.awakeTabs, asleep: memory.sleepingTabs })
    : null;
  const more: MenuEntry[] = [
    ...(memoryHeading ? [{ heading: memoryHeading }] : []),
    {
      label: t("browser.sleepNow"),
      icon: Moon,
      disabled: memory ? memory.awakeTabs <= 1 : state.tabs.length <= 1,
      keepOpen: true,
      onSelect: () => {
        command("sleep-idle-tabs");
        window.setTimeout(() => void call("browser.memory").then(setMemory).catch(() => undefined), 120);
      },
    },
    ...(state.closedTabs ? [{ label: t("browser.reopenTab"), icon: RotateCcw, hint: shortcutKeys("browser.reopenTab"), onSelect: () => command("reopen-tab") }] : []),
    {
      label: t("browser.showBookmarksBar"),
      hint: shortcutKeys("browser.bookmarksBar"),
      checked: Boolean(state.prefs.bookmarksBar),
      role: "menuitemcheckbox",
      keepOpen: true,
      onSelect: () => savePrefs({ bookmarksBar: !state.prefs.bookmarksBar }),
    },
    "sep",
    { label: `${t("browser.zoomIn")} (${zoom}%)`, icon: Plus, hint: shortcutKeys("browser.zoomIn"), keepOpen: true, onSelect: () => command("zoom-in") },
    { label: t("browser.zoomOut"), icon: Minus, hint: shortcutKeys("browser.zoomOut"), keepOpen: true, onSelect: () => command("zoom-out") },
    ...(activeTab?.url
      ? [
          { label: t("browser.hardReload"), icon: RefreshCw, hint: shortcutKeys("browser.hardReload"), onSelect: () => command("hard-reload") },
          { label: t("browser.print"), icon: Printer, hint: shortcutKeys("browser.print"), onSelect: () => command("print") },
          { label: t("dock.devtools"), icon: Wrench, hint: shortcutKeys("browser.devtools"), onSelect: () => command("devtools") },
          { label: t("dock.openBrowser"), icon: ExternalLink, onSelect: () => void call("browser.openExternal").catch((error: unknown) => fail(error)) },
        ]
      : []),
    { heading: t("browser.searchEngine") },
    ...(Object.keys(ENGINE_NAMES) as Array<keyof typeof ENGINE_NAMES>).map((name) => ({ label: ENGINE_NAMES[name], checked: state.prefs.search === name, onSelect: () => savePrefs({ search: name }) })),
    "sep",
    { heading: t("browser.sleepAfter") },
    ...BROWSER_SLEEP_OPTIONS.map((minutes) => ({
      label: sleepLabel(minutes),
      checked: state.prefs.sleepTabs && sleepMinutes === minutes,
      keepOpen: true,
      onSelect: () => savePrefs({ sleepTabs: true, sleepMinutes: minutes }),
    })),
    {
      label: t("browser.sleepOff"),
      note: t("browser.sleepIdleNote"),
      checked: !state.prefs.sleepTabs,
      keepOpen: true,
      onSelect: () => savePrefs({ sleepTabs: false }),
    },
    "sep",
    { label: t("browser.keepSignedIn"), note: t("browser.keepSignedInNote"), checked: state.prefs.keepSignedIn, role: "menuitemcheckbox", keepOpen: true, onSelect: () => savePrefs({ keepSignedIn: !state.prefs.keepSignedIn }) },
    "sep",
    {
      label: t("browser.clearData"),
      icon: Trash2,
      danger: true,
      onSelect: () =>
        void ask({ title: t("browser.clearDataTitle"), body: t("browser.clearDataBody"), confirm: t("browser.clearData"), danger: true }).then((yes) => {
          if (!yes) return;
          void call("browser.clearData")
            .then((next) => {
              applyState(next);
              push("info", t("browser.dataCleared"));
            })
            .catch((error: unknown) => fail(error));
        }),
    },
  ];

  return (
    <SiteIcons.Provider value={icons}>
      <section className="view browser-view" aria-label={t("rail.browser")} data-testid="browser-view">
        <TabStrip state={state} activeTab={activeTab} privacyOn={privacyOn} act={act} onNewTab={onNewTab} onTabSearch={() => setTabSearchOpen(true)} />

        <div className="browser-toolbar">
          <div className="browser-nav-btns">
            <Button size="sm" variant="ghost" icon={ArrowLeft} disabled={!activeTab?.canGoBack} aria-label={t("common.back")} {...tipProps(t("common.back"), { kbd: shortcutKeys("browser.back"), side: "bottom" })} onClick={() => command("back")} />
            <Button size="sm" variant="ghost" icon={ArrowRight} disabled={!activeTab?.canGoForward} aria-label={t("dock.forward")} {...tipProps(t("dock.forward"), { kbd: shortcutKeys("browser.forward"), side: "bottom" })} onClick={() => command("forward")} />
            <Button
              size="sm"
              variant="ghost"
              icon={activeTab?.loading ? Square : RefreshCw}
              disabled={!activeTab?.url}
              aria-label={activeTab?.loading ? t("dock.stop") : t("dock.reload")}
              {...tipProps(activeTab?.loading ? t("dock.stop") : t("dock.reload"), { kbd: shortcutKeys("browser.reload"), side: "bottom" })}
              onClick={() => command(activeTab?.loading ? "stop" : "reload")}
            />
          </div>

          <AddressBar ref={addressRef} state={state} activeTab={activeTab} privacyOn={privacyOn} act={act} onGo={onGo} />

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
            {zoom !== 100 && (
              <button type="button" className="browser-zoom-pill mono" data-testid="browser-zoom-pill" {...tipProps(t("browser.zoomReset"), { kbd: shortcutKeys("browser.zoomReset"), side: "bottom" })} onClick={() => command("zoom-reset")}>
                {zoom}%
              </button>
            )}
            {activeTab?.playing && <Button size="sm" variant="ghost" icon={PictureInPicture2} aria-label={t("browser.pip")} data-testid="browser-pip" {...tipProps(t("browser.pip"), { side: "bottom" })} onClick={() => command("picture-in-picture")} />}
            <Button size="sm" variant="ghost" icon={Search} aria-label={t("browser.find")} aria-pressed={findOpen} data-testid="browser-find-toggle" {...tipProps(t("browser.find"), { kbd: shortcutKeys("browser.find"), side: "bottom" })} onClick={findOpen ? closeFind : openFind} />
            {drawerButton("bookmarks", Bookmark)}
            {drawerButton("history", History, shortcutKeys("browser.history"))}
            {drawerButton("downloads", Download, shortcutKeys("browser.downloads"))}
            <Button size="sm" variant="ghost" icon={MoreHorizontal} aria-label={t("browser.more")} data-testid="browser-more-btn" {...tipProps(t("browser.more"), { side: "bottom" })} onClick={(event) => setMoreAnchor(moreAnchor ? null : event.currentTarget)} />
          </div>
          {activeTab?.loading && <span className="browser-progress" aria-hidden />}
        </div>

        {state.prefs.bookmarksBar && <BookmarksBar state={state} privacyOn={privacyOn} act={act} onGo={onGo} />}

        {activeTab?.notice && <NoticeBar key={`${activeTab.id} ${activeTab.notice.kind} ${activeTab.notice.url}`} tab={activeTab} act={act} />}

        {findOpen && (
          <div className="browser-findbar" data-testid="browser-findbar" onFocusCapture={spokenFind.onFocusCapture}>
            <Search size={13} aria-hidden />
            <input
              ref={findRef}
              type="text"
              data-dictate
              className="browser-find-input"
              aria-label={t("browser.find")}
              placeholder={t("browser.findPlaceholder")}
              value={findDraft}
              onChange={(event) => runFind(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  runFind(findDraft, !event.shiftKey, true);
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  closeFind();
                  void call("browser.focusPage").catch(() => undefined);
                }
              }}
            />
            <span className="browser-find-count mono" data-testid="browser-find-count" aria-live="polite">
              {findDraft ? `${state.find.matches ? state.find.activeMatch : 0} / ${state.find.matches}` : ""}
            </span>
            <Button size="sm" variant="ghost" icon={ChevronUp} aria-label={t("browser.findPrev")} disabled={!findDraft} onClick={() => runFind(findDraft, false, true)} />
            <Button size="sm" variant="ghost" icon={ChevronDown} aria-label={t("browser.findNext")} disabled={!findDraft} onClick={() => runFind(findDraft, true, true)} />
            <Button size="sm" variant="ghost" icon={X} aria-label={t("common.close")} onClick={closeFind} />
          </div>
        )}

        <div className="browser-body">
          <div ref={viewRef} className="browser-viewport" data-testid="browser-viewport">
            {still && live && <img className="browser-still" src={still} alt="" decoding="sync" draggable={false} />}
            {!activeTab?.url && !activeTab?.loading && <StartPage state={state} privacyOn={privacyOn} onGo={onGo} />}
            {activeTab?.error && (
              <div className="browser-error" data-testid="browser-error-page">
                <ShieldAlert size={28} className="browser-warn-icon" />
                <h2>{t("dock.error.title")}</h2>
                {failure && <p>{t(failure, { site: privacyOn ? "•••" : siteOf(activeTab.url).replace(/^https?:\/\//, "") })}</p>}
                <p className="mono selectable faint">{errorText(activeTab.error)}</p>
                <div className="browser-error-actions">
                  <Button size="sm" icon={RefreshCw} onClick={() => command("reload")}>
                    {t("common.tryAgain")}
                  </Button>
                  {activeTab.url && isBrowserUrl(activeTab.url) && (
                    <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void call("browser.openExternal").catch((error: unknown) => fail(error))}>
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
          {drawer && <Drawer tab={drawer} onTab={setDrawer} onClose={() => setDrawer(null)} state={state} privacyOn={privacyOn} act={act} onGo={onGo} />}
        </div>

        {shelf.length > 0 && drawer !== "downloads" && (
          <div className="browser-shelf" data-testid="browser-downloads-shelf">
            <div className="browser-shelf-items">
              {shelf.map((item) => (
                <button key={item.id} type="button" className="browser-shelf-item" onClick={() => (item.state === "completed" ? void call("browser.downloads.open", item.id).catch((error: unknown) => fail(error)) : setDrawer("downloads"))}>
                  {item.state === "completed" ? <Check size={12} /> : <Download size={12} />}
                  <span className="truncate">{item.filename}</span>
                  <span className="mono faint">{item.state === "progressing" && !item.paused ? formatBytes(item.receivedBytes) : t(`browser.dl.${item.state === "progressing" ? "paused" : item.state}`)}</span>
                </button>
              ))}
            </div>
            <Button size="sm" variant="ghost" icon={X} aria-label={t("common.close")} onClick={() => setShelfDismissed(true)} />
          </div>
        )}

        {moreAnchor && (
          <Popover anchor={moreAnchor} align="end" tall onClose={() => setMoreAnchor(null)}>
            <div className="browser-more-menu">
              <Menu onClose={() => setMoreAnchor(null)} items={more} />
            </div>
          </Popover>
        )}

        {tabSearchOpen && <TabSearch state={state} privacyOn={privacyOn} act={act} onClose={() => setTabSearchOpen(false)} />}
      </section>
    </SiteIcons.Provider>
  );
});
