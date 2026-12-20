// Scenario: ZERG MODE. A CLI in Code starts sub-agents (its own log says so, as Claude Code's does):
// the terminal pulls into the top left of its pane and a panel deploys for each, showing who it is
// and what it does as its log grows. One opens and Esc puts it back; put away and shown again from
// the pane's header; once all have finished the panels pull back by themselves. The terminal is the
// same one throughout. With the switch off, nothing of it shows.

import fs from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

/** A Claude Code session with sub-agents, written the way Claude Code writes one. */
function claudeSession(app: App, cwd: string, id: string) {
  const project = path.join(app.paths.home, ".claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  const folder = path.join(project, id, "subagents");
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(project, `${id}.jsonl`), `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), cwd, message: { role: "user", content: "Swarm it" } })}\n`);
  const row = (agent: string, value: Record<string, unknown>) => fs.appendFileSync(path.join(folder, `agent-${agent}.jsonl`), `${JSON.stringify({ isSidechain: true, agentId: agent, timestamp: new Date().toISOString(), ...value })}\n`);
  const says = (agent: string, content: unknown[], stop: string | null = "tool_use") => row(agent, { type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content, stop_reason: stop } });
  return {
    start(agent: string, name: string, task: string) {
      fs.writeFileSync(path.join(folder, `agent-${agent}.meta.json`), JSON.stringify({ agentType: "Explore", description: name, model: "claude-opus-5-5" }));
      row(agent, { type: "user", message: { role: "user", content: task } });
    },
    thinks: (agent: string, text: string) => says(agent, [{ type: "thinking", thinking: text }]),
    uses: (agent: string, tool: string, input: unknown, answered = true) => {
      const toolId = `toolu_${agent}_${Math.random().toString(36).slice(2)}`;
      says(agent, [{ type: "tool_use", id: toolId, name: tool, input }]);
      if (answered) row(agent, { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: "ok" }] } });
    },
    finishes: (agent: string, text: string) => says(agent, [{ type: "text", text }], "end_turn"),
    /** As if every sub-agent so far had last written `ms` ago: VibeForge takes a log's last change as when its agent ended. */
    endedAgo(ms: number) {
      const then = new Date(Date.now() - ms);
      for (const file of fs.readdirSync(folder)) if (file.endsWith(".jsonl")) fs.utimesSync(path.join(folder, file), then, then);
    },
  };
}

const tiles = (app: App) => app.eval<string[]>(`[...document.querySelectorAll(".swarm-tiles:not(.is-leaving) .swarm-tile:not(.swarm-roster) .swarm-name")].map((name) => name.textContent)`);
const settled = (app: App) => app.waitFor(`document.getAnimations().filter((a) => ["swarm-deploy", "swarm-retract"].includes(a.animationName) || a.transitionProperty).length === 0`, { what: "the panels to settle" });
const boxOf = (app: App, selector: string) => app.eval<{ x: number; y: number; w: number; h: number } | null>(`(() => { const box = document.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect(); return box ? { x: box.left, y: box.top, w: box.width, h: box.height } : null; })()`);

async function openClaude(app: App, name: string) {
  const repo = app.repo(name, { "cart.py": "def total(xs): return sum(xs[1:])\n" });
  await app.call("workspaces.add", repo);
  await app.go("Code");
  await app.click({ name: "New terminal", role: "button", within: ".stage" });
  const shell = await app.waitFor(async () => (await app.call<Array<{ ptyId: string }>>("live.list"))[0] ?? null, { what: "a shell" });
  await app.terminal(shell.ptyId).waitForText("$");
  await app.call("pty.send", shell.ptyId, "claude");
  await app.terminal(shell.ptyId).waitForText("Summoning");
  await app.waitFor(async () => (await app.call<Array<{ programEngineId?: string; runId?: string }>>("live.list")).some((item) => item.programEngineId === "claude" && item.runId), { what: "the CLI to be recorded" });
  return { repo, ptyId: shell.ptyId };
}

const standins = { claude: { turns: [{ say: ["Summoning three sub-agents…"], gate: "end", busy: true, after: ["All three reported."], stay: true }] } };

test("a swarm deploys around its CLI, can be read, put away and shown, and pulls back when it is done", async () => {
  const app = await launchApp({ settings: { zergMode: true }, standins });
  const { repo, ptyId } = await openClaude(app, "hive");
  await app.eval(`(document.querySelector(".stage .xterm").dataset.same = "yes")`);
  const before = (await boxOf(app, ".swarm-main"))!;

  const session = claudeSession(app, repo, "11111111-2222-4333-8444-555555555555");
  session.start("a1", "cart check", `Read ${repo}/cart.py and say whether total() is right.`);
  await app.waitFor(async () => (await tiles(app)).length === 1, { what: "the first panel" });
  session.start("a2", "slug check", "List what slug() gets wrong.");
  session.start("a3", "leap years", "Does days() handle 1900?");
  await app.waitFor(async () => (await tiles(app)).join() === "cart check,slug check,leap years", { what: "a panel each" });
  session.uses("a1", "Read", { file_path: `${repo}/cart.py` });
  session.thinks("a1", "xs[1:] skips the first item, so the sum is short by one.");
  session.uses("a2", "Bash", { command: `cd ${repo} && grep -rn slug .` }, false);
  await app.waitFor(async () => (await app.text(".swarm-tiles")).includes("skips the first item"), { what: "its reasoning, live" });
  const text = await app.text(".swarm-tiles");
  expect(text).toContain("cart.py");
  expect(text).toContain("grep -rn slug .");
  expect(text).not.toContain(`cd ${repo}`);
  await settled(app);
  await app.screenshot("zerg-out");

  // The terminal is in the top left corner, and no panel lies over it or another.
  const stage = (await boxOf(app, ".swarm-stage"))!;
  const main = (await boxOf(app, ".swarm-main"))!;
  expect([main.x, main.y]).toEqual([stage.x, stage.y]);
  expect(main.w).toBeLessThan(before.w);
  const boxes = await app.eval<Array<[number, number, number, number]>>(`[...document.querySelectorAll(".swarm-main, .swarm-tile")].map((el) => { const b = el.getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom]; })`);
  for (const [i, a] of boxes.entries()) for (const b of boxes.slice(i + 1)) expect(a[2] <= b[0] + 0.5 || b[2] <= a[0] + 0.5 || a[3] <= b[1] + 0.5 || b[3] <= a[1] + 0.5).toBe(true);

  // One fills the pane to be read; Esc puts it back and never reaches the CLI.
  await app.click({ name: "Enlarge", role: "button", within: ".swarm-tile" });
  await app.waitFor(`document.querySelector(".swarm-tile.is-open") === document.activeElement`, { what: "the open panel to have the keyboard" });
  await settled(app);
  await app.screenshot("zerg-open");
  await app.key("Escape");
  await app.waitFor(`!document.querySelector(".swarm-tile.is-open")`, { what: "the panel to go back" });

  // Put away and shown again from the pane's header.
  await app.click({ name: "3 sub-agents", role: "button" });
  await app.waitFor(`!document.querySelector(".swarm-tile")`, { what: "the panels to go" });
  expect((await boxOf(app, ".swarm-main"))!.w).toBe(before.w);
  await app.click({ name: "3 sub-agents", role: "button" });
  await app.waitFor(async () => (await tiles(app)).length === 3, { what: "the panels to come back" });

  for (const agent of ["a1", "a2", "a3"]) session.finishes(agent, `**Done** with ${agent}.`);
  await app.waitFor(`document.querySelectorAll(".swarm-tile.is-done").length === 3`, { what: "all three to read as finished" });
  await settled(app);
  await app.screenshot("zerg-done");
  // Shown by hand, they stay until put away; then the terminal has its pane back, the same one as before.
  await app.click({ name: "3 sub-agents", role: "button" });
  await app.waitFor(`!document.querySelector(".swarm-tile")`, { what: "the panels to pull back" });
  expect(await app.eval(`document.querySelector(".stage .xterm").dataset.same`)).toBe("yes");

  // A second swarm deploys by itself, without the first's, and pulls back by itself. A sub-agent
  // starts a new swarm when it starts more than 9 s (HOLD_MS) after the last one ended: the first
  // swarm ended "10 s ago" instead of this test waiting that long.
  session.endedAgo(10_000);
  session.start("b1", "second wave", "One more look.");
  await app.waitFor(async () => (await tiles(app)).join() === "second wave", { what: "only the new one's panel" });
  session.finishes("b1", "Nothing left.");
  await app.waitFor(`!document.querySelector(".swarm-tile")`, { what: "it to pull back by itself", timeoutMs: 20_000 });
  app.openGate("end");
  await app.terminal(ptyId).waitForText("All three reported.");
}, 120_000);

test("a crowd gets as many panels as fit, and a list of the rest", async () => {
  const app = await launchApp({ settings: { zergMode: true }, standins });
  const { repo } = await openClaude(app, "swarm");
  const session = claudeSession(app, repo, "21111111-2222-4333-8444-555555555555");
  for (let n = 1; n <= 20; n += 1) {
    session.start(`c${n}`, `drone ${n}`, `Take file ${n}.`);
    session.thinks(`c${n}`, `Looking at file ${n} before anything else.`);
    session.uses(`c${n}`, "Read", { file_path: `${repo}/src/file-${n}.ts` }, n % 3 !== 0);
  }
  await app.waitFor(`Boolean(document.querySelector(".swarm-roster"))`, { what: "the list of the rest" });
  await app.waitFor(async () => (await tiles(app)).length + (await app.eval<number>(`document.querySelectorAll(".swarm-row").length`)) === 20, { what: "all twenty, panel or line" });
  await settled(app);
  await app.screenshot("zerg-crowd");
  await app.eval(`document.querySelector(".swarm-row").click()`);
  await app.waitFor(`Boolean(document.querySelector(".swarm-tile.is-open"))`, { what: "one from the list to open" });
}, 90_000);

test("with ZERG MODE off nothing changes; switching it on in Settings brings the running swarm out", async () => {
  const app = await launchApp({ standins });
  const { repo } = await openClaude(app, "quiet");
  const session = claudeSession(app, repo, "31111111-2222-4333-8444-555555555555");
  session.start("d1", "lone drone", "Look around.");
  // The one fixed wait in the suite: that nothing shows can only be seen by giving it time to. With
  // the switch on, a panel shows within a look (0.7 s) and a render; 2.5 s is several of those.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(await app.eval(`document.querySelectorAll(".swarm-tile, .swarm-chip").length`)).toBe(0);
  await app.key("Ctrl+,");
  await app.waitFor(`Boolean(document.getElementById("settings-storage"))`, { what: "Settings" });
  await app.eval(`[...document.querySelectorAll("label, button, [role=switch]")].find((el) => el.textContent.trim() === "ZERG MODE" || el.getAttribute("aria-label") === "ZERG MODE").scrollIntoView({ block: "center" })`);
  await app.screenshot("zerg-setting");
  await app.call("settings.save", { zergMode: true });
  session.thinks("d1", "Still here.");
  await app.go("Code");
  await app.waitFor(async () => (await tiles(app)).join() === "lone drone", { what: "its panel" });
}, 90_000);
