// Scenario: Viby is on watch while you are away, and the phone shows it: until when, over how many CLIs, and
// what waits for you. You stop it there. It asks first, and then its report is in the conversation.

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";
import { freePort, openPhone } from "./driver/phone.js";

test("the phone shows a watch and what waits for you, and ends it with its report", { timeout: 120_000 }, async () => {
  const port = await freePort();
  const app = await launchApp({
    mainProcess: true,
    settings: { companion: { enabled: true, port }, orchestrator: { engine: "claude" } },
    standins: {
      claude: { live: { look: "claude" } },
      codex: { live: { look: "codex", steps: ["npm run deploy"], gates: ["deploy"], prompts: [{ step: 1, show: "approval" }] } },
    },
  });
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string }> }>("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  const start = async (engineId: string, prompt?: string) => (await app.call<{ ptyId: string }>("code.engine", { workspaceId: workspaces[0].id, engineId, prompt })).ptyId;
  await app.call("watch.start", { goal: "The site is online.", ptyIds: [await start("claude"), await start("codex", "Put the site online.")] });

  const phone = await openPhone(app, port);
  await phone.tap('[data-tab="maestro"]');
  const panel = () => phone.evaluate<string>(`document.querySelector(".orch-watch").innerText`);
  await app.waitFor(async () => /^On watch until .+ · 2 CLIs\nStop\nCodex · Atlas asks in its terminal: Would you like to run the following command\?/.test(await panel()), { what: "the phone to say what waits" });

  await phone.tap(".orch-watch button");
  await phone.tap(".confirm-sheet .ghost");
  expect(await panel()).toContain("On watch until");
  await phone.tap(".orch-watch button");
  await phone.tap(".confirm-sheet .btn");
  await phone.shows(`document.querySelector(".orch-watch").hidden`, "the watch to be over");
  const report = `[...document.querySelectorAll(".orch-turn")].find((turn) => turn.innerText.includes("You stopped my watch."))`;
  await phone.shows(`Boolean(${report})`, "its report");
  expect(await phone.evaluate(`[${report}.innerText.includes("What it was for: The site is online."), ${report}.querySelectorAll("button").length]`)).toEqual([true, 0]);
  expect(await app.call("orchestrator.get")).not.toHaveProperty("watch");
  expect(await phone.errors()).toEqual([]);
  expect(app.pageErrors).toEqual([]);
});
