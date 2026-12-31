// Multi-account provider contracts and declarative registry.
// Pure and Node/Electron-free so the core, main process, PTY host contract, and renderer share one source of truth.

export type AccountProviderId = "claude" | "codex" | "gemini" | "agy" | "grok" | "kimi" | "copilot";

export type AccountProviderMode = "env-dir" | "single-login";

export interface AccountProviderSpec {
  id: AccountProviderId;
  /** Short provider name shown in headings and switchers (e.g. "Claude", "OpenAI", "Google"). */
  label: string;
  /** Default engine id in `engines.json`. */
  engineId: string;
  /** Primary CLI binary name matched on PATH and used for shell shims. */
  bin: string;
  /** How VibeForge switches accounts for this CLI. */
  mode: AccountProviderMode;
  /** Primary environment variable that relocates the CLI's auth/config home. Null for single-login CLIs. */
  envVar: string | null;
  /** Additional env vars kept in sync with `envVar` when switching (e.g. KIMI_SHARE_DIR). */
  extraEnvVars?: readonly string[];
  /** Optional Omarchy dispatcher pin variable so secondary/primary pins survive child shells. */
  omarchyPinVar?: string;
  /** Pin var set by VibeForge so its shell shim respects explicit per-spawn account pinning. */
  vibeforgePinVar?: string;
  /** Default directory relative to `userHome` when no env override is active (e.g. ".claude", ".codex", ""). */
  defaultDirRelative: string;
  /** Subdirectory inside the home dir holding config/state (e.g. ".gemini" for Gemini CLI). */
  configSubdir?: string;
  /** Shared subdirectories symlinked from added accounts to the primary home so history/skills stay unified. */
  sharedDirs: readonly string[];
  /** Shared files symlinked from added accounts to the primary home. */
  sharedFiles: readonly string[];
  /** Interactive command arguments to sign in via the official CLI. */
  loginArgs: readonly string[];
  /** Optional command arguments to sign out before re-authenticating (single-login CLIs). */
  logoutArgs?: readonly string[];
  /** Non-secret keys copied from the primary's account file (Claude's ~/.claude.json). */
  carriedKeys?: readonly string[];
  /** When true, show the provider in Settings → Accounts whenever installed or configured even before extra accounts exist. */
  featured?: boolean;
  /** Optional i18n key explaining an honest single-login limitation. */
  limitationKey?: string;
}

export const ACCOUNT_PROVIDER_ORDER: readonly AccountProviderId[] = [
  "claude",
  "codex",
  "agy",
  "gemini",
  "grok",
  "kimi",
  "copilot",
];

export const ACCOUNT_PROVIDERS: Readonly<Record<AccountProviderId, AccountProviderSpec>> = {
  claude: {
    id: "claude",
    label: "Claude",
    engineId: "claude",
    bin: "claude",
    mode: "env-dir",
    envVar: "CLAUDE_CONFIG_DIR",
    omarchyPinVar: "OMARCHY_AGENT_CLAUDE_HOME",
    vibeforgePinVar: "VIBEFORGE_ACCOUNT_PIN_CLAUDE",
    defaultDirRelative: ".claude",
    sharedDirs: [
      "projects",
      "skills",
      "agents",
      "commands",
      "plugins",
      "hooks",
      "themes",
      "output-styles",
      "file-history",
      "todos",
      "plans",
    ],
    sharedFiles: ["settings.json", "CLAUDE.md", "history.jsonl", "keybindings.json"],
    carriedKeys: [
      "mcpServers",
      "projects",
      "theme",
      "hasCompletedOnboarding",
      "lastOnboardingVersion",
      "editorMode",
    ],
    loginArgs: ["auth", "login"],
    featured: true,
  },
  codex: {
    id: "codex",
    label: "OpenAI",
    engineId: "codex",
    bin: "codex",
    mode: "env-dir",
    envVar: "CODEX_HOME",
    omarchyPinVar: "OMARCHY_AGENT_CODEX_HOME",
    vibeforgePinVar: "VIBEFORGE_ACCOUNT_PIN_CODEX",
    defaultDirRelative: ".codex",
    sharedDirs: ["sessions", "archived_sessions", "prompts", "skills", "rules", "plugins"],
    sharedFiles: ["config.toml", "AGENTS.md", "history.jsonl", "hooks.json"],
    loginArgs: ["login"],
    featured: true,
  },
  agy: {
    id: "agy",
    label: "Google · Antigravity",
    engineId: "agy",
    bin: "agy",
    mode: "single-login",
    envVar: null,
    defaultDirRelative: ".gemini/antigravity-cli",
    sharedDirs: [],
    sharedFiles: [],
    logoutArgs: ["logout"],
    loginArgs: ["login"],
    featured: true,
    limitationKey: "accounts.limitation.agy",
  },
  gemini: {
    id: "gemini",
    label: "Google · Gemini CLI",
    engineId: "gemini",
    bin: "gemini",
    mode: "env-dir",
    envVar: "GEMINI_CLI_HOME",
    vibeforgePinVar: "VIBEFORGE_ACCOUNT_PIN_GEMINI",
    defaultDirRelative: "",
    configSubdir: ".gemini",
    sharedDirs: ["tmp", "skills", "commands", "policies"],
    sharedFiles: ["settings.json", "GEMINI.md"],
    loginArgs: [],
  },
  grok: {
    id: "grok",
    label: "Grok",
    engineId: "grok",
    bin: "grok",
    mode: "env-dir",
    envVar: "GROK_HOME",
    omarchyPinVar: "OMARCHY_AGENT_GROK_HOME",
    vibeforgePinVar: "VIBEFORGE_ACCOUNT_PIN_GROK",
    defaultDirRelative: ".grok",
    sharedDirs: [
      "sessions",
      "skills",
      "agents",
      "plugins",
      "installed-plugins",
      "marketplace-cache",
      "hooks",
      "memory",
      "memory-v2",
      "rules",
      "commands",
      "workflows",
      "personas",
      "worktrees",
    ],
    sharedFiles: [
      "config.toml",
      "AGENTS.md",
      "settings.json",
      "lsp.json",
      "pager.toml",
      "sandbox.toml",
      "trusted_folders.toml",
      "statusline.sh",
      "worktrees.db",
    ],
    loginArgs: ["login"],
  },
  kimi: {
    id: "kimi",
    label: "Kimi",
    engineId: "kimi",
    bin: "kimi",
    mode: "env-dir",
    envVar: "KIMI_CODE_HOME",
    extraEnvVars: ["KIMI_SHARE_DIR"],
    vibeforgePinVar: "VIBEFORGE_ACCOUNT_PIN_KIMI",
    defaultDirRelative: ".kimi-code",
    sharedDirs: ["sessions", "skills", "prompts"],
    sharedFiles: ["config.toml"],
    loginArgs: ["login"],
  },
  copilot: {
    id: "copilot",
    label: "Copilot",
    engineId: "copilot",
    bin: "copilot",
    mode: "env-dir",
    envVar: "COPILOT_HOME",
    vibeforgePinVar: "VIBEFORGE_ACCOUNT_PIN_COPILOT",
    defaultDirRelative: ".copilot",
    sharedDirs: ["session-state"],
    sharedFiles: ["config.json"],
    loginArgs: ["login"],
  },
};

/** Exact allowlist of environment variables used for multi-account isolation and pinning. */
export const ACCOUNT_ENV_VARS: readonly string[] = Array.from(
  new Set(
    ACCOUNT_PROVIDER_ORDER.flatMap((id) => {
      const spec = ACCOUNT_PROVIDERS[id];
      return [
        ...(spec.envVar ? [spec.envVar] : []),
        ...(spec.extraEnvVars ?? []),
        ...(spec.omarchyPinVar ? [spec.omarchyPinVar] : []),
        ...(spec.vibeforgePinVar ? [spec.vibeforgePinVar] : []),
      ];
    }),
  ),
);

export function isAccountProviderId(value: string): value is AccountProviderId {
  return Object.hasOwn(ACCOUNT_PROVIDERS, value);
}

export function getAccountProvider(id: AccountProviderId): AccountProviderSpec {
  return ACCOUNT_PROVIDERS[id];
}

function baseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return (parts[parts.length - 1] ?? filePath).toLowerCase();
}

/** Match an engine row from `engines.json` to a multi-account provider spec, if supported. */
export function providerForEngine(row: { id: string; bin?: string | null } | null | undefined): AccountProviderSpec | null {
  if (!row) return null;
  const id = row.id.trim().toLowerCase();
  const bin = baseName((row.bin ?? row.id).trim());
  for (const providerId of ACCOUNT_PROVIDER_ORDER) {
    const spec = ACCOUNT_PROVIDERS[providerId];
    if (id === spec.id || id === spec.engineId || bin === spec.bin) return spec;
  }
  if (/\bclaude\b/.test(bin) || /\bclaude\b/.test(id)) return ACCOUNT_PROVIDERS.claude;
  if (/\bcodex\b/.test(bin) || /\bcodex\b/.test(id)) return ACCOUNT_PROVIDERS.codex;
  if (/\bagy\b|antigravity/.test(bin) || /\bagy\b|antigravity/.test(id)) return ACCOUNT_PROVIDERS.agy;
  if (/\bgemini\b/.test(bin) || /\bgemini\b/.test(id)) return ACCOUNT_PROVIDERS.gemini;
  if (/\bgrok\b/.test(bin) || /\bgrok\b/.test(id)) return ACCOUNT_PROVIDERS.grok;
  if (/\bkimi\b/.test(bin) || /\bkimi\b/.test(id)) return ACCOUNT_PROVIDERS.kimi;
  if (/\bcopilot\b/.test(bin) || /\bcopilot\b/.test(id)) return ACCOUNT_PROVIDERS.copilot;
  return null;
}

// ------------------------------------------------------------------ persisted metadata (zero secrets)

export interface SavedAccount {
  id: string;
  label: string;
  primary: boolean;
  /** Custom existing folder; omitted for primary and VibeForge-managed directories under `<dataRoot>/accounts/<provider>/<id>`. */
  home?: string;
}

export interface SavedProviderAccounts {
  active: string;
  accounts: SavedAccount[];
}

export interface AccountsFile {
  version: 1;
  providers: Partial<Record<AccountProviderId, SavedProviderAccounts>>;
}

// ------------------------------------------------------------------ display-safe IPC views (zero tokens)

export interface AccountIdentity {
  signedIn: boolean;
  /** True when only one account exists so local CLI auth/config files were intentionally not read. */
  unchecked?: boolean;
  expired?: boolean;
  email?: string;
  org?: string;
  plan?: string;
}

export interface AccountView {
  id: string;
  label: string;
  primary: boolean;
  active: boolean;
  /** True when VibeForge created and owns this directory under `<dataRoot>/accounts/`. */
  managed: boolean;
  /** Resolved directory on disk (display-masked in Privacy Mode). */
  home: string;
  identity: AccountIdentity;
}

export interface ProviderAccountsView {
  id: AccountProviderId;
  label: string;
  engineId: string;
  engineLabel: string;
  available: boolean;
  mode: AccountProviderMode;
  envVar: string | null;
  activeId: string;
  accounts: AccountView[];
  /** Human-readable explanation when multi-account switching is not supported by the CLI. */
  limitation: string | null;
  /** True when VibeForge can open the official CLI's logout+login flow in a terminal. */
  canSwitchInTerminal: boolean;
}

export interface SwitchAccountResult {
  provider: AccountProviderId;
  previousId: string;
  activeId: string;
  activeLabel: string;
  changed: boolean;
  switchedPanes: number;
  keptRunning: number;
}

export interface AddAccountInput {
  provider: AccountProviderId;
  label?: string;
  existingHome?: string;
  activate?: boolean;
}

export interface AccountLoginLaunch {
  ptyId: string;
  provider: AccountProviderId;
  accountId: string;
  title: string;
}
