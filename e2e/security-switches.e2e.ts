// Two security switches as people meet them (audit M-3, L-14): Strict Offline turns the phone page
// off and Settings → Phone & remote says so, and with Step-Up Auth on the rail's Privacy button asks
// for the passcode before Streamer Mode goes off, as every other loosening does.
import net from "node:net";
import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const PIN = "482916";

/** A port nothing listens on, never 4737: the installed VibeForge's phone page may be there. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

test("Strict Offline turns the phone page off, and Streamer Mode asks the passcode before it goes off", { timeout: 120_000 }, async () => {
  const app = await launchApp({ mainProcess: true, settings: { companion: { enabled: true, port: await freePort() } } });
  const follow = (event: string, payload: unknown) =>
    app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:${event}", ${JSON.stringify(payload)}), true`);
  const listening = async () => (await app.call<{ listening: boolean }>("companion.status")).listening;

  // The phone page is on, then Strict Offline stops it: nothing listens, and the card says why.
  await app.waitFor(listening, { what: "the phone page to listen" });
  await app.call("settings.save", { security: { strictOffline: true } });
  await app.waitFor(async () => !(await listening()), { what: "the phone page to stop under Strict Offline" });
  await follow("open-route", { route: { view: "settings", section: "phone" } });
  await app.waitFor('document.querySelector(".stage")?.innerText.includes("so the phone page is off")', { what: "the Strict Offline banner on Phone & remote" });
  expect(await app.text()).not.toContain("Open phone page");

  // Strict Offline off: the page listens again and the banner goes.
  await app.call("settings.save", { security: { strictOffline: false } });
  await app.waitFor(listening, { what: "the phone page to listen again" });
  await app.waitFor('!document.querySelector(".stage")?.innerText.includes("so the phone page is off")', { what: "the banner to go" });

  // Step-Up Auth on, Streamer Mode on: the rail's Privacy button asks before turning it off.
  await app.call("security.setPasscode", { kind: "pin", secret: PIN });
  await app.call("settings.save", { security: { lockEnabled: true, stepUpAuth: true, privacyMode: true } });
  const privacy = () => app.call<{ security: { privacyMode: boolean } }>("settings.get").then((s) => s.security.privacyMode);
  await app.click({ name: "Privacy", within: ".rail-foot" });
  await app.waitFor('Boolean(document.querySelector("#vf-stepup-secret"))', { what: "the Step-Up passcode box" });
  // Cancel keeps it on.
  await app.click({ name: "Cancel" });
  await app.waitFor('!document.querySelector("#vf-stepup-secret")', { what: "the Step-Up box to close" });
  expect(await privacy()).toBe(true);
  // The passcode turns it off.
  await app.click({ name: "Privacy", within: ".rail-foot" });
  await app.waitFor('Boolean(document.querySelector("#vf-stepup-secret"))', { what: "the Step-Up passcode box again" });
  await app.type(PIN);
  await app.click({ name: "Confirm" });
  await app.waitFor(async () => !(await privacy()), { what: "Streamer Mode to turn off after the passcode" });
  await app.waitFor('!document.querySelector(".rail-foot .privacy-active")', { what: "the rail's Privacy button to go" });

  // Turning it on asks nothing.
  await app.key("Ctrl+Shift+P");
  await app.waitFor(privacy, { what: "Streamer Mode on again without the passcode" });
  expect(await app.has({ name: "Confirm" })).toBe(false);
});

test("Pairing codes expire: turned on in Security & privacy, Phone & remote counts the code down", { timeout: 120_000 }, async () => {
  const app = await launchApp({ mainProcess: true, settings: { companion: { enabled: true, port: await freePort() } } });
  const follow = (event: string, payload: unknown) =>
    app.main(`require("electron").BrowserWindow.getAllWindows()[0].webContents.send("vf:${event}", ${JSON.stringify(payload)}), true`);
  await app.waitFor(async () => (await app.call<{ listening: boolean }>("companion.status")).listening, { what: "the phone page to listen" });

  // Off by default: no countdown under the code.
  await follow("open-route", { route: { view: "settings", section: "phone" } });
  await app.waitFor('document.querySelector(".stage")?.innerText.includes("New code")', { what: "the pairing code on Phone & remote" });
  expect(await app.text()).not.toContain("Expires in");

  // Turned on where the other phone switches are.
  await follow("open-route", { route: { view: "settings", section: "security" } });
  // A switch's own checkbox is drawn invisible, so it is focused and pressed with Space, as a keyboard user would.
  const focused = await app.eval<boolean>(`(() => {
    const box = [...document.querySelectorAll(".toggle input")].find((el) => el.closest(".toggle")?.textContent?.includes("Pairing codes expire after 5 minutes"));
    box?.scrollIntoView({ block: "center" });
    box?.focus();
    return document.activeElement === box && Boolean(box);
  })()`);
  expect(focused).toBe(true);
  await app.key("Space");
  await app.waitFor(async () => (await app.call<{ security: { companionCodeExpires: boolean } }>("settings.get")).security.companionCodeExpires, { what: "the switch to be saved" });

  // The code has five minutes from now, counted down on Phone & remote.
  await follow("open-route", { route: { view: "settings", section: "phone" } });
  await app.waitFor('/Expires in [45]:\\d\\d/.test(document.querySelector(".stage")?.innerText ?? "")', { what: "the countdown under the pairing code" });
  const first = await app.eval<string>('document.querySelector("[data-code-clock]")?.textContent ?? ""');
  await app.waitFor(`(document.querySelector("[data-code-clock]")?.textContent ?? "") !== ${JSON.stringify(first)}`, { what: "the countdown to tick", timeoutMs: 5000 });
  expect(await app.eval<string>('document.querySelector("[data-code-clock]")?.dataset.codeClock ?? ""')).toBe("running");

  // Pair another device, beside the countdown: the same code, about five minutes again, nobody signed out.
  const code = (await app.call<{ companion: { token: string } }>("settings.get")).companion.token;
  const before = (await app.call<{ codeExpiresAt: number }>("companion.status")).codeExpiresAt;
  await app.click({ name: "Pair another device" });
  await app.waitFor(async () => (await app.call<{ codeExpiresAt: number }>("companion.status")).codeExpiresAt > before, { what: "the code's five minutes to start again" });
  await app.waitFor('/Expires in (5:00|4:5\\d)/.test(document.querySelector("[data-code-clock]")?.textContent ?? "")', { what: "the countdown back at about 5:00" });
  expect((await app.call<{ companion: { token: string } }>("settings.get")).companion.token).toBe(code);

  // Off: the countdown and the button go.
  await app.call("settings.save", { security: { companionCodeExpires: false } });
  await app.waitFor('!document.querySelector("[data-code-clock]")', { what: "the countdown to go with the switch off" });
  expect(await app.has({ name: "Pair another device" })).toBe(false);
});
