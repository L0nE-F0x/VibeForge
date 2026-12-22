// @ts-check
// The phone buzzes when someone on the computer starts waiting, asks something, or finishes.

import { buzzWanted } from "./state.js";
import { doingText, t } from "./words.js";

/** @typedef {import("./state.js").DeskPayload} DeskPayload */
/** @typedef {import("./state.js").DeskSession} DeskSession */

/** @type {Map<string, DeskSession>} */
let known = new Map();
/** The questions that waited at the last look. @type {Set<string>} */
let asked = new Set();
/** What waited on Viby's watch then, by when it came up. @type {Set<number>} */
let needed = new Set();
let primed = false;

/**
 * @param {string} body
 * @param {{ key: string, ptyId?: string, runId?: string, view?: string }} data What a tap on it opens.
 */
async function buzz(body, data) {
  if (!buzzWanted()) return;
  if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
  const note = { body, tag: data.key, renotify: true, data };
  try {
    const ready = navigator.serviceWorker && (await navigator.serviceWorker.ready);
    if (ready) await ready.showNotification("VibeForge", note);
    else new Notification("VibeForge", note);
  } catch {
    /* a missed buzz is not a failed send */
  }
}

/** @param {DeskSession} item */
const asks = (item) => item.doing?.kind === "waitsFor" || item.doing?.kind === "ring";

/** @param {DeskSession} item */
function buzzWaiting(item) {
  const left = item.doing?.kind === "background";
  return left ? `${t("notify.turnOver", { label: item.title })} · ${doingText(item.doing)}` : t("phone.buzzWaiting", { name: item.title });
}

/** @param {DeskPayload} payload */
export function watch(payload) {
  const next = new Map();
  const nextPtys = new Set();
  for (const workspace of payload.workspaces) {
    for (const item of workspace.sessions) {
      const key = item.runId || item.ptyId;
      if (!key) continue;
      next.set(key, item);
      if (item.ptyId) nextPtys.add(item.ptyId);
      const previous = known.get(key) || (item.ptyId ? known.get(item.ptyId) : undefined);
      if (!primed || !previous || previous.state === item.state) continue;
      if (item.state === "waiting" && previous.state === "working") {
        // The answer it waited for is there, and it goes on with that in a moment: the next look tells.
        if (asks(previous) && !asks(item)) next.set(key, { ...item, state: previous.state });
        else void buzz(buzzWaiting(item), { key, ptyId: item.ptyId || "", runId: item.runId || "" });
      }
      if (item.state === "done") void buzz(`${t("phone.buzzFinished", { name: item.title })}${item.changes ? ` · ${item.changes}` : ""}`, { key, ptyId: "", runId: item.runId || "" });
    }
  }
  if (primed) {
    for (const [key, previous] of known) {
      if (next.has(key) || (previous.ptyId && nextPtys.has(previous.ptyId)) || previous.state === "done") continue;
      void buzz(t("phone.buzzFinished", { name: previous.title }), { key, ptyId: "", runId: previous.runId || "" });
    }
  }
  const questions = payload.questions ?? [];
  for (const { id, engine, workspace } of questions) {
    if (primed && !asked.has(id)) void buzz(t("orch.crew.question", { engine, workspace }), { key: id, view: "maestro" });
  }
  const needs = payload.needs ?? [];
  for (const { at, name } of needs) {
    // Who, and not what: a phone may lie where others see it.
    if (primed && !needed.has(at)) void buzz([t("phone.watch.buzz"), name].filter(Boolean).join(" · "), { key: `watch-${at}-${name}`, view: "maestro" });
  }
  known = next;
  asked = new Set(questions.map((question) => question.id));
  needed = new Set(needs.map((need) => need.at));
  primed = true;
}

/** A new pairing starts over: what is running already is not news. */
export function forgetSeen() {
  primed = false;
  known = new Map();
  asked = new Set();
  needed = new Set();
}
