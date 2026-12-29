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

// A copy of src/shared/secret-scrub.ts for this plain CommonJS file, which the terminal host loads as it
// is: the reasons for each pattern are written there. tests/unit/secret-scrub-parity.test.ts fails
// when the two drift.
const ANSI = "\\x1b\\[[0-9;?]{0,16}[A-Za-z]";
// Leading boundary that also recognizes ANSI CSI escape sequences (e.g. `\x1b[31msk-...`)
const BOUNDARY_START = `(?<=^|[^A-Za-z0-9_]|${ANSI})`;
// The same, for tokens whose body may hold `-`: a run of token characters has one place to start.
const BOUNDARY_STRICT = `(?<=^|[^A-Za-z0-9_-]|${ANSI})`;

// PEM private key blocks (RSA, EC, OPENSSH, DSA, PGP, PKCS8, encrypted, etc.): found by their
// header, then closed by the next END line (see redactPem).
const PEM_BEGIN = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g;
// A line of a key's body, for a block whose END never came (a cut-off log, a split chunk).
const PEM_BODY_LINE = /(?:\r?\n|\r)[ \t]*(?:[A-Za-z0-9+/=]{16,76}|[A-Za-z-]{4,20}: [^\r\n]{0,80})?[ \t]*(?=\r?\n|\r|$)/y;
const PEM_MAX_BODY = 16 * 1024;

// High-precision provider tokens & API keys, in one pass. Each entry: [name, body].
/** @type {readonly (readonly [string, string])[]} */
const TOKEN_SHAPES = [
  // OpenAI, Anthropic, OpenRouter and the like (sk-ant-*, sk-proj-*, sk-svcacct-*, sk-or-v1-*, sk-*)
  ["sk", "sk-(?:ant-api\\d*-|ant-|proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\\b"],
  // Stripe secret, restricted and publishable keys, and webhook secrets
  ["stripe", "(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\\b"],
  ["whsec", "whsec_[A-Za-z0-9]{20,}\\b"],
  // GitHub classic & fine-grained PATs
  ["github", "(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b"],
  ["github-pat", "github_pat_[A-Za-z0-9_]{20,}\\b"],
  // AWS access key IDs
  ["aws", "(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\\b"],
  // Slack bot/user/app tokens
  ["slack", "xox[baprs]-[0-9A-Za-z-]{10,}\\b"],
  ["slack-app", "[xX][aA][pP][pP]-\\d-[A-Za-z0-9]{1,40}-\\d{1,20}-[A-Za-z0-9]{16,}\\b"],
  // Google API keys and OAuth access tokens
  ["google", "AIza[0-9A-Za-z_-]{30,}\\b"],
  ["google-oauth", "ya29\\.[A-Za-z0-9_-]{20,}\\b"],
  // Hugging Face, xAI, npm, PyPI, GitLab, Groq, Tavily, Tailscale, Perplexity, Replicate, DigitalOcean, Shopify
  ["hf", "hf_[A-Za-z0-9]{20,}\\b"],
  ["xai", "xai-[A-Za-z0-9_-]{16,}\\b"],
  ["npm", "npm_[A-Za-z0-9]{20,}\\b"],
  ["pypi", "pypi-[A-Za-z0-9_-]{20,}\\b"],
  ["gitlab", "glpat-[A-Za-z0-9_-]{16,}\\b"],
  ["groq", "gsk_[A-Za-z0-9]{20,}\\b"],
  ["tavily", "tvly-[A-Za-z0-9_-]{16,}\\b"],
  ["tailscale", "tskey-[A-Za-z0-9-]{16,}\\b"],
  ["perplexity", "pplx-[A-Za-z0-9]{24,}\\b"],
  ["replicate", "r8_[A-Za-z0-9]{24,}\\b"],
  ["digitalocean", "dop_v1_[a-f0-9]{32,}\\b"],
  ["shopify", "shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}\\b"],
  // SendGrid (SG.id.secret), Discord and Telegram bot tokens, age secret keys
  ["sendgrid", "SG\\.[A-Za-z0-9_-]{16,64}\\.[A-Za-z0-9_-]{16,64}\\b"],
  ["discord", "[MNO][A-Za-z0-9_-]{23,25}\\.[A-Za-z0-9_-]{6}\\.[A-Za-z0-9_-]{27,45}\\b"],
  ["telegram", "\\d{8,10}:AA[A-Za-z0-9_-]{33}\\b"],
  ["age", "AGE-SECRET-KEY-1[A-Z0-9]{58}\\b"],
  // VibeForge companion pairing code & paired device keys (never matches KEYRING_TOKEN_SENTINEL "vf_keyring")
  ["vf", "vf_[0-9a-f]{32}\\b"],
  ["vfd", "vfd_[0-9a-f]{48}\\b"],
  // JWTs (header.payload.signature)
  ["jwt", "eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b"],
];
const PROVIDER_TOKEN = new RegExp(`${BOUNDARY_STRICT}(?:${TOKEN_SHAPES.map(([, body]) => body).join("|")})`, "g");
// A hyphenated word that only looks like a key by its prefix (`sk-circle-fade-dot-wrapper`, a CSS class).
const WORDISH_TOKEN = /^[a-z]+(?:-[a-z]+)+$/;

// Webhook addresses whose path is the secret
const WEBHOOK_URL = /(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/\d{1,24}\/)(?!\[REDACTED\])[A-Za-z0-9/_-]{20,}/g;

// HTTP Authorization / Proxy-Authorization headers (preserve header + scheme, redact value)
const AUTH_HEADER = new RegExp(
  `${BOUNDARY_START}((?:Proxy-)?Authorization[ \\t]{0,8}:[ \\t]{0,8}(?:Bearer|Basic|Token|ApiKey|Api-Key)[ \\t]{1,8})(?!\\[REDACTED\\])([^\\s'"\`\\\\,;\\r\\n\\x1b]{6,})`,
  "gi",
);
// Standalone Bearer or base64 Basic credentials
const BEARER_TOKEN = new RegExp(
  `${BOUNDARY_START}(Bearer[ \\t]{1,8})(?!\\[REDACTED\\])([A-Za-z0-9._~+/=-]{16,})(?=\\b|$|\\s|["'\`,;)\\]}]|\\x1b)`,
  "g",
);
const BASIC_TOKEN = new RegExp(
  `${BOUNDARY_START}(Basic[ \\t]{1,8})(?!\\[REDACTED\\])([A-Za-z0-9+/]{16,}={0,2})(?=\\b|$|\\s|["'\`,;)\\]}]|\\x1b)`,
  "g",
);

// URLs carrying embedded credentials: a user and password before the host, or (as Redis has it) a password alone.
// Found from the `://`, so a long run of scheme characters is read once.
const CREDENTIAL_URL = /(?<=[A-Za-z0-9+.-])(:\/\/)([^/\s:@'"`]{0,256}):(?!\[REDACTED\]@)([^/\s@'"`\r\n\x1b]{1,512})@/g;
// The same with a token alone before the host (https://TOKEN@github.com/...)
const TOKEN_URL = /(?<=[A-Za-z0-9+.-])(:\/\/)([^/\s:@'"`[\]]{12,256})@(?=[A-Za-z0-9[])/g;

// `curl -u user:pass` (and wget, httpie): the flag alone means too many things elsewhere (`docker run -u 1000:1000`).
const USER_FLAG = /(?<=[ \t])((?:-u|--user)(?:[ \t]{1,8}|=)["']?[^\s:"']{1,128}:)(?!\[REDACTED\])([^\s"']{1,256})/g;
const USER_FLAG_COMMAND = /(?:^|[\s;|&(])(?:curl|wget|https?|xh)(?:[ \t]|$)/;
const SSHPASS = /(\bsshpass[ \t]{1,8}-p[ \t]{0,8}["']?)(?!\[REDACTED\])([^\s"']{1,256})/g;
// .npmrc lines: //registry.npmjs.org/:_authToken=...
const NPMRC_AUTH = /(:_(?:authToken|auth|password)[ \t]{0,8}=[ \t]{0,8}["']?)(?!\[REDACTED\])([^\s"']{4,2048})/g;

// A secret-named key, its `:` or `=`, and a value: `KEY=value`, `+KEY=value` (diff.patch),
// `export KEY="value"`, `"api_key": "value"`, `--password=value`, `?token=value`. The pattern finds
// the name's last word; redactAssignment reads the rest of the name and decides.
const SECRET_WORD =
  "pass(?:word|wd|phrase|code)|secret|token|credentials?|api[ _-]?key|(?:private|access|secret|signing|encryption|auth|license|master)[ _-]?key|_pwd|_KEY|_AUTH";
const VALUE = "(?:\"([^\"\\r\\n\\x1b]{0,2048})\"|'([^'\\r\\n\\x1b]{0,2048})'|([^\\s'\",;}\\]\\r\\n\\x1b]{1,2048}))";
const ASSIGNMENT = new RegExp(`(${SECRET_WORD})(["']?)([ \\t]{0,8}[:=][ \\t]{0,8})${VALUE}`, "gi");
// `--api-key VALUE`, `--db-password VALUE`, `--token VALUE`
const CLI_FLAG = new RegExp(
  `(?<=^|[\\s"'])(--[A-Za-z0-9-]{0,40}?(?:api-?key|pass(?:word|wd|phrase)|token|(?:client|app|webhook|signing)-secret|secret-(?:access-)?key)[ \\t]{1,8})${VALUE}`,
  "gim",
);
const ANSI_END = /\x1b\[[0-9;?]{0,16}[A-Za-z]$/;

// A key wrapped by a TUI: the line after a redaction that ended its own line, when it holds nothing
// but more of the same kind of characters.
const WRAP_PAD = "(?:[ \\t]|[\\u2500-\\u257f|]|\\x1b\\[[0-9;?]{0,16}[A-Za-z]){0,64}";
const WRAP_BREAK = `${WRAP_PAD}(?:\\r?\\n|\\r)${WRAP_PAD}`;
const WRAP_PIECE = "[A-Za-z0-9_-]{6,512}";
const WRAPPED_TAIL = new RegExp(`(\\[REDACTED\\]["']?${WRAP_BREAK})((?:${WRAP_PIECE}${WRAP_BREAK})*${WRAP_PIECE})(?=${WRAP_PAD}(?:\\r?\\n|\\r|$))`, "g");
const WRAP_SPLIT = new RegExp(`(${WRAP_BREAK})`);

const BENIGN_VALUES = new Set([
  "redacted",
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "nil",
  "nan",
  "empty",
  "yes",
  "no",
  "on",
  "off",
  "n/a",
  "todo",
  "tbd",
  "changeme",
  "change-me",
  "example",
  "placeholder",
  "your_key_here",
  "your-api-key",
  "password",
  "passwd",
  "passphrase",
  "passcode",
  "secret",
  "token",
  "apikey",
  "api_key",
  "api-key",
  "credentials",
]);

// Words that stand where a value would in code: types, keywords, literals.
const CODE_WORDS = new Set([
  "string",
  "number",
  "boolean",
  "bigint",
  "symbol",
  "object",
  "unknown",
  "never",
  "any",
  "void",
  "str",
  "int",
  "float",
  "bool",
  "bytes",
  "bytearray",
  "char",
  "varchar",
  "text",
  "blob",
  "uuid",
  "await",
  "async",
  "new",
  "typeof",
  "function",
  "return",
  "this",
  "self",
  "super",
  "required",
  "optional",
  "base64",
  "sha256",
  "sha512",
  "utf8",
]);

/** Changes between lower case, upper case and digits, other characters aside: high in random text, low in words. */
/** @param {string} text */
function alnumSwitches(text) {
  let switches = 0;
  let last = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const kind = code >= 48 && code <= 57 ? 1 : code >= 65 && code <= 90 ? 2 : code >= 97 && code <= 122 ? 3 : 0;
    if (!kind) continue;
    if (last && kind !== last) switches += 1;
    last = kind;
  }
  return switches;
}

/** Whether text reads like a generated key rather than a word or a name. */
/**
 * @param {string} text
 * @param {number} [least]
 */
function looksRandom(text, least = 12) {
  if (text.length < least) return false;
  const switches = alnumSwitches(text);
  return (/\d/.test(text) && /[A-Za-z]/.test(text) && switches >= 3) || switches >= 8;
}

/** A value that stands for a secret without being one: a variable, a template slot, a mask, a stock word. */
/** @param {string} raw */
function isPlaceholder(raw) {
  const value = raw.trim();
  if (!value) return true;
  if (value.includes("[REDACTED")) return true;
  if (/^\$(?:[A-Za-z_{(]|[0-9@*#?!]$)/.test(value) || value.includes("${") || value.includes("{{") || value.includes("<%")) return true; // $API_KEY, ${TOKEN}, $(cmd), $1
  if (/^%(?:[A-Za-z_]\w*%|[sdv]$|[({])/.test(value)) return true; // %TOKEN%, %s, %(name)s
  if (/^<[^<>]{1,80}>$/.test(value)) return true; // <your-token>
  if (/^\{[^{}]{0,80}\}$/.test(value)) return true; // {token}
  if (/^(?:[:@][A-Za-z_]\w*|\?)$/.test(value)) return true; // :password, @password, ? in SQL
  if (/^[*xX.•…_-]{3,}$/.test(value)) return true; // already masked
  if (/^your[-_ ]/i.test(value)) return true;
  return BENIGN_VALUES.has(value.toLowerCase());
}

/** @param {string} value */
function isPathOrUrl(value) {
  return /^(?:~|\.{1,2})?\//.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^[A-Za-z][A-Za-z0-9+.-]{0,31}:\/\//.test(value);
}

/** Whether a quoted right-hand side is a literal secret. `style` is "env", "prop", "cli" or "query". */
/**
 * @param {string} value
 * @param {string} style
 */
function quotedIsSecret(value, style) {
  if (value.length < 4 || isPathOrUrl(value)) return false;
  if (style === "env" || style === "cli") return true;
  // In code and data files a sentence, a translated label or a capitalised word is text for people.
  if (/\s/.test(value) && !value.split(/\s+/).some((word) => looksRandom(word))) return false;
  if (/[^\x00-\x7f]/.test(value) && !value.split(/[^A-Za-z0-9_-]+/).some((word) => looksRandom(word))) return false;
  if (/^[A-Z]?[a-z]{1,11}$/.test(value)) return false; // "Password", "local", "text"
  if (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(value)) return false; // "lock.showPassphrase", a name of something
  if (/^[a-z]+(?:_[a-z]+)+$/.test(value) || /^[a-z]+(?:[A-Z][a-z]+)+$/.test(value)) return false; // "pairing_token", "accessToken"
  return true;
}

/** Whether an unquoted right-hand side is a literal secret, and not code. */
/**
 * @param {string} value
 * @param {string} style
 * @param {boolean} passwordKey
 */
function bareIsSecret(value, style, passwordKey) {
  if (/^[=><!~]/.test(value)) return false; // ==, ===, =>, >=
  if (/[()[\]`]/.test(value)) return false; // a call, an index, a template
  if (style !== "env" && /[{}<>|&!?*\\]/.test(value)) return false;
  if (isPathOrUrl(value)) return false;
  if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value)) return false; // process.env.API_KEY, config.password
  if (/^[A-Za-z_$][\w$]*$/.test(value)) {
    // One word: a variable or a type in code, a password in a .env file.
    if (CODE_WORDS.has(value.toLowerCase())) return false;
    if (style === "env" || style === "cli") return value.length >= 6;
    if (/^[A-Z][a-z]+\d{0,3}[A-Z]?[A-Za-z]*$/.test(value)) return false; // Uint8Array, Sha256Hash
    return (/\d/.test(value) && /[A-Za-z]/.test(value) && value.length >= 8) || value.length >= 24;
  }
  if (/^[\d.,_:+-]+$/.test(value)) return passwordKey && /^\d{6,}$/.test(value); // counts, versions, times
  return value.length >= 6;
}

/**
 * @param {string} full
 * @param {string} word
 * @param {string} closeQuote
 * @param {string} operator
 * @param {string | undefined} doubleQuoted
 * @param {string | undefined} singleQuoted
 * @param {string | undefined} bare
 * @param {number} offset
 * @param {string} text
 */
function redactAssignment(full, word, closeQuote, operator, doubleQuoted, singleQuoted, bare, offset, text) {
  // The rest of the name, to the left of its last word.
  let start = offset;
  const floor = Math.max(0, offset - 65);
  while (start > floor && /[A-Za-z0-9_.-]/.test(text[start - 1])) start -= 1;
  if (start === floor && floor > 0 && /[A-Za-z0-9_.-]/.test(text[start - 1])) return full;
  let name = text.slice(start, offset) + word;
  let dashes = 0;
  while (name[dashes] === "-") dashes += 1;
  name = name.slice(dashes).replace(/^\.+/, "");
  if (!/^[A-Za-z_]/.test(name)) return full;
  let lead = start;
  if (lead > 0 && (text[lead - 1] === '"' || text[lead - 1] === "'")) lead -= 1;
  else if (closeQuote) return full;
  const before = lead > 0 ? text[lead - 1] : "\n";
  const atLineStart = before === "\n" || before === "\r";
  // What may come before a name: a line start (with a diff's + or -), white space, an opening
  // bracket or separator, a query string's ? or &, or a colour code.
  const diffMarker = before === "+" && (lead < 2 || text[lead - 2] === "\n" || text[lead - 2] === "\r");
  const query = (before === "?" || before === "&") && !closeQuote;
  // `cond ? "password" : "text"` reads like a quoted name and its value.
  if (closeQuote && /\?[ \t]{0,8}$/.test(text.slice(Math.max(0, lead - 10), lead))) return full;
  if (!atLineStart && !diffMarker && !query && !/[\s,{;([]/.test(before) && !ANSI_END.test(text.slice(Math.max(0, lead - 20), lead))) return full;

  const lower = name.toLowerCase().replace(/[ -]/g, "_");
  const upperName = /^[A-Z][A-Z0-9_]*$/.test(name);
  const style = query ? "query" : dashes >= 2 || (dashes === 1 && !atLineStart) ? "cli" : upperName && operator === "=" ? "env" : "prop";
  const prefix = `${word}${closeQuote}${operator}`;
  const quoted = doubleQuoted ?? singleQuoted;
  let value = quoted ?? bare ?? "";
  let rest = "";
  if (quoted === undefined) {
    if (style === "query") {
      const cut = value.search(/[&#]/);
      if (cut >= 0) {
        rest = value.slice(cut);
        value = value.slice(0, cut);
      }
    } else if (value.endsWith(")") && !value.includes("(")) {
      // The closing bracket of a call the assignment sits in: connect(password=hunter2)
      rest = ")";
      value = value.slice(0, -1);
    }
  }
  if (isPlaceholder(value)) return full;

  // Names that are only sometimes secret (PRIMARY_KEY, CLIENT_AUTH, credentials: "include") need a value that reads like a key.
  const weak = /(?:^|_)(?:key|auth)$/.test(lower) && !/(?:api|private|access|secret|signing|encryption|auth|license|master)_?key$/.test(lower);
  const credentials = /credentials?$/.test(lower);
  let secret;
  if (weak || credentials) secret = (upperName || credentials) && looksRandom(value, 16) && (quoted !== undefined ? !isPathOrUrl(value) : bareIsSecret(value, style, false));
  else if (lower === value.toLowerCase().replace(/-/g, "_")) secret = false;
  else if (quoted !== undefined) secret = quotedIsSecret(value, style);
  else if (style === "query") secret = value.length >= 8;
  else secret = bareIsSecret(value, style, /pass(?:word|wd|phrase|code)$|_pwd$/.test(lower));
  if (!secret) return full;
  if (doubleQuoted !== undefined) return `${prefix}"${REDACTED}"`;
  if (singleQuoted !== undefined) return `${prefix}'${REDACTED}'`;
  return `${prefix}${REDACTED}${rest}`;
}

/**
 * @param {string} full
 * @param {string} prefix
 * @param {string | undefined} doubleQuoted
 * @param {string | undefined} singleQuoted
 * @param {string | undefined} bare
 */
function redactFlagValue(full, prefix, doubleQuoted, singleQuoted, bare) {
  const quoted = doubleQuoted ?? singleQuoted;
  const value = quoted ?? bare ?? "";
  if (isPlaceholder(value) || value.startsWith("-")) return full;
  if (quoted !== undefined) {
    if (!quotedIsSecret(value, "cli")) return full;
    return doubleQuoted !== undefined ? `${prefix}"${REDACTED}"` : `${prefix}'${REDACTED}'`;
  }
  // After a space a word may be the rest of a sentence ("--token is required"), so one word needs a digit.
  if (/^[A-Za-z_$][\w$]*$/.test(value) ? !(/\d/.test(value) && value.length >= 6) : !bareIsSecret(value, "cli", true)) return full;
  return `${prefix}${REDACTED}`;
}

/** PEM private key blocks, each header to its END line; a block cut short loses its header and the body lines after it. */
/** @param {string} text */
function redactPem(text) {
  if (!text.includes("-----BEGIN ")) return text;
  let out = "";
  let from = 0;
  PEM_BEGIN.lastIndex = 0;
  PEM_END.lastIndex = 0;
  /** @type {RegExpExecArray | null} */
  let end = null;
  let ends = true;
  for (let begin = PEM_BEGIN.exec(text); begin; begin = PEM_BEGIN.exec(text)) {
    const bodyStart = begin.index + begin[0].length;
    // The first END after this header: both searches only ever move forward.
    while (ends && (!end || end.index < bodyStart)) {
      end = PEM_END.exec(text);
      if (!end) ends = false;
    }
    let stop;
    if (ends && end && end.index - bodyStart <= PEM_MAX_BODY) {
      stop = end.index + end[0].length;
    } else {
      stop = bodyStart;
      const limit = bodyStart + PEM_MAX_BODY;
      let blank = 0;
      for (let probe = bodyStart; probe < limit; ) {
        PEM_BODY_LINE.lastIndex = probe;
        const line = PEM_BODY_LINE.exec(text);
        if (!line) break;
        probe += line[0].length;
        // One empty line sits between an encrypted key's headers and its body.
        if (line[0].trim()) {
          stop = probe;
          continue;
        }
        blank += 1;
        if (blank > 1) break;
      }
    }
    out += text.slice(from, begin.index) + REDACTED;
    from = stop;
    PEM_BEGIN.lastIndex = stop;
  }
  return out + text.slice(from);
}

/** The lines after a redaction that hold the rest of a wrapped key: each in turn, up to the first that reads like words. */
/**
 * @param {string} full
 * @param {string} lead
 * @param {string} lines
 */
function redactWrappedTail(full, lead, lines) {
  const parts = lines.split(WRAP_SPLIT);
  let out = lead;
  let taken = 0;
  for (; taken < parts.length; taken += 2) {
    if (!looksRandom(parts[taken], 6)) break;
    out += REDACTED + (parts[taken + 1] ?? "");
  }
  return taken ? out + parts.slice(taken).join("") : full;
}

/** A capitalised or lower-case word where a credential would be: "Basic authentication", "Bearer internationalization". */
/** @param {string} value */
function isPlainWord(value) {
  return /^[A-Za-z][a-z]*(?:[-_.][a-z]+)*$/.test(value);
}

const CSI = /\x1b\[[0-9;?]{0,16}[A-Za-z]/g;

/**
 * @param {string} plain
 * @param {string} shown
 * @returns {Array<[number, number]> | null}
 */
function redactedSpans(plain, shown) {
  /** @type {Array<[number, number]>} */
  const spans = [];
  let i = 0;
  let j = 0;
  while (j < shown.length) {
    if (i < plain.length && plain.charCodeAt(i) === shown.charCodeAt(j)) {
      i += 1;
      j += 1;
      continue;
    }
    if (!shown.startsWith(REDACTED, j)) return null;
    j += REDACTED.length;
    const next = shown.indexOf(REDACTED, j);
    const after = shown.slice(j, next < 0 ? shown.length : next);
    let end;
    if (next < 0) {
      end = plain.length - after.length;
    } else if (!after) {
      end = -1;
    } else if (after.length <= 64) {
      end = plain.indexOf(after, i + 1);
    } else {
      const probe = after.slice(0, 64);
      end = plain.indexOf(probe, i + 1);
      while (end > i && !plain.startsWith(after, end)) end = plain.indexOf(probe, end + 1);
    }
    if (end <= i || !plain.startsWith(after, end)) return null;
    spans.push([i, end]);
    i = end;
  }
  return i === plain.length ? spans : null;
}

/**
 * @param {string} text
 * @returns {string}
 */
function scrubShown(text) {
  if (!text.includes("\x1b[")) return text;
  const plain = text.replace(CSI, "");
  if (plain.length === text.length) return text;
  const shown = scrubCore(plain);
  if (shown === plain) return text;
  const spans = redactedSpans(plain, shown);
  if (!spans) return shown;
  const from = new Int32Array(plain.length);
  let kept = 0;
  let at = 0;
  CSI.lastIndex = 0;
  for (let csi = CSI.exec(text); csi; csi = CSI.exec(text)) {
    for (let i = at; i < csi.index; i += 1) from[kept++] = i;
    at = csi.index + csi[0].length;
  }
  for (let i = at; i < text.length; i += 1) from[kept++] = i;
  let out = "";
  let last = 0;
  for (const [start, end] of spans) {
    const a = from[start];
    const b = from[end - 1] + 1;
    out += text.slice(last, a) + REDACTED + (text.slice(a, b).match(CSI) ?? []).join("");
    last = b;
  }
  return out + text.slice(last);
}

/**
 * Redact API keys, provider tokens, Authorization headers, credentialed URLs, PEM private keys,
 * and secret-named .env/config assignments, replacing secrets with `[REDACTED]`, colour codes
 * inside them or not.
 */
/**
 * @param {string} text
 * @returns {string}
 */
function scrubSecrets(text) {
  if (!text) return text;
  // Single pass on ANSI streams: strip CSI once, run scrubCore once, and return original immediately if clean.
  if (text.includes("\x1b[")) return scrubShown(text);
  return scrubCore(text);
}

/**
 * @param {string} text
 * @returns {string}
 */
function scrubCore(text) {
  let out = redactPem(text);
  const hasColon = out.includes(":");
  if (hasColon) out = out.replace(AUTH_HEADER, (full, prefix, value) => (isPlaceholder(value) ? full : `${prefix}${REDACTED}`));
  if (out.includes("Bearer")) out = out.replace(BEARER_TOKEN, (full, prefix, value) => (isPlainWord(value) || isPlaceholder(value) ? full : `${prefix}${REDACTED}`));
  if (out.includes("Basic")) out = out.replace(BASIC_TOKEN, (full, prefix, value) => (isPlainWord(value) ? full : `${prefix}${REDACTED}`));
  const hasScheme = hasColon && out.includes("://");
  if (hasScheme) out = out.replace(CREDENTIAL_URL, (full, proto, user, pass) => (isPlaceholder(pass) ? full : `${proto}${user}:${REDACTED}@`));
  out = out.replace(PROVIDER_TOKEN, (token) => (WORDISH_TOKEN.test(token) ? token : REDACTED));
  if (hasScheme) out = out.replace(TOKEN_URL, (full, proto, user) => (looksRandom(user, 16) ? `${proto}${REDACTED}@` : full));
  if (out.includes("slack") || out.includes("discord")) out = out.replace(WEBHOOK_URL, `$1${REDACTED}`);
  if (out.includes("-u") || out.includes("--user")) {
    out = out.replace(USER_FLAG, (full, prefix, pass, offset, whole) => {
      const line = whole.slice(Math.max(0, offset - 400), offset);
      return isPlaceholder(pass) || !USER_FLAG_COMMAND.test(line.slice(line.lastIndexOf("\n") + 1)) ? full : `${prefix}${REDACTED}`;
    });
  }
  if (out.includes("sshpass")) out = out.replace(SSHPASS, (full, prefix, pass) => (isPlaceholder(pass) ? full : `${prefix}${REDACTED}`));
  if (hasColon && out.includes(":_")) out = out.replace(NPMRC_AUTH, (full, prefix, value) => (isPlaceholder(value) ? full : `${prefix}${REDACTED}`));
  if (hasColon || out.includes("=")) out = out.replace(ASSIGNMENT, redactAssignment);
  if (out.includes("--")) out = out.replace(CLI_FLAG, redactFlagValue);
  if (out.includes(REDACTED)) out = out.replace(WRAPPED_TAIL, redactWrappedTail);
  return out;
}

/** Every pattern's source, for the test that keeps this copy in step with src/shared/secret-scrub.ts. */
function scrubPatternSources() {
  /** @type {Record<string, RegExp>} */
  const patterns = {
    PEM_BEGIN,
    PEM_END,
    PEM_BODY_LINE,
    PROVIDER_TOKEN,
    WORDISH_TOKEN,
    WEBHOOK_URL,
    AUTH_HEADER,
    BEARER_TOKEN,
    BASIC_TOKEN,
    CREDENTIAL_URL,
    TOKEN_URL,
    USER_FLAG,
    USER_FLAG_COMMAND,
    SSHPASS,
    NPMRC_AUTH,
    ASSIGNMENT,
    CLI_FLAG,
    ANSI_END,
    WRAPPED_TAIL,
    WRAP_SPLIT,
    CSI,
  };
  /** @type {Record<string, string>} */
  const out = {};
  for (const [name, pattern] of Object.entries(patterns)) out[name] = `/${pattern.source}/${pattern.flags}`;
  out.BENIGN_VALUES = [...BENIGN_VALUES].join(" ");
  out.CODE_WORDS = [...CODE_WORDS].join(" ");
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
 *   held?: string,
 *   heldAfter?: string,
 *   holdTimer?: NodeJS.Timeout | null,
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

// Output comes in chunks cut anywhere, a key's first half in one and its second in the next. So a
// chunk is scrubbed and written line by line, and the unfinished last line waits in memory for its
// end: for the next chunk, for HOLD_MS of quiet (a prompt that stops mid-line must still reach the
// file, which is what a run falls back to after a crash), or until it is longer than any secret.
const HOLD_MAX = PEM_MAX_BODY;
const HOLD_MS = 250;
const HELD_AFTER = new RegExp(`\\[REDACTED\\]["']?${WRAP_PAD}(?:\\r?\\n|\\r)$`);

/** Where a private key block starts that has no END yet, or -1. @param {string} text */
function openPemAt(text) {
  const begin = text.lastIndexOf("-----BEGIN ");
  if (begin < 0) return -1;
  PEM_BEGIN.lastIndex = begin;
  const header = PEM_BEGIN.exec(text);
  if (!header || header.index !== begin) return -1;
  PEM_END.lastIndex = begin;
  return PEM_END.test(text) ? -1 : begin;
}

/**
 * The part of the stream that can be written now, scrubbed; the rest is kept on the sink.
 * @param {ScrollbackSink} sink
 * @param {string} data
 * @param {boolean} [all] Hold nothing back.
 */
function scrubStream(sink, data, all = false) {
  const text = (sink.held ?? "") + data;
  let cut = text.length;
  if (!all) {
    cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    const pem = openPemAt(text.slice(0, cut));
    if (pem >= 0) cut = pem;
    if (text.length - cut > HOLD_MAX) {
      // Longer than any secret: let it go, at white space when there is some near the end, so a token stays whole.
      const near = text.slice(-512).search(/\s\S*$/);
      cut = near >= 0 ? text.length - Math.min(512, text.length) + near + 1 : text.length;
    }
  }
  sink.held = text.slice(cut);
  if (!cut) return "";
  // A redaction that ended the last line written: the next line may be the rest of a wrapped key.
  const after = sink.heldAfter ?? "";
  const out = scrubSecrets(after + text.slice(0, cut)).slice(after.length);
  sink.heldAfter = HELD_AFTER.exec((after + out).slice(-256))?.[0] ?? "";
  return out;
}

/**
 * @param {ScrollbackSink} sink
 * @param {string} out
 * @param {(kind: string, text: string) => void} say
 */
function writeScrollback(sink, out, say) {
  if (sink.scrollFd == null || !out) return;
  try {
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
 * Write what scrubbing still holds back: before the file closes, and when the terminal goes quiet.
 * @param {ScrollbackSink} sink
 * @param {(kind: string, text: string) => void} say
 */
function flushScrollback(sink, say) {
  if (sink.holdTimer) clearTimeout(sink.holdTimer);
  sink.holdTimer = null;
  if (!sink.held) return;
  writeScrollback(sink, scrubStream(sink, "", true), say);
}

/**
 * @param {ScrollbackSink} sink
 * @param {string} data
 * @param {(kind: string, text: string) => void} say
 */
function appendScrollback(sink, data, say) {
  if (sink.scrollFd == null) return;
  if (!sink.scrubSecrets) {
    // Scrubbing was switched off with a line still held: it goes out as it was to be written.
    flushScrollback(sink, say);
    writeScrollback(sink, data, say);
    return;
  }
  writeScrollback(sink, scrubStream(sink, data), say);
  if (sink.holdTimer) clearTimeout(sink.holdTimer);
  sink.holdTimer = null;
  if (sink.held) {
    sink.holdTimer = setTimeout(() => flushScrollback(sink, say), HOLD_MS);
    sink.holdTimer.unref?.();
  }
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
    // A cut in the middle of a character would start the file with a broken one (a replacement
    // mark in every reader): it starts at the next whole character instead.
    let from = 0;
    while (from < 3 && from < keep && (buffer[from] & 0xc0) === 0x80) from += 1;
    const kept = buffer.subarray(from);
    io.writeFileSync(temp, kept, { mode: 0o600 });
    io.renameSync(temp, file);
    // The open descriptor still writes to the file that was replaced: the new one takes over.
    sink.scrollFd = fs.openSync(file, "a", 0o600);
    sink.scrollBytes = kept.length;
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

module.exports = { MAX_SCROLLBACK_BYTES, SCROLLBACK_SLACK_BYTES, scrubSecrets, scrubPatternSources, limitedLog, openScrollback, appendScrollback, flushScrollback, trimScrollback, writeWhole };
