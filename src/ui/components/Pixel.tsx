import { memo, useEffect, useMemo, useState } from "react";
import { tipProps } from "./Tooltip.js";
import { mark, scatter, shade, vibyArt, wordmark, type Art, type VibyMood, type VibyTone } from "../../shared/pixel.js";

// Pixel art in the Omarchy manner. Shades come from CSS (--px-0 … --px-3, derived from the
// theme's accents), so the art follows whichever Omarchy theme is active.

export function PixelArt({ art, px, label, className }: { art: Art; px: number; label?: string; className?: string }) {
  return (
    <svg
      className={className}
      width={art.width * px}
      height={art.height * px}
      viewBox={`0 0 ${art.width} ${art.height}`}
      shapeRendering="crispEdges"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {art.cells.map((cell) => (
        <rect key={`${cell.x}.${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} className={`px-s${shade(cell.y, art.height)}`} />
      ))}
    </svg>
  );
}

export function PixelWordmark({ px = 5, className }: { px?: number; className?: string }) {
  const art = useMemo(() => wordmark(), []);
  return <PixelArt art={art} px={px} label="VibeForge" className={className} />;
}

export function PixelMark({ px = 2, className }: { px?: number; className?: string }) {
  const art = useMemo(() => mark(), []);
  return <PixelArt art={art} px={px} className={className} />;
}

const VIBY_TONE_CLASS: Record<VibyTone, string> = {
  s0: "px-s0",
  s1: "px-s1",
  s2: "px-s2",
  s3: "px-s3",
  visor: "px-visor",
  eye: "px-eye",
};

const SPEAK_SEQ = [0, 1, 2, 1];

function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** Viby's anthropomorphized V-and-spark character, animated to match its live call mood. */
export const VibySprite = memo(function VibySprite({
  mood = "idle",
  size = 24,
  level = 0,
  animated = true,
  label,
  className,
}: {
  mood?: VibyMood;
  size?: number;
  level?: number;
  animated?: boolean;
  label?: string;
  className?: string;
}) {
  const [beat, setBeat] = useState(0);

  useEffect(() => {
    setBeat(0);
    if (!animated || prefersReducedMotion()) return;
    if (mood === "idle") {
      let blinkTimer: number | null = null;
      const loop = window.setInterval(() => {
        setBeat(1);
        blinkTimer = window.setTimeout(() => setBeat(0), 160);
      }, 4200);
      return () => {
        window.clearInterval(loop);
        if (blinkTimer !== null) window.clearTimeout(blinkTimer);
      };
    }
    if (mood === "thinking") {
      const loop = window.setInterval(() => setBeat((n) => (n + 1) % 4), 340);
      return () => window.clearInterval(loop);
    }
    if (mood === "speaking") {
      const loop = window.setInterval(() => setBeat((n) => (n + 1) % SPEAK_SEQ.length), 170);
      return () => window.clearInterval(loop);
    }
    return undefined;
  }, [mood, animated]);

  const frame = mood === "listening" ? (level > 0.08 ? 1 : 0) : mood === "speaking" ? SPEAK_SEQ[beat % SPEAK_SEQ.length] : beat;
  const art = useMemo(() => vibyArt(mood, frame), [mood, frame]);

  return (
    <svg
      className={className ? `viby-sprite mood-${mood} ${className}` : `viby-sprite mood-${mood}`}
      width={size}
      height={size}
      viewBox={`0 0 ${art.width} ${art.height}`}
      shapeRendering="crispEdges"
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    >
      {art.cells.map((cell) => (
        <rect key={`${cell.x}.${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} className={VIBY_TONE_CLASS[cell.tone]} />
      ))}
    </svg>
  );
});

/**
 * Loose accent pixels, thickest along one edge and thinning out: the drift of squares
 * around Omarchy's hero. Purely decorative.
 */
export function PixelField({ cols, rows, cell = 14, size = 8, from = "right", seed = 11, className }: {
  cols: number;
  rows: number;
  cell?: number;
  size?: number;
  from?: "right" | "left" | "bottom";
  seed?: number;
  className?: string;
}) {
  const cells = useMemo(
    () =>
      scatter(
        cols,
        rows,
        (x, y) => {
          const edge = from === "right" ? x / (cols - 1) : from === "left" ? 1 - x / (cols - 1) : y / (rows - 1);
          // Thick at the edge, thinning out, with a little noise so it never looks like a gradient.
          return Math.min(0.85, Math.max(0, edge - 0.3) ** 1.6 * 1.25);
        },
        seed,
      ),
    [cols, rows, from, seed],
  );
  return (
    <svg className={className} width={cols * cell} height={rows * cell} aria-hidden shapeRendering="crispEdges">
      {cells.map((item) => (
        <rect key={`${item.x}.${item.y}`} x={item.x * cell} y={item.y * cell} width={size} height={size} className="px-drift" opacity={item.strength} />
      ))}
    </svg>
  );
}

/**
 * A bar chart built from squares, one column per value: the block charts on Omarchy's stats.
 * The newest column sits on the right and is drawn in the second accent.
 */
/** `cell` fixes each column's width in pixels; without it the columns share the width. */
export function BlockBars({ values, rows = 6, label, cell, className }: { values: number[]; rows?: number; label?: string; cell?: number; className?: string }) {
  const max = Math.max(1, ...values);
  return (
    <div
      className={className ? `block-bars ${className}` : "block-bars"}
      role="img"
      aria-label={label}
      style={{ gridTemplateColumns: `repeat(${values.length}, ${cell ? `${cell}px` : "1fr"})` }}
    >
      {values.map((value, column) => {
        const lit = value === 0 ? 0 : Math.max(1, Math.round((value / max) * rows));
        return (
          <span key={column} className={`block-col${column === values.length - 1 ? " today" : ""}`}>
            {Array.from({ length: rows }, (_, row) => (
              <i key={row} className={rows - row <= lit ? "on" : undefined} />
            ))}
          </span>
        );
      })}
    </div>
  );
}

/** GitHub's four steps: quartiles of the busy days, so one huge day doesn't wash out the rest. */
export function contributionLevels(counts: readonly number[]): (count: number) => 0 | 1 | 2 | 3 | 4 {
  const busy = counts.filter((count) => count > 0).sort((a, b) => a - b);
  const at = (q: number) => busy[Math.min(busy.length - 1, Math.floor(q * busy.length))] ?? 0;
  const [q1, q2, q3] = [at(0.25), at(0.5), at(0.75)];
  return (count) => (count <= 0 ? 0 : count <= q1 ? 1 : count <= q2 ? 2 : count <= q3 ? 3 : 4);
}

/**
 * A year of days as pixels, a column per week from Sunday: the contribution graph, drawn in the
 * theme's shades. The busiest days take the brightest one.
 */
/** Memoised: Home re-renders every few seconds for its clock, and 365 cells with a label each needn't. */
export const ContributionGraph = memo(function ContributionGraph({ days, cell = 12, size = 9, tip, className }: {
  days: ReadonlyArray<{ day: string; count: number }>;
  cell?: number;
  size?: number;
  tip: (day: string, count: number) => string;
  className?: string;
}) {
  const level = useMemo(() => contributionLevels(days.map((item) => item.count)), [days]);
  const weeks = Math.ceil(days.length / 7);
  return (
    <svg className={className} viewBox={`0 0 ${weeks * cell - (cell - size)} ${7 * cell - (cell - size)}`} shapeRendering="crispEdges">
      {days.map((item, index) => {
        const step = level(item.count);
        return (
          <rect
            style={{ animationDelay: `${Math.round((weeks - Math.floor(index / 7)) * 14)}ms` }}
            key={item.day}
            x={Math.floor(index / 7) * cell}
            y={(index % 7) * cell}
            width={size}
            height={size}
            className={step ? `px-s${4 - step}` : "px-none"}
            {...tipProps(tip(item.day, item.count))}
          />
        );
      })}
    </svg>
  );
});
