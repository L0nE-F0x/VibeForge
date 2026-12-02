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
});
