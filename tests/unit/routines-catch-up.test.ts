import { describe, expect, it } from "vitest";
import { catchesUp, decideRoutineTick, nextFireTimes, type RoutineTickInput } from "../../src/core/routines.js";
import type { Schedule } from "../../src/core/types.js";
import { agentIn, setup } from "./fixtures/service-harness.js";

// A routine that fires less often than once a day runs a slot it missed while VibeForge was closed
// or asleep, once, at the next start. Daily and more frequent routines still drop theirs.

const MONTHLY: Schedule = { kind: "cron", expr: "0 9 1 * *" };
const WEEKLY: Schedule = { kind: "cron", expr: "0 9 * * 1" };
const DAILY: Schedule = { kind: "cron", expr: "0 9 * * *" };
const WEEKDAYS: Schedule = { kind: "cron", expr: "0 9 * * 1-5" };

const at = (text: string) => new Date(text);
const tick = (over: Partial<RoutineTickInput>): RoutineTickInput => ({
  now: at("2026-12-01T11:50:00"),
  appStartedAt: at("2026-12-01T11:49:30"),
  enabled: true,
  allowRoutines: true,
  engineAvailable: true,
  schedule: MONTHLY,
  lastFiredAt: at("2026-11-01T09:00:00").toISOString(),
  previousStillRunning: false,
  ...over,
});
const DEC = at("2026-12-01T09:00:00").toISOString();

describe("which routines catch a missed slot up", () => {
  it("only those whose slots are all more than a day apart", () => {
    expect(catchesUp(MONTHLY, at("2026-12-01T09:00:00"))).toBe(true);
    expect(catchesUp(WEEKLY, at("2026-11-30T09:00:00"))).toBe(true);
    expect(catchesUp({ kind: "cron", expr: "0 9 1,15 * *" }, at("2026-12-01T09:00:00"))).toBe(true);
    expect(catchesUp({ kind: "every", minutes: 2 * 1440 }, at("2026-12-01T00:00:00"))).toBe(true);
    expect(catchesUp(DAILY, at("2026-12-01T09:00:00"))).toBe(false);
    // Friday's slot is three days before Monday's, but the routine fires daily the rest of the week.
    expect(catchesUp(WEEKDAYS, at("2026-12-04T09:00:00"))).toBe(false);
    expect(catchesUp({ kind: "every", minutes: 1440 }, at("2026-12-01T00:00:00"))).toBe(false);
    expect(catchesUp({ kind: "every", minutes: 60 }, at("2026-12-01T09:00:00"))).toBe(false);
    // The day summer time ends is 25 hours long: a daily routine stays a daily one.
    expect(catchesUp(DAILY, at("2026-10-24T09:00:00"))).toBe(false);
  });
});

describe("a slot missed while VibeForge was closed or asleep", () => {
  it("runs late for a monthly or weekly routine, however late, and is dropped for a daily one", () => {
    // The founder's case: started 2 h 50 min after the monthly slot.
    expect(decideRoutineTick(tick({}))).toEqual({ action: "fire", scheduledAt: DEC });
    // Days late, with VibeForge started long after: still this month's slot, still to run.
    expect(decideRoutineTick(tick({ now: at("2026-12-20T18:00:00"), appStartedAt: at("2026-12-20T17:59:00") }))).toEqual({ action: "fire", scheduledAt: DEC });
    // Asleep through the slot, with VibeForge open the whole time.
    expect(decideRoutineTick(tick({ appStartedAt: at("2026-11-28T08:00:00") }))).toEqual({ action: "fire", scheduledAt: DEC });
    expect(decideRoutineTick(tick({ schedule: WEEKLY, now: at("2026-12-02T08:00:00"), appStartedAt: at("2026-12-02T07:59:00"), lastFiredAt: at("2026-11-23T09:00:00").toISOString() }))).toEqual({
      action: "fire",
      scheduledAt: at("2026-11-30T09:00:00").toISOString(),
    });
    for (const schedule of [DAILY, WEEKDAYS]) {
      expect(decideRoutineTick(tick({ schedule, lastFiredAt: at("2026-11-30T09:00:00").toISOString() }))).toEqual({ action: "miss", scheduledAt: DEC });
      expect(decideRoutineTick(tick({ schedule, lastFiredAt: at("2026-11-30T09:00:00").toISOString(), appStartedAt: at("2026-11-28T08:00:00") }))).toEqual({ action: "miss", scheduledAt: DEC });
    }
  });

  it("runs once: not again once it has fired, and not when it was run by hand since", () => {
    expect(decideRoutineTick(tick({ lastFiredAt: DEC }))).toEqual({ action: "skip", reason: "not-due" });
    expect(decideRoutineTick(tick({ lastRunStartedAt: at("2026-12-01T10:15:00").toISOString() }))).toEqual({ action: "miss", scheduledAt: DEC });
    // Its last run is still open: skipped as any slot is, and said so.
    expect(decideRoutineTick(tick({ appStartedAt: at("2026-11-28T08:00:00"), previousStillRunning: true }))).toEqual({ action: "skip", reason: "still-running", scheduledAt: DEC });
    // A paused routine, one not allowed, or one whose CLI is missing still doesn't fire.
    expect(decideRoutineTick(tick({ enabled: false }))).toEqual({ action: "skip", reason: "disabled" });
    expect(decideRoutineTick(tick({ allowRoutines: false }))).toEqual({ action: "skip", reason: "disallowed" });
    expect(decideRoutineTick(tick({ engineAvailable: false }))).toEqual({ action: "skip", reason: "engine-missing" });
  });

  it("picks up a slot an earlier version wrote off as missed, unless something ran since", () => {
    // 3.24 saved a missed slot as fired and missed at once, and never looked at it again.
    const writtenOff = { lastFiredAt: DEC, lastMissedAt: DEC, now: at("2026-12-07T10:00:00"), appStartedAt: at("2026-12-07T09:59:00") };
    expect(decideRoutineTick(tick(writtenOff))).toEqual({ action: "fire", scheduledAt: DEC });
    expect(decideRoutineTick(tick({ ...writtenOff, lastRunStartedAt: at("2026-12-03T10:00:00").toISOString() }))).toEqual({ action: "skip", reason: "not-due" });
    expect(decideRoutineTick(tick({ ...writtenOff, previousStillRunning: true }))).toEqual({ action: "skip", reason: "not-due" });
    expect(decideRoutineTick(tick({ ...writtenOff, schedule: DAILY, lastFiredAt: at("2026-12-07T09:00:00").toISOString(), lastMissedAt: at("2026-12-07T09:00:00").toISOString() }))).toEqual({
      action: "skip",
      reason: "not-due",
    });
    // The next month's slot comes round on time as ever.
    expect(decideRoutineTick(tick({ ...writtenOff, now: at("2027-01-01T09:00:20"), appStartedAt: at("2026-12-31T08:00:00") }))).toEqual({ action: "fire", scheduledAt: at("2027-01-01T09:00:00").toISOString() });
  });
});

describe("the service, for a routine that fires every two days", () => {
  const HOUR = 60 * 60 * 1000;
  const EVERY_TWO_DAYS: Schedule = { kind: "every", minutes: 2 * 1440 };
  // Two slots in a row: local midnights two days apart.
  const [before, missed] = nextFireTimes(EVERY_TWO_DAYS, new Date(2026, 11, 1, 12), 2).map((date) => date.getTime());
  const slot = (n: number) => (n === 0 ? before : missed);
  const DAY = 24 * HOUR;

  it("runs the slot missed while closed at the first tick, once, and doesn't show it as missed", async () => {
    const ctx = setup({ appStartedAt: new Date(slot(1) + 5 * HOUR) });
    const agent = await agentIn(ctx);
    const routine = ctx.svc.saveRoutine({ name: "Digest", agentId: agent.id, schedule: EVERY_TWO_DAYS, prompt: "Write the digest." });
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(routine.id)!, lastFiredAt: new Date(slot(0)).toISOString() });

    const results = await ctx.svc.tick(new Date(slot(1) + 5 * HOUR + 1000));
    expect(results[0].decision).toEqual({ action: "fire", scheduledAt: new Date(slot(1)).toISOString() });
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.svc.listRoutines()[0]).toMatchObject({ lastFiredAt: new Date(slot(1)).toISOString(), lastMissedAt: null });
    await ctx.exit(ctx.svc.listLive()[0].ptyId);
    await ctx.svc.tick(new Date(slot(1) + 6 * HOUR));
    expect(ctx.spawns).toHaveLength(1);
    ctx.svc.close();
  });

  it("runs a slot 3.24 had written off, and clears its missed note", async () => {
    const ctx = setup({ appStartedAt: new Date(slot(1) + DAY) });
    const agent = await agentIn(ctx);
    const routine = ctx.svc.saveRoutine({ name: "Digest", agentId: agent.id, schedule: EVERY_TWO_DAYS, prompt: "Write the digest." });
    const written = new Date(slot(1)).toISOString();
    ctx.svc.store.writeRoutine({ ...ctx.svc.store.getRoutine(routine.id)!, lastFiredAt: written, lastMissedAt: written });

    await ctx.svc.tick(new Date(slot(1) + DAY + 1000));
    expect(ctx.spawns).toHaveLength(1);
    expect(ctx.svc.listRoutines()[0]).toMatchObject({ lastFiredAt: written, lastMissedAt: null });
    await ctx.exit(ctx.svc.listLive()[0].ptyId);
    await ctx.svc.tick(new Date(slot(1) + DAY + 60_000));
    expect(ctx.spawns).toHaveLength(1);
    ctx.svc.close();
  });
});
