import { Check, CheckCircle2, Clock, Copy, ExternalLink, FileDiff, FileText, FolderPlus, GitBranch, Hourglass, KanbanSquare, Link2, MessageCircleQuestion, MoreHorizontal, Pencil, Play, Square, TerminalSquare, Trash2, Undo2, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { LiveSession, RunView, TaskView } from "../../../shared/api.js";
import { setPtyInView, setTaskInView } from "../../attention.js";
import { call, useQuery, useSettings } from "../../api.js";
import { CopyApplyButton } from "../../components/CopyApply.js";
import { DiffReview } from "../../components/DiffReviewLazy.js";
import { writerNames } from "../../components/Occupancy.js";
import { Composer, RunReplay } from "../../components/Session.js";
import { useNarrowStage } from "../../components/SidePanel.js";
import { SwarmChip, SwarmStage } from "../../components/Swarm.js";
import { WaitingChip } from "../../components/TalkMenu.js";
import { estimateTermSize, LiveTerminal, type TerminalHandle } from "../../components/Terminal.js";
import { Avatar, Button, cx, MenuButton, Notice, Skeleton, Tabs } from "../../components/ui.js";
import { coreText } from "../../core-text.js";
import { useCopyPick, type CopyPick } from "../../copy-pick.js";
import { Rich } from "../../i18n/Rich.js";
import { useT } from "../../i18n/index.js";
import { mayTakeFocus } from "../../overlays.js";
import { useAction, useNav, useToast } from "../../state.js";
import { usePlace } from "../../remember.js";
import { useShownBranch, useShownPath, useShownText } from "../../privacy.js";
import { MicButton, setDictationTarget, useDictationTarget } from "../../voice.js";
import { SaveState, useAutosave } from "../Agents.js";
import { Overview } from "./Overview.js";
import { MoodMark, MoodText, useFollowed, useMood } from "./pieces.js";
import { useAllowFolder, useTaskActions, type TaskActions } from "./task-actions.js";
import { useTaskForm, type TaskForm } from "./task-form.js";
import { blockerKey, changedFiles, firstTab, isTaskTab, shownTitle, taskStage, type TaskMood, type TaskTab } from "./task-state.js";

/** The page's head and tabs, above where its terminal goes. */
export const PAGE_TOP = 58 + 41;
/** How many of a task's runs its page lists; the rest are in Runs. */
export const TASK_RUNS = 50;

/** Which tab was picked, and at which point of the task: the next run starts from its own first tab again. */
interface TabPlace {
  at: string;
  tab: TaskTab;
}
const isTabPlace = (value: unknown): value is TabPlace | null =>
  value === null || (typeof value === "object" && value !== undefined && typeof (value as TabPlace).at === "string" && isTaskTab((value as TabPlace).tab));

/**
 * One task, whole: what was asked, the CLI working on it, what came of it and what to do next.
 * Overview, Session and Changes are the same task seen three ways, and the box at the foot talks to it.
 */
export function TaskPage({ task, session, agentsById }: { task: TaskView; session: LiveSession | null; agentsById: (id: string | null) => string | null }) {
  const t = useT();
  const { go, route, replace } = useNav();
  const { push } = useToast();
  const narrow = useNarrowStage();
  const form = useTaskForm(task);
  const { fields, workspace } = form;
  // Streamer Mode: paths, branches and what the CLI wrote are masked wherever this page shows them.
  const shownPath = useShownPath();
  const shownBranch = useShownBranch();
  const shownText = useShownText();
  const fontSize = useSettings().data?.terminalFontSize ?? 13;
  const page = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const terminal = useRef<TerminalHandle>(null);
  // The card that was clicked went with the board: the keyboard and a screen reader go on from here,
  // unless the task's terminal or something else has taken the keys.
  useEffect(() => {
    if (document.activeElement === document.body && mayTakeFocus(heading.current)) heading.current?.focus({ preventScroll: true });
  }, []);
  const size = () => estimateTermSize(page.current, fontSize, PAGE_TOP);

  const mood = useMood(task, session);
  const stage = taskStage(task);
  const run = task.lastRun;
  const livePty = run?.live ? run.ptyId : null;
  const name = agentsById(run?.agentId ?? task.agentId) ?? t("tasks.theAgent");

  // ------------------------------------------------ which tab
  const at = `${stage}:${run?.id ?? ""}`;
  const [spot, setSpot] = usePlace<TabPlace | null>("task.tab", task.id, null, isTabPlace);
  // Chosen as the page opens and as a run starts or ends, then left alone: a CLI going quiet
  // doesn't take its terminal away from someone reading it.
  const opened = useRef<TabPlace | null>(null);
  if (opened.current?.at !== at) opened.current = { at, tab: firstTab(stage, mood) };
  // Waiting for you opens the exact terminal, even if the task was left on Overview.
  // Consume the request on arrival so an ordinary return still uses the remembered tab.
  const [question, setQuestion] = useState<string>();
  useLayoutEffect(() => {
    if (route.view !== "tasks" || !route.ptyId || route.taskId !== task.id) return;
    setQuestion(route.ptyId);
    replace({ view: "tasks", taskId: task.id });
  }, [route, task.id, replace]);
  const [focusFile, setFocusFile] = useState<string | null>(null);
  const preferred = spot?.at === at ? spot.tab : opened.current.tab;
  const tab = stage === "new" ? "overview" : livePty && question === livePty ? "session" : preferred;
  const show = (next: TaskTab, file?: string) => {
    setQuestion(undefined);
    setFocusFile(next === "changes" ? (file ?? null) : null);
    setSpot({ at, tab: next });
  };

  // ------------------------------------------------ in front of you
  useEffect(() => {
    setPtyInView("task", livePty);
    return () => setPtyInView("task", null);
  }, [livePty]);
  useEffect(() => {
    setTaskInView(task.id);
    return () => setTaskInView(null);
  }, [task.id]);
  // Its outcome is on this page, so a finished run counts as reviewed, as on the run's own page. Once per visit.
  const marked = useRef<string | null>(null);
  useEffect(() => {
    if (!run || run.status === "running" || marked.current === run.id) return;
    marked.current = run.id;
    if (!run.openedAt) void call("runs.markOpened", run.id, true).catch(() => undefined);
  }, [run]);

  // ------------------------------------------------ what it changed
  const owned = Boolean(task.copy && task.copyOwned);
  // Read again when the CLI stops writing or ends, and not at all while its terminal is what is on screen.
  const pulse = run ? `${run.id}:${run.status}:${session?.quietAt ?? ""}` : "";
  const changes = useFollowed(
    run ? `${task.id}:${task.copy?.path ?? run.id}` : null,
    pulse,
    async () => (owned ? call("tasks.copyDiff", task.id) : { patch: await call("runs.diff", run!.id, "own"), files: null }),
    tab === "session" && Boolean(livePty),
  );
  const pick = useCopyPick(changes.data?.files);
  const patch = changes.data?.patch;
  const files = useMemo(() => (patch === undefined ? null : changedFiles(patch)), [patch]);
  // No files can mean that there is no git to tell: that isn't the same as nothing having changed.
  const place = run?.workspaceId ?? task.workspaceId;
  const repo = useQuery(files?.length === 0 && !owned && place ? `branches:${place}` : null, ["workspaces"], () => call("workspaces.branches", place!));
  const filesNote = files?.length ? null : repo.data && !repo.data.repo ? t("run.notRepo", { path: shownPath(run?.cwd ?? "") }) : shownText(patch?.match(/^# (.+)$/m)?.[1] ?? "") || null;

  const cancelSave = useRef<() => void>(() => undefined);
  const actions = useTaskActions({
    task,
    name,
    form,
    size,
    pick,
    reloadChanges: changes.reload,
    onStarted: () => setSpot(null),
    // Its terminal comes forward, where the words arrive and the answer is written.
    onSaid: () => show("session"),
    beforeDelete: () => cancelSave.current(),
  });
  cancelSave.current = useAutosave(fields, form.dirty, !form.restored && !actions.saving && !actions.executing && Boolean(fields.title.trim()), () => void actions.save());
  const runs = useQuery(`runs:task:${task.id}`, ["runs"], () => call("runs.list", { taskId: task.id, limit: TASK_RUNS }));

  const [toggleQueueOnDeps, queueingDeps] = useAction(async (on: boolean) => {
    if (on && form.dirty) await call("tasks.save", { id: task.id, ...form.input() });
    const res = await call("tasks.setQueuedOnDeps", task.id, on, size());
    if ("ptyId" in res) setSpot(null);
    else if ("queued" in res) push("info", t("turns.queued", { names: res.behind.join(", ") }), t("turns.queuedBody"));
  }, t("tasks.executeFailed"));
  const [duplicateTask] = useAction(async () => {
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

  const canApply = owned && !livePty && Boolean(task.copy);
  const branch = task.copy?.branch;
  return (
    <div className={cx("main task-page", `mood-${mood}`)} ref={page}>
      <div className="page-head">
        {run || task.agentId ? <Avatar name={name} /> : <KanbanSquare size={17} className="accent-text" />}
        <div className="vstack grow task-titles" style={{ gap: 1 }}>
          <h1 className="truncate" title={task.title} ref={heading} tabIndex={-1}>
            {shownTitle(fields.title.trim() || task.title)}
          </h1>
          <div className="sub task-facts">
            <span className={cx("task-mood", mood)}>
              <MoodMark mood={mood} />
              <span>
                <MoodText task={task} mood={mood} session={session} precise />
              </span>
            </span>
            {/* What is missing is said once, by the state before it. */}
            {task.blocker !== "missing-agent" && <span>{agentsById(task.agentId) ?? t("tasks.noAgent")}</span>}
            {task.blocker !== "missing-workspace" && <span>{workspace?.name ?? t("tasks.noWorkspace")}</span>}
            {branch && (
              <span className="branch" title={shownBranch(branch)}>
                <GitBranch size={11} /> {shownBranch(branch)}
              </span>
            )}
          </div>
        </div>
        {form.dirty && <SaveState dirty saving={actions.saving} />}
        {livePty && <SwarmChip ptyId={livePty} />}
        {livePty && <WaitingChip ptyId={livePty} focusBack={() => (terminal.current ?? heading.current)?.focus()} />}
        <HeadActions
          task={task}
          form={form}
          live={Boolean(livePty)}
          canApply={canApply}
          nothingToApply={Boolean(changes.data && changes.data.files?.length === 0)}
          pick={pick}
          actions={actions}
          narrow={narrow}
          queueingDeps={queueingDeps}
          onQueueOnDeps={(on) => void toggleQueueOnDeps(on)}
        />
        <MenuButton
          size="sm"
          variant="ghost"
          icon={MoreHorizontal}
          title={t("tasks.more")}
          items={[
            ...(run && !livePty && task.status !== "todo"
              ? [
                  { label: t("tasks.runAgain"), icon: Play, disabled: (Boolean(task.blocker) && !form.dirty) || Boolean(task.waiting), onSelect: () => void actions.execute() },
                  { label: t("tasks.backToTodo"), icon: Undo2, onSelect: () => void actions.setStatus("todo") },
                ]
              : []),
            ...(task.status === "todo" && run && !livePty ? [{ label: t("tasks.markDone"), icon: CheckCircle2, onSelect: () => void actions.setStatus("done") }] : []),
            { label: t("common.duplicate"), icon: Copy, onSelect: () => void duplicateTask() },
            ...(run ? [{ label: t("tasks.openRun"), icon: ExternalLink, onSelect: () => go({ view: "runs", runId: run.id, filter: "all" }) }] : []),
            ...(canApply ? [{ label: t("tasks.discardCopy"), icon: Trash2, disabled: actions.discarding, onSelect: () => void actions.discardCopy() }] : []),
            ...(run ? ["sep" as const] : []),
            { label: t("tasks.delete"), icon: Trash2, danger: true, onSelect: () => void actions.remove() },
          ]}
        />
      </div>
      {stage !== "new" && (
        <Tabs
          value={tab}
          onChange={show}
          tabs={[
            { value: "overview", label: t("tasks.tab.overview"), icon: FileText },
            { value: "session", label: livePty ? t("run.tab.live") : t("run.tab.screen"), icon: TerminalSquare },
            { value: "changes", label: t("run.tab.changes"), icon: FileDiff, badge: files?.length ? <span className="tab-count">{files.length}</span> : undefined },
          ]}
        />
      )}
      <Notes
        task={task}
        form={form}
        live={Boolean(livePty)}
        mood={mood}
        tab={tab}
        actions={actions}
        onSession={() => show("session")}
        queueingDeps={queueingDeps}
        onQueueOnDeps={(on) => void toggleQueueOnDeps(on)}
      />
      {tab === "overview" && (
        <Overview task={task} form={form} mood={mood} name={name} session={session} run={run} runs={runs.data ?? []} files={files} filesError={changes.error} filesNote={filesNote} actions={actions} onTab={show} />
      )}
      {tab === "session" && run && (livePty ? <LiveSessionTab key={livePty} terminal={terminal} ptyId={livePty} label={shownTitle(task.title)} agentId={task.agentId} /> : <div className="session task-screen"><RunReplay runId={run.id} /></div>)}
      {tab === "changes" && run && (
        <ChangesTab
          task={task}
          run={run}
          patch={changes.data?.patch}
          error={changes.error}
          pick={owned && !livePty ? pick : null}
          live={Boolean(livePty)}
          workspace={workspace?.name ?? ""}
          ptyId={livePty}
          focusFile={focusFile}
          onContinueWithNotes={(formatted) => actions.say(formatted)}
        />
      )}
      {run && !(tab === "session" && livePty) && (
        <Composer
          key={task.id}
          placeholder={livePty ? t("tasks.say.live", { name }) : t("tasks.say.ended", { name })}
          onSend={async (text) => Boolean(await actions.say(text))}
          busy={actions.saying}
          canSendEmpty={!livePty}
          quietEmpty
          sendLabel={livePty ? t("common.send") : t("common.continue")}
          voiceLabel={shownTitle(task.title)}
          voiceAgent={task.agentId}
          keepKey={`task:say:${task.id}`}
        />
      )}
    </div>
  );
}

/** The one step that usually comes next, and what else can be done now. */
function HeadActions({ task, form, live, canApply, nothingToApply, pick, actions, narrow, queueingDeps, onQueueOnDeps }: {
  task: TaskView;
  form: TaskForm;
  live: boolean;
  canApply: boolean;
  nothingToApply: boolean;
  pick: CopyPick;
  actions: TaskActions;
  narrow: boolean;
  queueingDeps: boolean;
  onQueueOnDeps: (on: boolean) => void;
}) {
  const t = useT();
  if (live)
    return (
      <Button size="sm" icon={Square} busy={actions.stopping} tip={t("tasks.stopTip")} onClick={() => void actions.stop()}>
        {t("tasks.stop")}
      </Button>
    );
  // Whatever column the task is in: its copy's changes wait for this and nothing else brings them in.
  const apply = canApply && (
    <CopyApplyButton
      pick={pick}
      workspace={form.workspace?.name ?? ""}
      tip={nothingToApply ? t("tasks.applyEmptyTip") : t("tasks.applyTip")}
      busy={actions.applying}
      quiet={task.status === "todo"}
      onApply={() => void actions.applyCopy()}
    />
  );
  if (task.status === "todo") {
    const depBlocked = Boolean(task.depBlocked?.pendingIds.length);
    return (
      <>
        {apply}
        {depBlocked && (
          <Button
            size="sm"
            variant={task.queuedOnDeps ? "ghost" : "primary"}
            icon={task.queuedOnDeps ? X : Clock}
            busy={queueingDeps}
            disabled={Boolean(task.blocker) && !form.dirty}
            onClick={() => onQueueOnDeps(!task.queuedOnDeps)}
          >
            {task.queuedOnDeps ? t("tasks.cancelAutoStart") : t("tasks.autoStartDeps")}
          </Button>
        )}
        <Button size="sm" variant={depBlocked ? undefined : "primary"} icon={Play} busy={actions.executing} disabled={(Boolean(task.blocker) && !form.dirty) || Boolean(task.waiting)} onClick={() => void actions.execute()}>
          {task.runIds.length ? t("tasks.runAgain") : t("tasks.execute")}
        </Button>
      </>
    );
  }
  return (
    <>
      {apply}
      {task.status === "review" && (
        <Button size="sm" variant={canApply ? undefined : "primary"} icon={CheckCircle2} busy={actions.movingTo} tip={narrow && canApply ? t("tasks.markDone") : undefined} onClick={() => void actions.setStatus("done")}>
          {narrow && canApply ? null : t("tasks.markDone")}
        </Button>
      )}
    </>
  );
}

/** What stands in the way or needs a decision, in one place over every tab. Nothing when nothing does. */
function Notes({ task, form, live, mood, tab, actions, onSession, queueingDeps, onQueueOnDeps }: {
  task: TaskView;
  form: ReturnType<typeof useTaskForm>;
  live: boolean;
  mood: TaskMood;
  tab: TaskTab;
  actions: TaskActions;
  onSession: () => void;
  queueingDeps: boolean;
  onQueueOnDeps: (on: boolean) => void;
}) {
  const t = useT();
  const { go } = useNav();
  const shownPath = useShownPath();
  const shownText = useShownText();
  const { agents, agent, workspace, outside } = form;
  const [allow, allowing] = useAllowFolder(form);
  const notes = [
    form.restored && (
      <Notice key="restored" tone="warn" icon={Pencil}>
        <div className="hstack wrap">
          <span className="grow">{t("tasks.restoredNote")}</span>
          <Button size="sm" icon={Check} busy={actions.saving} disabled={!form.fields.title.trim()} onClick={() => void actions.save()}>
            {t("common.save")}
          </Button>
          <Button size="sm" variant="ghost" icon={Undo2} onClick={form.discard}>
            {t("common.discard")}
          </Button>
        </div>
      </Notice>
    ),
    mood === "asking" && tab !== "session" && (
      <Notice key="asking" tone="accent" icon={MessageCircleQuestion}>
        <div className="hstack wrap">
          <span className="grow">{t("tasks.askingNote")}</span>
          <Button size="sm" icon={TerminalSquare} onClick={onSession}>
            {t("tasks.openSession")}
          </Button>
        </div>
      </Notice>
    ),
    mood === "quiet" && tab !== "session" && (
      <Notice key="quiet" tone="accent" icon={CheckCircle2}>
        <div className="hstack wrap">
          <span className="grow">{task.copy ? t("tasks.quietCopyNote") : t("tasks.quietNote")}</span>
          <Button size="sm" icon={Square} busy={actions.stopping} onClick={() => void actions.stop()}>
            {t("tasks.stopReview")}
          </Button>
        </div>
      </Notice>
    ),
    task.depBlocked && !live && task.status === "todo" && (
      <Notice key="dep-blocked" tone={task.queuedOnDeps ? "accent" : "warn"} icon={task.queuedOnDeps ? Clock : Link2}>
        <div className="hstack wrap" style={{ gap: 8 }}>
          <span className="grow">
            {task.queuedOnDeps
              ? t("tasks.queuedOnDepsNote", { names: task.depBlocked.pendingTitles.join(", ") })
              : t("tasks.blockedByNote", { names: task.depBlocked.pendingTitles.join(", ") })}
          </span>
          {task.depBlocked.pendingIds.slice(0, 3).map((depId, idx) => (
            <button key={depId} type="button" className="link" onClick={() => go({ view: "tasks", taskId: depId })}>
              {shownTitle(task.depBlocked!.pendingTitles[idx] ?? depId)}
            </button>
          ))}
          <Button
            size="sm"
            variant={task.queuedOnDeps ? "ghost" : "primary"}
            icon={task.queuedOnDeps ? X : Clock}
            busy={queueingDeps}
            disabled={Boolean(task.blocker) && !form.dirty}
            onClick={() => onQueueOnDeps(!task.queuedOnDeps)}
          >
            {task.queuedOnDeps ? t("tasks.cancelAutoStart") : t("tasks.autoStartDeps")}
          </Button>
        </div>
      </Notice>
    ),
    task.waiting && !live && (
      <Notice key="waiting" tone="accent" icon={Hourglass}>
        <div className="vstack" style={{ gap: 8 }}>
          <span>{t("turns.waitingNote", { names: writerNames(task.waiting.behind, agents) || t("turns.someone"), workspace: workspace?.name ?? "" })}</span>
          <div className="hstack wrap">
            {!task.isolated && (
              <Button size="sm" variant="primary" icon={GitBranch} busy={actions.executing} tip={t("turns.inCopyTip")} onClick={() => void actions.execute(true, true)}>
                {t("turns.inCopy")}
              </Button>
            )}
            <Button size="sm" icon={Play} busy={actions.executing} tip={t("turns.anywayTip")} onClick={() => void actions.execute(true)}>
              {t("turns.anyway")}
            </Button>
            <Button size="sm" variant="ghost" icon={X} onClick={() => void actions.stopWaiting()}>
              {t("turns.stopWaiting")}
            </Button>
          </div>
        </div>
      </Notice>
    ),
    !task.waiting && !live && task.status === "todo" && !task.isolated && task.writers.length > 0 && (
      <Notice key="writers" icon={Hourglass}>
        {t(task.writers.some((writer) => writer.busy) ? "turns.busyHere" : "turns.idleHere", { names: writerNames(task.writers, agents) })}
      </Notice>
    ),
    task.blocker && !live && task.status !== "running" && (
      <Notice key="blocker" tone="warn">
        <div className="hstack wrap">
          <span className="grow">{t("tasks.blockerNote", { blocker: t(blockerKey(task.blocker)) })}</span>
          {task.blocker === "outside-places" && outside && agent && workspace && (
            <Button size="sm" icon={FolderPlus} busy={allowing} onClick={() => void allow()}>
              {t("tasks.allow", { agent: agent.name, workspace: workspace.name })}
            </Button>
          )}
        </div>
      </Notice>
    ),
    task.lastRun?.error && !live && task.status === "review" && (
      <Notice key="error" tone={task.lastRun.status === "failed" ? "bad" : "warn"}>
        {shownText(coreText(task.lastRun.error))}
      </Notice>
    ),
    task.copy && !task.copyOwned && (
      <Notice key="untrusted" tone="warn" icon={GitBranch}>
        <div className="hstack wrap">
          <span className="grow">
            <Rich text={t("tasks.copyUntrusted", { path: shownPath(task.copy.path) })} />
          </span>
          {!live && (
            <Button size="sm" variant="ghost" icon={X} busy={actions.discarding} onClick={() => void actions.discardCopy()}>
              {t("tasks.forgetCopy")}
            </Button>
          )}
        </div>
      </Notice>
    ),
  ].filter(Boolean);
  return notes.length ? <div className="task-notes">{notes}</div> : null;
}

/** The task's CLI, the whole height of the page: typed into, dictated into, with its sub-agents around it. */
function LiveSessionTab({ terminal, ptyId, label, agentId }: { terminal: RefObject<TerminalHandle | null>; ptyId: string; label: string; agentId: string | null }) {
  const root = useRef<HTMLDivElement>(null);
  const voice = useDictationTarget(() => ({
    label,
    element: () => root.current,
    insert: (words) => {
      terminal.current?.paste(words);
      terminal.current?.focus();
    },
    agentId: () => agentId,
    ptyId: () => ptyId,
  }));
  const claim = useCallback(() => setDictationTarget(voice.target), [voice.target]);
  return (
    <div className="session task-session" ref={root} onFocusCapture={claim}>
      <SwarmStage ptyId={ptyId}>
        <LiveTerminal ref={terminal} ptyId={ptyId} autoFocus />
      </SwarmStage>
      <span className="task-mic">
        <MicButton size="sm" target={voice.target} />
      </span>
    </div>
  );
}

function ChangesTab({ task, run, patch, error, pick, live, workspace, ptyId, focusFile, onContinueWithNotes }: {
  task: TaskView;
  run: RunView;
  patch: string | undefined;
  error: string | null;
  /** Which files Apply brings in; null while there is nothing to apply yet, or no copy. */
  pick: CopyPick | null;
  live: boolean;
  workspace: string;
  ptyId: string | null;
  focusFile: string | null;
  onContinueWithNotes: (formatted: string) => Promise<boolean | undefined>;
}) {
  const t = useT();
  const shownPath = useShownPath();
  const shownBranch = useShownBranch();
  return (
    <div className="page-body vstack task-changes" style={{ gap: 12 }}>
      {live ? (
        <span className="faint">{t(task.copy ? "tasks.changesLiveCopy" : "tasks.changesLive")}</span>
      ) : (
        task.copy && task.copyOwned && (
          <span className="faint">
            <Rich text={t("tasks.copyNote", { branch: shownBranch(task.copy.branch), workspace: workspace || shownPath(task.copy.repo) })} />
          </span>
        )
      )}
      {error && <Notice tone="bad">{error}</Notice>}
      {patch === undefined ? (
        !error && <Skeleton rows={5} />
      ) : (
        <DiffReview
          text={patch}
          reviewKey={`task:${task.id}`}
          workspaceId={task.workspaceId}
          folder={task.copy?.path ?? run.cwd}
          selection={pick?.selection}
          preferredPtyId={ptyId}
          focusFile={focusFile}
          onContinueWithNotes={onContinueWithNotes}
        />
      )}
    </div>
  );
}
