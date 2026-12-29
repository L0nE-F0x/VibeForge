import { randomBytes } from "node:crypto";
import os from "node:os";
import { describeError } from "../src/core/log.js";
import { RemoteClient, RemoteHttpError } from "../src/core/remote-client.js";
import { RemoteMachinesStore, type RemovedRemoteMachine } from "../src/core/remote-machines.js";
import type { Deleted } from "../src/shared/api.js";
import {
  parseRemotePairInput,
  type PhoneKeyName,
  type RemoteDeskPayload,
  type RemoteDiffPayload,
  type RemoteLaunchInput,
  type RemoteMachine,
  type RemoteOrchestratorPayload,
  type RemoteScreenControl,
  type RemoteScreenEvent,
  type RemoteSessionPayload,
} from "../src/shared/remote.js";
import { KEYRING_TOKEN_SENTINEL, type AuditEvent } from "../src/shared/security.js";
import { remoteMachineKeyName, type Keyring } from "./keyring.js";

/** Grace window during which removing a paired remote machine can be undone via `undo.delete`. */
export const DELETE_GRACE_MS = 35_000;

/** Prefix identifying remote-machine undo tokens in `undo.delete`. */
export const REMOTE_UNDO_PREFIX = "remote_";

const NETWORK_ERROR_RE = /(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|EPIPE|socket hang up|WebSocket connection timed out)/i;

export type RemoteKeyringLike = Pick<Keyring, "isAvailable" | "getSecret" | "setSecret" | "deleteSecret">;

export interface RemoteControllerOptions {
  configRoot: string;
  version?: string | (() => string);
  machineName?: string | (() => string);
  language?: () => string;
  keyring?: RemoteKeyringLike | null;
  isStrictOffline?: () => boolean;
  onAudit?: (event: Omit<AuditEvent, "id" | "at">) => void;
  onChange?: () => void;
  onScreenEvent?: (event: RemoteScreenEvent) => void;
  deleteGraceMs?: number;
  timeoutMs?: number;
  actionTimeoutMs?: number;
  now?: () => Date;
}

interface PendingRemoval {
  removed: RemovedRemoteMachine;
  timer: ReturnType<typeof setTimeout>;
}

interface OpenSessionMeta {
  machineId: string;
  name: string;
  url: string;
}

function isNetworkFailure(error: unknown): boolean {
  if (error instanceof RemoteHttpError) return error.offline;
  if (error instanceof Error) return NETWORK_ERROR_RE.test(error.message);
  return false;
}

/**
 * Main-process controller for desktop-to-desktop Remote Screen, Remote Sessions, and Remote Viby.
 * Wraps `RemoteMachinesStore` (`<configRoot>/remote.json`) + `RemoteClient`, seals per-machine
 * `vfd_…` bearer keys in the OS Keyring when available, records security audit events, manages
 * 35-second undo/purge timers, and tears down live screen streams on lock, offline, lockdown, or quit.
 */
export class RemoteController {
  readonly store: RemoteMachinesStore;
  readonly client: RemoteClient;

  private readonly keyring: RemoteKeyringLike | null;
  private readonly deleteGraceMs: number;
  private readonly pendingRemovals = new Map<string, PendingRemoval>();
  private readonly openSessions = new Map<string, OpenSessionMeta>();
  private readonly offlineOverrides = new Map<string, string>();

  constructor(private readonly opts: RemoteControllerOptions) {
    this.keyring = opts.keyring ?? null;
    this.deleteGraceMs = opts.deleteGraceMs ?? DELETE_GRACE_MS;

    this.store = new RemoteMachinesStore({
      configRoot: opts.configRoot,
      now: opts.now,
      readKey: (machineId) => {
        if (!this.keyring?.isAvailable) return null;
        return this.keyring.getSecret(remoteMachineKeyName(machineId));
      },
      writeKey: (machineId, key) => {
        if (!this.keyring?.isAvailable) return false;
        return this.keyring.setSecret(remoteMachineKeyName(machineId), key);
      },
      deleteKey: (machineId) => {
        this.keyring?.deleteSecret(remoteMachineKeyName(machineId));
      },
    });

    this.client = new RemoteClient({
      store: this.store,
      version: opts.version,
      localMachineName: opts.machineName ?? (() => os.hostname()),
      language: opts.language,
      isStrictOffline: opts.isStrictOffline,
      timeoutMs: opts.timeoutMs,
      actionTimeoutMs: opts.actionTimeoutMs,
      now: opts.now,
      onChange: () => this.emitChange(),
      onScreenEvent: (event) => {
        if (event.kind === "closed") {
          this.openSessions.delete(event.sessionId);
        }
        this.opts.onScreenEvent?.(event);
      },
    });

    this.migrateKeysToKeyring();
  }

  /** Number of currently open remote screen WebSocket sessions. */
  get openScreenCount(): number {
    return this.openSessions.size;
  }

  /** Seals any fallback-stored keys in `remote.json` once a genuine OS Keyring is available. */
  migrateKeysToKeyring(): void {
    if (!this.keyring?.isAvailable) return;
    for (const machine of this.store.list()) {
      if (machine.key && machine.key !== KEYRING_TOKEN_SENTINEL) {
        this.store.upsert({
          id: machine.id,
          url: machine.url,
          name: machine.name,
          key: machine.key,
          syncDeviceId: machine.syncDeviceId,
          lastSeenAt: machine.lastSeenAt,
        });
      }
    }
  }

  private emitChange(): void {
    this.opts.onChange?.();
  }

  private audit(event: Omit<AuditEvent, "id" | "at">): void {
    this.opts.onAudit?.(event);
  }

  private async withMachineTracking<T>(machineId: string, run: () => Promise<T>): Promise<T> {
    try {
      const result = await run();
      if (this.offlineOverrides.delete(machineId)) {
        this.emitChange();
      }
      return result;
    } catch (error) {
      if (error instanceof RemoteHttpError && (error.unpaired || error.locked)) {
        this.offlineOverrides.delete(machineId);
      } else if (!this.opts.isStrictOffline?.() && isNetworkFailure(error) && this.store.get(machineId)) {
        const message = error instanceof Error ? error.message : String(error);
        if (this.offlineOverrides.get(machineId) !== message) {
          this.offlineOverrides.set(machineId, message);
          this.emitChange();
        }
      }
      throw error;
    }
  }

  list(): RemoteMachine[] {
    const base = this.client.list();
    if (this.offlineOverrides.size === 0 || this.opts.isStrictOffline?.()) return base;
    return base.map((machine) => {
      const offlineError = this.offlineOverrides.get(machine.id);
      if (offlineError === undefined) return machine;
      return {
        ...machine,
        state: "offline",
        workingCount: 0,
        waitingCount: 0,
        screenAvailable: false,
        error: offlineError,
      };
    });
  }

  async probe(machineId?: string): Promise<RemoteMachine[]> {
    if (machineId) {
      this.offlineOverrides.delete(machineId);
    } else {
      this.offlineOverrides.clear();
    }
    await this.client.probe(machineId);
    return this.list();
  }

  async pair(input: { address: string; code?: string; name?: string; syncDeviceId?: string | null }): Promise<RemoteMachine> {
    const address = String(input?.address ?? "");
    const code = typeof input?.code === "string" ? input.code : undefined;
    const parsed = parseRemotePairInput(address, code);
    try {
      const machine = await this.client.pair({
        address,
        code,
        name: typeof input?.name === "string" ? input.name : undefined,
        syncDeviceId: input?.syncDeviceId ?? undefined,
      });
      this.offlineOverrides.delete(machine.id);
      this.audit({
        category: "phone",
        action: "remote-pair",
        outcome: "ok",
        summary: `Paired remote machine "${machine.name}" (${machine.url}).`,
        meta: { machineId: machine.id, url: machine.url },
      });
      return machine;
    } catch (error) {
      const detail = describeError(error).split("\n")[0];
      this.audit({
        category: "phone",
        action: "remote-pair",
        outcome: "failed",
        summary: `Failed to pair remote machine${parsed ? ` (${parsed.url})` : ""}: ${detail}`,
        ...(parsed ? { meta: { url: parsed.url } } : {}),
      });
      throw error;
    }
  }

  rename(machineId: string, name: string): RemoteMachine {
    return this.client.rename(machineId, name);
  }

  remove(machineId: string): Deleted {
    for (const [sessionId, meta] of [...this.openSessions.entries()]) {
      if (meta.machineId === machineId) {
        this.openSessions.delete(sessionId);
      }
    }
    this.offlineOverrides.delete(machineId);
    const removed = this.client.remove(machineId);
    const token = `${REMOTE_UNDO_PREFIX}${randomBytes(12).toString("hex")}`;
    const timer = setTimeout(() => {
      this.pendingRemovals.delete(token);
      removed.purge();
    }, this.deleteGraceMs);
    timer.unref?.();
    this.pendingRemovals.set(token, { removed, timer });

    this.audit({
      category: "phone",
      action: "remote-unpair",
      outcome: "ok",
      summary: `Removed paired remote machine "${removed.machine.name}" (${removed.machine.url}).`,
      meta: { machineId: removed.machine.id, url: removed.machine.url },
    });

    return { undo: token };
  }

  undoRemove(token: string): void {
    const entry = this.pendingRemovals.get(token);
    if (!entry) {
      throw new Error("It is too late to undo that.");
    }
    clearTimeout(entry.timer);
    this.pendingRemovals.delete(token);
    entry.removed.restore();
  }

  desk(machineId: string): Promise<RemoteDeskPayload> {
    return this.withMachineTracking(machineId, () => this.client.desk(machineId));
  }

  session(machineId: string, query: { ptyId: string; runId: string }): Promise<RemoteSessionPayload> {
    return this.withMachineTracking(machineId, () => this.client.session(machineId, query));
  }

  sessionSend(
    machineId: string,
    input: { ptyId: string; runId: string; text: string; force?: boolean },
  ): Promise<{ working: true } | { working: false; ptyId: string; runId: string }> {
    return this.withMachineTracking(machineId, () => this.client.sessionSend(machineId, input));
  }

  sessionStop(machineId: string, ptyId: string): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.sessionStop(machineId, ptyId));
  }

  sessionKey(machineId: string, input: { ptyId: string; key: PhoneKeyName }): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.sessionKey(machineId, input));
  }

  launch(
    machineId: string,
    input: RemoteLaunchInput,
  ): Promise<{ ptyId: string; runId: string }> {
    return this.withMachineTracking(machineId, () => this.client.launch(machineId, input));
  }

  diff(machineId: string, query: { kind: "run" | "task" | "copy" | "routine"; id: string }): Promise<RemoteDiffPayload> {
    return this.withMachineTracking(machineId, () => this.client.diff(machineId, query));
  }

  applyCopy(machineId: string, input: { kind: "task" | "copy" | "routine"; id: string; skip?: string[] }): Promise<{ applied: number; conflicts?: string[] }> {
    return this.withMachineTracking(machineId, () => this.client.applyCopy(machineId, input));
  }

  discardCopy(machineId: string, input: { kind: "task" | "copy" | "routine"; id: string }): Promise<{ ok: true }> {
    return this.withMachineTracking(machineId, () => this.client.discardCopy(machineId, input));
  }

  orchestratorGet(machineId: string): Promise<RemoteOrchestratorPayload> {
    return this.withMachineTracking(machineId, () => this.client.orchestratorGet(machineId));
  }

  orchestratorAsk(machineId: string, text: string, images?: string[]): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.orchestratorAsk(machineId, text, images));
  }

  orchestratorRun(machineId: string, turnId: string): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.orchestratorRun(machineId, turnId));
  }

  orchestratorCancel(machineId: string, turnId: string): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.orchestratorCancel(machineId, turnId));
  }

  orchestratorStop(machineId: string): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.orchestratorStop(machineId));
  }

  orchestratorClear(machineId: string): Promise<void> {
    return this.withMachineTracking(machineId, () => this.client.orchestratorClear(machineId));
  }

  async screenOpen(machineId: string, options?: { output?: string; quality?: number }): Promise<{ sessionId: string }> {
    const stored = this.store.get(machineId);
    const { sessionId } = await this.withMachineTracking(machineId, () => this.client.screenOpen(machineId, options));
    const meta: OpenSessionMeta = {
      machineId,
      name: stored?.name ?? machineId,
      url: stored?.url ?? "",
    };
    this.openSessions.set(sessionId, meta);
    this.audit({
      category: "phone",
      action: "remote-screen-open",
      outcome: "ok",
      summary: `Opened remote screen stream to "${meta.name}"${meta.url ? ` (${meta.url})` : ""}.`,
      meta: {
        machineId,
        sessionId,
        ...(options?.output ? { output: options.output } : {}),
      },
    });
    return { sessionId };
  }

  screenClose(sessionId: string): void {
    this.openSessions.delete(sessionId);
    this.client.screenClose(sessionId);
  }

  screenPointer(sessionId: string, buttons: number, x: number, y: number): void {
    this.client.screenPointer(sessionId, buttons, x, y);
  }

  screenKey(sessionId: string, down: boolean, keysym: number): void {
    this.client.screenKey(sessionId, down, keysym);
  }

  screenControl(sessionId: string, control: RemoteScreenControl): void {
    if (control?.type === "power") {
      const meta = this.openSessions.get(sessionId);
      const target = meta?.name ?? sessionId;
      this.audit({
        category: "phone",
        action: "remote-screen-power",
        outcome: "ok",
        summary: `Sent remote ${control.action} ${control.confirm ? "confirmation" : "request"} to "${target}".`,
        meta: {
          action: control.action,
          confirmed: Boolean(control.confirm),
          sessionId,
          ...(meta ? { machineId: meta.machineId } : {}),
        },
      });
    }
    this.client.screenControl(sessionId, control);
  }

  closeAllScreens(reason = "closed"): void {
    this.openSessions.clear();
    this.client.closeAllScreens(1000, reason);
  }

  dispose(): void {
    for (const entry of this.pendingRemovals.values()) {
      clearTimeout(entry.timer);
      entry.removed.purge();
    }
    this.pendingRemovals.clear();
    this.openSessions.clear();
    this.offlineOverrides.clear();
    this.client.dispose();
  }
}
