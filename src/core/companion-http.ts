import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import type { Duplex } from "node:stream";
import zlib from "node:zlib";
import { cleanText } from "./agent-talk.js";
import { bearerToken, deviceName, tokenMatches, type DeskPayload, type PhoneDoing } from "./companion.js";
import type { AuditEvent, CompanionDevice, OrchestratorMode } from "./types.js";
import type { PhoneOrchestrator, PhoneWatch } from "./companion-orchestrator.js";
import { ScreenBridge, screenOffStatus, WS_CLOSE_LOCKED, WS_CLOSE_SCREEN_OFF, WS_CLOSE_UNPAIRED, type ScreenActions } from "./companion-screen.js";
import { phoneCoreText, phoneLanguage, phoneSay, phoneWords, type PhoneLanguage } from "./companion-text.js";
import { MainText } from "./main-text.js";
import type { StepPatch } from "./orchestrator.js";
import type { PlanSummary } from "./plans.js";
import { BYTES_PER_SECOND, MAX_SECONDS } from "./voice.js";
import type { en } from "../ui/i18n/en.js";
import { normalizeAgyOrchestrator } from "../shared/launch-options.js";
import { isReaction, type VibyReaction } from "../shared/reactions.js";
import type { WatchWords } from "../shared/watch-words.js";
import { isRambleTargetKind, RAMBLE_NOTE_MAX, RAMBLE_PROMPT_MAX, RAMBLE_TITLE_MAX, RAMBLE_TRANSCRIPT_MAX, type RambleDistillInput, type RambleItem, type RambleItemPatch, type RambleMeta } from "../shared/rambles.js";
import type { PhoneCallState } from "./companion-call.js";
import { isPhoneKey, type PhoneKeyName, type ScreenChoice } from "./companion-keys.js";
import { acceptWebSocket, rejectUpgrade } from "./ws-frame.js";

type PhoneKey = Extract<keyof typeof en, `phone.${string}`>;

/** A prompt the phone may send. Longer than this is a paste, not a nudge. */
export const COMPANION_PROMPT_MAX = 8000;
/** A reply to a CLI's question, as long as the desk takes one (CrewChannel). */
const ANSWER_MAX = 1200;

const BODY_MAX = 64_000;
const DISTILL_BODY_MAX = 128_000;
const ASK_BODY_MAX = 60 * 1024 * 1024;
const PAIR_MAX = 1024;

/** Speech from the phone: 16 kHz mono s16le, as long as a recording on the computer may be. */
export const HEAR_MAX = MAX_SECONDS * BYTES_PER_SECOND;

/** A recording that ran a moment past the cap is cut to it; one this long is not speech. */
export const HEAR_READ_MAX = HEAR_MAX + 10 * BYTES_PER_SECOND;

/** How long the longest request, a whole recording from the phone, may take to arrive. */
export const HEAR_UPLOAD_MS = 10 * 60_000;

export interface SessionPayload {
  ptyId: string | null;
  runId: string | null;
  title: string;
  detail: string;
  state: "working" | "waiting" | "done";
  doing?: PhoneDoing;
  changes: string | null;
  screen: string;
  /** False when nothing can pick this up: the session ended and left no run behind. */
  canSend: boolean;
  /** "end" closes a run's own terminal; "interrupt" stops a CLI's turn in a shell and leaves the shell open. */
  stop: "end" | "interrupt" | null;
  /** The answers the CLI is waiting on, read off its screen ("1. Yes … 4. No", or y/n); empty when it asks nothing. */
  choices?: ScreenChoice[];
  /** The CLI is live in a terminal, so the phone's keys (Enter, Esc, arrows) reach it. */
  keys?: boolean;
}

export interface LaunchResult {
  ptyId: string;
  runId: string;
}

export interface LaunchInput {
  workspaceId: string;
  agentId: string;
  engineId: string;
  prompt: string;
  model?: string;
  effort?: string;
  cliMode?: string;
  copy?: boolean;
  autoReply?: boolean;
  swarm?: boolean;
}

export interface CompanionDiffPayload {
  kind: "run" | "task" | "copy" | "routine";
  id: string;
  title: string;
  patch: string;
  files: Array<{ path: string; status: string }>;
  canApply: boolean;
  truncated?: boolean;
}

export interface CompanionActions {
  desk(): DeskPayload;
  session(query: { ptyId: string; runId: string }): Promise<SessionPayload>;
  /**
   * The next instruction. A live CLI gets it typed in (`working` means refused until the phone asks
   * again); a finished one is picked back up with it. It never lands in a shell with no CLI.
   */
  send(input: { ptyId: string; runId: string; text: string; force: boolean }): Promise<{ working: true } | ({ working: false } & LaunchResult)>;
  stop(ptyId: string): Promise<void>;
  /** A key press, as if made at the computer's keyboard: answers a CLI's menu. Only while a CLI holds the terminal. */
  key(input: { ptyId: string; key: PhoneKeyName }): Promise<void>;
  /** Start an agent, or a CLI on its own, in a workspace. */
  launch(input: LaunchInput): Promise<LaunchResult>;
  /** Read a scrubbed unified diff for a run, isolated task, routine copy, or Maestro copy. */
  diff?(query: { kind: "run" | "task" | "copy" | "routine"; id: string }): Promise<CompanionDiffPayload>;
  /** Apply an isolated task, routine, or Maestro copy into its workspace (blocked in read-only mode). */
  applyCopy?(input: { kind: "task" | "copy" | "routine"; id: string; skip?: string[] }): Promise<{ applied: number; conflicts?: string[] }>;
  /** Discard an isolated task, routine, or Maestro copy (blocked in read-only mode). */
  discardCopy?(input: { kind: "task" | "copy" | "routine"; id: string }): Promise<{ ok: true }>;
  /** Plan limits as the desktop shows them, or null when Settings leave them off. */
  plans(): Promise<PlanSummary | null>;
  /** The Orchestrator: the computer's own conversation and plans. The phone shows them and asks. */
  orchestrator: OrchestratorActions;
  /** A call with Viby from the phone; missing where this computer can't make one. */
  call?: PhoneCallActions;
  /** Live remote screen over WebSocket (wayvnc); missing where unavailable. */
  screen?: ScreenActions;
  /** Speech from the phone's mic (16 kHz mono s16le), turned into words by the computer's whisper. */
  hear(pcm: Buffer): Promise<{ text: string; empty: "short" | "silent" | "nothing" | null }>;
  /** RambleVibes: offline voice/text rambles distilled on reconnect into Viby's inbox. */
  rambles?: RambleActions;
}

export interface RambleActions {
  meta(): Promise<RambleMeta>;
  inbox(): RambleItem[];
  distill(input: RambleDistillInput): Promise<{ items: RambleItem[]; duplicate?: boolean }>;
  update(id: string, patch: RambleItemPatch): RambleItem;
  remove(id: string): void;
  sendToViby(id: string): void;
}

export type { StepPatch };

/** A call with Viby made from the phone (electron/phone-call.ts). The phone polls it while it is on. */
export interface PhoneCallActions {
  start(): PhoneCallState;
  view(): PhoneCallState;
  /** One thing said on the phone, 16 kHz mono s16le. */
  heard(pcm: Buffer): void;
  /** The person started or stopped speaking. */
  hearing(on: boolean): void;
  mute(on: boolean): PhoneCallState;
  stop(): void;
  /** Viby's line for the phone to play, as a WAV, while it is the one on turn. */
  audio(id: string): Buffer | null;
  played(id: string): void;
}

/** What the desktop's Orchestrator view does, for the phone. */
export interface OrchestratorActions {
  view(): PhoneOrchestrator;
  /** Starts a planning turn and returns; the answer comes as a later turn. Refused while one is still answering. */
  ask(text: string, images?: string[]): void;
  imageData?(name: string): string | null;
  stopThinking(): void;
  /** New: an empty conversation and a new session for the planner. Running CLIs keep running. */
  clear(): void;
  /**
   * Go. Marks the plan running before its first await (a plan that is gone throws then), and
   * carries it out after that; the phone is answered once it is running and follows it by polling.
   */
  run(turnId: string): Promise<void>;
  cancel(turnId: string): void;
  editStep(turnId: string, stepId: string, patch: StepPatch): void;
  removeStep(turnId: string, stepId: string): void;
  /** The view's own header: which CLI plans, and when a plan waits for Go. */
  settings(patch: { engine?: string; mode?: OrchestratorMode }): void;
  selectThread?(threadId: string): void;
  deleteThread?(threadId: string): void;
  readMemory?(): string;
  writeMemory?(text: string): void;
  /** What the person thought of an answer; null takes it back. */
  react?(turnId: string, reaction: VibyReaction | null): void;
  /** Answer a reminder that came due: finish it, or put it off this many minutes. */
  reminder?(id: string, answer: "done" | number): void;
  /** Answer a CLI's open question, on one line. Throws why when it isn't taken. */
  answer?(questionId: string, text: string): Promise<void>;
  /** Close a CLI's open question without an answer. */
  dismiss?(questionId: string): Promise<void>;
  /** Viby on watch, said with these words; null while it isn't. */
  watch?(words: WatchWords): PhoneWatch | null;
  /** Ends the watch with this id. Throws when it isn't on any more. */
  stopWatch?(watchId: string): void;
  /** Enable or disable per-session Viby auto-reply for a live coding CLI (independent of Watch). */
  setAutoReply?(ptyId: string, enabled: boolean): Promise<void> | void;
}

/** A refusal the phone shows: a `phone.*` sentence, sent in the phone's language. */
export class CompanionHttpError extends Error {
  constructor(
    readonly key: PhoneKey,
    readonly status: number,
    readonly extra?: Record<string, unknown>,
  ) {
    super(key);
  }
}

const PAGES: Record<string, { name: string; type: string }> = {
  "/": { name: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { name: "index.html", type: "text/html; charset=utf-8" },
  "/app.css": { name: "app.css", type: "text/css; charset=utf-8" },
  "/app.js": { name: "app.js", type: "text/javascript; charset=utf-8" },
  // app.js's modules (companion/js), each by name: nothing else in the folder is served.
  "/js/address.js": { name: "js/address.js", type: "text/javascript; charset=utf-8" },
  "/js/api.js": { name: "js/api.js", type: "text/javascript; charset=utf-8" },
  "/js/art.js": { name: "js/art.js", type: "text/javascript; charset=utf-8" },
  "/js/buzz.js": { name: "js/buzz.js", type: "text/javascript; charset=utf-8" },
  "/js/call.js": { name: "js/call.js", type: "text/javascript; charset=utf-8" },
  "/js/computers.js": { name: "js/computers.js", type: "text/javascript; charset=utf-8" },
  "/js/desk.js": { name: "js/desk.js", type: "text/javascript; charset=utf-8" },
  "/js/dom.js": { name: "js/dom.js", type: "text/javascript; charset=utf-8" },
  "/js/home.js": { name: "js/home.js", type: "text/javascript; charset=utf-8" },
  "/js/install.js": { name: "js/install.js", type: "text/javascript; charset=utf-8" },
  "/js/keysyms.js": { name: "js/keysyms.js", type: "text/javascript; charset=utf-8" },
  "/js/maestro.js": { name: "js/maestro.js", type: "text/javascript; charset=utf-8" },
  "/js/mic.js": { name: "js/mic.js", type: "text/javascript; charset=utf-8" },
  "/js/nav.js": { name: "js/nav.js", type: "text/javascript; charset=utf-8" },
  "/js/pages.js": { name: "js/pages.js", type: "text/javascript; charset=utf-8" },
  "/js/plan-card.js": { name: "js/plan-card.js", type: "text/javascript; charset=utf-8" },
  "/js/rambles-db.js": { name: "js/rambles-db.js", type: "text/javascript; charset=utf-8" },
  "/js/rambles.js": { name: "js/rambles.js", type: "text/javascript; charset=utf-8" },
  "/js/screen.js": { name: "js/screen.js", type: "text/javascript; charset=utf-8" },
  "/js/session.js": { name: "js/session.js", type: "text/javascript; charset=utf-8" },
  "/js/state.js": { name: "js/state.js", type: "text/javascript; charset=utf-8" },
  "/js/words.js": { name: "js/words.js", type: "text/javascript; charset=utf-8" },
  "/sw.js": { name: "sw.js", type: "text/javascript; charset=utf-8" },
  "/mic-worklet.js": { name: "mic-worklet.js", type: "text/javascript; charset=utf-8" },
  "/manifest.webmanifest": { name: "manifest.webmanifest", type: "application/manifest+json" },
  "/fonts/geist-latin-wght-normal.woff2": { name: "fonts/geist-latin-wght-normal.woff2", type: "font/woff2" },
  "/fonts/geist-latin-ext-wght-normal.woff2": { name: "fonts/geist-latin-ext-wght-normal.woff2", type: "font/woff2" },
  "/fonts/jetbrains-mono-latin-wght-normal.woff2": { name: "fonts/jetbrains-mono-latin-wght-normal.woff2", type: "font/woff2" },
  "/fonts/jetbrains-mono-latin-ext-wght-normal.woff2": { name: "fonts/jetbrains-mono-latin-ext-wght-normal.woff2", type: "font/woff2" },
  "/icons/icon.svg": { name: "icons/icon.svg", type: "image/svg+xml" },
  "/icons/icon-192.png": { name: "icons/icon-192.png", type: "image/png" },
  "/icons/icon-512.png": { name: "icons/icon-512.png", type: "image/png" },
  "/icons/icon-maskable-192.png": { name: "icons/icon-maskable-192.png", type: "image/png" },
  "/icons/icon-maskable-512.png": { name: "icons/icon-maskable-512.png", type: "image/png" },
  "/icons/apple-touch-icon.png": { name: "icons/apple-touch-icon.png", type: "image/png" },
};

export interface CompanionHttpOptions {
  port: number;
  token: string;
  /** Directory of the phone page: index.html, app.js, and the rest. */
  root: string;
  /** App icon, or null when there isn't one beside the page. */
  icon: string | null;
  actions: CompanionActions;
  /** The language setting ("system" or a code). The phone's own languages fill in for "system". */
  language?: () => string;
  /** This app's version, on the desk: a page from another version loads itself again. */
  version?: string;
  /** What this computer is called, for a phone that shows more than one. */
  computer?: () => string;
  /**
   * Phones with keys of their own (decision D18). Pairing gives a phone its own key; once any phone
   * has one, the pairing code alone opens nothing but pairing. Without this, the code is the key.
   */
  devices?: {
    /** The paired phone this key belongs to, or null. */
    find(key: string): CompanionDevice | null;
    /** How many phones are paired. */
    count(): number;
    /** Pairs a phone: its key, to hand it once. */
    add(name: string): string;
    /** Whether the phone with this id is still paired: a removed phone's open screen session ends. */
    has?(id: string): boolean;
  };
  /**
   * Remote Screen's own switch (Settings → Phone). While it says no, no ticket is given, nothing is
   * started and no screen session stays open. Left out, the screen is served whenever there is one.
   */
  screenOn?: () => boolean;
  /** Whether Remote Screen is supported and enabled, surfaced on `/api/desk` so Home and Desk can show its button immediately. */
  screenAvailable?: () => boolean;
  /** When true, only monitoring GET endpoints and /api/pair are permitted; mutating POSTs return 403. */
  readOnly?: () => boolean;
  /** When true (e.g. App Lock active with pause enabled), all /api/* except /api/text return 423. */
  paused?: () => boolean;
  /** Optional local security audit sink for phone pairings, commands, and policy denials. */
  onAudit?: (event: Omit<AuditEvent, "id" | "at">) => void;
  /** Optional secret-free operational log sink (for rejected screen upgrades and attach errors). */
  onLog?: (line: string) => void;
  /** How long a pairing request's body may take (PAIR_BODY_MS); shorter in tests. */
  pairBodyMs?: number;
  /**
   * Pairing codes expire (Settings → Security & privacy): while this says yes, the code pairs nothing
   * and opens nothing as a key. Keys paired phones already have go on working.
   */
  codeExpired?: () => boolean;
}

export interface CompanionHttp {
  port: number;
  close(): Promise<void>;
  /**
   * Requests that came through a tailnet name without the sign-in header Tailscale Serve adds for a
   * person on the tailnet: a tagged device, or Tailscale Funnel, which puts the page on the internet.
   */
  unsigned(): number;
  /**
   * Ends the screen sessions that may no longer be open: all of them once Remote Screen is switched
   * off or VibeForge locks with phone access paused, and those of a phone that has been removed.
   * Called when Settings change and when the lock engages. Returns how many it ended.
   */
  checkScreens(): number;
}

function text(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

/**
 * Words a person sent from the phone to be typed into a terminal: no control characters, escape
 * sequences or paste markers, as with what one CLI tells another (cleanText), so nothing can end the
 * paste early and press keys of its own.
 */
function said(value: unknown, max: number): string {
  return typeof value === "string" ? cleanText(value).slice(0, max) : "";
}

/** How long a pairing request's body may take to arrive: a few bytes, sent before anyone is known. */
export const PAIR_BODY_MS = 10_000;

/**
 * A body of at most `max` bytes, refused before reading when it says it is longer. Only the first
 * `keep` are kept. With `withinMs`, a body still arriving after that long is given up on (408), so a
 * sender trickling bytes can't hold a connection open.
 */
async function readRaw(req: http.IncomingMessage, max: number, keep = max, withinMs = 0): Promise<Buffer> {
  if (Number(req.headers["content-length"]) > max) throw new CompanionHttpError("phone.error.tooLarge", 413);
  const read = async (): Promise<Buffer> => {
    const chunks: Buffer[] = [];
    let size = 0;
    let kept = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > max) throw new CompanionHttpError("phone.error.tooLarge", 413);
      if (kept < keep) {
        const part = buf.subarray(0, keep - kept);
        chunks.push(part);
        kept += part.length;
      }
    }
    return Buffer.concat(chunks);
  };
  if (withinMs <= 0) return read();
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new CompanionHttpError("phone.error.failed", 408)), withinMs);
  });
  try {
    return await Promise.race([read(), late]);
  } finally {
    clearTimeout(timer);
  }
}

async function readBody(req: http.IncomingMessage, max = BODY_MAX, withinMs = 0): Promise<unknown> {
  const raw = await readRaw(req, max, max, withinMs);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new CompanionHttpError("phone.error.invalid", 400);
  }
  // `null` is valid JSON, but every route reads fields off the body: it would throw a TypeError (a 500
  // before pairing, a JavaScript message on the phone's banner after).
  if (parsed === null) throw new CompanionHttpError("phone.error.invalid", 400);
  return parsed;
}

/** A step's fields as the phone sent them: known keys, sanitized values, each kept to a sensible length. */
function stepPatch(value: unknown): StepPatch {
  const raw = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const patch: StepPatch = {};
  for (const [key, max] of [
    ["engineId", 80],
    ["agentId", 80],
    ["workspaceId", 80],
    ["target", 80],
    ["branch", 120],
    ["model", 120],
    ["effort", 20],
    ["cliMode", 40],
    ["name", 120],
    ["folder", 500],
    ["description", 500],
    ["schedule", 120],
    ["status", 40],
    ["options", 500],
  ] as const) {
    if (typeof raw[key] === "string") patch[key] = (raw[key] as string).slice(0, max);
  }
  // A step's words are typed into the CLI it starts or tells: cleaned as everything else from the phone is.
  if (typeof raw.prompt === "string") patch.prompt = said(raw.prompt, COMPANION_PROMPT_MAX);
  if (typeof raw.git === "boolean") patch.git = raw.git;
  if (typeof raw.swarm === "boolean") patch.swarm = raw.swarm;
  if (typeof raw.autoReply === "boolean") patch.autoReply = raw.autoReply;
  if (raw.agyOrchestrator === null) {
    patch.agyOrchestrator = null;
  } else if (raw.agyOrchestrator && typeof raw.agyOrchestrator === "object" && !Array.isArray(raw.agyOrchestrator)) {
    const normalized = normalizeAgyOrchestrator(raw.agyOrchestrator);
    if (normalized) patch.agyOrchestrator = normalized;
    else if ((raw.agyOrchestrator as { enabled?: unknown }).enabled === false) patch.agyOrchestrator = null;
  }
  return patch;
}

/** Smaller than this, gzip saves less than its own header costs. */
const GZIP_FROM = 1024;

/**
 * A JSON reply. Given the request, a read answers 304 when the phone already has this exact answer
 * (it polls every two seconds, mostly for nothing new), and is gzipped when the phone takes that.
 * Nothing is cached by the browser either way (no-store): the page keeps the last answer itself.
 */
function sendJson(res: http.ServerResponse, status: number, body: unknown, req?: http.IncomingMessage): void {
  const payload = JSON.stringify(body);
  const headers: http.OutgoingHttpHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (!req) {
    res.writeHead(status, { ...headers, "Content-Length": Buffer.byteLength(payload) });
    res.end(payload);
    return;
  }
  headers.Vary = "Origin, Accept-Encoding";
  if (status === 200 && req.method === "GET") {
    // Weak: the same answer, gzipped or not.
    const etag = `W/"${createHash("sha1").update(payload).digest("base64url")}"`;
    headers.ETag = etag;
    if (matchesEtag(req.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  const raw = Buffer.from(payload);
  if (raw.length >= GZIP_FROM && acceptsGzip(req.headers["accept-encoding"])) {
    zlib.gzip(raw, (err, packed) => {
      if (res.writableEnded || res.destroyed) return;
      if (err || !packed) {
        res.writeHead(status, { ...headers, "Content-Length": raw.length });
        res.end(raw);
        return;
      }
      res.writeHead(status, { ...headers, "Content-Encoding": "gzip", "Content-Length": packed.length });
      res.end(packed);
    });
    return;
  }
  res.writeHead(status, { ...headers, "Content-Length": raw.length });
  res.end(raw);
}

function matchesEtag(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  const bare = (tag: string) => tag.trim().replace(/^W\//, "");
  return header.split(",").some((tag) => tag.trim() === "*" || bare(tag) === bare(etag));
}

/** gzip in Accept-Encoding, unless it is there with q=0. */
function acceptsGzip(header: string | undefined): boolean {
  return (header ?? "").split(",").some((part) => {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    if (name.trim() !== "gzip" && name.trim() !== "*") return false;
    const q = params.map((param) => param.trim()).find((param) => param.startsWith("q="));
    return !q || Number(q.slice(2)) > 0;
  });
}

function pagePath(root: string, name: string): string | null {
  const full = path.resolve(root, name);
  if (full !== path.resolve(root) && !full.startsWith(`${path.resolve(root)}${path.sep}`)) return null;
  return full;
}

/** One request, and what it needs to know about the server it reached. */
interface Served {
  /** True once the page is turned off or its code replaced: nothing more is done for anyone. */
  stopping(): boolean;
  /** Set once the pairing code matched. Until then a failure says nothing about this computer. */
  paired: boolean;
  /** Counts a request that came through a tailnet name without Tailscale's sign-in header. */
  unsigned(): void;
  /**
   * Limits wrong pairing codes per sender (`pairer`), and across all of them, and concurrent
   * `/api/orchestrator/hear` transcriptions.
   */
  pairLimited(who: string): boolean;
  pairResult(who: string, ok: boolean): void;
  /**
   * Counts a wrong, rate-limited or expired pairing code; the audit log gets one line a minute, not
   * one each.
   */
  pairDenied(why: boolean | "expired"): void;
  hearSlot<T>(job: () => Promise<T>): Promise<T>;
  /** Issues a single-use short-lived WebSocket ticket for `/api/screen/ws`, for the phone (`deviceId`) that asked. */
  issueScreenTicket(entry: { output?: string; quality?: number; deviceId: string }): string;
  /** Counts a request refused because VibeForge is locked; the audit log gets one line a minute, not one each. */
  pausedDenied(known: boolean): void;
  /** Cached static file reader keyed by file path + mtime with weak ETag. */
  readStatic(file: string): { body: Buffer; etag: string };
  /** Cached localized MainText catalog per language so 2 s polls do not re-load translations. */
  mainText(language: PhoneLanguage): Promise<MainText>;
}

/** A tailnet name: `<machine>.<tailnet>.ts.net`, the one Tailscale Serve and Funnel pass on. */
function tailnetHost(host: string | undefined): boolean {
  return /\.ts\.net\.?(:\d{1,5})?$/.test((host ?? "").trim().toLowerCase());
}

/**
 * The names the page answers to: this computer's own (on any port, so a tunnel works too), and the
 * tailnet name Tailscale Serve passes on (`<machine>.<tailnet>.ts.net`). Any other name is a page
 * elsewhere that had its name pointed at this computer (DNS rebinding).
 */
export function hostAllowed(host: string | undefined): boolean {
  return /^(127\.0\.0\.1|localhost|\[::1\]|([a-z0-9-]+\.)+ts\.net\.?)(:\d{1,5})?$/.test((host ?? "").trim().toLowerCase());
}

const LOOPBACK = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/;

/** The tailnet of a tailnet name: `tail1234.ts.net` of `desktop.tail1234.ts.net`. */
function tailnetOf(host: string | undefined): string | null {
  return /^[a-z0-9-]+\.((?:[a-z0-9-]+\.)*ts\.net)\.?(?::\d{1,5})?$/.exec((host ?? "").trim().toLowerCase())?.[1] ?? null;
}

/**
 * One phone page shows several computers: the page a phone loaded from one of yours asks the others
 * too, and a browser only lets it read the answer when this computer says that page may. That is a
 * page from another machine on the same tailnet (or, on this computer itself, from another local
 * port). The pairing code is still asked of every request; this opens nothing by itself.
 * Returns the origin to name in the answer, or null for a page that may not.
 */
export function peerOrigin(origin: string | undefined, host: string | undefined): string | null {
  const from = (origin ?? "").trim().toLowerCase();
  if (!from) return null;
  let parsed: URL;
  try {
    parsed = new URL(from);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || parsed.origin.toLowerCase() !== from) return null;
  const secure = /^https:\/\/(.+)$/.exec(from)?.[1];
  const tailnet = tailnetOf(secure);
  if (tailnet) return tailnet === tailnetOf(host) ? from : null;
  const local = /^http:\/\/(.+)$/.exec(from)?.[1];
  return local && LOOPBACK.test(local) && LOOPBACK.test((host ?? "").trim().toLowerCase()) ? from : null;
}

/**
 * Where the page may send requests: the computer it came from and, for the other computers a phone
 * adds, the machines of the same tailnet (other local ports, for a page opened on this computer).
 */
export function connectSources(host: string | undefined): string {
  const tailnet = tailnetOf(host);
  if (tailnet) return `'self' https://*.${tailnet}:* wss://*.${tailnet}:*`;
  return LOOPBACK.test((host ?? "").trim().toLowerCase()) ? "'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*" : "'self'";
}

/**
 * Who is trying pairing codes, for the limit on wrong ones. Behind Tailscale Serve every request
 * comes from 127.0.0.1, so one person's wrong codes would shut everyone else out: the tailnet person
 * Serve names (it drops a copy a client sends) is counted instead, and anything else by its address.
 */
export function pairer(req: Pick<http.IncomingMessage, "headers"> & { socket: { remoteAddress?: string } }): string {
  const login = req.headers["tailscale-user-login"];
  const name = typeof login === "string" ? login.trim().toLowerCase().slice(0, 200) : "";
  return name && tailnetHost(req.headers.host) ? `login:${name}` : `ip:${req.socket.remoteAddress ?? "unknown"}`;
}

/** An audit line for wrong, rate-limited and expired pairing codes since the last one. */
export function pairingSummary(failed: number, limited: number, expired = 0): string {
  if (failed === 1 && !limited && !expired) return "Phone pairing failed (wrong code).";
  if (!failed && limited === 1 && !expired) return "Phone pairing rate-limited.";
  if (!failed && !limited && expired === 1) return "Phone pairing refused: the pairing code had expired.";
  const parts = [
    ...(failed ? [`${failed} wrong ${failed === 1 ? "code" : "codes"}`] : []),
    ...(expired ? [`${expired} expired ${expired === 1 ? "code" : "codes"}`] : []),
    ...(limited ? [`${limited} ${limited === 1 ? "attempt" : "attempts"} rate-limited`] : []),
  ];
  return `Phone pairing failed: ${parts.join(", ")} in the last minute.`;
}

/** Thrown once the server is stopping: the request gets no answer, its connection is cut. */
class Stopping extends Error {}

/** A body has been read, so the reply would act now: not on a server that is going away. */
function stillServing(served: Served): void {
  if (served.stopping()) throw new Stopping();
}

/** A request that would change something, refused in Read-only Phone Mode, with its audit line. */
function refuseReadOnly(pathname: string, opts: CompanionHttpOptions): never {
  opts.onAudit?.({
    category: "phone",
    action: pathname.slice("/api/".length) || "post",
    outcome: "denied",
    summary: `Blocked phone ${pathname} in read-only mode.`,
  });
  throw new CompanionHttpError("phone.error.readOnly", 403);
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse, opts: CompanionHttpOptions, served: Served): Promise<void> {
  if (!hostAllowed(req.headers.host)) throw new CompanionHttpError("phone.error.host", 403);
  // Funnel puts the page on the internet. Tailscale marks each request it carries (and drops a copy
  // a client sends), so those are refused outright, the page included; Settings → Phone still says so.
  if (req.headers["tailscale-funnel-request"] !== undefined) {
    served.unsigned();
    throw new CompanionHttpError("phone.error.funnel", 403);
  }
  // Tailscale Serve names the person on the tailnet who asked; Funnel, which answers anyone on the
  // internet, doesn't. Not refused (a tagged device has no person either), but Settings → Phone says so.
  if (tailnetHost(req.headers.host) && !req.headers["tailscale-user-login"]) served.unsigned();
  const url = new URL(req.url || "/", "http://127.0.0.1");
  const method = req.method || "GET";
  // The page of another of your computers, asking this one (peerOrigin). Set here so a refusal can be read too.
  const peer = url.pathname.startsWith("/api/") ? peerOrigin(req.headers.origin, req.headers.host) : null;
  if (peer) {
    res.setHeader("Access-Control-Allow-Origin", peer);
    res.setHeader("Access-Control-Expose-Headers", "ETag");
    res.setHeader("Vary", "Origin");
  }
  // A browser asks first whether that page may send the pairing code and a body.
  if (method === "OPTIONS" && url.pathname.startsWith("/api/")) {
    if (!peer) throw new CompanionHttpError("phone.error.host", 403);
    res.writeHead(204, {
      "Access-Control-Allow-Methods": "GET, POST",
      "Access-Control-Allow-Headers": "Authorization, Content-Type, If-None-Match",
      "Access-Control-Max-Age": "600",
      ...(req.headers["access-control-request-private-network"] ? { "Access-Control-Allow-Private-Network": "true" } : {}),
      "Content-Length": 0,
    });
    res.end();
    return;
  }
  if (method === "GET" && url.pathname === "/icon.png") {
    if (!opts.icon) throw new CompanionHttpError("phone.error.notFound", 404);
    const { body: icon, etag } = served.readStatic(opts.icon);
    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": "image/png",
      ETag: etag,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    };
    if (matchesEtag(req.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": icon.length });
    res.end(icon);
    return;
  }
  const page = method === "GET" ? PAGES[url.pathname] : undefined;
  if (page) {
    const file = pagePath(opts.root, page.name);
    if (!file) throw new CompanionHttpError("phone.error.notFound", 404);
    const { body, etag } = served.readStatic(file);
    const headers: http.OutgoingHttpHeaders = {
      "Content-Type": page.type,
      ETag: etag,
      "Cache-Control": "no-cache",
      "Content-Security-Policy": `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src ${connectSources(req.headers.host)}; manifest-src 'self'; worker-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'`,
      // No other page may show this one in a frame and have the phone tap its buttons.
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    if (matchesEtag(req.headers["if-none-match"], etag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    res.writeHead(200, { ...headers, "Content-Length": body.length });
    res.end(body);
    return;
  }
  if (!url.pathname.startsWith("/api/")) throw new CompanionHttpError("phone.error.notFound", 404);
  // The page's words, before pairing too: the pairing page needs them.
  if (method === "GET" && url.pathname === "/api/text") {
    const language = languageOf(req, opts);
    sendJson(res, 200, { language, words: await phoneWords(language) }, req);
    return;
  }
  const given = bearerToken(req.headers.authorization);
  // A paired phone's own key; or, until the first phone pairs with a key, the code (phones paired before 3.6.3).
  const device = opts.devices ? opts.devices.find(given) : null;
  // The code as a key, for a phone from before keys: never once it has expired.
  const codeOpens = (): boolean => tokenMatches(opts.token, given) && !opts.codeExpired?.();
  const keyOpens = (found: CompanionDevice | null): boolean => (opts.devices ? Boolean(found) || (opts.devices.count() === 0 && codeOpens()) : codeOpens());
  const known = keyOpens(device);
  /** The key still opens the page: its phone hasn't been removed, nor the code replaced by a phone's own key. */
  const knownNow = (): boolean => keyOpens(opts.devices ? opts.devices.find(given) : null);
  if (opts.paused?.()) {
    // Refused whoever asks. Counted rather than written down one by one: a phone left polling, or
    // anyone at all sending requests with no key, would otherwise push everything else out of the log.
    served.pausedDenied(known);
    throw new CompanionHttpError("phone.error.locked", 423);
  }
  /**
   * A body has been read, so the reply would act now. Reading one can take minutes (a recording on a
   * slow link): VibeForge may have locked since, the phone been removed or Read-only Phone Mode
   * turned on. Each is asked again, so nothing is done on what was allowed when the request began.
   */
  const recheck = (write: boolean): void => {
    stillServing(served);
    if (opts.paused?.()) {
      served.pausedDenied(true);
      throw new CompanionHttpError("phone.error.locked", 423);
    }
    if (!knownNow()) throw new CompanionHttpError("phone.pairLead", 401);
    if (write && opts.readOnly?.()) refuseReadOnly(url.pathname, opts);
  };
  if (method === "POST" && url.pathname === "/api/pair") {
    const who = pairer(req);
    if (served.pairLimited(who)) {
      served.pairDenied(true);
      throw new CompanionHttpError("phone.error.wrongCode", 429);
    }
    // Before anyone is known: a few bytes, and only a few seconds to send them.
    const body = (await readBody(req, PAIR_MAX, opts.pairBodyMs ?? PAIR_BODY_MS)) as { token?: unknown };
    stillServing(served);
    if (opts.paused?.()) {
      served.pausedDenied(false);
      throw new CompanionHttpError("phone.error.locked", 423);
    }
    if (!tokenMatches(opts.token, text(body.token, 80))) {
      served.pairResult(who, false);
      served.pairDenied(false);
      throw new CompanionHttpError("phone.error.wrongCode", 401);
    }
    // The right code, past its time: not a guess, so not counted as one, but written down all the same.
    if (opts.codeExpired?.()) {
      served.pairDenied("expired");
      throw new CompanionHttpError("phone.error.codeExpired", 410);
    }
    served.pairResult(who, true);
    // The phone gets a key of its own: the code stays something to pair with, not a key.
    const devName = deviceName(req.headers["user-agent"]);
    const key = opts.devices ? opts.devices.add(devName) : undefined;
    opts.onAudit?.({ category: "phone", action: "pair", outcome: "ok", summary: `Paired phone (${devName}).` });
    sendJson(res, 200, { ok: true, computer: opts.computer?.() ?? "", ...(key ? { key } : {}) });
    return;
  }
  if (!known) {
    throw new CompanionHttpError("phone.pairLead", 401);
  }
  served.paired = true;
  if (method === "GET" && url.pathname === "/api/desk") {
    const screen = opts.screenAvailable ? Boolean(opts.screenAvailable()) : screenServed(opts);
    sendJson(res, 200, { ...opts.actions.desk(), readOnly: Boolean(opts.readOnly?.()), version: opts.version ?? "", computer: opts.computer?.() ?? "", screen }, req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/screen") {
    if (!opts.actions.screen) throw new CompanionHttpError("phone.error.notFound", 404);
    const status = screenServed(opts) ? await opts.actions.screen.status() : screenOffStatus();
    sendJson(res, 200, { ...status, readOnly: Boolean(opts.readOnly?.()) }, req);
    return;
  }
  // Screen ticket is allowed in read-only mode so a phone can still watch live while input stays blocked on the WS bridge.
  if (method === "POST" && url.pathname === "/api/screen/ticket") {
    if (!opts.actions.screen) throw new CompanionHttpError("phone.error.notFound", 404);
    const raw = (await readBody(req, PAIR_MAX)) as { output?: unknown; quality?: unknown };
    // Watching is allowed in Read-only Phone Mode; a phone removed or a lock meanwhile is not.
    recheck(false);
    // Off in Settings → Phone: no ticket, and nothing on the computer is even looked at.
    const status = screenServed(opts) ? await opts.actions.screen.status() : screenOffStatus();
    if (!status.available) {
      opts.onLog?.(`Phone screen: ticket unavailable (${status.reason ?? "unavailable"})`);
      sendJson(res, 200, { ...status, readOnly: Boolean(opts.readOnly?.()) });
      return;
    }
    const output = text(raw.output, 64) || undefined;
    const quality = typeof raw.quality === "number" && Number.isFinite(raw.quality) ? Math.max(0, Math.min(9, Math.round(raw.quality))) : undefined;
    // The ticket belongs to the phone that asked: its session ends when that phone is removed. The
    // audit line is written once the screen really opens (ScreenBridge), not for every try.
    const ticket = served.issueScreenTicket({ ...(output ? { output } : {}), ...(quality !== undefined ? { quality } : {}), deviceId: device?.id ?? "" });
    sendJson(res, 200, { ...status, ticket, readOnly: Boolean(opts.readOnly?.()) });
    return;
  }
  if (method === "POST" && opts.readOnly?.()) refuseReadOnly(url.pathname, opts);
  if (method === "GET" && url.pathname === "/api/plans") {
    sendJson(res, 200, { plans: await opts.actions.plans() }, req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/session") {
    sendJson(res, 200, await opts.actions.session({ ptyId: url.searchParams.get("ptyId") || "", runId: url.searchParams.get("runId") || "" }), req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/diff") {
    if (!opts.actions.diff) throw new CompanionHttpError("phone.error.notFound", 404);
    const rawKind = url.searchParams.get("kind") || "run";
    const kind = rawKind === "task" || rawKind === "copy" || rawKind === "routine" ? rawKind : "run";
    const id = text(url.searchParams.get("id"), 200);
    if (!id) throw new CompanionHttpError("phone.error.invalid", 400);
    sendJson(res, 200, await opts.actions.diff({ kind, id }), req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/orchestrator") {
    const view = opts.actions.orchestrator.view();
    // Why a step failed is the main process's own sentence, as the window translates it.
    const language = languageOf(req, opts);
    for (const turn of view.turns) {
      for (const step of turn.steps ?? []) {
        if (step.error) step.error = await phoneCoreText(language, step.error);
        if (step.result) step.result = await phoneCoreText(language, step.result);
      }
    }
    const watchStatus = view.watchStatus?.reason
      ? { ...view.watchStatus, reason: await phoneCoreText(language, view.watchStatus.reason) }
      : view.watchStatus;
    const words = await served.mainText(language);
    const watch = opts.actions.orchestrator.watch?.(words.watch());
    const payload = {
      ...view,
      ...(watchStatus ? { watchStatus } : {}),
      ...(watch ? { watch } : {}),
    };
    sendJson(res, 200, payload, req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/orchestrator/memory") {
    sendJson(res, 200, { text: opts.actions.orchestrator.readMemory?.() ?? "" }, req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/orchestrator/image") {
    const name = text(url.searchParams.get("name"), 120);
    const dataUrl = name ? (opts.actions.orchestrator.imageData?.(name) ?? null) : null;
    if (!dataUrl) throw new CompanionHttpError("phone.error.notFound", 404);
    sendJson(res, 200, { dataUrl }, req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/rambles/meta") {
    if (!opts.actions.rambles) throw new CompanionHttpError("phone.error.notFound", 404);
    sendJson(res, 200, await opts.actions.rambles.meta(), req);
    return;
  }
  if (method === "GET" && url.pathname === "/api/rambles/inbox") {
    if (!opts.actions.rambles) throw new CompanionHttpError("phone.error.notFound", 404);
    sendJson(res, 200, { items: opts.actions.rambles.inbox() }, req);
    return;
  }
  if (url.pathname === "/api/call" || url.pathname.startsWith("/api/call/")) {
    await callRequest(req, res, method, url, opts.actions.call, () => recheck(true), opts.onAudit);
    return;
  }
  if (method !== "POST") throw new CompanionHttpError("phone.error.notFound", 404);
  if (url.pathname === "/api/orchestrator/hear" || url.pathname === "/api/rambles/transcribe") {
    const result = await served.hearSlot(async () => {
      const pcm = await readRaw(req, HEAR_READ_MAX, HEAR_MAX);
      recheck(true);
      return opts.actions.hear(pcm);
    });
    if (url.pathname === "/api/rambles/transcribe") {
      opts.onAudit?.({ category: "phone", action: "ramble.transcribe", outcome: "ok", summary: "Phone transcribed a RambleVibes recording." });
    }
    sendJson(res, 200, result);
    return;
  }
  if (url.pathname.startsWith("/api/rambles/")) {
    if (!opts.actions.rambles) throw new CompanionHttpError("phone.error.notFound", 404);
    const action = url.pathname.slice("/api/rambles/".length);
    const raw = (await readBody(req, action === "distill" ? DISTILL_BODY_MAX : BODY_MAX)) as Record<string, unknown>;
    recheck(true);
    if (action === "distill") {
      const transcript = typeof raw.transcript === "string" ? raw.transcript.trim().slice(0, RAMBLE_TRANSCRIPT_MAX) : "";
      if (!transcript) throw new CompanionHttpError("phone.error.empty", 400);
      const distilled = await opts.actions.rambles.distill({
        sourceId: text(raw.sourceId, 80),
        transcript,
        engineId: text(raw.engineId, 80) || undefined,
        model: text(raw.model, 120) || undefined,
        effort: text(raw.effort, 20) || undefined,
        workspaceHint: text(raw.workspaceHint, 120) || undefined,
        note: text(raw.note, RAMBLE_NOTE_MAX) || undefined,
        recordedAt: text(raw.recordedAt, 60) || undefined,
        durationSec: typeof raw.durationSec === "number" && Number.isFinite(raw.durationSec) ? raw.durationSec : undefined,
      });
      opts.onAudit?.({ category: "phone", action: "ramble.distill", outcome: "ok", summary: `Distilled RambleVibes (${distilled.items.length} prompt${distilled.items.length === 1 ? "" : "s"}).` });
      sendJson(res, 200, { ok: true, ...distilled });
      return;
    }
    const id = text(raw.id, 80);
    if (!id) throw new CompanionHttpError("phone.error.invalid", 400);
    if (action === "inbox/send") {
      opts.actions.rambles.sendToViby(id);
      opts.onAudit?.({ category: "phone", action: "ramble.sendToViby", outcome: "ok", summary: "Phone sent a RambleVibes prompt to Viby." });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (action === "inbox/delete") {
      opts.actions.rambles.remove(id);
      opts.onAudit?.({ category: "phone", action: "ramble.delete", outcome: "ok", summary: "Phone deleted a RambleVibes inbox item." });
      sendJson(res, 200, { ok: true });
      return;
    }
    if (action === "inbox/edit") {
      const p = raw.patch && typeof raw.patch === "object" ? (raw.patch as Record<string, unknown>) : {};
      const patch: RambleItemPatch = {};
      if (typeof p.title === "string") patch.title = p.title.slice(0, RAMBLE_TITLE_MAX);
      if (typeof p.prompt === "string") patch.prompt = p.prompt.slice(0, RAMBLE_PROMPT_MAX);
      if (isRambleTargetKind(p.targetKind)) patch.targetKind = p.targetKind;
      if (p.workspaceId === null || typeof p.workspaceId === "string") patch.workspaceId = p.workspaceId === null ? null : p.workspaceId.slice(0, 80);
      if (typeof p.targetName === "string") patch.targetName = p.targetName.slice(0, 120);
      const item = opts.actions.rambles.update(id, patch);
      sendJson(res, 200, { ok: true, item });
      return;
    }
    throw new CompanionHttpError("phone.error.notFound", 404);
  }
  const body = (await readBody(req, url.pathname === "/api/orchestrator/ask" ? ASK_BODY_MAX : BODY_MAX)) as {
    ptyId?: unknown;
    runId?: unknown;
    text?: unknown;
    images?: unknown;
    force?: unknown;
    workspaceId?: unknown;
    agentId?: unknown;
    engineId?: unknown;
    prompt?: unknown;
    turnId?: unknown;
    stepId?: unknown;
    threadId?: unknown;
    patch?: unknown;
    engine?: unknown;
    mode?: unknown;
    reaction?: unknown;
    reminderId?: unknown;
    snooze?: unknown;
    questionId?: unknown;
    watchId?: unknown;
    enabled?: unknown;
    key?: unknown;
    model?: unknown;
    effort?: unknown;
    cliMode?: unknown;
    copy?: unknown;
    autoReply?: unknown;
    swarm?: unknown;
    kind?: unknown;
    id?: unknown;
    skip?: unknown;
  };
  recheck(true);
  if (url.pathname.startsWith("/api/orchestrator/")) {
    const action = url.pathname.slice("/api/orchestrator/".length);
    await orchestratorPost(action, body, opts.actions.orchestrator);
    opts.onAudit?.({
      category: "phone",
      action: `orchestrator.${action}`,
      outcome: "ok",
      summary: action === "autoReply" ? `Phone ${body.enabled ? "enabled" : "disabled"} Viby auto-reply.` : `Phone Viby command: ${action}.`,
    });
    sendJson(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/api/send") {
    const ptyId = text(body.ptyId, 80);
    const runId = text(body.runId, 200);
    const prompt = said(body.text, COMPANION_PROMPT_MAX);
    if (!prompt) throw new CompanionHttpError("phone.error.empty", 400);
    if (!ptyId && !runId) throw new CompanionHttpError("phone.error.gone", 400);
    const result = await opts.actions.send({ ptyId, runId, text: prompt, force: body.force === true });
    if (result.working) throw new CompanionHttpError("phone.error.working", 409, { working: true });
    opts.onAudit?.({ category: "phone", action: "send", outcome: "ok", summary: "Phone sent instruction to CLI." });
    sendJson(res, 200, { ptyId: result.ptyId, runId: result.runId });
    return;
  }
  if (url.pathname === "/api/stop") {
    const ptyId = text(body.ptyId, 80);
    if (!ptyId) throw new CompanionHttpError("phone.error.gone", 400);
    await opts.actions.stop(ptyId);
    opts.onAudit?.({ category: "phone", action: "stop", outcome: "ok", summary: "Phone stopped CLI session." });
    sendJson(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/api/key") {
    const ptyId = text(body.ptyId, 80);
    if (!ptyId) throw new CompanionHttpError("phone.error.gone", 400);
    if (!isPhoneKey(body.key)) throw new CompanionHttpError("phone.error.invalid", 400);
    await opts.actions.key({ ptyId, key: body.key });
    opts.onAudit?.({ category: "phone", action: "key", outcome: "ok", summary: `Phone sent key (${body.key}).` });
    sendJson(res, 200, { ok: true });
    return;
  }
  if (url.pathname === "/api/launch") {
    const workspaceId = text(body.workspaceId, 80);
    const agentId = text(body.agentId, 80);
    const engineId = text(body.engineId, 80);
    if (!workspaceId || (!agentId && !engineId)) throw new CompanionHttpError("phone.error.choose", 400);
    const model = text(body.model, 120) || undefined;
    const effort = text(body.effort, 20) || undefined;
    const cliMode = text(body.cliMode, 40) || undefined;
    const launched = await opts.actions.launch({
      workspaceId,
      agentId,
      engineId,
      prompt: said(body.prompt, COMPANION_PROMPT_MAX),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(cliMode ? { cliMode } : {}),
      ...(body.copy === true ? { copy: true } : {}),
      ...(body.autoReply === true ? { autoReply: true } : {}),
      ...(body.swarm === true ? { swarm: true } : {}),
    });
    opts.onAudit?.({ category: "phone", action: "launch", outcome: "ok", summary: "Phone launched coding session." });
    sendJson(res, 200, launched);
    return;
  }
  if (url.pathname === "/api/copy/apply") {
    if (!opts.actions.applyCopy) throw new CompanionHttpError("phone.error.notFound", 404);
    const rawKind = text(body.kind, 20);
    const id = text(body.id, 120);
    if ((rawKind !== "task" && rawKind !== "copy" && rawKind !== "routine") || !id) {
      throw new CompanionHttpError("phone.error.invalid", 400);
    }
    const skip = Array.isArray(body.skip) ? body.skip.filter((item): item is string => typeof item === "string").slice(0, 500) : undefined;
    const result = await opts.actions.applyCopy({ kind: rawKind, id, ...(skip ? { skip } : {}) });
    opts.onAudit?.({ category: "phone", action: "copy.apply", outcome: "ok", summary: `Phone applied ${rawKind} copy (${id}).` });
    sendJson(res, 200, result);
    return;
  }
  if (url.pathname === "/api/copy/discard") {
    if (!opts.actions.discardCopy) throw new CompanionHttpError("phone.error.notFound", 404);
    const rawKind = text(body.kind, 20);
    const id = text(body.id, 120);
    if ((rawKind !== "task" && rawKind !== "copy" && rawKind !== "routine") || !id) {
      throw new CompanionHttpError("phone.error.invalid", 400);
    }
    const result = await opts.actions.discardCopy({ kind: rawKind, id });
    opts.onAudit?.({ category: "phone", action: "copy.discard", outcome: "ok", summary: `Phone discarded ${rawKind} copy (${id}).` });
    sendJson(res, 200, result);
    return;
  }
  throw new CompanionHttpError("phone.error.notFound", 404);
}

/** Whether Remote Screen may be used right now: there is one, and its switch in Settings → Phone is on. */
function screenServed(opts: CompanionHttpOptions): boolean {
  return Boolean(opts.actions.screen) && (opts.screenOn?.() ?? true);
}

/** A call with Viby from the phone: its state (polled), Viby's lines as audio, and what the phone hears and taps. */
async function callRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  url: URL,
  line: PhoneCallActions | undefined,
  /** After a body: still serving, not locked, the phone still paired and not read-only. */
  recheck: () => void,
  onAudit?: (event: Omit<AuditEvent, "id" | "at">) => void,
): Promise<void> {
  if (!line) throw new CompanionHttpError("phone.callUnavailable", 404);
  const action = url.pathname.slice("/api/call".length).replace(/^\//, "");
  if (method === "GET" && action === "") {
    sendJson(res, 200, line.view());
    return;
  }
  if (method === "GET" && action === "audio") {
    const wav = line.audio(text(url.searchParams.get("id"), 80));
    if (!wav) throw new CompanionHttpError("phone.error.notFound", 404);
    res.writeHead(200, { "Content-Type": "audio/wav", "Content-Length": wav.length, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(wav);
    return;
  }
  if (method !== "POST") throw new CompanionHttpError("phone.error.notFound", 404);
  if (action === "hear") {
    const pcm = await readRaw(req, HEAR_READ_MAX, HEAR_MAX);
    recheck();
    line.heard(pcm);
    sendJson(res, 200, line.view());
    return;
  }
  const body = (await readBody(req, PAIR_MAX)) as { on?: unknown; id?: unknown };
  recheck();
  if (action === "start") {
    const startedCall = line.start();
    onAudit?.({ category: "phone", action: "call.start", outcome: "ok", summary: "Phone started Viby call." });
    sendJson(res, 200, startedCall);
  } else if (action === "stop") {
    line.stop();
    onAudit?.({ category: "phone", action: "call.stop", outcome: "ok", summary: "Phone ended Viby call." });
    sendJson(res, 200, line.view());
  } else if (action === "mute") sendJson(res, 200, line.mute(body.on === true));
  else if (action === "hearing") {
    line.hearing(body.on === true);
    sendJson(res, 200, { ok: true });
  } else if (action === "played") {
    line.played(text(body.id, 80));
    sendJson(res, 200, line.view());
  } else throw new CompanionHttpError("phone.error.notFound", 404);
}

/** The Orchestrator's buttons: say something, Stop, New, Go, Cancel, threads, memory, a step changed or left out, a CLI's question, the end of a watch, and the view's header. */
async function orchestratorPost(
  action: string,
  body: { text?: unknown; images?: unknown; turnId?: unknown; stepId?: unknown; threadId?: unknown; patch?: unknown; engine?: unknown; mode?: unknown; reaction?: unknown; reminderId?: unknown; snooze?: unknown; questionId?: unknown; watchId?: unknown; ptyId?: unknown; enabled?: unknown },
  desk: OrchestratorActions,
): Promise<void> {
  const turnId = text(body.turnId, 80);
  const stepId = text(body.stepId, 80);
  const threadId = text(body.threadId, 80);
  const needTurn = () => {
    if (!turnId) throw new CompanionHttpError("phone.error.invalid", 400);
    return turnId;
  };
  const needStep = () => {
    if (!stepId) throw new CompanionHttpError("phone.error.invalid", 400);
    return stepId;
  };
  const needThread = () => {
    if (!threadId) throw new CompanionHttpError("phone.error.invalid", 400);
    return threadId;
  };
  const needQuestion = () => {
    const questionId = text(body.questionId, 80);
    if (!questionId) throw new CompanionHttpError("phone.error.invalid", 400);
    return questionId;
  };
  if (action === "ask") {
    const words = said(body.text, COMPANION_PROMPT_MAX);
    const images = Array.isArray(body.images) ? body.images.filter((item): item is string => typeof item === "string").slice(0, 4) : [];
    for (const img of images) {
      const match = /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,([A-Za-z0-9+/=\s]+)$/i.exec(img.trim());
      if (!match) throw new CompanionHttpError("phone.error.invalid", 400);
      const clean = match[1].replace(/\s+/g, "");
      const pad = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
      if (Math.floor((clean.length * 3) / 4) - pad > 10 * 1024 * 1024) throw new CompanionHttpError("phone.error.tooLarge", 413);
    }
    if (!words && !images.length) throw new CompanionHttpError("phone.error.empty", 400);
    desk.ask(words, images.length ? images : undefined);
  } else if (action === "stop") desk.stopThinking();
  else if (action === "new") desk.clear();
  else if (action === "thread") desk.selectThread?.(needThread());
  else if (action === "deleteThread") desk.deleteThread?.(needThread());
  else if (action === "memory") {
    if (typeof body.text !== "string") throw new CompanionHttpError("phone.error.invalid", 400);
    desk.writeMemory?.(body.text.slice(0, 16_000));
  } else if (action === "go") await started(desk.run(needTurn()));
  else if (action === "cancel") desk.cancel(needTurn());
  else if (action === "step") desk.editStep(needTurn(), needStep(), stepPatch(body.patch));
  else if (action === "remove") desk.removeStep(needTurn(), needStep());
  else if (action === "react") {
    if (body.reaction !== null && !isReaction(body.reaction)) throw new CompanionHttpError("phone.error.invalid", 400);
    desk.react?.(needTurn(), body.reaction);
  } else if (action === "reminder") {
    const id = text(body.reminderId, 80);
    const snooze = typeof body.snooze === "number" && body.snooze >= 1 && body.snooze <= 24 * 60 ? body.snooze : 0;
    if (!id || (body.snooze !== undefined && !snooze)) throw new CompanionHttpError("phone.error.invalid", 400);
    desk.reminder?.(id, snooze || "done");
  } else if (action === "answer") {
    // The desk takes one line without hidden characters, and phones put those into some emoji.
    const words = said(body.text, COMPANION_PROMPT_MAX).replace(/\p{Cf}/gu, "").replace(/\s+/g, " ").trim();
    if (!words) throw new CompanionHttpError("phone.error.empty", 400);
    if (words.length > ANSWER_MAX) throw new CompanionHttpError("phone.error.tooLarge", 413);
    await desk.answer?.(needQuestion(), words);
  } else if (action === "dismiss") await desk.dismiss?.(needQuestion());
  else if (action === "stopWatch") {
    const watchId = text(body.watchId, 80);
    if (!watchId) throw new CompanionHttpError("phone.error.invalid", 400);
    desk.stopWatch?.(watchId);
  } else if (action === "autoReply") {
    const ptyId = text(body.ptyId, 80);
    if (!ptyId || typeof body.enabled !== "boolean") throw new CompanionHttpError("phone.error.invalid", 400);
    await desk.setAutoReply?.(ptyId, body.enabled);
  } else if (action === "settings") {
    const engine = text(body.engine, 80);
    const rawMode = typeof body.mode === "string" ? body.mode.trim().toLowerCase() : "";
    const mode: OrchestratorMode | undefined =
      rawMode === "plan" || rawMode === "ask"
        ? "plan"
        : rawMode === "go" || rawMode === "risky"
          ? "go"
          : rawMode === "never" || rawMode === "auto"
            ? "never"
            : undefined;
    if (!engine && !mode) throw new CompanionHttpError("phone.error.invalid", 400);
    desk.settings({ ...(engine ? { engine } : {}), ...(mode ? { mode } : {}) });
  } else throw new CompanionHttpError("phone.error.notFound", 404);
}

/**
 * Go is answered once the plan is running, not once every CLI in it has started (copies of big
 * repositories, slow CLIs): the phone would hold its buttons all that while, and a stalled link would
 * leave them held. `run` marks the plan running, or throws that it is gone, before it first waits, so
 * by the time this looks a refusal has already happened. What comes after shows on the card as the
 * page polls; a failure there is the step's own, never this request's.
 */
async function started(run: Promise<void>): Promise<void> {
  // Later failures are the card's to show, never an unhandled rejection here.
  run.catch(() => undefined);
  // setImmediate runs once every promise already settling has: a refusal thrown before run's first
  // wait wins the race, however many promise steps sit between here and it.
  await Promise.race([run, new Promise<void>((done) => setImmediate(done))]);
}

function languageOf(req: http.IncomingMessage, opts: CompanionHttpOptions): PhoneLanguage {
  return phoneLanguage(opts.language?.() ?? "system", req.headers["accept-language"]);
}

/** What went wrong, in the phone's language. A service's sentence is translated when the app knows it. */
async function errorText(error: unknown, language: PhoneLanguage): Promise<string> {
  if (error instanceof CompanionHttpError) return phoneSay(language, error.key);
  const message = error instanceof Error && error.message ? error.message.split("\n")[0].slice(0, 300) : "";
  return message ? phoneCoreText(language, message) : phoneSay(language, "phone.error.failed");
}

/** The phone page and its API, on loopback. The caller binds the address. */
export function startCompanionHttp(opts: CompanionHttpOptions & { host?: string }): Promise<CompanionHttp> {
  // Off, a new code and Quit all stop this server. A phone that was connected gets nothing more from it:
  // its connection would otherwise keep this handler, and the old code, for as long as it polls.
  let stopping = false;
  let unsigned = 0;
  let hearing = 0;
  const pairFailures = new Map<string, { count: number; resetAt: number }>();
  const screenTickets = new Map<string, { expiresAt: number; output?: string; quality?: number; deviceId: string }>();
  /** Each open screen session, with the paired phone (its id; "" for the pairing code alone) it belongs to. */
  const activeBridges = new Map<ScreenBridge, string>();
  const upgradedSockets = new Set<Duplex>();
  const SCREEN_TICKET_TTL_MS = 30_000;
  const SCREEN_TICKET_MAX = 32;
  const PAIR_WINDOW_MS = 60_000;
  const PAIR_LIMIT = 12;
  // Wrong codes from everyone together, a minute: a ceiling on guessing however the senders are told apart.
  const PAIR_LIMIT_ALL = 120;
  const pairAll = { count: 0, resetAt: 0 };
  const HEAR_LIMIT = 2;
  // Wrong, rate-limited and expired pairing codes since the last line about them in the audit log.
  const pairing: { at: number; failed: number; limited: number; expired: number; timer: NodeJS.Timeout | null } = { at: 0, failed: 0, limited: 0, expired: 0, timer: null };
  const writePairing = (): void => {
    if (pairing.timer) clearTimeout(pairing.timer);
    pairing.timer = null;
    if (!pairing.failed && !pairing.limited && !pairing.expired) return;
    const outcome = pairing.limited || pairing.expired ? "denied" : "failed";
    opts.onAudit?.({ category: "phone", action: "pair", outcome, summary: pairingSummary(pairing.failed, pairing.limited, pairing.expired) });
    pairing.at = Date.now();
    pairing.failed = 0;
    pairing.limited = 0;
    pairing.expired = 0;
  };
  const pairDenied = (why: boolean | "expired"): void => {
    if (why === "expired") pairing.expired += 1;
    else if (why) pairing.limited += 1;
    else pairing.failed += 1;
    if (pairing.timer) return;
    // The first in a while is written at once; the rest of the minute's, together once it is over.
    const wait = pairing.at + PAIR_WINDOW_MS - Date.now();
    if (wait <= 0) {
      writePairing();
      return;
    }
    pairing.timer = setTimeout(writePairing, wait);
    pairing.timer.unref?.();
  };
  // Requests refused while locked, since the last line about them in the audit log.
  const PAUSED_AUDIT_EVERY_MS = 60_000;
  const refused = { at: 0, count: 0, unknown: 0 };
  const pausedDenied = (known: boolean): void => {
    refused.count += 1;
    if (!known) refused.unknown += 1;
    const now = Date.now();
    if (now - refused.at < PAUSED_AUDIT_EVERY_MS) return;
    const without = refused.unknown ? ` (${refused.unknown} without a paired phone's key)` : "";
    opts.onAudit?.({
      category: "phone",
      action: "paused",
      outcome: "denied",
      summary: `Blocked ${refused.count === 1 ? "a phone request" : `${refused.count} phone requests`}${without} while VibeForge is locked.`,
    });
    refused.at = now;
    refused.count = 0;
    refused.unknown = 0;
  };
  /** Whether the phone a screen session belongs to may still have one. */
  const stillPaired = (deviceId: string): boolean => {
    if (!opts.devices) return true;
    // The pairing code opened it, before any phone had a key of its own: over once one has.
    if (!deviceId) return opts.devices.count() === 0;
    return opts.devices.has ? opts.devices.has(deviceId) : true;
  };
  const checkScreens = (): number => {
    let ended = 0;
    for (const [bridge, deviceId] of [...activeBridges]) {
      if (!screenServed(opts)) bridge.end(WS_CLOSE_SCREEN_OFF, "Remote Screen is turned off.", "off");
      else if (opts.paused?.()) bridge.end(WS_CLOSE_LOCKED, "VibeForge is locked.", "locked");
      else if (!stillPaired(deviceId)) bridge.end(WS_CLOSE_UNPAIRED, "This phone is no longer paired.", "unpaired");
      else continue;
      ended += 1;
    }
    if (!screenServed(opts)) screenTickets.clear();
    else for (const [ticket, entry] of screenTickets) if (!stillPaired(entry.deviceId)) screenTickets.delete(ticket);
    return ended;
  };
  const issueScreenTicket = (entry: { output?: string; quality?: number; deviceId: string }): string => {
    const now = Date.now();
    for (const [k, v] of screenTickets) {
      if (now >= v.expiresAt) screenTickets.delete(k);
    }
    while (screenTickets.size >= SCREEN_TICKET_MAX) {
      const oldest = screenTickets.keys().next().value;
      if (oldest) screenTickets.delete(oldest);
      else break;
    }
    const ticket = randomBytes(24).toString("base64url");
    screenTickets.set(ticket, { expiresAt: now + SCREEN_TICKET_TTL_MS, ...entry });
    return ticket;
  };
  const staticCache = new Map<string, { mtimeMs: number; size: number; body: Buffer; etag: string }>();
  const readStatic = (file: string): { body: Buffer; etag: string } => {
    const stat = fs.statSync(file);
    const cached = staticCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return { body: cached.body, etag: cached.etag };
    }
    const body = fs.readFileSync(file);
    const etag = `W/"${createHash("sha1").update(body).digest("base64url")}"`;
    staticCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, body, etag });
    return { body, etag };
  };
  const mainTexts = new Map<PhoneLanguage, Promise<MainText>>();
  const mainText = (language: PhoneLanguage): Promise<MainText> => {
    let promise = mainTexts.get(language);
    if (!promise) {
      const mt = new MainText();
      promise = mt.use(language, "").then(() => mt);
      mainTexts.set(language, promise);
    }
    return promise;
  };
  const server = http.createServer((req, res) => {
    if (stopping) {
      res.destroy();
      return;
    }
    const served: Served = {
      stopping: () => stopping,
      paired: false,
      unsigned: () => {
        unsigned += 1;
      },
      pairLimited: (who) => {
        const now = Date.now();
        if (now < pairAll.resetAt && pairAll.count >= PAIR_LIMIT_ALL) return true;
        const entry = pairFailures.get(who);
        if (!entry || now >= entry.resetAt) return false;
        return entry.count >= PAIR_LIMIT;
      },
      pairResult: (who, ok) => {
        if (ok) {
          pairFailures.delete(who);
          return;
        }
        const now = Date.now();
        if (now >= pairAll.resetAt) {
          pairAll.count = 0;
          pairAll.resetAt = now + PAIR_WINDOW_MS;
        }
        pairAll.count += 1;
        const entry = pairFailures.get(who);
        if (!entry || now >= entry.resetAt) pairFailures.set(who, { count: 1, resetAt: now + PAIR_WINDOW_MS });
        else entry.count += 1;
        if (pairFailures.size > 200) {
          for (const [k, v] of pairFailures) if (now >= v.resetAt) pairFailures.delete(k);
        }
      },
      pairDenied,
      hearSlot: async (job) => {
        if (hearing >= HEAR_LIMIT) throw new CompanionHttpError("phone.error.failed", 429);
        hearing += 1;
        try {
          return await job();
        } finally {
          hearing -= 1;
        }
      },
      issueScreenTicket,
      pausedDenied,
      readStatic,
      mainText,
    };
    handle(req, res, opts, served).catch(async (error: unknown) => {
      if (res.headersSent || stopping || error instanceof Stopping) {
        res.destroy();
        return;
      }
      // The service throws a sentence ("Atlas is not allowed in Notes"). That is the reply, to a paired phone.
      // Before that, only the page's own refusals: a file that can't be read would name the install folder.
      const known = error instanceof CompanionHttpError;
      const status = known ? error.status : served.paired ? 400 : 500;
      const extra = known ? error.extra : undefined;
      // What is left of a body too large, or too slow, to read is not read: the connection ends with the reply.
      if (status === 413 || status === 408) res.setHeader("Connection", "close");
      const language = languageOf(req, opts);
      const text = await (known || served.paired ? errorText(error, language) : phoneSay(language, "phone.error.failed")).catch(() => "Something went wrong.");
      if (!res.headersSent) sendJson(res, status, { error: text, ...extra });
    });
  });
  server.on("upgrade", (req, socket, head) => {
    upgradedSockets.add(socket);
    socket.once("close", () => upgradedSockets.delete(socket));
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const isScreenWs = url.pathname === "/api/screen/ws";
    const reject = (status: number, reason: string) => {
      if (isScreenWs) opts.onLog?.(`Phone screen: refused connection (${status}: ${reason})`);
      rejectUpgrade(socket, status, reason);
    };
    if (stopping || !hostAllowed(req.headers.host)) {
      reject(403, "Host not allowed.");
      return;
    }
    if (req.headers["tailscale-funnel-request"] !== undefined) {
      unsigned += 1;
      reject(403, "Tailscale Funnel is blocked.");
      return;
    }
    if (opts.paused?.()) {
      reject(423, "VibeForge is locked.");
      return;
    }
    if (!isScreenWs || !opts.actions.screen) {
      reject(404, "Not found.");
      return;
    }
    if (!screenServed(opts)) {
      reject(403, "Remote Screen is turned off.");
      return;
    }
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim().toLowerCase() : "";
    const hostHeader = (req.headers.host ?? "").trim().toLowerCase();
    if (origin && origin !== `https://${hostHeader}` && origin !== `http://${hostHeader}` && !peerOrigin(origin, req.headers.host)) {
      reject(403, "Origin not allowed.");
      return;
    }
    const ticket = url.searchParams.get("ticket") || "";
    const entry = ticket ? screenTickets.get(ticket) : undefined;
    if (ticket) screenTickets.delete(ticket);
    if (!entry || Date.now() >= entry.expiresAt || !stillPaired(entry.deviceId)) {
      reject(401, "Screen ticket expired or invalid.");
      return;
    }
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) {
      opts.onLog?.("Phone screen: refused connection (400: Invalid WebSocket upgrade request.)");
      return;
    }
    const language = languageOf(req, opts);
    const bridge = new ScreenBridge({
      ws,
      actions: opts.actions.screen,
      output: entry.output,
      quality: entry.quality,
      readOnly: () => Boolean(opts.readOnly?.()),
      paused: () => Boolean(opts.paused?.()),
      onAudit: opts.onAudit,
      onLog: opts.onLog,
      onDone: () => activeBridges.delete(bridge),
      say: (message) => phoneCoreText(language, message),
    });
    activeBridges.set(bridge, entry.deviceId);
  });
  // Bound slow or idle connections before pairing. The longest request is a phone recording
  // (HEAR_READ_MAX, about 29 MB for 15 minutes): ten minutes lets it through on a slow mobile link
  // (~400 kbit/s). Headers still have to arrive within 15 s.
  server.requestTimeout = HEAR_UPLOAD_MS;
  server.headersTimeout = 15_000;
  server.maxConnections = 64;
  const host = opts.host ?? "127.0.0.1";
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, host, () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : opts.port;
      resolve({
        port,
        unsigned: () => unsigned,
        checkScreens,
        close: () =>
          new Promise((done) => {
            stopping = true;
            // The last minute's wrong codes still get their line.
            writePairing();
            screenTickets.clear();
            for (const bridge of [...activeBridges.keys()]) bridge.dispose();
            activeBridges.clear();
            for (const sock of [...upgradedSockets]) sock.destroy();
            upgradedSockets.clear();
            server.close(() => done());
            // A phone polling every two seconds never goes idle, so close alone would wait on it forever.
            server.closeAllConnections();
          }),
      });
    });
  });
}
