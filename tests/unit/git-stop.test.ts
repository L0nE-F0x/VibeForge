import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// A git that runs too long is asked to stop first, so it can remove its own index.lock, and is only
// killed if it is still there after a grace period. No real git runs here: spawn is a stand-in.

class FakeGit extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  stdin = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  signals: string[] = [];
  /** Whether it ends when asked politely, as git does on SIGTERM. */
  obeys = true;
  kill(signal: NodeJS.Signals = "SIGTERM"): boolean {
    this.signals.push(signal);
    if (signal === "SIGKILL" || this.obeys) setTimeout(() => this.end(signal), 10);
    return true;
  }
  end(signal: NodeJS.Signals | null, code: number | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.signalCode = signal;
    this.exitCode = code;
    this.emit("exit", code, signal);
    this.emit("close", code, signal);
  }
}

const children: FakeGit[] = [];

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return {
    ...real,
    spawn: vi.fn(() => {
      const child = new FakeGit();
      children.push(child);
      return child;
    }),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  children.splice(0);
});

describe("stopping a git that ran too long", () => {
  it("sends SIGTERM, and nothing more when git stops", async () => {
    const { runGit } = await import("../../src/core/git.js");
    const running = runGit(["fetch"], { timeoutMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await running;
    expect(result.timedOut).toBe(true);
    expect(children[0].signals).toEqual(["SIGTERM"]);
  });

  it("sends SIGKILL after the grace period to a git that doesn't stop", async () => {
    const { GIT_STOP_GRACE_MS, runGit } = await import("../../src/core/git.js");
    const running = runGit(["fetch"], { timeoutMs: 1_000 });
    children[0].obeys = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(GIT_STOP_GRACE_MS - 100);
    expect(children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(200);
    expect(children[0].signals).toEqual(["SIGTERM", "SIGKILL"]);
    const result = await running;
    expect(result.timedOut).toBe(true);
  });

  it("stops a git that says more than asked for the same way", async () => {
    const { runGit } = await import("../../src/core/git.js");
    const running = runGit(["show", "HEAD:big.txt"], { maxBuffer: 8 });
    children[0].stdout.write(Buffer.from("0123456789abcdef"));
    await vi.advanceTimersByTimeAsync(0);
    expect(children[0].signals).toEqual(["SIGTERM"]);
    await vi.advanceTimersByTimeAsync(100);
    const result = await running;
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(8);
  });
});
