import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { normalizeRun } from "../../src/core/runs.js";
import { previewRunRestore, restoreRunFiles, takeEndSnapshot, takeStartSnapshot } from "../../src/core/snapshots.js";
import type { RunMeta } from "../../src/core/types.js";

// "Put files back" writes each file whole or not at all: a full disk part-way leaves the file as
// it was and lists it, never half of the old version.

const made: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
}

describe("putting files back from a run's snapshot", () => {
  it("leaves a file whole when its write stops part-way, and lists it", async () => {
    const repo = tempDir("vf-atomic-repo-");
    git(repo, "init", "-q", "-b", "main");
    const before = "before the run\n".repeat(200);
    fs.writeFileSync(path.join(repo, "a.txt"), before);
    fs.writeFileSync(path.join(repo, "b.txt"), "b before\n");
    fs.writeFileSync(path.join(repo, "run.sh"), "echo hi\n", { mode: 0o755 });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    const runDir = tempDir("vf-atomic-run-");
    const meta: RunMeta = normalizeRun({ id: "run-atomic", origin: "code", title: "Run", cwd: repo, dir: runDir, status: "exited", startedAt: "2026-12-20T10:00:00Z", endedAt: "2026-12-20T10:01:00Z", engine: "claude" })!;
    await takeStartSnapshot({ cwd: repo, runId: meta.id, runDir });
    const after = "what the run wrote\n".repeat(200);
    fs.writeFileSync(path.join(repo, "a.txt"), after);
    fs.writeFileSync(path.join(repo, "b.txt"), "b after\n");
    fs.writeFileSync(path.join(repo, "run.sh"), "echo changed\n");
    await takeEndSnapshot({ cwd: repo, runId: meta.id, runDir });
    const preview = await previewRunRestore(meta, tempDir("vf-atomic-data-"));

    const real = fs.writeFileSync;
    let failed = false;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      // The first file written by descriptor runs out of room after 50 bytes.
      if (!failed && typeof file === "number") {
        failed = true;
        real(file, Buffer.from(data as Buffer).subarray(0, 50));
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return real(file, data, options);
    });
    const { result } = await restoreRunFiles(meta, tempDir("vf-atomic-data-"), preview.restorable);
    vi.restoreAllMocks();

    const contents = ["a.txt", "b.txt", "run.sh"].map((name) => fs.readFileSync(path.join(repo, name), "utf8"));
    // One of them couldn't be written: it holds the run's version, whole. The others are back.
    expect(result.leftAlone).toHaveLength(1);
    const stuck = result.leftAlone[0].path;
    expect(result.restored.sort()).toEqual(["a.txt", "b.txt", "run.sh"].filter((name) => name !== stuck));
    expect(contents).toEqual(["a.txt", "b.txt", "run.sh"].map((name) => (name === stuck ? { "a.txt": after, "b.txt": "b after\n", "run.sh": "echo changed\n" }[name] : { "a.txt": before, "b.txt": "b before\n", "run.sh": "echo hi\n" }[name])));
    // The program keeps its execute bit, and no half-written file of VibeForge's is left behind.
    expect(fs.statSync(path.join(repo, "run.sh")).mode & 0o111).not.toBe(0);
    expect(fs.readdirSync(repo).filter((name) => name.includes(".vibeforge-"))).toEqual([]);
  });
});
