// @ts-check
// Starting someone in a workspace, and one session close up: its screen, the next instruction,
// and Stop.

import { post, withBusy } from "./api.js";
import { el } from "./dom.js";
import { setView } from "./pages.js";
import { parts, state } from "./state.js";
import { stateLabel, t } from "./words.js";

/** @typedef {import("./state.js").SessionQuery} SessionQuery */
/** @typedef {import("./state.js").View} View */

/** Where a session's Back goes: the desk, or the Orchestrator it was opened from. @type {View} */
let sessionBack = "desk";
let launchWorkspace = "";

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

/** Agents allowed in the workspace, then each CLI on its own. Values are "agent:<id>" or "engine:<id>". */
function launchChoices() {
  const agents = (state.desk?.agents ?? []).filter((agent) => agent.workspaceIds.includes(launchWorkspace));
  const engines = state.desk?.engines ?? [];
  return { agents, engines };
}

export function launchPage() {
  const workspace = (state.desk?.workspaces ?? []).find((item) => item.id === launchWorkspace);
  const { agents, engines } = launchChoices();
  const back = el("button", { class: "back", type: "button", onclick: () => setView("desk") }, t("phone.back"));
  const top = el("div", { class: "top" }, back, el("h1", {}, workspace?.name || t("phone.start")));
  if (!agents.length && !engines.length) {
    return el("section", {}, top, el("div", { class: "card muted" }, t("phone.nobodyHere")));
  }
  const select = el(
    "select",
    { id: "who" },
    agents.length ? el("optgroup", { label: t("phone.agents") }, agents.map((agent) => el("option", { value: `agent:${agent.id}` }, `${agent.name}${agent.engine ? ` · ${agent.engine}` : ""}`))) : null,
    engines.length ? el("optgroup", { label: t("phone.clis") }, engines.map((engine) => el("option", { value: `engine:${engine.id}` }, engine.label))) : null,
  );
  const prompt = el("textarea", { id: "prompt", placeholder: t("phone.firstPromptHint") });
  parts.prompt = prompt;
  parts.start = el("button", { class: "btn", type: "button", onclick: () => void startAgent(select.value, prompt) }, t("phone.start"));
  return el(
    "section",
    { class: "fit" },
    top,
    agents.length ? null : el("p", { class: "small faint" }, t("phone.cliOnly")),
    el("div", { class: "card stack composer" }, el("label", {}, t("phone.who"), select), el("label", {}, t("phone.firstPrompt"), prompt), parts.start),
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
 */
async function startAgent(choice, box) {
  const [kind, id] = [choice.slice(0, choice.indexOf(":")), choice.slice(choice.indexOf(":") + 1)];
  if (!id) return;
  const result = await withBusy(() =>
    post("/api/launch", {
      workspaceId: launchWorkspace,
      agentId: kind === "agent" ? id : "",
      engineId: kind === "engine" ? id : "",
      prompt: box.value,
    }),
  );
  if (result) openSession({ ptyId: result.ptyId || "", runId: result.runId || "" });
}

export function sessionPage() {
  parts.title = el("h1", { class: "grow" }, t("phone.session"));
  parts.px = el("span", { class: "px", hidden: true, "aria-hidden": "true" });
  parts.pill = el("span", { class: "pill", hidden: true });
  parts.meta = el("p", { class: "small muted", hidden: true });
  parts.screen = el("pre", { class: "screen" }, t("phone.loading"));
  parts.stick = true;
  parts.prompt = el("textarea", { id: "prompt", placeholder: t("phone.next") });
  parts.send = el("button", { class: "btn", type: "button", onclick: () => void sendText(parts.prompt.value) }, t("phone.send"));
  parts.stop = el("button", { class: "ghost", type: "button", hidden: true, onclick: () => void stopSession() }, t("phone.stop"));
  parts.choices = el("div", { class: "card stack choices", hidden: true });
  parts.choicesKey = null;
  parts.keys = el(
    "div",
    { class: "keys", hidden: true, role: "group", "aria-label": t("phone.keys") },
    KEY_ROW.map(([key, label, name]) => el("button", { class: "ghost key", type: "button", "data-key": key, "aria-label": t(name), onclick: () => void pressKey(key) }, label)),
  );
  // Follow the end of the screen unless the person scrolled up to read.
  parts.screen.addEventListener("scroll", () => {
    const pre = parts.screen;
    parts.stick = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
  });
  return el(
    "section",
    { class: "fit" },
    el("div", { class: "top" }, el("button", { class: "back", type: "button", onclick: () => { state.session = null; setView(sessionBack); } }, t("phone.back")), parts.title, parts.px, parts.pill),
    parts.meta,
    parts.screen,
    parts.choices,
    parts.keys,
    el("div", { class: "card stack composer" }, parts.prompt, el("div", { class: "actions" }, parts.send, parts.stop)),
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
  const meta = [state.session.detail, state.session.changes].filter(Boolean).join(" · ");
  parts.meta.hidden = !meta;
  parts.meta.textContent = meta;
  parts.prompt.placeholder = state.session.state === "done" ? t("phone.nextDone") : t("phone.next");
  parts.stop.hidden = !state.session.stop;
  parts.stop.disabled = state.busy;
  parts.stop.textContent = state.session.stop === "interrupt" ? t("phone.interrupt") : t("phone.stop");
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
  if (state.session.state === "working") {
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

/** The keys under a live CLI's screen: what it is, what the button shows, and its name for a screen reader. @type {Array<[string, string, string]>} */
const KEY_ROW = [
  ["up", "↑", "phone.key.up"],
  ["down", "↓", "phone.key.down"],
  ["enter", "Enter", "phone.key.enter"],
  ["esc", "Esc", "phone.key.esc"],
  ["tab", "Tab", "phone.key.tab"],
];

/**
 * What the CLI is asking, as one button per answer: tapping one is pressing its number (or y/n) at the computer.
 * Rebuilt only when the answers change, so a poll doesn't take a button from under a finger.
 * @param {Array<{ key: string, label: string }>} choices
 */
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

/**
 * A key pressed in the CLI's terminal, as at the computer: an answer to its menu, or Enter, Esc, an arrow.
 * @param {string} key
 */
async function pressKey(key) {
  const ptyId = state.session?.ptyId;
  if (!ptyId) return;
  parts.stick = true;
  await withBusy(() => post("/api/key", { ptyId, key }));
}

async function stopSession() {
  if (!state.session?.ptyId) return;
  const ask = state.session.stop === "interrupt" ? t("phone.askInterrupt") : t("phone.askStop");
  if (!window.confirm(ask)) return;
  const ptyId = state.session.ptyId;
  await withBusy(() => post("/api/stop", { ptyId }));
}
