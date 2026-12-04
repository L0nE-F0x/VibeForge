import fs from "node:fs";
import path from "node:path";

/** A llama-server script VibeForge can offer in Settings → Local AI. */
export interface LlamaServerProgram {
  /** Path stored in settings. Scripts under the home directory use ~/. */
  path: string;
  /** The same file as a full path, to recognise a setting that was typed that way. */
  full: string;
  /** The script's first comment, or its file name when it has none. */
  label: string;
}

/** How much of a file is read for its label: a script's opening comment, never a whole binary. */
const LABEL_BYTES = 2048;
/** A label longer than this is cut, so the menu stays a menu. */
const LABEL_CHARS = 80;

/**
 * llama-server scripts kept in ~/AI, which is where this app's own examples put a build
 * (`~/AI/llama-server`). The first comment line is the menu label, so two builds side by side
 * can say which models they run.
 */
export function listLlamaServerPrograms(home: string): LlamaServerProgram[] {
  const dir = path.join(home, "AI");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const found: (LlamaServerProgram & { name: string })[] = [];
  for (const name of names.sort()) {
    if (!name.startsWith("llama-server")) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || (st.mode & 0o111) === 0) continue;
    } catch {
      continue;
    }
    found.push({ name, path: `~/AI/${name}`, full, label: programLabel(full) ?? name });
  }
  // Two scripts with the same opening comment (one copied from the other) still read apart.
  const seen = new Map<string, number>();
  for (const item of found) seen.set(item.label, (seen.get(item.label) ?? 0) + 1);
  return found.map(({ name, ...item }) => ((seen.get(item.label) ?? 0) > 1 ? { ...item, label: `${item.label} (${name})` } : item));
}

/** The first comment line after the `#!` line, or null: no comment, a binary, or a file that can't be read. */
function programLabel(file: string): string | null {
  let text = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(LABEL_BYTES);
      text = buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, LABEL_BYTES, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  for (const line of text.split(/\r?\n/).slice(0, 12)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#!")) continue;
    if (!trimmed.startsWith("#")) break;
    const label = trimmed.replace(/^#+\s*/, "").trim();
    if (label) return label.length > LABEL_CHARS ? `${label.slice(0, LABEL_CHARS - 1).trimEnd()}…` : label;
  }
  return null;
}
