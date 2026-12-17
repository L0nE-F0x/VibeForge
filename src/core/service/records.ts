import fs from "node:fs";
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
