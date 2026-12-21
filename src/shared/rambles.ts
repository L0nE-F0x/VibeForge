// RambleVibes: offline voice/text rambles recorded on the phone companion and distilled into
// clean, split, agent-legible prompts once reconnected to a powered-on VibeForge computer.
// Pure cross-process types and helpers — no Node or Electron imports.

import { launchKind, type PlannerModel } from "./launch-options.js";

export type RambleTargetKind = "existing" | "new" | "general";

export interface RambleDistiller {
  engineId: string;
  engineLabel: string;
  model: string;
  effort: string;
}

export interface RambleItem {
  id: string;
  /** Client-generated UUID for the offline ramble recording/note, used for idempotent dedup. */
  sourceId: string;
  title: string;
  /** Matched workspace id when `targetKind === "existing"`, else null. */
  workspaceId: string | null;
  /** Human target label: existing workspace name, proposed new project name, or "". */
  targetName: string;
  targetKind: RambleTargetKind;
  /** Clean, agent-legible prompt distilled from the ramble. */
  prompt: string;
  /** Original raw transcript (or typed note), scrubbed of secrets. */
  transcript: string;
  distilledBy: RambleDistiller;
  recordedAt: string;
  createdAt: string;
  durationSec?: number;
  note?: string;
}

export interface RambleEngineOption {
  id: string;
  label: string;
  company: string;
  available: boolean;
  models: PlannerModel[];
  efforts: string[];
}

export interface RambleMeta {
  canHear: boolean;
  engines: RambleEngineOption[];
  defaultEngineId: string;
  workspaces: Array<{ id: string; name: string }>;
  inboxCount: number;
}

export interface RambleDistillInput {
  sourceId: string;
  transcript: string;
  engineId?: string;
  model?: string;
  effort?: string;
  /** Optional target chosen on the phone: "", "__new__", or an existing workspace id/name. */
  workspaceHint?: string;
  note?: string;
  recordedAt?: string;
  durationSec?: number;
}

export interface RambleItemPatch {
  title?: string;
  prompt?: string;
  workspaceId?: string | null;
  targetName?: string;
  targetKind?: RambleTargetKind;
}

export interface RambleSummary {
  title: string;
  targetName: string;
  targetKind: RambleTargetKind;
}

export const RAMBLE_TRANSCRIPT_MAX = 32_000;
export const RAMBLE_PROMPT_MAX = 8_000;
export const RAMBLE_TITLE_MAX = 140;
export const RAMBLE_NOTE_MAX = 240;
export const RAMBLE_INBOX_CAP = 100;
export const RAMBLE_SOURCES_CAP = 200;
export const RAMBLE_NEW_HINT = "__new__";

export const RAMBLE_DISTILL_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    items: {
      type: "array",
      minItems: 1,
      maxItems: 12,
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          title: { type: "string" },
          targetKind: { type: "string", enum: ["existing", "new", "general"] },
          workspace: { type: "string" },
          prompt: { type: "string" },
        },
        required: ["title", "targetKind", "workspace", "prompt"],
      },
    },
  },
  required: ["items"],
} as const;

export const STRICT_RAMBLE_DISTILL_SCHEMA = RAMBLE_DISTILL_SCHEMA;

const COMPANY_BY_KIND: Record<string, string> = {
  claude: "Anthropic",
  codex: "OpenAI",
  grok: "xAI",
  agy: "Google",
  copilot: "GitHub",
  muse: "Meta",
  kimi: "Moonshot",
  cursor: "Cursor",
  pi: "Pi",
};

/** Human provider/company label shown beside each CLI inside RambleVibes settings. */
export function companyForEngine(row: { id: string; bin: string }): string {
  if (row.id === "local") return "Local AI";
  const kind = launchKind(row);
  return (kind && COMPANY_BY_KIND[kind]) || "CLI";
}

export function isRambleTargetKind(value: unknown): value is RambleTargetKind {
  return value === "existing" || value === "new" || value === "general";
}

export function isSafeRambleId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{6,80}$/.test(value);
}

/**
 * Formats a distilled RambleVibes item into a clear message handed to Viby. Viby then asks
 * before executing according to the user's approval level — nothing auto-starts.
 */
export function formatRambleForViby(item: Pick<RambleItem, "title" | "targetKind" | "targetName" | "prompt">): string {
  const header =
    item.targetKind === "existing" && item.targetName
      ? `From RambleVibes for workspace "${item.targetName}" — ${item.title}`
      : item.targetKind === "new" && item.targetName
        ? `From RambleVibes (create a new project workspace named "${item.targetName}") — ${item.title}`
        : `From RambleVibes — ${item.title}`;
  return `${header}\n\n${item.prompt.trim()}`;
}
