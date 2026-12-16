import { useEffect, useRef, useState } from "react";
import type { TaskView } from "../../shared/api.js";
import { useAgents, useLive, useTasks } from "../api.js";
import { useUnreadableOf } from "../components/LoadState.js";
import { Skeleton } from "../components/ui.js";
import { overlayOpen } from "../overlays.js";
import { isShortcut } from "../shortcuts.js";
import { useDropMissing, useNav, type Route } from "../state.js";
import { NewTask } from "./tasks/NewTask.js";
import { TaskBoard, type BoardPlace } from "./tasks/TaskBoard.js";
import { TaskPage } from "./tasks/TaskPage.js";
import { TaskSide } from "./tasks/TaskSide.js";
import { useTaskList } from "./tasks/task-list.js";
import { sessionOf } from "./tasks/task-state.js";

/** Tasks: the board, or one task with every other beside it. */
export function TasksView({ route }: { route: Extract<Route, { view: "tasks" }> }) {
  const { go, replace } = useNav();
  const tasks = useTasks();
  const agents = useAgents();
  const live = useLive().data ?? [];
  const unreadableFiles = useUnreadableOf("task").length;
  const list = tasks.data ?? [];
  // A list that couldn't be read, or that left some tasks out, doesn't say a column is empty.
  const unreadable = (tasks.error !== null && tasks.data === undefined) || unreadableFiles > 0;
  const view = useTaskList(list);
  // "new" (the New task button, Ctrl+K) is a blank task.
  const drafting = route.taskId === "new";
  // One just written is open before the list has it.
  const [fresh, setFresh] = useState<TaskView | null>(null);
  const listed = route.taskId ? (list.find((task) => task.id === route.taskId) ?? null) : null;
  const open = listed ?? (fresh && fresh.id === route.taskId ? fresh : null);
  useEffect(() => {
    if (listed && fresh?.id === listed.id) setFresh(null);
  }, [listed, fresh]);
  useDropMissing(tasks.loaded && !unreadable, Boolean(route.taskId) && !drafting && !open, { view: "tasks" });

  // Esc goes back to the board, and Shift+Esc from the task's terminal, where Esc is the CLI's. In a
  // box it only leaves the box, so nobody loses their place by it.
  const inside = drafting || Boolean(open);
  const board = useRef<BoardPlace>({ from: null, scrolls: [], allDone: false });
  if (open) board.current.from = open.id;
  useEffect(() => {
    if (!inside) return;
    const typedInto = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      return { target, terminal: Boolean(target?.closest(".xterm") && !target.closest(".term.replay")) };
    };
    const taken = (event: KeyboardEvent) => event.defaultPrevented || event.isComposing || overlayOpen();
    const onKey = (event: KeyboardEvent) => {
      const { target, terminal } = typedInto(event);
      if (terminal || taken(event) || !isShortcut("overlay.close", event)) return;
      event.preventDefault();
      if (target?.matches("input, textarea, select") && !target.closest(".xterm")) target.blur();
      else go({ view: "tasks" });
    };
    // On its way down: the terminal sends what reaches it to its program and lets nothing back up.
    const onTerminalKey = (event: KeyboardEvent) => {
      if (!typedInto(event).terminal || taken(event) || !isShortcut("overlay.closeFromTerminal", event)) return;
      event.preventDefault();
      event.stopPropagation();
      go({ view: "tasks" });
    };
    // On the window: a menu, a dialog, dictation and the tour have had their turn by then.
    window.addEventListener("keydown", onKey);
    document.addEventListener("keydown", onTerminalKey, true);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("keydown", onTerminalKey, true);
    };
  }, [inside, go]);

  if (!inside) {
    // Opened on a task (a notification, a restart): its page is coming, not the board.
    if (route.taskId && !tasks.loaded) return <div className="main"><Skeleton page rows={6} /></div>;
    return <TaskBoard list={view} unreadable={unreadable} place={board} />;
  }
  return (
    <div className="view split-list">
      <TaskSide list={view} openId={open?.id ?? null} />
      {open ? (
        <TaskPage key={open.id} task={open} session={sessionOf(open, live)} agentsById={(id) => agents.data?.find((agent) => agent.id === id)?.name ?? null} />
      ) : (
        <NewTask
          onCreated={(task) => {
            setFresh(task);
            // In its place, so Back goes to where you were and not to a blank task.
            replace({ view: "tasks", taskId: task.id });
          }}
        />
      )}
    </div>
  );
}
