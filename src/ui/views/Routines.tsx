import { AlertTriangle, CalendarClock, ChevronDown, ChevronRight, Copy, FileDiff, GitBranch, GitMerge, History, Hourglass, MessageCircleQuestion, Pause, Pencil, Play, Plus, Power, RotateCcw, Save, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { Agent, AgyOrchestratorConfig, CopyReview, RoutineInput, RoutineView, Schedule, SchedulePreview } from "../../shared/api.js";
import { sameAgyOrchestrator } from "../../shared/launch-options.js";
import { fireTime } from "../../shared/text.js";
import { call, useAgents, useAppInfo, useEngines, useRoutines } from "../api.js";
import { applyToast } from "../apply-note.js";
import { CopyApplyButton } from "../components/CopyApply.js";
import { DiffReview } from "../components/DiffReviewLazy.js";
import { LaunchOptionsFields } from "../components/LaunchOptionsFields.js";
import { useCopyPick } from "../copy-pick.js";
import { forgetDraft, readDraft, seedDraft, useDraftEdits, type EditRules } from "../drafts.js";
import { Welcome, WelcomeList, WelcomeRow } from "../components/Welcome.js";
import { Avatar, Button, Chip, Field, Input, Notice, PageSub, runOutcome, SecretNote, Segmented, Select, Sheet, Spinner, StatusChip, TextArea, TimeAgo, Toggle } from "../components/ui.js";
import { useNarrowStage, ViewTitle } from "../components/SidePanel.js";
import { maskBranch, maskSecrets, usePrivacy, useShownPath } from "../privacy.js";
import { Rich } from "../i18n/Rich.js";
import { activeFilterLabels, ListBar, NoMatch, PickMark, useList, type ListLabels, type ListRules } from "../components/ListTools.js";
import { matchesQuery, nameOrder, runWentWrong, timeOf, type ListSpec } from "../list-view.js";
import { deleteEach, useAction, useConfirm, useDeleted, useDeletedMany, useNav, useToast, type Route } from "../state.js";
import { RestoredNote, useSaveShortcut } from "./Agents.js";
import { useT, type Key, type Translator } from "../i18n/index.js";
import { coreText } from "../core-text.js";
import { writerNames } from "../components/Occupancy.js";
import { LoadFailed, UnreadableFiles, useUnreadableOf } from "../components/LoadState.js";
import { changesFor } from "../changes-text.js";
import { scheduleText } from "../schedule-text.js";
import { isShortcut, shortcutKeys } from "../shortcuts.js";

const CRON_PRESETS: Array<{ label: Key; expr: string }> = [
  { label: "routines.preset.weekdays", expr: "0 9 * * 1-5" },
  { label: "routines.preset.daily", expr: "0 18 * * *" },
  { label: "routines.preset.hourly", expr: "0 * * * *" },
  { label: "routines.preset.mondays", expr: "0 10 * * 1" },
];

const NEW_ROUTINE_DRAFT = "routine:new";
/** Routines to start from when there are none. None of them changes a file. */
const IDEAS = [
  { id: "morning", expr: "0 9 * * 1-5" },
  { id: "deps", expr: "0 10 * * 1" },
  { id: "tests", expr: "0 18 * * *" },
] as const;
type RoutineIdea = (typeof IDEAS)[number];

/** A new routine's form before anything is written in it. */
const blankRoutine = (agents: Agent[]) => ({
  name: "",
  agentId: agents.find((agent) => agent.allowRoutines)?.id ?? agents[0]?.id ?? "",
  cwd: "",
  schedule: { kind: "cron", expr: "0 9 * * 1-5" } as Schedule,
  prompt: "",
  notify: true,
  enabled: true,
  // A new routine gets 2 hours; a saved one keeps its own, none included.
  timeoutMinutes: 120 as number | null,
  isolated: false,
  shareCheckout: false,
  engine: "",
  model: "",
  effort: "",
  cliMode: "",
  agyOrchestrator: null as AgyOrchestratorConfig | null,
});

/** Whether an unsaved new routine holds anything the person wrote: more than an idea left as it was. */
function ownRoutineDraft(t: Translator): boolean {
  const draft = readDraft<{ name?: string; prompt?: string }>(NEW_ROUTINE_DRAFT);
  if (!draft || !`${draft.name ?? ""}${draft.prompt ?? ""}`.trim()) return false;
  return !IDEAS.some(({ id }) => draft.name === t(`welcome.routines.idea.${id}.name`) && draft.prompt === t(`welcome.routines.idea.${id}.prompt`));
}

type RoutineFilter = "on" | "paused" | "running" | "failing" | "problem";
type RoutineSort = "name" | "next" | "last" | "agent";
const ROUTINE_LIST: ListSpec<RoutineFilter, RoutineSort> = {
  key: "routines",
  filters: ["on", "paused", "running", "failing", "problem"],
  sorts: ["name", "next", "last", "agent"],
  defaultSort: "name",
};

export function RoutinesView({ route }: { route: Extract<Route, { view: "routines" }> }) {
  const t = useT();
  const { go, replace } = useNav();
  const narrow = useNarrowStage();
  const { active: privateMode } = usePrivacy();
  const shownPath = useShownPath();
  const { push } = useToast();
  const deleted = useDeleted();
  const deletedMany = useDeletedMany();
  const confirm = useConfirm();
  const routines = useRoutines();
  const home = useAppInfo().data?.home ?? "";
  const unreadableFiles = useUnreadableOf("routine").length;
  const agents = useAgents().data ?? [];
  const [editing, setEditing] = useState<RoutineView | "new" | null>(null);
  const [reviewingCopy, setReviewingCopy] = useState<RoutineView | null>(null);
  const [busyCopy, setBusyCopy] = useState<string | null>(null);
  const list = routines.data ?? [];

  // Routines being started: Run now (and Start anyway) wait until the first click has gone through,
  // so a double click doesn't start the same routine twice.
  const [starting, setStarting] = useState<ReadonlySet<string>>(() => new Set());
  const [runNow] = useAction(async (routine: RoutineView, now: boolean = false) => {
    setStarting((prev) => new Set(prev).add(routine.id));
    const result = await call("routines.runNow", routine.id, undefined, now).finally(() =>
      setStarting((prev) => {
        const next = new Set(prev);
        next.delete(routine.id);
        return next;
      }),
    );
    if ("queued" in result) push("info", t("turns.queued", { names: result.behind.join(", ") }), t("turns.queuedBody"));
    else push("success", t("routines.started", { name: routine.name }), t("routines.startedBody"));
    return result;
  }, t("routines.runFailed"));
  const [stopWaiting] = useAction(async (routine: RoutineView) => call("routines.cancelWait", routine.id), t("routines.changeFailed"));
  const [toggle] = useAction(async (routine: RoutineView, enabled: boolean) => call("routines.setEnabled", routine.id, enabled), t("routines.changeFailed"));
  const [remove] = useAction(async (routine: RoutineView) => {
    // Deleting is undone from the toast. A running one asks first: stopping its run can't be undone.
    if (routine.stillRunning) {
      const ok = await confirm({
        title: t("common.deleteNamed", { name: routine.name }),
        body: t("routines.deleteRunningBody"),
        confirm: t("common.stopAndDelete"),
        danger: true,
      });
      if (!ok) return;
    }
    deleted(t("routines.deleted", { name: routine.name }), await call("routines.delete", routine.id));
  }, t("routines.deleteFailed"));
  const [applyCopy] = useAction(async (routine: RoutineView) => {
    setBusyCopy(`apply:${routine.id}`);
    try {
      const result = await call("routines.applyCopy", routine.id);
      const toast = applyToast(t, result, routine.workspaceName ?? shownPath(routine.copy?.repo ?? ""), home, privateMode);
      push(toast.tone, toast.title, toast.body);
    } finally {
      setBusyCopy(null);
    }
  }, t("tasks.applyFailed"));
  const [discardCopy] = useAction(async (routine: RoutineView) => {
    setBusyCopy(`discard:${routine.id}`);
    try {
      const result = await call("routines.discardCopy", routine.id);
      deleted(t("tasks.copyDiscarded", { title: routine.name }), result);
    } finally {
      setBusyCopy(null);
    }
  }, t("tasks.discardFailed"));

  // ------------------------------------------------ search, filter, sort, select
  const collator = nameOrder(t.language);
  // Paused ones, and ones with nothing due, go after the ones that will run.
  const nextAt = (routine: RoutineView) => (routine.enabled && routine.nextFires[0] ? timeOf(routine.nextFires[0]) : Number.POSITIVE_INFINITY);
  const rules: ListRules<RoutineView, RoutineFilter, RoutineSort> = {
    test: (filter, routine) => {
      if (filter === "on") return routine.enabled;
      if (filter === "paused") return !routine.enabled;
      if (filter === "running") return routine.stillRunning;
      if (filter === "failing") return routine.failing;
      return routine.issues.length > 0 || Boolean(routine.lastMissedAt) || routine.needsInput;
    },
    search: (query, routine) => matchesQuery(query, routine.name, routine.agentName, routine.prompt, scheduleText(routine.schedule, t, routine.description)),
    compare: (sort, a, b) => {
      if (sort === "next") return nextAt(a) - nextAt(b) || collator.compare(a.name, b.name);
      if (sort === "last") return timeOf(b.lastRun?.startedAt) - timeOf(a.lastRun?.startedAt) || collator.compare(a.name, b.name);
      if (sort === "agent") return collator.compare(a.agentName ?? "", b.agentName ?? "") || collator.compare(a.name, b.name);
      return collator.compare(a.name, b.name);
    },
  };
  const view = useList(ROUTINE_LIST, list, rules, (routine) => routine.id);
  const { selection } = view;
  const picked = selection.picked;
  // The one open stays open while a search or filter leaves it out of the list, as in the other views.
  const current = list.find((item) => item.id === route.routineId);
  // A link from Home can point outside the saved filter. Reveal the target once, without
  // clearing a search as the user types or undoing a filter applied inside this view.
  const [reveal, setReveal] = useState(route.routineId);
  useEffect(() => setReveal(route.routineId), [route.routineId]);
  useEffect(() => {
    if (!reveal || !routines.loaded) return;
    if (list.some((item) => item.id === reveal) && !view.shown.some((item) => item.id === reveal)) view.clear();
    setReveal(undefined);
  }, [reveal, routines.loaded, list, view]);
  const target = current?.id === route.routineId ? current?.id : undefined;
  useEffect(() => {
    if (target) document.getElementById(`routine-${target}`)?.scrollIntoView({ block: narrow ? "start" : "nearest" });
  }, [target, narrow]);
  const labels: ListLabels<RoutineFilter, RoutineSort> = {
    filters: { on: t("routines.filter.on"), paused: t("routines.paused"), running: t("routines.running"), failing: t("routines.filter.failing"), problem: t("routines.filter.problem") },
    sorts: { name: t("list.sort.name"), next: t("routines.sort.next"), last: t("routines.sort.last"), agent: t("list.sort.agent") },
    sortChips: { name: t("list.sortShort.name"), next: t("routines.sortShort.next"), last: t("routines.sortShort.last"), agent: t("list.sortShort.agent") },
  };
  const [setPicked, switching] = useAction(async (enabled: boolean) => {
    for (const routine of picked) if (routine.enabled !== enabled) await call("routines.setEnabled", routine.id, enabled);
    selection.setSelecting(false);
  }, t("routines.changeFailed"));
  const [deletePicked, deleting] = useAction(async () => {
    if (!picked.length) return;
    // Deleting is undone from the toast. A running one asks first: stopping its run can't be undone.
    const running = picked.filter((routine) => routine.stillRunning).length;
    if (running) {
      const one = picked.length === 1;
      const ok = await confirm({
        title: one ? t("common.deleteNamed", { name: picked[0].name }) : t.count("routines.deleteManyTitle", picked.length),
        body: one ? t("routines.deleteRunningBody") : t.count("list.deleteLiveBody", running),
        confirm: t("common.stopAndDelete"),
        danger: true,
      });
      if (!ok) return;
    }
    const { gone, deleted: undo, error } = await deleteEach(picked, (routine) => call("routines.delete", routine.id));
    if (gone.length === 1) deleted(t("routines.deleted", { name: gone[0].name }), undo[0]);
    else deletedMany(t.count("routines.deletedMany", gone.length), undo);
    if (error) throw error;
    selection.setSelecting(false);
  }, t("routines.deleteFailed"));

  const startNew = () => {
    // An idea looked at and left as it was isn't a draft worth coming back to.
    if (!ownRoutineDraft(t)) forgetDraft(NEW_ROUTINE_DRAFT);
    setEditing("new");
  };
  const startFrom = (idea: RoutineIdea) => {
    seedDraft(NEW_ROUTINE_DRAFT, {
      ...blankRoutine(agents),
      name: t(`welcome.routines.idea.${idea.id}.name`),
      prompt: t(`welcome.routines.idea.${idea.id}.prompt`),
      schedule: { kind: "cron", expr: idea.expr } as Schedule,
    });
    setEditing("new");
  };
  const duplicateRoutine = (source: RoutineView) => {
    seedDraft(NEW_ROUTINE_DRAFT, {
      ...routineFields(source, blankRoutine(agents)),
      name: t("common.copyName", { name: source.name }),
      enabled: false,
    });
    setEditing("new");
  };
  const none = routines.loaded && !routines.error && !unreadableFiles && list.length === 0;
  // Beside the list, until one is picked. In a narrow window the list has the whole width and says the same.
  const beside = view.shown.length > 0 && !narrow && !selection.selecting && !current;
  const welcome = <RoutinesWelcome routines={list} agents={agents} onNew={startNew} onIdea={startFrom} />;

  const details = (routine: RoutineView) => (
    <aside key={routine.id} className="routine-detail card" aria-label={routine.name}>
      <div className="hstack">
        <h2 className="grow">{routine.name}</h2>
        <Button size="sm" variant="ghost" icon={Trash2} onClick={() => void remove(routine)} tip={t("routines.delete")} />
      </div>
      <div className="routine-info">
        <span>{routine.agentName ?? t("routines.missingAgent")}{routine.workspaceName && ` · ${routine.workspaceName}`}</span>
        <span className="hstack wrap">
          <CalendarClock size={14} className="accent-text" />
          {scheduleText(routine.schedule, t, routine.description)}
          {!routine.enabled && <Chip>{t("routines.paused")}</Chip>}
        </span>
        {routine.enabled && routine.nextFires.length > 0 && (
          <span className="faint">{t("routines.nextList", { times: routine.nextFires.slice(0, 2).map((when) => fireTime(when, t.language)).join(" · ") })}</span>
        )}
      </div>
      <div className="hstack wrap">
        <Button size="sm" icon={Pencil} onClick={() => setEditing(routine)}>{t("common.edit")}</Button>
        <Button size="sm" variant="ghost" icon={Copy} onClick={() => duplicateRoutine(routine)}>{t("common.duplicate")}</Button>
        {routine.lastRun && (
          <Button size="sm" icon={History} onClick={() => go({ view: "runs", runId: routine.lastRun!.id, filter: "all" })}>
            {t("routines.lastRun")}
          </Button>
        )}
        <Button size="sm" icon={Play} busy={starting.has(routine.id)} disabled={starting.has(routine.id) || routine.stillRunning || Boolean(routine.waiting)} onClick={() => void runNow(routine)}>
          {t("routines.runNow")}
        </Button>
      </div>
      {routine.needsInput && routine.lastRun && (
        <div style={{ marginTop: 10 }}>
          <Notice tone="warn" icon={MessageCircleQuestion}>
            <div className="hstack wrap">
              <span className="grow">{t("routines.questionNote")}</span>
              <Button size="sm" variant="primary" onClick={() => go({ view: "runs", runId: routine.lastRun!.id, filter: "live" })}>
                {t("routines.answerQuestion")}
              </Button>
            </div>
          </Notice>
        </div>
      )}
      {routine.stillRunning && routine.skippedSlots && routine.skippedSlots.runId === routine.lastRun?.id && (
        <div style={{ marginTop: 10 }}>
          <Notice tone="warn" icon={Hourglass}>
            {t.count("routines.skippedNote", routine.skippedSlots.count)}
          </Notice>
        </div>
      )}
      {routine.copy && !routine.copyOwned && (
        <div style={{ marginTop: 10 }}>
          <Notice tone="warn" icon={GitBranch}>
            <div className="hstack wrap">
              <span className="grow">
                <Rich text={t("routines.copyUntrusted", { path: shownPath(routine.copy.path) })} />
              </span>
              {!routine.stillRunning && (
                <Button size="sm" variant="ghost" icon={X} busy={busyCopy === `discard:${routine.id}`} onClick={() => void discardCopy(routine)}>
                  {t("tasks.forgetCopy")}
                </Button>
              )}
            </div>
          </Notice>
        </div>
      )}
      {routine.copy && routine.copyOwned && (
        <div style={{ marginTop: 10 }} data-viby-off-limits>
          <Notice tone="accent" icon={GitBranch}>
            <div className="hstack wrap">
              <span className="grow">
                <Rich text={t("tasks.copyNote", { branch: privateMode ? maskBranch(routine.copy.branch) : routine.copy.branch, workspace: routine.workspaceName ?? shownPath(routine.copy.repo) })} />
              </span>
              {!routine.stillRunning && (
                <>
                  <Button size="sm" icon={FileDiff} onClick={() => setReviewingCopy(routine)}>
                    {t("orch.review")}
                  </Button>
                  <Button size="sm" variant="primary" icon={GitMerge} busy={busyCopy === `apply:${routine.id}`} tip={t("tasks.applyTip")} onClick={() => void applyCopy(routine)}>
                    {t("tasks.apply", { workspace: routine.workspaceName ?? shownPath(routine.copy.repo) })}
                  </Button>
                  <Button size="sm" variant="ghost" icon={Trash2} busy={busyCopy === `discard:${routine.id}`} onClick={() => void discardCopy(routine)}>
                    {t("tasks.discardCopy")}
                  </Button>
                </>
              )}
            </div>
          </Notice>
        </div>
      )}
      {routine.waiting && (
        <div style={{ marginTop: 10 }}>
          <Notice tone="accent" icon={Hourglass}>
            <div className="hstack wrap">
              <span className="grow">{t("turns.routineWaiting", { names: writerNames(routine.waiting.behind, agents) || t("turns.someone") })}</span>
              <Button size="sm" icon={Play} tip={t("turns.anywayTip")} busy={starting.has(routine.id)} disabled={starting.has(routine.id)} onClick={() => void runNow(routine, true)}>
                {t("turns.anyway")}
              </Button>
              <Button size="sm" variant="ghost" icon={X} onClick={() => void stopWaiting(routine)}>
                {t("turns.stopWaiting")}
              </Button>
            </div>
          </Notice>
        </div>
      )}
      {!routine.waiting && !routine.stillRunning && !routine.isolated && routine.writers.length > 0 && (
        <div className="faint" style={{ marginTop: 8, fontSize: "var(--fs-sm)" }}>
          {t(routine.shareCheckout ? "turns.routineShares" : "turns.routineWillWait", { names: writerNames(routine.writers, agents) })}
        </div>
      )}
      {(routine.issues.length > 0 || routine.lastMissedAt || routine.failing) && (
        <div className="vstack" style={{ gap: 6, marginTop: 10 }}>
          {routine.failing && (
            <Notice tone="bad" icon={AlertTriangle}>
              {t("routines.failing", { count: routine.failStreak })}
            </Notice>
          )}
          {routine.issues.map((issue) => (
            <Notice key={issue} tone="bad" icon={AlertTriangle}>
              {coreText(issue)}
            </Notice>
          ))}
          {routine.lastMissedAt && (
            <Notice tone="warn">
              {t("routines.missed", { when: new Date(routine.lastMissedAt).toLocaleString(t.language) })}
            </Notice>
          )}
        </div>
      )}
      {routine.recentRuns.length > 0 && (
        <div className="vstack" style={{ gap: 4, marginTop: 16 }}>
          <h3>{t("routines.recentRuns")}</h3>
          {routine.recentRuns.map((run) => (
            <button
              key={run.id}
              type="button"
              className="run-row"
              style={{ padding: "6px 8px" }}
              onClick={() => go({ view: "runs", runId: run.id, filter: "all" })}
            >
              <StatusChip status={run.status} exitCode={run.exitCode} result={run.result} origin={run.origin} cutOff={run.cutOff} />
              <span className="meta truncate grow">
                <TimeAgo iso={run.endedAt ?? run.startedAt} />
                {run.changes ? ` · ${changesFor(run.changes, t)}` : ""}
                {routine.skippedSlots?.runId === run.id ? ` · ${t.count("routines.skipped", routine.skippedSlots.count)}` : ""}
              </span>
            </button>
          ))}
        </div>
      )}
      <h3 className="routine-prompt-title">{t("routines.prompt")}</h3>
      <div className="routine-prompt">{privateMode ? maskSecrets(routine.prompt) : routine.prompt}</div>
    </aside>
  );

  return (
    <div className="main">
      <div className="page-head">
        <CalendarClock size={17} className="accent-text" />
        <div className="vstack grow" style={{ gap: 0 }}>
          <h1 className="hstack">
            <ViewTitle title={t("rail.routines")} overview={{ shown: !current, go: () => go({ view: "routines" }) }} />
          </h1>
          <PageSub text={t("routines.sub")} />
        </div>
        {/* The welcome screen has this button too, with more about it. */}
        {!none && !beside && (
          <Button variant="primary" icon={Plus} disabled={agents.length === 0} onClick={startNew} title={agents.length ? undefined : t("routines.needAgent")}>
            {t("routines.new")}
          </Button>
        )}
      </div>
      <div className="page-body routines-page">
        <div className="vstack page-narrow routine-board">
          <LoadFailed query={routines} />
          <UnreadableFiles kind="routine" reload={routines.reload} />
          {none && welcome}
          {list.length > 0 && (
            <ListBar
              list={view}
              labels={labels}
              placeholder={t("routines.search")}
              selectTip={t("routines.selectTip")}
              page
              actions={
                <>
                  <Button size="sm" icon={Power} busy={switching} disabled={!picked.some((routine) => !routine.enabled)} onClick={() => void setPicked(true)}>
                    {t("routines.turnOn")}
                  </Button>
                  <Button size="sm" icon={Pause} busy={switching} disabled={!picked.some((routine) => routine.enabled)} onClick={() => void setPicked(false)}>
                    {t("routines.pause")}
                  </Button>
                  <Button size="sm" variant="danger" icon={Trash2} busy={deleting} disabled={!picked.length} onClick={() => void deletePicked()} tip={t("list.deleteSelectedTip")}>
                    {t("common.delete")}
                  </Button>
                </>
              }
            />
          )}
          {list.length > 0 && view.shown.length === 0 && <NoMatch hasQuery={view.hasQuery} filters={activeFilterLabels(view, labels)} onClear={view.clear} />}
          {view.shown.length > 0 && (
            <div className={narrow || selection.selecting ? "routine-layout single" : "routine-layout"}>
              <div className="routine-list" onKeyDown={(event) => {
                selection.onKeyDown(event);
                if (!isShortcut("list.move", event) || !(event.target instanceof HTMLButtonElement) || !event.target.matches(".routine-pick")) return;
                const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(".routine-pick")];
                const at = rows.indexOf(event.target);
                const next = event.key === "Home" ? rows[0] : event.key === "End" ? rows.at(-1) : rows[at + (event.key === "ArrowDown" ? 1 : -1)];
                event.preventDefault();
                if (!next || next === event.target) return;
                next.focus();
                if (!selection.selecting && !narrow) next.click();
              }}>
                <div className="routine-head" aria-hidden>
                  <span>{t("rail.routines")} · {view.shown.length}</span>
                  <span>{t("routines.sortShort.last")}</span>
                  <span>{t("routines.sortShort.next")}</span>
                </div>
                {view.shown.map((routine) => {
                  const selected = !selection.selecting && routine.id === current?.id;
                  const last = routine.lastRun;
                  const problem = routine.failing || routine.issues.length > 0 || routine.lastMissedAt;
                  const Icon = selected ? ChevronDown : ChevronRight;
                  const next = routine.enabled ? fireTime(routine.nextFires[0], t.language) || "—" : t("routines.paused");
                  const pause = routine.enabled ? t("routines.pause") : t("routines.turnOn");
                  return (
                    <div key={routine.id} id={`routine-${routine.id}`}>
                      <div className={`routine-row${selected ? " selected" : ""}`}>
                        <button
                          type="button"
                          className="routine-pick"
                          aria-current={(!narrow && selected) || undefined}
                          aria-expanded={narrow && !selection.selecting ? selected : undefined}
                          aria-pressed={selection.selecting ? selection.isPicked(routine.id) : undefined}
                          onClick={() => {
                            if (selection.selecting) selection.toggle(routine.id);
                            else replace({ view: "routines", routineId: narrow && selected ? undefined : routine.id });
                          }}
                        >
                          <span className="hstack">
                            {selection.selecting ? (
                              <PickMark picked={selection.isPicked(routine.id)} />
                            ) : narrow ? (
                              <Icon size={15} className={routine.enabled ? "accent-text" : "faint"} />
                            ) : routine.agentName ? (
                              // Whose schedule it is tells rows apart better than the same calendar on each.
                              <span className={routine.enabled ? "routine-who" : "routine-who off"}>
                                <Avatar name={routine.agentName} />
                              </span>
                            ) : (
                              <CalendarClock size={15} className="faint" />
                            )}
                            <span className="vstack grow">
                              <strong className="truncate" title={routine.name}>{routine.name}</strong>
                              <span className="hstack">
                                <span className="faint truncate">{routine.agentName ?? t("routines.missingAgent")}</span>
                                {routine.isolated && <Chip icon={GitBranch} tone={routine.copy ? "accent" : undefined}>{t("tasks.copyChip")}</Chip>}
                                {problem && <AlertTriangle size={14} color="var(--yellow)" aria-label={t(routine.failing ? "routines.filter.failing" : "routines.filter.problem")} />}
                              </span>
                            </span>
                          </span>
                          <span className="routine-last">
                            {routine.needsInput ? <Chip tone="warn">{t("status.question")}</Chip> : last ? <StatusChip {...last} /> : "—"}
                            {last && <span className="faint truncate"><TimeAgo iso={last.endedAt ?? last.startedAt} /></span>}
                          </span>
                          <span className={`routine-next${routine.enabled ? "" : " faint"}`}>
                            {routine.waiting ? <><Hourglass size={12} /> {t("turns.waitingShort", { names: writerNames(routine.waiting.behind, agents) || t("turns.someone") })}</> : next}
                          </span>
                        </button>
                        {!selection.selecting && (
                          <div className="routine-actions">
                            {/* Named where the table has room for it; an icon with a tooltip where it hasn't. */}
                            <Button size="sm" variant="ghost" icon={Play} tip={t("routines.runNow")} aria-label={`${t("routines.runNow")} · ${routine.name}`}
                              disabled={starting.has(routine.id) || routine.stillRunning || Boolean(routine.waiting)} onClick={() => void runNow(routine)}>
                              <span className="routine-action-label" aria-hidden>{t("routines.runNow")}</span>
                            </Button>
                            <Button size="sm" variant="ghost" icon={routine.enabled ? Pause : Power} tip={pause}
                              aria-label={`${pause} · ${routine.name}`} onClick={() => void toggle(routine, !routine.enabled)}>
                              <span className="routine-action-label" aria-hidden>{pause}</span>
                            </Button>
                          </div>
                        )}
                      </div>
                      {narrow && selected && details(routine)}
                    </div>
                  );
                })}
              </div>
              {!narrow && !selection.selecting && current && details(current)}
              {beside && welcome}
            </div>
          )}
          {/* In a narrow window the list has the width, and the overview follows it. */}
          {narrow && view.shown.length > 0 && !current && !selection.selecting && <RoutinesWelcome routines={list} agents={agents} onNew={startNew} onIdea={startFrom} below />}
        </div>
      </div>
      {/* The routine as it is now, so a Pause or an edit made meanwhile shows in the open editor. */}
      {editing && <RoutineEditor routine={editing === "new" ? null : (list.find((item) => item.id === editing.id) ?? editing)} onClose={() => setEditing(null)} onSaved={(routineId) => {
        replace({ view: "routines", routineId });
        setReveal(routineId);
      }} />}
      {reviewingCopy && (
        <RoutineCopySheet
          routine={list.find((item) => item.id === reviewingCopy.id) ?? reviewingCopy}
          onClose={() => setReviewingCopy(null)}
        />
      )}
    </div>
  );
}

/** Review an isolated routine copy's diff with partial-Apply file checkboxes, Apply and Discard. */
function RoutineCopySheet({ routine, onClose }: { routine: RoutineView; onClose: () => void }) {
  const t = useT();
  const { push } = useToast();
  const deleted = useDeleted();
  const home = useAppInfo().data?.home ?? "";
  const { active: privateMode } = usePrivacy();
  const shownPath = useShownPath();
  const [review, setReview] = useState<CopyReview | null>(null);
  const [load, loading] = useAction(async () => setReview(await call("routines.copyDiff", routine.id)), t("run.diffFailed"));
  const hasCopy = Boolean(routine.copy && routine.copyOwned);
  useEffect(() => {
    setReview(null);
    if (hasCopy) void load();
    else onClose();
  }, [routine.id, hasCopy, load, onClose]);
  const pick = useCopyPick(review?.files);
  const workspaceLabel = routine.workspaceName ?? shownPath(routine.copy?.repo ?? "");
  const [applyPicked, applying] = useAction(async () => {
    const result = await call("routines.applyCopy", routine.id, pick.skip);
    const toast = applyToast(t, result, workspaceLabel, home, privateMode);
    push(toast.tone, toast.title, toast.body);
    if (result.stayed || result.conflicts.length || result.left) void load();
    else onClose();
  }, t("tasks.applyFailed"));
  const [discard, discarding] = useAction(async () => {
    const result = await call("routines.discardCopy", routine.id);
    deleted(t("tasks.copyDiscarded", { title: routine.name }), result);
    onClose();
  }, t("tasks.discardFailed"));
  if (!routine.copy) return null;
  return (
    <Sheet onClose={onClose} width={1060} label={routine.name}>
      <div className="page-head">
        <GitBranch size={17} className="accent-text" />
        <h1 className="grow truncate">{routine.name}</h1>
        <Button variant="ghost" size="sm" icon={RotateCcw} busy={loading} tip={t("run.refreshDiff")} onClick={() => void load()} />
        <Button variant="ghost" size="sm" icon={X} onClick={onClose} title={t("common.closeEsc")} />
      </div>
      <div className="page-body vstack" style={{ gap: 14 }}>
        <Notice tone="accent" icon={GitBranch}>
          <div className="hstack wrap" data-viby-off-limits>
            <span className="grow">
              <Rich text={t("tasks.copyNote", { branch: privateMode ? maskBranch(routine.copy.branch) : routine.copy.branch, workspace: workspaceLabel })} />
            </span>
            <CopyApplyButton pick={pick} workspace={workspaceLabel} tip={t("tasks.applyTip")} busy={applying} onApply={() => void applyPicked()} />
            <Button size="sm" variant="ghost" icon={Trash2} busy={discarding} onClick={() => void discard()}>
              {t("tasks.discardCopy")}
            </Button>
          </div>
        </Notice>
        {loading && review === null && (
          <div className="hstack faint small" style={{ gap: 8, padding: "12px 0" }}>
            <Spinner />
            <span>{t("phone.loading")}</span>
          </div>
        )}
        {review !== null && (
          <DiffReview
            text={review.patch}
            reviewKey={`routine:${routine.id}`}
            folder={routine.copy.path}
            selection={pick.selection}
          />
        )}
      </div>
    </Sheet>
  );
}

/** Routines with none of them open: the ones that need a look, what runs now or next, or a few to start from when there are none. */
function RoutinesWelcome({
  routines,
  agents,
  onNew,
  onIdea,
  below,
}: {
  routines: RoutineView[];
  agents: Agent[];
  onNew: () => void;
  onIdea: (idea: RoutineIdea) => void;
  /** Under the list, whose header has New routine already. */
  below?: boolean;
}) {
  const t = useT();
  const { go } = useNav();
  const kept = ownRoutineDraft(t);
  const failed = (routine: RoutineView) => Boolean(routine.lastRun && !routine.stillRunning && runWentWrong(routine.lastRun));
  const trouble = routines.filter((routine) => routine.needsInput || routine.failing || routine.issues.length > 0 || routine.lastMissedAt || failed(routine));
  const why = (routine: RoutineView) =>
    routine.needsInput
      ? t("status.question")
      : routine.failing
        ? t("routines.failing", { count: routine.failStreak })
        : routine.issues.length
          ? coreText(routine.issues[0])
          : failed(routine)
            ? `${t("routines.lastRun")}: ${runOutcome(routine.lastRun!, t).label}`
            : t("routines.missed", { when: new Date(routine.lastMissedAt!).toLocaleString(t.language) });
  const running = routines.filter((routine) => routine.stillRunning && !routine.needsInput);
  const next = routines.filter((routine) => routine.enabled && routine.nextFires[0]).sort((a, b) => timeOf(a.nextFires[0]) - timeOf(b.nextFires[0]));
  const row = (routine: RoutineView, meta: string | undefined, icon: "trouble" | "running" | "next") => (
    <WelcomeRow
      key={routine.id}
      icon={icon === "running" ? <span className="dot running" aria-hidden /> : icon === "trouble" ? <AlertTriangle size={14} color="var(--yellow)" style={{ flex: "none" }} /> : <CalendarClock size={14} className="accent-text" style={{ flex: "none" }} />}
      title={routine.name}
      meta={meta}
      wants={icon === "trouble" && routine.needsInput}
      end={icon === "next" ? fireTime(routine.nextFires[0], t.language) : undefined}
      onClick={() => go({ view: "routines", routineId: routine.id })}
    />
  );
  return (
    <Welcome
      below={below}
      icon={CalendarClock}
      title={t("welcome.routines.title")}
      body={<Rich text={t("welcome.routines.body")} />}
      actions={
        below ? undefined : agents.length ? (
          <Button variant="primary" icon={Plus} onClick={onNew}>
            {kept ? t("welcome.continueDraft") : t("routines.new")}
          </Button>
        ) : (
          <Button variant="primary" onClick={() => go({ view: "agents" })}>
            {t("routines.needAgent")}
          </Button>
        )
      }
    >
      {routines.length === 0 && agents.length > 0 && !kept && (
        <WelcomeList
          title={t("welcome.ideas")}
          items={IDEAS}
          row={(idea) => (
            <WelcomeRow key={idea.id} icon={<CalendarClock size={14} className="accent-text" style={{ flex: "none" }} />} title={t(`welcome.routines.idea.${idea.id}.name`)} meta={scheduleText({ kind: "cron", expr: idea.expr }, t)} onClick={() => onIdea(idea)} />
          )}
        />
      )}
      <WelcomeList title={t("routines.filter.problem")} items={trouble} row={(routine) => row(routine, why(routine), "trouble")} />
      <WelcomeList title={t("home.live.title")} items={running} row={(routine) => row(routine, routine.agentName ?? undefined, "running")} />
      <WelcomeList title={t("home.next.title")} items={next} row={(routine) => row(routine, routine.agentName ?? undefined, "next")} />
    </Welcome>
  );
}

/** What a routine's editor holds: the routine as the form shows it. */
type RoutineFields = {
  name: string;
  agentId: string;
  schedule: Schedule;
  prompt: string;
  notify: boolean;
  enabled: boolean;
  timeoutMinutes: number | null;
  isolated: boolean;
  shareCheckout: boolean;
  cwd?: string;
  engine?: string;
  model?: string;
  effort?: string;
  cliMode?: string;
  agyOrchestrator?: AgyOrchestratorConfig | null;
};

/** The routine as its form shows it. */
function routineFields(routine: RoutineView, blank: RoutineFields): RoutineFields {
  return {
    name: routine.name,
    agentId: routine.agentId ?? blank.agentId,
    cwd: routine.cwd ?? "",
    schedule: routine.schedule,
    prompt: routine.prompt,
    notify: routine.notify,
    enabled: routine.enabled,
    timeoutMinutes: routine.timeoutMinutes,
    isolated: routine.isolated ?? false,
    shareCheckout: routine.shareCheckout ?? false,
    engine: routine.engine ?? "",
    model: routine.model ?? "",
    effort: routine.effort ?? "",
    cliMode: routine.cliMode ?? "",
    agyOrchestrator: routine.agyOrchestrator ?? null,
  };
}

/** Name and prompt count as changed the way the core keeps them (trimmed), or a stray space would keep a draft. */
const ROUTINE_RULES: EditRules<RoutineFields> = {
  name: (value, saved) => value.trim() !== saved,
  prompt: (value, saved) => value.trimEnd() !== saved,
  engine: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  model: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  effort: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  cliMode: (value, saved) => (value ?? "").trim() !== (saved ?? ""),
  agyOrchestrator: (value, saved) => !sameAgyOrchestrator(value ?? undefined, saved ?? undefined),
};

/**
 * As `routines.save` takes it. A new routine sends everything. One that exists sends what the core
 * always asks for (name, agent, schedule, prompt, as the form shows them) and, of the rest, only what
 * was changed: a Pause from the list or Viby's edit meanwhile stays as it is.
 */
export function routineInput(id: string | undefined, fields: RoutineFields, changed: Partial<RoutineFields>): RoutineInput {
  const { name, agentId, schedule, prompt } = fields;
  const cleanLaunch = (src: Partial<RoutineFields>) => ({
    ...(src.cwd === undefined ? {} : { cwd: src.cwd.trim() || null }),
    ...(src.engine === undefined ? {} : { engine: src.engine.trim() || null }),
    ...(src.model === undefined ? {} : { model: src.model.trim() || null }),
    ...(src.effort === undefined ? {} : { effort: src.effort.trim() || null }),
    ...(src.cliMode === undefined ? {} : { cliMode: src.cliMode.trim() || null }),
    ...(src.agyOrchestrator === undefined ? {} : { agyOrchestrator: src.agyOrchestrator }),
  });
  if (!id) return { ...fields, ...cleanLaunch(fields) };
  return { ...changed, ...cleanLaunch(changed), id, name, agentId, schedule, prompt };
}

function RoutineEditor({ routine, onClose, onSaved }: { routine: RoutineView | null; onClose: () => void; onSaved: (id: string) => void }) {
  const t = useT();
  const { push } = useToast();
  const agents = useAgents().data ?? [];
  const engines = useEngines().data ?? [];
  const shownPath = useShownPath();
  // Esc or the close button puts an unsaved edit aside for next time; Cancel throws it away.
  const draftKey = routine ? `routine:${routine.id}` : NEW_ROUTINE_DRAFT;
  const blank = blankRoutine(agents);
  // Only what is changed is held, over the routine as it is now (see useDraftEdits).
  const form = useDraftEdits<RoutineFields>(draftKey, routine ? routineFields(routine, blank) : blank, ROUTINE_RULES);
  const { name, agentId, schedule, prompt, notify, enabled } = form.fields;
  // Drafts kept before 2.0 / 3.16 have neither `shareCheckout` nor `timeoutMinutes` / `isolated`.
  const timeoutMinutes = form.fields.timeoutMinutes === undefined ? 120 : form.fields.timeoutMinutes;
  const isolated = form.fields.isolated ?? false;
  const shareCheckout = form.fields.shareCheckout ?? false;
  const cwd = form.fields.cwd ?? "";
  const setName = (next: string) => form.set({ name: next });
  const setAgentId = (next: string) => form.set({ agentId: next, cwd: "" });
  const setSchedule = (next: Schedule) => form.set({ schedule: next });
  const setPrompt = (next: string) => form.set({ prompt: next });
  const setNotify = (next: boolean) => form.set({ notify: next });
  const setEnabled = (next: boolean) => form.set({ enabled: next });
  const setTimeoutMinutes = (next: number | null) => form.set({ timeoutMinutes: next });
  const setIsolated = (next: boolean) => form.set({ isolated: next });
  // Only the preview for the current input can enable Save or show a validation error.
  const [checked, setChecked] = useState<{ schedule: Schedule; result: SchedulePreview | null }>();
  const preview = checked?.schedule === schedule ? checked.result : undefined;
  const [retry, setRetry] = useState(0);
  const agent = agents.find((item) => item.id === agentId);
  const validTimeout = timeoutMinutes === null || (Number.isInteger(timeoutMinutes) && timeoutMinutes >= 5 && timeoutMinutes <= 7 * 24 * 60);

  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void call("routines.preview", schedule)
        .then((next) => !cancelled && setChecked({ schedule, result: next }))
        .catch(() => !cancelled && setChecked({ schedule, result: null }));
    }, 150);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [schedule, retry]);

  const [save, saving] = useAction(async () => {
    const saved = await call("routines.save", routineInput(routine?.id, { ...form.fields, timeoutMinutes, isolated, shareCheckout }, form.changed));
    forgetDraft(draftKey);
    onSaved(saved.id);
    push("success", routine ? t("routines.saved") : t("routines.created"), preview?.next[0] ? t("routines.nextToast", { time: fireTime(preview.next[0], t.language) }) : undefined);
    onClose();
  }, t("routines.saveFailed"));
  const ready = Boolean(name.trim() && agentId && prompt.trim() && preview?.valid && validTimeout);
  useSaveShortcut(() => void save(), ready && !saving);

  return (
    <Sheet onClose={onClose} width={760} label={routine ? routine.name : t("routines.newTitle")}>
      <div className="page-head">
        <CalendarClock size={17} className="accent-text" />
        <h1 className="grow">{routine ? t("routines.editTitle", { name: routine.name }) : t("routines.newTitle")}</h1>
        <Button variant="ghost" size="sm" icon={X} tip={t("common.close")} kbd={shortcutKeys("overlay.close")} onClick={onClose} />
      </div>
      <div className="page-body vstack" style={{ gap: 16 }}>
        {/* Left from an earlier visit: shown first, and saved only once the person says so. */}
        {routine && form.restored && (
          <RestoredNote text={t("routines.restoredNote")} saving={saving} canSave={ready && !saving} onSave={() => {
            form.keep();
            void save();
          }} onDiscard={form.discard} />
        )}
        <div className="form-grid">
          <Field label={t("common.name")}>
            <Input autoFocus={!routine} value={name} placeholder={t("routines.namePlaceholder")} onChange={(event) => setName(event.target.value)} />
          </Field>
          <Field label={t("tasks.agent")} error={agent && !agent.allowRoutines ? t("routines.agentOff", { name: agent.name }) : undefined}>
            <Select value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              {agents.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </Select>
          </Field>
        </div>
        {agent && agent.places.length > 1 && (
          <Field label={t("routines.folder")} hint={t("routines.folderHint")}>
            <Select value={cwd} disabled={Boolean(routine?.copy)} onChange={(event) => form.set({ cwd: event.target.value })}>
              <option value="">{t("routines.folderDefault", { folder: shownPath(agent.places[0]) })}</option>
              {agent.places.map((place) => (
                <option key={place} value={place}>
                  {shownPath(place)}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label={t("routines.schedule")} hint={t("routines.scheduleHint")}>
          <div className="vstack" style={{ gap: 8 }}>
            <Segmented
              value={schedule.kind}
              onChange={(kind) => setSchedule(kind === "cron" ? { kind: "cron", expr: "0 9 * * 1-5" } : { kind: "every", minutes: 30 })}
              options={[
                { value: "cron", label: t("routines.cron") },
                { value: "every", label: t("routines.every") },
              ]}
            />
            {schedule.kind === "cron" ? (
              <>
                <Input className="mono" value={schedule.expr} invalid={preview?.valid === false} onChange={(event) => setSchedule({ kind: "cron", expr: event.target.value })} placeholder={t("routines.cronPlaceholder")} />
                <div className="hstack wrap" style={{ gap: 5 }}>
                  {CRON_PRESETS.map((preset) => (
                    <Button key={preset.expr} size="sm" variant="ghost" pressed={schedule.expr === preset.expr} onClick={() => setSchedule({ kind: "cron", expr: preset.expr })}>
                      {t(preset.label)}
                    </Button>
                  ))}
                </div>
              </>
            ) : (
              <div className="hstack wrap">
                <Input
                  type="number"
                  min={5}
                  step={5}
                  style={{ width: 120 }}
                  value={Number.isFinite(schedule.minutes) ? schedule.minutes : ""}
                  invalid={preview?.valid === false}
                  onChange={(event) => setSchedule({ kind: "every", minutes: Number(event.target.value) })}
                />
                <span className="faint">{t("routines.minutesMin")}</span>
                {[15, 30, 60, 240].map((minutes) => (
                  <Button key={minutes} size="sm" variant="ghost" pressed={schedule.minutes === minutes} onClick={() => setSchedule({ kind: "every", minutes })}>
                    {quickTime(t, minutes)}
                  </Button>
                ))}
              </div>
            )}
            <div className="card" style={{ padding: "9px 12px" }}>
              {preview === undefined ? <Spinner /> : preview === null ? (
                <Button size="sm" onClick={() => { setChecked(undefined); setRetry(retry + 1); }}>{t("common.tryAgain")}</Button>
              ) : preview.valid ? (
                <div className="vstack" style={{ gap: 4 }}>
                  <strong>{scheduleText(schedule, t, preview.description)}</strong>
                  <span className="faint">{t("routines.nextList", { times: preview.next.map((when) => fireTime(when, t.language)).join("  ·  ") })}</span>
                </div>
              ) : (
                <span style={{ color: "var(--red)" }}>{schedule.kind === "cron" ? t("routines.badCron") : t("routines.badEvery")}</span>
              )}
            </div>
          </div>
        </Field>
        <Field label={t("routines.prompt")} hint={t("routines.promptHint")} more={t("routines.checks")}>
          <TextArea value={prompt} placeholder={t("routines.promptPlaceholder")} style={{ minHeight: 170 }} onChange={(event) => setPrompt(event.target.value)} />
        </Field>
        <SecretNote />
        <div className="hstack wrap" style={{ gap: 20 }}>
          <Toggle checked={enabled} onChange={setEnabled} label={t("routines.enabled")} />
          <Toggle checked={notify} onChange={setNotify} label={t("routines.notify")} />
        </div>
        <Field label={t("routines.timeout")} hint={t("routines.timeoutHint")}>
          <div className="hstack wrap">
            <Input
              type="number"
              min={5}
              max={10080}
              step={5}
              style={{ width: 120 }}
              value={timeoutMinutes !== null && Number.isFinite(timeoutMinutes) ? timeoutMinutes : ""}
              placeholder={timeoutMinutes === null ? t("routines.noLimit") : undefined}
              invalid={!validTimeout}
              onChange={(event) => setTimeoutMinutes(event.target.value.trim() ? Number(event.target.value) : null)}
            />
            <span className="faint">{t("routines.minutesMin")}</span>
            {[30, 60, 120, 240].map((minutes) => (
              <Button key={minutes} size="sm" variant="ghost" pressed={timeoutMinutes === minutes} onClick={() => setTimeoutMinutes(minutes)}>
                {quickTime(t, minutes)}
              </Button>
            ))}
            <Button size="sm" variant="ghost" pressed={timeoutMinutes === null} onClick={() => setTimeoutMinutes(null)}>
              {t("routines.noLimit")}
            </Button>
          </div>
        </Field>
        <Field hint={t("routines.isolatedHint")}>
          <Toggle checked={isolated} disabled={Boolean(routine?.copy)} onChange={setIsolated} label={t("tasks.isolated")} />
        </Field>
        {!isolated && (
          <Field hint={t("turns.takeTurnsHint")}>
            <Toggle checked={!shareCheckout} onChange={(on) => form.set({ shareCheckout: !on })} label={t("turns.takeTurns")} />
          </Field>
        )}
        {engines.length > 0 && (
          <LaunchOptionsFields
            engines={engines}
            baseEngineId={agent?.engine}
            allowEngineOverride
            collapsible
            value={{
              engine: form.fields.engine ?? "",
              model: form.fields.model ?? "",
              effort: form.fields.effort ?? "",
              cliMode: form.fields.cliMode ?? "",
              agyOrchestrator: form.fields.agyOrchestrator ?? null,
            }}
            onChange={(patch) => form.set(patch)}
            testId="routine-launch-opts"
          />
        )}
      </div>
      <div className="sheet-foot">
        <span className="grow" />
        <Button
          variant="ghost"
          onClick={() => {
            form.discard();
            onClose();
          }}
        >
          {t("common.cancel")}
        </Button>
        <Button variant="primary" icon={Save} busy={saving} disabled={!ready} kbd={shortcutKeys("form.save")} tip={routine ? t("routines.save") : t("routines.create")} onClick={() => void save()}>
          {routine ? t("routines.save") : t("routines.create")}
        </Button>
      </div>
    </Sheet>
  );
}

/** A quick time button's label: "30m", "4h", in the window's language. */
function quickTime(t: ReturnType<typeof useT>, minutes: number): string {
  return minutes < 60 || minutes % 60 ? t("routines.quickMinutes", { count: minutes }) : t("routines.quickHours", { count: minutes / 60 });
}
