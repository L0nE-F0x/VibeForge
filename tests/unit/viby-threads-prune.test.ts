import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { saveThreadSnapshot, type SavedConversation } from "../../src/core/service/orchestrator-threads.js";

// Viby keeps its newest 50 conversations. A saved one that couldn't be read sorted as the oldest and
// was removed first, before anyone could see what it was (audit 2026-12-20, L-12).

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function conversation(id: string, at: string): SavedConversation {
  return { id, title: id, createdAt: at, updatedAt: at, sessionId: "s", engineId: "claude", begun: true, turns: [{ id: `${id}-t`, from: "you", text: `hello from ${id}`, at } as SavedConversation["turns"][number]] };
}

function folder(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-threads-"));
  made.push(dir);
  return path.join(dir, "threads");
}

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();

describe("Viby's saved conversations past 50", () => {
  it("removes the oldest readable ones, never one that can't be read", () => {
    const dir = folder();
    for (let n = 0; n < 50; n += 1) saveThreadSnapshot(dir, conversation(`c${n}`, day(n)));
    expect(fs.readdirSync(dir)).toHaveLength(50);
    fs.writeFileSync(path.join(dir, "cut.json"), '{"id":"cut","turns":[{"text":"half a');
    fs.writeFileSync(path.join(dir, "undated.json"), JSON.stringify({ id: "undated", turns: [] }));
    saveThreadSnapshot(dir, conversation("new", day(100)));
    const names = fs.readdirSync(dir).sort();
    // The two that can't be told apart are kept as they were; of the rest, the newest 50.
    expect(names).toContain("cut.json");
    expect(names).toContain("undated.json");
    expect(fs.readFileSync(path.join(dir, "cut.json"), "utf8")).toBe('{"id":"cut","turns":[{"text":"half a');
    expect(names).toContain("new.json");
    expect(names).not.toContain("c0.json");
    expect(names.filter((name) => /^c\d+\.json$/.test(name))).toHaveLength(49);
  });

  it("keeps the one just saved even when its date is the oldest", () => {
    const dir = folder();
    for (let n = 0; n < 50; n += 1) saveThreadSnapshot(dir, conversation(`c${n}`, day(n + 10)));
    saveThreadSnapshot(dir, conversation("imported", day(0)));
    const names = fs.readdirSync(dir);
    expect(names).toContain("imported.json");
    expect(names).toHaveLength(50);
    expect(names).not.toContain("c0.json");
  });

  it("leaves something that isn't a plain file alone", () => {
    const dir = folder();
    const outside = path.join(path.dirname(dir), "outside.json");
    fs.writeFileSync(outside, JSON.stringify(conversation("outside", day(0))));
    for (let n = 0; n < 50; n += 1) saveThreadSnapshot(dir, conversation(`c${n}`, day(n + 1)));
    fs.symlinkSync(outside, path.join(dir, "link.json"));
    saveThreadSnapshot(dir, conversation("new", day(100)));
    expect(fs.lstatSync(path.join(dir, "link.json")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(outside)).toBe(true);
  });
});
