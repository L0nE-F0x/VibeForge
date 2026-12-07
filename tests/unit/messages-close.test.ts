import { describe, expect, it } from "vitest";
import { setup } from "./fixtures/service-harness.js";

/** The message pump's own parts, reached past `private` to stand in for a store that has shut. */
interface Pump {
  pump(): Promise<void>;
  close(): void;
  pass: () => Promise<void>;
  timer: unknown;
}

describe("the message pump when the service closes", () => {
  const pumpOf = () => (setup().svc as unknown as { messages: Pump }).messages;

  it("lets a pass that was under way end quietly, and starts nothing after", async () => {
    const pump = pumpOf();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A pass that is waiting on something when the store shuts, and then finds it shut.
    pump.pass = async () => {
      await held;
      throw Object.assign(new Error("database is not open"), { code: "ERR_INVALID_STATE" });
    };
    const under = pump.pump();
    pump.close();
    release();
    await expect(under).resolves.toBeUndefined();
    await expect(pump.pump()).resolves.toBeUndefined();
    expect(pump.timer).toBeNull();
  });

  it("still fails loudly when a pass breaks while the service is open", async () => {
    const pump = pumpOf();
    pump.pass = async () => {
      throw new Error("broken");
    };
    await expect(pump.pump()).rejects.toThrow("broken");
    pump.close();
  });
});
