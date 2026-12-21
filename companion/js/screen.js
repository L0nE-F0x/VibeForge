// @ts-check
// Live remote desktop overlay for the VibeForge phone PWA: streams the computer's Wayland screen
// over an authenticated WebSocket bridged to an on-demand private wayvnc socket, with Touchpad and
// Direct multi-touch gestures, pinch-to-zoom, phone keyboard + extra keys, monitor & workspace
// switching, two-way clipboard, Snap-to-Viby, and simultaneous docked Call with Viby.
//
// Touchpad/Direct gestures, extra keys, and RFB streaming design inspired by Mobile Remote
// by Max T Media (https://github.com/maxamillionthieme-a11y/mobile-remote, MIT License).

import { call } from "./api.js";
import { canCall, onCall, onCallChange, setCallDocked, setCallScreenOpener, startCall } from "./call.js";
import { el, sheet } from "./dom.js";
import { fKey, KEY, keysymForCodePoint, keysymForDomKey } from "./keysyms.js";
import { attachOrchImage } from "./maestro.js";
import { setView, update } from "./pages.js";
import { state } from "./state.js";
import { t } from "./words.js";

const OP_RESIZE = 0x01;
const OP_JPEG = 0x02;
const OP_FILL = 0x03;
const OP_COPY = 0x04;
const OP_RGBA = 0x05;
const OP_COMMIT = 0x06;
const OP_POINTER = 0x10;
const OP_KEY = 0x11;

const BTN_LEFT = 1;
const BTN_RIGHT = 4;
const BTN_WHEEL_UP = 8;
const BTN_WHEEL_DOWN = 16;
const BTN_WHEEL_LEFT = 32;
const BTN_WHEEL_RIGHT = 64;

const MODE_KEY = "vibeforge-screen-mode";
const QUALITY_KEY = "vibeforge-screen-quality";

/** How many tries in a row may fail before the page stops trying by itself and asks to be tapped. */
const RETRY_LIMIT = 5;
/** How long the page may be in the background before the screen session is closed (the computer stops its wayvnc). */
const AWAY_CLOSE_MS = 20_000;
/** Timeout waiting for the WebSocket upgrade handshake to finish over Tailscale or mobile data. */
const WS_CONNECT_TIMEOUT_MS = 10_000;
/** Timeout waiting for the first resize/commit frame after the WebSocket opens. */
const FIRST_FRAME_TIMEOUT_MS = 12_000;
/** Close codes that mean the session is over for a reason retrying won't change (src/core/companion-screen.ts). */
const CLOSE_LOCKED = 4023;
const CLOSE_SCREEN_OFF = 4024;
const CLOSE_UNPAIRED = 4025;

/** @typedef {"off" | "once" | "locked"} ModState */
/** @typedef {"touchpad" | "direct"} MouseMode */
/** @typedef {{ name: string, width: number, height: number, focused: boolean }} ScreenMonitor */
/** @typedef {{ id: number, name: string, monitor: string, windows: number, active: boolean }} ScreenWorkspace */
/**
 * @typedef {object} ScreenInfo
 * @property {boolean} available
 * @property {string} [reason]
 * @property {string} [installHint]
 * @property {string} [compositor]
 * @property {ScreenMonitor[]} monitors
 * @property {string} activeMonitor
 * @property {ScreenWorkspace[]} workspaces
 * @property {number | null} activeWorkspace
 * @property {boolean} canSwitchWorkspace
 * @property {boolean} canFocusApp
 * @property {boolean} canPower
 * @property {boolean} [readOnly]
 * @property {string} [ticket]
 */

/**
 * @typedef {object} ScreenSession
 * @property {{ url: string, token: string }} computer
 * @property {boolean} closed
 * @property {WebSocket | null} ws
 * @property {number} retryTimer
 * @property {number} connectTimer
 * @property {number} frameTimer
 * @property {number} retryDelay
 * @property {number} retries Tries in a row that failed.
 * @property {boolean} gotFrame True once at least one frame/resize arrived on the current socket.
 * @property {string} lastError Most recent error detail shown while retrying.
 * @property {number} awayTimer
 * @property {boolean} away Closed because the page went to the background; picked up again when it is back.
 * @property {() => void} onVisibility
 * @property {() => void} onOnline
 * @property {number} statsTimer
 * @property {number} raf
 * @property {boolean} dirty
 * @property {number} desktopW
 * @property {number} desktopH
 * @property {number} pointerX
 * @property {number} pointerY
 * @property {number} buttons
 * @property {number} scale
 * @property {number} offX
 * @property {number} offY
 * @property {boolean} fitted
 * @property {MouseMode} mode
 * @property {number} quality
 * @property {string} activeMonitor
 * @property {boolean} readOnly
 * @property {boolean} barOpen
 * @property {boolean} kbOpen
 * @property {ScreenInfo | null} info
 * @property {string} clipboard
 * @property {number} frames
 * @property {number} bytesIn
 * @property {number} fps
 * @property {number} kbps
 * @property {boolean} connected
 * @property {Promise<void>} paintQueue
 * @property {any} wake
 * @property {{ ctrl: ModState, alt: ModState, shift: ModState, superKey: ModState }} mods
 * @property {HTMLCanvasElement} backing
 * @property {CanvasRenderingContext2D} backingCtx
 * @property {HTMLCanvasElement} canvas
 * @property {CanvasRenderingContext2D} ctx
 * @property {HTMLTextAreaElement} ime
 * @property {HTMLDivElement} root
 * @property {HTMLDivElement} stage
 * @property {HTMLDivElement} hudGroup
 * @property {HTMLSpanElement} statusLed
 * @property {HTMLSpanElement} statusText
 * @property {HTMLSpanElement} readOnlyBadge
 * @property {HTMLButtonElement} modeBtn
 * @property {HTMLButtonElement} kbBtn
 * @property {HTMLButtonElement} callBtn
 * @property {HTMLButtonElement} snapBtn
 * @property {HTMLButtonElement} toggleBtn
 * @property {HTMLDivElement} keysBar
 * @property {Map<string, HTMLButtonElement>} modButtons
 * @property {HTMLDivElement} toast
 * @property {number} toastTimer
 * @property {HTMLDivElement} overlay
 * @property {import("./state.js").Sheet} moreSheet
 * @property {HTMLDivElement} moreBody
 * @property {() => void} unsubCall
 * @property {() => void} onResizeWin
 * @property {() => void} onPopState
 * @property {boolean} pushedHistory
 */

/** @type {ScreenSession | null} */
let active = null;

// Register opener so fullscreen Call screen can jump straight to Screen while staying on the call.
setCallScreenOpener(() => openScreen());

export function screenOpen() {
  return active !== null;
}

export function canScreen() {
  return Boolean(state.desk?.screen ?? state.orch?.screen);
}

/** Crisp monitor SVG icon (16×16). */
function iconMonitor() {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "square");
  svg.setAttribute("stroke-linejoin", "miter");
  svg.setAttribute("aria-hidden", "true");
  const rect = document.createElementNS(ns, "rect");
  rect.setAttribute("x", "2.5");
  rect.setAttribute("y", "3.5");
  rect.setAttribute("width", "19");
  rect.setAttribute("height", "13");
  const stand = document.createElementNS(ns, "path");
  stand.setAttribute("d", "M8.5 20.5h7M12 16.5v4");
  svg.append(rect, stand);
  return svg;
}

/** @param {string} d */
function iconPath(d) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "18");
  svg.setAttribute("height", "18");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.9");
  svg.setAttribute("stroke-linecap", "square");
  svg.setAttribute("stroke-linejoin", "miter");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

/** The Screen button for the Viby panel (sits right beside Call). */
export function screenButton() {
  return el(
    "button",
    {
      class: "ghost screen-open",
      type: "button",
      hidden: true,
      title: t("phone.screen.openTip"),
      "aria-label": t("phone.screen.open"),
      onclick: () => openScreen(),
    },
    iconMonitor(),
    el("span", {}, t("phone.screen.open")),
  );
}

/** @param {HTMLButtonElement} button */
export function paintScreenButton(button) {
  button.hidden = !canScreen() && !active;
  button.classList.toggle("on", Boolean(active));
}

function savedMode() {
  return localStorage.getItem(MODE_KEY) === "direct" ? "direct" : "touchpad";
}

function savedQuality() {
  const n = Number(localStorage.getItem(QUALITY_KEY));
  return n === 2 || n === 6 || n === 9 ? n : 6;
}

/** Opens the fullscreen edge-to-edge Remote Screen overlay. */
export function openScreen() {
  if (active) return;
  const backing = document.createElement("canvas");
  backing.width = 1;
  backing.height = 1;
  const backingCtx = /** @type {CanvasRenderingContext2D} */ (backing.getContext("2d"));
  const canvas = /** @type {HTMLCanvasElement} */ (el("canvas", { class: "screen-canvas" }));
  const ctx = /** @type {CanvasRenderingContext2D} */ (canvas.getContext("2d"));

  const statusLed = el("span", { class: "px working", "aria-hidden": "true" });
  const statusText = el("span", { class: "screen-stats" }, "…");
  const readOnlyBadge = el("span", { class: "pill waiting screen-ro", hidden: true }, t("phone.screen.readOnly"));
  const modeBtn = el("button", { class: "screen-hud-btn", type: "button" });
  const kbBtn = el("button", { class: "screen-hud-btn", type: "button", title: t("phone.screen.keyboard"), "aria-label": t("phone.screen.keyboard") }, iconPath("M2 6h20v12H2zM6 10h2M11 10h2M16 10h2M7 14h10"));
  const fitBtn = el("button", { class: "screen-hud-btn", type: "button", title: t("phone.screen.fit"), "aria-label": t("phone.screen.fit") }, iconPath("M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"));
  const snapBtn = el("button", { class: "screen-hud-btn", type: "button", title: t("phone.screen.snapTip"), "aria-label": t("phone.screen.snap") }, iconPath("M4 7h4l2-2h4l2 2h4v12H4zM12 10a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"));
  const callBtn = el("button", { class: "screen-hud-btn", type: "button", title: t("phone.call.startTip"), "aria-label": t("phone.call.start") }, iconPath("M6.5 3.5l3 1.5-1.5 3a12 12 0 0 0 6 6l3-1.5 1.5 3v3a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 3.5 5.7 2 2 0 0 1 5.5 3.5z"));
  const moreBtn = el("button", { class: "screen-hud-btn", type: "button", title: t("phone.screen.more"), "aria-label": t("phone.screen.more") }, iconPath("M12 5h.01M12 12h.01M12 19h.01"));
  const closeBtn = el("button", { class: "screen-hud-btn screen-hud-close", type: "button", title: t("common.close"), "aria-label": t("common.close") }, iconPath("M6 6l12 12M18 6L6 18"));
  const toggleBtn = el("button", { class: "screen-hud-toggle", type: "button", title: t("phone.screen.more"), "aria-label": t("phone.screen.more") }, "▴");

  const statusChip = el("div", { class: "screen-chip" }, statusLed, statusText, readOnlyBadge);
  const hudBar = el("div", { class: "screen-hud-bar" }, modeBtn, kbBtn, fitBtn, snapBtn, callBtn, moreBtn, closeBtn);
  const hudGroup = el("div", { class: "screen-hud-group" }, statusChip, hudBar);
  const hud = el("div", { class: "screen-hud" }, hudGroup, toggleBtn);

  const toast = el("div", { class: "screen-toast", role: "status", "aria-live": "polite", hidden: true });
  const overlay = el("div", { class: "screen-status-overlay", hidden: true });
  const ime = el("textarea", {
    class: "screen-ime",
    autocapitalize: "off",
    autocomplete: "off",
    autocorrect: "off",
    spellcheck: "false",
    "aria-label": t("phone.screen.keyboard"),
  });
  const stage = el("div", { class: "screen-stage" }, canvas, hud, toast, overlay, ime);

  const modButtons = new Map();
  const keysBar = el("div", { class: "screen-keys", hidden: true });
  const moreBody = el("div", { class: "stack screen-more-body" });
  const moreSheet = sheet(t("phone.screen.title"), moreBody);

  const root = el(
    "div",
    { class: "screen-overlay", role: "dialog", "aria-modal": "true", "aria-label": t("phone.screen.title") },
    stage,
    keysBar,
    moreSheet,
  );

  /** @type {ScreenSession} */
  const s = {
    computer: { url: state.base, token: state.token },
    closed: false,
    ws: null,
    retryTimer: 0,
    connectTimer: 0,
    frameTimer: 0,
    retryDelay: 1000,
    retries: 0,
    gotFrame: false,
    lastError: "",
    awayTimer: 0,
    away: false,
    onVisibility: () => undefined,
    onOnline: () => undefined,
    statsTimer: 0,
    raf: 0,
    dirty: false,
    desktopW: 0,
    desktopH: 0,
    pointerX: 0,
    pointerY: 0,
    buttons: 0,
    scale: 1,
    offX: 0,
    offY: 0,
    fitted: true,
    mode: savedMode(),
    quality: savedQuality(),
    activeMonitor: "",
    readOnly: false,
    barOpen: true,
    kbOpen: false,
    info: null,
    clipboard: "",
    frames: 0,
    bytesIn: 0,
    fps: 0,
    kbps: 0,
    connected: false,
    paintQueue: Promise.resolve(),
    wake: null,
    mods: { ctrl: "off", alt: "off", shift: "off", superKey: "off" },
    backing,
    backingCtx,
    canvas,
    ctx,
    ime,
    root,
    stage,
    hudGroup,
    statusLed,
    statusText,
    readOnlyBadge,
    modeBtn,
    kbBtn,
    callBtn,
    snapBtn,
    toggleBtn,
    keysBar,
    modButtons,
    toast,
    toastTimer: 0,
    overlay,
    moreSheet,
    moreBody,
    unsubCall: () => undefined,
    onResizeWin: () => undefined,
    onPopState: () => undefined,
    pushedHistory: false,
  };

  active = s;
  state.screenOpen = true;
  buildExtraKeys(s);
  wireGestures(s);
  wireKeyboard(s);

  modeBtn.onclick = () => {
    s.mode = s.mode === "touchpad" ? "direct" : "touchpad";
    localStorage.setItem(MODE_KEY, s.mode);
    paintHud(s);
    scheduleDraw(s);
    flashToast(s, s.mode === "touchpad" ? t("phone.screen.touchpadHint") : t("phone.screen.directHint"));
  };
  kbBtn.onclick = () => toggleKeyboard(s);
  fitBtn.onclick = () => {
    fitView(s);
    scheduleDraw(s);
  };
  snapBtn.onclick = () => snapToViby(s);
  callBtn.onclick = () => {
    if (onCall()) {
      setCallDocked(false);
    } else if (canCall()) {
      startCall({ docked: true });
    }
  };
  moreBtn.onclick = () => {
    paintMoreSheet(s);
    s.moreSheet.open();
  };
  closeBtn.onclick = () => closeScreen();
  toggleBtn.onclick = () => {
    s.barOpen = !s.barOpen;
    paintHud(s);
  };

  s.unsubCall = onCallChange(() => {
    if (active === s) paintHud(s);
  });
  // If a Viby call is already active, dock it neatly over the live screen!
  if (onCall()) setCallDocked(true);

  const onResizeWin = () => {
    if (active !== s) return;
    sizeCanvas(s);
    if (s.fitted) fitView(s);
    else clamp(s);
    if (s.mode === "touchpad") follow(s);
    scheduleDraw(s);
  };
  s.onResizeWin = onResizeWin;
  window.addEventListener("resize", onResizeWin);
  window.visualViewport?.addEventListener("resize", onResizeWin);

  // Push a history entry so pressing the phone's Back button closes the Screen overlay cleanly.
  if (window.history?.pushState) {
    window.history.pushState({ view: state.view, sessionQuery: { ...state.sessionQuery }, screenOverlay: true }, "");
    s.pushedHistory = true;
    s.onPopState = () => {
      if (active === s && !s.closed) {
        s.pushedHistory = false;
        closeScreen();
      }
    };
    window.addEventListener("popstate", s.onPopState);
  }

  document.body.append(root);
  sizeCanvas(s);
  paintHud(s);
  showStatusCard(s, t("phone.screen.connecting"), "", true);
  update();

  s.statsTimer = window.setInterval(() => {
    if (s.closed) return;
    s.fps = s.frames;
    s.frames = 0;
    s.kbps = Math.round(s.bytesIn / 1024);
    s.bytesIn = 0;
    paintHud(s);
  }, 1000);

  // In the background the stream is of no use, and the computer keeps wayvnc running for it: closed
  // after a short while, and picked up again (with the wake lock the browser took away) on return.
  s.onVisibility = () => {
    if (active !== s || s.closed) return;
    window.clearTimeout(s.awayTimer);
    if (document.hidden) {
      s.awayTimer = window.setTimeout(() => {
        if (active !== s || s.closed || !document.hidden) return;
        s.away = true;
        window.clearTimeout(s.retryTimer);
        const ws = s.ws;
        s.ws = null;
        s.connected = false;
        try {
          ws?.close(1000, "away");
        } catch {
          /* ignore */
        }
        showStatusCard(s, t("phone.screen.disconnected"), t("phone.screen.away"), false);
        paintHud(s);
      }, AWAY_CLOSE_MS);
      return;
    }
    void keepAwake(s);
    if (s.away || !s.connected) retryNow(s);
  };
  document.addEventListener("visibilitychange", s.onVisibility);
  s.onOnline = () => {
    if (active === s && !s.closed && !s.connected) retryNow(s);
  };
  window.addEventListener("online", s.onOnline);

  void keepAwake(s);
  void connect(s);
}

/** Keeps the phone's screen on while the overlay is open. The browser drops the lock whenever the page is hidden. @param {ScreenSession} s */
async function keepAwake(s) {
  try {
    const wake = await /** @type {any} */ (navigator).wakeLock?.request("screen");
    if (s.closed) void wake?.release?.().catch?.(() => undefined);
    else if (wake) s.wake = wake;
  } catch {
    /* optional */
  }
}

export function closeScreen() {
  const s = active;
  if (!s || s.closed) return;
  s.closed = true;
  active = null;
  state.screenOpen = false;
  window.clearTimeout(s.retryTimer);
  clearConnTimers(s);
  window.clearTimeout(s.awayTimer);
  window.clearTimeout(s.toastTimer);
  window.clearInterval(s.statsTimer);
  window.cancelAnimationFrame(s.raf);
  document.removeEventListener("visibilitychange", s.onVisibility);
  window.removeEventListener("online", s.onOnline);
  window.removeEventListener("resize", s.onResizeWin);
  window.visualViewport?.removeEventListener("resize", s.onResizeWin);
  window.removeEventListener("popstate", s.onPopState);
  if (s.pushedHistory && window.history?.state?.screenOverlay) {
    s.pushedHistory = false;
    window.history.back();
  }
  s.unsubCall();
  try {
    s.ws?.close(1000, "closed");
  } catch {
    /* ignore */
  }
  s.ws = null;
  void s.wake?.release?.().catch?.(() => undefined);
  s.root.remove();
  // If a Viby voice call is still running, bring its full call view back so it never gets stranded.
  if (onCall()) setCallDocked(false);
  update();
}

/** @param {ScreenSession} s */
function clearConnTimers(s) {
  window.clearTimeout(s.connectTimer);
  s.connectTimer = 0;
  window.clearTimeout(s.frameTimer);
  s.frameTimer = 0;
}

/** @param {ScreenSession} s */
function closeSocket(s) {
  const prev = s.ws;
  s.ws = null;
  if (!prev) return;
  try {
    prev.close(1000, "reconnect");
  } catch {
    /* ignore */
  }
}

/** Mark the stream live once the first resize or commit frame has actually arrived. @param {ScreenSession} s */
function markReady(s) {
  window.clearTimeout(s.frameTimer);
  s.frameTimer = 0;
  if (s.gotFrame) return;
  s.gotFrame = true;
  s.connected = true;
  s.retries = 0;
  s.retryDelay = 1000;
  s.lastError = "";
  s.overlay.hidden = true;
  paintHud(s);
}

/** @param {ScreenSession} s @param {string} [output] */
async function connect(s, output) {
  if (s.closed || s.away) return;
  window.clearTimeout(s.retryTimer);
  clearConnTimers(s);
  closeSocket(s);
  s.gotFrame = false;
  s.connected = false;
  paintHud(s);
  showStatusCard(
    s,
    s.desktopW || s.retries > 0 ? t("phone.screen.reconnecting") : t("phone.screen.connecting"),
    s.lastError,
    true,
    s.retries > 0,
  );
  try {
    const res = /** @type {ScreenInfo} */ (
      await call("/api/screen/ticket", {
        method: "POST",
        body: JSON.stringify({ ...(output ? { output } : s.activeMonitor ? { output: s.activeMonitor } : {}), quality: s.quality }),
        timeout: 15_000,
        computer: s.computer,
      })
    );
    if (s.closed || s.away) return;
    s.info = res;
    s.readOnly = Boolean(res.readOnly);
    if (res.activeMonitor) s.activeMonitor = res.activeMonitor;
    paintHud(s);
    if (!res.available || !res.ticket) {
      showUnavailableCard(s, res);
      return;
    }
    const wsUrl = wsEndpoint(s.computer.url, res.ticket);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    s.ws = ws;

    s.connectTimer = window.setTimeout(() => {
      if (s.closed || s.away || s.ws !== ws || ws.readyState === WebSocket.OPEN) return;
      s.ws = null;
      try {
        ws.close(1000, "timeout");
      } catch {
        /* ignore */
      }
      s.lastError = t("phone.screen.timedOut");
      scheduleReconnect(s, s.lastError);
    }, WS_CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (s.closed || s.ws !== ws) return;
      window.clearTimeout(s.connectTimer);
      s.connectTimer = 0;
      s.frameTimer = window.setTimeout(() => {
        if (s.closed || s.away || s.ws !== ws || s.gotFrame) return;
        s.ws = null;
        try {
          ws.close(1000, "frame-timeout");
        } catch {
          /* ignore */
        }
        s.lastError = t("phone.screen.timedOut");
        scheduleReconnect(s, s.lastError);
      }, FIRST_FRAME_TIMEOUT_MS);
    };
    ws.onmessage = (event) => {
      if (s.closed || s.ws !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        s.bytesIn += event.data.byteLength;
        handleBinary(s, new Uint8Array(event.data));
      } else if (typeof event.data === "string") {
        handleText(s, event.data);
      }
    };
    ws.onclose = (ev) => {
      if (s.closed || s.ws !== ws) return;
      clearConnTimers(s);
      s.ws = null;
      s.connected = false;
      paintHud(s);
      // Locked, switched off, or this phone removed: trying again by itself would change nothing.
      const over =
        ev.code === CLOSE_LOCKED ? t("phone.error.locked") : ev.code === CLOSE_SCREEN_OFF ? t("phone.screen.offBody") : ev.code === CLOSE_UNPAIRED ? t("phone.screen.unpaired") : "";
      if (over) {
        s.lastError = over;
        showStatusCard(s, t("phone.screen.disconnected"), over, false);
        return;
      }
      const why = ev.reason || s.lastError || t("phone.screen.reconnecting");
      if (ev.reason) s.lastError = ev.reason;
      if (!s.gotFrame && ev.code === 1006 && !ev.reason && !s.lastError) {
        void call("/api/screen", { timeout: 5000, computer: s.computer })
          .then((info) => {
            if (s.closed || s.away || s.ws) return;
            if (info && info.available === false) {
              s.info = /** @type {ScreenInfo} */ (info);
              showUnavailableCard(s, s.info);
              return;
            }
            scheduleReconnect(s, why);
          })
          .catch((probeErr) => {
            if (s.closed || s.away || s.ws) return;
            if (probeErr?.unpaired || probeErr?.status === 423) {
              s.lastError = probeErr.message;
              showStatusCard(s, t("phone.screen.disconnected"), probeErr.message, false);
              return;
            }
            scheduleReconnect(s, probeErr?.message || why);
          });
        return;
      }
      scheduleReconnect(s, why);
    };
    ws.onerror = () => {
      /* onclose handles retry */
    };
  } catch (err) {
    if (s.closed) return;
    clearConnTimers(s);
    if (err.unpaired || err.status === 423) {
      s.lastError = err.message;
      showStatusCard(s, t("phone.screen.disconnected"), err.message, false);
      return;
    }
    s.lastError = err.message || t("phone.screen.reconnecting");
    scheduleReconnect(s, s.lastError);
  }
}

/** Try again, the person's tap: from the start, whatever stopped the page trying by itself. @param {ScreenSession} s */
function retryNow(s) {
  s.away = false;
  s.retries = 0;
  s.retryDelay = 1000;
  s.lastError = "";
  window.clearTimeout(s.retryTimer);
  clearConnTimers(s);
  closeSocket(s);
  void connect(s);
}

/** @param {string} baseUrl @param {string} ticket */
function wsEndpoint(baseUrl, ticket) {
  const path = `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`;
  if (baseUrl) {
    return `${baseUrl.replace(/^http/i, "ws").replace(/\/$/, "")}${path}`;
  }
  const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${window.location.host}${path}`;
}

/** Tries again after a wait that doubles each time, a few times; then it is the person's tap that tries. @param {ScreenSession} s @param {string} why */
function scheduleReconnect(s, why) {
  if (s.closed || s.away) return;
  s.retries += 1;
  if (s.retries > RETRY_LIMIT) {
    s.retries = 0;
    s.retryDelay = 1000;
    showStatusCard(s, t("phone.screen.disconnected"), t("phone.screen.gaveUp"), false);
    return;
  }
  showStatusCard(s, t("phone.screen.reconnecting"), why, true);
  const wait = s.retryDelay;
  s.retryDelay = Math.min(8000, s.retryDelay * 2);
  s.retryTimer = window.setTimeout(() => void connect(s), wait);
}

/** @param {ScreenSession} s @param {Uint8Array} bytes */
function handleBinary(s, bytes) {
  if (bytes.length === 0) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const op = bytes[0];
  if (op === OP_RESIZE && bytes.length >= 5) {
    markReady(s);
    const w = view.getUint16(1);
    const h = view.getUint16(3);
    s.paintQueue = s.paintQueue.then(() => {
      if (s.closed) return;
      s.desktopW = w;
      s.desktopH = h;
      s.backing.width = Math.max(1, w);
      s.backing.height = Math.max(1, h);
      if (s.pointerX === 0 && s.pointerY === 0) {
        s.pointerX = w / 2;
        s.pointerY = h / 2;
      } else {
        s.pointerX = Math.min(s.pointerX, Math.max(0, w - 1));
        s.pointerY = Math.min(s.pointerY, Math.max(0, h - 1));
      }
      if (s.fitted) fitView(s);
      else clamp(s);
      scheduleDraw(s);
    });
    return;
  }
  if (op === OP_JPEG && bytes.length > 9) {
    const x = view.getUint16(1);
    const y = view.getUint16(3);
    const blob = new Blob([new Uint8Array(bytes.subarray(9))], { type: "image/jpeg" });
    // Decode JPEG off the main thread immediately in parallel, then composite strictly in order.
    const decode = createImageBitmap(blob).catch(() => null);
    s.paintQueue = s.paintQueue.then(async () => {
      const bmp = await decode;
      if (!bmp) return;
      if (!s.closed) s.backingCtx.drawImage(bmp, x, y);
      bmp.close();
    });
    return;
  }
  if (op === OP_FILL && bytes.length >= 12) {
    const x = view.getUint16(1);
    const y = view.getUint16(3);
    const w = view.getUint16(5);
    const h = view.getUint16(7);
    const color = `rgb(${bytes[9]},${bytes[10]},${bytes[11]})`;
    s.paintQueue = s.paintQueue.then(() => {
      if (s.closed) return;
      s.backingCtx.fillStyle = color;
      s.backingCtx.fillRect(x, y, w, h);
    });
    return;
  }
  if (op === OP_COPY && bytes.length >= 13) {
    const x = view.getUint16(1);
    const y = view.getUint16(3);
    const w = view.getUint16(5);
    const h = view.getUint16(7);
    const sx = view.getUint16(9);
    const sy = view.getUint16(11);
    s.paintQueue = s.paintQueue.then(() => {
      if (s.closed) return;
      s.backingCtx.drawImage(s.backing, sx, sy, w, h, x, y, w, h);
    });
    return;
  }
  if (op === OP_RGBA && bytes.length >= 9) {
    const x = view.getUint16(1);
    const y = view.getUint16(3);
    const w = view.getUint16(5);
    const h = view.getUint16(7);
    if (bytes.length < 9 + w * h * 4) return;
    const pixels = new Uint8ClampedArray(bytes.subarray(9, 9 + w * h * 4));
    const img = new ImageData(pixels, w, h);
    s.paintQueue = s.paintQueue.then(() => {
      if (s.closed) return;
      s.backingCtx.putImageData(img, x, y);
    });
    return;
  }
  if (op === OP_COMMIT) {
    markReady(s);
    s.paintQueue = s.paintQueue.then(() => {
      if (s.closed) return;
      s.frames += 1;
      scheduleDraw(s);
    });
  }
}

/** @param {ScreenSession} s @param {string} raw */
function handleText(s, raw) {
  /** @type {any} */
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.type === "info") {
    s.info = msg;
    s.readOnly = Boolean(msg.readOnly);
    if (msg.activeMonitor) s.activeMonitor = msg.activeMonitor;
    paintHud(s);
    if (s.moreSheet.classList.contains("open")) paintMoreSheet(s);
  } else if (msg.type === "clipboard" && typeof msg.text === "string") {
    s.clipboard = msg.text;
  } else if (msg.type === "notice" && msg.code === "monitor" && typeof msg.monitor === "string") {
    // One wayvnc serves every phone: another one moved it, and this view follows.
    flashToast(s, t("phone.screen.monitorMoved", { monitor: msg.monitor }));
  } else if (msg.type === "power-confirm" && (msg.action === "lock" || msg.action === "shutdown") && typeof msg.token === "string") {
    // The computer's own check: only an answer that carries its one-time code locks or shuts it down.
    if (!window.confirm(t(msg.action === "lock" ? "phone.screen.lockConfirm" : "phone.screen.shutdownConfirm"))) return;
    sendJson(s, { type: "power", action: msg.action, confirm: msg.token });
  } else if (msg.type === "power-result" && (msg.action === "lock" || msg.action === "shutdown")) {
    if (msg.ok) {
      flashToast(s, t(msg.action === "lock" ? "phone.screen.lockDone" : "phone.screen.shutdownDone"));
      if (msg.action === "shutdown") window.setTimeout(() => closeScreen(), 1200);
    } else if (msg.code === "unconfirmed") {
      flashToast(s, t("phone.screen.powerExpired"));
    } else {
      // The computer's own sentence, in this phone's language: which command, and what it said.
      flashToast(s, typeof msg.message === "string" && msg.message ? msg.message : t("phone.error.failed"));
    }
  } else if (msg.type === "error" && typeof msg.message === "string") {
    if (!s.gotFrame) s.lastError = msg.message;
    flashToast(s, msg.message);
  }
}

// ---------- canvas geometry & drawing ----------

/** @param {ScreenSession} s */
function sizeCanvas(s) {
  const rect = s.stage.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (s.canvas.width !== w || s.canvas.height !== h) {
    s.canvas.width = w;
    s.canvas.height = h;
  }
}

/** @param {ScreenSession} s */
function viewSize(s) {
  const rect = s.stage.getBoundingClientRect();
  return { w: Math.max(1, rect.width), h: Math.max(1, rect.height) };
}

/** @param {ScreenSession} s */
function fitScale(s) {
  if (!s.desktopW || !s.desktopH) return 1;
  const { w, h } = viewSize(s);
  return Math.min(w / s.desktopW, h / s.desktopH);
}

/** @param {ScreenSession} s */
function autoScale(s) {
  if (!s.desktopW || !s.desktopH) return 1;
  const { w, h } = viewSize(s);
  const byW = w / s.desktopW;
  const byH = h / s.desktopH;
  // Landscape with keyboard up: fill width and follow the cursor instead of shrinking to a thin strip.
  return byH < byW * 0.5 ? byW : Math.min(byW, byH);
}

/** @param {ScreenSession} s */
function fitView(s) {
  s.fitted = true;
  s.scale = autoScale(s);
  if (s.scale > fitScale(s)) {
    const { w, h } = viewSize(s);
    s.offX = w / 2 - s.pointerX * s.scale;
    s.offY = h / 2 - s.pointerY * s.scale;
  }
  clamp(s);
}

/** @param {ScreenSession} s */
function clamp(s) {
  const { w, h } = viewSize(s);
  const cw = s.desktopW * s.scale;
  const ch = s.desktopH * s.scale;
  s.offX = cw <= w ? (w - cw) / 2 : Math.max(w - cw, Math.min(0, s.offX));
  s.offY = ch <= h ? (h - ch) / 2 : Math.max(h - ch, Math.min(0, s.offY));
}

/** @param {ScreenSession} s */
function follow(s) {
  const { w, h } = viewSize(s);
  const sx = s.pointerX * s.scale + s.offX;
  const sy = s.pointerY * s.scale + s.offY;
  const margin = 48;
  if (sx < margin) s.offX += margin - sx;
  if (sx > w - margin) s.offX -= sx - (w - margin);
  if (sy < margin) s.offY += margin - sy;
  if (sy > h - margin) s.offY -= sy - (h - margin);
  clamp(s);
}

/** @param {ScreenSession} s */
function scheduleDraw(s) {
  if (s.closed || s.dirty) return;
  s.dirty = true;
  s.raf = window.requestAnimationFrame(() => {
    s.dirty = false;
    draw(s);
  });
}

/** @param {ScreenSession} s */
function draw(s) {
  if (s.closed) return;
  sizeCanvas(s);
  const { ctx, canvas } = s;
  const { w, h } = viewSize(s);
  const dpr = canvas.width / w;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#050506";
  ctx.fillRect(0, 0, w, h);
  if (s.desktopW > 0 && s.desktopH > 0) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(s.backing, s.offX, s.offY, s.desktopW * s.scale, s.desktopH * s.scale);
    // Ember reticle ring around cursor in touchpad mode so it's unmistakable on a small phone screen.
    if (s.mode === "touchpad" && !s.readOnly) {
      const sx = s.pointerX * s.scale + s.offX;
      const sy = s.pointerY * s.scale + s.offY;
      ctx.save();
      ctx.beginPath();
      ctx.arc(sx, sy, s.buttons ? 16 : 13, 0, Math.PI * 2);
      ctx.strokeStyle = s.buttons ? "#fca311" : "#ff6b35";
      ctx.lineWidth = 2.2;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(sx, sy, 2.4, 0, Math.PI * 2);
      ctx.fillStyle = "#fca311";
      ctx.fill();
      ctx.restore();
    }
  }
}

// ---------- pointer, keyboard & control sending ----------

/** @param {ScreenSession} s @param {unknown} payload */
function sendJson(s, payload) {
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify(payload));
}

/** @param {ScreenSession} s @param {number} x @param {number} y @param {number} [buttons] */
function moveTo(s, x, y, buttons = s.buttons) {
  if (s.readOnly || !s.desktopW || !s.desktopH) return;
  s.pointerX = Math.max(0, Math.min(s.desktopW - 1, x));
  s.pointerY = Math.max(0, Math.min(s.desktopH - 1, y));
  s.buttons = buttons;
  if (s.ws?.readyState === WebSocket.OPEN) {
    const msg = new Uint8Array(6);
    const dv = new DataView(msg.buffer);
    msg[0] = OP_POINTER;
    msg[1] = buttons & 0xff;
    dv.setUint16(2, Math.round(s.pointerX));
    dv.setUint16(4, Math.round(s.pointerY));
    s.ws.send(msg);
  }
}

/** @param {ScreenSession} s @param {number} dx @param {number} dy */
function moveBy(s, dx, dy) {
  moveTo(s, s.pointerX + dx, s.pointerY + dy);
}

/** @param {ScreenSession} s @param {number} btn */
function pressBtn(s, btn) {
  moveTo(s, s.pointerX, s.pointerY, s.buttons | btn);
}

/** @param {ScreenSession} s @param {number} btn */
function releaseBtn(s, btn) {
  moveTo(s, s.pointerX, s.pointerY, s.buttons & ~btn);
}

/** @param {ScreenSession} s @param {number} btn */
function clickBtn(s, btn) {
  const mods = activeMods(s);
  for (const sym of mods) sendKey(s, sym, true);
  pressBtn(s, btn);
  releaseBtn(s, btn);
  for (let i = mods.length - 1; i >= 0; i -= 1) sendKey(s, mods[i], false);
  clearOnceMods(s);
}

/** @param {ScreenSession} s @param {number} vy @param {number} vx */
function sendScroll(s, vy, vx) {
  if (s.readOnly) return;
  const vBtn = vy > 0 ? BTN_WHEEL_DOWN : BTN_WHEEL_UP;
  for (let i = 0; i < Math.abs(vy); i += 1) {
    pressBtn(s, vBtn);
    releaseBtn(s, vBtn);
  }
  const hBtn = vx > 0 ? BTN_WHEEL_RIGHT : BTN_WHEEL_LEFT;
  for (let i = 0; i < Math.abs(vx); i += 1) {
    pressBtn(s, hBtn);
    releaseBtn(s, hBtn);
  }
}

/** @param {ScreenSession} s @param {number} keysym @param {boolean} down */
function sendKey(s, keysym, down) {
  if (s.readOnly || s.ws?.readyState !== WebSocket.OPEN) return;
  const msg = new Uint8Array(6);
  const dv = new DataView(msg.buffer);
  msg[0] = OP_KEY;
  msg[1] = down ? 1 : 0;
  dv.setUint32(2, keysym >>> 0);
  s.ws.send(msg);
}

/** @param {ScreenSession} s */
function activeMods(s) {
  /** @type {number[]} */
  const out = [];
  if (s.mods.ctrl !== "off") out.push(KEY.CTRL);
  if (s.mods.alt !== "off") out.push(KEY.ALT);
  if (s.mods.shift !== "off") out.push(KEY.SHIFT);
  if (s.mods.superKey !== "off") out.push(KEY.SUPER);
  return out;
}

/** @param {ScreenSession} s */
function clearOnceMods(s) {
  let changed = false;
  for (const k of /** @type {const} */ (["ctrl", "alt", "shift", "superKey"])) {
    if (s.mods[k] === "once") {
      s.mods[k] = "off";
      changed = true;
    }
  }
  if (changed) paintModKeys(s);
}

/** @param {ScreenSession} s @param {number} keysym */
function tapKey(s, keysym) {
  const mods = activeMods(s);
  for (const sym of mods) sendKey(s, sym, true);
  sendKey(s, keysym, true);
  sendKey(s, keysym, false);
  for (let i = mods.length - 1; i >= 0; i -= 1) sendKey(s, mods[i], false);
  clearOnceMods(s);
}

/** @param {ScreenSession} s @param {string} text */
function typeText(s, text) {
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) tapKey(s, keysymForCodePoint(cp));
  }
}

/** @param {number} ms */
function buzz(ms) {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* unsupported */
  }
}

// ---------- Touchpad / Direct / Pinch / Scroll gestures ----------

/** @param {ScreenSession} s */
function wireGestures(s) {
  const elCanvas = s.canvas;
  /** @type {"none" | "one" | "two_pending" | "scroll" | "pinch" | "done"} */
  let g = "none";
  let downX = 0;
  let downY = 0;
  let lastX = 0;
  let lastY = 0;
  let lastT = 0;
  let moved = false;
  let maxFingers = 0;
  let longPressed = false;
  let dragging = false;
  let lastTapUp = 0;
  let lastTapX = 0;
  let lastTapY = 0;
  let startSpan = 0;
  let startFx = 0;
  let startFy = 0;
  let startScale = 1;
  let anchorX = 0;
  let anchorY = 0;
  let scrollAccX = 0;
  let scrollAccY = 0;
  let lastFx = 0;
  let lastFy = 0;
  let twoDownT = 0;
  let longTimer = 0;

  /** @param {number} sx */
  const toDesktopX = (sx) => (sx - s.offX) / Math.max(s.scale, 0.0001);
  /** @param {number} sy */
  const toDesktopY = (sy) => (sy - s.offY) / Math.max(s.scale, 0.0001);

  /** @param {Touch} touch */
  const localPt = (touch) => {
    const r = elCanvas.getBoundingClientRect();
    return { x: touch.clientX - r.left, y: touch.clientY - r.top };
  };

  const clearLong = () => {
    window.clearTimeout(longTimer);
    longTimer = 0;
  };

  elCanvas.addEventListener(
    "touchstart",
    (e) => {
      e.preventDefault();
      const now = e.timeStamp;
      maxFingers = Math.max(maxFingers, e.touches.length);
      if (e.touches.length === 1 && g === "none") {
        const p = localPt(e.touches[0]);
        g = "one";
        downX = p.x;
        downY = p.y;
        lastX = p.x;
        lastY = p.y;
        lastT = now;
        moved = false;
        longPressed = false;
        maxFingers = 1;
        clearLong();
        longTimer = window.setTimeout(() => {
          if (g !== "one" || moved) return;
          longPressed = true;
          buzz(16);
          if (s.mode === "touchpad") {
            dragging = true;
            pressBtn(s, BTN_LEFT);
            scheduleDraw(s);
          } else {
            moveTo(s, toDesktopX(downX), toDesktopY(downY));
            clickBtn(s, BTN_RIGHT);
          }
        }, 450);
        // Touchpad tap-then-drag = hold left button
        if (s.mode === "touchpad" && now - lastTapUp < 280 && Math.hypot(p.x - lastTapX, p.y - lastTapY) < 56) {
          clearLong();
          dragging = true;
          pressBtn(s, BTN_LEFT);
          scheduleDraw(s);
        }
      } else if (e.touches.length === 2 && (g === "one" || g === "none")) {
        clearLong();
        if (dragging) {
          releaseBtn(s, BTN_LEFT);
          dragging = false;
        }
        const a = localPt(e.touches[0]);
        const b = localPt(e.touches[1]);
        g = "two_pending";
        twoDownT = now;
        startSpan = Math.hypot(a.x - b.x, a.y - b.y);
        startFx = (a.x + b.x) / 2;
        startFy = (a.y + b.y) / 2;
        lastFx = startFx;
        lastFy = startFy;
        scrollAccX = 0;
        scrollAccY = 0;
      } else if (e.touches.length > 2) {
        clearLong();
        g = "done";
      }
    },
    { passive: false },
  );

  elCanvas.addEventListener(
    "touchmove",
    (e) => {
      e.preventDefault();
      const now = e.timeStamp;
      if (g === "one" && e.touches.length === 1) {
        const p = localPt(e.touches[0]);
        const dx = p.x - lastX;
        const dy = p.y - lastY;
        if (!moved && Math.hypot(p.x - downX, p.y - downY) > 7) {
          moved = true;
          clearLong();
          if (s.mode === "direct" && !longPressed) {
            moveTo(s, toDesktopX(downX), toDesktopY(downY));
            pressBtn(s, BTN_LEFT);
            dragging = true;
          }
        }
        if (!moved) return;
        if (s.mode === "touchpad") {
          const dt = Math.max(1, now - lastT);
          const speed = Math.hypot(dx, dy) / dt; // CSS px per ms
          const gain = 1 + Math.min(2.5, speed * 1.2);
          const k = (gain / Math.max(s.scale, 0.0001)) * 0.9;
          moveBy(s, dx * k, dy * k);
          follow(s);
          scheduleDraw(s);
        } else if (!longPressed) {
          moveTo(s, toDesktopX(p.x), toDesktopY(p.y));
        }
        lastX = p.x;
        lastY = p.y;
        lastT = now;
      } else if ((g === "two_pending" || g === "scroll" || g === "pinch") && e.touches.length >= 2) {
        const a = localPt(e.touches[0]);
        const b = localPt(e.touches[1]);
        const sp = Math.hypot(a.x - b.x, a.y - b.y);
        const fx = (a.x + b.x) / 2;
        const fy = (a.y + b.y) / 2;
        if (g === "two_pending") {
          if (Math.abs(sp - startSpan) > 28) {
            g = "pinch";
            startSpan = Math.max(1, sp);
            startScale = s.scale;
            anchorX = toDesktopX(fx);
            anchorY = toDesktopY(fy);
          } else if (Math.hypot(fx - startFx, fy - startFy) > 12) {
            g = "scroll";
            lastFx = fx;
            lastFy = fy;
          }
          return;
        }
        if (g === "pinch") {
          const minS = fitScale(s);
          const maxS = Math.max(minS * 6, 3);
          s.scale = Math.max(minS, Math.min(maxS, (startScale * sp) / startSpan));
          s.fitted = Math.abs(s.scale - autoScale(s)) < 0.01;
          s.offX = fx - anchorX * s.scale;
          s.offY = fy - anchorY * s.scale;
          clamp(s);
          scheduleDraw(s);
        } else if (g === "scroll") {
          scrollAccY += lastFy - fy;
          scrollAccX += lastFx - fx;
          lastFx = fx;
          lastFy = fy;
          const step = 26;
          const vy = Math.trunc(scrollAccY / step);
          const vx = Math.trunc(scrollAccX / step);
          if (vy !== 0 || vx !== 0) {
            if (s.mode === "direct") moveTo(s, toDesktopX(startFx), toDesktopY(startFy));
            sendScroll(s, vy, vx);
            scrollAccY -= vy * step;
            scrollAccX -= vx * step;
          }
        }
      }
    },
    { passive: false },
  );

  elCanvas.addEventListener(
    "touchend",
    (e) => {
      e.preventDefault();
      clearLong();
      const now = e.timeStamp;
      if (g === "two_pending" && maxFingers === 2 && now - twoDownT < 300) {
        if (s.mode === "direct") moveTo(s, toDesktopX(startFx), toDesktopY(startFy));
        clickBtn(s, BTN_RIGHT);
        buzz(12);
        g = "done";
      } else if (g === "one" && e.touches.length === 0) {
        if (dragging) {
          releaseBtn(s, BTN_LEFT);
          dragging = false;
        } else if (!moved && !longPressed) {
          const p = localPt(e.changedTouches[0]);
          if (s.mode === "direct") moveTo(s, toDesktopX(p.x), toDesktopY(p.y));
          clickBtn(s, BTN_LEFT);
          lastTapUp = now;
          lastTapX = p.x;
          lastTapY = p.y;
        }
      }
      if (e.touches.length === 0) {
        if (dragging) {
          releaseBtn(s, BTN_LEFT);
          dragging = false;
        }
        g = "none";
        maxFingers = 0;
        scheduleDraw(s);
      }
    },
    { passive: false },
  );

  elCanvas.addEventListener(
    "touchcancel",
    () => {
      clearLong();
      if (dragging) {
        releaseBtn(s, BTN_LEFT);
        dragging = false;
      }
      g = "none";
      maxFingers = 0;
      scheduleDraw(s);
    },
    { passive: false },
  );

  // Desktop mouse support (handy when opening the companion page on a laptop/tablet with a mouse).
  elCanvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "touch") return;
    const r = elCanvas.getBoundingClientRect();
    moveTo(s, toDesktopX(e.clientX - r.left), toDesktopY(e.clientY - r.top));
    pressBtn(s, e.button === 2 ? BTN_RIGHT : BTN_LEFT);
  });
  elCanvas.addEventListener("pointermove", (e) => {
    if (e.pointerType === "touch") return;
    const r = elCanvas.getBoundingClientRect();
    moveTo(s, toDesktopX(e.clientX - r.left), toDesktopY(e.clientY - r.top));
    scheduleDraw(s);
  });
  elCanvas.addEventListener("pointerup", (e) => {
    if (e.pointerType === "touch") return;
    releaseBtn(s, e.button === 2 ? BTN_RIGHT : BTN_LEFT);
  });
  elCanvas.addEventListener("contextmenu", (e) => e.preventDefault());
  elCanvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault();
      sendScroll(s, e.deltaY > 0 ? 1 : e.deltaY < 0 ? -1 : 0, e.deltaX > 0 ? 1 : e.deltaX < 0 ? -1 : 0);
    },
    { passive: false },
  );
}

// ---------- Phone keyboard & Extra Keys bar ----------

/** @param {ScreenSession} s */
function toggleKeyboard(s) {
  s.kbOpen = !s.kbOpen;
  s.keysBar.hidden = !s.kbOpen;
  if (s.kbOpen) {
    s.ime.value = "";
    s.ime.focus();
  } else {
    s.ime.blur();
  }
  paintHud(s);
  window.setTimeout(() => {
    if (active === s) {
      sizeCanvas(s);
      if (s.fitted) fitView(s);
      else clamp(s);
      if (s.mode === "touchpad") follow(s);
      scheduleDraw(s);
    }
  }, 150);
}

/** @param {ScreenSession} s */
function wireKeyboard(s) {
  let prev = "";
  const reset = () => {
    prev = "";
    s.ime.value = "";
  };
  s.ime.addEventListener("input", () => {
    const next = s.ime.value;
    let common = 0;
    while (common < prev.length && common < next.length && prev[common] === next[common]) common += 1;
    const removed = prev.length - common;
    for (let i = 0; i < removed; i += 1) tapKey(s, KEY.BACKSPACE);
    if (next.length > common) typeText(s, next.slice(common));
    prev = next;
    // Keep the invisible textarea from growing indefinitely while typing.
    if (next.length > 40 && !next.endsWith(" ")) return;
    if (next.length > 64) reset();
  });
  s.ime.addEventListener("keydown", (e) => {
    // A real keyboard's Ctrl, Alt or Super held with another key: sent as that combination. The
    // text box never sees those as typing, so without this they went nowhere.
    if ((e.ctrlKey || e.altKey || e.metaKey) && !e.getModifierState?.("AltGraph") && !["Control", "Alt", "Meta", "Shift", "AltGraph"].includes(e.key)) {
      const key = keysymForDomKey(e.key) ?? ([...e.key].length === 1 ? keysymForCodePoint(/** @type {number} */ (e.key.codePointAt(0))) : null);
      if (key !== null) {
        e.preventDefault();
        const held = [e.ctrlKey ? KEY.CTRL : 0, e.altKey ? KEY.ALT : 0, e.metaKey ? KEY.SUPER : 0, e.shiftKey ? KEY.SHIFT : 0].filter(Boolean);
        for (const sym of held) sendKey(s, sym, true);
        sendKey(s, key, true);
        sendKey(s, key, false);
        for (let i = held.length - 1; i >= 0; i -= 1) sendKey(s, held[i], false);
        return;
      }
    }
    if (e.key === "Backspace" && s.ime.value.length === 0) {
      e.preventDefault();
      tapKey(s, KEY.BACKSPACE);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      reset();
      tapKey(s, KEY.RETURN);
      return;
    }
    const sym = keysymForDomKey(e.key);
    if (sym !== null && e.key !== "Backspace") {
      e.preventDefault();
      tapKey(s, sym);
    }
  });
}

/** @param {ScreenSession} s */
function buildExtraKeys(s) {
  /** @type {Array<{ kind: "key", label: string, sym: number, repeat?: boolean } | { kind: "chord", label: string, mod: number, sym: number } | { kind: "mod", label: string, prop: "ctrl" | "alt" | "shift" | "superKey", sym: number }>} */
  const items = [
    { kind: "key", label: "Esc", sym: KEY.ESCAPE },
    { kind: "key", label: "Tab", sym: KEY.TAB },
    { kind: "mod", label: "Ctrl", prop: "ctrl", sym: KEY.CTRL },
    { kind: "mod", label: "Alt", prop: "alt", sym: KEY.ALT },
    { kind: "mod", label: "Super", prop: "superKey", sym: KEY.SUPER },
    { kind: "mod", label: "Shift", prop: "shift", sym: KEY.SHIFT },
    { kind: "chord", label: "^C", mod: KEY.CTRL, sym: "c".charCodeAt(0) },
    { kind: "key", label: "←", sym: KEY.LEFT, repeat: true },
    { kind: "key", label: "↑", sym: KEY.UP, repeat: true },
    { kind: "key", label: "↓", sym: KEY.DOWN, repeat: true },
    { kind: "key", label: "→", sym: KEY.RIGHT, repeat: true },
    { kind: "key", label: "⌫", sym: KEY.BACKSPACE, repeat: true },
    { kind: "key", label: "Del", sym: KEY.DELETE, repeat: true },
    { kind: "key", label: "Home", sym: KEY.HOME },
    { kind: "key", label: "End", sym: KEY.END },
    { kind: "key", label: "PgUp", sym: KEY.PAGE_UP, repeat: true },
    { kind: "key", label: "PgDn", sym: KEY.PAGE_DOWN, repeat: true },
  ];
  for (let n = 1; n <= 12; n += 1) items.push({ kind: "key", label: `F${n}`, sym: fKey(n) });

  for (const item of items) {
    if (item.kind === "mod") {
      const btn = el("button", { class: "screen-key screen-mod", type: "button" }, item.label);
      let holdTimer = 0;
      let held = false;
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        held = false;
        holdTimer = window.setTimeout(() => {
          held = true;
          s.mods[item.prop] = "off";
          paintModKeys(s);
          sendKey(s, item.sym, true);
          sendKey(s, item.sym, false);
          buzz(12);
        }, 420);
      });
      const cancelHold = () => {
        window.clearTimeout(holdTimer);
        holdTimer = 0;
      };
      btn.addEventListener("pointerup", (e) => {
        e.preventDefault();
        cancelHold();
        if (held) return;
        const cur = s.mods[item.prop];
        s.mods[item.prop] = cur === "off" ? "once" : cur === "once" ? "locked" : "off";
        paintModKeys(s);
      });
      btn.addEventListener("pointercancel", cancelHold);
      s.modButtons.set(item.prop, btn);
      s.keysBar.append(btn);
    } else if (item.kind === "chord") {
      const btn = el("button", { class: "screen-key", type: "button" }, item.label);
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        sendKey(s, item.mod, true);
        sendKey(s, item.sym, true);
        sendKey(s, item.sym, false);
        sendKey(s, item.mod, false);
      });
      s.keysBar.append(btn);
    } else {
      const btn = el("button", { class: "screen-key", type: "button" }, item.label);
      let repDelay = 0;
      let repInt = 0;
      const stopRep = () => {
        window.clearTimeout(repDelay);
        window.clearInterval(repInt);
        repDelay = 0;
        repInt = 0;
      };
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        tapKey(s, item.sym);
        if (item.repeat) {
          repDelay = window.setTimeout(() => {
            repInt = window.setInterval(() => tapKey(s, item.sym), 55);
          }, 400);
        }
      });
      btn.addEventListener("pointerup", stopRep);
      btn.addEventListener("pointercancel", stopRep);
      btn.addEventListener("pointerleave", stopRep);
      s.keysBar.append(btn);
    }
  }
  paintModKeys(s);
}

/** @param {ScreenSession} s */
function paintModKeys(s) {
  for (const [prop, btn] of s.modButtons) {
    const val = s.mods[/** @type {"ctrl" | "alt" | "shift" | "superKey"} */ (prop)];
    btn.dataset.mod = val;
    btn.setAttribute("aria-pressed", String(val !== "off"));
  }
}

// ---------- Snap to Viby, HUD, More Sheet, Status overlays ----------

/** Captures the live desktop canvas as PNG, attaches it to Viby's composer, and flips to Viby Chat. @param {ScreenSession} s */
function snapToViby(s) {
  if (!s.desktopW || !s.desktopH) return;
  const maxDim = 1600;
  const ratio = Math.min(1, maxDim / Math.max(s.desktopW, s.desktopH));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(s.desktopW * ratio));
  out.height = Math.max(1, Math.round(s.desktopH * ratio));
  const octx = out.getContext("2d");
  if (!octx) return;
  octx.drawImage(s.backing, 0, 0, out.width, out.height);
  const dataUrl = out.toDataURL("image/png");
  closeScreen();
  if (state.view !== "maestro") setView("maestro");
  attachOrchImage(dataUrl);
}

/** @param {ScreenSession} s */
function paintHud(s) {
  s.hudGroup.hidden = !s.barOpen;
  s.toggleBtn.textContent = s.barOpen ? "▴" : "▾";
  s.statusLed.className = `px ${s.connected ? "done" : "working"}`;
  s.statusText.textContent = s.connected ? `${s.fps} fps · ${s.kbps} KB/s` : "…";
  s.readOnlyBadge.hidden = !s.readOnly;
  s.modeBtn.replaceChildren(
    s.mode === "touchpad"
      ? iconPath("M4 4h16v16H4zM4 15h16M12 15v5")
      : iconPath("M12 3v4M12 17v4M3 12h4M17 12h4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z"),
  );
  s.modeBtn.title = s.mode === "touchpad" ? t("phone.screen.touchpad") : t("phone.screen.direct");
  s.modeBtn.setAttribute("aria-label", s.modeBtn.title);
  s.modeBtn.classList.toggle("active", s.mode === "direct");
  s.kbBtn.classList.toggle("active", s.kbOpen);
  s.kbBtn.hidden = s.readOnly;
  // A phone that may only watch can't send Viby anything either, so there is nothing to snap for.
  s.snapBtn.hidden = s.desktopW === 0 || s.readOnly;
  const calling = onCall();
  s.callBtn.hidden = !calling && !canCall();
  s.callBtn.classList.toggle("active", calling);
}

/** @param {ScreenSession} s @param {string} msg */
function flashToast(s, msg) {
  window.clearTimeout(s.toastTimer);
  s.toast.textContent = msg;
  s.toast.hidden = false;
  s.toastTimer = window.setTimeout(() => {
    s.toast.hidden = true;
  }, 2400);
}

/** @param {ScreenSession} s */
function closeMoreSheet(s) {
  /** @type {HTMLButtonElement | null} */ (s.moreSheet.querySelector(".sheet-close"))?.click();
}

/** @param {ScreenSession} s */
function paintMoreSheet(s) {
  const info = s.info;
  /** @type {HTMLElement[]} */
  const blocks = [];

  // Quality presets
  const qualities = [
    { q: 2, label: t("phone.screen.qualityFast") },
    { q: 6, label: t("phone.screen.qualityBalanced") },
    { q: 9, label: t("phone.screen.qualitySharp") },
  ];
  blocks.push(
    el(
      "div",
      { class: "screen-sheet-group" },
      el("span", { class: "small faint" }, t("phone.screen.quality")),
      el(
        "div",
        { class: "screen-pills" },
        qualities.map(({ q, label }) =>
          el(
            "button",
            {
              class: s.quality === q ? "btn small-btn" : "ghost small-btn",
              type: "button",
              onclick: () => {
                s.quality = q;
                localStorage.setItem(QUALITY_KEY, String(q));
                sendJson(s, { type: "quality", level: q });
                paintMoreSheet(s);
              },
            },
            label,
          ),
        ),
      ),
    ),
  );

  // Monitor switcher (shown when >1 monitor)
  if (info?.monitors && info.monitors.length > 1) {
    blocks.push(
      el(
        "div",
        { class: "screen-sheet-group" },
        el("span", { class: "small faint" }, t("phone.screen.monitors")),
        el(
          "div",
          { class: "screen-pills" },
          info.monitors.map((m) =>
            el(
              "button",
              {
                class: m.name === s.activeMonitor ? "btn small-btn" : "ghost small-btn",
                type: "button",
                onclick: () => {
                  s.activeMonitor = m.name;
                  sendJson(s, { type: "monitor", name: m.name });
                  closeMoreSheet(s);
                },
              },
              `${m.name}${m.width && m.height ? ` (${m.width}×${m.height})` : ""}`,
            ),
          ),
        ),
      ),
    );
  }

  // Hyprland / Sway Workspaces + Focus VibeForge
  if (!s.readOnly && (info?.canSwitchWorkspace || info?.canFocusApp)) {
    const wsButtons = (info?.workspaces ?? []).map((ws) =>
      el(
        "button",
        {
          class: ws.active ? "btn small-btn" : "ghost small-btn",
          type: "button",
          onclick: () => {
            sendJson(s, { type: "workspace", id: ws.id });
            closeMoreSheet(s);
          },
        },
        ws.name,
      ),
    );
    const focusBtn = info?.canFocusApp
      ? el(
          "button",
          {
            class: "ghost small-btn",
            type: "button",
            onclick: () => {
              sendJson(s, { type: "focus-vibeforge" });
              closeMoreSheet(s);
            },
          },
          t("phone.screen.focusApp"),
        )
      : null;
    blocks.push(
      el(
        "div",
        { class: "screen-sheet-group" },
        el("span", { class: "small faint" }, t("phone.screen.workspaces")),
        el("div", { class: "screen-pills" }, ...wsButtons, focusBtn),
      ),
    );
  }

  // Two-way clipboard
  if (!s.readOnly) {
    blocks.push(
      el(
        "div",
        { class: "screen-sheet-group" },
        el("span", { class: "small faint" }, t("phone.screen.clipboard")),
        el(
          "div",
          { class: "stack" },
          el(
            "button",
            {
              class: "ghost",
              type: "button",
              onclick: async () => {
                closeMoreSheet(s);
                try {
                  const text = await navigator.clipboard.readText();
                  if (!text) {
                    flashToast(s, t("phone.screen.clipEmpty"));
                    return;
                  }
                  sendJson(s, { type: "clipboard", text });
                  flashToast(s, t("phone.screen.clipSent"));
                } catch {
                  flashToast(s, t("phone.screen.clipEmpty"));
                }
              },
            },
            t("phone.screen.clipSend"),
          ),
          el(
            "button",
            {
              class: "ghost",
              type: "button",
              onclick: async () => {
                closeMoreSheet(s);
                if (!s.clipboard) {
                  flashToast(s, t("phone.screen.clipNone"));
                  return;
                }
                try {
                  await navigator.clipboard.writeText(s.clipboard);
                  flashToast(s, t("phone.screen.clipCopied"));
                } catch {
                  flashToast(s, t("phone.screen.clipEmpty"));
                }
              },
            },
            t("phone.screen.clipGet"),
          ),
        ),
      ),
    );
  }

  // Guarded Power controls (Lock / Shut down)
  if (!s.readOnly && info?.canPower) {
    blocks.push(
      el(
        "div",
        { class: "screen-sheet-group" },
        el("span", { class: "small faint" }, t("phone.screen.power")),
        el(
          "div",
          { class: "actions" },
          el(
            "button",
            {
              class: "ghost",
              type: "button",
              onclick: () => {
                // Asked of the computer first; it answers with the code the confirmation carries back.
                sendJson(s, { type: "power", action: "lock" });
                closeMoreSheet(s);
              },
            },
            t("phone.screen.lock"),
          ),
          el(
            "button",
            {
              class: "ghost danger",
              type: "button",
              onclick: () => {
                sendJson(s, { type: "power", action: "shutdown" });
                closeMoreSheet(s);
              },
            },
            t("phone.screen.shutdown"),
          ),
        ),
      ),
    );
  }

  s.moreBody.replaceChildren(...blocks);
}

/** @param {ScreenSession} s @param {string} title @param {string} detail @param {boolean} spinning @param {boolean} [allowRetry] */
function showStatusCard(s, title, detail, spinning, allowRetry = false) {
  s.overlay.hidden = false;
  s.overlay.replaceChildren(
    el(
      "div",
      { class: "card stack screen-status-card" },
      el("div", { class: "row" }, spinning ? el("span", { class: "px working", "aria-hidden": "true" }) : null, el("h2", { class: "grow" }, title)),
      detail ? el("p", { class: "small muted" }, detail) : null,
      el(
        "div",
        { class: "actions" },
        el("button", { class: "ghost", type: "button", onclick: () => closeScreen() }, t("phone.back")),
        !spinning || allowRetry ? el("button", { class: "btn", type: "button", onclick: () => retryNow(s) }, t("phone.screen.retry")) : null,
      ),
    ),
  );
}

/** @param {ScreenSession} s @param {ScreenInfo} info */
function showUnavailableCard(s, info) {
  s.overlay.hidden = false;
  const isMissing = info.reason === "no-wayvnc";
  const isOff = info.reason === "off";
  const title = isOff ? t("phone.screen.offTitle") : isMissing ? t("phone.screen.noWayvncTitle") : t("phone.screen.noWaylandTitle");
  const body = isOff
    ? t("phone.screen.offBody")
    : isMissing
      ? t("phone.screen.noWayvncBody")
      : info.reason === "unsupported-compositor"
        ? t("phone.screen.unsupportedBody", { compositor: info.compositor || "this desktop" })
        : t("phone.screen.noWaylandBody");
  const cmd = info.installHint || "";
  const copyBtn = cmd
    ? el(
        "button",
        {
          class: "ghost",
          type: "button",
          onclick: async () => {
            try {
              await navigator.clipboard.writeText(cmd);
              if (copyBtn) copyBtn.textContent = t("phone.screen.copied");
            } catch {
              /* ignore */
            }
          },
        },
        t("phone.screen.copyCmd"),
      )
    : null;
  s.overlay.replaceChildren(
    el(
      "div",
      { class: "card stack screen-status-card" },
      el("h2", {}, title),
      el("p", { class: "small muted" }, body),
      cmd ? el("pre", { class: "screen-install-cmd" }, cmd) : null,
      el(
        "div",
        { class: "actions" },
        el("button", { class: "ghost", type: "button", onclick: () => closeScreen() }, t("phone.back")),
        copyBtn,
        el("button", { class: "btn", type: "button", onclick: () => retryNow(s) }, t("phone.screen.retry")),
      ),
    ),
  );
}
