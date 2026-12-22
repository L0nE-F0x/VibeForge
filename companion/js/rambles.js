// @ts-check
// RambleVibes: mobile-only offline voice & text ramble studio. Records audio (or text) straight
// to IndexedDB even when every computer is off and the phone has no internet, then auto-transcribes
// on the desktop's local speech model and distills into clean, split, agent-legible prompts via
// the chosen signed-in CLI (model + effort) once reconnected. Nothing auto-runs — everything lands
// in Viby's RambleVibes Inbox.

import { call, post, refresh, withBusy } from "./api.js";
import { el, sheet } from "./dom.js";
import { Downsampler, hearTimeout, loudness, micSupported, uploadOnceMore } from "./mic.js";
import { icon } from "./nav.js";
import { deleteRamble, formatBytes, formatDuration, listRambles, patchRamble, pcmToWavBlob, putRamble } from "./rambles-db.js";
import { computerLabel, computers, parts, state } from "./state.js";
import { t, tCount } from "./words.js";

/** @typedef {import("./rambles-db.js").RambleRecord} RambleRecord */
/** @typedef {import("../../src/shared/rambles.js").RambleMeta} RambleMeta */
/** @typedef {import("../../src/shared/rambles.js").RambleItem} RambleItem */

const SETTINGS_KEY = "vibeforge-ramble-settings";
const META_KEY = "vibeforge-ramble-meta";
const MAX_SECONDS = 900;
const METER_BARS = 14;
const DISTILL_TIMEOUT_MS = 150_000;
const NEW_HINT = "__new__";

/**
 * @typedef {object} RambleSettings
 * @property {string} engineId
 * @property {string} model
 * @property {string} effort
 * @property {string} targetComputer
 * @property {boolean} autoSync
 * @property {boolean} keepAudio
 */

/** @returns {RambleSettings} */
export function loadRambleSettings() {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
    return {
      engineId: typeof raw.engineId === "string" ? raw.engineId : "",
      model: typeof raw.model === "string" ? raw.model : "",
      effort: typeof raw.effort === "string" ? raw.effort : "",
      targetComputer: typeof raw.targetComputer === "string" ? raw.targetComputer : "",
      autoSync: raw.autoSync !== false,
      keepAudio: raw.keepAudio === true,
    };
  } catch {
    return { engineId: "", model: "", effort: "", targetComputer: "", autoSync: true, keepAudio: false };
  }
}

/** @param {Partial<RambleSettings>} patch */
function saveRambleSettings(patch) {
  const next = { ...loadRambleSettings(), ...patch };
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
  } catch {
    /* ignore quota errors */
  }
  return next;
}

/** @returns {RambleMeta | null} */
function loadCachedMeta() {
  try {
    const raw = JSON.parse(localStorage.getItem(META_KEY) || "null");
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.engines)) return null;
    return /** @type {RambleMeta} */ (raw);
  } catch {
    return null;
  }
}

/** @param {RambleMeta} meta */
function saveCachedMeta(meta) {
  try {
    localStorage.setItem(META_KEY, JSON.stringify(meta));
  } catch {
    /* ignore */
  }
}

/** Module-level reactive state so recordings survive navigation and sync runs across views. */
/** @type {RambleRecord[]} */
let records = [];
let recordsLoaded = false;
/** @type {RambleMeta | null} */
let meta = loadCachedMeta();
/** @type {RambleItem[]} */
let inboxItems = [];
let inboxFetchedAt = 0;
let metaFetchedAt = 0;
/** @type {"voice" | "text"} */
let captureMode = "voice";
/** @type {"recordings" | "inbox"} */
let listTab = "recordings";
let draftText = "";
let draftNote = "";
let draftHint = "";
let syncing = false;
let lastSyncError = "";
/** Currently playing audio preview. @type {{ id: string, audio: HTMLAudioElement, url: string } | null} */
let playing = null;
/** Active offline microphone capture. */
/** @type {{ ctx: AudioContext, stream: MediaStream | null, source: MediaStreamAudioSourceNode | null, node: AudioWorkletNode | null, pcm: Downsampler | null, length: number, level: number, timer: number, starting: boolean } | null} */
let recorder = null;
/** Listeners notified when counts change (bottom nav badge). @type {Set<() => void>} */
const countListeners = new Set();

/** @param {() => void} fn */
export function onRambleCountChange(fn) {
  countListeners.add(fn);
  return () => {
    countListeners.delete(fn);
  };
}

function notifyCounts() {
  for (const fn of countListeners) fn();
}

export function pendingRambleCount() {
  return records.filter((item) => item.status === "offline" || item.status === "transcribing" || item.status === "distilling").length;
}

export function rambleBusy() {
  return Boolean(recorder || syncing);
}

/** Loads persisted offline records from IndexedDB once. */
export async function hydrateRambles() {
  if (!recordsLoaded) {
    records = await listRambles();
    // Any record left mid-flight when the browser closed goes back to offline so it retries cleanly.
    let changed = false;
    for (const item of records) {
      if (item.status === "transcribing" || item.status === "distilling") {
        await patchRamble(item.id, { status: "offline", error: "" });
        changed = true;
      }
    }
    if (changed) records = await listRambles();
    recordsLoaded = true;
    notifyCounts();
    if (state.view === "rambles") paintRambleView();
  }
}

/** Which paired computer receives RambleVibes uploads. */
function targetComputerInfo() {
  const settings = loadRambleSettings();
  const all = computers();
  const picked = all.find((c) => c.url === settings.targetComputer && c.token);
  if (picked) return picked;
  const active = all.find((c) => c.url === state.base && c.token);
  return active ?? all.find((c) => c.token) ?? null;
}

/** Label summarizing the chosen CLI/model/effort shown in the RambleVibes header pill. */
function distillerChipText() {
  const settings = loadRambleSettings();
  const engineId = settings.engineId || meta?.defaultEngineId || "";
  const engine = meta?.engines.find((item) => item.id === engineId);
  if (!engine && !engineId) return t("phone.ramble.settings");
  const pieces = [engine?.label || engineId];
  if (settings.model) pieces.push(settings.model);
  if (settings.effort) pieces.push(settings.effort);
  return pieces.join(" · ");
}

/** Refreshes CLI/model/effort/workspace metadata from the target computer (best effort). */
export async function refreshRambleMeta(force = false) {
  const target = targetComputerInfo();
  if (!target) return;
  if (!force && Date.now() - metaFetchedAt < 30_000 && meta) return;
  metaFetchedAt = Date.now();
  try {
    const next = /** @type {RambleMeta} */ (await call("/api/rambles/meta", { computer: target, timeout: 12_000 }));
    if (next && Array.isArray(next.engines)) {
      meta = next;
      saveCachedMeta(next);
      const settings = loadRambleSettings();
      if (!settings.engineId && next.defaultEngineId) saveRambleSettings({ engineId: next.defaultEngineId });
      if (state.view === "rambles") paintRambleView();
    }
  } catch {
    /* keep cached meta when offline */
  }
}

/** Refreshes Viby's RambleVibes inbox mirror from the target computer. */
export async function refreshRambleInbox(force = false) {
  const target = targetComputerInfo();
  if (!target) return;
  if (!force && Date.now() - inboxFetchedAt < 8_000) return;
  inboxFetchedAt = Date.now();
  try {
    const next = /** @type {{ items?: RambleItem[] }} */ (await call("/api/rambles/inbox", { computer: target, timeout: 10_000 }));
    inboxItems = Array.isArray(next?.items) ? next.items : [];
    if (state.view === "rambles") paintRambleView();
  } catch {
    /* leave existing inbox view when offline */
  }
}

/** Called after successful polls and when the phone regains connectivity. */
export function maybeAutoSyncRambles() {
  void hydrateRambles().then(() => {
    void refreshRambleMeta(false);
    if (state.view === "rambles") void refreshRambleInbox(false);
    const settings = loadRambleSettings();
    if (!settings.autoSync || syncing) return;
    if (state.desk?.readOnly) return;
    const hasOffline = records.some((item) => item.status === "offline");
    if (!hasOffline) return;
    void syncRambles({ manual: false });
  });
}

/**
 * Processes queued offline rambles sequentially against the target computer:
 * 1) Uploads PCM to `/api/rambles/transcribe` (local speech engine on desktop) and persists transcript.
 * 2) Sends transcript + chosen CLI/model/effort to `/api/rambles/distill`.
 * 3) Marks sent, drops local PCM unless `keepAudio` is enabled, and refreshes Viby's inbox.
 * @param {{ manual?: boolean, onlyId?: string, redistill?: boolean }} [opts]
 */
export async function syncRambles(opts = {}) {
  await hydrateRambles();
  if (syncing) return;
  const target = targetComputerInfo();
  if (!target) {
    if (opts.manual) lastSyncError = t("phone.offline");
    paintRambleView();
    return;
  }
  const settings = loadRambleSettings();
  const queue = records
    .filter((item) => {
      if (opts.onlyId) return item.id === opts.onlyId;
      if (item.status === "offline") return true;
      return Boolean(opts.manual && item.status === "error");
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  if (!queue.length) {
    if (opts.manual) void refreshRambleInbox(true);
    return;
  }

  syncing = true;
  lastSyncError = "";
  paintRambleView();
  try {
    for (const item of queue) {
      let transcript = opts.redistill ? item.transcript : item.transcript;
      if (!transcript && item.pcm && item.pcm.byteLength > 0) {
        await patchRamble(item.id, { status: "transcribing", error: "" });
        records = await listRambles();
        paintRambleView();
        const pcmBytes = new Uint8Array(item.pcm);
        const abort = new AbortController();
        const limit = window.setTimeout(() => abort.abort(), hearTimeout(pcmBytes.byteLength));
        let response;
        try {
          const send = () =>
            fetch(`${target.url}/api/rambles/transcribe`, {
              method: "POST",
              headers: { Authorization: `Bearer ${target.token}`, "Content-Type": "application/octet-stream" },
              body: pcmBytes,
              signal: abort.signal,
            });
          response = await uploadOnceMore(send, abort.signal, () => true);
        } catch {
          await patchRamble(item.id, { status: "offline", error: "" });
          lastSyncError = t("phone.offline");
          break;
        } finally {
          window.clearTimeout(limit);
        }
        if (response.status === 423 || response.status === 403 || response.status === 401) {
          const body = await response.json().catch(() => ({}));
          await patchRamble(item.id, { status: "offline", error: "" });
          lastSyncError = body.error || t("phone.offline");
          break;
        }
        const heard = await response.json().catch(() => ({}));
        if (!response.ok) {
          await patchRamble(item.id, { status: "error", error: heard.error || t("phone.error.failed") });
          continue;
        }
        transcript = typeof heard.text === "string" ? heard.text.trim() : "";
        if (!transcript) {
          await patchRamble(item.id, { status: "error", error: t("voice.empty.nothing") });
          continue;
        }
        // Persist transcript right away so if distillation fails, audio never has to be re-uploaded.
        await patchRamble(item.id, { transcript, error: "" });
      }
      if (!transcript) {
        await patchRamble(item.id, { status: "error", error: t("voice.empty.nothing") });
        continue;
      }

      await patchRamble(item.id, { status: "distilling", error: "" });
      records = await listRambles();
      paintRambleView();

      try {
        const res = /** @type {{ ok?: boolean, items?: RambleItem[] }} */ (
          await call("/api/rambles/distill", {
            method: "POST",
            computer: target,
            timeout: DISTILL_TIMEOUT_MS,
            acts: true,
            body: JSON.stringify({
              sourceId: opts.redistill ? `${item.id}-r${Date.now().toString(36)}` : item.id,
              transcript,
              engineId: settings.engineId || meta?.defaultEngineId || undefined,
              model: settings.model || undefined,
              effort: settings.effort || undefined,
              workspaceHint: item.workspaceHint || undefined,
              note: item.note || undefined,
              recordedAt: item.createdAt,
              durationSec: item.durationSec || undefined,
            }),
          })
        );
        const summaries = (res.items ?? []).map((entry) => ({
          id: entry.id,
          title: entry.title,
          targetKind: entry.targetKind,
          targetName: entry.targetName,
        }));
        await patchRamble(item.id, {
          status: "sent",
          error: "",
          transcript,
          items: summaries,
          sentAt: new Date().toISOString(),
          ...(settings.keepAudio ? {} : { pcm: null, byteLength: 0 }),
        });
      } catch (err) {
        if (err?.offline) {
          await patchRamble(item.id, { status: "offline", error: "" });
          lastSyncError = t("phone.offline");
          break;
        }
        await patchRamble(item.id, { status: "error", error: err?.message || t("phone.error.failed") });
      }
      records = await listRambles();
      notifyCounts();
      paintRambleView();
    }
  } finally {
    syncing = false;
    records = await listRambles();
    notifyCounts();
    void refreshRambleInbox(true);
    void refresh();
    paintRambleView();
  }
}

// ---------------------------------------------------------------- offline recording

function stopPlayback() {
  if (!playing) return;
  try {
    playing.audio.pause();
    URL.revokeObjectURL(playing.url);
  } catch {
    /* ignore */
  }
  playing = null;
}

/** @param {RambleRecord} item */
function togglePlayback(item) {
  if (playing?.id === item.id) {
    stopPlayback();
    paintRambleView();
    return;
  }
  stopPlayback();
  if (!item.pcm) return;
  const url = URL.createObjectURL(pcmToWavBlob(item.pcm));
  const audio = new Audio(url);
  playing = { id: item.id, audio, url };
  audio.addEventListener("ended", () => {
    stopPlayback();
    paintRambleView();
  });
  audio.addEventListener("error", () => {
    stopPlayback();
    paintRambleView();
  });
  void audio.play().catch(() => {
    stopPlayback();
    paintRambleView();
  });
  paintRambleView();
}

/** @param {RambleRecord} item */
function downloadWav(item) {
  if (!item.pcm) return;
  const url = URL.createObjectURL(pcmToWavBlob(item.pcm));
  const a = document.createElement("a");
  a.href = url;
  a.download = `ramble-${item.createdAt.slice(0, 19).replace(/[:T]/g, "-")}.wav`;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function stopRecorderTracks() {
  const cur = recorder;
  if (!cur) return;
  recorder = null;
  window.clearInterval(cur.timer);
  try {
    cur.source?.disconnect();
    cur.node?.disconnect();
    if (cur.node) cur.node.port.onmessage = null;
  } catch {
    /* ignore */
  }
  for (const track of cur.stream?.getTracks() || []) track.stop();
  void cur.ctx.close().catch(() => undefined);
}

function startRecording() {
  if (recorder || !micSupported()) {
    lastSyncError = t("phone.micFailed");
    paintRambleView();
    return;
  }
  lastSyncError = "";
  stopPlayback();
  /** @type {AudioContext} */
  let ctx;
  try {
    ctx = new AudioContext();
    void ctx.resume().catch(() => undefined);
  } catch {
    lastSyncError = t("phone.micFailed");
    paintRambleView();
    return;
  }
  const mine = {
    ctx,
    stream: /** @type {MediaStream | null} */ (null),
    source: /** @type {MediaStreamAudioSourceNode | null} */ (null),
    node: /** @type {AudioWorkletNode | null} */ (null),
    pcm: /** @type {Downsampler | null} */ (null),
    length: 0,
    level: 0,
    timer: 0,
    starting: true,
  };
  recorder = mine;
  paintRambleView();
  void (async () => {
    try {
      mine.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      await ctx.audioWorklet.addModule("/mic-worklet.js");
      if (recorder !== mine) {
        for (const tr of mine.stream.getTracks()) tr.stop();
        void ctx.close().catch(() => undefined);
        return;
      }
      mine.source = ctx.createMediaStreamSource(mine.stream);
      mine.node = new AudioWorkletNode(ctx, "vibeforge-mic");
      const down = new Downsampler(ctx.sampleRate);
      mine.pcm = down;
      mine.node.port.onmessage = (event) => {
        down.push(event.data);
        mine.length += event.data.length;
        mine.level = loudness(event.data);
      };
      mine.source.connect(mine.node);
      mine.node.connect(ctx.destination);
      if (ctx.state !== "running") await ctx.resume();
      if (recorder !== mine) return;
      mine.starting = false;
      mine.timer = window.setInterval(() => {
        if (recorder !== mine) return;
        const sec = mine.length / mine.ctx.sampleRate;
        if (sec >= MAX_SECONDS) void finishRecording();
        else paintRecorderLive();
      }, 150);
      paintRambleView();
    } catch (err) {
      if (recorder === mine) stopRecorderTracks();
      lastSyncError = err?.name === "NotAllowedError" ? t("phone.micBlocked") : t("phone.micFailed");
      paintRambleView();
    }
  })();
}

function cancelRecording() {
  stopRecorderTracks();
  paintRambleView();
}

async function finishRecording() {
  const cur = recorder;
  if (!cur) return;
  if (cur.node) {
    try {
      cur.node.port.postMessage({ flush: true });
      await new Promise((resolve) => window.setTimeout(resolve, 25));
    } catch {
      /* ignore */
    }
  }
  const durationSec = cur.ctx.sampleRate ? cur.length / cur.ctx.sampleRate : 0;
  const pcmArr = cur.pcm ? cur.pcm.finish() : new Int16Array(0);
  stopRecorderTracks();
  if (pcmArr.byteLength < 3200) {
    lastSyncError = t("phone.micShort");
    paintRambleView();
    return;
  }
  const id = `rv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const copyBuffer = pcmArr.buffer.slice(pcmArr.byteOffset, pcmArr.byteOffset + pcmArr.byteLength);
  /** @type {RambleRecord} */
  const rec = {
    id,
    kind: "voice",
    createdAt: new Date().toISOString(),
    durationSec: Math.max(1, Math.round(durationSec)),
    note: draftNote.trim(),
    workspaceHint: draftHint,
    pcm: copyBuffer,
    byteLength: copyBuffer.byteLength,
    transcript: "",
    status: "offline",
    error: "",
    items: [],
    sentAt: null,
  };
  draftNote = "";
  await putRamble(rec);
  records = await listRambles();
  notifyCounts();
  listTab = "recordings";
  paintRambleView();
  const settings = loadRambleSettings();
  if (settings.autoSync && !state.error && state.token && !state.desk?.readOnly) {
    void syncRambles({ manual: false });
  }
}

async function saveTextRamble() {
  const text = draftText.trim();
  if (!text) return;
  const id = `rv_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  /** @type {RambleRecord} */
  const rec = {
    id,
    kind: "text",
    createdAt: new Date().toISOString(),
    durationSec: 0,
    note: draftNote.trim(),
    workspaceHint: draftHint,
    pcm: null,
    byteLength: 0,
    transcript: text,
    status: "offline",
    error: "",
    items: [],
    sentAt: null,
  };
  draftText = "";
  draftNote = "";
  await putRamble(rec);
  records = await listRambles();
  notifyCounts();
  listTab = "recordings";
  paintRambleView();
  const settings = loadRambleSettings();
  if (settings.autoSync && !state.error && state.token && !state.desk?.readOnly) {
    void syncRambles({ manual: false });
  }
}

// ---------------------------------------------------------------- UI rendering

/** @type {{ root?: HTMLElement, configPill?: HTMLButtonElement, body?: HTMLElement, settingsSheet?: import("./state.js").Sheet, meter?: HTMLElement, clock?: HTMLElement } | null} */
let ui = null;

export function ramblesPage() {
  void hydrateRambles();
  void refreshRambleMeta(false);
  void refreshRambleInbox(false);

  const configPill = el(
    "button",
    { class: "ghost ramble-config-pill", type: "button", onclick: () => openRambleSettings() },
    icon("sliders", 14),
    el("span", { class: "truncate" }, distillerChipText()),
  );
  const body = el("div", { class: "ramble-body" });
  const settingsBody = el("div", { class: "stack ramble-settings-body" });
  const settingsSheet = sheet(t("phone.ramble.settings"), settingsBody);
  const root = el(
    "section",
    { class: "rambles-view" },
    el(
      "div",
      { class: "top ramble-top" },
      el("h1", { class: "grow" }, t("phone.ramble.title")),
      configPill,
    ),
    body,
    settingsSheet,
  );
  ui = { root, configPill, body, settingsSheet };
  parts.rambleBody = /** @type {HTMLDivElement} */ (body);
  paintRambleView();
  return root;
}

export function updateRambles() {
  if (!ui || state.view !== "rambles") return;
  const label = ui.configPill?.querySelector("span");
  if (label && label.textContent !== distillerChipText()) label.textContent = distillerChipText();
  paintRecorderLive();
}

function paintRecorderLive() {
  if (!recorder || !ui?.meter || !ui?.clock) return;
  const lit = Math.round((recorder.level || 0) * METER_BARS);
  [...ui.meter.children].forEach((bar, idx) => {
    bar.className = idx < lit ? (idx >= METER_BARS - 3 ? "hot" : "on") : "";
  });
  ui.clock.textContent = formatDuration(recorder.length / recorder.ctx.sampleRate);
}

function openRambleSettings() {
  if (!ui?.settingsSheet) return;
  const body = /** @type {HTMLElement} */ (ui.settingsSheet.querySelector(".ramble-settings-body"));
  paintSettingsBody(body);
  ui.settingsSheet.open();
}

/** @param {HTMLElement} body */
function paintSettingsBody(body) {
  const settings = loadRambleSettings();
  const engines = meta?.engines ?? [];
  const activeEngineId = settings.engineId || meta?.defaultEngineId || engines[0]?.id || "";
  const activeEngine = engines.find((e) => e.id === activeEngineId);

  const cliSelect = el(
    "select",
    {
      "aria-label": t("phone.ramble.cli"),
      onchange: () => {
        const nextId = cliSelect.value;
        saveRambleSettings({ engineId: nextId, model: "", effort: "" });
        paintSettingsBody(body);
        paintRambleView();
      },
    },
    engines.length
      ? engines.map((eng) =>
          el(
            "option",
            { value: eng.id },
            `${eng.label} · ${eng.company}${eng.available ? "" : ` ${t("common.notOnPath")}`}`,
          ),
        )
      : el("option", { value: activeEngineId }, activeEngineId || t("phone.ramble.cliNone")),
  );
  cliSelect.value = activeEngineId;

  const modelList = activeEngine?.models ?? [];
  const customMode = Boolean(settings.model && !modelList.some((m) => m.id === settings.model));
  const modelSelect = el(
    "select",
    {
      "aria-label": t("phone.ramble.model"),
      onchange: () => {
        if (modelSelect.value === "__custom__") {
          customModelWrap.hidden = false;
          customModelInput.focus();
          return;
        }
        customModelWrap.hidden = true;
        saveRambleSettings({ model: modelSelect.value });
        paintSettingsBody(body);
        paintRambleView();
      },
    },
    el("option", { value: "" }, t("phone.ramble.modelDefault")),
    modelList.map((m) => el("option", { value: m.id }, m.id)),
    el("option", { value: "__custom__" }, t("phone.ramble.modelCustom")),
  );
  modelSelect.value = customMode ? "__custom__" : settings.model;

  const customModelInput = el("input", {
    type: "text",
    value: customMode ? settings.model : "",
    placeholder: t("orch.modelPlaceholder"),
    autocapitalize: "off",
    autocorrect: "off",
    spellcheck: "false",
    onchange: () => {
      saveRambleSettings({ model: customModelInput.value.trim() });
      paintRambleView();
    },
  });
  const customModelWrap = el("label", { hidden: !customMode }, t("phone.ramble.modelCustom"), customModelInput);

  const selectedModelInfo = modelList.find((m) => m.id === settings.model);
  const efforts = selectedModelInfo?.efforts?.length ? selectedModelInfo.efforts : activeEngine?.efforts ?? [];

  const effortGroup = efforts.length
    ? el(
        "div",
        { class: "ramble-effort-row", role: "group", "aria-label": t("phone.ramble.effort") },
        ["", ...efforts].map((lvl) => {
          const active = (settings.effort || "") === lvl;
          return el(
            "button",
            {
              class: active ? "pill-btn active" : "pill-btn",
              type: "button",
              "aria-pressed": String(active),
              onclick: () => {
                saveRambleSettings({ effort: lvl });
                paintSettingsBody(body);
                paintRambleView();
              },
            },
            lvl || t("phone.ramble.effortDefault"),
          );
        }),
      )
    : null;

  const paired = computers().filter((c) => c.token);
  /** @type {HTMLSelectElement | null} */
  let computerSelect = null;
  if (paired.length > 1) {
    const select = el(
      "select",
      {
        "aria-label": t("phone.ramble.computer"),
        onchange: () => {
          saveRambleSettings({ targetComputer: select.value });
          void refreshRambleMeta(true);
          void refreshRambleInbox(true);
          paintRambleView();
        },
      },
      paired.map((c) => el("option", { value: c.url }, computerLabel(c))),
    );
    select.value = settings.targetComputer || state.base;
    computerSelect = select;
  }

  const autoSwitch = toggleRow(
    t("phone.ramble.autoSync"),
    t("phone.ramble.autoSyncHint"),
    settings.autoSync,
    (next) => {
      saveRambleSettings({ autoSync: next });
      paintSettingsBody(body);
    },
  );
  const keepAudioSwitch = toggleRow(
    t("phone.ramble.keepAudio"),
    t("phone.ramble.keepAudioHint"),
    settings.keepAudio,
    (next) => {
      saveRambleSettings({ keepAudio: next });
      paintSettingsBody(body);
    },
  );

  body.replaceChildren(
    el(
      "div",
      { class: "card stack" },
      el("label", {}, t("phone.ramble.cli"), cliSelect),
      el("label", {}, t("phone.ramble.model"), modelSelect),
      customModelWrap,
      effortGroup ? el("div", { class: "stack-tight" }, el("span", { class: "field-label" }, t("phone.ramble.effort")), effortGroup) : null,
      computerSelect ? el("label", {}, t("phone.ramble.computer"), computerSelect) : null,
    ),
    el("div", { class: "card home-settings" }, autoSwitch, keepAudioSwitch),
    el("p", { class: "small faint" }, t("phone.ramble.privacyNote")),
  );
}

/**
 * @param {string} label
 * @param {string} hint
 * @param {boolean} on
 * @param {(next: boolean) => void} onChange
 */
function toggleRow(label, hint, on, onChange) {
  return el(
    "button",
    {
      class: on ? "switch on" : "switch",
      type: "button",
      role: "switch",
      "aria-checked": String(on),
      onclick: () => onChange(!on),
    },
    el("span", { class: "copy" }, el("span", { class: "label" }, label), el("span", { class: "hint" }, hint)),
    el("span", { class: "knob", "aria-hidden": "true" }),
  );
}

export function paintRambleView() {
  if (!ui?.body || !ui.body.isConnected) return;
  const label = ui.configPill?.querySelector("span");
  if (label) label.textContent = distillerChipText();

  const offlineCount = records.filter((item) => item.status === "offline" || item.status === "error").length;
  const connected = Boolean(state.token && !state.error);
  const canHear = meta ? meta.canHear : true;

  const modeSwitch = el(
    "div",
    { class: "segmented", role: "tablist" },
    el(
      "button",
      {
        class: captureMode === "voice" ? "seg-btn active" : "seg-btn",
        type: "button",
        role: "tab",
        "aria-selected": String(captureMode === "voice"),
        onclick: () => {
          captureMode = "voice";
          paintRambleView();
        },
      },
      icon("rambles", 15),
      t("phone.ramble.voice"),
    ),
    el(
      "button",
      {
        class: captureMode === "text" ? "seg-btn active" : "seg-btn",
        type: "button",
        role: "tab",
        "aria-selected": String(captureMode === "text"),
        onclick: () => {
          captureMode = "text";
          paintRambleView();
        },
      },
      icon("text", 15),
      t("phone.ramble.text"),
    ),
  );

  const hintOptions = meta?.workspaces ?? [];
  const hintSelect = el(
    "select",
    {
      class: "ramble-hint-select",
      "aria-label": t("phone.ramble.targetHint"),
      onchange: () => {
        draftHint = hintSelect.value;
      },
    },
    el("option", { value: "" }, t("phone.ramble.targetAuto")),
    el("option", { value: NEW_HINT }, t("phone.ramble.targetNew")),
    hintOptions.map((ws) => el("option", { value: ws.name }, ws.name)),
  );
  hintSelect.value = draftHint;

  const noteInput = el("input", {
    type: "text",
    class: "ramble-note-input",
    placeholder: t("phone.ramble.notePlaceholder"),
    "aria-label": t("phone.ramble.notePlaceholder"),
    value: draftNote,
    oninput: () => {
      draftNote = noteInput.value;
    },
  });

  /** @type {HTMLElement} */
  let captureArea;
  if (captureMode === "voice") {
    const meter = el(
      "div",
      { class: "ramble-meter", hidden: !recorder, "aria-hidden": "true" },
      Array.from({ length: METER_BARS }, () => el("i")),
    );
    const clock = el("span", { class: "ramble-clock", hidden: !recorder }, "0:00");
    ui.meter = meter;
    ui.clock = clock;

    const supported = micSupported();
    const recordBtn = el(
      "button",
      {
        class: recorder ? "ramble-record-btn recording" : "ramble-record-btn",
        type: "button",
        disabled: !supported,
        "aria-label": recorder ? t("phone.ramble.stop") : t("phone.ramble.record"),
        onclick: () => {
          if (recorder) void finishRecording();
          else startRecording();
        },
      },
      el("span", { class: "ramble-record-core" }, icon(recorder ? "stop" : "rambles", 28)),
    );
    captureArea = el(
      "div",
      { class: "ramble-studio" },
      !canHear && connected ? el("p", { class: "small warn-text" }, t("phone.ramble.noSpeechModel")) : null,
      recordBtn,
      el("div", { class: "ramble-studio-status" }, recorder ? t("voice.listening") : t("phone.ramble.subtitle")),
      meter,
      clock,
      recorder
        ? el("button", { class: "ghost small-btn", type: "button", onclick: cancelRecording }, t("common.cancel"))
        : null,
      !supported ? el("p", { class: "small faint" }, t("phone.micFailed")) : null,
    );
  } else {
    const area = el("textarea", {
      class: "ramble-text-area",
      placeholder: t("phone.ramble.textPlaceholder"),
      "aria-label": t("phone.ramble.text"),
      oninput: () => {
        draftText = area.value;
      },
    });
    area.value = draftText;
    captureArea = el(
      "div",
      { class: "stack" },
      area,
      el("button", { class: "btn", type: "button", onclick: () => void saveTextRamble() }, t("phone.ramble.saveText")),
    );
  }

  const studioCard = el(
    "article",
    { class: "card stack ramble-card-studio" },
    modeSwitch,
    captureArea,
    el("div", { class: "ramble-meta-inputs" }, hintSelect, noteInput),
  );

  const queueBar =
    offlineCount > 0 || syncing || lastSyncError
      ? el(
          "div",
          { class: `ramble-queue-bar${lastSyncError ? " has-error" : ""}` },
          el(
            "span",
            { class: "grow small" },
            syncing
              ? t(records.some((item) => item.status === "transcribing") ? "phone.ramble.status.transcribing" : "phone.ramble.status.distilling")
              : lastSyncError
                ? lastSyncError
                : connected
                  ? tCount("phone.ramble.queued", offlineCount)
                  : t("phone.ramble.offlineHint"),
          ),
          offlineCount > 0
            ? el(
                "button",
                {
                  class: "ghost small-btn",
                  type: "button",
                  disabled: syncing || !connected,
                  onclick: () => void syncRambles({ manual: true }),
                },
                icon("refresh", 14),
                t("phone.ramble.processNow"),
              )
            : null,
        )
      : null;

  const listSwitch = el(
    "div",
    { class: "segmented", role: "tablist" },
    el(
      "button",
      {
        class: listTab === "recordings" ? "seg-btn active" : "seg-btn",
        type: "button",
        role: "tab",
        "aria-selected": String(listTab === "recordings"),
        onclick: () => {
          listTab = "recordings";
          paintRambleView();
        },
      },
      `${t("phone.ramble.recordings")} (${records.length})`,
    ),
    el(
      "button",
      {
        class: listTab === "inbox" ? "seg-btn active" : "seg-btn",
        type: "button",
        role: "tab",
        "aria-selected": String(listTab === "inbox"),
        onclick: () => {
          listTab = "inbox";
          void refreshRambleInbox(true);
          paintRambleView();
        },
      },
      `${t("phone.ramble.inbox")} (${inboxItems.length || meta?.inboxCount || 0})`,
    ),
  );

  const listNode =
    listTab === "recordings"
      ? records.length
        ? el("div", { class: "stack" }, records.map(recordCard))
        : el("div", { class: "card empty-card" }, icon("rambles", 22), el("p", { class: "small muted" }, t("phone.ramble.empty")))
      : inboxItems.length
        ? el("div", { class: "stack" }, inboxItems.map(inboxCard))
        : el("div", { class: "card empty-card" }, icon("inbox", 22), el("p", { class: "small muted" }, t("phone.ramble.inboxEmpty")));

  ui.body.replaceChildren(...[studioCard, queueBar, listSwitch, listNode].filter(/** @return {node is HTMLElement} */ (node) => Boolean(node)));
  paintRecorderLive();
}

/** @param {RambleRecord} item */
function recordCard(item) {
  const when = new Date(item.createdAt).toLocaleString(document.documentElement.lang || undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  const metaBits = [
    when,
    item.kind === "voice" ? formatDuration(item.durationSec) : t("phone.ramble.text"),
    item.byteLength ? formatBytes(item.byteLength) : "",
    item.workspaceHint ? (item.workspaceHint === NEW_HINT ? t("phone.ramble.targetNew") : item.workspaceHint) : "",
  ].filter(Boolean);

  const isPlaying = playing?.id === item.id;
  const playBtn = item.pcm
    ? el(
        "button",
        { class: "ghost small-btn", type: "button", onclick: () => togglePlayback(item) },
        icon(isPlaying ? "pause" : "play", 13),
        t(isPlaying ? "phone.ramble.pause" : "phone.ramble.play"),
      )
    : null;
  const exportBtn = item.pcm
    ? el(
        "button",
        { class: "ghost small-btn", type: "button", "aria-label": t("phone.ramble.export"), title: t("phone.ramble.export"), onclick: () => downloadWav(item) },
        icon("download", 13),
      )
    : null;
  const actionBtn =
    item.status === "error" || item.status === "offline"
      ? el(
          "button",
          {
            class: "ghost small-btn",
            type: "button",
            disabled: syncing || !state.token || Boolean(state.error),
            onclick: () => void syncRambles({ manual: true, onlyId: item.id }),
          },
          t(item.status === "error" ? "phone.ramble.retry" : "phone.ramble.processNow"),
        )
      : item.status === "sent" && item.transcript
        ? el(
            "button",
            {
              class: "ghost small-btn",
              type: "button",
              disabled: syncing || !state.token || Boolean(state.error),
              onclick: () => void syncRambles({ manual: true, onlyId: item.id, redistill: true }),
            },
            t("phone.ramble.redistill"),
          )
        : null;
  const delBtn = el(
    "button",
    {
      class: "ghost danger small-btn",
      type: "button",
      "aria-label": t("common.delete"),
      title: t("common.delete"),
      onclick: async () => {
        if (playing?.id === item.id) stopPlayback();
        await deleteRamble(item.id);
        records = await listRambles();
        notifyCounts();
        paintRambleView();
      },
    },
    icon("trash", 13),
  );

  return el(
    "article",
    { class: `card ramble-item status-${item.status}` },
    el(
      "div",
      { class: "row" },
      el("span", { class: "grow title" }, item.note || (item.items[0]?.title ?? (item.kind === "text" ? item.transcript.slice(0, 56) : t("phone.ramble.title")))),
      el("span", { class: `status-pill ${item.status}` }, t(`phone.ramble.status.${item.status}`)),
    ),
    el("div", { class: "small faint" }, metaBits.join(" · ")),
    item.error ? el("p", { class: "small warn-text" }, item.error) : null,
    item.items.length
      ? el(
          "div",
          { class: "ramble-results" },
          item.items.map((res) =>
            el(
              "div",
              { class: "ramble-result-row" },
              el("span", { class: "grow" }, res.title),
              res.targetName
                ? el("span", { class: `chip ${res.targetKind === "new" ? "waiting" : "working"}` }, res.targetName)
                : null,
            ),
          ),
        )
      : null,
    item.transcript
      ? el(
          "details",
          { class: "ramble-transcript-box" },
          el("summary", { class: "small faint" }, t("phone.ramble.transcript")),
          el("p", { class: "small muted" }, item.transcript),
        )
      : null,
    el("div", { class: "ramble-item-actions" }, playBtn, exportBtn, actionBtn, el("span", { class: "grow" }), delBtn),
  );
}

/** @param {RambleItem} item */
function inboxCard(item) {
  const target = targetComputerInfo();
  const targetBadge =
    item.targetKind === "existing" && item.targetName
      ? el("span", { class: "chip working" }, item.targetName)
      : item.targetKind === "new" && item.targetName
        ? el("span", { class: "chip waiting" }, t("orch.ramble.newProject", { name: item.targetName }))
        : el("span", { class: "chip done" }, t("orch.ramble.general"));
  return el(
    "article",
    { class: "card ramble-item" },
    el("div", { class: "row" }, el("span", { class: "grow title" }, item.title), targetBadge),
    el("p", { class: "small muted ramble-inbox-prompt" }, item.prompt),
    el(
      "div",
      { class: "ramble-item-actions" },
      el(
        "button",
        {
          class: "btn small-btn",
          type: "button",
          disabled: state.busy || !target,
          onclick: async () => {
            if (!target) return;
            await withBusy(async () => {
              await post("/api/rambles/inbox/send", { id: item.id });
              inboxItems = inboxItems.filter((entry) => entry.id !== item.id);
              paintRambleView();
            });
          },
        },
        icon("send", 13),
        t("phone.ramble.sendToViby"),
      ),
      el("span", { class: "grow" }),
      el(
        "button",
        {
          class: "ghost danger small-btn",
          type: "button",
          disabled: state.busy || !target,
          "aria-label": t("common.delete"),
          onclick: async () => {
            if (!target) return;
            await withBusy(async () => {
              await post("/api/rambles/inbox/delete", { id: item.id });
              inboxItems = inboxItems.filter((entry) => entry.id !== item.id);
              paintRambleView();
            });
          },
        },
        icon("trash", 13),
      ),
    ),
  );
}
