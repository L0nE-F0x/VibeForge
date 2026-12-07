import { AlertTriangle, ChevronDown, ChevronRight, Eye, EyeOff, Fingerprint, KeyRound, Lock, ShieldAlert, Unlock } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import type { AuthResult, LockdownResult, LockReason, LockState } from "../../shared/api.js";
import { call } from "../api.js";
import { coreText } from "../core-text.js";
import { applyLanguageSetting, useT, type Key } from "../i18n/index.js";
import { PixelField } from "./Pixel.js";
import { Button, Input, Logo } from "./ui.js";

const REASON_KEY: Record<LockReason, Key> = {
  launch: "lock.reason.launch",
  "tray-wake": "lock.reason.tray-wake",
  "close-to-tray": "lock.reason.close-to-tray",
  idle: "lock.reason.idle",
  "system-lock": "lock.reason.system-lock",
  suspend: "lock.reason.suspend",
  manual: "lock.reason.manual",
  lockdown: "lock.reason.lockdown",
};

const RECOVERY_CMD = "rm ~/.config/vibeforge/security-auth.json";

export interface LockScreenProps {
  state: LockState;
  onUnlock?: (secret: string) => Promise<AuthResult>;
  onUnlockSystem?: () => Promise<AuthResult>;
  onUnlocked?: () => void;
  /** Emergency Lockdown without unlocking: it only switches things off, so it asks for no passcode. */
  onLockdown?: () => Promise<LockdownResult>;
}

/**
 * Full-window, theme-native App Lock screen mounted in place of `<Shell />` whenever the main
 * process reports locked. Renders zero workspace, run, chat, or path DOM underneath.
 */
export function LockScreen({
  state,
  onUnlock = (secret) => call("security.unlock", secret),
  onUnlockSystem = () => call("security.unlockSystem"),
  onUnlocked,
  onLockdown = () => call("security.lockdown", {}),
}: LockScreenProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  const [secret, setSecret] = useState("");
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [systemBusy, setSystemBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shaking, setShaking] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);
  const [lockdownOpen, setLockdownOpen] = useState(false);
  const [lockdownBusy, setLockdownBusy] = useState(false);
  const [lockdownSaid, setLockdownSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState<number>(() => (state.cooldownMs > 0 ? Date.now() + state.cooldownMs : 0));
  const [remainingMs, setRemainingMs] = useState<number>(state.cooldownMs > 0 ? state.cooldownMs : 0);

  useEffect(() => {
    if (state.language) applyLanguageSetting(state.language);
  }, [state.language]);

  useEffect(() => {
    if (state.cooldownMs > 0) {
      const next = Date.now() + state.cooldownMs;
      setCooldownUntil((prev) => Math.max(prev, next));
      setRemainingMs((prev) => Math.max(prev, state.cooldownMs));
    }
  }, [state.cooldownMs]);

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

  useEffect(() => {
    if (state.hasPasscode && remainingMs === 0) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [state.hasPasscode, remainingMs]);

  const triggerShake = () => {
    setShaking(false);
    window.requestAnimationFrame(() => setShaking(true));
    window.setTimeout(() => setShaking(false), 400);
  };

  const applyFailure = (result: AuthResult) => {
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
      const result = await onUnlock(secret);
      if (result.ok) {
        onUnlocked?.();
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

  const unlockWithSystem = async () => {
    if (busy || systemBusy) return;
    setSystemBusy(true);
    setError(null);
    try {
      const result = await onUnlockSystem();
      if (result.ok) onUnlocked?.();
      else applyFailure(result);
    } catch {
      setError(t("lock.systemFailed"));
      triggerShake();
    } finally {
      setSystemBusy(false);
    }
  };

  const lockDown = async () => {
    if (lockdownBusy) return;
    setLockdownBusy(true);
    try {
      const result = await onLockdown();
      setLockdownSaid(result.failed.length ? { ok: false, text: t("security.lockdown.partial") } : { ok: true, text: t("security.lockdown.done") });
      setLockdownOpen(false);
    } catch {
      setLockdownSaid({ ok: false, text: t("security.lockdown.partial") });
    } finally {
      setLockdownBusy(false);
    }
  };

  const isPin = state.passcodeKind === "pin";
  const canSystemAuth = Boolean(state.systemAuthAllowed && state.systemAuth.available);
  const cooldownSeconds = Math.ceil(remainingMs / 1000);
  const inCooldown = cooldownSeconds > 0;
  const reasonLabel = state.reason ? t(REASON_KEY[state.reason]) : null;
  const isLockdown = state.reason === "lockdown";

  return (
    <div className="lock-screen" role="main" aria-label={t("lock.title")}>
      <PixelField className="lock-backdrop" cols={46} rows={24} cell={18} size={6} from="right" />
      <div className={`lock-card${shaking ? " is-shaking" : ""}${isLockdown ? " is-lockdown" : ""}`}>
        <div className="lock-head">
          <div className="lock-brand">
            <span className="lock-logo-frame">
              <Logo size={26} />
            </span>
            <span className={`lock-badge${isLockdown ? " bad" : ""}`} aria-hidden>
              {isLockdown ? <ShieldAlert size={13} /> : <Lock size={13} />}
            </span>
          </div>
          <h1 className="lock-title">{t("lock.title")}</h1>
          {reasonLabel && <p className={`lock-reason${isLockdown ? " is-lockdown" : ""}`}>{reasonLabel}</p>}
        </div>

        {state.hasPasscode && (
          <form className="lock-form" onSubmit={(event) => void submit(event)}>
            <label className="field-label" htmlFor="vf-lock-secret">
              {t(isPin ? "lock.pinLabel" : "lock.passphraseLabel")}
            </label>
            <div className="lock-input-row">
              <Input
                ref={inputRef}
                id="vf-lock-secret"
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

            <Button
              type="submit"
              variant="primary"
              size="lg"
              icon={Unlock}
              busy={busy}
              disabled={!secret || systemBusy || inCooldown}
              className="lock-submit"
            >
              {busy ? t("lock.verifying") : t("lock.unlock")}
            </Button>
          </form>
        )}

        {canSystemAuth && (
          <div className="lock-system">
            {!state.hasPasscode && error && (
              <div className="lock-error" role="alert">
                <AlertTriangle size={13} />
                <span>{error}</span>
              </div>
            )}
            <Button
              variant={state.hasPasscode ? "default" : "primary"}
              size="lg"
              icon={state.systemAuth.fingerprint ? Fingerprint : KeyRound}
              busy={systemBusy}
              disabled={busy}
              className="lock-submit"
              onClick={() => void unlockWithSystem()}
            >
              {systemBusy
                ? t("lock.verifying")
                : t(state.systemAuth.fingerprint ? "lock.unlockFingerprint" : "lock.unlockSystem")}
            </Button>
          </div>
        )}

        {(state.runningCount > 0 || state.remotePaused) && (
          <div className="lock-status">
            {state.runningCount > 0 && (
              <div className="lock-status-row">
                <span className="dot running" aria-hidden />
                <span>{t.count("lock.running", state.runningCount)}</span>
              </div>
            )}
            {state.remotePaused && (
              <div className="lock-status-row muted">
                <span className="dot stopped" aria-hidden />
                <span>{t("lock.remotePaused")}</span>
              </div>
            )}
          </div>
        )}

        <div className="lock-recovery">
          <button
            type="button"
            className="lock-recovery-toggle"
            aria-expanded={lockdownOpen}
            onClick={() => setLockdownOpen((prev) => !prev)}
          >
            {lockdownOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t("security.lockdown.button")}</span>
          </button>
          {lockdownSaid && !lockdownOpen && (
            <div className={lockdownSaid.ok ? "lock-status-row" : "lock-error"} role="status">
              {lockdownSaid.ok ? <ShieldAlert size={13} /> : <AlertTriangle size={13} />}
              <span>{lockdownSaid.text}</span>
            </div>
          )}
          {lockdownOpen && (
            <div className="lock-recovery-body">
              <p>{t("security.lockdown.confirmBody")}</p>
              <p>{t("lock.lockdownNote")}</p>
              <Button variant="danger" size="sm" icon={ShieldAlert} busy={lockdownBusy} onClick={() => void lockDown()}>
                {t("security.lockdown.confirm")}
              </Button>
            </div>
          )}
        </div>

        <div className="lock-recovery">
          <button
            type="button"
            className="lock-recovery-toggle"
            aria-expanded={recoveryOpen}
            onClick={() => setRecoveryOpen((prev) => !prev)}
          >
            {recoveryOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            <span>{t("lock.recoveryToggle")}</span>
          </button>
          {recoveryOpen && (
            <div className="lock-recovery-body">
              {canSystemAuth && <p>{t("lock.recoverySystem")}</p>}
              <p>{t("lock.recoveryLocal")}</p>
              <code className="lock-recovery-cmd selectable mono">{RECOVERY_CMD}</code>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
