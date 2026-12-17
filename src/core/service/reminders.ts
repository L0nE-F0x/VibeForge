// Viby's reminders on disk, and the clock that makes each one alert when it should. They live in
// the config folder as plain JSON, and only alert while VibeForge runs (its tray counts): one
// missed meanwhile alerts once at the next start, and says it is late.

import { randomUUID } from "node:crypto";
import path from "node:path";
import { MAX_REMINDERS, REMINDER_TEXT_LIMIT, nextAlertAt, passedLeads, ring, sortReminders, type VibyReminder } from "../../shared/reminders.js";
import { cutText } from "../../shared/text.js";
import { writeJson } from "../fsx.js";
import type { ServiceCore } from "./core.js";
import { readRecords } from "./records.js";
import type { Deleted } from "./types.js";

/** The longest wait before the clock is looked at again: a computer that slept, or whose time was changed, is caught up with by then. */
const LOOK_AGAIN_MS = 30_000;
/** How long a done reminder stays in the list. */
const KEEP_DONE_MS = 7 * 24 * 60 * 60 * 1000;

export function remindersFile(configRoot: string): string {
  return path.join(configRoot, "viby-reminders.json");
}

function isReminder(value: unknown): value is VibyReminder {
  const item = value as Partial<VibyReminder> | null;
  const numbers = (list: unknown) => Array.isArray(list) && list.every((entry) => typeof entry === "number" && Number.isFinite(entry));
  return Boolean(
    item &&
      typeof item.id === "string" &&
      item.id &&
      typeof item.text === "string" &&
      typeof item.askedAt === "string" &&
      !Number.isNaN(Date.parse(item.askedAt)) &&
      typeof item.due === "string" &&
      !Number.isNaN(Date.parse(item.due)) &&
      numbers(item.leads) &&
      numbers(item.fired),
  );
}

export interface ReminderInput {
  text: string;
  due: Date;
  leads: readonly number[];
  asked?: string;
  workspaceId?: string;
  threadId?: string;
}

export class ReminderDesk {
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    private readonly core: ServiceCore,
    private readonly on: {
      /** A reminder's alert just came due. It stays on the reminder until the person answers it. */
      rang: (reminder: VibyReminder) => void;
      /** The list changed: what the planner was told of it is out of date. */
      changed: () => void;
    },
  ) {}

  private get file(): string {
    return remindersFile(this.core.options.configRoot);
  }

  /** All of them, the ones alerting first. Empty when the file can't be read. */
  list(): VibyReminder[] {
    try {
      return sortReminders(readRecords(this.file, isReminder));
    } catch {
      return [];
    }
  }

  private change(next: (list: VibyReminder[]) => VibyReminder[]): void {
    const old = this.core.now().getTime() - KEEP_DONE_MS;
    const list = next(readRecords(this.file, isReminder)).filter((item) => !item.doneAt || Date.parse(item.doneAt) > old);
    writeJson(this.file, list);
    this.on.changed();
    this.core.emit("orchestrator");
    this.plan(list);
  }

  private update(id: string, next: (reminder: VibyReminder) => VibyReminder): VibyReminder {
    let changed: VibyReminder | undefined;
    this.change((list) => {
      const found = list.find((item) => item.id === id);
      if (!found) throw new Error("That reminder is gone.");
      changed = next(found);
      return list.map((item) => (item.id === id ? changed! : item));
    });
    return changed!;
  }

  private checked(text: string, due: Date): string {
    const clean = cutText(text.replace(/\s+/g, " ").trim(), REMINDER_TEXT_LIMIT);
    if (!clean) throw new Error("Write what to be reminded of.");
    if (Number.isNaN(due.getTime()) || due.getTime() <= this.core.now().getTime()) throw new Error("Pick a time that is still to come.");
    return clean;
  }

  create(input: ReminderInput): VibyReminder {
    const now = this.core.now();
    const reminder: VibyReminder = {
      id: randomUUID(),
      text: this.checked(input.text, input.due),
      due: input.due.toISOString(),
      leads: [...input.leads],
      fired: passedLeads(input.due, input.leads, now),
      askedAt: now.toISOString(),
      ...(input.asked ? { asked: input.asked } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
    };
    this.change((list) => {
      if (list.filter((item) => !item.doneAt).length >= MAX_REMINDERS) throw new Error("There are too many reminders. Finish or delete some first.");
      return [...list, reminder];
    });
    return reminder;
  }

  /** A new text, time or lead. Another time starts its alerts over. */
  edit(id: string, patch: Partial<Pick<ReminderInput, "text" | "due" | "leads" | "workspaceId">>): VibyReminder {
    const now = this.core.now();
    return this.update(id, (item) => {
      const due = patch.due ?? new Date(item.due);
      const leads = patch.leads ? [...patch.leads] : item.leads;
      const moved = Boolean(patch.due) || Boolean(patch.leads);
      const text = patch.text === undefined ? item.text : patch.text;
      const { alert, snoozedUntil, doneAt, ...rest } = item;
      const next: VibyReminder = {
        ...(moved ? rest : item),
        text: moved ? this.checked(text, due) : cutText(text.replace(/\s+/g, " ").trim(), REMINDER_TEXT_LIMIT) || item.text,
        due: due.toISOString(),
        leads,
        ...(moved ? { fired: passedLeads(due, leads, now) } : {}),
      };
      if (patch.workspaceId !== undefined) {
        if (patch.workspaceId) next.workspaceId = patch.workspaceId;
        else delete next.workspaceId;
      }
      return next;
    });
  }

  /** Put its alert away until then. The alerts still to come keep their times. */
  snooze(id: string, until: Date): VibyReminder {
    if (Number.isNaN(until.getTime()) || until.getTime() <= this.core.now().getTime()) throw new Error("Pick a time that is still to come.");
    return this.update(id, ({ alert, doneAt, ...item }) => ({ ...item, snoozedUntil: until.toISOString() }));
  }

  /** "Got it": the alert goes, and the ones still to come stay. With none left, the reminder is done. */
  dismiss(id: string): VibyReminder {
    return this.update(id, ({ alert, ...item }) => (nextAlertAt(item) === null ? { ...item, doneAt: item.doneAt ?? this.core.now().toISOString() } : item));
  }

  done(id: string): VibyReminder {
    return this.update(id, ({ alert, snoozedUntil, ...item }) => ({ ...item, doneAt: this.core.now().toISOString() }));
  }

  remove(id: string): Deleted {
    let gone: VibyReminder | undefined;
    this.change((list) => {
      gone = list.find((item) => item.id === id);
      if (!gone) throw new Error("That reminder is gone.");
      return list.filter((item) => item.id !== id);
    });
    return this.core.keepForUndo(this.core.trash.stash([]), () => this.change((list) => [...list.filter((item) => item.id !== id), gone!]));
  }

  /** Show what has come due, and wait for the next. Called at start, after a sleep, and by its own timer. */
  look(): void {
    if (this.closed) return;
    let list: VibyReminder[];
    try {
      list = readRecords(this.file, isReminder);
    } catch {
      this.plan([], true);
      return;
    }
    const now = this.core.now();
    const rung: VibyReminder[] = [];
    const next = list.map((item) => {
      const alerting = ring(item, now);
      if (alerting) rung.push(alerting);
      return alerting ?? item;
    });
    if (!rung.length) {
      this.plan(list);
      return;
    }
    // Saved before it is shown: an alert is shown once, even if showing it goes wrong.
    try {
      this.change(() => next);
    } catch (error) {
      // A full disk, say. Shown anyway would be shown again every half minute, so it is tried again instead.
      this.core.options.host.logWarn?.(`Reminders: ${error instanceof Error ? error.message : String(error)}`);
      this.plan([], true);
      return;
    }
    for (const reminder of sortReminders(rung)) this.on.rang(reminder);
  }

  private plan(list: readonly VibyReminder[], retry = false): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed) return;
    const times = list.map(nextAlertAt).filter((time): time is number => time !== null);
    if (!times.length && !retry) return;
    const wait = times.length ? Math.min(...times) - this.core.now().getTime() : LOOK_AGAIN_MS;
    this.timer = setTimeout(() => this.look(), Math.min(LOOK_AGAIN_MS, Math.max(0, wait)));
    this.timer.unref();
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
