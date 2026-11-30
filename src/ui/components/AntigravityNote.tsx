import { AlertTriangle, ExternalLink } from "lucide-react";
import { ANTIGRAVITY_TERMS_URL, isAntigravity } from "../../shared/antigravity.js";
import { call, useSettings } from "../api.js";
import { useT } from "../i18n/index.js";
import { useAction, useConfirm } from "../state.js";
import { Button, Field, Notice, Toggle } from "./ui.js";

// Antigravity as Viby's planner stays on offer, but not without a warning: Google's terms may
// not allow another app to run it (src/shared/antigravity.ts).

/** Asks before Antigravity becomes Viby's planner; any other pick, or Antigravity already picked, goes through. */
export function useAntigravityPlannerCheck(): (row: { id: string; bin?: string | null } | undefined, current: string) => Promise<boolean> {
  const t = useT();
  const confirm = useConfirm();
  return async (row, current) => {
    if (!row || row.id === current || !isAntigravity(row)) return true;
    return confirm({ title: t("agy.plannerTitle"), body: t("agy.plannerBody"), confirm: t("agy.useAnyway"), danger: true });
  };
}

/** Shown while Viby plans with Antigravity. */
export function AntigravityPlannerNotice() {
  const t = useT();
  return (
    <Notice tone="warn" icon={AlertTriangle}>
      <div className="hstack wrap" style={{ gap: 8 }}>
        <span>{t("agy.plannerNotice")}</span>
        <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void call("app.openExternal", ANTIGRAVITY_TERMS_URL)}>
          {t("agy.readGoogle")}
        </Button>
      </div>
    </Notice>
  );
}

/**
 * Settings → Agents together and Viby: whether VibeForge may drive Antigravity CLI on its own.
 * One setting, shown in both places; turning it on asks first.
 */
export function DriveAntigravityField() {
  const t = useT();
  const confirm = useConfirm();
  const settings = useSettings().data;
  const [save] = useAction(async (driveAntigravity: boolean) => call("settings.save", { driveAntigravity }), t("settings.saveFailed"));
  if (!settings) return null;
  const set = async (on: boolean) => {
    if (on && !(await confirm({ title: t("agy.driveTitle"), body: t("agy.driveBody"), confirm: t("agy.turnOnAnyway"), danger: true }))) return;
    void save(on);
  };
  return (
    <Field hint={t("agy.driveHint")}>
      <div className="hstack wrap" style={{ gap: 10 }}>
        <Toggle checked={Boolean(settings.driveAntigravity)} onChange={(on) => void set(on)} label={t("agy.drive")} />
        <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void call("app.openExternal", ANTIGRAVITY_TERMS_URL)}>
          {t("agy.readGoogle")}
        </Button>
      </div>
    </Field>
  );
}

/**
 * Settings → Usage and activity: whether plan limits may also ask Google for Gemini's, with the
 * sign-in Antigravity CLI saved here. Off; turning it on asks first. Without it, Gemini shows
 * from Antigravity's own /usage in a VibeForge terminal.
 */
export function GeminiSignInField() {
  const t = useT();
  const confirm = useConfirm();
  const settings = useSettings().data;
  const [save] = useAction(async (geminiSignIn: boolean) => call("settings.save", { geminiSignIn }), t("settings.saveFailed"));
  if (!settings) return null;
  const set = async (on: boolean) => {
    if (on && !(await confirm({ title: t("agy.signInTitle"), body: t("agy.signInBody"), confirm: t("agy.turnOnAnyway"), danger: true }))) return;
    void save(on);
  };
  return (
    <Field hint={t("agy.signInHint")}>
      <div className="hstack wrap" style={{ gap: 10 }}>
        <Toggle checked={Boolean(settings.geminiSignIn)} disabled={!settings.planLimits} onChange={(on) => void set(on)} label={t("agy.signIn")} />
        <Button size="sm" variant="ghost" icon={ExternalLink} onClick={() => void call("app.openExternal", ANTIGRAVITY_TERMS_URL)}>
          {t("agy.readGoogle")}
        </Button>
      </div>
    </Field>
  );
}
