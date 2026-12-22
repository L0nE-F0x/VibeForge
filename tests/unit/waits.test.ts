import { describe, expect, it } from "vitest";
import { DOING, doing, getsOn, restOfRing, rings, STUCK_AFTER_MS, VIBY, waitsIn, worthSaying, type DoingView, type OpenQuestionLike, type Seen, type WaitView } from "../../src/shared/waits.js";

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
      { id: "m1", from: "b", to: VIBY, kind: "blocker", since: 100, began: "Question m1", onItsWay: true, held: false, stalled: false },
      { id: "m3", from: "a", to: "b", kind: "question", since: 300, began: "Question m3", onItsWay: false, held: true, stalled: false },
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

describe("a circle as one of those in it sees it", () => {
  it("starts with the one it waits for", () => {
    const found = [["a", "b", "c"], ["p", "q"]];
    expect(restOfRing(found, "a")).toEqual(["b", "c"]);
    expect(restOfRing(found, "b")).toEqual(["c", "a"]);
    expect(restOfRing(found, "q")).toEqual(["p"]);
    expect(restOfRing(found, "x")).toEqual([]);
  });
});

describe("whether a CLI gets on without a person", () => {
  const view = (of: DoingView["doing"], ring: string[] = []): { working: boolean; doing: DoingView } => ({ working: false, doing: { doing: of, since: 0, background: 0, waitsFor: [], waitedOnBy: [], ring } });

  it("does in a turn and while another one owes it an answer, but not in a circle or once its turn is over", () => {
    expect(DOING.filter((one) => getsOn(view(one)))).toEqual(["working", "stuck", "waiting"]);
    expect(getsOn(view("waiting", ["Codex"]))).toBe(false);
  });

  it("does while an answer is owed to it, also with commands of its own still running", () => {
    const asked = view("background");
    asked.doing.waitsFor = [{ id: "m1a2b3c", name: "Codex", at: "pty-2", since: 0, began: "Which port?" }];
    expect(getsOn(asked)).toBe(true);
    expect(getsOn({ doing: { ...asked.doing, doing: "needsYou" } })).toBe(false);
  });

  it("goes by its screen where nothing more is known", () => {
    expect(getsOn({ working: true })).toBe(true);
    expect(getsOn({ working: false, doing: null })).toBe(false);
  });
});

describe("the one thing said of a CLI beside its name", () => {
  const wait = (name: string): WaitView => ({ id: `m-${name}`, name, at: name, since: 0, began: "Which port?" });
  const view = (patch: Partial<DoingView>): DoingView => ({ doing: "waiting", since: 5, background: 0, waitsFor: [], waitedOnBy: [], ring: [], ...patch });

  it("is the most important one, and nothing where its other marks say enough", () => {
    const [waitsFor, waitedOnBy] = [[wait("Notes"), wait("Codex")], [wait("Beta")]];
    // Of its questions, the one that closes the circle.
    expect(worthSaying(view({ waitsFor, waitedOnBy, ring: ["Codex", "Beta"] }))).toEqual({ kind: "ring", wait: waitsFor[1], last: "Beta" });
    expect(worthSaying(view({ waitsFor, waitedOnBy, doing: "background", background: 2 }))).toEqual({ kind: "waitsFor", wait: waitsFor[0] });
    expect(worthSaying(view({ waitedOnBy, doing: "background", background: 2 }))).toEqual({ kind: "background", count: 2 });
    expect(worthSaying(view({ waitedOnBy, doing: "stuck" }))).toEqual({ kind: "stuck", since: 5 });
    for (const doing of ["working", "needsYou", "finished", "ready"] as const) {
      expect(worthSaying(view({ waitedOnBy, doing }))).toEqual({ kind: "waitedOnBy", wait: waitedOnBy[0] });
      expect(worthSaying(view({ doing }))).toBeNull();
    }
    expect(worthSaying(null)).toBeNull();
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
