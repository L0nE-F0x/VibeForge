import fs from "node:fs";
import path from "node:path";
import { readPlainFile, removeInside, writeFileAtomic } from "../fsx.js";
import { bare, type PeerUsageInput, type Tokens, type UsageDays, type UsageLocalSnapshot } from "../usage.js";
import type { Peer } from "./library.js";
import { cleanName } from "./link.js";
import { deviceId } from "./protocol.js";

// Daily token usage shared across paired machines when opted in (Settings → Usage and activity).
//
// Like synced agents and skills, this rides in the small private link folder two paired machines
// already keep between them (`<link>/usage/<deviceId>.json`), one writer per file, so Syncthing
// never sees two machines edit the same file and never creates a conflict copy. Each machine only
// ever publishes its own local counts, and pools paired machines' counts at read time without
// touching its own `usage-days.json` ledger — so turning pooling off immediately returns to this
// machine's own numbers.

export interface UsageSyncFile {
  v: 1;
  id: string;
  name: string;
  days: UsageDays;
  lastAt?: Record<string, string>;
  zone?: string;
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Nine CLIs are counted today; a paired machine on a newer VibeForge may know a few more. */
const MAX_SOURCES = 16;
const MAX_DAYS_PER_SOURCE = 4000;
const MAX_MODELS_PER_DAY = 32;
/** A CLI's model names over all its days. Past this many, the rest count under one name, so totals stay whole. */
const MAX_MODELS_PER_SOURCE = 64;
const OTHER_MODELS = "other";
const MAX_TOKENS = 1e15;
const SOURCE_ID = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** No count is older than the CLIs that are counted. */
const FIRST_DAY = "2023-01-01";
const DAY_MS = 24 * 60 * 60 * 1000;

const cleanLine = (value: unknown, max: number): string =>
  typeof value === "string"
    ? value
        .replace(/[\r\n\0\t]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

/** The last day a count can be for: tomorrow, wherever on Earth the other machine is. */
const lastDay = (now: Date): string => new Date(now.getTime() + 2 * DAY_MS).toISOString().slice(0, 10);

function validCalendarDay(day: string, now: Date): boolean {
  if (!DAY_RE.test(day) || day < FIRST_DAY || day > lastDay(now)) return false;
  const [year, month, date] = day.split("-").map(Number);
  if (month < 1 || month > 12 || date < 1 || date > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, date));
  return check.getUTCFullYear() === year && check.getUTCMonth() === month - 1 && check.getUTCDate() === date;
}

function safeTokenCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(MAX_TOKENS, Math.floor(value)) : 0;
}

/** Where `id`'s usage ledger sits inside a link folder. */
export function usageFileFor(linkDir: string, id: string): string {
  return path.join(linkDir, "usage", `${id}.json`);
}

/** Deterministic, sorted representation of this machine's usage ledger so unchanged data writes nothing. */
export function buildUsageSyncFile(me: { id: string; name: string }, snapshot: UsageLocalSnapshot, now: Date = new Date()): UsageSyncFile {
  const days: UsageDays = bare();
  for (const sourceId of Object.keys(snapshot.days).sort()) {
    if (!SOURCE_ID.test(sourceId) || UNSAFE_KEYS.has(sourceId)) continue;
    const srcDays = snapshot.days[sourceId];
    const keptDays = bare<Record<string, Tokens>>();
    for (const day of Object.keys(srcDays ?? {}).sort()) {
      if (!validCalendarDay(day, now)) continue;
      const models = srcDays[day];
      const keptModels = bare<Tokens>();
      for (const model of Object.keys(models ?? {}).sort()) {
        const cleanModel = cleanLine(model, 160);
        if (!cleanModel) continue;
        const tok = models[model];
        const total = safeTokenCount(tok?.total);
        if (!total) continue;
        keptModels[cleanModel] = {
          total,
          cached: Math.min(total, safeTokenCount(tok?.cached)),
          output: Math.min(total, safeTokenCount(tok?.output)),
        };
      }
      if (Object.keys(keptModels).length) keptDays[day] = keptModels;
    }
    if (Object.keys(keptDays).length) days[sourceId] = keptDays;
  }
  const lastAt: Record<string, string> = {};
  for (const sourceId of Object.keys(snapshot.lastAt).sort()) {
    if (!SOURCE_ID.test(sourceId) || UNSAFE_KEYS.has(sourceId)) continue;
    const raw = snapshot.lastAt[sourceId];
    const ms = typeof raw === "string" ? Date.parse(raw) : Number.NaN;
    if (!Number.isNaN(ms)) lastAt[sourceId] = new Date(ms).toISOString();
  }
  const zone = cleanLine(snapshot.zone, 80);
  return {
    v: 1,
    id: me.id,
    name: cleanLine(me.name, 80),
    days,
    ...(Object.keys(lastAt).length ? { lastAt } : {}),
    ...(zone ? { zone } : {}),
  };
}

/**
 * Validates another machine's usage file field by field before taking it in; null when missing or
 * invalid. What it can add is bounded: days from 2023 to tomorrow, a handful of CLIs, and per CLI a
 * set of model names past which the rest count as "other".
 */
export function readUsageSyncFile(file: string, expectedId: string, now: Date = new Date()): UsageSyncFile | null {
  // A regular file of this machine's size or less, never what a link there points to.
  const text = readPlainFile(file, MAX_FILE_BYTES);
  if (!text) return null;
  let raw: Partial<UsageSyncFile> | null = null;
  try {
    raw = JSON.parse(text) as Partial<UsageSyncFile> | null;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || raw.v !== 1 || deviceId(cleanLine(raw.id, 80)) !== expectedId) return null;
  const days: UsageDays = bare();
  const rawDays = raw.days && typeof raw.days === "object" && !Array.isArray(raw.days) ? (raw.days as Record<string, unknown>) : {};
  for (const [sourceId, srcValue] of Object.entries(rawDays).slice(0, MAX_SOURCES)) {
    if (!SOURCE_ID.test(sourceId) || UNSAFE_KEYS.has(sourceId) || !srcValue || typeof srcValue !== "object" || Array.isArray(srcValue)) continue;
    const keptDays = bare<Record<string, Tokens>>();
    const names = new Set<string>();
    for (const [day, dayValue] of Object.entries(srcValue as Record<string, unknown>).slice(0, MAX_DAYS_PER_SOURCE)) {
      if (!validCalendarDay(day, now) || !dayValue || typeof dayValue !== "object" || Array.isArray(dayValue)) continue;
      const keptModels = bare<Tokens>();
      for (const [rawModel, tokValue] of Object.entries(dayValue as Record<string, unknown>).slice(0, MAX_MODELS_PER_DAY)) {
        let model = cleanLine(rawModel, 160);
        if (!model || !tokValue || typeof tokValue !== "object" || Array.isArray(tokValue)) continue;
        const tok = tokValue as Partial<Tokens>;
        const total = safeTokenCount(tok.total);
        if (!total) continue;
        if (!names.has(model) && names.size >= MAX_MODELS_PER_SOURCE) model = OTHER_MODELS;
        names.add(model);
        if (!Object.hasOwn(keptModels, model)) keptModels[model] = { total: 0, cached: 0, output: 0 };
        const into = keptModels[model];
        into.total = Math.min(MAX_TOKENS, into.total + total);
        into.cached = Math.min(into.total, into.cached + Math.min(total, safeTokenCount(tok.cached)));
        into.output = Math.min(into.total, into.output + Math.min(total, safeTokenCount(tok.output)));
      }
      if (Object.keys(keptModels).length) keptDays[day] = keptModels;
    }
    if (Object.keys(keptDays).length) days[sourceId] = keptDays;
  }
  const lastAt: Record<string, string> = {};
  const rawLastAt = raw.lastAt && typeof raw.lastAt === "object" && !Array.isArray(raw.lastAt) ? (raw.lastAt as Record<string, unknown>) : {};
  for (const [sourceId, iso] of Object.entries(rawLastAt).slice(0, MAX_SOURCES)) {
    if (!SOURCE_ID.test(sourceId) || UNSAFE_KEYS.has(sourceId) || typeof iso !== "string" || iso.length > 40) continue;
    const ms = Date.parse(iso);
    // "Last used" in the future, or before any of this existed, says nothing.
    if (!Number.isNaN(ms) && ms >= Date.parse(FIRST_DAY) && ms <= now.getTime() + DAY_MS) lastAt[sourceId] = new Date(ms).toISOString();
  }
  const zone = cleanLine(raw.zone, 80);
  return {
    v: 1,
    id: expectedId,
    name: cleanName(raw.name, 80),
    days,
    ...(Object.keys(lastAt).length ? { lastAt } : {}),
    ...(zone ? { zone } : {}),
  };
}

/** Writes this machine's usage ledger into each paired machine's link folder when changed. */
export function publishUsageSync(me: { id: string; name: string }, snapshot: UsageLocalSnapshot, peers: readonly Peer[], log?: (line: string) => void): void {
  if (!peers.length) return;
  const payload = `${JSON.stringify(buildUsageSyncFile(me, snapshot), null, 2)}\n`;
  for (const peer of peers) {
    const file = usageFileFor(peer.dir, me.id);
    try {
      if (readPlainFile(file, MAX_FILE_BYTES) === payload) continue;
      // The folder is shared with the other machine: whatever it put where this file goes is replaced, never written through.
      writeFileAtomic(file, payload, { mode: 0o600, within: peer.dir });
    } catch (error) {
      log?.(`Sync: could not write token usage for ${peer.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Removes this machine's usage ledger from paired machines' link folders when pooling is turned off. */
export function unpublishUsageSync(myId: string, peers: readonly Peer[], log?: (line: string) => void): void {
  for (const peer of peers) {
    try {
      removeInside(usageFileFor(peer.dir, myId), peer.dir);
    } catch (error) {
      log?.(`Sync: could not remove token usage for ${peer.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Caches validated peer usage files by stat stamp so periodic reads don't re-parse unchanged JSON. */
export class UsagePeerCache {
  private readonly cache = new Map<string, { stamp: string; parsed: UsageSyncFile | null }>();

  readPeers(peers: readonly Peer[]): { peers: PeerUsageInput[]; waitingNames: string[] } {
    const activeFiles = new Set<string>();
    const found: PeerUsageInput[] = [];
    const waitingNames: string[] = [];
    for (const peer of peers) {
      const file = usageFileFor(peer.dir, peer.id);
      activeFiles.add(file);
      let stat: fs.Stats | null = null;
      try {
        stat = fs.lstatSync(file);
      } catch {
        stat = null;
      }
      if (!stat || !stat.isFile()) {
        this.cache.delete(file);
        waitingNames.push(peer.name);
        continue;
      }
      const stamp = `${stat.size}:${stat.mtimeMs}`;
      let entry = this.cache.get(file);
      if (!entry || entry.stamp !== stamp) {
        entry = { stamp, parsed: readUsageSyncFile(file, peer.id) };
        this.cache.set(file, entry);
      }
      if (entry.parsed) {
        found.push({
          name: entry.parsed.name || peer.name,
          days: entry.parsed.days,
          ...(entry.parsed.lastAt ? { lastAt: entry.parsed.lastAt } : {}),
        });
      } else {
        waitingNames.push(peer.name);
      }
    }
    for (const key of this.cache.keys()) {
      if (!activeFiles.has(key)) this.cache.delete(key);
    }
    return { peers: found, waitingNames };
  }
}
