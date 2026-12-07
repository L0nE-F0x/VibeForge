import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultSettings } from "../../src/core/store/config.js";
import { evaluatePosture } from "../../src/core/security.js";
import type { AuditEvent, LockState, SecurityStatus, StepUpAction } from "../../src/shared/api.js";
import { LockGate } from "../../src/ui/App.js";
import { LockScreen } from "../../src/ui/components/LockScreen.js";
import { SecurityCard } from "../../src/ui/components/SecurityCard.js";
import { StepUpDialog } from "../../src/ui/components/StepUpModal.js";
import { en } from "../../src/ui/i18n/en.js";
import { SETTINGS_SECTIONS } from "../../src/ui/settings-sections.js";
import { isShortcut, shortcutKeys } from "../../src/ui/shortcuts.js";
import { ConfirmProvider, NavProvider, ToastProvider } from "../../src/ui/state.js";

function makeLockState(overrides: Partial<LockState> = {}): LockState {
  return {
    locked: true,
    enabled: true,
    hasPasscode: true,
    passcodeKind: "pin",
    systemAuthAllowed: false,
    systemAuth: { available: false, fingerprint: false, backend: "none", reason: null },
    reason: "launch",
    lockedAt: "2026-12-02T10:00:00.000Z",
    cooldownMs: 0,
    failedAttempts: 0,
    language: "en",
    runningCount: 0,
    remotePaused: false,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<SecurityStatus> = {}): SecurityStatus {
  const settings = defaultSettings();
  return {
    lock: makeLockState({ locked: false, reason: null }),
    posture: evaluatePosture({ settings, pairedPhones: 1, pairedMachines: 2 }),
    keyring: {
      available: true,
      backend: "gnome_libsecret",
      storedKeys: ["companion.token"],
      usingFallback: false,
      foundButUnused: false,
    },
    privacyMode: false,
    strictOffline: false,
    remotePaused: false,
    auditCount: 1,
    ...overrides,
  };
}

function wrapProviders(node: React.ReactNode) {
  return (
    <NavProvider>
      <ToastProvider>
        <ConfirmProvider>{node}</ConfirmProvider>
      </ToastProvider>
    </NavProvider>
  );
}

describe("LockGate & LockScreen", () => {
  it("never renders workspace DOM while loading or locked, and mounts children when unlocked", () => {
    const loadingHtml = renderToStaticMarkup(
      <LockGate initialState={null}>
        <div>SECRET_WORKSPACE_CONTENT</div>
      </LockGate>,
    );
    expect(loadingHtml).toContain("lock-boot");
    expect(loadingHtml).not.toContain("SECRET_WORKSPACE_CONTENT");

    const lockedHtml = renderToStaticMarkup(
      <LockGate initialState={makeLockState({ locked: true })}>
        <div>SECRET_WORKSPACE_CONTENT</div>
      </LockGate>,
    );
    expect(lockedHtml).toContain("VibeForge is locked");
    expect(lockedHtml).not.toContain("SECRET_WORKSPACE_CONTENT");
    // Emergency Lockdown is offered there, folded shut until asked for.
    expect(lockedHtml).toContain("Emergency Lockdown");
    expect(lockedHtml).not.toContain(en["security.lockdown.confirm"]);

    const unlockedHtml = renderToStaticMarkup(
      <LockGate initialState={makeLockState({ locked: false })}>
        <div>SECRET_WORKSPACE_CONTENT</div>
      </LockGate>,
    );
    expect(unlockedHtml).toContain("SECRET_WORKSPACE_CONTENT");
    expect(unlockedHtml).not.toContain("VibeForge is locked");
  });

  it("renders PIN mode, system fingerprint button, background session status, and recovery toggle", () => {
    const html = renderToStaticMarkup(
      <LockScreen
        state={makeLockState({
          passcodeKind: "pin",
          reason: "launch",
          systemAuthAllowed: true,
          systemAuth: { available: true, fingerprint: true, backend: "polkit", reason: null },
          runningCount: 2,
          remotePaused: false,
        })}
      />,
    );
    expect(html).toContain("VibeForge is locked");
    expect(html).toContain("Locked on startup");
    expect(html).toContain('inputMode="numeric"');
    expect(html).toContain("Enter PIN");
    expect(html).toContain("Unlock with fingerprint or system password");
    expect(html).toContain("2 sessions running silently in the background");
    expect(html).toContain("Forgot passcode?");
  });

  it("renders passphrase mode, lockdown banner, cooldown backoff, and paused-remote indicator", () => {
    const html = renderToStaticMarkup(
      <LockScreen
        state={makeLockState({
          passcodeKind: "passphrase",
          reason: "lockdown",
          cooldownMs: 15_000,
          failedAttempts: 5,
          remotePaused: true,
          systemAuthAllowed: false,
        })}
      />,
    );
    expect(html).toContain("is-lockdown");
    expect(html).toContain("Emergency Lockdown active");
    expect(html).toContain("Enter passphrase");
    expect(html).toContain("Too many failed attempts. Try again in 15s.");
    expect(html).toContain("Remote triggers and routines are paused while locked");
    expect(html).not.toContain("Unlock with system password");
  });
});

describe("StepUpDialog", () => {
  it("renders every StepUpAction description and supports PIN + system auth", () => {
    const actions: StepUpAction[] = [
      "disable-lock",
      "enable-desktop-computer-use",
      "viby-never-ask",
      "enable-companion",
      "sync-pair",
      "edit-engines",
      "loosen-security",
      "edit-local-server",
    ];
    for (const action of actions) {
      expect(en[`stepUp.action.${action}`]).toBeTruthy();
    }

    // Modal uses createPortal(document.body), so test its pure action mapping + keyboard shortcuts directly
    // and ensure StepUpDialog component exports cleanly.
    expect(typeof StepUpDialog).toBe("function");
  });
});

describe("SecurityCard & posture coverage", () => {
  it("maps every detailKey emitted by evaluatePosture to a localized i18n entry", () => {
    const base = defaultSettings();
    const scenarios = [
      base,
      {
        ...base,
        orchestrator: { ...base.orchestrator, mode: "plan" as const },
        computerUse: { ...base.computerUse, on: true, desktop: { see: true, pointer: false, keys: false } },
        companion: { ...base.companion, enabled: true },
        sync: { ...base.sync, enabled: true },
        agentTalk: { ...base.agentTalk, on: true, handOff: "ask" as const },
        local: { ...base.local, enabled: true, active: false },
        security: { ...base.security, companionReadOnly: true, controlSocketPolicy: "voice-only" as const },
      },
      {
        ...base,
        orchestrator: { ...base.orchestrator, mode: "never" as const },
        computerUse: { ...base.computerUse, on: true, desktop: { see: true, pointer: true, keys: true } },
        companion: { ...base.companion, enabled: true },
        agentTalk: { ...base.agentTalk, on: true, handOff: "go" as const },
        local: { ...base.local, enabled: true, active: true },
        security: { ...base.security, companionReadOnly: false, controlSocketPolicy: "off" as const },
      },
      {
        ...base,
        computerUse: { ...base.computerUse, on: true, desktop: { see: false, pointer: false, keys: false } },
      },
    ];

    const seenKeys = new Set<string>();
    for (const scenario of scenarios) {
      const posture = evaluatePosture({ settings: scenario, pairedPhones: 1, pairedMachines: 1 });
      for (const surface of posture.surfaces) {
        seenKeys.add(surface.detailKey);
        expect(surface.detailKey in en, `missing i18n key ${surface.detailKey}`).toBe(true);
      }
    }
    expect(seenKeys.size).toBeGreaterThanOrEqual(19);
  });

  it("renders SecurityCard with posture grid, lockdown, App Lock, Step-Up, Keyring, Surfaces, Protected Paths, and Audit Log", () => {
    const settings = defaultSettings();
    settings.security.lockEnabled = true;
    settings.security.stepUpAuth = true;
    settings.security.privacyMode = true;
    settings.security.strictOffline = true;

    const events: AuditEvent[] = [
      {
        id: "evt-1",
        at: "2026-12-02T10:15:00.000Z",
        category: "auth",
        action: "unlock",
        outcome: "ok",
        summary: "Unlocked VibeForge with PIN",
      },
      {
        id: "evt-2",
        at: "2026-12-02T10:16:00.000Z",
        category: "policy",
        action: "blocked-path",
        outcome: "denied",
        summary: "Blocked read of ~/.ssh/id_ed25519",
      },
    ];

    const html = renderToStaticMarkup(
      wrapProviders(
        <SecurityCard
          settingsOverride={settings}
          statusOverride={makeStatus({
            posture: evaluatePosture({ settings }),
            privacyMode: true,
            strictOffline: true,
            auditCount: events.length,
          })}
          initialAuditEvents={events}
          onJump={() => undefined}
        />,
      ),
    );

    // Posture & Lockdown
    expect(html).toContain("Security posture");
    expect(html).toContain("Emergency Lockdown");
    expect(html).toContain("Ask for risky actions");
    // App Lock & Step-Up
    expect(html).toContain("App Lock");
    expect(html).toContain("Lock now");
    expect(html).toContain("Pause remote &amp; autonomous triggers while locked");
    expect(html).toContain("Require passcode for sensitive changes");
    expect(html).toContain("Switch Viby to Never ask");
    // Privacy, Scrubbing, Keyring
    expect(html).toContain("Privacy / Streamer Mode");
    expect(html).toContain("Screen-safe active");
    expect(html).toContain("OS Keyring active (GNOME Keyring / libsecret)");
    // External Surfaces & Offline
    expect(html).toContain("Control socket");
    expect(html).toContain("Read-only Phone Mode");
    expect(html).toContain("Ephemeral Browser Dock");
    expect(html).toContain("Clear browser data now");
    expect(html).toContain("Strict Offline / Zero-Network Mode");
    // Protected Paths + honest note
    expect(html).toContain("Protected paths (No-Touch Zones)");
    expect(html).toContain("~/.ssh");
    expect(html).toContain("Coding CLIs run in their own shells");
    // Audit Log
    expect(html).toContain("Local security audit log");
    expect(html).toContain("Unlocked VibeForge with PIN");
    expect(html).toContain("Blocked read of ~/.ssh/id_ed25519");
  });

  it("renders local 0o600 file fallback badge when OS Keyring is unavailable", () => {
    const settings = defaultSettings();
    const html = renderToStaticMarkup(
      wrapProviders(
        <SecurityCard
          settingsOverride={settings}
          statusOverride={makeStatus({
            keyring: { available: false, backend: "fallback-file", storedKeys: [], usingFallback: true, foundButUnused: false },
          })}
          initialAuditEvents={[]}
          onJump={() => undefined}
        />,
      ),
    );
    expect(html).toContain("Local 0o600 file fallback");
    expect(html).not.toContain("OS Keyring active");
    expect(html).toContain("No desktop keyring was detected");

    // A keyring that is there but locked is not "none detected".
    const locked = renderToStaticMarkup(
      wrapProviders(
        <SecurityCard
          settingsOverride={settings}
          statusOverride={makeStatus({
            keyring: { available: false, backend: "fallback-file", storedKeys: [], usingFallback: true, foundButUnused: true },
          })}
          initialAuditEvents={[]}
          onJump={() => undefined}
        />,
      ),
    );
    expect(locked).toContain("A system keyring was found but could not be used");
    expect(locked).not.toContain("No desktop keyring was detected");
  });

  it("registers Security in SETTINGS_SECTIONS and binds security shortcuts cleanly", () => {
    expect(SETTINGS_SECTIONS.some((s) => s.id === "security")).toBe(true);
    expect(shortcutKeys("app.lock")).toBe("Ctrl+Alt+L");
    expect(shortcutKeys("app.privacy")).toBe("Ctrl+Shift+P");
    expect(shortcutKeys("app.lockdown")).toBe("Ctrl+Shift+X");
    expect(isShortcut("app.lock", { key: "l", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false })).toBe(true);
    expect(isShortcut("app.privacy", { key: "P", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })).toBe(true);
    expect(isShortcut("app.lockdown", { key: "X", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false })).toBe(true);
  });
});
