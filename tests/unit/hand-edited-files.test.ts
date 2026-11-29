import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { moveAside, writeFileAtomic } from "../../src/core/fsx.js";
import { Store } from "../../src/core/store.js";
import type { Routine, Task } from "../../src/core/types.js";

// The config folder is edited by hand too (issue #205, points 6–8): files kept in a dotfiles
// repository and linked in, fields VibeForge doesn't know, and one value where a list belongs.

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-hand-"));
}

function routine(patch: Partial<Routine> = {}): Routine {
  return {
    id: "nightly",
    name: "Nightly",
    agentId: "atlas",
    enabled: true,
    schedule: { kind: "cron", expr: "0 21 * * *" },
    prompt: "Run the tests.",
    notify: true,
    timeoutMinutes: 120,
    isolated: false,
    copy: null,
    lastFiredAt: null,
    lastMissedAt: null,
    skippedSlots: null,
    shareCheckout: false,
    ...patch,
  };
}

describe("a file that is a symbolic link (GNU Stow and the like)", () => {
  it("is written through: the file it points to changes and the link stays a link", () => {
    const dir = tempDir();
    const dotfiles = path.join(dir, "dotfiles");
    fs.mkdirSync(dotfiles);
    const real = path.join(dotfiles, "settings.json");
    fs.writeFileSync(real, "{}\n");
    const link = path.join(dir, "settings.json");
    fs.symlinkSync(path.relative(dir, real), link);
    writeFileAtomic(link, '{ "a": 1 }\n');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, "utf8")).toBe('{ "a": 1 }\n');
    // No temp file is left beside either name.
    expect(fs.readdirSync(dir).sort()).toEqual(["dotfiles", "settings.json"]);
    expect(fs.readdirSync(dotfiles)).toEqual(["settings.json"]);
  });

  it("follows a chain of links, and a link to a file not there yet makes that file", () => {
    const dir = tempDir();
    const real = path.join(dir, "real.yaml");
    fs.symlinkSync(real, path.join(dir, "middle.yaml"));
    fs.symlinkSync(path.join(dir, "middle.yaml"), path.join(dir, "routine.yaml"));
    writeFileAtomic(path.join(dir, "routine.yaml"), "name: A\n");
    expect(fs.readFileSync(real, "utf8")).toBe("name: A\n");
    expect(fs.lstatSync(path.join(dir, "routine.yaml")).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(dir, "middle.yaml")).isSymbolicLink()).toBe(true);
  });

  it("takes a loop of links as a file of its own, and doesn't go round it for ever", () => {
    const dir = tempDir();
    fs.symlinkSync(path.join(dir, "b.json"), path.join(dir, "a.json"));
    fs.symlinkSync(path.join(dir, "a.json"), path.join(dir, "b.json"));
    writeFileAtomic(path.join(dir, "a.json"), "{}\n");
    expect(fs.lstatSync(path.join(dir, "a.json")).isFile()).toBe(true);
    expect(fs.readFileSync(path.join(dir, "a.json"), "utf8")).toBe("{}\n");
  });

  it("moves nothing aside that isn't there", () => {
    expect(() => moveAside(path.join(tempDir(), "settings.json"))).toThrow();
  });

  it("stays a link when a broken one is moved aside: what it held is copied to .broken", () => {
    const dir = tempDir();
    const real = path.join(dir, "real.json");
    fs.writeFileSync(real, "{ half");
    const link = path.join(dir, "settings.json");
    fs.symlinkSync(real, link);
    const aside = moveAside(link);
    expect(fs.readFileSync(aside, "utf8")).toBe("{ half");
    expect(fs.lstatSync(aside).isSymbolicLink()).toBe(false);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
  });

  it("keeps settings.json linked through a save from the app", () => {
    const config = tempDir();
    const dotfiles = tempDir();
    const real = path.join(dotfiles, "settings.json");
    fs.writeFileSync(real, '{ "theme": "apex-forge" }\n');
    const link = path.join(config, "settings.json");
    fs.symlinkSync(real, link);
    const store = new Store(config, tempDir());
    try {
      store.writeSettings({ ...store.readSettings(), tray: false });
      expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
      expect(JSON.parse(fs.readFileSync(real, "utf8")).tray).toBe(false);
    } finally {
      store.close();
    }
  });
});

describe("a routine's file", () => {
  it("is left as it is when the routine fires: when it ran is kept in the data folder", () => {
    const config = tempDir();
    const data = tempDir();
    const store = new Store(config, data);
    try {
      store.writeRoutine(routine());
      const file = path.join(config, "routines", "nightly.yaml");
      // A comment and a field of the person's own, added by hand.
      const edited = `# Runs after dinner.\n${fs.readFileSync(file, "utf8")}owner: ada\n`;
      fs.writeFileSync(file, edited);
      const read = store.getRoutine("nightly")!;
      store.writeRoutine({ ...read, lastFiredAt: "2026-11-29T21:00:00.000Z", skippedSlots: { runId: "r1", count: 2, lastAt: "2026-11-29T21:00:00.000Z" } });
      expect(fs.readFileSync(file, "utf8")).toBe(edited);
      expect(store.getRoutine("nightly")).toMatchObject({ lastFiredAt: "2026-11-29T21:00:00.000Z", skippedSlots: { runId: "r1", count: 2 } });
      expect(fs.readFileSync(path.join(data, "routine-state.json"), "utf8")).toContain("2026-11-29T21:00:00.000Z");
    } finally {
      store.close();
    }
  });

  it("keeps a field it doesn't know through a save, and never holds when it ran", () => {
    const config = tempDir();
    const store = new Store(config, tempDir());
    try {
      store.writeRoutine(routine({ lastFiredAt: "2026-11-28T21:00:00.000Z" }));
      const file = path.join(config, "routines", "nightly.yaml");
      fs.appendFileSync(file, "owner: ada\n");
      store.writeRoutine({ ...store.getRoutine("nightly")!, prompt: "Run the tests and the linter." });
      const text = fs.readFileSync(file, "utf8");
      expect(text).toContain("owner: ada");
      expect(text).toContain("Run the tests and the linter.");
      expect(text).not.toContain("lastFiredAt");
      expect(store.getRoutine("nightly")?.lastFiredAt).toBe("2026-11-28T21:00:00.000Z");
    } finally {
      store.close();
    }
  });

  it("from before 3.17.1 is read with when it ran, and loses that field at its next save", () => {
    const config = tempDir();
    const store = new Store(config, tempDir());
    try {
      fs.mkdirSync(path.join(config, "routines"), { recursive: true });
      const file = path.join(config, "routines", "nightly.yaml");
      fs.writeFileSync(file, "name: Nightly\nagentId: atlas\nschedule:\n  kind: cron\n  expr: 0 21 * * *\nprompt: Run the tests.\nlastFiredAt: 2026-11-20T21:00:00.000Z\n");
      expect(store.getRoutine("nightly")?.lastFiredAt).toBe("2026-11-20T21:00:00.000Z");
      // Firing alone doesn't rewrite the file; the data folder's record now answers.
      store.writeRoutine({ ...store.getRoutine("nightly")!, lastFiredAt: "2026-11-21T21:00:00.000Z" });
      expect(fs.readFileSync(file, "utf8")).toContain("lastFiredAt: 2026-11-20");
      expect(store.getRoutine("nightly")?.lastFiredAt).toBe("2026-11-21T21:00:00.000Z");
      store.writeRoutine({ ...store.getRoutine("nightly")!, name: "Every night" });
      expect(fs.readFileSync(file, "utf8")).not.toContain("lastFiredAt");
      expect(store.getRoutine("nightly")).toMatchObject({ name: "Every night", lastFiredAt: "2026-11-21T21:00:00.000Z" });
    } finally {
      store.close();
    }
  });
});

describe("fields VibeForge doesn't know", () => {
  it("stay in a task's file through a save", () => {
    const config = tempDir();
    const store = new Store(config, tempDir());
    try {
      const task: Task = { id: "fix-login", title: "Fix login", body: "", status: "todo", agentId: null, workspaceId: null, runIds: [], isolated: false, copy: null, shareCheckout: false, sourceRunId: null, askedBy: null, createdAt: "", updatedAt: "" };
      store.writeTask(task);
      const file = path.join(config, "tasks", "fix-login.yaml");
      fs.appendFileSync(file, "estimate: 2h\n");
      store.writeTask({ ...store.getTask("fix-login")!, status: "review" });
      const text = fs.readFileSync(file, "utf8");
      expect(text).toContain("estimate: 2h");
      expect(text).toContain("status: review");
    } finally {
      store.close();
    }
  });

  it("stay in workspaces.json and in each workspace through a save", () => {
    const config = tempDir();
    const folder = tempDir();
    const store = new Store(config, tempDir());
    try {
      fs.writeFileSync(path.join(config, "workspaces.json"), JSON.stringify({ note: "mine", workspaces: [{ id: "shop", name: "Shop", path: folder, color: "teal" }], lastWorkspaceId: "shop" }));
      const read = store.readWorkspaces();
      store.writeWorkspaces({ ...read, workspaces: read.workspaces.map((item) => ({ ...item, name: "The shop" })) });
      const saved = JSON.parse(fs.readFileSync(path.join(config, "workspaces.json"), "utf8"));
      expect(saved.note).toBe("mine");
      expect(saved.workspaces[0]).toMatchObject({ id: "shop", name: "The shop", color: "teal" });
      expect(store.readWorkspaces().workspaces[0]).not.toHaveProperty("color");
    } finally {
      store.close();
    }
  });
});

describe("one value where a list belongs", () => {
  it("is read as a list of that one, and saved as a list", () => {
    const config = tempDir();
    const store = new Store(config, tempDir());
    try {
      const dir = path.join(config, "agents", "atlas");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "agent.yaml"), "name: Atlas\nengine: claude\nplaces: /srv/shop\nskills: release-notes\n");
      const agent = store.getAgent("atlas")!;
      expect(agent.places).toEqual(["/srv/shop"]);
      expect(agent.skills).toEqual(["release-notes"]);
      store.writeAgent(agent);
      const text = fs.readFileSync(path.join(dir, "agent.yaml"), "utf8");
      expect(text).toContain("places:\n  - /srv/shop");
      expect(text).toContain("skills:\n  - release-notes");
    } finally {
      store.close();
    }
  });

  it("names a workspace's one category", () => {
    const config = tempDir();
    const folder = tempDir();
    const store = new Store(config, tempDir());
    try {
      fs.writeFileSync(
        path.join(config, "workspaces.json"),
        JSON.stringify({ categories: [{ id: "work", name: "Work" }], workspaces: [{ id: "shop", name: "Shop", path: folder, categories: "work" }], lastWorkspaceId: "shop" }),
      );
      expect(store.readWorkspaces().workspaces[0]?.categories).toEqual(["work"]);
    } finally {
      store.close();
    }
  });
});
