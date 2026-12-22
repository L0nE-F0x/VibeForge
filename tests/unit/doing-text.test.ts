import { describe, expect, it } from "vitest";
import { doingWords, ringLines, waitLines } from "../../src/core/doing-text.js";
import type { Wait } from "../../src/shared/waits.js";

const MIN = 60_000;
const NOW = 100 * MIN;

describe("what a CLI is doing, in words", () => {
  it.each([
    [{ doing: "working", since: 12 * MIN }, "working for 12 minutes"],
    [{ doing: "working", since: 2000 }, "working for less than a minute"],
    [{ doing: "working" }, "working"],
    [{ doing: "stuck", since: 25 * MIN }, "in a turn that has shown nothing new for 25 minutes, maybe stuck"],
    [{ doing: "needsYou", since: 5 * MIN }, "waits for the person at a prompt"],
    [{ doing: "waiting", since: 60 * MIN }, "waits for an answer for 1 hour"],
    [{ doing: "background", since: MIN, background: 1 }, "its turn is over, a command it started still runs"],
    [{ doing: "background", since: MIN, background: 3 }, "its turn is over, 3 commands it started still run"],
    [{ doing: "background" }, "its turn is over, what it started still runs"],
    [{ doing: "finished", since: 5 * MIN }, "finished its turn 5 minutes ago"],
    [{ doing: "finished", since: 2000 }, "finished its turn just now"],
    [{ doing: "finished" }, "finished its turn"],
    [{ doing: "ready", since: MIN }, "ready, nothing asked of it yet"],
  ] as const)("%j is %s", (state, words) => {
    expect(doingWords(state)).toBe(words);
  });
});

describe("who waits for whom, in words", () => {
  const wait = (more: Partial<Wait>): Wait => ({ id: "m1", from: "p1", to: "p2", kind: "question", since: NOW - 40 * MIN, began: "Which port?", onItsWay: false, held: false, stalled: false, ...more });
  const name = (id: string) => `Codex ${id}`;

  it("says for how long, and the question only to those it is meant for", () => {
    const waits = [wait({}), wait({ id: "m2", from: "p3", since: NOW - 1000 })];
    expect(waitLines(waits, NOW, name, ({ from }) => from === "p1")).toEqual(['Codex p1 has waited 40 minutes for Codex p2 (m1): "Which port?"', "Codex p3 has waited less than a minute for Codex p2 (m2)"]);
    expect(waitLines(waits, NOW, name)[1]).toContain('"Which port?"');
  });

  it("goes once round a circle", () => {
    expect(ringLines([["p1", "p2"], ["a", "b", "c"]], name)).toEqual(["Codex p1 waits for Codex p2, Codex p2 waits for Codex p1", "Codex a waits for Codex b, Codex b waits for Codex c, Codex c waits for Codex a"]);
  });
});
