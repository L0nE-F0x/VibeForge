import type { TaskStatus, TaskView, TermSize } from "../../../shared/api.js";
import { call, useAppInfo } from "../../api.js";
import { applyToast } from "../../apply-note.js";
import type { CopyPick } from "../../copy-pick.js";
import { useT } from "../../i18n/index.js";
import { usePrivacy } from "../../privacy.js";
import { useAction, useConfirm, useDeleted, useNav, useToast } from "../../state.js";
import type { TaskForm, useTaskForm } from "./task-form.js";

/** Add the workspace to the agent's folders, so the task can run there. */
export function useAllowFolder(form: TaskForm): [() => Promise<unknown>, boolean] {
  const t = useT();
  const { push } = useToast();
  const { agent, workspace } = form;
  return useAction(async () => {
    if (!agent || !workspace) return;
    await call("agents.save", { ...agent, places: [...agent.places, workspace.path] });
    push("success", t("tasks.allowed", { agent: agent.name, workspace: workspace.name }));
  }, t("agents.addFolderFailed"));
}

/** Everything a task's page can do to its task, each with the toast it leaves when it fails. */
export function useTaskActions({ task, form, size, pick, reloadChanges, onStarted, onSaid, beforeDelete, name }: {
  task: TaskView;
  /** Its agent, as the toasts call it. */
  name: string;
  form: ReturnType<typeof useTaskForm>;
  size: () => TermSize;
  pick: CopyPick;
  reloadChanges: () => void;
  /** A run was started: the page opens on what that run is doing. */
  onStarted: () => void;
  /** Words went to the CLI that is open. */
  onSaid: () => void;
  /** The page stops saving: a save after it would be one of a task that is gone. */
  beforeDelete: () => void;
}) {
  const t = useT();
  const { go } = useNav();
  const { push } = useToast();
  const confirm = useConfirm();
  const deleted = useDeleted();
  const home = useAppInfo().data?.home ?? "";
  const { active: hidden } = usePrivacy();
  const workspace = form.workspace;

  const [save, saving] = useAction(async () => {
    await call("tasks.save", { id: task.id, ...form.input() });
    form.saved();
  }, t("tasks.saveFailed"));

  const [execute, executing] = useAction(async (now: boolean = false, inCopy: boolean = false) => {
    if (inCopy) form.set({ isolated: true });
    if (form.dirty || inCopy) await call("tasks.save", { id: task.id, ...form.input(), ...(inCopy ? { isolated: true } : {}) });
    const result = await call("tasks.execute", task.id, size(), now);
    if ("queued" in result) push("info", t("turns.queued", { names: result.behind.join(", ") }), t("turns.queuedBody"));
    else onStarted();
  }, t("tasks.executeFailed"));
  const [stopWaiting] = useAction(async () => call("tasks.cancelWait", task.id), t("tasks.stopFailed"));
  const [stop, stopping] = useAction(async () => call("tasks.stop", task.id), t("tasks.stopFailed"));
  const [setStatus, movingTo] = useAction(async (status: TaskStatus) => call("tasks.setStatus", task.id, status), t("tasks.moveFailed"));

  /** Words for its CLI: typed into the one that is open, or the last session picked back up with them. */
  const [say, saying] = useAction(async (text: string) => {
    const ptyId = task.lastRun?.live ? task.lastRun.ptyId : null;
    if (!ptyId) {
      await call("tasks.continue", task.id, size(), text);
      onStarted();
      return true;
    }
    const { asking } = await call("tasks.say", task.id, text);
    onSaid();
    // It sits on a question, which these words would have answered by accident. They go back in the box.
    if (asking) push("info", t("tasks.sayAsking", { name }), t("tasks.sayAskingBody"));
    return !asking;
  }, t(task.lastRun?.live ? "session.sendFailed" : "tasks.continueFailed"));

  const [applyCopy, applying] = useAction(async () => {
    if (!workspace) return;
    const result = await call("tasks.applyCopy", task.id, pick.skip);
    const toast = applyToast(t, result, workspace.name, home, hidden);
    push(toast.tone, toast.title, toast.body);
    // The copy stays: the review shows what is left, with what just went in marked applied.
    if (result.stayed || result.conflicts.length || result.left) reloadChanges();
  }, t("tasks.applyFailed"));
  // Discarding happens at once, with Undo on the toast, as deleting does. It is only offered while no
  // CLI is working in the copy, so nothing running is stopped by it.
  const [discardCopy, discarding] = useAction(async () => {
    const result = await call("tasks.discardCopy", task.id);
    deleted(t("tasks.copyDiscarded", { title: task.title }), result);
  }, t("tasks.discardFailed"));

  const [remove] = useAction(async () => {
    // Deleting is undone from the toast. A running task asks first: stopping it can't be undone.
    if (task.status === "running") {
      const ok = await confirm({ title: t("common.deleteNamed", { name: task.title }), body: t("tasks.deleteRunningBody"), confirm: t("common.stopAndDelete"), danger: true });
      if (!ok) return;
    }
    beforeDelete();
    const result = await call("tasks.delete", task.id);
    go({ view: "tasks" });
    deleted(t("common.deletedNamed", { name: task.title }), result);
  }, t("tasks.deleteFailed"));

  return { save, saving, execute, executing, stopWaiting, stop, stopping, setStatus, movingTo, say, saying, applyCopy, applying, discardCopy, discarding, remove };
}

export type TaskActions = ReturnType<typeof useTaskActions>;
