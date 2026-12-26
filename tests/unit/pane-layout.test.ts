import { describe, expect, it } from "vitest";
import type { LayoutNode } from "../../src/shared/api.js";
import { columnPanes, computeSplitLayout, movePane, panesOf, placeSession, reattachPanes, removePane, setRatioAt, spanCss, tilePanes, unzoomForFocus, type PaneNode } from "../../src/ui/pane-layout.js";

const pane = (id: string): LayoutNode => ({ kind: "pane", id, launch: { type: "shell" } });
const split = (dir: "row" | "col", a: LayoutNode, b: LayoutNode, ratio = 0.5): LayoutNode => ({ kind: "split", dir, ratio, a, b });
const ids = (node: LayoutNode) => panesOf(node).map((item) => item.id);

describe("pane layout", () => {
  // [ a | [ b / c ] ]
  const layout = split("row", pane("a"), split("col", pane("b"), pane("c")), 0.4);

  it("tiles three or four terminals in keyboard order and never drops extra panes", () => {
    const [a, b, c] = panesOf(layout);
    expect(tilePanes(layout)).toEqual(split("col", split("row", a, b), c));
    const four = split("row", layout, pane("d"));
    const grid = tilePanes(four);
    expect(grid).toEqual(split("col", split("row", a, b), split("row", c, pane("d"))));
    const original = panesOf(four);
    for (const [index, item] of panesOf(grid).entries()) expect(item).toBe(original[index]);
    const five = split("col", four, pane("e"));
    expect(tilePanes(five)).toBe(five);
    const two = split("row", a, b, 0.4);
    expect(tilePanes(two)).toBe(two);
  });

  it("arranges two or more terminals into equal-width side-by-side columns in keyboard order", () => {
    const solo = pane("a");
    expect(columnPanes(solo)).toBe(solo);

    const [a, b, c] = panesOf(layout);
    const two = split("col", a, b, 0.7);
    expect(columnPanes(two)).toEqual(split("row", a, b, 0.5));

    const three = columnPanes(layout);
    expect(three).toEqual(split("row", a, split("row", b, c, 0.5), 1 / 3));
    const threeFlat = computeSplitLayout(three, 10);
    expect(threeFlat.panes.map((box) => box.pane)).toEqual([a, b, c]);
    for (const box of threeFlat.panes) {
      expect(box.x.sizePct).toBeCloseTo(1 / 3, 6);
      expect(box.y).toEqual({ startPct: 0, startPx: 0, sizePct: 1, sizePx: 0 });
    }

    const d = pane("d") as PaneNode;
    const four = split("col", split("row", a, b), split("row", c, d));
    const fourCols = columnPanes(four);
    expect(fourCols).toEqual(split("row", split("row", a, b, 0.5), split("row", c, d, 0.5), 0.5));
    const fourFlat = computeSplitLayout(fourCols, 10);
    expect(fourFlat.panes.map((box) => box.pane)).toEqual([a, b, c, d]);
    for (const box of fourFlat.panes) {
      expect(spanCss(box.x).size).toBe("calc(25% - 7.5px)");
      expect(box.y).toEqual({ startPct: 0, startPx: 0, sizePct: 1, sizePx: 0 });
    }

    const e = pane("e") as PaneNode;
    const five = columnPanes(split("col", four, e));
    const fiveFlat = computeSplitLayout(five, 10);
    expect(fiveFlat.panes.map((box) => box.pane)).toEqual([a, b, c, d, e]);
    for (const box of fiveFlat.panes) {
      expect(box.x.sizePct).toBeCloseTo(0.2, 6);
      expect(box.y).toEqual({ startPct: 0, startPx: 0, sizePct: 1, sizePx: 0 });
    }
  });

  it("swaps two panes when one is dropped on the other's centre", () => {
    const moved = movePane(layout, "a", "c", "center");
    expect(ids(moved)).toEqual(["c", "b", "a"]);
    expect(moved).toMatchObject({ kind: "split", dir: "row", ratio: 0.4 });
  });

  it("docks a pane on the side of another and closes the gap it left", () => {
    // Drop a on the bottom of c: the root split collapses, c's cell becomes [ c / a ].
    const moved = movePane(layout, "a", "c", "bottom");
    expect(moved).toEqual(split("col", pane("b"), split("col", pane("c"), pane("a"))));
    const left = movePane(layout, "c", "a", "left");
    expect(left).toEqual(split("row", split("row", pane("c"), pane("a")), pane("b"), 0.4));
    const top = movePane(layout, "b", "a", "top");
    expect(top).toEqual(split("row", split("col", pane("b"), pane("a")), pane("c"), 0.4));
  });

  it("ignores drops on the same pane or on panes that are not in the layout", () => {
    expect(movePane(layout, "a", "a", "left")).toBe(layout);
    expect(movePane(layout, "a", "zzz", "right")).toBe(layout);
    expect(movePane(pane("solo"), "solo", "solo", "center")).toEqual(pane("solo"));
  });

  it("removes panes and sets ratios by path", () => {
    expect(removePane(layout, "b")).toEqual(split("row", pane("a"), pane("c"), 0.4));
    expect(removePane(pane("a"), "a")).toBeNull();
    expect(setRatioAt(layout, "b", 0.7)).toEqual(split("row", pane("a"), split("col", pane("b"), pane("c"), 0.7), 0.4));
    expect(setRatioAt(layout, "", 0.25)).toMatchObject({ ratio: 0.25 });
  });
});

describe("placing a CLI started outside Code", () => {
  const claude = { type: "engine", engineId: "claude" } as const;
  const engine = (id: string, engineId: string): LayoutNode => ({ kind: "pane", id, launch: { type: "engine", engineId } });

  it("gives two CLIs started together a pane each when each placement builds on the last", () => {
    // What Code holds, updated at once: a Maestro plan starts two CLIs in the same workspace.
    let layout: LayoutNode | null = pane("shell");
    let focus = "shell";
    const running = new Set<string>();
    for (const id of ["one", "two"]) {
      const spot = placeSession(layout, claude, { newId: id, focus, idle: (paneId) => !running.has(paneId) });
      layout = spot.layout;
      focus = spot.paneId;
      running.add(spot.paneId);
    }
    expect(ids(layout!)).toEqual(["shell", "one", "two"]);
  });

  it("loses the first pane when the second placement reads the layout from before it", () => {
    // The bug this guards against: both placements start from the same stale layout.
    const stale: LayoutNode = pane("shell");
    placeSession(stale, claude, { newId: "one", focus: "shell" });
    const second = placeSession(stale, claude, { newId: "two", focus: "shell" });
    expect(ids(second.layout)).not.toContain("one");
  });

  it("reuses a pane of the same CLI left idle from last time, once", () => {
    const layout = split("row", pane("shell"), engine("old", "claude"));
    const running = new Set<string>();
    const idle = (paneId: string) => !running.has(paneId);
    const first = placeSession(layout, claude, { newId: "new1", idle });
    expect(first).toEqual({ layout, paneId: "old" });
    running.add(first.paneId);
    const second = placeSession(first.layout, claude, { newId: "new2", idle });
    expect(second.paneId).toBe("new2");
    expect(ids(second.layout)).toEqual(["shell", "new2", "old"]);
    // Another CLI never takes a Claude pane.
    expect(placeSession(layout, { type: "engine", engineId: "codex" }, { newId: "c", idle }).paneId).toBe("c");
  });

  it("reuses the pane that already holds the session instead of splitting a mirror pane", () => {
    // In a call, Viby both starts the CLI (orchestrated placement) and jumps Code to its ptyId
    // (route adoption); whichever lands second must keep the first pane rather than open a twin.
    const first = placeSession(null, claude, { newId: "adopted", owns: () => false, idle: () => false });
    expect(first).toEqual({ layout: engine("adopted", "claude"), paneId: "adopted" });
    const second = placeSession(first.layout, claude, { newId: "duplicate", owns: (paneId) => paneId === "adopted", idle: () => false });
    expect(second).toEqual({ layout: first.layout, paneId: "adopted" });
    expect(ids(second.layout)).toEqual(["adopted"]);
  });

  it("opens beside the focused pane, the first when focus is on none, or alone in an empty workspace", () => {
    const layout = split("row", pane("a"), pane("b"));
    expect(placeSession(layout, claude, { newId: "n", focus: "b" }).layout).toEqual(split("row", pane("a"), split("row", pane("b"), engine("n", "claude"))));
    expect(placeSession(layout, claude, { newId: "n", focus: "gone" }).layout).toEqual(split("row", split("row", pane("a"), engine("n", "claude")), pane("b")));
    expect(placeSession(null, claude, { newId: "n" })).toEqual({ layout: engine("n", "claude"), paneId: "n" });
  });

  it("restores a maximized workspace when focus moves to a pane hidden behind it", () => {
    const zoomed = { code: "a", other: "x" };
    // Focus still on the maximized pane: nothing changes, the same object comes back.
    expect(unzoomForFocus(zoomed, { code: "a", other: "x" })).toBe(zoomed);
    // Ctrl+Shift+D split a new pane off, or a jump focused another: that workspace is restored.
    expect(unzoomForFocus(zoomed, { code: "b", other: "x" })).toEqual({ code: null, other: "x" });
    expect(unzoomForFocus({ code: null }, { code: "b" })).toEqual({ code: null });
  });

  it("flattens nested splits into exact css coordinates and divider boxes", () => {
    const solo = computeSplitLayout(pane("a"));
    expect(solo.dividers).toEqual([]);
    expect(solo.panes).toHaveLength(1);
    expect(spanCss(solo.panes[0].x)).toEqual({ start: "0px", size: "100%" });
    expect(spanCss(solo.panes[0].y)).toEqual({ start: "0px", size: "100%" });

    // [ a | [ b / c ] ] with ratio 0.4 on root row, 0.5 on nested col
    const layout = split("row", pane("a"), split("col", pane("b"), pane("c")), 0.4);
    const flat = computeSplitLayout(layout, 10);
    expect(flat.panes.map((p) => p.pane.id)).toEqual(["a", "b", "c"]);
    expect(spanCss(flat.panes[0].x)).toEqual({ start: "0px", size: "calc(40% - 4px)" });
    expect(spanCss(flat.panes[1].x)).toEqual({ start: "calc(40% + 6px)", size: "calc(60% - 6px)" });
    expect(spanCss(flat.panes[1].y)).toEqual({ start: "0px", size: "calc(50% - 5px)" });
    expect(spanCss(flat.panes[2].y)).toEqual({ start: "calc(50% + 5px)", size: "calc(50% - 5px)" });
    expect(flat.dividers.map((d) => ({ path: d.path, dir: d.dir }))).toEqual([
      { path: "", dir: "row" },
      { path: "b", dir: "col" },
    ]);
    // Swapping panes keeps the exact same pane IDs in computeSplitLayout output.
    const swapped = movePane(layout, "a", "c", "center");
    expect(computeSplitLayout(swapped, 10).panes.map((p) => p.pane.id).sort()).toEqual(["a", "b", "c"]);
  });
});

describe("panes after the page reloads", () => {
  const pane = (id: string): PaneNode => ({ kind: "pane", id, launch: { type: "shell" } });

  it("get back the terminals that still run, one pane each", () => {
    const remembered = { a: { ptyId: "t1", runId: null }, b: { ptyId: "t2", runId: "r2" }, c: { ptyId: "gone", runId: null }, d: { ptyId: "t1", runId: null } };
    const back = reattachPanes([pane("a"), pane("b"), pane("c"), pane("d"), pane("e")], remembered, new Set(["t1", "t2"]));
    expect([...back]).toEqual([
      ["a", { ptyId: "t1", runId: null }],
      ["b", { ptyId: "t2", runId: "r2" }],
    ]);
  });

  it("start afresh after a restart, when nothing is remembered", () => {
    expect(reattachPanes([pane("a")], {}, new Set(["t1"])).size).toBe(0);
  });
});
