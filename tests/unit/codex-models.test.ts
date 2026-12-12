import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { codexModels } from "../../src/core/codex-models.js";
import { effortForModel, plannerEfforts } from "../../src/shared/launch-options.js";
import { tempDir } from "./fixtures/service-harness.js";

const row = { id: "custom", bin: "/usr/bin/codex" };

test("Codex offers visible models in cache order, with each model's own effort levels", async () => {
  const home = tempDir();
  const dir = path.join(home, ".codex");
  fs.mkdirSync(dir);
  const file = path.join(dir, "models_cache.json");
  const model = (slug: string, ...levels: string[]) => ({
    slug, visibility: "list", supported_reasoning_levels: levels.map((effort) => ({ effort })),
  });
  fs.writeFileSync(file, JSON.stringify({ models: [
    null, { ...model("hidden"), visibility: "hide" }, model("--invalid"),
    model("gpt-b", "ultra", "low", "high", "high", "unknown"),
    model("gpt-a", "low", "high"), model("gpt-b"),
  ] }));
  const models = await codexModels(home, "");
  expect(models).toEqual([{ id: "gpt-b", efforts: ["low", "high", "ultra"] }, { id: "gpt-a", efforts: ["low", "high"] }]);
  expect(await codexModels(tempDir(), dir)).toEqual(models);
  expect(plannerEfforts(row, "", models)).toEqual(["low", "high"]);
  expect(effortForModel(row, "gpt-b", "ultra", models)).toBe("ultra");
  expect(effortForModel(row, "gpt-a", "ultra", models)).toBe("");
  expect(effortForModel(row, "gpt-a", "high", models)).toBe("high");
  expect(effortForModel(row, "custom", "xhigh", models)).toBe("xhigh");
});

test("a missing or incomplete Codex cache leaves manual entry available", async () => {
  const home = tempDir();
  expect(await codexModels(home, "")).toEqual([]);
  fs.writeFileSync(path.join(home, "models_cache.json"), "{");
  expect(await codexModels(home, home)).toEqual([]);
});
