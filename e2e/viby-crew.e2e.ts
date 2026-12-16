import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("a running CLI posts progress, receives a personal answer and asks Viby again on its own socket", async () => {
  const script = [
    'test -S "$VIBEFORGE_SOCKET"',
    'vibeforge viby status "Search tests passed on the merged branch."',
    'vibeforge viby ask "Which view needs a regression test?" > "$HOME/first"',
    'vibeforge viby ask "Which screen size should I cover?" > "$HOME/second"',
    'vibeforge viby status "Both checks passed."',
    'echo "Finished the checks."',
  ].join(" && ");
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "never" } },
    engines: [
      { id: "claude", label: "Claude Code", bin: "claude", args: [] },
      { id: "tester", label: "Test Runner", bin: "/bin/bash", args: ["-c", script, "tester"], promptArgs: ["{prompt}"] },
    ],
    standins: { claude: { plans: [
      { match: "Which screen size", structured: { say: "The narrow phone layout.", steps: [] } },
      { match: "Which view", structured: { say: "The search panel.", steps: [] } },
      { match: "Check the merged branch", structured: { say: "Checking the merged branch.", steps: [
        { kind: "start", engine: "tester", workspace: "Atlas", prompt: "Check search and layout.", inPlace: true },
      ] } },
    ] } },
  });
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.go("Viby");
  await app.call("orchestrator.ask", "Check the merged branch in Atlas with Test Runner");
  const editor = 'document.querySelector(".orch-crew input")';
  await app.waitFor(`!!${editor}`, { what: "a question in Viby before the CLI exits" });
  expect(await app.text(".viby-view")).toContain("Search tests passed on the merged branch.");
  expect(await app.text(".viby-view")).toContain("Which view needs a regression test?");
  expect(await app.eval(`document.activeElement === ${editor}`)).toBe(false);
  const click = (name: string) => app.click({ name, role: "button", within: ".orch-crew:has(input)" });
  await click("Draft with Viby");
  await app.waitFor(`${editor}?.value === "The search panel."`, { what: "a draft for review" });
  const first = path.join(app.paths.home, "first");
  expect(fs.readFileSync(first, "utf8")).toBe("");
  await app.eval(`${editor}.focus()`);
  await app.key("End");
  await app.type(" Include filters.");
  await click("Send");
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Which screen size should I cover?"), { what: "the next question" });
  expect(fs.readFileSync(first, "utf8")).toBe("Reply from the person in Viby\nThe search panel. Include filters.\n");
  await click("Auto-reply");
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Both checks passed."), { what: "the last status" });
  expect(fs.readFileSync(path.join(app.paths.home, "second"), "utf8")).toBe("Advice from Viby (no approval granted)\nThe narrow phone layout.\n");
  expect(await app.text(".viby-view")).toContain("Viby’s advice");
  expect(app.pageErrors).toEqual([]);
});
