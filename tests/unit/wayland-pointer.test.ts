import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { pointerDisplay, tryWaylandPointer } from "../../electron/wayland-pointer.js";
import { tempDir } from "./fixtures/service-harness.js";

// Only a private socket is used here. Decode complete Wayland messages, splitting
// the registry response to exercise the client's incremental reader.
async function compositor(mode: "normal" | "unsupported" | "disconnect" = "normal") {
  const dir = tempDir();
  const display = path.join(dir, "wayland-9");
  const received: Buffer[] = [];
  const server = net.createServer(socket => {
    let data = Buffer.alloc(0);
    socket.on("data", chunk => {
      data = Buffer.concat([data, chunk]);
      while (data.length >= 8) {
        const size = data.readUInt16LE(6);
        if (!size || size > data.length) return;
        const msg = data.subarray(0, size);
        data = data.subarray(size);
        if (msg.readUInt32LE() === 5) received.push(msg);
        if (msg.readUInt32LE() !== 1 || msg.readUInt16LE(4) !== 0) continue;
        const callback = msg.readUInt32LE(8);
        const done = Buffer.from([callback, 0, 0, 0, 0, 0, 12, 0, 42, 0, 0, 0]);
        if (callback === 3 && mode !== "unsupported") {
          const global = Buffer.alloc(52);
          global.writeUInt32LE(2);
          global.writeUInt16LE(52, 6);
          global.writeUInt32LE(30, 8);
          global.writeUInt32LE(32, 12);
          global.write("zwlr_virtual_pointer_manager_v1", 16);
          global.writeUInt32LE(2, 48);
          socket.write(global.subarray(0, 7));
          setImmediate(() => socket.write(Buffer.concat([global.subarray(7), done])));
        } else if (callback === 7 && mode === "disconnect") socket.end();
        else socket.write(done);
      }
    });
  });
  server.listen(display);
  await once(server, "listening");
  return { display, dir, received, close: () => server.close() };
}

it("uses only a Wayland display belonging to the same Hyprland instance", async () => {
  const { dir, display, close } = await compositor();
  try {
    const env = { XDG_RUNTIME_DIR: dir, WAYLAND_DISPLAY: "wayland-9" };
    const socket = path.join(dir, ".socket.sock");
    expect(pointerDisplay(env, socket)).toBeNull();
    fs.writeFileSync(path.join(dir, "hyprland.lock"), "1234\nwayland-9\n");
    expect(pointerDisplay(env, socket)).toBe(display);
    expect(pointerDisplay({ ...env, WAYLAND_DISPLAY: "../wayland-9" }, socket)).toBeNull();
    fs.writeFileSync(path.join(dir, "hyprland.lock"), "1234\nwayland-2\n");
    expect(pointerDisplay(env, socket)).toBeNull();
  } finally {
    close();
  }
});

it("positions before input, sends complete button pairs and preserves each wheel tick", async () => {
  const { display, received, close } = await compositor();
  const order: string[] = [];
  const position = async () => { order.push("position"); };
  const check = () => order.push("grant");
  try {
    for (const op of ["click", "double-click", "right-click", "scroll-v", "scroll-h"] as const) {
      expect(await tryWaylandPointer(display, position, check, op, op === "scroll-v" ? -3 : -1)).toBe(true);
    }
    expect(order).toEqual(Array(5).fill(["position", "grant"]).flat());
    const events = (opcode: number) => received.filter(msg => msg.readUInt16LE(4) === opcode);
    expect(events(2).map(m => [m.readUInt32LE(12), m.readUInt32LE(16)])).toEqual([
      [272, 1], [272, 0], [272, 1], [272, 0], [272, 1], [272, 0], [273, 1], [273, 0],
    ]);
    expect(events(7).map(m => [m.readUInt32LE(12), m.readInt32LE(20)])).toEqual([[0, 1], [0, 1], [0, 1], [1, -1]]);
    expect(events(4)).toHaveLength(12);
  } finally {
    close();
  }
});

it.each(["unsupported", "revoked", "focus", "disconnect"] as const)("permits fallback only before positioning on %s", async mode => {
  const { display, received, close } = await compositor(mode === "unsupported" || mode === "disconnect" ? mode : "normal");
  const position = vi.fn(async () => { if (mode === "focus") throw new Error("Lost focus"); });
  const check = () => { if (mode === "revoked") throw new Error("Revoked"); };
  try {
    const result = tryWaylandPointer(display, position, check, "click");
    if (mode === "unsupported") expect(await result).toBe(false);
    else await expect(result).rejects.toThrow(mode === "revoked" ? "Revoked" : mode === "focus" ? "Lost focus" : "confirm pointer input");
    expect(position).toHaveBeenCalledTimes(mode === "unsupported" ? 0 : 1);
    expect(received).toHaveLength(mode === "disconnect" ? 4 : 0);
  } finally {
    close();
  }
});
