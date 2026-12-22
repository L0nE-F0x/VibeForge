import { describe, expect, it } from "vitest";
import { promptAnswer, promptWords, readPromptMenu } from "../../src/shared/prompt-menu.js";

const line = "─".repeat(80);
const dashes = "╌".repeat(80);

// As the CLIs drew them on 2026-12-22 (Claude Code 2.1.354, Codex 0.178.0, Antigravity CLI 1.5.32).
const claude = [
  "● Bash(touch lab.txt)",
  "  ⎿  Waiting…",
  "",
  line,
  " Bash command",
  " Create empty lab.txt file",
  "",
  dashes,
  " touch lab.txt",
  dashes,
  "",
  " Do you want to proceed?",
  " ❯ 1. Yes",
  "   2. Yes, and always allow access to",
  "      ~/work/shop from this project",
  "   3. Yes, and switch to auto mode · auto mode handles these prompts for you",
  "   4. No",
  "",
  " tab to amend · ctrl+x r to report unwanted prompt · esc to cancel",
];
const codex = [
  "› Run the shell command touch lab.txt in the current folder, once.",
  "",
  "    ▸ Running touch lab.txt",
  "",
  "",
  "",
  "  Would you like to run the following command?",
  "",
  "  Environment: local",
  "",
  "  Reason: May I create lab.txt in the current folder?",
  "",
  "  $ touch lab.txt",
  "",
  "",
  `${"› 1. Yes, proceed (y)".padEnd(80)}`,
  "  2. Yes, and don't ask again for commands that start with `touch lab.txt` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
];
const agy = [
  "● Ran (touch lab.txt) (ctrl+o to expand)",
  "",
  "Command",
  line,
  "",
  "Requesting permission for:",
  "   touch lab.txt",
  "",
  "Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation for commands that start with 'touch'",
  "  3. Yes, and always allow for commands that start with 'touch' (Persist to settings.json)",
  "  4. No, cancel",
  "",
  "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  "esc to cancel                                             Gemini Helium · low",
];
const trust = ["Accessing workspace:", "", "/home/me/shop", "", "Do you trust the contents of this project?", "", "Antigravity CLI requires permission to read, edit, and execute files here.", "", "> Yes, I trust this folder", "  No, exit", "", "  ↑/↓ Navigate · enter Confirm"];
const question = [
  "❯ [Message from Tester, sent through VibeForge]",
  "  Which colour do I like, red or blue?",
  "",
  line,
  "  Ask · Colour",
  "",
  "  Which colour do you like, red or blue?",
  "  ❯ 1. Red",
  "       Red",
  "    2. Blue",
  "       Blue",
  "    3. Type something else",
  "",
  "  ↑/↓ to navigate · enter to select · esc to cancel",
];

const read = (screen: string[]) => readPromptMenu(screen)!;
const labels = (screen: string[]) => read(screen).options.map((option) => option.label);
const says = (screen: string[], said: string) => {
  const menu = read(screen);
  return menu.options[promptAnswer(menu, said)]?.label ?? null;
};

describe("reading a prompt's menu", () => {
  it("finds what each CLI asks, its answers and the one that is highlighted", () => {
    expect(read(claude).asks).toEqual(["Bash command", "Create empty lab.txt file", "touch lab.txt", "Do you want to proceed?"]);
    expect(labels(claude)).toEqual(["Yes", "Yes, and always allow access to", "Yes, and switch to auto mode · auto mode handles these prompts for you", "No"]);
    expect(read(codex).asks).toEqual(["Would you like to run the following command?", "Environment: local", "Reason: May I create lab.txt in the current folder?", "$ touch lab.txt"]);
    expect(labels(codex)).toHaveLength(3);
    expect(read(agy).asks).toEqual(["Requesting permission for:", "touch lab.txt", "Run this command?"]);
    expect(labels(agy)).toHaveLength(4);
    expect(read(trust)).toMatchObject({ options: [{ number: null, label: "Yes, I trust this folder" }, { number: null, label: "No, exit" }], at: 0 });
    expect(read(trust).asks).toContain("Do you trust the contents of this project?");
    expect(read(question)).toMatchObject({ asks: ["Ask · Colour", "Which colour do you like, red or blue?"], at: 0 });
    expect(labels(question)).toEqual(["Red", "Blue", "Type something else"]);
  });

  it("has the rows from the question to the last answer, for checking that nothing moved", () => {
    const { rows } = read(claude);
    expect(rows[0]).toBe(" Bash command");
    expect(rows.at(-1)).toBe("   4. No");
    expect(read(codex).rows.at(-1)).toBe("  3. No, and tell Codex what to do differently (esc)");
    expect(read(question).rows.at(-1)).toBe("    3. Type something else");
  });

  it("follows the highlight, in a menu with numbers and in one without", () => {
    const moved = (screen: string[], from: string, to: string, mark: string) => screen.map((row) => row.replace(`${mark} ${from}`, `  ${from}`).replace(`  ${to}`, `${mark} ${to}`));
    expect(read(moved(claude, "1. Yes", "4. No", "❯"))).toMatchObject({ at: 3, options: [{ label: "Yes" }, {}, {}, { label: "No" }] });
    expect(read(moved(trust, "Yes, I", "No, exit", ">"))).toMatchObject({ at: 1, options: [{ label: "Yes, I trust this folder" }, { label: "No, exit" }] });
  });

  it("sees none in an input box, in a list of what was said, or where nothing is marked", () => {
    expect(readPromptMenu([line, "❯ ", line, "  ? for shortcuts"])).toBeNull();
    expect(readPromptMenu(["❯ Please run the tests", "", "● Done. Next steps:", "  1. Push it", "  2. Open a pull request", "", line, "❯ ", line])).toBeNull();
    expect(readPromptMenu(["Do you want to go on? (y/n)"])).toBeNull();
    // One it was asked about, or that scrolled up: the input box is back.
    expect(readPromptMenu([...claude, "", line, "❯ ", line])).toBeNull();
    expect(readPromptMenu(["● Done.", "  Nothing is left to do."])).toBeNull();
    expect(readPromptMenu([])).toBeNull();
  });

  it("reads one that has a box around it, and one whose first answer isn't the highlighted one", () => {
    const boxed = ["╭──────────────────────╮", "│ Overwrite notes.md?  │", "│   1. Yes             │", "│ ❯ 2. No              │", "╰──────────────────────╯"];
    expect(read(boxed)).toMatchObject({ asks: ["Overwrite notes.md?"], options: [{ label: "Yes" }, { label: "No" }], at: 1 });
  });
});

describe("what a prompt asks, in one line", () => {
  it("joins what stands above the answers", () => {
    expect(promptWords(read(claude), 200)).toBe("Bash command · Create empty lab.txt file · touch lab.txt · Do you want to proceed?");
  });

  it("keeps the start and the question when it is too long", () => {
    const long = [line, ` rm -rf ${"build/".repeat(60)}`, "", " Do you want to proceed?", " ❯ 1. Yes", "   2. No"];
    const words = promptWords(read(long), 120);
    expect(words.length).toBeLessThanOrEqual(120);
    expect(words).toMatch(/^rm -rf build\/.*… · Do you want to proceed\?$/);
  });

  it("falls back on the highlighted answer when nothing stands above", () => {
    expect(promptWords(read([" ❯ 1. Update now", "   2. Skip"]), 100)).toBe("Update now");
  });
});

describe("which answer Viby gives", () => {
  it("says yes for this once, in each CLI", () => {
    expect([claude, codex, agy, trust].map((screen) => says(screen, "yes"))).toEqual(["Yes", "Yes, proceed (y)", "Yes, run command", "Yes, I trust this folder"]);
  });

  it("finds the no, wherever it is", () => {
    expect([claude, codex, agy, trust].map((screen) => says(screen, "no"))).toEqual(["No", "No, and tell Codex what to do differently (esc)", "No, cancel", "No, exit"]);
  });

  it("never picks an answer that holds for good, also not by its number", () => {
    for (const [screen, numbers] of [[claude, ["2", "3"]], [codex, ["2"]], [agy, ["2", "3"]]] as const) for (const number of numbers) expect(says(screen as string[], number)).toBeNull();
    for (const label of ["Yes, allow all edits during this session (shift+tab)", "Yes, for this session", "Yes, and remember this", "Always allow", "Yes, auto-accept edits", "Allow for the entire project", "Yes, and bypass permissions"]) {
      expect(says(["Edit a.ts?", `❯ 1. ${label}`, "  2. No"], "yes")).toBeNull();
      expect(says(["Edit a.ts?", `❯ 1. ${label}`, "  2. No"], "1")).toBeNull();
    }
    expect(says(claude, "1")).toBe("Yes");
  });

  it("answers a question by its number, and leaves what it can't match", () => {
    expect(says(question, "2")).toBe("Blue");
    expect(says(question, "yes")).toBeNull();
    expect(says(question, "7")).toBeNull();
    expect(says(trust, "2")).toBe("No, exit");
    expect(says(claude, "enter")).toBeNull();
  });
});
