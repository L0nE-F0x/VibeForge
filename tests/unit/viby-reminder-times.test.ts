import { describe, expect, it } from "vitest";
import { countdown, nextAlertAt, parseDuration, parseLeads, parseRemindMe, parseReminderTime, passedLeads, ring, sortReminders, type VibyReminder } from "../../src/shared/reminders.js";

/** Thursday 17 December 2026, 21:14, in whatever zone the tests run in. */
const NOW = new Date(2026, 11, 17, 21, 14);
const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const MIN = 60_000;

function reminder(patch: Partial<VibyReminder> = {}): VibyReminder {
  return { id: "r1", text: "Submit the game", due: at(19, 15, 59).toISOString(), leads: [120, 60, 0], fired: [], askedAt: NOW.toISOString(), ...patch };
}

describe("durations", () => {
  it.each([
    ["20 minutes", 20 * MIN],
    ["1h30m", 90 * MIN],
    ["half an hour", 30 * MIN],
    ["an hour and a half", 90 * MIN],
    ["two hours and ten minutes", 130 * MIN],
    ["a couple of hours", 120 * MIN],
    ["3 days", 3 * 24 * 60 * MIN],
  ])("reads %s", (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each(["", "soon", "20", "20 minutes or so", "some minutes"])("leaves %j alone", (text) => {
    expect(parseDuration(text)).toBeNull();
  });
});

describe("the time a reminder is for", () => {
  it.each([
    ["2026-12-19T15:59", at(19, 15, 59)],
    ["2026-12-19 15:59", at(19, 15, 59)],
    ["2026-12-19", at(19, 9)],
    ["in 40 minutes", at(17, 21, 54)],
    ["2 hours from now", at(17, 23, 14)],
    ["at 11pm", at(17, 23)],
    ["at 5pm", at(18, 17)],
    ["at 9 a.m.", at(18, 9)],
    ["tomorrow at 9am", at(18, 9)],
    ["9:30 tomorrow morning", at(18, 9, 30)],
    ["tomorrow evening at 7", at(18, 19)],
    ["tomorrow", at(18, 9)],
    ["saturday at 15:59", at(19, 15, 59)],
    ["on friday evening", at(18, 19)],
    ["thursday at 8am", at(24, 8)],
    ["midnight", at(18, 0)],
    ["tonight at midnight", at(18, 0)],
    ["at 10", at(17, 22)],
  ])("reads %s", (text, time) => {
    expect(parseReminderTime(text, NOW)).toEqual(time);
  });

  it("reads a time in another zone as the same moment", () => {
    // 11:59 pm Pacific on the 18th.
    expect(parseReminderTime("2026-12-18T23:59-08:00", NOW)?.toISOString()).toBe("2026-12-19T07:59:00.000Z");
    expect(parseReminderTime("2026-12-19T07:59:00Z", NOW)?.toISOString()).toBe("2026-12-19T07:59:00.000Z");
  });

  it("returns a time already past, for the caller to say so", () => {
    expect(parseReminderTime("today at 8am", NOW)).toEqual(at(17, 8));
    expect(parseReminderTime("2026-12-01T10:00", NOW)).toEqual(at(1, 10));
  });

  it.each(["", "soon", "2026-02-30T10:00", "2026-12-19T25:00", "at 25:00", "tomorrow at 5", "next friday", "today", "before the deadline"])("doesn't guess at %j", (text) => {
    expect(parseReminderTime(text, NOW)).toBeNull();
  });
});

describe("how long before", () => {
  it.each<[string | undefined, number[] | null]>([
    [undefined, [0]],
    ["notify=true", [0]],
    ["before=2h,1h", [120, 60, 0]],
    ["before=1 hour and 2 hours", [120, 60, 0]],
    ["before=60,120,0", [120, 60, 0]],
    ["before=2h,1h,project=demo", [120, 60, 0]],
    ['{"before":"2h,1h"}', [120, 60, 0]],
    ["before=a while", null],
    ["before=90d", null],
  ])("reads %j", (options, leads) => {
    expect(parseLeads(options)).toEqual(leads);
  });
});

describe("remind me, without the planner", () => {
  it.each([
    ["remind me in 20 minutes to check the build", "check the build", at(17, 21, 34)],
    ["Remind me to check the build in 20 minutes.", "check the build", at(17, 21, 34)],
    ["remind me tomorrow at 9am to call Sam", "call Sam", at(18, 9)],
    ["please remind me to call Sam tomorrow at 9am", "call Sam", at(18, 9)],
    ["remind me to look at 3 files in 10 minutes", "look at 3 files", at(17, 21, 24)],
  ])("%s", (text, what, due) => {
    expect(parseRemindMe(text, NOW)).toEqual({ text: what, due });
  });

  it.each([
    "remind me 2 hours before the deadline",
    "remind me every day at 9am to stretch",
    "remind me when the build is done to ship it",
    "remind me in 20 minutes",
    "remind me to submit the game",
    "remind me to call Sam today at 8am",
    "what did you remind me to do?",
  ])("leaves to the planner: %s", (text) => {
    expect(parseRemindMe(text, NOW)).toBeNull();
  });
});

describe("alerts", () => {
  it("come at each lead and at the time itself", () => {
    const first = reminder();
    expect(nextAlertAt(first)).toBe(at(19, 13, 59).getTime());
    expect(ring(first, at(19, 13, 58))).toBeNull();
    const second = ring(first, at(19, 13, 59));
    expect(second).toMatchObject({ fired: [120], alert: { lead: 120 } });
    expect(second?.alert?.late).toBeUndefined();
    const third = ring(second!, at(19, 14, 59));
    expect(third).toMatchObject({ fired: [120, 60], alert: { lead: 60 } });
    const last = ring(third!, at(19, 15, 59));
    expect(last).toMatchObject({ fired: [120, 60, 0], alert: { lead: 0 } });
    expect(nextAlertAt(last!)).toBeNull();
  });

  it("missed while VibeForge was closed are one alert that says it is late", () => {
    const rung = ring(reminder(), at(19, 15, 20));
    expect(rung).toMatchObject({ fired: [120, 60], alert: { lead: 60, late: true } });
    expect(ring(rung!, at(19, 15, 21))).toBeNull();
  });

  it("come back after a snooze, and not once done", () => {
    const snoozed = reminder({ fired: [120, 60, 0], snoozedUntil: at(19, 16, 10).toISOString() });
    expect(nextAlertAt(snoozed)).toBe(at(19, 16, 10).getTime());
    const rung = ring(snoozed, at(19, 16, 10));
    expect(rung?.alert).toMatchObject({ lead: null });
    expect(rung?.snoozedUntil).toBeUndefined();
    const done = reminder({ doneAt: NOW.toISOString() });
    expect(nextAlertAt(done)).toBeNull();
    expect(ring(done, at(20, 9))).toBeNull();
  });

  it("skip the leads already behind a new reminder, never the time itself", () => {
    expect(passedLeads(at(17, 22, 30), [120, 60, 0], NOW)).toEqual([120]);
    expect(passedLeads(at(17, 21, 0), [0], NOW)).toEqual([]);
  });

  it("list what is showing first, then the soonest, and what is done last", () => {
    const list = [reminder({ id: "done", doneAt: NOW.toISOString() }), reminder({ id: "later" }), reminder({ id: "soon", due: at(18, 9).toISOString() }), reminder({ id: "now", alert: { at: NOW.toISOString(), lead: 60 } })];
    expect(sortReminders(list).map((item) => item.id)).toEqual(["now", "soon", "later", "done"]);
  });
});

it("counts down in two units, then seconds", () => {
  expect(countdown(27 * 60 * MIN)).toBe("1d 3h");
  expect(countdown(119 * MIN)).toBe("1h 59m");
  expect(countdown(12 * MIN + 5000)).toBe("12m 5s");
  expect(countdown(9000)).toBe("9s");
  expect(countdown(-5000)).toBe("0s");
});
