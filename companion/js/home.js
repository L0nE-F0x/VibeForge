// @ts-check
// Onboarding pairing screen and the Settings & Hub tab (view key "home"): active computer,
// preferences, How it works, Forget this phone, and About with ApexForge credit.

import { linkCode } from "./address.js";
import { checkCode, clientVersion, forget, keyFrom, reloadApp, withBusy } from "./api.js";
import { wordmark } from "./art.js";
import { forgetSeen } from "./buzz.js";
import { computerChip, severalComputers } from "./computers.js";
import { codeField, confirmDialog, el, sheet } from "./dom.js";
import { icon } from "./nav.js";
import { followLink, setView, update } from "./pages.js";
import { canScreen, openScreen } from "./screen.js";
import { BUZZ_KEY, buzzShownOn, COMPUTER_KEY, computerLabel, computers, PLANS_KEY, parts, plansOpen, saveComputer, state, TEXT_KEY, TUCK_KEY, textLarge, tuckFinished } from "./state.js";
import { t } from "./words.js";

const APEXFORGE = "https://ame-apexforge.org/";

/** The computer on show, as this phone keeps it. */
function shownComputer() {
  return computers().find((item) => item.url === state.base) ?? computers()[0];
}

export function pairPage() {
  const code = codeField("code", () => void pair(code.input.value));
  parts.pair = el("button", { class: "btn", type: "button", onclick: () => void pair(code.input.value) }, t("phone.continue"));
  const several = severalComputers();
  return el(
    "section",
    { class: "pair-view" },
    el(
      "div",
      { class: "pair-card" },
      el("div", { class: "brand" }, wordmark(), el("h1", {}, "VibeForge")),
      el("p", { class: "pair-kind" }, t("phone.homeKind")),
      several ? computerChip() : null,
      el("p", { class: "muted lede" }, several ? t("phone.pairLeadNamed", { name: computerLabel(shownComputer()) }) : t("phone.pairLead")),
      el("div", { class: "card stack" }, el("label", {}, t("phone.code"), code.node), parts.pair),
      el(
        "button",
        { class: "ghost pair-ramble-btn", type: "button", onclick: () => setView("rambles") },
        icon("rambles", 16),
        el("span", {}, t("phone.ramble.title")),
      ),
    ),
  );
}

/**
 * The link Settings → Phone shows, and draws as a QR code, carries the pairing code: a phone that
 * opens it is paired with the computer the link is for, with nothing to type.
 */
export async function pairFromLink() {
  const code = linkCode(window.location.hash);
  if (!code) return;
  window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
  const home = computers()[0];
  let key = code;
  try {
    const answer = await checkCode(code, "");
    key = keyFrom(answer, code);
    saveComputer({ ...home, token: key, name: typeof answer.computer === "string" && answer.computer ? answer.computer : home.name });
  } catch {
    return;
  }
  localStorage.setItem(COMPUTER_KEY, "");
  state.base = "";
  state.token = key;
  state.view = "home";
}

/** @param {string} code */
async function pair(code) {
  const given = code.trim();
  state.busy = true;
  state.error = "";
  update();
  try {
    const answer = await checkCode(given);
    const shown = shownComputer();
    const key = keyFrom(answer, given);
    saveComputer({ ...shown, token: key, name: typeof answer.computer === "string" && answer.computer ? answer.computer : shown.name });
    state.token = key;
    state.busy = false;
    forgetSeen();
    setView(followLink() ? state.view : "home");
  } catch (err) {
    state.error = err.message;
    state.busy = false;
    update();
  }
}

/**
 * @param {HTMLElement} button
 * @param {boolean} on
 */
function paintSwitch(button, on) {
  button.classList.toggle("on", on);
  button.setAttribute("aria-checked", on ? "true" : "false");
}

/**
 * @param {string} label
 * @param {string} hint
 * @param {boolean} on
 * @param {(next: boolean, button: HTMLButtonElement) => unknown} change
 */
function prefSwitch(label, hint, on, change) {
  const button = el(
    "button",
    {
      class: on ? "switch on" : "switch",
      type: "button",
      role: "switch",
      "aria-checked": on ? "true" : "false",
    },
    el("span", { class: "copy" }, el("span", { class: "label" }, label), hint ? el("span", { class: "hint" }, hint) : null),
    el("span", { class: "knob", "aria-hidden": "true" }),
  );
  button.addEventListener("click", () => {
    const next = button.getAttribute("aria-checked") !== "true";
    void change(next, button);
  });
  return button;
}

let askingBuzz = false;

/**
 * @param {boolean} want
 * @param {HTMLButtonElement} button
 */
async function onBuzz(want, button) {
  if (askingBuzz) return;
  if (!want) {
    localStorage.setItem(BUZZ_KEY, "0");
    paintSwitch(button, false);
    return;
  }
  if (typeof Notification === "undefined") return;
  askingBuzz = true;
  try {
    let permission = Notification.permission;
    if (permission === "default") permission = await Notification.requestPermission();
    const granted = permission === "granted";
    localStorage.setItem(BUZZ_KEY, granted ? "1" : "0");
    paintSwitch(button, granted);
    if (parts.buzzNote) parts.buzzNote.hidden = permission !== "denied";
  } finally {
    askingBuzz = false;
  }
}

function howSheet() {
  return sheet(
    t("phone.homeHowTitle"),
    el(
      "div",
      { class: "card stack" },
      el("p", { class: "muted lede" }, t("phone.homeLead")),
      el("p", { class: "how" }, t("phone.homeHow")),
      el("p", { class: "how" }, t("phone.homeHowMaestro")),
      el("p", { class: "small muted reach" }, t("phone.homeReach")),
      el("p", { class: "small faint home-return" }, t("phone.homeReturn")),
    ),
  );
}

/** Full-screen centered Home landing screen shown before entering the 4-tab companion workspace. */
export function homePage() {
  const how = howSheet();
  parts.homeScreen = el(
    "button",
    {
      class: "ghost home-action home-screen-btn",
      type: "button",
      hidden: !canScreen(),
      onclick: () => openScreen(),
    },
    icon("monitor", 16),
    el("span", {}, t("phone.screen.title")),
  );
  return el(
    "section",
    { class: "home-landing" },
    el(
      "div",
      { class: "home-hero" },
      el("div", { class: "brand" }, wordmark(), el("h1", {}, "VibeForge")),
      el("p", { class: "home-kind" }, t("phone.homeKind")),
      el("p", { class: "muted home-blurb" }, t("phone.homeBlurb")),
      computerChip(),
      el(
        "div",
        { class: "home-actions" },
        el("button", { class: "btn home-enter", type: "button", onclick: () => setView("desk") }, t("phone.homeEnter")),
        parts.homeScreen,
        el(
          "button",
          { class: "ghost home-action", type: "button", onclick: () => setView("rambles") },
          icon("rambles", 16),
          el("span", {}, t("phone.ramble.title")),
        ),
        el(
          "div",
          { class: "home-secondary-row" },
          el("button", { class: "ghost home-action", type: "button", onclick: () => how.open() }, t("phone.homeHowTitle")),
          el(
            "button",
            { class: "ghost home-action", type: "button", onclick: () => setView("settings") },
            icon("settings", 15),
            el("span", {}, t("phone.homeSettings")),
          ),
        ),
      ),
    ),
    how,
  );
}

export function updateHome() {
  if (parts.homeScreen) parts.homeScreen.hidden = !canScreen();
}

/** Settings tab (fourth bottom navigation item): computer switcher, preferences, reload, forget, about. */
export function settingsPage() {
  const blocked = typeof Notification !== "undefined" && Notification.permission === "denied";
  parts.buzzNote = el("p", { class: "small faint home-note", hidden: !blocked }, t("phone.homeBuzzBlocked"));
  const how = howSheet();
  const [before, after = ""] = t("phone.credit").split("{name}");

  return el(
    "section",
    { class: "settings-view" },
    el("div", { class: "top" }, el("h1", { class: "grow" }, t("phone.homeSettings"))),
    el(
      "div",
      { class: "settings-scroll" },
      el("div", { class: "section-label" }, t("phone.computers")),
      computerChip(),
      el("div", { class: "section-label" }, t("phone.homeSettings")),
      el(
        "article",
        { class: "card home-settings" },
        prefSwitch(t("phone.homeBuzz"), t("phone.homeBuzzHint"), buzzShownOn(), onBuzz),
        parts.buzzNote,
        prefSwitch(t("phone.homePlans"), t("phone.homePlansHint"), plansOpen(), (on, button) => {
          localStorage.setItem(PLANS_KEY, on ? "1" : "0");
          paintSwitch(button, on);
        }),
        prefSwitch(t("phone.homeTuck"), t("phone.homeTuckHint"), tuckFinished(), (on, button) => {
          localStorage.setItem(TUCK_KEY, on ? "1" : "0");
          paintSwitch(button, on);
        }),
        prefSwitch(t("phone.homeText"), "", textLarge(), (on, button) => {
          localStorage.setItem(TEXT_KEY, on ? "1" : "0");
          document.documentElement.classList.toggle("large", on);
          paintSwitch(button, on);
        }),
      ),
      el(
        "button",
        { class: "card list-row-btn", type: "button", onclick: () => how.open() },
        el("span", { class: "grow title" }, t("phone.homeHowTitle")),
        icon("chevron", 16),
      ),
      el("div", { class: "section-label" }, t("phone.about")),
      el(
        "div",
        { class: "card home-forget home-reload" },
        el("div", { class: "home-reload-head" }, el("span", { class: "title" }, t("phone.reloadApp")), el("span", { class: "small faint mono" }, `v${clientVersion()}`)),
        el("p", { class: "small muted" }, t("phone.reloadAppHint")),
        el(
          "button",
          {
            class: "ghost",
            type: "button",
            onclick: (event) => {
              const btn = /** @type {HTMLButtonElement} */ (event.currentTarget);
              btn.disabled = true;
              void withBusy(() => reloadApp()).finally(() => {
                btn.disabled = false;
              });
            },
          },
          icon("refresh", 15),
          t("phone.reloadApp"),
        ),
      ),
      el(
        "div",
        { class: "card home-forget" },
        el("p", { class: "small muted" }, t("phone.forgetHint")),
        el(
          "button",
          {
            class: "ghost danger",
            type: "button",
            onclick: () => {
              void confirmDialog({
                title: t("phone.forget"),
                message: t("phone.forgetConfirm"),
                confirmLabel: t("phone.forget"),
                danger: true,
              }).then((ok) => {
                if (ok) forget();
              });
            },
          },
          t("phone.forget"),
        ),
      ),
      el(
        "div",
        { class: "about-brand" },
        el("div", { class: "brand" }, wordmark()),
        el("p", { class: "small muted" }, t("phone.homeBlurb")),
        el("p", { class: "credit" }, before, el("a", { href: APEXFORGE, target: "_blank", rel: "noopener noreferrer" }, "ApexForge"), after),
      ),
    ),
    how,
  );
}
