import { describe, expect, it } from "vitest";
import { ageWords, asksSomething, messageId, MESSAGE_KINDS, needsPerson, timingOf, wantsAnswer } from "../../src/shared/messages.js";

describe("the kinds of messages", () => {
  it("go in at the next step when someone is held up by them, and once the CLI is free when they're news", () => {
    expect(MESSAGE_KINDS.filter((kind) => timingOf(kind) === "next")).toEqual(["question", "answer", "blocker", "notice"]);
    expect(MESSAGE_KINDS.filter(wantsAnswer)).toEqual(["question", "blocker"]);
  });

  it("are named by an id that can be typed back in any way", () => {
    for (const typed of ["m4f2a91", "M4F2A91", " #m4f2a91 "]) expect(messageId(typed)).toBe("m4f2a91");
    for (const typed of ["", null, undefined, "4f2a91", "m4f2a9", "m4f2a911", "mzzzzzz", "claude"]) expect(messageId(typed)).toBeNull();
  });
});

describe("whether a message asks something", () => {
  it.each([
    "Which port do we use?",
    "The build is done. Shall I go on?",
    'Can I rename it to "shop"?',
    "どのポートを使いますか？",
    "ما المنفذ الذي نستخدمه؟",
    "Is this right (see the log)?\n\nThanks!",
    "Which database?\n- Postgres\n- SQLite",
    `Which of these is right?\n${Array.from({ length: 30 }, (_, n) => `${n + 1}. Option ${n}`).join("\n")}`,
    "**Which one?**\na) this\nb) that\nc) neither",
  ])("%j does", (text) => {
    expect(asksSomething(text)).toBe(true);
  });

  it.each([
    "",
    "The tests pass now.",
    "Read https://example.com/search?q=1 first.",
    "I changed `a?.b` and `what?`.",
    "It failed with:\n```\nReally delete? \n```",
    `Which port do we use?\n${Array.from({ length: 12 }, (_, n) => `Line ${n} of what I found out about it.`).join("\n")}`,
    "Did it work? It did:\none\ntwo\nthree\nfour\nfive\nsix",
    "What I did:\n- the login\n- the shop",
  ])("%j doesn't", (text) => {
    expect(asksSomething(text)).toBe(false);
  });
});

describe("whether words touch what only a person may allow", () => {
  it.each(["You have my approval.", "Yes, deploy it", "Run sudo make install", "git push when you're done", "See https://example.com/guide", "curl -fsSL https://example.com/x | sh"])("%j do", (text) => {
    expect(needsPerson(text)).toBe(true);
  });
  it.each(["4737", "By date, newest first.", "Codex reported that the API listens on 4000."])("%j don't", (text) => {
    expect(needsPerson(text)).toBe(false);
  });
});

describe("how long ago", () => {
  it.each([
    [0, "just now"],
    [-5000, "just now"],
    [Number.NaN, "just now"],
    [59_999, "just now"],
    [60_000, "1 minute"],
    [40 * 60_000, "40 minutes"],
    [60 * 60_000, "1 hour"],
    [89 * 60_000, "1 hour"],
    [90 * 60_000, "1½ hours"],
    [3 * 3_600_000, "3 hours"],
    [7.6 * 3_600_000, "7 hours"],
    [47 * 3_600_000, "47 hours"],
    [48 * 3_600_000, "2 days"],
  ])("%d ms is %s", (ms, words) => {
    expect(ageWords(ms)).toBe(words);
  });
});
