// Scenario: a scenario's VibeForge sees nothing of whoever runs it (audit 2026-12-20, L-30 and
// L-31). On a laptop with codex, copilot and others in /usr/bin, opening Settings once ran each
// one's --version, and Copilot unpacked itself into the scratch home. Now the app finds only the
// stand-ins it was given, has no display, Hyprland socket or session bus, keeps its sockets in a
// runtime folder of its own, and runs its terminals on Electron's own Node, as shipped.

import { expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

test("the app finds only its stand-in CLIs, no desktop, and a runtime folder of its own", async () => {
  const app = await launchApp({ mainProcess: true, standins: { claude: {} } });
  const engines = await app.call<Array<{ id: string; available: boolean }>>("engines.list");
  expect(engines.filter((engine) => engine.available).map((engine) => engine.id)).toEqual(["claude"]);

  const env = await app.main<Record<string, string | null>>(
    `Object.fromEntries(["DISPLAY", "WAYLAND_DISPLAY", "HYPRLAND_INSTANCE_SIGNATURE", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "XDG_RUNTIME_DIR", "VIBEFORGE_NODE", "PATH"].map((key) => [key, process.env[key] ?? null]))`,
  );
  expect(env).toMatchObject({ DISPLAY: null, WAYLAND_DISPLAY: null, HYPRLAND_INSTANCE_SIGNATURE: null, XAUTHORITY: null, VIBEFORGE_NODE: null, XDG_RUNTIME_DIR: app.paths.runtime });
  expect(env.PATH?.split(":")).toEqual([app.paths.bin, app.paths.system]);
  // No session bus: none passed in, and headless Chromium writes "disabled:" itself, which reaches none either.
  expect([null, "disabled:"]).toContain(env.DBUS_SESSION_BUS_ADDRESS);
  expect(app.pageErrors).toEqual([]);
});
