// Scenario: questions that a CLI has open with Viby. Each has its own card. What you type on one stays
// there while you look elsewhere and other cards come in, also when a draft you asked for arrives late,
// and Enter sends it once. It stays in sight for as long as it is open, also in the bar. A note says
// that a CLI asks, but not while its card is on screen anyway. After a restart a card says that its CLI
// is closed; an answer waits for it, and once it is continued Viby drafts for it again.

import { expect, test } from "vitest";
import { type App, launchApp, type Plan } from "./driver/app.js";

const PORT = "Which port should the API use?";
const SIZES = "Which screen sizes should I test?";
const PAGE = "Which page comes first?";
const HOST = "Which host is that on?";

/** The card of an open question. */
const card = (question: string) => `.orch-crew[aria-label=${JSON.stringify(question)}]`;
const box = (question: string) => `document.querySelector(${JSON.stringify(`${card(question)} input`)})`;
const answered = (question: string, answer: string) => `[...document.querySelectorAll(".orch-crew")].some((item) => item.textContent.startsWith(${JSON.stringify(`${question}Your reply · ${answer}`)}))`;

/** Codex, started by Viby. It asks Viby whatever it is told to ask, and reports four times when told to. */
async function withCodex(plans: Plan[] = []): Promise<{ app: App; ask: (question: string) => Promise<void>; report: () => Promise<void>; heard: (answer: string) => number }> {
  const app = await launchApp({
    settings: { notify: true, orchestrator: { engine: "claude", mode: "never" } },
    standins: {
      claude: { plans: [...plans, { match: "new search page", structured: { say: "Codex builds it.", steps: [{ kind: "start", engine: "codex", workspace: "Atlas", prompt: "Build the search page.", inPlace: true }] } }] },
      codex: { live: { look: "codex", stepMs: 100, replies: [
        ...[PORT, SIZES, PAGE, HOST].map((question) => ({ match: `Ask Viby: ${question.slice(0, -1)}`, run: [`vibeforge tell viby --ask "${question}"`] })),
        { match: "Tell Viby how it goes", run: [1, 2, 3, 4].map((step) => `vibeforge viby status "Step ${step} is done."`) },
      ] } },
    },
  });
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.call("orchestrator.ask", "Atlas needs a new search page");
  const { ptyId } = await app.waitFor(async () => (await app.call<Array<{ ptyId: string; engineId?: string }>>("live.list")).find((session) => session.engineId === "codex"), { what: "Viby to start Codex", timeoutMs: 20_000 });
  return {
    app,
    ask: (question) => app.call("pty.send", ptyId, `Ask Viby: ${question}`),
    report: () => app.call("pty.send", ptyId, "Tell Viby how it goes."),
    heard: (answer) => app.standin("codex").calls().filter((entry) => entry.mode === "message" && JSON.stringify(entry).includes(answer)).length,
  };
}

test("each question has its own card, which keeps what you type until Enter sends it", async () => {
  const { app, ask, report, heard } = await withCodex([{ match: "screen sizes", gate: "draft", structured: { say: "Phones first.", steps: [] } }]);
  const toasts = () => app.text(".toasts");

  // Elsewhere in the window a note says so, and leads to the card.
  await ask(PORT);
  await app.waitFor(async () => (await toasts()).includes(PORT), { what: "the note about the first question", timeoutMs: 20_000 });
  expect(await toasts()).toContain("Codex in Atlas has a question.");
  await app.eval(`[...document.querySelectorAll(".toast")].find((note) => note.textContent.includes(${JSON.stringify(PORT)})).querySelector("button").click()`);
  await app.click({ name: "Reply to this CLI", role: "textbox", within: card(PORT) });
  await app.type("Port 4000");

  // Another card comes in below. The first box keeps its words and the keys.
  await ask(SIZES);
  await app.waitFor(`Boolean(${box(SIZES)})`, { what: "the second question's card", timeoutMs: 20_000 });
  expect(await app.eval(`document.activeElement === ${box(PORT)}`)).toBe(true);
  await app.type(", please");
  // Auto-reply is Codex's, so only its newest question has the switch.
  expect(await app.has({ name: "Auto-reply", role: "button", within: card(PORT) })).toBe(false);
  expect(await app.has({ name: "Auto-reply", role: "button", within: card(SIZES) })).toBe(true);

  // Viby thinks of a draft while you begin to write yourself: yours stays.
  await app.click({ name: "Draft with Viby", role: "button", within: card(SIZES) });
  await app.waitForGate("draft");
  await app.click({ name: "Reply to this CLI", role: "textbox", within: card(SIZES) });
  await app.type("Tablets");
  // The Enter that takes a word from an input method isn't meant for the card.
  await app.send("Input.imeSetComposition", { text: " first", selectionStart: 6, selectionEnd: 6 });
  await app.key("Enter");
  await app.insertText(" first");
  app.openGate("draft");
  await app.waitFor(`Boolean([...document.querySelectorAll(${JSON.stringify(`${card(SIZES)} button`)})].find((button) => button.textContent === "Draft with Viby")?.disabled)`, { what: "the draft to be there" });
  expect(await app.eval(`${box(SIZES)}.value`)).toBe("Tablets first");
  await app.key("Enter");
  await app.key("Enter");
  await app.waitFor(answered(SIZES, "Tablets first"), { what: "the reply on its card" });

  // The other one's words are still there after a look elsewhere.
  await app.go("Home");
  await app.go("Viby");
  await app.waitFor(`${box(PORT)}?.value === "Port 4000, please"`, { what: "what was typed before" });
  await app.click({ name: "Reply to this CLI", role: "textbox", within: card(PORT) });
  await app.key("Enter");
  await app.waitFor(answered(PORT, "Port 4000, please"), { what: "the first question's reply" });
  await app.waitFor(() => heard("Tablets first") > 0 && heard("Port 4000, please") > 0, { what: "Codex to have both answers", timeoutMs: 20_000 });
  expect([heard("Tablets"), heard("Port 4000, please")]).toEqual([1, 1]);

  // Viby's bar shows the conversation too. Without it, there is a note again: the first since the one above.
  await app.go("Home");
  await app.key("Ctrl+Shift+O");
  await app.waitFor(`Boolean(document.querySelector(".orch-bar"))`, { what: "Viby's bar" });
  await ask(PAGE);
  await app.waitFor(`Boolean(${box(PAGE)})`, { what: "the third question's card in the bar", timeoutMs: 20_000 });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".orch-bar")`, { what: "the bar to close" });
  await ask(HOST);
  await app.waitFor(async () => (await toasts()).includes(HOST), { what: "the note about the last question", timeoutMs: 20_000 });
  for (const question of [PORT, SIZES, PAGE]) expect(await toasts()).not.toContain(question);

  // The bar shows only the latest of the conversation. An open question stays there all the same, and then its reply.
  await report();
  await app.key("Ctrl+Shift+O");
  await app.waitFor(`Boolean(document.querySelector(".orch-bar")?.textContent.includes("Step 4 is done."))`, { what: "the last report in the bar", timeoutMs: 20_000 });
  expect(await app.eval(answered(PORT, "Port 4000, please"))).toBe(false);
  await app.click({ name: "Reply to this CLI", role: "textbox", within: card(PAGE) });
  await app.type("The start page");
  await app.key("Enter");
  await app.waitFor(answered(PAGE, "The start page"), { what: "the third question's reply in the bar" });
  expect(app.pageErrors).toEqual([]);
});

test("after a restart a question is still there, its answer waits for the CLI, and Viby drafts for it again once it is back", async () => {
  const { app, ask, heard } = await withCodex();
  for (const question of [PORT, SIZES]) {
    await ask(question);
    await app.waitFor(async () => (await app.text(".toasts")).includes(question), { what: `the note about "${question}"`, timeoutMs: 20_000 });
  }
  await app.restart();
  await app.go("Viby");
  await app.waitFor(`Boolean(${box(PORT)} && ${box(SIZES)})`, { what: "both cards after the restart" });
  for (const question of [PORT, SIZES]) {
    expect(await app.text(card(question))).toContain("Codex closed with VibeForge. Your reply goes in once you continue its session.");
    for (const name of ["Draft with Viby", "Auto-reply"]) expect(await app.has({ name, role: "button", within: card(question) })).toBe(false);
  }
  await app.click({ name: "Reply to this CLI", role: "textbox", within: card(PORT) });
  await app.type("Port 4000");
  await app.key("Enter");
  await app.waitFor(answered(PORT, "Port 4000"), { what: "the reply on its card" });
  expect(heard("Port 4000")).toBe(0);

  await app.click({ name: "Continue all", role: "button", within: ".toasts" });
  await app.waitFor(() => heard("Port 4000") > 0, { what: "Codex to have the answer", timeoutMs: 20_000 });
  await app.waitFor(() => app.has({ name: "Draft with Viby", role: "button", within: card(SIZES) }), { what: "the other card to offer a draft" });
  expect(await app.has({ name: "Auto-reply", role: "button", within: card(SIZES) })).toBe(true);
  expect(await app.text(card(SIZES))).not.toContain("closed with VibeForge");
  expect(heard("Port 4000")).toBe(1);
  expect(app.pageErrors).toEqual([]);
});
