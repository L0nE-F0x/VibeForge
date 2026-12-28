import { describe, expect, it } from "vitest";
import { barSpot, besideSpot, carve, clipBox, covers, overlaps, placePopover, placeTip, toastRight, type Box } from "../../src/ui/floating.js";

// The default window with the browser dock open in a 420px side panel, above the launch bar.
const view = { width: 1480, height: 920 };
const dock: Box = { left: 1061, top: 124, right: 1480, bottom: 862 };
const boxAt = (spot: { left: number; top: number }, size: { width: number; height: number }): Box => ({
  left: spot.left,
  top: spot.top,
  right: spot.left + size.width,
  bottom: spot.top + size.height,
});

describe("floating layers", () => {
  it("counts overlap only when two boxes share area", () => {
    expect(overlaps({ left: 0, top: 0, right: 10, bottom: 10 }, { left: 5, top: 5, right: 20, bottom: 20 })).toBe(true);
    expect(overlaps({ left: 0, top: 0, right: 10, bottom: 10 }, { left: 10, top: 0, right: 20, bottom: 10 })).toBe(false);
    expect(overlaps({ left: 5, top: 5, right: 5, bottom: 9 }, { left: 0, top: 0, right: 10, bottom: 10 })).toBe(false);
  });

  it("finds the layers that land on the dock", () => {
    expect(covers(["window"], dock)).toBe(true);
    expect(covers(["window"], null)).toBe(false);
    expect(covers([{ left: 64, top: 600, right: 330, bottom: 860 }], dock)).toBe(false);
    expect(covers([{ left: 64, top: 600, right: 330, bottom: 860 }, { left: 1000, top: 300, right: 1200, bottom: 400 }], dock)).toBe(true);
  });

  it("clips a box to the frame it sits in", () => {
    const frame = { left: 72, top: 0, right: 400, bottom: 800 };
    expect(clipBox({ left: 20, top: 40, right: 300, bottom: 500 }, frame)).toEqual({ left: 72, top: 40, right: 300, bottom: 500 });
    expect(clipBox({ left: 500, top: 40, right: 800, bottom: 500 }, frame)).toBeNull();
    expect(clipBox({ left: 0, top: 0, right: 72, bottom: 100 }, frame)).toBeNull();
  });
});

describe("tooltip placement", () => {
  const tip = { width: 60, height: 26 };

  it("uses the preferred side, or the opposite one when the window runs out", () => {
    const anchor = { left: 400, top: 300, right: 424, bottom: 324 };
    expect(placeTip(anchor, tip, "bottom", view)).toEqual({ left: 382, top: 332 });
    const low = { left: 400, top: 880, right: 424, bottom: 904 };
    expect(placeTip(low, tip, "bottom", view)).toEqual({ left: 382, top: 846 });
  });

  it("goes above the dock's own toolbar instead of onto the page", () => {
    const back = { left: 1069, top: 92, right: 1095, bottom: 118 };
    const spot = placeTip(back, tip, "bottom", view, dock);
    expect(spot).toEqual({ left: 1052, top: 58 });
    expect(overlaps(boxAt(spot, tip), dock)).toBe(false);
  });

  it("slides along its side to clear the dock when it can stay beside the anchor", () => {
    const paneButton = { left: 1030, top: 132, right: 1054, bottom: 156 };
    const wide = { width: 200, height: 26 };
    const spot = placeTip(paneButton, wide, "bottom", view, dock);
    expect(spot).toEqual({ left: 857, top: 164 });
    expect(overlaps(boxAt(spot, wide), dock)).toBe(false);
  });

  it("keeps a margin from the dock, not just a touching edge", () => {
    // A pane's close button just above the dock's corner: its tooltip would end 1px above the page.
    const close = { left: 1150, top: 74, right: 1174, bottom: 98 };
    const size = { width: 110, height: 30 };
    const spot = placeTip(close, size, "bottom", view, { ...dock, left: 1193, top: 137 });
    expect(spot).toEqual({ left: 1079, top: 106 });
  });

  it("turns to a perpendicular side when both the window and the dock are in the way", () => {
    const launch = { left: 1400, top: 874, right: 1470, bottom: 906 };
    const size = { width: 150, height: 26 };
    const spot = placeTip(launch, size, "bottom", view, dock);
    expect(spot).toEqual({ left: 1242, top: 877 });
    expect(overlaps(boxAt(spot, size), dock)).toBe(false);
  });

  it("falls back to the usual spot when nothing keeps clear", () => {
    const everywhere = { left: 0, top: 0, right: view.width, bottom: view.height };
    const anchor = { left: 400, top: 300, right: 424, bottom: 324 };
    expect(placeTip(anchor, tip, "bottom", view, everywhere)).toEqual({ left: 382, top: 332 });
  });
});

describe("toast stack", () => {
  const stack = { width: 380, height: 60 };

  it("stays in the corner unless it would land on the dock", () => {
    expect(toastRight(stack, view, null)).toBe(16);
    expect(toastRight(stack, view, { ...dock, bottom: 800 })).toBe(16);
    expect(toastRight({ width: 380, height: 0 }, view, dock)).toBe(16);
  });

  it("moves just left of the dock when there is room", () => {
    const right = toastRight(stack, view, dock);
    expect(right).toBe(435);
    expect(view.width - right).toBeLessThanOrEqual(dock.left - 16);
  });

  it("keeps the corner when the dock leaves no room beside it", () => {
    expect(toastRight(stack, view, { ...dock, left: 300 })).toBe(16);
  });
});

describe("a live page with something over it", () => {
  const page = { left: 200, top: 100, right: 1400, bottom: 900 };

  it("keeps the biggest part that is left, and gives up only when little is", () => {
    const bar = { left: 600, top: 850, right: 900, bottom: 880 };
    const left = carve(page, [bar]);
    expect(left).toMatchObject({ left: 200, top: 100, right: 1400 });
    expect(left?.bottom).toBeLessThanOrEqual(bar.top);
    expect(carve(page, [{ left: 0, top: 0, right: 100, bottom: 50 }])).toBe(page);
    expect(carve(page, [{ left: 260, top: 150, right: 1350, bottom: 860 }])).toBeNull();
  });

  it("has the listening bar beside it, or over its toolbar where there is no room", () => {
    const size = { width: 400, height: 44 };
    const view = { width: 1500, height: 920 };
    expect(barSpot(size, view, null)).toBeNull();
    expect(barSpot(size, view, { left: 900, top: 100, right: 1500, bottom: 920 })).toMatchObject({ top: 920 - 18 - 44 });
    const over = barSpot(size, view, { left: 60, top: 80, right: 1500, bottom: 920 });
    expect(over && over.top + size.height).toBeLessThan(80);
  });

  it("has Viby's panel down its side, not across it", () => {
    const spot = besideSpot({ width: 1500, height: 920 }, { left: 60, top: 80, right: 1500, bottom: 920 });
    expect(spot && spot.left).toBeGreaterThan(60 + 1440 / 2);
    expect(besideSpot({ width: 800, height: 600 }, { left: 60, top: 80, right: 800, bottom: 600 })).toBeNull();
  });
});

describe("popover placement", () => {
  const menu = { width: 260, height: 340 };

  it("places side=right menus beside a collapsed strip item in both left-rail and top-rail layouts", () => {
    // Left rail (72px) + collapsed strip (56px), strip item centered at x=80..120.
    const leftRailItem: Box = { left: 80, top: 180, right: 120, bottom: 220 };
    const leftSpot = placePopover(leftRailItem, menu, { width: 1400, height: 900 }, { side: "right", align: "start", railTop: false });
    expect(leftSpot).toEqual({ left: 128, top: 180, right: 388, bottom: 520 });
    expect(leftSpot.left).toBeGreaterThanOrEqual(leftRailItem.right);

    // Top rail: collapsed strip starts at x=0, strip item centered at x=8..48.
    const topRailItem: Box = { left: 8, top: 180, right: 48, bottom: 220 };
    const topSpot = placePopover(topRailItem, menu, { width: 1400, height: 900 }, { side: "right", align: "start", railTop: true });
    expect(topSpot).toEqual({ left: 56, top: 180, right: 316, bottom: 520 });
    expect(topSpot.left).toBeGreaterThanOrEqual(topRailItem.right);
  });

  it("clamps side=right menus cleanly inside short, narrow, and ultra-narrow viewports", () => {
    // Bottom strip item on a short viewport clamps vertically to [8, height - menu.height - 8].
    const lowItem: Box = { left: 80, top: 680, right: 120, bottom: 720 };
    const lowSpot = placePopover(lowItem, menu, { width: 1000, height: 740 }, { side: "right" });
    expect(lowSpot.top).toBe(740 - 340 - 8);
    expect(lowSpot.bottom).toBe(740 - 8);

    // Very short viewport where menu height approaches viewport height never produces negative top.
    const tinyH = placePopover({ left: 80, top: 200, right: 120, bottom: 240 }, { width: 260, height: 280 }, { width: 800, height: 290 }, { side: "right" });
    expect(tinyH.top).toBe(8);
    expect(tinyH.left).toBe(128);

    // Partially scrolled-above-viewport anchor clamps top to >= 8.
    const scrolledUp = placePopover({ left: 80, top: -16, right: 120, bottom: 24 }, menu, { width: 1000, height: 700 }, { side: "right" });
    expect(scrolledUp.top).toBe(8);

    // Narrow viewport clamps horizontally so menu stays within [8, vw - 8].
    const narrowSpot = placePopover({ left: 80, top: 100, right: 120, bottom: 140 }, menu, { width: 340, height: 700 }, { side: "right" });
    expect(narrowSpot.left).toBe(340 - 260 - 8);
    expect(narrowSpot.right).toBe(332);

    // Ultra-narrow viewport (< 276px) with CSS-constrained width keeps left === 8.
    const ultra = placePopover({ left: 8, top: 80, right: 48, bottom: 120 }, { width: 224, height: 200 }, { width: 240, height: 500 }, { side: "right", railTop: true });
    expect(ultra.left).toBe(8);
    expect(ultra.right).toBe(232);
  });

  it("preserves side=bottom placement with align start/end, flip-above, and left-rail beside-anchor rule", () => {
    // Standard below-anchor start/end alignment.
    const row: Box = { left: 100, top: 200, right: 320, bottom: 240 };
    const startSpot = placePopover(row, { width: 200, height: 150 }, { width: 1400, height: 900 }, { side: "bottom", align: "start" });
    expect(startSpot).toEqual({ left: 100, top: 246, right: 300, bottom: 396 });
    const endSpot = placePopover(row, { width: 200, height: 150 }, { width: 1400, height: 900 }, { side: "bottom", align: "end" });
    expect(endSpot).toEqual({ left: 120, top: 246, right: 320, bottom: 396 });

    // Flips above when below would overflow the viewport bottom, and clamps top to >= 8.
    const lowRow: Box = { left: 100, top: 500, right: 320, bottom: 540 };
    const flipped = placePopover(lowRow, { width: 200, height: 220 }, { width: 1400, height: 600 }, { side: "bottom", align: "end" });
    expect(flipped).toEqual({ left: 120, top: 274, right: 320, bottom: 494 });

    // Very short viewport where flipping above would go negative clamps cleanly to [8, maxTop].
    const cramped = placePopover({ left: 100, top: 140, right: 320, bottom: 180 }, { width: 200, height: 180 }, { width: 1400, height: 300 }, { side: "bottom" });
    expect(cramped.top).toBe(8);
    expect(cramped.bottom).toBe(188);

    // Existing left-rail button rule (< 80px) opens to the right and clamps top >= 8.
    const railBtn: Box = { left: 12, top: 450, right: 60, bottom: 498 };
    const railSpot = placePopover(railBtn, { width: 260, height: 300 }, { width: 1400, height: 600 }, { align: "start", railTop: false });
    expect(railSpot).toEqual({ left: 68, top: 292, right: 328, bottom: 592 });
    const railTiny = placePopover({ left: 12, top: 100, right: 60, bottom: 148 }, { width: 260, height: 400 }, { width: 1400, height: 320 }, { align: "start", railTop: false });
    expect(railTiny.top).toBe(8);
  });
});
