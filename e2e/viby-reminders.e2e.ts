// Scenarios: you ask Viby to let you know when something is getting close, and it does, over whatever
// view you are on, until you answer it; and you react to its answers, which its next ones are told.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

interface Saved {
  id: string;
  text: string;
  due: string;
  leads: number[];
  alert?: { lead: number | null };
  snoozedUntil?: string;
  doneAt?: string;
}

const CARD = ".reminder-card";

test("a reminder set by asking counts down in Viby's header, then shows over any view until it is answered", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "go" } },
    standins: {
      claude: {
        plans: [
          {
            match: "let me know when",
            structured: { say: "I'll remind you, and two hours and one hour before.", steps: [{ kind: "reminder", action: "create", workspace: "jam", prompt: "Submit the jam entry", schedule: "in 3 hours", options: "before=2h,1h" }] },
          },
        ],
      },
    },
  });
  const added = await app.call<{ workspaces: Array<{ id: string }> }>("workspaces.add", app.repo("jam", { "README.md": "jam\n" }));
  const workspaceId = added.workspaces[0].id;
  const saved = async () => (await app.call<{ reminders?: Saved[] }>("orchestrator.get")).reminders ?? [];

  await app.go("Viby");
  await app.call("orchestrator.ask", "let me know when the jam is getting close, two and one hours before");
  await app.waitFor(async () => (await saved()).length === 1, { what: "the reminder" });
  expect((await saved())[0]).toMatchObject({ text: "Submit the jam entry", leads: [120, 60, 0] });
  await app.waitFor(async () => /^2h 59m$/.test((await app.text(".viby-view .reminder-pill")).trim()), { what: "the countdown in the header" });
  await app.screenshot("viby-reminder-set");
  await app.click({ name: "Reminders", role: "button", within: ".viby-view" });
  await app.waitFor(async () => (await app.text(".reminder-list")).includes("also 2 hours, 1 hour before"), { what: "the list" });
  expect(await app.eval(`(() => { const list = document.querySelector(".reminder-list").closest(".popover"); return list.scrollWidth <= list.clientWidth; })()`)).toBe(true);
  await app.screenshot("viby-reminder-list");
  await app.key("Escape");

  // One that is nearly due, with you somewhere else.
  await app.go("Home");
  const soon = await app.call<Saved>("reminders.save", { text: "Upload the build", due: new Date(Date.now() + 2500).toISOString(), leads: [], workspaceId });
  await app.waitFor(`!!document.querySelector(${JSON.stringify(CARD)})`, { what: "the card over Home" });
  expect(await app.text(CARD)).toMatch(/Reminder · jam[\s\S]*Upload the build[\s\S]*You asked me today at/);
  await app.screenshot("reminder-card");

  // It waits through a restart, and a snooze puts it away.
  await app.restart();
  await app.waitFor(`!!document.querySelector(${JSON.stringify(CARD)})`, { what: "the same card after a restart" });
  await app.click({ name: "Snooze", role: "button", within: CARD });
  await app.click({ name: "5 minutes", role: "button", within: CARD });
  await app.waitFor(`!document.querySelector(${JSON.stringify(CARD)})`, { what: "the card to go" });
  expect((await saved()).find((item) => item.id === soon.id)?.snoozedUntil).toBeTruthy();

  // The next one: to its project, and done.
  await app.call("reminders.done", soon.id);
  const again = await app.call<Saved>("reminders.save", { text: "Post the trailer", due: new Date(Date.now() + 1500).toISOString(), leads: [], workspaceId });
  await app.waitFor(async () => (await app.text("body")).includes("Post the trailer"), { what: "the next card" });
  await app.click({ name: "Open project", role: "button", within: CARD });
  await app.waitFor('document.querySelector(\'nav.rail button[aria-label="Code"]\')?.getAttribute("aria-current") === "page"', { what: "the project in Code" });
  await app.click({ name: "Done", role: "button", within: CARD });
  await app.waitFor(async () => Boolean((await saved()).find((item) => item.id === again.id)?.doneAt) || !(await saved()).some((item) => item.id === again.id), { what: "the reminder to be done" });
  await app.waitFor(`!document.querySelector(${JSON.stringify(CARD)})`, { what: "no card left" });

  // Viby said it in the conversation as well, and one can be added by hand and deleted with Undo.
  await app.go("Viby");
  expect(await app.text(".viby-view")).toContain("Post the trailer");
  await app.click({ name: "Reminders", role: "button", within: ".viby-view" });
  await app.click({ name: "Add reminder", role: "button" });
  await app.type("Thank the testers");
  await app.click({ name: "10 minutes before", role: "button" });
  await app.screenshot("viby-reminder-form");
  await app.click({ name: "Save", role: "button", within: ".reminder-form" });
  await app.waitFor(async () => (await saved()).some((item) => item.text === "Thank the testers" && item.leads[0] === 10), { what: "the one added by hand" });
  // Due in an hour, so it is listed ahead of the one in three.
  await app.click({ name: "Delete", role: "button", within: ".reminder-row:first-child" });
  await app.waitFor(async () => !(await saved()).some((item) => item.text === "Thank the testers"), { what: "it to be deleted" });
  await app.click({ name: "Undo", role: "button", within: ".toasts" });
  await app.waitFor(async () => (await saved()).some((item) => item.text === "Thank the testers"), { what: "it to come back" });
  expect(app.pageErrors).toEqual([]);
});

test("a reaction stays on its answer, asks what to do differently, and is told to the next turn", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "go" } },
    standins: { claude: { plans: [{ match: "second thing", structured: { say: "Short.", steps: [] } }, { match: "first thing", structured: { say: "Here is a long story about it.", steps: [] } }] } },
  });
  await app.go("Viby");
  await app.call("orchestrator.ask", "the first thing");
  const row = ".viby-view .orch-turn .reactions";
  await app.waitFor(`document.querySelectorAll(${JSON.stringify(`${row} .reaction`)}).length === 5`, { what: "five reactions under the answer" });
  await app.click({ name: "Don't like: less of this", role: "button", within: row });
  await app.waitFor(`!!document.querySelector(${JSON.stringify(`${row} input`)})`, { what: "the question what to do differently" });
  await app.screenshot("viby-reaction-ask");
  await app.eval(`document.querySelector(${JSON.stringify(`${row} input`)}).focus()`);
  await app.type("Keep it to one sentence");
  await app.key("Enter");
  await app.waitFor(async () => (await app.text(row)).includes("Viby will keep it in mind."), { what: "the thanks" });

  await app.restart();
  await app.go("Viby");
  const pressed = `document.querySelector(${JSON.stringify(`${row} [aria-pressed="true"]`)})?.getAttribute("aria-label")`;
  await app.waitFor(`${pressed} === "Don't like: less of this"`, { what: "the reaction after a restart" });
  await app.call("orchestrator.ask", "the second thing");
  const log = () => fs.readFileSync(path.join(app.paths.standins, "claude.calls.jsonl"), "utf8");
  await app.waitFor(() => log().includes("Keep it to one sentence"), { what: "the planner to be told" });

  await app.click({ name: "More", role: "button", within: ".viby-view" });
  await app.click({ name: /memory/i, role: "button", within: ".viby-more-popover" });
  await app.waitFor(`document.querySelectorAll(".learned-list li").length === 1`, { what: "what Viby learned" });
  await app.screenshot("viby-learned");
  await app.click({ name: "Forget this", role: "button" });
  await app.waitFor(`document.querySelectorAll(".learned-list li").length === 0`, { what: "it to be forgotten" });
  expect(await app.call<unknown[]>("orchestrator.reactions")).toEqual([]);
  expect(app.pageErrors).toEqual([]);
});
