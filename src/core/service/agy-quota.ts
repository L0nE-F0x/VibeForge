import fs from "node:fs";
import path from "node:path";
import { isAntigravity } from "../../shared/antigravity.js";
import { AGY_QUOTA_MARK, parseAgyQuota } from "../agy-quota.js";
import type { UsageLimit } from "../usage.js";
import type { ServiceCore } from "./core.js";

/** The last Gemini limits read off an Antigravity `/usage` screen, and when. */
export interface AgyQuota {
  at: string;
  limits: UsageLimit[];
}

/**
 * Keeps the Gemini limits a person last brought up with `/usage` in an Antigravity CLI terminal
 * (src/core/agy-quota.ts). Each time such a terminal goes quiet its screen is read; VibeForge
 * never types `/usage` itself. Kept in `agy-quota.json` so the card survives a restart.
 */
export class AgyQuotaWatch {
  private readonly file: string;
  private last: AgyQuota | null;

  constructor(private readonly core: ServiceCore) {
    this.file = path.join(core.options.dataRoot, "agy-quota.json");
    this.last = readSaved(this.file);
  }

  /** The last reading, or null before the first. */
  latest(): AgyQuota | null {
    return this.last;
  }

  /** A terminal went quiet: if it is Antigravity CLI showing its quota, keep what it says. */
  async quiet(ptyId: string): Promise<void> {
    if (!this.core.store.readSettings().usage || !this.core.options.host.screen) return;
    const session = this.core.live.get(ptyId);
    const engineId = session?.programEngineId || (session?.runId ? this.core.store.getRun(session.runId)?.engine : null);
    if (!engineId || !isAntigravity(this.core.store.readEngineRows().find((row) => row.id === engineId) ?? { id: engineId })) return;
    const screen = await this.core.options.host.screen(ptyId).catch(() => "");
    if (!screen.includes(AGY_QUOTA_MARK)) return;
    const now = this.core.now().getTime();
    const limits = parseAgyQuota(screen, now);
    if (!limits) return;
    // The same numbers again (the view left open while its clock ticks) are the reading already
    // kept: read now, their "refreshes in" would come out later each time.
    const same = (list: readonly UsageLimit[]) => JSON.stringify(list.map(({ resetsAt: _r, ...rest }) => rest));
    if (this.last && same(this.last.limits) === same(limits)) return;
    this.last = { at: new Date(now).toISOString(), limits };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(this.last), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch {
      /* shown until a restart, then read again the next time */
    }
  }
}

function readSaved(file: string): AgyQuota | null {
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<AgyQuota>;
    if (typeof data.at !== "string" || !Array.isArray(data.limits)) return null;
    const limits = data.limits.filter(
      (limit): limit is UsageLimit =>
        Boolean(limit) && typeof limit.windowMinutes === "number" && typeof limit.usedPercent === "number" && (limit.resetsAt === null || typeof limit.resetsAt === "string"),
    );
    return limits.length ? { at: data.at, limits } : null;
  } catch {
    return null;
  }
}
