import type { SwarmAgent } from "../shared/swarm.js";

// ZERG MODE's arithmetic: where the sub-agents' panels go around the terminal, which of them get
// one, and when they deploy and pull back. Pure functions, so they can be tested alone.

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SwarmLayout {
  /** The CLI's own terminal: always the top left corner. */
  main: Box;
  /** Down the right side first, then along the bottom from the left. */
  tiles: Box[];
}

export const SWARM_GAP = 6;
/** Under this a panel shows nothing worth reading. */
const TILE_MIN = { w: 176, h: 92 };
/** Under this a CLI's own screen breaks up. */
const MAIN_MIN = { w: 300, h: 170 };
/** More than this is a crowd, however big the screen: the rest are listed. */
export const MAX_TILES = 12;

/** `count` boxes filling `area` in rows of `columns`; a last row with fewer spreads out. */
function grid(area: Box, count: number, columns: number): Box[] {
  const rows = Math.ceil(count / columns);
  const h = (area.h - SWARM_GAP * (rows - 1)) / rows;
  return Array.from({ length: count }, (_, index) => {
    const row = Math.floor(index / columns);
    const inRow = row === rows - 1 ? count - row * columns : columns;
    const w = (area.w - SWARM_GAP * (inRow - 1)) / inRow;
    return { x: area.x + (index - row * columns) * (w + SWARM_GAP), y: area.y + row * (h + SWARM_GAP), w, h };
  });
}

const WIDTHS = [0.26, 0.32, 0.38, 0.44, 0.5, 0.58];
const HEIGHTS = [0.24, 0.3, 0.36, 0.42, 0.5, 0.58];
const SHAPE = 1.7;

/**
 * The best way to fit `count` panels around a terminal of `width` × `height`: a column down the
 * right, a row along the bottom, or both, the terminal kept as large as reads well and the panels
 * much alike. Null when there isn't room for that many.
 */
export function swarmLayout(width: number, height: number, count: number): SwarmLayout | null {
  if (count < 1) return null;
  let best: SwarmLayout | null = null;
  let bestScore = Number.NEGATIVE_INFINITY;
  for (let right = 0; right <= count; right += 1) {
    const bottom = count - right;
    for (const fw of right ? WIDTHS : [0]) {
      for (const fh of bottom ? HEIGHTS : [0]) {
        const sideW = right ? Math.round(width * fw) : 0;
        const baseH = bottom ? Math.round(height * fh) : 0;
        const main = { x: 0, y: 0, w: width - (right ? sideW + SWARM_GAP : 0), h: height - (bottom ? baseH + SWARM_GAP : 0) };
        if (main.w < MAIN_MIN.w || main.h < MAIN_MIN.h) continue;
        for (const sideCols of right > 3 ? [1, 2] : [1]) {
          for (let baseRows = 1; baseRows <= Math.min(bottom || 1, 4); baseRows += 1) {
            const side = right ? grid({ x: main.w + SWARM_GAP, y: 0, w: sideW, h: height }, right, sideCols) : [];
            const base = bottom ? grid({ x: 0, y: main.h + SWARM_GAP, w: main.w, h: baseH }, bottom, Math.ceil(bottom / baseRows)) : [];
            const tiles = [...side, ...base];
            if (tiles.some((tile) => tile.w < TILE_MIN.w || tile.h < TILE_MIN.h)) continue;
            const areas = tiles.map((tile) => tile.w * tile.h);
            const alike = Math.min(...areas) / Math.max(...areas);
            const readable = Math.min(...tiles.map((tile) => Math.min(1, tile.w / 280) * Math.min(1, tile.h / 170)));
            const shapely = tiles.reduce((sum, tile) => sum + Math.exp(-Math.abs(Math.log(tile.w / tile.h / SHAPE))), 0) / count;
            const roomy = Math.min(1, main.w / 680) * Math.min(1, main.h / 400) + 0.5 * ((main.w * main.h) / (width * height));
            // Spreading both ways is the look; a single row or column only when it fits far better.
            const spread = count > 1 && right && bottom ? 0.9 : 0;
            const score = 1.5 * roomy + 1.3 * readable + 0.6 * alike + 0.6 * shapely + spread;
            if (score > bestScore) {
              bestScore = score;
              best = { main, tiles };
            }
          }
        }
      }
    }
  }
  return best;
}

export interface SwarmPlan extends SwarmLayout {
  /** The sub-agents with a panel, in the panels' order. */
  shown: SwarmAgent[];
  /** The rest, listed in the last panel. */
  rest: SwarmAgent[];
}

/** Who gets a panel: all of them while they fit, else those at work first, with the last panel listing the rest. */
export function swarmPlan(agents: readonly SwarmAgent[], width: number, height: number): SwarmPlan | null {
  for (let panels = Math.min(agents.length, MAX_TILES); panels > 0; panels -= 1) {
    const layout = swarmLayout(width, height, panels);
    if (!layout) continue;
    if (panels === agents.length) return { ...layout, shown: [...agents], rest: [] };
    const first = new Set([...agents.filter((agent) => agent.state === "working"), ...agents.filter((agent) => agent.state !== "working").reverse()].slice(0, panels - 1));
    return { ...layout, shown: agents.filter((agent) => first.has(agent)), rest: agents.filter((agent) => !first.has(agent)) };
  }
  return null;
}

/** How long the panels stay once the last sub-agent has finished, to read how it ended. */
export const HOLD_MS = 9000;

/**
 * The swarm in progress, or the latest one: a sub-agent started well after every earlier one had
 * finished begins a new one, so yesterday's don't come back with today's.
 */
export function currentBatch(agents: readonly SwarmAgent[]): SwarmAgent[] {
  let from = 0;
  let end = 0;
  for (const [index, agent] of agents.entries()) {
    if (index > 0 && agent.startedAt > end + HOLD_MS) from = index;
    end = Math.max(end, agent.endedAt ?? Number.POSITIVE_INFINITY);
  }
  return agents.slice(from);
}

/** When the panels of a batch pull back by themselves; null while someone works. */
export function retractAt(batch: readonly SwarmAgent[]): number | null {
  if (!batch.length) return 0;
  if (batch.some((agent) => agent.state === "working")) return null;
  return Math.max(...batch.map((agent) => agent.endedAt ?? agent.startedAt)) + HOLD_MS;
}

/** "8s", "2m 05s", "1h 12m". */
export function elapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
