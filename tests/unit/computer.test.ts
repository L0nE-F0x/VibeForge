import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { probeComputer, probeComputerUseReadiness, runFor } from "../../electron/computer.js";
import type { Engine } from "../../src/core/types.js";
import { COMPUTER_PARTS, computerText, desktopName, installLine, packageManagerOf, parseVersion } from "../../src/shared/computer.js";
import { de } from "../../src/ui/i18n/de.js";
import { en } from "../../src/ui/i18n/en.js";
import { es } from "../../src/ui/i18n/es.js";
import { fr } from "../../src/ui/i18n/fr.js";
import { ja } from "../../src/ui/i18n/ja.js";
import { pt } from "../../src/ui/i18n/pt.js";
import { zh } from "../../src/ui/i18n/zh.js";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A folder of empty executables, standing in for what is installed. */
function binDir(names: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-computer-"));
  made.push(dir);
  for (const name of names) fs.writeFileSync(path.join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
  return dir;
}

describe("This computer", () => {
  it("reads the first version number a program prints", () => {
    expect(parseVersion("git version 2.47.1\n")).toBe("2.47.1");
    expect(parseVersion("v26.13.1")).toBe("26.13.1");
    expect(parseVersion("2.1.4 (Claude Code)")).toBe("2.1.4");
    expect(parseVersion("1.94.2\n  tailscale commit: abc")).toBe("1.94.2");
    expect(parseVersion("codex-cli 0.63.0-alpha.1")).toBe("0.63.0-alpha.1");
    expect(parseVersion("no version here")).toBeNull();
  });

  it("names the desktop from the session", () => {
    expect(desktopName({ HYPRLAND_INSTANCE_SIGNATURE: "x", XDG_CURRENT_DESKTOP: "Hyprland" })).toBe("Hyprland");
    expect(desktopName({ XDG_CURRENT_DESKTOP: "ubuntu:GNOME" })).toBe("ubuntu");
    expect(desktopName({ XDG_SESSION_DESKTOP: "KDE" })).toBe("KDE");
    expect(desktopName({})).toBeNull();
  });

  it("finds the package manager the way the installer does", () => {
    expect(packageManagerOf((bin) => bin === "pacman" || bin === "apt-get")).toBe("pacman");
    expect(packageManagerOf((bin) => bin === "apt-get")).toBe("apt");
    expect(packageManagerOf((bin) => bin === "dnf")).toBe("dnf");
    expect(packageManagerOf((bin) => bin === "zypper")).toBe("zypper");
    expect(packageManagerOf(() => false)).toBeNull();
  });

  it("offers an install line only where there is one", () => {
    expect(installLine("git", "apt")).toBe("sudo apt-get install -y git");
    expect(installLine("git", "dnf")).toBe("sudo dnf install -y git");
    expect(installLine("git", "zypper")).toBe("sudo zypper install -y git");
    expect(installLine("git", "pacman")).toBe("sudo pacman -S --needed git");
    expect(installLine("git", null)).toBeNull();
    expect(installLine("node", null)).toBe("mise use -g node@lts");
    expect(installLine("speech", "pacman")).toBe("sudo pacman -S whisper-cpp");
    expect(installLine("speech", "apt")).toBeNull();
    expect(installLine("piper", "dnf")).toBe("uv tool install piper-tts");
    expect(installLine("pipewire", "pacman")).toBe("sudo pacman -S --needed pipewire");
    expect(installLine("pipewire", "apt")).toBeNull();
    expect(installLine("tailscale", "pacman")).toBe("sudo pacman -S tailscale");
    expect(installLine("tailscale", "apt")).toBe("curl -fsSL https://tailscale.com/install.sh | sh");
    for (const part of ["syncthing", "tray", "desktop"] as const) expect(installLine(part, "pacman")).toBeNull();
  });

  it("says a missing Node stops nothing: the terminals and the vibeforge command run on Electron's own", () => {
    // The terminal host runs on Electron started as plain Node (hostRuntime in electron/supervisor.ts),
    // and scripts/vibeforge falls back to it, so only building VibeForge from source needs one.
    for (const [code, words] of Object.entries({ en, de, es, fr, pt, ja, zh })) {
      expect(words["first.computer.off.node"], code).toContain("Electron");
    }
  });

  it("looks for each part, asks each found program its version, and lists them for diagnostics", async () => {
    const bins = binDir(["git", "node", "pw-record", "pacman", "claude"]);
    const syncthing = path.join(bins, "syncthing-here");
    fs.writeFileSync(syncthing, "");
    const asked: string[] = [];
    const engines: Engine[] = [
      { id: "claude", label: "Claude Code", bin: "claude", args: [], available: true, path: path.join(bins, "claude") },
      { id: "codex", label: "Codex", bin: "codex", args: [], available: false, path: null },
    ];
    const facts = await probeComputer({
      engines,
      voice: { server: null, cli: null, sherpa: "/opt/sherpa/sherpa-onnx-offline", piper: null, recorder: "pw-record" },
      trayHost: false,
      syncthing: { path: syncthing, version: "v2.0.10" },
      env: { PATH: bins, XDG_CURRENT_DESKTOP: "GNOME" },
      run: async (bin, args) => {
        asked.push(`${path.basename(bin)} ${args.join(" ")}`);
        return path.basename(bin) === "git" ? "git version 2.47.1" : path.basename(bin) === "claude" ? "2.1.4 (Claude Code)" : "v26.13.1";
      },
    });
    expect(facts.packageManager).toBe("pacman");
    expect(facts.clis).toEqual([{ id: "cli:claude", name: "Claude Code", found: true, version: "2.1.4", path: path.join(bins, "claude") }]);
    expect(facts.parts.map((item) => item.id)).toEqual([...COMPUTER_PARTS]);
    const part = (id: string) => facts.parts.find((item) => item.id === id)!;
    expect(part("git")).toMatchObject({ found: true, version: "2.47.1" });
    expect(part("node")).toMatchObject({ found: true, version: "26.13.1" });
    expect(part("speech")).toMatchObject({ found: true, name: "sherpa-onnx" });
    expect(part("piper").found).toBe(false);
    expect(part("pipewire").found).toBe(true);
    expect(part("tailscale").found).toBe(false);
    expect(part("syncthing")).toMatchObject({ found: true, version: "v2.0.10" });
    expect(part("tray").found).toBe(false);
    expect(part("desktop")).toMatchObject({ found: true, name: "GNOME" });
    // Only programs that are here are run, and none twice.
    expect(asked.sort()).toEqual(["claude --version", "git --version", "node --version"]);

    const text = computerText(facts).join("\n");
    expect(text).toContain("This computer (package manager: pacman):");
    expect(text).toContain("  Claude Code: 2.1.4 · ");
    expect(text).toContain("  Piper: not found");
    expect(text).toContain("  Tray host: not found");
    expect(computerText({ ...facts, clis: [], packageManager: null }).slice(0, 2)).toEqual(["This computer (package manager: unknown):", "  No coding CLI on PATH"]);
  });

  it("prefers whisper.cpp when both speech engines are here, and says when a version can't be read", async () => {
    const bins = binDir(["tailscale"]);
    const facts = await probeComputer({
      engines: [],
      voice: { server: "/usr/bin/whisper-server", cli: null, sherpa: "/opt/sherpa", piper: "/home/me/.local/bin/piper", recorder: null },
      trayHost: true,
      syncthing: { path: path.join(bins, "nothing-here"), version: "v2.0.10" },
      env: { PATH: bins, VIBEFORGE_NODE: "/opt/node/bin/node", HYPRLAND_INSTANCE_SIGNATURE: "abc" },
      run: async () => "",
    });
    const part = (id: string) => facts.parts.find((item) => item.id === id)!;
    expect(part("speech")).toMatchObject({ found: true, name: "whisper.cpp", path: "/usr/bin/whisper-server" });
    expect(part("node")).toMatchObject({ found: true, path: "/opt/node/bin/node", version: null });
    expect(part("tailscale")).toMatchObject({ found: true, version: null });
    expect(part("syncthing")).toMatchObject({ found: false, version: null });
    expect(part("tray").found).toBe(true);
    expect(part("desktop").name).toBe("Hyprland");
    expect(facts.packageManager).toBeNull();
    expect(facts.computerUse?.session).toBe("hyprland");
  });

  it("probes Computer Use tool readiness across Hyprland, generic Wayland, X11, and unsupported sessions", () => {
    const mkWhich = (names: string[]) => (bin: string) => (names.includes(bin) ? `/usr/bin/${bin}` : null);
    const hyprReady = probeComputerUseReadiness(
      mkWhich(["grim", "tesseract", "hyprctl", "python3", "wtype"]),
      { HYPRLAND_INSTANCE_SIGNATURE: "sig", WAYLAND_DISPLAY: "wayland-1" },
      "pacman",
      () => true,
    );
    expect(hyprReady.session).toBe("hyprland");
    expect(hyprReady.tools.map((t) => [t.id, t.ready, t.tool])).toEqual([
      ["screen", true, "grim"],
      ["ocr", true, "tesseract"],
      ["pointer", true, "/dev/uinput"],
      ["keyboard", true, "wtype"],
    ]);

    const hyprMissing = probeComputerUseReadiness(
      mkWhich(["hyprctl"]),
      { HYPRLAND_INSTANCE_SIGNATURE: "sig", WAYLAND_DISPLAY: "wayland-1" },
      "pacman",
      () => false,
    );
    expect(hyprMissing.tools.every((t) => !t.ready)).toBe(true);
    expect(hyprMissing.tools.find((t) => t.id === "screen")?.installHint).toContain("sudo pacman -S grim");
    expect(hyprMissing.tools.find((t) => t.id === "ocr")?.missingPackages).toEqual(["tesseract", "tesseract-data-eng"]);

    const wayland = probeComputerUseReadiness(mkWhich(["grim", "wlrctl"]), { WAYLAND_DISPLAY: "wayland-0" }, "apt", () => false);
    expect(wayland.session).toBe("wayland");
    expect(wayland.tools.find((t) => t.id === "pointer")).toMatchObject({ ready: true, tool: "wlrctl" });
    expect(wayland.tools.find((t) => t.id === "keyboard")).toMatchObject({ ready: true, tool: "wlrctl" });

    const x11 = probeComputerUseReadiness(mkWhich(["scrot", "xdotool", "tesseract"]), { DISPLAY: ":0" }, "pacman");
    expect(x11.session).toBe("x11");
    expect(x11.tools.map((t) => [t.id, t.ready, t.tool])).toEqual([
      ["screen", true, "scrot"],
      ["ocr", true, "tesseract"],
      ["pointer", true, "xdotool"],
      ["keyboard", true, "xdotool"],
    ]);

    const other = probeComputerUseReadiness(mkWhich([]), {}, null);
    expect(other.session).toBe("other");
    expect(other.tools.every((t) => !t.ready)).toBe(true);

    // Exercise default /dev/uinput probe when python3 is present
    const defaultProbe = probeComputerUseReadiness(mkWhich(["hyprctl", "python3"]), { HYPRLAND_INSTANCE_SIGNATURE: "sig" }, "pacman");
    expect(defaultProbe.session).toBe("hyprland");
    expect(defaultProbe.tools.find((t) => t.id === "pointer")).toBeDefined();

    // Ensure computerText formats facts both with and without computerUse readiness (keeping shared/computer.ts 100% covered)
    const diag = computerText({ clis: [], parts: [], packageManager: "pacman", checkedAt: "2026-01-01T00:00:00Z", computerUse: hyprReady }).join("\n");
    expect(diag).toContain("Computer use (hyprland): screen=grim, ocr=tesseract, pointer=/dev/uinput, keyboard=wtype");
    const diagMissing = computerText({ clis: [], parts: [], packageManager: "pacman", checkedAt: "2026-01-01T00:00:00Z", computerUse: hyprMissing }).join("\n");
    expect(diagMissing).toContain("screen=missing");
    const diagNone = computerText({ clis: [], parts: [], packageManager: null, checkedAt: "2026-01-01T00:00:00Z" }).join("\n");
    expect(diagNone).not.toContain("Computer use");
  });
});

describe("asking a program its version", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("gives back what it printed on both streams", async () => {
    const said = await runFor("/bin/sh", ["-c", "echo 'tool 1.2.3'; echo warning >&2"]);
    expect(said).toBe("tool 1.2.3\n\nwarning\n");
    expect(await runFor(path.join(os.tmpdir(), "vf-no-such-program"), ["--version"])).toBe("\n");
  });

  it("ends at its time limit with whatever it started, even a helper holding its output open (L-29)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibeforge-version-"));
    const pidFile = path.join(dir, "helper");
    let helper = 0;
    try {
      const began = Date.now();
      // Prints its version, then starts a helper that hangs on to stdout, and hangs itself.
      const said = await runFor("/bin/sh", ["-c", `echo 'tool 9.8.7'; sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`], 400);
      expect(Date.now() - began).toBeLessThan(3000);
      expect(said).toContain("tool 9.8.7");
      helper = Number(fs.readFileSync(pidFile, "utf8"));
      for (const end = Date.now() + 3000; alive(helper) && Date.now() < end; ) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(alive(helper)).toBe(false);
    } finally {
      if (helper && alive(helper)) process.kill(helper, "SIGKILL");
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
