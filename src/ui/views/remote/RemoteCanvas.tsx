import {
  AppWindow,
  Camera,
  Clipboard,
  Gauge,
  Lock,
  Maximize2,
  Minimize2,
  Monitor,
  MonitorOff,
  Power,
  RefreshCw,
  ShieldAlert,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  KEY,
  keysymForKeyEvent,
  REMOTE_WS_CLOSE_LOCKED,
  REMOTE_WS_CLOSE_SCREEN_OFF,
  REMOTE_WS_CLOSE_UNPAIRED,
  SCREEN_BTN_LEFT,
  SCREEN_BTN_MIDDLE,
  SCREEN_BTN_RIGHT,
  SCREEN_BTN_WHEEL_DOWN,
  SCREEN_BTN_WHEEL_LEFT,
  SCREEN_BTN_WHEEL_RIGHT,
  SCREEN_BTN_WHEEL_UP,
  SCREEN_OP_COPY,
  SCREEN_OP_FILL,
  SCREEN_OP_JPEG,
  SCREEN_OP_RESIZE,
  SCREEN_OP_RGBA,
  unpackScreenOps,
  type RemoteMachine,
  type RemoteScreenControl,
  type RemoteScreenEvent,
  type RemoteScreenInfo,
} from "../../../shared/api.js";
import { call, errorText, on } from "../../api.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Chip, cx, MenuButton, Spinner } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { Rich } from "../../i18n/Rich.js";
import { usePrivacy } from "../../privacy.js";
import { useConfirm, useToast } from "../../state.js";
import { shownMachineName } from "./RemoteMachineBar.js";

const QUALITY_STORAGE_KEY = "vf.remoteQuality";

export type StickyModKey = "superKey" | "alt" | "ctrl" | "shift";
export type StickyModState = "off" | "once" | "locked";
export type StickyMods = Record<StickyModKey, StickyModState>;

const INITIAL_MODS: StickyMods = { superKey: "off", alt: "off", ctrl: "off", shift: "off" };

const MOD_BUTTONS: ReadonlyArray<{ id: StickyModKey; label: string; sym: number }> = [
  { id: "superKey", label: "Super", sym: KEY.SUPER_L },
  { id: "alt", label: "Alt", sym: KEY.ALT_L },
  { id: "ctrl", label: "Ctrl", sym: KEY.CTRL_L },
  { id: "shift", label: "Shift", sym: KEY.SHIFT_L },
];

export function nextStickyModState(current: StickyModState): StickyModState {
  if (current === "off") return "once";
  if (current === "once") return "locked";
  return "off";
}

function isModifierDomKey(key: string): boolean {
  return key === "Shift" || key === "Control" || key === "Alt" || key === "AltGraph" || key === "Meta" || key === "Super" || key === "OS";
}

function isModifierCode(code: string | undefined): boolean {
  return Boolean(code && /^(?:Shift|Control|Alt|Meta|OS)(?:Left|Right)?$/i.test(code));
}

/**
 * Stateful WM sticky-modifier & physical-key dispatcher shared by RemoteCanvas and unit tests.
 * Tracks every held physical key by `event.code` (falling back to `event.key`) -> sent keysym so:
 * - keyup always releases the exact keysym sent on keydown (even if Shift/AltGr state changed before release), and
 * - blur / visibilitychange / disconnect / session teardown sends key-up for every held key so nothing stays stuck on the remote desktop.
 */
export class StickyKeyboardController {
  mods: StickyMods;
  readonly pressed = new Map<string, number>();

  constructor(
    private readonly sendKey: (down: boolean, keysym: number) => void,
    initial: StickyMods = INITIAL_MODS,
  ) {
    this.mods = { ...initial };
  }

  private symFor(id: StickyModKey): number {
    return MOD_BUTTONS.find((item) => item.id === id)!.sym;
  }

  private slotFor(event: { key: string; code?: string }): string {
    return event.code || event.key;
  }

  clickMod(id: StickyModKey): StickyMods {
    const cur = this.mods[id];
    const nextState = nextStickyModState(cur);
    this.mods = { ...this.mods, [id]: nextState };
    const sym = this.symFor(id);
    if (cur === "off" && nextState !== "off") this.sendKey(true, sym);
    else if (cur !== "off" && nextState === "off") this.sendKey(false, sym);
    return this.mods;
  }

  doubleClickMod(id: StickyModKey): StickyMods {
    const cur = this.mods[id];
    if (cur === "locked") return this.mods;
    this.mods = { ...this.mods, [id]: "locked" };
    if (cur === "off") this.sendKey(true, this.symFor(id));
    return this.mods;
  }

  keyDown(event: { key: string; code?: string; location?: number; repeat?: boolean }): boolean {
    const slot = this.slotFor(event);
    if (!slot) return false;
    const prev = this.pressed.get(slot);
    if (prev !== undefined) {
      if (event.repeat) {
        this.sendKey(true, prev);
        return true;
      }
      const fresh = keysymForKeyEvent(event) ?? prev;
      if (fresh !== prev) this.sendKey(false, prev);
      this.pressed.set(slot, fresh);
      this.sendKey(true, fresh);
      return true;
    }
    const sym = keysymForKeyEvent(event);
    if (sym === null) return false;
    this.pressed.set(slot, sym);
    this.sendKey(true, sym);
    return true;
  }

  keyUp(event: { key: string; code?: string; location?: number }): boolean {
    const slot = this.slotFor(event);
    const stored = slot ? this.pressed.get(slot) : undefined;
    if (stored !== undefined && slot) {
      this.pressed.delete(slot);
      this.sendKey(false, stored);
    } else {
      const sym = keysymForKeyEvent(event);
      if (sym === null) return false;
      this.sendKey(false, sym);
    }
    if (!isModifierDomKey(event.key) && !isModifierCode(event.code)) this.releaseOnce();
    return true;
  }

  sendEscape(): StickyMods {
    this.sendKey(true, KEY.ESCAPE);
    this.sendKey(false, KEY.ESCAPE);
    return this.releaseOnce();
  }

  releasePhysicalKeys(sendUp = true): void {
    if (this.pressed.size === 0) return;
    const heldSyms = [...this.pressed.values()].reverse();
    this.pressed.clear();
    if (sendUp) {
      for (const sym of heldSyms) this.sendKey(false, sym);
    }
  }

  releaseOnce(): StickyMods {
    let changed = false;
    const next: StickyMods = { ...this.mods };
    for (const def of MOD_BUTTONS) {
      if (this.mods[def.id] === "once") {
        next[def.id] = "off";
        changed = true;
        this.sendKey(false, def.sym);
      }
    }
    if (changed) this.mods = next;
    return this.mods;
  }

  releaseAll(sendUp = true): StickyMods {
    this.releasePhysicalKeys(sendUp);
    let changed = false;
    for (const def of MOD_BUTTONS) {
      if (this.mods[def.id] !== "off") {
        changed = true;
        if (sendUp) this.sendKey(false, def.sym);
      }
    }
    if (changed) this.mods = { ...INITIAL_MODS };
    return this.mods;
  }
}

function readSavedQuality(): number {
  try {
    const raw = Number(localStorage.getItem(QUALITY_STORAGE_KEY));
    if (raw === 3 || raw === 6 || raw === 9) return raw;
  } catch {
    /* ignore */
  }
  return 6;
}

function writeSavedQuality(quality: number): void {
  try {
    localStorage.setItem(QUALITY_STORAGE_KEY, String(quality));
  } catch {
    /* ignore */
  }
}

export interface CanvasTransform {
  scale: number;
  offX: number;
  offY: number;
}

/** Computes letterboxed Fit or clamped custom zoom/pan geometry for the remote desktop canvas. */
export function computeCanvasTransform(
  stageW: number,
  stageH: number,
  desktopW: number,
  desktopH: number,
  mode: "fit" | "custom",
  customScale: number,
  panX: number,
  panY: number,
): CanvasTransform {
  if (desktopW <= 0 || desktopH <= 0 || stageW <= 0 || stageH <= 0) {
    return { scale: 1, offX: 0, offY: 0 };
  }
  const fit = Math.min(stageW / desktopW, stageH / desktopH);
  const scale = mode === "fit" ? fit : Math.max(Math.min(fit * 0.5, 0.25), Math.min(4, customScale));
  const drawnW = desktopW * scale;
  const drawnH = desktopH * scale;
  const offX = drawnW <= stageW ? (stageW - drawnW) / 2 : Math.max(stageW - drawnW, Math.min(0, panX));
  const offY = drawnH <= stageH ? (stageH - drawnH) / 2 : Math.max(stageH - drawnH, Math.min(0, panY));
  return { scale, offX, offY };
}

/** Maps a client-space mouse/trackpad coordinate onto clamped remote desktop pixel coordinates. */
export function clientToDesktopCoords(
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
  desktopW: number,
  desktopH: number,
  transform: CanvasTransform,
): { x: number; y: number } {
  const maxX = Math.max(0, desktopW - 1);
  const maxY = Math.max(0, desktopH - 1);
  if (desktopW <= 0 || desktopH <= 0) return { x: 0, y: 0 };
  if (rect.width <= 0 || rect.height <= 0) {
    return {
      x: Math.max(0, Math.min(maxX, Math.round(clientX - rect.left))),
      y: Math.max(0, Math.min(maxY, Math.round(clientY - rect.top))),
    };
  }
  const localX = clientX - rect.left;
  const localY = clientY - rect.top;
  const scale = Math.max(0.0001, transform.scale);
  const rx = Math.round((localX - transform.offX) / scale);
  const ry = Math.round((localY - transform.offY) / scale);
  return {
    x: Math.max(0, Math.min(maxX, rx)),
    y: Math.max(0, Math.min(maxY, ry)),
  };
}

/** Maps a DOM `PointerEvent.button` (`0`=left, `1`=middle, `2`=right) to RFB button bit. */
export function rfbButtonForPointerButton(button: number): number {
  if (button === 0) return SCREEN_BTN_LEFT;
  if (button === 1) return SCREEN_BTN_MIDDLE;
  if (button === 2) return SCREEN_BTN_RIGHT;
  return 0;
}

/** Maps a DOM `PointerEvent.buttons` bitmask (`1`=left, `2`=right, `4`=middle) to RFB button bitmask. */
export function rfbMaskFromDomButtons(domButtons: number): number {
  let mask = 0;
  if (domButtons & 1) mask |= SCREEN_BTN_LEFT;
  if (domButtons & 4) mask |= SCREEN_BTN_MIDDLE;
  if (domButtons & 2) mask |= SCREEN_BTN_RIGHT;
  return mask;
}

async function decodeJpegBitmap(jpegBytes: Uint8Array): Promise<CanvasImageSource | { close?: () => void } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const copy = new Uint8Array(jpegBytes.byteLength);
      copy.set(jpegBytes);
      return await createImageBitmap(new Blob([copy], { type: "image/jpeg" }));
    } catch {
      return null;
    }
  }
  if (typeof Image !== "undefined" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
    return new Promise((resolve) => {
      const copy = new Uint8Array(jpegBytes.byteLength);
      copy.set(jpegBytes);
      const url = URL.createObjectURL(new Blob([copy], { type: "image/jpeg" }));
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        resolve(null);
      };
      img.src = url;
    });
  }
  return null;
}

/**
 * Applies a single unpacked binary opcode (`0x01..0x05`) onto an offscreen 2D backing canvas in order.
 */
export async function applyScreenOp(
  backing: HTMLCanvasElement,
  backingCtx: CanvasRenderingContext2D,
  op: Uint8Array,
  onResize?: (width: number, height: number) => void,
): Promise<void> {
  if (op.byteLength === 0) return;
  const view = new DataView(op.buffer, op.byteOffset, op.byteLength);
  const code = op[0];

  if (code === SCREEN_OP_RESIZE && op.byteLength >= 5) {
    const w = view.getUint16(1, false);
    const h = view.getUint16(3, false);
    backing.width = Math.max(1, w);
    backing.height = Math.max(1, h);
    onResize?.(w, h);
    return;
  }

  if (code === SCREEN_OP_JPEG && op.byteLength > 9) {
    const x = view.getUint16(1, false);
    const y = view.getUint16(3, false);
    const bmp = await decodeJpegBitmap(op.subarray(9));
    if (bmp) {
      backingCtx.drawImage(bmp as CanvasImageSource, x, y);
      if ("close" in bmp && typeof bmp.close === "function") bmp.close();
    }
    return;
  }

  if (code === SCREEN_OP_FILL && op.byteLength >= 12) {
    const x = view.getUint16(1, false);
    const y = view.getUint16(3, false);
    const w = view.getUint16(5, false);
    const h = view.getUint16(7, false);
    backingCtx.fillStyle = `rgb(${op[9]},${op[10]},${op[11]})`;
    backingCtx.fillRect(x, y, w, h);
    return;
  }

  if (code === SCREEN_OP_COPY && op.byteLength >= 13) {
    const x = view.getUint16(1, false);
    const y = view.getUint16(3, false);
    const w = view.getUint16(5, false);
    const h = view.getUint16(7, false);
    const sx = view.getUint16(9, false);
    const sy = view.getUint16(11, false);
    backingCtx.drawImage(backing, sx, sy, w, h, x, y, w, h);
    return;
  }

  if (code === SCREEN_OP_RGBA && op.byteLength >= 9) {
    const x = view.getUint16(1, false);
    const y = view.getUint16(3, false);
    const w = view.getUint16(5, false);
    const h = view.getUint16(7, false);
    const byteLen = w * h * 4;
    if (w === 0 || h === 0 || op.byteLength < 9 + byteLen) return;
    const pixels = new Uint8ClampedArray(byteLen);
    pixels.set(op.subarray(9, 9 + byteLen));
    const imgData =
      typeof ImageData === "function"
        ? new ImageData(pixels, w, h)
        : ({ data: pixels, width: w, height: h, colorSpace: "srgb" } as ImageData);
    backingCtx.putImageData(imgData, x, y);
  }
}

export function captureCanvasPng(backing: HTMLCanvasElement | null, desktopW: number, desktopH: number): string | null {
  if (!backing || desktopW <= 0 || desktopH <= 0) return null;
  const maxDim = 1600;
  if (Math.max(desktopW, desktopH) <= maxDim || typeof document === "undefined") {
    try {
      return backing.toDataURL("image/png");
    } catch {
      return null;
    }
  }
  const ratio = maxDim / Math.max(desktopW, desktopH);
  const scaled = document.createElement("canvas");
  scaled.width = Math.max(1, Math.round(desktopW * ratio));
  scaled.height = Math.max(1, Math.round(desktopH * ratio));
  const ctx = scaled.getContext("2d");
  if (!ctx) {
    try {
      return backing.toDataURL("image/png");
    } catch {
      return null;
    }
  }
  ctx.drawImage(backing, 0, 0, scaled.width, scaled.height);
  try {
    return scaled.toDataURL("image/png");
  } catch {
    return null;
  }
}

export type StreamPhase = "connecting" | "connected" | "screen-off" | "locked" | "unpaired" | "disconnected";

function classifyScreenFailure(message: string, machine: RemoteMachine): { phase: StreamPhase; detail: string } {
  const lower = message.toLowerCase();
  if (lower.includes("turned off") || lower.includes("screen is off")) {
    return { phase: "screen-off", detail: "" };
  }
  if (machine.state === "locked" || lower.includes("locked")) {
    return { phase: "locked", detail: message };
  }
  if (machine.state === "unpaired" || lower.includes("pairing required") || lower.includes("unpaired")) {
    return { phase: "unpaired", detail: message };
  }
  return { phase: "disconnected", detail: message };
}

export function RemoteCanvas({
  machine,
  strictOffline,
  onSnapLocal,
  onSnapRemote,
  onRequestRepair,
  initialPhase,
  initialInfo = null,
  initialDesktopSize = { width: 0, height: 0 },
  initialMods = INITIAL_MODS,
}: {
  machine: RemoteMachine;
  strictOffline: boolean;
  onSnapLocal: (dataUrl: string) => void;
  onSnapRemote: (dataUrl: string) => void;
  onRequestRepair?: (machine: RemoteMachine) => void;
  initialPhase?: StreamPhase;
  initialInfo?: RemoteScreenInfo | null;
  initialDesktopSize?: { width: number; height: number };
  initialMods?: StickyMods;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const { push, fail } = useToast();
  const confirm = useConfirm();

  const shownName = shownMachineName(machine.name, privacyOn);

  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const backingRef = useRef<HTMLCanvasElement | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const paintQueueRef = useRef<Promise<void>>(Promise.resolve());
  const drawRafRef = useRef<number>(0);
  const moveRafRef = useRef<number>(0);
  const pendingMoveRef = useRef<{ x: number; y: number } | null>(null);
  const buttonsRef = useRef<number>(0);
  const pointerPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const frameStatsRef = useRef<{ frames: number; bytes: number }>({ frames: 0, bytes: 0 });

  const [phase, setPhase] = useState<StreamPhase>(
    () =>
      initialPhase ??
      (strictOffline ? "disconnected" : machine.state === "locked" ? "locked" : machine.state === "unpaired" ? "unpaired" : "connecting"),
  );
  const [statusDetail, setStatusDetail] = useState<string>("");
  const [connectSeq, setConnectSeq] = useState(0);
  const [manualStopped, setManualStopped] = useState(false);

  const [info, setInfo] = useState<RemoteScreenInfo | null>(initialInfo);
  const [desktopSize, setDesktopSize] = useState<{ width: number; height: number }>(initialDesktopSize);
  const [quality, setQuality] = useState<number>(readSavedQuality);
  const qualityRef = useRef(quality);
  qualityRef.current = quality;
  const [selectedOutput, setSelectedOutput] = useState<string>(initialInfo?.activeMonitor ?? "");
  const selectedOutputRef = useRef(selectedOutput);
  selectedOutputRef.current = selectedOutput;

  const [zoomMode, setZoomMode] = useState<"fit" | "custom">("fit");
  const [customScale, setCustomScale] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [mods, setMods] = useState<StickyMods>(initialMods);
  const modsRef = useRef<StickyMods>(initialMods);
  modsRef.current = mods;

  const [remoteClipboard, setRemoteClipboard] = useState<string>("");
  const [stats, setStats] = useState<{ fps: number; kbps: number }>({ fps: 0, kbps: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);

  const isReadOnly = Boolean(machine.readOnly || info?.readOnly);
  const isReadOnlyRef = useRef(isReadOnly);
  isReadOnlyRef.current = isReadOnly;

  const desktopSizeRef = useRef(desktopSize);
  desktopSizeRef.current = desktopSize;

  const transformRef = useRef<CanvasTransform>({ scale: 1, offX: 0, offY: 0 });

  const ensureBacking = useCallback((): { backing: HTMLCanvasElement; ctx: CanvasRenderingContext2D | null } | null => {
    if (typeof document === "undefined") return null;
    if (!backingRef.current) {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      backingRef.current = c;
    }
    return { backing: backingRef.current, ctx: backingRef.current.getContext("2d") };
  }, []);

  const drawDisplay = useCallback(() => {
    const canvas = canvasRef.current;
    const stage = stageRef.current;
    const backing = backingRef.current;
    if (!canvas || !stage) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rect = stage.getBoundingClientRect();
    const stageW = Math.max(1, rect.width || desktopSizeRef.current.width || 1);
    const stageH = Math.max(1, rect.height || desktopSizeRef.current.height || 1);
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const pixelW = Math.max(1, Math.round(stageW * dpr));
    const pixelH = Math.max(1, Math.round(stageH * dpr));
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }

    const tf = computeCanvasTransform(
      stageW,
      stageH,
      desktopSizeRef.current.width,
      desktopSizeRef.current.height,
      zoomMode,
      customScale,
      pan.x,
      pan.y,
    );
    transformRef.current = tf;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#050506";
    ctx.fillRect(0, 0, stageW, stageH);

    if (backing && desktopSizeRef.current.width > 0 && desktopSizeRef.current.height > 0) {
      ctx.imageSmoothingEnabled = tf.scale < 1.5;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(
        backing,
        tf.offX,
        tf.offY,
        desktopSizeRef.current.width * tf.scale,
        desktopSizeRef.current.height * tf.scale,
      );
    }
  }, [zoomMode, customScale, pan.x, pan.y]);

  const scheduleDraw = useCallback(() => {
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      drawDisplay();
      return;
    }
    if (drawRafRef.current) return;
    drawRafRef.current = window.requestAnimationFrame(() => {
      drawRafRef.current = 0;
      drawDisplay();
    });
  }, [drawDisplay]);

  useEffect(() => {
    drawDisplay();
  }, [drawDisplay, desktopSize.width, desktopSize.height, isFullscreen]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onResize = () => scheduleDraw();
    window.addEventListener("resize", onResize);
    const stage = stageRef.current;
    const ro = typeof ResizeObserver !== "undefined" && stage ? new ResizeObserver(onResize) : null;
    if (ro && stage) ro.observe(stage);
    return () => {
      window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [scheduleDraw]);

  useEffect(() => {
    if (phase !== "connected") {
      setStats({ fps: 0, kbps: 0 });
      return;
    }
    const timer = setInterval(() => {
      const { frames, bytes } = frameStatsRef.current;
      frameStatsRef.current = { frames: 0, bytes: 0 };
      setStats({ fps: frames, kbps: Math.round(bytes / 1024) });
    }, 1000);
    return () => clearInterval(timer);
  }, [phase]);

  const sendControl = useCallback(
    async (control: RemoteScreenControl) => {
      const sid = sessionIdRef.current;
      if (!sid) return;
      try {
        await call("remote.screenControl", sid, control);
      } catch (error) {
        fail(error, t("common.failed"));
      }
    },
    [fail, t],
  );

  const sendKeyRaw = useCallback((down: boolean, keysym: number) => {
    const sid = sessionIdRef.current;
    if (!sid || isReadOnlyRef.current || !keysym) return;
    void call("remote.screenKey", sid, down, keysym).catch(() => undefined);
  }, []);

  const kbRef = useRef<StickyKeyboardController | null>(null);
  if (!kbRef.current) {
    kbRef.current = new StickyKeyboardController(sendKeyRaw, initialMods);
  }

  const syncModsFromController = useCallback(() => {
    const next = kbRef.current?.mods ?? INITIAL_MODS;
    modsRef.current = next;
    setMods(next);
  }, []);

  const resetPointerButtons = useCallback((sendZero = true) => {
    if (moveRafRef.current && typeof window !== "undefined") {
      window.cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = 0;
    }
    pendingMoveRef.current = null;
    const hadButtons = buttonsRef.current !== 0;
    buttonsRef.current = 0;
    const sid = sessionIdRef.current;
    if (
      hadButtons &&
      sendZero &&
      sid &&
      !isReadOnlyRef.current &&
      desktopSizeRef.current.width > 0 &&
      desktopSizeRef.current.height > 0
    ) {
      void call("remote.screenPointer", sid, 0, pointerPosRef.current.x, pointerPosRef.current.y).catch(() => undefined);
    }
    return hadButtons;
  }, []);

  const releaseAllStickyMods = useCallback(
    (sendUp = true) => {
      kbRef.current?.releaseAll(sendUp);
      syncModsFromController();
    },
    [syncModsFromController],
  );

  const releaseOnceMods = useCallback(() => {
    kbRef.current?.releaseOnce();
    syncModsFromController();
  }, [syncModsFromController]);

  // Release all held keys and pointer buttons if the window loses focus or goes hidden
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const onLoseWindow = () => {
      resetPointerButtons(true);
      kbRef.current?.releaseAll(true);
      syncModsFromController();
    };
    const onVisibility = () => {
      if (document.hidden) onLoseWindow();
    };
    window.addEventListener("blur", onLoseWindow);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onLoseWindow);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [resetPointerButtons, syncModsFromController]);

  // Reset per-machine transient state when switching machines
  const prevMachineIdRef = useRef(machine.id);
  if (prevMachineIdRef.current !== machine.id) {
    prevMachineIdRef.current = machine.id;
    kbRef.current.releaseAll(false);
    modsRef.current = INITIAL_MODS;
    setInfo(null);
    setDesktopSize({ width: 0, height: 0 });
    setSelectedOutput("");
    setRemoteClipboard("");
    setManualStopped(false);
    setMods(INITIAL_MODS);
  }

  // Open & manage the remote screen WebSocket session
  useEffect(() => {
    if (typeof window === "undefined" || !window.vibeforge) return;
    if (strictOffline) {
      setPhase("disconnected");
      setStatusDetail(t("remote.offlineBanner"));
      return;
    }
    if (manualStopped) {
      setPhase("disconnected");
      setStatusDetail("");
      return;
    }
    if (machine.state === "locked") {
      setPhase("locked");
      setStatusDetail("");
      return;
    }
    if (machine.state === "unpaired") {
      setPhase("unpaired");
      setStatusDetail("");
      return;
    }

    let cancelled = false;
    let openedSessionId: string | null = null;
    const earlyEvents: RemoteScreenEvent[] = [];

    setPhase("connecting");
    setStatusDetail("");

    const processEvent = (event: RemoteScreenEvent) => {
      if (cancelled) return;
      if (event.kind === "frame") {
        const ops = unpackScreenOps(event.data);
        frameStatsRef.current.bytes += event.data.byteLength;
        const target = ensureBacking();
        if (!target?.ctx) return;
        for (const op of ops) {
          paintQueueRef.current = paintQueueRef.current.then(() => {
            if (cancelled) return;
            return applyScreenOp(target.backing, target.ctx!, op, (w, h) => {
              desktopSizeRef.current = { width: w, height: h };
              setDesktopSize({ width: w, height: h });
            });
          });
        }
        paintQueueRef.current = paintQueueRef.current.then(() => {
          if (cancelled) return;
          frameStatsRef.current.frames += 1;
          scheduleDraw();
        });
        return;
      }

      if (event.kind === "info") {
        setInfo(event.info);
        if (event.info.activeMonitor) setSelectedOutput(event.info.activeMonitor);
        if (!event.info.available && event.info.reason === "off") {
          setPhase("screen-off");
        }
        return;
      }

      if (event.kind === "clipboard") {
        setRemoteClipboard(event.text);
        return;
      }

      if (event.kind === "notice") {
        if (event.code === "monitor" && event.monitor) {
          setSelectedOutput(event.monitor);
        } else if (event.message) {
          push("info", shownName, event.message);
        }
        return;
      }

      if (event.kind === "power-confirm") {
        const isShutdown = event.action === "shutdown";
        void confirm({
          title: t(isShutdown ? "remote.shutdownPc" : "remote.lockPc"),
          body: t(isShutdown ? "remote.shutdownConfirm" : "remote.lockConfirm", { name: shownName }),
          confirm: t(isShutdown ? "remote.shutdownPc" : "remote.lockPc"),
          danger: isShutdown,
        }).then((ok) => {
          if (ok && !cancelled && sessionIdRef.current === event.sessionId) {
            void call("remote.screenControl", event.sessionId, {
              type: "power",
              action: event.action,
              confirm: event.token,
            }).catch((err: unknown) => fail(err, t("common.failed")));
          }
        });
        return;
      }

      if (event.kind === "power-result") {
        if (event.ok) {
          push("success", t("remote.powerSent", { action: event.action, name: shownName }));
        } else if (event.error) {
          push("error", t("common.failed"), event.error);
        }
        return;
      }

      if (event.kind === "closed") {
        sessionIdRef.current = null;
        buttonsRef.current = 0;
        kbRef.current?.releaseAll(false);
        syncModsFromController();
        if (event.code === REMOTE_WS_CLOSE_SCREEN_OFF) {
          setPhase("screen-off");
          setStatusDetail("");
        } else if (event.code === REMOTE_WS_CLOSE_LOCKED) {
          setPhase("locked");
          setStatusDetail(event.reason || "");
        } else if (event.code === REMOTE_WS_CLOSE_UNPAIRED) {
          setPhase("unpaired");
          setStatusDetail(event.reason || "");
        } else {
          setPhase("disconnected");
          setStatusDetail(event.reason || "");
        }
      }
    };

    const unsubscribe = on("remote-screen", (event) => {
      if (cancelled || event.machineId !== machine.id) return;
      if (!openedSessionId) {
        earlyEvents.push(event);
        return;
      }
      if (event.sessionId !== openedSessionId) return;
      processEvent(event);
    });

    const opts = {
      quality: qualityRef.current,
      ...(selectedOutputRef.current ? { output: selectedOutputRef.current } : {}),
    };

    void call("remote.screenOpen", machine.id, opts)
      .then((res) => {
        if (cancelled) {
          void call("remote.screenClose", res.sessionId).catch(() => undefined);
          return;
        }
        openedSessionId = res.sessionId;
        sessionIdRef.current = res.sessionId;
        setPhase("connected");
        for (const buffered of earlyEvents) {
          if (buffered.sessionId === res.sessionId) processEvent(buffered);
        }
        earlyEvents.length = 0;
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const msg = errorText(err);
        const classified = classifyScreenFailure(msg, machine);
        setPhase(classified.phase);
        setStatusDetail(classified.detail);
      });

    return () => {
      cancelled = true;
      unsubscribe();
      if (moveRafRef.current && typeof window !== "undefined") {
        window.cancelAnimationFrame(moveRafRef.current);
        moveRafRef.current = 0;
      }
      pendingMoveRef.current = null;
      const hadButtons = buttonsRef.current !== 0;
      buttonsRef.current = 0;
      const sid = openedSessionId ?? sessionIdRef.current;
      if (sid) {
        sessionIdRef.current = sid;
        if (hadButtons && !isReadOnlyRef.current && desktopSizeRef.current.width > 0 && desktopSizeRef.current.height > 0) {
          void call("remote.screenPointer", sid, 0, pointerPosRef.current.x, pointerPosRef.current.y).catch(() => undefined);
        }
        kbRef.current?.releaseAll(true);
        modsRef.current = INITIAL_MODS;
        sessionIdRef.current = null;
        void call("remote.screenClose", sid).catch(() => undefined);
      } else {
        kbRef.current?.releaseAll(false);
        modsRef.current = INITIAL_MODS;
        sessionIdRef.current = null;
      }
    };
  }, [machine.id, strictOffline, manualStopped, connectSeq, ensureBacking, scheduleDraw, confirm, fail, push, shownName, syncModsFromController, t]);

  const flushPointerMove = useCallback(() => {
    if (moveRafRef.current && typeof window !== "undefined") {
      window.cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = 0;
    }
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = null;
    const sid = sessionIdRef.current;
    if (!pending || !sid || isReadOnlyRef.current) return;
    pointerPosRef.current = pending;
    void call("remote.screenPointer", sid, buttonsRef.current, pending.x, pending.y).catch(() => undefined);
  }, []);

  const coordsFromEvent = useCallback((clientX: number, clientY: number) => {
    const stage = stageRef.current;
    const rect = stage?.getBoundingClientRect() ?? { left: 0, top: 0, width: 0, height: 0 };
    const dw = desktopSizeRef.current.width;
    const dh = desktopSizeRef.current.height;
    const tf = computeCanvasTransform(
      rect.width || dw || 1,
      rect.height || dh || 1,
      dw,
      dh,
      zoomMode,
      customScale,
      pan.x,
      pan.y,
    );
    transformRef.current = tf;
    return clientToDesktopCoords(clientX, clientY, rect, dw, dh, tf);
  }, [zoomMode, customScale, pan.x, pan.y]);

  const handlePointerDown = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    stageRef.current?.focus({ preventScroll: true });
    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      /* ignore synthetic events without active pointerId */
    }
    const sid = sessionIdRef.current;
    if (!sid || isReadOnly || desktopSizeRef.current.width <= 0 || desktopSizeRef.current.height <= 0) return;
    flushPointerMove();
    const pt = coordsFromEvent(event.clientX, event.clientY);
    pointerPosRef.current = pt;
    const btn = rfbButtonForPointerButton(event.button);
    const nextButtons = btn ? (buttonsRef.current | btn) : rfbMaskFromDomButtons(event.buttons);
    buttonsRef.current = nextButtons;
    void call("remote.screenPointer", sid, nextButtons, pt.x, pt.y).catch(() => undefined);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    const sid = sessionIdRef.current;
    if (!sid || isReadOnly || desktopSizeRef.current.width <= 0 || desktopSizeRef.current.height <= 0) return;
    const pt = coordsFromEvent(event.clientX, event.clientY);
    pendingMoveRef.current = pt;
    if (typeof window === "undefined" || typeof window.requestAnimationFrame !== "function") {
      flushPointerMove();
      return;
    }
    if (!moveRafRef.current) {
      moveRafRef.current = window.requestAnimationFrame(() => {
        moveRafRef.current = 0;
        const next = pendingMoveRef.current;
        pendingMoveRef.current = null;
        const activeSid = sessionIdRef.current;
        if (!next || !activeSid || isReadOnlyRef.current) return;
        pointerPosRef.current = next;
        void call("remote.screenPointer", activeSid, buttonsRef.current, next.x, next.y).catch(() => undefined);
      });
    }
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore */
    }
    const sid = sessionIdRef.current;
    if (!sid || isReadOnly || desktopSizeRef.current.width <= 0 || desktopSizeRef.current.height <= 0) return;
    flushPointerMove();
    const pt = coordsFromEvent(event.clientX, event.clientY);
    pointerPosRef.current = pt;
    const btn = rfbButtonForPointerButton(event.button);
    const nextButtons = btn ? (buttonsRef.current & ~btn) : rfbMaskFromDomButtons(event.buttons);
    buttonsRef.current = nextButtons;
    void call("remote.screenPointer", sid, nextButtons, pt.x, pt.y).catch(() => undefined);
    if (nextButtons === 0) releaseOnceMods();
  };

  const handlePointerCancel = (event: ReactPointerEvent<HTMLCanvasElement>) => {
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    } catch {
      /* ignore */
    }
    if (resetPointerButtons(true)) releaseOnceMods();
  };

  const handleLostPointerCapture = () => {
    if (resetPointerButtons(true)) releaseOnceMods();
  };

  const handleContextMenu = (event: ReactMouseEvent<HTMLCanvasElement>) => {
    event.preventDefault();
  };

  const adjustZoom = useCallback(
    (factor: number) => {
      const stage = stageRef.current;
      const rect = stage?.getBoundingClientRect();
      const sw = rect?.width || desktopSizeRef.current.width || 1;
      const sh = rect?.height || desktopSizeRef.current.height || 1;
      const base =
        zoomMode === "fit" && desktopSizeRef.current.width > 0 && desktopSizeRef.current.height > 0
          ? Math.min(sw / desktopSizeRef.current.width, sh / desktopSizeRef.current.height)
          : customScale;
      const next = Math.max(0.25, Math.min(4, Math.round(base * factor * 100) / 100));
      setZoomMode("custom");
      setCustomScale(next);
    },
    [zoomMode, customScale],
  );

  const handleWheel = (event: ReactWheelEvent<HTMLCanvasElement>) => {
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      adjustZoom(event.deltaY < 0 ? 1.15 : 1 / 1.15);
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || isReadOnly || desktopSizeRef.current.width <= 0 || desktopSizeRef.current.height <= 0) return;
    event.preventDefault();
    const pt = coordsFromEvent(event.clientX, event.clientY);
    pointerPosRef.current = pt;
    const base = buttonsRef.current;

    if (event.deltaY !== 0) {
      const bit = event.deltaY < 0 ? SCREEN_BTN_WHEEL_UP : SCREEN_BTN_WHEEL_DOWN;
      void call("remote.screenPointer", sid, base | bit, pt.x, pt.y).catch(() => undefined);
      void call("remote.screenPointer", sid, base, pt.x, pt.y).catch(() => undefined);
    }
    if (event.deltaX !== 0) {
      const bit = event.deltaX < 0 ? SCREEN_BTN_WHEEL_LEFT : SCREEN_BTN_WHEEL_RIGHT;
      void call("remote.screenPointer", sid, base | bit, pt.x, pt.y).catch(() => undefined);
      void call("remote.screenPointer", sid, base, pt.x, pt.y).catch(() => undefined);
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.shiftKey && event.key === "Escape") {
      event.preventDefault();
      resetPointerButtons(true);
      releaseAllStickyMods(true);
      if (isFullscreen) {
        setIsFullscreen(false);
        void document.exitFullscreen?.().catch(() => undefined);
      } else {
        event.currentTarget.blur();
      }
      return;
    }
    if (!sessionIdRef.current || isReadOnly) return;
    if (!kbRef.current?.keyDown({ key: event.key, code: event.code, location: event.location, repeat: event.repeat })) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const handleKeyUp = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!sessionIdRef.current || isReadOnly) return;
    if (!kbRef.current?.keyUp({ key: event.key, code: event.code, location: event.location })) return;
    event.preventDefault();
    event.stopPropagation();
    syncModsFromController();
  };

  const handleStageBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    resetPointerButtons(true);
    kbRef.current?.releasePhysicalKeys(true);
    const nextFocus = event.relatedTarget as HTMLElement | null;
    if (!nextFocus || !nextFocus.closest?.(".remote-wm-bar")) {
      kbRef.current?.releaseAll(true);
      syncModsFromController();
    }
  };

  const handleModClick = (def: (typeof MOD_BUTTONS)[number]) => {
    if (isReadOnly) return;
    kbRef.current?.clickMod(def.id);
    syncModsFromController();
  };

  const handleModDoubleClick = (def: (typeof MOD_BUTTONS)[number]) => {
    if (isReadOnly) return;
    kbRef.current?.doubleClickMod(def.id);
    syncModsFromController();
  };

  const handleSendEscape = () => {
    if (isReadOnly || !sessionIdRef.current) return;
    kbRef.current?.sendEscape();
    syncModsFromController();
  };

  const handleQualityPick = (q: number) => {
    setQuality(q);
    writeSavedQuality(q);
    if (sessionIdRef.current) {
      void sendControl({ type: "quality", quality: q });
    }
  };

  const handleMonitorPick = (output: string) => {
    setSelectedOutput(output);
    if (sessionIdRef.current) {
      void sendControl({ type: "monitor", output });
    }
  };

  const handleWorkspacePick = (id: number) => {
    if (isReadOnly || !sessionIdRef.current) return;
    void sendControl({ type: "workspace", id });
  };

  const handleClipboardPush = async () => {
    if (isReadOnly || !sessionIdRef.current) return;
    try {
      const clip = await call("app.clipboard");
      if (!clip.text) return;
      await call("remote.screenControl", sessionIdRef.current, { type: "clipboard", text: clip.text });
      push("success", t("remote.clipboardSent", { name: shownName }));
    } catch (error) {
      fail(error, t("common.failed"));
    }
  };

  const handleClipboardPull = async () => {
    if (!remoteClipboard) return;
    try {
      await call("app.copyText", remoteClipboard);
      push("success", t("remote.clipboardPulled", { name: shownName }));
    } catch (error) {
      fail(error, t("common.failed"));
    }
  };

  const handleSnapLocal = () => {
    const png = captureCanvasPng(backingRef.current, desktopSize.width, desktopSize.height);
    if (!png) return;
    if (isFullscreen) {
      setIsFullscreen(false);
      void document.exitFullscreen?.().catch(() => undefined);
    }
    onSnapLocal(png);
  };

  const handleSnapRemote = () => {
    const png = captureCanvasPng(backingRef.current, desktopSize.width, desktopSize.height);
    if (!png) return;
    if (isFullscreen) {
      setIsFullscreen(false);
      void document.exitFullscreen?.().catch(() => undefined);
    }
    onSnapRemote(png);
  };

  const toggleFullscreen = () => {
    const next = !isFullscreen;
    setIsFullscreen(next);
    if (typeof document !== "undefined") {
      if (next) {
        void document.documentElement.requestFullscreen?.().catch(() => undefined);
      } else if (document.fullscreenElement) {
        void document.exitFullscreen?.().catch(() => undefined);
      }
    }
  };

  const reconnectNow = () => {
    setManualStopped(false);
    setConnectSeq((n) => n + 1);
  };

  const disconnectNow = () => {
    resetPointerButtons(true);
    releaseAllStickyMods(true);
    setManualStopped(true);
  };

  const hasFrame = desktopSize.width > 0 && desktopSize.height > 0;
  const monitors = info?.monitors ?? [];
  const workspaces = info?.workspaces ?? [];
  const showWorkspaces = Boolean(info?.canSwitchWorkspace && workspaces.length > 0);
  const canPower = !isReadOnly && (info?.canPower ?? true);

  return (
    <section className={cx("remote-stage-col", isFullscreen && "is-fullscreen")} aria-label={t("remote.title")}>
      {/* Toolbar */}
      <div className="remote-toolbar">
        <div className="hstack" style={{ gap: 8 }}>
          <span className={cx("remote-dot", phase === "connected" ? "working" : phase === "connecting" ? "waiting" : "offline")} aria-hidden />
          <span className="remote-conn-label">
            {phase === "connected"
              ? t("remote.connected")
              : phase === "connecting"
                ? t("remote.connecting")
                : t("remote.disconnected")}
          </span>
          {phase === "connected" && (
            <span className="mono faint" style={{ fontSize: "var(--fs-xs)" }}>
              {hasFrame ? `${desktopSize.width}×${desktopSize.height} · ` : ""}
              {stats.fps} fps · {stats.kbps} KB/s
            </span>
          )}
          {isReadOnly && <Chip tone="warn">{t("remote.readOnlyBadge")}</Chip>}
        </div>

        <span className="grow" />

        <div className="remote-toolbar-controls hstack wrap" style={{ gap: 5 }}>
          {/* Fit / 1:1 / Zoom */}
          <Button
            size="sm"
            variant="ghost"
            pressed={zoomMode === "fit"}
            onClick={() => {
              setZoomMode("fit");
              setPan({ x: 0, y: 0 });
            }}
          >
            {t("remote.fit")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            pressed={zoomMode === "custom" && Math.abs(customScale - 1) < 0.01}
            onClick={() => {
              setZoomMode("custom");
              setCustomScale(1);
              setPan({ x: 0, y: 0 });
            }}
          >
            {t("remote.actualSize")}
          </Button>
          <Button size="sm" variant="ghost" icon={ZoomOut} tip={t("remote.zoomOut")} onClick={() => adjustZoom(1 / 1.2)} />
          <Button size="sm" variant="ghost" icon={ZoomIn} tip={t("remote.zoomIn")} onClick={() => adjustZoom(1.2)} />

          {/* Quality */}
          <MenuButton
            size="sm"
            variant="ghost"
            icon={Gauge}
            tip={t("remote.quality")}
            items={[
              { heading: t("remote.quality") },
              { label: t("remote.quality.fast"), checked: quality === 3, onSelect: () => handleQualityPick(3) },
              { label: t("remote.quality.balanced"), checked: quality === 6, onSelect: () => handleQualityPick(6) },
              { label: t("remote.quality.crisp"), checked: quality === 9, onSelect: () => handleQualityPick(9) },
            ]}
          >
            {quality === 3 ? t("remote.quality.fast") : quality === 9 ? t("remote.quality.crisp") : t("remote.quality.balanced")}
          </MenuButton>

          {/* Clipboard */}
          <MenuButton
            size="sm"
            variant="ghost"
            icon={Clipboard}
            disabled={phase !== "connected"}
            items={[
              { heading: t("remote.clipboard") },
              {
                label: t("remote.clipboardPush"),
                disabled: isReadOnly,
                onSelect: () => void handleClipboardPush(),
              },
              {
                label: t("remote.clipboardPull"),
                disabled: !remoteClipboard,
                onSelect: () => void handleClipboardPull(),
              },
            ]}
          >
            {t("remote.clipboard")}
          </MenuButton>

          {/* Focus VibeForge */}
          {!isReadOnly && (info?.canFocusApp ?? true) && (
            <Button
              size="sm"
              variant="ghost"
              icon={AppWindow}
              disabled={phase !== "connected"}
              onClick={() => void sendControl({ type: "focus-vibeforge" })}
            >
              {t("remote.focusApp")}
            </Button>
          )}

          {/* Snap -> Viby */}
          <MenuButton
            size="sm"
            variant="ghost"
            icon={Camera}
            disabled={!hasFrame}
            items={[
              {
                label: t("remote.snapLocal"),
                onSelect: handleSnapLocal,
              },
              {
                label: t("remote.snapRemote", { name: shownName }),
                disabled: isReadOnly,
                onSelect: handleSnapRemote,
              },
            ]}
          >
            {t("remote.snap")}
          </MenuButton>

          {/* Guarded Power */}
          {canPower && (
            <MenuButton
              size="sm"
              variant="ghost"
              icon={Power}
              disabled={phase !== "connected"}
              items={[
                { heading: t("remote.power") },
                {
                  label: t("remote.lockPc"),
                  icon: Lock,
                  onSelect: () => void sendControl({ type: "power", action: "lock" }),
                },
                {
                  label: t("remote.shutdownPc"),
                  icon: Power,
                  danger: true,
                  onSelect: () => void sendControl({ type: "power", action: "shutdown" }),
                },
              ]}
            >
              {t("remote.power")}
            </MenuButton>
          )}

          {/* Connect / Disconnect */}
          {phase === "connected" ? (
            <Button size="sm" variant="ghost" onClick={disconnectNow}>
              {t("remote.disconnectScreen")}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" icon={RefreshCw} disabled={strictOffline} onClick={reconnectNow}>
              {manualStopped ? t("remote.connectScreen") : t("remote.reconnect")}
            </Button>
          )}

          {/* Fullscreen */}
          <Button
            size="sm"
            variant="ghost"
            icon={isFullscreen ? Minimize2 : Maximize2}
            pressed={isFullscreen}
            tip={t(isFullscreen ? "remote.exitFullscreen" : "remote.fullscreen")}
            onClick={toggleFullscreen}
          >
            {isFullscreen ? t("remote.exitFullscreen") : undefined}
          </Button>
        </div>
      </div>

      {/* WM / Compositor Bar */}
      {(phase === "connected" || monitors.length > 1 || showWorkspaces) && (
        <div className="remote-wm-bar">
          {!isReadOnly && (
            <div className="remote-wm-group hstack" style={{ gap: 4 }}>
              <span className="faint" style={{ fontSize: "var(--fs-xs)", marginRight: 2 }}>
                {t("remote.modifiers")}
              </span>
              {MOD_BUTTONS.map((def) => {
                const state = mods[def.id];
                return (
                  <button
                    key={def.id}
                    type="button"
                    className={cx("remote-mod-pill", state !== "off" && "active", state === "locked" && "locked")}
                    data-mod={def.id}
                    data-mod-state={state}
                    aria-pressed={state !== "off"}
                    disabled={phase !== "connected"}
                    {...tipProps(t("remote.modTip", { key: def.label }))}
                    onClick={() => handleModClick(def)}
                    onDoubleClick={() => handleModDoubleClick(def)}
                  >
                    <span>{def.label}</span>
                    {state === "locked" && <span className="remote-mod-lock-dot" aria-hidden />}
                  </button>
                );
              })}
              <button
                type="button"
                className="remote-mod-pill"
                disabled={phase !== "connected"}
                {...tipProps(t("remote.sendEsc"))}
                onClick={handleSendEscape}
              >
                Esc
              </button>
            </div>
          )}

          {monitors.length > 1 && (
            <div className="remote-wm-group hstack" style={{ gap: 4 }}>
              <span className="faint" style={{ fontSize: "var(--fs-xs)", marginRight: 2 }}>
                <Monitor size={11} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                {t("remote.monitor")}
              </span>
              {monitors.map((m) => {
                const active = (selectedOutput || info?.activeMonitor) === m.name;
                return (
                  <button
                    key={m.name}
                    type="button"
                    className={cx("remote-ws-pill", active && "active")}
                    aria-pressed={active}
                    onClick={() => handleMonitorPick(m.name)}
                  >
                    {m.name}
                    {m.width && m.height ? ` (${m.width}×${m.height})` : ""}
                  </button>
                );
              })}
            </div>
          )}

          {showWorkspaces && (
            <div className="remote-wm-group hstack" style={{ gap: 4 }}>
              <span className="faint" style={{ fontSize: "var(--fs-xs)", marginRight: 2 }}>
                {t("remote.workspaces")}
              </span>
              {workspaces.map((ws) => {
                const active = ws.active || ws.id === info?.activeWorkspace;
                return (
                  <button
                    key={ws.id}
                    type="button"
                    className={cx("remote-ws-pill", active && "active")}
                    aria-pressed={active}
                    disabled={isReadOnly}
                    {...tipProps(t("remote.workspaceTip", { id: String(ws.name || ws.id) }))}
                    onClick={() => handleWorkspacePick(ws.id)}
                  >
                    {ws.name || ws.id}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Interactive Canvas Stage */}
      <div
        ref={stageRef}
        className="remote-canvas-stage"
        tabIndex={0}
        role="application"
        aria-label={`${t("remote.title")} · ${shownName}`}
        onKeyDown={handleKeyDown}
        onKeyUp={handleKeyUp}
        onBlur={handleStageBlur}
      >
        <canvas
          ref={canvasRef}
          className={cx("remote-canvas", isReadOnly && "read-only")}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onLostPointerCapture={handleLostPointerCapture}
          onContextMenu={handleContextMenu}
          onWheel={handleWheel}
        />

        {phase !== "connected" && (
          <div className="remote-stage-overlay">
            {phase === "connecting" ? (
              <div className="remote-status-card card vstack" style={{ gap: 10 }}>
                <div className="hstack" style={{ gap: 10 }}>
                  <Spinner />
                  <strong>{t("remote.connecting")}</strong>
                </div>
              </div>
            ) : phase === "screen-off" ? (
              <div className="remote-status-card card vstack" style={{ gap: 10 }}>
                <div className="hstack" style={{ gap: 8 }}>
                  <MonitorOff size={18} className="accent-text" />
                  <strong>{t("remote.screenOffTitle", { name: shownName })}</strong>
                </div>
                <p className="muted" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
                  <Rich text={t("remote.screenOffBody")} />
                </p>
                <div className="hstack" style={{ justifyContent: "flex-end" }}>
                  <Button size="sm" variant="primary" icon={RefreshCw} onClick={reconnectNow}>
                    {t("remote.reconnect")}
                  </Button>
                </div>
              </div>
            ) : phase === "locked" ? (
              <div className="remote-status-card card vstack" style={{ gap: 10 }}>
                <div className="hstack" style={{ gap: 8 }}>
                  <Lock size={18} className="accent-text" />
                  <strong>{t("remote.state.locked")}</strong>
                </div>
                <p className="muted" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
                  {t("remote.screenLockedBody", { name: shownName })}
                </p>
                <div className="hstack" style={{ justifyContent: "flex-end" }}>
                  <Button size="sm" variant="primary" icon={RefreshCw} onClick={reconnectNow}>
                    {t("remote.reconnect")}
                  </Button>
                </div>
              </div>
            ) : phase === "unpaired" ? (
              <div className="remote-status-card card vstack" style={{ gap: 10 }}>
                <div className="hstack" style={{ gap: 8 }}>
                  <ShieldAlert size={18} className="accent-text" />
                  <strong>{t("remote.state.unpaired")}</strong>
                </div>
                {statusDetail && (
                  <p className="muted" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
                    {statusDetail}
                  </p>
                )}
                <div className="hstack" style={{ gap: 8, justifyContent: "flex-end" }}>
                  {onRequestRepair && (
                    <Button size="sm" variant="primary" onClick={() => onRequestRepair(machine)}>
                      {t("remote.pairAction")}
                    </Button>
                  )}
                  <Button size="sm" icon={RefreshCw} onClick={reconnectNow}>
                    {t("remote.reconnect")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="remote-status-card card vstack" style={{ gap: 10 }}>
                <div className="hstack" style={{ gap: 8 }}>
                  <MonitorOff size={18} className="faint" />
                  <strong>{t("remote.disconnected")}</strong>
                </div>
                {statusDetail && (
                  <p className="muted" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
                    {statusDetail}
                  </p>
                )}
                <div className="hstack" style={{ justifyContent: "flex-end" }}>
                  <Button size="sm" variant="primary" icon={RefreshCw} disabled={strictOffline} onClick={reconnectNow}>
                    {manualStopped ? t("remote.connectScreen") : t("remote.reconnect")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
