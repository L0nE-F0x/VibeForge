// @ts-check
// The desk: clean top bar with machine switcher & live connection dot, live status summary strip,
// expandable plan limits, and spacious two-row workspace cards.

import { brandMark, planMark } from "./art.js";
import { bar, el } from "./dom.js";
import { icon } from "./nav.js";
import { setView, update } from "./pages.js";
import { canScreen, openScreen } from "./screen.js";
import { openLaunch, openSession } from "./session.js";
import { BUZZ_KEY, computerLabel, computers, PLANS_KEY, parts, plansOpen, RUNS_KEY, state, tuckFinished } from "./state.js";
import { ago, doingText, language, span, stateLabel, t } from "./words.js";

/** @typedef {import("./state.js").DeskWorkspace} DeskWorkspace */
/** @typedef {import("./state.js").DeskSession} DeskSession */
/** @typedef {import("./state.js").PlanSummary} PlanSummary */

/** @type {Record<string, string>} */
const PLAN_NAMES = { claude: "Claude", codex: "Codex", grok: "Grok", agy: "Gemini", kimi: "Kimi", muse: "Muse" };

export function deskPage() {
  const shown = computers().find((item) => item.url === state.base) ?? computers()[0];
  const statusDot = el("span", { class: "status-dot", "aria-hidden": "true" });
  const machinePill = el(
    "button",
    { class: "machine-pill", type: "button", onclick: () => setView("computers") },
    statusDot,
    el("span", { class: "machine-name" }, computerLabel(shown)),
    icon("chevronDown", 14),
  );
  parts.deskDot = statusDot;
  parts.deskScreen = el(
    "button",
    {
      class: "chip-action screen-top-btn",
      type: "button",
      hidden: !canScreen(),
      "aria-label": t("phone.screen.open"),
      title: t("phone.screen.openTip"),
      onclick: () => openScreen(),
    },
    icon("monitor", 15),
    el("span", {}, t("phone.screen.open")),
  );
  parts.buzz = el(
    "button",
    {
      class: "icon-btn",
      type: "button",
      hidden: true,
      "aria-label": t("phone.buzz"),
      title: t("phone.buzz"),
      onclick: () => void Notification.requestPermission().then(() => update()),
    },
    icon("bell", 18),
  );
  parts.deskSummary = el("div", { class: "desk-summary", hidden: true });
  parts.plans = el("div", {});
  parts.plansKey = null;
  parts.list = el("div", { class: "desk-list" });
  parts.listKey = null;
  return el(
    "section",
    { class: "desk-view" },
    el(
      "div",
      { class: "top brand-top" },
      el(
        "button",
        { class: "brand-home-btn", type: "button", "aria-label": t("phone.homeMark"), onclick: () => setView("home") },
        brandMark(),
      ),
      machinePill,
      el("span", { class: "grow" }),
      parts.deskScreen,
      parts.buzz,
    ),
    el("div", { class: "desk-scroll" }, parts.deskSummary, parts.plans, parts.list),
  );
}

export function updateDesk() {
  const ask = typeof Notification !== "undefined" && Notification.permission === "default" && localStorage.getItem(BUZZ_KEY) !== "0";
  if (parts.deskScreen) parts.deskScreen.hidden = !canScreen();
  if (parts.buzz) parts.buzz.hidden = !ask;
  if (parts.deskDot) {
    const offline = Boolean(state.error && !state.desk);
    parts.deskDot.className = `status-dot${state.error ? " offline" : state.desk ? " online" : ""}`;
    parts.deskDot.title = offline ? t("phone.statusOffline") : t("phone.statusOnline");
  }
  const plansKey = JSON.stringify([state.plans, Math.floor(Date.now() / 60000)]);
  if (plansKey !== parts.plansKey) {
    parts.plansKey = plansKey;
    parts.plans.replaceChildren(...(state.plans?.providers?.length ? [plansCard(state.plans)] : []));
  }
  if (!state.desk) {
    if (!parts.listKey) {
      parts.listKey = "loading";
      parts.list.replaceChildren(
        el("div", { class: "card empty-card" }, el("span", { class: "px working", "aria-hidden": "true" }), el("p", { class: "small muted" }, t("phone.loading"))),
      );
    }
    return;
  }
  let working = 0;
  let waiting = 0;
  for (const ws of state.desk.workspaces) {
    for (const s of ws.sessions) {
      if (s.state === "working") working += 1;
      else if (s.state === "waiting") waiting += 1;
    }
  }
  if (parts.deskSummary) {
    parts.deskSummary.hidden = !working && !waiting;
    parts.deskSummary.replaceChildren(
      ...[
        working
          ? el("span", { class: "summary-pill working" }, el("span", { class: "px working", "aria-hidden": "true" }), t("phone.statusWorking", { count: working }))
          : null,
        waiting
          ? el("span", { class: "summary-pill waiting" }, el("span", { class: "px waiting", "aria-hidden": "true" }), t("phone.statusWaiting", { count: waiting }))
          : null,
      ].filter(/** @return {node is HTMLSpanElement} */ (node) => Boolean(node)),
    );
  }
  const key = JSON.stringify([state.desk.workspaces, Math.floor(Date.now() / 60000)]);
  if (key === parts.listKey) return;
  parts.listKey = key;
  parts.list.replaceChildren(
    ...(state.desk.workspaces.length
      ? state.desk.workspaces.map((workspace) => workspaceCard(workspace))
      : [el("div", { class: "card empty-card" }, icon("desk", 22), el("p", { class: "small muted" }, t("phone.noWorkspaces")))]),
  );
}

/** @returns {Record<string, string>} */
function readRuns() {
  try {
    const value = JSON.parse(localStorage.getItem(RUNS_KEY) || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch {
    return {};
  }
}

/** @param {DeskWorkspace} workspace */
function runsAreOpen(workspace) {
  const saved = readRuns()[workspace.id || "elsewhere"];
  if (saved === "0") return false;
  if (saved === "1") return true;
  if (!tuckFinished()) return true;
  return workspace.sessions.some((item) => item.state === "working" || item.state === "waiting");
}

/** @param {DeskWorkspace} workspace */
function workspaceCard(workspace) {
  const key = workspace.id || "elsewhere";
  const hasSessions = workspace.sessions.length > 0;
  const open = !hasSessions || runsAreOpen(workspace);
  const start = workspace.id
    ? el(
        "button",
        { class: "chip-action", type: "button", onclick: () => openLaunch(workspace.id) },
        icon("plus", 14),
        el("span", {}, t("phone.start")),
      )
    : null;
  /** @type {HTMLButtonElement | null} */
  const toggle = hasSessions
    ? el(
        "button",
        {
          class: "icon-btn runs-toggle",
          type: "button",
          "aria-expanded": String(open),
          "aria-label": open ? t("phone.plansHide") : t("phone.plansShow"),
          onclick: () => {
            const button = /** @type {HTMLButtonElement} */ (toggle);
            const next = button.getAttribute("aria-expanded") !== "true";
            const saved = readRuns();
            saved[key] = next ? "1" : "0";
            localStorage.setItem(RUNS_KEY, JSON.stringify(saved));
            button.closest(".workspace")?.classList.toggle("collapsed", !next);
            button.setAttribute("aria-expanded", String(next));
            button.setAttribute("aria-label", next ? t("phone.plansHide") : t("phone.plansShow"));
          },
        },
        icon("chevronDown", 16),
      )
    : null;
  return el(
    "article",
    { class: hasSessions && !open ? "card workspace collapsed" : "card workspace" },
    el(
      "div",
      { class: "workspace-head" },
      el(
        "div",
        { class: "workspace-meta" },
        el("div", { class: "workspace-title" }, workspace.id ? workspace.name : t("phone.elsewhere")),
        workspace.folder ? el("div", { class: "small faint mono truncate" }, workspace.folder) : null,
      ),
      el("div", { class: "workspace-actions" }, start, toggle),
    ),
    hasSessions
      ? el("div", { class: "workspace-sessions" }, workspace.sessions.map((item) => sessionButton(item)))
      : el("p", { class: "small faint workspace-empty" }, t("phone.nothingRunning")),
  );
}

/** @param {DeskSession} item */
function sessionButton(item) {
  return el(
    "button",
    {
      class: `session ${item.state}`,
      type: "button",
      onclick: () => openSession({ ptyId: item.ptyId || "", runId: item.runId || "" }),
    },
    el(
      "div",
      { class: "row session-main" },
      el("span", { class: `px ${item.state}`, "aria-hidden": "true" }),
      el("div", { class: "grow title truncate" }, item.title),
      el("span", { class: `pill ${item.state}` }, stateLabel(item.state)),
    ),
    item.doing ? el("div", { class: "small session-sub" }, doingText(item.doing)) : null,
    el("div", { class: "small muted session-sub" }, [item.detail, ago(item.endedAt || item.startedAt), item.changes].filter(Boolean).join(" · ")),
    item.alsoHere?.length ? el("div", { class: "small faint session-also" }, t("phone.alsoHere", { names: item.alsoHere.join(", ") })) : null,
  );
}

/** @param {number | null | undefined} percent */
function level(percent) {
  if (percent === null || percent === undefined || percent < 80) return "quiet";
  return percent < 100 ? "warm" : "full";
}

/** @param {PlanSummary} summary */
function plansCard(summary) {
  const now = Date.now();
  const open = plansOpen();
  const toggle = el(
    "button",
    {
      class: "icon-btn plans-toggle",
      type: "button",
      "aria-expanded": String(open),
      "aria-label": open ? t("phone.plansHide") : t("phone.plansShow"),
      onclick: () => {
        const next = !plansOpen();
        localStorage.setItem(PLANS_KEY, next ? "1" : "0");
        const card = toggle.closest(".plans");
        if (card) card.classList.toggle("collapsed", !next);
        toggle.setAttribute("aria-expanded", String(next));
        toggle.setAttribute("aria-label", next ? t("phone.plansHide") : t("phone.plansShow"));
      },
    },
    icon("chevronDown", 16),
  );
  const peak = summary.providers.reduce((max, p) => (typeof p.percent === "number" && p.percent > max ? p.percent : max), 0);
  return el(
    "article",
    { class: open ? "card plans" : "card plans collapsed" },
    el(
      "div",
      { class: "row plans-head" },
      el("div", { class: "grow title" }, t("plans.title")),
      !open && peak > 0 ? el("span", { class: `small faint mono` }, `${Math.round(peak)}%`) : null,
      toggle,
    ),
    summary.providers.map((provider) => {
      const name = PLAN_NAMES[provider.id] || provider.id;
      let sub;
      if (provider.problem) sub = t(`plans.problem.${provider.problem}`, { cli: name });
      else if (provider.percent === null) sub = t("plans.asking");
      else {
        const bits = [];
        if (provider.resetsAt && Date.parse(provider.resetsAt) > now) bits.push(t("plans.resetsIn", { time: span(Date.parse(provider.resetsAt) - now) }));
        if (provider.fullAt && Date.parse(provider.fullAt) > now) bits.push(t("plans.fullIn", { time: span(Date.parse(provider.fullAt) - now) }));
        sub = bits.join(" · ");
      }
      const only = provider.windows.length === 1 && provider.windows[0].name === provider.limiter && provider.windows[0].percent === provider.percent;
      const rows = only ? [] : provider.windows;
      const credits = /** @type {number} */ (provider.credits) > 0
        ? t("plans.credits", { amount: new Intl.NumberFormat(language, { style: "currency", currency: "USD" }).format(/** @type {number} */ (provider.credits)) })
        : "";
      return el(
        "div",
        { class: `plan ${level(provider.percent)}${provider.problem ? " stale" : ""}` },
        el(
          "div",
          { class: "row" },
          planMark(provider.id),
          el("span", { class: "grow title" }, name, provider.limiter && rows.length ? el("span", { class: "faint" }, ` · ${provider.limiter}`) : null),
          el("b", { class: provider.percent === null ? "plan-pct none" : "plan-pct" }, provider.percent === null ? "—" : `${Math.round(provider.percent)}%`),
        ),
        provider.percent === null ? null : bar(provider.percent, "plan-bar"),
        sub ? el("div", { class: "small muted" }, sub) : null,
        rows.map((win) =>
          el("div", { class: `plan-window ${level(win.percent)}` }, el("span", { class: "small" }, win.name), bar(win.percent, "plan-track"), el("span", { class: "small" }, `${Math.round(win.percent)}%`)),
        ),
        credits ? el("div", { class: "small faint" }, credits) : null,
      );
    }),
  );
}
