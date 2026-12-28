import { ExternalLink, Film, Music, Repeat } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { FilePreviewData } from "../../../../shared/api.js";
import { formatBytes } from "../../../../shared/browser.js";
import { Button } from "../../../components/ui.js";
import { useT } from "../../../i18n/index.js";

const SPEEDS = [0.5, 1, 1.25, 1.5, 2] as const;

function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`;
}

/** Streaming video & audio viewer backed by HTTP Range requests over `vf-viewer://`. */
export function MediaViewer({
  data,
  mediaSrc,
  onOpenDefault,
}: {
  data: FilePreviewData;
  mediaSrc: string;
  onOpenDefault: () => void;
}) {
  const t = useT();
  const videoRef = useRef<HTMLVideoElement>(null);
  const audioRef = useRef<HTMLAudioElement>(null);
  const [speed, setSpeed] = useState<number>(1);
  const [loop, setLoop] = useState(false);
  const [duration, setDuration] = useState<number | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setDuration(null);
    setDims(null);
    setFailed(false);
  }, [data.path, mediaSrc]);

  useEffect(() => {
    const el = data.kind === "video" ? videoRef.current : audioRef.current;
    if (el) el.playbackRate = speed;
  }, [speed, data.kind, mediaSrc]);

  const cycleSpeed = () => {
    const idx = SPEEDS.indexOf(speed as (typeof SPEEDS)[number]);
    setSpeed(SPEEDS[(idx + 1) % SPEEDS.length]);
  };

  return (
    <div className="viewer-media-wrap">
      <div className="viewer-subbar" role="toolbar" aria-label={t("viewer.mediaControls")}>
        <Button size="sm" variant="ghost" onClick={cycleSpeed} tip={t("viewer.playbackSpeed")}>
          {speed}×
        </Button>
        <Button size="sm" variant="ghost" icon={Repeat} pressed={loop} tip={t("viewer.loop")} onClick={() => setLoop((v) => !v)} />
        <span className="grow" />
        {dims && <span className="viewer-meta-pill mono">{dims.w}×{dims.h}</span>}
        {duration !== null && <span className="viewer-meta-pill mono">{formatDuration(duration)}</span>}
        <span className="viewer-meta-pill mono">{formatBytes(data.size)}</span>
      </div>

      <div className="viewer-media-stage">
        {failed ? (
          <div className="dock-message">
            {data.kind === "video" ? <Film size={26} className="accent-text" /> : <Music size={26} className="accent-text" />}
            <strong style={{ color: "var(--fg)" }}>{t("viewer.mediaDecodeFailed")}</strong>
            <span>{data.name}</span>
            <Button size="sm" variant="primary" icon={ExternalLink} onClick={onOpenDefault}>
              {t("terminal.link.openDefaultApp")}
            </Button>
          </div>
        ) : data.kind === "video" ? (
          <video
            ref={videoRef}
            controls
            loop={loop}
            preload="metadata"
            src={mediaSrc}
            className="viewer-video-el"
            data-testid="viewer-video"
            onLoadedMetadata={(event) => {
              const v = event.currentTarget;
              setDuration(v.duration);
              if (v.videoWidth && v.videoHeight) setDims({ w: v.videoWidth, h: v.videoHeight });
            }}
            onError={() => setFailed(true)}
          />
        ) : (
          <div className="viewer-audio-card" data-testid="viewer-audio">
            <div className="viewer-audio-icon">
              <Music size={30} className="accent-text" />
            </div>
            <strong className="truncate" style={{ color: "var(--fg)", maxWidth: "100%" }}>
              {data.name}
            </strong>
            <span className="faint mono" style={{ fontSize: "var(--fs-xs)" }}>
              {[formatBytes(data.size), duration !== null ? formatDuration(duration) : ""].filter(Boolean).join(" · ")}
            </span>
            <audio
              ref={audioRef}
              controls
              loop={loop}
              preload="metadata"
              src={mediaSrc}
              className="viewer-audio-el"
              onLoadedMetadata={(event) => setDuration(event.currentTarget.duration)}
              onError={() => setFailed(true)}
            />
          </div>
        )}
      </div>
    </div>
  );
}
