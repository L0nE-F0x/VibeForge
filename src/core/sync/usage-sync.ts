import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../fsx.js";
import type { PeerUsageInput, Tokens, UsageDays, UsageLocalSnapshot } from "../usage.js";
import type { Peer } from "./library.js";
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
}

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_SOURCES = 32;
const MAX_DAYS_PER_SOURCE = 4000;
const MAX_MODELS_PER_DAY = 128;
const MAX_TOKENS = 1e15;
const SOURCE_ID = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const cleanLine = (value: unknown, max: number): string =>
  typeof value === "string"
    ? value
        .replace(/[\r\n\0\t]+/g, " ")
        .trim()
        .slice(0, max)
    : "";

function validCalendarDay(day: string): boolean {
  if (!DAY_RE.test(day)) return false;
  const [year, month, date] = day.split("-").map(Number);
  if (year < 2000 || year > 2200 || month < 1 || month > 12 || date < 1 || date > 31) return false;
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
export function buildUsageSyncFile(me: { id: string; name: string }, snapshot: UsageLocalSnapshot): UsageSyncFile {
  const days: UsageDays = {};
  for (const sourceId of Object.keys(snapshot.days).sort()) {
    if (!SOURCE_ID.test(sourceId) || UNSAFE_KEYS.has(sourceId)) continue;
    const srcDays = snapshot.days[sourceId];
    const keptDays: Record<string, Record<string, Tokens>> = {};
    for (const day of Object.keys(srcDays ?? {}).sort()) {
      if (!validCalendarDay(day)) continue;
      const models = srcDays[day];
      const keptModels: Record<string, Tokens> = {};
      for (const model of Object.keys(models ?? {}).sort()) {
        const cleanModel = cleanLine(model, 160);
        if (!cleanModel || UNSAFE_KEYS.has(cleanModel)) continue;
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
  return {
    v: 1,
    id: me.id,
    name: cleanLine(me.name, 80),
    days,
    ...(Object.keys(lastAt).length ? { lastAt } : {}),
  };
}

/** Validates another machine's usage file field by field before taking it in; null when missing or invalid. */
export function readUsageSyncFile(file: string, expectedId: string): UsageSyncFile | null {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size <= 0 || stat.size > MAX_FILE_BYTES) return null;
  let raw: Partial<UsageSyncFile> | null = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<UsageSyncFile> | null;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || raw.v !== 1 || deviceId(cleanLine(raw.id, 80)) !== expectedId) return null;
  const days: UsageDays = {};
  const rawDays = raw.days && typeof raw.days === "object" && !Array.isArray(raw.days) ? (raw.days as Record<string, unknown>) : {};
  for (const [sourceId, srcValue] of Object.entries(rawDays).slice(0, MAX_SOURCES)) {
    if (!SOURCE_ID.test(sourceId) || UNSAFE_KEYS.has(sourceId) || !srcValue || typeof srcValue !== "object" || Array.isArray(srcValue)) continue;
    const keptDays: Record<string, Record<string, Tokens>> = {};
    for (const [day, dayValue] of Object.entries(srcValue as Record<string, unknown>).slice(0, MAX_DAYS_PER_SOURCE)) {
      if (!validCalendarDay(day) || !dayValue || typeof dayValue !== "object" || Array.isArray(dayValue)) continue;
      const keptModels: Record<string, Tokens> = {};
      for (const [rawModel, tokValue] of Object.entries(dayValue as Record<string, unknown>).slice(0, MAX_MODELS_PER_DAY)) {
        const model = cleanLine(rawModel, 160);
        if (!model || UNSAFE_KEYS.has(model) || !tokValue || typeof tokValue !== "object" || Array.isArray(tokValue)) continue;
        const tok = tokValue as Partial<Tokens>;
        const total = safeTokenCount(tok.total);
        if (!total) continue;
        keptModels[model] = {
          total,
          cached: Math.min(total, safeTokenCount(tok.cached)),
          output: Math.min(total, safeTokenCount(tok.output)),
        };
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
    if (!Number.isNaN(ms)) lastAt[sourceId] = new Date(ms).toISOString();
  }
  return {
    v: 1,
    id: expectedId,
    name: cleanLine(raw.name, 80),
    days,
    ...(Object.keys(lastAt).length ? { lastAt } : {}),
  };
}

/** Writes this machine's usage ledger into each paired machine's link folder when changed. */
export function publishUsageSync(me: { id: string; name: string }, snapshot: UsageLocalSnapshot, peers: readonly Peer[], log?: (line: string) => void): void {
  if (!peers.length) return;
  const payload = `${JSON.stringify(buildUsageSyncFile(me, snapshot), null, 2)}\n`;
  for (const peer of peers) {
    const file = usageFileFor(peer.dir, me.id);
    try {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === payload) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeFileAtomic(file, payload, { mode: 0o600 });
    } catch (error) {
      log?.(`Sync: could not write token usage for ${peer.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/** Removes this machine's usage ledger from paired machines' link folders when pooling is turned off. */
export function unpublishUsageSync(myId: string, peers: readonly Peer[], log?: (line: string) => void): void {
  for (const peer of peers) {
    const file = usageFileFor(peer.dir, myId);
    try {
      if (fs.existsSync(file)) fs.rmSync(file, { force: true });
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
      if (!stat || !stat.isFile() || stat.isSymbolicLink()) {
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
