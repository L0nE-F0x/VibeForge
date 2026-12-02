import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { writeFileAtomic } from "./fsx.js";
import { RUN_FILES } from "./runs.js";
import { containsSecret, REDACTED, scrubSecrets } from "../shared/secret-scrub.js";

export { containsSecret, REDACTED, scrubSecrets };

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

const SCRUBBED_RUN_FILES = [
  RUN_FILES.preamble,
  RUN_FILES.scrollback,
  RUN_FILES.screen,
  RUN_FILES.transcript,
  RUN_FILES.patch,
] as const;

/** Scrub a diagnostics payload when secret scrubbing is enabled. */
export function scrubDiagnostics(text: string, enabled = true): string {
  return enabled ? scrubSecrets(text) : text;
}

/**
 * Scrub secrets in place from a single run file (plain or `.gz`), preserving 0o600 permissions
 * and writing atomically only when at least one secret was redacted.
 */
export async function scrubRunFile(file: string): Promise<boolean> {
  if (file.endsWith(".gz")) {
    let raw: Buffer;
    try {
      raw = await fs.promises.readFile(file);
    } catch {
      return false;
    }
    let text: string;
    try {
      text = (await gunzipAsync(raw)).toString("utf8");
    } catch {
      return false;
    }
    const scrubbed = scrubSecrets(text);
    if (scrubbed === text) return false;
    const packed = await gzipAsync(Buffer.from(scrubbed, "utf8"), { level: 6 });
    const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.promises.writeFile(temp, packed, { mode: 0o600 });
      await fs.promises.chmod(temp, 0o600);
      await fs.promises.rename(temp, file);
    } catch {
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      return false;
    }
    return true;
  }

  let text: string;
  try {
    text = await fs.promises.readFile(file, "utf8");
  } catch {
    return false;
  }
  const scrubbed = scrubSecrets(text);
  if (scrubbed === text) return false;
  writeFileAtomic(file, scrubbed, { mode: 0o600 });
  return true;
}

/**
 * Scrub persisted text files in a run directory (`preamble.md`, `scrollback.txt`, `terminal.ansi`,
 * `transcript.txt`, `diff.patch`, and any gzipped variants). Safe on missing folders.
 */
export async function scrubRunDir(dir: string): Promise<boolean> {
  if (!dir) return false;
  let changed = false;
  for (const name of SCRUBBED_RUN_FILES) {
    const plain = path.join(dir, name);
    if (fs.existsSync(plain) && (await scrubRunFile(plain))) changed = true;
    const gz = `${plain}.gz`;
    if (fs.existsSync(gz) && (await scrubRunFile(gz))) changed = true;
  }
  return changed;
}
