import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { companionStatus, LISTEN_RETRY_MS, stopCompanion, syncCompanion, type CompanionWire } from "../../electron/companion.js";
import { deviceFor, deviceKeyHash, deviceName, newCompanionToken, newDeviceKey } from "../../src/core/companion.js";
import type { CompanionDevice } from "../../src/core/types.js";
import { connectSources, hostAllowed, peerOrigin, startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-phone-http-"));
}

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Fails the test instead of hanging it: the bug was a close that never came back. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return Promise.race([work, delay(ms).then(() => Promise.reject(new Error(`still waiting after ${ms} ms`)))]);
}

function actions(patch: Partial<CompanionActions> = {}): CompanionActions {
  return {
    desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
    session: async () => ({ ptyId: "p", runId: "r", title: "", detail: "", state: "waiting", changes: null, screen: "", canSend: true, stop: "end" }),
    send: async () => ({ working: false, ptyId: "p", runId: "r" }),
    stop: async () => undefined,
    key: async () => undefined,
    launch: async () => ({ ptyId: "p", runId: "r" }),
    plans: async () => null,
    orchestrator: {} as CompanionActions["orchestrator"],
    hear: async () => ({ text: "", empty: "short" }),
    ...patch,
  };
}

type Reply = { status: number } | { error: string };

/** A phone that keeps its connection open between polls, as one behind Tailscale Serve does. */
function phone(port: number) {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const sockets = new Set<net.Socket>();
  const get = (route: string, token: string) =>
    new Promise<Reply>((resolve) => {
      const req = http.request({ host: "127.0.0.1", port, path: route, agent, headers: { Authorization: `Bearer ${token}` } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0 }));
      });
      req.on("socket", (socket) => sockets.add(socket));
      req.on("error", (error: NodeJS.ErrnoException) => resolve({ error: error.code ?? error.message }));
      req.end();
    });
  return { agent, sockets, get };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = address && typeof address === "object" ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describe("stopping the phone page", () => {
  it("cuts a connected phone at once, even one waiting on an answer", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      actions: actions({ session: () => new Promise(() => undefined) }),
    });
    const kept = phone(server.port);
    try {
      expect(await kept.get("/api/plans", token)).toEqual({ status: 200 });
      const hung = kept.get("/api/session?ptyId=p", token);
      await delay(50);
      const started = Date.now();
      await within(2000, server.close());
      expect(Date.now() - started).toBeLessThan(1000);
      expect(await hung).toHaveProperty("error");
      expect(kept.sockets.size).toBe(1);
      for (const socket of kept.sockets) expect(socket.destroyed).toBe(true);
    } finally {
      kept.agent.destroy();
    }
  });

  it("signs a polling phone out the moment a new code is made, and lets the app quit with one still asking", async () => {
    const port = await freePort();
    let settings = { companion: { enabled: true, port, token: newCompanionToken(), nudges: [] }, language: "en" };
    let hang = false;
    const wire = {
      service: { getSettings: () => settings, saveSettings: () => undefined },
      supervisor: {},
      root: tempDir(),
      icon: null,
      log: () => undefined,
      plans: async () => {
        if (hang) await new Promise(() => undefined);
        await delay(20);
        return null;
      },
      hear: async () => ({ text: "", empty: "short", seconds: 0 }),
      canHear: () => false,
    } as unknown as CompanionWire;
    const old = settings.companion.token;
    const polling = phone(port);
    const waiting = phone(port);
    try {
      await within(2000, syncCompanion(wire));
      expect(companionStatus()).toMatchObject({ listening: true, url: `http://127.0.0.1:${port}` });
      // One request the old server never answers, and a phone polling with the old code on another connection.
      hang = true;
      const hung = waiting.get("/api/plans", old);
      await delay(30);
      hang = false;
      let poll = true;
      const seen: Reply[] = [];
      const polls = (async () => {
        while (poll) {
          seen.push(await polling.get("/api/plans", old));
          await delay(5);
        }
      })();
      await delay(100);
      expect(seen.some((reply) => "status" in reply && reply.status === 200)).toBe(true);

      settings = { ...settings, companion: { ...settings.companion, token: newCompanionToken() } };
      await within(2000, syncCompanion(wire));
      expect(await hung).toHaveProperty("error");
      // The old code reaches the new server now, and the new server doesn't know it.
      expect(await polling.get("/api/plans", old)).toEqual({ status: 401 });
      expect(await polling.get("/api/plans", settings.companion.token)).toEqual({ status: 200 });
      poll = false;
      await polls;

      hang = true;
      const quitting = waiting.get("/api/plans", settings.companion.token);
      await delay(30);
      await within(2000, stopCompanion());
      expect(await quitting).toHaveProperty("error");
      expect(companionStatus()).toEqual({ listening: false, url: null, error: null, unsigned: 0, codeExpiresAt: null });
    } finally {
      polling.agent.destroy();
      waiting.agent.destroy();
      await stopCompanion();
    }
  });
});

/** One request with the Host a browser would send for the address it opened. */
function ask(port: number, route: string, host: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, headers: { ...headers, Host: host } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("who the phone page answers", () => {
  it("answers this computer's own names and the tailnet name Tailscale Serve passes on, nothing else", () => {
    for (const host of ["127.0.0.1:4737", "localhost:4737", "[::1]:4737", "LOCALHOST:8080", "studio.tail1234.ts.net", "studio.tail1234.ts.net:8443", "Studio.Tail1234.TS.NET."]) {
      expect(hostAllowed(host), host).toBe(true);
    }
    for (const host of [undefined, "", "evil.example:4737", "ts.net", "studio.tail1234.ts.net.evil.example", "127.0.0.1.evil.example", "localhost.evil.example:4737", "studio_x.ts.net", "studio.ts.net:port", "100.101.102.103:4737"]) {
      expect(hostAllowed(host), String(host)).toBe(false);
    }
  });

  it("refuses a page whose name was pointed at this computer, even with the code", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: actions() });
    try {
      const evil = `rebind.evil.example:${server.port}`;
      for (const route of ["/", "/app.js", "/api/text", "/api/desk"]) {
        const refused = await ask(server.port, route, evil, { Authorization: `Bearer ${token}` });
        expect(refused.status, route).toBe(403);
        expect(JSON.parse(refused.body).error).toContain("Tailscale Serve");
      }
      const served = await ask(server.port, "/", "studio.tail1234.ts.net");
      expect(served.status).toBe(200);
      // No other page may frame this one.
      expect(served.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(served.headers["x-frame-options"]).toBe("DENY");
      expect((await ask(server.port, "/api/desk", `localhost:${server.port}`, { Authorization: `Bearer ${token}` })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("says nothing about this computer before the code matches", async () => {
    const token = newCompanionToken();
    const root = tempDir();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root,
      icon: path.join(root, "missing.png"),
      actions: actions({
        session: async () => {
          throw new Error(`That session is gone from ${root}.`);
        },
      }),
    });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      // The page's own files are missing here: reading them fails with the folder in the message.
      for (const route of ["/", "/icon.png"]) {
        const failed = await fetch(`${base}${route}`);
        expect(failed.status, route).toBe(500);
        const said = (await failed.json()).error as string;
        expect(said).toBe("Something went wrong.");
        expect(said).not.toContain(root);
      }
      // The page's own refusals still say what they are.
      const bad = await fetch(`${base}/api/pair`, { method: "POST", body: "{ nope" });
      expect(bad.status).toBe(400);
      expect((await bad.json()).error).toBe("That was not valid.");
      // A paired phone hears what the service said.
      const paired = await fetch(`${base}/api/session?ptyId=p`, { headers: { Authorization: `Bearer ${token}` } });
      expect(paired.status).toBe(400);
      expect((await paired.json()).error).toContain("That session is gone from");
    } finally {
      await server.close();
    }
  });
});

describe("each phone pairs with a key of its own (decision D18)", () => {
  it("hands a phone its own key, and stops taking the code as a key once one has paired", async () => {
    const token = newCompanionToken();
    const root = tempDir();
    const devices: CompanionDevice[] = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root,
      icon: null,
      actions: actions(),
      devices: {
        find: (key) => deviceFor(devices, key),
        count: () => devices.length,
        add: (name) => {
          const key = newDeviceKey();
          devices.push({ id: `d${devices.length}abcdef`, hash: deviceKeyHash(key), name, addedAt: "" });
          return key;
        },
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const desk = (key: string) => fetch(`${base}/api/desk`, { headers: { Authorization: `Bearer ${key}` } });
    try {
      // A phone paired before 3.6.3 holds only the code: it keeps working while no phone has a key.
      expect((await desk(token)).status).toBe(200);
      // Pairing with the code hands this phone a key, named after it.
      const paired = await fetch(`${base}/api/pair`, { method: "POST", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }, body: JSON.stringify({ token }) });
      expect(paired.status).toBe(200);
      const { key } = (await paired.json()) as { key: string };
      expect(key).toMatch(/^vfd_[0-9a-f]{48}$/);
      expect(devices).toEqual([expect.objectContaining({ name: "iPhone", hash: deviceKeyHash(key) })]);
      expect(JSON.stringify(devices)).not.toContain(key);
      // The key opens the desk; the code alone no longer does, nor does a made-up key.
      expect((await desk(key)).status).toBe(200);
      expect((await desk(token)).status).toBe(401);
      expect((await desk(newDeviceKey())).status).toBe(401);
      // Removed in Settings → Phone: signed out.
      devices.length = 0;
      devices.push({ id: "other0000", hash: deviceKeyHash(newDeviceKey()), name: "Other", addedAt: "" });
      expect((await desk(key)).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("pairs the Android widget once, then answers everything it asks with its key alone", async () => {
    const token = newCompanionToken();
    const root = tempDir();
    // A build copied beside the page is not handed out: the widget is installed another way.
    fs.writeFileSync(path.join(root, "vibeforge-widget.apk"), "not served");
    const devices: CompanionDevice[] = [];
    const run = vi.fn(async () => undefined);
    const cancel = vi.fn();
    const sent: Array<{ ptyId: string; text: string }> = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root,
      icon: null,
      computer: () => "desktop",
      actions: actions({
        desk: () => ({ nudges: ["Keep going."], agents: [], engines: [], workspaces: [] }),
        plans: async () => ({ providers: [], checkedAt: "2026-11-25T00:00:00.000Z" }),
        send: async (input) => {
          sent.push({ ptyId: input.ptyId, text: input.text });
          return { working: false, ptyId: input.ptyId, runId: "r" };
        },
        orchestrator: {
          view: () => ({ turns: [{ id: "t1", from: "vibeforge", text: "", plan: "waiting", steps: [] }], running: [], thinking: false }),
          run,
          cancel,
        } as unknown as CompanionActions["orchestrator"],
      }),
      devices: {
        find: (key) => deviceFor(devices, key),
        count: () => devices.length,
        add: (name) => {
          const key = newDeviceKey();
          devices.push({ id: `w${devices.length}abcdef`, hash: deviceKeyHash(key), name, addedAt: "" });
          return key;
        },
      },
    });
    const base = `http://127.0.0.1:${server.port}`;
    const agent = "VibeForgeWidget/2.1.0 (Android 15; Pixel 9)";
    const get = (route: string, key: string, more: Record<string, string> = {}) =>
      fetch(`${base}${route}`, { headers: { Authorization: `Bearer ${key}`, "User-Agent": agent, ...more } });
    const post = (route: string, key: string, body: unknown) =>
      fetch(`${base}${route}`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "User-Agent": agent }, body: JSON.stringify(body) });
    try {
      // The setup screen: the address and the pairing code, once.
      const paired = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", "User-Agent": agent }, body: JSON.stringify({ token }) });
      expect(paired.status).toBe(200);
      const answer = (await paired.json()) as { ok: boolean; computer: string; key: string };
      expect(answer).toMatchObject({ ok: true, computer: "desktop" });
      expect(answer.key).toMatch(/^vfd_[0-9a-f]{48}$/);
      // Settings → Phone lists it by what it is, with Remove beside it.
      expect(devices.map((device) => device.name)).toEqual(["VibeForge widget (Pixel 9)"]);
      const key = answer.key;

      // What the widget reads: the desk, plan limits, the Orchestrator, and a session's screen.
      for (const route of ["/api/desk", "/api/plans", "/api/orchestrator", "/api/session?ptyId=p&runId="]) {
        expect((await get(route, key)).status, route).toBe(200);
        // The code it was paired with opens none of it now, nor does asking with nothing.
        expect((await get(route, token)).status, route).toBe(401);
        expect((await fetch(`${base}${route}`)).status, route).toBe(401);
      }
      // It polls with the ETag of its last answer, and is told nothing changed.
      const desk = await get("/api/desk", key);
      const etag = desk.headers.get("etag") ?? "";
      expect(etag).not.toBe("");
      expect((await get("/api/desk", key, { "If-None-Match": etag })).status).toBe(304);

      // What it does: a nudge to a session, and Go or Cancel on the plan waiting.
      expect((await post("/api/send", key, { ptyId: "p", runId: "", text: "Keep going.", force: false })).status).toBe(200);
      expect(sent).toEqual([{ ptyId: "p", text: "Keep going." }]);
      expect((await post("/api/orchestrator/go", key, { turnId: "t1" })).status).toBe(200);
      expect(run).toHaveBeenCalledWith("t1");
      expect((await post("/api/orchestrator/cancel", key, { turnId: "t1" })).status).toBe(200);
      expect(cancel).toHaveBeenCalledWith("t1");
      expect((await post("/api/orchestrator/go", token, { turnId: "t1" })).status).toBe(401);
      expect(run).toHaveBeenCalledTimes(1);

      // Nothing was added for the widget alone: no page, no feed, no download.
      for (const route of ["/widget", "/api/widget", "/vibeforge-widget.apk", "/js/widget.js"]) expect((await get(route, key)).status, route).toBe(404);

      // Removed in Settings → Phone: every request is refused, and the widget says to pair again.
      devices.length = 0;
      devices.push({ id: "other0000", hash: deviceKeyHash(newDeviceKey()), name: "Other", addedAt: "" });
      const removed = await get("/api/desk", key);
      expect(removed.status).toBe(401);
      expect(((await removed.json()) as { error: string }).error).not.toBe("");
      expect((await post("/api/send", key, { ptyId: "p", text: "Keep going." })).status).toBe(401);
      expect(sent).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("lets the widget keep the code as its key on a computer that hands out no keys", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions() });
    const base = `http://127.0.0.1:${server.port}`;
    try {
      const paired = await fetch(`${base}/api/pair`, { method: "POST", headers: { "User-Agent": "VibeForgeWidget/2.1.0 (Android 15; Pixel 9)" }, body: JSON.stringify({ token }) });
      expect(paired.status).toBe(200);
      expect(await paired.json()).not.toHaveProperty("key");
      expect((await fetch(`${base}/api/desk`, { headers: { Authorization: `Bearer ${token}` } })).status).toBe(200);
      // A wrong code is refused as wrong, not as a key that stopped working.
      expect((await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ token: newCompanionToken() }) })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("names a phone from its browser", () => {
    expect(deviceName("Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP3A) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36")).toBe("Android (Pixel 9)");
    expect(deviceName("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe("Firefox on Linux");
    expect(deviceName(undefined)).toBe("A browser");
  });
});

describe("a phone that shows more than one computer", () => {
  const desktop = "studio.tail1234.ts.net";
  const laptop = "https://laptop.tail1234.ts.net";

  it("lets the page of another machine on the same tailnet ask, and no other page", () => {
    expect(peerOrigin(laptop, desktop)).toBe(laptop);
    expect(peerOrigin("https://Laptop.tail1234.ts.net:8443", `${desktop}:443`)).toBe("https://laptop.tail1234.ts.net:8443");
    // A page opened on the computer itself, asking another local port (two copies of the app, side by side).
    expect(peerOrigin("http://127.0.0.1:4738", "127.0.0.1:4737")).toBe("http://127.0.0.1:4738");
    expect(peerOrigin("http://localhost:4738", "127.0.0.1:4737")).toBe("http://localhost:4738");
    for (const [origin, host] of [
      [undefined, desktop],
      ["", desktop],
      ["null", desktop],
      ["https://laptop.tail9999.ts.net", desktop],
      ["http://laptop.tail1234.ts.net", desktop],
      ["https://evil.example", desktop],
      ["https://laptop.tail1234.ts.net.evil.example", desktop],
      ["https://ts.net", desktop],
      ["http://127.0.0.1:4738", desktop],
      [laptop, "127.0.0.1:4737"],
      ["https://127.0.0.1:4738", "127.0.0.1:4737"],
      ["http://192.168.1.20:4737", "127.0.0.1:4737"],
    ] as const) {
      expect(peerOrigin(origin, host), `${origin} asking ${host}`).toBeNull();
    }
  });

  it("lets the page send requests to its own tailnet's machines only", () => {
    expect(connectSources(desktop)).toBe("'self' https://*.tail1234.ts.net:* wss://*.tail1234.ts.net:*");
    expect(connectSources("Studio.Tail1234.TS.NET:8443")).toBe("'self' https://*.tail1234.ts.net:* wss://*.tail1234.ts.net:*");
    expect(connectSources("127.0.0.1:4737")).toBe("'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*");
    expect(connectSources("localhost")).toBe("'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*");
    for (const host of [undefined, "", "evil.example", "ts.net"]) expect(connectSources(host), String(host)).toBe("'self'");
  });

  it("answers the other machine's page with the code, says no to a page from anywhere else, and never without the code", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: actions(), version: "2.21.0", computer: () => "Studio" });
    const code = { Authorization: `Bearer ${token}` };
    try {
      // What a browser asks first, before it sends the code from another machine's page.
      const first = await request(server.port, "/api/desk", { method: "OPTIONS", host: desktop, headers: { Origin: laptop, "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization" } });
      expect(first.status).toBe(204);
      expect(first.headers["access-control-allow-origin"]).toBe(laptop);
      expect(first.headers["access-control-allow-headers"]).toContain("Authorization");
      expect(first.headers["access-control-allow-headers"]).toContain("Content-Type");
      expect(first.headers["access-control-allow-methods"]).toBe("GET, POST");
      expect(first.headers["access-control-allow-credentials"]).toBeUndefined();
      for (const origin of ["https://laptop.tail9999.ts.net", "https://evil.example", "http://127.0.0.1:9000"]) {
        const refused = await request(server.port, "/api/desk", { method: "OPTIONS", host: desktop, headers: { Origin: origin, "Access-Control-Request-Method": "GET" } });
        expect(refused.status, origin).toBe(403);
        expect(refused.headers["access-control-allow-origin"], origin).toBeUndefined();
        // Asked anyway (as a plain request can be): answered, but a browser keeps the answer from that page.
        const read = await request(server.port, "/api/desk", { host: desktop, headers: { Origin: origin, ...code } });
        expect(read.headers["access-control-allow-origin"], origin).toBeUndefined();
      }
      const desk = await request(server.port, "/api/desk", { host: desktop, headers: { Origin: laptop, ...code } });
      expect(desk.status).toBe(200);
      expect(desk.headers["access-control-allow-origin"]).toBe(laptop);
      expect(desk.headers["access-control-expose-headers"]).toBe("ETag");
      expect(JSON.parse(desk.raw.toString("utf8"))).toMatchObject({ computer: "Studio", version: "2.21.0" });
      // A refusal can be read too, so the page can say the code no longer works.
      const wrong = await request(server.port, "/api/desk", { host: desktop, headers: { Origin: laptop, Authorization: `Bearer ${newCompanionToken()}` } });
      expect(wrong.status).toBe(401);
      expect(wrong.headers["access-control-allow-origin"]).toBe(laptop);
      const paired = await request(server.port, "/api/pair", { method: "POST", host: desktop, headers: { Origin: laptop, "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      expect(JSON.parse(paired.raw.toString("utf8"))).toEqual({ ok: true, computer: "Studio" });
      // The page's own files are for the computer they came from: nothing lets another page read them.
      const page = await request(server.port, "/", { host: desktop, headers: { Origin: laptop } });
      expect(page.headers["access-control-allow-origin"]).toBeUndefined();
      expect(page.headers["content-security-policy"]).toContain("connect-src 'self' https://*.tail1234.ts.net:* wss://*.tail1234.ts.net:*;");
      expect(page.raw.toString("utf8")).not.toContain("vibeforge-version");
      const tooBigPair = await request(server.port, "/api/pair", {
        method: "POST",
        host: desktop,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: "x".repeat(1200) }),
      });
      expect(tooBigPair.status).toBe(413);
      const local = await request(server.port, "/");
      expect(local.headers["content-security-policy"]).toContain("connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*;");
      const script = await request(server.port, "/app.js", { host: desktop });
      expect(script.raw.toString("utf8")).toBe(fs.readFileSync(path.join(import.meta.dirname, "../../companion/app.js"), "utf8"));
    } finally {
      await server.close();
    }
  });
});

describe("the phone page's own files", () => {
  const root = path.join(import.meta.dirname, "../../companion");

  /** app.js and every module it reaches through its imports, as paths under companion/. */
  function pageModules(): string[] {
    const seen = new Set<string>();
    const walk = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const text = fs.readFileSync(path.join(root, file), "utf8");
      for (const [, from] of text.matchAll(/^import [^"]* from "(\.[^"]+)";$/gm)) walk(path.posix.join(path.posix.dirname(file), from));
    };
    walk("app.js");
    return [...seen].sort();
  }

  it("serves app.js and each of its modules as a script under the page's CSP, and nothing else from js/", async () => {
    const modules = pageModules();
    // Every module in js/ is one the page loads: a file left out of the list below would break it.
    expect(modules.filter((file) => file !== "app.js")).toEqual(fs.readdirSync(path.join(root, "js")).map((name) => `js/${name}`).sort());
    const server = await startCompanionHttp({ port: 0, token: newCompanionToken(), root, icon: null, actions: actions() });
    const host = `localhost:${server.port}`;
    try {
      for (const file of modules) {
        const served = await ask(server.port, `/${file}`, host);
        expect(served.status, file).toBe(200);
        expect(served.headers["content-type"], file).toBe("text/javascript; charset=utf-8");
        expect(served.headers["content-security-policy"], file).toContain("script-src 'self'");
        expect(served.headers["cache-control"], file).toBe("no-store");
        expect(served.body, file).toBe(fs.readFileSync(path.join(root, file), "utf8"));
      }
      for (const route of ["/js/", "/js/missing.js", "/js/../app.js.map", "/companion/app.js"]) expect((await ask(server.port, route, host)).status, route).toBe(404);
      // The page asks for all of them at once, not one import after another.
      const html = (await ask(server.port, "/", host)).body;
      const preloaded = [...html.matchAll(/<link rel="modulepreload" href="\/([^"]+)" \/>/g)].map((found) => found[1]).sort();
      expect(preloaded).toEqual(modules.filter((file) => file !== "app.js"));
      expect(html).toContain('<script src="/app.js" type="module"></script>');
    } finally {
      await server.close();
    }
  });

  it("serves every PWA icon referenced by manifest.webmanifest and index.html, with both any and maskable variants", async () => {
    const server = await startCompanionHttp({
      port: 0,
      token: newCompanionToken(),
      root,
      icon: path.join(root, "icons", "icon-512.png"),
      actions: actions(),
    });
    try {
      const manifestRes = await request(server.port, "/manifest.webmanifest");
      expect(manifestRes.status).toBe(200);
      const manifest = JSON.parse(manifestRes.raw.toString("utf8")) as {
        id?: string;
        display?: string;
        launch_handler?: { client_mode?: string[] };
        icons: Array<{ src: string; sizes: string; type: string; purpose?: string }>;
      };
      expect(manifest.id).toBe("/");
      expect(manifest.display).toBe("fullscreen");
      expect(manifest.launch_handler?.client_mode).toContain("focus-existing");
      expect(manifest.icons.some((entry) => entry.purpose === "any" && entry.sizes === "512x512")).toBe(true);
      expect(manifest.icons.some((entry) => entry.purpose === "maskable" && entry.sizes === "512x512")).toBe(true);

      const html = (await request(server.port, "/")).raw.toString("utf8");
      const linked = [...html.matchAll(/<link rel="(?:icon|apple-touch-icon)" href="(\/[^"]+)"/g)].map((found) => found[1]);
      const routes = [...new Set([...manifest.icons.map((entry) => entry.src), ...linked, "/icon.png"])];
      expect(routes.length).toBeGreaterThanOrEqual(6);

      for (const route of routes) {
        const res = await request(server.port, route);
        expect(res.status, route).toBe(200);
        expect(res.headers["x-content-type-options"], route).toBe("nosniff");
        const expectedType = route.endsWith(".svg") ? "image/svg+xml" : "image/png";
        expect(res.headers["content-type"], route).toBe(expectedType);
        const diskPath = route === "/icon.png" ? path.join(root, "icons", "icon-512.png") : path.join(root, route.slice(1));
        expect(res.raw.equals(fs.readFileSync(diskPath)), route).toBe(true);
        if (route.endsWith(".png")) {
          // Valid PNG signature.
          expect(res.raw.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), route).toBe(true);
        }
      }
      // Unlisted files in icons/ are not served.
      for (const route of ["/icons/", "/icons/icon-maskable.svg", "/icons/missing.png"]) {
        expect((await request(server.port, route)).status, route).toBe(404);
      }
    } finally {
      await server.close();
    }
  });
});

/** A request to the page with the code, as the phone sends it, its answer read as raw bytes. */
function request(port: number, route: string, opts: { method?: string; headers?: Record<string, string>; body?: string; host?: string } = {}) {
  return new Promise<{ status: number; raw: Buffer; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: route, method: opts.method ?? "GET", headers: { Host: opts.host ?? `127.0.0.1:${port}`, ...opts.headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, raw: Buffer.concat(chunks), headers: res.headers }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("what the phone page sends over a slow link", () => {
  it("answers a read the phone already has with 304, and gzips a large one the phone takes gzipped", async () => {
    const token = newCompanionToken();
    let screen = "a".repeat(5000);
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.join(import.meta.dirname, "../../companion"),
      icon: null,
      version: "9.9.9",
      actions: actions({ session: async () => ({ ptyId: "p", runId: "r", title: "", detail: "", state: "waiting", changes: null, screen, canSend: true, stop: "end" }) }),
    });
    const auth = { Authorization: `Bearer ${token}` };
    try {
      const first = await request(server.port, "/api/session?ptyId=p&runId=r", { headers: { ...auth, "Accept-Encoding": "gzip, deflate, br" } });
      expect(first.status).toBe(200);
      expect(first.headers["content-encoding"]).toBe("gzip");
      expect(first.headers["cache-control"]).toBe("no-store");
      expect(first.headers.vary).toBe("Origin, Accept-Encoding");
      expect(first.raw.length).toBeLessThan(1000);
      expect(JSON.parse(zlib.gunzipSync(first.raw).toString("utf8")).screen).toBe(screen);
      const etag = String(first.headers.etag);
      expect(etag).toMatch(/^W\/"/);

      // Nothing new: no body at all.
      const same = await request(server.port, "/api/session?ptyId=p&runId=r", { headers: { ...auth, "If-None-Match": etag } });
      expect(same.status).toBe(304);
      expect(same.raw.length).toBe(0);
      // Something new: the whole answer, and its own tag. Without gzip asked for, plain.
      screen += "b";
      const changed = await request(server.port, "/api/session?ptyId=p&runId=r", { headers: { ...auth, "If-None-Match": etag } });
      expect(changed.status).toBe(200);
      expect(changed.headers["content-encoding"]).toBeUndefined();
      expect(changed.headers.etag).not.toBe(etag);
      expect(JSON.parse(changed.raw.toString("utf8")).screen).toBe(screen);
      // gzip refused with q=0, and a small answer, are sent plain.
      expect((await request(server.port, "/api/session?ptyId=p&runId=r", { headers: { ...auth, "Accept-Encoding": "gzip;q=0" } })).headers["content-encoding"]).toBeUndefined();
      const desk = await request(server.port, "/api/desk", { headers: { ...auth, "Accept-Encoding": "gzip" } });
      expect(desk.headers["content-encoding"]).toBeUndefined();
      // The desk says which version the computer runs, so a page from another one loads itself again.
      expect(JSON.parse(desk.raw.toString("utf8")).version).toBe("9.9.9");
      // A refusal is never a 304, whatever the phone sends.
      expect((await request(server.port, "/api/desk", { headers: { "If-None-Match": "*" } })).status).toBe(401);
    } finally {
      await server.close();
    }
  });

  it("types only plain words into a terminal: no control characters or paste markers from the phone", async () => {
    const token = newCompanionToken();
    const sent: string[] = [];
    const launched: string[] = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.join(import.meta.dirname, "../../companion"),
      icon: null,
      actions: actions({
        send: async (input) => {
          sent.push(input.text);
          return { working: false, ptyId: "p", runId: "r" };
        },
        launch: async (input) => {
          launched.push(input.prompt);
          return { ptyId: "p", runId: "r" };
        },
      }),
    });
    const post = (route: string, body: unknown) => request(server.port, route, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      // A paste marker hidden inside another would come back whole after one pass, and end the paste early.
      expect((await post("/api/send", { ptyId: "p", runId: "r", text: "fix it\x1b[20\x1b[201~1~\x03\rrm -rf ~\x07\tnow" })).status).toBe(200);
      // What is left of the marker is plain text: no ESC, so nothing a terminal reads as one.
      expect(sent).toEqual(["fix it[201~\nrm -rf ~\tnow"]);
      await post("/api/launch", { workspaceId: "w", engineId: "claude", prompt: "\x1b[2Jhello\x7f" });
      expect(launched).toEqual(["[2Jhello"]);
      // Only control characters is nothing to send.
      expect((await post("/api/send", { ptyId: "p", runId: "r", text: "\x03\x04" })).status).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("presses only the keys it knows in a session's terminal, never bytes the phone made up", async () => {
    const token = newCompanionToken();
    const pressed: Array<{ ptyId: string; key: string }> = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: path.join(import.meta.dirname, "../../companion"),
      icon: null,
      actions: actions({
        key: async (input) => {
          pressed.push(input);
        },
      }),
    });
    const post = (route: string, body: unknown) => request(server.port, route, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
    try {
      expect((await post("/api/key", { ptyId: "p", key: "2" })).status).toBe(200);
      expect((await post("/api/key", { ptyId: "p", key: "enter" })).status).toBe(200);
      for (const key of ["\x1b[A", "\r", "0", "10", "rm -rf ~\r", "toString", "__proto__", null, 3]) expect((await post("/api/key", { ptyId: "p", key })).status, String(key)).toBe(400);
      expect((await post("/api/key", { key: "1" })).status).toBe(400);
      expect(pressed).toEqual([
        { ptyId: "p", key: "2" },
        { ptyId: "p", key: "enter" },
      ]);
      // Unpaired, nothing is pressed.
      const stranger = await request(server.port, "/api/key", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ptyId: "p", key: "1" }) });
      expect(stranger.status).toBe(401);
      expect(pressed).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("counts what reached it through a tailnet name without Tailscale's sign-in header (Funnel), and refuses none of it", async () => {
    const token = newCompanionToken();
    const createSpy = vi.spyOn(http, "createServer");
    const server = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: actions() });
    const rawServer = createSpy.mock.results.at(-1)?.value as http.Server | undefined;
    // Long enough for 15 minutes of speech from the phone on a slow mobile link.
    expect(rawServer?.requestTimeout).toBe(10 * 60_000);
    expect(rawServer?.headersTimeout).toBe(15_000);
    expect(rawServer?.maxConnections).toBe(64);
    createSpy.mockRestore();
    try {
      expect((await request(server.port, "/", { host: "studio.tail1234.ts.net", headers: { "Tailscale-User-Login": "me@example.com" } })).status).toBe(200);
      expect((await request(server.port, "/", { host: `127.0.0.1:${server.port}` })).status).toBe(200);
      expect(server.unsigned()).toBe(0);
      expect((await request(server.port, "/", { host: "studio.tail1234.ts.net" })).status).toBe(200);
      expect((await request(server.port, "/api/text", { host: "studio.tail1234.ts.net." })).status).toBe(200);
      expect(server.unsigned()).toBe(2);
    } finally {
      await server.close();
    }
  });

  it("refuses everything Tailscale marks as coming through Funnel, the page itself included", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: path.join(import.meta.dirname, "../../companion"), icon: null, actions: actions() });
    try {
      const funnel = { host: "studio.tail1234.ts.net", headers: { "Tailscale-Funnel-Request": "?1" } };
      expect((await request(server.port, "/", funnel)).status).toBe(403);
      expect((await request(server.port, "/api/desk", { ...funnel, headers: { ...funnel.headers, Authorization: `Bearer ${token}` } })).status).toBe(403);
      expect(server.unsigned()).toBe(2);
      // The same machine through Serve, from the tailnet, is still answered.
      expect((await request(server.port, "/", { host: "studio.tail1234.ts.net", headers: { "Tailscale-User-Login": "me@example.com" } })).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("tries the port again while the page is on and something else holds it", async () => {
    const port = await freePort();
    const holder = net.createServer();
    await new Promise<void>((resolve) => holder.listen(port, "127.0.0.1", resolve));
    const settings = { companion: { enabled: true, port, token: newCompanionToken(), nudges: [] }, language: "en" };
    const wire = {
      service: { getSettings: () => settings, saveSettings: () => undefined },
      supervisor: {},
      root: tempDir(),
      icon: null,
      log: () => undefined,
      plans: async () => null,
      hear: async () => ({ text: "", empty: "short", seconds: 0 }),
      canHear: () => false,
    } as unknown as CompanionWire;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await syncCompanion(wire);
      expect(companionStatus()).toMatchObject({ listening: false });
      expect(companionStatus().error).toBeTruthy();
      await new Promise<void>((resolve) => holder.close(() => resolve()));
      await vi.advanceTimersByTimeAsync(LISTEN_RETRY_MS);
      // The retry runs through the same queue as every other change.
      vi.useRealTimers();
      await syncCompanion(wire);
      expect(companionStatus()).toMatchObject({ listening: true, url: `http://127.0.0.1:${port}`, error: null });
    } finally {
      vi.useRealTimers();
      holder.close();
      await stopCompanion();
    }
  });

  it("switches the whole module set to the cached copy as soon as any module falls back", async () => {
    const vm = await import("node:vm");
    const sw = fs.readFileSync(path.join(import.meta.dirname, "../../companion/sw.js"), "utf8");
    const store = new Map<string, { ok: boolean; status: number; body: string; clone(): unknown }>([
      ["https://studio.ts.net/js/api.js", { ok: true, status: 200, body: "cached api", clone() { return this; } }],
      ["https://studio.ts.net/js/desk.js", { ok: true, status: 200, body: "cached desk", clone() { return this; } }],
    ]);
    const handlers: Record<string, (e: unknown) => void> = {};
    const fetched: string[] = [];
    const fetchMock = async (req: { url: string }) => {
      fetched.push(req.url);
      if (req.url.endsWith("/js/api.js")) return { ok: false, status: 503 };
      return { ok: true, status: 200, body: `live ${req.url}`, clone() { return this; } };
    };
    const context = {
      URL,
      AbortController,
      Date,
      setTimeout,
      clearTimeout,
      fetch: fetchMock,
      caches: {
        open: async () => ({
          match: async (req: { url: string }) => store.get(req.url),
          put: async (req: { url: string }, res: { ok: boolean; status: number; body: string; clone(): unknown }) => { store.set(req.url, res); },
        }),
      },
      self: {
        location: { origin: "https://studio.ts.net" },
        skipWaiting: () => Promise.resolve(),
        clients: { claim: () => Promise.resolve(), matchAll: async () => [], openWindow: async () => null },
        addEventListener: (name: string, fn: (e: unknown) => void) => { handlers[name] = fn; },
      },
    };
    vm.runInNewContext(sw, context);
    const ask = (url: string, mode = "cors") =>
      new Promise<{ body: string }>((resolve) => {
        handlers.fetch({
          request: { method: "GET", mode, url },
          respondWith: (p: Promise<{ body: string }>) => p.then(resolve),
        });
      });

    expect((await ask("https://studio.ts.net/", "navigate")).body).toContain("live ");
    // api.js hits 503 and falls back to the cached copy; desk.js next must stay on cached without hitting network.
    expect((await ask("https://studio.ts.net/js/api.js")).body).toBe("cached api");
    expect((await ask("https://studio.ts.net/js/desk.js")).body).toBe("cached desk");
    expect(fetched).toEqual(["https://studio.ts.net/", "https://studio.ts.net/js/api.js"]);

    // A fresh navigation from the live computer resets copyUntil so modules load from the network again.
    expect((await ask("https://studio.ts.net/", "navigate")).body).toContain("live ");
    expect((await ask("https://studio.ts.net/js/desk.js")).body).toBe("live https://studio.ts.net/js/desk.js");
  });

  // Audit L-44: one page load never mixes the computer's files with the phone's older copy.
  it("keeps each page's modules from where the page came from, and opens a live page again whole from the copy", async () => {
    const vm = await import("node:vm");
    const sw = fs.readFileSync(path.join(import.meta.dirname, "../../companion/sw.js"), "utf8");
    type Res = { ok: boolean; status: number; body: string; clone(): unknown };
    const res = (body: string, status = 200): Res => ({ ok: status < 400, status, body, clone() { return this; } });
    const store = new Map<string, Res>([
      ["https://studio.ts.net/", res("cached page")],
      ["https://studio.ts.net/js/api.js", res("cached api")],
      ["https://studio.ts.net/js/desk.js", res("cached desk")],
    ]);
    const handlers: Record<string, (e: unknown) => void> = {};
    const fetched: string[] = [];
    let down = false;
    const reopened: string[] = [];
    const context = {
      URL,
      AbortController,
      Date,
      Response,
      setTimeout,
      clearTimeout,
      fetch: async (req: { url: string }) => {
        fetched.push(req.url);
        return down && req.url.endsWith(".js") ? res("bad gateway", 502) : res(`live ${req.url}`);
      },
      caches: {
        open: async () => ({
          match: async (req: { url: string }) => store.get(req.url),
          put: async (req: { url: string }, value: Res) => { store.set(req.url, value); },
          delete: async (req: { url: string }) => store.delete(req.url),
        }),
      },
      self: {
        location: { origin: "https://studio.ts.net" },
        skipWaiting: () => Promise.resolve(),
        clients: {
          claim: () => Promise.resolve(),
          matchAll: async () => [],
          openWindow: async () => null,
          get: async (id: string) => ({ url: "https://studio.ts.net/", navigate: async () => { reopened.push(id); } }),
        },
        addEventListener: (name: string, fn: (e: unknown) => void) => { handlers[name] = fn; },
      },
    };
    vm.runInNewContext(sw, context);
    const ask = (url: string, client: string, mode = "cors") =>
      new Promise<{ body: string; status: number }>((resolve) => {
        handlers.fetch({
          request: { method: "GET", mode, url },
          ...(mode === "navigate" ? { resultingClientId: client, clientId: "" } : { clientId: client }),
          respondWith: (p: Promise<{ body: string; status: number }>) => p.then(resolve),
        });
      });

    // The page comes from the computer; the computer stops answering before its modules.
    expect((await ask("https://studio.ts.net/", "c1", "navigate")).body).toBe("live https://studio.ts.net/");
    down = true;
    const api = await ask("https://studio.ts.net/js/api.js", "c1");
    // Not the older copy under the newer page: that page opens again instead, and the copy gets
    // back the page this load had replaced in it.
    expect(api.status).toBe(502);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reopened).toEqual(["c1"]);
    expect(store.get("https://studio.ts.net/")?.body).toBe("cached page");

    // Opened again, it comes whole from the copy, page and modules, without waiting on the computer.
    fetched.length = 0;
    expect((await ask("https://studio.ts.net/", "c2", "navigate")).body).toBe("cached page");
    expect((await ask("https://studio.ts.net/js/api.js", "c2")).body).toBe("cached api");
    expect((await ask("https://studio.ts.net/js/desk.js", "c2")).body).toBe("cached desk");
    expect(fetched).toEqual([]);

    // The computer is back: a new page loads live, while the open one keeps to its copy.
    down = false;
    expect((await ask("https://studio.ts.net/", "c3", "navigate")).body).toBe("live https://studio.ts.net/");
    expect((await ask("https://studio.ts.net/js/desk.js", "c3")).body).toBe("live https://studio.ts.net/js/desk.js");
    expect((await ask("https://studio.ts.net/js/api.js", "c2")).body).toBe("cached api");
  });

  it("rejects origins with credentials/paths in peerOrigin and rate-limits repeated failed /api/pair attempts", async () => {
    const { peerOrigin } = await import("../../src/core/companion-http.js");
    expect(peerOrigin("http://evil@127.0.0.1:4318", "127.0.0.1:4318")).toBeNull();
    expect(peerOrigin("http://127.0.0.1:9999/path", "127.0.0.1:4318")).toBeNull();
    expect(peerOrigin("http://127.0.0.1:9999", "127.0.0.1:4318")).toBe("http://127.0.0.1:9999");

    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: fs.mkdtempSync(path.join(os.tmpdir(), "vf-comp-")),
      icon: null,
      actions: actions({ hear: async () => ({ text: "", empty: "nothing" }) }),
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      for (let i = 0; i < 12; i++) {
        const res = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ token: "wrong" }) });
        expect(res.status).toBe(401);
      }
      const blocked = await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ token: "wrong" }) });
      expect(blocked.status).toBe(429);
    } finally {
      await server.close();
    }
  });

  it("answers a body of JSON null as an invalid request, before pairing and after", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions() });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const unpaired = await fetch(`${base}/api/pair`, { method: "POST", body: "null" });
      expect(unpaired.status).toBe(400);
      const paired = await fetch(`${base}/api/send`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: "null" });
      expect(paired.status).toBe(400);
      // The phone's own sentence, not a JavaScript error message.
      expect(((await paired.json()) as { error: string }).error).not.toMatch(/properties of null/);
    } finally {
      await server.close();
    }
  });

  it("accepts image attachments on /api/orchestrator/ask and serves /api/orchestrator/image", async () => {
    const TINY_PNG = "data:image/png;base64," + Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
    const asked: Array<{ text: string; images?: string[] }> = [];
    const token = newCompanionToken();
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      actions: actions({
        orchestrator: {
          ask: (words, images) => {
            asked.push({ text: words, images });
          },
          imageData: (name) => (name === "img-1.png" ? TINY_PNG : null),
        } as CompanionActions["orchestrator"],
      }),
    });
    try {
      const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const base = `http://127.0.0.1:${server.port}`;

      const okRes = await fetch(`${base}/api/orchestrator/ask`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "", images: [TINY_PNG] }),
      });
      expect(okRes.status).toBe(200);
      expect(asked).toEqual([{ text: "", images: [TINY_PNG] }]);

      const badRes = await fetch(`${base}/api/orchestrator/ask`, {
        method: "POST",
        headers,
        body: JSON.stringify({ text: "hi", images: ["not-an-image"] }),
      });
      expect(badRes.status).toBe(400);

      const imgRes = await fetch(`${base}/api/orchestrator/image?name=img-1.png`, { headers });
      expect(imgRes.status).toBe(200);
      expect(await imgRes.json()).toEqual({ dataUrl: TINY_PNG });

      const missRes = await fetch(`${base}/api/orchestrator/image?name=../secret.png`, { headers });
      expect(missRes.status).toBe(404);
    } finally {
      await server.close();
    }
  });
});

/** A request whose body arrives in two parts: `between` runs after the first has reached the server. */
function slowPost(port: number, route: string, headers: Record<string, string>, first: string, rest: string, between: () => void, gapMs = 80) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: route, method: "POST", headers: { Host: `127.0.0.1:${port}`, "Content-Length": String(Buffer.byteLength(first + rest)), ...headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.write(first);
    setTimeout(() => {
      between();
      req.end(rest);
    }, gapMs);
  });
}

describe("pairing, and requests still arriving when something changes (audit L-17, L-18, L-19)", () => {
  it("writes one audit line a minute for wrong pairing codes, not one each, and the rest when the page stops", async () => {
    const token = newCompanionToken();
    const audit: Array<{ action: string; outcome: string; summary: string }> = [];
    const server = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions(), onAudit: (event) => audit.push(event) });
    const base = `http://127.0.0.1:${server.port}`;
    const statuses: number[] = [];
    try {
      for (let i = 0; i < 40; i++) statuses.push((await fetch(`${base}/api/pair`, { method: "POST", body: JSON.stringify({ token: "wrong" }) })).status);
      expect(statuses.filter((status) => status === 401)).toHaveLength(12);
      expect(statuses.filter((status) => status === 429)).toHaveLength(28);
      // The first is written at once; the other 39 wait for the minute to end.
      expect(audit).toEqual([{ category: "phone", action: "pair", outcome: "failed", summary: "Phone pairing failed (wrong code)." }]);
    } finally {
      await server.close();
    }
    expect(audit).toHaveLength(2);
    expect(audit[1]).toMatchObject({ action: "pair", outcome: "denied", summary: "Phone pairing failed: 11 wrong codes, 28 attempts rate-limited in the last minute." });
  });

  it("counts wrong codes per tailnet person behind Tailscale Serve, so one person's guesses don't shut out another", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions() });
    const desktop = "studio.tail1234.ts.net";
    const pair = (code: string, headers: Record<string, string>, host = desktop) =>
      request(server.port, "/api/pair", { method: "POST", host, headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify({ token: code }) });
    try {
      for (let i = 0; i < 12; i++) expect((await pair("wrong", { "Tailscale-User-Login": "mallory@example.com" })).status).toBe(401);
      expect((await pair("wrong", { "Tailscale-User-Login": "mallory@example.com" })).status).toBe(429);
      // Everyone behind Serve comes from 127.0.0.1, yet another person still pairs.
      expect((await pair(token, { "Tailscale-User-Login": "alice@example.com" })).status).toBe(200);
      // Without a tailnet name the header counts for nothing: the address is what's limited.
      for (let i = 0; i < 12; i++) expect((await pair("wrong", { "Tailscale-User-Login": `fake${i}@example.com` }, `127.0.0.1:${server.port}`)).status).toBe(401);
      expect((await pair("wrong", { "Tailscale-User-Login": "fake99@example.com" }, `127.0.0.1:${server.port}`)).status).toBe(429);
    } finally {
      await server.close();
    }
  });

  it("gives up on a pairing body that never finishes arriving", async () => {
    const token = newCompanionToken();
    const server = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions(), pairBodyMs: 150 });
    try {
      const reply = await within(
        3000,
        new Promise<{ head: string; closed: boolean }>((resolve, reject) => {
          const socket = net.connect(server.port, "127.0.0.1", () => {
            socket.write(`POST /api/pair HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Type: application/json\r\nContent-Length: 60\r\n\r\n{"token":"vf_`);
          });
          let head = "";
          socket.on("data", (data) => {
            head += String(data);
          });
          socket.on("close", () => resolve({ head: head.split("\r\n")[0] ?? "", closed: true }));
          socket.on("error", reject);
        }),
      );
      expect(reply).toEqual({ head: "HTTP/1.1 408 Request Timeout", closed: true });
    } finally {
      await server.close();
    }
  });

  it("asks again after a slow body whether VibeForge locked, the phone went read-only or was removed", async () => {
    const token = newCompanionToken();
    let paused = false;
    let readOnly = false;
    const key = newDeviceKey();
    const devices: CompanionDevice[] = [{ id: "phone1abcd", hash: deviceKeyHash(key), name: "iPhone", addedAt: "" }];
    const sent: string[] = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      paused: () => paused,
      readOnly: () => readOnly,
      devices: { find: (given) => deviceFor(devices, given), count: () => devices.length, add: () => newDeviceKey(), has: (id) => devices.some((device) => device.id === id) },
      actions: actions({
        send: async (input) => {
          sent.push(input.text);
          return { working: false, ptyId: "p", runId: "r" };
        },
      }),
    });
    const headers = { Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ ptyId: "p", text: "rm -rf build" });
    const half = Math.floor(body.length / 2);
    try {
      expect((await slowPost(server.port, "/api/send", headers, body.slice(0, half), body.slice(half), () => undefined)).status).toBe(200);
      expect(sent).toEqual(["rm -rf build"]);

      const locked = await slowPost(server.port, "/api/send", headers, body.slice(0, half), body.slice(half), () => {
        paused = true;
      });
      expect(locked.status).toBe(423);
      paused = false;

      const watching = await slowPost(server.port, "/api/send", headers, body.slice(0, half), body.slice(half), () => {
        readOnly = true;
      });
      expect(watching.status).toBe(403);
      readOnly = false;

      const removed = await slowPost(server.port, "/api/send", headers, body.slice(0, half), body.slice(half), () => {
        devices.length = 0;
      });
      expect(removed.status).toBe(401);
      // None of the three reached the terminal.
      expect(sent).toEqual(["rm -rf build"]);
    } finally {
      await server.close();
    }
  });

  it("takes a reply to a CLI's question only while the phone may act, and writes down that it did, not its words", async () => {
    const token = newCompanionToken();
    let paused = false;
    let readOnly = false;
    const audit: Array<{ action: string; outcome: string }> = [];
    const taken: string[][] = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      paused: () => paused,
      readOnly: () => readOnly,
      onAudit: (event) => audit.push(event),
      actions: actions({ orchestrator: { answer: async (...args) => void taken.push(args), dismiss: async (...args) => void taken.push(args) } as CompanionActions["orchestrator"] }),
    });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const body = JSON.stringify({ questionId: "q1", text: "Use the test port." });
    const half = Math.floor(body.length / 2);
    const press = async (action: "answer" | "dismiss", between: () => void = () => undefined) => (await slowPost(server.port, `/api/orchestrator/${action}`, headers, body.slice(0, half), body.slice(half), between)).status;
    try {
      expect(await press("answer")).toBe(200);
      expect(await press("dismiss")).toBe(200);
      for (const action of ["answer", "dismiss"] as const) {
        // Changed while the reply was still arriving, and before it was sent.
        expect(await press(action, () => (readOnly = true))).toBe(403);
        expect(await press(action)).toBe(403);
        readOnly = false;
        expect(await press(action, () => (paused = true))).toBe(423);
        expect(await press(action)).toBe(423);
        paused = false;
      }
      expect(taken).toEqual([["q1", "Use the test port."], ["q1"]]);
      expect(audit.filter((event) => event.outcome === "ok").map((event) => event.action)).toEqual(["orchestrator.answer", "orchestrator.dismiss"]);
      expect(JSON.stringify(audit)).not.toContain("test port");
    } finally {
      await server.close();
    }
  });

  it("tells the person each time a device pairs, and names the oldest one signed out at 20", async () => {
    const port = await freePort();
    const token = newCompanionToken();
    const existing: CompanionDevice[] = Array.from({ length: 20 }, (_, i) => ({ id: `old${i}abcdef`, hash: deviceKeyHash(newDeviceKey()), name: `Phone ${i}`, addedAt: "" }));
    let settings = { companion: { enabled: true, port, token, nudges: [], devices: existing }, language: "en", sync: { name: "Studio" } };
    const paired = vi.fn();
    const wire = {
      service: {
        getSettings: () => settings,
        saveSettings: (patch: { companion: Partial<typeof settings.companion> }) => {
          settings = { ...settings, companion: { ...settings.companion, ...patch.companion } };
        },
      },
      supervisor: {},
      root: tempDir(),
      icon: null,
      log: () => undefined,
      plans: async () => null,
      hear: async () => ({ text: "", empty: "short", seconds: 0 }),
      canHear: () => false,
      paired,
    } as unknown as CompanionWire;
    try {
      await within(2000, syncCompanion(wire));
      const reply = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }, body: JSON.stringify({ token }) });
      expect(reply.status).toBe(200);
      expect(paired).toHaveBeenCalledExactlyOnceWith("iPhone", ["Phone 0"]);
      expect(settings.companion.devices).toHaveLength(20);
      expect(settings.companion.devices.map((device) => device.name)).not.toContain("Phone 0");
    } finally {
      await stopCompanion();
    }
  });
});
