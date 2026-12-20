// Scenario: a routine's prompt is edited, the editor is closed with Esc (the edit kept as a draft),
// and the routine is paused meanwhile. Its editor used to keep the whole form, so the next Save
// switched the routine back on (audit 2026-12-20, M-2). Now the draft holds only the prompt, the
// editor says it has changes that were never saved, and Save keeps the routine paused.

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

type Id = { id: string };
type Routine = { id: string; enabled: boolean; prompt: string };

test("a routine paused while its prompt draft waits stays paused when the draft is saved", async () => {
  // The routine's agent uses Claude Code: a stand-in, as no real CLI is on the app's PATH. It never runs here.
  const app = await launchApp({ standins: { claude: { turns: [{ say: ["Notes written."] }] } } });
  const folder = app.repo("notes", { "README.md": "Notes\n" });
  await app.call("workspaces.add", folder);
  const agent = await app.call<Id>("agents.save", { name: "Arden", brief: "Writes notes.", engine: "claude", places: [folder], allowRoutines: true });
  const routine = await app.call<Id>("routines.save", { name: "Nightly notes", prompt: "Write the notes.", agentId: agent.id, schedule: { kind: "cron", expr: "0 9 * * 1-5" }, enabled: true });

  await app.go("Routines");
  await app.click({ name: /Nightly notes/, within: ".routine-list" });
  await app.click({ name: "Edit" });
  await app.click({ name: "Prompt", role: "textbox" });
  await app.key("End");
  await app.type(" Then check the links.");
  // Esc leaves the editor with the edit kept as a draft.
  await app.key("Escape");
  await app.waitFor(`!document.querySelector('[role="dialog"][aria-label="Nightly notes"]')`, { what: "the editor to close" });

  // Paused meanwhile, as the list's Pause or Viby would.
  await app.call("routines.setEnabled", routine.id, false);

  await app.click({ name: "Edit" });
  await app.waitFor(`[...document.querySelectorAll(".restored-note")].some((n) => n.innerText.includes("never saved"))`, { what: "the editor to say its changes were never saved" });
  const prompt = await app.eval<string>(`[...document.querySelectorAll("textarea")].map((n) => n.value).find((v) => v.includes("Write the notes.")) ?? ""`);
  expect(prompt).toBe("Write the notes. Then check the links.");

  await app.click({ name: "Save", within: ".restored-note" });
  await app.waitFor(
    async () => {
      const saved = (await app.call<Routine[]>("routines.list")).find((item) => item.id === routine.id);
      return saved?.prompt === "Write the notes. Then check the links." ? saved : null;
    },
    { what: "the prompt saved" },
  );
  const saved = (await app.call<Routine[]>("routines.list")).find((item) => item.id === routine.id);
  expect(saved?.enabled).toBe(false);
  await app.waitFor(`!document.querySelector(".restored-note")`, { what: "the notice to go after Save" });
  expect(app.pageErrors).toEqual([]);
});
