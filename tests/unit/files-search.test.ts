import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileWatcher } from "../../electron/file-watch.js";
import { gitStatusMapAsync, searchWorkspaceFilesAsync } from "../../src/core/files.js";

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-files-search-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("workspace file search, git status map, and live file watcher", () => {
  it("fuzzy-searches files, respects protected paths, and reports git status badges with dirty parent folders", async () => {
    const root = makeTempDir();
    execFileSync("git", ["init"], { cwd: root, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: root });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: root });

    fs.mkdirSync(path.join(root, "src", "components"), { recursive: true });
    fs.mkdirSync(path.join(root, "secrets"), { recursive: true });
    const btnFile = path.join(root, "src", "components", "PrimaryButton.tsx");
    const utilFile = path.join(root, "src", "utils.ts");
    const secretFile = path.join(root, "secrets", "token.txt");
    fs.writeFileSync(btnFile, "export const PrimaryButton = () => null;\n");
    fs.writeFileSync(utilFile, "export const x = 1;\n");
    fs.writeFileSync(secretFile, "secret-value\n");
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "-m", "init"], { cwd: root, stdio: "ignore" });

    // Modify one tracked file and add one untracked file
    fs.writeFileSync(btnFile, "export const PrimaryButton = () => 'ok';\n");
    const untracked = path.join(root, "src", "new-helper.ts");
    fs.writeFileSync(untracked, "export const y = 2;\n");

    const status = await gitStatusMapAsync(root);
    const realRoot = fs.realpathSync(root);
    expect(status[path.join(realRoot, "src", "components", "PrimaryButton.tsx")]).toBe("M");
    expect(status[path.join(realRoot, "src", "new-helper.ts")]).toBe("?");
    expect(status[path.join(realRoot, "src", "components")]).toBe("dirty");
    expect(status[path.join(realRoot, "src")]).toBe("dirty");

    const hits = await searchWorkspaceFilesAsync(root, "pbtn", [path.join(realRoot, "secrets")], os.homedir(), 20);
    expect(hits.map((h) => h.relPath)).toEqual(["src/components/PrimaryButton.tsx"]);

    const secretHits = await searchWorkspaceFilesAsync(root, "token", [path.join(realRoot, "secrets")], os.homedir(), 20);
    expect(secretHits).toEqual([]);
  });

  it("emits debounced files-changed events and cleans up watchers on clear()", async () => {
    const root = makeTempDir();
    const events: Array<{ root: string; paths: string[] }> = [];
    const watcher = new FileWatcher((event) => events.push(event));
    try {
      watcher.watch(root);
      fs.writeFileSync(path.join(root, "hello.txt"), "world");
      await new Promise((resolve) => setTimeout(resolve, 420));
      expect(events.length).toBeGreaterThanOrEqual(1);
      expect(events[0].root).toBe(path.resolve(root));
      watcher.clear();
      const countAfterClear = events.length;
      fs.writeFileSync(path.join(root, "after-clear.txt"), "ignored");
      await new Promise((resolve) => setTimeout(resolve, 350));
      expect(events.length).toBe(countAfterClear);
    } finally {
      watcher.clear();
    }
  });
});
