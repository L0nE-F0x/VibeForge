import { useCallback, useEffect, useRef, useState } from "react";
import type { CodeWorkbenchScope, CutOffRun, Engine, LayoutNode, LiveSession, PaneLaunch, Workspace } from "../../../shared/api.js";
import { call } from "../../api.js";
import { cutOffInPane, cutOffNote, cutOffRun, onCutOffChange, onPaneContinue, settleCutOff, takePaneContinues } from "../../cut-off.js";
import { estimateTermSize, type TerminalHandle } from "../../components/Terminal.js";
import { useT } from "../../i18n/index.js";
import { columnPanes, movePane, panesOf, placeSession, prunePanes, reattachPanes, removePane, replacePane, setRatioAt, tilePanes, unzoomForFocus, type DropZone, type PaneNode, type PaneTerminal } from "../../pane-layout.js";
import { useConfirm, useNav, useToast, type Route } from "../../state.js";

// Code's panes: each workspace's pane tree, what runs in each pane, which one has focus, and the
// ways they change. The tree changes themselves are pure functions in pane-layout.ts.

export interface Runtime {
  ptyId: string | null;
  runId: string | null;
  state: "idle" | "starting" | "live" | "exited";
  exitText: string | null;
  /** A shell the person just opened and hasn't typed into yet: its pane shows the CLIs to start. */
  fresh?: boolean;
  /** The CLI VibeForge's last close cut off in this pane, while Continue its session is offered. */
  cutOff?: CutOffRun | null;
}

/** Where each pane's terminal is remembered for this window: sessionStorage outlives a reload of the page, not a restart. */
const PANE_TERMINALS = "vibeforge:pane-terminals";

function rememberedTerminals(): Record<string, PaneTerminal> {
  try {
    const saved: unknown = JSON.parse(sessionStorage.getItem(PANE_TERMINALS) ?? "{}");
    return saved && typeof saved === "object" ? (saved as Record<string, PaneTerminal>) : {};
  } catch {
    return {};
  }
}

/** Terminals started outside Code that should still get a pane there, as Maestro's do: runs continued after the terminal host stopped. */
const toPlace = new Set<string>();

/** Give this terminal a pane in its workspace once it is live: the idle pane of the same CLI, else a new one. */
export function placeInCode(ptyId: string): void {
  toPlace.add(ptyId);
}

export const newPaneId = () => `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A coding CLI: a run VibeForge started, or one typed into a shell (src/core/checkout.ts says the same). */
export function isCodingCli(session: LiveSession): boolean {
  return session.kind === "run" || Boolean(session.programEngineId);
}

/**
 * State whose latest value is in its ref the moment it is set, not a render later. Code that
 * places several panes in a row (two CLIs a plan starts together) reads each one's result.
 */
function useSyncedState<T extends object>(initial: T): [T, { readonly current: T }, (update: (prev: T) => T) => void] {
  const [state, setState] = useState(initial);
  const ref = useRef(state);
  const set = useCallback((update: (prev: T) => T) => {
    ref.current = update(ref.current);
    setState(ref.current);
  }, []);
  return [state, ref, set];
}

export type WorkspacePanes = ReturnType<typeof useWorkspacePanes>;

export function useWorkspacePanes({
  opened,
  current,
  visibleWorkspaces,
  route,
  workspaces,
  live,
  engines,
  defaultEngine,
  fontSize,
}: {
  /** Code has been on screen once: nothing starts before that. */
  opened: boolean;
  current: Workspace | null;
  /** Every workspace currently on screen in Code (just `[current]`, or several side by side). */
  visibleWorkspaces: Workspace[];
  route: Extract<Route, { view: "code" }> | null;
  workspaces: Workspace[];
  live: LiveSession[];
  engines: Engine[];
  defaultEngine: string | undefined;
  fontSize: number;
}) {
  const t = useT();
  const { replace } = useNav();
  const { fail } = useToast();
  const confirm = useConfirm();
  // Per workspace: its pane tree, null once every pane has been closed, missing until loaded.
  const [layouts, layoutsRef, setLayouts] = useSyncedState<Record<string, LayoutNode | null>>({});
  const [runtime, runtimeRef, setRuntime] = useSyncedState<Record<string, Runtime>>({});
  const [focus, focusRef, setFocus] = useSyncedState<Record<string, string>>({});
  const [zoomed, setZoomed] = useState<Record<string, string | null>>({});
  // A maximized pane hides the others, so focus moving to another pane (a new one split off, one
  // a route or Maestro jumps to, one dragged) restores the layout instead of focusing a hidden pane.
  useEffect(() => setZoomed((prev) => unzoomForFocus(prev, focus)), [focus]);
  const terminals = useRef(new Map<string, TerminalHandle>());
  const starting = useRef(new Set<string>());
  const fontSizeRef = useRef(13);
  fontSizeRef.current = fontSize;
  const openedRef = useRef(opened);
  openedRef.current = opened;
  const workspacesRef = useRef(workspaces);
  workspacesRef.current = workspaces;
  const liveRef = useRef(live);
  liveRef.current = live;
  /** Workspaces whose saved layout is being read, so two paths never load or populate one twice. */
  const loadingLayouts = useRef(new Map<string, Promise<LayoutNode | null>>());
  /** Workspaces loaded in the background before Code opened, whose saved shells still wait to start. */
  const unstartedShells = useRef(new Set<string>());
  /** Cut-off runs Continue all asked for whose workspace was still loading: loading it continues them. */
  const wantContinue = useRef(new Set<string>());
  /** Ones asked for before the workspace list came in. */
  const waitingForWorkspaces = useRef<string[]>([]);
  const pickContinues = useRef<() => void>(() => undefined);

  // What the page before this one left, read before the effect below writes this page's (empty) list.
  const remembered = useRef<Record<string, PaneTerminal> | null>(null);
  if (remembered.current === null) remembered.current = rememberedTerminals();
  // A CLI the Orchestrator started gets a pane once; a terminal put back after a reload counts as placed.
  const placed = useRef(new Set<string>());
  // Each live pane's terminal, so a page that crashed and was reloaded puts them back (reattachPanes).
  useEffect(() => {
    const live: Record<string, PaneTerminal> = {};
    for (const [paneId, state] of Object.entries(runtime)) if (state.state === "live" && state.ptyId) live[paneId] = { ptyId: state.ptyId, runId: state.runId };
    try {
      sessionStorage.setItem(PANE_TERMINALS, JSON.stringify(live));
    } catch {
      /* no storage: a reload starts the panes' shells afresh, as a restart does */
    }
  }, [runtime]);

  const patchRuntime = useCallback(
    (paneId: string, patch: Partial<Runtime>) => {
      setRuntime((prev) => ({ ...prev, [paneId]: { ...(prev[paneId] ?? { ptyId: null, runId: null, state: "idle", exitText: null }), ...patch } }));
    },
    [setRuntime],
  );

  const updateLayout = useCallback(
    (workspaceId: string, next: LayoutNode | null) => {
      setLayouts((prev) => ({ ...prev, [workspaceId]: next }));
      void call("layouts.save", workspaceId, next).catch(() => undefined);
    },
    [setLayouts],
  );

  /** Start a pane's terminal; its id, or null when it didn't start (the toast says why). */
  const startPane = useCallback(
    async (workspace: Workspace, pane: PaneNode, opts: { continueSession?: boolean; continueRun?: string; fresh?: boolean; command?: string } = {}): Promise<string | null> => {
      if (starting.current.has(pane.id)) return null;
      starting.current.add(pane.id);
      // Continue in a pane a close cut off picks up exactly the session that ran here.
      const cut = runtimeRef.current[pane.id]?.cutOff ?? null;
      const continueRun = opts.continueRun ?? (opts.continueSession && cut ? cut.runId : undefined);
      // A saved shell coming back by itself keeps offering it above the prompt. The person starting
      // the pane some other way (Start, Shell instead) lets that session go.
      const keep = Boolean(cut && !continueRun && pane.launch.type === "shell" && !opts.fresh && !opts.command);
      if (cut && !continueRun && !keep) settleCutOff([cut.runId]);
      patchRuntime(pane.id, {
        state: "starting",
        ptyId: null,
        runId: null,
        exitText: null,
        fresh: pane.launch.type === "shell" && !opts.command && !continueRun && Boolean(opts.fresh),
        cutOff: keep ? cut : null,
      });
      // Measure after React has laid the new pane out. A window on a hidden workspace gets no
      // frames, so don't wait on one forever.
      await new Promise((resolve) => {
        requestAnimationFrame(resolve);
        setTimeout(resolve, 100);
      });
      const size = estimateTermSize(document.querySelector<HTMLElement>(`[data-pane="${pane.id}"]`), fontSizeRef.current, 34);
      // The pane can be closed while its terminal is still starting.
      const stillThere = () => {
        const layout = layoutsRef.current[workspace.id];
        return Boolean(layout && panesOf(layout).some((item) => item.id === pane.id));
      };
      try {
        const started =
          pane.launch.type === "shell"
            ? {
                ...(await call("code.shell", {
                  workspaceId: workspace.id,
                  paneId: pane.id,
                  ...(continueRun ? { continueRun } : opts.command ? { command: opts.command } : {}),
                  ...size,
                })),
                runId: null,
              }
            : await call("code.engine", {
                workspaceId: workspace.id,
                engineId: pane.launch.engineId,
                ...(pane.launch.agentId ? { agentId: pane.launch.agentId } : {}),
                ...(pane.launch.model ? { model: pane.launch.model } : {}),
                ...(pane.launch.effort ? { effort: pane.launch.effort } : {}),
                ...(pane.launch.cliMode ? { cliMode: pane.launch.cliMode } : {}),
                ...(pane.launch.swarm ? { swarm: true } : {}),
                paneId: pane.id,
                continueSession: opts.continueSession || Boolean(continueRun),
                ...(continueRun ? { continueRun } : {}),
                ...(pane.launch.agyOrchestrator ? { agyOrchestrator: pane.launch.agyOrchestrator } : {}),
                ...size,
              });
        if (!stillThere()) {
          // Closed while it started: what started goes too, instead of running on with no pane.
          void call("pty.kill", started.ptyId).catch(() => undefined);
          return null;
        }
        patchRuntime(pane.id, { ptyId: started.ptyId, runId: started.runId, state: "live" });
        if ("reopenFailed" in started && started.reopenFailed) fail(new Error(started.reopenFailed), t("app.notice.continueFailed"));
        else if (continueRun) settleCutOff([continueRun]);
        setFocus((prev) => ({ ...prev, [workspace.id]: pane.id }));
        return started.ptyId;
      } catch (error) {
        if (!stillThere()) return null;
        // Still offered, so it can be tried again.
        patchRuntime(pane.id, { state: "idle", cutOff: cut });
        fail(error, t("code.startFailed"));
        return null;
      } finally {
        starting.current.delete(pane.id);
      }
    },
    [fail, patchRuntime, setFocus, layoutsRef, runtimeRef],
  );

  const loadWorkspaceLayout = useCallback(
    (workspace: Workspace): Promise<LayoutNode | null> => {
      if (workspace.id in layoutsRef.current) return Promise.resolve(layoutsRef.current[workspace.id] ?? null);
      const inflight = loadingLayouts.current.get(workspace.id);
      if (inflight) return inflight;
      const left = remembered.current ?? {};
      // Only a page that was reloaded remembers terminals; it asks which of them still run.
      const running = Object.keys(left).length ? call("live.list").then((live) => new Set(live.map((item) => item.ptyId))) : Promise.resolve(new Set<string>());
      const promise = Promise.all([call("layouts.get", workspace.id).catch(() => null), running.catch(() => new Set<string>()), cutOffNote()])
        .then(([saved, stillRunning, cutNote]) => {
          loadingLayouts.current.delete(workspace.id);
          if (!workspacesRef.current.some((item) => item.id === workspace.id)) return null;
          if (!(workspace.id in layoutsRef.current)) {
            setLayouts((prev) => ({ ...prev, [workspace.id]: saved }));
            const panes = saved ? panesOf(saved) : [];
            const first = panes[0];
            if (first) setFocus((prev) => ({ ...prev, [workspace.id]: prev[workspace.id] ?? first.id }));
            // Terminals that went on running while the page was away go back in their panes.
            const back = reattachPanes(panes, left, stillRunning);
            for (const [paneId, terminal] of back) {
              placed.current.add(terminal.ptyId);
              patchRuntime(paneId, { ...terminal, state: "live", exitText: null });
            }
            // A pane whose CLI the last close cut off: after an update it reopens that session by
            // itself; otherwise the pane offers Continue its session. Continue all asks the same.
            const reopen = new Map<string, string>();
            for (const pane of panes) {
              if (back.has(pane.id)) continue;
              const cut = cutOffInPane(workspace.id, pane.id);
              if (!cut) continue;
              if (wantContinue.current.delete(cut.runId) || (cutNote?.reason === "update" && cut.exact)) reopen.set(pane.id, cut.runId);
              else patchRuntime(pane.id, { cutOff: cut });
            }
            for (const pane of panes) {
              const runId = reopen.get(pane.id);
              if (runId) void startPane(workspace, pane, { continueRun: runId });
            }
            // Asked for by Continue all, though its pane was closed since: a new pane beside the others.
            for (const runId of [...wantContinue.current]) {
              const cut = cutOffRun(runId);
              if (cut?.workspaceId !== workspace.id) continue;
              wantContinue.current.delete(runId);
              void call("runs.continue", runId)
                .then((next) => showSession(workspace, next.ptyId, next.runId, { type: "engine", engineId: cut.engine }, { focus: false }))
                .catch((error) => fail(error, t("app.notice.continueFailed")));
            }
            const fresh = panes.filter((pane) => pane.launch.type === "shell" && !back.has(pane.id) && !reopen.has(pane.id));
            if (openedRef.current) {
              for (const pane of fresh) void startPane(workspace, pane);
            } else if (fresh.length) {
              unstartedShells.current.add(workspace.id);
            }
          }
          return layoutsRef.current[workspace.id] ?? null;
        });
      loadingLayouts.current.set(workspace.id, promise);
      return promise;
    },
    [layoutsRef, setLayouts, setFocus, startPane, patchRuntime],
  );

  // Continue all, from the notice a close's cut-off CLIs get: each goes back in its own pane.
  useEffect(() => {
    const pick = () => {
      for (const runId of [...takePaneContinues(), ...waitingForWorkspaces.current.splice(0)]) {
        const cut = cutOffRun(runId);
        if (!cut?.paneId || !cut.workspaceId) continue;
        const workspace = workspacesRef.current.find((item) => item.id === cut.workspaceId);
        if (!workspace) {
          // The workspace list isn't in yet: tried again when it is.
          waitingForWorkspaces.current.push(runId);
          continue;
        }
        if (!(workspace.id in layoutsRef.current)) {
          // Its layout isn't loaded yet: loading it picks this up.
          wantContinue.current.add(runId);
          void loadWorkspaceLayout(workspace);
          continue;
        }
        const layout = layoutsRef.current[workspace.id];
        const pane = layout ? panesOf(layout).find((item) => item.id === cut.paneId) : undefined;
        if (!pane) {
          // The pane was closed since: a new one beside the others.
          void call("runs.continue", runId)
            .then((next) => showSession(workspace, next.ptyId, next.runId, { type: "engine", engineId: cut.engine }, { focus: false }))
            .catch((error) => fail(error, t("app.notice.continueFailed")));
          continue;
        }
        void continuePaneRun(workspace, pane, runId);
      }
    };
    pickContinues.current = pick;
    pick();
    return onPaneContinue(pick);
    // Everything it reads is through refs, or stable.
  }, [loadWorkspaceLayout, startPane, patchRuntime]);
  useEffect(() => {
    if (waitingForWorkspaces.current.length) pickContinues.current();
  }, [workspaces]);

  // A pane's offer goes once its run is no longer offered (continued elsewhere, or let go).
  useEffect(
    () =>
      onCutOffChange(() => {
        for (const [paneId, state] of Object.entries(runtimeRef.current)) {
          if (state.cutOff && !cutOffRun(state.cutOff.runId)) patchRuntime(paneId, { cutOff: null });
        }
      }),
    [patchRuntime, runtimeRef],
  );

  /**
   * Pick a cut-off run's session back up in its pane: typed into the pane's shell when that is
   * back at its prompt, else by starting the pane again with it.
   */
  async function continuePaneRun(workspace: Workspace, pane: PaneNode, runId: string): Promise<void> {
    const state = runtimeRef.current[pane.id];
    const session = state?.ptyId ? liveRef.current.find((item) => item.ptyId === state.ptyId) : undefined;
    if (state?.state === "live" && state.ptyId && pane.launch.type === "shell") {
      if (session?.programEngineId) return;
      // The offer goes at once, so a second click can't type the command again.
      const cut = state.cutOff ?? null;
      patchRuntime(pane.id, { cutOff: null, fresh: false });
      try {
        await call("code.reopen", state.ptyId, runId);
        settleCutOff([runId]);
      } catch (error) {
        patchRuntime(pane.id, { cutOff: cut });
        fail(error, t("app.notice.continueFailed"));
      }
      return;
    }
    if (state?.state !== "live" && state?.state !== "starting") await startPane(workspace, pane, { continueRun: runId });
  }

  /** The pane's own Continue its session, for the CLI a close cut off there. */
  function reopenHere(workspace: Workspace, pane: PaneNode): void {
    const cut = runtimeRef.current[pane.id]?.cutOff;
    if (cut) void continuePaneRun(workspace, pane, cut.runId);
  }

  /** Stop offering the pane's cut-off session. */
  function letGoCutOff(paneId: string): void {
    const cut = runtimeRef.current[paneId]?.cutOff;
    patchRuntime(paneId, { cutOff: null });
    if (cut) settleCutOff([cut.runId]);
  }

  // Load each visible workspace's layout. Nothing saved stays empty, so New terminal
  // is the way in. A layout left open from last time brings its shells back.
  useEffect(() => {
    if (!opened || !visibleWorkspaces.length) return;
    for (const workspace of visibleWorkspaces) {
      if (!(workspace.id in layoutsRef.current)) {
        void loadWorkspaceLayout(workspace);
        continue;
      }
      if (unstartedShells.current.delete(workspace.id)) {
        const saved = layoutsRef.current[workspace.id];
        for (const pane of saved ? panesOf(saved) : []) {
          if (pane.launch.type === "shell" && (runtimeRef.current[pane.id]?.state ?? "idle") === "idle") void startPane(workspace, pane);
        }
      }
    }
  }, [opened, visibleWorkspaces, loadWorkspaceLayout, layoutsRef, runtimeRef, startPane]);

  function engineOfTitle(title: string): string {
    return engines.find((engine) => title.startsWith(engine.label))?.id ?? defaultEngine ?? "";
  }

  // A CLI the Orchestrator started gets a pane in its workspace (the new branch's), whether or
  // not Code is on screen, so it is there when the person goes to look. Each one once (`placed`).

  /**
   * Give `ptyId` a pane in `workspace`, or reuse the one that already holds it: its saved
   * `preferredPaneId` / `continuedFrom` cut-off placeholder first, else an idle pane of the same
   * CLI/agent/model/effort, else a new pane beside the focused pane.
   */
  function showSession(
    workspace: Workspace,
    ptyId: string,
    runId: string | null,
    launch: PaneLaunch,
    opts: { focus?: boolean; preferredPaneId?: string | null; continuedFrom?: string | null } = {},
  ): string {
    placed.current.add(ptyId);
    const owns = (paneId: string) => runtimeRef.current[paneId]?.ptyId === ptyId;
    const idle = (paneId: string) => {
      const st = runtimeRef.current[paneId];
      const state = st?.state ?? "idle";
      if (state === "idle" || state === "exited") return true;
      // A pane whose previous PTY has already left `live` (e.g. lock-recovery restart) is free.
      if (state === "live" && st?.ptyId && st.ptyId !== ptyId && !liveRef.current.some((item) => item.ptyId === st.ptyId)) {
        return true;
      }
      return false;
    };
    const matchesContinued = (paneId: string) => Boolean(opts.continuedFrom && runtimeRef.current[paneId]?.cutOff?.runId === opts.continuedFrom);
    const canReplace = (paneId: string) => {
      if (idle(paneId)) return true;
      const st = runtimeRef.current[paneId];
      if (!st || st.state === "starting") return false;
      if (st.state === "live" && st.ptyId) {
        const liveSess = liveRef.current.find((item) => item.ptyId === st.ptyId);
        // Replace an auto-started unused placeholder shell holding a cut-off session banner.
        return Boolean(st.cutOff && liveSess?.kind === "shell" && !liveSess.programEngineId);
      }
      return false;
    };
    const spot = placeSession(layoutsRef.current[workspace.id], launch, {
      newId: newPaneId(),
      focus: focusRef.current[workspace.id],
      preferredPaneId: opts.preferredPaneId,
      matchesContinued,
      canReplace,
      owns,
      idle,
    });
    const prevState = runtimeRef.current[spot.paneId];
    if (prevState?.state === "live" && prevState.ptyId && prevState.ptyId !== ptyId) {
      const prevSess = liveRef.current.find((item) => item.ptyId === prevState.ptyId);
      if (prevSess?.kind === "shell" && !prevSess.programEngineId) {
        void call("pty.endUnused", prevState.ptyId).catch(() => undefined);
      }
    }
    if (spot.layout !== layoutsRef.current[workspace.id]) updateLayout(workspace.id, spot.layout);
    if (prevState?.cutOff) settleCutOff([prevState.cutOff.runId]);
    if (
      prevState?.ptyId !== ptyId ||
      prevState?.state !== "live" ||
      prevState?.cutOff !== null ||
      Boolean(prevState?.fresh) ||
      prevState?.exitText !== null
    ) {
      patchRuntime(spot.paneId, { ptyId, runId, state: "live", exitText: null, fresh: false, cutOff: null });
    }
    void call("runs.assignPane", ptyId, spot.paneId).catch(() => undefined);
    // A pane placed on its own (a CLI Maestro started) doesn't take focus from the one being typed
    // in; it is focused only in a workspace that has no focused pane yet — or when it replaced the
    // already-focused pane during a seamless handoff (such as a one-click account switch).
    const wasFocused = focusRef.current[workspace.id] === spot.paneId;
    const focus = opts.focus ?? true;
    setFocus((prev) => (focus || !prev[workspace.id] ? { ...prev, [workspace.id]: spot.paneId } : prev));
    if (wasFocused) setTimeout(() => terminals.current.get(spot.paneId)?.focus(), 50);
    return spot.paneId;
  }

  // Jumping here for a specific session: focus its pane, or give it one. The switch to the
  // route's workspace lands a render later, so until then `current` is the one being left.
  useEffect(() => {
    if (!route?.ptyId || !current) return;
    if (route.workspaceId && route.workspaceId !== current.id) return;
    const layout = layoutsRef.current[current.id];
    if (layout === undefined) return;
    const owner = (layout ? panesOf(layout) : []).find((pane) => runtimeRef.current[pane.id]?.ptyId === route.ptyId);
    if (owner) {
      setFocus((prev) => ({ ...prev, [current.id]: owner.id }));
      const handle = terminals.current.get(owner.id);
      if (handle) handle.focus();
      else setTimeout(() => terminals.current.get(owner.id)?.focus(), 0);
      replace({ view: "code", workspaceId: current.id });
      return;
    }
    const session = live.find((item) => item.ptyId === route.ptyId);
    if (!session) return;
    if (!route.workspaceId && session.workspaceId && session.workspaceId !== current.id && workspaces.some((item) => item.id === session.workspaceId)) {
      replace({ view: "code", workspaceId: session.workspaceId, ptyId: route.ptyId });
      return;
    }
    if (Object.values(runtimeRef.current).some((state) => state.ptyId === session.ptyId)) {
      replace({ view: "code", workspaceId: current.id });
      return;
    }
    const paneId = showSession(
      current,
      session.ptyId,
      session.runId,
      session.kind === "shell"
        ? { type: "shell" }
        : {
            type: "engine",
            engineId: session.engineId || session.programEngineId || engineOfTitle(session.title),
            ...(session.agentId ? { agentId: session.agentId } : {}),
            ...(session.launchOptions ?? {}),
          },
      { focus: true, preferredPaneId: session.paneId ?? null, continuedFrom: session.continuedFrom ?? null },
    );
    setTimeout(() => terminals.current.get(paneId)?.focus(), 0);
    replace({ view: "code", workspaceId: current.id });
    // Adoption runs once per requested session.
  }, [route?.ptyId, route?.workspaceId, current?.id, layouts[current?.id ?? ""], live, workspaces, replace]);

  useEffect(() => {
    for (const session of live) {
      const autoPlace =
        Boolean(session.workspaceId) &&
        !session.chatId &&
        !session.taskId &&
        !session.routineId &&
        Boolean(session.orchestrated || session.placeInCode || toPlace.has(session.ptyId));
      if (!autoPlace || !session.workspaceId || placed.current.has(session.ptyId)) continue;
      toPlace.delete(session.ptyId);
      const workspace = workspaces.find((item) => item.id === session.workspaceId);
      if (!workspace) continue;
      placed.current.add(session.ptyId);
      if (Object.values(runtimeRef.current).some((state) => state.ptyId === session.ptyId)) continue;
      const launch: PaneLaunch =
        session.kind === "shell"
          ? { type: "shell" }
          : {
              type: "engine",
              engineId: session.engineId || session.programEngineId || engineOfTitle(session.title),
              ...(session.agentId ? { agentId: session.agentId } : {}),
              ...(session.launchOptions ?? {}),
            };
      const placeOpts = {
        focus: false,
        preferredPaneId: session.paneId ?? null,
        continuedFrom: session.continuedFrom ?? null,
      };
      if (workspace.id in layoutsRef.current) {
        showSession(workspace, session.ptyId, session.runId, launch, placeOpts);
        continue;
      }
      // Not loaded yet: load its saved panes first (and start their shells, as opening it would).
      void loadWorkspaceLayout(workspace).then(() => {
        if (!workspacesRef.current.some((item) => item.id === workspace.id)) return;
        if (Object.values(runtimeRef.current).some((state) => state.ptyId === session.ptyId)) return;
        showSession(workspace, session.ptyId, session.runId, launch, placeOpts);
      });
    }
    // Only new sessions matter; the rest is read through refs.
  }, [live, workspaces, loadWorkspaceLayout]);

  /** Open a newly launched agent session directly in a pane (first if empty, else split beside focused pane). */
  async function openAgentPane(workspace: Workspace, ptyId: string, runId: string | null, launch: PaneLaunch, opts: { replacePaneId?: string; focus?: boolean } = {}): Promise<string> {
    placed.current.add(ptyId);
    // Only a shell nothing was typed in gives up its place; one in use since keeps running beside it.
    const free = Boolean(opts.replacePaneId) && (await placeFree(opts.replacePaneId as string));
    const layout = layoutsRef.current[workspace.id];
    if (free && layout) {
      const existing = panesOf(layout).find((item) => item.id === opts.replacePaneId);
      if (existing) {
        updateLayout(workspace.id, replacePane(layout, existing.id, { ...existing, launch }));
        patchRuntime(existing.id, { ptyId, runId, state: "live", exitText: null, fresh: false, cutOff: null });
        void call("runs.assignPane", ptyId, existing.id).catch(() => undefined);
        if (opts.focus ?? true) setFocus((prev) => ({ ...prev, [workspace.id]: existing.id }));
        return existing.id;
      }
    }
    return showSession(workspace, ptyId, runId, launch, { focus: opts.focus ?? true });
  }

  /** The first pane of a workspace whose panes were all closed. A shell opened here is a fresh one. */
  function openFirst(workspace: Workspace, launch: PaneLaunch, opts: { command?: string } = {}): Promise<string | null> {
    const pane: PaneNode = { kind: "pane", id: newPaneId(), launch };
    updateLayout(workspace.id, pane);
    setFocus((prev) => ({ ...prev, [workspace.id]: pane.id }));
    return startPane(workspace, pane, { fresh: true, ...opts });
  }

  function splitPane(workspace: Workspace, paneId: string, dir: "row" | "col", launch: PaneLaunch, opts: { command?: string } = {}): Promise<string | null> {
    const layout = layoutsRef.current[workspace.id];
    if (!layout) return Promise.resolve(null);
    const existing = panesOf(layout).find((pane) => pane.id === paneId);
    if (!existing) return Promise.resolve(null);
    const pane: PaneNode = { kind: "pane", id: newPaneId(), launch };
    updateLayout(workspace.id, replacePane(layout, paneId, { kind: "split", dir, ratio: 0.5, a: existing, b: pane }));
    setFocus((prev) => ({ ...prev, [workspace.id]: pane.id }));
    return startPane(workspace, pane, { fresh: true, ...opts });
  }

  async function closePane(workspace: Workspace, pane: PaneNode, opts: { force?: boolean } = {}) {
    const state = runtimeRef.current[pane.id];
    const shared = Boolean(state?.ptyId && Object.entries(runtimeRef.current).some(([id, other]) => id !== pane.id && other.ptyId === state.ptyId && other.state === "live"));
    if (state?.state === "live" && state.ptyId && !shared) {
      if (!opts.force) {
        const ok = await confirm({
          title: t("code.close.title"),
          body: state.runId || liveRef.current.find((session) => session.ptyId === state.ptyId)?.runId ? t("code.close.bodyRun") : t("code.close.bodyShell"),
          confirm: t("code.close.confirm"),
        });
        if (!ok) return;
      }
      void call("pty.kill", state.ptyId).catch(() => undefined);
    }
    if (state?.cutOff) settleCutOff([state.cutOff.runId]);
    const layout = layoutsRef.current[workspace.id];
    if (!layout) return;
    // Closing the last pane leaves the workspace empty; it does not start a new shell in its place.
    const next = removePane(layout, pane.id);
    updateLayout(workspace.id, next);
    setRuntime((prev) => {
      const copy = { ...prev };
      delete copy[pane.id];
      return copy;
    });
    terminals.current.delete(pane.id);
    const remaining = next ? panesOf(next) : [];
    setFocus((prev) => {
      const copy = { ...prev };
      if (remaining.length) copy[workspace.id] = remaining[remaining.length - 1].id;
      else delete copy[workspace.id];
      return copy;
    });
    setZoomed((prev) => (prev[workspace.id] === pane.id ? { ...prev, [workspace.id]: null } : prev));
  }

  /**
   * Workspace-scoped batch pane closer for Viby's native `close-panes` / scoped `close-pane` actions:
   * closes matched panes strictly inside `workspace` without popping `window.confirm()` modals or
   * changing the user's active workspace.
   */
  async function closeMatchingPanes(
    workspace: Workspace,
    filter: {
      paneIds?: readonly string[];
      ptyIds?: readonly string[];
      runIds?: readonly string[];
      scope?: CodeWorkbenchScope;
      force?: boolean;
    },
  ): Promise<void> {
    if (!(workspace.id in layoutsRef.current)) {
      await loadWorkspaceLayout(workspace);
    }
    const layout = layoutsRef.current[workspace.id];
    if (!layout) return;
    const allPanes = panesOf(layout);
    const wantPanes = new Set((filter.paneIds ?? []).filter(Boolean));
    const wantPtys = new Set((filter.ptyIds ?? []).filter(Boolean));
    const wantRuns = new Set((filter.runIds ?? []).filter(Boolean));
    const scope = filter.scope;
    const force = filter.force !== false;

    const toRemove = new Set<string>();
    for (const pane of allPanes) {
      const st = runtimeRef.current[pane.id];
      const ptyId = st?.ptyId ?? null;
      const liveSess = ptyId ? liveRef.current.find((item) => item.ptyId === ptyId) : undefined;
      const effectivelyExited = !st || st.state === "idle" || st.state === "exited" || (st.state === "live" && Boolean(ptyId) && !liveSess);
      const unusedShell = Boolean(st?.state === "live" && liveSess?.kind === "shell" && !liveSess.programEngineId);

      if (wantPanes.has(pane.id)) {
        toRemove.add(pane.id);
        continue;
      }
      if (ptyId && wantPtys.has(ptyId)) {
        toRemove.add(pane.id);
        continue;
      }
      if ((st?.runId && wantRuns.has(st.runId)) || (st?.cutOff?.runId && wantRuns.has(st.cutOff.runId))) {
        toRemove.add(pane.id);
        continue;
      }
      if (scope === "all") {
        toRemove.add(pane.id);
      } else if (scope === "exited") {
        if (effectivelyExited) toRemove.add(pane.id);
      } else if (scope === "idle") {
        if (effectivelyExited || unusedShell || Boolean(st?.fresh)) toRemove.add(pane.id);
      } else if (scope === "stale") {
        if (effectivelyExited || unusedShell || Boolean(st?.fresh) || Boolean(st?.cutOff)) toRemove.add(pane.id);
      }
    }

    if (!toRemove.size) return;

    for (const paneId of toRemove) {
      const st = runtimeRef.current[paneId];
      if (st?.cutOff) settleCutOff([st.cutOff.runId]);
      if (force && st?.state === "live" && st.ptyId) {
        const shared = Object.entries(runtimeRef.current).some(
          ([otherId, other]) => otherId !== paneId && !toRemove.has(otherId) && other.ptyId === st.ptyId && other.state === "live",
        );
        if (!shared && liveRef.current.some((item) => item.ptyId === st.ptyId)) {
          void call("pty.kill", st.ptyId).catch(() => undefined);
        }
      }
      terminals.current.delete(paneId);
    }

    const next = prunePanes(layout, toRemove);
    updateLayout(workspace.id, next);
    setRuntime((prev) => {
      const copy = { ...prev };
      for (const paneId of toRemove) delete copy[paneId];
      return copy;
    });
    const remaining = next ? panesOf(next) : [];
    setFocus((prev) => {
      const copy = { ...prev };
      const curFocus = copy[workspace.id];
      if (!remaining.length) delete copy[workspace.id];
      else if (!curFocus || toRemove.has(curFocus)) copy[workspace.id] = remaining[remaining.length - 1].id;
      return copy;
    });
    setZoomed((prev) => (prev[workspace.id] && toRemove.has(prev[workspace.id]!) ? { ...prev, [workspace.id]: null } : prev));
  }

  /**
   * Whether something else can take this pane's place. An unused shell in it ends, as it would run on
   * with no pane; a terminal in use goes on and keeps its pane.
   */
  async function placeFree(paneId: string): Promise<boolean> {
    const state = runtimeRef.current[paneId];
    if (state?.state !== "live" || !state.ptyId) return true;
    if (Object.entries(runtimeRef.current).some(([id, other]) => id !== paneId && other.ptyId === state.ptyId && other.state === "live")) return true;
    return call("pty.endUnused", state.ptyId).catch(() => false);
  }

  async function launchHere(workspace: Workspace, pane: PaneNode, launch: PaneLaunch, opts: { continueSession?: boolean } = {}): Promise<void> {
    const free = await placeFree(pane.id);
    const layout = layoutsRef.current[workspace.id];
    if (!layout || !panesOf(layout).some((item) => item.id === pane.id)) return;
    if (!free) {
      void splitPane(workspace, pane.id, "row", launch);
      return;
    }
    const next: PaneNode = { ...pane, launch };
    updateLayout(workspace.id, replacePane(layout, pane.id, next));
    void startPane(workspace, next, { ...opts, fresh: true });
  }

  /**
   * A new shell in the workspace with `command` typed into it and Enter pressed, because the
   * person clicked to start that CLI: beside the focused pane, or the first one. Its terminal's id.
   */
  async function startCommand(workspace: Workspace, command: string | null): Promise<string | null> {
    const layout = await loadWorkspaceLayout(workspace);
    const opts = command ? { command } : {};
    if (!layout) return openFirst(workspace, { type: "shell" }, opts);
    const at = focusRef.current[workspace.id] ?? panesOf(layout)[0].id;
    return splitPane(workspace, at, "row", { type: "shell" }, opts);
  }

  /** A new shell beside the focused pane, or the first one in an empty workspace. */
  function newTerminal(workspace: Workspace, dir: "row" | "col") {
    const layout = layoutsRef.current[workspace.id];
    if (layout === null) void openFirst(workspace, { type: "shell" });
    else if (layout) void splitPane(workspace, focusRef.current[workspace.id] ?? panesOf(layout)[0].id, dir, { type: "shell" });
  }

  /** Review with a new CLI here: `engineId` in a new pane beside `paneId`; its terminal once it runs. */
  function startReviewer(workspace: Workspace, paneId: string, engineId: string): Promise<string | null> {
    const layout = layoutsRef.current[workspace.id];
    const existing = layout ? panesOf(layout).find((pane) => pane.id === paneId) : undefined;
    if (!layout || !existing) return Promise.resolve(null);
    const pane: PaneNode = { kind: "pane", id: newPaneId(), launch: { type: "engine", engineId } };
    updateLayout(workspace.id, replacePane(layout, paneId, { kind: "split", dir: "row", ratio: 0.5, a: existing, b: pane }));
    return startPane(workspace, pane);
  }

  function tileTerminals(workspaceId: string) {
    const layout = layoutsRef.current[workspaceId];
    if (!layout) return;
    const next = tilePanes(layout);
    if (next === layout) return;
    setZoomed((prev) => ({ ...prev, [workspaceId]: null }));
    updateLayout(workspaceId, next);
  }

  function columnTerminals(workspaceId: string) {
    const layout = layoutsRef.current[workspaceId];
    if (!layout) return;
    const next = columnPanes(layout);
    if (next === layout) return;
    setZoomed((prev) => ({ ...prev, [workspaceId]: null }));
    updateLayout(workspaceId, next);
  }

  /** Maximize a pane, or restore it when it is the maximized one. */
  function toggleZoom(workspaceId: string, paneId: string) {
    setZoomed((prev) => ({ ...prev, [workspaceId]: prev[workspaceId] === paneId ? null : paneId }));
  }

  function focusPane(workspaceId: string, paneId: string) {
    setFocus((prev) => (prev[workspaceId] === paneId ? prev : { ...prev, [workspaceId]: paneId }));
  }

  /** A divider moved. Saved once it is let go (or reset), not on every step of the drag. */
  function setRatio(workspaceId: string, path: string, ratio: number, done: boolean) {
    const node = layoutsRef.current[workspaceId];
    if (!node) return;
    const next = setRatioAt(node, path, ratio);
    if (done) updateLayout(workspaceId, next);
    else setLayouts((prev) => ({ ...prev, [workspaceId]: next }));
  }

  /** A pane dropped on another: swapped, or docked on the side it landed on. */
  function dropPane(workspaceId: string, sourceId: string, targetId: string, zone: DropZone) {
    const latest = layoutsRef.current[workspaceId];
    if (latest) updateLayout(workspaceId, movePane(latest, sourceId, targetId, zone));
    setFocus((prev) => ({ ...prev, [workspaceId]: sourceId }));
  }

  /** A removed workspace's panes. */
  function forget(workspaceId: string) {
    loadingLayouts.current.delete(workspaceId);
    unstartedShells.current.delete(workspaceId);
    const oldLayout = layoutsRef.current[workspaceId];
    const paneIds = oldLayout ? panesOf(oldLayout).map((item) => item.id) : [];
    for (const paneId of paneIds) terminals.current.delete(paneId);
    setLayouts((prev) => {
      const copy = { ...prev };
      delete copy[workspaceId];
      return copy;
    });
    if (paneIds.length) {
      setRuntime((prev) => {
        const copy = { ...prev };
        for (const paneId of paneIds) delete copy[paneId];
        return copy;
      });
    }
    setFocus((prev) => {
      if (!(workspaceId in prev)) return prev;
      const copy = { ...prev };
      delete copy[workspaceId];
      return copy;
    });
    setZoomed((prev) => {
      if (!(workspaceId in prev)) return prev;
      const copy = { ...prev };
      delete copy[workspaceId];
      return copy;
    });
  }

  /** A workspace's focused pane, as of now rather than the last render: its id, and the pane while it is still there. */
  function focusedPane(workspaceId: string): { paneId: string | undefined; pane: PaneNode | undefined } {
    const layout = layoutsRef.current[workspaceId];
    const paneId = focusRef.current[workspaceId];
    return { paneId, pane: layout && paneId ? panesOf(layout).find((item) => item.id === paneId) : undefined };
  }

  function livePty(paneId: string): string | null {
    const state = runtimeRef.current[paneId];
    return state?.state === "live" ? state.ptyId : null;
  }

  return {
    layouts,
    runtime,
    focus,
    zoomed,
    terminals,
    setFocus,
    patchRuntime,
    engineOfTitle,
    openFirst,
    openAgentPane,
    showSession,
    newTerminal,
    closePane,
    closeMatchingPanes,
    launchHere,
    startCommand,
    startReviewer,
    tileTerminals,
    columnTerminals,
    toggleZoom,
    focusPane,
    setRatio,
    dropPane,
    forget,
    focusedPane,
    livePty,
    reopenHere,
    letGoCutOff,
  };
}
