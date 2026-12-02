import http from "node:http";
import net from "node:net";
import { describe, expect, it } from "vitest";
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
  type ScreenActions,
  type ScreenStatus,
} from "../../src/core/companion-screen.js";
import { RFB_ENC_TIGHT, RFB_SEC_NONE } from "../../src/core/rfb-client.js";
import { encodeClientWsFrame, WS_OP_BINARY, WS_OP_TEXT } from "../../src/core/ws-frame.js";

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
      power: async (action) => {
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
});
