import net from "node:net";
import zlib from "node:zlib";

// Minimal RFB 3.8 (VNC) client for connecting to VibeForge's private local wayvnc socket.
// Architecture and Tight/ZRLE decoding inspired by Mobile Remote by Max T Media
// (https://github.com/maxamillionthieme-a11y/mobile-remote, MIT License).
//
// Requests 32-bit little-endian RGBA pixel format (redShift=0, greenShift=8, blueShift=16) so
// Raw, Tight, and ZRLE pixels all land in HTML5 Canvas ImageData [R, G, B, 255] byte order
// without channel swapping, while Tight-JPEG tiles forward directly to browser createImageBitmap().

export const RFB_SEC_NONE = 1;
export const RFB_ENC_RAW = 0;
export const RFB_ENC_COPY_RECT = 1;
export const RFB_ENC_TIGHT = 7;
export const RFB_ENC_ZRLE = 16;
export const RFB_ENC_DESKTOP_SIZE = -223;
export const RFB_ENC_LAST_RECT = -224;

/** The largest clipboard text taken from the screen server; a longer one is read past and dropped. */
export const RFB_CLIPBOARD_MAX = 1024 * 1024;
/** No screen is wider or taller than this: a server that says so is not one to allocate frames for. */
const MAX_DIMENSION = 16_384;
/** The most compressed bytes one ZRLE rectangle may announce. */
const MAX_PACKED = 64 * 1024 * 1024;

export interface RfbListener {
  onResize(width: number, height: number): void;
  onJpeg(x: number, y: number, w: number, h: number, data: Buffer): void;
  onFill(x: number, y: number, w: number, h: number, r: number, g: number, b: number): void;
  onCopy(x: number, y: number, w: number, h: number, sx: number, sy: number): void;
  onRgba(x: number, y: number, w: number, h: number, rgba: Buffer): void;
  /** Called after all rects in a FramebufferUpdate have been emitted. */
  onCommit(resized: boolean): void;
  onClipboard?(text: string): void;
  onClose?(error?: Error): void;
}

/** Async buffered reader over a Node net.Socket that pulls exact byte counts cleanly. */
class ByteReader {
  private chunks: Buffer[] = [];
  private offset = 0;
  private available = 0;
  private ended = false;
  private error: Error | null = null;
  private waiter: { need: number; resolve: () => void; reject: (err: Error) => void } | null = null;

  constructor(socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      if (chunk.length === 0) return;
      this.chunks.push(chunk);
      this.available += chunk.length;
      if (this.waiter && this.available >= this.waiter.need) {
        const w = this.waiter;
        this.waiter = null;
        w.resolve();
      }
    });
    socket.on("end", () => {
      this.ended = true;
      this.failWaiter(new Error("VNC connection closed"));
    });
    socket.on("close", () => {
      this.ended = true;
      this.failWaiter(new Error("VNC connection closed"));
    });
    socket.on("error", (err: Error) => {
      this.error = err;
      this.ended = true;
      this.failWaiter(err);
    });
  }

  private failWaiter(err: Error): void {
    if (!this.waiter) return;
    const w = this.waiter;
    this.waiter = null;
    w.reject(err);
  }

  async read(n: number): Promise<Buffer> {
    if (n === 0) return Buffer.alloc(0);
    while (this.available < n) {
      if (this.error) throw this.error;
      if (this.ended) throw new Error("VNC connection closed unexpectedly");
      await new Promise<void>((resolve, reject) => {
        this.waiter = { need: n, resolve, reject };
      });
    }
    this.available -= n;
    const first = this.chunks[0];
    if (first && first.length - this.offset >= n) {
      const slice = first.subarray(this.offset, this.offset + n);
      this.offset += n;
      if (this.offset === first.length) {
        this.chunks.shift();
        this.offset = 0;
      }
      return slice;
    }
    const out = Buffer.allocUnsafe(n);
    let pos = 0;
    while (pos < n) {
      const head = this.chunks[0];
      const take = Math.min(n - pos, head.length - this.offset);
      head.copy(out, pos, this.offset, this.offset + take);
      pos += take;
      this.offset += take;
      if (this.offset === head.length) {
        this.chunks.shift();
        this.offset = 0;
      }
    }
    return out;
  }

  /** Reads past `n` bytes a piece at a time, so a length the server made up is never held in memory whole. */
  async skip(n: number): Promise<void> {
    let left = n;
    while (left > 0) {
      const take = Math.min(left, 64 * 1024);
      await this.read(take);
      left -= take;
    }
  }

  async u8(): Promise<number> {
    return (await this.read(1))[0];
  }

  async u16(): Promise<number> {
    return (await this.read(2)).readUInt16BE(0);
  }

  async u32(): Promise<number> {
    return (await this.read(4)).readUInt32BE(0);
  }

  async i32(): Promise<number> {
    return (await this.read(4)).readInt32BE(0);
  }
}

/** Persistent zlib inflate stream wrapper that preserves the sliding window across RFB rects. */
class PersistentInflate {
  private stream: zlib.Inflate = zlib.createInflate();

  reset(): void {
    try {
      this.stream.close();
    } catch {
      /* already closed */
    }
    this.stream = zlib.createInflate();
  }

  /** `limit` is the most the rectangle can need: data that inflates past it is refused, not collected. */
  inflate(packed: Buffer, limit: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      const stream = this.stream;
      let size = 0;
      let failed = false;
      const onData = (c: Buffer) => {
        if (failed) return;
        size += c.length;
        if (size > limit) {
          failed = true;
          cleanup();
          // The stream is of no use after this: the next rectangle would continue the same flood.
          this.reset();
          reject(new Error("Invalid RFB data: inflated past its rectangle"));
          return;
        }
        chunks.push(c);
      };
      const onError = (err: Error) => {
        if (failed) return;
        failed = true;
        cleanup();
        reject(err);
      };
      const cleanup = () => {
        stream.off("data", onData);
        stream.off("error", onError);
      };
      stream.on("data", onData);
      stream.on("error", onError);
      stream.write(packed);
      stream.flush(zlib.constants.Z_SYNC_FLUSH, () => {
        if (failed) return;
        cleanup();
        resolve(Buffer.concat(chunks));
      });
    });
  }

  dispose(): void {
    try {
      this.stream.close();
    } catch {
      /* ignore */
    }
  }
}

export class RfbClient {
  width = 0;
  height = 0;
  desktopName = "";
  private quality = 6;
  private socket: net.Socket | null = null;
  private reader: ByteReader | null = null;
  private closed = false;
  private readonly tightStreams = [new PersistentInflate(), new PersistentInflate(), new PersistentInflate(), new PersistentInflate()];
  private readonly zrleStream = new PersistentInflate();

  constructor(
    private readonly target: { path: string } | { host: string; port: number },
    private readonly listener: RfbListener,
    opts: { quality?: number } = {},
  ) {
    if (opts.quality !== undefined) this.quality = clampQuality(opts.quality);
  }

  async connect(timeoutMs = 6000): Promise<void> {
    let handshakeTimer: NodeJS.Timeout | undefined;
    let timedOut = false;
    const timeoutError = new Error("Timed out connecting to wayvnc");
    let activeSocket: net.Socket | null = null;
    const deadline = new Promise<never>((_, reject) => {
      handshakeTimer = setTimeout(() => {
        timedOut = true;
        activeSocket?.destroy();
        reject(timeoutError);
      }, timeoutMs);
    });
    const run = async (): Promise<void> => {
      const socket = await new Promise<net.Socket>((resolve, reject) => {
        const s = "path" in this.target ? net.createConnection(this.target.path) : net.createConnection({ host: this.target.host, port: this.target.port });
        activeSocket = s;
        s.once("connect", () => {
          if (!("path" in this.target)) s.setNoDelay(true);
          resolve(s);
        });
        s.once("error", (err) => {
          reject(err);
        });
      });
      if (this.closed || timedOut) {
        socket.destroy();
        return;
      }
      this.socket = socket;
      this.reader = new ByteReader(socket);

      const version = (await this.reader.read(12)).toString("ascii");
      if (!version.startsWith("RFB ")) throw new Error("Local screen server did not speak RFB");
      this.write(Buffer.from("RFB 003.008\n", "ascii"));

      const count = await this.reader.u8();
      if (count === 0) {
        const len = await this.reader.u32();
        const reason = (await this.reader.read(Math.min(len, 1024))).toString("utf8");
        throw new Error(`wayvnc refused connection: ${reason}`);
      }
      const types = await this.reader.read(count);
      if (!types.includes(RFB_SEC_NONE)) {
        throw new Error(`Unexpected local VNC security types (${[...types].join(", ")})`);
      }
      this.write(Buffer.from([RFB_SEC_NONE]));
      const secResult = await this.reader.u32();
      if (secResult !== 0) {
        throw new Error("wayvnc authentication failed");
      }

      // ClientInit (shared = 1) -> ServerInit
      this.write(Buffer.from([1]));
      this.width = await this.reader.u16();
      this.height = await this.reader.u16();
      checkSize(this.width, this.height);
      await this.reader.read(16); // server pixel format (replaced below)
      const nameLen = await this.reader.u32();
      this.desktopName = (await this.reader.read(Math.min(nameLen, 4096))).toString("utf8");
    };
    try {
      await Promise.race([run(), deadline]);
    } catch (error) {
      if (timedOut) {
        this.close();
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(handshakeTimer);
    }
    if (this.closed) return;

    this.sendPixelFormat();
    this.sendEncodings();
    this.listener.onResize(this.width, this.height);
    this.requestUpdate(false);

    void this.readLoop();
  }

  setQuality(level: number): void {
    this.quality = clampQuality(level);
    this.sendEncodings();
  }

  requestUpdate(incremental: boolean): void {
    if (this.closed || !this.width || !this.height) return;
    const msg = Buffer.allocUnsafe(10);
    msg[0] = 3;
    msg[1] = incremental ? 1 : 0;
    msg.writeUInt16BE(0, 2);
    msg.writeUInt16BE(0, 4);
    msg.writeUInt16BE(this.width, 6);
    msg.writeUInt16BE(this.height, 8);
    this.write(msg);
  }

  sendPointer(x: number, y: number, buttons: number): void {
    if (this.closed || !this.width || !this.height) return;
    const cx = Math.max(0, Math.min(this.width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(this.height - 1, Math.round(y)));
    const msg = Buffer.allocUnsafe(6);
    msg[0] = 5;
    msg[1] = buttons & 0xff;
    msg.writeUInt16BE(cx, 2);
    msg.writeUInt16BE(cy, 4);
    this.write(msg);
  }

  sendKey(keysym: number, down: boolean): void {
    if (this.closed) return;
    const msg = Buffer.allocUnsafe(8);
    msg[0] = 4;
    msg[1] = down ? 1 : 0;
    msg[2] = 0;
    msg[3] = 0;
    msg.writeUInt32BE(keysym >>> 0, 4);
    this.write(msg);
  }

  sendClipboard(text: string): void {
    if (this.closed) return;
    const bytes = Buffer.from(text, "utf8");
    const msg = Buffer.allocUnsafe(8 + bytes.length);
    msg[0] = 6;
    msg[1] = 0;
    msg[2] = 0;
    msg[3] = 0;
    msg.writeUInt32BE(bytes.length, 4);
    bytes.copy(msg, 8);
    this.write(msg);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const z of this.tightStreams) z.dispose();
    this.zrleStream.dispose();
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  private write(buf: Buffer): void {
    if (this.closed || !this.socket || this.socket.destroyed) return;
    try {
      this.socket.write(buf);
    } catch {
      this.close();
    }
  }

  private sendPixelFormat(): void {
    // 32bpp, depth 24, little-endian, true-color, R@0, G@8, B@16 => [R, G, B, X] bytes = Canvas RGBA!
    const msg = Buffer.alloc(20);
    msg[0] = 0;
    msg[4] = 32; // bits-per-pixel
    msg[5] = 24; // depth
    msg[6] = 0; // big-endian = false
    msg[7] = 1; // true-color = true
    msg.writeUInt16BE(255, 8); // red-max
    msg.writeUInt16BE(255, 10); // green-max
    msg.writeUInt16BE(255, 12); // blue-max
    msg[14] = 0; // red-shift
    msg[15] = 8; // green-shift
    msg[16] = 16; // blue-shift
    this.write(msg);
  }

  private sendEncodings(): void {
    const encs = [
      RFB_ENC_TIGHT,
      RFB_ENC_ZRLE,
      RFB_ENC_COPY_RECT,
      RFB_ENC_RAW,
      RFB_ENC_DESKTOP_SIZE,
      RFB_ENC_LAST_RECT,
      -32 + this.quality,
      -256 + 6,
    ];
    const msg = Buffer.allocUnsafe(4 + encs.length * 4);
    msg[0] = 2;
    msg[1] = 0;
    msg.writeUInt16BE(encs.length, 2);
    for (let i = 0; i < encs.length; i += 1) {
      msg.writeInt32BE(encs[i], 4 + i * 4);
    }
    this.write(msg);
  }

  private async readLoop(): Promise<void> {
    const reader = this.reader;
    if (!reader) return;
    try {
      while (!this.closed) {
        const type = await reader.u8();
        if (type === 0) {
          await this.readFramebufferUpdate(reader);
        } else if (type === 1) {
          // SetColourMapEntries (unused in true-color mode)
          await reader.read(3);
          const count = await reader.u16();
          await reader.read(count * 6);
        } else if (type === 2) {
          // Bell (ignored)
        } else if (type === 3) {
          await reader.read(3);
          const len = await reader.u32();
          if (len > RFB_CLIPBOARD_MAX) {
            await reader.skip(len);
          } else {
            const data = await reader.read(len);
            this.listener.onClipboard?.(data.toString("utf8"));
          }
        } else {
          throw new Error(`Unknown RFB server message type: ${type}`);
        }
      }
    } catch (error) {
      if (!this.closed) {
        this.close();
        this.listener.onClose?.(error instanceof Error ? error : new Error(String(error)));
      }
      return;
    }
    this.listener.onClose?.();
  }

  private async readFramebufferUpdate(reader: ByteReader): Promise<void> {
    await reader.u8(); // padding
    const rects = await reader.u16();
    let resized = false;
    for (let i = 0; i < rects; i += 1) {
      const x = await reader.u16();
      const y = await reader.u16();
      const w = await reader.u16();
      const h = await reader.u16();
      const enc = await reader.i32();
      if (enc === RFB_ENC_DESKTOP_SIZE) {
        checkSize(w, h);
        this.width = w;
        this.height = h;
        resized = true;
        this.listener.onResize(w, h);
        continue;
      }
      if (enc === RFB_ENC_LAST_RECT) break;
      // A rectangle is a piece of the screen: one that reaches past it would have memory set aside by the server's say-so.
      if (x + w > this.width || y + h > this.height) throw new Error(`Invalid RFB rectangle: outside the screen (${w}x${h} at ${x},${y})`);
      if (enc === RFB_ENC_RAW) {
        await this.decodeRaw(reader, x, y, w, h);
      } else if (enc === RFB_ENC_COPY_RECT) {
        const sx = await reader.u16();
        const sy = await reader.u16();
        this.listener.onCopy(x, y, w, h, sx, sy);
      } else if (enc === RFB_ENC_TIGHT) {
        await this.decodeTight(reader, x, y, w, h);
      } else if (enc === RFB_ENC_ZRLE) {
        await this.decodeZrle(reader, x, y, w, h);
      } else {
        throw new Error(`Unsupported RFB encoding: ${enc}`);
      }
    }
    this.listener.onCommit(resized);
  }

  private async decodeRaw(reader: ByteReader, x: number, y: number, w: number, h: number): Promise<void> {
    const raw = await reader.read(w * h * 4);
    const rgba = Buffer.from(raw);
    for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
    this.listener.onRgba(x, y, w, h, rgba);
  }

  private async readCompactLength(reader: ByteReader): Promise<number> {
    let b = await reader.u8();
    let len = b & 0x7f;
    if (b & 0x80) {
      b = await reader.u8();
      len |= (b & 0x7f) << 7;
      if (b & 0x80) {
        b = await reader.u8();
        len |= b << 14;
      }
    }
    return len;
  }

  private async decodeTight(reader: ByteReader, x: number, y: number, w: number, h: number): Promise<void> {
    const ctl = await reader.u8();
    for (let i = 0; i < 4; i += 1) {
      if (ctl & (1 << i)) this.tightStreams[i].reset();
    }
    const kind = ctl >> 4;
    if (kind === 0x08) {
      // Fill
      const rgb = await reader.read(3);
      this.listener.onFill(x, y, w, h, rgb[0], rgb[1], rgb[2]);
      return;
    }
    if (kind === 0x09) {
      // JPEG
      const len = await this.readCompactLength(reader);
      const jpeg = Buffer.from(await reader.read(len));
      this.listener.onJpeg(x, y, w, h, jpeg);
      return;
    }
    if (kind > 0x09) throw new Error(`Invalid Tight control byte: 0x${ctl.toString(16)}`);

    const stream = this.tightStreams[kind & 0x03];
    const filter = kind & 0x04 ? await reader.u8() : 0;
    let palette: Buffer = Buffer.alloc(0);
    let paletteSize = 0;
    let expected = 0;
    if (filter === 0 || filter === 2) {
      expected = w * h * 3;
    } else if (filter === 1) {
      paletteSize = (await reader.u8()) + 1;
      palette = Buffer.from(await reader.read(paletteSize * 3));
      expected = paletteSize === 2 ? Math.ceil(w / 8) * h : w * h;
    } else {
      throw new Error(`Unknown Tight filter: ${filter}`);
    }

    let data: Buffer;
    if (expected < 12) {
      data = await reader.read(expected);
    } else {
      const packedLen = await this.readCompactLength(reader);
      const packed = await reader.read(packedLen);
      data = await stream.inflate(packed, expected);
    }

    const rgba = Buffer.allocUnsafe(w * h * 4);
    if (filter === 0) {
      let o = 0;
      for (let i = 0; i + 2 < data.length && o + 3 < rgba.length; i += 3, o += 4) {
        rgba[o] = data[i];
        rgba[o + 1] = data[i + 1];
        rgba[o + 2] = data[i + 2];
        rgba[o + 3] = 255;
      }
      // Fewer pixels than the rectangle holds: the rest is black, never whatever the memory held before.
      for (; o + 3 < rgba.length; o += 4) {
        rgba[o] = 0;
        rgba[o + 1] = 0;
        rgba[o + 2] = 0;
        rgba[o + 3] = 255;
      }
    } else if (filter === 1 && paletteSize === 2) {
      const rowBytes = Math.ceil(w / 8);
      let o = 0;
      for (let row = 0; row < h; row += 1) {
        for (let col = 0; col < w; col += 1) {
          const bit = (data[row * rowBytes + (col >> 3)] >> (7 - (col & 7))) & 1;
          const p = bit * 3;
          rgba[o++] = palette[p];
          rgba[o++] = palette[p + 1];
          rgba[o++] = palette[p + 2];
          rgba[o++] = 255;
        }
      }
    } else if (filter === 1) {
      let o = 0;
      const maxIdx = paletteSize - 1;
      for (let i = 0; i < w * h; i += 1) {
        const idx = Math.min(data[i] ?? 0, maxIdx) * 3;
        rgba[o++] = palette[idx];
        rgba[o++] = palette[idx + 1];
        rgba[o++] = palette[idx + 2];
        rgba[o++] = 255;
      }
    } else {
      // Tight gradient filter (filter === 2)
      const prev = new Int32Array(w * 3);
      const cur = new Int32Array(w * 3);
      let di = 0;
      let o = 0;
      for (let row = 0; row < h; row += 1) {
        for (let col = 0; col < w; col += 1) {
          for (let c = 0; c < 3; c += 1) {
            const left = col > 0 ? cur[(col - 1) * 3 + c] : 0;
            const up = prev[col * 3 + c];
            const upLeft = col > 0 ? prev[(col - 1) * 3 + c] : 0;
            const predict = Math.max(0, Math.min(255, left + up - upLeft));
            cur[col * 3 + c] = (data[di++] + predict) & 0xff;
          }
          rgba[o++] = cur[col * 3];
          rgba[o++] = cur[col * 3 + 1];
          rgba[o++] = cur[col * 3 + 2];
          rgba[o++] = 255;
        }
        prev.set(cur);
      }
    }
    this.listener.onRgba(x, y, w, h, rgba);
  }

  private async decodeZrle(reader: ByteReader, x: number, y: number, w: number, h: number): Promise<void> {
    const packedLen = await reader.u32();
    if (packedLen > MAX_PACKED) throw new Error("Invalid ZRLE rectangle: too large");
    const packed = await reader.read(packedLen);
    // The most a rectangle can take: every pixel its own run (a colour and a length), and a full palette for each 64×64 tile.
    const tiles = Math.ceil(w / 64) * Math.ceil(h / 64);
    const data = await this.zrleStream.inflate(packed, w * h * 4 + tiles * 512 + 1024);
    const rgba = Buffer.allocUnsafe(w * h * 4);
    let zp = 0;

    const readCpixel = (): [number, number, number] => {
      const r = data[zp++] ?? 0;
      const g = data[zp++] ?? 0;
      const b = data[zp++] ?? 0;
      return [r, g, b];
    };

    const readRunLength = (): number => {
      let len = 1;
      while (zp < data.length) {
        const b = data[zp++];
        len += b;
        if (b !== 255) return len;
      }
      return len;
    };

    const setPixel = (px: number, py: number, r: number, g: number, b: number) => {
      const o = (py * w + px) * 4;
      rgba[o] = r;
      rgba[o + 1] = g;
      rgba[o + 2] = b;
      rgba[o + 3] = 255;
    };

    for (let ty = 0; ty < h; ty += 64) {
      const th = Math.min(64, h - ty);
      for (let tx = 0; tx < w; tx += 64) {
        const tw = Math.min(64, w - tx);
        const sub = data[zp++];
        if (sub === 0) {
          for (let py = 0; py < th; py += 1) {
            for (let px = 0; px < tw; px += 1) {
              const [r, g, b] = readCpixel();
              setPixel(tx + px, ty + py, r, g, b);
            }
          }
        } else if (sub === 1) {
          const [r, g, b] = readCpixel();
          for (let py = 0; py < th; py += 1) {
            for (let px = 0; px < tw; px += 1) setPixel(tx + px, ty + py, r, g, b);
          }
        } else if (sub >= 2 && sub <= 16) {
          const pal: Array<[number, number, number]> = [];
          for (let p = 0; p < sub; p += 1) pal.push(readCpixel());
          const bits = sub === 2 ? 1 : sub <= 4 ? 2 : 4;
          const mask = (1 << bits) - 1;
          for (let py = 0; py < th; py += 1) {
            let shift = 8;
            let byte = 0;
            for (let px = 0; px < tw; px += 1) {
              if (shift === 0 || shift === 8) {
                byte = data[zp++] ?? 0;
                shift = 8;
              }
              shift -= bits;
              const [r, g, b] = pal[Math.min((byte >> shift) & mask, sub - 1)];
              setPixel(tx + px, ty + py, r, g, b);
            }
          }
        } else if (sub === 128) {
          let i = 0;
          const total = tw * th;
          while (i < total) {
            const [r, g, b] = readCpixel();
            const len = readRunLength();
            for (let k = 0; k < len && i < total; k += 1, i += 1) {
              setPixel(tx + (i % tw), ty + Math.floor(i / tw), r, g, b);
            }
          }
        } else if (sub >= 130) {
          const palSize = sub - 128;
          const pal: Array<[number, number, number]> = [];
          for (let p = 0; p < palSize; p += 1) pal.push(readCpixel());
          let i = 0;
          const total = tw * th;
          while (i < total) {
            const idx = data[zp++] ?? 0;
            const [r, g, b] = pal[Math.min(idx & 0x7f, palSize - 1)];
            const len = idx & 0x80 ? readRunLength() : 1;
            for (let k = 0; k < len && i < total; k += 1, i += 1) {
              setPixel(tx + (i % tw), ty + Math.floor(i / tw), r, g, b);
            }
          }
        } else {
          throw new Error(`Invalid ZRLE tile subencoding: ${sub}`);
        }
      }
    }
    this.listener.onRgba(x, y, w, h, rgba);
  }
}

function checkSize(width: number, height: number): void {
  if (width > MAX_DIMENSION || height > MAX_DIMENSION) throw new Error(`Invalid RFB screen size (${width}x${height})`);
}

function clampQuality(level: number): number {
  if (!Number.isFinite(level)) return 6;
  return Math.max(0, Math.min(9, Math.round(level)));
}
