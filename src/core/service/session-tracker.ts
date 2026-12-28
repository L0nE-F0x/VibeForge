import { resumeArgsForEngine } from "../external-sessions.js";
import { LOCAL_ENGINE_ID } from "../local.js";
import { replyLogFor, type ReplyLog } from "../replies.js";
import { matchSessionLogs, resumeArgsFor, sessionGroup, sessionIdFromArgs, sessionIdOf, type SessionLog, type TrackedRun } from "../session-ids.js";
import type { ServiceCore } from "./core.js";

/** How often live CLIs' session logs are looked at. */
const LOOK_MS = 8000;

type HostProcessSessionHook = (opts: { pid: number; engineId: string; engineBin?: string }) => Promise<string | null> | string | null;

/**
 * Keeps each live run's exact session on its record while it runs (`resumeArgs`), read from the
 * CLI's open file descriptors / argv and its own session log, so a run cut off by VibeForge closing
 * reopens the session it was in. A CLI killed at quit or crash often never prints its "--resume <id>"
 * line, and the folder's latest session is the wrong one when two or more agents share a folder.
 */
export class SessionTracker {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Each log's mtime at the last look, to see which grew since. */
  private before = new Map<string, number>();
  /** Each live run's log, as matched so far. */
  private files = new Map<string, string>();
  /** Each live run's session ID resolved directly from its PID tree (`argv` / `/proc/<pid>/fd`). */
  private pidSessions = new Map<string, string>();
  /** Per folder (sessionGroup), when its logs were last looked at. */
  private looks = new Map<string, number>();
  /** Unowned logs first seen during a multi-active collision; kept eligible on subsequent looks until claimed or matched. */
  private deferred = new Set<string>();
  private looking: Promise<void> | null = null;

  constructor(private readonly core: ServiceCore) {}

  private hostPidHook(): HostProcessSessionHook | undefined {
    return (this.core.options.host as { resolveProcessSessionId?: HostProcessSessionHook }).resolveProcessSessionId;
  }

  start(): void {
    if (this.timer || (!this.core.options.host.sessionLogs && !this.hostPidHook())) return;
    this.timer = setInterval(() => void this.look(), LOOK_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Look now (one look at a time); resolves when done. A failure is ignored: the next look tries again. */
  look(): Promise<void> {
    this.looking ??= this.lookOnce()
      .catch(() => undefined)
      .finally(() => {
        this.looking = null;
      });
    return this.looking;
  }

  /** The session a live run is in, as its PID or log says; null until it has been matched to one. */
  sessionId(runId: string): string | null {
    const byPid = this.pidSessions.get(runId);
    if (byPid) return byPid;
    const file = this.files.get(runId);
    const run = this.core.store.getRun(runId);
    const kind = run ? this.kindOf(run.engine, run.localHarness) : null;
    if (file && kind) {
      const fromFile = sessionIdOf(kind, file);
      if (fromFile) return fromFile;
    }
    return sessionIdFromArgs(run?.resumeArgs);
  }

  /** When a live run's own log had last been written to, at the last look (ms); null until it has been matched to one. */
  wroteAt(runId: string): number | null {
    const file = this.files.get(runId);
    return file ? (this.before.get(file) ?? null) : null;
  }

  private kindOf(engine: string, localHarness: string | null | undefined): ReplyLog | null {
    if (engine === LOCAL_ENGINE_ID) return localHarness ? replyLogFor(localHarness, localHarness) : null;
    const row = this.core.store.readEngineRows().find((item) => item.id === engine);
    return replyLogFor(engine, row?.bin ?? engine);
  }

  private async resolveByPid(): Promise<Set<string>> {
    const resolvedRunIds = new Set<string>();
    const pidHook = this.hostPidHook();
    if (!pidHook) return resolvedRunIds;
    const rows = this.core.store.readEngineRows();
    for (const session of this.core.live.values()) {
      if (!session.runId || !(session.pid > 0)) continue;
      if (session.kind === "shell" && !session.programEngineId) continue;
      const run = this.core.store.getRun(session.runId);
      if (!run || run.status !== "running") continue;
      if (run.resumeArgs?.length && this.pidSessions.has(run.id)) {
        resolvedRunIds.add(run.id);
        continue;
      }
      const engineId = run.engine === LOCAL_ENGINE_ID ? (run.localHarness ?? run.engine) : (session.programEngineId ?? run.engine);
      const row = rows.find((item) => item.id === engineId);
      let foundId: string | null = null;
      try {
        foundId = await pidHook({ pid: session.pid, engineId, engineBin: row?.bin });
      } catch {
        foundId = null;
      }
      if (!foundId) continue;
      // Refuse an ID already held by an unrelated live peer session (e.g. a locked conversation).
      if (this.core.isSessionIdHeldByLivePeer(foundId, run.id)) continue;
      this.pidSessions.set(run.id, foundId);
      resolvedRunIds.add(run.id);
      const kind = this.kindOf(run.engine, run.localHarness);
      const exact = (kind ? resumeArgsFor(kind, foundId) : null) ?? (resumeArgsForEngine(engineId, foundId, undefined, row?.bin).exact ? resumeArgsForEngine(engineId, foundId, undefined, row?.bin).resumeArgs : null);
      if (!exact) continue;
      const latest = this.core.store.getRun(run.id);
      if (!latest || latest.status !== "running" || sameArgs(latest.resumeArgs, exact)) continue;
      this.core.store.saveRun({ ...latest, resumeArgs: exact });
    }
    return resolvedRunIds;
  }

  private async lookOnce(): Promise<void> {
    const pidResolved = await this.resolveByPid();
    const liveRunIds = new Set<string>();
    for (const session of this.core.live.values()) {
      if (session.runId) liveRunIds.add(session.runId);
    }
    for (const runId of [...this.pidSessions.keys()]) if (!liveRunIds.has(runId)) this.pidSessions.delete(runId);

    const find = this.core.options.host.sessionLogs;
    if (!find) return;
    const now = this.core.now().getTime();
    const runs: TrackedRun[] = [];
    for (const session of this.core.live.values()) {
      if (!session.runId) continue;
      if (session.kind === "shell" && !session.programEngineId) continue;
      const run = this.core.store.getRun(session.runId);
      if (!run || run.status !== "running") continue;
      const kind = this.kindOf(run.engine, run.localHarness);
      if (!kind || kind === "opencode" || kind === "agy") continue;
      const quiet = session.quietAt ? Date.parse(session.quietAt) : NaN;
      const startedMs = Date.parse(run.startedAt);
      // Worked since its folder was last looked at (or since it started).
      const since = Math.max(this.looks.get(sessionGroup(kind, run.cwd)) ?? 0, startedMs);
      runs.push({
        runId: run.id,
        kind,
        cwd: run.cwd,
        startedMs,
        active: Boolean(session.working) || (Number.isFinite(quiet) && quiet >= since - 1000),
        file: this.files.get(run.id) ?? null,
      });
    }
    const trackedIds = new Set(runs.map((run) => run.runId));
    for (const runId of [...this.files.keys()]) if (!trackedIds.has(runId)) this.files.delete(runId);
    // Only folders where something may have changed: one of their runs worked since the last look.
    const groups = new Map<string, TrackedRun[]>();
    for (const run of runs) {
      const key = sessionGroup(run.kind, run.cwd);
      groups.set(key, [...(groups.get(key) ?? []), run]);
    }
    const logs = new Map<string, SessionLog[]>();
    const looked: TrackedRun[] = [];
    for (const [key, group] of groups) {
      if (!group.some((run) => run.active)) continue;
      const earliest = Math.min(...group.map((run) => run.startedMs));
      const foundLogs = await find({ kind: group[0].kind, cwd: group[0].cwd, since: earliest });
      logs.set(key, foundLogs);
      // Seed `run.file` from PID-resolved session IDs when present on disk so sibling runs can
      // disambiguate remaining logs immediately even when 2+ peers are active concurrently.
      for (const run of group) {
        if (run.file) continue;
        const knownId = this.pidSessions.get(run.runId) ?? sessionIdFromArgs(this.core.store.getRun(run.runId)?.resumeArgs);
        if (!knownId) continue;
        const hit = foundLogs.find((log) => sessionIdOf(run.kind, log.file) === knownId);
        if (hit) {
          run.file = hit.file;
          this.files.set(run.runId, hit.file);
        }
      }
      looked.push(...group);
    }
    if (!looked.length) return;
    const claimedIds = this.core.claimedSessionIds();
    const effectiveBefore = new Map(this.before);
    for (const file of this.deferred) {
      if (!effectiveBefore.has(file)) effectiveBefore.set(file, 0);
    }
    // A log first seen now counts as grown if it changed since its folder was last looked at.
    const matched = matchSessionLogs(looked, logs, effectiveBefore, this.looks, claimedIds);
    const matchedFiles = new Set(matched.values());
    for (const [key, list] of logs.entries()) {
      const group = groups.get(key) ?? [];
      const unmatchedActive = group.filter((run) => run.active && !matched.has(run.runId) && !pidResolved.has(run.runId));
      // Always advance folder look timestamp so idle peers stop counting as active on the next tick.
      this.looks.set(key, now);
      for (const log of list) {
        if (unmatchedActive.length <= 1 || matchedFiles.has(log.file)) {
          this.before.set(log.file, log.mtimeMs);
          this.deferred.delete(log.file);
        } else if (!this.before.has(log.file)) {
          this.deferred.add(log.file);
        }
      }
    }
    if (this.looks.size > 500) this.looks = new Map([...this.looks].slice(-250));
    if (this.before.size > 2000) this.before = new Map([...this.before].slice(-1000));
    if (this.deferred.size > 1000) this.deferred = new Set([...this.deferred].slice(-500));
    for (const run of looked) {
      const file = matched.get(run.runId);
      if (!file || file === run.file) continue;
      this.files.set(run.runId, file);
      const id = sessionIdOf(run.kind, file);
      const args = id ? resumeArgsFor(run.kind, id) : null;
      if (!args) continue;
      const latest = this.core.store.getRun(run.runId);
      if (!latest || latest.status !== "running" || sameArgs(latest.resumeArgs, args)) continue;
      this.core.store.saveRun({ ...latest, resumeArgs: args });
    }
  }
}

function sameArgs(a: readonly string[] | null | undefined, b: readonly string[]): boolean {
  return Boolean(a) && a?.length === b.length && a.every((item, index) => item === b[index]);
}
