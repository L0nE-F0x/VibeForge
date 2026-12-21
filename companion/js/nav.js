// @ts-check
// Persistent mobile bottom navigation bar and crisp monochrome SVG UI icons.

import { el } from "./dom.js";
import { t } from "./words.js";

/** @typedef {import("./state.js").View} View */

const NS = "http://www.w3.org/2000/svg";

/**
 * Crisp 20px stroke SVG icon matching Lucide geometry, zero runtime dependencies.
 * @param {string} name
 * @param {number} [size]
 */
export function icon(name, size = 20) {
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "ui-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.85");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const add = (/** @type {string} */ tag, /** @type {Record<string, string>} */ attrs) => {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    svg.append(node);
  };
  if (name === "desk") {
    add("rect", { x: "3", y: "3", width: "8", height: "8", rx: "2" });
    add("rect", { x: "13", y: "3", width: "8", height: "5", rx: "2" });
    add("rect", { x: "13", y: "10", width: "8", height: "11", rx: "2" });
    add("rect", { x: "3", y: "13", width: "8", height: "8", rx: "2" });
  } else if (name === "viby") {
    add("path", { d: "M2 10v4M6 6v12M10 3v18M14 8v8M18 5v14M22 10v4" });
  } else if (name === "rambles") {
    add("path", { d: "M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" });
    add("path", { d: "M19 10v2a7 7 0 0 1-14 0v-2" });
    add("line", { x1: "12", x2: "12", y1: "19", y2: "22" });
  } else if (name === "settings") {
    add("circle", { cx: "12", cy: "12", r: "3" });
    add("path", {
      d: "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z",
    });
  } else if (name === "history") {
    add("path", { d: "M3 12a9 9 0 1 0 3-6.7L3 8" });
    add("path", { d: "M3 3v5h5" });
    add("path", { d: "M12 7v5l3 2" });
  } else if (name === "plus") {
    add("path", { d: "M12 5v14M5 12h14" });
  } else if (name === "inbox") {
    add("polyline", { points: "22 12 16 12 14 15 10 15 8 12 2 12" });
    add("path", { d: "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z" });
  } else if (name === "image") {
    add("rect", { x: "3", y: "3", width: "18", height: "18", rx: "2" });
    add("circle", { cx: "9", cy: "9", r: "2" });
    add("path", { d: "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" });
  } else if (name === "send") {
    add("path", { d: "m22 2-7 20-4-9-9-4Z" });
    add("path", { d: "M22 2 11 13" });
  } else if (name === "stop") {
    add("rect", { x: "6", y: "6", width: "12", height: "12", rx: "2", fill: "currentColor", stroke: "none" });
  } else if (name === "play") {
    add("polygon", { points: "6 4 20 12 6 20 6 4", fill: "currentColor", stroke: "none" });
  } else if (name === "pause") {
    add("rect", { x: "6", y: "4", width: "4", height: "16", rx: "1", fill: "currentColor", stroke: "none" });
    add("rect", { x: "14", y: "4", width: "4", height: "16", rx: "1", fill: "currentColor", stroke: "none" });
  } else if (name === "trash") {
    add("path", { d: "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" });
  } else if (name === "download") {
    add("path", { d: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" });
    add("polyline", { points: "7 10 12 15 17 10" });
    add("line", { x1: "12", x2: "12", y1: "15", y2: "3" });
  } else if (name === "laptop") {
    add("rect", { x: "3", y: "4", width: "18", height: "12", rx: "2" });
    add("line", { x1: "2", x2: "22", y1: "20", y2: "20" });
  } else if (name === "monitor") {
    add("rect", { x: "2.5", y: "3.5", width: "19", height: "13", rx: "2" });
    add("path", { d: "M8.5 20.5h7M12 16.5v4" });
  } else if (name === "bell") {
    add("path", { d: "M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" });
    add("path", { d: "M10.3 21a1.94 1.94 0 0 0 3.4 0" });
  } else if (name === "chevron") {
    add("path", { d: "m9 18 6-6-6-6" });
  } else if (name === "chevronDown") {
    add("path", { d: "m6 9 6 6 6-6" });
  } else if (name === "sliders") {
    add("line", { x1: "4", x2: "20", y1: "6", y2: "6" });
    add("line", { x1: "4", x2: "20", y1: "12", y2: "12" });
    add("line", { x1: "4", x2: "20", y1: "18", y2: "18" });
    add("circle", { cx: "8", cy: "6", r: "2", fill: "var(--bg)" });
    add("circle", { cx: "16", cy: "12", r: "2", fill: "var(--bg)" });
    add("circle", { cx: "10", cy: "18", r: "2", fill: "var(--bg)" });
  } else if (name === "refresh") {
    add("path", { d: "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" });
    add("path", { d: "M3 3v5h5" });
    add("path", { d: "M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16" });
    add("path", { d: "M16 16h5v5" });
  } else if (name === "terminal") {
    add("polyline", { points: "4 17 10 11 4 5" });
    add("line", { x1: "12", x2: "20", y1: "19", y2: "19" });
  } else if (name === "arrowDown") {
    add("path", { d: "M12 5v14M19 12l-7 7-7-7" });
  } else if (name === "check") {
    add("polyline", { points: "20 6 9 17 4 12" });
  } else if (name === "text") {
    add("path", { d: "M4 7V4h16v3M9 20h6M12 4v16" });
  }
  return svg;
}

/** @type {Array<{ view: View, icon: string, labelKey: string }>} */
const TABS = [
  { view: "desk", icon: "desk", labelKey: "phone.nav.desk" },
  { view: "maestro", icon: "viby", labelKey: "phone.nav.viby" },
  { view: "rambles", icon: "rambles", labelKey: "phone.nav.rambles" },
  { view: "settings", icon: "settings", labelKey: "phone.nav.settings" },
];

/** Views that display the persistent bottom navigation bar. */
export const TAB_VIEWS = new Set(["desk", "maestro", "rambles", "settings"]);

/**
 * Builds the 4-tab persistent bottom navigation bar.
 * @param {View} current
 * @param {(next: View) => void} go
 */
export function tabBar(current, go) {
  /** @type {Record<string, HTMLSpanElement>} */
  const badges = {};
  const buttons = TABS.map((tab) => {
    const badge = el("span", { class: "tab-badge", hidden: true });
    badges[tab.view] = badge;
    const active = tab.view === current;
    return el(
      "button",
      {
        class: active ? "tab-item active" : "tab-item",
        type: "button",
        "data-tab": tab.view,
        "aria-current": active ? "page" : null,
        onclick: () => go(tab.view),
      },
      el("span", { class: "tab-icon-wrap" }, icon(tab.icon, 20), badge),
      el("span", { class: "tab-label" }, t(tab.labelKey)),
    );
  });
  const nav = /** @type {HTMLElement & { setBadges: (info: { desk?: "waiting" | "working" | "", viby?: number, rambles?: number }) => void }} */ (
    el("nav", { class: "tabbar", "aria-label": t("phone.nav.label") }, ...buttons)
  );
  nav.setBadges = (info) => {
    const deskBadge = badges.desk;
    if (deskBadge) {
      deskBadge.hidden = !info.desk;
      deskBadge.className = info.desk ? `tab-badge dot ${info.desk}` : "tab-badge";
      deskBadge.textContent = "";
    }
    const vibyBadge = badges.maestro;
    if (vibyBadge) {
      const n = info.viby || 0;
      vibyBadge.hidden = n <= 0;
      vibyBadge.className = "tab-badge count";
      vibyBadge.textContent = n > 99 ? "99+" : n > 0 ? String(n) : "";
    }
    const rambleBadge = badges.rambles;
    if (rambleBadge) {
      const n = info.rambles || 0;
      rambleBadge.hidden = n <= 0;
      rambleBadge.className = "tab-badge count";
      rambleBadge.textContent = n > 99 ? "99+" : n > 0 ? String(n) : "";
    }
  };
  return nav;
}
