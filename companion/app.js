// @ts-check
// The phone page (README.md, "Phone"). This file starts it; its parts are the ES modules in js/,
// served as they are (no bundler) and each one named in the server's list of files
// (src/core/companion-http.ts) and preloaded by index.html.
//
//   js/state.js      what the modules share, and what the phone keeps
//   js/words.js      the page's words in the phone's language
//   js/dom.js        elements, bars and panels        js/art.js     the pixel art
//   js/api.js        requests, the poll, actions      js/buzz.js    buzzing the phone
//   js/pages.js      which page is on show            js/home.js    pairing and the landing page
//   js/desk.js       the desk and plan limits         js/session.js starting someone, and one session
//   js/maestro.js    the Orchestrator                 js/plan-card.js  a plan's card
//   js/mic.js        talking to it                    js/install.js the install offer
//   js/computers.js  the computers this phone shows   js/address.js a computer's address, as typed

import { refresh } from "./js/api.js";
import { listenForInstall, offerInstall } from "./js/install.js";
import { pairFromLink } from "./js/home.js";
import { followLink, listenHistory, setView, show, updateBadges } from "./js/pages.js";
import { hydrateRambles, maybeAutoSyncRambles, onRambleCountChange } from "./js/rambles.js";
import { openSession } from "./js/session.js";
import { state, TEXT_KEY } from "./js/state.js";
import { loadWords } from "./js/words.js";

if (localStorage.getItem(TEXT_KEY) === "1") document.documentElement.classList.add("large");

listenForInstall();

/**
 * Keep the page inside the visible screen while the phone keyboard is open.
 * The layout viewport stays full height on iOS; the visual viewport is the part
 * the keyboard has not covered. Chrome also honours interactive-widget on the
 * viewport tag, and then this inset is zero.
 */
function followKeyboard() {
  const vv = window.visualViewport;
  const height = vv && vv.height > 0 ? vv.height : window.innerHeight;
  const top = vv ? vv.offsetTop : 0;
  if (!(height > 0)) return;
  const keyboard = Math.max(0, window.innerHeight - top - height);
  const root = document.documentElement;
  root.style.setProperty("--vv-top", `${top}px`);
  root.style.setProperty("--vv-height", `${height}px`);
  root.style.setProperty("--keyboard", `${keyboard}px`);
  const opened = keyboard > 60;
  root.classList.toggle("keyboard", opened);
  if (opened !== keyboardWasOpen || window.innerHeight !== pageHeight) {
    keyboardWasOpen = opened;
    pageHeight = window.innerHeight;
    const focused = document.activeElement;
    if (focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement || focused instanceof HTMLSelectElement) {
      focused.scrollIntoView({ block: "nearest" });
    }
  }
}

let keyboardWasOpen = false;
let pageHeight = 0;

let frame = 0;
const trackKeyboard = () => {
  cancelAnimationFrame(frame);
  frame = requestAnimationFrame(followKeyboard);
};
window.addEventListener("resize", trackKeyboard);
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", trackKeyboard);
  window.visualViewport.addEventListener("scroll", trackKeyboard);
}
followKeyboard();

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type !== "open" || !state.token) return;
    if (event.data.view === "maestro") setView("maestro");
    else openSession({ ptyId: event.data.ptyId || "", runId: event.data.runId || "" });
  });
  void navigator.serviceWorker.register("/sw.js");
}

// Back on the page after the phone was locked: what changed shows now, not at the next poll.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") void refresh();
});

// When the phone gets connectivity back, kick off poll & RambleVibes auto-sync.
window.addEventListener("online", () => {
  void refresh();
  maybeAutoSyncRambles();
});
onRambleCountChange(() => updateBadges());
void hydrateRambles();

const initialHref = window.location.href;

/**
 * Handles warm launches from the Android widget while the installed PWA is already open
 * (`launch_handler: focus-existing`), switching straight to the tapped session, plan, or view
 * without reloading the page.
 */
function listenLaunchQueue() {
  const queue = /** @type {Window & { launchQueue?: { setConsumer: (cb: (params: { targetURL?: string }) => void) => void } }} */ (window).launchQueue;
  if (!queue?.setConsumer) return;
  let skipBootUrl = initialHref;
  const clearSkip = window.setTimeout(() => {
    skipBootUrl = "";
  }, 1000);
  queue.setConsumer((params) => {
    const target = typeof params?.targetURL === "string" ? params.targetURL : "";
    if (skipBootUrl && target === skipBootUrl) {
      skipBootUrl = "";
      window.clearTimeout(clearSkip);
      return;
    }
    skipBootUrl = "";
    window.clearTimeout(clearSkip);
    if (!target) return;
    const prevView = state.view;
    const prevPty = state.sessionQuery.ptyId;
    const prevRun = state.sessionQuery.runId;
    if (!followLink(target)) return;
    const changed = state.view !== prevView || state.sessionQuery.ptyId !== prevPty || state.sessionQuery.runId !== prevRun;
    if (changed && window.history?.pushState) {
      window.history.pushState({ view: state.view, sessionQuery: { ...state.sessionQuery } }, "");
    }
    show();
    if (state.token) void refresh();
  });
}

void loadWords()
  // A link from Settings → Phone pairs the phone before the first page shows.
  .then(() => pairFromLink())
  .then(() => {
    // A link from the Android widget opens the page at what was tapped: a session, a plan, Viby.
    followLink();
    show();
    listenHistory();
    listenLaunchQueue();
    offerInstall();
    if (state.token) void refresh();
  });
