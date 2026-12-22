// Scenario: a CLI asks Viby something while you are away, and you answer on the phone. The phone's page
// is drawn again at every poll: the words you type and the box's focus, and with it the keyboard, outlast
// that. With the keyboard up the box and its Send stay in sight. The reply reaches the command that still
// waits for it, and a question you dismiss is closed there too.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";
import { freePort, openPhone } from "./driver/phone.js";

const BOX = ".orch-note textarea";

test("a CLI's question to Viby is answered from the phone, and another one dismissed", { timeout: 120_000 }, async () => {
  const port = await freePort();
  const cli = (id: string, label: string, script: string) => ({ id, label, bin: "/bin/bash", args: ["-c", script, id], promptArgs: ["{prompt}"] });
  const start = (engine: string, prompt: string) => ({ kind: "start", engine, workspace: "Atlas", prompt, inPlace: true });
  const app = await launchApp({
    mainProcess: true,
    settings: { companion: { enabled: true, port }, orchestrator: { engine: "claude", mode: "never" } },
    engines: [
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
      cli("tester", "Test Runner", 'vibeforge viby ask "Which view needs a test?" > "$HOME/first"; vibeforge viby ask "Which screen size?" > "$HOME/second" 2>&1'),
      cli("writer", "Writer", 'vibeforge viby status "The docs build."; read -r'),
    ],
    standins: { claude: { plans: [
      { match: "Build the docs", structured: { say: "Building them.", steps: [start("writer", "Build the docs.")] } },
      { match: "Check the merged branch", structured: { say: "Checking it.", steps: [start("tester", "Check search and layout.")] } },
    ] } },
  });
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  const { evaluate, send, shows, size, tap, errors } = await openPhone(app, port);
  const says = (text: string) => shows(`document.querySelector(".orch-turns")?.innerText.includes(${JSON.stringify(text)})`, `the phone to say "${text}"`);

  // The question shows on Viby's tab while another page is open.
  await app.call("orchestrator.ask", "Check the merged branch in Atlas with Test Runner");
  await shows(`document.body.dataset.view === "desk" && document.querySelector('[data-tab="maestro"] .tab-badge')?.textContent === "1"`, "the question to count on Viby's tab");
  await tap('[data-tab="maestro"]');
  await says("Which view needs a test?");

  await tap(BOX);
  await shows(`(window.box = document.activeElement)?.matches(${JSON.stringify(BOX)})`, "the box to have the focus");
  await send("Input.insertText", { text: "The search panel." });
  // Another CLI starts meanwhile and reports: every card is drawn again, but not under your fingers.
  await app.call("orchestrator.ask", "Build the docs in Atlas with Writer");
  await says("The docs build.");
  expect(await evaluate(`document.activeElement === window.box && window.box.isConnected && window.box.value`)).toBe("The search panel.");

  // The keyboard comes up, as Chrome on Android shows it: the page gets shorter.
  await size(380);
  await shows(
    `(() => { const { top, bottom } = document.querySelector(".orch-turns").getBoundingClientRect(); const inSight = (node) => { const box = node.getBoundingClientRect(); return box.top >= top && box.bottom <= bottom; }; return inSight(window.box) && inSight(document.querySelector('[data-act="answer"]')) && !document.querySelector(".orch-composer").offsetHeight; })()`,
    "the box and its Send to be in sight above the keyboard",
  );
  await send("Input.insertText", { text: " And the filters." });
  await tap('[data-act="answer"]');
  await says("Your reply · The search panel. And the filters.");
  const wrote = (name: string) => fs.readFileSync(path.join(app.paths.home, name), "utf8");
  await app.waitFor(() => wrote("first") === "Reply from the person in Viby\nThe search panel. And the filters.\n", { what: "the CLI to have the reply" });

  await says("Which screen size?");
  await size(640);
  await tap('[data-act="dismiss"]');
  await says("Closed without a reply");
  await app.waitFor(() => wrote("second").includes("The person closed the question without an answer."), { what: "the CLI to hear that nobody answers" });
  await shows(`!document.querySelector(${JSON.stringify(BOX)}) && !document.querySelector('[data-tab="maestro"] .tab-badge')?.textContent`, "nothing to wait on the phone any more");
  expect(await errors()).toEqual([]);
  expect(app.pageErrors).toEqual([]);
});
