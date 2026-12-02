// @ts-check
"use strict";
// A terminal's raw output, kept in its run folder as scrollback.txt: appended as it comes, and cut
// back to its last 2 MB whenever it passes 2.5 MB. It is the screen a run falls back to when its
// final frame was never written, so the cut never touches the file in place: the part kept is
// written to a file beside it, which then takes its name. A crash or a full disk partway through
// leaves the file as it was, only longer than the cap.

const fs = require("fs");
const path = require("path");

const MAX_SCROLLBACK_BYTES = 2 * 1024 * 1024;
const SCROLLBACK_SLACK_BYTES = 512 * 1024;
const REDACTED = "[REDACTED]";

// Mirrors src/shared/secret-scrub.ts for plain Node CJS persistence in pty-host.cjs.
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const BOUNDARY_START = "(?<=^|[^A-Za-z0-9_]|\\x1b\\[[0-9;?]*[A-Za-z])";
const TOKEN_PATTERNS = [
  new RegExp(`${BOUNDARY_START}sk-(?:ant-api\\d*-|ant-|proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}whsec_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}github_pat_[A-Za-z0-9_]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}xox[baprs]-[0-9A-Za-z-]{10,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}xapp-\\d-[A-Z0-9]+-\\d+-[a-z0-9]{16,}\\b`, "gi"),
  new RegExp(`${BOUNDARY_START}AIza[0-9A-Za-z_-]{30,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}hf_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}xai-[A-Za-z0-9_-]{16,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}npm_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}pypi-[A-Za-z0-9_-]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}glpat-[A-Za-z0-9_-]{16,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}vf_[0-9a-f]{32}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}vfd_[0-9a-f]{48}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b`, "g"),
];
const AUTH_HEADER = new RegExp(
  `${BOUNDARY_START}((?:Proxy-)?Authorization\\s*:\\s*(?:Bearer|Basic|Token)\\s+)(?!\\[REDACTED\\])([^\\s'"\`\\\\,;\\r\\n\\x1b]{6,})`,
  "gi",
);
const BEARER_TOKEN = new RegExp(
  `${BOUNDARY_START}(Bearer\\s+)(?!\\[REDACTED\\])([A-Za-z0-9._~+/=-]{16,})(?=\\b|$|\\s|["'\`,;)\\]}]|\\x1b)`,
  "g",
);
const BASIC_TOKEN = new RegExp(
  `${BOUNDARY_START}(Basic\\s+)(?!\\[REDACTED\\])([A-Za-z0-9+/]{16,}={0,2})(?=\\b|$|\\s|["'\`,;)\\]}]|\\x1b)`,
  "g",
);
const CREDENTIAL_URL = new RegExp(
  `${BOUNDARY_START}([a-z][a-z0-9+.-]*:\\/\\/)([^/\\s:@'"\`]+):(?!\\[REDACTED\\]@)([^/\\s@'"\`\\r\\n\\x1b]+)@`,
  "gi",
);
const SECRET_ENV_KEY =
  "(?:[A-Z][A-Z0-9_]*_(?:API_KEY|APIKEY|SECRET_KEY|ACCESS_KEY|SECRET_ACCESS_KEY|PRIVATE_KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|AUTH_TOKEN|AUTH)|API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PRIVATE_KEY|SECRET_KEY|AWS_SECRET_ACCESS_KEY|DATABASE_PASSWORD|DB_PASSWORD|PASSWORD|PASSWD|PASSPHRASE|SECRET)";
const SECRET_PROP_KEY =
  "(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|signing[_-]?secret|webhook[_-]?secret|encryption[_-]?key|session[_-]?secret|bearer[_-]?token|aws_secret_access_key|password|passwd|passphrase)";
const ASSIGN_LEAD = "(?:^[+-]?|[\\s,{;(\\[]|\\x1b\\[[0-9;?]*[A-Za-z])";
const ASSIGN_VALUE = '(?:"([^"\\r\\n\\x1b]*)"|\'([^\'\\r\\n\\x1b]*)\'|(?!\\[REDACTED\\])([^\\s\'",;}\\]\\r\\n\\x1b]+))';
const ENV_ASSIGNMENT = new RegExp(
  `(${ASSIGN_LEAD}(?:export\\s+)?(?:"|')?(?:${SECRET_ENV_KEY})(?:"|')?\\s*[:=]\\s*)${ASSIGN_VALUE}`,
  "gm",
);
const PROP_ASSIGNMENT = new RegExp(
  `(${ASSIGN_LEAD}(?:"|')?(?:${SECRET_PROP_KEY})(?:"|')?\\s*[:=]\\s*)${ASSIGN_VALUE}`,
  "gim",
);
const BENIGN_VALUES = new Set(["", REDACTED, "redacted", "true", "false", "null", "undefined", "none", "empty", "changeme", "example", "placeholder", "your_key_here", "your-api-key", "xxx", "****"]);

/** @param {string} raw */
function isBenignValue(raw) {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === REDACTED) return true;
  if (/^\$[\w{}]+$/.test(trimmed) || /^<[^<>\s]+>$/.test(trimmed) || /^\{[^{}\s]+\}$/.test(trimmed) || /^\*+$/.test(trimmed)) return true;
  return BENIGN_VALUES.has(trimmed.toLowerCase());
}

/**
 * @param {string} full
 * @param {string} prefix
 * @param {string | undefined} doubleQuoted
 * @param {string | undefined} singleQuoted
 * @param {string | undefined} bare
 */
function redactAssign(full, prefix, doubleQuoted, singleQuoted, bare) {
  if (doubleQuoted !== undefined) return isBenignValue(doubleQuoted) ? full : `${prefix}"${REDACTED}"`;
  if (singleQuoted !== undefined) return isBenignValue(singleQuoted) ? full : `${prefix}'${REDACTED}'`;
  if (bare !== undefined) return isBenignValue(bare) ? full : `${prefix}${REDACTED}`;
  return full;
}

/**
 * Redact API keys, provider tokens, PEM private keys, and secret-named assignments before writing to disk.
 * @param {string} text
 * @returns {string}
 */
function scrubSecrets(text) {
  if (!text) return text;
  let out = text.replace(PEM_BLOCK, REDACTED);
  out = out.replace(PEM_HEADER, REDACTED);
  out = out.replace(AUTH_HEADER, (full, prefix, value) => (value === REDACTED ? full : `${prefix}${REDACTED}`));
  out = out.replace(BEARER_TOKEN, (full, prefix, value) => (value === REDACTED ? full : `${prefix}${REDACTED}`));
  out = out.replace(BASIC_TOKEN, (full, prefix, value) => (value === REDACTED ? full : `${prefix}${REDACTED}`));
  out = out.replace(CREDENTIAL_URL, (full, proto, user, pass) => (pass === REDACTED ? full : `${proto}${user}:${REDACTED}@`));
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  out = out.replace(ENV_ASSIGNMENT, redactAssign);
  out = out.replace(PROP_ASSIGNMENT, redactAssign);
  return out;
}

/**
 * A run folder's scrollback file, open for appending.
 * @typedef {{
 *   runDir: string | null,
 *   scrollFd: number | null,
 *   scrollBytes: number,
 *   scrollFile: string | null,
 *   trimAfter?: number,
 *   scrubSecrets?: boolean,
 * }} ScrollbackSink
 */

/**
 * The file system calls a cut makes, so a test can make one fail partway.
 * @typedef {{ writeFileSync: typeof fs.writeFileSync, renameSync: typeof fs.renameSync }} TrimFs
 */

/** @param {unknown} error */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Say each kind of trouble at most once a minute, with how many more there were: a full disk fails
 * every write of every terminal, many times a second.
 * @param {(...parts: unknown[]) => void} log
 * @param {() => number} [now]
 */
function limitedLog(log, now = Date.now) {
  /** @type {Map<string, { at: number, quiet: number }>} */
  const said = new Map();
  /**
   * @param {string} kind
   * @param {string} text
   */
  return (kind, text) => {
    const at = now();
    const last = said.get(kind);
    if (last && at - last.at < 60_000) {
      last.quiet += 1;
      return;
    }
    log(`${kind}: ${text}${last?.quiet ? ` (and ${last.quiet} more like it in the last minute)` : ""}`);
    said.set(kind, { at, quiet: 0 });
  };
}

/**
 * @param {ScrollbackSink} sink
 * @param {(kind: string, text: string) => void} say
 */
function openScrollback(sink, say) {
  if (!sink.runDir) return;
  const file = path.join(sink.runDir, "scrollback.txt");
  try {
    sink.scrollFd = fs.openSync(file, "a", 0o600);
    fs.fchmodSync(sink.scrollFd, 0o600);
    sink.scrollBytes = fs.fstatSync(sink.scrollFd).size;
    sink.scrollFile = file;
  } catch (error) {
    say("scrollback", messageOf(error));
    sink.scrollFd = null;
  }
}

/**
 * @param {ScrollbackSink} sink
 * @param {string} data
 * @param {(kind: string, text: string) => void} say
 */
function appendScrollback(sink, data, say) {
  if (sink.scrollFd == null) return;
  try {
    const out = sink.scrubSecrets ? scrubSecrets(data) : data;
    const bytes = Buffer.from(out, "utf8");
    fs.writeSync(sink.scrollFd, bytes);
    sink.scrollBytes += bytes.length;
  } catch (error) {
    say("scrollback", messageOf(error));
    return;
  }
  if (sink.scrollBytes > (sink.trimAfter ?? MAX_SCROLLBACK_BYTES + SCROLLBACK_SLACK_BYTES)) trimScrollback(sink, say);
}

/**
 * Keep the last 2 MB: written beside the file, which then takes its name. Trimming in 512 KB
 * steps keeps the rewrite rare. A cut that fails leaves the file whole and is tried again only
 * after another 512 KB.
 * @param {ScrollbackSink} sink
 * @param {(kind: string, text: string) => void} say
 * @param {TrimFs} [io]
 */
function trimScrollback(sink, say, io = fs) {
  const writing = sink.scrollFd;
  const file = sink.scrollFile;
  if (writing == null || file == null) return;
  const temp = path.join(path.dirname(file), `.scrollback.txt.${process.pid}.tmp`);
  let size = sink.scrollBytes;
  try {
    size = fs.fstatSync(writing).size;
    const keep = Math.min(size, MAX_SCROLLBACK_BYTES);
    const buffer = Buffer.alloc(keep);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buffer, 0, keep, size - keep);
    } finally {
      fs.closeSync(fd);
    }
    io.writeFileSync(temp, buffer, { mode: 0o600 });
    io.renameSync(temp, file);
    // The open descriptor still writes to the file that was replaced: the new one takes over.
    sink.scrollFd = fs.openSync(file, "a", 0o600);
    sink.scrollBytes = keep;
    sink.trimAfter = undefined;
    try {
      fs.closeSync(writing);
    } catch {
      /* closed */
    }
  } catch (error) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      /* nothing was written */
    }
    say("scrollback", `could not cut it back: ${messageOf(error)}`);
    sink.scrollBytes = size;
    sink.trimAfter = size + SCROLLBACK_SLACK_BYTES;
  }
}

/**
 * A run file written whole (the final screen, the transcript): through a file beside it that is on
 * disk before it takes the name, so a crash or a full disk leaves no half of one. Throws on failure,
 * with nothing left beside it.
 * @param {string} file
 * @param {string} text
 * @param {boolean} [scrub]
 */
function writeWhole(file, text, scrub = false) {
  const out = scrub ? scrubSecrets(text) : text;
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    const fd = fs.openSync(temp, "w", 0o600);
    try {
      fs.writeFileSync(fd, out);
      fs.fchmodSync(fd, 0o600);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

module.exports = { MAX_SCROLLBACK_BYTES, SCROLLBACK_SLACK_BYTES, scrubSecrets, limitedLog, openScrollback, appendScrollback, trimScrollback, writeWhole };
