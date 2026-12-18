// The founder's requests of 2026-12-18 on Omarchy, typed into Viby in the built app: numpad 1 for an
// OBS scene while a game stays in front, then "Workspace 4, press F8 to mute the audio." A
// stand-in Hyprland on a scratch socket plays the desktop. Every other way a key could leave the
// app (python3 on /dev/uinput, ydotool, wtype, dotool, hyprctl) is a stand-in that only writes
// its name down, so the scenario never presses a key on the desktop of whoever runs it. grim is a
// stand-in that hands back a tiny picture of the window it was asked for (3.42.0): the game shows
// a mute icon once F8 reached it.

import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import { launchApp } from "./driver/app.js";

const runtime = fs.mkdtempSync(path.join(os.tmpdir(), "vfh-"));
const socketPath = path.join(runtime, "hypr", "e2e", ".socket.sock");
const fallbacks = path.join(runtime, "fallbacks.log");
const looks = path.join(runtime, "grim.log");
// 4×3 pixels: grim's picture of one window.
const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAAAEElEQVR4nGNQcEiAIwacHACspwkB4oYiNgAAAABJRU5ErkJggg==";
/** A 64×48 picture in grey, with a 12×12 white mute icon in its corner when `muted`. */
function ppm(muted: boolean): Buffer {
  const pixels = Buffer.alloc(64 * 48 * 3, 40);
  for (let y = 0; muted && y < 12; y += 1) pixels.fill(255, y * 64 * 3, (y * 64 + 12) * 3);
  return Buffer.concat([Buffer.from("P6\n64 48\n255\n", "latin1"), pixels]);
}
const still = path.join(runtime, "still.ppm");
const muted = path.join(runtime, "muted.ppm");
const gameMuted = path.join(runtime, "game-muted");
const sent: string[] = [];
const game = { address: "0x40", class: "mistrunner-jam", title: "Mistrunner Jam Edition", workspace: { id: 4, name: "4" }, at: [0, 0], size: [2560, 1440], mapped: true, hidden: false, focusHistoryID: 0, stableId: "18000040" };
const obs = { address: "0x20", class: "com.obsproject.Studio", title: "OBS 33.0.3 - Profile: ApexForge - Scenes: ApexForge", workspace: { id: 2, name: "2" }, at: [0, 0], size: [2560, 1440], mapped: true, hidden: false, focusHistoryID: 2, stableId: "18000020" };
const tool = { address: "0x10", class: "apexforge-obs", title: "ApexForge OBS", workspace: { id: 1, name: "1" }, at: [0, 0], size: [1280, 1440], mapped: true, hidden: false, focusHistoryID: 3 };
let workspace = "3";

const server = net.createServer((conn) => {
  conn.on("data", (data) => {
    const cmd = data.toString();
    if (cmd === "status") conn.end("configProvider: lua\n");
    else if (cmd === "j/clients") conn.end(JSON.stringify([tool, obs, game]));
    else if (cmd === "j/activewindow") conn.end(JSON.stringify(workspace === "4" ? game : {}));
    else if (cmd === "j/monitors") conn.end(JSON.stringify([{ name: "DP-1", width: 2560, height: 1440, x: 0, y: 0, scale: 1, focused: true, activeWorkspace: { id: Number(workspace), name: workspace } }]));
    else {
      if (cmd.startsWith("dispatch")) sent.push(cmd);
      if (cmd.includes('"address:0x40"') && cmd.includes('key = "F8", state = "down"')) fs.writeFileSync(gameMuted, "");
      const ws = /workspace = "(\d+)"/.exec(cmd);
      if (ws) workspace = ws[1];
      conn.end("ok");
    }
  });
});

beforeAll(async () => {
  fs.mkdirSync(path.dirname(socketPath), { recursive: true });
  fs.writeFileSync(still, ppm(false));
  fs.writeFileSync(muted, ppm(true));
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(runtime, { recursive: true, force: true });
});

const logOnly = `echo "$(basename "$0") $*" >> '${fallbacks}'; exit 1`;
const keyStates = (address: string, key: string) =>
  ["down", "up"].map((state) => `dispatch hl.dsp.send_key_state({ window = "address:${address}", mods = "", key = "${key}", state = "${state}" })`);

test("Viby presses numpad 1 in OBS without leaving the game, then switches workspace and presses F8 at once, with real keycodes", async () => {
  const app = await launchApp({
    settings: {
      orchestrator: { engine: "claude", mode: "go" },
      computerUse: { on: true, desktop: { see: true, pointer: true, keys: true } },
    },
    standins: {
      claude: {
        plans: [
          {
            // Answers only if the open windows came with the request, as OBS's class is named there.
            match: String.raw`\[com\.obsproject\.Studio\] ws=2 0x20[\s\S]*numpad 1`,
            structured: {
              say: "Pressing numpad 1 in OBS.",
              steps: [{ kind: "computer", action: "key", prompt: "KP_1", target: "com.obsproject.Studio", options: "surface=desktop" }],
            },
          },
        ],
      },
    },
    programs: {
      ...Object.fromEntries(["python3", "ydotool", "wtype", "dotool", "hyprctl"].map((name) => [name, logOnly])),
      // No text to read in a 4×3 picture.
      tesseract: "exit 1",
      // A look saves a PNG; watching a window around an action pipes PPM pictures to Viby ("-").
      grim: [
        `echo "$*" >> '${looks}'; for last; do :; done`,
        `if [ "$last" != "-" ]; then echo '${PICTURE}' | base64 -d > "$last"`,
        `elif [ "$2" = 18000040 ] && [ -f '${gameMuted}' ]; then cat '${muted}'`,
        `else cat '${still}'; fi`,
      ].join("\n"),
    },
    env: { XDG_RUNTIME_DIR: runtime, HYPRLAND_INSTANCE_SIGNATURE: "e2e", WAYLAND_DISPLAY: "wayland-e2e", XDG_SESSION_TYPE: "wayland" },
  });
  workspace = "4";
  await app.go("Viby");
  await app.waitFor('document.activeElement === document.querySelector(".viby-view textarea")', { what: "Viby's input" });

  await app.type("Use numpad 1 to switch the OBS scene, but keep the game in front.");
  await app.key("Enter");
  await app.waitFor(() => sent.length >= 2, { what: "numpad 1 to reach OBS", timeoutMs: 20_000 });
  // OBS reads the keypad's own keycode (code:87 is KP_1 with Num Lock off), and the game stays in front.
  expect(sent).toEqual(keyStates("0x20", "code:87"));
  expect(workspace).toBe("4");
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Key KP_1 in OBS 33.0.3"), { what: "where the key went, in the steps" });
  // OBS is on another workspace, where it doesn't draw: Viby can't tell, and doesn't say "nothing".
  await app.waitFor(async () => (await app.text(".viby-view")).includes("It isn't on screen, so I can't tell from the screen whether that worked."), {
    what: "what Viby saw in OBS",
  });
  // Viby looked at OBS on workspace 2 before asking, without switching, and the planner got the
  // picture with the request: one planning call.
  expect(fs.readFileSync(looks, "utf8").trim().split("\n")[0]).toMatch(/^-T 18000020 /);
  expect(app.standin("claude").calls().filter((call) => call.mode === "plan").map((call) => call.images)).toEqual([1]);
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Checked OBS 33.0.3"), { what: "the look on the answer" });

  sent.length = 0;
  workspace = "3";
  await app.type("Workspace 4, press F8 to mute the audio.");
  await app.key("Enter");
  // The game in front showed its mute icon, and Viby says something changed: not that it's muted.
  await app.waitFor(async () => (await app.text(".viby-view")).includes("Pressed F8 in Mistrunner Jam Edition. Something in it changed on screen."), {
    what: "the reply naming the game and what Viby saw",
    timeoutMs: 20_000,
  });
  // Pictures around the key were piped to Viby, never saved.
  expect(fs.readFileSync(looks, "utf8")).toContain("-T 18000040 -t ppm -");
  expect(sent[0]).toContain('workspace = "4"');
  expect(sent.slice(1)).toEqual(keyStates("0x40", "F8"));
  // The planner wasn't asked: one planning call, for the OBS request.
  expect(app.standin("claude").calls().filter((call) => call.mode === "plan")).toHaveLength(1);

  // No key went any other way.
  expect(fs.existsSync(fallbacks) ? fs.readFileSync(fallbacks, "utf8") : "").toBe("");
  expect(app.pageErrors).toEqual([]);
});
