import { spawn } from "node:child_process";
import fs from "node:fs";
import { installHintFor } from "../src/core/computer-use.js";
import { whichBin } from "../src/core/engines.js";
import type { Engine } from "../src/core/types.js";
import {
  type ComputerFacts,
  type ComputerItem,
  type ComputerUseReadiness,
  type ComputerUseToolStatus,
  type PackageManager,
  desktopName,
  packageManagerOf,
  parseVersion,
} from "../src/shared/computer.js";

// Settings → This computer: looks for each part VibeForge depends on, when the card asks (never in
// the background). A version comes from the program's own --version, cut off after a few seconds.

/** What the rest of the main process already knows. */
export interface ComputerInputs {
  engines: Engine[];
  voice: { server: string | null; cli: string | null; sherpa?: string | null; piper: string | null; recorder: string | null };
  trayHost: boolean;
  syncthing: { path: string; version: string };
  env?: NodeJS.ProcessEnv;
  /** Runs `bin args` and gives back what it printed; a test hands in its own. */
  run?: (bin: string, args: string[]) => Promise<string>;
  /** Checks whether `/dev/uinput` is read/write accessible; tests can override. */
  uinputWritable?: () => boolean;
}

const VERSION_MS = 3000;
/** What a probe keeps of its output: a version is in the first lines. */
const OUTPUT_MAX = 64 * 1024;

/**
 * Runs `bin args` and gives back what it printed, within `timeoutMs`. The program leads a process
 * group of its own, and the whole group is killed at the time limit: a CLI whose `--version`
 * starts a helper that hangs (and holds the output open) no longer keeps the probe, or itself,
 * running after it.
 */
export function runFor(bin: string, args: string[], timeoutMs = VERSION_MS): Promise<string> {
  return new Promise((resolve) => {
    const out = { stdout: "", stderr: "" };
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(`${out.stdout}\n${out.stderr}`);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } });
    } catch {
      resolve("");
      return;
    }
    const keep = (stream: "stdout" | "stderr") => (data: Buffer) => {
      if (out[stream].length < OUTPUT_MAX) out[stream] = (out[stream] + data.toString("utf8")).slice(0, OUTPUT_MAX);
    };
    child.stdout?.on("data", keep("stdout"));
    child.stderr?.on("data", keep("stderr"));
    child.once("error", finish);
    child.once("close", finish);
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      finish();
    }, timeoutMs);
  });
}

function defaultUinputWritable(): boolean {
  try {
    fs.accessSync("/dev/uinput", fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function probeComputerUseReadiness(
  which: (bin: string) => string | null,
  env: NodeJS.ProcessEnv,
  pkgMgr: PackageManager | null,
  uinputWritable: () => boolean = defaultUinputWritable,
): ComputerUseReadiness {
  const session: ComputerUseReadiness["session"] = env.HYPRLAND_INSTANCE_SIGNATURE
    ? "hyprland"
    : env.WAYLAND_DISPLAY
      ? "wayland"
      : env.DISPLAY
        ? "x11"
        : "other";
  const status = (id: ComputerUseToolStatus["id"], tool: string | null, missingPackages: string[]): ComputerUseToolStatus => ({
    id,
    ready: Boolean(tool),
    tool,
    missingPackages: tool ? [] : missingPackages,
    installHint: tool || !missingPackages.length ? null : installHintFor(missingPackages, pkgMgr) || null,
  });

  const tess = which("tesseract") ? "tesseract" : null;
  if (session === "hyprland" || session === "wayland") {
    const grim = which("grim") ? "grim" : null;
    const hasHypr = Boolean(which("hyprctl"));
    const uinput = which("python3") && uinputWritable() ? "/dev/uinput" : null;
    const ydo = which("ydotool") ? "ydotool" : null;
    const dotool = which("dotool") ? "dotool" : null;
    const wlrctl = which("wlrctl") ? "wlrctl" : null;
    const wtype = which("wtype") ? "wtype" : null;
    const pointer = session === "hyprland" ? (hasHypr ? (uinput ?? ydo ?? dotool) : null) : (ydo ?? dotool ?? wlrctl ?? uinput);
    const keyboard = wtype ?? ydo ?? dotool ?? (session === "wayland" ? wlrctl : null);
    return {
      session,
      tools: [
        status("screen", grim, ["grim"]),
        status("ocr", tess, ["tesseract", "tesseract-data-eng"]),
        status("pointer", pointer, ["ydotool"]),
        status("keyboard", keyboard, ["wtype"]),
      ],
    };
  }
  if (session === "x11") {
    const screen = which("import") ? "import" : which("scrot") ? "scrot" : null;
    const xdo = which("xdotool") ? "xdotool" : null;
    return {
      session,
      tools: [
        status("screen", screen, ["imagemagick"]),
        status("ocr", tess, ["tesseract", "tesseract-data-eng"]),
        status("pointer", xdo, ["xdotool"]),
        status("keyboard", xdo, ["xdotool"]),
      ],
    };
  }
  return {
    session,
    tools: [status("screen", null, []), status("ocr", tess, ["tesseract", "tesseract-data-eng"]), status("pointer", null, []), status("keyboard", null, [])],
  };
}

export async function probeComputer(inputs: ComputerInputs): Promise<ComputerFacts> {
  const env = inputs.env ?? process.env;
  const run = inputs.run ?? runFor;
  const which = (bin: string) => whichBin(bin, env.PATH ?? "");
  const versionOf = async (path: string | null, args = ["--version"]) => (path ? parseVersion(await run(path, args)) : null);
  const item = async (id: string, name: string, path: string | null, args?: string[]): Promise<ComputerItem> => ({ id, name, found: Boolean(path), version: await versionOf(path, args), path });

  const clis = Promise.all(inputs.engines.filter((engine) => engine.available).map((engine) => item(`cli:${engine.id}`, engine.label, engine.path)));
  const node = env.VIBEFORGE_NODE || which("node");
  const speech = inputs.voice.server ?? inputs.voice.cli ?? inputs.voice.sherpa ?? null;
  const pipewire = which("pw-record") ?? (inputs.voice.recorder === "pw-record" ? "pw-record" : null);
  const syncthing = fs.existsSync(inputs.syncthing.path) ? inputs.syncthing.path : null;
  const desktop = desktopName(env);
  const packageManager = packageManagerOf((bin) => Boolean(which(bin)));
  const parts = Promise.all([
    item("git", "git", which("git")),
    item("node", "Node", node),
    // whisper.cpp and sherpa-onnx print no version they can be asked for without loading a model.
    Promise.resolve({ id: "speech", name: speech && speech === inputs.voice.sherpa ? "sherpa-onnx" : "whisper.cpp", found: Boolean(speech), version: null, path: speech }),
    Promise.resolve({ id: "piper", name: "Piper", found: Boolean(inputs.voice.piper), version: null, path: inputs.voice.piper }),
    Promise.resolve({ id: "pipewire", name: "PipeWire", found: Boolean(pipewire), version: null, path: pipewire }),
    item("tailscale", "Tailscale", which("tailscale"), ["version"]),
    Promise.resolve({ id: "syncthing", name: "Syncthing", found: Boolean(syncthing), version: syncthing ? inputs.syncthing.version || null : null, path: syncthing }),
    Promise.resolve({ id: "tray", name: "Tray host", found: inputs.trayHost, version: null, path: null }),
    Promise.resolve({ id: "desktop", name: desktop ?? "Desktop", found: Boolean(desktop), version: null, path: null }),
  ]);
  const computerUse = probeComputerUseReadiness(which, env, packageManager, inputs.uinputWritable);
  return { clis: await clis, parts: await parts, packageManager, checkedAt: new Date().toISOString(), computerUse };
}
