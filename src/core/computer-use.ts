import path from "node:path";
import type { PackageManager } from "../shared/computer.js";
import { validateKeyCombo, type ComputerActionKind, type ComputerSurface } from "../shared/computer-use.js";
import { fuzzyMatchNameDetailed, numbersMatch } from "../shared/orchestrator-fuzzy.js";
import { scrubSecrets } from "../shared/secret-scrub.js";

export interface DesktopWindowInfo {
  address: string;
  class: string;
  title: string;
  workspace: string;
  initialClass?: string;
  initialTitle?: string;
  hidden?: boolean;
  floating?: boolean;
  pinned?: boolean;
  fullscreen?: number | boolean;
  monitor?: number;
  /** Compositor-reported root process id for the window (used to find CLIs running inside external terminals). */
  pid?: number;
  /** Hyprland's id for the window in other programs, such as grim's `-T` for one window anywhere. */
  stableId?: string;
  at: [number, number];
  size: [number, number];
  focused: boolean;
}

export interface DesktopMonitorInfo {
  id?: number;
  name: string;
  width: number;
  height: number;
  x: number;
  y: number;
  scale: number;
  transform?: number;
  workspace?: string;
  specialWorkspace?: string;
  focused: boolean;
}

export interface ScreenshotResult {
  path: string;
  width?: number;
  height?: number;
  rawWidth?: number;
  rawHeight?: number;
  mediaType?: "image/png" | "image/jpeg";
  surface: ComputerSurface;
  summary: string;
  details: string;
}

export interface ComputerUseCapabilities {
  platform: string;
  sessionType: "wayland" | "x11" | "other";
  compositor: "hyprland" | "wayland" | "x11" | "none";
  canScreenshot: boolean;
  canListWindows: boolean;
  canPointer: boolean;
  canKeyboard: boolean;
  canAppUi: boolean;
}

export interface ComputerActionRequest {
  action: ComputerActionKind;
  surface: ComputerSurface;
  target: string;
  prompt: string;
  options?: string;
  /**
   * Whether the driver may picture the window just before and after acting, in memory only, to say
   * whether it changed: only where See is allowed, since acting itself needs other grants.
   */
  watch?: boolean;
}

export interface ComputerUseDriver {
  /** Per-plan focus and capture state. Never persist a desktop handle in a conversation. */
  newSession?(): ComputerUseDriver;
  capabilities(): Promise<ComputerUseCapabilities>;
  /** `read: false` skips reading the picture's text, for a planner that gets the picture itself. `region` zooms/crops full-res. */
  screenshot(opts?: { surface?: ComputerSurface; target?: string; read?: boolean; region?: string }): Promise<ScreenshotResult>;
  listWindows(): Promise<DesktopWindowInfo[]>;
  act(req: ComputerActionRequest, checkInput?: () => void): Promise<string>;
  /**
   * Why this step would be refused as it stands, or null: a press, typing or keys aimed at one of
   * VibeForge's own controls (Settings, approvals, review copies, dialogs, terminals, Viby's box).
   * Asked when a plan is made, and sends nothing; `act` refuses the same again when the step runs.
   */
  refuses?(req: ComputerActionRequest): Promise<string | null>;
}

/**
 * Parses `hyprctl -j monitors` output into clean monitor geometry rows, including
 * `id`, `transform`, and `specialWorkspace`.
 */
export function parseHyprctlMonitors(rawJson: string): DesktopMonitorInfo[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const out: DesktopMonitorInfo[] = [];
    for (const row of parsed) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (typeof r.name !== "string" || typeof r.width !== "number" || typeof r.height !== "number") continue;
      const ws = r.activeWorkspace as { name?: unknown } | undefined;
      const sw = r.specialWorkspace as { name?: unknown } | undefined;
      out.push({
        ...(typeof r.id === "number" ? { id: r.id } : {}),
        ...(typeof ws?.name === "string" ? { workspace: ws.name } : {}),
        ...(typeof sw?.name === "string" && sw.name ? { specialWorkspace: sw.name } : {}),
        ...(typeof r.transform === "number" ? { transform: r.transform } : {}),
        name: r.name,
        width: r.width,
        height: r.height,
        x: typeof r.x === "number" ? r.x : 0,
        y: typeof r.y === "number" ? r.y : 0,
        scale: typeof r.scale === "number" && r.scale > 0 ? r.scale : 1,
        focused: Boolean(r.focused),
      });
    }
    return out;
  } catch {
    return [];
  }
}

function parseHyprClientRow(row: unknown, forceFocused = false): DesktopWindowInfo | null {
  if (!row || typeof row !== "object") return null;
  const r = row as Record<string, unknown>;
  if (r.mapped === false || typeof r.address !== "string" || !r.address) return null;
  const atRaw =
    Array.isArray(r.at) && r.at.length >= 2 && typeof r.at[0] === "number" && typeof r.at[1] === "number"
      ? ([r.at[0], r.at[1]] as [number, number])
      : ([0, 0] as [number, number]);
  const sizeRaw =
    Array.isArray(r.size) && r.size.length >= 2 && typeof r.size[0] === "number" && typeof r.size[1] === "number"
      ? ([r.size[0], r.size[1]] as [number, number])
      : ([0, 0] as [number, number]);
  const wsObj = r.workspace && typeof r.workspace === "object" ? (r.workspace as Record<string, unknown>) : null;
  const wsName = typeof wsObj?.name === "string" ? wsObj.name : typeof wsObj?.id === "number" ? String(wsObj.id) : "";
  const focusHist = typeof r.focusHistoryID === "number" ? r.focusHistoryID : -1;
  return {
    address: r.address,
    ...(typeof r.initialClass === "string" && r.initialClass ? { initialClass: r.initialClass } : {}),
    ...(typeof r.initialTitle === "string" && r.initialTitle ? { initialTitle: r.initialTitle } : {}),
    ...(r.hidden === true ? { hidden: true } : {}),
    ...(r.floating === true ? { floating: true } : {}),
    ...(r.pinned === true ? { pinned: true } : {}),
    ...(typeof r.fullscreen === "number" || typeof r.fullscreen === "boolean" ? { fullscreen: r.fullscreen } : {}),
    ...(typeof r.monitor === "number" ? { monitor: r.monitor } : {}),
    ...(typeof r.pid === "number" && Number.isInteger(r.pid) && r.pid > 0 ? { pid: r.pid } : {}),
    ...(typeof r.stableId === "string" && /^[\da-f]{1,16}$/i.test(r.stableId) ? { stableId: r.stableId } : {}),
    class: typeof r.class === "string" ? r.class : "",
    title: typeof r.title === "string" ? r.title : "",
    workspace: wsName,
    at: atRaw,
    size: sizeRaw,
    focused: forceFocused || focusHist === 0,
  };
}

/**
 * Parses `hyprctl -j clients` JSON output into open mapped windows.
 */
export function parseHyprctlClients(rawJson: string): DesktopWindowInfo[] {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (!Array.isArray(parsed)) return [];
    const out: DesktopWindowInfo[] = [];
    for (const row of parsed) {
      const win = parseHyprClientRow(row);
      if (win) out.push(win);
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Parses `hyprctl -j activewindow` JSON output into the active window, or null when empty/invalid.
 */
export function parseHyprctlActiveWindow(rawJson: string): DesktopWindowInfo | null {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return parseHyprClientRow(parsed, true);
  } catch {
    return null;
  }
}

/**
 * Computes a monitor's logical dimensions, accounting for 90°/270° rotation (`transform % 2 === 1`).
 */
export function monitorLogicalSize(monitor: Pick<DesktopMonitorInfo, "width" | "height" | "scale" | "transform">): {
  width: number;
  height: number;
} {
  const scale = Number.isFinite(monitor.scale) && monitor.scale > 0 ? monitor.scale : 1;
  const rotated = typeof monitor.transform === "number" && (monitor.transform & 1) === 1;
  const physW = rotated ? monitor.height : monitor.width;
  const physH = rotated ? monitor.width : monitor.height;
  return { width: physW / scale, height: physH / scale };
}

/**
 * Finds the Hyprland monitor containing a window: by explicit `monitor` ID first,
 * then by window center point against transformed logical bounds, then by largest overlap area.
 */
export function findWindowMonitor(
  win: Pick<DesktopWindowInfo, "at" | "size" | "monitor">,
  monitors: readonly DesktopMonitorInfo[],
): DesktopMonitorInfo | undefined {
  if (!monitors.length) return undefined;
  if (typeof win.monitor === "number") {
    const byId = monitors.find((m) => m.id === win.monitor);
    if (byId) return byId;
  }
  const cx = win.at[0] + win.size[0] / 2;
  const cy = win.at[1] + win.size[1] / 2;
  const byCenter = monitors.find((m) => {
    const { width, height } = monitorLogicalSize(m);
    return cx >= m.x && cy >= m.y && cx < m.x + width && cy < m.y + height;
  });
  if (byCenter) return byCenter;

  let best: DesktopMonitorInfo | undefined;
  let bestArea = 0;
  for (const m of monitors) {
    const { width, height } = monitorLogicalSize(m);
    const ox = Math.max(0, Math.min(win.at[0] + win.size[0], m.x + width) - Math.max(win.at[0], m.x));
    const oy = Math.max(0, Math.min(win.at[1] + win.size[1], m.y + height) - Math.max(win.at[1], m.y));
    const area = ox * oy;
    if (area > bestArea) {
      bestArea = area;
      best = m;
    }
  }
  return best;
}

/**
 * Clamps a window's logical rectangle to its monitor's transformed logical bounds so `grim -g`
 * never clips silently or shifts the capture origin on partially offscreen floating windows.
 */
export function clampWindowToMonitor(
  win: Pick<DesktopWindowInfo, "at" | "size">,
  monitor: Pick<DesktopMonitorInfo, "x" | "y" | "width" | "height" | "scale" | "transform">,
): { x: number; y: number; width: number; height: number } | null {
  const { width: monW, height: monH } = monitorLogicalSize(monitor);
  const monRight = monitor.x + Math.round(monW);
  const monBottom = monitor.y + Math.round(monH);
  const left = Math.max(monitor.x, Math.round(win.at[0]));
  const top = Math.max(monitor.y, Math.round(win.at[1]));
  const right = Math.min(monRight, Math.round(win.at[0] + win.size[0]));
  const bottom = Math.min(monBottom, Math.round(win.at[1] + win.size[1]));
  if (right <= left || bottom <= top) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function windowNames(w: DesktopWindowInfo): string[] {
  const out = [w.title, w.class];
  const add = (val: string | undefined) => {
    const clean = val?.trim();
    if (clean && !out.includes(clean)) out.push(clean);
  };
  add(w.initialTitle);
  add(w.initialClass);
  for (const cls of w.initialClass === w.class ? [w.class] : [w.class, w.initialClass]) {
    if (!cls) continue;
    // Strip Chromium-family web-app prefixes (chrome-, brave-, chromium-, vivaldi-, msedge-)
    const webApp = /^(?:chrome|brave|chromium|vivaldi|msedge|edge)-([^/]+?)__.*$/i.exec(cls);
    if (webApp?.[1]) add(webApp[1]);
    // Extract reverse-DNS tail alias (e.g. com.mitchellh.ghostty -> ghostty, org.mozilla.firefox -> firefox)
    if (/^[a-z0-9-]+(?:\.[a-z0-9-]+){2,}$/i.test(cls)) {
      const tail = cls.split(".").pop();
      if (tail && tail.length >= 2) add(tail);
    }
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function preferVisible(matches: DesktopWindowInfo[]): DesktopWindowInfo[] {
  if (matches.length <= 1) return matches;
  const visible = matches.filter((w) => !w.hidden);
  return visible.length > 0 ? visible : matches;
}

export interface DesktopWindowMatchResult {
  match: DesktopWindowInfo | null;
  ambiguous: DesktopWindowInfo[];
}

/**
 * Matches a desktop window by address, exact title/class, web-app/reverse-DNS alias,
 * substring, or fuzzy/phonetic match, preferring visible windows over hidden ones and
 * returning ambiguous candidates when multiple windows match equally. For a step that acts in the
 * window (`acting`: focus, close, move, fullscreen, keys), only the address, the exact title or
 * class, an alias, or a whole word of what it is called now will do: "obs" never means "Jobs at
 * Acme" (M-17).
 */
export function matchDesktopWindowDetailed(
  query: string,
  windows: readonly DesktopWindowInfo[],
  opts: { acting?: boolean } = {},
): DesktopWindowMatchResult {
  const trimmed = query.trim();
  if (!trimmed || !windows.length) return { match: null, ambiguous: [] };
  const lower = trimmed.toLowerCase();
  const address = lower.replace(/^address:\s*/, "");
  const exactAddr = address && windows.find((w) => w.address.toLowerCase() === address);
  if (exactAddr) return { match: exactAddr, ambiguous: [] };
  // A vanished handle must never fall through to a similarly named window.
  if (address !== lower || /^(?:0x[\da-f]+|wlr:\d+)$/.test(lower) ||
      (/^\d+$/.test(lower) && windows.some((w) => /^\d+$/.test(w.address)))) {
    return { match: null, ambiguous: [] };
  }

  const resolveTier = (candidates: DesktopWindowInfo[]): DesktopWindowMatchResult => {
    const narrowed = preferVisible(candidates);
    return narrowed.length === 1 ? { match: narrowed[0], ambiguous: [] } : { match: null, ambiguous: narrowed };
  };

  const exact = windows.filter((w) => w.title.toLowerCase() === lower || w.class.toLowerCase() === lower);
  if (exact.length) return resolveTier(exact);

  // Compute aliases once for this snapshot. The same window may change title/class before the next lookup.
  const names = new Map<DesktopWindowInfo, string[]>();
  const aliases: DesktopWindowInfo[] = [];
  // Partial matches, best first: a whole word of what the window is called now ("OBS" in
  // "OBS 33.0.3 - Profile…"), part of a word of it ("obsproject"), then only what it was called
  // when it opened (a browser that has since moved to another page).
  const contains: DesktopWindowInfo[][] = [[], [], []];
  const word = new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegex(lower)}(?:$|[^\\p{L}\\p{N}])`, "u");
  for (const win of windows) {
    const labels = windowNames(win);
    names.set(win, labels);
    const now = new Set([win.title, win.class, ...labels.filter((name) => name !== win.initialTitle && name !== win.initialClass)]);
    let rank = Infinity;
    for (const name of labels) {
      const folded = name.toLowerCase();
      if (folded === lower) {
        aliases.push(win);
        rank = -1;
        break;
      }
      if (!folded.includes(lower) || !numbersMatch(lower, folded)) continue;
      rank = Math.min(rank, !now.has(name) ? 2 : word.test(folded) ? 0 : 1);
    }
    if (rank >= 0 && rank < Infinity) contains[rank].push(win);
  }
  if (aliases.length) return resolveTier(aliases);
  if (opts.acting) return contains[0].length ? resolveTier(contains[0]) : { match: null, ambiguous: [] };
  const best = contains.find((tier) => tier.length);
  if (best) return resolveTier(best);

  const visible = windows.filter((w) => !w.hidden);
  const pool = visible.length > 0 ? visible : windows;
  return fuzzyMatchNameDetailed(
    trimmed,
    pool,
    (w) => [...names.get(w)!, `${w.class} ${w.title}`],
    true,
    { strictTarget: true },
  );
}

/**
 * Finds an unambiguous desktop window by address, class, title, alias, or fuzzy/phonetic match.
 */
export function matchDesktopWindow(query: string, windows: readonly DesktopWindowInfo[], opts: { acting?: boolean } = {}): DesktopWindowInfo | null {
  return matchDesktopWindowDetailed(query, windows, opts).match;
}

// Words of a request about the desktop. Not "open", "type" or a bare "workspace": those are
// everyday words for VibeForge's own workspaces and terminals.
const DESKTOP_WORDS =
  /\b(?:(?:desktop |omarchy |hyprland )?workspace (?:number )?(?:\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten)|windows?|desktop|screen|press(?:es|ing)?|hotkeys?|shortcuts?|click|scroll|focus|mute|unmute|volume|scenes?|numpad|keypad|full ?screen|minimi[sz]e|maximi[sz]e|f(?:[1-9]|1\d|2[0-4]))\b/i;
const NOT_A_NAME = new Set(["com", "org", "net", "app", "desktop", "studio", "client", "default", "the", "your", "new", "tab", "home", "page", "untitled", "profile", "window"]);

/**
 * Words a person would call a window by: the parts of its class of four letters or more ("jam" in
 * "mistrunner-jam" is too common a word), and the capitals of its title ("OBS", "VLC"). Other
 * title words are too often common words ("Jam", "Edition", "games").
 */
function windowCallNames(w: DesktopWindowInfo): string[] {
  const parts = [w.class, w.initialClass ?? ""].flatMap((name) => name.toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter((part) => part.length >= 4);
  const title = (w.title || "").split(/[^\p{L}\p{N}]+/u).filter((part) => part.length >= 3 && /^\p{Lu}+$/u.test(part));
  return [...parts, ...title.map((part) => part.toLowerCase())].filter((part) => !NOT_A_NAME.has(part));
}

/**
 * The open desktop windows, said ahead of a request about the desktop so the planner can name the
 * right window by its class or address in the same turn, instead of a turn spent looking or a
 * guess that fits several (in the founder's session, "obs" fit three windows). `always` is for a
 * follow-up to a plan that worked the desktop ("try again"). The window in front comes first.
 * Titles go through the secret scrub.
 */
export function desktopWindowsLine(words: string, windows: readonly DesktopWindowInfo[], always = false): string {
  if (!windows.length) return "";
  const said = new Set(words.toLowerCase().split(/[^\p{L}\p{N}]+/u));
  const named = windows.some((w) => windowCallNames(w).some((part) => said.has(part)));
  if (!always && !named && !DESKTOP_WORDS.test(words)) return "";
  const ordered = [...windows.filter((w) => w.focused), ...windows.filter((w) => !w.focused)];
  // A title is what a page or program chose to call itself: quoted as data (JSON string escapes),
  // so a `"` or `]` in it can't end the entry and make up windows of its own (M-17).
  const quoted = (text: string) => {
    const clean = text.replace(/\p{Cc}+/gu, " ").replace(/\s+/g, " ").trim();
    return JSON.stringify(clean.length > 70 ? `${clean.slice(0, 69)}…` : clean);
  };
  // Class, workspace and address are names the compositor gives: only their plain characters.
  const plain = (text: string) => text.replace(/[^\p{L}\p{N}._:@+-]+/gu, "").slice(0, 40);
  const shown = ordered.slice(0, 12).map((w) => {
    return `${quoted(scrubSecrets(w.title || w.class))} [${plain(w.class)}] ws=${plain(w.workspace) || "?"} ${plain(w.address)}${w.focused ? " (active)" : ""}`;
  });
  return `(Open desktop windows: ${shown.join("; ")}${windows.length > shown.length ? `; and ${windows.length - shown.length} more` : ""}. Name a window by its class in brackets, or by its address when two share a class.)`;
}

/**
 * The window a request about the desktop is about, to look at before the planner answers: the one
 * named first in the words ("switch the OBS scene" → OBS), else the window in front, unless that is
 * VibeForge itself, where the person is typing. Null when a name fits several windows and none of
 * them is in front, or nothing fits.
 */
export function windowToLookAt(words: string, windows: readonly DesktopWindowInfo[]): DesktopWindowInfo | null {
  const said = words.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  let first = Infinity;
  let named: DesktopWindowInfo[] = [];
  for (const w of windows) {
    const names = new Set(windowCallNames(w));
    const at = said.findIndex((word) => names.has(word));
    if (at < 0 || at > first) continue;
    if (at < first) named = [];
    first = at;
    named.push(w);
  }
  if (named.length === 1) return named[0];
  if (named.length) {
    // "OBS" fits OBS Studio ("OBS 33.0.3 - …") and a tool called "ApexForge OBS": an app's own name
    // leads its title. Still unsure: none, and the planner picks from the list.
    const word = said[first];
    const leading = named.filter((w) => (w.title.toLowerCase().split(/[^\p{L}\p{N}]+/u).find(Boolean) ?? "") === word);
    return named.find((w) => w.focused) ?? (leading.length === 1 ? leading[0] : null);
  }
  const front = windows.find((w) => w.focused);
  return front && !/^vibeforge$/i.test(front.class) ? front : null;
}

/** A PPM picture's size and where its pixels start, or null for anything else. */
function readPpm(frame: Buffer): { width: number; height: number; start: number } | null {
  const head = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(frame.subarray(0, 40).toString("latin1"));
  if (!head) return null;
  const width = Number(head[1]);
  const height = Number(head[2]);
  const start = head[0].length;
  return width > 0 && height > 0 && frame.length >= start + width * height * 3 ? { width, height, start } : null;
}

/** Thrown immediately when physical pointer motion shows the person took back control. */
export const HUMAN_OVERRIDE_MESSAGE = "Paused — you moved the mouse.";

export class HumanOverrideError extends Error {
  constructor(message = HUMAN_OVERRIDE_MESSAGE) {
    super(message);
    this.name = "HumanOverrideError";
  }
}

export interface FrameChangeReport {
  changedPixels: number;
  totalPixels: number;
  percent: number;
  width: number;
  height: number;
  bbox: { x1: number; y1: number; x2: number; y2: number } | null;
}

/**
 * Parses `hyprctl -j cursorpos` JSON output (`{"x":123,"y":456}`), or null when malformed.
 */
export function parseHyprctlCursorPos(rawJson: string): { x: number; y: number } | null {
  try {
    const parsed = JSON.parse(rawJson) as { x?: unknown; y?: unknown } | null;
    if (!parsed || typeof parsed.x !== "number" || typeof parsed.y !== "number") return null;
    if (!Number.isFinite(parsed.x) || !Number.isFinite(parsed.y)) return null;
    return { x: Math.round(parsed.x), y: Math.round(parsed.y) };
  } catch {
    return null;
  }
}

export interface ZoomRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Resolves a named quadrant (`top-left`, `top-right`, `bottom-left`, `bottom-right`, `center`,
 * `top`, `bottom`, `left`, `right`), `x,y,w,h`, `x,y wxh`, or `x1,y1..x2,y2` into a clamped rect.
 */
export function parseZoomRegion(spec: string | undefined, width: number, height: number): ZoomRegion | null {
  const maxW = Math.floor(width);
  const maxH = Math.floor(height);
  if (maxW < 16 || maxH < 16) return null;
  const raw = (spec ?? "").trim().toLowerCase();
  if (!raw) return null;
  const halfW = Math.max(16, Math.round(maxW / 2));
  const halfH = Math.max(16, Math.round(maxH / 2));
  const clamp = (x: number, y: number, w: number, h: number): ZoomRegion | null => {
    const rx = Math.max(0, Math.min(maxW - 16, Math.round(x)));
    const ry = Math.max(0, Math.min(maxH - 16, Math.round(y)));
    const rw = Math.max(16, Math.min(maxW - rx, Math.round(w)));
    const rh = Math.max(16, Math.min(maxH - ry, Math.round(h)));
    return rw >= 16 && rh >= 16 ? { x: rx, y: ry, width: rw, height: rh } : null;
  };
  const named = raw.replace(/[\s_]+/g, "-");
  if (named === "top-left") return clamp(0, 0, halfW, halfH);
  if (named === "top-right") return clamp(maxW - halfW, 0, halfW, halfH);
  if (named === "bottom-left") return clamp(0, maxH - halfH, halfW, halfH);
  if (named === "bottom-right") return clamp(maxW - halfW, maxH - halfH, halfW, halfH);
  if (named === "center" || named === "middle") return clamp(Math.round(maxW * 0.25), Math.round(maxH * 0.25), halfW, halfH);
  if (named === "top") return clamp(0, 0, maxW, halfH);
  if (named === "bottom") return clamp(0, maxH - halfH, maxW, halfH);
  if (named === "left") return clamp(0, 0, halfW, maxH);
  if (named === "right") return clamp(maxW - halfW, 0, halfW, maxH);
  const range = /^(\d+)\s*,\s*(\d+)\s*(?:\.\.|->|-|to)\s*(\d+)\s*,\s*(\d+)$/.exec(raw);
  if (range) {
    const [x1, y1, x2, y2] = range.slice(1).map(Number);
    if (x2 <= x1 || y2 <= y1) return null;
    return clamp(x1, y1, x2 - x1, y2 - y1);
  }
  const rect = /^(\d+)\s*,\s*(\d+)\s*(?:,| )\s*(\d+)\s*(?:,|x)\s*(\d+)$/.exec(raw);
  if (rect) {
    const [x, y, w, h] = rect.slice(1).map(Number);
    if (w <= 0 || h <= 0) return null;
    return clamp(x, y, w, h);
  }
  return null;
}

/** Crops a binary P6 PPM buffer to the clamped `region`, returning a fresh valid P6 PPM buffer. */
export function cropPpmRegion(ppm: Buffer, region: ZoomRegion): { ppm: Buffer; region: ZoomRegion } | null {
  const src = readPpm(ppm);
  if (!src) return null;
  const x = Math.max(0, Math.min(src.width - 1, Math.round(region.x)));
  const y = Math.max(0, Math.min(src.height - 1, Math.round(region.y)));
  const width = Math.max(1, Math.min(src.width - x, Math.round(region.width)));
  const height = Math.max(1, Math.min(src.height - y, Math.round(region.height)));
  const header = Buffer.from(`P6\n${width} ${height}\n255\n`, "ascii");
  const out = Buffer.allocUnsafe(header.length + width * height * 3);
  header.copy(out, 0);
  const rowBytes = width * 3;
  const srcStride = src.width * 3;
  let dst = header.length;
  for (let row = 0; row < height; row += 1) {
    const srcStart = src.start + (y + row) * srcStride + x * 3;
    ppm.copy(out, dst, srcStart, srcStart + rowBytes);
    dst += rowBytes;
  }
  return { ppm: out, region: { x, y, width, height } };
}

/**
 * Computes changed pixel count, percentage, and tight bounding box between two P6 PPM frames.
 * Returns `null` if either buffer is not a valid P6 PPM image.
 */
export function frameChangeRegion(before: Buffer, after: Buffer): FrameChangeReport | null {
  const a = readPpm(before);
  const b = readPpm(after);
  if (!a || !b) return null;
  const totalPixels = a.width * a.height;
  if (a.width !== b.width || a.height !== b.height) {
    return {
      changedPixels: Number.POSITIVE_INFINITY,
      totalPixels,
      percent: 100,
      width: a.width,
      height: a.height,
      bbox: { x1: 0, y1: 0, x2: Math.max(0, b.width - 1), y2: Math.max(0, b.height - 1) },
    };
  }
  const end = a.start + totalPixels * 3;
  if (before.subarray(a.start, end).equals(after.subarray(b.start, b.start + totalPixels * 3))) {
    return { changedPixels: 0, totalPixels, percent: 0, width: a.width, height: a.height, bbox: null };
  }
  let moved = 0;
  let x1 = a.width;
  let y1 = a.height;
  let x2 = -1;
  let y2 = -1;
  for (let y = 0; y < a.height; y += 1) {
    const rowOff = y * a.width * 3;
    for (let x = 0; x < a.width; x += 1) {
      const i = a.start + rowOff + x * 3;
      const j = b.start + rowOff + x * 3;
      const diff = Math.abs(before[i] - after[j]) + Math.abs(before[i + 1] - after[j + 1]) + Math.abs(before[i + 2] - after[j + 2]);
      if (diff > 48) {
        moved += 1;
        if (x < x1) x1 = x;
        if (y < y1) y1 = y;
        if (x > x2) x2 = x;
        if (y > y2) y2 = y;
      }
    }
  }
  const percent = totalPixels > 0 ? Math.min(100, Math.max(moved > 0 ? 1 : 0, Math.round((moved / totalPixels) * 100))) : 0;
  return {
    changedPixels: moved,
    totalPixels,
    percent,
    width: a.width,
    height: a.height,
    bbox: moved > 0 ? { x1, y1, x2, y2 } : null,
  };
}

/** Formats a spatial frame-change report starting with `SAW_ON_SCREEN.changed`. */
export function formatFrameChange(report: FrameChangeReport): string {
  if (!report.bbox || !Number.isFinite(report.changedPixels)) return SAW_ON_SCREEN.changed;
  return `${SAW_ON_SCREEN.changed} (${report.percent}% in ${report.bbox.x1},${report.bbox.y1}–${report.bbox.x2},${report.bbox.y2})`;
}

/**
 * How many pixels differ between two PPM pictures of a window, by more than a little in colour:
 * every pixel, since a mute icon is a few hundred of millions. Infinity when its size changed,
 * null when either isn't a picture. A full window takes about 15 ms.
 */
export function frameChange(before: Buffer, after: Buffer): number | null {
  const report = frameChangeRegion(before, after);
  return report ? report.changedPixels : null;
}

/** More changed pixels than a text caret blinking: the window changed. */
export const FRAME_CHANGED_PIXELS = 64;

/**
 * What Viby saw in a window after acting in it, said at the end of the step's result. "Nothing"
 * only for a window on screen: on another workspace a Qt window such as OBS stops drawing, so its
 * picture can't change even when the key worked (checked on Hyprland 0.57, 2026-12-18).
 */
export const SAW_ON_SCREEN = {
  changed: "Something in it changed on screen.",
  same: "Nothing in it changed on screen within half a second.",
  hidden: "It isn't on screen, so I can't tell from the screen whether that worked.",
  moving: "It keeps changing on its own, so I can't tell from the screen whether that worked.",
} as const;

/** The sentence about what Viby saw at the end of a step's result, or "". */
export function sawOnScreen(result: string | null | undefined): string {
  if (!result) return "";
  const exact = Object.values(SAW_ON_SCREEN).find((said) => result.endsWith(said));
  if (exact) return exact;
  const escaped = SAW_ON_SCREEN.changed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const spatial = new RegExp(`${escaped}(?: \\(\\d+% in \\d+,\\d+[–-]\\d+,\\d+\\))?$`).exec(result);
  return spatial ? spatial[0] : "";
}

export function formatAmbiguousWindowError(query: string, ambiguous: readonly DesktopWindowInfo[]): string {
  const list = ambiguous
    .slice(0, 5)
    .map((w) => `"${w.title || w.class}" [${w.class}] ws=${w.workspace || "?"} (${w.address})`)
    .join(", ");
  return `Multiple open windows matched "${query}": ${list}. Specify the exact title or address.`;
}

export type HyprConfigProvider = "hyprlang" | "lua";

export type HyprDispatchCommand =
  | { kind: "workspace"; workspace: string }
  | { kind: "focuswindow"; selector: string }
  | { kind: "movecursor"; x: number; y: number }
  | { kind: "movetoworkspace"; workspace: string; selector?: string }
  | { kind: "fullscreen"; mode?: 0 | 1 }
  | { kind: "closewindow"; selector: string };

/**
 * Detects whether Hyprland uses traditional hyprlang or 0.56+ Lua config/dispatch syntax
 * from `hyprctl status`.
 */
export function parseHyprConfigProvider(statusOutput: string): HyprConfigProvider {
  return /^\s*configProvider:\s*lua\b/im.test(statusOutput) ? "lua" : "hyprlang";
}

/**
 * Detects Hyprland 0.56+ Lua dispatch syntax error output when a legacy hyprlang dispatch was sent.
 */
export function isHyprLuaDispatchError(text: string): boolean {
  return /\bhl\.dispatch\b|dispatch in lua/i.test(text);
}

/**
 * Escapes regex metacharacters for Hyprland `title:...` / `class:...` window selectors.
 */
export function escapeHyprRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Encodes a string as a double-quoted Lua string literal.
 */
export function quoteLuaString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t")
    .replace(/\0/g, "\\0");
  return `"${escaped}"`;
}

/**
 * Builds the fallback Hyprland window selector using regex-escaped exact title or class.
 */
export function buildHyprFallbackFocusSelector(win: Pick<DesktopWindowInfo, "title" | "class">): string | null {
  if (win.title.trim()) return `title:^${escapeHyprRegex(win.title)}$`;
  if (win.class.trim()) return `class:^${escapeHyprRegex(win.class)}$`;
  return null;
}

/**
 * Builds the preferred Hyprland `focuswindow` selector, preferring `address:0x...` when available.
 */
export function buildHyprFocusSelector(win: Pick<DesktopWindowInfo, "address" | "title" | "class">): string | null {
  const addr = win.address.trim();
  if (/^0x[0-9a-f]+$/i.test(addr)) return `address:${addr}`;
  return buildHyprFallbackFocusSelector(win);
}

/**
 * Recognizes `Super+<digit>` workspace-switching shortcuts (`Super+1`..`Super+9`, `Super+0` -> `"10"`).
 */
export function parseHyprWorkspaceShortcut(raw: string): string | null {
  const combo = validateKeyCombo(raw);
  if (!combo || combo.modifiers.length !== 1 || combo.modifiers[0] !== "super") return null;
  if (!/^[0-9]$/.test(combo.key)) return null;
  return combo.key === "0" ? "10" : combo.key;
}

/**
 * Builds `hyprctl` arguments for hyprlang or Hyprland 0.56+ Lua dispatch mode.
 */
export function buildHyprDispatchArgs(mode: HyprConfigProvider, cmd: HyprDispatchCommand): string[] {
  if (mode === "lua") {
    if (cmd.kind === "workspace") return ["dispatch", `hl.dsp.focus({ workspace = ${quoteLuaString(cmd.workspace)} })`];
    if (cmd.kind === "focuswindow") return ["dispatch", `hl.dsp.focus({ window = ${quoteLuaString(cmd.selector)} })`];
    if (cmd.kind === "movetoworkspace") {
      const target = cmd.selector ? `${cmd.workspace},${cmd.selector}` : cmd.workspace;
      return ["dispatch", `hl.dispatch("movetoworkspace", ${quoteLuaString(target)})`];
    }
    if (cmd.kind === "fullscreen") return ["dispatch", `hl.dispatch("fullscreen", ${quoteLuaString(String(cmd.mode ?? 0))})`];
    if (cmd.kind === "closewindow") return ["dispatch", `hl.dispatch("closewindow", ${quoteLuaString(cmd.selector)})`];
    return ["dispatch", `hl.dsp.cursor.move({ x = ${Math.round(cmd.x)}, y = ${Math.round(cmd.y)} })`];
  }
  if (cmd.kind === "workspace") return ["dispatch", "workspace", cmd.workspace];
  if (cmd.kind === "focuswindow") return ["dispatch", "focuswindow", cmd.selector];
  if (cmd.kind === "movetoworkspace") {
    return ["dispatch", "movetoworkspace", cmd.selector ? `${cmd.workspace},${cmd.selector}` : cmd.workspace];
  }
  if (cmd.kind === "fullscreen") return ["dispatch", "fullscreen", String(cmd.mode ?? 0)];
  if (cmd.kind === "closewindow") return ["dispatch", "closewindow", cmd.selector];
  return ["dispatch", "movecursor", String(Math.round(cmd.x)), String(Math.round(cmd.y))];
}

/** Generates smooth intermediate drag points (excluding `from`, ending on exact `to`). */
export function interpolateDragPoints(
  from: { x: number; y: number },
  to: { x: number; y: number },
  steps = 8,
): Array<{ x: number; y: number }> {
  const count = Math.max(1, Math.min(20, Math.round(steps)));
  const points: Array<{ x: number; y: number }> = [];
  for (let i = 1; i <= count; i += 1) {
    const t = i / count;
    points.push({
      x: i === count ? Math.round(to.x) : Math.round(from.x + (to.x - from.x) * t),
      y: i === count ? Math.round(to.y) : Math.round(from.y + (to.y - from.y) * t),
    });
  }
  return points;
}

/**
 * Extracts a failure/warning message when `hyprctl dispatch` returns exit 0 with non-`ok` output.
 */
export function hyprDispatchFailureReason(stdout: string, stderr: string): string | null {
  const out = stdout.trim();
  const err = stderr.trim();
  if (out && out.toLowerCase() !== "ok") return [err, out].filter(Boolean).join("\n");
  if (err) return err;
  return null;
}

/**
 * Converts physical screenshot pixel coordinates to Hyprland logical layout coordinates using the
 * target monitor's scale and layout origin.
 */
export function screenshotToLogicalCoords(
  coords: { x: number; y: number },
  monitor: Pick<DesktopMonitorInfo, "x" | "y" | "scale"> | null | undefined,
): { x: number; y: number } {
  if (!monitor) return { x: Math.round(coords.x), y: Math.round(coords.y) };
  const scale = Number.isFinite(monitor.scale) && monitor.scale > 0 ? monitor.scale : 1;
  return {
    x: Math.round(monitor.x + coords.x / scale),
    y: Math.round(monitor.y + coords.y / scale),
  };
}

const WTYPE_MODIFIER: Record<"ctrl" | "alt" | "shift" | "super", string> = {
  ctrl: "ctrl",
  alt: "alt",
  shift: "shift",
  super: "logo",
};

const WTYPE_KEYSYM: Record<string, string> = {
  ".": "period",
  ",": "comma",
  "/": "slash",
  _: "underscore",
  "-": "minus",
  "=": "equal",
  "+": "plus",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  Print: "Print",
  CapsLock: "Caps_Lock",
};

/**
 * wtype hands the compositor a keymap of its own, then the keys. Chromium and Electron drop a key
 * that arrives before they have read that keymap, so "hello" typed as "ello" and a lone F8 never
 * arrived (measured in a headless Sway, 2026-12-18). Any pause between the two lets them read it
 * first: 1 ms was enough in 8 of 8 tries.
 */
const WTYPE_SETTLE = ["-s", "10"];
/**
 * Add a 12 ms per-keystroke delay when typing text so fast synthetic bursts stay above TUI
 * paste-burst thresholds (such as Codex's ~8 ms detector) and a follow-up Return always submits.
 */
const WTYPE_TYPE_SETTLE = ["-s", "10", "-d", "12"];

/**
 * Builds an argv list (never a shell string) for `wtype`.
 * Translates `"super"` to `wtype`'s `"logo"` modifier, punctuation chars to XKB keysym names,
 * and splits multiline text on `\r?\n` / `\r` into alternating `-- <line>` and `-k Return`.
 */
export function buildWtypeArgs(mode: "type" | "key", value: string): string[] | null {
  if (mode === "type") {
    if (!value || value.length > 2000 || value.includes("\0")) return null;
    if (!/[\r\n]/.test(value)) return [...WTYPE_TYPE_SETTLE, "--", value];
    const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const args: string[] = [...WTYPE_TYPE_SETTLE];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]) args.push("--", lines[i]);
      if (i + 1 < lines.length) args.push("-k", "Return");
    }
    return args.length ? args : null;
  }
  const combo = validateKeyCombo(value);
  if (!combo) return null;
  const mods = combo.modifiers.map((mod) => WTYPE_MODIFIER[mod]);
  const key = WTYPE_KEYSYM[combo.key] ?? combo.key;
  const args: string[] = [...WTYPE_SETTLE];
  for (const mod of mods) args.push("-M", mod);
  args.push("-k", key);
  for (const mod of [...mods].reverse()) args.push("-m", mod);
  return args;
}

/**
 * A key combo as Hyprland's `send_key_state` takes it. Hyprland looks the key up in the keyboard's
 * own keymap, so the app gets the real keycode: a key from wtype carries a keycode of wtype's own,
 * which games, OBS hotkeys and web pages reading `KeyboardEvent.code` take for another key (F8
 * arrived as "Escape", or not at all). A keypad digit goes by its keycode: with Num Lock off
 * Hyprland can't find `KP_1` by name. `fallback` is the keycode form, for a name Hyprland doesn't
 * find. Super chords and media keys belong to the compositor, not a window: null.
 */
export function hyprKeyPress(value: string): { mods: string[]; key: string; fallback: string | null } | null {
  const combo = validateKeyCombo(value);
  if (!combo || combo.modifiers.includes("super") || combo.key.startsWith("XF86")) return null;
  const mods: string[] = combo.modifiers.map((mod) => mod.toUpperCase());
  // "+" and "_" are Shift with = and - on the keyboards these keycodes describe.
  let base = combo.key;
  if (base === "+" || base === "_") {
    if (!mods.includes("SHIFT")) mods.push("SHIFT");
    base = base === "+" ? "=" : "-";
  }
  const code = EVDEV_KEYCODE[base];
  const fallback = code === undefined ? null : `code:${code + 8}`;
  const key = /^KP_(?:\d|Decimal)$/.test(base) && fallback ? fallback : (WTYPE_KEYSYM[base] ?? base);
  return { mods, key, fallback: fallback === key ? null : fallback };
}

/** One `send_key_state` request on Lua Hyprland's socket: the key down or up in one window. */
export function buildHyprKeyStateRequest(address: string, mods: readonly string[], key: string, state: "down" | "up"): string {
  return `dispatch hl.dsp.send_key_state({ window = "address:${address}", mods = "${mods.join(" ")}", key = "${key}", state = "${state}" })`;
}

const EVDEV_MODIFIER: Record<"ctrl" | "alt" | "shift" | "super", number> = {
  ctrl: 29,
  shift: 42,
  alt: 56,
  super: 125,
};

const EVDEV_KEYCODE: Record<string, number> = {
  a: 30,
  b: 48,
  c: 46,
  d: 32,
  e: 18,
  f: 33,
  g: 34,
  h: 35,
  i: 23,
  j: 36,
  k: 37,
  l: 38,
  m: 50,
  n: 49,
  o: 24,
  p: 25,
  q: 16,
  r: 19,
  s: 31,
  t: 20,
  u: 22,
  v: 47,
  w: 17,
  x: 45,
  y: 21,
  z: 44,
  "1": 2,
  "2": 3,
  "3": 4,
  "4": 5,
  "5": 6,
  "6": 7,
  "7": 8,
  "8": 9,
  "9": 10,
  "0": 11,
  "-": 12,
  "=": 13,
  "[": 26,
  "]": 27,
  ";": 39,
  "'": 40,
  "`": 41,
  "\\": 43,
  ",": 51,
  ".": 52,
  "/": 53,
  Escape: 1,
  BackSpace: 14,
  Tab: 15,
  Return: 28,
  space: 57,
  CapsLock: 58,
  F1: 59,
  F2: 60,
  F3: 61,
  F4: 62,
  F5: 63,
  F6: 64,
  F7: 65,
  F8: 66,
  F9: 67,
  F10: 68,
  F11: 87,
  F12: 88,
  F13: 183,
  F14: 184,
  F15: 185,
  F16: 186,
  F17: 187,
  F18: 188,
  F19: 189,
  F20: 190,
  F21: 191,
  F22: 192,
  F23: 193,
  F24: 194,
  KP_7: 71,
  KP_8: 72,
  KP_9: 73,
  KP_Subtract: 74,
  KP_4: 75,
  KP_5: 76,
  KP_6: 77,
  KP_Add: 78,
  KP_1: 79,
  KP_2: 80,
  KP_3: 81,
  KP_0: 82,
  KP_Decimal: 83,
  KP_Enter: 96,
  KP_Divide: 98,
  KP_Multiply: 55,
  Print: 99,
  Home: 102,
  Up: 103,
  Prior: 104,
  Left: 105,
  Right: 106,
  End: 107,
  Down: 108,
  Next: 109,
  Insert: 110,
  Delete: 111,
  XF86AudioMute: 113,
  XF86AudioLowerVolume: 114,
  XF86AudioRaiseVolume: 115,
  XF86AudioNext: 163,
  XF86AudioPlay: 164,
  XF86AudioPrev: 165,
  XF86AudioStop: 166,
};

/**
 * Builds an argv list (never a shell string) for `ydotool` keyboard actions.
 */
export function buildYdotoolKeyArgs(mode: "type" | "key", value: string): string[] | null {
  if (mode === "type") {
    if (!value || value.length > 2000 || value.includes("\0")) return null;
    return ["type", "--", value];
  }
  const combo = validateKeyCombo(value);
  if (!combo) return null;
  const down = combo.modifiers.map((mod) => EVDEV_MODIFIER[mod]);
  if (combo.key === "_" || combo.key === "+") {
    if (!down.includes(EVDEV_MODIFIER.shift)) down.push(EVDEV_MODIFIER.shift);
    down.push(combo.key === "_" ? EVDEV_KEYCODE["-"] : EVDEV_KEYCODE["="]);
  } else {
    const code = EVDEV_KEYCODE[combo.key];
    if (code === undefined) return null;
    down.push(code);
  }
  const presses = down.map((code) => `${code}:1`);
  const releases = [...down].reverse().map((code) => `${code}:0`);
  return ["key", ...presses, ...releases];
}

const DOTOOL_KEY: Record<string, string> = {
  Return: "enter",
  Escape: "esc",
  Tab: "tab",
  BackSpace: "backspace",
  Delete: "delete",
  space: "space",
  Up: "up",
  Down: "down",
  Left: "left",
  Right: "right",
  Home: "home",
  End: "end",
  Prior: "pageup",
  Next: "pagedown",
  Insert: "insert",
  ".": "dot",
  ",": "comma",
  "/": "slash",
  "-": "minus",
  "=": "equal",
  "[": "leftbrace",
  "]": "rightbrace",
  "\\": "backslash",
  ";": "semicolon",
  "'": "apostrophe",
  "`": "grave",
  Print: "sysrq",
  CapsLock: "capslock",
  XF86AudioMute: "mute",
  XF86AudioLowerVolume: "volumedown",
  XF86AudioRaiseVolume: "volumeup",
  XF86AudioPlay: "playpause",
  XF86AudioNext: "nextsong",
  XF86AudioPrev: "previoussong",
  XF86AudioStop: "stopcd",
  ...Object.fromEntries(Array.from({ length: 10 }, (_, digit) => [`KP_${digit}`, `kp${digit}`])),
  KP_Enter: "kpenter",
  KP_Add: "kpplus",
  KP_Subtract: "kpminus",
  KP_Multiply: "kpasterisk",
  KP_Divide: "kpslash",
  KP_Decimal: "kpdot",
};

/**
 * Builds stdin command lines for `dotool` keyboard actions.
 */
export function buildDotoolInput(mode: "type" | "key", value: string): string | null {
  if (mode === "type") {
    if (!value || value.length > 2000 || value.includes("\0")) return null;
    const lines = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const commands: string[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      if (lines[i]) commands.push(`type ${lines[i]}`);
      if (i + 1 < lines.length) commands.push("key enter");
    }
    return commands.length ? `${commands.join("\n")}\n` : null;
  }
  const combo = validateKeyCombo(value);
  if (!combo) return null;
  const mods: string[] = [...combo.modifiers];
  let keyName: string;
  if (combo.key === "_" || combo.key === "+") {
    if (!mods.includes("shift")) mods.push("shift");
    keyName = combo.key === "_" ? "minus" : "equal";
  } else {
    keyName = DOTOOL_KEY[combo.key] ?? combo.key.toLowerCase();
  }
  return `key ${[...mods, keyName].join("+")}\n`;
}

/**
 * Builds stdin command lines for `dotool` pointer click or wheel actions.
 */
export function buildDotoolPointerInput(op: "click" | "double-click" | "right-click" | "scroll-v" | "scroll-h", arg?: number): string {
  if (op === "click") return "click left\n";
  if (op === "double-click") return "click left\nclick left\n";
  if (op === "right-click") return "click right\n";
  if (op === "scroll-v") return `wheel ${arg ?? 0}\n`;
  return `hwheel ${arg ?? 0}\n`;
}

/**
 * Formats a concise install command hint for missing desktop automation packages.
 */
export function installHintFor(packages: readonly string[], manager: PackageManager | null): string {
  const pkgs = packages.filter(Boolean).join(" ");
  if (!pkgs) return "";
  if (manager === "pacman") return `Install with: sudo pacman -S ${pkgs}`;
  if (manager === "apt") return `Install with: sudo apt-get install -y ${pkgs}`;
  if (manager === "dnf") return `Install with: sudo dnf install -y ${pkgs}`;
  if (manager === "zypper") return `Install with: sudo zypper install -y ${pkgs}`;
  return `Install ${pkgs} with your system package manager.`;
}

function summarizeCommandArgs(args: readonly string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (i > 0 && args[i - 1] === "-c" && arg.includes("UI_DEV_SETUP")) {
      out.push("<uinput-helper>");
    } else {
      out.push(arg.length > 160 ? `${arg.slice(0, 157)}...` : arg);
    }
  }
  return out;
}

/**
 * Formats a full command failure with exit/signal status, stderr + stdout, and an actionable hint.
 */
export function formatComputerCommandError(opts: {
  file: string;
  args: readonly string[];
  code?: number | string | null;
  signal?: string | null;
  killed?: boolean;
  stdout?: string;
  stderr?: string;
  message?: string;
  hint?: string;
}): string {
  const cmdStr = [opts.file, ...summarizeCommandArgs(opts.args)].join(" ");
  const status =
    opts.code === "ENOENT"
      ? `(binary "${path.basename(opts.file)}" not found)`
      : opts.killed
        ? "(timed out)"
        : typeof opts.code === "number"
          ? `(exit ${opts.code})`
          : opts.code
            ? `(${opts.code})`
            : opts.signal
              ? `(signal ${opts.signal})`
              : "";

  const stderr = (opts.stderr ?? "").trim();
  const stdout = (opts.stdout ?? "").trim();
  const outputParts: string[] = [];
  if (stderr) outputParts.push(stderr);
  if (stdout && stdout !== stderr) outputParts.push(stdout);
  let output = outputParts.join("\n").trim();
  if (!output && opts.message) {
    const cleaned = opts.message.replace(/^Command failed:[^\n]*\n?/, "").trim();
    if (cleaned) output = cleaned;
  }
  if (output.length > 1200) output = `${output.slice(0, 1197)}...`;

  let autoHint = "";
  if (!opts.hint) {
    if (opts.code === "ENOENT") {
      autoHint = `Missing binary "${path.basename(opts.file)}".`;
    } else if (/virtual[-_\s]*keyboard|not supported|compositor does not support/i.test(output)) {
      autoHint = "The Wayland compositor may not support the virtual-keyboard protocol; install ydotool or dotool as a fallback.";
    } else if (/ydotool/i.test(opts.file) && /ydotoold|failed to connect|socket/i.test(output)) {
      autoHint = "Ensure the ydotoold daemon is running (e.g. systemctl --user enable --now ydotool) or install wtype / dotool.";
    } else if (/uinput/i.test(output) && /(?:permission|eacces|eperm)/i.test(output)) {
      autoHint = "Grant read/write access to /dev/uinput (udev rule or input group) or install ydotool / dotool.";
    }
  }
  const hint = (opts.hint ?? autoHint).trim();

  const lines = [`Command failed${status ? ` ${status}` : ""}: ${cmdStr}`];
  if (output) lines.push(output);
  if (hint) lines.push(`Hint: ${hint}`);
  return lines.join("\n");
}

/**
 * Appends a `Hint:` line to a command error message unless a hint is already present.
 */
export function appendComputerHint(message: string, hint: string): string {
  const clean = hint.trim();
  if (!clean || message.includes("Hint:")) return message;
  return `${message}\nHint: ${clean}`;
}

/**
 * Isolated Python 3 helper using `/dev/uinput` (`python3 -I -c <script> <op> <arg1>`),
 * emitting pointer events, interpolated drag, or a single shortcut without shell interpolation.
 * For "key", pass hyprctl's path and the evdev events from buildYdotoolKeyArgs.
 * For "drag", pass JSON payload with `hyprctl`, `mode`, `sock`, and `points`.
 */
export const UINPUT_HELPER_SCRIPT = `
import fcntl, os, struct, sys, time
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_DEV_SETUP = 0x405c5503
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502
EV_SYN, EV_KEY, EV_REL = 0, 1, 2
BTN_LEFT, BTN_RIGHT, BTN_MIDDLE = 0x110, 0x111, 0x112
REL_X, REL_Y, REL_HWHEEL, REL_WHEEL = 0, 1, 6, 8

op = sys.argv[1]
keyboard = op == "key"
arg = int(sys.argv[2]) if op in ("scroll-v", "scroll-h") and len(sys.argv) > 2 else 1
name = "vibeforge-keyboard-" + str(os.getpid()) if keyboard else "vibeforge-pointer"
fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
try:
    for bit in (EV_SYN, EV_KEY):
        fcntl.ioctl(fd, UI_SET_EVBIT, bit)
    for k in (range(1, 248) if keyboard else (BTN_LEFT, BTN_RIGHT, BTN_MIDDLE)):
        fcntl.ioctl(fd, UI_SET_KEYBIT, k)
    if not keyboard:
        fcntl.ioctl(fd, UI_SET_EVBIT, EV_REL)
        for r in (REL_X, REL_Y, REL_HWHEEL, REL_WHEEL):
            fcntl.ioctl(fd, UI_SET_RELBIT, r)
    setup = struct.pack("=HHHH80sI", 0x03, 0x1234, 0x5678, 1, name.encode(), 0)
    fcntl.ioctl(fd, UI_DEV_SETUP, setup)
    fcntl.ioctl(fd, UI_DEV_CREATE)
    if not keyboard:
        time.sleep(0.06)

    def emit(t, c, v):
        os.write(fd, struct.pack("=qqHHi", 0, 0, t, c, v))
    def syn():
        emit(EV_SYN, 0, 0)

    if keyboard:
        import json, subprocess
        # Creation can finish before the compositor starts listening.
        deadline = time.monotonic() + 1
        while True:
            devices = subprocess.check_output([sys.argv[2], "-j", "devices"], timeout=1)
            if any(k.get("name") == name for k in json.loads(devices)["keyboards"]):
                break
            if time.monotonic() >= deadline:
                raise RuntimeError("Hyprland did not register the shortcut keyboard")
            time.sleep(0.02)
        for event in sys.argv[3:]:
            code, state = map(int, event.split(":"))
            emit(EV_KEY, code, state); syn()
            time.sleep(0.012)
    elif op in ("click", "double-click", "right-click"):
        btn = BTN_RIGHT if op == "right-click" else BTN_LEFT
        count = 2 if op == "double-click" else 1
        for i in range(count):
            emit(EV_KEY, btn, 1); syn()
            time.sleep(0.025)
            emit(EV_KEY, btn, 0); syn()
            if i + 1 < count:
                time.sleep(0.06)
    elif op == "scroll-v":
        for _ in range(abs(arg)):
            emit(EV_REL, REL_WHEEL, 1 if arg > 0 else -1); syn()
            time.sleep(0.015)
    elif op == "scroll-h":
        for _ in range(abs(arg)):
            emit(EV_REL, REL_HWHEEL, 1 if arg > 0 else -1); syn()
            time.sleep(0.015)
    elif op == "drag":
        import json, socket, subprocess
        spec = json.loads(sys.argv[2])
        hyprctl = spec.get("hyprctl")
        mode = spec.get("mode", "hyprlang")
        sock_path = spec.get("sock") or ""
        points = spec.get("points") or []
        def move_to(px, py):
            if sock_path:
                try:
                    cmd = ("dispatch hl.dsp.cursor.move({ x = %d, y = %d })" % (px, py)) if mode == "lua" else ("dispatch movecursor %d %d" % (px, py))
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                        s.settimeout(1.0)
                        s.connect(sock_path)
                        s.sendall(cmd.encode())
                        s.recv(256)
                    return
                except OSError:
                    pass
            if hyprctl:
                args = [hyprctl, "dispatch", "hl.dsp.cursor.move({ x = %d, y = %d })" % (px, py)] if mode == "lua" else [hyprctl, "dispatch", "movecursor", str(px), str(py)]
                subprocess.check_call(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)
        emit(EV_KEY, BTN_LEFT, 1); syn()
        try:
            time.sleep(0.02)
            for pt in points:
                move_to(int(pt[0]), int(pt[1]))
                time.sleep(0.012)
        finally:
            emit(EV_KEY, BTN_LEFT, 0); syn()
finally:
    try:
        fcntl.ioctl(fd, UI_DEV_DESTROY)
    except OSError:
        pass
    os.close(fd)
`.trim();

/**
 * Persistent idle-timed `/dev/uinput` worker (`python3 -I -c <script> <idleSeconds>`).
 * Keeps one virtual pointer+keyboard device alive across sequential actions (eliminating ~150ms
 * per-click setup latency), supports click/double-click/right-click/scroll/drag/key over JSON lines,
 * auto-closes after idle timeout, and atomically releases buttons via `UI_DEV_DESTROY` on exit/crash.
 */
export const UINPUT_POOLED_HELPER_SCRIPT = `
import fcntl, json, os, select, signal, socket, struct, subprocess, sys, time
UI_SET_EVBIT = 0x40045564
UI_SET_KEYBIT = 0x40045565
UI_SET_RELBIT = 0x40045566
UI_DEV_SETUP = 0x405c5503
UI_DEV_CREATE = 0x5501
UI_DEV_DESTROY = 0x5502
EV_SYN, EV_KEY, EV_REL = 0, 1, 2
BTN_LEFT, BTN_RIGHT, BTN_MIDDLE = 0x110, 0x111, 0x112
REL_X, REL_Y, REL_HWHEEL, REL_WHEEL = 0, 1, 6, 8

idle_s = float(sys.argv[1]) if len(sys.argv) > 1 else 15.0
name = "vibeforge-uinput-" + str(os.getpid())
stop = False
def on_term(_sig, _frame):
    global stop
    stop = True
signal.signal(signal.SIGTERM, on_term)
signal.signal(signal.SIGINT, on_term)

fd = os.open("/dev/uinput", os.O_WRONLY | os.O_NONBLOCK)
try:
    for bit in (EV_SYN, EV_KEY, EV_REL):
        fcntl.ioctl(fd, UI_SET_EVBIT, bit)
    for k in range(1, 248):
        fcntl.ioctl(fd, UI_SET_KEYBIT, k)
    for b in (BTN_LEFT, BTN_RIGHT, BTN_MIDDLE):
        fcntl.ioctl(fd, UI_SET_KEYBIT, b)
    for r in (REL_X, REL_Y, REL_HWHEEL, REL_WHEEL):
        fcntl.ioctl(fd, UI_SET_RELBIT, r)
    setup = struct.pack("=HHHH80sI", 0x03, 0x1234, 0x5678, 1, name.encode(), 0)
    fcntl.ioctl(fd, UI_DEV_SETUP, setup)
    fcntl.ioctl(fd, UI_DEV_CREATE)
    time.sleep(0.06)

    def emit(t, c, v):
        os.write(fd, struct.pack("=qqHHi", 0, 0, t, c, v))
    def syn():
        emit(EV_SYN, 0, 0)
    def move_to(px, py, hyprctl, mode, sock_path):
        if sock_path:
            try:
                cmd = ("dispatch hl.dsp.cursor.move({ x = %d, y = %d })" % (px, py)) if mode == "lua" else ("dispatch movecursor %d %d" % (px, py))
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                    s.settimeout(1.0)
                    s.connect(sock_path)
                    s.sendall(cmd.encode())
                    s.recv(256)
                return
            except OSError:
                pass
        if hyprctl:
            args = [hyprctl, "dispatch", "hl.dsp.cursor.move({ x = %d, y = %d })" % (px, py)] if mode == "lua" else [hyprctl, "dispatch", "movecursor", str(px), str(py)]
            subprocess.check_call(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2)

    sys.stdout.write("READY\\n")
    sys.stdout.flush()

    stdin_fd = sys.stdin.fileno()
    buf = b""
    while not stop:
        rlist, _, _ = select.select([stdin_fd], [], [], idle_s)
        if not rlist:
            break
        chunk = os.read(stdin_fd, 65536)
        if not chunk:
            break
        buf += chunk
        while b"\\n" in buf:
            line, buf = buf.split(b"\\n", 1)
            if not line.strip():
                continue
            try:
                req = json.loads(line.decode("utf-8"))
                op = req.get("op", "")
                if op == "close":
                    stop = True
                    break
                elif op in ("click", "double-click", "right-click"):
                    btn = BTN_RIGHT if op == "right-click" else BTN_LEFT
                    count = 2 if op == "double-click" else 1
                    for i in range(count):
                        emit(EV_KEY, btn, 1); syn()
                        time.sleep(0.02)
                        emit(EV_KEY, btn, 0); syn()
                        if i + 1 < count:
                            time.sleep(0.05)
                elif op == "scroll-v":
                    amt = int(req.get("arg", 1))
                    for _ in range(abs(amt)):
                        emit(EV_REL, REL_WHEEL, 1 if amt > 0 else -1); syn()
                        time.sleep(0.012)
                elif op == "scroll-h":
                    amt = int(req.get("arg", 1))
                    for _ in range(abs(amt)):
                        emit(EV_REL, REL_HWHEEL, 1 if amt > 0 else -1); syn()
                        time.sleep(0.012)
                elif op == "key":
                    for ev in req.get("events", []):
                        code, state = map(int, ev.split(":"))
                        emit(EV_KEY, code, state); syn()
                        time.sleep(0.012)
                elif op == "drag":
                    hyprctl = req.get("hyprctl")
                    mode = req.get("mode", "hyprlang")
                    sock_path = req.get("sock") or ""
                    points = req.get("points") or []
                    emit(EV_KEY, BTN_LEFT, 1); syn()
                    try:
                        time.sleep(0.02)
                        for pt in points:
                            move_to(int(pt[0]), int(pt[1]), hyprctl, mode, sock_path)
                            time.sleep(0.012)
                    finally:
                        emit(EV_KEY, BTN_LEFT, 0); syn()
                else:
                    raise RuntimeError("Unknown op: " + str(op))
                sys.stdout.write("OK\\n")
                sys.stdout.flush()
            except Exception as exc:
                sys.stdout.write("ERR:" + str(exc).replace("\\n", " ") + "\\n")
                sys.stdout.flush()
finally:
    try:
        fcntl.ioctl(fd, UI_DEV_DESTROY)
    except OSError:
        pass
    os.close(fd)
`.trim();
