import { Check, FolderOpen, LogIn, Pencil, Plus, Trash2, Users } from "lucide-react";
import { useState } from "react";
import type { AccountLoginLaunch, AccountProviderId, AccountView, ProviderAccountsView } from "../../shared/accounts.js";
import { tildify } from "../../shared/text.js";
import { call, useAccounts, useAppInfo } from "../api.js";
import { useT } from "../i18n/index.js";
import { Rich } from "../i18n/Rich.js";
import { maskPath, usePrivacy } from "../privacy.js";
import { useAction, useToast } from "../state.js";
import { useSwitchAccount } from "./AccountSwitcher.js";
import { LiveTerminal } from "./Terminal.js";
import { tipProps } from "./Tooltip.js";
import { Button, Chip, Field, Input, Modal, Notice } from "./ui.js";

function identityText(account: AccountView, privacyOn: boolean, t: ReturnType<typeof useT>): string {
  if (account.identity.unchecked) return "";
  const parts: string[] = [];
  if (account.identity.email) parts.push(privacyOn ? "••••••" : account.identity.email);
  if (account.identity.org) parts.push(privacyOn ? "••••••" : account.identity.org);
  if (account.identity.plan) parts.push(account.identity.plan);
  if (account.identity.expired) parts.push(t("accounts.expired"));
  else if (!account.identity.signedIn) parts.push(t("accounts.notSignedIn"));
  return parts.join(" · ");
}

function AccountRow({
  provider,
  account,
  home,
  privacyOn,
  canRemove,
  onUse,
  onRename,
  onRemove,
  onLogin,
  busySwitch,
}: {
  provider: ProviderAccountsView;
  account: AccountView;
  home: string;
  privacyOn: boolean;
  canRemove: boolean;
  onUse: () => void;
  onRename: (label: string) => Promise<void>;
  onRemove: () => void;
  onLogin: () => void;
  busySwitch: boolean;
}) {
  const t = useT();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(account.label);
  const meta = identityText(account, privacyOn, t);
  const shownHome = privacyOn ? maskPath(account.home, home) : tildify(account.home, home);

  return (
    <div className={`account-row${account.active ? " is-active" : ""}`} data-account-row={`${provider.id}:${account.id}`}>
      <span
        className={`dot ${account.identity.unchecked ? "" : account.identity.signedIn && !account.identity.expired ? "exited" : account.identity.expired ? "running" : ""}`}
        aria-hidden
      />
      <div className="vstack grow" style={{ gap: 1, minWidth: 0 }}>
        {editing ? (
          <form
            className="hstack"
            style={{ gap: 6 }}
            onSubmit={(event) => {
              event.preventDefault();
              const next = draft.trim();
              if (!next) return;
              void onRename(next).then(() => setEditing(false));
            }}
          >
            <Input
              autoFocus
              value={draft}
              aria-label={t("accounts.labelField")}
              onChange={(event) => setDraft(event.target.value)}
              style={{ maxWidth: 220 }}
            />
            <Button type="submit" size="sm" variant="primary" icon={Check} disabled={!draft.trim()}>
              {t("common.save")}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { setDraft(account.label); setEditing(false); }}>
              {t("common.cancel")}
            </Button>
          </form>
        ) : (
          <div className="hstack wrap" style={{ gap: 6 }}>
            <strong className="truncate">{account.label}</strong>
            {account.primary && <Chip>{t("accounts.primary")}</Chip>}
            {account.active && <Chip>{t("accounts.active")}</Chip>}
          </div>
        )}
        {meta && (
          <span className={`faint truncate${privacyOn && account.identity.email ? " privacy-masked" : ""}`} style={{ fontSize: "var(--fs-xs)" }}>
            {meta}
          </span>
        )}
        {!account.primary && (
          <span className={`faint mono truncate${privacyOn ? " privacy-masked" : ""}`} style={{ fontSize: "var(--fs-xs)" }} {...tipProps(shownHome)}>
            {shownHome}
          </span>
        )}
      </div>
      <div className="hstack" style={{ gap: 4 }}>
        {!account.active && (
          <Button size="sm" variant="primary" busy={busySwitch} onClick={onUse}>
            {t("accounts.use")}
          </Button>
        )}
        {provider.available && (
          <Button size="sm" variant="ghost" icon={LogIn} onClick={onLogin} tip={t("accounts.signInTip", { label: account.label })}>
            {t("accounts.signIn")}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          icon={Pencil}
          onClick={() => {
            setDraft(account.label);
            setEditing(true);
          }}
          title={t("common.rename")}
        />
        {canRemove && (
          <Button size="sm" variant="ghost" icon={Trash2} onClick={onRemove} title={t("common.remove")} />
        )}
      </div>
    </div>
  );
}

function ProviderAccountsBlock({
  provider,
  home,
  privacyOn,
  onStartLogin,
}: {
  provider: ProviderAccountsView;
  home: string;
  privacyOn: boolean;
  onStartLogin: (provider: AccountProviderId, accountId: string) => void;
}) {
  const t = useT();
  const { push } = useToast();
  const { switchTo, busyKey } = useSwitchAccount();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState("");
  const [existingHome, setExistingHome] = useState("");
  const shortLabel = provider.label.split(" · ")[0];

  const [addAccount, addBusy] = useAction(async (signInAfter: boolean) => {
    const created = await call("accounts.add", {
      provider: provider.id,
      label: label.trim() || undefined,
      existingHome: existingHome.trim() || undefined,
    });
    setLabel("");
    setExistingHome("");
    setAdding(false);
    push("success", t("accounts.added", { provider: shortLabel, label: created.label }));
    if (signInAfter && provider.available) onStartLogin(provider.id, created.id);
  }, t("accounts.addFailed"));

  const [renameAccount] = useAction(async (accountId: string, nextLabel: string) => {
    await call("accounts.rename", provider.id, accountId, nextLabel);
  }, t("accounts.renameFailed"));

  const [removeAccount] = useAction(async (account: AccountView) => {
    await call("accounts.remove", provider.id, account.id);
    push("info", t("accounts.removed", { label: account.label }));
  }, t("accounts.removeFailed"));

  const pickExisting = async () => {
    const picked = await call("app.pickFolder", t("accounts.existingFolderTitle"));
    if (picked) setExistingHome(picked);
  };

  return (
    <div className="card vstack account-provider-card" style={{ gap: 10 }} data-account-provider={provider.id}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <Users size={15} className="accent-text" />
        <strong className="grow">{provider.label}</strong>
        {provider.mode === "single-login" ? (
          <Chip>{t("accounts.singleLoginChip")}</Chip>
        ) : (
          <Chip>{provider.envVar}</Chip>
        )}
        {!provider.available && <Chip>{t("common.notOnPath")}</Chip>}
        {provider.mode === "env-dir" && !adding && (
          <Button size="sm" variant="ghost" icon={Plus} onClick={() => setAdding(true)}>
            {t("accounts.add")}
          </Button>
        )}
      </div>

      {provider.mode === "single-login" ? (
        <div className="vstack" style={{ gap: 10 }}>
          <Notice><Rich text={t("accounts.limitation.agy")} /></Notice>
          {provider.canSwitchInTerminal && (
            <div className="hstack">
              <Button size="sm" icon={LogIn} onClick={() => onStartLogin(provider.id, "main")}>
                {t("accounts.switchInTerminal")}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="vstack" style={{ gap: 6 }}>
            {provider.accounts.map((account) => (
              <AccountRow
                key={account.id}
                provider={provider}
                account={account}
                home={home}
                privacyOn={privacyOn}
                canRemove={!account.primary}
                busySwitch={busyKey === `${provider.id}:${account.id}`}
                onUse={() => void switchTo(provider.id, shortLabel, account.id)}
                onRename={(next) => renameAccount(account.id, next)}
                onRemove={() => void removeAccount(account)}
                onLogin={() => onStartLogin(provider.id, account.id)}
              />
            ))}
          </div>

          {adding && (
            <form
              className="account-add-form vstack"
              style={{ gap: 10 }}
              onSubmit={(event) => {
                event.preventDefault();
                void addAccount(false);
              }}
            >
              <div className="form-grid">
                <Field label={t("accounts.labelField")} hint={t("accounts.labelHint")}>
                  <Input
                    autoFocus
                    value={label}
                    placeholder={t("accounts.labelPlaceholder")}
                    onChange={(event) => setLabel(event.target.value)}
                  />
                </Field>
                <Field label={t("accounts.existingFolder")} hint={t("accounts.existingFolderHint")}>
                  <div className="hstack" style={{ gap: 6 }}>
                    <Input
                      className="mono grow"
                      value={existingHome}
                      placeholder={t("accounts.existingFolderPlaceholder")}
                      onChange={(event) => setExistingHome(event.target.value)}
                    />
                    <Button type="button" size="sm" icon={FolderOpen} onClick={() => void pickExisting()} title={t("accounts.browse")} />
                  </div>
                </Field>
              </div>
              <div className="hstack wrap" style={{ gap: 8 }}>
                <Button type="submit" size="sm" variant="primary" icon={Check} busy={addBusy}>
                  {t("accounts.add")}
                </Button>
                {provider.available && (
                  <Button type="button" size="sm" icon={LogIn} disabled={addBusy} onClick={() => void addAccount(true)}>
                    {t("accounts.addAndSignIn")}
                  </Button>
                )}
                <Button type="button" size="sm" variant="ghost" onClick={() => { setAdding(false); setLabel(""); setExistingHome(""); }}>
                  {t("common.cancel")}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}

/** Settings → Accounts: configure multiple subscription accounts per provider and sign in via each official CLI. */
export function AccountsCard() {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const accounts = useAccounts();
  const home = useAppInfo().data?.home ?? "";
  const [loginSession, setLoginSession] = useState<AccountLoginLaunch | null>(null);
  const [startLogin] = useAction(async (provider: AccountProviderId, accountId: string) => {
    const launched = await call("accounts.login", provider, accountId, { cols: 100, rows: 24 });
    setLoginSession(launched);
  }, t("accounts.loginFailed"));

  const closeLogin = () => {
    const active = loginSession;
    setLoginSession(null);
    if (active) {
      void call("pty.kill", active.ptyId).catch(() => undefined);
      void accounts.reload();
    }
  };

  const providers = accounts.data ?? [];

  return (
    <div className="vstack" style={{ gap: 10 }} data-testid="accounts-card">
      <Notice>{t("accounts.intro")}</Notice>
      {providers.length === 0 ? (
        <div className="card faint">{t("accounts.none")}</div>
      ) : (
        providers.map((provider) => (
          <ProviderAccountsBlock
            key={provider.id}
            provider={provider}
            home={home}
            privacyOn={privacyOn}
            onStartLogin={(providerId, accountId) => void startLogin(providerId, accountId)}
          />
        ))
      )}

      {loginSession && (
        <Modal
          title={loginSession.title}
          icon={LogIn}
          wide
          terminal
          onClose={closeLogin}
          footer={
            <div className="hstack" style={{ gap: 8 }}>
              <span className="faint grow" style={{ fontSize: "var(--fs-xs)" }}>
                {t("accounts.loginHint")}
              </span>
              <Button variant="primary" onClick={closeLogin}>
                {t("accounts.done")}
              </Button>
            </div>
          }
        >
          <div className="account-login-term">
            <LiveTerminal
              ptyId={loginSession.ptyId}
              cwd={home || "/"}
              active
              autoFocus
              onExit={() => void accounts.reload()}
            />
          </div>
        </Modal>
      )}
    </div>
  );
}
