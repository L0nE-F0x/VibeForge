import { FolderOpen, Pencil, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState, type MouseEvent } from "react";
import type { BrowserHistoryEntry, BrowserState } from "../../../shared/api.js";
import { filterBookmarks, formatBytes, isLocalBrowserUrl, shortUrl, urlHost } from "../../../shared/browser.js";
import { call, errorText } from "../../api.js";
import { Button, Input, cx } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useConfirm, useToast } from "../../state.js";
import { SiteIcon, maskTitle, type Act } from "./shared.js";

export type DrawerTab = "bookmarks" | "history" | "downloads";
const TABS: readonly DrawerTab[] = ["bookmarks", "history", "downloads"];

interface Props {
  state: BrowserState;
  privacyOn: boolean;
  act: Act;
  onGo: (target: string, newTab: boolean) => void;
}

export function Drawer({ tab, onTab, onClose, ...props }: Props & { tab: DrawerTab; onTab: (tab: DrawerTab) => void; onClose: () => void }) {
  const t = useT();
  return (
    <aside className="browser-drawer" aria-label={t(`browser.${tab}`)} data-testid={`browser-drawer-${tab}`}>
      <div className="browser-drawer-head">
        <div className="browser-drawer-tabs">
          {TABS.map((name) => (
            <button key={name} type="button" aria-pressed={name === tab} className={cx(name === tab && "active")} onClick={() => onTab(name)}>
              {t(`browser.${name}`)}
            </button>
          ))}
        </div>
        <Button size="sm" variant="ghost" icon={X} aria-label={t("common.close")} onClick={onClose} />
      </div>
      <div className="browser-drawer-body">{tab === "bookmarks" ? <Bookmarks {...props} /> : tab === "history" ? <Visits {...props} /> : <Downloads {...props} />}</div>
    </aside>
  );
}

function PageRow({ url, title, privacyOn, onGo, onRemove, removeLabel }: { url: string; title: string; privacyOn: boolean; onGo: Props["onGo"]; onRemove: () => void; removeLabel: string }) {
  return (
    <div className="browser-drawer-row">
      <button
        type="button"
        className="browser-drawer-link"
        onClick={(event: MouseEvent) => onGo(url, event.ctrlKey || event.metaKey)}
        onAuxClick={(event: MouseEvent) => {
          if (event.button === 1) onGo(url, true);
        }}
      >
        <span className="browser-link-icon" aria-hidden>
          <SiteIcon url={privacyOn ? "" : url} />
        </span>
        <span className="browser-drawer-meta">
          <strong className="truncate">{maskTitle(title || shortUrl(url), url, privacyOn)}</strong>
          <span className="mono faint truncate">{privacyOn && !isLocalBrowserUrl(url) ? "•••" : shortUrl(url)}</span>
        </span>
      </button>
      <Button size="sm" variant="ghost" icon={Trash2} aria-label={removeLabel} onClick={onRemove} />
    </div>
  );
}

function Bookmarks({ state, privacyOn, act, onGo }: Props) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ id: string; draft: string } | null>(null);
  const filtered = useMemo(() => filterBookmarks(state.bookmarks, query), [state.bookmarks, query]);

  const commit = () => {
    if (!editing) return;
    const { id, draft } = editing;
    setEditing(null);
    act(call("browser.bookmarks.update", id, { title: draft }));
  };

  if (!state.bookmarks.length) return <p className="browser-drawer-empty">{t("browser.noBookmarks")}</p>;
  return (
    <>
      <div className="browser-drawer-tools">
        <Input
          value={query}
          data-testid="browser-bookmarks-search"
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("browser.searchBookmarks")}
          aria-label={t("browser.searchBookmarks")}
        />
      </div>
      {filtered.length === 0 && <p className="browser-drawer-empty">{t("browser.noMatches")}</p>}
      {filtered.map((item) =>
        editing?.id === item.id ? (
          <form
            key={item.id}
            className="browser-drawer-edit"
            onSubmit={(event) => {
              event.preventDefault();
              commit();
            }}
          >
            <Input
              autoFocus
              value={editing.draft}
              data-testid="browser-bookmark-rename-input"
              aria-label={t("browser.renameBookmark")}
              onChange={(event) => setEditing({ id: item.id, draft: event.target.value })}
              onBlur={commit}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setEditing(null);
                }
              }}
            />
          </form>
        ) : (
          <div key={item.id} className="browser-drawer-row">
            <button
              type="button"
              className="browser-drawer-link"
              onClick={(event: MouseEvent) => onGo(item.url, event.ctrlKey || event.metaKey)}
              onAuxClick={(event: MouseEvent) => {
                if (event.button === 1) onGo(item.url, true);
              }}
            >
              <span className="browser-link-icon" aria-hidden>
                <SiteIcon url={privacyOn ? "" : item.url} />
              </span>
              <span className="browser-drawer-meta">
                <strong className="truncate">{maskTitle(item.title || shortUrl(item.url), item.url, privacyOn)}</strong>
                <span className="mono faint truncate">{privacyOn && !isLocalBrowserUrl(item.url) ? "•••" : shortUrl(item.url)}</span>
              </span>
            </button>
            <Button
              size="sm"
              variant="ghost"
              icon={Pencil}
              aria-label={t("browser.renameBookmark")}
              onClick={() => setEditing({ id: item.id, draft: item.title })}
            />
            <Button
              size="sm"
              variant="ghost"
              icon={Trash2}
              aria-label={t("common.delete")}
              onClick={() => act(call("browser.bookmarks.remove", item.id))}
            />
          </div>
        ),
      )}
    </>
  );
}

function Visits({ state, privacyOn, act, onGo }: Props) {
  const t = useT();
  const ask = useConfirm();
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<BrowserHistoryEntry[] | null>(null);
  const latest = state.history;
  // The state carries only the newest pages; the list itself is asked for, and again as pages are visited.
  useEffect(() => {
    let alive = true;
    void call("browser.history.list", query)
      .then((list) => alive && setFound(list))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [query, latest]);
  const closed = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? state.recentClosed.filter((item) => item.title.toLowerCase().includes(q) || item.url.toLowerCase().includes(q)) : state.recentClosed;
  }, [state.recentClosed, query]);
  const days = new Map<string, BrowserHistoryEntry[]>();
  for (const entry of found ?? []) {
    const day = new Date(entry.visitedAt).toLocaleDateString(t.language, { weekday: "long", month: "long", day: "numeric" });
    days.set(day, [...(days.get(day) ?? []), entry]);
  }
  return (
    <>
      <div className="browser-drawer-tools">
        <Input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("browser.searchHistory")} aria-label={t("browser.searchHistory")} />
        {(latest.length > 0 || state.recentClosed.length > 0) && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void ask({ title: t("browser.clearHistoryTitle"), confirm: t("browser.clear"), danger: true }).then((yes) => yes && act(call("browser.history.clear")))}
          >
            {t("browser.clear")}
          </Button>
        )}
      </div>
      {closed.length > 0 && (
        <section className="browser-drawer-day" data-testid="browser-recent-closed">
          <h3>{t("browser.recentClosed")}</h3>
          {closed.map((item) => (
            <div key={`${item.index}-${item.url}-${item.closedAt}`} className="browser-drawer-row">
              <button
                type="button"
                className="browser-drawer-link"
                onClick={() => {
                  act(call("browser.reopenClosed", item.index));
                  void call("browser.focusPage").catch(() => undefined);
                }}
              >
                <span className="browser-link-icon" aria-hidden>
                  <SiteIcon url={privacyOn ? "" : item.url} other={<RotateCcw size={12} />} />
                </span>
                <span className="browser-drawer-meta">
                  <strong className="truncate">{maskTitle(item.title || urlHost(item.url), item.url, privacyOn)}</strong>
                  <span className="mono faint truncate">{privacyOn && !isLocalBrowserUrl(item.url) ? "•••" : shortUrl(item.url)}</span>
                </span>
              </button>
            </div>
          ))}
        </section>
      )}
      {found?.length === 0 && closed.length === 0 && <p className="browser-drawer-empty">{state.ephemeral ? t("browser.ephemeralHistory") : query ? t("browser.noMatches") : t("browser.noHistory")}</p>}
      {[...days].map(([day, entries]) => (
        <section key={day} className="browser-drawer-day">
          <h3>{day}</h3>
          {entries.map((entry) => (
            <PageRow key={entry.id} url={entry.url} title={entry.title} privacyOn={privacyOn} onGo={onGo} removeLabel={t("common.delete")} onRemove={() => act(call("browser.history.remove", entry.id))} />
          ))}
        </section>
      ))}
    </>
  );
}

function Downloads({ state, act }: Props) {
  const t = useT();
  const { fail } = useToast();
  if (!state.downloads.length) return <p className="browser-drawer-empty">{t("browser.noDownloads")}</p>;
  return (
    <>
      <div className="browser-drawer-tools">
        <span className="faint">{t.count("browser.downloadCount", state.downloads.length, { count: state.downloads.length })}</span>
        <Button size="sm" variant="ghost" onClick={() => act(call("browser.downloads.clear"))}>
          {t("browser.clear")}
        </Button>
      </div>
      {state.downloads.map((item) => {
        const running = item.state === "progressing";
        const percent = item.totalBytes > 0 ? Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100)) : 0;
        return (
          <div key={item.id} className="browser-dl-row">
            <div className="browser-dl-top">
              <strong className="truncate">{item.filename}</strong>
              <span className="mono faint">{running && !item.paused && item.totalBytes > 0 ? `${percent}%` : t(`browser.dl.${item.paused && running ? "paused" : item.state}`)}</span>
            </div>
            {running && (
              <div className="browser-dl-bar" role="progressbar" aria-label={item.filename} aria-valuenow={percent}>
                <span style={{ width: `${percent}%` }} />
              </div>
            )}
            <div className="browser-dl-meta mono faint">{item.error ? errorText(item.error) : running && item.totalBytes > 0 ? `${formatBytes(item.receivedBytes)} / ${formatBytes(item.totalBytes)}` : formatBytes(item.receivedBytes)}</div>
            <div className="browser-dl-actions">
              {running && (
                <>
                  <Button size="sm" variant="ghost" onClick={() => act(call("browser.downloads.pause", item.id))}>
                    {item.paused ? t("browser.resume") : t("browser.pause")}
                  </Button>
                  <Button size="sm" variant="ghost" onClick={() => act(call("browser.downloads.cancel", item.id))}>
                    {t("common.cancel")}
                  </Button>
                </>
              )}
              {item.state === "completed" && (
                <>
                  <Button size="sm" variant="ghost" onClick={() => void call("browser.downloads.open", item.id).catch((error: unknown) => fail(error))}>
                    {t("common.open")}
                  </Button>
                  <Button size="sm" variant="ghost" icon={FolderOpen} onClick={() => void call("browser.downloads.showInFolder", item.id).catch(() => undefined)}>
                    {t("browser.showInFolder")}
                  </Button>
                </>
              )}
              {(item.state === "cancelled" || item.state === "interrupted") && (
                <Button size="sm" variant="ghost" onClick={() => act(call("browser.downloads.retry", item.id))}>
                  {t("common.tryAgain")}
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}
