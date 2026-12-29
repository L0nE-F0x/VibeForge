import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { appendMemoryBullets, type MemoryProposal, memoryBullet, prepareMemoryLine, PROPOSALS_PER_RUN, PROPOSALS_WAITING_MAX } from "../../shared/memory.js";
import { canonicalizeModelName, launchKind, normalizeAgyOrchestrator, normalizeEffort, validateLaunchConfig } from "../../shared/launch-options.js";
import { dayKey } from "../../shared/text.js";
import { isDirectory } from "../fsx.js";
import { describeError } from "../log.js";
import { discoverExternalSkills, exportSkillToFolder, readExternalSkillFile, type ExternalSkillCandidate } from "../skill-bridge.js";
import { agentTier, MEMORY_STARTER, oneLine } from "../store.js";
import type { Agent, Skill } from "../types.js";
import { type AgentInput, type Deleted, normalizePlaces, type RememberResult, type SkillInput } from "./types.js";
import type { ServiceCore } from "./core.js";

/** Agents and skills: the people and the know-how runs are started with. */
export class LibraryDesk {
  /** How many lines each run (or terminal) proposed for memory with `vibeforge remember`. */
  private readonly proposedByRun = new Map<string, number>();

  constructor(private readonly core: ServiceCore) {}

  listAgents(): Agent[] {
    return this.core.store.listAgents();
  }

  getAgent(id: string): Agent | null {
    return this.core.store.getAgent(id);
  }

  saveAgent(input: AgentInput): Agent {
    const name = input.name?.trim() ?? "";
    if (!name) throw new Error("Give the agent a name.");
    if (!input.brief?.trim()) throw new Error("Write a brief for the agent.");
    const engineId = input.engine?.trim() ?? "";
    if (!engineId) throw new Error("Pick a CLI.");
    // One that is there but can't be read says so, rather than "no longer exists".
    const existing = input.id ? this.core.store.readAgent(input.id) : null;
    if (input.id && !existing) throw new Error("That agent no longer exists.");
    if (!existing || existing.engine !== engineId) this.core.requireEngine(engineId);
    const places = normalizePlaces(input.places ?? []);
    // A synced agent can arrive with none of its folders on this machine; it may be saved like that until one is.
    if (places.length === 0 && !(existing && existing.places.length === 0)) throw new Error("Add at least one allowed folder.");
    for (const place of places) {
      if (existing?.places.includes(place)) continue;
      if (!isDirectory(place)) throw new Error(`This folder does not exist: ${place}`);
    }
    const engineRow = this.core.store.readEngineRows().find((row) => row.id === engineId);
    const sameEngine = existing?.engine === engineId;
    const model = input.model === undefined ? (sameEngine ? existing?.model : undefined) : (canonicalizeModelName(input.model) ?? undefined);
    const effort = input.effort === undefined ? (sameEngine ? existing?.effort : undefined) : (normalizeEffort(input.effort) || undefined);
    const cliMode = input.cliMode === undefined ? (sameEngine ? existing?.cliMode : undefined) : (input.cliMode.trim() || undefined);
    const isAgy = Boolean(engineRow && launchKind(engineRow) === "agy");
    const agyOrchestrator = isAgy
      ? input.agyOrchestrator === undefined
        ? sameEngine
          ? normalizeAgyOrchestrator(existing.agyOrchestrator)
          : undefined
        : normalizeAgyOrchestrator(input.agyOrchestrator)
      : undefined;
    if (engineRow && (model || effort || cliMode || agyOrchestrator?.enabled)) {
      const check = validateLaunchConfig(engineRow, { model, effort, cliMode, agyOrchestrator });
      if (!check.ok) throw new Error(check.reason);
    }
    const now = this.core.now().toISOString();
    const agent: Agent = {
      id: existing?.id ?? this.core.freeId("agents", name, "", (id) => this.core.store.queryRuns({ agentId: id, limit: 1 }).length > 0),
      name,
      engine: engineId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(cliMode ? { cliMode } : {}),
      ...(agyOrchestrator ? { agyOrchestrator } : {}),
      brief: input.brief.trimEnd(),
      memoryFile: "memory.md",
      places,
      skills: input.skills ? input.skills.filter((id) => this.skillKept(id)) : (existing?.skills ?? []),
      allowRoutines: typeof input.allowRoutines === "boolean" ? input.allowRoutines : (existing?.allowRoutines ?? true),
      goodAt: typeof input.goodAt === "string" ? oneLine(input.goodAt) : (existing?.goodAt ?? ""),
      tier: input.tier === undefined ? (existing?.tier ?? "") : agentTier(input.tier),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.core.store.writeAgent(agent);
    this.core.emit("agents", "routines", "tasks");
    return agent;
  }

  /** Whether an agent keeps a skill it is saved with: unless it is gone. One that can't be read is still there. */
  private skillKept(id: string): boolean {
    try {
      return this.core.store.readSkill(id) !== null;
    } catch {
      return true;
    }
  }

  /**
   * Delete an agent, Undo-able: its folder (brief, memory) and its routines go to the trash
   * together, so Undo brings them all back and a new agent given the same name starts without them.
   * Anything running as it is stopped first; that part can't be undone.
   */
  async deleteAgent(id: string): Promise<Deleted> {
    const agent = this.core.store.getAgent(id);
    if (!agent) throw new Error("That agent no longer exists.");
    for (const session of this.core.listLive()) {
      if (session.agentId !== id || !session.runId) continue;
      const exited = this.core.waitForExit(session.ptyId, 6000);
      await this.core.stopRun(session.runId);
      await exited;
    }
    const folder = path.join(this.core.options.configRoot, "agents", agent.id);
    const routines = this.core.store.listRoutines().flatMap((routine) => (routine.agentId === id ? (this.core.store.pathOf("routine", routine.id) ?? []) : []));
    const bin = this.core.trash.stash([folder, ...routines]);
    this.core.emit("agents", "routines", "tasks", "chats");
    return this.core.keepForUndo(bin, (restored) => {
      // A new agent took the name meanwhile, so this one can't come back; nor do its routines, to join that one.
      if (!restored.includes(folder)) for (const file of routines) if (restored.includes(file)) fs.rmSync(file, { force: true });
      this.core.emit("agents", "routines", "tasks", "chats");
    });
  }

  readMemory(agentId: string): string {
    if (!this.core.store.getAgent(agentId)) throw new Error("That agent no longer exists.");
    return this.core.store.readMemory(agentId);
  }

  writeMemory(agentId: string, text: string): void {
    if (!this.core.store.getAgent(agentId)) throw new Error("That agent no longer exists.");
    this.core.store.writeMemory(agentId, text);
    this.core.emit("agents");
  }

  /**
   * `vibeforge remember "<line>"` from an agent's terminal: the line waits, proposed, beside the
   * agent's memory until the person keeps or drops it. Nothing proposed reaches a prompt.
   */
  rememberFromPty(input: { fromPty: string | null; text: string }): RememberResult {
    const session = input.fromPty ? this.core.live.get(input.fromPty) : undefined;
    if (!session) return { ok: false, error: "Run this from an agent's terminal in VibeForge; a plain terminal has no agent memory." };
    const run = session.runId ? this.core.store.getRun(session.runId) : null;
    const agentId = run?.agentId ?? session.agentId ?? null;
    if (!agentId) return { ok: false, error: "This terminal isn't running an agent; a plain CLI has no agent memory." };
    const agent = this.core.store.getAgent(agentId);
    if (!agent) return { ok: false, error: "That agent no longer exists." };
    const prepared = prepareMemoryLine(input.text);
    if (!prepared.ok) return prepared;
    let waiting: MemoryProposal[];
    let memory: string;
    try {
      waiting = this.core.store.readProposals(agent.id);
      memory = this.core.store.readMemory(agent.id);
    } catch (error) {
      return { ok: false, error: describeError(error) };
    }
    const same = (note: string) => note.toLowerCase() === prepared.note.toLowerCase();
    const known = memory.replace(/\r\n?/g, "\n").split("\n").some((line) => same(line.replace(/^\s*[-*]\s+(?:\d{4}-\d{2}-\d{2}:\s*)?/, "").trim()));
    if (known) return { ok: true, agent: agent.name, note: prepared.note, flagged: false, waiting: waiting.length, already: "memory" };
    if (waiting.some((item) => same(item.note))) return { ok: true, agent: agent.name, note: prepared.note, flagged: prepared.flags.length > 0, waiting: waiting.length, already: "waiting" };
    const runKey = session.runId ?? session.ptyId;
    const proposedHere = this.proposedByRun.get(runKey) ?? 0;
    if (proposedHere >= PROPOSALS_PER_RUN) {
      return { ok: false, error: `This run already proposed ${PROPOSALS_PER_RUN} lines for memory, the most one run may. Save the most useful lessons only.` };
    }
    if (waiting.length >= PROPOSALS_WAITING_MAX) {
      return { ok: false, error: `${PROPOSALS_WAITING_MAX} proposed lines are already waiting for the person to review in ${agent.name}'s Memory. Nothing more can be proposed until they keep or drop some.` };
    }
    const proposal: MemoryProposal = { id: randomUUID(), note: prepared.note, flags: prepared.flags, at: this.core.now().toISOString(), runId: session.runId };
    this.core.store.writeProposals(agent.id, [...waiting, proposal]);
    this.proposedByRun.delete(runKey);
    this.proposedByRun.set(runKey, proposedHere + 1);
    for (const key of this.proposedByRun.keys()) {
      if (this.proposedByRun.size <= 200) break;
      this.proposedByRun.delete(key);
    }
    this.core.emit("agents");
    const flagged = prepared.flags.length > 0;
    if (!this.core.workspaceById(session.workspaceId)?.muted) {
      this.core.options.host.memoryProposed?.({ agentId: agent.id, agentName: agent.name, note: prepared.note, flagged, waiting: waiting.length + 1 });
    }
    return { ok: true, agent: agent.name, note: prepared.note, flagged, waiting: waiting.length + 1 };
  }

  /** Lines the agent proposed for its memory, oldest first, waiting for the person. */
  listProposals(agentId: string): MemoryProposal[] {
    if (!this.core.store.getAgent(agentId)) throw new Error("That agent no longer exists.");
    return this.core.store.readProposals(agentId);
  }

  /** How many proposed lines wait, per agent; agents with none are left out. */
  proposalCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const agent of this.core.store.listAgents()) {
      try {
        const count = this.core.store.readProposals(agent.id).length;
        if (count) out[agent.id] = count;
      } catch {
        /* an unreadable proposed.json shows up when its Memory tab is opened */
      }
    }
    return out;
  }

  /** The person keeps these proposals: each goes into memory.md as `- YYYY-MM-DD: …`. Gives the lines added. */
  keepProposals(agentId: string, ids: readonly string[]): { lines: string[] } {
    if (!this.core.store.getAgent(agentId)) throw new Error("That agent no longer exists.");
    const waiting = this.core.store.readProposals(agentId);
    const picked = waiting.filter((item) => ids.includes(item.id));
    if (!picked.length) return { lines: [] };
    const lines = picked.map((item) => memoryBullet(dayKey(item.at), item.note));
    const memory = this.core.store.readMemory(agentId);
    this.core.store.writeMemory(agentId, appendMemoryBullets(memory, lines, MEMORY_STARTER));
    this.core.store.writeProposals(agentId, waiting.filter((item) => !ids.includes(item.id)));
    this.core.emit("agents");
    return { lines };
  }

  /** The person drops these proposals; Undo puts them back in the list. */
  dropProposals(agentId: string, ids: readonly string[]): Deleted {
    if (!this.core.store.getAgent(agentId)) throw new Error("That agent no longer exists.");
    const waiting = this.core.store.readProposals(agentId);
    const dropped = waiting.filter((item) => ids.includes(item.id));
    this.core.store.writeProposals(agentId, waiting.filter((item) => !ids.includes(item.id)));
    this.core.emit("agents");
    return this.core.keepForUndo(this.core.trash.stash([]), () => {
      if (!this.core.store.getAgent(agentId)) return;
      const now = this.core.store.readProposals(agentId);
      const back = dropped.filter((item) => !now.some((held) => held.id === item.id));
      this.core.store.writeProposals(agentId, [...now, ...back].sort((a, b) => a.at.localeCompare(b.at)));
      this.core.emit("agents");
    });
  }

  // ---------------------------------------------------------------- skills

  listSkills(): Skill[] {
    return this.core.store.listSkills();
  }

  saveSkill(input: SkillInput): Skill {
    const name = input.name?.trim() ?? "";
    if (!name) throw new Error("Give the skill a name.");
    // One deleted meanwhile (from the list, by Viby) isn't written again as a new skill by its editor's
    // next save; one that is there but can't be read says so, as agents and tasks do.
    const existing = input.id ? this.core.store.readSkill(input.id) : null;
    if (input.id && !existing) throw new Error("That skill no longer exists.");
    const skill: Skill = {
      id: existing?.id ?? this.core.freeId("skills", name, ""),
      name,
      description: (input.description ?? existing?.description ?? "").trim(),
      body: input.body ?? existing?.body ?? "",
    };
    this.core.store.writeSkill(skill);
    this.core.emit("skills");
    return skill;
  }

  deleteSkill(id: string): Deleted {
    const dir = this.core.store.pathOf("skill", id);
    if (!dir) throw new Error("That skill no longer exists.");
    const agents = this.core.store.listAgents().filter((agent) => agent.skills.includes(id)).map((agent) => agent.id);
    const bin = this.core.trash.stash([dir]);
    this.setSkillAgents(id, []);
    this.core.emit("skills", "agents");
    return this.core.keepForUndo(bin, (restored) => {
      if (!restored.includes(dir)) return;
      this.setSkillAgents(id, agents);
      this.core.emit("skills", "agents");
    });
  }

  setSkillAgents(skillId: string, agentIds: string[]): void {
    const now = this.core.now().toISOString();
    for (const agent of this.core.store.listAgents()) {
      const has = agent.skills.includes(skillId);
      const want = agentIds.includes(agent.id);
      if (has === want) continue;
      const skills = want ? [...agent.skills, skillId] : agent.skills.filter((id) => id !== skillId);
      this.core.store.writeAgent({ ...agent, skills, updatedAt: now });
    }
    this.core.emit("agents", "skills");
  }

  /** Scan external CLI skill folders (~/.claude, ~/.gemini, ~/.codex, ~/.agents and workspaces). */
  discoverExternalSkills(): ExternalSkillCandidate[] {
    const protectedPaths = this.core.store.readSettings().security.protectedPaths;
    const workspaces = this.core.store.readWorkspaces().workspaces;
    return discoverExternalSkills({ homeDir: this.core.home, workspaces, protectedPaths });
  }

  /** Import an external `SKILL.md` into VibeForge's skill library, enforcing Protected Paths. */
  importExternalSkill(filePath: string): Skill {
    const protectedPaths = this.core.store.readSettings().security.protectedPaths;
    const parsed = readExternalSkillFile(filePath, protectedPaths, this.core.home);
    return this.saveSkill({
      name: parsed.name,
      description: parsed.description,
      body: parsed.body,
    });
  }

  /** Export a saved VibeForge skill to `<targetRootDir>/<skill.id>/SKILL.md`, enforcing Protected Paths. */
  exportSkillToFolder(skillId: string, targetRootDir: string): { path: string } {
    const skill = this.core.store.readSkill(skillId);
    if (!skill) throw new Error("That skill no longer exists.");
    const raw = this.core.store.readSkillRaw(skillId);
    const protectedPaths = this.core.store.readSettings().security.protectedPaths;
    return exportSkillToFolder(skill, targetRootDir, protectedPaths, this.core.home, raw);
  }
}
