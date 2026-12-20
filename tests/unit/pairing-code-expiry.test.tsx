// Pairing codes expire (Settings → Security & privacy, off by default): a new phone or desktop pairs
// only within five minutes of the code being made, or of the switch being turned on. Devices already
// paired keep their keys. Audit L-19.
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { companionStatus, stopCompanion, syncCompanion, type CompanionWire } from "../../electron/companion.js";
import { deviceKeyHash, newCompanionToken, newDeviceKey } from "../../src/core/companion.js";
import { pairingSummary, startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import { defaultSettings } from "../../src/core/store/config.js";
import type { AuditEvent } from "../../src/shared/security.js";
import { defaultSecuritySettings, normalizeSecuritySettings, PAIRING_CODE_MS } from "../../src/shared/security.js";
import { codeTimeLeft, CompanionCard, PairingCodeClock } from "../../src/ui/components/CompanionCard.js";
import { en } from "../../src/ui/i18n/en.js";
import { StaticPrivacyProvider } from "../../src/ui/privacy.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";
import { StepUpProvider } from "../../src/ui/step-up.js";
import { setup } from "./fixtures/service-harness.js";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-20T10:00:00.000Z");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-code-expiry-"));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function actions(): CompanionActions {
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
  };
}

/** A service on a clock the test moves. */
function clocked(opts: { configRoot?: string; dataRoot?: string } = {}) {
  let now = T0;
  const ctx = setup({ ...opts, now: () => new Date(now) });
  return { ...ctx, at: (ms: number) => (now = ms) };
}

const pair = (port: number, token: string) =>
  fetch(`http://127.0.0.1:${port}/api/pair`, { method: "POST", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)" }, body: JSON.stringify({ token }) });

describe("pairing codes that expire, kept by the service", () => {
  it("is off by default, and a settings file from before it reads as off: an old code goes on pairing", () => {
    expect(defaultSecuritySettings().companionCodeExpires).toBe(false);
    expect(normalizeSecuritySettings({ lockEnabled: true, companionReadOnly: true }).companionCodeExpires).toBe(false);
    const h = clocked();
    h.svc.saveSettings({ companion: { enabled: true } });
    h.at(T0 + 24 * 60 * MINUTE);
    expect(h.svc.pairingCodeExpiresAt()).toBeNull();
    expect(h.svc.pairingCodeExpired()).toBe(false);
  });

  it("on, gives the code five minutes from when it was made or the switch turned on, whichever is later", () => {
    const h = clocked();
    h.svc.saveSettings({ companion: { enabled: true } });
    // Turned on ten minutes after the code was made: the five minutes start now.
    h.at(T0 + 10 * MINUTE);
    h.svc.saveSettings({ security: { companionCodeExpires: true } });
    expect(h.svc.pairingCodeExpiresAt()).toBe(T0 + 10 * MINUTE + PAIRING_CODE_MS);
    h.at(T0 + 15 * MINUTE - 1);
    expect(h.svc.pairingCodeExpired()).toBe(false);
    h.at(T0 + 15 * MINUTE);
    expect(h.svc.pairingCodeExpired()).toBe(true);
    // Saving it on again, or anything else, doesn't start them over.
    h.svc.saveSettings({ security: { companionCodeExpires: true, companionReadOnly: true } });
    h.svc.saveSettings({ companion: { nudges: ["Keep going."] } });
    expect(h.svc.pairingCodeExpired()).toBe(true);
    // A new code does.
    h.at(T0 + 20 * MINUTE);
    h.svc.saveSettings({ companion: { token: "" } });
    expect(h.svc.pairingCodeExpiresAt()).toBe(T0 + 25 * MINUTE);
    expect(h.svc.pairingCodeExpired()).toBe(false);
    // Off, it never expires; on again, it has five minutes from then.
    h.at(T0 + 40 * MINUTE);
    h.svc.saveSettings({ security: { companionCodeExpires: false } });
    expect(h.svc.pairingCodeExpired()).toBe(false);
    h.svc.saveSettings({ security: { companionCodeExpires: true } });
    expect(h.svc.pairingCodeExpiresAt()).toBe(T0 + 45 * MINUTE);
  });

  it("counts a code from before a restart as expired until a new one is made", () => {
    const first = clocked();
    first.svc.saveSettings({ companion: { enabled: true }, security: { companionCodeExpires: true } });
    expect(first.svc.pairingCodeExpired()).toBe(false);
    const again = clocked({ configRoot: first.configRoot, dataRoot: first.dataRoot });
    expect(again.svc.getSettings().security.companionCodeExpires).toBe(true);
    expect(again.svc.pairingCodeExpired()).toBe(true);
    again.svc.saveSettings({ companion: { token: "" } });
    expect(again.svc.pairingCodeExpired()).toBe(false);
  });
});

describe("the phone page with an expired code", () => {
  it("refuses pairing plainly, without counting it as a guess, and writes it down once a minute", async () => {
    const token = newCompanionToken();
    let expired = false;
    const audit: Array<Omit<AuditEvent, "id" | "at">> = [];
    const server = await startCompanionHttp({ port: 0, token, root: tempDir(), icon: null, actions: actions(), codeExpired: () => expired, onAudit: (event) => audit.push(event) });
    try {
      expired = true;
      const replies = [];
      for (let i = 0; i < 15; i += 1) replies.push(await pair(server.port, token));
      // Never "too many wrong codes": the right code, only late.
      expect(replies.map((reply) => reply.status)).toEqual(Array(15).fill(410));
      expect(((await replies[0].json()) as { error: string }).error).toBe(en["phone.error.codeExpired"]);
      // The wrong-code limit is untouched, so a wrong code is still just wrong.
      expect((await pair(server.port, `${token}x`)).status).toBe(401);
      expect(audit).toEqual([{ category: "phone", action: "pair", outcome: "denied", summary: "Phone pairing refused: the pairing code had expired." }]);
      // A new code (or the switch off) and it pairs again.
      expired = false;
      expect((await pair(server.port, token)).status).toBe(200);
    } finally {
      await server.close();
    }
    // The rest of the minute's, together, when the page stops (after the pairing that worked).
    expect(audit.map((event) => event.outcome)).toEqual(["denied", "ok", "denied"]);
    expect(audit.at(-1)).toMatchObject({ summary: "Phone pairing failed: 1 wrong code, 14 expired codes in the last minute." });
    expect(pairingSummary(0, 2, 1)).toBe("Phone pairing failed: 1 expired code, 2 attempts rate-limited in the last minute.");
  });

  it("doesn't open the page with the code as a key once it has expired, and paired devices keep theirs", async () => {
    const token = newCompanionToken();
    const key = newDeviceKey();
    let expired = false;
    let devices: Array<{ id: string; hash: string; name: string; addedAt: string }> = [];
    const server = await startCompanionHttp({
      port: 0,
      token,
      root: tempDir(),
      icon: null,
      actions: actions(),
      codeExpired: () => expired,
      devices: {
        find: (given) => devices.find((device) => device.hash === deviceKeyHash(given)) ?? null,
        count: () => devices.length,
        add: () => key,
      },
    });
    const desk = (bearer: string) => fetch(`http://127.0.0.1:${server.port}/api/desk`, { headers: { Authorization: `Bearer ${bearer}` } });
    try {
      // No device paired yet: the code itself opens the page (phones from before keys), until it expires.
      expect((await desk(token)).status).toBe(200);
      expired = true;
      expect((await desk(token)).status).toBe(401);
      // A paired device's own key is never touched.
      devices = [{ id: "a1b2c3", hash: deviceKeyHash(key), name: "iPhone", addedAt: "" }];
      expect((await desk(key)).status).toBe(200);
    } finally {
      await server.close();
    }
  });

  it("follows the service's clock through Settings: the page refuses once five minutes pass, and says when", async () => {
    const h = clocked();
    const port = await freePort();
    h.svc.saveSettings({ companion: { enabled: true, port }, security: { companionCodeExpires: true } });
    const token = h.svc.getSettings().companion.token;
    const wire = {
      service: h.svc,
      supervisor: {},
      root: tempDir(),
      icon: null,
      log: () => undefined,
      plans: async () => null,
      hear: async () => ({ text: "", empty: "short", seconds: 0 }),
      canHear: () => false,
    } as unknown as CompanionWire;
    try {
      await syncCompanion(wire);
      expect(companionStatus()).toMatchObject({ listening: true, codeExpiresAt: T0 + PAIRING_CODE_MS });
      h.at(T0 + 4 * MINUTE);
      const paired = await pair(port, token);
      expect(paired.status).toBe(200);
      const firstKey = ((await paired.json()) as { key: string }).key;
      h.at(T0 + 5 * MINUTE);
      expect((await pair(port, token)).status).toBe(410);
      expect(h.svc.getSettings().companion.devices).toHaveLength(1);
      // The device paired at 4 minutes keeps its key after the code expires.
      const desk = (bearer: string) => fetch(`http://127.0.0.1:${port}/api/desk`, { headers: { Authorization: `Bearer ${bearer}` } });
      expect((await desk(firstKey)).status).toBe(200);
      // Pair another device: the same code, five more minutes, nobody signed out.
      h.at(T0 + 9 * MINUTE);
      expect(h.svc.pairingCodeRenew()).toBe(T0 + 14 * MINUTE);
      expect(companionStatus().codeExpiresAt).toBe(T0 + 14 * MINUTE);
      expect(h.svc.getSettings().companion.token).toBe(token);
      expect((await pair(port, token)).status).toBe(200);
      expect(h.svc.getSettings().companion.devices).toHaveLength(2);
      expect((await desk(firstKey)).status).toBe(200);
      h.at(T0 + 14 * MINUTE);
      expect((await pair(port, token)).status).toBe(410);
      h.svc.saveSettings({ security: { companionCodeExpires: false } });
      await syncCompanion(wire);
      expect(companionStatus().codeExpiresAt).toBeNull();
      // Off, there is nothing to renew.
      expect(() => h.svc.pairingCodeRenew()).toThrow(/don't expire/);
      expect((await pair(port, token)).status).toBe(200);
    } finally {
      await stopCompanion();
    }
  });
});

function wrap(node: React.ReactNode) {
  return (
    <NavProvider>
      <ToastProvider>
        <ConfirmProvider>
          <StaticPrivacyProvider active={false}>
            <StepUpProvider>{node}</StepUpProvider>
          </StaticPrivacyProvider>
        </ConfirmProvider>
      </ToastProvider>
    </NavProvider>
  );
}

describe("Settings → Phone & remote's countdown", () => {
  it("says how long the code has left, then that it has expired", () => {
    expect(codeTimeLeft(252_000)).toBe("4:12");
    expect(codeTimeLeft(PAIRING_CODE_MS)).toBe("5:00");
    expect(codeTimeLeft(1)).toBe("0:01");
    expect(renderToStaticMarkup(wrap(<PairingCodeClock expiresAt={T0 + 252_000} now={T0} />))).toContain("Expires in 4:12");
    expect(renderToStaticMarkup(wrap(<PairingCodeClock expiresAt={T0} now={T0} />))).toContain(en["companion.codeExpired"]);
  });

  it("shows it under the code only while the switch is on", () => {
    const settings = defaultSettings();
    settings.companion = { ...settings.companion, enabled: true, token: newCompanionToken() };
    const card = (codeExpiresAt: number | null | undefined) =>
      renderToStaticMarkup(
        wrap(<CompanionCard initialSettings={settings} initialStatus={{ listening: true, url: "http://127.0.0.1:4737", error: null, ...(codeExpiresAt === undefined ? {} : { codeExpiresAt }) }} />),
      );
    expect(card(Date.now() + PAIRING_CODE_MS)).toMatch(/Expires in [45]:\d\d/);
    expect(card(0)).toContain(en["companion.codeExpired"]);
    // Pair another device beside it, running or expired; New code stays as it was.
    for (const at of [Date.now() + PAIRING_CODE_MS, 0]) {
      expect(card(at)).toContain(en["companion.renewCode"]);
      expect(card(at)).toContain(en["companion.newCode"]);
    }
    for (const off of [null, undefined]) {
      const html = card(off);
      expect(html).not.toContain("Expires in");
      expect(html).not.toContain(en["companion.codeExpired"]);
      expect(html).not.toContain(en["companion.renewCode"]);
      expect(html).toContain(en["companion.newCode"]);
    }
  });
});
