// @ts-check
// Starting someone in a workspace, and one session close up: maximized terminal viewport,
// floating jump-to-bottom control, clean choice cards, compact key bar, and sleek composer.

import { call, post, withBusy } from "./api.js";
import { confirmDialog, el } from "./dom.js";
import { icon } from "./nav.js";
import { setView } from "./pages.js";
import { parts, state } from "./state.js";
import { doingText, stateLabel, t } from "./words.js";

/** @typedef {import("./state.js").SessionQuery} SessionQuery */
/** @typedef {import("./state.js").View} View */

/** @type {View} */
let sessionBack = "desk";
let launchWorkspace = "";
/** @type {HTMLButtonElement | null} */
let sessionDiffBtn = null;
/** @type {HTMLPreElement | null} */
let sessionDiffPre = null;
let sessionDiffRunId = "";
let sessionDiffOpen = false;

/** @param {SessionQuery} query */
export function openSession(query) {
  state.sessionQuery = query;
  state.session = null;
  sessionBack = state.view === "maestro" ? "maestro" : "desk";
  setView(query.ptyId || query.runId ? "session" : sessionBack);
}

/** @param {string} workspaceId */
export function openLaunch(workspaceId) {
  launchWorkspace = workspaceId;
  setView("launch");
}

function launchChoices() {
  const agents = (state.desk?.agents ?? []).filter((agent) => agent.workspaceIds.includes(launchWorkspace));
  const engines = state.desk?.engines ?? [];
  return { agents, engines };
}

export function launchPage() {
  const workspace = (state.desk?.workspaces ?? []).find((item) => item.id === launchWorkspace);
  const { agents, engines } = launchChoices();
  const back = el("button", { class: "back", type: "button", onclick: () => setView("desk") }, t("phone.back"));
  const top = el("div", { class: "top" }, back, el("h1", { class: "grow" }, workspace?.name || t("phone.start")));
  if (!agents.length && !engines.length) {
    return el("section", {}, top, el("div", { class: "card empty-card" }, el("p", { class: "small muted" }, t("phone.nobodyHere"))));
  }
  const select = el(
    "select",
    { id: "who" },
    agents.length ? el("optgroup", { label: t("phone.agents") }, agents.map((agent) => el("option", { value: `agent:${agent.id}` }, `${agent.name}${agent.engine ? ` · ${agent.engine}` : ""}`))) : null,
    engines.length ? el("optgroup", { label: t("phone.clis") }, engines.map((engine) => el("option", { value: `engine:${engine.id}` }, engine.label))) : null,
  );
  const modelInput = /** @type {HTMLInputElement} */ (el("input", { id: "launch-model", type: "text", placeholder: t("phone.modelPlaceholder") }));
  const effortSelect = /** @type {HTMLSelectElement} */ (
    el(
      "select",
      { id: "launch-effort" },
      el("option", { value: "" }, t("phone.effortDefault")),
      el("option", { value: "low" }, "low"),
      el("option", { value: "medium" }, "medium"),
      el("option", { value: "high" }, "high"),
      el("option", { value: "max" }, "max"),
    )
  );
  const copyCheck = /** @type {HTMLInputElement} */ (el("input", { id: "launch-copy", type: "checkbox" }));
  const autoReplyCheck = /** @type {HTMLInputElement} */ (el("input", { id: "launch-autoreply", type: "checkbox" }));
  const prompt = el("textarea", { id: "prompt", placeholder: t("phone.firstPromptHint") });
  parts.prompt = prompt;
  parts.start = el(
    "button",
    {
      class: "btn",
      type: "button",
      onclick: () =>
        void startAgent(select.value, prompt, {
          model: modelInput.value.trim(),
          effort: effortSelect.value,
          copy: copyCheck.checked,
          autoReply: autoReplyCheck.checked,
        }),
    },
    t("phone.start"),
  );
  return el(
    "section",
    { class: "fit launch-view" },
    top,
    agents.length ? null : el("p", { class: "small faint" }, t("phone.cliOnly")),
    el(
      "div",
      { class: "card stack composer" },
      el("label", {}, t("phone.who"), select),
      el("label", {}, t("phone.model"), modelInput),
      el("label", {}, t("phone.effort"), effortSelect),
      el("label", { class: "row" }, copyCheck, el("span", { class: "small" }, t("phone.isolatedCopy"))),
      el("label", { class: "row" }, autoReplyCheck, el("span", { class: "small" }, t("phone.autoReplyEnable"))),
      el("label", {}, t("phone.firstPrompt"), prompt),
      parts.start,
    ),
  );
}

export function updateLaunch() {
  if (!parts.start) return;
  parts.start.disabled = state.busy;
  parts.start.textContent = state.busy ? t("phone.starting") : t("phone.start");
}

/**
 * @param {string} choice
 * @param {HTMLTextAreaElement} box
 * @param {{ model?: string, effort?: string, copy?: boolean, autoReply?: boolean }} [opts]
 */
async function startAgent(choice, box, opts = {}) {
  const [kind, id] = [choice.slice(0, choice.indexOf(":")), choice.slice(choice.indexOf(":") + 1)];
  if (!id) return;
  const result = await withBusy(() =>
    post("/api/launch", {
      workspaceId: launchWorkspace,
      agentId: kind === "agent" ? id : "",
      engineId: kind === "engine" ? id : "",
      prompt: box.value,
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...(opts.copy ? { copy: true } : {}),
      ...(opts.autoReply ? { autoReply: true } : {}),
    }),
  );
  if (result) openSession({ ptyId: result.ptyId || "", runId: result.runId || "" });
}

export function sessionPage() {
  parts.title = el("h1", { class: "grow" }, t("phone.session"));
  parts.px = el("span", { class: "px", hidden: true, "aria-hidden": "true" });
  parts.pill = el("span", { class: "pill", hidden: true });
  parts.meta = el("p", { class: "small muted session-topbar-meta", hidden: true });
  parts.screen = el("pre", { class: "screen" }, t("phone.loading"));
  parts.stick = true;
  const jumpBtn = el(
    "button",
    {
      class: "jump-bottom",
      type: "button",
      hidden: true,
      "aria-label": t("phone.jumpBottom"),
      title: t("phone.jumpBottom"),
      onclick: () => {
        parts.stick = true;
        parts.screen.scrollTop = parts.screen.scrollHeight;
        jumpBtn.hidden = true;
      },
    },
    icon("arrowDown", 16),
  );
  parts.prompt = el("textarea", { id: "prompt", rows: "1", placeholder: t("phone.next") });
  parts.send = el(
    "button",
    { class: "btn send-btn", type: "button", onclick: () => void sendText(parts.prompt.value) },
    t("phone.send"),
  );
  sessionDiffOpen = false;
  sessionDiffRunId = "";
  sessionDiffPre = /** @type {HTMLPreElement} */ (el("pre", { class: "screen", hidden: true }));
  sessionDiffBtn = /** @type {HTMLButtonElement} */ (
    el(
      "button",
      {
        class: "ghost small-btn",
        type: "button",
        hidden: true,
        onclick: () => void toggleSessionDiff(),
      },
      t("phone.viewDiff"),
    )
  );
  parts.stop = el(
    "button",
    { class: "ghost danger small-btn", type: "button", hidden: true, onclick: () => void stopSession() },
    t("phone.stop"),
  );
  parts.choices = el("div", { class: "card stack choices", hidden: true });
  parts.choicesKey = null;
  parts.keys = el(
    "div",
    { class: "keys", hidden: true, role: "group", "aria-label": t("phone.keys") },
    KEY_ROW.map(([key, label, name]) => el("button", { class: "ghost key", type: "button", "data-key": key, "aria-label": t(name), onclick: () => void pressKey(key) }, label)),
  );
  const screenNode = parts.screen;
  screenNode.addEventListener("scroll", () => {
    if (parts.screen !== screenNode) return;
    parts.stick = screenNode.scrollHeight - screenNode.scrollTop - screenNode.clientHeight < 28;
    jumpBtn.hidden = parts.stick;
  });
  return el(
    "section",
    { class: "fit session-view" },
    el(
      "div",
      { class: "top session-top" },
      el("button", { class: "back", type: "button", onclick: () => { state.session = null; setView(sessionBack); } }, t("phone.back")),
      el("div", { class: "session-head-copy grow" }, parts.title, parts.meta),
      parts.px,
      parts.pill,
      sessionDiffBtn,
      parts.stop,
    ),
    sessionDiffPre,
    el("div", { class: "screen-wrap" }, parts.screen, jumpBtn),
    parts.choices,
    parts.keys,
    el("div", { class: "composer session-composer" }, parts.prompt, parts.send),
  );
}

export function updateSession() {
  parts.send.disabled = state.busy || !state.session?.canSend;
  parts.send.textContent = state.busy ? t("phone.sending") : t("phone.send");
  if (!state.session) return;
  parts.title.textContent = state.session.title;
  parts.px.hidden = false;
  parts.px.className = `px ${state.session.state}`;
  parts.pill.hidden = false;
  parts.pill.className = `pill ${state.session.state}`;
  parts.pill.textContent = stateLabel(state.session.state);
  parts.screen.className = `screen ${state.session.state}`;
  const meta = [doingText(state.session.doing), state.session.detail, state.session.changes].filter(Boolean).join(" · ");
  parts.meta.hidden = !meta;
  parts.meta.textContent = meta;
  parts.prompt.placeholder = state.session.state === "done" ? t("phone.nextDone") : t("phone.next");
  parts.stop.hidden = !state.session.stop;
  parts.stop.disabled = state.busy;
  parts.stop.textContent = state.session.stop === "interrupt" ? t("phone.interrupt") : t("phone.stop");
  if (sessionDiffBtn && sessionDiffPre) {
    const runId = state.session.runId || "";
    if (runId !== sessionDiffRunId) {
      sessionDiffRunId = runId;
      sessionDiffOpen = false;
      sessionDiffPre.hidden = true;
      sessionDiffPre.textContent = "";
    }
    sessionDiffBtn.hidden = !runId;
    sessionDiffBtn.textContent = sessionDiffOpen ? t("phone.hideDiff") : t("phone.viewDiff");
  }
  parts.keys.hidden = !state.session.keys || !state.session.ptyId;
  for (const button of parts.keys.querySelectorAll("button")) button.disabled = state.busy;
  showChoices(state.session.ptyId ? (state.session.choices ?? []) : []);
  const screen = state.session.screen || t("phone.emptyScreen");
  if (parts.screen.textContent !== screen) {
    parts.screen.textContent = screen;
    if (parts.stick) parts.screen.scrollTop = parts.screen.scrollHeight;
  }
}

/**
 * Sends the next instruction, and clears the box it came from once it has gone through.
 * @param {string} text
 */
async function sendText(text) {
  const words = text.trim();
  if (!words || !state.session) return;
  // By the time the computer answers, another page (another session) may be on show: the answer is only this one's.
  const from = parts;
  const asked = state.sessionQuery;
  let force = false;
  // One that only waits for another CLI's answer takes it; the computer says when it is in a turn after all.
  if (state.session.state === "working" && state.session.doing?.kind !== "waitsFor") {
    if (!window.confirm(t("phone.sendAnyway"))) return;
    force = true;
  }
  const query = { ptyId: state.session.ptyId || "", runId: state.session.runId || "" };
  const sent = await withBusy(async () => {
    let result;
    try {
      result = await post("/api/send", { ...query, text: words, force });
    } catch (err) {
      // It started working again between the last look and the send.
      if (!err.working) throw err;
      if (!window.confirm(t("phone.sendAnyway"))) return false;
      result = await post("/api/send", { ...query, text: words, force: true });
    }
    if (state.sessionQuery === asked) state.sessionQuery = { ptyId: result.ptyId || "", runId: result.runId || query.runId };
    from.stick = true;
    return true;
  });
  if (sent) from.prompt.value = "";
}

/** @type {Array<[string, string, string]>} */
const KEY_ROW = [
  ["up", "↑", "phone.key.up"],
  ["down", "↓", "phone.key.down"],
  ["enter", "↵", "phone.key.enter"],
  ["esc", "Esc", "phone.key.esc"],
  ["tab", "Tab", "phone.key.tab"],
];

/** @param {Array<{ key: string, label: string }>} choices */
function showChoices(choices) {
  const key = JSON.stringify(choices);
  if (key !== parts.choicesKey) {
    parts.choicesKey = key;
    parts.choices.replaceChildren(
      el("p", { class: "small muted" }, t("phone.choicesLead")),
      ...choices.map((choice) =>
        el(
          "button",
          { class: "ghost choice", type: "button", "data-key": choice.key, onclick: () => void pressKey(choice.key) },
          el("span", { class: "choice-key" }, /^[1-9]$/.test(choice.key) ? choice.key : choice.key.toUpperCase()),
          el("span", { class: "choice-label" }, choice.label || t(choice.key === "y" ? "phone.key.yes" : "phone.key.no")),
        ),
      ),
    );
  }
  parts.choices.hidden = !choices.length;
  for (const button of parts.choices.querySelectorAll("button")) button.disabled = state.busy;
}

/** @param {string} key */
async function pressKey(key) {
  const ptyId = state.session?.ptyId;
  if (!ptyId) return;
  parts.stick = true;
  await withBusy(() => post("/api/key", { ptyId, key }));
}

async function stopSession() {
  if (!state.session?.ptyId) return;
  const isInterrupt = state.session.stop === "interrupt";
  const ok = await confirmDialog({
    title: isInterrupt ? t("phone.interrupt") : t("phone.stop"),
    message: isInterrupt ? t("phone.askInterrupt") : t("phone.askStop"),
    confirmLabel: isInterrupt ? t("phone.interrupt") : t("phone.stop"),
    danger: true,
  });
  if (!ok) return;
  const ptyId = state.session.ptyId;
  await withBusy(() => post("/api/stop", { ptyId }));
}

async function toggleSessionDiff() {
  const runId = state.session?.runId;
  if (!runId || !sessionDiffBtn || !sessionDiffPre) return;
  if (sessionDiffOpen) {
    sessionDiffOpen = false;
    sessionDiffPre.hidden = true;
    sessionDiffBtn.textContent = t("phone.viewDiff");
    return;
  }
  const pre = sessionDiffPre;
  const btn = sessionDiffBtn;
  sessionDiffOpen = true;
  pre.hidden = false;
  pre.textContent = t("phone.loading");
  btn.textContent = t("phone.hideDiff");
  try {
    const diff = await call(`/api/diff?kind=run&id=${encodeURIComponent(runId)}`);
    if (!sessionDiffOpen || sessionDiffRunId !== runId) return;
    pre.textContent = diff?.patch?.trim() ? diff.patch : t("phone.noDiff");
  } catch (err) {
    if (!sessionDiffOpen || sessionDiffRunId !== runId) return;
    pre.textContent = err instanceof Error ? err.message : t("phone.error.failed");
  }
}
