// Viby's awareness of its own settings and VibeForge's configuration, plus parsing and validation
// for `settings` steps so Viby can read and change any VibeForge setting on the person's behalf.
// Pure and Node-free so the main process, the desktop plan card, and the phone view share one check.

import type { EngineRow, LocalHarness, LocalServerLaunch, OrchestratorMode, VibyWebSearch } from "../core/types.js";
import { dictateKeysLabel, parseDictateKeys, type DictateKeys } from "./dictation.js";
import { cleanModel, startEfforts } from "./launch-options.js";
import { describeComputerGrants, type ComputerUseGrants, type ComputerUsePace } from "./computer-use.js";
import { parseOptions } from "./orchestrator-actions.js";
import { cleanQuery, fuzzyMatchName } from "./orchestrator-fuzzy.js";
import { isLoopbackUrl } from "./orchestrator-intel.js";
import { MESSAGE_LIMIT_MOST, UNLIMITED, type MessageLimit } from "./message-limit.js";
import { scrubSecrets } from "./secret-scrub.js";
import {
  DEFAULT_PROTECTED_PATHS,
  IDLE_LOCK_OPTIONS,
  normalizeProtectedPathList,
  type ControlSocketPolicy,
  type IdleLockMinutes,
  type SecuritySettings,
} from "./security.js";
import { joinArgs, splitArgs } from "./text.js";
import { normalizeTerminalFileTarget, normalizeTerminalUrlTarget, type TerminalFileTarget, type TerminalUrlTarget } from "./terminal-links.js";
import { MODEL_CATALOG, PARAKEET_V3_LANGUAGES, VOICE_CATALOG, type ModelChoice, type VoiceBackend, type VoiceChoice } from "./voice-catalog.js";
import {
  isValidClockHHMM,
  MAX_COOLDOWN_SECONDS,
  MAX_SNOOZE_MINUTES,
  MIN_COOLDOWN_SECONDS,
  MIN_SNOOZE_MINUTES,
  normalizeCustomConditions,
  normalizeEventKinds,
  PROACTIVE_EVENT_KINDS,
  type ProactiveVoiceMode,
  type ProactiveVoiceSettings,
} from "./proactive-voice.js";
import { normalizeWebSearch } from "./web.js";

export interface PlanSettingsContext {
  viby: {
    /** Active planning CLI id (resolved via plannerFor). */
    planner: string;
    /** Explicit planner id in settings ("" when automatic). */
    pickedEngine: string;
    mode: OrchestratorMode;
    /** Explicit opt-in full Viby self-control (off by default). */
    fullControl?: boolean;
    /** Whether spoken/status replies stay terse on auto-running steps. */
    terse?: boolean;
    /** Whether Viby may run headless machine terminal commands (Settings → Viby). */
    commands?: boolean;
    model: string;
    /** Explicit reasoning effort in settings ("" when using the fast "low" default). */
    effort: string;
    projectsFolder: string;
    /** What the person lets Viby see and do on the screen (Settings → Computer use). */
    computer?: ComputerUseGrants;
    /**
     * Web steps: `on` when Viby may search and read pages right now (the setting is on and Strict
     * Offline is off), how it searches, and whether that search works with this planner.
     */
    web?: { on: boolean; setting: boolean; offline: boolean; search: VibyWebSearch; canSearch: boolean };
    /** Proactive voice calling with Watch (mode, events, customConditions, quietHours, cooldown, snooze; autoListen is user-only). */
    proactiveVoice?: ProactiveVoiceSettings;
    /** Watch planner configuration and live eligibility (including ~/.codex/AGENTS.md check). */
    watch?: {
      engine: string;
      effectiveEngine: string;
      ready: boolean;
      reason?: string;
      eligible: Array<{ id: string; label: string }>;
      codexHasAgentsMd: boolean;
      perHour: number;
    };
    availablePlanners: Array<{
      id: string;
      label: string;
      available: boolean;
      models: string[];
      efforts: string[];
    }>;
  };
  local?: {
    enabled: boolean;
    active: boolean;
    overrideAgents: boolean;
    url: string;
    model: string;
    vibyModel: string;
    /** What Viby uses while Local mode is on: "cloud" (its own planner) or "local". */
    viby: "cloud" | "local";
    harness: string;
    server?: {
      managed: boolean;
      kind: string;
      program: string;
      models: string;
      presets: string;
      extraArgs: string;
      command: string;
      withLocalMode: boolean;
    };
  };
  voice: {
    ready: boolean;
    activeModel: string;
    pickedModel: string;
    installedModels: Array<{ name: string; path: string; backend: VoiceBackend; englishOnly: boolean }>;
    runtimes: {
      whisperServer: boolean;
      whisperCli: boolean;
      sherpa: boolean;
      recorder: string | null;
      piper: boolean;
    };
    language: string;
    /** The language saved in Settings, when the model in use listens in another (an English-only one). */
    pickedLanguage?: string;
    talkBack: boolean;
    talkOver: "auto" | "always" | "never";
    activeSpeaker: string;
    pickedSpeaker: string;
    installedVoices: Array<{ name: string; path: string }>;
    keys?: DictateKeys;
    mouseButton: string;
    sendButton: string;
    agent: string;
  };
  app: {
    defaultEngine: string;
    defaultShell: string;
    theme: string;
    availableThemes?: string[];
    language: string;
    terminalFontSize: number;
    terminalFontFamily: string;
    notify: boolean;
    sounds: {
      on: boolean;
      volume: number;
      voice: boolean;
      attention: boolean;
      finished: boolean;
      routines: boolean;
      inFront: boolean;
    };
    tray: boolean;
    closeToTray: boolean;
    autostart?: boolean;
    usage: boolean;
    poolUsage?: boolean;
    planLimits: boolean;
    quotaAlerts: boolean;
    activity: "off" | "git" | "github";
    checkUpdates: boolean;
    companion: { enabled: boolean; port: number; nudges?: string[]; screen?: boolean };
    sync: { enabled: boolean; name: string };
    agentTalk: {
      on: boolean;
      lead: string;
      handOff: "ask" | "go";
      reviewRounds: number;
      maxMessages: MessageLimit;
      maxWorking: number;
      maxHandOffs: number;
      leadApplies: boolean;
    };
    keepRuns: { days: number; maxMb: number };
    rail?: { order: string[]; hidden: string[]; position?: "left" | "top" };
    terminalPassthrough?: boolean;
    terminalLocalLinkTarget?: TerminalUrlTarget;
    terminalWebLinkTarget?: TerminalUrlTarget;
    terminalFileLinkTarget?: TerminalFileTarget;
    terminalCtrlClickLinks?: boolean;
    zergMode?: boolean;
  };
  /** Pre-launch capability summaries for available CLIs (shown in full `inspect settings`). */
  cliLaunchOptions?: Array<{ id: string; label: string; summary: string }>;
  security?: SecuritySettings;
}

/** Whether an `inspect` step asks for Viby / VibeForge settings, security/privacy settings, voice status, available models, or themes. */
export function inspectsSettings(text: string | undefined): boolean {
  return /\b(?:settings?|preferences?|config(?:uration)?|viby[- ]?(?:settings?|config|model|planner|effort)|voice(?:\s+(?:settings?|models?|status|catalog))?|stt|speech[- ]to[- ]text|themes?|streamer[- ]?mode|privacy[- ]?mode|security[- ]?(?:settings?|config|posture)|privacy[- ]?(?:settings?|config)|local[- ]?ai[- ]?(?:settings?|config))\b/i.test(
    (text ?? "").trim(),
  );
}

/** A part of a flag's or variable's name that says its value is a credential. */
const SECRET_PART = /(?:key|token|secret|password|passwd|credentials?)$/;
const SECRET_WORD = /^(?:auth|authorization|bearer|pass|passphrase|pwd)$/;
/** What a name ends in when its value only points at, counts or labels the secret. */
const NOT_THE_SECRET = /^(?:file|path|dir|folder|name|id|type|length|size|limit|count)$/;
/** A value nobody keeps secret: a number, or a switch. */
const PLAIN_VALUE = /^(?:\d{1,6}|true|false|on|off|yes|no|none|auto)$/i;

/** Whether `--api-key`, `HF_TOKEN`, `authToken` or `PGPASSWORD` names a credential (and `--max-tokens`, `--api-key-file` don't). */
function namesSecret(name: string): boolean {
  const parts = name
    .replace(/^-+/, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!parts.length || /^(?:no|disable|without|skip)$/.test(parts[0]) || NOT_THE_SECRET.test(parts.at(-1) ?? "")) return false;
  return parts.some((part) => SECRET_PART.test(part) || SECRET_WORD.test(part));
}

const MASKED = "[REDACTED]";
const COMMAND_VALUE = `("[^"]*"|'[^']*'|[^\\s"']+)`;
/** `NAME=value`, `--name=value`. */
const COMMAND_ASSIGNMENT = new RegExp(`((?:--?)?[A-Za-z_][A-Za-z0-9_.-]*)=${COMMAND_VALUE}`, "g");
/** `--name value`: a flag, then a value that isn't the next flag. */
const COMMAND_FLAG = new RegExp(`(^|\\s)(--?[A-Za-z][A-Za-z0-9_.-]*)(\\s+)(?!-)${COMMAND_VALUE}`, "g");

/**
 * A command line as the planner may see it: what follows a flag or variable that names a key,
 * token, secret or password is blanked out, and so is anything shaped like a known key. This is
 * whatever the secret-scrubbing switch says: nothing Viby plans needs a key's own characters, and
 * the planner is usually a cloud model.
 */
export function maskCommandSecrets(text: string): string {
  if (!text) return text;
  const plain = (value: string) => PLAIN_VALUE.test(value.replace(/^["']|["']$/g, ""));
  const assigned = text.replace(COMMAND_ASSIGNMENT, (full, name: string, value: string) => (namesSecret(name) && !plain(value) ? `${name}=${MASKED}` : full));
  const flagged = assigned.replace(COMMAND_FLAG, (full, lead: string, name: string, gap: string, value: string) =>
    namesSecret(name) && !plain(value) ? `${lead}${name}${gap}${MASKED}` : full,
  );
  return scrubSecrets(flagged);
}

/** Where a Local AI server is, for the planner: it plans the same whatever the address is. */
function localServerPlace(url: string): string {
  if (!url) return "unset";
  return isLoopbackUrl(/^[a-z][a-z0-9+.-]*:\/\//i.test(url) ? url : `http://${url}`) ? "this computer" : "another computer";
}

function modelLanguageTag(choice: ModelChoice): string {
  if (choice.englishOnly) return "EN";
  if (choice.languages && choice.languages.length <= 6) return choice.languages.map((c) => c.toUpperCase()).join("/");
  if (choice.note === "parakeet") return "25 European langs";
  return "multilingual";
}

/** Renders the current Viby, Voice/STT, App, Local AI, and Security settings block for `orchestratorRules`. */
export function formatSettingsRules(settings: PlanSettingsContext, options?: { slim?: boolean }): string[] {
  const { viby, voice, app, local, security } = settings;
  const slim = Boolean(options?.slim);
  const onOff = (flag: boolean) => (flag ? "on" : "off");
  const planners = viby.availablePlanners
    .filter((item) => item.available)
    .map((item) => {
      const details = [
        item.models.length ? `models: ${item.models.slice(0, 8).join(", ")}` : "",
        item.efforts.length ? `effort: ${item.efforts.join(", ")}` : "",
      ].filter(Boolean);
      return `${item.id} (${item.label}${details.length ? `; ${details.join("; ")}` : ""})`;
    })
    .join(", ");

  const installedModelSet = new Set(voice.installedModels.map((item) => item.name));
  const catalogList = slim
    ? ""
    : MODEL_CATALOG.map((choice) => {
        const mark = installedModelSet.has(choice.file) ? " [installed]" : "";
        return `${choice.id}${mark} (${choice.mb}MB, ${choice.backend}, ${modelLanguageTag(choice)})`;
      }).join(", ");
  const installedModels = voice.installedModels.length ? voice.installedModels.map((item) => item.name).join(", ") : "none";
  const runtimes = [
    voice.runtimes.whisperServer ? "whisper-server" : voice.runtimes.whisperCli ? "whisper-cli" : "",
    voice.runtimes.sherpa ? "sherpa-onnx" : "",
    voice.runtimes.piper ? "piper" : "",
  ]
    .filter(Boolean)
    .join(", ") || "none";

  const installedVoiceSet = new Set(voice.installedVoices.map((item) => item.name));
  const voiceCatalogList = slim
    ? ""
    : VOICE_CATALOG.map((v) => {
        const mark = installedVoiceSet.has(v.id) ? " [installed]" : "";
        return `${v.id}${mark} (${v.language})`;
      }).join(", ");
  const installedVoices = voice.installedVoices.length ? voice.installedVoices.map((item) => item.name).join(", ") : "none";
  const themeLimit = slim ? 8 : 20;

  const approvalLabel = viby.mode === "plan" ? "ask-all" : viby.mode === "never" ? "never-ask" : "ask-risky";
  const soundsDetail = slim
    ? `${onOff(app.sounds.on)} (${Math.round(app.sounds.volume * 100)}%)`
    : `${onOff(app.sounds.on)} (${Math.round(app.sounds.volume * 100)}%; voice=${onOff(app.sounds.voice)}, attention=${onOff(app.sounds.attention)}, finished=${onOff(app.sounds.finished)}, routines=${onOff(app.sounds.routines)}, inFront=${onOff(app.sounds.inFront)})`;
  const talkDetail = `${onOff(app.agentTalk.on)} (handOff=${app.agentTalk.handOff}, lead=${app.agentTalk.lead || "none"}, leadApplies=${onOff(app.agentTalk.leadApplies)}, maxMessages=${app.agentTalk.maxMessages}, reviewRounds=${app.agentTalk.reviewRounds}, maxWorking=${app.agentTalk.maxWorking}, maxHandOffs=${app.agentTalk.maxHandOffs})`;
  const phoneDetail = `${onOff(app.companion.enabled)}${app.companion.nudges !== undefined ? ` (nudges=${app.companion.nudges.length ? app.companion.nudges.join(" | ") : "none"})` : ""}${app.companion.screen !== undefined ? `, remoteScreen=${onOff(app.companion.screen)}${viby.fullControl ? "" : " (user-only in Settings → Phone)"}` : ""}`;
  // The machine's name and the server's address go with a look at the settings, not with every turn.
  const syncDetail = slim ? onOff(app.sync.enabled) : `${onOff(app.sync.enabled)} (name=${app.sync.name || "hostname"})`;
  const localUrl = local ? (slim ? localServerPlace(local.url) : local.url || "unset") : "";
  // The model in use may listen in another language than the one saved (an English-only model does).
  const listens =
    voice.pickedLanguage && voice.pickedLanguage !== voice.language
      ? `${voice.pickedLanguage} (${voice.language === "en" ? "the current model only does English" : `the current model listens in ${voice.language}`})`
      : voice.language;
  const railDetail = app.rail
    ? `, rail=order[${app.rail.order.join(", ") || "default"}] hidden[${app.rail.hidden.join(", ") || "none"}] position[${app.rail.position ?? "left"}]`
    : "";

  return [
    `- Viby (you): planner=${viby.planner || "none"}${viby.pickedEngine ? "" : " (auto)"}, model=${viby.model || "default"}, effort=${viby.effort || "low (default)"}, mode=${viby.mode} (${approvalLabel}), fullControl=${onOff(Boolean(viby.fullControl))}, terse=${viby.terse === false ? "off" : "on"}, commands=${onOff(viby.commands !== false)}, projectsFolder=${viby.projectsFolder || "~/Projects"}${viby.web ? `, web=${viby.web.on ? `on (search: ${viby.web.search}${viby.web.canSearch ? "" : ", unavailable with this planner: only fetch works"})` : viby.web.offline ? "off (Strict Offline Mode)" : "off"}` : ""}; available planners: ${planners || "none"}`,
    ...(viby.watch
      ? [
          `- Watch planner (Settings → Viby → On watch, user-only): engine=${viby.watch.engine || `same as planner (${viby.watch.effectiveEngine || "none"})`}, ready=${viby.watch.ready ? "yes" : `no (${viby.watch.reason || "ineligible CLI"})`}, eligible=[${viby.watch.eligible.map((e) => `${e.id} (${e.label})`).join(", ") || "none"}], codexAgentsMd=${viby.watch.codexHasAgentsMd ? "present (blocks Codex on watch)" : "absent"}, wakesPerHour=${viby.watch.perHour}`,
        ]
      : []),
    ...(viby.proactiveVoice
      ? [
          `- Proactive voice: mode=${viby.proactiveVoice.mode}, autoListen=${onOff(viby.proactiveVoice.autoListen)} (user-only in Settings → Viby), events=[${viby.proactiveVoice.events.join(", ") || "none"}], customConditions=[${viby.proactiveVoice.customConditions.join(" | ") || "none"}], quietHours=${onOff(viby.proactiveVoice.quietHours.enabled)} (${viby.proactiveVoice.quietHours.start}-${viby.proactiveVoice.quietHours.end}), cooldown=${viby.proactiveVoice.cooldownSeconds}s, snooze=${viby.proactiveVoice.snoozeMinutes}m`,
        ]
      : []),
    `- Voice & STT: ${voice.ready ? "ready" : "not ready"}, activeModel=${voice.activeModel || "none"} (setting: ${voice.pickedModel || "auto"}, language=${listens}, runtimes: ${runtimes}); installed STT models: [${installedModels}]${slim ? `; recommended STT: parakeet-tdt-0.6b-v3-int8 (inspect "voice" for all ${MODEL_CATALOG.length} models & ${VOICE_CATALOG.length} voices)` : `; downloadable STT catalog: [${catalogList}]`}`,
    `- Viby's voice & controls: talkBack=${onOff(voice.talkBack)}, talkOver=${voice.talkOver}, speaker=${voice.activeSpeaker || "none"} (setting: ${voice.pickedSpeaker || "auto"}, installed voices: [${installedVoices}]${slim ? "" : `; downloadable voices: [${voiceCatalogList}]`}),${voice.keys ? ` dictateKeys=${dictateKeysLabel(voice.keys)},` : ""}${slim ? "" : ` mouseButton=${voice.mouseButton}, sendButton=${voice.sendButton},`} desktopAgent=${voice.agent || "last"}`,
    `- App settings: defaultEngine=${app.defaultEngine || "none"}, shell=${app.defaultShell}, theme=${app.theme}${app.availableThemes?.length ? ` (themes: ${app.availableThemes.slice(0, themeLimit).join(", ")})` : ""}, language=${app.language},${slim ? "" : ` font="${app.terminalFontFamily}" ${app.terminalFontSize}px,`} terminalPassthrough=${onOff(Boolean(app.terminalPassthrough))},${slim ? "" : ` terminalLocalLinkTarget=${app.terminalLocalLinkTarget ?? "dock"}, terminalWebLinkTarget=${app.terminalWebLinkTarget ?? "system"}, terminalFileLinkTarget=${app.terminalFileLinkTarget ?? "preview"}, terminalCtrlClickLinks=${onOff(Boolean(app.terminalCtrlClickLinks))},`} zergMode=${onOff(Boolean(app.zergMode))}, notify=${onOff(app.notify)}, sounds=${soundsDetail},${slim ? "" : ` tray=${onOff(app.tray)} (closeToTray=${onOff(app.closeToTray)}${app.autostart !== undefined ? `, autostart=${onOff(app.autostart)}` : ""}),`} usage=${onOff(app.usage)}${app.poolUsage !== undefined ? `, poolUsage=${onOff(app.poolUsage)}` : ""}, planLimits=${onOff(app.planLimits)}, quotaAlerts=${onOff(app.quotaAlerts)}, activity=${app.activity}, checkUpdates=${onOff(app.checkUpdates)}, agentTalk=${talkDetail}, phone=${phoneDetail}, sync=${syncDetail}, keepRuns=${app.keepRuns.days || "forever"}d/${app.keepRuns.maxMb || "unlimited"}MB${railDetail}`,
    ...(local
      ? [
          `- Local AI: ${local.enabled ? (local.active ? "on (Local mode active: coding tools run on Local)" : "enabled (currently in Cloud mode: coding tools on the cloud)") : "disabled"}, url=${localUrl}, model=${local.model || "unset"}, vibyModel=${local.vibyModel || "same as model"}, harness=${local.harness}, overrideAgents=${onOff(local.overrideAgents)}`,
          `- Local AI for you (Viby): local.viby=${local.viby} (${local.viby === "local" ? "while Local mode is on you plan on the Local server too" : "while Local mode is on you keep your own planner, model and effort"}); right now you are ${viby.planner === "local" ? "on Local" : "on your own planner (Local mode does not change it)"}. With Local mode off you always use viby.planner, which may itself be local.`,
          ...(local.server
            ? [
                `- Local AI server: managed=${local.server.managed ? "start" : "connect"}, kind=${local.server.kind || "unset"}, withLocalMode=${onOff(local.server.withLocalMode)}, models=${local.server.models || "unset"}, program=${local.server.program || "default"}, presets=${local.server.presets || "none"}, extraArgs=${maskCommandSecrets(local.server.extraArgs) || "none"}, command=${maskCommandSecrets(local.server.command) || "unset"}`,
              ]
            : []),
        ]
      : []),
    ...(security
      ? [
          `- Security & privacy: streamerMode=${onOff(security.privacyMode)} (privacyMode), secretScrubbing=${onOff(security.secretScrubbing)}, controlSocketPolicy=${security.controlSocketPolicy}, companionReadOnly=${onOff(security.companionReadOnly)}, companionPauseWhenLocked=${onOff(security.companionPauseWhenLocked)}, companionCodeExpires=${onOff(security.companionCodeExpires)}, dockEphemeral=${onOff(security.dockEphemeral)}, dockLocalhostOnly=${onOff(security.dockLocalhostOnly)}, strictOffline=${onOff(security.strictOffline)}, protectedPaths=[${security.protectedPaths.join(", ") || "none"}]`,
          slim
            ? `- App Lock & Step-Up: lockEnabled=${onOff(security.lockEnabled)}, stepUpAuth=${onOff(security.stepUpAuth)}`
            : `- App Lock & Step-Up: lockEnabled=${onOff(security.lockEnabled)}, lockOnLaunch=${onOff(security.lockOnLaunch)}, lockOnCloseToTray=${onOff(security.lockOnCloseToTray)}, lockOnSystemLock=${onOff(security.lockOnSystemLock)}, idleLockMinutes=${security.idleLockMinutes ? `${security.idleLockMinutes}m` : "off"}, systemAuthEnabled=${onOff(security.systemAuthEnabled)}, pauseRemoteWhenLocked=${onOff(security.pauseRemoteWhenLocked)}, redactNotificationsWhenLocked=${onOff(security.redactNotificationsWhenLocked)}, stepUpAuth=${onOff(security.stepUpAuth)}`,
        ]
      : []),
    `- ${describeComputerGrants(viby.computer, Boolean(viby.fullControl))}`,
    ...(!slim && settings.cliLaunchOptions?.length
      ? [`- Coding CLI launch options:`, ...settings.cliLaunchOptions.map((item) => `  - ${item.id} (${item.label}): ${item.summary}`)]
      : []),
    ...(slim ? ['  (Use an `inspect` step with prompt "settings" or "voice" for downloadable STT/voice catalogs, sounds/font/tray/lock details, and full themes.)'] : []),
  ];
}

/** Compact fingerprint of settings so a resumed planning session notices changes made between turns. */
export function settingsFingerprint(settings: PlanSettingsContext | undefined): string {
  if (!settings) return "";
  const { viby, voice, app } = settings;
  return JSON.stringify([
    viby.planner,
    viby.mode,
    Boolean(viby.fullControl),
    viby.terse !== false,
    viby.commands !== false,
    viby.model,
    viby.effort,
    viby.projectsFolder,
    viby.computer ?? null,
    viby.web ?? null,
    viby.proactiveVoice ?? null,
    voice.ready,
    voice.activeModel,
    voice.pickedModel,
    voice.installedModels.map((m) => m.name),
    voice.language,
    voice.pickedLanguage ?? null,
    voice.talkBack,
    voice.talkOver,
    voice.activeSpeaker,
    voice.pickedSpeaker,
    voice.keys ?? null,
    voice.mouseButton,
    voice.sendButton,
    voice.agent,
    app.defaultEngine,
    app.defaultShell,
    app.theme,
    app.language,
    app.terminalFontSize,
    app.terminalFontFamily,
    app.terminalPassthrough ?? false,
    app.terminalLocalLinkTarget ?? "dock",
    app.terminalWebLinkTarget ?? "system",
    app.terminalFileLinkTarget ?? "preview",
    app.terminalCtrlClickLinks ?? false,
    app.zergMode ?? false,
    app.notify,
    app.sounds,
    app.tray,
    app.closeToTray,
    app.autostart,
    app.usage,
    app.poolUsage ?? false,
    app.planLimits,
    app.quotaAlerts,
    app.activity,
    app.checkUpdates,
    app.companion,
    app.sync,
    app.agentTalk,
    app.keepRuns,
    app.rail ?? null,
    settings.local ?? null,
    settings.security ?? null,
  ]);
}

// ------------------------------------------------------------------ parsing & validation

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Canonical Settings UI section ids shared between reflexes, `show` steps, and Settings navigation. */
export const SETTINGS_SECTION_IDS: ReadonlySet<string> = new Set([
  "appearance",
  "security",
  "rail",
  "defaults",
  "accounts",
  "together",
  "orchestrator",
  "local",
  "computer-use",
  "voice",
  "notifications",
  "phone",
  "sync",
  "tray",
  "sounds",
  "usage",
  "engines",
  "computer",
  "files",
  "storage",
  "updates",
  "help",
]);

const SETTINGS_SECTION_ALIASES: Record<string, string> = {
  account: "accounts",
  "multi-account": "accounts",
  multiaccount: "accounts",
  viby: "orchestrator",
  vibey: "orchestrator",
  maestro: "orchestrator",
  agenttalk: "together",
  "agent-talk": "together",
  "agents-together": "together",
  privacy: "security",
  streamer: "security",
  "streamer-mode": "security",
  "security-privacy": "security",
  "security-and-privacy": "security",
  "local-ai": "local",
  localai: "local",
  computeruse: "computer-use",
  "phone-remote": "phone",
  "phone-and-remote": "phone",
  "usage-and-activity": "usage",
  "this-computer": "computer",
};

/** Normalize a spoken or typed Settings section name (including aliases like `viby` -> `orchestrator`, `privacy` -> `security`). */
export function normalizeSettingsSection(raw: string): string | null {
  const clean = raw.trim().toLowerCase().replace(/[&/]+/g, " ").replace(/\s+/g, "-");
  if (!clean) return null;
  const mapped = SETTINGS_SECTION_ALIASES[clean] ?? SETTINGS_SECTION_ALIASES[clean.replace(/-/g, "")] ?? clean;
  return SETTINGS_SECTION_IDS.has(mapped) ? mapped : null;
}

const RAIL_VIEW_NAMES = ["home", "agents", "code", "chat", "tasks", "routines", "skills", "runs", "orchestrator", "remote", "browser"] as const;

/** Resolves a spoken or typed rail view name (including aliases like `viby`, `remotescreen`, `machines`, `web`) to its canonical `RailView` id. */
export function parseRailView(raw: string): string | null {
  const k = squash(raw);
  if (k === "viby" || k === "vibey" || k === "maestro") return "orchestrator";
  if (k === "remote" || k === "remotescreen" || k === "machines" || k === "remotemachines") return "remote";
  if (k === "browser" || k === "web" || k === "webbrowser") return "browser";
  return RAIL_VIEW_NAMES.find((v) => v === k) ?? null;
}

const SPOKEN_LANGS: Record<string, string> = {
  auto: "auto",
  detect: "auto",
  automatic: "auto",
  system: "system",
  english: "en",
  en: "en",
  german: "de",
  deutsch: "de",
  de: "de",
  spanish: "es",
  espanol: "es",
  es: "es",
  french: "fr",
  francais: "fr",
  fr: "fr",
  japanese: "ja",
  ja: "ja",
  portuguese: "pt",
  portugues: "pt",
  pt: "pt",
  chinese: "zh",
  mandarin: "zh",
  zh: "zh",
  italian: "it",
  it: "it",
  dutch: "nl",
  nl: "nl",
  polish: "pl",
  pl: "pl",
  russian: "ru",
  ru: "ru",
  ukrainian: "uk",
  uk: "uk",
  swedish: "sv",
  sv: "sv",
};

/** A language said by name or code; undefined for anything else (`constructor` is no language). */
function spokenLanguage(word: string): string | undefined {
  return Object.hasOwn(SPOKEN_LANGS, word) ? SPOKEN_LANGS[word] : undefined;
}

/** The languages Whisper's multilingual models listen in, by their codes (whisper.cpp's own list). */
const WHISPER_LANGUAGES =
  "en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt la mi ml cy sk te fa lv bn sr az sl kn et mk br eu is hy ne mn bs kk sq sw gl mr pa si km sn yo so af oc ka be tg sd gu am yi lo uz fo ht ps tk nn mt sa lb my bo tl mg as tt haw ln ha ba jw su yue".split(
    " ",
  );
/** Every code a dictation model here listens in. */
const VOICE_LANGUAGES: ReadonlySet<string> = new Set([...WHISPER_LANGUAGES, ...PARAKEET_V3_LANGUAGES]);

function parseBool(raw: string): boolean | null {
  const clean = raw.trim().toLowerCase().replace(/[.!]+$/, "");
  if (/^(?:on|true|yes|1|enable|enabled|turn on)$/.test(clean)) return true;
  if (/^(?:off|false|no|0|disable|disabled|turn off)$/.test(clean)) return false;
  return null;
}

/** The languages the window comes in: `LANGUAGES` in src/ui/i18n/index.ts (a test keeps the two alike). */
export const APP_LANGUAGES: readonly string[] = ["en", "de", "es", "fr", "pt", "ja", "zh"];

function isResetWord(raw: string): boolean {
  return /^(?:auto|automatic|default|reset|clear|best|none)$/.test(raw.trim().toLowerCase().replace(/[.!]+$/, ""));
}

/** Matches a spoken or typed STT model name against MODEL_CATALOG. */
export function matchCatalogModel(query: string): ModelChoice | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const wanted = squash(trimmed.replace(/^ggml-|\.bin$/gi, ""));
  if (!wanted) return null;

  for (const choice of MODEL_CATALOG) {
    const fileStem = choice.file.replace(/^ggml-|\.bin$/gi, "");
    if (
      choice.id.toLowerCase() === trimmed.toLowerCase() ||
      choice.file.toLowerCase() === trimmed.toLowerCase() ||
      squash(choice.id) === wanted ||
      squash(fileStem) === wanted ||
      squash(choice.id.replace(/-int8$/i, "")) === wanted
    ) {
      return choice;
    }
  }

  // Natural spoken aliases ("parakeet", "parakeet v3", "parakeet v2", "canary", "moonshine", "distil", "turbo").
  const lower = trimmed.toLowerCase();
  if (/\bparakeet\b/.test(lower)) {
    const v2 = /\bv2\b|\benglish\b/.test(lower) && !/\bv3\b/.test(lower);
    return MODEL_CATALOG.find((c) => c.id === (v2 ? "parakeet-tdt-0.6b-v2-int8" : "parakeet-tdt-0.6b-v3-int8")) ?? null;
  }
  if (/\bcanary\b/.test(lower)) return MODEL_CATALOG.find((c) => c.id === "canary-180m-flash-int8") ?? null;
  if (/\bmoonshine\b/.test(lower)) {
    const tiny = /\btiny\b/.test(lower);
    return MODEL_CATALOG.find((c) => c.id === (tiny ? "moonshine-tiny-en-int8" : "moonshine-base-en-int8")) ?? null;
  }
  if (/\bdistil\b/.test(lower)) return MODEL_CATALOG.find((c) => c.id === "distil-small.en") ?? null;
  if (/\bturbo\b|\blarge[- ]?v3\b/.test(lower)) return MODEL_CATALOG.find((c) => c.id === "large-v3-turbo-q5_0") ?? null;
  if (/\bsmall[.\s-]*en\b.*\bq5\b|\bq5\b.*\bsmall[.\s-]*en\b/.test(lower)) return MODEL_CATALOG.find((c) => c.id === "small.en-q5_1") ?? null;
  if (/\bsmall\b.*\bq5\b|\bq5\b.*\bsmall\b/.test(lower)) return MODEL_CATALOG.find((c) => c.id === "small-q5_1") ?? null;

  const partial = MODEL_CATALOG.filter((choice) => squash(choice.id).includes(wanted) || wanted.includes(squash(choice.id)));
  return partial.length === 1 ? partial[0] : null;
}

/** Matches a spoken or typed Piper voice name against VOICE_CATALOG. */
export function matchCatalogVoice(query: string): VoiceChoice | null {
  const trimmed = query.trim().replace(/\.onnx$/i, "");
  if (!trimmed) return null;
  const wanted = squash(trimmed);
  for (const choice of VOICE_CATALOG) {
    if (choice.id.toLowerCase() === trimmed.toLowerCase() || squash(choice.id) === wanted) return choice;
  }
  const partial = VOICE_CATALOG.filter((choice) => squash(choice.id).includes(wanted));
  return partial.length === 1 ? partial[0] : null;
}

export type SettingsAction =
  | {
      op: "viby";
      engine?: string;
      model?: string;
      effort?: string;
      mode?: OrchestratorMode;
      /** Only `false` may be planned by Viby: enabling fullControl stays user-only in Settings → Viby. */
      fullControl?: boolean;
      terse?: boolean;
      commands?: boolean;
      projectsFolder?: string;
      /** Web access on or off (Settings → Viby → Web access). */
      web?: boolean;
      webSearch?: VibyWebSearch;
      /** Partial proactive voice patch (`autoListen` is never settable by Viby). */
      proactiveVoice?: {
        mode?: ProactiveVoiceMode;
        events?: ProactiveVoiceSettings["events"];
        customConditions?: string[];
        quietHours?: Partial<ProactiveVoiceSettings["quietHours"]>;
        cooldownSeconds?: number;
        snoozeMinutes?: number;
      };
      summary: string;
    }
  | {
      op: "computer-use-patch";
      patch: {
        on?: boolean;
        app?: Partial<{ see: boolean; pointer: boolean; keys: boolean }>;
        browser?: Partial<{ see: boolean; pointer: boolean; keys: boolean }>;
        desktop?: Partial<{ see: boolean; pointer: boolean; keys: boolean }>;
        pace?: ComputerUsePace;
        pauseOnMouseMove?: boolean;
        highlightActions?: boolean;
      };
      expands?: boolean;
      summary: string;
    }
  | {
      op: "voice-model";
      /** `""` resets to automatic best-installed selection. */
      model: string;
      /** Catalog id to download automatically when not yet on disk. */
      downloadId?: string;
      summary: string;
    }
  | {
      op: "voice-download";
      kind: "model" | "voice" | "sherpa";
      id: string;
      summary: string;
    }
  | {
      op: "voice-speaker";
      speaker: string;
      downloadId?: string;
      summary: string;
    }
  | {
      op: "voice-patch";
      patch: Partial<{
        language: string;
        talkBack: boolean;
        talkOver: "auto" | "always" | "never";
        keys: DictateKeys;
        mouseButton: "off" | "back" | "forward" | "middle";
        sendButton: "off" | "pointer" | "always";
        agent: string;
      }>;
      summary: string;
    }
  | {
      op: "voice-stop-download";
      summary: string;
    }
  | {
      op: "security-patch";
      patch: Partial<SecuritySettings>;
      summary: string;
    }
  | {
      op: "protected-paths";
      mode: "add" | "remove" | "set" | "reset";
      paths: string[];
      summary: string;
    }
  | {
      op: "rail";
      mode: "hide" | "show" | "order" | "position";
      views: string[];
      position?: "left" | "top";
      summary: string;
    }
  | {
      op: "engines-recheck";
      summary: string;
    }
  | {
      op: "engine-save";
      /** The CLI as the step names it. For one already saved, only the `named` fields are new (see mergedEngineRow). */
      row: EngineRow;
      named: EngineFields;
      summary: string;
    }
  | {
      op: "engine-remove";
      id: string;
      summary: string;
    }
  | {
      op: "app-patch";
      patch: Record<string, unknown>;
      autostart?: boolean;
      /** Turning on a networked service (planLimits, companion, sync) waits for Go in a voice call. */
      networkOn?: boolean;
      summary: string;
    };

/** Which of a CLI's fields a settings step names; the rest of a saved CLI stay as they are. */
export interface EngineFields {
  label: boolean;
  bin: boolean;
  args: boolean;
  promptArgs: boolean;
  continueArgs: boolean;
}

/** A saved CLI as far as it is known: a card's own check has no arguments to go by. */
type SavedEngine = { label: string; bin?: string; args?: readonly string[]; promptArgs?: readonly string[]; continueArgs?: readonly string[] };

/**
 * The CLI a settings step saves: the fields it names, over what is saved for that CLI now. An edit
 * that names only new arguments keeps the program, and how prompts and Continue reach it.
 */
export function mergedEngineRow(action: { row: EngineRow; named: EngineFields }, saved: SavedEngine | undefined): EngineRow {
  if (!saved) return action.row;
  const { row, named } = action;
  const promptArgs = named.promptArgs ? row.promptArgs : saved.promptArgs;
  const continueArgs = named.continueArgs ? row.continueArgs : saved.continueArgs;
  return {
    id: row.id,
    label: named.label ? row.label : saved.label,
    bin: named.bin ? row.bin : (saved.bin ?? row.bin),
    args: [...(named.args ? row.args : (saved.args ?? []))],
    ...(promptArgs?.length ? { promptArgs: [...promptArgs] } : {}),
    ...(continueArgs?.length ? { continueArgs: [...continueArgs] } : {}),
  };
}

/**
 * One line of what a settings step saves, for the plan card. A step that saves something a
 * computer later runs or sends (a CLI's arguments, a server's command, a shell, a nudge, a path)
 * shows all of it, never cut short, so Go is pressed knowing what it approves.
 */
export interface SettingsDetail {
  /** Which line it is; the card has the word for it (`orch.detail.<kind>`). */
  kind: "program" | "name" | "args" | "promptArgs" | "continueArgs" | "command" | "shell" | "address" | "folder" | "paths" | "nudges";
  /** All of the new value; "" when there is none. A list has one entry to a line. */
  value: string;
  /** What is saved now, when that is known and is something else. */
  was?: string;
}

/** Kinds whose saved value may hold a key someone typed in: the new value is shown as it is, the old one with keys blanked. */
const MAY_HOLD_KEYS: ReadonlySet<SettingsDetail["kind"]> = new Set(["args", "promptArgs", "continueArgs", "command"]);

function detail(kind: SettingsDetail["kind"], value: string, was?: string): SettingsDetail {
  if (was === undefined || was === value) return { kind, value };
  return { kind, value, was: MAY_HOLD_KEYS.has(kind) ? maskCommandSecrets(was) : was };
}

/** What a settings step saves, line by line, when its one-line summary can't hold it; [] for a switch or a pick. */
export function settingsStepDetails(action: SettingsAction, context: SettingsValidationContext): SettingsDetail[] {
  const now = context.settings;
  if (action.op === "engine-save") {
    const saved = context.engines.find((item) => item.id === action.row.id);
    const row = mergedEngineRow(action, saved);
    // Where the saved arguments aren't known, only what the step names can be shown as it will be.
    const known = !saved || saved.args !== undefined;
    const before = (list: readonly string[] | undefined) => (saved && known ? joinArgs([...(list ?? [])]) : undefined);
    return [
      detail("program", row.bin, saved?.bin),
      ...(row.label !== (saved ? saved.label : row.id) ? [detail("name", row.label, saved?.label)] : []),
      ...(known || action.named.args ? [detail("args", joinArgs(row.args), before(saved?.args))] : []),
      ...(known || action.named.promptArgs ? [detail("promptArgs", joinArgs(row.promptArgs), before(saved?.promptArgs))] : []),
      ...(known || action.named.continueArgs ? [detail("continueArgs", joinArgs(row.continueArgs), before(saved?.continueArgs))] : []),
    ];
  }
  if (action.op === "protected-paths") {
    const listed = now?.security?.protectedPaths;
    return [detail("paths", action.paths.join("\n"), action.mode === "set" || action.mode === "reset" ? listed?.join("\n") : undefined)];
  }
  if (action.op === "viby") {
    return action.projectsFolder ? [detail("folder", action.projectsFolder, now?.viby.projectsFolder)] : [];
  }
  if (action.op !== "app-patch") return [];
  const lines: SettingsDetail[] = [];
  const patch = action.patch;
  if (typeof patch.defaultShell === "string") lines.push(detail("shell", patch.defaultShell, now?.app.defaultShell));
  const nudges = (patch.companion as { nudges?: string[] } | undefined)?.nudges;
  if (nudges) lines.push(detail("nudges", nudges.join("\n"), now?.app.companion.nudges?.join("\n")));
  const local = patch.local as { url?: string; server?: { program?: string; models?: string; presets?: string; extraArgs?: string; command?: string } } | undefined;
  if (typeof local?.url === "string") lines.push(detail("address", local.url, now?.local?.url));
  const server = local?.server;
  const saved = now?.local?.server;
  if (typeof server?.program === "string") lines.push(detail("program", server.program, saved?.program));
  if (typeof server?.models === "string") lines.push(detail("folder", server.models, saved?.models));
  if (typeof server?.presets === "string") lines.push(detail("folder", server.presets, saved?.presets));
  if (typeof server?.extraArgs === "string") lines.push(detail("args", server.extraArgs, saved?.extraArgs));
  if (typeof server?.command === "string") lines.push(detail("command", server.command, saved?.command));
  return lines;
}

/** A settings step's `details`, to spread onto it: there only when it has lines to show. */
export function settingsDetailsField(action: SettingsAction | null, context: SettingsValidationContext): { details?: SettingsDetail[] } {
  const details = action ? settingsStepDetails(action, context) : [];
  return details.length ? { details } : {};
}

export interface SettingsStepInput {
  target?: string;
  prompt?: string;
  engine?: string;
  engineId?: string;
  model?: string;
  effort?: string;
  folder?: string;
  branch?: string;
  name?: string;
  options?: string;
}

export interface SettingsValidationContext {
  /** `args` and the two after it are there where the saved CLIs are known in full (the main process); a card's own check goes without. */
  engines: ReadonlyArray<{ id: string; label: string; available: boolean; bin?: string; args?: readonly string[]; promptArgs?: readonly string[]; continueArgs?: readonly string[] }>;
  agents?: ReadonlyArray<{ id: string; name: string }>;
  settings?: PlanSettingsContext;
}

function matchEngine(query: string, engines: SettingsValidationContext["engines"]): SettingsValidationContext["engines"][number] | null {
  const cleaned = cleanQuery(query);
  const wanted = squash(cleaned);
  if (!wanted) return null;
  const exact = engines.filter((e) => squash(e.id) === wanted || squash(e.label) === wanted);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return null;
  const prefix = engines.filter((e) => squash(e.label).startsWith(wanted) || squash(e.id).startsWith(wanted));
  if (prefix.length === 1) return prefix[0];
  if (prefix.length > 1) return fuzzyMatchName(cleaned, prefix, (e) => [e.id, e.label], true, { engineAliases: true });
  return fuzzyMatchName(cleaned, engines, (e) => [e.id, e.label], true, { engineAliases: true });
}

/** A model id from a local server, one line and never a CLI flag; "" otherwise. */
function cleanLocalModelId(raw: string): string {
  const trimmed = raw.trim();
  return !trimmed || trimmed.length > 160 || /[\r\n\0]/.test(trimmed) || trimmed.startsWith("-") ? "" : trimmed;
}

/** Normalize a local or home-network server address; returns "" when invalid. */
function normalizeLocalServerUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0\s]/.test(trimmed)) return "";
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return "";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
  if (parsed.username || parsed.password || !parsed.hostname) return "";
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

/** Single-line non-empty setting up to `max` characters; "" otherwise. */
function cleanSingleLine(raw: string, max: number): string {
  const trimmed = raw.trim();
  return !trimmed || trimmed.length > max || /[\r\n\0]/.test(trimmed) ? "" : trimmed;
}

/** Whether shell-style single/double quotes in an extra-args string are balanced. */
function hasBalancedQuotes(line: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === '"') quote = null;
      else if (ch === "\\" && i + 1 < line.length && /["\\$`]/.test(line[i + 1])) i += 1;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "\\" && i + 1 < line.length) {
      i += 1;
    }
  }
  return quote === null;
}

/** LOCAL_ENGINE_ID in ./local.ts, which can't be imported here (it imports the plan's own module). */
const LOCAL_ID = "local";

function isPlannerRow(row: Pick<EngineRow, "id" | "bin">): boolean {
  if (row.id === LOCAL_ID) return true;
  const name = `${row.id} ${(row.bin ?? "").split("/").pop() ?? ""}`.toLowerCase();
  return /\b(?:grok|claude|codex|agy)\b|antigravity/.test(name);
}

function parseApprovalMode(raw: string, allowAmbiguous = false): OrchestratorMode | null {
  const clean = raw.trim().toLowerCase().replace(/[.!]+$/, "").replace(/\s+/g, " ");
  if (/^(?:plan|show|show me first|ask|ask all|ask always|ask for everything|ask before everything|everything|always ask|review|wait)$/.test(clean)) {
    return "plan";
  }
  if (
    /^(?:go|just go|risky|ask risky|ask only for risky|ask only for risky actions|ask for risky|ask for risky actions|ask for risky only|risky only|only risky|balanced|normal)$/.test(
      clean,
    ) ||
    (allowAmbiguous && clean === "default")
  ) {
    return "go";
  }
  if (
    /^(?:never|never ask|never ask for approval|always|always go|all|no ask|no approval|no confirmations?|immediate|immediately|full auto|autonomous)$/.test(
      clean,
    ) ||
    (allowAmbiguous && clean === "auto")
  ) {
    return "never";
  }
  return null;
}

/**
 * Why Viby won't put dictation on these keys, or null when it may ask to. A key on its own, a plain
 * Ctrl+letter (the terminal's own: Ctrl+C, Ctrl+D, Ctrl+Z), the terminal's copy and paste, and the
 * desktop's window keys already do something everywhere; a person can still pick one in Settings.
 */
function takenKeys(keys: DictateKeys): string | null {
  const label = dictateKeysLabel(keys);
  const letterOrDigit = /^(?:Key[A-Z]|Digit[0-9])$/.test(keys.code);
  if (!keys.ctrl && !keys.alt && !keys.meta) return `${label} on its own already does something in most programs`;
  if (keys.ctrl && !keys.alt && !keys.meta && !keys.shift && letterOrDigit) return `${label} is already the terminal's or the clipboard's`;
  if (keys.ctrl && keys.shift && !keys.alt && !keys.meta && (keys.code === "KeyC" || keys.code === "KeyV")) return `${label} is already the terminal's copy and paste`;
  if (keys.alt && !keys.ctrl && !keys.meta && (keys.code === "Tab" || keys.code === "F4")) return `${label} is already the desktop's`;
  if (keys.ctrl && keys.alt && (keys.code === "Delete" || keys.code === "Backspace" || /^F(?:[1-9]|1[0-2])$/.test(keys.code))) return `${label} is already the system's`;
  return null;
}

/**
 * Whether a Protected path is nothing but the home folder, the root or wildcards. Viby won't add
 * one: it would put every project off limits, routines and Viby's own commands would stop, and
 * only a person could take it back out.
 */
function coversEverything(pattern: string): boolean {
  const rest = pattern
    .trim()
    .replace(/^(?:~|\$\{?HOME\}?)(?=\/|$)/, "")
    .replace(/[*?/]/g, "");
  return rest === "" || rest === "." || rest === "..";
}

function parseTerseFlag(raw: string): boolean | null {
  const b = parseBool(raw);
  if (b !== null) return b;
  const clean = raw.trim().toLowerCase().replace(/[.!]+$/, "");
  if (/^(?:terse|brief|short|concise|quiet|compact)$/.test(clean)) return true;
  if (/^(?:verbose|full|detailed|chatty|long|normal)$/.test(clean)) return false;
  return null;
}

/**
 * Parses a `settings` step into a concrete `SettingsAction`, or returns `{ issue, asked }` when
 * something named by the step is unknown or unsupported.
 */
export function resolveSettingsStep(
  input: SettingsStepInput,
  context: SettingsValidationContext,
): { action: SettingsAction; issue: null; asked: string } | { action: null; issue: "engine" | "engineMissing" | "effort" | "folder" | "prompt"; asked: string } {
  const rawTarget = (input.target ?? "").trim();
  const key = squash(rawTarget);
  const value = (input.prompt ?? "").trim();
  const engineArg = (input.engineId || input.engine || "").trim();
  const modelArg = (input.model ?? "").trim();
  const effortArg = (input.effort ?? "").trim().toLowerCase();
  const folderArg = (input.folder ?? "").trim();
  const opts = parseOptions(input.options);

  const fullControl = Boolean(context.settings?.viby?.fullControl);

  // Computer use permissions stay user-only in Settings → Computer use unless the person opted into full Viby self-control.
  const cuMatch = /^(?:computeruse|computer|screenpermissions?|desktopcomputeruse|appcomputeruse|browsercomputeruse)(.*)$/.exec(key);
  if (cuMatch) {
    if (!fullControl) {
      return { action: null, issue: "prompt", asked: rawTarget || "computerUse" };
    }
    const sub = key.replace(/^(?:computeruse|computer|screenpermissions?)/, "");
    if (/^(?:pace|speed)$/.test(sub)) {
      const clean = squash(value);
      const pace: ComputerUsePace | null =
        clean === "fastest" || clean === "fast"
          ? "fastest"
          : clean === "balanced" || clean === "default" || clean === "normal"
            ? "balanced"
            : clean === "careful" || clean === "slow"
              ? "careful"
              : null;
      if (!pace) return { action: null, issue: "prompt", asked: value || "computerUse.pace" };
      const summary = `Computer use pace · ${pace}`;
      return { action: { op: "computer-use-patch", patch: { pace }, expands: false, summary }, issue: null, asked: summary };
    }
    if (/^(?:pauseonmousemove|mousemoveoverride|humanoverride)$/.test(sub)) {
      const flag = parseBool(value);
      if (flag === null) return { action: null, issue: "prompt", asked: value || "computerUse.pauseOnMouseMove" };
      const summary = `Pause on mouse move · ${flag ? "on" : "off"}`;
      return { action: { op: "computer-use-patch", patch: { pauseOnMouseMove: flag }, expands: !flag, summary }, issue: null, asked: summary };
    }
    if (/^(?:highlightactions|highlights|actionhighlights)$/.test(sub)) {
      const flag = parseBool(value);
      if (flag === null) return { action: null, issue: "prompt", asked: value || "computerUse.highlightActions" };
      const summary = `Highlight actions · ${flag ? "on" : "off"}`;
      return { action: { op: "computer-use-patch", patch: { highlightActions: flag }, expands: false, summary }, issue: null, asked: summary };
    }
    const surfaceGrant = /^(app|browser|desktop)(?:computeruse)?(see|pointer|click|scroll|keys|type|keyboard)?$/.exec(sub);
    if (surfaceGrant) {
      const surface = surfaceGrant[1] as "app" | "browser" | "desktop";
      const rawGrant = surfaceGrant[2];
      const grantKey: "see" | "pointer" | "keys" | null = !rawGrant
        ? null
        : rawGrant === "see"
          ? "see"
          : rawGrant === "pointer" || rawGrant === "click" || rawGrant === "scroll"
            ? "pointer"
            : "keys";
      const flag = parseBool(value) ?? (squash(value) === "all" ? true : squash(value) === "none" ? false : null);
      if (flag === null) return { action: null, issue: "prompt", asked: value || rawTarget };
      const part = grantKey ? { [grantKey]: flag } : { see: flag, pointer: flag, keys: flag };
      const summary = `Computer use · ${surface}${grantKey ? `.${grantKey}` : ""} · ${flag ? "on" : "off"}`;
      return { action: { op: "computer-use-patch", patch: { [surface]: part }, expands: flag, summary }, issue: null, asked: summary };
    }
    if (sub === "" || sub === "on" || sub === "enabled") {
      const flag = parseBool(value) ?? (squash(value) === "all" ? true : squash(value) === "none" ? false : null);
      if (flag === null) return { action: null, issue: "prompt", asked: value || "computerUse" };
      const patch = squash(value) === "all"
        ? { on: true, app: { see: true, pointer: true, keys: true }, browser: { see: true, pointer: true, keys: true }, desktop: { see: true, pointer: true, keys: true } }
        : { on: flag };
      const summary = `Computer use · ${squash(value) === "all" ? "all on" : flag ? "on" : "off"}`;
      return { action: { op: "computer-use-patch", patch, expands: flag, summary }, issue: null, asked: summary };
    }
    return { action: null, issue: "prompt", asked: rawTarget || "computerUse" };
  }

  // Credentials, pairing tokens, and one-shot security actions stay user-only in Settings.
  if (
    key === "security" ||
    /^(?:security)?(?:passcode|pin|passphrase|lockdown|safemode|keyring|auditlog)$/.test(key) ||
    /^(?:companiontoken|phonetoken|pairingcode|companiondevices|paireddevices|pairedphones)$/.test(key) ||
    (!fullControl && /^(?:companionscreen|phonescreen|remotescreen)$/.test(key))
  ) {
    return { action: null, issue: "prompt", asked: rawTarget || "security" };
  }

  if (/^(?:companionscreen|phonescreen|remotescreen)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "companion.screen" };
    const summary = `Remote screen · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { companion: { screen: flag } }, networkOn: flag, summary }, issue: null, asked: summary };
  }

  // Viby can only turn full self-control off; turning it on always stays user-only in Settings → Viby.
  if (/^(?:viby|vibey|maestro|orchestrator)?(?:fullcontrol|fullselfcontrol|selfcontrol)$/.test(key)) {
    const flag = parseBool(value);
    if (flag !== false) return { action: null, issue: "prompt", asked: rawTarget || "viby.fullControl" };
    const summary = "Viby full self-control · off";
    return { action: { op: "viby", fullControl: false, summary }, issue: null, asked: summary };
  }

  // Automatic microphone listening after proactive calls stays strictly user-only (Step-Up gated).
  if (/^(?:viby|vibey|maestro|orchestrator)?(?:proactive|proactivevoice)?autolisten$/.test(key)) {
    return { action: null, issue: "prompt", asked: rawTarget || "proactiveVoice.autoListen" };
  }

  // Proactive voice calling with Watch (all keys except autoListen).
  if (/^(?:viby|vibey|maestro|orchestrator)?proactivevoice(?:mode)?$/.test(key)) {
    const clean = squash(value);
    const mode: ProactiveVoiceMode | null =
      clean === "off" || clean === "none" || clean === "disabled"
        ? "off"
        : clean === "important" || clean === "importantonly" || clean === "blockers"
          ? "important"
          : clean === "custom" || clean === "conditions"
            ? "custom"
            : null;
    if (!mode) return { action: null, issue: "prompt", asked: value || "viby.proactiveVoice" };
    const summary = `Proactive voice · ${mode}`;
    return { action: { op: "viby", proactiveVoice: { mode }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?proactive(?:voice)?events$/.test(key)) {
    if (!value || isResetWord(value)) {
      const events = isResetWord(value) ? [...PROACTIVE_EVENT_KINDS].slice(0, 3) : [];
      if (!value) return { action: null, issue: "prompt", asked: "viby.proactiveEvents" };
      const summary = `Proactive events · ${events.join(", ")}`;
      return { action: { op: "viby", proactiveVoice: { events }, summary }, issue: null, asked: summary };
    }
    const rawItems = value.split(/[\s,;|]+/).map((item) => item.trim().toLowerCase()).filter(Boolean);
    const events = normalizeEventKinds(rawItems, []);
    if (!events.length) return { action: null, issue: "prompt", asked: value };
    const summary = `Proactive events · ${events.join(", ")}`;
    return { action: { op: "viby", proactiveVoice: { events }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?proactive(?:voice)?(?:custom)?conditions$/.test(key)) {
    const cleared = /^(?:none|clear|empty|off|reset)$/i.test(value.trim());
    const customConditions = cleared ? [] : normalizeCustomConditions(value.split(/[;|\n]+/));
    if (!cleared && !customConditions.length) return { action: null, issue: "prompt", asked: "viby.proactiveConditions" };
    const summary = customConditions.length ? `Proactive conditions · ${customConditions.join("; ")}` : "Proactive conditions · cleared";
    return { action: { op: "viby", proactiveVoice: { customConditions }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?(?:proactivevoice)?quiethours(?:enabled)?$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "viby.quietHours" };
    const summary = `Quiet hours · ${flag ? "on" : "off"}`;
    return { action: { op: "viby", proactiveVoice: { quietHours: { enabled: flag } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?(?:proactivevoice)?quiethoursstart$/.test(key)) {
    const clock = value.trim();
    if (!isValidClockHHMM(clock)) return { action: null, issue: "prompt", asked: clock || "viby.quietHoursStart" };
    const summary = `Quiet hours start · ${clock}`;
    return { action: { op: "viby", proactiveVoice: { quietHours: { start: clock } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?(?:proactivevoice)?quiethoursend$/.test(key)) {
    const clock = value.trim();
    if (!isValidClockHHMM(clock)) return { action: null, issue: "prompt", asked: clock || "viby.quietHoursEnd" };
    const summary = `Quiet hours end · ${clock}`;
    return { action: { op: "viby", proactiveVoice: { quietHours: { end: clock } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?proactive(?:voice)?cooldown(?:seconds)?$/.test(key)) {
    const seconds = Number(value.trim());
    if (!Number.isFinite(seconds) || seconds < MIN_COOLDOWN_SECONDS || seconds > MAX_COOLDOWN_SECONDS) {
      return { action: null, issue: "prompt", asked: value || "viby.proactiveCooldown" };
    }
    const rounded = Math.round(seconds);
    const summary = `Proactive cooldown · ${rounded}s`;
    return { action: { op: "viby", proactiveVoice: { cooldownSeconds: rounded }, summary }, issue: null, asked: summary };
  }

  if (/^(?:viby|vibey|maestro|orchestrator)?proactive(?:voice)?snooze(?:minutes)?$/.test(key)) {
    const minutes = Number(value.trim());
    if (!Number.isFinite(minutes) || minutes < MIN_SNOOZE_MINUTES || minutes > MAX_SNOOZE_MINUTES) {
      return { action: null, issue: "prompt", asked: value || "viby.proactiveSnoozeMinutes" };
    }
    const rounded = Math.round(minutes);
    const summary = `Proactive snooze · ${rounded}m`;
    return { action: { op: "viby", proactiveVoice: { snoozeMinutes: rounded }, summary }, issue: null, asked: summary };
  }

  // 0. Security & privacy settings (approval/risk policy holds weakening/broad changes for Go;
  //    Step-Up Auth and anti-lockout invariants are enforced when the step runs).
  const secKey = key.startsWith("security") ? key.slice("security".length) : key;

  if (/^(?:privacymode|streamermode|privacy)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "streamerMode" };
    const summary = `Privacy / Streamer Mode · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { privacyMode: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:secretscrubbing|scrubsecrets)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "secretScrubbing" };
    const summary = `Secret scrubbing · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { secretScrubbing: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:controlsocketpolicy|controlsocket)$/.test(secKey)) {
    const clean = squash(value);
    const policy: ControlSocketPolicy | null =
      clean === "full" || clean === "all"
        ? "full"
        : clean === "voiceonly" || clean === "voice"
          ? "voice-only"
          : clean === "off" || clean === "none" || clean === "disabled"
            ? "off"
            : null;
    if (!policy) return { action: null, issue: "prompt", asked: value || "controlSocketPolicy" };
    const summary = `Control socket · ${policy}`;
    return { action: { op: "security-patch", patch: { controlSocketPolicy: policy }, summary }, issue: null, asked: summary };
  }

  if (/^(?:companionreadonly|phonereadonly|readonlyphone)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "companionReadOnly" };
    const summary = `Read-only Phone Mode · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { companionReadOnly: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:companionpausewhenlocked|phonepausewhenlocked|pausephonewhenlocked)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "companionPauseWhenLocked" };
    const summary = `Pause Phone while locked · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { companionPauseWhenLocked: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:companioncodeexpires|pairingcodeexpires|expiringcodes|expiringpairingcodes)$/.test(secKey)) {
    if (!fullControl) return { action: null, issue: "prompt", asked: rawTarget || "companionCodeExpires" };
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "companionCodeExpires" };
    const summary = `Pairing codes expire after 5 minutes · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { companionCodeExpires: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:dockephemeral|ephemeraldock|ephemeralbrowserdock)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "dockEphemeral" };
    const summary = `Ephemeral Browser Dock · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { dockEphemeral: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:docklocalhostonly|localhostonlydock|restrictdocktolocalhost)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "dockLocalhostOnly" };
    const summary = `Browser Dock localhost only · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { dockLocalhostOnly: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:strictoffline|offlinemode|zeronetwork|zeronetworkmode)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "strictOffline" };
    const summary = `Strict Offline Mode · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { strictOffline: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:protectedpathsreset|resetprotectedpaths|notouchzonesreset)$/.test(secKey)) {
    const summary = "Protected paths · reset to defaults";
    return { action: { op: "protected-paths", mode: "reset", paths: [...DEFAULT_PROTECTED_PATHS], summary }, issue: null, asked: summary };
  }

  if (/^(?:protectedpathsadd|addprotectedpath|addprotectedpaths|notouchzonesadd)$/.test(secKey)) {
    const raw = (folderArg || value).trim();
    const paths = normalizeProtectedPathList(raw.split(/[\n,;]+/), []);
    if (!paths.length) return { action: null, issue: "prompt", asked: raw || "protectedPaths.add" };
    const all = paths.find(coversEverything);
    if (all) return { action: null, issue: "prompt", asked: `${all} would put everything off limits` };
    const summary = `Protected paths · add ${paths.join(", ")}`;
    return { action: { op: "protected-paths", mode: "add", paths, summary }, issue: null, asked: summary };
  }

  if (/^(?:protectedpathsremove|removeprotectedpath|removeprotectedpaths|notouchzonesremove)$/.test(secKey)) {
    const raw = (folderArg || value).trim();
    const paths = normalizeProtectedPathList(raw.split(/[\n,;]+/), []);
    if (!paths.length) return { action: null, issue: "prompt", asked: raw || "protectedPaths.remove" };
    const summary = `Protected paths · remove ${paths.join(", ")}`;
    return { action: { op: "protected-paths", mode: "remove", paths, summary }, issue: null, asked: summary };
  }

  if (/^(?:protectedpaths|notouchzones)$/.test(secKey)) {
    const raw = (folderArg || value).trim();
    if (!raw) return { action: null, issue: "prompt", asked: "protectedPaths" };
    if (/^(?:default|defaults|reset)$/i.test(raw)) {
      const summary = "Protected paths · reset to defaults";
      return { action: { op: "protected-paths", mode: "reset", paths: [...DEFAULT_PROTECTED_PATHS], summary }, issue: null, asked: summary };
    }
    if (/^(?:none|clear|empty|off)$/i.test(raw)) {
      const summary = "Protected paths · clear all";
      return { action: { op: "protected-paths", mode: "set", paths: [], summary }, issue: null, asked: summary };
    }
    const paths = normalizeProtectedPathList(raw.split(/[\n,;]+/), []);
    if (!paths.length) return { action: null, issue: "prompt", asked: raw };
    const all = paths.find(coversEverything);
    if (all) return { action: null, issue: "prompt", asked: `${all} would put everything off limits` };
    const summary = `Protected paths · ${paths.join(", ")}`;
    return { action: { op: "protected-paths", mode: "set", paths, summary }, issue: null, asked: summary };
  }

  if (/^(?:lockenabled|applock)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "lockEnabled" };
    const summary = `App Lock · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { lockEnabled: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:lockonlaunch)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "lockOnLaunch" };
    const summary = `Lock on launch · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { lockOnLaunch: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:lockonclosetotray)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "lockOnCloseToTray" };
    const summary = `Lock on close to tray · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { lockOnCloseToTray: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:lockonsystemlock)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "lockOnSystemLock" };
    const summary = `Lock on OS lock or sleep · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { lockOnSystemLock: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:idlelockminutes|idlelock|autolock)$/.test(secKey)) {
    const clean = value.trim().toLowerCase().replace(/[.!]+$/, "");
    let minutes: IdleLockMinutes | null = null;
    if (/^(?:0|off|none|never|disable|disabled)$/.test(clean)) {
      minutes = 0;
    } else {
      const numRaw = clean.replace(/\s*(?:m|min|mins|minute|minutes)$/, "").trim();
      const num = numRaw && /^\d+$/.test(numRaw) ? Number(numRaw) : Number.NaN;
      if (IDLE_LOCK_OPTIONS.includes(num as IdleLockMinutes)) minutes = num as IdleLockMinutes;
    }
    if (minutes === null) return { action: null, issue: "prompt", asked: value || "idleLockMinutes (0, 5, 15, or 30)" };
    const summary = `Idle auto-lock · ${minutes === 0 ? "off" : `${minutes} min`}`;
    return { action: { op: "security-patch", patch: { idleLockMinutes: minutes }, summary }, issue: null, asked: summary };
  }

  if (/^(?:systemauthenabled|systemauth)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "systemAuthEnabled" };
    const summary = `System password / fingerprint unlock · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { systemAuthEnabled: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:pauseremotewhenlocked|pauseremote)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "pauseRemoteWhenLocked" };
    const summary = `Pause remote & autonomous triggers while locked · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { pauseRemoteWhenLocked: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:redactnotificationswhenlocked|redactnotifications|hidenotificationswhenlocked)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "redactNotificationsWhenLocked" };
    const summary = `Hide notification details while locked · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { redactNotificationsWhenLocked: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:stepupauth|stepup)$/.test(secKey)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "stepUpAuth" };
    const summary = `Step-Up Auth · ${flag ? "on" : "off"}`;
    return { action: { op: "security-patch", patch: { stepUpAuth: flag }, summary }, issue: null, asked: summary };
  }

  // 1. Viby / Orchestrator self-configuration
  const isVibyRoot =
    (!key && Boolean(engineArg || modelArg || effortArg)) ||
    /^(?:viby|vibey|maestro|orchestrator|self|planner)$/.test(key);
  const isVibySub =
    /^(?:viby|vibey|maestro|orchestrator)(?:engine|planner|cli|model|effort|reasoningeffort|mode|approval|approvals|approvalmode|terse|tersereplies|concise|commands|headlesscommands|terminalcommands|projectsfolder|projects|folder|web|webaccess|websearch|websearchprovider|searchprovider|browsing|internet|internetaccess)$/.test(
      key,
    ) || /^(?:approval|approvals|approvalmode|terse|tersereplies|commands|headlesscommands|web|webaccess|websearch|websearchprovider|searchprovider|internetaccess)$/.test(key);

  if (isVibyRoot || isVibySub) {
    let engine: string | undefined;
    let model: string | undefined;
    let effort: string | undefined;
    let mode: OrchestratorMode | undefined;
    let terse: boolean | undefined;
    let commands: boolean | undefined;
    let projectsFolder: string | undefined;
    let web: boolean | undefined;
    let webSearch: VibyWebSearch | undefined;

    if (/(?:commands|headlesscommands|terminalcommands)$/.test(key)) {
      const onOff = parseBool(value);
      if (onOff === null) return { action: null, issue: "prompt", asked: value || "Viby commands" };
      commands = onOff;
    } else if (/(?:web|webaccess|websearch|websearchprovider|searchprovider|browsing|internet|internetaccess)$/.test(key)) {
      // "viby.web: off", "viby.webSearch: brave", or "viby.web: on" + options: "search=brave".
      const onOff = parseBool(value);
      const valueProvider = normalizeWebSearch(value);
      const optProvider = normalizeWebSearch(opts.str("search") ?? "");
      if (onOff !== null) {
        web = onOff;
        if (optProvider) webSearch = optProvider;
      } else if (valueProvider ?? optProvider) {
        webSearch = (valueProvider ?? optProvider)!;
      } else {
        return { action: null, issue: "prompt", asked: value || "Viby web access" };
      }
    } else if (key.endsWith("engine") || key.endsWith("planner") || key.endsWith("cli") || (key === "planner" && value)) {
      const askedEngine = engineArg || value;
      if (!askedEngine) return { action: null, issue: "engine", asked: rawTarget || "planner" };
      if (isResetWord(askedEngine)) {
        engine = "";
        model = "";
        effort = "";
      } else {
        const matched = matchEngine(askedEngine, context.engines);
        if (!matched || !isPlannerRow({ id: matched.id, bin: matched.bin ?? matched.id })) {
          return { action: null, issue: "engine", asked: askedEngine };
        }
        if (!matched.available) return { action: null, issue: "engineMissing", asked: matched.label };
        engine = matched.id;
      }
      if (modelArg) model = isResetWord(modelArg) ? "" : cleanModel(modelArg);
      if (effortArg) effort = isResetWord(effortArg) ? "" : effortArg;
    } else if (key.endsWith("model")) {
      const askedModel = modelArg || value;
      if (!askedModel) return { action: null, issue: "prompt", asked: "Viby model" };
      if (isResetWord(askedModel)) model = "";
      else {
        const cleaned = cleanModel(askedModel);
        if (!cleaned) return { action: null, issue: "prompt", asked: askedModel };
        model = cleaned;
      }
    } else if (key.endsWith("effort") || key.endsWith("reasoningeffort")) {
      const askedEffort = (effortArg || value).toLowerCase();
      if (!askedEffort) return { action: null, issue: "effort", asked: "Viby effort" };
      effort = isResetWord(askedEffort) ? "" : askedEffort;
    } else if (key.endsWith("mode") || key.endsWith("approval") || key.endsWith("approvals") || key.endsWith("approvalmode")) {
      const parsedMode = parseApprovalMode(value, true);
      if (!parsedMode) return { action: null, issue: "prompt", asked: value || "Viby mode" };
      mode = parsedMode;
    } else if (key.endsWith("terse") || key.endsWith("tersereplies") || key.endsWith("concise")) {
      const parsedTerse = parseTerseFlag(value);
      if (parsedTerse === null) return { action: null, issue: "prompt", asked: value || "Viby terse replies" };
      terse = parsedTerse;
    } else if (key.endsWith("projectsfolder") || key.endsWith("projects") || key.endsWith("folder")) {
      const askedFolder = folderArg || value;
      if (!askedFolder) return { action: null, issue: "folder", asked: "projects folder" };
      if (isResetWord(askedFolder)) projectsFolder = "";
      else if ((askedFolder.startsWith("/") || askedFolder.startsWith("~/")) && !askedFolder.split("/").includes("..")) projectsFolder = askedFolder;
      else return { action: null, issue: "folder", asked: askedFolder };
    } else {
      // Root `target: "viby"` with one or more fields
      const optMode = opts.str("mode") ?? opts.str("approval");
      if (optMode) {
        const parsedMode = parseApprovalMode(optMode, true);
        if (!parsedMode) return { action: null, issue: "prompt", asked: optMode };
        mode = parsedMode;
      }
      const optTerse = opts.str("terse");
      if (optTerse !== undefined) {
        const parsedTerse = parseTerseFlag(optTerse);
        if (parsedTerse === null) return { action: null, issue: "prompt", asked: optTerse };
        terse = parsedTerse;
      }
      if (engineArg) {
        if (isResetWord(engineArg)) {
          engine = "";
        } else {
          const matched = matchEngine(engineArg, context.engines);
          if (!matched || !isPlannerRow({ id: matched.id, bin: matched.bin ?? matched.id })) {
            return { action: null, issue: "engine", asked: engineArg };
          }
          if (!matched.available) return { action: null, issue: "engineMissing", asked: matched.label };
          engine = matched.id;
        }
      }
      if (modelArg) {
        if (isResetWord(modelArg)) model = "";
        else {
          const cleaned = cleanModel(modelArg);
          if (!cleaned) return { action: null, issue: "prompt", asked: modelArg };
          model = cleaned;
        }
      }
      if (effortArg) {
        effort = isResetWord(effortArg) ? "" : effortArg;
      }
      if (folderArg) {
        if (isResetWord(folderArg)) projectsFolder = "";
        else if ((folderArg.startsWith("/") || folderArg.startsWith("~/")) && !folderArg.split("/").includes("..")) projectsFolder = folderArg;
        else return { action: null, issue: "folder", asked: folderArg };
      }
      if (value) {
        const lower = value.toLowerCase();
        const maybeMode = parseApprovalMode(value);
        if (maybeMode && mode === undefined) mode = maybeMode;
        else if (!engineArg && !modelArg && !effortArg) {
          const maybeEngine = matchEngine(value, context.engines);
          if (maybeEngine && isPlannerRow({ id: maybeEngine.id, bin: maybeEngine.bin ?? maybeEngine.id })) {
            if (!maybeEngine.available) return { action: null, issue: "engineMissing", asked: maybeEngine.label };
            engine = maybeEngine.id;
          } else if (isResetWord(value)) {
            // "default" is the model going back to the CLI's own, not a model called "default".
            model = "";
          } else if (/^(?:off|none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(lower)) {
            // An effort level said on its own ("medium") is the effort, not a model of that name,
            // which every later planning turn would fail on.
            effort = lower;
          } else {
            const cleaned = cleanModel(value);
            if (cleaned) model = cleaned;
            else return { action: null, issue: "prompt", asked: value };
          }
        }
      }
    }

    if (effort) {
      const targetEngineId = engine ?? context.settings?.viby?.planner ?? "";
      if (targetEngineId === LOCAL_ID) {
        return { action: null, issue: "effort", asked: effort };
      }
      const row = context.engines.find((e) => e.id === targetEngineId);
      if (row?.bin !== undefined) {
        const levels = startEfforts({ ...row, bin: row.bin }, model ?? (engine === undefined ? context.settings?.viby?.model : ""));
        if (levels.length && !levels.includes(effort)) {
          return { action: null, issue: "effort", asked: effort };
        }
      } else if (!/^(?:off|none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/.test(effort)) {
        return { action: null, issue: "effort", asked: effort };
      }
    }

    if (
      engine === undefined &&
      model === undefined &&
      effort === undefined &&
      mode === undefined &&
      terse === undefined &&
      commands === undefined &&
      projectsFolder === undefined &&
      web === undefined &&
      webSearch === undefined
    ) {
      return { action: null, issue: "prompt", asked: "Viby settings" };
    }

    const parts: string[] = [];
    if (engine !== undefined) parts.push(engine ? (context.engines.find((e) => e.id === engine)?.label ?? engine) : "auto planner");
    if (model !== undefined) parts.push(model || "default model");
    if (effort !== undefined) parts.push(effort ? `${effort} effort` : "default effort");
    if (mode !== undefined) parts.push(`approval: ${mode === "plan" ? "ask for everything" : mode === "never" ? "never ask" : "ask only for risky"}`);
    if (terse !== undefined) parts.push(`terse replies: ${terse ? "on" : "off"}`);
    if (commands !== undefined) parts.push(`commands: ${commands ? "on" : "off"}`);
    if (projectsFolder !== undefined) parts.push(`folder: ${projectsFolder || "auto"}`);
    if (web !== undefined) parts.push(`web access: ${web ? "on" : "off"}`);
    if (webSearch !== undefined) parts.push(`web search: ${webSearch}`);
    const summary = `Viby · ${parts.join(" · ")}`;
    return { action: { op: "viby", engine, model, effort, mode, terse, commands, projectsFolder, web, webSearch, summary }, issue: null, asked: summary };
  }

  // 2. Voice & STT model selection / download
  if (/^(?:voicemodel|stt|sttmodel|speechmodel|speechtotext|speechtotextmodel|dictationmodel|whispermodel)$/.test(key)) {
    const wanted = value || modelArg;
    if (!wanted) return { action: null, issue: "prompt", asked: "voice model" };
    if (isResetWord(wanted)) {
      const summary = "Voice model · auto (best installed)";
      return { action: { op: "voice-model", model: "", summary }, issue: null, asked: summary };
    }
    const installed = context.settings?.voice.installedModels ?? [];
    const directInstalled = installed.find(
      (item) =>
        item.path === wanted ||
        item.name.toLowerCase() === wanted.toLowerCase() ||
        squash(item.name.replace(/^ggml-|\.bin$/gi, "")) === squash(wanted.replace(/^ggml-|\.bin$/gi, "")),
    );
    if (directInstalled) {
      const summary = `Voice model · ${directInstalled.name}`;
      return { action: { op: "voice-model", model: directInstalled.path, summary }, issue: null, asked: summary };
    }
    const choice = matchCatalogModel(wanted);
    if (choice) {
      const onDisk = installed.find((item) => item.name === choice.file);
      const summary = onDisk ? `Voice model · ${choice.id}` : `Voice model · ${choice.id} (download & select)`;
      return {
        action: { op: "voice-model", model: onDisk?.path ?? choice.file, ...(onDisk ? {} : { downloadId: choice.id }), summary },
        issue: null,
        asked: summary,
      };
    }
    if (wanted.startsWith("/") && /\.bin$/i.test(wanted)) {
      const name = wanted.split("/").pop() ?? wanted;
      const summary = `Voice model · ${name}`;
      return { action: { op: "voice-model", model: wanted, summary }, issue: null, asked: summary };
    }
    return { action: null, issue: "prompt", asked: wanted };
  }

  if (/^(?:voicedownload|sttdownload|downloadmodel|downloadvoice|sherpa|sherpaonnx)$/.test(key)) {
    const wanted = value || modelArg || rawTarget;
    if (/^(?:sherpa|sherpaonnx|runtime)$/.test(squash(wanted))) {
      const summary = "Download · sherpa-onnx runtime";
      return { action: { op: "voice-download", kind: "sherpa", id: "runtime", summary }, issue: null, asked: summary };
    }
    const modelChoice = matchCatalogModel(wanted);
    if (modelChoice) {
      const summary = `Download STT model · ${modelChoice.id}`;
      return { action: { op: "voice-download", kind: "model", id: modelChoice.id, summary }, issue: null, asked: summary };
    }
    const voiceChoice = matchCatalogVoice(wanted);
    if (voiceChoice) {
      const summary = `Download voice · ${voiceChoice.id}`;
      return { action: { op: "voice-download", kind: "voice", id: voiceChoice.id, summary }, issue: null, asked: summary };
    }
    return { action: null, issue: "prompt", asked: wanted || "voice download" };
  }

  if (/^(?:voicespeaker|voicevoice|vibyspeaker|speaker|ttsvoice|tts|pipervoice)$/.test(key) || (key === "vibyvoice" && parseBool(value) === null)) {
    const wanted = value || modelArg;
    if (!wanted) return { action: null, issue: "prompt", asked: "Viby voice" };
    if (isResetWord(wanted)) {
      const summary = "Viby voice · auto";
      return { action: { op: "voice-speaker", speaker: "", summary }, issue: null, asked: summary };
    }
    const installed = context.settings?.voice.installedVoices ?? [];
    const direct = installed.find((item) => item.path === wanted || squash(item.name) === squash(wanted.replace(/\.onnx$/i, "")));
    if (direct) {
      const summary = `Viby voice · ${direct.name}`;
      return { action: { op: "voice-speaker", speaker: direct.path, summary }, issue: null, asked: summary };
    }
    const choice = matchCatalogVoice(wanted);
    if (choice) {
      const onDisk = installed.find((item) => item.name === choice.id);
      const summary = onDisk ? `Viby voice · ${choice.id}` : `Viby voice · ${choice.id} (download & select)`;
      return {
        action: { op: "voice-speaker", speaker: onDisk?.path ?? `${choice.id}.onnx`, ...(onDisk ? {} : { downloadId: choice.id }), summary },
        issue: null,
        asked: summary,
      };
    }
    return { action: null, issue: "prompt", asked: wanted };
  }

  if (/^(?:voicelanguage|dictationlanguage|spokenlanguage|sttlanguage)$/.test(key)) {
    // A language by name, or a code a dictation model here listens in: nothing else is saved.
    const code = value.trim().toLowerCase();
    const mapped = spokenLanguage(squash(value)) ?? (VOICE_LANGUAGES.has(code) ? code : "");
    if (!mapped || mapped === "system") {
      const code = mapped === "system" ? "auto" : "";
      if (!code) return { action: null, issue: "prompt", asked: value || "voice language" };
      const summary = `Voice language · ${code}`;
      return { action: { op: "voice-patch", patch: { language: code }, summary }, issue: null, asked: summary };
    }
    const summary = `Voice language · ${mapped}`;
    return { action: { op: "voice-patch", patch: { language: mapped }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voicetalkback|vibytalkback|vibyvoice|talkback|readaloud|readanswersaloud)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "talkBack" };
    const summary = `Viby spoken replies · ${flag ? "on" : "off"}`;
    return { action: { op: "voice-patch", patch: { talkBack: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voicetalkover|talkover|bargein)$/.test(key)) {
    const clean = squash(value);
    const talkOver =
      clean === "auto" || clean === "echo" ? "auto" : clean === "always" || clean === "headphones" || clean === "on" ? "always" : clean === "never" || clean === "off" ? "never" : null;
    if (!talkOver) return { action: null, issue: "prompt", asked: value || "talkOver" };
    const summary = `Talk over Viby · ${talkOver}`;
    return { action: { op: "voice-patch", patch: { talkOver }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voicemousebutton|mousebutton)$/.test(key)) {
    const clean = squash(value);
    const btn = clean === "off" || clean === "none" ? "off" : clean === "back" || clean === "forward" || clean === "middle" ? clean : null;
    if (!btn) return { action: null, issue: "prompt", asked: value || "mouse button" };
    const summary = `Dictate mouse button · ${btn}`;
    return { action: { op: "voice-patch", patch: { mouseButton: btn }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voicekeys|dictatekeys|dictationkeys|dictateshortcut|voiceshortcut)$/.test(key)) {
    const keys = parseDictateKeys(value);
    if (!keys) return { action: null, issue: "prompt", asked: value || "voice.keys" };
    const taken = takenKeys(keys);
    if (taken) return { action: null, issue: "prompt", asked: taken };
    const summary = `Dictate keys · ${dictateKeysLabel(keys)}`;
    return { action: { op: "voice-patch", patch: { keys }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voicesendbutton|sendbutton)$/.test(key)) {
    const clean = squash(value);
    const sendButton =
      clean === "off" || clean === "never" ? "off" : clean === "always" || clean === "on" ? "always" : clean === "pointer" || clean === "auto" || clean === "mouse" ? "pointer" : null;
    if (!sendButton) return { action: null, issue: "prompt", asked: value || "send button" };
    const summary = `Dictation Send button · ${sendButton}`;
    return { action: { op: "voice-patch", patch: { sendButton }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voiceagent|desktopagent)$/.test(key)) {
    if (!value || isResetWord(value) || squash(value) === "last") {
      const summary = "Desktop voice key · last agent";
      return { action: { op: "voice-patch", patch: { agent: "" }, summary }, issue: null, asked: summary };
    }
    const agents = context.agents ?? [];
    const matched =
      agents.find((a) => squash(a.id) === squash(value) || squash(a.name) === squash(value)) ??
      fuzzyMatchName(value, agents, (a) => [a.id, a.name], true);
    if (!matched && agents.length > 0) return { action: null, issue: "engine", asked: value };
    const agentId = matched?.id ?? value;
    const summary = `Desktop voice key · ${matched?.name ?? agentId}`;
    return { action: { op: "voice-patch", patch: { agent: agentId }, summary }, issue: null, asked: summary };
  }

  // 3. General VibeForge settings
  if (/^(?:defaultengine|defaultcli)$/.test(key)) {
    const asked = engineArg || value;
    const matched = matchEngine(asked, context.engines);
    if (!matched) return { action: null, issue: "engine", asked: asked || "default CLI" };
    if (!matched.available) return { action: null, issue: "engineMissing", asked: matched.label };
    const summary = `Default CLI · ${matched.label}`;
    return { action: { op: "app-patch", patch: { defaultEngine: matched.id }, summary }, issue: null, asked: summary };
  }

  if (/^(?:defaultshell|shell)$/.test(key)) {
    const shell = (folderArg || value).trim();
    if (!shell || /\s/.test(shell)) return { action: null, issue: "prompt", asked: shell || "shell" };
    const summary = `Default shell · ${shell}`;
    return { action: { op: "app-patch", patch: { defaultShell: shell }, summary }, issue: null, asked: summary };
  }

  if (/^(?:theme|colour|colours|color|colors|appearance)$/.test(key)) {
    if (!value) return { action: null, issue: "prompt", asked: "theme" };
    const clean = value.trim().toLowerCase().replace(/\s+/g, "-");
    const theme = /^(?:omarchy|follow-omarchy|auto|system|desktop)$/.test(clean) ? "omarchy" : clean;
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(theme)) return { action: null, issue: "prompt", asked: value };
    const known = context.settings?.app.availableThemes;
    if (known?.length && theme !== "omarchy" && !known.includes(theme)) {
      const fuzzy =
        known.find((id) => squash(id) === squash(theme)) ??
        fuzzyMatchName(value, known, (id) => [id, id.replace(/[-_]+/g, " ")], true);
      if (!fuzzy) return { action: null, issue: "prompt", asked: value };
      const summary = `Theme · ${fuzzy}`;
      return { action: { op: "app-patch", patch: { theme: fuzzy }, summary }, issue: null, asked: summary };
    }
    const summary = `Theme · ${theme}`;
    return { action: { op: "app-patch", patch: { theme }, summary }, issue: null, asked: summary };
  }

  if (/^(?:language|applanguage|uilanguage)$/.test(key)) {
    const clean = squash(value);
    const lang = clean === "auto" || clean === "system" || clean === "desktop" ? "system" : spokenLanguage(clean) ?? (/^[a-z]{2,3}$/.test(value.toLowerCase()) ? value.toLowerCase() : "");
    // Only a language the window has (Italian would show English, with nothing picked in Settings).
    if (!lang || lang === "auto" || (lang !== "system" && !APP_LANGUAGES.includes(lang))) return { action: null, issue: "prompt", asked: value || "language" };
    const summary = `App language · ${lang}`;
    return { action: { op: "app-patch", patch: { language: lang }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminalfontsize|fontsize)$/.test(key)) {
    const num = Number(value.replace(/px$/i, "").trim());
    if (!Number.isFinite(num) || num < 8 || num > 32) return { action: null, issue: "prompt", asked: value || "font size (8–32)" };
    const size = Math.round(num);
    const summary = `Terminal font size · ${size}px`;
    return { action: { op: "app-patch", patch: { terminalFontSize: size }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminalfontfamily|fontfamily|terminalfont|font)$/.test(key)) {
    if (!value || value.length > 100) return { action: null, issue: "prompt", asked: value || "terminal font" };
    const summary = `Terminal font · ${value}`;
    return { action: { op: "app-patch", patch: { terminalFontFamily: value }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminalpassthrough|passthrough|terminalkeys|terminalfirstchords)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "terminalPassthrough" };
    const summary = `Terminal passthrough · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { terminalPassthrough: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminallocallinktarget|locallinktarget|locallinks)$/.test(key)) {
    const clean = squash(value);
    const mapped = clean === "side" || clean === "sidedock" || clean === "sidebrowser" ? "dock" : clean === "vibeforgebrowser" || clean === "appbrowser" ? "browser" : clean === "external" || clean === "systembrowser" || clean === "defaultbrowser" ? "system" : clean;
    if (mapped !== "dock" && mapped !== "browser" && mapped !== "system") return { action: null, issue: "prompt", asked: value || "terminalLocalLinkTarget" };
    const target = normalizeTerminalUrlTarget(mapped, "dock");
    const summary = `Local terminal links · ${target}`;
    return { action: { op: "app-patch", patch: { terminalLocalLinkTarget: target }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminalweblinktarget|weblinktarget|weblinks)$/.test(key)) {
    const clean = squash(value);
    const mapped = clean === "side" || clean === "sidedock" || clean === "sidebrowser" ? "dock" : clean === "vibeforgebrowser" || clean === "appbrowser" ? "browser" : clean === "external" || clean === "systembrowser" || clean === "defaultbrowser" ? "system" : clean;
    if (mapped !== "dock" && mapped !== "browser" && mapped !== "system") return { action: null, issue: "prompt", asked: value || "terminalWebLinkTarget" };
    const target = normalizeTerminalUrlTarget(mapped, "system");
    const summary = `Web terminal links · ${target}`;
    return { action: { op: "app-patch", patch: { terminalWebLinkTarget: target }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminalfilelinktarget|filelinktarget|filelinks)$/.test(key)) {
    const clean = squash(value);
    const mapped = clean === "sidepreview" || clean === "quickpreview" ? "preview" : clean === "default" || clean === "defaultapp" || clean === "app" ? "system" : clean === "filemanager" || clean === "reveal" ? "folder" : clean;
    if (mapped !== "preview" && mapped !== "system" && mapped !== "folder") return { action: null, issue: "prompt", asked: value || "terminalFileLinkTarget" };
    const target = normalizeTerminalFileTarget(mapped, "preview");
    const summary = `Terminal file links · ${target}`;
    return { action: { op: "app-patch", patch: { terminalFileLinkTarget: target }, summary }, issue: null, asked: summary };
  }

  if (/^(?:terminalctrlclicklinks|ctrlclicklinks|ctrlclick)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "terminalCtrlClickLinks" };
    const summary = `Ctrl+Click terminal links · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { terminalCtrlClickLinks: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:zerg|zergmode|swarmpanels|swarmview)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "ZERG MODE" };
    const summary = `ZERG MODE · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { zergMode: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:notify|notifications)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "notifications" };
    const summary = `Notifications · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { notify: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:sounds|sound|soundson)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "sounds" };
    const summary = `Sounds · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { sounds: { on: flag } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:soundsvolume|soundvolume|volume)$/.test(key)) {
    const clean = value.trim().toLowerCase();
    let volume: number | null = null;
    if (clean === "soft" || clean === "low" || clean === "quiet") volume = 0.3;
    else if (clean === "medium" || clean === "normal") volume = 0.6;
    else if (clean === "loud" || clean === "high" || clean === "max" || clean === "full") volume = 1;
    else {
      const pct = clean.endsWith("%");
      const raw = Number(clean.replace(/%$/, "").trim());
      if (Number.isFinite(raw) && raw >= 0 && raw <= 100) {
        volume = pct || raw > 1 ? raw / 100 : raw;
      }
    }
    if (volume === null) return { action: null, issue: "prompt", asked: value || "volume" };
    const rounded = Math.round(volume * 100) / 100;
    const summary = `Sound volume · ${Math.round(rounded * 100)}%`;
    return { action: { op: "app-patch", patch: { sounds: { volume: rounded } }, summary }, issue: null, asked: summary };
  }

  const soundFlagMatch = /^sounds?(voice|attention|finished|routines|infront)$/.exec(key);
  if (soundFlagMatch) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || rawTarget };
    const field = soundFlagMatch[1] === "infront" ? "inFront" : soundFlagMatch[1];
    const summary = `Sound (${field}) · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { sounds: { [field]: flag } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:tray|showtray)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "tray" };
    const summary = `Tray icon · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { tray: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:closetotray|keeprunningintray)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "closeToTray" };
    const summary = `Close to tray · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { closeToTray: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:autostart|startatlogin|login)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "autostart" };
    const summary = `Start at login · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: {}, autostart: flag, summary }, issue: null, asked: summary };
  }

  if (/^(?:usage|tokenusage)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "usage" };
    const summary = `Local token usage · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { usage: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:poolusage|syncusage|usagesync|pooltokens|synctokens|pooltokenusage|synctokenusage)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "poolUsage" };
    const summary = `Pool token usage across synced machines · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { poolUsage: flag }, networkOn: flag, summary }, issue: null, asked: summary };
  }

  if (/^(?:planlimits|limits|quotas)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "planLimits" };
    const summary = `Plan limits · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { planLimits: flag }, networkOn: flag, summary }, issue: null, asked: summary };
  }

  if (/^(?:quotaalerts|planalerts)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "quotaAlerts" };
    const summary = `Plan limit alerts · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { quotaAlerts: flag }, summary }, issue: null, asked: summary };
  }

  if (/^(?:activity|activitygraph|contributions)$/.test(key)) {
    const clean = squash(value);
    const activity = clean === "off" || clean === "none" ? "off" : clean === "git" || clean === "local" ? "git" : clean === "github" || clean === "gh" ? "github" : null;
    if (!activity) return { action: null, issue: "prompt", asked: value || "activity" };
    const summary = `Home activity graph · ${activity}`;
    return { action: { op: "app-patch", patch: { activity }, networkOn: activity === "github", summary }, issue: null, asked: summary };
  }

  if (/^(?:checkupdates|updates|autoupdates)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "checkUpdates" };
    const summary = `Check for updates · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { checkUpdates: flag }, networkOn: flag, summary }, issue: null, asked: summary };
  }

  if (/^(?:agenttalk|agenttalkon)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "agentTalk" };
    const summary = `Agent messaging · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { agentTalk: { on: flag } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:agenttalklead|lead)$/.test(key)) {
    const asked = engineArg || value;
    if (!asked || isResetWord(asked)) {
      const summary = "Lead CLI in Code · none";
      return { action: { op: "app-patch", patch: { agentTalk: { lead: "" } }, summary }, issue: null, asked: summary };
    }
    const matched = matchEngine(asked, context.engines);
    if (!matched) return { action: null, issue: "engine", asked };
    if (!matched.available) return { action: null, issue: "engineMissing", asked: matched.label };
    const summary = `Lead CLI in Code · ${matched.label}`;
    return { action: { op: "app-patch", patch: { agentTalk: { lead: matched.id } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:agenttalkhandoff|handoff)$/.test(key)) {
    const clean = squash(value);
    const handOff = clean === "go" || clean === "auto" ? "go" : clean === "ask" || clean === "wait" ? "ask" : null;
    if (!handOff) return { action: null, issue: "prompt", asked: value || "handOff" };
    const summary = `Handing out work · ${handOff}`;
    return { action: { op: "app-patch", patch: { agentTalk: { handOff } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:agenttalkleadapplies|leadapplies)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "leadApplies" };
    const summary = `Lead applies changes · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { agentTalk: { leadApplies: flag } }, summary }, issue: null, asked: summary };
  }

  const talkCountMatch = /^(?:agenttalk)?(maxmessages|reviewrounds|maxworking|maxhandoffs)$/.exec(key);
  if (talkCountMatch) {
    // Only messages can go without a limit: tasks and reviews keep theirs.
    if (talkCountMatch[1] === "maxmessages" && /^(?:unlimited|nolimits?|without(?:a|any)?limits?|limitless|infinite|infinity)$/.test(squash(value))) {
      const summary = `Agent talk (maxMessages) · ${UNLIMITED}`;
      return { action: { op: "app-patch", patch: { agentTalk: { maxMessages: UNLIMITED } }, summary }, issue: null, asked: summary };
    }
    const num = Math.round(Number(value));
    const fieldMap: Record<string, { field: string; max: number }> = {
      maxmessages: { field: "maxMessages", max: MESSAGE_LIMIT_MOST },
      reviewrounds: { field: "reviewRounds", max: 5 },
      maxworking: { field: "maxWorking", max: 20 },
      maxhandoffs: { field: "maxHandOffs", max: 50 },
    };
    const spec = fieldMap[talkCountMatch[1]];
    if (!Number.isFinite(num) || num < 1 || num > spec.max) return { action: null, issue: "prompt", asked: value || rawTarget };
    const summary = `Agent talk (${spec.field}) · ${num}`;
    return { action: { op: "app-patch", patch: { agentTalk: { [spec.field]: num } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:companion|phone|phonepage|companionenabled)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "phone page" };
    const summary = `Phone page · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { companion: { enabled: flag } }, networkOn: flag, summary }, issue: null, asked: summary };
  }

  if (/^(?:sync|syncenabled)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "sync" };
    const summary = `Workspace sync · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { sync: { enabled: flag } }, networkOn: flag, summary }, issue: null, asked: summary };
  }

  if (/^(?:local|localai|localmode|uselocal|localactive)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "local" };
    const summary = `Local AI mode · ${flag ? "on" : "off"}`;
    return {
      action: {
        op: "app-patch",
        patch: { local: flag ? { enabled: true, active: true } : { active: false } },
        ...(flag ? { networkOn: true } : {}),
        summary,
      },
      issue: null,
      asked: summary,
    };
  }

  if (/^(?:localenabled|enablelocal|enablelocalai)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "local.enabled" };
    const summary = `Local AI · ${flag ? "enabled" : "disabled"}`;
    return {
      action: {
        op: "app-patch",
        patch: { local: flag ? { enabled: true } : { enabled: false, active: false } },
        ...(flag ? { networkOn: true } : {}),
        summary,
      },
      issue: null,
      asked: summary,
    };
  }

  if (/^(?:localoverrideagents|overrideagents)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "local.overrideAgents" };
    const summary = `Local AI override saved agents · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { local: { overrideAgents: flag } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localurl|localserverurl)$/.test(key)) {
    if (!value) return { action: null, issue: "prompt", asked: "local.url" };
    if (isResetWord(value)) {
      const summary = "Local AI server URL · cleared";
      return { action: { op: "app-patch", patch: { local: { url: "" } }, summary }, issue: null, asked: summary };
    }
    const url = normalizeLocalServerUrl(value);
    if (!url) return { action: null, issue: "prompt", asked: value };
    const summary = `Local AI server URL · ${url}`;
    return { action: { op: "app-patch", patch: { local: { url } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localmodel|localcodingmodel)$/.test(key)) {
    const raw = (modelArg || value).trim();
    if (!raw) return { action: null, issue: "prompt", asked: "local.model" };
    const clear = isResetWord(raw);
    const model = clear ? "" : cleanLocalModelId(raw);
    if (!clear && !model) return { action: null, issue: "prompt", asked: raw };
    const summary = `Local AI coding model · ${model || "unset"}`;
    return { action: { op: "app-patch", patch: { local: { model } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localharness|localcodingtool)$/.test(key)) {
    const clean = squash(engineArg || value);
    const harness: LocalHarness | null =
      clean === "auto" || clean === "default"
        ? "auto"
        : clean === "opencode"
          ? "opencode"
          : clean === "claude" || clean === "claudecode"
            ? "claude"
            : clean === "codex"
              ? "codex"
              : clean === "pi"
                ? "pi"
                : null;
    if (!harness) return { action: null, issue: "prompt", asked: value || "local.harness" };
    const summary = `Local AI coding tool · ${harness}`;
    return { action: { op: "app-patch", patch: { local: { harness } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localservermanaged|localservermode|localserverwhere)$/.test(key)) {
    const clean = squash(value);
    const boolVal = parseBool(value);
    const managed =
      boolVal !== null
        ? boolVal
        : clean === "start" || clean === "managed" || clean === "run" || clean === "local"
          ? true
          : clean === "connect" || clean === "external" || clean === "remote" || clean === "existing"
            ? false
            : null;
    if (managed === null) return { action: null, issue: "prompt", asked: value || "local.server.managed" };
    const summary = `Local AI server mode · ${managed ? "start (managed)" : "connect"}`;
    return { action: { op: "app-patch", patch: { local: { server: { managed } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localserverkind|localservertype)$/.test(key)) {
    const clean = squash(value);
    let kind: LocalServerLaunch | "" | null = null;
    if (!clean) kind = null;
    else if (isResetWord(value)) kind = "";
    else if (clean === "llamacpp" || clean === "llama" || clean === "llamaserver") kind = "llamacpp";
    else if (clean === "ollama") kind = "ollama";
    else if (clean === "lmstudio" || clean === "lms") kind = "lmstudio";
    else if (clean === "command" || clean === "custom") kind = "command";
    if (kind === null) return { action: null, issue: "prompt", asked: value || "local.server.kind" };
    const summary = `Local AI server kind · ${kind || "none"}`;
    return { action: { op: "app-patch", patch: { local: { server: { kind } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localserverwithlocalmode|localserverautostart)$/.test(key)) {
    const flag = parseBool(value);
    if (flag === null) return { action: null, issue: "prompt", asked: value || "local.server.withLocalMode" };
    const summary = `Start/stop local server with Local mode · ${flag ? "on" : "off"}`;
    return { action: { op: "app-patch", patch: { local: { server: { withLocalMode: flag } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localservermodels|localservermodelsdir|localservermodelsfolder)$/.test(key)) {
    const raw = (folderArg || value).trim();
    if (!raw) return { action: null, issue: "prompt", asked: "local.server.models" };
    const clear = isResetWord(raw);
    const models = clear ? "" : cleanSingleLine(raw, 1000);
    if (!clear && !models) return { action: null, issue: "prompt", asked: raw };
    const summary = `Local server models path · ${models || "cleared"}`;
    return { action: { op: "app-patch", patch: { local: { server: { models } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localserverprogram|localserverbin|localserverbinary)$/.test(key)) {
    const raw = (folderArg || value).trim();
    if (!raw) return { action: null, issue: "prompt", asked: "local.server.program" };
    const clear = isResetWord(raw);
    const program = clear ? "" : cleanSingleLine(raw, 1000);
    if (!clear && !program) return { action: null, issue: "prompt", asked: raw };
    const summary = `Local server program · ${program || "default (llama-server)"}`;
    return { action: { op: "app-patch", patch: { local: { server: { program } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localserverpresets|localserverpresetsfile)$/.test(key)) {
    const raw = (folderArg || value).trim();
    if (!raw) return { action: null, issue: "prompt", asked: "local.server.presets" };
    const clear = isResetWord(raw);
    const presets = clear ? "" : cleanSingleLine(raw, 1000);
    if (!clear && !presets) return { action: null, issue: "prompt", asked: raw };
    const summary = `Local server presets · ${presets || "none"}`;
    return { action: { op: "app-patch", patch: { local: { server: { presets } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localserverextraargs|localserverargs)$/.test(key)) {
    if (!value) return { action: null, issue: "prompt", asked: "local.server.extraArgs" };
    const clear = isResetWord(value);
    const extraArgs = clear ? "" : cleanSingleLine(value, 2000);
    if (!clear && (!extraArgs || !hasBalancedQuotes(extraArgs))) return { action: null, issue: "prompt", asked: value };
    const summary = `Local server extra args · ${extraArgs || "none"}`;
    return { action: { op: "app-patch", patch: { local: { server: { extraArgs } } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:localservercommand|localservercmd)$/.test(key)) {
    if (!value) return { action: null, issue: "prompt", asked: "local.server.command" };
    const clear = isResetWord(value);
    const command = clear ? "" : cleanSingleLine(value, 2000);
    if (!clear && !command) return { action: null, issue: "prompt", asked: value };
    const summary = `Local server command · ${command || "cleared"}`;
    return { action: { op: "app-patch", patch: { local: { server: { command } } }, summary }, issue: null, asked: summary };
  }

  // What Viby itself uses while Local mode is on: Cloud (its own planner) or Local (optionally naming the model).
  if (/^(?:localviby|vibylocal|vibyroute|localvibyroute|vibyinlocalmode|localforviby)$/.test(key)) {
    const words = value.trim();
    const lower = words.toLowerCase().replace(/[.!]+$/, "");
    const flag = parseBool(words);
    const route = /^(?:cloud|own|planner|normal|default)$/.test(lower) || flag === false ? "cloud" : /^(?:local|same)$/.test(lower) || flag === true ? "local" : null;
    const named = route === null ? cleanLocalModelId(words.replace(/^local[\s:]+/i, "")) : "";
    if (!route && !named) return { action: null, issue: "prompt", asked: words || "local.viby" };
    const patch: Record<string, unknown> = route === "cloud" ? { viby: "cloud" } : named ? { viby: "local", vibyModel: named } : { viby: "local" };
    const summary = `Viby in Local mode · ${route === "cloud" ? "Cloud (own planner)" : named ? `Local (${named})` : "Local"}`;
    return {
      action: { op: "app-patch", patch: { local: patch }, ...(route === "cloud" ? {} : { networkOn: true }), summary },
      issue: null,
      asked: summary,
    };
  }

  if (/^(?:localvibymodel|vibylocalmodel)$/.test(key)) {
    const same = isResetWord(value) || /^same(?: as (?:the )?coding model)?$/i.test(value);
    const model = same ? "" : cleanLocalModelId(value);
    if (!same && !model) return { action: null, issue: "prompt", asked: value || "local.vibyModel" };
    const summary = `Viby's local model · ${model || "same as coding model"}`;
    return { action: { op: "app-patch", patch: { local: { vibyModel: model } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:syncname|machinename)$/.test(key)) {
    const name = value.replace(/\s+/g, " ").trim().slice(0, 40);
    const summary = `Sync machine name · ${name || "hostname"}`;
    return { action: { op: "app-patch", patch: { sync: { name } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:keeprunsdays|rundays)$/.test(key)) {
    // Nothing said is not 0 (Number("") is): 0 would keep runs forever.
    let num = Number.NaN;
    if (value) {
      if (/^(?:0|forever|always|all|unlimited)$/i.test(value)) {
        num = 0;
      } else {
        const m = /^(\d+(?:\.\d+)?)\s*(?:d|day|days)?$/i.exec(value);
        if (m) num = Math.round(Number(m[1]));
      }
    }
    if (!Number.isFinite(num) || num < 0 || num > 36500) return { action: null, issue: "prompt", asked: value || "keepRuns.days" };
    const summary = `Keep runs · ${num === 0 ? "forever" : `${num} days`}`;
    return { action: { op: "app-patch", patch: { keepRuns: { days: num } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:keeprunsmaxmb|runmaxmb|storagecap)$/.test(key)) {
    let num = Number.NaN;
    if (value) {
      if (/^(?:0|none|unlimited|forever)$/i.test(value)) {
        num = 0;
      } else {
        const m = /^(\d+(?:\.\d+)?)\s*(mb|m|gb|g)?$/i.exec(value);
        if (m) {
          const unit = (m[2] ?? "").toLowerCase();
          num = Math.round(Number(m[1]) * (unit.startsWith("g") ? 1024 : 1));
        }
      }
    }
    if (!Number.isFinite(num) || num < 0 || num > 1_000_000) return { action: null, issue: "prompt", asked: value || "keepRuns.maxMb" };
    const summary = `Run storage cap · ${num === 0 ? "unlimited" : `${num} MB`}`;
    return { action: { op: "app-patch", patch: { keepRuns: { maxMb: num } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:voicestopdownload|stopdownload|canceldownload)$/.test(key)) {
    const summary = "Voice download · cancel";
    return { action: { op: "voice-stop-download", summary }, issue: null, asked: summary };
  }

  if (/^(?:companionnudges|phonenudges|nudges)$/.test(key)) {
    const nudges = value
      .split(/[\n;|]+|,\s+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 12);
    if (!nudges.length && !isResetWord(value)) return { action: null, issue: "prompt", asked: value || "companion.nudges" };
    const finalNudges = isResetWord(value) ? [] : nudges;
    const summary = finalNudges.length ? `Phone nudges · ${finalNudges.length}` : "Phone nudges · cleared";
    return { action: { op: "app-patch", patch: { companion: { nudges: finalNudges } }, summary }, issue: null, asked: summary };
  }

  if (/^(?:railposition|raillayout|railplacement|railbar|toprail|topbar)$/.test(key)) {
    const raw = value.trim().toLowerCase();
    let position: "left" | "top" | null = null;
    if (key === "toprail" || key === "topbar") {
      const flag = parseBool(value);
      if (flag !== null) position = flag ? "top" : "left";
    }
    if (!position && /^(?:left|side|sidebar|vertical)$/.test(raw)) position = "left";
    if (!position && /^(?:top|bar|horizontal|header)$/.test(raw)) position = "top";
    if (!position) return { action: null, issue: "prompt", asked: value || "rail.position" };
    const summary = `Rail position · ${position}`;
    return { action: { op: "rail", mode: "position", views: [], position, summary }, issue: null, asked: summary };
  }

  if (/^(?:railhide|hiderail|hideview)$/.test(key)) {
    const views = value
      .split(/[\s,;]+/)
      .map(parseRailView)
      .filter((v): v is string => Boolean(v));
    if (!views.length || views.includes("code")) return { action: null, issue: "prompt", asked: value || "rail.hide" };
    const summary = `Hide rail · ${views.join(", ")}`;
    return { action: { op: "rail", mode: "hide", views, summary }, issue: null, asked: summary };
  }

  if (/^(?:railshow|showrail|showview)$/.test(key)) {
    const views = value
      .split(/[\s,;]+/)
      .map(parseRailView)
      .filter((v): v is string => Boolean(v));
    if (!views.length) return { action: null, issue: "prompt", asked: value || "rail.show" };
    const summary = `Show rail · ${views.join(", ")}`;
    return { action: { op: "rail", mode: "show", views, summary }, issue: null, asked: summary };
  }

  if (/^(?:railorder|orderrail|reorderrail)$/.test(key)) {
    const views = [
      ...new Set(
        value
          .split(/[\s,;]+/)
          .map(parseRailView)
          .filter((v): v is string => Boolean(v)),
      ),
    ];
    if (!views.length) return { action: null, issue: "prompt", asked: value || "rail.order" };
    const summary = `Rail order · ${views.join(", ")}`;
    return { action: { op: "rail", mode: "order", views, summary }, issue: null, asked: summary };
  }

  if (/^(?:enginesrecheck|recheckengines|recheckclis|refreshclis)$/.test(key)) {
    const summary = "Coding CLIs · recheck PATH";
    return { action: { op: "engines-recheck", summary }, issue: null, asked: summary };
  }

  if (/^(?:enginesadd|addengine|enginesedit|editengine|enginessave|saveengine|addcli|editcli)$/.test(key)) {
    const opts = parseOptions(input.options);
    const idRaw = (engineArg || opts.str("id") || input.name || "").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
    // saveEngines drops a row with this id: say so here rather than report it saved.
    if (idRaw === LOCAL_ID) return { action: null, issue: "prompt", asked: `"${LOCAL_ID}" is VibeForge's own name for Local AI; give the CLI another id` };
    // A CLI already saved keeps whatever this step doesn't name.
    const saved = idRaw ? context.engines.find((item) => item.id === idRaw) : undefined;
    const named: EngineFields = {
      label: Boolean((input.name || opts.str("label") || "").trim()),
      bin: Boolean((folderArg || opts.str("bin") || opts.str("binary") || "").trim()),
      args: opts.has("args") || Boolean(value),
      promptArgs: opts.has("promptArgs") || opts.has("prompt"),
      continueArgs: opts.has("continueArgs") || opts.has("continue"),
    };
    const bin = (folderArg || opts.str("bin") || opts.str("binary") || saved?.bin || "").trim();
    const label = (input.name || opts.str("label") || saved?.label || idRaw).trim();
    const args = splitArgs(opts.str("args") ?? value);
    const promptArgs = splitArgs(opts.str("promptArgs") ?? opts.str("prompt") ?? "");
    const continueArgs = splitArgs(opts.str("continueArgs") ?? opts.str("continue") ?? "");
    if (!idRaw || !bin || /\s/.test(bin)) return { action: null, issue: "prompt", asked: idRaw || bin || "engine" };
    if (promptArgs.length > 0 && !promptArgs.some((arg) => arg.includes("{prompt}"))) {
      return { action: null, issue: "prompt", asked: "promptArgs must include {prompt}" };
    }
    const row: EngineRow = {
      id: idRaw,
      label: label || idRaw,
      bin,
      args,
      ...(promptArgs.length ? { promptArgs } : {}),
      ...(continueArgs.length ? { continueArgs } : {}),
    };
    const summary = `CLI · ${row.label} (${row.bin})`;
    return { action: { op: "engine-save", row, named, summary }, issue: null, asked: summary };
  }

  if (/^(?:enginesremove|removeengine|enginesdelete|deleteengine|removecli|deletecli)$/.test(key)) {
    const asked = engineArg || value || (input.name ?? "").trim();
    const matched = matchEngine(asked, context.engines);
    if (!matched) return { action: null, issue: "engine", asked: asked || "engine" };
    const summary = `Remove CLI · ${matched.label}`;
    return { action: { op: "engine-remove", id: matched.id, summary }, issue: null, asked: summary };
  }

  return { action: null, issue: "prompt", asked: rawTarget || value || "setting" };
}
