import { Eye } from "lucide-react";
import type { OrchestratorView } from "../../../shared/api.js";
import type { WatchLine, WatchView } from "../../../shared/watch.js";
import { watchTime } from "../../../shared/watch-words.js";
import type { Translator } from "../../i18n/index.js";

/** How many things wait for the person. */
export function waiting(needs: readonly WatchLine[]): number {
  return needs.reduce((sum, need) => sum + need.count, 0);
}

/** The same without what the rail counts already: a question that is left to the person has its card, and a copy is one to review. */
export function waitingBesides({ watch, turns }: OrchestratorView): number {
  if (!watch) return 0;
  const cards = turns.filter(({ note }) => note?.crew?.pending && !note.crew.alone && watch.watched.some((cli) => cli.ptyId === note.ptyId)).length;
  return Math.max(0, waiting(watch.needs.filter(({ ask }) => ask !== "merge" && ask !== "discard")) - cards);
}

/** "Viby is on watch until 07:00 · 2 wait for you", for a tooltip. */
export function watchTip(t: Translator, { until }: WatchView, count: number): string {
  return [t("watch.ui.mark", { time: watchTime(until, Date.now(), t.language) }), count > 0 && t.count("watch.ui.needs", count)].filter(Boolean).join(" · ");
}

/** The small eye on Viby's buttons in the rail. It isn't a span: those are the buttons' labels. */
export function WatchEye({ watch }: { watch: WatchView | undefined }) {
  if (!watch) return null;
  return (
    <i className={`rail-eye${watch.needs.length ? " waiting" : ""}`} aria-hidden>
      <Eye size={11} strokeWidth={2.4} />
    </i>
  );
}
