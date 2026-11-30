import { AlertTriangle, ExternalLink } from "lucide-react";
import { ANTIGRAVITY_TERMS_URL, isAntigravity } from "../../shared/antigravity.js";
import { call } from "../api.js";
import { useT } from "../i18n/index.js";
import { useConfirm } from "../state.js";
import { Button, Notice } from "./ui.js";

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
