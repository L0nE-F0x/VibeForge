import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse, stringify } from "yaml";
import type { MemoryFlag, MemoryProposal } from "../../shared/memory.js";
import { cleanModel, normalizeAgyOrchestrator, normalizeEffort } from "../../shared/launch-options.js";
import { normalizeChecklist } from "../../shared/task-graph.js";
import { tildify } from "../../shared/text.js";
import { noteOwnDelete, writeFileAtomic } from "../fsx.js";
import { normalizeRoutineTimeout } from "../routines.js";
import { isSafeId, slugify } from "../slug.js";
import { TASK_STATUSES } from "../tasks.js";
import { appliedFiles, type WorkingCopy } from "../worktrees.js";
import type { Agent, AgentTier, LibraryKind, Routine, Schedule, Skill, Task, TaskStatus, UnreadableItem } from "../types.js";
import { carryUnknown, formatVersion, type Shape } from "./carry.js";
import { bool, fromHome, str, strList, strOrNull } from "./fields.js";
import { JsonFiles } from "./json-files.js";
import { settledFileStamp, type ReadCache } from "./read-cache.js";

export const MEMORY_STARTER =
  "<!-- Preferences, decisions, constraints, and lessons that should still matter next week. Dated bullets. No secrets. VibeForge adds this file to every run of this agent. -->\n";

function schedule(value: unknown): Schedule {
  if (value && typeof value === "object") {
    const record = value as { kind?: unknown; expr?: unknown; minutes?: unknown };
    if (record.kind === "cron") return { kind: "cron", expr: str(record.expr).trim() };
    if (record.kind === "every") return { kind: "every", minutes: Number(record.minutes) };
  }
  return { kind: "every", minutes: 0 };
}

function yamlText(value: unknown): string {
  return stringify(value, { lineWidth: 0 });
}

/**
 * A file or folder in the config folder that is there but couldn't be read (permissions, a disk
 * error, YAML that doesn't parse): not one that is missing. Its message says which and why, in
 * English the window translates (core.read* in the i18n files).
 */
export class UnreadableError extends Error {
  constructor(
    readonly file: string,
    message: string,
  ) {
    // Named plain "Error", as Electron passes "<name>: <message>" to the window, which keeps the message.
    super(message);
  }
}

/**
 * agent.yaml's format, written into it as `version`. Raise it with a migration when a field
 * changes meaning; a file a newer VibeForge wrote keeps its own number (see formatVersion).
 */
export const AGENT_VERSION = 1;

/** Every field agent.yaml has in this version; anything else in the file is carried through a save. */
const AGENT_SHAPE: Shape = {
  version: true,
  // Retired: an agent once had a voice of its own. Named here, so a save drops it rather than carrying it.
  voice: true,
  ...({
    id: true,
    name: true,
    engine: true,
    brief: true,
    memoryFile: true,
    places: true,
    skills: true,
    allowRoutines: true,
    goodAt: true,
    tier: true,
    model: true,
    effort: true,
    cliMode: true,
    agyOrchestrator: true,
    createdAt: true,
    updatedAt: true,
  } satisfies Record<keyof Agent, true>),
};

/** What an agent.yaml about to be saved over holds now, for the fields a newer version added; null when none. */
function savedYaml(file: string): unknown {
  try {
    return parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

/** No such file or folder yet: the one failure that means "not there". */
function isMissing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function shown(file: string): string {
  return tildify(file, os.homedir());
}

/** Why reading `file` failed, as an UnreadableError. */
export function unreadable(file: string, error: unknown): UnreadableError {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "EACCES" || code === "EPERM") return new UnreadableError(file, `Couldn't read ${shown(file)}: VibeForge isn't allowed to. Check its permissions.`);
  // Node's message names the call and the path again ("EIO: i/o error, read '/…'"): the reason is enough.
  const detail = error instanceof Error ? error.message.replace(/, \w+(?: '[^']*')+$/, "") : String(error);
  return new UnreadableError(file, `Couldn't read ${shown(file)}: ${detail}`);
}

/** A text file's contents; null when there is no such file. One that is there but can't be read throws. */
function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw unreadable(file, error);
  }
}

/** A YAML file's fields; null when there is no such file. One that can't be read, doesn't parse or holds no fields throws. */
function readYaml(file: string): Record<string, unknown> | null {
  const text = readText(file);
  if (text === null) return null;
  let value: unknown;
  try {
    value = parse(text);
  } catch (error) {
    const detail = (error instanceof Error ? error.message : String(error)).split("\n")[0].trim().replace(/:$/, "");
    throw new UnreadableError(file, `Couldn't read ${shown(file)}: it isn't valid YAML (${detail}).`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnreadableError(file, `Couldn't read ${shown(file)}: it doesn't hold any fields.`);
  return value as Record<string, unknown>;
}

const MEMORY_FLAGS: readonly MemoryFlag[] = ["command", "url", "instruction"];

/** One proposal as saved, or null for an entry that isn't one. */
function normalizeProposal(value: unknown): MemoryProposal | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const id = str(record.id).trim();
  const note = str(record.note).trim();
  if (!id || !note) return null;
  const flags = strList(record.flags).filter((flag): flag is MemoryFlag => MEMORY_FLAGS.includes(flag as MemoryFlag));
  const at = str(record.at);
  return { id, note, flags, at: Number.isNaN(Date.parse(at)) ? new Date(0).toISOString() : at, runId: strOrNull(record.runId) };
}

/** What `read` gives, or null for an item that is there but couldn't be read: for the many callers that only look something up. */
function orNull<T>(read: () => T | null): T | null {
  try {
    return read();
  } catch (error) {
    if (error instanceof UnreadableError) return null;
    throw error;
  }
}

/** The items of one kind that could be read, and the files that couldn't. */
interface Scan<T> {
  items: T[];
  unreadable: UnreadableItem[];
}

/** A "good at" line: one line, short enough for a roster. */
export function oneLine(text: string, max = 160): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

/** Every field a routine's file has in this version; anything else in it is carried through a save. */
const ROUTINE_SHAPE: Shape = {
  ...({
    id: true,
    name: true,
    agentId: true,
    enabled: true,
    schedule: true,
    prompt: true,
    notify: true,
    timeoutMinutes: true,
    isolated: true,
    copy: true,
    lastFiredAt: true,
    lastMissedAt: true,
    skippedSlots: true,
    shareCheckout: true,
    cwd: true,
    engine: true,
    model: true,
    effort: true,
    cliMode: true,
    agyOrchestrator: true,
  } satisfies Record<keyof Routine, true>),
};

/**
 * What the scheduler keeps about a routine as it runs: when it last fired or missed a slot, the
 * slots it skipped, and the copy a run made. Kept in the data folder, not in routines/<id>.yaml, so
 * the file a person edits is only written when they (or the window) change it, never by a routine
 * running. A routine saved before 3.17.1 has these in its file; they are read from there until the
 * first save moves them.
 */
const ROUTINE_STATE = ["lastFiredAt", "lastMissedAt", "skippedSlots", "copy"] as const;
type RoutineState = Pick<Routine, (typeof ROUTINE_STATE)[number]>;
const ROUTINE_STATE_FILE = "routine-state.json";

function routineOwn(routine: Routine): Omit<Routine, keyof RoutineState> {
  const { lastFiredAt: _fired, lastMissedAt: _missed, skippedSlots: _skipped, copy: _copy, ...own } = routine;
  return own;
}

function routineState(routine: Routine): RoutineState {
  return { lastFiredAt: routine.lastFiredAt, lastMissedAt: routine.lastMissedAt, skippedSlots: routine.skippedSlots, copy: routine.copy };
}

/** routine-state.json's records, by routine id; empty for anything that isn't one. */
function parseStates(value: unknown): Record<string, RoutineState> {
  const list = value && typeof value === "object" ? (value as { routines?: unknown }).routines : null;
  // A null prototype, so a routine id can never reach Object.prototype.
  const out: Record<string, RoutineState> = Object.create(null);
  if (!list || typeof list !== "object" || Array.isArray(list)) return out;
  for (const [id, entry] of Object.entries(list)) {
    if (!isSafeId(id) || !entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    out[id] = { lastFiredAt: strOrNull(record.lastFiredAt), lastMissedAt: strOrNull(record.lastMissedAt), skippedSlots: skippedSlots(record.skippedSlots), copy: workingCopy(record.copy) };
  }
  return out;
}

/** Every field a task's file has in this version; anything else in it is carried through a save. */
const TASK_SHAPE: Shape = {
  ...({
    id: true,
    title: true,
    body: true,
    status: true,
    agentId: true,
    workspaceId: true,
    runIds: true,
    isolated: true,
    copy: true,
    shareCheckout: true,
    sourceRunId: true,
    askedBy: true,
    engine: true,
    model: true,
    effort: true,
    cliMode: true,
    agyOrchestrator: true,
    blockedBy: true,
    checklist: true,
    queuedOnDeps: true,
    createdAt: true,
    updatedAt: true,
  } satisfies Record<keyof Task, true>),
};

export function agentTier(value: unknown): AgentTier {
  return value === "fast" || value === "everyday" || value === "strong" ? value : "";
}

function normalizeAgent(id: string, value: unknown): Agent | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const model = cleanModel(str(record.model));
  const effort = normalizeEffort(str(record.effort));
  const cliMode = str(record.cliMode).trim();
  const agyOrchestrator = normalizeAgyOrchestrator(record.agyOrchestrator);
  return {
    id,
    name: str(record.name) || id,
    engine: str(record.engine),
    brief: str(record.brief),
    memoryFile: "memory.md",
    places: strList(record.places).map(fromHome),
    skills: strList(record.skills),
    allowRoutines: bool(record.allowRoutines, true),
    goodAt: oneLine(str(record.goodAt)),
    tier: agentTier(record.tier),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(cliMode ? { cliMode } : {}),
    ...(agyOrchestrator ? { agyOrchestrator } : {}),
    createdAt: str(record.createdAt),
    updatedAt: str(record.updatedAt),
  };
}

/** SKILL.md's front matter (group 1) and body (group 2). */
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/**
 * The front matter fields VibeForge uses. A SKILL.md can hold more, from the Agent Skills format
 * other CLIs read (`allowed-tools`, `license`, `metadata`) or written by hand: a save carries them over.
 */
const SKILL_SHAPE: Shape = { name: true, description: true };

/** The front matter of a SKILL.md about to be saved over; null when there is none, or it doesn't parse. */
function savedFront(file: string): unknown {
  try {
    const match = fs.readFileSync(file, "utf8").match(FRONT_MATTER);
    return match ? (parse(match[1]) as unknown) : null;
  } catch {
    return null;
  }
}

export function parseSkill(id: string, text: string): Skill {
  const match = text.match(FRONT_MATTER);
  if (!match) return { id, name: id, description: "", body: text.trim() };
  let front: { name?: unknown; description?: unknown } | null;
  try {
    front = parse(match[1]) as { name?: unknown; description?: unknown } | null;
  } catch {
    front = null;
  }
  return {
    id,
    name: str(front?.name, id) || id,
    description: str(front?.description),
    body: match[2].replace(/^\s*\n/, "").trimEnd(),
  };
}

/** SKILL.md for `skill`, with the front matter fields of `saved` (what the file held) that VibeForge doesn't use. */
export function skillDocument(skill: Skill, saved: unknown = null): string {
  const front = yamlText(carryUnknown({ name: skill.name, description: skill.description }, saved, SKILL_SHAPE)).trimEnd();
  return `---\n${front}\n---\n\n${skill.body.trim()}\n`;
}

function normalizeRoutine(id: string, value: unknown): Routine | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const rawCwd = str(record.cwd).trim();
  const cwd = rawCwd ? fromHome(rawCwd) : "";
  const engine = str(record.engine).trim();
  const model = str(record.model).trim();
  const effort = str(record.effort).trim().toLowerCase();
  const cliMode = str(record.cliMode).trim();
  const agyOrchestrator = normalizeAgyOrchestrator(record.agyOrchestrator);
  return {
    id,
    name: str(record.name) || id,
    agentId: str(record.agentId),
    enabled: bool(record.enabled, true),
    schedule: schedule(record.schedule),
    prompt: str(record.prompt),
    notify: bool(record.notify, true),
    timeoutMinutes: normalizeRoutineTimeout(record.timeoutMinutes),
    isolated: record.isolated === true,
    copy: workingCopy(record.copy),
    lastFiredAt: strOrNull(record.lastFiredAt),
    lastMissedAt: strOrNull(record.lastMissedAt),
    skippedSlots: skippedSlots(record.skippedSlots),
    shareCheckout: record.shareCheckout === true,
    ...(cwd ? { cwd } : {}),
    ...(engine ? { engine } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(cliMode ? { cliMode } : {}),
    ...(agyOrchestrator ? { agyOrchestrator } : {}),
  };
}

function skippedSlots(value: unknown): Routine["skippedSlots"] {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const count = Number(record.count);
  const runId = str(record.runId);
  const lastAt = str(record.lastAt);
  return Number.isInteger(count) && count > 0 && runId && lastAt ? { runId, count, lastAt } : null;
}

function normalizeTask(id: string, value: unknown): Task | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const status = str(record.status, "todo") as TaskStatus;
  const engine = str(record.engine).trim();
  const model = str(record.model).trim();
  const effort = str(record.effort).trim().toLowerCase();
  const cliMode = str(record.cliMode).trim();
  const agyOrchestrator = normalizeAgyOrchestrator(record.agyOrchestrator);
  const blockedBy = [...new Set(strList(record.blockedBy).filter((depId) => depId !== id))];
  const checklist = normalizeChecklist(record.checklist);
  const queuedOnDeps = record.queuedOnDeps === true;
  return {
    id,
    title: str(record.title) || id,
    body: str(record.body),
    status: TASK_STATUSES.includes(status) ? status : "todo",
    agentId: strOrNull(record.agentId),
    workspaceId: strOrNull(record.workspaceId),
    runIds: strList(record.runIds),
    isolated: record.isolated === true,
    copy: workingCopy(record.copy),
    shareCheckout: record.shareCheckout === true,
    sourceRunId: strOrNull(record.sourceRunId),
    askedBy: strOrNull(record.askedBy),
    ...(engine ? { engine } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(cliMode ? { cliMode } : {}),
    ...(agyOrchestrator ? { agyOrchestrator } : {}),
    ...(blockedBy.length ? { blockedBy } : {}),
    ...(checklist.length ? { checklist } : {}),
    ...(queuedOnDeps ? { queuedOnDeps: true } : {}),
    createdAt: str(record.createdAt),
    updatedAt: str(record.updatedAt),
  };
}

function workingCopy(value: unknown): WorkingCopy | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const [copyPath, branch, base, repo] = [record.path, record.branch, record.base, record.repo].map((item) => str(item));
  if (!path.isAbsolute(copyPath) || !path.isAbsolute(repo) || !/^vibeforge\/[A-Za-z0-9._-]+$/.test(branch) || !/^[0-9a-f]{7,64}$/.test(base)) return null;
  const seeded = strList(record.seeded);
  const applied = appliedFiles(record.applied);
  return { path: copyPath, branch, base, repo, ...(seeded.length ? { seeded } : {}), ...(applied.length ? { applied } : {}) };
}

/**
 * What people write by hand in the config folder: agents/<id>/agent.yaml and memory.md,
 * skills/<id>/SKILL.md, routines/<id>.yaml and tasks/<id>.yaml. Agents go through the read cache.
 *
 * Reading tells "not there" from "there but unreadable". A list throws UnreadableError when its
 * folder can't be read (one that doesn't exist yet is just empty), and leaves out a file it can't
 * read, which `unreadableFiles` names. `read*` throws for an unreadable item; `get*` gives null
 * for it, as for a missing one, for the callers that only look something up.
 */
export class Library {
  private readonly configRoot: string;
  private readonly cache: ReadCache;
  /** Where the scheduler's own record of each routine is kept (see ROUTINE_STATE). */
  private readonly stateFile: string;
  /** routine-state.json goes through these, as settings.json does: one that can't be read is never saved over. */
  private readonly files: JsonFiles;
  /** Settled per-file unreadable errors, keyed by exact file inode/mode/size/mtime/ctime. */
  private readonly unreadableFiles = new Map<string, { key: string; file: string; message: string }>();

  constructor(configRoot: string, cache: ReadCache, dataRoot: string = configRoot, files: JsonFiles = new JsonFiles()) {
    this.configRoot = configRoot;
    this.cache = cache;
    this.stateFile = path.join(dataRoot, ROUTINE_STATE_FILE);
    this.files = files;
  }

  private readCachedFile<T>(file: string, load: () => T): T {
    const stamp = settledFileStamp(file);
    const bad = stamp ? this.unreadableFiles.get(file) : undefined;
    if (stamp && bad?.key === stamp.key) throw new UnreadableError(bad.file, bad.message);
    try {
      const value = this.cache.read(file, load);
      this.unreadableFiles.delete(file);
      return value;
    } catch (error) {
      if (error instanceof UnreadableError && stamp?.settled) {
        this.unreadableFiles.set(file, { key: stamp.key, file: error.file, message: error.message });
      } else {
        this.unreadableFiles.delete(file);
      }
      throw error;
    }
  }

  // ---------------------------------------------------------------- agents

  /** A free id for `base` in `dir`: not a file there, and not one `inUse` still answers for. */
  uniqueId(dir: string, base: string, extension: string, inUse: (id: string) => boolean = () => false): string {
    const root = slugify(base);
    const taken = (id: string) => fs.existsSync(path.join(dir, `${id}${extension}`)) || inUse(id);
    if (!taken(root)) return root;
    let count = 2;
    while (taken(`${root}-${count}`)) count += 1;
    return `${root}-${count}`;
  }

  listAgents(): Agent[] {
    return this.scanAgents().items.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The agent, or null when it isn't there. Throws UnreadableError when it is there but can't be read. */
  readAgent(id: string): Agent | null {
    if (!isSafeId(id)) return null;
    const file = path.join(this.configRoot, "agents", id, "agent.yaml");
    return this.readCachedFile(file, () => normalizeAgent(id, readYaml(file)));
  }

  /** As readAgent, with null for one that can't be read too. */
  getAgent(id: string): Agent | null {
    return orNull(() => this.readAgent(id));
  }

  /** Save `agent`, keeping any field a newer VibeForge wrote into its agent.yaml that this one doesn't know. */
  writeAgent(agent: Agent): void {
    const dir = path.join(this.configRoot, "agents", agent.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const memoryPath = path.join(dir, "memory.md");
    if (!fs.existsSync(memoryPath)) fs.writeFileSync(memoryPath, MEMORY_STARTER, { mode: 0o600 });
    const file = path.join(dir, "agent.yaml");
    const raw = savedYaml(file);
    const known = { version: formatVersion(raw, AGENT_VERSION), ...agent, memoryFile: "memory.md" };
    writeFileAtomic(file, yamlText(carryUnknown(known, raw, AGENT_SHAPE)));
    this.cache.forget(file);
    this.unreadableFiles.delete(file);
  }

  /** An agent's memory; empty when it has none yet. Throws UnreadableError when memory.md is there but can't be read. */
  readMemory(agentId: string): string {
    if (!isSafeId(agentId)) return "";
    return readText(path.join(this.configRoot, "agents", agentId, "memory.md")) ?? "";
  }

  writeMemory(agentId: string, text: string): void {
    if (!isSafeId(agentId)) throw new Error("Agent is missing");
    writeFileAtomic(path.join(this.configRoot, "agents", agentId, "memory.md"), text);
  }

  /**
   * Lines the agent proposed for its memory, waiting for the person: agents/<id>/proposed.json.
   * Kept apart from memory.md, so they never reach a prompt and Sync never carries them. Empty when
   * there are none; a file that is there but can't be read throws UnreadableError.
   */
  readProposals(agentId: string): MemoryProposal[] {
    if (!isSafeId(agentId)) return [];
    const file = path.join(this.configRoot, "agents", agentId, "proposed.json");
    const text = readText(file);
    if (text === null || !text.trim()) return [];
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new UnreadableError(file, `Couldn't read ${shown(file)}: it isn't valid JSON.`);
    }
    const list = value && typeof value === "object" ? (value as { proposals?: unknown }).proposals : null;
    return Array.isArray(list) ? list.flatMap((item) => normalizeProposal(item) ?? []) : [];
  }

  writeProposals(agentId: string, proposals: readonly MemoryProposal[]): void {
    if (!isSafeId(agentId)) throw new Error("Agent is missing");
    const file = path.join(this.configRoot, "agents", agentId, "proposed.json");
    if (!proposals.length) {
      noteOwnDelete(file);
      fs.rmSync(file, { force: true });
      return;
    }
    writeFileAtomic(file, `${JSON.stringify({ version: 1, proposals }, null, 2)}\n`);
  }

  // ---------------------------------------------------------------- skills

  listSkills(): Skill[] {
    return this.scanSkills().items.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The skill, or null when it isn't there. Throws UnreadableError when it is there but can't be read. */
  readSkill(id: string): Skill | null {
    if (!isSafeId(id)) return null;
    const file = path.join(this.configRoot, "skills", id, "SKILL.md");
    return this.readCachedFile(file, () => {
      const raw = readText(file);
      return raw === null ? null : parseSkill(id, raw);
    });
  }

  /** As readSkill, with null for one that can't be read too. */
  getSkill(id: string): Skill | null {
    return orNull(() => this.readSkill(id));
  }

  /** SKILL.md as written; null when it isn't there. Throws UnreadableError when it is there but can't be read. */
  readSkillRaw(id: string): string | null {
    if (!isSafeId(id)) return null;
    return readText(path.join(this.configRoot, "skills", id, "SKILL.md"));
  }

  writeSkill(skill: Skill): void {
    const dir = path.join(this.configRoot, "skills", skill.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const file = path.join(dir, "SKILL.md");
    writeFileAtomic(file, skillDocument(skill, savedFront(file)));
    this.cache.forget(file);
    this.unreadableFiles.delete(file);
  }

  /** Where a skill, routine or task lives on disk, for moving it aside (see Trash). Null for a bad id. */
  pathOf(kind: "skill" | "routine" | "task", id: string): string | null {
    if (!isSafeId(id)) return null;
    if (kind === "skill") return path.join(this.configRoot, "skills", id);
    return path.join(this.configRoot, kind === "routine" ? "routines" : "tasks", `${id}.yaml`);
  }

  deleteSkill(id: string): void {
    if (!isSafeId(id)) return;
    const dir = path.join(this.configRoot, "skills", id);
    noteOwnDelete(dir);
    fs.rmSync(dir, { recursive: true, force: true });
    const file = path.join(dir, "SKILL.md");
    this.cache.forget(file);
    this.unreadableFiles.delete(file);
  }

  // ---------------------------------------------------------------- routines

  listRoutines(): Routine[] {
    return this.scanRoutines().items.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** The routine, or null when it isn't there. Throws UnreadableError when it is there but can't be read. */
  readRoutine(id: string, knownStates?: Record<string, RoutineState>): Routine | null {
    if (!isSafeId(id)) return null;
    const file = path.join(this.configRoot, "routines", `${id}.yaml`);
    const routine = this.readCachedFile(file, () => normalizeRoutine(id, readYaml(file)));
    if (!routine) return null;
    // The scheduler's record, once there is one: the file's own fields are from before 3.17.1.
    const states = knownStates ?? this.readStates();
    return Object.hasOwn(states, id) ? { ...routine, ...states[id] } : routine;
  }

  /** As readRoutine, with null for one that can't be read too. */
  getRoutine(id: string): Routine | null {
    return orNull(() => this.readRoutine(id));
  }

  /**
   * Save `routine`: what a person sets in its file, keeping any field this version doesn't know,
   * and the scheduler's record (ROUTINE_STATE) in the data folder. The file is only written when
   * something in it changes, so a routine firing leaves it as it was, comments and all.
   */
  writeRoutine(routine: Routine): void {
    const file = path.join(this.configRoot, "routines", `${routine.id}.yaml`);
    // The record first: when routine-state.json can't be read the save is refused whole, rather
    // than leaving a schedule changed with the slot it had used up forgotten.
    this.writeState(routine.id, routineState(routine));
    const raw = savedYaml(file);
    const own = routineOwn(routine);
    const saved = raw && typeof raw === "object" && !Array.isArray(raw) ? normalizeRoutine(routine.id, raw) : null;
    if (!saved || JSON.stringify(routineOwn(saved)) !== JSON.stringify(own)) {
      writeFileAtomic(file, yamlText(carryUnknown(own, raw, ROUTINE_SHAPE)));
      this.cache.forget(file);
      this.unreadableFiles.delete(file);
    }
  }

  /**
   * Save only the scheduler's record of a routine (ROUTINE_STATE), never its file, on top of what
   * is saved now. What the scheduler decided while it waited (on a folder, on a launch) can't undo
   * a pause, an edit or a delete made meanwhile. Nothing is written for a routine that is gone (or
   * can't be read): null then. Throws, as any state write does, when routine-state.json can't be read.
   */
  writeRoutineState(id: string, patch: Partial<RoutineState>): Routine | null {
    const routine = this.getRoutine(id);
    if (!routine) return null;
    const state = routineState(routine);
    for (const key of ROUTINE_STATE) if (Object.hasOwn(patch, key)) Object.assign(state, { [key]: patch[key] });
    this.writeState(id, state);
    return { ...routine, ...state };
  }

  /**
   * The scheduler's record of every routine; empty when there is none yet. One that is there but
   * can't be read (cut short, a hand edit half done, a disk error) serves the copy from when it last
   * read correctly, and is never saved over: the window names it (JsonFiles), as it does settings.json.
   * Saving over it would lose each isolated routine's copy, and with it Apply and Discard.
   */
  private readStates(): Record<string, RoutineState> {
    return this.cache.read(this.stateFile, () => {
      const read = this.files.read(this.stateFile);
      // A file removed by hand starts again empty; only one that can't be read serves its last good copy.
      return parseStates(read.state === "ok" ? read.value : read.state === "unreadable" ? read.saved : null);
    });
  }

  private writeState(id: string, state: RoutineState): void {
    const saved = this.readStates();
    if (Object.hasOwn(saved, id) && JSON.stringify(saved[id]) === JSON.stringify(state)) return;
    // Read again as it is on disk now: throws when it can't be read, so nothing is saved over it.
    const raw = this.files.beforeWrite(this.stateFile);
    const states = parseStates(raw);
    states[id] = state;
    this.files.write(this.stateFile, { version: 1, routines: states });
    this.cache.forget(this.stateFile);
  }

  deleteRoutine(id: string): void {
    if (!isSafeId(id)) return;
    const file = path.join(this.configRoot, "routines", `${id}.yaml`);
    noteOwnDelete(file);
    fs.rmSync(file, { force: true });
    this.cache.forget(file);
    this.unreadableFiles.delete(file);
  }

  // ---------------------------------------------------------------- tasks

  listTasks(): Task[] {
    return this.scanTasks().items.sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
  }

  /** The task, or null when it isn't there. Throws UnreadableError when it is there but can't be read. */
  readTask(id: string): Task | null {
    if (!isSafeId(id)) return null;
    const file = path.join(this.configRoot, "tasks", `${id}.yaml`);
    // Parsed once while the file holds still: the task board asks for every task on each refresh.
    return this.readCachedFile(file, () => normalizeTask(id, readYaml(file)));
  }

  /** As readTask, with null for one that can't be read too. */
  getTask(id: string): Task | null {
    return orNull(() => this.readTask(id));
  }

  /** Save `task`, keeping any field in its file that this version doesn't know. */
  writeTask(task: Task): void {
    const file = path.join(this.configRoot, "tasks", `${task.id}.yaml`);
    writeFileAtomic(file, yamlText(carryUnknown(task as unknown as Record<string, unknown>, savedYaml(file), TASK_SHAPE)));
    this.cache.forget(file);
    this.unreadableFiles.delete(file);
  }

  deleteTask(id: string): void {
    if (!isSafeId(id)) return;
    const file = path.join(this.configRoot, "tasks", `${id}.yaml`);
    noteOwnDelete(file);
    fs.rmSync(file, { force: true });
    this.cache.forget(file);
    this.unreadableFiles.delete(file);
  }

  // ---------------------------------------------------------------- reading a whole folder

  /**
   * The files a list left out because they are there but couldn't be read, of every kind, so the
   * window can name them. A folder that can't be read at all isn't here: its list throws instead.
   */
  unreadableItems(): UnreadableItem[] {
    const scans: Array<() => Scan<unknown>> = [() => this.scanAgents(), () => this.scanSkills(), () => this.scanRoutines(), () => this.scanTasks()];
    return scans.flatMap((scan) => orNull(() => scan().unreadable) ?? []);
  }

  private scanAgents(): Scan<Agent> {
    return this.collect("agent", this.folderIds("agents", "/"), (id) => this.readAgent(id));
  }

  private scanSkills(): Scan<Skill> {
    return this.collect("skill", this.folderIds("skills", "/"), (id) => this.readSkill(id));
  }

  private scanRoutines(): Scan<Routine> {
    const states = this.readStates();
    return this.collect("routine", this.folderIds("routines", ".yaml"), (id) => this.readRoutine(id, states));
  }

  private scanTasks(): Scan<Task> {
    return this.collect("task", this.folderIds("tasks", ".yaml"), (id) => this.readTask(id));
  }

  /**
   * The ids in a library folder: its folders ("/") or its files ending in `extension`. None when the
   * folder doesn't exist yet; UnreadableError when it is there but can't be read, so a list that
   * couldn't be read never passes for an empty one.
   */
  private folderIds(folder: string, extension: "/" | ".yaml"): string[] {
    const root = path.join(this.configRoot, folder);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return [];
      throw unreadable(root, error);
    }
    const ids =
      extension === "/"
        ? entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        : entries.filter((entry) => entry.name.endsWith(extension)).map((entry) => entry.name.slice(0, -extension.length));
    return ids.filter((id) => isSafeId(id));
  }

  /** Every item `read` finds, and each one that is there but couldn't be read. */
  private collect<T>(kind: LibraryKind, ids: readonly string[], read: (id: string) => T | null): Scan<T> {
    const scan: Scan<T> = { items: [], unreadable: [] };
    for (const id of ids) {
      try {
        const item = read(id);
        if (item) scan.items.push(item);
      } catch (error) {
        if (!(error instanceof UnreadableError)) throw error;
        scan.unreadable.push({ kind, id, file: error.file, error: error.message });
      }
    }
    return scan;
  }
}
