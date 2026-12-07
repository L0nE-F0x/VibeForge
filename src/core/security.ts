import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { readJson, writeFileAtomic } from "./fsx.js";
import type { Settings } from "./types.js";
import type { SettingsPatch } from "../shared/api.js";
import {
  SECURITY_ERRORS,
  validatePasscodeInput,
  type AuthResult,
  type PasscodeKind,
  type PostureSummary,
  type PostureSurface,
  type StepUpAction,
  type SurfaceRiskLevel,
} from "../shared/security.js";

export { SECURITY_ERRORS, validatePasscodeInput };

const scryptAsync = promisify(crypto.scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: crypto.ScryptOptions,
) => Promise<Buffer>;

export const SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keylen: 64,
} as const;

const SALT_BYTES = 16;
export const SECURITY_AUTH_FILE = "security-auth.json";

export interface PasscodeHash {
  algo: "scrypt";
  N: number;
  r: number;
  p: number;
  keylen: number;
  salt: string;
  hash: string;
  kind: PasscodeKind;
  updatedAt: string;
}

export interface SecurityAuthRecord {
  version: 1;
  passcode: PasscodeHash | null;
  failedAttempts: number;
  cooldownUntil: number | null;
}

/**
 * Exponential failed-attempt cooldown:
 * 1–3 failures: 0s; 4th: 5s; 5th: 15s; 6th: 30s; 7th: 60s; 8+: 300s.
 */
export function backoffMsForAttempts(failedAttempts: number): number {
  if (!Number.isFinite(failedAttempts) || failedAttempts <= 3) return 0;
  if (failedAttempts === 4) return 5_000;
  if (failedAttempts === 5) return 15_000;
  if (failedAttempts === 6) return 30_000;
  if (failedAttempts === 7) return 60_000;
  return 300_000;
}

/** Hash a validated PIN or passphrase with Node `crypto.scrypt` and a random 16-byte salt. */
export async function hashPasscode(kind: PasscodeKind, secret: string, now: Date = new Date()): Promise<PasscodeHash> {
  const valid = validatePasscodeInput(kind, secret);
  if (!valid.ok) {
    throw new Error(kind === "pin" ? "PIN must be 4 to 12 digits." : "Passphrase must be 6 to 128 characters.");
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const derived = await scryptAsync(secret, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
  });
  return {
    algo: "scrypt",
    N: SCRYPT_PARAMS.N,
    r: SCRYPT_PARAMS.r,
    p: SCRYPT_PARAMS.p,
    keylen: SCRYPT_PARAMS.keylen,
    salt: salt.toString("hex"),
    hash: derived.toString("hex"),
    kind,
    updatedAt: now.toISOString(),
  };
}

/** Constant-time scrypt verification against a stored `PasscodeHash`. */
export async function verifyPasscodeHash(stored: PasscodeHash, secret: string): Promise<boolean> {
  if (!stored || stored.algo !== "scrypt" || typeof secret !== "string") return false;
  if (!/^[0-9a-f]+$/i.test(stored.salt) || !/^[0-9a-f]+$/i.test(stored.hash)) return false;
  const expected = Buffer.from(stored.hash, "hex");
  const salt = Buffer.from(stored.salt, "hex");
  if (expected.length === 0 || salt.length === 0) return false;
  const keylen = Number.isInteger(stored.keylen) && stored.keylen >= 32 && stored.keylen <= 256 ? stored.keylen : expected.length;
  const N = Number.isInteger(stored.N) && stored.N >= 1024 ? stored.N : SCRYPT_PARAMS.N;
  const r = Number.isInteger(stored.r) && stored.r >= 1 ? stored.r : SCRYPT_PARAMS.r;
  const p = Number.isInteger(stored.p) && stored.p >= 1 ? stored.p : SCRYPT_PARAMS.p;
  try {
    const derived = await scryptAsync(secret, salt, keylen, { N, r, p });
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function securityAuthPath(configRoot: string): string {
  return path.join(configRoot, SECURITY_AUTH_FILE);
}

function emptyAuthRecord(): SecurityAuthRecord {
  return { version: 1, passcode: null, failedAttempts: 0, cooldownUntil: null };
}

function normalizePasscodeHash(value: unknown): PasscodeHash | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Partial<PasscodeHash>;
  if (raw.algo !== "scrypt") return null;
  if (raw.kind !== "pin" && raw.kind !== "passphrase") return null;
  if (typeof raw.salt !== "string" || !/^[0-9a-f]{16,}$/i.test(raw.salt)) return null;
  if (typeof raw.hash !== "string" || !/^[0-9a-f]{64,}$/i.test(raw.hash)) return null;
  if (typeof raw.N !== "number" || typeof raw.r !== "number" || typeof raw.p !== "number" || typeof raw.keylen !== "number") return null;
  return {
    algo: "scrypt",
    N: raw.N,
    r: raw.r,
    p: raw.p,
    keylen: raw.keylen,
    salt: raw.salt,
    hash: raw.hash,
    kind: raw.kind,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}

export function readSecurityAuth(configRoot: string): SecurityAuthRecord {
  const raw = readJson<unknown>(securityAuthPath(configRoot), null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyAuthRecord();
  const obj = raw as Partial<SecurityAuthRecord>;
  const failedAttempts =
    typeof obj.failedAttempts === "number" && Number.isInteger(obj.failedAttempts) && obj.failedAttempts >= 0
      ? Math.min(obj.failedAttempts, 10_000)
      : 0;
  const cooldownUntil =
    typeof obj.cooldownUntil === "number" && Number.isFinite(obj.cooldownUntil) && obj.cooldownUntil > 0
      ? obj.cooldownUntil
      : null;
  return {
    version: 1,
    passcode: normalizePasscodeHash(obj.passcode),
    failedAttempts,
    cooldownUntil,
  };
}

export function writeSecurityAuth(configRoot: string, record: SecurityAuthRecord): void {
  const file = securityAuthPath(configRoot);
  fs.mkdirSync(configRoot, { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

export function deleteSecurityAuth(configRoot: string): void {
  fs.rmSync(securityAuthPath(configRoot), { force: true });
}

/**
 * Local 0o600 passcode store with persistent exponential brute-force backoff.
 * Stored separately from `settings.json` in `${configRoot}/security-auth.json`.
 */
export class PasscodeStore {
  constructor(
    private readonly configRoot: string,
    private readonly now: () => number = () => Date.now(),
  ) {}

  read(): SecurityAuthRecord {
    return readSecurityAuth(this.configRoot);
  }

  hasPasscode(): boolean {
    return this.read().passcode !== null;
  }

  passcodeKind(): PasscodeKind | null {
    return this.read().passcode?.kind ?? null;
  }

  failedAttempts(): number {
    return this.read().failedAttempts;
  }

  cooldownMs(at: number = this.now()): number {
    const until = this.read().cooldownUntil;
    if (!until || until <= at) return 0;
    return Math.ceil(until - at);
  }

  async setPasscode(kind: PasscodeKind, secret: string): Promise<AuthResult> {
    const valid = validatePasscodeInput(kind, secret);
    if (!valid.ok) return { ok: false, reason: "invalid", error: valid.error };
    const passcode = await hashPasscode(kind, secret, new Date(this.now()));
    writeSecurityAuth(this.configRoot, {
      version: 1,
      passcode,
      failedAttempts: 0,
      cooldownUntil: null,
    });
    return { ok: true };
  }

  clearPasscode(): void {
    deleteSecurityAuth(this.configRoot);
  }

  /** Reset persistent failure backoff (e.g. after successful system-auth unlock). */
  resetBackoff(): void {
    const current = this.read();
    if (!current.passcode && current.failedAttempts === 0 && !current.cooldownUntil) return;
    writeSecurityAuth(this.configRoot, {
      ...current,
      failedAttempts: 0,
      cooldownUntil: null,
    });
  }

  /** Attempts in the order they came, one at a time. */
  private attempts: Promise<unknown> = Promise.resolve();

  /**
   * Check a passcode. One attempt is read, checked and recorded before the next begins: guesses
   * made at the same moment would otherwise all read the same count, each be checked, and leave
   * the count at one with no cooldown.
   */
  verify(secret: string, at: number = this.now()): Promise<AuthResult> {
    const attempt = this.attempts.then(() => this.verifyOne(secret, at));
    this.attempts = attempt.catch(() => undefined);
    return attempt;
  }

  private async verifyOne(secret: string, at: number): Promise<AuthResult> {
    const current = this.read();
    if (!current.passcode) {
      return { ok: false, reason: "no-passcode", error: SECURITY_ERRORS.noPasscode };
    }
    if (current.cooldownUntil && current.cooldownUntil > at) {
      return {
        ok: false,
        reason: "cooldown",
        cooldownMs: Math.ceil(current.cooldownUntil - at),
        failedAttempts: current.failedAttempts,
      };
    }
    const matched = await verifyPasscodeHash(current.passcode, secret);
    if (matched) {
      if (current.failedAttempts !== 0 || current.cooldownUntil !== null) {
        writeSecurityAuth(this.configRoot, {
          ...current,
          failedAttempts: 0,
          cooldownUntil: null,
        });
      }
      return { ok: true };
    }
    const failedAttempts = current.failedAttempts + 1;
    const wait = backoffMsForAttempts(failedAttempts);
    writeSecurityAuth(this.configRoot, {
      ...current,
      failedAttempts,
      cooldownUntil: wait > 0 ? at + wait : null,
    });
    return {
      ok: false,
      reason: "invalid",
      failedAttempts,
      cooldownMs: wait,
    };
  }
}

// ------------------------------------------------------------------ Step-Up Action detection

/**
 * Determine ALL Step-Up actions required for a single IPC call before mutating state.
 * Multi-action patches (e.g. setting Viby to "never" AND enabling Phone in one `settings.save`)
 * return every required action so callers verify ALL grants before consuming any.
 */
export function requiredStepUpActions(method: string, args: readonly unknown[], current: Settings): Set<StepUpAction> {
  const required = new Set<StepUpAction>();
  if (method === "sync.addMachine" || method === "sync.acceptMachine") {
    required.add("sync-pair");
    return required;
  }
  if (method === "engines.save") {
    required.add("edit-engines");
    return required;
  }
  if (method === "security.clearPasscode") {
    if (current.security.lockEnabled) required.add("disable-lock");
    return required;
  }
  if (method !== "settings.save") return required;
  const patch = (args[0] && typeof args[0] === "object" ? args[0] : null) as SettingsPatch | null;
  if (!patch) return required;

  if (patch.security) {
    if (patch.security.lockEnabled === false && current.security.lockEnabled) required.add("disable-lock");
    if (patch.security.stepUpAuth === false && current.security.stepUpAuth) required.add("disable-lock");
  }
  if (patch.orchestrator && patch.orchestrator.mode === "never" && current.orchestrator.mode !== "never") {
    required.add("viby-never-ask");
  }
  if (patch.companion && patch.companion.enabled === true && !current.companion.enabled) {
    required.add("enable-companion");
  }
  if (patch.computerUse) {
    const nextOn = typeof patch.computerUse.on === "boolean" ? patch.computerUse.on : current.computerUse.on;
    const nextDesktop = patch.computerUse.desktop ?? current.computerUse.desktop;
    const curDesktop = current.computerUse.desktop;
    const curDesktopActive = current.computerUse.on && (curDesktop.see || curDesktop.pointer || curDesktop.keys);
    const nextDesktopActive = nextOn && (nextDesktop.see || nextDesktop.pointer || nextDesktop.keys);
    const expandedGrant =
      nextOn &&
      ((nextDesktop.see && !curDesktop.see) ||
        (nextDesktop.pointer && !curDesktop.pointer) ||
        (nextDesktop.keys && !curDesktop.keys));
    if ((!curDesktopActive && nextDesktopActive) || expandedGrant) {
      required.add("enable-desktop-computer-use");
    }
  }
  return required;
}

// ------------------------------------------------------------------ Security Posture evaluator

export interface PostureInput {
  settings: Settings;
  pairedPhones?: number;
  pairedMachines?: number;
}

const LEVEL_ORDER: Record<SurfaceRiskLevel, number> = { off: 0, safe: 1, elevated: 2, high: 3 };

/**
 * Evaluate active high-trust surfaces for Settings → Security's Posture overview and Lockdown status.
 */
export function evaluatePosture(input: PostureInput): PostureSummary {
  const { settings } = input;
  const pairedPhones = input.pairedPhones ?? settings.companion.devices?.length ?? 0;
  const pairedMachines = input.pairedMachines ?? 0;
  const sec = settings.security;

  const vibySurface: PostureSurface =
    settings.orchestrator.mode === "never"
      ? { id: "viby", settingsSection: "orchestrator", active: true, level: "high", detailKey: "security.posture.viby.never" }
      : settings.orchestrator.mode === "go"
        ? { id: "viby", settingsSection: "orchestrator", active: true, level: "elevated", detailKey: "security.posture.viby.go" }
        : { id: "viby", settingsSection: "orchestrator", active: false, level: "safe", detailKey: "security.posture.viby.plan" };

  const cu = settings.computerUse;
  const computerSurface: PostureSurface = !cu.on
    ? { id: "computer-use", settingsSection: "computer-use", active: false, level: "off", detailKey: "security.posture.computerUse.off" }
    : cu.desktop.pointer || cu.desktop.keys
      ? { id: "computer-use", settingsSection: "computer-use", active: true, level: "high", detailKey: "security.posture.computerUse.desktopInput" }
      : cu.desktop.see
        ? { id: "computer-use", settingsSection: "computer-use", active: true, level: "elevated", detailKey: "security.posture.computerUse.desktopSee" }
        : { id: "computer-use", settingsSection: "computer-use", active: true, level: "safe", detailKey: "security.posture.computerUse.appOnly" };

  const phoneSurface: PostureSurface = !settings.companion.enabled
    ? { id: "phone", settingsSection: "phone", active: false, level: "off", detailKey: "security.posture.phone.off" }
    : sec.companionReadOnly
      ? { id: "phone", settingsSection: "phone", active: true, level: "safe", detailKey: "security.posture.phone.readOnly", count: pairedPhones }
      : { id: "phone", settingsSection: "phone", active: true, level: "elevated", detailKey: "security.posture.phone.active", count: pairedPhones };

  const syncActive = settings.sync.enabled && !sec.strictOffline;
  const syncSurface: PostureSurface = !syncActive
    ? { id: "sync", settingsSection: "sync", active: false, level: "off", detailKey: "security.posture.sync.off" }
    : { id: "sync", settingsSection: "sync", active: true, level: "elevated", detailKey: "security.posture.sync.active", count: pairedMachines };

  const talkSurface: PostureSurface = !settings.agentTalk.on
    ? { id: "agent-talk", settingsSection: "together", active: false, level: "off", detailKey: "security.posture.agentTalk.off" }
    : settings.agentTalk.handOff === "go" || settings.agentTalk.leadApplies
      ? { id: "agent-talk", settingsSection: "together", active: true, level: "elevated", detailKey: "security.posture.agentTalk.autonomous" }
      : { id: "agent-talk", settingsSection: "together", active: true, level: "safe", detailKey: "security.posture.agentTalk.ask" };

  const socketSurface: PostureSurface =
    sec.controlSocketPolicy === "off"
      ? { id: "control-socket", settingsSection: "security", active: false, level: "off", detailKey: "security.posture.controlSocket.off" }
      : sec.controlSocketPolicy === "voice-only"
        ? { id: "control-socket", settingsSection: "security", active: true, level: "safe", detailKey: "security.posture.controlSocket.voiceOnly" }
        : { id: "control-socket", settingsSection: "security", active: true, level: "elevated", detailKey: "security.posture.controlSocket.full" };

  const localSurface: PostureSurface = !settings.local.enabled
    ? { id: "local-ai", settingsSection: "local", active: false, level: "off", detailKey: "security.posture.localAi.off" }
    : settings.local.active
      ? { id: "local-ai", settingsSection: "local", active: true, level: "safe", detailKey: "security.posture.localAi.active" }
      : { id: "local-ai", settingsSection: "local", active: true, level: "safe", detailKey: "security.posture.localAi.ready" };

  const surfaces: PostureSurface[] = [
    vibySurface,
    computerSurface,
    phoneSurface,
    syncSurface,
    talkSurface,
    socketSurface,
    localSurface,
  ];

  let highest: Exclude<SurfaceRiskLevel, "off"> = "safe";
  for (const surface of surfaces) {
    if (surface.level !== "off" && LEVEL_ORDER[surface.level] > LEVEL_ORDER[highest]) {
      highest = surface.level;
    }
  }

  const lockdownActive =
    settings.orchestrator.mode === "plan" &&
    !cu.on &&
    !settings.companion.enabled &&
    !settings.sync.enabled &&
    sec.controlSocketPolicy === "off";

  return { overall: highest, lockdownActive, surfaces };
}
