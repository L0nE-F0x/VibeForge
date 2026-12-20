import { AlertTriangle, Check, Copy } from "lucide-react";
import type { ComputerUseGrant, ComputerUsePace, ComputerUseSettings } from "../../shared/api.js";
import type { ComputerUseReadinessKey, PackageManager } from "../../shared/computer.js";
import { call, useQuery, useSettings } from "../api.js";
import { useT } from "../i18n/index.js";
import { useAction, useToast } from "../state.js";
import { useStepUp } from "../step-up.js";
import { Button, Field, Segmented, Toggle } from "./ui.js";

const PLACES = ["app", "browser", "desktop"] as const;
const GRANTS = ["see", "pointer", "keys"] as const;

function installCommand(packages: readonly string[], manager: PackageManager | null): string | null {
  const unique = [...new Set(packages.filter(Boolean))];
  if (!unique.length) return null;
  const list = unique.join(" ");
  if (manager === "pacman") return `sudo pacman -S --needed ${list}`;
  if (manager === "apt") return `sudo apt-get install -y ${list}`;
  if (manager === "dnf") return `sudo dnf install -y ${list}`;
  if (manager === "zypper") return `sudo zypper install -y ${list}`;
  return null;
}

/**
 * Settings → Computer use: whether Viby may look at and use the screen, and for each place
 * (VibeForge's window, the Browser in Code, the whole desktop) whether it may see it, click and
 * scroll in it, or type in it. Only this card changes these: Viby's own settings steps can't.
 */
export function ComputerUseCard() {
  const t = useT();
  const { push } = useToast();
  const settings = useSettings().data;
  const computerQuery = useQuery("computer", [], () => call("app.computer"), { poll: false });
  const { confirmStepUp } = useStepUp();
  const [save] = useAction(async (computerUse: ComputerUseSettings) => call("settings.save", { computerUse }), t("settings.saveFailed"));
  if (!settings) return null;
  const current = settings.computerUse;
  const readiness = computerQuery.data?.computerUse;
  const pkgMgr = computerQuery.data?.packageManager ?? null;
  const missingPkgs = readiness ? readiness.tools.flatMap((tool) => (tool.ready ? [] : tool.missingPackages)) : [];
  const installCmd = installCommand(missingPkgs, pkgMgr);
  const labelFor = (id: ComputerUseReadinessKey): string => {
    if (id === "screen") return t("cu.see");
    if (id === "pointer") return t("cu.pointer");
    if (id === "keyboard") return t("cu.keys");
    return "OCR";
  };
  const setOn = (on: boolean) => {
    void (async () => {
      const hasDesktopGrant = current.desktop.see || current.desktop.pointer || current.desktop.keys;
      if (on && !current.on && hasDesktopGrant) {
        const ok = await confirmStepUp("enable-desktop-computer-use");
        if (!ok) return;
      }
      await save({ ...current, on });
    })();
  };
  const setGrant = (place: (typeof PLACES)[number], grant: keyof ComputerUseGrant, value: boolean) => {
    void (async () => {
      if (place === "desktop" && value && !current.desktop[grant] && current.on) {
        const ok = await confirmStepUp("enable-desktop-computer-use");
        if (!ok) return;
      }
      await save({ ...current, [place]: { ...current[place], [grant]: value } });
    })();
  };
  return (
    <div className="card vstack computer-use-card" style={{ gap: 14 }}>
      <Field hint={t("cu.onHint")}>
        <Toggle checked={current.on} onChange={setOn} label={t("cu.on")} />
      </Field>
      <table className="computer-use-grid" style={{ opacity: current.on ? 1 : 0.5 }}>
        <thead>
          <tr>
            <th scope="col">{t("cu.place")}</th>
            {GRANTS.map((grant) => (
              <th key={grant} scope="col">
                {t(`cu.${grant}` as const)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {PLACES.map((place) => (
            <tr key={place}>
              <th scope="row">{t(`cu.${place}` as const)}</th>
              {GRANTS.map((grant) => (
                <td key={grant}>
                  <Toggle
                    checked={current[place][grant]}
                    disabled={!current.on}
                    onChange={(value) => setGrant(place, grant, value)}
                    label={<span className="visually-hidden">{`${t(`cu.${place}` as const)}: ${t(`cu.${grant}` as const)}`}</span>}
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {current.on && readiness && (
        <div className="vstack" style={{ gap: 8 }}>
          <div className="hstack" style={{ gap: 8, flexWrap: "wrap" }}>
            {readiness.tools.map((tool) => (
              <span
                key={tool.id}
                className="hstack mono"
                style={{
                  gap: 5,
                  padding: "3px 8px",
                  border: "1px solid var(--line)",
                  fontSize: 12,
                  color: tool.ready ? "var(--ok, var(--fg-2))" : "var(--warn, var(--fg-2))",
                }}
              >
                {tool.ready ? <Check size={12} /> : <AlertTriangle size={12} />}
                <span>{labelFor(tool.id)}:</span>
                <span>{tool.tool ?? t("first.computer.missing")}</span>
              </span>
            ))}
          </div>
          {installCmd && (
            <div className="hstack computer-install" style={{ gap: 6 }}>
              <code className="selectable mono">{installCmd}</code>
              <Button
                size="sm"
                variant="ghost"
                icon={Copy}
                tip={t("common.copy")}
                onClick={() => void call("app.copyText", installCmd).then(() => push("success", t("first.computer.copied")))}
              />
            </div>
          )}
        </div>
      )}
      <span className="hint">{t("cu.desktopHint")}</span>
      <div className="vstack" style={{ gap: 10, paddingTop: 6, borderTop: "1px solid var(--line)", opacity: current.on ? 1 : 0.5 }}>
        <Field label={t("cu.paceLabel")} hint={t("cu.paceHint")}>
          <Segmented<ComputerUsePace>
            value={current.pace ?? "balanced"}
            disabled={!current.on}
            onChange={(pace) => void save({ ...current, pace })}
            options={[
              { value: "fastest", label: t("cu.paceFastest") },
              { value: "balanced", label: t("cu.paceBalanced") },
              { value: "careful", label: t("cu.paceCareful") },
            ]}
          />
        </Field>
        <Field label={t("cu.pauseOnMouseMoveLabel")} hint={t("cu.pauseOnMouseMoveHint")}>
          <Toggle
            checked={current.pauseOnMouseMove !== false}
            disabled={!current.on}
            onChange={(pauseOnMouseMove) => void save({ ...current, pauseOnMouseMove })}
          />
        </Field>
        <Field label={t("cu.highlightActionsLabel")} hint={t("cu.highlightActionsHint")}>
          <Toggle
            checked={current.highlightActions !== false}
            disabled={!current.on}
            onChange={(highlightActions) => void save({ ...current, highlightActions })}
          />
        </Field>
      </div>
    </div>
  );
}
