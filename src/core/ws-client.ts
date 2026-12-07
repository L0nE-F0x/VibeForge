import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Duplex } from "node:stream";
import {
  encodeClientWsFrame,
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WS_OP_CONT,
  WS_OP_PING,
  WS_OP_PONG,
  WS_OP_TEXT,
  type WsHandlers,
  wsAcceptKey,
} from "./ws-frame.js";

// Zero-dependency RFC 6455 WebSocket client over node:http / node:https.
// Validates 101 Switching Protocols + Sec-WebSocket-Accept, masks all outbound client frames,
// reassembles fragmented server messages up to 16 MiB (full-HD RGBA/JPEG rectangles),
// answers server PINGs with masked PONGs, and runs an optional keepalive ping loop.

export const DEFAULT_WS_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_WS_TIMEOUT_MS = 15_000;
const DEFAULT_PING_EVERY_MS = 15_000;
const DEFAULT_PONG_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FRAGMENTS = 4096;

export interface WsClientOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxMessageBytes?: number;
  maxFragments?: number;
  keepalive?: boolean;
  pingIntervalMs?: number;
  pongTimeoutMs?: number;
  handlers?: WsHandlers;
}

export class WsUpgradeError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "WsUpgradeError";
  }
}

export class WsClientConnection {
  private buffer: Buffer;
  private fragOpcode = 0;
  private fragParts: Buffer[] = [];
  private fragBytes = 0;
  private fragCount = 0;
  private closed = false;
  private lastPongAt = Date.now();
  private pingTimer: NodeJS.Timeout | null = null;
  private readyTimer: NodeJS.Immediate | null = null;
  private handlers: WsHandlers;
  private ready: boolean;
  private readonly maxMessageBytes: number;
  private readonly maxFragments: number;

  constructor(
    private readonly socket: Duplex,
    head: Buffer,
    handlers: WsHandlers = {},
    opts: {
      maxMessageBytes?: number;
      maxFragments?: number;
      keepalive?: boolean;
      pingIntervalMs?: number;
      pongTimeoutMs?: number;
    } = {},
  ) {
    this.handlers = handlers;
    this.maxMessageBytes = opts.maxMessageBytes ?? DEFAULT_WS_MAX_MESSAGE_BYTES;
    this.maxFragments = opts.maxFragments ?? DEFAULT_MAX_FRAGMENTS;
    this.buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    this.ready = false;

    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
      socket.setNoDelay(true);
    }

    socket.on("data", (chunk: Buffer) => this.onData(chunk));
    socket.on("close", () => this.finish(1006, ""));
    socket.on("end", () => {
      this.finish(1000, "");
      if (!socket.destroyed) socket.end();
    });
    socket.on("error", (err: Error) => {
      if (!this.closed) this.handlers.onError?.(err);
      this.finish(1006, err.message);
    });

    if (opts.keepalive !== false) {
      const pingEvery = opts.pingIntervalMs ?? DEFAULT_PING_EVERY_MS;
      const pongTimeout = opts.pongTimeoutMs ?? DEFAULT_PONG_TIMEOUT_MS;
      this.pingTimer = setInterval(() => {
        if (this.closed) return;
        if (Date.now() - this.lastPongAt > pongTimeout) {
          this.close(1001, "Timed out");
          return;
        }
        this.sendRaw(WS_OP_PING, Buffer.alloc(0));
      }, pingEvery);
      this.pingTimer.unref();
    }

    const hasInitialHandlers = Boolean(handlers.onText || handlers.onBinary || handlers.onClose || handlers.onError);
    if (hasInitialHandlers) {
      // Defer initial drain to setImmediate so `await connectWebSocket(...)` resolves before push callbacks fire.
      this.readyTimer = setImmediate(() => {
        this.readyTimer = null;
        this.ready = true;
        if (!this.closed && this.buffer.length > 0) this.parseLoop();
      });
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  get bufferedBytes(): number {
    return this.socket.writableLength;
  }

  setHandlers(handlers: WsHandlers): void {
    this.handlers = handlers;
    this.ready = true;
    if (this.readyTimer) {
      clearImmediate(this.readyTimer);
      this.readyTimer = null;
    }
    if (!this.closed && this.buffer.length > 0) {
      queueMicrotask(() => {
        if (!this.closed) this.parseLoop();
      });
    }
  }

  sendBinary(data: Buffer | Uint8Array): boolean {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    return this.sendRaw(WS_OP_BINARY, buf);
  }

  sendText(text: string): boolean {
    return this.sendRaw(WS_OP_TEXT, Buffer.from(text, "utf8"));
  }

  sendJson(value: unknown): boolean {
    return this.sendText(JSON.stringify(value));
  }

  ping(payload: Buffer = Buffer.alloc(0)): boolean {
    return this.sendRaw(WS_OP_PING, payload.subarray(0, 125));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    let reasonBuf = Buffer.from(reason, "utf8");
    if (reasonBuf.length > 123) {
      let end = 123;
      while (end > 0 && (reasonBuf[end] & 0xc0) === 0x80) end -= 1;
      reasonBuf = reasonBuf.subarray(0, end);
    }
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.sendRaw(WS_OP_CLOSE, payload);
    this.finish(code, reason);
    try {
      this.socket.end(() => {
        this.socket.destroy();
      });
    } catch {
      this.socket.destroy();
    }
  }

  private sendRaw(opcode: number, payload: Buffer): boolean {
    if (!this.isOpen) return false;
    try {
      const mask = randomBytes(4);
      return this.socket.write(encodeClientWsFrame(opcode, payload, mask));
    } catch {
      this.finish(1006, "Write failed");
      return false;
    }
  }

  private finish(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.readyTimer) {
      clearImmediate(this.readyTimer);
      this.readyTimer = null;
    }
    this.buffer = Buffer.alloc(0);
    this.fragParts = [];
    this.handlers.onClose?.(code, reason);
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.lastPongAt = Date.now();
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    if (this.ready) this.parseLoop();
  }

  private parseLoop(): void {
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      if ((b0 & 0x70) !== 0) {
        this.close(1002, "Protocol error");
        return;
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (masked) {
        // RFC 6455 §5.1: server-to-client frames must not be masked.
        this.close(1002, "Masked server frame");
        return;
      }
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const hi = this.buffer.readUInt32BE(2);
        const lo = this.buffer.readUInt32BE(6);
        if (hi > 0 || lo > this.maxMessageBytes) {
          this.close(1009, "Message too big");
          return;
        }
        len = lo;
        offset = 10;
      }
      if (len > this.maxMessageBytes) {
        this.close(1009, "Message too big");
        return;
      }
      const total = offset + len;
      if (this.buffer.length < total) return;
      const payload = Buffer.from(this.buffer.subarray(offset, total));
      this.buffer = total === this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(total);
      this.dispatch(opcode, fin, payload);
    }
  }

  private dispatch(opcode: number, fin: boolean, payload: Buffer): void {
    if (opcode >= WS_OP_CLOSE && (!fin || payload.length > 125)) {
      this.close(1002, "Protocol error");
      return;
    }
    if (opcode === WS_OP_PING) {
      this.sendRaw(WS_OP_PONG, payload);
      return;
    }
    if (opcode === WS_OP_PONG) {
      this.lastPongAt = Date.now();
      return;
    }
    if (opcode === WS_OP_CLOSE) {
      if (payload.length === 1) {
        this.close(1002, "Protocol error");
        return;
      }
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.close(code, reason);
      return;
    }
    if (opcode === WS_OP_TEXT || opcode === WS_OP_BINARY) {
      if (this.fragOpcode !== 0) {
        this.close(1002, "Protocol error");
        return;
      }
      if (fin) {
        if (opcode === WS_OP_TEXT) this.handlers.onText?.(payload.toString("utf8"));
        else this.handlers.onBinary?.(payload);
      } else {
        this.fragOpcode = opcode;
        this.fragParts = payload.length > 0 ? [payload] : [];
        this.fragBytes = payload.length;
        this.fragCount = 1;
      }
      return;
    }
    if (opcode === WS_OP_CONT && this.fragOpcode !== 0) {
      this.fragBytes += payload.length;
      this.fragCount += 1;
      if (this.fragBytes > this.maxMessageBytes || this.fragCount > this.maxFragments) {
        this.close(1009, "Message too big");
        return;
      }
      if (payload.length > 0) this.fragParts.push(payload);
      if (fin) {
        const full = Buffer.concat(this.fragParts);
        const op = this.fragOpcode;
        this.fragOpcode = 0;
        this.fragParts = [];
        this.fragBytes = 0;
        this.fragCount = 0;
        if (op === WS_OP_TEXT) this.handlers.onText?.(full.toString("utf8"));
        else this.handlers.onBinary?.(full);
      }
      return;
    }
    this.close(1002, "Protocol error");
  }
}

/**
 * Opens an RFC 6455 WebSocket client connection over `node:http` (`ws:`/`http:`) or `node:https` (`wss:`/`https:`).
 */
export function connectWebSocket(url: string, opts: WsClientOptions = {}): Promise<WsClientConnection> {
  return new Promise((resolve, reject) => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      reject(new Error(`Invalid WebSocket URL: ${url}`));
      return;
    }
    const isSecure = parsed.protocol === "wss:" || parsed.protocol === "https:";
    const isPlain = parsed.protocol === "ws:" || parsed.protocol === "http:";
    if (!isSecure && !isPlain) {
      reject(new Error(`Unsupported WebSocket protocol: ${parsed.protocol}`));
      return;
    }

    const key = randomBytes(16).toString("base64");
    const expectedAccept = wsAcceptKey(key);
    const timeoutMs = opts.timeoutMs ?? DEFAULT_WS_TIMEOUT_MS;
    const transport = isSecure ? https : http;
    const defaultPort = isSecure ? 443 : 80;
    const port = parsed.port ? Number(parsed.port) : defaultPort;

    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    const req = transport.request({
      protocol: isSecure ? "https:" : "http:",
      hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
      port,
      path: `${parsed.pathname || "/"}${parsed.search}`,
      method: "GET",
      headers: {
        ...opts.headers,
        Host: parsed.host,
        Upgrade: "websocket",
        Connection: "Upgrade",
        "Sec-WebSocket-Key": key,
        "Sec-WebSocket-Version": "13",
      },
    });

    const timer = setTimeout(() => {
      req.destroy();
      fail(new Error("WebSocket connection timed out."));
    }, timeoutMs);
    timer.unref();

    req.on("error", (err) => fail(err));

    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (total < 4096) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          chunks.push(buf.subarray(0, 4096 - total));
          total += buf.length;
        }
      });
      res.on("end", () => {
        const status = res.statusCode ?? 0;
        const raw = Buffer.concat(chunks).toString("utf8");
        let message = `WebSocket upgrade rejected (${status})`;
        try {
          const parsedBody = JSON.parse(raw) as { error?: unknown };
          if (typeof parsedBody?.error === "string" && parsedBody.error.trim()) {
            message = parsedBody.error.trim();
          }
        } catch {
          /* non-JSON rejection body */
        }
        res.socket?.destroy();
        fail(new WsUpgradeError(message, status));
      });
      res.on("error", (err) => fail(err));
    });

    req.on("upgrade", (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      clearTimeout(timer);
      const status = res.statusCode ?? 0;
      const upgrade = String(res.headers.upgrade ?? "").toLowerCase();
      const connection = String(res.headers.connection ?? "")
        .toLowerCase()
        .split(",")
        .map((part) => part.trim());
      const accept = String(res.headers["sec-websocket-accept"] ?? "").trim();

      if (status !== 101 || upgrade !== "websocket" || !connection.includes("upgrade") || accept !== expectedAccept) {
        socket.destroy();
        settled = true;
        reject(new Error("Invalid WebSocket upgrade handshake response."));
        return;
      }

      settled = true;
      resolve(
        new WsClientConnection(socket, head, opts.handlers ?? {}, {
          maxMessageBytes: opts.maxMessageBytes,
          maxFragments: opts.maxFragments,
          keepalive: opts.keepalive,
          pingIntervalMs: opts.pingIntervalMs,
          pongTimeoutMs: opts.pongTimeoutMs,
        }),
      );
    });

    req.end();
  });
}
