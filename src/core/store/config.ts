import fs from "node:fs";
import path from "node:path";
import { DEFAULT_MAX_MESSAGES } from "../agent-talk.js";
import { defaultCompanion, normalizeCompanion } from "../companion.js";
import { ENGINE_SEED_REVISION, mergeEngineRows, normalizeEngineRows, seedEngines } from "../engines.js";
import { readJson, writeJson } from "../fsx.js";
import { isSafeId } from "../slug.js";
import { isThemeId } from "../theme.js";
import { cleanCategoryName, type WorkspaceFile } from "../workspaces.js";
import { normalizeCopySetup } from "../copy-setup.js";
import type { ComputerUseGrant, EngineRow, LayoutNode, LocalHarness, LocalServerSettings, LocalSettings, Settings, SoundSettings, VoiceSettings, Workspace, WorkspaceCategory } from "../types.js";
import { emptyAccountsFile, normalizeAccountsFile } from "../accounts.js";
import type { AccountsFile } from "../../shared/accounts.js";
import { carryUnknown, formatVersion, shapeOf, type Shape } from "./carry.js";
import { bool, fromHome, str, strOrNull } from "./fields.js";
import type { JsonFiles } from "./json-files.js";
import type { ReadCache } from "./read-cache.js";
import { cleanModel } from "../../shared/launch-options.js";
import { normalizeWorkspaceServices } from "../../shared/playbooks.js";
import { DEFAULT_DICTATE_KEYS, normalizeDictateKeys } from "../../shared/dictation.js";
import { defaultLocalServer, migrateVibyRoute, normalizeLocalServer } from "../../shared/local.js";
import { defaultSecuritySettings, normalizeSecuritySettings } from "../../shared/security.js";
import { messageLimit } from "../../shared/message-limit.js";
import { normalizeApprovalMode } from "../../shared/step-up.js";
import { normalizeWatchSettings } from "../../shared/watch.js";
import { normalizeTerminalFileTarget, normalizeTerminalUrlTarget } from "../../shared/terminal-links.js";
import { freshDefaultProactiveVoice, normalizeProactiveVoiceSettings } from "../../shared/proactive-voice.js";
import { DEFAULT_VIBY_WEB, normalizeVibyWeb } from "../../shared/web.js";

export function defaultSettings(): Settings {
  return {
    defaultEngine: "claude",
    defaultShell: process.env.SHELL || "/bin/bash",
    notify: true,
    terminalFontSize: 13,
    terminalFontFamily: "JetBrainsMono Nerd Font",
    terminalPassthrough: false,
    terminalLocalLinkTarget: "dock",
    terminalWebLinkTarget: "system",
    terminalFileLinkTarget: "preview",
    terminalCtrlClickLinks: false,
    zergMode: false,
    theme: "omarchy",
    tourDone: false,
    checkUpdates: true,
    language: "system",
    voice: { model: "", language: "auto", talkBack: true, speaker: "", agent: "", keys: { ...DEFAULT_DICTATE_KEYS }, mouseButton: "off", sendButton: "pointer", talkOver: "auto" },
    sounds: { on: true, volume: 0.6, voice: true, attention: true, finished: true, routines: false, inFront: false },
    tray: true,
    closeToTray: true,
    usage: true,
    poolUsage: false,
    planLimits: false,
    quotaAlerts: false,
    activity: "git",
    rail: { order: [], hidden: [], position: "left" },
    keepRuns: { days: 0, maxMb: 0 },
    companion: defaultCompanion(),
    agentTalk: { on: true, maxMessages: DEFAULT_MAX_MESSAGES, reviewRounds: 1, lead: "", handOff: "ask", maxWorking: 3, maxHandOffs: 4, leadApplies: false },
    orchestrator: { engine: "", mode: "go", fullControl: false, model: "", projectsFolder: "", terse: true, commands: true, web: { ...DEFAULT_VIBY_WEB }, watch: normalizeWatchSettings(null), proactiveVoice: freshDefaultProactiveVoice() },
    local: {
      enabled: false,
      active: false,
      viby: "cloud",
      overrideAgents: false,
      url: "",
      model: "",
      vibyModel: "",
      harness: "auto",
      server: defaultLocalServer(),
    },
    computerUse: {
      on: false,
      app: { see: true, pointer: true, keys: true },
      browser: { see: true, pointer: true, keys: true },
      desktop: { see: true, pointer: false, keys: false },
      pace: "balanced",
      pauseOnMouseMove: true,
      highlightActions: true,
    },
    sync: { enabled: false, name: "" },
    security: defaultSecuritySettings(),
  };
}

/**
 * settings.json's format, written into it as `"version"`. Raise it with a migration when a field
 * changes meaning; a file a newer VibeForge wrote keeps its own number (see formatVersion).
 */
export const SETTINGS_VERSION = 1;

/** Every field settings.json has in this version; anything else in the file is carried through a save. */
const SETTINGS_SHAPE: Shape = (() => {
  const shape = shapeOf(defaultSettings() as unknown as Record<string, unknown>);
  // Fields that are only there when set.
  (shape.orchestrator as Shape).effort = true;
  shape.version = true;
  // Retired: 3.12.0's local.useForViby, read once into local.viby. Named here, so a save drops it rather than carrying it.
  (shape.local as Shape).useForViby = true;
  return shape;
})();

/** A whole number from 0 to `max`; anything else is `fallback`. */
function count(value: unknown, max: number, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(Math.round(value), max) : fallback;
}

function names(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === "string"))] : [];
}

/** Older settings said "summary", "full", or "off". Viby's spoken replies are now on or off. */
function talkBackFlag(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "off") return false;
  if (value === "summary" || value === "full") return true;
  return fallback;
}

function normalizeLocalHarness(value: unknown): LocalHarness {
  return value === "opencode" || value === "claude" || value === "codex" || value === "pi" ? value : "auto";
}

function cleanLocalText(value: unknown, max: number): string {
  const s = str(value).trim();
  if (!s || s.length > max || /[\r\n\0]/.test(s)) return "";
  return s;
}

function cleanLocalModelId(value: unknown): string {
  const s = cleanLocalText(value, 160);
  return s && !s.startsWith("-") ? s : "";
}

function normalizeLocalSettings(value: unknown, defaults: LocalSettings): LocalSettings {
  const raw = value && typeof value === "object" ? (value as Partial<LocalSettings> & { useForViby?: unknown }) : {};
  return {
    enabled: bool(raw.enabled, defaults.enabled),
    active: bool(raw.active, defaults.active),
    viby: migrateVibyRoute(raw),
    overrideAgents: bool(raw.overrideAgents, defaults.overrideAgents),
    url: cleanLocalText(raw.url, 300),
    model: cleanLocalModelId(raw.model),
    vibyModel: cleanLocalModelId(raw.vibyModel),
    harness: normalizeLocalHarness(raw.harness),
    server: normalizeLocalServer(raw.server as Partial<LocalServerSettings> | undefined),
  };
}

function normalizeSoundSettings(value: unknown, defaults: SoundSettings): SoundSettings {
  const raw = value && typeof value === "object" ? (value as Partial<SoundSettings>) : {};
  const volume = typeof raw.volume === "number" && Number.isFinite(raw.volume) ? Math.min(1, Math.max(0, raw.volume)) : defaults.volume;
  return {
    on: bool(raw.on, defaults.on),
    volume,
    voice: bool(raw.voice, defaults.voice),
    attention: bool(raw.attention, defaults.attention),
    finished: bool(raw.finished, defaults.finished),
    routines: bool(raw.routines, defaults.routines),
    inFront: bool(raw.inFront, defaults.inFront),
  };
}

function normalizeVoiceSettings(value: unknown, defaults: VoiceSettings): VoiceSettings {
  const raw = value && typeof value === "object" ? (value as Partial<VoiceSettings> & { talkBack?: unknown }) : {};
  return {
    model: str(raw.model).trim(),
    language: /^(auto|[a-z]{2,3})$/.test(str(raw.language)) ? str(raw.language) : defaults.language,
    talkBack: talkBackFlag(raw.talkBack, defaults.talkBack),
    speaker: str(raw.speaker).trim(),
    agent: str(raw.agent).trim(),
    keys: normalizeDictateKeys(raw.keys),
    mouseButton: raw.mouseButton === "back" || raw.mouseButton === "forward" || raw.mouseButton === "middle" ? raw.mouseButton : defaults.mouseButton,
    sendButton: raw.sendButton === "off" || raw.sendButton === "always" || raw.sendButton === "pointer" ? raw.sendButton : defaults.sendButton,
    talkOver: raw.talkOver === "always" || raw.talkOver === "never" || raw.talkOver === "auto" ? raw.talkOver : defaults.talkOver,
  };
}

function normalizeCategories(value: unknown): WorkspaceCategory[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: WorkspaceCategory[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = str(record.id);
    const name = cleanCategoryName(str(record.name));
    if (!isSafeId(id) || id === "all" || !name || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name });
  }
  return out;
}

function normalizeWorkspace(value: unknown, validCategories?: ReadonlySet<string>): Workspace | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = str(record.id);
  const folder = fromHome(str(record.path));
  if (!isSafeId(id) || !folder) return null;
  // One category written on its own, where a list belongs, is that one.
  const rawCats = typeof record.categories === "string" ? [record.categories] : Array.isArray(record.categories) ? record.categories : [];
  const categories: string[] = [];
  for (const item of rawCats) {
    if (typeof item !== "string" || !isSafeId(item) || (validCategories && !validCategories.has(item)) || categories.includes(item)) continue;
    categories.push(item);
  }
  const copySetup = normalizeCopySetup(record.copySetup);
  const services = normalizeWorkspaceServices(record.services);
  return {
    id,
    name: str(record.name) || path.basename(folder) || id,
    path: folder,
    dockUrl: str(record.dockUrl),
    ...(record.muted === true ? { muted: true } : {}),
    ...(categories.length ? { categories } : {}),
    ...(copySetup ? { copySetup } : {}),
    ...(services.length ? { services } : {}),
  };
}

function normalizeWorkspaceFile(raw: unknown): WorkspaceFile {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { workspaces?: unknown; lastWorkspaceId?: unknown; categories?: unknown }) : null;
  const categories = normalizeCategories(obj?.categories);
  const validCategories = new Set(categories.map((cat) => cat.id));
  const list = Array.isArray(raw) ? raw : obj?.workspaces;
  const workspaces = Array.isArray(list)
    ? list.map((item) => normalizeWorkspace(item, validCategories)).filter((item): item is Workspace => item !== null)
    : [];
  const last = strOrNull(obj?.lastWorkspaceId);
  const lastWorkspaceId = last && workspaces.some((item) => item.id === last) ? last : (workspaces[0]?.id ?? null);
  return { workspaces, lastWorkspaceId, ...(categories.length ? { categories } : {}) };
}

/** The fields workspaces.json has in this version, and each workspace in it. */
const WORKSPACE_FILE_SHAPE: Shape = { workspaces: true, lastWorkspaceId: true, categories: true };
const WORKSPACE_SHAPE: Shape = { id: true, name: true, path: true, dockUrl: true, muted: true, categories: true, copySetup: true, services: true };

/** `file` with what the saved one (`raw`) held that this version doesn't know: in the file, and in each workspace by its id. */
function carryWorkspaces(file: WorkspaceFile, raw: unknown): Record<string, unknown> {
  const savedList = raw && typeof raw === "object" ? (Array.isArray(raw) ? raw : (raw as { workspaces?: unknown }).workspaces) : null;
  const saved = new Map<string, unknown>();
  if (Array.isArray(savedList)) {
    for (const item of savedList) {
      const id = item && typeof item === "object" ? (item as { id?: unknown }).id : null;
      if (typeof id === "string" && !saved.has(id)) saved.set(id, item);
    }
  }
  const workspaces = file.workspaces.map((item) => carryUnknown(item as unknown as Record<string, unknown>, saved.get(item.id), WORKSPACE_SHAPE));
  return carryUnknown({ ...file, workspaces } as Record<string, unknown>, Array.isArray(raw) ? null : raw, WORKSPACE_FILE_SHAPE);
}

/** The fields engines.json has in this version, and each CLI's row in it. */
const ENGINE_FILE_SHAPE: Shape = { engines: true, seedRevision: true };
const ENGINE_ROW_SHAPE: Shape = { id: true, label: true, bin: true, args: true, promptArgs: true, continueArgs: true };

/** engines.json for `rows`, with what the saved one (`raw`) held that this version doesn't know: in the file, and in each row by its id. */
function carryEngines(rows: readonly EngineRow[], revision: number, raw: unknown): Record<string, unknown> {
  const savedList = raw && typeof raw === "object" ? (Array.isArray(raw) ? raw : (raw as { engines?: unknown }).engines) : null;
  const saved = new Map<string, unknown>();
  if (Array.isArray(savedList)) {
    for (const item of savedList) {
      const id = item && typeof item === "object" ? (item as { id?: unknown }).id : null;
      if (typeof id === "string" && !saved.has(id.trim())) saved.set(id.trim(), item);
    }
  }
  const engines = rows.map((row) => carryUnknown(row as unknown as Record<string, unknown>, saved.get(row.id), ENGINE_ROW_SHAPE));
  return carryUnknown({ engines, seedRevision: revision }, Array.isArray(raw) ? null : raw, ENGINE_FILE_SHAPE);
}

function isLayoutNode(value: unknown, depth = 0): value is LayoutNode {
  if (!value || typeof value !== "object" || depth > 12) return false;
  const node = value as Record<string, unknown>;
  if (node.kind === "pane") {
    const launch = node.launch as Record<string, unknown> | undefined;
    if (typeof node.id !== "string" || !launch) return false;
    if (launch.type === "shell") return true;
    if (launch.type !== "engine" || typeof launch.engineId !== "string") return false;
    if (launch.agentId !== undefined && typeof launch.agentId !== "string") return false;
    if (launch.model !== undefined && typeof launch.model !== "string") return false;
    if (launch.effort !== undefined && typeof launch.effort !== "string") return false;
    if (launch.cliMode !== undefined && typeof launch.cliMode !== "string") return false;
    if (launch.swarm !== undefined && typeof launch.swarm !== "boolean") return false;
    return launch.agyOrchestrator === undefined || (typeof launch.agyOrchestrator === "object" && launch.agyOrchestrator !== null);
  }
  if (node.kind === "split") {
    return (
      (node.dir === "row" || node.dir === "col") &&
      typeof node.ratio === "number" &&
      isLayoutNode(node.a, depth + 1) &&
      isLayoutNode(node.b, depth + 1)
    );
  }
  return false;
}

/**
 * The JSON files in the config folder: settings.json (mode 0600), engines.json, workspaces.json and
 * one layouts/<workspace>.json per workspace. Settings, engines and workspaces go through the read
 * cache, and through `files`: one that can't be read serves its last good copy, and is never saved over.
 */
export class Config {
  private readonly configRoot: string;
  private readonly cache: ReadCache;
  private readonly files: JsonFiles;

  constructor(configRoot: string, cache: ReadCache, files: JsonFiles) {
    this.configRoot = configRoot;
    this.cache = cache;
    this.files = files;
  }

  readSettings(): Settings {
    return this.cache.read(path.join(this.configRoot, "settings.json"), () => this.loadSettings());
  }

  private loadSettings(): Settings {
    const file = path.join(this.configRoot, "settings.json");
    const defaults = defaultSettings();
    const read = this.files.read(file);
    if (read.state === "ok") return this.normalizeSettings(read.value as Partial<Settings>, defaults);
    // One that can't be read (a hand edit half done, or a CLI writing it in place) serves the last copy
    // that read correctly: falling back to defaults would turn Sync and the phone page off. It is left for
    // its author, and the window says so (JsonFiles). Only a file that was never there starts as defaults.
    if (read.saved) return this.normalizeSettings(read.saved as Partial<Settings>, defaults);
    if (read.state === "missing") this.files.write(file, { version: SETTINGS_VERSION, ...defaults }, 0o600);
    return defaults;
  }

  private normalizeSettings(raw: Partial<Settings>, defaults = defaultSettings()): Settings {
    return {
      defaultEngine: str(raw.defaultEngine) || defaults.defaultEngine,
      defaultShell: str(raw.defaultShell) || defaults.defaultShell,
      notify: bool(raw.notify, defaults.notify),
      terminalFontSize:
        typeof raw.terminalFontSize === "number" && raw.terminalFontSize >= 8 && raw.terminalFontSize <= 32
          ? raw.terminalFontSize
          : defaults.terminalFontSize,
      terminalFontFamily: str(raw.terminalFontFamily) || defaults.terminalFontFamily,
      terminalPassthrough: bool(raw.terminalPassthrough, defaults.terminalPassthrough),
      terminalLocalLinkTarget: normalizeTerminalUrlTarget(raw.terminalLocalLinkTarget, defaults.terminalLocalLinkTarget),
      terminalWebLinkTarget: normalizeTerminalUrlTarget(raw.terminalWebLinkTarget, defaults.terminalWebLinkTarget),
      terminalFileLinkTarget: normalizeTerminalFileTarget(raw.terminalFileLinkTarget, defaults.terminalFileLinkTarget),
      terminalCtrlClickLinks: bool(raw.terminalCtrlClickLinks, defaults.terminalCtrlClickLinks),
      zergMode: bool(raw.zergMode, defaults.zergMode),
      // "builtin" was Apex Forge before any theme could be picked.
      theme: raw.theme === "builtin" ? "apex-forge" : isThemeId(str(raw.theme)) ? str(raw.theme) : defaults.theme,
      tourDone: bool(raw.tourDone, defaults.tourDone),
      checkUpdates: bool(raw.checkUpdates, defaults.checkUpdates),
      language: /^(system|[a-z]{2,3}(-[A-Za-z]{2,4})?)$/.test(str(raw.language)) ? str(raw.language) : defaults.language,
      voice: normalizeVoiceSettings(raw.voice, defaults.voice),
      sounds: normalizeSoundSettings(raw.sounds, defaults.sounds),
      tray: bool(raw.tray, defaults.tray),
      closeToTray: bool(raw.closeToTray, defaults.closeToTray),
      usage: bool(raw.usage, defaults.usage),
      poolUsage: bool(raw.poolUsage, defaults.poolUsage),
      planLimits: bool(raw.planLimits, defaults.planLimits),
      quotaAlerts: bool(raw.quotaAlerts, defaults.quotaAlerts),
      activity: raw.activity === "off" || raw.activity === "github" ? raw.activity : defaults.activity,
      rail: {
        order: names(raw.rail?.order),
        hidden: names(raw.rail?.hidden),
        position: raw.rail?.position === "top" ? "top" : "left",
      },
      keepRuns: {
        days: count(raw.keepRuns?.days, 36500, defaults.keepRuns.days),
        maxMb: count(raw.keepRuns?.maxMb, 1_000_000, defaults.keepRuns.maxMb),
      },
      companion: normalizeCompanion(raw.companion),
      agentTalk: {
        on: bool(raw.agentTalk?.on, defaults.agentTalk.on),
        maxMessages: messageLimit(raw.agentTalk?.maxMessages) ?? defaults.agentTalk.maxMessages,
        reviewRounds: Math.max(1, count(raw.agentTalk?.reviewRounds, 5, defaults.agentTalk.reviewRounds)),
        lead: str(raw.agentTalk?.lead).trim(),
        handOff: raw.agentTalk?.handOff === "go" ? "go" : "ask",
        maxWorking: Math.max(1, count(raw.agentTalk?.maxWorking, 20, defaults.agentTalk.maxWorking)),
        maxHandOffs: Math.max(1, count(raw.agentTalk?.maxHandOffs, 50, defaults.agentTalk.maxHandOffs)),
        leadApplies: bool(raw.agentTalk?.leadApplies, defaults.agentTalk.leadApplies),
      },
      orchestrator: (() => {
        const effort = str(raw.orchestrator?.effort).trim().toLowerCase();
        const mode = normalizeApprovalMode(raw.orchestrator?.mode, defaults.orchestrator.mode);
        return {
          engine: str(raw.orchestrator?.engine).trim() || defaults.orchestrator.engine,
          mode,
          fullControl: bool(raw.orchestrator?.fullControl, defaults.orchestrator.fullControl ?? false),
          model: cleanModel(str(raw.orchestrator?.model)),
          projectsFolder: str(raw.orchestrator?.projectsFolder).trim().slice(0, 500),
          terse: bool(raw.orchestrator?.terse, defaults.orchestrator.terse ?? true),
          commands: bool(raw.orchestrator?.commands, defaults.orchestrator.commands ?? true),
          web: normalizeVibyWeb(raw.orchestrator?.web, defaults.orchestrator.web),
          watch: normalizeWatchSettings(raw.orchestrator?.watch),
          proactiveVoice: normalizeProactiveVoiceSettings(raw.orchestrator?.proactiveVoice),
          ...(/^[a-z]{2,12}$/.test(effort) ? { effort } : {}),
        };
      })(),
      local: normalizeLocalSettings(raw.local, defaults.local),
      computerUse: (() => {
        const grant = (value: unknown, fallback: ComputerUseGrant): ComputerUseGrant => {
          const g = value && typeof value === "object" ? (value as Partial<ComputerUseGrant>) : {};
          return { see: bool(g.see, fallback.see), pointer: bool(g.pointer, fallback.pointer), keys: bool(g.keys, fallback.keys) };
        };
        const cu = raw.computerUse;
        const pace = cu?.pace === "fastest" || cu?.pace === "careful" ? cu.pace : "balanced";
        return {
          on: bool(cu?.on, defaults.computerUse.on),
          app: grant(cu?.app, defaults.computerUse.app),
          browser: grant(cu?.browser, defaults.computerUse.browser),
          desktop: grant(cu?.desktop, defaults.computerUse.desktop),
          pace,
          pauseOnMouseMove: bool(cu?.pauseOnMouseMove, defaults.computerUse.pauseOnMouseMove ?? true),
          highlightActions: bool(cu?.highlightActions, defaults.computerUse.highlightActions ?? true),
        };
      })(),
      sync: {
        enabled: bool(raw.sync?.enabled, defaults.sync.enabled),
        // One line, as it will sit in a branch name and a notification on the other machine.
        name: str(raw.sync?.name).replace(/\s+/g, " ").trim().slice(0, 40),
      },
      security: normalizeSecuritySettings(raw.security, defaults.security),
    };
  }

  /** Save `settings`, keeping any field a newer VibeForge wrote that this one doesn't know. */
  writeSettings(settings: Settings): void {
    const file = path.join(this.configRoot, "settings.json");
    const raw = this.files.beforeWrite(file);
    const known = { version: formatVersion(raw, SETTINGS_VERSION), ...settings } as Record<string, unknown>;
    this.files.write(file, carryUnknown(known, raw, SETTINGS_SHAPE), 0o600);
    this.cache.put(file, this.normalizeSettings(settings));
  }

  readEngineRows(): EngineRow[] {
    return this.cache.read(path.join(this.configRoot, "engines.json"), () => this.loadEngineRows());
  }

  private loadEngineRows(): EngineRow[] {
    const file = path.join(this.configRoot, "engines.json");
    const read = this.files.read(file);
    // As with settings.json, one that can't be read serves its last good copy (custom CLIs would vanish
    // otherwise), and only a file that was never there is written.
    const raw = (read.state === "ok" ? read.value : read.saved) as { engines?: unknown; seedRevision?: unknown } | unknown[] | undefined;
    if (!raw) {
      const seeded = seedEngines();
      if (read.state === "missing") this.files.write(file, { engines: seeded, seedRevision: ENGINE_SEED_REVISION }, 0o600);
      return seeded;
    }
    const saved = normalizeEngineRows(raw);
    const revision = !Array.isArray(raw) && typeof raw.seedRevision === "number" ? raw.seedRevision : 1;
    const merged = mergeEngineRows(saved, revision);
    // Caught up only from an older file, keeping what this version doesn't know. One a newer
    // VibeForge wrote (a higher seedRevision) is never rewritten just by reading it.
    if (merged.changed && read.state === "ok" && revision <= ENGINE_SEED_REVISION) this.files.write(file, carryEngines(merged.rows, merged.revision, raw), 0o600);
    return merged.rows;
  }

  writeEngineRows(rows: EngineRow[]): void {
    const file = path.join(this.configRoot, "engines.json");
    const raw = this.files.beforeWrite(file) as { seedRevision?: unknown } | null;
    const revision = raw && typeof raw.seedRevision === "number" ? raw.seedRevision : ENGINE_SEED_REVISION;
    const normalized = normalizeEngineRows(rows);
    // A field in a row (or in the file) that a newer VibeForge added is kept through the save.
    this.files.write(file, carryEngines(normalized, revision, raw), 0o600);
    this.cache.put(file, normalized);
  }

  readWorkspaces(): WorkspaceFile {
    const file = path.join(this.configRoot, "workspaces.json");
    // Read for nearly everything (each task, run and terminal names its workspace): parsed once while it holds still.
    return this.cache.read(file, () => {
      const read = this.files.read(file);
      // One that can't be read lists the workspaces it held when it last read correctly.
      const raw = (read.state === "ok" ? read.value : read.saved) ?? null;
      return normalizeWorkspaceFile(raw);
    });
  }

  /** Save the workspaces, keeping any field in workspaces.json (or in one workspace) that this version doesn't know. */
  writeWorkspaces(file: WorkspaceFile): void {
    const target = path.join(this.configRoot, "workspaces.json");
    const raw = this.files.beforeWrite(target);
    const normalized = normalizeWorkspaceFile(file);
    this.files.write(target, carryWorkspaces(normalized, raw), 0o600);
    this.cache.put(target, normalized);
  }

  readLayout(workspaceId: string): LayoutNode | null {
    if (!isSafeId(workspaceId)) return null;
    const file = path.join(this.configRoot, "layouts", `${workspaceId}.json`);
    return this.cache.read(file, () => {
      const raw = readJson<unknown>(file, null);
      return isLayoutNode(raw) ? raw : null;
    });
  }

  writeLayout(workspaceId: string, layout: LayoutNode | null): void {
    if (!isSafeId(workspaceId)) return;
    const file = path.join(this.configRoot, "layouts", `${workspaceId}.json`);
    if (!layout) {
      fs.rmSync(file, { force: true });
      this.cache.forget(file);
      return;
    }
    if (!isLayoutNode(layout)) throw new Error("Layout is not valid");
    writeJson(file, layout);
    this.cache.put(file, layout);
  }

  readAccounts(): AccountsFile {
    const file = path.join(this.configRoot, "accounts.json");
    return this.cache.read(file, () => {
      const read = this.files.read(file);
      const raw = (read.state === "ok" ? read.value : read.saved) ?? null;
      return raw ? normalizeAccountsFile(raw) : emptyAccountsFile();
    });
  }

  writeAccounts(file: AccountsFile): void {
    const target = path.join(this.configRoot, "accounts.json");
    const raw = this.files.beforeWrite(target);
    const normalized = normalizeAccountsFile(file);
    this.files.write(target, carryUnknown(normalized as unknown as Record<string, unknown>, raw, { version: true, providers: true }), 0o600);
    this.cache.put(target, normalized);
  }
}
