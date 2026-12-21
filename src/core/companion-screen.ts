import { randomBytes, timingSafeEqual } from "node:crypto";
import { RfbClient } from "./rfb-client.js";
import type { AuditEvent } from "./types.js";
import type { WsConnection } from "./ws-frame.js";

// Binary wire protocol and server-side WebSocket <-> RFB bridge for the Phone Remote Screen.
//
// Server -> Client binary opcodes:
//   0x01 Resize:  [1, w:u16, h:u16]
//   0x02 JPEG:    [2, x:u16, y:u16, w:u16, h:u16, ...jpegBytes]
//   0x03 Fill:    [3, x:u16, y:u16, w:u16, h:u16, r:u8, g:u8, b:u8]
//   0x04 Copy:    [4, x:u16, y:u16, w:u16, h:u16, sx:u16, sy:u16]
//   0x05 RGBA:    [5, x:u16, y:u16, w:u16, h:u16, ...rgbaBytes]
//   0x06 Commit:  [6]
//
// Client -> Server binary opcodes:
//   0x10 Pointer: [0x10, buttons:u8, x:u16, y:u16]
//   0x11 Key:     [0x11, down:u8, keysym:u32]
//
// The small controls go as JSON text, either way: quality, refresh, monitor, clipboard, workspace,
// focus-vibeforge and power from the phone; info, clipboard, notice, error, power-confirm and
// power-result from the computer. `power` is answered with a `power-confirm` code that the phone
// sends back before anything is locked or shut down.

export const OP_RESIZE = 0x01;
export const OP_JPEG = 0x02;
export const OP_FILL = 0x03;
export const OP_COPY = 0x04;
export const OP_RGBA = 0x05;
export const OP_COMMIT = 0x06;

export const OP_POINTER = 0x10;
export const OP_KEY = 0x11;

/** Pause asking wayvnc for the next incremental frame while outbound WS buffer exceeds this (prevents latency bloat on 4G). */
const BACKPRESSURE_BYTES = 256 * 1024;
const BACKPRESSURE_POLL_MS = 25;
const PAUSE_CHECK_MS = 1000;
const CLIPBOARD_MAX = 64 * 1024;
/** How long the phone has to send back the one-time code that confirms Lock PC or Shut down PC. */
export const POWER_CONFIRM_MS = 30_000;

/** WebSocket close codes the phone reads: the session ended for good, so it does not reconnect by itself. */
export const WS_CLOSE_LOCKED = 4023;
export const WS_CLOSE_SCREEN_OFF = 4024;
export const WS_CLOSE_UNPAIRED = 4025;

export interface ScreenMonitor {
  name: string;
  width: number;
  height: number;
  focused: boolean;
}

export interface ScreenWorkspace {
  id: number;
  name: string;
  monitor: string;
  windows: number;
  active: boolean;
}

export type ScreenUnavailableReason = "off" | "no-wayvnc" | "no-wayland" | "unsupported-compositor";

export interface ScreenStatus {
  available: boolean;
  reason?: ScreenUnavailableReason;
  installHint?: string;
  compositor?: string;
  monitors: ScreenMonitor[];
  activeMonitor: string;
  workspaces: ScreenWorkspace[];
  activeWorkspace: number | null;
  canSwitchWorkspace: boolean;
  canFocusApp: boolean;
  canPower: boolean;
}

export interface ScreenSessionTarget {
  target: { path: string } | { host: string; port: number };
  status: ScreenStatus;
  release: () => void;
}

export interface ScreenActions {
  status(): Promise<ScreenStatus>;
  /**
   * One wayvnc serves every viewer. `onSwitch` is told when another viewer moves the stream to
   * another monitor, just before the stream this viewer holds ends, so it can follow instead of
   * being cut off.
   */
  open(output?: string, onSwitch?: (output: string) => void): Promise<ScreenSessionTarget>;
  /** These three throw, with why, when the desktop refused or the command could not start. */
  switchWorkspace?(id: number): Promise<ScreenStatus>;
  focusApp?(): Promise<ScreenStatus>;
  power?(action: "lock" | "shutdown"): Promise<void>;
}

/** The screen's answer while Settings → Phone leaves Remote Screen off: nothing is looked up or started. */
export function screenOffStatus(): ScreenStatus {
  return { available: false, reason: "off", monitors: [], activeMonitor: "", workspaces: [], activeWorkspace: null, canSwitchWorkspace: false, canFocusApp: false, canPower: false };
}

export function encodeResize(w: number, h: number): Buffer {
  const b = Buffer.allocUnsafe(5);
  b[0] = OP_RESIZE;
  b.writeUInt16BE(w, 1);
  b.writeUInt16BE(h, 3);
  return b;
}

export function encodeJpeg(x: number, y: number, w: number, h: number, data: Buffer): Buffer {
  const b = Buffer.allocUnsafe(9 + data.length);
  b[0] = OP_JPEG;
  b.writeUInt16BE(x, 1);
  b.writeUInt16BE(y, 3);
  b.writeUInt16BE(w, 5);
  b.writeUInt16BE(h, 7);
  data.copy(b, 9);
  return b;
}

export function encodeFill(x: number, y: number, w: number, h: number, r: number, g: number, bVal: number): Buffer {
  const b = Buffer.allocUnsafe(12);
  b[0] = OP_FILL;
  b.writeUInt16BE(x, 1);
  b.writeUInt16BE(y, 3);
  b.writeUInt16BE(w, 5);
  b.writeUInt16BE(h, 7);
  b[9] = r & 0xff;
  b[10] = g & 0xff;
  b[11] = bVal & 0xff;
  return b;
}

export function encodeCopy(x: number, y: number, w: number, h: number, sx: number, sy: number): Buffer {
  const b = Buffer.allocUnsafe(13);
  b[0] = OP_COPY;
  b.writeUInt16BE(x, 1);
  b.writeUInt16BE(y, 3);
  b.writeUInt16BE(w, 5);
  b.writeUInt16BE(h, 7);
  b.writeUInt16BE(sx, 9);
  b.writeUInt16BE(sy, 11);
  return b;
}

export function encodeRgba(x: number, y: number, w: number, h: number, rgba: Buffer): Buffer {
  const b = Buffer.allocUnsafe(9 + rgba.length);
  b[0] = OP_RGBA;
  b.writeUInt16BE(x, 1);
  b.writeUInt16BE(y, 3);
  b.writeUInt16BE(w, 5);
  b.writeUInt16BE(h, 7);
  rgba.copy(b, 9);
  return b;
}

const COMMIT_FRAME = Buffer.from([OP_COMMIT]);

export interface ScreenBridgeOptions {
  ws: WsConnection;
  actions: ScreenActions;
  output?: string;
  quality?: number;
  readOnly: () => boolean;
  paused: () => boolean;
  onAudit?: (event: Omit<AuditEvent, "id" | "at">) => void;
  onLog?: (line: string) => void;
  onDone?: () => void;
  /** A sentence from the computer (why a command was refused or failed), in the phone's language where the app knows it. */
  say?: (message: string) => Promise<string>;
}

/**
 * Bridges one authenticated WebSocket screen viewer to the local wayvnc RFB stream,
 * enforcing VibeForge's Read-Only Mode, App Lock pause, monitor switching, and flow control.
 */
export class ScreenBridge {
  private rfb: RfbClient | null = null;
  private releaseTarget: (() => void) | null = null;
  private disposed = false;
  private quality: number;
  private pendingUpdateTimer: NodeJS.Timeout | null = null;
  private pauseTimer: NodeJS.Timeout | null = null;
  private switching = false;
  private attaching = false;
  /** A monitor asked for while the stream was still connecting: it waits its turn (the last one wins). */
  private queued: { output?: string } | null = null;
  private opened = false;
  private powerConfirm: { token: string; action: "lock" | "shutdown"; expiresAt: number } | null = null;

  constructor(private readonly opts: ScreenBridgeOptions) {
    this.quality = opts.quality ?? 6;
    opts.ws.setHandlers({
      onBinary: (data) => this.onClientBinary(data),
      onText: (text) => void this.onClientText(text),
      onClose: () => this.dispose(),
      onError: () => this.dispose(),
    });
    // The lock itself ends the session at once (the server's checkScreens); this catches anything that missed it.
    this.pauseTimer = setInterval(() => this.stopIfPaused(), PAUSE_CHECK_MS);
    this.pauseTimer.unref();
    this.attach(opts.output);
  }

  /** Ends this viewer's session for a reason the phone shows: locked, switched off, or this phone removed. */
  end(code: number, reason: string, errorCode: string): void {
    if (this.disposed) return;
    this.opts.ws.sendJson({ type: "error", code: errorCode, message: reason });
    this.opts.ws.close(code, reason);
    this.dispose();
  }

  /** True, and the session over, when VibeForge is locked with phone access paused: nothing more is taken from this phone. */
  private stopIfPaused(): boolean {
    if (this.disposed) return true;
    if (!this.opts.paused()) return false;
    this.end(WS_CLOSE_LOCKED, "VibeForge is locked.", "locked");
    return true;
  }

  private sendStatus(status: ScreenStatus): void {
    this.opts.ws.sendJson({
      type: "info",
      ...status,
      readOnly: this.opts.readOnly(),
    });
  }

  /** Another viewer moved the one shared stream to `output`: say so, and follow it there. */
  private onStreamMoved(output: string): void {
    if (this.disposed) return;
    this.opts.ws.sendJson({ type: "notice", code: "monitor", monitor: output });
    this.attach(output);
  }

  private attach(output?: string): void {
    if (this.attaching) {
      // One at a time: cutting a connect short to start the next used to end the whole session.
      this.queued = { output };
      return;
    }
    void this.runAttach(output);
  }

  private async runAttach(output?: string): Promise<void> {
    this.attaching = true;
    this.switching = true;
    this.detachRfb();
    try {
      const opened = await this.opts.actions.open(output, (next) => this.onStreamMoved(next));
      if (this.disposed) {
        opened.release();
        return;
      }
      this.releaseTarget = opened.release;
      const client = new RfbClient(
        opened.target,
        {
          onResize: (w, h) => {
            if (!this.disposed) this.opts.ws.sendBinary(encodeResize(w, h));
          },
          onJpeg: (x, y, w, h, data) => {
            if (!this.disposed) this.opts.ws.sendBinary(encodeJpeg(x, y, w, h, data));
          },
          onFill: (x, y, w, h, r, g, b) => {
            if (!this.disposed) this.opts.ws.sendBinary(encodeFill(x, y, w, h, r, g, b));
          },
          onCopy: (x, y, w, h, sx, sy) => {
            if (!this.disposed) this.opts.ws.sendBinary(encodeCopy(x, y, w, h, sx, sy));
          },
          onRgba: (x, y, w, h, rgba) => {
            if (!this.disposed) this.opts.ws.sendBinary(encodeRgba(x, y, w, h, rgba));
          },
          onCommit: (resized) => {
            if (this.disposed) return;
            this.opts.ws.sendBinary(COMMIT_FRAME);
            this.scheduleNextUpdate(client, !resized);
          },
          onClipboard: (text) => {
            // What is copied on the computer stays there for a phone that may only watch.
            if (this.disposed || this.opts.readOnly() || this.opts.paused()) return;
            this.opts.ws.sendJson({ type: "clipboard", text: text.slice(0, CLIPBOARD_MAX) });
          },
          onClose: (err) => {
            if (this.disposed || this.switching || this.rfb !== client) return;
            if (err) this.opts.ws.sendJson({ type: "error", message: err.message });
            this.opts.ws.close(1011, err?.message ?? "Screen stream ended");
            this.dispose();
          },
        },
        { quality: this.quality },
      );
      this.rfb = client;
      this.sendStatus(opened.status);
      await client.connect();
      if (!this.opened && !this.disposed) {
        // Once per session, and only once the screen is really showing: a phone that keeps failing to
        // connect leaves no line per try.
        this.opened = true;
        this.opts.onAudit?.({ category: "phone", action: "screen.open", outcome: "ok", summary: "Phone opened remote screen view." });
      }
    } catch (error) {
      // With another monitor already asked for, that one is tried next instead of giving up here.
      if (this.disposed || this.queued) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.opts.onLog?.(`Phone screen: attach failed: ${detail.split("\n")[0].slice(0, 200)}`);
      const message = await this.words(error);
      if (this.disposed || this.queued) return;
      this.opts.ws.sendJson({ type: "error", message });
      this.opts.ws.close(1011, message.slice(0, 120));
      this.dispose();
    } finally {
      this.attaching = false;
      this.switching = false;
      const next = this.queued;
      this.queued = null;
      if (next && !this.disposed) this.attach(next.output);
    }
  }

  private scheduleNextUpdate(client: RfbClient, incremental: boolean): void {
    if (this.disposed || this.rfb !== client) return;
    if (this.opts.ws.bufferedBytes <= BACKPRESSURE_BYTES) {
      client.requestUpdate(incremental);
      return;
    }
    if (this.pendingUpdateTimer) clearTimeout(this.pendingUpdateTimer);
    this.pendingUpdateTimer = setTimeout(() => {
      this.pendingUpdateTimer = null;
      this.scheduleNextUpdate(client, incremental);
    }, BACKPRESSURE_POLL_MS);
    this.pendingUpdateTimer.unref();
  }

  private onClientBinary(data: Buffer): void {
    if (this.stopIfPaused() || !this.rfb || data.length === 0) return;
    if (this.opts.readOnly()) return;
    const op = data[0];
    if (op === OP_POINTER && data.length >= 6) {
      const buttons = data[1];
      const x = data.readUInt16BE(2);
      const y = data.readUInt16BE(4);
      this.rfb.sendPointer(x, y, buttons);
    } else if (op === OP_KEY && data.length >= 6) {
      const down = data[1] !== 0;
      const keysym = data.readUInt32BE(2);
      this.rfb.sendKey(keysym, down);
    }
  }

  private async onClientText(raw: string): Promise<void> {
    if (this.stopIfPaused()) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "quality" && typeof msg.level === "number") {
      this.quality = Math.max(0, Math.min(9, Math.round(msg.level)));
      this.rfb?.setQuality(this.quality);
      return;
    }
    if (type === "refresh") {
      this.rfb?.requestUpdate(false);
      try {
        const status = await this.opts.actions.status();
        if (!this.disposed) this.sendStatus(status);
      } catch {
        /* ignore */
      }
      return;
    }
    if (type === "monitor" && typeof msg.name === "string" && msg.name.trim()) {
      this.attach(msg.name.trim().slice(0, 64));
      return;
    }
    if (this.opts.readOnly()) {
      if (type === "power") {
        this.opts.onAudit?.({
          category: "phone",
          action: "screen.power",
          outcome: "denied",
          summary: "Blocked remote power command in read-only phone mode.",
        });
      }
      return;
    }
    if (type === "clipboard" && typeof msg.text === "string") {
      this.rfb?.sendClipboard(msg.text.slice(0, CLIPBOARD_MAX));
      return;
    }
    if (type === "workspace" && typeof msg.id === "number" && Number.isInteger(msg.id) && msg.id >= 1 && msg.id <= 99) {
      if (this.opts.actions.switchWorkspace) await this.desktopAction(this.opts.actions.switchWorkspace(msg.id));
      return;
    }
    if (type === "focus-vibeforge") {
      if (this.opts.actions.focusApp) await this.desktopAction(this.opts.actions.focusApp());
      return;
    }
    if (type === "power" && (msg.action === "lock" || msg.action === "shutdown")) {
      await this.power(msg.action, typeof msg.confirm === "string" ? msg.confirm : "");
    }
  }

  /** Why something went wrong, as the phone should read it. */
  private async words(error: unknown): Promise<string> {
    const message = error instanceof Error ? error.message : String(error);
    return this.opts.say ? this.opts.say(message).catch(() => message) : message;
  }

  /** A workspace switch or Focus VibeForge: the new state on success, the desktop's own refusal otherwise. */
  private async desktopAction(run: Promise<ScreenStatus>): Promise<void> {
    try {
      const status = await run;
      if (!this.disposed) this.sendStatus(status);
    } catch (error) {
      const message = await this.words(error);
      if (!this.disposed) this.opts.ws.sendJson({ type: "error", message });
    }
  }

  /**
   * Lock PC and Shut down PC take two messages: the first is answered with a one-time code, and only
   * a second one carrying that code (for the same action, within the half minute) does it. One stray
   * or replayed message can't lock or shut the computer down.
   */
  private async power(action: "lock" | "shutdown", confirm: string): Promise<void> {
    const actions = this.opts.actions;
    if (!actions.power) return;
    if (!confirm) {
      const token = randomBytes(18).toString("base64url");
      this.powerConfirm = { token, action, expiresAt: Date.now() + POWER_CONFIRM_MS };
      this.opts.ws.sendJson({ type: "power-confirm", action, token });
      return;
    }
    const asked = this.powerConfirm;
    this.powerConfirm = null;
    const matches = asked !== null && asked.action === action && Date.now() < asked.expiresAt && sameText(asked.token, confirm);
    if (!matches) {
      this.opts.onAudit?.({ category: "phone", action: `screen.${action}`, outcome: "denied", summary: `Refused remote ${action}: it was not confirmed.` });
      this.opts.ws.sendJson({ type: "power-result", action, ok: false, code: "unconfirmed" });
      return;
    }
    try {
      // Called on the actions object, never as a bare function: PhoneScreen.power reads `this`.
      await actions.power(action);
      this.opts.onAudit?.({ category: "phone", action: `screen.${action}`, outcome: "ok", summary: `Phone triggered remote ${action}.` });
      if (!this.disposed) this.opts.ws.sendJson({ type: "power-result", action, ok: true });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.opts.onAudit?.({ category: "phone", action: `screen.${action}`, outcome: "failed", summary: `Remote ${action} from the phone failed: ${detail.slice(0, 200)}` });
      const message = await this.words(error);
      if (!this.disposed) this.opts.ws.sendJson({ type: "power-result", action, ok: false, message });
    }
  }

  private detachRfb(): void {
    if (this.pendingUpdateTimer) {
      clearTimeout(this.pendingUpdateTimer);
      this.pendingUpdateTimer = null;
    }
    const rfb = this.rfb;
    this.rfb = null;
    rfb?.close();
    const release = this.releaseTarget;
    this.releaseTarget = null;
    release?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.queued = null;
    this.powerConfirm = null;
    if (this.pauseTimer) {
      clearInterval(this.pauseTimer);
      this.pauseTimer = null;
    }
    this.detachRfb();
    if (this.opts.ws.isOpen) this.opts.ws.close(1000, "");
    this.opts.onDone?.();
  }
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
