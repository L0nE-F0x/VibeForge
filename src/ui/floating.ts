// Geometry for things that float above the page. The browser dock is a native view that
// Electron draws over everything the page draws, so a tooltip or toast placed on it is hidden.
// Tooltips and toasts use these helpers to keep clear of it. A notification that cannot is drawn
// above it (OverPage.tsx); menus and dialogs that cannot are registered in state.tsx, and the dock
// steps aside while one of them covers it.

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type Side = "top" | "bottom" | "left" | "right";

/** A layer's footprint: a box, or "window" for a dialog whose scrim covers everything. */
export type Layer = Box | "window";

interface Size {
  width: number;
  height: number;
}

export function boxOf(rect: Box): Box {
  return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
}

/** The part of `box` inside `frame`. Null when they miss or only share an edge. */
export function clipBox(box: Box, frame: Box): Box | null {
  const left = Math.max(box.left, frame.left);
  const top = Math.max(box.top, frame.top);
  const right = Math.min(box.right, frame.right);
  const bottom = Math.min(box.bottom, frame.bottom);
  if (right <= left || bottom <= top) return null;
  return { left, top, right, bottom };
}

export function sameBox(a: Box | null, b: Box | null): boolean {
  if (!a || !b) return a === b;
  return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom;
}

/** True when two boxes share some area. Touching edges and empty boxes don't count. */
export function overlaps(a: Box, b: Box): boolean {
  return Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
}

/** True when any layer lands on `area`. */
export function covers(layers: Iterable<Layer>, area: Box | null): boolean {
  if (!area) return false;
  for (const layer of layers) if (layer === "window" || overlaps(layer, area)) return true;
  return false;
}

const GAP = 8;
const MARGIN = 4;

const SIDES: Record<Side, Side[]> = {
  bottom: ["bottom", "top", "right", "left"],
  top: ["top", "bottom", "right", "left"],
  right: ["right", "left", "bottom", "top"],
  left: ["left", "right", "bottom", "top"],
};

/**
 * Where a tooltip goes beside `anchor`: the preferred side when it fits in the window, else the
 * opposite side, else a perpendicular one. A spot that lands on `avoid` first slides along its
 * side to clear it (staying level with the anchor), then gives way to the next side. When no
 * side is clear it falls back to the first that fits, and the caller has to deal with the overlap.
 */
export function placeTip(anchor: Box, size: Size, side: Side, viewport: Size, avoid: Box | null = null): { left: number; top: number } {
  const { width, height } = size;
  const clampX = (left: number) => Math.min(Math.max(MARGIN, left), viewport.width - width - MARGIN);
  const clampY = (top: number) => Math.min(Math.max(MARGIN, top), viewport.height - height - MARGIN);
  const midX = (anchor.left + anchor.right) / 2 - width / 2;
  const midY = (anchor.top + anchor.bottom) / 2 - height / 2;
  const spotOn = (s: Side) => {
    if (s === "right") return { left: anchor.right + GAP, top: clampY(midY) };
    if (s === "left") return { left: anchor.left - GAP - width, top: clampY(midY) };
    if (s === "top") return { left: clampX(midX), top: anchor.top - GAP - height };
    return { left: clampX(midX), top: anchor.bottom + GAP };
  };
  const inView = (spot: { left: number; top: number }) =>
    spot.left >= MARGIN && spot.top >= MARGIN && spot.left + width <= viewport.width - MARGIN && spot.top + height <= viewport.height - MARGIN;
  // Keep a margin from the avoided box too, so the tooltip's short entry nudge never dips into it.
  const keepOut = avoid && { left: avoid.left - MARGIN, top: avoid.top - MARGIN, right: avoid.right + MARGIN, bottom: avoid.bottom + MARGIN };
  const clear = (spot: { left: number; top: number }) =>
    !keepOut || !overlaps({ left: spot.left, top: spot.top, right: spot.left + width, bottom: spot.top + height }, keepOut);

  const order = SIDES[side];
  for (const s of order) {
    const spot = spotOn(s);
    if (!inView(spot)) continue;
    if (clear(spot)) return spot;
    if (!keepOut) continue;
    const across = s === "top" || s === "bottom";
    const slides = across
      ? [keepOut.left - width, keepOut.right].map((left) => ({ left, top: spot.top }))
      : [keepOut.top - height, keepOut.bottom].map((top) => ({ left: spot.left, top }));
    for (const slid of slides) {
      const level = across
        ? slid.left < anchor.right && slid.left + width > anchor.left
        : slid.top < anchor.bottom && slid.top + height > anchor.top;
      if (level && inView(slid) && clear(slid)) return slid;
    }
  }
  const fallback = order.map(spotOn).find(inView) ?? spotOn(side);
  return { left: clampX(fallback.left), top: clampY(fallback.top) };
}

const POPOVER_EDGE = 8;
const POPOVER_GAP_X = 8;
const POPOVER_GAP_Y = 6;

export interface PopoverPlacementOptions {
  align?: "start" | "end";
  side?: "bottom" | "right";
  railTop?: boolean;
}

/**
 * Where a floating menu or popover sits beside `anchor` without clipping past the viewport.
 * `side: "right"` opens beside a collapsed strip item; `side: "bottom"` opens below (or above
 * when room runs out), keeping the left-rail beside-anchor placement for narrow left-rail buttons.
 */
export function placePopover(
  anchor: Box,
  size: Size,
  viewport: Size,
  opts?: PopoverPlacementOptions,
): Box {
  const align = opts?.align ?? "start";
  const side = opts?.side ?? "bottom";
  const maxLeft = Math.max(POPOVER_EDGE, viewport.width - size.width - POPOVER_EDGE);
  const maxTop = Math.max(POPOVER_EDGE, viewport.height - size.height - POPOVER_EDGE);
  let left: number;
  let top: number;
  if (side === "right" || (!opts?.railTop && align === "start" && anchor.left < 80 && anchor.right < 80)) {
    left = Math.max(POPOVER_EDGE, Math.min(anchor.right + POPOVER_GAP_X, maxLeft));
    top = Math.max(POPOVER_EDGE, Math.min(anchor.top, maxTop));
  } else {
    const rawLeft = align === "end" ? anchor.right - size.width : anchor.left;
    left = Math.max(POPOVER_EDGE, Math.min(rawLeft, maxLeft));
    let rawTop = anchor.bottom + POPOVER_GAP_Y;
    if (rawTop + size.height > viewport.height - POPOVER_EDGE) {
      rawTop = anchor.top - size.height - POPOVER_GAP_Y;
    }
    top = Math.max(POPOVER_EDGE, Math.min(rawTop, maxTop));
  }
  return { left, top, right: left + size.width, bottom: top + size.height };
}

/**
 * The toast stack's distance from the right edge: `edge` as usual, or far enough left to clear
 * `avoid` when the stack would land on it and there is room beside it.
 */
export function toastRight(stack: Size, viewport: Size, avoid: Box | null, edge = 16): number {
  if (!avoid || stack.height <= 0) return edge;
  const usual = {
    left: viewport.width - edge - stack.width,
    top: viewport.height - edge - stack.height,
    right: viewport.width - edge,
    bottom: viewport.height - edge,
  };
  if (!overlaps(usual, avoid)) return edge;
  const right = viewport.width - avoid.left + edge;
  return viewport.width - right - stack.width >= edge ? right : edge;
}

const FIT_GAP = 8;

/**
 * What is left of a live page beside what you opened over it (a dictation or call bar, Viby's panel):
 * each one trims the page from the side that costs it least, so the page keeps running and stays in
 * view. Null when too little would be left to be worth looking at; then the page steps aside.
 */
export function carve(area: Box, boxes: Iterable<Box>, min = { width: 320, height: 200, share: 0.4 }): Box | null {
  let left = area;
  const size = (box: Box) => Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
  for (const box of boxes) {
    if (!overlaps(left, box)) continue;
    const cuts: Box[] = [
      { ...left, bottom: box.top - FIT_GAP },
      { ...left, top: box.bottom + FIT_GAP },
      { ...left, right: box.left - FIT_GAP },
      { ...left, left: box.right + FIT_GAP },
    ];
    left = cuts.reduce((best, cut) => (size(cut) > size(best) ? cut : best));
  }
  if (left === area) return area;
  if (left.right - left.left < min.width || left.bottom - left.top < min.height) return null;
  return size(left) >= size(area) * min.share ? left : null;
}

const BAR_EDGE = 18;

/**
 * Where a bar that usually sits at the bottom middle goes while a live page is there: beside the
 * page when it fits, else over the page's own toolbar. Null keeps the usual place.
 */
export function barSpot(size: Size, viewport: Size, avoid: Box | null): { centre: number; top: number } | null {
  if (!avoid) return null;
  const top = viewport.height - BAR_EDGE - size.height;
  const middle = viewport.width / 2;
  const usual = { left: middle - size.width / 2, top, right: middle + size.width / 2, bottom: top + size.height };
  if (!overlaps(usual, avoid)) return null;
  const room = size.width + 2 * GAP;
  if (avoid.left >= room) return { centre: Math.min(middle, avoid.left - room / 2), top };
  if (viewport.width - avoid.right >= room) return { centre: Math.max(middle, avoid.right + room / 2), top };
  if (avoid.top >= size.height + 2 * MARGIN) return { centre: middle, top: avoid.top - size.height - MARGIN };
  return null;
}

/** Where Viby's panel goes so a live page stays in view: in the room left of it, or down its right side. */
export function besideSpot(viewport: Size, avoid: Box | null): { left: number; width: number } | null {
  if (!avoid) return null;
  if (avoid.left >= 620) {
    const width = Math.min(680, avoid.left - 96);
    return { left: Math.round(72 + (avoid.left - 72 - width) / 2), width };
  }
  const wide = avoid.right - avoid.left;
  if (wide < 860) return null;
  const width = Math.min(480, Math.round(wide * 0.42));
  return { left: viewport.width - width - 16, width };
}
