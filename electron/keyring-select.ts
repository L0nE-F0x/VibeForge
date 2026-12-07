import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { systemBin } from "./system-auth.js";

// Which password store Electron's safeStorage is started with on Linux. Chromium picks a real
// keyring by itself only on the desktops it knows (GNOME and its relatives, KDE). On Hyprland, Sway
// and the rest it falls back to "basic_text", a fixed key that protects nothing, even while
// gnome-keyring (or another Secret Service) is running. When one is there and unlocked, VibeForge
// asks for it by name. This has to be decided before Electron is ready, so it is done at once.

/** What the session's Secret Service says about its default keyring. */
export type SecretServiceState = "unlocked" | "locked" | "none";

/** `unknown`: not asked, because Chromium chooses for itself on this desktop or the person chose. */
export type KeyringFound = SecretServiceState | "unknown";

const SECRETS = "org.freedesktop.secrets";
const DEFAULT_COLLECTION = "/org/freedesktop/secrets/aliases/default";
const COLLECTION_IFACE = "org.freedesktop.Secret.Collection";
const PROBE_TIMEOUT_MS = 1_500;

/** Desktops where Chromium selects libsecret by itself. */
const GNOME_LIKE = new Set(["gnome", "unity", "x-cinnamon", "cinnamon", "deepin", "pantheon", "xfce", "ukui"]);

function desktopNames(env: NodeJS.ProcessEnv): string[] {
  const current = (env.XDG_CURRENT_DESKTOP ?? "").trim();
  const raw = current || (env.DESKTOP_SESSION ?? "");
  return raw
    .split(":")
    .map((name) => name.trim().toLowerCase())
    .filter(Boolean);
}

/** Whether Chromium picks a real keyring by itself here: KWallet on KDE, libsecret on GNOME's relatives. */
export function chromiumPicksKeyring(env: NodeJS.ProcessEnv): boolean {
  if (env.KDE_FULL_SESSION || env.GNOME_DESKTOP_SESSION_ID) return true;
  return desktopNames(env).some((name) => name === "kde" || name.startsWith("kde-") || name === "plasma" || GNOME_LIKE.has(name));
}

/** `(<false>,)` from gdbus, or `b false` from busctl: the default collection's Locked property. */
export function parseLocked(stdout: string): boolean | null {
  const found = /<(true|false)>/.exec(stdout) ?? /^b (true|false)\b/.exec(stdout.trim());
  return found ? found[1] === "true" : null;
}

type ExecSync = (file: string, args: readonly string[]) => string;

function defaultExecSync(file: string, args: readonly string[]): string {
  return execFileSync(file, [...args], { timeout: PROBE_TIMEOUT_MS, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * Ask the session bus for the default keyring's lock state. Reading the property starts an
 * installed keyring that isn't running yet, never asks to unlock one, and gives up after 1.5 s.
 */
export function secretServiceState(resolveBin: (name: string) => string | null = systemBin, exec: ExecSync = defaultExecSync): SecretServiceState {
  const gdbus = resolveBin("gdbus");
  const busctl = gdbus ? null : resolveBin("busctl");
  try {
    const out = gdbus
      ? exec(gdbus, ["call", "--session", "--dest", SECRETS, "--object-path", DEFAULT_COLLECTION, "--method", "org.freedesktop.DBus.Properties.Get", COLLECTION_IFACE, "Locked"])
      : busctl
        ? exec(busctl, ["--user", "get-property", SECRETS, DEFAULT_COLLECTION, COLLECTION_IFACE, "Locked"])
        : "";
    const locked = parseLocked(out);
    return locked === null ? "none" : locked ? "locked" : "unlocked";
  } catch {
    return "none";
  }
}

/** Whether this process has a session bus to ask: without one, asking would only try to start one. */
export function hasSessionBus(env: NodeJS.ProcessEnv, exists: (file: string) => boolean = fs.existsSync): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS) return true;
  return Boolean(env.XDG_RUNTIME_DIR && exists(path.join(env.XDG_RUNTIME_DIR, "bus")));
}

export interface PasswordStoreChoice {
  /** The value for Chromium's `--password-store`, or null to leave its own choice. */
  store: "gnome-libsecret" | null;
  found: KeyringFound;
}

/**
 * Decide the password store before Electron is ready. Asked for by name when a Secret Service is
 * there and unlocked; also when secrets were sealed with it before, locked or not, since they can
 * only be read back through it (the keyring then asks to be unlocked, as it would for any app).
 * A locked keyring nothing was ever sealed in is left alone, so starting never waits on a prompt.
 */
export function choosePasswordStore(input: {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  argv: readonly string[];
  /** Whether keyring.json already holds secrets sealed by a real keyring. */
  hasSealedSecrets: boolean;
  probe?: () => SecretServiceState;
  busExists?: (file: string) => boolean;
}): PasswordStoreChoice {
  if (input.platform !== "linux") return { store: null, found: "unknown" };
  // The person's own choice on the command line stands.
  if (input.argv.some((arg) => arg === "--password-store" || arg.startsWith("--password-store="))) return { store: null, found: "unknown" };
  if (chromiumPicksKeyring(input.env)) return { store: null, found: "unknown" };
  if (!hasSessionBus(input.env, input.busExists)) return { store: null, found: "none" };
  const found = (input.probe ?? secretServiceState)();
  if (found === "unlocked" || (found === "locked" && input.hasSealedSecrets)) return { store: "gnome-libsecret", found };
  return { store: null, found };
}

/** Whether `keyring.json` in the config folder holds anything. */
export function hasSealedSecrets(configRoot: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configRoot, "keyring.json"), "utf8")) as { secrets?: Record<string, unknown> };
    return Boolean(parsed.secrets && typeof parsed.secrets === "object" && Object.keys(parsed.secrets).length > 0);
  } catch {
    return false;
  }
}
