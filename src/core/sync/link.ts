import path from "node:path";
import { readPlainFile, writeFileAtomic } from "../fsx.js";
import { deviceId, hostPort, isSyncMode, mirrorMode, type SyncMode } from "./protocol.js";
import type { ShareRecord, SyncState } from "./state.js";

// Two paired machines keep one small private folder between them, synced like any other. Each
// writes a single file there, named for itself, saying which workspaces it shares with the other,
// which it has stopped, and what is running in them right now. Reading the other machine's file is
// how an offer arrives, how a mode change or a stop is followed, and how "in use over there" is
// known. No extra port or protocol: Syncthing carries it, signed in as the paired machine.

export interface LinkShare {
  /** The workspace's name on the machine that wrote this. */
  name: string;
  /** How it syncs, seen from the machine that wrote this. */
  mode: SyncMode;
  filesOnly: boolean;
  /** Where the folder is under that machine's home ("Projects/site"), as a suggestion; "" when it is elsewhere. */
  hint: string;
  rev: number;
}

export interface LinkFile {
  v: 1;
  id: string;
  name: string;
  shares: Record<string, LinkShare>;
  /** Shares this machine ended or declined. */
  stopped: string[];
  /** Folder id → what is running in that workspace on this machine now. */
  live: Record<string, string[]>;
  /** This machine unpaired: its last word before the folder between the two goes. */
  gone?: boolean;
  /** Where this machine listens for the other (`host:port`), so the other can call it back. */
  addresses?: string[];
  /** Tailscale Serve origin (`https://<machine>.<tailnet>.ts.net`) when Phone & remote is on here; never a code or key. */
  remoteUrl?: string;
  /** Whether Remote Screen is on here, alongside `remoteUrl`. */
  remoteScreen?: boolean;
}

const FOLDER_ID = /^vf-ws-[0-9a-f]{6,32}$/;
const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** A link file says little; one this large is not one. */
const MAX_LINK_BYTES = 1024 * 1024;
const text = (value: unknown, max: number): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

/**
 * Validated Tailscale Serve origin (`https://<machine>.<tailnet>.ts.net`, with optional `:port`).
 * Rejects HTTP, non-`.ts.net` hosts, credentials, paths beyond `/`, queries, and `#pair=` fragments
 * so a pairing link or secret can never travel in a sync link file.
 */
export function cleanSyncRemoteUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 200) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^https:\/\/([^/?#@\\\s]+)(\/)?$/i.exec(trimmed);
  if (!match) return null;
  const authority = match[1].toLowerCase();
  const colon = authority.indexOf(":");
  let host = authority;
  let portSuffix = "";
  if (colon !== -1) {
    host = authority.slice(0, colon);
    const portText = authority.slice(colon + 1);
    if (!/^[1-9][0-9]{0,4}$/.test(portText)) return null;
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    if (port !== 443) portSuffix = `:${port}`;
  }
  if (!host.endsWith(".ts.net")) return null;
  const prefix = host.slice(0, -".ts.net".length);
  const labels = prefix.split(".");
  if (labels.length < 2 || labels.some((label) => !DNS_LABEL.test(label))) return null;
  return `https://${host}${portSuffix}`;
}

/**
 * A name another computer chose (a machine, a workspace, a program running there), as one line of
 * plain text: no control or invisible characters, no line breaks, and none of the characters a
 * shell or a template would act on. It is shown, logged, saved and suggested as a folder's name
 * here, so it is only ever text.
 */
export function cleanName(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  const plain = value
    .replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cs}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[`$\\"<>|;{}]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return [...plain].slice(0, max).join("").trim();
}

/** A workspace's name from another computer: a clean name that is also not a way up a folder. */
function shareName(value: unknown): string {
  const name = cleanName(value, 120);
  return !name || /^\.+$/.test(name) ? "Workspace" : name;
}

/** Only allow relative folder hints under home that never enter dot-directories (e.g. `.ssh`, `.config`). */
export function safeHint(hint: string): string {
  if (!hint || path.isAbsolute(hint)) return "";
  return hint.split("/").some((part) => !part || part.startsWith(".")) ? "" : hint;
}

/** A path under home as a hint for the other machine: "Projects/site". "" when it isn't under home. */
export function homeHint(folder: string, home: string): string {
  const relative = path.relative(home, folder);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return "";
  return safeHint(relative.split(path.sep).join("/"));
}

/** What this machine tells `machineId`. */
export function buildLink(
  me: { id: string; name: string; addresses?: readonly string[]; remoteUrl?: string | null; remoteScreen?: boolean },
  state: SyncState,
  machineId: string,
  live: Record<string, string[]>,
  home: string,
): LinkFile {
  const shares: Record<string, LinkShare> = {};
  const running: Record<string, string[]> = {};
  for (const share of state.shares.filter((item) => item.machineId === machineId)) {
    shares[share.folderId] = { name: share.name, mode: share.mode, filesOnly: share.filesOnly, hint: homeHint(share.path, home), rev: share.rev };
    if (live[share.folderId]?.length) running[share.folderId] = live[share.folderId].slice(0, 12);
  }
  const stopped = Object.entries(state.stopped)
    .filter(([, told]) => told === machineId)
    .map(([folderId]) => folderId)
    .sort();
  const addresses = (me.addresses ?? []).map((address) => hostPort(address)).filter((address): address is string => Boolean(address)).slice(0, 8);
  const remoteUrl = cleanSyncRemoteUrl(me.remoteUrl);
  return {
    v: 1,
    id: me.id,
    name: me.name,
    shares,
    stopped,
    live: running,
    ...(addresses.length ? { addresses } : {}),
    ...(remoteUrl ? { remoteUrl, ...(me.remoteScreen === true ? { remoteScreen: true } : {}) } : {}),
  };
}

/** The other machine's file, checked field by field: it comes from another computer. Null when it isn't there or isn't one. */
export function readLink(file: string, expectedId: string): LinkFile | null {
  let raw: Partial<LinkFile> | null = null;
  try {
    // A regular file, never what a link there points to.
    raw = JSON.parse(readPlainFile(file, MAX_LINK_BYTES) ?? "null") as Partial<LinkFile> | null;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || raw.v !== 1 || deviceId(text(raw.id, 80)) !== expectedId) return null;
  const shares: Record<string, LinkShare> = {};
  for (const [folderId, value] of Object.entries(raw.shares && typeof raw.shares === "object" ? raw.shares : {}).slice(0, 500)) {
    const row = value as Partial<LinkShare> | null;
    if (!FOLDER_ID.test(folderId) || !row || !isSyncMode(row.mode)) continue;
    const hint = cleanName(row.hint, 1000);
    shares[folderId] = {
      name: shareName(row.name),
      mode: row.mode,
      filesOnly: row.filesOnly === true,
      // Only ever a suggestion under home: nothing that climbs out of it or lands in a dot-directory.
      hint: safeHint(hint),
      rev: typeof row.rev === "number" && Number.isFinite(row.rev) && row.rev >= 1 ? Math.floor(row.rev) : 1,
    };
  }
  const live: Record<string, string[]> = {};
  for (const [folderId, value] of Object.entries(raw.live && typeof raw.live === "object" ? raw.live : {})) {
    if (!shares[folderId] || !Array.isArray(value)) continue;
    live[folderId] = value.map((item) => cleanName(item, 60)).filter(Boolean).slice(0, 12);
  }
  const stopped = (Array.isArray(raw.stopped) ? raw.stopped : []).filter((item): item is string => typeof item === "string" && FOLDER_ID.test(item)).slice(0, 2000);
  const addresses = [...new Set((Array.isArray(raw.addresses) ? raw.addresses.slice(0, 32) : []).map((item) => (typeof item === "string" && item.length <= 300 ? hostPort(item) : null)).filter((item): item is string => Boolean(item)))].slice(0, 8);
  const remoteUrl = cleanSyncRemoteUrl(raw.remoteUrl);
  return {
    v: 1,
    id: expectedId,
    name: cleanName(raw.name, 80),
    shares,
    stopped,
    live,
    ...(raw.gone === true ? { gone: true } : {}),
    ...(addresses.length ? { addresses } : {}),
    ...(remoteUrl ? { remoteUrl, remoteScreen: raw.remoteScreen === true } : {}),
  };
}

/**
 * Writes this machine's file when it says something new. True when it was written. The folder it
 * goes in is shared with the other machine, so whatever sits where the file goes is replaced and
 * never written through (a link there could point at any file of this machine's).
 */
export function writeLink(file: string, link: LinkFile): boolean {
  const next = `${JSON.stringify(link, null, 2)}\n`;
  if (readPlainFile(file, MAX_LINK_BYTES) === next) return false;
  writeFileAtomic(file, next, { mode: 0o600, within: path.dirname(file) });
  return true;
}

export interface LinkOffer {
  folderId: string;
  name: string;
  /** Seen from this machine. */
  mode: SyncMode;
  filesOnly: boolean;
  hint: string;
}

export interface Settled {
  state: SyncState;
  changed: boolean;
  /** Workspaces the other machine shares that this one hasn't answered. */
  offers: LinkOffer[];
  /** Shares the other machine ended (or declined), now ended here too. */
  ended: ShareRecord[];
  /** Changes the other machine made that would widen a share here, not taken over (a person makes them here). */
  widened: Array<{ share: ShareRecord; mode: SyncMode; filesOnly: boolean; rev: number }>;
}

/** What flows each way for a share, from this machine: `in` when it takes the other's changes, `out` when it sends its own. */
function flows(mode: SyncMode): { in: boolean; out: boolean } {
  return { in: mode !== "send", out: mode !== "receive" };
}

/**
 * Whether going from one setting to another lets more through: a direction this machine didn't
 * allow, or `.git` as well as the files. A paired machine may narrow a share on its own, never widen
 * it (decision D2, 2026-11-25): a widened share could write into this machine, or send it what it
 * didn't choose to share.
 */
export function widens(from: { mode: SyncMode; filesOnly: boolean }, to: { mode: SyncMode; filesOnly: boolean }): boolean {
  const before = flows(from.mode);
  const after = flows(to.mode);
  return (after.in && !before.in) || (after.out && !before.out) || (from.filesOnly && !to.filesOnly);
}

/**
 * Brings this machine's shares with `machineId` in line with what that machine's file says: a
 * share it ended ends here, a newer mode is taken over (mirrored), and what it shares that this
 * machine hasn't answered becomes an offer. `myId` breaks a tie when both changed at once.
 */
export function settleWithLink(state: SyncState, myId: string, machineId: string, link: LinkFile): Settled {
  const next: SyncState = structuredClone(state);
  let changed = false;
  const ended: ShareRecord[] = [];
  const widened: Settled["widened"] = [];
  next.shares = next.shares.filter((share) => {
    if (share.machineId !== machineId || !link.stopped.includes(share.folderId)) return true;
    ended.push(share);
    changed = true;
    return false;
  });
  for (const share of next.shares) {
    if (share.machineId !== machineId) continue;
    const theirs = link.shares[share.folderId];
    if (!theirs) continue;
    const wanted = { mode: mirrorMode(theirs.mode), filesOnly: theirs.filesOnly };
    const same = wanted.mode === share.mode && wanted.filesOnly === share.filesOnly;
    if (theirs.rev > share.rev || (theirs.rev === share.rev && !same && machineId < myId)) {
      if (widens(share, wanted)) {
        widened.push({ share: structuredClone(share), mode: wanted.mode, filesOnly: wanted.filesOnly, rev: theirs.rev });
        continue;
      }
      share.mode = wanted.mode;
      share.filesOnly = wanted.filesOnly;
      share.rev = theirs.rev;
      changed = true;
    }
  }
  // A stop this machine told the other about is done with once the other no longer lists the share.
  for (const [folderId, told] of Object.entries(next.stopped)) {
    if (told === machineId && !link.shares[folderId]) {
      delete next.stopped[folderId];
      changed = true;
    }
  }
  const offers: LinkOffer[] = [];
  for (const [folderId, theirs] of Object.entries(link.shares)) {
    if (next.shares.some((share) => share.folderId === folderId) || next.stopped[folderId] === machineId) continue;
    offers.push({ folderId, name: theirs.name, mode: mirrorMode(theirs.mode), filesOnly: theirs.filesOnly, hint: theirs.hint });
  }
  return { state: next, changed, offers, ended, widened };
}
