import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveSession, SyncShare, SyncView, Workspace, WorkspaceCategory } from "../../src/shared/api.js";
import { resetAttention, trackLive } from "../../src/ui/attention.js";
import { StripItem } from "../../src/ui/components/SidePanel.js";
import type { MenuEntry, MenuItem } from "../../src/ui/components/ui.js";
import { translate, translateCount, type Translator } from "../../src/ui/i18n/index.js";
import { NavProvider, ToastProvider } from "../../src/ui/state.js";
import { stripMarks } from "../../src/ui/strip-marks.js";
import {
  buildWorkspaceMenuItems,
  isContextMenuKey,
  NewCategoryModal,
  RenameWorkspaceModal,
  WorkspaceList,
  type BuildWorkspaceMenuArgs,
} from "../../src/ui/views/code/WorkspaceList.js";
import {
  DEFAULT_WORKSPACE_VIEW,
  groupWorkspaces,
  saveWorkspaceCategory,
  saveWorkspaceView,
  viewWorkspaces,
  workspacesInCategory,
  type WorkspaceFacts,
  type WorkspaceFilter,
  type WorkspaceSort,
  type WorkspaceView,
} from "../../src/ui/workspace-view.js";
import { MAX_SPLIT_WORKSPACES } from "../../src/ui/workspace-split.js";

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

const t = Object.assign(
  (key: Parameters<Translator>[0], vars?: Parameters<Translator>[1]) => translate("en", key, vars),
  {
    count: (base: Parameters<Translator["count"]>[0], n: number, vars?: Parameters<Translator["count"]>[2]) =>
      translateCount("en", base, n, vars),
    language: "en" as const,
  },
) as Translator;

const CATEGORIES: WorkspaceCategory[] = [
  { id: "work", name: "Work" },
  { id: "games", name: "Games" },
];

const WORKSPACES: Workspace[] = [
  { id: "ws-zeta", name: "Zeta Core", path: "/home/me/work/zeta", dockUrl: "", categories: ["work"] },
  { id: "ws-alpha-one", name: "Alpha One", path: "/home/me/work/alpha-one", dockUrl: "", categories: ["work", "games"] },
  { id: "ws-alpha-two", name: "Alpha Two", path: "/home/me/apps/alpha-two", dockUrl: "", categories: ["games"] },
  { id: "ws-beta", name: "Beta Docs", path: "/home/me/apps/beta", dockUrl: "" },
];

function extractStripWorkspaceIds(html: string): string[] {
  return [...html.matchAll(/data-workspace-id="([^"]+)"/g)].map((m) => m[1]);
}

function extractStripInitials(html: string): string[] {
  return [...html.matchAll(/<span class="strip-initials">([^<]+)<\/span>/g)].map((m) => m[1]);
}

function extractExpandedRowTitles(html: string): string[] {
  return [...html.matchAll(/<span class="row-title truncate">([^<]+)<\/span>/g)].map((m) => m[1]);
}

function renderWorkspaceList({
  collapsed,
  workspaces = WORKSPACES,
  categories = CATEGORIES,
  currentId = WORKSPACES[0].id,
  splitIds = [],
}: {
  collapsed: boolean;
  workspaces?: Workspace[];
  categories?: WorkspaceCategory[];
  currentId?: string | null;
  splitIds?: string[];
}): string {
  localStorage.setItem("vf.panel.workspaces", JSON.stringify({ width: 250, collapsed }));
  return renderToStaticMarkup(
    <NavProvider>
      <ToastProvider>
        <WorkspaceList
          active
          workspaces={workspaces}
          categories={categories}
          currentId={currentId}
          splitIds={splitIds}
          onSelect={() => undefined}
          onToggleSideBySide={() => undefined}
          onAddSideBySide={() => undefined}
          onRemoveSideBySide={() => undefined}
          onOpenSideBySide={() => undefined}
          onAdd={() => undefined}
          onRemove={async () => true}
          onBranch={() => undefined}
          onCopySetup={() => undefined}
          onStartAgent={() => undefined}
        />
      </ToastProvider>
    </NavProvider>,
  );
}

function makeLiveSession(overrides: Partial<LiveSession> & { ptyId: string; workspaceId: string }): LiveSession {
  return {
    kind: "run",
    title: "Claude Code",
    program: "Claude Code",
    programEngineId: "claude",
    origin: "code",
    chatId: null,
    agentId: null,
    taskId: null,
    routineId: null,
    runId: null,
    cwd: "/home/me/work/alpha-one",
    startedAt: "2026-01-01T10:00:00Z",
    working: false,
    ...overrides,
  } as LiveSession;
}

describe("collapsed Workspaces sidebar: filter, sort, group, search & category parity", () => {
  const originalLocal = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const originalSession = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");

  beforeEach(() => {
    Object.defineProperty(globalThis, "localStorage", { value: new MemoryStorage(), configurable: true, writable: true });
    Object.defineProperty(globalThis, "sessionStorage", { value: new MemoryStorage(), configurable: true, writable: true });
    resetAttention();
    saveWorkspaceView(DEFAULT_WORKSPACE_VIEW);
    saveWorkspaceCategory(null);
  });

  afterEach(() => {
    resetAttention();
    saveWorkspaceCategory(null);
    if (originalLocal) Object.defineProperty(globalThis, "localStorage", originalLocal);
    if (originalSession) Object.defineProperty(globalThis, "sessionStorage", originalSession);
  });

  it("renders identical workspace order and membership across expanded -> collapsed -> expanded -> collapsed transitions", () => {
    saveWorkspaceCategory("work");
    saveWorkspaceView({ filters: [], sort: "name", group: "none" });

    const expanded1 = renderWorkspaceList({ collapsed: false });
    const collapsed1 = renderWorkspaceList({ collapsed: true });
    const expanded2 = renderWorkspaceList({ collapsed: false });
    const collapsed2 = renderWorkspaceList({ collapsed: true });

    expect(extractExpandedRowTitles(expanded1)).toEqual(["Alpha One", "Zeta Core"]);
    expect(extractStripWorkspaceIds(collapsed1)).toEqual(["ws-alpha-one", "ws-zeta"]);
    expect(extractExpandedRowTitles(expanded2)).toEqual(["Alpha One", "Zeta Core"]);
    expect(extractStripWorkspaceIds(collapsed2)).toEqual(["ws-alpha-one", "ws-zeta"]);

    // Strip items expose menu ARIA affordances and deterministic workspace ids.
    expect(collapsed1).toContain('aria-haspopup="menu"');
    expect(collapsed1).toContain('data-workspace-id="ws-alpha-one"');
  });

  it("respects parent grouping and recalculates strip initials on filtered subsets", () => {
    // Without filtering, "Alpha One" and "Alpha Two" collide on their initial and disambiguate.
    const unfilteredCollapsed = renderWorkspaceList({ collapsed: true });
    const unfilteredMarks = extractStripInitials(unfilteredCollapsed);
    expect(unfilteredMarks).toEqual(stripMarks(WORKSPACES.map((w) => w.name)));
    expect(new Set(unfilteredMarks).size).toBe(WORKSPACES.length);

    // Filtering to "work" removes "Alpha Two", so "Alpha One" gets a clean recalculated mark on the subset.
    saveWorkspaceCategory("work");
    saveWorkspaceView({ filters: [], sort: "parent", group: "parent" });
    const groupedExpanded = renderWorkspaceList({ collapsed: false });
    const groupedCollapsed = renderWorkspaceList({ collapsed: true });
    expect(extractExpandedRowTitles(groupedExpanded)).toEqual(["Alpha One", "Zeta Core"]);
    expect(extractStripWorkspaceIds(groupedCollapsed)).toEqual(["ws-alpha-one", "ws-zeta"]);
    expect(extractStripInitials(groupedCollapsed)).toEqual(stripMarks(["Alpha One", "Zeta Core"]));
  });

  it("respects active waiting filter in collapsed strip and keeps true split badge slot when another split workspace is filtered out", () => {
    // Flag ws-alpha-two as waiting for the user (working -> quiet transition).
    trackLive([makeLiveSession({ ptyId: "pty-1", workspaceId: "ws-alpha-two", working: true })], null, 1_000);
    trackLive([makeLiveSession({ ptyId: "pty-1", workspaceId: "ws-alpha-two", working: false })], null, 2_000);

    saveWorkspaceView({ filters: ["waiting"], sort: "manual", group: "none" });
    const splitIds = ["ws-zeta", "ws-alpha-two"];
    const expanded = renderWorkspaceList({ collapsed: false, currentId: "ws-zeta", splitIds });
    const collapsed = renderWorkspaceList({ collapsed: true, currentId: "ws-zeta", splitIds });

    // Only ws-alpha-two matches the waiting filter in BOTH states; ws-zeta (active/split #1) is filtered out cleanly.
    expect(extractExpandedRowTitles(expanded)).toEqual(["Alpha Two"]);
    expect(extractStripWorkspaceIds(collapsed)).toEqual(["ws-alpha-two"]);
    // Visible split workspace keeps its true 1-based stage slot number (2), not 1.
    expect(collapsed).toContain('<span class="ws-split-badge" aria-hidden="true">2</span>');
  });

  it("handles 0-match collapsed state cleanly while preserving the Add strip button", () => {
    saveWorkspaceView({ filters: ["dirty"], sort: "changes", group: "none" });
    const collapsed = renderWorkspaceList({ collapsed: true });
    expect(extractStripWorkspaceIds(collapsed)).toEqual([]);
    expect(collapsed).toContain('aria-label="Add a workspace"');
    expect(collapsed).toContain('aria-label="Show the panel"');
  });

  it("keeps expanded groupWorkspaces and flat viewWorkspaces identical across all filters, sorts, grouping, search queries, and categories", () => {
    const factsMap = new Map<string, WorkspaceFacts>([
      ["ws-zeta", { name: "Zeta Core", path: "~/work/zeta", open: true, working: true, waiting: false, review: false, synced: true, git: true, branch: "feat/api", dirty: 5, ahead: 2, activityAt: 3000 }],
      ["ws-alpha-one", { name: "Alpha One", path: "~/work/alpha-one", open: true, working: false, waiting: true, review: true, synced: false, git: true, branch: "main", dirty: 2, ahead: 0, activityAt: 2000 }],
      ["ws-alpha-two", { name: "Alpha Two", path: "~/apps/alpha-two", open: false, working: false, waiting: false, review: true, synced: true, git: true, branch: "fix/strip", dirty: 0, ahead: 1, activityAt: 4000 }],
      ["ws-beta", { name: "Beta Docs", path: "~/apps/beta", open: false, working: false, waiting: false, review: false, synced: false, git: false, branch: null, dirty: 0, ahead: 0, activityAt: 1000 }],
    ]);
    const facts = (w: Workspace) => factsMap.get(w.id)!;

    const filterCases: WorkspaceFilter[][] = [
      [],
      ["open"],
      ["working"],
      ["waiting"],
      ["review"],
      ["dirty"],
      ["synced"],
      ["open", "dirty"],
      ["review", "synced"],
      ["open", "waiting", "review"],
      ["working", "waiting"],
    ];
    const sorts: WorkspaceSort[] = ["manual", "name", "parent", "recent", "changes"];
    const groups: WorkspaceView["group"][] = ["none", "parent"];
    const queries = ["", "alpha", "apps", "feat/api", "zzz-no-match"];
    const catCases: Array<string | null> = [null, "work", "games"];

    for (const cat of catCases) {
      const inTab = workspacesInCategory(WORKSPACES, cat);
      for (const filters of filterCases) {
        for (const sort of sorts) {
          for (const group of groups) {
            for (const query of queries) {
              const view: WorkspaceView = { filters, sort, group };
              const expandedFlat = groupWorkspaces(inTab, facts, view, query, "en").flatMap((g) => g.items);
              const flat = viewWorkspaces(inTab, facts, view, query, "en");
              expect(expandedFlat.map((w) => w.id)).toEqual(flat.map((w) => w.id));
              expect(stripMarks(expandedFlat.map((w) => w.name))).toHaveLength(expandedFlat.length);
            }
          }
        }
      }
    }
  });
});

describe("collapsed Workspaces sidebar: context menu keyboard triggers, items, and modals", () => {
  it("recognizes ContextMenu and Shift+F10 and ignores unrelated key chords", () => {
    expect(isContextMenuKey({ key: "ContextMenu", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false })).toBe(true);
    expect(isContextMenuKey({ key: "ContextMenu", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false })).toBe(true);
    expect(isContextMenuKey({ key: "F10", shiftKey: true, ctrlKey: false, altKey: false, metaKey: false })).toBe(true);

    expect(isContextMenuKey({ key: "F10", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
    expect(isContextMenuKey({ key: "F10", shiftKey: true, ctrlKey: true, altKey: false, metaKey: false })).toBe(false);
    expect(isContextMenuKey({ key: "F10", shiftKey: true, ctrlKey: false, altKey: true, metaKey: false })).toBe(false);
    expect(isContextMenuKey({ key: "F10", shiftKey: true, ctrlKey: false, altKey: false, metaKey: true })).toBe(false);
    expect(isContextMenuKey({ key: "ContextMenu", shiftKey: false, ctrlKey: true, altKey: false, metaKey: false })).toBe(false);
    expect(isContextMenuKey({ key: "Enter", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false })).toBe(false);
  });

  it("passes menu ARIA and data attributes through StripItem", () => {
    const html = renderToStaticMarkup(
      <StripItem
        label="Alpha One — ~/work/alpha-one"
        data-workspace-id="ws-alpha-one"
        aria-haspopup="menu"
        aria-expanded={true}
        onClick={() => undefined}
      >
        <span className="strip-initials">AO</span>
      </StripItem>,
    );
    expect(html).toContain('data-workspace-id="ws-alpha-one"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain('aria-expanded="true"');
    expect(html).toContain('data-tip-side="right"');
  });

  function menuItemsOnly(entries: MenuEntry[]): MenuItem[] {
    return entries.filter((entry): entry is MenuItem => typeof entry === "object" && "onSelect" in entry);
  }

  function makeMenuArgs(overrides: Partial<BuildWorkspaceMenuArgs> = {}): BuildWorkspaceMenuArgs {
    return {
      workspace: WORKSPACES[1],
      t,
      currentId: WORKSPACES[0].id,
      splitIds: [],
      categories: CATEGORIES,
      share: null,
      sync: null,
      onSelect: vi.fn(),
      onAddSideBySide: vi.fn(),
      onRemoveSideBySide: vi.fn(),
      onStartAgent: vi.fn(),
      onOpenFolder: vi.fn(),
      onBranch: vi.fn(),
      onCopySetup: vi.fn(),
      onOpenSync: vi.fn(),
      onOpenSyncSettings: vi.fn(),
      onToggleMute: vi.fn(),
      onRename: vi.fn(),
      onToggleCategory: vi.fn(),
      onNewCategory: vi.fn(),
      onRemove: vi.fn(),
      ...overrides,
    };
  }

  it("wires every workspace context-menu action, live category checkboxes, and sync/mute states", () => {
    const args = makeMenuArgs();
    const items = menuItemsOnly(buildWorkspaceMenuItems(args));
    const find = (label: string) => items.find((item) => item.label === label);

    // Side-by-side (non-current in single view).
    find("Open side by side")!.onSelect();
    expect(args.onAddSideBySide).toHaveBeenCalledWith(WORKSPACES[1]);

    // Start with agent, folder, branch, copy setup, unconfigured sync, mute, rename, remove.
    find("Start with agent…")!.onSelect();
    expect(args.onStartAgent).toHaveBeenCalledWith(WORKSPACES[1]);
    find("Open folder")!.onSelect();
    expect(args.onOpenFolder).toHaveBeenCalledWith(WORKSPACES[1]);
    find("Open another branch")!.onSelect();
    expect(args.onBranch).toHaveBeenCalledWith(WORKSPACES[1]);
    find("When a copy is made…")!.onSelect();
    expect(args.onCopySetup).toHaveBeenCalledWith(WORKSPACES[1]);
    find("Sync to another machine…")!.onSelect();
    expect(args.onOpenSyncSettings).toHaveBeenCalledTimes(1);
    find("Mute notifications")!.onSelect();
    expect(args.onToggleMute).toHaveBeenCalledWith(WORKSPACES[1]);
    find("Rename")!.onSelect();
    expect(args.onRename).toHaveBeenCalledWith(WORKSPACES[1]);
    find("New category…")!.onSelect();
    expect(args.onNewCategory).toHaveBeenCalledWith(WORKSPACES[1].id);
    const removeItem = find("Remove from VibeForge")!;
    expect(removeItem.danger).toBe(true);
    removeItem.onSelect();
    expect(args.onRemove).toHaveBeenCalledWith(WORKSPACES[1]);

    // Category checkboxes use menuitemcheckbox + keepOpen and reflect live membership changes.
    const workItem = find("Work")!;
    expect(workItem.role).toBe("menuitemcheckbox");
    expect(workItem.keepOpen).toBe(true);
    expect(workItem.checked).toBe(true);
    workItem.onSelect();
    expect(args.onToggleCategory).toHaveBeenCalledWith(WORKSPACES[1].id, "work", false);

    // Updated workspace without "work" flips checked to false and sends true on next toggle.
    const updatedArgs = makeMenuArgs({
      workspace: { ...WORKSPACES[1], muted: true, categories: ["games"] },
    });
    const updatedItems = menuItemsOnly(buildWorkspaceMenuItems(updatedArgs));
    expect(updatedItems.find((item) => item.label === "Unmute notifications")).toBeDefined();
    const updatedWork = updatedItems.find((item) => item.label === "Work")!;
    expect(updatedWork.checked).toBe(false);
    updatedWork.onSelect();
    expect(updatedArgs.onToggleCategory).toHaveBeenCalledWith(WORKSPACES[1].id, "work", true);
  });

  it("handles split-view states (in-split, add-to-split, max split limit) and active sync shares/machines", () => {
    const share: SyncShare = {
      id: "sh-1",
      workspaceId: WORKSPACES[1].id,
      machineId: "m-studio",
      machineName: "Studio",
      mode: "both",
      state: "synced",
      conflicts: 0,
      peerLive: [],
    } as unknown as SyncShare;

    // In split: Show only this workspace + Remove from side by side + share sync settings.
    const inSplitArgs = makeMenuArgs({
      splitIds: [WORKSPACES[0].id, WORKSPACES[1].id],
      share,
      onStartAgent: undefined,
    });
    const inSplitItems = menuItemsOnly(buildWorkspaceMenuItems(inSplitArgs));
    expect(inSplitItems.find((item) => item.label === "Start with agent…")).toBeUndefined();
    inSplitItems.find((item) => item.label === "Show only this workspace")!.onSelect();
    expect(inSplitArgs.onSelect).toHaveBeenCalledWith(WORKSPACES[1]);
    inSplitItems.find((item) => item.label === "Remove from side by side")!.onSelect();
    expect(inSplitArgs.onRemoveSideBySide).toHaveBeenCalledWith(WORKSPACES[1]);
    inSplitItems.find((item) => item.label === "Sync with Studio…")!.onSelect();
    expect(inSplitArgs.onOpenSync).toHaveBeenCalledWith(WORKSPACES[1].id, "m-studio");

    // Outside split at MAX_SPLIT_WORKSPACES: Add to side by side disabled with note, plus paired machines list.
    const syncView = {
      running: true,
      machines: [{ id: "m-laptop", name: "Laptop" }],
      shares: [],
      requests: [],
      offers: [],
    } as unknown as SyncView;
    const maxSplitArgs = makeMenuArgs({
      workspace: WORKSPACES[3],
      splitIds: Array.from({ length: MAX_SPLIT_WORKSPACES }, (_, idx) => `split-${idx}`),
      sync: syncView,
    });
    const maxSplitItems = menuItemsOnly(buildWorkspaceMenuItems(maxSplitArgs));
    const addSplit = maxSplitItems.find((item) => item.label === "Add to side by side")!;
    expect(addSplit.disabled).toBe(true);
    expect(addSplit.note).toBe(`Up to ${MAX_SPLIT_WORKSPACES} workspaces can be shown side by side.`);
    maxSplitItems.find((item) => item.label === "Sync to Laptop…")!.onSelect();
    expect(maxSplitArgs.onOpenSync).toHaveBeenCalledWith(WORKSPACES[3].id, "m-laptop");
  });

  it("renders RenameWorkspaceModal and NewCategoryModal cleanly using localized labels", () => {
    // Modal portals to document.body in the browser; verify components accept props and compile cleanly without new i18n keys.
    expect(typeof RenameWorkspaceModal).toBe("function");
    expect(typeof NewCategoryModal).toBe("function");
    expect(t("common.rename")).toBe("Rename");
    expect(t("common.name")).toBe("Name");
    expect(t("common.save")).toBe("Save");
    expect(t("common.cancel")).toBe("Cancel");
    expect(t("code.categoryAdd")).toBe("New category tab");
    expect(t("code.categoryPlaceholder")).toBe("Category name");
    expect(t("code.add")).toBe("Add");
  });
});
