import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";

type Sink = { runDir: string | null; scrollFd: number | null; scrollBytes: number; scrollFile: string | null; trimAfter?: number; scrubSecrets?: boolean; held?: string };
type Say = (kind: string, text: string) => void;
// The terminal host's own module, plain CommonJS.
const require = createRequire(import.meta.url);
const scrollback = require(path.resolve("electron/scrollback-file.cjs")) as {
  MAX_SCROLLBACK_BYTES: number;
  scrubSecrets(text: string): string;
  limitedLog(log: (...parts: unknown[]) => void, now?: () => number): Say;
  openScrollback(sink: Sink, say: Say): void;
  appendScrollback(sink: Sink, data: string, say: Say): void;
  flushScrollback(sink: Sink, say: Say): void;
  trimScrollback(sink: Sink, say: Say, io?: unknown): void;
  writeWhole(file: string, text: string, scrub?: boolean): void;
};

let dir = "";
afterEach(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function sink() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-scrollback-"));
  const made = { runDir: dir, scrollFd: null as number | null, scrollBytes: 0, scrollFile: null as string | null };
  return made;
}

/** Numbered lines, `count` of them from `from`, each 16 bytes. */
const lines = (from: number, count: number) => Array.from({ length: count }, (_, i) => `${String(from + i).padStart(15, "0")}\n`).join("");

describe("a terminal's scrollback file", () => {
  it("is cut back to its last 2 MB once it passes 2.5 MB, through a file beside it", () => {
    const said: string[] = [];
    const say = (kind: string, text: string) => said.push(`${kind}: ${text}`);
    const s = sink();
    scrollback.openScrollback(s, say);
    // 2.5 MB and a bit, in 64 KB pieces.
    for (let piece = 0; piece < 41; piece += 1) scrollback.appendScrollback(s, lines(piece * 4096, 4096), say);
    const text = fs.readFileSync(path.join(dir, "scrollback.txt"), "utf8");
    expect(said).toEqual([]);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(scrollback.MAX_SCROLLBACK_BYTES + 64 * 1024);
    expect(text.endsWith(lines(40 * 4096 + 4095, 1))).toBe(true);
    // Nothing left beside it, and it is still only the owner's.
    expect(fs.readdirSync(dir)).toEqual(["scrollback.txt"]);
    expect(fs.statSync(path.join(dir, "scrollback.txt")).mode & 0o777).toBe(0o600);
    // Appending goes on into the file that took the name.
    scrollback.appendScrollback(s, "END\n", say);
    expect(fs.readFileSync(path.join(dir, "scrollback.txt"), "utf8").endsWith("END\n")).toBe(true);
  });

  it("starts at a whole character when the cut falls inside one (L-53)", () => {
    const say = vi.fn();
    const s = sink();
    scrollback.openScrollback(s, say);
    // "€" is three bytes: one byte of filler puts the cut one byte into a "€".
    const tail = "€".repeat(Math.floor(scrollback.MAX_SCROLLBACK_BYTES / 3) + 10);
    const text = `ab${tail}`;
    fs.writeSync(s.scrollFd!, text);
    s.scrollBytes = Buffer.byteLength(text);
    const cutAt = Buffer.byteLength(text) - scrollback.MAX_SCROLLBACK_BYTES;
    expect((cutAt - 2) % 3).not.toBe(0);
    scrollback.trimScrollback(s, say);
    const kept = fs.readFileSync(path.join(dir, "scrollback.txt"));
    expect(kept.toString("utf8").includes("\uFFFD")).toBe(false);
    expect(kept.toString("utf8").startsWith("€")).toBe(true);
    expect(s.scrollBytes).toBe(kept.length);
    expect(say).not.toHaveBeenCalled();
  });

  it("stays whole when the cut fails partway (a full disk), and keeps taking output", () => {
    const said: string[] = [];
    const say = (kind: string, text: string) => said.push(`${kind}: ${text}`);
    const s = sink();
    scrollback.openScrollback(s, say);
    const before = lines(0, 160_000);
    fs.writeSync(s.scrollFd!, before);
    s.scrollBytes = Buffer.byteLength(before);
    // The disk fills halfway through writing the part kept.
    const full = {
      writeFileSync: (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView) => {
        fs.writeFileSync(file, (data as Buffer).subarray(0, 1000));
        throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
      },
      renameSync: fs.renameSync,
    };
    scrollback.trimScrollback(s, say, full as never);
    expect(fs.readFileSync(path.join(dir, "scrollback.txt"), "utf8")).toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["scrollback.txt"]);
    expect(said).toEqual(["scrollback: could not cut it back: ENOSPC: no space left on device, write"]);
    // Output goes on being kept, and the cut isn't tried again on every chunk.
    scrollback.appendScrollback(s, "MORE\n", say);
    expect(fs.readFileSync(path.join(dir, "scrollback.txt"), "utf8")).toBe(`${before}MORE\n`);
    expect(said).toHaveLength(1);
  });
});

describe("trouble said once a minute", () => {
  it("counts what it held back", () => {
    let now = 0;
    const logged: string[] = [];
    const say = scrollback.limitedLog((...parts: unknown[]) => logged.push(parts.join(" ")), () => now);
    say("scrollback", "ENOSPC");
    say("scrollback", "ENOSPC");
    say("artifacts", "ENOSPC");
    say("scrollback", "ENOSPC");
    now = 60_000;
    say("scrollback", "ENOSPC");
    expect(logged).toEqual(["scrollback: ENOSPC", "artifacts: ENOSPC", "scrollback: ENOSPC (and 2 more like it in the last minute)"]);
  });
});

describe("a run file written whole", () => {
  it("replaces the old one only once it is complete, owner-only, with nothing left beside it", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-whole-"));
    const file = path.join(dir, "terminal.ansi");
    fs.writeFileSync(file, "old");
    scrollback.writeWhole(file, "new screen");
    expect(fs.readFileSync(file, "utf8")).toBe("new screen");
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir)).toEqual(["terminal.ansi"]);
    // Into a folder that is gone: it says so, and leaves nothing.
    expect(() => scrollback.writeWhole(path.join(dir, "gone", "transcript.txt"), "x")).toThrow(/ENOENT/);
  });

  it("scrubs secrets across tokens, auth headers, URLs and env/property assignments while keeping benign placeholders", () => {
    expect(scrollback.scrubSecrets("")).toBe("");
    const sample = [
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----",
      "Authorization: Bearer abcdef1234567890",
      "token=Bearer abcdef1234567890abcdef",
      "auth=Basic dXNlcjpzdXBlcnNlY3JldHBhc3M=",
      "url=https://alice:hunter2secret@db.internal:5432/app",
      'MY_SECRET="super-secret-value"',
      "API_KEY='single-quoted-secret'",
      "DB_PASSWORD=bare_secret_value",
      'password: "top-secret-password"',
      "API_KEY=$MY_ENV_REF",
      'CLIENT_SECRET=""',
      'AUTH_TOKEN="<placeholder>"',
      "PASSWORD=changeme",
    ].join("\n");
    const scrubbed = scrollback.scrubSecrets(sample);
    expect(scrubbed).not.toContain("MIIEpAIBAAKCAQEA");
    expect(scrubbed).not.toContain("abcdef1234567890");
    expect(scrubbed).not.toContain("dXNlcjpzdXBlcnNlY3JldHBhc3M=");
    expect(scrubbed).not.toContain("hunter2secret");
    expect(scrubbed).not.toContain("super-secret-value");
    expect(scrubbed).not.toContain("single-quoted-secret");
    expect(scrubbed).not.toContain("bare_secret_value");
    expect(scrubbed).not.toContain("top-secret-password");
    expect(scrubbed).toContain("https://alice:[REDACTED]@db.internal:5432/app");
    expect(scrubbed).toContain('MY_SECRET="[REDACTED]"');
    expect(scrubbed).toContain("API_KEY='[REDACTED]'");
    expect(scrubbed).toContain("DB_PASSWORD=[REDACTED]");
    expect(scrubbed).toContain("API_KEY=$MY_ENV_REF");
    expect(scrubbed).toContain('CLIENT_SECRET=""');
    expect(scrubbed).toContain('AUTH_TOKEN="<placeholder>"');
    expect(scrubbed).toContain("PASSWORD=changeme");
  });

  it("reports open and write errors without throwing", () => {
    const said: string[] = [];
    const say = (kind: string, text: string) => said.push(`${kind}: ${text}`);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-scrollback-err-"));
    const bad = { runDir: path.join(dir, "missing"), scrollFd: null as number | null, scrollBytes: 0, scrollFile: null as string | null };
    scrollback.openScrollback(bad, say);
    expect(bad.scrollFd).toBeNull();
    expect(said).toHaveLength(1);

    const closed = { runDir: dir, scrollFd: null as number | null, scrollBytes: 0, scrollFile: null as string | null };
    scrollback.openScrollback(closed, say);
    fs.closeSync(closed.scrollFd!);
    scrollback.appendScrollback(closed, "after-close\n", say);
    expect(said).toHaveLength(2);
  });
});


describe("scrubbing a terminal's output chunk by chunk", () => {
  /** Assemble synthetic test tokens at runtime so secret scanners never flag fixture literals. */
  const fakeToken = (...parts: string[]) => parts.join("");
  const quiet: Say = () => undefined;

  /** What reaches the file when `text` arrives cut at `cuts`. */
  function written(text: string, cuts: number[]): string {
    const s: Sink = { ...sink(), scrubSecrets: true };
    scrollback.openScrollback(s, quiet);
    let from = 0;
    for (const cut of [...cuts, text.length]) {
      scrollback.appendScrollback(s, text.slice(from, cut), quiet);
      from = cut;
    }
    scrollback.flushScrollback(s, quiet);
    fs.closeSync(s.scrollFd!);
    const disk = fs.readFileSync(path.join(dir, "scrollback.txt"), "utf8");
    fs.rmSync(dir, { recursive: true, force: true });
    return disk;
  }

  const key = fakeToken("sk-ant-api03-", "AbCdEfGh1234567890IjKlMnOp", "QrStUv0987654321WxYz", "aB3dE6gH9jK2mN5pQ8sT", "uV1wX4yZ7bC0dF3gH6jK", "mN9pQ2rS5tU8vW1xY4zA");
  const samples: [string, string, string][] = [
    ["a bare key", `$ echo it\r\n${key}\r\n$ `, key],
    ["a key in an assignment", `first line\nANTHROPIC_API_KEY=${key}\nlast line\n`, key],
    ["a password in a .env line", "PORT=3000\nDB_PASSWORD=correct-horse-battery\nNODE_ENV=test\n", "correct-horse-battery"],
    ["a header", `> GET / HTTP/1.1\r\n> Authorization: Bearer ${fakeToken("abcdef", "1234567890", "ABCDEFghij")}\r\n> Accept: */*\r\n`, fakeToken("abcdef", "1234567890", "ABCDEFghij")],
    ["a URL with a password", "cloning https://deploy:s3cretpw99@git.example.com/app.git ...\n", "s3cretpw99"],
    ["a coloured key with no line end yet", `\x1b[33mkey\x1b[0m \x1b[31m${key}\x1b[0m`, key],
  ];

  it.each(samples)("redacts %s, wherever the chunks are cut", (_name, text, secret) => {
    const whole = scrollback.scrubSecrets(text);
    expect(whole).not.toContain(secret);
    for (let cut = 1; cut < text.length; cut += 1) {
      const disk = written(text, [cut]);
      // Cut anywhere, the file holds what scrubbing the whole text gives: none of the secret, head or tail.
      if (disk !== whole) expect(disk, `cut at ${cut}`).toBe(whole);
    }
    // Three pieces, and a byte at a time.
    for (let cut = 3; cut < text.length - 3; cut += 7) expect(written(text, [cut, cut + 2]), `cuts at ${cut}, ${cut + 2}`).toBe(whole);
    expect(written(text, Array.from({ length: text.length - 1 }, (_, i) => i + 1))).toBe(whole);
  });

  it("redacts a private key block that arrives in pieces", () => {
    const body = Array.from({ length: 24 }, (_, i) => fakeToken("MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC", String(i).padStart(2, "0"), "abcdefghijk"));
    const text = `reading key\n-----BEGIN PRIVATE KEY-----\n${body.join("\n")}\n-----END PRIVATE KEY-----\ndone\n`;
    const whole = "reading key\n[REDACTED]\ndone\n";
    expect(scrollback.scrubSecrets(text)).toBe(whole);
    for (let cut = 1; cut < text.length; cut += 5) {
      const disk = written(text, [cut]);
      if (disk !== whole) expect(disk, `cut at ${cut}`).toBe(whole);
    }
    expect(written(text, Array.from({ length: Math.floor(text.length / 64) }, (_, i) => (i + 1) * 64))).toBe(whole);
  });

  it("redacts the rest of a wrapped key that comes in a later chunk", () => {
    const first = `│ ANTHROPIC_API_KEY=${key.slice(0, 40)} │\r\n`;
    const rest = `│ ${key.slice(40, 70)} │\r\n│ ${key.slice(70)} │\r\n│ done │\r\n`;
    expect(written(first + rest, [first.length])).toBe("│ ANTHROPIC_API_KEY=[REDACTED] │\r\n│ [REDACTED] │\r\n│ [REDACTED] │\r\n│ done │\r\n");
    expect(written(first + rest, [first.length, first.length + 9])).toBe(scrollback.scrubSecrets(first + rest));
  });

  it("writes whole lines at once, and an unfinished one once the terminal is quiet", () => {
    vi.useFakeTimers();
    try {
      const s: Sink = { ...sink(), scrubSecrets: true };
      scrollback.openScrollback(s, quiet);
      const file = path.join(dir, "scrollback.txt");
      scrollback.appendScrollback(s, "building...\r\nTrust this folder? [y/N] ", quiet);
      // The finished line is on disk now; the prompt waits for its end.
      expect(fs.readFileSync(file, "utf8")).toBe("building...\r\n");
      vi.advanceTimersByTime(300);
      expect(fs.readFileSync(file, "utf8")).toBe("building...\r\nTrust this folder? [y/N] ");
      expect(s.held).toBe("");
      // More output before the quiet is up keeps waiting, and nothing is written twice.
      scrollback.appendScrollback(s, "y", quiet);
      vi.advanceTimersByTime(100);
      scrollback.appendScrollback(s, "es\r\n", quiet);
      expect(fs.readFileSync(file, "utf8")).toBe("building...\r\nTrust this folder? [y/N] yes\r\n");
      vi.advanceTimersByTime(1000);
      expect(fs.readFileSync(file, "utf8")).toBe("building...\r\nTrust this folder? [y/N] yes\r\n");
      fs.closeSync(s.scrollFd!);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds back no more than a key block's length, however long a line gets", () => {
    const s: Sink = { ...sink(), scrubSecrets: true };
    scrollback.openScrollback(s, quiet);
    const piece = "0123456789abcdef ".repeat(256); // 4 KB, no line end
    let most = 0;
    for (let i = 0; i < 64; i += 1) {
      scrollback.appendScrollback(s, piece, quiet);
      most = Math.max(most, (s.held ?? "").length);
    }
    expect(most).toBeLessThanOrEqual(16 * 1024 + piece.length);
    scrollback.flushScrollback(s, quiet);
    fs.closeSync(s.scrollFd!);
    expect(fs.readFileSync(path.join(dir, "scrollback.txt"), "utf8")).toBe(piece.repeat(64));
  });

  it("leaves output as it comes when scrubbing is off, and writes a held line when it is switched off", () => {
    const s: Sink = { ...sink(), scrubSecrets: false };
    scrollback.openScrollback(s, quiet);
    const file = path.join(dir, "scrollback.txt");
    scrollback.appendScrollback(s, `API_KEY=${key} and no line end`, quiet);
    expect(fs.readFileSync(file, "utf8")).toBe(`API_KEY=${key} and no line end`);
    s.scrubSecrets = true;
    scrollback.appendScrollback(s, `\nTOKEN=${key.slice(0, 30)}`, quiet);
    s.scrubSecrets = false;
    scrollback.appendScrollback(s, "tail\n", quiet);
    fs.closeSync(s.scrollFd!);
    // The half-line held while scrubbing was on went out scrubbed, in order, before what came after.
    expect(fs.readFileSync(file, "utf8")).toBe(`API_KEY=${key} and no line end\nTOKEN=[REDACTED]tail\n`);
  });
});
