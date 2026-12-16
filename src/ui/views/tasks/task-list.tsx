import { ArrowRightLeft, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import type { TaskStatus, TaskView } from "../../../shared/api.js";
import { call, useAgents, useWorkspaces } from "../../api.js";
import { useList, type ListLabels, type ListRules, type ListState } from "../../components/ListTools.js";
import { Button, MenuButton } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { matchesQuery, nameOrder, runWentWrong, timeOf, type ListSpec } from "../../list-view.js";
import { deleteEach, useAction, useConfirm, useDeleted, useDeletedMany } from "../../state.js";
import { COLUMNS } from "./task-state.js";

// Search, filter, sort and Select over tasks. The board and the list beside an open task show the
// same choice, so what you narrowed the board to is what you step through.

export type TaskFilter = "blocked" | "waiting" | "copy" | "failed" | "asked";
export type TaskSort = "updated" | "created" | "name" | "agent";
const TASK_LIST: ListSpec<TaskFilter, TaskSort> = {
  key: "tasks",
  filters: ["blocked", "waiting", "copy", "failed", "asked"],
  sorts: ["updated", "created", "name", "agent"],
  defaultSort: "updated",
};

export interface TaskListView {
  view: ListState<TaskView, TaskFilter, TaskSort>;
  labels: ListLabels<TaskFilter, TaskSort>;
  /** Move to and Delete, for what Select has picked. */
  actions: ReactNode;
}

export function useTaskList(list: TaskView[]): TaskListView {
  const t = useT();
  const confirm = useConfirm();
  const deleted = useDeleted();
  const deletedMany = useDeletedMany();
  const agents = useAgents().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const agentName = (task: TaskView) => agents.find((item) => item.id === task.agentId)?.name ?? "";
  const workspaceName = (task: TaskView) => workspaces.find((item) => item.id === task.workspaceId)?.name ?? "";
  const collator = nameOrder(t.language);
  const rules: ListRules<TaskView, TaskFilter, TaskSort> = {
    test: (filter, task) => {
      if (filter === "blocked") return task.status === "todo" && Boolean(task.blocker);
      if (filter === "waiting") return Boolean(task.waiting);
      if (filter === "copy") return task.isolated;
      if (filter === "failed") return Boolean(task.lastRun && !task.lastRun.live && runWentWrong(task.lastRun));
      return Boolean(task.askedBy);
    },
    search: (query, task) => matchesQuery(query, task.title, task.body, agentName(task), workspaceName(task), task.askedBy),
    compare: (sort, a, b) => {
      if (sort === "created") return timeOf(b.createdAt) - timeOf(a.createdAt);
      if (sort === "name") return collator.compare(a.title, b.title);
      if (sort === "agent") return collator.compare(agentName(a), agentName(b)) || timeOf(b.updatedAt) - timeOf(a.updatedAt);
      return timeOf(b.updatedAt) - timeOf(a.updatedAt);
    },
  };
  const view = useList(TASK_LIST, list, rules, (task) => task.id);
  const { selection } = view;
  const picked = selection.picked;
  // A running task stays where it is: it is stopped first, from its page.
  const movable = picked.filter((task) => task.status !== "running");
  const [movePicked, moving] = useAction(async (status: TaskStatus) => {
    for (const task of movable) if (task.status !== status) await call("tasks.setStatus", task.id, status);
    selection.setSelecting(false);
  }, t("tasks.moveFailed"));
  const [deletePicked, deleting] = useAction(async () => {
    if (!picked.length) return;
    // Deleting is undone from the toast. A running task asks first: stopping it can't be undone.
    const running = picked.filter((task) => task.status === "running").length;
    if (running) {
      const one = picked.length === 1;
      const ok = await confirm({
        title: one ? t("common.deleteNamed", { name: picked[0].title }) : t.count("tasks.deleteManyTitle", picked.length),
        body: one ? t("tasks.deleteRunningBody") : t.count("list.deleteLiveBody", running),
        confirm: t("common.stopAndDelete"),
        danger: true,
      });
      if (!ok) return;
    }
    const { gone, deleted: undo, error } = await deleteEach(picked, (task) => call("tasks.delete", task.id));
    if (gone.length === 1) deleted(t("common.deletedNamed", { name: gone[0].title }), undo[0]);
    else deletedMany(t.count("tasks.deletedMany", gone.length), undo);
    if (error) throw error;
    selection.setSelecting(false);
  }, t("tasks.deleteFailed"));

  return {
    view,
    labels: {
      filters: {
        blocked: t("tasks.filter.blocked"),
        waiting: t("tasks.filter.waiting"),
        copy: t("tasks.copyChip"),
        failed: t("list.filter.failed"),
        asked: t("tasks.filter.asked"),
      },
      sorts: { updated: t("tasks.sort.updated"), created: t("list.sort.newest"), name: t("list.sort.name"), agent: t("list.sort.agent") },
      sortChips: { created: t("list.sortShort.newest"), name: t("list.sortShort.name"), agent: t("list.sortShort.agent") },
    },
    actions: (
      <>
        <MenuButton
          size="sm"
          icon={ArrowRightLeft}
          busy={moving}
          disabled={!movable.length}
          tip={movable.length < picked.length ? t("tasks.moveRunningTip") : undefined}
          items={COLUMNS.filter((column) => column.status !== "running").map((column) => ({ label: t(column.label), onSelect: () => void movePicked(column.status) }))}
        >
          {t("tasks.moveTo")}
        </MenuButton>
        <Button size="sm" variant="danger" icon={Trash2} busy={deleting} disabled={!picked.length} onClick={() => void deletePicked()} tip={t("list.deleteSelectedTip")}>
          {t("common.delete")}
        </Button>
      </>
    ),
  };
}
