import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { requiredStepUpActions } from "../../src/core/security.js";
import type { BrainRun } from "../../src/core/service/orchestrator.js";
import { defaultSettings } from "../../src/core/store/config.js";
import type { SettingsPatch } from "../../src/shared/api.js";
import type { AuditEvent } from "../../src/shared/security.js";
import { classifyStepRisk } from "../../src/shared/orchestrator-risk.js";
import { resolveSettingsStep } from "../../src/shared/orchestrator-settings.js";
import { loosensSecurity, normalizeApprovalMode, stepUpActionsForPatch, TIGHT_WHEN_ON } from "../../src/shared/step-up.js";
import { setup as setupService } from "./fixtures/service-harness.js";

function locked() {
  const base = defaultSettings();
  base.security.lockEnabled = true;
  base.security.stepUpAuth = true;
  base.security.pauseRemoteWhenLocked = true;
  base.security.companionPauseWhenLocked = true;
  base.security.companionReadOnly = true;
  base.security.strictOffline = true;
  base.security.protectedPaths = ["~/.ssh", ".env*", "~/work/secrets"];
  return base;
}

const needs = (patch: SettingsPatch, current = locked()) => [...stepUpActionsForPatch(patch, current)].sort();

describe("what Step-Up Auth asks the passcode for", () => {
  it("asks before any lock trigger is turned off or the idle lock made longer", () => {
    for (const key of ["lockOnLaunch", "lockOnCloseToTray", "lockOnSystemLock"] as const) {
      expect(needs({ security: { [key]: false } })).toEqual(["loosen-security"]);
      expect(needs({ security: { [key]: true } })).toEqual([]);
    }
    // Default idle lock is 15 minutes.
    expect(needs({ security: { idleLockMinutes: 30 } })).toEqual(["loosen-security"]);
    expect(needs({ security: { idleLockMinutes: 0 } })).toEqual(["loosen-security"]);
    expect(needs({ security: { idleLockMinutes: 5 } })).toEqual([]);
    expect(needs({ security: { idleLockMinutes: 15 } })).toEqual([]);
    const off = locked();
    off.security.idleLockMinutes = 0;
    expect(needs({ security: { idleLockMinutes: 30 } }, off)).toEqual([]);
  });

  it("asks before a protection is turned off, and not when one is turned on", () => {
    for (const key of ["pauseRemoteWhenLocked", "companionPauseWhenLocked", "companionReadOnly", "strictOffline", "secretScrubbing"] as const) {
      expect(needs({ security: { [key]: false } })).toEqual(["loosen-security"]);
      expect(needs({ security: { [key]: true } })).toEqual([]);
    }
    // One more way in.
    expect(needs({ security: { systemAuthEnabled: true } })).toEqual(["loosen-security"]);
    expect(needs({ security: { systemAuthEnabled: false } })).toEqual([]);
    // Turning the lock itself off stays its own action, and both are asked for together.
    expect(needs({ security: { lockEnabled: false, lockOnLaunch: false } })).toEqual(["disable-lock", "loosen-security"]);
  });

  it("asks before the control socket opens again, a Browser Dock guard or Streamer Mode goes off, or locked notifications show names (audit L-14)", () => {
    const tight = locked();
    tight.security.controlSocketPolicy = "off";
    tight.security.dockLocalhostOnly = true;
    tight.security.dockEphemeral = true;
    tight.security.redactNotificationsWhenLocked = true;
    tight.security.privacyMode = true;
    // Emergency Lockdown leaves the socket Off: Voice only or Full again is a loosening.
    expect(needs({ security: { controlSocketPolicy: "full" } }, tight)).toEqual(["loosen-security"]);
    expect(needs({ security: { controlSocketPolicy: "voice-only" } }, tight)).toEqual(["loosen-security"]);
    const voice = locked();
    voice.security.controlSocketPolicy = "voice-only";
    expect(needs({ security: { controlSocketPolicy: "full" } }, voice)).toEqual(["loosen-security"]);
    expect(needs({ security: { controlSocketPolicy: "off" } }, voice)).toEqual([]);
    expect(needs({ security: { controlSocketPolicy: "voice-only" } }, voice)).toEqual([]);
    tight.security.companionCodeExpires = true;
    for (const key of ["dockLocalhostOnly", "dockEphemeral", "redactNotificationsWhenLocked", "privacyMode", "companionCodeExpires"] as const) {
      expect(needs({ security: { [key]: false } }, tight), key).toEqual(["loosen-security"]);
      expect(needs({ security: { [key]: true } }, tight), key).toEqual([]);
    }
  });

  it("is the same table Viby's risk classifier waits for Go on", () => {
    const security = locked().security;
    security.controlSocketPolicy = "off";
    const context = (now = security) => ({ engines: [], settings: { security: now } }) as never;
    const risk = (target: string, value: string, now = security) =>
      classifyStepRisk({ id: "s1", kind: "settings", engineId: "", workspaceId: "", branch: "", prompt: value, target } as never, context(now)).risk;
    // Pairing codes stay the person's own: Viby can't change how long they last.
    expect(risk("security.companionCodeExpires", "off")).toBe("low");
    expect(resolveSettingsStep({ id: "s1", kind: "settings", engineId: "", workspaceId: "", branch: "", prompt: "off", target: "security.companionCodeExpires" } as never, context()).action).toBeNull();
    for (const key of TIGHT_WHEN_ON.filter((name) => name !== "companionCodeExpires")) {
      expect(risk(`security.${key}`, "off"), key).toBe("high");
      // Counted whatever the switch is now: the plan may run after it was turned on again.
      expect(risk(`security.${key}`, "off", { ...security, [key]: false }), key).toBe("high");
    }
    expect(risk("security.controlSocketPolicy", "full")).toBe("high");
    expect(risk("security.privacyMode", "on")).toBe("low");
    expect(risk("security.secretScrubbing", "on")).toBe("low");
  });

  it("asks before a protected path is removed or the list reset, and not when one is added", () => {
    const current = locked();
    expect(loosensSecurity({ protectedPaths: [...current.security.protectedPaths, "~/.vault"] }, current.security)).toBe(false);
    expect(loosensSecurity({ protectedPaths: ["~/.ssh", ".env*"] }, current.security)).toBe(true);
    expect(loosensSecurity({ protectedPaths: [] }, current.security)).toBe(true);
    // A reset to the defaults drops the path this person added.
    expect(needs({ security: { protectedPaths: [...defaultSettings().security.protectedPaths] } })).toEqual(["loosen-security"]);
  });

  it("asks before what starts the local AI server is changed", () => {
    expect(needs({ local: { server: { command: "./serve.sh" } } })).toEqual(["edit-local-server"]);
    expect(needs({ local: { server: { program: "~/AI/llama-server-x" } } })).toEqual(["edit-local-server"]);
    expect(needs({ local: { server: { extraArgs: "--host 0.0.0.0" } } })).toEqual(["edit-local-server"]);
    // The same values again, or the models folder, change nothing that runs.
    const current = locked();
    expect(needs({ local: { server: { ...current.local.server } } })).toEqual([]);
    expect(needs({ local: { server: { models: "~/models" } } })).toEqual([]);
    expect(needs({ local: { model: "qwen" } })).toEqual([]);
  });

  it("sees Never ask however the mode is spelt", () => {
    expect(normalizeApprovalMode("auto", "go")).toBe("never");
    expect(normalizeApprovalMode(" NEVER ", "go")).toBe("never");
    expect(normalizeApprovalMode("risky", "plan")).toBe("go");
    expect(normalizeApprovalMode("ask", "go")).toBe("plan");
    expect(normalizeApprovalMode("nonsense", "go")).toBe("go");
    expect(normalizeApprovalMode(7, "plan")).toBe("plan");
    const base = locked();
    for (const mode of ["never", "auto", "NEVER", " Auto "]) {
      expect(needs({ orchestrator: { ...base.orchestrator, mode: mode as never } })).toEqual(["viby-never-ask"]);
    }
    expect(needs({ orchestrator: { ...base.orchestrator, mode: "plan" } })).toEqual([]);
    const already = locked();
    already.orchestrator.mode = "never";
    expect(needs({ orchestrator: { ...already.orchestrator, mode: "auto" as never } }, already)).toEqual([]);
  });

  it("gates clearing the audit log, and a save through the same rules", () => {
    const base = locked();
    expect([...requiredStepUpActions("security.auditClear", [], base)]).toEqual(["loosen-security"]);
    expect([...requiredStepUpActions("settings.save", [{ security: { secretScrubbing: false } }], base)]).toEqual(["loosen-security"]);
    expect([...requiredStepUpActions("settings.save", [{ orchestrator: { ...base.orchestrator, mode: "auto" } }], base)]).toEqual(["viby-never-ask"]);
    expect([...requiredStepUpActions("settings.save", [{ notify: false }], base)]).toEqual([]);
  });
});

describe("Viby under Step-Up Auth", () => {
  it("can tighten Security & privacy but not loosen it, remove a protected path, or change what starts the local server", async () => {
    const audited: Array<Omit<AuditEvent, "id" | "at">> = [];
    const ctx = setupService();
    ctx.svc.options.host.audit = (event) => audited.push(event);
    ctx.svc.options.host.isStepUpActive = () => true;
    ctx.svc.options.host.canUnlock = () => true;
    const enginesFile = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(enginesFile, "utf8")) as { engines: unknown[] };
    engines.engines.push({ id: "grok", label: "Grok Build", bin: "argy", args: [] });
    fs.writeFileSync(enginesFile, JSON.stringify(engines));
    ctx.svc.saveSettings({
      orchestrator: { ...ctx.svc.getSettings().orchestrator, engine: "grok", mode: "plan" },
      security: { lockEnabled: true, stepUpAuth: true, companionReadOnly: true, protectedPaths: ["~/.ssh", "~/.vault"] },
    });

    const answers: Array<Record<string, unknown>> = [];
    ctx.svc.orchestrator.runner = async (): Promise<BrainRun> => ({
      code: 0,
      stdout: JSON.stringify({ text: "", structuredOutput: answers.shift() ?? { say: "", steps: [] } }),
      stderr: "",
      timedOut: false,
    });
    const attempt = async (target: string, prompt: string) => {
      answers.push({ say: "Changing it.", steps: [{ kind: "settings", target, prompt }] });
      await ctx.svc.orchestratorAsk(`${target} ${prompt}`);
      const turn = ctx.svc.orchestratorView().turns.at(-1)!;
      await ctx.svc.orchestratorRun(turn.id);
      return ctx.svc.orchestratorView().turns.at(-1)!.steps![0];
    };
    const refused = { state: "failed", error: "Confirm your passcode to make this change." };

    expect(await attempt("security.lockOnLaunch", "off")).toMatchObject(refused);
    expect(await attempt("security.lockOnSystemLock", "off")).toMatchObject(refused);
    expect(await attempt("security.idleLockMinutes", "30")).toMatchObject(refused);
    expect(await attempt("security.companionReadOnly", "off")).toMatchObject(refused);
    expect(await attempt("security.secretScrubbing", "off")).toMatchObject(refused);
    expect(await attempt("security.protectedPaths.remove", "~/.vault")).toMatchObject(refused);
    expect(await attempt("security.protectedPaths.reset", "")).toMatchObject(refused);
    expect(await attempt("local.server.command", "./serve.sh --listen")).toMatchObject(refused);
    expect(await attempt("local.server.extraArgs", "--host 0.0.0.0")).toMatchObject(refused);

    const after = ctx.svc.getSettings();
    expect(after.security).toMatchObject({ lockOnLaunch: true, lockOnSystemLock: true, idleLockMinutes: 15, companionReadOnly: true, secretScrubbing: true });
    expect(after.security.protectedPaths).toEqual(["~/.ssh", "~/.vault"]);
    expect(after.local.server.command).toBe("");
    expect(after.local.server.extraArgs).toBe("");
    expect(audited.filter((event) => event.outcome === "denied" && /Step-Up/.test(event.summary))).toHaveLength(9);

    // Tightening needs no passcode.
    expect(await attempt("security.idleLockMinutes", "5")).toMatchObject({ state: "done" });
    expect(await attempt("security.protectedPaths.add", "~/.netrc")).toMatchObject({ state: "done" });
    expect(ctx.svc.getSettings().security.idleLockMinutes).toBe(5);
    expect(ctx.svc.getSettings().security.protectedPaths).toContain("~/.netrc");
  });
});
