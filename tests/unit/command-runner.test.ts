import { describe, expect, it } from "vitest";
import { clampCommandTimeout, CommandRunner, trimCommandOutput } from "../../src/core/command-runner.js";

describe("CommandRunner", () => {
  it("runs a command and returns exit code and trimmed output", async () => {
    const runner = new CommandRunner();
    const res = await runner.run({ command: "printf 'hello world\\n'", cwd: process.cwd() }).promise;
    expect(res.status).toBe("done");
    expect(res.code).toBe(0);
    expect(res.output).toBe("hello world");
    expect(res.needsTerminal).toBeFalsy();
  });

  it("trims long output keeping head and tail, and scrubs secrets and ANSI escapes", () => {
    const long = `HEADER\n${"a".repeat(500)}\nTAIL`;
    const trimmed = trimCommandOutput(long, 120, false);
    expect(trimmed).toContain("HEADER");
    expect(trimmed).toContain("TAIL");
    expect(trimmed).toContain("characters omitted");

    const dirty = "\x1b[31msk-ant-api03-1234567890abcdefghijklmnop\x1b[0m";
    const cleaned = trimCommandOutput(dirty, 500, true);
    expect(cleaned).not.toContain("\x1b[");
    expect(cleaned).not.toContain("1234567890abcdef");
  });

  it("clamps timeouts sensibly", () => {
    expect(clampCommandTimeout(undefined, false)).toBe(15_000);
    expect(clampCommandTimeout(0.1, false)).toBe(1_000);
    expect(clampCommandTimeout(9999, false)).toBe(300_000);
    expect(clampCommandTimeout(undefined, true)).toBe(600_000);
  });

  it("stops a long-running command by id", async () => {
    const runner = new CommandRunner();
    const handle = runner.run({ command: "sleep 30", cwd: process.cwd(), timeoutMs: 20_000 });
    expect(runner.list().some((j) => j.id === handle.id)).toBe(true);
    expect(runner.stop(handle.id)).toBe(true);
    const res = await handle.promise;
    expect(res.status).toBe("stopped");
  });

  it("times out hung commands cleanly", async () => {
    const runner = new CommandRunner();
    const res = await runner.run({ command: "sleep 30", cwd: process.cwd(), timeoutMs: 120 }).promise;
    expect(res.status).toBe("timeout");
  });

  it("detects commands waiting for a password or interactive input", async () => {
    const runner = new CommandRunner();
    const res = await runner.run({
      command: "printf 'sudo: a terminal is required to read the password\\n' >&2; exit 1",
      cwd: process.cwd(),
    }).promise;
    expect(res.status).toBe("failed");
    expect(res.needsTerminal).toBe(true);
  });
});
