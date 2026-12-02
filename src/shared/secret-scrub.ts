// High-precision, Node-free secret redaction shared by core log persistence,
// Help → Copy diagnostics, and Privacy / Streamer Mode.

export const REDACTED = "[REDACTED]";

// Full PEM private key blocks (RSA, EC, OPENSSH, DSA, PGP, PKCS8, encrypted, etc.)
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
// Truncated PEM header line when only the opening block reached a log tail
const PEM_HEADER = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;

// Leading boundary that also recognizes ANSI CSI escape sequences (e.g. `\x1b[31msk-...`)
const BOUNDARY_START = "(?<=^|[^A-Za-z0-9_]|\\x1b\\[[0-9;?]*[A-Za-z])";

// High-precision provider tokens & API keys
const TOKEN_PATTERNS: readonly RegExp[] = [
  // OpenAI, Anthropic, Stripe secret keys (sk-ant-*, sk-proj-*, sk-svcacct-*, sk-live-*, sk-test-*, sk-*)
  new RegExp(`${BOUNDARY_START}sk-(?:ant-api\\d*-|ant-|proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{16,}\\b`, "g"),
  // Stripe restricted / publishable / webhook secrets
  new RegExp(`${BOUNDARY_START}(?:rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}whsec_[A-Za-z0-9]{20,}\\b`, "g"),
  // GitHub classic & fine-grained PATs
  new RegExp(`${BOUNDARY_START}(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}github_pat_[A-Za-z0-9_]{20,}\\b`, "g"),
  // AWS access key IDs
  new RegExp(`${BOUNDARY_START}(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\\b`, "g"),
  // Slack bot/user/app tokens
  new RegExp(`${BOUNDARY_START}xox[baprs]-[0-9A-Za-z-]{10,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}xapp-\\d-[A-Z0-9]+-\\d+-[a-z0-9]{16,}\\b`, "gi"),
  // Google API keys
  new RegExp(`${BOUNDARY_START}AIza[0-9A-Za-z_-]{30,}\\b`, "g"),
  // Hugging Face, xAI, npm, PyPI, GitLab PATs
  new RegExp(`${BOUNDARY_START}hf_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}xai-[A-Za-z0-9_-]{16,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}npm_[A-Za-z0-9]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}pypi-[A-Za-z0-9_-]{20,}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}glpat-[A-Za-z0-9_-]{16,}\\b`, "g"),
  // VibeForge companion pairing code & paired device keys (never matches KEYRING_TOKEN_SENTINEL "vf_keyring")
  new RegExp(`${BOUNDARY_START}vf_[0-9a-f]{32}\\b`, "g"),
  new RegExp(`${BOUNDARY_START}vfd_[0-9a-f]{48}\\b`, "g"),
  // JWTs (header.payload.signature)
  new RegExp(`${BOUNDARY_START}eyJ[A-Za-z0-9_-]{10,}\\.eyJ[A-Za-z0-9_-]{10,}\\.[A-Za-z0-9_-]{10,}\\b`, "g"),
];

// HTTP Authorization / Proxy-Authorization headers (preserve header + scheme, redact value)
const AUTH_HEADER = new RegExp(
  `${BOUNDARY_START}((?:Proxy-)?Authorization\\s*:\\s*(?:Bearer|Basic|Token)\\s+)(?!\\[REDACTED\\])([^\\s'"\`\\\\,;\\r\\n\\x1b]{6,})`,
  "gi",
);
// Standalone Bearer or base64 Basic credentials
const BEARER_TOKEN = new RegExp(
  `${BOUNDARY_START}(Bearer\\s+)(?!\\[REDACTED\\])([A-Za-z0-9._~+/=-]{16,})(?=\\b|$|\\s|["'\`,;)\\]}]|\\x1b)`,
  "g",
);
const BASIC_TOKEN = new RegExp(
  `${BOUNDARY_START}(Basic\\s+)(?!\\[REDACTED\\])([A-Za-z0-9+/]{16,}={0,2})(?=\\b|$|\\s|["'\`,;)\\]}]|\\x1b)`,
  "g",
);

// URLs carrying embedded credentials (e.g. https://user:secret@host, postgres://admin:pw@db)
const CREDENTIAL_URL = new RegExp(
  `${BOUNDARY_START}([a-z][a-z0-9+.-]*:\\/\\/)([^/\\s:@'"\`]+):(?!\\[REDACTED\\]@)([^/\\s@'"\`\\r\\n\\x1b]+)@`,
  "gi",
);

// Secret-named .env / config / JSON KEY=VALUE assignments (strictly scoped to secret-named keys so
// benign assignments like PORT=3000 or NODE_ENV=production stay intact).
const SECRET_ENV_KEY =
  "(?:[A-Z][A-Z0-9_]*_(?:API_KEY|APIKEY|SECRET_KEY|ACCESS_KEY|SECRET_ACCESS_KEY|PRIVATE_KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|AUTH_TOKEN|AUTH)|API_KEY|APIKEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|PRIVATE_KEY|SECRET_KEY|AWS_SECRET_ACCESS_KEY|DATABASE_PASSWORD|DB_PASSWORD|PASSWORD|PASSWD|PASSPHRASE|SECRET)";

const SECRET_PROP_KEY =
  "(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|private[_-]?key|secret[_-]?key|signing[_-]?secret|webhook[_-]?secret|encryption[_-]?key|session[_-]?secret|bearer[_-]?token|aws_secret_access_key|password|passwd|passphrase)";

// Matches `KEY=value`, `+KEY=value` (diff.patch), `export KEY="value"`, `"api_key": "value"`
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

const BENIGN_VALUES = new Set([
  "",
  REDACTED,
  "redacted",
  "true",
  "false",
  "null",
  "undefined",
  "none",
  "empty",
  "changeme",
  "example",
  "placeholder",
  "your_key_here",
  "your-api-key",
  "xxx",
  "****",
]);

function isBenignAssignmentValue(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (trimmed === REDACTED) return true;
  if (/^\$[\w{}]+$/.test(trimmed)) return true; // shell variable expansion like $API_KEY or ${TOKEN}
  if (/^<[^<>\s]+>$/.test(trimmed)) return true; // placeholder like <your-token>
  if (/^\{[^{}\s]+\}$/.test(trimmed)) return true; // template placeholder like {token}
  if (/^\*+$/.test(trimmed)) return true; // already masked with asterisks
  if (BENIGN_VALUES.has(trimmed.toLowerCase())) return true;
  return false;
}

function redactAssignment(full: string, prefix: string, doubleQuoted: string | undefined, singleQuoted: string | undefined, bare: string | undefined): string {
  if (doubleQuoted !== undefined) {
    return isBenignAssignmentValue(doubleQuoted) ? full : `${prefix}"${REDACTED}"`;
  }
  if (singleQuoted !== undefined) {
    return isBenignAssignmentValue(singleQuoted) ? full : `${prefix}'${REDACTED}'`;
  }
  if (bare !== undefined) {
    return isBenignAssignmentValue(bare) ? full : `${prefix}${REDACTED}`;
  }
  return full;
}

/**
 * Redact API keys, provider tokens, Authorization headers, credentialed URLs, PEM private keys,
 * and secret-named .env/config assignments, replacing secrets with `[REDACTED]`.
 */
export function scrubSecrets(text: string): string {
  if (!text) return text;
  let out = text.replace(PEM_BLOCK, REDACTED);
  out = out.replace(PEM_HEADER, REDACTED);
  out = out.replace(AUTH_HEADER, (_full, prefix: string, value: string) =>
    value === REDACTED ? _full : `${prefix}${REDACTED}`,
  );
  out = out.replace(BEARER_TOKEN, (_full, prefix: string, value: string) =>
    value === REDACTED ? _full : `${prefix}${REDACTED}`,
  );
  out = out.replace(BASIC_TOKEN, (_full, prefix: string, value: string) =>
    value === REDACTED ? _full : `${prefix}${REDACTED}`,
  );
  out = out.replace(CREDENTIAL_URL, (_full, proto: string, user: string, pass: string) =>
    pass === REDACTED ? _full : `${proto}${user}:${REDACTED}@`,
  );
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, REDACTED);
  }
  out = out.replace(ENV_ASSIGNMENT, redactAssignment);
  out = out.replace(PROP_ASSIGNMENT, redactAssignment);
  return out;
}

/** True when `scrubSecrets(text)` would redact at least one secret from `text`. */
export function containsSecret(text: string): boolean {
  if (!text) return false;
  return scrubSecrets(text) !== text;
}
