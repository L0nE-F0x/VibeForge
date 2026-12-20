// Scenario: routine-state.json (when each routine last ran, the copy it keeps) cut short. It used to
// read as "never ran", so the next save wrote that over it and a routine could run again or lose
// its copy (audit 2026-12-20, M-10). Now the window says it can't be read, VibeForge goes on with
// the copy from when it last read, saves nothing over the file, and Use the saved copy puts it back.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

type Id = { id: string };

test("a routine-state.json cut short says so, is never saved over, and comes back with Use the saved copy", async () => {
  const app = await launchApp({ standins: { claude: { turns: [{ say: ["Notes written."], exit: 0 }] } } });
  const folder = app.repo("notes", { "README.md": "Notes\n" });
  await app.call("workspaces.add", folder);
  const agent = await app.call<Id>("agents.save", { name: "Arden", brief: "Writes notes.", engine: "claude", places: [folder], allowRoutines: true });
  const routine = await app.call<Id>("routines.save", { name: "Nightly notes", prompt: "Write the notes.", agentId: agent.id, schedule: { kind: "cron", expr: "0 9 * * 1-5" }, enabled: true });

  // One run, so the file says when it last ran.
  await app.go("Routines");
  await app.click({ name: /Nightly notes/, within: ".routine-list" });
  await app.click({ name: "Run now · Nightly notes" });
  const file = path.join(app.paths.data, "routine-state.json");
  await app.waitFor(() => fs.existsSync(file) && fs.readFileSync(file, "utf8").includes("lastFiredAt"), { what: "the run noted in routine-state.json" });
  const good = fs.readFileSync(file, "utf8");
  await app.waitFor(async () => !(await app.call<Array<{ routineId?: string }>>("live.list")).some((item) => item.routineId === routine.id), { what: "the run to end" });

  // Cut short, as a crash or a full disk leaves it.
  const cut = good.slice(0, Math.floor(good.length / 2));
  fs.writeFileSync(file, cut);
  await app.reload();
  await app.go("Routines");
  await app.waitFor(`[...document.querySelectorAll(".toast.error")].some((n) => n.innerText.includes("routine-state.json can't be read"))`, { what: "the window saying routine-state.json can't be read" });
  const toast = await app.text(".toast.error");
  expect(toast).toContain("VibeForge goes on with the copy from when it last read correctly");

  // Pausing changes the routine's own file only, so it still works; nothing is written over the state.
  await app.call("routines.setEnabled", routine.id, false);
  expect(fs.readFileSync(file, "utf8")).toBe(cut);

  await app.click({ name: "Use the saved copy", within: ".toast.error" });
  await app.waitFor(`![...document.querySelectorAll(".toast.error")].some((n) => n.innerText.includes("routine-state.json"))`, { what: "the notice to go" });
  expect(fs.readFileSync(file, "utf8")).toContain("lastFiredAt");
  expect(fs.readFileSync(`${file}.broken`, "utf8")).toBe(cut);
  expect(app.pageErrors).toEqual([]);
});
