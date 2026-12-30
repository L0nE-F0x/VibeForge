import { describe, expect, it } from "vitest";
import { asksTrust, promptAnswer, promptText, promptWords, readPromptMenu, saysNo } from "../../src/shared/prompt-menu.js";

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

// Codex, when a hook is new to it, and its own menu for how much it may do.
const hooks = ["", "  Hooks need review", "  1 hook is new or changed.", "  Hooks can run outside the sandbox after you trust them.", "", "", "› 1. Review hooks", "  2. Trust all and continue", "  3. Continue without trusting (hooks won't run)", "", "  enter confirm · esc skip"];
const permissions = [
  "",
  "  Update Model Permissions",
  "",
  "",
  "› 1. Ask for approval  Read and edit workspace files and run commands, with approval required for internet access or",
  "                       edits outside the workspace",
  "  2. Approve for me    Only ask for actions detected as potentially unsafe",
  "  3. Full Access       Use with caution: Codex can edit files outside this workspace and access the internet without",
  "                       approval",
  "  4. Read Only         Read workspace files, with approval required for edits or internet access",
  "",
  "  enter select · esc back",
];

const read = (screen: string[]) => readPromptMenu(screen)!;
/** The same prompt with another command in it. */
const withCommand = (screen: string[], ...command: string[]) => {
  const at = screen.findLastIndex((row) => row.includes("touch lab.txt") && !row.includes("start with"));
  const indent = /^ */.exec(screen[at])![0];
  return [...screen.slice(0, at), ...command.map((row) => row && `${indent}${row}`), ...screen.slice(at + 1)];
};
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

  it("sees none in a list whose first answers have scrolled away: what they say isn't known", () => {
    expect(readPromptMenu(["   2. Green", " ❯ 3. Blue", "   4. Yellow"])).toBeNull();
    expect(readPromptMenu(["   1. Red", "   2. Green", " ❯ 3. Blue"])).toMatchObject({ at: 2 });
  });

  it("reads one that has a box around it, and one whose first answer isn't the highlighted one", () => {
    const boxed = ["╭──────────────────────╮", "│ Overwrite notes.md?  │", "│   1. Yes             │", "│ ❯ 2. No              │", "╰──────────────────────╯"];
    expect(read(boxed)).toMatchObject({ asks: ["Overwrite notes.md?"], options: [{ label: "Yes" }, { label: "No" }], at: 1 });
  });
});

describe("whether all that it asks was read", () => {
  it("is so for each CLI's own prompts", () => {
    for (const screen of [claude, codex, agy, question]) expect(read(screen).whole).toBe(true);
    expect(read(withCommand(claude, "npm test &&", "npm run build")).whole).toBe(true);
  });

  it.each([["claude", claude], ["codex", codex], ["agy", agy]])("isn't when the top of it has scrolled away, whatever is in the first row then (%s)", (_name, screen) => {
    const long = withCommand(screen, "git push origin main", ...Array.from({ length: 12 }, (_, n) => (n % 2 ? `echo step ${n}` : "")), "npm test");
    expect(read(long).asks).toContain("npm test");
    const first = long.findIndex((row) => row.includes("git push"));
    for (let from = first + 1; from <= first + 12; from += 1) expect(read(long.slice(from)).whole, `from ${long[from]}`).toBe(false);
  });

  it.each([["claude", claude], ["codex", codex], ["agy", agy]])("isn't when it stops at a gap that is part of the command (%s)", (_name, screen) => {
    const script = withCommand(screen, "python3 - <<'EOF'", "import os", "os.system('git push')", "", "", "print('Is it there?')", "EOF");
    expect(read(script).asks.join(" ")).not.toContain("git push");
    expect(read(script).whole).toBe(false);
  });

  it.each([["claude", claude], ["agy", agy]])("reads past a line that the command draws, up to the CLI's own (%s)", (_name, screen) => {
    const banner = withCommand(screen, "git push origin main", "cat > notes.txt <<'EOF'", "═".repeat(20), "Shop", "EOF");
    expect(read(banner)).toMatchObject({ whole: true, asks: expect.arrayContaining(["git push origin main"]) });
  });

  it("isn't when the CLI shows only the start of a long command", () => {
    for (const cut of ["npm run build && npm test && git …", "npm run build ..."]) expect(read(withCommand(agy, cut)).whole, cut).toBe(false);
    for (const more of ["… +12 lines", "+ 4 more lines (ctrl+g to expand)", "(3 more lines)"]) expect(read(withCommand(agy, "npm run build", more)).whole, more).toBe(false);
    // Commands that only look a little like it.
    for (const command of ["go test ./...", "tail -n 20 app.log", 'echo "Loading..."']) expect(read(withCommand(agy, command)).whole, command).toBe(true);
  });

  it("isn't for one that is longer than forty lines, however much of it there is on the screen", () => {
    const long = (count: number) => read([line, ...Array.from({ length: count }, (_, n) => ` echo ${n}`), " Do you want to proceed?", " ❯ 1. Yes", "   2. No"]);
    expect([long(30).whole, long(30).asks.length]).toEqual([true, 31]);
    expect([long(60).whole, long(60).asks.length]).toEqual([false, 40]);
  });

  it("isn't known of a menu with nothing above it", () => {
    expect(read([" ❯ 1. Update now", "   2. Skip"]).whole).toBe(false);
  });
});

describe("a question to trust something", () => {
  const claudes = ["", line, " Accessing workspace:", "", " ~/work/shop", "", " Quick safety check: Is this a project you created or one you trust? (Like your own code, or work from your team.)", "", " ❯ 1. Yes, I trust this folder", "   2. No, exit"];
  const codexs = ["", "  Trust this folder? Codex can read, edit, and run files here, and the project's own settings apply.", "", "› 1. Trust and continue", "  2. Exit"];

  it("is one about a folder, or about hooks that run from then on", () => {
    for (const screen of [trust, claudes, codexs, hooks]) expect(asksTrust(read(screen)), screen.join("\n")).toBe(true);
    expect(asksTrust(read(["", " Do you trust the files in this folder?", "", " ❯ 1. Yes, proceed", "   2. No, exit"]))).toBe(true);
    // Only its answer says so.
    expect(asksTrust(read(["", " Its settings can run commands. How do you want to go on?", "", " ❯ 1. Yes, I trust this folder", "   2. No, exit"]))).toBe(true);
  });

  it("isn't an approval, or another question", () => {
    for (const screen of [claude, codex, agy, question, permissions]) expect(asksTrust(read(screen))).toBe(false);
  });
});

describe("whether an answer says no", () => {
  it("is so for the word and for the number of the no", () => {
    for (const [screen, no] of [[claude, "4"], [codex, "3"], [agy, "4"], [trust, "2"]] as const) {
      expect([saysNo(read(screen), "no"), saysNo(read(screen), no), saysNo(read(screen), "Deny.")]).toEqual([true, true, true]);
      expect([saysNo(read(screen), "yes"), saysNo(read(screen), "1")]).toEqual([false, false]);
    }
  });

  it("isn't for what matches no answer, or one for good: that is no refusal, and nothing is pressed for it either", () => {
    expect([saysNo(read(question), "no"), saysNo(read(question), "2"), saysNo(read(claude), "2"), saysNo(read(claude), "enter")]).toEqual([false, false, false, false]);
  });
});

describe("a prompt as Viby reads it", () => {
  it("has the question and every answer", () => {
    expect(promptText(read(claude), 1100)).toBe(
      ["Bash command", "Create empty lab.txt file", "touch lab.txt", "Do you want to proceed?", "1. Yes", "2. Yes, and always allow access to ~/work/shop from this project", "3. Yes, and switch to auto mode · auto mode handles these prompts for you", "4. No"].join("\n"),
    );
    expect(promptText(read(trust), 1100)).toMatch(/\n1\. Yes, I trust this folder\n2\. No, exit$/);
  });

  it("is cut in the question when it is too long, never in the answers", () => {
    const text = promptText(read(withCommand(claude, ...Array.from({ length: 12 }, () => "npm test && ".repeat(9)))), 400);
    expect(text.length).toBeLessThanOrEqual(400);
    expect(text).toMatch(/^Bash command\n.*…\n1\. Yes\n.*\n4\. No$/s);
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

  it("truncates a long highlighted option when no question stands above", () => {
    const words = promptWords(read([` ❯ 1. ${"continue with ".repeat(20)}`, "   2. Skip"]), 140);
    expect(words.length).toBeLessThanOrEqual(140);
    expect(words).toMatch(/^continue with .*…$/);
  });

  it("truncates a single-line header without duplicating it", () => {
    const long = [line, ` ${"very long question ".repeat(15)}`, " ❯ 1. Yes", "   2. No"];
    const words = promptWords(read(long), 100);
    expect(words.length).toBeLessThanOrEqual(100);
    expect(words).toMatch(/…$/);
    expect(words).not.toContain("… · ");
  });

  it("ignores a marked numbered row with no label after stripping borders", () => {
    expect(readPromptMenu([" ❯ 1. |", "   2. Skip"])).toBeNull();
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
    // Codex would decide most of them by itself from then on, or all.
    for (const answer of ["yes", "2", "3"]) expect(says(permissions, answer), answer).toBeNull();
  });

  it("answers a question by its number, and leaves what it can't match", () => {
    expect(says(question, "2")).toBe("Blue");
    expect(says(question, "yes")).toBeNull();
    expect(says(question, "7")).toBeNull();
    expect(says(trust, "2")).toBe("No, exit");
    expect(says(claude, "enter")).toBeNull();
  });
});
