import cronstrue from "cronstrue";
import type { Schedule } from "../shared/api.js";
import type { Translator } from "./i18n/index.js";

// A routine's schedule in words, in the window's language: intervals from the catalogs, cron
// expressions through cronstrue's own translations, with the clock the language uses.

const CRON_LOCALE: Record<string, string> = { en: "en", de: "de", es: "es", fr: "fr", ja: "ja", pt: "pt_BR", zh: "zh_CN" };

const twentyFourHourCache = new Map<string, boolean>();

/** Whether the language writes times on a 24-hour clock, as Intl formats them. */
function twentyFourHours(language: string): boolean {
  const cached = twentyFourHourCache.get(language);
  if (cached !== undefined) return cached;
  let value = true;
  try {
    value = !new Intl.DateTimeFormat(language, { hour: "numeric" }).resolvedOptions().hour12;
  } catch {
    value = true;
  }
  twentyFourHourCache.set(language, value);
  return value;
}

const JA_DAYS = ["日曜日", "月曜日", "火曜日", "水曜日", "木曜日", "金曜日", "土曜日"];

/**
 * Japanese for the schedules the presets and Viby make: a time on every day, on weekdays, at the
 * weekend, or on given days ("0 9 * * 1-5" → "平日 09:00"). cronstrue's own Japanese reads them as
 * "次において実施09:00、月曜日 から 金曜日 まで", which isn't how anyone says it. Anything else
 * goes to cronstrue as before.
 */
function japaneseSchedule(expr: string): string | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const [minute, hour, dom, month, dow] = parts;
  if (dom !== "*" || month !== "*" || !/^\d{1,2}$/.test(minute) || !/^\d{1,2}$/.test(hour)) return null;
  const m = Number(minute);
  const h = Number(hour);
  if (m > 59 || h > 23) return null;
  const time = `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  const day = (text: string) => {
    const n = Number(text);
    return /^\d$/.test(text) && n <= 7 ? JA_DAYS[n % 7] : null;
  };
  if (dow === "*") return `毎日 ${time}`;
  if (dow === "1-5") return `平日 ${time}`;
  if (dow === "0,6" || dow === "6,0") return `毎週土曜日と日曜日 ${time}`;
  const range = /^(\d)-(\d)$/.exec(dow);
  if (range) {
    const from = day(range[1]);
    const to = day(range[2]);
    return from && to && Number(range[1]) < Number(range[2]) ? `毎週${from}から${to} ${time}` : null;
  }
  const days = dow.split(",").map(day);
  if (days.some((d) => !d)) return null;
  return `毎週${days.join("・")} ${time}`;
}

export function scheduleText(schedule: Schedule, t: Translator, fallback = ""): string {
  if (schedule.kind === "every") {
    const minutes = schedule.minutes;
    if (!(minutes > 0)) return fallback;
    if (minutes % 1440 === 0) return t.count("schedule.everyDays", minutes / 1440);
    if (minutes % 60 === 0) return t.count("schedule.everyHours", minutes / 60);
    return t.count("schedule.everyMinutes", minutes);
  }
  if (t.language === "ja") {
    const said = japaneseSchedule(schedule.expr);
    if (said) return said;
  }
  try {
    return cronstrue.toString(schedule.expr, { locale: CRON_LOCALE[t.language] ?? "en", use24HourTimeFormat: twentyFourHours(t.language), verbose: false });
  } catch {
    return fallback || schedule.expr;
  }
}
