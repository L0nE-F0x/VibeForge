// Scenario: messages between CLIs that wait. The first ones for a CLI in another workspace wait for
// you: a note says so and Code gets the dot, though that CLI has nothing to ask itself. The chip on the
// sender's title bar lists them, each with Send and Withdraw. By mouse: what happens in the list isn't
// the title bar's (no maximised pane, no dragged one), and a double click takes back one message, not
// two. By keyboard: Enter, Tab and Escape work as in other menus, and once the last message has gone in
// the list closes and the terminal has the keys. A chat, a task and a run have the same chip in their
// header while messages wait. One that waits for you is there in full, and a key that is held or
// pressed once more acts on neither the next message nor the terminal behind the list.

import { expect, test } from "vitest";
import { APP_OFF_LIMITS_SELECTOR } from "../src/shared/computer-use.js";
import { type App, launchApp } from "./driver/app.js";

const CHIP = ".pane-talk button.chip";
const tip = (view: string) => `[...document.querySelectorAll(".rail .rail-btn")].find((item) => item.textContent?.includes(${JSON.stringify(view)}))?.getAttribute("data-tip") ?? ""`;
/** The button that has the keys, and the message it belongs to: "Send: Which port?". */
const KEYS_ON = `(() => { const button = document.activeElement; const message = button?.closest(".pane-message"); return message ? button.textContent + ": " + message.querySelector(".truncate, .pane-message-text").textContent : null; })()`;
const terminalHasKeys = (name: string) => `document.activeElement?.classList.contains("xterm-helper-textarea") && document.activeElement.closest(".pane")?.querySelector(".pane-title")?.textContent === ${JSON.stringify(name)}`;
const CLAUDE_HAS_KEYS = terminalHasKeys("Claude Code");

const addWorkspace = async (app: App, name: string, files: Record<string, string> = {}) => {
  const repo = app.repo(name, { "README.md": `${name}\n`, ...files });
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string; path: string }> }>("workspaces.add", repo);
  return workspaces.find((item) => item.path === repo)!;
};

/** Presses the mouse on the first element that matches (`clickCount` 2: the second time in a double click), and lets go once `held` is so. */
async function press(app: App, selector: string, { clickCount = 1, held = "true" } = {}) {
  const at = await app.waitFor<{ x: number; y: number }>(`(() => { const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box?.width ? { x: box.left + 20, y: box.top + box.height / 2 } : null; })()`, { what: selector });
  await app.send("Input.dispatchMouseEvent", { ...at, type: "mousePressed", button: "left", buttons: 1, clickCount });
  await app.waitFor(held, { what: `${held} while the mouse is down` });
  await app.send("Input.dispatchMouseEvent", { ...at, type: "mouseReleased", button: "left", buttons: 0, clickCount });
}

/** Until a press in the list counts: not right after it opened, nor right after something in it went. A key that a script makes tells, and presses nothing. */
const pressCounts = (app: App) =>
  app.waitFor(`document.querySelector('.popover [data-does="withdraw"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`, { what: "a press in the list to count" });

/** Starts to drag what matches, and says whether a pane is being dragged then: the other one offers its places. */
const dragsPane = (app: App, selector: string) =>
  app.eval<boolean>(`(async () => {
    const from = document.querySelector(${JSON.stringify(selector)});
    const drag = (type) => from.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer: new DataTransfer() }));
    const painted = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    drag("dragstart");
    await painted();
    const dragging = Boolean(document.querySelector(".pane-drop"));
    drag("dragend");
    await painted();
    return dragging;
  })()`);

test("messages to another workspace wait for you, and the title bar's list sends or withdraws them", async () => {
  const [port, index, cache] = ["Which port does the server use?", "Is the search index built nightly?", "Does anything else clear the cache?"];
  const app = await launchApp({
    settings: { notify: true },
    standins: {
      claude: { live: { look: "claude", stepMs: 100, replies: [{ match: "Ask Codex", run: [port, index, cache].map((text) => `vibeforge tell codex "${text}"`) }] } },
      codex: { live: { look: "codex", stepMs: 100 } },
    },
  });
  await addWorkspace(app, "weather");
  const { ptyId: codex } = await app.call<{ ptyId: string }>("code.engine", { workspaceId: (await addWorkspace(app, "notes")).id, engineId: "codex", cols: 100, rows: 30 });
  await app.go("Code");
  await app.click({ name: "Claude Code", role: "button", within: ".stage" });
  const { ptyId: claude } = await app.waitFor(async () => (await app.call<Array<{ ptyId: string; engineId?: string }>>("live.list")).find((session) => session.engineId === "claude"), { what: "Claude Code to run in a pane" });
  // A second pane beside it, so that there is something to maximise and somewhere to drag to.
  await app.key("Ctrl+Shift+D");
  await app.waitFor(`document.querySelectorAll(".stage .pane[data-pane]").length === 2`, { what: "a second pane" });

  await app.call("pty.send", claude, "Ask Codex about the server.");
  await app.waitFor(async () => (await app.text(CHIP)).includes("3 messages wait for you"), { what: "the chip to say that all three wait", timeoutMs: 20_000 });
  await app.waitFor(`(${tip("Code")}).includes("3 messages for Codex wait for you · notes")`, { what: "Code's dot to say what waits" });
  await app.waitFor(async () => (await app.text(".toasts")).includes("3 messages for Codex wait for you"), { what: "the note about them" });
  await app.screenshot("messages-wait");

  // By mouse, from the other pane: this one comes forward as the button goes down, and its terminal has
  // the keys by the time it comes up.
  await press(app, CHIP, { held: CLAUDE_HAS_KEYS });
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Send: ${port}`)}`, { what: "the oldest message's Send to have the keys" });
  expect(await app.text(".popover")).toContain("The first message between CLIs in two workspaces waits for you.");
  await app.screenshot("messages-list");
  for (const clickCount of [1, 2]) await press(app, ".popover .menu-note", { clickCount });
  expect(await app.text(".stage")).not.toContain("Maximized");
  expect(await dragsPane(app, ".popover .menu-note")).toBe(false);
  expect(await dragsPane(app, ".pane-head")).toBe(true);

  await pressCounts(app);
  await press(app, '.popover [data-does="withdraw"]');
  await app.waitFor(async () => (await app.text(CHIP)).includes("2 messages wait for you"), { what: "the first message to be withdrawn" });
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Withdraw: ${index}`)}`, { what: "the next message's Withdraw to have the keys" });
  // That message is under the pointer now, as the second click of a double one comes.
  await press(app, '.popover [data-does="withdraw"]', { clickCount: 2 });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover") && ${CLAUDE_HAS_KEYS}`, { what: "Escape to close the list, and the terminal to have the keys again" });

  await press(app, CHIP);
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Send: ${index}`)}`, { what: "the list, with the second message still in it" });
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".popover") && document.activeElement === document.querySelector(${JSON.stringify(CHIP)})`, { what: "Escape to close the list and give the chip the keys" });
  await app.key("Enter");
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Send: ${index}`)}`, { what: "Enter to open the list" });
  await app.key("Tab");
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Withdraw: ${index}`)}`, { what: "Tab to go to Withdraw" });
  await app.key("Shift+Tab");
  await pressCounts(app);
  // Sent. The two know each other now, so the last message follows by itself; the withdrawn one never comes.
  await app.key("Enter");
  const heard = () => JSON.stringify(app.standin("codex").calls().filter((entry) => entry.mode === "message"));
  await app.waitFor(() => heard().includes(index) && heard().includes(cache), { what: "Codex to have both messages", timeoutMs: 20_000 });
  await app.waitFor(`!document.querySelector(".popover") && !document.querySelector(${JSON.stringify(CHIP)})`, { what: "the list to close" });
  await app.waitFor(CLAUDE_HAS_KEYS, { what: "Claude Code's terminal to have the keys" });
  expect(heard()).not.toContain(port);
  expect(await app.terminal(codex).read()).not.toContain(port);
  expect(app.pageErrors).toEqual([]);
});

test("a message that waits for you is there in full, and a second Enter goes to neither the next one nor the terminal", async () => {
  const question = Array.from({ length: 40 }, (_, page) => `${page + 1}. Does src/pages/${page + 1}.ts still need the old header?`).join("\n");
  const next = "Which branch goes out?";
  const app = await launchApp({
    standins: {
      claude: { live: { look: "claude", stepMs: 100, replies: [{ match: "Ask Codex", run: ["vibeforge tell codex - < question.txt", `vibeforge tell codex "${next}"`] }] } },
      // It asks whether it may run a command. Nothing goes in meanwhile, so what you sent stays in the list, and
      // a key that goes astray is an answer.
      codex: { live: { look: "codex", steps: ["npm run deploy"], gates: ["deploy"], prompts: [{ step: 1, show: "approval" }] } },
    },
  });
  const calls = (name: string, mode: string) => app.standin(name).calls().filter((entry) => entry.mode === mode);
  const started = (name: string) => app.waitFor(() => calls(name, "live").length === 1, { what: `${name} to start` });
  await addWorkspace(app, "weather");
  const { ptyId: claude } = await app.call<{ ptyId: string }>("code.engine", { workspaceId: (await addWorkspace(app, "notes", { "question.txt": question })).id, engineId: "claude", cols: 100, rows: 30 });
  await started("claude");
  await app.go("Code");
  await app.click({ name: "Codex", role: "button", within: ".stage" });
  await started("codex");
  type Session = { ptyId: string; engineId?: string; talk?: { waiting: Array<{ began: string; now?: boolean }> } | null };
  const codex = async () => (await app.call<Session[]>("live.list")).find((session) => session.engineId === "codex");
  const { ptyId } = await app.waitFor(codex, { what: "Codex to run in a pane" });
  /** Of each message that waits, how it begins, and whether you sent it. */
  const waiting = async () => (await codex())?.talk?.waiting.map(({ began, now = false }) => [began.slice(0, 7), now]) ?? [];
  await app.call("pty.send", ptyId, "Put the site online");
  await app.terminal(ptyId).waitForText("1. Yes, proceed");
  await app.call("pty.send", claude, "Ask Codex about the pages.");
  await app.waitFor(async () => (await app.text(CHIP)).includes("2 messages wait for you"), { what: "the chip to say that both wait", timeoutMs: 20_000 });

  await app.waitFor(terminalHasKeys("Codex"), { what: "Codex's terminal to have the keys" });
  await press(app, CHIP);
  const text = "document.activeElement?.closest('.popover .pane-message-text')";
  await app.waitFor(`Boolean(${text})`, { what: "the long message to have the keys" });
  expect(await app.eval(`${text}.textContent`)).toBe(question);
  const atItsEnd = `${text}.scrollTop + ${text}.clientHeight >= ${text}.scrollHeight - 1`;
  expect(await app.eval(atItsEnd)).toBe(false);
  await app.key("End");
  await app.waitFor(atItsEnd, { what: "End to scroll to its last line" });
  await app.screenshot("message-in-full");
  // What a CLI is told is yours to decide: Viby's computer use leaves all of these alone.
  const offLimits = (selector: string) => app.eval<boolean>(`Boolean(document.querySelector(${JSON.stringify(selector)}).closest(${JSON.stringify(APP_OFF_LIMITS_SELECTOR)}))`);
  for (const control of ['.popover [data-does="send"]', '.popover [data-does="withdraw"]', ".pane-talk-stop"]) expect(await offLimits(control)).toBe(true);
  expect(await offLimits(CHIP)).toBe(false);

  // Enter on Send, and the next message's Send has the keys. Enter is still held once a new press would count.
  await app.key("Tab");
  await app.waitFor(`${KEYS_ON}?.startsWith("Send: 1. Does")`, { what: "Tab to go on to Send" });
  await pressCounts(app);
  const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
  await app.send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r" });
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Send: ${next}`)}`, { what: "the next message's Send to have the keys" });
  await pressCounts(app);
  for (let i = 0; i < 5; i += 1) await app.send("Input.dispatchKeyEvent", { ...enter, type: "keyDown", text: "\r", autoRepeat: true });
  await app.send("Input.dispatchKeyEvent", { ...enter, type: "keyUp" });
  expect(await waiting()).toEqual([["1. Does", true], ["Which b", false]]);
  // With no Send left the list itself has the keys, and Tab goes on from there.
  await app.key("Enter");
  await app.waitFor(`document.activeElement?.matches('.popover [tabindex="-1"]')`, { what: "the list itself to have the keys" });
  expect(await waiting()).toEqual([["1. Does", true], ["Which b", true]]);
  // Sent, they are listed by their first line, however long: in a narrow window the list stays on screen all the same.
  for (const width of [420, 360, 320, 280, 1400]) {
    await app.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await app.waitFor(`innerWidth === ${width} && (({ left, right }) => left >= 8 && right <= innerWidth - 8)(document.querySelector(".popover").getBoundingClientRect())`, { what: `the list to fit a window of ${width} px` });
  }
  await app.key("Tab");
  await app.waitFor(`${KEYS_ON}?.startsWith("Withdraw: 1. Does")`, { what: "Tab to go on to Withdraw" });

  await pressCounts(app);
  await app.key("Enter");
  await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Withdraw: ${next}`)}`, { what: "the last message's Withdraw to have the keys" });
  await pressCounts(app);
  // The last one is withdrawn, and the list closes. The window's clock stands still from here on, so that the
  // keys after that come in time on a slow computer too.
  await app.eval("window.clock = Date.now; Date.now = ((at) => () => at)(Date.now()); true");
  await app.key("Enter");
  await app.waitFor(terminalHasKeys("Codex"), { what: "the list to close and Codex's terminal to have the keys" });
  for (const key of ["Enter", "Escape"]) await app.key(key);
  await app.eval("Date.now = window.clock; true");
  // Any other key is for the terminal again, and so is what comes after it.
  await app.type("x\n");
  const given = () => calls("codex", "message").map(({ text, how }) => [text, how]);
  await app.waitFor(() => given().length === 3, { what: "Codex to have what you typed" });
  expect(given()).toEqual([["Put the site online", "idle"], ["x", "approval"], ["Yes, proceed", "approval"]]);
  expect(app.pageErrors).toEqual([]);
});

test("a message for a chat's, a task's or a run's CLI can be withdrawn on its own page", async () => {
  const [first, next] = ["Which chart shows the rainfall?", "Does its legend still fit?"];
  const tell = (name: string, text: string) => `vibeforge tell ${name} "${text}"`;
  const app = await launchApp({
    // A chat isn't in any workspace: its messages wait for you once the two CLIs have sent this many.
    settings: { agentTalk: { maxMessages: 1 } },
    standins: {
      claude: {
        live: {
          look: "claude",
          stepMs: 100,
          replies: [
            { match: "Ask all three", run: [tell("tidier", first), tell("tidier", next), tell("builder", next), tell("codex", next)] },
            { match: "Ask two again", run: [tell("builder", next), tell("codex", next)] },
          ],
        },
      },
      codex: { live: { look: "codex", stepMs: 100 } },
    },
  });
  const { ptyId: claude } = await app.call<{ ptyId: string }>("code.engine", { workspaceId: (await addWorkspace(app, "weather")).id, engineId: "claude", cols: 100, rows: 30 });
  const notes = await addWorkspace(app, "notes");
  const agent = async (name: string) => (await app.call<{ id: string }>("agents.save", { name, brief: "Helps with the notes.", engine: "codex", places: [notes.path] })).id;
  const chat = await app.call<{ id: string }>("chats.create", { agentId: await agent("Tidier") });
  await app.call("chats.send", chat.id, "Hello", { cols: 100, rows: 30 });
  const task = await app.call<{ id: string }>("tasks.save", { title: "Sort the notes", body: "Sort them.", agentId: await agent("Builder"), workspaceId: notes.id, isolated: false });
  await app.call("tasks.execute", task.id, { cols: 100, rows: 30 }, true);
  await app.call("code.engine", { workspaceId: notes.id, engineId: "codex", cols: 100, rows: 30 });

  /** Opens what a mark on Home leads to. */
  const openMark = async (says: RegExp) => {
    await app.go("Home");
    await app.click({ name: says, role: "button", within: ".home-wait" });
  };
  const keysOn = (where: ".xterm" | "h1") => app.waitFor(`Boolean(document.activeElement?.closest(".stage ${where}"))`, { what: `the page's ${where} to have the keys` });
  /** Withdraws the only message, from the open page's header. */
  const withdraw = async (chip: string) => {
    await app.waitFor(async () => (await app.text(CHIP)) === chip, { what: `"${chip}" in the page's header` });
    await press(app, CHIP);
    await app.waitFor(`${KEYS_ON} === ${JSON.stringify(`Send: ${next}`)}`, { what: "the list to have the keys" });
    await app.key("Tab");
    await pressCounts(app);
    await app.key("Enter");
    await app.waitFor(`!document.querySelector(".popover") && !document.querySelector(".pane-talk")`, { what: "the list and the chip to go" });
  };

  await app.call("pty.send", claude, "Ask all three.");
  await openMark(/Message for Tidier/);
  await keysOn(".xterm");
  await withdraw("1 message waits for you · 1/1");
  await keysOn(".xterm");
  await openMark(/Message for Builder/);
  await keysOn(".xterm");
  await withdraw("1 message waits for you");
  await keysOn(".xterm");
  await app.go("Runs");
  await app.click({ name: "All", role: "button", within: ".stage" });
  await app.click({ name: /^notes\b.*Codex/, role: "button", within: ".stage .list-scroll" });
  await keysOn(".xterm");
  await withdraw("1 message waits for you");
  await keysOn(".xterm");

  // With no terminal on screen, the page's title has the keys once the chip has gone.
  await app.call("pty.send", claude, "Ask two again.");
  await app.click({ name: "Details", role: "tab" });
  await withdraw("1 message waits for you");
  await keysOn("h1");
  await openMark(/Message for Builder/);
  await app.click({ name: "Overview", role: "tab" });
  await withdraw("1 message waits for you");
  await keysOn("h1");

  const heard = JSON.stringify(app.standin("codex").calls());
  expect(heard).toContain(first);
  expect(heard).not.toContain(next);
  expect(app.pageErrors).toEqual([]);
});
