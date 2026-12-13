// Scenario: a task's CLI finishes while you're looking elsewhere. Tasks, not Code, gets the dot, and
// its tooltip says who finished; marking every run reviewed in Runs puts it out. (It used to be that the
// dot sat on Code and only went out when you opened the task's workspace there.)

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const dot = (view: string) =>
  `(() => { const button = [...document.querySelectorAll(".rail .rail-btn")].find((item) => item.textContent?.includes(${JSON.stringify(view)})); return button ? (button.querySelector(".rail-dot")?.className ?? "none") : null; })()`;
const tip = (view: string) =>
  `[...document.querySelectorAll(".rail .rail-btn")].find((item) => item.textContent?.includes(${JSON.stringify(view)}))?.getAttribute("data-tip") ?? ""`;

test("mute a workspace from its context menu, keep it muted on restart and unmute from its actions", async () => {
  const app = await launchApp({
    settings: { notify: true },
    standins: { claude: { turns: [{ say: ["Working"], gate: "both", after: ["Done."] }] } },
  });
  for (const name of ["swarm", "notes"]) await app.call("workspaces.add", app.repo(name, { "README.md": name }));
  await app.go("Code");
  const row = `[...document.querySelectorAll(".workspace-row")].find(el => el.querySelector(".row-title")?.textContent === "swarm")`;
  const muted = `Boolean(${row}?.querySelector('[aria-label="Notifications muted"]'))`;
  const point = await app.waitFor<{ x: number; y: number }>(
    `(() => { const box = ${row}?.getBoundingClientRect(); return box?.width && { x: box.left + box.width / 2, y: box.top + box.height / 2 }; })()`,
    { what: "the swarm workspace" },
  );
  await app.send("Input.dispatchMouseEvent", { ...point, type: "mousePressed", button: "right", buttons: 2, clickCount: 1 });
  await app.send("Input.dispatchMouseEvent", { ...point, type: "mouseReleased", button: "right", buttons: 0, clickCount: 1 });
  await app.waitFor(() => app.has({ name: "Mute notifications", role: "menuitem" }), { what: "the mute action" });
  await app.screenshot("workspace-menu");
  await app.click({ name: "Mute notifications", role: "menuitem" });
  await app.waitFor(muted, { what: "the muted bell on swarm" });
  await app.restart();
  await app.go("Code");
  await app.waitFor(muted, { what: "the same bell after restart" });
  await app.go("Home");
  await app.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const workspaceId of ["swarm", "notes"]) await app.call("code.engine", { workspaceId, engineId: "claude", cols: 100, rows: 30 });
  await app.waitFor(async () => (await app.text()).includes("2 terminals running"), { what: "both terminals on Home" });
  app.openGate("both");
  await app.waitFor(async () => (await app.call<unknown[]>("live.list")).length === 0, { what: "both CLIs to exit" });
  await app.waitFor(`(${tip("Code")}).includes("notes")`, { what: "a notification for notes" });
  expect(await app.eval(tip("Code"))).not.toContain("swarm");
  await app.waitFor(async () => (await app.text(".toasts")).includes("notes"), { what: "the pop-up for notes" });
  expect(await app.text(".toasts")).not.toContain("swarm");

  await app.go("Code");
  await app.send("Input.dispatchMouseEvent", { ...point, type: "mouseMoved" });
  await app.click({ name: "Workspace actions", role: "button", within: '.workspace-row:has([aria-label="Notifications muted"])' });
  await app.waitFor(() => app.has({ name: "Unmute notifications", role: "menuitem" }), { what: "the unmute action" });
  await app.screenshot("workspace-muted");
  await app.click({ name: "Unmute notifications", role: "menuitem" });
  await app.waitFor(`!${muted}`, { what: "the muted bell to disappear" });
  expect(await app.eval(tip("Code"))).not.toContain("swarm");
});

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
