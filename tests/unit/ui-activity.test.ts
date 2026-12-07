import { describe, expect, it } from "vitest";
import { ACTIVITY_EVERY_MS, activityPinger } from "../../src/ui/activity.js";

describe("telling App Lock the person is here", () => {
  it("passes the first thing they do at once, then at most one every few seconds", () => {
    let now = 50_000;
    let sent = 0;
    const ping = activityPinger(() => {
      sent += 1;
    }, () => now);
    ping();
    ping();
    expect(sent).toBe(1);
    now += ACTIVITY_EVERY_MS - 1;
    ping();
    expect(sent).toBe(1);
    now += 1;
    ping();
    expect(sent).toBe(2);
    // Often enough that a five-minute idle lock is never more than a few seconds out.
    expect(ACTIVITY_EVERY_MS).toBeLessThanOrEqual(10_000);
  });
});
