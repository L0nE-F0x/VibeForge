import { ChevronDown, Repeat2 } from "lucide-react";
import { useState } from "react";
import type { AccountProviderId, AccountView, ProviderAccountsView } from "../../shared/accounts.js";
import { call, useAccounts } from "../api.js";
import { useT } from "../i18n/index.js";
import { usePrivacy } from "../privacy.js";
import { useToast } from "../state.js";
import { tipProps } from "./Tooltip.js";
import { Menu, Popover } from "./ui.js";

function accountTip(account: AccountView, provider: ProviderAccountsView, privacyOn: boolean, t: ReturnType<typeof useT>): string {
  const parts = [account.active ? t("accounts.activeTip", { label: account.label, provider: provider.label }) : t("accounts.switchTip", { label: account.label, provider: provider.label })];
  if (account.identity.email) parts.push(privacyOn ? "••••••" : account.identity.email);
  if (account.identity.plan) parts.push(account.identity.plan);
  if (account.identity.expired) parts.push(t("accounts.expired"));
  else if (!account.identity.signedIn) parts.push(t("accounts.notSignedIn"));
  return parts.join(" · ");
}

/** Shared one-click account switcher hook with clear status toast. */
export function useSwitchAccount(onSwitched?: (provider: AccountProviderId) => void) {
  const t = useT();
  const { push, fail } = useToast();
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const switchTo = async (provider: AccountProviderId, label: string, accountId: string) => {
    const key = `${provider}:${accountId}`;
    setBusyKey(key);
    try {
      const result = await call("accounts.use", provider, accountId);
      if (result.changed) {
        const body =
          result.switchedPanes > 0 && result.keptRunning > 0
            ? t("accounts.switchedBoth", { switched: result.switchedPanes, kept: result.keptRunning })
            : result.switchedPanes > 0
              ? t.count("accounts.switchedPanes", result.switchedPanes)
              : result.keptRunning > 0
                ? t.count("accounts.switchedKept", result.keptRunning)
                : undefined;
        push("success", t("accounts.switched", { provider: label, account: result.activeLabel }), body);
        onSwitched?.(provider);
      }
    } catch (error) {
      fail(error, t("accounts.switchFailed"));
    } finally {
      setBusyKey((prev) => (prev === key ? null : prev));
    }
  };

  return { switchTo, busyKey };
}

/** Compact one-click pills (or popover menu when 4+ accounts exist) for a single multi-account provider. */
export function ProviderAccountPills({
  provider,
  compact = false,
  onSwitched,
}: {
  provider: ProviderAccountsView;
  compact?: boolean;
  onSwitched?: (provider: AccountProviderId) => void;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const { switchTo, busyKey } = useSwitchAccount(onSwitched);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);

  if (provider.mode !== "env-dir" || provider.accounts.length < 2) return null;

  const activeIndex = provider.accounts.findIndex((acc) => acc.id === provider.activeId);
  const active = provider.accounts[activeIndex >= 0 ? activeIndex : 0];
  const next = provider.accounts[(Math.max(0, activeIndex) + 1) % provider.accounts.length];
  const shortLabel = provider.label.split(" · ")[0];

  if (provider.accounts.length <= 3 && !compact) {
    return (
      <div
        className="account-pills"
        role="group"
        aria-label={t("accounts.switcherLabel", { provider: provider.label })}
        data-provider-switcher={provider.id}
      >
        <span className="account-pills-brand">{shortLabel}</span>
        {provider.accounts.map((account) => {
          const isBusy = busyKey === `${provider.id}:${account.id}`;
          return (
            <button
              key={account.id}
              type="button"
              className={`account-pill${account.active ? " is-active" : ""}`}
              aria-pressed={account.active}
              disabled={isBusy}
              onClick={() => {
                if (!account.active) void switchTo(provider.id, shortLabel, account.id);
              }}
              {...tipProps(accountTip(account, provider, privacyOn, t))}
            >
              <span className={`account-pill-dot${account.identity.signedIn && !account.identity.expired ? " is-ok" : account.identity.expired ? " is-warn" : ""}`} aria-hidden />
              <span className="truncate">{account.label}</span>
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div
      className={`account-pills${compact ? " is-compact" : ""}`}
      role="group"
      aria-label={t("accounts.switcherLabel", { provider: provider.label })}
      data-provider-switcher={provider.id}
    >
      {!compact && <span className="account-pills-brand">{shortLabel}</span>}
      <button
        type="button"
        className="account-pill is-active"
        disabled={Boolean(busyKey)}
        onClick={() => void switchTo(provider.id, shortLabel, next.id)}
        {...tipProps(t("accounts.cycleTip", { provider: shortLabel, next: next.label }))}
      >
        <Repeat2 size={11} aria-hidden />
        <span className="truncate">{active.label}</span>
      </button>
      <button
        type="button"
        className="account-pill account-pill-more"
        aria-label={t("accounts.chooseTip", { provider: provider.label })}
        aria-expanded={Boolean(anchor)}
        onClick={(event) => setAnchor(anchor ? null : event.currentTarget)}
        {...tipProps(t("accounts.chooseTip", { provider: provider.label }))}
      >
        <ChevronDown size={11} aria-hidden />
      </button>
      {anchor && (
        <Popover anchor={anchor} onClose={() => setAnchor(null)}>
          <Menu
            onClose={() => setAnchor(null)}
            items={[
              { heading: t("accounts.switcherLabel", { provider: provider.label }) },
              ...provider.accounts.map((account) => ({
                label: account.label,
                checked: account.active,
                note: [account.identity.email ? (privacyOn ? "••••••" : account.identity.email) : "", account.identity.plan ?? ""].filter(Boolean).join(" · ") || undefined,
                onSelect: () => {
                  if (!account.active) void switchTo(provider.id, shortLabel, account.id);
                },
              })),
            ]}
          />
        </Popover>
      )}
    </div>
  );
}

/** Code toolbar one-click account switcher bar. Renders nothing when no provider has 2+ accounts. */
export function AccountSwitcherBar({ focusEngineId }: { focusEngineId?: string | null }) {
  const providers = useAccounts().data ?? [];
  const multi = providers.filter((p) => p.mode === "env-dir" && p.accounts.length >= 2);
  if (!multi.length) return null;

  const ordered = focusEngineId
    ? [...multi].sort((a, b) => Number(b.engineId === focusEngineId) - Number(a.engineId === focusEngineId))
    : multi;

  return (
    <div className="account-switcher-bar" data-testid="account-switcher-bar">
      {ordered.slice(0, 3).map((provider) => (
        <ProviderAccountPills key={provider.id} provider={provider} />
      ))}
    </div>
  );
}
