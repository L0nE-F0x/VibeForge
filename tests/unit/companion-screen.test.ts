import http from "node:http";
import net from "node:net";
import { describe, expect, it, vi } from "vitest";
import { orchestratorFor, recheckCompanionScreens, stopCompanion, syncCompanion, type CompanionWire } from "../../electron/companion.js";
import type { PhoneScreen } from "../../electron/phone-screen.js";
import { newCompanionToken } from "../../src/core/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import {
  encodeCopy,
  encodeJpeg,
  encodeRgba,
  OP_COMMIT,
  OP_COPY,
  OP_FILL,
  OP_JPEG,
  OP_KEY,
  OP_POINTER,
  OP_RESIZE,
  OP_RGBA,
  WS_CLOSE_LOCKED,
  WS_CLOSE_SCREEN_OFF,
  WS_CLOSE_UNPAIRED,
  type ScreenActions,
  type ScreenStatus,
} from "../../src/core/companion-screen.js";
import { RfbClient, RFB_ENC_TIGHT, RFB_SEC_NONE } from "../../src/core/rfb-client.js";
import { encodeClientWsFrame, WS_OP_BINARY, WS_OP_TEXT } from "../../src/core/ws-frame.js";
import { setup } from "./fixtures/service-harness.js";

function stubActions(screen: ScreenActions): CompanionActions {
  return {
    desk: () => ({ workspaces: [], engines: [], agents: [], nudges: [] }),
    session: async () => {
      throw new Error("unused");
    },
    send: async () => ({ working: false, ptyId: "p1", runId: "r1" }),
    stop: async () => undefined,
    key: async () => undefined,
    launch: async () => ({ ptyId: "p1", runId: "r1" }),
    plans: async () => null,
    hear: async () => ({ text: "", empty: null }),
    orchestrator: {
      view: () => ({
        engineId: "claude",
        engineReady: true,
        mode: "plan",
        thinking: false,
        earlier: 0,
        turns: [],
        planners: [],
        engines: [],
        workspaces: [],
        running: [],
        hear: false,
        screen: true,
      }),
      ask: () => undefined,
      stopThinking: () => undefined,
      clear: () => undefined,
      run: async () => undefined,
      cancel: () => undefined,
      editStep: () => undefined,
      removeStep: () => undefined,
      settings: () => undefined,
    },
    screen,
  };
}

function httpReq(port: number, route: string, opts: { method?: string; token?: string; body?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; json: Record<string, unknown> }>((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: route,
        method: opts.method ?? "GET",
        headers: {
          ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.body ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(opts.body) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
        });
      },
    );
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/** Tiny raw WebSocket client over net.Socket for testing our server upgrade & binary bridge. */
function openRawWs(port: number, pathWithQuery: string, extraHeaders: Record<string, string> = {}) {
  return new Promise<{
    status: number;
    socket: net.Socket;
    frames: Array<{ opcode: number; payload: Buffer }>;
    send: (opcode: number, payload: Buffer) => void;
    waitFrames: (count: number) => Promise<void>;
  }>((resolve, reject) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    socket.setNoDelay(true);
    const frames: Array<{ opcode: number; payload: Buffer }> = [];
    let rawBuf: Buffer = Buffer.alloc(0);
    let upgraded = false;
    let waiters: Array<{ count: number; done: () => void }> = [];

    const checkWaiters = () => {
      waiters = waiters.filter((w) => {
        if (frames.length >= w.count) {
          w.done();
          return false;
        }
        return true;
      });
    };

    const parseWs = () => {
      while (rawBuf.length >= 2) {
        const opcode = rawBuf[0] & 0x0f;
        let len = rawBuf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (rawBuf.length < 4) return;
          len = rawBuf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (rawBuf.length < 10) return;
          len = rawBuf.readUInt32BE(6);
          off = 10;
        }
        if (rawBuf.length < off + len) return;
        const payload = Buffer.from(rawBuf.subarray(off, off + len));
        rawBuf = rawBuf.subarray(off + len);
        frames.push({ opcode, payload });
        checkWaiters();
      }
    };

    socket.on("connect", () => {
      const extra = Object.entries(extraHeaders)
        .map(([k, v]) => `${k}: ${v}\r\n`)
        .join("");
      socket.write(
        `GET ${pathWithQuery} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`,
      );
    });
    socket.on("error", reject);
    socket.on("data", (chunk: Buffer) => {
      rawBuf = Buffer.concat([rawBuf, chunk]);
      if (!upgraded) {
        const end = rawBuf.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = rawBuf.subarray(0, end).toString("utf8");
        const status = Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0);
        rawBuf = rawBuf.subarray(end + 4);
        upgraded = true;
        if (status === 101) parseWs();
        resolve({
          status,
          socket,
          frames,
          send: (opcode, payload) => socket.write(encodeClientWsFrame(opcode, payload)),
          waitFrames: (count) =>
            frames.length >= count
              ? Promise.resolve()
              : new Promise((done) => {
                  waiters.push({ count, done });
                }),
        });
        return;
      }
      parseWs();
    });
  });
}

type RawWs = Awaited<ReturnType<typeof openRawWs>>;

/** The first JSON (text) frame from the server that `want` accepts, among those here (from frame `from` on) or still to come. */
async function nextJson(ws: RawWs, want: (msg: Record<string, unknown>) => boolean, from = 0, within = 2000): Promise<Record<string, unknown>> {
  const deadline = Date.now() + within;
  let seen = from;
  for (;;) {
    for (; seen < ws.frames.length; seen += 1) {
      const frame = ws.frames[seen];
      if (frame.opcode !== WS_OP_TEXT) continue;
      const msg = JSON.parse(frame.payload.toString("utf8")) as Record<string, unknown>;
      if (want(msg)) return msg;
    }
    if (Date.now() > deadline) throw new Error("the expected message never came");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** The close frame's code, once the server has sent one. */
async function closeCode(ws: RawWs, within = 2000): Promise<number> {
  const deadline = Date.now() + within;
  for (;;) {
    const close = ws.frames.find((frame) => frame.opcode === 0x8);
    if (close) return close.payload.readUInt16BE(0);
    if (Date.now() > deadline) throw new Error("the session was never closed");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** A stand-in wayvnc: speaks enough RFB to get a viewer connected, keeps what viewers send, and can say things to them. */
async function startMockVnc() {
  const received: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on("close", () => sockets.delete(sock));
    sock.on("error", () => undefined);
    let stage = 0;
    let buf: Buffer = Buffer.alloc(0);
    sock.write("RFB 003.008\n");
    sock.on("data", (c: Buffer) => {
      buf = Buffer.concat([buf, c]);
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
        buf = buf.subarray(1);
        stage = 3;
        const init = Buffer.alloc(24);
        init.writeUInt16BE(640, 0);
        init.writeUInt16BE(480, 2);
        sock.write(init);
      } else if (stage === 3 && buf.length > 0) {
        received.push(Buffer.from(buf));
        buf = Buffer.alloc(0);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    received,
    /** Everything viewers have sent since they connected (after the handshake and its first requests). */
    sent: () => Buffer.concat(received),
    /** ServerCutText: what was just copied on the computer. */
    copy: (text: string) => {
      const bytes = Buffer.from(text, "utf8");
      const msg = Buffer.alloc(8 + bytes.length);
      msg[0] = 3;
      msg.writeUInt32BE(bytes.length, 4);
      bytes.copy(msg, 8);
      for (const sock of sockets) sock.write(msg);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const sock of sockets) sock.destroy();
        server.close(() => resolve());
      }),
  };
}

const OPEN_STATUS: ScreenStatus = {
  available: true,
  monitors: [
    { name: "DP-1", width: 640, height: 480, focused: true },
    { name: "HDMI-1", width: 640, height: 480, focused: false },
  ],
  activeMonitor: "DP-1",
  workspaces: [],
  activeWorkspace: null,
  canSwitchWorkspace: true,
  canFocusApp: true,
  canPower: true,
};

function pointer(x: number, y: number): Buffer {
  const msg = Buffer.alloc(6);
  msg[0] = OP_POINTER;
  msg[1] = 1;
  msg.writeUInt16BE(x, 2);
  msg.writeUInt16BE(y, 4);
  return msg;
}

/** The RFB PointerEvent the bridge writes for `pointer(x, y)`. */
function rfbPointer(x: number, y: number): Buffer {
  const msg = Buffer.alloc(6);
  msg[0] = 5;
  msg[1] = 1;
  msg.writeUInt16BE(x, 2);
  msg.writeUInt16BE(y, 4);
  return msg;
}

async function ticketFor(port: number, key: string, body = "{}"): Promise<string> {
  const res = await httpReq(port, "/api/screen/ticket", { method: "POST", token: key, body });
  return String(res.json.ticket ?? "");
}


describe("Phone Remote Screen bridge (companion-screen.ts + companion-http.ts)", () => {
  it("streams RFB frames over authenticated WS, routes controls, and enforces Read-Only and single-use tickets", async () => {
    const receivedRfb: Buffer[] = [];
    const mockVnc = net.createServer((sock) => {
      let stage = 0;
      let buf: Buffer = Buffer.alloc(0);
      sock.write("RFB 003.008\n");
      sock.on("data", (c: Buffer) => {
        buf = Buffer.concat([buf, c]);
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
          buf = buf.subarray(1);
          stage = 3;
          const init = Buffer.alloc(24);
          init.writeUInt16BE(1280, 0);
          init.writeUInt16BE(720, 2);
          sock.write(init);
          // Send one Tight solid fill rectangle
          const hdr = Buffer.alloc(16);
          hdr[0] = 0; // FBU
          hdr.writeUInt16BE(1, 2); // 1 rect
          hdr.writeUInt16BE(0, 4);
          hdr.writeUInt16BE(0, 6);
          hdr.writeUInt16BE(100, 8);
          hdr.writeUInt16BE(50, 10);
          hdr.writeInt32BE(RFB_ENC_TIGHT, 12);
          sock.write(Buffer.concat([hdr, Buffer.from([0x80, 255, 107, 53])]));
        } else if (stage === 3 && buf.length > 0) {
          receivedRfb.push(Buffer.from(buf));
          buf = Buffer.alloc(0);
        }
      });
    });
    await new Promise<void>((resolve) => mockVnc.listen(0, "127.0.0.1", resolve));
    const vncPort = (mockVnc.address() as net.AddressInfo).port;

    let readOnly = false;
    let released = 0;
    let focusedApp = 0;
    const openedOutputs: Array<string | undefined> = [];
    const switchedWorkspaces: number[] = [];
    const powerActions: string[] = [];
    const audits: Array<{ action: string; outcome: string }> = [];

    const baseStatus: ScreenStatus = {
      available: true,
      monitors: [{ name: "DP-1", width: 1280, height: 720, focused: true }],
      activeMonitor: "DP-1",
      workspaces: [{ id: 1, name: "1", monitor: "DP-1", windows: 2, active: true }],
      activeWorkspace: 1,
      canSwitchWorkspace: true,
      canFocusApp: true,
      canPower: true,
    };

    const screen: ScreenActions = {
      status: async () => baseStatus,
      open: async (output) => {
        openedOutputs.push(output);
        return {
          target: { host: "127.0.0.1", port: vncPort },
          status: output ? { ...baseStatus, activeMonitor: output } : baseStatus,
          release: () => {
            released += 1;
          },
        };
      },
      switchWorkspace: async (id) => {
        switchedWorkspaces.push(id);
        return { ...baseStatus, activeWorkspace: id };
      },
      focusApp: async () => {
        focusedApp += 1;
        return baseStatus;
      },
      // A method that reads `this`, as PhoneScreen.power does: calling it unbound would throw.
      async power(action) {
        await this.status();
        powerActions.push(action);
      },
    };

    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      readOnly: () => readOnly,
      onAudit: (ev) => audits.push({ action: ev.action, outcome: ev.outcome }),
    });

    try {
      // 1. Issue ticket
      const ticketRes = await httpReq(server.port, "/api/screen/ticket", { method: "POST", token, body: JSON.stringify({ quality: 6 }) });
      expect(ticketRes.status).toBe(200);
      expect(ticketRes.json.available).toBe(true);
      const ticket = String(ticketRes.json.ticket);
      expect(ticket.length).toBeGreaterThan(20);

      // 2. Connect WS with ticket -> receives info, resize, fill, commit
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`);
      expect(ws.status).toBe(101);
      await ws.waitFrames(4);

      const info = JSON.parse(ws.frames[0].payload.toString("utf8")) as { type: string; activeMonitor: string };
      expect(info.type).toBe("info");
      expect(info.activeMonitor).toBe("DP-1");
      expect(ws.frames[1].payload[0]).toBe(OP_RESIZE);
      expect(ws.frames[1].payload.readUInt16BE(1)).toBe(1280);
      expect(ws.frames[2].payload[0]).toBe(OP_FILL);
      expect(ws.frames[3].payload[0]).toBe(OP_COMMIT);

      // 3. Reusing the same single-use ticket must be rejected (401)
      const reuse = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`);
      expect(reuse.status).toBe(401);
      reuse.socket.destroy();

      // 4. Send pointer, key, workspace switch while writable
      const ptr = Buffer.alloc(6);
      ptr[0] = OP_POINTER;
      ptr[1] = 1;
      ptr.writeUInt16BE(320, 2);
      ptr.writeUInt16BE(240, 4);
      ws.send(WS_OP_BINARY, ptr);
      const key = Buffer.alloc(6);
      key[0] = OP_KEY;
      key[1] = 1;
      key.writeUInt32BE(0xff1b, 2);
      ws.send(WS_OP_BINARY, key);
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "quality", level: 9 })));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "refresh" })));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "clipboard", text: "from-phone" })));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "workspace", id: 3 })));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "focus-vibeforge" })));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "power", action: "lock" })));
      // The computer asks back with a one-time code; only the answer that carries it locks.
      const ask = await nextJson(ws, (msg) => msg.type === "power-confirm");
      expect(powerActions).toEqual([]);
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "power", action: "lock", confirm: ask.token })));
      await nextJson(ws, (msg) => msg.type === "power-result" && msg.ok === true);
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "monitor", name: "HDMI-1" })));
      await new Promise((r) => setTimeout(r, 60));

      const outBeforeRo = Buffer.concat(receivedRfb);
      expect(outBeforeRo.includes(Buffer.from([5, 1, 1, 64, 0, 240]))).toBe(true); // 320=0x0140, 240=0x00f0
      expect(outBeforeRo.includes(Buffer.from([4, 1, 0, 0, 0, 0, 0xff, 0x1b]))).toBe(true);
      expect(outBeforeRo.includes(Buffer.from("from-phone", "utf8"))).toBe(true);
      expect(switchedWorkspaces).toEqual([3]);
      expect(focusedApp).toBe(1);
      expect(powerActions).toEqual(["lock"]);
      expect(openedOutputs).toContain("HDMI-1");

      // Verify binary frame encoders directly
      expect(encodeJpeg(1, 2, 3, 4, Buffer.from([0xff, 0xd8]))[0]).toBe(OP_JPEG);
      expect(encodeCopy(1, 2, 3, 4, 5, 6)[0]).toBe(OP_COPY);
      expect(encodeRgba(1, 2, 1, 1, Buffer.from([1, 2, 3, 255]))[0]).toBe(OP_RGBA);

      // 5. Flip Read-Only mode ON -> ticket still works for watching, but input & power are blocked!
      readOnly = true;
      const roTicket = await httpReq(server.port, "/api/screen/ticket", { method: "POST", token, body: "{}" });
      expect(roTicket.status).toBe(200);
      expect(roTicket.json.readOnly).toBe(true);

      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "power", action: "shutdown" })));
      await new Promise((r) => setTimeout(r, 30));
      expect(powerActions).toEqual(["lock"]);
      expect(audits.some((a) => a.action === "screen.power" && a.outcome === "denied")).toBe(true);

      ws.socket.destroy();
      await new Promise((r) => setTimeout(r, 30));
      expect(released).toBeGreaterThanOrEqual(1);
    } finally {
      await server.close();
      await new Promise<void>((resolve) => mockVnc.close(() => resolve()));
    }
  });

  it("reports missing wayvnc cleanly and blocks upgrades on Funnel, cross-origin, or App Lock", async () => {
    let locked = false;
    let available = false;
    const missingStatus: ScreenStatus = {
      available: false,
      reason: "no-wayvnc",
      installHint: "sudo pacman -S wayvnc",
      compositor: "hyprland",
      monitors: [],
      activeMonitor: "",
      workspaces: [],
      activeWorkspace: null,
      canSwitchWorkspace: false,
      canFocusApp: false,
      canPower: false,
    };
    const screen: ScreenActions = {
      status: async () => (available ? { ...missingStatus, available: true, reason: undefined } : missingStatus),
      open: async () => {
        throw new Error("should not open");
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      paused: () => locked,
    });

    try {
      const statusRes = await httpReq(server.port, "/api/screen", { token });
      expect(statusRes.status).toBe(200);
      expect(statusRes.json.available).toBe(false);
      expect(statusRes.json.reason).toBe("no-wayvnc");
      expect(statusRes.json.installHint).toBe("sudo pacman -S wayvnc");

      const noTicketRes = await httpReq(server.port, "/api/screen/ticket", { method: "POST", token, body: "{}" });
      expect(noTicketRes.status).toBe(200);
      expect(noTicketRes.json.available).toBe(false);
      expect(noTicketRes.json.ticket).toBeUndefined();

      available = true;
      const okTicket = await httpReq(server.port, "/api/screen/ticket", { method: "POST", token, body: "{}" });
      const ticket = String(okTicket.json.ticket);

      const funnel = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`, { "Tailscale-Funnel-Request": "?1" });
      expect(funnel.status).toBe(403);
      funnel.socket.destroy();

      const badOrigin = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`, { Origin: "https://evil.example" });
      expect(badOrigin.status).toBe(403);
      badOrigin.socket.destroy();

      locked = true;
      const lockedUpgrade = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`);
      expect(lockedUpgrade.status).toBe(423);
      lockedUpgrade.socket.destroy();
    } finally {
      await server.close();
    }
  });
  it("has its own switch: while it is off no ticket is given, nothing is started, and an open session ends", async () => {
    const vnc = await startMockVnc();
    let on = false;
    let statusCalls = 0;
    let opens = 0;
    const screen: ScreenActions = {
      status: async () => {
        statusCalls += 1;
        return OPEN_STATUS;
      },
      open: async () => {
        opens += 1;
        return { target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined };
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: "companion", icon: null, actions: stubActions(screen), screenOn: () => on });
    try {
      const status = await httpReq(server.port, "/api/screen", { token });
      expect(status.json).toMatchObject({ available: false, reason: "off" });
      const refused = await httpReq(server.port, "/api/screen/ticket", { method: "POST", token, body: "{}" });
      expect(refused.status).toBe(200);
      expect(refused.json).toMatchObject({ available: false, reason: "off" });
      expect(refused.json.ticket).toBeUndefined();
      // Off means nothing on the computer is so much as looked at.
      expect(statusCalls).toBe(0);
      expect(opens).toBe(0);

      on = true;
      const ticket = await ticketFor(server.port, token);
      const spare = await ticketFor(server.port, token);
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`);
      expect(ws.status).toBe(101);
      await nextJson(ws, (msg) => msg.type === "info");

      // Switched off in Settings → Phone: the open session ends at once, and a ticket already handed out opens nothing.
      on = false;
      expect(server.checkScreens()).toBe(1);
      expect(await closeCode(ws)).toBe(WS_CLOSE_SCREEN_OFF);
      const late = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(spare)}`);
      expect(late.status).toBe(403);
      late.socket.destroy();
      ws.socket.destroy();
    } finally {
      await server.close();
      await vnc.close();
    }
  });

  it("ends a phone's screen session when that phone is removed, and leaves the others'", async () => {
    const vnc = await startMockVnc();
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async () => ({ target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined }),
    };
    const paired = new Map<string, string>([
      ["key-of-phone-a", "a"],
      ["key-of-phone-b", "b"],
    ]);
    const server = await startCompanionHttp({
      port: 0,
      token: newCompanionToken(),
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      devices: {
        find: (key) => (paired.has(key) ? { id: paired.get(key)!, hash: "", name: "phone", addedAt: "" } : null),
        count: () => paired.size,
        add: () => "unused",
        has: (id) => [...paired.values()].includes(id),
      },
    });
    try {
      const a = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, "key-of-phone-a"))}`);
      const b = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, "key-of-phone-b"))}`);
      const unused = await ticketFor(server.port, "key-of-phone-a");
      await nextJson(a, (msg) => msg.type === "info");
      await nextJson(b, (msg) => msg.type === "info");
      await new Promise((r) => setTimeout(r, 40));

      // Settings → Phone → Remove, for phone A.
      paired.delete("key-of-phone-a");
      expect(server.checkScreens()).toBe(1);
      expect(await closeCode(a)).toBe(WS_CLOSE_UNPAIRED);
      // Nothing it sends afterwards reaches the desktop, and the ticket it still held opens nothing.
      a.send(WS_OP_BINARY, pointer(111, 222));
      b.send(WS_OP_BINARY, pointer(33, 44));
      await new Promise((r) => setTimeout(r, 60));
      expect(vnc.sent().includes(rfbPointer(111, 222))).toBe(false);
      expect(vnc.sent().includes(rfbPointer(33, 44))).toBe(true);
      expect(b.frames.some((frame) => frame.opcode === 0x8)).toBe(false);
      const stale = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(unused)}`);
      expect(stale.status).toBe(401);
      stale.socket.destroy();
      a.socket.destroy();
      b.socket.destroy();
    } finally {
      await server.close();
      await vnc.close();
    }
  });

  it("takes nothing from the phone once VibeForge is locked with phone access paused", async () => {
    const vnc = await startMockVnc();
    let paused = false;
    const powerActions: string[] = [];
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async () => ({ target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined }),
      power: async (action) => {
        powerActions.push(action);
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: "companion", icon: null, actions: stubActions(screen), paused: () => paused });
    try {
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, token))}`);
      await nextJson(ws, (msg) => msg.type === "info");
      await new Promise((r) => setTimeout(r, 40));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "power", action: "shutdown" })));
      const ask = await nextJson(ws, (msg) => msg.type === "power-confirm");

      // The lock engages. The very next thing the phone sends is dropped and the session closed,
      // without waiting for the once-a-second check; a confirmation that was already asked for too.
      paused = true;
      ws.send(WS_OP_BINARY, pointer(300, 200));
      ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify({ type: "power", action: "shutdown", confirm: ask.token })));
      expect(await closeCode(ws, 500)).toBe(WS_CLOSE_LOCKED);
      await new Promise((r) => setTimeout(r, 40));
      expect(vnc.sent().includes(rfbPointer(300, 200))).toBe(false);
      expect(powerActions).toEqual([]);
      ws.socket.destroy();

      // And the lock itself ends a session that sends nothing at all.
      paused = false;
      const quiet = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, token))}`);
      await nextJson(quiet, (msg) => msg.type === "info");
      paused = true;
      expect(server.checkScreens()).toBe(1);
      expect(await closeCode(quiet, 500)).toBe(WS_CLOSE_LOCKED);
      quiet.socket.destroy();
    } finally {
      await server.close();
      await vnc.close();
    }
  });

  it("keeps the computer's clipboard from a phone that may only watch", async () => {
    const vnc = await startMockVnc();
    let readOnly = true;
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async () => ({ target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined }),
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: "companion", icon: null, actions: stubActions(screen), readOnly: () => readOnly });
    try {
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, token))}`);
      await nextJson(ws, (msg) => msg.type === "info");
      await new Promise((r) => setTimeout(r, 40));
      vnc.copy("a-secret-just-copied");
      await new Promise((r) => setTimeout(r, 60));
      expect(ws.frames.some((frame) => frame.payload.includes("a-secret-just-copied"))).toBe(false);

      readOnly = false;
      vnc.copy("fine-to-share");
      expect(await nextJson(ws, (msg) => msg.type === "clipboard")).toMatchObject({ text: "fine-to-share" });
      ws.socket.destroy();
    } finally {
      await server.close();
      await vnc.close();
    }
  });

  it("locks or shuts down only on a confirmation carrying the computer's own one-time code, and says how it went", async () => {
    const vnc = await startMockVnc();
    const powerActions: string[] = [];
    const audits: Array<{ action: string; outcome: string }> = [];
    let fail = false;
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async () => ({ target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined }),
      power: async (action) => {
        if (fail) throw new Error("This computer could not be locked: hyprlock ended with exit code 1");
        powerActions.push(action);
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      onAudit: (ev) => audits.push({ action: ev.action, outcome: ev.outcome }),
    });
    try {
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, token))}`);
      await nextJson(ws, (msg) => msg.type === "info");
      const say = (msg: unknown) => ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify(msg)));

      // One message alone does nothing, however often it comes.
      say({ type: "power", action: "shutdown" });
      say({ type: "power", action: "shutdown" });
      const first = await nextJson(ws, (msg) => msg.type === "power-confirm");
      await new Promise((r) => setTimeout(r, 40));
      expect(powerActions).toEqual([]);
      // A made-up code, or the right code for the other action, is refused, and uses the code up.
      say({ type: "power", action: "shutdown", confirm: "made-up" });
      expect(await nextJson(ws, (msg) => msg.type === "power-result")).toMatchObject({ ok: false, code: "unconfirmed" });
      expect(powerActions).toEqual([]);
      expect(audits).toContainEqual({ action: "screen.shutdown", outcome: "denied" });
      expect(typeof first.token).toBe("string");

      // The right code for the other action is refused as well.
      let mark = ws.frames.length;
      say({ type: "power", action: "lock" });
      const lockAsk = await nextJson(ws, (msg) => msg.type === "power-confirm", mark);
      say({ type: "power", action: "shutdown", confirm: lockAsk.token });
      expect(await nextJson(ws, (msg) => msg.type === "power-result", mark)).toMatchObject({ action: "shutdown", ok: false });
      expect(powerActions).toEqual([]);

      // Asked and confirmed: done once, and the phone hears it worked.
      mark = ws.frames.length;
      say({ type: "power", action: "lock" });
      const ask = await nextJson(ws, (msg) => msg.type === "power-confirm", mark);
      say({ type: "power", action: "lock", confirm: ask.token });
      expect(await nextJson(ws, (msg) => msg.type === "power-result", mark)).toMatchObject({ action: "lock", ok: true });
      expect(powerActions).toEqual(["lock"]);
      expect(audits).toContainEqual({ action: "screen.lock", outcome: "ok" });
      // The same code a second time is worth nothing.
      mark = ws.frames.length;
      say({ type: "power", action: "lock", confirm: ask.token });
      expect(await nextJson(ws, (msg) => msg.type === "power-result", mark)).toMatchObject({ ok: false, code: "unconfirmed" });
      expect(powerActions).toEqual(["lock"]);

      // A command that fails is reported as failed, to the phone and in the audit log.
      fail = true;
      mark = ws.frames.length;
      say({ type: "power", action: "lock" });
      const again = await nextJson(ws, (msg) => msg.type === "power-confirm", mark);
      say({ type: "power", action: "lock", confirm: again.token });
      expect(await nextJson(ws, (msg) => msg.type === "power-result", mark)).toMatchObject({ ok: false, message: "This computer could not be locked: hyprlock ended with exit code 1" });
      expect(audits).toContainEqual({ action: "screen.lock", outcome: "failed" });
      ws.socket.destroy();
    } finally {
      await server.close();
      await vnc.close();
    }
  });

  it("queues a monitor switch asked for while still connecting, follows another viewer's switch, and says why a workspace switch failed", async () => {
    const vnc = await startMockVnc();
    const opened: Array<string | undefined> = [];
    const listeners: Array<(output: string) => void> = [];
    let slow = true;
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async (output, onSwitch) => {
        opened.push(output);
        if (onSwitch) listeners.push(onSwitch);
        // The first connect takes a while (wayvnc starting): the phone's monitor tap arrives in the middle of it.
        if (slow) {
          slow = false;
          await new Promise((r) => setTimeout(r, 120));
        }
        return { target: { host: "127.0.0.1", port: vnc.port }, status: { ...OPEN_STATUS, activeMonitor: output ?? "DP-1" }, release: () => undefined };
      },
      switchWorkspace: async () => {
        throw new Error("Hyprland refused: no such workspace");
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: "companion", icon: null, actions: stubActions(screen) });
    try {
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(server.port, token))}`, { "Accept-Language": "de" });
      const say = (msg: unknown) => ws.send(WS_OP_TEXT, Buffer.from(JSON.stringify(msg)));
      say({ type: "monitor", name: "HDMI-1" });
      say({ type: "monitor", name: "HDMI-2" });
      // Used to end the session with "VNC connection closed"; now the last monitor asked for is shown.
      await nextJson(ws, (msg) => msg.type === "info" && msg.activeMonitor === "HDMI-2");
      expect(opened).toEqual([undefined, "HDMI-2"]);
      expect(ws.frames.some((frame) => frame.opcode === 0x8)).toBe(false);

      // Another phone moves the one shared stream: this viewer is told, and follows instead of being cut.
      listeners.at(-1)?.("DP-1");
      expect(await nextJson(ws, (msg) => msg.type === "notice")).toMatchObject({ code: "monitor", monitor: "DP-1" });
      await nextJson(ws, (msg) => msg.type === "info" && msg.activeMonitor === "DP-1");
      expect(opened.at(-1)).toBe("DP-1");
      expect(ws.frames.some((frame) => frame.opcode === 0x8)).toBe(false);

      // A workspace switch the desktop refused is said, not swallowed, and in the phone's language.
      say({ type: "workspace", id: 7 });
      expect(await nextJson(ws, (msg) => msg.type === "error")).toMatchObject({ message: "Hyprland hat abgelehnt: no such workspace" });
      ws.socket.destroy();
    } finally {
      await server.close();
      await vnc.close();
    }
  });

  it("writes the audit line once the screen is really open, not for every ticket, and one line a minute for requests refused while locked", async () => {
    const vnc = await startMockVnc();
    const audits: Array<{ action: string; outcome: string; summary: string }> = [];
    let paused = false;
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async () => ({ target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined }),
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      paused: () => paused,
      onAudit: (ev) => audits.push({ action: ev.action, outcome: ev.outcome, summary: ev.summary }),
    });
    const clock = vi.spyOn(Date, "now");
    try {
      // A phone that keeps failing to connect asks for ticket after ticket: none of them is a line in the log.
      const tickets = [await ticketFor(server.port, token), await ticketFor(server.port, token), await ticketFor(server.port, token)];
      expect(audits.filter((a) => a.action === "screen.open")).toEqual([]);
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(tickets[2])}`);
      await nextJson(ws, (msg) => msg.type === "info");
      await new Promise((r) => setTimeout(r, 60));
      expect(audits.filter((a) => a.action === "screen.open")).toHaveLength(1);
      ws.socket.destroy();

      // Locked with phone access paused: 40 requests with no key and 10 from the paired phone, one line.
      paused = true;
      const start = Date.now();
      clock.mockReturnValue(start);
      for (let i = 0; i < 40; i += 1) expect((await httpReq(server.port, "/api/desk")).status).toBe(423);
      for (let i = 0; i < 10; i += 1) expect((await httpReq(server.port, "/api/desk", { token })).status).toBe(423);
      const lines = () => audits.filter((a) => a.action === "paused");
      expect(lines()).toHaveLength(1);
      // The next line, a minute on, counts what was refused in between and how much of it came with no key.
      clock.mockReturnValue(start + 61_000);
      await httpReq(server.port, "/api/desk", { token });
      expect(lines()).toHaveLength(2);
      expect(lines()[1].summary).toBe("Blocked 50 phone requests (39 without a paired phone's key) while VibeForge is locked.");
    } finally {
      clock.mockRestore();
      await server.close();
      await vnc.close();
    }
  });
});

describe("Remote Screen as Settings → Phone wires it (electron/companion.ts)", () => {
  function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const port = (probe.address() as net.AddressInfo).port;
        probe.close(() => resolve(port));
      });
    });
  }

  it("ends a live screen session when its phone is removed, when Remote Screen is switched off, and when the lock engages", async () => {
    const vnc = await startMockVnc();
    const port = await freePort();
    type Device = { id: string; hash: string; name: string; addedAt: string };
    let settings = {
      companion: { enabled: true, port, token: newCompanionToken(), nudges: [] as string[], devices: [] as Device[], screen: true },
      language: "en",
      sync: { name: "" },
    };
    let locked = false;
    const screen = {
      supported: () => true,
      status: async () => OPEN_STATUS,
      open: async () => ({ target: { host: "127.0.0.1", port: vnc.port }, status: OPEN_STATUS, release: () => undefined }),
    } as unknown as PhoneScreen;
    const wire = {
      service: {
        getSettings: () => settings,
        saveSettings: (patch: { companion?: Partial<(typeof settings)["companion"]> }) => {
          settings = { ...settings, companion: { ...settings.companion, ...patch.companion } };
        },
      },
      supervisor: {},
      root: "companion",
      icon: null,
      log: () => undefined,
      plans: async () => null,
      hear: async () => ({ text: "", empty: "short", seconds: 0 }),
      canHear: () => false,
      screen,
      paused: () => locked,
    } as unknown as CompanionWire;
    const pair = async () => String((await httpReq(port, "/api/pair", { method: "POST", body: JSON.stringify({ token: settings.companion.token }) })).json.key);
    const watch = async (key: string) => {
      const ws = await openRawWs(port, `/api/screen/ws?ticket=${encodeURIComponent(await ticketFor(port, key))}`);
      expect(ws.status).toBe(101);
      await nextJson(ws, (msg) => msg.type === "info");
      return ws;
    };
    try {
      await syncCompanion(wire);

      // Settings → Phone → Remove: the same page goes on, and that phone's screen session ends with it.
      const first = await pair();
      const one = await watch(first);
      settings = { ...settings, companion: { ...settings.companion, devices: [] } };
      await syncCompanion(wire);
      expect(await closeCode(one)).toBe(WS_CLOSE_UNPAIRED);
      expect((await httpReq(port, "/api/desk", { token: first })).status).toBe(401);
      one.socket.destroy();

      // The switch turned off while a phone is watching.
      const second = await pair();
      const two = await watch(second);
      settings = { ...settings, companion: { ...settings.companion, screen: false } };
      await syncCompanion(wire);
      expect(await closeCode(two)).toBe(WS_CLOSE_SCREEN_OFF);
      expect((await httpReq(port, "/api/screen/ticket", { method: "POST", token: second, body: "{}" })).json).toMatchObject({ available: false, reason: "off" });
      two.socket.destroy();

      // VibeForge locks with phone access paused: over at that moment.
      settings = { ...settings, companion: { ...settings.companion, screen: true } };
      await syncCompanion(wire);
      const three = await watch(second);
      locked = true;
      recheckCompanionScreens();
      expect(await closeCode(three, 500)).toBe(WS_CLOSE_LOCKED);
      three.socket.destroy();
    } finally {
      await stopCompanion();
      await vnc.close();
    }
  });

  it("shows the phone its Screen button only where Remote Screen is switched on and this desktop can show its screen", async () => {
    const ctx = setup();
    try {
      let supported = true;
      const screen = { supported: () => supported } as unknown as PhoneScreen;
      const phone = orchestratorFor({ service: ctx.svc, canHear: () => false, log: () => undefined, screen });
      // Off for everyone until it is turned on, whoever had the phone page on before.
      expect(ctx.svc.getSettings().companion.screen).toBe(false);
      expect(phone.view().screen).toBeUndefined();
      ctx.svc.saveSettings({ companion: { screen: true } });
      expect(phone.view().screen).toBe(true);
      // GNOME, KDE, X11: the button would lead nowhere.
      supported = false;
      expect(phone.view().screen).toBeUndefined();
      expect(orchestratorFor({ service: ctx.svc, canHear: () => false, log: () => undefined }).view().screen).toBeUndefined();
    } finally {
      await ctx.svc.close();
    }
  });

  it("times out a stalled RFB handshake instead of hanging forever", async () => {
    const server = net.createServer(() => {
      // Accept the socket and intentionally send nothing to simulate a stalled wayvnc handshake.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const client = new RfbClient(
      { host: "127.0.0.1", port },
      {
        onResize: () => undefined,
        onJpeg: () => undefined,
        onFill: () => undefined,
        onCopy: () => undefined,
        onRgba: () => undefined,
        onCommit: () => undefined,
      },
    );
    try {
      await expect(client.connect(80)).rejects.toThrow("Timed out connecting to wayvnc");
    } finally {
      client.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("logs rejected screen upgrades without leaking tickets and logs attach failures", async () => {
    const logs: string[] = [];
    const screen: ScreenActions = {
      status: async () => OPEN_STATUS,
      open: async () => {
        throw new Error("wayvnc boom");
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      onLog: (line) => logs.push(line),
    });
    try {
      const secretTicket = "super-secret-ticket-value";
      const rejected = await openRawWs(server.port, `/api/screen/ws?ticket=${secretTicket}`);
      expect(rejected.status).toBe(401);
      rejected.socket.destroy();
      expect(logs.some((line) => line.includes("refused connection") && line.includes("401"))).toBe(true);
      expect(logs.some((line) => line.includes(secretTicket))).toBe(false);

      const ticket = await ticketFor(server.port, token);
      const ws = await openRawWs(server.port, `/api/screen/ws?ticket=${encodeURIComponent(ticket)}`);
      expect(ws.status).toBe(101);
      await new Promise((r) => setTimeout(r, 80));
      ws.socket.destroy();
      expect(logs.some((line) => line.includes("attach failed") && line.includes("wayvnc boom"))).toBe(true);
    } finally {
      await server.close();
    }
  });

  it("reports screen availability on /api/desk and logs unavailable tickets and malformed upgrades", async () => {
    const logs: string[] = [];
    let avail = false;
    const screen: ScreenActions = {
      status: async () => (avail ? OPEN_STATUS : { ...OPEN_STATUS, available: false, reason: "no-wayvnc" }),
      open: async () => {
        throw new Error("unused");
      },
    };
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: "companion",
      icon: null,
      actions: stubActions(screen),
      screenAvailable: () => avail,
      onLog: (line) => logs.push(line),
    });
    try {
      const offDesk = await httpReq(server.port, "/api/desk", { token });
      expect(offDesk.json.screen).toBe(false);

      const noTicket = await httpReq(server.port, "/api/screen/ticket", { method: "POST", token, body: "{}" });
      expect(noTicket.json.available).toBe(false);
      expect(logs.some((line) => line.includes("ticket unavailable") && line.includes("no-wayvnc"))).toBe(true);

      avail = true;
      const onDesk = await httpReq(server.port, "/api/desk", { token });
      expect(onDesk.json.screen).toBe(true);

      const ticket = await ticketFor(server.port, token);
      // Malformed upgrade (bad version header) should return 400 and be logged without leaking the ticket.
      const bad = await new Promise<{ status: number }>((resolve, reject) => {
        const sock = net.createConnection({ host: "127.0.0.1", port: server.port });
        let data = "";
        sock.on("connect", () => {
          sock.write(
            `GET /api/screen/ws?ticket=${encodeURIComponent(ticket)} HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nUpgrade:  websocket \r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 99\r\n\r\n`,
          );
        });
        sock.on("data", (chunk: Buffer) => {
          data += chunk.toString("utf8");
          if (data.includes("\r\n\r\n")) {
            const status = Number(/^HTTP\/1\.1 (\d+)/.exec(data)?.[1] ?? 0);
            sock.destroy();
            resolve({ status });
          }
        });
        sock.on("error", reject);
      });
      expect(bad.status).toBe(400);
      expect(logs.some((line) => line.includes("refused connection") && line.includes("400"))).toBe(true);
      expect(logs.some((line) => line.includes(ticket))).toBe(false);
    } finally {
      await server.close();
    }
  });
});
