// Viby's web step (kind "web"): search the web or read one public page, read-only. Pure and
// Node-free so the main process, the plan card and the phone check a step the same way. The
// fetching and searching itself is src/core/web.ts.

import type { OrchestratorSettings, VibyWebKeyService, VibyWebSearch, VibyWebSettings } from "../core/types.js";
import { KEYRING_TOKEN_SENTINEL } from "./security.js";

export type WebAction = "search" | "fetch";

export const WEB_SEARCH_PROVIDERS: readonly VibyWebSearch[] = ["planner", "brave", "tavily", "searxng"];

/**
 * Off until the person turns it on (Settings → Viby → Web access, or a settings step they say Go to):
 * like every networked feature but the update check (docs/principles.md). Strict Offline keeps it off.
 */
export const DEFAULT_VIBY_WEB: VibyWebSettings = { on: false, search: "planner", url: "", key: "" };

/** The search services that take an API key, each with a key of its own. */
export const WEB_KEY_SERVICES: readonly VibyWebKeyService[] = ["brave", "tavily"];

export function isWebKeyService(search: string): search is VibyWebKeyService {
  return search === "brave" || search === "tavily";
}

/**
 * Whose key a 3.24.0 single-slot key is: Tavily's start "tvly-", Brave's "BSA"; any other belongs
 * to the service that was picked when it was saved. Null when that can't be told (the planner or
 * SearXNG is picked now), and then it isn't kept: a key is never handed to a service it wasn't given to.
 */
export function webKeyOwner(key: string, search: VibyWebSearch): VibyWebKeyService | null {
  if (/^tvly-/i.test(key)) return "tavily";
  if (/^BSA/.test(key)) return "brave";
  return isWebKeyService(search) ? search : null;
}

/** The key saved for the search service that is picked ("" for the planner and SearXNG, which take none). */
export function webKeyFor(web: VibyWebSettings, search: VibyWebSearch = web.search): string {
  return isWebKeyService(search) ? (web.keys?.[search] ?? "") : "";
}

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

/**
 * Viby's web settings with every field there, whatever settings.json held. 3.24.0's one key moves
 * to the service it belongs to (`webKeyOwner`); one sealed in the keyring stays where it is until
 * the main process, which can read it, has moved it.
 */
export function normalizeVibyWeb(raw: unknown, defaults: VibyWebSettings = DEFAULT_VIBY_WEB): VibyWebSettings {
  const value = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<VibyWebSettings>) : {};
  const url = typeof value.url === "string" ? value.url.trim().slice(0, 500) : defaults.url;
  const search = normalizeWebSearch(value.search) ?? defaults.search;
  const text = (item: unknown) => (typeof item === "string" ? item.trim().slice(0, 500) : "");
  const given = value.keys && typeof value.keys === "object" && !Array.isArray(value.keys) ? (value.keys as Record<string, unknown>) : null;
  const keys: Partial<Record<VibyWebKeyService, string>> = {};
  for (const service of WEB_KEY_SERVICES) {
    const key = given ? text(given[service]) : (defaults.keys?.[service] ?? "");
    if (key) keys[service] = key;
  }
  let key = typeof value.key === "string" ? text(value.key) : defaults.key;
  if (key && key !== KEYRING_TOKEN_SENTINEL) {
    const owner = webKeyOwner(key, search);
    if (owner && !keys[owner]) keys[owner] = key;
    key = "";
  }
  return {
    on: typeof value.on === "boolean" ? value.on : defaults.on,
    search,
    url,
    key,
    ...(Object.keys(keys).length ? { keys } : {}),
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

/** An IPv6 address as its eight 16-bit groups (`::` filled in, an IPv4 tail read as two), or null. */
function ipv6Groups(host: string): number[] | null {
  let text = host;
  const tail = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = ipv4Parts(tail[2]);
    if (!v4) return null;
    text = `${tail[1]}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const side = (part: string) => (part ? part.split(":") : []);
  const head = side(halves[0]);
  const rest = halves.length === 2 ? side(halves[1]) : [];
  if (![...head, ...rest].every((group) => /^[0-9a-f]{1,4}$/.test(group))) return null;
  const missing = 8 - head.length - rest.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  return [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...rest].map((group) => Number.parseInt(group, 16));
}

/** The IPv4 address two IPv6 groups carry. */
function embeddedV4(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** Whether an IPv6 address (its eight groups) is this machine, the local network or no public site. */
function isPrivateIpv6(g: number[]): boolean {
  const zero = (from: number, to: number) => g.slice(from, to).every((group) => group === 0);
  // ::/96: unspecified, loopback and the old IPv4-compatible form. None is a public site.
  if (zero(0, 6)) return true;
  // ::ffff:0:0/96, IPv4-mapped: the IPv4 address it is.
  if (zero(0, 5) && g[5] === 0xffff) return isPrivateAddress(embeddedV4(g[6], g[7]));
  // ::ffff:0:0:0/96, IPv4-translated: never a public page's address.
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return true;
  // 64:ff9b::/96, NAT64: the IPv4 address it reaches. 64:ff9b:1::/48 is a network's own NAT64.
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return isPrivateAddress(embeddedV4(g[6], g[7]));
  if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 1) return true;
  // 2002::/16, 6to4: the IPv4 address in its next 32 bits.
  if (g[0] === 0x2002) return isPrivateAddress(embeddedV4(g[1], g[2]));
  // fc00::/7 unique local, fe80::/10 link-local, fec0::/10 old site-local, ff00::/8 multicast.
  return (g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00;
}

/**
 * Whether an IP address is this machine, its local network, or otherwise not the public internet:
 * loopback, private ranges, link-local, carrier NAT, multicast, unspecified, and the IPv6 forms of
 * those, in any spelling (IPv4-mapped and -translated, NAT64, 6to4, compressed or not). A web step
 * never reads these: they are the person's own services (VibeForge's phone page, a local model
 * server, a router), not public pages. An address that can't be read counts as private.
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
  const groups = ipv6Groups(host);
  return groups ? isPrivateIpv6(groups) : true;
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
 * The same address for comparing whether one was seen before: lower-case host, its port when it
 * isn't the usual one, no fragment, no trailing slash, no "www.". http and https count as one
 * address; another host or another port is another address.
 */
export function comparableUrl(raw: string): string {
  try {
    const parsed = new URL(raw.trim());
    parsed.hash = "";
    const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const tail = `${parsed.pathname}${parsed.search}`.replace(/\/+$/, "");
    return `${host}${parsed.port ? `:${parsed.port}` : ""}${tail}`;
  } catch {
    return raw.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/[#].*$/, "").replace(/\/+$/, "");
  }
}

/**
 * Web addresses written out in text, with or without https:// ("omarchy.org/manual" said aloud
 * counts). Every part has a longest length, so a long run of letters and hyphens is read once.
 */
const ADDRESS_IN_TEXT = /(?:\bhttps?:\/\/[^\s<>"'`)\]]{1,2000}|\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){1,8}[a-z]{2,24}(?![a-z0-9])(?::\d{2,5})?(?:[/?][^\s<>"'`)\]]{0,2000})?)/gi;
/** The most text read for addresses at once, and the most addresses taken from it. */
const MAX_ADDRESS_TEXT = 60_000;
const MAX_ADDRESSES = 120;

/** The web addresses written out in a text, each as `comparableUrl` gives it, without repeats. */
export function addressesIn(text: string, max = MAX_ADDRESSES): string[] {
  const out = new Set<string>();
  for (const found of text.slice(0, MAX_ADDRESS_TEXT).match(ADDRESS_IN_TEXT) ?? []) {
    const clean = found.replace(/[.,;:!?]+$/, "");
    const address = comparableUrl(/^https?:\/\//i.test(clean) ? clean : `https://${clean}`);
    if (address) out.add(address);
    if (out.size >= max) break;
  }
  return [...out];
}

/** Whether a web page address appears in some text: what the person said, or results Viby read earlier. */
export function urlSeenIn(url: string, texts: readonly string[]): boolean {
  const wanted = comparableUrl(url);
  if (!wanted) return false;
  return texts.some((text) => addressesIn(text, Number.POSITIVE_INFINITY).includes(wanted));
}

/** An address from `comparableUrl`, as its site and the rest: "example.com:8080" and "/a?b=c". */
export function addressParts(address: string): { host: string; tail: string } {
  const at = address.search(/[/?]/);
  return at < 0 ? { host: address, tail: "" } : { host: address.slice(0, at), tail: address.slice(at) };
}

/**
 * Whether whoever wrote `written` (lower-case text) could have written this address: its site is
 * in the text, and so is every part of the rest of it, wherever each stands. Read back from a
 * search's echo, a refusal, the screen, or folders and branches they named and a listing put
 * together, such an address is still theirs, not something found.
 */
export function addressWrittenIn(address: string, written: string): boolean {
  const { host, tail } = addressParts(address.toLowerCase());
  if (!host || !written.includes(host)) return false;
  return tail.split("/").every((part) => {
    if (part.length <= 2 || written.includes(part)) return true;
    try {
      return written.includes(decodeURIComponent(part));
    } catch {
      return false;
    }
  });
}
