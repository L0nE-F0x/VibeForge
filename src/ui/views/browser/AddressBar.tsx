import { History, Lock, Search, Shield, ShieldAlert, Star, Globe, Layers } from "lucide-react";
import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { BrowserState, BrowserSuggestion, BrowserTab } from "../../../shared/api.js";
import { isBookmarked, isLocalBrowserUrl, shortUrl } from "../../../shared/browser.js";
import { call } from "../../api.js";
import { cx } from "../../components/ui.js";
import { tipProps } from "../../components/Tooltip.js";
import { useT } from "../../i18n/index.js";
import { shortcutKeys } from "../../shortcuts.js";
import { useOverlay } from "../../state.js";
import { setDictationTarget } from "../../voice.js";
import { SiteIcon, maskTitle, maskUrl, useSpokenBox, type Act } from "./shared.js";

export interface AddressBarHandle {
  focus: () => void;
}

export const ENGINE_NAMES = { duckduckgo: "DuckDuckGo", google: "Google", startpage: "Startpage" } as const;

const KIND_ICONS = { go: Globe, search: Search, tab: Layers, bookmark: Star, history: History } as const;

export function AddressBar({
  ref,
  state,
  activeTab,
  privacyOn,
  act,
  onGo,
}: {
  ref: Ref<AddressBarHandle>;
  state: BrowserState;
  activeTab: BrowserTab | null;
  privacyOn: boolean;
  act: Act;
  /** Opens an address or a search, in this tab or a new one. */
  onGo: (target: string, newTab: boolean) => void;
}) {
  const t = useT();
  const box = useRef<HTMLInputElement>(null);
  const [focused, setFocused] = useState(false);
  /** What was typed; null while the bar shows the page's own address. */
  const [typed, setTyped] = useState<string | null>(null);
  const [items, setItems] = useState<BrowserSuggestion[]>([]);
  const [picked, setPicked] = useState(0);
  const asked = useRef(0);
  const suggestTimer = useRef<number | null>(null);
  const typedRef = useRef(typed);
  typedRef.current = typed;
  const url = activeTab?.url ?? "";
  const engine = ENGINE_NAMES[state.prefs.search];

  const clearSuggestTimer = () => {
    if (suggestTimer.current !== null) {
      window.clearTimeout(suggestTimer.current);
      suggestTimer.current = null;
    }
  };

  const reset = () => {
    clearSuggestTimer();
    asked.current += 1;
    setTyped(null);
    setItems([]);
    setPicked(0);
  };

  useEffect(() => clearSuggestTimer, []);

  /** `complete` finishes the word with a site already known, its added letters selected so typing on replaces them. */
  const change = (text: string, complete: boolean) => {
    clearSuggestTimer();
    const turn = ++asked.current;
    setTyped(text);
    setPicked(0);
    if (!text.trim()) {
      setItems([]);
      return;
    }
    suggestTimer.current = window.setTimeout(() => {
      suggestTimer.current = null;
      void call("browser.suggest", text)
        .then((found) => {
          const node = box.current;
          if (asked.current !== turn || !node) return;
          setItems(found.items);
          if (!complete || !found.complete || document.activeElement !== node || node.selectionStart !== text.length) return;
          const whole = text + found.complete.slice(text.length);
          setTyped(whole);
          requestAnimationFrame(() => {
            if (asked.current === turn) node.setSelectionRange(text.length, whole.length);
          });
        })
        .catch(() => undefined);
    }, 40);
  };

  const spoken = useSpokenBox(box, t("browser.address"), () => typedRef.current === null, (text) => change(text, false));

  const focus = () => {
    box.current?.focus();
    box.current?.select();
  };
  useImperativeHandle(ref, () => ({ focus }));

  // Until something else is clicked, words dictated in this view are for the address bar.
  useEffect(() => {
    if (!(document.activeElement instanceof HTMLInputElement)) setDictationTarget(spoken.target);
  }, [spoken.target]);

  // Another tab: what was half typed belonged to the last one.
  useEffect(reset, [activeTab?.id]);

  const open = focused && items.length > 0;
  useOverlay(open);

  const go = (item: BrowserSuggestion | undefined, newTab: boolean) => {
    const target = item && picked > 0 ? item.url : (typedRef.current ?? url).trim();
    if (!target) return;
    reset();
    box.current?.blur();
    if (item?.kind === "tab" && item.tabId && picked > 0 && !newTab) {
      act(call("browser.activateTab", item.tabId));
      void call("browser.focusPage").catch(() => undefined);
    } else onGo(target, newTab);
  };

  const bookmarked = Boolean(url && isBookmarked(state.bookmarks, url));
  const Lead = activeTab?.error ? ShieldAlert : typed !== null || !url ? Search : url.startsWith("https://") ? Lock : isLocalBrowserUrl(url) ? Shield : Globe;
  return (
    <div className={cx("browser-omnibox", focused && "is-focused")} onFocusCapture={spoken.onFocusCapture}>
      <span className="browser-omnibox-lead" aria-hidden>
        <Lead size={13} className={Lead === Lock ? "accent-text" : Lead === ShieldAlert ? "browser-warn-icon" : undefined} />
      </span>
      <input
        ref={box}
        type="text"
        role="combobox"
        spellCheck={false}
        autoComplete="off"
        className="browser-omnibox-input mono"
        data-testid="browser-omnibox"
        data-dictate
        aria-label={t("browser.address")}
        aria-expanded={open}
        aria-controls="browser-suggestions"
        aria-autocomplete="both"
        aria-activedescendant={open ? `browser-suggestion-${picked}` : undefined}
        placeholder={t("browser.addressPlaceholder", { engine })}
        value={typed ?? (focused ? url : maskUrl(url, privacyOn))}
        onFocus={() => {
          setFocused(true);
          window.setTimeout(() => {
            if (typedRef.current === null) box.current?.select();
          }, 0);
        }}
        onChange={(event) => change(event.target.value, (event.nativeEvent as InputEvent).inputType === "insertText")}
        onBlur={() => {
          setFocused(false);
          setItems([]);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            go(items[picked], event.altKey);
          } else if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            // First the list goes, then what was typed, then back to the page.
            if (items.length) setItems([]);
            else if (typed !== null) reset();
            else {
              box.current?.blur();
              void call("browser.focusPage").catch(() => undefined);
            }
          } else if (items.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
            event.preventDefault();
            setPicked((picked + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length);
          }
        }}
      />
      {url && (
        <button
          type="button"
          className={cx("browser-star", bookmarked && "is-on")}
          aria-label={bookmarked ? t("browser.removeBookmark") : t("browser.addBookmark")}
          aria-pressed={bookmarked}
          data-testid="browser-bookmark-toggle"
          {...tipProps(bookmarked ? t("browser.removeBookmark") : t("browser.addBookmark"), { kbd: shortcutKeys("browser.bookmark"), side: "bottom" })}
          onClick={() => act(call("browser.bookmarks.toggle"))}
        >
          <Star size={14} fill={bookmarked ? "currentColor" : "none"} />
        </button>
      )}
      {open && (
        <div className="browser-suggestions" id="browser-suggestions" role="listbox" aria-label={t("browser.suggestions")}>
          {items.map((item, index) => {
            const Icon = KIND_ICONS[item.kind];
            const typedRow = item.kind === "go" || item.kind === "search";
            return (
              <div
                key={`${item.kind}-${item.url}`}
                id={`browser-suggestion-${index}`}
                role="option"
                tabIndex={-1}
                aria-selected={index === picked}
                className={cx("browser-suggestion", index === picked && "is-picked")}
                onMouseEnter={() => setPicked(index)}
                onMouseDown={(event) => {
                  // Before the bar loses the focus, which closes the list.
                  event.preventDefault();
                  if (event.button < 2) go(item, event.button === 1 || event.ctrlKey);
                }}
              >
                <span className="browser-suggestion-icon" aria-hidden>
                  {typedRow || privacyOn ? <Icon size={13} /> : <SiteIcon url={item.url} other={<Icon size={13} />} />}
                </span>
                <span className="browser-suggestion-title truncate">{typedRow ? item.title : maskTitle(item.title || shortUrl(item.url), item.url, privacyOn)}</span>
                <span className="browser-suggestion-url mono truncate">{item.kind === "search" ? t("browser.searchWith", { engine }) : item.kind === "go" ? "" : (privacyOn && !isLocalBrowserUrl(item.url) ? "•••" : shortUrl(item.url))}</span>
                {item.kind === "tab" && <span className="browser-suggestion-tag">{t("browser.switchTab")}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
