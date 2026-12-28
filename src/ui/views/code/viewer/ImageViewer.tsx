import { Code2, Copy, Grid2X2, Image as ImageIcon, Maximize, RotateCw, ZoomIn, ZoomOut } from "lucide-react";
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from "react";
import type { FilePreviewData } from "../../../../shared/api.js";
import { formatBytes } from "../../../../shared/browser.js";
import { isSvgFile, tokenizeCodeLine } from "../../../../shared/viewer.js";
import { call } from "../../../api.js";
import { Button } from "../../../components/ui.js";
import { useT } from "../../../i18n/index.js";
import { useToast } from "../../../state.js";

export interface ImageViewerHandle {
  zoomIn: () => void;
  zoomOut: () => void;
  fit: () => void;
  actualSize: () => void;
  rotate: () => void;
  cycleBackdrop: () => void;
}

type BackdropMode = "dark" | "checker" | "light";
type FitMode = "fit" | "actual" | "custom";

const MIN_SCALE = 0.08;
const MAX_SCALE = 16;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Premier image viewer: fit-to-view, 1:1 actual pixels, cursor-anchored wheel zoom, pointer-capture
 * pan, 90° rotation, checkerboard/dark/light backdrops for transparent assets, natural pixel
 * dimensions, Copy image, and isolated SVG rendering with optional raw source view.
 */
export function ImageViewer({
  data,
  mediaSrc,
  viewerRef,
}: {
  data: FilePreviewData;
  mediaSrc: string;
  viewerRef?: Ref<ImageViewerHandle>;
}) {
  const t = useT();
  const { push, fail } = useToast();
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  const [fitMode, setFitMode] = useState<FitMode>("fit");
  const [scale, setScale] = useState(1);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [rotation, setRotation] = useState(0);
  const [backdrop, setBackdrop] = useState<BackdropMode>("dark");
  const [showSource, setShowSource] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [dragging, setDragging] = useState(false);

  const svg = isSvgFile(data.path);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number } | null>(null);

  const computeFitScale = useCallback(
    (nat: { w: number; h: number } | null, rot: number): number => {
      const stage = stageRef.current;
      if (!stage || !nat || nat.w <= 0 || nat.h <= 0) return 1;
      const pad = 28;
      const availW = Math.max(40, stage.clientWidth - pad);
      const availH = Math.max(40, stage.clientHeight - pad);
      const swapped = rot % 180 !== 0;
      const imgW = swapped ? nat.h : nat.w;
      const imgH = swapped ? nat.w : nat.h;
      const ratio = Math.min(availW / imgW, availH / imgH);
      return clamp(ratio, MIN_SCALE, 1);
    },
    [],
  );

  // Reset transform whenever a different image loads, and read cached natural dimensions immediately if already decoded.
  useEffect(() => {
    setFitMode("fit");
    setOffset({ x: 0, y: 0 });
    setRotation(0);
    setShowSource(false);
    setLoadFailed(false);
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0) {
      const dims = { w: img.naturalWidth, h: img.naturalHeight || img.height || 1 };
      setNatural(dims);
      setScale(computeFitScale(dims, 0));
    } else {
      setNatural(null);
      setScale(1);
    }
  }, [data.path, mediaSrc, computeFitScale]);

  // Keep Fit mode snugly sized whenever the panel resizes or expands/restores.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !natural) return;
    const sync = () => {
      if (fitMode === "fit") {
        setScale(computeFitScale(natural, rotation));
        setOffset({ x: 0, y: 0 });
      }
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [natural, fitMode, rotation, computeFitScale]);

  const setFit = useCallback(() => {
    setFitMode("fit");
    setScale(computeFitScale(natural, rotation));
    setOffset({ x: 0, y: 0 });
  }, [natural, rotation, computeFitScale]);

  const setActual = useCallback(() => {
    setFitMode("actual");
    setScale(1);
    setOffset({ x: 0, y: 0 });
  }, []);

  const zoomAt = useCallback(
    (factor: number, clientX?: number, clientY?: number) => {
      const stage = stageRef.current;
      setFitMode("custom");
      setScale((prev) => {
        const next = clamp(prev * factor, MIN_SCALE, MAX_SCALE);
        if (stage && clientX !== undefined && clientY !== undefined && prev > 0) {
          const rect = stage.getBoundingClientRect();
          const cx = clientX - rect.left - rect.width / 2;
          const cy = clientY - rect.top - rect.height / 2;
          const ratio = next / prev;
          setOffset((off) => ({
            x: cx - (cx - off.x) * ratio,
            y: cy - (cy - off.y) * ratio,
          }));
        }
        return next;
      });
    },
    [],
  );

  const zoomIn = useCallback(() => zoomAt(1.25), [zoomAt]);
  const zoomOut = useCallback(() => zoomAt(0.8), [zoomAt]);
  const rotate = useCallback(() => {
    setRotation((r) => (r + 90) % 360);
    setOffset({ x: 0, y: 0 });
  }, []);
  const cycleBackdrop = useCallback(() => {
    setBackdrop((prev) => (prev === "dark" ? "checker" : prev === "checker" ? "light" : "dark"));
  }, []);

  useImperativeHandle(viewerRef, () => ({ zoomIn, zoomOut, fit: setFit, actualSize: setActual, rotate, cycleBackdrop }), [
    zoomIn,
    zoomOut,
    setFit,
    setActual,
    rotate,
    cycleBackdrop,
  ]);

  const onWheel = useCallback(
    (event: React.WheelEvent<HTMLDivElement>) => {
      if (showSource) return;
      event.preventDefault();
      const delta = event.deltaY;
      if (delta === 0) return;
      const intensity = event.ctrlKey ? 0.008 : 0.0018;
      const factor = Math.exp(-clamp(delta, -180, 180) * intensity);
      zoomAt(factor, event.clientX, event.clientY);
    },
    [showSource, zoomAt],
  );

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || showSource) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: offset.x,
      originY: offset.y,
    };
    setDragging(true);
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    setFitMode("custom");
    setOffset({
      x: drag.originX + (event.clientX - drag.startX),
      y: drag.originY + (event.clientY - drag.startY),
    });
  };

  const endDrag = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
  };

  const onDoubleClick = () => {
    if (showSource) return;
    const fitScale = computeFitScale(natural, rotation);
    if (fitMode === "fit" || Math.abs(scale - fitScale) < 0.04) {
      if (fitScale < 0.96) setActual();
      else zoomAt(2);
    } else {
      setFit();
    }
  };

  const copyImage = () => {
    void call("files.copyImage", data.path)
      .then((ok) => {
        if (ok) push("success", t("viewer.copiedImage"));
        else fail(new Error(t("viewer.copyImageFailed")));
      })
      .catch((err) => fail(err, t("viewer.copyImageFailed")));
  };

  const svgLines = useMemo(() => (svg && showSource && data.text ? data.text.split("\n") : null), [svg, showSource, data.text]);
  const zoomPct = Math.round(scale * 100);
  const canPan = !showSource && (fitMode !== "fit" || Math.abs(offset.x) > 1 || Math.abs(offset.y) > 1);

  return (
    <div className="viewer-image-wrap">
      <div className="viewer-subbar" role="toolbar" aria-label={t("viewer.imageControls")}>
        {!showSource && (
          <>
            <Button size="sm" variant="ghost" icon={ZoomOut} tip={t("viewer.zoomOut")} onClick={zoomOut} />
            <button
              type="button"
              className="viewer-zoom-readout mono"
              aria-label={t("viewer.resetZoom")}
              title={t("viewer.resetZoom")}
              onClick={setFit}
            >
              {zoomPct}%
            </button>
            <Button size="sm" variant="ghost" icon={ZoomIn} tip={t("viewer.zoomIn")} onClick={zoomIn} />
            <span className="toolbar-sep" />
            <Button size="sm" variant="ghost" pressed={fitMode === "fit"} onClick={setFit}>
              {t("viewer.fit")}
            </Button>
            <Button size="sm" variant="ghost" pressed={fitMode === "actual"} onClick={setActual}>
              {t("viewer.actualSize")}
            </Button>
            <Button size="sm" variant="ghost" icon={RotateCw} tip={t("viewer.rotate")} onClick={rotate} />
            <Button
              size="sm"
              variant="ghost"
              icon={Grid2X2}
              pressed={backdrop !== "dark"}
              tip={t("viewer.backdrop")}
              onClick={cycleBackdrop}
            />
          </>
        )}
        <span className="grow" />
        {natural && (
          <span className="viewer-meta-pill mono" data-testid="viewer-image-dims">
            {natural.w}×{natural.h}
          </span>
        )}
        <span className="viewer-meta-pill mono">{formatBytes(data.size)}</span>
        {!svg && (
          <Button size="sm" variant="ghost" icon={Copy} tip={t("viewer.copyImage")} onClick={copyImage} />
        )}
        {svg && data.text !== undefined && (
          <Button
            size="sm"
            variant="ghost"
            icon={showSource ? ImageIcon : Code2}
            pressed={showSource}
            tip={showSource ? t("viewer.rendered") : t("viewer.source")}
            aria-label={showSource ? t("viewer.rendered") : t("viewer.source")}
            onClick={() => setShowSource((v) => !v)}
          />
        )}
      </div>

      {showSource && svgLines ? (
        <div className="viewer-scroll">
          <div className="preview-text mono selectable">
            {svgLines.map((content, idx) => (
              <div key={idx + 1} className="preview-line">
                <span className="preview-ln">{idx + 1}</span>
                <span className="preview-code">
                  {tokenizeCodeLine(content, ".svg").map((tok, ti) => (
                    <span key={ti} className={tok.kind === "plain" ? undefined : `tok-${tok.kind}`}>
                      {tok.text}
                    </span>
                  ))}
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div
          ref={stageRef}
          className={`viewer-image-stage is-backdrop-${backdrop}${canPan ? " can-pan" : ""}${dragging ? " is-dragging" : ""}`}
          data-testid="viewer-image-stage"
          data-zoom={zoomPct}
          data-fit-mode={fitMode}
          data-backdrop={backdrop}
          onWheel={onWheel}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onDoubleClick={onDoubleClick}
        >
          {loadFailed ? (
            <div className="dock-message">
              <Maximize size={24} className="accent-text" />
              <strong style={{ color: "var(--fg)" }}>{t("viewer.imageDecodeFailed")}</strong>
              <span>{data.name}</span>
            </div>
          ) : (
            <img
              ref={imgRef}
              key={mediaSrc}
              src={mediaSrc}
              alt={data.name}
              draggable={false}
              className="viewer-image-canvas"
              style={{
                transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale}) rotate(${rotation}deg) translate(-50%, -50%)`,
                imageRendering: scale >= 3 ? "pixelated" : "auto",
              }}
              onLoad={(event) => {
                const img = event.currentTarget;
                const w = img.naturalWidth || img.width || 1;
                const h = img.naturalHeight || img.height || 1;
                const dims = { w, h };
                setNatural(dims);
                setScale(computeFitScale(dims, rotation));
              }}
              onError={() => setLoadFailed(true)}
            />
          )}
        </div>
      )}
    </div>
  );
}
