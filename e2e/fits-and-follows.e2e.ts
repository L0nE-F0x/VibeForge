// Scenarios: small things found while filming 4.2.0. What is on screen fits (the rail, the
// Orchestrator panel, a plan's steps, the update notes, the listening bar), and follows what just
// happened (Resume, Viby's box, a tab's icon, the shell a CLI took the place of).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

type File = { workspaces: Array<{ id: string; name: string }>; lastWorkspaceId: string };
type Live = { ptyId: string; runId: string; kind: string; engineId?: string | null };

const AGY = `if [ "$1" = "models" ]; then
  printf 'gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)\\ngemini-4-carbon-high\\tGemini 4 Carbon (High)\\ngemini-helium-xhigh\\tGemini Helium (XHigh)\\n'
  exit 0
fi
echo "agy is up"
sleep 60`;
const ENGINES = [
  { id: "agy", label: "Antigravity CLI", bin: "agy", args: [] },
  { id: "claude", label: "Claude Code", bin: "claude", args: [] },
];

/** Whether what matches is drawn whole: inside the window, on top at its corners, and not see-through. */
const drawnWhole = (selector: string) => `(() => {
  const el = document.querySelector(${JSON.stringify(selector)});
  if (!el) return null;
  const box = el.getBoundingClientRect();
  const layer = el.closest(".popover") ?? el;
  const corners = [[box.left + 3, box.top + 3], [box.right - 3, box.top + 3], [box.left + 3, box.bottom - 3], [box.right - 3, box.bottom - 3]];
  const style = getComputedStyle(layer);
  return {
    inside: box.left >= 0 && box.top >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
    onTop: corners.every(([x, y]) => layer.contains(document.elementFromPoint(x, y))),
    filled: style.backgroundImage !== "none" || !/^(transparent|rgba\\(.*, 0\\))$/.test(style.backgroundColor),
  };
})()`;
const WHOLE = { inside: true, onTop: true, filled: true };

/** Wait until what matches has stopped moving and fading, so a click lands on it and a picture shows it. */
async function steady(app: App, selector: string): Promise<void> {
  await app.waitFor(
    `(async () => {
      const at = () => { const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box && [box.left, box.top, box.width, box.height].join(); };
      const before = at();
      await new Promise((resolve) => setTimeout(resolve, 120));
      return Boolean(before) && before === at() && document.getAnimations().every((item) => item.playState !== "running" || item.effect.getTiming().iterations === Infinity);
    })()`,
    { what: `${selector} to settle` },
  );
}

/** Turn Orchestrator mode on in the panel its button opens. */
async function orchestratorOn(app: App, within: string): Promise<void> {
  await steady(app, `${within} .agy-orch-trigger`);
  await app.click({ name: /^Orchestrator/, role: "button", within });
  await app.waitFor(`Boolean(document.querySelector(".agy-orch-popover"))`, { what: "the Orchestrator panel" });
  await app.eval(`(() => { const box = document.querySelector(".agy-orch-popover .toggle input"); if (!box.checked) box.click(); return true; })()`);
  await app.waitFor(`document.querySelectorAll(".agy-orch-popover .agy-orch-role").length === 2`, { what: "Planner and Executor" });
  await steady(app, ".agy-orch-popover");
}

test("Resume, the rail, the Orchestrator panel and narrow panes in Code", { timeout: 120_000 }, async () => {
  const app = await launchApp({ size: { width: 1600, height: 864 }, engines: ENGINES, programs: { agy: AGY }, standins: { claude: {} } });
  await app.call("workspaces.add", app.repo("alpha", { "README.md": "alpha\n" }));
  const { workspaces } = await app.call<File>("workspaces.add", app.repo("beta", { "README.md": "beta\n" }));
  const [alpha, beta] = workspaces;

  // The bar over a new terminal: the Orchestrator panel is whole, and the shell it replaces ends.
  await app.call("workspaces.select", alpha.id);
  await app.go("Code");
  await app.click({ name: "New terminal", role: "button", within: `.workspace-col[data-workspace-col="${alpha.id}"]` });
  const live = () => app.call<Live[]>("live.list");
  const [shell] = await app.waitFor(async () => ((await live()).length === 1 ? await live() : null), { what: "the shell" });
  await orchestratorOn(app, ".pane-hint");
  await app.screenshot("orchestrator-in-code");
  expect(await app.eval(drawnWhole(".agy-orch-popover"))).toEqual(WHOLE);
  await app.key("Escape");
  await app.waitFor('!document.querySelector(".agy-orch-popover")', { what: "the panel to close" });
  await app.click({ name: "Antigravity CLI", role: "button", within: ".pane-hint" });
  await app.waitFor(async () => (await live()).some((item) => item.engineId === "agy") && !(await live()).some((item) => item.ptyId === shell.ptyId), { what: "agy in the shell's place, and the shell gone" });
  const [agy] = await live();
  await app.terminal(agy.ptyId).waitForText("agy is up");
  await app.waitFor(`document.querySelectorAll(".pane .xterm").length === 1`, { what: "its terminal in the pane" });

  // A shell in a grid of narrow panes: nothing in a pane's head is cut to a few letters.
  for (let count = 2; count <= 4; count++) {
    await app.click({ name: count % 2 ? /with a shell below/ : /with a shell on the right/, role: "button" });
    await app.waitFor(`document.querySelectorAll(".pane").length === ${count}`, { what: `${count} panes` });
  }
  await app.screenshot("pane-heads");
  expect(
    await app.eval(`[...document.querySelectorAll(".pane-head .pane-title, .pane-head .pane-sub, .pane-head .pane-run-link .truncate")].filter((el) => el.getClientRects().length && el.scrollWidth > el.clientWidth && el.clientWidth < 48).map((el) => el.innerText)`),
  ).toEqual([]);

  // Home's Resume follows the workspace opened last, without a reload.
  const resume = async () => app.text('[data-home="resume"]');
  // (Home greets with Resume once a finished run has been opened.)
  await app.call("runs.stop", agy.runId);
  await app.waitFor(
    async () => {
      await app.call("runs.markOpened", agy.runId, true);
      return (await app.call<unknown[]>("runs.list", { opened: true, limit: 1 })).length === 1;
    },
    { what: "agy's run to end and count as opened" },
  );
  await app.go("Home");
  await app.waitFor(async () => (await resume()).includes("alpha"), { what: "Resume alpha" });
  await app.call("workspaces.select", beta.id);
  await app.waitFor(async () => (await resume()).includes("beta"), { what: "Resume beta" });

  // Every view is in the rail at this height, and no label is cut, in any language.
  const cut = `(() => {
    const views = document.querySelector(".rail-views");
    const labels = [...document.querySelectorAll(".rail .rail-btn > span:not(.rail-badge):not(.rail-dot)")].filter((el) => el.getClientRects().length);
    return [...(views.scrollHeight > views.clientHeight + 1 ? ["scrolls " + views.scrollHeight + " > " + views.clientHeight] : []), ...labels.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.innerText)];
  })()`;
  for (const language of ["fr", "de", "es", "pt", "ja", "zh", "en"]) {
    await app.call("settings.save", { language });
    await app.waitFor(`document.documentElement.lang.startsWith("${language}")`, { what: `the window in ${language}` });
    await app.screenshot(`rail-${language}`);
    expect(await app.eval(cut), language).toEqual([]);
  }
  expect(app.pageErrors).toEqual([]);
});

test("Viby's box takes a recording's words, and a plan's steps stay inside its card", { timeout: 120_000 }, async () => {
  const LONG = "call the venue about the projector, the two spare microphones, the long table by the window, the parking permits for the band, and whether the side door can stay open until everyone has packed up";
  const app = await launchApp({
    size: { width: 1600, height: 900 },
    settings: { orchestrator: { engine: "claude", mode: "plan" } },
    engines: ENGINES,
    programs: { agy: AGY },
    standins: {
      claude: {
        plans: [
          {
            match: "architect",
            structured: {
              say: "Two things to check first.",
              steps: [
                { kind: "start", engine: "agy", workspace: "jam", prompt: "Plan and build", options: "orchestrator=on, planner=neon:xhigh, executor=helium:xhigh" },
                { kind: "reminder", action: "create", workspace: "jam", prompt: LONG, schedule: "in 3 hours", options: "before=2h,1h" },
              ],
            },
          },
          { match: "just remind", structured: { say: "I'll remind you.", steps: [{ kind: "reminder", action: "create", workspace: "jam", prompt: "call the venue", schedule: "in 3 hours" }] } },
        ],
      },
    },
  });
  await app.call("workspaces.add", app.repo("jam", { "README.md": "jam\n" }));

  // A recording from the phone, waiting in Viby's inbox.
  const inbox = path.join(app.paths.config, "rambles", "inbox.json");
  fs.mkdirSync(path.dirname(inbox), { recursive: true });
  const at = new Date().toISOString();
  const item = { id: "ramble-one", sourceId: "phone-one", title: "Invoice export", targetKind: "general", targetName: "", workspaceId: null, prompt: "Export the invoices as CSV.", transcript: "export the invoices", createdAt: at, recordedAt: at, distilledBy: { engineId: "claude" } };
  fs.writeFileSync(inbox, JSON.stringify({ version: 1, items: [item], processedSources: [] }));
  await app.restart();
  await app.go("Viby");
  const box = `document.querySelector(".viby-view .composer textarea")`;
  await app.waitFor(`Boolean(${box})`, { what: "Viby's box" });
  await app.eval(`${box}.focus(), true`);
  await app.insertText("Before that:");
  await app.click({ name: /RambleVibes/, role: "button", within: ".viby-view" });
  await app.click({ name: "Load in box", role: "button" });
  await app.waitFor(async () => (await app.eval<string>(`${box}.value`)).includes("Export the invoices as CSV."), { what: "the recording's words in the box" });
  expect(await app.eval<string>(`${box}.value`)).toMatch(/^Before that:\n\n/);
  await app.eval(`${box}.select(), true`);
  await app.key("Backspace");

  await app.call("orchestrator.ask", "launch architect");
  await app.click({ name: "Edit", role: "button", within: ".viby-confirm" });
  await app.waitFor(`document.querySelectorAll(".orch-step").length === 2`, { what: "the plan's two steps" });
  await orchestratorOn(app, ".viby-confirm");
  await app.screenshot("orchestrator-in-plan");
  expect(await app.eval(drawnWhole(".agy-orch-popover"))).toEqual(WHOLE);
  await app.key("Escape");
  await app.waitFor('!document.querySelector(".agy-orch-popover")', { what: "the panel to close" });
  expect(await app.eval(`(() => { const label = document.querySelector(".viby-confirm .agy-orch-trigger .truncate"); return label.scrollWidth <= label.clientWidth; })()`)).toBe(true);
  expect(
    await app.eval(`(() => { const card = document.querySelector(".viby-confirm").getBoundingClientRect(); return [...document.querySelectorAll(".viby-confirm *")].filter((el) => el.getBoundingClientRect().right > card.right + 1).map((el) => el.className); })()`),
  ).toEqual([]);

  await app.call("orchestrator.ask", "just remind me");
  await app.click({ name: "Go", role: "button", within: ".viby-confirm" });
  await app.waitFor(async () => (await app.text(".reminder-chip")).startsWith("Call the venue"), { what: "the reminder's chip" });
  expect(app.pageErrors).toEqual([]);
});

test("the update sheet shows the newest notes, a tab its icon, and the listening bar where the words go", { timeout: 120_000 }, async () => {
  const icon = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
  const site = http.createServer((req, res) => {
    if (req.url === "/icon.png") return void res.writeHead(200, { "Content-Type": "image/png" }).end(icon);
    res.writeHead(200, { "Content-Type": "text/html" }).end('<!doctype html><title>With an icon</title><link rel="icon" href="/icon.png"><h1>Hello</h1>');
  });
  await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => void site.close());
  const { port } = site.address() as { port: number };

  const app = await launchApp({
    size: { width: 1280, height: 800 },
    mainProcess: true,
    settings: { voice: { model: "", language: "en", talkBack: false } },
    programs: { "whisper-cli": 'echo " Words."' },
    env: { VIBEFORGE_VOICE_RECORDER: "while :; do head -c 3200 /dev/urandom; sleep 0.1; done", VIBEFORGE_WHISPER_SERVER: "no-whisper-server" },
  });
  fs.mkdirSync(path.join(app.paths.data, "models"), { recursive: true });
  fs.writeFileSync(path.join(app.paths.data, "models", "ggml-base.en.bin"), Buffer.alloc(1_000_001));
  await app.restart();

  // A tab's icon.
  await app.go("Browser");
  await app.call("browser.navigate", `http://127.0.0.1:${port}/`);
  await app.waitFor(`[...document.querySelectorAll('[data-testid="browser-view"] img')].some((el) => el.src.startsWith("data:image/png") && el.naturalWidth === 1)`, { what: "the page's own icon on its tab" });

  // The listening bar, over a terminal in a project with a long name.
  await app.call("workspaces.add", app.repo("a-project-with-a-long-name", { "README.md": "hi\n" }));
  await app.go("Code");
  await app.click({ name: "New terminal", role: "button", within: ".workspace-col" });
  await app.waitFor('Boolean(document.querySelector(".pane .xterm"))', { what: "a terminal" });
  await app.click({ name: /Click to dictate/ });
  await app.waitFor('Boolean(document.querySelector(".listening"))', { what: "the listening bar" });
  await steady(app, ".listening .btn");
  await app.screenshot("listening-bar");
  expect(await app.eval(`(() => { const to = document.querySelector(".listening-text .truncate"); return { text: to.innerText.includes("a-project-with-a-long-name"), whole: to.scrollWidth <= to.clientWidth }; })()`)).toEqual({ text: true, whole: true });
  const bar = await app.text(".listening");
  expect(bar).toContain("Done when you're done");
  expect(bar).not.toContain("Stop");
  await app.click({ name: "Cancel", role: "button", within: ".listening" });

  // Many releases since: the newest notes keep their height, and each skipped one says what it was about.
  const release = (version: string, notes: string) => ({ version, tag: `v${version}`, name: `VibeForge ${version}`, url: "", notes, publishedAt: null, installer: null });
  const info = {
    current: "4.2.0",
    latest: release("9.9.9", `**The newest.** Everything below.\n\n${Array.from({ length: 12 }, (_, i) => `- **Claude \`flag-${i}\` kept.** It used to go missing.`).join("\n")}`),
    available: true,
    checking: false,
    checkedAt: new Date().toISOString(),
    error: null,
    install: "installer",
    command: "true",
    between: Array.from({ length: 24 }, (_, i) => release(`9.8.${i}`, "A minor release that puts saved agents inside the **Code** panel. And more.")),
    goBack: null,
  };
  await app.main(`(() => {
    const handlers = require("electron").ipcMain._invokeHandlers;
    const real = handlers.get("vf:call");
    handlers.set("vf:call", (event, method, ...args) => (method === "updates.get" ? ${JSON.stringify(info)} : real(event, method, ...args)));
    return true;
  })()`);
  await app.eval('location.reload(), true').catch(() => undefined);
  await app.waitFor('Boolean(document.querySelector("nav.rail"))', { what: "the window again" });
  await app.waitFor('Boolean(document.querySelector(".update-notes")) || (window.dispatchEvent(new Event("vibeforge:update")), false)', { what: "the update sheet" });
  await app.screenshot("update-sheet");
  expect(await app.eval<number>('document.querySelector(".update-notes").clientHeight')).toBeGreaterThan(150);
  expect(await app.text(".update-notes")).not.toContain("`");
  expect(await app.text(".update-skipped")).toContain("A minor release that puts saved agents inside the Code panel.");
  expect(app.pageErrors).toEqual([]);
});

test("an agent takes an unused shell's place, and never one something was started in from elsewhere", { timeout: 120_000 }, async () => {
  const app = await launchApp({ size: { width: 1600, height: 864 }, engines: ENGINES, standins: { claude: { turns: [{ say: ["Ready."], stay: true }] } } });
  const repo = app.repo("alpha", { "README.md": "alpha\n" });
  const { workspaces } = await app.call<File>("workspaces.add", repo);
  await app.call("agents.save", { name: "Builder", brief: "Build it.", engine: "claude", places: [repo] });
  await app.call("workspaces.select", workspaces[0].id);
  await app.go("Code");
  const live = () => app.call<Array<Live & { agentId: string | null; program?: string | null }>>("live.list");
  const openDialog = async () => {
    await steady(app, ".pane-hint");
    await app.click({ name: "Start with agent…", role: "button", within: ".pane-hint" });
    await app.waitFor(`document.querySelector('[data-testid="agent-launch-agent"]')?.selectedOptions[0]?.text.includes("Builder")`, { what: "the agent picked" });
    await steady(app, ".modal");
  };

  // Nobody used this shell: the agent takes its place and it ends.
  await app.click({ name: "New terminal", role: "button", within: `.workspace-col[data-workspace-col="${workspaces[0].id}"]` });
  const [unused] = await app.waitFor(async () => ((await live()).length === 1 ? await live() : null), { what: "the shell" });
  await app.terminal(unused.ptyId).waitForText("$");
  await openDialog();
  await app.click({ name: "Start in Code", role: "button", within: ".modal" });
  await app.waitFor(async () => (await live()).some((item) => item.agentId) && !(await live()).some((item) => item.ptyId === unused.ptyId), { what: "the agent in the shell's place" });
  expect(await app.eval(`document.querySelectorAll(".pane").length`)).toBe(1);

  // While the dialog is open, a CLI starts in the next shell without a key pressed in this window
  // (from the phone, or by Viby): it keeps running, and the agent opens beside it.
  await app.call("runs.stop", (await live())[0].runId);
  await app.waitFor(async () => (await live()).length === 0, { what: "the agent to end" });
  await app.click({ name: /with a shell on the right/, role: "button" });
  const [used] = await app.waitFor(async () => ((await live()).length === 1 ? await live() : null), { what: "the second shell" });
  await app.terminal(used.ptyId).waitForText("$");
  await openDialog();
  await app.call("pty.send", used.ptyId, "claude");
  await app.waitFor(async () => Boolean((await live()).find((item) => item.ptyId === used.ptyId)?.program), { what: "the CLI in that shell" });
  await app.click({ name: "Start in Code", role: "button", within: ".modal" });
  const agent = await app.waitFor(async () => (await live()).find((item) => item.agentId), { what: "the agent" });
  await app.terminal(agent.ptyId).waitForText("Ready.");
  // The agent has the first agent's ended pane, and the shell with the CLI in it is still beside it.
  await app.waitFor(`[...document.querySelectorAll(".pane-title")].map((el) => el.innerText).sort().join() === "Builder,Claude Code"`, { what: "the agent beside that CLI" });
  expect(await app.eval(`document.querySelectorAll(".pane-exit").length`)).toBe(0);
  expect((await live()).map((item) => item.ptyId).sort()).toEqual([agent.ptyId, used.ptyId].sort());
  await app.terminal(used.ptyId).waitForText("Ready.");
  expect(app.pageErrors).toEqual([]);
});
