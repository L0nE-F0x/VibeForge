import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cleanModel, CODEX_EFFORTS, type PlannerModel } from "../shared/launch-options.js";
import { resolveCodexHome } from "./codex-effort.js";

/** The model Codex's config.toml names for every session: its top-level `model`, above any [table]. */
async function configModel(root: string): Promise<string> {
  try {
    const file = path.join(root, "config.toml");
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return "";
    const top = (await fs.readFile(file, "utf8")).split(/^\s*\[/m, 1)[0];
    return cleanModel(/^\s*model\s*=\s*(?:"([^"\n]+)"|'([^'\n]+)')/m.exec(top)?.slice(1).find(Boolean));
  } catch {
    return "";
  }
}

async function readModelsFromRoot(root: string): Promise<PlannerModel[]> {
  const file = path.join(root, "models_cache.json");
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return [];
    const cache = JSON.parse(await fs.readFile(file, "utf8"));
    if (!Array.isArray(cache?.models)) return [];
    const current = await configModel(root);
    const models = new Map<string, PlannerModel>();
    for (const item of cache.models) {
      if (item?.visibility !== "list" || typeof item.slug !== "string") continue;
      const id = cleanModel(item.slug);
      if (!id || models.has(id)) continue;
      const levels = item.supported_reasoning_levels;
      const efforts = Array.isArray(levels)
        ? CODEX_EFFORTS.filter((level) => levels.some((entry) => entry?.effort === level))
        : undefined;
      models.set(id, { id, efforts: efforts?.length ? efforts : undefined, ...(id === current ? { current: true as const } : {}) });
    }
    return [...models.values()];
  } catch {
    // Missing on a first launch, or being rewritten. The default and manual entry still work.
    return [];
  }
}

/** Codex refreshes this file itself. Only pass visible model ids and their effort choices to the window. */
export async function codexModels(
  home?: string,
  codexHome = process.env.CODEX_HOME,
  opts?: { accountHome?: () => Promise<string | null> },
): Promise<PlannerModel[]> {
  if (codexHome?.trim()) return readModelsFromRoot(codexHome.trim());
  if (home !== undefined) return readModelsFromRoot(path.join(home, ".codex"));
  const resolved = await resolveCodexHome({ accountHome: opts?.accountHome });
  const primary = await readModelsFromRoot(resolved);
  if (primary.length > 0) return primary;
  const fallback = path.join(os.homedir(), ".codex");
  return resolved === fallback ? primary : readModelsFromRoot(fallback);
}
