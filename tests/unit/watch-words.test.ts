import { describe, expect, it } from "vitest";
import { MainText } from "../../src/core/main-text.js";
import { formatApplyResult } from "../../src/core/service/orchestrator-utils.js";
import type { ApplyResult } from "../../src/core/worktrees.js";
import { watchReport, type Watch, type WatchAsk, type WatchEnd, type WatchEntry, type WatchReport, type WatchWhat } from "../../src/shared/watch.js";
import { watchLine, watchReportText, watchShort, watchTime, type WatchWords } from "../../src/shared/watch-words.js";
import { de } from "../../src/ui/i18n/de.js";
import { en } from "../../src/ui/i18n/en.js";
import { es } from "../../src/ui/i18n/es.js";
import { fr } from "../../src/ui/i18n/fr.js";
import { LANGUAGES } from "../../src/ui/i18n/index.js";
import { ja } from "../../src/ui/i18n/ja.js";
import { pt } from "../../src/ui/i18n/pt.js";
import { zh } from "../../src/ui/i18n/zh.js";

// What a watch says: every line, what waits for the person, and the report, in every language.

// All there are: a new one that isn't here fails the type check.
const WHATS = Object.keys({ finished: 0, prompt: 0, question: 0, late: 0, limit: 0, introduce: 0, lost: 0, stuck: 0, ring: 0, quota: 0, closed: 0, restart: 0, check: 0, alarm: 0, told: 0, answered: 0, letGoOn: 0, withdrew: 0, pressed: 0, merged: 0, discarded: 0, started: 0, later: 0, wants: 0, said: 0, problem: 0, changed: 0, gap: 0 } satisfies Record<WatchWhat, 0>) as WatchWhat[];
const ASKS = Object.keys({ prompt: 0, question: 0, limit: 0, introduce: 0, away: 0, person: 0, tell: 0, answer: 0, withdraw: 0, press: 0, merge: 0, discard: 0, start: 0, other: 0, asleep: 0 } satisfies Record<WatchAsk, 0>) as WatchAsk[];
const ENDS = Object.keys({ time: 0, stopped: 0, lockdown: 0, gone: 0 } satisfies Record<WatchEnd, 0>) as WatchEnd[];

const HOUR = 60 * 60_000;
const NOW = new Date(2026, 9, 2, 6, 0).getTime();
/** Every line there can be. What waits for the person, and what failed, have one for each thing it can be; Viby can also fail to be woken at all. */
const lines: WatchEntry[] = [{ at: NOW, what: "problem" }, ...WHATS.flatMap((what): WatchEntry[] => (what === "wants" || what === "problem" ? ASKS.map((ask) => ({ at: NOW, what, ask })) : [{ at: NOW, what }]))];

async function wordsIn(language: string): Promise<WatchWords> {
  const text = new MainText();
  await text.use(language, "");
  return text.watch();
}

/** A watch over these, with this in its log, that has just ended. */
function report(names: string[], log: Array<Partial<WatchEntry> & Pick<WatchEntry, "what">>, how: WatchEnd = "time"): WatchReport {
  const watch: Watch = {
    id: "w1",
    goal: "The search page is done.",
    from: NOW - 8 * HOUR,
    until: NOW,
    watched: names.map((label) => ({ runId: label, label, ptyId: null })),
    allowed: [],
    engineId: "claude",
    log: log.map((entry, i) => ({ at: NOW - HOUR + i, ...entry })),
    wakes: [],
    woken: 3,
    ended: { how, at: NOW },
  };
  return watchReport(watch);
}

describe("what a watch says", () => {
  it("asks for texts every language has, and there are none besides", () => {
    const asked = new Set<string>();
    const words: WatchWords = {
      language: "en",
      core: (text) => text,
      say(key) {
        asked.add(key);
        return key;
      },
    };
    for (const line of lines) for (const name of ["Codex", undefined]) watchLine({ ...line, name }, words, NOW);
    const busy = report(["Codex · shop"], [{ what: "finished" }, { what: "told" }, { what: "wants", ask: "merge", key: "k" }]);
    for (const some of ENDS.flatMap((how) => [{ ...busy, how }, report(["Codex · shop", "Codex · api"], [], how)])) {
      watchReportText(some, words);
      watchShort(some, words);
    }
    for (const catalog of [de, es, fr, ja, pt, zh]) for (const key of asked) expect(catalog).toHaveProperty([key]);
    // The title is the notification's, and "watch.ui." is the window's.
    expect([...asked].sort()).toEqual(Object.keys(en).filter((key) => /^watch\.(?!title$|ui\.)/.test(key)).sort());
  });

  it.each(LANGUAGES.map(({ code }) => code))("has a sentence for everything, also with nothing to say after its colon (%s)", async (language) => {
    const words = await wordsIn(language);
    for (const line of lines) {
      const about = `${line.what} ${line.ask ?? ""}`;
      expect(watchLine({ ...line, name: "Codex · shop", detail: "Should it go on?", why: "That copy is gone.", since: NOW - HOUR, due: NOW + HOUR }, words, NOW), about).toMatch(/^[^{}]+$/);
      // What Viby would do that has no name here is said by its detail, so that one is never without.
      if (line.ask !== "other") expect(watchLine({ ...line, name: "Codex · shop" }, words, NOW), about).not.toMatch(/[:：]\s*$/);
    }
  });

  it("keeps a CLI's reason of several lines on its line, with nothing in it that would be drawn", async () => {
    const words = await wordsIn("en");
    const line = { at: NOW, what: "problem", ask: "merge", name: "search", why: "git said:\n**fatal**: bad `object`\n" } as const;
    expect(watchLine(line, words, NOW)).toBe("This didn't work: merge the copy search (git said: fatal: bad 'object')");
  });

  it("says in the person's language what became of a merged copy, and why one couldn't be", async () => {
    const left = { folder: "/copies/search", files: ["notes/"] };
    const main = { branch: "main", upstream: "origin/main" };
    const many = ["a", "b", "c", "d", "e", "f"].map((name) => `${name}.txt`);
    const results: ApplyResult[] = [
      { files: [], conflicts: many, unresolved: many },
      { files: many, conflicts: many },
      { files: many, conflicts: [], left },
      ...[{}, { left }].flatMap((more) => [main, { ...main, alreadyUpToDate: true }].map((pulled) => ({ files: many, conflicts: [], pulled, ...more }))),
    ];
    const words = await wordsIn("de");
    const said = results.map((result) => watchLine({ at: NOW, what: "merged", name: "search", detail: formatApplyResult(result, "") }, words, NOW));
    expect(new Set(said).size).toBe(results.length);
    for (const line of said) expect(line).not.toMatch(/\b(?:the|copy|already|applied|until)\b/i);
    expect(watchLine({ at: NOW, what: "problem", ask: "merge", name: "search", why: "That copy is gone." }, words, NOW)).toContain(`(${de["core.orchCopyGone"]})`);
  });
});

describe("the report of a watch", () => {
  const night = [
    { what: "finished", name: "Claude Code · shop", detail: "Done." },
    { what: "finished", name: "Claude Code · shop", detail: "Done." },
    { what: "told", name: "Claude Code · shop", detail: "Write the tests next." },
    { what: "check" },
    { what: "wants", ask: "person", name: "Codex · shop (codex-2)", detail: "Should the old table go?", key: "person:1" },
    { what: "wants", ask: "question", name: "Codex · shop (codex-2)", detail: "Answered meanwhile." },
  ] satisfies Array<Partial<WatchEntry> & Pick<WatchEntry, "what">>;
  const text = (parts: Array<string | string[]>) => parts.map((part) => (Array.isArray(part) ? part.map((line) => `- ${line}`).join("\n") : part)).join("\n\n");

  it("says once where they all work, what waits, what Viby did and what happened, and leaves out the routine", async () => {
    const words = await wordsIn("en");
    expect(watchReportText(report(["Claude Code · shop", "Codex · shop (codex-2)"], night), words)).toBe(
      text([
        `My watch is over. I looked after Claude Code, Codex (codex-2) in shop from ${watchTime(NOW - 8 * HOUR, NOW, "en")} to ${watchTime(NOW, NOW, "en")}.`,
        "What it was for: The search page is done.",
        "Waiting for you:",
        ["Codex (codex-2): Should the old table go?"],
        "What I did:",
        ["I wrote to Claude Code: Write the tests next."],
        "What happened:",
        ["Claude Code ended its turn: Done. · 2×"],
        "Times I was woken: 3.",
      ]),
    );
  });

  it("keeps each project's name when they are in several, and has no heading with nothing under it", async () => {
    const words = await wordsIn("en");
    expect(watchReportText(report(["Claude Code · shop", "Codex · api"], [{ what: "closed", name: "Codex · api" }], "gone"), words)).toBe(
      text([
        `Every CLI on my watch has closed, so the watch is over. I looked after Claude Code · shop, Codex · api from ${watchTime(NOW - 8 * HOUR, NOW, "en")} to ${watchTime(NOW, NOW, "en")}.`,
        "What it was for: The search page is done.",
        "Nothing is waiting for you.",
        "What happened:",
        ["Codex · api closed."],
        "Times I was woken: 3.",
      ]),
    );
  });

  it("is one sentence for a notification: why it is over, and how much waits", async () => {
    const words = await wordsIn("de");
    const two = report(["Codex · shop"], [{ what: "wants", ask: "away", name: "Codex · shop", key: "a" }, { what: "wants", ask: "merge", name: "search", key: "b" }], "stopped");
    expect(watchShort(two, words)).toBe(`${de["watch.over.stopped"]} ${de["watch.over.needs"].replace("{count}", "2")}`);
    expect(watchShort({ ...two, needs: [], how: "time" }, words)).toBe(`${de["watch.over.time"]} ${de["watch.over.nothing"]}`);
  });
});
