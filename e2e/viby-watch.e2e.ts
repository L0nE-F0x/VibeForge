// Viby on watch in the built app, from the form to the report. The CLIs are played by
// e2e/standins/live.cjs, and Viby thinks with the stand-in for Claude Code, which picks its plan by
// the end of what it is told: the watch's log. What happened is gathered for 5 to 20 seconds before
// Viby is woken, and two wakes are at least 30 seconds apart, so the waits here are long ones.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp, type Plan, type Standin } from "./driver/app.js";

const LABELS = { claude: "Claude Code", codex: "Codex" };
type Name = keyof typeof LABELS;
type Session = { ptyId: string; runId: string | null; engineId?: string | null; programEngineId?: string | null; working?: boolean };

const GOAL = "The search page is finished, with its tests";
const WAKE_MS = 60_000;
const plan = (match: string, say: string, ...steps: unknown[]): Plan => ({ match, structured: { say, steps } });
const tell = (name: Name, prompt: string) => ({ kind: "tell", target: LABELS[name], prompt });

/** The app in Code, on a workspace called Atlas, with Claude Code to think for Viby. */
async function launch(standins: Record<string, Standin>): Promise<App> {
  const app = await launchApp({ settings: { orchestrator: { engine: "claude", mode: "never" } }, standins });
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.go("Code");
  return app;
}

const calls = (app: App, name: Name, mode: string) => app.standin(name).calls().filter((call) => call.mode === mode);
/** Every message a CLI was given, and how each one arrived. */
const given = (app: App, name: Name) => calls(app, name, "message").map(({ text, how }) => ({ how, text: String(text) }));
/** A message from Viby, as it arrives. */
const fromViby = (words: string) => ({ how: "idle", text: expect.stringMatching(new RegExp(`^\\[Message m\\w{6} from Viby, sent through VibeForge\\]\\n${words}\\n[\\s\\S]*Viby keeps watch while the person is away\\.`)) });
/** How often Viby was woken. */
const wakes = (app: App) => calls(app, "claude", "plan").length;

const sessionOf = async (app: App, name: Name) => (await app.call<Session[]>("live.list")).find((item) => (item.programEngineId ?? item.engineId) === name);
/** VibeForge has read from a CLI's own log which session it is in, so it can open that very one again. */
const known = (app: App, name: Name) =>
  app.waitFor(
    async () => {
      const runId = (await sessionOf(app, name))?.runId;
      return runId && (await app.call<{ run: { resumeArgs?: string[] } }>("runs.get", runId)).run.resumeArgs?.length;
    },
    { what: `VibeForge to know ${LABELS[name]}'s session`, timeoutMs: 20_000 },
  );

/** Starts a CLI by its button in Code, in the empty workspace or in the pane that the `split` keys open. Returns its terminal. */
async function start(app: App, name: Name, split?: string): Promise<string> {
  if (split) await app.key(split);
  await app.click({ name: LABELS[name], role: "button", within: split ? ".pane.focused .pane-hint" : ".stage" });
  await app.waitFor(() => calls(app, name, "live").length === 1, { what: `${LABELS[name]} to start` });
  return (await app.waitFor(() => sessionOf(app, name), { what: `VibeForge to see ${LABELS[name]}` })).ptyId;
}

/** The form, from the header of Viby's view or from its bar, with the caret in the goal. */
async function openForm(app: App, within = ".viby-top") {
  await app.click({ name: "Keep watch", role: "button", within });
  await app.waitFor(`document.activeElement?.matches(".watch-form textarea")`, { what: "the form, with the caret in the goal" });
}

async function leaveForm(app: App) {
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".watch-form")`, { what: "the form to close" });
}

/** Starts the watch the form has, over both CLIs. */
async function startWatch(app: App) {
  for (const label of Object.values(LABELS)) {
    const ticked = await app.eval<boolean>(`[...document.querySelectorAll(".watch-pick:has(:checked)")].some((row) => row.innerText.startsWith(${JSON.stringify(label)}))`);
    if (!ticked) await app.click({ name: new RegExp(`^${label} · Atlas`), role: "checkbox", within: ".watch-form" });
  }
  await app.click({ name: "Start watch", role: "button", within: ".modal" });
  await app.waitFor(async () => /^On watch until [\s\S]*2 CLIs[\s\S]*Stop$/.test(await strip(app)), { what: "the watch to be on" });
}

const strip = (app: App) => app.text(".watch-strip");
const waits = (app: App, words: string) => app.waitFor(async () => (await strip(app)).includes(words), { what: `the strip to say "${words}"`, timeoutMs: WAKE_MS });
const openStrip = (app: App) => app.click({ name: /^On watch until/, role: "button", within: ".watch-strip" });

test("Viby has one CLI go on, leaves the other one's approval to the person, and Stop ends it with a report", async () => {
  const app = await launch({
    claude: {
      plans: [plan("The search page is there", "The page is there, its tests were missing.", tell("codex", "Now write the tests of the search page."))],
      live: { look: "claude", steps: ["npm run deploy"], gates: ["deploy"], prompts: [{ step: 1, show: "approval" }] },
    },
    codex: {
      live: {
        look: "codex",
        replies: [
          { match: "^Build the search page", say: "The search page is there.", steps: ["npm run build"], gates: ["build"] },
          { match: "Now write the tests", say: "The tests pass.", steps: ["npm test"], gates: ["test"] },
        ],
      },
    },
  });
  const claude = await start(app, "claude");
  const codex = await start(app, "codex", "Ctrl+Shift+D");
  await app.call("pty.send", codex, "Build the search page.");
  await app.waitForGate("build");
  await app.waitFor(async () => (await sessionOf(app, "codex"))?.working, { what: "Codex to be at work" });

  // The one at work is ticked. Nothing starts without a goal, nor by an Enter in it.
  await app.go("Viby");
  await openForm(app);
  expect(await app.eval(`[...document.querySelectorAll(".watch-pick:has(:checked)")].map((row) => row.innerText)`)).toEqual([expect.stringMatching(/^Codex · Atlas/)]);
  expect(await app.eval(`[...document.querySelectorAll(".modal-foot button")].at(-1).disabled`)).toBe(true);
  await app.type(GOAL);
  await app.key("Enter");
  expect(await app.eval(`document.querySelector(".watch-form textarea").value`)).toBe(`${GOAL}\n`);
  await leaveForm(app);
  expect(await strip(app)).toBe("");

  // What was written is still there the next time.
  await openForm(app);
  expect(await app.eval(`document.querySelector(".watch-form textarea").value`)).toBe(`${GOAL}\n`);
  await startWatch(app);

  await app.call("pty.send", claude, "Put the site online.");
  await waits(app, "1 waits for you");
  app.openGate("build");
  await app.waitForGate("test", WAKE_MS);
  expect(given(app, "codex")).toEqual([{ how: "idle", text: "Build the search page." }, fromViby("Now write the tests of the search page\\.")]);
  // The approval alone didn't wake it.
  expect(wakes(app)).toBe(1);

  // The other views have the eye and the number. The strip opens to the rest, and leads to the approval.
  await app.go("Home");
  expect(await app.eval(`Boolean(document.querySelector("nav.rail [aria-description^='Viby is on watch until'][aria-description$='1 waits for you'] .rail-eye.waiting"))`)).toBe(true);
  await app.go("Viby");
  await openStrip(app);
  await app.waitFor(async () => /Codex · Atlas\s+Working/.test(await app.text(".watch-details")), { what: "Codex to be at work again" });
  expect(await app.text(".watch-details")).toMatch(
    /Claude Code · Atlas asks in its terminal: .*npm run deploy[\s\S]*Codex · Atlas\s+Working[\s\S]*Nothing[\s\S]*its tests were missing\.[\s\S]*I wrote to Codex · Atlas: Now write the tests of the search page\.[\s\S]*Codex · Atlas ended its turn: The search page is there\./i,
  );
  await app.click({ name: /asks in its terminal/, role: "button", within: ".watch-details" });
  await app.waitFor(`document.querySelector(".stage .pane.focused .pane-title")?.textContent === "Claude Code"`, { what: "the terminal with the approval" });

  await app.go("Viby");
  await app.click({ name: "Stop", role: "button", within: ".watch-strip" });
  await app.waitFor(async () => (await app.text(".viby-view")).includes("You stopped my watch."), { what: "the report" });
  expect(await app.text(".viby-view")).toMatch(/You stopped my watch\. I looked after Claude Code, Codex in Atlas[\s\S]*Waiting for you:\s+Claude Code asks in its terminal: [\s\S]*What I did:\s+I wrote to Codex: Now write the tests of the search page\./);
  expect(await strip(app)).toBe("");
  expect(fs.existsSync(path.join(app.paths.data, "watch.json"))).toBe(false);

  // Codex ends its next turn, and Claude Code still asks. Neither is Viby's any more.
  app.openGate("test");
  await app.terminal(codex).waitForText("The tests pass.");
  await app.waitFor(async () => (await sessionOf(app, "codex"))?.working === false, { what: "Codex to be quiet", timeoutMs: 20_000 });
  expect(wakes(app)).toBe(1);
  expect(given(app, "codex")).toHaveLength(2);
  expect(given(app, "claude")).toEqual([{ how: "idle", text: "Put the site online." }]);
  expect(await app.terminal(claude).read()).toContain("Do you want to proceed?");
  expect(app.pageErrors).toEqual([]);
}, 180_000);

test("a watch goes on after a restart: its CLIs open again by themselves, and Viby has one go on", async () => {
  const app = await launch({
    claude: {
      plans: [plan("VibeForge started again", "", tell("codex", "Please go on with the search page."))],
      live: { look: "claude", steps: ["npm run lint"], gates: ["lint"] },
    },
    codex: {
      live: {
        look: "codex",
        replies: [
          { match: "^Build the search page", steps: ["npm run build"], gates: ["build"] },
          { match: "Please go on", steps: ["npm test"], gates: ["test"] },
        ],
      },
    },
  });
  const claude = await start(app, "claude");
  const codex = await start(app, "codex", "Ctrl+Shift+D");
  await app.call("pty.send", claude, "Check the search page.");
  await app.call("pty.send", codex, "Build the search page.");
  await app.waitForGate("lint");
  await app.waitForGate("build");
  await known(app, "claude");
  await known(app, "codex");
  await app.go("Viby");
  await openForm(app);
  await app.type(GOAL);
  await startWatch(app);
  const until = await app.text(".watch-strip strong");

  // VibeForge closes while both are at work.
  await app.restart();
  await app.waitFor(async () => (await app.text(".toasts")).includes("Reopening 2 CLI sessions Viby keeps watch over"), { what: "the note about the CLIs that open again", timeoutMs: 20_000 });
  await app.go("Viby");
  await app.waitFor(async () => /^On watch until [\s\S]*2 CLIs/.test(await strip(app)), { what: "the strip after the restart" });
  expect(await app.text(".watch-strip strong")).toBe(until);

  await app.waitForGate("test", WAKE_MS);
  for (const name of ["claude", "codex"] as const) {
    const [first, again, ...more] = calls(app, name, "live");
    expect(again.argv).toContain(first.session);
    expect(more).toEqual([]);
  }
  expect(given(app, "codex")).toEqual([{ how: "idle", text: "Build the search page." }, fromViby("Please go on with the search page\\.")]);
  expect(given(app, "claude")).toEqual([{ how: "idle", text: "Check the search page." }]);
  await openStrip(app);
  await app.waitFor(async () => /Codex · Atlas\s+Working[\s\S]*I wrote to Codex · Atlas: Please go on with the search page\./.test(await app.text(".watch-details")), { what: "the strip to say that Codex goes on" });
  expect(app.pageErrors).toEqual([]);
}, 180_000);

test("a watch from Viby's bar: a question it leaves to the person is a click away there, and the message box stays in reach", async () => {
  const question = "Which of the two designs do we keep?";
  const app = await launch({
    claude: {
      plans: [plan("Which of the two designs", "")],
      live: { look: "claude", steps: ["npm run deploy"], gates: ["deploy"], prompts: [{ step: 1, show: "approval" }] },
    },
    codex: { live: { look: "codex", replies: [{ match: "^Build the search page", run: [`vibeforge viby ask --timeout 0.02 "${question}"`], steps: ["npm run build"], gates: ["build"] }] } },
  });
  const claude = await start(app, "claude");
  const codex = await start(app, "codex", "Ctrl+Shift+D");
  await app.go("Home");
  await app.key("Ctrl+Shift+O");
  await app.waitFor(`Boolean(document.querySelector(".orch-bar"))`, { what: "Viby's bar" });
  // Escape leaves the form, and not the bar under it.
  await openForm(app, ".orch-bar");
  await leaveForm(app);
  await openForm(app, ".orch-bar");
  await app.type(GOAL);
  await startWatch(app);
  await app.call("pty.send", claude, "Put the site online.");
  await waits(app, "1 waits for you");

  // Until Viby has thought about the question, its card says who sees to it.
  await app.call("pty.send", codex, "Build the search page.");
  await app.waitFor(async () => (await app.text(".orch-crew")).includes("Viby is on watch and sees to this."), { what: "the card to say that Viby sees to it" });
  await waits(app, "2 wait for you");
  expect(await app.text(".orch-crew")).not.toContain("Viby is on watch");
  // The question's card and what the watch says of it count once.
  expect(await app.eval(`[...document.querySelectorAll("nav.rail .rail-btn:has(.rail-eye) .rail-badge")].map((badge) => badge.textContent)`)).toEqual(["2", "2"]);

  await app.eval(`document.querySelector(".orch-bar .watch-head").focus()`);
  await app.key("Enter");
  await app.waitFor(`Boolean(document.querySelector(".orch-bar .watch-details"))`, { what: "the strip to open" });
  expect(
    await app.eval(`(() => {
      const bar = document.querySelector(".orch-bar").getBoundingClientRect();
      const box = document.querySelector(".orch-bar textarea").getBoundingClientRect();
      return box.height > 0 && box.top >= bar.top && box.bottom <= Math.min(bar.bottom, innerHeight);
    })()`),
  ).toBe(true);
  await app.click({ name: /Which of the two designs/, role: "button", within: ".orch-bar .watch-details" });
  await app.waitFor(`document.activeElement?.matches(".orch-bar .orch-crew input")`, { what: "the caret in the question's card" });
  await app.type("The dark one.");
  await app.key("Enter");
  await app.waitFor(() => given(app, "codex").at(-1)?.text.endsWith("The dark one."), { what: "Codex to have the answer", timeoutMs: 20_000 });
  await waits(app, "1 waits for you");
  expect(app.pageErrors).toEqual([]);
}, 180_000);
