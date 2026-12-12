import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cleanModel, CODEX_PLANNER_EFFORTS, type PlannerModel } from "../shared/launch-options.js";

/** Codex refreshes this file itself. Only pass visible model ids and their effort choices to the window. */
export async function codexModels(home = os.homedir(), codexHome = process.env.CODEX_HOME): Promise<PlannerModel[]> {
  const file = path.join(codexHome?.trim() || path.join(home, ".codex"), "models_cache.json");
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return [];
    const cache = JSON.parse(await fs.readFile(file, "utf8"));
    if (!Array.isArray(cache?.models)) return [];
    const models = new Map<string, PlannerModel>();
    for (const item of cache.models) {
      if (item?.visibility !== "list" || typeof item.slug !== "string") continue;
      const id = cleanModel(item.slug);
      if (!id || models.has(id)) continue;
      const levels = item.supported_reasoning_levels;
      const efforts = Array.isArray(levels)
        ? CODEX_PLANNER_EFFORTS.filter((level) => levels.some((entry) => entry?.effort === level))
        : undefined;
      models.set(id, { id, efforts: efforts?.length ? efforts : undefined });
    }
    return [...models.values()];
  } catch {
    // Missing on a first launch, or being rewritten. The default and manual entry still work.
    return [];
  }
}
