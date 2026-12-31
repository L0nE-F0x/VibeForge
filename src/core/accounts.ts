import fs from "node:fs";
import path from "node:path";
import {
  ACCOUNT_PROVIDER_ORDER,
  isAccountProviderId,
  type AccountIdentity,
  type AccountProviderId,
  type AccountProviderSpec,
  type AccountsFile,
  type SavedAccount,
  type SavedProviderAccounts,
} from "../shared/accounts.js";
import { writeFileAtomic } from "./fsx.js";
import { slugify } from "./slug.js";

export const ACCOUNTS_VERSION = 1;
export const PRIMARY_ACCOUNT_ID = "main";
export const PRIMARY_ACCOUNT_LABEL = "Main";
export const SHIM_MARKER = "# Managed by VibeForge for multi-account switching";

const RESERVED_IDS = new Set(["next", "add", "primary", "all", ...ACCOUNT_PROVIDER_ORDER]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readJsonSafe(file: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

function writePrivateJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function jwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (!token) return null;
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    return record(JSON.parse(Buffer.from(part, "base64url").toString("utf8")));
  } catch {
    return null;
  }
}

function jwtExpired(token: string | undefined, now: number): boolean {
  const exp = jwtPayload(token)?.exp;
  return typeof exp === "number" && Number.isFinite(exp) && exp * 1000 <= now;
}

function formatPlanLabel(tier: string | undefined, subscription: string | undefined): string | undefined {
  const maxMatch = /max_(\d+x)/i.exec(tier ?? "");
  if (maxMatch) return `Max ${maxMatch[1]}`;
  if (subscription) return subscription[0].toUpperCase() + subscription.slice(1);
  return undefined;
}

// ------------------------------------------------------------------ normalization

export function emptyAccountsFile(): AccountsFile {
  return { version: ACCOUNTS_VERSION, providers: {} };
}

export function normalizeAccountsFile(raw: unknown): AccountsFile {
  const root = record(raw);
  const rawProviders = record(root?.providers);
  const providers: Partial<Record<AccountProviderId, SavedProviderAccounts>> = {};
  if (rawProviders) {
    for (const [key, value] of Object.entries(rawProviders)) {
      if (!isAccountProviderId(key)) continue;
      const entry = record(value);
      const list = Array.isArray(entry?.accounts) ? entry.accounts : [];
      const seen = new Set<string>();
      const accounts: SavedAccount[] = [];
      for (const item of list) {
        const obj = record(item);
        const id = nonEmptyString(obj?.id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const label = nonEmptyString(obj?.label) ?? id;
        const primary = obj?.primary === true;
        const home = !primary ? nonEmptyString(obj?.home) : undefined;
        accounts.push({ id, label, primary, ...(home ? { home } : {}) });
      }
      if (!accounts.length) continue;
      if (!accounts.some((acc) => acc.primary)) {
        const primaryId = seen.has(PRIMARY_ACCOUNT_ID) ? `${PRIMARY_ACCOUNT_ID}-primary` : PRIMARY_ACCOUNT_ID;
        accounts.unshift({ id: primaryId, label: PRIMARY_ACCOUNT_LABEL, primary: true });
      }
      const rawActive = nonEmptyString(entry?.active);
      const active = rawActive && accounts.some((acc) => acc.id === rawActive) ? rawActive : (accounts.find((acc) => acc.primary)?.id ?? accounts[0].id);
      providers[key] = { active, accounts };
    }
  }
  return { version: ACCOUNTS_VERSION, providers };
}

export function defaultPrimaryAccount(): SavedAccount {
  return { id: PRIMARY_ACCOUNT_ID, label: PRIMARY_ACCOUNT_LABEL, primary: true };
}

export function getProviderAccounts(file: AccountsFile, providerId: AccountProviderId): SavedProviderAccounts {
  const saved = file.providers[providerId];
  if (saved && saved.accounts.length > 0) return saved;
  return { active: PRIMARY_ACCOUNT_ID, accounts: [defaultPrimaryAccount()] };
}

// ------------------------------------------------------------------ paths & IDs

export function primaryHomeFor(spec: AccountProviderSpec, userHome: string): string {
  return spec.defaultDirRelative ? path.join(userHome, spec.defaultDirRelative) : userHome;
}

export function managedAccountsRoot(dataRoot: string, providerId: AccountProviderId): string {
  return path.join(dataRoot, "accounts", providerId);
}

export function resolveAccountHome(
  spec: AccountProviderSpec,
  account: SavedAccount,
  userHome: string,
  dataRoot: string,
): string {
  if (account.primary) return primaryHomeFor(spec, userHome);
  if (account.home) return path.resolve(account.home);
  return path.join(managedAccountsRoot(dataRoot, spec.id), account.id);
}

export function isManagedAccountDir(home: string, dataRoot: string, providerId: AccountProviderId): boolean {
  const root = path.resolve(managedAccountsRoot(dataRoot, providerId));
  const target = path.resolve(home);
  return target.startsWith(`${root}${path.sep}`);
}

export function uniqueAccountId(
  accounts: readonly SavedAccount[],
  label: string,
  dataRoot: string,
  providerId: AccountProviderId,
): string {
  const base = slugify(label).replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "account";
  const taken = new Set(accounts.map((acc) => acc.id));
  const root = managedAccountsRoot(dataRoot, providerId);
  let candidate = base;
  let index = 2;
  while (taken.has(candidate) || RESERVED_IDS.has(candidate) || fs.existsSync(path.join(root, candidate))) {
    candidate = `${base}-${index}`;
    index += 1;
  }
  return candidate;
}

// ------------------------------------------------------------------ home provisioning

function isDanglingSymlink(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isSymbolicLink()) return false;
    return !fs.existsSync(filePath);
  } catch {
    return false;
  }
}

function claudeAccountFile(home: string, userHome: string): string {
  return path.resolve(home) === path.resolve(userHome, ".claude") ? path.join(userHome, ".claude.json") : path.join(home, ".claude.json");
}

/**
 * Provision an added account home (`0o700`) and symlink shared history, skills, and config entries
 * back to the primary home so switching accounts preserves conversations and settings seamlessly.
 * Existing files or symlinks inside `targetHome` are never overwritten.
 */
export function prepareAccountHome(spec: AccountProviderSpec, targetHome: string, userHome: string): void {
  if (spec.mode !== "env-dir") return;
  const primaryBase = primaryHomeFor(spec, userHome);
  if (path.resolve(targetHome) === path.resolve(primaryBase)) return;

  fs.mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(targetHome, 0o700);
  } catch {
    /* ignore on filesystems that disallow chmod */
  }

  const primaryRoot = spec.configSubdir ? path.join(primaryBase, spec.configSubdir) : primaryBase;
  const targetRoot = spec.configSubdir ? path.join(targetHome, spec.configSubdir) : targetHome;
  if (spec.configSubdir) {
    fs.mkdirSync(targetRoot, { recursive: true, mode: 0o700 });
  }

  const linkEntry = (name: string, isDir: boolean) => {
    const source = path.join(primaryRoot, name);
    const dest = path.join(targetRoot, name);
    if (fs.existsSync(dest) || isDanglingSymlink(dest)) return;
    if (isDir) {
      if (isDanglingSymlink(source)) return;
      try {
        fs.mkdirSync(source, { recursive: true });
      } catch {
        return;
      }
    }
    try {
      fs.symlinkSync(source, dest);
    } catch {
      /* ignore if destination appeared concurrently or filesystem blocks symlinks */
    }
  };

  for (const dir of spec.sharedDirs) linkEntry(dir, true);
  for (const file of spec.sharedFiles) linkEntry(file, false);

  if (spec.id === "claude" && spec.carriedKeys?.length) {
    const sourceFile = claudeAccountFile(primaryBase, userHome);
    const destFile = claudeAccountFile(targetHome, userHome);
    const sourceJson = readJsonSafe(sourceFile) ?? {};
    const destJson = readJsonSafe(destFile) ?? {};
    let changed = false;
    for (const key of spec.carriedKeys) {
      if (Object.hasOwn(sourceJson, key) && !Object.hasOwn(destJson, key)) {
        destJson[key] = sourceJson[key];
        changed = true;
      }
    }
    if (changed || !fs.existsSync(destFile)) {
      writePrivateJson(destFile, destJson);
    }
  }
}

// ------------------------------------------------------------------ display-safe identity reader (never returns tokens)

export function readAccountIdentity(
  spec: AccountProviderSpec,
  targetHome: string,
  userHome: string,
  now = Date.now(),
): AccountIdentity {
  if (spec.mode === "single-login") {
    // Never inspect Antigravity OAuth tokens directly.
    return { signedIn: false };
  }

  if (spec.id === "claude") {
    const creds = readJsonSafe(path.join(targetHome, ".credentials.json"));
    const oauth = record(creds?.claudeAiOauth);
    const hasToken = Boolean(nonEmptyString(oauth?.accessToken ?? oauth?.access_token));
    const expiresRaw = oauth?.expiresAt ?? oauth?.expires_at;
    const expiresAt = typeof expiresRaw === "number" && Number.isFinite(expiresRaw) ? expiresRaw : null;
    const expired = hasToken && expiresAt !== null && expiresAt <= now;
    const account = record(readJsonSafe(claudeAccountFile(targetHome, userHome))?.oauthAccount);
    const email = nonEmptyString(account?.emailAddress);
    const org = nonEmptyString(account?.organizationName);
    const plan = formatPlanLabel(nonEmptyString(oauth?.rateLimitTier), nonEmptyString(oauth?.subscriptionType));
    return {
      signedIn: hasToken,
      ...(expired ? { expired: true } : {}),
      ...(email ? { email } : {}),
      ...(org ? { org } : {}),
      ...(plan ? { plan } : {}),
    };
  }

  if (spec.id === "codex") {
    const auth = readJsonSafe(path.join(targetHome, "auth.json"));
    const tokens = record(auth?.tokens);
    const access = nonEmptyString(tokens?.access_token ?? auth?.access_token);
    const apiKey = nonEmptyString(auth?.OPENAI_API_KEY);
    const signedIn = Boolean(access || apiKey);
    if (!signedIn) return { signedIn: false };
    const claims = jwtPayload(nonEmptyString(tokens?.id_token));
    const openaiClaims = record(claims?.["https://api.openai.com/auth"]);
    const email = nonEmptyString(claims?.email);
    const rawPlan = nonEmptyString(openaiClaims?.chatgpt_plan_type);
    const plan = rawPlan ? rawPlan[0].toUpperCase() + rawPlan.slice(1) : auth?.auth_mode === "apikey" ? "API key" : undefined;
    const expired = access ? jwtExpired(access, now) : false;
    return {
      signedIn: true,
      ...(expired ? { expired: true } : {}),
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
    };
  }

  if (spec.id === "gemini") {
    const geminiDir = path.join(targetHome, ".gemini");
    const accounts = readJsonSafe(path.join(geminiDir, "google_accounts.json"));
    const oauth = readJsonSafe(path.join(geminiDir, "oauth_creds.json"));
    const hasCreds = Boolean(nonEmptyString(oauth?.access_token) || nonEmptyString(oauth?.refresh_token));
    const email = nonEmptyString(accounts?.active);
    const expiry = typeof oauth?.expiry_date === "number" && Number.isFinite(oauth.expiry_date) ? oauth.expiry_date : null;
    const expired = hasCreds && !nonEmptyString(oauth?.refresh_token) && expiry !== null && expiry <= now;
    return {
      signedIn: hasCreds || Boolean(email),
      ...(expired ? { expired: true } : {}),
      ...(email ? { email } : {}),
    };
  }

  if (spec.id === "grok") {
    const auth = readJsonSafe(path.join(targetHome, "auth.json"));
    const login = Object.entries(auth ?? {})
      .filter(([key, value]) => !key.startsWith("cursor::") && record(value) !== null)
      .map(([, value]) => record(value)!)
      .find((entry) => nonEmptyString(entry.key ?? entry.access_token));
    if (!login) return { signedIn: false };
    const email = nonEmptyString(login.email);
    const expiresAt = typeof login.expires_at === "string" ? Date.parse(login.expires_at) : Number.NaN;
    const expired = Number.isFinite(expiresAt) && expiresAt <= now;
    const cache = readJsonSafe(path.join(targetHome, "settings_cache.json"));
    let plan: string | undefined;
    if (typeof cache?.payload === "string") {
      try {
        const settings = record(record(JSON.parse(cache.payload))?.settings);
        plan = nonEmptyString(settings?.subscription_tier_display);
      } catch {
        /* ignore malformed cache */
      }
    }
    return {
      signedIn: true,
      ...(expired ? { expired: true } : {}),
      ...(email ? { email } : {}),
      ...(plan ? { plan } : {}),
    };
  }

  if (spec.id === "kimi") {
    const creds = readJsonSafe(path.join(targetHome, "credentials", "kimi-code.json"));
    const access = nonEmptyString(creds?.access_token ?? creds?.accessToken);
    if (!access) return { signedIn: false };
    const expiresRaw = creds?.expires_at;
    const expired = jwtExpired(access, now) || (typeof expiresRaw === "number" && expiresRaw * 1000 <= now);
    return { signedIn: true, ...(expired ? { expired: true } : {}) };
  }

  if (spec.id === "copilot") {
    const hosts = readJsonSafe(path.join(targetHome, "hosts.json"));
    const first = hosts ? record(Object.values(hosts)[0]) : null;
    const user = nonEmptyString(first?.user);
    const signedIn = Boolean(user || nonEmptyString(first?.oauth_token));
    return { signedIn, ...(user ? { email: user } : {}) };
  }

  return { signedIn: false };
}

// ------------------------------------------------------------------ environment overrides & pinning

/**
 * Compute per-spawn environment overrides for a specific account.
 * Returns `{}` for single-account providers unless `force` is true (used when launching an explicit login).
 */
export function envForAccount(
  spec: AccountProviderSpec,
  account: SavedAccount,
  userHome: string,
  dataRoot: string,
): Record<string, string | null> {
  if (spec.mode !== "env-dir" || !spec.envVar) return {};
  const env: Record<string, string | null> = {};
  if (account.primary) {
    env[spec.envVar] = null;
    for (const extra of spec.extraEnvVars ?? []) env[extra] = null;
    if (spec.omarchyPinVar) env[spec.omarchyPinVar] = "";
  } else {
    const resolved = resolveAccountHome(spec, account, userHome, dataRoot);
    env[spec.envVar] = resolved;
    for (const extra of spec.extraEnvVars ?? []) env[extra] = resolved;
    if (spec.omarchyPinVar) env[spec.omarchyPinVar] = resolved;
  }
  if (spec.vibeforgePinVar) env[spec.vibeforgePinVar] = "1";
  return env;
}

/**
 * Compute per-spawn env overrides for the active account of a provider.
 * Single-account providers always return `{}` so behavior is 100% unchanged for existing users.
 */
export function accountEnvFor(
  spec: AccountProviderSpec,
  accounts: readonly SavedAccount[],
  activeId: string,
  userHome: string,
  dataRoot: string,
): Record<string, string | null> {
  if (spec.mode !== "env-dir" || !spec.envVar || accounts.length < 2) return {};
  const active = accounts.find((acc) => acc.id === activeId) ?? accounts.find((acc) => acc.primary) ?? accounts[0];
  return active ? envForAccount(spec, active, userHome, dataRoot) : {};
}

/** Apply nullable env overrides onto a base environment object (deleting keys whose override is `null`). */
export function applyEnvOverrides(
  base: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string | null>> | undefined,
): NodeJS.ProcessEnv {
  if (!overrides || !Object.keys(overrides).length) return base;
  const next: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

// ------------------------------------------------------------------ open-shell PATH shims

function activePointerFile(dataRoot: string, providerId: AccountProviderId): string {
  return path.join(dataRoot, "accounts", "active", providerId);
}

function shimFile(dataRoot: string, bin: string): string {
  return path.join(dataRoot, "bin", bin);
}

function shQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function buildShimScript(spec: AccountProviderSpec, pointerPath: string, binDir: string): string {
  const envVar = spec.envVar!;
  const extraSetLines = (spec.extraEnvVars ?? []).map((key) => `    export ${key}="$vf_home"`).join("\n");
  const extraUnsetLines = (spec.extraEnvVars ?? []).map((key) => `    unset ${key}`).join("\n");
  const omarchySet = spec.omarchyPinVar ? `    export ${spec.omarchyPinVar}="$vf_home"\n` : "";
  const omarchyEmpty = spec.omarchyPinVar ? `    export ${spec.omarchyPinVar}=""\n` : "";
  const pinVar = spec.vibeforgePinVar ?? "";
  const pinGuard = pinVar ? `if [ -z "\${${pinVar}:-}" ] && [ -f ${shQuote(pointerPath)} ]; then` : `if [ -f ${shQuote(pointerPath)} ]; then`;
  return `#!/bin/sh
${SHIM_MARKER}
set -eu
vf_bin_dir=${shQuote(binDir)}
vf_cli=${shQuote(spec.bin)}
${pinGuard}
  vf_home=""
  IFS= read -r vf_home < ${shQuote(pointerPath)} || true
  if [ -n "$vf_home" ]; then
    export ${envVar}="$vf_home"
${extraSetLines ? `${extraSetLines}\n` : ""}${omarchySet}  else
    unset ${envVar}
${extraUnsetLines ? `${extraUnsetLines}\n` : ""}${omarchyEmpty}  fi
fi
vf_path=""
vf_old_ifs="$IFS"
IFS=:
for vf_entry in $PATH; do
  if [ "$vf_entry" != "$vf_bin_dir" ] && [ -n "$vf_entry" ]; then
    vf_path="\${vf_path:+$vf_path:}$vf_entry"
  fi
done
IFS="$vf_old_ifs"
vf_target=""
IFS=:
for vf_entry in $vf_path; do
  if [ -f "$vf_entry/$vf_cli" ] && [ -x "$vf_entry/$vf_cli" ]; then
    vf_target="$vf_entry/$vf_cli"
    break
  fi
done
IFS="$vf_old_ifs"
if [ -z "$vf_target" ]; then
  printf '%s: command not found\\n' "$vf_cli" >&2
  exit 127
fi
exec "$vf_target" "$@"
`;
}

function isManagedShim(file: string): boolean {
  try {
    return fs.readFileSync(file, "utf8").includes(SHIM_MARKER);
  } catch {
    return false;
  }
}

/**
 * Keep `<dataRoot>/accounts/active/<provider>` and `<dataRoot>/bin/<bin>` in sync with the active
 * account so commands typed into already-open Code shells pick up one-click switches immediately.
 * When a provider has fewer than 2 accounts, removes VibeForge's pointer and managed shim.
 */
export function syncActiveShellState(
  spec: AccountProviderSpec,
  accounts: readonly SavedAccount[],
  activeId: string,
  userHome: string,
  dataRoot: string,
): void {
  if (spec.mode !== "env-dir" || !spec.envVar) return;
  const pointer = activePointerFile(dataRoot, spec.id);
  const shim = shimFile(dataRoot, spec.bin);
  if (accounts.length < 2) {
    fs.rmSync(pointer, { force: true });
    if (isManagedShim(shim)) fs.rmSync(shim, { force: true });
    return;
  }
  const active = accounts.find((acc) => acc.id === activeId) ?? accounts.find((acc) => acc.primary) ?? accounts[0];
  const resolved = active && !active.primary ? resolveAccountHome(spec, active, userHome, dataRoot) : "";
  fs.mkdirSync(path.dirname(pointer), { recursive: true, mode: 0o700 });
  writeFileAtomic(pointer, resolved ? `${resolved}\n` : "", { mode: 0o600 });
  const binDir = path.join(dataRoot, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const script = buildShimScript(spec, pointer, binDir);
  const existing = fs.existsSync(shim) ? fs.readFileSync(shim, "utf8") : null;
  if (existing !== script) {
    writeFileAtomic(shim, script, { mode: 0o755 });
  }
}
