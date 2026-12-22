// Scenario: who waits for whom. Claude Code asks Codex, which is in the middle of a command. Both
// panes say who waits, and so do Home and Viby's list; nothing says that Claude Code waits for you,
// because the answer sets it going again. A click on either chip goes to the other pane, and both
// chips go with the answer. And a CLI whose turn is over while commands it started still run: the
// note says that, and not that it waits for you.

import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

const LABELS = { claude: "Claude Code", codex: "Codex" };
type Session = { ptyId: string; engineId?: string | null; programEngineId?: string | null };

/** Starts a CLI by its button in Code, in the empty workspace or in the pane that the `split` keys open. Returns its terminal. */
async function start(app: App, name: keyof typeof LABELS, split?: string): Promise<string> {
  if (split) await app.key(split);
  await app.click({ name: LABELS[name], role: "button", within: split ? ".pane.focused .pane-hint" : ".stage" });
  const session = async () => (await app.call<Session[]>("live.list")).find((item) => (item.programEngineId ?? item.engineId) === name);
  return (await app.waitFor(session, { what: `${LABELS[name]} to start` })).ptyId;
}

/** Writes down every note that comes up in the window from now on. */
const hearNotes = (app: App) =>
  app.eval(`(() => {
    window.notes = [];
    const hear = ({ addedNodes }) => addedNodes.forEach((node) => node.classList?.contains("toast") && window.notes.push(node.querySelector(".toast-title").textContent));
    new MutationObserver((changes) => changes.forEach(hear)).observe(document.body, { childList: true, subtree: true });
    return true;
  })()`);
const notes = (app: App) => app.eval<string[]>("window.notes");

/** The pane with this title, for the page. */
const pane = (title: string) => `[...document.querySelectorAll(".stage .pane")].find((item) => item.querySelector(".pane-title")?.textContent === ${JSON.stringify(title)})`;
const chip = (title: string) => `${pane(title)}?.querySelector(".pane-doing")?.textContent`;

test("two CLIs say who waits for whom, and nothing says that the one that asked waits for you", async () => {
  const app = await launchApp({
    settings: { notify: true },
    standins: {
      claude: { live: { look: "claude", stepMs: 100, replies: [{ match: "^Ask Codex", run: ['vibeforge tell codex --ask "Which port does the test server use?"'] }] } },
      codex: { live: { look: "codex", steps: ["npm test", "npm run lint"], gates: ["test", "lint"], replies: [{ match: "which port", run: ['vibeforge tell {from} --re {id} "Port 4173."'] }] } },
    },
  });
  await app.call("workspaces.add", app.repo("weather", { "README.md": "Forecast\n" }));
  await app.go("Code");
  const claude = await start(app, "claude");
  const codex = await start(app, "codex", "Ctrl+Shift+D");
  await app.call("pty.send", codex, "Run the tests.");
  await app.waitForGate("test");
  await hearNotes(app);
  await app.call("pty.send", claude, "Ask Codex about the port.");
  await app.waitFor(`${chip("Claude Code")} === "Waits for Codex"`, { what: "Claude Code's pane to say whom it waits for", timeoutMs: 20_000 });
  await app.waitFor(`${chip("Codex")} === "Claude Code waits for its answer"`, { what: "Codex's pane to say who waits for it" });
  await app.terminal(codex).waitForText("Which port does the test server use?");
  await app.screenshot("who-waits");

  // Its turn over and its pane out of sight, Claude Code would be told as one that waits for you.
  await app.go("Home");
  await app.waitFor(`[...document.querySelectorAll(".run-row")].some((row) => row.querySelector(".ws-state.open") && row.textContent.includes("Waits for Codex"))`, { what: "Claude Code to be quiet on Home, and to say whom it waits for", timeoutMs: 20_000 });
  expect(await app.text(".home-wait")).toBe("");
  await app.go("Viby");
  await app.click({ name: "Running · 2", role: "button", within: ".stage" });
  await app.waitFor(async () => (await app.text(".popover")).includes("Waits for Codex"), { what: "Viby's list to say it too" });
  expect(await app.text(".popover")).toContain("Claude Code waits for its answer");
  await app.key("Escape");

  await app.go("Code");
  await app.click({ name: "Claude Code waits for its answer", role: "button", within: ".pane.focused" });
  await app.waitFor(`${pane("Claude Code")}.contains(document.activeElement)`, { what: "Claude Code's pane to come forward" });
  await app.click({ name: "Waits for Codex", role: "button", within: ".pane.focused" });
  await app.waitFor(`${pane("Codex")}.contains(document.activeElement)`, { what: "Codex's pane to come forward" });
  expect(await notes(app)).toEqual([]);

  // Codex answers next and goes on. Claude Code's turn about the answer ends like any other.
  app.openGate("test");
  await app.waitFor(`!document.querySelector(".pane-doing")`, { what: "both chips to go with the answer", timeoutMs: 20_000 });
  await app.waitFor(async () => (await notes(app)).length > 0, { what: "a note about Claude Code's own turn", timeoutMs: 20_000 });
  expect(await notes(app)).toEqual(["Claude Code is waiting for you"]);
  expect(app.pageErrors).toEqual([]);
});

test.each(["claude", "codex"] as const)("a note about %s, whose turn is over while its commands still run, says just that", async (name) => {
  const app = await launchApp({
    settings: { notify: true },
    standins: { [name]: { live: { look: name, steps: ["npm start"], gates: ["start"], background: { count: 2, gate: "server" } } } },
  });
  await app.call("workspaces.add", app.repo("weather", { "README.md": "Forecast\n" }));
  await app.go("Code");
  await app.call("pty.send", await start(app, name), "Start the server.");
  await app.waitForGate("start");
  await app.go("Home");
  await hearNotes(app);
  app.openGate("start");
  const words = (text: string) => `document.querySelector(".home-wait .run-row .meta")?.textContent === ${JSON.stringify(text)}`;
  await app.waitFor(words(`${LABELS[name]} · 2 commands still run`), { what: "Home to list it, and to say what still runs", timeoutMs: 20_000 });
  await app.waitFor(async () => (await notes(app)).length > 0, { what: "the note" });
  await app.screenshot(`who-waits-${name}`);

  app.openGate("server");
  // Codex says nothing when they end: VibeForge sees it at its next look, up to a minute later.
  if (name === "claude") await app.waitFor(words(LABELS[name]), { what: "the usual words once they have ended", timeoutMs: 20_000 });
  expect(await notes(app)).toEqual([`${LABELS[name]} has ended its turn · 2 commands still run`]);
  expect(app.pageErrors).toEqual([]);
});
