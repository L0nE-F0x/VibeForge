import { Bot, Columns2, Columns3, FileSearch, FolderPlus, Grid2X2, Maximize2, PanelRight, Play, Rows2, Server, Square, SquareTerminal, TerminalSquare, X } from "lucide-react";
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import type { LiveSession, Workspace, WorkspaceFile } from "../../shared/api.js";
import { shellQuote, tildify } from "../../shared/text.js";
import { call, on, useAccounts, useAgents, useAppInfo, useEngines, useLive, useSettings, useWorkspaces } from "../api.js";
import { AccountSwitcherBar } from "../components/AccountSwitcher.js";
import { setPtyInView, setWorkspaceInView, usePtyAttention } from "../attention.js";
import type { TalkTarget } from "../components/TalkMenu.js";
import { tipProps } from "../components/Tooltip.js";
import { shellNumber } from "../components/WorkspaceState.js";
import { launchKind, type AgyOrchestratorConfig } from "../../shared/launch-options.js";
import { providerForEngine } from "../../shared/accounts.js";
import { AgyOrchestratorPicker } from "../components/AgyOrchestratorPicker.js";
import { Avatar, Button, Empty, Menu, Popover } from "../components/ui.js";
import { Welcome } from "../components/Welcome.js";
import { cliCommand, START_CLI_EVENT, type StartCliDetail } from "../first-run.js";
import { useT } from "../i18n/index.js";
import { panesOf, type PaneNode } from "../pane-layout.js";
import { maskPath, PrivacyPill, usePrivacy } from "../privacy.js";
import { deleteEach, useAction, useConfirm, useDeleted, useDeletedMany, useNav, useToast, type Route } from "../state.js";
import { shortcutKeys } from "../shortcuts.js";
import { MicButton, setDictationTarget, useDictationTarget, type DictationTarget } from "../voice.js";
import {
  addWorkspaceToSplit,
  EMPTY_SPLIT,
  focusSplitWorkspace,
  MAX_SPLIT_WORKSPACES,
  openSideBySide,
  reconcileSplit,
  removeFromSplit,
  selectSingleWorkspace,
  toggleWorkspaceInSplit,
  visibleWorkspaceIds,
  type WorkspaceSplitState,
} from "../workspace-split.js";
import type { AgentLaunchRequest } from "./code/AgentLaunchDialog.js";
import { CODE_SIDE_LAZY_FILES, CodeSide, useCodeSide } from "./code/CodeSide.js";
import { PaneView, type PaneActions } from "./code/PaneView.js";
import { QuickFileModal } from "./code/QuickFileModal.js";
import { ServicesPopover } from "./code/ServicesPopover.js";
import { SplitView } from "./code/SplitView.js";
import { useCodeShortcuts } from "./code/useCodeShortcuts.js";
import { isCodingCli, useWorkspacePanes } from "./code/useWorkspacePanes.js";
import { WorkspaceList } from "./code/WorkspaceList.js";
import { WorkspaceStage } from "./code/WorkspaceStage.js";

/** On-demand Code dialogs and side-panel tabs, preloaded during idle after startup. */
export const CODE_LAZY_FILES = {
  ...CODE_SIDE_LAZY_FILES,
  branchDialog: () => import("./BranchDialog.js"),
  copySetupDialog: () => import("./code/CopySetupDialog.js"),
  agentLaunchDialog: () => import("./code/AgentLaunchDialog.js"),
};
const BranchDialog = lazy(() => CODE_LAZY_FILES.branchDialog().then((module) => ({ default: module.BranchDialog })));
const CopySetupDialog = lazy(() => CODE_LAZY_FILES.copySetupDialog().then((module) => ({ default: module.CopySetupDialog })));
const AgentLaunchDialog = lazy(() => CODE_LAZY_FILES.agentLaunchDialog().then((module) => ({ default: module.AgentLaunchDialog })));

// Code mode: the workspace list, each workspace's panes of terminals, and the files and browser
// panel beside them. The pieces live in ./code/; this puts them together.

function folderAllowed(folder: string, places: readonly string[]): boolean {
  const target = folder.replace(/\/+$/, "");
  return places.some((place) => {
    const allowed = place.replace(/\/+$/, "");
    return target === allowed || target.startsWith(`${allowed}/`);
  });
}

/** One object that never changes, whose members always run the latest render's functions. */
function useStableActions<T extends object>(actions: T): T {
  const latest = useRef(actions);
  latest.current = actions;
  const stable = useRef<T | null>(null);
  if (!stable.current) {
    const forward = {} as Record<string, (...args: unknown[]) => unknown>;
    for (const name of Object.keys(actions)) forward[name] = (...args) => (latest.current as Record<string, (...args: unknown[]) => unknown>)[name](...args);
    stable.current = forward as T;
  }
  return stable.current;
}

export const CodeView = memo(function CodeView({ active, route }: { active: boolean; route: Extract<Route, { view: "code" }> | null }) {
  const t = useT();
  const { go, replace } = useNav();
  const { active: privacyOn } = usePrivacy();
  const { push } = useToast();
  const confirm = useConfirm();
  const deleted = useDeleted();
  const deletedMany = useDeletedMany();
  const file = useWorkspaces();
  const engines = useEngines().data ?? [];
  const accounts = useAccounts().data ?? [];
  const agents = useAgents().data ?? [];
  const settings = useSettings().data;
  const live = useLive().data ?? [];
  const talkOn = settings?.agentTalk.on ?? false;
  const home = useAppInfo().data?.home ?? "";
  const workspaces = useMemo(() => file.data?.workspaces ?? [], [file.data]);
  const categories = useMemo(() => file.data?.categories ?? [], [file.data]);

  const [splitState, setSplitState] = useState<WorkspaceSplitState>(EMPTY_SPLIT);
  const splitRef = useRef(splitState);
  splitRef.current = splitState;
  const [dragPane, setDragPane] = useState<{ workspaceId: string; paneId: string } | null>(null);
  const [columnsOnly, setColumnsOnly] = useState(false);
  const [branchFor, setBranchFor] = useState<Workspace | null>(null);
  const [copySetupFor, setCopySetupFor] = useState<Workspace | null>(null);
  const [agentLaunch, setAgentLaunch] = useState<AgentLaunchRequest | null>(null);
  const [cliMenu, setCliMenu] = useState<{ workspace: Workspace; engine: (typeof engines)[number]; anchor: HTMLElement } | null>(null);
  const [servicesAnchor, setServicesAnchor] = useState<HTMLElement | null>(null);
  const [quickFileOpen, setQuickFileOpen] = useState(false);
  const [agyOrchChoice, setAgyOrchChoice] = useState<AgyOrchestratorConfig | null>(null);
  const ptyAttention = usePtyAttention();

  const workspaceIds = useMemo(() => new Set(workspaces.map((item) => item.id)), [workspaces]);
  const visibleIds = useMemo(() => visibleWorkspaceIds(splitState, workspaceIds), [splitState, workspaceIds]);
  const visibleWorkspaces = useMemo(
    () => visibleIds.map((id) => workspaces.find((item) => item.id === id)).filter((item): item is Workspace => Boolean(item)),
    [visibleIds, workspaces],
  );
  const isSplit = visibleWorkspaces.length >= 2;
  const canGrid = visibleIds.length >= 3;
  const grid = canGrid && !columnsOnly;
  const currentId = splitState.currentId;
  const current = workspaces.find((item) => item.id === currentId) ?? visibleWorkspaces[0] ?? null;
  // The view stays mounted so terminals survive mode switches, but nothing starts until it is opened.
  const [opened, setOpened] = useState(active);
  useEffect(() => {
    if (active) setOpened(true);
  }, [active]);
  const engineLabel = (id: string) => engines.find((engine) => engine.id === id)?.label ?? id;

  // ---------------------------------------------------------------- choose the workspace

  useEffect(() => {
    setSplitState((prev) => {
      const next =
        route?.workspaceId && route.workspaceId !== prev.currentId && workspaceIds.has(route.workspaceId)
          ? focusSplitWorkspace(prev, route.workspaceId)
          : reconcileSplit(prev, workspaceIds, file.data?.lastWorkspaceId ?? workspaces[0]?.id ?? null);
      splitRef.current = next;
      return next;
    });
  }, [route?.workspaceId, workspaces, workspaceIds, file.data?.lastWorkspaceId]);

  const applySplit = (next: WorkspaceSplitState, opts: { nav?: "go" | "replace" } = {}) => {
    splitRef.current = next;
    setSplitState(next);
    if (!next.currentId) return;
    void call("workspaces.select", next.currentId).catch(() => undefined);
    if (route?.workspaceId && route.workspaceId !== next.currentId) {
      if (opts.nav === "go") go({ view: "code", workspaceId: next.currentId });
      else replace({ view: "code", workspaceId: next.currentId });
    }
  };

  const focusWorkspace = (workspace: Workspace) => applySplit(focusSplitWorkspace(splitRef.current, workspace.id));

  const side = useCodeSide(workspaces, current?.id ?? null);
  const panes = useWorkspacePanes({
    opened,
    current,
    visibleWorkspaces,
    route,
    workspaces,
    live,
    engines,
    defaultEngine: settings?.defaultEngine,
    fontSize: settings?.terminalFontSize ?? 13,
  });
  const { layouts, runtime, focus, zoomed, terminals } = panes;
  const currentLayout = current && layouts[current.id];
  const paneTotal = !isSplit && currentLayout ? panesOf(currentLayout).length : 0;

  // The shell's session watch flags CLIs that go quiet out of sight; it needs to know what's shown.
  useEffect(() => setWorkspaceInView(active ? (current?.id ?? null) : null), [active, current?.id]);
  useEffect(() => () => setWorkspaceInView(null), []);
  // Only the focused pane counts as looked at: the others in the workspace keep their glow.
  const focusedPty = active && current ? (runtime[focus[current.id] ?? ""]?.ptyId ?? null) : null;
  useEffect(() => setPtyInView("code", focusedPty), [focusedPty]);
  useEffect(() => () => setPtyInView("code", null), []);

  useCodeShortcuts(active, current, visibleWorkspaces, panes, focusWorkspace, side, () => setQuickFileOpen(true));

  // Workbench UI actions driven by Viby and `vibeforge show`: open preview URLs, open/expand/navigate Viewer, switch side-panel tabs, or split/zoom panes.
  const latestWorkbench = useRef({ workspaces, current, side, panes, focusWorkspace });
  latestWorkbench.current = { workspaces, current, side, panes, focusWorkspace };
  useEffect(() => {
    return on("code-workbench", (event) => {
      const { workspaces: list, current: cur, side: panel, panes: p, focusWorkspace: focusWs } = latestWorkbench.current;
      if (event.kind === "browser-open") {
        const target = list.find((w) => w.id === event.workspaceId);
        if (target) focusWs(target);
        panel.openInBrowser(event.workspaceId, event.url);
        return;
      }
      if (event.kind === "viewer-open") {
        const target = (event.workspaceId && list.find((w) => w.id === event.workspaceId)) || cur || list[0];
        if (!target) return;
        if (!event.preserveFocus && target.id !== cur?.id) focusWs(target);
        panel.openFilePreview(target.id, {
          path: event.path,
          line: event.line,
          title: event.title,
          paths: event.paths,
          mode: event.mode,
        });
        return;
      }
      if (event.kind === "viewer-mode") {
        const target = (event.workspaceId && list.find((w) => w.id === event.workspaceId)) || cur || list[0];
        if (!target) return;
        if (target.id !== cur?.id) focusWs(target);
        panel.setTab("preview", target.id);
        panel.setOpen(true, target.id);
        panel.setViewerMode(event.mode);
        return;
      }
      if (event.kind === "viewer-nav") {
        panel.navigateViewer(event.direction);
        return;
      }
      if (event.kind === "side") {
        const target = (event.workspaceId && list.find((w) => w.id === event.workspaceId)) || cur;
        if (!target) return;
        if (target.id !== cur?.id) focusWs(target);
        if (event.tab === "close") panel.setOpen(false, target.id);
        else {
          panel.setTab(event.tab, target.id);
          panel.setOpen(true, target.id);
        }
        return;
      }
      if (event.kind === "close-panes") {
        // Strictly target `event.workspaceId` without falling back to `cur` or switching active view.
        const ws = list.find((w) => w.id === event.workspaceId);
        if (!ws) return;
        if (event.preserveFocus === false && ws.id !== cur?.id) focusWs(ws);
        void p.closeMatchingPanes(ws, {
          paneIds: event.paneIds,
          ptyIds: event.ptyIds,
          runIds: event.runIds,
          scope: event.scope,
          force: event.force ?? true,
        });
        return;
      }
      if (event.kind === "pane") {
        // When an explicit workspaceId is supplied, fail closed if missing instead of spilling into `cur`.
        const ws = event.workspaceId ? list.find((w) => w.id === event.workspaceId) : cur;
        if (!ws) return;
        const preserveFocus = Boolean(event.preserveFocus || (event.action === "close" && event.workspaceId && ws.id !== cur?.id));
        if (!preserveFocus && ws.id !== cur?.id) focusWs(ws);
        if (event.action === "split-right") p.newTerminal(ws, "row");
        else if (event.action === "split-down") p.newTerminal(ws, "col");
        else if (event.action === "focus-next" || event.action === "focus-prev") {
          const layout = p.layouts[ws.id];
          const all = layout ? panesOf(layout) : [];
          if (!all.length) return;
          const currentPaneId = p.focusedPane(ws.id).paneId;
          const curIdx = currentPaneId ? all.findIndex((item) => item.id === currentPaneId) : -1;
          const delta = event.action === "focus-next" ? 1 : -1;
          const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + all.length) % all.length;
          p.focusPane(ws.id, all[nextIdx].id);
        } else if (
          event.action === "close" &&
          (Boolean(event.paneIds?.length) || Boolean(event.ptyIds?.length) || Boolean(event.runIds?.length) || Boolean(event.scope))
        ) {
          void p.closeMatchingPanes(ws, {
            paneIds: event.paneIds,
            ptyIds: event.ptyIds,
            runIds: event.runIds,
            scope: event.scope,
            force: event.force ?? true,
          });
        } else {
          const { pane } = p.focusedPane(ws.id);
          const fallback = p.layouts[ws.id] ? panesOf(p.layouts[ws.id]!)[0] : undefined;
          const targetPane = pane ?? fallback;
          if (!targetPane) return;
          if (event.action === "zoom") p.toggleZoom(ws.id, targetPane.id);
          else if (event.action === "close") void p.closePane(ws, targetPane, { force: event.force });
        }
      }
    });
  }, []);

  // ---------------------------------------------------------------- dictation

  /** Names whisper should expect in a workspace: its own name and what sits at its top level. */
  const workspaceWords = async (workspace: Workspace) => [workspace.name, ...(await call("files.list", workspace.path)).slice(0, 60).map((node) => node.name)];

  /** A pane as a place for dictated words: pasted into its terminal, or into the launch bar while it has none. */
  function paneTarget(workspace: Workspace, pane: PaneNode): DictationTarget {
    const launchAgentId = pane.launch.type === "engine" ? pane.launch.agentId : undefined;
    const agentName = launchAgentId ? agents.find((a) => a.id === launchAgentId)?.name : null;
    const title = pane.launch.type === "shell" ? t("common.shell") : (agentName ?? engineLabel(pane.launch.engineId));
    return {
      label: `${title} · ${workspace.name}`,
      element: () => document.querySelector<HTMLElement>(`[data-pane="${CSS.escape(pane.id)}"]`),
      insert: (text) => terminals.current.get(pane.id)?.paste(text),
      ptyId: () => panes.livePty(pane.id),
      words: () => workspaceWords(workspace),
    };
  }

  /** The toolbar mic: dictation into the pane that has focus in the workspace on screen, then back to it for Enter. */
  const toolbarMic = useDictationTarget(() => {
    const layout = current ? layouts[current.id] : null;
    const shown = layout ? panesOf(layout) : [];
    const pane = (current && shown.find((item) => item.id === focus[current.id])) ?? shown[0];
    if (!current || !pane) return { label: "", element: () => null, insert: () => undefined };
    const into = paneTarget(current, pane);
    return {
      ...into,
      insert: (text) => {
        into.insert(text);
        terminals.current.get(pane.id)?.focus();
      },
    };
  });

  /**
   * The other coding CLIs open anywhere, for Send to…: this workspace's terminals first. Any other
   * says where it is (another workspace, a task, a chat, a routine), so it is never picked unseen.
   */
  function talkTargets(session: LiveSession, workspace: Workspace): TalkTarget[] {
    const place = (other: LiveSession): string | null => {
      const elsewhere = other.workspaceId === workspace.id ? null : (workspaces.find((item) => item.id === other.workspaceId)?.name ?? null);
      const views: Partial<Record<NonNullable<LiveSession["origin"]>, string>> = { task: t("rail.tasks"), chat: t("rail.chat"), "agent-chat": t("rail.agents"), routine: t("rail.routines") };
      const view = (other.origin && views[other.origin]) || null;
      if (!view && !elsewhere && other.workspaceId !== workspace.id) return t("talk.elsewhere");
      return [view, elsewhere].filter(Boolean).join(" · ") || null;
    };
    return live
      .filter((other) => other.ptyId !== session.ptyId && isCodingCli(other))
      .map((other) => ({
        ptyId: other.ptyId,
        label: agents.find((agent) => agent.id === other.agentId)?.name ?? (other.program || other.title.split(" · ")[0] || other.title),
        where: place(other),
      }))
      .sort((a, b) => Number(a.where !== null) - Number(b.where !== null));
  }

  /** Bring the pane holding `ptyId` forward and into focus, when it is in Code. */
  function focusPty(ptyId: string) {
    for (const [workspaceId, node] of Object.entries(layouts)) {
      const pane = node && panesOf(node).find((item) => runtime[item.id]?.ptyId === ptyId);
      if (!pane) continue;
      const workspace = workspaces.find((item) => item.id === workspaceId);
      if (workspace) focusWorkspace(workspace);
      panes.setFocus((prev) => ({ ...prev, [workspaceId]: pane.id }));
      setTimeout(() => terminals.current.get(pane.id)?.focus(), 0);
      return;
    }
  }

  function insertPath(target: string) {
    if (!current) return;
    const paneId = focus[current.id];
    const handle = paneId ? terminals.current.get(paneId) : undefined;
    if (!handle) {
      push("info", t("code.focusFirst"), t("code.focusFirstBody"));
      return;
    }
    handle.paste(`${shellQuote(target)} `);
  }

  const paneActions = useStableActions<PaneActions>({
    focus: (workspace, pane) => {
      if (workspace.id !== splitRef.current.currentId) focusWorkspace(workspace);
      setDictationTarget(paneTarget(workspace, pane));
      panes.focusPane(workspace.id, pane.id);
    },
    register: (paneId, handle) => {
      if (handle) terminals.current.set(paneId, handle);
      else terminals.current.delete(paneId);
    },
    exited: (paneId, text) => panes.patchRuntime(paneId, { state: "exited", exitText: text }),
    start: (workspace, pane, launch, continueSession) => void panes.launchHere(workspace, pane, launch, { continueSession }),
    close: (workspace, pane) => void panes.closePane(workspace, pane),
    review: (runId) => go({ view: "runs", runId }),
    drag: (paneId, workspaceId) => setDragPane(paneId && workspaceId ? { workspaceId, paneId } : null),
    drop: (workspace, pane, sourceId, zone) => {
      setDragPane(null);
      panes.dropPane(workspace.id, sourceId, pane.id, zone);
    },
    zoom: (workspace, pane) => panes.toggleZoom(workspace.id, pane.id),
    openLink: (workspace, url) => side.openInBrowser(workspace.id, url),
    previewFile: (workspace, file) => side.openFilePreview(workspace.id, file),
    revealFile: (workspace, filePath) => side.revealInFiles(workspace.id, filePath),
    draft: (toPty) => focusPty(toPty),
    newReviewer: (workspace, pane, engineId) => panes.startReviewer(workspace, pane.id, engineId),
    typed: (paneId) => panes.patchRuntime(paneId, { fresh: false }),
    reopen: (workspace, pane) => panes.reopenHere(workspace, pane),
    letGo: (paneId) => panes.letGoCutOff(paneId),
    startAgent: (workspace, pane) => setAgentLaunch({ workspace, pane }),
    handoffAccount: (ptyId) => {
      void call("accounts.handoffPane", ptyId).catch((error: unknown) => push("error", t("accounts.switchFailed"), error instanceof Error ? error.message : String(error)));
    },
  });

  const [quickLaunchAgent] = useAction(async (workspace: Workspace, agentId: string, engineId?: string) => {
    const agent = agents.find((item) => item.id === agentId);
    if (!agent) return;
    const chosenEngine = engineId || agent.engine;
    const res = await call("code.engine", { workspaceId: workspace.id, engineId: chosenEngine, agentId: agent.id });
    await panes.openAgentPane(workspace, res.ptyId, res.runId, { type: "engine", engineId: chosenEngine, agentId: agent.id });
  }, t("code.startFailed"));

  // The tour's last step and Home's "Run a CLI": a new shell in that workspace with the CLI typed
  // into it, because the person clicked that CLI. It answers with the terminal's id.
  const latestStart = useRef({ workspaces, engines, panes, focusWorkspace });
  latestStart.current = { workspaces, engines, panes, focusWorkspace };
  useEffect(() => {
    const onStart = (event: Event) => {
      const { workspaceId, engineId, done } = (event as CustomEvent<StartCliDetail>).detail;
      const { workspaces: list, engines: found, panes: p, focusWorkspace: focusWs } = latestStart.current;
      const workspace = list.find((item) => item.id === workspaceId);
      const engine = engineId ? found.find((item) => item.id === engineId && item.available) : null;
      if (!workspace || (engineId && !engine)) {
        done(null);
        return;
      }
      setOpened(true);
      focusWs(workspace);
      void (engine?.local ? p.openFirst(workspace, { type: "engine", engineId: engine.id }) : p.startCommand(workspace, engine ? cliCommand(engine) : null)).then(done, () => done(null));
    };
    window.addEventListener(START_CLI_EVENT, onStart);
    return () => window.removeEventListener(START_CLI_EVENT, onStart);
  }, []);

  // ---------------------------------------------------------------- workspaces

  const [addWorkspace] = useAction(async (categoryId?: string | null) => {
    const folder = await call("app.pickFolder", t("code.empty.action"));
    if (!folder) return;
    const next = await call("workspaces.add", folder, categoryId ?? null);
    if (next.lastWorkspaceId) applySplit(selectSingleWorkspace(next.lastWorkspaceId));
  }, t("code.addFailed"));

  /**
   * Removes one workspace, or several picked in the list, at once, with Undo on the toast. Only
   * terminals of Code's own there would stop, and that can't be undone, so then it asks first.
   * True once they're gone.
   */
  const [removeWorkspaces] = useAction(async (picked: Workspace[]) => {
    if (!picked.length) return false;
    const ids = new Set(picked.map((workspace) => workspace.id));
    // What removing stops, as the main process counts it: Code's terminals and shells. Agents', tasks' and routines' runs go on.
    const running = live.filter((session) => session.workspaceId && ids.has(session.workspaceId) && (session.origin === "code" || session.kind === "shell")).length;
    if (running) {
      const ok = await confirm({
        title: picked.length === 1 ? t("code.removeTitle", { name: picked[0].name }) : t.count("code.removeManyTitle", picked.length),
        body: [picked.length === 1 ? t("code.removeBody") : t("code.removeManyBody"), t.count("code.removeRunning", running)].join(" "),
        confirm: picked.length === 1 ? t("code.removeConfirm") : t.count("code.removeManyConfirm", picked.length),
        danger: true,
      });
      if (!ok) return false;
    }
    const { gone, deleted: undo, error } = await deleteEach(picked, async (workspace) => {
      const result = await call("workspaces.remove", workspace.id);
      await call("dock.release", workspace.id).catch(() => undefined);
      side.forgetDock(workspace.id);
      panes.forget(workspace.id);
      setSplitState((prev) => {
        const after = removeFromSplit(prev, workspace.id);
        const next = after.currentId === workspace.id ? { ...after, currentId: null } : after;
        splitRef.current = next;
        return next;
      });
      return result;
    });
    if (gone.length === 1) deleted(t("code.removedNamed", { name: gone[0].name }), undo[0]);
    else deletedMany(t.count("code.removedMany", gone.length), undo);
    if (error) throw error;
    return true;
  }, t("code.removeFailed"));

  function select(workspace: Workspace) {
    applySplit(selectSingleWorkspace(workspace.id), { nav: "go" });
  }

  function toggleSideBySide(workspace: Workspace) {
    const { next, limited } = toggleWorkspaceInSplit(splitRef.current, workspace.id);
    if (limited) {
      push("info", t("code.sideBySideLimitTitle"), t("code.sideBySideLimit", { max: MAX_SPLIT_WORKSPACES }));
      return;
    }
    applySplit(next);
  }

  function addSideBySide(workspace: Workspace) {
    const { next, limited } = addWorkspaceToSplit(splitRef.current, workspace.id);
    if (limited) {
      push("info", t("code.sideBySideLimitTitle"), t("code.sideBySideLimit", { max: MAX_SPLIT_WORKSPACES }));
      return;
    }
    applySplit(next);
  }

  function removeSideBySide(workspaceId: string) {
    applySplit(removeFromSplit(splitRef.current, workspaceId));
  }

  function openSideBySideWorkspaces(picked: Workspace[]) {
    applySplit(openSideBySide(picked.map((item) => item.id), splitRef.current.currentId));
  }

  function exitSplit() {
    if (current) applySplit(selectSingleWorkspace(current.id));
  }

  function resizeColumns(weights: number[]) {
    setSplitState((prev) => (prev.splitIds.length === weights.length ? { ...prev, weights } : prev));
  }

  function openedBranch(file: WorkspaceFile) {
    setBranchFor(null);
    const id = file.lastWorkspaceId;
    if (!id) return;
    const workspace = file.workspaces.find((item) => item.id === id);
    if (workspace) select(workspace);
  }

  // ---------------------------------------------------------------- render

  return (
    <div className="view" hidden={!active}>
      <div className="code-view">
        <WorkspaceList
          active={active}
          workspaces={workspaces}
          categories={categories}
          currentId={current?.id ?? null}
          splitIds={isSplit ? visibleIds : []}
          onSelect={select}
          onToggleSideBySide={toggleSideBySide}
          onAddSideBySide={addSideBySide}
          onRemoveSideBySide={(workspace) => removeSideBySide(workspace.id)}
          onOpenSideBySide={openSideBySideWorkspaces}
          onAdd={(categoryId) => void addWorkspace(categoryId)}
          onRemove={async (picked) => (await removeWorkspaces(picked)) === true}
          onBranch={setBranchFor}
          onCopySetup={setCopySetupFor}
          onStartAgent={agents.length > 0 ? (workspace) => setAgentLaunch({ workspace }) : undefined}
        />

        {!current ? (
          <Welcome
            icon={SquareTerminal}
            title={t("code.empty.title")}
            body={t("code.empty.body")}
            actions={
              <Button variant="primary" icon={FolderPlus} onClick={() => void addWorkspace()}>
                {t("code.empty.action")}
              </Button>
            }
          />
        ) : (
          <div className="code-main">
            <div className="code-toolbar">
              <div className="vstack grow" style={{ gap: 0 }}>
                <strong className="truncate" style={{ fontSize: "var(--fs-md)" }}>
                  {current.name}
                </strong>
                <button
                  type="button"
                  className={`faint mono truncate${privacyOn ? " privacy-masked" : ""}`}
                  style={{ fontSize: "var(--fs-xs)", textAlign: "left" }}
                  onClick={() => void call("app.openPath", current.path)}
                  {...tipProps(privacyOn ? t("privacy.hiddenPath") : t("common.openFileManager"))}
                >
                  {privacyOn ? maskPath(current.path, home) : tildify(current.path, home)}
                </button>
              </div>
              <AccountSwitcherBar
                focusEngineId={(() => {
                  const focusedPaneId = focus[current.id];
                  const focusedSession = focusedPaneId ? live.find((item) => item.ptyId === runtime[focusedPaneId]?.ptyId) : null;
                  return focusedSession?.engineId ?? focusedSession?.programEngineId ?? null;
                })()}
              />
              <PrivacyPill />
              {isSplit && (
                <span className="ws-count mono" {...tipProps(t("shortcuts.sideBySide"), { kbd: t("shortcuts.ctrlClick") })}>
                  {visibleIds.length}/{MAX_SPLIT_WORKSPACES}
                </span>
              )}
              {canGrid && (
                <Button size="sm" variant="ghost" icon={grid ? Columns3 : Grid2X2} tip={t(grid ? "code.workspaceColumns" : "code.workspaceGrid")} onClick={() => setColumnsOnly(!columnsOnly)} />
              )}
              {(paneTotal === 3 || paneTotal === 4) && (
                <Button size="sm" variant="ghost" icon={Grid2X2} tip={t("code.tileTerminals")} onClick={() => panes.tileTerminals(current.id)} />
              )}
              {paneTotal >= 2 && (
                <Button size="sm" variant="ghost" icon={Columns3} tip={t("code.terminalColumns")} onClick={() => panes.columnTerminals(current.id)} />
              )}
              {isSplit && (
                <Button size="sm" variant="ghost" icon={Square} aria-label={t("code.singleView")} tip={t("code.singleViewTip")} onClick={exitSplit}>
                  <span className="ws-single-label">{t("code.singleView")}</span>
                </Button>
              )}
              <MicButton size="sm" target={toolbarMic.target} hint={t("code.dictate")} disabled={!layouts[current.id]} />
              {(() => {
                const runningServices = live.filter((item) => item.workspaceId === current.id && item.serviceId).length;
                return (
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={Server}
                    pressed={Boolean(servicesAnchor)}
                    tip={t("services.title")}
                    data-testid="code-services-btn"
                    onClick={(event) => setServicesAnchor(servicesAnchor ? null : event.currentTarget)}
                  >
                    {runningServices > 0 ? <span className="chip accent mono">{runningServices}</span> : null}
                  </Button>
                );
              })()}
              <Button
                size="sm"
                variant="ghost"
                icon={FileSearch}
                tip={t("quickFile.button")}
                kbd={shortcutKeys("code.quickFile")}
                data-testid="code-quick-file-btn"
                onClick={() => setQuickFileOpen(true)}
              />
              {agents.length > 0 && (
                <Button size="sm" variant="ghost" icon={Bot} tip={t("code.startWithAgent")} onClick={() => setAgentLaunch({ workspace: current })} />
              )}
              <span className="toolbar-sep" />
              <Button size="sm" variant="ghost" icon={Columns2} tip={t("code.splitRight")} kbd={shortcutKeys("code.splitRight")} onClick={() => panes.newTerminal(current, "row")} />
              <Button size="sm" variant="ghost" icon={Rows2} tip={t("code.splitDown")} kbd={shortcutKeys("code.splitDown")} onClick={() => panes.newTerminal(current, "col")} />
              <span className="toolbar-sep" />
              <Button size="sm" variant="ghost" icon={PanelRight} pressed={side.open} tip={t("code.sideTip")} onClick={() => side.setOpen(!side.open)} />
            </div>

            <div className="code-work">
              <WorkspaceStage ids={visibleIds} grid={grid} weights={splitState.weights} onWeights={resizeColumns}>
                {workspaces.map((workspace) => {
                  const layout = layouts[workspace.id];
                  const splitIndex = visibleIds.indexOf(workspace.id);
                  const visible = splitIndex >= 0;
                  if ((layout === undefined || layout === null) && !visible) return null;
                  const isFocusedWorkspace = workspace.id === current.id;
                  const weight = isSplit && visible ? (splitState.weights[splitIndex] ?? 1) : 1;
                  const paneCount = layout ? panesOf(layout).length : 0;
                  const zoomedPane = layout && zoomed[workspace.id] && panesOf(layout).some((pane) => pane.id === zoomed[workspace.id]) ? zoomed[workspace.id] : null;
                  return (
                    <div
                      key={workspace.id}
                      className={`workspace-col${isSplit && isFocusedWorkspace ? " is-focused" : ""}`}
                      data-workspace-col={workspace.id}
                      data-grid-slot={grid && visible ? splitIndex + 1 : undefined}
                      style={visible ? (isSplit ? { flex: `${weight} 1 0px`, order: splitIndex * 2 } : undefined) : { display: "none" }}
                      onMouseDown={(event) => {
                        if (isSplit && !isFocusedWorkspace && !(event.target as HTMLElement).closest(".ws-col-actions")) {
                          focusWorkspace(workspace);
                        }
                      }}
                    >
                      {isSplit && visible && (
                        <div
                          className="workspace-col-head"
                          onClick={(event) => {
                            if ((event.target as HTMLElement).closest("button")) return;
                            focusWorkspace(workspace);
                            const paneId = panes.focusedPane(workspace.id).paneId;
                            if (paneId) terminals.current.get(paneId)?.focus();
                          }}
                        >
                          <span className={`ws-split-badge${isFocusedWorkspace ? " is-focused" : ""}`} aria-hidden>
                            {splitIndex + 1}
                          </span>
                          <strong className="ws-col-title truncate">{workspace.name}</strong>
                          <button
                            type="button"
                            className={`ws-col-path faint mono truncate${privacyOn ? " privacy-masked" : ""}`}
                            onClick={() => void call("app.openPath", workspace.path)}
                            {...tipProps(privacyOn ? t("privacy.hiddenPath") : t("common.openFileManager"))}
                          >
                            {privacyOn ? maskPath(workspace.path, home) : tildify(workspace.path, home)}
                          </button>
                          <span className="grow" />
                          <div className="ws-col-actions">
                            <Button size="sm" variant="ghost" icon={Maximize2} tip={t("code.showAlone")} onClick={() => select(workspace)} />
                            <Button size="sm" variant="ghost" icon={X} tip={t("code.removeFromSideBySide")} onClick={() => removeSideBySide(workspace.id)} />
                          </div>
                        </div>
                      )}
                      {layout === undefined ? (
                        <div className="canvas" />
                      ) : layout === null ? (
                        <div className="canvas">
                          <Empty
                            icon={SquareTerminal}
                            title={t("code.noPanes.title")}
                            actions={
                              <div className="vstack" style={{ gap: 10, alignItems: "center" }}>
                                <div className="hstack wrap" style={{ gap: 8, justifyContent: "center" }}>
                                  <Button variant="primary" icon={TerminalSquare} kbd={shortcutKeys("code.splitRight")} onClick={() => panes.openFirst(workspace, { type: "shell" })}>
                                    {t("code.newTerminal")}
                                  </Button>
                                  {/* The CLIs found on this machine, one click each instead of a shell and typing. */}
                                  {engines
                                    .filter((engine) => engine.available)
                                    .map((engine) => {
                                      const isAgy = launchKind(engine) === "agy";
                                      return (
                                        <span key={engine.id} className="hstack wrap" style={{ gap: 4, justifyContent: "center" }}>
                                          <Button
                                            icon={Play}
                                            tip={agents.length > 0 ? `${t("code.startEngine", { engine: engine.label })} · ${t("code.rightClickAgent")}` : t("code.startEngine", { engine: engine.label })}
                                            onContextMenu={
                                              agents.length > 0
                                                ? (event) => {
                                                    event.preventDefault();
                                                    setCliMenu({ workspace, engine, anchor: event.currentTarget });
                                                  }
                                                : undefined
                                            }
                                            onClick={() =>
                                              panes.openFirst(workspace, {
                                                type: "engine",
                                                engineId: engine.id,
                                                ...(isAgy && agyOrchChoice?.enabled ? { agyOrchestrator: agyOrchChoice } : {}),
                                              })
                                            }
                                          >
                                            {engine.label}
                                          </Button>
                                          {isAgy && (
                                            <AgyOrchestratorPicker
                                              variant="compact"
                                              engine={engine}
                                              value={agyOrchChoice}
                                              onChange={setAgyOrchChoice}
                                              testId="code-empty-agy-orch"
                                            />
                                          )}
                                        </span>
                                      );
                                    })}
                                </div>
                                {agents.length > 0 && (
                                  <div className="hstack wrap" style={{ gap: 8, justifyContent: "center" }} data-testid="code-empty-agents">
                                    {agents
                                      .filter((agent) => folderAllowed(workspace.path, agent.places))
                                      .map((agent) => (
                                        <Button
                                          key={agent.id}
                                          tip={t("code.startAgentInWorkspace", { agent: agent.name })}
                                          onClick={() => void quickLaunchAgent(workspace, agent.id)}
                                          onContextMenu={(event) => {
                                            event.preventDefault();
                                            setAgentLaunch({ workspace, agent });
                                          }}
                                        >
                                          <span className="hstack" style={{ gap: 6 }}>
                                            <Avatar name={agent.name} />
                                            <span>{agent.name}</span>
                                          </span>
                                        </Button>
                                      ))}
                                    <Button icon={Bot} variant="ghost" onClick={() => setAgentLaunch({ workspace })}>
                                      {t("code.startWithAgent")}
                                    </Button>
                                  </div>
                                )}
                              </div>
                            }
                          >
                            {t("code.noPanes.body")}
                          </Empty>
                        </div>
                      ) : (
                        <div className={`canvas${zoomedPane ? " has-zoom" : ""}`}>
                          <SplitView
                            node={layout}
                            onRatio={(path, ratio, done) => panes.setRatio(workspace.id, path, ratio, done)}
                            renderPane={(pane) => {
                              const session = live.find((item) => item.ptyId === runtime[pane.id]?.ptyId);
                              // A launched CLI is its own run; a shell has one while a CLI typed into it is recorded.
                              const runId = runtime[pane.id]?.runId ?? session?.runId ?? null;
                              const launchAgentId = pane.launch.type === "engine" ? pane.launch.agentId : undefined;
                              const sessionEngineId = session?.engineId ?? session?.programEngineId ?? null;
                              const matchedProvider = sessionEngineId ? providerForEngine({ id: sessionEngineId }) : null;
                              const providerView = matchedProvider ? accounts.find((item) => item.id === matchedProvider.id && item.mode === "env-dir" && item.accounts.length >= 2) : null;
                              const activeAcct = providerView ? providerView.accounts.find((acc) => acc.id === providerView.activeId) : null;
                              const sessionAcctId = session?.accountId ?? providerView?.accounts.find((acc) => acc.primary)?.id ?? null;
                              const accountLabel = providerView && session ? (session.accountLabel ?? providerView.accounts.find((acc) => acc.id === sessionAcctId)?.label ?? null) : null;
                              const accountOutdated = Boolean(providerView && session?.kind === "run" && sessionAcctId && sessionAcctId !== providerView.activeId);
                              return (
                                <PaneView
                                  key={pane.id}
                                  workspace={workspace}
                                  pane={pane}
                                  agent={launchAgentId ? (agents.find((agent) => agent.id === launchAgentId) ?? null) : null}
                                  hasAgents={agents.length > 0}
                                  runtime={runtime[pane.id]}
                                  runId={runId}
                                  program={session?.program ?? null}
                                  cwd={session?.programCwd || session?.cwd || workspace.path}
                                  shellNumber={shellNumber(runtime[pane.id]?.ptyId, live)}
                                  needsYou={ptyAttention.get(runtime[pane.id]?.ptyId ?? "")?.attention === "waiting"}
                                  alsoHere={(session?.alsoHere ?? []).map((other) => agents.find((agent) => agent.id === other.agentId)?.name ?? other.label)}
                                  talk={session?.talk ?? null}
                                  talkTargets={session && isCodingCli(session) && talkOn ? talkTargets(session, workspace) : []}
                                  reviewEngines={session && isCodingCli(session) && talkOn ? engines.filter((engine) => engine.available) : []}
                                  engines={engines}
                                  accountLabel={accountLabel}
                                  accountOutdated={accountOutdated}
                                  accountActiveLabel={activeAcct?.label ?? null}
                                  active={active && visible && (!zoomedPane || zoomedPane === pane.id)}
                                  focused={isFocusedWorkspace && focus[workspace.id] === pane.id}
                                  canZoom={paneCount > 1}
                                  canMove={paneCount > 1 && !zoomedPane}
                                  dragging={dragPane?.workspaceId === workspace.id ? dragPane.paneId : null}
                                  zoomed={zoomedPane === pane.id}
                                  actions={paneActions}
                                />
                              );
                            }}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </WorkspaceStage>
              {side.open && <CodeSide panel={side} workspace={current} active={active} onInsert={insertPath} />}
            </div>
          </div>
        )}
      </div>
      {(branchFor || copySetupFor || agentLaunch) && (
        <Suspense fallback={null}>
          {branchFor && <BranchDialog workspace={branchFor} onClose={() => setBranchFor(null)} onOpened={openedBranch} />}
          {copySetupFor && <CopySetupDialog workspace={copySetupFor} onClose={() => setCopySetupFor(null)} />}
          {agentLaunch && (
            <AgentLaunchDialog
              request={agentLaunch}
              workspaces={workspaces}
              agents={agents}
              engines={engines}
              live={live}
              onClose={() => setAgentLaunch(null)}
              onLaunched={(outcome) => {
                setAgentLaunch(null);
                const targetWs = workspaces.find((item) => item.id === outcome.workspaceId);
                if (targetWs && !outcome.copy) {
                  focusWorkspace(targetWs);
                  void panes.openAgentPane(targetWs, outcome.ptyId, outcome.runId, outcome.launch, {
                    replacePaneId: outcome.replacedPane?.id,
                    focus: true,
                  });
                } else {
                  go({ view: "code", workspaceId: outcome.workspaceId, ptyId: outcome.ptyId });
                }
              }}
            />
          )}
        </Suspense>
      )}
      {servicesAnchor && current && (
        <ServicesPopover
          workspace={current}
          live={live}
          anchor={servicesAnchor}
          onClose={() => setServicesAnchor(null)}
          onOpenUrl={(url) => side.openInBrowser(current.id, url)}
        />
      )}
      {quickFileOpen && current && (
        <QuickFileModal
          workspace={current}
          onClose={() => setQuickFileOpen(false)}
          onOpenFile={(filePath) => side.openFilePreview(current.id, { path: filePath })}
          onInsertPath={insertPath}
        />
      )}
      {cliMenu && (
        <Popover anchor={cliMenu.anchor} onClose={() => setCliMenu(null)}>
          <Menu
            onClose={() => setCliMenu(null)}
            items={[
              { heading: t("code.startAgentWithCli", { engine: cliMenu.engine.label }) },
              ...agents
                .filter((agent) => folderAllowed(cliMenu.workspace.path, agent.places))
                .map((agent) => ({
                  label: agent.name,
                  icon: Bot,
                  onSelect: () => void quickLaunchAgent(cliMenu.workspace, agent.id, cliMenu.engine.id),
                })),
              "sep",
              {
                label: t("code.chooseAgentOptions"),
                icon: Bot,
                onSelect: () => setAgentLaunch({ workspace: cliMenu.workspace, engineId: cliMenu.engine.id }),
              },
            ]}
          />
        </Popover>
      )}
    </div>
  );
});
