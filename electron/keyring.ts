import fs from "node:fs";
import path from "node:path";
import { readJson, writeFileAtomic } from "../src/core/fsx.js";
import { describeError } from "../src/core/log.js";
import type { VibyWebKeyService } from "../src/core/types.js";
import { KEYRING_TOKEN_SENTINEL, type KeyringBackend, type KeyringStatus } from "../src/shared/security.js";

export const KEYRING_FILE = "keyring.json";
export const COMPANION_TOKEN_KEY = "companion.token";
/** 3.24.0's one web search key, for whichever service was picked. Only read now, to move it. */
export const WEB_SEARCH_KEY = "viby.web.key";
/** Where one search service's API key (Brave, Tavily) is kept: each has its own. */
export const webSearchKeyName = (service: VibyWebKeyService): string => `${WEB_SEARCH_KEY}.${service}`;
export const REMOTE_MACHINE_KEY_PREFIX = "remote.key.";

const SAFE_REMOTE_MACHINE_ID = /^[a-z0-9_-]{1,64}$/i;

/** Keyring slot name for a paired remote VibeForge desktop's bearer device key (`vfd_…`). */
export const remoteMachineKeyName = (id: string): string => {
  const clean = typeof id === "string" ? id.trim() : "";
  if (!SAFE_REMOTE_MACHINE_ID.test(clean)) {
    throw new Error("Invalid remote machine id.");
  }
  return `${REMOTE_MACHINE_KEY_PREFIX}${clean}`;
};

const REAL_COMPANION_TOKEN = /^vf_[0-9a-f]{32}$/;

/** Minimal subset of Electron's `safeStorage` API so keyring logic stays cleanly testable. */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

export interface KeyringOptions {
  configRoot: string;
  /**
   * What the session's Secret Service said before Electron was ready (keyring-select.ts), where it
   * was asked: "unknown" on desktops where Chromium picks its keyring by itself.
   */
  found?: "unlocked" | "locked" | "none" | "unknown";
  /** Supplied after `app.whenReady()` in Electron, or injected in tests. */
  safeStorage?: SafeStorageLike | null;
  platform?: NodeJS.Platform;
  log?: { info(line: string): void; warn(line: string): void };
}

interface KeyringFile {
  version: 1;
  secrets: Record<string, string>;
}

const VALID_LINUX_BACKENDS = new Set<KeyringBackend>(["gnome_libsecret", "kwallet", "kwallet5", "kwallet6"]);

function normalizeBackend(raw: string | null | undefined, platform: NodeJS.Platform, encryptionAvailable: boolean): KeyringBackend {
  if (raw === "gnome_libsecret" || raw === "kwallet" || raw === "kwallet5" || raw === "kwallet6" || raw === "basic_text" || raw === "dpapi" || raw === "keychain" || raw === "fallback-file") {
    return raw;
  }
  if (!encryptionAvailable) return "fallback-file";
  if (platform === "darwin") return "keychain";
  if (platform === "win32") return "dpapi";
  return "unknown";
}

/**
 * Electron `safeStorage` wrapper for sensitive local tokens (such as the Phone Companion pairing
 * code). Uses OS Keyring (Secret Service / GNOME Keyring / KWallet) when genuinely backed by
 * hardware/OS encryption, and falls back transparently to `0o600` local files otherwise.
 *
 * IMPORTANT: Call `initialize()` ONLY after `app.whenReady()`.
 */
export class Keyring {
  private readonly file: string;
  private readonly platform: NodeJS.Platform;
  private readonly log?: { info(line: string): void; warn(line: string): void };
  private storage: SafeStorageLike | null;
  private initialized = false;
  private available = false;
  private backend: KeyringBackend = "fallback-file";
  private readonly found: "unlocked" | "locked" | "none" | "unknown";
  /** A keyring exists but isn't the one in use: locked, or it failed when tried. */
  private unusable = false;

  constructor(opts: KeyringOptions) {
    this.file = path.join(opts.configRoot, KEYRING_FILE);
    this.platform = opts.platform ?? process.platform;
    this.storage = opts.safeStorage ?? null;
    this.log = opts.log;
    this.found = opts.found ?? "unknown";
  }

  /**
   * Detect OS keyring availability. Must be called only after `app.whenReady()`.
   * On Linux, Electron's `"basic_text"` backend is treated as unavailable (plaintext fallback).
   */
  initialize(safeStorage?: SafeStorageLike | null): KeyringStatus {
    if (safeStorage !== undefined) this.storage = safeStorage;
    this.initialized = true;
    const api = this.storage;
    if (!api) {
      this.available = false;
      this.backend = "fallback-file";
      return this.status();
    }
    let encryptionAvailable = false;
    try {
      encryptionAvailable = Boolean(api.isEncryptionAvailable());
    } catch {
      encryptionAvailable = false;
    }
    let rawBackend: string | null = null;
    if (typeof api.getSelectedStorageBackend === "function") {
      try {
        rawBackend = String(api.getSelectedStorageBackend() || "");
      } catch {
        rawBackend = null;
      }
    }
    const backend = normalizeBackend(rawBackend, this.platform, encryptionAvailable);
    if (!encryptionAvailable) {
      this.available = false;
      this.backend = backend === "basic_text" ? "basic_text" : "fallback-file";
      // A keyring answered on the bus, or Chromium chose a real one, and still no key came out of it.
      this.unusable = this.found === "locked" || this.found === "unlocked" || (this.platform === "linux" && VALID_LINUX_BACKENDS.has(backend));
      if (this.unusable) this.log?.warn("Keyring: a system keyring was found but could not be used (it may be locked); local secrets stay in owner-only files");
      return this.status();
    }
    if (this.platform === "linux") {
      // On Linux without Secret Service or KWallet, Electron selects "basic_text" which uses a
      // hardcoded key — treat it as fallback rather than claiming OS Keyring protection.
      if (backend === "basic_text" || !VALID_LINUX_BACKENDS.has(backend)) {
        this.available = false;
        this.backend = backend === "basic_text" ? "basic_text" : "fallback-file";
        return this.status();
      }
    }
    // Tried once for real: a keyring that says yes and then fails would lose what is sealed in it.
    let why = "it gave back something else";
    let sealed = false;
    try {
      sealed = api.decryptString(api.encryptString("vibeforge")) === "vibeforge";
    } catch (error) {
      why = describeError(error).split("\n")[0];
    }
    if (!sealed) {
      this.available = false;
      this.backend = "fallback-file";
      this.unusable = true;
      this.log?.warn(`Keyring: the system keyring could not seal a test value (${why}); local secrets stay in owner-only files`);
      return this.status();
    }
    this.available = true;
    this.backend = backend;
    this.unusable = false;
    this.log?.info(`Keyring: local secrets are sealed with the system keyring (${backend})`);
    return this.status();
  }

  /** True only when initialized AND backed by a genuine OS keyring (never `basic_text`). */
  get isAvailable(): boolean {
    return this.initialized && this.available && this.storage !== null;
  }

  private readStore(): Record<string, string> {
    const raw = readJson<unknown>(this.file, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const parsed = raw as Partial<KeyringFile>;
    if (!parsed.secrets || typeof parsed.secrets !== "object" || Array.isArray(parsed.secrets)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.secrets)) {
      if (typeof k === "string" && k.length > 0 && k.length <= 120 && typeof v === "string" && v.length > 0) {
        out[k] = v;
      }
    }
    return out;
  }

  private writeStore(secrets: Record<string, string>): void {
    const keys = Object.keys(secrets);
    if (keys.length === 0) {
      fs.rmSync(this.file, { force: true });
      return;
    }
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: KeyringFile = { version: 1, secrets };
    writeFileAtomic(this.file, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  }

  /** Encrypt and persist a secret under `key`. Returns false when keyring is unavailable. */
  setSecret(key: string, value: string): boolean {
    if (!this.isAvailable || !this.storage || !key || !value) return false;
    try {
      const encrypted = this.storage.encryptString(value);
      const secrets = this.readStore();
      secrets[key] = encrypted.toString("base64");
      this.writeStore(secrets);
      return true;
    } catch (error) {
      this.log?.warn(`Keyring could not store ${key}: ${describeError(error).split("\n")[0]}`);
      return false;
    }
  }

  /** Decrypt and return the secret stored under `key`, or null if missing/unreadable. */
  getSecret(key: string): string | null {
    if (!this.isAvailable || !this.storage || !key) return null;
    const secrets = this.readStore();
    const encoded = secrets[key];
    if (!encoded) return null;
    try {
      const value = this.storage.decryptString(Buffer.from(encoded, "base64"));
      return value || null;
    } catch (error) {
      this.log?.warn(`Keyring could not read ${key}: ${describeError(error).split("\n")[0]}`);
      return null;
    }
  }

  /** Remove a secret from the keyring file. */
  deleteSecret(key: string): void {
    if (!key) return;
    try {
      const secrets = this.readStore();
      if (!(key in secrets)) return;
      delete secrets[key];
      this.writeStore(secrets);
    } catch (error) {
      this.log?.warn(`Keyring could not delete ${key}: ${describeError(error).split("\n")[0]}`);
    }
  }

  /** Keys currently sealed inside `keyring.json`. */
  storedKeys(): string[] {
    return Object.keys(this.readStore()).sort();
  }

  status(): KeyringStatus {
    const active = this.isAvailable;
    return {
      available: active,
      backend: this.backend,
      storedKeys: active ? this.storedKeys() : [],
      usingFallback: !active,
      foundButUnused: !active && this.unusable,
    };
  }

  /**
   * Seal a real companion pairing token (`vf_<32 hex>`) into the OS keyring, returning
   * `KEYRING_TOKEN_SENTINEL` to store in `settings.json`. When keyring is unavailable, returns
   * `token` unchanged so it falls back cleanly to `0o600` `settings.json`.
   */
  sealCompanionToken(token: string): string {
    if (!token) return "";
    if (token === KEYRING_TOKEN_SENTINEL) return KEYRING_TOKEN_SENTINEL;
    if (!REAL_COMPANION_TOKEN.test(token)) return token;
    if (!this.isAvailable) return token;
    return this.setSecret(COMPANION_TOKEN_KEY, token) ? KEYRING_TOKEN_SENTINEL : token;
  }

  /**
   * Resolve the live companion token from `settings.json`'s value. Never returns the sentinel
   * string as a live token: if the keyring cannot decrypt it, returns `""`.
   */
  resolveCompanionToken(storedToken: string): string {
    if (!storedToken) return "";
    if (storedToken === KEYRING_TOKEN_SENTINEL) {
      const secret = this.getSecret(COMPANION_TOKEN_KEY);
      return secret && REAL_COMPANION_TOKEN.test(secret) ? secret : "";
    }
    return REAL_COMPANION_TOKEN.test(storedToken) ? storedToken : "";
  }

  clearCompanionToken(): void {
    this.deleteSecret(COMPANION_TOKEN_KEY);
  }

  /**
   * Seal one search service's API key, returning `KEYRING_TOKEN_SENTINEL` for `settings.json`; without
   * a real OS keyring the key itself, kept in the `0o600` settings file.
   */
  sealWebSearchKey(key: string, service: VibyWebKeyService): string {
    if (!key || key === KEYRING_TOKEN_SENTINEL) return key;
    if (!this.isAvailable) return key;
    return this.setSecret(webSearchKeyName(service), key) ? KEYRING_TOKEN_SENTINEL : key;
  }

  /** One service's key from `settings.json`'s value; never the sentinel itself ("" when it can't be unsealed), and never another service's. */
  resolveWebSearchKey(stored: string, service: VibyWebKeyService): string {
    if (!stored) return "";
    if (stored === KEYRING_TOKEN_SENTINEL) return this.getSecret(webSearchKeyName(service)) ?? "";
    return stored;
  }

  clearWebSearchKey(service: VibyWebKeyService): void {
    this.deleteSecret(webSearchKeyName(service));
  }

  /** 3.24.0's one sealed key, taken out of the keyring for good so it can be given to the service it belongs to. */
  takeLegacyWebSearchKey(): string {
    const key = this.getSecret(WEB_SEARCH_KEY) ?? "";
    this.deleteSecret(WEB_SEARCH_KEY);
    return key;
  }
}
