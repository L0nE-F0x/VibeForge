import { createHash } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";

// Minimal RFC 6455 WebSocket server framing with zero external dependencies.
// Handles upgrade handshake, masked client frames (text, binary, ping, pong, close,
// fragmented messages), unmasked server frames, keepalive pings, and backpressure checks.

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_CLIENT_MESSAGE = 1024 * 1024; // 1 MiB cap for client control/clipboard messages
/** The most frames one message may come in. Empty ones add no bytes, so the size cap alone never stops them. */
const MAX_FRAGMENTS = 256;
const PING_EVERY_MS = 15_000;
const PONG_TIMEOUT_MS = 30_000;

export const WS_OP_CONT = 0x0;
export const WS_OP_TEXT = 0x1;
export const WS_OP_BINARY = 0x2;
export const WS_OP_CLOSE = 0x8;
export const WS_OP_PING = 0x9;
export const WS_OP_PONG = 0xa;

export interface WsHandlers {
  onText?: (text: string) => void;
  onBinary?: (data: Buffer) => void;
  onClose?: (code: number, reason: string) => void;
  onError?: (error: Error) => void;
}

/** Computes the RFC 6455 Sec-WebSocket-Accept header value for a client key. */
export function wsAcceptKey(key: string): string {
  return createHash("sha1")
    .update(`${key.trim()}${WS_GUID}`)
    .digest("base64");
}

/** Encodes a single unmasked server-to-client WebSocket frame. */
export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = len;
  } else if (len < 65536) {
    frame[1] = 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 127;
    frame.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    frame.writeUInt32BE(len >>> 0, 6);
  }
  payload.copy(frame, headerLen);
  return frame;
}

/** Encodes a masked client-to-server WebSocket frame (useful for tests). */
export function encodeClientWsFrame(opcode: number, payload: Buffer, mask: Buffer = Buffer.from([0x12, 0x34, 0x56, 0x78])): Buffer {
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;
  const frame = Buffer.allocUnsafe(headerLen + 4 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len < 65536) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeUInt32BE(Math.floor(len / 0x100000000), 2);
    frame.writeUInt32BE(len >>> 0, 6);
  }
  mask.copy(frame, headerLen, 0, 4);
  for (let i = 0; i < len; i += 1) {
    frame[headerLen + 4 + i] = payload[i] ^ mask[i & 3];
  }
  return frame;
}

/** Writes a plain HTTP error onto a raw upgrade socket and closes it. */
export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  const body = JSON.stringify({ error: message });
  const text = status === 401 ? "Unauthorized" : status === 403 ? "Forbidden" : status === 423 ? "Locked" : status === 404 ? "Not Found" : "Bad Request";
  try {
    socket.end(
      `HTTP/1.1 ${status} ${text}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      () => {
        socket.destroy();
      },
    );
  } catch {
    socket.destroy();
  }
}

export class WsConnection {
  private buffer: Buffer = Buffer.alloc(0);
  private fragOpcode = 0;
  private fragParts: Buffer[] = [];
  private fragBytes = 0;
  private fragCount = 0;
  private closed = false;
  private lastPongAt = Date.now();
  private pingTimer: NodeJS.Timeout | null = null;
  private handlers: WsHandlers;

  constructor(
    private readonly socket: Duplex,
    head: Buffer,
    handlers: WsHandlers = {},
    opts: { keepalive?: boolean } = {},
  ) {
    this.handlers = handlers;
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
      this.pingTimer = setInterval(() => {
        if (this.closed) return;
        if (Date.now() - this.lastPongAt > PONG_TIMEOUT_MS) {
          this.close(1001, "Timed out");
          return;
        }
        this.sendRaw(WS_OP_PING, Buffer.alloc(0));
      }, PING_EVERY_MS);
      this.pingTimer.unref();
    }
    if (head.length > 0) {
      queueMicrotask(() => {
        if (!this.closed) this.onData(head);
      });
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.socket.destroyed && this.socket.writable;
  }

  /** Queued outbound bytes on the underlying TCP socket, used for frame backpressure. */
  get bufferedBytes(): number {
    return this.socket.writableLength;
  }

  setHandlers(handlers: WsHandlers): void {
    this.handlers = handlers;
  }

  sendBinary(data: Buffer): boolean {
    return this.sendRaw(WS_OP_BINARY, data);
  }

  sendText(text: string): boolean {
    return this.sendRaw(WS_OP_TEXT, Buffer.from(text, "utf8"));
  }

  sendJson(value: unknown): boolean {
    return this.sendText(JSON.stringify(value));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    // A close frame holds 125 bytes, two of them the code: the reason is cut to fit, between characters.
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
      return this.socket.write(encodeWsFrame(opcode, payload));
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
    this.buffer = Buffer.alloc(0);
    this.fragParts = [];
    this.handlers.onClose?.(code, reason);
  }

  private onData(chunk: Buffer): void {
    if (this.closed) return;
    this.lastPongAt = Date.now();
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    while (!this.closed && this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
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
        if (hi > 0 || lo > MAX_CLIENT_MESSAGE) {
          this.close(1009, "Message too big");
          return;
        }
        len = lo;
        offset = 10;
      }
      if (len > MAX_CLIENT_MESSAGE) {
        this.close(1009, "Message too big");
        return;
      }
      if (!masked) {
        // RFC 6455 §5.1: client-to-server frames must be masked.
        this.close(1002, "Unmasked client frame");
        return;
      }
      const total = offset + 4 + len;
      if (this.buffer.length < total) return;
      const mask0 = this.buffer[offset];
      const mask1 = this.buffer[offset + 1];
      const mask2 = this.buffer[offset + 2];
      const mask3 = this.buffer[offset + 3];
      const payload = Buffer.allocUnsafe(len);
      const dataStart = offset + 4;
      for (let i = 0; i < len; i += 1) {
        const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
        payload[i] = this.buffer[dataStart + i] ^ m;
      }
      this.buffer = total === this.buffer.length ? Buffer.alloc(0) : this.buffer.subarray(total);
      this.dispatch(opcode, fin, payload);
    }
  }

  private dispatch(opcode: number, fin: boolean, payload: Buffer): void {
    // RFC 6455 §5.5: a control frame is never split and carries at most 125 bytes.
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
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
      this.close(code, reason);
      return;
    }
    if (opcode === WS_OP_TEXT || opcode === WS_OP_BINARY) {
      // A new message may not start inside one that is still coming in pieces (§5.4).
      if (this.fragOpcode) {
        this.close(1002, "Protocol error");
        return;
      }
      if (fin) {
        if (opcode === WS_OP_TEXT) this.handlers.onText?.(payload.toString("utf8"));
        else this.handlers.onBinary?.(payload);
      } else {
        this.fragOpcode = opcode;
        this.fragParts = [payload];
        this.fragBytes = payload.length;
        this.fragCount = 1;
      }
      return;
    }
    if (opcode === WS_OP_CONT && this.fragOpcode) {
      this.fragBytes += payload.length;
      this.fragCount += 1;
      if (this.fragBytes > MAX_CLIENT_MESSAGE || this.fragCount > MAX_FRAGMENTS) {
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

/** Validates an incoming HTTP upgrade request and completes the RFC 6455 handshake. */
export function acceptWebSocket(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  handlers: WsHandlers = {},
  opts: { keepalive?: boolean } = {},
): WsConnection | null {
  const upgrade = String(req.headers.upgrade ?? "").trim().toLowerCase();
  const version = String(req.headers["sec-websocket-version"] ?? "").trim();
  const key = String(req.headers["sec-websocket-key"] ?? "").trim();
  if (upgrade !== "websocket" || version !== "13" || !key) {
    rejectUpgrade(socket, 400, "Invalid WebSocket upgrade request.");
    return null;
  }
  const accept = wsAcceptKey(key);
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return new WsConnection(socket, head, handlers, opts);
}
