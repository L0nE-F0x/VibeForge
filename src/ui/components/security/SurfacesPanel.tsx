import { EyeOff, GlobeLock, KeyRound, ShieldOff, Trash2, WifiOff } from "lucide-react";
import type { ControlSocketPolicy, KeyringStatus, SecuritySettings } from "../../../shared/api.js";
import { call } from "../../api.js";
import { useT } from "../../i18n/index.js";
import { shortcutKeys } from "../../shortcuts.js";
import { useAction, useToast } from "../../state.js";
import { Button, Chip, Field, Kbd, Segmented, Toggle } from "../ui.js";

function keyringBackendLabel(backend: KeyringStatus["backend"]): string {
  if (backend === "gnome_libsecret") return "GNOME Keyring / libsecret";
  if (backend === "kwallet6") return "KWallet 6";
  if (backend === "kwallet5") return "KWallet 5";
  if (backend === "kwallet") return "KWallet";
  if (backend === "keychain") return "Keychain";
  if (backend === "dpapi") return "DPAPI";
  return backend;
}

export function SurfacesPanel({
  security,
  keyring,
  onPatch,
}: {
  security: SecuritySettings;
  keyring: KeyringStatus;
  onPatch: (patch: Partial<SecuritySettings>) => Promise<unknown>;
}) {
  const t = useT();
  const { push } = useToast();
  const [clearDock, clearingDock] = useAction(async () => {
    await call("security.clearDockData");
    push("success", t("security.dock.cleared"));
  });

  const keyringActive = keyring.available && !keyring.usingFallback;

  return (
    <>
      <div className="card vstack security-subcard" style={{ gap: 14 }}>
        <div className="hstack wrap" style={{ gap: 8 }}>
          <EyeOff size={15} className="accent-text" />
          <h3 className="grow">{t("security.privacy.title")}</h3>
          {security.privacyMode && (
            <Chip tone="accent" icon={EyeOff}>
              {t("security.privacy.activeBadge")}
            </Chip>
          )}
          <Kbd>{shortcutKeys("app.privacy")}</Kbd>
        </div>
        <Field hint={t("security.privacy.hint")}>
          <Toggle
            checked={security.privacyMode}
            onChange={(privacyMode) => void onPatch({ privacyMode })}
            label={t("security.privacy.enable")}
          />
        </Field>
        <div className="security-divider" />
        <Field hint={t("security.scrub.hint")}>
          <Toggle
            checked={security.secretScrubbing}
            onChange={(secretScrubbing) => void onPatch({ secretScrubbing })}
            label={t("security.scrub.enable")}
          />
        </Field>
        <div className="security-divider" />
        <div className="hstack wrap" style={{ gap: 10 }}>
          <KeyRound size={14} className={keyringActive ? "accent-text" : "faint"} />
          <div className="vstack grow" style={{ gap: 2 }}>
            <span className="field-label">{t("security.keyring.title")}</span>
            <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
              {t(keyringActive ? "security.keyring.activeHint" : keyring.foundButUnused ? "security.keyring.unusableHint" : "security.keyring.fallbackHint")}
            </span>
          </div>
          <Chip tone={keyringActive ? "ok" : "info"}>
            {keyringActive
              ? t("security.keyring.active", { backend: keyringBackendLabel(keyring.backend) })
              : t("security.keyring.fallback")}
          </Chip>
        </div>
      </div>

      <div id="settings-security-surfaces" className="card vstack security-subcard" style={{ gap: 14 }}>
        <div className="hstack wrap" style={{ gap: 8 }}>
          <GlobeLock size={15} className="accent-text" />
          <h3 className="grow">{t("security.surfaces.title")}</h3>
          {security.strictOffline && (
            <Chip tone="warn" icon={WifiOff}>
              {t("security.offline.activeBadge")}
            </Chip>
          )}
        </div>

        <Field label={t("security.socket.label")} hint={t("security.socket.hint")}>
          <Segmented
            value={security.controlSocketPolicy}
            options={[
              { value: "full" as ControlSocketPolicy, label: t("security.socket.full") },
              { value: "voice-only" as ControlSocketPolicy, label: t("security.socket.voiceOnly") },
              { value: "off" as ControlSocketPolicy, label: t("security.socket.off") },
            ]}
            onChange={(controlSocketPolicy) => void onPatch({ controlSocketPolicy })}
          />
        </Field>

        <div className="security-divider" />

        <Field hint={t("security.phone.readOnlyHint")}>
          <Toggle
            checked={security.companionReadOnly}
            onChange={(companionReadOnly) => void onPatch({ companionReadOnly })}
            label={t("security.phone.readOnly")}
          />
        </Field>
        <Field hint={t("security.phone.pauseLockedHint")}>
          <Toggle
            checked={security.companionPauseWhenLocked}
            disabled={!security.lockEnabled}
            onChange={(companionPauseWhenLocked) => void onPatch({ companionPauseWhenLocked })}
            label={t("security.phone.pauseLocked")}
          />
        </Field>
        <Field hint={t("security.phone.codeExpiresHint")}>
          <Toggle
            checked={security.companionCodeExpires}
            onChange={(companionCodeExpires) => void onPatch({ companionCodeExpires })}
            label={t("security.phone.codeExpires")}
          />
        </Field>

        <div className="security-divider" />

        <Field hint={t("security.dock.ephemeralHint")}>
          <Toggle
            checked={security.dockEphemeral}
            onChange={(dockEphemeral) => void onPatch({ dockEphemeral })}
            label={t("security.dock.ephemeral")}
          />
        </Field>
        <Field hint={t("security.dock.localhostOnlyHint")}>
          <Toggle
            checked={security.dockLocalhostOnly || security.strictOffline}
            disabled={security.strictOffline}
            onChange={(dockLocalhostOnly) => void onPatch({ dockLocalhostOnly })}
            label={t("security.dock.localhostOnly")}
          />
        </Field>
        <div>
          <Button size="sm" icon={Trash2} busy={clearingDock} onClick={() => void clearDock()}>
            {t("security.dock.clearNow")}
          </Button>
        </div>

        <div className="security-divider" />

        <Field hint={t("security.offline.hint")}>
          <Toggle
            checked={security.strictOffline}
            onChange={(strictOffline) => void onPatch({ strictOffline })}
            label={
              <span className="hstack" style={{ gap: 6 }}>
                <ShieldOff size={13} />
                {t("security.offline.enable")}
              </span>
            }
          />
        </Field>
      </div>
    </>
  );
}
