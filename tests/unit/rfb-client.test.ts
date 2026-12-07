import net from "node:net";
import zlib from "node:zlib";
import { describe, expect, it } from "vitest";
import { RFB_CLIPBOARD_MAX, RFB_ENC_COPY_RECT, RFB_ENC_DESKTOP_SIZE, RFB_ENC_RAW, RFB_ENC_TIGHT, RFB_ENC_ZRLE, RFB_SEC_NONE, RfbClient } from "../../src/core/rfb-client.js";

function rectHeader(x: number, y: number, w: number, h: number, enc: number): Buffer {
  const b = Buffer.allocUnsafe(12);
  b.writeUInt16BE(x, 0);
  b.writeUInt16BE(y, 2);
  b.writeUInt16BE(w, 4);
  b.writeUInt16BE(h, 6);
  b.writeInt32BE(enc, 8);
  return b;
}

function fbuHeader(rects: number): Buffer {
  const b = Buffer.alloc(4);
  b[0] = 0;
  b.writeUInt16BE(rects, 2);
  return b;
}

function compactLen(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x4000) return Buffer.from([(n & 0x7f) | 0x80, (n >> 7) & 0x7f]);
  return Buffer.from([(n & 0x7f) | 0x80, ((n >> 7) & 0x7f) | 0x80, n >> 14]);
}

function deflateSyncChunk(stream: zlib.Deflate, input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const onData = (c: Buffer) => out.push(c);
    const onErr = (e: Error) => {
      stream.off("data", onData);
      stream.off("error", onErr);
      reject(e);
    };
    stream.on("data", onData);
    stream.on("error", onErr);
    stream.write(input);
    stream.flush(zlib.constants.Z_SYNC_FLUSH, () => {
      stream.off("data", onData);
      stream.off("error", onErr);
      resolve(Buffer.concat(out));
    });
  });
}

describe("RFB 3.8 client (rfb-client.ts)", () => {
  it("completes handshake, decodes Tight/ZRLE/CopyRect/Raw/Resize/Clipboard, and sends pointer/keys", async () => {
    const clientMessages: Buffer[] = [];
    const tightDef = zlib.createDeflate();
    const zrleDef = zlib.createDeflate();

    const server = net.createServer((sock) => {
      let stage = 0;
      let buf: Buffer = Buffer.alloc(0);
      sock.write("RFB 003.008\n");

      const sendUpdates = async () => {
        // 1. Tight solid fill (10,20 4x4 rgb 1,2,3)
        const tightFill = Buffer.concat([rectHeader(10, 20, 4, 4, RFB_ENC_TIGHT), Buffer.from([0x80, 1, 2, 3])]);
        // 2. Tight JPEG (0,0 8x8)
        const fakeJpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        const tightJpeg = Buffer.concat([rectHeader(0, 0, 8, 8, RFB_ENC_TIGHT), Buffer.from([0x90]), compactLen(fakeJpeg.length), fakeJpeg]);
        // 3. CopyRect (5,6 10x10 from 1,2)
        const copyData = Buffer.allocUnsafe(4);
        copyData.writeUInt16BE(1, 0);
        copyData.writeUInt16BE(2, 2);
        const copyRect = Buffer.concat([rectHeader(5, 6, 10, 10, RFB_ENC_COPY_RECT), copyData]);
        // 4. Raw (0,0 1x1 RGB 255,107,53)
        const rawRect = Buffer.concat([rectHeader(0, 0, 1, 1, RFB_ENC_RAW), Buffer.from([255, 107, 53, 0])]);
        // 5. Tight 2-color palette (0,0 2x1: pixel0=black, pixel1=ember)
        const tightPal = Buffer.concat([
          rectHeader(2, 0, 2, 1, RFB_ENC_TIGHT),
          Buffer.from([0x40, 0x01, 0x01, 0, 0, 0, 255, 107, 53, 0x40]), // filter=1, n-1=1 (2 colors), bits=01000000
        ]);
        // 6. Tight basic zlib stream 0 (0,0 4x2 = 24 bytes >= 12 -> zlib compressed)
        const basicPixels = Buffer.alloc(4 * 2 * 3);
        for (let i = 0; i < 8; i += 1) {
          basicPixels[i * 3] = 10;
          basicPixels[i * 3 + 1] = 20;
          basicPixels[i * 3 + 2] = 30;
        }
        const basicPacked = await deflateSyncChunk(tightDef, basicPixels);
        const tightBasic = Buffer.concat([rectHeader(0, 1, 4, 2, RFB_ENC_TIGHT), Buffer.from([0x00]), compactLen(basicPacked.length), basicPacked]);
        // 6b. Tight multi-color (>2) palette (3 colors, uncompressed 3 bytes < 12)
        const tightPal3 = Buffer.concat([
          rectHeader(4, 0, 3, 1, RFB_ENC_TIGHT),
          Buffer.from([0x40, 0x01, 0x02, 10, 20, 30, 40, 50, 60, 70, 80, 90, 0, 1, 2]),
        ]);
        // 6c. Tight Gradient filter (2x2 = 12 bytes -> zlib stream 0)
        const gradPacked = await deflateSyncChunk(tightDef, Buffer.from([10, 20, 30, 5, 5, 5, 1, 1, 1, 0, 0, 0]));
        const tightGrad = Buffer.concat([rectHeader(6, 0, 2, 2, RFB_ENC_TIGHT), Buffer.from([0x40, 0x02]), compactLen(gradPacked.length), gradPacked]);
        // 7. ZRLE tiles: raw (sub=0), solid (sub=1), packed-palette (sub=2), plain RLE (sub=128), palette RLE (sub=130)
        const zrleRawPacked = await deflateSyncChunk(zrleDef, Buffer.from([0, 1, 2, 3, 4, 5, 6]));
        const zrleRawLen = Buffer.allocUnsafe(4);
        zrleRawLen.writeUInt32BE(zrleRawPacked.length, 0);
        const zrleRawRect = Buffer.concat([rectHeader(0, 4, 2, 1, RFB_ENC_ZRLE), zrleRawLen, zrleRawPacked]);

        const zrlePacked = await deflateSyncChunk(zrleDef, Buffer.from([1, 252, 163, 17]));
        const zrleLen = Buffer.allocUnsafe(4);
        zrleLen.writeUInt32BE(zrlePacked.length, 0);
        const zrleRect = Buffer.concat([rectHeader(3, 3, 2, 2, RFB_ENC_ZRLE), zrleLen, zrlePacked]);

        const zrlePalPacked = await deflateSyncChunk(zrleDef, Buffer.from([2, 1, 2, 3, 4, 5, 6, 0x80]));
        const zrlePalLen = Buffer.allocUnsafe(4);
        zrlePalLen.writeUInt32BE(zrlePalPacked.length, 0);
        const zrlePalRect = Buffer.concat([rectHeader(5, 3, 2, 1, RFB_ENC_ZRLE), zrlePalLen, zrlePalPacked]);

        const zrleRlePacked = await deflateSyncChunk(zrleDef, Buffer.from([128, 7, 8, 9, 1])); // run length 2
        const zrleRleLen = Buffer.allocUnsafe(4);
        zrleRleLen.writeUInt32BE(zrleRlePacked.length, 0);
        const zrleRleRect = Buffer.concat([rectHeader(7, 3, 2, 1, RFB_ENC_ZRLE), zrleRleLen, zrleRlePacked]);

        const zrlePalRlePacked = await deflateSyncChunk(zrleDef, Buffer.from([130, 11, 22, 33, 44, 55, 66, 0x80, 1])); // idx 0, run length 2
        const zrlePalRleLen = Buffer.allocUnsafe(4);
        zrlePalRleLen.writeUInt32BE(zrlePalRlePacked.length, 0);
        const zrlePalRleRect = Buffer.concat([rectHeader(9, 3, 2, 1, RFB_ENC_ZRLE), zrlePalRleLen, zrlePalRlePacked]);

        // 8. DesktopSize resize -> 800x600
        const resizeRect = rectHeader(0, 0, 800, 600, RFB_ENC_DESKTOP_SIZE);

        sock.write(
          Buffer.concat([
            fbuHeader(14),
            tightFill,
            tightJpeg,
            copyRect,
            rawRect,
            tightPal,
            tightBasic,
            tightPal3,
            tightGrad,
            zrleRawRect,
            zrleRect,
            zrlePalRect,
            zrleRleRect,
            zrlePalRleRect,
            resizeRect,
          ]),
        );

        // SetColourMapEntries (1) + Bell (2) + ServerCutText (3)
        const cmap = Buffer.alloc(6);
        cmap[0] = 1;
        sock.write(Buffer.concat([cmap, Buffer.from([2])]));
        const clip = Buffer.from("hello from wayland", "utf8");
        const clipHdr = Buffer.alloc(8);
        clipHdr[0] = 3;
        clipHdr.writeUInt32BE(clip.length, 4);
        sock.write(Buffer.concat([clipHdr, clip]));
      };

      sock.on("data", (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0 && buf.length >= 12) {
          buf = buf.subarray(12);
          stage = 1;
          sock.write(Buffer.from([1, RFB_SEC_NONE]));
        }
        if (stage === 1 && buf.length >= 1) {
          buf = buf.subarray(1);
          stage = 2;
          sock.write(Buffer.from([0, 0, 0, 0])); // SecurityResult OK
        }
        if (stage === 2 && buf.length >= 1) {
          buf = buf.subarray(1); // ClientInit
          stage = 3;
          const name = Buffer.from("Hyprland");
          const init = Buffer.alloc(24 + name.length);
          init.writeUInt16BE(1920, 0);
          init.writeUInt16BE(1080, 2);
          init.writeUInt32BE(name.length, 20);
          name.copy(init, 24);
          sock.write(init);
          void sendUpdates();
        } else if (stage === 3 && buf.length > 0) {
          clientMessages.push(Buffer.from(buf));
          buf = Buffer.alloc(0);
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;

    const events: Array<Record<string, unknown>> = [];
    let commitResolve: (() => void) | null = null;
    const committed = new Promise<void>((r) => (commitResolve = r));
    let clipResolve: ((text: string) => void) | null = null;
    const gotClip = new Promise<string>((r) => (clipResolve = r));

    const client = new RfbClient(
      { host: "127.0.0.1", port },
      {
        onResize: (w, h) => events.push({ kind: "resize", w, h }),
        onFill: (x, y, w, h, r, g, b) => events.push({ kind: "fill", x, y, w, h, r, g, b }),
        onJpeg: (x, y, w, h, data) => events.push({ kind: "jpeg", x, y, w, h, bytes: [...data] }),
        onCopy: (x, y, w, h, sx, sy) => events.push({ kind: "copy", x, y, w, h, sx, sy }),
        onRgba: (x, y, w, h, rgba) => events.push({ kind: "rgba", x, y, w, h, first4: [...rgba.subarray(0, 4)], len: rgba.length }),
        onCommit: (resized) => {
          events.push({ kind: "commit", resized });
          commitResolve?.();
        },
        onClipboard: (text) => clipResolve?.(text),
      },
      { quality: 6 },
    );

    try {
      await client.connect();
      await committed;
      const clipText = await gotClip;

      expect(client.desktopName).toBe("Hyprland");
      expect(clipText).toBe("hello from wayland");
      expect(events).toEqual([
        { kind: "resize", w: 1920, h: 1080 },
        { kind: "fill", x: 10, y: 20, w: 4, h: 4, r: 1, g: 2, b: 3 },
        { kind: "jpeg", x: 0, y: 0, w: 8, h: 8, bytes: [0xff, 0xd8, 0xff, 0xd9] },
        { kind: "copy", x: 5, y: 6, w: 10, h: 10, sx: 1, sy: 2 },
        { kind: "rgba", x: 0, y: 0, w: 1, h: 1, first4: [255, 107, 53, 255], len: 4 },
        { kind: "rgba", x: 2, y: 0, w: 2, h: 1, first4: [0, 0, 0, 255], len: 8 },
        { kind: "rgba", x: 0, y: 1, w: 4, h: 2, first4: [10, 20, 30, 255], len: 32 },
        { kind: "rgba", x: 4, y: 0, w: 3, h: 1, first4: [10, 20, 30, 255], len: 12 },
        { kind: "rgba", x: 6, y: 0, w: 2, h: 2, first4: [10, 20, 30, 255], len: 16 },
        { kind: "rgba", x: 0, y: 4, w: 2, h: 1, first4: [1, 2, 3, 255], len: 8 },
        { kind: "rgba", x: 3, y: 3, w: 2, h: 2, first4: [252, 163, 17, 255], len: 16 },
        { kind: "rgba", x: 5, y: 3, w: 2, h: 1, first4: [4, 5, 6, 255], len: 8 },
        { kind: "rgba", x: 7, y: 3, w: 2, h: 1, first4: [7, 8, 9, 255], len: 8 },
        { kind: "rgba", x: 9, y: 3, w: 2, h: 1, first4: [11, 22, 33, 255], len: 8 },
        { kind: "resize", w: 800, h: 600 },
        { kind: "commit", resized: true },
      ]);

      // Send pointer & key events and verify they arrive on the wire
      client.sendPointer(42, 84, 1);
      client.sendKey(0xff0d, true);
      client.sendClipboard("from phone");
      await new Promise((r) => setTimeout(r, 30));
      const allOut = Buffer.concat(clientMessages);
      expect(allOut.includes(Buffer.from([5, 1, 0, 42, 0, 84]))).toBe(true);
      expect(allOut.includes(Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x0d]))).toBe(true);
      expect(allOut.includes(Buffer.from("from phone", "utf8"))).toBe(true);
    } finally {
      client.close();
      tightDef.close();
      zrleDef.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

/**
 * A screen server that gets a viewer connected (to a `width`×`height` screen) and then sends what
 * `after` gives it. Resolves with what the viewer made of it and how the connection ended.
 */
async function serve(after: () => Promise<Buffer[]> | Buffer[], size: [number, number] = [64, 64]) {
  const server = net.createServer((sock) => {
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    sock.on("error", () => undefined);
    sock.write("RFB 003.008\n");
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 0 && buf.length >= 12) {
        buf = buf.subarray(12);
        stage = 1;
        sock.write(Buffer.from([1, RFB_SEC_NONE]));
      }
      if (stage === 1 && buf.length >= 1) {
        buf = buf.subarray(1);
        stage = 2;
        sock.write(Buffer.from([0, 0, 0, 0]));
      }
      if (stage === 2 && buf.length >= 1) {
        stage = 3;
        const init = Buffer.alloc(24);
        init.writeUInt16BE(size[0], 0);
        init.writeUInt16BE(size[1], 2);
        sock.write(init);
        void Promise.resolve(after()).then((parts) => {
          for (const part of parts) sock.write(part);
        });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const rects: Array<{ w: number; h: number; rgba: Buffer }> = [];
  const clips: string[] = [];
  let ended: Error | "clean" | null = null;
  const client = new RfbClient(
    { host: "127.0.0.1", port: (server.address() as net.AddressInfo).port },
    {
      onResize: () => undefined,
      onFill: () => undefined,
      onJpeg: () => undefined,
      onCopy: () => undefined,
      onRgba: (_x, _y, w, h, rgba) => rects.push({ w, h, rgba: Buffer.from(rgba) }),
      onCommit: () => undefined,
      onClipboard: (text) => clips.push(text),
      onClose: (error) => {
        ended = error ?? "clean";
      },
    },
  );
  return {
    client,
    rects,
    clips,
    ended: () => ended as Error | "clean" | null,
    stop: async () => {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function clipboardMessage(length: number, text?: string): Buffer {
  const header = Buffer.alloc(8);
  header[0] = 3;
  header.writeUInt32BE(length, 4);
  return text === undefined ? header : Buffer.concat([header, Buffer.from(text, "utf8")]);
}

async function until(done: () => boolean, within = 3000): Promise<void> {
  const deadline = Date.now() + within;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("RFB client and a screen server that misbehaves", () => {
  it("reads past a clipboard longer than it will hold, and carries on", async () => {
    const big = RFB_CLIPBOARD_MAX + 300_000;
    const session = await serve(() => [clipboardMessage(big), Buffer.alloc(big, 0x61), clipboardMessage(5, "after")]);
    try {
      await session.client.connect();
      await until(() => session.clips.length > 0);
      // Not held in memory, not handed on: only what came after it.
      expect(session.clips).toEqual(["after"]);
      expect(session.ended()).toBeNull();
    } finally {
      await session.stop();
    }
  });

  it("refuses a rectangle whose data inflates past what the rectangle can hold", async () => {
    const deflate = zlib.createDeflate();
    const session = await serve(async () => {
      // 4×4 pixels need 48 bytes; this stream holds a megabyte of them.
      const packed = await deflateSyncChunk(deflate, Buffer.alloc(1024 * 1024, 7));
      return [fbuHeader(1), rectHeader(0, 0, 4, 4, RFB_ENC_TIGHT), Buffer.from([0x00]), compactLen(packed.length), packed];
    });
    try {
      await session.client.connect();
      await until(() => session.ended() !== null);
      expect(String(session.ended())).toMatch(/inflated past its rectangle/);
      expect(session.rects).toEqual([]);
    } finally {
      deflate.close();
      await session.stop();
    }
  });

  it("refuses a rectangle that reaches outside the screen, and a screen of an impossible size", async () => {
    const outside = await serve(() => [fbuHeader(1), rectHeader(60, 0, 20_000, 20_000, RFB_ENC_RAW)]);
    try {
      await outside.client.connect();
      await until(() => outside.ended() !== null);
      expect(String(outside.ended())).toMatch(/outside the screen/);
    } finally {
      await outside.stop();
    }
    const huge = await serve(() => [], [40_000, 40_000]);
    try {
      await expect(huge.client.connect()).rejects.toThrow(/Invalid RFB screen size \(40000x40000\)/);
    } finally {
      await huge.stop();
    }
  });

  it("paints black where a Tight rectangle comes up short, never what the memory held", async () => {
    const deflate = zlib.createDeflate();
    // Fill the allocation pool with a marker, so anything left unwritten would show it.
    for (let i = 0; i < 64; i += 1) Buffer.allocUnsafe(64).fill(0xee);
    const session = await serve(async () => {
      // 4×4 pixels announced, 4 pixels (12 bytes) sent.
      const packed = await deflateSyncChunk(deflate, Buffer.alloc(12, 9));
      return [fbuHeader(1), rectHeader(0, 0, 4, 4, RFB_ENC_TIGHT), Buffer.from([0x00]), compactLen(packed.length), packed];
    });
    try {
      await session.client.connect();
      await until(() => session.rects.length > 0);
      const { rgba } = session.rects[0];
      expect([...rgba.subarray(0, 16)]).toEqual([9, 9, 9, 255, 9, 9, 9, 255, 9, 9, 9, 255, 9, 9, 9, 255]);
      const rest = [...rgba.subarray(16)];
      expect(rest).toEqual(Array.from({ length: 12 }, () => [0, 0, 0, 255]).flat());
    } finally {
      deflate.close();
      await session.stop();
    }
  });
});
