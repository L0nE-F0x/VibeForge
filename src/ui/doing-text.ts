import { shortAgo } from "../shared/text.js";
import type { Said } from "../shared/waits.js";
import type { Translator } from "./i18n/index.js";

// What a coding CLI is doing, in the few words that fit beside its name: in its pane, on Home and
// in Viby's list. The phone page says the same (doingText in companion/js/words.js).

export function doingText(t: Translator, said: Said | null, now: number): string {
  if (!said) return "";
  const time = (since: number) => shortAgo(new Date(since).toISOString(), now, t.language);
  switch (said.kind) {
    case "ring":
      return t("doing.ring", { name: said.wait.name, last: said.last });
    case "background":
      return t.count("doing.background", said.count);
    case "stuck":
      return t("doing.stuck", { time: time(said.since) });
    default: {
      const { name, since } = said.wait;
      const text = t(said.kind === "waitsFor" ? "doing.waitsFor" : "doing.waitedOnBy", { name });
      return now - since < 60_000 ? text : `${text} · ${time(since)}`;
    }
  }
}
