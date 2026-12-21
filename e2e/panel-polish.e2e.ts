// The detail side of each list view, at the widths people use: an agent's chats behind its chat's
// title, a skill's agents beside its text, folded lists that tell their items apart, run and agent
// headers that fit, Routines that name their buttons, a board whose columns stack without
// overlapping, and Remote that waits for you to choose a computer.
import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Id = { id: string };
const SIZE = { cols: 100, rows: 30 };
const resize = (app: App, width: number, height: number) =>
  app.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
const finished = (app: App, runId: string) =>
  app.waitFor(async () => (await app.call<{ run: { status: string } }>("runs.get", runId)).run.status !== "running", { what: "the run to finish" });
const heading = (app: App, text: string, what: string) => app.waitFor(`document.querySelector(".stage .page-head h1")?.innerText === ${JSON.stringify(text)}`, { what });
/** Waits until an element has stayed in the same place for a moment: a click aims at where it is. */
const steady = (app: App, selector: string) =>
  app.waitFor(
    `new Promise((done) => {
      const box = () => JSON.stringify(document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect() ?? null);
      const first = box();
      setTimeout(() => done(first !== "null" && box() === first), 250);
    })`,
    { what: `${selector} to stand still` },
  );
const FITS = 'document.querySelector(".stage").scrollWidth <= document.querySelector(".stage").clientWidth';
const CHATS = ["Tidy the header", "Check the links", "Write the notes", "Rename the page"];

async function seed(app: App) {
  const folder = app.repo("pear-site", { "README.md": "Pears\n" });
  const workspace = await app.call<Id>("workspaces.add", folder);
  const agent = (name: string) => app.call<Id>("agents.save", { name, brief: `You are ${name}.`, engine: "claude", places: [folder], allowRoutines: true });
  const ada = await agent("Ada");
  const bram = await agent("Bram");
  for (const title of CHATS) {
    const chat = await app.call<Id>("chats.create", { agentId: ada.id });
    const { runId } = await app.call<{ runId: string }>("chats.send", chat.id, title, SIZE);
    await finished(app, runId);
  }
  for (const name of ["release-notes", "review-diff", "tidy-branches"]) await app.call("skills.save", { name, description: `${name} for short`, body: `# ${name}` });
  await app.call("routines.save", { name: "Morning summary", agentId: ada.id, prompt: "What changed?", schedule: { kind: "cron", expr: "0 9 * * 1-5" }, enabled: true });
  await app.call("routines.save", { name: "Weekly links", agentId: bram.id, prompt: "Any broken?", schedule: { kind: "cron", expr: "0 10 * * 1" }, enabled: false });
  for (const title of ["Rename the settings page", "Look into slow first load", "Write the upgrade guide"]) {
    await app.call("tasks.save", { title, workspaceId: workspace.id, agentId: bram.id });
  }
  // Two paired computers, neither reachable from here.
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  fs.writeFileSync(
    path.join(app.paths.config, "remote.json"),
    JSON.stringify({
      version: 1,
      machines: [
        { id: "rm_studio", name: "studio", url: "https://studio.tail0000.ts.net", key: "vfk_e2e_studio", syncDeviceId: null, addedAt: ago(900), lastSeenAt: ago(3) },
        { id: "rm_laptop", name: "laptop", url: "https://laptop.tail0000.ts.net", key: "vfk_e2e_laptop", syncDeviceId: null, addedAt: ago(800), lastSeenAt: ago(600) },
      ],
    }),
    { mode: 0o600 },
  );
  return { ada, bram };
}

test("each list's detail side fits, from a wide window to a narrow one", { timeout: 180_000 }, async () => {
  const app = await launchApp({ size: { width: 1400, height: 900 }, standins: { claude: { turns: CHATS.map(() => ({ say: ["Done."] })) } } });
  const made = await seed(app);

  // An agent is two columns, not three: its chats are behind the chat's title, and the latest
  // ones under the message box until one is open.
  await app.go("Agents");
  await app.click({ name: /Ada/, within: ".list-scroll" });
  await heading(app, "Ada", "Ada");
  await app.click({ name: "Chats", role: "tab", within: ".main" });
  await app.waitFor('[...document.querySelectorAll(".stage .list-panel")].filter((panel) => panel.offsetParent).length === 1', { what: "the agent list as the only list" });
  await app.waitFor('document.querySelectorAll(".session-start .welcome-list .run-row").length === 3', { what: "three recent chats under the message box" });
  await app.click({ name: "Show all", within: ".session-start" });
  await app.waitFor(`${JSON.stringify(CHATS)}.every((title) => document.querySelector(".sheet")?.innerText.includes(title))`, { what: "every chat in the chat menu" });
  await app.click({ name: /Tidy the header/, within: ".sheet .list-scroll" });
  await app.waitFor('!document.querySelector(".sheet") && document.querySelector(".chat-picker")?.innerText.includes("Tidy the header")', { what: "the oldest chat, open" });

  // A skill: its agents beside its text, where a switch puts it on one.
  await app.go("Skills");
  await app.click({ name: /release-notes/, within: ".list-scroll" });
  await heading(app, "release-notes", "the skill");
  expect(await app.eval('document.querySelector(".skill-aside").getBoundingClientRect().left >= document.querySelector(".skill-text").getBoundingClientRect().right')).toBe(true);
  await app.eval('[...document.querySelectorAll(".skill-aside .skill-agent")].find((row) => row.innerText.includes("Bram")).querySelector("input").focus()');
  await app.key("Space");
  await app.waitFor(async () => (await app.call<Array<{ id: string; skills: string[] }>>("agents.list")).find((agent) => agent.id === made.bram.id)?.skills.length === 1, { what: "the skill on Bram" });

  // Folded, each skill is told apart by its own letters, and still named in full.
  await app.click({ name: "Collapse the panel", within: ".list-head" });
  const marks = await app.waitFor<string[]>(
    'document.querySelectorAll(".list-strip .strip-initials").length === 3 && [...document.querySelectorAll(".list-strip .strip-initials")].map((mark) => mark.innerText)',
    { what: "letters in the folded list" },
  );
  expect(new Set(marks).size).toBe(3);
  await app.click({ name: "review-diff", within: ".list-strip" });
  await heading(app, "review-diff", "a skill from the folded list");
  await app.click({ name: "Show the panel", within: ".strip-head" });

  // Routines: whose each one is, and buttons that say what they do.
  await app.go("Routines");
  await app.waitFor('document.querySelectorAll(".routine-who .avatar").length === 2', { what: "each routine's agent" });
  await app.waitFor('[...document.querySelectorAll(".routine-action-label")].filter((label) => label.offsetParent).length === 4', { what: "Run now and Pause in words" });
  await app.click({ name: "Run now · Morning summary" });

  // Remote: nothing connects until a computer is chosen; the rail leads back to the list.
  await app.go("Remote");
  await app.waitFor('document.querySelector(".remote-view .welcome")?.innerText.includes("studio") && !document.querySelector(".remote-tabs [aria-selected=true]")', { what: "the paired computers, none open" });
  expect(await app.eval('!!document.querySelector(".remote-workspace")')).toBe(false);
  await app.click({ name: /laptop/, within: ".remote-view .welcome" });
  await app.waitFor('document.querySelector(".remote-tabs [aria-selected=true]")?.innerText.includes("laptop") && !!document.querySelector(".remote-workspace")', { what: "the laptop, open" });
  await app.go("Remote");
  await app.waitFor('!!document.querySelector(".remote-view .welcome") && !document.querySelector(".remote-tabs [aria-selected=true]")', { what: "the computers again from the rail" });

  // Narrower: an agent's tabs keep their names for the open one and their icons for the rest.
  await resize(app, 820, 700);
  await app.go("Agents");
  await app.waitFor(`!!document.querySelector(".stage .tabs.compact") && document.querySelector(".stage .tabs").scrollWidth <= document.querySelector(".stage .tabs").clientWidth && ${FITS}`, { what: "the agent's tabs within the page" });
  // The agent list folds into its strip as the window narrows; click once the tabs stand still.
  await steady(app, ".stage [role=tab][aria-label=Memory]");
  await app.click({ name: "Memory", role: "tab" });
  await app.waitFor('document.querySelector(".stage [role=tab][aria-selected=true]")?.innerText.includes("Memory")', { what: "the open tab, named" });
  await app.key("ArrowRight");
  await app.waitFor('document.activeElement?.matches("[role=tab][aria-selected=true]") && document.activeElement.innerText.trim().length > 0', { what: "the next tab, named, by keyboard" });

  // Narrowest: a run's title and buttons on one header, nothing sliding sideways.
  await resize(app, 520, 700);
  await app.go("Runs");
  await steady(app, ".list-strip .strip-item:last-child");
  await app.click({ name: /Tidy the header/, within: ".list-strip" });
  await app.waitFor(`${FITS} && (() => {
    const head = document.querySelector(".stage .page-head").getBoundingClientRect();
    const title = document.querySelector(".stage .page-head h1").getBoundingClientRect();
    return title.top >= head.top && title.bottom <= head.bottom && title.width > 60;
  })()`, { what: "the run's title within its header" });
  await steady(app, '.stage .page-head [aria-label="Hand off"]');
  await app.click({ name: "Hand off", within: ".page-head" });
  await app.waitFor('!!document.querySelector("[role=menu]")?.innerText.includes("Bram")', { what: "the agents to hand off to" });
  await app.key("Escape");

  // The board's columns one under the other, none on top of the next.
  await app.go("Tasks");
  await app.waitFor(`${FITS} && (() => {
    const columns = [...document.querySelectorAll(".board .column")].map((column) => column.getBoundingClientRect());
    return columns.length === 4 && columns.every((box, index) => index === 0 || box.top >= columns[index - 1].bottom);
  })()`, { what: "stacked columns that don't overlap" });

  // Routines with none open: the overview follows the list, part of the page.
  await app.go("Routines");
  await app.waitFor(`${FITS} && !!document.querySelector(".routine-board > .welcome.below")?.offsetParent`, { what: "the overview under the routines" });
  for (const view of ["Agents", "Skills", "Chat", "Remote"]) {
    await app.go(view);
    await app.waitFor(FITS, { what: `${view} within the window` });
  }
  expect(app.pageErrors).toEqual([]);
});
