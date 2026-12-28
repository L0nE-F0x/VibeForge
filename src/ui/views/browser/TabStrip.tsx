import { ArrowLeft, ArrowRight, Copy, Moon, Pin, PinOff, Plus, RefreshCw, RotateCcw, Search, Volume2, VolumeX, X } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { BrowserCommand, BrowserState, BrowserTab } from "../../../shared/api.js";
import { isLocalBrowserUrl, urlHost } from "../../../shared/browser.js";
import { call } from "../../api.js";
import { Menu, Popover, cx, type MenuEntry } from "../../components/ui.js";
import { tipProps } from "../../components/Tooltip.js";
import { useT } from "../../i18n/index.js";
import { shortcutKeys } from "../../shortcuts.js";
import { SiteIcon, maskTitle, type Act } from "./shared.js";

const TAB_MIME = "application/x-vibeforge-browser-tab";

export function TabStrip({
  state,
  activeTab,
  privacyOn,
  act,
  onNewTab,
  onTabSearch,
}: {
  state: BrowserState;
  activeTab: BrowserTab | null;
  privacyOn: boolean;
  act: Act;
  onNewTab: () => void;
  onTabSearch: () => void;
}) {
  const t = useT();
  const [menu, setMenu] = useState<{ tab: BrowserTab; anchor: HTMLElement } | null>(null);
  /** The tab being dragged, and the place it would land. */
  const [drag, setDrag] = useState<{ id: string; to: number | null } | null>(null);
  const strip = useRef<HTMLDivElement>(null);
  const activeId = activeTab?.id;
  const command = (name: BrowserCommand, tab: BrowserTab) => act(call("browser.command", name, tab.id));

  // The open tab is never scrolled out of sight.
  useEffect(() => {
    if (activeId) strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [activeId, state.tabs.length]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>, tab: BrowserTab, at: number) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.altKey || event.metaKey) return;
    const last = state.tabs.length - 1;
    const to = { ArrowRight: at === last ? 0 : at + 1, ArrowLeft: at === 0 ? last : at - 1, Home: 0, End: last }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      strip.current?.querySelectorAll<HTMLElement>('[role="tab"]')[to]?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      act(call("browser.activateTab", tab.id));
    } else if (event.key === "Delete") {
      event.preventDefault();
      const next = state.tabs[at === last ? at - 1 : at + 1]?.id;
      act(call("browser.closeTab", tab.id));
      window.setTimeout(() => next && strip.current?.querySelector<HTMLElement>(`[data-testid="browser-tab-${next}"]`)?.focus(), 60);
    } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      setMenu({ tab, anchor: event.currentTarget });
    }
  };

  const entries = (tab: BrowserTab): MenuEntry[] => {
    const at = state.tabs.findIndex((item) => item.id === tab.id);
    const loose = state.tabs.filter((item) => !item.pinned && item.id !== tab.id);
    return [
      { label: t("browser.newTab"), icon: Plus, onSelect: onNewTab },
      ...(state.closedTabs ? [{ label: t("browser.reopenTab"), icon: RotateCcw, hint: shortcutKeys("browser.reopenTab"), onSelect: () => command("reopen-tab", tab) }] : []),
      "sep",
      ...(tab.url ? [{ label: t("dock.reload"), icon: RefreshCw, onSelect: () => command("reload", tab) }] : []),
      { label: t("browser.duplicateTab"), icon: Copy, onSelect: () => command("duplicate-tab", tab) },
      { label: tab.pinned ? t("browser.unpinTab") : t("browser.pinTab"), icon: tab.pinned ? PinOff : Pin, onSelect: () => command("toggle-pin", tab) },
      { label: tab.muted ? t("browser.unmuteTab") : t("browser.muteTab"), icon: tab.muted ? Volume2 : VolumeX, onSelect: () => command("toggle-mute", tab) },
      ...(tab.url && !tab.asleep && tab.id !== activeId && !tab.pinned ? [{ label: t("browser.sleepTab"), icon: Moon, onSelect: () => command("sleep-tab", tab) }] : []),
      ...(at > 0 ? [{ label: t("browser.moveLeft"), icon: ArrowLeft, onSelect: () => command("move-left", tab) }] : []),
      ...(at < state.tabs.length - 1 ? [{ label: t("browser.moveRight"), icon: ArrowRight, onSelect: () => command("move-right", tab) }] : []),
      "sep",
      { label: t("browser.closeTab"), icon: X, onSelect: () => act(call("browser.closeTab", tab.id)) },
      ...(loose.length ? [{ label: t("browser.closeOthers"), icon: X, onSelect: () => command("close-others", tab) }] : []),
      ...(loose.some((item) => state.tabs.indexOf(item) > at) ? [{ label: t("browser.closeRight"), icon: X, onSelect: () => command("close-right", tab) }] : []),
    ];
  };

  return (
    <header className="browser-tabstrip">
      <div
        ref={strip}
        className="browser-tabs-scroll"
        role="tablist"
        aria-label={t("browser.tabs")}
        onWheel={(event) => {
          if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrag((prev) => prev && { ...prev, to: null });
        }}
      >
        {state.tabs.map((tab, at) => {
          const current = tab.id === activeId;
          const label = maskTitle(tab.title || (tab.url ? urlHost(tab.url) : t("browser.newTab")), tab.url, privacyOn);
          const hidden = privacyOn && tab.url && !isLocalBrowserUrl(tab.url);
          return (
            <div
              key={tab.id}
              role="tab"
              tabIndex={current ? 0 : -1}
              aria-selected={current}
              aria-label={[label, tab.audible && t("browser.playing"), tab.muted && t("browser.muted"), tab.asleep && t("browser.asleep")].filter(Boolean).join(", ")}
              className={cx("browser-tab", current && "active", tab.pinned && "pinned", tab.asleep && "asleep", drag?.id === tab.id && "dragged", drag?.to === at && "drop-before", drag?.to === at + 1 && at === state.tabs.length - 1 && "drop-after")}
              data-testid={`browser-tab-${tab.id}`}
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData(TAB_MIME, tab.id);
                event.dataTransfer.effectAllowed = "move";
                setDrag({ id: tab.id, to: null });
              }}
              onDragOver={(event) => {
                if (!drag) return;
                event.preventDefault();
                const box = event.currentTarget.getBoundingClientRect();
                const to = event.clientX > box.left + box.width / 2 ? at + 1 : at;
                if (drag.to !== to) setDrag({ ...drag, to });
              }}
              onDrop={(event) => {
                if (!drag) return;
                event.preventDefault();
                const from = state.tabs.findIndex((item) => item.id === drag.id);
                if (drag.to !== null && from >= 0) act(call("browser.moveTab", drag.id, drag.to > from ? drag.to - 1 : drag.to));
                setDrag(null);
              }}
              onDragEnd={() => setDrag(null)}
              onClick={() => {
                act(call("browser.activateTab", tab.id));
                if (tab.url) void call("browser.focusPage").catch(() => undefined);
              }}
              onMouseDown={(event) => {
                // Not the system's autoscroll or paste: the middle button closes the tab.
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button !== 1 || tab.pinned) return;
                event.preventDefault();
                act(call("browser.closeTab", tab.id));
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({ tab, anchor: event.currentTarget });
              }}
              onKeyDown={(event) => onKeyDown(event, tab, at)}
              {...tipProps(hidden ? t("browser.privateSite") : [tab.title || tab.url || t("browser.newTab"), tab.asleep && t("browser.asleep")].filter(Boolean).join(" · "), { side: "bottom" })}
            >
              <span className="browser-tab-icon" aria-hidden>
                {tab.loading ? <RefreshCw size={12} className="spin" /> : <SiteIcon url={hidden ? "" : tab.url} icon={hidden ? null : tab.favicon} />}
              </span>
              {!tab.pinned && <span className="browser-tab-title truncate">{label}</span>}
              {(tab.muted || tab.audible) && (
                <button
                  type="button"
                  tabIndex={-1}
                  className={cx("browser-tab-sound", tab.muted && "is-muted")}
                  aria-label={tab.muted ? t("browser.unmuteTab") : t("browser.muteTab")}
                  data-testid="browser-tab-sound"
                  onClick={(event) => {
                    event.stopPropagation();
                    command("toggle-mute", tab);
                  }}
                >
                  {tab.muted ? <VolumeX size={12} /> : <Volume2 size={12} />}
                </button>
              )}
              {!tab.pinned && (
                <button
                  type="button"
                  tabIndex={-1}
                  className="browser-tab-close"
                  aria-label={t("browser.closeTab")}
                  onClick={(event) => {
                    event.stopPropagation();
                    act(call("browser.closeTab", tab.id));
                  }}
                >
                  <X size={12} />
                </button>
              )}
            </div>
          );
        })}
      </div>
      <button type="button" className="browser-tab-add" aria-label={t("browser.newTab")} data-testid="browser-new-tab" {...tipProps(t("browser.newTab"), { kbd: shortcutKeys("browser.newTab"), side: "bottom" })} onClick={onNewTab}>
        <Plus size={15} />
      </button>
      <button
        type="button"
        className="browser-tab-search-btn"
        aria-label={t("browser.tabSearch")}
        data-testid="browser-tab-search-btn"
        {...tipProps(t("browser.tabSearch"), { kbd: shortcutKeys("browser.tabSearch"), side: "bottom" })}
        onClick={onTabSearch}
      >
        <Search size={14} />
      </button>
      {menu && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)}>
          <Menu onClose={() => setMenu(null)} items={entries(menu.tab)} />
        </Popover>
      )}
    </header>
  );
}
