import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Store } from "../../src/core/store.js";
import type { Routine } from "../../src/core/types.js";

// routine-state.json holds what the scheduler keeps about each routine: when it last fired, and
// the copy an isolated routine works in. One that can't be read was taken for empty and saved over
// with a single routine's record, so every other routine lost its copy (no Apply, no Discard) and
// could fire again. Now it is treated as settings.json is: kept, served from its last good copy,
// never saved over, and named in the window. Found by the 2026-12-20 audit (M-10).

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});
function tempDir(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-state-"));
  folders.push(folder);
  return folder;
}

function routine(patch: Partial<Routine>): Routine {
  return {
    id: "one",
    name: "One",
    agentId: "atlas",
    enabled: true,
    schedule: { kind: "every", minutes: 60 },
    prompt: "p",
    notify: true,
    timeoutMinutes: null,
    isolated: true,
    copy: null,
    lastFiredAt: "2026-12-01T09:00:00.000Z",
    lastMissedAt: null,
    skippedSlots: null,
    shareCheckout: false,
    ...patch,
  };
}

const COPY = { path: "/tmp/x/worktrees/routine-one", branch: "vibeforge/routine-one", base: "abcdef1", repo: "/tmp/x/repo" };

/** Two routines saved, "one" with a copy; the state file then cut short, as a crash or a hand edit leaves it. */
function brokenState() {
  const config = tempDir();
  const data = tempDir();
  const store = new Store(config, data);
  store.writeRoutine(routine({ copy: COPY }));
  store.writeRoutine(routine({ id: "two", name: "Two", isolated: false }));
  const file = path.join(data, "routine-state.json");
  const good = fs.readFileSync(file, "utf8");
  // Read once while good, as the app does long before anything goes wrong.
  expect(store.getRoutine("one")?.copy?.path).toBe(COPY.path);
  fs.writeFileSync(file, good.slice(0, 40));
  return { store, file, config, data, cut: good.slice(0, 40) };
}

describe("a routine-state.json that can't be read", () => {
  it("is never saved over, and the copy records it held survive", () => {
    const { store, file, cut } = brokenState();
    try {
      expect(() => store.writeRoutineState("two", { lastFiredAt: "2026-12-02T09:00:00.000Z" })).toThrow(/routine-state\.json can't be read/);
      expect(fs.readFileSync(file, "utf8")).toBe(cut);
      // What it held when it last read correctly is served meanwhile.
      expect(store.getRoutine("one")?.copy?.path).toBe(COPY.path);
      expect(store.unreadableFiles().map((item) => item.name)).toEqual(["routine-state.json"]);
      expect(store.unreadableFiles()[0].saved).toBe(true);
    } finally {
      store.close();
    }
  });

  it("refuses a schedule change whole, so no routine is saved with its used-up slot forgotten", () => {
    const { store, file, config, cut } = brokenState();
    const yaml = path.join(config, "routines", "two.yaml");
    const before = fs.readFileSync(yaml, "utf8");
    try {
      const two = store.getRoutine("two")!;
      expect(() => store.writeRoutine({ ...two, schedule: { kind: "every", minutes: 30 }, lastFiredAt: "2026-12-02T10:00:00.000Z" })).toThrow(/can't be read/);
      expect(fs.readFileSync(yaml, "utf8")).toBe(before);
      expect(fs.readFileSync(file, "utf8")).toBe(cut);
    } finally {
      store.close();
    }
  });

  it("still lets a person change what isn't the scheduler's (a routine's prompt)", () => {
    const { store, config } = brokenState();
    try {
      store.writeRoutine({ ...store.getRoutine("two")!, prompt: "new words" });
      expect(fs.readFileSync(path.join(config, "routines", "two.yaml"), "utf8")).toContain("new words");
    } finally {
      store.close();
    }
  });

  it("is served from its saved copy after a restart, and put back when the person chooses", () => {
    const { store, file, config, data } = brokenState();
    store.close();
    const again = new Store(config, data);
    try {
      expect(again.getRoutine("one")?.copy?.path).toBe(COPY.path);
      expect(again.restoreSavedCopy(file)).toBe(true);
      expect(fs.existsSync(`${file}.broken`)).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).routines.one.copy.path).toBe(COPY.path);
      expect(again.unreadableFiles()).toEqual([]);
      again.writeRoutineState("two", { lastFiredAt: "2026-12-02T09:00:00.000Z" });
      expect(again.getRoutine("one")?.copy?.path).toBe(COPY.path);
      expect(again.getRoutine("two")?.lastFiredAt).toBe("2026-12-02T09:00:00.000Z");
    } finally {
      again.close();
    }
  });
});

describe("the scheduler's own record", () => {
  it("starts empty when there is no routine-state.json, and is written beside the data", () => {
    const data = tempDir();
    const store = new Store(tempDir(), data);
    try {
      store.writeRoutine(routine({}));
      expect(store.getRoutine("one")?.lastFiredAt).toBe("2026-12-01T09:00:00.000Z");
      expect(store.unreadableFiles()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("writes nothing for a routine that is gone, and never touches a routine's file", () => {
    const config = tempDir();
    const data = tempDir();
    const store = new Store(config, data);
    try {
      store.writeRoutine(routine({}));
      const yaml = path.join(config, "routines", "one.yaml");
      const before = fs.readFileSync(yaml, "utf8");
      expect(store.writeRoutineState("one", { lastFiredAt: "2026-12-03T09:00:00.000Z" })?.lastFiredAt).toBe("2026-12-03T09:00:00.000Z");
      expect(fs.readFileSync(yaml, "utf8")).toBe(before);
      store.deleteRoutine("one");
      expect(store.writeRoutineState("one", { lastFiredAt: "2026-12-04T09:00:00.000Z" })).toBeNull();
      expect(fs.existsSync(yaml)).toBe(false);
      expect(store.getRoutine("one")).toBeNull();
    } finally {
      store.close();
    }
  });
});
