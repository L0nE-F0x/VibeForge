// Pure, browser-safe contracts for Workspace Playbooks & Companion Services.

export type PlaybookServiceSource =
  | "workspace"
  | "playbook"
  | "package"
  | "makefile"
  | "cargo"
  | "python"
  | "docker";

export interface WorkspaceServiceConfig {
  id: string;
  name: string;
  command: string;
  /** Optional subdirectory relative to the workspace root. */
  cwd?: string;
  /** Optional localhost/http(s) URL to open in Code's Side Browser once started. */
  url?: string;
}

export interface PlaybookService extends WorkspaceServiceConfig {
  source: PlaybookServiceSource;
  /** `"confirm"` when the command is classified high-risk (network, mutation, shell operators). */
  risk: "safe" | "confirm";
}

const MAX_SERVICES = 24;
const MAX_NAME = 80;
const MAX_COMMAND = 400;
const MAX_CWD = 200;
const MAX_URL = 300;

function slugServiceId(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "service";
}

function cleanLine(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.replace(/[\r\n\0]+/g, " ").trim();
  return trimmed.slice(0, max);
}

function cleanOptionalUrl(value: unknown): string | undefined {
  const raw = cleanLine(value, MAX_URL);
  if (!raw) return undefined;
  if (/^https?:\/\/\S+$/i.test(raw)) return raw;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\]):\d{2,5}(?:\/\S*)?$/i.test(raw)) return `http://${raw}`;
  return undefined;
}

function cleanOptionalCwd(value: unknown): string | undefined {
  const raw = cleanLine(value, MAX_CWD).replace(/\\/g, "/");
  if (!raw || raw === "." || raw === "./") return undefined;
  if (raw.startsWith("/") || raw.startsWith("~") || raw.split("/").includes("..")) return undefined;
  return raw.replace(/^\/+|\/+$/g, "");
}

/** Validate and normalize saved workspace services or `.vibeforge/playbook.yaml` entries. */
export function normalizeWorkspaceServices(value: unknown): WorkspaceServiceConfig[] {
  if (!Array.isArray(value)) return [];
  const used = new Set<string>();
  const out: WorkspaceServiceConfig[] = [];
  for (const item of value) {
    if (out.length >= MAX_SERVICES) break;
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const name = cleanLine(record.name, MAX_NAME);
    const command = cleanLine(record.command, MAX_COMMAND);
    if (!name || !command) continue;
    const baseId = slugServiceId(cleanLine(record.id, 60) || name);
    let id = baseId;
    let n = 2;
    while (used.has(id)) {
      id = `${baseId}-${n}`;
      n += 1;
    }
    used.add(id);
    const cwd = cleanOptionalCwd(record.cwd);
    const url = cleanOptionalUrl(record.url);
    out.push({
      id,
      name,
      command,
      ...(cwd ? { cwd } : {}),
      ...(url ? { url } : {}),
    });
  }
  return out;
}

/**
 * Extract unique local dev URLs printed by a running service (e.g. Vite, Next, uvicorn, Cargo)
 * normalizing `0.0.0.0` / `127.0.0.1` / `[::]` to `http://localhost:PORT/...` when helpful.
 */
export function extractLocalUrls(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const re = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})(?:\/[^\s"'`<>)\]]*)?/gi;
  for (const match of text.matchAll(re)) {
    let raw = match[0];
    while (raw.length > 0 && /[.,;:!?)]$/.test(raw)) raw = raw.slice(0, -1);
    const normalized = raw.replace(/^http:\/\/(?:0\.0\.0\.0|\[::\]):/i, "http://localhost:");
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    found.push(normalized);
    if (found.length >= 6) break;
  }
  return found;
}
