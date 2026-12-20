// @ts-check
// Talking to the Orchestrator. The mic records on the phone and the computer's own whisper hears it
// (Settings → Voice there), told the same names as the desktop's box. The words land in the box and
// wait for Send. Tap to start and tap again to stop, or hold and let go: src/ui/mic.ts on the desktop.

import { forget } from "./api.js";
import { glyph } from "./art.js";
import { el } from "./dom.js";
import { update } from "./pages.js";
import { parts, state } from "./state.js";
import { t } from "./words.js";

/** A press shorter than this is a tap: it keeps listening until the next tap (MIC_TAP_MS on the desktop). */
const MIC_TAP_MS = 350;
/** A recording stops by itself after this long, as on the computer: 15 minutes (MAX_SECONDS there). */
const MIC_MAX_SECONDS = 900;
/** What whisper takes: 16 kHz mono. */
const HEAR_RATE = 16000;
const METER_CELLS = 10;
/** @type {Record<string, string>} */
const EMPTY_HEARD = { short: "phone.micShort", silent: "voice.empty.silent", nothing: "voice.empty.nothing" };

/**
 * @typedef {object} Recording
 * @property {"starting" | "recording" | "hearing"} phase
 * @property {boolean} latched
 * @property {boolean} finish
 * @property {Downsampler | null} pcm What has been said so far, already 16 kHz, so a long recording stays small.
 * @property {number} length
 * @property {number} level
 * @property {AudioContext | null} ctx
 * @property {MediaStream | null} stream
 * @property {MediaStreamAudioSourceNode | null} source
 * @property {AudioWorkletNode | null} node
 * @property {number} timer
 * @property {AbortController | null} upload While it is heard: the request, so Cancel can let go of it.
 * @property {string} base
 * @property {string} token
 */

/** The recording, while there is one: starting (the phone asks for the mic), recording, or being heard. @type {Recording | null} */
let mic = null;
/** A short note after a recording that gave no words. */
let micSaid = { text: "", until: 0 };

/** The mic's button and the note above the box while it listens, for the Orchestrator's page. */
export function micParts() {
  parts.micMeter = el("span", { class: "meter", "aria-hidden": "true" }, Array.from({ length: METER_CELLS }, () => el("i")));
  parts.micBusy = el("span", { class: "px working", "aria-hidden": "true" });
  parts.micWord = el("strong", {});
  parts.micClock = el("span", { class: "mic-clock" });
  parts.micHint = el("span", { class: "small faint mic-hint" });
  parts.micCancel = el("button", { class: "ghost small-btn mic-cancel", type: "button", onclick: () => micCancel(true) }, t("common.cancel"));
  parts.micNote = el("div", { class: "mic-note", hidden: true, role: "status", "aria-live": "polite" }, parts.micMeter, parts.micBusy, parts.micWord, parts.micClock, parts.micHint, parts.micCancel);
  parts.mic = micButton();
}

export function micSupported() {
  // Not every phone's browser has these, and none lends the mic to a page that isn't secure.
  return Boolean(window.isSecureContext && /** @type {Partial<MediaDevices> | undefined} */ (navigator.mediaDevices)?.getUserMedia && window.AudioContext && window.AudioWorkletNode);
}

function micButton() {
  const button = el("button", { class: "ghost mic", type: "button", hidden: true, "aria-label": t("phone.mic"), title: t("phone.mic") }, glyph("mic"));
  /** @type {{ at: number, started: boolean } | null} */
  let press = null;
  button.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || button.disabled) return;
    event.preventDefault();
    try {
      button.setPointerCapture(event.pointerId);
    } catch {
      /* not every pointer can be captured */
    }
    // A press while it listens is the tap that stops it, on release.
    press = { at: Date.now(), started: !mic };
    if (!mic) micBegin();
  });
  button.addEventListener("pointerup", (event) => {
    const held = press;
    press = null;
    if (held && event.button === 0) micRelease(held, false);
  });
  button.addEventListener("pointercancel", () => {
    const held = press;
    press = null;
    if (held) micRelease(held, true);
  });
  // Enter or Space on the focused button: a tap, with no hold to measure.
  button.addEventListener("click", (event) => {
    if (event.detail !== 0) return;
    if (mic) void micFinish();
    else {
      micBegin();
      if (mic) /** @type {Recording} */ (mic).latched = true;
    }
  });
  button.addEventListener("contextmenu", (event) => event.preventDefault());
  return button;
}

/**
 * Letting go: a tap (or a press the phone's own question about the mic interrupted) keeps listening; a hold, or the tap that ends it, finishes.
 * @param {{ at: number, started: boolean }} held
 * @param {boolean} cancelled
 */
function micRelease(held, cancelled) {
  const current = mic;
  if (!current || current.phase === "hearing") return;
  // Still starting: the phone's question about the mic took the press, so keep listening once it's
  // allowed. Like the desktop's mic, an interrupted hold keeps what was said: it finishes.
  if (held.started && (current.phase === "starting" || (!cancelled && Date.now() - held.at < MIC_TAP_MS))) {
    current.latched = true;
    paintMic();
    return;
  }
  void micFinish();
}

/** @param {Recording} current */
function micSeconds(current) {
  return current.ctx ? current.length / current.ctx.sampleRate : 0;
}

/**
 * How full the meter is: the loudness of the last stretch on -60…0 dBFS (meterLevel on the computer).
 * @param {Float32Array} samples
 */
export function loudness(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) sum += samples[i] * samples[i];
  const value = Math.sqrt(sum / Math.max(1, samples.length));
  if (value <= 0) return 0;
  return Math.max(0, Math.min(1, (20 * Math.log10(value) + 60) / 60));
}

function micBegin() {
  if (mic) return;
  /** @type {Recording} */
  const mine = { phase: "starting", latched: false, finish: false, pcm: null, length: 0, level: 0, ctx: null, stream: null, source: null, node: null, timer: 0, upload: null, base: state.base, token: state.token };
  micSaid = { text: "", until: 0 };
  try {
    // Made inside the tap itself, or iOS keeps it silent.
    mine.ctx = new AudioContext();
    void mine.ctx.resume().catch(() => undefined);
  } catch {
    showMicNote(t("phone.micFailed"));
    return;
  }
  mic = mine;
  paintMic();
  const ctx = mine.ctx;
  void (async () => {
    try {
      mine.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await ctx.audioWorklet.addModule("/mic-worklet.js");
      if (mic !== mine) {
        closeMic(mine);
        return;
      }
      mine.source = ctx.createMediaStreamSource(mine.stream);
      mine.node = new AudioWorkletNode(ctx, "vibeforge-mic");
      const pcm = new Downsampler(ctx.sampleRate);
      mine.pcm = pcm;
      mine.node.port.onmessage = (event) => {
        pcm.push(event.data);
        mine.length += event.data.length;
        mine.level = loudness(event.data);
      };
      mine.source.connect(mine.node);
      // Connected through to the speakers so it keeps running; it writes nothing, so nothing plays.
      mine.node.connect(ctx.destination);
      if (ctx.state !== "running") await ctx.resume();
      if (mic !== mine) {
        closeMic(mine);
        return;
      }
      mine.phase = "recording";
      mine.timer = window.setInterval(() => {
        if (mic !== mine) return;
        if (micSeconds(mine) >= MIC_MAX_SECONDS) void micFinish();
        else paintMic();
      }, 200);
      paintMic();
      if (mine.finish) void micFinish();
    } catch (err) {
      closeMic(mine);
      if (mic !== mine) return;
      mic = null;
      showMicNote(err && err.name === "NotAllowedError" ? t("phone.micBlocked") : t("phone.micFailed"));
    }
  })();
}

/**
 * Lets go of the microphone and the audio it went through.
 * @param {Recording} current
 */
function closeMic(current) {
  window.clearInterval(current.timer);
  try {
    current.source?.disconnect();
    current.node?.disconnect();
    if (current.node) current.node.port.onmessage = null;
  } catch {
    /* already disconnected */
  }
  for (const track of current.stream?.getTracks() || []) track.stop();
  void current.ctx?.close().catch(() => undefined);
}

/**
 * Puts the mic down. A recording is dropped; one already sent to be heard is let go of only when
 * Cancel itself was tapped (`heard`): leaving the page lets its words still land in the box.
 * @param {boolean} [heard]
 */
export function micCancel(heard = false) {
  const current = mic;
  if (!current) return;
  if (current.phase === "hearing") {
    if (!heard) return;
    current.upload?.abort();
    mic = null;
    paintMic();
    return;
  }
  mic = null;
  closeMic(current);
  paintMic();
}

/**
 * How long hearing a recording may take: the upload on a slow link, then whisper on the computer.
 * A minute at least, and more for a long recording (at 50 KB/s for the upload).
 * @param {number} bytes
 */
export function hearTimeout(bytes) {
  return Math.max(60_000, 30_000 + Math.ceil(bytes / 50));
}

/**
 * The microphone's samples turned into what whisper wants as they arrive: 16 kHz mono signed 16-bit,
 * each output sample the average of the input it covers. At 48 kHz that keeps 2 bytes for every 12
 * the browser hands over, so 15 minutes is under 30 MB on the phone. No more than MIC_MAX_SECONDS is kept.
 */
export class Downsampler {
  /** @param {number} rate The microphone's sample rate. */
  constructor(rate) {
    this.ratio = rate / HEAR_RATE;
    /** Input samples pushed so far. */
    this.length = 0;
    /** Output samples made so far. */
    this.made = 0;
    /** Input from sample `base` on, not yet used up. */
    this.base = 0;
    this.pending = new Float32Array(0);
    /** @type {Int16Array[]} */
    this.done = [];
    this.batch = new Int16Array(HEAR_RATE);
    this.filled = 0;
    this.max = HEAR_RATE * MIC_MAX_SECONDS;
  }

  /** @param {Float32Array} samples */
  push(samples) {
    const keep = this.pending;
    this.pending = new Float32Array(keep.length + samples.length);
    this.pending.set(keep);
    this.pending.set(samples, keep.length);
    this.length += samples.length;
    this.drain(false);
  }

  /**
   * Makes every output sample whose input has all arrived; at the end (`last`), the rest, the
   * final one from what there is.
   * @param {boolean} last
   */
  drain(last) {
    const count = Math.min(Math.floor(this.length / this.ratio), this.max);
    while (this.made < count) {
      const i = this.made;
      const start = Math.floor(i * this.ratio);
      const end = Math.min(this.length, Math.max(start + 1, Math.floor((i + 1) * this.ratio)));
      // More input may still raise `end`: wait for it, unless this is the end.
      if (!last && Math.max(start + 1, Math.floor((i + 1) * this.ratio)) > this.length) break;
      let sum = 0;
      for (let j = start; j < end; j += 1) sum += this.pending[j - this.base];
      const value = Math.max(-1, Math.min(1, sum / (end - start)));
      this.batch[this.filled] = value < 0 ? value * 0x8000 : value * 0x7fff;
      this.filled += 1;
      if (this.filled === this.batch.length) {
        this.done.push(this.batch);
        this.batch = new Int16Array(HEAR_RATE);
        this.filled = 0;
      }
      this.made += 1;
    }
    // Let go of input no later output sample reads.
    const next = Math.min(this.length, Math.floor(this.made * this.ratio));
    if (next > this.base) {
      this.pending = this.pending.slice(next - this.base);
      this.base = next;
    }
  }

  /** Everything, as one 16 kHz recording. */
  finish() {
    this.drain(true);
    const out = new Int16Array(this.made);
    let at = 0;
    for (const part of this.done) {
      out.set(part, at);
      at += part.length;
    }
    out.set(this.batch.subarray(0, this.filled), at);
    return out;
  }
}

/**
 * The recording as whisper wants it: 16 kHz mono signed 16-bit, each output sample the average of the input it covers.
 * The cap is checked every 200 ms, so a recording that reached it runs a little over: the computer takes MIC_MAX_SECONDS exactly.
 * @param {Float32Array[]} chunks
 * @param {number} length
 * @param {number} rate
 */
export function toPcm(chunks, length, rate) {
  const pcm = new Downsampler(rate);
  let at = 0;
  for (const chunk of chunks) {
    if (at >= length) break;
    const part = chunk.subarray(0, Math.min(chunk.length, length - at));
    pcm.push(part);
    at += part.length;
  }
  return pcm.finish();
}

/**
 * Dictated words joined onto what is already in the box, with one space between (joinDictation on the desktop).
 * @param {string} before
 * @param {string} said
 */
function joinDictation(before, said) {
  if (!before.trim()) return said;
  return /\s$/.test(before) ? before + said : `${before} ${said}`;
}

/**
 * A recording's upload, sent once more if the connection dropped on the way (the phone switching
 * Wi-Fi, waking up): the recording is still here, and saying it all again is what the person would
 * otherwise have to do. Cancel or the time limit (`signal`), or a newer dictation, means no second try.
 * @param {() => Promise<Response>} send
 * @param {AbortSignal} signal
 * @param {() => boolean} wanted
 * @param {number} [pauseMs]
 */
export async function uploadOnceMore(send, signal, wanted, pauseMs = 700) {
  try {
    return await send();
  } catch (err) {
    if (signal.aborted || !wanted()) throw err;
    await new Promise((resolve) => setTimeout(resolve, pauseMs));
    if (signal.aborted || !wanted()) throw err;
    return send();
  }
}

async function micFinish() {
  const mine = mic;
  if (!mine || mine.phase === "hearing") return;
  if (mine.phase === "starting") {
    mine.finish = true;
    return;
  }
  mine.phase = "hearing";
  if (mine.node) {
    mine.node.port.postMessage({ flush: true });
    await new Promise((resolve) => window.setTimeout(resolve, 20));
  }
  closeMic(mine);
  paintMic();
  try {
    const pcm = mine.pcm ? mine.pcm.finish() : new Int16Array(0);
    const upload = new AbortController();
    mine.upload = upload;
    const limit = window.setTimeout(() => upload.abort(), hearTimeout(pcm.byteLength));
    let response;
    try {
      const send = () => fetch(`${mine.base}/api/orchestrator/hear`, { method: "POST", headers: { Authorization: `Bearer ${mine.token}`, "Content-Type": "application/octet-stream" }, body: pcm, signal: upload.signal });
      response = await uploadOnceMore(send, upload.signal, () => mic === mine);
    } catch {
      // Cancel let go of it: nothing to say.
      if (mic !== mine) return;
      throw new Error(upload.signal.aborted ? t("phone.timedOut") : t("phone.offline"));
    } finally {
      window.clearTimeout(limit);
    }
    const body = await response.json().catch(() => ({}));
    if (mic !== mine || state.base !== mine.base) return;
    if (response.status === 401) {
      forget();
      return;
    }
    if (!response.ok) throw new Error(body.error || t("phone.error.failed"));
    if (body.text) {
      const box = state.view === "maestro" ? parts.box : null;
      state.orchDraft = joinDictation(box ? box.value : state.orchDraft, body.text);
      if (box) box.value = state.orchDraft;
    } else showMicNote(t(EMPTY_HEARD[body.empty] || "voice.empty.nothing"));
  } catch (err) {
    state.actionError = err.message;
    update();
  } finally {
    if (mic === mine) mic = null;
    paintMic();
  }
}

/** @param {string} text */
function showMicNote(text) {
  micSaid = { text, until: Date.now() + 6000 };
  paintMic();
  window.setTimeout(paintMic, 6100);
}

export function paintMic() {
  const button = parts.mic;
  if (!button || state.view !== "maestro" || !button.isConnected) return;
  const phase = mic?.phase ?? "idle";
  button.hidden = !mic && !(state.orch?.hear && micSupported());
  if (button.dataset.phase !== phase) {
    button.dataset.phase = phase;
    button.replaceChildren(phase === "hearing" ? el("span", { class: "px working", "aria-hidden": "true" }) : glyph(phase === "recording" ? "stop" : "mic"));
  }
  button.classList.toggle("live", phase === "recording" || phase === "starting");
  button.setAttribute("aria-pressed", String(phase === "recording"));
  button.disabled = phase === "hearing";
  // What a tap does now, for a screen reader as for the eye.
  const label = phase === "hearing" ? t("voice.transcribing") : phase === "idle" ? t("phone.mic") : t("phone.micStop");
  if (button.getAttribute("aria-label") !== label) {
    button.setAttribute("aria-label", label);
    button.title = label;
  }
  const note = parts.micNote;
  const listening = phase === "recording" || phase === "starting";
  const said = !mic && micSaid.text && Date.now() < micSaid.until;
  note.hidden = !listening && phase !== "hearing" && !said;
  note.classList.toggle("said", Boolean(said));
  parts.micMeter.hidden = !listening;
  parts.micBusy.hidden = phase !== "hearing";
  parts.micClock.hidden = !listening;
  // Cancel stays while it is heard: a link that stalls would otherwise leave the box waiting.
  parts.micCancel.hidden = !listening && phase !== "hearing";
  if (listening && mic) {
    const lit = Math.round((mic.level || 0) * METER_CELLS);
    [...parts.micMeter.children].forEach((cell, index) => {
      cell.className = index < lit ? (index >= METER_CELLS - 2 ? "hot" : "on") : "";
    });
    const seconds = Math.floor(micSeconds(mic));
    parts.micWord.textContent = t("voice.listening");
    parts.micClock.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    parts.micHint.textContent = mic.latched || phase === "starting" ? t("phone.micTap") : t("phone.micHold");
  } else if (phase === "hearing") {
    parts.micWord.textContent = t("voice.transcribing");
    parts.micHint.textContent = "";
  } else if (said) {
    parts.micWord.textContent = "";
    parts.micHint.textContent = micSaid.text;
  }
}
