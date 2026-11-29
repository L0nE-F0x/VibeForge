// Scenario: a task's CLI finishes while you're looking elsewhere. Tasks, not Code, gets the dot, and
// its tooltip says who finished; marking every run reviewed in Runs puts it out. (It used to be that the
// dot sat on Code and only went out when you opened the task's workspace there.)

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const dot = (view: string) =>
  `(() => { const button = [...document.querySelectorAll(".rail .rail-btn")].find((item) => item.textContent?.includes(${JSON.stringify(view)})); return button ? (button.querySelector(".rail-dot")?.className ?? "none") : null; })()`;
const tip = (view: string) =>
  `[...document.querySelectorAll(".rail .rail-btn")].find((item) => item.textContent?.includes(${JSON.stringify(view)}))?.getAttribute("data-tip") ?? ""`;

test("a finished task lights Tasks, says who, and goes out once its run is reviewed", async () => {
  const app = await launchApp({
    standins: { claude: { turns: [{ match: "Tidy the README", say: ["Tidying README.md"], files: { "README.md": "tidy\n" }, after: ["Done."] }] } },
  });
  const repo = app.repo("notes", { "README.md": "messy\n" });
  const added = await app.call<{ workspaces: Array<{ id: string; path: string }> }>("workspaces.add", repo);
  const workspaceId = added.workspaces.find((w) => w.path === repo)!.id;
  const agent = await app.call<{ id: string }>("agents.save", { name: "Tidier", brief: "Tidies files.", engine: "claude", places: [repo] });
  const task = await app.call<{ id: string }>("tasks.save", { title: "Tidy the README", body: "Tidy the README.", agentId: agent.id, workspaceId, isolated: false });

  // Started from elsewhere and never looked at: you're on Home the whole time.
  await app.go("Home");
  await app.call("tasks.execute", task.id, { cols: 100, rows: 30 }, true);
  await app.waitFor(async () => (await app.call<Array<{ id: string; status: string; lastRun: { live: boolean } | null }>>("tasks.list")).find((item) => item.id === task.id)?.lastRun?.live === false, {
    what: "the task's run to finish",
    timeoutMs: 30_000,
  });

  const tasksDot = await app.waitFor(`(${dot("Tasks")}) !== "none" ? ${dot("Tasks")} : null`, { what: "a dot on Tasks" });
  expect(tasksDot).toContain("done");
  expect(await app.eval(dot("Code"))).toBe("none");
  expect(await app.eval<string>(tip("Tasks"))).toContain("Tidier has finished");
  await app.screenshot("rail-task-finished");

  // Mark all reviewed, as the Runs panel's button does: the dot goes out.
  await app.waitFor(async () => (await app.call<Array<{ id: string }>>("runs.inbox")).length > 0, { what: "the run waiting for review" });
  await app.call("runs.markAllOpened");
  await app.waitFor(`(${dot("Tasks")}) === "none"`, { what: "the dot on Tasks to go out" });
  expect(await app.eval(dot("Code"))).toBe("none");
  await app.screenshot("rail-reviewed");
});
