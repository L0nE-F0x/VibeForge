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

describe("colour codes inside a secret (audit L-16)", () => {
  const value = fakeToken("Zq7", "Kp2Lm9", "Xw4Rt8", "Vb1Nc6");
  const key = fakeToken("ghp_", "0123456789abcdefghij", "ABCDEFGHIJ");
  // Five ways a terminal colours what a CLI printed.
  const cases: Array<[string, string, string]> = [
    ["a value coloured after =", `OPENAI_API_KEY=\x1b[33m${value}\x1b[0m`, `OPENAI_API_KEY=\x1b[33m${REDACTED}\x1b[0m`],
    ["a coloured name, then : and the value", `\x1b[32mAPI_TOKEN\x1b[0m: ${value}`, `\x1b[32mAPI_TOKEN\x1b[0m: ${REDACTED}`],
    ["jq's coloured JSON", `\x1b[1;39m{\x1b[0m\x1b[34;1m"api_key"\x1b[0m\x1b[1;39m:\x1b[0;32m"${value}"\x1b[0m\x1b[1;39m}\x1b[0m`, `\x1b[1;39m{\x1b[0m\x1b[34;1m"api_key"\x1b[0m\x1b[1;39m:\x1b[0;32m"${REDACTED}"\x1b[0m\x1b[1;39m}\x1b[0m`],
    ["httpie's coloured header", `\x1b[36mAuthorization\x1b[39m: \x1b[33mBearer ${value}\x1b[39m`, `\x1b[36mAuthorization\x1b[39m: \x1b[33mBearer ${REDACTED}\x1b[39m`],
    ["a token coloured partway", `token ${key.slice(0, 14)}\x1b[1m${key.slice(14)}\x1b[22m done`, `token ${REDACTED}\x1b[1m\x1b[22m done`],
  ];

  it.each(cases)("redacts %s, keeping the colour codes", (_name, text, expected) => {
    const out = scrubSecrets(text);
    expect(out).toBe(expected);
    expect(out).not.toContain(value);
    expect(out).not.toContain(key.slice(14));
    // Scrubbing what was scrubbed changes nothing.
    expect(scrubSecrets(out)).toBe(out);
    expect(containsSecret(text)).toBe(true);
  });

  it("leaves coloured output without secrets exactly as it was", () => {
    for (const text of ["\x1b[32m✓\x1b[0m 12 tests passed", "\x1b[1mPORT\x1b[22m=\x1b[33m3000\x1b[0m", "\x1b[2K\x1b[1G\x1b[36mtoken\x1b[39m usage: 1200", "\x1b[34;1m\"tokens\"\x1b[0m: \x1b[0;39m42\x1b[0m"]) {
      expect(scrubSecrets(text), JSON.stringify(text)).toBe(text);
    }
  });
});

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

describe("ordinary code and prose pass through unchanged", () => {
  // Each of these was rewritten, or would be by a looser rule: saved diffs are what a reviewer reads.
  const untouched = [
    "const password = getPassword();",
    "if (password === confirm) return;",
    "if (token == other) {}",
    "password => check(password)",
    "  apiKey: process.env.API_KEY,",
    "PRIMARY_KEY=id",
    "password: string;",
    "  password?: string;",
    "secret: Uint8Array;",
    "const token: Token = make();",
    "token = await fetchToken()",
    "secret: z.string()",
    "API_KEY=$FOO",
    "API_KEY=$" + "{FOO}",
    'password = os.environ["DB_PASSWORD"]',
    "password=sys.argv[1]",
    "password: req.body.password,",
    "token: accessToken,",
    'password := os.Getenv("X")',
    "connect(password=pw)",
    "password={password}",
    "TOKEN=$(gh auth token)",
    "token: $" + "{{ secrets.GITHUB_TOKEN }}",
    'credentials: "include",',
    "max_tokens: 4096",
    '"input_tokens": 1234567',
    "token: 5",
    'password: ""',
    "password = ?",
    "WHERE password = :password",
    'password: "Enter your password"',
    'label: { password: "Passwort" }',
    '"lock.passphrase": "Passphrase (6–128 characters)",',
    'type={on ? "password" : "text"}',
    'tip={t(showSecret ? "lock.hidePassphrase" : "lock.showPassphrase")}',
    'options: { baseURL: openAiBaseUrl(url), apiKey: "local" },',
    'private const val KEY_TOKEN = "pairing_token"',
    'export const COMPANION_TOKEN_KEY = "companion.token";',
    'const kind: PasscodeKind = input?.kind === "passphrase" ? "passphrase" : "pin";',
    "export const OP_KEY = 0x11;",
    "const DOTOOL_KEY: Record<string, string> = {",
    'const PROBLEM_KEY: Record<NonNullable<OrchestratorTurn["problem"]>, Key> = {',
    "const SECRET = secretValue;",
    "private_key: fs.readFileSync(keyPath)",
    "SSH_KEY=~/.ssh/id_rsa",
    "GOOGLE_APPLICATION_CREDENTIALS=/home/u/keys/sa-123abc.json",
    "Basic internationalization",
    "Bearer authentication-required-here",
    "use --token is required",
    "docker run -u 1000:1000 img",
    "git push -u origin feature:main",
    ".sk-circle-fade-dot-wrapper { }",
    "Authorization: Bearer $OPENAI_API_KEY",
    "Authorization: Bearer <token>",
    "password: the user's password",
    "token: expired",
    "secret: false",
    'password_hash: "x"',
    "https://example.com/a?page=2&sort=asc",
    "see https://user@example.com/x",
    "git clone ssh://git@github.com/org/repo.git",
    "http://localhost:3000/img@2x.png",
  ];

  it.each(untouched)("%s", (line) => {
    expect(scrubSecrets(line)).toBe(line);
    // As a line of a diff, and inside a longer file, too.
    expect(scrubSecrets(`+${line}`)).toBe(`+${line}`);
    expect(scrubSecrets(`first\n  ${line}\nlast\n`)).toBe(`first\n  ${line}\nlast\n`);
  });
});

describe("secrets that used to get through", () => {
  const caught: [string, string][] = [
    [`STRIPE=${fakeToken("sk_", "live_", "51Mabcdefghijklmnopqrstuvwxyz0123456789ABCD")}`, `STRIPE=${REDACTED}`],
    [`key ${fakeToken("rk_", "test_", "51Mabcdefghijklmnopqrstuvwxyz")}`, `key ${REDACTED}`],
    [`token: ${fakeToken("ya29", ".a0AfH6SMBx1234567890abcdefghij")}`, `token: ${REDACTED}`],
    [fakeToken("tskey", "-auth-", "kABC123CNTRL-abcdefghijklmnopqrstuvwx"), REDACTED],
    [`export TAVILY_API_KEY=${fakeToken("tvly", "-", "abcdefghijklmnopqrstuvwxyz012345")}`, `export TAVILY_API_KEY=${REDACTED}`],
    [fakeToken("gsk", "_", "abcdefghijklmnopqrstuvwxyz0123456789"), REDACTED],
    [fakeToken("SG", ".", "abcdefghijklmnopqrstuv", ".", "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg"), REDACTED],
    [`bot ${fakeToken("1234567890", ":AA", "abcdefghijklmnopqrstuvwxyz0123456")}`, `bot ${REDACTED}`],
    [`https://${fakeToken("hooks.slack.com", "/services/", "T00000000/B00000000/abcdefghijklmnopqrstuvwx")}`, `https://hooks.slack.com/services/${REDACTED}`],
    ["curl -u admin:hunter2secret https://example.com", `curl -u admin:${REDACTED} https://example.com`],
    ["curl --user=admin:hunter2secret https://example.com", `curl --user=admin:${REDACTED} https://example.com`],
    ["redis://:s3cretpw@cache:6379/0", `redis://:${REDACTED}@cache:6379/0`],
    [`https://${fakeToken("a1B2c3D4e5F6", "g7H8i9J0k1L2")}@git.example.com/r.git`, `https://${REDACTED}@git.example.com/r.git`],
    ["db_password=correct-horse-battery", `db_password=${REDACTED}`],
    ["dbPassword: hunter2xyz", `dbPassword: ${REDACTED}`],
    ["PASSWORD = hunter2xyz", `PASSWORD = ${REDACTED}`],
    ["MYSQL_PWD=hunter2xyz", `MYSQL_PWD=${REDACTED}`],
    ["connect(password=hunter2xyz)", `connect(password=${REDACTED})`],
    ['this.password = "abc12345";', `this.password = "${REDACTED}";`],
    ["Server=db;Password=myPass99;Database=x", `Server=db;Password=${REDACTED};Database=x`],
    ['"token": "abc123def456"', `"token": "${REDACTED}"`],
    ["x-api-key: abcdef0123456789abcdef", `x-api-key: ${REDACTED}`],
    ['-H "x-api-key: abcdef0123456789abcdef"', `-H "x-api-key: ${REDACTED}"`],
    ["Authorization: ApiKey abcdef0123456789", `Authorization: ApiKey ${REDACTED}`],
    ["tool --api-key abcDEF123456", `tool --api-key ${REDACTED}`],
    ["tool --password=hunter2xyz", `tool --password=${REDACTED}`],
    ["tool --db-password 'hunter two'", `tool --db-password '${REDACTED}'`],
    ["tool --token ghx12345 run", `tool --token ${REDACTED} run`],
    ["https://api.example.com/cb?access_token=abc123def456ghi&state=1", `https://api.example.com/cb?access_token=${REDACTED}&state=1`],
    ["sshpass -p hunter2xyz ssh host", `sshpass -p ${REDACTED} ssh host`],
    ["//registry.npmjs.org/:_authToken=abcdef-1234-5678", `//registry.npmjs.org/:_authToken=${REDACTED}`],
    ["aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", `aws_secret_access_key = ${REDACTED}`],
  ];

  it.each(caught)("%s", (sample, expected) => {
    expect(scrubSecrets(sample)).toBe(expected);
    expect(scrubSecrets(expected)).toBe(expected);
  });

  it("takes a private key whose END never came, header and body", () => {
    const body = ["b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB", "AAAAMwAAAAtzc2gtZWQyNTUxOQAAACDx1y2z3A4b5C6d7E8f9G0h"];
    const cut = `key follows\n-----BEGIN OPENSSH PRIVATE KEY-----\n${body.join("\n")}\nnext line of output\n`;
    const out = scrubSecrets(cut);
    for (const line of body) expect(out).not.toContain(line);
    expect(out).toBe(`key follows\n${REDACTED}\nnext line of output\n`);
    expect(scrubSecrets(out)).toBe(out);
    // An encrypted key's headers and the empty line after them belong to it.
    const encrypted = `-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\n${body.join("\n")}\n`;
    expect(scrubSecrets(encrypted)).toBe(`${REDACTED}\n`);
    // Two keys in one text are two redactions, with what is between them left alone.
    const one = `-----BEGIN PRIVATE KEY-----\n${body[0]}\n-----END PRIVATE KEY-----`;
    expect(scrubSecrets(`${one}\nbetween\n${one}\n`)).toBe(`${REDACTED}\nbetween\n${REDACTED}\n`);
  });

  it("takes the rest of a key a TUI wrapped onto the next lines, and stops at words", () => {
    const key = fakeToken("sk-ant-api03-", "AbCdEfGh1234567890IjKlMnOp", "QrStUv0987654321WxYz", "aB3dE6gH9jK2mN5pQ8sT");
    const wrapped = `│ ANTHROPIC_API_KEY=${key.slice(0, 40)} │\r\n│ ${key.slice(40, 60)}             │\r\n│ ${key.slice(60)} │\r\n│ done │\r\n`;
    const out = scrubSecrets(wrapped);
    expect(out).toBe(`│ ANTHROPIC_API_KEY=${REDACTED} │\r\n│ ${REDACTED}             │\r\n│ ${REDACTED} │\r\n│ done │\r\n`);
    expect(scrubSecrets(out)).toBe(out);
    // The line after a redaction is left alone when it reads like output.
    for (const next of ["echo done", "my-app-name", "node18-alpine", "ANTHROPIC_API_KEY=", "ok"]) {
      const text = `OPENAI_API_KEY=${key}\n${next}\n`;
      expect(scrubSecrets(text)).toBe(`OPENAI_API_KEY=${REDACTED}\n${next}\n`);
    }
  });
});

describe("no pattern is slower than linear", () => {
  const MB = 1024 * 1024;
  const fill = (piece: string, size = MB) => piece.repeat(Math.ceil(size / piece.length)).slice(0, size);
  // 64 KB of the first of these took 0.8 s before, and a megabyte never finished.
  const shapes: [string, () => string][] = [
    ["a- repeated", () => fill("a-")],
    ["= repeated", () => fill("=")],
    [": repeated", () => fill(":")],
    ["Bearer repeated", () => fill("Bearer ")],
    ["-----BEGIN repeated", () => fill("-----BEGIN")],
    ["key headers with no END", () => fill("-----BEGIN RSA PRIVATE KEY-----\n")],
    ["hex", () => fill("0123456789abcdef")],
    ["base64", () => fill("QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0NTY3ODkrLw==")],
    ["a long kebab name", () => fill("some-long-kebab-identifier-")],
    ["a long dotted name", () => fill("some.long.dotted.identifier.")],
    ["JWT starts", () => fill("eyJaaaaaaaaaaaa-")],
    ["sk- repeated", () => fill("sk-")],
    ["scheme starts", () => fill("a://b:c")],
    ["a URL with no host", () => `x://${fill("a:")}`],
    ["a name and spaces", () => `PASSWORD${fill(" ")}`],
    ["names with no value", () => fill('api_key: "')],
    ["flags", () => fill("--token ")],
    ["dashes", () => fill("-")],
    ["curl -u repeated", () => fill("curl -u a:b ")],
    ["lines after a redaction", () => `${REDACTED}\n${fill("a1B2c3D4e5\n")}`],
    ["200 KB lines without spaces", () => fill(`${"x".repeat(200 * 1024)}\n`)],
    ["words", () => fill("The quick brown fox jumps over the lazy dog. ")],
  ];

  it.each(shapes)("1 MB of %s", (_name, make) => {
    const text = make();
    const started = performance.now();
    const out = scrubSecrets(text);
    const took = performance.now() - started;
    expect(out.length).toBeGreaterThan(0);
    // Each takes 10 to 80 ms; a pattern gone quadratic takes minutes.
    expect(took).toBeLessThan(2000);
  });
});
