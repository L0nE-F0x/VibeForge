import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { LiveSession, TaskView } from "../../../shared/api.js";
import { parseChanges } from "../../../shared/changes.js";
import { duration } from "../../../shared/text.js";
import { errorText, useAgents, useNow } from "../../api.js";
import { changesFor } from "../../changes-text.js";
import { writerNames } from "../../components/Occupancy.js";
import { tipProps } from "../../components/Tooltip.js";
import { cx, ShortAgo, STATUS_KEY } from "../../components/ui.js";
import { useT } from "../../i18n/index.js";
import { blockerKey, changeBlocks, taskMood, type TaskMood } from "./task-state.js";

// The small parts a task's card, its row in the list and its page share.

/** What a task is up to now. It looks again every few seconds: a CLI that never gets past its first screen turns into a question by itself. */
export function useMood(task: TaskView, session: LiveSession | null): TaskMood {
  return taskMood(task, session, useNow(5000));
}

/** One pixel for what a task is up to, as workspaces have. Its words are always beside it. */
export function MoodMark({ mood }: { mood: TaskMood }) {
  const mark = mood === "working" ? "working" : mood === "asking" ? "waiting" : mood;
  return <span className={`ws-state task-mark ${mark}`} aria-hidden />;
}

/** "Working 12m", "Went quiet 4m ago", "Ready to review", in the words its state has. */
export function MoodText({ task, mood, session, precise }: { task: TaskView; mood: TaskMood; session: LiveSession | null; precise?: boolean }) {
  const t = useT();
  const agents = useAgents().data ?? [];
  const run = task.lastRun;
  if (mood === "blocked" && task.blocker) return <>{t(blockerKey(task.blocker))}</>;
  if (mood === "queued" && task.waiting) return <>{t("turns.waitingShort", { names: writerNames(task.waiting.behind, agents) || t("turns.someone") })}</>;
  if (mood === "working")
    return (
      <>
        {t("tasks.mood.working")}
        {run && <span className="task-when">{precise ? <Ticking start={run.startedAt} /> : <ShortAgo iso={run.startedAt} />}</span>}
      </>
    );
  if (mood === "quiet")
    return (
      <span {...tipProps(t("home.live.quiet"))}>
        {t("tasks.mood.quiet")}
        <span className="task-when">
          <ShortAgo iso={session?.quietAt} />
        </span>
      </span>
    );
  if (mood === "asking") return <>{t("tasks.mood.asking")}</>;
  const label = mood === "wrong" && run ? (run.status === "exited" && !run.signal ? t("status.exit", { code: String(run.exitCode ?? "") }) : run.signal ? t("status.failed") : t(STATUS_KEY[run.status])) : mood === "ready" ? t("tasks.mood.ready") : mood === "done" ? t("tasks.col.done") : t("tasks.mood.review");
  return (
    <>
      {label}
      {run && mood !== "ready" && (
        <span className="task-when">
          <ShortAgo iso={run.endedAt ?? run.startedAt} />
        </span>
      )}
    </>
  );
}

function Ticking({ start }: { start: string }) {
  return <>{duration(start, null, useNow(1000))}</>;
}

/** "4 files +120 −8", the counts in their colours. Words the core didn't write come as they are. */
export function ChangeStat({ text }: { text: string | null | undefined }) {
  const t = useT();
  if (!text) return null;
  const parts = parseChanges(text);
  if (!parts) return <span className="truncate">{changesFor(text, t)}</span>;
  return (
    <span className="change-stat">
      {parts.map((part) =>
        part.kind === "none" ? (
          <span key="none">{t("changes.none")}</span>
        ) : part.kind === "files" ? (
          <span key="files">
            {t.count("changes.files", part.count)}
            {part.plus > 0 && <b className="add">+{part.plus}</b>}
            {part.minus > 0 && <b className="del">−{part.minus}</b>}
          </span>
        ) : (
          <span key={part.kind}>{t.count(part.kind === "commits" ? "changes.commits" : part.kind === "touched" ? "changes.touched" : "changes.newFiles", part.count)}</span>
        ),
      )}
    </span>
  );
}

/** A file's line counts as five blocks, green for added and red for removed. */
export function ChangeBlocks({ added, removed }: { added: number; removed: number }) {
  const { add, del } = changeBlocks(added, removed);
  return (
    <span className="change-blocks" aria-hidden>
      {Array.from({ length: 5 }, (_, index) => (
        <i key={index} className={index < add ? "add" : index < add + del ? "del" : undefined} />
      ))}
    </span>
  );
}

/** Long text shown to `max` pixels, with the rest a click away. */
export function Clip({ max, children }: { max: number; children: ReactNode }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current?.firstElementChild;
    if (!node) return;
    // A little over isn't worth a button that shows two more lines.
    const measure = () => setTall(node.scrollHeight > max + 60);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [max]);
  const cut = tall && !open;
  return (
    <div className={cx("clip", cut && "is-cut")}>
      <div ref={ref} className="clip-body" style={cut ? { maxHeight: max } : undefined}>
        <div>{children}</div>
      </div>
      {tall && (
        <button type="button" className="clip-more" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
          {open ? t("tasks.showLess") : t("list.showAll")}
        </button>
      )}
    </div>
  );
}

/**
 * Reads something for one thing and reads it again as it moves on. What was read stays on screen
 * until the next answer is in, and goes only with the thing it was about (`id`). On `hold` nothing is
 * read: nobody is looking at it, and it is read afresh once someone is.
 */
export function useFollowed<T>(id: string | null, stamp: string, load: () => Promise<T>, hold = false): { data: T | undefined; error: string | null; loading: boolean; reload: () => void } {
  const [state, setState] = useState<{ id: string | null; data: T | undefined; error: string | null; loading: boolean }>({ id: null, data: undefined, error: null, loading: false });
  const [again, setAgain] = useState(0);
  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    if (!id || hold) return;
    let gone = false;
    setState((prev) => (prev.id === id ? { ...prev, loading: true } : { id, data: undefined, error: null, loading: true }));
    loadRef.current().then(
      (data) => !gone && setState({ id, data, error: null, loading: false }),
      (error: unknown) => !gone && setState((prev) => ({ ...prev, error: errorText(error), loading: false })),
    );
    return () => {
      gone = true;
    };
  }, [id, stamp, again, hold]);
  const mine = id !== null && state.id === id;
  return { data: mine ? state.data : undefined, error: mine ? state.error : null, loading: id !== null && (!mine || state.loading), reload: () => setAgain((n) => n + 1) };
}
