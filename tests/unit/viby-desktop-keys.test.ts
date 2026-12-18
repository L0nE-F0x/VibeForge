// The founder's session of 2026-12-18, on Omarchy: "go to workspace four, press F8 so that it mutes
// the audio, then go to OBS and press one on my numpad". Each request waited on the planner, a
// "focus obs" matched three windows, and every F8 reached the game as another key.

import fs from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { SAW_ON_SCREEN, type ComputerActionRequest, type DesktopWindowInfo } from "../../src/core/computer-use.js";
import { setup } from "./fixtures/service-harness.js";

const window = (address: string, title: string, cls: string, workspace: string, focused = false): DesktopWindowInfo => ({
  address,
  title,
  class: cls,
  workspace,
  at: [0, 0],
  size: [1280, 720],
  focused,
});
const WINDOWS = [
  window("0x10", "ApexForge OBS", "apexforge-obs", "1"),
  window("0x20", "OBS 33.0.3 - Profile: ApexForge - Scenes: ApexForge", "com.obsproject.Studio", "2"),
  window("0x30", "VibeForge", "vibeforge", "3"),
  window("0x40", "Mistrunner Jam Edition", "mistrunner-jam", "4", true),
];

function viby(desktopSee = true, desktopPointer = true, plan: Record<string, unknown> = { say: "Pressed KP_1 in OBS.", steps: [] }, saw = "") {
  const ctx = setup();
  const file = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
  engines.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
  fs.writeFileSync(file, JSON.stringify(engines));
  ctx.svc.saveSettings({
    orchestrator: { engine: "claude", mode: "go", model: "", projectsFolder: "" },
    computerUse: {
      on: true,
      app: { see: true, pointer: true, keys: true },
      browser: { see: true, pointer: true, keys: true },
      desktop: { see: desktopSee, pointer: desktopPointer, keys: true },
    },
  });
  const planned: string[] = [];
  const acted: ComputerActionRequest[] = [];
  let listed = 0;
  ctx.svc.orchestrator.warmPlanners = false;
  ctx.svc.orchestrator.computerSettleMs = { app: 0, browser: 0, desktop: 0 };
  ctx.svc.orchestrator.runner = async (argv): Promise<BrainRun> => {
    planned.push(argv.join("\n"));
    return { code: 0, stdout: JSON.stringify({ session_id: "s1", structured_output: plan }), stderr: "", timedOut: false };
  };
  ctx.host.computer = {
    capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
    listWindows: async () => {
      listed += 1;
      return WINDOWS;
    },
    screenshot: async () => {
      throw new Error("not in this test");
    },
    act: async (req) => {
      acted.push(req);
      if (req.prompt === "Super+4") return "Switched to workspace 4.";
      return `Key ${req.prompt} in Mistrunner Jam Edition.${saw}`;
    },
  };
  // As the app does: a request goes to the local shortcuts first, then to the planner.
  const say = async (text: string) => {
    const quick = await ctx.svc.orchestrator.quickAct(text);
    if (!quick.handled) await ctx.svc.orchestratorAsk(text);
    return quick;
  };
  return { ...ctx, planned, acted, say, listed: () => listed };
}

it("switches workspace and presses a key said plainly at once, without the planner, and says where the key went", async () => {
  const ctx = viby();
  expect(await ctx.say("Workspace 4, press F8 to mute the audio.")).toEqual({ handled: true, reply: "Pressed F8 in Mistrunner Jam Edition." });
  expect(ctx.planned).toEqual([]);
  expect(ctx.acted.map((req) => req.prompt)).toEqual(["Super+4", "F8"]);
  expect(ctx.svc.orchestratorView().turns.at(-1)?.text).toBe("Pressed F8 in Mistrunner Jam Edition.");

  await ctx.say("Okay, press F eight now.");
  await ctx.say("press 1 on my numpad");
  expect(ctx.planned).toEqual([]);
  expect(ctx.acted.map((req) => req.prompt).slice(2)).toEqual(["F8", "KP_1"]);
});

it("tells the planner the open windows ahead of a desktop request, so it can name OBS by its class", async () => {
  const ctx = viby();
  await ctx.say("Go to OBS and switch the scene to VibeForge with its hotkey.");
  expect(ctx.planned).toHaveLength(1);
  const asked = ctx.planned[0];
  expect(asked).toContain("(Open desktop windows:");
  expect(asked).toContain('"OBS 33.0.3 - Profile: ApexForge - Scenes: ApexForge" [com.obsproject.Studio] ws=2 0x20');
  expect(asked).toContain('"Mistrunner Jam Edition" [mistrunner-jam] ws=4 0x40 (active)');
  // The rules say how to press a key in OBS without leaving the game, and that numpad 1 is KP_1.
  expect(asked).toContain("pressed in that window without switching to it");
  expect(asked).toContain("numpad 1 is KP_1");
});

it("doesn't list the windows when Viby may not look at the desktop, or for a request that isn't about it", async () => {
  const blind = viby(false);
  await blind.say("Go to OBS and switch the scene to VibeForge with its hotkey.");
  expect(blind.planned[0]).not.toContain("Open desktop windows");
  expect(blind.listed()).toBe(0);

  const ctx = viby();
  await ctx.say("Summarise what changed on the main branch today.");
  expect(ctx.planned[0]).not.toContain("Open desktop windows");
});

it("asks for Click and scroll as well before a key goes to a window it names, as focusing that window would", async () => {
  const obsKey = { kind: "computer", action: "key", prompt: "KP_1", target: "com.obsproject.Studio", options: "surface=desktop" };
  const ctx = viby(true, false, { say: "Pressing numpad 1 in OBS.", steps: [obsKey] });
  await ctx.say("Use numpad 1 to switch the OBS scene, but keep the game in front.");
  const turn = ctx.svc.orchestratorView().turns.at(-1);
  expect(turn?.steps?.[0]?.state).toBe("failed");
  expect(turn?.steps?.[0]?.error).toContain("Click and scroll");
  expect(ctx.acted).toEqual([]);

  // In the window in front, a key needs only Type and press keys.
  const front = viby(true, false, { say: "Pressing F8.", steps: [{ ...obsKey, prompt: "F8", target: "" }] });
  await front.say("Mute the game with its own shortcut, please.");
  expect(front.acted.map((req) => req.prompt)).toEqual(["F8"]);
});

it("says what it saw in the window after a key said plainly, so a muted game isn't taken for granted", async () => {
  for (const saw of [SAW_ON_SCREEN.changed, SAW_ON_SCREEN.same, SAW_ON_SCREEN.moving]) {
    const ctx = viby(true, true, undefined, ` ${saw}`);
    expect(await ctx.say("Workspace 4, press F8.")).toEqual({ handled: true, reply: `Pressed F8 in Mistrunner Jam Edition. ${saw}` });
    // Allowed to picture the window only because See is on for the desktop.
    expect(ctx.acted.map((req) => req.watch)).toEqual([true, true]);
  }
  const blind = viby(false);
  await blind.say("Workspace 4, press F8.");
  expect(blind.acted.map((req) => req.watch)).toEqual([false, false]);
});
