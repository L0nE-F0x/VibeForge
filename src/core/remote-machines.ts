import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeRemoteUrl } from "../shared/remote.js";
import { KEYRING_TOKEN_SENTINEL } from "../shared/security.js";
import { moveAside, writeFileAtomic } from "./fsx.js";

// Persistent store for paired remote VibeForge machines (`<configRoot>/remote.json`, mode 0o600).
// Supports external keyring sealing (`readKey`, `writeKey`, `deleteKey`) with `KEYRING_TOKEN_SENTINEL`
// fallback and a temporary undo buffer so 35s `undo.delete` restores both record and key before `purge`.

export const REMOTE_FILE_VERSION = 1;
const REMOTE_MAX_MACHINES = 50;

export interface StoredRemoteMachine {
  id: string;
  name: string;
  url: string;
  /** `KEYRING_TOKEN_SENTINEL` when sealed via `writeKey`, otherwise raw bearer key in `0o600` `remote.json`. */
  key: string;
  syncDeviceId: string | null;
  addedAt: string;
  lastSeenAt: string | null;
}

export interface RemoteMachinesFile {
  version: number;
  machines: StoredRemoteMachine[];
}

export interface RemoteKeyringCallbacks {
  /** Read the externally sealed key for `machineId`, or null/empty when missing or unreadable. */
  readKey?: (machineId: string) => string | null | undefined;
  /**
   * Seal `key` externally for `machineId`. Returning `false` falls back to storing `key` in `0o600` `remote.json`;
   * returning `true` (or `void`) stores `KEYRING_TOKEN_SENTINEL` in `remote.json`.
   */
  writeKey?: ((machineId: string, key: string) => boolean) | ((machineId: string, key: string) => void);
  /** Delete any externally sealed key for `machineId` when permanently purged. */
  deleteKey?: (machineId: string) => void;
}

export interface RemoteMachinesStoreOptions extends RemoteKeyringCallbacks {
  configRoot: string;
  now?: () => Date;
}

export interface RemovedRemoteMachine {
  machine: StoredRemoteMachine;
  restore: () => StoredRemoteMachine | null;
  purge: () => void;
}

interface PendingUndo {
  record: StoredRemoteMachine;
  index: number;
  liveKey: string;
}

/** Derives a friendly default label from a normalized remote URL (`"desktop"` from `https://desktop.tail.ts.net`). */
export function defaultRemoteMachineName(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host.endsWith(".ts.net")) {
      const first = host.split(".")[0];
      if (first) return first.slice(0, 60);
    }
    return parsed.host.slice(0, 60);
  } catch {
    return url.slice(0, 60);
  }
}

function cleanId(raw: unknown): string | null {
  return typeof raw === "string" && /^[a-z0-9_-]{4,64}$/i.test(raw.trim()) ? raw.trim() : null;
}

function cleanName(raw: unknown, fallbackUrl: string): string {
  const trimmed = typeof raw === "string" ? raw.trim().slice(0, 80) : "";
  return trimmed || defaultRemoteMachineName(fallbackUrl);
}

function cleanIsoOrNull(raw: unknown): string | null {
  return typeof raw === "string" && raw.trim() ? raw.trim().slice(0, 64) : null;
}

function normalizeStoredMachine(raw: unknown): StoredRemoteMachine | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<StoredRemoteMachine>;
  const id = cleanId(item.id);
  const url = normalizeRemoteUrl(item.url);
  if (!id || !url) return null;
  const key = typeof item.key === "string" ? item.key.trim().slice(0, 200) : "";
  const syncDeviceId = typeof item.syncDeviceId === "string" && item.syncDeviceId.trim() ? item.syncDeviceId.trim().slice(0, 120) : null;
  const addedAt = typeof item.addedAt === "string" ? item.addedAt.trim().slice(0, 64) : "";
  const lastSeenAt = cleanIsoOrNull(item.lastSeenAt);
  return {
    id,
    name: cleanName(item.name, url),
    url,
    key,
    syncDeviceId,
    addedAt,
    lastSeenAt,
  };
}

export class RemoteMachinesStore {
  readonly file: string;
  private readonly now: () => Date;
  private readonly pendingUndos = new Map<string, PendingUndo>();

  constructor(private readonly opts: RemoteMachinesStoreOptions) {
    this.file = path.join(opts.configRoot, "remote.json");
    this.now = opts.now ?? (() => new Date());
  }

  readFile(): RemoteMachinesFile {
    let rawText: string;
    try {
      rawText = fs.readFileSync(this.file, "utf8");
    } catch {
      return { version: REMOTE_FILE_VERSION, machines: [] };
    }
    if (!rawText.trim()) return { version: REMOTE_FILE_VERSION, machines: [] };
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { version: REMOTE_FILE_VERSION, machines: [] };
    }
    if (!parsed || typeof parsed !== "object") return { version: REMOTE_FILE_VERSION, machines: [] };
    const obj = parsed as { version?: unknown; machines?: unknown };
    const version = typeof obj.version === "number" && Number.isInteger(obj.version) && obj.version >= 1 ? obj.version : REMOTE_FILE_VERSION;
    const list = Array.isArray(obj.machines) ? obj.machines : [];
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    const machines: StoredRemoteMachine[] = [];
    for (const entry of list) {
      const normalized = normalizeStoredMachine(entry);
      if (!normalized || seenIds.has(normalized.id) || seenUrls.has(normalized.url)) continue;
      seenIds.add(normalized.id);
      seenUrls.add(normalized.url);
      machines.push(normalized);
      if (machines.length >= REMOTE_MAX_MACHINES) break;
    }
    return { version, machines };
  }

  private saveFile(data: RemoteMachinesFile): void {
    try {
      const existing = fs.readFileSync(this.file, "utf8");
      if (existing.trim()) {
        try {
          JSON.parse(existing);
        } catch {
          moveAside(this.file, 0o600);
        }
      }
    } catch {
      /* file does not exist yet */
    }
    writeFileAtomic(
      this.file,
      `${JSON.stringify({ version: data.version || REMOTE_FILE_VERSION, machines: data.machines }, null, 2)}\n`,
      { mode: 0o600 },
    );
  }

  private sealKey(machineId: string, liveKey: string): string {
    const trimmed = liveKey.trim();
    if (!trimmed) return "";
    if (trimmed === KEYRING_TOKEN_SENTINEL) return KEYRING_TOKEN_SENTINEL;
    if (!this.opts.writeKey) return trimmed;
    const sealed = this.opts.writeKey(machineId, trimmed);
    return sealed === false ? trimmed : KEYRING_TOKEN_SENTINEL;
  }

  list(): StoredRemoteMachine[] {
    return this.readFile().machines;
  }

  get(machineId: string): StoredRemoteMachine | null {
    return this.readFile().machines.find((m) => m.id === machineId) ?? null;
  }

  findByUrl(rawUrl: string): StoredRemoteMachine | null {
    const normalized = normalizeRemoteUrl(rawUrl);
    if (!normalized) return null;
    return this.readFile().machines.find((m) => m.url === normalized) ?? null;
  }

  /**
   * Resolves the live bearer key for `machineId`.
   * Never returns `KEYRING_TOKEN_SENTINEL` as a live token: returns `""` if unsealing fails.
   */
  getKey(machineId: string): string {
    const machine = this.get(machineId);
    if (!machine || !machine.key) return "";
    if (machine.key === KEYRING_TOKEN_SENTINEL) {
      const unsealed = this.opts.readKey?.(machineId)?.trim() ?? "";
      return unsealed && unsealed !== KEYRING_TOKEN_SENTINEL ? unsealed : "";
    }
    return machine.key;
  }

  upsert(input: {
    id?: string;
    url: string;
    name?: string;
    key: string;
    syncDeviceId?: string | null;
    lastSeenAt?: string | null;
  }): StoredRemoteMachine {
    const url = normalizeRemoteUrl(input.url);
    if (!url) throw new Error("Invalid remote machine URL.");
    const current = this.readFile();
    const existingIdx = current.machines.findIndex((m) => (input.id && m.id === input.id) || m.url === url);
    const existing = existingIdx >= 0 ? current.machines[existingIdx] : null;
    const id = existing?.id ?? cleanId(input.id) ?? randomBytes(8).toString("hex");
    this.pendingUndos.delete(id);

    const sealedKey = this.sealKey(id, input.key);
    const record: StoredRemoteMachine = {
      id,
      name: input.name?.trim() ? input.name.trim().slice(0, 80) : existing?.name ?? defaultRemoteMachineName(url),
      url,
      key: sealedKey,
      syncDeviceId: input.syncDeviceId !== undefined ? (input.syncDeviceId?.trim() || null) : (existing?.syncDeviceId ?? null),
      addedAt: existing?.addedAt || this.now().toISOString(),
      lastSeenAt: input.lastSeenAt !== undefined ? input.lastSeenAt : (existing?.lastSeenAt ?? null),
    };

    const machines = [...current.machines];
    if (existingIdx >= 0) {
      machines[existingIdx] = record;
    } else {
      if (machines.length >= REMOTE_MAX_MACHINES) {
        throw new Error("Maximum paired remote machines reached.");
      }
      machines.push(record);
    }
    this.saveFile({ version: current.version, machines });
    return record;
  }

  rename(machineId: string, name: string): StoredRemoteMachine {
    const trimmed = name.trim().slice(0, 80);
    if (!trimmed) throw new Error("Machine name cannot be empty.");
    const current = this.readFile();
    const idx = current.machines.findIndex((m) => m.id === machineId);
    if (idx < 0) throw new Error("That remote machine no longer exists.");
    const updated: StoredRemoteMachine = { ...current.machines[idx], name: trimmed };
    const machines = [...current.machines];
    machines[idx] = updated;
    this.saveFile({ version: current.version, machines });
    return updated;
  }

  touchSeen(machineId: string, patch: { lastSeenAt?: string; syncDeviceId?: string | null } = {}): StoredRemoteMachine | null {
    const current = this.readFile();
    const idx = current.machines.findIndex((m) => m.id === machineId);
    if (idx < 0) return null;
    const prev = current.machines[idx];
    const nextSeen = patch.lastSeenAt ?? this.now().toISOString();
    const nextSync = patch.syncDeviceId !== undefined ? (patch.syncDeviceId?.trim() || null) : prev.syncDeviceId;
    if (prev.lastSeenAt === nextSeen && prev.syncDeviceId === nextSync) return prev;
    const updated: StoredRemoteMachine = { ...prev, lastSeenAt: nextSeen, syncDeviceId: nextSync };
    const machines = [...current.machines];
    machines[idx] = updated;
    this.saveFile({ version: current.version, machines });
    return updated;
  }

  /**
   * Removes `machineId` from `remote.json` while holding its record and live key in a temporary undo buffer.
   * Calling `restore()` puts both record and key back; calling `purge()` (when the 35s undo expires) deletes the key.
   */
  remove(machineId: string): RemovedRemoteMachine {
    const current = this.readFile();
    const idx = current.machines.findIndex((m) => m.id === machineId);
    if (idx < 0) throw new Error("That remote machine no longer exists.");
    const record = current.machines[idx];
    const liveKey = this.getKey(machineId);

    const machines = current.machines.filter((m) => m.id !== machineId);
    this.saveFile({ version: current.version, machines });
    this.pendingUndos.set(machineId, { record, index: idx, liveKey });

    return {
      machine: record,
      restore: () => this.restoreRemoved(machineId),
      purge: () => this.purge(machineId),
    };
  }

  private restoreRemoved(machineId: string): StoredRemoteMachine | null {
    const entry = this.pendingUndos.get(machineId);
    if (!entry) return this.get(machineId);
    this.pendingUndos.delete(machineId);

    const current = this.readFile();
    const conflict = current.machines.find((m) => m.id === entry.record.id || m.url === entry.record.url);
    if (conflict) return conflict;

    const restoredKey = entry.liveKey ? this.sealKey(entry.record.id, entry.liveKey) : entry.record.key;
    const restored: StoredRemoteMachine = { ...entry.record, key: restoredKey };
    const machines = [...current.machines];
    machines.splice(Math.min(entry.index, machines.length), 0, restored);
    this.saveFile({ version: current.version, machines });
    return restored;
  }

  /** Deletes any externally sealed key once the undo window expires (unless the machine was restored or re-added). */
  purge(machineId: string): void {
    this.pendingUndos.delete(machineId);
    if (this.get(machineId)) return;
    this.opts.deleteKey?.(machineId);
  }
}
