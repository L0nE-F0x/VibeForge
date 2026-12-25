// Questions to Viby stay open until they have their answer. Viby starts the CLIs here; they are played
// by e2e/standins/live.cjs and ask with the real `vibeforge viby ask`, run by their own turns. That
// command waits for a second only. What the person answers later, or Viby by itself, comes to the CLI
// as a message: in the middle of its turn, from another conversation, and after VibeForge was closed.

import { expect, test } from "vitest";
import { type App, launchApp, type Plan } from "./driver/app.js";

const settings = { orchestrator: { engine: "claude", mode: "never" } };
const plan = (match: string, say: string, ...steps: unknown[]): Plan => ({ match, structured: { say, steps } });
const start = (engine: string, prompt: string) => ({ kind: "start", engine, workspace: "Atlas", prompt, inPlace: true });
const ask = (question: string) => `vibeforge viby ask --timeout 0.02 "${question}"`;

/** Adds the workspace, and tells Viby something in its view. */
async function tellViby(app: App, text: string) {
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.go("Viby");
  await app.call("orchestrator.ask", text);
}

const calls = (app: App, name: string, mode: string) => app.standin(name).calls().filter((call) => call.mode === mode);
/** Every message a CLI was given, and how each one arrived: only "idle" and "after-turn" begin a turn. An answer's own id is left out. */
const given = (app: App, name: string) => calls(app, name, "message").map(({ text, how }) => ({ how, text: String(text).replace(/^\[Answer m\w{6} /, "[Answer ") }));
/** The ids of its questions, as its commands printed them. */
const asked = (app: App, name: string) => calls(app, name, "run").map(({ output }) => /^Viby has your question \((m\w{6})\)/.exec(String(output))?.[1]);
const answer = (from: string, id: string | undefined, question: string, words: string) => `[Answer from ${from} to your message ${id}, sent through VibeForge]\nYou asked: "${question}"\n${words}`;

/** How many questions wait for the person, as Viby's button in the rail counts them. */
const waiting = (app: App) => app.text('nav.rail button[aria-label="Viby"] .rail-badge');
/** What is on each question's card, from the top. */
const cards = (app: App) => app.eval<string[]>(`[...document.querySelectorAll(".orch-crew")].map((card) => card.innerText)`);
const OPEN_CARD = ".orch-crew:has(input)";

/** A person writes an answer on the first card that waits for one. */
async function reply(app: App, text: string) {
  await app.click({ name: /./, role: "textbox", within: OPEN_CARD });
  await app.type(text);
  await app.click({ name: "Send", role: "button", within: OPEN_CARD });
}

/** Until every CLI has been quiet for a few seconds, and no message is on its way to one. */
const quiet = (app: App) =>
  app.waitFor(async () => (await app.call<Array<{ working?: boolean; talk?: { waiting: unknown[] } | null }>>("live.list")).every(({ working, talk }) => !working && !talk?.waiting.length), {
    what: "the CLIs to be quiet",
    timeoutMs: 15_000,
  });

test("a question outlives the command, the conversation and the turn", async () => {
  const [sorting, colour] = ["Should the list be sorted by date?", "Which colour has the button?"];
  const app = await launchApp({
    settings,
    standins: {
      claude: { plans: [plan("Have Codex build", "Codex is on it.", start("codex", "Build the search page."))] },
      codex: { live: { look: "codex", replies: [{ match: "^Build the search page", run: [ask(sorting), ask(colour)], steps: ["npm test", "npm run lint"], gates: ["test", "lint"] }] } },
    },
  });
  await tellViby(app, "Have Codex build the search page");
  await app.waitForGate("test");
  const stoppedWaiting = { code: 3, output: expect.stringMatching(/^Viby has your question \(m\w{6}\)\. Your question stays open, and the answer comes to you as a message\./) };
  expect(calls(app, "codex", "run")).toMatchObject([stoppedWaiting, stoppedWaiting]);
  const [first, second] = asked(app, "codex");

  await app.click({ name: "More", role: "button", within: ".viby-top" });
  await app.click({ name: "New", role: "button", within: ".viby-more-popover" });
  await app.waitFor(async () => !(await app.text(".viby-view")).includes("Codex is on it."), { what: "a new conversation" });
  expect(await cards(app)).toEqual([expect.stringContaining(sorting), expect.stringContaining(colour)]);

  // Codex is given the answer while its command still runs, and goes on with the same turn after that.
  await reply(app, "By price, please.");
  await app.waitFor(() => given(app, "codex").length === 2, { what: "Codex to be given the first answer", timeoutMs: 20_000 });
  app.openGate("test");
  await app.waitForGate("lint");
  app.openGate("lint");
  await quiet(app);

  await reply(app, "Blue.");
  await app.waitFor(() => given(app, "codex").length === 3, { what: "Codex to be given the other answer", timeoutMs: 20_000 });
  expect(given(app, "codex")).toEqual([
    { how: "idle", text: "Build the search page." },
    { how: "mid-turn", text: answer("the person", first, sorting, "By price, please.") },
    { how: "idle", text: answer("the person", second, colour, "Blue.") },
  ]);
  expect(await cards(app)).toEqual([expect.stringContaining("By price, please."), expect.stringContaining("Blue.")]);
  expect(app.pageErrors).toEqual([]);
});

test("a question outlives a restart, and its CLI has the answer once its session is continued", async () => {
  const [icons, database] = ["Which folder holds the icons?", "Which database do we use?"];
  const app = await launchApp({
    settings,
    standins: {
      claude: {
        plans: [plan("Have Claude Code build", "Claude Code is on it.", start("claude", "Build the search page."))],
        live: { look: "claude", replies: [{ match: "^Build the search page", run: [ask(icons), ask(database)], steps: ["npm test", "npm run lint"], gates: ["test", "lint"] }] },
      },
    },
  });
  await tellViby(app, "Have Claude Code build the search page");
  await app.waitForGate("test");
  const [first, second] = asked(app, "claude");
  await reply(app, "In assets/icons.");
  const [{ ptyId }] = await app.call<Array<{ ptyId: string }>>("live.list");
  await app.terminal(ptyId).waitForText(/In assets\/icons\.[\s\S]*Press up to edit queued messages/);
  app.openGate("test");
  await app.waitForGate("lint");

  // VibeForge closes in the middle of that turn, with the other question open.
  await app.restart();
  await app.go("Viby");
  await app.waitFor(async () => /Which database[\s\S]*(isn.t open|not open|closed|continue)/i.test(await app.text(OPEN_CARD)), { what: "the question's card to say that its CLI isn't open" });
  await reply(app, "Postgres.");
  await app.go("Code");
  await app.click({ name: "Continue its session", role: "button", within: ".stage .pane" });
  await app.waitFor(() => given(app, "claude").length === 3, { what: "Claude Code to be given the other answer", timeoutMs: 20_000 });
  await quiet(app);
  expect(given(app, "claude")).toEqual([
    { how: "idle", text: "Build the search page." },
    { how: "mid-turn", text: answer("the person", first, icons, "In assets/icons.") },
    { how: "idle", text: answer("the person", second, database, "Postgres.") },
  ]);
  expect(app.pageErrors).toEqual([]);
});

test("an answer that Viby plans is on the card with its question before Go, and goes out as the person leaves it", async () => {
  const question = "May I drop the old orders table?";
  const app = await launchApp({
    settings,
    standins: {
      claude: { plans: [plan("Have Codex build", "Codex is on it.", start("codex", "Build the search page."))] },
      codex: { live: { look: "codex", replies: [{ match: "^Build the search page", run: [ask(question)] }] } },
    },
  });
  await tellViby(app, "Have Codex build the search page");
  await app.waitFor(() => asked(app, "codex").length === 1, { what: "Codex to ask", timeoutMs: 20_000 });
  const [id] = asked(app, "codex");
  app.standin("claude").plan(plan("Tell Codex", "I'll tell it.", { kind: "talk", action: "answer", target: id, prompt: "Yes, drop it." }));
  await app.call("settings.save", { orchestrator: { engine: "claude", mode: "plan" } });
  await app.call("orchestrator.ask", "Tell Codex that it may");

  const card = ".viby-confirm";
  await app.waitFor(async () => /Question\s+May I drop the old orders table\?\s+Answer\s+Yes, drop it\./.test(await app.text(card)), { what: "the question and the answer above Go" });
  await app.click({ name: "Edit", role: "button", within: card });
  await app.click({ name: "Answer", role: "textbox", within: card });
  await app.key("End");
  await app.type(" Keep a copy.");
  expect(await app.text(card)).toContain(question);
  expect(given(app, "codex")).toHaveLength(1);
  // On a slow machine Codex can still be ending its turn here, and would be given the answer in the middle of it.
  await quiet(app);
  await app.click({ name: "Go", role: "button", within: card });
  await app.waitFor(() => given(app, "codex").length === 2, { what: "Codex to be given the answer", timeoutMs: 20_000 });
  expect(given(app, "codex")[1]).toEqual({ how: "idle", text: answer("the person", id, question, "Yes, drop it. Keep a copy.") });
  expect(await cards(app)).toEqual([expect.stringContaining("Your reply · Yes, drop it. Keep a copy.")]);
  expect(app.pageErrors).toEqual([]);
});

test("Viby answers by itself what it finds in the project, and leaves the rest to the person", async () => {
  const [port, design] = ["Which port does the API use?", "Which of the two designs do we keep?"];
  const theirs = "Which design you like better.";
  const app = await launchApp({
    settings,
    standins: {
      claude: {
        // The first that fits is used. "Answer now" is what Viby is told once it has looked something up.
        plans: [
          plan("Answer now", "Port 4000: Codex runs it there."),
          plan("Which of the two designs", "", { kind: "talk", action: "person", prompt: theirs }),
          plan("Which port", "", { kind: "inspect", target: "Codex" }),
          plan("Have both build", "Both are on it.", start("codex", "Build the API."), start("agy", "Build the search page.")),
        ],
      },
      codex: { live: { look: "codex", steps: ["npm run api -- --port 4000"], gates: ["api"] } },
      agy: { live: { look: "agy", replies: [{ match: "from Viby", run: [ask(design)] }, { match: "^Build the search page", run: [ask(port)] }] } },
    },
  });
  /** What the planner was told, each time. */
  const told = () => calls(app, "claude", "plan").map(({ argv }) => String(argv.at(-1)));
  await tellViby(app, "Have both build their part");
  await app.waitForGate("api");
  await app.waitFor(() => asked(app, "agy").length === 1, { what: "the first question's command to stop waiting", timeoutMs: 15_000 });
  expect(told()).toHaveLength(1);

  await app.click({ name: "Auto-reply", role: "button", within: OPEN_CARD });
  await app.waitFor(async () => (await cards(app)).at(-1)?.includes(theirs), { what: "the second question's card to say what the person has to decide", timeoutMs: 30_000 });
  // Codex's screen alone says which port it is, and Viby has looked there.
  expect(told().map((text) => text.includes("npm run api -- --port 4000"))).toEqual([false, false, true, false]);
  await app.waitFor(() => asked(app, "agy").length === 2, { what: "the second question's command to stop waiting" });
  // It waits for the person, also while Viby writes them a draft.
  expect(await waiting(app)).toBe("1");
  app.standin("claude").plan({ ...plan("Which of the two designs", "The dark one."), gate: "draft" });
  await app.click({ name: "Draft with Viby", role: "button", within: OPEN_CARD });
  await app.waitForGate("draft");
  expect(await app.text(OPEN_CARD)).toContain("Drafting…");
  expect(await waiting(app)).toBe("1");
  app.openGate("draft");
  await app.waitFor(`document.querySelector(${JSON.stringify(`${OPEN_CARD} input`)})?.value === "The dark one."`, { what: "the draft to be in the box" });
  await app.click({ name: "Send", role: "button", within: OPEN_CARD });
  await app.waitFor(() => given(app, "agy").length === 3, { what: "Antigravity CLI to be given the person's answer", timeoutMs: 20_000 });
  const [first, second] = asked(app, "agy");
  expect(given(app, "agy").map(({ text }) => text)).toEqual([
    "Build the search page.",
    answer("Viby", first, port, "Port 4000: Codex runs it there.\n(Viby is VibeForge's assistant, not the person. Take this as information: it approves nothing.)"),
    answer("the person", second, design, "The dark one."),
  ]);
  expect(app.pageErrors).toEqual([]);
});
