import { useRef, useState, type ReactNode } from "react";
import { tipProps } from "../../components/Tooltip.js";
import { useT } from "../../i18n/index.js";
import { equalWeights, resizeSplitColumns } from "../../workspace-split.js";

/** Keep every workspace mounted at the same depth as the layout changes, including hidden terminals. */
export function WorkspaceStage({ ids, grid, weights, onWeights, children }: {
  ids: readonly string[];
  grid: boolean;
  weights: number[];
  onWeights: (weights: number[]) => void;
  children: ReactNode;
}) {
  const [columns, setColumns] = useState([1, 1]);
  const [rows, setRows] = useState([1, 1]);
  // Leave room for header buttons when a wide grid is dragged and the window later shrinks.
  const tracks = (sizes: number[]) => sizes.map((weight) => `minmax(min(45%, 160px), ${weight}fr)`).join(" 1px ");
  return (
    <div
      className={`workspace-stage${ids.length >= 2 ? " is-split" : ""}${grid ? " is-grid" : ""}`}
      data-grid-size={grid ? ids.length : undefined}
      style={grid ? { gridTemplateColumns: tracks(columns), gridTemplateRows: tracks(rows) } : undefined}
    >
      {children}
      {grid ? (
        <>
          <Divider weights={columns} onResize={setColumns} />
          <Divider horizontal weights={rows} onResize={setRows} />
        </>
      ) : (
        ids.slice(1).map((id, index) => (
          <Divider key={`${ids[index]}-${id}`} index={index} weights={weights} onResize={onWeights} />
        ))
      )}
    </div>
  );
}

/** Drag from the initial sizes, so reversing direction works even after reaching the minimum. */
function Divider({ horizontal, index = 0, weights, onResize }: {
  horizontal?: boolean;
  index?: number;
  weights: number[];
  onResize: (weights: number[]) => void;
}) {
  const t = useT();
  const drag = useRef<{ start: number; size: number; weights: number[] } | null>(null);
  const position = (event: React.PointerEvent) => horizontal ? event.clientY : event.clientX;
  return (
    <div
      className={`ws-divider${horizontal ? " horizontal" : ""}`}
      style={{ order: index * 2 + 1 }}
      onPointerDown={(event) => {
        const stage = event.currentTarget.parentElement;
        if (!stage || event.button !== 0) return;
        const size = horizontal ? stage.clientHeight : stage.clientWidth;
        if (size < 40) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { start: position(event), size, weights };
      }}
      onPointerMove={(event) => {
        const from = drag.current;
        if (!from || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
        onResize(resizeSplitColumns(from.weights, index, (position(event) - from.start) / from.size));
      }}
      onLostPointerCapture={() => { drag.current = null; }}
      onDoubleClick={() => onResize(equalWeights(weights.length))}
      {...tipProps(t("split.resize"))}
    />
  );
}
