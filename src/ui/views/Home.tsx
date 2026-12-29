import { BellRing, Bot, CalendarClock, CheckCheck, FolderOpen, FolderPlus, GitBranch, History, Hourglass, KanbanSquare, MessagesSquare, Play, Settings, SquareTerminal, TerminalSquare } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LiveSession, RunView, Workspace, WorkspaceCategory } from "../../shared/api.js";
import { LOCAL_ENGINE_ID, shortLocalModel } from "../../shared/local.js";
import { duration, fireTime, tildify } from "../../shared/text.js";
import { worthSaying } from "../../shared/waits.js";
import { call, useActivity, useAgents, useAppInfo, useChats, useEngines, useInbox, useLive, useNow, useOrchestrator, useQuery, useRoutines, useSettings, useTasks, useWorkspaces } from "../api.js";
import { PickMark } from "../components/ListTools.js";
import { Snippet } from "../components/Snippet.js";
import { BlockBars, ContributionGraph, PixelField, PixelWordmark } from "../components/Pixel.js";
import { ORIGIN_KEY } from "../components/run-shared.js";
import { Button, Chip, RunMark, runOutcome, ShortAgo, TimeAgo } from "../components/ui.js";
import { tipProps } from "../components/Tooltip.js";
import { shellNumber, workspaceMark, WorkspaceState } from "../components/WorkspaceState.js";
import { useAttention, usePtyAttention, type Attention } from "../attention.js";
import { writerNames } from "../components/Occupancy.js";
import { markName, markWhere } from "../watch.js";
import { t as translate, useT } from "../i18n/index.js";
import { Rich } from "../i18n/Rich.js";
import { maskPath, maskSecrets, usePrivacy } from "../privacy.js";
import { homeReviewRoute, routeForMark, useAction, useNav, type Route } from "../state.js";
import { usePlace } from "../remember.js";
import { railKey, type RailView } from "../rail.js";
import { changesFor } from "../changes-text.js";
import { doingText } from "../doing-text.js";
import { firstSteps, firstStepsDone, startCliIn } from "../first-run.js";
import { scheduleText } from "../schedule-text.js";
import { useWorkspaceCategory, workspacesInCategory } from "../workspace-view.js";
import { dropWorkspaceOnCategory, WORKSPACE_MIME, WorkspaceTabs } from "./code/WorkspaceTabs.js";

const DAYS = 14;
/** Keep an unusually busy section from pushing every other destination off the page. */
function HomeList<T>({ name, items, limit, row }: { name: string; items: T[]; limit: number; row: (item: T) => ReactNode }) {
  const t = useT();
  const [expanded, setExpanded] = usePlace("home.expanded", name, false, (v): v is boolean => typeof v === "boolean");
  return (
    <div className="vstack home-list">
      {(expanded ? items : items.slice(0, limit)).map(row)}
      {items.length > limit && (
        <button type="button" className="column-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? t("tasks.showLess") : t("tasks.showAllCount", { count: items.length })}
        </button>
      )}
    </div>
  );
}

export function RunRow({
  run,
  selected,
  onClick,
  compact,
  snippet,
  picked,
}: {
  run: RunView;
  selected?: boolean;
  onClick: () => void;
  compact?: boolean;
  snippet?: string;
  /** While a list's Select is on: whether this one is picked (its box shows in place of the dot). */
  picked?: boolean;
}) {
  const t = useT();
  const engines = useEngines().data ?? [];
  const isLocalRun = run.engine === LOCAL_ENGINE_ID || Boolean(run.localModel);
  const engineLabel = isLocalRun
    ? run.localModel
      ? `${t("pane.local")} · ${shortLocalModel(run.localModel)}`
      : t("pane.local")
    : (engines.find((engine) => engine.id === run.engine)?.label ?? null);
  const { title, kind } = runLabel(run, engineLabel);
  const { tone, label } = runOutcome(run, t);
  const showOutcome = tone !== "ok" || run.result === "limit";
  const picking = picked !== undefined;
  return (
    <button type="button" data-home={`run-${run.id}`} className="run-row" aria-current={(!picking && selected) || undefined} aria-pressed={picking ? picked : undefined} onClick={onClick}>
      {picking ? <PickMark picked={picked} /> : <RunMark tone={tone} />}
      <span className="vstack grow" style={{ gap: 1 }}>
        {compact ? (
          // A narrow list: the time stays on the first line, so the second can shrink first.
          <span className="hstack" style={{ gap: 8 }}>
            <span className="title truncate grow">{title}</span>
            <span className="meta when">
              <ShortAgo iso={run.endedAt ?? run.startedAt} />
            </span>
          </span>
        ) : (
          <span className="title truncate">{title}</span>
        )}
        <span className="meta truncate">
          {compact && showOutcome && <strong className={`outcome-${tone}`}>{label} · </strong>}
          {kind}
          {isLocalRun && !kind.includes(t("pane.local"))
            ? ` · ${run.localModel ? `${t("pane.local")} · ${shortLocalModel(run.localModel)}` : t("pane.local")}`
            : ""}
          {run.changes ? ` · ${changesFor(run.changes, t)}` : ""}
          {!compact && (
            <>
              {" · "}
              <TimeAgo iso={run.endedAt ?? run.startedAt} />
            </>
          )}
        </span>
        {snippet && <Snippet text={snippet} className="truncate-2" />}
      </span>
      {!compact && showOutcome && <Chip tone={tone}>{label}</Chip>}
    </button>
  );
}

/**
 * A Code run is titled "Claude Code · project". In a list the project leads and the CLI moves to
 * the line under it, in place of "Code", so a column of runs reads as projects, not one CLI's name.
 */
export function runLabel(run: Pick<RunView, "origin" | "title">, engineLabel: string | null): { title: string; kind: string } {
  const prefix = engineLabel ? `${engineLabel} · ` : null;
  if (run.origin === "code" && prefix && run.title.startsWith(prefix) && run.title.length > prefix.length) {
    return { title: run.title.slice(prefix.length), kind: engineLabel! };
  }
  return { title: run.title, kind: translate(ORIGIN_KEY[run.origin]) };
}

/** Runs started on each of the last `days` days, oldest first, by local date. */
function perDay(runs: RunView[], days: number, now: number): number[] {
  const counts = new Array<number>(days).fill(0);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  for (const run of runs) {
    const day = new Date(run.startedAt);
    day.setHours(0, 0, 0, 0);
    const back = Math.round((today.getTime() - day.getTime()) / 86_400_000);
    if (back >= 0 && back < days) counts[days - 1 - back] += 1;
  }
  return counts;
}

export function HomeWorkspacesSection({
  workspaces,
  categories,
  home,
  live,
  attention,
  onOpen,
}: {
  workspaces: readonly Workspace[];
  categories: readonly WorkspaceCategory[];
  home: string;
  live: readonly LiveSession[];
  attention: ReadonlyMap<string, Attention>;
  onOpen: (workspaceId: string) => void;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const { currentCategory, activeCategory, selectCategory } = useWorkspaceCategory(categories);
  const [expandedCategory, expand] = usePlace<string | null>("home.workspaces", "expanded", null, (v): v is string | null => v === null || typeof v === "string");
  const [draggingWorkspaceId, setDraggingWorkspaceId] = useState<string | null>(null);
  const [moveWorkspaceCategory] = useAction(
    async (workspace: Workspace, targetCategoryId: string, fromCategoryId: string | null, copy: boolean = false) => {
      await dropWorkspaceOnCategory(workspace, targetCategoryId, fromCategoryId, copy);
    },
    t("code.categoryAddFailed"),
  );
  const tabWorkspaces = workspacesInCategory(workspaces, activeCategory);
  const categoryKey = activeCategory ?? "__all__";
  const expanded = categoryKey === expandedCategory;
  const showTabs = workspaces.length > 0 || categories.length > 0;
  const liveIn = (workspaceId: string) => live.filter((session) => session.workspaceId === workspaceId).length;

  return (
    <>
      <div className="section-title">
        <FolderOpen size={13} /> {t("home.workspaces.title")}
        {tabWorkspaces.length > 6 && (
          <>
            <span className="grow" />
            <Button size="sm" variant="ghost" aria-expanded={expanded} onClick={() => expand(expanded ? null : categoryKey)}>
              {expanded ? t("tasks.showLess") : t("tasks.showAllCount", { count: tabWorkspaces.length })}
            </Button>
          </>
        )}
      </div>
      {showTabs && (
        <WorkspaceTabs
          categories={categories}
          workspaces={workspaces}
          activeCategory={activeCategory}
          onSelect={selectCategory}
          draggingWorkspace={draggingWorkspaceId !== null}
          onDropWorkspace={(workspaceId, targetCategoryId, copy) => {
            setDraggingWorkspaceId(null);
            const workspace = workspaces.find((item) => item.id === workspaceId);
            if (workspace) void moveWorkspaceCategory(workspace, targetCategoryId, activeCategory, copy);
          }}
        />
      )}
      {workspaces.length === 0 ? (
        <div className="home-empty">{t("home.workspaces.empty")}</div>
      ) : tabWorkspaces.length === 0 && currentCategory ? (
        <div className="home-empty hstack" style={{ gap: 10 }}>
          <span className="grow">{t("code.categoryEmpty", { name: currentCategory.name })}</span>
          <Button size="sm" onClick={() => selectCategory(null)}>
            {t("code.categoryShowAll")}
          </Button>
        </div>
      ) : (
        <div className="workspace-tiles">
          {(expanded ? tabWorkspaces : tabWorkspaces.slice(0, 6)).map((workspace) => (
            <button
              key={workspace.id}
              type="button"
              className={`run-row${attention.get(workspace.id) === "waiting" ? " needs-you" : ""}${draggingWorkspaceId === workspace.id ? " is-dragging" : ""}`}
              draggable={categories.length > 0}
              data-home={`workspace-${workspace.id}`}
              onDragStart={(event) => {
                event.dataTransfer.setData(WORKSPACE_MIME, workspace.id);
                event.dataTransfer.effectAllowed = "move";
                setDraggingWorkspaceId(workspace.id);
              }}
              onDragEnd={() => setDraggingWorkspaceId(null)}
              onClick={() => onOpen(workspace.id)}
            >
              <FolderOpen size={14} className="accent-text" />
              <span className="vstack grow" style={{ gap: 1 }}>
                <span className="title truncate">{workspace.name}</span>
                <span className={`meta truncate${privacyOn ? " privacy-masked" : ""}`}>
                  {privacyOn ? maskPath(workspace.path, home) : tildify(workspace.path, home)}
                </span>
              </span>
              <WorkspaceState mark={workspaceMark(workspace.id, live, attention)} count={liveIn(workspace.id)} />
            </button>
          ))}
        </div>
      )}
    </>
  );
}

// Keep the scroll position and the originating button for Back, only for this window.
const homePlaces = new WeakMap<Route, { top: number; button?: string }>();

export function HomeView() {
  const t = useT();
  const { go, route } = useNav();
  const scroller = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const page = scroller.current;
    if (!page) return;
    const place = homePlaces.get(route);
    if (place) {
      page.scrollTop = place.top;
      if (place.button && document.activeElement === document.body) {
        const target = page.querySelector<HTMLElement>(`[data-home="${CSS.escape(place.button)}"]`);
        (target ?? page).focus({ preventScroll: true });
        target?.scrollIntoView({ block: "nearest" });
      }
    }
    return () => {
      const active = document.activeElement;
      const button = active instanceof HTMLElement && page.contains(active) ? active.dataset.home : undefined;
      homePlaces.set(route, { top: page.scrollTop, button });
    };
  }, [route]);
  const { active: privacyOn } = usePrivacy();
  const now = useNow(10_000);
  const inbox = useInbox().data ?? [];
  const copies = useOrchestrator().data?.copies ?? [];
  const live = useLive().data ?? [];
  const routines = useRoutines().data ?? [];
  const agents = useAgents().data ?? [];
  const workspaceFile = useWorkspaces().data;
  const workspaces = workspaceFile?.workspaces ?? [];
  const categories = workspaceFile?.categories ?? [];
  const engines = useEngines().data ?? [];
  const home = useAppInfo().data?.home ?? "";
  const since = useMemo(() => new Date(Date.now() - DAYS * 86_400_000).toISOString(), []);
  // Only the last two weeks, for the bars; new runs reload it, so the 30-second refresh is off.
  const recent = useQuery("home-activity", ["runs"], () => call("runs.list", { since, limit: 2000 }), { poll: false }).data ?? [];
  const [markAll, marking] = useAction(() => call("runs.markAllOpened"));
  // The newest runs of any age, for the first steps: one recorded, and one opened.
  const latestRuns = useQuery("home-first-runs", ["runs"], () => call("runs.list", { limit: 20 }), { poll: false }).data;
  // Any run ever opened: twenty new ones nobody opened yet (a swarm of agents) don't bring the steps back.
  const openedRuns = useQuery("home-first-opened", ["runs"], () => call("runs.list", { opened: true, limit: 1 }), { poll: false }).data;
  const settings = useSettings().data;

  const time = (iso: string) => fireTime(iso, t.language, now);
  const upcoming = useMemo(
    () =>
      routines
        .filter((routine) => routine.enabled && routine.nextFires.length)
        .map((routine) => ({ routine, at: routine.nextFires[0] }))
        .sort((a, b) => a.at.localeCompare(b.at))
        .slice(0, 5),
    [routines],
  );
  const available = useMemo(() => engines.filter((engine) => engine.available), [engines]);
  const dayKey = useMemo(() => new Date(now).toDateString(), [now]);
  const runsPerDay = useMemo(() => perDay(recent, DAYS, now), [recent, dayKey]);
  const hour = new Date(now).getHours();
  const greeting = t(hour < 5 ? "home.greeting.night" : hour < 12 ? "home.greeting.morning" : hour < 18 ? "home.greeting.afternoon" : "home.greeting.evening");
  const date = new Date(now).toLocaleDateString(t.language, { weekday: "short", day: "numeric", month: "short" });
  const clock = new Date(now).toLocaleTimeString(t.language, { hour: "2-digit", minute: "2-digit" });
  const steps = firstSteps({ workspaces: workspaces.length, runs: latestRuns ?? [], opened: Boolean(openedRuns?.length) });
  // Until the runs are read, the steps wait rather than flash in front of someone who has done them.
  const onboarding = latestRuns !== undefined && openedRuns !== undefined && !firstStepsDone(steps);
  const rail = settings?.rail;
  // The CLI the "Run a CLI" step starts: the default one when it is here, else the first found.
  const firstCli =
    (settings?.local.enabled && settings.local.active ? available.find((engine) => engine.local) : undefined) ??
    available.find((engine) => engine.id === settings?.defaultEngine) ??
    available[0] ??
    null;
  const lastWorkspace = workspaces.find((item) => item.id === workspaceFile?.lastWorkspaceId) ?? workspaces.at(-1) ?? null;
  const openWorkspace = (workspaceId: string) => {
    go({ view: "code", workspaceId });
    void call("workspaces.select", workspaceId).catch(() => undefined);
  };
  const runCli = () => {
    if (!lastWorkspace) {
      go({ view: "code" });
      return;
    }
    if (!firstCli) {
      go({ view: "settings", section: "engines" });
      return;
    }
    go({ view: "code", workspaceId: lastWorkspace.id });
    void startCliIn(lastWorkspace.id, firstCli.id);
  };
  const stepText = {
    folder: { title: t("first.home.folder.title"), body: t("home.setup.workspace.body"), go: t("home.setup.workspace.go"), icon: FolderPlus, onClick: () => go({ view: "code" }) },
    cli: {
      title: t("first.home.cli.title"),
      body: available.length ? t("first.home.cli.found", { list: available.map((engine) => engine.label).join(", ") }) : t("first.home.cli.none"),
      go: !lastWorkspace ? t("first.home.cli.folderFirst") : firstCli ? t("first.home.cli.go", { cli: firstCli.label }) : t("orch.openSettings"),
      icon: Play,
      onClick: runCli,
    },
    review: {
      title: t("first.home.review.title"),
      body: t("first.home.review.body"),
      go: t("first.home.review.go"),
      icon: History,
      onClick: () => go(latestRuns?.[0] ? { view: "runs", runId: latestRuns[0].id } : { view: "runs" }),
    },
  } as const;
  const keyFor = (view: RailView) => {
    const key = railKey(rail, view);
    return key ? <kbd>{key.replace("+", " ")}</kbd> : null;
  };
  const liveDoing = (session: LiveSession) => doingText(t, worthSaying(session.doing), now);
  /** A running CLI by its name; a plain shell by its number when its workspace has more than one. */
  const liveTitle = (session: (typeof live)[number]) => {
    const number = session.program ? null : shellNumber(session.ptyId, live);
    return session.program ?? (number ? `${t("common.shell")} ${number} · ${session.title}` : session.title);
  };
  const attention = useAttention();
  const marks = usePtyAttention();
  const tasks = useTasks().data ?? [];
  const chats = useChats(undefined).data ?? [];
  const waiting = useMemo(() => [...marks.values()].filter((mark) => mark.attention === "waiting").sort((a, b) => a.since - b.since), [marks]);
  const present = useMemo(() => new Set(live.map((session) => session.ptyId)), [live]);
  const waitingIds = useMemo(() => new Set(waiting.map((mark) => mark.ptyId)), [waiting]);
  const otherLive = useMemo(() => live.filter((session) => !waitingIds.has(session.ptyId)), [live, waitingIds]);
  const reviewTasks = useMemo(() => new Map(tasks.filter((task) => task.status === "review").map((task) => [task.id, task.lastRun?.id])), [tasks]);
  const inLine = useMemo(
    () =>
      [
        ...tasks.filter((task) => task.waiting).map((task) => ({ key: `task:${task.id}`, title: task.title, behind: task.waiting!.behind, since: task.waiting!.since, icon: KanbanSquare, to: { view: "tasks" as const, taskId: task.id } })),
        ...routines.filter((routine) => routine.waiting).map((routine) => ({ key: `routine:${routine.id}`, title: routine.name, behind: routine.waiting!.behind, since: routine.waiting!.since, icon: CalendarClock, to: { view: "routines" as const, routineId: routine.id } })),
      ].sort((a, b) => a.since.localeCompare(b.since)),
    [tasks, routines],
  );
  const contributions = useActivity().data;
  const graph = contributions && !contributions.error && contributions.days.length ? contributions : null;
  const number = (value: number) => value.toLocaleString(t.language);
  // The graph's 365 day labels are worked out once per graph and language, not on every clock tick.
  const source = graph?.source;
  const dayTip = useCallback(
    (day: string, count: number) => {
      const date = new Date(`${day}T12:00:00`).toLocaleDateString(t.language, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
      return t.count(source === "github" ? "home.activity.githubDay" : "home.activity.gitDay", count, { count: count.toLocaleString(t.language), date });
    },
    [t, source],
  );

  const status = [
    live.length ? t.count("home.status.live", live.length) : "",
    inbox.length ? t.count("home.status.review", inbox.length) : "",
    copies.length ? t.count("home.status.copies", copies.length) : "",
  ].filter(Boolean);
  const statusLine = (status.length ? status.join(" · ") : t("home.status.quiet")) + (upcoming[0] ? ` · ${t("home.status.next", { time: time(upcoming[0].at) })}` : "");

  return (
    <div className="main">
      <div className="page-body" ref={scroller} tabIndex={-1}>
        <div className={onboarding ? "home-page" : "home-page home-return"}>
          <section className="home-hero">
            {graph ? (
              <div className="home-graph">
                <ContributionGraph days={graph.days} tip={dayTip} className="graph" />
                <div className="home-graph-caption">
                  {t.count(graph.source === "github" ? "home.activity.github" : "home.activity.git", graph.total, { count: number(graph.total) })}
                  {" · "}
                  {graph.source === "github" && graph.login ? (
                    <button type="button" onClick={() => void call("app.openExternal", `https://github.com/${graph.login}`)}>
                      {privacyOn ? "github.com/••••" : `github.com/${graph.login}`}
                    </button>
                  ) : (
                    <button type="button" onClick={() => go({ view: "settings" })} {...tipProps(t("home.activity.gitTip"))}>
                      {t.count("home.activity.workspaces", workspaces.length)}
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <PixelField className="home-drift" cols={52} rows={17} cell={12} size={7} from="right" />
            )}
            <PixelWordmark px={onboarding ? 7 : 6} className="wordmark" />
            <p className="home-when">
              {greeting} · <b>{date}</b> · {clock}
            </p>
            <p className="home-status">
              <Rich text={statusLine} />
            </p>
            {/* While setting up, the numbered steps below are the way in; these would only repeat them. */}
            {!onboarding && (
              <div className="home-actions">
                <Button data-home="resume" variant="primary" icon={FolderOpen} onClick={() => lastWorkspace ? openWorkspace(lastWorkspace.id) : go({ view: "code" })}>
                  <span className="truncate">{lastWorkspace ? t("home.resume", { name: lastWorkspace.name }) : t("home.action.workspace")}</span>
                  {keyFor("code")}
                </Button>
                <Button icon={Bot} onClick={() => go({ view: "agents" })}>
                  {t("rail.agents")}
                  {keyFor("agents")}
                </Button>
                <Button icon={MessagesSquare} onClick={() => go({ view: "chat" })}>
                  {t("home.action.chat")}
                  {keyFor("chat")}
                </Button>
              </div>
            )}
          </section>

          {onboarding && (
            <div className="home-steps">
              {steps.map((step, index) => {
                const text = stepText[step.key];
                return (
                  <button key={step.key} type="button" className={`home-step${step.done ? " done" : ""}`} onClick={text.onClick}>
                    <span className="num">
                      0{index + 1} {step.done ? `· ${t("home.setup.done")}` : ""}
                    </span>
                    <h3>{text.title}</h3>
                    <p>{text.body}</p>
                    <span className="go">{text.go} →</span>
                  </button>
                );
              })}
            </div>
          )}
          {/* A teammate and a quick chat come after a first result, not before it. */}
          {onboarding && agents.length === 0 && (
            <div className="home-later">
              <span className="home-later-label">{t("first.home.later")}</span>
              <button type="button" className="run-row home-later-item" onClick={() => go({ view: "agents" })}>
                <Bot size={14} className="accent-text" />
                <span className="vstack grow" style={{ gap: 1 }}>
                  <span className="title">{t("home.setup.agent.title")}</span>
                  <span className="meta">{t("home.setup.agent.body")}</span>
                </span>
              </button>
              <button type="button" className="run-row home-later-item" onClick={() => go({ view: "chat" })}>
                <MessagesSquare size={14} className="accent-text" />
                <span className="vstack grow" style={{ gap: 1 }}>
                  <span className="title">{t("home.setup.chat.title")}</span>
                  <span className="meta">{t("home.setup.chat.body")}</span>
                </span>
              </button>
            </div>
          )}

          <div className={`home-grid${inbox.length || copies.length || upcoming.length ? "" : " home-wide"}`}>
            <div>
              <div className="home-wait">
                {waiting.length > 0 && (
                  <>
                    <div className="section-title">
                      <BellRing size={13} /> {t("home.waiting.title")} <span className="count">{waiting.length}</span>
                    </div>
                    <HomeList name="waiting" items={waiting} limit={3} row={(mark) => (
                      <button key={mark.ptyId} data-home={mark.ptyId} type="button" className="run-row needs-you" onClick={() => go(routeForMark(mark, present.has(mark.ptyId)))}>
                        <BellRing size={14} className="accent-text" />
                        <span className="vstack grow" style={{ gap: 1 }}>
                          <span className="title truncate">{markWhere(mark, { chats, tasks, workspaces }) || mark.label}</span>
                          <span className="meta truncate">{markName(t, mark, { agents, chats, tasks, workspaces })}</span>
                        </span>
                        <span className="meta">
                          <TimeAgo iso={new Date(mark.since).toISOString()} />
                        </span>
                      </button>
                    )} />
                  </>
                )}
              </div>
              <div className="home-projects">
                <HomeWorkspacesSection
                  workspaces={workspaces}
                  categories={categories}
                  home={home}
                  live={live}
                  attention={attention}
                  onOpen={openWorkspace}
                />
                {inLine.length > 0 && (
                  <>
                    <div className="section-title">
                      <Hourglass size={13} /> {t("home.turns.title")}
                    </div>
                    <div className="vstack" style={{ gap: 6 }}>
                      {inLine.map((item) => (
                        <button key={item.key} type="button" className="run-row" onClick={() => go(item.to)}>
                          <item.icon size={14} className="accent-text" />
                          <span className="vstack grow" style={{ gap: 1 }}>
                            <span className="title truncate">{item.title}</span>
                            <span className="meta truncate">{t("turns.waitingShort", { names: writerNames(item.behind, agents) || t("turns.someone") })}</span>
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                )}
                {otherLive.length > 0 && (
                  <div className="section-title">
                    <TerminalSquare size={13} /> {t("home.live.title")} <span className="count">{otherLive.length}</span>
                  </div>
                )}
                {otherLive.length > 0 && (
                  <HomeList name="otherLive" items={otherLive} limit={5} row={(session) => (
                    <button
                      key={session.ptyId}
                      data-home={session.ptyId}
                      type="button"
                      className={`run-row${session.needsInput ? " needs-you" : ""}`}
                      onClick={() => {
                        if (session.origin === "agent-chat" && session.agentId && session.chatId) go({ view: "agents", agentId: session.agentId, tab: "chats", chatId: session.chatId });
                        else if (session.origin === "chat" && session.chatId) go({ view: "chat", chatId: session.chatId });
                        else if (session.origin === "task" && session.taskId) go({ view: "tasks", taskId: session.taskId });
                        else if (session.workspaceId) go({ view: "code", workspaceId: session.workspaceId, ptyId: session.ptyId });
                        else if (session.runId) go({ view: "runs", runId: session.runId });
                      }}
                    >
                      {session.kind === "shell" && !session.programEngineId ? (
                        <SquareTerminal size={14} className="faint" />
                      ) : (
                        <span className={`ws-state ${session.working ? "working" : "open"}`} {...tipProps(liveDoing(session) || (session.working ? t("ws.working") : t("home.live.quiet")))} />
                      )}
                      <span className="vstack grow" style={{ gap: 1 }}>
                        <span className="title truncate">{liveTitle(session)}</span>
                        <span className={`meta truncate${privacyOn ? " privacy-masked" : ""}`}>
                          {liveDoing(session) && `${liveDoing(session)} · `}
                          {session.program ? `${privacyOn ? maskSecrets(session.title) : session.title} · ` : ""}
                          {privacyOn ? maskPath(session.cwd, home) : tildify(session.cwd, home)}
                          {session.alsoHere?.length ? ` · ${t("occupancy.alsoHere", { names: writerNames(session.alsoHere, agents) })}` : ""}
                        </span>
                      </span>
                      <span className="meta">{duration(session.startedAt, null, now)}</span>
                    </button>
                  )} />
                )}

                {recent.length > 0 && (
                  <button type="button" className="home-activity" onClick={() => go({ view: "runs", filter: "all" })}>
                    <span className="value">{recent.length}</span>
                    <span className="label">{t.count("home.stat.runs", recent.length)}</span>
                    <span className="grow" />
                    <BlockBars values={runsPerDay} label={t("home.stat.runsChart")} />
                  </button>
                )}
              </div>
            </div>

            <div>
              <div className="home-reviews">
                {inbox.length > 0 && (
                  <>
                    <div className="section-title">
                      <History size={13} /> {t("home.review.title")} <span className="count">{inbox.length}</span>
                      <span className="grow" />
                      {inbox.length > 1 && (
                        <Button size="sm" variant="ghost" icon={CheckCheck} busy={marking} onClick={() => void markAll()}>
                          {t("home.review.markAll")}
                        </Button>
                      )}
                    </div>
                    <HomeList name="inbox" items={inbox} limit={4} row={(run) => {
                      const to = homeReviewRoute(run, reviewTasks);
                      return to.view === "tasks" ? (
                        <div className="home-task" key={run.id}>
                          <RunRow run={run} onClick={() => go(to)} />
                          <Button data-home={`record-${run.id}`} icon={History} tip={t("home.openRun", { title: run.title })} onClick={() => go({ view: "runs", runId: run.id })} />
                        </div>
                      ) : <RunRow key={run.id} run={run} onClick={() => go(to)} />;
                    }} />
                  </>
                )}

                {copies.length > 0 && (
                  <>
                    <div className="section-title">
                      <GitBranch size={13} /> {t("orch.toReview")} <span className="count">{copies.length}</span>
                    </div>
                    <HomeList name="copies" items={copies} limit={3} row={(copy) => {
                      const from = workspaces.find((item) => item.id === copy.workspaceId);
                      const engineLabel = engines.find((item) => item.id === copy.engineId)?.label ?? copy.engineId;
                      return (
                        <button key={copy.id} type="button" className="run-row" onClick={() => go({ view: "orchestrator", copyId: copy.id })}>
                          <GitBranch size={14} className="accent-text" />
                          <span className="vstack grow" style={{ gap: 1 }}>
                            <span className="title truncate">{copy.name}</span>
                            <span className="meta truncate">
                              {engineLabel}
                              {from ? ` · ${from.name}` : ""}
                            </span>
                          </span>
                          <span className="meta">{t("orch.review")}</span>
                        </button>
                      );
                    }} />
                  </>
                )}
              </div>
              <div className="home-upcoming">
                {upcoming.length > 0 && (
                  <div className="section-title">
                    <CalendarClock size={13} /> {t("home.next.title")}
                  </div>
                )}
                {upcoming.length > 0 && (
                  <div className="vstack" style={{ gap: 6 }}>
                    {upcoming.map(({ routine, at }) => (
                      <button key={routine.id} data-home={`routine-${routine.id}`} type="button" className={`run-row${routine.failing || routine.needsInput ? " needs-you" : ""}`} onClick={() => go({ view: "routines", routineId: routine.id })}>
                        <CalendarClock size={14} className="accent-text" />
                        <span className="vstack grow" style={{ gap: 1 }}>
                          <span className="title truncate">{routine.name}</span>
                          <span className="meta truncate">
                            {routine.agentName ?? t("home.next.missingAgent")} · {scheduleText(routine.schedule, t, routine.description)}
                          </span>
                        </span>
                        <span className="meta">{time(at)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
          <div className="home-clis">
            <div className="section-title">
              <SquareTerminal size={13} /> {t("home.clis.title")}
              <span className="grow" />
              <Button size="sm" variant="ghost" onClick={() => go({ view: "settings", section: "engines" })}>
                {t("home.clis.manage")}
              </Button>
            </div>
            {available.length === 0 ? (
              <div className="home-empty hstack" style={{ gap: 10 }}>
                <span className="grow">{t("home.clis.none")}</span>
                <Button size="sm" icon={Settings} onClick={() => go({ view: "settings", section: "engines" })}>
                  {t("orch.openSettings")}
                </Button>
              </div>
            ) : (
              <div className="cli-chips">
                {available.map((engine) => (
                  <span
                    key={engine.id}
                    className="cli-chip"
                    {...tipProps(engine.path ? (privacyOn ? maskPath(engine.path, home) : tildify(engine.path, home)) : engine.bin)}
                  >
                    <span className="pixel" />
                    {engine.label}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
