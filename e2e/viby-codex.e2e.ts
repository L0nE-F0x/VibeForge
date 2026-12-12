import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("Viby remembers a Codex model and effort and resets incompatible effort on a model switch", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "plan" } },
    standins: { claude: {}, codex: {} },
  });
  const dir = path.join(app.paths.home, ".codex");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-a", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }] },
    { slug: "gpt-b", visibility: "list", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] },
  ] }));
  const pick = (name: string) => app.click({ role: "menuitem", name, within: ".viby-model-popover" });
  const selected = (model: string, effort: string) => app.waitFor(async () => {
    const current = (await app.call<{ orchestrator: { engine: string; model: string; effort?: string } }>("settings.get")).orchestrator;
    return current.engine === "codex" && current.model === model && (current.effort ?? "") === effort;
  }, { what: `saved model ${model} and effort ${effort}` });
  await app.go("Viby");
  await app.click({ name: /Claude Code/, within: ".viby-view" });
  await pick("Codex");
  await pick("gpt-a");
  await selected("gpt-a", "");
  await app.click({ name: "Effort" });
  await pick("ultra effort");
  await selected("gpt-a", "ultra");
  await app.restart();
  await app.go("Viby");
  await app.click({ name: "ultra effort" });
  expect(await app.has({ name: "high effort", role: "menuitem" })).toBe(false);
  await app.key("Escape");
  await app.click({ name: /Codex.*gpt-a/ });
  await pick("gpt-b");
  await selected("gpt-b", "");
  expect(app.pageErrors).toEqual([]);
});
