import type { Session } from "electron";
import { siteOf } from "../src/shared/browser.js";

// Site icons for the Browser. The window's own page loads nothing from the web, so an icon is read
// here, through the browser's session, and handed over as a data URL.

/** An icon is a few KB; a page that names something far bigger or slower gets the globe instead. */
const ICON_MAX_BYTES = 1024 * 1024;
/** What a tab carries once a big picture has been made small. */
const ICON_KEEP_BYTES = 256 * 1024;
/** What is worth writing down for the next start. */
const ICON_SAVE_CHARS = 64 * 1024;
const ICON_TIMEOUT_MS = 10_000;
/** How many of a page's icons are tried before settling for the globe. */
const ICON_TRIES = 4;

/** What a picture is by its first bytes, or null. Servers often send icons with no type or a wrong one. */
export function pictureType(bytes: Buffer): string | null {
  if (bytes.length < 4) return null;
  if (bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (bytes.readUInt32BE(0) === 0x00000100) return "image/x-icon";
  if (bytes.readUInt32BE(0) === 0x47494638) return "image/gif";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return "image/webp";
  if (/^ftypavi[fs]$/.test(head.slice(4))) return "image/avif";
  if (head.startsWith("BM")) return "image/bmp";
  return isSvg(bytes.subarray(0, 4096).toString("utf8").replace(/^\uFEFF/, "")) ? "image/svg+xml" : null;
}

/** Whether a text's first element is <svg>, past what may stand before it. Step by step, as a site could write one that keeps a single pattern busy. */
function isSvg(text: string): boolean {
  let rest = text.trimStart();
  for (;;) {
    const end = rest.startsWith("<!--") ? "-->" : /^<(?:\?xml|!doctype svg)/i.test(rest) ? ">" : "";
    if (!end) return /^<svg[\s>]/i.test(rest);
    const at = rest.indexOf(end, end === "-->" ? 4 : 0);
    if (at < 0) return false;
    rest = rest.slice(at + end.length).trimStart();
  }
}

/** An .ico holds the same icon in several sizes: only the one a tab needs, or all of it when it can't be told. */
export function slimIco(bytes: Buffer, want = 32): Buffer {
  const count = bytes.length >= 6 ? bytes.readUInt16LE(4) : 0;
  if (count < 2 || bytes.length < 6 + count * 16) return bytes;
  const entries = Array.from({ length: count }, (_, i) => {
    const at = 6 + i * 16;
    return { at, width: bytes[at] || 256, bits: bytes.readUInt16LE(at + 6), size: bytes.readUInt32LE(at + 8), offset: bytes.readUInt32LE(at + 12) };
  }).filter((entry) => entry.offset + entry.size <= bytes.length);
  const best = entries.sort((a, b) => Number(a.width < want) - Number(b.width < want) || (a.width < want ? b.width - a.width : a.width - b.width) || b.bits - a.bits)[0];
  if (!best) return bytes;
  const head = Buffer.alloc(22);
  bytes.copy(head, 0, 0, 4);
  head.writeUInt16LE(1, 4);
  bytes.copy(head, 6, best.at, best.at + 12);
  head.writeUInt32LE(22, 18);
  return Buffer.concat([head, bytes.subarray(best.offset, best.offset + best.size)]);
}

const sizeIn = (url: string) => Number(/(\d{2,3})(?:x\d{2,3})?\.\w+(?:[?#]|$)/i.exec(url)?.[1] ?? 0);

/**
 * The icons to try, best first. Chromium hands them over sorted by address, with their sizes lost,
 * so the names decide: a drawing that scales, then one near a tab's size, then any other, and the
 * site's own /favicon.ico last, where a page that names none (or a broken one) keeps it.
 */
export function rankIcons(urls: readonly unknown[], pageUrl: string): string[] {
  const named = urls.filter((url): url is string => typeof url === "string" && /^(?:https?:\/\/|data:image\/)/i.test(url));
  const rank = (url: string) => {
    if (/^data:/i.test(url)) return 0;
    if (/\.svg(?:[?#]|$)/i.test(url)) return 1;
    const size = sizeIn(url);
    return size >= 32 && size <= 128 ? 2 : size ? 4 : 3;
  };
  const list = named.map((url, at) => ({ url, at })).sort((a, b) => rank(a.url) - rank(b.url) || a.at - b.at);
  const site = siteOf(pageUrl);
  return [...new Set([...list.slice(0, ICON_TRIES - 1).map((item) => item.url), ...(site ? [`${site}/favicon.ico`] : [])])];
}

/** Makes a big raster icon small, or null where it can't. */
export type Shrink = (bytes: Buffer) => Buffer | null;

async function asDataUrl(bytes: Buffer, said: string, shrink?: Shrink): Promise<string | null> {
  // What the bytes are wins over what the server says; a type we can't tell by its bytes is taken at its word.
  const type = pictureType(bytes) ?? (/^image\/[\w.+-]+$/.test(said) && !/^\s*</.test(bytes.subarray(0, 64).toString("latin1")) ? said : null);
  if (!type) return null;
  if (type === "image/x-icon") return dataUrl(type, slimIco(bytes));
  if (bytes.length > 8 * 1024 && (type === "image/png" || type === "image/jpeg")) {
    if (shrink) {
      // Yield once so bursts of tab icons don't stack synchronous image resizes on one event-loop turn.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const small = shrink(bytes);
      if (small && small.length < bytes.length) return dataUrl("image/png", small);
    }
  }
  return dataUrl(type, bytes);
}

function dataUrl(type: string, bytes: Buffer): string | null {
  return bytes.length && bytes.length <= ICON_KEEP_BYTES ? `data:${type};base64,${bytes.toString("base64")}` : null;
}

/**
 * One icon as a data URL, or null. Read through the browser's own session, so the same request rules
 * hold for it as for the page. Like Chrome, it goes with the site's cookies when it is on the page's
 * own site (a site behind a sign-in keeps its icon behind it too), and without any to another site.
 */
export async function readFavicon(from: Pick<Session, "fetch"> | null | undefined, url: string, pageUrl = "", shrink?: Shrink): Promise<string | null> {
  try {
    if (/^data:image\//i.test(url)) {
      const [, said, base64, body] = /^data:([^;,]+)[^,]*?(;base64)?,([\s\S]*)$/i.exec(url) ?? [];
      return body && body.length <= ICON_MAX_BYTES ? await asDataUrl(Buffer.from(base64 ? body : decodeURIComponent(body), base64 ? "base64" : "utf8"), said.toLowerCase(), shrink) : null;
    }
    if (typeof from?.fetch !== "function") return null;
    const credentials = pageUrl && siteOf(url) === siteOf(pageUrl) ? "include" : "omit";
    const response = await from.fetch(url, { credentials, signal: AbortSignal.timeout(ICON_TIMEOUT_MS) });
    if (!response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      return null;
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    const reader = response.body.getReader();
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > ICON_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      parts.push(part.value);
    }
    return await asDataUrl(Buffer.concat(parts), (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase(), shrink);
  } catch {
    return null;
  }
}

const PAGES_KEPT = 400;

/** The icons seen so far: by page for this run, and by site for the next one. */
export class IconBook {
  private readonly pages = new Map<string, string>();
  private readonly sites: Map<string, string>;
  /** Goes up with every change to a site's icon. */
  rev = 0;

  constructor(saved: Record<string, string> = {}) {
    this.sites = new Map(Object.entries(saved));
  }

  get(pageUrl: string): string | null {
    return this.pages.get(pageUrl) ?? this.sites.get(siteOf(pageUrl)) ?? null;
  }

  set(pageUrl: string, icon: string): void {
    const pageChanged = this.pages.get(pageUrl) !== icon;
    this.pages.delete(pageUrl);
    this.pages.set(pageUrl, icon);
    if (this.pages.size > PAGES_KEPT) this.pages.delete(this.pages.keys().next().value as string);
    const site = siteOf(pageUrl);
    const siteChanged = Boolean(site && this.sites.get(site) !== icon);
    if (site && siteChanged) this.sites.set(site, icon);
    if (pageChanged || siteChanged) this.rev += 1;
  }

  /** Known icons by site origin and page URL so tabs resolve icons from cache without inline IPC blobs. */
  all(): Record<string, string> {
    return { ...Object.fromEntries(this.sites), ...Object.fromEntries(this.pages) };
  }

  /** Forgets every site not in `urls`, so an icon never tells of a visit the history no longer does. */
  keep(urls: Iterable<string>): void {
    const sites = new Set([...urls].map(siteOf));
    for (const site of this.sites.keys()) if (!sites.has(site)) this.sites.delete(site);
    for (const page of this.pages.keys()) if (!sites.has(siteOf(page))) this.pages.delete(page);
  }

  /** What goes to disk: every site's icon that is small enough to be worth it. */
  saved(): Record<string, string> {
    return Object.fromEntries([...this.sites].filter(([, icon]) => icon.length <= ICON_SAVE_CHARS));
  }
}
