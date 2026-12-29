import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/** Never move the cursor in one session and issue the button press in another. */
export function pointerDisplay(env: NodeJS.ProcessEnv, hyprSocket: string | null): string | null {
  const { WAYLAND_DISPLAY: display, XDG_RUNTIME_DIR: dir } = env;
  if (!hyprSocket || !dir || !path.isAbsolute(dir) || !display || !/^wayland-\d+$/.test(display) || os.endianness() !== "LE") return null;
  try {
    const lock = fs.readFileSync(path.join(path.dirname(hyprSocket), "hyprland.lock"), "utf8");
    const socket = path.join(dir, display);
    return lock.split("\n")[1] === display && fs.statSync(socket).isSocket() ? socket : null;
  } catch {
    return null;
  }
}

export type PointerOp = "click" | "double-click" | "right-click" | "scroll-v" | "scroll-h";

// A private, one-action connection. Only the v1 requests below are needed.
// https://wayland.app/protocols/wlr-virtual-pointer-unstable-v1
const PROTOCOL = "zwlr_virtual_pointer_manager_v1";
const DISPLAY = 1, REGISTRY = 2, LISTED = 3, MANAGER = 4, POINTER = 5, READY = 6, SENT = 7;
const POOL_IDLE_MS = 15_000;
const OP_TIMEOUT_MS = 1_200;

/** Wayland messages consist of a sender, a packed size/opcode and 32-bit words.
 * Strings carry their NUL-inclusive length and are padded to a word boundary. */
function request(id: number, opcode: number, ...args: Array<number | string>): Buffer {
  const size = 8 + args.reduce<number>((sum, arg) => sum + (typeof arg === "number" ? 4 : 4 + Math.ceil((arg.length + 1) / 4) * 4), 0);
  const bytes = Buffer.alloc(size);
  bytes.writeUInt32LE(id);
  bytes.writeUInt32LE((size << 16) | opcode, 4);
  let offset = 8;
  for (const arg of args) {
    if (typeof arg === "number") offset = bytes.writeUInt32LE(arg >>> 0, offset);
    else {
      offset = bytes.writeUInt32LE(arg.length + 1, offset);
      bytes.write(arg, offset, "ascii");
      offset += Math.ceil((arg.length + 1) / 4) * 4;
    }
  }
  return bytes;
}

const DOUBLE_CLICK_GAP_MS = 20;

function singleClickEvents(code: number): Buffer[] {
  const now = Number(process.hrtime.bigint() / 1_000_000n);
  const frame = request(POINTER, 4);
  return [request(POINTER, 2, now, code, 1), frame, request(POINTER, 2, now, code, 0), frame];
}

function events(op: PointerOp, amount: number): Buffer[] {
  const now = Number(process.hrtime.bigint() / 1_000_000n);
  const frame = request(POINTER, 4);
  if (op === "scroll-h" || op === "scroll-v") {
    // Wayland's positive axes are down and right. Value uses 24.8 fixed point.
    // Hyprland normalizes a wheel frame to one tick regardless of its magnitude.
    const step = Math.sign(op === "scroll-v" ? -amount : amount);
    const tick = [request(POINTER, 5, 0), request(POINTER, 7, now, op === "scroll-v" ? 0 : 1, step * 15 * 256, step), frame];
    return Array.from({ length: Math.abs(amount) }, () => tick).flat();
  }
  const code = op === "right-click" ? 0x111 : 0x110; // BTN_RIGHT / BTN_LEFT
  const click = singleClickEvents(code);
  return op === "double-click" ? [...click, ...click] : click;
}

const pauseMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Persistent idle-timed `zwlr_virtual_pointer_manager_v1` connection for one Wayland display.
 * Keeps a single virtual pointer bound across sequential actions to cut ~15-30ms handshake latency
 * per click/scroll while keeping strict fail-closed semantics after cursor positioning.
 */
export class WaylandPointerPool {
  private socket: net.Socket | null = null;
  private bound = false;
  private manager = 0;
  private pending = Buffer.alloc(0);
  private received = 0;
  private nextCbId = 8;
  private waiter: { id: number; resolve: () => void; reject: (err: Error) => void; timer: NodeJS.Timeout } | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly display: string,
    private readonly idleMs = POOL_IDLE_MS,
  ) {}

  private resetIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.closed || !this.socket) return;
    this.idleTimer = setTimeout(() => this.close(), this.idleMs);
    this.idleTimer.unref?.();
  }

  private failSocket(err: Error): void {
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
    this.dropSocket();
  }

  private dropSocket(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const sock = this.socket;
    this.socket = null;
    this.bound = false;
    this.manager = 0;
    this.pending = Buffer.alloc(0);
    this.received = 0;
    if (sock && !sock.destroyed) sock.destroy();
  }

  close(): void {
    this.closed = true;
    this.failSocket(new Error("Hyprland could not confirm pointer input."));
    activePointerPools.delete(this.display);
  }

  private awaitCallback(id: number, timeoutMs = OP_TIMEOUT_MS): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiter?.id === id) this.failSocket(new Error("Hyprland could not confirm pointer input."));
      }, timeoutMs);
      timer.unref?.();
      this.waiter = { id, resolve, reject, timer };
    });
  }

  private handleData(chunk: Buffer): void {
    this.received += chunk.length;
    if (this.received > 256 * 1024) {
      this.failSocket(new Error("Hyprland could not confirm pointer input."));
      return;
    }
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.length >= 8) {
      const size = this.pending.readUInt16LE(6);
      if (size < 8 || size % 4 !== 0) {
        this.failSocket(new Error("Hyprland could not confirm pointer input."));
        return;
      }
      if (size > this.pending.length) break;
      const message = this.pending.subarray(0, size);
      this.pending = this.pending.subarray(size);
      const id = message.readUInt32LE();
      if (message.readUInt16LE(4) !== 0) continue; // delete_id, global_remove
      if (id === DISPLAY) {
        this.failSocket(new Error("Hyprland could not confirm pointer input."));
        return;
      }
      if (id === REGISTRY && size >= 20 + PROTOCOL.length && message.readUInt32LE(12) === PROTOCOL.length + 1 &&
          message.toString("ascii", 16, 16 + PROTOCOL.length) === PROTOCOL) {
        this.manager = message.readUInt32LE(8);
        continue;
      }
      if (this.waiter && id === this.waiter.id && size === 12) {
        const waiter = this.waiter;
        this.waiter = null;
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
  }

  private async ensureBound(): Promise<boolean> {
    if (this.closed) return false;
    if (this.bound && this.socket && !this.socket.destroyed) return true;
    this.dropSocket();
    const sock = net.createConnection(this.display);
    this.socket = sock;
    this.pending = Buffer.alloc(0);
    this.received = 0;
    this.manager = 0;
    sock.on("data", (chunk: Buffer) => this.handleData(chunk));
    sock.on("error", () => this.failSocket(new Error("Hyprland could not confirm pointer input.")));
    sock.on("close", () => {
      if (this.socket === sock) this.failSocket(new Error("Hyprland could not confirm pointer input."));
    });
    try {
      const listed = this.awaitCallback(LISTED);
      sock.write(Buffer.concat([request(DISPLAY, 1, REGISTRY), request(DISPLAY, 0, LISTED)]));
      await listed;
      if (!this.manager || !this.socket || this.socket !== sock || sock.destroyed) {
        this.dropSocket();
        return false;
      }
      const ready = this.awaitCallback(READY);
      sock.write(Buffer.concat([
        request(REGISTRY, 0, this.manager, PROTOCOL, 1, MANAGER),
        request(MANAGER, 0, 0, POINTER),
        request(DISPLAY, 0, READY),
      ]));
      await ready;
      if (!this.socket || this.socket !== sock || sock.destroyed) {
        this.dropSocket();
        return false;
      }
      this.bound = true;
      this.received = 0;
      this.resetIdle();
      return true;
    } catch {
      this.dropSocket();
      return false;
    }
  }

  /** Serialized action on the pooled connection. Returns `false` only before positioning (safe to fall back). */
  async send(
    position: () => Promise<void>,
    checkInput: (() => void) | undefined,
    op: PointerOp,
    amount = 1,
  ): Promise<boolean> {
    const run = this.queue.then(async () => {
      if (!(await this.ensureBound())) return false;
      if (this.idleTimer) {
        clearTimeout(this.idleTimer);
        this.idleTimer = null;
      }
      await position();
      checkInput?.();
      const sock = this.socket;
      if (!sock || sock.destroyed || !this.bound) {
        this.dropSocket();
        throw new Error("Hyprland could not confirm pointer input.");
      }
      const cbId = this.nextCbId++;
      if (this.nextCbId > 0x7fff_0000) this.nextCbId = 8;
      this.received = 0;
      try {
        if (op === "double-click") {
          const firstCb = cbId;
          const secondCb = this.nextCbId++;
          if (this.nextCbId > 0x7fff_0000) this.nextCbId = 8;
          const firstDone = this.awaitCallback(firstCb);
          sock.write(Buffer.concat([...singleClickEvents(0x110), request(DISPLAY, 0, firstCb)]));
          await firstDone;
          await pauseMs(DOUBLE_CLICK_GAP_MS);
          if (sock.destroyed || !this.bound) throw new Error("Hyprland could not confirm pointer input.");
          const secondDone = this.awaitCallback(secondCb);
          sock.write(Buffer.concat([...singleClickEvents(0x110), request(DISPLAY, 0, secondCb)]));
          await secondDone;
        } else {
          const done = this.awaitCallback(cbId);
          sock.write(Buffer.concat([...events(op, amount), request(DISPLAY, 0, cbId)]));
          await done;
        }
      } catch {
        this.dropSocket();
        activePointerPools.delete(this.display);
        throw new Error("Hyprland could not confirm pointer input.");
      }
      this.resetIdle();
      return true;
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

const activePointerPools = new Map<string, WaylandPointerPool>();

/** Closes every active pooled Wayland virtual pointer connection immediately (lock, lockdown, quit). */
export function closeWaylandPointerPools(): void {
  for (const pool of [...activePointerPools.values()]) {
    pool.close();
  }
  activePointerPools.clear();
}

/** Sends a pointer action over a reused per-display Wayland virtual pointer connection. */
export async function tryPooledWaylandPointer(
  display: string,
  position: () => Promise<void>,
  checkInput: (() => void) | undefined,
  op: PointerOp,
  amount = 1,
): Promise<boolean> {
  let pool = activePointerPools.get(display);
  if (!pool) {
    pool = new WaylandPointerPool(display);
    activePointerPools.set(display, pool);
  }
  return pool.send(position, checkInput, op, amount);
}

/** false is safe to fall back from. After positioning, fail closed on any
 * uncertainty about delivery. In particular a lost sync reply must not replay a click. */
export async function tryWaylandPointer(
  display: string,
  position: () => Promise<void>,
  checkInput: (() => void) | undefined,
  op: PointerOp,
  amount = 1,
): Promise<boolean> {
  const socket = net.createConnection(display);
  let manager = 0;
  let phase = LISTED;
  let positioning = false;
  let pending = Buffer.alloc(0);
  let received = 0;
  const timer = setTimeout(() => socket.destroy(), 1200);
  try {
    socket.write(Buffer.concat([request(DISPLAY, 1, REGISTRY), request(DISPLAY, 0, LISTED)]));
    read: for await (const chunk of socket) {
      received += chunk.length;
      if (received > 256 * 1024) break;
      pending = Buffer.concat([pending, chunk]);
      while (pending.length >= 8) {
        const size = pending.readUInt16LE(6);
        if (size < 8 || size % 4 !== 0) break read;
        if (size > pending.length) break;
        const message = pending.subarray(0, size);
        pending = pending.subarray(size);
        const id = message.readUInt32LE();
        if (message.readUInt16LE(4) !== 0) continue; // delete_id, global_remove
        if (id === DISPLAY) break read; // wl_display.error
        if (id === REGISTRY && size >= 20 + PROTOCOL.length && message.readUInt32LE(12) === PROTOCOL.length + 1 &&
            message.toString("ascii", 16, 16 + PROTOCOL.length) === PROTOCOL) {
          manager = message.readUInt32LE(8);
          continue;
        }
        // Only advance on the expected wl_callback.done.
        if (id !== phase || size !== 12) continue;
        if (phase === LISTED) {
          phase = READY;
          if (!manager) return false;
          socket.write(Buffer.concat([
            request(REGISTRY, 0, manager, PROTOCOL, 1, MANAGER),
            request(MANAGER, 0, 0, POINTER), // compositor chooses the seat
            request(DISPLAY, 0, READY),
          ]));
        } else if (phase === READY) {
          positioning = true;
          clearTimeout(timer);
          await position();
          checkInput?.();
          if (socket.destroyed) break read;
          socket.setTimeout(1200, () => socket.destroy());
          phase = SENT;
          if (op === "double-click") {
            socket.write(Buffer.concat(singleClickEvents(0x110)));
            await pauseMs(DOUBLE_CLICK_GAP_MS);
            if (socket.destroyed) break read;
            socket.write(Buffer.concat([...singleClickEvents(0x110), request(DISPLAY, 0, SENT)]));
          } else {
            socket.write(Buffer.concat([...events(op, amount), request(DISPLAY, 0, SENT)]));
          }
        } else return true;
      }
    }
  } catch (error) {
    if (positioning && phase !== SENT) throw error;
  } finally {
    clearTimeout(timer);
    socket.destroy();
  }
  if (positioning) throw new Error("Hyprland could not confirm pointer input.");
  return false;
}
