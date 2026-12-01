import { describe, expect, it } from "vitest";
import { isPhoneKey, PHONE_KEYS, sameMenu, screenMenu } from "../../src/core/companion-keys.js";

// The screens below are what the CLIs draw when they stop to ask, as the phone receives them.
const ANTIGRAVITY = `Requesting permission for:
   node --env-file=.env tools/voice/voice.mjs

Run this command?
> 1. Yes, run command
  2. Yes, and always allow in this conversation for commands that start with 'node --env-file=.env
tools/voice/voice.mjs'
  3. Yes, and always allow for commands that start with 'node --env-file=.env tools/voice/voice.mjs'
(Persist to settings.json)
  4. No, cancel

  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command
esc to cancel
auto · Gemini 4 Neon · xhigh
`;

const CLAUDE = `⏺ Bash(npm test)
  ⎿  Running…

╭──────────────────────────────────────────────────────────────╮
│ Bash command                                                 │
│                                                              │
│   npm test                                                   │
│                                                              │
│ Do you want to proceed?                                      │
│ ❯ 1. Yes                                                     │
│   2. Yes, and don't ask again for npm test commands          │
│   3. No, and tell Claude what to do differently (esc)        │
╰──────────────────────────────────────────────────────────────╯
`;

const GEMINI = `Allow execution of: 'git status'?

 ● 1. Yes, allow once
   2. Yes, allow always
   3. No, suggest changes (esc)
`;

describe("the answers a CLI waits on, read off its screen", () => {
  it("reads Antigravity's menu, with its wrapped options, as four answers", () => {
    const menu = screenMenu(ANTIGRAVITY);
    expect(menu?.choices.map((choice) => choice.key)).toEqual(["1", "2", "3", "4"]);
    expect(menu?.choices[0].label).toBe("Yes, run command");
    expect(menu?.choices[3].label).toBe("No, cancel");
    expect(menu?.selected).toBe("1");
  });

  it("reads Claude Code's menu inside its box, and Gemini's", () => {
    const claude = screenMenu(CLAUDE);
    expect(claude?.choices).toEqual([
      { key: "1", label: "Yes" },
      { key: "2", label: "Yes, and don't ask again for npm test commands" },
      { key: "3", label: "No, and tell Claude what to do differently (esc)" },
    ]);
    expect(claude?.selected).toBe("1");
    const gemini = screenMenu(GEMINI);
    expect(gemini?.choices).toHaveLength(3);
    expect(gemini?.selected).toBe("1");
  });

  it("follows the highlight when it has moved", () => {
    const moved = CLAUDE.replace("│ ❯ 1. Yes ", "│   1. Yes ").replace("│   2. Yes, and", "│ ❯ 2. Yes, and");
    expect(screenMenu(moved)?.selected).toBe("2");
  });

  it("never takes a numbered list in an answer for a menu: nothing is highlighted in it", () => {
    const answer = `⏺ Here is the plan:
  1. Fix the tests
  2. Update the docs
  3. Ship it

> `;
    expect(screenMenu(answer)).toBeNull();
  });

  it("ignores a menu that has scrolled up out of the way, and a numbering that doesn't run 1, 2, 3", () => {
    expect(screenMenu(`${CLAUDE}${"output line\n".repeat(20)}`)).toBeNull();
    expect(screenMenu("❯ 1. Yes\n  3. No\n")).toBeNull();
    expect(screenMenu("❯ 2. Yes\n  3. No\n")).toBeNull();
    // Only one option is not a choice to make.
    expect(screenMenu("❯ 1. Continue\n")).toBeNull();
  });

  it("takes the last menu on the screen when an earlier one is still visible", () => {
    const menu = screenMenu(`❯ 1. Old\n  2. Older\n\nsome output\n\n${GEMINI}`);
    expect(menu?.choices[0].label).toBe("Yes, allow once");
  });

  it("starts again at a new 1, and drops a menu broken up by too much in between", () => {
    expect(screenMenu("  1. A\n❯ 1. Yes\n  2. No\n")?.choices.map((choice) => choice.label)).toEqual(["Yes", "No"]);
    expect(screenMenu("❯ 1. Yes\na\nb\nc\nd\ne\n  2. No\n")).toBeNull();
  });

  it("offers Yes and No for a y/n question near the bottom, and nothing for a quiet prompt", () => {
    expect(screenMenu("Overwrite package.json? (y/n) ")).toEqual({ choices: [{ key: "y", label: "" }, { key: "n", label: "" }], selected: null });
    expect(screenMenu("Continue? [Y/n]")?.choices.map((choice) => choice.key)).toEqual(["y", "n"]);
    expect(screenMenu(`Proceed? (y/n)\n${"line\n".repeat(8)}`)).toBeNull();
    expect(screenMenu("> ")).toBeNull();
    expect(screenMenu("")).toBeNull();
  });

  it("knows the same menu read twice, and a different one", () => {
    expect(sameMenu(screenMenu(CLAUDE), screenMenu(CLAUDE.replace("❯ 1", "  1").replace("│   3", "│ ❯ 3")))).toBe(true);
    expect(sameMenu(screenMenu(CLAUDE), screenMenu(GEMINI))).toBe(false);
    expect(sameMenu(screenMenu(CLAUDE), null)).toBe(false);
    expect(sameMenu(screenMenu(GEMINI), screenMenu(GEMINI.replace("allow always", "allow for this session")))).toBe(false);
  });
});

describe("the keys a phone may press", () => {
  it("are a fixed list: no raw bytes, nothing from an object's prototype", () => {
    expect(isPhoneKey("enter")).toBe(true);
    expect(isPhoneKey("9")).toBe(true);
    for (const key of ["0", "10", "\r", "toString", "constructor", "", null, undefined, 1]) expect(isPhoneKey(key)).toBe(false);
    expect(PHONE_KEYS.esc).toBe("\x1b");
    expect(PHONE_KEYS.y).toBe("y\r");
  });
});
