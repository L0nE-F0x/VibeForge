import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { allocateRunDir, normalizeRun } from "../../src/core/runs.js";
import { Store } from "../../src/core/store.js";
import type { RunMeta } from "../../src/core/types.js";

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-index-"));
}

/** A data folder with one finished run in it, indexed once and closed. */
function dataWithRun(): { configRoot: string; dataRoot: string; id: string; index: string } {
  const configRoot = tempDir();
  const dataRoot = tempDir();
  const store = new Store(configRoot, dataRoot);
  const { id, dir } = allocateRunDir(dataRoot, new Date("2026-11-01T09:00:00Z"), "Notes");
  store.saveRun(normalizeRun({ id, dir, origin: "routine", status: "exited", startedAt: "2026-11-01T09:00:00.000Z", title: "Notes", routineId: "daily" }) as RunMeta);
  store.close();
  return { configRoot, dataRoot, id, index: path.join(dataRoot, "index.sqlite") };
}

describe("the run index", () => {
  it("sets aside an index that isn't a database and builds it again from the run folders", () => {
    const { configRoot, dataRoot, id, index } = dataWithRun();
    fs.writeFileSync(index, "not sqlite at all\n".repeat(300));
    const store = new Store(configRoot, dataRoot);
    expect(store.queryRuns({ routineId: "daily" }).map((run) => run.id)).toEqual([id]);
    store.close();
    expect(fs.readFileSync(`${index}.broken`, "utf8")).toMatch(/^not sqlite at all/);
  });

  it("does the same for a damaged one, keeping an earlier broken copy too", () => {
    const { configRoot, dataRoot, id, index } = dataWithRun();
    fs.writeFileSync(`${index}.broken`, "an older one");
    // A real header with its pages overwritten: SQLite opens it, then finds it malformed.
    const bytes = fs.readFileSync(index);
    expect(bytes.length).toBeGreaterThan(4096);
    bytes.fill(0x5a, 4096);
    fs.writeFileSync(index, bytes);
    expect(() => new DatabaseSync(index).prepare("SELECT id FROM runs").all()).toThrow(/malformed/);
    const store = new Store(configRoot, dataRoot);
    expect(store.getRun(id)?.title).toBe("Notes");
    store.close();
    expect(fs.readFileSync(`${index}.broken`, "utf8")).toBe("an older one");
    expect(fs.readdirSync(dataRoot).filter((name) => /^index\.sqlite\.broken-\d+$/.test(name))).toHaveLength(1);
  });

  it("still fails on a problem that setting the file aside wouldn't fix", () => {
    const configRoot = tempDir();
    const dataRoot = tempDir();
    fs.mkdirSync(path.join(dataRoot, "index.sqlite"));
    expect(() => new Store(configRoot, dataRoot)).toThrow();
    expect(fs.existsSync(path.join(dataRoot, "index.sqlite.broken"))).toBe(false);
  });

  it("matches a %, _ or \\ typed in the search as itself, not as a wildcard", () => {
    const store = storeWithRuns(["100% done", "1000 left", "my_file", "myXfile", "back\\slash", "backslash"]);
    const titles = (search: string) => store.queryRuns({ search }).map((run) => run.title);
    expect(titles("100%")).toEqual(["100% done"]);
    expect(titles("my_file")).toEqual(["my_file"]);
    expect(titles("back\\slash")).toEqual(["back\\slash"]);
    store.close();
  });

  it("reads a limit that isn't a whole number, or is below zero, as the default", () => {
    const store = storeWithRuns(["Notes one", "Notes two", "Notes three"]);
    for (const limit of [Number.NaN, -3, 1.5, Number.POSITIVE_INFINITY]) {
      expect(store.queryRuns({ limit })).toHaveLength(3);
      expect(store.searchRuns("notes", limit)).toHaveLength(3);
    }
    expect(store.queryRuns({ limit: 2 }).map((run) => run.title)).toEqual(["Notes three", "Notes two"]);
    expect(store.queryRuns({ limit: 0 })).toHaveLength(1);
    expect(store.searchRuns("notes", 1)).toBeDefined();
    expect(store.searchRuns("notes", 1)).toHaveLength(1);
    const runs = store.allRuns();
    store.saveRun({ ...runs[0], workspaceId: "ws-1", endedAt: "2026-11-01T09:15:00.000Z" });
    store.saveRun({ ...runs[1], workspaceId: "ws-1", endedAt: null });
    expect(store.latestWorkspaceRuns()).toEqual({ "ws-1": "2026-11-01T09:15:00.000Z" });
    store.close();
  });

  it("prunes rows whose run folders disappeared on disk and never recreates a deleted run folder in saveRun", () => {
    const store = storeWithRuns(["Notes one", "Notes two"]);
    const [second, first] = store.allRuns();
    fs.rmSync(first.dir, { recursive: true, force: true });
    store.reindex();
    expect(store.getRun(first.id)).toBeNull();
    expect(store.searchRuns("Notes").map((hit) => hit.run.id)).toEqual([second.id]);

    // Deleting a run removes its folder; a late saveRun must not bring the folder or row back.
    store.deleteRun(second);
    store.saveRun({ ...second, status: "exited" });
    expect(fs.existsSync(second.dir)).toBe(false);
    expect(store.getRun(second.id)).toBeNull();
    store.close();
  });

  it("enables WAL mode and creates composite lookup indexes", () => {
    const dataRoot = tempDir();
    const store = new Store(tempDir(), dataRoot);
    const db = new DatabaseSync(path.join(dataRoot, "index.sqlite"), { readOnly: true });
    const mode = (db.prepare("PRAGMA journal_mode").get() as { journal_mode: string }).journal_mode;
    const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'runs'").all() as Array<{ name: string }>).map(
      (row) => row.name,
    );
    expect(mode.toLowerCase()).toBe("wal");
    expect(indexes).toEqual(
      expect.arrayContaining(["runs_workspace_started", "runs_agent_started", "runs_task", "runs_routine", "runs_chat", "runs_status_opened"]),
    );
    db.close();
    store.close();
  });
});

/** A store with one finished run per title, a minute apart, the first title oldest. */
function storeWithRuns(titles: string[]): Store {
  const dataRoot = tempDir();
  const store = new Store(tempDir(), dataRoot);
  titles.forEach((title, n) => {
    const startedAt = new Date(Date.UTC(2026, 10, 1, 9, n));
    const { id, dir } = allocateRunDir(dataRoot, startedAt, title);
    store.saveRun(normalizeRun({ id, dir, origin: "code", status: "exited", startedAt: startedAt.toISOString(), title }) as RunMeta);
  });
  return store;
}

describe("the run index when the runs folder can't be listed (audit 2026-12-20, L-13)", () => {
  it("keeps every row while it can't, and drops a run's only once its folder is truly gone", () => {
    const { configRoot, dataRoot, id } = dataWithRun();
    const runs = path.join(dataRoot, "runs");
    const store = new Store(configRoot, dataRoot);
    try {
      fs.chmodSync(runs, 0o000);
      let blocked = true;
      try {
        fs.readdirSync(runs);
        blocked = false; // Run as root: permissions don't stop it, so there is nothing to show here.
      } catch {
        /* as expected */
      }
      store.reindex();
      fs.chmodSync(runs, 0o700);
      if (blocked) expect(store.getRun(id)?.title).toBe("Notes");
      expect(store.queryRuns({ routineId: "daily" }).map((run) => run.id)).toEqual([id]);
      // Gone for real: the row goes too.
      fs.rmSync(path.join(runs), { recursive: true, force: true });
      store.reindex();
      expect(store.queryRuns({ routineId: "daily" })).toEqual([]);
    } finally {
      if (fs.existsSync(runs)) fs.chmodSync(runs, 0o700);
      store.close();
    }
  });
});
