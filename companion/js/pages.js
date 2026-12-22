// @ts-check
// Which page is on show: building it when the page changes, rendering the persistent bottom
// navigation bar on top-level mobile tabs, and bringing the active page up to date in place.

import { refresh, showComputer } from "./api.js";
import { computersPage, scanCancel, updateComputers } from "./computers.js";
import { deskPage, updateDesk } from "./desk.js";
import { el } from "./dom.js";
import { homePage, pairPage, settingsPage, updateHome } from "./home.js";
import { maestroPage, updateMaestro } from "./maestro.js";
import { micCancel } from "./mic.js";
import { TAB_VIEWS, tabBar } from "./nav.js";
import { pendingRambleCount, ramblesPage, updateRambles } from "./rambles.js";
import { launchPage, sessionPage, updateLaunch, updateSession } from "./session.js";
import { computers, parts, setParts, state } from "./state.js";
import { t } from "./words.js";

/** @typedef {import("./state.js").Parts} Parts */
/** @typedef {import("./state.js").View} View */

const APEXFORGE = "https://ame-apexforge.org/";
const app = /** @type {HTMLElement} */ (document.querySelector("#app"));

/** @type {(HTMLElement & { setBadges: (info: { desk?: "waiting" | "working" | "", viby?: number, rambles?: number }) => void }) | null} */
let activeTabBar = null;

/** Updates bottom navigation badges without rebuilding any view. */
export function updateBadges() {
  if (!activeTabBar) return;
  let waiting = false;
  let working = false;
  for (const ws of state.desk?.workspaces ?? []) {
    for (const item of ws.sessions ?? []) {
      if (item.state === "waiting") waiting = true;
      else if (item.state === "working") working = true;
    }
  }
  const waitingPlans = (state.orch?.turns ?? []).filter((turn) => turn.plan === "waiting").length;
  const vibyCount = waitingPlans + (state.desk?.questions?.length || 0) + (state.desk?.needs?.length || 0) + (state.orch?.rambleCount || 0);
  activeTabBar.setBadges({
    desk: waiting ? "waiting" : working ? "working" : "",
    viby: vibyCount,
    rambles: pendingRambleCount(),
  });
}

/** Builds the page for the current view from scratch. Only a change of view does this. */
export function show() {
  state.ticket += 1;
  if (state.view !== "maestro") micCancel();
  if (state.view !== "computers") scanCancel();
  const effectiveView = state.token || state.view === "computers" || state.view === "rambles" ? state.view : "pair";
  document.body.dataset.view = effectiveView;
  setParts(/** @type {Parts} */ ({}));
  parts.banner = banner();
  const showTabs = Boolean((state.token || effectiveView === "rambles") && TAB_VIEWS.has(effectiveView));
  activeTabBar = showTabs ? tabBar(effectiveView, (next) => setView(next)) : null;
  document.body.classList.toggle("has-tabs", showTabs);
  const children = [parts.banner, page()];
  if (activeTabBar) children.push(activeTabBar);
  else if (effectiveView === "pair" || effectiveView === "home") children.push(credit());
  app.replaceChildren(...children);
  update();
}

/** Brings the page on show up to date without touching what is being typed. */
export function update() {
  const said = state.actionError || state.error;
  parts.banner.hidden = !said;
  if (parts.bannerText.textContent !== said) parts.bannerText.textContent = said;
  parts.bannerClose.hidden = !state.actionError;
  updateBadges();
  if (state.view === "computers") {
    updateComputers();
    return;
  }
  if (state.view === "rambles") {
    updateRambles();
    return;
  }
  if (!state.token || state.view === "pair") {
    if (parts.pair) parts.pair.disabled = state.busy;
    return;
  }
  if (state.view === "home") updateHome();
  else if (state.view === "desk") updateDesk();
  else if (state.view === "launch") updateLaunch();
  else if (state.view === "session") updateSession();
  else if (state.view === "maestro") updateMaestro();
}

function banner() {
  parts.bannerText = el("span", { class: "banner-text" });
  parts.bannerClose = el(
    "button",
    {
      class: "banner-close",
      type: "button",
      hidden: true,
      "aria-label": t("common.close"),
      title: t("common.close"),
      onclick: () => {
        state.actionError = "";
        update();
      },
    },
    "×",
  );
  return el("div", { class: "banner", role: "alert", "aria-live": "assertive", hidden: true }, parts.bannerText, parts.bannerClose);
}

/** @param {View} next */
export function setView(next) {
  // RambleVibes works offline even before pairing so ideas are never lost on the road.
  const resolved = state.token || next === "computers" || next === "rambles" ? next : "pair";
  if (resolved !== state.view && typeof window !== "undefined" && window.history?.pushState) {
    window.history.pushState({ view: resolved, sessionQuery: { ...state.sessionQuery } }, "");
  }
  state.view = resolved;
  show();
  if (state.token) void refresh();
}

/** Keeps Back navigation inside Companion views rather than closing the PWA immediately. */
export function listenHistory() {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  window.history.replaceState({ view: state.view, sessionQuery: { ...state.sessionQuery } }, "");
  window.addEventListener("popstate", (event) => {
    const entry = event.state && typeof event.state === "object" ? event.state : null;
    if (entry?.sessionQuery && typeof entry.sessionQuery === "object") {
      state.sessionQuery = {
        ptyId: typeof entry.sessionQuery.ptyId === "string" ? entry.sessionQuery.ptyId : "",
        runId: typeof entry.sessionQuery.runId === "string" ? entry.sessionQuery.runId : "",
      };
    }
    const candidate = /** @type {View | undefined} */ (entry?.view);
    const next = candidate && (state.token || candidate === "computers" || candidate === "rambles") ? candidate : state.token ? "home" : "pair";
    if (next === state.view) return;
    state.view = next;
    show();
    if (state.token) void refresh();
  });
}

/** The pages a link may name with `?view=`. */
const LINK_VIEWS = /** @type {Record<string, View>} */ ({ desk: "desk", maestro: "maestro", viby: "maestro", rambles: "rambles", ramblevibes: "rambles", home: "home", settings: "settings", computers: "computers" });

/**
 * A link that opens the page at one place on the computer it came from: a session
 * (`?ptyId=…&runId=…`), one of the Orchestrator's plans (`?turn=…`), or a page (`?view=desk`,
 * `?view=maestro`). The Android widget opens these when something on it is tapped. Until the phone
 * is paired with that computer the link stays in the address, and pairing follows it.
 * When `href` is given (from `window.launchQueue` on an already-open PWA), that URL is read
 * instead of the address bar. Returns true when the link chose the page.
 * @param {string} [href]
 */
export function followLink(href) {
  if (typeof window === "undefined") return false;
  const fromAddress = href === undefined;
  /** @type {URL} */
  let url;
  try {
    url = new URL(fromAddress ? window.location.href : href, window.location.href);
  } catch {
    return false;
  }
  const ptyId = (url.searchParams.get("ptyId") || "").slice(0, 80);
  const runId = (url.searchParams.get("runId") || "").slice(0, 200);
  const turn = (url.searchParams.get("turn") || "").slice(0, 80);
  const view = LINK_VIEWS[url.searchParams.get("view") || ""];
  if (!ptyId && !runId && !turn && !view) return false;
  // The link is about the computer this page came from, not another one this phone shows.
  const home = computers()[0];
  if (!home.token) return false;
  if (fromAddress) window.history.replaceState(null, "", url.pathname);
  if (state.base) showComputer("");
  if (ptyId || runId) {
    state.sessionQuery = { ptyId, runId };
    state.session = null;
    state.view = "session";
  } else if (turn) {
    state.focusTurn = turn;
    state.view = "maestro";
  } else state.view = view;
  return true;
}

function page() {
  if (state.view === "computers") return computersPage();
  if (state.view === "rambles") return ramblesPage();
  if (state.view === "pair" || !state.token) return pairPage();
  if (state.view === "home") return homePage();
  if (state.view === "settings") return settingsPage();
  if (state.view === "launch") return launchPage();
  if (state.view === "session") return sessionPage();
  if (state.view === "maestro") return maestroPage();
  return deskPage();
}

function credit() {
  const [before, after = ""] = t("phone.credit").split("{name}");
  return el(
    "p",
    { class: "credit" },
    before,
    el("a", { href: APEXFORGE, target: "_blank", rel: "noopener noreferrer" }, "ApexForge"),
    after,
  );
}
