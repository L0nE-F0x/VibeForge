import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPANION_TOKEN_KEY, Keyring, KEYRING_FILE, type SafeStorageLike } from "../../electron/keyring.js";
import { KEYRING_TOKEN_SENTINEL } from "../../src/shared/security.js";

let scratch = "";

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "vf-keyring-"));
});

afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

function fakeSafeStorage(opts: { available?: boolean; backend?: string; failDecrypt?: boolean } = {}): SafeStorageLike {
  const available = opts.available ?? true;
  const backend = opts.backend ?? "gnome_libsecret";
  return {
    isEncryptionAvailable: () => available,
    getSelectedStorageBackend: () => backend,
    encryptString: (plainText: string) => Buffer.from(`enc:${plainText}`, "utf8"),
    decryptString: (encrypted: Buffer) => {
      if (opts.failDecrypt) throw new Error("decryption failed");
      const text = encrypted.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("corrupt payload");
      return text.slice(4);
    },
  };
}

describe("electron/keyring.ts", () => {
  it("reports fallback before initialize() is called", () => {
    const keyring = new Keyring({ configRoot: scratch, platform: "linux" });
    expect(keyring.isAvailable).toBe(false);
    expect(keyring.status()).toEqual({
      available: false,
      backend: "fallback-file",
      storedKeys: [],
      usingFallback: true,
      foundButUnused: false,
    });
  });

  it("treats Linux basic_text backend as fallback rather than real OS keyring encryption", () => {
    const keyring = new Keyring({ configRoot: scratch, platform: "linux" });
    const status = keyring.initialize(fakeSafeStorage({ available: true, backend: "basic_text" }));
    expect(keyring.isAvailable).toBe(false);
    expect(status).toEqual({
      available: false,
      backend: "basic_text",
      storedKeys: [],
      usingFallback: true,
      foundButUnused: false,
    });

    const token = `vf_${"a".repeat(32)}`;
    // Falls back cleanly to plaintext token in 0o600 settings.json.
    expect(keyring.sealCompanionToken(token)).toBe(token);
    expect(fs.existsSync(path.join(scratch, KEYRING_FILE))).toBe(false);
  });

  it("seals, resolves, lists, and deletes companion tokens using real Linux OS keyring (0o600)", () => {
    const keyring = new Keyring({ configRoot: scratch, platform: "linux" });
    const status = keyring.initialize(fakeSafeStorage({ available: true, backend: "gnome_libsecret" }));
    expect(status.available).toBe(true);
    expect(status.usingFallback).toBe(false);
    expect(status.backend).toBe("gnome_libsecret");

    const token = `vf_${"0123456789abcdef".repeat(2)}`;
    expect(keyring.sealCompanionToken(token)).toBe(KEYRING_TOKEN_SENTINEL);
    expect(keyring.status().storedKeys).toEqual([COMPANION_TOKEN_KEY]);

    const file = path.join(scratch, KEYRING_FILE);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    // Stored file never contains the plaintext token.
    expect(fs.readFileSync(file, "utf8")).not.toContain(token);

    expect(keyring.resolveCompanionToken(KEYRING_TOKEN_SENTINEL)).toBe(token);
    expect(keyring.resolveCompanionToken(token)).toBe(token);

    keyring.clearCompanionToken();
    expect(keyring.status().storedKeys).toEqual([]);
    expect(fs.existsSync(file)).toBe(false);
    // Never returns the sentinel string itself as a live token.
    expect(keyring.resolveCompanionToken(KEYRING_TOKEN_SENTINEL)).toBe("");
  });

  it("supports KWallet backends on Linux and degrades gracefully on decrypt errors", () => {
    const keyring = new Keyring({ configRoot: scratch, platform: "linux" });
    expect(keyring.initialize(fakeSafeStorage({ available: true, backend: "kwallet6" })).available).toBe(true);
    const token = `vf_${"f".repeat(32)}`;
    expect(keyring.sealCompanionToken(token)).toBe(KEYRING_TOKEN_SENTINEL);

    // Re-initialize with failing decryptor: returns "" rather than throwing or leaking sentinel.
    const broken = new Keyring({ configRoot: scratch, platform: "linux" });
    broken.initialize(fakeSafeStorage({ available: true, backend: "kwallet6", failDecrypt: true }));
    expect(broken.resolveCompanionToken(KEYRING_TOKEN_SENTINEL)).toBe("");
  });

  it("tries the keyring once before trusting it, and seals nothing in one that fails", () => {
    const warned: string[] = [];
    const keyring = new Keyring({ configRoot: scratch, platform: "linux", found: "unlocked", log: { info: () => undefined, warn: (line) => warned.push(line) } });
    const status = keyring.initialize(fakeSafeStorage({ available: true, backend: "gnome_libsecret", failDecrypt: true }));
    expect(status).toMatchObject({ available: false, usingFallback: true, foundButUnused: true, backend: "fallback-file" });
    // The pairing code stays where it can be read back: in the owner-only settings file.
    const token = `vf_${"c".repeat(32)}`;
    expect(keyring.sealCompanionToken(token)).toBe(token);
    expect(fs.existsSync(path.join(scratch, KEYRING_FILE))).toBe(false);
    expect(warned.join("\n")).toContain("could not seal a test value");
  });

  it("says a keyring was found but not used when it is locked, and that none was found when there is none", () => {
    // Hyprland with gnome-keyring locked: asked for by name, and no key came out.
    const locked = new Keyring({ configRoot: scratch, platform: "linux", found: "locked" });
    expect(locked.initialize(fakeSafeStorage({ available: false, backend: "gnome_libsecret" }))).toMatchObject({ available: false, foundButUnused: true });
    // GNOME, where Chromium chose libsecret by itself and it would not open.
    const gnome = new Keyring({ configRoot: scratch, platform: "linux" });
    expect(gnome.initialize(fakeSafeStorage({ available: false, backend: "gnome_libsecret" }))).toMatchObject({ available: false, foundButUnused: true });
    // No Secret Service at all: Chromium's basic_text, which VibeForge doesn't count as a keyring.
    const none = new Keyring({ configRoot: scratch, platform: "linux", found: "none" });
    expect(none.initialize(fakeSafeStorage({ available: false, backend: "basic_text" }))).toMatchObject({ available: false, foundButUnused: false, backend: "basic_text" });
    // And one that works says nothing of the kind.
    const good = new Keyring({ configRoot: scratch, platform: "linux", found: "unlocked" });
    expect(good.initialize(fakeSafeStorage({ available: true, backend: "gnome_libsecret" }))).toMatchObject({ available: true, foundButUnused: false });
  });
});
