import { EyeOff, Pencil, Plus, Trash2, X } from "lucide-react";
import { useState, type MouseEvent } from "react";
import type { BrowserBookmark, BrowserState } from "../../../shared/api.js";
import { isLocalBrowserUrl, shortUrl, urlHost } from "../../../shared/browser.js";
import { call } from "../../api.js";
import { Button, Menu, Popover, cx, type MenuEntry } from "../../components/ui.js";
import { tipProps } from "../../components/Tooltip.js";
import { useT } from "../../i18n/index.js";
import { SiteIcon, maskTitle, type Act } from "./shared.js";

const BOOKMARK_MIME = "application/x-vibeforge-browser-bookmark";

/** Slim horizontal bookmarks bar sitting inside browser chrome (never overlays the native page view). */
export function BookmarksBar({
  state,
  privacyOn,
  act,
  onGo,
}: {
  state: BrowserState;
  privacyOn: boolean;
  act: Act;
  onGo: (target: string, newTab: boolean) => void;
}) {
  const t = useT();
  const [menu, setMenu] = useState<{ bookmark: BrowserBookmark; anchor: HTMLElement } | null>(null);
  const [drag, setDrag] = useState<{ id: string; to: number | null } | null>(null);
  const [editing, setEditing] = useState<{ id: string; draft: string } | null>(null);

  const commitRename = () => {
    if (!editing) return;
    const { id, draft } = editing;
    setEditing(null);
    act(call("browser.bookmarks.update", id, { title: draft }));
  };

  const entries = (item: BrowserBookmark): MenuEntry[] => [
    { label: t("browser.menu.linkNewTab"), icon: Plus, onSelect: () => onGo(item.url, true) },
    { label: t("browser.renameBookmark"), icon: Pencil, onSelect: () => setEditing({ id: item.id, draft: item.title }) },
    { label: t("common.delete"), icon: Trash2, danger: true, onSelect: () => act(call("browser.bookmarks.remove", item.id)) },
    "sep",
    { label: t("browser.hideBookmarksBar"), icon: EyeOff, onSelect: () => act(call("browser.savePrefs", { bookmarksBar: false })) },
  ];

  return (
    <nav className="browser-bookmarks-bar" aria-label={t("browser.bookmarksBar")} data-testid="browser-bookmarks-bar">
      {state.bookmarks.length === 0 ? (
        <>
          <span className="browser-bookmarks-empty truncate">{t("browser.bookmarksBarEmpty")}</span>
          <Button
            size="sm"
            variant="ghost"
            icon={X}
            aria-label={t("browser.hideBookmarksBar")}
            onClick={() => act(call("browser.savePrefs", { bookmarksBar: false }))}
          />
        </>
      ) : (
        <div
          className="browser-bookmarks-scroll"
          onWheel={(event) => {
            if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY;
          }}
          onDragLeave={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDrag((prev) => prev && { ...prev, to: null });
          }}
        >
          {state.bookmarks.map((item, at) => {
            const label = maskTitle(item.title || urlHost(item.url), item.url, privacyOn);
            const hidden = privacyOn && !isLocalBrowserUrl(item.url);
            if (editing?.id === item.id) {
              return (
                <form
                  key={item.id}
                  className="browser-bookmark-edit"
                  onSubmit={(event) => {
                    event.preventDefault();
                    commitRename();
                  }}
                >
                  <input
                    autoFocus
                    type="text"
                    className="browser-bookmark-edit-input"
                    aria-label={t("browser.renameBookmark")}
                    value={editing.draft}
                    onChange={(event) => setEditing({ id: item.id, draft: event.target.value })}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        setEditing(null);
                      }
                    }}
                  />
                </form>
              );
            }
            return (
              <button
                key={item.id}
                type="button"
                className={cx(
                  "browser-bookmark-pill",
                  drag?.id === item.id && "dragged",
                  drag?.to === at && "drop-before",
                  drag?.to === at + 1 && at === state.bookmarks.length - 1 && "drop-after",
                )}
                data-testid={`browser-bookmark-pill-${item.id}`}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(BOOKMARK_MIME, item.id);
                  event.dataTransfer.effectAllowed = "move";
                  setDrag({ id: item.id, to: null });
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
                  const from = state.bookmarks.findIndex((b) => b.id === drag.id);
                  if (drag.to !== null && from >= 0) act(call("browser.bookmarks.move", drag.id, drag.to > from ? drag.to - 1 : drag.to));
                  setDrag(null);
                }}
                onDragEnd={() => setDrag(null)}
                onClick={(event: MouseEvent) => onGo(item.url, event.ctrlKey || event.metaKey)}
                onMouseDown={(event) => {
                  if (event.button === 1) event.preventDefault();
                }}
                onAuxClick={(event: MouseEvent) => {
                  if (event.button !== 1) return;
                  event.preventDefault();
                  onGo(item.url, true);
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  setMenu({ bookmark: item, anchor: event.currentTarget });
                }}
                {...tipProps(hidden ? t("browser.privateSite") : `${item.title}\n${shortUrl(item.url)}`, { side: "bottom" })}
              >
                <span className="browser-bookmark-icon" aria-hidden>
                  <SiteIcon url={hidden ? "" : item.url} size={13} />
                </span>
                <span className="truncate">{label}</span>
              </button>
            );
          })}
        </div>
      )}
      {menu && (
        <Popover anchor={menu.anchor} onClose={() => setMenu(null)}>
          <Menu onClose={() => setMenu(null)} items={entries(menu.bookmark)} />
        </Popover>
      )}
    </nav>
  );
}
