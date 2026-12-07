// Shared security types, defaults, normalization, and canonical error strings.
// Pure and Node-free so main process, core service, renderer, and tests share one contract.

export type ControlSocketPolicy = "full" | "voice-only" | "off";
export type IdleLockMinutes = 0 | 5 | 15 | 30;
export type PasscodeKind = "pin" | "passphrase";
export type LockReason = "launch" | "tray-wake" | "close-to-tray" | "idle" | "system-lock" | "suspend" | "manual" | "lockdown";
export type SystemAuthBackend = "polkit" | "fprintd" | "none";
export type KeyringBackend = "gnome_libsecret" | "kwallet" | "kwallet5" | "kwallet6" | "basic_text" | "dpapi" | "keychain" | "fallback-file" | "unknown";
export type SurfaceRiskLevel = "off" | "safe" | "elevated" | "high";
export type PostureSurfaceId = "viby" | "computer-use" | "phone" | "sync" | "agent-talk" | "control-socket" | "local-ai";
export type StepUpAction =
  | "disable-lock"
  | "enable-desktop-computer-use"
  | "viby-never-ask"
  | "enable-companion"
  | "sync-pair"
  | "edit-engines"
  | "loosen-security"
  | "edit-local-server";
export type AuditCategory = "auth" | "lockdown" | "phone" | "computer-use" | "viby" | "sync" | "control-socket" | "engines" | "policy";
export type AuditOutcome = "ok" | "denied" | "failed" | "info";

/** Sentinel kept in settings.json when companion.token is sealed inside Electron safeStorage. */
export const KEYRING_TOKEN_SENTINEL = "vf_keyring";

export const DEFAULT_PROTECTED_PATHS = [
  "~/.ssh",
  "~/.gnupg",
  "~/.aws",
  "~/.config/gh",
  "~/.netrc",
  "~/.npmrc",
  "~/.docker",
  "~/.kube",
  // VibeForge's own settings: the phone's pairing code and the coding CLIs' commands are in there.
  "~/.config/vibeforge",
  // The coding CLIs' saved sign-ins. Plan limits read them directly; nothing Viby runs needs to.
  "~/.claude/.credentials.json",
  "~/.codex/auth.json",
  "~/.grok/auth.json",
  ".env*",
  "*.pem",
] as const;

export const IDLE_LOCK_OPTIONS: readonly IdleLockMinutes[] = [0, 5, 15, 30];

export const CONTROL_SOCKET_POLICIES: readonly ControlSocketPolicy[] = ["full", "voice-only", "off"];

/** Canonical English error sentences shared between core, Electron main process, and i18n (`core.security.*`). */
export const SECURITY_ERRORS = {
  locked: "VibeForge is locked.",
  stepUpRequired: "Confirm your passcode to make this change.",
  noPasscode: "Set a passcode before turning on App Lock.",
  pinInvalid: "PIN must be 4 to 12 digits.",
  passphraseInvalid: "Passphrase must be 6 to 128 characters.",
  offlineBlocked: "Blocked while Strict Offline Mode is on.",
  dockLocalOnly: "Only localhost addresses are allowed in Settings → Security.",
  protectedPath: "Blocked by Protected Paths in Settings → Security.",
  remotePaused: "Paused while VibeForge is locked.",
  controlOff: "Control socket is disabled in Settings → Security.",
  controlVoiceOnly: "Control socket is set to voice-only in Settings → Security.",
  systemAuthUnavailable: "System authentication is not available on this machine.",
} as const;

export interface SecuritySettings {
  lockEnabled: boolean;
  lockOnLaunch: boolean;
  lockOnCloseToTray: boolean;
  idleLockMinutes: IdleLockMinutes;
  lockOnSystemLock: boolean;
  systemAuthEnabled: boolean;
  pauseRemoteWhenLocked: boolean;
  redactNotificationsWhenLocked: boolean;
  stepUpAuth: boolean;
  privacyMode: boolean;
  secretScrubbing: boolean;
  controlSocketPolicy: ControlSocketPolicy;
  companionReadOnly: boolean;
  companionPauseWhenLocked: boolean;
  dockEphemeral: boolean;
  dockLocalhostOnly: boolean;
  strictOffline: boolean;
  protectedPaths: string[];
}

export interface SystemAuthAvailability {
  available: boolean;
  fingerprint: boolean;
  backend: SystemAuthBackend;
  reason: string | null;
}

/** Safe to return while locked: contains zero workspace, agent, run, path, or secret data. */
export interface LockState {
  locked: boolean;
  enabled: boolean;
  hasPasscode: boolean;
  passcodeKind: PasscodeKind | null;
  systemAuthAllowed: boolean;
  systemAuth: SystemAuthAvailability;
  reason: LockReason | null;
  lockedAt: string | null;
  cooldownMs: number;
  failedAttempts: number;
  language: string;
  runningCount: number;
  remotePaused: boolean;
}

export interface AuthResult {
  ok: boolean;
  reason?: "invalid" | "cooldown" | "no-passcode" | "system-unavailable" | "system-cancelled" | "system-failed";
  cooldownMs?: number;
  failedAttempts?: number;
  error?: string;
}

export interface StepUpAuthResult extends AuthResult {
  token?: string;
  expiresAt?: number;
}

export interface KeyringStatus {
  available: boolean;
  backend: KeyringBackend;
  storedKeys: string[];
  usingFallback: boolean;
  /** A system keyring is there but could not be used (locked, say): the fallback is in use, and Settings says why. */
  foundButUnused: boolean;
}

export interface PostureSurface {
  id: PostureSurfaceId;
  /** Exact section id in src/ui/settings-sections.ts: orchestrator | computer-use | phone | sync | together | security | local */
  settingsSection: string;
  active: boolean;
  level: SurfaceRiskLevel;
  detailKey: string;
  count?: number;
}

export interface PostureSummary {
  overall: Exclude<SurfaceRiskLevel, "off">;
  lockdownActive: boolean;
  surfaces: PostureSurface[];
}

export interface SecurityStatus {
  lock: LockState;
  posture: PostureSummary;
  keyring: KeyringStatus;
  privacyMode: boolean;
  strictOffline: boolean;
  remotePaused: boolean;
  auditCount: number;
}

export interface LockdownOptions {
  stopAgents?: boolean;
  lockApp?: boolean;
}

export interface LockdownResult {
  at: string;
  actions: string[];
  stoppedAgents: number;
  /** Routines that were on and are now paused, until the person turns them back on. */
  pausedRoutines: number;
  /** What could not be switched off (the rest was); empty when everything went. */
  failed: string[];
}

export interface AuditEvent {
  id: string;
  at: string;
  category: AuditCategory;
  action: string;
  outcome: AuditOutcome;
  summary: string;
  meta?: Record<string, string | number | boolean>;
}

export interface AuditQuery {
  category?: AuditCategory | "all";
  outcome?: AuditOutcome | "all";
  search?: string;
  limit?: number;
}

export function defaultSecuritySettings(): SecuritySettings {
  return {
    lockEnabled: false,
    lockOnLaunch: true,
    lockOnCloseToTray: true,
    idleLockMinutes: 15,
    lockOnSystemLock: true,
    systemAuthEnabled: false,
    pauseRemoteWhenLocked: false,
    redactNotificationsWhenLocked: true,
    stepUpAuth: false,
    privacyMode: false,
    secretScrubbing: true,
    controlSocketPolicy: "full",
    companionReadOnly: false,
    companionPauseWhenLocked: false,
    dockEphemeral: false,
    dockLocalhostOnly: false,
    strictOffline: false,
    protectedPaths: [...DEFAULT_PROTECTED_PATHS],
  };
}

/** Clean a protected-paths list: deduplicate, strip empty/control lines, cap length. */
export function normalizeProtectedPathList(value: unknown, fallback: readonly string[] = DEFAULT_PROTECTED_PATHS): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const clean = item.trim().replace(/\\/g, "/");
    if (!clean || clean.length > 260 || /[\r\n\0]/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 100) break;
  }
  return out;
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function normalizeIdleLockMinutes(value: unknown, fallback: IdleLockMinutes): IdleLockMinutes {
  return value === 0 || value === 5 || value === 15 || value === 30 ? value : fallback;
}

function normalizeControlSocketPolicy(value: unknown, fallback: ControlSocketPolicy): ControlSocketPolicy {
  return value === "full" || value === "voice-only" || value === "off" ? value : fallback;
}

export function normalizeSecuritySettings(value: unknown, defaults: SecuritySettings = defaultSecuritySettings()): SecuritySettings {
  const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Partial<SecuritySettings>) : {};
  return {
    lockEnabled: asBool(raw.lockEnabled, defaults.lockEnabled),
    lockOnLaunch: asBool(raw.lockOnLaunch, defaults.lockOnLaunch),
    lockOnCloseToTray: asBool(raw.lockOnCloseToTray, defaults.lockOnCloseToTray),
    idleLockMinutes: normalizeIdleLockMinutes(raw.idleLockMinutes, defaults.idleLockMinutes),
    lockOnSystemLock: asBool(raw.lockOnSystemLock, defaults.lockOnSystemLock),
    systemAuthEnabled: asBool(raw.systemAuthEnabled, defaults.systemAuthEnabled),
    pauseRemoteWhenLocked: asBool(raw.pauseRemoteWhenLocked, defaults.pauseRemoteWhenLocked),
    redactNotificationsWhenLocked: asBool(raw.redactNotificationsWhenLocked, defaults.redactNotificationsWhenLocked),
    stepUpAuth: asBool(raw.stepUpAuth, defaults.stepUpAuth),
    privacyMode: asBool(raw.privacyMode, defaults.privacyMode),
    secretScrubbing: asBool(raw.secretScrubbing, defaults.secretScrubbing),
    controlSocketPolicy: normalizeControlSocketPolicy(raw.controlSocketPolicy, defaults.controlSocketPolicy),
    companionReadOnly: asBool(raw.companionReadOnly, defaults.companionReadOnly),
    companionPauseWhenLocked: asBool(raw.companionPauseWhenLocked, defaults.companionPauseWhenLocked),
    dockEphemeral: asBool(raw.dockEphemeral, defaults.dockEphemeral),
    dockLocalhostOnly: asBool(raw.dockLocalhostOnly, defaults.dockLocalhostOnly),
    strictOffline: asBool(raw.strictOffline, defaults.strictOffline),
    protectedPaths: normalizeProtectedPathList(raw.protectedPaths, defaults.protectedPaths),
  };
}

/** Validate a PIN (4–12 ASCII digits) or passphrase (6–128 printable chars, not whitespace-only). */
export function validatePasscodeInput(kind: PasscodeKind, secret: string): { ok: true } | { ok: false; error: string } {
  if (typeof secret !== "string") {
    return { ok: false, error: kind === "pin" ? SECURITY_ERRORS.pinInvalid : SECURITY_ERRORS.passphraseInvalid };
  }
  if (kind === "pin") {
    return /^\d{4,12}$/.test(secret) ? { ok: true } : { ok: false, error: SECURITY_ERRORS.pinInvalid };
  }
  if (secret.length < 6 || secret.length > 128 || /[\x00-\x1f\x7f]/.test(secret) || secret.trim().length === 0) {
    return { ok: false, error: SECURITY_ERRORS.passphraseInvalid };
  }
  return { ok: true };
}

const SAFE_ENV_SAMPLE = /^\.env\.(?:example|sample|template)$/i;

function escapeGlobChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function simpleGlobSource(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i += 1) {
    if (glob[i] === "*" && glob[i + 1] === "*") {
      out += ".*";
      i += 1;
    } else if (glob[i] === "*") {
      out += "[^/]*";
    } else if (glob[i] === "?") {
      out += "[^/]";
    } else {
      out += escapeGlobChar(glob[i]);
    }
  }
  return out;
}

/**
 * Pure, Node-free protected-path token check for risk classification in shared/renderer code.
 * Full filesystem + symlink enforcement lives in `src/core/protected-paths.ts`.
 */
export function textReferencesProtectedPath(
  text: string,
  patterns: readonly string[] = DEFAULT_PROTECTED_PATHS,
): string | null {
  if (!text.trim() || !patterns.length) return null;
  const rawTokens = text
    .replace(/['"`]/g, " ")
    .split(/[\s;|&<>()]+/)
    .filter(Boolean);
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    tokens.push(tok);
    const eq = tok.indexOf("=");
    if (eq >= 0 && eq < tok.length - 1) tokens.push(tok.slice(eq + 1));
    if (tok.includes(":") && !/^[a-z]+:\/\//i.test(tok)) {
      for (const part of tok.split(":")) if (part) tokens.push(part);
    }
  }
  for (const rawPat of patterns) {
    const pat = rawPat.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!pat) continue;
    const isHomePat = pat.startsWith("~/");
    const homeSuffix = isHomePat ? pat.slice(2) : "";
    const hasSlash = pat.includes("/");
    const segRegex = !hasSlash ? new RegExp(`^${simpleGlobSource(pat)}$`) : null;
    const pathRegex = hasSlash
      ? new RegExp(`(?:^|/)${simpleGlobSource(isHomePat ? homeSuffix : pat.replace(/^\/+/, ""))}(?:$|/)`)
      : null;

    for (const rawTok of tokens) {
      const tok = rawTok.replace(/\\/g, "/").replace(/^\$\{?HOME\}?(?=\/|$)/, "~").replace(/^[,(\[{]+|[,)\]}]+$/g, "");
      if (!tok || (tok.startsWith("-") && !tok.includes("/") && !tok.includes("~"))) continue;
      const parts = tok.split("/").filter(Boolean);
      const base = parts.at(-1) ?? "";
      if (base && SAFE_ENV_SAMPLE.test(base) && !/(?:example|sample|template)/i.test(pat)) continue;
      if (isHomePat) {
        if (tok === pat || tok.startsWith(`${pat}/`) || pathRegex?.test(tok)) return pat;
      } else if (pathRegex) {
        if (pathRegex.test(tok)) return pat;
      } else if (segRegex) {
        if (parts.some((seg) => segRegex.test(seg))) return pat;
      }
    }
  }
  return null;
}
