import fs from "node:fs";
import path from "node:path";
import { isUnchangedOwnWrite } from "../src/core/fsx.js";
import type { Topic } from "../src/core/types.js";

// The config folder is plain files, so it can change outside VibeForge: edited by hand, or by a
// CLI. A change reaches the page as the topics it touches, as VibeForge's own saves do.

/** The topics a change to `file` (relative to the config folder) touches; none for layouts or temp files. */
export function configTopics(file: string): Topic[] {
  const first = file.split(path.sep)[0];
  if (file.endsWith(".tmp") || first === "layouts") return [];
  if (first === "agents") return ["agents", "routines", "tasks"];
  if (first === "skills") return ["skills", "agents"];
  if (first === "routines") return ["routines"];
  if (first === "tasks") return ["tasks"];
  if (file === "engines.json") return ["engines", "agents", "routines", "tasks"];
  if (file === "settings.json") return ["settings"];
  if (file === "workspaces.json") return ["workspaces"];
  if (file === "viby.md" || file === "viby-reminders.json" || file === "viby-reactions.json") return ["orchestrator"];
  if (file === "viby-proactive.json") return ["proactive", "orchestrator"];
  return [];
}

/** Watches the config folder and hands on the topics changed, once changes pause for 250 ms. Returns a stop. */
export function watchConfig(configRoot: string, changed: (topics: Topic[]) => void): () => void {
  const pending = new Set<Topic>();
  let timer: NodeJS.Timeout | null = null;
  const watchers: fs.FSWatcher[] = [];
  const onEvent = (_type: string, file: string | Buffer | null) => {
    if (!file) return;
    const rel = String(file);
    const topics = configTopics(rel);
    if (!topics.length) return;
    if (isUnchangedOwnWrite(path.join(configRoot, rel))) return;
    for (const topic of topics) pending.add(topic);
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const next = [...pending];
      pending.clear();
      changed(next);
    }, 250);
  };
  // Watch both top-level config files directly (avoiding recursive-watcher drops after atomic renames on older Linux libuv) and subdirectories.
  for (const recursive of [false, true]) {
    try {
      const watcher = fs.watch(configRoot, { recursive, persistent: false }, onEvent);
      watcher.on("error", () => undefined);
      watchers.push(watcher);
    } catch {
      /* folder unreadable or recursive watch unsupported */
    }
  }
  return () => {
    if (timer) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}
