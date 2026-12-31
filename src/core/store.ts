import type { AccountsFile } from "../shared/accounts.js";
import type { MemoryProposal } from "../shared/memory.js";
import { ensureLayout } from "./layout.js";
import type { RUN_FILES } from "./runs.js";
import { Chats } from "./store/chats.js";
import { Config } from "./store/config.js";
import { JsonFiles } from "./store/json-files.js";
import { Library } from "./store/library.js";
import { ReadCache } from "./store/read-cache.js";
import { RunIndex, type RunQuery } from "./store/run-index.js";
import type { WorkspaceFile } from "./workspaces.js";
import type { Agent, ChatRecord, EngineRow, LayoutNode, Routine, RunMeta, Settings, Skill, Task, UnreadableFile, UnreadableItem } from "./types.js";

export { defaultSettings } from "./store/config.js";
export { agentTier, MEMORY_STARTER, oneLine, parseSkill, skillDocument, UnreadableError } from "./store/library.js";
export { matchExpression, type RunQuery } from "./store/run-index.js";

/**
 * Everything VibeForge keeps on disk, behind one API: the run index, the config folder's JSON
 * files, the hand-edited library and the chats. Each lives in `./store/`; this class opens them
 * and passes each call on.
 */
export class Store {
  readonly configRoot: string;
  readonly dataRoot: string;
  private readonly runs: RunIndex;
  private readonly config: Config;
  private readonly library: Library;
  private readonly chats: Chats;
  private readonly cache: ReadCache;
  private readonly files = new JsonFiles();

  constructor(configRoot: string, dataRoot: string) {
    this.configRoot = configRoot;
    this.dataRoot = dataRoot;
    ensureLayout(configRoot, dataRoot);
    this.runs = new RunIndex(dataRoot);
    const cache = new ReadCache();
    this.cache = cache;
    this.config = new Config(configRoot, cache, this.files);
    this.library = new Library(configRoot, cache, dataRoot, this.files);
    this.chats = new Chats(dataRoot, cache, this.files);
  }

  close(): void {
    this.runs.close();
  }

  // ---------------------------------------------------------------- files that can't be read (store/json-files.ts)

  /** settings.json, engines.json, workspaces.json or chats.json, there but not readable right now. */
  unreadableFiles(): UnreadableFile[] {
    return this.files.list();
  }

  /** Hears when that list changes. */
  onUnreadableChange(listener: () => void): () => void {
    return this.files.onChange(listener);
  }

  /**
   * The person chose to put back the copy from the last read that worked: the unreadable file is
   * moved to `<name>.broken` first. False when it reads correctly by now (nothing was moved).
   */
  restoreSavedCopy(file: string): boolean {
    const done = this.files.restoreSaved(file);
    this.cache.forget(file);
    return done;
  }

  // ---------------------------------------------------------------- runs (store/run-index.ts)

  reindex(): number {
    return this.runs.reindex();
  }

  saveRun(meta: RunMeta): RunMeta {
    return this.runs.saveRun(meta);
  }

  getRun(id: string): RunMeta | null {
    return this.runs.getRun(id);
  }

  getRunsByIds(ids: readonly string[]): Map<string, RunMeta> {
    return this.runs.getRunsByIds(ids);
  }

  recentRunsForRoutines(routineIds: readonly string[], limitPerRoutine = 20): Map<string, RunMeta[]> {
    return this.runs.recentRunsForRoutines(routineIds, limitPerRoutine);
  }

  withRunTransaction<T>(fn: () => T): T {
    return this.runs.withTransaction(fn);
  }

  countRuns(): number {
    return this.runs.countRuns();
  }

  cutOffRuns(): RunMeta[] {
    return this.runs.cutOffRuns();
  }

  overlappingRuns(fromIso: string, toIso: string): RunMeta[] {
    return this.runs.overlappingRuns(fromIso, toIso);
  }

  queryRuns(query: RunQuery = {}): RunMeta[] {
    return this.runs.queryRuns(query);
  }

  indexRunText(meta: RunMeta, transcript: string): void {
    this.runs.indexRunText(meta, transcript);
  }

  runsMissingText(limit: number): RunMeta[] {
    return this.runs.runsMissingText(limit);
  }

  searchRuns(text: string, limit = 50): Array<{ run: RunMeta; snippet: string }> {
    return this.runs.searchRuns(text, limit);
  }

  allRuns(): RunMeta[] {
    return this.runs.allRuns();
  }

  latestWorkspaceRuns(): Record<string, string> {
    return this.runs.latestWorkspaceRuns();
  }

  deleteRun(run: RunMeta): void {
    this.runs.deleteRun(run);
  }

  deleteRunFile(run: RunMeta, file: keyof typeof RUN_FILES): void {
    this.runs.deleteRunFile(run, file);
  }

  // ---------------------------------------------------------------- settings, engines & layouts (store/config.ts)

  readSettings(): Settings {
    return this.config.readSettings();
  }

  writeSettings(settings: Settings): void {
    this.config.writeSettings(settings);
  }

  readEngineRows(): EngineRow[] {
    return this.config.readEngineRows();
  }

  writeEngineRows(rows: EngineRow[]): void {
    this.config.writeEngineRows(rows);
  }

  readWorkspaces(): WorkspaceFile {
    return this.config.readWorkspaces();
  }

  writeWorkspaces(file: WorkspaceFile): void {
    this.config.writeWorkspaces(file);
  }

  readLayout(workspaceId: string): LayoutNode | null {
    return this.config.readLayout(workspaceId);
  }

  writeLayout(workspaceId: string, layout: LayoutNode | null): void {
    this.config.writeLayout(workspaceId, layout);
  }

  readAccounts(): AccountsFile {
    return this.config.readAccounts();
  }

  writeAccounts(file: AccountsFile): void {
    this.config.writeAccounts(file);
  }

  // ---------------------------------------------------------------- agents, skills, routines & tasks (store/library.ts)

  uniqueId(dir: string, base: string, extension: string, inUse?: (id: string) => boolean): string {
    return this.library.uniqueId(dir, base, extension, inUse);
  }

  listAgents(): Agent[] {
    return this.library.listAgents();
  }

  getAgent(id: string): Agent | null {
    return this.library.getAgent(id);
  }

  readAgent(id: string): Agent | null {
    return this.library.readAgent(id);
  }

  writeAgent(agent: Agent): void {
    this.library.writeAgent(agent);
  }

  readMemory(agentId: string): string {
    return this.library.readMemory(agentId);
  }

  writeMemory(agentId: string, text: string): void {
    this.library.writeMemory(agentId, text);
  }

  readProposals(agentId: string): MemoryProposal[] {
    return this.library.readProposals(agentId);
  }

  writeProposals(agentId: string, proposals: readonly MemoryProposal[]): void {
    this.library.writeProposals(agentId, proposals);
  }

  listSkills(): Skill[] {
    return this.library.listSkills();
  }

  getSkill(id: string): Skill | null {
    return this.library.getSkill(id);
  }

  readSkill(id: string): Skill | null {
    return this.library.readSkill(id);
  }

  readSkillRaw(id: string): string | null {
    return this.library.readSkillRaw(id);
  }

  writeSkill(skill: Skill): void {
    this.library.writeSkill(skill);
  }

  pathOf(kind: "skill" | "routine" | "task", id: string): string | null {
    return this.library.pathOf(kind, id);
  }

  deleteSkill(id: string): void {
    this.library.deleteSkill(id);
  }

  listRoutines(): Routine[] {
    return this.library.listRoutines();
  }

  getRoutine(id: string): Routine | null {
    return this.library.getRoutine(id);
  }

  writeRoutine(routine: Routine): void {
    this.library.writeRoutine(routine);
  }

  /** Only the scheduler's record of a routine (when it fired, missed, skipped, its copy); null when the routine is gone. */
  writeRoutineState(id: string, patch: Partial<Pick<Routine, "lastFiredAt" | "lastMissedAt" | "skippedSlots" | "copy">>): Routine | null {
    return this.library.writeRoutineState(id, patch);
  }

  deleteRoutine(id: string): void {
    this.library.deleteRoutine(id);
  }

  listTasks(): Task[] {
    return this.library.listTasks();
  }

  unreadableItems(): UnreadableItem[] {
    return this.library.unreadableItems();
  }

  getTask(id: string): Task | null {
    return this.library.getTask(id);
  }

  writeTask(task: Task): void {
    this.library.writeTask(task);
  }

  deleteTask(id: string): void {
    this.library.deleteTask(id);
  }

  // ---------------------------------------------------------------- chats (store/chats.ts)

  listChats(): ChatRecord[] {
    return this.chats.listChats();
  }

  getChat(id: string): ChatRecord | null {
    return this.chats.getChat(id);
  }

  writeChat(chat: ChatRecord): void {
    this.chats.writeChat(chat);
  }

  deleteChat(id: string): void {
    this.chats.deleteChat(id);
  }
}
