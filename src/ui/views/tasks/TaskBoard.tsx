import { Bot, CheckCircle2, CheckSquare, Clock, Copy, ExternalLink, FolderPlus, GitBranch, KanbanSquare, Link2, Play, Plus, Trash2, Undo2 } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type DragEvent, type MouseEvent, type RefObject } from "react";
import type { LiveSession, TaskStatus, TaskView } from "../../../shared/api.js";
import { checklistProgress } from "../../../shared/task-graph.js";
import { useTaskAttention, type Attention } from "../../attention.js";
import { call, useAgents, useLive, useSettings, useTasks, useWorkspaces } from "../../api.js";
import { activeFilterLabels, ListBar, NoMatch, PickMark, toolsWanted } from "../../components/ListTools.js";
import { LoadFailed, UnreadableFiles } from "../../components/LoadState.js";
import { tipProps } from "../../components/Tooltip.js";
import { Welcome, WelcomeList, WelcomeRow } from "../../components/Welcome.js";
import { Avatar, Button, Chip, cx, Menu, Popover, type MenuEntry } from "../../components/ui.js";
import { Rich } from "../../i18n/Rich.js";
import { useT } from "../../i18n/index.js";
import { mayTakeFocus } from "../../overlays.js";
import { useShownBranch } from "../../privacy.js";
import { useAction, useConfirm, useDeleted, useNav, useToast } from "../../state.js";
import { ChangeStat, MoodMark, MoodText, useMood } from "./pieces.js";
import type { TaskListView } from "./task-list.js";
import { COLUMNS, sessionOf, shownTitle } from "./task-state.js";

const TASK_MIME = "application/x-vibeforge-task";
/** Done piles up: its column starts with this many. */
const DONE_SHOWN = 12;

/** Roughly how big a task's terminal will be on its page, for one started from the board. It is fitted once it is open. */
function pageTermSize(fontSize: number): { cols?: number; rows?: number } {
  const stage = document.querySelector(".stage")?.getBoundingClientRect();
  if (!stage || stage.width < 400 || stage.height < 240) return {};
  return {
    cols: Math.max(60, Math.floor((stage.width - 290) / (fontSize * 0.6))),
    rows: Math.max(12, Math.floor((stage.height - 110) / Math.ceil(fontSize * 1.32 * 1.18))),
  };
}

/** How the board was left for a task, so coming back finds it as it was. */
export interface BoardPlace {
  /** The task last open: its card has the keyboard again. */
  from: string | null;
  /** How far the board and its columns were scrolled. */
  scrolls: number[];
  allDone: boolean;
}

export function TaskBoard({ list, unreadable, place }: { list: TaskListView; unreadable: boolean; place: RefObject<BoardPlace> }) {
  const t = useT();
  const { go } = useNav();
  const { fail } = useToast();
  const deleted = useDeleted();
  const tasks = useTasks();
  const live = useLive().data ?? [];
  const attention = useTaskAttention();
  const [dropTarget, setDropTarget] = useState<TaskStatus | null>(null);
  const [allDone, setAllDone] = useState(place.current.allDone);
  const board = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const kept = place.current;
    const scrollers = () => [board.current, ...(board.current?.querySelectorAll(".column-body") ?? [])].filter((node) => node !== null);
    scrollers().forEach((node, index) => {
      node.scrollTop = kept.scrolls[index] ?? 0;
    });
    return () => {
      kept.scrolls = scrollers().map((node) => node.scrollTop);
    };
  }, [place]);
  useEffect(() => {
    const { from } = place.current;
    place.current.from = null;
    if (!from || document.activeElement !== document.body || !mayTakeFocus(board.current)) return;
    board.current?.querySelector<HTMLElement>(`[data-task="${CSS.escape(from)}"] .title`)?.focus({ preventScroll: true });
  }, [place]);
  const all = tasks.data ?? [];
  const { view, labels } = list;
  const { selection } = view;
  const write = () => go({ view: "tasks", taskId: "new" });
  const clearableDone = all.filter((task) => task.status === "done" && !task.copy).length;
  const [clearDone, clearingDone] = useAction(async () => {
    const res = await call("tasks.clearDone");
    deleted(t("tasks.clearedDone"), res);
  }, t("tasks.deleteFailed"));

  const onDrop = async (status: TaskStatus, event: DragEvent) => {
    setDropTarget(null);
    const id = event.dataTransfer.getData(TASK_MIME);
    const task = all.find((item) => item.id === id);
    if (!task || task.status === status || status === "running") return;
    try {
      await call("tasks.setStatus", id, status);
    } catch (error) {
      fail(error, t("tasks.moveFailed"));
    }
  };

  const columns = COLUMNS.map((column) => ({ ...column, items: view.shown.filter((task) => task.status === column.status) }));
  // With tasks, the board is this view's overview. Before the first one, four empty columns explain nothing.
  const welcome = tasks.loaded && !unreadable && all.length === 0;
  return (
    <div className="main">
      <div className="page-head">
        <KanbanSquare size={17} className="accent-text" />
        <div className="vstack grow" style={{ gap: 0 }}>
          <h1>{t("tasks.title")}</h1>
          <span className="sub truncate" {...tipProps(t("tasks.sub"))}>
            {t("tasks.sub")}
          </span>
        </div>
        {!welcome && (
          <Button variant="primary" icon={Plus} onClick={write}>
            {t("tasks.new")}
          </Button>
        )}
      </div>
      {toolsWanted(all.length, view.narrowed, view.changed, selection.selecting) && (
        <div className="board-tools">
          <ListBar list={view} labels={labels} placeholder={t("tasks.search")} selectTip={t("tasks.selectTip")} page actions={list.actions} />
          {view.shown.length === 0 && <NoMatch hasQuery={view.hasQuery} filters={activeFilterLabels(view, labels)} onClear={view.clear} />}
        </div>
      )}
      <LoadFailed query={tasks} />
      <UnreadableFiles kind="task" reload={tasks.reload} />
      {welcome ? (
        <TasksWelcome onNew={write} />
      ) : (
        // A column with nothing in it steps back, so the ones with work get the width.
        <div
          ref={board}
          className={cx("board", selection.selecting && "picking")}
          style={{ "--board-columns": columns.map((column) => (column.items.length ? "minmax(220px, 1fr)" : "minmax(140px, 0.4fr)")).join(" ") } as React.CSSProperties}
          onKeyDown={selection.onKeyDown}
        >
          {columns.map(({ status, label, items }) => {
            const cut = status === "done" && !allDone && !view.narrowed && !selection.selecting && items.length > DONE_SHOWN + 2;
            const shown = cut ? items.slice(0, DONE_SHOWN) : items;
            return (
              <section
                key={status}
                className={cx("column", `is-${status}`, !items.length && "is-empty", dropTarget === status && "drop")}
                aria-label={t(label)}
                onDragOver={(event) => {
                  if (status === "running" || !event.dataTransfer.types.includes(TASK_MIME)) return;
                  event.preventDefault();
                  setDropTarget(status);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget((prev) => (prev === status ? null : prev));
                }}
                onDrop={(event) => void onDrop(status, event)}
              >
                <div className="column-head">
                  {t(label)}
                  <span className="column-count">{items.length}</span>
                  <span className="grow" />
                  {status === "todo" && <Button size="sm" variant="ghost" icon={Plus} title={t("tasks.new")} onClick={write} />}
                  {status === "done" && clearableDone > 0 && (
                    <Button size="sm" variant="ghost" icon={Trash2} busy={clearingDone} title={t("tasks.clearDone")} onClick={() => void clearDone()} />
                  )}
                </div>
                <div className="column-body">
                  {items.length === 0 && (
                    <div className="column-empty">
                      {/* Narrowed, an empty column only means nothing here matches; unread, nothing is known. */}
                      {view.narrowed || unreadable ? "—" : t(`tasks.empty.${status}`)}
                    </div>
                  )}
                  {shown.map((task) => (
                    <TaskCard
                      key={task.id}
                      task={task}
                      session={sessionOf(task, live)}
                      mark={attention.get(task.id) ?? null}
                      picked={selection.selecting ? selection.isPicked(task.id) : undefined}
                      onOpen={() => (selection.selecting ? selection.toggle(task.id) : go({ view: "tasks", taskId: task.id }))}
                    />
                  ))}
                  {cut && (
                    <button type="button" className="column-more" onClick={() => {
                        place.current.allDone = true;
                        setAllDone(true);
                      }}
                    >
                      {t("tasks.showAllCount", { count: items.length })}
                    </button>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Tasks before the first one: what they are for, and what is still missing to run one. */
function TasksWelcome({ onNew }: { onNew: () => void }) {
  const t = useT();
  const { go } = useNav();
  const agents = useAgents();
  const workspaces = useWorkspaces();
  const missing = [
    ...(agents.data?.length === 0 ? [{ id: "agent", icon: Bot, title: t("home.setup.agent.go"), meta: t("home.setup.agent.body"), open: () => go({ view: "agents" }) }] : []),
    ...(workspaces.data?.workspaces.length === 0 ? [{ id: "folder", icon: FolderPlus, title: t("code.empty.action"), meta: t("home.setup.workspace.body"), open: () => go({ view: "code" }) }] : []),
  ];
  return (
    <Welcome
      icon={KanbanSquare}
      title={t("welcome.tasks.title")}
      body={<Rich text={t("welcome.tasks.body")} />}
      actions={
        <Button variant="primary" icon={Plus} onClick={onNew}>
          {t("tasks.new")}
        </Button>
      }
    >
      <WelcomeList title={t("welcome.tasks.need")} items={missing} row={(item) => <WelcomeRow key={item.id} icon={<item.icon size={15} className="accent-text" />} title={item.title} meta={item.meta} onClick={item.open} />} />
    </Welcome>
  );
}

function TaskCard({ task, session, mark, picked, onOpen }: { task: TaskView; session: LiveSession | null; mark: Attention | null; picked: boolean | undefined; onOpen: () => void }) {
  const t = useT();
  const { go } = useNav();
  const shownBranch = useShownBranch();
  const { push } = useToast();
  const confirm = useConfirm();
  const deleted = useDeleted();
  const agents = useAgents().data ?? [];
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const fontSize = useSettings().data?.terminalFontSize ?? 13;
  const mood = useMood(task, session);
  const agent = agents.find((item) => item.id === task.agentId);
  const workspace = workspaces.find((item) => item.id === task.workspaceId);
  const picking = picked !== undefined;
  const about = useId();
  const asks = mood === "asking" || mark === "waiting";
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const [execute, executing] = useAction(async () => {
    const result = await call("tasks.execute", task.id, pageTermSize(fontSize));
    if ("queued" in result) push("info", t("turns.queued", { names: result.behind.join(", ") }), t("turns.queuedBody"));
  }, t("tasks.executeFailed"));
  const [finish, finishing] = useAction(async () => {
    await call("tasks.setStatus", task.id, "done");
  }, t("tasks.moveFailed"));
  const [queueDeps] = useAction(async (on: boolean) => {
    await call("tasks.setQueuedOnDeps", task.id, on, pageTermSize(fontSize));
  }, t("tasks.executeFailed"));
  const [duplicate] = useAction(async () => {
    const created = await call("tasks.save", {
      title: t("common.copyName", { name: task.title }),
      body: task.body,
      agentId: task.agentId,
      workspaceId: task.workspaceId,
      isolated: task.isolated,
      shareCheckout: task.shareCheckout,
      engine: task.engine ?? null,
      model: task.model ?? null,
      effort: task.effort ?? null,
      cliMode: task.cliMode ?? null,
      agyOrchestrator: task.agyOrchestrator ?? null,
      checklist: task.checklist?.map((item) => ({ ...item, done: false })),
    });
    go({ view: "tasks", taskId: created.id });
  }, t("tasks.saveFailed"));
  const [remove] = useAction(async () => {
    if (task.status === "running") {
      const ok = await confirm({ title: t("common.deleteNamed", { name: task.title }), body: t("tasks.deleteRunningBody"), confirm: t("common.stopAndDelete"), danger: true });
      if (!ok) return;
    }
    deleted(t("common.deletedNamed", { name: task.title }), await call("tasks.delete", task.id));
  }, t("tasks.deleteFailed"));
  // The card's own buttons act on it where it is; a click anywhere else opens it.
  const own = (action: () => Promise<unknown>) => (event: MouseEvent) => {
    event.stopPropagation();
    void action();
  };

  const check = checklistProgress(task.checklist);
  const depCount = task.depBlocked?.pendingIds.length ?? 0;

  const contextItems: MenuEntry[] = [
    ...(task.status === "todo" && !task.blocker
      ? [
          { label: task.runIds.length ? t("tasks.runAgain") : t("tasks.execute"), icon: Play, onSelect: () => void execute() },
          ...(depCount > 0
            ? [
                {
                  label: task.queuedOnDeps ? t("tasks.cancelAutoStart") : t("tasks.autoStartDeps"),
                  icon: Clock,
                  onSelect: () => void queueDeps(!task.queuedOnDeps),
                },
              ]
            : []),
        ]
      : []),
    ...(task.status !== "done" && task.status !== "running"
      ? [{ label: t("tasks.markDone"), icon: CheckCircle2, onSelect: () => void finish() }]
      : []),
    ...(task.status !== "todo" && task.status !== "running"
      ? [{ label: t("tasks.backToTodo"), icon: Undo2, onSelect: () => void call("tasks.setStatus", task.id, "todo") }]
      : []),
    { label: t("common.duplicate"), icon: Copy, onSelect: () => void duplicate() },
    ...(task.lastRun ? [{ label: t("tasks.openRun"), icon: ExternalLink, onSelect: () => go({ view: "runs", runId: task.lastRun!.id, filter: "all" }) }] : []),
    "sep",
    { label: t("tasks.delete"), icon: Trash2, danger: true, onSelect: () => void remove() },
  ];

  return (
    <article
      data-task={task.id}
      className={cx("task-card", `mood-${mood}`, asks && "needs-you", picked && "is-picked")}
      draggable={!picking && task.status !== "running"}
      onDragStart={(event) => {
        event.dataTransfer.setData(TASK_MIME, task.id);
        event.dataTransfer.effectAllowed = "move";
      }}
      onContextMenu={(event) => {
        if (picking) return;
        event.preventDefault();
        setMenuAnchor(event.currentTarget);
      }}
      onClick={(event) => {
        // Menu items live in a portal. Their clicks still bubble through the React card.
        if (event.currentTarget.contains(event.target as Node)) onOpen();
      }}
    >
      <div className="task-card-top">
        {picking && <PickMark picked={Boolean(picked)} />}
        {/* The button is the whole card to the keyboard and a screen reader; its click is the card's. */}
        <button type="button" className="title" aria-describedby={`${about}state ${about}who`} aria-pressed={picking ? picked : undefined}>
          {shownTitle(task.title)}
        </button>
        {mark === "done" && <span className="ws-state done" role="img" aria-label={t("tasks.unseen")} {...tipProps(t("tasks.unseen"))} />}
      </div>
      <div className="task-who" id={`${about}who`}>
        {agent ? <Avatar name={agent.name} /> : null}
        <span className={cx("truncate", !agent && "is-missing")}>{agent?.name ?? t("tasks.noAgent")}</span>
        <span className="task-sep" />
        <span className={cx("truncate", !workspace && "is-missing")}>{workspace?.name ?? t("tasks.noWorkspace")}</span>
        {task.isolated && (
          <span className={cx("task-copy", task.copy && "is-made")} role="img" aria-label={t("tasks.copyChip")} {...tipProps(task.copy ? `${t("tasks.copyChip")} · ${shownBranch(task.copy.branch)}` : t("tasks.copyChip"))}>
            <GitBranch size={12} />
          </span>
        )}
      </div>
      {(depCount > 0 || check.total > 0) && (
        <div className="task-pills hstack wrap" style={{ gap: 6 }}>
          {depCount > 0 && (
            <Chip
              icon={task.queuedOnDeps ? Clock : Link2}
              tone={task.queuedOnDeps ? "accent" : "warn"}
              title={task.depBlocked!.pendingTitles.join(", ")}
            >
              {task.queuedOnDeps ? t("tasks.depQueuedChip", { count: depCount }) : t("tasks.depBlockedChip", { count: depCount })}
            </Chip>
          )}
          {check.total > 0 && (
            <Chip icon={CheckSquare} tone={check.done === check.total ? "ok" : undefined}>
              {`${check.done}/${check.total}`}
            </Chip>
          )}
        </div>
      )}
      <div className="task-card-foot">
        <span className={cx("task-mood", mood)} id={`${about}state`}>
          <MoodMark mood={mood} />
          <span className="truncate">
            <MoodText task={task} mood={mood} session={session} />
          </span>
        </span>
        {(mood === "review" || mood === "done" || mood === "wrong") && task.lastRun?.changes && task.lastRun.changes !== "No changes" && <ChangeStat text={task.lastRun.changes} />}
        {!picking && mood === "ready" && (
          <Button size="sm" icon={Play} busy={executing} onClick={own(execute)}>
            {task.runIds.length ? t("tasks.runAgain") : t("tasks.execute")}
          </Button>
        )}
        {!picking && task.status === "review" && !task.copy && (
          <span className="task-quick">
            <Button size="sm" variant="ghost" icon={CheckCircle2} busy={finishing} title={t("tasks.markDone")} onClick={own(finish)} />
          </span>
        )}
      </div>
      {menuAnchor && (
        <Popover anchor={menuAnchor} onClose={() => setMenuAnchor(null)}>
          <Menu items={contextItems} onClose={() => setMenuAnchor(null)} />
        </Popover>
      )}
    </article>
  );
}
