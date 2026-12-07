import type http from "node:http";
import { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { acceptWebSocket, encodeClientWsFrame, encodeWsFrame, WS_OP_BINARY, WS_OP_CLOSE, WS_OP_CONT, WS_OP_PING, WS_OP_PONG, WS_OP_TEXT, WsConnection, wsAcceptKey } from "../../src/core/ws-frame.js";

/** In-memory Duplex pair for deterministic WebSocket framing tests. */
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

describe("RFC 6455 WebSocket framing (ws-frame.ts)", () => {
  it("computes the exact RFC 6455 Sec-WebSocket-Accept test vector", () => {
    expect(wsAcceptKey("dGhlIHNhbXBsZSBub25jZQ==")).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
  });

  it("parses masked client text, binary, fragmented, and ping frames", async () => {
    const { sock, written } = memorySocket();
    const texts: string[] = [];
    const bins: Buffer[] = [];
    const ws = new WsConnection(
      sock,
      Buffer.alloc(0),
      {
        onText: (t) => texts.push(t),
        onBinary: (b) => bins.push(b),
      },
      { keepalive: false },
    );

    // 1. Short text frame
    sock.push(encodeClientWsFrame(WS_OP_TEXT, Buffer.from('{"type":"quality","level":9}', "utf8")));
    // 2. Medium (>126 bytes) binary frame
    const medium = Buffer.alloc(300, 0xab);
    sock.push(encodeClientWsFrame(WS_OP_BINARY, medium));
    // 3. Fragmented text frame (FIN=0, then CONT FIN=1)
    const f1 = encodeClientWsFrame(WS_OP_TEXT, Buffer.from("hello ", "utf8"));
    f1[0] &= 0x7f; // clear FIN
    const f2 = encodeClientWsFrame(WS_OP_CONT, Buffer.from("world", "utf8"));
    sock.push(Buffer.concat([f1, f2]));
    // 4. Ping -> expects server Pong echo
    sock.push(encodeClientWsFrame(WS_OP_PING, Buffer.from("hi")));

    await new Promise((r) => setTimeout(r, 10));
    expect(texts).toEqual(['{"type":"quality","level":9}', "hello world"]);
    expect(bins).toHaveLength(1);
    expect(bins[0].equals(medium)).toBe(true);
    // Pong reply written
    const pong = Buffer.concat(written);
    expect(pong.equals(encodeWsFrame(WS_OP_PONG, Buffer.from("hi")))).toBe(true);
    ws.close();
  });

  it("rejects unmasked client frames with protocol error 1002", async () => {
    const { sock } = memorySocket();
    let closedCode = 0;
    new WsConnection(
      sock,
      Buffer.alloc(0),
      { onClose: (code) => (closedCode = code) },
      { keepalive: false },
    );
    // Unmasked server-style frame sent from client side
    sock.push(encodeWsFrame(WS_OP_TEXT, Buffer.from("nope")));
    await new Promise((r) => setTimeout(r, 10));
    expect(closedCode).toBe(1002);
  });

  it("encodes 64-bit extended server frame lengths (>= 65536 bytes)", () => {
    const big = Buffer.alloc(70_000, 0x55);
    const frame = encodeWsFrame(WS_OP_BINARY, big);
    expect(frame[0]).toBe(0x82);
    expect(frame[1]).toBe(127);
    expect(frame.readUInt32BE(2)).toBe(0);
    expect(frame.readUInt32BE(6)).toBe(70_000);
    expect(frame.length).toBe(10 + 70_000);
  });

  it("handles initial head bytes, pong, client close, 64-bit frames, oversized payloads, and bad upgrade requests", async () => {
    const { sock, written } = memorySocket();
    const got: string[] = [];
    let closed: [number, string] = [0, ""];
    const head = encodeClientWsFrame(WS_OP_TEXT, Buffer.from("from-head", "utf8"));
    const ws = new WsConnection(
      sock,
      head,
      {
        onText: (t) => got.push(t),
        onClose: (code, reason) => (closed = [code, reason]),
      },
      { keepalive: false },
    );
    ws.sendJson({ ok: true });
    ws.sendBinary(Buffer.from([1, 2, 3]));
    expect(ws.bufferedBytes).toBeGreaterThanOrEqual(0);

    // 64-bit masked client frame (>= 65536 bytes)
    const big = Buffer.alloc(66_000, 0x22);
    const bigFrame = encodeClientWsFrame(WS_OP_BINARY, big);
    expect(bigFrame[1]).toBe(0x80 | 127);
    sock.push(bigFrame);
    // Pong + Close frame with code 1000 & reason
    sock.push(encodeClientWsFrame(WS_OP_PONG, Buffer.alloc(0)));
    const closePayload = Buffer.alloc(4);
    closePayload.writeUInt16BE(1000, 0);
    closePayload.write("ok", 2, "utf8");
    sock.push(encodeClientWsFrame(WS_OP_CLOSE, closePayload));

    await new Promise((r) => setTimeout(r, 15));
    expect(got).toEqual(["from-head"]);
    expect(closed).toEqual([1000, "ok"]);
    expect(written.length).toBeGreaterThan(0);

    // Oversized 64-bit frame -> closes with 1009
    const { sock: sock2 } = memorySocket();
    let code2 = 0;
    new WsConnection(sock2, Buffer.alloc(0), { onClose: (c) => (code2 = c) }, { keepalive: false });
    const huge = Buffer.alloc(14);
    huge[0] = 0x82;
    huge[1] = 0x80 | 127;
    huge.writeUInt32BE(1, 2); // hi > 0 -> > MAX_CLIENT_MESSAGE
    sock2.push(huge);
    await new Promise((r) => setTimeout(r, 10));
    expect(code2).toBe(1009);

    // Unknown opcode -> closes with 1002
    const { sock: sock3 } = memorySocket();
    let code3 = 0;
    new WsConnection(sock3, Buffer.alloc(0), { onClose: (c) => (code3 = c) }, { keepalive: false });
    sock3.push(encodeClientWsFrame(0x0b, Buffer.alloc(0)));
    await new Promise((r) => setTimeout(r, 10));
    expect(code3).toBe(1002);

    // Invalid HTTP upgrade -> returns null and writes 400
    const { sock: sock4, written: w4 } = memorySocket();
    const res = acceptWebSocket({ headers: {} } as http.IncomingMessage, sock4, Buffer.alloc(0));
    expect(res).toBeNull();
    expect(Buffer.concat(w4).toString("utf8")).toContain("400 Bad Request");
  });
  it("closes a message that comes in too many pieces, however empty, and frames that break the framing rules", async () => {
    const closeOf = async (feed: (sock: Duplex) => void) => {
      const { sock } = memorySocket();
      let code = 0;
      const got: Buffer[] = [];
      new WsConnection(sock, Buffer.alloc(0), { onClose: (c) => (code = c), onBinary: (b) => got.push(b) }, { keepalive: false });
      feed(sock);
      await new Promise((r) => setTimeout(r, 10));
      return { code, got };
    };
    const piece = (opcode: number, payload: Buffer, fin: boolean) => {
      const frame = encodeClientWsFrame(opcode, payload);
      if (!fin) frame[0] &= 0x7f;
      return frame;
    };

    // 300,000 empty continuation frames used to be taken without end: no bytes, so the size cap never tripped.
    const flood = await closeOf((sock) => {
      sock.push(piece(WS_OP_BINARY, Buffer.from([1]), false));
      for (let i = 0; i < 400; i += 1) sock.push(piece(WS_OP_CONT, Buffer.alloc(0), false));
    });
    expect(flood.code).toBe(1009);
    expect(flood.got).toEqual([]);

    // A message in a handful of pieces is still put together.
    const fine = await closeOf((sock) => {
      sock.push(piece(WS_OP_BINARY, Buffer.from([1, 2]), false));
      sock.push(piece(WS_OP_CONT, Buffer.alloc(0), false));
      sock.push(piece(WS_OP_CONT, Buffer.from([3]), true));
    });
    expect(fine.code).toBe(0);
    expect(fine.got).toEqual([Buffer.from([1, 2, 3])]);

    // A new message inside one still arriving, a split control frame, an overlong control frame: protocol errors.
    const nested = await closeOf((sock) => {
      sock.push(piece(WS_OP_TEXT, Buffer.from("a"), false));
      sock.push(piece(WS_OP_TEXT, Buffer.from("b"), true));
    });
    expect(nested.code).toBe(1002);
    expect((await closeOf((sock) => sock.push(piece(WS_OP_PING, Buffer.alloc(0), false)))).code).toBe(1002);
    expect((await closeOf((sock) => sock.push(piece(WS_OP_PING, Buffer.alloc(126), true)))).code).toBe(1002);
  });

  it("cuts a long close reason to what a close frame holds, between characters", () => {
    const { sock, written } = memorySocket();
    const ws = new WsConnection(sock, Buffer.alloc(0), {}, { keepalive: false });
    // A sentence in the phone's language: three bytes a character, far past the 123 a close frame has room for.
    ws.close(1011, "このコンピューターをロックできませんでした".repeat(4));
    const frame = Buffer.concat(written);
    expect(frame[0]).toBe(0x80 | WS_OP_CLOSE);
    const length = frame[1];
    expect(length).toBeLessThanOrEqual(125);
    expect(frame.readUInt16BE(2)).toBe(1011);
    const reason = frame.subarray(4, 2 + length).toString("utf8");
    expect(reason).not.toContain("\ufffd");
    expect("このコンピューターをロックできませんでした".repeat(4).startsWith(reason)).toBe(true);
    expect(reason.length).toBe(41);
  });
});
