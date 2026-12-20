import { AlertTriangle, Eye, EyeOff, Fingerprint, KeyRound, ShieldCheck } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { LockState, StepUpAction, StepUpAuthResult } from "../../shared/api.js";
import { call } from "../api.js";
import { coreText } from "../core-text.js";
import { useT, type Key } from "../i18n/index.js";
import { useStepUpState } from "../step-up.js";
import { Button, Input, Modal } from "./ui.js";

export const STEP_UP_ACTION_KEY: Record<StepUpAction, Key> = {
  "disable-lock": "stepUp.action.disable-lock",
  "enable-desktop-computer-use": "stepUp.action.enable-desktop-computer-use",
  "viby-never-ask": "stepUp.action.viby-never-ask",
  "viby-full-control": "stepUp.action.viby-full-control",
  "enable-companion": "stepUp.action.enable-companion",
  "sync-pair": "stepUp.action.sync-pair",
  "edit-engines": "stepUp.action.edit-engines",
  "loosen-security": "stepUp.action.loosen-security",
  "edit-local-server": "stepUp.action.edit-local-server",
};

export interface StepUpDialogProps {
  action: StepUpAction;
  lockState: Pick<LockState, "hasPasscode" | "passcodeKind" | "systemAuthAllowed" | "systemAuth" | "cooldownMs">;
  onVerify: (proof: { kind: "passcode"; secret: string } | { kind: "system" }) => Promise<StepUpAuthResult>;
  onSuccess: () => void;
  onCancel: () => void;
}

/**
 * Reusable Step-Up authentication dialog body for confirming sensitive setting changes.
 */
export function StepUpDialog({ action, lockState, onVerify, onSuccess, onCancel }: StepUpDialogProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [systemBusy, setSystemBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shaking, setShaking] = useState(false);
  const [cooldownUntil, setCooldownUntil] = useState<number>(() => (lockState.cooldownMs > 0 ? Date.now() + lockState.cooldownMs : 0));
  const [remainingMs, setRemainingMs] = useState<number>(lockState.cooldownMs > 0 ? lockState.cooldownMs : 0);

  useEffect(() => {
    if (!cooldownUntil) {
      setRemainingMs(0);
      return;
    }
    const tick = () => {
      const left = Math.max(0, cooldownUntil - Date.now());
      setRemainingMs(left);
      if (left <= 0) setCooldownUntil(0);
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [cooldownUntil]);

  const triggerShake = () => {
    setShaking(false);
    window.requestAnimationFrame(() => setShaking(true));
    window.setTimeout(() => setShaking(false), 400);
  };

  const applyFailure = (result: StepUpAuthResult) => {
    if (result.cooldownMs && result.cooldownMs > 0) {
      setCooldownUntil(Date.now() + result.cooldownMs);
      setRemainingMs(result.cooldownMs);
    }
    if (result.reason === "cooldown") {
      setError(null);
    } else if (result.reason === "system-cancelled") {
      setError(t("lock.systemCancelled"));
    } else if (result.reason === "system-failed" || result.reason === "system-unavailable") {
      setError(result.error ? coreText(result.error) : t("lock.systemFailed"));
    } else if (result.failedAttempts && result.failedAttempts > 0) {
      setError(t.count("lock.invalidCount", result.failedAttempts));
    } else {
      setError(result.error ? coreText(result.error) : t("lock.invalid"));
    }
    triggerShake();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || systemBusy || remainingMs > 0 || !secret) return;
    setBusy(true);
    setError(null);
    try {
      const result = await onVerify({ kind: "passcode", secret });
      if (result.ok) {
        onSuccess();
      } else {
        setSecret("");
        applyFailure(result);
        window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 20);
      }
    } catch {
      setSecret("");
      setError(t("lock.invalid"));
      triggerShake();
    } finally {
      setBusy(false);
    }
  };

  const verifySystem = async () => {
    if (busy || systemBusy) return;
    setSystemBusy(true);
    setError(null);
    try {
      const result = await onVerify({ kind: "system" });
      if (result.ok) onSuccess();
      else applyFailure(result);
    } catch {
      setError(t("lock.systemFailed"));
      triggerShake();
    } finally {
      setSystemBusy(false);
    }
  };

  const isPin = lockState.passcodeKind === "pin";
  const canSystemAuth = Boolean(lockState.systemAuthAllowed && lockState.systemAuth.available);
  const cooldownSeconds = Math.ceil(remainingMs / 1000);
  const inCooldown = cooldownSeconds > 0;

  return (
    <Modal
      title={t("stepUp.title")}
      icon={ShieldCheck}
      onClose={onCancel}
      footer={
        <>
          <Button variant="ghost" onClick={onCancel}>
            {t("common.cancel")}
          </Button>
          {lockState.hasPasscode && (
            <Button
              variant="primary"
              icon={ShieldCheck}
              busy={busy}
              disabled={!secret || systemBusy || inCooldown}
              onClick={() => void submit({ preventDefault: () => undefined } as FormEvent)}
            >
              {busy ? t("lock.verifying") : t("stepUp.confirm")}
            </Button>
          )}
        </>
      }
    >
      <div className={`vstack step-up-body${shaking ? " is-shaking" : ""}`} style={{ gap: 12 }}>
        <p className="muted" style={{ margin: 0 }}>
          {t("stepUp.lead")}
        </p>
        <div className="step-up-action-box">
          <ShieldCheck size={14} className="accent-text" />
          <strong>{t(STEP_UP_ACTION_KEY[action])}</strong>
        </div>

        {lockState.hasPasscode && (
          <form className="vstack" style={{ gap: 8 }} onSubmit={(event) => void submit(event)}>
            <label className="field-label" htmlFor="vf-stepup-secret">
              {t(isPin ? "lock.pinLabel" : "lock.passphraseLabel")}
            </label>
            <div className="lock-input-row">
              <Input
                ref={inputRef}
                id="vf-stepup-secret"
                autoFocus
                type={isPin ? "password" : showSecret ? "text" : "password"}
                inputMode={isPin ? "numeric" : "text"}
                autoComplete="off"
                spellCheck={false}
                disabled={busy || systemBusy || inCooldown}
                invalid={Boolean(error)}
                className={isPin ? "lock-pin-input mono" : "mono"}
                placeholder={t(isPin ? "lock.pinPlaceholder" : "lock.passphrasePlaceholder")}
                value={secret}
                onChange={(event) => {
                  const next = isPin ? event.target.value.replace(/\D/g, "").slice(0, 12) : event.target.value;
                  setSecret(next);
                  if (error) setError(null);
                }}
              />
              {!isPin && (
                <Button
                  size="md"
                  variant="ghost"
                  icon={showSecret ? EyeOff : Eye}
                  tip={t(showSecret ? "lock.hidePassphrase" : "lock.showPassphrase")}
                  pressed={showSecret}
                  onClick={() => setShowSecret((prev) => !prev)}
                />
              )}
            </div>
          </form>
        )}

        {inCooldown ? (
          <div className="lock-error" role="alert">
            <AlertTriangle size={13} />
            <span>{t("lock.cooldown", { seconds: cooldownSeconds })}</span>
          </div>
        ) : error ? (
          <div className="lock-error" role="alert">
            <AlertTriangle size={13} />
            <span>{error}</span>
          </div>
        ) : null}

        {canSystemAuth && (
          <Button
            variant={lockState.hasPasscode ? "default" : "primary"}
            icon={lockState.systemAuth.fingerprint ? Fingerprint : KeyRound}
            busy={systemBusy}
            disabled={busy}
            onClick={() => void verifySystem()}
          >
            {systemBusy
              ? t("lock.verifying")
              : t(lockState.systemAuth.fingerprint ? "stepUp.useFingerprint" : "stepUp.useSystem")}
          </Button>
        )}
      </div>
    </Modal>
  );
}

const FALLBACK_LOCK_STATE: Pick<LockState, "hasPasscode" | "passcodeKind" | "systemAuthAllowed" | "systemAuth" | "cooldownMs"> = {
  hasPasscode: true,
  passcodeKind: "passphrase",
  systemAuthAllowed: false,
  systemAuth: { available: false, fingerprint: false, backend: "none", reason: null },
  cooldownMs: 0,
};

/** App-level mounted Step-Up Auth modal connected to `StepUpProvider`. */
export function StepUpModal() {
  const { request, settle } = useStepUpState();
  const [lockState, setLockState] = useState(FALLBACK_LOCK_STATE);

  useEffect(() => {
    if (!request) return;
    let cancelled = false;
    void call("security.lockState")
      .then((next) => {
        if (!cancelled) setLockState(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [request]);

  if (!request) return null;

  return (
    <StepUpDialog
      action={request.action}
      lockState={lockState}
      onVerify={(proof) => call("security.stepUp", request.action, proof)}
      onSuccess={() => settle(true)}
      onCancel={() => settle(false)}
    />
  );
}
