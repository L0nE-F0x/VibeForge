import { useEffect, useState } from "react";
import type { BrowserState, BrowserTab } from "../shared/api.js";
import { urlHost } from "../shared/browser.js";
import { call, on } from "./api.js";

export type PlayingTab = Pick<BrowserTab, "id" | "title" | "muted" | "playing">;

/** The tab whose sound you hear: one you muted, or whose video stopped a moment ago, isn't heard. */
function heard(state: BrowserState): PlayingTab | null {
  const tab = state.tabs.find((item) => item.audible && !item.muted);
  return tab ? { id: tab.id, title: tab.title || urlHost(tab.url), muted: tab.muted, playing: tab.playing } : null;
}

/** What is playing in the Browser, whichever view is open: the rail shows it and can pause it. */
export function useBrowserSound(): PlayingTab | null {
  const [tab, setTab] = useState<PlayingTab | null>(null);
  useEffect(() => {
    const take = (state: BrowserState) => {
      const next = heard(state);
      setTab((prev) => (prev?.id === next?.id && prev?.title === next?.title && prev?.playing === next?.playing ? prev : next));
    };
    let told = false;
    const off = on("browser", (state) => {
      told = true;
      take(state);
    });
    void call("browser.state")
      .then((state) => {
        if (!told) take(state);
      })
      .catch(() => undefined);
    return off;
  }, []);
  return tab;
}
