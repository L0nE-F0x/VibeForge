// Scenario: Apply never loses the person's work. A task's copy moves the lib folder to src while
// the person adds a file of their own in lib (staged, with more unsaved-to-git work on top). Apply
// brings the move in, leaves the person's file where it is with every byte, names it in the
// toast, and keeps the copy, so nothing is lost on either side.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type Task = { id: string; status: string; copy: { path: string; branch: string } | null; lastRun: { live: boolean; status: string } | null };
const taskOf = async (app: App, id: string) => (await app.call<Task[]>("tasks.list")).find((task) => task.id === id);
const toasts = (app: App) => app.text(".toasts");

async function openTask(app: App, title: string) {
  await app.go("Tasks");
  const open = await app.waitFor(`document.querySelector(".task-page h1")?.textContent === ${JSON.stringify(title)} ? "open" : document.querySelector(".stage .task-card") ? "closed" : null`, { what: "the board or the task's page" });
  if (open === "closed") await app.click({ name: new RegExp(`^${title}`), role: "button", within: ".board" });
  await app.waitFor(`document.querySelector(".task-page h1")?.textContent === ${JSON.stringify(title)}`, { what: `the page of "${title}"` });
}

test("Apply keeps a file the person added in a folder the copy moved, and says so", async () => {
  const app = await launchApp({
    standins: {
      claude: { turns: [{ match: "Move lib", say: ["Moving lib to src"], files: { "NOTES.md": "moved lib to src\n" }, after: ["Done."] }] },
    },
  });
  const repo = app.repo("site", { "lib/a.ts": "export const a = 1;\n", "lib/b.ts": "export const b = 2;\n" });
  const added = await app.call<{ workspaces: Array<{ id: string; path: string }> }>("workspaces.add", repo);
  const workspaceId = added.workspaces.find((w) => w.path === repo)!.id;
  const agent = await app.call<{ id: string }>("agents.save", { name: "Mover", brief: "Moves folders.", engine: "claude", places: [repo] });
  const task = await app.call<{ id: string }>("tasks.save", { title: "Move lib", body: "Move lib to src.", agentId: agent.id, workspaceId, isolated: true });

  await openTask(app, "Move lib");
  await app.click({ name: "Execute", role: "button", within: ".task-page" });
  await app.waitFor(async () => {
    const now = await taskOf(app, task.id);
    return now?.status === "review" && !now.lastRun?.live && now.copy;
  }, { what: "the task to finish in its copy" });
  const copy = (await taskOf(app, task.id))!.copy!;
  // The CLI's move, done in its copy as a CLI would.
  app.git(copy.path, "mv", "lib", "src");

  // Meanwhile, in the workspace, the person starts a file of their own in lib.
  fs.writeFileSync(path.join(repo, "lib/new.ts"), "export const mine = 1;\n");
  app.git(repo, "add", "lib/new.ts");
  fs.appendFileSync(path.join(repo, "lib/new.ts"), "// still going\n");

  await app.click({ name: "Apply to site", role: "button" });
  await app.waitFor(async () => (await toasts(app)).includes("lib/new.ts couldn't be brought in safely"), { what: "the toast naming the person's file" });

  // Their file is where they left it, byte for byte; the copy's move came in; the copy stays.
  expect(fs.readFileSync(path.join(repo, "lib/new.ts"), "utf8")).toBe("export const mine = 1;\n// still going\n");
  expect(fs.readFileSync(path.join(repo, "src/a.ts"), "utf8")).toBe("export const a = 1;\n");
  expect(fs.existsSync(path.join(repo, "src/new.ts"))).toBe(false);
  expect((await taskOf(app, task.id))?.copy?.path).toBe(copy.path);
  expect(fs.existsSync(copy.path)).toBe(true);
  // The person's staged version is still staged.
  expect(app.git(repo, "show", ":lib/new.ts")).toBe("export const mine = 1;\n");

  expect(app.pageErrors).toEqual([]);
});
