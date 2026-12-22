import { cutText } from "./text.js";
import type { WatchAsk, WatchEntry, WatchLine, WatchReport, WatchWhat } from "./watch.js";

// What a watch says to the person: one line for each thing that happened, that Viby did or that
// waits for them, and the report at the end. The window, the phone, the notifications and the
// conversation all take it from here, each in the person's language. Pure.

/** Keys of the language files that begin with "watch." (src/ui/i18n). */
export type WatchTextKey = `watch.${string}`;

export interface WatchWords {
  language: string;
  say: (key: WatchTextKey, vars?: Record<string, string | number>) => string;
  /** A sentence of VibeForge's own, such as why something failed: the core has them in English. */
  core: (text: string) => string;
}

type Told = Pick<WatchEntry, "at" | "what" | "ask" | "name" | "detail" | "why" | "since" | "due"> & Partial<Pick<WatchLine, "count">>;

/** What Viby did or would do, said after a colon: "write to Codex · shop: …". The others that can wait for the person have a sentence of their own. */
const STEPS: ReadonlySet<WatchAsk> = new Set(["tell", "answer", "withdraw", "press", "merge", "discard", "start", "other"]);
/** What failed can also be letting two go on past their limit. */
const TRIED: ReadonlySet<WatchAsk> = new Set([...STEPS, "limit"]);
/** Their detail is VibeForge's own words, or the name of the other CLI. */
const OURS: ReadonlySet<WatchWhat> = new Set(["merged"]);

const DETAIL_MOST = 240;

/** "22:40", with the day in front when that isn't the day of `now`. */
export function watchTime(at: number, now: number, language: string): string {
  const sameDay = new Date(at).toDateString() === new Date(now).toDateString();
  return new Date(at).toLocaleString(language, { hour: "2-digit", minute: "2-digit", ...(sameDay ? {} : { weekday: "short" }) });
}

/** In one line, and with nothing in it that would be drawn as Markdown: much of it was written by programs. */
function plain(text: string): string {
  return cutText(text.replace(/\s+/g, " ").trim(), DETAIL_MOST).replace(/\*\*/g, "").replace(/`/g, "'");
}

/** One line of a watch as a sentence. `now` is for telling whether a time was today. */
export function watchLine(line: Told, words: WatchWords, now: number): string {
  const { what, ask, name = "", count = 1 } = line;
  const { say, core, language } = words;
  const detail = plain(OURS.has(what) ? core(line.detail ?? "") : (line.detail ?? ""));
  const why = line.why ? core(line.why) : "";
  const vars = {
    name: name || say("watch.someone"),
    detail,
    why,
    time: watchTime(line.due ?? line.since ?? line.at, now, language),
    until: watchTime(line.at, now, language),
  };
  /** The sentence without what would come after its colon, when there is nothing to say there. */
  const sentence = (key: WatchTextKey) => say(key, vars).replace(/[\s:：]+$/, "").trim();
  const text = (() => {
    if (what === "wants" && ask) {
      if (STEPS.has(ask)) return say("watch.needs.step", { step: sentence(`watch.step.${ask}`) });
      if (ask === "person" && !name) return detail;
      return sentence(`watch.needs.${ask}`);
    }
    if (what === "problem") return ask && TRIED.has(ask) ? say("watch.log.failed", { step: sentence(`watch.step.${ask}`), why }) : sentence("watch.log.problem");
    // Viby's own words for the report.
    if (what === "said") return detail;
    return sentence(`watch.log.${what}`);
  })();
  return count > 1 ? `${text} · ${count}×` : text;
}

/** That it is over, and why, and how much waits for the person: for a notification, and to be said in a call. */
export function watchShort(report: WatchReport, { say }: WatchWords): string {
  return `${say(`watch.over.${report.how}`)} ${report.needs.length ? say("watch.over.needs", { count: report.needs.length }) : say("watch.over.nothing")}`;
}

/** The workspace all of these work in: "Claude Code · shop", "Codex · shop (codex-2)". Empty when it isn't the same one. */
function sharedPlace(names: readonly string[]): string {
  const places = new Set(names.map((name) => / · (.+?)(?: \([\w-]+\))?$/.exec(name)?.[1] ?? ""));
  return places.size === 1 ? [...places][0] : "";
}

/** The report, as Viby gives it in the conversation. Where they all work is said once, not in every line. */
export function watchReportText(report: WatchReport, words: WatchWords): string {
  const { say, language } = words;
  const place = sharedPlace(report.names);
  const short = (text: string) => (place ? text.replaceAll(` · ${place}`, "") : text);
  const part = (key: WatchTextKey, lines: readonly WatchLine[]) => (lines.length ? [say(key), lines.map((line) => `- ${short(watchLine(line, words, report.to))}`).join("\n")] : []);
  const span = { names: short(report.names.join(", ")), place, from: watchTime(report.from, report.to, language), to: watchTime(report.to, report.to, language) };
  return [
    `${say(`watch.over.${report.how}`)} ${say(place ? "watch.over.spanIn" : "watch.over.span", span)}`,
    say("watch.over.goal", { goal: plain(report.goal) }),
    ...(report.needs.length ? part("watch.report.needs", report.needs) : [say("watch.over.nothing")]),
    ...part("watch.report.decided", report.decided),
    ...part("watch.report.happened", report.happened),
    say("watch.report.woken", { count: report.woken }),
  ].join("\n\n");
}
