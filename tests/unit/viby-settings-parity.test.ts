import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  classifyStepRisk,
  formatSettingsRules,
  holdsForGo,
  inspectsSettings,
  orchestratorRules,
  resolveLocalReflex,
  resolveSettingsStep,
  settingsFingerprint,
  type OrchestratorStep,
  type PlanContext,
} from "../../src/core/orchestrator.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { defaultSettings } from "../../src/core/store/config.js";
import type { Settings } from "../../src/core/types.js";
import type { AuditEvent, SettingsPatch } from "../../src/shared/api.js";
import { parseDictateKeys } from "../../src/shared/dictation.js";
import { DEFAULT_PROTECTED_PATHS } from "../../src/shared/security.js";
import { SETTINGS_SECTIONS } from "../../src/ui/settings-sections.js";
import { setup } from "./fixtures/service-harness.js";

/**
 * Leaf objects that are stored as a single atomic value rather than nested sub-settings.
 */
const ATOMIC_LEAF_PATHS = new Set<string>(["voice.keys"]);

/**
 * Walks an object tree and returns every leaf dot-path.
 * Arrays and `ATOMIC_LEAF_PATHS` are treated as single leaf settings.
 */
function collectLeafPaths(obj: Record<string, unknown>, prefix = ""): string[] {
  const out: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const dot = prefix ? `${prefix}.${key}` : key;
    if (ATOMIC_LEAF_PATHS.has(dot) || Array.isArray(value) || value === null || typeof value !== "object") {
      out.push(dot);
    } else {
      out.push(...collectLeafPaths(value as Record<string, unknown>, dot));
    }
  }
  return out;
}

/**
 * Optional fields in `Settings` (absent from `defaultSettings()` until set) + host-backed settings
 * exposed in the Settings panel (`autostart`).
 */
const EXTRA_SETTINGS_PATHS = ["orchestrator.effort", "orchestrator.web.keys", "autostart"] as const;

interface ControllableSettingSpec {
  /** Canonical key documented in `orchestratorRules` and accepted by `resolveSettingsStep`. */
  key: string;
  /** Sample value passed as `prompt` (or `folder` when `useFolder` is set) to `resolveSettingsStep`. */
  sampleValue: string;
  /** Apply a distinct non-default value directly to the service for inspection parity testing. */
  seedForInspect: (svc: ReturnType<typeof setup>["svc"], setAutostart: (on: boolean) => void) => void;
  /** Expected pattern in Viby's `inspect "settings"` output after `seedForInspect`. */
  inspectExpect: RegExp;
  /** Verify the end-to-end Viby `settings` step actually persisted the change. */
  verifyApplied: (svc: ReturnType<typeof setup>["svc"], getAutostart: () => boolean) => boolean;
}

/**
 * Every user-changeable setting in the Settings panel MUST appear here with:
 * - canonical key documented in `orchestratorRules`
 * - working `resolveSettingsStep` + end-to-end `carryOutSettingsStep` persistence
 * - visible current value in Viby's `inspect "settings"` findings + `settingsFingerprint` reactivity
 */
const CONTROLLABLE_SETTINGS: Record<string, ControllableSettingSpec> = {
  // Appearance
  language: {
    key: "language",
    sampleValue: "de",
    seedForInspect: (svc) => svc.saveSettings({ language: "ja" }),
    inspectExpect: /\blanguage=ja\b/,
    verifyApplied: (svc) => svc.getSettings().language === "de",
  },
  theme: {
    key: "theme",
    sampleValue: "tokyo-night",
    seedForInspect: (svc) => svc.saveSettings({ theme: "catppuccin" }),
    inspectExpect: /\btheme=catppuccin\b/,
    verifyApplied: (svc) => svc.getSettings().theme === "tokyo-night",
  },
  terminalFontFamily: {
    key: "terminalFontFamily",
    sampleValue: "FiraCode Nerd Font",
    seedForInspect: (svc) => svc.saveSettings({ terminalFontFamily: "Cascadia Code" }),
    inspectExpect: /font="Cascadia Code"/,
    verifyApplied: (svc) => svc.getSettings().terminalFontFamily === "FiraCode Nerd Font",
  },
  terminalFontSize: {
    key: "terminalFontSize",
    sampleValue: "16",
    seedForInspect: (svc) => svc.saveSettings({ terminalFontSize: 18 }),
    inspectExpect: /18px/,
    verifyApplied: (svc) => svc.getSettings().terminalFontSize === 16,
  },
  terminalPassthrough: {
    key: "terminalPassthrough",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ terminalPassthrough: true }),
    inspectExpect: /\bterminalPassthrough=on\b/,
    verifyApplied: (svc) => svc.getSettings().terminalPassthrough === true,
  },
  terminalLocalLinkTarget: {
    key: "terminalLocalLinkTarget",
    sampleValue: "browser",
    seedForInspect: (svc) => svc.saveSettings({ terminalLocalLinkTarget: "system" }),
    inspectExpect: /\bterminalLocalLinkTarget=system\b/,
    verifyApplied: (svc) => svc.getSettings().terminalLocalLinkTarget === "browser",
  },
  terminalWebLinkTarget: {
    key: "terminalWebLinkTarget",
    sampleValue: "browser",
    seedForInspect: (svc) => svc.saveSettings({ terminalWebLinkTarget: "dock" }),
    inspectExpect: /\bterminalWebLinkTarget=dock\b/,
    verifyApplied: (svc) => svc.getSettings().terminalWebLinkTarget === "browser",
  },
  terminalFileLinkTarget: {
    key: "terminalFileLinkTarget",
    sampleValue: "folder",
    seedForInspect: (svc) => svc.saveSettings({ terminalFileLinkTarget: "system" }),
    inspectExpect: /\bterminalFileLinkTarget=system\b/,
    verifyApplied: (svc) => svc.getSettings().terminalFileLinkTarget === "folder",
  },
  terminalCtrlClickLinks: {
    key: "terminalCtrlClickLinks",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ terminalCtrlClickLinks: true }),
    inspectExpect: /\bterminalCtrlClickLinks=on\b/,
    verifyApplied: (svc) => svc.getSettings().terminalCtrlClickLinks === true,
  },
  zergMode: {
    key: "zergMode",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ zergMode: true }),
    inspectExpect: /\bzergMode=on\b/,
    verifyApplied: (svc) => svc.getSettings().zergMode === true,
  },

  // Security & privacy
  "security.privacyMode": {
    key: "streamerMode",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { privacyMode: true } }),
    inspectExpect: /\bstreamerMode=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.privacyMode === true,
  },
  "security.secretScrubbing": {
    key: "security.secretScrubbing",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ security: { secretScrubbing: false } }),
    inspectExpect: /\bsecretScrubbing=off\b/,
    verifyApplied: (svc) => svc.getSettings().security.secretScrubbing === false,
  },
  "security.controlSocketPolicy": {
    key: "security.controlSocketPolicy",
    sampleValue: "voice-only",
    seedForInspect: (svc) => svc.saveSettings({ security: { controlSocketPolicy: "off" } }),
    inspectExpect: /\bcontrolSocketPolicy=off\b/,
    verifyApplied: (svc) => svc.getSettings().security.controlSocketPolicy === "voice-only",
  },
  "security.companionReadOnly": {
    key: "security.companionReadOnly",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { companionReadOnly: true } }),
    inspectExpect: /\bcompanionReadOnly=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.companionReadOnly === true,
  },
  "security.companionPauseWhenLocked": {
    key: "security.companionPauseWhenLocked",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { companionPauseWhenLocked: true } }),
    inspectExpect: /\bcompanionPauseWhenLocked=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.companionPauseWhenLocked === true,
  },
  "security.dockEphemeral": {
    key: "security.dockEphemeral",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { dockEphemeral: true } }),
    inspectExpect: /\bdockEphemeral=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.dockEphemeral === true,
  },
  "security.dockLocalhostOnly": {
    key: "security.dockLocalhostOnly",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { dockLocalhostOnly: true } }),
    inspectExpect: /\bdockLocalhostOnly=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.dockLocalhostOnly === true,
  },
  "security.strictOffline": {
    key: "security.strictOffline",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { strictOffline: true } }),
    inspectExpect: /\bstrictOffline=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.strictOffline === true,
  },
  "security.protectedPaths": {
    key: "security.protectedPaths",
    sampleValue: "~/.kube, *.key",
    seedForInspect: (svc) => svc.saveSettings({ security: { protectedPaths: [...DEFAULT_PROTECTED_PATHS, "~/.vault"] } }),
    inspectExpect: /protectedPaths=\[[^\]]*~\/\.vault/,
    verifyApplied: (svc) => JSON.stringify(svc.getSettings().security.protectedPaths) === JSON.stringify(["~/.kube", "*.key"]),
  },
  "security.lockEnabled": {
    key: "security.lockEnabled",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { lockEnabled: true } }),
    inspectExpect: /\blockEnabled=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.lockEnabled === true,
  },
  "security.lockOnLaunch": {
    key: "security.lockOnLaunch",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ security: { lockOnLaunch: false } }),
    inspectExpect: /\blockOnLaunch=off\b/,
    verifyApplied: (svc) => svc.getSettings().security.lockOnLaunch === false,
  },
  "security.lockOnCloseToTray": {
    key: "security.lockOnCloseToTray",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ security: { lockOnCloseToTray: false } }),
    inspectExpect: /\blockOnCloseToTray=off\b/,
    verifyApplied: (svc) => svc.getSettings().security.lockOnCloseToTray === false,
  },
  "security.lockOnSystemLock": {
    key: "security.lockOnSystemLock",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ security: { lockOnSystemLock: false } }),
    inspectExpect: /\blockOnSystemLock=off\b/,
    verifyApplied: (svc) => svc.getSettings().security.lockOnSystemLock === false,
  },
  "security.idleLockMinutes": {
    key: "security.idleLockMinutes",
    sampleValue: "5",
    seedForInspect: (svc) => svc.saveSettings({ security: { idleLockMinutes: 30 } }),
    inspectExpect: /\bidleLockMinutes=30m\b/,
    verifyApplied: (svc) => svc.getSettings().security.idleLockMinutes === 5,
  },
  "security.systemAuthEnabled": {
    key: "security.systemAuthEnabled",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { systemAuthEnabled: true } }),
    inspectExpect: /\bsystemAuthEnabled=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.systemAuthEnabled === true,
  },
  "security.pauseRemoteWhenLocked": {
    key: "security.pauseRemoteWhenLocked",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { pauseRemoteWhenLocked: true } }),
    inspectExpect: /\bpauseRemoteWhenLocked=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.pauseRemoteWhenLocked === true,
  },
  "security.redactNotificationsWhenLocked": {
    key: "security.redactNotificationsWhenLocked",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ security: { redactNotificationsWhenLocked: false } }),
    inspectExpect: /\bredactNotificationsWhenLocked=off\b/,
    verifyApplied: (svc) => svc.getSettings().security.redactNotificationsWhenLocked === false,
  },
  "security.stepUpAuth": {
    key: "security.stepUpAuth",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ security: { stepUpAuth: true } }),
    inspectExpect: /\bstepUpAuth=on\b/,
    verifyApplied: (svc) => svc.getSettings().security.stepUpAuth === true,
  },

  // Rail
  "rail.order": {
    key: "rail.order",
    sampleValue: "code, tasks, agents",
    seedForInspect: (svc) => svc.saveSettings({ rail: { order: ["code", "tasks"], hidden: [] } }),
    inspectExpect: /rail=order\[code, tasks\]/,
    verifyApplied: (svc) => svc.getSettings().rail.order.slice(0, 3).join(",") === "code,tasks,agents",
  },
  "rail.hidden": {
    key: "rail.hide",
    sampleValue: "skills",
    seedForInspect: (svc) => svc.saveSettings({ rail: { order: [], hidden: ["skills"], position: "left" } }),
    inspectExpect: /hidden\[skills\]/,
    verifyApplied: (svc) => svc.getSettings().rail.hidden.includes("skills"),
  },
  "rail.position": {
    key: "rail.position",
    sampleValue: "top",
    seedForInspect: (svc) => svc.saveSettings({ rail: { order: [], hidden: [], position: "top" } }),
    inspectExpect: /position\[top\]/,
    verifyApplied: (svc) => svc.getSettings().rail.position === "top",
  },

  // Defaults
  defaultEngine: {
    key: "defaultEngine",
    sampleValue: "argy",
    seedForInspect: (svc) => svc.saveSettings({ defaultEngine: "argy" }),
    inspectExpect: /\bdefaultEngine=argy\b/,
    verifyApplied: (svc) => svc.getSettings().defaultEngine === "argy",
  },
  defaultShell: {
    key: "defaultShell",
    sampleValue: "/bin/zsh",
    seedForInspect: (svc) => svc.saveSettings({ defaultShell: "/usr/bin/fish" }),
    inspectExpect: /shell=\/usr\/bin\/fish/,
    verifyApplied: (svc) => svc.getSettings().defaultShell === "/bin/zsh",
  },

  // Agents together
  "agentTalk.on": {
    key: "agentTalk",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, on: false } }),
    inspectExpect: /\bagentTalk=off\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.on === false,
  },
  "agentTalk.lead": {
    key: "agentTalk.lead",
    sampleValue: "claude",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, lead: "claude" } }),
    inspectExpect: /\blead=claude\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.lead === "claude",
  },
  "agentTalk.handOff": {
    key: "agentTalk.handOff",
    sampleValue: "go",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, handOff: "go" } }),
    inspectExpect: /\bhandOff=go\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.handOff === "go",
  },
  "agentTalk.leadApplies": {
    key: "agentTalk.leadApplies",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, leadApplies: true } }),
    inspectExpect: /\bleadApplies=on\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.leadApplies === true,
  },
  "agentTalk.maxMessages": {
    key: "agentTalk.maxMessages",
    sampleValue: "12",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxMessages: 20 } }),
    inspectExpect: /\bmaxMessages=20\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.maxMessages === 12,
  },
  "agentTalk.reviewRounds": {
    key: "agentTalk.reviewRounds",
    sampleValue: "3",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, reviewRounds: 3 } }),
    inspectExpect: /\breviewRounds=3\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.reviewRounds === 3,
  },
  "agentTalk.maxWorking": {
    key: "agentTalk.maxWorking",
    sampleValue: "5",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxWorking: 5 } }),
    inspectExpect: /\bmaxWorking=5\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.maxWorking === 5,
  },
  "agentTalk.maxHandOffs": {
    key: "agentTalk.maxHandOffs",
    sampleValue: "8",
    seedForInspect: (svc) => svc.saveSettings({ agentTalk: { ...svc.getSettings().agentTalk, maxHandOffs: 8 } }),
    inspectExpect: /\bmaxHandOffs=8\b/,
    verifyApplied: (svc) => svc.getSettings().agentTalk.maxHandOffs === 8,
  },

  // Viby / Orchestrator
  "orchestrator.engine": {
    key: "viby.planner",
    sampleValue: "grok",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, engine: "grok" } }),
    inspectExpect: /\bplanner=grok\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.engine === "grok",
  },
  "orchestrator.model": {
    key: "viby.model",
    sampleValue: "opus",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, model: "sonnet" } }),
    inspectExpect: /\bmodel=sonnet\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.model === "opus",
  },
  "orchestrator.effort": {
    key: "viby.effort",
    sampleValue: "high",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, effort: "medium" } }),
    inspectExpect: /\beffort=medium\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.effort === "high",
  },
  "orchestrator.mode": {
    key: "viby.mode",
    sampleValue: "go",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, mode: "never" } }),
    inspectExpect: /\bmode=never\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.mode === "go",
  },
  "orchestrator.terse": {
    key: "viby.terse",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, terse: false } }),
    inspectExpect: /\bterse=off\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.terse === false,
  },
  "orchestrator.commands": {
    key: "viby.commands",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, commands: false } }),
    inspectExpect: /\bcommands=off\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.commands === false,
  },
  "orchestrator.projectsFolder": {
    key: "viby.projectsFolder",
    sampleValue: "~/Code",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, projectsFolder: "~/Repos" } }),
    inspectExpect: /projectsFolder=~\/Repos/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.projectsFolder === "~/Code",
  },
  "orchestrator.web.on": {
    key: "viby.web",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, web: { on: true, search: "planner", url: "", key: "" } } }),
    inspectExpect: /\bweb=on\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.web?.on === true,
  },
  "orchestrator.web.search": {
    key: "viby.webSearch",
    sampleValue: "brave",
    seedForInspect: (svc) => svc.saveSettings({ orchestrator: { ...svc.getSettings().orchestrator, web: { on: true, search: "tavily", url: "", key: "" } } }),
    inspectExpect: /\(search: tavily\b/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.web?.search === "brave",
  },
  "orchestrator.proactiveVoice.mode": {
    key: "viby.proactiveVoice",
    sampleValue: "important",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: { ...svc.getSettings().orchestrator.proactiveVoice!, mode: "custom" },
        },
      }),
    inspectExpect: /Proactive voice: mode=custom/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.proactiveVoice?.mode === "important",
  },
  "orchestrator.proactiveVoice.events": {
    key: "viby.proactiveEvents",
    sampleValue: "approval, milestone",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: { ...svc.getSettings().orchestrator.proactiveVoice!, events: ["review", "swarm"] },
        },
      }),
    inspectExpect: /events=\[review, swarm\]/,
    verifyApplied: (svc) =>
      JSON.stringify(svc.getSettings().orchestrator.proactiveVoice?.events) === JSON.stringify(["approval", "milestone"]),
  },
  "orchestrator.proactiveVoice.customConditions": {
    key: "viby.proactiveConditions",
    sampleValue: "playable build is ready",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: { ...svc.getSettings().orchestrator.proactiveVoice!, customConditions: ["release tag pushed"] },
        },
      }),
    inspectExpect: /customConditions=\[release tag pushed\]/,
    verifyApplied: (svc) =>
      JSON.stringify(svc.getSettings().orchestrator.proactiveVoice?.customConditions) === JSON.stringify(["playable build is ready"]),
  },
  "orchestrator.proactiveVoice.quietHours.enabled": {
    key: "viby.quietHours",
    sampleValue: "on",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: {
            ...svc.getSettings().orchestrator.proactiveVoice!,
            quietHours: { ...svc.getSettings().orchestrator.proactiveVoice!.quietHours, enabled: true },
          },
        },
      }),
    inspectExpect: /quietHours=on/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.proactiveVoice?.quietHours.enabled === true,
  },
  "orchestrator.proactiveVoice.quietHours.start": {
    key: "viby.quietHoursStart",
    sampleValue: "23:15",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: {
            ...svc.getSettings().orchestrator.proactiveVoice!,
            quietHours: { ...svc.getSettings().orchestrator.proactiveVoice!.quietHours, start: "21:30" },
          },
        },
      }),
    inspectExpect: /\(21:30-/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.proactiveVoice?.quietHours.start === "23:15",
  },
  "orchestrator.proactiveVoice.quietHours.end": {
    key: "viby.quietHoursEnd",
    sampleValue: "07:45",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: {
            ...svc.getSettings().orchestrator.proactiveVoice!,
            quietHours: { ...svc.getSettings().orchestrator.proactiveVoice!.quietHours, end: "09:00" },
          },
        },
      }),
    inspectExpect: /-09:00\)/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.proactiveVoice?.quietHours.end === "07:45",
  },
  "orchestrator.proactiveVoice.cooldownSeconds": {
    key: "viby.proactiveCooldown",
    sampleValue: "180",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: { ...svc.getSettings().orchestrator.proactiveVoice!, cooldownSeconds: 240 },
        },
      }),
    inspectExpect: /cooldown=240s/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.proactiveVoice?.cooldownSeconds === 180,
  },
  "orchestrator.proactiveVoice.snoozeMinutes": {
    key: "viby.proactiveSnoozeMinutes",
    sampleValue: "30",
    seedForInspect: (svc) =>
      svc.saveSettings({
        orchestrator: {
          ...svc.getSettings().orchestrator,
          proactiveVoice: { ...svc.getSettings().orchestrator.proactiveVoice!, snoozeMinutes: 45 },
        },
      }),
    inspectExpect: /snooze=45m/,
    verifyApplied: (svc) => svc.getSettings().orchestrator.proactiveVoice?.snoozeMinutes === 30,
  },

  // Local AI
  "local.enabled": {
    key: "local.enabled",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ local: { enabled: true } }),
    inspectExpect: /Local AI: enabled/,
    verifyApplied: (svc) => svc.getSettings().local.enabled === true,
  },
  "local.active": {
    key: "local",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ local: { enabled: true, active: true } }),
    inspectExpect: /Local mode active/,
    verifyApplied: (svc) => svc.getSettings().local.active === true,
  },
  "local.viby": {
    key: "local.viby",
    sampleValue: "local",
    seedForInspect: (svc) => svc.saveSettings({ local: { viby: "local" } }),
    inspectExpect: /\blocal\.viby=local\b/,
    verifyApplied: (svc) => svc.getSettings().local.viby === "local",
  },
  "local.overrideAgents": {
    key: "local.overrideAgents",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ local: { overrideAgents: true } }),
    inspectExpect: /\boverrideAgents=on\b/,
    verifyApplied: (svc) => svc.getSettings().local.overrideAgents === true,
  },
  "local.url": {
    key: "local.url",
    sampleValue: "http://127.0.0.1:11434",
    seedForInspect: (svc) => svc.saveSettings({ local: { url: "http://127.0.0.1:8080" } }),
    inspectExpect: /url=http:\/\/127\.0\.0\.1:8080/,
    verifyApplied: (svc) => svc.getSettings().local.url === "http://127.0.0.1:11434",
  },
  "local.model": {
    key: "local.model",
    sampleValue: "qwen3:32b",
    seedForInspect: (svc) => svc.saveSettings({ local: { model: "llama3.3:70b" } }),
    inspectExpect: /model=llama3\.3:70b/,
    verifyApplied: (svc) => svc.getSettings().local.model === "qwen3:32b",
  },
  "local.vibyModel": {
    key: "local.vibyModel",
    sampleValue: "qwen3:14b",
    seedForInspect: (svc) => svc.saveSettings({ local: { vibyModel: "phi4:14b" } }),
    inspectExpect: /vibyModel=phi4:14b/,
    verifyApplied: (svc) => svc.getSettings().local.vibyModel === "qwen3:14b",
  },
  "local.harness": {
    key: "local.harness",
    sampleValue: "opencode",
    seedForInspect: (svc) => svc.saveSettings({ local: { harness: "codex" } }),
    inspectExpect: /\bharness=codex\b/,
    verifyApplied: (svc) => svc.getSettings().local.harness === "opencode",
  },
  "local.server.managed": {
    key: "local.server.managed",
    sampleValue: "start",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { managed: true } } }),
    inspectExpect: /\bmanaged=start\b/,
    verifyApplied: (svc) => svc.getSettings().local.server.managed === true,
  },
  "local.server.kind": {
    key: "local.server.kind",
    sampleValue: "ollama",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { kind: "llamacpp" } } }),
    inspectExpect: /\bkind=llamacpp\b/,
    verifyApplied: (svc) => svc.getSettings().local.server.kind === "ollama",
  },
  "local.server.program": {
    key: "local.server.program",
    sampleValue: "/usr/local/bin/llama-server",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { program: "/opt/llama-server" } } }),
    inspectExpect: /program=\/opt\/llama-server/,
    verifyApplied: (svc) => svc.getSettings().local.server.program === "/usr/local/bin/llama-server",
  },
  "local.server.models": {
    key: "local.server.models",
    sampleValue: "~/AI/models",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { models: "~/Models" } } }),
    inspectExpect: /models=~\/Models/,
    verifyApplied: (svc) => svc.getSettings().local.server.models === "~/AI/models",
  },
  "local.server.presets": {
    key: "local.server.presets",
    sampleValue: "~/AI/models/models.ini",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { presets: "~/AI/presets.ini" } } }),
    inspectExpect: /presets=~\/AI\/presets\.ini/,
    verifyApplied: (svc) => svc.getSettings().local.server.presets === "~/AI/models/models.ini",
  },
  "local.server.extraArgs": {
    key: "local.server.extraArgs",
    sampleValue: "-c 32768 -t 16",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { extraArgs: "-ngl 99" } } }),
    inspectExpect: /extraArgs=-ngl 99/,
    verifyApplied: (svc) => svc.getSettings().local.server.extraArgs === "-c 32768 -t 16",
  },
  "local.server.command": {
    key: "local.server.command",
    sampleValue: "~/AI/run-server.sh",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { command: "~/AI/start.sh" } } }),
    inspectExpect: /command=~\/AI\/start\.sh/,
    verifyApplied: (svc) => svc.getSettings().local.server.command === "~/AI/run-server.sh",
  },
  "local.server.withLocalMode": {
    key: "local.server.withLocalMode",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ local: { server: { withLocalMode: true } } }),
    inspectExpect: /\bwithLocalMode=on\b/,
    verifyApplied: (svc) => svc.getSettings().local.server.withLocalMode === true,
  },

  // Voice
  "voice.model": {
    key: "voice.model",
    sampleValue: "small",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, model: "/custom/ggml-base.bin" } }),
    inspectExpect: /setting: ggml-base\.bin/,
    verifyApplied: (svc) => svc.getSettings().voice.model.endsWith("ggml-small.bin"),
  },
  "voice.language": {
    key: "voice.language",
    sampleValue: "de",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, language: "fr" } }),
    inspectExpect: /\blanguage=fr\b/,
    verifyApplied: (svc) => svc.getSettings().voice.language === "de",
  },
  "voice.talkBack": {
    key: "voice.talkBack",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, talkBack: false } }),
    inspectExpect: /\btalkBack=off\b/,
    verifyApplied: (svc) => svc.getSettings().voice.talkBack === false,
  },
  "voice.talkOver": {
    key: "voice.talkOver",
    sampleValue: "always",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, talkOver: "never" } }),
    inspectExpect: /\btalkOver=never\b/,
    verifyApplied: (svc) => svc.getSettings().voice.talkOver === "always",
  },
  "voice.speaker": {
    key: "voice.speaker",
    sampleValue: "en_US-lessac-medium",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, speaker: "/v/de_DE-thorsten-medium.onnx" } }),
    inspectExpect: /setting: de_DE-thorsten-medium/,
    verifyApplied: (svc) => svc.getSettings().voice.speaker.endsWith("en_US-lessac-medium.onnx"),
  },
  "voice.agent": {
    key: "voice.agent",
    sampleValue: "scout",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, agent: "reviewer" } }),
    inspectExpect: /\bdesktopAgent=reviewer\b/,
    verifyApplied: (svc) => svc.getSettings().voice.agent === "scout",
  },
  "voice.keys": {
    key: "voice.keys",
    sampleValue: "Alt+D",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, keys: { code: "KeyV", ctrl: true, shift: false, alt: true, meta: false } } }),
    inspectExpect: /dictateKeys=Ctrl\+Alt\+V/,
    verifyApplied: (svc) => svc.getSettings().voice.keys.code === "KeyD" && svc.getSettings().voice.keys.alt === true,
  },
  "voice.mouseButton": {
    key: "voice.mouseButton",
    sampleValue: "back",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, mouseButton: "middle" } }),
    inspectExpect: /\bmouseButton=middle\b/,
    verifyApplied: (svc) => svc.getSettings().voice.mouseButton === "back",
  },
  "voice.sendButton": {
    key: "voice.sendButton",
    sampleValue: "always",
    seedForInspect: (svc) => svc.saveSettings({ voice: { ...svc.getSettings().voice, sendButton: "off" } }),
    inspectExpect: /\bsendButton=off\b/,
    verifyApplied: (svc) => svc.getSettings().voice.sendButton === "always",
  },

  // Notifications
  notify: {
    key: "notify",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ notify: false }),
    inspectExpect: /\bnotify=off\b/,
    verifyApplied: (svc) => svc.getSettings().notify === false,
  },

  // Phone
  "companion.enabled": {
    key: "companion",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ companion: { enabled: true } }),
    inspectExpect: /\bphone=on\b/,
    verifyApplied: (svc) => svc.getSettings().companion.enabled === true,
  },
  "companion.nudges": {
    key: "companion.nudges",
    sampleValue: "Keep going | Check tests",
    seedForInspect: (svc) => svc.saveSettings({ companion: { nudges: ["Run lint"] } }),
    inspectExpect: /nudges=Run lint/,
    verifyApplied: (svc) => JSON.stringify(svc.getSettings().companion.nudges) === JSON.stringify(["Keep going", "Check tests"]),
  },

  // Sync
  "sync.enabled": {
    key: "sync",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ sync: { ...svc.getSettings().sync, enabled: true } }),
    inspectExpect: /\bsync=on\b/,
    verifyApplied: (svc) => svc.getSettings().sync.enabled === true,
  },
  "sync.name": {
    key: "sync.name",
    sampleValue: "Workstation",
    seedForInspect: (svc) => svc.saveSettings({ sync: { ...svc.getSettings().sync, name: "ThinkPad" } }),
    inspectExpect: /\(name=ThinkPad\)/,
    verifyApplied: (svc) => svc.getSettings().sync.name === "Workstation",
  },

  // Tray & startup
  tray: {
    key: "tray",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ tray: false }),
    inspectExpect: /\btray=off\b/,
    verifyApplied: (svc) => svc.getSettings().tray === false,
  },
  closeToTray: {
    key: "closeToTray",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ closeToTray: false }),
    inspectExpect: /\bcloseToTray=off\b/,
    verifyApplied: (svc) => svc.getSettings().closeToTray === false,
  },
  autostart: {
    key: "autostart",
    sampleValue: "on",
    seedForInspect: (_svc, setAutostart) => setAutostart(true),
    inspectExpect: /\bautostart=on\b/,
    verifyApplied: (_svc, getAutostart) => getAutostart() === true,
  },

  // Sounds
  "sounds.on": {
    key: "sounds",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, on: false } }),
    inspectExpect: /\bsounds=off\b/,
    verifyApplied: (svc) => svc.getSettings().sounds.on === false,
  },
  "sounds.volume": {
    key: "sounds.volume",
    sampleValue: "loud",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, volume: 0.3 } }),
    inspectExpect: /30%;/,
    verifyApplied: (svc) => svc.getSettings().sounds.volume === 1,
  },
  "sounds.voice": {
    key: "sounds.voice",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, voice: false } }),
    inspectExpect: /voice=off, attention=/,
    verifyApplied: (svc) => svc.getSettings().sounds.voice === false,
  },
  "sounds.attention": {
    key: "sounds.attention",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, attention: false } }),
    inspectExpect: /\battention=off\b/,
    verifyApplied: (svc) => svc.getSettings().sounds.attention === false,
  },
  "sounds.finished": {
    key: "sounds.finished",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, finished: false } }),
    inspectExpect: /\bfinished=off\b/,
    verifyApplied: (svc) => svc.getSettings().sounds.finished === false,
  },
  "sounds.routines": {
    key: "sounds.routines",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, routines: true } }),
    inspectExpect: /\broutines=on\b/,
    verifyApplied: (svc) => svc.getSettings().sounds.routines === true,
  },
  "sounds.inFront": {
    key: "sounds.inFront",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ sounds: { ...svc.getSettings().sounds, inFront: true } }),
    inspectExpect: /\binFront=on\b/,
    verifyApplied: (svc) => svc.getSettings().sounds.inFront === true,
  },

  // Usage & activity
  usage: {
    key: "usage",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ usage: false }),
    inspectExpect: /\busage=off\b/,
    verifyApplied: (svc) => svc.getSettings().usage === false,
  },
  poolUsage: {
    key: "poolUsage",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ poolUsage: true }),
    inspectExpect: /\bpoolUsage=on\b/,
    verifyApplied: (svc) => svc.getSettings().poolUsage === true,
  },
  planLimits: {
    key: "planLimits",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ planLimits: true }),
    inspectExpect: /\bplanLimits=on\b/,
    verifyApplied: (svc) => svc.getSettings().planLimits === true,
  },
  quotaAlerts: {
    key: "quotaAlerts",
    sampleValue: "on",
    seedForInspect: (svc) => svc.saveSettings({ quotaAlerts: true }),
    inspectExpect: /\bquotaAlerts=on\b/,
    verifyApplied: (svc) => svc.getSettings().quotaAlerts === true,
  },
  activity: {
    key: "activity",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ activity: "github" }),
    inspectExpect: /\bactivity=github\b/,
    verifyApplied: (svc) => svc.getSettings().activity === "off",
  },

  // Storage
  "keepRuns.days": {
    key: "keepRuns.days",
    sampleValue: "90",
    seedForInspect: (svc) => svc.saveSettings({ keepRuns: { days: 30, maxMb: 0 } }),
    inspectExpect: /keepRuns=30d\//,
    verifyApplied: (svc) => svc.getSettings().keepRuns.days === 90,
  },
  "keepRuns.maxMb": {
    key: "keepRuns.maxMb",
    sampleValue: "1024",
    seedForInspect: (svc) => svc.saveSettings({ keepRuns: { days: 0, maxMb: 2048 } }),
    inspectExpect: /\/2048MB/,
    verifyApplied: (svc) => svc.getSettings().keepRuns.maxMb === 1024,
  },

  // Updates
  checkUpdates: {
    key: "checkUpdates",
    sampleValue: "off",
    seedForInspect: (svc) => svc.saveSettings({ checkUpdates: false }),
    inspectExpect: /\bcheckUpdates=off\b/,
    verifyApplied: (svc) => svc.getSettings().checkUpdates === false,
  },
};

/**
 * Every `Settings` field deliberately excluded from Viby's `settings` step, with why.
 * Adding a new setting to `defaultSettings()` without adding it to `CONTROLLABLE_SETTINGS`
 * (or justifying exclusion here) will fail the parity test immediately.
 */
const DELIBERATELY_EXCLUDED_SETTINGS: Record<string, string> = {
  "computerUse.on": "User-only in Settings → Computer use (Viby must never grant itself screen/input permissions).",
  "computerUse.app.see": "User-only in Settings → Computer use.",
  "computerUse.app.pointer": "User-only in Settings → Computer use.",
  "computerUse.app.keys": "User-only in Settings → Computer use.",
  "computerUse.browser.see": "User-only in Settings → Computer use.",
  "computerUse.browser.pointer": "User-only in Settings → Computer use.",
  "computerUse.browser.keys": "User-only in Settings → Computer use.",
  "computerUse.desktop.see": "User-only in Settings → Computer use.",
  "computerUse.desktop.pointer": "User-only in Settings → Computer use.",
  "computerUse.desktop.keys": "User-only in Settings → Computer use.",
  "computerUse.pace": "User-only in Settings → Computer use unless full Viby self-control is enabled in Settings → Viby.",
  "computerUse.pauseOnMouseMove": "User-only in Settings → Computer use unless full Viby self-control is enabled in Settings → Viby.",
  "computerUse.highlightActions": "User-only in Settings → Computer use unless full Viby self-control is enabled in Settings → Viby.",
  "orchestrator.fullControl": "User-only toggle in Settings → Viby (Viby may only disable it, never enable it).",
  "orchestrator.proactiveVoice.autoListen": "User-only opt-in in Settings → Viby (Step-Up gated); Viby can never enable automatic microphone listening.",
  "orchestrator.watch.engine": "User-only in Settings → Viby → On watch: what thinks by itself while the person is away.",
  "orchestrator.watch.model": "User-only in Settings → Viby → On watch.",
  "orchestrator.watch.effort": "User-only in Settings → Viby → On watch.",
  "orchestrator.watch.perHour": "User-only in Settings → Viby → On watch: Viby must never raise its own limit.",
  tourDone: "Internal onboarding completion state; not a toggle in Settings.",
  "companion.port": "settings.json-only server port; not editable in the Settings panel UI.",
  "companion.token": "Phone pairing secret (sealed in OS keyring); never exposed to or edited by Viby.",
  "companion.devices": "Authenticated paired phone device hashes; user-only device management.",
  "companion.screen": "Remote Screen hands a paired phone the whole desktop (keyboard, mouse, lock, shut down); user-only in Settings → Phone.",
  "security.companionCodeExpires": "How long a pairing code works is part of pairing, which stays user-only (Settings → Security & privacy).",
  "orchestrator.web.key": "3.24.0's one web search key, moved into orchestrator.web.keys on first read; never exposed to or edited by Viby.",
  "orchestrator.web.keys": "Each web search service's own API key (sealed in OS keyring); never exposed to or edited by Viby.",
  "orchestrator.web.url": "SearXNG address, where Viby's searches are sent: user-only, so nothing Viby reads can redirect its searches.",
};

function makeHarness(answers: Array<Record<string, unknown>> = []) {
  const ctx = setup();
  const enginesFile = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
  engines.engines.push(
    { id: "claude", label: "Claude Code", bin: "argy", args: [] },
    { id: "grok", label: "Grok Build", bin: "argy", args: [] },
  );
  fs.writeFileSync(enginesFile, JSON.stringify(engines));
  ctx.svc.saveSettings({ orchestrator: { engine: "claude", mode: "plan", model: "", projectsFolder: "" } });
  let autostart = false;
  ctx.host.autostart = {
    get: () => autostart,
    set: (on) => {
      autostart = on;
      return autostart;
    },
  };
  ctx.host.canUnlock = () => true;
  ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
    code: 0,
    stdout: JSON.stringify({ text: "", structuredOutput: answers.shift() ?? { say: "Done.", steps: [] } }),
    stderr: "",
    timedOut: false,
  });
  return {
    ...ctx,
    getAutostart: () => autostart,
    setAutostart: (on: boolean) => {
      autostart = on;
    },
  };
}

function settingsStep(target: string, prompt: string): OrchestratorStep {
  return {
    id: "s1",
    kind: "settings",
    engineId: "",
    workspaceId: "",
    branch: "",
    prompt,
    target,
    asked: "",
    state: "planned",
    error: null,
    ptyId: null,
    openedWorkspaceId: null,
  };
}

describe("Viby ↔ Settings panel parity", () => {
  it("accounts for every single leaf field in defaultSettings() with zero drift", () => {
    const schemaLeaves = new Set([
      ...collectLeafPaths(defaultSettings() as unknown as Record<string, unknown>),
      ...EXTRA_SETTINGS_PATHS,
    ]);
    const controllable = new Set(Object.keys(CONTROLLABLE_SETTINGS));
    const excluded = new Set(Object.keys(DELIBERATELY_EXCLUDED_SETTINGS));

    // No overlap between controllable and excluded
    const overlap = [...controllable].filter((key) => excluded.has(key));
    expect(overlap).toEqual([]);

    // Every leaf in defaultSettings() must be in controllable or explicitly excluded
    const missingFromViby = [...schemaLeaves].filter((key) => !controllable.has(key) && !excluded.has(key)).sort();
    expect(missingFromViby, "New setting added without Viby inspect/edit support or explicit exclusion").toEqual([]);

    // No stale entries left in registries after a setting is removed
    const staleEntries = [...controllable, ...excluded].filter((key) => !schemaLeaves.has(key)).sort();
    expect(staleEntries, "Stale entry in Viby settings parity registry").toEqual([]);
  });

  it("documents every controllable setting key and every Settings section in orchestratorRules", async () => {
    const h = makeHarness();
    const planCtx = await h.svc.orchestrator.context(true);
    const rules = orchestratorRules(planCtx);

    for (const [settingPath, spec] of Object.entries(CONTROLLABLE_SETTINGS)) {
      expect(rules, `Key "${spec.key}" for setting "${settingPath}" must be documented in orchestratorRules`).toContain(`\`${spec.key}\``);
    }

    // Also verify every section in Settings UI is documented for `show` and reachable via local reflex
    for (const section of SETTINGS_SECTIONS) {
      expect(rules, `Settings section "${section.id}" must appear in show step docs`).toContain(section.id);
      const reflex = resolveLocalReflex(`open ${section.id} settings`, planCtx);
      expect(reflex, `Reflex should route "open ${section.id} settings"`).toMatchObject({
        kind: "steps",
        tag: "show",
        rawSteps: [{ kind: "show", target: "settings", options: `section=${section.id}` }],
      });
    }
  });

  it("keeps computer use visible and the pairing token out of settings inspection", async () => {
    const base = makeHarness();
    const baseCtx = await base.svc.orchestrator.context(true);
    const baseText = formatSettingsRules(baseCtx.settings!).join("\n");
    // Computer use is visible in inspection (read-only)
    expect(baseText).toContain("Computer use: OFF");

    // Companion pairing token must NEVER appear in settings inspection
    const secretToken = "vf_0123456789abcdef0123456789abcdef";
    base.svc.saveSettings({ companion: { enabled: true, token: secretToken } });
    const withTokenCtx = await base.svc.orchestrator.context(true);
    expect(formatSettingsRules(withTokenCtx.settings!).join("\n")).not.toContain(secretToken);
  });

  // Give each inspection its own timeout on slow filesystems, as for the writes below.
  it.each(Object.entries(CONTROLLABLE_SETTINGS))("shows %s in settings inspection and its fingerprint", async (settingPath, spec) => {
    const answers = [
      { say: "", steps: [{ kind: "inspect", prompt: "settings" }] },
      { say: "Checked.", steps: [] },
    ];
    const h = makeHarness(answers);
    const defaults = (await h.svc.orchestrator.context(true)).settings;
    const baseText = formatSettingsRules(defaults!).join("\n");
    const baseFp = settingsFingerprint(defaults);
    spec.seedForInspect(h.svc, h.setAutostart);

    const mutatedCtx = await h.svc.orchestrator.context(true);
    expect(settingsFingerprint(mutatedCtx.settings), `settingsFingerprint must change for ${settingPath}`).not.toBe(baseFp);

    await h.svc.orchestratorAsk("check settings");
    const turn = h.svc.orchestratorView().turns.at(-1)!;
    const details = turn.checks?.[0]?.details ?? "";
    expect(details, `inspect "settings" must reflect mutated ${settingPath}`).toMatch(spec.inspectExpect);
    expect(details, `inspect "settings" must differ from defaults for ${settingPath}`).not.toBe(baseText);
  });

  // One test per setting, each with a whole service of its own: as one test, the ~90 of them took
  // 5 to 10 s, and past its 20 s on a loaded CI runner.
  it.each(Object.entries(CONTROLLABLE_SETTINGS))("resolves and persists %s end-to-end through a Viby settings step", async (settingPath, spec) => {
    const answers = [{ say: `Updating ${spec.key}.`, steps: [{ kind: "settings", target: spec.key, prompt: spec.sampleValue }] }];
    const h = makeHarness(answers);
    const planCtx = await h.svc.orchestrator.context(true);

    const resolved = resolveSettingsStep({ target: spec.key, prompt: spec.sampleValue }, planCtx);
    expect(resolved.issue, `resolveSettingsStep failed for ${settingPath} (${spec.key}=${spec.sampleValue})`).toBeNull();
    expect(resolved.action, `resolveSettingsStep returned null action for ${settingPath}`).not.toBeNull();

    await h.svc.orchestratorAsk(`set ${spec.key} to ${spec.sampleValue}`);
    const turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    const step = h.svc.orchestratorView().turns.find((t) => t.id === turn.id)?.steps?.[0];
    expect(step?.state, `carryOutSettingsStep failed for ${settingPath}: ${step?.error ?? ""}`).toBe("done");
    expect(spec.verifyApplied(h.svc, h.getAutostart), `Setting ${settingPath} did not persist after Viby step`).toBe(true);
  });

  it("takes the message limit off and puts it back, and reads back which it is", async () => {
    const answers: Array<Record<string, unknown>> = [];
    const h = makeHarness(answers);
    for (const [prompt, limit] of [["unlimited", "unlimited"], ["20", 20]] as const) {
      answers.push({ say: "Changing it.", steps: [{ kind: "settings", target: "agentTalk.maxMessages", prompt }] });
      await h.svc.orchestratorAsk(`set the message limit to ${prompt}`);
      const turn = h.svc.orchestratorView().turns.at(-1)!;
      expect(turn.plan).toBe("waiting");
      await h.svc.orchestratorRun(turn.id);
      expect(h.svc.orchestratorView().turns.find(({ id }) => id === turn.id)?.steps?.[0]).toMatchObject({ state: "done" });
      expect(h.svc.getSettings().agentTalk.maxMessages).toBe(limit);

      answers.push({ say: "", steps: [{ kind: "inspect", prompt: "settings" }] }, { say: "Checked.", steps: [] });
      await h.svc.orchestratorAsk("check settings");
      expect(h.svc.orchestratorView().turns.at(-1)!.checks?.[0]?.details).toContain(`maxMessages=${limit},`);
    }
  });

  it("ensures every Settings panel UI file only patches settings keys tracked in this parity registry", () => {
    const repoRoot = path.resolve(import.meta.dirname, "../..");
    const uiFiles = [
      "src/ui/views/Settings.tsx",
      "src/ui/components/SecurityCard.tsx",
      "src/ui/components/security/AppLockPanel.tsx",
      "src/ui/components/security/SurfacesPanel.tsx",
      "src/ui/components/security/ProtectedPathsPanel.tsx",
      "src/ui/components/TalkCard.tsx",
      "src/ui/components/OrchestratorCard.tsx",
      "src/ui/components/ProactiveVoiceCard.tsx",
      "src/ui/components/VibyWebCard.tsx",
      "src/ui/components/LocalCard.tsx",
      "src/ui/components/LocalServerSection.tsx",
      "src/ui/components/ComputerUseCard.tsx",
      "src/ui/components/VoiceCard.tsx",
      "src/ui/components/VoiceKeys.tsx",
      "src/ui/components/CompanionCard.tsx",
      "src/ui/components/SyncCard.tsx",
      "src/ui/components/TrayCard.tsx",
      "src/ui/components/SoundsCard.tsx",
      "src/ui/components/StorageCard.tsx",
    ];
    const knownRoots = new Set<string>([
      ...Object.keys(defaultSettings()),
      "autostart",
    ]);
    // Tracked: Viby can change it, or it is deliberately the person's own.
    const trackedSecurityFields = new Set(
      [...Object.keys(CONTROLLABLE_SETTINGS), ...Object.keys(DELIBERATELY_EXCLUDED_SETTINGS)]
        .filter((k) => k.startsWith("security."))
        .map((k) => k.slice("security.".length)),
    );

    // Every security onPatch({ field }) in AppLockPanel / SurfacesPanel / SecurityCard must be covered.
    for (const rel of ["src/ui/components/security/AppLockPanel.tsx", "src/ui/components/security/SurfacesPanel.tsx", "src/ui/components/SecurityCard.tsx"]) {
      const source = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      for (const match of source.matchAll(/\b(?:onPatch|save)\(\{\s*([a-zA-Z0-9_]+)\b/g)) {
        const field = match[1];
        if (field === "security") continue;
        expect(trackedSecurityFields.has(field), `${rel} patches security.${field}, which is missing from Viby parity registry`).toBe(true);
      }
    }

    // Every top-level `settings.save` key across all Settings panel UI files must be a known Settings root.
    for (const rel of uiFiles) {
      const source = fs.readFileSync(path.join(repoRoot, rel), "utf8");
      for (const match of source.matchAll(/call\("settings\.save",\s*\{\s*([a-zA-Z0-9_]+)\b/g)) {
        expect(knownRoots.has(match[1]), `${rel} saves unknown Settings root "${match[1]}"`).toBe(true);
      }
    }
  });
});

describe("Viby security, risk gating, user-only boundaries, and runtime guards", () => {
  it("keeps Computer Use permissions, passcodes, pairing tokens, and non-setting security actions strictly user-only", () => {
    const blocked = [
      ["computerUse", "on"],
      ["computerUse.on", "on"],
      ["computerUse.app.see", "on"],
      ["computerUse.browser.pointer", "on"],
      ["computerUse.desktop.keys", "on"],
      ["computer.desktop", "on"],
      ["security", "off"],
      ["passcode", "1234"],
      ["security.passcode", "1234"],
      ["pin", "1234"],
      ["passphrase", "secret-phrase"],
      ["lockdown", "on"],
      ["safeMode", "on"],
      ["keyring", "off"],
      ["auditLog", "clear"],
      ["companion.token", ""],
      ["pairingCode", "reset"],
      ["companion.devices", "clear"],
      ["companion.screen", "on"],
      ["remoteScreen", "on"],
      ["phone.screen", "on"],
    ] as const;

    for (const [target, prompt] of blocked) {
      const res = resolveSettingsStep({ target, prompt }, { engines: [] });
      expect(res.action, `${target}=${prompt} must be rejected`).toBeNull();
      expect(res.issue).toBe("prompt");
    }
  });

  it("classifies security, privacy, terminal passthrough, and local server risk directionally", async () => {
    const h = makeHarness();
    const baseCtx: PlanContext = await h.svc.orchestrator.context(true);
    const withSecurity = (patch: Partial<Settings["security"]>): PlanContext => ({
      ...baseCtx,
      settings: {
        ...baseCtx.settings!,
        security: { ...baseCtx.settings!.security!, ...patch },
      },
    });

    // High-risk (must wait for Go in "go" mode)
    const highRiskCases: Array<[string, string, PlanContext]> = [
      ["streamerMode", "off", withSecurity({ privacyMode: true })],
      ["privacyMode", "off", withSecurity({ privacyMode: true })],
      ["security.secretScrubbing", "off", baseCtx],
      ["security.controlSocketPolicy", "full", withSecurity({ controlSocketPolicy: "voice-only" })],
      ["security.controlSocketPolicy", "voice-only", withSecurity({ controlSocketPolicy: "off" })],
      ["security.companionReadOnly", "off", withSecurity({ companionReadOnly: true })],
      ["security.companionPauseWhenLocked", "off", withSecurity({ companionPauseWhenLocked: true })],
      ["security.dockEphemeral", "on", baseCtx],
      ["security.dockEphemeral", "off", withSecurity({ dockEphemeral: true })],
      ["security.dockLocalhostOnly", "off", withSecurity({ dockLocalhostOnly: true })],
      ["security.strictOffline", "on", baseCtx],
      ["security.strictOffline", "off", withSecurity({ strictOffline: true })],
      ["security.protectedPaths.remove", "*.pem", baseCtx],
      ["security.protectedPaths", "clear", baseCtx],
      ["security.protectedPaths.reset", "", baseCtx],
      ["security.lockEnabled", "on", baseCtx],
      ["security.lockEnabled", "off", withSecurity({ lockEnabled: true })],
      ["security.lockOnLaunch", "off", baseCtx],
      ["security.lockOnCloseToTray", "off", baseCtx],
      ["security.lockOnSystemLock", "off", baseCtx],
      ["security.idleLockMinutes", "0", withSecurity({ idleLockMinutes: 15 })],
      ["security.idleLockMinutes", "30", withSecurity({ idleLockMinutes: 5 })],
      ["security.systemAuthEnabled", "on", baseCtx],
      ["security.systemAuthEnabled", "off", withSecurity({ systemAuthEnabled: true })],
      ["security.pauseRemoteWhenLocked", "off", withSecurity({ pauseRemoteWhenLocked: true })],
      ["security.redactNotificationsWhenLocked", "off", baseCtx],
      ["security.stepUpAuth", "off", withSecurity({ stepUpAuth: true })],
      ["terminalPassthrough", "on", baseCtx],
      ["local.enabled", "on", baseCtx],
      ["local.overrideAgents", "on", baseCtx],
      ["local.url", "http://127.0.0.1:11434", baseCtx],
      ["local.server.managed", "start", baseCtx],
      ["local.server.kind", "ollama", baseCtx],
      ["local.server.withLocalMode", "on", baseCtx],
      ["local.server.program", "/opt/llama-server", baseCtx],
      ["local.server.extraArgs", "-c 32768", baseCtx],
      ["local.server.command", "~/AI/start.sh", baseCtx],
      ["local.server.models", "~/AI/models", baseCtx],
      ["local.server.presets", "~/AI/presets.ini", baseCtx],
      // A new key for dictation is a new global shortcut.
      ["voice.keys", "Alt+D", baseCtx],
      // Widening proactive voice calling or disabling quiet hours must wait for Go.
      ["viby.proactiveVoice", "important", baseCtx],
      ["viby.proactiveVoice", "custom", baseCtx],
      ["viby.quietHours", "off", baseCtx],
    ];
    for (const [target, prompt, ctx] of highRiskCases) {
      const s = settingsStep(target, prompt);
      expect(classifyStepRisk(s, ctx), `${target}=${prompt} should be high risk`).toMatchObject({ risk: "high", category: "broad-settings" });
      expect(holdsForGo(s, ctx), `${target}=${prompt} must hold for Go`).toBe(true);
    }

    // Low-risk (safe hardening or non-broad preference changes)
    const lowRiskCases: Array<[string, string, PlanContext]> = [
      ["streamerMode", "on", baseCtx],
      ["security.secretScrubbing", "on", withSecurity({ secretScrubbing: false })],
      ["security.controlSocketPolicy", "voice-only", withSecurity({ controlSocketPolicy: "full" })],
      ["security.controlSocketPolicy", "off", withSecurity({ controlSocketPolicy: "full" })],
      ["security.companionReadOnly", "on", baseCtx],
      ["security.companionPauseWhenLocked", "on", baseCtx],
      ["security.dockLocalhostOnly", "on", baseCtx],
      ["security.protectedPaths.add", "~/.kube", baseCtx],
      ["security.lockOnLaunch", "on", withSecurity({ lockOnLaunch: false })],
      ["security.lockOnCloseToTray", "on", withSecurity({ lockOnCloseToTray: false })],
      ["security.lockOnSystemLock", "on", withSecurity({ lockOnSystemLock: false })],
      ["security.idleLockMinutes", "5", withSecurity({ idleLockMinutes: 15 })],
      ["security.idleLockMinutes", "15", withSecurity({ idleLockMinutes: 0 })],
      ["security.pauseRemoteWhenLocked", "on", baseCtx],
      ["security.redactNotificationsWhenLocked", "on", withSecurity({ redactNotificationsWhenLocked: false })],
      ["security.stepUpAuth", "on", baseCtx],
      ["terminalPassthrough", "off", baseCtx],
      ["local.enabled", "off", baseCtx],
      ["local.overrideAgents", "off", baseCtx],
      ["local.model", "qwen3:32b", baseCtx],
      ["local.harness", "opencode", baseCtx],
      ["local.server.managed", "connect", baseCtx],
      ["viby.proactiveVoice", "off", baseCtx],
      ["viby.quietHours", "on", baseCtx],
      ["viby.quietHoursStart", "22:30", baseCtx],
      ["viby.quietHoursEnd", "07:30", baseCtx],
      ["viby.proactiveCooldown", "180", baseCtx],
      ["viby.proactiveSnoozeMinutes", "20", baseCtx],
    ];
    for (const [target, prompt, ctx] of lowRiskCases) {
      const s = settingsStep(target, prompt);
      expect(classifyStepRisk(s, ctx), `${target}=${prompt} should be low risk`).toMatchObject({ risk: "low" });
      expect(holdsForGo(s, ctx), `${target}=${prompt} should not hold for Go`).toBe(false);
    }
  });

  it("enforces Step-Up Auth, anti-lockout, Strict Offline, Protected Paths, and audit logging when Viby runs security/local steps", async () => {
    const audited: Array<Omit<AuditEvent, "id" | "at">> = [];
    const answers = [
      { say: "Enable lock.", steps: [{ kind: "settings", target: "security.lockEnabled", prompt: "on" }] },
      { say: "Disable lock.", steps: [{ kind: "settings", target: "security.lockEnabled", prompt: "off" }] },
      { say: "Disable step-up.", steps: [{ kind: "settings", target: "security.stepUpAuth", prompt: "off" }] },
      { say: "Remote local AI.", steps: [{ kind: "settings", target: "local.url", prompt: "http://192.168.1.50:11434" }] },
      { say: "Bad server cmd.", steps: [{ kind: "settings", target: "local.server.command", prompt: "cat ~/.ssh/id_rsa" }] },
      { say: "Add protected path.", steps: [{ kind: "settings", target: "security.protectedPaths.add", prompt: "~/.kube" }] },
      { say: "Remove protected path.", steps: [{ kind: "settings", target: "security.protectedPaths.remove", prompt: "~/.kube" }] },
      { say: "Reset protected paths.", steps: [{ kind: "settings", target: "security.protectedPaths.reset", prompt: "" }] },
    ];
    const h = makeHarness(answers);
    let canUnlock = false;
    let stepUpActive = false;
    h.host.audit = (ev) => audited.push(ev);
    h.host.canUnlock = () => canUnlock;
    h.host.isStepUpActive = () => stepUpActive;

    // 1. Anti-lockout: enabling App Lock without passcode/system auth fails
    await h.svc.orchestratorAsk("turn on app lock");
    let turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.orchestratorView().turns.at(-1)?.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Set a passcode before turning on App Lock.",
    });

    // 2 & 3. Step-Up Auth blocks disabling App Lock or Step-Up Auth
    canUnlock = true;
    stepUpActive = true;
    h.svc.saveSettings({ security: { lockEnabled: true, stepUpAuth: true } } as SettingsPatch);

    await h.svc.orchestratorAsk("turn off app lock");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.orchestratorView().turns.at(-1)?.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Confirm your passcode to make this change.",
    });

    await h.svc.orchestratorAsk("turn off step-up");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.orchestratorView().turns.at(-1)?.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Confirm your passcode to make this change.",
    });
    expect(audited.filter((e) => e.action === "viby.disable-lock" && e.outcome === "denied")).toHaveLength(2);

    // 4. Strict Offline blocks non-loopback local.url
    h.svc.saveSettings({ security: { strictOffline: true } });
    await h.svc.orchestratorAsk("set local url to LAN");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.orchestratorView().turns.at(-1)?.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Blocked while Strict Offline Mode is on.",
    });

    // 5. Protected Paths blocks local.server.command referencing ~/.ssh
    await h.svc.orchestratorAsk("set server command");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.orchestratorView().turns.at(-1)?.steps?.[0]).toMatchObject({
      state: "failed",
      error: "Blocked by Protected Paths in Settings → Security.",
    });

    // 6, 7, 8. Protected paths add / remove / reset work end-to-end and audit. Removing and
    // resetting ask the passcode under Step-Up Auth (step-up-coverage.test.ts), so it is off here.
    stepUpActive = false;
    await h.svc.orchestratorAsk("add kube to protected paths");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.getSettings().security.protectedPaths).toContain("~/.kube");

    await h.svc.orchestratorAsk("remove kube from protected paths");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.getSettings().security.protectedPaths).not.toContain("~/.kube");

    h.svc.saveSettings({ security: { protectedPaths: ["only-one"] } });
    await h.svc.orchestratorAsk("reset protected paths");
    turn = h.svc.orchestratorView().turns.at(-1)!;
    await h.svc.orchestratorRun(turn.id);
    expect(h.svc.getSettings().security.protectedPaths).toEqual([...DEFAULT_PROTECTED_PATHS]);
    expect(audited.some((e) => e.action === "viby.protected-paths" && e.outcome === "ok")).toBe(true);
  });

  it("parses dictate keys cleanly and triggers settings inspect for privacy/security without hijacking entity names", () => {
    expect(parseDictateKeys("Ctrl+Shift+Space")).toEqual({ code: "Space", ctrl: true, shift: true, alt: false, meta: false });
    expect(parseDictateKeys("Alt+D")).toEqual({ code: "KeyD", ctrl: false, shift: false, alt: true, meta: false });
    expect(parseDictateKeys("Super+backtick")).toEqual({ code: "Backquote", ctrl: false, shift: false, alt: false, meta: true });
    expect(parseDictateKeys("Ctrl+5")).toEqual({ code: "Digit5", ctrl: true, shift: false, alt: false, meta: false });
    expect(parseDictateKeys("F9")).toEqual({ code: "F9", ctrl: false, shift: false, alt: false, meta: false });
    expect(parseDictateKeys("f10")).toEqual({ code: "F10", ctrl: false, shift: false, alt: false, meta: false });
    expect(parseDictateKeys("default")).toEqual({ code: "Space", ctrl: true, shift: true, alt: false, meta: false });
    expect(parseDictateKeys("")).toBeNull();
    expect(parseDictateKeys("+++")).toBeNull();
    expect(parseDictateKeys("Hyper+D")).toBeNull();
    expect(parseDictateKeys("Escape")).toBeNull();
    expect(parseDictateKeys("A")).toBeNull();
    expect(parseDictateKeys("Ctrl")).toBeNull();

    expect(inspectsSettings("streamer mode")).toBe(true);
    expect(inspectsSettings("privacy mode")).toBe(true);
    expect(inspectsSettings("security settings")).toBe(true);
    expect(inspectsSettings("local ai settings")).toBe(true);
    // Must not hijack an entity named "Security Audit"
    expect(inspectsSettings("Security Audit")).toBe(false);
  });
});
