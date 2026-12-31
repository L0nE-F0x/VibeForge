import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ACCOUNT_PROVIDER_ORDER,
  ACCOUNT_PROVIDERS,
  isAccountProviderId,
  providerForEngine,
  type AccountLoginLaunch,
  type AccountProviderId,
  type AccountView,
  type AddAccountInput,
  type ProviderAccountsView,
  type SavedAccount,
  type SavedProviderAccounts,
  type SwitchAccountResult,
} from "../../shared/accounts.js";
import {
  accountEnvFor,
  defaultPrimaryAccount,
  envForAccount,
  getProviderAccounts,
  isManagedAccountDir,
  managedAccountsRoot,
  prepareAccountHome,
  primaryHomeFor,
  readAccountIdentity,
  resolveAccountHome,
  syncActiveShellState,
  uniqueAccountId,
} from "../accounts.js";
import { isDirectory } from "../fsx.js";
import { LOCAL_ENGINE_ID } from "../local.js";
import { matchProtectedPath } from "../protected-paths.js";
import { SECURITY_ERRORS } from "../../shared/security.js";
import type { EngineRow } from "../types.js";
import type { ServiceCore } from "./core.js";
import type { RunDesk } from "./runs.js";
import type { TermSize } from "./types.js";

const LOOK_TIMEOUT_MS = 1500;

const LIMITATION_TEXT: Partial<Record<AccountProviderId, string>> = {
  agy: "Antigravity CLI keeps one active Google login per OS user session in the system keyring and shares a single local server, with no native profile or config-directory variable. VibeForge never copies or alters Antigravity OAuth tokens. Use Switch login in terminal to run agy logout and agy login.",
};

export interface AccountsDeskHooks {
  lookSessions: () => Promise<void>;
  onSwitched: (provider: AccountProviderId) => void;
}

/**
 * Multi-account registry, isolated home provisioning, login launcher, and one-click switching.
 * Zero cloud API keys or OAuth tokens are ever stored or returned to the renderer.
 */
export class AccountsDesk {
  private readonly loginPtys = new Map<string, AccountProviderId>();

  constructor(
    private readonly core: ServiceCore,
    private readonly runs: RunDesk,
    private readonly hooks: AccountsDeskHooks,
  ) {}

  private userHome(): string {
    return this.core.options.home ?? os.homedir();
  }

  private engineRowFor(providerId: AccountProviderId): EngineRow | null {
    const spec = ACCOUNT_PROVIDERS[providerId];
    const rows = this.core.store.readEngineRows();
    return rows.find((row) => row.id === spec.engineId || providerForEngine(row)?.id === providerId) ?? null;
  }

  private resolveBinFor(providerId: AccountProviderId): { row: EngineRow | null; binPath: string | null } {
    const spec = ACCOUNT_PROVIDERS[providerId];
    const row = this.engineRowFor(providerId);
    const binPath = this.core.options.host.resolveBin(row?.bin ?? spec.bin);
    return { row, binPath };
  }

  /** Keep shell shims and active pointers in sync with `accounts.json`. */
  syncShims(): void {
    const file = this.core.store.readAccounts();
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    for (const providerId of ACCOUNT_PROVIDER_ORDER) {
      const spec = ACCOUNT_PROVIDERS[providerId];
      if (spec.mode !== "env-dir") continue;
      const saved = file.providers[providerId];
      syncActiveShellState(spec, saved?.accounts ?? [], saved?.active ?? "", userHome, dataRoot);
    }
  }

  /** True if `ptyId` was started by `startLogin` for an account sign-in flow. */
  handlePtyExit(ptyId: string): boolean {
    if (!this.loginPtys.delete(ptyId)) return false;
    if (!this.core.isClosed) this.core.emit("accounts");
    return true;
  }

  /** List supported providers and display-safe account views for Settings, Code, Plan Limits, and Switcher. */
  list(): ProviderAccountsView[] {
    const file = this.core.store.readAccounts();
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    const now = this.core.now().getTime();
    const views: ProviderAccountsView[] = [];

    for (const providerId of ACCOUNT_PROVIDER_ORDER) {
      const spec = ACCOUNT_PROVIDERS[providerId];
      const { row, binPath } = this.resolveBinFor(providerId);
      const saved = file.providers[providerId];
      const hasMultiple = Boolean(saved && saved.accounts.length >= 2);
      const show = Boolean(binPath) || hasMultiple || (Boolean(spec.featured) && Boolean(row));
      if (!show) continue;

      const state: SavedProviderAccounts = saved ? saved : { active: defaultPrimaryAccount().id, accounts: [defaultPrimaryAccount()] };
      const accounts: AccountView[] = state.accounts.map((acc) => {
        const home = resolveAccountHome(spec, acc, userHome, dataRoot);
        return {
          id: acc.id,
          label: acc.label,
          primary: acc.primary,
          active: acc.id === state.active,
          managed: !acc.primary && !acc.home && isManagedAccountDir(home, dataRoot, providerId),
          home,
          identity: hasMultiple ? readAccountIdentity(spec, home, userHome, now) : { signedIn: false, unchecked: true },
        };
      });

      views.push({
        id: providerId,
        label: spec.label,
        engineId: row?.id ?? spec.engineId,
        engineLabel: row?.label ?? spec.label,
        available: Boolean(binPath),
        mode: spec.mode,
        envVar: spec.envVar,
        activeId: state.active,
        accounts,
        limitation: spec.limitationKey ? (LIMITATION_TEXT[providerId] ?? null) : null,
        canSwitchInTerminal: Boolean(binPath) && spec.mode === "single-login",
      });
    }
    return views;
  }

  /** Per-spawn env overrides and account identity tag for `row`. Returns empty `{}` for single-account providers. */
  envForEngine(row: Pick<EngineRow, "id" | "bin">): { env: Record<string, string | null>; accountId: string | null; accountLabel: string | null } {
    if (row.id === LOCAL_ENGINE_ID) return { env: {}, accountId: null, accountLabel: null };
    const spec = providerForEngine(row);
    if (!spec || spec.mode !== "env-dir") return { env: {}, accountId: null, accountLabel: null };
    const file = this.core.store.readAccounts();
    const saved = file.providers[spec.id];
    if (!saved || saved.accounts.length < 2) return { env: {}, accountId: null, accountLabel: null };
    const active = saved.accounts.find((acc) => acc.id === saved.active) ?? saved.accounts.find((acc) => acc.primary) ?? saved.accounts[0];
    if (!active) return { env: {}, accountId: null, accountLabel: null };
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    if (!active.primary) {
      try {
        prepareAccountHome(spec, resolveAccountHome(spec, active, userHome, dataRoot), userHome);
      } catch {
        /* still return the env override so the CLI sees its configured home */
      }
    }
    return {
      env: accountEnvFor(spec, saved.accounts, saved.active, userHome, dataRoot),
      accountId: active.id,
      accountLabel: active.label,
    };
  }

  /** Merged nullable env overrides for all multi-account providers (used by PlanWatcher). */
  activeEnv(): Record<string, string | null> {
    const file = this.core.store.readAccounts();
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    const out: Record<string, string | null> = {};
    for (const providerId of ACCOUNT_PROVIDER_ORDER) {
      const spec = ACCOUNT_PROVIDERS[providerId];
      const saved = file.providers[providerId];
      if (!saved || saved.accounts.length < 2) continue;
      Object.assign(out, accountEnvFor(spec, saved.accounts, saved.active, userHome, dataRoot));
    }
    return out;
  }

  /** Active account id for `providerId`, or `"main"` when only one account exists. */
  activeAccountId(providerId: AccountProviderId): string {
    const saved = this.core.store.readAccounts().providers[providerId];
    return saved?.active ?? defaultPrimaryAccount().id;
  }

  /** Resolved home directory for `providerId`'s active account when multi-account is enabled; `null` otherwise. */
  activeHomeFor(providerId: AccountProviderId): string | null {
    const spec = ACCOUNT_PROVIDERS[providerId];
    if (spec.mode !== "env-dir") return null;
    const saved = this.core.store.readAccounts().providers[providerId];
    if (!saved || saved.accounts.length < 2) return null;
    const active = saved.accounts.find((acc) => acc.id === saved.active) ?? saved.accounts.find((acc) => acc.primary) ?? saved.accounts[0];
    if (!active) return null;
    return resolveAccountHome(spec, active, this.userHome(), this.core.options.dataRoot);
  }

  add(input: AddAccountInput): AccountView {
    if (!isAccountProviderId(input.provider)) throw new Error(`Unknown account provider "${String(input.provider)}".`);
    const spec = ACCOUNT_PROVIDERS[input.provider];
    if (spec.mode === "single-login") {
      throw new Error(`${spec.label} keeps one login per user session in the system keyring. Use Switch login in terminal instead.`);
    }

    const file = this.core.store.readAccounts();
    const current = getProviderAccounts(file, spec.id);
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    const rawExisting = input.existingHome?.trim() ?? "";

    let customHome: string | undefined;
    if (rawExisting) {
      const resolved = path.resolve(rawExisting);
      if (!isDirectory(resolved)) throw new Error("Choose an existing folder for the account.");
      const protectedPaths = this.core.store.readSettings().security.protectedPaths;
      if (matchProtectedPath(resolved, protectedPaths)) throw new Error(SECURITY_ERRORS.protectedPath);
      const primaryResolved = path.resolve(primaryHomeFor(spec, userHome));
      if (resolved === primaryResolved) throw new Error("That folder is already the primary account.");
      for (const acc of current.accounts) {
        if (path.resolve(resolveAccountHome(spec, acc, userHome, dataRoot)) === resolved) {
          throw new Error(`That folder is already used by "${acc.label}".`);
        }
      }
      customHome = resolved;
    }

    const defaultLabel = `Account ${current.accounts.length + 1}`;
    const label = (input.label ?? "").trim() || defaultLabel;
    const id = uniqueAccountId(current.accounts, label, dataRoot, spec.id);
    const added: SavedAccount = {
      id,
      label,
      primary: false,
      ...(customHome ? { home: customHome } : {}),
    };
    const targetHome = resolveAccountHome(spec, added, userHome, dataRoot);
    if (!customHome) {
      prepareAccountHome(spec, targetHome, userHome);
    }

    const nextAccounts = [...current.accounts, added];
    const nextActive = input.activate ? id : current.active;
    this.core.store.writeAccounts({
      ...file,
      providers: {
        ...file.providers,
        [spec.id]: { active: nextActive, accounts: nextAccounts },
      },
    });
    syncActiveShellState(spec, nextAccounts, nextActive, userHome, dataRoot);
    if (input.activate && nextActive !== current.active) {
      this.hooks.onSwitched(spec.id);
    }
    this.core.emit("accounts", "engines");

    return {
      id,
      label,
      primary: false,
      active: nextActive === id,
      managed: !customHome,
      home: targetHome,
      identity: readAccountIdentity(spec, targetHome, userHome, this.core.now().getTime()),
    };
  }

  rename(provider: AccountProviderId, accountId: string, label: string): AccountView {
    if (!isAccountProviderId(provider)) throw new Error(`Unknown account provider "${String(provider)}".`);
    const spec = ACCOUNT_PROVIDERS[provider];
    const trimmed = label.trim();
    if (!trimmed) throw new Error("Give the account a name.");
    const file = this.core.store.readAccounts();
    const current = getProviderAccounts(file, provider);
    const idx = current.accounts.findIndex((acc) => acc.id === accountId);
    if (idx < 0) throw new Error(`There is no ${spec.label} account called "${accountId}".`);

    const updated: SavedAccount = { ...current.accounts[idx], label: trimmed };
    const nextAccounts = [...current.accounts];
    nextAccounts[idx] = updated;
    this.core.store.writeAccounts({
      ...file,
      providers: {
        ...file.providers,
        [provider]: { active: current.active, accounts: nextAccounts },
      },
    });
    // Update live session labels for sessions running on this account so pane chips stay accurate.
    for (const [ptyId, session] of this.core.live) {
      if (session.accountId === accountId && providerForEngine({ id: session.engineId ?? session.programEngineId ?? "" })?.id === provider) {
        this.core.live.set(ptyId, { ...session, accountLabel: trimmed });
      }
    }
    this.core.emit("accounts", "live");

    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    const home = resolveAccountHome(spec, updated, userHome, dataRoot);
    return {
      id: updated.id,
      label: updated.label,
      primary: updated.primary,
      active: current.active === updated.id,
      managed: !updated.primary && !updated.home && isManagedAccountDir(home, dataRoot, provider),
      home,
      identity: readAccountIdentity(spec, home, userHome, this.core.now().getTime()),
    };
  }

  remove(provider: AccountProviderId, accountId: string): void {
    if (!isAccountProviderId(provider)) throw new Error(`Unknown account provider "${String(provider)}".`);
    const spec = ACCOUNT_PROVIDERS[provider];
    const file = this.core.store.readAccounts();
    const current = file.providers[provider];
    if (!current) throw new Error(`There is no ${spec.label} account called "${accountId}".`);
    const target = current.accounts.find((acc) => acc.id === accountId);
    if (!target) throw new Error(`There is no ${spec.label} account called "${accountId}".`);
    if (target.primary) throw new Error("The primary account can't be removed.");

    const inUse = [...this.core.live.values()].some((session) => {
      if (session.accountId !== accountId) return false;
      const matched = providerForEngine({ id: session.engineId ?? session.programEngineId ?? "" });
      return matched?.id === provider;
    });
    if (inUse) throw new Error(`A running session is still using ${target.label}. Stop or switch it first.`);

    const remaining = current.accounts.filter((acc) => acc.id !== accountId);
    const primary = remaining.find((acc) => acc.primary) ?? remaining[0];
    const nextActive = current.active === accountId ? primary.id : current.active;
    const nextProviders = { ...file.providers };
    if (remaining.length <= 1) {
      delete nextProviders[provider];
    } else {
      nextProviders[provider] = { active: nextActive, accounts: remaining };
    }
    this.core.store.writeAccounts({ ...file, providers: nextProviders });

    const userHome = this.userHome();
    const { dataRoot } = this.core.options;
    if (!target.home) {
      const targetHome = resolveAccountHome(spec, target, userHome, dataRoot);
      if (isManagedAccountDir(targetHome, dataRoot, provider)) {
        // rmSync unlinks symlinks without descending into the primary home.
        fs.rmSync(targetHome, { recursive: true, force: true });
      }
      const root = managedAccountsRoot(dataRoot, provider);
      try {
        if (fs.existsSync(root) && fs.readdirSync(root).length === 0) fs.rmdirSync(root);
      } catch {
        /* non-empty or already gone */
      }
    }

    syncActiveShellState(spec, remaining, nextActive, userHome, dataRoot);
    if (nextActive !== current.active) {
      this.hooks.onSwitched(provider);
    }
    this.core.emit("accounts", "engines");
  }

  /**
   * One-click account switch:
   * - Updates `accounts.json` and open-shell shim pointer immediately.
   * - Drops any warm Viby planner session and invalidates Plan Limits cache for this provider.
   * - Seamlessly hands off idle Code panes running on another account to the newly selected account.
   * - Protects busy/typing/prompting panes (they stay running with a 1-click Move chip once ready).
   */
  async use(provider: AccountProviderId, accountId: string): Promise<SwitchAccountResult> {
    if (!isAccountProviderId(provider)) throw new Error(`Unknown account provider "${String(provider)}".`);
    const spec = ACCOUNT_PROVIDERS[provider];
    if (spec.mode === "single-login") {
      throw new Error(`${spec.label} keeps one login per user session in the system keyring. Use Switch login in terminal instead.`);
    }
    const file = this.core.store.readAccounts();
    const current = getProviderAccounts(file, provider);
    const target = current.accounts.find((acc) => acc.id === accountId);
    if (!target) throw new Error(`There is no ${spec.label} account called "${accountId}".`);

    const previousId = current.active;
    const changed = previousId !== target.id;
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;

    if (!target.primary && !target.home) {
      prepareAccountHome(spec, resolveAccountHome(spec, target, userHome, dataRoot), userHome);
    }

    if (changed) {
      this.core.store.writeAccounts({
        ...file,
        providers: {
          ...file.providers,
          [provider]: { active: target.id, accounts: current.accounts },
        },
      });
    }
    syncActiveShellState(spec, current.accounts, target.id, userHome, dataRoot);
    if (changed) {
      this.hooks.onSwitched(provider);
      this.core.emit("accounts", "engines");
    }

    let switchedPanes = 0;
    let keptRunning = 0;
    if (changed) {
      await Promise.race([
        this.hooks.lookSessions().catch(() => undefined),
        new Promise<void>((resolve) => {
          setTimeout(resolve, LOOK_TIMEOUT_MS).unref?.();
        }),
      ]);

      const primaryId = current.accounts.find((acc) => acc.primary)?.id ?? current.accounts[0]?.id ?? "main";
      const candidates = [...this.core.live.values()].filter((session) => {
        if (session.kind !== "run" || !session.engineId || session.engineId === LOCAL_ENGINE_ID) return false;
        const matched = providerForEngine({ id: session.engineId });
        if (!matched || matched.id !== provider) return false;
        const sessionAccount = session.accountId || primaryId;
        return sessionAccount !== target.id;
      });

      for (const session of candidates) {
        const canHandoff =
          session.origin === "code" &&
          Boolean(session.runId && session.paneId && session.workspaceId) &&
          !session.working &&
          !session.needsInput &&
          !this.core.personTyping(session.ptyId) &&
          !this.core.isOpening(session.ptyId);
        if (!canHandoff || !session.runId) {
          keptRunning += 1;
          continue;
        }
        try {
          await this.core.stopSessionAndWait(session.ptyId, 3500);
          await this.runs.continueRun(session.runId);
          switchedPanes += 1;
        } catch {
          keptRunning += 1;
        }
      }
      this.core.emit("accounts", "live", "runs");
    }

    return {
      provider,
      previousId,
      activeId: target.id,
      activeLabel: target.label,
      changed,
      switchedPanes,
      keptRunning,
    };
  }

  /** Explicit one-click handoff of a single idle Code pane onto its provider's currently active account. */
  async handoffPane(ptyId: string): Promise<{ switched: boolean; ptyId?: string }> {
    const session = this.core.live.get(ptyId);
    if (!session || session.kind !== "run" || !session.runId || !session.engineId || session.engineId === LOCAL_ENGINE_ID) {
      return { switched: false };
    }
    const spec = providerForEngine({ id: session.engineId });
    if (!spec || spec.mode !== "env-dir") return { switched: false };
    if (session.working || this.core.isOpening(ptyId)) {
      throw new Error("Wait for this session to finish its current turn before switching accounts.");
    }
    const file = this.core.store.readAccounts();
    const saved = file.providers[spec.id];
    if (!saved || saved.accounts.length < 2) return { switched: false };
    const primaryId = saved.accounts.find((acc) => acc.primary)?.id ?? saved.accounts[0]?.id ?? "main";
    if ((session.accountId || primaryId) === saved.active) return { switched: false };

    await Promise.race([
      this.hooks.lookSessions().catch(() => undefined),
      new Promise<void>((resolve) => {
        setTimeout(resolve, LOOK_TIMEOUT_MS).unref?.();
      }),
    ]);
    await this.core.stopSessionAndWait(ptyId, 3500);
    const launched = await this.runs.continueRun(session.runId);
    this.core.emit("accounts", "live", "runs");
    return { switched: true, ptyId: launched.ptyId };
  }

  /** Start an interactive sign-in (or logout+login for single-login CLIs) inside a VibeForge PTY. */
  async startLogin(provider: AccountProviderId, accountId: string, size: TermSize = {}): Promise<AccountLoginLaunch> {
    if (!isAccountProviderId(provider)) throw new Error(`Unknown account provider "${String(provider)}".`);
    const spec = ACCOUNT_PROVIDERS[provider];
    const { row, binPath } = this.resolveBinFor(provider);
    if (!binPath) {
      throw new Error(`${row?.label ?? spec.label} (${row?.bin ?? spec.bin}) is not on PATH.`);
    }
    const userHome = this.userHome();
    const { dataRoot } = this.core.options;

    if (spec.mode === "single-login") {
      const cmd = spec.logoutArgs?.length
        ? `${shellQuoteArg(binPath)} ${spec.logoutArgs.map(shellQuoteArg).join(" ")}; ${shellQuoteArg(binPath)} ${spec.loginArgs.map(shellQuoteArg).join(" ")}`
        : [binPath, ...spec.loginArgs].map(shellQuoteArg).join(" ");
      const spawned = await this.core.options.host.spawn({
        cwd: userHome,
        argv: ["/bin/bash", "-lc", cmd],
        runDir: null,
        pasteInput: null,
        cols: size.cols,
        rows: size.rows,
      });
      if (spawned.ptyToken) this.core.ptyTokens.set(spawned.ptyId, spawned.ptyToken);
      const title = `${spec.label} · Switch login`;
      this.loginPtys.set(spawned.ptyId, provider);
      this.core.live.set(spawned.ptyId, {
        ptyId: spawned.ptyId,
        runId: null,
        kind: "shell",
        title,
        cwd: userHome,
        pid: spawned.pid,
        startedAt: this.core.now().toISOString(),
        origin: null,
        agentId: null,
        chatId: null,
        taskId: null,
        workspaceId: null,
      });
      this.core.emit("live");
      return { ptyId: spawned.ptyId, provider, accountId, title };
    }

    const file = this.core.store.readAccounts();
    const current = getProviderAccounts(file, provider);
    const account = current.accounts.find((acc) => acc.id === accountId);
    if (!account) throw new Error(`There is no ${spec.label} account called "${accountId}".`);
    if (!account.primary && !account.home) {
      prepareAccountHome(spec, resolveAccountHome(spec, account, userHome, dataRoot), userHome);
    }
    const env = envForAccount(spec, account, userHome, dataRoot);
    const argv = [binPath, ...spec.loginArgs];
    const spawned = await this.core.options.host.spawn({
      cwd: userHome,
      argv,
      ...(Object.keys(env).length ? { env } : {}),
      runDir: null,
      pasteInput: null,
      cols: size.cols,
      rows: size.rows,
    });
    if (spawned.ptyToken) this.core.ptyTokens.set(spawned.ptyId, spawned.ptyToken);
    const title = `${spec.label} · ${account.label} sign-in`;
    this.loginPtys.set(spawned.ptyId, provider);
    this.core.live.set(spawned.ptyId, {
      ptyId: spawned.ptyId,
      runId: null,
      kind: "shell",
      title,
      cwd: userHome,
      pid: spawned.pid,
      startedAt: this.core.now().toISOString(),
      origin: null,
      agentId: null,
      chatId: null,
      taskId: null,
      workspaceId: null,
      accountId: account.id,
      accountLabel: account.label,
    });
    this.core.emit("live");
    return { ptyId: spawned.ptyId, provider, accountId: account.id, title };
  }
}

function shellQuoteArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
