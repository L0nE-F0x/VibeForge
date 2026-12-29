import { useEffect, useRef, useState } from "react";
import type { Agent, AgyOrchestratorConfig, TaskChecklistItem, TaskInput, TaskView, Workspace } from "../../../shared/api.js";
import { sameAgyOrchestrator } from "../../../shared/launch-options.js";
import { call, useAgents, useQuery, useWorkspaces } from "../../api.js";
import { forgetDraft, useDraftState } from "../../drafts.js";

// What a task holds that you can write: its words, who does it and where. Shared by the page of a
// new task and the page of one that exists.

export interface TaskFields {
  title: string;
  body: string;
  agentId: string;
  workspaceId: string;
  isolated: boolean;
  shareCheckout: boolean;
  engine?: string;
  model?: string;
  effort?: string;
  cliMode?: string;
  agyOrchestrator?: AgyOrchestratorConfig | null;
  blockedBy?: string[];
  checklist?: TaskChecklistItem[];
}

/** What someone changed in a task and hasn't saved: only that, so a save leaves everything else as it is. */
export type TaskEdits = Partial<TaskFields>;

/** A task as its form shows it. */
export function fieldsOf(task: TaskView): TaskFields {
  return {
    title: task.title,
    body: task.body,
    agentId: task.agentId ?? "",
    workspaceId: task.workspaceId ?? "",
    isolated: task.isolated,
    shareCheckout: task.shareCheckout ?? false,
    engine: task.engine ?? "",
    model: task.model ?? "",
    effort: task.effort ?? "",
    cliMode: task.cliMode ?? "",
    agyOrchestrator: task.agyOrchestrator ?? null,
    blockedBy: task.blockedBy ?? [],
    checklist: task.checklist ?? [],
  };
}

function pickEdits(edits: TaskEdits, keep: (key: keyof TaskFields) => boolean): TaskEdits {
  const fields: Array<keyof TaskFields> = [
    "title",
    "body",
    "agentId",
    "workspaceId",
    "isolated",
    "shareCheckout",
    "engine",
    "model",
    "effort",
    "cliMode",
    "agyOrchestrator",
    "blockedBy",
    "checklist",
  ];
  return Object.fromEntries(fields.filter((key) => edits[key] !== undefined && keep(key)).map((key) => [key, edits[key]]));
}

function fieldDiffers(key: keyof TaskFields, edits: TaskEdits, saved: TaskFields, trimmed: boolean): boolean {
  if (key === "agyOrchestrator") return !sameAgyOrchestrator(edits.agyOrchestrator ?? undefined, saved.agyOrchestrator ?? undefined);
  if (key === "blockedBy" || key === "checklist") {
    return JSON.stringify(edits[key] ?? []) !== JSON.stringify(saved[key] ?? []);
  }
  if (trimmed && (key === "title" || key === "engine" || key === "model" || key === "effort" || key === "cliMode")) {
    return String(edits[key] ?? "").trim() !== String(saved[key] ?? "");
  }
  return edits[key] !== saved[key];
}

/**
 * The edits that a save would change something with. The title is compared as the core keeps it
 * (trimmed), or a space typed at its end would be saved again and again.
 */
export function editsToSave(edits: TaskEdits, task: TaskView): TaskEdits {
  const saved = fieldsOf(task);
  return pickEdits(edits, (key) => fieldDiffers(key, edits, saved, true));
}

/** The edits that still differ from the task at all. One that has been saved lets go, so a later change made elsewhere shows. */
export function editsHeld(edits: TaskEdits, task: TaskView): TaskEdits {
  const saved = fieldsOf(task);
  return pickEdits(edits, (key) => fieldDiffers(key, edits, saved, false));
}

/** Edits as `tasks.save` takes them: none for an agent or a workspace is null there. */
export function asInput(edits: TaskEdits): Omit<TaskInput, "id"> {
  const { agentId, workspaceId, engine, model, effort, cliMode, ...rest } = edits;
  return {
    ...rest,
    ...(agentId === undefined ? {} : { agentId: agentId || null }),
    ...(workspaceId === undefined ? {} : { workspaceId: workspaceId || null }),
    ...(engine === undefined ? {} : { engine: engine.trim() || null }),
    ...(model === undefined ? {} : { model: model.trim() || null }),
    ...(effort === undefined ? {} : { effort: effort.trim() || null }),
    ...(cliMode === undefined ? {} : { cliMode: cliMode.trim() || null }),
  };
}

/** Whether an agent may work in a folder: one of its places, or inside one. */
export function allows(agent: { places: string[] }, path: string): boolean {
  return agent.places.some((place) => path === place || path.startsWith(`${place}/`));
}

export interface TaskForm {
  fields: TaskFields;
  set: (patch: TaskEdits) => void;
  /** Picking an agent moves the workspace to one of its folders when the current one isn't. */
  pickAgent: (id: string) => void;
  /** There is something to save. */
  dirty: boolean;
  /** As `tasks.save` takes it: everything for a new task, and only what was changed in one that exists. */
  input: () => Omit<TaskInput, "id">;
  agents: Agent[];
  workspaces: Workspace[];
  agent: Agent | undefined;
  workspace: Workspace | undefined;
  /** The workspace isn't one of the agent's folders. */
  outside: boolean;
}

/** What both forms share: the agent and workspace picked, and picking an agent. */
function useSetup(fields: TaskFields, set: (patch: TaskEdits) => void, copied: boolean) {
  const agents = useAgents().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const agent = agents.find((item) => item.id === fields.agentId);
  const workspace = workspaces.find((item) => item.id === fields.workspaceId);
  return {
    agents,
    workspaces,
    agent,
    workspace,
    outside: Boolean(agent && workspace && !allows(agent, workspace.path)),
    pickAgent: (id: string) => {
      const picked = agents.find((item) => item.id === id);
      const moved = picked && !copied && !(workspace && allows(picked, workspace.path)) ? workspaces.find((item) => allows(picked, item.path))?.id : undefined;
      set(moved ? { agentId: id, workspaceId: moved } : { agentId: id });
    },
  };
}

const NO_EDITS: TaskEdits = {};

/**
 * A task that exists. Only what you change in it is held, over the task as it is: a change made
 * elsewhere meanwhile (Viby, another computer) shows, and isn't undone by the next save.
 */
export function useTaskForm(task: TaskView): TaskForm & { restored: boolean; discard: () => void; saved: () => void } {
  // Until 3.36 this held the whole form, saved by hand: what differs in one of those is its edits.
  const [edits, setEdits] = useDraftState<TaskEdits>(`task:${task.id}`, NO_EDITS);
  const unsaved = editsToSave(edits, task);
  const dirty = Object.keys(unsaved).length > 0;
  // Left over from an earlier visit, maybe long ago: shown, and saved only once a person says so or goes on with them.
  const [restored, setRestored] = useState(dirty);
  useEffect(() => {
    const held = editsHeld(edits, task);
    if (Object.keys(held).length !== Object.keys(edits).length) setEdits(held);
  }, [edits, task, setEdits]);
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const set = (patch: TaskEdits) => {
    setRestored(false);
    setEdits((prev) => ({ ...prev, ...patch }));
  };
  const fields: TaskFields = { ...fieldsOf(task), ...pickEdits(edits, () => true) };
  return {
    fields,
    set,
    ...useSetup(fields, set, Boolean(task.copy)),
    dirty,
    input: () => asInput(unsaved),
    restored: restored && dirty,
    discard: () => {
      setRestored(false);
      setEdits(NO_EDITS);
    },
    // Saved on the way out: nobody is left to see the task come back with them, so they let go here.
    saved: () => {
      if (!here.current) forgetDraft(`task:${task.id}`);
    },
  };
}

/** A task that isn't written yet. `settled` once it is known whether its workspace can have a copy. */
export function useNewTaskForm(): TaskForm & { settled: boolean } {
  const agents = useAgents().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  // It starts with an agent and a workspace it is allowed in, so it can run as it stands.
  const firstAgent = agents[0];
  const [form, setForm] = useDraftState("task:new", {
    title: "",
    body: "",
    agentId: firstAgent?.id ?? "",
    workspaceId: ((firstAgent && workspaces.find((item) => allows(firstAgent, item.path))) ?? workspaces[0])?.id ?? "",
    // Unset until it's switched: it then works in its own copy whenever the workspace is a git repository.
    isolated: undefined as boolean | undefined,
    shareCheckout: false,
    engine: "",
    model: "",
    effort: "",
    cliMode: "",
    agyOrchestrator: null as AgyOrchestratorConfig | null,
    blockedBy: [] as string[],
    checklist: [] as TaskChecklistItem[],
  });
  const repo = useQuery(form.workspaceId ? `branches:${form.workspaceId}` : null, ["workspaces"], () => call("workspaces.branches", form.workspaceId));
  const set = (patch: TaskEdits) => setForm((prev) => ({ ...prev, ...patch }));
  const fields: TaskFields = {
    title: form.title,
    body: form.body,
    agentId: form.agentId,
    workspaceId: form.workspaceId,
    // When git couldn't be asked, a copy: that fails with a reason where there is no repository, and
    // never puts an agent to work in the folder itself because nobody could tell.
    isolated: form.isolated ?? (repo.data ? Boolean(repo.data.repo) : repo.error !== null),
    // Drafts from before 2.0 have none.
    shareCheckout: form.shareCheckout ?? false,
    engine: form.engine ?? "",
    model: form.model ?? "",
    effort: form.effort ?? "",
    cliMode: form.cliMode ?? "",
    agyOrchestrator: form.agyOrchestrator ?? null,
    blockedBy: form.blockedBy ?? [],
    checklist: form.checklist ?? [],
  };
  return {
    fields,
    set,
    ...useSetup(fields, set, false),
    dirty: true,
    input: () => asInput(fields),
    settled: form.isolated !== undefined || !form.workspaceId || repo.data !== undefined || repo.error !== null,
  };
}
