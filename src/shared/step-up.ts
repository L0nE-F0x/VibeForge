import type { OrchestratorMode, Settings } from "../core/types.js";
import type { SettingsPatch } from "./api.js";
import type { ControlSocketPolicy, IdleLockMinutes, SecuritySettings, StepUpAction } from "./security.js";

// Which settings changes Step-Up Auth asks the passcode for. Pure and Node-free: the main process
// checks a save against it, Viby's settings steps are refused by it (Viby holds no passcode), and
// the window asks it what to confirm before it saves.

/** Viby's approval mode as the settings file keeps it, from any spelling a save may carry. */
export function normalizeApprovalMode(raw: unknown, fallback: OrchestratorMode): OrchestratorMode {
  const mode = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (mode === "plan" || mode === "ask") return "plan";
  if (mode === "never" || mode === "auto") return "never";
  if (mode === "go" || mode === "risky") return "go";
  return fallback;
}

/**
 * The switches that tighten when on: turning one off loosens. One table for Step-Up Auth, which asks
 * the passcode before a save turns one off, and for Viby's risk classifier (orchestrator-risk.ts),
 * where a settings step that turns one off waits for Go.
 */
export const TIGHT_WHEN_ON = [
  "lockOnLaunch",
  "lockOnCloseToTray",
  "lockOnSystemLock",
  "pauseRemoteWhenLocked",
  "redactNotificationsWhenLocked",
  "companionPauseWhenLocked",
  "companionReadOnly",
  "companionCodeExpires",
  "dockLocalhostOnly",
  "dockEphemeral",
  "strictOffline",
  "secretScrubbing",
  "privacyMode",
] as const satisfies readonly (keyof SecuritySettings)[];

/** The control socket's settings, from the most closed to the most open. */
export const CONTROL_SOCKET_ORDER: Readonly<Record<ControlSocketPolicy, number>> = { off: 0, "voice-only": 1, full: 2 };

/** Whether the control socket would let more in than it does now: Off → Voice only → Full. */
export function controlSocketLoosened(next: ControlSocketPolicy | undefined, current: ControlSocketPolicy): boolean {
  return next !== undefined && CONTROL_SOCKET_ORDER[next] > CONTROL_SOCKET_ORDER[current];
}

/** Whether the idle lock waits longer than before, or no longer locks at all. */
function idleLockLoosened(next: IdleLockMinutes | undefined, current: IdleLockMinutes): boolean {
  if (next === undefined || next === current || current === 0) return false;
  return next === 0 || next > current;
}

/** Whether a patch to Security & privacy makes anything looser than it is now. */
export function loosensSecurity(patch: Partial<SecuritySettings>, current: SecuritySettings): boolean {
  if (TIGHT_WHEN_ON.some((key) => patch[key] === false && current[key])) return true;
  // After Emergency Lockdown turns it off, opening it again is a loosening like any other.
  if (controlSocketLoosened(patch.controlSocketPolicy, current.controlSocketPolicy)) return true;
  if (idleLockLoosened(patch.idleLockMinutes, current.idleLockMinutes)) return true;
  // One more way to unlock.
  if (patch.systemAuthEnabled === true && !current.systemAuthEnabled) return true;
  if (Array.isArray(patch.protectedPaths)) {
    const kept = new Set(patch.protectedPaths.map((item) => String(item).trim()));
    if (current.protectedPaths.some((item) => !kept.has(item.trim()))) return true;
  }
  return false;
}

/**
 * Every Step-Up action one settings save needs, given the settings now. A save that sets Viby to
 * Never ask and turns Phone on names both, so all are confirmed before any is spent.
 */
export function stepUpActionsForPatch(patch: SettingsPatch, current: Settings): Set<StepUpAction> {
  const required = new Set<StepUpAction>();
  if (patch.security) {
    if (patch.security.lockEnabled === false && current.security.lockEnabled) required.add("disable-lock");
    if (patch.security.stepUpAuth === false && current.security.stepUpAuth) required.add("disable-lock");
    if (loosensSecurity(patch.security, current.security)) required.add("loosen-security");
  }
  if (patch.orchestrator && patch.orchestrator.mode !== undefined) {
    // Normalised first, as the save will: "auto" and "NEVER" are Never ask too.
    const next = normalizeApprovalMode(patch.orchestrator.mode, current.orchestrator.mode);
    if (next === "never" && current.orchestrator.mode !== "never") required.add("viby-never-ask");
  }
  if (patch.orchestrator?.fullControl === true && !current.orchestrator.fullControl) {
    required.add("viby-full-control");
  }
  if (patch.orchestrator?.proactiveVoice?.autoListen === true && !current.orchestrator.proactiveVoice?.autoListen) {
    required.add("loosen-security");
  }
  if (patch.companion && patch.companion.enabled === true && !current.companion.enabled) {
    required.add("enable-companion");
  }
  // Remote Screen hands a paired phone the whole desktop: confirmed like turning the phone page on.
  if (patch.companion && patch.companion.screen === true && !current.companion.screen) {
    required.add("enable-companion");
  }
  if (patch.computerUse) {
    const nextOn = typeof patch.computerUse.on === "boolean" ? patch.computerUse.on : current.computerUse.on;
    const nextDesktop = patch.computerUse.desktop ?? current.computerUse.desktop;
    const curDesktop = current.computerUse.desktop;
    const curDesktopActive = current.computerUse.on && (curDesktop.see || curDesktop.pointer || curDesktop.keys);
    const nextDesktopActive = nextOn && (nextDesktop.see || nextDesktop.pointer || nextDesktop.keys);
    const expandedGrant =
      nextOn &&
      ((nextDesktop.see && !curDesktop.see) ||
        (nextDesktop.pointer && !curDesktop.pointer) ||
        (nextDesktop.keys && !curDesktop.keys));
    if ((!curDesktopActive && nextDesktopActive) || expandedGrant) {
      required.add("enable-desktop-computer-use");
    }
  }
  // What VibeForge runs to start a local model server: a program, its options, or a whole command line.
  const server = patch.local?.server;
  if (server) {
    const now = current.local.server;
    const changed = (["command", "program", "extraArgs"] as const).some((key) => typeof server[key] === "string" && server[key] !== now[key]);
    if (changed) required.add("edit-local-server");
  }
  return required;
}
