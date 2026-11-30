import type { UsageLimit } from "./usage.js";

// Gemini's plan limits, read off Antigravity CLI's own `/usage` screen when a person runs it in a
// VibeForge terminal. Antigravity asks Google itself; VibeForge never types `/usage`, never uses
// Antigravity's sign-in and never asks Google (src/shared/antigravity.ts). It only reads what is
// already on the screen, as the person does.
//
// The screen, as Antigravity CLI 1.5 draws it (colours left out):
//
//   Models & Quota
//   GEMINI MODELS
//     Weekly Limit Remaining
//   [████████████████░░░░…] 32.82%
//   Refreshes in 3d 4h 55m
//     Five Hour Limit Remaining
//   [██████████████████████] 100.00%
//   Quota available
//   CLAUDE AND GPT MODELS
//     …

/** Shows the screen is Antigravity's quota view. */
export const AGY_QUOTA_MARK = "Models & Quota";

const WEEK = 7 * 24 * 60;
const FIVE_HOURS = 5 * 60;

/** "3d 4h 55m", "4h", "12m" as minutes; null when there's no such time. */
function minutesIn(text: string): number | null {
  const parts = [...text.matchAll(/(\d+)\s*([dhm])\b/g)];
  if (!parts.length) return null;
  return parts.reduce((total, [, count, unit]) => total + Number(count) * (unit === "d" ? 1440 : unit === "h" ? 60 : 1), 0);
}

/** "CLAUDE AND GPT MODELS" as the card names it. */
function groupLabel(header: string): string {
  const words = header.replace(/\s+MODELS$/i, "").trim().toLowerCase();
  if (words === "claude and gpt") return "Claude & GPT";
  return words.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

/**
 * The windows on an Antigravity `/usage` screen, as used percentages, or null when the screen
 * isn't one. Gemini's own group is the plan's 5-hour and 7-day; another group (Claude and GPT
 * models) shows only once some of it is used, as its own named windows.
 */
export function parseAgyQuota(screen: string, now: number): UsageLimit[] | null {
  // The last copy: a view drawn more than once (or scrolled back over) shows the newest at the end.
  const start = screen.lastIndexOf(AGY_QUOTA_MARK);
  if (start < 0) return null;
  const lines = screen
    .slice(start)
    .split("\n")
    .map((line) => line.trim());
  const limits: UsageLimit[] = [];
  const seen = new Set<string>();
  let group = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[A-Z0-9 &]+MODELS$/.test(line)) {
      group = line;
      continue;
    }
    const kind = /^(Weekly|Five Hour) Limit Remaining$/i.exec(line)?.[1]?.toLowerCase();
    if (!kind || !group || seen.has(`${group} ${kind}`)) continue;
    seen.add(`${group} ${kind}`);
    // The bar and its percentage, then when it refreshes, on the next lines.
    const bar = lines.slice(i + 1, i + 3).find((next) => /\d+(?:\.\d+)?\s*%/.test(next));
    const left = bar ? Number(/(\d+(?:\.\d+)?)\s*%/.exec(bar)?.[1]) : Number.NaN;
    if (!Number.isFinite(left)) continue;
    const refresh = lines.slice(i + 1, i + 4).find((next) => /^Refreshes in\b/i.test(next));
    const minutes = refresh ? minutesIn(refresh) : null;
    const used = Math.min(100, Math.max(0, Math.round((100 - left) * 100) / 100));
    const windowMinutes = kind === "weekly" ? WEEK : FIVE_HOURS;
    const gemini = /^GEMINI MODELS$/.test(group);
    if (!gemini && used <= 0) continue;
    limits.push({
      windowMinutes,
      usedPercent: used,
      resetsAt: minutes !== null ? new Date(now + minutes * 60_000).toISOString() : null,
      ...(gemini ? {} : { name: `${groupLabel(group)} ${kind === "weekly" ? "7-day" : "5-hour"}` }),
    });
  }
  return limits.length ? limits : null;
}
