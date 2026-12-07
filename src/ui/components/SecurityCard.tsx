import type { AuditEvent, SecuritySettings, SecurityStatus, Settings } from "../../shared/api.js";
import { loosensSecurity } from "../../shared/step-up.js";
import { call, useSecurityStatus, useSettings } from "../api.js";
import { useT } from "../i18n/index.js";
import { useAction, useNav } from "../state.js";
import { useStepUp } from "../step-up.js";
import { AppLockPanel } from "./security/AppLockPanel.js";
import { AuditLogPanel } from "./security/AuditLogPanel.js";
import { PosturePanel } from "./security/PosturePanel.js";
import { ProtectedPathsPanel } from "./security/ProtectedPathsPanel.js";
import { SurfacesPanel } from "./security/SurfacesPanel.js";

const FALLBACK_STATUS: SecurityStatus = {
  lock: {
    locked: false,
    enabled: false,
    hasPasscode: false,
    passcodeKind: null,
    systemAuthAllowed: false,
    systemAuth: { available: false, fingerprint: false, backend: "none", reason: null },
    reason: null,
    lockedAt: null,
    cooldownMs: 0,
    failedAttempts: 0,
    language: "system",
    runningCount: 0,
    remotePaused: false,
  },
  posture: {
    overall: "safe",
    lockdownActive: false,
    surfaces: [],
  },
  keyring: {
    available: false,
    backend: "fallback-file",
    storedKeys: [],
    usingFallback: true,
    foundButUnused: false,
  },
  privacyMode: false,
  strictOffline: false,
  remotePaused: false,
  auditCount: 0,
};

export interface SecurityCardProps {
  onJump?: (section: string) => void;
  /** Optional overrides for SSR/unit testing. */
  settingsOverride?: Settings;
  statusOverride?: SecurityStatus;
  initialAuditEvents?: AuditEvent[];
}

/**
 * Settings → Security & privacy: Posture overview + Emergency Lockdown, App Lock & Step-Up Auth,
 * Privacy / Streamer Mode, Secret Scrubbing, OS Keyring badge, External Surfaces & Strict Offline,
 * Protected Paths (No-Touch Zones), and Local Security Audit Log.
 */
export function SecurityCard({ onJump, settingsOverride, statusOverride, initialAuditEvents }: SecurityCardProps) {
  const t = useT();
  const { go } = useNav();
  const liveSettings = useSettings().data;
  const liveStatus = useSecurityStatus().data;
  const settings = settingsOverride ?? liveSettings;
  const status = statusOverride ?? liveStatus ?? FALLBACK_STATUS;

  const { confirmStepUp } = useStepUp();
  const [save] = useAction(async (patch: Partial<SecuritySettings>) => {
    // Step-Up Auth asks first when a change loosens something (a trigger off, a protection off, a path removed).
    if (settings && loosensSecurity(patch, settings.security) && !(await confirmStepUp("loosen-security"))) return undefined;
    return call("settings.save", { security: patch });
  }, t("settings.saveFailed"));

  if (!settings) return null;

  const jump = (section: string) => {
    if (section === "security" && typeof document !== "undefined") {
      const target = document.getElementById("settings-security-surfaces");
      if (target) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
    }
    if (onJump) onJump(section);
    else go({ view: "settings", section });
  };

  return (
    <div className="vstack security-stack" style={{ gap: 12 }}>
      <PosturePanel posture={status.posture} onJump={jump} />
      <AppLockPanel security={settings.security} lock={status.lock} onPatch={save} />
      <SurfacesPanel security={settings.security} keyring={status.keyring} onPatch={save} />
      <ProtectedPathsPanel paths={settings.security.protectedPaths} onChange={(protectedPaths) => save({ protectedPaths })} />
      <AuditLogPanel initialEvents={initialAuditEvents} auditCount={status.auditCount} />
    </div>
  );
}
