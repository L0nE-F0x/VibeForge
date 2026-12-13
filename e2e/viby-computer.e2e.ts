import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("Viby uses the current control label and native Electron input without a planning CLI", async () => {
  const app = await launchApp({
    settings: { orchestrator: { mode: "go" }, computerUse: { on: true, app: { see: true, pointer: true } } },
  });
  await app.go("Viby");
  // Both controls initially have the same visible label. Neither should receive a click.
  await app.eval(`(() => {
    for (const x of [100, 400]) {
      const button = document.createElement("button");
      button.setAttribute("aria-label", "Test panel");
      button.style.cssText = "position:fixed;top:180px;left:" + x + "px;width:160px;height:40px;z-index:1000000";
      button.id = "sample-" + x;
      button.onclick = e => document.body.dataset.clicked = button.id + "-" + e.isTrusted;
      document.body.append(button);
    }
    return true;
  })()`);
  const ask = () => app.call("orchestrator.ask", 'click "Test panel" in VibeForge');
  await ask();
  const state = await app.call<{ turns: Array<{ steps?: Array<{ state: string }> }> }>("orchestrator.get");
  expect(state.turns.at(-1)?.steps?.[0].state).toBe("failed");
  expect(await app.eval("document.body.dataset.clicked || ''")).toBe("");
  await app.eval('document.getElementById("sample-100").disabled = true');
  await ask();
  await app.waitFor('document.body.dataset.clicked === "sample-400-true"', { what: "one real click on the enabled button" });
  await app.call("orchestrator.ask", "click Tasks in VibeForge");
  await app.waitFor('document.querySelector(\'nav.rail button[aria-label="Tasks"]\')?.getAttribute("aria-current") === "page"', { what: "Tasks to open via its rail button" });
  expect(app.pageErrors).toEqual([]);
});
