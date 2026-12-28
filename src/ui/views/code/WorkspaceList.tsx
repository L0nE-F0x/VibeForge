import { ArrowLeft, ArrowLeftRight, ArrowRight, ArrowUpDown, Bell, BellOff, Bot, Columns2, Copy, FileDiff, FolderOpen, FolderPlus, FolderTree, GitBranch, Laptop, Maximize2, MoreHorizontal, Pencil, Plus, Tag, Trash2, X } from "lucide-react";
import { stripMarks } from "../../strip-marks.js";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LiveSession, MaestroCopy, SyncShare, SyncView, Workspace, WorkspaceCategory } from "../../../shared/api.js";
import { tildify } from "../../../shared/text.js";
import { call, useAppInfo, useLive, useOrchestrator, useSync, useTasks, useWorkspaceStatus } from "../../api.js";
import { useAttention, usePtyAttention } from "../../attention.js";
import { ListTools, NoMatch, PickMark, useSelection, viewMenu, viewTipText, type ViewChip } from "../../components/ListTools.js";
import { SidePanel, StripItem } from "../../components/SidePanel.js";
import { SyncNotices } from "../../components/SyncNotices.js";
import { tipProps } from "../../components/Tooltip.js";
import { Button, Field, Input, Menu, MenuButton, Modal, Popover, type MenuEntry, type MenuItem } from "../../components/ui.js";
import { workspaceMark, WorkspaceState } from "../../components/WorkspaceState.js";
import { useT, type Translator } from "../../i18n/index.js";
import { maskBranch, maskPath, usePrivacy } from "../../privacy.js";
import { useAction, useNav } from "../../state.js";
import { isShortcut } from "../../shortcuts.js";
import {
  activityTime,
  DEFAULT_WORKSPACE_VIEW,
  FILTERS,
  filterCounts,
  groupWorkspaces,
  isDefaultWorkspaceView,
  leafFolder,
  loadWorkspaceView,
  matchesSearch,
  SORTS,
  saveWorkspaceView,
  toggleFilter,
  useWorkspaceCategory,
  workspacesInCategory,
  type WorkspaceFacts,
  type WorkspaceFilter,
  type WorkspaceSort,
  type WorkspaceView,
} from "../../workspace-view.js";
import { MAX_SPLIT_WORKSPACES } from "../../workspace-split.js";
import { shareLine, SyncDialog } from "./SyncDialog.js";
import { dropWorkspaceOnCategory, WORKSPACE_MIME, WorkspaceTabs } from "./WorkspaceTabs.js";

interface CopyReview {
  name: string;
  open: () => void;
}

/** Whether a keyboard event requests a context menu (Menu key or Shift+F10, with no other modifiers). */
export function isContextMenuKey(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">,
): boolean {
  return !event.ctrlKey && !event.altKey && !event.metaKey && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey));
}

export interface BuildWorkspaceMenuArgs {
  workspace: Workspace;
  t: Translator;
  currentId: string | null;
  splitIds: readonly string[];
  categories: readonly WorkspaceCategory[];
  share: SyncShare | null;
  sync: SyncView | null | undefined;
  onSelect: (workspace: Workspace) => void;
  onAddSideBySide: (workspace: Workspace) => void;
  onRemoveSideBySide: (workspace: Workspace) => void;
  onStartAgent?: (workspace: Workspace) => void;
  onOpenFolder: (workspace: Workspace) => void;
  onBranch: (workspace: Workspace) => void;
  onCopySetup: (workspace: Workspace) => void;
  onOpenSync: (workspaceId: string, machineId: string) => void;
  onOpenSyncSettings: () => void;
  onToggleMute: (workspace: Workspace) => void;
  onRename: (workspace: Workspace) => void;
  onToggleCategory: (workspaceId: string, categoryId: string, on: boolean) => void;
  onNewCategory: (workspaceId: string) => void;
  onRemove: (workspace: Workspace) => void;
}

/** Shared context menu entries for a workspace in both the expanded list and collapsed strip. */
export function buildWorkspaceMenuItems({
  workspace,
  t,
  currentId,
  splitIds,
  categories,
  share,
  sync,
  onSelect,
  onAddSideBySide,
  onRemoveSideBySide,
  onStartAgent,
  onOpenFolder,
  onBranch,
  onCopySetup,
  onOpenSync,
  onOpenSyncSettings,
  onToggleMute,
  onRename,
  onToggleCategory,
  onNewCategory,
  onRemove,
}: BuildWorkspaceMenuArgs): MenuEntry[] {
  const isSplit = splitIds.length >= 2;
  const atSplitLimit = splitIds.length >= MAX_SPLIT_WORKSPACES;
  const inSplit = isSplit && splitIds.includes(workspace.id);
  const sideBySideEntries: MenuEntry[] =
    !isSplit && currentId && workspace.id !== currentId
      ? [{ label: t("code.openSideBySide"), icon: Columns2, hint: t("shortcuts.ctrlClick"), onSelect: () => onAddSideBySide(workspace) }, "sep"]
      : inSplit
        ? [
            { label: t("code.showAlone"), icon: Maximize2, onSelect: () => onSelect(workspace) },
            { label: t("code.removeFromSideBySide"), icon: X, hint: t("shortcuts.ctrlClick"), onSelect: () => onRemoveSideBySide(workspace) },
            "sep",
          ]
        : isSplit
          ? [
              {
                label: t("code.addToSideBySide"),
                icon: Columns2,
                hint: t("shortcuts.ctrlClick"),
                disabled: atSplitLimit,
                note: atSplitLimit ? t("code.sideBySideLimit", { max: MAX_SPLIT_WORKSPACES }) : undefined,
                onSelect: () => onAddSideBySide(workspace),
              },
              "sep",
            ]
          : [];
  const syncEntries: MenuItem[] = share
    ? [{ label: t("sync.menuSettings", { machine: share.machineName }), icon: Laptop, onSelect: () => onOpenSync(workspace.id, share.machineId) }]
    : sync?.running && sync.machines.length
      ? sync.machines.map((machine) => ({
          label: t("sync.menu", { machine: machine.name }),
          icon: Laptop,
          onSelect: () => onOpenSync(workspace.id, machine.id),
        }))
      : [{ label: t("sync.menuSetup"), icon: Laptop, onSelect: onOpenSyncSettings }];
  return [
    ...sideBySideEntries,
    ...(onStartAgent ? [{ label: t("code.startWithAgent"), icon: Bot, onSelect: () => onStartAgent(workspace) }, "sep" as const] : []),
    { label: t("code.openFolder"), icon: FolderOpen, onSelect: () => onOpenFolder(workspace) },
    { label: t("code.openBranch"), icon: GitBranch, onSelect: () => onBranch(workspace) },
    { label: t("code.copySetup"), icon: Copy, onSelect: () => onCopySetup(workspace) },
    ...syncEntries,
    {
      label: t(workspace.muted ? "code.unmuteNotifications" : "code.muteNotifications"),
      icon: workspace.muted ? Bell : BellOff,
      onSelect: () => onToggleMute(workspace),
    },
    { label: t("common.rename"), icon: Pencil, onSelect: () => onRename(workspace) },
    "sep",
    { heading: t("code.categoriesHeading") },
    ...categories.map((category): MenuItem => {
      const member = Boolean(workspace.categories?.includes(category.id));
      return {
        label: category.name,
        role: "menuitemcheckbox",
        checked: member,
        keepOpen: true,
        onSelect: () => onToggleCategory(workspace.id, category.id, !member),
      };
    }),
    { label: t("code.categoryNewMenu"), icon: Plus, onSelect: () => onNewCategory(workspace.id) },
    "sep",
    { label: t("code.removeWorkspace"), icon: Trash2, danger: true, onSelect: () => onRemove(workspace) },
  ];
}

function restoreStripFocus(target: HTMLElement | null, workspaceId?: string): void {
  if (typeof requestAnimationFrame === "undefined") return;
  requestAnimationFrame(() => {
    const activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body) return;
    if (target?.isConnected) {
      target.focus({ preventScroll: true });
      return;
    }
    if (workspaceId) {
      const fallback = document.querySelector<HTMLElement>(`.list-strip .strip-item[data-workspace-id="${CSS.escape(workspaceId)}"]`);
      fallback?.focus({ preventScroll: true });
    }
  });
}

/**
 * Code's list of workspaces: pick one, drag to reorder, double-click or F2 to rename, ⋯ for the rest.
 * Above it, a search, category tabs, a composable filter/sort/group menu, active view pills, and Select.
 */
export function WorkspaceList({
  active,
  workspaces,
  categories,
  currentId,
  splitIds,
  onSelect,
  onToggleSideBySide,
  onAddSideBySide,
  onRemoveSideBySide,
  onOpenSideBySide,
  onAdd,
  onRemove,
  onBranch,
  onCopySetup,
  onStartAgent,
}: {
  /** Code is on screen. Hidden, the list doesn't ask git for each workspace's state every 30 s. */
  active: boolean;
  workspaces: Workspace[];
  categories: readonly WorkspaceCategory[];
  currentId: string | null;
  /** Workspaces currently shown side by side (length >= 2); empty in single view. */
  splitIds: readonly string[];
  onSelect: (workspace: Workspace) => void;
  /** Ctrl+Click: add or remove this workspace from side-by-side view. */
  onToggleSideBySide: (workspace: Workspace) => void;
  /** Menu: open this workspace beside the currently shown one(s). */
  onAddSideBySide: (workspace: Workspace) => void;
  /** Menu: remove this workspace from side-by-side view without stopping its terminals. */
  onRemoveSideBySide: (workspace: Workspace) => void;
  /** Open these selected workspaces together side by side. */
  onOpenSideBySide: (workspaces: Workspace[]) => void;
  onAdd: (categoryId?: string | null) => void;
  /** Remove these (one, or several picked), after asking; true once they're gone. */
  onRemove: (workspaces: Workspace[]) => Promise<boolean>;
  /** Open a branch of it beside it, as its own workspace. */
  onBranch: (workspace: Workspace) => void;
  /** Edit what comes along when a copy of this workspace is made. */
  onCopySetup: (workspace: Workspace) => void;
  /** Open the saved-agent launch dialog for this workspace. */
  onStartAgent?: (workspace: Workspace) => void;
}) {
  const t = useT();
  const { active: privacyOn } = usePrivacy();
  const live = useLive().data ?? [];
  const attention = useAttention();
  const ptyAttention = usePtyAttention();
  const workspaceStatus = useWorkspaceStatus(active);
  const statuses = workspaceStatus.data;
  // Back on screen: read it again at once rather than show what it was when Code was left.
  const wasActive = useRef(active);
  const reloadStatus = workspaceStatus.reload;
  useEffect(() => {
    if (active && !wasActive.current) void reloadStatus();
    wasActive.current = active;
  }, [active, reloadStatus]);
  const copies = useOrchestrator().data?.copies ?? [];
  const tasks = useTasks().data ?? [];
  const home = useAppInfo().data?.home ?? "";
  const [renaming, setRenaming] = useState<string | null>(null);
  const skipBlurRef = useRef(false);
  const startRename = (id: string) => {
    skipBlurRef.current = false;
    setRenaming(id);
  };
  const [dragWorkspace, setDragWorkspace] = useState<{ id: string; over: number | null } | null>(null);
  const [workspaceMenu, setWorkspaceMenu] = useState<{ workspaceId: string; anchor: HTMLElement; fromStrip: boolean } | null>(null);
  const [selectionMenu, setSelectionMenu] = useState<HTMLElement | null>(null);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [renameModal, setRenameModal] = useState<{ workspaceId: string; returnFocusTo: HTMLElement | null } | null>(null);
  const [newCategoryModal, setNewCategoryModal] = useState<{ workspaceIds: string[]; returnFocusTo: HTMLElement | null } | null>(null);
  const sync = useSync().data;
  const { go } = useNav();
  /** The workspace whose sync is being set up or looked at, and the machine it is with. */
  const [syncing, setSyncing] = useState<{ workspaceId: string; machineId: string } | null>(null);
  /** With the list folded to its strip, what another machine asks is behind a mark there. */
  const [asksOpen, setAsksOpen] = useState(false);
  const asks = (sync?.requests.length ?? 0) + (sync?.offers.length ?? 0);
  const shareByWorkspace = useMemo(() => {
    const map = new Map<string, SyncShare>();
    for (const share of sync?.shares ?? []) {
      if (share.workspaceId && !map.has(share.workspaceId)) map.set(share.workspaceId, share);
    }
    return map;
  }, [sync?.shares]);
  const shareOf = useCallback((workspaceId: string) => shareByWorkspace.get(workspaceId) ?? null, [shareByWorkspace]);

  const openWorkspaceMenu = useCallback((workspaceId: string, anchor: HTMLElement, fromStrip: boolean) => {
    setWorkspaceMenu((prev) =>
      prev && prev.workspaceId === workspaceId && prev.anchor === anchor && prev.fromStrip === fromStrip
        ? prev
        : { workspaceId, anchor, fromStrip },
    );
  }, []);

  const handleCollapsedChange = useCallback((collapsed: boolean) => {
    setPanelCollapsed(collapsed);
    setWorkspaceMenu(null);
    setSelectionMenu(null);
    setRenaming(null);
  }, []);

  const menuWorkspace = workspaceMenu ? (workspaces.find((item) => item.id === workspaceMenu.workspaceId) ?? null) : null;
  const renameModalWorkspace = renameModal ? (workspaces.find((item) => item.id === renameModal.workspaceId) ?? null) : null;

  useEffect(() => {
    if (!active) {
      setWorkspaceMenu(null);
      setSelectionMenu(null);
    }
  }, [active]);

  useEffect(() => {
    if (workspaceMenu && !menuWorkspace) setWorkspaceMenu(null);
  }, [workspaceMenu, menuWorkspace]);

  useEffect(() => {
    if (renameModal && !renameModalWorkspace) setRenameModal(null);
  }, [renameModal, renameModalWorkspace]);

  const [renameWorkspace] = useAction(async (workspace: Workspace, name: string) => {
    if (name.trim() && name.trim() !== workspace.name) await call("workspaces.update", workspace.id, { name: name.trim() });
    setRenaming(null);
  }, t("code.renameFailed"));

  const [toggleMute] = useAction(async (workspace: Workspace) => {
    await call("workspaces.update", workspace.id, { muted: !workspace.muted });
  }, t("common.saveFailed"));

  const [moveWorkspace] = useAction(async (id: string, toIndex: number) => {
    await call("workspaces.move", id, toIndex);
  }, t("code.moveFailed"));

  const [toggleCategory] = useAction(async (ids: string[], categoryId: string, on: boolean) => {
    await call("workspaces.setCategory", ids, categoryId, on);
  }, t("code.categoryAddFailed"));

  const [moveWorkspaceCategory] = useAction(
    async (workspace: Workspace, targetCategoryId: string, fromCategoryId: string | null, copy: boolean = false) => {
      await dropWorkspaceOnCategory(workspace, targetCategoryId, fromCategoryId, copy);
    },
    t("code.categoryAddFailed"),
  );

  const liveByWorkspace = useMemo(() => {
    const map = new Map<string, LiveSession[]>();
    for (const session of live) {
      if (!session.workspaceId) continue;
      let list = map.get(session.workspaceId);
      if (!list) {
        list = [];
        map.set(session.workspaceId, list);
      }
      list.push(session);
    }
    return map;
  }, [live]);
  const liveCount = (workspaceId: string) => liveByWorkspace.get(workspaceId)?.length ?? 0;

  const latestMarkTsByWorkspace = useMemo(() => {
    const map = new Map<string, number>();
    for (const mark of ptyAttention.values()) {
      if (!mark.workspaceId) continue;
      const ts = activityTime(mark.since);
      if (ts > (map.get(mark.workspaceId) ?? 0)) map.set(mark.workspaceId, ts);
    }
    return map;
  }, [ptyAttention]);

  const { ownCopyByWorkspace, copyReviewByWorkspace, latestCopyTsByWorkspace } = useMemo(() => {
    const wsIds = new Set(workspaces.map((workspace) => workspace.id));
    const own = new Map<string, MaestroCopy>();
    const review = new Map<string, CopyReview>();
    const latestCopyTs = new Map<string, number>();
    for (const copy of copies) {
      const ts = activityTime(copy.at);
      if (copy.openedWorkspaceId) {
        if (!own.has(copy.openedWorkspaceId)) own.set(copy.openedWorkspaceId, copy);
        if (!review.has(copy.openedWorkspaceId)) {
          review.set(copy.openedWorkspaceId, { name: copy.name, open: () => go({ view: "orchestrator", copyId: copy.id }) });
        }
        if (ts > (latestCopyTs.get(copy.openedWorkspaceId) ?? 0)) latestCopyTs.set(copy.openedWorkspaceId, ts);
      }
      if (copy.workspaceId && ts > (latestCopyTs.get(copy.workspaceId) ?? 0)) {
        latestCopyTs.set(copy.workspaceId, ts);
      }
    }
    for (const copy of copies) {
      if ((!copy.openedWorkspaceId || !wsIds.has(copy.openedWorkspaceId)) && copy.workspaceId && !review.has(copy.workspaceId)) {
        review.set(copy.workspaceId, { name: copy.name, open: () => go({ view: "orchestrator", copyId: copy.id }) });
      }
    }
    for (const task of tasks) {
      if (task.workspaceId && task.status === "review" && task.copy && !review.has(task.workspaceId)) {
        review.set(task.workspaceId, { name: task.title, open: () => go({ view: "tasks", taskId: task.id }) });
      }
    }
    return { ownCopyByWorkspace: own, copyReviewByWorkspace: review, latestCopyTsByWorkspace: latestCopyTs };
  }, [workspaces, copies, tasks, go]);

  const latestTaskTsByWorkspace = useMemo(() => {
    const map = new Map<string, number>();
    for (const task of tasks) {
      if (!task.workspaceId) continue;
      const ts = Math.max(activityTime(task.updatedAt), activityTime(task.lastRun?.endedAt), activityTime(task.lastRun?.startedAt));
      if (ts > (map.get(task.workspaceId) ?? 0)) map.set(task.workspaceId, ts);
    }
    return map;
  }, [tasks]);

  /** A Viby copy or isolated task copy waiting for review on this workspace. */
  const copyReviewFor = (workspaceId: string): CopyReview | null => copyReviewByWorkspace.get(workspaceId) ?? null;

  // ------------------------------------------------ categories, search, filter, sort, group, select
  const { currentCategory, activeCategory, selectCategory } = useWorkspaceCategory(categories);
  const [createTabRequest, setCreateTabRequest] = useState<{ key: number; workspaceIds: string[] } | null>(null);
  const createSeq = useRef(0);
  const requestNewCategory = (workspaceIds: string[]) => {
    createSeq.current += 1;
    setCreateTabRequest({ key: createSeq.current, workspaceIds });
  };
  const handleCreateTabHandled = useCallback(() => setCreateTabRequest(null), []);
  // When another view or shortcut switches to a workspace outside the current category tab, reveal its tab or All.
  const prevCurrentId = useRef<string | null>(currentId);
  useEffect(() => {
    const prev = prevCurrentId.current;
    prevCurrentId.current = currentId;
    if (!prev || !currentId || currentId === prev || !activeCategory) return;
    const target = workspaces.find((item) => item.id === currentId);
    if (target && !target.categories?.includes(activeCategory)) {
      const firstKnown = target.categories?.find((id) => categories.some((cat) => cat.id === id)) ?? null;
      selectCategory(firstKnown);
    }
  }, [currentId, activeCategory, workspaces, categories]);

  const [query, setQuery] = useState("");
  const [view, setViewState] = useState<WorkspaceView>(loadWorkspaceView);
  const setView = useCallback((next: Partial<WorkspaceView>) => {
    setViewState((prev) => {
      const merged = { ...prev, ...next };
      saveWorkspaceView(merged);
      return merged;
    });
  }, []);
  const [removing, setRemoving] = useState(false);

  const factsById = useMemo(() => {
    const map = new Map<string, WorkspaceFacts>();
    for (const workspace of workspaces) {
      const sessions = liveByWorkspace.get(workspace.id) ?? [];
      const status = statuses?.[workspace.id];
      const ownCopy = ownCopyByWorkspace.get(workspace.id);
      let latest = Math.max(
        activityTime(status?.lastRunAt),
        activityTime(status?.lastCommitAt),
        latestMarkTsByWorkspace.get(workspace.id) ?? 0,
        latestCopyTsByWorkspace.get(workspace.id) ?? 0,
        latestTaskTsByWorkspace.get(workspace.id) ?? 0,
      );
      for (const session of sessions) {
        latest = Math.max(latest, activityTime(session.quietAt), activityTime(session.cliSince), activityTime(session.startedAt));
      }
      map.set(workspace.id, {
        name: workspace.name,
        path: tildify(workspace.path, home),
        open: sessions.length > 0,
        working: sessions.some((session) => Boolean(session.working)),
        waiting: attention.get(workspace.id) === "waiting",
        review: copyReviewByWorkspace.has(workspace.id),
        synced: shareByWorkspace.has(workspace.id),
        git: status?.git ?? Boolean(ownCopy),
        branch: status?.branch ?? ownCopy?.branch ?? null,
        dirty: status?.dirty ?? 0,
        ahead: status?.ahead ?? 0,
        activityAt: latest,
      });
    }
    return map;
  }, [workspaces, liveByWorkspace, statuses, ownCopyByWorkspace, latestMarkTsByWorkspace, latestCopyTsByWorkspace, latestTaskTsByWorkspace, home, attention, copyReviewByWorkspace, shareByWorkspace]);

  const facts = useCallback(
    (workspace: Workspace): WorkspaceFacts =>
      factsById.get(workspace.id) ?? {
        name: workspace.name,
        path: tildify(workspace.path, home),
        open: false,
        working: false,
        waiting: false,
        review: false,
        synced: false,
      },
    [factsById, home],
  );

  const tabWorkspaces = useMemo(() => workspacesInCategory(workspaces, activeCategory), [workspaces, activeCategory]);
  const hasQuery = query.trim() !== "";
  const hasFilters = view.filters.length > 0;
  const narrowed = hasQuery || hasFilters;
  const viewChanged = !isDefaultWorkspaceView(view);
  const groups = useMemo(() => groupWorkspaces(tabWorkspaces, facts, view, query, t.language), [tabWorkspaces, facts, view, query, t.language]);
  const shown = useMemo(() => groups.flatMap((group) => group.items), [groups]);
  const selection = useSelection(shown, (workspace) => workspace.id);
  const selecting = selection.selecting;
  const counts = useMemo(() => filterCounts(tabWorkspaces, facts, view.filters, query), [tabWorkspaces, facts, view.filters, query]);
  const stripLetters = useMemo(() => stripMarks(shown.map((workspace) => workspace.name)), [shown]);
  // Reordering changes your manual order when flat/unfiltered; dragging onto a category tab works anytime outside Select.
  const canReorder = !narrowed && view.sort === "manual" && view.group === "none" && !selecting;
  const canDrag = (canReorder || categories.length > 0) && !selecting;
  // Only what is on screen gets removed or categorized: a pick that a new search hid stays picked but out of it.
  const picked = selection.picked;
  const toggle = selection.toggle;
  const removePicked = async () => {
    setRemoving(true);
    try {
      if (await onRemove(picked)) selection.setSelecting(false);
    } finally {
      setRemoving(false);
    }
  };
  const canOpenPickedSideBySide = picked.length >= 2 && picked.length <= MAX_SPLIT_WORKSPACES;
  const openPickedSideBySide = () => {
    if (!canOpenPickedSideBySide) return;
    onOpenSideBySide(picked);
    selection.setSelecting(false);
  };
  useEffect(() => {
    if (!selecting) setSelectionMenu(null);
  }, [selecting]);
  const handleDropToCategory = (workspaceId: string, targetCategoryId: string, copy = false) => {
    setDragWorkspace(null);
    const workspace = workspaces.find((item) => item.id === workspaceId);
    if (!workspace) return;
    void moveWorkspaceCategory(workspace, targetCategoryId, activeCategory, copy);
  };

  const filterLabels: Record<WorkspaceFilter, string> = {
    open: t("code.filter.open"),
    working: t("code.filter.working"),
    waiting: t("code.filter.waiting"),
    review: t("code.filter.review"),
    dirty: t("code.filter.dirty"),
    synced: t("code.filter.synced"),
  };
  const sortLabels: Record<WorkspaceSort, string> = {
    manual: t("code.sort.manual"),
    name: t("code.sort.name"),
    parent: t("code.sort.parent"),
    recent: t("code.sort.recent"),
    changes: t("code.sort.changes"),
  };
  const sortShortLabels: Record<Exclude<WorkspaceSort, "manual">, string> = {
    name: t("code.sortShort.name"),
    parent: t("code.sortShort.parent"),
    recent: t("code.sortShort.recent"),
    changes: t("code.sortShort.changes"),
  };

  const filterOptions = FILTERS.map((filter) => ({ id: filter, label: filterLabels[filter] }));
  const viewItems = viewMenu(t, {
    filters: filterOptions,
    active: view.filters,
    counts,
    onFilters: (filters) => setView({ filters }),
    sorts: SORTS.map((sort) => ({ id: sort, label: sortLabels[sort] })),
    sort: view.sort,
    onSort: (sort) => setView({ sort }),
    more: [
      "sep",
      { heading: t("code.view.groupHeading") },
      {
        label: t("code.group.parent"),
        role: "menuitemcheckbox",
        checked: view.group === "parent",
        keepOpen: true,
        onSelect: () => setView({ group: view.group === "parent" ? "none" : "parent" }),
      },
    ],
    changed: viewChanged,
    onReset: () => setView(DEFAULT_WORKSPACE_VIEW),
  });
  const chips: ViewChip[] = [
    ...view.filters.map((filter) => ({ key: filter, label: filterLabels[filter], accent: true, onRemove: () => setView({ filters: toggleFilter(view.filters, filter) }) })),
    ...(view.sort !== "manual" ? [{ key: "__sort", label: sortShortLabels[view.sort], icon: ArrowUpDown, onRemove: () => setView({ sort: "manual" }) }] : []),
    ...(view.group === "parent" ? [{ key: "__group", label: t("code.group.parentShort"), icon: FolderTree, onRemove: () => setView({ group: "none" }) }] : []),
  ];

  const viewTip = viewTipText(
    t,
    [...view.filters.map((filter) => filterLabels[filter]), view.sort !== "manual" ? sortLabels[view.sort] : "", view.group === "parent" ? t("code.group.parent") : ""].filter(Boolean),
  );
  const showTools = workspaces.length > 0 || categories.length > 0 || narrowed || viewChanged || selecting;

  const emptyMessage =
    !hasQuery && view.filters.length === 1
      ? t(`code.emptyFilter.${view.filters[0]}`)
      : !hasQuery && view.filters.length > 1
        ? t("code.noMatchFilters")
        : t("code.noMatch");

  const isSplit = splitIds.length >= 2;

  const workspaceItems = (workspace: Workspace, fromStrip: boolean, anchor: HTMLElement): MenuEntry[] =>
    buildWorkspaceMenuItems({
      workspace,
      t,
      currentId,
      splitIds,
      categories,
      share: shareOf(workspace.id),
      sync,
      onSelect,
      onAddSideBySide,
      onRemoveSideBySide,
      onStartAgent,
      onOpenFolder: (ws) => void call("app.openPath", ws.path),
      onBranch,
      onCopySetup,
      onOpenSync: (workspaceId, machineId) => setSyncing({ workspaceId, machineId }),
      onOpenSyncSettings: () => go({ view: "settings", section: "sync" }),
      onToggleMute: (ws) => void toggleMute(ws),
      onRename: (ws) => {
        if (fromStrip || panelCollapsed) {
          setRenameModal({ workspaceId: ws.id, returnFocusTo: anchor });
        } else {
          startRename(ws.id);
        }
      },
      onToggleCategory: (workspaceId, categoryId, on) => void toggleCategory([workspaceId], categoryId, on),
      onNewCategory: (workspaceId) => {
        if (fromStrip || panelCollapsed) {
          setNewCategoryModal({ workspaceIds: [workspaceId], returnFocusTo: anchor });
        } else {
          requestNewCategory([workspaceId]);
        }
      },
      onRemove: (ws) => void onRemove([ws]),
    });

  const closeRenameModal = () => {
    const current = renameModal;
    setRenameModal(null);
    if (current) restoreStripFocus(current.returnFocusTo, current.workspaceId);
  };

  const closeNewCategoryModal = () => {
    const current = newCategoryModal;
    setNewCategoryModal(null);
    if (current) restoreStripFocus(current.returnFocusTo, current.workspaceIds[0]);
  };

  const pickedIds = picked.map((workspace) => workspace.id);
  const pickedCategoryItems: MenuEntry[] = [
    ...categories.map((category): MenuItem => {
      const allIn = picked.length > 0 && picked.every((workspace) => workspace.categories?.includes(category.id));
      return {
        label: category.name,
        role: "menuitemcheckbox",
        checked: allIn,
        keepOpen: true,
        onSelect: () => void toggleCategory(pickedIds, category.id, !allIn),
      };
    }),
    ...(categories.length ? ["sep" as const] : []),
    { label: t("code.categoryNewMenu"), icon: Plus, onSelect: () => requestNewCategory(pickedIds) },
  ];

  const selectionMenuItems: MenuEntry[] = [
    {
      label: t("code.openSideBySide"),
      icon: Columns2,
      disabled: !canOpenPickedSideBySide,
      note: picked.length > MAX_SPLIT_WORKSPACES ? t("code.sideBySideLimit", { max: MAX_SPLIT_WORKSPACES }) : undefined,
      onSelect: openPickedSideBySide,
    },
    "sep",
    { heading: t("code.categoriesHeading") },
    ...pickedCategoryItems,
    "sep",
    { label: t("code.removeSelected"), icon: Trash2, danger: true, disabled: !picked.length, onSelect: () => void removePicked() },
  ];

  let flatIndex = -1;

  return (
    <>
      <SidePanel
        id="workspaces"
        title={t("code.workspaces")}
        defaultWidth={250}
        onCollapsedChange={handleCollapsedChange}
        actions={
          <Button size="sm" icon={FolderPlus} onClick={() => onAdd(activeCategory)} tip={t("code.addTip")}>
            {t("code.add")}
          </Button>
        }
        strip={
          <>
            <StripItem label={t("code.addStrip")} onClick={() => onAdd(activeCategory)}>
              <FolderPlus size={16} />
            </StripItem>
            {asks > 0 && (
              <StripItem label={t("sync.asks")} onClick={() => setAsksOpen(true)} badge={<span className="ws-state waiting in-strip" />}>
                <Laptop size={16} className="accent-text" />
              </StripItem>
            )}
            {shown.map((workspace, index) => {
              const splitPos = isSplit ? splitIds.indexOf(workspace.id) : -1;
              const inSplit = splitPos >= 0;
              const menuOpen = workspaceMenu?.workspaceId === workspace.id && workspaceMenu.fromStrip;
              return (
                <StripItem
                  key={workspace.id}
                  label={`${workspace.name} — ${privacyOn ? maskPath(workspace.path, home) : tildify(workspace.path, home)}${workspace.muted ? ` · ${t("code.notificationsMuted")}` : ""}`}
                  selected={workspace.id === currentId}
                  className={inSplit && workspace.id !== currentId ? "in-split" : undefined}
                  data-workspace-id={workspace.id}
                  aria-haspopup="menu"
                  aria-expanded={menuOpen ? true : undefined}
                  onClick={(event) => {
                    if (workspaceMenu) setWorkspaceMenu(null);
                    if (event.ctrlKey || event.metaKey) onToggleSideBySide(workspace);
                    else onSelect(workspace);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    const alreadyOpen =
                      workspaceMenu?.workspaceId === workspace.id &&
                      workspaceMenu.anchor === event.currentTarget &&
                      workspaceMenu.fromStrip;
                    if (!alreadyOpen) {
                      event.currentTarget.focus({ preventScroll: true });
                      openWorkspaceMenu(workspace.id, event.currentTarget, true);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (isContextMenuKey(event)) {
                      event.preventDefault();
                      event.stopPropagation();
                      openWorkspaceMenu(workspace.id, event.currentTarget, true);
                      return;
                    }
                    if (isShortcut("workspace.rename", event)) {
                      event.preventDefault();
                      event.stopPropagation();
                      setWorkspaceMenu(null);
                      setRenameModal({ workspaceId: workspace.id, returnFocusTo: event.currentTarget });
                      return;
                    }
                    if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      onToggleSideBySide(workspace);
                    }
                  }}
                  badge={<WorkspaceState mark={workspaceMark(workspace.id, live, attention)} count={liveCount(workspace.id)} strip />}
                >
                  <span className="strip-initials">{stripLetters[index]}</span>
                  {inSplit && <span className={`ws-split-badge${workspace.id === currentId ? " is-focused" : ""}`} aria-hidden>{splitPos + 1}</span>}
                </StripItem>
              );
            })}
          </>
        }
      >
        <SyncNotices view={sync} />
        {showTools && (
          <ListTools
            query={query}
            onQuery={setQuery}
            placeholder={t("code.search")}
            shown={shown.length}
            total={tabWorkspaces.length}
            menu={viewItems}
            changed={viewChanged}
            viewTip={viewTip}
            filterCount={view.filters.length}
            chips={chips}
            belowSearch={
              <WorkspaceTabs
                categories={categories}
                workspaces={workspaces}
                activeCategory={activeCategory}
                onSelect={selectCategory}
                createRequest={createTabRequest}
                onCreateRequestHandled={handleCreateTabHandled}
                onCreatedFor={() => {
                  if (selecting) selection.setSelecting(false);
                }}
                draggingWorkspace={Boolean(dragWorkspace)}
                onDropWorkspace={handleDropToCategory}
              />
            }
            selecting={selecting}
            onSelecting={selection.setSelecting}
            selectTip={t("code.selectTip")}
            picked={picked.length}
            onPickAll={selection.pickAll}
            actions={
              <>
                <Button
                  size="sm"
                  icon={Columns2}
                  disabled={!canOpenPickedSideBySide}
                  onClick={openPickedSideBySide}
                  tip={picked.length > MAX_SPLIT_WORKSPACES ? t("code.sideBySideLimit", { max: MAX_SPLIT_WORKSPACES }) : t("code.sideBySideSelectedTip")}
                >
                  {t("code.sideBySideSelected")}
                </Button>
                <MenuButton size="sm" icon={Tag} disabled={!picked.length} tip={t("code.categorizeSelectedTip")} items={pickedCategoryItems}>
                  {t("code.categorizeSelected")}
                </MenuButton>
                <Button size="sm" variant="danger" icon={Trash2} busy={removing} disabled={!picked.length} onClick={() => void removePicked()} tip={t("code.removeSelectedTip")}>
                  {t("code.removeSelected")}
                </Button>
              </>
            }
          />
        )}
        <div className="list-scroll" onKeyDown={selection.onKeyDown}>
          {workspaces.length === 0 && (
            <div className="faint" style={{ padding: "12px 10px" }}>
              {t("code.addEmpty")}
            </div>
          )}
          {workspaces.length > 0 && tabWorkspaces.length === 0 && currentCategory && (
            <div className="vstack faint list-no-match">
              <span>{t("code.categoryEmpty", { name: currentCategory.name })}</span>
              <div className="hstack" style={{ gap: 6, flexWrap: "wrap" }}>
                <Button size="sm" onClick={() => selectCategory(null)}>
                  {t("code.categoryShowAll")}
                </Button>
                <Button size="sm" icon={FolderPlus} onClick={() => onAdd(activeCategory)}>
                  {t("code.add")}
                </Button>
              </div>
            </div>
          )}
          {/* Before git has answered every workspace looks clean and branchless: no "nothing matches" (or a button that drops the saved filter) yet. */}
          {tabWorkspaces.length > 0 && shown.length === 0 && workspaceStatus.loaded && (
            <>
              <NoMatch
                hasQuery={hasQuery}
                filters={view.filters.map((filter) => filterLabels[filter])}
                message={emptyMessage}
                onClear={() => {
                  if (hasQuery) setQuery("");
                  if (hasFilters) setView({ filters: [] });
                }}
              />
              {activeCategory !== null && hasQuery && workspaces.some((item) => matchesSearch(query, facts(item))) && (
                <div style={{ padding: "0 10px 8px" }}>
                  <Button size="sm" onClick={() => selectCategory(null)}>
                    {t("code.searchAllTabs")}
                  </Button>
                </div>
              )}
            </>
          )}
          {groups.map((group) => (
            <Fragment key={group.folder || "__all__"}>
              {view.group === "parent" && (
                <div className="workspace-group">
                  <FolderOpen size={11} style={{ flex: "none" }} />
                  <span className={`mono truncate grow${privacyOn ? " privacy-masked" : ""}`}>
                    {privacyOn ? maskPath(group.folder) : group.folder}
                  </span>
                  <span className="mono">{group.items.length}</span>
                </div>
              )}
              {group.items.map((workspace) => {
                flatIndex += 1;
                const index = flatIndex;
                const known = facts(workspace);
                const leaf = leafFolder(known.path);
                const shownPath = privacyOn ? maskPath(known.path) : known.path;
                const shownBranch = known.branch ? (privacyOn ? maskBranch(known.branch) : known.branch) : null;
                const subLine =
                  view.group === "parent"
                    ? leaf !== workspace.name
                      ? [privacyOn ? "••••" : leaf, shownBranch].filter(Boolean).join(" · ")
                      : (shownBranch ?? (privacyOn ? "••••" : leaf))
                    : shownPath;
                const isPicked = selection.isPicked(workspace.id);
                const splitPos = isSplit ? splitIds.indexOf(workspace.id) : -1;
                const inSplit = splitPos >= 0;
                const over = canReorder && dragWorkspace && dragWorkspace.id !== workspace.id ? dragWorkspace.over : null;
                return (
                  <div
                    key={workspace.id}
                    className={`row workspace-row${inSplit && workspace.id !== currentId ? " in-split" : ""}${attention.get(workspace.id) === "waiting" ? " needs-you" : ""}${dragWorkspace?.id === workspace.id ? " is-dragging" : ""}${over === index ? " drop-before" : ""}${over === index + 1 ? " drop-after" : ""}`}
                    role="button"
                    tabIndex={0}
                    aria-current={!selecting && workspace.id === currentId ? "true" : undefined}
                    aria-pressed={selecting ? isPicked : undefined}
                    aria-haspopup="menu"
                    aria-expanded={!selecting && workspaceMenu?.workspaceId === workspace.id && !workspaceMenu.fromStrip ? true : undefined}
                    data-split-slot={inSplit ? splitPos + 1 : undefined}
                    draggable={canDrag && renaming !== workspace.id}
                    onClick={(event) => {
                      if (workspaceMenu) setWorkspaceMenu(null);
                      if (selecting) toggle(workspace.id);
                      else if (event.ctrlKey || event.metaKey) onToggleSideBySide(workspace);
                      else onSelect(workspace);
                    }}
                    onDoubleClick={(event) => {
                      if (!selecting && !event.ctrlKey && !event.metaKey) startRename(workspace.id);
                    }}
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && isContextMenuKey(event)) {
                        event.preventDefault();
                        event.stopPropagation();
                        if (selecting) {
                          if (!isPicked) toggle(workspace.id);
                          setSelectionMenu(event.currentTarget);
                        } else {
                          openWorkspaceMenu(workspace.id, event.currentTarget, false);
                        }
                        return;
                      }
                      if (selecting) {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          toggle(workspace.id);
                        }
                        return;
                      }
                      if (event.key === "Enter") {
                        if (event.ctrlKey || event.metaKey) onToggleSideBySide(workspace);
                        else onSelect(workspace);
                      }
                      if (isShortcut("workspace.rename", event)) startRename(workspace.id);
                    }}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      if (selecting) {
                        event.currentTarget.focus({ preventScroll: true });
                        if (!isPicked) toggle(workspace.id);
                        setSelectionMenu(event.currentTarget);
                      } else {
                        const alreadyOpen =
                          workspaceMenu?.workspaceId === workspace.id &&
                          workspaceMenu.anchor === event.currentTarget &&
                          !workspaceMenu.fromStrip;
                        if (!alreadyOpen) {
                          if ((event.target as HTMLElement).tagName !== "INPUT") {
                            event.currentTarget.focus({ preventScroll: true });
                          }
                          openWorkspaceMenu(workspace.id, event.currentTarget, false);
                        }
                      }
                    }}
                    onDragStart={(event) => {
                      event.dataTransfer.setData(WORKSPACE_MIME, workspace.id);
                      event.dataTransfer.effectAllowed = "move";
                      setDragWorkspace({ id: workspace.id, over: null });
                    }}
                    onDragEnd={() => setDragWorkspace(null)}
                    onDragOver={(event) => {
                      if (!canReorder || !dragWorkspace || !event.dataTransfer.types.includes(WORKSPACE_MIME)) return;
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                      const rect = event.currentTarget.getBoundingClientRect();
                      const at = event.clientY < rect.top + rect.height / 2 ? index : index + 1;
                      if (dragWorkspace.over !== at) setDragWorkspace({ ...dragWorkspace, over: at });
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      const drag = dragWorkspace;
                      setDragWorkspace(null);
                      const dropAt = drag?.over ?? null;
                      if (!canReorder || !drag || dropAt === null) return;
                      const from = workspaces.findIndex((item) => item.id === drag.id);
                      const anchor =
                        dropAt < shown.length
                          ? workspaces.findIndex((item) => item.id === shown[dropAt].id)
                          : shown.length > 0
                            ? workspaces.findIndex((item) => item.id === shown[shown.length - 1].id) + 1
                            : workspaces.length;
                      const to = anchor > from ? anchor - 1 : anchor;
                      if (from >= 0 && anchor >= 0 && to !== from) void moveWorkspace(drag.id, to);
                    }}
                  >
                    {selecting ? (
                      <PickMark picked={isPicked} />
                    ) : inSplit ? (
                      <span className={`ws-split-badge${workspace.id === currentId ? " is-focused" : ""}`} aria-hidden>
                        {splitPos + 1}
                      </span>
                    ) : (
                      <FolderOpen size={15} className="accent-text" style={{ flex: "none" }} />
                    )}
                    <span className="vstack grow" style={{ gap: 0 }}>
                      {renaming === workspace.id ? (
                        <Input
                          autoFocus
                          defaultValue={workspace.name}
                          onClick={(event) => event.stopPropagation()}
                          onDoubleClick={(event) => event.stopPropagation()}
                          onFocus={(event) => {
                            skipBlurRef.current = false;
                            event.target.select();
                          }}
                          onBlur={(event) => {
                            if (skipBlurRef.current) {
                              skipBlurRef.current = false;
                              return;
                            }
                            void renameWorkspace(workspace, event.target.value);
                          }}
                          onKeyDown={(event) => {
                            event.stopPropagation();
                            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                            if (event.key === "Enter") {
                              event.preventDefault();
                              event.currentTarget.blur();
                            }
                            if (event.key === "Escape") {
                              event.preventDefault();
                              skipBlurRef.current = true;
                              setRenaming(null);
                            }
                          }}
                        />
                      ) : (
                        <span className="row-title truncate">{workspace.name}</span>
                      )}
                      <span className={`row-sub truncate mono${privacyOn ? " privacy-masked" : ""}`}>{subLine}</span>
                    </span>
                    <span className="workspace-marks">
                      {workspace.muted && <BellOff size={13} className="faint" role="img" aria-label={t("code.notificationsMuted")} {...tipProps(t("code.notificationsMuted"))} />}
                      <DirtyMark dirty={known.dirty ?? 0} branch={shownBranch} />
                      <ReviewMark review={copyReviewFor(workspace.id)} />
                      <SyncMark share={shareOf(workspace.id)} onOpen={(share) => setSyncing({ workspaceId: workspace.id, machineId: share.machineId })} />
                      <WorkspaceState mark={workspaceMark(workspace.id, live, attention)} count={liveCount(workspace.id)} />
                    </span>
                    {!selecting && (
                      <span className="row-actions" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon={MoreHorizontal}
                          title={t("code.workspaceActions")}
                          pressed={workspaceMenu?.workspaceId === workspace.id && !workspaceMenu.fromStrip ? true : undefined}
                          onClick={(event) =>
                            setWorkspaceMenu(
                              workspaceMenu?.workspaceId === workspace.id && !workspaceMenu.fromStrip
                                ? null
                                : { workspaceId: workspace.id, anchor: event.currentTarget, fromStrip: false },
                            )
                          }
                        />
                      </span>
                    )}
                  </div>
                );
              })}
            </Fragment>
          ))}
        </div>
        {selectionMenu && selecting && (
          <Popover anchor={selectionMenu} onClose={() => setSelectionMenu(null)} align="end">
            <Menu items={selectionMenuItems} onClose={() => setSelectionMenu(null)} />
          </Popover>
        )}
      </SidePanel>
      {/* Outside the panel: folded to its strip, the panel draws none of what is inside it. */}
      {workspaceMenu && menuWorkspace && (
        <Popover
          key={`${workspaceMenu.workspaceId}:${workspaceMenu.fromStrip ? "strip" : "row"}`}
          anchor={workspaceMenu.anchor}
          onClose={() => setWorkspaceMenu(null)}
          side={workspaceMenu.fromStrip ? "right" : "bottom"}
          align={workspaceMenu.fromStrip ? "start" : "end"}
        >
          <Menu items={workspaceItems(menuWorkspace, workspaceMenu.fromStrip, workspaceMenu.anchor)} onClose={() => setWorkspaceMenu(null)} />
        </Popover>
      )}
      {(() => {
        const workspace = syncing && workspaces.find((item) => item.id === syncing.workspaceId);
        return workspace && syncing && sync ? <SyncDialog workspace={workspace} machineId={syncing.machineId} view={sync} onClose={() => setSyncing(null)} /> : null;
      })()}
      {renameModalWorkspace && (
        <RenameWorkspaceModal key={renameModalWorkspace.id} workspace={renameModalWorkspace} onClose={closeRenameModal} />
      )}
      {newCategoryModal && (
        <NewCategoryModal
          workspaceIds={newCategoryModal.workspaceIds}
          onCreated={(categoryId) => {
            selectCategory(categoryId);
            if (selecting) selection.setSelecting(false);
          }}
          onClose={closeNewCategoryModal}
        />
      )}
      {asksOpen && asks > 0 && (
        <Modal title={t("sync.asks")} icon={Laptop} onClose={() => setAsksOpen(false)}>
          <SyncNotices view={sync} />
        </Modal>
      )}
    </>
  );
}

/** Modal rename dialog used when renaming a workspace from the collapsed strip. */
export function RenameWorkspaceModal({ workspace, onClose }: { workspace: Workspace; onClose: () => void }) {
  const t = useT();
  const [draft, setDraft] = useState(workspace.name);
  const [save, saving] = useAction(async (nextName: string) => {
    if (nextName !== workspace.name) await call("workspaces.update", workspace.id, { name: nextName });
    return true;
  }, t("code.renameFailed"));
  const clean = draft.trim();
  const submit = async () => {
    if (!clean || saving) return;
    if (await save(clean)) onClose();
  };
  return (
    <Modal
      title={t("common.rename")}
      icon={Pencil}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" busy={saving} disabled={!clean} onClick={() => void submit()}>
            {t("common.save")}
          </Button>
        </>
      }
    >
      <Field label={t("common.name")}>
        <Input
          autoFocus
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onFocus={(event) => event.currentTarget.select()}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              void submit();
            }
          }}
        />
      </Field>
    </Modal>
  );
}

/** Modal new-category dialog used when creating a category from the collapsed strip. */
export function NewCategoryModal({
  workspaceIds,
  onCreated,
  onClose,
}: {
  workspaceIds: readonly string[];
  onCreated: (categoryId: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [create, creating] = useAction(async (name: string) => {
    const { category } = await call("workspaces.addCategory", name);
    if (workspaceIds.length) await call("workspaces.setCategory", [...workspaceIds], category.id, true);
    onCreated(category.id);
    return true;
  }, t("code.categoryAddFailed"));
  const clean = draft.replace(/\s+/g, " ").trim();
  const submit = async () => {
    if (!clean || creating) return;
    if (await create(clean)) onClose();
  };
  return (
    <Modal
      title={t("code.categoryAdd")}
      icon={Tag}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button variant="primary" busy={creating} disabled={!clean} onClick={() => void submit()}>
            {t("code.add")}
          </Button>
        </>
      }
    >
      <Field label={t("code.categoryPlaceholder")}>
        <Input
          autoFocus
          maxLength={60}
          placeholder={t("code.categoryPlaceholder")}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === "Enter") {
              event.preventDefault();
              void submit();
            }
          }}
        />
      </Field>
    </Modal>
  );
}

/** Quiet count of uncommitted files in a workspace's git checkout; hidden when clean. */
function DirtyMark({ dirty, branch }: { dirty: number; branch: string | null }) {
  const t = useT();
  if (dirty <= 0) return null;
  const tip = branch ? t.count("code.dirtyBranchTip", dirty, { branch, count: dirty }) : t.count("code.dirtyTip", dirty, { count: dirty });
  return (
    <span className="git-dirty-mark" role="img" aria-label={tip} {...tipProps(tip)}>
      ±{dirty}
    </span>
  );
}

/** Mark on a workspace that is (or holds) a copy waiting for review; clicking opens its diff sheet. */
function ReviewMark({ review }: { review: CopyReview | null }) {
  const t = useT();
  if (!review) return null;
  const tip = t("code.reviewCopyTip", { name: review.name });
  return (
    <button
      type="button"
      className="review-mark"
      aria-label={tip}
      {...tipProps(tip)}
      onClick={(event) => {
        event.stopPropagation();
        review.open();
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <FileDiff size={13} />
    </button>
  );
}

/**
 * A synced workspace's mark: an arrow for its direction, coloured by how it stands (in sync,
 * syncing, the other machine away, or something to answer). A click opens its sync.
 */
function SyncMark({ share, onOpen }: { share: SyncShare | null; onOpen: (share: SyncShare) => void }) {
  const t = useT();
  if (!share) return null;
  const Icon = share.mode === "send" ? ArrowRight : share.mode === "receive" ? ArrowLeft : ArrowLeftRight;
  // Someone (or some CLI) working over there while this one is open is worth a look, like a conflict.
  const tone = share.state === "error" || share.conflicts ? "warn" : share.peerLive.length ? "busy" : share.state;
  const tip = [shareLine(t, share), share.peerLive.length ? t("sync.peerLive", { machine: share.machineName, what: share.peerLive.join(", ") }) : ""].filter(Boolean).join("\n");
  return (
    <button
      type="button"
      className={`sync-mark ${tone}`}
      aria-label={tip}
      {...tipProps(tip)}
      onClick={(event) => {
        event.stopPropagation();
        onOpen(share);
      }}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <Icon size={13} />
    </button>
  );
}
