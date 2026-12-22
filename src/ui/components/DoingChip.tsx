import { Hourglass } from "lucide-react";
import { VIBY, type Said } from "../../shared/waits.js";
import { useLive, useNow } from "../api.js";
import { doingText } from "../doing-text.js";
import { useT } from "../i18n/index.js";
import { useShownText } from "../privacy.js";
import { routeForMark, useNav, type Route } from "../state.js";
import { tipProps } from "./Tooltip.js";

/**
 * Whose answer a CLI waits for, who waits for its answer, what it left running, or that nothing
 * comes of its turn. Where a question has another end, a click goes there.
 */
export function DoingChip({ said }: { said: Said }) {
  const t = useT();
  const { go } = useNav();
  const now = useNow(20_000);
  // Streamer Mode: what a CLI wrote is masked here as everywhere.
  const shownText = useShownText();
  const live = useLive().data;
  const wait = "wait" in said ? said.wait : null;
  const other = wait && live?.find((session) => session.ptyId === wait.at);
  const route: Route | null = wait?.at === VIBY ? { view: "orchestrator" } : other ? routeForMark({ ...other, attention: "waiting" }, true) : null;
  const text = doingText(t, said, now);
  // The words again: a narrow header cuts them off.
  const tip = `${text} · ${said.kind === "waitsFor" || said.kind === "waitedOnBy" ? shownText(said.wait.began) : t(`doing.${said.kind}Tip`)}`;
  const className = `chip pane-doing${said.kind === "ring" ? " is-ring" : ""}`;
  const says = (
    <>
      <Hourglass size={11} />
      <span className="truncate">{text}</span>
    </>
  );
  return route ? (
    <button type="button" className={className} onClick={() => go(route)} {...tipProps(tip)}>
      {says}
    </button>
  ) : (
    <span className={className} {...tipProps(tip)}>
      {says}
    </span>
  );
}
