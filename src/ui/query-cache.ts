import type { Topic } from "../shared/api.js";

// The shared query cache behind useQuery, kept apart from React and the bridge so it can be
// tested on its own. Each query is keyed, fetched once for every component that reads it, and
// refetched when the main process reports a change to one of the topics its readers follow.

export interface Snapshot {
  data: unknown;
  error: string | null;
  loaded: boolean;
}

export interface QueryOptions {
  /** Kept once nobody reads it (the default). Searches and run bundles say no: one per text or run adds up. */
  keep?: boolean;
  /** Read again by the 30 s refresh (the default). A run's files don't move with the clock. */
  poll?: boolean;
  /**
   * What the query reads, for the window to name when the read fails (an i18n key). A failed
   * read with one is listed in failures() until it reads again, so a list that couldn't load
   * never passes for an empty one.
   */
  what?: string;
}

/** A read that failed, for someone who is reading it. */
export interface Failure {
  key: string;
  what: string;
  error: string;
  /** Earlier data is still on screen: the last read failed, not the first. */
  stale: boolean;
}

/** The topics a query follows, or a choice made from what it read last. */
export type Topics = readonly Topic[] | ((data: unknown) => readonly Topic[]);

export interface Entry {
  key: string;
  /** What the last render asked for, for while nobody is subscribed. */
  topics: readonly Topic[];
  fetcher: () => Promise<unknown>;
  keep: boolean;
  poll: boolean;
  what: string | null;
  data: unknown;
  error: string | null;
  /** Fresh: no change reported since the last read. */
  loaded: boolean;
  inflight: Promise<void> | null;
  stale: boolean;
  /** Each reader and the topics it follows. */
  subscribers: Map<() => void, readonly Topic[]>;
  snapshot: Snapshot;
}

/** Entries nobody reads that are not kept stay this long, so going back to one doesn't load it again. */
export const IDLE_KEEP = 8;

/**
 * Equal for data that came over IPC: plain objects, arrays and primitives. Anything else counts
 * as changed unless it is the same object, so a reader is never left on old data.
 */
export function sameData(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    // Compare tail-first: append-heavy streams (turns, runs, messages) usually mutate at the end.
    for (let index = a.length - 1; index >= 0; index -= 1) if (!sameData(a[index], b[index])) return false;
    return true;
  }
  if (Array.isArray(b) || !isPlain(a) || !isPlain(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(b, key) || !sameData((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])) return false;
  }
  return true;
}

/**
 * Reconciles `next` against `prev` without mutating either value, preserving the exact object and
 * array references of every unchanged subtree. When the root itself is deeply equal to `prev`,
 * returns `prev` itself so readers skip re-rendering entirely.
 */
export function reconcileData<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return prev as T;
  if (typeof prev !== "object" || typeof next !== "object" || prev === null || next === null) return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev)) return next;
    const nextLen = next.length;
    const prevLen = prev.length;
    let allSame = prevLen === nextLen;
    let reusedAny = false;
    const out = new Array<unknown>(nextLen);
    for (let index = 0; index < nextLen; index += 1) {
      const nextItem = next[index];
      if (index < prevLen) {
        const prevItem = prev[index];
        const merged = reconcileData(prevItem, nextItem);
        out[index] = merged;
        if (!Object.is(merged, prevItem)) allSame = false;
        if (!Object.is(merged, nextItem)) reusedAny = true;
      } else {
        out[index] = nextItem;
        allSame = false;
      }
    }
    if (allSame) return prev as unknown as T;
    return (reusedAny ? out : next) as T;
  }
  if (Array.isArray(prev) || !isPlain(prev) || !isPlain(next)) return next;
  const prevRec = prev as Record<string, unknown>;
  const nextRec = next as Record<string, unknown>;
  const nextKeys = Object.keys(nextRec);
  let prevKeyCount = 0;
  for (const key in prevRec) {
    if (Object.hasOwn(prevRec, key)) prevKeyCount += 1;
  }
  let allSame = prevKeyCount === nextKeys.length;
  let reusedAny = false;
  const out: Record<string, unknown> = Object.getPrototypeOf(next) === null ? Object.create(null) : {};
  for (const key of nextKeys) {
    const nextVal = nextRec[key];
    if (Object.hasOwn(prevRec, key)) {
      const prevVal = prevRec[key];
      const merged = reconcileData(prevVal, nextVal);
      out[key] = merged;
      if (!Object.is(merged, prevVal)) allSame = false;
      if (!Object.is(merged, nextVal)) reusedAny = true;
    } else {
      out[key] = nextVal;
      allSame = false;
    }
  }
  if (allSame) return prev as unknown as T;
  return (reusedAny ? out : next) as T;
}

function isPlain(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export class QueryCache {
  private readonly entries = new Map<string, Entry>();
  /** Unkept entries nobody reads, oldest first. */
  private readonly idle = new Set<Entry>();
  /** Keys whose failure a view shows in place, so the window-wide list leaves them out. */
  private readonly shown = new Map<string, number>();
  private failing: readonly Failure[] = [];
  private readonly failureListeners = new Set<() => void>();

  constructor(private readonly describe: (error: unknown) => string) {}

  /** The entry for `key`, made on first use. The latest render's topics, fetcher and options win. */
  entry(key: string, topics: Topics, fetcher: () => Promise<unknown>, options: QueryOptions = {}): Entry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = {
        key,
        topics: [],
        fetcher,
        keep: true,
        poll: true,
        what: null,
        data: undefined,
        error: null,
        loaded: false,
        inflight: null,
        stale: false,
        subscribers: new Map(),
        snapshot: { data: undefined, error: null, loaded: false },
      };
      this.entries.set(key, entry);
    }
    entry.topics = typeof topics === "function" ? topics(entry.snapshot.data) : topics;
    entry.fetcher = fetcher;
    entry.keep = options.keep ?? true;
    entry.poll = options.poll ?? true;
    // A reader that doesn't name it (a card reading the same key) doesn't take the name away.
    entry.what = options.what ?? entry.what;
    return entry;
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }

  subscribe(entry: Entry, notify: () => void, topics: readonly Topic[]): () => void {
    this.idle.delete(entry);
    // Dropped while its reader was away for a moment (StrictMode does that): it comes back.
    if (!this.entries.has(entry.key)) this.entries.set(entry.key, entry);
    entry.subscribers.set(notify, topics);
    if (!entry.loaded && !entry.inflight) void this.load(entry);
    if (entry.error) this.recount();
    return () => {
      entry.subscribers.delete(notify);
      if (!entry.subscribers.size && !entry.keep) this.rest(entry);
      if (entry.error) this.recount();
    };
  }

  load(entry: Entry): Promise<void> {
    if (entry.inflight) {
      entry.stale = true;
      return entry.inflight;
    }
    entry.stale = false;
    let changed = false;
    entry.inflight = entry
      .fetcher()
      .then(
        (data) => {
          // Most reads find nothing new; when a subtree changed, structural sharing preserves
          // unchanged item and section references so memoized consumers skip re-rendering.
          const shown = entry.snapshot;
          if (shown.loaded && shown.error === null) {
            const reconciled = reconcileData(shown.data, data);
            changed = !Object.is(reconciled, shown.data);
            if (changed) entry.data = reconciled;
          } else {
            changed = true;
            entry.data = data;
          }
          entry.error = null;
        },
        (error: unknown) => {
          const text = this.describe(error);
          changed = !entry.snapshot.loaded || entry.snapshot.error !== text;
          entry.error = text;
        },
      )
      .finally(() => {
        // Changed while this read was out and nobody is reading: what it brought is already old,
        // so whoever reads next starts a fresh read.
        entry.loaded = !(entry.stale && !entry.subscribers.size);
        entry.inflight = null;
        if (changed) this.publish(entry);
        if (entry.stale && entry.subscribers.size) void this.load(entry);
      });
    return entry.inflight;
  }

  /** The main process changed these topics: read again what someone follows, mark the rest. */
  invalidate(topics: readonly Topic[]): void {
    for (const entry of this.entries.values()) {
      if (!follows(entry, topics)) continue;
      if (entry.subscribers.size) void this.load(entry);
      else {
        entry.loaded = false;
        if (entry.inflight) entry.stale = true;
      }
    }
  }

  /** The periodic refresh: relative times, next fires and the inbox window move on their own. */
  refresh(): void {
    for (const entry of this.entries.values()) if (entry.poll && entry.subscribers.size) void this.load(entry);
  }

  /**
   * Named reads that failed and someone is reading, oldest first. The same array until one
   * starts or stops failing, so a reader of it renders only then.
   */
  failures(): readonly Failure[] {
    return this.failing;
  }

  /** Hear when failures() changes. */
  onFailures(listener: () => void): () => void {
    this.failureListeners.add(listener);
    return () => this.failureListeners.delete(listener);
  }

  /** Read again everything whose last read failed and someone is reading. */
  retry(): Promise<void> {
    const failed = [...this.entries.values()].filter((entry) => entry.error !== null && entry.subscribers.size);
    return Promise.all(failed.map((entry) => this.load(entry))).then(() => undefined);
  }

  /** A view shows `key`'s failure itself while this is held: the window-wide list leaves it out. */
  showHere(key: string): () => void {
    this.shown.set(key, (this.shown.get(key) ?? 0) + 1);
    this.recount();
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const left = (this.shown.get(key) ?? 1) - 1;
      if (left > 0) this.shown.set(key, left);
      else this.shown.delete(key);
      this.recount();
    };
  }

  private publish(entry: Entry): void {
    const wasFailing = entry.snapshot.error !== null;
    entry.snapshot = { data: entry.data, error: entry.error, loaded: entry.loaded };
    for (const notify of entry.subscribers.keys()) notify();
    if (wasFailing || entry.error !== null) this.recount();
  }

  private recount(): void {
    const next: Failure[] = [];
    for (const entry of this.entries.values()) {
      if (entry.error === null || !entry.what || !entry.subscribers.size || this.shown.has(entry.key)) continue;
      next.push({ key: entry.key, what: entry.what, error: entry.error, stale: entry.data !== undefined });
    }
    if (sameData(next, this.failing)) return;
    this.failing = next;
    for (const listener of this.failureListeners) listener();
  }

  private rest(entry: Entry): void {
    this.idle.delete(entry);
    this.idle.add(entry);
    while (this.idle.size > IDLE_KEEP) {
      const oldest = this.idle.values().next().value!;
      this.idle.delete(oldest);
      if (!oldest.subscribers.size && this.entries.get(oldest.key) === oldest) this.entries.delete(oldest.key);
    }
  }
}

/** Whether a change to `topics` concerns the entry: any reader's topics, or the last render's with none. */
function follows(entry: Entry, topics: readonly Topic[]): boolean {
  const lists = entry.subscribers.size ? entry.subscribers.values() : [entry.topics];
  for (const list of lists) if (list.some((topic) => topics.includes(topic))) return true;
  return false;
}
