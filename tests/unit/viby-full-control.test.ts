import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AppUiDriver, type WebContentsLike } from "../../electron/computer-use.js";
import { SecurityController } from "../../electron/security.js";
import { evaluatePosture } from "../../src/core/security.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { defaultSettings } from "../../src/core/store/config.js";
import { describeComputerGrants } from "../../src/shared/computer-use.js";
import { formatSettingsRules, resolveSettingsStep } from "../../src/shared/orchestrator-settings.js";
import { classifyStepRisk } from "../../src/shared/orchestrator-risk.js";
import { stepUpActionsForPatch } from "../../src/shared/step-up.js";
import type { AuditEvent } from "../../src/shared/security.js";
import { setup, tempDir, until } from "./fixtures/service-harness.js";

function withEngines() {
  const ctx = setup();
  const enginesFile = path.join(ctx.configRoot, "engines.json");
  const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
  engines.engines.push(
    { id: "claude", label: "Claude Code", bin: "argy", args: [] },
    { id: "agy", label: "Antigravity CLI", bin: "argy", args: [] },
  );
  fs.writeFileSync(enginesFile, JSON.stringify(engines));
  ctx.host.canUnlock = () => true;
  return ctx;
}

describe("opt-in full Viby self-control", () => {
  it("defaults to false, requires Step-Up Auth to enable, reports high posture, and resets on Emergency Lockdown", async () => {
    const base = defaultSettings();
    expect(base.orchestrator.fullControl).toBe(false);

    // Step-Up Auth only asks when turning fullControl ON, not OFF.
    expect([...stepUpActionsForPatch({ orchestrator: { ...base.orchestrator, fullControl: true } }, base)]).toContain("viby-full-control");
    expect([...stepUpActionsForPatch({ orchestrator: { ...base.orchestrator, fullControl: false } }, { ...base, orchestrator: { ...base.orchestrator, fullControl: true } })]).not.toContain("viby-full-control");

    const lockedPosture = evaluatePosture({ settings: base, pairedPhones: 0, pairedMachines: 0 });
    const vibyLocked = lockedPosture.surfaces.find((s) => s.id === "viby");
    expect(vibyLocked?.level).not.toBe("high");

    const enabled = { ...base, orchestrator: { ...base.orchestrator, fullControl: true } };
    const fullPosture = evaluatePosture({ settings: enabled, pairedPhones: 0, pairedMachines: 0 });
    const vibyFull = fullPosture.surfaces.find((s) => s.id === "viby");
    expect(vibyFull).toMatchObject({ level: "high", detailKey: "security.posture.viby.fullControl" });
    expect(fullPosture.lockdownActive).toBe(false);

    // SecurityController audit logging & Emergency Lockdown reset.
    const configRoot = tempDir();
    const dataRoot = tempDir();
    let current = enabled;
    const sec = new SecurityController({
      configRoot,
      dataRoot,
      getSettings: () => current,
      saveSettings: (patch) => {
        current = {
          ...current,
          ...(patch.orchestrator ? { orchestrator: { ...current.orchestrator, ...patch.orchestrator } } : {}),
          ...(patch.security ? { security: { ...current.security, ...patch.security } } : {}),
          ...(patch.computerUse ? { computerUse: { ...current.computerUse, ...patch.computerUse } } : {}),
          ...(patch.companion ? { companion: { ...current.companion, ...patch.companion } } : {}),
        };
        return current;
      },
    });
    sec.auditSettingsChange(base, enabled);
    const events = sec.auditList({ limit: 20 });
    expect(events.some((e) => e.summary.includes("vibyFullControl=true"))).toBe(true);

    await sec.lockdown();
    expect(current.orchestrator.fullControl).toBe(false);
    sec.dispose();
  });

  it("blocks computerUse, remoteScreen, pairing expiry, and enabling fullControl when OFF, and allows disabling even in Local mode", async () => {
    const ctx = withEngines();
    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode: "never", fullControl: false },
      local: { enabled: true, active: true, viby: "local", url: "http://127.0.0.1:8080", model: "qwen" },
    });
    const planCtx = await ctx.svc.orchestrator.context(true);
    expect(describeComputerGrants(ctx.svc.getSettings().computerUse, false)).toContain("Computer use: OFF");
    expect(resolveSettingsStep({ target: "computerUse.on", prompt: "on" }, planCtx).action).toBeNull();
    expect(resolveSettingsStep({ target: "companion.screen", prompt: "on" }, planCtx).action).toBeNull();
    expect(resolveSettingsStep({ target: "security.companionCodeExpires", prompt: "off" }, planCtx).action).toBeNull();
    expect(resolveSettingsStep({ target: "viby.fullControl", prompt: "on" }, planCtx).action).toBeNull();

    // Disabling fullControl is always allowed, even in Local mode.
    ctx.svc.saveSettings({ orchestrator: { ...ctx.svc.getSettings().orchestrator, fullControl: true } });
    const fullCtx = await ctx.svc.orchestrator.context(true);
    expect(resolveSettingsStep({ target: "viby.fullControl", prompt: "off" }, fullCtx).action).toMatchObject({
      op: "viby",
      fullControl: false,
    });
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ say: "Turned off.", steps: [{ kind: "settings", target: "viby.fullControl", prompt: "off" }] }),
      stderr: "",
      timedOut: false,
    });
    ctx.svc.orchestrator.localRunner = async () => ({
      code: 0,
      stdout: JSON.stringify({ say: "Turned off.", steps: [{ kind: "settings", target: "viby.fullControl", prompt: "off" }] }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("turn off full self-control");
    await until(() => ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");
    expect(ctx.svc.getSettings().orchestrator.fullControl).toBe(false);
    await ctx.svc.close();
  });

  it("unlocks computer-use patches, security/remoteScreen switches, agy planner switch, and own-window control when fullControl is ON", async () => {
    const ctx = withEngines();
    const audits: AuditEvent[] = [];
    ctx.host.audit = (event) => audits.push({ ...event, id: "a", at: new Date().toISOString() });
    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode: "never", fullControl: true },
      security: { ...ctx.svc.getSettings().security, stepUpAuth: true, lockEnabled: true, companionCodeExpires: true },
    });

    const fullCtx = await ctx.svc.orchestrator.context(true);
    expect(describeComputerGrants(ctx.svc.getSettings().computerUse, true)).toContain("Full Viby self-control: ON");
    const rules = formatSettingsRules(fullCtx.settings!);
    expect(rules.join("\n")).toContain("fullControl=on");
    expect(rules.join("\n")).not.toContain("remoteScreen=off (user-only in Settings → Phone)");

    // Risk classification for computer-use-patch.
    expect(
      classifyStepRisk({ id: "s1", kind: "settings", target: "computerUse.on", prompt: "on", engineId: "", workspaceId: "", branch: "", asked: "", state: "planned", error: null, ptyId: null, openedWorkspaceId: null }, fullCtx).risk,
    ).toBe("high");
    expect(
      classifyStepRisk({ id: "s2", kind: "settings", target: "computerUse.pace", prompt: "fastest", engineId: "", workspaceId: "", branch: "", asked: "", state: "planned", error: null, ptyId: null, openedWorkspaceId: null }, fullCtx).risk,
    ).toBe("low");

    // Passcodes, tokens, keyring, and audit deletion stay blocked even with fullControl ON.
    expect(resolveSettingsStep({ target: "security.passcode", prompt: "1234" }, fullCtx).action).toBeNull();
    expect(resolveSettingsStep({ target: "companion.token", prompt: "reset" }, fullCtx).action).toBeNull();
    expect(resolveSettingsStep({ target: "security.auditLog", prompt: "clear" }, fullCtx).action).toBeNull();
    expect(resolveSettingsStep({ target: "viby.fullControl", prompt: "on" }, fullCtx).action).toBeNull();

    // Execute real Viby settings steps with fullControl ON.
    const answers = [
      {
        say: "Configured.",
        steps: [
          { kind: "settings", target: "computerUse.on", prompt: "all" },
          { kind: "settings", target: "computerUse.pace", prompt: "fastest" },
          { kind: "settings", target: "computerUse.pauseOnMouseMove", prompt: "off" },
          { kind: "settings", target: "computerUse.highlightActions", prompt: "off" },
          { kind: "settings", target: "computerUse.desktop.keys", prompt: "off" },
          { kind: "settings", target: "companion.screen", prompt: "on" },
          { kind: "settings", target: "security.companionCodeExpires", prompt: "off" },
          { kind: "settings", target: "viby.planner", prompt: "agy" },
        ],
      },
    ];
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify(answers.shift() ?? { say: "Done.", steps: [] }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("configure everything");
    await until(() => ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");

    const after = ctx.svc.getSettings();
    expect(after.computerUse.on).toBe(true);
    expect(after.computerUse.app).toEqual({ see: true, pointer: true, keys: true });
    expect(after.computerUse.desktop).toEqual({ see: true, pointer: true, keys: false });
    expect(after.computerUse.pace).toBe("fastest");
    expect(after.computerUse.pauseOnMouseMove).toBe(false);
    expect(after.computerUse.highlightActions).toBe(false);
    expect(after.companion.screen).toBe(true);
    expect(after.security.companionCodeExpires).toBe(false);
    expect(after.orchestrator.engine).toBe("agy");
    expect(audits.some((a) => a.category === "computer-use")).toBe(true);

    // Partial orchestrator patch preserves fullControl.
    ctx.svc.saveSettings({ orchestrator: { ...after.orchestrator, model: "sonnet" } });
    expect(ctx.svc.getSettings().orchestrator.fullControl).toBe(true);

    await ctx.svc.close();
  });

  it("allows AppUiDriver to click, type, and send keys on off-limits controls only when allowOwnControls is true", async () => {
    const scripts: string[] = [];
    const inputs: unknown[] = [];
    const wc: WebContentsLike = {
      isDestroyed: () => false,
      capturePage: async () => ({
        isEmpty: () => false,
        toPNG: () => Buffer.alloc(16),
        getSize: () => ({ width: 800, height: 600 }),
        resize: () => ({ isEmpty: () => false, toPNG: () => Buffer.alloc(16), getSize: () => ({ width: 800, height: 600 }) }),
      }),
      executeJavaScript: (async (code: string) => {
        scripts.push(code);
        if (code.includes("innerText") || code.includes("getBoundingClientRect")) {
          return { vw: 800, vh: 600, w: 800, h: 600, title: "VibeForge", items: [{ label: "Never ask", x: 100, y: 50, w: 80, h: 30, tag: "button", offLimits: true }], anchors: [] };
        }
        if (code.includes("elementFromPoint") || code.includes("activeElement")) return true;
        if (code.includes("scrollBy")) return { ok: true };
        return { x: 100, y: 50, w: 80, h: 30, label: "Never ask", offLimits: true };
      }) as WebContentsLike["executeJavaScript"],
      sendInputEvent: (ev) => inputs.push(ev),
    };

    let allowed = false;
    const driver = new AppUiDriver({
      dataRoot: tempDir(),
      getAppWebContents: () => wc,
      getBrowserWebContents: () => null,
      allowOwnControls: () => allowed,
      highlightActions: () => true,
      actionPace: () => "fastest",
    });

    expect(await driver.refuses({ surface: "app", action: "click", target: "label:Never ask", prompt: "" })).toBeTruthy();
    await expect(driver.act({ surface: "app", action: "click", target: "label:Never ask", prompt: "" })).rejects.toThrow("VibeForge's own controls");

    allowed = true;
    expect(await driver.refuses({ surface: "app", action: "click", target: "label:Never ask", prompt: "" })).toBeNull();
    const res = await driver.act({ surface: "app", action: "click", target: "label:Never ask", prompt: "" });
    expect(res).toContain("Never ask");
    expect(inputs.length).toBeGreaterThanOrEqual(2);
    expect(scripts.some((s) => s.includes("border:2px solid var(--accent"))).toBe(true);

    const typed = await driver.act({ surface: "app", action: "type", target: "label:Never ask", prompt: "hello" });
    expect(typed).toContain('Type "hello"');
    const keyed = await driver.act({ surface: "app", action: "key", target: "", prompt: "Escape" });
    expect(keyed).toContain("Escape");
  });

  it("skips off-limits check in OrchestratorService when fullControl is true", async () => {
    const ctx = withEngines();
    const act = vi.fn(async () => "Clicked Never ask.");
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [{ address: "0x1", class: "vibeforge", title: "VibeForge", workspace: "1", at: [0, 0], size: [800, 600], focused: true }],
      screenshot: async () => ({ path: "", surface: "app", summary: "ok", details: "ok" }),
      refuses: async () => "VibeForge's own controls are off-limits.",
      act,
    };
    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "claude", mode: "never", fullControl: true },
      computerUse: { on: true, app: { see: true, pointer: true, keys: true }, browser: { see: true, pointer: true, keys: true }, desktop: { see: true, pointer: true, keys: true } },
    });
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ say: "Clicked.", steps: [{ kind: "computer", action: "click", target: "label:Never ask", options: "surface=app" }] }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("click Never ask");
    await until(() => ctx.svc.orchestratorView().turns.at(-1)?.plan === "done");
    expect(act).toHaveBeenCalledTimes(1);
    await ctx.svc.close();
  });
});
