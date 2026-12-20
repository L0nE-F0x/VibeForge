// The PATH a scenario's VibeForge gets beside its stand-ins: the machine's own programs (git, bash,
// coreutils and the rest, which scenarios and their terminals use), but none that would reach past
// the scenario. Every coding CLI VibeForge knows is left out, so Settings → This computer, Viby and
// the engine list find only the stand-ins a scenario brings, on a laptop full of CLIs as on CI; so
// are the desktop's keyboard, pointer, window and screen tools, the microphone and speakers, the
// voice programs, the network beyond this machine and the person's own apps. Node is the one the
// tests run on; nothing comes from the person's home (where mise keeps Node, and npm puts CLIs).

import fs from "node:fs";
import path from "node:path";
import { seedEngines } from "../../src/core/engines.js";

/** Where the machine keeps its programs, in the order they are looked for. */
export const SYSTEM_DIRS = ["/usr/local/bin", "/usr/bin", "/bin"];

/** Programs a scenario never gets from the machine. One that needs one brings a stand-in. */
export const NOT_FROM_SYSTEM: ReadonlySet<string> = new Set([
  // Every coding CLI VibeForge can start (the seed list in src/core/engines.ts), and the Gemini CLI it used to.
  ...seedEngines().map((row) => row.bin),
  "gemini",
  // Local AI servers Settings → Local AI can start.
  "llama-server",
  "llama-cli",
  "ollama",
  "lms",
  // The desktop's keys, pointer, windows and screen.
  "hyprctl",
  "wtype",
  "ydotool",
  "ydotoold",
  "dotool",
  "dotoold",
  "xdotool",
  "wlrctl",
  "grim",
  "slurp",
  // The microphone, the speakers and the voice programs.
  "pw-record",
  "pw-cat",
  "pw-play",
  "parecord",
  "paplay",
  "arecord",
  "aplay",
  "piper",
  // The network beyond this machine, and the person's own apps and notifications.
  "tailscale",
  "wayvnc",
  "syncthing",
  "xdg-open",
  "notify-send",
]);

/** Families of programs left out by name: whisper.cpp's, sherpa-onnx's and llama.cpp's. */
const NOT_FROM_SYSTEM_PREFIXES = ["whisper-", "sherpa-onnx", "llama-"];

export function fromSystem(name: string): boolean {
  return !NOT_FROM_SYSTEM.has(name) && !NOT_FROM_SYSTEM_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Fill `folder` with links to the machine's programs that {@link fromSystem} allows, the first of
 * each name in `dirs`, and `node` pointing at the Node running the tests. Returns the folder, to go
 * on the app's PATH after its stand-ins.
 */
export function systemBin(folder: string, { dirs = SYSTEM_DIRS, node = process.execPath }: { dirs?: string[]; node?: string } = {}): string {
  fs.mkdirSync(folder, { recursive: true });
  const linked = new Set(["node"]);
  fs.symlinkSync(node, path.join(folder, "node"));
  const read = new Set<string>();
  for (const dir of dirs) {
    let names: string[];
    try {
      // /bin is /usr/bin on most systems now: each real folder once.
      const real = fs.realpathSync(dir);
      if (read.has(real)) continue;
      read.add(real);
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (linked.has(name) || !fromSystem(name)) continue;
      linked.add(name);
      fs.symlinkSync(path.join(dir, name), path.join(folder, name));
    }
  }
  return folder;
}

/**
 * Every way a key, a click or a look could leave the app on a desktop session: given to a scenario
 * that plays one (Hyprland, Wayland or X11 in its env) as stand-ins that fail and write their call
 * down, so a step it didn't expect fails instead of reaching the screen of whoever runs it.
 * python3 is among them: with /dev/uinput writable it presses real keys. The scenario's own
 * `programs` take their place.
 */
export const SESSION_TRIPWIRES = ["python3", "hyprctl", "wtype", "ydotool", "dotool", "xdotool", "wlrctl", "grim"];
