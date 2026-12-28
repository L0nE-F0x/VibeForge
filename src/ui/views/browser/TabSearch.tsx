import { Moon, Pin, RotateCcw, Search, Volume2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BrowserClosedTab, BrowserState, BrowserTab } from "../../../shared/api.js";
import { isLocalBrowserUrl, shortUrl, urlHost } from "../../../shared/browser.js";
import { call } from "../../api.js";
import { Button, cx, useOverlayStack } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useOverlay } from "../../state.js";
import { SiteIcon, maskTitle, type Act } from "./shared.js";

type Hit =
  | { kind: "open"; tab: BrowserTab }
  | { kind: "closed"; item: BrowserClosedTab };

/** Keyboard-first search over open tabs and recently closed tabs (Ctrl+Shift+A). */
export function TabSearch({
  state,
  privacyOn,
  act,
  onClose,
}: {
  state: BrowserState;
  privacyOn: boolean;
  act: Act;
  onClose: () => void;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState(0);
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useOverlay(true);
  useOverlayStack(dialogRef, onClose);

  const words = useMemo(() => query.trim().toLowerCase().split(/\s+/).filter(Boolean), [query]);

  const openMatches = useMemo(() => {
    const matches = (tab: BrowserTab) => {
      if (!words.length) return true;
      const text = `${tab.title} ${shortUrl(tab.url)} ${t("browser.newTab")}`.toLowerCase();
      return words.every((word) => text.includes(word));
    };
    return state.tabs.filter(matches);
  }, [state.tabs, words, t]);

  const closedMatches = useMemo(() => {
    const matches = (item: BrowserClosedTab) => {
      if (!words.length) return true;
      const text = `${item.title} ${shortUrl(item.url)}`.toLowerCase();
      return words.every((word) => text.includes(word));
    };
    return state.recentClosed.filter(matches);
  }, [state.recentClosed, words]);

  const hits = useMemo<Hit[]>(
    () => [
      ...openMatches.map((tab): Hit => ({ kind: "open", tab })),
      ...closedMatches.map((item): Hit => ({ kind: "closed", item })),
    ],
    [openMatches, closedMatches],
  );

  useEffect(() => {
    setPicked((prev) => (hits.length ? Math.min(prev, hits.length - 1) : 0));
  }, [hits.length]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const choose = (hit: Hit | undefined) => {
    if (!hit) return;
    if (hit.kind === "open") {
      act(call("browser.activateTab", hit.tab.id));
      onClose();
      if (hit.tab.url) void call("browser.focusPage").catch(() => undefined);
    } else {
      act(call("browser.reopenClosed", hit.item.index));
      onClose();
      void call("browser.focusPage").catch(() => undefined);
    }
  };

  return createPortal(
    <div className="scrim" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        className="browser-tab-search"
        role="dialog"
        aria-modal
        aria-label={t("browser.tabSearch")}
        data-testid="browser-tab-search"
        tabIndex={-1}
      >
        <div className="browser-tab-search-head">
          <Search size={15} className="faint" aria-hidden />
          <input
            ref={inputRef}
            type="text"
            className="browser-tab-search-input"
            data-testid="browser-tab-search-input"
            aria-label={t("browser.tabSearch")}
            placeholder={t("browser.tabSearchPlaceholder")}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setPicked(0);
            }}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown" && hits.length) {
                event.preventDefault();
                setPicked((prev) => (prev + 1) % hits.length);
              } else if (event.key === "ArrowUp" && hits.length) {
                event.preventDefault();
                setPicked((prev) => (prev - 1 + hits.length) % hits.length);
              } else if (event.key === "Enter" && hits.length) {
                event.preventDefault();
                choose(hits[picked]);
              } else if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                onClose();
              }
            }}
          />
          <Button size="sm" variant="ghost" icon={X} aria-label={t("common.close")} onClick={onClose} />
        </div>

        <div className="browser-tab-search-body" role="listbox" aria-label={t("browser.tabSearch")}>
          {hits.length === 0 && <p className="browser-drawer-empty">{t("browser.noMatches")}</p>}

          {openMatches.length > 0 && (
            <section className="browser-tab-search-group">
              <h3>{t("browser.tabSearchOpen", { count: openMatches.length })}</h3>
              {openMatches.map((tab, idx) => {
                const isActive = tab.id === state.activeTabId;
                const hidden = privacyOn && Boolean(tab.url) && !isLocalBrowserUrl(tab.url);
                const label = maskTitle(tab.title || (tab.url ? urlHost(tab.url) : t("browser.newTab")), tab.url, privacyOn);
                const canSleep = Boolean(tab.url) && !tab.asleep && !isActive && !tab.pinned && !tab.audible && !tab.playing;
                return (
                  <div
                    key={tab.id}
                    role="option"
                    aria-selected={picked === idx}
                    className={cx("browser-tab-search-row", picked === idx && "is-picked", isActive && "is-active", tab.asleep && "is-asleep")}
                    data-testid={`browser-tab-search-open-${tab.id}`}
                    onMouseEnter={() => setPicked(idx)}
                  >
                    <button type="button" className="browser-tab-search-main" onClick={() => choose({ kind: "open", tab })}>
                      <span className="browser-link-icon" aria-hidden>
                        <SiteIcon url={hidden ? "" : tab.url} />
                      </span>
                      <span className="browser-tab-search-meta">
                        <strong className="truncate">{label}</strong>
                        <span className="mono faint truncate">{!tab.url ? "" : hidden ? "•••" : shortUrl(tab.url)}</span>
                      </span>
                      <span className="browser-tab-search-badges">
                        {tab.pinned && <Pin size={11} aria-label={t("browser.pinTab")} />}
                        {tab.audible && !tab.muted && <Volume2 size={11} className="accent-text" aria-label={t("browser.playing")} />}
                        {tab.asleep && <span className="browser-tab-badge"><Moon size={10} /> {t("browser.asleepShort")}</span>}
                      </span>
                    </button>
                    {canSleep && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={Moon}
                        aria-label={t("browser.sleepTab")}
                        onClick={() => act(call("browser.command", "sleep-tab", tab.id))}
                      />
                    )}
                    {!tab.pinned && (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={X}
                        aria-label={t("browser.closeTab")}
                        onClick={() => act(call("browser.closeTab", tab.id))}
                      />
                    )}
                  </div>
                );
              })}
            </section>
          )}

          {closedMatches.length > 0 && (
            <section className="browser-tab-search-group">
              <h3>{t("browser.recentClosed")}</h3>
              {closedMatches.map((item, offset) => {
                const idx = openMatches.length + offset;
                const hidden = privacyOn && !isLocalBrowserUrl(item.url);
                const label = maskTitle(item.title || urlHost(item.url), item.url, privacyOn);
                return (
                  <div
                    key={`${item.index}-${item.url}-${item.closedAt}`}
                    role="option"
                    aria-selected={picked === idx}
                    className={cx("browser-tab-search-row", picked === idx && "is-picked")}
                    data-testid={`browser-tab-search-closed-${item.index}`}
                    onMouseEnter={() => setPicked(idx)}
                  >
                    <button type="button" className="browser-tab-search-main" onClick={() => choose({ kind: "closed", item })}>
                      <span className="browser-link-icon" aria-hidden>
                        <SiteIcon url={hidden ? "" : item.url} other={<RotateCcw size={12} />} />
                      </span>
                      <span className="browser-tab-search-meta">
                        <strong className="truncate">{label}</strong>
                        <span className="mono faint truncate">{hidden ? "•••" : shortUrl(item.url)}</span>
                      </span>
                    </button>
                  </div>
                );
              })}
            </section>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
