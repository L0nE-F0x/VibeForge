import fs from "node:fs";
import path from "node:path";
import { writeJson } from "../fsx.js";
import { unreadable } from "../store/library.js";
import { settledFileStamp } from "../store/read-cache.js";

const MAX_RECORD_CACHE = 64;
const recordCache = new Map<string, { key: string; raw: unknown[] }>();

function cacheRecords(full: string, key: string, raw: unknown[]): void {
  recordCache.delete(full);
  recordCache.set(full, { key, raw });
  if (recordCache.size > MAX_RECORD_CACHE) {
    const oldest = recordCache.keys().next().value;
    if (oldest !== undefined) recordCache.delete(oldest);
  }
}

/**
 * A JSON list as its author left it, without the entries that aren't what they should be. Empty
 * when there is no file, or one that doesn't parse (`writeJson` sets that aside before it saves).
 * Throws when it is there but can't be opened, so a save never takes it for empty.
 */
export function readRecords<T>(file: string, valid: (value: unknown) => value is T): T[] {
  const full = path.resolve(file);
  const stamp = settledFileStamp(full);
  const hit = stamp ? recordCache.get(full) : undefined;
  if (stamp && hit?.key === stamp.key) {
    return (structuredClone(hit.raw) as unknown[]).filter(valid);
  }
  let text: string;
  try {
    text = fs.readFileSync(full, "utf8");
  } catch (error) {
    recordCache.delete(full);
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unreadable(file, error);
  }
  try {
    const list = JSON.parse(text) as unknown;
    const raw = Array.isArray(list) ? list : [];
    if (stamp?.settled) cacheRecords(full, stamp.key, structuredClone(raw));
    else recordCache.delete(full);
    return raw.filter(valid);
  } catch {
    recordCache.delete(full);
    return [];
  }
}

/**
 * Saves `list` (entries that pass `valid`) to `file`, keeping the entries already in it that don't:
 * one a newer VibeForge wrote in a form this version can't read stays through a save here instead
 * of being dropped. A file that doesn't parse is set aside by `writeJson`, as before.
 */
export function writeRecords<T>(file: string, list: readonly T[], valid: (value: unknown) => value is T): void {
  const full = path.resolve(file);
  recordCache.delete(full);
  let kept: unknown[] = [];
  try {
    const old = JSON.parse(fs.readFileSync(full, "utf8")) as unknown;
    if (Array.isArray(old)) kept = old.filter((item) => !valid(item));
  } catch {
    /* none there, or one that doesn't parse */
  }
  writeJson(file, [...kept, ...list]);
}
