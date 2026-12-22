// The phone's page the way a phone opens it: paired, at a phone's size, in a window of the app under
// test that is touched instead of clicked. The page needs a port of its own, and the test the app's
// main process:
//
//   const port = await freePort();
//   const app = await launchApp({ mainProcess: true, settings: { companion: { enabled: true, port } } });
//   const phone = await openPhone(app, port);
//   await phone.tap('[data-tab="maestro"]');

import net from "node:net";
import type { App } from "./app.js";

/** A port nothing listens on, never 4737: the installed VibeForge's phone page may be there. */
export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

export async function openPhone(app: App, port: number) {
  await app.waitFor(async () => (await app.call<{ listening: boolean }>("companion.status")).listening, { what: "the phone page to be served" });
  const { companion } = await app.call<{ companion: { token: string } }>("settings.get");
  await app.main(`(async () => {
    const { BrowserWindow } = require("electron");
    const win = globalThis.__phone = new BrowserWindow({ webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, partition: "e2e-phone" } });
    globalThis.__phoneErrors = [];
    win.webContents.on("console-message", (details) => { if (details.level === "error") globalThis.__phoneErrors.push(details.message); });
    await win.loadURL(${JSON.stringify(`http://127.0.0.1:${port}/`)});
    win.webContents.debugger.attach("1.3");
    return true;
  })()`);
  const evaluate = <T = unknown>(js: string) => app.main<T>(`globalThis.__phone.webContents.executeJavaScript(${JSON.stringify(js)})`);
  const send = (method: string, params: object) => app.main(`globalThis.__phone.webContents.debugger.sendCommand(${JSON.stringify(method)}, ${JSON.stringify(params)}).then(() => true)`);
  /** Until this is so on the page. */
  const shows = (check: string, what: string) => app.waitFor(() => evaluate<boolean>(check), { what });
  /** As high as this: shorter once the keyboard is up. */
  const size = async (height: number) => {
    await send("Emulation.setDeviceMetricsOverride", { width: 360, height, deviceScaleFactor: 1, mobile: true });
    await shows(`document.querySelector("#app").offsetHeight === ${height}`, `the page to be ${height} pixels high`);
  };
  /** Scrolls to the first element that matches and touches its middle, once nothing covers that. */
  const tap = async (selector: string) => {
    const at = await app.waitFor(
      () => evaluate<{ x: number; y: number } | null>(`(() => { const node = document.querySelector(${JSON.stringify(selector)}); node?.scrollIntoView({ block: "nearest" }); const box = node?.getBoundingClientRect(); const at = box && { x: box.left + box.width / 2, y: box.top + box.height / 2 }; return at && node.contains(document.elementFromPoint(at.x, at.y)) ? at : null; })()`),
      { what: `${selector} to touch on the phone` },
    );
    await send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [at] });
    await send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  };

  await size(640);
  await send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  await shows(`Boolean(document.querySelector(".pair-view input"))`, "the pairing page");
  await evaluate(`(() => { const input = document.querySelector(".pair-view input"); input.value = ${JSON.stringify(companion.token)}; input.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector(".pair-view button.btn").click(); })()`);
  await tap(".home-landing .home-enter");
  return { evaluate, send, shows, size, tap, errors: () => app.main<string[]>("globalThis.__phoneErrors") };
}
