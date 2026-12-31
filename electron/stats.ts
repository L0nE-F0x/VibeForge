import os from "node:os";
import path from "node:path";
import { gitActivity, githubActivity, type Activity, type ActivitySource } from "../src/core/activity.js";
import { isAccountProviderId, type AccountProviderId } from "../src/shared/accounts.js";
import { PlanWatcher, PLAN_ORDER, type PlanId } from "../src/core/plans.js";
import { quotaNote, QuotaAlerts } from "../src/core/quota-alerts.js";
import { UsageScanner, type PeerUsageInput, type UsageSummary } from "../src/core/usage.js";
import { SECURITY_ERRORS } from "../src/shared/security.js";
import type { MainContext } from "./main-context.js";
import type { Notify } from "./notify.js";

// What VibeForge reads about your work: token usage, plan limits (with their alerts) and the
// activity graph, for the window and the phone page.

/**
 * The window, plan limits and Viby each ask for token counts on their own clocks and topics. One
 * that asks within this long of another gets the same pass, so a busy minute reads the logs a few
 * times, not once per asker.
 */
const USAGE_REUSE_MS = 10_000;
/** After a paired machine's counts arrive, how long the window's ask is answered without reading this machine's logs at all. */
const PEER_ARRIVED_MS = 5000;
/** The ledger is a small file, but writing it safely stalls the main process for a moment: once a minute while counts grow. */
const LEDGER_EVERY_MS = 60_000;

/** The graph changes slowly: git is read again after 5 minutes, GitHub after 30. */
export class ActivityCache {
  private last: { key: string; at: number; value: Promise<Activity> } | null = null;

  constructor(
    private readonly read: (source: "git" | "github", paths: string[], now: Date) => Promise<Activity>,
    private readonly clock: () => number = Date.now,
  ) {}

  get(source: "git" | "github", paths: string[], fresh: boolean): Promise<Activity> {
    // Adding or removing a workspace changes what git counts.
    const key = source === "github" ? source : `${source}:${paths.join("\n")}`;
    const maxAge = source === "github" ? 30 * 60_000 : 5 * 60_000;
    if (!fresh && this.last?.key === key && this.clock() - this.last.at < maxAge) return this.last.value;
    const value = this.read(source, paths, new Date());
    this.last = { key, at: this.clock(), value };
    return value;
  }
}

export class Stats {
  readonly usage: UsageScanner;
  private readonly plans: PlanWatcher;
  /** What was already announced about plan limits, so each step is told once per window. */
  private readonly quotaAlerts: QuotaAlerts;
  private readonly activity: ActivityCache;
  private peerUsage: (() => { peers: PeerUsageInput[]; waitingNames: string[] }) | null = null;
  private onLocalUsageChanged: (() => void) | null = null;
  private peerArrivedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly ctx: MainContext,
    private readonly notify: Notify,
    version: string,
  ) {
    const { dataRoot } = ctx.roots;
    this.usage = new UsageScanner(os.homedir(), {
      ledger: path.join(dataRoot, "usage-days.json"),
      ledgerEveryMs: LEDGER_EVERY_MS,
      onChanged: () => this.onLocalUsageChanged?.(),
      workspaces: () => ctx.service?.listWorkspaces().workspaces ?? [],
    });
    this.plans = new PlanWatcher({
      home: os.homedir(),
      file: path.join(dataRoot, "plans.json"),
      agent: `VibeForge/${version}`,
      resolveAccountEnv: () => ctx.service?.activeAccountEnv?.() ?? {},
      activeAccountKey: (id) => (isAccountProviderId(id) ? (ctx.service?.activeAccountId?.(id) ?? "main") : "main"),
    });
    this.quotaAlerts = new QuotaAlerts(path.join(dataRoot, "quota-alerts.json"));
    this.activity = new ActivityCache((source, paths, now) =>
      source === "github"
        ? githubActivity(now).then((result) => {
            ctx.log.info(result.error ? `GitHub activity not read: ${result.error}` : "GitHub activity read");
            return result;
          })
        : gitActivity(paths, now),
    );
  }

  /** Drops cached plan readings for `provider` after a one-click account switch so the next read asks the new account. */
  invalidatePlans(provider: AccountProviderId): void {
    if ((PLAN_ORDER as readonly string[]).includes(provider)) {
      this.plans.invalidateProvider(provider as PlanId);
    }
  }

  /** Connects token usage to Sync so paired machines can pool daily counts without circular setup. */
  setSyncUsage(hooks: { peerUsage: () => { peers: PeerUsageInput[]; waitingNames: string[] }; onLocalChanged: () => void }): void {
    this.peerUsage = hooks.peerUsage;
    this.onLocalUsageChanged = hooks.onLocalChanged;
  }

  /**
   * A paired machine's token counts arrived or went. The window asks for the summary next, and that
   * answer needs only what is on disk from the other machine: this machine's logs are not read for it.
   */
  peerUsageArrived(): void {
    this.peerArrivedAt = Date.now();
  }

  /** Token usage for the window and Viby: local only, or pooled with paired Sync machines when turned on. */
  async usageSummary(): Promise<UsageSummary | null> {
    const settings = this.ctx.svc().getSettings();
    if (!settings.usage) return null;
    const maxAgeMs = Date.now() - this.peerArrivedAt < PEER_ARRIVED_MS ? Number.POSITIVE_INFINITY : USAGE_REUSE_MS;
    if (!settings.poolUsage || !this.peerUsage) return this.usage.scan({ maxAgeMs });
    // With Sync off (or Strict Offline, which stops it) nothing arrives and nothing of this machine's
    // goes out: the counts shown are this machine's own, and the panel says pooling waits for Sync.
    if (!settings.sync?.enabled || settings.security?.strictOffline) return { ...(await this.usage.scan({ maxAgeMs })), poolPaused: true };
    return this.usage.scanPooled({ ...this.peerUsage(), maxAgeMs });
  }

  /** Plan limits, from the CLIs' own files and (when Settings allow) the network; null when neither is on. */
  async planSummary(fresh: boolean) {
    const { ctx } = this;
    const settings = ctx.svc().getSettings();
    const offline = Boolean(settings.security?.strictOffline);
    const local = settings.usage
      ? (await this.usage.scan({ maxAgeMs: USAGE_REUSE_MS })).sources.filter((source) => source.limits.length).map((source) => ({ id: source.id, limits: source.limits, at: source.limitsAt }))
      : [];
    // Gemini: what Antigravity's own /usage last showed in a VibeForge terminal; when plan limits
    // are on, PlanWatcher also runs `agy -p /usage --output-format json` directly.
    const gemini = settings.usage ? ctx.svc().antigravityQuota() : null;
    if (gemini) local.push({ id: "agy", limits: gemini.limits, at: gemini.at });
    if ((!settings.planLimits || offline) && !local.length) return null;
    const agyCutoff = Date.now() - 30 * 60_000;
    const hasRecentAgy =
      (ctx.svc().listLive?.() ?? []).some((session) => session.engineId === "agy" || session.engineId === "antigravity") ||
      (ctx.svc().listRuns?.({ limit: 10 }) ?? []).some((run) => (run.engine === "agy" || run.engine === "antigravity") && Date.parse(run.endedAt ?? run.startedAt) >= agyCutoff);
    const summary = await this.plans.summary({ network: settings.planLimits && !offline, local, fresh, skipBackgroundAgy: !hasRecentAgy });
    if (settings.quotaAlerts && settings.notify) {
      for (const alert of this.quotaAlerts.check(summary)) {
        ctx.log.info(`Plan alert: ${alert.plan} ${alert.window} at ${Math.floor(alert.percent)}%`);
        this.notify(quotaNote(alert, Date.now(), ctx.words.alerts()));
      }
    }
    return summary;
  }

  /** The activity graph from the workspaces' git history or from GitHub; null when it is off. */
  activityFor(source: ActivitySource, fresh: boolean): Promise<Activity> | null {
    if (source === "off" || !this.ctx.service) return null;
    if (source === "github" && this.ctx.service.getSettings().security?.strictOffline) {
      return Promise.resolve({ source: "github", days: [], total: 0, login: null, error: SECURITY_ERRORS.offlineBlocked });
    }
    const paths = this.ctx.service.listWorkspaces().workspaces.map((workspace) => workspace.path);
    return this.activity.get(source, paths, fresh);
  }
}
