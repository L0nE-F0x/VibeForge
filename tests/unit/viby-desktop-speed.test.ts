import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyMidTaskSpeech } from "../../src/core/call.js";
import { HUMAN_OVERRIDE_MESSAGE, HumanOverrideError } from "../../src/core/computer-use.js";
import { stepCondition } from "../../src/shared/computer-use.js";
import { classifyStepRisk, isReadOnlyStep, shouldAutoRunPlan } from "../../src/shared/orchestrator-risk.js";
import type { OrchestratorStep, PlanContext } from "../../src/shared/orchestrator.js";
import { setup } from "./fixtures/service-harness.js";

function step(overrides: Partial<OrchestratorStep>): OrchestratorStep {
  return {
    id: overrides.id ?? "s1",
    kind: overrides.kind ?? "computer",
    engineId: "",
    workspaceId: "",
    branch: "",
    prompt: "",
    target: "",
    asked: "",
    state: "planned",
    error: null,
    ptyId: null,
    openedWorkspaceId: null,
    ...overrides,
  };
}

describe("stepCondition (if=unchanged / if=failed)", () => {
  it("parses conditional fallback options cleanly", () => {
    expect(stepCondition("if=unchanged")).toBe("unchanged");
    expect(stepCondition("surface=desktop, if=failed")).toBe("failed");
    expect(stepCondition("if=UNCHANGED")).toBe("unchanged");
    expect(stepCondition("submit=true")).toBeNull();
    expect(stepCondition(undefined)).toBeNull();
  });
});

describe("classifyMidTaskSpeech", () => {
  it("ignores short backchannels", () => {
    expect(classifyMidTaskSpeech("uh huh")).toBe("ignore");
    expect(classifyMidTaskSpeech("okay")).toBe("ignore");
    expect(classifyMidTaskSpeech("yeah")).toBe("ignore");
    expect(classifyMidTaskSpeech("ja")).toBe("ignore");
  });

  it("stops immediately on explicit stop phrases", () => {
    expect(classifyMidTaskSpeech("stop")).toBe("stop");
    expect(classifyMidTaskSpeech("cancel that")).toBe("stop");
    expect(classifyMidTaskSpeech("never mind")).toBe("stop");
    expect(classifyMidTaskSpeech("halt")).toBe("stop");
    expect(classifyMidTaskSpeech("stopp")).toBe("stop");
  });

  it("treats corrections as interrupts that replace the task", () => {
    expect(classifyMidTaskSpeech("no, do it in the other workspace")).toBe("correction");
    expect(classifyMidTaskSpeech("actually use codex instead")).toBe("correction");
    expect(classifyMidTaskSpeech("wait, not that window")).toBe("correction");
    expect(classifyMidTaskSpeech("instead click cancel")).toBe("correction");
  });

  it("treats ordinary comments and follow-ups as non-cancelling followups", () => {
    expect(classifyMidTaskSpeech("when you are done check the logs")).toBe("followup");
    expect(classifyMidTaskSpeech("and then run the tests too")).toBe("followup");
    expect(classifyMidTaskSpeech("it should be on workspace 4")).toBe("followup");
  });
});

describe("command and adopt risk gating", () => {
  const ctx: PlanContext = {
    workspaces: [{ id: "ws1", name: "App", folder: "/home/u/app", git: true }],
    engines: [{ id: "codex", label: "Codex", available: true }],
    running: [],
    settings: {
      viby: {
        planner: "claude",
        pickedEngine: "claude",
        mode: "go",
        fullControl: false,
        commands: true,
        model: "",
        effort: "",
        projectsFolder: "~/Projects",
        availablePlanners: [],
      },
      voice: {
        ready: false,
        activeModel: "",
        pickedModel: "",
        installedModels: [],
        runtimes: { whisperServer: false, whisperCli: false, sherpa: false, recorder: null, piper: false },
        language: "en",
        talkBack: true,
        talkOver: "auto",
        activeSpeaker: "",
        pickedSpeaker: "",
        installedVoices: [],
        mouseButton: "off",
        sendButton: "pointer",
        agent: "",
      },
      app: {
        defaultEngine: "claude",
        defaultShell: "/bin/bash",
        theme: "omarchy",
        language: "en",
        terminalFontSize: 13,
        terminalFontFamily: "monospace",
        notify: true,
        sounds: { on: true, volume: 0.5, voice: true, attention: true, finished: true, routines: false, inFront: false },
        tray: true,
        closeToTray: true,
        usage: true,
        planLimits: false,
        quotaAlerts: false,
        activity: "git",
        checkUpdates: false,
        companion: { enabled: false, port: 4737 },
        sync: { enabled: false, name: "" },
        agentTalk: { on: true, lead: "", handOff: "ask", reviewRounds: 1, maxMessages: 6, maxWorking: 3, maxHandOffs: 4, leadApplies: false },
        keepRuns: { days: 0, maxMb: 0 },
      },
      security: {
        privacyMode: false,
        secretScrubbing: true,
        controlSocketPolicy: "off",
        companionReadOnly: false,
        companionPauseWhenLocked: true,
        companionCodeExpires: true,
        dockEphemeral: false,
        dockLocalhostOnly: true,
        strictOffline: false,
        protectedPaths: ["~/.ssh"],
        lockEnabled: false,
        lockOnLaunch: false,
        lockOnCloseToTray: false,
        lockOnSystemLock: false,
        idleLockMinutes: 0,
        systemAuthEnabled: false,
        pauseRemoteWhenLocked: true,
        redactNotificationsWhenLocked: true,
        stepUpAuth: false,
      },
    },
  };

  it("keeps command steps out of isReadOnlyStep so plan mode and fromReading gate them", () => {
    const readCmd = step({ kind: "command", action: "run", prompt: "hyprctl -j clients" });
    expect(isReadOnlyStep(readCmd)).toBe(false);
    expect(classifyStepRisk(readCmd, ctx).risk).toBe("read");
    expect(shouldAutoRunPlan([readCmd], ctx, { mode: "plan" })).toBe(false);
    expect(shouldAutoRunPlan([readCmd], ctx, { mode: "go", fromReading: true })).toBe(false);
    expect(shouldAutoRunPlan([readCmd], ctx, { mode: "go", fromReading: false })).toBe(true);
  });

  it("forces high risk when viby.commands is off, path is protected, or offline blocks network", () => {
    const readCmd = step({ kind: "command", action: "run", prompt: "hyprctl -j clients" });
    const offCtx: PlanContext = { ...ctx, settings: { ...ctx.settings!, viby: { ...ctx.settings!.viby, commands: false } } };
    expect(classifyStepRisk(readCmd, offCtx).risk).toBe("high");
    expect(shouldAutoRunPlan([readCmd], offCtx, { mode: "go" })).toBe(false);

    const sshCmd = step({ kind: "command", action: "run", prompt: "ls ~/.ssh" });
    expect(classifyStepRisk(sshCmd, ctx).risk).toBe("high");

    const netCmd = step({ kind: "command", action: "run", prompt: "curl https://example.com" });
    const offlineCtx: PlanContext = { ...ctx, settings: { ...ctx.settings!, security: { ...ctx.settings!.security!, strictOffline: true } } };
    expect(classifyStepRisk(netCmd, offlineCtx).risk).toBe("high");
  });

  it("marks adopt steps as high risk so quitting an external CLI asks under Ask only for risky", () => {
    const adoptStep = step({ kind: "adopt", target: "ghostty workspace 4", engineId: "codex", workspaceId: "ws1" });
    expect(classifyStepRisk(adoptStep, ctx).risk).toBe("high");
    expect(shouldAutoRunPlan([adoptStep], ctx, { mode: "go" })).toBe(false);
  });
});

describe("OrchestratorDesk conditional fallbacks and steer queue", () => {
  const wait = async (cond: () => boolean, ms = 1000) => {
    for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
    expect(cond()).toBe(true);
  };

  function setupComputer() {
    const ctx = setup();
    const file = path.join(ctx.configRoot, "engines.json");
    const engines = JSON.parse(fs.readFileSync(file, "utf8")) as { engines: unknown[] };
    engines.engines.push({ id: "claude", label: "Claude Code", bin: "argy", args: [] });
    fs.writeFileSync(file, JSON.stringify(engines));
    const ALL = { see: true, pointer: true, keys: true };
    ctx.svc.saveSettings({
      orchestrator: { engine: "claude", mode: "never", model: "", projectsFolder: "" },
      computerUse: { on: true, app: ALL, browser: ALL, desktop: ALL },
    });
    return ctx;
  }

  it("runs if=unchanged only when previous step reported nothing changed, and skips when it changed", async () => {
    const ctx = setupComputer();
    const ran: string[] = [];
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => ({ path: "", width: 100, height: 100, surface: "desktop", summary: "ok", details: "ok" }),
      act: async (req) => {
        ran.push(req.action === "key" ? req.prompt : req.target);
        if (req.prompt === "Return") return "Key Return. Nothing in it changed on screen.";
        if (req.prompt === "Escape") return "Key Escape. Something in it changed on screen. (12% in 0,0–10,10)";
        return "Clicked fallback.";
      },
    };
    ctx.svc.orchestrator.runner = async () => ({
      code: 0,
      stdout: JSON.stringify({
        session_id: "s1",
        structured_output: {
          say: "Done.",
          steps: [
            { kind: "computer", action: "key", prompt: "Return", options: "surface=desktop" },
            { kind: "computer", action: "click", target: "10,10", options: "surface=desktop,if=unchanged" },
          ],
        },
      }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("press enter then fallback");
    await wait(() => ctx.svc.orchestratorView().turns.some((t) => t.plan === "done"));
    expect(ran).toEqual(["Return", "10,10"]);

    ran.length = 0;
    ctx.svc.orchestrator.runner = async () => ({
      code: 0,
      stdout: JSON.stringify({
        session_id: "s2",
        structured_output: {
          say: "Done.",
          steps: [
            { kind: "computer", action: "key", prompt: "Escape", options: "surface=desktop" },
            { kind: "computer", action: "click", target: "20,20", options: "surface=desktop,if=unchanged" },
          ],
        },
      }),
      stderr: "",
      timedOut: false,
    });
    await ctx.svc.orchestratorAsk("press escape then fallback again");
    await wait(() => ctx.svc.orchestratorView().turns.filter((t) => t.plan === "done").length === 2);
    expect(ran).toEqual(["Escape"]);
  });

  it("runs if=failed on ordinary failures but never on HumanOverrideError or Protected Paths", async () => {
    const ctx = setupComputer();
    const ran: string[] = [];
    let mode: "fail" | "human" | "protected" = "fail";
    ctx.host.computer = {
      capabilities: async () => ({ platform: "linux", sessionType: "wayland", compositor: "hyprland", canScreenshot: true, canListWindows: true, canPointer: true, canKeyboard: true, canAppUi: true }),
      listWindows: async () => [],
      screenshot: async () => ({ path: "", width: 100, height: 100, surface: "desktop", summary: "ok", details: "ok" }),
      act: async (req) => {
        ran.push(req.prompt);
        if (req.prompt === "primary") {
          if (mode === "human") throw new HumanOverrideError();
          if (mode === "protected") throw new Error("Blocked by Protected Paths in Settings → Security.");
          throw new Error("Could not find button");
        }
        return "Fallback succeeded.";
      },
    };
    ctx.svc.orchestrator.runner = async () => ({
      code: 0,
      stdout: JSON.stringify({
        session_id: "s-fail",
        structured_output: {
          say: "Done.",
          steps: [
            { kind: "computer", action: "click", target: "10,10", prompt: "primary", options: "surface=desktop" },
            { kind: "computer", action: "click", target: "20,20", prompt: "backup", options: "surface=desktop,if=failed" },
          ],
        },
      }),
      stderr: "",
      timedOut: false,
    });

    await ctx.svc.orchestratorAsk("click primary");
    await wait(() => ctx.svc.orchestratorView().turns.some((t) => t.plan === "done"));
    expect(ran).toEqual(["primary", "backup"]);

    for (const hard of ["human", "protected"] as const) {
      ran.length = 0;
      mode = hard;
      await ctx.svc.orchestratorAsk(`click primary ${hard}`);
      await wait(() => ctx.svc.orchestratorView().turns.filter((t) => t.plan === "done").length >= (hard === "human" ? 2 : 3));
      expect(ran).toEqual(["primary"]);
      expect(HUMAN_OVERRIDE_MESSAGE).toBeTruthy();
    }
  });

  it("queues and drains steer notes while thinking", () => {
    const ctx = setupComputer();
    expect(ctx.svc.orchestratorSteer("check workspace 4")).toBe(false);
    const desk = ctx.svc.orchestrator as unknown as { thinking: AbortController | null };
    desk.thinking = new AbortController();
    expect(ctx.svc.orchestratorSteer("check workspace 4")).toBe(true);
    expect(ctx.svc.orchestratorDrainFollowUps()).toEqual(["check workspace 4"]);
    expect(ctx.svc.orchestratorDrainFollowUps()).toEqual([]);
    desk.thinking = null;
  });
});
