import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { clockNow, subscribeClock } from "./clock.js";
import { coreText } from "./core-text.js";
import type { Key } from "./i18n/index.js";
import { QueryCache, type Failure, type QueryOptions, type Topics } from "./query-cache.js";
import type { DeskEvents, Method, MethodArgs, MethodResult, PlanSummary, Topic, UsageSummary, VibeForgeBridge } from "../shared/api.js";

declare global {
  interface Window {
    vibeforge?: VibeForgeBridge;
  }
}

function bridge(): VibeForgeBridge {
  if (!window.vibeforge) throw new Error("VibeForge's bridge is missing. Open this page through the app.");
  return window.vibeforge;
}

/** Electron wraps errors from the main process; keep only the part a person should read, in their language. */
export function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return coreText(raw.replace(/^Error invoking remote method '[^']+': /, "").replace(/^Error: /, ""));
}

export function call<K extends Method>(method: K, ...args: MethodArgs<K>): Promise<MethodResult<K>> {
  return bridge().call(method, ...args) as Promise<MethodResult<K>>;
}

export function on<K extends keyof DeskEvents>(event: K, listener: (payload: DeskEvents[K]) => void): () => void {
  return bridge().on(event, listener as (payload: unknown) => void);
}

/** Whether the VibeForge window has the keyboard. */
export function useWindowFocused(): boolean {
  const [focused, setFocused] = useState(() => document.hasFocus());
  useEffect(() => {
    const update = () => setFocused(document.hasFocus());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
    };
  }, []);
  return focused;
}

/** Mark <html> with `unfocused` while the window doesn't have the keyboard: the glow holds still then. */
export function markWindowFocus(): void {
  const mark = () => document.documentElement.classList.toggle("unfocused", !document.hasFocus());
  mark();
  window.addEventListener("focus", mark);
  window.addEventListener("blur", mark);
}

export function pathForFile(file: File): string {
  try {
    return bridge().pathForFile(file);
  } catch {
    return "";
  }
}

// ------------------------------------------------------------------ PTY fan-out
// One IPC listener for all terminal output, routed to the terminals that care.

type DataListener = (event: DeskEvents["pty-data"]) => void;
type ExitListener = (event: DeskEvents["pty-exit"]) => void;
const dataListeners = new Map<string, Set<DataListener>>();
const exitListeners = new Map<string, Set<ExitListener>>();
const exitedPtys = new Map<string, DeskEvents["pty-exit"]>();
let ptyWired = false;

function wirePty(): void {
  if (ptyWired || typeof window === "undefined" || !window.vibeforge) return;
  ptyWired = true;
  on("pty-data", (event) => {
    for (const listener of dataListeners.get(event.ptyId) ?? []) listener(event);
  });
  on("pty-exit", (event) => {
    exitedPtys.set(event.ptyId, event);
    if (exitedPtys.size > 500) exitedPtys.delete(exitedPtys.keys().next().value!);
    for (const listener of exitListeners.get(event.ptyId) ?? []) listener(event);
  });
}

export function onPtyData(ptyId: string, listener: DataListener): () => void {
  wirePty();
  const set = dataListeners.get(ptyId) ?? new Set();
  set.add(listener);
  dataListeners.set(ptyId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) dataListeners.delete(ptyId);
  };
}

export function onPtyExit(ptyId: string, listener: ExitListener): () => void {
  wirePty();
  const known = exitedPtys.get(ptyId);
  if (known) queueMicrotask(() => listener(known));
  const set = exitListeners.get(ptyId) ?? new Set();
  set.add(listener);
  exitListeners.set(ptyId, set);
  return () => {
    set.delete(listener);
    if (set.size === 0) exitListeners.delete(ptyId);
  };
}

export function ptyExitInfo(ptyId: string): DeskEvents["pty-exit"] | null {
  return exitedPtys.get(ptyId) ?? null;
}

// ------------------------------------------------------------------ shared query cache
// Each query is keyed, fetched once for every component that reads it, and refetched when the
// main process reports a change to one of the topics its readers follow (query-cache.ts).

let cache = new QueryCache(errorText);
let changesWired = false;
const resetListeners = new Set<() => void>();

/** Register a cleanup hook for auxiliary renderer caches that must clear alongside `resetQueryCache` (e.g. App Lock). */
export function onResetQueryCache(listener: () => void): () => void {
  resetListeners.add(listener);
  return () => resetListeners.delete(listener);
}

/** Drop all cached renderer queries (e.g. when App Lock engages) so workspace data is not retained in memory. */
export function resetQueryCache(): void {
  cache = new QueryCache(errorText);
  for (const listener of resetListeners) listener();
}

function wireChanges(): void {
  if (changesWired || typeof window === "undefined" || !window.vibeforge) return;
  changesWired = true;
  on("changed", (topics) => invalidate(topics));
  // Relative times, next fires and the two-day inbox window move on their own.
  setInterval(() => {
    if (typeof document === "undefined" || !document.hidden) cache.refresh();
  }, 30_000);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) {
        cache.refresh();
        for (const entry of minuteReloads.values()) void entry.reload();
      }
    });
  }
}

export function invalidate(topics: Topic[]): void {
  cache.invalidate(topics);
}

export interface Query<T> {
  data: T | undefined;
  /** Why the last read failed. `data` is then what was read before, if anything was. */
  error: string | null;
  loaded: boolean;
  reload: () => Promise<void>;
  key: string | null;
  /** What it reads, in words for a failed read (an i18n key), when it was given one. */
  what: Key | null;
}

/** Options for a query the window names when it fails to read. */
export interface NamedQueryOptions extends QueryOptions {
  what?: Key;
}

/**
 * Read `key` through the shared cache. `topics` can depend on what was read last (a run follows
 * its terminal only while it runs); the query is read again when one of them changes.
 */
export function useQuery<T>(
  key: string | null,
  topics: Topic[] | ((data: T | undefined) => Topic[]),
  fetcher: () => Promise<T>,
  options?: NamedQueryOptions,
): Query<T> {
  wireChanges();
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;
  const entry = key ? cache.entry(key, topics as Topics, () => fetcherRef.current(), options) : null;
  const wanted = entry?.topics ?? NO_TOPICS;
  const follow = wanted.join(" ");
  // A new key or a new set of topics subscribes again.
  const subscribe = useCallback((notify: () => void) => (entry ? cache.subscribe(entry, notify, wanted) : () => undefined), [key, follow]);
  const getSnapshot = () => entry?.snapshot ?? EMPTY;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const reload = useCallback(() => (entry ? cache.load(entry) : Promise.resolve()), [entry]);
  return { data: snapshot.data as T | undefined, error: snapshot.error, loaded: snapshot.loaded, reload, key, what: options?.what ?? null };
}

/**
 * Named reads that failed while something reads them, and that no view shows in place: the
 * window lists these, so a list that couldn't load never looks like an empty one.
 */
export function useLoadFailures(): ReadonlyArray<Failure & { what: Key }> {
  return useSyncExternalStore(subscribeFailures, () => cache.failures()) as ReadonlyArray<Failure & { what: Key }>;
}

const subscribeFailures = (listener: () => void) => cache.onFailures(listener);

/** Read again every query whose last read failed. */
export function retryFailedLoads(): Promise<void> {
  return cache.retry();
}

/** While `shown`, this view says itself that `key` failed to load, and the window-wide list leaves it out. */
export function useLoadShownHere(key: string | null, shown: boolean): void {
  useEffect(() => (key && shown ? cache.showHere(key) : undefined), [key, shown]);
}

const EMPTY = { data: undefined, error: null, loaded: false };
const NO_TOPICS: readonly Topic[] = [];

/** `value`, once it has stopped changing for `ms`: for search boxes that ask the main process. */
export function useDebounced<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/** Re-render on an interval, for clocks and relative times. */
export function useNow(intervalMs = 15_000): number {
  // One shared clock per interval (clock.ts), however many of these are on screen.
  const subscribe = useCallback((listener: () => void) => subscribeClock(intervalMs, listener), [intervalMs]);
  const snap = () => clockNow(intervalMs);
  return useSyncExternalStore(subscribe, snap, snap);
}

// ------------------------------------------------------------------ common queries

// Each list a person keeps is named (`what`), so a read of it that fails is said in the window.
// Strictly event-driven lists opt out of the 30 s background refresh (`poll: false`) so idle windows stay silent.
export const useEngines = () => useQuery("engines", ["engines", "settings"], () => call("engines.list"), { what: "load.engines" });
export const useAccounts = () => useQuery("accounts", ["accounts", "engines"], () => call("accounts.list"), { what: "load.accounts", poll: false });
export const useSettings = () => useQuery("settings", ["settings"], () => call("settings.get"), { what: "load.settings", poll: false });
export const useAgents = () => useQuery("agents", ["agents"], () => call("agents.list"), { what: "load.agents", poll: false });
export const useSkills = () => useQuery("skills", ["skills"], () => call("skills.list"), { what: "load.skills", poll: false });
// FolderTurns emits "tasks"/"routines" when queue state shifts; dropping "working" prevents high-frequency CLI spinner refetches.
export const useRoutines = () => useQuery("routines", ["routines", "runs", "agents", "engines", "live"], () => call("routines.list"), { what: "load.routines" });
export const useTasks = () => useQuery("tasks", ["tasks", "runs", "agents", "workspaces", "engines", "live"], () => call("tasks.list"), { what: "load.tasks" });
export const useWorkspaces = () => useQuery("workspaces", ["workspaces"], () => call("workspaces.list"), { what: "load.workspaces", poll: false });
/** settings.json, engines.json, workspaces.json or chats.json that can't be read right now (the window lists them). */
export const useUnreadableFiles = () => useQuery("unreadable", ["unreadable"], () => call("files.unreadable"));
// The agents, skills, routines and tasks those lists left out because they couldn't be read (LoadState's UnreadableFiles names them).
export const useUnreadableItems = () => useQuery("unreadable-items", ["agents", "skills", "routines", "tasks"], () => call("library.unreadable"));
// Runs git status in every workspace: only the list and finished runs change what it reports (the 30 s poll
// catches edits). Sync, Viby and task events come many times a second and would keep git running back to back.
// Not read at all while `shown` is false: Code stays mounted when another view is on screen.
export const useWorkspaceStatus = (shown = true) => useQuery(shown ? "workspace-status" : null, ["workspaces", "runs"], () => call("workspaces.status"));
export const useOrchestrator = () =>
  useQuery("orchestrator", ["orchestrator", "rambles", "settings", "engines", "workspaces", "live", "proactive"], () => call("orchestrator.get"), {
    what: "load.viby",
    poll: false,
  });
export const useProactiveVoice = () => useQuery("proactive", ["proactive", "orchestrator", "settings"], () => call("proactive.view"));
export const useRambles = () => useQuery("rambles", ["rambles", "workspaces"], () => call("rambles.list"));
export const useInbox = () => useQuery("inbox", ["runs"], () => call("runs.inbox"), { what: "load.inbox" });
export const useSwarms = () => useQuery("swarms", ["swarm"], () => call("swarms.list"));
export const useLive = () => useQuery("live", ["live", "working"], () => call("live.list"));
/** Sync between machines: follows what the engine reports, and the switch in Settings. */
export const useSync = () => useQuery("sync", ["sync", "settings", "workspaces"], () => call("sync.view"));
// Polled: most of it is fixed while VibeForge runs, but whether the terminal host is up isn't.
export const useAppInfo = () => useQuery("app-info", [], () => call("app.info"));
export const useUpdate = () => useQuery("updates", ["updates"], () => call("updates.get"));
export const useActivity = () => useQuery("activity", ["settings", "workspaces", "runs"], () => call("activity.get"));
export const useSecurityStatus = () => useQuery("security-status", ["security", "settings", "sync", "live"], () => call("security.status"));
export const useRemoteMachines = () => useQuery("remote-machines", ["remote", "settings", "security"], () => call("remote.list"));

/**
 * Reload a query every minute, with one timer for the key however many components read it. The
 * cache's own 30-second refresh is off for these (poll: false), so each is read once a minute.
 */
const minuteReloads = new Map<string, { readers: number; reload: () => Promise<void>; timer: ReturnType<typeof setInterval> }>();

function useEveryMinute(key: string, reload: () => Promise<void>): void {
  useEffect(() => {
    let shared = minuteReloads.get(key);
    if (!shared) {
      const made = {
        readers: 0,
        reload,
        timer: setInterval(() => {
          if (typeof document === "undefined" || !document.hidden) void made.reload();
        }, 60_000),
      };
      minuteReloads.set(key, made);
      shared = made;
    }
    shared.readers += 1;
    shared.reload = reload;
    const mine = shared;
    return () => {
      mine.readers -= 1;
      if (mine.readers > 0) return;
      clearInterval(mine.timer);
      minuteReloads.delete(key);
    };
  }, [key, reload]);
}

/**
 * What makes the window read token usage again, besides the minute. Not "sync": that fires for
 * every file Syncthing moves, and reading the logs on each one fed a loop (3.22.0 to 3.24.0).
 * Pooled counts arriving from a paired machine have a topic of their own.
 */
export const USAGE_TOPICS: Topic[] = ["settings", "runs", "usage"];

/** Token usage from the CLIs' logs (and paired Sync machines when pooled), read again every minute and whenever a run changes or pooled counts arrive. */
export function useUsage(): Query<UsageSummary | null> {
  const query = useQuery("usage", USAGE_TOPICS, () => call("usage.summary"), { poll: false });
  useEveryMinute("usage", query.reload);
  return query;
}
/**
 * How much of each coding plan is used, checked every minute and whenever a run ends. The main
 * process asks the providers at most every few minutes; `refresh` asks them now.
 */
export function usePlans(): Query<PlanSummary | null> & { refresh: () => Promise<void> } {
  const query = useQuery("plans", ["settings", "runs", "accounts"], () => call("plans.summary"), { poll: false });
  const { reload } = query;
  useEveryMinute("plans", reload);
  const refresh = useCallback(async () => {
    await call("plans.summary", true);
    await reload();
  }, [reload]);
  return { ...query, refresh };
}
export const useChats = (agentId: string | null | undefined) =>
  useQuery(`chats:${agentId === undefined ? "*" : (agentId ?? "none")}`, ["chats", "runs", "live"], () => call("chats.list", agentId === undefined ? {} : { agentId }), {
    what: "load.chats",
  });
