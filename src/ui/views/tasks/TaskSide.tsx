import { KanbanSquare, Plus } from "lucide-react";
import { useState } from "react";
import type { LiveSession, TaskView } from "../../../shared/api.js";
import { useTaskAttention, type Attention } from "../../attention.js";
import { useAgents, useLive, useTasks } from "../../api.js";
import { activeFilterLabels, ListBar, NoMatch, PickMark } from "../../components/ListTools.js";
import { LoadFailed, UnreadableFiles } from "../../components/LoadState.js";
import { SidePanel, StripItem, StripMark } from "../../components/SidePanel.js";
import { stripMarks } from "../../strip-marks.js";
import { Button, cx } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useNav } from "../../state.js";
import { MoodMark, MoodText, useMood } from "./pieces.js";
import type { TaskListView } from "./task-list.js";
import { COLUMNS, LIST_ORDER, sessionOf, shownTitle } from "./task-state.js";

/** Done, beside an open task: the newest few, as it is the one group that only grows. */
const DONE_SHOWN = 6;

/** Every task, beside the one that is open: what is going on first, what is over last. */
export function TaskSide({ list, openId }: { list: TaskListView; openId: string | null }) {
  const t = useT();
  const { go } = useNav();
  const tasks = useTasks();
  const live = useLive().data ?? [];
  const attention = useTaskAttention();
  const [allDone, setAllDone] = useState(false);
  const { view, labels } = list;
  const { selection } = view;
  const groups = LIST_ORDER.map((status) => ({
    status,
    label: COLUMNS.find((column) => column.status === status)!.label,
    items: view.shown.filter((task) => task.status === status),
  })).filter((group) => group.items.length);

  const stripTasks = groups.flatMap((group) => group.items).slice(0, 14);
  const stripLetters = stripMarks(stripTasks.map((task) => shownTitle(task.title)));
  return (
    <SidePanel
      id="tasks"
      title={t("tasks.title")}
      overview={{ shown: false, go: () => go({ view: "tasks" }) }}
      defaultWidth={290}
      actions={
        <>
          <Button size="sm" variant="ghost" icon={KanbanSquare} tip={t("tasks.backToBoard")} onClick={() => go({ view: "tasks" })}>
            {t("tasks.board")}
          </Button>
          <Button size="sm" variant="ghost" icon={Plus} title={t("tasks.new")} onClick={() => go({ view: "tasks", taskId: "new" })} />
        </>
      }
      strip={
        <>
          <StripItem label={t("tasks.backToBoard")} onClick={() => go({ view: "tasks" })}>
            <KanbanSquare size={15} />
          </StripItem>
          {stripTasks.map((task, index) => (
            <StripTask key={task.id} task={task} mark={stripLetters[index]} session={sessionOf(task, live)} open={task.id === openId} />
          ))}
        </>
      }
    >
      {/* Select's own buttons are in the bar: Esc on one ends Select, rather than leaving the task. */}
      <div className="contents" onKeyDown={selection.onKeyDown}>
        <ListBar list={view} labels={labels} placeholder={t("tasks.search")} selectTip={t("tasks.selectTip")} actions={list.actions} />
        <div className="list-scroll list-compact">
          <LoadFailed query={tasks} />
          <UnreadableFiles kind="task" reload={tasks.reload} />
          {(tasks.data?.length ?? 0) > 0 && view.shown.length === 0 && <NoMatch hasQuery={view.hasQuery} filters={activeFilterLabels(view, labels)} onClear={view.clear} />}
          {groups.map(({ status, label, items }) => {
            const cut = status === "done" && !allDone && !view.narrowed && !selection.selecting && items.length > DONE_SHOWN + 1;
            // The open one is always in the list, however old it is.
            const shown = cut ? items.filter((task, index) => index < DONE_SHOWN || task.id === openId) : items;
            return (
              <div key={status} className="task-group" role="group" aria-label={t(label)}>
                <div className="list-day">
                  {t(label)} <span className="column-count">{items.length}</span>
                </div>
                {shown.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    session={sessionOf(task, live)}
                    open={task.id === openId}
                    wanted={attention.get(task.id) ?? null}
                    picked={selection.selecting ? selection.isPicked(task.id) : undefined}
                    onClick={() => (selection.selecting ? selection.toggle(task.id) : go({ view: "tasks", taskId: task.id }))}
                  />
                ))}
                {cut && (
                  <button type="button" className="column-more" onClick={() => setAllDone(true)}>
                    {t("tasks.showAllCount", { count: items.length })}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </SidePanel>
  );
}

function StripTask({ task, mark, session, open }: { task: TaskView; mark: string; session: LiveSession | null; open: boolean }) {
  const { go } = useNav();
  const mood = useMood(task, session);
  return (
    <StripItem label={shownTitle(task.title)} selected={open} onClick={() => go({ view: "tasks", taskId: task.id })}>
      <StripMark mark={mark} status={<MoodMark mood={mood} />} />
    </StripItem>
  );
}

function TaskRow({ task, session, open, wanted, picked, onClick }: { task: TaskView; session: LiveSession | null; open: boolean; wanted: Attention | null; picked: boolean | undefined; onClick: () => void }) {
  const t = useT();
  const agents = useAgents().data ?? [];
  const mood = useMood(task, session);
  const picking = picked !== undefined;
  const agent = agents.find((item) => item.id === task.agentId);
  return (
    <button type="button" className={cx("run-row task-row", wanted && "is-wanted")} aria-current={(!picking && open) || undefined} aria-pressed={picking ? picked : undefined} onClick={onClick}>
      {picking ? <PickMark picked={Boolean(picked)} /> : <MoodMark mood={mood} />}
      <span className="vstack grow" style={{ gap: 1 }}>
        <span className="title truncate">{shownTitle(task.title)}</span>
        <span className="meta truncate">
          <MoodText task={task} mood={mood} session={session} />
          {mood !== "blocked" && <> · {agent?.name ?? t("tasks.noAgent")}</>}
        </span>
      </span>
      {wanted === "done" && <span className="visually-hidden">{t("tasks.unseen")}</span>}
    </button>
  );
}
