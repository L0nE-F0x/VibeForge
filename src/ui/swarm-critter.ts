import type { Art } from "../shared/pixel.js";

// Every sub-agent gets a creature of its own, grown from its name and id: the same one each time,
// left and right alike, nine pixels wide. Two frames, so it can scuttle while it works.

const HALF = 5;
const ROWS = 8;
/** How likely a pixel is, row by row, from the edge in to the middle: feelers, a solid body, legs. */
const ODDS = [
  [0.25, 0.45, 0.2, 0.1, 0],
  [0.1, 0.35, 0.6, 0.45, 0.3],
  [0.3, 0.8, 1, 1, 1],
  [0.6, 1, 1, 1, 1],
  [0.75, 1, 1, 1, 1],
  [0.3, 0.7, 1, 1, 0.9],
  [0.45, 0.4, 0.6, 0.2, 0.15],
  [0.5, 0.2, 0.35, 0.1, 0],
];

function random(seed: string): () => number {
  let state = 2166136261;
  for (let i = 0; i < seed.length; i += 1) state = Math.imul(state ^ seed.charCodeAt(i), 16777619);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let next = Math.imul(state ^ (state >>> 15), 1 | state);
    next = (next + Math.imul(next ^ (next >>> 7), 61 | next)) ^ next;
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

const grown = new Map<string, [Art, Art]>();

/** The two frames of the creature `seed` grows into. */
export function critter(seed: string): [Art, Art] {
  const known = grown.get(seed);
  if (known) return known;
  const roll = random(seed);
  const eyeRow = roll() < 0.5 ? 3 : 4;
  const eyeCol = roll() < 0.6 ? 2 : 3;
  const half = ODDS.map((row, y) => row.map((odds, x) => roll() < odds && !(y === eyeRow && x === eyeCol)));
  const art = (stride: number): Art => {
    const cells: Art["cells"] = [];
    for (let y = 0; y < ROWS; y += 1) {
      for (let x = 0; x < HALF; x += 1) {
        // The legs swap sides between frames.
        const from = y >= ROWS - 2 && stride ? Math.min(HALF - 1, x + 1) : x;
        if (!half[y][from]) continue;
        cells.push({ x, y });
        if (x < HALF - 1) cells.push({ x: HALF * 2 - 2 - x, y });
      }
    }
    return { cells, width: HALF * 2 - 1, height: ROWS };
  };
  const frames: [Art, Art] = [art(0), art(1)];
  if (grown.size > 400) grown.clear();
  grown.set(seed, frames);
  return frames;
}
