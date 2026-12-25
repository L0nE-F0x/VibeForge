import { Globe, Search } from "lucide-react";
import { useRef, useState, type MouseEvent } from "react";
import type { BrowserState } from "../../../shared/api.js";
import { isLocalBrowserUrl, shortUrl, urlHost } from "../../../shared/browser.js";
import { Button } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { ENGINE_NAMES } from "./AddressBar.js";
import { SiteIcon, maskTitle, useSpokenBox } from "./shared.js";

/** What a new tab shows: a search box and the ways back to pages you use. */
export function StartPage({ state, privacyOn, onGo }: { state: BrowserState; privacyOn: boolean; onGo: (target: string, newTab: boolean) => void }) {
  const t = useT();
  const [typed, setTyped] = useState("");
  const box = useRef<HTMLInputElement>(null);
  const spoken = useSpokenBox(box, t("browser.address"), () => false, setTyped);
  const saved = new Set(state.bookmarks.map((item) => item.url));
  const visited = state.topSites.filter((site) => !saved.has(site.url)).slice(0, 8);
  const host = (url: string) => (privacyOn && !isLocalBrowserUrl(url) ? "•••" : urlHost(url));
  const opens = (url: string) => ({
    onClick: (event: MouseEvent) => onGo(url, event.ctrlKey || event.metaKey),
    onAuxClick: (event: MouseEvent) => {
      if (event.button === 1) onGo(url, true);
    },
  });
  const tiles = (items: readonly { url: string; title: string }[]) => (
    <div className="browser-start-grid">
      {items.map((item) => (
        <button key={item.url} type="button" className="browser-tile" {...opens(item.url)}>
          <span className="browser-tile-icon" aria-hidden>
            <SiteIcon url={privacyOn ? "" : item.url} size={18} />
          </span>
          <span className="browser-tile-text">
            <span className="browser-tile-title truncate">{maskTitle(item.title || urlHost(item.url), item.url, privacyOn)}</span>
            <span className="browser-tile-host mono truncate">{host(item.url)}</span>
          </span>
        </button>
      ))}
    </div>
  );
  return (
    <div className="browser-start" data-testid="browser-newtab-page">
      <div className="browser-start-head">
        <Globe size={28} className="accent-text" />
        <h1>{t("browser.startTitle")}</h1>
        <p>{t("browser.startBody")}</p>
      </div>
      <form
        className="browser-start-search"
        onFocusCapture={spoken.onFocusCapture}
        onSubmit={(event) => {
          event.preventDefault();
          if (!typed.trim()) return;
          onGo(typed, false);
          setTyped("");
        }}
      >
        <Search size={15} aria-hidden />
        <input
          ref={box}
          type="text"
          data-dictate
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          placeholder={t("browser.addressPlaceholder", { engine: ENGINE_NAMES[state.prefs.search] })}
          aria-label={t("browser.address")}
          data-testid="browser-start-input"
        />
        <Button size="sm" type="submit">
          {t("browser.go")}
        </Button>
      </form>

      {state.bookmarks.length > 0 && (
        <section className="browser-start-section">
          <h2>{t("browser.bookmarks")}</h2>
          {tiles(state.bookmarks.slice(0, 12))}
        </section>
      )}
      {visited.length > 0 && (
        <section className="browser-start-section">
          <h2>{t("browser.mostVisited")}</h2>
          {tiles(visited)}
        </section>
      )}
      {state.history.length > 0 && (
        <section className="browser-start-section">
          <h2>{t("browser.recentHistory")}</h2>
          <div className="browser-start-list">
            {state.history.slice(0, 6).map((entry) => (
              <button key={entry.id} type="button" className="browser-history-link" {...opens(entry.url)}>
                <span className="browser-link-icon" aria-hidden>
                  <SiteIcon url={privacyOn ? "" : entry.url} />
                </span>
                <span className="truncate">{maskTitle(entry.title, entry.url, privacyOn)}</span>
                <span className="mono faint truncate">{privacyOn && !isLocalBrowserUrl(entry.url) ? "•••" : shortUrl(entry.url)}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
