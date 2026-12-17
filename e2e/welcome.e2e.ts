// Nothing opens by itself: each view with a list starts on its welcome screen, whose shortcuts come
// from what is there. Links, the switcher and notifications still land on the very thing they name,
// and pressing a view's rail button or name again leads back.
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Id = { id: string };
const SIZE = { cols: 100, rows: 30 };
const resize = (app: App, width: number, height: number) =>
  app.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
const finished = (app: App, runId: string) =>
  app.waitFor(async () => (await app.call<{ run: { status: string } }>("runs.get", runId)).run.status !== "running", { what: "the run to finish" });
/** The welcome screen with this title, and nothing picked in the list beside it. Code stays mounted behind the others, so only what shows counts. */
const welcome = (app: App, title: string) =>
  app.waitFor(
    `(() => {
      const shown = (selector) => [...document.querySelectorAll(selector)].filter((node) => node.offsetParent);
      return shown(".stage .welcome h2").some((node) => node.innerText === ${JSON.stringify(title)})
        && !shown(".list-scroll [aria-current=true], .routine-list [aria-current=true], .list-strip .strip-item[aria-current=true]:not([aria-label=Overview])").length;
    })()`,
    { what: `the welcome screen "${title}" with nothing picked` },
  );
const heading = (app: App, text: string, what: string) => app.waitFor(`document.querySelector(".stage .page-head h1")?.innerText === ${JSON.stringify(text)}`, { what });
const AGENTS = "Work with an agent";
const SKILLS = "Teach your agents how you do things";
const ROUTINES = "Put an agent on a schedule";
const RUNS = "Look back at a session";

async function seed(app: App) {
  const folder = app.repo("pear-site", { "README.md": "Pears\n" });
  await app.call("workspaces.add", folder);
  const agent = (name: string) => app.call<Id>("agents.save", { name, brief: `You are ${name}.`, engine: "claude", places: [folder], allowRoutines: true });
  const ada = await agent("Ada");
  const bram = await agent("Bram");
  const links = await app.call<Id>("skills.save", { name: "check-links", description: "Find broken links", body: "# Links" });
  const notes = await app.call<Id>("skills.save", { name: "release-notes", description: "Write the notes", body: "# Notes" });
  await app.call("skills.setAgents", notes.id, [bram.id]);
  const routine = await app.call<Id>("routines.save", { name: "Morning summary", agentId: ada.id, prompt: "What changed?", schedule: { kind: "cron", expr: "0 9 * * 1-5" }, enabled: true });
  await app.call("routines.save", { name: "Check links", agentId: ada.id, prompt: "Any broken?", schedule: { kind: "cron", expr: "0 10 * * 1" }, enabled: false });
  const chat = await app.call<Id>("chats.create", { agentId: bram.id });
  const { runId } = await app.call<{ runId: string }>("chats.send", chat.id, "Look at the header", SIZE);
  await finished(app, runId);
  return { ada, bram, links, notes, routine, runId };
}

test("views start on their welcome screen, shortcuts and links open the thing itself, and the rail leads back", async () => {
  const app = await launchApp({ mainProcess: true, standins: { claude: { turns: [{ say: ["Looked at it."] }] } } });
  const made = await seed(app);
  const follow = (event: string, payload: unknown) =>
    app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:${event}", ${JSON.stringify(payload)}), true`);

  // Every view, the first time it is opened.
  for (const [view, title] of [["Agents", AGENTS], ["Skills", SKILLS], ["Routines", ROUTINES], ["Runs", RUNS]]) {
    await app.go(view);
    await welcome(app, title);
  }
  // A run is marked reviewed by opening it, so looking at the list alone leaves it waiting.
  expect((await app.call<{ run: { openedAt: string | null } }>("runs.get", made.runId)).run.openedAt).toBeNull();

  // The shortcuts come from what is there.
  await app.go("Agents");
  expect(await app.text(".welcome")).toMatch(/WAITING FOR YOU\s+Bram\s+1 run to review/i);
  expect(await app.text(".welcome")).toMatch(/PICK UP WHERE YOU LEFT OFF\s+Look at the header/i);
  await app.go("Skills");
  expect(await app.text(".welcome")).toMatch(/NOT ON ANY AGENT YET\s+check-links[\s\S]*USED BY YOUR AGENTS\s+release-notes\s+Bram/i);
  await app.go("Routines");
  expect(await app.text(".welcome")).toMatch(/UP NEXT\s+Morning summary/i);

  // Start reviewing opens the run that waits; the overview button leaves it, and Back returns.
  await app.go("Runs");
  await app.click({ name: "Review 1 run", within: ".welcome" });
  await app.waitFor('!!document.querySelector(".stage .run-overview")', { what: "the run to review" });
  await app.waitFor(async () => Boolean((await app.call<{ run: { openedAt: string | null } }>("runs.get", made.runId)).run.openedAt), { what: "the run marked reviewed" });
  await app.click({ name: "Overview", within: ".list-head" });
  await welcome(app, RUNS);
  await app.key("Alt+ArrowLeft");
  await app.waitFor('!!document.querySelector(".stage .run-overview")', { what: "the run again by Back" });

  // By keyboard: a row of the welcome screen is a button like any other.
  await app.go("Agents");
  await app.eval('[...document.querySelectorAll(".welcome .run-row")].find((row) => row.innerText.includes("Look at the header")).focus()');
  await app.key("Enter");
  await heading(app, "Bram", "Bram's chat");
  // Left and come back to: still Bram. The rail button once more, then the view's name: the overview.
  await app.go("Home");
  await app.go("Agents");
  await heading(app, "Bram", "Bram, as it was left");
  await app.go("Agents");
  await welcome(app, AGENTS);
  await app.click({ name: /Ada/, within: ".list-scroll" });
  await heading(app, "Ada", "Ada");
  await app.click({ name: "Agents", within: ".list-head" });
  await welcome(app, AGENTS);
  expect(await app.eval('document.activeElement?.matches(".view-title")')).toBe(true);

  // A notification, the tray and the switcher name one thing and land on it, from its own view or another.
  await follow("open-route", { route: { view: "routines", routineId: made.routine.id } });
  await app.waitFor('document.querySelector(".routine-detail h2")?.innerText === "Morning summary"', { what: "the routine from a notification" });
  await app.go("Routines");
  await welcome(app, ROUTINES);
  await app.click({ name: "Search routines", role: "textbox" });
  await app.type("nothing like this");
  await app.waitFor('!document.querySelector(".routine-row")', { what: "a search that hides every routine" });
  await follow("open-route", { route: { view: "routines", routineId: made.routine.id } });
  await app.waitFor('document.querySelector(".routine-detail h2")?.innerText === "Morning summary"', { what: "the routine a search was hiding" });
  await follow("open-run", { runId: made.runId });
  await app.waitFor('!!document.querySelector(".stage .run-overview")', { what: "the run from a notification" });
  await app.key("Ctrl+K");
  await app.waitFor('!!document.activeElement?.closest(".palette, .modal, [role=dialog]")', { what: "the switcher" });
  await app.type("check-links");
  await app.waitFor('!!document.querySelector("[role=option][aria-selected=true]")?.innerText.includes("check-links")', { what: "the skill in the switcher" });
  await app.key("Enter");
  await heading(app, "check-links", "the skill from the switcher");

  // Deleting what is open lands on the overview, not inside another skill.
  await app.click({ name: "Delete skill", within: ".page-head" });
  await welcome(app, SKILLS);

  // A reload keeps the place; a new start opens the same view, on its overview.
  await app.click({ name: /release-notes/, within: ".list-scroll" });
  await heading(app, "release-notes", "the skill left");
  await app.reload();
  await heading(app, "release-notes", "the same skill after a reload");
  await app.restart();
  await welcome(app, SKILLS);
  await app.go("Agents");
  await welcome(app, AGENTS);
  expect(app.pageErrors).toEqual([]);
});

test("with nothing in them yet, views explain themselves and offer somewhere to start", async () => {
  const app = await launchApp({ standins: { claude: {} } });
  await app.go("Tasks");
  await welcome(app, "Hand a piece of work to an agent");
  expect(await app.text(".welcome")).toMatch(/YOU'LL ALSO NEED\s+Create an agent[\s\S]*Open a project folder/i);
  await app.go("Runs");
  await welcome(app, RUNS);
  expect(await app.text(".welcome")).toContain("There are none yet.");
  await app.go("Routines");
  await welcome(app, ROUTINES);
  await app.click({ name: "Create an agent first", within: ".welcome" });
  await welcome(app, AGENTS);

  // A template fills the form in. Looked at and closed, it isn't a draft.
  await app.click({ name: /Reviewer/, within: ".welcome" });
  const field = (index: number) => app.eval<string>(`document.querySelectorAll(".modal input")[${index}]?.value`);
  await app.waitFor(async () => (await field(0)) === "Reviewer", { what: "the template in the form" });
  await app.key("Escape");
  await app.waitFor('!document.querySelector(".modal")', { what: "the form to close" });
  await app.click({ name: "New agent", within: ".welcome" });
  await app.waitFor(async () => (await field(0)) === "", { what: "an empty form" });
  // Something typed is one: the templates step aside for it.
  await app.type("Nora");
  await app.key("Escape");
  await app.click({ name: "Continue your draft", within: ".welcome" });
  await app.waitFor(async () => (await field(0)) === "Nora", { what: "the draft again" });
  await app.key("Escape");
  expect(await app.text(".welcome")).not.toMatch(/Start from a template/i);

  // An idea opens as a new skill, and nothing is saved until Create.
  await app.go("Skills");
  await welcome(app, SKILLS);
  await app.click({ name: /code-review/, within: ".welcome" });
  await app.waitFor('document.querySelector(".stage .page-body input")?.value === "code-review" && document.querySelector(".stage textarea")?.value.includes("## Verify")', { what: "the idea as a new skill" });
  expect(await app.call("skills.list")).toEqual([]);
  await app.click({ name: "Create skill", within: ".page-head" });
  await app.waitFor(async () => (await app.call<Id[]>("skills.list")).length === 1, { what: "the skill created" });

  // With an agent, Routines has ideas of its own.
  const folder = app.repo("pear-site", { "README.md": "Pears\n" });
  await app.call("agents.save", { name: "Ada", brief: "You are Ada.", engine: "claude", places: [folder], allowRoutines: true });
  await app.go("Routines");
  await app.click({ name: /Dependency check/, within: ".welcome" });
  await app.waitFor('document.querySelector(".sheet input")?.value === "Dependency check" && document.querySelector(".sheet")?.innerText.includes("only on Monday")', { what: "the idea as a new routine" });
  expect(await app.call("routines.list")).toEqual([]);
  expect(app.pageErrors).toEqual([]);
});

test("in a narrow window the folded list still leads back, and nothing slides sideways", async () => {
  const app = await launchApp({ size: { width: 820, height: 640 }, standins: { claude: { turns: [{ say: ["Looked at it."] }] } } });
  await seed(app);
  const fits = 'document.querySelector(".stage").scrollWidth <= document.querySelector(".stage").clientWidth && document.querySelector(".stage .welcome, .stage .session-start").scrollWidth <= document.querySelector(".stage .welcome, .stage .session-start").clientWidth';
  await app.go("Agents");
  await welcome(app, AGENTS);
  await app.click({ name: "Ada", within: ".list-strip" });
  await heading(app, "Ada", "Ada from the folded list");
  await app.click({ name: "Overview", within: ".list-strip" });
  await welcome(app, AGENTS);
  await resize(app, 520, 600);
  for (const view of ["Skills", "Runs", "Chat", "Agents"]) {
    await app.go(view);
    await app.waitFor(`!!document.querySelector(".stage .welcome, .stage .session-start") && ${fits}`, { what: `${view} within the window` });
  }
  expect(app.pageErrors).toEqual([]);
});
