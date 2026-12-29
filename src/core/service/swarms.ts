import type { Swarm, SwarmAgent } from "../../shared/swarm.js";
import { LOCAL_ENGINE_ID } from "../local.js";
import { swarmLogFor, type SwarmLog } from "../swarm-logs.js";
import type { ServiceCore } from "./core.js";

/** How often a working CLI's sub-agents are looked for, and read. */
const LOOK_MS = 700;
/** One with nothing going on is looked at once in this many looks: sub-agents can outlast their CLI's own turn. */
const IDLE_LOOKS = 5;
/** A CLI that went quiet this lately may still have just started some. */
const QUIET_MS = 5000;
/** With its CLI quiet, a sub-agent that hasn't written for this long was cut off. */
const LOST_MS = 60_000;
/** The most sub-agents kept for one terminal: the latest. */
const MAX_AGENTS = 130;
/** A finished sub-agent keeps the last of what it did. */
const DONE_ENTRIES = 12;
/** In a crowd of more than this, each keeps only its latest steps: the window draws a few and lists the rest. */
const CROWD = 24;
const CROWD_ENTRIES = 6;

export interface SwarmQuery {
  kind: SwarmLog;
  cwd: string;
  /** ms: sub-agents started before this are another sitting's. */
  since: number;
}

/** A sub-agent as its log has it; `touchedAt` is when the log last changed. */
export interface FoundAgent extends SwarmAgent {
  touchedAt: number;
}

/** The sub-agents one session started, by that session's id. */
export interface FoundSwarm {
  root: string;
  agents: FoundAgent[];
}

/** A live CLI whose sub-agents can be read. */
export interface SwarmSession {
  ptyId: string;
  kind: SwarmLog;
  cwd: string;
  startedMs: number;
  /** Working now, or until a moment ago. */
  active: boolean;
  /** The session its log says it is in, once that is known. */
  sessionId: string | null;
}

/**
 * Whose sub-agents these are. The terminal known to be in that session wins; else the only one of
 * its CLI in the folder that is working. Null while two could have started them, or none is at work
 * (someone's CLI outside VibeForge): guessing would put one CLI's agents in another's pane.
 */
export function swarmOwner(found: FoundSwarm, sessions: readonly SwarmSession[]): string | null {
  const known = sessions.find((session) => session.sessionId === found.root);
  if (known) return known.ptyId;
  const first = Math.min(...found.agents.map((agent) => agent.startedAt));
  const could = sessions.filter((session) => session.startedMs <= first + 3000);
  // Known to be in another session: only when nobody else is left (it may have moved on with /clear).
  const open = could.filter((session) => !session.sessionId);
  const pool = open.length ? open : could;
  const working = pool.filter((session) => session.active);
  return working.length === 1 ? working[0].ptyId : null;
}

/** What the window gets of a found agent: one cut off reads as stopped, one finished keeps only its end. */
export function settleAgent({ touchedAt, ...agent }: FoundAgent, active: boolean, now: number, crowd = false): SwarmAgent {
  const keep = (most: number) => agent.entries.slice(-(crowd ? CROWD_ENTRIES : most));
  if (agent.state !== "working") return { ...agent, entries: keep(DONE_ENTRIES) };
  if (!active && now - touchedAt >= LOST_MS) return { ...agent, state: "stopped", endedAt: touchedAt, entries: keep(DONE_ENTRIES) };
  return { ...agent, entries: keep(agent.entries.length) };
}

/**
 * ZERG MODE: while it is on, follows the sub-agents each live CLI starts, from the CLI's own logs,
 * so its pane can show them at work. Off, nothing is looked for or read.
 */
export class SwarmWatch {
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsub: (() => void) | null = null;
  private active = false;
  private looking: Promise<void> | null = null;
  /** Session that started sub-agents → the terminal it runs in. */
  private readonly owners = new Map<string, string>();
  private swarms = new Map<string, Swarm>();
  private shown = "";
  private looks = 0;

  constructor(
    private readonly core: ServiceCore,
    /** The session a run is in, as its log says. */
    private readonly sessionOf: (runId: string) => string | null,
    private readonly onChanged?: (swarms: readonly Swarm[]) => void,
  ) {}

  start(): void {
    if (this.active || !this.core.options.host.swarms) return;
    this.active = true;
    this.unsub = this.core.onChange((topics) => {
      if (topics.includes("settings") || topics.includes("live")) this.syncTimer();
    });
    this.syncTimer();
  }

  private syncTimer(): void {
    const want =
      this.active &&
      Boolean(this.core.options.host.swarms) &&
      this.core.store.readSettings().zergMode &&
      this.sessions(this.core.now().getTime()).length > 0;
    if (want) {
      if (!this.timer) {
        this.timer = setInterval(() => void this.look(), LOOK_MS);
        this.timer.unref?.();
      }
      return;
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.swarms.size || this.owners.size) {
      this.owners.clear();
      this.show(new Map());
    }
  }

  stop(): void {
    this.active = false;
    this.unsub?.();
    this.unsub = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  list(): Swarm[] {
    return [...this.swarms.values()];
  }

  /** Look now (one look at a time). A failure is ignored: the next look tries again. */
  look(): Promise<void> {
    this.looking ??= this.lookOnce()
      .catch(() => undefined)
      .finally(() => {
        this.looking = null;
      });
    return this.looking;
  }

  private sessions(now: number): SwarmSession[] {
    const rows = this.core.store.readEngineRows();
    const sessions: SwarmSession[] = [];
    for (const live of this.core.live.values()) {
      if (!live.runId || (live.kind === "shell" && !live.programEngineId)) continue;
      const run = this.core.store.getRun(live.runId);
      if (!run || run.status !== "running") continue;
      const engine = run.engine === LOCAL_ENGINE_ID ? (run.localHarness ?? "") : run.engine;
      const kind = swarmLogFor(engine, rows.find((row) => row.id === engine)?.bin ?? engine);
      if (!kind) continue;
      const quiet = live.quietAt ? Date.parse(live.quietAt) : NaN;
      sessions.push({
        ptyId: live.ptyId,
        kind,
        cwd: run.cwd,
        startedMs: Date.parse(run.startedAt),
        active: Boolean(live.working) || now - quiet < QUIET_MS,
        sessionId: this.sessionOf(run.id),
      });
    }
    return sessions;
  }

  private async lookOnce(): Promise<void> {
    const read = this.core.options.host.swarms;
    if (!read) return;
    if (!this.core.store.readSettings().zergMode) {
      this.owners.clear();
      this.show(new Map());
      return;
    }
    const now = this.core.now().getTime();
    const sessions = this.sessions(now);
    const live = new Map(sessions.map((session) => [session.ptyId, session]));
    for (const [root, ptyId] of this.owners) if (!live.has(ptyId)) this.owners.delete(root);
    const groups = new Map<string, SwarmSession[]>();
    for (const session of sessions) {
      const key = `${session.kind}\u0000${session.cwd}`;
      groups.set(key, [...(groups.get(key) ?? []), session]);
    }
    const next = new Map<string, Swarm>();
    const all = this.looks++ % IDLE_LOOKS === 0;
    for (const group of groups.values()) {
      const busy = group.some((session) => session.active || this.swarms.get(session.ptyId)?.agents.some((agent) => agent.state === "working"));
      if (!busy && !all) {
        for (const { ptyId } of group) if (this.swarms.has(ptyId)) next.set(ptyId, this.swarms.get(ptyId) as Swarm);
        continue;
      }
      const found = await read({ kind: group[0].kind, cwd: group[0].cwd, since: Math.min(...group.map((session) => session.startedMs)) });
      for (const swarm of found) {
        const ptyId = this.owners.get(swarm.root) ?? swarmOwner(swarm, group);
        if (!ptyId) continue;
        this.owners.set(swarm.root, ptyId);
        const session = live.get(ptyId);
        const agents = swarm.agents.map((agent) => settleAgent(agent, session?.active ?? false, now, swarm.agents.length > CROWD));
        // A CLI that moved to another session (/clear) keeps the agents of both, in order.
        next.set(ptyId, { ptyId, agents: [...(next.get(ptyId)?.agents ?? []), ...agents].sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_AGENTS) });
      }
    }
    this.show(next);
  }

  private show(next: Map<string, Swarm>): void {
    const shown = next.size ? JSON.stringify([...next.values()]) : "";
    if (shown === this.shown) return;
    this.shown = shown;
    this.swarms = next;
    this.onChanged?.([...next.values()]);
    this.core.emit("swarm");
  }
}
