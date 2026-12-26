// Scenario: Settings → Agents together → Messages before you step in. Two CLIs that have reached their
// limit are held up. You choose Unlimited while both run: what waited goes in by itself, once, in the
// terminals that were open, and they go on past the old limit. The choice is still there after a
// restart, and the numbers are too: the next message waits again once you go back to one.

import { expect, test } from "vitest";
import { type App, launchApp } from "./driver/app.js";

const CHIP = ".pane-talk .chip";
const LABEL = "Messages before you step in";
type Session = { ptyId: string; engineId?: string | null; programEngineId?: string | null; talk?: { messages: number; max: number | string; waiting: Array<{ hold: string | null }> } | null };

const note = (n: number) => `Note number ${n}.`;
/** As news: a question would have its answer count too. */
const tell = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, index) => `vibeforge tell codex --update "${note(from + index)}"`);

/** Opens the setting, and says how to reach its choices. */
async function openLimit(app: App) {
  await app.waitFor(`(() => { const button = document.querySelector('[data-tour="settings"]'); button?.click(); return Boolean(button); })()`, { what: "Settings in the rail" });
  const id = await app.waitFor<string>(`[...document.querySelectorAll(".field-label")].find((label) => label.textContent === ${JSON.stringify(LABEL)})?.id || null`, { what: `"${LABEL}" with a name for its choices` });
  const within = `[aria-labelledby="${id}"]`;
  return {
    choices: () => app.eval<string[]>(`[...document.querySelectorAll('${within} button')].map((button) => button.textContent)`),
    chosen: () => app.eval<string | null>(`document.querySelector('${within} button[aria-pressed="true"]')?.textContent ?? null`),
    hint: () => app.eval<string>(`document.querySelector('${within}').closest(".field").querySelector(".hint").textContent`),
    async choose(name: string) {
      await app.click({ name, role: "button", within });
      await app.waitFor(`document.querySelector('${within} button[aria-pressed="true"]')?.textContent === ${JSON.stringify(name)}`, { what: `${name} to be chosen` });
    },
  };
}

test("Unlimited lets two CLIs that run go on past their limit, and is kept over a restart", async () => {
  const app = await launchApp({
    settings: { agentTalk: { maxMessages: 2 } },
    standins: {
      claude: {
        live: {
          look: "claude",
          stepMs: 100,
          replies: [
            { match: "Ask the first", run: tell(1, 5) },
            { match: "Ask the second", run: tell(6, 14) },
          ],
        },
      },
      codex: { live: { look: "codex", stepMs: 100 } },
    },
  });
  const repo = app.repo("weather", { "README.md": "Forecast\n" });
  const { workspaces } = await app.call<{ workspaces: Array<{ id: string; path: string }> }>("workspaces.add", repo);
  const workspaceId = workspaces.find((item) => item.path === repo)!.id;
  await app.go("Code");
  for (const engine of ["Claude Code", "Codex"]) {
    if (engine === "Codex") await app.key("Ctrl+Shift+D");
    await app.click({ name: engine, role: "button", within: engine === "Codex" ? ".pane.focused .pane-hint" : ".stage" });
    await app.waitFor(() => app.standin(engine === "Codex" ? "codex" : "claude").calls().some((call) => call.mode === "live"), { what: `${engine} to start` });
  }
  const session = async (name: string) => (await app.call<Session[]>("live.list")).find((item) => (item.programEngineId ?? item.engineId) === name);
  const [claude, codex] = [(await app.waitFor(() => session("claude"), { what: "Claude Code in a pane" })).ptyId, (await app.waitFor(() => session("codex"), { what: "Codex in a pane" })).ptyId];
  /** The notes Codex was given, in order: a paste can hold several. */
  const given = () => app.standin("codex").calls().filter((call) => call.mode === "message").flatMap((call) => String(call.text).match(/Note number \d+\./g) ?? []);
  const holds = async () => (await session("codex"))?.talk?.waiting.map((message) => message.hold) ?? [];

  await app.call("pty.send", claude, "Ask the first ones.");
  await app.waitFor(async () => (await holds()).join() === "limit,limit,limit", { what: "the third message and those after it to wait for a person", timeoutMs: 30_000 });
  expect(await app.text(CHIP)).toContain("3 messages wait for you · 2/2");
  await app.waitFor(() => given().length >= 2, { what: "the two before them to arrive" });
  expect(given()).toEqual([1, 2].map(note));

  const limit = await openLimit(app);
  expect(await limit.choices()).toEqual(["2", "4", "8", "12", "20", "Unlimited"]);
  expect(await limit.chosen()).toBe("2");
  await limit.choose("Unlimited");
  await app.waitFor(async () => (await limit.hint()).includes("every message can use more of your plan or API credit"), { what: "the hint to say what that can use" });
  await app.screenshot("unlimited");
  expect((await app.call<{ agentTalk: { maxMessages: unknown } }>("settings.get")).agentTalk.maxMessages).toBe("unlimited");
  await app.waitFor(() => given().length >= 5, { what: "what waited to go in", timeoutMs: 20_000 });

  await app.waitFor(async () => (await holds()).length === 0, { what: "nothing to wait any more" });
  await app.call("pty.send", claude, "Ask the second ones.");
  await app.waitFor(() => given().length >= 14, { what: "nine more messages to arrive", timeoutMs: 40_000 });
  expect(given()).toEqual(Array.from({ length: 14 }, (_, index) => note(index + 1)));
  // The terminals are the ones that were open all along.
  expect([(await session("claude"))?.ptyId, (await session("codex"))?.ptyId]).toEqual([claude, codex]);
  await app.go("Code");
  await app.waitFor(async () => /Codex · \d+\/∞|Claude Code · \d+\/∞/.test(await app.text(CHIP)), { what: "the title bar to count on without a limit" });
  await app.screenshot("counting-on");

  await app.restart();
  const kept = await openLimit(app);
  expect(await kept.chosen()).toBe("Unlimited");
  // Back to a number. The 2 was only on offer while it was the one in use.
  expect(await kept.choices()).toEqual(["4", "8", "12", "20", "Unlimited"]);
  await kept.choose("4");
  expect(await kept.hint()).toContain("Two CLIs can send each other this many messages.");
  expect((await app.call<{ agentTalk: { maxMessages: unknown } }>("settings.get")).agentTalk.maxMessages).toBe(4);
  // Nothing from before the restart comes a second time to the CLI that goes on there.
  const { ptyId: next } = await app.call<{ ptyId: string }>("code.engine", { workspaceId, engineId: "codex", cols: 100, rows: 30 });
  await app.waitFor(async () => (await app.call<Session[]>("live.list")).some((item) => item.ptyId === next), { what: "Codex to run again" });
  expect(given()).toHaveLength(14);
  expect(app.pageErrors).toEqual([]);
});
