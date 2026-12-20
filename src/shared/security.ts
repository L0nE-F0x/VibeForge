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
  | "viby-full-control"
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
  /**
   * Pairing codes expire (off by default): a new phone or desktop can pair only within
   * PAIRING_CODE_MS of the code being made, or of this being turned on. Paired devices stay paired.
   */
  companionCodeExpires: boolean;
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

/** How long a pairing code works once made, while Pairing codes expire is on. */
export const PAIRING_CODE_MS = 5 * 60_000;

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
    companionCodeExpires: false,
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
    companionCodeExpires: asBool(raw.companionCodeExpires, defaults.companionCodeExpires),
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

const SAFE_ENV_SAMPLES = /^\.env\.(?:example|sample|template)$/i;

export interface PureProtectedPathOptions {
  homeDir?: string;
  cwd?: string;
}

function escapeGlobChar(ch: string): string {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/** Translate a glob (`*`, `**`, `?`) into a POSIX-path regex body. */
export function globToRegexSource(glob: string): string {
  let out = "";
  let i = 0;
  while (i < glob.length) {
    if (glob[i] === "*" && glob[i + 1] === "*") {
      const prevSlash = i === 0 || glob[i - 1] === "/";
      const nextSlash = glob[i + 2] === "/";
      if (prevSlash && nextSlash) {
        out += "(?:.+/)?";
        i += 3;
        continue;
      }
      out += ".*";
      i += 2;
      continue;
    }
    if (glob[i] === "*") {
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (glob[i] === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    out += escapeGlobChar(glob[i]);
    i += 1;
  }
  return out;
}

function hasGlobMeta(pattern: string): boolean {
  return /[*?]/.test(pattern);
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function posixIsAbsolute(p: string): boolean {
  return p.startsWith("/");
}

function posixNormalize(raw: string): string {
  const posix = toPosix(raw);
  const abs = posix.startsWith("/");
  const stack: string[] = [];
  for (const seg of posix.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length && stack[stack.length - 1] !== "..") stack.pop();
      else if (!abs) stack.push("..");
    } else {
      stack.push(seg);
    }
  }
  const joined = stack.join("/");
  if (abs) return `/${joined}`;
  return joined || ".";
}

function posixResolve(...parts: string[]): string {
  let resolved = "";
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = toPosix(parts[i] ?? "");
    if (!part) continue;
    resolved = resolved ? `${part}/${resolved}` : part;
    if (part.startsWith("/")) break;
  }
  return posixNormalize(resolved);
}

function posixBasename(p: string): string {
  const clean = toPosix(p).replace(/\/+$/, "");
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

function posixIsInside(parent: string, child: string): boolean {
  const p = posixResolve(parent).replace(/\/+$/, "") || "/";
  const c = posixResolve(child).replace(/\/+$/, "") || "/";
  if (p === "/") return c.startsWith("/");
  return c === p || c.startsWith(`${p}/`);
}

function posixRelativeInside(from: string, to: string): string {
  const p = posixResolve(from).replace(/\/+$/, "") || "/";
  const c = posixResolve(to).replace(/\/+$/, "") || "/";
  if (c === p) return "";
  return p === "/" ? c.slice(1) : c.slice(p.length + 1);
}

function expandTildePure(raw: string, homeDir: string): string {
  const clean = toPosix(raw).trim();
  if (clean === "~") return posixResolve(homeDir);
  if (clean.startsWith("~/")) return posixResolve(homeDir, clean.slice(2));
  return clean;
}

function isSafeEnvSample(targetBase: string, rawPattern: string): boolean {
  if (!SAFE_ENV_SAMPLES.test(targetBase)) return false;
  return !/(?:example|sample|template)/i.test(rawPattern);
}

/** Pure single-pattern match on a single candidate path string (Node-free). */
export function matchSingleProtectedPattern(candidate: string, rawPattern: string, homeDir: string, cwd?: string): boolean {
  const pattern = toPosix(rawPattern).trim().replace(/\/+$/, "");
  if (!pattern) return false;

  const expandedCandidate = expandTildePure(candidate, homeDir);
  const absCandidate = posixIsAbsolute(expandedCandidate)
    ? posixResolve(expandedCandidate)
    : cwd
      ? posixResolve(cwd, expandedCandidate)
      : null;
  const posixCandidate = (absCandidate ?? expandedCandidate).replace(/\/+$/, "");
  const relPosix =
    cwd && absCandidate && posixIsInside(cwd, absCandidate)
      ? posixRelativeInside(cwd, absCandidate)
      : expandedCandidate.replace(/^\.\/+/, "").replace(/^\/+/, "");
  const segments = posixCandidate.split("/").filter(Boolean);
  const base = segments.at(-1) ?? "";

  if (base && isSafeEnvSample(base, pattern)) return false;

  // 1. Home-anchored (`~/...`) or absolute (`/etc/...`) pattern
  if (pattern === "~" || pattern.startsWith("~/") || pattern.startsWith("/")) {
    const expandedPat = posixResolve(expandTildePure(pattern, homeDir)).replace(/\/+$/, "");
    if (!absCandidate) return false;
    const absPosix = absCandidate.replace(/\/+$/, "");
    if (!hasGlobMeta(expandedPat)) {
      return absPosix === expandedPat || absPosix.startsWith(`${expandedPat}/`);
    }
    const regex = new RegExp(`^${globToRegexSource(expandedPat)}(?:$|/)`);
    return regex.test(absPosix);
  }

  // 2. Pattern with `/` (path glob, e.g. `.config/gh`, `secrets/*.key`, `**/*.pem`)
  if (pattern.includes("/")) {
    const cleanedPat = pattern.replace(/^\.\/+/, "");
    const source = globToRegexSource(cleanedPat);
    const anchored = new RegExp(`^${source}(?:$|/)`);
    const anywhere = new RegExp(`(?:^|/)${source}(?:$|/)`);
    return anchored.test(relPosix) || anywhere.test(relPosix) || anywhere.test(posixCandidate);
  }

  // 3. Single-segment name or filename glob (e.g. `.env*`, `*.pem`, `.ssh`)
  const segRegex = new RegExp(`^${globToRegexSource(pattern)}$`);
  return segments.some((segment) => segRegex.test(segment));
}

export function matchProtectedPathPure(
  targetPath: string,
  patterns: readonly string[],
  opts: PureProtectedPathOptions = {},
): string | null {
  if (!targetPath || !patterns.length) return null;
  const homeDir = opts.homeDir ?? "/home/__vf_home__";
  const raw = targetPath.trim();
  if (!raw) return null;
  const expanded = expandTildePure(raw, homeDir);
  const abs = posixIsAbsolute(expanded) ? posixResolve(expanded) : opts.cwd ? posixResolve(opts.cwd, expanded) : null;
  const candidates = [...new Set(abs ? [raw, expanded, abs] : [raw, expanded])];
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim();
    if (!pattern) continue;
    for (const candidate of candidates) {
      if (matchSingleProtectedPattern(candidate, pattern, homeDir, opts.cwd)) return pattern;
    }
  }
  return null;
}

interface CommandWord {
  text: string;
  /** Some of it was inside quotes, so it may be a command of its own. */
  quoted: boolean;
}

function splitCommands(command: string): CommandWord[][] {
  const commands: CommandWord[][] = [];
  let words: CommandWord[] = [];
  let cur = "";
  let quoted = false;
  let started = false;
  let quote: "'" | '"' | null = null;
  const push = () => {
    if (started) words.push({ text: cur, quoted });
    cur = "";
    quoted = false;
    started = false;
  };
  const end = () => {
    push();
    if (words.length) commands.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        cur += command[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      quoted = true;
      started = true;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      cur += command[i + 1];
      started = true;
      i += 1;
      continue;
    }
    if (/[;|&()`\n\r]/.test(ch)) {
      end();
      continue;
    }
    if (/[\s<>]/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
    started = true;
  }
  end();
  return commands.map((list) => list.filter((word) => word.text));
}

const RUNS_NEXT_WORD = /^(?:-[A-Za-z]{0,3}c|--command|--eval|eval|-exec|-execdir)$/;
const RUNS_NEXT_WORD_OF_SCRIPT = /^-[A-Za-z]{0,3}[er]$/;
const SCRIPT_RUNNERS = new Set(["node", "nodejs", "deno", "bun", "perl", "ruby", "php", "lua", "Rscript", "osascript"]);

function commandsOf(command: string, depth = 0): CommandWord[][] {
  const out: CommandWord[][] = [];
  for (const words of splitCommands(command)) {
    out.push(words);
    if (depth >= 3) continue;
    const script = words.some((word) => SCRIPT_RUNNERS.has(posixBasename(word.text)));
    words.forEach((word, index) => {
      const before = words[index - 1]?.text ?? "";
      if (word.quoted && (RUNS_NEXT_WORD.test(before) || (script && RUNS_NEXT_WORD_OF_SCRIPT.test(before)) || /\$\(|`/.test(word.text))) {
        out.push(...commandsOf(word.text, depth + 1));
      }
    });
  }
  return out;
}

function expandVariables(text: string, known: Map<string, string>, homeDir: string, cwd: string | undefined): string {
  const home = posixResolve(homeDir);
  const builtin = (name: string): string | undefined => {
    if (name === "HOME") return home;
    if (name === "USER" || name === "LOGNAME") return posixBasename(home);
    if (name === "PWD") return cwd ? posixResolve(cwd) : undefined;
    if (name === "XDG_CONFIG_HOME") return `${home}/.config`;
    if (name === "XDG_DATA_HOME") return `${home}/.local/share`;
    return undefined;
  };
  const user = posixBasename(home);
  const out = text.replace(/\$\{([A-Za-z_]\w*)(?::?[-=+?][^}]*)?\}|\$([A-Za-z_]\w*)/g, (whole, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare ?? "";
    return known.get(name) ?? builtin(name) ?? whole;
  });
  return out === `~${user}` || out.startsWith(`~${user}/`) ? `~${out.slice(user.length + 1)}` : out;
}

/** `a.{b,c}` written out as `a.b` and `a.c`, sixteen at most. */
export function expandProtectedBraces(text: string): string[] {
  let out = [text];
  for (let round = 0; round < 4; round += 1) {
    const next: string[] = [];
    let changed = false;
    for (const item of out) {
      const group = /\{([^{}]*,[^{}]*)\}/.exec(item);
      if (!group || next.length >= 16) {
        next.push(item);
        continue;
      }
      changed = true;
      for (const choice of group[1].split(",")) next.push(item.slice(0, group.index) + choice + item.slice(group.index + group[0].length));
    }
    out = next.slice(0, 16);
    if (!changed) break;
  }
  return out;
}

function globsMeet(a: string, b: string): boolean {
  const seen = new Map<number, boolean>();
  const meet = (i: number, j: number): boolean => {
    const key = i * (b.length + 1) + j;
    const known = seen.get(key);
    if (known !== undefined) return known;
    let result: boolean;
    if (i === a.length && j === b.length) result = true;
    else if (a[i] === "*") result = meet(i + 1, j) || (j < b.length && meet(i, j + 1));
    else if (b[j] === "*") result = meet(i, j + 1) || (i < a.length && meet(i + 1, j));
    else if (i === a.length || j === b.length) result = false;
    else result = (a[i] === "?" || b[j] === "?" || a[i] === b[j]) && meet(i + 1, j + 1);
    seen.set(key, result);
    return result;
  };
  return meet(0, 0);
}

function sharesLetters(a: string, b: string, least: number): boolean {
  for (const run of a.split(/[*?]+/)) {
    for (let i = 0; i + least <= run.length; i += 1) if (b.includes(run.slice(i, i + least))) return true;
  }
  return false;
}

function globAimsAt(glob: string, target: string, loose = false): boolean {
  const g = glob.replace(/\[[^\]/]*\]/g, "?").replace(/\*{2,}/g, "*");
  const t = target.replace(/\*{2,}/g, "*");
  if (!hasGlobMeta(g)) return hasGlobMeta(t) ? new RegExp(`^${globToRegexSource(t)}$`).test(g) : g === t;
  if (t.startsWith(".") && /^[*?]/.test(g)) return false;
  if (!globsMeet(g, t)) return false;
  if (loose) return true;
  const letters = g.replace(/[*?]/g, "");
  if (!letters) return false;
  if (!hasGlobMeta(t)) return true;
  return sharesLetters(g, t.replace(/[*?]/g, "\n"), 2) || (letters === "." && t.startsWith("."));
}

function segmentsOf(posixPath: string): string[] {
  return posixPath.split("/").filter((part) => part && part !== ".");
}

function absoluteOf(word: string, homeDir: string, base: string | undefined): string | null {
  const expanded = expandTildePure(word, homeDir);
  if (posixIsAbsolute(expanded)) return posixResolve(expanded);
  return base ? posixResolve(base, expanded) : null;
}

function isAnchored(pattern: string): boolean {
  return pattern === "~" || pattern.startsWith("~/") || pattern.startsWith("/");
}

/** The first pattern a word holding glob/bracket characters is aimed at (Node-free). */
export function globTouchesProtectedPure(
  rawWord: string,
  patterns: readonly string[],
  homeDir: string,
  bases: readonly (string | undefined)[],
): string | null {
  const word = rawWord.replace(/\[[^\]/]*\]/g, "?");
  for (const rawPattern of patterns) {
    const pattern = toPosix(rawPattern).trim().replace(/\/+$/, "");
    if (!pattern) continue;
    if (isAnchored(pattern)) {
      const want = segmentsOf(posixResolve(expandTildePure(pattern, homeDir)));
      for (const base of bases) {
        const abs = absoluteOf(word, homeDir, base);
        if (!abs) continue;
        const have = segmentsOf(abs);
        if (have.length >= want.length && want.every((part, index) => globAimsAt(have[index], part))) return rawPattern;
      }
      continue;
    }
    const have = segmentsOf(toPosix(word).replace(/^~\//, ""));
    const want = segmentsOf(pattern.replace(/^\.\/+/, ""));
    for (let from = 0; from + want.length <= have.length; from += 1) {
      const window = have.slice(from, from + want.length);
      if (window.some(hasGlobMeta) && want.every((part, index) => globAimsAt(window[index], part))) {
        const base = window.at(-1) ?? "";
        if (!(SAFE_ENV_SAMPLES.test(base) && !/(?:example|sample|template)/i.test(pattern))) return rawPattern;
      }
    }
  }
  return null;
}

const SWEEPERS = new Set(["tar", "bsdtar", "zip", "7z", "7za", "rsync", "find", "fd", "fdfind", "rg", "ag", "ack", "tree", "mv", "restic", "borg", "rclone"]);
const RECURSIVE_SWEEPERS = new Set(["cp", "scp", "grep", "egrep", "fgrep", "rm", "chmod", "chown", "chgrp", "ls"]);
const LAST_IS_TARGET = new Set(["cp", "scp", "rsync", "mv"]);

function sweepTouchesProtected(words: readonly string[], patterns: readonly string[], homeDir: string, dir: string | undefined): string | null {
  const at = words.findIndex((word) => SWEEPERS.has(posixBasename(word)) || RECURSIVE_SWEEPERS.has(posixBasename(word)));
  if (at < 0) return null;
  const name = posixBasename(words[at]);
  const args = words.slice(at + 1);
  const flags = args.filter((arg) => arg.startsWith("-"));
  if (RECURSIVE_SWEEPERS.has(name)) {
    const letters = name === "cp" ? /[rRa]/ : name === "ls" || name === "chmod" || name === "chown" || name === "chgrp" ? /R/ : /[rR]/;
    const recursive = flags.some((flag) => flag === "--recursive" || flag === "--dereference-recursive" || (name === "cp" && flag === "--archive") || (/^-[A-Za-z]+$/.test(flag) && letters.test(flag)));
    if (!recursive) return null;
  }
  let from = 0;
  if (name === "tar" || name === "bsdtar") {
    const mode = `${args[0]?.startsWith("-") ? "" : (args[0] ?? "")}${flags.filter((flag) => /^-[A-Za-z]+$/.test(flag)).join("")}`;
    if (flags.some((flag) => flag === "--extract" || flag === "--get" || flag === "--list") || (/[xt]/.test(mode) && !/c/.test(mode))) return null;
    if (args[0] && !args[0].startsWith("-")) from = 1;
  }
  const anchored = patterns
    .map((raw) => ({ raw, pattern: toPosix(raw).trim().replace(/\/+$/, "") }))
    .filter(({ pattern }) => isAnchored(pattern))
    .map(({ raw, pattern }) => ({ raw, want: segmentsOf(posixResolve(expandTildePure(pattern, homeDir))) }));
  if (!anchored.length) return null;
  const paths: string[] = [];
  let base = dir;
  const based: (string | undefined)[] = [];
  for (let i = from; i < args.length; i += 1) {
    const arg = args[i];
    if ((arg === "-C" || arg === "--directory" || arg === "--cd") && args[i + 1]) {
      base = absoluteOf(args[i + 1], homeDir, base) ?? base;
      i += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    paths.push(arg);
    based.push(base);
  }
  let first = name === "zip" || name === "7z" || name === "7za" ? 1 : 0;
  let last = paths.length;
  if (LAST_IS_TARGET.has(name) && !flags.some((flag) => flag === "-t" || flag.startsWith("--target-directory"))) last -= 1;
  for (; first < last; first += 1) {
    if (/^[^/~.][^/]*:/.test(paths[first])) continue;
    const abs = absoluteOf(paths[first], homeDir, based[first]);
    if (!abs) continue;
    const have = segmentsOf(abs);
    for (const { raw, want } of anchored) {
      if (have.length < want.length && have.every((part, index) => globAimsAt(part, want[index], true))) return raw;
    }
  }
  return null;
}

const CREDENTIAL_COMMANDS: readonly { words: readonly string[]; flag?: RegExp; store: string }[] = [
  { words: ["gh", "auth", "token"], store: "~/.config/gh/hosts.yml" },
  { words: ["gh", "auth", "status"], flag: /^(?:-t|--show-token)$/, store: "~/.config/gh/hosts.yml" },
  { words: ["aws", "configure", "export-credentials"], store: "~/.aws/credentials" },
  { words: ["gpg"], flag: /^--export-secret-(?:sub)?keys$/, store: "~/.gnupg/private-keys-v1.d" },
  { words: ["gpg2"], flag: /^--export-secret-(?:sub)?keys$/, store: "~/.gnupg/private-keys-v1.d" },
  { words: ["kubectl", "config", "view"], flag: /^--(?:raw|flatten)$/, store: "~/.kube/config" },
];

function credentialCommandTouchesProtected(words: readonly string[], patterns: readonly string[], homeDir: string): string | null {
  for (const entry of CREDENTIAL_COMMANDS) {
    const at = words.findIndex((word) => posixBasename(word) === entry.words[0]);
    if (at < 0) continue;
    const rest = words.slice(at + 1);
    const plain = rest.filter((word) => !word.startsWith("-"));
    if (!entry.words.slice(1).every((word, index) => plain[index] === word)) continue;
    if (entry.flag && !rest.some((word) => entry.flag?.test(word))) continue;
    const hit = matchProtectedPathPure(entry.store, patterns, { homeDir });
    if (hit) return hit;
  }
  return null;
}

export interface CommandProtectedMatchOptions extends PureProtectedPathOptions {
  /** Optional filesystem/symlink-aware matcher injected by Node callers (`src/core/protected-paths.ts`). */
  matchPath?: (candidate: string, patterns: readonly string[], cwd: string | undefined) => string | null;
}

/**
 * Pure, Node-free lexical/glob/bracket/brace/variable/sweep/credential-command protected-path matcher.
 * Shared between risk classification (`src/shared/orchestrator-risk.ts`) and runtime enforcement
 * (`src/core/protected-paths.ts`, which adds `os.homedir()` and `fs.realpathSync` symlink resolution).
 */
export function commandTouchesProtectedPathPure(
  command: string,
  patterns: readonly string[],
  opts: CommandProtectedMatchOptions = {},
): string | null {
  if (!command.trim() || !patterns.length) return null;
  const homeDir = opts.homeDir ?? "/home/__vf_home__";
  const matchFn = opts.matchPath ?? ((cleaned: string, pats: readonly string[], base: string | undefined) => matchProtectedPathPure(cleaned, pats, { homeDir, cwd: base }));
  const known = new Map<string, string>();
  let moved: string | undefined;
  for (const command_ of commandsOf(command)) {
    const words = command_.map((word) => expandVariables(word.text, known, homeDir, moved ?? opts.cwd));
    const bases = moved ? [opts.cwd, moved] : [opts.cwd];
    for (const [index, rawToken] of words.entries()) {
      const elsewhere = /^(?:-C|--directory|--cd|--cwd)$/.test(words[index - 1] ?? "") ? rawToken : /^--(?:directory|cd|cwd)=(.+)$/.exec(rawToken)?.[1];
      const there = elsewhere ? absoluteOf(elsewhere, homeDir, moved ?? opts.cwd) : null;
      if (there) bases.push(there);
      const pieces = [rawToken];
      const eqIdx = rawToken.indexOf("=");
      if (eqIdx >= 0 && eqIdx < rawToken.length - 1) {
        pieces.push(rawToken.slice(eqIdx + 1));
      }
      if (rawToken.includes(":") && !/^[a-z]+:\/\//i.test(rawToken)) {
        for (const part of rawToken.split(":")) if (part) pieces.push(part);
      }
      for (const rawPiece of pieces.flatMap(expandProtectedBraces)) {
        const cleaned = rawPiece.replace(/^[,(\[{]+|[,)\]}]+$/g, "");
        if (!cleaned || cleaned === "-" || cleaned === "--") continue;
        if (cleaned.startsWith("-") && !cleaned.includes("/") && !cleaned.includes("~")) continue;
        for (const base of bases) {
          const hit = matchFn(cleaned, patterns, base);
          if (hit) return hit;
        }
        for (const glob of cleaned === rawPiece ? [cleaned] : [cleaned, rawPiece]) {
          const hit = /[*?[]/.test(glob) ? globTouchesProtectedPure(glob, patterns, homeDir, bases) : null;
          if (hit) return hit;
        }
      }
      const assigned = /^([A-Za-z_]\w*)=(.*)$/s.exec(rawToken);
      if (assigned) known.set(assigned[1], assigned[2]);
    }
    const hit = sweepTouchesProtected(words, patterns, homeDir, moved ?? opts.cwd) ?? credentialCommandTouchesProtected(words, patterns, homeDir);
    if (hit) return hit;
    const head = posixBasename(words[0] ?? "");
    if (head === "cd" || head === "pushd") {
      const target = words.slice(1).find((word) => !word.startsWith("-") || word === "-");
      if (target !== "-") moved = absoluteOf(target ?? "~", homeDir, moved ?? opts.cwd) ?? moved;
    }
  }
  return null;
}

/** Pure copy-setup pattern check against protected paths (glob- and brace-aware). */
export function copyPatternTouchesProtectedPure(
  copyPatterns: readonly string[],
  protectedPaths: readonly string[],
  opts: PureProtectedPathOptions & { allowDefaultEnv?: boolean } = {},
): string | null {
  if (!copyPatterns.length || !protectedPaths.length) return null;
  const homeDir = opts.homeDir ?? "/home/__vf_home__";
  const filteredProtected = opts.allowDefaultEnv ? protectedPaths.filter((p) => p.trim() !== ".env*") : protectedPaths;
  if (!filteredProtected.length) return null;
  for (const pat of copyPatterns) {
    const clean = pat.trim().replace(/^!/, "");
    if (!clean) continue;
    const samples = [clean, clean.replace(/\*/g, "secret").replace(/\?/g, "x")];
    for (const sample of samples) {
      const hit = matchProtectedPathPure(sample, filteredProtected, { homeDir, cwd: opts.cwd });
      if (hit) return hit;
    }
    if (/[*?[]/.test(clean)) {
      const hit = expandProtectedBraces(clean)
        .map((item) => globTouchesProtectedPure(item, filteredProtected, homeDir, [opts.cwd]))
        .find((found) => found !== null);
      if (hit) return hit;
    }
    if (clean === "*" || clean === "**" || clean === "**/*") {
      const relProtected = filteredProtected.find((p) => !p.startsWith("~") && !p.startsWith("/"));
      if (relProtected) return relProtected;
    }
  }
  return null;
}

/**
 * Pure, Node-free protected-path token/glob/command check for risk classification in shared/renderer code.
 * Full filesystem + symlink enforcement lives in `src/core/protected-paths.ts`.
 */
export function textReferencesProtectedPath(
  text: string,
  patterns: readonly string[] = DEFAULT_PROTECTED_PATHS,
  opts: PureProtectedPathOptions = {},
): string | null {
  if (!text.trim() || !patterns.length) return null;
  if (opts.homeDir) {
    return commandTouchesProtectedPathPure(text, patterns, opts);
  }
  // Without an explicit homeDir (renderer / shared risk checks), infer any /home/<user>, /Users/<user>, or /root prefix
  // present in the text so `cat /home/alice/.ssh/id_rsa` and `cat ~/.ssh/id_rsa` both match `~/.ssh`.
  const homes = new Set<string>(["/home/__vf_home__"]);
  for (const m of text.matchAll(/(?:\/(?:home|Users)\/[^/\s"'`]+|\/root)(?=\/|$|[\s"'`;|&<>()])/g)) {
    homes.add(m[0]);
  }
  for (const homeDir of homes) {
    const hit = commandTouchesProtectedPathPure(text, patterns, { ...opts, homeDir });
    if (hit) return hit;
  }
  return null;
}
