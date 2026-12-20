import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REDACTED, scrubPatternSources, scrubSecrets } from "../../src/shared/secret-scrub.js";

// The terminal host runs as plain CommonJS and can't load src/shared, so electron/scrollback-file.cjs
// carries its own copy of the scrubber. These tests are what keeps the two the same.
const require = createRequire(import.meta.url);
const host = require(path.resolve("electron/scrollback-file.cjs")) as {
  scrubSecrets(text: string): string;
  scrubPatternSources(): Record<string, string>;
};

const TEXT_FILE = /\.(?:ts|tsx|cjs|mjs|js|css|json|html|md|sh|yml|yaml|kt|xml|toml)$/;
const tracked = (...dirs: string[]) =>
  execFileSync("git", ["ls-files", ...dirs], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
    .split("\n")
    .filter((file) => TEXT_FILE.test(file) && fs.existsSync(file));

/** Assemble synthetic test tokens at runtime so secret scanners never flag fixture literals. */
const fakeToken = (...parts: string[]) => parts.join("");

describe("the terminal host's copy of the scrubber", () => {
  it("has the same patterns and word lists as src/shared/secret-scrub.ts", () => {
    expect(host.scrubPatternSources()).toEqual(scrubPatternSources());
  });

  it("gives the same output for every tracked text file", () => {
    // Tests and docs too: they are full of made-up secrets, of every shape the scrubber knows.
    const files = tracked("src", "electron", "tests", "scripts", "companion", "docs", "e2e", "README.md", "CHANGELOG.md", "SECURITY.md");
    expect(files.length).toBeGreaterThan(300);
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      expect(host.scrubSecrets(text) === scrubSecrets(text), file).toBe(true);
    }
  });

  it("gives the same output for secrets set into code at every kind of place", () => {
    const secrets = [
      fakeToken("sk-ant-api03-", "AbCdEfGh1234567890IjKlMnOp"),
      fakeToken("ghp_", "0123456789abcdefghijABCDEFGHIJ"),
      fakeToken("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.", "eyJzdWIiOiIxMjM0NTY3ODkwIn0.", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U"),
      "hunter2xyz",
      "correct-horse-battery",
      "top secret",
      "Bearer abcdef1234567890abcdef",
      "https://admin:s3cretpw@db.internal/app",
      "-----BEGIN PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ\n-----END PRIVATE KEY-----",
    ];
    const frames = [
      (s: string) => s,
      (s: string) => `API_KEY=${s}`,
      (s: string) => `export DB_PASSWORD="${s}"`,
      (s: string) => `  password: '${s}',`,
      (s: string) => `{"token": "${s}", "n": 1}`,
      (s: string) => `+const secret = "${s}";`,
      (s: string) => `\x1b[31m${s}\x1b[0m`,
      // Colour codes inside: between name, separator and value, and partway through the value.
      (s: string) => `\x1b[32mAPI_TOKEN\x1b[0m: \x1b[33m${s}\x1b[0m`,
      (s: string) => `OPENAI_API_KEY=${s.slice(0, 5)}\x1b[1m${s.slice(5)}\x1b[22m`,
      (s: string) => `\x1b[34;1m"api_key"\x1b[0m\x1b[1;39m:\x1b[0;32m"${s}"\x1b[0m`,
      (s: string) => `curl -u admin:${s} https://example.com --token ${s}`,
      (s: string) => `Authorization: Bearer ${s}`,
      (s: string) => `url?access_token=${s}&x=1`,
      (s: string) => `│ ${s} │\r\n│ ${s.slice(0, 9)} │\r\n`,
    ];
    for (const secret of secrets) {
      for (const frame of frames) {
        const text = frame(secret);
        const out = scrubSecrets(text);
        expect(host.scrubSecrets(text), text).toBe(out);
        // Scrubbing what was scrubbed changes nothing.
        expect(scrubSecrets(out), text).toBe(out);
      }
    }
  });
});

describe("the scrubber over this repository's own source", () => {
  it("changes no line of src/ or electron/", () => {
    // 38 lines of them were rewritten before (`apiKey: "local"`, `const DOTOOL_KEY: Record<...> = {`,
    // `kind === "passphrase" ? "passphrase" : "pin"`). A line listed here is a secret written into
    // the source on purpose; there are none.
    const allowed: string[] = [];
    const changed: string[] = [];
    for (const file of tracked("src", "electron")) {
      const text = fs.readFileSync(file, "utf8");
      const out = scrubSecrets(text);
      if (out === text) continue;
      const before = text.split("\n");
      const after = out.split("\n");
      if (before.length !== after.length) {
        changed.push(`${file}: ${before.length} lines became ${after.length}`);
        continue;
      }
      before.forEach((line, index) => {
        if (line !== after[index]) changed.push(`${file}:${index + 1}: ${line.trim()}`);
      });
    }
    expect(changed).toEqual(allowed);
  });

  it("still finds a secret written into a source file", () => {
    const line = `  const fallback = "${fakeToken("sk-proj-", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")}";`;
    expect(scrubSecrets(line)).toBe(`  const fallback = "${REDACTED}";`);
  });
});
