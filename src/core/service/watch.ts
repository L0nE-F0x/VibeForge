import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OrchestratorStep } from "../../shared/orchestrator.js";
import { keySequenceFor } from "../../shared/orchestrator-intel.js";
import { scrubSecrets } from "../../shared/secret-scrub.js";
import { cutText } from "../../shared/text.js";
import {
  dealtWith,
  logged,
  readWatch,
  recentWakes,
  wakeAt,
  WATCH_MOST,
  watchEnd,
  watchReport,
  watchVerdict,
  type Watch,
  type WatchEnd,
  type WatchEntry,
  type WatchEvent,
  type WatchExtra,
  type WatchReport,
  type WatchWhat,
  type Watched,
} from "../../shared/watch.js";
import { writeJson } from "../fsx.js";
import { watchFacts, watchRules } from "../side-rules.js";
import { checkDue, conditions, fingerprint, news, type WatchSight } from "../watch-news.js";
import type { ServiceCore } from "./core.js";
import type { SideTurnResult } from "./side-turn.js";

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
/** What Viby may do in one go. */
const STEPS_MOST = 8;
const DETAIL_MOST = 400;

export function watchFile(dataRoot: string): string {
  return path.join(dataRoot, "watch.json");
}

/** What the desk keeps with a watch, to go on with it after a restart. */
interface Desk extends Watch {
  /** What has happened since Viby was last woken. */
  pending: Array<WatchEntry & { what: WatchEvent; key?: string }>;
  /** The conditions that were there at the last look. */
  known: string[];
  /** How things stood once what Viby did last had settled; null until then. */
  print: string | null;
  /** The last look (ms). */
  seenAt: number;
  /** How often in a row Viby couldn't be woken, and when it is tried again (ms). */
  fails: number;
  retryAt: number;
}

export interface WatchInput {
  goal: string;
  /** Null: the usual time (WATCH_DEFAULT_MS). */
  until: Date | null;
  watched: readonly Watched[];
  allowed: readonly WatchExtra[];
  threadId: string;
}

/** What came of a step Viby may do by itself, for the log. */
export interface Carried {
  what: Extract<WatchWhat, "told" | "answered" | "letGoOn" | "withdrew" | "did">;
  name?: string;
  detail?: string;
  /** A CLI it started, which the watch looks after from now on. */
  started?: Watched;
}

export interface WatchHooks {
  /** The CLI that continues this run, when it is open. */
  find: (runId: string) => Watched | null;
  /** A look at these CLIs, which are open as far as the watch knows. The ones it doesn't have any more have closed. */
  sight: (watched: readonly Watched[]) => Promise<WatchSight>;
  /** Wakes Viby. */
  think: (turn: { rules: string; text: string; rounds: number; watched: readonly Watched[]; signal: AbortSignal }) => Promise<SideTurnResult>;
  /** Carries out a step the watch allows, as Viby. Throws when it can't be done. */
  carry: (step: OrchestratorStep, watch: Watch) => Promise<Carried>;
  /** A step in a few words, for one that waits for the person. */
  words: (step: OrchestratorStep) => string;
  /** Something waits for the person. */
  wants: (entry: WatchEntry) => void;
  /** It is over. Called again after a crash right at the end, so the same watch must not be reported twice. */
  ended: (watch: Watch, report: WatchReport) => void;
  /** VibeForge's lock holds back what goes on by itself. */
  held: () => boolean;
  /** How often Viby may be woken in an hour. */
  perHour: () => number;
}

/** Keys of things that go away by themselves, so what the log says waits for the person can be crossed off. */
const CONDITION = /^(?:prompt|question|limit|ring|stuck|late-in|late-answer|quota):/;
/** The one for "Viby can't be woken". */
const ASLEEP = "asleep";
/** The person has to see to these if Viby did nothing about them. */
const NEVER_LEFT: ReadonlySet<WatchEvent> = new Set(["question", "limit"]);

export class WatchDesk {
  private desk: Desk | null;
  /** The planner call that runs. */
  private thinking: AbortController | null = null;
  private looking: Promise<void> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  /** What the file has: the desk without the time of its last look, and that. */
  private written = { text: "", seenAt: 0 };
  /** The log has been told that it can't be saved. */
  private warned = false;

  constructor(
    private readonly core: ServiceCore,
    private readonly hooks: WatchHooks,
  ) {
    this.desk = this.load();
    this.plan();
  }

  // ---------------------------------------------------------------- the person's side

  /** The watch that is on. */
  current(): Watch | null {
    return this.desk;
  }

  /** The runs it looks after that were open when VibeForge closed: they are opened again without asking. */
  away(): string[] {
    return this.desk?.watched.filter((cli) => !cli.ptyId && !cli.closed).map((cli) => cli.runId) ?? [];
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
    this.desk = {
      id: randomUUID(),
      goal,
      from: now,
      until: watchEnd(input.until, now),
      watched,
      allowed: [...input.allowed],
      threadId: input.threadId,
      log: [],
      wakes: [],
      woken: 0,
      pending: [],
      known: [],
      print: null,
      seenAt: now,
      fails: 0,
      retryAt: 0,
    };
    this.save();
    this.nudge();
    return this.desk;
  }

  /** Another goal, end, set of CLIs or permissions, by the person. Viby hears of it the next time it is woken. */
  change(patch: Partial<Omit<WatchInput, "threadId">>): Watch {
    const desk = this.desk;
    if (!desk) throw new Error("I'm not keeping watch right now.");
    const watched = patch.watched ? this.checked(patch.watched) : desk.watched;
    const goal = patch.goal === undefined ? desk.goal : cutText(patch.goal.trim(), 2000) || desk.goal;
    const now = this.nowMs();
    Object.assign(desk, { goal, watched, ...(patch.until ? { until: watchEnd(patch.until, now) } : {}), ...(patch.allowed ? { allowed: [...patch.allowed] } : {}) });
    this.add({ at: now, what: "changed" });
    // What it knew of its CLIs counts for the goal it had: what is so now is looked at afresh.
    if (patch.goal !== undefined || patch.watched) desk.known = [];
    this.save();
    this.nudge();
    return desk;
  }

  /** Over, now: a call that runs is cut off, and nothing more comes of it. */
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

  private plan(wait = LOOK_MS): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || !this.desk) return;
    this.timer = setTimeout(() => void this.look(), wait);
    this.timer.unref();
  }

  /** Something happened in one of its CLIs, or a message to Viby came in: it is looked at soon. */
  nudge(ptyId?: string): void {
    if (this.desk && (ptyId === undefined || this.covers(ptyId))) this.plan(NUDGE_MS);
  }

  /** Looks at the CLIs, and wakes Viby if that is due. One look at a time; the next one is planned after it. */
  look(): Promise<void> {
    this.looking ??= this.pass()
      .catch((error: unknown) => this.core.options.host.logWarn?.(`Watch: ${error instanceof Error ? error.message : String(error)}`))
      .finally(() => {
        this.looking = null;
        this.plan();
      });
    return this.looking;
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
    const open = desk.watched.filter((cli) => cli.ptyId);
    if (!open.length) {
      // All of them ended: there is nothing left to watch. After a restart they may still come back.
      if (desk.watched.every((cli) => cli.closed)) this.end("gone");
      else this.save();
      return;
    }
    const sight = await this.hooks.sight(open);
    if (this.desk !== desk || this.closed) return;
    this.learn(desk, sight, now);
    if (desk.watched.every((cli) => cli.closed)) {
      this.end("gone");
      return;
    }
    if (this.wakeDue(desk, sight, now)) await this.wake(desk, sight);
    else this.save();
  }

  /** Time in which nobody looked. */
  private gap(desk: Desk, now: number): void {
    if (now - desk.seenAt >= GAP_MS) this.add({ at: now, what: "gap", since: desk.seenAt });
    desk.seenAt = Math.max(desk.seenAt, now);
  }

  /** Finds the CLIs again that are open once more: after a restart, or because the person continued one. */
  private found(desk: Desk, now: number): void {
    for (const cli of desk.watched) {
      if (cli.ptyId) continue;
      const again = this.hooks.find(cli.runId);
      if (!again?.ptyId) continue;
      const restarted = !cli.closed;
      Object.assign(cli, again);
      delete cli.closed;
      // It was cut off in the middle of something, and it waits for a word to go on.
      if (restarted) this.happened({ at: now, what: "restart", name: cli.label });
    }
  }

  /** What is new, what is over, and what Viby should know when it is woken next. */
  private learn(desk: Desk, sight: WatchSight, now: number): void {
    for (const cli of desk.watched) {
      if (!cli.ptyId) continue;
      const seen = sight.clis.find((one) => one.facts.id === cli.ptyId);
      if (seen) cli.label = seen.facts.name;
      else {
        Object.assign(cli, { ptyId: null, closed: true });
        this.happened({ at: now, what: "closed", name: cli.label });
      }
    }
    const current = conditions(sight, now);
    const keys = new Set(current.map((condition) => condition.key));
    const fresh = news(current, new Set(desk.known), now);
    desk.known = [...keys];
    // What the person has seen to meanwhile is off the list, and no longer a reason to wake Viby.
    desk.log = dealtWith(desk.log, (key) => !CONDITION.test(key) || keys.has(key));
    desk.pending = desk.pending.filter((event) => !event.key || keys.has(event.key));
    for (const event of fresh) {
      // An approval is the person's, and no model is needed to tell them of it.
      const theirs = event.what === "prompt" && !desk.allowed.includes("prompts");
      this.happened(event, !theirs);
      if (theirs) this.want({ at: now, name: event.name, detail: event.detail, key: event.key });
    }
  }

  /** Something happened: it goes into the log, and Viby is told of it when it is woken. */
  private happened(event: WatchEntry & { what: WatchEvent; key?: string }, tell = true): void {
    // In the log it has no key: only what waits for the person can be crossed off.
    const { key: _key, ...line } = event;
    this.add(line);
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
    const result = await this.hooks
      .think({
        rules: watchRules({ allowed: desk.allowed, rounds: WATCH_ROUNDS }),
        text: watchFacts({
          goal: desk.goal,
          now,
          until: desk.until,
          events,
          clis: sight.clis.map((cli) => cli.facts),
          messages: sight.messages.map((message) => message.facts),
          rings: sight.rings,
          ...(sight.limits.length ? { limits: sight.limits.map((limit) => limit.text).join("; ") } : {}),
          log: desk.log,
        }),
        rounds: WATCH_ROUNDS,
        watched: desk.watched,
        signal: abort.signal,
      })
      .catch((error: unknown): SideTurnResult => ({ ok: false, why: "failed", detail: error instanceof Error ? error.message : String(error), looked: [], calls: 0 }))
      .finally(() => {
        if (this.thinking === abort) this.thinking = null;
      });
    // Stopped or closed meanwhile: nothing more comes of it.
    if (this.desk !== desk || this.closed || abort.signal.aborted) return;
    if (!result.ok) {
      this.failed(desk, result.detail || result.why);
      return;
    }
    // These are dealt with, whatever comes of the steps: a crash halfway must not have them done twice.
    desk.pending = desk.pending.filter((event) => !events.includes(event));
    Object.assign(desk, { print: null, fails: 0, retryAt: 0 });
    desk.log = dealtWith(desk.log, (key) => key !== ASLEEP);
    this.save();

    const handled = new Set<string>();
    for (const step of result.steps.slice(0, STEPS_MOST)) {
      await this.act(desk, step, handled);
      if (this.desk !== desk || this.closed) return;
    }
    if (result.say) this.add({ at: this.nowMs(), what: "said", detail: result.say });
    // A question or a reached limit that Viby did nothing about is the person's.
    for (const event of events) {
      if (event.key && NEVER_LEFT.has(event.what) && !handled.has(event.key)) this.want({ at: this.nowMs(), name: event.name, detail: event.detail, key: event.key });
    }
    this.save();
  }

  /** One step of Viby's: done when the watch allows it, otherwise noted for the person. */
  private async act(desk: Desk, step: OrchestratorStep, handled: Set<string>): Promise<void> {
    const at = this.nowMs();
    const name = desk.watched.find((cli) => cli.ptyId === step.target)?.label;
    if (step.kind === "talk" && step.action === "person") {
      const key = desk.known.find((known) => known === `question:${step.target}`) ?? `person:${step.target}:${step.prompt}`;
      handled.add(key);
      this.want({ at, name, detail: step.prompt, key });
      return;
    }
    const sequence = step.kind === "key" ? keySequenceFor(step.prompt) : null;
    const interrupts = step.kind === "key" && (!sequence || Boolean(sequence.interrupts) || sequence.data === "\x1b");
    const verdict = watchVerdict(step, desk.allowed, (ptyId) => this.covers(ptyId), interrupts);
    if (!verdict.ok) {
      const words = this.hooks.words(step);
      this.want({ at, name, detail: words, key: `step:${step.kind}:${step.target}:${words}` });
      return;
    }
    try {
      const { started, ...entry } = await this.hooks.carry(step, desk);
      if (step.kind === "talk") {
        handled.add(`question:${step.target}`);
        // Letting two go on names one of the messages that wait; both sides of it are dealt with.
        if (step.action === "go-on") for (const key of desk.known) if (key.startsWith("limit:")) handled.add(key);
      }
      if (this.desk !== desk) return;
      this.add({ at, ...entry });
      if (started && desk.watched.length < WATCH_MOST) desk.watched.push(started);
    } catch (error) {
      if (this.desk !== desk) return;
      this.add({ at, what: "problem", name, detail: `${this.hooks.words(step)}: ${error instanceof Error ? error.message : String(error)}` });
    }
    this.save();
  }

  /** Viby couldn't be woken. What happened is kept for the next try, which comes later each time. */
  private failed(desk: Desk, why: string): void {
    const now = this.nowMs();
    desk.fails += 1;
    desk.retryAt = now + Math.min(RETRY_MS * 2 ** (desk.fails - 1), RETRY_MOST_MS);
    this.add({ at: now, what: "problem", detail: why });
    if (desk.fails >= FAILS_TOLD) this.want({ at: now, detail: why, key: ASLEEP });
    this.save();
  }

  // ---------------------------------------------------------------- the log, and the end

  /** Output of programs can hold secrets, and the log is a file. */
  private clean(text: string): string {
    const short = cutText(text.trim(), DETAIL_MOST);
    return this.core.store.readSettings().security.secretScrubbing ? scrubSecrets(short) : short;
  }

  private add(entry: WatchEntry): boolean {
    const desk = this.desk!;
    const before = desk.log.length;
    const last = desk.log.at(-1);
    desk.log = logged(desk.log, { ...entry, ...(entry.detail ? { detail: this.clean(entry.detail) } : {}) });
    return desk.log.length !== before || desk.log.at(-1) !== last;
  }

  /** Something waits for the person: noted, and said once. */
  private want(entry: Omit<WatchEntry, "what">): void {
    const line: WatchEntry = { ...entry, what: "wants" };
    if (this.add(line)) this.hooks.wants(this.desk!.log.at(-1)!);
  }

  private end(how: WatchEnd): void {
    const desk = this.desk!;
    desk.ended = { how, at: Math.min(this.nowMs(), desk.until) };
    this.thinking?.abort();
    // Saved first: a crash before the report is given gives it at the next start.
    this.save();
    this.desk = null;
    this.plan();
    this.report(desk);
  }

  private report(desk: Desk): void {
    this.hooks.ended(desk, watchReport(desk));
    try {
      fs.rmSync(watchFile(this.core.options.dataRoot), { force: true });
    } catch (error) {
      this.core.options.host.logWarn?.(`Watch: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.core.emit("orchestrator");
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
    const watch = readWatch(raw);
    if (!watch) return null;
    const rest = raw as Partial<Desk>;
    const number = (value: unknown, otherwise: number) => (typeof value === "number" && Number.isFinite(value) ? value : otherwise);
    return {
      ...watch,
      pending: (Array.isArray(rest.pending) ? rest.pending : []).filter((event) => event && typeof event.what === "string" && typeof event.at === "number"),
      known: (Array.isArray(rest.known) ? rest.known : []).filter((key) => typeof key === "string"),
      print: typeof rest.print === "string" ? rest.print : null,
      seenAt: number(rest.seenAt, watch.from),
      fails: number(rest.fails, 0),
      retryAt: number(rest.retryAt, 0),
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
