import { describe, expect, it } from "vitest";
import { doing, rings, STUCK_AFTER_MS, VIBY, waitsIn, type OpenQuestionLike, type Seen } from "../../src/shared/waits.js";

const asked = (id: string, from: string | null, to: string | null, at: number, more: Partial<OpenQuestionLike> = {}): OpenQuestionLike => ({
  id,
  kind: "question",
  at,
  from,
  to,
  began: `Question ${id}`,
  onItsWay: false,
  ...more,
});
const everyone = () => true;

describe("who waits for whom", () => {
  it("lists the open questions, oldest first, without those that keep nobody here waiting", () => {
    const waits = waitsIn([
      asked("m3", "a", "b", 300, { held: true }),
      asked("m1", "b", VIBY, 100, { kind: "blocker", onItsWay: true }),
      asked("m2", null, "a", 200),
      asked("m4", "a", null, 50),
      asked("m5", "a", "b", 10, { kind: "update" }),
    ]);
    expect(waits).toEqual([
      { id: "m1", from: "b", to: VIBY, kind: "blocker", since: 100, began: "Question m1", onItsWay: true, held: false },
      { id: "m3", from: "a", to: "b", kind: "question", since: 300, began: "Question m3", onItsWay: false, held: true },
    ]);
  });

  it("finds two that wait on each other, from the one that has waited longest", () => {
    expect(rings(waitsIn([asked("m2", "a", "b", 200), asked("m1", "b", "a", 100)]), everyone)).toEqual([["b", "a"]]);
  });

  it("finds a longer ring, past one that leads nowhere", () => {
    const waits = waitsIn([asked("m1", "a", "x", 1), asked("m2", "a", "b", 2), asked("m3", "b", "c", 3), asked("m4", "c", "a", 4), asked("m5", "x", "y", 5)]);
    expect(rings(waits, everyone)).toEqual([["a", "b", "c"]]);
  });

  it("isn't misled by a ring further along, or by two rings in one place", () => {
    const waits = waitsIn([asked("m1", "z", "a", 1), asked("m2", "a", "b", 2), asked("m3", "b", "a", 3), asked("m4", "b", "c", 4), asked("m5", "c", "b", 5), asked("m6", "p", "q", 6), asked("m7", "q", "p", 7)]);
    expect(rings(waits, everyone)).toEqual([["a", "b"], ["p", "q"]]);
  });

  it("isn't one while either of them works on, and never through Viby or itself", () => {
    const waits = waitsIn([asked("m1", "a", "b", 1), asked("m2", "b", "a", 2)]);
    expect(rings(waits, (id) => id !== "a")).toEqual([]);
    expect(rings(waitsIn([asked("m1", "a", VIBY, 1), asked("m2", VIBY, "a", 2), asked("m3", "c", "c", 3)]), everyone)).toEqual([]);
  });
});

describe("what a CLI is doing", () => {
  const now = 10 * STUCK_AFTER_MS;
  const quiet: Seen = { working: false, status: null, prompt: null, background: 0, asks: false, holds: false, worked: true, progressAt: null };
  const busy: Seen = { ...quiet, working: true, progressAt: now - 1000 };

  it.each<[string, Seen, string]>([
    ["is in a turn", busy, "working"],
    ["is in a turn nobody can follow", { ...busy, progressAt: null }, "working"],
    ["has shown nothing new for a long time", { ...busy, progressAt: now - STUCK_AFTER_MS }, "stuck"],
    ["is just short of that", { ...busy, progressAt: now - STUCK_AFTER_MS + 1 }, "working"],
    ["says it is blocked, though its screen moves", { ...busy, status: { state: "blocked", kind: "permission" } }, "needsYou"],
    ["shows an approval prompt", { ...quiet, prompt: "Do you want to proceed?" }, "needsYou"],
    ["shows words like a prompt in the middle of a turn", { ...busy, prompt: "Do you want to proceed?" }, "working"],
    ["is at a prompt and also asked another CLI", { ...quiet, prompt: "Trust this folder?", asks: true }, "needsYou"],
    ["holds its turn open for an answer", { ...busy, asks: true, holds: true, progressAt: 0 }, "waiting"],
    ["ended its turn with a question open", { ...quiet, asks: true }, "waiting"],
    ["works on with a question open", { ...busy, asks: true }, "working"],
    ["is quiet and says it works", { ...quiet, status: { state: "working", msg: "1 shell still running" } }, "background"],
    ["is quiet and its screen counts two commands", { ...quiet, background: 2 }, "background"],
    ["left commands running and also asked", { ...quiet, background: 1, asks: true }, "background"],
    ["is done", { ...quiet, status: { state: "done" } }, "finished"],
    ["is quiet after a turn", quiet, "finished"],
    ["has only just started", { ...quiet, worked: false }, "ready"],
  ])("%s", (_name, seen, expected) => {
    expect(doing(seen, now)).toBe(expected);
  });
});
