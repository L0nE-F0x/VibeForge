import { useEffect, useState } from "react";
import type { BrowserSoundState, BrowserState } from "../shared/api.js";
import { urlHost } from "../shared/browser.js";
import { call, on } from "./api.js";

export type PlayingTab = BrowserSoundState;

/** The tab whose sound you hear: one you muted, or whose video stopped a moment ago, isn't heard. */
function heard(state: BrowserState): PlayingTab | null {
  const tab = state.tabs.find((item) => item.audible && !item.muted);
  return tab ? { id: tab.id, title: tab.title || urlHost(tab.url), muted: tab.muted, playing: tab.playing } : null;
}

/** What is playing in the Browser, whichever view is open: subscribes only to the tiny `browser-sound` channel. */
export function useBrowserSound(): PlayingTab | null {
  const [tab, setTab] = useState<PlayingTab | null>(null);
  useEffect(() => {
    const take = (next: PlayingTab | null) => {
      setTab((prev) => (prev?.id === next?.id && prev?.title === next?.title && prev?.playing === next?.playing && prev?.muted === next?.muted ? prev : next));
    };
    let told = false;
    const off = on("browser-sound", (next) => {
      told = true;
      take(next);
    });
    void call("browser.state")
      .then((state) => {
        if (!told) take(heard(state));
      })
      .catch(() => undefined);
    return off;
  }, []);
  return tab;
}
