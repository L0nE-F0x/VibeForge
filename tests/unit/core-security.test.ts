import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeCompanion, tokenMatches } from "../../src/core/companion.js";
import { startCompanionHttp, type CompanionActions } from "../../src/core/companion-http.js";
import {
  backoffMsForAttempts,
  evaluatePosture,
  hashPasscode,
  PasscodeStore,
  requiredStepUpActions,
  securityAuthPath,
  verifyPasscodeHash,
} from "../../src/core/security.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { Store } from "../../src/core/store.js";
import { isLocalDockUrl } from "../../src/shared/dock-url.js";
import {
  DEFAULT_PROTECTED_PATHS,
  KEYRING_TOKEN_SENTINEL,
  normalizeSecuritySettings,
  validatePasscodeInput,
  type AuditEvent,
} from "../../src/shared/security.js";
import { setup as setupService } from "./fixtures/service-harness.js";

const tempDirs: string[] = [];
const stores: Store[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = "vf-sec-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

describe("passcode validation, scrypt hashing, and persistent backoff", () => {
  it("validates PIN (4-12 digits) and passphrase (6-128 printable chars)", () => {
    expect(validatePasscodeInput("pin", "1234")).toEqual({ ok: true });
    expect(validatePasscodeInput("pin", "012345678912")).toEqual({ ok: true });
    expect(validatePasscodeInput("pin", "123").ok).toBe(false);
    expect(validatePasscodeInput("pin", "1234567890123").ok).toBe(false);
    expect(validatePasscodeInput("pin", "12ab").ok).toBe(false);

    expect(validatePasscodeInput("passphrase", "correct horse battery")).toEqual({ ok: true });
    expect(validatePasscodeInput("passphrase", "short").ok).toBe(false);
    expect(validatePasscodeInput("passphrase", "      ").ok).toBe(false);
    expect(validatePasscodeInput("passphrase", "bad\nline").ok).toBe(false);
    expect(validatePasscodeInput("passphrase", "a".repeat(129)).ok).toBe(false);
  });

  it("hashes with unique random salts and verifies in constant time", async () => {
    const h1 = await hashPasscode("pin", "4829");
    const h2 = await hashPasscode("pin", "4829");
    expect(h1.salt).not.toBe(h2.salt);
    expect(h1.hash).not.toBe(h2.hash);
    expect(await verifyPasscodeHash(h1, "4829")).toBe(true);
    expect(await verifyPasscodeHash(h1, "4828")).toBe(false);
    expect(await verifyPasscodeHash(h1, "")).toBe(false);
  });

  it("enforces exponential backoff persisted at 0o600 and resets after valid unlock", async () => {
    expect(backoffMsForAttempts(1)).toBe(0);
    expect(backoffMsForAttempts(3)).toBe(0);
    expect(backoffMsForAttempts(4)).toBe(5_000);
    expect(backoffMsForAttempts(5)).toBe(15_000);
    expect(backoffMsForAttempts(6)).toBe(30_000);
    expect(backoffMsForAttempts(7)).toBe(60_000);
    expect(backoffMsForAttempts(8)).toBe(300_000);
    expect(backoffMsForAttempts(12)).toBe(300_000);

    const configRoot = tempDir();
    let clock = 1_000_000;
    const store = new PasscodeStore(configRoot, () => clock);
    expect(store.hasPasscode()).toBe(false);
    expect((await store.verify("1234")).reason).toBe("no-passcode");

    expect(await store.setPasscode("pin", "2580")).toEqual({ ok: true });
    expect(store.hasPasscode()).toBe(true);
    expect(store.passcodeKind()).toBe("pin");
    expect(modeOf(securityAuthPath(configRoot))).toBe(0o600);

    // Failures 1..3: no cooldown
    for (let i = 1; i <= 3; i += 1) {
      const res = await store.verify("0000");
      expect(res).toMatchObject({ ok: false, reason: "invalid", failedAttempts: i, cooldownMs: 0 });
    }
    // 4th failure: 5s cooldown
    const fourth = await store.verify("0000");
    expect(fourth).toMatchObject({ ok: false, reason: "invalid", failedAttempts: 4, cooldownMs: 5_000 });

    // Persists across a fresh PasscodeStore instance (restart cannot bypass backoff)
    const reloaded = new PasscodeStore(configRoot, () => clock);
    expect(reloaded.cooldownMs()).toBe(5_000);
    const duringCooldown = await reloaded.verify("2580");
    expect(duringCooldown).toMatchObject({ ok: false, reason: "cooldown", failedAttempts: 4 });
    expect(duringCooldown.cooldownMs).toBeGreaterThan(0);

    // After 5s, 5th failure triggers 15s cooldown
    clock += 5_000;
    const fifth = await reloaded.verify("9999");
    expect(fifth).toMatchObject({ ok: false, reason: "invalid", failedAttempts: 5, cooldownMs: 15_000 });

    // After 15s, valid unlock succeeds and clears failedAttempts & cooldown
    clock += 15_000;
    expect(await reloaded.verify("2580")).toEqual({ ok: true });
    expect(reloaded.failedAttempts()).toBe(0);
    expect(reloaded.cooldownMs()).toBe(0);

    reloaded.clearPasscode();
    expect(reloaded.hasPasscode()).toBe(false);
  });
});

describe("passcode attempts made at the same moment", () => {
  it("counts every one of 300 parallel guesses, so the cooldown holds and the right code among them waits too", async () => {
    const configRoot = tempDir();
    const clock = 1_000_000;
    const store = new PasscodeStore(configRoot, () => clock);
    await store.setPasscode("pin", "2580");

    const guesses = Array.from({ length: 300 }, (_, i) => (i === 150 ? "2580" : String(1000 + i)));
    const results = await Promise.all(guesses.map((guess) => store.verify(guess)));

    // Three free tries and the fourth that starts the cooldown are checked; the other 296 are not.
    expect(results.filter((res) => res.reason === "invalid")).toHaveLength(4);
    expect(results.filter((res) => res.reason === "cooldown")).toHaveLength(296);
    expect(results.some((res) => res.ok)).toBe(false);
    expect(store.failedAttempts()).toBe(4);
    expect(store.cooldownMs()).toBe(5_000);
  });
});

describe("security config persistence, carryUnknown, and keyring sentinel", () => {
  it("round-trips security settings and preserves unknown future fields via carryUnknown", () => {
    const configRoot = tempDir();
    const dataRoot = tempDir();
    const store = new Store(configRoot, dataRoot);
    stores.push(store);

    const file = path.join(configRoot, "settings.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 2,
        security: {
          lockEnabled: true,
          idleLockMinutes: 30,
          privacyMode: true,
          controlSocketPolicy: "voice-only",
          protectedPaths: ["~/.ssh", "*.secret"],
          futureToggle: "keep-me",
        },
      }),
    );

    const read = store.readSettings();
    expect(read.security).toMatchObject({
      lockEnabled: true,
      idleLockMinutes: 30,
      privacyMode: true,
      controlSocketPolicy: "voice-only",
      protectedPaths: ["~/.ssh", "*.secret"],
      pauseRemoteWhenLocked: false,
      secretScrubbing: true,
    });
    expect(read.security).not.toHaveProperty("futureToggle");

    store.writeSettings({ ...read, security: { ...read.security, strictOffline: true } });
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.security.strictOffline).toBe(true);
    expect(saved.security.futureToggle).toBe("keep-me");
    expect(modeOf(file)).toBe(0o600);
  });

  it("normalizes invalid security fields safely back to defaults", () => {
    const normalized = normalizeSecuritySettings({
      idleLockMinutes: 99,
      controlSocketPolicy: "bogus",
      protectedPaths: ["  ~/.ssh  ", "~/.ssh", "bad\nline", ""],
    });
    expect(normalized.idleLockMinutes).toBe(15);
    expect(normalized.controlSocketPolicy).toBe("full");
    expect(normalized.protectedPaths).toEqual(["~/.ssh"]);
    expect(normalizeSecuritySettings(null).protectedPaths).toEqual([...DEFAULT_PROTECTED_PATHS]);
  });

  it("preserves KEYRING_TOKEN_SENTINEL in config & saveSettings while forbidding authentication with it", () => {
    const normalized = normalizeCompanion({ enabled: true, token: KEYRING_TOKEN_SENTINEL });
    expect(normalized.token).toBe(KEYRING_TOKEN_SENTINEL);
    expect(tokenMatches(KEYRING_TOKEN_SENTINEL, KEYRING_TOKEN_SENTINEL)).toBe(false);
    expect(tokenMatches("vf_0123456789abcdef0123456789abcdef", KEYRING_TOKEN_SENTINEL)).toBe(false);
    expect(tokenMatches(KEYRING_TOKEN_SENTINEL, "vf_0123456789abcdef0123456789abcdef")).toBe(false);

    const ctx = setupService();
    ctx.svc.saveSettings({ companion: { enabled: true, token: KEYRING_TOKEN_SENTINEL } });
    expect(ctx.svc.getSettings().companion.token).toBe(KEYRING_TOKEN_SENTINEL);
    // Partial patch keeps sentinel without regenerating a plaintext token
    ctx.svc.saveSettings({ companion: { nudges: ["Check status"] } });
    expect(ctx.svc.getSettings().companion.token).toBe(KEYRING_TOKEN_SENTINEL);
    // Explicit rotation clears token -> generates a fresh token and clears devices
    ctx.svc.saveSettings({ companion: { token: "" } });
    expect(ctx.svc.getSettings().companion.token).toMatch(/^vf_[0-9a-f]{32}$/);
    // Nested partial security patch keeps other security fields intact
    ctx.svc.saveSettings({ security: { privacyMode: true } });
    expect(ctx.svc.getSettings().security.privacyMode).toBe(true);
    expect(ctx.svc.getSettings().security.secretScrubbing).toBe(true);
  });
});

describe("Step-Up multi-action detection, Posture evaluator, and isLocalDockUrl", () => {
  it("detects single and multi-action Step-Up requirements", () => {
    const base = defaultSettings();
    base.security.lockEnabled = true;
    base.security.stepUpAuth = true;

    const multi = requiredStepUpActions(
      "settings.save",
      [
        {
          orchestrator: { ...base.orchestrator, mode: "never" },
          companion: { enabled: true },
          computerUse: { ...base.computerUse, on: true, desktop: { see: true, pointer: false, keys: false } },
          security: { stepUpAuth: false },
        },
      ],
      base,
    );
    expect([...multi].sort()).toEqual([
      "disable-lock",
      "enable-companion",
      "enable-desktop-computer-use",
      "viby-never-ask",
    ]);

    expect([...requiredStepUpActions("sync.addMachine", ["code"], base)]).toEqual(["sync-pair"]);
    expect([...requiredStepUpActions("sync.acceptMachine", ["id"], base)]).toEqual(["sync-pair"]);
    expect([...requiredStepUpActions("engines.save", [[]], base)]).toEqual(["edit-engines"]);
    expect([...requiredStepUpActions("security.clearPasscode", [], base)]).toEqual(["disable-lock"]);
    // Safe settings changes require no step-up
    expect([...requiredStepUpActions("settings.save", [{ notify: false }], base)]).toEqual([]);
    // Handing paired phones the whole screen is confirmed like turning the phone page on; taking it away is not.
    expect([...requiredStepUpActions("settings.save", [{ companion: { screen: true } }], base)]).toEqual(["enable-companion"]);
    expect([...requiredStepUpActions("settings.save", [{ companion: { screen: false } }], base)]).toEqual([]);
    const screenOn = { ...base, companion: { ...base.companion, enabled: true, screen: true } };
    expect([...requiredStepUpActions("settings.save", [{ companion: { screen: true, nudges: [] } }], screenOn)]).toEqual([]);
  });

  it("evaluates Security Posture across all 7 surfaces and detects Lockdown state", () => {
    const defaults = defaultSettings();
    const initial = evaluatePosture({ settings: defaults });
    expect(initial.surfaces.map((s) => s.id)).toEqual([
      "viby",
      "computer-use",
      "phone",
      "sync",
      "agent-talk",
      "control-socket",
      "local-ai",
    ]);
    expect(initial.overall).toBe("elevated");
    expect(initial.lockdownActive).toBe(false);

    // High-risk surfaces elevate overall posture to "high"
    const highSettings = {
      ...defaults,
      orchestrator: { ...defaults.orchestrator, mode: "never" as const },
      computerUse: { ...defaults.computerUse, on: true, desktop: { see: true, pointer: true, keys: false } },
    };
    const high = evaluatePosture({ settings: highSettings });
    expect(high.overall).toBe("high");
    expect(high.surfaces.find((s) => s.id === "viby")?.level).toBe("high");
    expect(high.surfaces.find((s) => s.id === "computer-use")?.level).toBe("high");

    // Lockdown posture reports lockdownActive=true and overall="safe"
    const lockedDown = evaluatePosture({
      settings: {
        ...defaults,
        orchestrator: { ...defaults.orchestrator, mode: "plan", commands: false },
        computerUse: { ...defaults.computerUse, on: false },
        companion: { ...defaults.companion, enabled: false },
        sync: { ...defaults.sync, enabled: false },
        security: { ...defaults.security, controlSocketPolicy: "off" },
      },
    });
    expect(lockedDown.lockdownActive).toBe(true);
    expect(lockedDown.overall).toBe("safe");
    // Web access back on, commands back on, or hand-offs back on Just go, and it is no longer a lockdown.
    const base = { ...defaults, orchestrator: { ...defaults.orchestrator, mode: "plan" as const, commands: false }, computerUse: { ...defaults.computerUse, on: false }, companion: { ...defaults.companion, enabled: false }, sync: { ...defaults.sync, enabled: false }, security: { ...defaults.security, controlSocketPolicy: "off" as const } };
    expect(evaluatePosture({ settings: { ...base, orchestrator: { ...base.orchestrator, web: { ...defaults.orchestrator.web!, on: true } } } }).lockdownActive).toBe(false);
    expect(evaluatePosture({ settings: { ...base, orchestrator: { ...base.orchestrator, commands: true } } }).lockdownActive).toBe(false);
    expect(evaluatePosture({ settings: { ...base, agentTalk: { ...defaults.agentTalk, handOff: "go" } } }).lockdownActive).toBe(false);
  });

  it("validates strict localhost dock URLs and rejects lookalike domains", () => {
    expect(isLocalDockUrl("http://localhost:3000/app")).toBe(true);
    expect(isLocalDockUrl("https://127.0.0.1:8443")).toBe(true);
    expect(isLocalDockUrl("http://[::1]:5173")).toBe(true);
    expect(isLocalDockUrl("http://0.0.0.0:8000")).toBe(true);

    expect(isLocalDockUrl("https://localhost.evil.com")).toBe(false);
    expect(isLocalDockUrl("http://127.0.0.1.evil.com")).toBe(false);
    expect(isLocalDockUrl("https://example.com")).toBe(false);
    expect(isLocalDockUrl("file:///etc/passwd")).toBe(false);
    expect(isLocalDockUrl("javascript:alert(1)")).toBe(false);
    expect(isLocalDockUrl("")).toBe(false);
  });
});

describe("Phone Companion read-only, paused-when-locked, and audit hooks", () => {
  const token = "vf_0123456789abcdef0123456789abcdef";

  function mockActions(): CompanionActions {
    return {
      desk: () => ({ nudges: [], agents: [], engines: [], workspaces: [] }),
      session: async () => ({ ptyId: "p1", runId: null, title: "t", detail: "", state: "waiting", changes: null, screen: "", canSend: true, stop: null }),
      send: async () => ({ working: false, ptyId: "p1", runId: "r1" }),
      stop: async () => undefined,
      key: async () => undefined,
      launch: async () => ({ ptyId: "p1", runId: "r1" }),
      plans: async () => null,
      hear: async () => ({ text: "", empty: "nothing" }),
      orchestrator: {
        view: () => ({
          engineId: "claude",
          engineReady: true,
          mode: "go",
          thinking: false,
          activity: null,
          earlier: 0,
          turns: [],
          planners: [],
          engines: [],
          workspaces: [],
          running: [],
          hear: false,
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
    };
  }

  it("enforces read-only mode (403 on POSTs, GETs allowed, readOnly in /api/desk) and paused mode (423 except /api/text)", async () => {
    const root = tempDir("vf-comp-");
    let readOnly = true;
    let paused = false;
    const audited: Array<Omit<AuditEvent, "id" | "at">> = [];
    const srv = await startCompanionHttp({
      port: 0,
      token,
      root,
      icon: null,
      actions: mockActions(),
      readOnly: () => readOnly,
      paused: () => paused,
      onAudit: (event) => audited.push(event),
    });
    const base = `http://127.0.0.1:${srv.port}`;
    const auth = { Authorization: `Bearer ${token}` };
    try {
      // GET /api/desk succeeds and reports readOnly: true
      const deskRes = await fetch(`${base}/api/desk`, { headers: auth });
      expect(deskRes.status).toBe(200);
      expect(await deskRes.json()).toMatchObject({ readOnly: true });

      // POST /api/pair is still allowed in read-only mode
      const pairRes = await fetch(`${base}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(pairRes.status).toBe(200);

      // Mutating POSTs are refused with 403 in read-only mode
      for (const [endpoint, body] of [
        ["/api/send", { ptyId: "p1", text: "hi" }],
        ["/api/stop", { ptyId: "p1" }],
        ["/api/key", { ptyId: "p1", key: "enter" }],
        ["/api/launch", { workspaceId: "w1", engineId: "claude" }],
        ["/api/orchestrator/ask", { text: "hello" }],
      ] as const) {
        const res = await fetch(`${base}${endpoint}`, {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
        expect(res.status, endpoint).toBe(403);
      }

      // Turning off read-only lets POST /api/stop succeed and audits it
      readOnly = false;
      const stopOk = await fetch(`${base}/api/stop`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ ptyId: "p1" }),
      });
      expect(stopOk.status).toBe(200);
      expect(audited.some((e) => e.category === "phone" && e.action === "stop" && e.outcome === "ok")).toBe(true);

      // Paused mode blocks /api/desk and /api/pair with 423 while /api/text still returns 200
      paused = true;
      const textRes = await fetch(`${base}/api/text`);
      expect(textRes.status).toBe(200);
      const lockedDesk = await fetch(`${base}/api/desk`, { headers: auth });
      expect(lockedDesk.status).toBe(423);
      const lockedPair = await fetch(`${base}/api/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      expect(lockedPair.status).toBe(423);
      expect(audited.some((e) => e.action === "paused" && e.outcome === "denied")).toBe(true);
    } finally {
      await srv.close();
    }
  });
});
