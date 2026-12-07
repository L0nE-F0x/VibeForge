import { ShieldAlert } from "lucide-react";
import { useState } from "react";
import { call, useLive, useSecurityStatus } from "../../api.js";
import { useT } from "../../i18n/index.js";
import { useAction, useToast } from "../../state.js";
import { Button, Modal, Notice, Toggle } from "../ui.js";

export const OPEN_LOCKDOWN_EVENT = "vibeforge:open-lockdown";

export function LockdownModal({ onClose }: { onClose: () => void }) {
  const t = useT();
  const { push } = useToast();
  const liveCount = useLive().data?.length ?? 0;
  const status = useSecurityStatus().data;
  const canLock = Boolean(status?.lock.hasPasscode || (status?.lock.systemAuthAllowed && status?.lock.systemAuth.available));
  const [stopAgents, setStopAgents] = useState(false);
  const [lockApp, setLockApp] = useState(false);

  const [runLockdown, busy] = useAction(async () => {
    const result = await call("security.lockdown", { stopAgents, lockApp: canLock && lockApp });
    onClose();
    if (result.failed.length > 0) {
      push("error", t("security.lockdown.done"), t("security.lockdown.partial"));
    } else if (result.stoppedAgents > 0) {
      push("info", t("security.lockdown.done"), t.count("security.lockdown.doneStopped", result.stoppedAgents));
    } else {
      push("info", t("security.lockdown.done"), t("security.lockdown.doneBody"));
    }
  });

  return (
    <Modal
      title={t("security.lockdown.confirmTitle")}
      icon={ShieldAlert}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button variant="danger" icon={ShieldAlert} busy={busy} onClick={() => void runLockdown()} autoFocus>
            {t("security.lockdown.confirm")}
          </Button>
        </>
      }
    >
      <Notice tone="bad" icon={ShieldAlert}>
        {t("security.lockdown.confirmBody")}
      </Notice>
      <div className="vstack" style={{ gap: 10 }}>
        <Toggle
          checked={stopAgents}
          onChange={setStopAgents}
          label={
            <span>
              {t("security.lockdown.stopAgents")}
              {liveCount > 0 ? <span className="faint"> — {t.count("security.lockdown.stopAgentsCount", liveCount)}</span> : null}
            </span>
          }
        />
        {canLock && (
          <Toggle checked={lockApp} onChange={setLockApp} label={t("security.lockdown.lockApp")} />
        )}
      </div>
    </Modal>
  );
}
