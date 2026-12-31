import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyEnvOverrides } from "./accounts.js";
import { whichBin } from "./engines.js";
import { writeFileAtomic } from "./fsx.js";
import type { UsageLimit } from "./usage.js";

// How much of each coding plan's windows is used. A plan is listed only when this machine is
// signed in to that CLI (or, for a CLI that writes its limits into a log, when that log has
// them). Claude, Grok, Kimi, Muse and Codex are asked with the sign-in their CLI already saved
// here. Gemini is read by running the official unmodified Antigravity CLI (`agy -p /usage
// --output-format json`) so VibeForge never touches Antigravity's OAuth credentials, and also
// picks up `/usage` screens from live VibeForge terminals when plan limits are off. A sign-in is
// read fresh for each call and never refreshed, rewritten or kept, so VibeForge can't race a CLI
// over a rotating refresh token. Muse's answer arrives from the same sign-in check Meta uses, and
// the extra key in that answer is thrown away. When a sign-in has expired, the last numbers stay
// up, marked with their age, until the CLI renews it. When a provider answers that a sign-in has
// no active plan (such as a cancelled subscription once its paid period ends), that plan is taken
// off the list and cleared from disk.

export type PlanId = "claude" | "codex" | "grok" | "agy" | "kimi" | "muse";

/** The order a signed-in plan is shown in. One that isn't signed in is left out. */
export const PLAN_ORDER: readonly PlanId[] = ["claude", "codex", "grok", "agy", "kimi", "muse"];

export const PLAN_NAMES: Record<PlanId, string> = { claude: "Claude", codex: "Codex", grok: "Grok", agy: "Gemini", kimi: "Kimi", muse: "Muse" };

export interface PlanWindow {
  /** As the provider names it: "5-hour", "7-day", "Weekly", "GrokBuild". */
  name: string;
  percent: number;
  resetsAt: string | null;
}

export interface PlanPoint {
  t: string;
  percent: number;
  /** The window that was fullest then ("5h", "week"); points from before 2.16 have none. */
  w?: string | null;
}

/** Why the numbers shown aren't fresh. */
export type PlanProblem = "signin" | "offline" | "limited" | "unreadable";

export interface PlanProvider {
  id: PlanId;
  /** The share of the plan used, by its most limiting window; null before the first answer. */
  percent: number | null;
  /** The window that `percent` comes from. */
  limiter: string | null;
  resetsAt: string | null;
  windows: PlanWindow[];
  /** Extra credits left, in dollars, where the plan has them (Grok). */
  credits: number | null;
  /** When these numbers were read. */
  readAt: string | null;
  problem: PlanProblem | null;
  /** The last 24 hours, oldest first. */
  history: PlanPoint[];
  /** When the window fills at the recent pace, if that's within two days. */
  fullAt: string | null;
}

export interface PlanSummary {
  providers: PlanProvider[];
  checkedAt: string;
}

interface Reading {
  percent: number;
  limiter: string | null;
  resetsAt: string | null;
  windows: PlanWindow[];
  credits: number | null;
}

type Fetch = (url: string, init: { method?: string; headers: Record<string, string>; body?: string; redirect?: RequestRedirect; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>;

export interface CliOutput {
  code: number | null;
  stdout: string;
  stderr: string;
}

export type RunCli = (bin: string, args: readonly string[], timeoutMs: number, env?: NodeJS.ProcessEnv) => Promise<CliOutput>;

interface Asked {
  url: string;
  method?: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  timeoutMs: number;
  parse: (data: Record<string, unknown>) => Reading | null;
}

interface CliAsked {
  bin: string;
  args: readonly string[];
  timeoutMs: number;
  parse: (data: Record<string, unknown>) => Reading | null;
}

/** A sign-in on this machine: what to ask (HTTP or an official CLI), or that it has expired. */
type SignIn = { expired: true } | { expired: false; ask: Asked } | { expired: false; cli: CliAsked };

const HISTORY_MS = 24 * 3600_000;
/** How long an answer is trusted before the provider is asked again. */
const FRESH_MS = 3 * 60_000;
/** The shortest gap a Refresh can force. */
const FORCE_MS = 20_000;

// ------------------------------------------------------------------ small readers

function num(...values: unknown[]): number | null {
  for (const value of values) {
    if (value === null || value === undefined || value === "" || typeof value === "boolean") continue;
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** ISO text, or seconds or milliseconds since the epoch, as ISO. */
function isoTime(value: unknown): string | null {
  if (typeof value === "number" && value > 10_000) return new Date(value > 1e12 ? value : value * 1000).toISOString();
  if (typeof value !== "string" || !value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function usedPercent(used: unknown, limit: unknown, remaining: unknown): number | null {
  const cap = num(limit);
  let spent = num(used);
  const left = num(remaining);
  if (spent === null && left !== null && cap !== null) spent = cap - left;
  if (spent === null || cap === null || cap <= 0) return null;
  return clamp((spent / cap) * 100);
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** A JWT's own expiry, which Kimi's stored expires_at can't be trusted over. */
function jwtExpiry(token: string): number | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    return num(record(JSON.parse(Buffer.from(part, "base64url").toString("utf8")))?.exp) ?? null;
  } catch {
    return null;
  }
}

/** Whether this `auth.json` entry is the xAI login cli-chat-proxy bills against. */
function isXaiLogin(key: string, item: Record<string, unknown>): boolean {
  const issuer = item.oidc_issuer;
  if (typeof issuer === "string" && issuer) {
    try {
      if (new URL(issuer).host === "auth.x.ai") return true;
    } catch {
      /* not a URL */
    }
  }
  return key.startsWith("https://auth.x.ai");
}

/**
 * The login to send to cli-chat-proxy. Grok Build stores `cursor::session` in the same
 * file, usually first, and that session stays valid for months. Billing accepts the
 * login whose issuer is auth.x.ai (older files name it `https://auth.x.ai::…`). When
 * several of those are present: one with time left on it, the one that lasts longest (the
 * one Grok refreshed most recently); else one that names no end; else the one that ran out last.
 */
function grokLogin(auth: Record<string, unknown> | null, now: number): Record<string, unknown> | null {
  const entries: Array<{ key: string; item: Record<string, unknown> }> = [];
  for (const [key, value] of Object.entries(auth ?? {})) {
    const item = record(value);
    if (!item || !(item.key || item.access_token) || key.startsWith("cursor::")) continue;
    entries.push({ key, item });
  }
  const xai = entries.filter((entry) => isXaiLogin(entry.key, entry.item));
  const pool = xai.length > 0 ? xai : entries;
  let best: { item: Record<string, unknown>; rank: number; until: number } | null = null;
  for (const entry of pool) {
    const expires = isoTime(entry.item.expires_at);
    const until = expires ? Date.parse(expires) : 0;
    const rank = !expires ? 1 : until > now ? 2 : 0;
    if (!best || rank > best.rank || (rank === best.rank && until > best.until)) best = { item: entry.item, rank, until };
  }
  return best?.item ?? null;
}

/** The most limiting window; on a tie, the shorter one, which frees up sooner and matters first. */
function hottest(windows: PlanWindow[], shortFirst: (name: string) => boolean): PlanWindow | null {
  let best: PlanWindow | null = null;
  for (const window of windows) {
    if (!best || window.percent > best.percent || (window.percent === best.percent && shortFirst(window.name) && !shortFirst(best.name))) best = window;
  }
  return best;
}

function fromWindows(windows: PlanWindow[], shortFirst: (name: string) => boolean): Reading | null {
  const top = hottest(windows, shortFirst);
  if (!top) return null;
  return { percent: top.percent, limiter: top.name, resetsAt: top.resetsAt, windows, credits: null };
}

function addWindow(windows: PlanWindow[], window: PlanWindow | null): void {
  if (!window) return;
  const same = windows.findIndex((item) => item.name === window.name);
  if (same < 0) windows.push(window);
  else if (window.percent > windows[same].percent) windows[same] = window;
}

// ------------------------------------------------------------------ the answers

function claudeWindow(name: string, value: unknown): PlanWindow | null {
  const row = record(value);
  if (!row) return null;
  const percent = num(row.utilization, row.percent) ?? usedPercent(row.used, row.limit, row.remaining);
  if (percent === null) return null;
  return { name, percent: clamp(percent), resetsAt: isoTime(row.resets_at ?? row.resetsAt ?? row.reset_at ?? row.resetAt) };
}

/** Anthropic's OAuth usage: five_hour, seven_day and per-model seven_day_* windows. */
export function parseClaude(data: Record<string, unknown>): Reading | null {
  const windows: PlanWindow[] = [];
  addWindow(windows, claudeWindow("5-hour", data.five_hour));
  addWindow(windows, claudeWindow("7-day", data.seven_day));
  for (const [key, value] of Object.entries(data)) {
    const scoped = /^seven_day_(\w+)$/.exec(key);
    if (!scoped) continue;
    const label = scoped[1].replace(/_/g, " ");
    addWindow(windows, claudeWindow(`${label[0].toUpperCase()}${label.slice(1)} 7-day`, value));
  }
  const kinds: Record<string, string> = { session: "5-hour", weekly_all: "7-day" };
  for (const item of Array.isArray(data.limits) ? data.limits : []) {
    const row = record(item);
    if (!row) continue;
    const kind = String(row.kind ?? row.type ?? "");
    const model = record(row.scope)?.model;
    const label =
      kinds[kind] ?? (typeof model === "string" && model.trim() ? model.trim() : typeof record(model)?.display_name === "string" ? String(record(model)?.display_name) : "Weekly model");
    addWindow(windows, claudeWindow(label, row));
  }
  return fromWindows(windows, (name) => name === "5-hour");
}

/** xAI's billing for Grok Build: one credit percentage, split by product, over a billing period. */
export function parseGrok(data: Record<string, unknown>): Reading | null {
  const inner = record(data.config) ?? data;
  const percent = num(inner.creditUsagePercent, inner.credit_usage_percent, data.creditUsagePercent, data.credit_usage_percent);
  if (percent === null) return null;
  const period = record(inner.currentPeriod ?? inner.current_period ?? data.currentPeriod ?? data.current_period);
  let end: unknown = period?.end ?? period?.endsAt ?? period?.endTime;
  const endRecord = record(end);
  if (endRecord) end = num(endRecord.seconds, endRecord.secondsSinceEpoch) ?? endRecord.iso ?? endRecord.time;
  const resetsAt = isoTime(end);
  const windows: PlanWindow[] = [];
  const products = inner.productUsage ?? inner.product_usage ?? inner.categories ?? data.productUsage ?? data.product_usage ?? [];
  for (const item of Array.isArray(products) ? products : []) {
    const row = record(item);
    const used = num(row?.usagePercent, row?.usage_percent, row?.percent);
    if (!row || used === null) continue;
    addWindow(windows, { name: String(row.name ?? row.product ?? row.id ?? "Usage"), percent: clamp(used), resetsAt });
  }
  const credits = record(inner.extraUsageCredits ?? inner.extra_usage_credits ?? inner.credits);
  const top = hottest(windows, () => false);
  return {
    percent: clamp(percent),
    limiter: top?.name ?? null,
    resetsAt,
    windows,
    credits: credits ? num(credits.remaining, credits.balance, credits.amount, credits.usd) : num(inner.extraCredits, inner.extra_credits),
  };
}

function kimiLabel(row: Record<string, unknown>, detail: Record<string, unknown>): string {
  for (const key of ["name", "title", "scope"]) {
    const value = row[key] ?? detail[key];
    if (typeof value === "string" && value) return value;
  }
  const window = record(row.window) ?? {};
  const length = num(window.duration, row.duration, detail.duration);
  const unit = String(window.timeUnit ?? row.timeUnit ?? detail.timeUnit ?? "").toUpperCase();
  if (length) {
    if (unit.includes("MINUTE")) return length >= 60 && length % 60 === 0 ? `${length / 60}-hour` : `${length}-min`;
    if (unit.includes("HOUR")) return `${length}-hour`;
    if (unit.includes("DAY")) return `${length}-day`;
  }
  return "Limit";
}

function kimiWindow(label: string, value: unknown): PlanWindow | null {
  const row = record(value);
  if (!row) return null;
  const cap = num(row.limit);
  if (cap !== null && cap <= 0) return null;
  const ratio = num(row.used_ratio, row.usedRatio);
  let percent = usedPercent(row.used, row.limit, row.remaining) ?? (ratio !== null ? ratio * 100 : null) ?? num(row.utilization, row.percent, row.usage_percent);
  if (percent === null && row.limit === undefined && num(row.used) === 0) percent = 0;
  if (percent === null) return null;
  const name = typeof row.name === "string" && row.name ? row.name : typeof row.title === "string" && row.title ? row.title : label;
  return { name, percent: clamp(percent), resetsAt: isoTime(row.resetTime ?? row.reset_time ?? row.reset_at ?? row.resetAt ?? row.resets_at ?? row.resetsAt) };
}

/** Kimi Code's usages: the weekly allowance and shorter windows under `limits` or `usages`. */
export function parseKimi(data: Record<string, unknown>): Reading | null {
  const membership = record(record(data.user)?.membership) ?? record(data.membership);
  if (membership && (membership.level === "LEVEL_NONE" || membership.active === false)) return null;
  const windows: PlanWindow[] = [];
  addWindow(windows, kimiWindow("Weekly", data.usage));
  for (const item of Array.isArray(data.limits) ? data.limits : []) {
    const row = record(item);
    if (!row) continue;
    const detail = record(row.detail) ?? row;
    addWindow(windows, kimiWindow(kimiLabel(row, detail), detail));
  }
  const usages = record(data.usages);
  if (usages) {
    addWindow(windows, kimiWindow("5-hour", usages.limit_5h ?? usages.limit5h));
    addWindow(windows, kimiWindow("Weekly", usages.limit_7d ?? usages.limit7d));
    addWindow(windows, kimiWindow("Monthly", usages.limit_month_total ?? usages.monthTotal));
  }
  if (!windows.length) addWindow(windows, kimiWindow("Usage", data));
  return fromWindows(windows, (name) => name.toLowerCase().includes("hour"));
}

/** Codex's limits from its logs, named like the others. */
export function codexReading(limits: readonly UsageLimit[]): Reading | null {
  const name = (minutes: number) => (minutes % 1440 === 0 ? `${minutes / 1440}-day` : minutes % 60 === 0 ? `${minutes / 60}-hour` : `${minutes}-min`);
  const windows = [...limits]
    .sort((a, b) => Number(Boolean(a.name)) - Number(Boolean(b.name)) || a.windowMinutes - b.windowMinutes)
    .map((limit) => ({ name: limit.name || name(limit.windowMinutes), percent: clamp(limit.usedPercent), resetsAt: limit.resetsAt }));
  return fromWindows(windows, (label) => label.endsWith("-hour") || label.endsWith("-min"));
}

function limitOf(row: Record<string, unknown> | null, fallbackMinutes: number | null): UsageLimit | null {
  if (!row) return null;
  const percent = num(row.used_percent);
  const seconds = num(row.limit_window_seconds, row.window_seconds);
  const minutes = seconds !== null && seconds > 0 ? Math.round(seconds / 60) : (num(row.window_minutes, row.window_duration_mins) ?? fallbackMinutes);
  if (percent === null || minutes === null || minutes <= 0) return null;
  return { windowMinutes: minutes, usedPercent: clamp(percent), resetsAt: isoTime(row.reset_at ?? row.resets_at) };
}

/**
 * Codex's `wham/usage` answer: a primary and a secondary window, each with a used percentage.
 * A window that isn't there is left out, so an API-key login with no plan adds nothing.
 */
export function parseCodexWham(data: Record<string, unknown>): Reading | null {
  const rate = record(data.rate_limit) ?? {};
  const limits = [
    limitOf(record(rate.primary_window) ?? record(rate.primary) ?? record(data.five_hour), null),
    limitOf(record(rate.secondary_window) ?? record(rate.secondary) ?? record(data.weekly), null),
  ].filter((item): item is UsageLimit => item !== null);
  return codexReading(limits);
}

/** A Muse window. Some answers give what is left instead of what is used. */
function museLimit(row: Record<string, unknown> | null, fallbackMinutes: number): UsageLimit | null {
  if (!row) return null;
  if (num(row.used_percent) === null) {
    const left = num(row.remaining_percent, row.remaining);
    if (left !== null) row = { ...row, used_percent: 100 - left };
  }
  return limitOf(row, fallbackMinutes);
}

/**
 * Muse's subscription, either from Meta's sign-in answer (`subs_usage`) or from the
 * `subscription` frame a turn carries. `is_subs_active: false` means this login has no subscription.
 * An active plan with no windows yet is at 0%: Meta leaves `subs_usage` out until a window has
 * usage to report, and reading that as a failure kept showing a window that had already reset.
 */
export function parseMuse(data: Record<string, unknown>): Reading | null {
  if (data.is_subs_active === false) return null;
  const usage = record(data.subs_usage) ?? record(data.subscription) ?? (record(data.window) || record(data.weekly) ? data : null);
  const limits = usage ? [museLimit(record(usage.window), 300), museLimit(record(usage.weekly), 7 * 24 * 60)].filter((item): item is UsageLimit => item !== null) : [];
  if (!limits.length && data.is_subs_active === true) return codexReading([{ windowMinutes: 300, usedPercent: 0, resetsAt: null }]);
  return codexReading(limits);
}

/**
 * Antigravity CLI's quota summary (`agy -p /usage --output-format json`): groups of buckets
 * (`Gemini Models`, `Gemini 4 Argon`, `Claude and GPT models`), each with a remaining fraction
 * from 0 to 1 and a reset time.
 */
export function parseAgy(data: Record<string, unknown>): Reading | null {
  const inner = record(record(data.command)?.data) ?? data;
  const groups = Array.isArray(inner.groups) ? inner.groups : [];
  const windows: PlanWindow[] = [];
  for (const item of groups) {
    const group = record(item);
    if (!group) continue;
    const groupTitle = group.displayName ?? group.groupName ?? group.name;
    const groupName = typeof groupTitle === "string" ? groupTitle.trim() : "";
    const rawBuckets = (Array.isArray(group.buckets) ? group.buckets : []).map(record).filter((row): row is Record<string, unknown> => row !== null);
    // Put 5-hour windows ahead of weekly ones within a group, matching the other providers.
    const buckets = [...rawBuckets].sort((a, b) => (a.window === "5h" ? -1 : 1) - (b.window === "5h" ? -1 : 1));
    for (const bucket of buckets) {
      const fraction = num(bucket.remainingFraction, bucket.remaining_fraction);
      const used = fraction !== null ? Math.round((1 - fraction) * 1000) / 10 : num(bucket.usedPercent, bucket.used_percent, bucket.percent);
      if (used === null) continue;
      const resetsAt = isoTime(bucket.resetTime ?? bucket.reset_time ?? bucket.resetsAt ?? bucket.resets_at);
      const rawBucketId = bucket.bucketId ?? bucket.id;
      const bucketId = typeof rawBucketId === "string" ? rawBucketId : "";
      const win = typeof bucket.window === "string" ? bucket.window.toLowerCase() : "";
      // Leave untouched third-party buckets off the Gemini card unless they have usage.
      if ((bucketId.startsWith("3p-") || groupName === "Claude and GPT models") && used <= 0) continue;
      let name: string;
      if (groupName === "Gemini Models" || bucketId === "gemini-5h" || bucketId === "gemini-weekly") {
        name = win === "5h" || bucketId.endsWith("-5h") ? "5-hour" : win === "weekly" || bucketId.endsWith("-weekly") ? "7-day" : String(bucket.displayName || bucket.name || groupName || "Gemini");
      } else {
        const base =
          groupName === "Claude and GPT models"
            ? "Claude & GPT"
            : groupName || String(bucket.displayName ?? bucket.name ?? "").replace(/\s+Weekly\s+Limit$/i, "").trim() || bucketId || "Model";
        const suffix = buckets.length > 1 ? (win === "5h" ? " 5-hour" : win === "weekly" ? " 7-day" : win ? ` ${win}` : "") : "";
        name = `${base}${suffix}`;
      }
      addWindow(windows, { name, percent: clamp(used), resetsAt });
    }
  }
  return fromWindows(windows, (name) => name.includes("5-hour"));
}

// ------------------------------------------------------------------ the sign-ins

const AGY_TIMEOUT_MS = 15_000;
const CLI_AUTH_TEXT = /\b(401|403)\b|unauthori[sz]ed|auth(?:entication)? required|not (?:logged|signed) in|please run \/login|log ?in|sign ?in/i;
const CLI_LIMITED_TEXT = /\b429\b|rate.?limit|too many requests/i;

/** Runs an official CLI non-interactively with stdin closed and a hard timeout. */
function spawnCli(bin: string, args: readonly string[], timeoutMs: number, env: NodeJS.ProcessEnv, cwd: string): Promise<CliOutput> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: CliOutput) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, [...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      return done({ code: null, stdout: "", stderr: error instanceof Error ? error.message : String(error) });
    }
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let bytes = 0;
    const push = (list: Buffer[], chunk: Buffer) => {
      if (bytes >= 1_048_576) return;
      bytes += chunk.length;
      list.push(chunk);
    };
    child.stdout?.on("data", (chunk: Buffer) => push(out, chunk));
    child.stderr?.on("data", (chunk: Buffer) => push(err, chunk));
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 1000).unref();
      done({ code: null, stdout: Buffer.concat(out).toString("utf8"), stderr: "timed out" });
    }, timeoutMs);
    timer.unref();
    child.once("error", (error) => done({ code: null, stdout: "", stderr: error.message }));
    child.once("close", (code) => done({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

interface Provider {
  id: PlanId;
  /**
   * A signed-in CLI with no plan stays off the meter. Muse can be pay-as-you-go, and Antigravity
   * may be installed without a sign-in, so presence alone is not a subscription.
   */
  hideWithoutPlan?: boolean;
  /** How long before asking this provider again (defaults to FRESH_MS). */
  freshMs?: number;
  /** Null when this machine isn't signed in to it (or the CLI isn't installed). */
  signIn: (now: number) => SignIn | null | Promise<SignIn | null>;
}

function token(value: unknown): string | null {
  return typeof value === "string" && value.length >= 20 ? value : null;
}

function providers(home: string, env: NodeJS.ProcessEnv, agent: string): Provider[] {
  const base = { Accept: "application/json", "User-Agent": agent };
  const claudeDirs = env.CLAUDE_CONFIG_DIR ? env.CLAUDE_CONFIG_DIR.split(",").map((dir) => dir.trim()) : [path.join(home, ".claude")];
  const kimiDirs = [path.join(home, ".kimi-code"), path.join(home, ".kimi")];
  const configHome = env.XDG_CONFIG_HOME || path.join(home, ".config");
  const codexHome = env.CODEX_HOME || path.join(home, ".codex");
  return [
    {
      id: "claude",
      signIn: (now) => {
        const creds = claudeDirs.map((dir) => readJson(path.join(dir, ".credentials.json"))).find(Boolean);
        const oauth = record(creds?.claudeAiOauth);
        const access = token(oauth?.accessToken ?? oauth?.access_token);
        if (!access) return null;
        const expires = num(oauth?.expiresAt, oauth?.expires_at);
        if (expires !== null && expires <= now) return { expired: true };
        return {
          expired: false,
          ask: {
            url: "https://api.anthropic.com/api/oauth/usage",
            headers: { ...base, Authorization: `Bearer ${access}`, "anthropic-beta": "oauth-2025-04-20" },
            timeoutMs: 10_000,
            parse: parseClaude,
          },
        };
      },
    },
    {
      id: "grok",
      signIn: (now) => {
        const entry = grokLogin(readJson(path.join(home, ".grok", "auth.json")), now);
        const access = token(entry?.key ?? entry?.access_token);
        if (!access) return null;
        const expires = isoTime(entry?.expires_at);
        if (expires && Date.parse(expires) <= now) return { expired: true };
        return {
          expired: false,
          ask: {
            url: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
            headers: {
              ...base,
              Authorization: `Bearer ${access}`,
              "x-grok-client-surface": "grok-build",
              "x-xai-token-auth": "xai-grok-cli",
              "x-grok-client-version": "1",
            },
            timeoutMs: 6_000,
            parse: parseGrok,
          },
        };
      },
    },
    {
      id: "agy",
      hideWithoutPlan: true,
      signIn: () => {
        const bin = whichBin("agy", env.PATH ?? "");
        if (!bin) return null;
        return {
          expired: false,
          cli: {
            bin,
            args: ["-p", "/usage", "--output-format", "json"],
            timeoutMs: AGY_TIMEOUT_MS,
            parse: parseAgy,
          },
        };
      },
    },
    {
      id: "kimi",
      signIn: (now) => {
        const dir = kimiDirs.find((candidate) => fs.existsSync(path.join(candidate, "credentials", "kimi-code.json")));
        if (!dir) return null;
        const creds = readJson(path.join(dir, "credentials", "kimi-code.json"));
        const access = token(creds?.access_token ?? creds?.accessToken);
        if (!access) return null;
        const expires = jwtExpiry(access) ?? num(creds?.expires_at);
        if (expires !== null && expires * 1000 <= now) return { expired: true };
        const headers: Record<string, string> = { ...base, Authorization: `Bearer ${access}`, "X-Msh-Platform": "kimi_cli" };
        try {
          const device = fs.readFileSync(path.join(dir, "device_id"), "utf8").trim();
          if (device && /^[\x20-\x7e]+$/.test(device)) headers["X-Msh-Device-Id"] = device;
        } catch {
          /* optional */
        }
        return { expired: false, ask: { url: "https://api.kimi.com/coding/v1/usages", headers, timeoutMs: 6_000, parse: parseKimi } };
      },
    },
    {
      id: "codex",
      signIn: (now) => {
        const auth = readJson(path.join(codexHome, "auth.json"));
        const tokens = record(auth?.tokens) ?? auth;
        const access = token(tokens?.access_token);
        // An API-key login has no ChatGPT plan behind it.
        if (!access || auth?.auth_mode === "apikey") return null;
        const expires = jwtExpiry(access);
        if (expires !== null && expires * 1000 <= now) return { expired: true };
        const headers: Record<string, string> = { ...base, Authorization: `Bearer ${access}` };
        const account = tokens?.account_id;
        if (typeof account === "string" && account.length > 0 && /^[\x20-\x7e]+$/.test(account)) headers["ChatGPT-Account-Id"] = account;
        return { expired: false, ask: { url: "https://chatgpt.com/backend-api/wham/usage", headers, timeoutMs: 8_000, parse: parseCodexWham } };
      },
    },
    {
      id: "muse",
      hideWithoutPlan: true,
      freshMs: 30 * 60_000,
      signIn: () => {
        const auth = readJson(path.join(configHome, "muse", "auth.json"));
        const meta = record(record(auth?.providers)?.meta) ?? record(auth?.meta) ?? auth;
        // The device token. The LLM key beside it is for inference, and this call is not one.
        const access = token(meta?.access_token ?? meta?.dca_token);
        if (!access) return null;
        return {
          expired: false,
          ask: {
            url: "https://api.meta.ai/muse-code/key",
            method: "POST",
            headers: { ...base, Authorization: `Bearer ${access}`, "Content-Type": "application/json", "x-api-version": "1.0.0" },
            body: "{}",
            timeoutMs: 8_000,
            parse: parseMuse,
          },
        };
      },
    },
  ];
}

// ------------------------------------------------------------------ pace

/**
 * When `percent` reaches 100 at the pace of the recent points, or null if it won't within two
 * days, or not before the window resets (`resetsAt`). Only points from the same window
 * (`limiter`) count: a 5-hour window's climb says nothing about the week's.
 */
export function fullAt(history: readonly PlanPoint[], percent: number | null, now: number, window: { limiter?: string | null; resetsAt?: string | null } = {}): string | null {
  if (percent === null || percent >= 100) return null;
  let points: Array<{ t: number; v: number }> = [];
  for (const point of history) {
    const t = Date.parse(point.t);
    if (Number.isNaN(t)) continue;
    if (window.limiter && point.w && point.w !== window.limiter) continue;
    // A big drop is a window resetting; only the climb since then says anything.
    if (points.length && point.percent < points[points.length - 1].v - 15) points = [];
    points.push({ t, v: point.percent });
  }
  points = points.slice(-8);
  if (points.length < 3) return null;
  const n = points.length;
  const t0 = points[0].t;
  let sumT = 0;
  let sumV = 0;
  let sumTT = 0;
  let sumTV = 0;
  for (const { t, v } of points) {
    const x = t - t0;
    sumT += x;
    sumV += v;
    sumTT += x * x;
    sumTV += x * v;
  }
  const denominator = n * sumTT - sumT * sumT;
  if (!denominator) return null;
  const slope = (n * sumTV - sumT * sumV) / denominator;
  if (!(slope > 0)) return null;
  const left = (100 - percent) / slope;
  if (!Number.isFinite(left) || left <= 0 || left > 48 * 3600_000) return null;
  const resets = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
  if (Number.isFinite(resets) && now + left >= resets) return null;
  return new Date(now + left).toISOString();
}

// ------------------------------------------------------------------ the watcher

/** Limits a CLI already wrote into its own log, and when that line was written. */
interface LocalLimits {
  id: string;
  limits: readonly UsageLimit[];
  at?: string | null;
}

function stamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : time;
}

const NO_PLAN_TEXT =
  /\b(no[_ -]?active[_ -]?(subscriptions?|plans?|memberships?)|not[_ -]?subscribed|unable to verify your membership|memberships?\b.*\b(inactive|expired|benefits?|required)|subscriptions?\b.*\b(inactive|expired|required|ended|does not have access)|requires? a (subscription|payment method)|subscribe at\b|try kimi for coding|no_payg)\b/i;

function errorText(data: Record<string, unknown> | null): string {
  if (!data) return "";
  const err = record(data.error);
  const parts = [
    data.error_description,
    data.message,
    data.detail,
    data.title,
    typeof data.error === "string" ? data.error : null,
    err?.message,
    err?.error_description,
    err?.detail,
    err?.code,
    err?.type,
  ];
  return parts.filter((part): part is string => typeof part === "string" && part.length > 0).join(" ");
}

/** What {@link Saved.v} is now. */
const SAVED_VERSION = 2;

/** Whether a 2xx answer with no windows says this sign-in has no active plan, rather than an unknown format. */
function hasNoPlan(id: PlanId, data: Record<string, unknown>): boolean {
  if (NO_PLAN_TEXT.test(errorText(data))) return true;
  if (id === "muse") return data.is_subs_active === false || (data.require_payment === true && data.is_subs_active !== true);
  if (id === "kimi") {
    const membership = record(record(data.user)?.membership) ?? record(data.membership);
    const status = typeof membership?.status === "string" ? membership.status.toUpperCase() : "";
    if (membership && (membership.level === "LEVEL_NONE" || membership.level === "LEVEL_FREE" || membership.level === 0 || membership.active === false || status === "EXPIRED" || status === "INACTIVE" || status === "NONE")) return true;
    const usage = record(data.usage);
    if (usage && num(usage.limit) !== null && (num(usage.limit) ?? 0) <= 0) return true;
    if (Array.isArray(data.limits) && data.limits.length === 0) return true;
    if (Array.isArray(data.usages) && data.usages.length === 0) return true;
    const usages = record(data.usages);
    if (usages && Object.keys(usages).length === 0) return true;
    return false;
  }
  if (id === "codex") return data.plan_type === "free" || data.plan_type === "none" || ("rate_limit" in data && data.rate_limit === null);
  if (id === "claude") return ("five_hour" in data && data.five_hour === null) || (Array.isArray(data.limits) && data.limits.length === 0);
  if (id === "grok") {
    const inner = record(data.config) ?? data;
    return inner.currentPeriod === null || inner.current_period === null || inner.active === false || inner.hasSubscription === false;
  }
  const inner = record(record(data.command)?.data) ?? data;
  return Array.isArray(inner.groups) && inner.groups.length === 0;
}

interface Kept {
  reading: Reading | null;
  readAt: string | null;
  problem: PlanProblem | null;
  /** When the provider confirmed this login has no active plan; cleared once a plan answers. */
  noPlanAt: number | null;
  /** When the provider was last asked, answer or not. */
  askedAt: number;
}

interface Saved {
  last: Partial<Record<PlanId, { reading: Reading; readAt: string }>>;
  history: Partial<Record<PlanId, PlanPoint[]>>;
  /** When each signed-in CLI was last told it has no active plan, as ISO. */
  noPlan?: Partial<Record<PlanId, string>>;
  /**
   * 2 since 3.17.3. Before it, Gemini's numbers came from Google with Antigravity's sign-in,
   * which VibeForge no longer uses (src/shared/antigravity.ts), so those are dropped on load.
   */
  v?: number;
}

/** One pass: whether to ask online, and the limits CLIs left on this machine. */
export interface PlanAsk {
  network: boolean;
  local?: readonly LocalLimits[];
  fresh?: boolean;
  /** Skip spawning headless `agy -p /usage` on idle background ticks when a reading is already cached. */
  skipBackgroundAgy?: boolean;
}

export interface PlanWatcherOptions {
  home: string;
  /** Where the last numbers and the day's history are kept (percentages only, no sign-in). */
  file: string;
  agent?: string;
  env?: NodeJS.ProcessEnv;
  /** Dynamic per-account env overrides overlaid onto `env` on every pass. */
  resolveAccountEnv?: () => Record<string, string | null>;
  /** Returns a stable key naming the active account for `id` so switching accounts clears stale readings. */
  activeAccountKey?: (id: PlanId) => string;
  now?: () => number;
  fetch?: Fetch;
  runCli?: RunCli;
}

export class PlanWatcher {
  private readonly home: string;
  private readonly agent: string;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private readonly resolveAccountEnv?: () => Record<string, string | null>;
  private readonly activeAccountKey?: (id: PlanId) => string;
  private readonly lastAccountKeys = new Map<PlanId, string>();
  private readonly file: string;
  private readonly now: () => number;
  private readonly fetch: Fetch;
  private readonly customRunCli?: RunCli;
  private readonly kept = new Map<PlanId, Kept>();
  private history: Partial<Record<PlanId, PlanPoint[]>> = {};
  /** A file from before {@link SAVED_VERSION}, written again on the next pass. */
  private dropOld = false;
  private pass: Promise<PlanSummary> | null = null;
  private passOpts: { network: boolean; fresh?: boolean } | null = null;

  constructor(options: PlanWatcherOptions) {
    this.home = options.home;
    this.agent = options.agent ?? "VibeForge";
    this.baseEnv = options.env ?? process.env;
    this.resolveAccountEnv = options.resolveAccountEnv;
    this.activeAccountKey = options.activeAccountKey;
    this.file = options.file;
    this.now = options.now ?? Date.now;
    this.fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.customRunCli = options.runCli;
    const saved = readJson(this.file) as Partial<Saved> | null;
    if (saved && saved.v !== SAVED_VERSION) {
      delete saved.last?.agy;
      delete saved.noPlan?.agy;
      delete saved.history?.agy;
      this.dropOld = true;
    }
    for (const [id, last] of Object.entries(saved?.last ?? {})) {
      if (last?.reading && last.readAt) this.kept.set(id as PlanId, { reading: last.reading, readAt: last.readAt, problem: null, noPlanAt: null, askedAt: 0 });
    }
    for (const [id, at] of Object.entries(saved?.noPlan ?? {})) {
      const when = stamp(at);
      if (when !== null && PLAN_ORDER.includes(id as PlanId)) this.kept.set(id as PlanId, { reading: null, readAt: null, problem: null, noPlanAt: when, askedAt: 0 });
    }
    this.history = saved?.history ?? {};
  }

  /**
   * The plans this machine is signed in to. `network` allows asking the providers (and running
   * `agy -p /usage` for Gemini). `local` is limits a CLI already wrote into its own log (Codex,
   * Muse when a turn recorded them, or Antigravity's `/usage` screen); those show even while
   * asking is off. The newer of the log and a provider answer wins, by the log's own time. Only
   * one pass runs at a time.
   */
  summary(options: PlanAsk): Promise<PlanSummary> {
    if (this.pass) {
      if ((options.network && !this.passOpts?.network) || (options.fresh && !this.passOpts?.fresh)) {
        return this.pass.then(() => this.summary(options));
      }
      return this.pass;
    }
    this.passOpts = { network: options.network, fresh: options.fresh };
    this.pass = this.summaryNow(options).finally(() => {
      this.pass = null;
      this.passOpts = null;
    });
    return this.pass;
  }

  /** Clear cached numbers and throttle timestamp for one provider (e.g. after switching accounts). */
  invalidateProvider(id: PlanId): void {
    this.kept.delete(id);
    delete this.history[id];
    if (this.activeAccountKey) this.lastAccountKeys.set(id, this.activeAccountKey(id));
    this.save();
  }

  private currentEnv(): NodeJS.ProcessEnv {
    return this.resolveAccountEnv ? applyEnvOverrides(this.baseEnv, this.resolveAccountEnv()) : this.baseEnv;
  }

  private async summaryNow({ network, local = [], fresh, skipBackgroundAgy }: PlanAsk): Promise<PlanSummary> {
    const now = this.now();
    const env = this.currentEnv();
    const activeProviders = providers(this.home, env, this.agent);
    const shown: PlanId[] = [];
    const hidden = new Set<PlanId>();
    const signedIn = new Set<PlanId>();
    let dirty = false;
    const include = (id: PlanId) => {
      if (!shown.includes(id)) shown.push(id);
    };

    if (this.activeAccountKey) {
      for (const id of PLAN_ORDER) {
        const key = this.activeAccountKey(id);
        const prev = this.lastAccountKeys.get(id);
        if (prev !== undefined && prev !== key) {
          this.kept.delete(id);
          delete this.history[id];
          dirty = true;
        }
        this.lastAccountKeys.set(id, key);
      }
    }

    if (network) {
      const asks = activeProviders.map(async (provider) => {
        const signIn = await provider.signIn(now);
        const kept = this.kept.get(provider.id);
        if (!signIn) {
          if (kept || this.history[provider.id]?.length) {
            this.kept.delete(provider.id);
            delete this.history[provider.id];
            dirty = true;
          }
          return;
        }
        signedIn.add(provider.id);
        if (signIn.expired) {
          if (kept?.noPlanAt != null) {
            hidden.add(provider.id);
            return;
          }
          this.kept.set(provider.id, { reading: kept?.reading ?? null, readAt: kept?.readAt ?? null, problem: "signin", noPlanAt: null, askedAt: kept?.askedAt ?? 0 });
          include(provider.id);
          return;
        }
        const age = now - (kept?.askedAt ?? 0);
        if (
          age < (fresh ? FORCE_MS : (provider.freshMs ?? FRESH_MS)) ||
          (skipBackgroundAgy && !fresh && provider.id === "agy" && kept?.askedAt && age < 30 * 60_000)
        ) {
          if (kept?.noPlanAt != null || (provider.hideWithoutPlan && !kept?.reading)) hidden.add(provider.id);
          else include(provider.id);
          return;
        }
        const next = await this.ask(signIn, provider.id, env);
        if (next.noPlan) {
          const hadSaved = Boolean(kept?.reading || this.history[provider.id]?.length || kept?.noPlanAt == null);
          this.kept.set(provider.id, { reading: null, readAt: null, problem: null, noPlanAt: kept?.noPlanAt ?? now, askedAt: now });
          delete this.history[provider.id];
          if (hadSaved) dirty = true;
          hidden.add(provider.id);
          return;
        }
        if (!next.reading && (kept?.noPlanAt != null || (provider.hideWithoutPlan && !kept?.reading))) {
          this.kept.set(provider.id, { reading: null, readAt: null, problem: null, noPlanAt: kept?.noPlanAt ?? null, askedAt: now });
          hidden.add(provider.id);
          return;
        }
        include(provider.id);
        const reading = next.reading ?? kept?.reading ?? null;
        const clearedNoPlan = kept?.noPlanAt != null;
        this.kept.set(provider.id, { reading, readAt: next.reading ? new Date(now).toISOString() : (kept?.readAt ?? null), problem: next.problem, noPlanAt: null, askedAt: now });
        if (next.reading) dirty = this.remember(provider.id, next.reading.percent, now, next.reading.limiter) || clearedNoPlan || dirty;
      });
      await Promise.all(asks);
    }

    // A log fills in a plan this pass did not already hear, when the log is the newer of the two.
    // An older session line must not replace an online reading, or bring back a logged-out or ended plan.
    for (const entry of local) {
      if (!PLAN_ORDER.includes(entry.id as PlanId)) continue;
      const id = entry.id as PlanId;
      // Only a plan VibeForge also asks online needs that sign-in. Gemini's own /usage screen
      // needs none: Antigravity was signed in to show it.
      if (network && !signedIn.has(id) && id !== "agy" && activeProviders.some((provider) => provider.id === id)) continue;
      const reading = codexReading(entry.limits);
      if (!reading) continue;
      const kept = this.kept.get(id);
      const logAt = stamp(entry.at);
      if (kept?.noPlanAt != null && (logAt === null || logAt <= kept.noPlanAt)) continue;
      const keptAt = stamp(kept?.readAt);
      // Not newer than what is kept (an online answer, or this same log read before a restart): the kept numbers show.
      if (kept?.reading && (logAt === null || (keptAt !== null && logAt <= keptAt))) {
        include(id);
        continue;
      }
      const when = logAt ?? now;
      const clearedNoPlan = kept?.noPlanAt != null;
      this.kept.set(id, { reading, readAt: new Date(when).toISOString(), problem: null, noPlanAt: null, askedAt: kept?.askedAt ?? 0 });
      dirty = this.remember(id, reading.percent, when, reading.limiter) || clearedNoPlan || dirty;
      hidden.delete(id);
      include(id);
    }

    if (dirty || this.dropOld) this.save();
    return {
      providers: PLAN_ORDER.filter((id) => shown.includes(id) && !hidden.has(id)).map((id) => this.view(id, now)),
      checkedAt: new Date(now).toISOString(),
    };
  }

  private async ask(signIn: SignIn, id: PlanId, env: NodeJS.ProcessEnv): Promise<{ reading: Reading | null; problem: PlanProblem | null; noPlan?: boolean }> {
    if (signIn.expired) return { reading: null, problem: "signin" };
    if ("cli" in signIn) {
      const { cli } = signIn;
      let out: CliOutput;
      try {
        out = this.customRunCli
          ? await this.customRunCli(cli.bin, cli.args, cli.timeoutMs, env)
          : await spawnCli(cli.bin, cli.args, cli.timeoutMs, env, os.tmpdir());
      } catch {
        return { reading: null, problem: "offline" };
      }
      let data: Record<string, unknown> | null = null;
      try {
        data = record(JSON.parse(out.stdout));
      } catch {
        /* plain-text error or unexpected output */
      }
      const status = typeof data?.status === "string" ? data.status.toUpperCase() : "";
      const errMsg = [data ? errorText(data) : "", out.stderr, data ? "" : out.stdout].filter(Boolean).join(" ");
      if (out.code !== 0 || status === "ERROR" || status === "INVALID") {
        if (NO_PLAN_TEXT.test(errMsg) || (data && hasNoPlan(id, data))) return { reading: null, problem: null, noPlan: true };
        if (CLI_AUTH_TEXT.test(errMsg)) return { reading: null, problem: "signin" };
        if (CLI_LIMITED_TEXT.test(errMsg)) return { reading: null, problem: "limited" };
        return { reading: null, problem: "offline" };
      }
      const reading = data ? cli.parse(data) : null;
      if (reading) return { reading, problem: null };
      if (data && hasNoPlan(id, data)) return { reading: null, problem: null, noPlan: true };
      return { reading: null, problem: "unreadable" };
    }
    const { ask } = signIn;
    try {
      const response = await this.fetch(ask.url, { method: ask.method, headers: ask.headers, body: ask.body, redirect: "error", signal: AbortSignal.timeout(ask.timeoutMs) });
      if (response.status === 402 || (response.status === 404 && id === "kimi")) return { reading: null, problem: null, noPlan: true };
      if (response.status === 401) return { reading: null, problem: "signin" };
      if (response.status === 429) return { reading: null, problem: "limited" };
      const text = await response.text().catch(() => "");
      if (response.status === 403 || response.status === 400) {
        let parsed: Record<string, unknown> | null = null;
        try {
          parsed = record(JSON.parse(text));
        } catch {
          /* plain-text error */
        }
        if (NO_PLAN_TEXT.test(text) || (parsed && hasNoPlan(id, parsed))) return { reading: null, problem: null, noPlan: true };
        return { reading: null, problem: response.status === 403 ? "signin" : "offline" };
      }
      if (response.status < 200 || response.status >= 300) return { reading: null, problem: "offline" };
      const data = record(JSON.parse(text));
      const reading = data ? ask.parse(data) : null;
      if (reading) return { reading, problem: null };
      if (data && hasNoPlan(id, data)) return { reading: null, problem: null, noPlan: true };
      return { reading: null, problem: "unreadable" };
    } catch (error) {
      return { reading: null, problem: error instanceof SyntaxError ? "unreadable" : "offline" };
    }
  }

  /** Adds a point to the day's line, unless it only repeats the last one. */
  private remember(id: PlanId, percent: number, now: number, limiter: string | null = null): boolean {
    const points = (this.history[id] ?? []).filter((point) => now - Date.parse(point.t) < HISTORY_MS);
    const last = points[points.length - 1];
    if (last && last.percent === percent && (last.w ?? null) === limiter && now - Date.parse(last.t) < 10 * 60_000) {
      this.history[id] = points;
      return false;
    }
    points.push({ t: new Date(now).toISOString(), percent, ...(limiter ? { w: limiter } : {}) });
    this.history[id] = points;
    return true;
  }

  private view(id: PlanId, now: number): PlanProvider {
    const kept = this.kept.get(id);
    const history = (this.history[id] ?? []).filter((point) => now - Date.parse(point.t) < HISTORY_MS);
    const reading = kept?.reading;
    if (!reading) {
      return { id, percent: null, limiter: null, resetsAt: null, windows: [], credits: null, readAt: null, problem: kept?.problem ?? null, history, fullAt: null };
    }
    // A window that has reset since it was read starts again from nothing.
    const passed = (at: string | null) => Boolean(at && Date.parse(at) <= now);
    const windows = reading.windows.map((window) => (passed(window.resetsAt) ? { ...window, percent: 0, resetsAt: null } : window));
    let percent = reading.percent;
    let limiter = reading.limiter;
    let resetsAt = reading.resetsAt;
    if (passed(resetsAt)) {
      const top = hottest(windows, () => false);
      percent = id === "grok" ? 0 : (top?.percent ?? 0);
      limiter = id === "grok" ? limiter : (top?.name ?? null);
      resetsAt = id === "grok" ? null : (top?.resetsAt ?? null);
    }
    return {
      id,
      percent,
      limiter,
      resetsAt,
      windows,
      credits: reading.credits,
      readAt: kept.readAt,
      problem: kept.problem,
      history,
      fullAt: kept.problem ? null : fullAt(history, percent, now, { limiter, resetsAt }),
    };
  }

  private save(): void {
    const last: Saved["last"] = {};
    const noPlan: NonNullable<Saved["noPlan"]> = {};
    for (const [id, kept] of this.kept) {
      if (kept.reading && kept.readAt) last[id] = { reading: kept.reading, readAt: kept.readAt };
      else if (kept.noPlanAt !== null) noPlan[id] = new Date(kept.noPlanAt).toISOString();
    }
    const payload: Saved = Object.keys(noPlan).length ? { v: SAVED_VERSION, last, history: this.history, noPlan } : { v: SAVED_VERSION, last, history: this.history };
    this.dropOld = false;
    try {
      writeFileAtomic(this.file, JSON.stringify(payload), { mode: 0o600 });
    } catch {
      /* the numbers come back on the next answer */
    }
  }
}
