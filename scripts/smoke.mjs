#!/usr/bin/env node
// @ts-check
// A smoke test of the built app: start it with a throwaway profile, open every view, change the
// language, use Ctrl+K and a real shell, and fail on any error the page reports. It drives the
// window over the DevTools protocol, so nothing but Node and the built app is needed.
//
//   npm run build && node scripts/smoke.mjs        (on CI: xvfb-run -a node scripts/smoke.mjs)
//
// SMOKE_HEADLESS=1 starts it without a window. SMOKE_ATTACH=1 drives a window someone else started (with VIBEFORGE_DEBUG=1 and the port in
// SMOKE_PORT), for a desktop where a new window shouldn't appear in front of you.
//
// When a check fails, the scratch profile is kept and the evidence goes to SMOKE_ARTIFACTS (or the
// profile's evidence/ folder): a screenshot, the page's HTML, the problems, the app's whole output
// and VibeForge's own log. CI uploads that folder.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { needsNoSandbox, shortTmp } from "./test-electron.mjs";

const root = path.resolve(import.meta.dirname, "..");
const port = Number(process.env.SMOKE_PORT || 9331);
const electron = path.join(root, "node_modules", "electron", "dist", "electron");
/** Chromium notices that are not errors in VibeForge (see PageErrors in src/core/log.ts). */
const BENIGN = [/ResizeObserver loop/];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const failures = [];
const step = (text) => console.log(`· ${text}`);
const fail = (text) => {
  failures.push(text);
  console.log(`  ✗ ${text}`);
};

// ------------------------------------------------------------------ a throwaway profile

const scratch = fs.mkdtempSync(path.join(shortTmp(os.tmpdir()), "vibeforge-smoke-"));
const home = path.join(scratch, "home");
const config = path.join(scratch, "config");
const workspace = path.join(scratch, "project");
for (const dir of [home, config, workspace]) fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(workspace, "README.md"), "smoke\n");
// Quiet: no tray icon, sounds, notifications, update checks or tour.
fs.writeFileSync(
  path.join(config, "settings.json"),
  JSON.stringify({
    tray: false,
    closeToTray: false,
    notify: false,
    tourDone: true,
    checkUpdates: false,
    defaultShell: "/bin/bash",
    activity: "off",
    sounds: { on: false, volume: 0, voice: false, attention: false, finished: false, routines: false, inFront: false },
  }),
);

// A stand-in CLI that prints a line and fails, so a real run is recorded without any model CLI.
fs.writeFileSync(
  path.join(config, "engines.json"),
  JSON.stringify({ engines: [{ id: "smoke", label: "Smoke CLI", bin: "/bin/sh", args: ["-c", "echo SMOKE-RUN; sleep 1; exit 3"] }] }),
);

const attach = process.env.SMOKE_ATTACH === "1";
for (const file of attach ? [] : ["dist/index.html", "dist-electron/main.js"]) {
  if (!fs.existsSync(path.join(root, file))) {
    console.error(`${file} is missing. Run npm run build first.`);
    process.exit(2);
  }
}

const args = [root, `--user-data-dir=${path.join(scratch, "profile")}`, ...(attach ? [] : ["--remote-debugging-pipe"])];
// The smoke test never reaches the keyring of whoever runs it: secrets stay in the scratch profile's own file.
if (!attach) args.push("--password-store=basic");
// CI runners have no setuid sandbox helper.
if (needsNoSandbox()) args.push("--no-sandbox");
// SMOKE_HEADLESS=1 draws nowhere at all, for a run on a desktop you're using.
const headless = process.env.SMOKE_HEADLESS === "1";
if (headless) args.push("--ozone-platform=headless");
// Headless, it doesn't see that desktop either: no display, Hyprland or Sway socket or session bus to
// reach it through, and a runtime folder of its own (0700, as the system's is) instead of the
// person's, where their VibeForge's control socket, PipeWire and keyring live. With a window, it
// keeps the display it opens on.
const DESKTOP_ENV = ["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS", "SWAYSOCK"];
const ownEnv = { ...process.env };
if (headless && !attach) {
  for (const name of DESKTOP_ENV) delete ownEnv[name];
  ownEnv.XDG_RUNTIME_DIR = path.join(scratch, "run");
  fs.mkdirSync(ownEnv.XDG_RUNTIME_DIR, { mode: 0o700 });
}
// The real config, data and cache folders stay out of reach too: the app reads plan limits, usage
// and the login entry through them. XDG_STATE_HOME stays: mise keeps its trust record there.
const realHome = os.homedir();
const app = attach ? null : spawn(electron, args, {
  cwd: root,
  env: {
    ...ownEnv,
    HOME: home,
    XDG_CONFIG_HOME: path.join(scratch, "xdg-config"),
    XDG_DATA_HOME: path.join(scratch, "xdg-data"),
    XDG_CACHE_HOME: path.join(scratch, "xdg-cache"),
    // mise's shims (Node on Omarchy) find its tools and settings through the two above; without
    // these they install Node afresh into the scratch folder.
    MISE_DATA_DIR: process.env.MISE_DATA_DIR || path.join(process.env.XDG_DATA_HOME || path.join(realHome, ".local", "share"), "mise"),
    MISE_CONFIG_DIR: process.env.MISE_CONFIG_DIR || path.join(process.env.XDG_CONFIG_HOME || path.join(realHome, ".config"), "mise"),
    VIBEFORGE_CONFIG: config,
    VIBEFORGE_DATA: path.join(scratch, "data"),
    VIBEFORGE_DEBUG: "pipe",
    SHELL: "/bin/bash",
  },
  stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
});
let appOutput = "";
app?.stdout?.on("data", (chunk) => (appOutput += chunk));
app?.stderr?.on("data", (chunk) => (appOutput += chunk));
let exited = false;
app?.on("exit", () => (exited = true));

// ------------------------------------------------------------------ DevTools

/** @type {WebSocket | undefined} */
let socket;
/** @type {import("node:stream").Writable | undefined} */
let pipeOut;
/** @type {import("node:stream").Readable | undefined} */
let pipeIn;
/** @type {string | undefined} */
let pageSessionId;
let nextId = 0;
const waiting = new Map();

/** @param {Record<string, unknown>} payload */
function sendPacket(payload, timeoutMs = 10_000) {
  const id = ++nextId;
  const text = JSON.stringify({ id, ...payload });
  if (pipeOut) {
    pipeOut.write(`${text}\0`);
  } else if (socket) {
    socket.send(text);
  } else {
    throw new Error("DevTools is not connected.");
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${payload.method} timed out`));
    }, timeoutMs);
    waiting.set(id, { resolve, reject, timer });
  });
}

function send(method, params = {}, timeoutMs = 10_000) {
  return sendPacket(pageSessionId ? { sessionId: pageSessionId, method, params } : { method, params }, timeoutMs);
}

/** @param {string} raw */
function handleMessage(raw) {
  const message = JSON.parse(raw);
  if (message.id && waiting.has(message.id)) {
    const { resolve, reject, timer } = waiting.get(message.id);
    clearTimeout(timer);
    waiting.delete(message.id);
    if (message.error) reject(new Error(message.error.message));
    else resolve(message.result);
    return;
  }
  if (pipeOut && message.sessionId !== pageSessionId) return;
  const pageError = (text) => !BENIGN.some((pattern) => pattern.test(text)) && fail(`page error: ${text.split("\n")[0]}`);
  if (message.method === "Runtime.exceptionThrown") pageError(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
  if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") pageError(message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "));
  if (message.method === "Log.entryAdded" && message.params.entry.level === "error") pageError(message.params.entry.text);
}

async function pageTarget() {
  for (let tries = 0; tries < 150; tries += 1) {
    if (exited) throw new Error(`The app exited during start.\n${appOutput}`);
    try {
      const targets = /** @type {Array<{ type: string, url: string, webSocketDebuggerUrl: string }>} */ (await (await fetch(`http://127.0.0.1:${port}/json`)).json());
      const page = targets.find((target) => target.type === "page" && target.url.includes("index.html"));
      if (page) return page;
    } catch {
      /* not listening yet */
    }
    await sleep(200);
  }
  throw new Error("The window never appeared.");
}

async function connectPipe() {
  if (!app) throw new Error("App process missing.");
  pipeOut = /** @type {import("node:stream").Writable} */ (app.stdio[3]);
  pipeIn = /** @type {import("node:stream").Readable} */ (app.stdio[4]);
  // An app that dies resets the pipe: that is a failure to report, not a crash of this script.
  pipeIn.on("error", () => undefined);
  pipeOut.on("error", () => undefined);
  let buf = Buffer.alloc(0);
  pipeIn.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (let nul = buf.indexOf(0); nul >= 0; nul = buf.indexOf(0)) {
      const frame = buf.subarray(0, nul).toString("utf8");
      buf = buf.subarray(nul + 1);
      if (frame) handleMessage(frame);
    }
  });
  for (let tries = 0; tries < 150; tries += 1) {
    if (exited) throw new Error(`The app exited during start.\n${appOutput}`);
    try {
      const { targetInfos } = /** @type {{ targetInfos?: Array<{ targetId: string, type: string, url: string }> }} */ (await sendPacket({ method: "Target.getTargets", params: {} }, 2000));
      const found = targetInfos?.find((target) => target.type === "page" && target.url.includes("index.html"));
      if (found) {
        const { sessionId } = /** @type {{ sessionId: string }} */ (await sendPacket({ method: "Target.attachToTarget", params: { targetId: found.targetId, flatten: true } }));
        pageSessionId = sessionId;
        return;
      }
    } catch {
      /* DevTools pipe not ready yet */
    }
    await sleep(200);
  }
  throw new Error("The window never appeared.");
}

/** Evaluate in the page and return the value. Promises are awaited. */
async function page(expression, timeoutMs) {
  const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  return result.result.value;
}

async function until(expression, what, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await page(expression).catch(() => false)) return true;
    await sleep(100);
  }
  fail(`timed out waiting for ${what}`);
  return false;
}

const call = (method, ...params) => page(`window.vibeforge.call(${JSON.stringify(method)}, ...${JSON.stringify(params)})`, 20_000);

/** Where a failed run's evidence goes. */
const evidence = process.env.SMOKE_ARTIFACTS ? path.resolve(process.env.SMOKE_ARTIFACTS) : path.join(scratch, "evidence");

/** What the window showed when a check failed: a screenshot and its HTML. Best effort: it may be gone. */
async function keepWindowEvidence() {
  fs.mkdirSync(evidence, { recursive: true });
  try {
    const { data } = /** @type {{ data: string }} */ (await send("Page.captureScreenshot", { format: "png" }, 5000));
    fs.writeFileSync(path.join(evidence, "screenshot.png"), Buffer.from(data, "base64"));
  } catch {
    /* no window to take */
  }
  try {
    fs.writeFileSync(path.join(evidence, "page.html"), String(await page("document.documentElement.outerHTML", 5000)));
  } catch {
    /* no page to read */
  }
}

/** The rest, once the app has gone: the problems, everything it printed, and its own log. */
function keepEvidence() {
  fs.mkdirSync(evidence, { recursive: true });
  fs.writeFileSync(path.join(evidence, "problems.txt"), `${failures.join("\n")}\n`);
  fs.writeFileSync(path.join(evidence, "app-output.log"), appOutput);
  const logs = path.join(scratch, "data", "logs");
  if (fs.existsSync(logs)) fs.cpSync(logs, path.join(evidence, "vibeforge-logs"), { recursive: true });
}

async function key(keyName, code, modifiers = 0) {
  for (const type of ["keyDown", "keyUp"]) await send("Input.dispatchKeyEvent", { type, key: keyName, code, modifiers, windowsVirtualKeyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0 });
}

// ------------------------------------------------------------------ the run

async function main() {
  if (attach) {
    const target = await pageTarget();
    const devtools = new WebSocket(target.webSocketDebuggerUrl);
    socket = devtools;
    await new Promise((resolve, reject) => {
      devtools.onopen = resolve;
      devtools.onerror = () => reject(new Error("Could not reach DevTools."));
    });
    devtools.onmessage = (event) => handleMessage(String(event.data));
  } else {
    await connectPipe();
  }
  await send("Runtime.enable");
  await send("Log.enable");
  // The hidden or virtual display may never be "looking"; let the page believe it is.
  await page(`document.hasFocus = () => true; window.dispatchEvent(new Event("focus")); true`);

  step("the window opens on Home");
  await until(`Boolean(document.querySelector("nav.rail") && document.querySelector(".stage .main, .stage .view"))`, "the first view");

  step("every view in the rail opens");
  const views = await page(`[...document.querySelectorAll("nav.rail .rail-views > button.rail-btn[aria-label]")].map((button) => button.getAttribute("aria-label"))`);
  if (views.length < 5) fail(`only ${views.length} views in the rail`);
  for (const [index, label] of views.entries()) {
    await page(`document.querySelectorAll("nav.rail .rail-views > button.rail-btn[aria-label]")[${index}].click(), true`);
    await until(`document.querySelectorAll("nav.rail .rail-views > button.rail-btn[aria-label]")[${index}].getAttribute("aria-current") === "page"`, `${label} to be current`);
    await until(`!document.querySelector(".stage .skeleton.is-page") && Boolean(document.querySelector(".stage .main, .stage .view, .stage .code-main, .stage .empty"))`, `${label} to render`);
    const crashed = await page(`document.querySelector(".stage")?.innerText.includes("This view hit a problem") ?? false`);
    if (crashed) fail(`${label} crashed`);
  }

  step("Settings open, in English and then in German");
  await page(`[...document.querySelectorAll(".rail-foot .rail-btn")].at(-1).click(), true`);
  await until(`Boolean(document.getElementById("settings-storage"))`, "Settings with the Storage section");
  await call("settings.save", { language: "de" });
  await until(`document.documentElement.lang === "de" && document.querySelector(".page-head h1")?.textContent === "Einstellungen"`, "the German Settings heading");
  await call("settings.save", { language: "en" });
  await until(`document.querySelector(".page-head h1")?.textContent === "Settings"`, "English again");

  step("a theme picked in Settings restyles the window");
  await until(`document.querySelectorAll('.theme-picker [role="radio"]').length > 20`, "every theme in Settings → Colours");
  await page(`[...document.querySelectorAll('.theme-picker [role="radio"]')].find((radio) => radio.textContent === "Tokyo Night").click(), true`);
  await until(`getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() === "#7aa2f7"`, "Tokyo Night's accent");
  await call("settings.save", { theme: "omarchy" });

  step("rail position toggles live between Top and Left");
  await call("settings.save", { rail: { position: "top" } });
  await until(`document.documentElement.dataset.rail === "top"`, "top rail layout");
  await call("settings.save", { rail: { position: "left" } });
  await until(`document.documentElement.dataset.rail === "left"`, "left rail layout");

  step("Ctrl+K finds things by name");
  await key("k", "KeyK", 2);
  await until(`Boolean(document.querySelector(".switcher input"))`, "the switcher");
  await send("Input.insertText", { text: "sett" });
  await until(`document.querySelectorAll(".switcher-list .row").length > 0`, "a switcher result");
  await key("Escape", "Escape");
  await until(`!document.querySelector(".switcher")`, "the switcher to close");

  // xterm's WebGL renderer sets fonts like " normal 13px …"; Electron 45.2.3's Chromium ignores a
  // font with a leading space, and terminals drew in 10px sans-serif (src/ui/canvas-font.ts).
  step("canvases keep the terminal's font");
  const fonts = await page(`[document.createElement("canvas").getContext("2d"), new OffscreenCanvas(8, 8).getContext("2d")].map((context) => {
    context.font = ' normal 13px "JetBrainsMono Nerd Font", monospace';
    return context.font;
  })`);
  for (const font of fonts) if (!/^13px /.test(font)) fail(`a canvas font with a leading space became "${font}"`);

  step("a workspace and a real shell");
  const added = await call("workspaces.add", workspace);
  const shell = await call("code.shell", { cwd: workspace, cols: 100, rows: 30 });
  await sleep(500);
  await call("pty.write", shell.ptyId, "echo SMOKE-$((20+22))\r");
  await until(`window.vibeforge.call("pty.snapshot", ${JSON.stringify(shell.ptyId)}).then((snap) => snap.ansi.includes("SMOKE-42"))`, "the shell to answer", 15_000);
  await call("pty.kill", shell.ptyId);

  // An attached window has its own config, without the stand-in CLI.
  if (!attach) {
    step("a finished run copies as Markdown");
    const workspaceId = added.workspaces.find((item) => item.path === workspace)?.id;
    const run = await call("code.engine", { workspaceId, engineId: "smoke", cols: 100, rows: 30 });
    await until(`window.vibeforge.call("runs.get", ${JSON.stringify(run.runId)}).then((bundle) => bundle.run.status !== "running")`, "the stand-in CLI to finish", 15_000);
    const markdown = await call("runs.markdown", run.runId);
    for (const part of ["- **CLI:** Smoke CLI", "exited with code 3", "SMOKE-RUN"]) {
      if (!String(markdown).includes(part)) fail(`runs.markdown is missing "${part}"`);
    }
  }

  step("storage and search answer");
  const storage = await call("storage.summary");
  if (typeof storage?.runs !== "number") fail("storage.summary returned nothing");
  const hits = await call("runs.search", "smoke");
  if (!Array.isArray(hits)) fail("runs.search did not return a list");

  // Chromium's spellchecker fetches a dictionary from Google unless it is turned off; the update
  // check is the only thing VibeForge may ask the internet for by itself (docs/principles.md).
  if (!attach) {
    step("nothing was downloaded for a spellchecker");
    const dictionaries = path.join(scratch, "profile", "Dictionaries");
    const fetched = fs.existsSync(dictionaries) ? fs.readdirSync(dictionaries).filter((name) => name.endsWith(".bdic")) : [];
    if (fetched.length) fail(`the profile has spellcheck dictionaries: ${fetched.join(", ")}`);
  }
}

let code = 0;
try {
  await main();
} catch (error) {
  fail(error instanceof Error ? error.message : String(error));
} finally {
  if (failures.length) await keepWindowEvidence();
  socket?.close();
  pipeOut?.destroy();
  pipeIn?.destroy();
  if (app) {
    app.kill("SIGTERM");
    for (let tries = 0; tries < 50 && !exited; tries += 1) await sleep(100);
    if (!exited) app.kill("SIGKILL");
  }
  if (failures.length) keepEvidence();
  // A failed run's profile stays, for a look at what the app wrote; its browser cache doesn't.
  else fs.rmSync(scratch, { recursive: true, force: true });
  if (failures.length) fs.rmSync(path.join(scratch, "profile"), { recursive: true, force: true });
}
if (failures.length) {
  console.log(`\n${failures.length} problem${failures.length === 1 ? "" : "s"}.`);
  if (process.env.CI) console.log(`\nApp output:\n${appOutput.slice(-4000)}`);
  console.log(`\nEvidence: ${evidence}\nThe scratch profile: ${scratch}`);
  code = 1;
} else console.log("\nSmoke test passed.");
process.exit(code);
