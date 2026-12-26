import { randomBytes } from "node:crypto";
import { AuditLog, auditLogPath } from "../src/core/audit-log.js";
import { evaluatePosture, PasscodeStore, requiredStepUpActions } from "../src/core/security.js";
import type { Settings, Topic, VibyWebKeyService, VibyWebSettings } from "../src/core/types.js";
import type { DeskEvents, SettingsPatch } from "../src/shared/api.js";
import {
  defaultSecuritySettings,
  KEYRING_TOKEN_SENTINEL,
  SECURITY_ERRORS,
  validatePasscodeInput,
  type AuditEvent,
  type AuditQuery,
  type AuthResult,
  type ControlSocketPolicy,
  type LockReason,
  type LockState,
  type LockdownOptions,
  type LockdownResult,
  type PasscodeKind,
  type SecuritySettings,
  type SecurityStatus,
  type StepUpAction,
  type StepUpAuthResult,
} from "../src/shared/security.js";
import { freshDefaultProactiveVoice } from "../src/shared/proactive-voice.js";
import { normalizeVibyWeb, WEB_KEY_SERVICES, webKeyOwner } from "../src/shared/web.js";
import { closeDesktopOcr } from "./desktop-ocr.js";
import { purgeComputerCaptures } from "./computer-use.js";
import { Keyring, type SafeStorageLike } from "./keyring.js";
import { SystemAuth } from "./system-auth.js";

/** Default Step-Up authorization TTL: single-use, action-scoped, expires after 60 seconds. */
export const STEP_UP_TTL_MS = 60_000;

/**
 * Strict IPC method allowlist permitted while VibeForge is locked. Emergency Lockdown is on it
 * because it only ever tightens (and, called while locked, stops no agents): the person at a
 * locked window can still shut the outside doors.
 */
export const LOCKED_IPC_ALLOWLIST: ReadonlySet<string> = new Set([
  "security.lockState",
  "security.unlock",
  "security.unlockSystem",
  "security.lockdown",
  "app.palette",
]);

const REAL_COMPANION_TOKEN = /^vf_[0-9a-f]{32}$/;

/** True only for the few IPC calls allowed while VibeForge is locked. */
export function isIpcAllowedWhileLocked(method: string): boolean {
  return LOCKED_IPC_ALLOWLIST.has(method);
}

/**
 * Filter push events sent from the main process to the renderer while locked.
 * Only `security-lock`, `palette`, and `changed` narrowed to `["security"]` may cross.
 */
export function filterEventWhileLocked<K extends keyof DeskEvents>(
  event: K,
  payload: DeskEvents[K],
): { allow: true; payload: DeskEvents[K] } | { allow: false } {
  if (event === "security-lock" || event === "palette") {
    return { allow: true, payload };
  }
  if (event === "changed" && Array.isArray(payload) && (payload as readonly string[]).includes("security")) {
    return { allow: true, payload: ["security"] as unknown as DeskEvents[K] };
  }
  return { allow: false };
}

/** Detect DevTools keyboard accelerators blocked in `before-input-event` while locked. */
export function isDevToolsInput(input: { key?: string; control?: boolean; shift?: boolean; meta?: boolean; alt?: boolean }): boolean {
  const key = (input.key ?? "").toLowerCase();
  if (key === "f12") return true;
  if (input.control && input.shift && (key === "i" || key === "j")) return true;
  if (input.meta && input.alt && (key === "i" || key === "j")) return true;
  return false;
}

/**
 * Whether one of Electron's `input-event` types is the person doing something on purpose: a key,
 * a click, a tap or the wheel. The pointer merely passing over the window is not.
 */
export function isPersonInput(type: string): boolean {
  return /^(?:mouseDown|mouseWheel|rawKeyDown|keyDown|char|touchStart|pointerDown|gestureTap|gestureScrollBegin|gesturePinchBegin)$/.test(type);
}

export interface SecurityControllerOptions {
  configRoot: string;
  dataRoot: string;
  getSettings: () => Settings | null;
  saveSettings: (patch: SettingsPatch) => Settings;
  /** Silent settings write used only to seal a newly generated companion token sentinel on disk. */
  writeSettingsRaw?: (next: Settings) => void;
  liveCount?: () => number;
  listLive?: () => Array<{ ptyId: string }>;
  killPty?: (ptyId: string) => Promise<void>;
  pairedMachinesCount?: () => Promise<number> | number;
  emitTopics?: (...topics: Topic[]) => void;
  pushLockState?: (state: LockState) => void;
  onLockChanged?: (locked: boolean, reason: LockReason | null) => void;
  /** Immediately tears down any outbound desktop-to-desktop remote screen streams on lock, lockdown, offline, or quit. */
  closeRemoteScreens?: (reason: string) => void;
  /**
   * What Emergency Lockdown stops at once (a call, the phone page, a plan Viby is carrying out),
   * each by name: one that fails is recorded and the rest still stop.
   */
  lockdownStops?: () => ReadonlyArray<readonly [name: string, stop: () => Promise<unknown> | unknown]>;
  /** Pause every routine that is on, until the person turns it back on; how many were. */
  pauseRoutines?: () => number;
  clearDockData?: () => Promise<void>;
  /** OS idle time in seconds (`powerMonitor.getSystemIdleTime()`). */
  getSystemIdleTime?: () => number;
  /** How long the login session has called itself idle, in seconds (logind's IdleHint); 0 when it doesn't say. */
  getSessionIdleTime?: () => number;
  keyring?: Keyring;
  systemAuth?: SystemAuth;
  passcodeStore?: PasscodeStore;
  auditLog?: AuditLog;
  now?: () => number;
  stepUpTtlMs?: number;
}

interface StepUpGrant {
  token: string;
  expiresAt: number;
}

/**
 * Main-process Security & Lock Controller:
 * - Owns authoritative lock state, triggers (launch/tray wake, close-to-tray, idle, OS lock/suspend, manual)
 * - Enforces single-use, action-scoped Step-Up Auth grants (atomic multi-action check)
 * - Runs Emergency Lockdown / Safe Mode
 * - Manages OS Keyring sealing for companion pairing token + Linux system authentication
 * - Writes all security events to the local 0o600 JSONL AuditLog
 */
export class SecurityController {
  readonly passcodeStore: PasscodeStore;
  readonly auditLog: AuditLog;
  readonly keyring: Keyring;
  readonly systemAuth: SystemAuth;

  private readonly now: () => number;
  private readonly stepUpTtlMs: number;
  private readonly stepUpGrants = new Map<StepUpAction, StepUpGrant>();
  private readonly remoteScreenClosers = new Set<(reason: string) => void>();

  private locked = false;
  private reason: LockReason | null = null;
  private lockedAt: string | null = null;
  private lastActivityAt: number;

  constructor(private readonly opts: SecurityControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.stepUpTtlMs = opts.stepUpTtlMs ?? STEP_UP_TTL_MS;
    this.lastActivityAt = this.now();
    if (opts.closeRemoteScreens) {
      this.remoteScreenClosers.add(opts.closeRemoteScreens);
    }
    this.passcodeStore = opts.passcodeStore ?? new PasscodeStore(opts.configRoot, this.now);
    this.auditLog = opts.auditLog ?? new AuditLog(auditLogPath(opts.dataRoot), { now: () => new Date(this.now()) });
    this.keyring = opts.keyring ?? new Keyring({ configRoot: opts.configRoot });
    this.systemAuth = opts.systemAuth ?? new SystemAuth({ now: this.now });
  }

  /** Register a teardown hook invoked immediately whenever App Lock, Strict Offline, Lockdown, or dispose engages. */
  addRemoteScreenCloser(closer: (reason: string) => void): void {
    this.remoteScreenClosers.add(closer);
  }

  private closeRemoteScreens(reason: string): void {
    for (const close of this.remoteScreenClosers) {
      try {
        close(reason);
      } catch {
        /* best-effort screen stream teardown */
      }
    }
  }

  private sec(): SecuritySettings {
    return this.opts.getSettings()?.security ?? defaultSecuritySettings();
  }

  /**
   * Initialize after `app.whenReady()` and `ctx.service` creation:
   * - Detects OS keyring backend & migrates any existing plaintext companion token
   * - Probes Linux system auth (polkit / fprintd)
   * - Engages startup / tray-wake lock when configured and unlockable
   */
  async initialize(init: { safeStorage?: SafeStorageLike | null; startHidden?: boolean; deferSystemAuthProbe?: boolean } = {}): Promise<LockState> {
    if (init.safeStorage !== undefined) {
      this.keyring.initialize(init.safeStorage);
    }
    const initialSec = this.sec();
    const needProbeNow = !init.deferSystemAuthProbe || (initialSec.lockEnabled && initialSec.lockOnLaunch && !this.passcodeStore.hasPasscode() && initialSec.systemAuthEnabled);
    if (needProbeNow) {
      await this.systemAuth.probe(true);
    } else {
      void this.systemAuth.probe(true).catch(() => undefined);
    }
    this.migrateCompanionTokenToKeyring();
    this.migrateWebSearchKey();
    const sec = this.sec();
    if (sec.lockEnabled && sec.lockOnLaunch && this.canUnlock()) {
      return this.lock(init.startHidden ? "tray-wake" : "launch");
    }
    return this.lockState();
  }

  /** Whether VibeForge is currently locked in the main process. */
  isLocked(): boolean {
    return this.locked;
  }

  /** True if at least one working unlock method (local passcode or enabled+available system auth) exists. */
  canUnlock(override?: { systemAuthEnabled?: boolean }): boolean {
    if (this.passcodeStore.hasPasscode()) return true;
    const sysEnabled = override?.systemAuthEnabled ?? this.sec().systemAuthEnabled;
    return Boolean(sysEnabled && this.systemAuth.snapshot().available);
  }

  /** True when locked AND "pause remote/autonomous triggers while locked" is enabled. */
  isRemotePaused(): boolean {
    return this.locked && this.sec().pauseRemoteWhenLocked;
  }

  /** True when locked AND either global remote pause or phone-specific pause-when-locked is enabled. */
  isCompanionPaused(): boolean {
    const sec = this.sec();
    return this.locked && (sec.companionPauseWhenLocked || sec.pauseRemoteWhenLocked);
  }

  isCompanionReadOnly(): boolean {
    return this.sec().companionReadOnly;
  }

  isStrictOffline(): boolean {
    return this.sec().strictOffline;
  }

  isDockLocalhostOnly(): boolean {
    const sec = this.sec();
    return sec.dockLocalhostOnly || sec.strictOffline;
  }

  isDockEphemeral(): boolean {
    return this.sec().dockEphemeral;
  }

  controlSocketPolicy(): ControlSocketPolicy {
    return this.sec().controlSocketPolicy;
  }

  shouldRedactNotifications(): boolean {
    return this.locked && this.sec().redactNotificationsWhenLocked;
  }

  isStepUpActive(): boolean {
    const sec = this.sec();
    return sec.lockEnabled && sec.stepUpAuth;
  }

  /** Minimal lock snapshot safe to expose over IPC even while locked. */
  lockState(): LockState {
    const settings = this.opts.getSettings();
    const sec = settings?.security ?? defaultSecuritySettings();
    const sysAuth = this.systemAuth.snapshot();
    const hasPasscode = this.passcodeStore.hasPasscode();
    return {
      locked: this.locked,
      enabled: sec.lockEnabled,
      hasPasscode,
      passcodeKind: this.passcodeStore.passcodeKind(),
      systemAuthAllowed: sec.systemAuthEnabled && sysAuth.available,
      systemAuth: sysAuth,
      reason: this.locked ? this.reason : null,
      lockedAt: this.locked ? this.lockedAt : null,
      cooldownMs: this.passcodeStore.cooldownMs(this.now()),
      failedAttempts: this.passcodeStore.failedAttempts(),
      language: settings?.language ?? "system",
      runningCount: this.opts.liveCount?.() ?? this.opts.listLive?.().length ?? 0,
      remotePaused: this.isRemotePaused(),
    };
  }

  async status(): Promise<SecurityStatus> {
    await this.systemAuth.probe();
    const settings = this.opts.getSettings();
    const sec = settings?.security ?? defaultSecuritySettings();
    let pairedMachines = 0;
    try {
      pairedMachines = (await this.opts.pairedMachinesCount?.()) ?? 0;
    } catch {
      pairedMachines = 0;
    }
    const posture = settings
      ? evaluatePosture({
          settings,
          pairedPhones: settings.companion.devices?.length ?? 0,
          pairedMachines,
        })
      : { overall: "safe" as const, lockdownActive: false, surfaces: [] };

    return {
      lock: this.lockState(),
      posture,
      keyring: this.keyring.status(),
      privacyMode: sec.privacyMode,
      strictOffline: sec.strictOffline,
      remotePaused: this.isRemotePaused(),
      auditCount: this.auditLog.count(),
    };
  }

  // ------------------------------------------------------------------ lock & unlock

  lock(reason: LockReason = "manual"): LockState {
    if (!this.canUnlock()) {
      return this.lockState();
    }
    const wasLocked = this.locked;
    this.stepUpGrants.clear();
    this.systemAuth.cancel();
    this.locked = true;
    this.reason = reason;
    if (!wasLocked) {
      this.lockedAt = new Date(this.now()).toISOString();
    }
    closeDesktopOcr();
    this.closeRemoteScreens(`VibeForge locked (${reason})`);
    this.audit({
      category: "auth",
      action: "lock",
      outcome: "info",
      summary: `Locked VibeForge (${reason}).`,
      meta: { reason },
    });
    this.opts.onLockChanged?.(true, reason);
    const snapshot = this.lockState();
    this.opts.pushLockState?.(snapshot);
    return snapshot;
  }

  async unlock(secret: string): Promise<AuthResult> {
    const result = await this.passcodeStore.verify(String(secret ?? ""), this.now());
    if (result.ok) {
      this.locked = false;
      this.reason = null;
      this.lockedAt = null;
      this.lastActivityAt = this.now();
      this.audit({
        category: "auth",
        action: "unlock",
        outcome: "ok",
        summary: "Unlocked VibeForge with passcode.",
      });
      this.opts.onLockChanged?.(false, null);
      this.opts.pushLockState?.(this.lockState());
      this.opts.emitTopics?.("security");
      return result;
    }
    this.audit({
      category: "auth",
      action: "unlock",
      outcome: result.reason === "cooldown" ? "denied" : "failed",
      summary: result.reason === "cooldown" ? "Unlock blocked during brute-force cooldown." : "Failed passcode unlock attempt.",
      meta: {
        ...(result.failedAttempts !== undefined ? { failedAttempts: result.failedAttempts } : {}),
        ...(result.cooldownMs !== undefined ? { cooldownMs: result.cooldownMs } : {}),
      },
    });
    this.opts.pushLockState?.(this.lockState());
    return result;
  }

  async unlockSystem(): Promise<AuthResult> {
    const sec = this.sec();
    const info = await this.systemAuth.probe();
    if (!sec.systemAuthEnabled || !info.available) {
      this.audit({
        category: "auth",
        action: "unlock-system",
        outcome: "denied",
        summary: "System unlock denied because system authentication is disabled or unavailable.",
      });
      return { ok: false, reason: "system-unavailable", error: SECURITY_ERRORS.systemAuthUnavailable };
    }
    const result = await this.systemAuth.authenticate();
    if (result.ok) {
      this.passcodeStore.resetBackoff();
      this.locked = false;
      this.reason = null;
      this.lockedAt = null;
      this.lastActivityAt = this.now();
      this.audit({
        category: "auth",
        action: "unlock-system",
        outcome: "ok",
        summary: `Unlocked VibeForge with system authentication (${info.backend}).`,
        meta: { backend: info.backend },
      });
      this.opts.onLockChanged?.(false, null);
      this.opts.pushLockState?.(this.lockState());
      this.opts.emitTopics?.("security");
      return result;
    }
    this.audit({
      category: "auth",
      action: "unlock-system",
      outcome: result.reason === "system-cancelled" ? "denied" : "failed",
      summary: result.reason === "system-cancelled" ? "System authentication cancelled." : "System authentication failed.",
      meta: { backend: info.backend, reason: result.reason ?? "system-failed" },
    });
    this.opts.pushLockState?.(this.lockState());
    return result;
  }

  // ------------------------------------------------------------------ passcode management

  private async verifyAuthority(proof: { currentSecret?: string; useSystemAuth?: boolean } | undefined): Promise<AuthResult> {
    if (proof?.useSystemAuth) {
      const sec = this.sec();
      const info = await this.systemAuth.probe();
      if (!sec.systemAuthEnabled || !info.available) {
        return { ok: false, reason: "system-unavailable", error: SECURITY_ERRORS.systemAuthUnavailable };
      }
      return this.systemAuth.authenticate();
    }
    return this.passcodeStore.verify(String(proof?.currentSecret ?? ""), this.now());
  }

  async setPasscode(input: { kind: PasscodeKind; secret: string; currentSecret?: string; useSystemAuth?: boolean }): Promise<AuthResult> {
    const kind: PasscodeKind = input?.kind === "passphrase" ? "passphrase" : "pin";
    const secret = String(input?.secret ?? "");
    const valid = validatePasscodeInput(kind, secret);
    if (!valid.ok) {
      return { ok: false, reason: "invalid", error: valid.error };
    }
    if (this.passcodeStore.hasPasscode()) {
      const verified = await this.verifyAuthority(input);
      if (!verified.ok) {
        this.audit({
          category: "auth",
          action: "set-passcode",
          outcome: verified.reason === "cooldown" || verified.reason === "system-cancelled" || verified.reason === "system-unavailable" ? "denied" : "failed",
          summary: "Rejected passcode change without valid current authentication.",
          meta: { reason: verified.reason ?? "invalid" },
        });
        this.opts.pushLockState?.(this.lockState());
        return verified;
      }
    }
    const saved = await this.passcodeStore.setPasscode(kind, secret);
    if (saved.ok) {
      this.audit({
        category: "auth",
        action: "set-passcode",
        outcome: "ok",
        summary: `Set local ${kind}.`,
        meta: { kind },
      });
      this.opts.pushLockState?.(this.lockState());
      this.opts.emitTopics?.("security");
    }
    return saved;
  }

  async clearPasscode(proof?: { currentSecret?: string; useSystemAuth?: boolean }): Promise<AuthResult> {
    if (this.passcodeStore.hasPasscode()) {
      const verified = await this.verifyAuthority(proof);
      if (!verified.ok) {
        this.audit({
          category: "auth",
          action: "clear-passcode",
          outcome: verified.reason === "cooldown" || verified.reason === "system-cancelled" || verified.reason === "system-unavailable" ? "denied" : "failed",
          summary: "Rejected passcode removal without valid current authentication.",
          meta: { reason: verified.reason ?? "invalid" },
        });
        this.opts.pushLockState?.(this.lockState());
        return verified;
      }
    }
    this.passcodeStore.clearPasscode();
    const sec = this.sec();
    if (sec.lockEnabled && !(sec.systemAuthEnabled && this.systemAuth.snapshot().available)) {
      this.opts.saveSettings({ security: { lockEnabled: false } });
      if (this.locked) {
        this.locked = false;
        this.reason = null;
        this.lockedAt = null;
        this.opts.onLockChanged?.(false, null);
      }
    }
    this.audit({
      category: "auth",
      action: "clear-passcode",
      outcome: "ok",
      summary: "Removed local passcode.",
    });
    this.opts.pushLockState?.(this.lockState());
    this.opts.emitTopics?.("security");
    return { ok: true };
  }

  // ------------------------------------------------------------------ step-up authentication

  async stepUp(action: StepUpAction, proof: { kind: "passcode"; secret: string } | { kind: "system" }): Promise<StepUpAuthResult> {
    const auth =
      proof?.kind === "system"
        ? await this.verifyAuthority({ useSystemAuth: true })
        : await this.passcodeStore.verify(String(proof?.kind === "passcode" ? proof.secret : ""), this.now());

    if (!auth.ok) {
      this.audit({
        category: "auth",
        action: "step-up",
        outcome: auth.reason === "cooldown" || auth.reason === "system-cancelled" || auth.reason === "system-unavailable" ? "denied" : "failed",
        summary: `Step-up confirmation failed for ${action}.`,
        meta: { stepUpAction: action, reason: auth.reason ?? "invalid" },
      });
      this.opts.pushLockState?.(this.lockState());
      return auth;
    }

    const token = randomBytes(16).toString("hex");
    const expiresAt = this.now() + this.stepUpTtlMs;
    this.stepUpGrants.set(action, { token, expiresAt });
    this.audit({
      category: "auth",
      action: "step-up",
      outcome: "ok",
      summary: `Confirmed step-up authentication for ${action}.`,
      meta: { stepUpAction: action, via: proof.kind },
    });
    return { ok: true, token, expiresAt };
  }

  private pruneExpiredStepUpGrants(at: number): void {
    for (const [action, grant] of this.stepUpGrants) {
      if (grant.expiresAt <= at) this.stepUpGrants.delete(action);
    }
  }

  /**
   * Enforce Step-Up grants before executing a sensitive IPC call.
   * For multi-action mutations, verifies EVERY required grant exists & is unexpired BEFORE consuming any.
   */
  enforceStepUp(method: string, args: readonly unknown[]): void {
    if (!this.isStepUpActive()) return;
    const current = this.opts.getSettings();
    if (!current) return;
    const needed = requiredStepUpActions(method, args, current);
    if (needed.size === 0) return;

    const at = this.now();
    this.pruneExpiredStepUpGrants(at);
    const missing: StepUpAction[] = [];
    for (const action of needed) {
      const grant = this.stepUpGrants.get(action);
      if (!grant || grant.expiresAt <= at) missing.push(action);
    }
    if (missing.length > 0) {
      this.audit({
        category: "auth",
        action: "step-up",
        outcome: "denied",
        summary: `Step-up authentication required before ${method}.`,
        meta: { method, actions: missing.join(",") },
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    // Atomic consumption only after every required action is confirmed.
    for (const action of needed) {
      this.stepUpGrants.delete(action);
    }
  }

  /** Validate anti-lockout invariants before saving settings. */
  validateSettingsPatch(patch: SettingsPatch): void {
    const current = this.opts.getSettings();
    if (!current || !patch.security) return;
    const nextLockEnabled = typeof patch.security.lockEnabled === "boolean" ? patch.security.lockEnabled : current.security.lockEnabled;
    const nextSystemAuthEnabled =
      typeof patch.security.systemAuthEnabled === "boolean" ? patch.security.systemAuthEnabled : current.security.systemAuthEnabled;
    if (nextLockEnabled && !this.canUnlock({ systemAuthEnabled: nextSystemAuthEnabled })) {
      throw new Error("Set a passcode before turning on App Lock.");
    }
  }

  /** Record audit entries when security-relevant settings change. */
  auditSettingsChange(prev: Settings, next: Settings): void {
    const changes: string[] = [];
    if (prev.security.lockEnabled !== next.security.lockEnabled) changes.push(`lockEnabled=${next.security.lockEnabled}`);
    if (prev.security.stepUpAuth !== next.security.stepUpAuth) changes.push(`stepUpAuth=${next.security.stepUpAuth}`);
    if (prev.security.strictOffline !== next.security.strictOffline) changes.push(`strictOffline=${next.security.strictOffline}`);
    if (prev.security.controlSocketPolicy !== next.security.controlSocketPolicy) changes.push(`controlSocketPolicy=${next.security.controlSocketPolicy}`);
    if (prev.security.companionReadOnly !== next.security.companionReadOnly) changes.push(`companionReadOnly=${next.security.companionReadOnly}`);
    if (prev.security.companionPauseWhenLocked !== next.security.companionPauseWhenLocked) {
      changes.push(`companionPauseWhenLocked=${next.security.companionPauseWhenLocked}`);
    }
    if (prev.security.companionCodeExpires !== next.security.companionCodeExpires) changes.push(`companionCodeExpires=${next.security.companionCodeExpires}`);
    if (prev.security.pauseRemoteWhenLocked !== next.security.pauseRemoteWhenLocked) {
      changes.push(`pauseRemoteWhenLocked=${next.security.pauseRemoteWhenLocked}`);
    }
    if (prev.security.dockLocalhostOnly !== next.security.dockLocalhostOnly) changes.push(`dockLocalhostOnly=${next.security.dockLocalhostOnly}`);
    if (prev.security.dockEphemeral !== next.security.dockEphemeral) changes.push(`dockEphemeral=${next.security.dockEphemeral}`);
    if (prev.security.secretScrubbing !== next.security.secretScrubbing) changes.push(`secretScrubbing=${next.security.secretScrubbing}`);
    if (JSON.stringify(prev.security.protectedPaths) !== JSON.stringify(next.security.protectedPaths)) {
      changes.push(`protectedPaths(${next.security.protectedPaths.length})`);
    }
    if (prev.orchestrator.mode !== next.orchestrator.mode) changes.push(`viby=${next.orchestrator.mode}`);
    if (Boolean(prev.orchestrator.fullControl) !== Boolean(next.orchestrator.fullControl)) {
      changes.push(`vibyFullControl=${Boolean(next.orchestrator.fullControl)}`);
    }
    const prevPv = prev.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
    const nextPv = next.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice();
    if (prevPv.mode !== nextPv.mode || prevPv.autoListen !== nextPv.autoListen) {
      changes.push(`proactiveVoice=${nextPv.mode}${nextPv.autoListen ? "+autoListen" : ""}`);
    }
    if (prev.orchestrator.web?.on !== next.orchestrator.web?.on || prev.orchestrator.web?.search !== next.orchestrator.web?.search) {
      changes.push(`vibyWeb=${next.orchestrator.web?.on ? (next.orchestrator.web?.search ?? "planner") : "off"}`);
    }
    for (const service of WEB_KEY_SERVICES) {
      const now = next.orchestrator.web?.keys?.[service] ?? "";
      if ((prev.orchestrator.web?.keys?.[service] ?? "") !== now) changes.push(`vibyWebKey(${service})=${now ? "set" : "cleared"}`);
    }
    if (prev.computerUse.on !== next.computerUse.on || JSON.stringify(prev.computerUse.desktop) !== JSON.stringify(next.computerUse.desktop)) {
      changes.push(`computerUse=${next.computerUse.on}`);
    }
    if (prev.companion.enabled !== next.companion.enabled) changes.push(`companion=${next.companion.enabled}`);
    if (prev.companion.screen !== next.companion.screen) changes.push(`companionScreen=${next.companion.screen}`);
    if (prev.sync.enabled !== next.sync.enabled) changes.push(`sync=${next.sync.enabled}`);
    if (prev.poolUsage !== next.poolUsage) changes.push(`poolUsage=${next.poolUsage}`);
    if (changes.length > 0) {
      this.audit({
        category: "policy",
        action: "settings-change",
        outcome: "ok",
        summary: `Updated security settings: ${changes.join(", ")}.`,
      });
    }
  }

  // ------------------------------------------------------------------ emergency lockdown

  /**
   * Emergency Lockdown. Every part is tried by itself, so one that fails can't leave the others
   * switched on; what failed goes in the audit log and the result. From the lock screen or the
   * tray while locked it needs no passcode, because there it only switches things off: stopping
   * running agents stays with the person who can unlock.
   */
  async lockdown(options: LockdownOptions = {}): Promise<LockdownResult> {
    const whileLocked = this.locked;
    this.stepUpGrants.clear();
    this.closeRemoteScreens("Emergency Lockdown");
    purgeComputerCaptures(this.opts.dataRoot);
    const actions: string[] = [];
    const failed: string[] = [];
    const attempt = async (name: string, run: () => Promise<unknown> | unknown): Promise<boolean> => {
      try {
        await run();
        return true;
      } catch {
        failed.push(name);
        return false;
      }
    };

    for (const [name, stop] of this.opts.lockdownStops?.() ?? []) await attempt(name, stop);

    const current = this.opts.getSettings();
    if (current) {
      const saved = await attempt("settings", () =>
        this.opts.saveSettings({
          orchestrator: {
            ...current.orchestrator,
            mode: "plan",
            fullControl: false,
            commands: false,
            ...(current.orchestrator.web ? { web: { ...current.orchestrator.web, on: false } } : {}),
            proactiveVoice: {
              ...(current.orchestrator.proactiveVoice ?? freshDefaultProactiveVoice()),
              mode: "off",
              autoListen: false,
            },
          },
          computerUse: {
            ...current.computerUse,
            on: false,
            desktop: { see: false, pointer: false, keys: false },
          },
          companion: { enabled: false, screen: false },
          sync: { ...current.sync, enabled: false },
          agentTalk: { ...current.agentTalk, handOff: "ask" },
          security: { controlSocketPolicy: "off" },
        }),
      );
      if (saved) actions.push("viby-plan", "viby-commands-off", "viby-web-off", "proactive-voice-off", "computer-use-off", "companion-off", "remote-screen-off", "sync-off", "hand-off-ask", "control-socket-off");
    }

    let pausedRoutines = 0;
    if (
      await attempt("routines", () => {
        pausedRoutines = this.opts.pauseRoutines?.() ?? 0;
      })
    ) {
      actions.push("routines-paused");
    }

    let stoppedAgents = 0;
    if (options.stopAgents && !whileLocked && this.opts.listLive && this.opts.killPty) {
      const live = this.opts.listLive();
      for (const session of live) {
        try {
          await this.opts.killPty(session.ptyId);
          stoppedAgents += 1;
        } catch {
          /* best effort during lockdown */
        }
      }
      actions.push("agents-stopped");
    }

    if (options.lockApp && this.canUnlock()) {
      this.lock("lockdown");
      actions.push("app-locked");
    }

    const at = new Date(this.now()).toISOString();
    this.audit({
      category: "lockdown",
      action: "activate",
      outcome: failed.length ? "failed" : "ok",
      summary: failed.length
        ? `Activated Emergency Lockdown (${actions.join(", ")}), but could not switch off: ${failed.join(", ")}.`
        : `Activated Emergency Lockdown (${actions.join(", ")}).`,
      meta: { stoppedAgents, pausedRoutines, locked: this.locked, ...(whileLocked ? { whileLocked: true } : {}), ...(failed.length ? { failed: failed.join(",") } : {}) },
    });
    this.opts.emitTopics?.("settings", "security", "sync", "routines");
    return { at, actions, stoppedAgents, pausedRoutines, failed };
  }

  // ------------------------------------------------------------------ dock hygiene & triggers

  async clearDockData(): Promise<void> {
    await this.opts.clearDockData?.();
    this.audit({
      category: "policy",
      action: "clear-dock-data",
      outcome: "ok",
      summary: "Cleared Browser Dock cookies, storage, and cache.",
    });
  }

  /**
   * The person did something in a VibeForge window: a key, a click, the wheel, or bringing the
   * window forward. Nothing the window does by itself counts, so its own refreshes can't hold
   * the idle lock off.
   */
  recordActivity(): void {
    this.lastActivityAt = this.now();
  }

  /** Whether a lock trigger that listens to the desktop session (its lock, its idle hint) is on. */
  wantsSessionWatch(): boolean {
    const sec = this.sec();
    return sec.lockEnabled && (sec.lockOnSystemLock || sec.idleLockMinutes > 0);
  }

  checkIdle(): LockState | null {
    if (this.locked) return null;
    const sec = this.sec();
    if (!sec.lockEnabled || sec.idleLockMinutes <= 0 || !this.canUnlock()) return null;
    const limitSeconds = sec.idleLockMinutes * 60;
    const limitMs = limitSeconds * 1000;
    // Chromium's idle time reads 0 on most Wayland compositors; logind's hint covers the ones that set it.
    let systemIdleSeconds = 0;
    for (const read of [this.opts.getSystemIdleTime, this.opts.getSessionIdleTime]) {
      try {
        systemIdleSeconds = Math.max(systemIdleSeconds, Number(read?.() ?? 0) || 0);
      } catch {
        /* that source says nothing */
      }
    }
    const appIdleMs = Math.max(0, this.now() - this.lastActivityAt);
    if (systemIdleSeconds >= limitSeconds || appIdleMs >= limitMs) {
      return this.lock("idle");
    }
    return null;
  }

  onCloseToTray(): LockState | null {
    if (this.locked) return null;
    const sec = this.sec();
    if (sec.lockEnabled && sec.lockOnCloseToTray && this.canUnlock()) {
      return this.lock("close-to-tray");
    }
    return null;
  }

  onSystemLock(reason: "system-lock" | "suspend"): LockState | null {
    if (this.locked) return null;
    const sec = this.sec();
    if (sec.lockEnabled && sec.lockOnSystemLock && this.canUnlock()) {
      return this.lock(reason);
    }
    return null;
  }

  // ------------------------------------------------------------------ companion keyring sealing

  /** Migrate an existing plaintext companion token in settings.json into the OS keyring on startup. */
  migrateCompanionTokenToKeyring(): void {
    if (!this.keyring.isAvailable) return;
    const settings = this.opts.getSettings();
    if (!settings) return;
    const token = settings.companion.token;
    if (REAL_COMPANION_TOKEN.test(token)) {
      const sealed = this.keyring.sealCompanionToken(token);
      if (sealed === KEYRING_TOKEN_SENTINEL) {
        const next: Settings = { ...settings, companion: { ...settings.companion, token: KEYRING_TOKEN_SENTINEL } };
        if (this.opts.writeSettingsRaw) this.opts.writeSettingsRaw(next);
        else this.opts.saveSettings({ companion: { token: KEYRING_TOKEN_SENTINEL } });
      }
    }
  }

  /**
   * Prepare a `settings.save` patch so plaintext `companion.token` values from the renderer are
   * sealed in the OS keyring rather than written to `settings.json`.
   */
  prepareSettingsPatchForKeyring(patch: SettingsPatch): SettingsPatch {
    patch = this.prepareWebSearchKey(patch);
    if (!patch.companion || patch.companion.token === undefined) return patch;
    const incoming = patch.companion.token;
    if (incoming === "") {
      // Explicit code clear / regeneration: wipe any old secret from the OS keyring too.
      this.keyring.clearCompanionToken();
      return patch;
    }
    if (this.keyring.isAvailable && REAL_COMPANION_TOKEN.test(incoming)) {
      const sealed = this.keyring.sealCompanionToken(incoming);
      return { ...patch, companion: { ...patch.companion, token: sealed } };
    }
    return patch;
  }

  /**
   * After `service.saveSettings`, seal any newly auto-generated companion token into the OS keyring
   * and persist the sentinel back to `settings.json`, returning a hydrated Settings view for IPC.
   */
  finalizeSavedSettings(saved: Settings): Settings {
    if (saved.security.strictOffline) {
      this.closeRemoteScreens(SECURITY_ERRORS.offlineBlocked);
    }
    if (this.keyring.isAvailable && REAL_COMPANION_TOKEN.test(saved.companion.token)) {
      const realToken = saved.companion.token;
      const sealed = this.keyring.sealCompanionToken(realToken);
      if (sealed === KEYRING_TOKEN_SENTINEL) {
        const stored: Settings = { ...saved, companion: { ...saved.companion, token: KEYRING_TOKEN_SENTINEL } };
        if (this.opts.writeSettingsRaw) this.opts.writeSettingsRaw(stored);
        else this.opts.saveSettings({ companion: { token: KEYRING_TOKEN_SENTINEL } });
        return maskWebSearchKey({ ...stored, companion: { ...stored.companion, token: realToken } });
      }
    }
    return this.hydrateSettings(saved);
  }

  /**
   * 3.24.0 sealed one web search key for whichever service was picked. Give it to the service it
   * belongs to (`webKeyOwner`), under that service's own name in the keyring, once. One whose
   * service can't be told is dropped rather than handed to the wrong one.
   */
  migrateWebSearchKey(): void {
    const settings = this.opts.getSettings();
    const web = settings?.orchestrator.web;
    if (!settings || web?.key !== KEYRING_TOKEN_SENTINEL || !this.keyring.isAvailable) return;
    const key = this.keyring.takeLegacyWebSearchKey();
    const owner = key ? webKeyOwner(key, web.search) : null;
    const keys = { ...web.keys };
    if (owner && !keys[owner]) keys[owner] = this.keyring.sealWebSearchKey(key, owner);
    const next: Settings = { ...settings, orchestrator: { ...settings.orchestrator, web: { ...web, key: "", keys } } };
    if (this.opts.writeSettingsRaw) this.opts.writeSettingsRaw(next);
    else this.opts.saveSettings({ orchestrator: next.orchestrator });
  }

  /**
   * The search services' keys from the window, each on its own: the sentinel it was shown stands
   * for the key already saved; a new key is sealed in the OS keyring (or kept in the 0o600 settings
   * file without one); an empty one clears it from the keyring too. A service the window left out
   * keeps its key.
   */
  private prepareWebSearchKey(patch: SettingsPatch): SettingsPatch {
    const web = patch.orchestrator?.web;
    if (!patch.orchestrator || !web) return patch;
    // A key in 3.24.0's one slot belongs to the service picked with it.
    const moved = normalizeVibyWeb(web);
    const stored = this.opts.getSettings()?.orchestrator.web?.keys ?? {};
    const keys: NonNullable<VibyWebSettings["keys"]> = {};
    for (const service of WEB_KEY_SERVICES) {
      const raw = web.keys?.[service];
      const given = typeof raw === "string" ? raw.trim() : moved.keys?.[service];
      let key = stored[service] ?? "";
      if (given === "") {
        this.keyring.clearWebSearchKey(service);
        key = "";
      } else if (given !== undefined && given !== KEYRING_TOKEN_SENTINEL) {
        key = this.keyring.sealWebSearchKey(given, service);
      }
      if (key) keys[service] = key;
    }
    // Always with `keys`, empty too: left out, the keys saved before would stay.
    return { ...patch, orchestrator: { ...patch.orchestrator, web: { on: moved.on, search: moved.search, url: moved.url, key: moved.key, keys } } };
  }

  /** One search service's key, for a search: out of the keyring when it is sealed there. */
  resolveWebSearchKey(stored: string, service: VibyWebKeyService): string {
    return this.keyring.resolveWebSearchKey(stored, service);
  }

  /** Hydrate `KEYRING_TOKEN_SENTINEL` with the live decrypted pairing token for IPC/Companion use. */
  hydrateSettings(settings: Settings): Settings {
    settings = maskWebSearchKey(settings);
    if (settings.companion.token !== KEYRING_TOKEN_SENTINEL) return settings;
    const resolved = this.keyring.resolveCompanionToken(settings.companion.token);
    return {
      ...settings,
      companion: {
        ...settings.companion,
        token: resolved,
      },
    };
  }

  resolveCompanionToken(storedToken: string): string {
    return this.keyring.resolveCompanionToken(storedToken);
  }

  // ------------------------------------------------------------------ audit log

  audit(event: Omit<AuditEvent, "id" | "at">): AuditEvent {
    return this.auditLog.append(event);
  }

  auditList(query?: AuditQuery): AuditEvent[] {
    return this.auditLog.list(query);
  }

  auditClear(): void {
    this.auditLog.clear();
  }

  auditExport(query?: AuditQuery): string {
    return this.auditLog.exportJsonl(query);
  }

  dispose(): void {
    this.closeRemoteScreens("VibeForge quitting");
    purgeComputerCaptures(this.opts.dataRoot);
    this.stepUpGrants.clear();
    this.systemAuth.cancel();
  }
}

/** The window never sees a web search key: a saved one shows as the keyring sentinel, which a save keeps as it is. */
export function maskWebSearchKey(settings: Settings): Settings {
  const web = settings.orchestrator.web;
  if (!web || (!web.key && !web.keys)) return settings;
  const keys = Object.fromEntries(Object.entries(web.keys ?? {}).map(([service, key]) => [service, key ? KEYRING_TOKEN_SENTINEL : ""]));
  return { ...settings, orchestrator: { ...settings.orchestrator, web: { ...web, key: web.key ? KEYRING_TOKEN_SENTINEL : "", ...(web.keys ? { keys } : {}) } } };
}
