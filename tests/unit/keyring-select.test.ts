import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { choosePasswordStore, chromiumPicksKeyring, hasSealedSecrets, hasSessionBus, parseLocked, secretServiceState } from "../../electron/keyring-select.js";

const hyprland = { XDG_CURRENT_DESKTOP: "Hyprland", DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" };
const choose = (over: Partial<Parameters<typeof choosePasswordStore>[0]>) =>
  choosePasswordStore({ platform: "linux", env: hyprland, argv: ["electron", "."], hasSealedSecrets: false, probe: () => "unlocked", ...over });

describe("which password store safeStorage starts with", () => {
  it("reads the keyring's lock state as gdbus and busctl print it", () => {
    // Both captured on this machine and in a private session with a locked gnome-keyring.
    expect(parseLocked("(<false>,)\n")).toBe(false);
    expect(parseLocked("(<true>,)\n")).toBe(true);
    expect(parseLocked("b false\n")).toBe(false);
    expect(parseLocked("b true\n")).toBe(true);
    expect(parseLocked("")).toBeNull();
    expect(parseLocked("Error: GDBus.Error:org.freedesktop.DBus.Error.ServiceUnknown: The name is not activatable")).toBeNull();
  });

  it("asks the session bus through a system tool, and takes any failure for no keyring", () => {
    const calls: string[] = [];
    const exec = (out: string) => (file: string, args: readonly string[]) => {
      calls.push(`${file} ${args.join(" ")}`);
      return out;
    };
    const gdbus = (name: string) => (name === "gdbus" ? "/usr/bin/gdbus" : null);
    expect(secretServiceState(gdbus, exec("(<false>,)\n"))).toBe("unlocked");
    expect(secretServiceState(gdbus, exec("(<true>,)\n"))).toBe("locked");
    expect(calls[0]).toBe(
      "/usr/bin/gdbus call --session --dest org.freedesktop.secrets --object-path /org/freedesktop/secrets/aliases/default --method org.freedesktop.DBus.Properties.Get org.freedesktop.Secret.Collection Locked",
    );
    expect(secretServiceState((name) => (name === "busctl" ? "/usr/bin/busctl" : null), exec("b false\n"))).toBe("unlocked");
    expect(calls.at(-1)).toContain("/usr/bin/busctl --user get-property org.freedesktop.secrets");
    // No default keyring, no service, the call timing out, or no tool to ask with.
    expect(
      secretServiceState(gdbus, () => {
        throw new Error("Object does not exist at path");
      }),
    ).toBe("none");
    expect(secretServiceState(() => null, exec("(<false>,)"))).toBe("none");
  });

  it("knows the desktops where Chromium picks a keyring by itself", () => {
    for (const desktop of ["GNOME", "ubuntu:GNOME", "KDE", "X-Cinnamon", "XFCE", "Pantheon", "Unity", "Deepin", "UKUI"]) {
      expect(chromiumPicksKeyring({ XDG_CURRENT_DESKTOP: desktop })).toBe(true);
    }
    for (const desktop of ["Hyprland", "sway", "niri", "river", "i3", "LXQt", "COSMIC", ""]) {
      expect(chromiumPicksKeyring({ XDG_CURRENT_DESKTOP: desktop })).toBe(false);
    }
    expect(chromiumPicksKeyring({ DESKTOP_SESSION: "gnome" })).toBe(true);
    expect(chromiumPicksKeyring({ XDG_CURRENT_DESKTOP: "Hyprland", DESKTOP_SESSION: "gnome" })).toBe(false);
    expect(chromiumPicksKeyring({ KDE_FULL_SESSION: "true" })).toBe(true);
  });

  it("asks for libsecret by name on Hyprland when a keyring is there and unlocked", () => {
    expect(choose({})).toEqual({ store: "gnome-libsecret", found: "unlocked" });
    expect(choose({ env: { ...hyprland, XDG_CURRENT_DESKTOP: "sway" } })).toEqual({ store: "gnome-libsecret", found: "unlocked" });
  });

  it("asks nothing when there is no session bus to ask (a test runner, a bare console)", () => {
    let asked = 0;
    const probe = () => {
      asked += 1;
      return "unlocked" as const;
    };
    expect(choose({ env: { XDG_CURRENT_DESKTOP: "Hyprland" }, probe, busExists: () => false })).toEqual({ store: null, found: "none" });
    expect(choose({ env: {}, probe, busExists: () => false })).toEqual({ store: null, found: "none" });
    expect(asked).toBe(0);
    // The bus socket in the runtime folder counts when the address isn't in the environment.
    expect(hasSessionBus({ XDG_RUNTIME_DIR: "/run/user/1000" }, (file) => file === "/run/user/1000/bus")).toBe(true);
    expect(choose({ env: { XDG_CURRENT_DESKTOP: "Hyprland", XDG_RUNTIME_DIR: "/run/user/1000" }, probe, busExists: () => true })).toEqual({ store: "gnome-libsecret", found: "unlocked" });
  });

  it("leaves a locked keyring alone unless secrets were sealed with it before", () => {
    // Nothing sealed yet: starting must not wait on an unlock prompt.
    expect(choose({ probe: () => "locked" })).toEqual({ store: null, found: "locked" });
    // Sealed before: only the keyring can give them back, so it is asked (and asks to be unlocked).
    expect(choose({ probe: () => "locked", hasSealedSecrets: true })).toEqual({ store: "gnome-libsecret", found: "locked" });
    expect(choose({ probe: () => "none", hasSealedSecrets: true })).toEqual({ store: null, found: "none" });
  });

  it("keeps Chromium's own choice on GNOME and KDE, the person's on the command line, and does nothing off Linux", () => {
    let asked = 0;
    const probe = () => {
      asked += 1;
      return "unlocked" as const;
    };
    expect(choose({ env: { XDG_CURRENT_DESKTOP: "GNOME" }, probe })).toEqual({ store: null, found: "unknown" });
    expect(choose({ env: { XDG_CURRENT_DESKTOP: "KDE" }, probe })).toEqual({ store: null, found: "unknown" });
    expect(choose({ argv: ["electron", ".", "--password-store=basic"], probe })).toEqual({ store: null, found: "unknown" });
    expect(choose({ argv: ["electron", ".", "--password-store", "kwallet6"], probe })).toEqual({ store: null, found: "unknown" });
    expect(choose({ platform: "darwin", probe })).toEqual({ store: null, found: "unknown" });
    expect(asked).toBe(0);
  });

  it("sees whether anything was sealed before", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vf-sealed-"));
    try {
      expect(hasSealedSecrets(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, "keyring.json"), "{ not json");
      expect(hasSealedSecrets(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, "keyring.json"), JSON.stringify({ version: 1, secrets: {} }));
      expect(hasSealedSecrets(dir)).toBe(false);
      fs.writeFileSync(path.join(dir, "keyring.json"), JSON.stringify({ version: 1, secrets: { "companion.token": "djEx…" } }));
      expect(hasSealedSecrets(dir)).toBe(true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
