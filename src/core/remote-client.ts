import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import zlib from "node:zlib";
import {
  packScreenOps,
  parseRemotePairInput,
  type PhoneKeyName,
  type RemoteDeskPayload,
  type RemoteDiffPayload,
  type RemoteLaunchInput,
  type RemoteMachine,
  type RemoteMachineState,
  type RemoteOrchestratorPayload,
  type RemoteScreenControl,
  type RemoteScreenEvent,
  type RemoteScreenInfo,
  type RemoteSessionPayload,
} from "../shared/remote.js";
import { SECURITY_ERRORS } from "../shared/security.js";
import {
  OP_COMMIT,
  OP_KEY,
  OP_POINTER,
  OP_RESIZE,
  OP_RGBA,
  POWER_CONFIRM_MS,
  WS_CLOSE_LOCKED,
  WS_CLOSE_SCREEN_OFF,
  WS_CLOSE_UNPAIRED,
} from "./companion-screen.js";
import { defaultRemoteMachineName, type RemoteMachinesStore, type RemovedRemoteMachine, type StoredRemoteMachine } from "./remote-machines.js";
import { connectWebSocket, type WsClientConnection, WsUpgradeError } from "./ws-client.js";

const DEFAULT_READ_TIMEOUT_MS = 15_000;
const DEFAULT_ACTION_TIMEOUT_MS = 60_000;
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;
const TOUCH_SEEN_THROTTLE_MS = 60_000;
const GATEWAY_DOWN_CODES = new Set([502, 503, 504]);

export class RemoteHttpError extends Error {
  readonly status: number;
  readonly offline: boolean;
  readonly unpaired: boolean;
  readonly locked: boolean;
  readonly working: boolean;

  constructor(
    message: string,
    opts: { status?: number; offline?: boolean; unpaired?: boolean; locked?: boolean; working?: boolean } = {},
  ) {
    super(message);
    this.name = "RemoteHttpError";
    this.status = opts.status ?? 0;
    this.offline = Boolean(opts.offline);
    this.unpaired = Boolean(opts.unpaired);
    this.locked = Boolean(opts.locked);
    this.working = Boolean(opts.working);
  }
}

export interface RemoteClientOptions {
  store: RemoteMachinesStore;
  /** Local VibeForge version (e.g. `"3.25.0"`) sent in `User-Agent`. */
  version?: string | (() => string);
  /** Local computer name (defaults to `os.hostname()`) sent in `User-Agent`. */
  localMachineName?: string | (() => string);
  /** Preferred language code for localized remote error sentences (`Accept-Language`). */
  language?: () => string;
  /** Blocks all outbound remote HTTP & WebSocket traffic when Strict Offline Mode is enabled. */
  isStrictOffline?: () => boolean;
  /** Push listener for live `"remote-screen"` frames and status events. */
  onScreenEvent?: (event: RemoteScreenEvent) => void;
  /** Push listener notified when machine list or probed runtime status changes (`"remote"` topic). */
  onChange?: () => void;
  timeoutMs?: number;
  actionTimeoutMs?: number;
  now?: () => Date;
}

interface MachineRuntimeState {
  state: RemoteMachineState;
  workingCount: number;
  waitingCount: number;
  readOnly: boolean;
  screenAvailable: boolean;
  version: string;
  error: string | null;
}

interface ActiveScreenSession {
  sessionId: string;
  machineId: string;
  ws: WsClientConnection;
  pendingOps: Uint8Array[];
  lastErrorCode?: string;
  lastErrorMessage?: string;
  closed: boolean;
}

function countDeskSessions(desk: RemoteDeskPayload): { workingCount: number; waitingCount: number; state: RemoteMachineState } {
  let workingCount = 0;
  let waitingCount = 0;
  for (const ws of desk.workspaces ?? []) {
    for (const session of ws.sessions ?? []) {
      if (session.state === "working") workingCount += 1;
      else if (session.state === "waiting") waitingCount += 1;
    }
  }
  const state: RemoteMachineState = workingCount > 0 ? "working" : waitingCount > 0 ? "waiting" : "idle";
  return { workingCount, waitingCount, state };
}

function toScreenInfo(raw: Record<string, unknown>): RemoteScreenInfo {
  return {
    available: Boolean(raw.available),
    ...(typeof raw.reason === "string" ? { reason: raw.reason as RemoteScreenInfo["reason"] } : {}),
    ...(typeof raw.installHint === "string" ? { installHint: raw.installHint } : {}),
    ...(typeof raw.compositor === "string" ? { compositor: raw.compositor } : {}),
    monitors: Array.isArray(raw.monitors) ? (raw.monitors as RemoteScreenInfo["monitors"]) : [],
    activeMonitor: typeof raw.activeMonitor === "string" ? raw.activeMonitor : "",
    workspaces: Array.isArray(raw.workspaces) ? (raw.workspaces as RemoteScreenInfo["workspaces"]) : [],
    activeWorkspace: typeof raw.activeWorkspace === "number" ? raw.activeWorkspace : null,
    canSwitchWorkspace: Boolean(raw.canSwitchWorkspace),
    canFocusApp: Boolean(raw.canFocusApp),
    canPower: Boolean(raw.canPower),
    readOnly: Boolean(raw.readOnly),
  };
}

function wsUrlFor(baseUrl: string, ticket: string): string {
  const wsBase = baseUrl.replace(/^http/i, "ws").replace(/\/$/, "");
  return `${wsBase}/api/screen/ws?ticket=${encodeURIComponent(ticket)}`;
}

export class RemoteClient {
  private readonly store: RemoteMachinesStore;
  private readonly runtime = new Map<string, MachineRuntimeState>();
  private readonly etags = new Map<string, { etag: string; body: unknown }>();
  private readonly screens = new Map<string, ActiveScreenSession>();
  private readonly lastTouchedAt = new Map<string, number>();
  private readonly readTimeoutMs: number;
  private readonly actionTimeoutMs: number;
  private readonly now: () => Date;

  constructor(private readonly opts: RemoteClientOptions) {
    this.store = opts.store;
    this.readTimeoutMs = opts.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
    this.actionTimeoutMs = opts.actionTimeoutMs ?? DEFAULT_ACTION_TIMEOUT_MS;
    this.now = opts.now ?? (() => new Date());
  }

  userAgent(): string {
    const rawVer = typeof this.opts.version === "function" ? this.opts.version() : (this.opts.version ?? "0.0.0");
    const ver = rawVer.trim().replace(/\s+/g, "") || "0.0.0";
    const rawHost =
      typeof this.opts.localMachineName === "function"
        ? this.opts.localMachineName()
        : (this.opts.localMachineName ?? os.hostname());
    const host = rawHost.replace(/[()\r\n]/g, "").trim().slice(0, 30);
    return host ? `VibeForgeDesktop/${ver} (${host})` : `VibeForgeDesktop/${ver}`;
  }

  private assertOnline(): void {
    if (this.opts.isStrictOffline?.()) {
      this.closeAllScreens(1000, SECURITY_ERRORS.offlineBlocked);
      throw new Error(SECURITY_ERRORS.offlineBlocked);
    }
  }

  private buildMachineView(stored: StoredRemoteMachine): RemoteMachine {
    const strictOffline = Boolean(this.opts.isStrictOffline?.());
    const hasKey = Boolean(this.store.getKey(stored.id));
    const cached = this.runtime.get(stored.id);
    if (strictOffline) {
      return {
        id: stored.id,
        name: stored.name,
        url: stored.url,
        syncDeviceId: stored.syncDeviceId,
        addedAt: stored.addedAt,
        lastSeenAt: stored.lastSeenAt,
        state: "offline",
        workingCount: 0,
        waitingCount: 0,
        readOnly: cached?.readOnly ?? false,
        screenAvailable: false,
        version: cached?.version ?? "",
        error: SECURITY_ERRORS.offlineBlocked,
      };
    }
    const defaultState: RemoteMachineState = hasKey ? "offline" : "unpaired";
    return {
      id: stored.id,
      name: stored.name,
      url: stored.url,
      syncDeviceId: stored.syncDeviceId,
      addedAt: stored.addedAt,
      lastSeenAt: stored.lastSeenAt,
      state: cached ? cached.state : defaultState,
      workingCount: cached?.workingCount ?? 0,
      waitingCount: cached?.waitingCount ?? 0,
      readOnly: cached?.readOnly ?? false,
      screenAvailable: cached?.screenAvailable ?? false,
      version: cached?.version ?? "",
      error: cached?.error ?? null,
    };
  }

  private setRuntime(machineId: string, next: Partial<MachineRuntimeState> & Pick<MachineRuntimeState, "state">): void {
    const prev = this.runtime.get(machineId);
    const merged: MachineRuntimeState = {
      state: next.state,
      workingCount: next.workingCount ?? prev?.workingCount ?? 0,
      waitingCount: next.waitingCount ?? prev?.waitingCount ?? 0,
      readOnly: next.readOnly ?? prev?.readOnly ?? false,
      screenAvailable: next.screenAvailable ?? prev?.screenAvailable ?? false,
      version: next.version ?? prev?.version ?? "",
      error: next.error !== undefined ? next.error : (prev?.error ?? null),
    };
    const changed =
      !prev ||
      prev.state !== merged.state ||
      prev.workingCount !== merged.workingCount ||
      prev.waitingCount !== merged.waitingCount ||
      prev.readOnly !== merged.readOnly ||
      prev.screenAvailable !== merged.screenAvailable ||
      prev.version !== merged.version ||
      prev.error !== merged.error;
    this.runtime.set(machineId, merged);
    if (changed) this.opts.onChange?.();
  }

  private clearMachineCache(machineId: string): void {
    this.runtime.delete(machineId);
    for (const key of [...this.etags.keys()]) {
      if (key.startsWith(`${machineId}:`)) this.etags.delete(key);
    }
  }

  list(): RemoteMachine[] {
    return this.store.list().map((m) => this.buildMachineView(m));
  }

  async probe(machineId?: string): Promise<RemoteMachine[]> {
    if (this.opts.isStrictOffline?.()) {
      this.closeAllScreens(1000, SECURITY_ERRORS.offlineBlocked);
      return this.list();
    }
    const all = this.store.list();
    const targets = machineId ? all.filter((m) => m.id === machineId) : all;
    await Promise.all(targets.map((m) => this.probeOne(m)));
    return this.list();
  }

  private async probeOne(stored: StoredRemoteMachine): Promise<RemoteMachine> {
    const key = this.store.getKey(stored.id);
    if (!key) {
      this.setRuntime(stored.id, {
        state: "unpaired",
        workingCount: 0,
        waitingCount: 0,
        screenAvailable: false,
        error: null,
      });
      return this.buildMachineView(stored);
    }
    try {
      const [desk, screen] = await Promise.all([
        this.requestJson<RemoteDeskPayload>({
          machineId: stored.id,
          baseUrl: stored.url,
          key,
          method: "GET",
          path: "/api/desk",
          timeoutMs: this.readTimeoutMs,
        }),
        this.requestJson<RemoteScreenInfo>({
          machineId: stored.id,
          baseUrl: stored.url,
          key,
          method: "GET",
          path: "/api/screen",
          timeoutMs: this.readTimeoutMs,
        }).catch(() => null),
      ]);
      const counts = countDeskSessions(desk);
      const nowMs = this.now().getTime();
      const prevTouch = this.lastTouchedAt.get(stored.id) ?? 0;
      const shouldTouch = !stored.lastSeenAt || nowMs - prevTouch >= TOUCH_SEEN_THROTTLE_MS;
      const updated = shouldTouch
        ? (this.store.touchSeen(stored.id, { lastSeenAt: new Date(nowMs).toISOString() }) ?? stored)
        : stored;
      if (shouldTouch) this.lastTouchedAt.set(stored.id, nowMs);
      this.setRuntime(stored.id, {
        state: counts.state,
        workingCount: counts.workingCount,
        waitingCount: counts.waitingCount,
        readOnly: Boolean(desk.readOnly),
        screenAvailable: Boolean(screen?.available ?? desk.screen),
        version: typeof desk.version === "string" ? desk.version : "",
        error: null,
      });
      return this.buildMachineView(updated);
    } catch (err) {
      if (err instanceof RemoteHttpError && err.unpaired) {
        this.setRuntime(stored.id, { state: "unpaired", workingCount: 0, waitingCount: 0, screenAvailable: false, error: err.message });
      } else if (err instanceof RemoteHttpError && err.locked) {
        this.setRuntime(stored.id, { state: "locked", workingCount: 0, waitingCount: 0, screenAvailable: false, error: err.message });
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.setRuntime(stored.id, { state: "offline", workingCount: 0, waitingCount: 0, screenAvailable: false, error: message });
      }
      return this.buildMachineView(this.store.get(stored.id) ?? stored);
    }
  }

  async pair(input: { address: string; code?: string; name?: string; syncDeviceId?: string | null }): Promise<RemoteMachine> {
    this.assertOnline();
    const parsed = parseRemotePairInput(input.address, input.code);
    if (!parsed) {
      throw new Error("Enter a valid Tailscale Serve (.ts.net) address and pairing code.");
    }
    const res = await this.requestJson<{ ok?: boolean; computer?: string; key?: string }>({
      baseUrl: parsed.url,
      method: "POST",
      path: "/api/pair",
      body: { token: parsed.code },
      timeoutMs: this.readTimeoutMs,
    });
    const bearerKey = typeof res.key === "string" && /^vfd_[0-9a-f]{48}$/.test(res.key) ? res.key : parsed.code;
    const explicitName = input.name?.trim().slice(0, 80) ?? "";
    const remoteComputerName = typeof res.computer === "string" ? res.computer.trim().slice(0, 80) : "";
    const chosenName = explicitName || remoteComputerName || defaultRemoteMachineName(parsed.url);

    const existing = this.store.findByUrl(parsed.url);
    if (existing) this.clearMachineCache(existing.id);

    const saved = this.store.upsert({
      url: parsed.url,
      name: chosenName,
      key: bearerKey,
      syncDeviceId: input.syncDeviceId,
      lastSeenAt: this.now().toISOString(),
    });
    const probed = await this.probeOne(saved);
    this.opts.onChange?.();
    return probed;
  }

  rename(machineId: string, name: string): RemoteMachine {
    const updated = this.store.rename(machineId, name);
    this.opts.onChange?.();
    return this.buildMachineView(updated);
  }

  remove(machineId: string): RemovedRemoteMachine {
    this.closeMachineScreens(machineId, 1000, "Machine removed");
    const prevRuntime = this.runtime.get(machineId);
    this.clearMachineCache(machineId);
    const removed = this.store.remove(machineId);
    this.opts.onChange?.();
    return {
      machine: removed.machine,
      restore: () => {
        const restored = removed.restore();
        if (restored && prevRuntime) this.runtime.set(restored.id, prevRuntime);
        this.opts.onChange?.();
        return restored;
      },
      purge: () => removed.purge(),
    };
  }

  private requireMachineAndKey(machineId: string): { machine: StoredRemoteMachine; key: string } {
    this.assertOnline();
    const machine = this.store.get(machineId);
    if (!machine) throw new Error("That remote machine no longer exists.");
    const key = this.store.getKey(machineId);
    if (!key) {
      this.setRuntime(machineId, { state: "unpaired", workingCount: 0, waitingCount: 0, screenAvailable: false, error: "Pairing required." });
      throw new RemoteHttpError("Pairing required.", { status: 401, unpaired: true });
    }
    return { machine, key };
  }

  async desk(machineId: string): Promise<RemoteDeskPayload> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    const payload = await this.requestJson<RemoteDeskPayload>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "GET",
      path: "/api/desk",
      timeoutMs: this.readTimeoutMs,
    });
    const counts = countDeskSessions(payload);
    this.store.touchSeen(machine.id, { lastSeenAt: this.now().toISOString() });
    this.setRuntime(machine.id, {
      state: counts.state,
      workingCount: counts.workingCount,
      waitingCount: counts.waitingCount,
      readOnly: Boolean(payload.readOnly),
      version: typeof payload.version === "string" ? payload.version : "",
      error: null,
    });
    return payload;
  }

  async session(machineId: string, query: { ptyId: string; runId: string }): Promise<RemoteSessionPayload> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    const qs = `ptyId=${encodeURIComponent(query.ptyId)}&runId=${encodeURIComponent(query.runId)}`;
    return this.requestJson<RemoteSessionPayload>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "GET",
      path: `/api/session?${qs}`,
      timeoutMs: this.readTimeoutMs,
    });
  }

  async sessionSend(
    machineId: string,
    input: { ptyId: string; runId: string; text: string; force?: boolean },
  ): Promise<{ working: true } | { working: false; ptyId: string; runId: string }> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    try {
      const res = await this.requestJson<{ ptyId: string; runId: string }>({
        machineId: machine.id,
        baseUrl: machine.url,
        key,
        method: "POST",
        path: "/api/send",
        body: { ptyId: input.ptyId, runId: input.runId, text: input.text, force: Boolean(input.force) },
        timeoutMs: this.actionTimeoutMs,
      });
      return { working: false, ptyId: res.ptyId, runId: res.runId };
    } catch (err) {
      if (err instanceof RemoteHttpError && err.status === 409 && err.working) {
        return { working: true };
      }
      throw err;
    }
  }

  async sessionStop(machineId: string, ptyId: string): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/stop",
      body: { ptyId },
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async sessionKey(machineId: string, input: { ptyId: string; key: PhoneKeyName }): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/key",
      body: { ptyId: input.ptyId, key: input.key },
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async launch(
    machineId: string,
    input: RemoteLaunchInput,
  ): Promise<{ ptyId: string; runId: string }> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    return this.requestJson<{ ptyId: string; runId: string }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/launch",
      body: {
        workspaceId: input.workspaceId,
        agentId: input.agentId,
        engineId: input.engineId,
        prompt: input.prompt,
        ...(input.model ? { model: input.model } : {}),
        ...(input.effort ? { effort: input.effort } : {}),
        ...(input.cliMode ? { cliMode: input.cliMode } : {}),
        ...(input.copy ? { copy: true } : {}),
        ...(input.autoReply ? { autoReply: true } : {}),
        ...(input.swarm ? { swarm: true } : {}),
      },
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async diff(machineId: string, query: { kind: "run" | "task" | "copy" | "routine"; id: string }): Promise<RemoteDiffPayload> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    const qs = new URLSearchParams({ kind: query.kind, id: query.id }).toString();
    return this.requestJson<RemoteDiffPayload>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "GET",
      path: `/api/diff?${qs}`,
      timeoutMs: this.readTimeoutMs,
    });
  }

  async applyCopy(machineId: string, input: { kind: "task" | "copy" | "routine"; id: string; skip?: string[] }): Promise<{ applied: number; conflicts?: string[] }> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    return this.requestJson<{ applied: number; conflicts?: string[] }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/copy/apply",
      body: input,
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async discardCopy(machineId: string, input: { kind: "task" | "copy" | "routine"; id: string }): Promise<{ ok: true }> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    return this.requestJson<{ ok: true }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/copy/discard",
      body: input,
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async orchestratorGet(machineId: string): Promise<RemoteOrchestratorPayload> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    return this.requestJson<RemoteOrchestratorPayload>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "GET",
      path: "/api/orchestrator",
      timeoutMs: this.readTimeoutMs,
    });
  }

  async orchestratorAsk(machineId: string, text: string, images?: string[]): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/orchestrator/ask",
      body: { text, ...(images && images.length > 0 ? { images } : {}) },
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async orchestratorRun(machineId: string, turnId: string): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/orchestrator/go",
      body: { turnId },
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async orchestratorCancel(machineId: string, turnId: string): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/orchestrator/cancel",
      body: { turnId },
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async orchestratorStop(machineId: string): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/orchestrator/stop",
      body: {},
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async orchestratorClear(machineId: string): Promise<void> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    await this.requestJson<{ ok: boolean }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/orchestrator/new",
      body: {},
      timeoutMs: this.actionTimeoutMs,
    });
  }

  async screenOpen(machineId: string, options?: { output?: string; quality?: number }): Promise<{ sessionId: string }> {
    const { machine, key } = this.requireMachineAndKey(machineId);
    const ticketRes = await this.requestJson<RemoteScreenInfo & { ticket?: string }>({
      machineId: machine.id,
      baseUrl: machine.url,
      key,
      method: "POST",
      path: "/api/screen/ticket",
      body: {
        ...(options?.output ? { output: options.output } : {}),
        ...(options?.quality !== undefined ? { quality: options.quality } : {}),
      },
      timeoutMs: this.readTimeoutMs,
    });

    const cur = this.runtime.get(machine.id);
    this.setRuntime(machine.id, {
      state: cur?.state ?? "idle",
      readOnly: Boolean(ticketRes.readOnly),
      screenAvailable: Boolean(ticketRes.available),
    });

    if (!ticketRes.available || !ticketRes.ticket) {
      const reason =
        ticketRes.reason === "off"
          ? "Remote screen is turned off on that machine."
          : ticketRes.installHint
            ? `Remote screen is unavailable (${ticketRes.reason ?? "unavailable"}): ${ticketRes.installHint}`
            : "Remote screen is unavailable on that machine.";
      throw new Error(reason);
    }

    const sessionId = randomUUID();
    const session: ActiveScreenSession = {
      sessionId,
      machineId: machine.id,
      ws: null as unknown as WsClientConnection,
      pendingOps: [],
      closed: false,
    };

    const lang = this.opts.language?.();
    let ws: WsClientConnection;
    try {
      ws = await connectWebSocket(wsUrlFor(machine.url, ticketRes.ticket), {
        headers: {
          "User-Agent": this.userAgent(),
          ...(lang && lang !== "system" ? { "Accept-Language": lang } : {}),
        },
        timeoutMs: this.readTimeoutMs,
        handlers: {
          onBinary: (buf) => this.handleScreenBinary(session, buf),
          onText: (raw) => this.handleScreenText(session, raw),
          onClose: (code, reason) => this.handleScreenClose(session, code, reason),
          onError: () => {
            /* onClose reports final close event */
          },
        },
      });
    } catch (err) {
      if (err instanceof WsUpgradeError) {
        if (err.status === 423) {
          this.setRuntime(machine.id, { state: "locked", workingCount: 0, waitingCount: 0, screenAvailable: false, error: err.message });
        } else if (err.status === 401) {
          this.setRuntime(machine.id, { state: "unpaired", workingCount: 0, waitingCount: 0, screenAvailable: false, error: err.message });
        }
      }
      throw err;
    }

    session.ws = ws;
    this.screens.set(sessionId, session);
    return { sessionId };
  }

  private handleScreenBinary(session: ActiveScreenSession, buf: Buffer): void {
    if (session.closed || buf.length === 0) return;
    const op = buf[0];
    if (op >= OP_RESIZE && op <= OP_RGBA) {
      session.pendingOps.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      return;
    }
    if (op === OP_COMMIT) {
      const packed = packScreenOps(session.pendingOps);
      session.pendingOps = [];
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "frame",
        data: packed,
      });
    }
  }

  private handleScreenText(session: ActiveScreenSession, raw: string): void {
    if (session.closed) return;
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "info") {
      const info = toScreenInfo(msg);
      const cur = this.runtime.get(session.machineId);
      this.setRuntime(session.machineId, {
        state: cur?.state ?? "idle",
        readOnly: info.readOnly,
        screenAvailable: info.available,
      });
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "info",
        info,
      });
      return;
    }
    if (type === "clipboard" && typeof msg.text === "string") {
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "clipboard",
        text: msg.text,
      });
      return;
    }
    if (type === "notice" && typeof msg.code === "string") {
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "notice",
        code: msg.code,
        ...(typeof msg.monitor === "string" ? { monitor: msg.monitor } : {}),
        ...(typeof msg.message === "string" ? { message: msg.message } : {}),
      });
      return;
    }
    if (type === "power-confirm" && (msg.action === "lock" || msg.action === "shutdown") && typeof msg.token === "string") {
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "power-confirm",
        action: msg.action,
        token: msg.token,
        expiresInMs: typeof msg.expiresInMs === "number" && Number.isFinite(msg.expiresInMs) ? msg.expiresInMs : POWER_CONFIRM_MS,
      });
      return;
    }
    if (type === "power-result" && (msg.action === "lock" || msg.action === "shutdown")) {
      const ok = Boolean(msg.ok);
      const errorText = !ok
        ? typeof msg.error === "string" && msg.error
          ? msg.error
          : typeof msg.message === "string" && msg.message
            ? msg.message
            : typeof msg.code === "string" && msg.code
              ? msg.code
              : undefined
        : undefined;
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "power-result",
        action: msg.action,
        ok,
        ...(errorText ? { error: errorText } : {}),
      });
      return;
    }
    if (type === "error") {
      const code = typeof msg.code === "string" && msg.code ? msg.code : undefined;
      const message = typeof msg.message === "string" && msg.message ? msg.message : undefined;
      session.lastErrorCode = code;
      session.lastErrorMessage = message;
      this.opts.onScreenEvent?.({
        sessionId: session.sessionId,
        machineId: session.machineId,
        kind: "notice",
        code: code ?? "error",
        ...(message ? { message } : {}),
      });
    }
  }

  private handleScreenClose(session: ActiveScreenSession, code: number, reason: string): void {
    if (session.closed) return;
    session.closed = true;
    session.pendingOps = [];
    this.screens.delete(session.sessionId);

    const errorCode =
      session.lastErrorCode ??
      (code === WS_CLOSE_LOCKED
        ? "locked"
        : code === WS_CLOSE_SCREEN_OFF
          ? "off"
          : code === WS_CLOSE_UNPAIRED
            ? "unpaired"
            : undefined);

    const finalReason = reason || session.lastErrorMessage || "";
    if (code === WS_CLOSE_LOCKED) {
      this.setRuntime(session.machineId, { state: "locked", workingCount: 0, waitingCount: 0, screenAvailable: false, error: finalReason || null });
    } else if (code === WS_CLOSE_UNPAIRED) {
      this.setRuntime(session.machineId, { state: "unpaired", workingCount: 0, waitingCount: 0, screenAvailable: false, error: finalReason || null });
    } else if (code === WS_CLOSE_SCREEN_OFF) {
      const cur = this.runtime.get(session.machineId);
      this.setRuntime(session.machineId, { state: cur?.state ?? "idle", screenAvailable: false });
    }

    this.opts.onScreenEvent?.({
      sessionId: session.sessionId,
      machineId: session.machineId,
      kind: "closed",
      code,
      reason: finalReason,
      ...(errorCode ? { errorCode } : {}),
    });
  }

  screenClose(sessionId: string): void {
    const session = this.screens.get(sessionId);
    if (!session || session.closed) return;
    session.closed = true;
    session.pendingOps = [];
    this.screens.delete(sessionId);
    session.ws.close(1000, "closed");
  }

  screenPointer(sessionId: string, buttons: number, x: number, y: number): void {
    const session = this.screens.get(sessionId);
    if (!session || session.closed || !session.ws.isOpen) return;
    const cx = Number.isFinite(x) ? Math.max(0, Math.min(0xffff, Math.round(x))) : 0;
    const cy = Number.isFinite(y) ? Math.max(0, Math.min(0xffff, Math.round(y))) : 0;
    const frame = Buffer.allocUnsafe(6);
    frame[0] = OP_POINTER;
    frame[1] = buttons & 0xff;
    frame.writeUInt16BE(cx, 2);
    frame.writeUInt16BE(cy, 4);
    session.ws.sendBinary(frame);
  }

  screenKey(sessionId: string, down: boolean, keysym: number): void {
    const session = this.screens.get(sessionId);
    if (!session || session.closed || !session.ws.isOpen) return;
    const frame = Buffer.allocUnsafe(6);
    frame[0] = OP_KEY;
    frame[1] = down ? 1 : 0;
    frame.writeUInt32BE(keysym >>> 0, 2);
    session.ws.sendBinary(frame);
  }

  screenControl(sessionId: string, control: RemoteScreenControl): void {
    const session = this.screens.get(sessionId);
    if (!session || session.closed || !session.ws.isOpen) return;
    switch (control.type) {
      case "quality":
        session.ws.sendJson({ type: "quality", level: Math.max(0, Math.min(9, Math.round(control.quality))) });
        break;
      case "refresh":
        session.ws.sendJson({ type: "refresh" });
        break;
      case "monitor":
        session.ws.sendJson({ type: "monitor", name: control.output });
        break;
      case "workspace":
        session.ws.sendJson({ type: "workspace", id: control.id });
        break;
      case "clipboard":
        session.ws.sendJson({ type: "clipboard", text: control.text });
        break;
      case "focus-vibeforge":
        session.ws.sendJson({ type: "focus-vibeforge" });
        break;
      case "power":
        session.ws.sendJson({
          type: "power",
          action: control.action,
          ...(control.confirm ? { confirm: control.confirm } : {}),
        });
        break;
    }
  }

  closeMachineScreens(machineId: string, code = 1000, reason = ""): void {
    for (const session of [...this.screens.values()]) {
      if (session.machineId === machineId) {
        session.ws.close(code, reason);
        this.handleScreenClose(session, code, reason);
      }
    }
  }

  closeAllScreens(code = 1000, reason = ""): void {
    for (const session of [...this.screens.values()]) {
      session.ws.close(code, reason);
      this.handleScreenClose(session, code, reason);
    }
  }

  dispose(): void {
    this.closeAllScreens(1000, "disposed");
    this.etags.clear();
    this.runtime.clear();
  }

  private requestJson<T>(opts: {
    machineId?: string;
    baseUrl: string;
    key?: string;
    method: "GET" | "POST";
    path: string;
    body?: unknown;
    timeoutMs: number;
  }): Promise<T> {
    return new Promise((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(opts.path, `${opts.baseUrl.replace(/\/$/, "")}/`);
      } catch {
        reject(new RemoteHttpError("Invalid remote URL.", { offline: true }));
        return;
      }

      const isHttps = parsed.protocol === "https:";
      const transport = isHttps ? https : http;
      const payload = opts.body !== undefined ? Buffer.from(JSON.stringify(opts.body), "utf8") : null;
      const cacheKey = opts.machineId && opts.key && opts.method === "GET" ? `${opts.machineId}:${opts.key}:${opts.path}` : null;
      const cached = cacheKey ? this.etags.get(cacheKey) : undefined;
      const lang = this.opts.language?.();

      const headers: Record<string, string | number> = {
        Host: parsed.host,
        "User-Agent": this.userAgent(),
        Accept: "application/json",
        "Accept-Encoding": "gzip",
        ...(lang && lang !== "system" ? { "Accept-Language": lang } : {}),
        ...(opts.key ? { Authorization: `Bearer ${opts.key}` } : {}),
        ...(cached ? { "If-None-Match": cached.etag } : {}),
        ...(payload ? { "Content-Type": "application/json; charset=utf-8", "Content-Length": payload.length } : {}),
      };

      let settled = false;
      const fail = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const req = transport.request(
        {
          protocol: parsed.protocol,
          hostname: parsed.hostname.replace(/^\[|\]$/g, ""),
          port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
          path: `${parsed.pathname}${parsed.search}`,
          method: opts.method,
          headers,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status === 304 && cached) {
            res.resume();
            settled = true;
            clearTimeout(timer);
            resolve(cached.body as T);
            return;
          }

          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            bytes += buf.length;
            if (bytes > MAX_JSON_RESPONSE_BYTES) {
              req.destroy();
              fail(new RemoteHttpError("Remote response exceeded maximum size.", { status: 413 }));
              return;
            }
            chunks.push(buf);
          });
          res.on("error", (err) => fail(new RemoteHttpError(err.message || "Network error.", { offline: true })));
          res.on("end", () => {
            if (settled) return;
            clearTimeout(timer);
            settled = true;

            const finish = (rawBuf: Buffer) => {
              const text = rawBuf.toString("utf8");
              let json: unknown = {};
              let isJson = true;
              if (text.trim()) {
                try {
                  json = JSON.parse(text);
                } catch {
                  isJson = false;
                }
              }

              if (status >= 200 && status < 300) {
                if (!isJson) {
                  reject(new RemoteHttpError("Remote machine returned non-JSON response.", { status, offline: true }));
                  return;
                }
                const etag = typeof res.headers.etag === "string" ? res.headers.etag : "";
                if (cacheKey && etag) {
                  this.etags.set(cacheKey, { etag, body: json });
                  if (this.etags.size > 256) {
                    const first = this.etags.keys().next().value;
                    if (first) this.etags.delete(first);
                  }
                }
                resolve(json as T);
                return;
              }

              if (!isJson || GATEWAY_DOWN_CODES.has(status)) {
                reject(new RemoteHttpError("Remote machine is offline.", { status, offline: true }));
                return;
              }

              const errObj = json && typeof json === "object" ? (json as { error?: unknown; working?: unknown }) : {};
              const errMsg =
                typeof errObj.error === "string" && errObj.error.trim()
                  ? errObj.error.trim()
                  : `Remote request failed (${status}).`;

              if (status === 401 && opts.path !== "/api/pair") {
                if (opts.machineId) {
                  this.setRuntime(opts.machineId, {
                    state: "unpaired",
                    workingCount: 0,
                    waitingCount: 0,
                    screenAvailable: false,
                    error: errMsg,
                  });
                }
                reject(new RemoteHttpError(errMsg, { status, unpaired: true }));
                return;
              }
              if (status === 423) {
                if (opts.machineId) {
                  this.setRuntime(opts.machineId, {
                    state: "locked",
                    workingCount: 0,
                    waitingCount: 0,
                    screenAvailable: false,
                    error: errMsg,
                  });
                }
                reject(new RemoteHttpError(errMsg, { status, locked: true }));
                return;
              }

              reject(new RemoteHttpError(errMsg, { status, working: errObj.working === true }));
            };

            const combined = Buffer.concat(chunks);
            const encoding = String(res.headers["content-encoding"] ?? "").toLowerCase();
            if (encoding === "gzip" && combined.length > 0) {
              zlib.gunzip(combined, { maxOutputLength: MAX_JSON_RESPONSE_BYTES }, (err, unpacked) => {
                if (err || !unpacked) {
                  reject(new RemoteHttpError("Invalid compressed response from remote machine.", { status, offline: true }));
                  return;
                }
                finish(unpacked);
              });
              return;
            }
            finish(combined);
          });
        },
      );

      const timer = setTimeout(() => {
        req.destroy();
        fail(new RemoteHttpError("Remote machine timed out.", { offline: true }));
      }, opts.timeoutMs);
      timer.unref();

      req.on("error", (err) => {
        fail(new RemoteHttpError(err.message || "Could not reach remote machine.", { offline: true }));
      });

      if (payload) req.write(payload);
      req.end();
    });
  }
}
