import { Activity, CheckCheck, CircleHelp, Cloud, EyeOff, Laptop, Settings as SettingsIcon, Pause, PictureInPicture2, SlidersHorizontal, TerminalSquare, Volume2, VolumeX } from "lucide-react";
import { Component, lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { BrowserCommand, LockState, UsagePeriod } from "../shared/api.js";
import { isLocalConfigured } from "../shared/local.js";
import { vibyUse } from "./viby-route.js";
import { duration, tildify } from "../shared/text.js";
import { call, on, resetQueryCache, useAgents, useAppInfo, useChats, useEngines, useInbox, useLive, useNow, useOrchestrator, usePlans, useSettings, useTasks, useUpdate, useUsage, useWorkspaces } from "./api.js";
import { compactTokens, hottestPlan, PLAN_NAMES, PlanPanel, USAGE_PERIODS, UsageMeter, UsagePanel, usageToday } from "./components/Usage.js";
import { useBrowserSound } from "./browser-sound.js";
import { useActivityPings } from "./activity.js";
import { clearPlace, marksIn, usePtyAttention, usePtyInView, useWorkspaceInView, type AttentionMark, type MarkPlace } from "./attention.js";
import { HelpPopover, ProblemActions, useProblemNotice } from "./components/Help.js";
import { LockScreen } from "./components/LockScreen.js";
import { RestartToFinish } from "./components/RestartToFinish.js";
import { TOGGLE_PANEL_EVENT } from "./components/SidePanel.js";
import { StepUpModal } from "./components/StepUpModal.js";
import { TooltipLayer, tipProps } from "./components/Tooltip.js";
import {
  OPEN_LOCKDOWN_EVENT,
  OPEN_ORCHESTRATOR_EVENT,
  OPEN_SWITCHER_EVENT,
  SHOW_SHORTCUTS_EVENT,
  SHOW_UPDATE_EVENT,
  SHOW_WHICH_ONE_EVENT,
  START_TOUR_EVENT,
  tourOf,
  type TourKind,
} from "./events.js";
import { isStaleChunk, markUpdated, preloadWhenIdle } from "./update-state.js";
import { markNews, markWhere, SessionWatch } from "./watch.js";
import { MainNotices } from "./notices.js";
import { ReminderCards } from "./reminders.js";
import { ProactiveCallCard } from "./proactive-call.js";
import { CallBar, TOGGLE_CALL_EVENT, VibyRailButton } from "./call.js";
import { mouseDictateButton, VoiceLayer } from "./voice.js";
import { Button, ConfirmDialog, Empty, Logo, Menu, Popover, Segmented, Skeleton, Toasts } from "./components/ui.js";
import { applyLanguageSetting, t as translateNow, useT } from "./i18n/index.js";
import { coreText } from "./core-text.js";
import { maskPath, PrivacyProvider, usePrivacy } from "./privacy.js";
import { PINNED, railViews, type RailView } from "./rail.js";
import { ConfirmProvider, isRoute, landOnHomeAfterUpdate, NavProvider, ToastProvider, useNav, useToast, type ViewName } from "./state.js";
import { StepUpProvider } from "./step-up.js";
import { overlayOpen } from "./overlays.js";
import { numberedKeys, runShortcut, shortcutKeys, type ShortcutAction, type ShortcutIdIn } from "./shortcuts.js";
import { CODE_LAZY_FILES, CodeView } from "./views/Code.js";
import { HomeView } from "./views/Home.js";
import { waitingBesides, WatchEye, watchTip } from "./views/orchestrator/watch-badge.js";

// Home is the first screen and Code stays mounted to keep its terminals and background session
// restoration; the other views, Code's on-demand panels/dialogs, and heavy overlays load the first
// time they're opened or in the first quiet moment after start (preloadWhenIdle), so an update
// that replaces files on disk can't leave this window without them.
const VIEW_FILES = {
  agents: () => import("./views/Agents.js"),
  chat: () => import("./views/Chat.js"),
  tasks: () => import("./views/Tasks.js"),
  routines: () => import("./views/Routines.js"),
  skills: () => import("./views/Skills.js"),
  runs: () => import("./views/Runs.js"),
  orchestrator: () => import("./views/Orchestrator.js"),
  browser: () => import("./views/Browser.js"),
  remote: () => import("./views/Remote.js"),
  settings: () => import("./views/Settings.js"),
};
const LAZY_SHELL_FILES = {
  tour: () => import("./components/Tour.js"),
  switcher: () => import("./components/Switcher.js"),
  shortcuts: () => import("./components/ShortcutsModal.js"),
  whichOne: () => import("./components/WhichOne.js"),
  update: () => import("./components/Update.js"),
  lockdown: () => import("./components/security/LockdownModal.js"),
};
const AgentsView = lazy(() => VIEW_FILES.agents().then((module) => ({ default: module.AgentsView })));
const ChatView = lazy(() => VIEW_FILES.chat().then((module) => ({ default: module.ChatView })));
const TasksView = lazy(() => VIEW_FILES.tasks().then((module) => ({ default: module.TasksView })));
const RoutinesView = lazy(() => VIEW_FILES.routines().then((module) => ({ default: module.RoutinesView })));
const SkillsView = lazy(() => VIEW_FILES.skills().then((module) => ({ default: module.SkillsView })));
const RunsView = lazy(() => VIEW_FILES.runs().then((module) => ({ default: module.RunsView })));
const OrchestratorView = lazy(() => VIEW_FILES.orchestrator().then((module) => ({ default: module.OrchestratorView })));
const OrchestratorBar = lazy(() => VIEW_FILES.orchestrator().then((module) => ({ default: module.OrchestratorBar })));
const BrowserView = lazy(() => VIEW_FILES.browser().then((module) => ({ default: module.BrowserView })));
const RemoteView = lazy(() => VIEW_FILES.remote().then((module) => ({ default: module.RemoteView })));
const SettingsView = lazy(() => VIEW_FILES.settings().then((module) => ({ default: module.SettingsView })));
const Tour = lazy(() => LAZY_SHELL_FILES.tour().then((module) => ({ default: module.Tour })));
const Switcher = lazy(() => LAZY_SHELL_FILES.switcher().then((module) => ({ default: module.Switcher })));
const ShortcutsModal = lazy(() => LAZY_SHELL_FILES.shortcuts().then((module) => ({ default: module.ShortcutsModal })));
const WhichOneSheet = lazy(() => LAZY_SHELL_FILES.whichOne().then((module) => ({ default: module.WhichOneSheet })));
const UpdateSheet = lazy(() => LAZY_SHELL_FILES.update().then((module) => ({ default: module.UpdateSheet })));
const LockdownModal = lazy(() => LAZY_SHELL_FILES.lockdown().then((module) => ({ default: module.LockdownModal })));

const UNLOCKED_FALLBACK: LockState = {
  locked: false,
  enabled: false,
  hasPasscode: false,
  passcodeKind: null,
  systemAuthAllowed: false,
  systemAuth: { available: false, fingerprint: false, backend: "none", reason: null },
  reason: null,
  lockedAt: null,
  cooldownMs: 0,
  failedAttempts: 0,
  language: "system",
  runningCount: 0,
  remotePaused: false,
};

/**
 * Top-level App Lock gate: mounts ONLY `<LockScreen />` while main process reports locked,
 * guaranteeing zero workspace, terminal, or settings DOM exists underneath.
 */
export function LockGate({ initialState, children }: { initialState?: LockState | null; children: ReactNode }) {
  const [lockState, setLockState] = useState<LockState | null>(initialState ?? null);
  const wasLockedRef = useRef<boolean>(initialState?.locked ?? false);

  useEffect(() => {
    if (initialState !== undefined) return;
    let alive = true;
    const apply = (next: LockState) => {
      if (!alive) return;
      if (next.locked && !wasLockedRef.current) resetQueryCache();
      wasLockedRef.current = next.locked;
      setLockState(next);
    };
    const off = typeof window !== "undefined" && window.vibeforge ? on("security-lock", apply) : () => undefined;
    void call("security.lockState")
      .then(apply)
      .catch(() => {
        if (alive) setLockState(UNLOCKED_FALLBACK);
      });
    return () => {
      alive = false;
      off();
    };
  }, [initialState]);

  const refreshLockState = useCallback(() => {
    void call("security.lockState")
      .then((next) => {
        if (next.locked && !wasLockedRef.current) resetQueryCache();
        wasLockedRef.current = next.locked;
        setLockState(next);
      })
      .catch(() => undefined);
  }, []);

  if (!lockState) {
    return <div className="lock-boot" aria-busy="true" />;
  }

  if (lockState.locked) {
    return (
      <>
        <LockScreen state={lockState} onUnlocked={refreshLockState} />
        {typeof document !== "undefined" && <TooltipLayer />}
      </>
    );
  }

  return <>{children}</>;
}

export function App() {
  return (
    <LockGate>
      <NavProvider>
        <ToastProvider>
          <ConfirmProvider>
            {/* Step-Up outside Privacy: turning Streamer Mode off asks the passcode where Step-Up Auth is on. */}
            <StepUpProvider>
              <PrivacyProvider>
                <Shell />
                <Toasts />
                <ConfirmDialog />
                <StepUpModal />
                <TooltipLayer />
              </PrivacyProvider>
            </StepUpProvider>
          </ConfirmProvider>
        </ToastProvider>
      </NavProvider>
    </LockGate>
  );
}

/** Isolated from Shell so orchestrator streaming updates never re-render the app root or CodeView. */
const VibyActingOverlay = memo(function VibyActingOverlay() {
  const { push } = useToast();
  const orchView = useOrchestrator().data;
  const runningComputerStep = orchView?.turns.find((turn) => turn.plan === "running")?.steps?.find((step) => step.kind === "computer" && step.state === "running");
  const isComputerRunning = orchView?.activity?.kind === "computer" || Boolean(runningComputerStep);
  const actingLabel = (orchView?.activity?.kind === "computer" ? orchView.activity.label : runningComputerStep?.asked) || "";
  const canAbortVibyRef = useRef(false);
  canAbortVibyRef.current = Boolean(orchView?.thinking || isComputerRunning);
  const lastEscRef = useRef(0);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
      const now = performance.now();
      if (canAbortVibyRef.current && now - lastEscRef.current <= 450) {
        lastEscRef.current = 0;
        event.preventDefault();
        void call("orchestrator.abortRun").catch(() => undefined);
        push("info", translateNow("viby.stoppedToast"));
        return;
      }
      lastEscRef.current = now;
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [push]);

  if (!isComputerRunning) return null;
  return (
    <div className="viby-acting-pill-wrap" role="status" aria-live="polite" data-testid="viby-acting-pill">
      <div className="viby-acting-pill">
        <span className="viby-acting-dot" aria-hidden />
        <span className="viby-acting-label truncate">{actingLabel || translateNow("orch.computer")}</span>
        <span className="viby-acting-hint">{translateNow("viby.actingPillHint")}</span>
        <Button
          size="sm"
          variant="danger"
          onClick={() => {
            void call("orchestrator.abortRun").catch(() => undefined);
            push("info", translateNow("viby.stoppedToast"));
          }}
        >
          {translateNow("viby.actingPillStop")}
        </Button>
      </div>
    </div>
  );
});

/** Isolated from Shell so terminal/workspace focus changes don't re-render the app root. */
const LookingReporter = memo(function LookingReporter({ view }: { view: ViewName }) {
  const workspaceInView = useWorkspaceInView();
  const codePty = usePtyInView("code");
  useEffect(() => {
    const code = view === "code";
    void call("app.looking", { view, ...(code && workspaceInView ? { workspaceId: workspaceInView } : {}), ...(code && codePty ? { ptyId: codePty } : {}) }).catch(() => undefined);
  }, [view, workspaceInView, codePty]);
  return null;
});

function Shell() {
  const { route, go, open, back, forward } = useNav();
  const { push, fail } = useToast();
  const { toggle: togglePrivacy } = usePrivacy();
  useEffect(() => preloadWhenIdle([...Object.values(VIEW_FILES), ...Object.values(LAZY_SHELL_FILES), ...Object.values(CODE_LAZY_FILES)]), []);
  const [switcher, setSwitcher] = useState(false);
  const [orchestrator, setOrchestrator] = useState(false);
  const [lockdown, setLockdown] = useState(false);
  const [browserVisited, setBrowserVisited] = useState(route.view === "browser");
  const showBrowser = browserVisited || route.view === "browser";
  const closeSwitcher = useCallback(() => setSwitcher(false), []);
  const closeOrchestrator = useCallback(() => setOrchestrator(false), []);
  const closeLockdown = useCallback(() => setLockdown(false), []);
  const viewRef = useRef(route.view);
  viewRef.current = route.view;
  // In its own view the bar has nothing to add; leaving the view doesn't bring it back.
  useEffect(() => {
    if (route.view === "orchestrator") setOrchestrator(false);
    if (route.view === "browser") setBrowserVisited(true);
  }, [route.view]);
  const problem = useProblemNotice();
  const workspaces = useWorkspaces().data?.workspaces ?? [];
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const settingsData = useSettings().data;
  const rail = settingsData?.rail;
  const railPosition: "left" | "top" = rail?.position === "top" ? "top" : "left";
  const railRef = useRef(rail);
  railRef.current = rail;
  useLayoutEffect(() => {
    document.documentElement.dataset.rail = railPosition;
  }, [railPosition]);
  const lockEnabledRef = useRef(false);
  lockEnabledRef.current = Boolean(settingsData?.security.lockEnabled);
  const togglePrivacyRef = useRef(togglePrivacy);
  togglePrivacyRef.current = togglePrivacy;

  // What the person does in the window, for App Lock's idle timer (the window's own refreshes don't count).
  useActivityPings(Boolean(settingsData?.security.lockEnabled));

  useEffect(() => {
    // The app's own keys (shortcuts.ts), tried in this order. They work over menus and dialogs too.
    const actions = {
      "app.views": (event) => {
        const item = railViews(railRef.current).visible[Number(event.key) - 1];
        if (!item) return false;
        open(item.view);
      },
      "app.settings": () => go({ view: "settings" }),
      "app.workspaces": (event) => {
        const workspace = workspacesRef.current[Number(event.code.slice(5)) - 1];
        if (!workspace) return false;
        go({ view: "code", workspaceId: workspace.id });
      },
      "app.back": () => back(),
      "app.forward": () => forward(),
      "app.switcher": () => setSwitcher((open) => !open),
      "app.orchestrator": () => {
        setSwitcher(false);
        if (viewRef.current !== "orchestrator") setOrchestrator((open) => !open);
      },
      "app.call": () => void window.dispatchEvent(new Event(TOGGLE_CALL_EVENT)),
      "app.shortcuts": () => void window.dispatchEvent(new Event(SHOW_SHORTCUTS_EVENT)),
      "app.panel": () => void window.dispatchEvent(new Event(TOGGLE_PANEL_EVENT)),
      "app.lock": () => {
        if (lockEnabledRef.current) {
          void call("security.lock", "manual").catch(() => undefined);
        } else {
          push("info", translateNow("lock.notEnabledToast"), translateNow("lock.notEnabledBody"));
        }
      },
      "app.privacy": () => {
        void togglePrivacyRef.current();
      },
      "app.lockdown": () => setLockdown(true),
      "app.devtools": () => void call("app.toggleDevTools").catch((error: unknown) => fail(error)),
    } satisfies Record<ShortcutIdIn<"app">, ShortcutAction>;
    const onKey = (event: KeyboardEvent) => {
      runShortcut(event, actions, overlayOpen);
    };
    // A mouse's side buttons: back and forward, wherever the pointer is (terminals included).
    const onMouse = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      // A side button picked for dictation (Settings → Voice) is the voice layer's.
      if (event.button === mouseDictateButton()) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.type === "mouseup") (event.button === 3 ? back : forward)();
    };
    const showSwitcher = () => setSwitcher(true);
    window.addEventListener(OPEN_SWITCHER_EVENT, showSwitcher);
    const showOrchestrator = () => setOrchestrator(true);
    window.addEventListener(OPEN_ORCHESTRATOR_EVENT, showOrchestrator);
    const showLockdown = () => setLockdown(true);
    window.addEventListener(OPEN_LOCKDOWN_EVENT, showLockdown);
    const offSwitcher = on("open-switcher", showSwitcher);
    // Shift+wheel slides the desk sideways when a tile is narrower than the page.
    const onWheel = (event: WheelEvent) => {
      if (!event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      const stage = document.querySelector(".stage");
      if (!(stage instanceof HTMLElement) || stage.scrollWidth <= stage.clientWidth) return;
      stage.scrollLeft += event.deltaY || event.deltaX;
      event.preventDefault();
      event.stopPropagation();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    window.addEventListener("mousedown", onMouse, true);
    window.addEventListener("mouseup", onMouse, true);
    const offRun = on("open-run", ({ runId }) => go({ view: "runs", runId }));
    const offWorkspace = on("open-workspace", ({ workspaceId }) => go({ view: "code", workspaceId }));
    // A waiter picked in the tray, or a notification clicked: the place this page named itself.
    const offRoute = on("open-route", ({ route }) => {
      if (isRoute(route)) go(route);
    });
    // The terminal host stopping is a problem to report: the notice stays, with the diagnostics and the bug form.
    const offCrash = on("host-crash", (message) => problem(translateNow("app.hostProblem"), coreText(message)));
    // A host that failed before this page was listening (it starts alongside the window), and
    // landing back on Home when the profile just updated to a new version.
    void call("app.info")
      .then((info) => {
        if (landOnHomeAfterUpdate(info.version)) go({ view: "home" });
        if (!info.hostRunning) problem(translateNow("app.hostProblem"), info.hostError ? coreText(info.hostError) : translateNow("app.hostDown"));
      })
      .catch(() => undefined);
    return () => {
      window.removeEventListener(OPEN_SWITCHER_EVENT, showSwitcher);
      window.removeEventListener(OPEN_ORCHESTRATOR_EVENT, showOrchestrator);
      window.removeEventListener(OPEN_LOCKDOWN_EVENT, showLockdown);
      offSwitcher();
      offRoute();
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("wheel", onWheel, { capture: true });
      window.removeEventListener("mousedown", onMouse, true);
      window.removeEventListener("mouseup", onMouse, true);
      offRun();
      offWorkspace();
      offCrash();
    };
  }, [go, open, back, forward, problem, push, fail]);

  return (
    <div className="app" data-rail={railPosition}>
      <Guides />
      <VoiceLayer />
      <CallBar />
      <SessionWatch />
      <LookingReporter view={route.view} />
      <MainNotices vibyShown={orchestrator || (route.view === "orchestrator" && !route.copyId)} />
      <ReminderCards />
      <ProactiveCallCard />
      <VibyActingOverlay />
      {(switcher || orchestrator || lockdown) && (
        <CrashBoundary>
          <Suspense fallback={null}>
            {switcher && <Switcher onClose={closeSwitcher} />}
            {orchestrator && <OrchestratorBar onClose={closeOrchestrator} />}
            {lockdown && <LockdownModal onClose={closeLockdown} />}
          </Suspense>
        </CrashBoundary>
      )}
      <Rail position={railPosition} />
      <main className="stage">
        <CrashBoundary key={route.view}>
          <Suspense fallback={<ViewLoading />}>
          {route.view === "home" && <HomeView />}
          {route.view === "agents" && <AgentsView route={route} />}
          {route.view === "chat" && <ChatView route={route} />}
          {route.view === "tasks" && <TasksView route={route} />}
          {route.view === "routines" && <RoutinesView route={route} />}
          {route.view === "skills" && <SkillsView route={route} />}
          {route.view === "runs" && <RunsView route={route} />}
          {route.view === "orchestrator" && <OrchestratorView />}
          {route.view === "remote" && <RemoteView route={route} />}
          {route.view === "settings" && <SettingsView route={route} />}
          </Suspense>
        </CrashBoundary>
        <CrashBoundary>
          <CodeView active={route.view === "code"} route={route.view === "code" ? route : null} />
        </CrashBoundary>
        {showBrowser && (
          <CrashBoundary>
            <Suspense fallback={route.view === "browser" ? <ViewLoading /> : null}>
              <BrowserView active={route.view === "browser"} />
            </Suspense>
          </CrashBoundary>
        )}
      </main>
    </div>
  );
}

/** The welcome tour (first launch, or replayed from Help) and the shortcut sheet. */
const Guides = memo(function Guides() {
  const { fail } = useToast();
  const settings = useSettings().data;
  const appPath = useAppInfo().data?.appPath ?? "";
  const [tour, setTour] = useState<TourKind | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const [whichOne, setWhichOne] = useState(false);
  const [update, setUpdate] = useState(false);
  const autoOpened = useRef(false);

  useEffect(() => applyLanguageSetting(settings?.language ?? "system"), [settings?.language]);

  useEffect(() => {
    if (!settings || autoOpened.current) return;
    autoOpened.current = true;
    if (!settings.tourDone) setTour("short");
  }, [settings]);

  useEffect(() => {
    const start = (event: Event) => {
      setShortcuts(false);
      setWhichOne(false);
      setTour(tourOf(event));
    };
    const keys = () => setShortcuts((open) => !open);
    const showWhich = () => setWhichOne(true);
    const showUpdate = () => setUpdate(true);
    window.addEventListener(START_TOUR_EVENT, start);
    window.addEventListener(SHOW_SHORTCUTS_EVENT, keys);
    window.addEventListener(SHOW_WHICH_ONE_EVENT, showWhich);
    window.addEventListener(SHOW_UPDATE_EVENT, showUpdate);
    return () => {
      window.removeEventListener(START_TOUR_EVENT, start);
      window.removeEventListener(SHOW_SHORTCUTS_EVENT, keys);
      window.removeEventListener(SHOW_WHICH_ONE_EVENT, showWhich);
      window.removeEventListener(SHOW_UPDATE_EVENT, showUpdate);
    };
  }, []);

  const closeTour = useCallback(() => {
    setTour(null);
    void call("settings.save", { tourDone: true }).catch((error: unknown) => fail(error, translateNow("settings.saveFailed")));
  }, [fail]);
  const closeShortcuts = useCallback(() => setShortcuts(false), []);
  const closeWhichOne = useCallback(() => setWhichOne(false), []);
  const closeUpdate = useCallback(() => setUpdate(false), []);

  if (!tour && !shortcuts && !whichOne && !update) return null;
  return (
    <CrashBoundary>
      <Suspense fallback={null}>
        {tour && <Tour key={tour} kind={tour} onClose={closeTour} />}
        {shortcuts && !tour && <ShortcutsModal onClose={closeShortcuts} />}
        {whichOne && !tour && <WhichOneSheet initialOpen onClose={closeWhichOne} />}
        {update && !tour && <UpdateSheet appPath={appPath} onClose={closeUpdate} />}
      </Suspense>
    </CrashBoundary>
  );
});

/** The dot on a rail button while something in that view wants you: amber and breathing when one waits, green when they only finished. */
function RailDot({ marks }: { marks: readonly AttentionMark[] }) {
  if (!marks.length) return null;
  return <span className={`rail-dot${marks.some((mark) => mark.attention === "waiting") ? " waiting" : " done"}`} aria-hidden />;
}

/** The rail buttons that carry marks, and the place each shows. */
const MARK_PLACES: Partial<Record<ViewName, MarkPlace>> = { code: "code", agents: "agents", chat: "chat", tasks: "tasks" };
/** Marks named in a rail button's tooltip before "and N more". */
const MARKS_NAMED = 2;

const Rail = memo(function Rail({ position }: { position: "left" | "top" }) {
  const tipSide = position === "top" ? "bottom" : "right";
  const t = useT();
  const { fail } = useToast();
  const { route, go, open } = useNav();
  const { active: privacyOn, toggle: togglePrivacy } = usePrivacy();
  const update = useUpdate().data;
  const waiting = update?.available && update.latest ? update.latest.version : null;
  const inbox = useInbox().data ?? [];
  const orch = useOrchestrator().data;
  const copies = orch?.copies?.length ?? 0;
  // The ones that wait for you: not one that Viby is answering by itself just now.
  const questions = orch?.turns.filter(({ note }) => note?.crew?.pending && !note.crew.alone).length ?? 0;
  const watch = orch?.watch;
  const besides = orch ? waitingBesides(orch) : 0;
  const tasks = useTasks().data ?? [];
  const live = useLive().data ?? [];
  const ptyAttention = usePtyAttention();
  const names = { agents: useAgents().data, chats: useChats(undefined).data, workspaces: useWorkspaces().data?.workspaces, tasks };
  const usage = useUsage().data;
  const plans = usePlans().data;
  const tokensToday = usageToday(usage).today;
  const hotPlan = hottestPlan(plans);
  const review = tasks.filter((task) => task.status === "review").length;
  const [liveAnchor, setLiveAnchor] = useState<HTMLElement | null>(null);
  const [helpAnchor, setHelpAnchor] = useState<HTMLElement | null>(null);
  const [viewMenu, setViewMenu] = useState<{ view: RailView; anchor: HTMLElement } | null>(null);
  const settingsData = useSettings().data;
  const rail = settingsData?.rail;
  const local = settingsData?.local;
  const engines = useEngines().data ?? [];
  const viby = settingsData ? vibyUse(settingsData, engines, t).label : "";
  const { visible } = railViews(rail);
  const playing = useBrowserSound();
  const browserCommand = (command: BrowserCommand, tabId: string) => void call("browser.command", command, tabId).catch((error: unknown) => fail(error));
  const hide = (view: RailView) => void call("settings.save", { rail: { order: rail?.order ?? [], hidden: [...(rail?.hidden ?? []), view], position: rail?.position ?? "left" } }).catch((error: unknown) => fail(error, t("settings.saveFailed")));

  // One marker for the open view, which slides from button to button instead of jumping.
  const viewsRef = useRef<HTMLDivElement>(null);
  const lastPosRef = useRef(position);
  const [marker, setMarker] = useState<{ box: { offset: number; size: number } | null; glides: boolean }>({ box: null, glides: false });
  useLayoutEffect(() => {
    const nav = viewsRef.current;
    if (!nav) return;
    const flipped = lastPosRef.current !== position;
    lastPosRef.current = position;
    const place = () => {
      const current = nav.querySelector<HTMLElement>('.rail-btn[aria-current="page"]');
      if (current) {
        if (position === "top") {
          const right = current.offsetLeft + current.offsetWidth;
          if (current.offsetLeft < nav.scrollLeft) nav.scrollLeft = current.offsetLeft;
          else if (right > nav.scrollLeft + nav.clientWidth) nav.scrollLeft = right - nav.clientWidth;
        } else {
          const bottom = current.offsetTop + current.offsetHeight;
          if (current.offsetTop < nav.scrollTop) nav.scrollTop = current.offsetTop;
          else if (bottom > nav.scrollTop + nav.clientHeight) nav.scrollTop = bottom - nav.clientHeight;
        }
      }
      const box = current
        ? position === "top"
          ? { offset: current.offsetLeft + 8, size: Math.max(8, current.offsetWidth - 16) }
          : { offset: current.offsetTop + 9, size: Math.max(8, current.offsetHeight - 18) }
        : null;
      setMarker((prev) =>
        !flipped && prev.box?.offset === box?.offset && prev.box?.size === box?.size
          ? prev
          : // First placement or layout flip lands in place; switching views glides.
            { box, glides: !flipped && prev.box !== null && box !== null },
      );
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [position, route.view, visible.map((item) => item.view).join()]);

  /** What wants you in a view: its terminals that wait or finished out of sight, waiting ones first. */
  const attentionFor = (view: ViewName): AttentionMark[] => {
    const place = MARK_PLACES[view];
    if (!place) return [];
    const marks = marksIn(ptyAttention, place);
    return [...marks.filter((mark) => mark.attention === "waiting"), ...marks.filter((mark) => mark.attention === "done")];
  };
  /** Who those are, for the tooltip: "Claude Code is waiting for you · VibeForge". */
  const marksTip = (marks: readonly AttentionMark[]): string => {
    const lines = marks.slice(0, MARKS_NAMED).map((mark) => {
      const news = markNews(t, mark, names);
      const where = markWhere(mark, names);
      return where ? `${news} · ${where}` : news;
    });
    if (marks.length > MARKS_NAMED) lines.push(t("home.waiting.more", { count: marks.length - MARKS_NAMED }));
    return lines.join(" · ");
  };

  /** What a badge counts, said in the tooltip: each view's badge has its own meaning. */
  const badgeTip = (view: ViewName, count: number): string =>
    view === "tasks"
      ? t.count("rail.tip.tasksReview", count, { count })
      : view === "orchestrator"
        ? [copies && t.count("orch.reviewCount", copies, { count: copies }), questions && t("orch.crew.pending", { count: questions })].filter(Boolean).join(" · ")
        : t.count("home.status.review", count, { count }).replaceAll("**", "");

  const badge = (view: ViewName): number => {
    if (view === "runs") return inbox.length;
    if (view === "tasks") return review;
    if (view === "orchestrator") return copies + questions + besides;
    return 0;
  };

  return (
    <nav className="rail" aria-label={t("app.views")}>
      <button type="button" className="rail-logo" aria-label={t("switcher.title")} {...tipProps(t("switcher.title"), { kbd: shortcutKeys("app.switcher"), side: tipSide })} onClick={() => window.dispatchEvent(new Event(OPEN_SWITCHER_EVENT))}>
        <Logo size={22} />
      </button>
      <div className="rail-views" ref={viewsRef}>
        <span
          className={`rail-marker${marker.glides ? " glides" : ""}`}
          style={
            marker.box
              ? position === "top"
                ? { transform: `translateX(${marker.box.offset}px)`, width: marker.box.size }
                : { transform: `translateY(${marker.box.offset}px)`, height: marker.box.size }
              : { opacity: 0 }
          }
          aria-hidden
        />
        {visible.map((item, index) => {
          const count = badge(item.view);
          const marks = attentionFor(item.view);
          const onWatch = item.view === "orchestrator" ? watch : undefined;
          // What only an icon or a colour says otherwise.
          const news = [onWatch && watchTip(t, onWatch, besides), marks.length > 0 && marksTip(marks)].filter(Boolean).join(" · ");
          const sounds = item.view === "browser" ? playing : null;
          const tip = [t(item.tip), sounds ? t("rail.tip.playing", { title: privacyOn ? "•••" : sounds.title }) : "", count > 0 ? badgeTip(item.view, count) : "", news].filter(Boolean).join(" · ");
          return (
            <button
              key={item.view}
              type="button"
              className={`rail-btn${marks.some((mark) => mark.attention === "waiting") ? " wants-you" : ""}`}
              aria-current={route.view === item.view ? "page" : undefined}
              aria-label={t(item.label)}
              aria-description={news || undefined}
              {...tipProps(tip, { kbd: index < 9 ? numberedKeys("app.views", index + 1) : undefined, side: tipSide })}
              onClick={() => open(item.view)}
              onContextMenu={(event) => {
                event.preventDefault();
                setViewMenu({ view: item.view, anchor: event.currentTarget });
              }}
            >
              <item.icon size={19} strokeWidth={1.9} />
              <span>{t(item.label)}</span>
              <WatchEye watch={onWatch} />
              {sounds && <Volume2 size={11} className="rail-sound" aria-hidden />}
              {count > 0 && <span className="rail-badge">{count > 99 ? "99+" : count}</span>}
              <RailDot marks={marks} />
            </button>
          );
        })}
      </div>
      <div className="rail-foot">
        {privacyOn && (
          <button
            type="button"
            className="rail-btn privacy-active"
            aria-pressed="true"
            aria-label={t("rail.privacy")}
            {...tipProps(t("rail.tip.privacyOn"), { kbd: shortcutKeys("app.privacy"), side: tipSide })}
            onClick={() => void togglePrivacy()}
          >
            <EyeOff size={18} strokeWidth={2} className="accent-text" />
            <span>{t("rail.privacy")}</span>
            <span className="rail-dot" aria-hidden />
          </button>
        )}
        <VibyRailButton position={position} inVibyTab={route.view === "orchestrator"} watch={watch} onOpen={() => window.dispatchEvent(new Event(OPEN_ORCHESTRATOR_EVENT))} />
        {local?.enabled && (
          <button
            type="button"
            className="rail-btn"
            aria-pressed={local.active}
            {...tipProps(
              !isLocalConfigured(local)
                ? t("rail.tip.localSetup")
                : local.active
                  ? t("rail.tip.localMode", { viby })
                  : t("rail.tip.cloudMode", { viby }),
              { side: tipSide },
            )}
            onClick={() => {
              if (!isLocalConfigured(local)) {
                go({ view: "settings", section: "local" });
                return;
              }
              void call("settings.save", { local: { active: !local.active } }).catch((error: unknown) => fail(error, t("settings.saveFailed")));
            }}
          >
            {local.active ? <Laptop size={19} strokeWidth={1.9} className="accent-text" /> : <Cloud size={19} strokeWidth={1.9} />}
            <span>{local.active ? t("rail.local") : t("rail.cloud")}</span>
            {local.active && <span className="rail-dot" />}
          </button>
        )}
        <button
          type="button"
          className="rail-btn"
          aria-pressed={Boolean(liveAnchor)}
          {...tipProps(
            [
              live.length ? t("rail.tip.liveSome") : t("rail.tip.liveNone"),
              hotPlan ? t("rail.tip.plan", { cli: PLAN_NAMES[hotPlan.id], percent: Math.round(hotPlan.percent ?? 0) }) : "",
              usage?.sources.length ? t("rail.tip.usage", { tokens: compactTokens(tokensToday, t.language) }) : "",
            ]
              .filter(Boolean)
              .join(" · "),
            { side: tipSide },
          )}
          onClick={(event) => setLiveAnchor(liveAnchor ? null : event.currentTarget)}
        >
          <Activity size={19} strokeWidth={1.9} className={live.length ? "accent-text" : undefined} />
          <span className={live.length ? "live-pulse" : undefined}>{live.length ? t.count("rail.live", live.length) : t("rail.idle")}</span>
          <UsageMeter summary={usage} plans={plans} />
        </button>
        <button
          type="button"
          className="rail-btn"
          data-tour="help"
          aria-pressed={Boolean(helpAnchor)}
          {...tipProps(waiting ? t("rail.tip.helpUpdate", { version: waiting }) : t("rail.tip.help"), { side: tipSide })}
          onClick={(event) => setHelpAnchor(helpAnchor ? null : event.currentTarget)}
        >
          <CircleHelp size={19} strokeWidth={1.9} />
          <span>{t("rail.help")}</span>
          {waiting && <span className="rail-dot" />}
        </button>
        <button
          type="button"
          className="rail-btn"
          data-tour="settings"
          aria-current={route.view === "settings" ? "page" : undefined}
          {...tipProps(t("rail.tip.settings"), { kbd: shortcutKeys("app.settings"), side: tipSide })}
          onClick={() => go({ view: "settings" })}
        >
          <SettingsIcon size={19} strokeWidth={1.9} />
          <span>{t("rail.settings")}</span>
        </button>
      </div>
      {viewMenu && (
        <Popover anchor={viewMenu.anchor} onClose={() => setViewMenu(null)}>
          <Menu
            onClose={() => setViewMenu(null)}
            items={[
              ...(viewMenu.view === "browser" && playing
                ? [
                    { label: t("browser.pauseTab"), icon: Pause, onSelect: () => browserCommand("play-pause", playing.id) },
                    { label: t("browser.muteTab"), icon: VolumeX, onSelect: () => browserCommand("toggle-mute", playing.id) },
                    { label: t("browser.pip"), icon: PictureInPicture2, onSelect: () => browserCommand("picture-in-picture", playing.id) },
                    "sep" as const,
                  ]
                : []),
              ...(attentionFor(viewMenu.view).length ? [{ label: t("rail.clearMarks"), icon: CheckCheck, onSelect: () => clearPlace(MARK_PLACES[viewMenu.view]!) }] : []),
              ...(viewMenu.view === PINNED ? [] : [{ label: t("rail.hide", { view: t(`rail.${viewMenu.view}`) }), icon: EyeOff, onSelect: () => hide(viewMenu.view) }]),
              { label: t("rail.customize"), icon: SlidersHorizontal, onSelect: () => go({ view: "settings", section: "rail" }) },
            ]}
          />
        </Popover>
      )}
      {liveAnchor && <LivePopover anchor={liveAnchor} onClose={() => setLiveAnchor(null)} />}
      {helpAnchor && <HelpPopover anchor={helpAnchor} onClose={() => setHelpAnchor(null)} />}
    </nav>
  );
});

function LivePopover({ anchor, onClose }: { anchor: HTMLElement; onClose: () => void }) {
  const t = useT();
  const { go } = useNav();
  const { active: privacyOn } = usePrivacy();
  const live = useLive().data ?? [];
  const home = useAppInfo().data?.home ?? "";
  const now = useNow(1000);
  const usage = useUsage().data;
  const plans = usePlans();
  const networkOn = useSettings().data?.planLimits ?? false;
  const [tab, setTab] = useState<"limits" | "tokens">(() => (readPref("vf.usageTab") === "tokens" ? "tokens" : "limits"));
  const [period, setPeriod] = useState<UsagePeriod>(() => {
    const saved = readPref("vf.usagePeriod");
    return USAGE_PERIODS.find((value) => value === saved) ?? "today";
  });
  const both = Boolean(plans.data && usage?.sources.length);
  const shown = plans.data && (tab === "limits" || !usage?.sources.length) ? "limits" : usage ? "tokens" : null;
  const switcher = both ? (
    <Segmented
      value={shown ?? "limits"}
      options={[
        { value: "limits", label: t("plans.tab.limits") },
        { value: "tokens", label: t("plans.tab.tokens") },
      ]}
      onChange={(next) => {
        setTab(next);
        writePref("vf.usageTab", next);
      }}
    />
  ) : undefined;
  return (
    <Popover anchor={anchor} onClose={onClose} tall>
      {/* Running terminals when there are some; "nothing is running" only when nothing else would show. */}
      {(live.length > 0 || !shown) && (
        <div className="list-label" style={{ paddingTop: 6 }}>
          {t("live.title")}
        </div>
      )}
      {live.length === 0 && !shown && <div className="faint" style={{ padding: "6px 9px 10px" }}>{t("live.none")}</div>}
      {live.map((session) => (
        <button
          key={session.ptyId}
          type="button"
          className="menu-item"
          onClick={() => {
            onClose();
            if (session.origin === "agent-chat" && session.agentId && session.chatId) go({ view: "agents", agentId: session.agentId, tab: "chats", chatId: session.chatId });
            else if (session.origin === "chat" && session.chatId) go({ view: "chat", chatId: session.chatId });
            else if (session.origin === "task" && session.taskId) go({ view: "tasks", taskId: session.taskId });
            else if (session.workspaceId && (session.origin === "code" || session.kind === "shell")) go({ view: "code", workspaceId: session.workspaceId, ptyId: session.ptyId });
            else if (session.runId) go({ view: "runs", runId: session.runId });
          }}
        >
          {session.kind === "shell" ? <TerminalSquare size={14} /> : <span className="dot running" />}
          <span className="vstack grow" style={{ gap: 0 }}>
            <span className="truncate" style={{ color: "var(--fg)" }}>
              {session.program ?? session.title}
            </span>
            <span className={`truncate faint mono${privacyOn ? " privacy-masked" : ""}`} style={{ fontSize: "var(--fs-xs)" }}>
              {privacyOn ? maskPath(session.cwd, home) : tildify(session.cwd, home)}
            </span>
          </span>
          <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>
            {duration(session.startedAt, null, now)}
          </span>
        </button>
      ))}
      {shown === "limits" && plans.data && <PlanPanel plans={plans.data} switcher={switcher} networkOn={networkOn} onRefresh={plans.refresh} />}
      {shown === "tokens" && usage && (
        <UsagePanel
          summary={usage}
          switcher={switcher}
          period={period}
          onPeriod={(next) => {
            setPeriod(next);
            writePref("vf.usagePeriod", next);
          }}
        />
      )}
    </Popover>
  );
}

function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* only a preference */
  }
}

class CrashBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    if (isStaleChunk(error)) markUpdated();
    console.error(error);
  }

  render() {
    // A view whose file an update replaced: Try again can't bring it back, a restart can.
    if (this.state.error && isStaleChunk(this.state.error)) return <RestartToFinish />;
    if (this.state.error) {
      return (
        <Empty
          icon={Activity}
          title={translateNow("crash.title")}
          actions={
            <>
              <Button variant="primary" onClick={() => this.setState({ error: null })}>
                {translateNow("common.tryAgain")}
              </Button>
              <ProblemActions detail={this.state.error.message} />
            </>
          }
        >
          <span className="mono selectable">{this.state.error.message}</span>
        </Empty>
      );
    }
    return this.props.children;
  }
}

/** While a view's code loads, the first time it opens: the same stand-in a loading list shows. */
function ViewLoading() {
  return (
    <div className="main">
      <Skeleton page rows={6} />
    </div>
  );
}

