import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsx.js";
import { scrubSecrets } from "../shared/secret-scrub.js";
import type { AuditCategory, AuditEvent, AuditOutcome, AuditQuery } from "../shared/security.js";

export const AUDIT_LOG_FILENAME = "security-audit.jsonl";
export const AUDIT_MAX_BYTES = 2 * 1024 * 1024;
export const AUDIT_MAX_LINES = 5_000;
export const AUDIT_KEEP_LINES = 2_500;
export const AUDIT_DEFAULT_LIMIT = 200;
export const AUDIT_MAX_LIMIT = 1_000;

const VALID_CATEGORIES = new Set<AuditCategory>([
  "auth",
  "lockdown",
  "phone",
  "computer-use",
  "viby",
  "sync",
  "control-socket",
  "engines",
  "policy",
]);

const VALID_OUTCOMES = new Set<AuditOutcome>(["ok", "denied", "failed", "info"]);

export interface AuditLogOptions {
  maxBytes?: number;
  maxLines?: number;
  keepLines?: number;
  now?: () => Date;
}

export function auditLogPath(dataRoot: string): string {
  return path.join(dataRoot, "logs", AUDIT_LOG_FILENAME);
}

function cleanText(text: string, max: number): string {
  return scrubSecrets(text).replace(/[\r\n\x00-\x08\x0b-\x1f\x7f]+/g, " ").trim().slice(0, max);
}

function cleanMeta(meta: Record<string, string | number | boolean> | undefined): Record<string, string | number | boolean> | undefined {
  if (!meta) return undefined;
  const out: Record<string, string | number | boolean> = {};
  let count = 0;
  for (const [key, value] of Object.entries(meta)) {
    if (count >= 24) break;
    const cleanKey = key.replace(/[\r\n\x00-\x1f\x7f]/g, "").trim().slice(0, 60);
    if (!cleanKey) continue;
    if (typeof value === "string") {
      out[cleanKey] = cleanText(value, 300);
      count += 1;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[cleanKey] = value;
      count += 1;
    } else if (typeof value === "boolean") {
      out[cleanKey] = value;
      count += 1;
    }
  }
  return count > 0 ? out : undefined;
}

function parseLine(line: string): AuditEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = parsed as Partial<AuditEvent>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  if (typeof raw.at !== "string" || !raw.at) return null;
  if (typeof raw.category !== "string" || !VALID_CATEGORIES.has(raw.category as AuditCategory)) return null;
  if (typeof raw.action !== "string" || !raw.action) return null;
  if (typeof raw.outcome !== "string" || !VALID_OUTCOMES.has(raw.outcome as AuditOutcome)) return null;
  if (typeof raw.summary !== "string") return null;
  const meta = raw.meta && typeof raw.meta === "object" && !Array.isArray(raw.meta) ? cleanMeta(raw.meta as Record<string, string | number | boolean>) : undefined;
  return {
    id: raw.id,
    at: raw.at,
    category: raw.category as AuditCategory,
    action: raw.action,
    outcome: raw.outcome as AuditOutcome,
    summary: raw.summary,
    ...(meta ? { meta } : {}),
  };
}

/**
 * Pure local `0o600` JSONL security audit log with bounded rotation, secret scrubbing,
 * filtering, clear, and export support.
 */
export class AuditLog {
  private readonly maxBytes: number;
  private readonly maxLines: number;
  private readonly keepLines: number;
  private readonly now: () => Date;

  constructor(
    readonly file: string,
    opts: AuditLogOptions = {},
  ) {
    this.maxBytes = Math.max(4_096, opts.maxBytes ?? AUDIT_MAX_BYTES);
    this.maxLines = Math.max(10, opts.maxLines ?? AUDIT_MAX_LINES);
    this.keepLines = Math.max(5, Math.min(this.maxLines - 1, opts.keepLines ?? AUDIT_KEEP_LINES));
    this.now = opts.now ?? (() => new Date());
  }

  append(input: Omit<AuditEvent, "id" | "at">): AuditEvent {
    const meta = cleanMeta(input.meta);
    const event: AuditEvent = {
      id: randomUUID(),
      at: this.now().toISOString(),
      category: VALID_CATEGORIES.has(input.category) ? input.category : "policy",
      action: cleanText(input.action, 80) || "event",
      outcome: VALID_OUTCOMES.has(input.outcome) ? input.outcome : "info",
      summary: cleanText(input.summary, 500),
      ...(meta ? { meta } : {}),
    };
    const line = `${JSON.stringify(event)}\n`;
    try {
      const dir = path.dirname(this.file);
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.chmodSync(dir, 0o700);
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      fs.chmodSync(this.file, 0o600);
      this.maybeRotate();
    } catch {
      /* audit logging must never break user actions */
    }
    return event;
  }

  private readRawLines(): string[] {
    try {
      return fs.readFileSync(this.file, "utf8").split("\n").filter((line) => line.trim().length > 0);
    } catch {
      return [];
    }
  }

  private maybeRotate(): void {
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    const overBytes = size > this.maxBytes;
    const lines = this.readRawLines();
    if (!overBytes && lines.length <= this.maxLines) return;

    let kept = lines.slice(-this.keepLines);
    // Ensure rotated file also respects maxBytes even if individual lines are large.
    let body = kept.length ? `${kept.join("\n")}\n` : "";
    while (kept.length > 1 && Buffer.byteLength(body, "utf8") > this.maxBytes) {
      kept = kept.slice(Math.max(1, Math.floor(kept.length / 4)));
      body = `${kept.join("\n")}\n`;
    }
    writeFileAtomic(this.file, body, { mode: 0o600 });
  }

  private readEvents(): AuditEvent[] {
    const out: AuditEvent[] = [];
    for (const line of this.readRawLines()) {
      const parsed = parseLine(line);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /** Matching audit events, newest first. */
  list(query: AuditQuery = {}): AuditEvent[] {
    const limit =
      typeof query.limit === "number" && Number.isFinite(query.limit)
        ? Math.max(1, Math.min(AUDIT_MAX_LIMIT, Math.round(query.limit)))
        : AUDIT_DEFAULT_LIMIT;
    const category = query.category && query.category !== "all" ? query.category : null;
    const outcome = query.outcome && query.outcome !== "all" ? query.outcome : null;
    const needle = (query.search ?? "").trim().toLowerCase();

    const events = this.readEvents().reverse();
    const matched: AuditEvent[] = [];
    for (const event of events) {
      if (category && event.category !== category) continue;
      if (outcome && event.outcome !== outcome) continue;
      if (needle) {
        const metaText = event.meta ? Object.entries(event.meta).map(([k, v]) => `${k}=${String(v)}`).join(" ") : "";
        const hay = `${event.category} ${event.action} ${event.outcome} ${event.summary} ${metaText}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      matched.push(event);
      if (matched.length >= limit) break;
    }
    return matched;
  }

  count(): number {
    return this.readEvents().length;
  }

  clear(): void {
    try {
      fs.rmSync(this.file, { force: true });
    } catch {
      /* already gone */
    }
  }

  /** Export filtered audit events as scrubbed JSONL. */
  exportJsonl(query: AuditQuery = {}): string {
    const events = this.list(query);
    if (!events.length) return "";
    return `${events.map((event) => JSON.stringify(event)).join("\n")}\n`;
  }
}
