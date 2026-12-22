import { describe, expect, it } from "vitest";
import { BACKGROUND_MS, checkDue, conditions, fingerprint, LATE_ANSWER_MS, LATE_IN_MS, news, promptKey, type SeenCli, type SeenMessage, type WatchSight } from "../../src/core/watch-news.js";
import { WATCH_CHECK_MS } from "../../src/shared/watch.js";

// What is new on a watch, from one look to the next.

const NOW = Date.parse("2026-12-22T23:00:00Z");

const cli = (id: string, doing: SeenCli["facts"]["doing"], more: Partial<Omit<SeenCli, "facts">> & { facts?: Partial<SeenCli["facts"]> } = {}): SeenCli => ({
  runId: `r-${id}`,
  label: id.toUpperCase(),
  since: NOW - 60_000,
  head: "abc",
  ...more,
  facts: { id, name: id.toUpperCase(), workspace: "shop", doing, ...more.facts },
});
const end = (ptyId: string) => ({ ptyId, name: ptyId.toUpperCase() });
const viby = { ptyId: null, name: "Viby" };
const message = (id: string, waits: SeenMessage["waits"], age: number, more: Partial<SeenMessage> = {}): SeenMessage => ({
  facts: { id, kind: "question", from: "A", to: "B", age, waits: "for its answer", text: "Which port?" },
  from: end("a"),
  to: end("b"),
  toViby: false,
  waits,
  ...more,
});
const sight = (more: Partial<WatchSight> = {}): WatchSight => ({ clis: [], messages: [], rings: [], limits: [], ...more });
const whats = (seen: WatchSight) => conditions(seen, NOW).map((condition) => condition.what);

describe("what is worth a word", () => {
  it("is a CLI that finished, needs someone or is stuck; not one that works, waits or is new", () => {
    expect(whats(sight({ clis: [cli("a", "working"), cli("b", "waiting"), cli("c", "ready")] }))).toEqual([]);
    const found = conditions(sight({ clis: [cli("a", "finished", { facts: { lastAnswer: "All tests pass." } }), cli("b", "needsYou", { facts: { prompt: "Run npm install?" } }), cli("c", "stuck")] }), NOW);
    expect(found).toEqual([
      { key: `finished:r-a:${NOW - 60_000}`, what: "finished", name: "A", runId: "r-a", detail: "All tests pass." },
      { key: promptKey(cli("b", "needsYou", { facts: { prompt: "Run npm install?" } })), what: "prompt", name: "B", runId: "r-b", detail: "Run npm install?" },
      { key: `stuck:r-c:${NOW - 60_000}`, what: "stuck", name: "C", runId: "r-c" },
    ]);
  });

  it("gives a CLI whose commands run on some time before it counts as finished", () => {
    expect(whats(sight({ clis: [cli("a", "background")] }))).toEqual([]);
    expect(whats(sight({ clis: [cli("a", "background", { since: NOW - BACKGROUND_MS })] }))).toEqual(["finished"]);
  });

  it("is nothing of a CLI that the person has stopped", () => {
    expect(whats(sight({ clis: [cli("a", "finished", { stopped: true }), cli("b", "needsYou", { stopped: true, facts: { prompt: "Run ls?" } }), cli("c", "stuck", { stopped: true })] }))).toEqual([]);
  });

  it("is a question to Viby at once, and one between CLIs when it has waited long", () => {
    expect(whats(sight({ messages: [message("m000001", "answer", 0, { toViby: true, to: viby })] }))).toEqual(["question"]);
    expect(whats(sight({ messages: [message("m000001", "answer", LATE_ANSWER_MS - 1), message("m000002", "in", LATE_IN_MS - 1)] }))).toEqual([]);
    const late = conditions(sight({ messages: [message("m000001", "answer", LATE_ANSWER_MS), message("m000002", "in", LATE_IN_MS)] }), NOW);
    expect(late.map((one) => [one.key, one.name, one.detail])).toEqual([
      ["late-answer:m000001", "B", "A: Which port?"],
      ["late-in:m000002", "B", "A: Which port?"],
    ]);
    // One to a CLI that isn't open waits for that, which is no news.
    expect(whats(sight({ messages: [message("m000003", "away", 10 * LATE_IN_MS)] }))).toEqual([]);
  });

  it("is a reached limit once for the two, however many messages wait and whoever sent them", () => {
    const found = conditions(sight({ clis: [cli("a", "ready")], messages: [message("m000001", "limit", 0), message("m000002", "limit", 0, { from: end("b"), to: end("a") })] }), NOW);
    expect(found).toEqual([{ key: "limit:a|b", what: "limit", name: "A", runId: "r-a", detail: "B" }]);
  });

  it("is a ring by the names in it, and a plan limit that is close", () => {
    const found = conditions(sight({ clis: [cli("a", "waiting"), cli("b", "waiting")], rings: [[end("b"), end("a")]], limits: [{ key: "codex|5 hours", name: "Codex · 5 hours", percent: 92.7, resetsAt: null }] }), NOW);
    expect(found).toEqual([
      { key: "ring:a|b", what: "ring", name: "B", runId: "r-b", detail: "A" },
      { key: "quota:codex|5 hours", what: "quota", name: "Codex · 5 hours", detail: "92%" },
    ]);
  });
});

describe("news", () => {
  it("is what wasn't there before, and again once it has been gone", () => {
    const first = conditions(sight({ clis: [cli("a", "finished")] }), NOW);
    expect(news(first, new Set(), NOW)).toEqual([{ at: NOW, ...first[0] }]);
    expect(news(first, new Set(first.map((one) => one.key)), NOW)).toEqual([]);
    // It worked again and finished later: that is another turn.
    const later = conditions(sight({ clis: [cli("a", "finished", { since: NOW })] }), NOW);
    expect(news(later, new Set(first.map((one) => one.key)), NOW)).toHaveLength(1);
  });

  it("another prompt of the same CLI is news too, also one that asks the same as the last", () => {
    const asked = (prompt: string, since = NOW) => conditions(sight({ clis: [cli("a", "needsYou", { since, facts: { prompt } })] }), NOW);
    const known = new Set(asked("Run ls?").map((one) => one.key));
    expect(news(asked("Run ls?"), known, NOW)).toEqual([]);
    expect(news(asked("Run rm?"), known, NOW)).toHaveLength(1);
    expect(news(asked("Run ls?", NOW + 60_000), known, NOW)).toHaveLength(1);
  });
});

describe("the slow look", () => {
  const base = sight({ clis: [cli("a", "working", { facts: { lastAnswer: "Started." } })], messages: [message("m000001", "answer", 0)] });

  it("finds nothing new in a CLI that just goes on working, however long", () => {
    const before = fingerprint(base);
    const later = sight({ clis: [cli("a", "working", { since: NOW - 7 * 3_600_000, facts: { lastAnswer: "Started.", for: 7 * 3_600_000 } })], messages: [message("m000001", "answer", 7 * 3_600_000)] });
    expect(fingerprint(later)).toBe(before);
    expect(checkDue(NOW - 8 * 3_600_000, before, later, NOW)).toBe(false);
  });

  it("doesn't look at a CLI that the person has stopped", () => {
    const stopped = (doing: SeenCli["facts"]["doing"], lastAnswer: string) => sight({ clis: [cli("a", doing, { stopped: true, facts: { lastAnswer } })] });
    expect(fingerprint(stopped("finished", "Done."))).toBe(fingerprint(stopped("working", "Started.")));
  });

  it.each<[string, WatchSight]>([
    ["a commit", { ...base, clis: [cli("a", "working", { head: "def", facts: { lastAnswer: "Started." } })] }],
    ["another answer", { ...base, clis: [cli("a", "working", { facts: { lastAnswer: "Done." } })] }],
    ["another state", { ...base, clis: [cli("a", "waiting", { facts: { lastAnswer: "Started." } })] }],
    ["a message that got its answer", { ...base, messages: [] }],
    ["a CLI that closed", { ...base, clis: [] }],
    ["a plan limit", { ...base, limits: [{ key: "x", name: "Codex · 5 hours", percent: 90, resetsAt: null }] }],
  ])("wakes Viby for %s, but not before half an hour", (_what, seen) => {
    const before = fingerprint(base);
    expect(checkDue(NOW - WATCH_CHECK_MS, before, seen, NOW)).toBe(true);
    expect(checkDue(NOW - WATCH_CHECK_MS + 1, before, seen, NOW)).toBe(false);
  });
});
