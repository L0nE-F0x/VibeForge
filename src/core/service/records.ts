import fs from "node:fs";
import { writeJson } from "../fsx.js";
import { unreadable } from "../store/library.js";

/**
 * A JSON list as its author left it, without the entries that aren't what they should be. Empty
 * when there is no file, or one that doesn't parse (`writeJson` sets that aside before it saves).
 * Throws when it is there but can't be opened, so a save never takes it for empty.
 */
export function readRecords<T>(file: string, valid: (value: unknown) => value is T): T[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw unreadable(file, error);
  }
  try {
    const list = JSON.parse(text) as unknown;
    return Array.isArray(list) ? list.filter(valid) : [];
  } catch {
    return [];
  }
}

/**
 * Saves `list` (entries that pass `valid`) to `file`, keeping the entries already in it that don't:
 * one a newer VibeForge wrote in a form this version can't read stays through a save here instead
 * of being dropped. A file that doesn't parse is set aside by `writeJson`, as before.
 */
export function writeRecords<T>(file: string, list: readonly T[], valid: (value: unknown) => value is T): void {
  let kept: unknown[] = [];
  try {
    const old = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (Array.isArray(old)) kept = old.filter((item) => !valid(item));
  } catch {
    /* none there, or one that doesn't parse */
  }
  writeJson(file, [...kept, ...list]);
}
