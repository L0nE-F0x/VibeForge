import { launchKind } from "./launch-options.js";

// Google's Antigravity terms (section 6, as of 30 Nov 2026) call using other software to access
// Antigravity "a breach", with suspension of the Antigravity and Gemini CLI accounts as the
// consequence, and the FAQ says wrapping `agy` inside other apps "is not supported under consumer
// plans". Until Google says more, VibeForge never uses the Antigravity sign-in itself, leaves
// Antigravity out of CLIs talking to each other unless a person lets it in, and asks before Viby
// plans with it. Opening the official `agy` in a Code pane stays as it is.

/** Google's own page on it, linked from the warnings. */
export const ANTIGRAVITY_TERMS_URL = "https://antigravity.google/docs/faq/";

/** Whether a CLI row is Google's Antigravity CLI. */
export function isAntigravity(row: { id: string; bin?: string | null } | null | undefined): boolean {
  return Boolean(row && launchKind({ id: row.id, bin: row.bin || row.id }) === "agy");
}
