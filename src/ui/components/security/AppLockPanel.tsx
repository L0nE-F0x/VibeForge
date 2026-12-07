import { Fingerprint, KeyRound, Lock, ShieldCheck, Trash2 } from "lucide-react";
import { useState, type FormEvent } from "react";
import type { IdleLockMinutes, LockState, PasscodeKind, SecuritySettings, StepUpAction } from "../../../shared/api.js";
import { IDLE_LOCK_OPTIONS, validatePasscodeInput } from "../../../shared/security.js";
import { call } from "../../api.js";
import { coreText } from "../../core-text.js";
import { useT } from "../../i18n/index.js";
import { shortcutKeys } from "../../shortcuts.js";
import { useAction, useToast } from "../../state.js";
import { useStepUp } from "../../step-up.js";
import { STEP_UP_ACTION_KEY } from "../StepUpModal.js";
import { Button, Chip, Field, Input, Notice, Segmented, Toggle } from "../ui.js";

const STEP_UP_ACTIONS: readonly StepUpAction[] = [
  "disable-lock",
  "enable-desktop-computer-use",
  "viby-never-ask",
  "enable-companion",
  "sync-pair",
  "edit-engines",
  "edit-local-server",
  "loosen-security",
];

function systemAvailabilityBadge(lock: LockState, t: ReturnType<typeof useT>): { tone: "ok" | "warn" | undefined; text: string } {
  if (!lock.systemAuth.available) return { tone: undefined, text: t("security.lock.systemUnavailable") };
  if (lock.systemAuth.backend === "polkit" && lock.systemAuth.fingerprint) return { tone: "ok", text: t("security.lock.systemReadyFingerprint") };
  if (lock.systemAuth.backend === "fprintd") return { tone: "ok", text: t("security.lock.systemReadyFprintd") };
  return { tone: "ok", text: t("security.lock.systemReadyPolkit") };
}

export function AppLockPanel({
  security,
  lock,
  onPatch,
}: {
  security: SecuritySettings;
  lock: LockState;
  onPatch: (patch: Partial<SecuritySettings>) => Promise<unknown>;
}) {
  const t = useT();
  const { push } = useToast();
  const { confirmStepUp } = useStepUp();

  const [editingPasscode, setEditingPasscode] = useState(false);
  const [removingPasscode, setRemovingPasscode] = useState(false);
  const [kind, setKind] = useState<PasscodeKind>(lock.passcodeKind ?? "pin");
  const [currentSecret, setCurrentSecret] = useState("");
  const [useSystemProof, setUseSystemProof] = useState(false);
  const [nextSecret, setNextSecret] = useState("");
  const [confirmSecret, setConfirmSecret] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const canUnlock = Boolean(lock.hasPasscode || (security.systemAuthEnabled && lock.systemAuth.available));
  const canUseSystemProof = Boolean(lock.hasPasscode && security.systemAuthEnabled && lock.systemAuth.available);

  const resetForm = () => {
    setEditingPasscode(false);
    setRemovingPasscode(false);
    setCurrentSecret("");
    setUseSystemProof(false);
    setNextSecret("");
    setConfirmSecret("");
    setFormError(null);
  };

  const [savePasscode, savingPasscode] = useAction(async () => {
    const check = validatePasscodeInput(kind, nextSecret);
    if (!check.ok) {
      setFormError(coreText(check.error));
      return;
    }
    if (nextSecret !== confirmSecret) {
      setFormError(t("security.lock.mismatch"));
      return;
    }
    if (lock.hasPasscode && !useSystemProof && !currentSecret) {
      setFormError(t("lock.invalid"));
      return;
    }
    const result = await call("security.setPasscode", {
      kind,
      secret: nextSecret,
      ...(lock.hasPasscode ? (useSystemProof ? { useSystemAuth: true } : { currentSecret }) : {}),
    });
    if (!result.ok) {
      setFormError(result.error ? coreText(result.error) : t("lock.invalid"));
      return;
    }
    push("success", t("security.lock.saved"));
    resetForm();
  });

  const [clearPasscode, clearingPasscode] = useAction(async () => {
    if (security.lockEnabled && security.stepUpAuth) {
      const ok = await confirmStepUp("disable-lock");
      if (!ok) return;
    }
    if (lock.hasPasscode && !useSystemProof && !currentSecret) {
      setFormError(t("lock.invalid"));
      return;
    }
    const result = await call("security.clearPasscode", useSystemProof ? { useSystemAuth: true } : { currentSecret });
    if (!result.ok) {
      setFormError(result.error ? coreText(result.error) : t("lock.invalid"));
      return;
    }
    push("info", t("security.lock.removed"));
    resetForm();
  });

  const [lockNow, locking] = useAction(async () => {
    await call("security.lock", "manual");
  });

  const toggleLockEnabled = async (next: boolean) => {
    if (!next && security.lockEnabled) {
      const ok = await confirmStepUp("disable-lock");
      if (!ok) return;
    }
    if (next && !canUnlock) {
      setEditingPasscode(true);
      setRemovingPasscode(false);
      push("info", t("lock.notEnabledToast"), t("lock.notEnabledBody"));
      return;
    }
    await onPatch({ lockEnabled: next });
  };

  const toggleStepUp = async (next: boolean) => {
    if (!next && security.stepUpAuth) {
      const ok = await confirmStepUp("disable-lock");
      if (!ok) return;
    }
    await onPatch({ stepUpAuth: next });
  };

  const sysBadge = systemAvailabilityBadge(lock, t);
  const idleOptions = IDLE_LOCK_OPTIONS.map((minutes: IdleLockMinutes) => ({
    value: String(minutes),
    label: minutes === 0 ? t("security.lock.idleOff") : t("security.lock.idleMinutes", { minutes }),
  }));

  return (
    <div className="card vstack security-subcard" style={{ gap: 14 }}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <Lock size={15} className="accent-text" />
        <h3 className="grow">{t("security.lock.title")}</h3>
        <Chip tone={lock.hasPasscode ? "ok" : undefined}>
          {lock.hasPasscode && lock.passcodeKind
            ? t("security.lock.passcodeSet", { kind: t(`security.lock.kind.${lock.passcodeKind}`) })
            : t("security.lock.passcodeNone")}
        </Chip>
        <Button
          size="sm"
          icon={Lock}
          busy={locking}
          disabled={!security.lockEnabled || !canUnlock}
          kbd={shortcutKeys("app.lock")}
          onClick={() => void lockNow()}
        >
          {t("security.lock.lockNow")}
        </Button>
      </div>
      <p className="faint" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
        {t("security.lock.lead")}
      </p>

      <Field hint={t("security.lock.enableHint")}>
        <Toggle checked={security.lockEnabled} onChange={(next) => void toggleLockEnabled(next)} label={t("security.lock.enable")} />
      </Field>

      <div className="hstack wrap" style={{ gap: 8 }}>
        <Button
          size="sm"
          variant={lock.hasPasscode ? "default" : "primary"}
          icon={KeyRound}
          onClick={() => {
            setRemovingPasscode(false);
            setEditingPasscode((prev) => !prev);
            setFormError(null);
          }}
        >
          {lock.hasPasscode ? t("security.lock.changePasscode") : t("security.lock.setPasscode")}
        </Button>
        {lock.hasPasscode && (
          <Button
            size="sm"
            variant="ghost"
            icon={Trash2}
            onClick={() => {
              setEditingPasscode(false);
              setRemovingPasscode((prev) => !prev);
              setFormError(null);
            }}
          >
            {t("security.lock.removePasscode")}
          </Button>
        )}
      </div>

      {editingPasscode && (
        <form
          className="security-inline-box vstack"
          style={{ gap: 10 }}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void savePasscode();
          }}
        >
          <Segmented
            value={kind}
            options={[
              { value: "pin", label: t("security.lock.kind.pin") },
              { value: "passphrase", label: t("security.lock.kind.passphrase") },
            ]}
            onChange={(next) => {
              setKind(next);
              setNextSecret("");
              setConfirmSecret("");
              setFormError(null);
            }}
          />
          {lock.hasPasscode && (
            <>
              {canUseSystemProof && (
                <Toggle checked={useSystemProof} onChange={setUseSystemProof} label={t("security.lock.useSystemProof")} />
              )}
              {!useSystemProof && (
                <Field label={t("security.lock.currentSecret")}>
                  <Input
                    type="password"
                    autoComplete="off"
                    className="mono"
                    value={currentSecret}
                    onChange={(event) => {
                      setCurrentSecret(event.target.value);
                      if (formError) setFormError(null);
                    }}
                  />
                </Field>
              )}
            </>
          )}
          <div className="form-grid">
            <Field label={t(kind === "pin" ? "security.lock.newPin" : "security.lock.newPassphrase")}>
              <Input
                type="password"
                inputMode={kind === "pin" ? "numeric" : "text"}
                autoComplete="new-password"
                className="mono"
                value={nextSecret}
                onChange={(event) => {
                  const val = kind === "pin" ? event.target.value.replace(/\D/g, "").slice(0, 12) : event.target.value;
                  setNextSecret(val);
                  if (formError) setFormError(null);
                }}
              />
            </Field>
            <Field label={t("security.lock.confirmSecret")}>
              <Input
                type="password"
                inputMode={kind === "pin" ? "numeric" : "text"}
                autoComplete="new-password"
                className="mono"
                value={confirmSecret}
                onChange={(event) => {
                  const val = kind === "pin" ? event.target.value.replace(/\D/g, "").slice(0, 12) : event.target.value;
                  setConfirmSecret(val);
                  if (formError) setFormError(null);
                }}
              />
            </Field>
          </div>
          {formError && <span className="field-error">{formError}</span>}
          <div className="hstack" style={{ gap: 8 }}>
            <Button type="submit" size="sm" variant="primary" busy={savingPasscode} disabled={!nextSecret || !confirmSecret}>
              {t("security.lock.savePasscode")}
            </Button>
            <Button size="sm" variant="ghost" onClick={resetForm}>
              {t("common.cancel")}
            </Button>
          </div>
        </form>
      )}

      {removingPasscode && (
        <form
          className="security-inline-box vstack"
          style={{ gap: 10 }}
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            void clearPasscode();
          }}
        >
          {canUseSystemProof && (
            <Toggle checked={useSystemProof} onChange={setUseSystemProof} label={t("security.lock.useSystemProof")} />
          )}
          {!useSystemProof && (
            <Field label={t("security.lock.currentSecret")}>
              <Input
                type="password"
                autoComplete="off"
                className="mono"
                value={currentSecret}
                onChange={(event) => {
                  setCurrentSecret(event.target.value);
                  if (formError) setFormError(null);
                }}
              />
            </Field>
          )}
          {formError && <span className="field-error">{formError}</span>}
          <div className="hstack" style={{ gap: 8 }}>
            <Button type="submit" size="sm" variant="danger" busy={clearingPasscode} disabled={!useSystemProof && !currentSecret}>
              {t("security.lock.removePasscode")}
            </Button>
            <Button size="sm" variant="ghost" onClick={resetForm}>
              {t("common.cancel")}
            </Button>
          </div>
        </form>
      )}

      <div className="security-divider" />

      <Field
        hint={lock.systemAuth.reason ? `${t("security.lock.systemAuthHint")} ${lock.systemAuth.reason}` : t("security.lock.systemAuthHint")}
      >
        <div className="hstack wrap" style={{ gap: 8 }}>
          <Toggle
            checked={security.systemAuthEnabled}
            disabled={!lock.systemAuth.available}
            onChange={(systemAuthEnabled) => void onPatch({ systemAuthEnabled })}
            label={t("security.lock.systemAuth")}
          />
          <Chip tone={sysBadge.tone} icon={lock.systemAuth.fingerprint ? Fingerprint : KeyRound}>
            {sysBadge.text}
          </Chip>
        </div>
      </Field>

      <div className="security-divider" />

      <div className="vstack" style={{ gap: 10 }}>
        <span className="field-label">{t("security.lock.triggers")}</span>
        <Field hint={t("security.lock.onLaunchHint")}>
          <Toggle
            checked={security.lockOnLaunch}
            disabled={!security.lockEnabled}
            onChange={(lockOnLaunch) => void onPatch({ lockOnLaunch })}
            label={t("security.lock.onLaunch")}
          />
        </Field>
        <Toggle
          checked={security.lockOnCloseToTray}
          disabled={!security.lockEnabled}
          onChange={(lockOnCloseToTray) => void onPatch({ lockOnCloseToTray })}
          label={t("security.lock.onCloseToTray")}
        />
        <Toggle
          checked={security.lockOnSystemLock}
          disabled={!security.lockEnabled}
          onChange={(lockOnSystemLock) => void onPatch({ lockOnSystemLock })}
          label={t("security.lock.onSystemLock")}
        />
        <Field label={t("security.lock.idle")}>
          <Segmented
            value={String(security.idleLockMinutes)}
            disabled={!security.lockEnabled}
            options={idleOptions}
            onChange={(value) => void onPatch({ idleLockMinutes: Number(value) as IdleLockMinutes })}
          />
        </Field>
      </div>

      <div className="security-divider" />

      <div className="vstack" style={{ gap: 10 }}>
        <span className="field-label">{t("security.lock.backgroundTitle")}</span>
        <Field hint={t("security.lock.pauseRemoteHint")}>
          <Toggle
            checked={security.pauseRemoteWhenLocked}
            disabled={!security.lockEnabled}
            onChange={(pauseRemoteWhenLocked) => void onPatch({ pauseRemoteWhenLocked })}
            label={t("security.lock.pauseRemote")}
          />
        </Field>
        <Field hint={t("security.lock.redactNotifyHint")}>
          <Toggle
            checked={security.redactNotificationsWhenLocked}
            disabled={!security.lockEnabled}
            onChange={(redactNotificationsWhenLocked) => void onPatch({ redactNotificationsWhenLocked })}
            label={t("security.lock.redactNotify")}
          />
        </Field>
      </div>

      <div className="security-divider" />

      <div className="vstack" style={{ gap: 10 }}>
        <div className="hstack" style={{ gap: 6 }}>
          <ShieldCheck size={14} className="accent-text" />
          <span className="field-label">{t("security.stepUp.title")}</span>
        </div>
        <Field hint={security.lockEnabled ? t("security.stepUp.hint") : t("security.stepUp.needsLock")}>
          <Toggle
            checked={security.lockEnabled && security.stepUpAuth}
            disabled={!security.lockEnabled}
            onChange={(next) => void toggleStepUp(next)}
            label={t("security.stepUp.enable")}
          />
        </Field>
        <div className="security-stepup-list">
          <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>
            {t("security.stepUp.protects")}
          </span>
          <ul className="orch-risk-list" style={{ marginTop: 4 }}>
            {STEP_UP_ACTIONS.map((action) => (
              <li key={action}>{t(STEP_UP_ACTION_KEY[action])}</li>
            ))}
          </ul>
        </div>
        {!security.lockEnabled && !lock.hasPasscode && (
          <Notice>{t("security.stepUp.needsLock")}</Notice>
        )}
      </div>
    </div>
  );
}
