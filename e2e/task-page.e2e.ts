// Scenario: a task from the board to done on its own page. Create and execute opens its terminal;
// the board tells a CLI at work from one that went quiet; a quiet one opens on what it said and what
// it changed; the box at the foot answers it, and picks it up again once it has been stopped.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Task = { id: string; title: string; body: string; status: string; agentId: string | null; isolated: boolean; copy: { path: string } | null; lastRun: { id: string; live: boolean; ptyId: string | null } | null; runIds: string[] };
const tasksOf = (app: App) => app.call<Task[]>("tasks.list");
const taskOf = async (app: App, title: string) => (await tasksOf(app)).find((task) => task.title === title);
const tab = `document.querySelector(".task-page [role=tab][aria-selected=true]")?.innerText.trim() ?? null`;
/** The row of a task in the list beside an open one, or its card on the board. */
const said = (selector: string, title: string) => `[...document.querySelectorAll(${JSON.stringify(selector)})].find((el) => el.innerText.includes(${JSON.stringify(title)}))?.innerText ?? ""`;

/** What Claude Code would have written to its own log, which the stand-in doesn't. */
function writeLog(app: App, cwd: string, prompt: string, reply: string): void {
  const folder = path.join(app.paths.home, ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  fs.mkdirSync(folder, { recursive: true });
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const rows = [
    { type: "user", cwd, timestamp: at(0), message: { role: "user", content: prompt } },
    { type: "assistant", cwd, timestamp: at(5), message: { id: "m1", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: reply }] } },
  ];
  fs.writeFileSync(path.join(folder, "11111111-0000-4000-8000-000000000001.jsonl"), rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

test("a task from New task to Done, on its own page", async () => {
  const app = await launchApp({
    standins: {
      claude: {
        turns: [
          // Picked up again: the same session, with the new words typed into it once it is up.
          { match: "--resume", say: ["Welcome back"], files: { "slots.txt": "one\ntwo\nthree\nfour\n" }, stay: true },
          { match: "Add save slots", say: ["Reading the save code"], busy: true, gate: "slots", files: { "slots.txt": "one\ntwo\nthree\n" }, after: ["Slots are in."], stay: true },
        ],
      },
    },
  });
  const repo = app.repo("game", { "README.md": "first\n" });
  await app.call("workspaces.add", repo);
  await app.call("agents.save", { name: "Ember", brief: "Builds things.", engine: "claude", places: [repo] });

  // Before the first task, the button is on the welcome screen. It opens a blank page; nothing can be created without a title.
  await app.go("Tasks");
  await app.click({ name: "New task", role: "button", within: ".welcome" });
  await app.waitFor(`document.activeElement?.matches(".brief-title")`, { what: "the title box, ready to type" });
  expect(await app.eval(`[...document.querySelectorAll(".page-head .btn")].filter((b) => /Create/.test(b.innerText)).every((b) => b.disabled)`)).toBe(true);
  await app.type("Add save slots");
  await app.click({ name: "Create and execute", role: "button" });

  // It runs in its own copy, and its terminal is what you see.
  await app.waitForGate("slots");
  await app.waitFor(`(${tab}) === "Live session" && Boolean(document.querySelector(".task-page .xterm"))`, { what: "the task's terminal" });
  const running = (await taskOf(app, "Add save slots"))!;
  expect(running).toMatchObject({ status: "running", isolated: true });
  await app.terminal(running.lastRun!.ptyId!).waitForText("Reading the save code");
  await app.waitFor(async () => (await app.eval<string>(said(".task-row", "Add save slots"))).includes("Working"), { what: "Working in the list" });

  // In its terminal Esc is the CLI's; Shift+Esc goes to the board, whose card says it is at work.
  await app.waitFor(`Boolean(document.activeElement?.closest(".xterm"))`, { what: "the terminal to have the keys" });
  await app.key("Escape");
  expect(await app.eval(`Boolean(document.querySelector(".task-page"))`)).toBe(true);
  await app.key("Shift+Escape");
  await app.waitFor(async () => (await app.eval<string>(said(".task-card", "Add save slots"))).includes("Working"), { what: "the card on the board" });

  // It finishes its turn and waits at its prompt: the board says so without calling it done. Only
  // a CLI seen at work for a moment can go quiet, so wait until it has been.
  await app.waitFor(async () => (await app.call<Array<{ taskId: string | null; working?: boolean }>>("live.list")).some((session) => session.taskId === running.id && session.working), { what: "the CLI to count as working", timeoutMs: 30_000 });
  app.openGate("slots");
  await app.waitFor(() => fs.existsSync(path.join(running.copy!.path, "slots.txt")), { what: "the CLI's file" });
  writeLog(app, running.copy!.path, "Task: Add save slots", "Save slots are in.\n\n- **Three** of them\n- Kept in `slots.txt`");
  await app.waitFor(async () => (await app.eval<string>(said(".task-card", "Add save slots"))).includes("Went quiet"), { what: "Went quiet on the card", timeoutMs: 30_000 });
  expect((await taskOf(app, "Add save slots"))?.status).toBe("running");

  // Opened now, it shows what came of it: the answer as text, and the file it made.
  await app.click({ name: /^Add save slots/, role: "button", within: ".board" });
  await app.waitFor(async () => (await app.text(".task-answer")).includes("Save slots are in."), { what: "what the CLI said" });
  expect(await app.eval(tab)).toBe("Overview");
  expect(await app.eval(`[...document.querySelectorAll(".task-answer li")].map((li) => li.innerText.trim())`)).toEqual(["Three of them", "Kept in slots.txt"]);
  await app.waitFor(async () => /slots\.txt\s+\+3/.test(await app.text(".task-files")), { what: "the file it changed" });

  // A reply typed at the foot goes into the CLI that is open, and its terminal comes forward.
  await app.click({ name: "Message Ember…", role: "textbox" });
  await app.type("Looks good so far");
  await app.key("Enter");
  await app.waitFor(`(${tab}) === "Live session"`, { what: "the terminal after a reply" });
  await app.terminal(running.lastRun!.ptyId!).waitForText("Looks good so far");

  // Stop: the work stays, in Review, and the page turns back to it.
  await app.click({ name: "Stop", role: "button", within: ".task-page" });
  await app.waitFor(async () => (await taskOf(app, "Add save slots"))?.status === "review", { what: "the task in Review" });
  await app.waitFor(`(${tab}) === "Overview" && Boolean(document.querySelector(".task-answer li"))`, { what: "the overview of the stopped run" });

  // The brief saves itself as it is edited.
  await app.click({ name: "Edit", role: "button", within: ".task-page" });
  await app.click({ name: /^Context, the outcome/, role: "textbox" });
  await app.type("Three is enough.");
  await app.waitFor(async () => (await taskOf(app, "Add save slots"))?.body === "Three is enough.", { what: "the details to save themselves" });

  // Asking for a change picks it up again, with the words.
  await app.click({ name: /^Ask Ember for a change/, role: "textbox" });
  await app.type("make it four");
  await app.key("Enter");
  const again = await app.waitFor(async () => {
    const now = await taskOf(app, "Add save slots");
    return now?.runIds.length === 2 && now.lastRun?.live ? now.lastRun.ptyId : null;
  }, { what: "the second run" });
  await app.waitFor(`(${tab}) === "Live session" && Boolean(document.querySelector(".task-page .xterm"))`, { what: "the second run's terminal" });
  await app.terminal(again).waitForText("make it four");
  await app.click({ name: "Stop", role: "button", within: ".task-page" });
  await app.waitFor(async () => (await taskOf(app, "Add save slots"))?.status === "review", { what: "the second run to stop" });
  await app.waitFor(async () => /slots\.txt\s+\+4/.test(await app.text(".task-files")), { what: "the second run's change" });
  expect(await app.eval(`document.querySelectorAll(".task-runs .run-row").length`)).toBe(2);

  // Apply brings it in and the task is done; Esc goes back to the board.
  await app.click({ name: "Apply to game", role: "button", within: ".task-page" });
  await app.waitFor(async () => (await taskOf(app, "Add save slots"))?.status === "done", { what: "the task to be done" });
  expect(fs.readFileSync(path.join(repo, "slots.txt"), "utf8")).toBe("one\ntwo\nthree\nfour\n");
  await app.eval(`document.activeElement?.blur(), true`);
  await app.key("Escape");
  await app.waitFor(async () => (await app.eval<string>(said(".column.is-done .task-card", "Add save slots"))).includes("Done"), { what: "the card under Done" });

  expect(app.pageErrors).toEqual([]);
});

test("the board: Execute and Mark done on a card, a CLI's Markdown title, and the same search beside an open task", async () => {
  const app = await launchApp({ standins: { claude: { turns: [{ match: "Sort the sounds", say: ["Sorting."] }] } } });
  const repo = app.repo("game", { "README.md": "first\n" });
  const added = await app.call<{ workspaces: Array<{ id: string }> }>("workspaces.add", repo);
  const workspaceId = added.workspaces[0].id;
  const agent = await app.call<{ id: string }>("agents.save", { name: "Moss", brief: "Tidies.", engine: "claude", places: [repo] });
  await app.call("tasks.save", { title: "# Task: Sort the sounds", body: "By scene.", agentId: agent.id, workspaceId, isolated: false });
  await app.call("tasks.save", { title: "Write the credits", agentId: null, workspaceId });

  await app.go("Tasks");
  // The marks a CLI wrote around the title aren't shown, and a task that can't start has no Execute.
  await app.waitFor(`document.querySelectorAll(".task-card").length === 2`, { what: "both cards" });
  expect((await app.eval<string[]>(`[...document.querySelectorAll(".task-card .title")].map((el) => el.innerText)`)).sort()).toEqual(["Sort the sounds", "Write the credits"]);
  expect(await app.eval<string>(said(".task-card", "Write the credits"))).toContain("No agent assigned");
  expect(await app.eval(`[...document.querySelectorAll(".task-card .btn")].length`)).toBe(1);

  // Execute from the card: the board stays, and the card moves as it runs and ends.
  await app.click({ name: "Execute", role: "button", within: ".board" });
  await app.waitFor(async () => (await app.eval<string>(said(".column.is-review .task-card", "Sort the sounds"))).includes("Ready to review"), { what: "the card under Review" });
  // Mark as done, unseen until you point at the card, never takes an empty line of its own.
  expect(
    await app.eval(`(() => {
      const foot = document.querySelector(".column.is-review .task-card .task-card-foot");
      const quick = foot.querySelector(".task-quick");
      foot.style.width = foot.querySelector(".task-mood").getBoundingClientRect().width + 4 + "px";
      const withIt = foot.offsetHeight;
      quick.style.display = "none";
      const without = foot.offsetHeight;
      quick.style.display = "";
      foot.style.width = "";
      return withIt - without;
    })()`),
  ).toBe(0);
  expect(await app.eval(`Boolean(document.querySelector(".task-page"))`)).toBe(false);
  // The board reveals this action on hover. Wait for it to be visible before aiming at
  // the small button on a card that has just moved between columns.
  const point = await app.eval<{ x: number; y: number }>(`(() => {
    const box = document.querySelector(".column.is-review .task-card").getBoundingClientRect();
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
  })()`);
  await app.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
  await app.waitFor('getComputedStyle(document.querySelector(".column.is-review .task-quick")).opacity === "1"', { what: "Mark done visible on hover" });
  await app.click({ name: "Mark done", role: "button", within: ".column.is-review" });
  await app.waitFor(`Boolean(document.querySelector(".column.is-done .task-card"))`, { what: "the card under Done" });

  // What the board was narrowed to is what is listed beside a task.
  await app.click({ name: "Search tasks", role: "textbox" });
  await app.type("sounds");
  await app.waitFor(`document.querySelectorAll(".task-card").length === 1`, { what: "the search to narrow the board" });
  await app.click({ name: "Sort the sounds", role: "button", within: ".board" });
  await app.waitFor(`document.querySelector(".task-page h1")?.innerText === "Sort the sounds"`, { what: "the task's page" });
  expect(await app.eval(`document.querySelectorAll(".task-row").length`)).toBe(1);
  // Its stored title is untouched: that is what the CLI was given.
  expect((await tasksOf(app)).map((task) => task.title)).toContain("# Task: Sort the sounds");
  await app.click({ name: "Board", role: "button" });
  await app.waitFor(`Boolean(document.querySelector(".board"))`, { what: "the board again" });

  expect(app.pageErrors).toEqual([]);
});

test("a task's CLI on a permission menu gets no reply by accident, old unsaved edits wait to be asked for, and a copy can be applied from To do", async () => {
  const app = await launchApp({
    standins: {
      claude: {
        turns: [
          { match: "Clear the build", say: ["Looking around"], busy: true, gate: "menu", after: ["", "Bash command", "  rm -rf build", "Do you want to proceed?", "❯ 1. Yes", "  2. No, and tell Claude what to do differently"], stay: true },
          { match: "Write the credits", say: ["Writing"], files: { "credits.txt": "Everyone\n" } },
        ],
      },
    },
  });
  const repo = app.repo("game", { "README.md": "first\n" });
  const added = await app.call<{ workspaces: Array<{ id: string }> }>("workspaces.add", repo);
  const workspaceId = added.workspaces[0].id;
  const agent = await app.call<{ id: string }>("agents.save", { name: "Moss", brief: "Tidies.", engine: "claude", places: [repo] });
  const clear = await app.call<Task>("tasks.save", { title: "Clear the build", agentId: agent.id, workspaceId, isolated: true });
  const credits = await app.call<Task>("tasks.save", { title: "Write the credits", body: "As they were.", agentId: agent.id, workspaceId, isolated: true });

  // It works for a while, then stops on a menu: the card asks for you, and doesn't call it quiet.
  await app.go("Tasks");
  await app.call("tasks.execute", clear.id);
  await app.waitForGate("menu");
  await app.waitFor(async () => (await app.call<Array<{ taskId: string | null; working?: boolean }>>("live.list")).some((session) => session.taskId === clear.id && session.working), { what: "the CLI to count as working", timeoutMs: 30_000 });
  app.openGate("menu");
  await app.waitFor(async () => (await app.eval<string>(said(".task-card", "Clear the build"))).includes("Waiting for you"), { what: "Waiting for you on the card", timeoutMs: 30_000 });

  // Opened, its terminal is what you see. A reply from Overview isn't typed into the menu, where Enter means Yes.
  await app.click({ name: "Clear the build", role: "button", within: ".board" });
  await app.waitFor(`(${tab}) === "Live session" && Boolean(document.querySelector(".task-page .xterm"))`, { what: "the terminal with the menu" });
  await app.click({ name: "Overview", role: "tab" });
  await app.click({ name: "Message Moss…", role: "textbox" });
  await app.type("Looks good");
  await app.key("Enter");
  await app.waitFor(async () => (await app.text("body")).includes("Not sent: Moss is asking you something"), { what: "the note that it wasn't sent" });
  await app.waitFor(`(${tab}) === "Live session"`, { what: "the terminal after the refused reply" });
  const ptyId = (await taskOf(app, "Clear the build"))!.lastRun!.ptyId!;
  expect((await app.call<{ data?: string }>("pty.snapshot", ptyId).then((snapshot) => JSON.stringify(snapshot)))).not.toContain("Looks good");
  await app.click({ name: "Overview", role: "tab" });
  await app.waitFor(`document.querySelector(".task-page .composer textarea, .task-page textarea")?.value === "Looks good"`, { what: "the message, kept in its box" });

  // Edits kept by an earlier version, which saved by hand: shown, and not saved over the task until asked.
  await app.eval(`localStorage.setItem("vf.draft.task:${credits.id}", JSON.stringify({ title: "Write the credits", body: "Months old.", agentId: ${JSON.stringify(agent.id)}, workspaceId: ${JSON.stringify(workspaceId)}, isolated: true, shareCheckout: false })), true`);
  await app.click({ name: /^Write the credits/, role: "button", within: ".list-compact" });
  await app.waitFor(async () => (await app.text(".task-notes")).includes("changes that were never saved"), { what: "the note about unsaved changes" });
  expect(await app.eval(`document.querySelector(".brief-body").value`)).toBe("Months old.");
  await app.click({ name: "Board", role: "button" });
  await app.waitFor(`Boolean(document.querySelector(".board"))`, { what: "the board" });
  expect((await taskOf(app, "Write the credits"))?.body).toBe("As they were.");
  // The keyboard is back on the card of the task that was open.
  await app.waitFor(`document.activeElement?.closest(".task-card")?.getAttribute("data-task") === ${JSON.stringify(credits.id)}`, { what: "focus on the card" });
  await app.key("Enter");
  await app.click({ name: "Discard", role: "button", within: ".task-notes" });
  await app.waitFor(`document.querySelector(".brief-body")?.value === "As they were."`, { what: "the saved details again" });

  // A change made elsewhere while you write stays: only what you typed is saved.
  await app.click({ name: /^Context, the outcome/, role: "textbox" });
  await app.type(" Plus music");
  await app.call("tasks.save", { id: credits.id, title: "Write the credits screen" });
  await app.waitFor(async () => (await taskOf(app, "Write the credits screen"))?.body.includes("Plus music") ?? false, { what: "both changes in the task" });

  // Run, then put back under To do: what its copy holds can still be applied from there.
  await app.click({ name: "Execute", role: "button", within: ".task-page" });
  await app.waitFor(async () => (await taskOf(app, "Write the credits screen"))?.status === "review", { what: "the run to finish" });
  await app.call("tasks.setStatus", credits.id, "todo");
  await app.waitFor(`[...document.querySelectorAll(".task-page .page-head .btn")].some((button) => button.innerText.includes("Run again"))`, { what: "the task under To do" });
  await app.click({ name: "Apply to game", role: "button", within: ".task-page" });
  await app.waitFor(() => fs.existsSync(path.join(repo, "credits.txt")), { what: "the file in the workspace" });

  expect(app.pageErrors).toEqual([]);
});

test("Mark done on a queued task cancels its Execute", async () => {
  const app = await launchApp({ standins: { claude: { turns: [{ match: "First", busy: true, gate: "busy" }] } } });
  const repo = app.repo("shared", { "notes.txt": "one\n" });
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string }> }>("workspaces.add", repo);
  const { id: agentId } = await app.call<{ id: string }>("agents.save", { name: "Moss", brief: "Tidy.", engine: "claude", places: [repo] });
  const save = (title: string) => app.call<{ id: string }>("tasks.save", { title, agentId, workspaceId: workspaces[0].id, isolated: false });
  const first = await save("First");
  const second = await save("Handled elsewhere");
  await app.call("tasks.execute", first.id);
  await app.waitForGate("busy");
  expect(await app.call("tasks.execute", second.id)).toMatchObject({ queued: true });
  await app.go("Tasks");
  await app.waitFor('!!document.querySelector(".column.is-todo .task-card")', { what: "waiting task" });
  await app.eval('document.querySelector(".column.is-todo .task-card").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }))');
  await app.click({ role: "menuitem", name: "Mark done" });
  await app.waitFor('!!document.querySelector(".column.is-done .task-card")', { what: "task marked Done" });
  expect(await taskOf(app, "Handled elsewhere")).toMatchObject({ waiting: null, status: "done", runIds: [] });
  app.openGate("busy");
  await app.waitFor(async () => (await taskOf(app, "First"))?.status === "review", { what: "first task finished" });
  expect(await taskOf(app, "Handled elsewhere")).toMatchObject({ status: "done", runIds: [] });
});
