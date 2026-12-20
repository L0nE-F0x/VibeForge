import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../fsx.js";
import { deviceId, hostPort, isSyncMode, type SyncMode } from "./protocol.js";

// What this machine has agreed to sync and with whom: `<data>/sync/state.json`. It is the wish; the
// desk makes the private Syncthing match it. It lives with the data, not the settings, because it
// names this machine's own folders and pairings and means nothing on another one.

export interface MachineRecord {
  id: string;
  name: string;
  /** `host:port` entries it can be reached at, besides being found on the local network. */
  addresses: string[];
}

export interface ShareRecord {
  folderId: string;
  /** The other machine. */
  machineId: string;
  /** The workspace's folder here. */
  path: string;
  /** The workspace's name when the share was made, for the other machine's offer. */
  name: string;
  mode: SyncMode;
  /** Leave `.git` out: each machine keeps its own history. */
  filesOnly: boolean;
  /** Counts up with every change to mode or filesOnly; the higher one wins between the two machines. */
  rev: number;
}

export interface SyncState {
  machines: MachineRecord[];
  shares: ShareRecord[];
  /** Shares this machine ended or declined: folder id → the machine told. Kept until that machine has dropped it too. */
  stopped: Record<string, string>;
  /** Pair requests answered with "not now", so they aren't asked again. */
  ignored: string[];
}

export const emptyState = (): SyncState => ({ machines: [], shares: [], stopped: {}, ignored: [] });

const text = (value: unknown, max = 200): string => (typeof value === "string" ? value.trim().slice(0, max) : "");

export function normalizeState(raw: unknown): SyncState {
  const value = raw && typeof raw === "object" ? (raw as Partial<Record<keyof SyncState, unknown>>) : {};
  const machines: MachineRecord[] = [];
  for (const item of Array.isArray(value.machines) ? value.machines : []) {
    const id = deviceId(text((item as MachineRecord)?.id));
    if (!id || machines.some((machine) => machine.id === id)) continue;
    const addresses = (Array.isArray((item as MachineRecord).addresses) ? (item as MachineRecord).addresses : []).map((address) => hostPort(text(address))).filter((address): address is string => Boolean(address));
    machines.push({ id, name: text((item as MachineRecord).name, 80) || id.slice(0, 7), addresses: [...new Set(addresses)].slice(0, 8) });
  }
  const shares: ShareRecord[] = [];
  for (const item of Array.isArray(value.shares) ? value.shares : []) {
    const row = item as Partial<ShareRecord> | null;
    const folderId = text(row?.folderId, 64);
    const machineId = deviceId(text(row?.machineId));
    const folder = text(row?.path, 4096);
    if (!/^vf-ws-[0-9a-f]{6,32}$/.test(folderId) || !machineId || !path.isAbsolute(folder)) continue;
    if (!machines.some((machine) => machine.id === machineId) || shares.some((share) => share.folderId === folderId)) continue;
    shares.push({
      folderId,
      machineId,
      path: path.resolve(folder),
      name: text(row?.name, 120) || path.basename(folder),
      mode: isSyncMode(row?.mode) ? row.mode : "two",
      filesOnly: row?.filesOnly === true,
      rev: typeof row?.rev === "number" && Number.isFinite(row.rev) && row.rev >= 1 ? Math.floor(row.rev) : 1,
    });
  }
  const stopped: Record<string, string> = {};
  if (value.stopped && typeof value.stopped === "object") {
    for (const [folderId, machine] of Object.entries(value.stopped as Record<string, unknown>)) {
      const id = deviceId(text(machine));
      if (/^vf-ws-[0-9a-f]{6,32}$/.test(folderId) && id) stopped[folderId] = id;
    }
  }
  const ignored = (Array.isArray(value.ignored) ? value.ignored : []).map((item) => deviceId(text(item))).filter((id): id is string => Boolean(id));
  return { machines, shares, stopped, ignored: [...new Set(ignored)] };
}

function stampOf(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch {
    return null;
  }
}

/**
 * `state.json`, read once and kept while it doesn't change. One that is there but can't be read (cut short, a hand edit
 * half done, a disk error) is never taken for "nothing paired": the desk would then unpair every
 * machine and stop every share to match. It serves what it held when it last read correctly this
 * session (empty if it never did), says why (`unreadable`), and nothing is saved over it until it
 * reads again; the desk changes nothing in the engine meanwhile.
 */
export class SyncStateFile {
  private cached: SyncState | null = null;
  /** Why the file can't be read, while it can't. */
  private problem: string | null = null;
  /** The file as it was last read or written (inode, size, times), to see a change made by hand. */
  private stamp: string | null = null;

  constructor(private readonly file: string) {}

  read(): SyncState {
    // Read again only when the file changed since, or couldn't be read: a fix is seen at once.
    const stamp = stampOf(this.file);
    if (this.cached && !this.problem && stamp === this.stamp) return this.cached;
    const loaded = this.load();
    this.stamp = stamp;
    if (loaded) this.cached = loaded;
    return this.cached ?? emptyState();
  }

  /** Why `state.json` can't be read right now; null when it reads, or isn't there. */
  unreadable(): string | null {
    this.read();
    return this.problem;
  }

  /** The file's state, or null when it is there and can't be read (`problem` says why). */
  private load(): SyncState | null {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.problem = null;
        // Gone while VibeForge runs: what it held stays the wish until the next save writes it again.
        return this.cached ?? emptyState();
      }
      this.problem = error instanceof Error ? error.message : String(error);
      return null;
    }
    let value: unknown;
    try {
      value = text.trim() ? JSON.parse(text) : undefined;
    } catch (error) {
      this.problem = error instanceof Error ? error.message : String(error);
      return null;
    }
    if (!value || typeof value !== "object") {
      this.problem = text.trim() ? "It doesn't hold a JSON object or list." : "The file is empty.";
      return null;
    }
    this.problem = null;
    return normalizeState(value);
  }

  write(next: SyncState): SyncState {
    const problem = this.unreadable();
    if (problem) throw new Error(`${path.basename(this.file)} can't be read (${problem}), so nothing was saved over it.`);
    const clean = normalizeState(next);
    const dir = path.dirname(this.file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    writeFileAtomic(this.file, `${JSON.stringify(clean, null, 2)}\n`, { mode: 0o600 });
    this.cached = clean;
    this.stamp = stampOf(this.file);
    return clean;
  }

  /** Reads, changes and saves in one step. */
  update(change: (state: SyncState) => SyncState): SyncState {
    return this.write(change(structuredClone(this.read())));
  }
}
