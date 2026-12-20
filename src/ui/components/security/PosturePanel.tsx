import { ArrowRight, AudioLines, Laptop, MessagesSquare, MousePointerClick, Server, ShieldAlert, ShieldCheck, Smartphone, Terminal } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { PostureSummary, PostureSurface, PostureSurfaceId, SurfaceRiskLevel } from "../../../shared/api.js";
import { useT, type Key } from "../../i18n/index.js";
import { shortcutKeys } from "../../shortcuts.js";
import { Button, Chip } from "../ui.js";
import { OPEN_LOCKDOWN_EVENT } from "./LockdownModal.js";

const SURFACE_ICON: Record<PostureSurfaceId, LucideIcon> = {
  viby: AudioLines,
  "computer-use": MousePointerClick,
  phone: Smartphone,
  sync: Laptop,
  "agent-talk": MessagesSquare,
  "control-socket": Terminal,
  "local-ai": Server,
};

const SURFACE_LABEL: Record<PostureSurfaceId, Key> = {
  viby: "security.posture.surface.viby",
  "computer-use": "security.posture.surface.computer-use",
  phone: "security.posture.surface.phone",
  sync: "security.posture.surface.sync",
  "agent-talk": "security.posture.surface.agent-talk",
  "control-socket": "security.posture.surface.control-socket",
  "local-ai": "security.posture.surface.local-ai",
};

const DETAIL_KEYS: Readonly<Record<string, Key>> = {
  "security.posture.viby.plan": "security.posture.viby.plan",
  "security.posture.viby.go": "security.posture.viby.go",
  "security.posture.viby.never": "security.posture.viby.never",
  "security.posture.viby.fullControl": "security.posture.viby.fullControl",
  "security.posture.computerUse.off": "security.posture.computerUse.off",
  "security.posture.computerUse.appOnly": "security.posture.computerUse.appOnly",
  "security.posture.computerUse.desktopSee": "security.posture.computerUse.desktopSee",
  "security.posture.computerUse.desktopInput": "security.posture.computerUse.desktopInput",
  "security.posture.phone.off": "security.posture.phone.off",
  "security.posture.phone.readOnly": "security.posture.phone.readOnly",
  "security.posture.phone.active": "security.posture.phone.active",
  "security.posture.phone.screen": "security.posture.phone.screen",
  "security.posture.sync.off": "security.posture.sync.off",
  "security.posture.sync.active": "security.posture.sync.active",
  "security.posture.agentTalk.off": "security.posture.agentTalk.off",
  "security.posture.agentTalk.ask": "security.posture.agentTalk.ask",
  "security.posture.agentTalk.autonomous": "security.posture.agentTalk.autonomous",
  "security.posture.controlSocket.off": "security.posture.controlSocket.off",
  "security.posture.controlSocket.voiceOnly": "security.posture.controlSocket.voiceOnly",
  "security.posture.controlSocket.full": "security.posture.controlSocket.full",
  "security.posture.localAi.off": "security.posture.localAi.off",
  "security.posture.localAi.ready": "security.posture.localAi.ready",
  "security.posture.localAi.active": "security.posture.localAi.active",
};

function chipTone(level: SurfaceRiskLevel): "ok" | "warn" | "bad" | undefined {
  if (level === "safe") return "ok";
  if (level === "elevated") return "warn";
  if (level === "high") return "bad";
  return undefined;
}

function overallKey(overall: PostureSummary["overall"]): Key {
  if (overall === "high") return "security.posture.overall.high";
  if (overall === "elevated") return "security.posture.overall.elevated";
  return "security.posture.overall.safe";
}

export function PosturePanel({
  posture,
  onJump,
  onLockdown,
}: {
  posture: PostureSummary;
  onJump: (section: string) => void;
  onLockdown?: () => void;
}) {
  const t = useT();
  const triggerLockdown = () => {
    if (onLockdown) onLockdown();
    else window.dispatchEvent(new Event(OPEN_LOCKDOWN_EVENT));
  };

  return (
    <div className="card vstack security-subcard" style={{ gap: 14 }}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <ShieldCheck size={15} className="accent-text" />
        <h3 className="grow">{t("security.posture.title")}</h3>
        <Chip tone={chipTone(posture.overall)}>{t(overallKey(posture.overall))}</Chip>
        {posture.lockdownActive && (
          <Chip tone="accent" icon={ShieldAlert}>
            {t("security.posture.lockdownActive")}
          </Chip>
        )}
      </div>
      <p className="faint" style={{ margin: 0, fontSize: "var(--fs-sm)" }}>
        {t("security.posture.lead")}
      </p>

      <div className="security-posture-grid">
        {posture.surfaces.map((surface: PostureSurface) => {
          const Icon = SURFACE_ICON[surface.id];
          const detailKey = DETAIL_KEYS[surface.detailKey];
          const detail = detailKey ? t(detailKey) : surface.detailKey;
          return (
            <div key={surface.id} className={`security-surface-row level-${surface.level}`}>
              <Icon size={14} className={surface.active ? "accent-text" : "faint"} />
              <div className="vstack grow" style={{ gap: 2 }}>
                <span className="security-surface-name">{t(SURFACE_LABEL[surface.id])}</span>
                <div className="hstack wrap" style={{ gap: 6 }}>
                  <Chip tone={chipTone(surface.level)}>{detail}</Chip>
                  {typeof surface.count === "number" && surface.active && (
                    <span className="faint" style={{ fontSize: "var(--fs-xs)" }}>
                      {t.count("security.posture.pairedCount", surface.count)}
                    </span>
                  )}
                </div>
              </div>
              <Button
                size="sm"
                variant="ghost"
                icon={ArrowRight}
                tip={t("security.posture.jump")}
                onClick={() => onJump(surface.settingsSection)}
              />
            </div>
          );
        })}
      </div>

      <div className="security-lockdown-bar">
        <div className="vstack grow" style={{ gap: 3 }}>
          <strong className="hstack" style={{ gap: 6 }}>
            <ShieldAlert size={14} style={{ color: "var(--red)" }} />
            {t("security.lockdown.title")}
          </strong>
          <span className="faint" style={{ fontSize: "var(--fs-sm)" }}>
            {t("security.lockdown.desc")}
          </span>
        </div>
        <Button variant="danger" icon={ShieldAlert} kbd={shortcutKeys("app.lockdown")} onClick={triggerLockdown}>
          {t("security.lockdown.button")}
        </Button>
      </div>
    </div>
  );
}
