import { isAntigravity } from "../../shared/antigravity.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseAgyOrchestratorFromOptions } from "../orchestrator.js";
import { effortForModel } from "../../shared/launch-options.js";
import { copySetupChange, copySetupNeedsGo } from "../../shared/copy-setup.js";
import { isDirectory } from "../fsx.js";
import { commandTouchesProtectedPath, copyPatternTouchesProtected, matchProtectedPath } from "../protected-paths.js";
import { LOCAL_ENGINE_ID, isLoopbackLocalUrl, localModeRoutesViby } from "../../shared/local.js";
import { freshDefaultProactiveVoice, normalizeProactiveVoiceSettings } from "../../shared/proactive-voice.js";
import { DEFAULT_PROTECTED_PATHS, normalizeProtectedPathList } from "../../shared/security.js";
import { readSecurityAuth } from "../security.js";
import { loosensSecurity, stepUpActionsForPatch } from "../../shared/step-up.js";
import { vibyWeb } from "../../shared/web.js";
import {
  branchFromPrompt,
  folderNameOk,
  formatScheduleBrief,
  isClearWord,
  mergedEngineRow,
  normalizeAgentAction,
  normalizeChatAction,
  normalizeRoutineStepAction,
  normalizeRunAction,
  normalizeSkillAction,
  normalizeTalkAction,
  normalizeTaskStepAction,
  normalizeWorkspaceAction,
  parseAgentTier,
  parseOptions,
  parseRoutineSchedule,
  parseTaskStatus,
  parseWorkbenchAction,
  PLANNED_PREFIX,
  plannedId,
  resolveSettingsStep,
  type OrchestratorStep,
  type OrchestratorTurn,
  type PlanContext,
} from "../orchestrator.js";
import { taskPrompt } from "../preamble.js";
import { MEMORY_STARTER } from "../store/library.js";
import type { OrchestratorSettings, Settings, VibyWebSearch, VibyWebSettings } from "../types.js";
import { isGitRepo } from "../vcs.js";
import type { ChatDesk } from "./chats.js";
import type { ServiceCore } from "./core.js";
import type { LibraryDesk } from "./library.js";
import type { MessageDesk } from "./messages.js";
import type { MaestroCopies } from "./orchestrator-copies.js";
import { expandHome, gitIn, hasCommit, isInside, START_SIZE, substitutePlannedId, tildify, waitsTurn } from "./orchestrator-utils.js";
import type { RoutineDesk } from "./routines.js";
import type { RunDesk } from "./runs.js";
import type { TaskDesk } from "./tasks.js";
import type { WorkspaceDesk } from "./workspaces.js";

export interface EntityStepDeps {
  core: ServiceCore;
  workspaces: WorkspaceDesk;
  messages: MessageDesk;
  tasks?: TaskDesk;
  routines?: RoutineDesk;
  runs?: RunDesk;
  library?: LibraryDesk;
  chats?: ChatDesk;
  copies: MaestroCopies;
  context: (fresh?: boolean) => Promise<PlanContext>;
  planner: () => string;
  /** Answers an open question. Throws when it isn't open any more, or the answer can't go out. */
  answer: (id: string, text: string) => Promise<void>;
  projectsFolder: () => string;
  updateWorkspacesKey: () => void;
  hasCall: () => boolean;
}

function resolveAgentPlace(deps: EntityStepDeps, entry: string): string {
  const trimmed = entry.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(PLANNED_PREFIX)) throw new Error("That workspace wasn't made.");
  const ws = deps.core.workspaceById(trimmed);
  if (ws) return path.resolve(ws.path);
  return path.resolve(expandHome(trimmed));
}

async function syncOption(deps: EntityStepDeps, kind: "agent" | "skill", id: string, opts: ReturnType<typeof parseOptions>): Promise<string> {
  const on = opts.bool("sync");
  if (on === undefined) return "";
  if (!deps.core.options.host.syncLibrary) throw new Error("Sync is not running. Turn it on in Settings.");
  await deps.core.options.host.syncLibrary(kind, id, on);
  return on ? " It syncs with your other machines now." : " It no longer syncs with your other machines.";
}

async function makeWorkspace(deps: EntityStepDeps, step: OrchestratorStep): Promise<string> {
  const name = (step.name ?? "").trim();
  if (!folderNameOk(name)) throw new Error("A new workspace needs a name that isn't a path.");
  const folder = path.resolve(expandHome((step.folder ?? "").trim()));
  if (!(step.folder ?? "").trim() || folder === path.parse(folder).root || folder === os.homedir()) throw new Error("Choose a folder for the new workspace.");
  if (fs.existsSync(folder) && !isDirectory(folder)) throw new Error(`There's a file at ${tildify(folder)}, not a folder.`);
  const fresh = !fs.existsSync(folder) || fs.readdirSync(folder).length === 0;
  fs.mkdirSync(folder, { recursive: true });
  // Only a folder that is new (or was empty) is made a repository: an existing one stays as it is.
  if (step.git && fresh && !(await isGitRepo(folder).catch(() => false))) {
    const made = await gitIn(["init", "-q"], folder);
    if (made.code !== 0) throw new Error(`Could not make ${tildify(folder)} a git repository: ${made.stderr.trim().split("\n")[0] || "git failed"}`);
  }
  const known = deps.core.store.readWorkspaces().workspaces.find((item) => path.resolve(item.path) === folder);
  if (known) return known.id;
  const id = deps.workspaces.addQuietly(folder, name);
  deps.updateWorkspacesKey();
  return id;
}

export async function carryOutWorkspaceStep(deps: EntityStepDeps, turn: OrchestratorTurn, step: OrchestratorStep, auto = false): Promise<void> {
  const action = normalizeWorkspaceAction(step.action);
  if (!action || action === "create") {
    const workspaceId = await makeWorkspace(deps, step);
    step.openedWorkspaceId = workspaceId;
    const created = deps.core.workspaceById(workspaceId);
    substitutePlannedId(turn.steps, plannedId(step.id), workspaceId, created?.path);
    return;
  }
  const wsId = step.workspaceId || step.target;
  if (!wsId || wsId.startsWith(PLANNED_PREFIX)) throw new Error("That workspace wasn't made.");
  const ws = deps.core.workspaceById(wsId);
  if (!ws) throw new Error("That workspace is gone.");
  if (action === "rename") {
    const nextName = (step.name || step.prompt || "").trim();
    if (!folderNameOk(nextName)) throw new Error("A new workspace needs a name that isn't a path.");
    deps.workspaces.updateWorkspace(ws.id, { name: nextName });
    step.openedWorkspaceId = ws.id;
    step.result = `Renamed to ${nextName}.`;
    return;
  }
  if (action === "remove") {
    const deleted = await deps.workspaces.removeWorkspace(ws.id);
    step.undo = deleted.undo;
    step.result = `Removed workspace ${ws.name}.`;
    return;
  }
  if (action === "move") {
    const list = deps.workspaces.listWorkspaces().workspaces;
    const cur = list.findIndex((item) => item.id === ws.id);
    if (cur < 0) throw new Error("That workspace is gone.");
    const pos = (step.status || step.prompt || parseOptions(step.options).str("index") || "").trim().toLowerCase();
    let toIndex = cur;
    if (pos === "top" || pos === "first") toIndex = 0;
    else if (pos === "bottom" || pos === "last") toIndex = Math.max(0, list.length - 1);
    else if (pos === "up") toIndex = Math.max(0, cur - 1);
    else if (pos === "down") toIndex = Math.min(list.length - 1, cur + 1);
    else if (/^\d+$/.test(pos)) toIndex = Math.max(0, Math.min(list.length - 1, Number(pos) - 1));
    else throw new Error("Say where to move the workspace (top, bottom, up, down, or a position number).");
    deps.workspaces.moveWorkspace(ws.id, toIndex);
    step.openedWorkspaceId = ws.id;
    step.result = `Moved ${ws.name} to position ${toIndex + 1}.`;
    return;
  }
  if (action === "copy-setup") {
    const change = copySetupChange(step) ?? {};
    const protectedPaths = deps.core.store.readSettings().security.protectedPaths;
    if (change.command) {
      const cmdHit = commandTouchesProtectedPath(change.command, protectedPaths, { cwd: ws.path });
      if (cmdHit) {
        deps.core.options.host.audit?.({
          category: "viby",
          action: "copy-setup",
          outcome: "denied",
          summary: `Blocked copy-setup command referencing protected path (${cmdHit}).`,
        });
        throw new Error("Blocked by Protected Paths in Settings → Security.");
      }
    }
    if (change.files && change.files.length > 0) {
      const onlyDefaultEnv = change.files.length === 1 && change.files[0] === ".env*";
      const fileHit = copyPatternTouchesProtected(change.files, protectedPaths, {
        cwd: ws.path,
        allowDefaultEnv: onlyDefaultEnv,
      });
      if (fileHit) {
        deps.core.options.host.audit?.({
          category: "viby",
          action: "copy-setup",
          outcome: "denied",
          summary: `Blocked copy-setup file pattern matching protected path (${fileHit}).`,
        });
        throw new Error("Blocked by Protected Paths in Settings → Security.");
      }
    }
    if (auto && copySetupNeedsGo(change, ws.copySetup ?? null)) {
      throw new Error("Changing what a workspace's copies get waits for Go.");
    }
    const next = { ...(ws.copySetup ?? {}) };
    if (change.files === null) delete next.files;
    else if (change.files) next.files = change.files;
    if (change.folders) {
      if (change.folders.length) next.folders = change.folders;
      else delete next.folders;
    }
    if (change.worktreeInclude === true) delete next.worktreeInclude;
    else if (change.worktreeInclude === false) next.worktreeInclude = false;
    if (change.command !== undefined) {
      if (change.command) next.setupCommand = change.command;
      else delete next.setupCommand;
    }
    deps.workspaces.updateWorkspace(ws.id, { copySetup: next });
    step.openedWorkspaceId = ws.id;
    step.result = `Updated copy setup for ${ws.name}.`;
    return;
  }
  throw new Error("Unsupported action.");
}

export async function carryOutAgentStep(deps: EntityStepDeps, turn: OrchestratorTurn, step: OrchestratorStep): Promise<void> {
  if (!deps.library) throw new Error("That agent no longer exists.");
  const action = normalizeAgentAction(step.action, Boolean(step.target));
  if (!action) throw new Error("Unsupported action.");
  if (action === "create") {
    const places = (step.places ?? []).map((p) => resolveAgentPlace(deps, p)).filter(Boolean);
    const skills = (step.skills ?? []).filter((id) => !id.startsWith(PLANNED_PREFIX));
    const opts = parseOptions(step.options);
    const allowRoutines = opts.bool("allowRoutines") ?? opts.bool("routines") ?? true;
    const goodAt = (step.description?.trim() || opts.str("goodAt") || "").trim();
    const tier = parseAgentTier(opts.str("tier")) ?? "";
    const engineBin = deps.core.store.readEngineRows().find((r) => r.id === step.engineId)?.bin ?? "";
    const agyFromOpts = parseAgyOrchestratorFromOptions(step.options, step.engineId, engineBin);
    const agyOrchestrator = step.agyOrchestrator ?? (agyFromOpts.set ? agyFromOpts.value ?? null : undefined);
    const saved = deps.library.saveAgent({
      name: (step.name ?? "").trim(),
      engine: step.engineId,
      brief: step.prompt.trim(),
      places,
      skills,
      allowRoutines,
      goodAt,
      tier,
      ...(agyOrchestrator !== undefined ? { agyOrchestrator } : {}),
    });
    step.target = saved.id;
    step.result = `Created agent ${saved.name}.${await syncOption(deps, "agent", saved.id, opts)}`;
    substitutePlannedId(turn.steps, plannedId(step.id), saved.id);
    return;
  }
  if (step.target.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
  if (action === "delete") {
    const deleted = await deps.library.deleteAgent(step.target);
    step.undo = deleted.undo;
    step.result = "Deleted agent.";
    return;
  }
  if (action === "memory-clear") {
    deps.library.writeMemory(step.target, MEMORY_STARTER);
    step.result = "Cleared memory.md.";
    return;
  }
  if (action === "memory-set") {
    const text = step.prompt.trim();
    if (!text) throw new Error("Type something to send.");
    deps.library.writeMemory(step.target, `${text}\n`);
    step.result = "Updated memory.md.";
    return;
  }
  if (action === "memory-append") {
    const addition = step.prompt.trim();
    if (!addition) throw new Error("Type something to send.");
    const prev = deps.library.readMemory(step.target);
    const next = prev.trimEnd() ? `${prev.trimEnd()}\n\n${addition}\n` : `${addition}\n`;
    deps.library.writeMemory(step.target, next);
    step.result = "Appended to memory.md.";
    return;
  }
  const existing = deps.library.getAgent(step.target);
  if (!existing) throw new Error("That agent no longer exists.");
  if (action === "add-folder") {
    const added = (step.places ?? []).map((p) => resolveAgentPlace(deps, p)).filter(Boolean);
    const places = [...new Set([...existing.places, ...added])];
    deps.library.saveAgent({ ...existing, places });
    step.result = `Added folder to ${existing.name}.`;
    return;
  }
  if (action === "remove-folder") {
    const drop = new Set((step.places ?? []).map((p) => resolveAgentPlace(deps, p)));
    const places = existing.places.filter((p) => !drop.has(path.resolve(p)));
    if (!places.length) throw new Error("Add at least one allowed folder.");
    deps.library.saveAgent({ ...existing, places });
    step.result = `Removed folder from ${existing.name}.`;
    return;
  }
  if (action === "add-skill") {
    const toAdd = (step.skills ?? []).filter((id) => !id.startsWith(PLANNED_PREFIX));
    const skills = [...new Set([...existing.skills, ...toAdd])];
    deps.library.saveAgent({ ...existing, skills });
    step.result = `Added skill to ${existing.name}.`;
    return;
  }
  if (action === "remove-skill") {
    const drop = new Set(step.skills ?? []);
    const skills = existing.skills.filter((id) => !drop.has(id));
    deps.library.saveAgent({ ...existing, skills });
    step.result = `Removed skill from ${existing.name}.`;
    return;
  }
  const opts = parseOptions(step.options);
  const places = step.places?.length ? step.places.map((p) => resolveAgentPlace(deps, p)).filter(Boolean) : existing.places;
  const skills = step.skills?.length ? step.skills.filter((id) => !id.startsWith(PLANNED_PREFIX)) : isClearWord(opts.str("skills")) ? [] : existing.skills;
  const allowRoutines = opts.bool("allowRoutines") ?? opts.bool("routines") ?? existing.allowRoutines;
  const goodAt =
    step.description !== undefined
      ? isClearWord(step.description)
        ? ""
        : step.description.trim()
      : opts.has("goodAt")
        ? isClearWord(opts.str("goodAt"))
          ? ""
          : opts.str("goodAt")
        : existing.goodAt;
  const tier = opts.has("tier") ? (parseAgentTier(opts.str("tier")) ?? existing.tier) : existing.tier;
  const nextEngine = step.engineId || existing.engine;
  const nextEngineBin = deps.core.store.readEngineRows().find((r) => r.id === nextEngine)?.bin ?? "";
  const agyFromOpts = parseAgyOrchestratorFromOptions(step.options, nextEngine, nextEngineBin);
  const agyOrchestrator = step.agyOrchestrator ?? (agyFromOpts.set ? agyFromOpts.value ?? null : undefined);
  const saved = deps.library.saveAgent({
    id: existing.id,
    name: step.name?.trim() || existing.name,
    engine: nextEngine,
    brief: step.prompt.trim() || existing.brief,
    places,
    skills,
    allowRoutines,
    goodAt,
    tier,
    ...(agyOrchestrator !== undefined ? { agyOrchestrator } : {}),
  });
  step.result = `Updated agent ${saved.name}.${await syncOption(deps, "agent", saved.id, opts)}`;
}

export async function carryOutSkillStep(deps: EntityStepDeps, turn: OrchestratorTurn, step: OrchestratorStep): Promise<void> {
  if (!deps.library) throw new Error("That skill no longer exists.");
  const action = normalizeSkillAction(step.action, Boolean(step.target));
  if (!action) throw new Error("Unsupported action.");
  if (action === "create") {
    const saved = deps.library.saveSkill({
      name: (step.name ?? "").trim(),
      description: step.description ?? "",
      body: step.prompt,
    });
    if (step.agents?.length) {
      deps.library.setSkillAgents(
        saved.id,
        step.agents.filter((id) => !id.startsWith(PLANNED_PREFIX)),
      );
    }
    step.target = saved.id;
    step.result = `Created skill ${saved.name}.${await syncOption(deps, "skill", saved.id, parseOptions(step.options))}`;
    substitutePlannedId(turn.steps, plannedId(step.id), saved.id);
    return;
  }
  if (step.target.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
  if (action === "delete") {
    const deleted = deps.library.deleteSkill(step.target);
    step.undo = deleted.undo;
    step.result = "Deleted skill.";
    return;
  }
  const existing = deps.core.store.getSkill(step.target);
  if (!existing) throw new Error("That skill no longer exists.");
  if (action === "edit") {
    const saved = deps.library.saveSkill({
      id: existing.id,
      name: step.name?.trim() || existing.name,
      description: step.description !== undefined ? step.description : existing.description,
      body: step.prompt.trim() ? step.prompt : existing.body,
    });
    if (step.agents?.length) {
      deps.library.setSkillAgents(
        saved.id,
        step.agents.filter((id) => !id.startsWith(PLANNED_PREFIX)),
      );
    }
    step.result = `Updated skill ${saved.name}.${await syncOption(deps, "skill", saved.id, parseOptions(step.options))}`;
    return;
  }
  if (action === "attach") {
    const current = deps.library.listAgents().filter((a) => a.skills.includes(existing.id)).map((a) => a.id);
    const next = [...new Set([...current, ...(step.agents ?? []).filter((id) => !id.startsWith(PLANNED_PREFIX))])];
    deps.library.setSkillAgents(existing.id, next);
    step.result = `Attached ${existing.name}.`;
    return;
  }
  if (action === "detach") {
    const drop = new Set(step.agents ?? []);
    const next = deps.library.listAgents().filter((a) => a.skills.includes(existing.id) && !drop.has(a.id)).map((a) => a.id);
    deps.library.setSkillAgents(existing.id, next);
    step.result = `Detached ${existing.name}.`;
    return;
  }
  const opts = parseOptions(step.options);
  const next = isClearWord(opts.str("agents")) ? [] : (step.agents ?? []).filter((id) => !id.startsWith(PLANNED_PREFIX));
  deps.library.setSkillAgents(existing.id, next);
  step.result = next.length ? `Updated agents for ${existing.name}.` : `Cleared agents from ${existing.name}.`;
}

export async function carryOutRoutineStep(deps: EntityStepDeps, turn: OrchestratorTurn, step: OrchestratorStep): Promise<void> {
  if (!deps.routines) throw new Error("That routine no longer exists.");
  const hasCreateFields = Boolean(step.schedule?.trim() || step.name?.trim() || step.agentId || step.taskId);
  const action = normalizeRoutineStepAction(step.action, step.prompt, Boolean(step.target), hasCreateFields);
  if (!action) throw new Error("Unsupported action.");

  if (action === "create") {
    if (step.taskId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    const task = step.taskId ? deps.core.store.getTask(step.taskId) : null;
    if (step.taskId && !task) throw new Error("That task no longer exists.");
    const agentId = step.agentId || task?.agentId || "";
    if (!agentId || agentId.startsWith(PLANNED_PREFIX)) throw new Error("Pick an agent for the routine.");
    const schedule = parseRoutineSchedule(step.schedule);
    if (!schedule) throw new Error("The schedule is not valid.");
    const name = (step.name || task?.title || "").trim();
    const extra = step.prompt.trim();
    const prompt = task ? (extra ? `${taskPrompt(task.title, task.body)}\n\n${extra}` : taskPrompt(task.title, task.body)) : extra;
    const opts = parseOptions(step.options);
    const saved = deps.routines.saveRoutine({
      name,
      agentId,
      schedule,
      prompt,
      enabled: opts.bool("enabled") ?? true,
      notify: opts.bool("notify") ?? true,
      shareCheckout: opts.bool("shareCheckout") ?? false,
      ...(step.engineId ? { engine: step.engineId } : {}),
      ...(step.model ? { model: step.model } : {}),
      ...(step.effort ? { effort: step.effort } : {}),
      ...(step.cliMode ? { cliMode: step.cliMode } : {}),
      ...(step.agyOrchestrator ? { agyOrchestrator: step.agyOrchestrator } : {}),
    });
    step.target = saved.id;
    step.result = `Created routine ${saved.name} (${formatScheduleBrief(saved.schedule)}).`;
    substitutePlannedId(turn.steps, plannedId(step.id), saved.id);
    return;
  }

  if (step.target.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
  if (action === "edit") {
    const existing = deps.core.store.getRoutine(step.target);
    if (!existing) throw new Error("That routine no longer exists.");
    if (step.taskId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    const task = step.taskId ? deps.core.store.getTask(step.taskId) : null;
    if (step.taskId && !task) throw new Error("That task no longer exists.");
    if (step.agentId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    const schedule = step.schedule?.trim() ? parseRoutineSchedule(step.schedule) : existing.schedule;
    if (!schedule) throw new Error("The schedule is not valid.");
    const opts = parseOptions(step.options);
    const extra = step.prompt.trim();
    const prompt = task
      ? extra
        ? `${taskPrompt(task.title, task.body)}\n\n${extra}`
        : taskPrompt(task.title, task.body)
      : extra || existing.prompt;
    const saved = deps.routines.saveRoutine({
      id: existing.id,
      name: step.name?.trim() || existing.name,
      agentId: step.agentId || task?.agentId || existing.agentId,
      schedule,
      prompt,
      enabled: opts.bool("enabled") ?? existing.enabled,
      notify: opts.bool("notify") ?? existing.notify,
      shareCheckout: opts.bool("shareCheckout") ?? existing.shareCheckout,
    });
    step.result = `Updated routine ${saved.name}.`;
    return;
  }
  if (action === "delete") {
    const deleted = await deps.routines.deleteRoutine(step.target);
    step.undo = deleted.undo;
    step.result = "Deleted routine.";
    return;
  }
  if (action === "enable" || action === "disable") {
    deps.routines.setRoutineEnabled(step.target, action === "enable");
    step.result = action === "enable" ? "Enabled routine." : "Paused routine.";
    return;
  }
  if (action === "cancel-wait") {
    deps.routines.cancelWait(step.target);
    step.result = "Cancelled routine wait.";
    return;
  }
  const launched = await deps.routines.runRoutineNow(step.target, START_SIZE, action === "run-now");
  if ("ptyId" in launched) {
    step.ptyId = launched.ptyId;
    step.runId = launched.runId;
  } else step.result = waitsTurn(launched.behind);
}

export async function carryOutTaskStep(deps: EntityStepDeps, turn: OrchestratorTurn, step: OrchestratorStep, formatApply: (res: Awaited<ReturnType<TaskDesk["applyCopy"]>>, label: string) => string): Promise<void> {
  if (!deps.tasks) throw new Error("That task no longer exists.");
  const action = normalizeTaskStepAction(step.action, Boolean(step.target), Boolean(step.workspaceId || step.agentId || step.name || step.prompt));
  if (!action) throw new Error("Unsupported action.");

  if (action === "handoff") {
    if (!step.agentId || step.agentId.startsWith(PLANNED_PREFIX)) throw new Error("Assign an agent first.");
    const created = deps.tasks.handOff(step.target, step.agentId);
    step.target = created.id;
    step.result = `Handed off as task "${created.title}".`;
    substitutePlannedId(turn.steps, plannedId(step.id), created.id);
    return;
  }
  if (action === "create" || action === "create-run") {
    if (step.workspaceId.startsWith(PLANNED_PREFIX)) throw new Error("That workspace wasn't made.");
    if (step.agentId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    const workspace = step.workspaceId ? deps.core.workspaceById(step.workspaceId) : null;
    const opts = parseOptions(step.options);
    const explicitIsolated = opts.bool("isolated");
    const isolated =
      explicitIsolated !== undefined
        ? explicitIsolated
        : Boolean(workspace) && (await isGitRepo(workspace?.path ?? "").catch(() => false)) && (await hasCommit(workspace?.path ?? ""));
    const shareCheckout = opts.bool("shareCheckout") ?? false;
    const saved = deps.tasks.saveTask({
      title: step.name?.trim() || branchFromPrompt(step.prompt),
      body: step.prompt,
      agentId: step.agentId || null,
      workspaceId: step.workspaceId || null,
      isolated,
      shareCheckout,
      ...(step.engineId ? { engine: step.engineId } : {}),
      ...(step.model ? { model: step.model } : {}),
      ...(step.effort ? { effort: step.effort } : {}),
      ...(step.cliMode ? { cliMode: step.cliMode } : {}),
      ...(step.agyOrchestrator ? { agyOrchestrator: step.agyOrchestrator } : {}),
    });
    step.target = saved.id;
    substitutePlannedId(turn.steps, plannedId(step.id), saved.id);
    if (action === "create") {
      step.result = `Added task "${saved.title}".`;
      return;
    }
    const launched = await deps.tasks.executeTask(saved.id, START_SIZE);
    if ("ptyId" in launched) {
      step.ptyId = launched.ptyId;
      step.runId = launched.runId;
      deps.messages.adoptStarted(saved.id, launched.ptyId);
    } else step.result = waitsTurn(launched.behind);
    return;
  }

  if (step.target.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
  if (action === "edit") {
    const existing = deps.core.store.getTask(step.target);
    if (!existing) throw new Error("That task no longer exists.");
    if (step.workspaceId.startsWith(PLANNED_PREFIX)) throw new Error("That workspace wasn't made.");
    if (step.agentId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    const opts = parseOptions(step.options);
    const clearAgent = isClearWord(opts.str("agent"));
    const clearWorkspace = isClearWord(opts.str("workspace"));
    const saved = deps.tasks.saveTask({
      id: existing.id,
      title: step.name?.trim() || existing.title,
      body: step.prompt.trim() ? step.prompt : existing.body,
      agentId: clearAgent ? null : step.agentId ? step.agentId : existing.agentId,
      workspaceId: clearWorkspace ? null : step.workspaceId ? step.workspaceId : existing.workspaceId,
      isolated: opts.bool("isolated") ?? existing.isolated,
      shareCheckout: opts.bool("shareCheckout") ?? existing.shareCheckout,
    });
    if (step.status?.trim()) {
      const nextStatus = parseTaskStatus(step.status);
      if (nextStatus && nextStatus !== saved.status) deps.tasks.setTaskStatus(existing.id, nextStatus);
    }
    step.result = `Updated task "${saved.title}".`;
    return;
  }
  if (action === "delete") {
    const deleted = await deps.tasks.deleteTask(step.target);
    step.undo = deleted.undo;
    step.result = "Deleted task.";
    return;
  }
  if (action === "continue") {
    const launched = await deps.tasks.continueTask(step.target, START_SIZE, step.prompt.trim() || null);
    step.ptyId = launched.ptyId;
    step.runId = launched.runId;
    return;
  }
  if (action === "stop") {
    await deps.tasks.stopTask(step.target);
    step.result = "Stopped task.";
    return;
  }
  if (action === "status") {
    const nextStatus = parseTaskStatus(step.status || step.prompt);
    if (!nextStatus) throw new Error("Choose todo, review, or done.");
    deps.tasks.setTaskStatus(step.target, nextStatus);
    step.result = `Moved task to ${nextStatus}.`;
    return;
  }
  if (action === "cancel-wait") {
    deps.tasks.cancelWait(step.target);
    step.result = "Cancelled task wait.";
    return;
  }
  if (action === "apply") {
    const result = await deps.tasks.applyCopy(step.target);
    step.result = formatApply(result, "Applied task changes and marked done.");
    return;
  }
  if (action === "discard") {
    // Undone from the step, as a delete is.
    step.undo = (await deps.tasks.discardCopy(step.target)).undo;
    step.result = "Discarded task copy.";
    return;
  }
  const launched = await deps.tasks.executeTask(step.target, START_SIZE, false, action === "run-now");
  if ("ptyId" in launched) {
    step.ptyId = launched.ptyId;
    step.runId = launched.runId;
    deps.messages.adoptStarted(step.target, launched.ptyId);
  } else step.result = waitsTurn(launched.behind);
}

export async function carryOutChatStep(deps: EntityStepDeps, turn: OrchestratorTurn, step: OrchestratorStep): Promise<void> {
  if (!deps.chats) throw new Error("That chat no longer exists.");
  const action = normalizeChatAction(step.action, Boolean(step.target), Boolean(step.prompt.trim()));
  if (!action) throw new Error("Unsupported action.");

  if (action === "create") {
    if (step.agentId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    const created = deps.chats.createChat({
      ...(step.agentId ? { agentId: step.agentId } : {}),
      ...(step.engineId ? { engine: step.engineId } : {}),
      ...(step.model ? { model: step.model } : {}),
      ...(step.effort ? { effort: step.effort } : {}),
      ...(step.cliMode ? { cliMode: step.cliMode } : {}),
      ...(step.agyOrchestrator ? { agyOrchestrator: step.agyOrchestrator } : {}),
      ...(step.prompt.trim() ? { prompt: step.prompt.trim() } : {}),
    });
    if (step.name?.trim()) deps.chats.renameChat(created.id, step.name.trim());
    step.target = created.id;
    substitutePlannedId(turn.steps, plannedId(step.id), created.id);
    if (step.prompt.trim()) {
      const sent = await deps.chats.sendChat(created.id, step.prompt.trim(), START_SIZE);
      step.ptyId = sent.ptyId;
      step.runId = sent.runId;
    } else {
      step.result = `Created chat "${step.name?.trim() || created.title}".`;
    }
    return;
  }

  if (action === "send") {
    if (step.target.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    if (step.agentId?.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
    let chatId = step.target;
    if (!chatId && step.agentId) {
      const existing = deps.chats.listChats({ agentId: step.agentId })[0];
      chatId = existing ? existing.id : deps.chats.createChat({ agentId: step.agentId }).id;
      step.target = chatId;
    }
    if (!chatId) throw new Error("That chat no longer exists.");
    const sent = await deps.chats.sendChat(chatId, step.prompt.trim(), START_SIZE);
    step.ptyId = sent.ptyId;
    step.runId = sent.runId;
    if (sent.note) step.result = sent.note;
    return;
  }

  if (step.target.startsWith(PLANNED_PREFIX)) throw new Error("That earlier step did not finish creating what this step needs.");
  if (action === "continue") {
    const sent = await deps.chats.continueChat(step.target, START_SIZE);
    step.ptyId = sent.ptyId;
    step.runId = sent.runId;
    return;
  }
  if (action === "stop") {
    await deps.chats.stopChat(step.target);
    step.result = "Stopped chat.";
    return;
  }
  if (action === "rename") {
    const nextTitle = (step.name || step.prompt || "").trim();
    if (!nextTitle) throw new Error("Give the chat a title.");
    deps.chats.renameChat(step.target, nextTitle);
    step.result = `Renamed chat to "${nextTitle}".`;
    return;
  }
  if (action === "set-engine") {
    deps.chats.setChatEngine(step.target, step.engineId);
    step.result = `Switched chat CLI to ${step.engineId}.`;
    return;
  }
  if (action === "delete") {
    const deleted = await deps.chats.deleteChat(step.target);
    step.undo = deleted.undo;
    step.result = "Deleted chat.";
    return;
  }
  throw new Error("Unsupported action.");
}

export async function carryOutRunStep(deps: EntityStepDeps, step: OrchestratorStep): Promise<void> {
  const action = normalizeRunAction(step.action);
  if (!action) throw new Error("Unsupported action.");
  if (action === "mark-all-reviewed") {
    deps.runs?.markAllOpened();
    step.result = "Marked all runs reviewed.";
    return;
  }
  if (action === "tidy") {
    if (!deps.runs) throw new Error("That run no longer exists.");
    const upkeep = await deps.runs.maintainRuns();
    const mb = (upkeep.freed / 1_000_000).toFixed(1);
    step.result = `Compressed ${upkeep.compressed}, removed ${upkeep.removed}, freed ${mb} MB.`;
    return;
  }
  if (action === "continue") {
    if (!deps.runs) throw new Error("That run no longer exists.");
    const launched = await deps.runs.continueRun(step.target, START_SIZE, step.prompt.trim() || null);
    step.ptyId = launched.ptyId;
    step.runId = launched.runId;
    return;
  }
  if (action === "stop") {
    await deps.core.stopRun(step.target);
    step.result = "Stopped run.";
    return;
  }
  if (action === "mark-reviewed" || action === "mark-unreviewed") {
    deps.runs?.markRunOpened(step.target, action === "mark-reviewed");
    step.result = action === "mark-reviewed" ? "Marked run reviewed." : "Marked run unreviewed.";
    return;
  }
  if (action === "handoff") {
    if (!deps.tasks) throw new Error("That task no longer exists.");
    if (!step.agentId || step.agentId.startsWith(PLANNED_PREFIX)) throw new Error("Assign an agent first.");
    const created = deps.tasks.handOff(step.target, step.agentId);
    step.result = `Handed off as task "${created.title}".`;
    return;
  }
  if (action === "copy-markdown") {
    if (!deps.runs) throw new Error("That run no longer exists.");
    const md = await deps.runs.runMarkdown(step.target);
    deps.core.options.host.writeClipboard?.(md);
    step.result = "Copied run as Markdown.";
    return;
  }
}

export async function carryOutTalkStep(deps: EntityStepDeps, step: OrchestratorStep): Promise<void> {
  const action = normalizeTalkAction(step.action);
  if (!action || action === "person") throw new Error("Unsupported action.");
  if (action === "answer") {
    await deps.answer(step.target, step.prompt);
    return;
  }
  if (action === "go-on") return deps.messages.sendNow(step.target, undefined, step.prompt); // As its card had it: its CLI may have changed it since.
  if (action === "withdraw") return deps.messages.withdraw(step.target);
  if (action === "edit") return deps.messages.edit(step.target, step.prompt);
  if (!deps.core.isLive(step.target)) throw new Error("That CLI isn't running any more.");
  if (action === "review") {
    const reviewer = step.agents?.[0];
    if (!reviewer || !deps.core.isLive(reviewer)) throw new Error("That CLI isn't running any more.");
    const res = await deps.messages.startReview(step.target, reviewer);
    step.result = res.changes ? "Started review." : "Review will start once the author makes changes.";
    return;
  }
  if (action === "send-draft") {
    const toPty = step.agents?.[0];
    if (!toPty || !deps.core.isLive(toPty)) throw new Error("That CLI isn't running any more.");
    const what = step.prompt === "changes" ? "changes" : "reply";
    const res = await deps.messages.sendDraft({ fromPty: step.target, toPty, what });
    step.result = res.sent ? `Placed ${what} draft in target terminal.` : `Nothing to send (${what} was empty).`;
    return;
  }
  if (action === "stop") {
    deps.messages.stop(step.target);
    step.result = "Paused agent-to-agent messages for that terminal.";
    return;
  }
  if (action === "start-tasks") {
    const taskIds = step.places?.length ? step.places : null;
    const res = await deps.messages.startHeld(step.target, taskIds);
    const detail = res.failed.join("; ");
    if (res.failed.length && !res.started) throw new Error(detail);
    step.result = res.failed.length ? `Started ${res.started}; ${res.failed.length} failed (${res.failed[0]}).` : `Started ${res.started} held task(s).`;
    return;
  }
}

export async function carryOutWorkbenchStep(deps: EntityStepDeps, step: OrchestratorStep): Promise<void> {
  const action = parseWorkbenchAction(step);
  if (!action) throw new Error("Unsupported workbench action.");
  if (action.op === "mark-reviewed") {
    deps.runs?.markAllOpened();
    step.result = "Marked all runs reviewed.";
    return;
  }
  if (action.op === "undo") {
    const token = action.token || deps.core.latestUndoToken();
    if (!token) throw new Error("Nothing left to undo.");
    deps.core.undoDelete(token);
    step.result = "Restored what was just deleted.";
    return;
  }
  if (action.op === "mkdir") {
    const ws = step.workspaceId ? deps.core.workspaceById(step.workspaceId) : null;
    const raw = expandHome(action.folder);
    const target = path.isAbsolute(raw) ? path.resolve(raw) : ws ? path.resolve(ws.path, raw) : path.resolve(expandHome(deps.projectsFolder()), raw);
    if (target === path.parse(target).root || target === os.homedir()) throw new Error("Refusing to modify root or home directory directly.");
    if (ws && !path.isAbsolute(raw) && !isInside(ws.path, target)) throw new Error("Folder path stays inside its workspace.");
    if (!ws && !path.isAbsolute(raw) && !isInside(path.resolve(expandHome(deps.projectsFolder())), target)) throw new Error("Folder path stays inside the projects folder.");
    const roots = [os.homedir(), path.resolve(expandHome(deps.projectsFolder())), ...deps.core.store.readWorkspaces().workspaces.map((item) => item.path)];
    if (!roots.some((root) => isInside(root, target))) throw new Error("Folder path stays inside your home, projects or workspace folders.");
    const protectedPaths = deps.core.store.readSettings().security.protectedPaths;
    const baseCwd = ws?.path ?? path.resolve(expandHome(deps.projectsFolder()));
    const protectedHit =
      matchProtectedPath(target, protectedPaths, { cwd: baseCwd, resolveSymlinks: true }) ??
      matchProtectedPath(action.folder, protectedPaths, { cwd: baseCwd, resolveSymlinks: false });
    if (protectedHit) {
      deps.core.options.host.audit?.({
        category: "viby",
        action: "workbench.mkdir",
        outcome: "denied",
        summary: `Blocked Viby mkdir touching protected path (${protectedHit}).`,
      });
      throw new Error("Blocked by Protected Paths in Settings → Security.");
    }
    fs.mkdirSync(target, { recursive: true });
    step.result = `Created ${tildify(target)}.`;
    return;
  }
  if (action.op === "branch") {
    const opened = await deps.workspaces.openBranch(step.workspaceId, action.branch);
    step.openedWorkspaceId = opened.lastWorkspaceId ?? step.workspaceId;
    if (step.openedWorkspaceId) deps.core.options.host.show?.({ view: "code", workspaceId: step.openedWorkspaceId }, !deps.hasCall());
    return;
  }
  if (action.op === "browser-open") {
    if (action.target === "dock") {
      deps.workspaces.updateWorkspace(step.workspaceId, { dockUrl: action.url });
      deps.core.options.host.show?.({ view: "code", workspaceId: step.workspaceId }, !deps.hasCall());
      deps.core.options.host.codeWorkbench?.({ kind: "browser-open", workspaceId: step.workspaceId, url: action.url });
      step.result = action.url;
      return;
    }
    if (action.url) {
      deps.core.options.host.browserOpen?.(action.url, action.newTab ? { newTab: true } : undefined);
    }
    deps.core.options.host.show?.({ view: "browser" }, !deps.hasCall());
    step.result = action.url || "Opened Browser.";
    return;
  }
  if (action.op === "browser-cmd") {
    if (action.target === "dock") {
      if (action.command === "back" || action.command === "forward" || action.command === "reload" || action.command === "stop") {
        deps.core.options.host.dockCommand?.(action.command);
      }
    } else if (deps.core.options.host.browserCommand) {
      deps.core.options.host.browserCommand(action.command);
    } else if (action.command === "back" || action.command === "forward" || action.command === "reload" || action.command === "stop") {
      deps.core.options.host.dockCommand?.(action.command);
    }
    step.result = `Browser: ${action.command}.`;
    return;
  }
  if (action.op === "side") {
    if (step.workspaceId) deps.core.options.host.show?.({ view: "code", workspaceId: step.workspaceId }, !deps.hasCall());
    deps.core.options.host.codeWorkbench?.({ kind: "side", ...(step.workspaceId ? { workspaceId: step.workspaceId } : {}), tab: action.tab });
    return;
  }
  if (action.op === "pane") {
    if (step.workspaceId) deps.core.options.host.show?.({ view: "code", workspaceId: step.workspaceId }, !deps.hasCall());
    deps.core.options.host.codeWorkbench?.({ kind: "pane", ...(step.workspaceId ? { workspaceId: step.workspaceId } : {}), action: action.action });
    return;
  }
  if (action.op === "diff") {
    const copy = deps.copies.list().find((item) => item.id === action.target || item.name === action.target || item.branch === action.target);
    if (copy) {
      deps.core.options.host.show?.({ view: "orchestrator", copyId: copy.id }, !deps.hasCall());
      return;
    }
    const run = deps.core.store.getRun(action.target) ?? deps.core.store.queryRuns({ limit: 50 }).find((r) => r.id === action.target || r.title.toLowerCase().includes(action.target.toLowerCase()));
    if (run) {
      deps.core.options.host.show?.({ view: "runs", runId: run.id }, !deps.hasCall());
      return;
    }
    throw new Error(`No copy or run matched "${action.target}".`);
  }
  if (action.op === "open-folder") {
    const ws = step.workspaceId ? deps.core.workspaceById(step.workspaceId) : null;
    if (!ws) throw new Error("That workspace is gone.");
    await deps.core.options.host.openFolder?.(ws.path);
    step.result = `Opened ${tildify(ws.path)}.`;
    return;
  }
  if (action.op === "check-updates") {
    if (deps.core.options.host.isStrictOffline?.() || deps.core.getSettings().security.strictOffline) {
      throw new Error("Blocked while Strict Offline Mode is on.");
    }
    const msg = (await deps.core.options.host.checkUpdates?.()) || "Checked for updates.";
    step.result = msg;
    return;
  }
}

/** Viby's web access after a settings step: on/off and the search service it names, the rest (address, key) as it was. */
function nextWeb(current: OrchestratorSettings, action: { web?: boolean; webSearch?: VibyWebSearch }): VibyWebSettings {
  const web = vibyWeb(current);
  return { ...web, ...(action.web !== undefined ? { on: action.web } : {}), ...(action.webSearch !== undefined ? { search: action.webSearch } : {}) };
}

export async function carryOutSettingsStep(deps: EntityStepDeps, step: OrchestratorStep): Promise<void> {
  const context = await deps.context();
  const resolved = resolveSettingsStep(
    {
      target: step.target,
      prompt: step.prompt,
      engine: step.engineId,
      model: step.model,
      effort: step.effort,
      folder: step.folder,
      branch: step.branch,
      name: step.name,
      options: step.options,
    },
    context,
  );
  const action = resolved.action;
  if (!action) throw new Error("Unsupported settings change.");
  const fullControl = Boolean(deps.core.getSettings().orchestrator.fullControl);
  const stepUpActive = Boolean(
    deps.core.options.host.isStepUpActive?.() ??
      (() => {
        const s = deps.core.getSettings().security;
        return s.lockEnabled && s.stepUpAuth;
      })(),
  );
  const effectiveStepUp = !fullControl && stepUpActive;
  const offline = Boolean(deps.core.options.host.isStrictOffline?.() || deps.core.getSettings().security.strictOffline);

  if (action.op === "computer-use-patch") {
    if (!fullControl) {
      throw new Error("Only you can change Computer use settings unless full Viby self-control is enabled in Settings → Viby.");
    }
    const cu = deps.core.getSettings().computerUse;
    const next = {
      ...cu,
      ...(action.patch.on !== undefined ? { on: action.patch.on } : {}),
      ...(action.patch.app ? { app: { ...cu.app, ...action.patch.app } } : {}),
      ...(action.patch.browser ? { browser: { ...cu.browser, ...action.patch.browser } } : {}),
      ...(action.patch.desktop ? { desktop: { ...cu.desktop, ...action.patch.desktop } } : {}),
      ...(action.patch.pace !== undefined ? { pace: action.patch.pace } : {}),
      ...(action.patch.pauseOnMouseMove !== undefined ? { pauseOnMouseMove: action.patch.pauseOnMouseMove } : {}),
      ...(action.patch.highlightActions !== undefined ? { highlightActions: action.patch.highlightActions } : {}),
    };
    deps.core.saveSettings({ computerUse: next });
    deps.core.options.host.audit?.({
      category: "computer-use",
      action: "viby.computer-use-settings",
      outcome: "ok",
      summary: `Viby updated ${action.summary}.`,
    });
    step.result = `Updated ${action.summary}.`;
    return;
  }

  if (action.op === "viby") {
    if (action.fullControl === true) {
      throw new Error("Only you can enable full Viby self-control in Settings → Viby.");
    }
    if (action.proactiveVoice && "autoListen" in (action.proactiveVoice as Record<string, unknown>)) {
      throw new Error("Only you can enable automatic listening in Settings → Viby.");
    }
    const all = deps.core.getSettings();
    const current = all.orchestrator;
    const prevProactive = current.proactiveVoice ?? freshDefaultProactiveVoice();
    const nextProactive = action.proactiveVoice
      ? normalizeProactiveVoiceSettings({
          ...prevProactive,
          ...action.proactiveVoice,
          ...(action.proactiveVoice.quietHours
            ? { quietHours: { ...prevProactive.quietHours, ...action.proactiveVoice.quietHours } }
            : {}),
          // Viby can never toggle automatic microphone listening.
          autoListen: prevProactive.autoListen,
        })
      : prevProactive;
    if (effectiveStepUp && action.mode === "never" && current.mode !== "never") {
      deps.core.options.host.audit?.({
        category: "viby",
        action: "settings.viby-never-ask",
        outcome: "denied",
        summary: "Blocked Viby from setting approval mode to never while Step-Up Auth is active.",
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    const local = all.local;
    const localMode = local.enabled && local.active;
    // Local mode sending Viby to Local is not a planner picked in the Viby settings: never pin it there.
    const routedLocal = localModeRoutesViby(local) && deps.planner() === LOCAL_ENGINE_ID;
    const activePlanner = routedLocal ? "" : deps.planner();
    // While Local mode is on, Local only moves Viby (local.viby): the planner, model and effort saved for Cloud stay.
    if (localMode && action.engine === LOCAL_ENGINE_ID) {
      const nextMode = action.mode ?? current.mode;
      const nextProjectsFolder = action.projectsFolder !== undefined ? action.projectsFolder : current.projectsFolder;
      const nextTerse = action.terse ?? (current.terse ?? true);
      const nextCommands = action.commands ?? (current.commands !== false);
      const nextFullControl = action.fullControl === false ? false : Boolean(current.fullControl);
      deps.core.saveSettings({
        orchestrator: { ...current, mode: nextMode, fullControl: nextFullControl, projectsFolder: nextProjectsFolder, terse: nextTerse, commands: nextCommands, web: nextWeb(current, action), proactiveVoice: nextProactive },
        local: { viby: "local", ...(action.model !== undefined ? { vibyModel: action.model } : {}) },
      });
      step.result = `Updated ${action.summary}.`;
      return;
    }
    const nextEngine = action.engine !== undefined ? action.engine : (current.engine || activePlanner);
    const changedEngine = action.engine !== undefined && action.engine !== (current.engine || activePlanner);
    // Antigravity as planner stays a person's own pick in Settings unless full Viby self-control is on (src/shared/antigravity.ts).
    if (changedEngine && !fullControl && isAntigravity(context.engines.find((e) => e.id === nextEngine))) {
      throw new Error(
        "Only you can pick Antigravity as my planner, in Settings → Viby: Viby's multi-step planning loop is a gray area under Google's Antigravity terms (clause b), though enforcement only affects Antigravity access with an appeal path.",
      );
    }
    const nextModel = action.model !== undefined ? action.model : changedEngine ? "" : current.model;
    const keptEffort = action.effort !== undefined ? action.effort : changedEngine ? "" : (current.effort ?? "");
    // A new model keeps the effort only where it is still valid for it (an Antigravity id names its own).
    const nextRow = action.model !== undefined && action.effort === undefined ? context.engines.find((e) => e.id === nextEngine) : undefined;
    const nextEffort = nextRow?.bin !== undefined ? effortForModel({ id: nextRow.id, bin: nextRow.bin }, nextModel, keptEffort, nextRow.models) : keptEffort;
    const nextMode = action.mode ?? current.mode;
    const nextProjectsFolder = action.projectsFolder !== undefined ? action.projectsFolder : current.projectsFolder;
    const nextTerse = action.terse ?? (current.terse ?? true);
    const nextCommands = action.commands ?? (current.commands !== false);
    // A model named for Viby on Local is a local model id, kept apart from the cloud planner's.
    const onLocal = nextEngine === LOCAL_ENGINE_ID || (action.engine === undefined && routedLocal);
    const localModel = onLocal && action.model !== undefined ? action.model : undefined;
    const savedModel = localModel !== undefined ? current.model : nextModel;
    const savedEffort = localModel !== undefined ? (current.effort ?? "") : nextEffort;
    // Picking a cloud planner while Local mode is on brings Viby back to Cloud.
    const backToCloud = localMode && action.engine !== undefined && action.engine !== LOCAL_ENGINE_ID && local.viby !== "cloud";
    const localPatch = {
      ...(localModel !== undefined ? { vibyModel: localModel } : {}),
      ...(backToCloud ? { viby: "cloud" as const } : {}),
    };
    deps.core.saveSettings({
      orchestrator: {
        engine: nextEngine,
        mode: nextMode,
        fullControl: action.fullControl === false ? false : Boolean(current.fullControl),
        model: savedModel,
        projectsFolder: nextProjectsFolder,
        terse: nextTerse,
        commands: nextCommands,
        ...(savedEffort ? { effort: savedEffort } : {}),
        web: nextWeb(current, action),
        proactiveVoice: nextProactive,
      },
      ...(Object.keys(localPatch).length ? { local: localPatch } : {}),
    });
    step.result = `Updated ${action.summary}${action.web === true && offline ? " (it stays off while Strict Offline Mode is on)" : ""}.`;
    return;
  }

  if (action.op === "voice-model") {
    if (action.downloadId && offline) throw new Error("Blocked while Strict Offline Mode is on.");
    const currentVoice = deps.core.getSettings().voice;
    const nextModel = action.model
      ? path.isAbsolute(action.model)
        ? action.model
        : path.join(deps.core.options.dataRoot, "models", action.model)
      : "";
    deps.core.saveSettings({ voice: { ...currentVoice, model: nextModel } });
    if (action.downloadId) deps.core.options.host.voiceDownload?.("model", action.downloadId);
    step.result = action.downloadId
      ? `Downloading ${action.downloadId} and selected it for voice.`
      : `Updated ${action.summary}.`;
    return;
  }

  if (action.op === "voice-download") {
    if (offline) throw new Error("Blocked while Strict Offline Mode is on.");
    deps.core.options.host.voiceDownload?.(action.kind, action.id);
    step.result = `Started ${action.summary.toLowerCase()}.`;
    return;
  }

  if (action.op === "voice-stop-download") {
    deps.core.options.host.voiceStopDownload?.();
    step.result = "Stopped voice download.";
    return;
  }

  if (action.op === "voice-speaker") {
    if (action.downloadId && offline) throw new Error("Blocked while Strict Offline Mode is on.");
    const currentVoice = deps.core.getSettings().voice;
    const nextSpeaker = action.speaker
      ? path.isAbsolute(action.speaker)
        ? action.speaker
        : path.join(deps.core.options.dataRoot, "voices", action.speaker)
      : "";
    deps.core.saveSettings({ voice: { ...currentVoice, speaker: nextSpeaker } });
    if (action.downloadId) deps.core.options.host.voiceDownload?.("voice", action.downloadId);
    step.result = action.downloadId
      ? `Downloading ${action.downloadId} and selected it as speaker.`
      : `Updated ${action.summary}.`;
    return;
  }

  if (action.op === "voice-patch") {
    const currentVoice = deps.core.getSettings().voice;
    deps.core.saveSettings({ voice: { ...currentVoice, ...action.patch } });
    step.result = `Updated ${action.summary}.`;
    return;
  }

  if (action.op === "rail") {
    const currentRail = deps.core.getSettings().rail;
    if (action.mode === "position" && action.position) {
      deps.core.saveSettings({ rail: { ...currentRail, position: action.position } });
      step.result = `Updated ${action.summary}.`;
      return;
    }
    let order = [...currentRail.order];
    let hidden = [...currentRail.hidden];
    if (action.mode === "hide") {
      hidden = [...new Set([...hidden, ...action.views.filter((v) => v !== "code")])];
    } else if (action.mode === "show") {
      const showSet = new Set(action.views);
      hidden = hidden.filter((v) => !showSet.has(v));
    } else {
      const mentioned = new Set(action.views);
      order = [...action.views, ...order.filter((v) => !mentioned.has(v))];
    }
    deps.core.saveSettings({ rail: { order, hidden, position: currentRail.position } });
    step.result = `Updated ${action.summary}.`;
    return;
  }

  if (action.op === "engines-recheck") {
    const engines = deps.core.listEngines();
    deps.core.emit("engines", "agents", "routines", "tasks");
    const available = engines.filter((e) => e.available).map((e) => e.label);
    step.result = `Checked coding CLIs: ${available.length} available (${available.join(", ") || "none"}).`;
    return;
  }

  if (action.op === "engine-save") {
    if (effectiveStepUp) {
      deps.core.options.host.audit?.({
        category: "engines",
        action: "viby.engine-save",
        outcome: "denied",
        summary: "Blocked Viby from editing engines while Step-Up Auth is active.",
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    const rows = deps.core.store.readEngineRows();
    const idx = rows.findIndex((r) => r.id === action.row.id);
    // An edit keeps what it doesn't name: how prompts and Continue reach the CLI, say.
    const row = mergedEngineRow(action, idx >= 0 ? rows[idx] : undefined);
    const next = idx >= 0 ? rows.map((r, i) => (i === idx ? row : r)) : [...rows, row];
    deps.core.saveEngines(next);
    step.result = `Saved coding CLI ${row.label} (${row.id}).`;
    return;
  }

  if (action.op === "engine-remove") {
    if (effectiveStepUp) {
      deps.core.options.host.audit?.({
        category: "engines",
        action: "viby.engine-remove",
        outcome: "denied",
        summary: "Blocked Viby from removing an engine while Step-Up Auth is active.",
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    const rows = deps.core.store.readEngineRows();
    const next = rows.filter((r) => r.id !== action.id);
    if (next.length === rows.length) throw new Error(`There is no CLI called "${action.id}".`);
    deps.core.saveEngines(next);
    step.result = `Removed coding CLI ${action.id}.`;
    return;
  }

  if (action.op === "security-patch") {
    const current = deps.core.getSettings().security;
    if (effectiveStepUp && ((action.patch.lockEnabled === false && current.lockEnabled) || (action.patch.stepUpAuth === false && current.stepUpAuth))) {
      deps.core.options.host.audit?.({
        category: "auth",
        action: "viby.disable-lock",
        outcome: "denied",
        summary: "Blocked Viby from disabling App Lock or Step-Up Auth while Step-Up Auth is active.",
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    // Viby holds no passcode: what the window would ask it for, Viby can't do unless fullControl is on.
    if (effectiveStepUp && loosensSecurity(action.patch, current)) {
      deps.core.options.host.audit?.({
        category: "auth",
        action: "viby.loosen-security",
        outcome: "denied",
        summary: `Blocked Viby from loosening Security & privacy (${action.summary}) while Step-Up Auth is active.`,
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    const nextLockEnabled = typeof action.patch.lockEnabled === "boolean" ? action.patch.lockEnabled : current.lockEnabled;
    const nextSystemAuthEnabled =
      typeof action.patch.systemAuthEnabled === "boolean" ? action.patch.systemAuthEnabled : current.systemAuthEnabled;
    if (nextLockEnabled) {
      const canUnlock =
        deps.core.options.host.canUnlock?.({ systemAuthEnabled: nextSystemAuthEnabled }) ??
        readSecurityAuth(deps.core.options.configRoot).passcode !== null;
      if (!canUnlock) {
        throw new Error("Set a passcode before turning on App Lock.");
      }
    }
    deps.core.saveSettings({ security: action.patch });
    deps.core.options.host.audit?.({
      category: "policy",
      action: "viby.security-settings",
      outcome: "ok",
      summary: `Viby updated ${action.summary}.`,
    });
    step.result = `Updated ${action.summary}.`;
    return;
  }

  if (action.op === "protected-paths") {
    const currentPaths = deps.core.getSettings().security.protectedPaths;
    let nextPaths: string[];
    if (action.mode === "reset") {
      nextPaths = [...DEFAULT_PROTECTED_PATHS];
    } else if (action.mode === "set") {
      nextPaths = normalizeProtectedPathList(action.paths, []);
    } else if (action.mode === "add") {
      nextPaths = normalizeProtectedPathList([...currentPaths, ...action.paths], []);
    } else {
      const drop = new Set(action.paths);
      nextPaths = currentPaths.filter((item) => !drop.has(item));
    }
    if (effectiveStepUp && loosensSecurity({ protectedPaths: nextPaths }, deps.core.getSettings().security)) {
      deps.core.options.host.audit?.({
        category: "auth",
        action: "viby.loosen-security",
        outcome: "denied",
        summary: "Blocked Viby from removing a Protected Path while Step-Up Auth is active.",
      });
      throw new Error("Confirm your passcode to make this change.");
    }
    deps.core.saveSettings({ security: { protectedPaths: nextPaths } });
    deps.core.options.host.audit?.({
      category: "policy",
      action: "viby.protected-paths",
      outcome: "ok",
      summary: `Viby updated ${action.summary} (${nextPaths.length} paths).`,
    });
    step.result = `Updated ${action.summary}.`;
    return;
  }

  const current = deps.core.getSettings();
  const rawPatch = action.patch;
  const merged: Parameters<ServiceCore["saveSettings"]>[0] = {};
  for (const [k, v] of Object.entries(rawPatch)) {
    if (k === "security") continue;
    if (k === "sounds" && v && typeof v === "object") {
      merged.sounds = { ...current.sounds, ...(v as Partial<Settings["sounds"]>) };
    } else if (k === "agentTalk" && v && typeof v === "object") {
      merged.agentTalk = { ...current.agentTalk, ...(v as Partial<Settings["agentTalk"]>) };
    } else if (k === "sync" && v && typeof v === "object") {
      merged.sync = { ...current.sync, ...(v as Partial<Settings["sync"]>) };
    } else if (k === "local" && v && typeof v === "object") {
      const loc = v as NonNullable<Parameters<ServiceCore["saveSettings"]>[0]["local"]>;
      if (offline && typeof loc.url === "string" && loc.url && !isLoopbackLocalUrl(loc.url)) {
        throw new Error("Blocked while Strict Offline Mode is on.");
      }
      const protectedPaths = current.security.protectedPaths;
      if (loc.server && protectedPaths.length) {
        const srv = loc.server;
        const cmdHit =
          (srv.command && commandTouchesProtectedPath(srv.command, protectedPaths)) ||
          (srv.program && commandTouchesProtectedPath(srv.program, protectedPaths)) ||
          (srv.extraArgs && commandTouchesProtectedPath(srv.extraArgs, protectedPaths)) ||
          (srv.models && matchProtectedPath(srv.models, protectedPaths)) ||
          (srv.presets && matchProtectedPath(srv.presets, protectedPaths));
        if (cmdHit) {
          deps.core.options.host.audit?.({
            category: "viby",
            action: "settings.local-server",
            outcome: "denied",
            summary: `Blocked Viby local server setting referencing protected path (${cmdHit}).`,
          });
          throw new Error("Blocked by Protected Paths in Settings → Security.");
        }
      }
      if (effectiveStepUp && stepUpActionsForPatch({ local: loc }, current).has("edit-local-server")) {
        deps.core.options.host.audit?.({
          category: "viby",
          action: "viby.local-server",
          outcome: "denied",
          summary: "Blocked Viby from changing what starts the local AI server while Step-Up Auth is active.",
        });
        throw new Error("Confirm your passcode to make this change.");
      }
      merged.local = {
        ...current.local,
        ...loc,
        ...(loc.server ? { server: { ...current.local.server, ...loc.server } } : {}),
      };
    } else if (k === "keepRuns" && v && typeof v === "object") {
      merged.keepRuns = { ...current.keepRuns, ...(v as Partial<Settings["keepRuns"]>) };
    } else if (k === "companion" && v && typeof v === "object") {
      const comp = v as Partial<Settings["companion"]>;
      if (comp.screen !== undefined && !fullControl) {
        throw new Error("Only you can change Remote Screen unless full Viby self-control is enabled in Settings → Viby.");
      }
      if (effectiveStepUp && comp.enabled === true && !current.companion.enabled) {
        deps.core.options.host.audit?.({
          category: "phone",
          action: "viby.enable-companion",
          outcome: "denied",
          summary: "Blocked Viby from enabling Phone Companion while Step-Up Auth is active.",
        });
        throw new Error("Confirm your passcode to make this change.");
      }
      if (effectiveStepUp && comp.screen === true && !current.companion.screen) {
        deps.core.options.host.audit?.({
          category: "phone",
          action: "viby.enable-remote-screen",
          outcome: "denied",
          summary: "Blocked Viby from enabling Remote Screen while Step-Up Auth is active.",
        });
        throw new Error("Confirm your passcode to make this change.");
      }
      merged.companion = comp;
    } else {
      (merged as Record<string, unknown>)[k] = v;
    }
  }
  if (Object.keys(merged).length > 0) {
    const saved = deps.core.saveSettings(merged);
    // Turning the phone page on makes its pairing code: it is sealed as a save from Settings seals it.
    if (merged.companion) deps.core.options.host.settingsSaved?.(saved);
  }
  if (action.autostart !== undefined) deps.core.options.host.autostart?.set(action.autostart);
  step.result = `Updated ${action.summary}.`;
}
