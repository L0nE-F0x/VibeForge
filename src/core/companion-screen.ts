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

export type ScreenUnavailableReason = "no-wayvnc" | "no-wayland" | "unsupported-compositor";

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
  open(output?: string): Promise<ScreenSessionTarget>;
  switchWorkspace?(id: number): Promise<ScreenStatus>;
  focusApp?(): Promise<ScreenStatus>;
  power?(action: "lock" | "shutdown"): Promise<void>;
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
  onDone?: () => void;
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

  constructor(private readonly opts: ScreenBridgeOptions) {
    this.quality = opts.quality ?? 6;
    opts.ws.setHandlers({
      onBinary: (data) => this.onClientBinary(data),
      onText: (text) => void this.onClientText(text),
      onClose: () => this.dispose(),
      onError: () => this.dispose(),
    });
    this.pauseTimer = setInterval(() => {
      if (this.disposed) return;
      if (this.opts.paused()) {
        this.opts.ws.sendJson({ type: "error", code: "locked", message: "VibeForge is locked." });
        this.opts.ws.close(4023, "VibeForge is locked");
        this.dispose();
      }
    }, PAUSE_CHECK_MS);
    this.pauseTimer.unref();
    void this.attach(opts.output);
  }

  private sendStatus(status: ScreenStatus): void {
    this.opts.ws.sendJson({
      type: "info",
      ...status,
      readOnly: this.opts.readOnly(),
    });
  }

  private async attach(output?: string): Promise<void> {
    this.switching = true;
    this.detachRfb();
    try {
      const opened = await this.opts.actions.open(output);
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
            if (!this.disposed) this.opts.ws.sendJson({ type: "clipboard", text: text.slice(0, CLIPBOARD_MAX) });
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
      this.switching = false;
    } catch (error) {
      this.switching = false;
      if (this.disposed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.opts.ws.sendJson({ type: "error", message });
      this.opts.ws.close(1011, message.slice(0, 120));
      this.dispose();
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
    if (this.disposed || !this.rfb || data.length === 0) return;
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
    if (this.disposed) return;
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
        this.sendStatus(await this.opts.actions.status());
      } catch {
        /* ignore */
      }
      return;
    }
    if (type === "monitor" && typeof msg.name === "string" && msg.name.trim()) {
      const name = msg.name.trim().slice(0, 64);
      await this.attach(name);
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
      if (this.opts.actions.switchWorkspace) {
        const status = await this.opts.actions.switchWorkspace(msg.id).catch(() => null);
        if (status && !this.disposed) this.sendStatus(status);
      }
      return;
    }
    if (type === "focus-vibeforge") {
      if (this.opts.actions.focusApp) {
        const status = await this.opts.actions.focusApp().catch(() => null);
        if (status && !this.disposed) this.sendStatus(status);
      }
      return;
    }
    if (type === "power" && (msg.action === "lock" || msg.action === "shutdown")) {
      if (this.opts.actions.power) {
        this.opts.onAudit?.({
          category: "phone",
          action: `screen.${msg.action}`,
          outcome: "ok",
          summary: `Phone triggered remote ${msg.action}.`,
        });
        await this.opts.actions.power(msg.action).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          if (!this.disposed) this.opts.ws.sendJson({ type: "error", message });
        });
      }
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
    if (this.pauseTimer) {
      clearInterval(this.pauseTimer);
      this.pauseTimer = null;
    }
    this.detachRfb();
    if (this.opts.ws.isOpen) this.opts.ws.close(1000, "");
    this.opts.onDone?.();
  }
}
