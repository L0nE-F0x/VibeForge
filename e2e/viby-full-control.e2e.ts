// Opt-in full Viby self-control: off by default (keeping 3.44.0 protections), shows warning and high
// security posture when explicitly turned on in Settings → Viby, allows clicks on VibeForge's own
// controls while ON, and resets cleanly to OFF on Emergency Lockdown.

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("full Viby self-control unlocks own-window control when enabled and resets on Emergency Lockdown", { timeout: 120_000 }, async () => {
  const app = await launchApp({
    mainProcess: true,
    settings: {
      orchestrator: { engine: "claude", mode: "never" },
      computerUse: { on: true, app: { see: true, pointer: true, keys: true } },
    },
    standins: {
      claude: {
        plans: [
          { match: "switch to ask all", structured: { say: "Switching mode.", steps: [{ kind: "computer", action: "click", target: "label:Ask for everything", options: "surface=app" }] } },
          { match: "switch to never", structured: { say: "Switching to never.", steps: [{ kind: "computer", action: "click", target: "label:Never ask", options: "surface=app" }] } },
        ],
      },
    },
  });
  const follow = (event: string, payload: unknown) =>
    app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:${event}", ${JSON.stringify(payload)}), true`);
  const readSettings = () => app.call<{ orchestrator: { fullControl: boolean; mode: string } }>("settings.get");

  expect((await readSettings()).orchestrator.fullControl).toBe(false);

  // Open Settings → Viby and toggle "Allow full Viby self-control" ON via keyboard like a user.
  await follow("open-route", { route: { view: "settings", section: "orchestrator" } });
  await app.waitFor('document.querySelector(".stage")?.innerText.includes("Allow full Viby self-control")', { what: "the full self-control switch" });
  const focused = await app.eval<boolean>(`(() => {
    const field = [...document.querySelectorAll(".field")].find((el) => el.textContent?.includes("Allow full Viby self-control"));
    const box = field?.querySelector(".toggle input");
    box?.scrollIntoView({ block: "center" });
    box?.focus();
    return Boolean(box) && document.activeElement === box;
  })()`);
  expect(focused).toBe(true);
  await app.key("Space");

  await app.waitFor(async () => (await readSettings()).orchestrator.fullControl === true, { what: "fullControl to save as true" });
  await app.waitFor('document.querySelector(".stage")?.innerText.includes("Full Viby self-control is ON.")', { what: "the full self-control warning notice" });

  // Security posture reports high risk while fullControl is ON.
  const status = await app.call<{ posture: { surfaces: Array<{ id: string; level: string; detailKey: string }> } }>("security.status");
  expect(status.posture.surfaces.find((s) => s.id === "viby")).toMatchObject({
    level: "high",
    detailKey: "security.posture.viby.fullControl",
  });

  // With fullControl ON, Viby can click VibeForge's own Settings control ("Ask for everything").
  const askAll = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Ask for everything")`;
  await app.waitFor(`Boolean(${askAll})`, { what: "Ask for everything button in Settings" });
  await app.eval(`${askAll}.scrollIntoView({ block: "center" }), true`);
  await app.call("orchestrator.ask", "switch to ask all");
  await app.waitFor(async () => (await readSettings()).orchestrator.mode === "plan", { what: "Viby click to switch approval mode to plan" });

  // Emergency Lockdown resets fullControl back to false, and off-limits controls are blocked again.
  await app.call("security.lockdown");
  await app.waitFor(async () => (await readSettings()).orchestrator.fullControl === false, { what: "Emergency Lockdown to turn fullControl off" });
  await app.call("settings.save", { computerUse: { on: true, app: { see: true, pointer: true, keys: true } } });
  const neverAsk = `[...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Never ask")`;
  await app.eval(`${neverAsk}.scrollIntoView({ block: "center" }), true`);
  await app.call("orchestrator.ask", "switch to never");
  await app.waitFor(
    async () => {
      const turn = (await app.call<{ turns: Array<{ plan?: string; steps?: Array<{ state: string; error?: string | null; offLimits?: string }> }> }>("orchestrator.get")).turns.at(-1);
      return Boolean(turn?.plan === "waiting" || turn?.steps?.[0]?.error?.includes("VibeForge's own controls"));
    },
    { what: "the off-limits guard to block clicking Never ask after Lockdown" },
  );
  expect((await readSettings()).orchestrator.mode).toBe("plan");
  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
