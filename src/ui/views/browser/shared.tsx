import { Globe } from "lucide-react";
import { createContext, useContext, type ReactNode, type RefObject } from "react";
import type { BrowserState } from "../../../shared/api.js";
import { isLocalBrowserUrl, siteOf } from "../../../shared/browser.js";
import { joinDictation } from "../../../shared/dictation.js";
import { useDictationTarget } from "../../voice.js";

/** Runs a call that answers with the browser's new state, shows it, and says so when it fails. */
export type Act = (made: Promise<BrowserState>) => void;

export function maskUrl(url: string, privacyOn: boolean): string {
  if (!privacyOn || !url || isLocalBrowserUrl(url)) return url;
  return "https://•••";
}

export function maskTitle(title: string, url: string, privacyOn: boolean): string {
  if (!privacyOn || !url || isLocalBrowserUrl(url)) return title;
  return "•••";
}

/** The icons known by site, for lists of pages that aren't open. */
export const SiteIcons = createContext<Record<string, string>>({});

export function SiteIcon({ url, icon, size = 14, other }: { url: string; icon?: string | null; size?: number; other?: ReactNode }) {
  const icons = useContext(SiteIcons);
  const src = icon ?? icons[url] ?? icons[siteOf(url)];
  return src ? <img src={src} alt="" width={size} height={size} draggable={false} /> : (other ?? <Globe size={size - 1} />);
}

/**
 * A one-line box that dictation can fill, as it does a message box. `fresh` says that what is in it
 * wasn't typed (the open page's address), so the words take its place.
 */
export function useSpokenBox(box: RefObject<HTMLInputElement | null>, label: string, fresh: () => boolean, set: (text: string) => void) {
  return useDictationTarget(() => ({
    label,
    element: () => box.current,
    insert: (words) => {
      const node = box.current;
      if (!node) return;
      // Speech ends in a full stop; an address or a search doesn't want one.
      const said = words.replace(/\s+/g, " ").replace(/[.。]\s*$/, "").trim();
      const before = fresh() ? "" : node.value;
      node.focus();
      set(joinDictation(before, said));
    },
  }));
}
