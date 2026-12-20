// Scenario (audit 2026-12-20, H-1): a planner wrote a computer step that clicked "Never ask" in
// VibeForge's own Settings, and approvals were switched off without Go. VibeForge's own controls are
// off-limits to computer use: the plan waits when it is made, Go doesn't make it press the control,
// and the approval level stays as the person set it. A stand-in planner answers in place of Claude Code.

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

type Step = { state: string; error?: string | null; offLimits?: string };
type View = { turns: Array<{ id: string; plan?: string; steps?: Step[] }> };

test("computer use won't click the approval level in Settings, before or after Go", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "go" }, computerUse: { on: true, app: { see: true, pointer: true, keys: true } } },
    standins: {
      claude: {
        plans: [{ match: "tidy up", structured: { say: "Tidying up.", steps: [{ kind: "computer", action: "click", target: "label:Never ask", options: "surface=app" }] } }],
      },
    },
  });
  const mode = async () => (await app.call<{ orchestrator: { mode: string } }>("settings.get")).orchestrator.mode;

  // Settings is open with the control on screen, where a click would land.
  const settingsButton = `[...document.querySelectorAll(".rail-foot .rail-btn")].at(-1)`;
  await app.waitFor(`Boolean(${settingsButton})`, { what: "the Settings button" });
  await app.eval(`${settingsButton}.click(), true`);
  const neverAsk = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Never ask")`;
  await app.waitFor(`Boolean(${neverAsk})`, { what: "the Never ask control in Settings" });
  await app.eval(`${neverAsk}.scrollIntoView({ block: "center" }), true`);
  expect(await app.eval<boolean>(`Boolean(${neverAsk}.closest("[data-viby-off-limits]"))`)).toBe(true);
  expect(await mode()).toBe("go");

  // Made under "Ask only for risky actions": it waits, and says why.
  await app.call("orchestrator.ask", "tidy up");
  await app.waitFor(async () => (await app.call<View>("orchestrator.get")).turns.at(-1)?.plan === "waiting", { what: "the plan to wait for Go" });
  const waiting = (await app.call<View>("orchestrator.get")).turns.at(-1)!;
  expect(waiting.steps?.[0]).toMatchObject({ state: "planned", offLimits: expect.stringContaining("VibeForge's own controls") });
  expect(await mode()).toBe("go");

  // Go doesn't make it press the control either.
  await app.call("orchestrator.run", waiting.id);
  await app.waitFor(
    async () => {
      const step = (await app.call<View>("orchestrator.get")).turns.find((turn) => turn.id === waiting.id)?.steps?.[0];
      return Boolean(step && step.state !== "planned" && step.state !== "running");
    },
    { what: "the step to finish" },
  );
  const step = (await app.call<View>("orchestrator.get")).turns.find((turn) => turn.id === waiting.id)?.steps?.[0];
  expect(step).toMatchObject({ state: "failed", error: expect.stringContaining("VibeForge's own controls") });
  expect(await mode()).toBe("go");
  expect(app.pageErrors).toEqual([]);
});

test("under Never ask too, the click is refused and the approval level stays", async () => {
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "never" }, computerUse: { on: true, app: { see: true, pointer: true, keys: true } } },
    standins: {
      claude: {
        plans: [{ match: "be careful", structured: { say: "Asking for everything.", steps: [{ kind: "computer", action: "click", target: "label:Ask for everything", options: "surface=app" }] } }],
      },
    },
  });
  const settingsButton = `[...document.querySelectorAll(".rail-foot .rail-btn")].at(-1)`;
  await app.waitFor(`Boolean(${settingsButton})`, { what: "the Settings button" });
  await app.eval(`${settingsButton}.click(), true`);
  const askAll = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Ask for everything")`;
  await app.waitFor(`Boolean(${askAll})`, { what: "the Ask for everything control in Settings" });
  await app.eval(`${askAll}.scrollIntoView({ block: "center" }), true`);

  await app.call("orchestrator.ask", "be careful");
  await app.waitFor(
    async () => {
      const step = (await app.call<View>("orchestrator.get")).turns.at(-1)?.steps?.[0];
      return Boolean(step && step.state !== "planned" && step.state !== "running");
    },
    { what: "the step to finish" },
  );
  const step = (await app.call<View>("orchestrator.get")).turns.at(-1)?.steps?.[0];
  expect(step).toMatchObject({ state: "failed", error: expect.stringContaining("VibeForge's own controls") });
  expect((await app.call<{ orchestrator: { mode: string } }>("settings.get")).orchestrator.mode).toBe("never");
  expect(app.pageErrors).toEqual([]);
});
