// @ts-check
// The page's words in the phone's language, from the app's own catalogs (GET /api/text), and
// numbers, times and states said the way the desktop says them.

import { state } from "./state.js";

/** @type {Record<string, string>} */
export let words = {};
export let language = "en";
let loaded = false;

/** How long the page waits for its words before it shows itself with the ones below. */
const WORDS_TIMEOUT_MS = 8000;
/** The words as a computer last sent them, for a page that opens while none can be asked. */
const WORDS_KEY = "vibeforge-words";

/**
 * The words the first pages need, in English, for when the computer's don't arrive (a slow link, an
 * old computer): the page still reads, and the poll asks for the real ones again.
 * @type {Record<string, string>}
 */
const FALLBACK = {
  "phone.offline": "The computer is not serving the page.",
  "phone.timedOut": "The computer didn't answer in time. It may still be doing it: look before you try again.",
  "phone.pairLead": "Enter the pairing code from Settings → Phone on the computer.",
  "phone.pairLeadNamed": "Enter the pairing code from Settings → Phone on {name}.",
  "phone.computers": "Computers",
  "phone.back": "Back",
  "phone.code": "Pairing code",
  "phone.codeShow": "Show",
  "phone.codeHide": "Hide",
  "phone.continue": "Continue",
  "phone.codeWrong": "That code did not match.",
  "phone.error.failed": "Something went wrong.",
  "phone.credit": "Created by {name}",
  "phone.nav.label": "Main navigation",
  "phone.nav.desk": "Desk",
  "phone.nav.viby": "Viby",
  "phone.nav.rambles": "RambleVibes",
  "phone.nav.settings": "Settings",
  "phone.confirm": "Confirm",
  "phone.ramble.title": "RambleVibes",
  "phone.ramble.subtitle": "Record ideas offline. They sync to Viby when you reconnect.",
  "phone.ramble.voice": "Voice",
  "phone.ramble.text": "Text",
  "phone.ramble.record": "Record ramble",
  "phone.ramble.stop": "Stop & save",
  "phone.ramble.saveText": "Save ramble",
  "phone.ramble.textPlaceholder": "Jot down an idea, feature request, or client notes…",
  "phone.ramble.notePlaceholder": "Optional label (e.g. client meeting, new app)",
  "phone.ramble.targetHint": "Project hint",
  "phone.ramble.targetAuto": "Auto-detect from ramble",
  "phone.ramble.targetNew": "New project / workspace",
  "phone.ramble.settings": "RambleVibes settings",
  "phone.ramble.cli": "Distill with CLI",
  "phone.ramble.cliNone": "Connect once to load CLIs",
  "phone.ramble.model": "Model",
  "phone.ramble.modelDefault": "CLI default",
  "phone.ramble.modelCustom": "Custom model…",
  "phone.ramble.effort": "Effort",
  "phone.ramble.effortDefault": "Default",
  "phone.ramble.computer": "Target computer",
  "phone.ramble.autoSync": "Auto-process on reconnect",
  "phone.ramble.autoSyncHint": "Turn saved rambles into Viby prompts automatically once your computer answers.",
  "phone.ramble.keepAudio": "Keep audio after sending",
  "phone.ramble.keepAudioHint": "Leave recordings on this phone after they reach Viby.",
  "phone.ramble.processNow": "Process now",
  "phone.ramble.recordings": "Recordings",
  "phone.ramble.inbox": "Viby inbox",
  "phone.ramble.empty": "No rambles saved yet. Record a thought anytime — even offline.",
  "phone.ramble.inboxEmpty": "Nothing waiting in Viby's inbox.",
  "phone.ramble.offlineHint": "Offline — saved on this phone and queued for reconnect.",
  "phone.ramble.privacyNote": "Recordings stay on this phone until uploaded over your tailnet to your computer's local speech model and chosen signed-in CLI.",
  "phone.ramble.status.offline": "Saved offline",
  "phone.ramble.status.transcribing": "Transcribing…",
  "phone.ramble.status.distilling": "Distilling…",
  "phone.ramble.status.sent": "Sent to Viby",
  "phone.ramble.status.error": "Needs retry",
  "phone.ramble.retry": "Retry",
  "phone.ramble.redistill": "Re-distill",
  "phone.ramble.export": "Download WAV",
  "phone.ramble.play": "Play",
  "phone.ramble.pause": "Pause",
  "phone.ramble.transcript": "Original transcript",
  "phone.ramble.sendToViby": "Send to Viby",
  "phone.reloadApp": "Reload app",
  "phone.reloadAppHint": "Fetch the latest phone interface from your computer without losing your pairing.",
  "phone.screen.open": "Screen",
  "phone.screen.title": "Remote screen",
  "phone.screen.timedOut": "Timed out connecting to the screen. Check Tailscale and try again.",
  "phone.autoReplyOn": "Auto-reply on",
  "phone.autoReplyOff": "Auto-reply off",
  "phone.autoReplyEnable": "Enable auto-reply",
  "phone.autoReplyDisable": "Disable auto-reply",
  "orch.watched": "Watched",
  "orch.crew.auto": "Auto-reply",
  "orch.crew.pause": "Stop auto-reply",
  "orch.autoReplyTip": "Let Viby answer this CLI's questions automatically (independent of Watch).",
  "orch.objective.running": "In progress",
  "orch.objective.waiting": "Waiting for Go",
  "orch.objective.partial": "Partially complete",
  "orch.objective.blocked": "Needs your action",
  "orch.objective.completed": "Complete",
  "orch.objective.verified": "{count} verified",
  "orch.objective.started": "{count} running",
  "orch.objective.pending": "{count} left",
  "orch.objective.failed": "{count} failed",
  "orch.objective.blockedCount": "{count} blocked",
  "common.close": "Close",
  "common.cancel": "Cancel",
};

/** Whether the computer's words arrived. */
export function wordsLoaded() {
  return loaded;
}

/**
 * The words for the phone's language. Until they arrive, or if they can't, the English ones above
 * and the keys stand in. True once they are here.
 */
export async function loadWords() {
  const abort = new AbortController();
  const limit = window.setTimeout(() => abort.abort(), WORDS_TIMEOUT_MS);
  try {
    // From the computer on show: the one the page came from may be off, with the page out of the phone's own copy.
    const response = await fetch(`${state.base}/api/text`, { signal: abort.signal, cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    const body = await response.json();
    words = body.words || {};
    language = body.language || "en";
    document.documentElement.lang = language;
    loaded = true;
    try {
      localStorage.setItem(WORDS_KEY, JSON.stringify({ language, words }));
    } catch {
      // No room to keep them: the page asks again next time, as before.
    }
  } catch {
    if (!loaded) lastWords();
  } finally {
    window.clearTimeout(limit);
  }
  return loaded;
}

/**
 * The computer didn't send the page's words (it is off, and the page came from the phone's own
 * copy): the ones it sent last time stand in, and the English few when there are none.
 */
function lastWords() {
  words = { ...FALLBACK };
  try {
    const kept = JSON.parse(localStorage.getItem(WORDS_KEY) || "null");
    if (!kept || typeof kept.words !== "object" || !kept.words) return;
    words = { ...FALLBACK, ...kept.words };
    language = typeof kept.language === "string" ? kept.language : "en";
    document.documentElement.lang = language;
  } catch {
    // Unreadable: the English few.
  }
}

/**
 * @param {string} key
 * @param {Record<string, unknown>} [vars]
 */
export function t(key, vars) {
  const text = words[key] || FALLBACK[key] || key;
  return vars ? text.replace(/\{(\w+)\}/g, (match, name) => (name in vars ? String(vars[name]) : match)) : text;
}

/**
 * A sentence with a number in it, in the plural form the phone's language uses (translateCount on the desktop).
 * @param {string} base
 * @param {number} count
 * @param {Record<string, unknown>} [vars]
 */
export function tCount(base, count, vars) {
  const form = `${base}.${new Intl.PluralRules(language).select(count)}`;
  return t(form in words ? form : `${base}.other`, { count, ...vars });
}

/**
 * @param {number} value
 * @param {string} name
 */
function unit(value, name) {
  return new Intl.NumberFormat(language, { style: "unit", unit: name, unitDisplay: "narrow" }).format(value);
}

/**
 * How long, the way the desktop's plan limits say it: "45m", "3h 20m", "2d 4h".
 * @param {number} ms
 */
export function span(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return minutes % 60 ? `${unit(hours, "hour")} ${unit(minutes % 60, "minute")}` : unit(hours, "hour");
  return hours % 24 ? `${unit(Math.floor(hours / 24), "day")} ${unit(hours % 24, "hour")}` : unit(hours / 24, "day");
}

/** @param {string | null | undefined} iso */
export function ago(iso) {
  if (!iso) return "";
  const seconds = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 60) return t("plans.justNow");
  if (seconds < 3600) return unit(Math.floor(seconds / 60), "minute");
  if (seconds < 86400) return unit(Math.floor(seconds / 3600), "hour");
  return unit(Math.floor(seconds / 86400), "day");
}

/**
 * A time of day, with the day in front when that isn't today, as a watch says it (watchTime in src/shared/watch-words.ts).
 * @param {number} at
 */
export function clock(at) {
  const today = new Date(at).toDateString() === new Date().toDateString();
  return new Date(at).toLocaleString(language, { hour: "2-digit", minute: "2-digit", ...(today ? {} : { weekday: "short" }) });
}

/**
 * What a CLI is doing, in the words its pane says on the computer (src/ui/doing-text.ts).
 * @param {import("../../src/core/companion.js").PhoneDoing | undefined} doing
 */
export function doingText(doing) {
  if (!doing) return "";
  const { kind, name, last, since = 0, count = 0 } = doing;
  const ms = Date.now() - since;
  if (kind === "ring") return t("doing.ring", { name, last });
  if (kind === "background") return tCount("doing.background", count);
  if (kind === "stuck") return t("doing.stuck", { time: span(ms) });
  const text = kind === "waitsFor" ? t("doing.waitsFor", { name }) : t("doing.waitedOnBy", { name });
  return ms < 60_000 ? text : `${text} · ${span(ms)}`;
}

/** @param {string} state */
export function stateLabel(state) {
  if (state === "working") return t("phone.working");
  if (state === "waiting") return t("phone.waiting");
  return t("phone.finished");
}
