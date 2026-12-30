import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type FilesChangedEvent, FileWatcher } from "../../electron/file-watch.js";

/** Whether this Node's fs.watch takes `ignore` (Electron's does, Node 22 does not): one that does checks its type. */
function watchTakesIgnore(): boolean {
  const wrong: fs.WatchOptions & { ignore: number } = { persistent: false, ignore: 1 };
  try {
    fs.watch(os.tmpdir(), wrong, () => {}).close();
    return false;
  } catch {
    return true;
  }
}

/** The folders and files this process has the kernel watching. */
function kernelWatches(): number {
  let count = 0;
  for (const fd of fs.readdirSync("/proc/self/fdinfo")) {
    try {
      count += fs.readFileSync(`/proc/self/fdinfo/${fd}`, "utf8").match(/^inotify /gm)?.length ?? 0;
    } catch {
      /* closed since it was listed */
    }
  }
  return count;
}

describe("watching a workspace that holds build output", () => {
  let dir = "";
  let watcher: FileWatcher | null = null;
  afterEach(() => {
    watcher?.clear();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const until = async (check: () => boolean, ms = 10_000) => {
    for (const end = Date.now() + ms; !check() && Date.now() < end; ) await sleep(20);
  };

  /** A workspace with one source folder, and `folders` cache folders inside each skipped one. */
  function workspace(folders: number): string {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-file-watch-"));
    fs.mkdirSync(path.join(dir, "src"));
    for (const skipped of [path.join(".tools", "target"), "node_modules"]) {
      for (let i = 0; i < folders; i += 1) {
        fs.mkdirSync(path.join(dir, skipped, `cache-${i}`), { recursive: true });
        fs.writeFileSync(path.join(dir, skipped, `cache-${i}`, "object.bin"), "x");
      }
    }
    return dir;
  }

  it.runIf(process.platform === "linux" && watchTakesIgnore())("does not watch anything inside the skipped folders", () => {
    const root = workspace(40);
    const before = kernelWatches();
    watcher = new FileWatcher(() => {});
    watcher.watch(root);
    const added = kernelWatches() - before;
    // The root, `src` and `.tools`, and none of the 80 cache folders or what is in them.
    expect(added).toBeGreaterThan(0);
    expect(added).toBeLessThan(10);
  });

  it("reports source edits, including in new folders, and says nothing about skipped ones", async () => {
    const root = workspace(3);
    const events: FilesChangedEvent[] = [];
    watcher = new FileWatcher((event) => events.push(event));
    watcher.watch(root);
    const reported = () => events.flatMap((event) => event.paths);

    fs.rmSync(path.join(root, ".tools", "target"), { recursive: true });
    fs.mkdirSync(path.join(root, "dist"));
    fs.writeFileSync(path.join(root, "dist", "main.js"), "built");
    fs.writeFileSync(path.join(root, "src", "app.ts"), "export {};\n");
    await until(() => reported().includes("src/app.ts"));
    fs.mkdirSync(path.join(root, "src", "views"));
    await until(() => reported().includes("src/views"));
    fs.writeFileSync(path.join(root, "src", "views", "home.ts"), "export {};\n");
    await until(() => reported().includes("src/views/home.ts"));

    expect(reported()).toEqual(expect.arrayContaining(["src/app.ts", "src/views", "src/views/home.ts"]));
    expect(reported().filter((rel) => /(^|\/)(target|dist|node_modules)(\/|$)/.test(rel))).toEqual([]);
  });
});
