// Viby's reminders: what one holds, reading a time out of words, and when its next alert is due.
// Node-free, so the planner's checks, the scheduler, the window and the tests share it.

import { parseClockTime } from "./orchestrator-actions.js";
import { cutText } from "./text.js";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const MAX_REMINDERS = 200;
export const REMINDER_TEXT_LIMIT = 300;
/** The furthest ahead of its time a reminder can alert, in minutes. */
export const MAX_LEAD_MINUTES = 30 * 24 * 60;
const MAX_LEADS = 6;
/** An alert this far behind its time was missed (VibeForge was closed, the computer asleep), and says so. */
const LATE_MS = 2 * MINUTE;

/** The alert a reminder is showing now, until the person answers it. */
export interface ReminderAlert {
  at: string;
  /** How many minutes ahead of the time it was meant for. 0 is the time itself; null is a snooze ending. */
  lead: number | null;
  /** It should have shown earlier, while VibeForge couldn't show it. */
  late?: boolean;
}

export interface VibyReminder {
  id: string;
  text: string;
  /** The time itself. */
  due: string;
  /** Minutes ahead of `due` to alert at, most first. Always ends with 0. */
  leads: number[];
  /** The leads already alerted, or already past when the reminder was made. */
  fired: number[];
  askedAt: string;
  /** What the person said that asked for it. */
  asked?: string;
  workspaceId?: string;
  threadId?: string;
  alert?: ReminderAlert;
  snoozedUntil?: string;
  doneAt?: string;
}

// ------------------------------------------------------------------ reading durations and times

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  fifteen: 15,
  twenty: 20,
  thirty: 30,
  forty: 40,
  "forty-five": 45,
  sixty: 60,
  ninety: 90,
};

const UNIT = /(?:(\d+(?:\.\d+)?)\s*|\b([a-z]+(?:-[a-z]+)?)\s+)(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w)(?![a-z])/g;

function unitMs(unit: string): number {
  if (unit.startsWith("s")) return SECOND;
  if (unit.startsWith("m")) return MINUTE;
  if (unit.startsWith("h")) return HOUR;
  if (unit.startsWith("d")) return DAY;
  return 7 * DAY;
}

/** "20 minutes", "1h30m", "half an hour", "an hour and a half", in milliseconds; null when it isn't only a duration. */
export function parseDuration(raw: string): number | null {
  const text = raw
    .trim()
    .toLowerCase()
    .replace(/\b(?:an|one)\s+hour\s+and\s+a\s+half\b/g, "90 minutes")
    .replace(/\bhalf\s+an?\s+hour\b/g, "30 minutes")
    .replace(/\ba\s+couple(?:\s+of)?\b/g, "2");
  let total = 0;
  let found = false;
  let unknown = false;
  const rest = text.replace(UNIT, (_match, digits: string | undefined, word: string | undefined, unit: string) => {
    const value = digits === undefined ? NUMBER_WORDS[word ?? ""] : Number(digits);
    if (value === undefined) unknown = true;
    else total += value * unitMs(unit);
    found = true;
    return " ";
  });
  if (!found || unknown || rest.replace(/\band\b/g, "").replace(/[\s,]+/g, "")) return null;
  return Math.round(total);
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const PART_HOURS: Record<string, number> = { morning: 9, afternoon: 15, evening: 19, night: 21 };
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})(?:[t ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(z|[+-]\d{2}:?\d{2})?)?$/i;
const ISO_DATE_CLOCK = /^(\d{4})-(\d{2})-(\d{2})\s+(?:(?:at|until|till|'?til|by)\s+)?(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|noon|midnight)$/i;
const CLOCK =
  /(?:^|\s)(?:(?:at|until|till|'?til|by|through|thru)\s+)?(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}|noon|midnight)(?![a-z0-9])|(?:^|\s)(?:at|until|till|'?til|by)\s+(\d{1,2})(?![\d:a-z])/;
const EXPLICIT_OFFSET = /\s+(?:utc|gmt)(?:\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?)?$/i;

function parseOffsetSuffix(text: string): { body: string; offsetMinutes: number | null } {
  const clean = text.replace(/\s+local(?:\s+time)?$/i, "").trim();
  const match = EXPLICIT_OFFSET.exec(clean);
  if (!match) return { body: clean, offsetMinutes: null };
  const sign = match[1];
  if (!sign) return { body: clean.slice(0, match.index).trim(), offsetMinutes: 0 };
  const hours = Number(match[2]);
  const mins = Number(match[3] ?? 0);
  if (hours > 14 || mins > 59) return { body: clean, offsetMinutes: null };
  const total = hours * 60 + mins;
  return { body: clean.slice(0, match.index).trim(), offsetMinutes: sign === "-" ? -total : total };
}

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}:${mm}`;
}

function isoTime(text: string): Date | null {
  const match = ISO_TIME.exec(text);
  if (!match) return null;
  const [, year, month, day, hour, minute, second, zone] = match;
  // A day with no time is that morning, not midnight.
  const parts = [Number(year), Number(month) - 1, Number(day), hour === undefined ? 9 : Number(hour), Number(minute ?? 0), Number(second ?? 0)] as const;
  if (parts[3] > 23 || parts[4] > 59 || parts[5] > 59) return null;
  // Checked as a calendar date first: JavaScript turns 30 February into March without a word.
  const utc = new Date(Date.UTC(...parts));
  if (utc.getUTCMonth() !== parts[1] || utc.getUTCDate() !== parts[2]) return null;
  if (!zone) return new Date(...parts);
  if (zone.toLowerCase() === "z") return utc;
  const digits = zone.slice(1).replace(":", "");
  const offset = (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2))) * MINUTE;
  return new Date(utc.getTime() - (zone.startsWith("-") ? -offset : offset));
}

/**
 * The moment some words name, read in this computer's time zone (or an explicit UTC/GMT offset):
 * an ISO time (with or without a zone), "in 40 minutes", "at 5pm", "until 8pm", "tomorrow at 9am",
 * "friday evening". Null when the words don't say, or could mean two times ("tomorrow at 5").
 * One already past comes back as it is, so the caller can say so.
 */
export function parseReminderTime(raw: string, now: Date): Date | null {
  const trimmed = raw.trim().toLowerCase().replace(/[.!]+$/, (_end, at: number, all: string) => (/[ap]\.m$/.test(all.slice(0, at)) ? "." : ""));
  if (!trimmed) return null;
  const { body: withoutZone, offsetMinutes } = parseOffsetSuffix(trimmed);
  const isoCandidate = offsetMinutes !== null && ISO_TIME.test(withoutZone) && !/(?:z|[+-]\d{2}:?\d{2})$/i.test(withoutZone)
    ? `${withoutZone}${formatOffset(offsetMinutes)}`
    : withoutZone;
  const iso = isoTime(isoCandidate);
  if (iso) return iso;
  const dateClock = ISO_DATE_CLOCK.exec(withoutZone);
  if (dateClock) {
    const parsedClock = parseClockTime(dateClock[4]);
    if (!parsedClock) return null;
    const hh = String(parsedClock.hour).padStart(2, "0");
    const mm = String(parsedClock.minute).padStart(2, "0");
    const stamp = `${dateClock[1]}-${dateClock[2]}-${dateClock[3]}T${hh}:${mm}${offsetMinutes !== null ? formatOffset(offsetMinutes) : ""}`;
    return isoTime(stamp);
  }
  const text = withoutZone;
  const span = /^in\s+(.+)$/.exec(text)?.[1] ?? /^(.+?)\s+from\s+now$/.exec(text)?.[1];
  if (span) {
    const ms = parseDuration(span);
    return ms === null ? null : new Date(now.getTime() + ms);
  }

  const clockMatch = CLOCK.exec(text);
  const clockText = clockMatch?.[1] ?? clockMatch?.[2];
  const clock = clockText ? parseClockTime(clockText) : null;
  if (clockText && !clock) return null;
  const stripped = clockMatch ? text.replace(clockMatch[0], " ") : text;
  let rest = stripped
    .replace(clockMatch ? /\b(?:on|this|the|in|until|till|'?til|by|through|thru)\b/g : /\b(?:on|this|the|in)\b/g, " ")
    .replace(/[\s,]+/g, " ")
    .trim();
  // Leading cutoff preposition before a named day/part ("until tomorrow", "until tonight").
  if (!clockMatch) rest = rest.replace(/^(?:until|till|'?til|by|through|thru)\s+/, "").trim();
  let part = "";
  if (rest === "tonight") {
    rest = "today";
    part = "night";
  } else {
    const named = /(?:^|\s)(morning|afternoon|evening|night)$/.exec(rest);
    if (named) {
      part = named[1];
      rest = rest.slice(0, named.index).trim();
    }
  }
  const anyDay = rest === "";
  // When an explicit numeric offset was given ("8pm UTC+8"), evaluate calendar date/time in that zone.
  const ref = offsetMinutes !== null ? new Date(now.getTime() + offsetMinutes * MINUTE) : now;
  const refYear = offsetMinutes !== null ? ref.getUTCFullYear() : ref.getFullYear();
  const refMonth = offsetMinutes !== null ? ref.getUTCMonth() : ref.getMonth();
  const refDate = offsetMinutes !== null ? ref.getUTCDate() : ref.getDate();
  const refDay = offsetMinutes !== null ? ref.getUTCDay() : ref.getDay();

  let ahead = 0;
  let weekday = false;
  if (rest === "tomorrow") ahead = 1;
  else if (rest === "day after tomorrow") ahead = 2;
  else if (!anyDay && rest !== "today") {
    const wanted = WEEKDAYS.findIndex((name) => name === rest || name.slice(0, 3) === rest);
    if (wanted < 0) return null;
    weekday = true;
    ahead = (wanted - refDay + 7) % 7;
  }
  if (!clock && !part && (anyDay || rest === "today")) return null;

  const at = (days: number, hour: number, minute: number) =>
    offsetMinutes !== null
      ? new Date(Date.UTC(refYear, refMonth, refDate + days, hour, minute) - offsetMinutes * MINUTE)
      : new Date(refYear, refMonth, refDate + days, hour, minute);
  let hour = clock?.hour ?? PART_HOURS[part] ?? 9;
  const minute = clock?.minute ?? 0;
  // "at 5" and "5:30" say neither morning nor evening.
  const open = Boolean(clock && clockText && !/[apn]/.test(clockText) && !/^0\d/.test(clockText) && hour >= 1 && hour <= 11);
  if (open && part) {
    if (part !== "morning") hour += 12;
  } else if (open) {
    if (!anyDay && rest !== "today") return null;
    const soonest = [at(0, hour, minute), at(0, hour + 12, minute)].find((time) => time > now);
    return soonest ?? (anyDay ? at(1, hour, minute) : at(0, hour + 12, minute));
  }
  const time = at(ahead, hour, minute);
  if (time > now) return time;
  if (weekday) return at(ahead + 7, hour, minute);
  // Midnight belongs to the end of the day it is said on; any other time gone by today is tomorrow's.
  return anyDay || clockText === "midnight" ? at(ahead + 1, hour, minute) : time;
}

/**
 * Parses a watch cutoff time ("until 8pm", "8pm", "20:00", "for 4 hours", "in 3 hours",
 * "tomorrow at 7am", or an ISO timestamp with or without timezone). Returns null when unreadable.
 */
export function parseWatchUntil(raw: string, now: Date): Date | null {
  const direct = parseReminderTime(raw, now);
  if (direct) return direct;
  const trimmed = raw.trim().replace(/[.!]+$/, "");
  if (!trimmed) return null;
  const durationText = trimmed.replace(/^for\s+/i, "");
  const ms = parseDuration(durationText);
  return ms !== null && ms > 0 ? new Date(now.getTime() + ms) : null;
}

/** Distinguishes an unparseable schedule string from a parsed timestamp that is already in the past. */
export function describeScheduleIssue(raw: string | undefined, now: number, kind: "watch" | "reminder"): "unreadable" | "past" | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  const due = kind === "watch" ? parseWatchUntil(text, new Date(now)) : parseReminderTime(text, new Date(now));
  if (!due) return "unreadable";
  return due.getTime() <= now ? "past" : null;
}

/**
 * The `before` of a reminder step's options ("before=2h,1h"), as minutes, most first and always
 * ending with the time itself. Null when it is there and can't be read.
 */
export function parseLeads(options: string | undefined): number[] | null {
  const text = (options ?? "").trim();
  let list = /(?:^|[\s,;{"'])before["']?\s*[=:]\s*(.*)$/is.exec(text)?.[1];
  if (list === undefined) return [0];
  // Up to the next option, as the list itself is written with commas.
  list = list.replace(/[,;]\s*["']?[a-z][a-z-]*["']?\s*[=:].*$/is, "").replace(/["'[\]{}]/g, "");
  const leads = new Set<number>([0]);
  for (const part of list.split(/[,;]|\band\b/i)) {
    const item = part.trim();
    if (!item) continue;
    const minutes = /^\d+$/.test(item) ? Number(item) : (parseDuration(item) ?? Number.NaN) / MINUTE;
    if (!Number.isFinite(minutes) || minutes < 0 || minutes > MAX_LEAD_MINUTES) return null;
    leads.add(Math.round(minutes));
  }
  // Too many: the ones nearest the time are kept.
  return [...leads].sort((a, b) => a - b).slice(0, MAX_LEADS).reverse();
}

/** Words that make a request more than one reminder at one plain time: those go to the planner. */
const NOT_PLAIN = /\b(?:every|each|daily|weekly|until|unless|before|after|when|whenever|once|if)\b/i;

/** "remind me in 20 minutes to check the build", either way round. Null when it needs the planner. */
export function parseRemindMe(text: string, now: Date): { text: string; due: Date } | null {
  const body = /^(?:please\s+)?remind\s+me\s+(.+)$/is.exec(text.trim())?.[1].replace(/[.!\s]+$/, "");
  if (!body || body.includes("\n") || NOT_PLAIN.test(body)) return null;
  const made = (what: string, due: Date | null) => {
    const clean = what.trim();
    return due && due > now && clean ? { text: cutText(clean, REMINDER_TEXT_LIMIT), due } : null;
  };
  if (!/^(?:to|about|that)\s/i.test(body)) {
    const split = /^(.+?)\s+(?:to|about|that)\s+(.+)$/i.exec(body);
    return split ? made(split[2], parseReminderTime(split[1], now)) : null;
  }
  const what = body.replace(/^(?:to|about|that)\s+/i, "");
  // The longest ending that reads as a time, so "tomorrow at 9am" isn't cut to "at 9am".
  for (const mark of what.matchAll(/\s(?=(?:in|at|on|today|tonight|tomorrow|this)\b)/gi)) {
    const due = parseReminderTime(what.slice(mark.index), now);
    // One gone by is the planner's to ask about, not read again as a shorter ending.
    if (due) return made(what.slice(0, mark.index), due);
  }
  return null;
}

// ------------------------------------------------------------------ alerts

const alertTime = (reminder: VibyReminder, lead: number) => Date.parse(reminder.due) - lead * MINUTE;

/** The leads already behind us when a reminder is made or moved: they never alert. */
export function passedLeads(due: Date, leads: readonly number[], now: Date): number[] {
  return leads.filter((lead) => lead > 0 && due.getTime() - lead * MINUTE <= now.getTime());
}

/** When this reminder next has something to show, in milliseconds; null when it is done or has shown everything. */
export function nextAlertAt(reminder: VibyReminder): number | null {
  if (reminder.doneAt) return null;
  const times = reminder.leads.filter((lead) => !reminder.fired.includes(lead)).map((lead) => alertTime(reminder, lead));
  if (reminder.snoozedUntil) times.push(Date.parse(reminder.snoozedUntil));
  const known = times.filter((time) => Number.isFinite(time));
  return known.length ? Math.min(...known) : null;
}

/**
 * The reminder with the alert it should show now, or null when none is due. Several missed while
 * VibeForge was closed are one alert, the latest of them.
 */
export function ring(reminder: VibyReminder, now: Date): VibyReminder | null {
  if (reminder.doneAt) return null;
  const behind = reminder.leads.filter((lead) => !reminder.fired.includes(lead) && alertTime(reminder, lead) <= now.getTime());
  const snoozeOver = Boolean(reminder.snoozedUntil && Date.parse(reminder.snoozedUntil) <= now.getTime());
  if (!behind.length && !snoozeOver) return null;
  const lead = behind.length ? Math.min(...behind) : null;
  const meant = lead === null ? Date.parse(reminder.snoozedUntil ?? "") : alertTime(reminder, lead);
  const late = now.getTime() - meant > LATE_MS;
  const { snoozedUntil, ...rest } = reminder;
  return {
    ...rest,
    ...(snoozedUntil && !snoozeOver ? { snoozedUntil } : {}),
    fired: [...reminder.fired, ...behind],
    alert: { at: now.toISOString(), lead, ...(late ? { late } : {}) },
  };
}

/** Soonest first, with the ones showing an alert ahead of the rest and the done ones last. */
export function sortReminders(list: readonly VibyReminder[]): VibyReminder[] {
  const rank = (item: VibyReminder) => (item.doneAt ? 2 : item.alert ? 0 : 1);
  return [...list].sort((a, b) => rank(a) - rank(b) || Date.parse(a.due) - Date.parse(b.due));
}

/** "1d 3h", "1h 59m", "12m 5s": what is left, in the language's own short units. Nothing left is 0 seconds. */
export function countdown(ms: number, language = "en"): string {
  const left = Math.max(0, Math.floor(ms / SECOND));
  const days = Math.floor(left / 86_400);
  const hours = Math.floor((left % 86_400) / 3600);
  const minutes = Math.floor((left % 3600) / 60);
  const seconds = left % 60;
  const say = (value: number, unit: string) => new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "narrow" }).format(value);
  if (days) return `${say(days, "day")} ${say(hours, "hour")}`;
  if (hours) return `${say(hours, "hour")} ${say(minutes, "minute")}`;
  if (minutes) return `${say(minutes, "minute")} ${say(seconds, "second")}`;
  return say(seconds, "second");
}

// ------------------------------------------------------------------ in words

/** "2026-12-19 15:59" on this computer's clock, as the planner is told a time. */
export function localStamp(value: string | Date): string {
  const date = new Date(value);
  const two = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** "2 hours", "1 hour 30 minutes": a length of time as it is read out, to the nearest minute. */
export function spanInWords(ms: number, language = "en"): string {
  const total = Math.max(0, Math.round(ms / MINUTE));
  const parts: Array<[number, string]> = [
    [Math.floor(total / 1440), "day"],
    [Math.floor((total % 1440) / 60), "hour"],
    [total % 60, "minute"],
  ];
  const said = parts.filter(([value]) => value > 0).slice(0, 2);
  return (said.length ? said : [[0, "minute"] as [number, string]])
    .map(([value, unit]) => new Intl.NumberFormat(language, { style: "unit", unit, unitDisplay: "long" }).format(value))
    .join(" ");
}

/** "yesterday" and "21:14": the day and the time something was asked, for a sentence to put together. */
export function askedWhen(iso: string, language = "en", now = Date.now()): { day: string; time: string } {
  const date = new Date(iso);
  const midnight = (value: Date | number) => new Date(value).setHours(0, 0, 0, 0);
  const back = Math.round((midnight(now) - midnight(date)) / DAY);
  const day =
    back <= 1
      ? new Intl.RelativeTimeFormat(language, { numeric: "auto" }).format(-Math.max(0, back), "day")
      : back < 7
        ? date.toLocaleDateString(language, { weekday: "long" })
        : date.toLocaleDateString(language, { day: "numeric", month: "long" });
  return { day, time: date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" }) };
}

export type ReminderTextKey = "reminder.alert.due" | "reminder.alert.left" | "reminder.alert.past" | "reminder.alert.asked";

/** What an alert says: how long is left and what for, then when the person asked for it. */
export function alertWords(
  reminder: VibyReminder,
  now: Date,
  language: string,
  say: (key: ReminderTextKey, vars: Record<string, string>) => string,
): { head: string; asked: string } {
  const left = Date.parse(reminder.due) - now.getTime();
  const key = left > MINUTE / 2 ? "reminder.alert.left" : left < -LATE_MS ? "reminder.alert.past" : "reminder.alert.due";
  return {
    head: say(key, { text: reminder.text, time: spanInWords(Math.abs(left), language) }),
    asked: say("reminder.alert.asked", askedWhen(reminder.askedAt, language, now.getTime())),
  };
}
