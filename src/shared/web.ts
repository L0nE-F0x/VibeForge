// Viby's web step (kind "web"): search the web or read one public page, read-only. Pure and
// Node-free so the main process, the plan card and the phone check a step the same way. The
// fetching and searching itself is src/core/web.ts.

import type { OrchestratorSettings, VibyWebSearch, VibyWebSettings } from "../core/types.js";

export type WebAction = "search" | "fetch";

export const WEB_SEARCH_PROVIDERS: readonly VibyWebSearch[] = ["planner", "brave", "tavily", "searxng"];

/**
 * Off until the person turns it on (Settings → Viby → Web access, or a settings step they say Go to):
 * like every networked feature but the update check (docs/principles.md). Strict Offline keeps it off.
 */
export const DEFAULT_VIBY_WEB: VibyWebSettings = { on: false, search: "planner", url: "", key: "" };

/** The longest query a web search sends. */
export const MAX_WEB_QUERY = 300;
/** The longest address a fetch opens. */
export const MAX_WEB_URL = 2000;

export function normalizeWebSearch(raw: unknown): VibyWebSearch | null {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase().replace(/[\s_.-]+/g, "") : "";
  if (!clean) return null;
  if (/^(?:planner|cli|viby|vibyplanner|plannercli|auto|default|builtin|keyless|nokey)$/.test(clean)) return "planner";
  if (/^(?:brave|bravesearch|braveapi|bravesearchapi)$/.test(clean)) return "brave";
  if (/^(?:tavily|tavilysearch|tavilyapi)$/.test(clean)) return "tavily";
  if (/^(?:searxng|searx|searchxng)$/.test(clean)) return "searxng";
  return null;
}

/** Viby's web settings with every field there, whatever settings.json held. */
export function normalizeVibyWeb(raw: unknown, defaults: VibyWebSettings = DEFAULT_VIBY_WEB): VibyWebSettings {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<VibyWebSettings>) : {};
  const url = typeof value.url === "string" ? value.url.trim().slice(0, 500) : defaults.url;
  const key = typeof value.key === "string" ? value.key.trim().slice(0, 500) : defaults.key;
  return {
    on: typeof value.on === "boolean" ? value.on : defaults.on,
    search: normalizeWebSearch(value.search) ?? defaults.search,
    url,
    key,
  };
}

export function vibyWeb(orchestrator: Pick<OrchestratorSettings, "web"> | undefined): VibyWebSettings {
  return normalizeVibyWeb(orchestrator?.web);
}

/** "search" or "fetch" from what a planner wrote; a bare URL is a fetch, a bare query a search. */
export function normalizeWebAction(action: string | undefined, target = "", prompt = ""): WebAction | null {
  const clean = (action ?? "").trim().toLowerCase();
  if (/^(?:search|find|query|lookup|look-up|google|websearch|web-search)$/.test(clean)) return "search";
  if (/^(?:fetch|open|read|get|visit|browse|load|page|webfetch|web-fetch|read-page)$/.test(clean)) return "fetch";
  if (clean) return null;
  if (looksLikeUrl(target) || looksLikeUrl(prompt)) return "fetch";
  return prompt.trim() || target.trim() ? "search" : null;
}

function looksLikeUrl(text: string): boolean {
  return /^(?:https?:\/\/|www\.)\S+$/i.test(text.trim());
}

/** IPv4 dotted quad as four numbers, or null. */
function ipv4Parts(host: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const parts = match.slice(1).map(Number);
  return parts.every((part) => part >= 0 && part <= 255) ? parts : null;
}

/**
 * Whether an IP address is this machine, its local network, or otherwise not the public internet:
 * loopback, private ranges, link-local, carrier NAT, multicast, unspecified, and the IPv6 forms of
 * those (including IPv4-mapped ones). A web step never reads these: they are the person's own
 * services (VibeForge's phone page, a local model server, a router), not public pages.
 */
export function isPrivateAddress(address: string): boolean {
  const host = address.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b] = v4;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0 && v4[2] === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (!host.includes(":")) return false;
  if (host === "::" || host === "::1") return true;
  const mapped = /^::ffff:(?:0:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(host);
  if (mapped) return isPrivateAddress(mapped[1]);
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (hexMapped) {
    const hi = Number.parseInt(hexMapped[1], 16);
    const lo = Number.parseInt(hexMapped[2], 16);
    return isPrivateAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = Number.parseInt(host.split(":")[0] || "0", 16);
  // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast.
  return (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80 || (first & 0xff00) === 0xff00;
}

/** A host name that is never a public site: this machine or the local network by name, or a private address. */
export function isPrivateHostname(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (/\.(?:local|internal|lan|home|corp|intranet|home\.arpa|localdomain)$/.test(host)) return true;
  if (ipv4Parts(host) || host.includes(":") || host.startsWith("[")) return isPrivateAddress(host);
  // A bare word (no dot) is a name on the local network, never a public site.
  if (!host.includes(".")) return true;
  // Numeric forms browsers read as IPv4 (2130706433, 0x7f.1): never a public site's name.
  if (/^[0-9x.]+$/.test(host)) return true;
  return false;
}

export type WebUrlProblem = "scheme" | "credentials" | "private" | "invalid" | "long";

/**
 * A web step's address as it will be opened: http(s) only, no user:password@, not this machine or
 * the local network. `www.example.com/page` gains https://. The fragment is dropped (it never
 * reaches the site anyway).
 */
export function cleanWebUrl(raw: string): { url: string; problem: null } | { url: null; problem: WebUrlProblem } {
  let text = (raw ?? "").trim().replace(/^<|>$/g, "");
  if (!text) return { url: null, problem: "invalid" };
  if (text.length > MAX_WEB_URL) return { url: null, problem: "long" };
  if (/^www\./i.test(text)) text = `https://${text}`;
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return { url: null, problem: "invalid" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return { url: null, problem: "scheme" };
  if (parsed.username || parsed.password) return { url: null, problem: "credentials" };
  if (isPrivateHostname(parsed.hostname)) return { url: null, problem: "private" };
  parsed.hash = "";
  return { url: parsed.toString(), problem: null };
}

/** Why a web step can't run as written: a search needs words, a fetch a public http(s) address. */
export function webStepIssue(step: { action?: string; prompt: string; target: string }): "prompt" | "target" | null {
  const action = normalizeWebAction(step.action, step.target, step.prompt);
  if (!action) return "prompt";
  if (action === "search") return step.prompt.trim() ? null : "prompt";
  return cleanWebUrl(step.target || step.prompt).url ? null : "target";
}

/**
 * The same address for comparing whether one was seen before: lower-case host, no fragment, no
 * trailing slash, no "www.".
 */
export function comparableUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.hash = "";
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const tail = `${parsed.pathname}${parsed.search}`.replace(/\/+$/, "");
    return `${host}${tail}`;
  } catch {
    return raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[#].*$/, "").replace(/\/+$/, "");
  }
}

/** Web addresses written out in text, with or without https:// ("omarchy.org/manual" said aloud counts). */
const ADDRESS_IN_TEXT = /(?:\bhttps?:\/\/[^\s<>"'`)\]]+|\b(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?::\d{2,5})?(?:[/?][^\s<>"'`)\]]*)?)/gi;

/** Whether a web page address appears in some text: what the person said, or results Viby read earlier. */
export function urlSeenIn(url: string, texts: readonly string[]): boolean {
  const wanted = comparableUrl(url);
  if (!wanted) return false;
  for (const text of texts) {
    for (const found of text.match(ADDRESS_IN_TEXT) ?? []) {
      const clean = found.replace(/[.,;:!?]+$/, "");
      if (comparableUrl(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`) === wanted) return true;
    }
  }
  return false;
}
