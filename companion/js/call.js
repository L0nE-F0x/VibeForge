// @ts-check
// A call with Viby from the phone, as on the computer: the phone listens, finds where each thing
// said ends, and sends it to the computer, whose whisper hears it and whose Viby answers. The answer
// comes back spoken (the computer's Piper voice) and plays here. Then it listens again, until it is
// hung up: by the button, or by saying "hang up". One side talks at a time.

import { call } from "./api.js";
import { brandMark } from "./art.js";
import { el } from "./dom.js";
import { loudness, micSupported, toPcm } from "./mic.js";
import { update } from "./pages.js";
import { state } from "./state.js";
import { t } from "./words.js";

/** How often the call is asked how it is going (faster while active, relaxed while idle listening). */
const POLL_IDLE_MS = 400;
const POLL_ACTIVE_MS = 150;
/** Speech this long starts something said; quiet this long ends it (CALL_SILENCE_MS on the computer, and a little more). */
const START_MS = 120;
const END_MS = 800;
/** Crisp short voice commands finish sooner once the speaker pauses cleanly. */
const CRISP_END_MS = 550;
const CRISP_MAX_VOICED_MS = 1800;
/** Kept from just before speech was noticed, so the first sound isn't cut. */
const PRE_MS = 350;
/** Less speech than this was a cough or a knock: not sent. */
const MIN_SPEECH_MS = 300;
/** One thing said is sent at this length at the latest. */
const MAX_MS = 45_000;
/** Loud enough to be speech: above this, and clearly above the room's own noise. */
const SPEECH_LEVEL = 0.3;
const OVER_FLOOR = 0.15;
const ENDED_SHOWN_MS = 2500;

/**
 * @typedef {object} CallView
 * @property {boolean} on
 * @property {"listening" | "hearing" | "transcribing" | "thinking" | "speaking"} phase
 * @property {string} heard
 * @property {string} said
 * @property {boolean} waiting
 * @property {boolean} muted
 * @property {boolean} deaf
 * @property {string | null} audio
 * @property {string} [activity]
 * @property {string | null} error
 */

/**
 * @typedef {object} Line
 * @property {{ url: string, token: string }} computer The computer the call is with, even if the page shows another later.
 * @property {AudioContext} ctx
 * @property {MediaStream | null} stream
 * @property {MediaStreamAudioSourceNode | null} source
 * @property {AudioWorkletNode | null} node
 * @property {CallView | null} view
 * @property {number} timer
 * @property {boolean} ended
 * @property {boolean} docked When true, renders as a compact floating pill over the live Remote Screen.
 * @property {boolean} sending
 * @property {{ id: string, source: AudioBufferSourceNode | null } | null} playing
 * @property {string} lastPlayed
 * @property {any} wake
 * @property {number} level
 * @property {number} floor
 * @property {Float32Array[]} pre
 * @property {number} preLength
 * @property {Float32Array[] | null} speech
 * @property {number} speechLength
 * @property {number} voicedMs
 * @property {number} runMs
 * @property {number} quietMs
 * @property {string} note
 * @property {Record<string, HTMLElement>} ui
 */

/** The call, while there is one. @type {Line | null} */
let line = null;
/** Optional callback registered by screen.js so the Call overlay can jump straight into Screen. @type {(() => void) | null} */
let openScreenCb = null;
/** Listeners notified when call starts, ends, or changes dock mode. @type {Set<() => void>} */
const callListeners = new Set();

/** @param {() => void} fn */
export function setCallScreenOpener(fn) {
  openScreenCb = fn;
}

/** @param {() => void} fn */
export function onCallChange(fn) {
  callListeners.add(fn);
  return () => {
    callListeners.delete(fn);
  };
}

function notifyCallListeners() {
  for (const fn of callListeners) fn();
}

/** Switches an active call between full-screen and compact floating dock over Remote Screen. @param {boolean} docked */
export function setCallDocked(docked) {
  if (!line || line.docked === docked) return;
  line.docked = docked;
  paint();
  notifyCallListeners();
}

/** Whether this phone can make a call with the computer on show. */
export function canCall() {
  return Boolean(state.orch?.call && micSupported());
}

export function onCall() {
  return line !== null;
}

/** Crisp phone icon button for the Viby composer bar. */
export function callButton() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "ui-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.85");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.127.96.361 1.903.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.907.339 1.85.573 2.81.7A2 2 0 0 1 22 16.92Z");
  svg.append(p);
  return el(
    "button",
    { class: "icon-btn call-open", type: "button", hidden: true, title: t("phone.call.startTip"), "aria-label": t("phone.call.start"), onclick: () => startCall() },
    svg,
  );
}

/** @param {HTMLButtonElement} button */
export function paintCallButton(button) {
  button.hidden = !canCall() && !line;
  button.disabled = Boolean(line);
}

/**
 * @param {string} path
 * @param {{ method?: string, body?: BodyInit, type?: string, timeout?: number }} [options]
 * @returns {Promise<any>}
 */
function ask(path, options = {}) {
  if (!line) return Promise.reject(new Error(t("phone.call.ended")));
  // The computer the call is with, even if the page has moved on to another.
  return call(path, { timeout: 30_000, ...options, computer: line.computer });
}

/** Starts a call. Made inside the tap itself, or iOS keeps the sound off. @param {{ docked?: boolean }} [opts] */
export function startCall(opts = {}) {
  if (line || !canCall()) return;
  /** @type {AudioContext} */
  let ctx;
  try {
    ctx = new AudioContext();
    void ctx.resume().catch(() => undefined);
  } catch {
    return;
  }
  const ui = callScreen();
  /** @type {Line} */
  const mine = {
    computer: { url: state.base, token: state.token },
    ctx,
    stream: null,
    source: null,
    node: null,
    view: null,
    timer: 0,
    ended: false,
    docked: Boolean(opts.docked),
    sending: false,
    playing: null,
    lastPlayed: "",
    wake: null,
    level: 0,
    floor: 0.1,
    pre: [],
    preLength: 0,
    speech: null,
    speechLength: 0,
    voicedMs: 0,
    runMs: 0,
    quietMs: 0,
    note: t("phone.call.connecting"),
    ui,
  };
  line = mine;
  state.callOpen = true;
  document.body.append(ui.root);
  paint();
  notifyCallListeners();
  update();
  void (async () => {
    try {
      mine.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await ctx.audioWorklet.addModule("/mic-worklet.js");
      if (line !== mine) return;
      mine.source = ctx.createMediaStreamSource(mine.stream);
      mine.node = new AudioWorkletNode(ctx, "vibeforge-mic");
      mine.node.port.onmessage = (event) => listen(mine, event.data);
      mine.source.connect(mine.node);
      // Connected through to the speakers so it keeps running; it writes nothing, so nothing plays.
      mine.node.connect(ctx.destination);
      if (ctx.state !== "running") await ctx.resume();
      mine.view = await ask("/api/call/start", { method: "POST", body: "{}" });
      if (line !== mine) return;
      mine.note = "";
      // The screen stays on while the call is: a locked phone stops listening.
      try {
        mine.wake = await /** @type {any} */ (navigator).wakeLock?.request("screen");
      } catch {
        /* not offered here */
      }
      paint();
      poll(mine);
    } catch (err) {
      if (line !== mine) return;
      end(err && err.name === "NotAllowedError" ? t("phone.micBlocked") : err?.message || t("phone.micFailed"), false);
    }
  })();
}

/** @param {Line} mine */
function pollDelay(mine) {
  if (mine.sending || mine.playing) return POLL_ACTIVE_MS;
  const phase = mine.view?.phase;
  if (phase && phase !== "listening") return POLL_ACTIVE_MS;
  return POLL_IDLE_MS;
}

/** @param {Line} mine @param {number} delay */
function schedulePoll(mine, delay) {
  if (typeof window === "undefined" || line !== mine || mine.ended) return;
  if (mine.timer) window.clearTimeout(mine.timer);
  mine.timer = window.setTimeout(() => void poll(mine), delay);
}

/** @param {Line} mine */
async function poll(mine) {
  if (line !== mine) return;
  mine.timer = 0;
  try {
    const view = /** @type {CallView} */ (await ask("/api/call"));
    if (line !== mine) return;
    mine.view = view;
    mine.note = "";
    if (!view.on) {
      end(view.error || t("phone.call.ended"), false);
      return;
    }
    if (view.audio && view.audio !== mine.lastPlayed && mine.playing?.id !== view.audio) void play(mine, view.audio);
    paint();
  } catch (err) {
    if (line !== mine) return;
    if (err.unpaired) {
      end(err.message, false);
      return;
    }
    // A poll that didn't get through: the next one may. The computer ends the call if none do.
    mine.note = err.message;
    paint();
  }
  schedulePoll(mine, pollDelay(mine));
}

/**
 * Viby's line: fetched from the computer and played, then the computer is told it has been heard.
 * @param {Line} mine
 * @param {string} id
 */
async function play(mine, id) {
  mine.playing = { id, source: null };
  // Whatever was half-heard when Viby began isn't the person's next sentence.
  resetSpeech(mine);
  let played = false;
  const finish = () => {
    if (played) return;
    played = true;
    if (mine.playing?.id === id) mine.playing = null;
    mine.lastPlayed = id;
    paint();
    if (line === mine) {
      void ask("/api/call/played", { method: "POST", body: JSON.stringify({ id }) })
        .then((view) => {
          if (line !== mine || !view) return;
          mine.view = view;
          if (view.audio && view.audio !== mine.lastPlayed && mine.playing?.id !== view.audio) void play(mine, view.audio);
          paint();
          schedulePoll(mine, pollDelay(mine));
        })
        .catch(() => undefined);
    }
  };
  try {
    const headers = mine.computer.token ? { Authorization: `Bearer ${mine.computer.token}` } : undefined;
    const response = await fetch(`${mine.computer.url}/api/call/audio?id=${encodeURIComponent(id)}`, { headers, cache: "no-store" });
    if (!response.ok) throw new Error(String(response.status));
    const audio = await mine.ctx.decodeAudioData(await response.arrayBuffer());
    if (line !== mine || mine.playing?.id !== id) return finish();
    const source = mine.ctx.createBufferSource();
    source.buffer = audio;
    source.connect(mine.ctx.destination);
    source.onended = finish;
    mine.playing.source = source;
    if (mine.ctx.state !== "running") await mine.ctx.resume();
    source.start();
    paint();
  } catch {
    finish();
  }
}

/** Cuts Viby short: the rest of what it was saying isn't played. */
function skip() {
  const playing = line?.playing;
  if (!playing) return;
  try {
    playing.source?.stop();
  } catch {
    /* not started yet */
  }
}

/** Only signal quiet for discarded speech. A successful upload takes the call straight into transcription. */
function cancelHearing() {
  return ask("/api/call/hearing", { method: "POST", body: JSON.stringify({ on: false }) }).catch(() => undefined);
}

/** @param {Line} mine */
function resetSpeech(mine, submitting = false) {
  if (mine.speech && !submitting) void cancelHearing();
  mine.speech = null;
  mine.speechLength = 0;
  mine.voicedMs = 0;
  mine.runMs = 0;
  mine.quietMs = 0;
}

/**
 * The microphone, a stretch at a time: where speech begins and ends. What is said is sent whole once
 * the person pauses; nothing is sent while Viby has the turn, or while the call is muted.
 * @param {Line} mine
 * @param {Float32Array} chunk
 */
function listen(mine, chunk) {
  if (line !== mine) return;
  const ms = (chunk.length / mine.ctx.sampleRate) * 1000;
  const level = loudness(chunk);
  mine.level = level;
  const view = mine.view;
  if (!view?.on || view.deaf || view.muted || mine.playing || mine.sending) {
    if (mine.speech) resetSpeech(mine);
    mine.pre = [];
    mine.preLength = 0;
    paintLevel();
    return;
  }
  const voiced = level > Math.max(SPEECH_LEVEL, mine.floor + OVER_FLOOR);
  // The room's own noise, learned while nobody speaks.
  if (!voiced && !mine.speech) mine.floor = mine.floor * 0.95 + level * 0.05;
  if (!mine.speech) {
    mine.pre.push(chunk);
    mine.preLength += ms;
    while (mine.pre.length > 1 && mine.preLength - (mine.pre[0].length / mine.ctx.sampleRate) * 1000 >= PRE_MS) {
      mine.preLength -= (mine.pre[0].length / mine.ctx.sampleRate) * 1000;
      mine.pre.shift();
    }
    mine.runMs = voiced ? mine.runMs + ms : 0;
    if (mine.runMs >= START_MS) {
      mine.speech = [...mine.pre];
      mine.speechLength = mine.pre.reduce((sum, item) => sum + item.length, 0);
      mine.voicedMs = mine.runMs;
      mine.quietMs = 0;
      mine.pre = [];
      mine.preLength = 0;
      void ask("/api/call/hearing", { method: "POST", body: JSON.stringify({ on: true }) }).catch(() => undefined);
      paint();
    }
    paintLevel();
    return;
  }
  mine.speech.push(chunk);
  mine.speechLength += chunk.length;
  if (voiced) {
    mine.voicedMs += ms;
    mine.quietMs = 0;
  } else mine.quietMs += ms;
  const lasted = (mine.speechLength / mine.ctx.sampleRate) * 1000;
  const endMs = mine.voicedMs >= MIN_SPEECH_MS && mine.voicedMs <= CRISP_MAX_VOICED_MS ? CRISP_END_MS : END_MS;
  if (mine.quietMs >= endMs || lasted >= MAX_MS) {
    const said = mine.speech;
    const length = mine.speechLength;
    const enough = mine.voicedMs >= MIN_SPEECH_MS;
    // A queued announcement could otherwise close the microphone before the upload arrives.
    resetSpeech(mine, enough);
    if (enough) void send(mine, said, length);
  }
  paintLevel();
}

/**
 * @param {Line} mine
 * @param {Float32Array[]} chunks
 * @param {number} length
 */
async function send(mine, chunks, length) {
  mine.sending = true;
  paint();
  try {
    const pcm = toPcm(chunks, length, mine.ctx.sampleRate);
    const view = await ask("/api/call/hear", { method: "POST", body: pcm, type: "application/octet-stream", timeout: 60_000 });
    if (line === mine && view) {
      mine.view = view;
      if (view.audio && view.audio !== mine.lastPlayed && mine.playing?.id !== view.audio) void play(mine, view.audio);
    }
  } catch (err) {
    if (line === mine) {
      mine.note = err.message;
      await cancelHearing();
    }
  } finally {
    mine.sending = false;
    paint();
    if (mine.ui) schedulePoll(mine, 0);
  }
}

async function mute() {
  const mine = line;
  if (!mine?.view) return;
  try {
    mine.view = await ask("/api/call/mute", { method: "POST", body: JSON.stringify({ on: !mine.view.muted }) });
  } catch (err) {
    mine.note = err.message;
  }
  paint();
}

function hangUp() {
  if (!line) return;
  void ask("/api/call/stop", { method: "POST", body: "{}" }).catch(() => undefined);
  end(t("phone.call.ended"), true);
}

/**
 * The call is over: the microphone and the sound are let go of, and the screen says why for a moment.
 * @param {string} why
 * @param {boolean} quick
 */
function end(why, quick) {
  const mine = line;
  if (!mine || mine.ended) return;
  mine.ended = true;
  window.clearTimeout(mine.timer);
  skip();
  try {
    mine.source?.disconnect();
    mine.node?.disconnect();
    if (mine.node) mine.node.port.onmessage = null;
  } catch {
    /* already disconnected */
  }
  for (const track of mine.stream?.getTracks() || []) track.stop();
  void mine.ctx.close().catch(() => undefined);
  void mine.wake?.release?.().catch?.(() => undefined);
  mine.note = why;
  mine.view = mine.view ? { ...mine.view, on: false } : null;
  paint();
  line = null;
  state.callOpen = false;
  notifyCallListeners();
  window.setTimeout(() => mine.ui.root.remove(), quick ? 600 : ENDED_SHOWN_MS);
  update();
}

/** Sends /go or /cancel for a waiting Viby plan straight from the docked Call pill over Screen. @param {"/go" | "/cancel"} cmd */
function sendPlanWord(cmd) {
  if (!line) return;
  void ask("/api/orchestrator/ask", { method: "POST", body: JSON.stringify({ text: cmd }) }).catch(() => undefined);
}

function callScreen() {
  /** @type {Record<string, HTMLElement>} */
  const ui = {};
  ui.status = el("p", { class: "call-status", role: "status", "aria-live": "polite" });
  ui.meter = el("div", { class: "call-meter", "aria-hidden": "true" }, Array.from({ length: 12 }, () => el("i")));
  ui.heard = el("p", { class: "call-line call-heard", hidden: true });
  ui.said = el("p", { class: "call-line call-said", hidden: true });
  ui.waiting = el("p", { class: "call-waiting", hidden: true }, t("phone.call.waitingGo"));
  ui.hint = el("p", { class: "small faint call-hint" }, t("phone.call.hint"));
  ui.skip = el("button", { class: "ghost", type: "button", hidden: true, onclick: () => skip() }, t("phone.call.skip"));
  ui.mute = el("button", { class: "ghost", type: "button", onclick: () => void mute() }, t("phone.call.mute"));
  ui.hangUp = el("button", { class: "btn call-hangup", type: "button", onclick: () => hangUp() }, t("phone.call.hangUp"));
  ui.toScreen = el(
    "button",
    {
      class: "ghost small-btn call-to-screen",
      type: "button",
      hidden: !(state.desk?.screen ?? state.orch?.screen) || !openScreenCb,
      onclick: () => {
        setCallDocked(true);
        openScreenCb?.();
      },
    },
    t("phone.screen.open"),
  );
  // Compact docked view shown over Remote Screen so you can talk to Viby hands-free while viewing the desktop.
  ui.dockLed = el("span", { class: "px working", "aria-hidden": "true" });
  ui.dockText = el("span", { class: "grow call-dock-text" });
  ui.dockMeter = el("span", { class: "meter call-dock-meter", "aria-hidden": "true" }, Array.from({ length: 6 }, () => el("i")));
  ui.dockExpand = el("button", { class: "ghost small-btn", type: "button", onclick: () => setCallDocked(false) }, t("phone.screen.callExpand"));
  ui.dockSkip = el("button", { class: "ghost small-btn", type: "button", hidden: true, onclick: () => skip() }, t("phone.call.skip"));
  ui.dockMute = el("button", { class: "ghost small-btn", type: "button", onclick: () => void mute() }, t("phone.call.mute"));
  ui.dockHang = el("button", { class: "btn small-btn", type: "button", onclick: () => hangUp() }, t("phone.call.hangUp"));
  ui.dockGo = el("button", { class: "btn small-btn", type: "button", onclick: () => sendPlanWord("/go") }, t("phone.screen.callGo"));
  ui.dockCancel = el("button", { class: "ghost small-btn", type: "button", onclick: () => sendPlanWord("/cancel") }, t("phone.screen.callCancel"));
  ui.dockPlan = el("div", { class: "call-dock-plan", hidden: true }, el("span", { class: "small grow call-waiting" }, t("phone.call.waitingGo")), ui.dockGo, ui.dockCancel);
  ui.dock = el(
    "div",
    { class: "call-dock", hidden: true },
    el("div", { class: "call-dock-row" }, ui.dockLed, ui.dockText, ui.dockMeter),
    ui.dockPlan,
    el("div", { class: "call-dock-actions" }, ui.dockExpand, ui.dockSkip, ui.dockMute, ui.dockHang),
  );
  ui.full = el(
    "div",
    { class: "call-full" },
    el("div", { class: "call-head" }, el("span", { class: "call-mark", "aria-hidden": "true" }, brandMark()), el("h2", { class: "grow" }, t("phone.call.title")), ui.toScreen),
    ui.status,
    ui.meter,
    el("div", { class: "call-lines" }, ui.heard, ui.said),
    ui.waiting,
    ui.hint,
    el("div", { class: "call-actions" }, ui.skip, ui.mute, ui.hangUp),
  );
  ui.root = el(
    "div",
    { class: "call-screen", role: "dialog", "aria-modal": "true", "aria-label": t("phone.call.title") },
    ui.full,
    ui.dock,
  );
  return ui;
}

/** What the call is doing now, in a few words. @param {Line} mine */
function statusOf(mine) {
  const view = mine.view;
  if (mine.note) return mine.note;
  if (!view?.on) return t("phone.call.connecting");
  if (view.muted) return t("phone.call.muted");
  if (mine.playing || view.phase === "speaking") return t("phone.call.speaking");
  if (mine.sending || view.phase === "transcribing") return t("phone.call.transcribing");
  if (view.phase === "thinking") return view.activity || t("phone.call.thinking");
  if (mine.speech) return t("phone.call.hearing");
  return t("phone.call.listening");
}

function paint() {
  const mine = line;
  if (!mine) return;
  const { ui, view } = mine;
  const status = statusOf(mine);
  const phase = !view?.on ? "off" : mine.playing ? "speaking" : mine.speech ? "hearing" : view.phase;
  ui.status.textContent = status;
  ui.root.dataset.phase = phase;
  ui.root.classList.toggle("docked", mine.docked);
  ui.root.setAttribute("aria-modal", mine.docked ? "false" : "true");
  ui.full.hidden = mine.docked;
  ui.dock.hidden = !mine.docked;
  ui.toScreen.hidden = !(state.desk?.screen ?? state.orch?.screen) || !openScreenCb;
  ui.heard.hidden = !view?.heard;
  ui.heard.replaceChildren(el("strong", {}, `${t("phone.call.you")}: `), view?.heard ?? "");
  ui.said.hidden = !view?.said;
  ui.said.replaceChildren(el("strong", {}, "Viby: "), view?.said ?? "");
  ui.waiting.hidden = !view?.waiting;
  ui.skip.hidden = !mine.playing;
  ui.mute.hidden = !view?.on;
  ui.mute.textContent = view?.muted ? t("phone.call.unmute") : t("phone.call.mute");
  ui.mute.setAttribute("aria-pressed", String(Boolean(view?.muted)));
  ui.hangUp.hidden = mine.ended;
  // Docked pill state
  ui.dockLed.className = `px ${phase === "speaking" || phase === "hearing" ? "waiting" : phase === "off" ? "done" : "working"}`;
  const linePreview = mine.playing && view?.said ? `Viby: ${view.said}` : view?.heard && (phase === "thinking" || phase === "transcribing") ? `${t("phone.call.you")}: ${view.heard}` : status;
  ui.dockText.textContent = linePreview;
  ui.dockPlan.hidden = !view?.waiting;
  ui.dockSkip.hidden = !mine.playing;
  ui.dockMute.hidden = !view?.on;
  ui.dockMute.textContent = view?.muted ? t("phone.call.unmute") : t("phone.call.mute");
  ui.dockHang.hidden = mine.ended;
  paintLevel();
}

function paintLevel() {
  const mine = line;
  if (!mine) return;
  const listening = Boolean(mine.view?.on && !mine.view.deaf && !mine.view.muted && !mine.playing && !mine.sending);
  const cells = listening ? Math.round(mine.level * 12) : 0;
  let index = 0;
  for (const cell of mine.ui.meter.querySelectorAll("i")) {
    cell.classList.toggle("on", index < cells);
    index += 1;
  }
  const dockCells = listening ? Math.round(mine.level * 6) : 0;
  let di = 0;
  for (const cell of mine.ui.dockMeter.querySelectorAll("i")) {
    cell.classList.toggle("on", di < dockCells);
    di += 1;
  }
}
