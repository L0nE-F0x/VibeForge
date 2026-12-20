// Skydive computer-use controls in Settings → Computer use (Action pace, Pause when you move the
// mouse, Highlight actions on screen) plus global floating status pill and Double-Esc abort.

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("persists Skydive computer-use settings and stops an active Viby turn on Double-Esc", { timeout: 120_000 }, async () => {
  const app = await launchApp({
    mainProcess: true,
    settings: {
      orchestrator: { engine: "claude", mode: "go" },
      computerUse: { on: false, app: { see: true, pointer: true, keys: true } },
    },
    standins: {
      claude: {
        plans: [
          {
            match: "wait on app",
            structured: { say: "Waiting.", steps: [{ kind: "computer", action: "wait", prompt: "10s", options: "surface=app" }] },
          },
        ],
      },
    },
  });
  const follow = (event: string, payload: unknown) =>
    app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:${event}", ${JSON.stringify(payload)}), true`);
  const cu = () =>
    app.call<{ computerUse: { on: boolean; pace: string; pauseOnMouseMove: boolean; highlightActions: boolean } }>("settings.get").then((s) => s.computerUse);

  // Open Settings → Computer use and enable Computer use so the Skydive controls unlock.
  await follow("open-route", { route: { view: "settings", section: "computer-use" } });
  await app.waitFor('document.querySelector(".stage")?.innerText.includes("Action pace")', { what: "Action pace control in Settings → Computer use" });
  await app.call("settings.save", { computerUse: { on: true, app: { see: true, pointer: true, keys: true } } });
  await app.waitFor(async () => (await cu()).on === true, { what: "Computer use enabled" });

  // Switch Action pace to Fastest, then toggle both Skydive safety/highlight options off.
  await app.waitFor(
    '(() => { const card = document.querySelector(".computer-use-card"); const btn = card && [...card.querySelectorAll("button")].find((el) => el.textContent?.trim() === "Fastest"); return Boolean(btn && !btn.disabled && card.textContent?.includes("OCR:")); })()',
    { what: "Action pace buttons enabled and readiness settled in UI" },
  );
  await app.click({ name: "Fastest" });
  await app.waitFor(async () => (await cu()).pace === "fastest", { what: "Action pace saved as fastest" });

  const toggleField = async (label: string) => {
    const ok = await app.eval<boolean>(`(() => {
      const field = [...document.querySelectorAll(".field")].find((el) => el.textContent?.includes(${JSON.stringify(label)}));
      const box = field?.querySelector(".toggle input");
      box?.scrollIntoView({ block: "center" });
      box?.focus();
      return Boolean(box) && document.activeElement === box;
    })()`);
    expect(ok).toBe(true);
    await app.key("Space");
  };

  await toggleField("Pause when you move the mouse");
  await app.waitFor(async () => (await cu()).pauseOnMouseMove === false, { what: "pauseOnMouseMove saved as false" });

  await toggleField("Highlight actions on screen");
  await app.waitFor(async () => (await cu()).highlightActions === false, { what: "highlightActions saved as false" });

  // Start a computer wait step so the floating status pill renders, then press Esc twice to abort it.
  await app.eval('void window.vibeforge.call("orchestrator.ask", "wait on app").catch(() => undefined), true');
  await app.waitFor('Boolean(document.querySelector("[data-testid=\\"viby-acting-pill\\"]"))', { what: "floating Viby active status pill" });
  await app.key("Escape");
  await app.key("Escape");
  await app.waitFor('!document.querySelector("[data-testid=\\"viby-acting-pill\\"]")', { what: "floating pill cleared after Double-Esc" });
  await app.waitFor('document.querySelector(".toasts")?.innerText.includes("Stopped Viby.")', { what: "stopped toast after Double-Esc" });

  expect(app.pageErrors).toEqual([]);
  expect(app.blockedRequests).toEqual([]);
});
