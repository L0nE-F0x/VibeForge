// A busy return to the window, a long schedule list, and a narrow tile. Only scratch folders
// and stand-ins are used. The same sessions should be here when the window grows again.
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Id = { id: string };
type Run = { status: string; openedAt: string | null };
const resize = (app: App, width: number, height: number) =>
  app.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
const finished = (app: App, runId: string) =>
  app.waitFor(async () => (await app.call<{ run: Run }>("runs.get", runId)).run.status !== "running", { what: "the run to finish" });

async function project(app: App) {
  const folder = app.repo("atlas-docs", { "README.md": "Atlas\n" });
  const workspaceId = (await app.call<{ workspaces: Id[] }>("workspaces.add", folder)).workspaces[0].id;
  const agent = await app.call<Id>("agents.save", {
    name: "Arden", brief: "Checks docs.", goodAt: "Review keyboard access", engine: "claude", places: [folder], allowRoutines: true,
  });
  return { agentId: agent.id, workspaceId, folder };
}

test("Home distinguishes a task's latest review, its exact run and an earlier run", async () => {
  const app = await launchApp({
    standins: { claude: { turns: [{ say: ["Checked shortcuts."], files: { "keys.txt": "J K\n" } }] } },
  });
  const { workspaceId, agentId, folder } = await project(app);
  const { id } = await app.call<Id>("tasks.save", { title: "Add shortcuts", workspaceId, agentId, isolated: true });
  const execute = async () => {
    const { runId } = await app.call<{ runId: string }>("tasks.execute", id);
    await finished(app, runId);
    return runId;
  };
  const first = await execute();
  await app.go("Home");
  await app.click({ name: "Open the run for Add shortcuts", role: "button", within: ".home-task" });
  await app.waitFor('document.querySelector(".run-overview")?.innerText.includes("Checked shortcuts.")', { what: "the saved run" });
  await app.click({ name: "Final screen", role: "tab" });
  await app.go("Home");
  const second = await execute();
  expect(second).not.toBe(first);
  await app.call("runs.markOpened", first, false);
  await app.waitFor('document.querySelectorAll(".home-reviews .run-row").length === 2', { what: "both results" });
  // The older row should still open its own saved tab, even though the task has a new run.
  await app.eval('document.querySelector(".home-reviews .home-list > .run-row").focus()');
  await app.key("Enter");
  await app.waitFor('document.querySelector(".stage [role=tab][aria-selected=true]")?.innerText.includes("Final screen")', { what: "the earlier run's remembered tab" });
  await app.key("Alt+ArrowLeft");
  await app.click({ name: /Add shortcuts/, role: "button", within: ".home-task" });
  await app.waitFor('document.querySelector(".task-page [role=tab][aria-selected=true]")?.innerText.includes("Overview")', { what: "the task in one selection" });
  await app.waitFor(async () => (await app.text(".task-files")).includes("keys.txt"), { what: "the file to review" });
  await app.waitFor(async () => Boolean((await app.call<{ run: Run }>("runs.get", second)).run.openedAt), { what: "the latest review to be read" });
  expect((await app.call<Array<{ status: string }>>("tasks.list"))[0].status).toBe("review");
  expect(fs.existsSync(path.join(folder, "keys.txt"))).toBe(false);
  expect(app.pageErrors).toEqual([]);
});

test("the rail reveals its selection and Home opens a waiting CLI once, without answering it", async () => {
  const app = await launchApp({
    size: { width: 860, height: 650 },
    standins: { claude: { turns: [{
      say: ["Checking contrast"], busy: true, gate: "menu",
      after: ["", "Bash command", "  npm test", "Do you want to proceed?", "❯ 1. Yes", "  2. No, and tell Claude what to do differently"], stay: true,
    }] } },
  });
  const { workspaceId, agentId } = await project(app);
  const task = await app.call<Id>("tasks.save", { title: "Check mobile contrast", workspaceId, agentId, isolated: true });
  await app.go("Home");
  const { ptyId } = await app.call<{ ptyId: string }>("tasks.execute", task.id);
  await app.waitForGate("menu");
  await app.waitFor(async () => (await app.call<Array<{ ptyId: string; working: boolean }>>("live.list")).some((session) => session.ptyId === ptyId && session.working), { what: "work in progress" });
  // A previous visit may have left the task on its Overview before the question arrived.
  await app.go("Tasks");
  await app.click({ name: "Check mobile contrast", role: "button", within: ".board" });
  await app.click({ name: "Overview", role: "tab" });
  await app.go("Home");
  app.openGate("menu");
  await app.waitFor('document.querySelector(".home-wait")?.innerText.includes("Check mobile contrast")', { what: "the question on Home", timeoutMs: 25_000 });
  expect(await app.text(".home-wait")).toContain("Arden");
  expect(await app.text(".home-projects")).not.toContain("Check mobile contrast");
  const terminal = app.terminal(ptyId);
  await terminal.waitForText("Do you want to proceed?");
  await app.click({ name: /Check mobile contrast/, within: ".home-wait" });
  await app.waitFor('!!document.querySelector(".task-page .xterm")', { what: "the waiting terminal" });
  expect(await terminal.read()).toContain("❯ 1. Yes");
  await app.go("Home");
  await app.go("Tasks");
  await app.waitFor('document.querySelector(".task-page [role=tab][aria-selected=true]")?.innerText.includes("Overview")', { what: "the remembered tab on a normal visit" });
  await app.go("Remote");
  await app.waitFor(`(() => {
    const active = document.querySelector(".rail-views [aria-current=page]").getBoundingClientRect();
    const box = document.querySelector(".rail-views").getBoundingClientRect();
    return active.top >= box.top - 1 && active.bottom <= box.bottom + 1 && box.bottom <= document.querySelector(".rail-foot").getBoundingClientRect().top + 1;
  })()`, { what: "Remote above the fixed controls" });
  await app.go("Viby");
  await app.waitFor('document.querySelector(".viby-btn")?.innerText.trim() === "Call"', { what: "the voice action" });
  await app.go("Home");
  expect(await app.eval('document.querySelector(".viby-btn").innerText.trim()')).toBe("Ask");
  expect(await app.call("live.list")).toEqual(expect.arrayContaining([expect.objectContaining({ ptyId })]));
  expect(app.pageErrors).toEqual([]);
});

test("twenty routines, one failed result, correct pause and bulk actions, and inline details", async () => {
  const app = await launchApp({ standins: { claude: { turns: [{ say: ["Two broken links."], exit: 1 }] } } });
  const { agentId } = await project(app);
  const save = (name: string) => app.call<Id>("routines.save", {
    name, prompt: "Inspect " + name, agentId, schedule: { kind: "cron", expr: "0 9 * * 1-5" }, enabled: true,
  });
  const audit = await save("Audit links");
  await app.go("Routines");
  await app.waitFor('!!document.querySelector(".routine-layout > .welcome") && !document.querySelector(".routine-detail")', { what: "no schedule opened by itself" });
  for (let i = 1; i <= 19; i++) await save("Check " + i);
  await app.waitFor('document.querySelectorAll(".routine-row").length === 20', { what: "twenty schedules" });
  await app.click({ name: /Audit links/, within: ".routine-list" });
  await app.waitFor(async () => (await app.text(".routine-detail")).includes("Inspect Audit links"), { what: "the schedule picked" });
  await app.eval('document.querySelector(".routine-pick").focus()');
  await app.key("ArrowDown");
  await app.waitFor('document.querySelector(".routine-detail .routine-prompt")?.innerText === "Inspect Check 1"', { what: "next routine by keyboard" });
  await app.key("ArrowUp");
  await app.waitFor('document.querySelector(".routine-detail")?.innerText.includes("Inspect Audit links")', { what: "first routine by keyboard" });
  await app.click({ name: "Run now · Audit links" });
  await app.waitFor('document.querySelector(".routine-last")?.innerText.includes("Exit 1")', { what: "a visible nonzero exit" });
  await app.click({ name: "Last run", within: ".routine-detail" });
  await app.waitFor('document.querySelector(".run-overview")?.innerText.includes("Two broken links.")', { what: "the failed result" });
  await resize(app, 860, 650);
  await app.waitFor('!!document.querySelector(".stage .list-strip [aria-label*=\'Exit 1\']")', { what: "the outcome in the folded list" });
  await app.go("Routines");
  await app.click({ name: "Pause · Audit links" });
  await app.waitFor('!!document.querySelector(".routine-row [aria-label*=\'Turn on\']")', { what: "pause in place" });
  const paused = async () => (await app.call<Array<Id & { enabled: boolean }>>("routines.list")).filter((item) => !item.enabled);
  expect((await paused()).map((item) => item.id)).toEqual([audit.id]);
  await app.click({ name: /Check 14/, within: ".routine-list" });
  await app.waitFor('document.querySelector(".routine-row.selected + .routine-detail")?.innerText.includes("Inspect Check 14")', { what: "inline details for the right schedule" });
  await app.click({ name: "Edit", within: ".routine-detail" });
  await app.waitFor('!!document.querySelector(".sheet")', { what: "schedule editor" });
  expect(await app.text(".sheet")).not.toContain("Not a valid five-field");
  await app.waitFor('document.querySelector(".sheet")?.innerText.includes("Next:")', { what: "validated schedule" });
  await app.key("Escape");
  await app.click({ name: /Select several to turn on/, role: "button" });
  await app.click({ name: /Check 14/, within: ".routine-list" });
  await app.click({ name: /Check 15/, within: ".routine-list" });
  expect(await app.eval('!!document.querySelector(".routine-actions, .routine-detail")')).toBe(false);
  await app.click({ name: "Pause", role: "button" });
  await app.waitFor(async () => (await paused()).length === 3, { what: "two more paused" });
  expect(app.pageErrors).toEqual([]);
});

test("resume keeps a shell and its output across compact chats, skill assignments and the Settings picker", async () => {
  const app = await launchApp({ standins: { claude: { turns: [{ say: ["Ready."] }] } } });
  const { agentId, workspaceId } = await project(app);
  const skill = await app.call<Id>("skills.save", { name: "Check links", description: "Check docs.", body: "Check each link." });
  await app.call("skills.setAgents", skill.id, [agentId]);
  const chat = await app.call<Id>("chats.create", { agentId });
  const sent = await app.call<{ runId: string }>("chats.send", chat.id, "Look at the links", { cols: 100, rows: 30 });
  await finished(app, sent.runId);
  await app.call("runs.markOpened", sent.runId, true);
  await app.call("workspaces.select", workspaceId);
  await app.go("Code");
  await app.click({ name: "New terminal", role: "button", within: ".stage" });
  const shell = await app.waitFor(async () => (await app.call<Array<{ ptyId: string; kind: string }>>("live.list")).find((item) => item.kind === "shell"), { what: "a shell" });
  await app.terminal(shell.ptyId).waitForText("$");
  await app.call("pty.write", shell.ptyId, "echo BEFORE-$((20+1))\r");
  await app.terminal(shell.ptyId).waitForText("BEFORE-21");
  await app.go("Agents");
  await app.waitFor('document.querySelector(".agent-specialty")?.innerText.includes("Review keyboard access")', { what: "the agent's specialty" });
  await app.click({ name: /Arden/, within: ".list-scroll" });
  await app.click({ name: "Chats", role: "tab", within: ".main" });
  await resize(app, 520, 580);
  await app.waitFor('!!document.querySelector(".chat-picker")', { what: "the compact chat menu" });
  const fits = 'document.querySelector(".stage").scrollWidth <= document.querySelector(".stage").clientWidth';
  await app.waitFor(fits, { what: "an agent chat within the tile" });
  await app.eval('document.querySelector(".chat-picker").focus()');
  await app.key("Enter");
  await app.click({ name: /Look at the links/, within: ".sheet .list-scroll" });
  await app.waitFor('!document.querySelector(".sheet") && document.querySelector(".chat-picker")?.innerText.includes("Look at the links")', { what: "the named chat" });
  await app.go("Skills");
  await app.waitFor(`${fits} && !!document.querySelector(".welcome")`, { what: "the Skills overview within the tile" });
  await app.click({ name: "Check links", within: ".list-strip" });
  await app.waitFor(`${fits} && document.querySelector(".skill-assignments")?.offsetWidth > 100`, { what: "the skill and its assignments within the tile" });
  await app.click({ name: /Installed on.*Arden/, within: ".page-head" });
  await app.waitFor('document.activeElement?.classList.contains("section-title")', { what: "focus on Installed on" });
  await app.key("Tab");
  expect(await app.eval('document.activeElement?.matches("input[type=checkbox]:checked")')).toBe(true);
  await app.click({ name: "Settings", role: "button", within: ".rail-foot" });
  await app.waitFor('!!document.querySelector(".settings-picker")?.offsetWidth', { what: "the section picker" });
  await app.eval('document.querySelector(".settings-picker").focus()');
  await app.type("voi");
  await app.waitFor(`(() => {
    const scroller = document.querySelector(".settings-body");
    const section = document.querySelector("#settings-voice");
    return section && Math.abs(section.getBoundingClientRect().top - scroller.getBoundingClientRect().top) < 30;
  })()`, { what: "the Voice section" });
  await app.go("Home");
  await app.click({ name: /Resume atlas-docs/, within: ".home-actions" });
  await resize(app, 1360, 880);
  await app.waitFor('!!document.activeElement?.closest(".code-view .xterm")', { what: "focus in Code" });
  await app.type("echo AFTER-$((20+2))\n");
  await app.terminal(shell.ptyId).waitForText("AFTER-22");
  expect(await app.terminal(shell.ptyId).read()).toContain("BEFORE-21");
  expect(app.pageErrors).toEqual([]);
});

test("Back returns to an expanded set of workspaces with the project button still in reach", async () => {
  const app = await launchApp({ size: { width: 520, height: 580 }, standins: { claude: {} } });
  await project(app);
  for (let index = 1; index <= 7; index++) {
    const folder = path.join(app.paths.home, "Projects", "notes-" + index);
    fs.mkdirSync(folder, { recursive: true });
    await app.call("workspaces.add", folder);
  }
  await app.go("Home");
  await app.click({ name: "Show all 8", role: "button", within: ".home-projects" });
  const tiles = ".home-projects .workspace-tiles button";
  await app.waitFor(`document.querySelectorAll("${tiles}").length === 8`, { what: "all projects" });
  const last = await app.eval<string>(`(() => {
    const button = document.querySelectorAll("${tiles}")[7];
    button.focus();
    return button.dataset.home;
  })()`);
  await app.key("Enter");
  await app.waitFor('!!document.querySelector(".rail-views [aria-current=page][aria-label=Code]")', { what: "Code" });
  await app.key("Alt+ArrowLeft");
  await app.waitFor(`document.activeElement?.dataset.home === ${JSON.stringify(last)}`, { what: "focus on the project after Back" });
  expect(await app.eval(`document.querySelectorAll("${tiles}").length`)).toBe(8);
  expect(await app.eval('document.activeElement.getBoundingClientRect().bottom <= innerHeight + 1')).toBe(true);
  expect(await app.eval('document.querySelector(".home-page").parentElement.scrollTop')).toBeGreaterThan(0);
  expect(app.pageErrors).toEqual([]);
});
