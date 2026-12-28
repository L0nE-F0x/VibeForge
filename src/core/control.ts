import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { messageId, messageIds, SENDER_KINDS, type SenderKind } from "../shared/messages.js";

// The control socket: how `vibeforge --voice start` reaches the running window in a few
// milliseconds, instead of starting a second Electron only to be handed off, and how
// `vibeforge tell|who|task|apply` from a CLI in one of its terminals reaches the others. One per data folder,
// so a test instance with its own VIBEFORGE_DATA never answers for the real one. scripts/vibeforge
// works out the same path in bash; keep the two in step.

export const VOICE_ACTIONS = ["start", "stop", "cancel"] as const;
export type VoiceAction = (typeof VOICE_ACTIONS)[number];

/**
 * Where the socket goes without XDG_RUNTIME_DIR: a folder in /tmp that only this user can enter,
 * since a bare path in /tmp could be made first by anyone. `tmp` is for tests.
 */
export function fallbackSocketDir(uid: number, tmp = "/tmp"): string {
  return path.join(tmp, `vibeforge-${uid}`);
}

export function controlSocketPath(dataRoot: string, runtimeDir: string | undefined, uid: number, tmp = "/tmp"): string {
  const tag = createHash("sha1").update(dataRoot).digest("hex").slice(0, 8);
  // Unix socket paths are limited to about 100 bytes, so the folder is hashed rather than used.
  return path.join(runtimeDir || fallbackSocketDir(uid, tmp), `vibeforge-${tag}.sock`);
}

/**
 * Readies the socket's folder when it is the /tmp fallback: made with mode 0700, or, when it is
 * there already, a real folder this user owns, closed to everyone else. False when it belongs to
 * someone else, whose socket it could be. scripts/vibeforge checks the same before connecting.
 */
export function prepareSocketDir(socketPath: string, uid: number, tmp = "/tmp"): boolean {
  try {
    if (fs.lstatSync(socketPath).isSymbolicLink()) return false;
  } catch {
    /* socket file not created yet */
  }
  const dir = path.dirname(socketPath);
  if (dir !== fallbackSocketDir(uid, tmp)) {
    try {
      const stat = fs.lstatSync(dir);
      return !stat.isSymbolicLink() && stat.isDirectory() && stat.uid === uid;
    } catch {
      return false;
    }
  }
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
  }
  try {
    const stat = fs.lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== uid) return false;
    if ((stat.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/** "voice start" → "start"; anything else is ignored. */
export function parseControl(line: string): VoiceAction | null {
  const match = /^\s*voice\s+(\w+)\s*$/.exec(line);
  const action = match?.[1] as VoiceAction | undefined;
  return action && VOICE_ACTIONS.includes(action) ? action : null;
}

/** What `vibeforge inbox` does: read what waits, list what this CLI sent, change or take back one of those. */
export const INBOX_ACTIONS = ["read", "sent", "edit", "withdraw"] as const;

/**
 * A request from `vibeforge tell|who|inbox|task|apply|remember|viby` (scripts/talk.mjs): one JSON line.
 * A tell's `kind` is what its sender says the message is for, `re` the id of the message it answers,
 * and `replace` the id of the one it goes instead of (empty: the last one that still waits).
 */
export type TalkRequest =
  | { op: "who"; pty: string | null; ptyToken?: string }
  | { op: "viby"; pty: string; ptyToken: string; kind: "status" | "ask"; text: string; timeoutMs?: number }
  | { op: "tell"; pty: string | null; ptyToken?: string; to: string; text: string; kind?: SenderKind; re?: string; replace?: string; wait: boolean; timeoutMs?: number }
  | { op: "inbox"; pty: string | null; ptyToken?: string; action: (typeof INBOX_ACTIONS)[number]; id?: string; text?: string }
  | { op: "task"; pty: string | null; ptyToken?: string; agent: string; text: string; title?: string; start: boolean; wait: boolean; timeoutMs?: number }
  | { op: "apply"; pty: string | null; ptyToken?: string; task: string }
  | { op: "remember"; pty: string | null; ptyToken?: string; text: string }
  | {
      op: "show";
      pty: string | null;
      ptyToken?: string;
      paths: string[];
      cwd?: string;
      mode?: "docked" | "expanded" | "fullscreen";
      title?: string;
      line?: number;
      focus?: boolean;
    };

/** Any request can come back refused, with the reason. */
export type TalkRefusal = { ok: false; error: string };

/**
 * The JSON line that answers each request, as scripts/talk.mjs reads it (through JSDoc).
 * tests/unit/talk-answers.test.ts holds these to what the team service returns.
 */
export interface TalkAnswers {
  who:
    | {
        ok: true;
        you: string | null;
        /** `state`: what it is doing, in words. */
        clis: Array<{ handle: string; label: string; folder: string; state: string; you: boolean }>;
        /** Who waits for whose answer, a line each. */
        waits: string[];
        agents: Array<{ name: string; handle: string; engine: string; goodAt: string; tier: string }>;
      }
    | TalkRefusal;
  /** `timedOut`: no answer yet; the question stays open under its `id`, and `note` says how the answer comes. */
  viby: { ok: true; id?: string; reply?: string; by?: "viby" | "person"; timedOut?: boolean; note?: string } | TalkRefusal;
  tell:
    | {
        ok: true;
        to: string;
        /** The message's own id; empty for a report to Viby, which has none. */
        id: string;
        /** "unconfirmed": it was typed in, and nothing shows that it arrived. It isn't typed again. */
        delivered: "sent" | "draft" | "queued" | "unconfirmed";
        /** The message it goes instead of. */
        instead?: string;
        reply?: string | null;
        /** Who answered, when that isn't the CLI that was asked: Viby or the person. */
        by?: "viby" | "person";
        fromScreen?: boolean;
        /** The CLI didn't answer the question itself: this is the last message of the turn that read it. */
        endOfTurn?: boolean;
        timedOut?: boolean;
        note?: string;
      }
    | TalkRefusal;
  /** `text` is all there is to print. */
  inbox: { ok: true; text: string } | TalkRefusal;
  task: { ok: true; taskId: string; title: string; started: boolean; reply?: string | null; note?: string } | TalkRefusal;
  apply: { ok: true; files: string[]; conflicts: string[]; note: string } | TalkRefusal;
  remember: { ok: true; agent: string; note: string; flagged: boolean; waiting: number; already?: "waiting" | "memory" } | TalkRefusal;
  show:
    | {
        ok: true;
        shown: string;
        name: string;
        kind: string;
        count: number;
        mode: "docked" | "expanded" | "fullscreen";
        workspace: string | null;
        paths: string[];
      }
    | TalkRefusal;
}

/**
 * An answer as it comes over the socket. `unread` is how many messages the CLI that asked could
 * read now with `vibeforge inbox`; left out when there are none.
 */
export type TalkAnswer<Op extends TalkRequest["op"] = TalkRequest["op"]> = TalkAnswers[Op] & { unread?: number };

/** The largest request line: a long message is still one line of JSON. */
export const TALK_REQUEST_MAX = 512 * 1024;

const text = (value: unknown, max: number): string | null => (typeof value === "string" && value.length <= max ? value : null);
const duration = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, 24 * 60 * 60 * 1000) : undefined;

export function parseTalkRequest(line: string): TalkRequest | null {
  let raw: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    raw = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const pty = text(raw.pty, 200) || null;
  const ptyToken = text(raw.ptyToken, 200) ?? undefined;
  const auth = ptyToken ? { pty, ptyToken } : { pty };
  if (raw.op === "who") return { op: "who", ...auth };
  if (raw.op === "apply") {
    const task = text(raw.task, 200);
    return task ? { op: "apply", ...auth, task } : null;
  }
  if (raw.op === "viby") {
    const body = text(raw.text, 1200);
    if (!pty || !ptyToken || !body?.trim() || (raw.kind !== "status" && raw.kind !== "ask")) return null;
    return { op: "viby", pty, ptyToken, kind: raw.kind, text: body, timeoutMs: duration(raw.timeoutMs) };
  }
  if (raw.op === "remember") {
    const note = text(raw.text, TALK_REQUEST_MAX);
    return note !== null ? { op: "remember", ...auth, text: note } : null;
  }
  if (raw.op === "show") {
    const rawPaths = Array.isArray(raw.paths) ? raw.paths : typeof raw.path === "string" ? [raw.path] : [];
    const paths = rawPaths
      .map((item) => text(item, 4096)?.trim() ?? "")
      .filter((item) => item.length > 0 && !item.includes("\0"))
      .slice(0, 32);
    if (!paths.length) return null;
    const cwd = text(raw.cwd, 4096)?.trim() || undefined;
    const title = text(raw.title, 200)?.trim() || undefined;
    const mode = raw.mode === "docked" || raw.mode === "expanded" || raw.mode === "fullscreen" ? raw.mode : undefined;
    const line = typeof raw.line === "number" && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : undefined;
    const focus = raw.focus === true ? true : undefined;
    return { op: "show", ...auth, paths, ...(cwd ? { cwd } : {}), ...(mode ? { mode } : {}), ...(title ? { title } : {}), ...(line ? { line } : {}), ...(focus ? { focus } : {}) };
  }
  if (raw.op === "inbox") {
    const action = INBOX_ACTIONS.find((known) => known === raw.action);
    const id = messageId(text(raw.id, 100));
    const words = text(raw.text, TALK_REQUEST_MAX);
    if (action === "read" || action === "sent") return { op: "inbox", ...auth, action };
    if (action === "withdraw" && id) return { op: "inbox", ...auth, action, id };
    if (action === "edit" && id && words) return { op: "inbox", ...auth, action, id, text: words };
    return null;
  }
  const body = text(raw.text, TALK_REQUEST_MAX);
  if (!body) return null;
  if (raw.op === "tell") {
    const to = text(raw.to, 200);
    const kind = SENDER_KINDS.find((known) => known === raw.kind);
    const re = messageIds(text(raw.re, 400))?.join(",");
    const replace = raw.replace === "" ? "" : (messageId(text(raw.replace, 100)) ?? undefined);
    // The command has told whoever typed a wrong one. Leaving it out here instead would pass the
    // message on as something its sender didn't mean.
    if (!to || (raw.kind !== undefined && !kind) || (raw.re !== undefined && !re) || (raw.replace !== undefined && replace === undefined)) return null;
    return { op: "tell", ...auth, to, text: body, kind, re, replace, wait: raw.wait === true, timeoutMs: duration(raw.timeoutMs) };
  }
  if (raw.op === "task") {
    const agent = text(raw.agent, 200);
    if (!agent) return null;
    return { op: "task", ...auth, agent, text: body, title: text(raw.title, 200) ?? undefined, start: raw.start !== false, wait: raw.wait === true, timeoutMs: duration(raw.timeoutMs) };
  }
  return null;
}

/** `--voice start` (or `--voice=start`) among a second instance's arguments. */
export function voiceArg(argv: readonly string[]): VoiceAction | null {
  for (let i = 0; i < argv.length; i++) {
    const inline = /^--voice=(\w+)$/.exec(argv[i]);
    const value = inline ? inline[1] : argv[i] === "--voice" ? (argv[i + 1] ?? "start") : null;
    if (value !== null) return parseControl(`voice ${value}`);
  }
  return null;
}

export const HOLD_KEYS = { lua: "SUPER + ALT + V", conf: "SUPER ALT, V" };

export interface RateLimiterOptions {
  ptyCapacity?: number;
  ptyRefillPerSec?: number;
  outsideCapacity?: number;
  outsideRefillPerSec?: number;
  maxBuckets?: number;
  now?: () => number;
}

interface RateBucket {
  tokens: number;
  updatedAt: number;
}

/**
 * Token-bucket rate limiter for control socket requests, isolating authenticated PTYs from the
 * shared `"outside"` bucket used by token-less or rejected callers.
 */
export class TalkRateLimiter {
  private readonly buckets = new Map<string, RateBucket>();
  private readonly ptyCapacity: number;
  private readonly ptyRefillPerSec: number;
  private readonly outsideCapacity: number;
  private readonly outsideRefillPerSec: number;
  private readonly maxBuckets: number;
  private readonly now: () => number;

  constructor(opts: RateLimiterOptions = {}) {
    this.ptyCapacity = opts.ptyCapacity ?? 20;
    this.ptyRefillPerSec = opts.ptyRefillPerSec ?? 1;
    this.outsideCapacity = opts.outsideCapacity ?? 10;
    this.outsideRefillPerSec = opts.outsideRefillPerSec ?? 0.5;
    this.maxBuckets = Math.max(8, opts.maxBuckets ?? 256);
    this.now = opts.now ?? (() => Date.now());
  }

  take(ptyId: string | null): boolean {
    const key = ptyId ? `pty:${ptyId}` : "outside";
    const capacity = ptyId ? this.ptyCapacity : this.outsideCapacity;
    const refillPerSec = ptyId ? this.ptyRefillPerSec : this.outsideRefillPerSec;
    const now = this.now();
    const existing = this.buckets.get(key);
    const elapsedSec = existing ? Math.max(0, (now - existing.updatedAt) / 1000) : 0;
    const available = existing ? Math.min(capacity, existing.tokens + elapsedSec * refillPerSec) : capacity;
    if (available < 1) {
      if (existing) {
        existing.tokens = available;
        existing.updatedAt = now;
      }
      return false;
    }
    this.buckets.delete(key);
    this.buckets.set(key, { tokens: available - 1, updatedAt: now });
    if (this.buckets.size > this.maxBuckets) {
      for (const candidate of this.buckets.keys()) {
        if (candidate === "outside") continue;
        this.buckets.delete(candidate);
        if (this.buckets.size <= this.maxBuckets) break;
      }
    }
    return true;
  }
}

/**
 * Hold Super+Alt+V to talk to one agent from anywhere on the desktop. Omarchy's Lua config
 * (bindings.lua), or hyprland.conf.
 */
export function hyprlandBindings(launcher: string, lua: boolean): string {
  const run = (action: string) => `${launcher} --voice ${action}`;
  if (lua) {
    return [
      "-- VibeForge voice: hold to talk to one agent, from anywhere",
      `o.bind("${HOLD_KEYS.lua}", "VibeForge: hold to talk", "${run("start")}")`,
      `o.bind("${HOLD_KEYS.lua}", "VibeForge: stop talking", "${run("stop")}", { release = true })`,
    ].join("\n");
  }
  return [
    "# VibeForge voice: hold to talk to one agent, from anywhere",
    `bind = ${HOLD_KEYS.conf}, exec, ${run("start")}`,
    `bindr = ${HOLD_KEYS.conf}, exec, ${run("stop")}`,
  ].join("\n");
}
