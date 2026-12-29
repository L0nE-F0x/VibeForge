// Pure parsing, normalization, and safety checks for Viby's full-app orchestrator steps:
// agents, routines (including schedule parsing), tasks, skills, workspaces, chats, runs, and talk.
// No Node imports here so the main process, desktop plan card, and phone view share identical logic.

import type { AgentTier, Schedule, TaskStatus } from "../core/types.js";

const squash = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");

// ------------------------------------------------------------------ options parsing

export interface ParsedOptions {
  raw: Map<string, string>;
  has(key: string): boolean;
  str(key: string): string | undefined;
  bool(key: string): boolean | undefined;
  num(key: string): number | undefined;
}

export function parseBoolWord(raw: string | undefined): boolean | null {
  const clean = (raw ?? "").trim().toLowerCase().replace(/[.!]+$/, "");
  if (/^(?:on|true|yes|1|enable|enabled)$/.test(clean)) return true;
  if (/^(?:off|false|no|0|disable|disabled)$/.test(clean)) return false;
  return null;
}

/**
 * Parses an `options` string into normalized key/value entries. Accepts comma- or semicolon-separated
 * `key=value` pairs (e.g. `"notify=false, shareCheckout=true, tier=strong"`), bare flags (`"isolated"`),
 * or a JSON object string (`'{"notify":false}'`). Keys are compared case/punctuation-insensitively.
 */
export function parseOptions(text: string | undefined): ParsedOptions {
  const raw = new Map<string, string>();
  const trimmed = (text ?? "").trim();
  if (trimmed) {
    let parsedJson = false;
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const obj = JSON.parse(trimmed) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
            const key = squash(k);
            if (!key || v === undefined || v === null) continue;
            raw.set(key, String(v).trim());
          }
          parsedJson = true;
        }
      } catch {
        parsedJson = false;
      }
    }
    if (!parsedJson) {
      for (const part of trimmed.split(/[;,\n]+/)) {
        const item = part.trim();
        if (!item) continue;
        const sep = item.search(/[=:]/);
        if (sep > 0) {
          const key = squash(item.slice(0, sep));
          const val = item
            .slice(sep + 1)
            .trim()
            .replace(/^["']|["']$/g, "");
          if (key) raw.set(key, val);
        } else {
          const key = squash(item);
          if (key) raw.set(key, "true");
        }
      }
    }
  }
  return {
    raw,
    has: (key: string) => raw.has(squash(key)),
    str: (key: string) => raw.get(squash(key)),
    bool: (key: string) => {
      const value = raw.get(squash(key));
      if (value === undefined) return undefined;
      const parsed = parseBoolWord(value);
      return parsed === null ? undefined : parsed;
    },
    num: (key: string) => {
      const value = raw.get(squash(key));
      if (value === undefined || !value.trim()) return undefined;
      const n = Number(value.trim());
      return Number.isFinite(n) ? n : undefined;
    },
  };
}

export function isClearWord(value: string | undefined): boolean {
  return /^(?:none|clear|empty|default|reset|auto|off)$/i.test((value ?? "").trim());
}

// ------------------------------------------------------------------ routine schedule parsing

const MIN_INTERVAL_MINUTES = 5;
const MAX_INTERVAL_MINUTES = 7 * 24 * 60;

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DAYS_SHORT: Record<string, number> = {
  sun: 0,
  sunday: 0,
  sundays: 0,
  mon: 1,
  monday: 1,
  mondays: 1,
  tue: 2,
  tues: 2,
  tuesday: 2,
  tuesdays: 2,
  wed: 3,
  wednesday: 3,
  wednesdays: 3,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  thursdays: 4,
  fri: 5,
  friday: 5,
  fridays: 5,
  sat: 6,
  saturday: 6,
  saturdays: 6,
};

function parseCronAtom(atom: string, min: number, max: number, names?: Record<string, number>): number | null {
  const lower = atom.toLowerCase();
  if (names && lower in names) return names[lower];
  if (!/^\d+$/.test(lower)) return null;
  const num = Number(lower);
  return num >= min && num <= max ? num : null;
}

function isCronFieldValid(field: string, min: number, max: number, names?: Record<string, number>): boolean {
  if (!field) return false;
  for (const part of field.split(",")) {
    if (!part) return false;
    const pieces = part.split("/");
    if (pieces.length > 2) return false;
    const [range, stepRaw] = pieces;
    if (stepRaw !== undefined) {
      if (!/^\d+$/.test(stepRaw)) return false;
      const step = Number(stepRaw);
      if (step < 1 || step > max - min + 1) return false;
    }
    if (range === "*") continue;
    if (range.includes("-")) {
      const bounds = range.split("-");
      if (bounds.length !== 2) return false;
      const a = parseCronAtom(bounds[0], min, max, names);
      const b = parseCronAtom(bounds[1], min, max, names);
      if (a === null || b === null || a > b) return false;
      continue;
    }
    if (parseCronAtom(range, min, max, names) === null) return false;
  }
  return true;
}

/** Pure 5-field cron validator (minute hour day-of-month month day-of-week). */
export function isCronExprValid(expr: string): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  const [min, hour, dom, month, dow] = fields;
  const dowNames: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };
  return (
    isCronFieldValid(min, 0, 59) &&
    isCronFieldValid(hour, 0, 23) &&
    isCronFieldValid(dom, 1, 31) &&
    isCronFieldValid(month, 1, 12, MONTHS) &&
    isCronFieldValid(dow, 0, 7, dowNames)
  );
}

export function parseClockTime(raw: string): { hour: number; minute: number } | null {
  const text = raw.trim().toLowerCase();
  if (text === "midnight") return { hour: 0, minute: 0 };
  if (text === "noon") return { hour: 12, minute: 0 };
  const ampm = /^(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)$/.exec(text);
  if (ampm) {
    const h = Number(ampm[1]);
    const m = ampm[2] ? Number(ampm[2]) : 0;
    const pm = ampm[3].startsWith("p");
    if (h < 1 || h > 12 || m < 0 || m > 59) return null;
    const hour = pm ? (h === 12 ? 12 : h + 12) : h === 12 ? 0 : h;
    return { hour, minute: m };
  }
  const h24 = /^(\d{1,2}):(\d{2})$/.exec(text);
  if (h24) {
    const hour = Number(h24[1]);
    const minute = Number(h24[2]);
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
    return { hour, minute };
  }
  const bare = /^(\d{1,2})$/.exec(text);
  if (bare) {
    const hour = Number(bare[1]);
    if (hour >= 0 && hour <= 23) return { hour, minute: 0 };
  }
  return null;
}

function parseDowPhrase(phrase: string): string | null {
  const clean = phrase
    .trim()
    .toLowerCase()
    .replace(/^(?:every|on|each)\s+/, "")
    .trim();
  if (!clean || /^(?:day|daily|morning|evening|night)$/.test(clean)) return "*";
  if (/^(?:weekday|weekdays|workday|workdays|mon\s*(?:-|to|through)\s*fri|monday\s*(?:-|to|through)\s*friday)$/.test(clean)) {
    return "1-5";
  }
  if (/^(?:weekend|weekends|sat\s*(?:and|&|,)\s*sun|saturday\s*(?:and|&|,)\s*sunday)$/.test(clean)) {
    return "0,6";
  }
  const range = /^([a-z]+)\s*(?:-|to|through)\s*([a-z]+)$/.exec(clean);
  if (range && range[1] in DAYS_SHORT && range[2] in DAYS_SHORT) {
    const a = DAYS_SHORT[range[1]];
    const b = DAYS_SHORT[range[2]];
    if (a <= b) return `${a}-${b}`;
  }
  const tokens = clean
    .replace(/\band\b/g, ",")
    .split(/[\s,&]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  if (tokens.length > 0 && tokens.every((tok) => tok in DAYS_SHORT)) {
    const nums = [...new Set(tokens.map((tok) => DAYS_SHORT[tok]))].sort((a, b) => a - b);
    return nums.join(",");
  }
  return null;
}

/**
 * "every evening at 7", "at 9 every night": an hour from 1 to 11 said without am/pm, beside an
 * evening or a night, is after noon, whichever comes first.
 */
function eveningHour(hour: number, days: string, clock: string): number {
  return /\b(?:evening|night)\b/.test(days) && !/[ap]\.?m\.?/i.test(clock) && hour >= 1 && hour <= 11 ? hour + 12 : hour;
}

/**
 * Turns a 5-field cron expression, an interval ("every 30 minutes", "2h", "60"), or a spoken
 * schedule phrase ("weekdays at 9am", "daily at 18:00", "every Monday at 10am") into VibeForge's
 * `Schedule`, or null when invalid or unclear.
 */
export function parseRoutineSchedule(raw: string | undefined): Schedule | null {
  const trimmed = (raw ?? "").trim().replace(/[.!]+$/, "").trim();
  if (!trimmed) return null;

  // 1. Direct 5-field cron expression
  const normalizedCron = trimmed.replace(/\s+/g, " ");
  if (normalizedCron.split(" ").length === 5 && isCronExprValid(normalizedCron)) {
    return { kind: "cron", expr: normalizedCron };
  }

  const lower = trimmed.toLowerCase().replace(/\s+/g, " ");

  // 2. Simple interval shortcuts ("every 30 minutes", "every 2 hours", "30m", "2h", "60")
  if (/^(?:hourly|every hour|once an hour)$/.test(lower)) {
    return { kind: "cron", expr: "0 * * * *" };
  }
  if (/^(?:daily|every day|once a day)$/.test(lower)) {
    return { kind: "every", minutes: 1440 };
  }
  if (/^(?:weekdays?|every weekday)$/.test(lower)) {
    return { kind: "cron", expr: "0 9 * * 1-5" };
  }
  if (/^(?:weekends?|every weekend)$/.test(lower)) {
    return { kind: "cron", expr: "0 10 * * 0,6" };
  }
  if (/^(?:weekly|every week|once a week)$/.test(lower)) {
    return { kind: "cron", expr: "0 9 * * 1" };
  }

  const intervalMatch = /^(?:every\s+)?(\d+(?:\.\d+)?)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)$/.exec(lower);
  if (intervalMatch) {
    const amount = Number(intervalMatch[1]);
    const unit = intervalMatch[2];
    const mult = unit.startsWith("d") ? 1440 : unit.startsWith("h") ? 60 : 1;
    const minutes = Math.round(amount * mult);
    if (Number.isInteger(minutes) && minutes >= MIN_INTERVAL_MINUTES && minutes <= MAX_INTERVAL_MINUTES) {
      return { kind: "every", minutes };
    }
    return null;
  }

  // Bare integer minutes (e.g. "30" or "every:30")
  const bareMinutes = /^(?:every\s*[:=]\s*)?(\d+)$/.exec(lower);
  if (bareMinutes) {
    const minutes = Number(bareMinutes[1]);
    if (minutes >= MIN_INTERVAL_MINUTES && minutes <= MAX_INTERVAL_MINUTES) {
      return { kind: "every", minutes };
    }
    return null;
  }

  // 3. Natural day + clock time ("weekdays at 9am", "every Monday at 10:30", "daily at 6pm", "at 9am weekdays")
  const atSplit = /^(.*?)\s+at\s+([0-9:a-z.\s]+)$/.exec(lower);
  if (atSplit) {
    const left = atSplit[1].trim();
    const right = atSplit[2].trim();
    const clock = parseClockTime(right);
    if (clock) {
      const dow = parseDowPhrase(left);
      if (dow) {
        return { kind: "cron", expr: `${clock.minute} ${eveningHour(clock.hour, left, right)} * * ${dow}` };
      }
    }
  }

  const leadingAt = /^at\s+(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)?|midnight|noon)(?:\s+(.*))?$/.exec(lower);
  if (leadingAt) {
    const clock = parseClockTime(leadingAt[1]);
    if (clock) {
      const dow = parseDowPhrase(leadingAt[2] ?? "");
      if (dow) return { kind: "cron", expr: `${clock.minute} ${eveningHour(clock.hour, leadingAt[2] ?? "", leadingAt[1])} * * ${dow}` };
    }
  }

  // Compact "<time> <day>" ("9am weekdays", "18:00 daily")
  const timeFirst = /^(\d{1,2}(?::\d{2})?\s*(?:a\.?m\.?|p\.?m\.?)|\d{1,2}:\d{2}|midnight|noon)\s+(.+)$/.exec(lower);
  if (timeFirst) {
    const clock = parseClockTime(timeFirst[1]);
    const dow = parseDowPhrase(timeFirst[2]);
    if (clock && dow) return { kind: "cron", expr: `${clock.minute} ${eveningHour(clock.hour, timeFirst[2], timeFirst[1])} * * ${dow}` };
  }

  // Named day(s) with no time -> default 9:00
  const onlyDay = parseDowPhrase(lower);
  if (onlyDay && onlyDay !== "*") {
    return { kind: "cron", expr: `0 9 * * ${onlyDay}` };
  }

  return null;
}

export function formatScheduleBrief(schedule: Schedule): string {
  if (schedule.kind === "cron") return schedule.expr;
  if (schedule.minutes % 1440 === 0) {
    const d = schedule.minutes / 1440;
    return d === 1 ? "every day" : `every ${d} days`;
  }
  if (schedule.minutes % 60 === 0) {
    const h = schedule.minutes / 60;
    return h === 1 ? "every hour" : `every ${h} hours`;
  }
  return `every ${schedule.minutes} minutes`;
}

// ------------------------------------------------------------------ domain types & normalizers

export type AgentAction =
  | "create"
  | "edit"
  | "delete"
  | "add-folder"
  | "remove-folder"
  | "add-skill"
  | "remove-skill"
  | "memory-set"
  | "memory-append"
  | "memory-clear"
  | "drop-proposal"
  | "keep-proposal";
export type RoutineStepAction = "create" | "edit" | "delete" | "run" | "run-now" | "enable" | "disable" | "cancel-wait" | "apply" | "discard";
export type TaskStepAction = "create" | "create-run" | "edit" | "delete" | "run" | "run-now" | "continue" | "stop" | "status" | "cancel-wait" | "queue-on-deps" | "cancel-queue" | "apply" | "discard" | "handoff" | "say";
export type SkillAction = "create" | "edit" | "delete" | "attach" | "detach" | "set-agents";
export type WorkspaceAction =
  | "create"
  | "rename"
  | "remove"
  | "move"
  | "copy-setup"
  | "mute"
  | "unmute"
  | "select"
  | "open-branch"
  | "category-create"
  | "category-rename"
  | "category-move"
  | "category-delete"
  | "category-assign"
  | "category-unassign";
export type ChatAction = "create" | "send" | "continue" | "stop" | "rename" | "set-engine" | "delete";
export type RunAction = "continue" | "stop" | "mark-reviewed" | "mark-unreviewed" | "mark-all-reviewed" | "handoff" | "copy-markdown" | "tidy" | "restore";
export type TalkAction =
  | "review"
  | "send-draft"
  | "stop"
  | "start-tasks"
  | "answer"
  | "edit"
  | "go-on"
  | "withdraw"
  | "person"
  | "auto-reply"
  | "stop-auto-reply"
  | "draft"
  | "dismiss";

/** The talk actions that name a message rather than a CLI. */
export const MESSAGE_ACTIONS: readonly TalkAction[] = ["answer", "edit", "go-on", "withdraw", "draft", "dismiss"];

/** Talk actions that accept single, multi-session (`agents`), workspace-scoped, or `"all"` targeting. */
export const SESSION_BULK_TALK_ACTIONS: readonly TalkAction[] = ["auto-reply", "stop-auto-reply", "stop"];
export type WatchStepAction = "start" | "change" | "stop";
export type MemoryStepAction = "append" | "set" | "clear";
export type ReminderStepAction = "create" | "edit" | "snooze" | "done" | "delete";

export function normalizeReminderAction(rawAction: string | undefined, hasTarget: boolean): ReminderStepAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return hasTarget ? "edit" : "create";
  if (/^(?:create|add|new|set|remind|schedule)$/.test(key)) return "create";
  if (/^(?:edit|change|update|move|reschedule|rename)$/.test(key)) return "edit";
  if (/^(?:snooze|later|postpone|delay)$/.test(key)) return "snooze";
  if (/^(?:done|complete|finish|finished|dismiss|cancel|stop)$/.test(key)) return "done";
  if (/^(?:delete|remove)$/.test(key)) return "delete";
  return null;
}

export function normalizeMemoryAction(rawAction: string | undefined, hasPrompt: boolean): MemoryStepAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return hasPrompt ? "append" : null;
  if (/^(?:append|add|remember|note|save|memoryappend|appendmemory)$/.test(key)) return hasPrompt ? "append" : null;
  if (/^(?:set|write|replace|overwrite|memoryset|setmemory)$/.test(key)) return "set";
  if (/^(?:clear|wipe|forget|reset|empty|memoryclear|clearmemory)$/.test(key)) return "clear";
  return null;
}

/**
 * Parses `verify` step options (`retries=0..3`, `timeout=10..300` seconds).
 */
export function parseVerifyOptions(options: string | undefined): { retries: number; timeoutMs: number } {
  const opts = parseOptions(options);
  const rawRetries = opts.num("retries") ?? opts.num("retry");
  const retries = rawRetries !== undefined ? Math.max(0, Math.min(3, Math.round(rawRetries))) : 2;
  const rawTimeout = opts.num("timeout") ?? opts.num("timeoutSec") ?? opts.num("seconds");
  const timeoutSec = rawTimeout !== undefined ? Math.max(10, Math.min(300, Math.round(rawTimeout))) : 180;
  return { retries, timeoutMs: timeoutSec * 1000 };
}

export function normalizeAgentAction(rawAction: string | undefined, hasTarget: boolean): AgentAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return hasTarget ? "edit" : "create";
  if (/^(?:create|new|add|make|save)$/.test(key)) return hasTarget ? "edit" : "create";
  if (/^(?:edit|update|modify|change|rename|set)$/.test(key)) return "edit";
  if (/^(?:delete|remove|trash|drop)$/.test(key)) return "delete";
  if (/^(?:addfolder|addplace|allowfolder|allowworkspace|addworkspace)$/.test(key)) return "add-folder";
  if (/^(?:removefolder|removeplace|disallowfolder|removeworkspace)$/.test(key)) return "remove-folder";
  if (/^(?:addskill|attachskill|installskill|enableskill)$/.test(key)) return "add-skill";
  if (/^(?:removeskill|detachskill|uninstallskill|disableskill)$/.test(key)) return "remove-skill";
  if (/^(?:memoryset|setmemory|writememory|replacememory)$/.test(key)) return "memory-set";
  if (/^(?:memoryappend|appendmemory|addmemory|remember|memory|note)$/.test(key)) return "memory-append";
  if (/^(?:memoryclear|clearmemory|wipememory|forgetmemory|resetmemory)$/.test(key)) return "memory-clear";
  if (/^(?:dropproposal|dropproposals|dismissproposal|dismissproposals|rejectproposal|rejectproposals|deleteproposal|deleteproposals)$/.test(key)) return "drop-proposal";
  if (/^(?:keepproposal|keepproposals|acceptproposal|acceptproposals|approveproposal|approveproposals)$/.test(key)) return "keep-proposal";
  return null;
}

export function normalizeRoutineStepAction(rawAction: string | undefined, rawPrompt: string | undefined, hasTarget: boolean, hasCreateFields: boolean): RoutineStepAction | null {
  const key = squash(rawAction ?? "");
  if (key) {
    if (/^(?:create|new|add|make|schedule)$/.test(key)) return "create";
    if (/^(?:edit|update|modify|change|reschedule|attach|attachtask|attachagent|rename)$/.test(key)) return "edit";
    if (/^(?:delete|remove|trash|drop)$/.test(key)) return "delete";
    if (/^(?:run|start|trigger|execute|go)$/.test(key)) return "run";
    if (/^(?:runnow|force|runforce|startnow|runanyway|anyway)$/.test(key)) return "run-now";
    if (/^(?:enable|on|turnon|resume|unpause)$/.test(key)) return "enable";
    if (/^(?:disable|off|turnoff|pause)$/.test(key)) return "disable";
    if (/^(?:cancelwait|stopwaiting|unqueue|dequeue)$/.test(key)) return "cancel-wait";
    if (/^(?:apply|applycopy|merge)$/.test(key)) return "apply";
    if (/^(?:discard|discardcopy|dropcopy)$/.test(key)) return "discard";
    return null;
  }
  // Legacy mode (no explicit `action`): infer create when no existing target and create fields exist,
  // otherwise keep exact legacy routineAction semantics ("", "enable", "disable").
  if (!hasTarget && hasCreateFields) return "create";
  const text = (rawPrompt ?? "").trim().toLowerCase().replace(/[.!]+$/, "");
  if (!text || /^(?:run|run it|run now|run it now|now|start|start it|go)$/.test(text)) return "run";
  if (/^(?:enable|enabled|on|turn on|turn it on|switch on|resume|unpause)$/.test(text)) return "enable";
  if (/^(?:disable|disabled|off|turn off|turn it off|switch off|pause|stop)$/.test(text)) return "disable";
  return null;
}

export function normalizeTaskStepAction(rawAction: string | undefined, hasExistingTarget: boolean, hasCreatePayload: boolean): TaskStepAction | null {
  const key = squash(rawAction ?? "");
  if (!key) {
    if (hasExistingTarget && !hasCreatePayload) return "run";
    return hasExistingTarget ? "run" : "create-run";
  }
  if (/^(?:create|new|add|make|draft|todo)$/.test(key)) return "create";
  if (/^(?:createrun|createandrun|startnew|newrun|createexecute)$/.test(key)) return "create-run";
  if (/^(?:edit|update|modify|change|assign|reassign|rename)$/.test(key)) return "edit";
  if (/^(?:delete|remove|trash|drop)$/.test(key)) return "delete";
  if (/^(?:run|execute|start|go)$/.test(key)) return "run";
  if (/^(?:runnow|force|executeanyway|anyway|startnow)$/.test(key)) return "run-now";
  if (/^(?:continue|resume|followup)$/.test(key)) return "continue";
  if (/^(?:stop|kill|abort|cancel)$/.test(key)) return "stop";
  if (/^(?:status|setstatus|move|mark|markdone|done|review)$/.test(key)) return "status";
  if (/^(?:cancelwait|stopwaiting|unqueue|dequeue)$/.test(key)) return "cancel-wait";
  if (/^(?:queueondeps|waitfordeps|autostart|startwhendone|queue)$/.test(key)) return "queue-on-deps";
  if (/^(?:cancelqueue|unqueueondeps|stopautostart)$/.test(key)) return "cancel-queue";
  if (/^(?:apply|applycopy|merge)$/.test(key)) return "apply";
  if (/^(?:discard|discardcopy|dropcopy)$/.test(key)) return "discard";
  if (/^(?:handoff|handover|delegate)$/.test(key)) return "handoff";
  if (/^(?:say|tell|send|message|reply|input)$/.test(key)) return "say";
  return null;
}

export function normalizeSkillAction(rawAction: string | undefined, hasTarget: boolean): SkillAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return hasTarget ? "edit" : "create";
  if (/^(?:create|new|add|make|write)$/.test(key)) return hasTarget ? "edit" : "create";
  if (/^(?:edit|update|modify|change|rename)$/.test(key)) return "edit";
  if (/^(?:delete|remove|trash|drop)$/.test(key)) return "delete";
  if (/^(?:attach|addagent|addagents|install|enable|assign)$/.test(key)) return "attach";
  if (/^(?:detach|removeagent|removeagents|uninstall|disable|unassign)$/.test(key)) return "detach";
  if (/^(?:setagents|agents|assignonly)$/.test(key)) return "set-agents";
  return null;
}

export function normalizeWorkspaceAction(rawAction: string | undefined): WorkspaceAction | null {
  const key = squash(rawAction ?? "");
  if (!key || /^(?:create|new|add|make|open)$/.test(key)) return "create";
  if (/^(?:rename|update|edit)$/.test(key)) return "rename";
  if (/^(?:remove|delete|drop|close)$/.test(key)) return "remove";
  if (/^(?:move|reorder|position)$/.test(key)) return "move";
  if (/^(?:copysetup|setup|whenacopyismade|worktreesetup|setcopysetup|configurecopy)$/.test(key)) return "copy-setup";
  if (/^(?:mute|mutenotifications|silence)$/.test(key)) return "mute";
  if (/^(?:unmute|unmutenotifications|unsilence)$/.test(key)) return "unmute";
  if (/^(?:select|focus|activate|switch|current)$/.test(key)) return "select";
  if (/^(?:openbranch|checkoutbranch|branchworktree|branch)$/.test(key)) return "open-branch";
  if (/^(?:categorycreate|createcategory|addcategory|newcategory)$/.test(key)) return "category-create";
  if (/^(?:categoryrename|renamecategory)$/.test(key)) return "category-rename";
  if (/^(?:categorymove|movecategory|reordercategory)$/.test(key)) return "category-move";
  if (/^(?:categorydelete|deletecategory|removecategory)$/.test(key)) return "category-delete";
  if (/^(?:categoryassign|assigncategory|addtocategory|setcategory)$/.test(key)) return "category-assign";
  if (/^(?:categoryunassign|unassigncategory|removefromcategory|unsetcategory|clearcategory)$/.test(key)) return "category-unassign";
  return null;
}

export function normalizeChatAction(rawAction: string | undefined, hasTarget: boolean, hasPrompt: boolean): ChatAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return hasTarget ? (hasPrompt ? "send" : "continue") : "create";
  if (/^(?:create|new|start|open)$/.test(key)) return "create";
  if (/^(?:send|message|say|ask|tell|reply)$/.test(key)) return "send";
  if (/^(?:continue|resume|reopen)$/.test(key)) return "continue";
  if (/^(?:stop|kill|end)$/.test(key)) return "stop";
  if (/^(?:rename|title|retitle)$/.test(key)) return "rename";
  if (/^(?:setengine|engine|switchengine|cli|switchcli)$/.test(key)) return "set-engine";
  if (/^(?:delete|remove|trash|drop)$/.test(key)) return "delete";
  return null;
}

export function normalizeRunAction(rawAction: string | undefined): RunAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return null;
  if (/^(?:continue|resume|reopen|followup)$/.test(key)) return "continue";
  if (/^(?:stop|kill|abort|end)$/.test(key)) return "stop";
  if (/^(?:markreviewed|reviewed|markopened|opened|open|ack)$/.test(key)) return "mark-reviewed";
  if (/^(?:markunreviewed|unreviewed|markunopened|unread)$/.test(key)) return "mark-unreviewed";
  if (/^(?:markallreviewed|reviewall|clearinbox|markallopened)$/.test(key)) return "mark-all-reviewed";
  if (/^(?:handoff|handover|delegate)$/.test(key)) return "handoff";
  if (/^(?:copymarkdown|markdown|copyasmarkdown)$/.test(key)) return "copy-markdown";
  if (/^(?:tidy|cleanup|clean|prune|compress|maintain|tidystorage)$/.test(key)) return "tidy";
  if (/^(?:restore|restorerun|restorefiles|putfilesback|revert|rollback)$/.test(key)) return "restore";
  return null;
}

export function normalizeTalkAction(rawAction: string | undefined, rawPrompt?: string, rawOptions?: string): TalkAction | null {
  const key = squash(rawAction ?? "");
  if (!key) return null;
  if (/^(?:autoreply|auto|enableautoreply|startautoreply|automaticreply|autoadvice)$/.test(key)) {
    const promptBool = parseBoolWord(rawPrompt);
    const opts = rawOptions ? parseOptions(rawOptions) : null;
    const optBool = opts?.bool("autoReply") ?? opts?.bool("enabled") ?? opts?.bool("auto");
    if (promptBool === false || optBool === false) return "stop-auto-reply";
    return "auto-reply";
  }
  if (/^(?:stopautoreply|disableautoreply|pauseautoreply|noautoreply|autoreplyoff|turnoffautoreply)$/.test(key)) {
    return "stop-auto-reply";
  }
  if (/^(?:review|startreview|reviewwith)$/.test(key)) return "review";
  if (/^(?:senddraft|sendto|forward)$/.test(key)) return "send-draft";
  if (/^(?:draft|draftreply|draftanswer)$/.test(key)) return "draft";
  if (/^(?:dismiss|dismissquestion|closequestion)$/.test(key)) return "dismiss";
  if (/^(?:stop|stoptalk|pause|mute)$/.test(key)) return "stop";
  if (/^(?:starttasks|startheld|startheldtasks|approvehanded)$/.test(key)) return "start-tasks";
  if (/^(?:answer|answerquestion|reply|respond)$/.test(key)) return "answer";
  if (/^(?:edit|editmessage|change|reword|rewrite)$/.test(key)) return "edit";
  if (/^(?:goon|letgoon|carryon|sendnow|letthrough)$/.test(key)) return "go-on";
  if (/^(?:withdraw|takeback|retract|unsend)$/.test(key)) return "withdraw";
  if (/^(?:person|asktheperson|askperson|passon)$/.test(key)) return "person";
  return null;
}

/** A step that answers a question a CLI has open, in the person's name. */
export function isAnswerStep(step: { kind: string; action?: string }): boolean {
  return step.kind === "talk" && normalizeTalkAction(step.action) === "answer";
}

const WATCH_UUID_RE = /^[0-9a-f]{6,12}(?:-[0-9a-f]{3,16}){2,}$/i;

/**
 * True when a Watch `target` token refers to the active Watch itself ("watch", "active watch",
 * "current", exact `activeWatchId`, or a Watch UUID, including mistyped/stale UUIDs) rather than a
 * watched CLI session or workspace.
 */
export function isActiveWatchTargetToken(token: string, activeWatchId?: string): boolean {
  const trimmed = token.trim();
  if (!trimmed) return true;
  if (activeWatchId && trimmed.toLowerCase() === activeWatchId.trim().toLowerCase()) return true;
  if (/^(?:(?:the|my|our|current|active|live|running|this)\s+)*watch(?:\s+session)?$/i.test(trimmed)) return true;
  if (/^(?:active|current)$/i.test(trimmed)) return true;
  if (WATCH_UUID_RE.test(trimmed)) return true;
  return false;
}

/** `on`: there is a watch already, and only ever one: whoever starts another means that one. */
export function normalizeWatchAction(rawAction: string | undefined, on: boolean): WatchStepAction | null {
  const key = squash(rawAction ?? "");
  if (/^(?:stop|end|cancel|off|finish|done|delete|remove)$/.test(key)) return "stop";
  if (/^(?:change|edit|update|extend|modify|set)$/.test(key)) return "change";
  if (!key || /^(?:start|begin|create|new|add|on|keep)$/.test(key)) return on ? "change" : "start";
  return null;
}

/** Whether a tell step is for when its CLI is done with the turn it is in ("when=free"). */
export function tellsWhenFree(step: { kind: string; options?: string }): boolean {
  return step.kind === "tell" && /^(?:free|done|idle|finished|later|afterturn|turnend)$/.test(squash(parseOptions(step.options).str("when") ?? ""));
}

export function parseTaskStatus(raw: string | undefined): Exclude<TaskStatus, "running"> | null {
  const key = squash(raw ?? "");
  if (/^(?:todo|backlog|open|reopen)$/.test(key)) return "todo";
  if (/^(?:review|inreview|forreview|readyforreview)$/.test(key)) return "review";
  if (/^(?:done|complete|completed|finished|close|closed)$/.test(key)) return "done";
  return null;
}

export function parseAgentTier(raw: string | undefined): AgentTier | null {
  const key = squash(raw ?? "");
  if (!key || /^(?:none|default|clear|unset|auto)$/.test(key)) return "";
  if (/^(?:fast|quick|cheap|light)$/.test(key)) return "fast";
  if (/^(?:everyday|normal|standard|balanced|medium)$/.test(key)) return "everyday";
  if (/^(?:strong|heavy|smart|best|deep|high)$/.test(key)) return "strong";
  return null;
}

/** Whether an `inspect` step asks for disk / run storage usage. */
export function inspectsStorage(text: string | undefined): boolean {
  const words = (text ?? "")
    .trim()
    .toLowerCase()
    .split(/[\s,/&+-]+/)
    .filter(Boolean);
  if (!words.some((w) => /^(?:storage|disk|space|size)$/.test(w))) return false;
  return words.every((w) => /^(?:storage|disk|space|size|usage|runs?|summary|my|the|how|much|used|vibe|vibeforge)$/.test(w));
}

/** Whether an `inspect` step asks for app/workspace problems, failures, or attention prompts. */
export function inspectsProblems(text: string | undefined): boolean {
  const clean = (text ?? "").trim().toLowerCase().replace(/[?!.]+$/g, "");
  if (!clean) return false;
  return /^(?:problems?|diagnostics?|issues?|failures?|errors?|attention|stuck|waiting|what(?:'s| is) (?:wrong|failing|broken|stuck|waiting)|any (?:problems|issues|failures))\b/.test(clean);
}

/**
 * Whether an action on one of the entity/app step kinds is destructive or irreversible enough to
 * require explicit Go confirmation (even in "Just go" mode and live voice calls).
 */
export function isDestructiveStepAction(kind: string, action: string | undefined): boolean {
  const act = (action ?? "").trim();
  if (kind === "agent") {
    const normalized = act ? normalizeAgentAction(act, true) : null;
    return normalized === "delete" || normalized === "memory-clear" || normalized === "memory-set" || normalized === "keep-proposal";
  }
  if (kind === "routine") {
    const normalized = act ? normalizeRoutineStepAction(act, undefined, true, false) : null;
    return normalized === "delete" || normalized === "run-now" || normalized === "apply" || normalized === "discard";
  }
  if (kind === "task") {
    const normalized = act ? normalizeTaskStepAction(act, true, false) : null;
    return normalized === "delete" || normalized === "stop" || normalized === "apply" || normalized === "discard" || normalized === "run-now";
  }
  if (kind === "skill") {
    return Boolean(act) && normalizeSkillAction(act, true) === "delete";
  }
  if (kind === "workspace") {
    const normalized = act ? normalizeWorkspaceAction(act) : null;
    return normalized === "remove" || normalized === "category-delete";
  }
  if (kind === "chat") {
    const normalized = act ? normalizeChatAction(act, true, false) : null;
    return normalized === "delete" || normalized === "stop";
  }
  if (kind === "run") {
    const normalized = normalizeRunAction(act);
    return normalized === "stop" || normalized === "tidy" || normalized === "restore";
  }
  if (kind === "talk") return normalizeTalkAction(act) === "start-tasks";
  if (kind === "reminder") return Boolean(act) && normalizeReminderAction(act, true) === "delete";
  if (kind === "memory") {
    const normalized = act ? normalizeMemoryAction(act, true) : null;
    return normalized === "set" || normalized === "clear";
  }
  if (kind === "computer") {
    const compKey = squash(act);
    return compKey === "closewindow" || compKey === "closeapp" || compKey === "killwindow";
  }
  return false;
}
