import { Check, CheckSquare, Copy, Pencil, Plus, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { LiveSession, RunView, TaskView } from "../../../shared/api.js";
import { checklistProgress } from "../../../shared/task-graph.js";
import { duration } from "../../../shared/text.js";
import { call } from "../../api.js";
import { Prose } from "../../components/Prose.js";
import { Button, Chip, cx, Input, Skeleton, STATUS_KEY, TimeAgo } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { useShownText } from "../../privacy.js";
import { runWentWrong } from "../../list-view.js";
import { useNav, useToast } from "../../state.js";
import { BriefFields, SetupFields } from "./fields.js";
import { ChangeBlocks, ChangeStat, Clip, useFollowed } from "./pieces.js";
import type { TaskActions } from "./task-actions.js";
import type { TaskForm } from "./task-form.js";
import type { ChangedFile, TaskMood, TaskTab } from "./task-state.js";

/** Files named on the overview; the rest are on Changes. */
const FILES_SHOWN = 8;
const RUNS_SHOWN = 5;

/** What was asked and what came of it: the agent's answer, the files it changed, the task itself, and who does it where. */
export function Overview({ task, form, mood, name, session, run, runs, files, filesError, filesNote, actions, onTab }: {
  task: TaskView;
  form: TaskForm;
  mood: TaskMood;
  name: string;
  session: LiveSession | null;
  run: RunView | null;
  runs: RunView[];
  files: ChangedFile[] | null;
  filesError: string | null;
  /** Why no files are listed, when it isn't that none changed. */
  filesNote: string | null;
  actions: TaskActions;
  onTab: (tab: TaskTab, focusFile?: string) => void;
}) {
  const brief = <Brief task={task} form={form} never={!run} />;
  return (
    <div className="page-body task-overview">
      <div className="task-columns">
        <div className="task-main">
          {/* Back under To do, what it should do next is what matters again. */}
          {task.status === "todo" && brief}
          {run && <Answer task={task} run={run} mood={mood} name={name} session={session} onTab={onTab} />}
          {run && <Files files={files} error={filesError} note={filesNote} live={run.live} onTab={onTab} />}
          <ChecklistSection task={task} form={form} />
          {task.status !== "todo" && brief}
        </div>
        <aside className="task-aside">
          <Setup task={task} form={form} actions={actions} />
          {runs.length > 0 && <RunList runs={runs} />}
        </aside>
      </div>
    </div>
  );
}

function Section({ title, side, children, className }: { title: ReactNode; side?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cx("task-section", className)}>
      <div className="task-section-head">
        <h2>{title}</h2>
        <span className="grow" />
        {side}
      </div>
      {children}
    </section>
  );
}

/** What the CLI said last, from its own log, so the result can be read without opening its terminal. */
function Answer({ task, run, mood, name, session, onTab }: { task: TaskView; run: RunView; mood: TaskMood; name: string; session: LiveSession | null; onTab: (tab: TaskTab) => void }) {
  const t = useT();
  const { push } = useToast();
  const shownText = useShownText();
  const working = mood === "working";
  // Asked for again each time it stops, also when it stopped before it was ever seen working.
  const answer = useFollowed(run.id, `${run.status}:${mood}:${working ? "" : (session?.quietAt ?? "")}`, () => call("tasks.answer", task.id));
  const text = answer.data?.text;
  return (
    <Section
      className="task-answer"
      title={t("tasks.answer", { name })}
      side={
        <>
          {text && (working || run.status === "stopped") && !answer.data?.fromScreen && <span className="faint">{t("tasks.answerEarlier")}</span>}
          {text && (
            <Button size="sm" variant="ghost" icon={Copy} title={t("common.copy")} onClick={() => void call("app.copyText", text).then(() => push("success", t("tasks.answerCopied")))} />
          )}
        </>
      }
    >
      {answer.data === undefined && !answer.error ? (
        <Skeleton rows={3} />
      ) : text ? (
        <Clip max={460}>
          {answer.data!.fromScreen ? (
            <>
              <p className="faint task-aside-note">{t("tasks.answerScreen")}</p>
              <pre className="pre">{shownText(text)}</pre>
            </>
          ) : (
            <Prose text={shownText(text)} />
          )}
        </Clip>
      ) : (
        <div className="task-nothing">
          <span>{working ? t("tasks.answerWorking") : t("tasks.answerNone")}</span>
          <button type="button" className="link" onClick={() => onTab("session")}>
            {run.live ? t("tasks.openSession") : t("tasks.openScreen")}
          </button>
        </div>
      )}
    </Section>
  );
}

const FILE_MARK: Record<ChangedFile["status"], string> = { added: "A", deleted: "D", renamed: "R", modified: "M" };

function Files({ files, error, note, live, onTab }: { files: ChangedFile[] | null; error: string | null; note: string | null; live: boolean; onTab: (tab: TaskTab, focusFile?: string) => void }) {
  const t = useT();
  const shownText = useShownText();
  const added = files?.reduce((sum, file) => sum + file.added, 0) ?? 0;
  const removed = files?.reduce((sum, file) => sum + file.removed, 0) ?? 0;
  const rest = (files?.length ?? 0) - FILES_SHOWN;
  return (
    <Section
      title={t("tasks.files")}
      side={
        files && files.length > 0 ? (
          <>
            <span className="change-stat">
              <span>
                {t.count("changes.files", files.length)}
                {added > 0 && <b className="add">+{added}</b>}
                {removed > 0 && <b className="del">−{removed}</b>}
              </span>
            </span>
            <Button size="sm" onClick={() => onTab("changes")}>
              {t("orch.review")}
            </Button>
          </>
        ) : undefined
      }
    >
      {error && !files ? (
        <div className="task-nothing">{shownText(error)}</div>
      ) : files === null ? (
        <Skeleton rows={2} />
      ) : files.length === 0 ? (
        <div className="task-nothing">{note ?? t(live ? "tasks.filesNoneYet" : "tasks.filesNone")}</div>
      ) : (
        <div className="task-files">
          {files.slice(0, rest === 1 ? FILES_SHOWN + 1 : FILES_SHOWN).map((file) => {
            // Inside the repository, as git names it; a home folder or a secret in a name is masked in Streamer Mode.
            const path = shownText(file.path);
            const cut = path.lastIndexOf("/") + 1;
            return (
              <button key={file.path} type="button" className="task-file" onClick={() => onTab("changes", file.path)}>
                <span className={cx("task-file-mark", file.status)}>{FILE_MARK[file.status]}</span>
                <span className="task-file-path">
                  <span className="dir">{path.slice(0, cut)}</span>
                  <span>{path.slice(cut)}</span>
                </span>
                {!file.binary && (
                  <span className="change-stat">
                    {file.added > 0 && <b className="add">+{file.added}</b>}
                    {file.removed > 0 && <b className="del">−{file.removed}</b>}
                  </span>
                )}
                <ChangeBlocks added={file.added} removed={file.removed} />
              </button>
            );
          })}
          {rest > 1 && (
            <button type="button" className="column-more" onClick={() => onTab("changes")}>
              {t("tasks.filesMore", { count: rest })}
            </button>
          )}
        </div>
      )}
    </Section>
  );
}

function ChecklistSection({ task, form }: { task: TaskView; form: TaskForm }) {
  const t = useT();
  const { fail } = useToast();
  const [draft, setDraft] = useState("");
  const items = form.fields.checklist ?? [];
  const progress = checklistProgress(items);

  const addItem = () => {
    const text = draft.trim();
    if (!text) return;
    const id = `chk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    form.set({ checklist: [...items, { id, text, done: false }] });
    setDraft("");
  };

  const toggleItem = (itemId: string, done: boolean) => {
    const inSaved = task.checklist?.some((entry) => entry.id === itemId);
    if (inSaved && !form.dirty) {
      void call("tasks.toggleChecklist", task.id, itemId, done).catch((error) => fail(error, t("tasks.saveFailed")));
    } else {
      form.set({ checklist: items.map((entry) => (entry.id === itemId ? { ...entry, done } : entry)) });
    }
  };

  const removeItem = (itemId: string) => {
    form.set({ checklist: items.filter((entry) => entry.id !== itemId) });
  };

  return (
    <Section
      title={t("tasks.checklist")}
      side={progress.total > 0 ? <Chip icon={CheckSquare} tone={progress.done === progress.total ? "ok" : undefined}>{`${progress.done}/${progress.total}`}</Chip> : undefined}
    >
      <div className="vstack" style={{ gap: 6 }}>
        {items.map((item) => (
          <div key={item.id} className={cx("task-check-item hstack", item.done && "is-done")}>
            <label className="hstack grow" style={{ gap: 8, cursor: "pointer", minWidth: 0 }}>
              <input
                type="checkbox"
                className="diff-check"
                checked={item.done}
                onChange={(event) => toggleItem(item.id, event.target.checked)}
              />
              <span className="truncate grow">{item.text}</span>
            </label>
            <Button size="sm" variant="ghost" icon={X} title={t("common.remove")} onClick={() => removeItem(item.id)} />
          </div>
        ))}
        <div className="hstack" style={{ gap: 6 }}>
          <Input
            value={draft}
            placeholder={t("tasks.checklistAdd")}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                addItem();
              }
            }}
          />
          <Button size="sm" icon={Plus} disabled={!draft.trim()} onClick={addItem}>
            {t("common.add")}
          </Button>
        </div>
      </div>
    </Section>
  );
}

/** The task as it was written: to read once it has run, to write before. */
function Brief({ task, form, never }: { task: TaskView; form: TaskForm; never: boolean }) {
  const t = useT();
  const shownText = useShownText();
  const [editing, setEditing] = useState(never);
  // Once it has run it is read more than written.
  useEffect(() => setEditing(never), [never]);
  if (never)
    return (
      <section className="task-section">
        <BriefFields form={form} />
      </section>
    );
  return (
    <Section
      title={t("tasks.brief")}
      side={
        <Button size="sm" variant="ghost" icon={editing ? Check : Pencil} onClick={() => setEditing((was) => !was)}>
          {editing ? t("tasks.editDone") : t("common.edit")}
        </Button>
      }
    >
      {editing ? (
        <BriefFields form={form} autoFocus />
      ) : (
        <Clip max={240}>
          {form.fields.body.trim() ? <Prose text={shownText(form.fields.body)} /> : <div className="task-nothing">{t("tasks.briefNone", { title: task.title })}</div>}
        </Clip>
      )}
    </Section>
  );
}

function Setup({ task, form, actions }: { task: TaskView; form: TaskForm; actions: TaskActions }) {
  const t = useT();
  return (
    <Section title={t("tasks.setup")}>
      <SetupFields form={form} task={task} />
      <div className="task-dates">
        {task.askedBy && <span>{t("tasks.askedBy", { name: task.askedBy })}</span>}
        <span>
          {t("tasks.written")} <TimeAgo iso={task.createdAt} />
          {actions.saving ? ` · ${t("common.saving")}` : ""}
        </span>
      </div>
    </Section>
  );
}

/** Its runs, newest first: each opens on its own page in Runs. */
function RunList({ runs }: { runs: RunView[] }) {
  const t = useT();
  const { go } = useNav();
  const [all, setAll] = useState(false);
  const shown = all || runs.length <= RUNS_SHOWN + 1 ? runs : runs.slice(0, RUNS_SHOWN);
  return (
    <Section title={t("runs.title")}>
      <div className="task-runs">
        {shown.map((run) => {
          const wrong = !run.live && runWentWrong(run);
          return (
            <button key={run.id} type="button" className="run-row" onClick={() => go({ view: "runs", runId: run.id, filter: "all" })}>
              <span className={`dot ${wrong ? "failed" : run.status}`} />
              <span className="vstack grow" style={{ gap: 1 }}>
                <span className="title">
                  <TimeAgo iso={run.startedAt} />
                </span>
                <span className="meta hstack" style={{ gap: 8 }}>
                  <span>{run.endedAt ? duration(run.startedAt, run.endedAt) : t("status.running")}</span>
                  <ChangeStat text={run.changes} />
                </span>
              </span>
              {wrong && <Chip tone="bad">{run.status === "exited" && !run.signal ? t("status.exit", { code: String(run.exitCode ?? "") }) : run.signal ? t("status.failed") : t(STATUS_KEY[run.status])}</Chip>}
            </button>
          );
        })}
        {shown.length < runs.length && (
          <button type="button" className="column-more" onClick={() => setAll(true)}>
            {t("tasks.showAllCount", { count: runs.length })}
          </button>
        )}
      </div>
    </Section>
  );
}
