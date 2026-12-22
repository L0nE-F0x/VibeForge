// Scenario: a CLI asks Viby something while you are away, and you answer on the phone. The phone's page
// is drawn again at every poll: the words you type and the box's focus, and with it the keyboard, outlast
// that. With the keyboard up the box and its Send stay in sight. The reply reaches the command that still
// waits for it, and a question you dismiss is closed there too. When you have Viby answer, the question
// and the answer are on the card before Go, and the answer goes out as you leave it there.

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

/** A port nothing listens on, never 4737: the installed VibeForge's phone page may be there. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

const BOX = ".orch-note textarea";
/** The card of a plan that waits for Go: the question a step answers, and the box with the answer. */
const ASKED = ".orch-plan.state-waiting .orch-asked";
const ANSWER = ".orch-plan.state-waiting textarea";

test("a CLI's questions to Viby are answered from the phone, by you and by a plan with Go, or dismissed", { timeout: 120_000 }, async () => {
  const port = await freePort();
  const cli = (id: string, label: string, script: string) => ({ id, label, bin: "/bin/bash", args: ["-c", script, id], promptArgs: ["{prompt}"] });
  const start = (engine: string, prompt: string) => ({ kind: "start", engine, workspace: "Atlas", prompt, inPlace: true });
  const app = await launchApp({
    mainProcess: true,
    settings: { companion: { enabled: true, port }, orchestrator: { engine: "claude", mode: "never" } },
    engines: [
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
      cli("tester", "Test Runner", 'vibeforge viby ask "Which view needs a test?" > "$HOME/first"; vibeforge viby ask "Which screen size?" > "$HOME/second" 2>&1; vibeforge viby ask "May I drop the old layout?" > "$HOME/third"'),
      cli("writer", "Writer", 'vibeforge viby status "The docs build."; read -r'),
    ],
    standins: { claude: { plans: [
      { match: "Build the docs", structured: { say: "Building them.", steps: [start("writer", "Build the docs.")] } },
      { match: "Check the merged branch", structured: { say: "Checking it.", steps: [start("tester", "Check search and layout.")] } },
    ] } },
  });
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.waitFor(async () => (await app.call<{ listening: boolean }>("companion.status")).listening, { what: "the phone page to be served" });
  const { companion } = await app.call<{ companion: { token: string } }>("settings.get");

  // The page as a phone opens it, in a window of its own that is touched instead of clicked.
  await app.main(`(async () => {
    const { BrowserWindow } = require("electron");
    const win = globalThis.__phone = new BrowserWindow({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: "e2e-phone" } });
    globalThis.__phoneErrors = [];
    win.webContents.on("console-message", (details) => { if (details.level === "error") globalThis.__phoneErrors.push(details.message); });
    await win.loadURL(${JSON.stringify(`http://127.0.0.1:${port}/`)});
    win.webContents.debugger.attach("1.3");
    return true;
  })()`);
  const phone = <T = unknown>(js: string) => app.main<T>(`globalThis.__phone.webContents.executeJavaScript(${JSON.stringify(js)})`);
  const send = (method: string, params: object) => app.main(`globalThis.__phone.webContents.debugger.sendCommand(${JSON.stringify(method)}, ${JSON.stringify(params)}).then(() => true)`);
  const shows = (check: string, what: string) => app.waitFor(() => phone<boolean>(check), { what });
  const size = async (height: number) => {
    await send("Emulation.setDeviceMetricsOverride", { width: 360, height, deviceScaleFactor: 1, mobile: true });
    await shows(`document.querySelector("#app").offsetHeight === ${height}`, `the page to be ${height} pixels high`);
  };
  /** With the keyboard up: all of these are in sight above it, and Viby's own box has made way. */
  const inSight = (selectors: string[], what: string) =>
    shows(
      `(() => { const { top, bottom } = document.querySelector(".orch-turns").getBoundingClientRect(); return ${JSON.stringify(selectors)}.every((selector) => { const box = document.querySelector(selector).getBoundingClientRect(); return box.top >= top && box.bottom <= bottom; }) && !document.querySelector(".orch-composer").offsetHeight; })()`,
      `${what} to be in sight above the keyboard`,
    );
  const says = (text: string) => shows(`document.querySelector(".orch-turns")?.innerText.includes(${JSON.stringify(text)})`, `the phone to say "${text}"`);
  /** Scrolls to the first element that matches and touches its middle, once nothing covers that. */
  const tap = async (selector: string) => {
    const at = await app.waitFor(
      () => phone<{ x: number; y: number } | null>(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); node?.scrollIntoView({ block: "nearest" }); const box = node?.getBoundingClientRect(); const at = box && { x: box.left + box.width / 2, y: box.top + box.height / 2 }; return at && node.contains(document.elementFromPoint(at.x, at.y)) ? at : null; })()`),
      { what: `${selector} to touch on the phone` },
    );
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };

  await size(640);
  await send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });

  await shows(`Boolean(document.querySelector(".pair-view input"))`, "the pairing page");
  await phone(`(() => { const input = document.querySelector(".pair-view input"); input.value = ${JSON.stringify(companion.token)}; input.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector(".pair-view button.btn").click(); })()`);
  await tap(".home-landing .home-enter");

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
  expect(await phone(`document.activeElement === window.box && window.box.isConnected && window.box.value`)).toBe("The search panel.");

  // The keyboard comes up, as Chrome on Android shows it: the page gets shorter.
  await size(380);
  await inSight([BOX, '[data-act="answer"]'], "the box and its Send");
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

  // You have Viby answer the last one, with Ask for everything on. It goes out in your name.
  await says("May I drop the old layout?");
  const { turns } = await app.call<{ turns: Array<{ note?: { question?: string; crew?: { pending: boolean } } }> }>("orchestrator.get");
  const target = turns.find(({ note }) => note?.crew?.pending)?.note?.question;
  app.standin("claude").plan({ match: "Tell Test Runner", structured: { say: "I'll tell it.", steps: [{ kind: "talk", action: "answer", target, prompt: "Yes, drop it." }] } });
  await app.call("settings.save", { orchestrator: { engine: "claude", mode: "plan" } });
  await app.call("orchestrator.ask", "Tell Test Runner that it may");
  await shows(`document.querySelector(${JSON.stringify(ASKED)})?.innerText === "May I drop the old layout?" && document.querySelector(${JSON.stringify(ANSWER)})?.value === "Yes, drop it."`, "the question and the answer to be on the card with Go");
  await tap(ANSWER);
  await size(380);
  await inSight([ASKED, ANSWER], "the question and the answer");
  await phone(`document.activeElement.setSelectionRange(99, 99)`);
  await send("Input.insertText", { text: " Keep a copy." });
  expect(wrote("third")).toBe("");
  await tap('[data-act="go"]');
  await says("Your reply · Yes, drop it. Keep a copy.");
  await app.waitFor(() => wrote("third") === "Reply from the person in Viby\nYes, drop it. Keep a copy.\n", { what: "the CLI to have the answer" });
  await shows(`!document.querySelector(${JSON.stringify(BOX)}) && !document.querySelector('[data-tab="maestro"] .tab-badge')?.textContent`, "nothing to wait on the phone any more");
  expect(await app.main(`globalThis.__phoneErrors`)).toEqual([]);
  expect(app.pageErrors).toEqual([]);
});
