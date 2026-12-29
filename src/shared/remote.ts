// Shared types, binary frame packing, and URL/pairing parsers for desktop-to-desktop Remote control.
// Pure and Node-free so main process, core service, renderer, and tests share one contract.

import type { DeskAgent, DeskPayload, DeskSession, DeskState, DeskWorkspace } from "../core/companion.js";
import type { SessionPayload } from "../core/companion-http.js";
import type { PhoneKeyName, ScreenChoice } from "../core/companion-keys.js";
import type { PhoneOrchestrator, PhoneRunning, PhoneStep, PhoneTurn } from "../core/companion-orchestrator.js";
import type { ScreenMonitor, ScreenStatus, ScreenUnavailableReason, ScreenWorkspace } from "../core/companion-screen.js";

export type {
  DeskAgent,
  DeskPayload,
  DeskSession,
  DeskState,
  DeskWorkspace,
  PhoneKeyName,
  PhoneOrchestrator,
  PhoneRunning,
  PhoneStep,
  PhoneTurn,
  ScreenChoice,
  ScreenMonitor,
  ScreenStatus,
  ScreenUnavailableReason,
  ScreenWorkspace,
};

// Server -> Client binary opcodes (matches src/core/companion-screen.ts)
export const SCREEN_OP_RESIZE = 0x01;
export const SCREEN_OP_JPEG = 0x02;
export const SCREEN_OP_FILL = 0x03;
export const SCREEN_OP_COPY = 0x04;
export const SCREEN_OP_RGBA = 0x05;
export const SCREEN_OP_COMMIT = 0x06;

// Client -> Server binary opcodes
export const SCREEN_OP_POINTER = 0x10;
export const SCREEN_OP_KEY = 0x11;

// RFB pointer button masks
export const SCREEN_BTN_LEFT = 1;
export const SCREEN_BTN_MIDDLE = 2;
export const SCREEN_BTN_RIGHT = 4;
export const SCREEN_BTN_WHEEL_UP = 8;
export const SCREEN_BTN_WHEEL_DOWN = 16;
export const SCREEN_BTN_WHEEL_LEFT = 32;
export const SCREEN_BTN_WHEEL_RIGHT = 64;

// Terminal WebSocket close codes from Companion ScreenBridge
export const REMOTE_WS_CLOSE_LOCKED = 4023;
export const REMOTE_WS_CLOSE_SCREEN_OFF = 4024;
export const REMOTE_WS_CLOSE_UNPAIRED = 4025;

export type RemoteMachineState = "working" | "waiting" | "idle" | "offline" | "locked" | "unpaired";

export interface RemoteMachine {
  id: string;
  name: string;
  url: string;
  syncDeviceId: string | null;
  addedAt: string;
  lastSeenAt: string | null;
  state: RemoteMachineState;
  workingCount: number;
  waitingCount: number;
  readOnly: boolean;
  screenAvailable: boolean;
  version: string;
  error: string | null;
}

export type RemoteDeskPayload = DeskPayload & {
  readOnly: boolean;
  version: string;
  computer: string;
  screen?: boolean;
};

export interface RemoteLaunchInput {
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

export interface RemoteDiffPayload {
  kind: "run" | "task" | "copy" | "routine";
  id: string;
  title: string;
  patch: string;
  files: Array<{ path: string; status: string }>;
  canApply: boolean;
  truncated?: boolean;
}

export type RemoteSessionPayload = SessionPayload;

export type RemoteOrchestratorPayload = PhoneOrchestrator;

export type RemoteScreenInfo = ScreenStatus & {
  readOnly: boolean;
};

export type RemoteScreenEvent =
  | { sessionId: string; machineId: string; kind: "frame"; data: Uint8Array }
  | { sessionId: string; machineId: string; kind: "info"; info: RemoteScreenInfo }
  | { sessionId: string; machineId: string; kind: "clipboard"; text: string }
  | { sessionId: string; machineId: string; kind: "notice"; code: string; monitor?: string; message?: string }
  | { sessionId: string; machineId: string; kind: "power-confirm"; action: "lock" | "shutdown"; token: string; expiresInMs: number }
  | { sessionId: string; machineId: string; kind: "power-result"; action: "lock" | "shutdown"; ok: boolean; error?: string }
  | { sessionId: string; machineId: string; kind: "closed"; code: number; reason: string; errorCode?: string };

export type RemoteScreenControl =
  | { type: "quality"; quality: number }
  | { type: "refresh" }
  | { type: "monitor"; output: string }
  | { type: "workspace"; id: number }
  | { type: "clipboard"; text: string }
  | { type: "focus-vibeforge" }
  | { type: "power"; action: "lock" | "shutdown"; confirm?: string };

/**
 * Packs a committed batch of raw server binary opcodes (`0x01..0x05`) into a single `Uint8Array`
 * as concatenated `[len:u32BE, ...opBytes]` records for zero-ambiguity IPC transport.
 */
export function packScreenOps(ops: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const op of ops) {
    total += 4 + op.byteLength;
  }
  const out = new Uint8Array(total);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = 0;
  for (const op of ops) {
    view.setUint32(offset, op.byteLength, false);
    out.set(op, offset + 4);
    offset += 4 + op.byteLength;
  }
  return out;
}

/**
 * Unpacks a `Uint8Array` produced by `packScreenOps` back into individual opcode slices (`0x01..0x05`).
 * Truncated trailing records are ignored safely.
 */
export function unpackScreenOps(packed: Uint8Array): Uint8Array[] {
  const ops: Uint8Array[] = [];
  const view = new DataView(packed.buffer, packed.byteOffset, packed.byteLength);
  let offset = 0;
  while (offset + 4 <= packed.byteLength) {
    const len = view.getUint32(offset, false);
    offset += 4;
    if (len > packed.byteLength - offset) break;
    ops.push(packed.subarray(offset, offset + len));
    offset += len;
  }
  return ops;
}

const TAILNET_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+\.ts\.net$/;
const TAILNET_RAW_RE = /^https:\/\/([^/?#@\s]+)(\/)?$/i;
const LOOPBACK_RAW_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/?$/i;

function validPort(portStr: string): boolean {
  if (!/^[1-9]\d{0,4}$/.test(portStr)) return false;
  const n = Number(portStr);
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/**
 * Validates and normalizes a Tailscale Serve HTTPS URL (`https://<label>(.<label>)+.ts.net(:port)`).
 * Rejects HTTP, non-`.ts.net` hosts, credentials, paths other than `/`, queries, and hashes.
 * Returns lowercase origin with no trailing slash, or `null`.
 */
export function cleanTailnetUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256) return null;
  const match = TAILNET_RAW_RE.exec(trimmed);
  if (!match) return null;
  const authority = match[1];
  const colonIdx = authority.lastIndexOf(":");
  if (colonIdx >= 0) {
    const portPart = authority.slice(colonIdx + 1);
    if (!validPort(portPart)) return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host.length > 253 || !TAILNET_HOST_RE.test(host)) return null;
  return parsed.origin.toLowerCase();
}

/**
 * Validates and normalizes a remote Companion URL:
 * - `https://<host>.<tailnet>.ts.net(:port)` (via `cleanTailnetUrl`)
 * - bare `<host>.<tailnet>.ts.net(:port)` (prefixed with `https://`)
 * - loopback `http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>` (explicit port 1..65535)
 * Rejects everything else.
 */
export function normalizeRemoteUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 256 || /\s/.test(trimmed)) return null;

  const tailnet = cleanTailnetUrl(trimmed);
  if (tailnet) return tailnet;

  if (!trimmed.startsWith("/") && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const bareTailnet = cleanTailnetUrl(`https://${trimmed}`);
    if (bareTailnet) return bareTailnet;
  }

  const loop = LOOPBACK_RAW_RE.exec(trimmed);
  if (loop) {
    const host = loop[1].toLowerCase();
    const portStr = loop[2];
    if (!validPort(portStr)) return null;
    return `http://${host}:${Number(portStr)}`;
  }

  return null;
}

function extractLinkPairCode(suffix: string): string | null {
  if (!suffix) return "";
  let paramStr = "";
  if (suffix.startsWith("#")) {
    if (suffix.includes("?")) return null;
    paramStr = suffix.slice(1);
  } else if (suffix.startsWith("?")) {
    const hashIdx = suffix.indexOf("#");
    if (hashIdx >= 0 && suffix.slice(hashIdx + 1).length > 0) return null;
    paramStr = (hashIdx >= 0 ? suffix.slice(1, hashIdx) : suffix.slice(1));
  } else {
    return null;
  }
  if (!paramStr) return null;
  const params = new URLSearchParams(paramStr);
  const keys = [...params.keys()];
  if (keys.length !== 1 || keys[0] !== "pair") return null;
  return (params.get("pair") ?? "").trim();
}

/**
 * Parses a full pairing link (`https://host.tail.ts.net/#pair=vf_...` or `?pair=vf_...`)
 * or a separate address + `typedCode` (`typedCode.trim()` overrides any link code when non-empty).
 * Validates `url` via `normalizeRemoteUrl` and requires a non-empty code of up to 120 printable characters.
 */
export function parseRemotePairInput(addressOrLink: string, typedCode?: string): { url: string; code: string } | null {
  if (typeof addressOrLink !== "string") return null;
  const raw = addressOrLink.trim();
  if (!raw || raw.length > 512) return null;

  const qIdx = raw.indexOf("?");
  const hIdx = raw.indexOf("#");
  const splitIdx = qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;

  const basePart = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  const suffix = splitIdx >= 0 ? raw.slice(splitIdx) : "";

  const url = normalizeRemoteUrl(basePart);
  if (!url) return null;

  const linkCode = extractLinkPairCode(suffix);
  if (linkCode === null) return null;

  const override = typeof typedCode === "string" ? typedCode.trim() : "";
  const code = override || linkCode;
  if (!code || code.length > 120 || /[\s\x00-\x1f\x7f]/.test(code)) return null;

  return { url, code };
}
