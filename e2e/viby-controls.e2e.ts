// Asking Viby to keep watch and to write to several CLIs, in the built app. The CLIs are played by
// e2e/standins/live.cjs, and Viby plans with the stand-in for Claude Code.

import { expect, test } from "vitest";
import { type App, launchApp, type Plan } from "./driver/app.js";

const plan = (match: string, say: string, ...steps: unknown[]): Plan => ({ match, structured: { say, steps } });
const given = (app: App, name: string) => app.standin(name).calls().filter((call) => call.mode === "message").map(({ text }) => String(text));
const strip = (app: App) => app.eval<string>(`document.querySelector(".watch-strip")?.innerText ?? ""`);
const card = ".viby-confirm";
type View = { watch?: { allowed: string[] }; messages?: Array<{ id: string; to: string; inLine?: boolean }> };
const view = (app: App) => app.call<View>("orchestrator.get");

test("a watch and messages for two CLIs, by asking: more leave waits for Go, and a waiting message is changed or taken back", async () => {
  const live = (look: "claude" | "codex") => ({ look, replies: [{ match: "^Build the search page", steps: ["npm run build"], gates: [`build-${look}`] }] });
  const app = await launchApp({
    settings: { orchestrator: { engine: "claude", mode: "never" } },
    standins: {
      claude: {
        plans: [
          plan("Tell both", "They get it when they are done.", { kind: "tell", target: "Claude Code", agents: ["Codex"], prompt: "Use the old API.", options: "when=free" }),
        ],
        live: live("claude"),
      },
      codex: { live: live("codex") },
    },
  });
  await app.call("workspaces.add", app.repo("Atlas", { "README.md": "# Atlas\n" }));
  await app.go("Code");
  const pty: Record<string, string> = {};
  for (const [name, label] of [["claude", "Claude Code"], ["codex", "Codex"]] as const) {
    if (name === "codex") await app.key("Ctrl+Shift+D");
    await app.click({ name: label, role: "button", within: name === "codex" ? ".pane.focused .pane-hint" : ".stage" });
    pty[name] = await app.waitFor(async () => (await app.call<Array<{ ptyId: string; engineId?: string; programEngineId?: string }>>("live.list")).find((item) => (item.programEngineId ?? item.engineId) === name)?.ptyId, { what: `${label} to start` });
    await app.waitFor(() => app.standin(name).calls().some((call) => call.mode === "live"), { what: `${label} to be ready` });
    await app.call("pty.send", pty[name], "Build the search page.");
    await app.waitForGate(`build-${name}`);
  }
  await app.go("Viby");

  await app.call("orchestrator.ask", "Tell both to use the old API when they are done");
  const waiting = async () => ((await view(app)).messages ?? []).filter((item) => item.inLine);
  await app.waitFor(async () => (await waiting()).length === 2, { what: "both messages to wait" });
  const to = async (name: string) => (await waiting()).find((item) => item.to === pty[name])!.id;
  app.standin("claude").plan(plan("The new API for Claude", "Changed.", { kind: "talk", action: "edit", target: await to("claude"), prompt: "Use the new API." }, { kind: "talk", action: "withdraw", target: await to("codex") }));
  await app.call("orchestrator.ask", "The new API for Claude, and forget Codex");
  await app.waitFor(async () => (await waiting()).length === 1, { what: "one message to be taken back" });
  app.openGate("build-claude");
  app.openGate("build-codex");
  await app.waitFor(() => given(app, "claude").length === 2, { what: "Claude Code to be given the changed message", timeoutMs: 30_000 });
  expect(given(app, "claude")[1]).toContain("Use the new API.");
  expect(given(app, "codex")).toEqual(["Build the search page."]);

  app.standin("claude").plan(
    plan("Keep watch until", "I'll look after them.", { kind: "watch", action: "start", prompt: "The search page is finished", schedule: "in 3 hours" }),
    plan("They may push", "Press Go for that.", { kind: "watch", action: "change", options: "allow=push" }),
    plan("Stop the watch", "Stopped.", { kind: "watch", action: "stop" }),
  );
  await app.call("orchestrator.ask", "Keep watch until the search page is finished");
  await app.waitFor(async () => /^On watch until [\s\S]*2 CLIs/.test(await strip(app)), { what: "the watch to be on" });
  await app.call("orchestrator.ask", "They may push");
  await app.waitFor(async () => /Change the watch[\s\S]*Have CLIs push and deploy/.test(await app.text(card)), { what: "the card to say what is allowed" });
  expect((await view(app)).watch?.allowed).toEqual([]);
  await app.click({ name: "Go", role: "button", within: card });
  await app.waitFor(async () => (await view(app)).watch?.allowed.join() === "push", { what: "the watch to allow it" });
  await app.call("orchestrator.ask", "Stop the watch");
  await app.waitFor(async () => (await app.text(".viby-view")).includes("You stopped my watch."), { what: "the report" });
  expect(await strip(app)).toBe("");
  expect(app.pageErrors).toEqual([]);
}, 120_000);
