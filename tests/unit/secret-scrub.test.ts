import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compressRun, readRunText } from "../../src/core/run-storage.js";
import { containsSecret, REDACTED, scrubDiagnostics, scrubRunDir, scrubSecrets } from "../../src/core/secret-scrub.js";
import { KEYRING_TOKEN_SENTINEL } from "../../src/shared/security.js";
import { setup as setupService } from "./fixtures/service-harness.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-scrub-"));
  tempDirs.push(dir);
  return dir;
}

/** Assemble synthetic test tokens at runtime so secret scanners never flag fixture literals. */
const fakeToken = (...parts: string[]) => parts.join("");

describe("secret scrubber regex precision", () => {
  it("redacts API keys, provider tokens, headers, URLs, PEM private keys, and .env secrets", () => {
    const pem = [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n");

    const samples = [
      `openai ${fakeToken("sk-proj-", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")}`,
      `anthropic ${fakeToken("sk-ant-api03-", "1234567890abcdefABCDEF_-12345678")}`,
      `stripe ${fakeToken("sk-live-", "1234567890abcdef123456")} and ${fakeToken("rk_live_", "1234567890abcdef1234")} and ${fakeToken("whsec_", "1234567890abcdef123456")}`,
      `github ${fakeToken("ghp_", "0123456789abcdefghijABCDEFGHIJ")} and ${fakeToken("github_pat_", "11AAAAAA_0123456789abcdefghij")}`,
      `aws ${fakeToken("AKIA", "IOSFODNN7EXAMPLE")} and ${fakeToken("ASIA", "1234567890ABCDEF")}`,
      `slack ${fakeToken("xoxb", "-123456789012", "-123456789012", "-AbCdEfGhIjKlMnOpQrStUvWx")}`,
      `google ${fakeToken("AIza", "SyDaGmWKa4JsXZ-HjGw7ISLn_3namBGewQe")}`,
      `others ${fakeToken("hf_", "0123456789abcdefghij1234")} ${fakeToken("xai-", "0123456789abcdef1234")} ${fakeToken("npm_", "0123456789abcdefghij1234")} ${fakeToken("glpat-", "0123456789abcdefghij")}`,
      `companion ${fakeToken("vf_", "0123456789abcdef0123456789abcdef")} ${fakeToken("vfd_", "0123456789abcdef0123456789abcdef0123456789abcdef")}`,
      `jwt ${fakeToken("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.", "eyJzdWIiOiIxMjM0NTY3ODkwIn0.", "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U")}`,
      "Authorization: Bearer super_secret_header_value_12345",
      "Authorization: Basic dXNlcjpzZWNyZXRwYXNz",
      "Bearer my_standalone_token_value_1234567890",
      "postgres://admin:supersecretpw@db.internal:5432/app",
      pem,
      "OPENAI_API_KEY=plain_secret_value_123",
      'export DATABASE_PASSWORD="my-db-password"',
      '{"api_key": "json-secret-999", "password": "pw-value"}',
    ];

    for (const sample of samples) {
      expect(containsSecret(sample), sample).toBe(true);
      const out = scrubSecrets(sample);
      expect(out, sample).toContain(REDACTED);
      // Idempotent
      expect(scrubSecrets(out)).toBe(out);
    }

    // Headers & env keys preserve structure while hiding values
    expect(scrubSecrets("Authorization: Bearer abcdefghijklmnop")).toBe(`Authorization: Bearer ${REDACTED}`);
    expect(scrubSecrets("postgres://admin:pw123@localhost/db")).toBe(`postgres://admin:${REDACTED}@localhost/db`);
    expect(scrubSecrets("OPENAI_API_KEY=secret123")).toBe(`OPENAI_API_KEY=${REDACTED}`);
    expect(scrubSecrets('export DB_PASSWORD="top secret"')).toBe(`export DB_PASSWORD="${REDACTED}"`);
    expect(scrubSecrets(pem)).toBe(REDACTED);
  });

  it("leaves benign config lines, placeholders, ANSI escapes, and KEYRING_TOKEN_SENTINEL untouched", () => {
    const benign = [
      "PORT=3000",
      "NODE_ENV=production",
      "VITE_APP_NAME=VibeForge",
      "DEBUG=true",
      "API_KEY=$OPENAI_API_KEY",
      "AUTH_TOKEN=$" + "{MY_TOKEN}",
      "SECRET_KEY=<your-secret>",
      'PASSWORD=""',
      `token: ${KEYRING_TOKEN_SENTINEL}`,
      "Basic settings for your terminal",
      "\x1b[32mPASS\x1b[0m tests/unit/basics.test.ts",
    ].join("\n");

    expect(containsSecret(benign)).toBe(false);
    expect(scrubSecrets(benign)).toBe(benign);

    // ANSI escape around a real secret is preserved while only the secret is redacted
    const ansiSecret = `\x1b[31m${fakeToken("sk-ant-api03-", "1234567890abcdefABCDEF")}\x1b[0m`;
    expect(scrubSecrets(ansiSecret)).toBe(`\x1b[31m${REDACTED}\x1b[0m`);

    // scrubDiagnostics respects enabled toggle
    const ghToken = fakeToken("ghp_", "0123456789abcdefghijABCDEFGHIJ");
    expect(scrubDiagnostics(ghToken, false)).toBe(ghToken);
    expect(scrubDiagnostics(ghToken, true)).toBe(REDACTED);
  });
});

describe("run-storage and ServiceCore run scrubbing integration", () => {
  it("scrubs large and small run files in compressRun({ scrub: true }) and scrubRunDir()", async () => {
    const dir = tempDir();
    const secret = fakeToken("ghp_", "0123456789abcdefghijABCDEFGHIJ");
    const big = `log line with ${secret}\n`.repeat(1000);
    fs.writeFileSync(path.join(dir, "scrollback.txt"), big);
    fs.writeFileSync(path.join(dir, "diff.patch"), `+OPENAI_API_KEY=supersecret999\n`);
    fs.writeFileSync(path.join(dir, "transcript.txt"), `Bearer standalone_token_value_123456789\n`);

    await compressRun(dir, { scrub: true });
    expect(fs.existsSync(path.join(dir, "scrollback.txt.gz"))).toBe(true);
    const scrollback = readRunText(dir, "scrollback.txt");
    expect(scrollback).not.toContain(secret);
    expect(scrollback).toContain(REDACTED);
    // Small diff.patch was also scrubbed in place
    expect(readRunText(dir, "diff.patch")).toBe(`+OPENAI_API_KEY=${REDACTED}\n`);

    // scrubRunDir scrubs remaining transcript.txt & gzipped files cleanly
    expect(await scrubRunDir(dir)).toBe(true);
    expect(fs.readFileSync(path.join(dir, "transcript.txt"), "utf8")).toBe(`Bearer ${REDACTED}\n`);
    // Second run is a no-op
    expect(await scrubRunDir(dir)).toBe(false);
  });

  it("scrubs preamble and transcript on finishRun before FTS indexing when secretScrubbing is enabled", async () => {
    const ctx = setupService();
    const ws = ctx.svc.addWorkspace(ctx.place).workspaces[0];
    const secret = fakeToken("sk-proj-", "TestSecretKeyValue1234567890abcdef");
    const started = await ctx.svc.startEngine({ workspaceId: ws.id, engineId: "argy", prompt: `Use ${secret}` });
    const run = ctx.svc.findRun(started.runId)!;
    // Preamble written with secret scrubbed
    expect(fs.readFileSync(path.join(run.dir, "preamble.md"), "utf8")).not.toContain(secret);
    // Simulate PTY host writing transcript + scrollback with a leaked token before exit
    const leaked = fakeToken("xoxb", "-123456789012", "-123456789012", "-SecretTokenValueHere");
    fs.writeFileSync(path.join(run.dir, "transcript.txt"), `Leaked token: ${leaked}\n`);
    fs.writeFileSync(path.join(run.dir, "scrollback.txt"), `Raw: ${leaked}\n`);

    await ctx.exit(started.ptyId);

    expect(fs.readFileSync(path.join(run.dir, "transcript.txt"), "utf8")).toBe(`Leaked token: ${REDACTED}\n`);
    expect(fs.readFileSync(path.join(run.dir, "scrollback.txt"), "utf8")).toBe(`Raw: ${REDACTED}\n`);
    // FTS index must not contain the leaked secret
    expect(ctx.svc.searchRuns(leaked)).toEqual([]);
  });
});
