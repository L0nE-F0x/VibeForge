import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readReactions, reactionsFile, saveReaction } from "../../src/core/service/reactions.js";
import { Chats } from "../../src/core/store/chats.js";

// Saving here must not erase what a newer VibeForge (or the same one, later) wrote: a field in a
// chat this version doesn't know, an entry it can't read (audit 2026-12-20, L-13).

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-keep-"));
  made.push(dir);
  return dir;
};

describe("chats.json through a save", () => {
  it("keeps unknown fields, in the file and in each chat, and entries this version can't read", () => {
    const data = temp();
    const file = path.join(data, "chats.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        version: 7,
        chats: [
          { id: "one", title: "One", agentId: null, engine: "claude", cwd: "/w", runIds: ["r1"], createdAt: "2026-01-01", updatedAt: "2026-01-01", pinned: true },
          { id: "../bad", title: "A future form" },
          { id: "two", title: "Two", agentId: null, engine: "claude", cwd: "/w", runIds: [], createdAt: "2026-01-02", updatedAt: "2026-01-02", colour: "red" },
        ],
      }),
    );
    const chats = new Chats(data);
    const one = chats.getChat("one")!;
    chats.writeChat({ ...one, title: "First", runIds: ["r1", "r2"] });
    let saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.version).toBe(7);
    expect(saved.chats).toContainEqual({ id: "../bad", title: "A future form" });
    expect(saved.chats.find((chat: { id: string }) => chat.id === "one")).toMatchObject({ title: "First", runIds: ["r1", "r2"], pinned: true });
    expect(saved.chats.find((chat: { id: string }) => chat.id === "two")).toMatchObject({ colour: "red" });
    chats.deleteChat("two");
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(saved.chats.map((chat: { id: string }) => chat.id)).toEqual(["../bad", "one"]);
    expect(chats.listChats().map((chat) => chat.id)).toEqual(["one"]);
  });

  it("starts a new file as before", () => {
    const data = temp();
    const chats = new Chats(data);
    chats.writeChat({ id: "c", title: "C", agentId: null, engine: "claude", cwd: "/w", runIds: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" });
    expect(JSON.parse(fs.readFileSync(path.join(data, "chats.json"), "utf8"))).toEqual({ chats: [{ id: "c", title: "C", agentId: null, engine: "claude", cwd: "/w", runIds: [], createdAt: "2026-01-01", updatedAt: "2026-01-01" }] });
  });
});

describe("Viby's reactions through a save", () => {
  it("keeps an entry this version can't read", () => {
    const config = temp();
    const future = { turnId: "t0", at: "2026-01-01T00:00:00Z", reaction: "a-kind-added-later" };
    fs.writeFileSync(reactionsFile(config), JSON.stringify([future, { turnId: "t1", at: "2026-01-02T00:00:00Z", reaction: "up" }]));
    expect(readReactions(config).map((item) => item.turnId)).toEqual(["t1"]);
    saveReaction(config, "t2", { turnId: "t2", at: "2026-01-03T00:00:00Z", reaction: "down" });
    const saved = JSON.parse(fs.readFileSync(reactionsFile(config), "utf8"));
    expect(saved).toContainEqual(future);
    expect(saved.map((item: { turnId: string }) => item.turnId).sort()).toEqual(["t0", "t1", "t2"]);
  });
});
