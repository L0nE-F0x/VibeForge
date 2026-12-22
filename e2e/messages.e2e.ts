// Messages between CLIs in the middle of a turn. Claude Code, Codex and Antigravity CLI run side by
// side in a workspace, played by e2e/standins/live.cjs, and write to each other with the real
// `vibeforge tell`, run by their own turns. One that works is given a question right away and
// answers it without stopping. An approval prompt and a person's half sentence are left alone: the
// message goes in after that.

import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

const LABELS = { claude: "Claude Code", codex: "Codex", agy: "Antigravity CLI" };
type Session = { ptyId: string; engineId?: string | null; programEngineId?: string | null; working?: boolean; talk?: { waiting: unknown[] } | null };

/** Adds a workspace and opens it in Code. */
async function openWorkspace(app: App) {
  await app.call("workspaces.add", app.repo("weather", { "README.md": "Forecast\n" }));
  await app.go("Code");
}

/** Starts a CLI by its button in Code, in the empty workspace or in the pane that the `split` keys open. */
async function start(app: App, name: keyof typeof LABELS, split?: string) {
  const label = LABELS[name];
  if (split) await app.key(split);
  await app.click({ name: label, role: "button", within: split ? ".pane.focused .pane-hint" : ".stage" });
  const calls = (mode: string) => app.standin(name).calls().filter((call) => call.mode === mode);
  await app.waitFor(() => calls("live").length === 1, { what: `${label} to start` });
  const pane = `.pane[data-pane="${await app.eval<string>(`document.querySelector(".stage .pane.focused").dataset.pane`)}"]`;
  const session = async () => (await app.call<Session[]>("live.list")).find((item) => (item.programEngineId ?? item.engineId) === name);
  const { ptyId } = await app.waitFor(session, { what: `VibeForge to know ${label}` });
  return {
    screen: app.terminal(ptyId),
    /** A person clicks into its terminal and types. */
    async type(text: string) {
      const { x, y } = await app.eval<{ x: number; y: number }>(`(() => { const box = document.querySelector('${pane} .xterm-screen').getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
      await app.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
      await app.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
      await app.waitFor(`document.activeElement?.matches('${pane} .xterm-helper-textarea')`, { what: `${label}'s terminal to have focus` });
      await app.type(text);
    },
    /** Every message it was given, and how each one arrived. Only "idle" and "after-turn" begin a turn. */
    given: () => calls("message").map(({ text, how }) => ({ text, how })),
    /** What the commands in its turns printed. */
    printed: () => calls("run").map(({ output }) => output),
    /** Until VibeForge sees it at work, or quiet again a few seconds after its turn. */
    working: (yes: boolean) => app.waitFor(async () => Boolean((await session())?.working) === yes, { what: `${label} to be ${yes ? "working" : "quiet"}`, timeoutMs: 15_000 }),
    /** How many messages to it and from it still wait. */
    waiting: async () => (await session())?.talk?.waiting.length ?? 0,
  };
}

const question = (from: string, words: string) => ({ text: expect.stringMatching(new RegExp(`^\\[Question m\\w{6} from ${from}, sent through VibeForge\\]\\n${words}\\n`)), how: "mid-turn" });
const answer = (from: string, words: string) => ({ text: expect.stringMatching(new RegExp(`^\\[Answer m\\w{6} from ${from} to your message m\\w{6}, sent through VibeForge\\]\\n.*\\n${words}$`)), how: "mid-turn" });

test("CLIs that work are given a question at once, and answer it without stopping", async () => {
  const app = await launchApp({
    standins: {
      claude: {
        live: {
          look: "claude",
          replies: [
            {
              match: "^Ask the others",
              run: ['vibeforge tell codex --ask "Which port does the test server use?"', 'vibeforge tell agy --ask "Which folder holds the icons?"'],
              steps: ["npm run build"],
              gates: ["build"],
            },
          ],
        },
      },
      codex: { live: { look: "codex", steps: ["npm test", "npm run lint"], gates: ["test", "lint"], replies: [{ match: "which port", run: ['vibeforge tell {from} --re {id} "Port 4173."'] }] } },
      agy: { live: { look: "agy", steps: ["npm run icons", "npm run sizes"], gates: ["icons", "sizes"], replies: [{ match: "which folder", run: ['vibeforge tell {from} --re {id} "In assets/icons."'] }] } },
    },
  });
  await openWorkspace(app);
  const claude = await start(app, "claude");
  const codex = await start(app, "codex", "Ctrl+Shift+D");
  const agy = await start(app, "agy", "Ctrl+Shift+E");
  // Two get to work, and are held in the first command of their turns.
  await codex.type("Run the tests\n");
  await agy.type("Draw the icons\n");
  await app.waitForGate("test");
  await app.waitForGate("icons");
  await codex.working(true);
  await agy.working(true);

  await claude.type("Ask the others what you need\n");
  await app.waitForGate("build");
  expect(claude.printed()).toEqual([
    expect.stringMatching(/^Sent to codex \(m\w{6}\)\. Codex is working and reads it at its next step\. Its answer comes to you as a message\.\n$/),
    expect.stringMatching(/^Sent to agy \(m\w{6}\)\. Antigravity CLI is working and reads it at its next step\. Its answer comes to you as a message\.\n$/),
  ]);
  // Codex has it while that command still runs. Antigravity takes it as soon as the command is done.
  await app.waitFor(() => codex.given().length === 2, { what: "Codex to be given the question" });
  await agy.screen.waitForText("Sending to agent...");
  // Each answers next, and then goes on with the same turn: the gate behind the answer is its second command.
  app.openGate("icons");
  await app.waitForGate("sizes");
  app.openGate("test");
  await app.waitForGate("lint");

  // The asker is held in a command too, so Claude Code keeps both answers for the end of that.
  await claude.screen.waitForText(/In assets\/icons\.[\s\S]*Port 4173\.[\s\S]*Press up to edit queued messages/);
  for (const gate of ["build", "lint", "sizes"]) app.openGate(gate);
  for (const cli of [claude, codex, agy]) {
    await cli.working(false);
    expect(await cli.waiting()).toBe(0);
  }
  expect(codex.given()).toEqual([{ text: "Run the tests", how: "idle" }, question("Claude Code", "Which port does the test server use\\?")]);
  expect(agy.given()).toEqual([{ text: "Draw the icons", how: "idle" }, question("Claude Code", "Which folder holds the icons\\?")]);
  expect(claude.given()).toEqual([{ text: "Ask the others what you need", how: "idle" }, answer("Antigravity CLI", "In assets/icons\\."), answer("Codex", "Port 4173\\.")]);
  expect(app.pageErrors).toEqual([]);
});

test("a message leaves an approval prompt alone, and goes in once a person has answered it", async () => {
  const app = await launchApp({
    standins: {
      codex: { live: { look: "codex", steps: ["npm run deploy"], gates: ["deploy"], prompts: [{ step: 1, show: "approval" }] } },
      agy: { live: { look: "agy", replies: [{ match: "^Ask Codex", run: ['vibeforge tell codex --ask "Which branch goes out?"'] }] } },
    },
  });
  await openWorkspace(app);
  const codex = await start(app, "codex");
  const agy = await start(app, "agy", "Ctrl+Shift+D");
  await codex.type("Put the site online\n");
  await codex.screen.waitForText("1. Yes, proceed");
  await agy.type("Ask Codex for the branch\n");
  await app.waitFor(() => agy.printed().length === 1, { what: "the sender to hear about its message" });
  expect(agy.printed()[0]).toMatch(/^Waiting for codex \(m\w{6}\)\. Codex is waiting for a person to answer something in its terminal\. Your message goes in after that\. /);

  // The sender's turn is long over, and the prompt is still open with nothing typed into it.
  await agy.working(true);
  await agy.working(false);
  expect(await codex.waiting()).toBe(1);
  expect(await codex.screen.read()).toContain("1. Yes, proceed");
  expect(codex.given()).toEqual([{ text: "Put the site online", how: "idle" }]);

  await codex.type("\n");
  await app.waitFor(() => codex.given().length === 3, { what: "Codex to be given the question" });
  expect(codex.given().slice(1)).toEqual([{ text: "Yes, proceed", how: "approval" }, question("Antigravity CLI", "Which branch goes out\\?")]);
  await app.waitForGate("deploy");
  expect(app.pageErrors).toEqual([]);
});

test("a message waits for a person's half sentence, and goes in after it on its own", async () => {
  const app = await launchApp({
    standins: {
      claude: { live: { look: "claude", steps: ["npm test"], gates: ["test"] } },
      codex: { live: { look: "codex", replies: [{ match: "^Ask Claude Code", run: ['vibeforge tell claude --ask "Which port does the test server use?"'] }] } },
    },
  });
  await openWorkspace(app);
  const claude = await start(app, "claude");
  const codex = await start(app, "codex", "Ctrl+Shift+D");
  await claude.type("Fix the login test\n");
  await app.waitForGate("test");
  await claude.working(true);
  await claude.type("Also change the ");
  const draft = /^❯\s+Also change the\s*$/m;
  await claude.screen.waitForText(draft);
  await codex.type("Ask Claude Code for the port\n");
  await app.waitFor(() => codex.printed().length === 1, { what: "the sender to hear about its message" });
  expect(codex.printed()[0]).toMatch(/^Waiting for claude \(m\w{6}\)\. There is unsent text in Claude Code's prompt\. Your message goes in once that is sent or deleted\. /);

  // The sender's turn is long over, and the half sentence is as the person left it.
  await codex.working(true);
  await codex.working(false);
  expect(await claude.waiting()).toBe(1);
  expect(await claude.screen.read()).toMatch(draft);

  await claude.type("title\n");
  await claude.screen.waitForText(/Also change the title[\s\S]*Which port does the test server use\?[\s\S]*Press up to edit queued messages/);
  app.openGate("test");
  await app.waitFor(() => claude.given().length === 3, { what: "Claude Code to be given both" });
  expect(claude.given()).toEqual([
    { text: "Fix the login test", how: "idle" },
    { text: "Also change the title", how: "mid-turn" },
    question("Codex", "Which port does the test server use\\?"),
  ]);
  expect(app.pageErrors).toEqual([]);
});
