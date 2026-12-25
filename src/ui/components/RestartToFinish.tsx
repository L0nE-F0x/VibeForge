import { RotateCcw } from "lucide-react";
import { useRef, useState } from "react";
import { call, useLive } from "../api.js";
import { useT } from "../i18n/index.js";
import { openHomeOnNextStart, useConfirm } from "../state.js";
import { tipProps } from "./Tooltip.js";
import { Button, Empty } from "./ui.js";

/** How often a restart waiting for CLIs to finish their turn looks again. */
const TURN_POLL_MS = 2000;

/**
 * Restart VibeForge to finish an update (or Go back), asking first while other terminals run.
 * A CLI in the middle of a turn is waited for, so no edit is cut off halfway: the button says how
 * many, and Restart now doesn't wait. After the restart each CLI's session reopens by itself.
 * `own` is the update's terminal.
 */
export function useRestart(own: string | null = null): { restart: () => Promise<void>; waitingFor: number; now: () => void } {
  const t = useT();
  const live = useLive().data ?? [];
  const confirm = useConfirm();
  const [waitingFor, setWaitingFor] = useState(0);
  const busy = useRef(false);
  const skip = useRef(false);
  const restart = async () => {
    if (busy.current) return;
    const others = live.filter((session) => session.ptyId !== own).length;
    if (others > 0) {
      const ok = await confirm({ title: t("updates.restartTitle"), body: t.count("updates.restartBody", others), confirm: t("updates.restart") });
      if (!ok) return;
    }
    busy.current = true;
    skip.current = false;
    try {
      const working = async () => (await call("live.list").catch(() => [])).filter((session) => session.ptyId !== own && session.working).length;
      for (let left = await working(); left > 0 && !skip.current; left = await working()) {
        setWaitingFor(left);
        await new Promise((resolve) => setTimeout(resolve, TURN_POLL_MS));
      }
      setWaitingFor(0);
      openHomeOnNextStart();
      await call("app.restart", { reason: "update" });
    } finally {
      busy.current = false;
    }
  };
  return {
    restart,
    waitingFor,
    now: () => {
      skip.current = true;
    },
  };
}

/** Restart, or while CLIs finish their turn, what it waits for and Restart now. */
export function RestartButton({ restart }: { restart: ReturnType<typeof useRestart> }) {
  const t = useT();
  if (!restart.waitingFor)
    return (
      <Button variant="primary" icon={RotateCcw} onClick={() => void restart.restart()}>
        {t("updates.restart")}
      </Button>
    );
  return (
    <>
      <span className="faint" {...tipProps(t("updates.waitingBody"))}>
        <span className="spinner" /> {t.count("updates.waiting", restart.waitingFor)}
      </span>
      <Button variant="primary" icon={RotateCcw} onClick={restart.now}>
        {t("updates.restartNow")}
      </Button>
    </>
  );
}

/**
 * In place of a view that can't load because an update replaced VibeForge's files under this
 * window: the new version is on disk, and a restart starts it.
 */
export function RestartToFinish() {
  const t = useT();
  const restart = useRestart();
  return (
    <Empty icon={RotateCcw} title={t("updates.finishTitle")} actions={<RestartButton restart={restart} />}>
      {t("updates.finishBody")}
    </Empty>
  );
}
