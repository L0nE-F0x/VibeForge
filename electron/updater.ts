import { net } from "electron";
import { describeError, type LogFile } from "../src/core/log.js";
import { isNewer, releaseFrom, releaseListUrl, releasesBetween, type InstallKind, type Release } from "../src/core/updates.js";
import type { UpdateInfo } from "../src/shared/api.js";
import { SECURITY_ERRORS } from "../src/shared/security.js";

const FIRST_CHECK_MS = 20_000;
const EVERY_MS = 6 * 60 * 60 * 1000;

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Electron's fetch, on the default session (the browser dock keeps its own persist:dock partition),
 * with credentials omitted so no ambient cookies ride along on the update check, which sends
 * nothing but the version in its User-Agent.
 */
const withoutCookies: Fetch = (url, init) => net.fetch(url, { ...init, credentials: "omit" });

/**
 * Asks GitHub which release is newest: shortly after start and every six hours while automatic
 * checks are on, or whenever someone asks. It only reads the public release list.
 */
export class Updater {
  private info: UpdateInfo;
  private inflight: Promise<UpdateInfo> | null = null;
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly opts: {
      current: string;
      install: InstallKind;
      /** The shell command Update runs, for the release just read (null before any has been). */
      command: (latest: Release | null) => string | null;
      url: string;
      log: LogFile;
      enabled: () => boolean;
      changed: () => void;
      /** True when Strict Offline / Zero-Network Mode is enabled (blocks all update fetches). */
      offline?: () => boolean;
      /** Stand-in for tests. */
      fetch?: Fetch;
    },
  ) {
    this.info = {
      current: opts.current,
      latest: null,
      available: false,
      checking: false,
      checkedAt: null,
      error: null,
      install: opts.install,
      command: opts.command(null),
      between: [],
      goBack: null,
    };
  }

  get(): UpdateInfo {
    return this.info;
  }

  check(): Promise<UpdateInfo> {
    if (this.opts.offline?.()) {
      this.set({ checking: false, error: SECURITY_ERRORS.offlineBlocked });
      return Promise.resolve(this.info);
    }
    this.inflight ??= this.fetchLatest().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  start(): void {
    const auto = () => {
      if (this.opts.enabled() && !this.opts.offline?.()) void this.check();
    };
    this.timers.push(setTimeout(auto, FIRST_CHECK_MS), setInterval(auto, EVERY_MS));
  }

  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private set(patch: Partial<UpdateInfo>): void {
    this.info = { ...this.info, ...patch };
    this.opts.changed();
  }

  private async fetchLatest(): Promise<UpdateInfo> {
    this.set({ checking: true });
    try {
      const response = await (this.opts.fetch ?? withoutCookies)(this.opts.url, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": `VibeForge/${this.opts.current}` },
        signal: AbortSignal.timeout(15_000),
      });
      // 404: nothing has been published yet.
      if (!response.ok && response.status !== 404) throw new Error(`GitHub answered ${response.status} ${response.statusText}`.trim());
      const latest = response.ok ? releaseFrom(await response.json()) : null;
      const available = latest ? isNewer(latest.version, this.opts.current) : false;
      const between = available && latest ? await this.skipped(latest) : [];
      this.set({ latest, available, checking: false, checkedAt: new Date().toISOString(), error: null, command: this.opts.command(latest), between });
      this.opts.log.info(`Update check: ${latest ? `newest release ${latest.version}` : "no releases published"}, this is ${this.opts.current}${available ? " (update available)" : ""}`);
    } catch (error) {
      const message = error instanceof Error && error.name === "TimeoutError" ? "GitHub did not answer in time." : describeError(error).split("\n")[0];
      this.set({ checking: false, checkedAt: new Date().toISOString(), error: message });
      this.opts.log.warn(`Update check failed: ${message}`);
    }
    return this.info;
  }

  /**
   * The releases between this version and `latest`, for their notes: one more request, made only
   * when an update is there. Not getting them leaves the newest release's notes, as before.
   */
  private async skipped(latest: Release): Promise<Release[]> {
    const url = releaseListUrl(this.opts.url);
    if (!url) return [];
    try {
      const response = await (this.opts.fetch ?? withoutCookies)(url, {
        headers: { Accept: "application/vnd.github+json", "User-Agent": `VibeForge/${this.opts.current}` },
        signal: AbortSignal.timeout(15_000),
      });
      return response.ok ? releasesBetween(await response.json(), this.opts.current, latest.version) : [];
    } catch (error) {
      this.opts.log.warn(`Could not read the releases since ${this.opts.current}: ${describeError(error).split("\n")[0]}`);
      return [];
    }
  }
}
