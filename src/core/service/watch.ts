import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OrchestratorStep, PlanContext } from "../../shared/orchestrator.js";
import { keySequenceFor } from "../../shared/orchestrator-intel.js";
import { asksTrust, promptDoes, saysNo } from "../../shared/prompt-menu.js";
import { scrubSecrets } from "../../shared/secret-scrub.js";
import { cutText } from "../../shared/text.js";
import {
  dealtWith,
  isEntry,
  logged,
  readWatch,
  recentWakes,
  wakeAt,
  WATCH_EVENTS,
  WATCH_MOST,
  watchEnd,
  watchNeeds,
  watchReport,
  watchVerdict,
  type Watch,
  type WatchAsk,
  type WatchDeed,
  type WatchEnd,
  type WatchEntry,
  type WatchEvent,
  type WatchExtra,
  type WatchReport,
  type WatchView,
  type Watched,
} from "../../shared/watch.js";
import { parseNaturalWatchConditions, type WatchCondition } from "../../shared/proactive-voice.js";
import { writeJson } from "../fsx.js";
import { watchFacts, watchRules } from "../side-rules.js";
import { checkDue, conditions, fingerprint, limitKey, news, promptKey, type Condition, type MessageEnd, type WatchSight } from "../watch-news.js";
import type { ServiceCore } from "./core.js";
import type { SideTurnFailure, SideTurnResult } from "./side-turn.js";

// Viby on watch, while the person is away: this desk looks at the CLIs a watch covers, wakes Viby
// when something has happened, holds what Viby answers to what a watch may do, and keeps the log
// that becomes the report. Looking costs nothing. Only waking calls a model, never more often than
// Settings allows, and never when nothing has changed. There is one watch at a time, and it is a
// file in the data folder, so it goes on after a restart.

/** How often the CLIs are looked at. A computer that slept is caught up with by then too. */
const LOOK_MS = 15_000;
/** Something happened in a CLI: how soon it is looked at. */
const NUDGE_MS = 1_000;
/** Longer than this without a look goes into the log: the person can't take it that all was well. */
const GAP_MS = 5 * 60 * 1000;
/** With nothing new, the time of the last look is written this often: short of a gap, so that a crash and a quick start aren't one. */
const SEEN_MS = 4 * 60 * 1000;
/** After Viby was woken, what it did settles for this long before it is what the slow look compares with. */
const SETTLE_MS = 60 * 1000;
/** How often Viby may look at something before it answers. */
export const WATCH_ROUNDS = 3;
/** When Viby can't be woken it is tried again after this long, twice as long each time, up to the second. */
const RETRY_MS = 5 * 60 * 1000;
const RETRY_MOST_MS = 60 * 60 * 1000;
/** So many failures in a row, and the person hears that nobody thinks about their CLIs. */
const FAILS_TOLD = 3;
/** What Viby may do in one go, and at how many times it may ask to be woken. */
const STEPS_MOST = 8;
const ALARMS_MOST = 5;
/** How long after a restart a CLI may take to be opened again before the person hears that it isn't. */
const AWAY_MS = 3 * 60 * 1000;
const DETAIL_MOST = 400;
/** So many lines of the log are shown in the window. */
const LOG_SHOWN = 60;

export function watchFile(dataRoot: string): string {
  return path.join(dataRoot, "watch.json");
}

/** What the desk keeps with a watch, to go on with it after a restart. */
interface Desk extends Watch {
  /** What has happened since Viby was last woken. */
  pending: Event[];
  /** The conditions that were there at the last look. */
  known: string[];
  /** The person changed the watch: Viby hears of all of those again. */
  afresh?: boolean;
  /** How things stood once what Viby did last had settled; null until then. */
  print: string | null;
  /** The last look (ms). */
  seenAt: number;
  /** How often in a row Viby couldn't be woken, and when it is tried again (ms). */
  fails: number;
  retryAt: number;
  /** The times Viby asked to be woken at (ms), and what for. */
  alarms: Array<{ at: number; detail: string }>;
}

export interface WatchInput {
  goal: string;
  /** Until when (ms). Null: the usual time (WATCH_DEFAULT_MS). */
  until: number | null;
  watched: readonly Watched[];
  allowed: readonly WatchExtra[];
  /** What thinks on it. */
  engineId: string;
  /** Optional natural-language proactive calling conditions for this watch. */
  proactiveNaturalText?: string;
  /** Optional interpreted proactive conditions attached to this watch. */
  proactiveConditions?: readonly WatchCondition[];
}

/** What came of a step Viby may do by itself, for the log. */
export interface Carried extends Pick<WatchEntry, "name" | "runId" | "detail"> {
  what: WatchDeed;
  /** A CLI it started, which the watch looks after from now on. */
  started?: Watched;
  /** The terminals that ended with it, which is no news then. */
  ended?: readonly string[];
}

export interface WatchHooks {
  /** The CLI that continues this run, when it is open: its terminal, and its run by now. */
  find: (runId: string, taken?: ReadonlySet<string>) => { ptyId: string; runId: string } | null;
  /** A look at these CLIs, which are open as far as the watch knows. The ones it doesn't have any more have closed. */
  sight: (watched: readonly Watched[]) => Promise<WatchSight>;
  /** Wakes Viby. The steps it answers with name only what is there. */
  think: (turn: { rules: string; text: string; rounds: number; signal: AbortSignal }, watch: Watch) => Promise<SideTurnResult>;
  /** Carries out a step the watch allows, as Viby. Throws, saying why, when it can't be done. `signal`: the watch was stopped meanwhile, and nothing new may begin. */
  carry: (step: OrchestratorStep, watch: Watch, sight: WatchSight, signal: AbortSignal) => Promise<Carried>;
  /** Deterministic fail-closed approval fallback for safe ("read" | "low") one-time command prompts when wakes are rate-limited or degraded. */
  autoApprove?: (watch: Watch, sight: WatchSight, signal: AbortSignal) => Promise<Array<Carried & { key: string; ptyId: string }>>;
  /** The copies it may merge or discard. */
  copies: (watch: Watch) => NonNullable<PlanContext["copies"]>;
  /** What it may start, by name. */
  canStart: (watch: Watch) => { clis: string[]; agents: string[]; workspaces: string[] };
  /** The question with this id, for judging an answer to it. */
  question: (id: string) => string;
  /** The questions its CLIs have open with Viby, as a look would find them. */
  open: (watch: Watch) => Condition[];
  /** Takes back what Viby wrote to its CLIs and hasn't gone in yet. Not an answer: one of them waits for that. */
  takeBack: (watch: Watch) => Carried[];
  /** A step the watch doesn't allow, as something for the person to decide. */
  asks: (step: OrchestratorStep, watch: Watch, sight: WatchSight) => Pick<WatchEntry, "name" | "runId" | "detail"> & { ask: WatchAsk };
  /** Something waits for the person. */
  wants: (entry: WatchEntry, watch: Watch) => void;
  /** Called immediately when a watch begins ending so pending proactive calls cancel synchronously. */
  stopping?: (watchId: string, how: WatchEnd) => void;
  /** It is over. Called again after a crash right at the end, so the same watch must not be reported twice. */
  ended: (watch: Watch, report: WatchReport) => void;
  /** VibeForge's lock holds back what goes on by itself. */
  held: () => boolean;
  /** How often Viby may be woken in an hour. */
  perHour: () => number;
}

/** Keys of things that go away by themselves, so what the log says waits for the person can be crossed off. */
const CONDITION = /^(?:prompt|question|limit|introduce|ring|stuck|late-in|late-answer|quota):/;
/** The one for "Viby can't be woken". */
const ASLEEP = "asleep";
/** The person has to see to these if Viby did nothing about them. */
const NEVER_LEFT: ReadonlySet<WatchEvent> = new Set<WatchEvent & WatchAsk>(["prompt", "question", "limit"]);

type Event = WatchEntry & { what: WatchEvent; key?: string };

/** Why Viby couldn't be woken, for the ones where its CLI says nothing itself. */
const FAILED: Partial<Record<SideTurnFailure, string>> = {
  timeout: "Viby's CLI took too long to answer.",
  signIn: "Viby's CLI isn't signed in.",
  unreadable: "Viby's CLI answered something VibeForge can't read.",
};

export class WatchDesk {
  /** When this VibeForge started (ms). */
  private readonly since: number;
  private desk: Desk | null;
  /** The planner call that runs. */
  private thinking: AbortController | null = null;
  /** Viby was woken and hasn't finished with it. The looks go on meanwhile. */
  private waking: Promise<void> | null = null;
  /** The step of Viby's that is being carried out. */
  private acting: Promise<void> | null = null;
  private stopping: AbortController | null = null;
  private looking: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** The next look comes early: something happened. */
  private nudged = false;
  private closed = false;
  /** What the file has: the desk without the time of its last look, and that. */
  private written = { text: "", seenAt: 0 };
  /** The log has been told that it can't be saved. */
  private warned = false;
  /** Bounded retry counts for transient TUI race errors when pressing a menu key. */
  private readonly promptRetries = new Map<string, number>();
  /** Prompt keys already pressed during this watch so periodic sweeps never double-press the same prompt instance. */
  private readonly actedPrompts = new Set<string>();
  /** Incremented on `change()` so an in-flight `sight()` from before the change never overwrites new state. */
  private revision = 0;

  constructor(
    private readonly core: ServiceCore,
    private readonly hooks: WatchHooks,
  ) {
    this.since = this.nowMs();
    this.desk = this.load();
    this.plan();
  }

  // ---------------------------------------------------------------- the person's side

  /** The watch that is on. */
  current(): Watch | null {
    return this.desk;
  }

  /** The same, as it is shown. */
  view(): WatchView | null {
    if (!this.desk) return null;
    const { id, goal, from, until, watched, allowed, engineId, woken, log, proactiveNaturalText, proactiveConditions } = this.desk;
    return {
      id,
      goal,
      from,
      until,
      watched,
      allowed,
      engineId,
      woken,
      needs: watchNeeds(this.desk),
      log: log.slice(-LOG_SHOWN),
      thinking: this.thinking !== null,
      ...(proactiveNaturalText ? { proactiveNaturalText } : {}),
      ...(proactiveConditions?.length ? { proactiveConditions } : {}),
    };
  }

  /** The runs it looks after that were open when VibeForge closed: they are opened again without asking. */
  away(): string[] {
    // One that ran out meanwhile opens nothing.
    if (!this.desk || this.desk.ended || this.nowMs() >= this.desk.until) return [];
    return this.desk.watched.filter((cli) => !cli.ptyId && !cli.closed).map((cli) => cli.runId);
  }

  covers(ptyId: string): boolean {
    return this.desk?.watched.some((cli) => cli.ptyId === ptyId) ?? false;
  }

  start(input: WatchInput): Watch {
    if (this.desk) throw new Error("I'm already keeping watch. Change that watch, or stop it first.");
    const goal = cutText(input.goal.trim(), 2000);
    if (!goal) throw new Error("Say what the watch is for.");
    const watched = this.checked(input.watched);
    const now = this.nowMs();
    const proactiveNaturalText = input.proactiveNaturalText?.trim() ? cutText(input.proactiveNaturalText.trim(), 400) : undefined;
    const proactiveConditions = input.proactiveConditions?.length
      ? [...input.proactiveConditions]
      : proactiveNaturalText
        ? parseNaturalWatchConditions(proactiveNaturalText).conditions
        : undefined;
    this.desk = {
      id: randomUUID(),
      goal,
      from: now,
      until: watchEnd(input.until, now),
      watched,
      allowed: [...input.allowed],
      engineId: input.engineId,
      ...(proactiveNaturalText ? { proactiveNaturalText } : {}),
      ...(proactiveConditions?.length ? { proactiveConditions } : {}),
      log: [],
      wakes: [],
      woken: 0,
      pending: [],
      known: [],
      print: null,
      seenAt: now,
      fails: 0,
      retryAt: 0,
      alarms: [],
    };
    this.save();
    this.nudge();
    return this.desk;
  }

  /** Another goal, end, set of open CLIs or permissions, by the person. Viby hears of it the next time it is woken. */
  change(patch: Partial<Omit<WatchInput, "engineId">>): Watch {
    const desk = this.desk;
    if (!desk) throw new Error("I'm not keeping watch right now.");
    const now = this.nowMs();
    const hadPrompts = desk.allowed.includes("prompts");
    this.revision += 1;
    // One that was opened again since the last look would be on the list twice.
    this.found(desk, now);
    // Those that have closed, or aren't back since a restart, stay on its list.
    const watched = patch.watched ? [...desk.watched.filter((cli) => !cli.ptyId), ...this.checked(patch.watched)] : desk.watched;
    const goal = patch.goal === undefined ? desk.goal : cutText(patch.goal.trim(), 2000) || desk.goal;
    const nextProactivePatch: Partial<Pick<Watch, "proactiveNaturalText" | "proactiveConditions">> = {};
    if (patch.proactiveNaturalText !== undefined) {
      const cleaned = cutText(patch.proactiveNaturalText.trim(), 400);
      nextProactivePatch.proactiveNaturalText = cleaned || undefined;
      if (patch.proactiveConditions === undefined) {
        nextProactivePatch.proactiveConditions = cleaned ? parseNaturalWatchConditions(cleaned).conditions : undefined;
      }
    }
    if (patch.proactiveConditions !== undefined) {
      nextProactivePatch.proactiveConditions = patch.proactiveConditions.length ? [...patch.proactiveConditions] : undefined;
    }
    Object.assign(desk, {
      goal,
      watched,
      ...(patch.until ? { until: watchEnd(patch.until, now) } : {}),
      ...(patch.allowed ? { allowed: [...patch.allowed] } : {}),
      ...nextProactivePatch,
    });
    if (!hadPrompts && desk.allowed.includes("prompts")) {
      desk.known = desk.known.filter((key) => !key.startsWith("prompt:"));
      desk.log = dealtWith(desk.log, (key) => !key.startsWith("prompt:"));
    }
    this.add({ at: now, what: "changed" });
    // What Viby made of its CLIs went by the goal and the leave it had: what is so now is looked at afresh.
    desk.afresh = true;
    this.thinking?.abort();
    this.save();
    this.nudge();
    return desk;
  }

  /** Over, now: a call that runs is cut off, and nothing more is done. */
  stop(how: WatchEnd = "stopped"): void {
    if (this.desk) this.end(how);
  }

  private checked(watched: readonly Watched[]): Watched[] {
    if (!watched.length) throw new Error("Pick the CLIs to keep an eye on.");
    if (watched.length > WATCH_MOST) throw new Error("Those are too many CLIs for one watch.");
    return watched.map((cli) => ({ ...cli }));
  }

  // ---------------------------------------------------------------- the clock

  private nowMs(): number {
    return this.core.now().getTime();
  }

  private plan(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    // One that is over only has its report to give (begin).
    if (this.closed || !this.desk || this.desk.ended) return;
    this.timer = setTimeout(() => void this.look(), this.nudged ? NUDGE_MS : LOOK_MS);
    this.timer.unref();
  }

  /** Something happened in one of its CLIs, or a message to Viby came in: it is looked at soon. */
  nudge(ptyId?: string): void {
    // Once is enough: one that never stops changing would put the look off for good.
    if (this.nudged || !this.desk || (ptyId !== undefined && !this.covers(ptyId))) return;
    this.nudged = true;
    this.plan();
  }

  /** Nothing shows that what Viby wrote to this CLI arrived: it isn't typed twice, but Viby has to know. */
  lost(ptyId: string, detail: string): void {
    const cli = this.desk?.watched.find((one) => one.ptyId === ptyId);
    if (!cli) return;
    this.happened({ at: this.nowMs(), what: "lost", name: cli.label, runId: cli.runId, detail });
    this.save();
    this.nudge(ptyId);
  }

  /**
   * Looks at the CLIs, and wakes Viby if that is due. One look at a time; the next one is planned
   * after it, also while Viby thinks: what is the person's is told to them without waiting for that.
   * Settles once Viby is done as well.
   */
  look(): Promise<void> {
    if (!this.looking) {
      this.nudged = false;
      this.looking = this.pass()
        .catch((error: unknown) => this.warn(error))
        .finally(() => {
          this.looking = null;
          this.plan();
        });
    }
    return this.looking.then(() => this.waking ?? undefined);
  }

  private warn(error: unknown): void {
    this.core.options.host.logWarn?.(`Watch: ${error instanceof Error ? error.message : String(error)}`);
  }

  /** VibeForge is closing: the CLIs that end from here on didn't end by themselves. */
  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.thinking?.abort();
    this.written.seenAt = 0;
    this.save();
  }

  // ---------------------------------------------------------------- one look

  private async pass(): Promise<void> {
    const desk = this.desk;
    if (!desk || this.closed) return;
    // Its lock holds back what goes on by itself: only the end still comes.
    const held = this.hooks.held();
    const now = this.nowMs();
    if (now >= desk.until) {
      this.gap(desk, desk.until);
      this.end("time");
      return;
    }
    if (held) return;
    this.gap(desk, now);
    this.found(desk, now);
    this.ring(desk, now);
    const open = desk.watched.filter((cli) => cli.ptyId);
    if (!open.length) {
      // All of them ended: there is nothing left to watch. After a restart they may still come back.
      if (desk.watched.every((cli) => cli.closed)) this.end("gone");
      else this.save();
      return;
    }
    const rev = this.revision;
    const sight = await this.hooks.sight(open);
    if (this.desk !== desk || this.closed) return;
    if (this.revision !== rev) {
      this.nudged = true;
      return;
    }
    this.learn(desk, sight, now);
    if (desk.watched.some((cli) => !cli.ptyId)) this.found(desk, now);
    if (desk.watched.every((cli) => cli.closed)) {
      this.end("gone");
      return;
    }
    if (!this.waking && this.wakeDue(desk, sight, now)) {
      this.waking = this.wake(desk, sight)
        .catch((error: unknown) => this.warn(error))
        .finally(() => {
          this.waking = null;
        });
    } else {
      if (!this.waking && this.wakeHeldBack(desk, now)) {
        await this.autoApproveSafePrompts(desk, sight);
      }
      this.save();
    }
  }

  /** Time in which nobody looked. */
  private gap(desk: Desk, now: number): void {
    if (now - desk.seenAt >= GAP_MS) this.add({ at: now, what: "gap", since: desk.seenAt });
    desk.seenAt = Math.max(desk.seenAt, now);
  }

  /** Finds the CLIs again that are open once more: after a restart, or because the person continued one. */
  private found(desk: Desk, now: number): void {
    const taken = new Set(desk.watched.flatMap((one) => (one.ptyId ? [one.ptyId] : [])));
    for (const cli of desk.watched) {
      if (cli.ptyId) continue;
      const away = `away:${cli.runId}`;
      const again = this.hooks.find(cli.runId, taken);
      if (!again || taken.has(again.ptyId)) {
        // Nobody opens it: without its terminal it does nothing, and that is the person's to see to.
        if (!cli.closed && now - this.since >= AWAY_MS) this.want({ at: now, ask: "away", name: cli.label, runId: cli.runId, key: away });
        continue;
      }
      taken.add(again.ptyId);
      const restarted = !cli.closed;
      Object.assign(cli, again);
      delete cli.closed;
      desk.log = dealtWith(desk.log, (key) => key !== away);
      // It was cut off in the middle of something, and it waits for a word to go on.
      if (restarted) this.happened({ at: now, what: "restart", name: cli.label, runId: cli.runId });
    }
  }

  /** The times Viby asked to be woken at. */
  private ring(desk: Desk, now: number): void {
    for (const { detail } of desk.alarms.filter((alarm) => alarm.at <= now)) this.happened({ at: now, what: "alarm", detail });
    desk.alarms = desk.alarms.filter((alarm) => alarm.at > now);
  }

  /** What is new, what is over, and what Viby should know when it is woken next. */
  private learn(desk: Desk, sight: WatchSight, now: number): void {
    for (const cli of desk.watched) {
      if (!cli.ptyId) continue;
      const seen = sight.clis.find((one) => one.facts.id === cli.ptyId);
      if (seen) cli.runId = seen.runId;
      else {
        Object.assign(cli, { ptyId: null, closed: true });
        this.happened({ at: now, what: "closed", name: cli.label, runId: cli.runId });
      }
    }
    const current = conditions(sight, now);
    // A question waits for its answer also while its CLI is away after a restart.
    const keys = new Set([...current, ...this.hooks.open(desk)].map(({ key }) => key));
    const known = new Set(desk.known);
    if (desk.allowed.includes("prompts") && !desk.afresh && !this.waking) {
      for (const cond of current) {
        if (cond.what !== "prompt" || !known.has(cond.key)) continue;
        const cliSince = sight.clis.find((one) => one.runId === cond.runId)?.since ?? 0;
        const queued = desk.pending.some((event) => event.key === cond.key);
        const acted =
          this.actedPrompts.has(cond.key) ||
          desk.log.some(
            (line) =>
              line.what === "pressed" &&
              line.at >= cliSince &&
              (line.runId && cond.runId ? line.runId === cond.runId : line.name === cond.name),
          );
        const escalated = desk.log.some(
          (line) =>
            line.what === "wants" &&
            (line.key === cond.key || (Boolean(cond.runId) && line.runId === cond.runId && (line.ask === "press" || line.ask === "person"))),
        );
        if (!queued && !acted && !escalated) known.delete(cond.key);
      }
    }
    const fresh = news(current, desk.afresh ? new Set() : known, now);
    desk.known = [...keys];
    delete desk.afresh;
    // What the person has seen to meanwhile is off the list, and no longer a reason to wake Viby.
    desk.log = dealtWith(desk.log, (key) => !CONDITION.test(key) || keys.has(key));
    desk.pending = desk.pending.filter((event) => !event.key || (keys.has(event.key) && !fresh.some((one) => one.key === event.key)));
    for (const event of fresh) {
      // An approval is the person's, and so is a first message between two workspaces. No model is needed to tell them of it.
      const theirs = event.what === "introduce" || (event.what === "prompt" && !desk.allowed.includes("prompts"));
      this.happened(event, { tell: !theirs, log: !known.has(event.key) });
      if (theirs) this.left(event);
    }
  }

  /** Something that happened is the person's to see to, unless they have answered it by now. */
  private left(event: Event): void {
    if (event.what === "question" && !this.hooks.open(this.desk!).some(({ key }) => key === event.key)) return;
    this.want({ ...event, at: this.nowMs(), ask: event.what as WatchEvent & WatchAsk });
  }

  /** Something happened: it goes into the log, and Viby is told of it when it is woken. */
  private happened(event: Event, { tell = true, log = true } = {}): void {
    // In the log it has no key: only what waits for the person can be crossed off.
    const { key: _key, ...line } = event;
    if (log) this.add(line);
    if (tell) this.desk!.pending.push({ ...event, ...(event.detail ? { detail: this.clean(event.detail) } : {}) });
  }

  private wakeDue(desk: Desk, sight: WatchSight, now: number): boolean {
    const last = desk.wakes.at(-1) ?? desk.from;
    if (desk.print === null && now - last >= SETTLE_MS) desk.print = fingerprint(sight);
    if (!desk.pending.length) {
      if (desk.print === null || !checkDue(last, desk.print, sight, now)) return false;
      desk.pending.push({ at: now, what: "check" });
      this.add({ at: now, what: "check" });
    }
    const due = wakeAt(
      desk.pending.map((event) => event.what),
      desk.pending[0].at,
      desk.wakes,
      this.hooks.perHour(),
    );
    return now >= Math.max(due, desk.retryAt);
  }

  /** Whether a pending prompt is held back by hourly wake quota exhaustion or planner retry backoff. */
  private wakeHeldBack(desk: Desk, now: number): boolean {
    if (!desk.allowed.includes("prompts") || !desk.pending.some((event) => event.what === "prompt")) return false;
    return recentWakes(desk.wakes, now).length >= this.hooks.perHour() || desk.retryAt > now;
  }

  private async autoApproveSafePrompts(desk: Desk, sight: WatchSight): Promise<void> {
    if (!this.hooks.autoApprove || !desk.allowed.includes("prompts") || this.hooks.held()) return;
    const stopping = new AbortController();
    this.stopping = stopping;
    const approved = await this.hooks.autoApprove(desk, sight, stopping.signal).catch(() => []);
    if (this.desk !== desk || this.closed || !approved.length) return;
    const at = this.nowMs();
    for (const { key, ptyId: _ptyId, ...entry } of approved) {
      desk.pending = desk.pending.filter((event) => event.key !== key);
      this.promptRetries.delete(key);
      this.actedPrompts.add(key);
      desk.log = dealtWith(desk.log, (loggedKey) => loggedKey !== key);
      this.add({ at, ...entry }, desk);
    }
  }

  // ---------------------------------------------------------------- waking Viby

  private async wake(desk: Desk, sight: WatchSight): Promise<void> {
    const now = this.nowMs();
    // Counted and saved before it is asked: a crash in the middle doesn't get it another call for free.
    desk.wakes = [...recentWakes(desk.wakes, now), now];
    desk.woken += 1;
    this.save();
    const events = [...desk.pending];
    const abort = new AbortController();
    this.thinking = abort;
    this.core.emit("orchestrator");
    const result = await this.hooks
      .think(
        {
          rules: watchRules({ allowed: desk.allowed, rounds: WATCH_ROUNDS }),
          text: watchFacts({
            goal: desk.goal,
            now,
            until: desk.until,
            events,
            clis: sight.clis.map((cli) => cli.facts),
            messages: sight.messages.map((message) => message.facts),
            rings: sight.rings,
            limits: sight.limits,
            ...(desk.allowed.includes("merge") || desk.allowed.includes("discard") ? { copies: this.hooks.copies(desk) } : {}),
            ...(desk.allowed.includes("start") ? { canStart: this.hooks.canStart(desk) } : {}),
            log: desk.log,
          }),
          rounds: WATCH_ROUNDS,
          signal: abort.signal,
        },
        desk,
      )
      .catch((error: unknown): SideTurnResult => ({ ok: false, why: "failed", detail: error instanceof Error ? error.message : String(error), looked: [], calls: 0 }))
      .finally(() => {
        if (this.thinking === abort) this.thinking = null;
        this.core.emit("orchestrator");
      });
    if (abort.signal.aborted && this.desk === desk && !this.closed) {
      // Aborted by `change()` so Viby can look afresh under the new goal/permissions without losing a wake slot.
      const atIdx = desk.wakes.lastIndexOf(now);
      if (atIdx >= 0) desk.wakes = [...desk.wakes.slice(0, atIdx), ...desk.wakes.slice(atIdx + 1)];
      desk.woken = Math.max(0, desk.woken - 1);
      this.save();
      this.nudge();
      return;
    }
    // Stopped or closed meanwhile: nothing more comes of it. Nor does anything past the end, or behind a lock.
    if (this.desk !== desk || this.closed || abort.signal.aborted || this.nowMs() >= desk.until || this.hooks.held()) return;
    if (!result.ok) {
      this.failed(desk, FAILED[result.why] ?? result.detail);
      await this.autoApproveSafePrompts(desk, sight);
      this.save();
      return;
    }
    // These are dealt with, whatever comes of the steps: a crash halfway must not have them done twice.
    // One that nobody may leave stays until a step has seen to it, so that it isn't lost with a Stop or a crash.
    desk.pending = desk.pending.filter((event) => !events.includes(event) || NEVER_LEFT.has(event.what));
    Object.assign(desk, { print: null, fails: 0, retryAt: 0 });
    desk.log = dealtWith(desk.log, (key) => key !== ASLEEP);
    this.save();

    for (const step of result.steps.slice(0, STEPS_MOST)) {
      this.acting = this.act(desk, step, sight, events);
      await this.acting.finally(() => {
        this.acting = null;
      });
      if (this.desk !== desk || this.closed) return;
      if (this.hooks.held()) {
        // The rest isn't done behind the lock. How things stand after it is news to Viby.
        desk.afresh = true;
        this.save();
        return;
      }
    }
    if (result.say) this.add({ at: this.nowMs(), what: "said", detail: result.say });
    // A prompt, a question or a reached limit that Viby did nothing about is the person's.
    for (const event of desk.pending) if (events.includes(event)) this.left(event);
    desk.pending = desk.pending.filter((event) => !events.includes(event));
    this.save();
  }

  /** Viby sees to this question by itself: its CLI is on the watch, and it hasn't been left to the person. */
  sees(question: string, ptyId: string): boolean {
    return this.covers(ptyId) && !this.desk!.log.some((line) => line.key === `question:${question}`);
  }

  /** What a step sees to, by the keys of what was there: a prompt, a question, or the limit of two CLIs. */
  private seenTo(step: OrchestratorStep, sight: WatchSight): string[] {
    const { kind, target } = step;
    const prompts = kind === "key" || kind === "talk" ? sight.clis.filter((cli) => cli.facts.id === target).map(promptKey) : [];
    if (kind !== "talk") return prompts;
    // It names a message, or a CLI: that is about all that waits there.
    const messages = sight.messages.filter(({ facts, from, to }) => [facts.id, from.ptyId, to.ptyId].includes(target));
    return [...prompts, ...messages.flatMap((message) => [`question:${message.facts.id}`, limitKey(message)])];
  }

  /** One step of Viby's: done when the watch allows it, otherwise noted for the person. */
  private async act(desk: Desk, step: OrchestratorStep, sight: WatchSight, events: readonly Event[]): Promise<void> {
    const at = this.nowMs();
    const keys = this.seenTo(step, sight);
    const seenTo = (done: readonly string[]) => {
      desk.pending = desk.pending.filter((event) => !event.key || !done.includes(event.key));
    };
    if (step.kind === "talk" && step.action === "person") {
      const cli = desk.watched.find((one) => one.ptyId === step.target);
      // Named by its CLI, it is one of the things that woke Viby there, and nothing that waits for the person already.
      const known = cli ? events.flatMap((event) => (event.key && desk.pending.includes(event) ? event.key : [])) : desk.known;
      const key = keys.find((one) => known.includes(one)) ?? `person:${step.target}:${step.prompt}`;
      seenTo([key]);
      this.want({ at, ask: "person", ...(cli ? { name: cli.label, runId: cli.runId } : {}), detail: step.prompt, key });
      return;
    }
    const verdict = watchVerdict(step, desk.allowed, (ptyId) => this.covers(ptyId), this.judged(step, sight));
    if (!verdict.ok) {
      // What it would answer is with the question, for the person to send or not.
      seenTo(keys);
      const asked = this.hooks.asks(step, desk, sight);
      this.want({ at, ...asked, key: keys.find((known) => desk.known.includes(known)) ?? `step:${step.kind}:${step.target}:${asked.detail}` });
      return;
    }
    if (step.kind === "reminder") {
      this.later(desk, step, at);
      return;
    }
    const stopping = new AbortController();
    this.stopping = stopping;
    // Stopped in the middle of it: that it was done is in the report all the same (see end).
    try {
      const { started, ended = [], ...entry } = await this.hooks.carry(step, desk, sight, stopping.signal);
      seenTo(keys);
      for (const key of keys) {
        this.promptRetries.delete(key);
        if (step.kind === "key") this.actedPrompts.add(key);
      }
      desk.log = dealtWith(desk.log, (key) => !keys.includes(key));
      this.add({ at, ...entry }, desk);
      if (started) desk.watched.push(started);
      for (const cli of desk.watched) if (cli.ptyId && ended.includes(cli.ptyId)) Object.assign(cli, { ptyId: null, closed: true });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      this.add({ at, what: "problem", ...this.hooks.asks(step, desk, sight), why }, desk);
      if (
        step.kind === "key" &&
        /^(?:Its screen changed just then|It doesn't ask that any more|Its highlight didn't go where it should|It still asks after Enter)\b/.test(why)
      ) {
        let retrying = false;
        for (const key of keys) {
          const tries = (this.promptRetries.get(key) ?? 0) + 1;
          if (tries <= 2) {
            this.promptRetries.set(key, tries);
            desk.known = desk.known.filter((known) => known !== key);
            retrying = true;
          }
        }
        if (retrying) seenTo(keys);
      }
    }
    this.save();
  }

  /** What a step is judged by, besides its own words. */
  private judged(step: OrchestratorStep, sight: WatchSight): { asked?: string; refuses?: boolean; theirs?: boolean; ours?: boolean } {
    if (step.kind === "key") return this.pressing(step, sight);
    if (step.kind === "tell") return { asked: sight.clis.find((cli) => cli.facts.id === step.target)?.facts.lastAnswer ?? "" };
    if (step.kind !== "talk") return {};
    const message = sight.messages.find(({ facts }) => facts.id === step.target);
    const covered = (end?: MessageEnd) => Boolean(end?.ptyId && this.covers(end.ptyId));
    // A first message between two projects is the person's, whatever is done with it, and an answer goes only to a CLI on the watch.
    const ours = message !== undefined && message.waits !== "introduce" && (covered(message.from) || (step.action !== "answer" && covered(message.to)));
    return { asked: this.hooks.question(step.target), ours };
  }

  /** What a key step would answer, and how. Ending a turn or a CLI is the person's, and so is trust: it holds for good, and what is in the folder may then run. */
  private pressing({ target, prompt }: OrchestratorStep, sight: WatchSight): { asked: string; refuses: boolean; theirs: boolean } {
    const seen = sight.clis.find((cli) => cli.facts.id === target);
    const menu = seen?.asks?.menu;
    const sequence = keySequenceFor(prompt);
    const ends = !sequence || Boolean(sequence.interrupts) || sequence.data === "\x1b";
    const refuses = Boolean(menu && saysNo(menu, prompt));
    // Also the no: that closes the CLI.
    const trust = Boolean(menu && asksTrust(menu));
    // All of it: what Viby was shown is cut, and a long command can end with what the person has to allow.
    return { asked: menu ? promptDoes(menu) : (seen?.facts.prompt ?? ""), refuses, theirs: ends || trust };
  }

  /** Viby asks to be woken at a time: when a plan limit has started over, say. */
  private later(desk: Desk, step: OrchestratorStep, at: number): void {
    const due = Date.parse(step.schedule ?? "");
    if (!Number.isFinite(due) || due <= at || due >= desk.until) return;
    const detail = this.clean(step.prompt);
    desk.alarms = [...desk.alarms, { at: due, detail }].sort((a, b) => a.at - b.at).slice(0, ALARMS_MOST);
    this.add({ at, what: "later", due, detail });
    this.save();
  }

  /** Viby couldn't be woken. What happened is kept for the next try, which comes later each time. */
  private failed(desk: Desk, why: string): void {
    const now = this.nowMs();
    desk.fails += 1;
    desk.retryAt = now + Math.min(RETRY_MS * 2 ** (desk.fails - 1), RETRY_MOST_MS);
    this.add({ at: now, what: "problem", ...(why ? { why } : {}) });
    if (desk.fails >= FAILS_TOLD) {
      this.want({ at: now, ask: "asleep", ...(why ? { why } : {}), key: ASLEEP });
      // Nobody else sees to these meanwhile. Viby still may, once it can be woken.
      for (const event of desk.pending) if (event.key && NEVER_LEFT.has(event.what)) this.left(event);
    }
    this.save();
  }

  // ---------------------------------------------------------------- the log, and the end

  /** Output of programs can hold secrets, and the log is a file. */
  private clean(text: string): string {
    const short = cutText(text.trim(), DETAIL_MOST);
    return this.core.store.readSettings().security.secretScrubbing ? scrubSecrets(short) : short;
  }

  private add(entry: WatchEntry, desk = this.desk!): boolean {
    const before = desk.log.length;
    const last = desk.log.at(-1);
    desk.log = logged(desk.log, { ...entry, ...(entry.detail ? { detail: this.clean(entry.detail) } : {}), ...(entry.why ? { why: this.clean(entry.why) } : {}) });
    return desk.log.length !== before || desk.log.at(-1) !== last;
  }

  /** Something waits for the person: noted, and said once. */
  private want(entry: Omit<WatchEntry, "what"> & { ask: WatchAsk }): void {
    if (this.add({ ...entry, what: "wants" })) this.hooks.wants(this.desk!.log.at(-1)!, this.desk!);
  }

  private end(how: WatchEnd): void {
    const desk = this.desk!;
    const at = this.nowMs();
    // The person sees to its CLIs now. What waits behind a prompt, say, would go in once they have answered that.
    for (const taken of this.hooks.takeBack(desk)) this.add({ at, ...taken });
    // What Viby hasn't come to is the person's now, also a question of a moment ago. The report says so, which is word enough.
    const open = [...desk.pending.filter(({ what }) => what !== "question"), ...this.hooks.open(desk).map((question) => ({ at, ...question }))];
    for (const event of open) if (event.key && NEVER_LEFT.has(event.what)) this.add({ ...event, what: "wants", ask: event.what as WatchEvent & WatchAsk });
    desk.pending = [];
    desk.ended = { how, at: Math.min(this.nowMs(), desk.until) };
    this.hooks.stopping?.(desk.id, how);
    this.thinking?.abort();
    this.stopping?.abort();
    // Saved first: a crash before the report is given gives it at the next start.
    this.save();
    this.desk = null;
    this.plan();
    if (this.acting) void this.acting.finally(() => this.report(desk));
    else this.report(desk);
  }

  private report(desk: Desk): void {
    this.hooks.ended(desk, watchReport(desk));
    // A step may have kept this waiting, and the person has another one by now: the file is that one's.
    if (!this.desk) this.forget();
    this.core.emit("orchestrator");
  }

  private forget(): void {
    try {
      fs.rmSync(watchFile(this.core.options.dataRoot), { force: true });
    } catch (error) {
      this.warn(error);
    }
  }

  // ---------------------------------------------------------------- on disk

  /** Writes the file when something has changed, and tells the window. Most looks find nothing new. */
  private save(): void {
    if (!this.desk) return;
    const { seenAt, ...rest } = this.desk;
    const text = JSON.stringify(rest);
    const same = text === this.written.text;
    if (same && seenAt - this.written.seenAt < SEEN_MS) return;
    try {
      writeJson(watchFile(this.core.options.dataRoot), this.desk);
      this.written = { text, seenAt };
      this.warned = false;
    } catch (error) {
      // It goes on in memory; only a restart would forget what is new.
      if (!this.warned) this.core.options.host.logWarn?.(`The watch couldn't be saved: ${error instanceof Error ? error.message : String(error)}`);
      this.warned = true;
    }
    if (!same) this.core.emit("orchestrator");
  }

  private load(): Desk | null {
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(watchFile(this.core.options.dataRoot), "utf8"));
    } catch {
      return null;
    }
    const now = this.nowMs();
    const watch = readWatch(raw, now);
    if (!watch) return null;
    const rest = raw as Partial<Desk>;
    const number = (value: unknown, otherwise: number) => (typeof value === "number" && Number.isFinite(value) ? value : otherwise);
    return {
      ...watch,
      pending: (Array.isArray(rest.pending) ? rest.pending : []).filter((event) => isEntry(event) && (WATCH_EVENTS as readonly string[]).includes(event.what)),
      known: (Array.isArray(rest.known) ? rest.known : []).filter((key) => typeof key === "string"),
      ...(rest.afresh === true ? { afresh: true } : {}),
      print: typeof rest.print === "string" ? rest.print : null,
      seenAt: Math.min(number(rest.seenAt, watch.from), now),
      fails: number(rest.fails, 0),
      retryAt: Math.min(number(rest.retryAt, 0), now + RETRY_MOST_MS),
      alarms: (Array.isArray(rest.alarms) ? rest.alarms : []).filter((alarm) => alarm && typeof alarm.at === "number" && typeof alarm.detail === "string").slice(0, ALARMS_MOST),
    };
  }

  /** Called once the service is up: a watch that had ended when VibeForge closed gives its report now. */
  begin(): void {
    const desk = this.desk;
    if (!desk?.ended) return;
    this.desk = null;
    this.plan();
    this.report(desk);
  }
}
