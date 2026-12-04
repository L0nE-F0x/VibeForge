import fs from "node:fs";
import path from "node:path";

/** A llama-server script VibeForge can offer in Settings → Local AI. */
export interface LlamaServerProgram {
  /** Path stored in settings. Scripts under the home directory use ~/. */
  path: string;
  /** The script's first comment, or its file name when it has none. */
  label: string;
}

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
  const found: LlamaServerProgram[] = [];
  for (const name of names) {
    if (!name.startsWith("llama-server")) continue;
    const full = path.join(dir, name);
    let mode = 0;
    try {
      const st = fs.statSync(full);
      if (!st.isFile()) continue;
      mode = st.mode;
    } catch {
      continue;
    }
    if ((mode & 0o111) === 0) continue;
    found.push({ path: `~/AI/${name}`, label: programLabel(full, name) });
  }
  found.sort((a, b) => a.path.localeCompare(b.path));
  return found;
}

function programLabel(file: string, name: string): string {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return name;
  }
  for (const line of text.split(/\r?\n/).slice(0, 12)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#!")) continue;
    if (!trimmed.startsWith("#")) break;
    const label = trimmed.replace(/^#\s?/, "").trim();
    if (label) return label;
  }
  return name;
}
