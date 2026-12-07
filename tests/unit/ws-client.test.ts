import http from "node:http";
import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { connectWebSocket, DEFAULT_WS_MAX_MESSAGE_BYTES, WsClientConnection, WsUpgradeError } from "../../src/core/ws-client.js";
import {
  acceptWebSocket,
  encodeClientWsFrame,
  encodeWsFrame,
  rejectUpgrade,
  WS_OP_BINARY,
  WS_OP_CLOSE,
  WS_OP_CONT,
  WS_OP_PING,
  WS_OP_PONG,
  WS_OP_TEXT,
  type WsConnection,
} from "../../src/core/ws-frame.js";

function memorySocket() {
  const written: Buffer[] = [];
  const sock = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      written.push(Buffer.from(chunk));
      cb();
    },
  });
  return { sock, written };
}

function unmaskedPiece(opcode: number, payload: Buffer, fin: boolean): Buffer {
  const frame = encodeWsFrame(opcode, payload);
  if (!fin) frame[0] &= 0x7f;
  return frame;
}

describe("RFC 6455 WebSocket client (src/core/ws-client.ts)", () => {
  it("completes HTTP upgrade handshake and exchanges masked client & large unmasked server frames", async () => {
    expect(DEFAULT_WS_MAX_MESSAGE_BYTES).toBe(16 * 1024 * 1024);

    let seenHeaders: http.IncomingHttpHeaders = {};
    const serverTexts: string[] = [];
    const serverBins: Buffer[] = [];
    const serverConns: WsConnection[] = [];

    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => {
      seenHeaders = req.headers;
      const ws = acceptWebSocket(
        req,
        socket,
        head,
        {
          onText: (t) => serverTexts.push(t),
          onBinary: (b) => serverBins.push(b),
        },
        { keepalive: false },
      );
      if (!ws) return;
      serverConns.push(ws);
      // Send initial frame right after 101 so it may arrive inside `head` or immediately after.
      ws.sendJson({ type: "info", ready: true });
      // Send medium (16-bit length) and 2 MiB (64-bit length, full-HD RGBA scale) binary frames.
      ws.sendBinary(Buffer.alloc(1024, 0x33));
      ws.sendBinary(Buffer.alloc(2 * 1024 * 1024, 0x7a));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const clientTexts: string[] = [];
      const clientBins: Buffer[] = [];
      let closedInfo: [number, string] | null = null;

      // Connect first, then attach setHandlers to verify zero head-frame loss!
      const client = await connectWebSocket(`ws://127.0.0.1:${port}/api/screen/ws?ticket=t1`, {
        headers: {
          "User-Agent": "VibeForgeDesktop/3.25.0 (laptop)",
          Authorization: "Bearer vfd_test",
        },
        keepalive: false,
      });

      const gotAll = new Promise<void>((resolve) => {
        client.setHandlers({
          onText: (t) => {
            clientTexts.push(t);
          },
          onBinary: (b) => {
            clientBins.push(b);
            if (clientBins.length === 2) resolve();
          },
          onClose: (code, reason) => {
            closedInfo = [code, reason];
          },
        });
      });

      await gotAll;
      expect(client.isOpen).toBe(true);
      expect(client.bufferedBytes).toBeGreaterThanOrEqual(0);
      expect(seenHeaders["user-agent"]).toBe("VibeForgeDesktop/3.25.0 (laptop)");
      expect(seenHeaders.authorization).toBe("Bearer vfd_test");
      expect(clientTexts).toEqual(['{"type":"info","ready":true}']);
      expect(clientBins).toHaveLength(2);
      expect(clientBins[0].length).toBe(1024);
      expect(clientBins[1].length).toBe(2 * 1024 * 1024);
      expect(clientBins[1][0]).toBe(0x7a);

      // Client -> Server masked frames (WsConnection rejects unmasked frames with 1002!)
      expect(client.sendText("hello")).toBe(true);
      expect(client.sendJson({ type: "refresh" })).toBe(true);
      const backing = new Uint8Array([9, 1, 2, 3, 4, 9]);
      expect(client.sendBinary(backing.subarray(1, 5))).toBe(true);
      expect(client.ping(Buffer.from("hb"))).toBe(true);

      await new Promise((r) => setTimeout(r, 25));
      expect(serverTexts).toEqual(["hello", '{"type":"refresh"}']);
      expect(serverBins).toEqual([Buffer.from([1, 2, 3, 4])]);

      client.close(1000, "done");
      await new Promise((r) => setTimeout(r, 20));
      expect(closedInfo).toEqual([1000, "done"]);
      expect(client.isOpen).toBe(false);
      expect(client.sendText("after-close")).toBe(false);
      for (const c of serverConns) c.close();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("handles fragmentation, PING -> masked PONG, keepalive timeout, and UTF-8 close truncation", async () => {
    const { sock, written } = memorySocket();
    const texts: string[] = [];
    const bins: Buffer[] = [];
    let closed: [number, string] = [0, ""];

    const head = encodeWsFrame(WS_OP_TEXT, Buffer.from("head-msg", "utf8"));
    const conn = new WsClientConnection(
      sock,
      head,
      {
        onText: (t) => texts.push(t),
        onBinary: (b) => bins.push(b),
        onClose: (c, r) => {
          closed = [c, r];
        },
      },
      { keepalive: false },
    );

    // Fragmented text with an injected PING in the middle (RFC 6455 §5.4)
    sock.push(unmaskedPiece(WS_OP_TEXT, Buffer.from("part-", "utf8"), false));
    sock.push(encodeWsFrame(WS_OP_PING, Buffer.from("ping-payload")));
    sock.push(unmaskedPiece(WS_OP_CONT, Buffer.alloc(0), false));
    sock.push(unmaskedPiece(WS_OP_CONT, Buffer.from("two", "utf8"), true));

    // Fragmented binary + PONG
    sock.push(unmaskedPiece(WS_OP_BINARY, Buffer.from([0xaa, 0xbb]), false));
    sock.push(unmaskedPiece(WS_OP_CONT, Buffer.from([0xcc]), true));
    sock.push(encodeWsFrame(WS_OP_PONG, Buffer.alloc(0)));

    await new Promise((r) => setTimeout(r, 15));
    expect(texts).toEqual(["head-msg", "part-two"]);
    expect(bins).toEqual([Buffer.from([0xaa, 0xbb, 0xcc])]);

    // Verify client replied with a MASKED PONG frame echoing "ping-payload"
    expect(written.length).toBe(1);
    const pongFrame = written[0];
    expect(pongFrame[0]).toBe(0x80 | WS_OP_PONG);
    expect((pongFrame[1] & 0x80) !== 0).toBe(true);
    const pongLen = pongFrame[1] & 0x7f;
    expect(pongLen).toBe(12);
    const mask = pongFrame.subarray(2, 6);
    const unmaskedPong = Buffer.alloc(pongLen);
    for (let i = 0; i < pongLen; i += 1) unmaskedPong[i] = pongFrame[6 + i] ^ mask[i & 3];
    expect(unmaskedPong.toString("utf8")).toBe("ping-payload");

    // Truncate long multi-byte UTF-8 close reason cleanly at codepoint boundary (<= 123 bytes)
    const longReason = "リモート画面セッションが終了しました".repeat(5);
    conn.close(1000, longReason);
    const closeFrame = written[1];
    expect(closeFrame[0]).toBe(0x80 | WS_OP_CLOSE);
    const closeLen = closeFrame[1] & 0x7f;
    expect(closeLen).toBeLessThanOrEqual(125);
    const cMask = closeFrame.subarray(2, 6);
    const cPayload = Buffer.alloc(closeLen);
    for (let i = 0; i < closeLen; i += 1) cPayload[i] = closeFrame[6 + i] ^ cMask[i & 3];
    expect(cPayload.readUInt16BE(0)).toBe(1000);
    const decodedReason = cPayload.subarray(2).toString("utf8");
    expect(decodedReason).not.toContain("\ufffd");
    expect(longReason.startsWith(decodedReason)).toBe(true);
    expect(closed[0]).toBe(1000);

    // Keepalive ping + pong timeout (1001)
    const { sock: kaSock, written: kaWritten } = memorySocket();
    let kaCode = 0;
    new WsClientConnection(
      kaSock,
      Buffer.alloc(0),
      { onClose: (c) => (kaCode = c) },
      { keepalive: true, pingIntervalMs: 15, pongTimeoutMs: 30 },
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(kaWritten.length).toBeGreaterThanOrEqual(1);
    expect(kaWritten[0][0]).toBe(0x80 | WS_OP_PING);
    expect(kaCode).toBe(1001);
  });

  it("enforces RFC 6455 protocol errors (1002) and message size / fragment caps (1009)", async () => {
    const runFrameTest = async (
      feed: (sock: Duplex) => void,
      opts: { maxMessageBytes?: number; maxFragments?: number } = {},
    ) => {
      const { sock } = memorySocket();
      let code = 0;
      const errors: Error[] = [];
      new WsClientConnection(
        sock,
        Buffer.alloc(0),
        {
          onClose: (c) => (code = c),
          onError: (e) => errors.push(e),
        },
        { keepalive: false, ...opts },
      );
      feed(sock);
      await new Promise((r) => setTimeout(r, 10));
      return { code, errSeen: errors[0] ?? null };
    };

    // Masked server frame -> 1002
    expect((await runFrameTest((s) => s.push(encodeClientWsFrame(WS_OP_TEXT, Buffer.from("masked"))))).code).toBe(1002);

    // Non-zero RSV bits -> 1002
    expect(
      (
        await runFrameTest((s) => {
          const f = encodeWsFrame(WS_OP_TEXT, Buffer.from("rsv"));
          f[0] |= 0x40;
          s.push(f);
        })
      ).code,
    ).toBe(1002);

    // 1-byte close frame -> 1002
    expect((await runFrameTest((s) => s.push(encodeWsFrame(WS_OP_CLOSE, Buffer.from([0x03]))))).code).toBe(1002);

    // Server close with 2-byte code + reason -> echoed & closed cleanly
    expect(
      (
        await runFrameTest((s) => {
          const p = Buffer.alloc(6);
          p.writeUInt16BE(4023, 0);
          p.write("lock", 2, "utf8");
          s.push(encodeWsFrame(WS_OP_CLOSE, p));
        })
      ).code,
    ).toBe(4023);

    // Fragmented control frame & oversized control frame -> 1002
    expect((await runFrameTest((s) => s.push(unmaskedPiece(WS_OP_PING, Buffer.alloc(0), false)))).code).toBe(1002);
    expect((await runFrameTest((s) => s.push(encodeWsFrame(WS_OP_PING, Buffer.alloc(126))))).code).toBe(1002);

    // Unexpected continuation & nested non-continuation & unknown opcode -> 1002
    expect((await runFrameTest((s) => s.push(encodeWsFrame(WS_OP_CONT, Buffer.from("orphan"))))).code).toBe(1002);
    expect(
      (
        await runFrameTest((s) => {
          s.push(unmaskedPiece(WS_OP_TEXT, Buffer.from("a"), false));
          s.push(unmaskedPiece(WS_OP_TEXT, Buffer.from("b"), true));
        })
      ).code,
    ).toBe(1002);
    expect((await runFrameTest((s) => s.push(encodeWsFrame(0x0b, Buffer.alloc(0))))).code).toBe(1002);

    // Message exceeding maxMessageBytes (single, 64-bit hi > 0, and fragmented) -> 1009
    expect(
      (await runFrameTest((s) => s.push(encodeWsFrame(WS_OP_BINARY, Buffer.alloc(200))), { maxMessageBytes: 100 })).code,
    ).toBe(1009);
    expect(
      (
        await runFrameTest((s) => {
          const huge = Buffer.alloc(10);
          huge[0] = 0x82;
          huge[1] = 127;
          huge.writeUInt32BE(1, 2);
          s.push(huge);
        })
      ).code,
    ).toBe(1009);
    expect(
      (
        await runFrameTest(
          (s) => {
            s.push(unmaskedPiece(WS_OP_BINARY, Buffer.alloc(60), false));
            s.push(unmaskedPiece(WS_OP_CONT, Buffer.alloc(60), true));
          },
          { maxMessageBytes: 100 },
        )
      ).code,
    ).toBe(1009);
    expect(
      (
        await runFrameTest(
          (s) => {
            s.push(unmaskedPiece(WS_OP_BINARY, Buffer.from([1]), false));
            for (let i = 0; i < 6; i += 1) s.push(unmaskedPiece(WS_OP_CONT, Buffer.alloc(0), false));
          },
          { maxFragments: 4 },
        )
      ).code,
    ).toBe(1009);

    // Socket error -> 1006 + onError
    const sockErr = await runFrameTest((s) => s.destroy(new Error("boom")));
    expect(sockErr.code).toBe(1006);
    expect(sockErr.errSeen?.message).toBe("boom");
  });

  it("rejects invalid URLs, HTTP upgrade rejections (401/423), bad Sec-WebSocket-Accept, and handshake timeouts", async () => {
    await expect(connectWebSocket("not a url")).rejects.toThrow(/Invalid WebSocket URL/);
    await expect(connectWebSocket("ftp://127.0.0.1:21/ws")).rejects.toThrow(/Unsupported WebSocket protocol/);

    const upgraded = new Set<Duplex>();
    const server = http.createServer();
    server.on("upgrade", (req, socket) => {
      upgraded.add(socket);
      socket.on("error", () => undefined);
      if (req.url === "/plain-502") {
        socket.end(
          "HTTP/1.1 502 Bad Gateway\r\nContent-Type: text/plain\r\nContent-Length: 11\r\nConnection: close\r\n\r\nBad Gateway",
          () => socket.destroy(),
        );
        return;
      }
      if (req.url === "/locked") {
        rejectUpgrade(socket, 423, "VibeForge is locked.");
        return;
      }
      if (req.url === "/bad-accept") {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: wrong-key\r\n\r\n",
        );
        return;
      }
      if (req.url === "/hang-upgrade") {
        return;
      }
      rejectUpgrade(socket, 401, "Screen ticket expired or invalid.");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      let lockedErr: unknown;
      try {
        await connectWebSocket(`ws://127.0.0.1:${port}/locked`);
      } catch (e) {
        lockedErr = e;
      }
      expect(lockedErr).toBeInstanceOf(WsUpgradeError);
      expect((lockedErr as WsUpgradeError).status).toBe(423);
      expect((lockedErr as WsUpgradeError).message).toBe("VibeForge is locked.");

      await expect(connectWebSocket(`ws://127.0.0.1:${port}/plain-502`)).rejects.toThrow(/502/);
      await expect(connectWebSocket(`ws://127.0.0.1:${port}/bad-accept`)).rejects.toThrow(/Invalid WebSocket upgrade handshake/);
      await expect(connectWebSocket(`ws://127.0.0.1:${port}/hang-upgrade`, { timeoutMs: 40 })).rejects.toThrow(/timed out/);
    } finally {
      for (const s of upgraded) s.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
