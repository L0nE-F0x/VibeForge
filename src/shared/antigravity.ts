import { launchKind } from "./launch-options.js";

// Google's Antigravity terms (updated 1 Dec 2026) explicitly permit running the unmodified `agy`
// harness through its supported interfaces — including wrapping it in a UI, calling it from
// another harness, and running `agy -p` in headless mode — while forbidding (a) using Antigravity
// OAuth tokens directly outside the official runtime and (b) repurposing the harness as a raw
// model proxy for an external agent loop. Violations affect only Antigravity access (with an
// appeal path), never the broader Google account.
//
// VibeForge therefore drives unmodified `agy` freely and reads Gemini plan limits through
// `agy -p /usage --output-format json` (never touching OAuth tokens). Using `agy` as Viby's own
// planner stays opt-in (excluded from automatic fallback) because Viby's multi-step inspect and
// planning loop sits in a gray area under clause (b).

/** Google's Antigravity Terms of Service, linked from the planner note. */
export const ANTIGRAVITY_TERMS_URL = "https://antigravity.google/terms/";

/** Whether a CLI row is Google's Antigravity CLI. */
export function isAntigravity(row: { id: string; bin?: string | null } | null | undefined): boolean {
  return Boolean(row && launchKind({ id: row.id, bin: row.bin || row.id }) === "agy");
}
