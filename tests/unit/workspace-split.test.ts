import { describe, expect, it } from "vitest";
import {
  addWorkspaceToSplit,
  EMPTY_SPLIT,
  focusSplitWorkspace,
  MAX_SPLIT_WORKSPACES,
  openSideBySide,
  reconcileSplit,
  removeFromSplit,
  resizeSplitColumns,
  selectSingleWorkspace,
  toggleWorkspaceInSplit,
  visibleWorkspaceIds,
} from "../../src/ui/workspace-split.js";

describe("side-by-side workspace view", () => {
  it("opens two or more workspaces side by side with equal weights and caps at the limit", () => {
    const two = openSideBySide(["a", "b"]);
    expect(two).toEqual({ currentId: "a", splitIds: ["a", "b"], weights: [1, 1] });

    // Keeps preferred active workspace when it is part of the group and deduplicates ids.
    const preferred = openSideBySide(["a", "b", "a", "c"], "b");
    expect(preferred).toEqual({ currentId: "b", splitIds: ["a", "b", "c"], weights: [1, 1, 1] });

    // A single workspace opens in normal single view.
    expect(openSideBySide(["a"])).toEqual({ currentId: "a", splitIds: [], weights: [] });
    expect(openSideBySide([])).toEqual(EMPTY_SPLIT);

    // Extra workspaces beyond MAX_SPLIT_WORKSPACES are trimmed.
    const capped = openSideBySide(["a", "b", "c", "d", "e", "f"]);
    expect(capped.splitIds).toHaveLength(MAX_SPLIT_WORKSPACES);
    expect(capped.splitIds).toEqual(["a", "b", "c", "d"]);
  });

  it("toggles workspaces in and out with Ctrl+Click and returns to single view at one left", () => {
    const single = selectSingleWorkspace("a");
    // Ctrl+Click on the only open workspace is a no-op.
    expect(toggleWorkspaceInSplit(single, "a")).toEqual({ next: single, limited: false });

    // Ctrl+Click a second workspace splits them side by side and focuses the added one.
    const two = toggleWorkspaceInSplit(single, "b");
    expect(two.limited).toBe(false);
    expect(two.next).toEqual({ currentId: "b", splitIds: ["a", "b"], weights: [1, 1] });

    // Ctrl+Click a third and fourth adds them up to the cap.
    const three = toggleWorkspaceInSplit(two.next, "c");
    expect(three.next.splitIds).toEqual(["a", "b", "c"]);
    expect(three.next.currentId).toBe("c");
    const four = toggleWorkspaceInSplit(three.next, "d");
    expect(four.next.splitIds).toEqual(["a", "b", "c", "d"]);

    // A fifth hits the cap without changing the layout.
    const fifth = toggleWorkspaceInSplit(four.next, "e");
    expect(fifth.limited).toBe(true);
    expect(fifth.next).toBe(four.next);

    // Ctrl+Click an already-open workspace removes it; removing the focused one hands focus to a neighbor.
    const droppedFocused = toggleWorkspaceInSplit(three.next, "c");
    expect(droppedFocused.next).toEqual({ currentId: "b", splitIds: ["a", "b"], weights: [1, 1] });

    // Removing one of two returns to single view on the other.
    const backToSingle = toggleWorkspaceInSplit(droppedFocused.next, "a");
    expect(backToSingle.next).toEqual({ currentId: "b", splitIds: [], weights: [] });
  });

  it("adds via menu without removing an already-open workspace, and keeps split when focusing inside it", () => {
    const two = openSideBySide(["a", "b"], "a");
    // "Add" on an already-visible workspace just focuses it.
    expect(addWorkspaceToSplit(two, "b")).toEqual({ next: { ...two, currentId: "b" }, limited: false });
    // Focusing inside the split preserves all visible columns.
    expect(focusSplitWorkspace(two, "b")).toEqual({ ...two, currentId: "b" });
    // Focusing an outside workspace switches cleanly to single view on it.
    expect(focusSplitWorkspace(two, "c")).toEqual({ currentId: "c", splitIds: [], weights: [] });
  });

  it("reconciles deleted workspaces cleanly and returns the same reference when unchanged", () => {
    const three = openSideBySide(["a", "b", "c"], "b");
    const allValid = new Set(["a", "b", "c", "d"]);
    expect(reconcileSplit(three, allValid, "a")).toBe(three);

    // Deleting the focused workspace from a 3-way split keeps the remaining 2.
    const afterDeleteB = reconcileSplit(three, new Set(["a", "c"]), "a");
    expect(afterDeleteB).toEqual({ currentId: "a", splitIds: ["a", "c"], weights: [1, 1] });

    // Deleting one of 2 collapses back to single view on the survivor.
    const afterDeleteA = reconcileSplit(afterDeleteB, new Set(["c", "d"]), "d");
    expect(afterDeleteA).toEqual({ currentId: "c", splitIds: [], weights: [] });

    // Deleting every visible workspace falls back to the provided fallback id.
    const afterDeleteAll = reconcileSplit(afterDeleteB, new Set(["d"]), "d");
    expect(afterDeleteAll).toEqual({ currentId: "d", splitIds: [], weights: [] });
    expect(visibleWorkspaceIds(three, new Set(["a", "c"]))).toEqual(["a", "c"]);
    expect(visibleWorkspaceIds(selectSingleWorkspace("a"), new Set(["a"]))).toEqual(["a"]);
  });

  it("resizes adjacent split columns while preserving total weight and minimum column share", () => {
    const widened = resizeSplitColumns([1, 1], 0, 0.2);
    expect(widened[0]).toBeCloseTo(1.4, 5);
    expect(widened[1]).toBeCloseTo(0.6, 5);

    // Dragging past the edge clamps at MIN_COL_SHARE (0.15 of stage width).
    const clamped = resizeSplitColumns([1, 1], 0, 0.9);
    expect(clamped[0] / (clamped[0] + clamped[1])).toBeCloseTo(0.85, 5);
    expect(clamped[1] / (clamped[0] + clamped[1])).toBeCloseTo(0.15, 5);

    // Dragging divider 1 in a 3-column split leaves column 0 untouched.
    const three = resizeSplitColumns([1, 1, 1], 1, -0.1);
    expect(three[0]).toBeCloseTo(1, 5);
    expect(three[1]).toBeCloseTo(0.7, 5);
    expect(three[2]).toBeCloseTo(1.3, 5);

    // Removing a middle column preserves the other columns' relative share.
    const shrunk = removeFromSplit({ currentId: "a", splitIds: ["a", "b", "c"], weights: [1.5, 0.5, 1.0] }, "b");
    expect(shrunk.splitIds).toEqual(["a", "c"]);
    expect(shrunk.weights[0] / shrunk.weights[1]).toBeCloseTo(1.5, 5);
  });
});
